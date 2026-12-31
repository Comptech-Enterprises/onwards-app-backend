const { test } = require("node:test");
const assert = require("node:assert/strict");
const { summariseIssues, closedAt } = require("../src/services/issueSummary");
const { buildIssueReport } = require("../src/services/reportService");

const step = (status, at) => ({ status, updated_at: `${at}T06:00:00.000Z`, updated_by_name: "A" });
const issue = (id, location, created, ...steps) => ({
  id, location, category: "Washroom", notes: "x", created_at: `${created}T05:00:00.000Z`,
  status: steps.length ? steps.at(-1).status : "Unattended", progress_history: steps,
});

const issues = [
  issue("old-wip", "ECE", "2026-11-10", step("Unattended", "2026-11-10"), step("In progress", "2026-11-30")),
  issue("old-new", "Nuvama", "2026-11-10"),
  issue("this-week", "ECE", "2026-12-28"),
  issue("closed-this-week", "ECE", "2026-11-10", step("Resolved", "2026-12-24")),
  // Closed long ago, then Resolved pressed again this week.
  { ...issue("closed-long-ago", "E-40", "2026-10-10", step("Resolved", "2026-11-30"), step("Resolved", "2026-12-28")), resolved_at: "2026-12-28T06:00:00.000Z" },
];

test("open issues count whatever their age; Done counts only this week's", () => {
  const s = summariseIssues(issues, "2026-12-21", "2026-12-28");
  assert.deepEqual(s.counts, { New: 2, WIP: 1, Done: 1 });
  assert.equal(s.raised, 1);
  assert.deepEqual(s.byCentre, [
    { name: "ECE", New: 1, WIP: 1, Done: 1, total: 3 },
    { name: "Nuvama", New: 1, WIP: 0, Done: 0, total: 1 },
  ]);
});

test("a reopened issue is open again, and closes at its latest closing", () => {
  const steps = [step("Resolved", "2026-12-01"), step("In progress", "2026-12-10")];
  assert.equal(closedAt(issue("a", "X", "2026-11-01", ...steps)), null);
  assert.equal(closedAt(issue("a", "X", "2026-11-01", ...steps, step("Resolved", "2026-12-20"))), "2026-12-20T06:00:00.000Z");
});

test("the email shows app status names and centre totals, and copes with no issues", () => {
  const { subject, html } = buildIssueReport(issues, "2026-12-21", "2026-12-28");
  assert.match(subject, /2 new, 1 WIP, 1 done/);
  assert.match(html, /By Centre/);
  assert.doesNotMatch(html, /Unattended|undefined|NaN/);
  assert.match(buildIssueReport([], "2026-12-21", "2026-12-28").html, /No open issues/);
});
