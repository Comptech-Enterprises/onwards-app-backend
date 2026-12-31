const cron = require("node-cron");
const {
  generateAndSendDailyReport,
  generateAndSendWeeklyReport,
  generateAndSendMonthlyReport,
  generateAndSendQuarterlyReport,
  sendDeadlineReminders,
  generateAndSendIssueReport,
} = require("../services/reportService");

function initSchedulers() {
  const timezone = process.env.APP_TIMEZONE || "Asia/Kolkata";
  const reminderTime = process.env.REMINDER_AT || "11:00";
  const [reminderHour, reminderMin] = reminderTime.split(":").map(Number);

  console.log(`[SCHEDULER] Initializing automated report schedulers (Timezone: ${timezone})...`);

  // 0. Pre-Deadline Reminder: Mon-Sat before deadline (default 11:00 IST, deadline 12:30). Sunday off.
  cron.schedule(
    `${reminderMin} ${reminderHour} * * 1-6`,
    async () => {
      console.log("[CRON] Running Pre-Deadline Reminder Job...");
      try {
        await sendDeadlineReminders();
      } catch (err) {
        console.error("[CRON ERROR] Deadline Reminder failed:", err.message);
      }
    },
    { timezone }
  );
  console.log(`[SCHEDULER] Registered Pre-Deadline Reminder Job (${reminderMin} ${reminderHour} * * 1-6)`);

  // 1. Daily Report: Mon-Sat at 18:30 IST (6:30 PM). Sunday off.
  cron.schedule(
    "30 18 * * 1-6",
    async () => {
      console.log("[CRON] Running Daily Operations Report Job...");
      try {
        await generateAndSendDailyReport();
      } catch (err) {
        console.error("[CRON ERROR] Daily Report failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Daily Report Job (30 18 * * 1-6)");

  // 2. Weekly Report: Every Monday at 09:00 IST (9:00 AM)
  cron.schedule(
    "0 9 * * 1",
    async () => {
      console.log("[CRON] Running Weekly Operations Review Job...");
      try {
        await generateAndSendWeeklyReport();
      } catch (err) {
        console.error("[CRON ERROR] Weekly Report failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Weekly Report Job (0 9 * * 1)");

  // 2b. Weekly Issue Report: Every Monday at 09:15 IST
  cron.schedule(
    "15 9 * * 1",
    async () => {
      console.log("[CRON] Running Weekly Issue Report Job...");
      try {
        await generateAndSendIssueReport();
      } catch (err) {
        console.error("[CRON ERROR] Issue Report failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Weekly Issue Report Job (15 9 * * 1)");

  // 3. Monthly Report + Image Cleanup: 1st of every month at 09:00 IST
  cron.schedule(
    "0 9 1 * *",
    async () => {
      console.log("[CRON] Running Monthly Report & Image Cleanup Job...");
      try {
        const now = new Date();
        const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const year = prevMonthDate.getFullYear();
        const month = prevMonthDate.getMonth() + 1;
        await generateAndSendMonthlyReport(year, month);
      } catch (err) {
        console.error("[CRON ERROR] Monthly Report failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Monthly Report Job (0 9 1 * *)");

  // 4. Quarterly Report + 90-Day Data Retention Cleanup: 1st of Jan, Apr, Jul, Oct at 09:30 IST
  cron.schedule(
    "30 9 1 1,4,7,10 *",
    async () => {
      console.log("[CRON] Running Quarterly Executive Report & 90-Day Data Retention Job...");
      try {
        const now = new Date();
        const currentQuarter = Math.floor((now.getMonth() + 3) / 3);
        const prevQuarter = currentQuarter === 1 ? 4 : currentQuarter - 1;
        const year = currentQuarter === 1 ? now.getFullYear() - 1 : now.getFullYear();
        await generateAndSendQuarterlyReport(year, prevQuarter);
      } catch (err) {
        console.error("[CRON ERROR] Quarterly Report failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Quarterly Report Job (30 9 1 1,4,7,10 *)");

  // 5. 3-Day Unresolved Issue Escalation: Every hour, check for issues open >= 72 hours
  const { checkAndEscalateOverdueIssues } = require("../services/issueEscalationService");
  cron.schedule(
    "0 * * * *",
    async () => {
      console.log("[CRON] Running 3-Day Unresolved Issue Escalation Check...");
      try {
        await checkAndEscalateOverdueIssues();
      } catch (err) {
        console.error("[CRON ERROR] Issue Escalation failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered 3-Day Issue Escalation Job (0 * * * *)");

  // 6. Reminders for issues stuck in New or WIP: hourly 09:00-19:00, Mon-Sat. Sunday off.
  const { sendStuckIssueReminders } = require("../services/issueReminderService");
  cron.schedule(
    "10 9-19 * * 1-6",
    async () => {
      try {
        await sendStuckIssueReminders();
      } catch (err) {
        console.error("[CRON ERROR] Issue reminders failed:", err.message);
      }
    },
    { timezone }
  );
  console.log("[SCHEDULER] Registered Stuck Issue Reminder Job (10 9-19 * * 1-6)");

  // Initial check on server launch (after 10s delay to allow DB/WS initialization)
  setTimeout(async () => {
    try {
      await checkAndEscalateOverdueIssues();
    } catch (err) {
      console.error("[INITIAL CHECK] Issue Escalation failed:", err.message);
    }
  }, 10000);
}

module.exports = { initSchedulers };
