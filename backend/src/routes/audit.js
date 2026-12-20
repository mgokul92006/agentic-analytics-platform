const express = require("express");
const { asyncHandler } = require("../middleware/errorHandler");
const { requirePermission } = require("../middleware/auth");
const auditService = require("../services/auditService");

const router = express.Router();

router.get(
  "/audit/logs",
  requirePermission("audit.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(req.query.per_page, 10) || 50));
    const { logs, total } = await auditService.getAuditLogs({
      page,
      perPage,
      userId: req.query.user_id ? parseInt(req.query.user_id, 10) : null,
      action: req.query.action ? String(req.query.action) : null,
      resourceType: req.query.resource_type ? String(req.query.resource_type) : null,
      status: req.query.status ? String(req.query.status) : null,
      search: req.query.search ? String(req.query.search) : null,
      startDate: req.query.start_date ? String(req.query.start_date) : null,
      endDate: req.query.end_date ? String(req.query.end_date) : null,
      sortBy: req.query.sort_by ? String(req.query.sort_by) : "created_at",
      sortOrder: req.query.sort_order ? String(req.query.sort_order) : "desc",
      companyId: req.user.company_id,
    });
    res.json({ logs, total, page, per_page: perPage });
  })
);

router.get(
  "/audit/stats",
  requirePermission("audit.read"),
  asyncHandler(async (req, res) => {
    const stats = await auditService.getAuditStats({
      companyId: req.user.company_id,
      startDate: req.query.start_date ? String(req.query.start_date) : null,
      endDate: req.query.end_date ? String(req.query.end_date) : null,
    });
    res.json(stats);
  })
);

router.get(
  "/audit/logs/export",
  requirePermission("audit.read"),
  asyncHandler(async (req, res) => {
    const { logs, total } = await auditService.getAuditLogs({
      page: 1,
      perPage: 1000,
      companyId: req.user.company_id,
    });
    res.json({ logs, total, page: 1, per_page: total });
  })
);

module.exports = router;
