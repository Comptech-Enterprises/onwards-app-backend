const bcrypt = require("bcryptjs");
const { User, Task, UserTask } = require("../models");
const { broadcast, disconnectUser } = require("../ws");
const { forgetUser } = require("../middleware/auth");
const {
  HierarchyError,
  requireCM,
  requireManagerUser,
  joinCentre,
  todayKey,
  updateEmployee,
  removeEmployee,
  replaceEmployee,
} = require("../services/hierarchyChangeService");

const ACTIVE = { is_active: { $ne: false } };
const MIN_PASSWORD = 6;

async function listUsers(req, res) {
  const users = await User.find(ACTIVE).sort({ created_at: 1 });
  res.json(users.map(formatUser));
}

async function listEmployees(req, res) {
  const [users, tasks] = await Promise.all([
    User.find({ role: "employee", ...ACTIVE }).sort({ name: 1 }),
    UserTask.find({}).lean(),
  ]);

  const taskIds = {};
  for (const t of tasks) (taskIds[t.userId] ||= []).push(t.taskId);

  res.json(users.map((row) => ({ ...formatUser(row), taskIds: taskIds[row.id] || [] })));
}

// Hierarchy problems are the user's to fix, so they get the reason instead of a 500.
function respondToErrors(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!(err instanceof HierarchyError)) throw err;
      res.status(err.status).json({ error: err.message });
    }
  };
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function announceChange() {
  broadcast("hierarchy_changed", {});
}

async function createEmployee(body) {
  const name = text(body.name);
  const username = text(body.username).toLowerCase();
  const code = text(body.employeeCode);
  const password = typeof body.password === "string" ? body.password : "";
  const designation = body.designation === "cm" ? "cm" : "supervisor";

  if (!name || !username || !password || !code) {
    throw new HierarchyError(400, "Name, employee code, username and password required.");
  }
  if (password.length < MIN_PASSWORD) {
    throw new HierarchyError(400, `Password needs at least ${MIN_PASSWORD} characters.`);
  }
  if (await User.findOne({ username })) throw new HierarchyError(409, "Username already exists.");
  if (await User.findOne({ employee_code: code, ...ACTIVE })) {
    throw new HierarchyError(409, "Employee code already exists.");
  }

  const supervisorId = designation === "supervisor" ? text(body.supervisorId) || null : null;
  const managerId = designation === "cm" ? text(body.managerId) || null : null;
  if (supervisorId) await requireCM(supervisorId);
  if (managerId) await requireManagerUser(managerId);

  const user = await User.create({
    id: `e-${Date.now()}`,
    name,
    username,
    password: await bcrypt.hash(password, 10),
    role: "employee",
    location: text(body.location) || "All centres",
    employee_code: code,
    phone: text(body.phone) || null,
    designation,
    supervisor_id: supervisorId,
    manager_id: managerId,
    is_active: true,
    placed_from: todayKey(),
  });

  const tasks = await Task.find({}).lean();
  await UserTask.insertMany(tasks.map((task) => ({ userId: user.id, taskId: task.id })));
  return user;
}

const createUser = respondToErrors(async (req, res) => {
  const user = await createEmployee(req.body || {});
  await joinCentre(user);
  announceChange();
  res.status(201).json({ ok: true, ...formatUser(user) });
});

const updateUser = respondToErrors(async (req, res) => {
  const body = req.body || {};
  const changes = {
    name: text(body.name),
    location: text(body.location),
    designation: ["cm", "supervisor"].includes(body.designation) ? body.designation : undefined,
    phone: body.phone === undefined ? undefined : text(body.phone),
    supervisorId: body.supervisorId === undefined ? undefined : text(body.supervisorId),
    managerId: body.managerId === undefined ? undefined : text(body.managerId),
  };
  if (body.password) {
    if (typeof body.password !== "string" || body.password.length < MIN_PASSWORD) {
      throw new HierarchyError(400, `Password needs at least ${MIN_PASSWORD} characters.`);
    }
    changes.passwordHash = await bcrypt.hash(body.password, 10);
  }

  const user = await updateEmployee(req.params.userId, changes);
  forgetUser(user.id);
  announceChange();
  res.json({ ok: true, ...formatUser(user) });
});

// Body: { withUserId } for someone already in the app, or { newUser } to add them now.
// `previous`: "remove" ends the old person's access, "unassign" keeps their login.
const replaceUser = respondToErrors(async (req, res) => {
  const { withUserId, newUser, previous } = req.body || {};
  const oldId = req.params.userId;
  if (!["remove", "unassign"].includes(previous)) {
    throw new HierarchyError(400, "Choose what happens to the previous person.");
  }

  const old = await User.findOne({ id: oldId, role: "employee", ...ACTIVE }).lean();
  if (!old) throw new HierarchyError(404, "User not found.");

  let nextId = text(withUserId);
  if (!nextId) {
    if (!newUser) throw new HierarchyError(400, "Choose the new person.");
    // Added without a centre; the replacement below gives them the old person's place.
    const created = await createEmployee({ ...newUser, designation: "supervisor", location: "", supervisorId: "" });
    nextId = created.id;
  }

  const user = await replaceEmployee(oldId, nextId, { removeOld: previous === "remove" });
  forgetUser(oldId);
  forgetUser(nextId);
  if (previous === "remove") disconnectUser(oldId);
  announceChange();
  res.json({ ok: true, ...formatUser(user) });
});

const deleteUser = respondToErrors(async (req, res) => {
  const { userId } = req.params;
  if (req.user.id === userId) throw new HierarchyError(400, "Cannot delete signed-in account.");

  await removeEmployee(userId);
  forgetUser(userId);
  disconnectUser(userId);
  announceChange();
  res.json({ ok: true });
});

function formatUser(row) {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role,
    location: row.location,
    employeeCode: row.employee_code,
    phone: row.phone,
    email: row.email || null,
    designation: row.designation || null,
    supervisorId: row.supervisor_id || null,
    managerId: row.manager_id || null,
  };
}

module.exports = { listUsers, listEmployees, createUser, updateUser, replaceUser, deleteUser };
