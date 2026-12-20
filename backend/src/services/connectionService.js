const dns = require("dns");
const db = require("../db");
const { encryptSecret, decryptSecret } = require("../utils/security");
const { friendlyError } = require("../utils/errorMessages");
const { HttpError } = require("../middleware/errorHandler");
const { PostgreSQLConnector } = require("../mcp/postgresqlConnector");
const { MySQLConnector } = require("../mcp/mysqlConnector");
const { SQLServerConnector } = require("../mcp/sqlserverConnector");
const { MongoDBConnector } = require("../mcp/mongodbConnector");
const { OracleConnector } = require("../mcp/oracleConnector");
const { SQLiteConnector } = require("../mcp/sqliteConnector");

function formatDatabaseResponse(c) {
  return {
    id: c.id,
    name: c.name,
    description: c.description ?? null,
    connection_type: c.type || c.connection_type,
    host: c.host,
    port: Number(c.port),
    database_name: c.database_name,
    schema_name: c.schema_name || "public",
    username: c.username,
    ssl: db.toBool(c.ssl, false),
    is_active: db.toBool(c.is_active, true),
    pool_size: Number(c.pool_size ?? 10),
    timeout_seconds: Number(c.timeout_seconds ?? 30),
    health_status: c.health_status === null || c.health_status === undefined ? null : db.toBool(c.health_status),
    health_latency_ms: c.health_latency_ms ?? null,
    health_checked_at: db.toIsoDate(c.health_checked_at),
    last_sync_at: db.toIsoDate(c.last_sync_at),
    created_by: c.created_by,
    created_at: db.toIsoDate(c.created_at),
    updated_at: db.toIsoDate(c.updated_at),
  };
}

let _hasDockerHostCache = null;
async function resolveHost(host) {
  if (!host) return host;
  let h = String(host).trim();
  if (h.includes(":") && !h.startsWith("[")) {
    const parts = h.split(":");
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      h = parts[0];
    }
  }
  if (["localhost", "127.0.0.1", "0.0.0.0"].includes(h.toLowerCase())) {
    if (_hasDockerHostCache === null) {
      try {
        await dns.promises.lookup("host.docker.internal");
        // Only rewrite if inside Docker (i.e. /.dockerenv exists)
        const fs = require("fs");
        _hasDockerHostCache = fs.existsSync("/.dockerenv");
      } catch {
        _hasDockerHostCache = false;
      }
    }
    if (_hasDockerHostCache) return "host.docker.internal";
  }
  return h;
}

async function getConnector(dbConn) {
  const password = decryptSecret(dbConn.password);
  const host = await resolveHost(dbConn.host);
  const cType = String(dbConn.type || dbConn.connection_type || "").toLowerCase();

  if (cType === "mysql" || cType === "mariadb") {
    return new MySQLConnector({
      host,
      port: dbConn.port,
      database: dbConn.database_name,
      user: dbConn.username,
      password,
      schema: dbConn.database_name,
      ssl: db.toBool(dbConn.ssl, false),
    });
  }
  if (cType === "sqlserver" || cType === "mssql") {
    return new SQLServerConnector({
      host,
      port: dbConn.port,
      database: dbConn.database_name,
      user: dbConn.username,
      password,
      schema: dbConn.schema_name || "dbo",
      ssl: db.toBool(dbConn.ssl, false),
    });
  }
  if (cType === "mongodb") {
    return new MongoDBConnector({
      host,
      port: dbConn.port,
      database: dbConn.database_name,
      user: dbConn.username,
      password,
      ssl: db.toBool(dbConn.ssl, false),
    });
  }
  if (cType === "oracle") {
    return new OracleConnector({
      host,
      port: dbConn.port,
      database: dbConn.database_name,
      user: dbConn.username,
      password,
      schema: dbConn.schema_name || dbConn.username,
      ssl: db.toBool(dbConn.ssl, false),
    });
  }
  if (cType === "sqlite") {
    return new SQLiteConnector({
      database: dbConn.database_name,
    });
  }

  return new PostgreSQLConnector({
    host,
    port: dbConn.port,
    database: dbConn.database_name,
    user: dbConn.username,
    password,
    schema: dbConn.schema_name || "public",
    ssl: db.toBool(dbConn.ssl, false),
  });
}

function buildScopeFilter({ userId = null, companyId = null, includeAll = false }, params) {
  const conditions = [];
  const pushParam = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (companyId !== null && companyId !== undefined) {
    const cRef = pushParam(companyId);
    const uRef = pushParam(userId ?? 0);
    conditions.push(`(company_id = ${cRef} OR (company_id IS NULL AND created_by = ${uRef}))`);
  } else if (userId !== null && userId !== undefined && !includeAll) {
    conditions.push(`created_by = ${pushParam(userId)}`);
  }
  return conditions;
}

async function listDatabases({
  page = 1,
  perPage = 20,
  search = null,
  typeFilter = null,
  isActive = undefined,
  userId = null,
  companyId = null,
  includeAll = false,
}) {
  const params = [];
  const conditions = buildScopeFilter({ userId, companyId, includeAll }, params);
  const pushParam = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (search && search.trim()) {
    const ref = pushParam(`%${search.trim().toLowerCase()}%`);
    conditions.push(`(LOWER(name) LIKE ${ref} OR LOWER(host) LIKE ${ref} OR LOWER(database_name) LIKE ${ref})`);
  }
  if (typeFilter) {
    conditions.push(`type = ${pushParam(typeFilter)}`);
  }
  if (isActive !== undefined && isActive !== null) {
    conditions.push(`is_active = ${pushParam(Boolean(isActive))}`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM database_connections ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);

  const offset = (page - 1) * perPage;
  const limitRef = pushParam(perPage);
  const offsetRef = pushParam(offset);

  const res = await db.query(
    `SELECT * FROM database_connections ${whereClause} ORDER BY created_at DESC LIMIT ${limitRef} OFFSET ${offsetRef}`,
    params
  );

  return {
    connections: res.rows.map(formatDatabaseResponse),
    total,
  };
}

async function getDatabase(dbId, { userId = null, companyId = null, includeAll = false } = {}) {
  const params = [dbId];
  const conditions = ["id = $1", ...buildScopeFilter({ userId, companyId, includeAll }, params)];
  return db.queryOne(`SELECT * FROM database_connections WHERE ${conditions.join(" AND ")}`, params);
}

async function createDatabase(data, userId) {
  const creator = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
  const companyId = creator ? creator.company_id : null;

  const row = await db.queryOne(
    `INSERT INTO database_connections
      (name, description, type, host, port, database_name, schema_name, username, password, ssl, pool_size, timeout_seconds, created_by, company_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING *`,
    [
      data.name,
      data.description ?? null,
      data.connection_type,
      data.host,
      data.port,
      data.database_name,
      data.schema_name || "public",
      data.username,
      encryptSecret(data.password),
      Boolean(data.ssl),
      data.pool_size ?? 10,
      data.timeout_seconds ?? 30,
      userId,
      companyId,
    ]
  );

  return formatDatabaseResponse(row);
}

async function updateDatabase(dbId, data, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;

  const updated = await db.queryOne(
    `UPDATE database_connections
     SET name = $1,
         description = $2,
         type = $3,
         host = $4,
         port = $5,
         database_name = $6,
         schema_name = $7,
         username = $8,
         password = $9,
         ssl = $10,
         pool_size = $11,
         timeout_seconds = $12,
         is_active = $13,
         updated_at = $14
     WHERE id = $15
     RETURNING *`,
    [
      data.name !== undefined ? data.name : conn.name,
      data.description !== undefined ? data.description : conn.description,
      data.connection_type !== undefined ? data.connection_type : conn.type,
      data.host !== undefined ? data.host : conn.host,
      data.port !== undefined ? data.port : conn.port,
      data.database_name !== undefined ? data.database_name : conn.database_name,
      data.schema_name !== undefined ? data.schema_name : conn.schema_name,
      data.username !== undefined ? data.username : conn.username,
      data.password ? encryptSecret(data.password) : conn.password,
      data.ssl !== undefined ? Boolean(data.ssl) : db.toBool(conn.ssl, false),
      data.pool_size !== undefined ? data.pool_size : conn.pool_size,
      data.timeout_seconds !== undefined ? data.timeout_seconds : conn.timeout_seconds,
      data.is_active !== undefined ? Boolean(data.is_active) : db.toBool(conn.is_active, true),
      new Date().toISOString(),
      dbId,
    ]
  );

  return formatDatabaseResponse(updated);
}

async function deleteDatabase(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return false;
  await db.query("DELETE FROM database_connections WHERE id = $1", [dbId]);
  return true;
}

async function testConnection(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;
  const connector = await getConnector(conn);
  return connector.testConnection();
}

async function checkHealth(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;

  const now = new Date();
  if (conn.health_checked_at) {
    const prev = new Date(db.toIsoDate(conn.health_checked_at));
    if ((now.getTime() - prev.getTime()) / 1000 < 5) {
      return {
        healthy: conn.health_status !== null && conn.health_status !== undefined ? db.toBool(conn.health_status) : false,
        latency_ms: conn.health_latency_ms ?? null,
        checked_at: db.toIsoDate(conn.health_checked_at),
      };
    }
  }

  let healthy = false;
  let latencyMs = null;
  try {
    const connector = await getConnector(conn);
    const res = await connector.testConnection();
    healthy = res.success;
    latencyMs = res.latency_ms ?? null;
  } catch {
    healthy = false;
    latencyMs = null;
  }

  const checkedAt = now.toISOString();
  await db.query(
    "UPDATE database_connections SET health_status = $1, health_latency_ms = $2, health_checked_at = $3 WHERE id = $4",
    [healthy, latencyMs, checkedAt, dbId]
  );

  return {
    healthy,
    latency_ms: latencyMs,
    checked_at: checkedAt,
  };
}

async function checkAllHealth(scopeOpts) {
  const params = [];
  const conditions = buildScopeFilter(scopeOpts, params);
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const res = await db.query(`SELECT * FROM database_connections ${whereClause}`, params);
  const connections = res.rows;

  const nowIso = new Date().toISOString();
  const timeoutPromise = (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms));

  const items = await Promise.all(
    connections.map(async (conn) => {
      let probe = null;
      try {
        const connector = await getConnector(conn);
        probe = await Promise.race([connector.testConnection(), timeoutPromise(15000)]);
      } catch {
        probe = null;
      }
      const healthy = probe ? Boolean(probe.success) : false;
      const latencyMs = probe ? probe.latency_ms ?? null : null;
      if (probe !== null) {
        await db.query(
          "UPDATE database_connections SET health_status = $1, health_latency_ms = $2, health_checked_at = $3 WHERE id = $4",
          [healthy, latencyMs, nowIso, conn.id]
        );
      }
      return {
        id: conn.id,
        name: conn.name,
        healthy,
        latency_ms: latencyMs,
        checked_at: nowIso,
      };
    })
  );

  return { connections: items };
}

async function getSchema(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;

  const cached = db.parseJsonField(conn.schema_cache, null);
  if (cached) {
    return {
      database_id: dbId,
      schema_name: cached.schema_name || conn.schema_name || "public",
      tables: cached.tables || [],
      views: cached.views || [],
      foreign_keys: cached.foreign_keys || [],
      last_synced_at: db.toIsoDate(conn.schema_cache_updated_at || conn.last_sync_at),
    };
  }

  const connector = await getConnector(conn);
  try {
    const schema = await connector.getSchema();
    schema.database_id = dbId;
    schema.last_synced_at = db.toIsoDate(conn.schema_cache_updated_at || conn.last_sync_at);
    return schema;
  } catch (err) {
    throw new HttpError(400, `Failed to get schema: ${friendlyError(err.message)}`);
  } finally {
    await connector.close().catch(() => {});
  }
}

async function syncSchema(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;

  const connector = await getConnector(conn);
  try {
    const result = await connector.syncSchema(dbId);
    if (result.status === "completed") {
      const schema = await connector.getSchema();
      const nowIso = new Date().toISOString();
      await db.query(
        "UPDATE database_connections SET schema_cache = $1, schema_cache_updated_at = $2, last_sync_at = $3 WHERE id = $4",
        [JSON.stringify(schema), nowIso, result.synced_at, dbId]
      );
    }
    return result;
  } finally {
    await connector.close().catch(() => {});
  }
}

async function getTables(dbId, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;
  const connector = await getConnector(conn);
  try {
    return await connector.getTablesList();
  } catch (err) {
    throw new HttpError(400, `Failed to list tables: ${friendlyError(err.message)}`);
  } finally {
    await connector.close().catch(() => {});
  }
}

async function getTableDetails(dbId, tableName, scopeOpts) {
  const conn = await getDatabase(dbId, scopeOpts);
  if (!conn) return null;
  const connector = await getConnector(conn);
  try {
    return await connector.getTableDetails(tableName);
  } catch (err) {
    throw new HttpError(400, `Failed to get table details: ${friendlyError(err.message)}`);
  } finally {
    await connector.close().catch(() => {});
  }
}

module.exports = {
  formatDatabaseResponse,
  getConnector,
  listDatabases,
  getDatabase,
  createDatabase,
  updateDatabase,
  deleteDatabase,
  testConnection,
  checkHealth,
  checkAllHealth,
  getSchema,
  syncSchema,
  getTables,
  getTableDetails,
};
