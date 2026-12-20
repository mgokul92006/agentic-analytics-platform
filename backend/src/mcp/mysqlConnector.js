const mysql = require("mysql2/promise");
const { friendlyError } = require("../utils/errorMessages");

function quoteIdent(ident) {
  return `\`${String(ident).replace(/`/g, "``")}\``;
}

class MySQLConnector {
  constructor({ host, port, database, user, password, schema = null, ssl = false }) {
    this.host = host;
    this.port = port || 3306;
    this.database = database;
    this.user = user;
    this.password = password;
    this.schema = schema || database;
    this.ssl = ssl;
    this._conn = null;
  }

  _getConnConfig() {
    const cfg = {
      host: this.host,
      port: Number(this.port),
      database: this.database,
      user: this.user,
      password: this.password,
      connectTimeout: 10000,
    };
    if (this.ssl) cfg.ssl = { rejectUnauthorized: false };
    return cfg;
  }

  async connect() {
    this._conn = await mysql.createConnection(this._getConnConfig());
    return this._conn;
  }

  async close() {
    if (this._conn) {
      try {
        await this._conn.end();
      } catch {
        // ignore
      }
      this._conn = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    let conn = null;
    try {
      conn = await mysql.createConnection(this._getConnConfig());
      const [rows] = await conn.query("SELECT VERSION() AS version");
      const version = rows[0]?.version || null;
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
      if (conn) await conn.end().catch(() => {});
    }
  }

  async _getColumns(conn, tableName) {
    const [pkRows] = await conn.query(
      `SELECT column_name
       FROM information_schema.key_column_usage ku
       JOIN information_schema.table_constraints tc
         ON tc.constraint_name = ku.constraint_name
        AND tc.table_schema = ku.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = ?
         AND tc.table_name = ?`,
      [this.schema, tableName]
    );
    const pkCols = new Set(pkRows.map((r) => r.column_name || r.COLUMN_NAME));

    const [rows] = await conn.query(
      `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ?
       ORDER BY ordinal_position`,
      [this.schema, tableName]
    );

    const columns = [];
    for (const row of rows) {
      const cName = row.column_name || row.COLUMN_NAME;
      const dType = row.data_type || row.DATA_TYPE;
      const maxLen = row.character_maximum_length ?? row.CHARACTER_MAXIMUM_LENGTH ?? null;
      const colInfo = {
        name: cName,
        data_type: dType,
        nullable: (row.is_nullable || row.IS_NULLABLE) === "YES",
        is_primary_key: pkCols.has(cName),
        is_foreign_key: false,
        default_value: (row.column_default ?? row.COLUMN_DEFAULT) !== null ? String(row.column_default ?? row.COLUMN_DEFAULT) : null,
        max_length: maxLen,
        sample_values: null,
      };
      if (["varchar", "char", "text", "enum"].includes(String(dType).toLowerCase()) && (!maxLen || maxLen <= 255)) {
        try {
          const [sRows] = await conn.query(
            `SELECT DISTINCT ${quoteIdent(cName)} AS val FROM ${quoteIdent(this.schema)}.${quoteIdent(tableName)} WHERE ${quoteIdent(cName)} IS NOT NULL LIMIT 8`
          );
          const samples = sRows.map((r) => String(r.val)).filter(Boolean);
          if (samples.length) colInfo.sample_values = samples;
        } catch {
          // ignore
        }
      }
      columns.push(colInfo);
    }
    return columns;
  }

  async _getTables(conn, tableType) {
    const [rows] = await conn.query(
      `SELECT table_name, table_type
       FROM information_schema.tables
       WHERE table_schema = ? AND table_type = ?
       ORDER BY table_name`,
      [this.schema, tableType]
    );
    const tables = [];
    for (const r of rows) {
      const tName = r.table_name || r.TABLE_NAME;
      const columns = await this._getColumns(conn, tName);
      tables.push({
        name: tName,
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
    const conn = await this.connect();
    try {
      const tables = await this._getTables(conn, "BASE TABLE");
      const views = await this._getTables(conn, "VIEW");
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
    const conn = await this.connect();
    try {
      const [rows] = await conn.query(
        `SELECT table_name, table_type,
                (SELECT COUNT(*) FROM information_schema.columns
                 WHERE table_schema = ? AND table_name = t.table_name) AS column_count
         FROM information_schema.tables t
         WHERE t.table_schema = ?
         ORDER BY t.table_name`,
        [this.schema, this.schema]
      );
      return rows.map((r) => ({
        name: r.table_name || r.TABLE_NAME,
        type: (r.table_type || r.TABLE_TYPE) === "BASE TABLE" ? "table" : "view",
        column_count: Number(r.column_count),
      }));
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    const conn = await this.connect();
    try {
      const columns = await this._getColumns(conn, tableName);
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
    const conn = await this.connect();
    try {
      const [rows, fields] = await conn.query({ sql: sqlText, rowsAsArray: true });
      if (fields && fields.length) {
        return {
          columns: fields.map((f) => f.name),
          rows,
        };
      }
      return { affected_rows: rows?.affectedRows || 0 };
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { MySQLConnector };
