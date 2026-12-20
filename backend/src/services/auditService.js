const db = require("../db");

async function createAuditLog(
  userId,
  action,
  resourceType,
  resourceId = null,
  details = null,
  status = "success",
  ipAddress = null,
  userAgent = null,
  companyId = null
) {
  let resolvedCompanyId = companyId;
  if (resolvedCompanyId === null && userId) {
    const u = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
    if (u) resolvedCompanyId = u.company_id;
  }

  const row = await db.queryOne(
    `INSERT INTO audit_logs (user_id, company_id, action, resource_type, resource_id, details, status, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      userId,
      resolvedCompanyId,
      action,
      resourceType,
      resourceId !== null && resourceId !== undefined ? String(resourceId) : null,
      details !== null && details !== undefined ? JSON.stringify(details) : null,
      status,
      ipAddress,
      userAgent,
    ]
  );
  return row;
}

const ALLOWED_AUDIT_SORT_COLUMNS = new Set(["created_at", "action", "resource_type", "status", "user_id", "id"]);

async function getAuditLogs({
  page = 1,
  perPage = 50,
  userId = null,
  action = null,
  resourceType = null,
  status = null,
  startDate = null,
  endDate = null,
  sortBy = "created_at",
  sortOrder = "desc",
  companyId = null,
  search = null,
}) {
  const conditions = [];
  const params = [];

  const pushParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (companyId !== null && companyId !== undefined) {
    const cRef = pushParam(companyId);
    conditions.push(`(a.company_id = ${cRef} OR (a.company_id IS NULL AND a.user_id IN (SELECT id FROM users WHERE company_id = ${cRef})))`);
  }
  if (userId) {
    conditions.push(`a.user_id = ${pushParam(userId)}`);
  }
  if (action) {
    conditions.push(`a.action = ${pushParam(action)}`);
  }
  if (resourceType) {
    conditions.push(`a.resource_type = ${pushParam(resourceType)}`);
  }
  if (status) {
    conditions.push(`a.status = ${pushParam(status)}`);
  }
  if (startDate) {
    conditions.push(`a.created_at >= ${pushParam(startDate)}`);
  }
  if (endDate) {
    conditions.push(`a.created_at <= ${pushParam(endDate)}`);
  }
  if (search && search.trim()) {
    const term = `%${search.trim().toLowerCase()}%`;
    const sRef = pushParam(term);
    conditions.push(
      `(LOWER(COALESCE(u.email, '')) LIKE ${sRef} OR LOWER(a.action) LIKE ${sRef} OR LOWER(a.resource_type) LIKE ${sRef})`
    );
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const countRow = await db.queryOne(
    `SELECT COUNT(*) AS cnt FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ${whereClause}`,
    params
  );
  const total = Number(countRow?.cnt || 0);

  const safeSortCol = ALLOWED_AUDIT_SORT_COLUMNS.has(sortBy) ? sortBy : "created_at";
  const safeOrder = String(sortOrder).toLowerCase() === "asc" ? "ASC" : "DESC";
  const offset = (page - 1) * perPage;

  const limitRef = pushParam(perPage);
  const offsetRef = pushParam(offset);

  const res = await db.query(
    `SELECT a.*, u.email AS user_email
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.user_id
     ${whereClause}
     ORDER BY a.${safeSortCol} ${safeOrder}
     LIMIT ${limitRef} OFFSET ${offsetRef}`,
    params
  );

  const logs = res.rows.map((log) => ({
    id: log.id,
    user_id: log.user_id,
    user_email: log.user_email || "unknown",
    action: log.action,
    resource_type: log.resource_type,
    resource_id: log.resource_id,
    details: db.parseJsonField(log.details, null),
    status: log.status,
    created_at: db.toIsoDate(log.created_at),
  }));

  return { logs, total };
}

async function getAuditStats({ companyId = null, startDate = null, endDate = null } = {}) {
  const conditions = [];
  const params = [];
  const pushParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (companyId !== null && companyId !== undefined) {
    const cRef = pushParam(companyId);
    conditions.push(`(a.company_id = ${cRef} OR (a.company_id IS NULL AND a.user_id IN (SELECT id FROM users WHERE company_id = ${cRef})))`);
  }
  if (startDate) conditions.push(`a.created_at >= ${pushParam(startDate)}`);
  if (endDate) conditions.push(`a.created_at <= ${pushParam(endDate)}`);

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const totals = await db.queryOne(
    `SELECT
       COUNT(*) AS total_events,
       SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successful_events,
       SUM(CASE WHEN status = 'failure' THEN 1 ELSE 0 END) AS failed_events,
       COUNT(DISTINCT user_id) AS unique_users
     FROM audit_logs a
     ${whereClause}`,
    params
  );

  const topActionsRes = await db.query(
    `SELECT a.action, COUNT(a.id) AS count
     FROM audit_logs a
     ${whereClause}
     GROUP BY a.action
     ORDER BY count DESC
     LIMIT 10`,
    params
  );

  const topUsersRes = await db.query(
    `SELECT a.user_id, COALESCE(u.email, 'unknown') AS email, COUNT(a.id) AS action_count
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.user_id
     ${whereClause}
     GROUP BY a.user_id, u.email
     ORDER BY action_count DESC
     LIMIT 10`,
    params
  );

  return {
    total_events: Number(totals?.total_events || 0),
    successful_events: Number(totals?.successful_events || 0),
    failed_events: Number(totals?.failed_events || 0),
    unique_users: Number(totals?.unique_users || 0),
    top_actions: topActionsRes.rows.map((r) => ({ action: r.action, count: Number(r.count) })),
    top_users: topUsersRes.rows.map((r) => ({
      user_id: r.user_id,
      email: r.email || "unknown",
      action_count: Number(r.action_count),
    })),
  };
}

module.exports = {
  createAuditLog,
  getAuditLogs,
  getAuditStats,
};
