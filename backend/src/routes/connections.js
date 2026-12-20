const express = require("express");
const { z } = require("zod");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { requirePermission, userHasPermission } = require("../middleware/auth");
const connectionService = require("../services/connectionService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const connectionCreateSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().nullable().optional(),
  connection_type: z.enum([
    "postgresql", "mysql", "sqlserver", "mariadb", "mongodb", "oracle", "snowflake", "bigquery", "sqlite",
  ]),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  database_name: z.string(),
  schema_name: z.string().optional().default("public"),
  username: z.string(),
  password: z.string(),
  ssl: z.boolean().optional().default(false),
  pool_size: z.number().int().min(1).max(100).optional().default(10),
  timeout_seconds: z.number().int().min(5).max(300).optional().default(30),
});

const connectionUpdateSchema = z.object({
  name: z.string().min(1).max(255).nullable().optional(),
  description: z.string().nullable().optional(),
  connection_type: z.string().nullable().optional(),
  host: z.string().nullable().optional(),
  port: z.number().int().min(1).max(65535).nullable().optional(),
  database_name: z.string().nullable().optional(),
  schema_name: z.string().nullable().optional(),
  username: z.string().nullable().optional(),
  password: z.string().nullable().optional(),
  ssl: z.boolean().nullable().optional(),
  pool_size: z.number().int().min(1).max(100).nullable().optional(),
  timeout_seconds: z.number().int().min(5).max(300).nullable().optional(),
  is_active: z.boolean().nullable().optional(),
});

async function scopeOpts(user) {
  return {
    userId: user.id,
    companyId: user.company_id,
    includeAll: await userHasPermission(user, "access.manage"),
  };
}

router.get(
  "/connections",
  requirePermission("database.read"),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const search = req.query.search ? String(req.query.search) : null;
    const typeFilter = req.query.type
      ? String(req.query.type)
      : req.query.connection_type
      ? String(req.query.connection_type)
      : null;
    const isActive =
      req.query.is_active !== undefined ? req.query.is_active === "true" : undefined;

    const opts = await scopeOpts(req.user);
    const result = await connectionService.listDatabases({
      page,
      perPage,
      search,
      typeFilter,
      isActive,
      ...opts,
    });
    res.json(result);
  })
);

router.post(
  "/connections",
  requirePermission("database.create"),
  asyncHandler(async (req, res) => {
    const data = connectionCreateSchema.parse(req.body);
    const result = await connectionService.createDatabase(data, req.user.id);
    await createAuditLog(req.user.id, "create", "database", result.id, { name: data.name });
    res.status(201).json(result);
  })
);

// Static routes BEFORE /:databaseId
router.post(
  "/connections/test",
  requirePermission("database.test"),
  asyncHandler(async (req, res) => {
    const data = connectionCreateSchema.parse(req.body);
    const connector = await connectionService.getConnector({
      type: data.connection_type,
      host: data.host,
      port: data.port,
      database_name: data.database_name,
      username: data.username,
      password: data.password,
      schema_name: data.schema_name,
      ssl: data.ssl,
    });
    const result = await connector.testConnection();
    await createAuditLog(req.user.id, "test", "database", null, { success: result.success });
    res.json(result);
  })
);

router.get(
  "/connections/health/batch",
  requirePermission("database.read"),
  asyncHandler(async (req, res) => {
    const opts = await scopeOpts(req.user);
    const result = await connectionService.checkAllHealth(opts);
    res.json(result);
  })
);

router.get(
  "/connections/:databaseId",
  requirePermission("database.read"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const conn = await connectionService.getDatabase(dbId, opts);
    if (!conn) throw new HttpError(404, "Database not found");
    res.json(connectionService.formatDatabaseResponse(conn));
  })
);

router.put(
  "/connections/:databaseId",
  requirePermission("database.update"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const data = connectionUpdateSchema.parse(req.body);
    const opts = await scopeOpts(req.user);
    const result = await connectionService.updateDatabase(dbId, data, opts);
    if (!result) throw new HttpError(404, "Database not found");
    await createAuditLog(req.user.id, "update", "database", dbId);
    res.json(result);
  })
);

router.delete(
  "/connections/:databaseId",
  requirePermission("database.delete"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const conn = await connectionService.getDatabase(dbId, opts);
    if (!conn) throw new HttpError(404, "Database not found");
    const deleted = await connectionService.deleteDatabase(dbId, opts);
    if (!deleted) throw new HttpError(404, "Database not found");
    await createAuditLog(req.user.id, "delete", "database", dbId, {
      name: conn.name,
      type: conn.type,
      host: conn.host,
      port: conn.port,
      database_name: conn.database_name,
      username: conn.username,
    });
    res.json({ message: "Database removed successfully" });
  })
);

router.post(
  "/connections/:databaseId/test",
  requirePermission("database.test"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const result = await connectionService.testConnection(dbId, opts);
    if (!result) throw new HttpError(404, "Database not found");
    await createAuditLog(req.user.id, "test", "database", dbId, { success: result.success });
    res.json(result);
  })
);

router.get(
  "/connections/:databaseId/health",
  requirePermission("database.read"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const result = await connectionService.checkHealth(dbId, opts);
    if (!result) throw new HttpError(404, "Database not found");
    res.json(result);
  })
);

const syncHandler = asyncHandler(async (req, res) => {
  const dbId = parseInt(req.params.databaseId, 10);
  const opts = await scopeOpts(req.user);
  const result = await connectionService.syncSchema(dbId, opts);
  if (!result) throw new HttpError(404, "Database not found");
  await createAuditLog(req.user.id, "sync", "database", dbId, { status: result.status });
  res.json(result);
});

router.post("/connections/:databaseId/sync", requirePermission("database.sync"), syncHandler);
router.post("/connections/:databaseId/refresh-schema", requirePermission("database.sync"), syncHandler);

router.get(
  "/connections/:databaseId/schema",
  requirePermission("database.schema"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const schema = await connectionService.getSchema(dbId, opts);
    if (!schema) throw new HttpError(404, "Database not found");
    res.json(schema);
  })
);

router.get(
  "/connections/:databaseId/tables",
  requirePermission("database.schema"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const tables = await connectionService.getTables(dbId, opts);
    if (!tables) throw new HttpError(404, "Database not found");
    res.json({ tables });
  })
);

router.get(
  "/connections/:databaseId/tables/:tableName",
  requirePermission("database.schema"),
  asyncHandler(async (req, res) => {
    const dbId = parseInt(req.params.databaseId, 10);
    const opts = await scopeOpts(req.user);
    const table = await connectionService.getTableDetails(dbId, req.params.tableName, opts);
    if (!table) throw new HttpError(404, "Database or table not found");
    res.json(table);
  })
);

module.exports = router;
