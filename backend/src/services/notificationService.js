const db = require("../db");
const { getDynamicSuperadmins } = require("./securityGuardService");

function formatNotification(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    company_id: row.company_id ?? null,
    title: row.title,
    message: row.message,
    type: row.type,
    severity: row.severity,
    is_read: db.toBool(row.is_read, false),
    data: db.parseJsonField(row.data, null),
    created_at: db.toIsoDate(row.created_at),
  };
}

async function createNotification({
  userId,
  title,
  message,
  type = "security_alert",
  severity = "high",
  data = null,
  companyId = null,
}) {
  let resolvedCompanyId = companyId;
  if (resolvedCompanyId === null && userId > 0) {
    const u = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
    if (u) resolvedCompanyId = u.company_id;
  }

  const row = await db.queryOne(
    `INSERT INTO notifications (user_id, company_id, title, message, type, severity, is_read, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      userId,
      resolvedCompanyId,
      title,
      message,
      type,
      severity,
      false,
      data !== null && data !== undefined ? JSON.stringify(data) : null,
    ]
  );

  return formatNotification(row);
}

async function createSecurityViolationNotifications({
  offenderUserId,
  offenderName,
  offenderEmail,
  companyId,
  violationType,
  reason,
  naturalLanguage,
  attemptedSql,
  source,
  timestamp,
}) {
  const created = [];
  const superadmins = await getDynamicSuperadmins(companyId);

  const adminNotifData = {
    violation_type: violationType,
    reason,
    offender_name: offenderName,
    offender_email: offenderEmail,
    offender_user_id: offenderUserId,
    natural_language: naturalLanguage,
    attempted_sql: attemptedSql,
    source,
    timestamp,
    action_taken: "BLOCKED (Read-only protection enforced)",
  };

  const notifiedUserIds = new Set();
  for (const sa of superadmins) {
    if (!notifiedUserIds.has(sa.id)) {
      notifiedUserIds.add(sa.id);
      const sev = violationType.includes("DROP") || violationType.includes("INJECTION") ? "critical" : "high";
      const notif = await createNotification({
        userId: sa.id,
        title: `🚨 Security Alert: Prohibited ${violationType} Intercepted`,
        message: `User ${offenderName} (${offenderEmail}) attempted a prohibited operation via ${source}: ${reason}`,
        type: "security_alert",
        severity: sev,
        data: adminNotifData,
        companyId: sa.company_id || companyId,
      });
      created.push(notif);
    }
  }

  if (offenderUserId && offenderUserId > 0 && !notifiedUserIds.has(offenderUserId)) {
    const userNotifData = {
      violation_type: violationType,
      reason,
      natural_language: naturalLanguage,
      attempted_sql: attemptedSql,
      timestamp,
      status: "Blocked by system guardrail",
    };
    const userNotif = await createNotification({
      userId: offenderUserId,
      title: "⚠️ Security Guardrail Warning: Operation Blocked",
      message: `Your recent request was blocked by security policy: ${reason}. This incident has been logged and reported.`,
      type: "security_warning",
      severity: "high",
      data: userNotifData,
      companyId,
    });
    created.push(userNotif);
  }

  return created;
}

async function listNotifications(userId, { unreadOnly = false, limit = 50, page = 1 } = {}) {
  const totalRow = await db.queryOne("SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = $1", [userId]);
  const unreadRow = await db.queryOne(
    "SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = $1 AND is_read = $2",
    [userId, false]
  );

  const whereUnread = unreadOnly ? "AND is_read = $2" : "";
  const params = unreadOnly ? [userId, false, limit, (page - 1) * limit] : [userId, limit, (page - 1) * limit];
  const limitIdx = unreadOnly ? "$3" : "$2";
  const offsetIdx = unreadOnly ? "$4" : "$3";

  const res = await db.query(
    `SELECT * FROM notifications
     WHERE user_id = $1 ${whereUnread}
     ORDER BY created_at DESC, id DESC
     LIMIT ${limitIdx} OFFSET ${offsetIdx}`,
    params
  );

  return {
    notifications: res.rows.map(formatNotification),
    total: Number(totalRow?.cnt || 0),
    unread_count: Number(unreadRow?.cnt || 0),
  };
}

async function markNotificationRead(notificationId, userId) {
  const existing = await db.queryOne(
    "SELECT id FROM notifications WHERE id = $1 AND user_id = $2",
    [notificationId, userId]
  );
  if (!existing) return false;
  await db.query("UPDATE notifications SET is_read = $1 WHERE id = $2", [true, notificationId]);
  return true;
}

async function markAllRead(userId) {
  const res = await db.query(
    "UPDATE notifications SET is_read = $1 WHERE user_id = $2 AND is_read = $3",
    [true, userId, false]
  );
  return res.rowCount || 0;
}

async function deleteNotification(notificationId, userId) {
  const existing = await db.queryOne(
    "SELECT id FROM notifications WHERE id = $1 AND user_id = $2",
    [notificationId, userId]
  );
  if (!existing) return false;
  await db.query("DELETE FROM notifications WHERE id = $1", [notificationId]);
  return true;
}

module.exports = {
  createNotification,
  createSecurityViolationNotifications,
  listNotifications,
  markNotificationRead,
  markAllRead,
  deleteNotification,
};
