const db = require("../db");
const { HttpError } = require("../middleware/errorHandler");
const { createAuditLog } = require("./auditService");

async function getRoleResponse(role, companyId = null) {
  const permsRes = await db.query(
    `SELECT p.*
     FROM permissions p
     JOIN role_permissions rp ON p.id = rp.permission_id
     WHERE rp.role_id = $1`,
    [role.id]
  );

  let countRow;
  if (companyId !== null && companyId !== undefined) {
    countRow = await db.queryOne(
      `SELECT COUNT(*) AS cnt
       FROM user_roles ur
       JOIN users u ON u.id = ur.user_id
       WHERE ur.role_id = $1 AND u.company_id = $2`,
      [role.id, companyId]
    );
  } else {
    countRow = await db.queryOne("SELECT COUNT(*) AS cnt FROM user_roles WHERE role_id = $1", [role.id]);
  }

  const permissions = permsRes.rows.map((p) => ({
    id: p.id,
    name: p.name,
    resource: p.resource,
    action: p.action,
    description: p.description || "",
    created_at: db.toIsoDate(p.created_at),
  }));

  return {
    id: role.id,
    name: role.name,
    description: role.description || "",
    is_system: db.toBool(role.is_system, false),
    permissions,
    user_count: Number(countRow?.cnt || 0),
    created_at: db.toIsoDate(role.created_at),
    updated_at: db.toIsoDate(role.updated_at),
  };
}

async function listRoles(page = 1, perPage = 20, companyId = null) {
  const countRow = await db.queryOne("SELECT COUNT(*) AS cnt FROM roles");
  const total = Number(countRow?.cnt || 0);
  const offset = (page - 1) * perPage;
  const res = await db.query("SELECT * FROM roles ORDER BY id ASC LIMIT $1 OFFSET $2", [perPage, offset]);
  const roles = [];
  for (const r of res.rows) {
    roles.push(await getRoleResponse(r, companyId));
  }
  return { roles, total };
}

async function createRole(data, currentUserId, companyId = null) {
  const existing = await db.queryOne("SELECT id FROM roles WHERE name = $1", [data.name]);
  if (existing) {
    throw new HttpError(409, "Role name already exists");
  }

  const role = await db.queryOne(
    "INSERT INTO roles (name, description, is_system) VALUES ($1, $2, $3) RETURNING *",
    [data.name, data.description || null, false]
  );

  if (Array.isArray(data.permission_ids)) {
    for (const pid of data.permission_ids) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)", [
        role.id,
        pid,
      ]);
    }
  }

  await createAuditLog(currentUserId, "role.create", "role", String(role.id), {
    name: role.name,
    permissions: data.permission_ids || [],
  });

  return getRoleResponse(role, companyId);
}

async function updateRole(roleId, data, currentUserId, companyId = null) {
  const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
  if (!role) throw new HttpError(404, "Role not found");

  const name = data.name !== undefined ? data.name : role.name;
  const description = data.description !== undefined ? data.description : role.description;

  const updated = await db.queryOne(
    "UPDATE roles SET name = $1, description = $2, updated_at = $3 WHERE id = $4 RETURNING *",
    [name, description, new Date().toISOString(), roleId]
  );

  if (Array.isArray(data.permission_ids)) {
    await db.query("DELETE FROM role_permissions WHERE role_id = $1", [roleId]);
    for (const pid of data.permission_ids) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)", [
        roleId,
        pid,
      ]);
    }
  }

  await createAuditLog(currentUserId, "role.update", "role", String(roleId));
  return getRoleResponse(updated, companyId);
}

async function deleteRole(roleId, currentUserId) {
  const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
  if (!role) throw new HttpError(404, "Role not found");
  if (db.toBool(role.is_system, false)) {
    throw new HttpError(409, "Cannot delete system role");
  }

  await db.query("DELETE FROM role_permissions WHERE role_id = $1", [roleId]);
  await db.query("DELETE FROM user_roles WHERE role_id = $1", [roleId]);
  await db.query("DELETE FROM roles WHERE id = $1", [roleId]);

  await createAuditLog(currentUserId, "role.delete", "role", String(roleId));
}

module.exports = {
  getRoleResponse,
  listRoles,
  createRole,
  updateRole,
  deleteRole,
};
