const { User, Task } = require("../models");
const { hasChecklist } = require("./permissionService");
const { loadCompletions, loadPhotos } = require("./centreHistoryService");

// Minimum photos per category, matching the app's photo gates.
const PHOTO_MINIMUMS = { Pantry: 1, Washroom: 3, "Common Areas": 2, "Soft Services": 1 };
const CATEGORY_ORDER = ["Washroom", "Pantry", "Common Areas", "Infra & Safety", "Soft Services"];

function percent(done, total) {
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

function byName(a, b) {
  return a.name.localeCompare(b.name);
}

function person(user) {
  return { id: user.id, name: user.name };
}

// One day's checklist per centre, plus a progress row per person.
async function getDayChecklists(date) {
  const [employees, tasks, completions, photos] = await Promise.all([
    User.find({ role: "employee", is_active: { $ne: false } }).lean(),
    Task.find({}).sort({ id: 1 }).lean(),
    loadCompletions({ periodKey: date }),
    loadPhotos({ periodKey: date }),
  ]);

  const doneByUser = {};
  for (const row of completions) (doneByUser[row.userId] ||= {})[row.taskId] = row.completed_at;

  const people = employees.filter(hasChecklist).sort(byName);
  const cms = people.filter((u) => u.designation === "cm");
  const staff = people.filter((u) => u.designation !== "cm");
  const categories = [...new Set([...CATEGORY_ORDER, ...tasks.map((t) => t.category)])]
    .filter((c) => tasks.some((t) => t.category === c));

  const centres = [...new Set(people.map((u) => u.location))].sort().map((location) => {
    const supervisors = staff.filter((u) => u.location === location);
    const centreCMs = cms.filter(
      (cm) => cm.location === location || supervisors.some((s) => s.supervisor_id === cm.id)
    );
    // A CM without supervisors ticks the centre themselves.
    const team = supervisors.length > 0 ? supervisors : centreCMs;
    const teamIds = new Set([...supervisors, ...centreCMs].map((u) => u.id));

    const done = {};
    for (const member of team) {
      for (const [taskId, at] of Object.entries(doneByUser[member.id] || {})) done[taskId] ||= at;
    }
    const doneCount = tasks.filter((t) => done[t.id]).length;

    return {
      location,
      cms: centreCMs.map(person),
      supervisors: supervisors.map(person),
      done: doneCount,
      total: tasks.length,
      pct: percent(doneCount, tasks.length),
      categories: categories.map((name) => ({
        name,
        minPhotos: PHOTO_MINIMUMS[name] || 0,
        photos: photos
          .filter((p) => p.category === name && (p.location ? p.location === location : teamIds.has(p.userId)))
          .map((p) => p.photo_url),
        tasks: tasks
          .filter((t) => t.category === name)
          .map((t) => ({ id: t.id, name: t.name, completedAt: done[t.id] || null })),
      })),
    };
  });

  const centreAt = new Map(centres.map((c) => [c.location, c]));
  const rows = people.map((user) => {
    const team = user.designation === "cm" ? staff.filter((s) => s.supervisor_id === user.id) : [];
    const mine = [...new Set([user.location, ...team.map((s) => s.location)])].map((l) => centreAt.get(l));
    return {
      id: user.id,
      name: user.name,
      designation: user.designation,
      location: mine.map((c) => (mine.length > 1 ? c.location.split(",")[0] : c.location)).join(" & "),
      done: mine.reduce((sum, c) => sum + c.done, 0),
      total: mine.reduce((sum, c) => sum + c.total, 0),
      pct: Math.round(mine.reduce((sum, c) => sum + c.pct, 0) / mine.length),
    };
  });

  return { centres, rows };
}

module.exports = { getDayChecklists };
