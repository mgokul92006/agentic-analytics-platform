const express = require("express");
const { z } = require("zod");
const db = require("../db");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { getCurrentUser, requirePermission, isUserSuperadmin } = require("../middleware/auth");
const userService = require("../services/userService");
const roleService = require("../services/roleService");
const { changePassword } = require("../services/authService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const updateProfileSchema = z.object({
  full_name: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
  bio: z.string().nullable().optional(),
});

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  full_name: z.string().min(1),
  phone: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  role_id: z.number().int().nullable().optional(),
  roles: z.array(z.string()).nullable().optional(),
  role_ids: z.array(z.number().int()).nullable().optional(),
});

const changePwSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8),
});

router.get(
  "/users/me",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const profile = await userService.getUserResponse(req.user);
    res.json(profile);
  })
);

router.put(
  "/users/me",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const data = updateProfileSchema.parse(req.body);
    const updated = await userService.updateProfile(req.user.id, data, req.user.id);
    res.json(updated);
  })
);

router.put(
  "/users/me/password",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const data = changePwSchema.parse(req.body);
    const result = await changePassword(req.user.id, data.current_password, data.new_password);
    res.json(result);
  })
);

router.get(
  "/users",
  requirePermission("user.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const search = req.query.search ? String(req.query.search) : null;
    const isActive =
      req.query.is_active !== undefined ? req.query.is_active === "true" : undefined;
    const roleId = req.query.role_id ? parseInt(req.query.role_id, 10) : null;
    const sortBy = req.query.sort_by ? String(req.query.sort_by) : "created_at";
    const sortOrder = req.query.sort_order ? String(req.query.sort_order) : "desc";

    const { users, total } = await userService.listUsers({
      page,
      perPage,
      search,
      isActive,
      roleId,
      sortBy,
      sortOrder,
      companyId: req.user.company_id,
    });
    const pages = Math.max(1, Math.ceil(total / perPage));
    res.json({ users, total, page, per_page: perPage, pages });
  })
);

router.post(
  "/users",
  requirePermission("user.create"),
  asyncHandler(async (req, res) => {
    const data = createUserSchema.parse(req.body);
    const user = await userService.createUser(data, req.user.id);
    res.status(201).json(user);
  })
);

router.get(
  "/users/:userId",
  requirePermission("user.read"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const user = await userService.getUserById(userId);
    if (!user) throw new HttpError(404, "User not found");
    if (req.user.company_id && user.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    res.json(await userService.getUserResponse(user));
  })
);

router.put(
  "/users/:userId",
  requirePermission("user.update"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const user = await userService.getUserById(userId);
    if (!user) throw new HttpError(404, "User not found");
    if (req.user.company_id && user.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    const data = updateProfileSchema.parse(req.body);
    res.json(await userService.updateProfile(userId, data, req.user.id));
  })
);

router.delete(
  "/users/:userId",
  requirePermission("user.delete"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    if (Number(req.user.id) === userId) {
      throw new HttpError(400, "You cannot delete your own account");
    }
    const user = await userService.getUserById(userId);
    if (!user) throw new HttpError(404, "User not found");
    if (req.user.company_id && user.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    if (await isUserSuperadmin(user)) {
      throw new HttpError(403, "Cannot delete the company SuperAdmin");
    }
    await userService.deleteUser(userId, req.user.id);
    res.json({ message: "User deleted" });
  })
);

router.post(
  "/users/:userId/activate",
  requirePermission("user.update"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const user = await userService.getUserById(userId);
    if (!user) throw new HttpError(404, "User not found");
    if (req.user.company_id && user.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    await db.query("UPDATE users SET is_active = $1, updated_at = $2 WHERE id = $3", [
      true,
      new Date().toISOString(),
      userId,
    ]);
    await createAuditLog(req.user.id, "user.activate", "user", String(userId));
    res.json({ message: "User activated" });
  })
);

router.post(
  "/users/:userId/deactivate",
  requirePermission("user.update"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const user = await userService.getUserById(userId);
    if (!user) throw new HttpError(404, "User not found");
    if (
      Number(req.user.id) === userId ||
      (req.user.email && req.user.email.toLowerCase() === user.email.toLowerCase())
    ) {
      throw new HttpError(400, "You cannot deactivate your own account");
    }
    if (req.user.company_id && user.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    if (await isUserSuperadmin(user)) {
      throw new HttpError(403, "Cannot deactivate the company SuperAdmin");
    }
    await db.query("UPDATE users SET is_active = $1, updated_at = $2 WHERE id = $3", [
      false,
      new Date().toISOString(),
      userId,
    ]);
    await createAuditLog(req.user.id, "user.deactivate", "user", String(userId));
    res.json({ message: "User deactivated" });
  })
);

router.get(
  "/users/:userId/roles",
  requirePermission("user.read"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const rRes = await db.query(
      `SELECT r.* FROM roles r JOIN user_roles ur ON r.id = ur.role_id WHERE ur.user_id = $1`,
      [userId]
    );
    const roles = [];
    for (const r of rRes.rows) {
      roles.push(await roleService.getRoleResponse(r, req.user.company_id));
    }
    res.json({ roles, total: roles.length });
  })
);

router.put(
  "/users/:userId/roles",
  requirePermission("access.manage"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    if (Number(req.user.id) === userId) {
      throw new HttpError(400, "You cannot modify your own roles");
    }
    const targetUser = await userService.getUserById(userId);
    if (!targetUser) throw new HttpError(404, "User not found");
    if (req.user.company_id && targetUser.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }
    if (await isUserSuperadmin(targetUser)) {
      throw new HttpError(403, "Cannot modify roles of the company SuperAdmin.");
    }

    const roleId = req.body.role_id;
    const roleName = req.body.role || req.body.role_name;
    let role = null;
    if (roleId) role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    else if (roleName) role = await db.queryOne("SELECT * FROM roles WHERE name = $1", [roleName]);
    else throw new HttpError(400, "role_id or role name is required");

    if (!role) throw new HttpError(404, "Role not found");
    if (role.name === "SuperAdmin") {
      throw new HttpError(
        403,
        "SuperAdmin role cannot be assigned. There can only be one SuperAdmin (the Company Owner)."
      );
    }

    await db.query("DELETE FROM user_roles WHERE user_id = $1", [userId]);
    await db.query("INSERT INTO user_roles (user_id, role_id, assigned_by) VALUES ($1, $2, $3)", [
      userId,
      role.id,
      req.user.id,
    ]);
    await createAuditLog(req.user.id, "user.set_role", "user", String(userId), {
      role_id: role.id,
      role_name: role.name,
    });
    res.json({ message: `Role updated to ${role.name}` });
  })
);

router.post(
  "/users/:userId/roles",
  requirePermission("access.manage"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    if (Number(req.user.id) === userId) {
      throw new HttpError(400, "You cannot modify your own roles");
    }
    const roleId = req.body.role_id;
    if (!roleId) throw new HttpError(400, "role_id is required");

    const targetUser = await userService.getUserById(userId);
    if (!targetUser) throw new HttpError(404, "User not found");
    if (req.user.company_id && targetUser.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }

    const role = await db.queryOne("SELECT * FROM roles WHERE id = $1", [roleId]);
    if (!role) throw new HttpError(404, "Role not found");
    if (role.name === "SuperAdmin") {
      throw new HttpError(
        403,
        "SuperAdmin role cannot be assigned. There can only be one SuperAdmin (the Company Owner)."
      );
    }
    if ((await isUserSuperadmin(targetUser)) && !(await isUserSuperadmin(req.user))) {
      throw new HttpError(403, "Cannot modify roles of the company SuperAdmin.");
    }

    const existing = await db.queryOne(
      "SELECT id FROM user_roles WHERE user_id = $1 AND role_id = $2",
      [userId, roleId]
    );
    if (existing) throw new HttpError(409, "Role already assigned");

    await db.query("INSERT INTO user_roles (user_id, role_id, assigned_by) VALUES ($1, $2, $3)", [
      userId,
      roleId,
      req.user.id,
    ]);
    await createAuditLog(req.user.id, "user.assign_role", "user", String(userId), { role_id: roleId });
    res.json({ message: "Role assigned" });
  })
);

router.delete(
  "/users/:userId/roles/:roleId",
  requirePermission("access.manage"),
  asyncHandler(async (req, res) => {
    const userId = parseInt(req.params.userId, 10);
    const roleId = parseInt(req.params.roleId, 10);
    if (Number(req.user.id) === userId) {
      throw new HttpError(400, "You cannot modify your own roles");
    }
    const targetUser = await userService.getUserById(userId);
    if (!targetUser) throw new HttpError(404, "User not found");
    if (req.user.company_id && targetUser.company_id !== req.user.company_id) {
      throw new HttpError(404, "User not found");
    }

    if (await isUserSuperadmin(targetUser)) {
      const role = await db.queryOne("SELECT name FROM roles WHERE id = $1", [roleId]);
      if (role && role.name === "SuperAdmin") {
        throw new HttpError(403, "Cannot remove SuperAdmin role from company SuperAdmin");
      }
      if (!(await isUserSuperadmin(req.user))) {
        throw new HttpError(403, "Cannot modify roles of the company SuperAdmin");
      }
    }

    const ur = await db.queryOne("SELECT id FROM user_roles WHERE user_id = $1 AND role_id = $2", [
      userId,
      roleId,
    ]);
    if (!ur) throw new HttpError(404, "Role assignment not found");

    await db.query("DELETE FROM user_roles WHERE id = $1", [ur.id]);
    await createAuditLog(req.user.id, "user.remove_role", "user", String(userId), { role_id: roleId });
    res.json({ message: "Role removed" });
  })
);

module.exports = router;
