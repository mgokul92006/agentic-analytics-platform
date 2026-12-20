const express = require("express");
const db = require("../db");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { requirePermission } = require("../middleware/auth");

const router = express.Router();

function formatPerm(p) {
  return {
    id: p.id,
    name: p.name,
    resource: p.resource,
    action: p.action,
    description: p.description || "",
    created_at: db.toIsoDate(p.created_at),
  };
}

router.get(
  "/permissions",
  requirePermission("role.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(req.query.per_page, 10) || 100));
    const resource = req.query.resource ? String(req.query.resource) : null;

    const whereClause = resource ? "WHERE resource = $1" : "";
    const params = resource ? [resource] : [];

    const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM permissions ${whereClause}`, params);
    const total = Number(countRow?.cnt || 0);
    const offset = (page - 1) * perPage;

    const pRes = await db.query(
      `SELECT * FROM permissions ${whereClause} ORDER BY id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, offset]
    );

    res.json({
      permissions: pRes.rows.map(formatPerm),
      total,
    });
  })
);

router.get(
  "/permissions/:permissionId",
  requirePermission("role.read"),
  asyncHandler(async (req, res) => {
    const permId = parseInt(req.params.permissionId, 10);
    const perm = await db.queryOne("SELECT * FROM permissions WHERE id = $1", [permId]);
    if (!perm) throw new HttpError(404, "Permission not found");
    res.json(formatPerm(perm));
  })
);

module.exports = router;
