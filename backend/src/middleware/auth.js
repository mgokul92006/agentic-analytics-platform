const db = require("../db");
const { decodeToken } = require("../utils/security");
const { HttpError } = require("./errorHandler");

async function getRoleIdsForUser(userId) {
  const res = await db.query("SELECT role_id FROM user_roles WHERE user_id = $1", [userId]);
  return res.rows.map((r) => r.role_id);
}

async function userHasPermissionById(userId, permission) {
  const roleIds = await getRoleIdsForUser(userId);
  if (!roleIds.length) return false;
  const placeholders = roleIds.map((_, idx) => `$${idx + 1}`).join(", ");
  const row = await db.queryOne(
    `SELECT p.id
     FROM permissions p
     JOIN role_permissions rp ON rp.permission_id = p.id
     WHERE rp.role_id IN (${placeholders}) AND p.name = $${roleIds.length + 1}
     LIMIT 1`,
    [...roleIds, permission]
  );
  return row !== null;
}

async function userHasPermission(user, permission) {
  if (!user) return false;
  return userHasPermissionById(user.id, permission);
}

async function isUserSuperadmin(user) {
  if (!user) return false;
  if (user.company_id) {
    const company = await db.queryOne("SELECT owner_id FROM companies WHERE id = $1", [user.company_id]);
    if (company && Number(company.owner_id) === Number(user.id)) {
      return true;
    }
  }
  const roleIds = await getRoleIdsForUser(user.id);
  if (!roleIds.length) return false;
  const placeholders = roleIds.map((_, idx) => `$${idx + 1}`).join(", ");
  const row = await db.queryOne(
    `SELECT id FROM roles WHERE id IN (${placeholders}) AND name = 'SuperAdmin' LIMIT 1`,
    roleIds
  );
  return row !== null;
}

async function getUserFromBearerToken(token) {
  if (!token) return null;
  const payload = decodeToken(token);
  if (!payload || payload.type !== "access" || payload.sub === undefined || payload.sub === null) {
    return null;
  }
  const userId = parseInt(payload.sub, 10);
  if (Number.isNaN(userId)) return null;
  const user = await db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
  return user || null;
}

async function getCurrentUser(req, _res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      throw new HttpError(401, "Not authenticated", null, { "WWW-Authenticate": "Bearer" });
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new HttpError(401, "Not authenticated", null, { "WWW-Authenticate": "Bearer" });
    }

    const payload = decodeToken(token);
    if (!payload || payload.type !== "access") {
      throw new HttpError(401, "Invalid or expired token", null, { "WWW-Authenticate": "Bearer" });
    }
    if (payload.sub === undefined || payload.sub === null) {
      throw new HttpError(401, "Invalid token payload");
    }

    const userId = parseInt(payload.sub, 10);
    const user = await db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
    if (!user) {
      throw new HttpError(401, "User not found");
    }
    if (!db.toBool(user.is_active, true)) {
      throw new HttpError(403, "User account is deactivated");
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requirePermission(permission) {
  return async (req, res, next) => {
    await getCurrentUser(req, res, async (authErr) => {
      if (authErr) return next(authErr);
      try {
        const ok = await userHasPermission(req.user, permission);
        if (!ok) {
          return next(new HttpError(403, "Insufficient permissions"));
        }
        next();
      } catch (err) {
        next(err);
      }
    });
  };
}

function requireSuperadmin() {
  return async (req, res, next) => {
    await getCurrentUser(req, res, async (authErr) => {
      if (authErr) return next(authErr);
      try {
        const ok = await isUserSuperadmin(req.user);
        if (!ok) {
          return next(new HttpError(403, "SuperAdmin privileges required"));
        }
        next();
      } catch (err) {
        next(err);
      }
    });
  };
}

module.exports = {
  getRoleIdsForUser,
  userHasPermissionById,
  userHasPermission,
  isUserSuperadmin,
  getUserFromBearerToken,
  getCurrentUser,
  requirePermission,
  requireSuperadmin,
};
