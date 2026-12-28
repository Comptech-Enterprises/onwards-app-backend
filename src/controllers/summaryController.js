const { User } = require("../models");
const { sendMail } = require("../services/mailService");
const { getMonthlyScores, getMonthlyTrend } = require("../services/monthlyScoreService");
const { getDayChecklists } = require("../services/dayChecklistService");

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function requestedDate(req) {
  return /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : todayKey();
}

// Same numbers as the phone's Home screen.
async function getDailySummary(req, res) {
  const date = requestedDate(req);
  const { rows } = await getDayChecklists(date);
  res.json({ date, rows });
}

async function getCentreChecklists(req, res) {
  const date = requestedDate(req);
  const { centres } = await getDayChecklists(date);
  res.json({ date, centres });
}

async function mayViewScores(req) {
  const caller = await User.findOne({ id: req.user.id, is_active: { $ne: false } });
  return !!caller && (caller.role === "manager" || caller.designation === "cm");
}

async function getMonthlySummary(req, res) {
  const month = req.query.month || todayKey().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: "month must be YYYY-MM." });
  }
  if (!(await mayViewScores(req))) {
    return res.status(403).json({ error: "Managers and CMs only." });
  }
  res.json(await getMonthlyScores(month));
}

async function getMonthlyTrendSummary(req, res) {
  if (!(await mayViewScores(req))) {
    return res.status(403).json({ error: "Managers and CMs only." });
  }
  res.json(await getMonthlyTrend());
}

async function sendSummaryEmail(req, res) {
  const to = (process.env.SUMMARY_TO || "operations@onwardworkspaces.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (to.length === 0) {
    return res.status(503).json({ ok: false, error: "No recipients configured." });
  }

  const { date, rows } = req.body;
  if (!Array.isArray(rows)) {
    return res.status(400).json({ ok: false, error: "Invalid data." });
  }

  const deadline = process.env.NOTIFY_DEADLINE || "12:30";
  const tableRows = rows
    .map((r) => {
      const done = Number(r.done) || 0;
      const total = Number(r.total) || 0;
      const pct = Number(r.pct) || 0;
      const onTime = r.onTime ? "Yes" : "No";
      return `<tr>
        <td>${escapeHtml(r.name)}</td>
        <td>${escapeHtml(r.location)}</td>
        <td>${done}</td>
        <td>${total}</td>
        <td>${pct}%</td>
        <td>${onTime}</td>
      </tr>`;
    })
    .join("");

  const html = `
    <p>Daily task summary for <strong>${escapeHtml(date)}</strong>.</p>
    <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
      <thead>
        <tr><th>CM</th><th>Property</th><th>Done</th><th>Total</th><th>Progress</th><th>On time (${escapeHtml(deadline)})</th></tr>
      </thead>
      <tbody>${tableRows || '<tr><td colspan="6">No employees.</td></tr>'}</tbody>
    </table>
  `;

  try {
    await sendMail({
      to,
      subject: `Daily task summary — ${escapeHtml(date)}`,
      html,
    });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.message });
  }

  res.json({ ok: true });
}

module.exports = {
  getDailySummary,
  getCentreChecklists,
  getMonthlySummary,
  getMonthlyTrendSummary,
  sendSummaryEmail,
};
