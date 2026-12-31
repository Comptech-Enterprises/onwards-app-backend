// Run with a throwaway local MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27018 npm test
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const uri = process.env.TEST_MONGODB_URI;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri || "")) {
  throw new Error("Set TEST_MONGODB_URI to a local MongoDB. These tests erase the database they use.");
}

// Never send real emails or phone alerts from a test.
const mails = [];
let mailFails = false;
require("../src/services/mailService").sendMail = async (mail) => {
  if (mailFails) throw new Error("mail down");
  mails.push(mail);
};
require("../src/services/pushService").sendToUser = async () => {};

const mongoose = require("mongoose");
const { User, Issue, Alert } = require("../src/models");
const { sendStuckIssueReminders } = require("../src/services/issueReminderService");

// India time, written without a zone. 2027-01-04 is a Monday.
const ist = (text) => new Date(`${text}:00+05:30`);
const step = (status, at) => ({ id: at, status, updated_at: ist(at).toISOString() });
const raise = (id, at, extra = {}) => Issue.create({
  id, user_id: "sup", employee_name: "Sup", location: "ECE", category: "Washroom", notes: "Leak",
  cm_id: "cm", cluster_manager_id: "boss", created_at: ist(at).toISOString(), progress_history: [step("Unattended", at)], ...extra,
});
const move = (id, status, at) => Issue.updateOne({ id }, { $set: { status }, $push: { progress_history: step(status, at) } });
const alerted = async () => (await Alert.find().lean()).map((a) => a.userId).sort();
const runAt = async (at) => {
  await Alert.deleteMany({});
  mails.length = 0;
  await sendStuckIssueReminders(ist(at));
  return alerted();
};

before(async () => {
  await mongoose.connect(uri, { dbName: "onwards_reminders_test" });
  await mongoose.connection.dropDatabase();
  const person = (id, designation, extra) => ({ id, username: id, name: id, password: "x", designation, location: "ECE", ...extra });
  await User.create([
    person("boss", "cluster-manager", { role: "manager" }),
    person("cm", "cm", { manager_id: "boss", email: "cm@example.test" }),
    person("sup", "supervisor", { supervisor_id: "cm" }),
  ]);
});
beforeEach(async () => { mailFails = false; await Issue.deleteMany({}); await User.updateMany({}, { is_active: true }); });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

test("New: first reminder after 24 hours, then once a day from 10:00, cluster manager from the second", async () => {
  await raise("i1", "2027-01-04T15:00");
  assert.deepEqual(await runAt("2027-01-05T14:10"), []);
  assert.deepEqual(await runAt("2027-01-05T15:10"), ["cm", "sup"]);
  assert.deepEqual(mails.map((m) => m.to), ["cm@example.test"]);
  assert.deepEqual(await runAt("2027-01-05T16:10"), []);
  assert.deepEqual(await runAt("2027-01-06T09:10"), []);
  assert.deepEqual(await runAt("2027-01-06T10:10"), ["cm", "sup"], "only 43 hours old");
  assert.deepEqual(await runAt("2027-01-07T10:10"), ["boss", "cm", "sup"]);
  assert.deepEqual(await runAt("2027-01-08T10:10"), ["boss", "cm", "sup"]);
});

test("moving to WIP restarts the clock at 48 hours; a note alone does not", async () => {
  await raise("i1", "2027-01-04T10:00");
  await runAt("2027-01-05T10:10");
  await move("i1", "In progress", "2027-01-05T12:00");
  assert.deepEqual(await runAt("2027-01-06T12:10"), []);
  await move("i1", "In progress", "2027-01-06T13:00");
  assert.deepEqual(await runAt("2027-01-07T12:10"), ["cm", "sup"]);
});

test("Done stops the reminders", async () => {
  await raise("i1", "2027-01-04T10:00");
  await runAt("2027-01-05T10:10");
  await move("i1", "Resolved", "2027-01-05T12:00");
  assert.deepEqual(await runAt("2027-01-08T10:10"), []);
});

test("several issues make one email, and removed people are skipped", async () => {
  await raise("i1", "2027-01-04T10:00");
  await raise("i2", "2027-01-04T10:00", { category: "Pantry" });
  await User.updateOne({ id: "sup" }, { is_active: false });
  assert.deepEqual(await runAt("2027-01-05T10:10"), ["cm", "cm"]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /2 issues/);
});

test("a failed email does not cause a reminder every hour", async () => {
  await raise("i1", "2027-01-04T10:00");
  mailFails = true;
  assert.deepEqual(await runAt("2027-01-05T10:10"), ["cm", "sup"]);
  mailFails = false;
  assert.deepEqual(await runAt("2027-01-05T11:10"), []);
});
