const { Issue, User, Alert } = require("../models");
const { sendMail } = require("./mailService");
const { sendToUser } = require("./pushService");
const { resolveUserHierarchy } = require("./hierarchyService");
const { statusLabel } = require("./issueSummary");
const { notifyUser } = require("../ws");

const HOUR_MS = 3600000;
const LIMIT_HOURS = { Unattended: 24, "In progress": 48 };
const ESCALATE_AFTER_HOURS = 24; // past the limit, and only after a first reminder
const REPEAT_FROM_HOUR = 10; // repeats go out once a day from 10:00

function indiaTime(date) {
  const local = new Date(new Date(date).getTime() + 5.5 * HOUR_MS).toISOString();
  return { day: local.slice(0, 10), hour: Number(local.slice(11, 13)) };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// When the issue entered its current status. Notes added without a status
// change do not count as moving it forward.
function stuckSince(issue) {
  let since = null;
  for (const step of issue.progress_history || []) {
    if (step.status !== issue.status) since = null;
    else if (!since) since = step.updated_at;
  }
  return since || issue.created_at;
}

// Returns null when nothing is due, otherwise what to send.
function reminderDue(issue, now) {
  const limit = LIMIT_HOURS[issue.status];
  if (!limit) return null;
  const since = stuckSince(issue);
  const hours = (now - new Date(since)) / HOUR_MS;
  if (!(hours >= limit)) return null;

  const sent = issue.reminders?.since === since ? issue.reminders : { count: 0, last_at: null };
  if (sent.count > 0) {
    const today = indiaTime(now);
    if (today.hour < REPEAT_FROM_HOUR || indiaTime(sent.last_at).day === today.day) return null;
  }
  return {
    since,
    hours,
    count: sent.count + 1,
    escalate: sent.count > 0 && hours >= limit + ESCALATE_AFTER_HOURS,
  };
}

async function peopleFor(issue, escalate) {
  const team = await resolveUserHierarchy(issue.user_id, { location: issue.location });
  const active = async (...ids) => {
    for (const id of ids) {
      const user = id && await User.findOne({ id, is_active: { $ne: false } }).lean();
      if (user) return user;
    }
    return null;
  };
  const people = [await active(issue.user_id), await active(issue.cm_id, team.cmId)];
  if (escalate) people.push(await active(issue.cluster_manager_id, team.clusterManagerId));
  return [...new Map(people.filter(Boolean).map((p) => [p.id, p])).values()];
}

const waitingText = (hours) => (hours < 48 ? `${Math.floor(hours)} hours` : `${Math.floor(hours / 24)} days`);

function buildReminderEmail(name, items) {
  const rows = items.map(({ issue, due }) => `
    <tr style="border-bottom:1px solid #EDF2F7;">
      <td style="padding:10px 8px;"><strong>${escapeHtml(issue.category)}</strong><br><span style="font-size:12px;color:#718096;">${escapeHtml(issue.location)}</span></td>
      <td style="padding:10px 8px;font-size:12px;color:#4A5568;">${escapeHtml((issue.notes || issue.description || "").slice(0, 160))}<br><span style="color:#A0AEC0;">Raised by ${escapeHtml(issue.employee_name)}</span></td>
      <td style="padding:10px 8px;text-align:center;font-weight:700;color:${issue.status === "Unattended" ? "#C62828" : "#E65100"};">${statusLabel(issue.status)}</td>
      <td style="padding:10px 8px;text-align:center;font-weight:700;">${waitingText(due.hours)}</td>
    </tr>`).join("");
  const many = items.length > 1;
  return {
    subject: many
      ? `Reminder: ${items.length} issues are waiting for action`
      : `Reminder: ${items[0].issue.category} issue at ${items[0].issue.location} is waiting for action`,
    html: `
    <div style="font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1a1a1a;line-height:1.5;max-width:680px;margin:0 auto;padding:24px;">
      <h1 style="color:#FF5A00;margin:0;font-size:22px;border-bottom:2px solid #FF5A00;padding-bottom:12px;">ONWARD WORKSPACES</h1>
      <p>Hi ${escapeHtml(name)},</p>
      <p>${many ? "These issues have" : "This issue has"} not moved forward. Please act on ${many ? "them" : "it"} and update the status in the app.</p>
      <table style="width:100%;border-collapse:collapse;text-align:left;font-size:13px;">
        <tr style="background:#EDF2F7;color:#4A5568;font-size:11px;text-transform:uppercase;">
          <th style="padding:8px;">Issue</th><th style="padding:8px;">Details</th><th style="padding:8px;text-align:center;">Status</th><th style="padding:8px;text-align:center;">Waiting</th>
        </tr>${rows}
      </table>
      <p style="font-size:12px;color:#718096;">You will get this once a day, except Sunday, until the status changes.</p>
    </div>`,
  };
}

async function sendAlert(user, issue, due) {
  const label = statusLabel(issue.status);
  const title = `⏰ Issue still ${label}: ${issue.category} at ${issue.location}`;
  const body = `No movement for ${waitingText(due.hours)}. Please update it to ${label === "New" ? "WIP or Done" : "Done"}.`;
  const alert = { id: `a-rem-${issue.id}-${user.id}-${Date.now()}`, userId: user.id, type: "issue_reminder", title, body };
  const now = new Date().toISOString();
  await Alert.create({ ...alert, message: body, is_read: false, created_at: now });
  notifyUser(user.id, "alert_created", { ...alert, createdAt: now });
  sendToUser(user.id, { title, body }, { type: "issue_reminder" }).catch(() => {});
}

async function sendStuckIssueReminders(now = new Date()) {
  const inbox = new Map();
  let reminded = 0;

  for (const issue of await Issue.find({ status: { $in: Object.keys(LIMIT_HOURS) } }).lean()) {
    try {
      const due = reminderDue(issue, now);
      if (!due) continue;
      const people = await peopleFor(issue, due.escalate);

      // Record it first, so a failure part-way never sends the same reminder every hour.
      // Skipped if someone moved the issue meanwhile.
      const saved = await Issue.updateOne(
        { id: issue.id, status: issue.status },
        { $set: { reminders: { since: due.since, count: due.count, last_at: now.toISOString() } } }
      );
      if (!saved.matchedCount) continue;
      reminded++;

      for (const user of people) {
        if (!inbox.has(user.id)) inbox.set(user.id, { user, items: [] });
        inbox.get(user.id).items.push({ issue, due });
        await sendAlert(user, issue, due);
      }
    } catch (err) {
      console.error(`[ISSUE REMINDER ERROR] ${issue.id}:`, err.message);
    }
  }

  // One email per person, however many issues they have.
  let emails = 0;
  for (const { user, items } of inbox.values()) {
    if (!user.email) continue;
    try {
      await sendMail({ to: user.email, ...buildReminderEmail(user.name, items) });
      emails++;
    } catch (err) {
      console.error(`[ISSUE REMINDER ERROR] Email to ${user.id}:`, err.message);
    }
  }

  if (reminded) console.log(`[ISSUE REMINDER] ${reminded} issue(s), ${inbox.size} people, ${emails} email(s)`);
  return { reminded, people: inbox.size, emails };
}

module.exports = { sendStuckIssueReminders, reminderDue, stuckSince, buildReminderEmail };
