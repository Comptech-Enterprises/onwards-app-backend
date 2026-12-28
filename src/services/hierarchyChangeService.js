const { User, UserTask, Issue } = require("../models");
const { todayKey, place, leaveCentre, joinCentre, closePlacement, NO_CENTRE } = require("./centreHistoryService");
const { freezePastMonths } = require("./monthlyScoreService");

class HierarchyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const OPEN_ISSUES = { status: { $ne: "Resolved" } };

// Changes run one at a time so two managers cannot half-overwrite each other.
let queue = Promise.resolve();
function exclusive(change) {
  const run = queue.then(change);
  queue = run.catch(() => {});
  return run;
}

async function findEmployee(id, label = "User") {
  const user = await User.findOne({ id, is_active: { $ne: false } });
  if (!user) throw new HierarchyError(404, `${label} not found.`);
  if (user.role !== "employee") throw new HierarchyError(400, "Only CMs and supervisors can be changed here.");
  return user;
}

async function requireCM(id) {
  const cm = await User.findOne({ id, role: "employee", designation: "cm", is_active: { $ne: false } }).lean();
  if (!cm) throw new HierarchyError(400, "Choose an active CM for this supervisor.");
}

async function requireManagerUser(id) {
  const manager = await User.findOne({ id, role: "manager", is_active: { $ne: false } }).lean();
  if (!manager) throw new HierarchyError(400, "Choose an active manager for this CM.");
}

function teamOf(cmId) {
  return User.find({ supervisor_id: cmId, is_active: { $ne: false } });
}

async function moveOpenIssues(filter, cm) {
  await Issue.updateMany(
    { ...filter, ...OPEN_ISSUES },
    { $set: { cm_id: cm?.id || null, cm_name: cm?.name || null } }
  );
}

async function updateEmployee(id, changes) {
  const user = await findEmployee(id);
  const designation = changes.designation || user.designation;
  const location = changes.location || user.location;
  const isCM = designation === "cm";
  let supervisorId = changes.supervisorId === undefined ? user.supervisor_id : changes.supervisorId || null;
  let managerId = changes.managerId === undefined ? user.manager_id : changes.managerId || null;

  if (isCM) {
    supervisorId = null;
    if (managerId && managerId !== user.manager_id) await requireManagerUser(managerId);
  } else {
    managerId = null;
    if (user.designation === "cm" && (await teamOf(user.id)).length > 0) {
      throw new HierarchyError(409, `${user.name} still has supervisors. Replace this CM or move the supervisors first.`);
    }
    if (supervisorId === user.id) throw new HierarchyError(400, "A supervisor cannot report to themselves.");
    if (supervisorId && supervisorId !== user.supervisor_id) await requireCM(supervisorId);
  }

  const moved = designation !== user.designation || location !== user.location;
  const newCM = supervisorId !== user.supervisor_id;
  if (moved || newCM) await freezePastMonths();

  if (changes.name) user.name = changes.name;
  if (changes.phone !== undefined) user.phone = changes.phone || null;
  if (changes.passwordHash) user.password = changes.passwordHash;
  user.supervisor_id = supervisorId;
  user.manager_id = managerId;
  await place(user, { location, designation });

  if (newCM && !isCM) {
    await moveOpenIssues({ user_id: user.id }, supervisorId ? await User.findOne({ id: supervisorId }).lean() : null);
  }
  return user;
}

async function deactivate(user) {
  await leaveCentre(user);
  closePlacement(user);
  user.is_active = false;
  user.removed_at = new Date().toISOString();
  // Frees the username so it can be given to someone else.
  user.removed_username = user.username;
  user.username = `removed-${user.id}`.toLowerCase();
  user.fcm_tokens = [];
  await user.save();
  await UserTask.deleteMany({ userId: user.id });
}

async function removeEmployee(id) {
  const user = await findEmployee(id);
  if (user.designation === "cm" && (await teamOf(user.id)).length > 0) {
    throw new HierarchyError(409, `${user.name} still has supervisors. Use Replace, or move the supervisors to another CM first.`);
  }
  await freezePastMonths();
  await deactivate(user);
}

// `next` takes over everything `old` was responsible for.
async function replaceEmployee(oldId, nextId, { removeOld }) {
  if (oldId === nextId) throw new HierarchyError(400, "Choose a different person.");
  const old = await findEmployee(oldId);
  const next = await findEmployee(nextId, "Replacement");
  if (next.designation === "cm" && (await teamOf(next.id)).length > 0) {
    throw new HierarchyError(409, `${next.name} already manages supervisors. Replace them there first.`);
  }
  await freezePastMonths();

  const wasCM = old.designation === "cm";
  const seat = {
    location: old.location,
    designation: old.designation,
    supervisor_id: old.supervisor_id === next.id ? null : old.supervisor_id,
    manager_id: old.manager_id === old.id ? next.id : old.manager_id,
  };

  // `next` moves in while `old` is still there, so today's ticks carry over.
  next.supervisor_id = seat.supervisor_id;
  next.manager_id = seat.manager_id;
  next.took_over_from = old.id;
  next.bill_locations = [...old.bill_locations];
  await place(next, seat);
  if (wasCM) {
    await User.updateMany({ supervisor_id: old.id, id: { $ne: next.id } }, { $set: { supervisor_id: next.id } });
    await moveOpenIssues({ cm_id: old.id }, next);
  }

  if (removeOld) {
    await deactivate(old);
  } else {
    old.supervisor_id = null;
    old.manager_id = null;
    old.bill_locations = [];
    await place(old, { location: NO_CENTRE, designation: "supervisor" });
  }
  return next;
}

module.exports = {
  HierarchyError,
  exclusive,
  requireCM,
  requireManagerUser,
  joinCentre,
  todayKey,
  updateEmployee: (...args) => exclusive(() => updateEmployee(...args)),
  removeEmployee: (...args) => exclusive(() => removeEmployee(...args)),
  replaceEmployee: (...args) => exclusive(() => replaceEmployee(...args)),
};
