const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const { settings } = require("../config/env");

let pool = null;
let sqliteDb = null;
let currentDialect = null;

function isPostgresUrl(url) {
  return typeof url === "string" && (url.startsWith("postgres://") || url.startsWith("postgresql://"));
}

function getDialect() {
  if (currentDialect) return currentDialect;
  currentDialect = isPostgresUrl(settings.DATABASE_URL) ? "postgres" : "sqlite";
  return currentDialect;
}

function getSqlitePath(url) {
  if (!url || !url.startsWith("sqlite://")) {
    return path.resolve(__dirname, "../../data/agentic.db");
  }
  const rest = url.slice("sqlite://".length);
  if (rest === ":memory:" || rest === "/:memory:") return ":memory:";
  const cleaned = rest.replace(/^\/+/, "");
  if (path.isAbsolute(cleaned)) return cleaned;
  return path.resolve(__dirname, "../..", cleaned);
}

function initConnection(customUrl = null) {
  const dbUrl = customUrl || settings.DATABASE_URL;
  if (isPostgresUrl(dbUrl)) {
    currentDialect = "postgres";
    if (!pool) {
      pool = new Pool({ connectionString: dbUrl });
    }
    return { dialect: "postgres", pool };
  }

  currentDialect = "sqlite";
  if (!sqliteDb) {
    const { DatabaseSync } = require("node:sqlite");
    const dbPath = getSqlitePath(dbUrl);
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    sqliteDb = new DatabaseSync(dbPath);
    sqliteDb.exec("PRAGMA journal_mode = WAL;");
    sqliteDb.exec("PRAGMA foreign_keys = ON;");
  }
  return { dialect: "sqlite", sqliteDb };
}

function resetConnectionForTest(customUrl = "sqlite://:memory:") {
  if (pool) {
    pool.end().catch(() => {});
    pool = null;
  }
  if (sqliteDb) {
    try {
      sqliteDb.close();
    } catch {
      // ignore
    }
    sqliteDb = null;
  }
  currentDialect = null;
  settings.DATABASE_URL = customUrl;
  return initConnection(customUrl);
}

/**
 * Convert PostgreSQL-style $1, $2... placeholders to SQLite ? placeholders,
 * duplicating parameters if a placeholder index appears multiple times.
 */
function adaptSqlForSqlite(sql, params = []) {
  const expanded = [];
  const adaptedSql = sql.replace(/\$(\d+)/g, (_, numStr) => {
    const idx = parseInt(numStr, 10) - 1;
    let val = idx >= 0 && idx < params.length ? params[idx] : null;
    if (val === undefined) val = null;
    else if (typeof val === "boolean") val = val ? 1 : 0;
    else if (val instanceof Date) val = val.toISOString();
    else if (val !== null && typeof val === "object" && !Buffer.isBuffer(val)) {
      val = JSON.stringify(val);
    }
    expanded.push(val);
    return "?";
  });

  // Also handle if raw ? placeholders were passed directly without $n
  if (expanded.length === 0 && params.length > 0 && adaptedSql.includes("?")) {
    for (const p of params) {
      let val = p;
      if (val === undefined) val = null;
      else if (typeof val === "boolean") val = val ? 1 : 0;
      else if (val instanceof Date) val = val.toISOString();
      else if (val !== null && typeof val === "object" && !Buffer.isBuffer(val)) {
        val = JSON.stringify(val);
      }
      expanded.push(val);
    }
  }

  return { sql: adaptedSql, params: expanded };
}

function adaptParamsForPostgres(params = []) {
  return params.map((val) => {
    if (val === undefined) return null;
    if (val instanceof Date) return val.toISOString();
    return val;
  });
}

function normalizeRow(row) {
  if (!row) return null;
  return { ...row };
}

async function query(sql, params = []) {
  const conn = initConnection();
  if (conn.dialect === "postgres") {
    const res = await conn.pool.query(sql, adaptParamsForPostgres(params));
    return {
      rows: res.rows.map(normalizeRow),
      rowCount: res.rowCount ?? res.rows.length,
    };
  }

  const adapted = adaptSqlForSqlite(sql, params);
  const trimmed = adapted.sql.trim();
  const isReader =
    /^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(trimmed) ||
    /\bRETURNING\b/i.test(trimmed);

  const stmt = conn.sqliteDb.prepare(adapted.sql);
  if (isReader) {
    const rows = stmt.all(...adapted.params).map(normalizeRow);
    return { rows, rowCount: rows.length };
  }
  const info = stmt.run(...adapted.params);
  return { rows: [], rowCount: Number(info.changes || 0), lastInsertRowid: Number(info.lastInsertRowid || 0) };
}

async function queryOne(sql, params = []) {
  const res = await query(sql, params);
  return res.rows[0] || null;
}

async function execRaw(sql) {
  const conn = initConnection();
  if (conn.dialect === "postgres") {
    await conn.pool.query(sql);
  } else {
    conn.sqliteDb.exec(sql);
  }
}

async function waitForDb(maxRetries = 20, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await query("SELECT 1");
      return;
    } catch (err) {
      console.warn(`[db] Database not ready yet (attempt ${attempt}/${maxRetries}): ${err.message}`);
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

function parseJsonField(val, fallback = null) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function toIsoDate(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const str = String(val);
  // SQLite datetime('now') format: 'YYYY-MM-DD HH:MM:SS'
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return str.replace(" ", "T") + "Z";
  }
  return str;
}

function toBool(val, defaultVal = false) {
  if (val === undefined || val === null) return defaultVal;
  return Boolean(val);
}

module.exports = {
  getDialect,
  initConnection,
  resetConnectionForTest,
  query,
  queryOne,
  execRaw,
  waitForDb,
  parseJsonField,
  toIsoDate,
  toBool,
};
