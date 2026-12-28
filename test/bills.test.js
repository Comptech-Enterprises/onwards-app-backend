// Run with a throwaway local MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27018 npm test
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const uri = process.env.TEST_MONGODB_URI;
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri || "")) {
  throw new Error("Set TEST_MONGODB_URI to a local MongoDB. These tests erase the database they use.");
}

// Never upload to the real photo storage from a test.
const r2 = require("../src/config/r2");
r2.uploadToR2 = async (_buffer, name) => `https://example.test/${name}`;

const mongoose = require("mongoose");
const { User, Bill } = require("../src/models");
const { createBill, listBills } = require("../src/controllers/billController");
const { buildPermissions } = require("../src/services/permissionService");

async function run(handler, req) {
  let status = 200;
  let body;
  const res = { status(code) { status = code; return this; }, json(value) { body = value; return this; } };
  await handler({ query: {}, body: {}, ...req }, res);
  return { status, body };
}

const cm = { id: "cm1", role: "employee", designation: "cm" };
const upload = (location) => run(createBill, {
  user: cm, body: { itemName: "Tea", location }, files: [{ originalname: "a.jpg", mimetype: "image/jpeg", buffer: Buffer.from("x"), size: 1 }],
});

before(async () => {
  await mongoose.connect(uri, { dbName: "onwards_bills_test" });
  await mongoose.connection.dropDatabase();
  const person = (id, designation, location, extra) => ({ id, username: id, name: id, password: "x", designation, location, ...extra });
  await User.create([
    person("cm1", "cm", "Home", { bill_locations: ["Extra"] }),
    person("sup1", "supervisor", "Team", { supervisor_id: "cm1" }),
  ]);
  await Bill.create(["Home", "Team", "Extra", "Other"].map((location) => ({
    id: location, user_id: "x", employee_id: "x", employee_name: "x", item_name: "x", location, file_url: "x", created_at: "2026-12-01",
  })));
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test("a CM sees and adds bills for own, team and extra centres only", async () => {
  const seen = (await run(listBills, { user: cm })).body.map((b) => b.location).sort();
  assert.deepEqual(seen, ["Extra", "Home", "Team"]);
  const extra = await upload("Extra");
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  assert.equal(extra.body.bill.location, "Extra");
  assert.equal((await upload("Other")).body.bill.location, "Home");
});

test("the app is told about a CM's extra centres", async () => {
  const user = await User.findOne({ id: "cm1" });
  assert.deepEqual([...buildPermissions(user).bills.extraCentres], ["Extra"]);
  assert.deepEqual(buildPermissions({ role: "employee", designation: "supervisor" }).bills.extraCentres, []);
});
