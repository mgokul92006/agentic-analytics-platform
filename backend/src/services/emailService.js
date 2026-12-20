const nodemailer = require("nodemailer");
const { settings } = require("../config/env");

function createTransporter() {
  if (!settings.SMTP_HOST) return null;
  const opts = {
    host: settings.SMTP_HOST,
    port: settings.SMTP_PORT,
    secure: settings.SMTP_PORT === 465,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
  };
  if (settings.SMTP_USER && settings.SMTP_PASSWORD) {
    opts.auth = {
      user: settings.SMTP_USER,
      pass: settings.SMTP_PASSWORD,
    };
  }
  return nodemailer.createTransport(opts);
}

async function sendResetEmail(toEmail, token) {
  const transporter = createTransporter();
  if (!transporter) {
    console.warn(
      `[email] SMTP not configured — password reset email for ${toEmail} was not sent. Reset token is stored in the database.`
    );
    return false;
  }

  const frontendUrl = (settings.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
  const resetLink = `${frontendUrl}/reset-password?token=${token}`;

  const html = `<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; padding: 24px; color: #333; line-height: 1.6;">
  <h2 style="color: #4f46e5; margin-bottom: 16px;">Password Reset Request</h2>
  <p>We received a request to reset your password for <strong>Agentic Analytics</strong>.</p>
  <p>Click the button below to set a new password. This link expires in 30 minutes.</p>
  <p style="text-align: center; margin: 28px 0;">
    <a href="${resetLink}" style="background-color: #6366f1; color: #fff; padding: 12px 32px; border-radius: 6px; text-decoration: none; display: inline-block; font-weight: bold;">
      Reset Password
    </a>
  </p>
  <p style="font-size: 13px; word-break: break-all; background-color: #f3f4f6; padding: 10px 14px; border-radius: 6px;">
    <a href="${resetLink}" style="color: #4f46e5;">${resetLink}</a>
  </p>
  <p style="margin-top: 24px; font-size: 13px; color: #6b7280;">If you didn't request this, you can safely ignore this email.</p>
</body>
</html>`;

  try {
    await transporter.sendMail({
      from: `${settings.SMTP_FROM_NAME} <${settings.SMTP_FROM_EMAIL}>`,
      to: toEmail,
      subject: "Password Reset — Agentic Analytics",
      html,
    });
    return true;
  } catch (err) {
    console.error(`[email] Failed to send reset email to ${toEmail}:`, err.message);
    return false;
  }
}

function escapeHtml(text) {
  return String(text || "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function sendSecurityAlertEmail({
  toEmail,
  userName,
  userEmail,
  userId,
  companyId,
  naturalLanguage,
  attemptedSql,
  violationType,
  reason,
  source = "MCP / Query System",
  timestamp = null,
}) {
  const transporter = createTransporter();
  if (!transporter) {
    console.warn(`[email] SMTP not configured — security alert email to ${toEmail} was not sent.`);
    return false;
  }

  const timeStr = timestamp || new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const frontendUrl = (settings.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
  const auditLink = `${frontendUrl}/admin/audit`;

  const html = `<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; padding: 24px; color: #1e293b; background-color: #f8fafc;">
  <div style="max-width: 680px; margin: 0 auto; background: #fff; border: 1px solid #fee2e2; border-radius: 12px; overflow: hidden;">
    <div style="background: #dc2626; padding: 20px 24px; color: #fff;">
      <h2 style="margin: 0;">&#9888; Security Guardrail Intercepted</h2>
      <p style="margin: 6px 0 0 0; font-size: 14px;">A prohibited destructive operation or prompt injection attempt was detected and blocked.</p>
    </div>
    <div style="padding: 24px;">
      <p><strong>Violation:</strong> ${escapeHtml(violationType)} — ${escapeHtml(reason)}</p>
      <p><strong>Timestamp:</strong> ${escapeHtml(timeStr)}</p>
      <p><strong>Source:</strong> ${escapeHtml(source)}</p>
      <p><strong>User:</strong> ${escapeHtml(userName)} (${escapeHtml(userEmail)}, #${escapeHtml(userId)}, Company #${escapeHtml(companyId || "System")})</p>
      <p><strong>Prompt:</strong></p>
      <pre style="background: #f1f5f9; padding: 12px; border-radius: 6px;">${escapeHtml(naturalLanguage || "N/A")}</pre>
      <p><strong>Attempted SQL:</strong></p>
      <pre style="background: #0f172a; color: #f8fafc; padding: 12px; border-radius: 6px;">${escapeHtml(attemptedSql || "N/A")}</pre>
      <p style="text-align: center;"><a href="${auditLink}" style="background: #dc2626; color: #fff; padding: 10px 24px; border-radius: 6px; text-decoration: none;">Inspect Incident in Audit Logs</a></p>
    </div>
  </div>
</body>
</html>`;

  try {
    await transporter.sendMail({
      from: `${settings.SMTP_FROM_NAME} <${settings.SMTP_FROM_EMAIL}>`,
      to: toEmail,
      subject: `[CRITICAL SECURITY ALERT] Destructive Query / Injection Blocked - ${violationType}`,
      html,
    });
    return true;
  } catch (err) {
    console.error(`[email] Failed to send security alert email to ${toEmail}:`, err.message);
    return false;
  }
}

module.exports = {
  sendResetEmail,
  sendSecurityAlertEmail,
};
