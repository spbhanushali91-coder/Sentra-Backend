// Email notifications (SMTP via Nodemailer). sendMail never throws: a failed email
// is only logged, so it can never break the request that triggered it.
const nodemailer = require('nodemailer');

let transporter = null;

function getTransporter() {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  if (!transporter) {
    const port = Number(SMTP_PORT) || 587;
    transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
  }
  return transporter;
}

// Returns true if the mail server accepted the message, false otherwise.
async function sendMail({ to, subject, text }) {
  try {
    const t = getTransporter();
    if (!t) {
      console.warn('Email skipped: SMTP settings are missing in .env');
      return false;
    }
    if (!to || !to.length) return false;
    await t.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
    return true;
  } catch (e) {
    console.error('Could not send email:', e.message);
    return false;
  }
}

// Templates. None of them include the reporter's identity, a location or a description.
const templates = {
  resolved: ({ referenceId, title, status }) => ({
    subject: `Sentra: report ${referenceId} resolved`,
    text: `Your report has been resolved.\n\nReference ID: ${referenceId}\nTitle: ${title}\nStatus: ${status}\n\nOpen Sentra to see the outcome and share your feedback.`,
  }),
  sosPending: ({ createdAt }) => ({
    subject: 'Sentra URGENT: SOS not accepted yet',
    text: `An SOS alert has not been accepted for 2 minutes.\nRaised at: ${new Date(createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST\n\nOpen the Sentra admin dashboard now.`,
  }),
  escalation: ({ referenceId, title, status }) => ({
    subject: `Sentra: unresolved report ${referenceId}`,
    text: `A report older than 7 days is still unresolved and was sent to admin.\n\nReference ID: ${referenceId}\nTitle: ${title}\nStatus: ${status}\n\nPlease review it in Sentra.`,
  }),
};

module.exports = { sendMail, templates };
