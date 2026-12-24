const { User, Task, Completion } = require("../models");
const { buildPermissions } = require("./permissionService");

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// Mon-Sat working days of the month up to throughKey, grouped into Mon-Sun weeks.
function workingWeeks(month, throughKey) {
  const weeks = [];
  let current = [];
  for (let ms = Date.parse(`${month}-01T00:00:00Z`); dayKey(ms).startsWith(month) && dayKey(ms) <= throughKey; ms += DAY_MS) {
    if (new Date(ms).getUTCDay() === 0) {
      if (current.length > 0) weeks.push(current);
      current = [];
    } else {
      current.push(dayKey(ms));
    }
  }
  if (current.length > 0) weeks.push(current);
  return weeks;
}

function scoreTeam(team, weeks, countFor, tasksPerDay) {
  const weeklyScores = weeks.map((days) => {
    const done = days.reduce((sum, day) => sum + team.reduce((s, e) => s + countFor(e.id, day), 0), 0);
    const expected = team.length * tasksPerDay * days.length;
    return expected > 0 ? Math.min(100, Math.round((done / expected) * 100)) : 0;
  });
  const score = weeklyScores.length > 0
    ? Math.round(weeklyScores.reduce((s, v) => s + v, 0) / weeklyScores.length)
    : 0;
  return { score, weeklyScores };
}

async function getMonthlyScores(month, now = Date.now()) {
  // Today is still in progress, so only finished days count.
  const weeks = workingWeeks(month, dayKey(now - DAY_MS));

  const [users, tasksPerDay, counts, starts] = await Promise.all([
    User.find({ role: "employee", is_active: true }),
    Task.countDocuments(),
    Completion.aggregate([
      { $match: { periodKey: { $gte: `${month}-01`, $lte: `${month}-31` } } },
      { $group: { _id: { userId: "$userId", day: "$periodKey" }, done: { $sum: 1 } } },
    ]),
    Completion.aggregate([{ $group: { _id: "$userId", first: { $min: "$periodKey" } } }]),
  ]);

  const doneMap = new Map(counts.map((c) => [`${c._id.userId}#${c._id.day}`, c.done]));
  const countFor = (userId, day) => doneMap.get(`${userId}#${day}`) || 0;
  const firstDay = new Map(starts.map((s) => [s._id, s.first]));
  // A centre that had not started yet is left out of the month instead of scoring 0%.
  const hadStarted = (team) => team.some((e) => firstDay.has(e.id) && firstDay.get(e.id) <= `${month}-31`);
  const scored = users.filter((u) => !buildPermissions(u).billsOnly);

  const rows = scored
    .filter((u) => u.designation === "cm")
    .map((cm) => {
      const supervisors = scored.filter((e) => e.supervisor_id === cm.id);
      return { cm, supervisors, team: supervisors.length > 0 ? supervisors : [cm] };
    })
    .filter(({ team }) => hadStarted(team))
    .map(({ cm, supervisors, team }) => ({
      id: cm.id,
      name: cm.name,
      location: [...new Set(team.map((e) => e.location || cm.location))].map((l) => l.split(",")[0]).join(" & "),
      ...scoreTeam(team, weeks, countFor, tasksPerDay),
      supervisors: supervisors.map((s) => ({
        id: s.id,
        name: s.name,
        score: scoreTeam([s], weeks, countFor, tasksPerDay).score,
      })),
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return { month, daysCounted: weeks.flat().length, rows };
}

module.exports = { getMonthlyScores, workingWeeks };
