const { setDefaultResultOrder } = require("node:dns");
try { setDefaultResultOrder("ipv4first"); } catch {}

const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2000;

const REPORT_RECIPIENTS = {
  daily: [
    "operations@onwardworkspaces.com",
    "ravipawar@onwardworkspaces.com",
    "abhishek.gupta@onwardworkspaces.com",
  ],
  weekly: [
    "operations@onwardworkspaces.com",
    "ravipawar@onwardworkspaces.com",
    "abhishek.gupta@onwardworkspaces.com",
    "vineeta@onwardworkspaces.com",
    "Mannat@onwardworkspaces.com",
  ],
  monthly: [
    "operations@onwardworkspaces.com",
    "ravipawar@onwardworkspaces.com",
    "abhishek.gupta@onwardworkspaces.com",
    "vineeta@onwardworkspaces.com",
    "Mannat@onwardworkspaces.com",
  ],
  quarterly: [
    "operations@onwardworkspaces.com",
    "ravipawar@onwardworkspaces.com",
    "abhishek.gupta@onwardworkspaces.com",
    "vineeta@onwardworkspaces.com",
    "Mannat@onwardworkspaces.com",
    "anilpurdhani@gmail.com",
  ],
};

async function sendMail({ to, subject, html }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error("BREVO_API_KEY not configured.");

  const senderEmail = process.env.MAIL_FROM_EMAIL || "mannat@onwardworkspaces.com";
  const senderName = process.env.MAIL_FROM_NAME || "Onward Workspaces";

  const recipientList = Array.isArray(to) ? to : [to];
  if (recipientList.length === 0) throw new Error("No recipients specified.");

  const body = {
    sender: { name: senderName, email: senderEmail },
    to: recipientList.map((email) => ({ email: email.trim() })),
    subject,
    htmlContent: html,
  };

  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(BREVO_API_URL, {
        method: "POST",
        headers: {
          "accept": "application/json",
          "content-type": "application/json",
          "api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Brevo API error (${response.status}): ${error}`);
      }

      const result = await response.json();
      console.log(`[EMAIL] Sent "${subject}" to ${recipientList.join(", ")} (messageId: ${result.messageId})`);
      return result;
    } catch (err) {
      lastErr = err;
      const isRetryable = err.name === "TimeoutError" || err.code === "ENETUNREACH" || err.code === "ECONNRESET" || err.message.includes("timeout") || err.message.includes("ENETUNREACH");
      if (!isRetryable || attempt === MAX_RETRIES) break;
      const delay = RETRY_BASE_MS * attempt;
      console.warn(`[EMAIL] Attempt ${attempt}/${MAX_RETRIES} failed (${err.message}), retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

module.exports = {
  REPORT_RECIPIENTS,
  sendMail,
};
