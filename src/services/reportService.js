const { User, Task, Completion, ChecklistPhoto, Visitor, Issue, UserTask, Alert } = require("../models");
const { deleteFromR2 } = require("../config/r2");
const { sendMail, REPORT_RECIPIENTS } = require("./mailService");
const { sendToUser } = require("./pushService");
const { loadCompletions } = require("./centreHistoryService");
const { freezePastMonths } = require("./monthlyScoreService");

const BILLS_ONLY_LOCATIONS = [
  "41, Okhla Phase 3",
  "Noida Sector 132",

];

function isBillsOnlyUser(user) {
  if (!user) return false;
  if (BILLS_ONLY_LOCATIONS.includes(user.location)) return true;
  return false;
}

function todayKey(offsetDays = 0) {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getEmailStyles() {
  return `
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    color: #1a1a1a;
    line-height: 1.5;
    max-width: 680px;
    margin: 0 auto;
    padding: 24px;
    background: #ffffff;
  `;
}

function getHeaderHtml(title, subtitle, badgeText) {
  return `
    <div style="border-bottom: 2px solid #FF5A00; padding-bottom: 16px; margin-bottom: 24px;">
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <h1 style="color: #FF5A00; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">ONWARD WORKSPACES</h1>
        ${badgeText ? `<span style="background: #FFF0E6; color: #FF5A00; padding: 4px 12px; border-radius: 12px; font-size: 12px; font-weight: 700; border: 1px solid #FFD1B3;">${escapeHtml(badgeText)}</span>` : ""}
      </div>
      <h2 style="color: #2D3748; margin: 12px 0 4px 0; font-size: 18px; font-weight: 700;">${escapeHtml(title)}</h2>
      <p style="color: #718096; margin: 0; font-size: 13px;">${escapeHtml(subtitle)}</p>
    </div>
  `;
}

function getFooterHtml() {
  return `
    <div style="margin-top: 32px; padding-top: 16px; border-top: 1px solid #E2E8F0; font-size: 11px; color: #A0AEC0; text-align: center;">
      <p style="margin: 0;">Automated Operations & Quality Audit Report • Onward Workspaces</p>
      <p style="margin: 4px 0 0 0;">This email was automatically generated and sent to designated management stakeholders.</p>
    </div>
  `;
}

// -------------------------------------------------------------
// 1. DAILY REPORT (Ravi Pawar & Abhishek Gupta)
// -------------------------------------------------------------
async function generateAndSendDailyReport(targetDate = todayKey(), customRecipients = null) {
  const users = await User.find({ role: "employee", is_active: true });
  const cmList = users.filter((u) => u.designation === "cm" && !isBillsOnlyUser(u));

  const completions = await loadCompletions({ periodKey: targetDate });

  const compMap = {};
  for (const c of completions) {
    if (!compMap[c.userId]) compMap[c.userId] = {};
    compMap[c.userId][c.taskId] = c.completed_at;
  }

  // Calculate CM & Group Scores
  const cmReport = cmList.map((cm) => {
    const supervisors = users.filter((e) => e.supervisor_id === cm.id);
    const groups = {};

    if (supervisors.length === 0) {
      groups[cm.location || "Direct Centre"] = [cm];
    } else {
      supervisors.forEach((s) => {
        const loc = s.location || cm.location || "Direct Centre";
        if (!groups[loc]) groups[loc] = [];
        groups[loc].push(s);
      });
      if (cm.location && cm.location !== "All centres" && !groups[cm.location]) {
        groups[cm.location] = [];
      }
    }

    const groupStats = Object.entries(groups).map(([loc, emps]) => {
      const team = emps.length > 0 ? emps : [cm];
      const doneTaskIds = new Set();
      team.forEach((emp) => {
        Object.keys(compMap[emp.id] || {}).forEach((t) => doneTaskIds.add(t));
      });
      const done = doneTaskIds.size;
      const total = 97;
      const pct = Math.round((done / total) * 100);
      return { loc, emps: emps.length > 0 ? emps.map((e) => e.name).join(", ") : cm.name, done, total, pct };
    });

    const totalGroupPct = groupStats.reduce((sum, g) => sum + g.pct, 0);
    const avgScore = groupStats.length > 0
      ? Math.round(totalGroupPct / groupStats.length)
      : 0;

    return {
      cm,
      groups: groupStats,
      avgScore,
    };
  });

  cmReport.sort((a, b) => b.avgScore - a.avgScore);

  const totalCentres = cmReport.length;
  const overallAvg = totalCentres > 0
    ? Math.round(cmReport.reduce((sum, r) => sum + r.avgScore, 0) / totalCentres)
    : 0;

  // Build HTML Table
  let tableRows = "";
  for (const r of cmReport) {
    const groupBadges = r.groups.map((g) => `
      <div style="margin-bottom: 4px; font-size: 12px;">
        <strong>${escapeHtml(g.loc)}</strong> (${escapeHtml(g.emps)}): 
        <span style="color: ${g.pct >= 80 ? '#2E7D32' : g.pct >= 50 ? '#E65100' : '#C62828'}; font-weight: 700;">
          ${g.done}/${g.total} (${g.pct}%)
        </span>
      </div>
    `).join("");

    const scoreColor = r.avgScore >= 80 ? "#2E7D32" : r.avgScore >= 50 ? "#E65100" : "#C62828";

    tableRows += `
      <tr style="border-bottom: 1px solid #EDF2F7;">
        <td style="padding: 12px; font-weight: 700; color: #2D3748;">
          ${escapeHtml(r.cm.name)}
          <div style="font-size: 11px; font-weight: 400; color: #718096;">Manager: ${r.cm.manager_id === "m-ravi" ? "Ravi Pawar" : "Abhishek Gupta"}</div>
        </td>
        <td style="padding: 12px;">${groupBadges}</td>
        <td style="padding: 12px; text-align: center; font-size: 16px; font-weight: 800; color: ${scoreColor};">
          ${r.avgScore}%
        </td>
        <td style="padding: 12px; text-align: center;">
          <span style="padding: 4px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; background: ${r.avgScore >= 80 ? '#E8F5E9; color: #2E7D32;' : '#FFEBEE; color: #C62828;'}">
            ${r.avgScore >= 80 ? "ON TRACK" : "NEEDS ACTION"}
          </span>
        </td>
      </tr>
    `;
  }

  const html = `
    <div style="${getEmailStyles()}">
      ${getHeaderHtml("Daily Centre Task Summary", `Operations & Checklist Status for ${targetDate}`, "DAILY REPORT")}
      
      <div style="display: flex; gap: 12px; margin-bottom: 24px;">
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Overall Average</div>
          <div style="font-size: 22px; font-weight: 800; color: #FF5A00; margin-top: 4px;">${overallAvg}%</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Total CM Clusters</div>
          <div style="font-size: 22px; font-weight: 800; color: #2D3748; margin-top: 4px;">${totalCentres}</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Total Completions</div>
          <div style="font-size: 22px; font-weight: 800; color: #2E7D32; margin-top: 4px;">${completions.length}</div>
        </div>
      </div>

      <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
        <thead>
          <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px;">
            <th style="padding: 10px 12px;">Community Manager</th>
            <th style="padding: 10px 12px;">Centres & Ground Staff</th>
            <th style="padding: 10px 12px; text-align: center;">CM Avg</th>
            <th style="padding: 10px 12px; text-align: center;">Status</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows || '<tr><td colspan="4" style="padding: 16px; text-align: center;">No data available for today.</td></tr>'}
        </tbody>
      </table>

      ${getFooterHtml()}
    </div>
  `;

  const recipients = customRecipients || REPORT_RECIPIENTS.daily;
  return await sendMail({
    to: recipients,
    subject: `Daily Operations Summary — ${targetDate} (${overallAvg}% Average)`,
    html,
  });
}

// -------------------------------------------------------------
// 2. WEEKLY REPORT (Mannat Jain & Vineeta Sanduja)
// -------------------------------------------------------------
async function generateAndSendWeeklyReport(startDate = todayKey(-7), endDate = todayKey(), customRecipients = null) {
  const users = await User.find({ role: "employee", is_active: true });
  const cmList = users.filter((u) => u.designation === "cm" && !isBillsOnlyUser(u));

  const completions = await loadCompletions({
    periodKey: { $gte: startDate, $lte: endDate },
  });

  const periodIssues = await Issue.find({
    created_at: { $gte: startDate, $lte: `${endDate}T23:59:59` },
  });

  const periodVisitors = await Visitor.find({
    visit_date: { $gte: startDate, $lte: endDate },
  });

  const doneMap = {};
  for (const c of completions) {
    doneMap[c.userId] = (doneMap[c.userId] || 0) + 1;
  }

  // Calculate 7-day average metrics
  const cmScores = cmList.map((cm) => {
    const supervisors = users.filter((e) => e.supervisor_id === cm.id);
    const team = supervisors.length > 0 ? supervisors : [cm];
    const totalDone = team.reduce((sum, e) => sum + (doneMap[e.id] || 0), 0);
    const expected = team.length * 97 * 6; // 6 working days (Sunday off)
    const weeklyPct = expected > 0 ? Math.min(100, Math.round((totalDone / expected) * 100)) : 0;
    return {
      name: cm.name,
      location: cm.location,
      supervisors: team.map((e) => e.name).join(", "),
      totalDone,
      weeklyPct,
    };
  });

  cmScores.sort((a, b) => b.weeklyPct - a.weeklyPct);
  const avgWeekly = cmScores.length > 0 ? Math.round(cmScores.reduce((s, c) => s + c.weeklyPct, 0) / cmScores.length) : 0;

  const topScore = cmScores.length > 0 ? cmScores[0].weeklyPct : 0;
  const topPerformers = cmScores.filter((c) => c.weeklyPct === topScore);
  const topNames = topPerformers.map((c) => c.name).join(", ");

  let tableRows = cmScores.map((c) => {
    const isTop = c.weeklyPct === topScore && topScore > 0;
    return `
    <tr style="border-bottom: 1px solid #EDF2F7;${isTop ? ' background: #F0FFF4;' : ''}">
      <td style="padding: 10px 12px; font-weight: 700; color: #2D3748;">
        ${isTop ? '&#11088; ' : ''}${escapeHtml(c.name)}
      </td>
      <td style="padding: 10px 12px; color: #4A5568;">${escapeHtml(c.location)}</td>
      <td style="padding: 10px 12px; color: #718096; font-size: 12px;">${escapeHtml(c.supervisors)}</td>
      <td style="padding: 10px 12px; text-align: center; font-weight: 800; color: ${c.weeklyPct >= 80 ? '#2E7D32' : '#FF5A00'};">
        ${c.weeklyPct}%
      </td>
    </tr>
  `}).join("");

  const topPerformerHtml = topScore > 0 ? `
      <div style="background: #F0FFF4; border: 1px solid #C6F6D5; border-radius: 8px; padding: 16px; margin-bottom: 24px; text-align: center;">
        <div style="font-size: 11px; color: #276749; text-transform: uppercase; font-weight: 600; margin-bottom: 4px;">Top Performer${topPerformers.length > 1 ? 's' : ''} This Week</div>
        <div style="font-size: 18px; font-weight: 800; color: #2E7D32;">${escapeHtml(topNames)}</div>
        <div style="font-size: 13px; color: #276749; margin-top: 4px;">Score: ${topScore}%</div>
      </div>
  ` : "";

  const html = `
    <div style="${getEmailStyles()}">
      ${getHeaderHtml("Weekly Executive Operations Review", `Performance Overview (${startDate} to ${endDate})`, "WEEKLY REPORT")}

      ${topPerformerHtml}

      <div style="display: flex; gap: 12px; margin-bottom: 24px;">
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Weekly Audit Avg</div>
          <div style="font-size: 22px; font-weight: 800; color: #FF5A00; margin-top: 4px;">${avgWeekly}%</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Total Visitors Logged</div>
          <div style="font-size: 22px; font-weight: 800; color: #2D3748; margin-top: 4px;">${periodVisitors.length}</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Issues Reported</div>
          <div style="font-size: 22px; font-weight: 800; color: #C62828; margin-top: 4px;">${periodIssues.length}</div>
        </div>
      </div>

      <h3 style="color: #2D3748; font-size: 14px; margin-bottom: 8px;">Centre Performance Ranking</h3>
      <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
        <thead>
          <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase;">
            <th style="padding: 8px 12px;">CM</th>
            <th style="padding: 8px 12px;">Centre Location</th>
            <th style="padding: 8px 12px;">Supervisors</th>
            <th style="padding: 8px 12px; text-align: center;">7-Day Score</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>

      ${getFooterHtml()}
    </div>
  `;

  // Include CM emails in weekly report recipients
  const cmEmails = cmList.map((c) => c.email).filter(Boolean);
  const baseRecipients = customRecipients || REPORT_RECIPIENTS.weekly;
  const allRecipients = [...new Set([...baseRecipients, ...cmEmails])];

  const mailResult = await sendMail({
    to: allRecipients,
    subject: `Weekly Operations Performance Report (${startDate} - ${endDate})`,
    html,
  });

  for (const cm of cmScores) {
    sendToUser(cm.id, {
      title: "Weekly Performance Report",
      body: `Your score: ${cm.weeklyPct}%. ${cm.weeklyPct === topScore && topScore > 0 ? "You're the top performer this week!" : `Top: ${topNames} (${topScore}%)`}`,
    }, { type: "weekly_report" }).catch(() => {});
  }

  return mailResult;
}

// -------------------------------------------------------------
// 3. MONTHLY REPORT (Ravi, Abhishek, Vineeta & Mannat)
// -------------------------------------------------------------
async function generateAndSendMonthlyReport(year = new Date().getFullYear(), month = new Date().getMonth() + 1, customRecipients = null) {
  const monthStr = String(month).padStart(2, "0");
  const prefix = `${year}-${monthStr}`;

  const users = await User.find({ role: "employee", is_active: true });
  const cmList = users.filter((u) => u.designation === "cm" && !isBillsOnlyUser(u));

  const completions = await loadCompletions({
    periodKey: { $regex: new RegExp(`^${prefix}`) },
  });

  const photos = await ChecklistPhoto.find({
    periodKey: { $regex: new RegExp(`^${prefix}`) },
  });

  const monthName = new Date(year, month - 1, 1).toLocaleString("default", { month: "long", year: "numeric" });
  const daysInMonth = new Date(year, month, 0).getDate();

  // Build weekly boundaries (Mon-Sun) that fall within this month
  const weeks = [];
  const monthStart = new Date(year, month - 1, 1);
  const monthEnd = new Date(year, month - 1, daysInMonth);
  let weekStart = new Date(monthStart);
  // Align to Monday
  const dayOfWeek = weekStart.getDay();
  if (dayOfWeek !== 1) {
    weekStart.setDate(weekStart.getDate() - ((dayOfWeek + 6) % 7));
  }
  while (weekStart <= monthEnd) {
    const ws = new Date(Math.max(weekStart.getTime(), monthStart.getTime()));
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);
    const we = new Date(Math.min(weekEnd.getTime(), monthEnd.getTime()));
    // Count working days (exclude Sunday)
    let workingDays = 0;
    const countD = new Date(ws);
    while (countD <= we) {
      if (countD.getDay() !== 0) workingDays++;
      countD.setDate(countD.getDate() + 1);
    }
    weeks.push({
      start: ws.toISOString().slice(0, 10),
      end: we.toISOString().slice(0, 10),
      days: workingDays,
    });
    weekStart.setDate(weekStart.getDate() + 7);
  }

  // Build per-day completion map for efficient weekly scoring
  const dayUserMap = {};
  for (const c of completions) {
    if (!dayUserMap[c.periodKey]) dayUserMap[c.periodKey] = {};
    dayUserMap[c.periodKey][c.userId] = (dayUserMap[c.periodKey][c.userId] || 0) + 1;
  }

  // For each CM, compute weekly scores then average them
  const cmRows = cmList.map((cm) => {
    const supervisors = users.filter((e) => e.supervisor_id === cm.id);
    const team = supervisors.length > 0 ? supervisors : [cm];

    const weeklyScores = weeks.map((w) => {
      let totalDone = 0;
      const d = new Date(w.start);
      const endD = new Date(w.end);
      while (d <= endD) {
        if (d.getDay() !== 0) { // Skip Sunday
          const dk = d.toISOString().slice(0, 10);
          for (const emp of team) {
            totalDone += (dayUserMap[dk] && dayUserMap[dk][emp.id]) || 0;
          }
        }
        d.setDate(d.getDate() + 1);
      }
      const expected = team.length * 97 * w.days;
      return expected > 0 ? Math.min(100, Math.round((totalDone / expected) * 100)) : 0;
    });

    const monthlyScore = weeklyScores.length > 0
      ? Math.round(weeklyScores.reduce((s, v) => s + v, 0) / weeklyScores.length)
      : 0;

    const totalDone = team.reduce((sum, e) => {
      let t = 0;
      for (const dk in dayUserMap) {
        t += (dayUserMap[dk][e.id] || 0);
      }
      return sum + t;
    }, 0);

    return {
      cmId: cm.id,
      name: cm.name,
      email: cm.email,
      location: cm.location,
      supervisors: team.map((e) => e.name).join(", "),
      score: monthlyScore,
      weeklyScores,
      totalDone,
    };
  });

  cmRows.sort((a, b) => b.score - a.score);
  const monthAvg = cmRows.length > 0 ? Math.round(cmRows.reduce((s, c) => s + c.score, 0) / cmRows.length) : 0;

  const topScore = cmRows.length > 0 ? cmRows[0].score : 0;
  const topPerformers = cmRows.filter((c) => c.score === topScore);
  const topNames = topPerformers.map((c) => c.name).join(", ");

  let tableRows = cmRows.map((r) => {
    const isTop = r.score === topScore && topScore > 0;
    return `
    <tr style="border-bottom: 1px solid #EDF2F7;${isTop ? ' background: #F0FFF4;' : ''}">
      <td style="padding: 10px 12px; font-weight: 700; color: #2D3748;">
        ${isTop ? '&#11088; ' : ''}${escapeHtml(r.name)}
      </td>
      <td style="padding: 10px 12px; color: #4A5568;">${escapeHtml(r.location)}</td>
      <td style="padding: 10px 12px; text-align: center; font-weight: 800; color: ${r.score >= 80 ? '#2E7D32' : '#FF5A00'};">
        ${r.score}%
      </td>
      <td style="padding: 10px 12px; text-align: center; color: #718096; font-size: 12px;">${r.totalDone}</td>
    </tr>
  `}).join("");

  const topPerformerHtml = topScore > 0 ? `
      <div style="background: #F0FFF4; border: 1px solid #C6F6D5; border-radius: 8px; padding: 16px; margin-bottom: 24px; text-align: center;">
        <div style="font-size: 11px; color: #276749; text-transform: uppercase; font-weight: 600; margin-bottom: 4px;">Top Performer${topPerformers.length > 1 ? 's' : ''} — ${escapeHtml(monthName)}</div>
        <div style="font-size: 18px; font-weight: 800; color: #2E7D32;">${escapeHtml(topNames)}</div>
        <div style="font-size: 13px; color: #276749; margin-top: 4px;">Monthly Score (Avg of Weekly): ${topScore}%</div>
      </div>
  ` : "";

  const html = `
    <div style="${getEmailStyles()}">
      ${getHeaderHtml(`Monthly Audit & Operations Report`, `Comprehensive Performance Summary for ${monthName}`, "MONTHLY REPORT")}

      ${topPerformerHtml}

      <div style="display: flex; gap: 12px; margin-bottom: 24px;">
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Monthly Compliance Avg</div>
          <div style="font-size: 22px; font-weight: 800; color: #FF5A00; margin-top: 4px;">${monthAvg}%</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Total Tasks Executed</div>
          <div style="font-size: 22px; font-weight: 800; color: #2E7D32; margin-top: 4px;">${completions.length}</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Audit Photos Logged</div>
          <div style="font-size: 22px; font-weight: 800; color: #2D3748; margin-top: 4px;">${photos.length}</div>
        </div>
      </div>

      <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
        <thead>
          <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase;">
            <th style="padding: 8px 12px;">CM</th>
            <th style="padding: 8px 12px;">Centre Location</th>
            <th style="padding: 8px 12px; text-align: center;">Monthly Score</th>
            <th style="padding: 8px 12px; text-align: center;">Completed Tasks</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>

      <div style="margin-top: 20px; padding: 12px; background: #FFF9F5; border: 1px solid #FFE4D6; border-radius: 6px; font-size: 12px; color: #A04A00;">
        <strong>Retention Policy Notice:</strong> Audit photos for ${monthName} have been processed. In accordance with policy, image storage will now be cleaned up to optimize Cloudflare storage, while task completion data remains preserved for quarterly reporting.
      </div>

      ${getFooterHtml()}
    </div>
  `;

  const recipients = customRecipients || REPORT_RECIPIENTS.monthly;
  const result = await sendMail({
    to: recipients,
    subject: `Monthly Operations Audit Report — ${monthName} (${monthAvg}% Compliance)`,
    html,
  });

  // Automatically execute image cleanup for this completed month!
  try {
    await cleanupMonthlyImages(prefix);
  } catch (err) {
    console.error("[CLEANUP] Post-monthly image cleanup error:", err.message);
  }

  // Send individual performance emails to each CM
  try {
    await sendMonthlyPerformanceEmailToCMs(cmRows, monthName, topNames, topScore);
  } catch (err) {
    console.error("[CM-EMAIL] Monthly CM performance email failed:", err.message);
  }

  for (const cm of cmRows) {
    sendToUser(cm.cmId, {
      title: `Monthly Report — ${monthName}`,
      body: `Your score: ${cm.score}%. ${cm.score === topScore && topScore > 0 ? "Top performer this month!" : `Top: ${topNames} (${topScore}%)`}`,
    }, { type: "monthly_report" }).catch(() => {});
  }

  return result;
}

// -------------------------------------------------------------
// 3b. MONTHLY INDIVIDUAL CM PERFORMANCE EMAIL
// -------------------------------------------------------------
async function sendMonthlyPerformanceEmailToCMs(cmRows, monthName, topNames, topScore) {
  let sent = 0;
  let skipped = 0;

  const rankingRows = cmRows.map((r, idx) => {
    const isTop = r.score === topScore && topScore > 0;
    return `
    <tr style="border-bottom: 1px solid #EDF2F7;${isTop ? ' background: #F0FFF4;' : ''}">
      <td style="padding: 8px 12px; font-weight: 600; color: #4A5568;">${idx + 1}</td>
      <td style="padding: 8px 12px; font-weight: 700; color: #2D3748;">
        ${isTop ? '&#11088; ' : ''}${escapeHtml(r.name)}
      </td>
      <td style="padding: 8px 12px; color: #4A5568;">${escapeHtml(r.location)}</td>
      <td style="padding: 8px 12px; text-align: center; font-weight: 800; color: ${r.score >= 80 ? '#2E7D32' : '#FF5A00'};">
        ${r.score}%
      </td>
    </tr>
  `}).join("");

  for (const cm of cmRows) {
    if (!cm.email) {
      skipped++;
      continue;
    }

    const isTopPerformer = cm.score === topScore && topScore > 0;

    let personalMessage;
    if (isTopPerformer) {
      personalMessage = `
        <div style="background: #F0FFF4; border: 1px solid #C6F6D5; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <div style="font-size: 16px; font-weight: 700; color: #2E7D32; margin-bottom: 8px;">
            Congratulations, ${escapeHtml(cm.name)}! &#127942;
          </div>
          <div style="font-size: 14px; color: #276749;">
            You are the <strong>top performer</strong> for ${escapeHtml(monthName)} with a score of <strong>${cm.score}%</strong>. Good job! Keep up the excellent work.
          </div>
        </div>
      `;
    } else {
      personalMessage = `
        <div style="background: #F7FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <div style="font-size: 16px; font-weight: 700; color: #2D3748; margin-bottom: 8px;">
            Hi ${escapeHtml(cm.name)},
          </div>
          <div style="font-size: 14px; color: #4A5568;">
            Your monthly score for ${escapeHtml(monthName)} is <strong>${cm.score}%</strong>.
            This month's top performer${topNames.includes(",") ? 's are' : ' is'} <strong>${escapeHtml(topNames)}</strong> with ${topScore}%.
            Keep pushing — every improvement counts!
          </div>
        </div>
      `;
    }

    const html = `
      <div style="${getEmailStyles()}">
        ${getHeaderHtml("Monthly Performance Report", `Your performance summary for ${escapeHtml(monthName)}`, "PERFORMANCE")}

        ${personalMessage}

        <div style="display: flex; gap: 12px; margin-bottom: 24px;">
          <div style="flex: 1; background: #FFF0E6; border: 1px solid #FFD1B3; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #A04A00; text-transform: uppercase; font-weight: 600;">Your Score</div>
            <div style="font-size: 22px; font-weight: 800; color: #FF5A00; margin-top: 4px;">${cm.score}%</div>
          </div>
          <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Your Rank</div>
            <div style="font-size: 22px; font-weight: 800; color: #2D3748; margin-top: 4px;">#${cmRows.indexOf(cm) + 1} of ${cmRows.length}</div>
          </div>
          <div style="flex: 1; background: #F0FFF4; border: 1px solid #C6F6D5; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #276749; text-transform: uppercase; font-weight: 600;">Top Score</div>
            <div style="font-size: 22px; font-weight: 800; color: #2E7D32; margin-top: 4px;">${topScore}%</div>
          </div>
        </div>

        <h3 style="color: #2D3748; font-size: 14px; margin-bottom: 8px;">Full Ranking — ${escapeHtml(monthName)}</h3>
        <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
          <thead>
            <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase;">
              <th style="padding: 8px 12px;">Rank</th>
              <th style="padding: 8px 12px;">CM</th>
              <th style="padding: 8px 12px;">Centre</th>
              <th style="padding: 8px 12px; text-align: center;">Score</th>
            </tr>
          </thead>
          <tbody>
            ${rankingRows}
          </tbody>
        </table>

        ${getFooterHtml()}
      </div>
    `;

    try {
      await sendMail({
        to: cm.email,
        subject: `Your ${monthName} Performance Report — ${cm.score}%`,
        html,
      });
      sent++;
    } catch (err) {
      console.error(`[CM-EMAIL] Failed to send to ${cm.email} for ${cm.name}:`, err.message);
    }
  }

  console.log(`[CM-EMAIL] Monthly performance emails: ${sent} sent, ${skipped} skipped (no email).`);
  return { sent, skipped };
}

// -------------------------------------------------------------
// 4. QUARTERLY REPORT (Vineeta, Mannat & Anil Purdhani)
// -------------------------------------------------------------
async function generateAndSendQuarterlyReport(year = new Date().getFullYear(), quarter = Math.floor((new Date().getMonth() + 3) / 3), customRecipients = null) {
  const quarterMonths = {
    1: ["01", "02", "03"],
    2: ["04", "05", "06"],
    3: ["07", "08", "09"],
    4: ["10", "11", "12"],
  };

  const months = quarterMonths[quarter] || quarterMonths[1];
  const quarterLabel = `Q${quarter} ${year} (${months[0]}/${year} - ${months[2]}/${year})`;

  const users = await User.find({ role: "employee", is_active: true });
  const cmList = users.filter((u) => u.designation === "cm" && !isBillsOnlyUser(u));

  const startPrefix = `${year}-${months[0]}-01`;
  const endPrefix = `${year}-${months[2]}-31`;

  const completions = await loadCompletions({
    periodKey: { $gte: startPrefix, $lte: endPrefix },
  });

  const qVisitors = await Visitor.find({
    visit_date: { $gte: startPrefix, $lte: endPrefix },
  });

  const qIssues = await Issue.find({
    created_at: { $gte: startPrefix, $lte: `${endPrefix}T23:59:59` },
  });

  const doneMap = {};
  for (const c of completions) {
    doneMap[c.userId] = (doneMap[c.userId] || 0) + 1;
  }

  const cmRows = cmList.map((cm) => {
    const supervisors = users.filter((e) => e.supervisor_id === cm.id);
    const team = supervisors.length > 0 ? supervisors : [cm];
    const totalDone = team.reduce((sum, e) => sum + (doneMap[e.id] || 0), 0);
    const expected = team.length * 97 * 90;
    const score = expected > 0 ? Math.min(100, Math.round((totalDone / expected) * 100)) : 0;
    return {
      name: cm.name,
      location: cm.location,
      score,
      totalDone,
    };
  });

  cmRows.sort((a, b) => b.score - a.score);
  const qAvg = cmRows.length > 0 ? Math.round(cmRows.reduce((s, c) => s + c.score, 0) / cmRows.length) : 0;

  let tableRows = cmRows.map((r) => `
    <tr style="border-bottom: 1px solid #EDF2F7;">
      <td style="padding: 10px 12px; font-weight: 700; color: #2D3748;">${escapeHtml(r.name)}</td>
      <td style="padding: 10px 12px; color: #4A5568;">${escapeHtml(r.location)}</td>
      <td style="padding: 10px 12px; text-align: center; font-weight: 800; color: ${r.score >= 80 ? '#2E7D32' : '#FF5A00'};">
        ${r.score}%
      </td>
      <td style="padding: 10px 12px; text-align: center; color: #718096; font-size: 12px;">${r.totalDone}</td>
    </tr>
  `).join("");

  const html = `
    <div style="${getEmailStyles()}">
      ${getHeaderHtml(`Quarterly Operations & Facility Report`, `Executive Performance Summary for ${quarterLabel}`, "QUARTERLY REPORT")}

      <div style="display: flex; gap: 12px; margin-bottom: 24px;">
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Quarterly Audit Score</div>
          <div style="font-size: 22px; font-weight: 800; color: #FF5A00; margin-top: 4px;">${qAvg}%</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Quarterly Footfall</div>
          <div style="font-size: 22px; font-weight: 800; color: #2D3748; margin-top: 4px;">${qVisitors.length}</div>
        </div>
        <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
          <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Maintenance Issues</div>
          <div style="font-size: 22px; font-weight: 800; color: #C62828; margin-top: 4px;">${qIssues.length}</div>
        </div>
      </div>

      <h3 style="color: #2D3748; font-size: 14px; margin-bottom: 8px;">Quarterly Centre Performance Matrix</h3>
      <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 13px;">
        <thead>
          <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase;">
            <th style="padding: 8px 12px;">CM</th>
            <th style="padding: 8px 12px;">Centre Location</th>
            <th style="padding: 8px 12px; text-align: center;">Quarter Score</th>
            <th style="padding: 8px 12px; text-align: center;">Tasks Completed</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>

      <div style="margin-top: 20px; padding: 12px; background: #F7FAFC; border: 1px solid #E2E8F0; border-radius: 6px; font-size: 12px; color: #4A5568;">
        <strong>Quarterly Data Retention Notice:</strong> Now that the quarterly report has concluded, historical task logs older than 90 days will be cleaned up in accordance with our 3-month retention policy.
      </div>

      ${getFooterHtml()}
    </div>
  `;

  const recipients = customRecipients || REPORT_RECIPIENTS.quarterly;
  const result = await sendMail({
    to: recipients,
    subject: `Quarterly Executive Operations Report — ${quarterLabel} (${qAvg}% Score)`,
    html,
  });

  // Automatically execute 90-day historical data cleanup!
  try {
    const cutoffDate = todayKey(-90);
    await cleanupQuarterlyData(cutoffDate);
  } catch (err) {
    console.error("[CLEANUP] Post-quarterly data cleanup error:", err.message);
  }

  return result;
}

// -------------------------------------------------------------
// 5. DATA CLEANUP ROUTINES
// -------------------------------------------------------------

// Monthly Image Cleanup: Deletes R2 images and checklist_photos records for a given month prefix (e.g. "2026-08")
async function cleanupMonthlyImages(monthPrefix) {
  console.log(`[CLEANUP] Starting monthly image cleanup for prefix: ${monthPrefix}...`);

  const photos = await ChecklistPhoto.find({
    periodKey: { $regex: new RegExp(`^${monthPrefix}`) },
  });

  let deletedFromR2 = 0;
  let deletedRecords = 0;

  for (const p of photos) {
    if (p.photo_url) {
      try {
        await deleteFromR2(p.photo_url);
        deletedFromR2++;
      } catch (err) {
        console.warn(`[CLEANUP] Could not delete R2 photo ${p.photo_url}:`, err.message);
      }
    }
    await ChecklistPhoto.deleteOne({ id: p.id });
    deletedRecords++;
  }

  console.log(`[CLEANUP] Monthly Image Cleanup Finished: ${deletedFromR2} R2 images deleted, ${deletedRecords} DB records removed.`);
  return { deletedFromR2, deletedRecords };
}

// Quarterly Data Cleanup: Purges completions older than 90 days
async function cleanupQuarterlyData(cutoffDateStr = todayKey(-90)) {
  console.log(`[CLEANUP] Starting 90-day quarterly data cleanup for records older than: ${cutoffDateStr}...`);

  // Monthly scores are calculated from these records, so save them before purging.
  await freezePastMonths();

  const result = await Completion.deleteMany({
    periodKey: { $lt: cutoffDateStr },
  });

  const deleted = result.deletedCount || 0;
  console.log(`[CLEANUP] Quarterly Data Cleanup Finished: ${deleted} old completion records purged.`);
  return { deleted };
}

// -------------------------------------------------------------
// 6. DEADLINE REMINDER (Individual Pending Task Emails)
// -------------------------------------------------------------
async function sendDeadlineReminders(testRecipientOverride = null) {
  const today = todayKey();
  const deadline = process.env.NOTIFY_DEADLINE || "12:30";

  const employees = await User.find({ role: "employee", is_active: true });
  const allTasks = await Task.find({});
  const completions = await Completion.find({ periodKey: today });

  const taskMap = {};
  for (const t of allTasks) taskMap[t.id] = t;

  const completedMap = {};
  for (const c of completions) {
    if (!completedMap[c.userId]) completedMap[c.userId] = new Set();
    completedMap[c.userId].add(c.taskId);
  }

  // Build per-location completed set (tasks are shared across centre staff)
  const locationUsers = {};
  for (const emp of employees) {
    const loc = (emp.location || "").trim().toLowerCase();
    if (!loc) continue;
    if (!locationUsers[loc]) locationUsers[loc] = [];
    locationUsers[loc].push(emp.id);
  }
  const locationCompletedMap = {};
  for (const [loc, userIds] of Object.entries(locationUsers)) {
    const locSet = new Set();
    for (const uid of userIds) {
      const userSet = completedMap[uid];
      if (userSet) userSet.forEach((tid) => locSet.add(tid));
    }
    locationCompletedMap[loc] = locSet;
  }

  let emailsSent = 0;
  let alertsCreated = 0;
  let skippedNoEmail = 0;

  for (const emp of employees) {
    const assignedTasks = await UserTask.find({ userId: emp.id });
    const totalAssigned = assignedTasks.length;
    if (totalAssigned === 0) continue;

    const empLoc = (emp.location || "").trim().toLowerCase();
    const completedSet = locationCompletedMap[empLoc] || completedMap[emp.id] || new Set();
    const pendingTaskIds = assignedTasks.filter((t) => !completedSet.has(t.taskId));
    const pendingCount = pendingTaskIds.length;

    if (pendingCount === 0) continue;

    const doneCount = totalAssigned - pendingCount;
    const pct = Math.round((doneCount / totalAssigned) * 100);

    const pendingCategories = {};
    for (const ut of pendingTaskIds) {
      const task = taskMap[ut.taskId];
      const category = task ? task.category : "Other";
      pendingCategories[category] = (pendingCategories[category] || 0) + 1;
    }

    const deadlineTitle = `Deadline Reminder: ${pendingCount} pending task${pendingCount > 1 ? "s" : ""}`;
    const deadlineBody = `You have ${pendingCount} of ${totalAssigned} tasks still pending for today (${today}). Deadline was ${deadline}. Please complete them as soon as possible.`;

    await Alert.create({
      id: `a-${Date.now()}-${emp.id}`,
      userId: emp.id,
      type: "warning",
      title: deadlineTitle,
      body: deadlineBody,
      is_read: false,
      created_at: new Date().toISOString(),
    });
    alertsCreated++;

    sendToUser(emp.id, { title: deadlineTitle, body: deadlineBody }, { type: "deadline_reminder" }).catch(() => {});

    const recipientEmail = testRecipientOverride || emp.email;
    if (!recipientEmail) {
      skippedNoEmail++;
      continue;
    }

    const categoryRows = Object.entries(pendingCategories).map(([category, count]) => `
      <tr style="border-bottom: 1px solid #EDF2F7;">
        <td style="padding: 10px 12px; font-weight: 600; color: #4A5568; font-size: 13px;">
          ${escapeHtml(category)}
        </td>
        <td style="padding: 10px 12px; text-align: center;">
          <span style="background: #FFEBEE; color: #C62828; padding: 4px 12px; border-radius: 6px; font-size: 13px; font-weight: 700;">
            ${count} pending
          </span>
        </td>
      </tr>
    `).join("");

    const progressColor = pct >= 80 ? "#2E7D32" : pct >= 50 ? "#E65100" : "#C62828";

    const html = `
      <div style="${getEmailStyles()}">
        ${getHeaderHtml("Task Deadline Reminder", `Pending tasks for ${today}`, "ACTION REQUIRED")}

        <div style="background: #F7FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <div style="font-size: 16px; font-weight: 700; color: #2D3748; margin-bottom: 4px;">
            Hi ${escapeHtml(emp.name)},
          </div>
          <div style="font-size: 13px; color: #718096;">
            ${escapeHtml(emp.designation)} • ${escapeHtml(emp.location)}
          </div>
        </div>

        <div style="background: #FFF5F5; border: 1px solid #FED7D7; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
          <div style="font-size: 14px; font-weight: 700; color: #C53030; margin-bottom: 8px;">
            ${pendingCount} of ${totalAssigned} tasks are still pending
          </div>
          <div style="font-size: 13px; color: #742A2A;">
            Your deadline is <strong>${deadline} IST</strong> today. Please complete your remaining tasks before the deadline.
          </div>
        </div>

        <div style="display: flex; gap: 12px; margin-bottom: 20px;">
          <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Completed</div>
            <div style="font-size: 20px; font-weight: 800; color: #2E7D32; margin-top: 4px;">${doneCount}</div>
          </div>
          <div style="flex: 1; background: #FFF5F5; border: 1px solid #FED7D7; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Pending</div>
            <div style="font-size: 20px; font-weight: 800; color: #C62828; margin-top: 4px;">${pendingCount}</div>
          </div>
          <div style="flex: 1; background: #F7FAFC; border: 1px solid #E2E8F0; padding: 12px; border-radius: 8px; text-align: center;">
            <div style="font-size: 11px; color: #718096; text-transform: uppercase; font-weight: 600;">Progress</div>
            <div style="font-size: 20px; font-weight: 800; color: ${progressColor}; margin-top: 4px;">${pct}%</div>
          </div>
        </div>

        <h3 style="color: #2D3748; font-size: 14px; margin-bottom: 8px;">Pending by Category</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr style="background: #EDF2F7; color: #4A5568; font-size: 11px; text-transform: uppercase;">
              <th style="padding: 8px 12px; text-align: left;">Category</th>
              <th style="padding: 8px 12px; text-align: center;">Status</th>
            </tr>
          </thead>
          <tbody>
            ${categoryRows}
          </tbody>
        </table>

        ${getFooterHtml()}
      </div>
    `;

    try {
      await sendMail({
        to: recipientEmail,
        subject: `⚠ ${pendingCount} pending tasks — ${escapeHtml(emp.name)} (${today})`,
        html,
      });
      emailsSent++;
    } catch (err) {
      console.error(`[REMINDER] Failed to send to ${recipientEmail} for ${emp.name}:`, err.message);
    }
  }

  console.log(`[REMINDER] Done: ${alertsCreated} in-app alerts, ${emailsSent} emails sent, ${skippedNoEmail} skipped (no email).`);
  return { alertsCreated, emailsSent, skippedNoEmail };
}

// -------------------------------------------------------------
// WEEKLY ISSUE REPORT (TAT, status breakdown, per-category)
// -------------------------------------------------------------
async function generateAndSendIssueReport(startDate = todayKey(-7), endDate = todayKey(), customRecipients = null) {
  const issues = await Issue.find({
    created_at: { $gte: startDate, $lte: `${endDate}T23:59:59` },
  }).lean();

  const allIssues = await Issue.find({
    status: { $ne: "Resolved" },
  }).lean();

  const totalRaised = issues.length;
  const resolved = issues.filter((i) => i.status === "Resolved");
  const inProgress = issues.filter((i) => i.status === "In progress");
  const unattended = issues.filter((i) => i.status === "Unattended");
  const openFromBefore = allIssues.filter((i) => !issues.some((n) => n.id === i.id));

  function calcTAT(issue) {
    if (!issue.created_at) return null;
    const end = issue.resolved_at || issue.updated_at || new Date().toISOString();
    const hours = (new Date(end) - new Date(issue.created_at)) / 3600000;
    return hours;
  }

  function formatTAT(hours) {
    if (hours === null) return "—";
    if (hours < 1) return `${Math.round(hours * 60)}m`;
    if (hours < 24) return `${Math.round(hours)}h`;
    const days = Math.floor(hours / 24);
    const rem = Math.round(hours % 24);
    return rem > 0 ? `${days}d ${rem}h` : `${days}d`;
  }

  // Per-category stats
  const catMap = {};
  for (const iss of issues) {
    const cat = iss.category || "Other";
    if (!catMap[cat]) catMap[cat] = { total: 0, resolved: 0, tatSum: 0, tatCount: 0 };
    catMap[cat].total++;
    if (iss.status === "Resolved") {
      catMap[cat].resolved++;
      const tat = calcTAT(iss);
      if (tat !== null) { catMap[cat].tatSum += tat; catMap[cat].tatCount++; }
    }
  }

  const avgResolvedTAT = resolved.length > 0
    ? resolved.reduce((s, i) => s + (calcTAT(i) || 0), 0) / resolved.length
    : 0;

  // Per-location stats
  const locMap = {};
  for (const iss of issues) {
    const loc = iss.location || "Unknown";
    if (!locMap[loc]) locMap[loc] = { total: 0, resolved: 0, unattended: 0 };
    locMap[loc].total++;
    if (iss.status === "Resolved") locMap[loc].resolved++;
    if (iss.status === "Unattended") locMap[loc].unattended++;
  }

  // Build issue detail rows
  let issueRows = issues
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .map((iss) => {
      const tat = calcTAT(iss);
      const statusColor = iss.status === "Resolved" ? "#2E7D32" : iss.status === "In progress" ? "#E65100" : "#C62828";
      const historySteps = (iss.progress_history || []).map((h) =>
        `<div style="font-size:11px;color:#718096;margin-top:2px;">↳ ${escapeHtml(h.status)}${h.note ? ': ' + escapeHtml(h.note.slice(0, 80)) : ''} <span style="color:#A0AEC0;">(${escapeHtml(h.updated_by_name || "System")} · ${new Date(h.updated_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })})</span></div>`
      ).join("");

      return `
      <tr style="border-bottom: 1px solid #EDF2F7;">
        <td style="padding:10px 8px;vertical-align:top;">
          <div style="font-weight:700;color:#2D3748;font-size:13px;">${escapeHtml(iss.category)}</div>
          <div style="font-size:11px;color:#718096;">${escapeHtml(iss.location || "—")}</div>
        </td>
        <td style="padding:10px 8px;vertical-align:top;">
          <div style="font-size:12px;color:#4A5568;">${escapeHtml((iss.notes || iss.description || "").slice(0, 120))}</div>
          <div style="font-size:11px;color:#A0AEC0;margin-top:2px;">By: ${escapeHtml(iss.employee_name || "Unknown")} · ${new Date(iss.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</div>
          ${historySteps}
        </td>
        <td style="padding:10px 8px;text-align:center;vertical-align:top;">
          <span style="color:${statusColor};font-weight:700;font-size:12px;">${escapeHtml(iss.status)}</span>
        </td>
        <td style="padding:10px 8px;text-align:center;vertical-align:top;">
          <span style="font-weight:700;font-size:13px;color:${tat !== null && tat > 72 ? '#C62828' : '#2D3748'};">${formatTAT(tat)}</span>
        </td>
      </tr>`;
    }).join("");

  // Category summary rows
  const catRows = Object.entries(catMap).sort((a, b) => b[1].total - a[1].total).map(([cat, s]) => `
    <tr style="border-bottom:1px solid #EDF2F7;">
      <td style="padding:8px 12px;font-weight:600;color:#2D3748;">${escapeHtml(cat)}</td>
      <td style="padding:8px 12px;text-align:center;">${s.total}</td>
      <td style="padding:8px 12px;text-align:center;color:#2E7D32;font-weight:600;">${s.resolved}</td>
      <td style="padding:8px 12px;text-align:center;">${s.tatCount > 0 ? formatTAT(s.tatSum / s.tatCount) : "—"}</td>
    </tr>
  `).join("");

  const html = `
    <div style="${getEmailStyles()}">
      ${getHeaderHtml("Issue Tracker Report", `Issue Summary for ${startDate} to ${endDate}`, "ISSUE REPORT")}

      <div style="display: flex; gap: 12px; margin-bottom: 24px;">
        <div style="flex:1;background:#F7FAFC;border:1px solid #E2E8F0;padding:12px;border-radius:8px;text-align:center;">
          <div style="font-size:11px;color:#718096;text-transform:uppercase;font-weight:600;">Raised This Week</div>
          <div style="font-size:22px;font-weight:800;color:#2D3748;margin-top:4px;">${totalRaised}</div>
        </div>
        <div style="flex:1;background:#F0FFF4;border:1px solid #C6F6D5;padding:12px;border-radius:8px;text-align:center;">
          <div style="font-size:11px;color:#276749;text-transform:uppercase;font-weight:600;">Resolved</div>
          <div style="font-size:22px;font-weight:800;color:#2E7D32;margin-top:4px;">${resolved.length}</div>
        </div>
        <div style="flex:1;background:#FFFBEB;border:1px solid #FDE68A;padding:12px;border-radius:8px;text-align:center;">
          <div style="font-size:11px;color:#92400E;text-transform:uppercase;font-weight:600;">In Progress</div>
          <div style="font-size:22px;font-weight:800;color:#E65100;margin-top:4px;">${inProgress.length}</div>
        </div>
        <div style="flex:1;background:#FEF2F2;border:1px solid #FECACA;padding:12px;border-radius:8px;text-align:center;">
          <div style="font-size:11px;color:#991B1B;text-transform:uppercase;font-weight:600;">Unattended</div>
          <div style="font-size:22px;font-weight:800;color:#C62828;margin-top:4px;">${unattended.length}</div>
        </div>
      </div>

      ${avgResolvedTAT > 0 ? `
      <div style="background:#F7FAFC;border:1px solid #E2E8F0;padding:12px;border-radius:8px;margin-bottom:20px;text-align:center;">
        <span style="font-size:11px;color:#718096;text-transform:uppercase;font-weight:600;">Avg Resolution Time: </span>
        <span style="font-size:16px;font-weight:800;color:${avgResolvedTAT > 72 ? '#C62828' : '#2E7D32'};">${formatTAT(avgResolvedTAT)}</span>
      </div>
      ` : ""}

      ${openFromBefore.length > 0 ? `
      <div style="background:#FEF2F2;border:1px solid #FECACA;padding:12px;border-radius:8px;margin-bottom:20px;">
        <div style="font-size:12px;font-weight:700;color:#991B1B;">⚠ ${openFromBefore.length} older issue${openFromBefore.length > 1 ? "s" : ""} still open from before this week</div>
      </div>
      ` : ""}

      <h3 style="color:#2D3748;font-size:14px;margin-bottom:8px;">By Category</h3>
      <table style="width:100%;border-collapse:collapse;text-align:left;font-size:13px;margin-bottom:24px;">
        <thead>
          <tr style="background:#EDF2F7;color:#4A5568;font-size:11px;text-transform:uppercase;">
            <th style="padding:8px 12px;">Category</th>
            <th style="padding:8px 12px;text-align:center;">Raised</th>
            <th style="padding:8px 12px;text-align:center;">Resolved</th>
            <th style="padding:8px 12px;text-align:center;">Avg TAT</th>
          </tr>
        </thead>
        <tbody>${catRows}</tbody>
      </table>

      <h3 style="color:#2D3748;font-size:14px;margin-bottom:8px;">Issue Details</h3>
      <table style="width:100%;border-collapse:collapse;text-align:left;font-size:13px;">
        <thead>
          <tr style="background:#EDF2F7;color:#4A5568;font-size:11px;text-transform:uppercase;">
            <th style="padding:8px;">Category / Location</th>
            <th style="padding:8px;">Description & Timeline</th>
            <th style="padding:8px;text-align:center;">Status</th>
            <th style="padding:8px;text-align:center;">TAT</th>
          </tr>
        </thead>
        <tbody>
          ${issueRows || '<tr><td colspan="4" style="padding:16px;text-align:center;color:#718096;">No issues raised this week.</td></tr>'}
        </tbody>
      </table>

      ${getFooterHtml()}
    </div>
  `;

  const recipients = customRecipients || REPORT_RECIPIENTS.weekly;
  const mailResult = await sendMail({
    to: recipients,
    subject: `Weekly Issue Report (${startDate} - ${endDate}) — ${totalRaised} raised, ${resolved.length} resolved`,
    html,
  });

  return mailResult;
}

module.exports = {
  generateAndSendDailyReport,
  generateAndSendWeeklyReport,
  generateAndSendMonthlyReport,
  generateAndSendQuarterlyReport,
  sendMonthlyPerformanceEmailToCMs,
  sendDeadlineReminders,
  generateAndSendIssueReport,
  cleanupMonthlyImages,
  cleanupQuarterlyData,
};
