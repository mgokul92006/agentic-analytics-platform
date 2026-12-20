const { Client } = require("pg");
const { friendlyError } = require("../utils/errorMessages");

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

class PostgreSQLConnector {
  constructor({ host, port, database, user, password, schema = "public", ssl = false }) {
    this.host = host;
    this.port = port || 5432;
    this.database = database;
    this.user = user;
    this.password = password;
    this.schema = schema || "public";
    this.ssl = ssl;
    this._client = null;
  }

  _getClientConfig() {
    const cfg = {
      host: this.host,
      port: Number(this.port),
      database: this.database,
      user: this.user,
      password: this.password,
      connectionTimeoutMillis: 10000,
    };
    if (this.ssl) cfg.ssl = { rejectUnauthorized: false };
    return cfg;
  }

  async connect() {
    const client = new Client(this._getClientConfig());
    await client.connect();
    this._client = client;
    return client;
  }

  async close() {
    if (this._client) {
      try {
        await this._client.end();
      } catch {
        // ignore
      }
      this._client = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    const client = new Client(this._getClientConfig());
    try {
      await client.connect();
      const res = await client.query("SELECT version()");
      const version = res.rows[0]?.version || null;
      return {
        success: true,
        message: "Connection successful",
        latency_ms: Date.now() - start,
        server_version: version ? String(version).split(",")[0].trim() : null,
      };
    } catch (err) {
      return {
        success: false,
        message: friendlyError(err.message),
        latency_ms: null,
        server_version: null,
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  async _getColumns(client, tableName) {
    const res = await client.query(
      `SELECT
         c.column_name,
         c.data_type,
         c.is_nullable,
         c.column_default,
         c.character_maximum_length,
         CASE WHEN pk.column_name IS NOT NULL THEN TRUE ELSE FALSE END AS is_pk
       FROM information_schema.columns c
       LEFT JOIN (
         SELECT ku.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage ku
           ON tc.constraint_name = ku.constraint_name
          AND tc.table_schema = ku.table_schema
         WHERE tc.constraint_type = 'PRIMARY KEY'
           AND tc.table_schema = $1
           AND tc.table_name = $2
       ) pk ON pk.column_name = c.column_name
       WHERE c.table_schema = $1
         AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [this.schema, tableName]
    );

    const columns = [];
    for (const row of res.rows) {
      const colInfo = {
        name: row.column_name,
        data_type: row.data_type,
        nullable: row.is_nullable === "YES",
        is_primary_key: Boolean(row.is_pk),
        is_foreign_key: false,
        default_value: row.column_default !== null ? String(row.column_default) : null,
        max_length: row.character_maximum_length ?? null,
        sample_values: null,
      };
      const dt = String(row.data_type || "").toLowerCase();
      if (
        ["character varying", "varchar", "text", "character", "char"].includes(dt) &&
        (!row.character_maximum_length || row.character_maximum_length <= 255)
      ) {
        try {
          const sRes = await client.query(
            `SELECT DISTINCT ${quoteIdent(row.column_name)} AS val
             FROM ${quoteIdent(this.schema)}.${quoteIdent(tableName)}
             WHERE ${quoteIdent(row.column_name)} IS NOT NULL
             LIMIT 8`
          );
          const samples = sRes.rows.map((r) => String(r.val)).filter(Boolean);
          if (samples.length) colInfo.sample_values = samples;
        } catch {
          // ignore sampling errors
        }
      }
      columns.push(colInfo);
    }
    return columns;
  }

  async _getTables(client, tableType) {
    const res = await client.query(
      `SELECT table_name, table_type
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = $2
       ORDER BY table_name`,
      [this.schema, tableType]
    );
    const tables = [];
    for (const row of res.rows) {
      const columns = await this._getColumns(client, row.table_name);
      tables.push({
        name: row.table_name,
        schema_name: this.schema,
        type: tableType === "BASE TABLE" ? "table" : "view",
        row_count: null,
        columns,
        foreign_keys: [],
      });
    }
    return tables;
  }

  async getSchema() {
    const client = await this.connect();
    try {
      const tables = await this._getTables(client, "BASE TABLE");
      const views = await this._getTables(client, "VIEW");
      return {
        database_id: 0,
        schema_name: this.schema,
        tables,
        views,
        foreign_keys: [],
        last_synced_at: null,
      };
    } finally {
      await this.close();
    }
  }

  async syncSchema(databaseId) {
    const start = Date.now();
    const errors = [];
    let tablesSynced = 0;
    let columnsSynced = 0;
    try {
      const schema = await this.getSchema();
      tablesSynced = schema.tables.length + schema.views.length;
      for (const t of schema.tables) columnsSynced += t.columns.length;
      for (const v of schema.views) columnsSynced += v.columns.length;
    } catch (err) {
      errors.push(friendlyError(err.message));
    }
    return {
      database_id: databaseId,
      status: errors.length === 0 ? "completed" : "failed",
      tables_synced: tablesSynced,
      columns_synced: columnsSynced,
      duration_ms: Date.now() - start,
      errors,
      synced_at: new Date().toISOString(),
    };
  }

  async getTablesList() {
    const client = await this.connect();
    try {
      const res = await client.query(
        `SELECT table_name, table_type,
                (SELECT COUNT(*) FROM information_schema.columns
                 WHERE table_schema = $1 AND table_name = t.table_name) AS column_count
         FROM information_schema.tables t
         WHERE t.table_schema = $1
         ORDER BY t.table_name`,
        [this.schema]
      );
      return res.rows.map((r) => ({
        name: r.table_name,
        type: r.table_type === "BASE TABLE" ? "table" : "view",
        column_count: Number(r.column_count),
      }));
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    const client = await this.connect();
    try {
      const columns = await this._getColumns(client, tableName);
      return {
        name: tableName,
        schema_name: this.schema,
        type: "table",
        columns,
        foreign_keys: [],
      };
    } finally {
      await this.close();
    }
  }

  async executeQuery(sqlText) {
    const client = await this.connect();
    try {
      const res = await client.query({ text: sqlText, rowMode: "array" });
      if (res.fields && res.fields.length) {
        return {
          columns: res.fields.map((f) => f.name),
          rows: res.rows,
        };
      }
      return { affected_rows: res.rowCount || 0 };
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { PostgreSQLConnector };
