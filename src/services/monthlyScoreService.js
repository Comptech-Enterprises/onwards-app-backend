const { User, Task, Completion, MonthlyScore } = require("../models");
const { buildPermissions } = require("./permissionService");
const { sourceIds, wasStaffed } = require("./centreHistoryService");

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

function scoreTeam(team, weeks, countFor, isExpected, tasksPerDay) {
  const weeklyScores = weeks.flatMap((days) => {
    let done = 0;
    let expected = 0;
    for (const day of days) {
      for (const member of team) {
        if (!isExpected(member, day)) continue;
        done += countFor(member, day);
        expected += tasksPerDay;
      }
    }
    return expected > 0 ? [Math.min(100, Math.round((done / expected) * 100))] : [];
  });
  const score = weeklyScores.length > 0
    ? Math.round(weeklyScores.reduce((s, v) => s + v, 0) / weeklyScores.length)
    : 0;
  return { score, weeklyScores };
}

async function calculateMonth(month, now) {
  // Today is still in progress, so only finished days count.
  const weeks = workingWeeks(month, dayKey(now - DAY_MS));

  const [everyone, tasksPerDay, counts, starts] = await Promise.all([
    User.find({ role: "employee" }).lean(),
    Task.countDocuments(),
    Completion.aggregate([
      { $match: { periodKey: { $gte: `${month}-01`, $lte: `${month}-31` } } },
      { $group: { _id: { userId: "$userId", day: "$periodKey" }, done: { $sum: 1 } } },
    ]),
    Completion.aggregate([{ $group: { _id: "$userId", first: { $min: "$periodKey" } } }]),
  ]);

  const doneMap = new Map(counts.map((c) => [`${c._id.userId}#${c._id.day}`, c.done]));
  // People at one centre share ticks, so the fullest list is the centre's list.
  const countFor = (user, day) => Math.max(0, ...sourceIds(user, day, everyone).map((id) => doneMap.get(`${id}#${day}`) || 0));
  const isExpected = (user, day) => wasStaffed(user, day, everyone);
  const firstDay = new Map(starts.map((s) => [s._id, s.first]));
  // A centre that had not started yet is left out of the month instead of scoring 0%.
  const days = weeks.flat();
  const hadStarted = (team) => team.some((e) =>
    [e.id, ...days.flatMap((day) => sourceIds(e, day, everyone))].some((id) => firstDay.has(id) && firstDay.get(id) <= `${month}-31`)
    && (days.length === 0 || days.some((day) => isExpected(e, day)))
  );
  const scored = everyone.filter((u) => u.is_active !== false && !buildPermissions(u).billsOnly);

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
      ...scoreTeam(team, weeks, countFor, isExpected, tasksPerDay),
      supervisors: supervisors.map((s) => ({
        id: s.id,
        name: s.name,
        score: scoreTeam([s], weeks, countFor, isExpected, tasksPerDay).score,
      })),
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return { month, daysCounted: days.length, rows };
}

function currentMonth(now = Date.now()) {
  return dayKey(now).slice(0, 7);
}

// A finished month is saved the first time it is needed and never recalculated, so
// later team changes and the 90-day purge cannot alter it.
async function getMonthlyScores(month, now = Date.now()) {
  if (month >= currentMonth(now)) return calculateMonth(month, now);

  const saved = await MonthlyScore.findOne({ month }).lean();
  if (saved) return { month, daysCounted: saved.daysCounted, rows: saved.rows };

  const result = await calculateMonth(month, now);
  if (result.rows.length > 0) {
    await MonthlyScore.updateOne(
      { month },
      { $setOnInsert: { month, daysCounted: result.daysCounted, rows: result.rows } },
      { upsert: true }
    );
  }
  return result;
}

async function monthsWithData() {
  const [first, saved] = await Promise.all([
    Completion.findOne({}).sort({ periodKey: 1 }).select("periodKey").lean(),
    MonthlyScore.distinct("month"),
  ]);
  const months = new Set(saved);
  if (first) {
    const last = currentMonth();
    let [year, month] = first.periodKey.split("-").map(Number);
    for (let key = first.periodKey.slice(0, 7); key <= last; ) {
      months.add(key);
      month += 1;
      if (month > 12) { month = 1; year += 1; }
      key = `${year}-${String(month).padStart(2, "0")}`;
    }
  }
  return [...months].sort();
}

async function freezePastMonths() {
  const past = (await monthsWithData()).filter((m) => m < currentMonth());
  for (const month of past) await getMonthlyScores(month);
}

// Month-on-month scores per CM. A CM who took over from someone continues that history.
async function getMonthlyTrend(limit = 12) {
  const months = (await monthsWithData()).slice(-limit);
  const [results, users] = await Promise.all([
    Promise.all(months.map((m) => getMonthlyScores(m))),
    User.find({ role: "employee" }).select("id name designation is_active took_over_from location -_id").lean(),
  ]);
  const byId = new Map(users.map((u) => [u.id, u]));

  const rows = users
    .filter((u) => u.designation === "cm" && u.is_active !== false)
    .map((cm) => ({
      id: cm.id,
      name: cm.name,
      scores: results.flatMap(({ month, daysCounted, rows: monthRows }) => {
        if (daysCounted === 0) return [];
        const visited = new Set();
        for (let person = cm; person && !visited.has(person.id); person = byId.get(person.took_over_from)) {
          visited.add(person.id);
          const row = monthRows.find((r) => r.id === person.id);
          if (row) return [{ month, score: row.score, by: person.id === cm.id ? null : row.name }];
        }
        return [];
      }),
    }))
    .filter((row) => row.scores.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  return { months, rows };
}

module.exports = { getMonthlyScores, getMonthlyTrend, freezePastMonths, workingWeeks };
