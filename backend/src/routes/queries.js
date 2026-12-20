const express = require("express");
const { z } = require("zod");
const db = require("../db");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { requirePermission } = require("../middleware/auth");
const queryService = require("../services/queryService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const querySchema = z.object({
  database_id: z.number().int(),
  natural_language: z.string().min(1).max(5000),
  conversation_id: z.number().int().nullable().optional(),
  options: z.record(z.any()).nullable().optional(),
});

const rawSqlSchema = z.object({
  database_id: z.number().int(),
  sql: z.string().min(1).max(50000),
  timeout_seconds: z.number().int().min(5).max(300).optional().default(30),
});

const followUpSchema = z.object({
  natural_language: z.string().min(1).max(5000),
});

router.get(
  "/queries",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const databaseId = req.query.database_id ? parseInt(req.query.database_id, 10) : null;
    const status = req.query.status ? String(req.query.status) : null;
    if (status && !["pending", "executing", "completed", "failed", "cancelled"].includes(status)) {
      throw new HttpError(422, "Invalid query status filter");
    }

    const { queries, total, pages } = await queryService.listQueries(
      req.user.id,
      page,
      perPage,
      databaseId,
      status
    );
    res.json({ queries, total, page, per_page: perPage, pages });
  })
);

router.post(
  "/queries",
  requirePermission("query.execute"),
  asyncHandler(async (req, res) => {
    const data = querySchema.parse(req.body);
    const result = await queryService.executeNaturalLanguageQuery(data, req.user.id);
    await createAuditLog(req.user.id, "execute", "query", result.id, {
      database_id: data.database_id,
      status: result.status,
    });
    res.json(result);
  })
);

// Static routes BEFORE /:queryId
router.get(
  "/queries/suggestions",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || "");
    if (q.length < 1 || q.length > 200) {
      throw new HttpError(422, "q parameter must be between 1 and 200 characters");
    }
    const suggestions = await queryService.getSuggestions(req.user.id, q);
    res.json(suggestions);
  })
);

router.post(
  "/queries/sql",
  requirePermission("query.execute"),
  asyncHandler(async (req, res) => {
    const data = rawSqlSchema.parse(req.body);
    const result = await queryService.executeRawSql(data, req.user.id);
    await createAuditLog(req.user.id, "execute_sql", "query", result.id, {
      database_id: data.database_id,
      status: result.status,
    });
    res.json(result);
  })
);

router.get(
  "/queries/:queryId",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    const result = await queryService.getQuery(queryId, req.user.id);
    res.json(result);
  })
);

router.post(
  "/queries/:queryId/cancel",
  requirePermission("query.execute"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    const cancelled = await queryService.cancelQuery(queryId, req.user.id);
    if (!cancelled) throw new HttpError(400, "Query cannot be cancelled in its current state");
    await createAuditLog(req.user.id, "cancel", "query", queryId);
    res.json({ message: "Query cancelled" });
  })
);

router.post(
  "/queries/:queryId/follow-up",
  requirePermission("query.execute"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    const data = followUpSchema.parse(req.body);
    const result = await queryService.followUpQuery(queryId, data, req.user.id);
    await createAuditLog(req.user.id, "follow_up", "query", result.id, { parent_query_id: queryId });
    res.json(result);
  })
);

router.get(
  "/queries/:queryId/explain",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    res.json(await queryService.explainQuery(queryId, req.user.id));
  })
);

router.post(
  "/queries/:queryId/optimize",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    res.json(await queryService.optimizeQuery(queryId, req.user.id));
  })
);

router.post(
  "/queries/:queryId/visualize",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    res.json(await queryService.visualizeQuery(queryId, req.user.id));
  })
);

router.post(
  "/queries/:queryId/favorite",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    await queryService.getQuery(queryId, req.user.id);
    await db.query("UPDATE queries SET is_bookmarked = $1 WHERE id = $2", [true, queryId]);
    await createAuditLog(req.user.id, "favorite", "query", queryId);
    res.json({ message: "Query favorited" });
  })
);

router.delete(
  "/queries/:queryId",
  requirePermission("query.delete"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    const q = await db.queryOne("SELECT * FROM queries WHERE id = $1", [queryId]);
    if (!q || Number(q.user_id) !== Number(req.user.id)) {
      throw new HttpError(404, "Query not found");
    }
    await db.query("DELETE FROM queries WHERE id = $1", [queryId]);
    await createAuditLog(req.user.id, "delete", "query", queryId);
    res.json({ message: "Query deleted" });
  })
);

router.get(
  "/queries/:queryId/export",
  requirePermission("query.read"),
  asyncHandler(async (req, res) => {
    const queryId = parseInt(req.params.queryId, 10);
    const result = await queryService.getQuery(queryId, req.user.id);
    await createAuditLog(req.user.id, "export", "query", queryId);
    res.json(result);
  })
);

module.exports = router;
