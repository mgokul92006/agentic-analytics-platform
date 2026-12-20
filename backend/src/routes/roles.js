const express = require("express");
const { z } = require("zod");
const db = require("../db");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { requirePermission } = require("../middleware/auth");
const roleService = require("../services/roleService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const createRoleSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().nullable().optional(),
  permission_ids: z.array(z.number().int()).optional(),
});

const updateRoleSchema = z.object({
  name: z.string().min(1).max(100).nullable().optional(),
  description: z.string().nullable().optional(),
  permission_ids: z.array(z.number().int()).nullable().optional(),
});

router.get(
  "/roles",
  requirePermission("role.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const result = await roleService.listRoles(page, perPage, req.user.company_id);
    res.json(result);
  })
);

router.post(
  "/roles",
  requirePermission("role.create"),
  asyncHandler(async (req, res) => {
    const data = createRoleSchema.parse(req.body);
    const role = await roleService.createRole(data, req.user.id, req.user.company_id);
    res.status(201).json(role);
  })
);

router.get(
  "/roles/:roleId",
  requirePermission("role.read"),
  asyncHandler(async (req, res) => {
    const roleId = parseInt(req.params.roleId, 10);
    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    res.json(await roleService.getRoleResponse(role, req.user.company_id));
  })
);

router.put(
  "/roles/:roleId",
  requirePermission("role.update"),
  asyncHandler(async (req, res) => {
    const roleId = parseInt(req.params.roleId, 10);
    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    const data = updateRoleSchema.parse(req.body);
    if (db.toBool(role.is_system) && data.name !== undefined && data.name !== null && data.name !== role.name) {
      throw new HttpError(400, "System role names cannot be modified");
    }
    res.json(await roleService.updateRole(roleId, data, req.user.id, req.user.company_id));
  })
);

router.delete(
  "/roles/:roleId",
  requirePermission("role.delete"),
  asyncHandler(async (req, res) => {
    const roleId = parseInt(req.params.roleId, 10);
    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    if (db.toBool(role.is_system)) {
      throw new HttpError(400, "System roles cannot be deleted");
    }
    await roleService.deleteRole(roleId, req.user.id);
    res.json({ message: "Role deleted" });
  })
);

router.post(
  "/roles/:roleId/permissions",
  requirePermission("role.update"),
  asyncHandler(async (req, res) => {
    const roleId = parseInt(req.params.roleId, 10);
    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    if (db.toBool(role.is_system)) {
      throw new HttpError(400, "System roles cannot be modified");
    }
    const permissionId = req.body.permission_id;
    if (!permissionId) throw new HttpError(400, "permission_id is required");

    const existing = await db.queryOne(
      "SELECT id FROM role_permissions WHERE role_id = $1 AND permission_id = $2",
      [roleId, permissionId]
    );
    if (!existing) {
      await db.query("INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)", [
        roleId,
        permissionId,
      ]);
    }
    await createAuditLog(req.user.id, "role.add_permission", "role", String(roleId), {
      permission_id: permissionId,
    });
    res.json({ message: "Permission added" });
  })
);

router.delete(
  "/roles/:roleId/permissions/:permissionId",
  requirePermission("role.update"),
  asyncHandler(async (req, res) => {
    const roleId = parseInt(req.params.roleId, 10);
    const permissionId = parseInt(req.params.permissionId, 10);
    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    if (db.toBool(role.is_system)) {
      throw new HttpError(400, "System roles cannot be modified");
    }
    const rp = await db.queryOne(
      "SELECT id FROM role_permissions WHERE role_id = $1 AND permission_id = $2",
      [roleId, permissionId]
    );
    if (!rp) throw new HttpError(404, "Permission not found on role");

    await db.query("DELETE FROM role_permissions WHERE id = $1", [rp.id]);
    await createAuditLog(req.user.id, "role.remove_permission", "role", String(roleId), {
      permission_id: permissionId,
    });
    res.json({ message: "Permission removed" });
  })
);

module.exports = router;
