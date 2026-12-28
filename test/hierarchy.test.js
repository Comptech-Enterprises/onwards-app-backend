// Run with a throwaway local MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27018 npm test
const { test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");

const uri = process.env.TEST_MONGODB_URI;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri || "")) {
  throw new Error("Set TEST_MONGODB_URI to a local MongoDB. These tests erase the database they use.");
}
process.env.JWT_SECRET = "test-secret";

const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { User, Task, UserTask, Completion, ChecklistPhoto, Issue, MonthlyScore } = require("../src/models");
const { getMonthlyScores, getMonthlyTrend } = require("../src/services/monthlyScoreService");
const { getDayChecklists } = require("../src/services/dayChecklistService");
const { forgetUser } = require("../src/middleware/auth");

const DAY = 24 * 60 * 60 * 1000;
const day = (offset) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const TODAY = day(0);
const THIS_MONTH = TODAY.slice(0, 7);
const LAST_MONTH = new Date(Date.parse(`${THIS_MONTH}-01`) - DAY).toISOString().slice(0, 7);

let server;
let base;

async function call(method, path, body, as = "boss") {
  const token = jwt.sign({ id: as, role: as === "boss" ? "manager" : "employee" }, "test-secret");
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

function person(id, designation, location, extra = {}) {
  return {
    id, username: id, name: id.toUpperCase(), password: "x", role: "employee",
    designation, location, employee_code: `C-${id}`, ...extra,
  };
}

async function tick(userId, periodKey, taskIds) {
  await Completion.insertMany(taskIds.map((taskId) => ({
    userId, taskId, periodKey, taskId_periodKey: `${taskId}#${periodKey}`, completed_at: `${periodKey}T06:00:00.000Z`,
  })));
}

const ALL = ["t1", "t2", "t3", "t4"];

before(async () => {
  await mongoose.connect(uri, { dbName: "onwards_hierarchy_test" });
  const app = express();
  app.use(express.json());
  for (const [path, file] of [["users", "users"], ["summary", "summary"], ["completions", "completions"], ["photos", "photos"], ["auth", "auth"]]) {
    app.use(`/api/${path}`, require(`../src/routes/${file}`));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

beforeEach(async () => {
  for (const model of [User, Task, UserTask, Completion, ChecklistPhoto, Issue, MonthlyScore]) await model.deleteMany({});
  await User.insertMany([
    { id: "boss", username: "boss", name: "BOSS", password: "x", role: "manager", designation: "ops-head" },
    person("cm1", "cm", "North", { manager_id: "boss" }),
    person("cm2", "cm", "South", { manager_id: "boss" }),
    person("sup1", "supervisor", "North", { supervisor_id: "cm1" }),
    person("sup1b", "supervisor", "West", { supervisor_id: "cm1" }),
    person("sup2", "supervisor", "South", { supervisor_id: "cm2" }),
    person("spare", "supervisor", "All centres"),
  ]);
  for (const u of await User.find({})) forgetUser(u.id);
  await Task.insertMany(ALL.map((id) => ({ id, category: "Pantry", name: id })));
  // North and West do everything, South does half, for the last 40 days; today is part-done.
  for (let i = -40; i < 0; i++) {
    await tick("sup1", day(i), ALL);
    await tick("sup1b", day(i), ALL);
    await tick("sup2", day(i), ["t1", "t2"]);
  }
  await tick("sup1", TODAY, ["t1", "t2", "t3"]);
  await tick("sup2", TODAY, ["t1"]);
});

const scoreOf = (result, id) => result.rows.find((r) => r.id === id)?.score;
const centre = (result, location) => result.centres.find((c) => c.location === location);

test("replacing a supervisor keeps the centre's ticks, photos and scores", async () => {
  await ChecklistPhoto.create({ id: "p1", userId: "sup1", userPeriod: `sup1#${day(-3)}`, category: "Pantry", periodKey: day(-3), location: "North", photo_url: "north.jpg" });
  const before = await getMonthlyScores(THIS_MONTH);
  const lastMonth = await getMonthlyScores(LAST_MONTH);

  const res = await call("POST", "/users/sup1/replace", {
    newUser: { name: "Nia", username: "nia", password: "secret1", employeeCode: "N1" }, previous: "remove",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.location, "North");
  assert.equal(res.body.supervisorId, "cm1");
  const nia = res.body.id;

  assert.equal(scoreOf(await getMonthlyScores(THIS_MONTH), "cm1"), scoreOf(before, "cm1"));
  assert.deepEqual(await getMonthlyScores(LAST_MONTH), lastMonth);

  assert.equal(centre(await getDayChecklists(TODAY), "North").done, 3);
  const past = centre(await getDayChecklists(day(-3)), "North");
  assert.equal(past.done, 4);
  assert.deepEqual(past.categories[0].photos, ["north.jpg"]);

  // Phones read these two directly.
  const ticks = (await call("GET", `/completions/all?date=${day(-3)}`)).body;
  assert.equal(Object.keys(ticks[nia]).length, 4);
  assert.equal(ticks.sup1, undefined);
  const photos = (await call("GET", `/photos/all?date=${day(-3)}`)).body;
  assert.deepEqual(photos[`${nia}@North`].Pantry, ["north.jpg"]);
});

test("a removed person is logged out at once and their username is free again", async () => {
  assert.equal((await call("GET", "/users", null, "sup1")).status, 200);
  assert.equal((await call("DELETE", "/users/sup1")).status, 200);
  assert.equal((await call("GET", "/users", null, "sup1")).status, 401);
  assert.ok(!(await call("GET", "/users")).body.some((u) => u.id === "sup1"));
  const again = await call("POST", "/users", { name: "New", username: "sup1", password: "secret1", employeeCode: "C-sup1", location: "North", supervisorId: "cm1" });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  // The centre's history survives a delete followed by a separate add.
  assert.equal(centre(await getDayChecklists(TODAY), "North").done, 3);
  assert.equal(centre(await getDayChecklists(day(-5)), "North").done, 4);
});

test("replacing a CM moves the whole team, open issues and score history", async () => {
  await Issue.create({ id: "i1", user_id: "sup1", employee_name: "SUP1", location: "North", category: "Pantry", description: "x", cm_id: "cm1", cm_name: "CM1", status: "Unattended", created_at: `${TODAY}T01:00:00Z` });
  const before = await getMonthlyScores(THIS_MONTH);
  const lastMonth = scoreOf(await getMonthlyScores(LAST_MONTH), "cm1");
  const res = await call("POST", "/users/cm1/replace", { withUserId: "spare", previous: "unassign" });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.deepEqual((await User.find({ supervisor_id: "spare" })).map((u) => u.id).sort(), ["sup1", "sup1b"]);
  const spare = await User.findOne({ id: "spare" });
  assert.equal(spare.designation, "cm");
  assert.equal(spare.manager_id, "boss");
  assert.equal((await Issue.findOne({ id: "i1" })).cm_id, "spare");
  assert.equal((await User.findOne({ id: "cm1" })).location, "All centres");

  assert.equal(scoreOf(await getMonthlyScores(THIS_MONTH), "spare"), scoreOf(before, "cm1"));
  const trend = (await getMonthlyTrend()).rows.find((r) => r.id === "spare");
  assert.deepEqual(trend.scores.find((s) => s.month === LAST_MONTH), { month: LAST_MONTH, score: lastMonth, by: "CM1" });

  // Bill centres without staff move along too.
  await User.create(person("sup9", "supervisor", "All centres"));
  await User.updateOne({ id: "cm2" }, { $set: { bill_locations: ["East"] } });
  assert.equal((await call("POST", "/users/cm2/replace", { withUserId: "sup9", previous: "unassign" })).status, 200);
  assert.deepEqual([...(await User.findOne({ id: "sup9" })).bill_locations], ["East"]);
  assert.deepEqual([...(await User.findOne({ id: "cm2" })).bill_locations], []);
});

test("moving a supervisor leaves their work with the old centre", async () => {
  const res = await call("PUT", "/users/sup1", { location: "South", supervisorId: "cm2" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // South was half done; the mover's full lists must not raise it.
  assert.equal(centre(await getDayChecklists(day(-3)), "South").done, 2);
  assert.equal(centre(await getDayChecklists(TODAY), "South").done, 1);
  assert.equal((await Completion.countDocuments({ userId: "vacated:North|staff", periodKey: TODAY })), 3);
  // Someone placed at the empty centre later the same day picks its list back up.
  await call("PUT", "/users/spare", { location: "North", supervisorId: "cm1" });
  assert.equal(centre(await getDayChecklists(TODAY), "North").done, 3);
  assert.equal(centre(await getDayChecklists(day(-3)), "North").done, 4);
});

test("a supervisor added to a new centre is not scored for days before it opened", async () => {
  const before = scoreOf(await getMonthlyScores(THIS_MONTH), "cm1");
  await call("POST", "/users", { name: "East", username: "east", password: "secret1", employeeCode: "E1", location: "East", supervisorId: "cm1" });
  assert.equal(scoreOf(await getMonthlyScores(THIS_MONTH), "cm1"), before);
});

test("finished months survive the purge of old checklists", async () => {
  const lastMonth = await getMonthlyScores(LAST_MONTH);
  assert.ok(lastMonth.rows.length > 0);
  await Completion.deleteMany({ periodKey: { $lt: `${THIS_MONTH}-01` } });
  assert.deepEqual(await getMonthlyScores(LAST_MONTH), lastMonth);
  assert.ok((await getMonthlyTrend()).months.includes(LAST_MONTH));
});

test("unsafe changes are refused", async () => {
  assert.equal((await call("DELETE", "/users/cm1")).status, 409);
  assert.equal((await call("DELETE", "/users/boss")).status, 400);
  assert.equal((await call("PUT", "/users/cm1", { designation: "supervisor" })).status, 409);
  assert.equal((await call("PUT", "/users/sup1", { supervisorId: "sup2" })).status, 400);
  assert.equal((await call("POST", "/users/sup1/replace", { withUserId: "cm2", previous: "remove" })).status, 409);
  assert.equal((await call("POST", "/users/sup1/replace", { withUserId: "sup1", previous: "remove" })).status, 400);
  assert.equal((await call("POST", "/users/sup1/replace", { withUserId: "spare" })).status, 400);
  for (const [method, path] of [["POST", "/users"], ["PUT", "/users/sup2"], ["POST", "/users/sup2/replace"], ["DELETE", "/users/sup2"]]) {
    assert.equal((await call(method, path, {}, "sup1")).status, 403, `${method} ${path}`);
  }
});

test("the daily summary counts people without saved task lists and gives CMs their centres", async () => {
  const { rows } = (await call("GET", "/summary")).body;
  const cm1 = rows.find((r) => r.id === "cm1");
  assert.deepEqual([cm1.done, cm1.total], [3, 8]);
  assert.deepEqual([rows.find((r) => r.id === "sup1").done, rows.find((r) => r.id === "sup1").total], [3, 4]);
  assert.ok(!rows.some((r) => r.id === "spare"));
});
