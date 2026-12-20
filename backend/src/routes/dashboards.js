const express = require("express");
const { z } = require("zod");
const db = require("../db");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { requirePermission, userHasPermission } = require("../middleware/auth");
const dashboardService = require("../services/dashboardService");

const router = express.Router();

const createDashboardSchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().nullable().optional(),
  is_template: z.boolean().optional().default(false),
});

const updateDashboardSchema = z.object({
  title: z.string().min(1).max(255).nullable().optional(),
  description: z.string().nullable().optional(),
  is_template: z.boolean().nullable().optional(),
  is_public: z.boolean().nullable().optional(),
});

const widgetConfigSchema = z.object({
  widget_type: z.string().min(1),
  title: z.string().min(1),
  position_x: z.number().int().optional().default(0),
  position_y: z.number().int().optional().default(0),
  width: z.number().int().optional().default(6),
  height: z.number().int().optional().default(4),
  config: z.record(z.any()).nullable().optional(),
  query_id: z.number().int().nullable().optional(),
  refresh_interval: z.number().int().min(0).optional().default(0),
});

const layoutSchema = z.object({
  widgets: z.array(
    z.object({
      id: z.number().int(),
      position_x: z.number().int(),
      position_y: z.number().int(),
      width: z.number().int(),
      height: z.number().int(),
    })
  ),
});

const autoGenerateSchema = z.object({
  database_id: z.number().int(),
  query_text: z.string().nullable().optional(),
});

async function scopeOpts(user) {
  return {
    userId: user.id,
    companyId: user.company_id,
    includeAll: await userHasPermission(user, "access.manage"),
  };
}

async function getOwnedDashboard(dashboardId, user) {
  const opts = await scopeOpts(user);
  const dash = await dashboardService.getDashboardDetail(dashboardId, opts);
  if (!dash) throw new HttpError(404, "Dashboard not found");
  return dash;
}

router.get(
  "/dashboards",
  requirePermission("dashboard.read"),
  asyncHandler(async (req, res) => {
    const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const opts = await scopeOpts(req.user);
    res.json(await dashboardService.listDashboards(skip, limit, opts));
  })
);

router.post(
  "/dashboards",
  requirePermission("dashboard.create"),
  asyncHandler(async (req, res) => {
    const data = createDashboardSchema.parse(req.body);
    const dash = await dashboardService.createDashboard(data, req.user.id, req.user.company_id);
    res.status(201).json(dash);
  })
);

// Static route BEFORE /:dashboardId
router.post(
  "/dashboards/auto-generate",
  requirePermission("dashboard.create"),
  asyncHandler(async (req, res) => {
    const data = autoGenerateSchema.parse(req.body);
    const dash = await dashboardService.autoGenerateFromQuery({
      databaseId: data.database_id,
      queryText: data.query_text ?? null,
      userId: req.user.id,
    });
    res.status(201).json(dash);
  })
);

router.get(
  "/dashboards/:dashboardId",
  requirePermission("dashboard.read"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.dashboardId, 10);
    res.json(await getOwnedDashboard(id, req.user));
  })
);

router.put(
  "/dashboards/:dashboardId",
  requirePermission("dashboard.update"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.dashboardId, 10);
    await getOwnedDashboard(id, req.user);
    const data = updateDashboardSchema.parse(req.body);
    res.json(await dashboardService.updateDashboard(id, data));
  })
);

router.delete(
  "/dashboards/:dashboardId",
  requirePermission("dashboard.delete"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.dashboardId, 10);
    await getOwnedDashboard(id, req.user);
    await dashboardService.deleteDashboard(id);
    res.status(204).send();
  })
);

router.post(
  "/dashboards/:dashboardId/widgets",
  requirePermission("dashboard.update"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.dashboardId, 10);
    await getOwnedDashboard(id, req.user);
    const data = widgetConfigSchema.parse(req.body);
    const config = { ...(data.config || {}) };
    if (data.query_id && !config.sql) {
      const manageAll = await userHasPermission(req.user, "access.manage");
      const q = manageAll
        ? await db.queryOne("SELECT generated_sql, database_id FROM queries WHERE id = $1", [data.query_id])
        : await db.queryOne("SELECT generated_sql, database_id FROM queries WHERE id = $1 AND user_id = $2", [
            data.query_id,
            req.user.id,
          ]);
      if (q && q.generated_sql) {
        config.sql = q.generated_sql;
        config.database_id = q.database_id;
      }
    }
    const widget = await dashboardService.addWidget({
      dashboardId: id,
      widgetType: data.widget_type,
      title: data.title,
      positionX: data.position_x,
      positionY: data.position_y,
      width: data.width,
      height: data.height,
      queryId: data.query_id ?? null,
      config,
    });
    res.status(201).json(widget);
  })
);

router.put(
  "/dashboards/:dashboardId/widgets/:widgetId",
  requirePermission("dashboard.update"),
  asyncHandler(async (req, res) => {
    const dashboardId = parseInt(req.params.dashboardId, 10);
    const widgetId = parseInt(req.params.widgetId, 10);
    await getOwnedDashboard(dashboardId, req.user);
    const data = widgetConfigSchema.parse(req.body);
    const config = { ...(data.config || {}) };
    if (data.query_id && !config.sql) {
      const manageAll = await userHasPermission(req.user, "access.manage");
      const q = manageAll
        ? await db.queryOne("SELECT generated_sql, database_id FROM queries WHERE id = $1", [data.query_id])
        : await db.queryOne("SELECT generated_sql, database_id FROM queries WHERE id = $1 AND user_id = $2", [
            data.query_id,
            req.user.id,
          ]);
      if (q && q.generated_sql) {
        config.sql = q.generated_sql;
        config.database_id = q.database_id;
      }
    }
    const widget = await dashboardService.updateWidget(widgetId, dashboardId, {
      ...data,
      config,
    });
    res.json(widget);
  })
);

router.delete(
  "/dashboards/:dashboardId/widgets/:widgetId",
  requirePermission("dashboard.update"),
  asyncHandler(async (req, res) => {
    const dashboardId = parseInt(req.params.dashboardId, 10);
    const widgetId = parseInt(req.params.widgetId, 10);
    await getOwnedDashboard(dashboardId, req.user);
    const ok = await dashboardService.deleteWidget(widgetId, dashboardId);
    if (!ok) throw new HttpError(404, "Widget not found");
    res.status(204).send();
  })
);

router.put(
  "/dashboards/:dashboardId/layout",
  requirePermission("dashboard.update"),
  asyncHandler(async (req, res) => {
    const dashboardId = parseInt(req.params.dashboardId, 10);
    await getOwnedDashboard(dashboardId, req.user);
    const data = layoutSchema.parse(req.body);
    const widgets = await dashboardService.updateLayout(dashboardId, data.widgets);
    res.json(widgets);
  })
);

module.exports = router;
