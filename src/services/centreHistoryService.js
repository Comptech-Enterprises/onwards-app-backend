const { User, Completion, ChecklistPhoto } = require("../models");

// Checklists are stored per user, but they belong to a centre. When a person is
// replaced or moved, this service lets whoever holds the centre now inherit the
// work done there before them. Users that never moved have no placed_from and are
// read exactly as stored.

const NO_CENTRE = "All centres";

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function centreKey(placement) {
  if (!placement?.location || placement.location === NO_CENTRE) return null;
  return `${placement.location}|${placement.designation === "cm" ? "cm" : "staff"}`;
}

function vacatedId(key) {
  return `vacated:${key}`;
}

function centreKeyOn(user, day) {
  const past = (user.placement_history || []).find(
    (h) => (!h.from || day >= h.from) && day < h.until
  );
  if (past) return centreKey(past);
  if (user.is_active === false) return null;
  if (user.placed_from && day < user.placed_from) return null;
  return centreKey(user);
}

// User ids whose stored completions count for this user on this day.
function sourceIds(user, day, users) {
  if (!user.placed_from || day >= user.placed_from) return [user.id];
  const key = centreKey(user);
  if (!key) return [];
  const placedAt = (k) => users.filter((u) => u.id !== user.id && centreKeyOn(u, day) === k).map((u) => u.id);
  const sameRole = placedAt(key);
  if (sameRole.length > 0 || key.endsWith("|cm")) return [...sameRole, vacatedId(key)];
  // A CM without supervisors ticks the centre themselves.
  return [...placedAt(`${user.location}|cm`), vacatedId(key)];
}

// False for days before this person joined when nobody else covered the centre.
function wasStaffed(user, day, users) {
  return sourceIds(user, day, users).some((id) => !id.startsWith("vacated:"));
}

function isUnchanged(users) {
  return users.every((u) => !u.placed_from && !(u.placement_history || []).length);
}

// Re-keys completion rows to the people who hold each centre today.
function attributeRows(rows, users) {
  if (isUnchanged(users)) return rows;
  const byDayUser = new Map();
  for (const row of rows) {
    const key = `${row.periodKey}#${row.userId}`;
    if (!byDayUser.has(key)) byDayUser.set(key, []);
    byDayUser.get(key).push(row);
  }
  const days = [...new Set(rows.map((r) => r.periodKey))];
  const result = [];
  for (const user of users.filter((u) => u.is_active !== false)) {
    for (const day of days) {
      const seen = new Set();
      for (const id of sourceIds(user, day, users)) {
        for (const row of byDayUser.get(`${day}#${id}`) || []) {
          if (seen.has(row.taskId)) continue;
          seen.add(row.taskId);
          result.push({ userId: user.id, taskId: row.taskId, periodKey: day, completed_at: row.completed_at });
        }
      }
    }
  }
  return result;
}

async function loadCompletions(filter) {
  const [rows, users] = await Promise.all([
    Completion.find(filter).select("userId taskId periodKey completed_at -_id").lean(),
    User.find({}).lean(),
  ]);
  return attributeRows(rows, users);
}

// Photos carry their centre. If the uploader has left it, show them under its current holder.
function attributePhotos(photos, users) {
  const active = users.filter((u) => u.role === "employee" && u.is_active !== false);
  return photos.map((photo) => {
    if (!photo.location) return photo;
    const staff = active.filter((u) => u.location === photo.location && u.designation !== "cm");
    const cms = active.filter(
      (u) => u.designation === "cm" && (u.location === photo.location || staff.some((s) => s.supervisor_id === u.id))
    );
    const attached = [...staff, ...cms];
    if (attached.length === 0 || attached.some((u) => u.id === photo.userId)) return photo;
    return { ...photo, userId: attached[0].id };
  });
}

async function loadPhotos(filter) {
  const [photos, users] = await Promise.all([ChecklistPhoto.find(filter).lean(), User.find({}).lean()]);
  return attributePhotos(photos, users);
}

async function copyTicks(rows, userId) {
  if (rows.length === 0) return;
  await Completion.bulkWrite(
    rows.map((r) => ({
      updateOne: {
        filter: { userId, taskId_periodKey: r.taskId_periodKey },
        update: {
          $setOnInsert: {
            userId,
            taskId: r.taskId,
            periodKey: r.periodKey,
            taskId_periodKey: r.taskId_periodKey,
            completed_at: r.completed_at,
          },
        },
        upsert: true,
      },
    }))
  );
}

async function peersAt(key, exceptId) {
  const users = await User.find({ role: "employee", is_active: { $ne: false }, id: { $ne: exceptId } }).lean();
  return users.filter((u) => centreKey(u) === key).map((u) => u.id);
}

// Today's ticks stay with the centre a person is leaving.
async function leaveCentre(user) {
  const key = centreKey(user);
  if (!key) return;
  const periodKey = todayKey();
  const mine = await Completion.find({ userId: user.id, periodKey }).lean();
  if (mine.length === 0) return;
  const peers = await peersAt(key, user.id);
  for (const id of peers.length > 0 ? peers : [vacatedId(key)]) await copyTicks(mine, id);
  await Completion.deleteMany({ userId: user.id, periodKey });
}

// A person arriving mid-day continues the checklist already started at the centre.
async function joinCentre(user) {
  const key = centreKey(user);
  if (!key) return;
  let from = await peersAt(key, user.id);
  if (from.length === 0 && !key.endsWith("|cm")) from = await peersAt(`${user.location}|cm`, user.id);
  from.push(vacatedId(key));
  await copyTicks(await Completion.find({ userId: { $in: from }, periodKey: todayKey() }).lean(), user.id);
}

function closePlacement(user) {
  const today = todayKey();
  if (user.placed_from !== today) {
    user.placement_history.push({
      from: user.placed_from || null,
      until: today,
      location: user.location,
      designation: user.designation,
    });
  }
}

// Moves a user document to a new centre/role, keeping past work with the old centre.
async function place(user, { location, designation }) {
  const before = centreKey(user);
  if (centreKey({ location, designation }) === before) {
    user.location = location;
    user.designation = designation;
    await user.save();
    return;
  }
  await leaveCentre(user);
  closePlacement(user);
  user.placed_from = todayKey();
  user.location = location;
  user.designation = designation;
  await user.save();
  await joinCentre(user);
}

module.exports = {
  NO_CENTRE,
  todayKey,
  sourceIds,
  wasStaffed,
  attributeRows,
  attributePhotos,
  loadCompletions,
  loadPhotos,
  leaveCentre,
  joinCentre,
  closePlacement,
  place,
};
