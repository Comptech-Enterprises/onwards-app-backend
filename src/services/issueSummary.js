// Figures for the emailed issue report. New and WIP cover every open issue,
// however old, so they match the Issues screen in the app. Done covers issues
// closed in the period, because closed issues otherwise pile up for ever.
const STATUS_LABELS = { Unattended: "New", "In progress": "WIP", Resolved: "Done" };

const statusLabel = (status) => STATUS_LABELS[status] || STATUS_LABELS.Unattended;

// When the issue was closed. Pressing Resolved again on a closed issue rewrites
// resolved_at, so take the first Resolved step since it was last open.
function closedAt(issue) {
  if (issue.status !== "Resolved") return null;
  let closed = null;
  for (const step of issue.progress_history || []) {
    if (step.status !== "Resolved") closed = null;
    else if (!closed) closed = step.updated_at;
  }
  return closed || issue.resolved_at || issue.updated_at || null;
}

function hoursTaken(issue, now = new Date()) {
  if (!issue.created_at) return null;
  return (new Date(closedAt(issue) || now) - new Date(issue.created_at)) / 3600000;
}

function countBy(issues, key) {
  const groups = {};
  for (const issue of issues) {
    const name = key(issue);
    if (!groups[name]) groups[name] = { name, New: 0, WIP: 0, Done: 0, total: 0 };
    groups[name][statusLabel(issue.status)]++;
    groups[name].total++;
  }
  return Object.values(groups).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

function summariseIssues(allIssues, startDate, endDate) {
  const inPeriod = (at) => !!at && at >= startDate && at <= `${endDate}T23:59:59.999Z`;
  const listed = allIssues
    .filter((i) => i.status !== "Resolved" || inPeriod(closedAt(i)))
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const count = (label) => listed.filter((i) => statusLabel(i.status) === label).length;

  return {
    listed,
    raised: allIssues.filter((i) => inPeriod(i.created_at)).length,
    counts: { New: count("New"), WIP: count("WIP"), Done: count("Done") },
    byCentre: countBy(listed, (i) => i.location || "Unknown"),
    byCategory: countBy(listed, (i) => i.category || "Other"),
  };
}

module.exports = { summariseIssues, statusLabel, closedAt, hoursTaken };
