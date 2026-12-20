const db = require("../db");
const { getPasswordHash } = require("../utils/security");
const { HttpError } = require("../middleware/errorHandler");
const { isUserSuperadmin } = require("../middleware/auth");
const { createAuditLog } = require("./auditService");

async function getUserById(userId) {
  return db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
}

async function getUserResponse(user) {
  const rolesRes = await db.query(
    `SELECT r.*
     FROM roles r
     JOIN user_roles ur ON r.id = ur.role_id
     WHERE ur.user_id = $1`,
    [user.id]
  );
  const roles = rolesRes.rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description || "",
    is_system: db.toBool(r.is_system, false),
    permissions: [],
    user_count: 0,
    created_at: db.toIsoDate(r.created_at),
    updated_at: db.toIsoDate(r.updated_at),
  }));

  let companyName = null;
  if (user.company_id) {
    const comp = await db.queryOne("SELECT name FROM companies WHERE id = $1", [user.company_id]);
    if (comp) companyName = comp.name;
  }

  return {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    phone: user.phone ?? null,
    avatar_url: user.avatar_url ?? null,
    bio: user.bio ?? null,
    company_id: user.company_id ?? null,
    company_name: companyName,
    auth_provider: user.auth_provider || "local",
    is_active: db.toBool(user.is_active, true),
    mfa_enabled: db.toBool(user.mfa_enabled, false),
    roles,
    created_at: db.toIsoDate(user.created_at),
    updated_at: db.toIsoDate(user.updated_at),
  };
}

const ALLOWED_USER_SORT = new Set(["created_at", "updated_at", "email", "full_name", "id", "is_active"]);

async function listUsers({
  page = 1,
  perPage = 20,
  search = null,
  isActive = undefined,
  roleId = null,
  sortBy = "created_at",
  sortOrder = "desc",
  companyId = null,
}) {
  const conditions = [];
  const params = [];
  const pushParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (companyId !== null && companyId !== undefined) {
    conditions.push(`u.company_id = ${pushParam(companyId)}`);
  }
  if (search && search.trim()) {
    const ref = pushParam(`%${search.trim().toLowerCase()}%`);
    conditions.push(`(LOWER(u.full_name) LIKE ${ref} OR LOWER(u.email) LIKE ${ref})`);
  }
  if (isActive !== undefined && isActive !== null) {
    conditions.push(`u.is_active = ${pushParam(Boolean(isActive))}`);
  }
  let joinSql = "";
  if (roleId) {
    joinSql = "JOIN user_roles ur ON ur.user_id = u.id";
    conditions.push(`ur.role_id = ${pushParam(roleId)}`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const countRow = await db.queryOne(`SELECT COUNT(DISTINCT u.id) AS cnt FROM users u ${joinSql} ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);

  const safeCol = ALLOWED_USER_SORT.has(sortBy) ? sortBy : "created_at";
  const safeOrder = String(sortOrder).toLowerCase() === "asc" ? "ASC" : "DESC";
  const offset = (page - 1) * perPage;

  const limitRef = pushParam(perPage);
  const offsetRef = pushParam(offset);

  const res = await db.query(
    `SELECT DISTINCT u.* FROM users u ${joinSql} ${whereClause} ORDER BY u.${safeCol} ${safeOrder} LIMIT ${limitRef} OFFSET ${offsetRef}`,
    params
  );

  const users = [];
  for (const u of res.rows) {
    users.push(await getUserResponse(u));
  }
  return { users, total };
}

async function updateProfile(userId, data, currentUserId) {
  const user = await getUserById(userId);
  if (!user) throw new HttpError(404, "User not found");

  const fullName = data.full_name !== undefined ? data.full_name : user.full_name;
  const phone = data.phone !== undefined ? data.phone : user.phone;
  const avatarUrl = data.avatar_url !== undefined ? (data.avatar_url || null) : user.avatar_url;
  const bio = data.bio !== undefined ? data.bio : user.bio;

  const updated = await db.queryOne(
    `UPDATE users SET full_name = $1, phone = $2, avatar_url = $3, bio = $4, updated_at = $5
     WHERE id = $6 RETURNING *`,
    [fullName, phone, avatarUrl, bio, new Date().toISOString(), userId]
  );

  const changedFields = Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k]) => k);
  await createAuditLog(currentUserId, "user.update", "user", String(userId), { fields: changedFields });

  return getUserResponse(updated);
}

async function deleteUser(userId, currentUserId) {
  if (Number(userId) === Number(currentUserId)) {
    throw new HttpError(400, "You cannot delete your own account");
  }
  const user = await getUserById(userId);
  if (!user) throw new HttpError(404, "User not found");

  if (await isUserSuperadmin(user)) {
    throw new HttpError(403, "Cannot delete the company SuperAdmin");
  }

  await db.query("UPDATE users SET is_active = $1, updated_at = $2 WHERE id = $3", [
    false,
    new Date().toISOString(),
    userId,
  ]);
  await createAuditLog(currentUserId, "user.delete", "user", String(userId));
}

async function createUser(data, currentUserId) {
  const existing = await db.queryOne("SELECT id FROM users WHERE LOWER(email) = LOWER($1)", [data.email]);
  if (existing) {
    throw new HttpError(409, "User with this email already exists");
  }

  const creator = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [currentUserId]);
  const creatorCompanyId = creator ? creator.company_id : null;

  const user = await db.queryOne(
    `INSERT INTO users (email, password_hash, full_name, phone, company_id, is_active)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [data.email, getPasswordHash(data.password), data.full_name, data.phone || null, creatorCompanyId, true]
  );

  const assignedRoleIds = new Set(data.role_ids || []);
  if (data.role_id) assignedRoleIds.add(data.role_id);

  const rolesList = [...(data.roles || [])];
  if (data.role) rolesList.push(data.role);

  const superadminRole = await db.queryOne("SELECT * FROM roles WHERE name = 'SuperAdmin'");
  const adminRole = await db.queryOne("SELECT * FROM roles WHERE name = 'Admin'");

  for (const rName of rolesList) {
    const rObj = await db.queryOne("SELECT id FROM roles WHERE name = $1", [rName]);
    if (rObj) assignedRoleIds.add(rObj.id);
  }

  if (superadminRole && assignedRoleIds.has(superadminRole.id)) {
    assignedRoleIds.delete(superadminRole.id);
    if (adminRole) assignedRoleIds.add(adminRole.id);
  }

  if (assignedRoleIds.size === 0) {
    const defaultRole =
      (await db.queryOne("SELECT id FROM roles WHERE name = 'Analyst'")) ||
      (await db.queryOne("SELECT id FROM roles WHERE name = 'Viewer'"));
    if (defaultRole) assignedRoleIds.add(defaultRole.id);
  }

  for (const rid of assignedRoleIds) {
    await db.query(
      "INSERT INTO user_roles (user_id, role_id, assigned_by) VALUES ($1, $2, $3)",
      [user.id, rid, currentUserId]
    );
  }

  await createAuditLog(currentUserId, "user.create", "user", String(user.id), {
    email: user.email,
    roles: [...assignedRoleIds],
  });

  return getUserResponse(user);
}

module.exports = {
  getUserById,
  getUserResponse,
  listUsers,
  updateProfile,
  deleteUser,
  createUser,
};
