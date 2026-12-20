const crypto = require("crypto");
const db = require("../db");
const { settings } = require("../config/env");
const {
  verifyPassword,
  getPasswordHash,
  createAccessToken,
  createRefreshToken,
  decodeToken,
} = require("../utils/security");
const { HttpError } = require("../middleware/errorHandler");
const { createAuditLog } = require("./auditService");
const { sendResetEmail } = require("./emailService");

async function buildTokenResponse(user) {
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

  const userData = {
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

  return {
    access_token: createAccessToken({ sub: String(user.id) }),
    refresh_token: createRefreshToken({ sub: String(user.id) }),
    token_type: "bearer",
    expires_in: settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
    user: userData,
  };
}

async function registerUser(data, ipAddress = null) {
  const existing = await db.queryOne("SELECT id FROM users WHERE LOWER(email) = LOWER($1)", [data.email]);
  if (existing) {
    throw new HttpError(409, "Email already registered");
  }

  const companyName = (data.company_name || "").trim() || `${data.full_name}'s Company`;
  const company = await db.queryOne(
    "INSERT INTO companies (name) VALUES ($1) RETURNING *",
    [companyName]
  );

  const user = await db.queryOne(
    `INSERT INTO users (email, password_hash, full_name, phone, company_id, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [data.email, getPasswordHash(data.password), data.full_name, data.phone || null, company.id, true]
  );

  await db.query("UPDATE companies SET owner_id = $1 WHERE id = $2", [user.id, company.id]);

  let superadminRole = await db.queryOne("SELECT * FROM roles WHERE name = 'SuperAdmin'");
  if (!superadminRole) {
    superadminRole = await db.queryOne(
      "INSERT INTO roles (name, description, is_system) VALUES ($1, $2, $3) RETURNING *",
      ["SuperAdmin", "Full system access with all permissions", true]
    );
  }

  const allPerms = await db.query("SELECT id FROM permissions");
  const existingRolePerms = await db.query(
    "SELECT permission_id FROM role_permissions WHERE role_id = $1",
    [superadminRole.id]
  );
  const existingSet = new Set(existingRolePerms.rows.map((r) => r.permission_id));
  for (const perm of allPerms.rows) {
    if (!existingSet.has(perm.id)) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)", [
        superadminRole.id,
        perm.id,
      ]);
    }
  }

  await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [
    user.id,
    superadminRole.id,
  ]);

  await createAuditLog(
    user.id,
    "register",
    "auth",
    String(user.id),
    { email: user.email, company_id: company.id, company_name: company.name },
    "success",
    ipAddress,
    null,
    company.id
  );

  return buildTokenResponse(user);
}

async function loginUser(data, ipAddress = null) {
  const user = await db.queryOne("SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [data.email]);
  if (!user || !verifyPassword(data.password, user.password_hash)) {
    await createAuditLog(
      user ? user.id : 0,
      "login",
      "auth",
      null,
      { email: data.email, ip: ipAddress },
      "failure",
      ipAddress
    );
    throw new HttpError(401, "Invalid email or password");
  }

  if (!db.toBool(user.is_active, true)) {
    throw new HttpError(403, "Account is deactivated");
  }

  await createAuditLog(
    user.id,
    "login",
    "auth",
    String(user.id),
    { email: user.email },
    "success",
    ipAddress,
    null,
    user.company_id
  );

  return buildTokenResponse(user);
}

async function refreshToken(token) {
  const payload = decodeToken(token);
  if (!payload || payload.type !== "refresh") {
    throw new HttpError(401, "Invalid or expired refresh token");
  }
  if (payload.sub === undefined || payload.sub === null) {
    throw new HttpError(401, "Invalid token payload");
  }
  const user = await db.queryOne("SELECT * FROM users WHERE id = $1", [parseInt(payload.sub, 10)]);
  if (!user || !db.toBool(user.is_active, true)) {
    throw new HttpError(401, "User not found or inactive");
  }
  return buildTokenResponse(user);
}

async function forgotPassword(data) {
  const user = await db.queryOne("SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [data.email]);
  if (!user) return;
  const token = crypto.randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await db.query(
    "UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3",
    [token, expires, user.id]
  );
  await sendResetEmail(user.email, token);
}

async function resetPassword(data) {
  const user = await db.queryOne("SELECT * FROM users WHERE reset_token = $1", [data.token]);
  if (!user) {
    throw new HttpError(400, "Invalid or expired reset token");
  }
  if (!user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
    throw new HttpError(400, "Reset token has expired");
  }

  await db.query(
    "UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL, updated_at = $2 WHERE id = $3",
    [getPasswordHash(data.new_password), new Date().toISOString(), user.id]
  );

  await createAuditLog(user.id, "reset_password", "auth", String(user.id), null, "success", null, null, user.company_id);
}

async function changePassword(userId, currentPassword, newPassword) {
  const user = await db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
  if (!user) {
    throw new HttpError(404, "User not found");
  }
  if (!verifyPassword(currentPassword, user.password_hash)) {
    throw new HttpError(400, "Current password is incorrect");
  }
  await db.query("UPDATE users SET password_hash = $1, updated_at = $2 WHERE id = $3", [
    getPasswordHash(newPassword),
    new Date().toISOString(),
    userId,
  ]);
  await createAuditLog(userId, "change_password", "auth", String(userId), null, "success", null, null, user.company_id);
  return { message: "Password changed successfully" };
}

module.exports = {
  buildTokenResponse,
  registerUser,
  loginUser,
  refreshToken,
  forgotPassword,
  resetPassword,
  changePassword,
};
