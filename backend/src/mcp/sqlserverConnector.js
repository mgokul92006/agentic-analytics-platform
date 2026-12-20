const sql = require("mssql");
const { friendlyError } = require("../utils/errorMessages");

function quoteIdent(ident) {
  return `[${String(ident).replace(/\]/g, "]]")}]`;
}

class SQLServerConnector {
  constructor({ host, port, database, user, password, schema = "dbo", ssl = false }) {
    this.host = host;
    this.port = port || 1433;
    this.database = database;
    this.user = user;
    this.password = password;
    this.schema = schema || "dbo";
    this.ssl = ssl;
    this._pool = null;
  }

  _getConfig() {
    return {
      server: this.host,
      port: Number(this.port),
      database: this.database,
      user: this.user,
      password: this.password,
      connectionTimeout: 10000,
      requestTimeout: 30000,
      options: {
        encrypt: Boolean(this.ssl),
        trustServerCertificate: true,
      },
    };
  }

  async connect() {
    this._pool = await new sql.ConnectionPool(this._getConfig()).connect();
    return this._pool;
  }

  async close() {
    if (this._pool) {
      await this._pool.close().catch(() => {});
      this._pool = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    let pool = null;
    try {
      pool = await new sql.ConnectionPool(this._getConfig()).connect();
      const res = await pool.request().query("SELECT @@VERSION AS version");
      const version = res.recordset[0]?.version || null;
      return {
        success: true,
        message: "Connection successful",
        latency_ms: Date.now() - start,
        server_version: version ? String(version).split("\n")[0].trim() : null,
      };
    } catch (err) {
      return {
        success: false,
        message: friendlyError(err.message),
        latency_ms: null,
        server_version: null,
      };
    } finally {
      if (pool) await pool.close().catch(() => {});
    }
  }

  async _getColumns(pool, tableName) {
    const res = await pool
      .request()
      .input("schema", sql.VarChar, this.schema)
      .input("tableName", sql.VarChar, tableName)
      .query(`
        SELECT
          c.COLUMN_NAME,
          c.DATA_TYPE,
          c.IS_NULLABLE,
          c.COLUMN_DEFAULT,
          c.CHARACTER_MAXIMUM_LENGTH,
          CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS is_pk
        FROM INFORMATION_SCHEMA.COLUMNS c
        LEFT JOIN (
          SELECT ku.COLUMN_NAME
          FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
          JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
            ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME
           AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
          WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
            AND tc.TABLE_SCHEMA = @schema
            AND tc.TABLE_NAME = @tableName
        ) pk ON pk.COLUMN_NAME = c.COLUMN_NAME
        WHERE c.TABLE_SCHEMA = @schema AND c.TABLE_NAME = @tableName
        ORDER BY c.ORDINAL_POSITION
      `);

    const columns = [];
    for (const row of res.recordset) {
      const colInfo = {
        name: row.COLUMN_NAME,
        data_type: row.DATA_TYPE,
        nullable: row.IS_NULLABLE === "YES",
        is_primary_key: Boolean(row.is_pk),
        is_foreign_key: false,
        default_value: row.COLUMN_DEFAULT !== null ? String(row.COLUMN_DEFAULT) : null,
        max_length: row.CHARACTER_MAXIMUM_LENGTH ?? null,
        sample_values: null,
      };
      if (
        ["varchar", "nvarchar", "char", "nchar", "text", "ntext"].includes(String(row.DATA_TYPE).toLowerCase()) &&
        (!row.CHARACTER_MAXIMUM_LENGTH || row.CHARACTER_MAXIMUM_LENGTH <= 255)
      ) {
        try {
          const sRes = await pool
            .request()
            .query(`SELECT DISTINCT TOP 8 ${quoteIdent(row.COLUMN_NAME)} AS val FROM ${quoteIdent(this.schema)}.${quoteIdent(tableName)} WHERE ${quoteIdent(row.COLUMN_NAME)} IS NOT NULL`);
          const samples = sRes.recordset.map((r) => String(r.val)).filter(Boolean);
          if (samples.length) colInfo.sample_values = samples;
        } catch {
          // ignore
        }
      }
      columns.push(colInfo);
    }
    return columns;
  }

  async _getTables(pool, tableType) {
    const res = await pool
      .request()
      .input("schema", sql.VarChar, this.schema)
      .input("tableType", sql.VarChar, tableType)
      .query(`
        SELECT TABLE_NAME, TABLE_TYPE
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @schema AND TABLE_TYPE = @tableType
        ORDER BY TABLE_NAME
      `);
    const tables = [];
    for (const r of res.recordset) {
      const columns = await this._getColumns(pool, r.TABLE_NAME);
      tables.push({
        name: r.TABLE_NAME,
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
    const pool = await this.connect();
    try {
      const tables = await this._getTables(pool, "BASE TABLE");
      const views = await this._getTables(pool, "VIEW");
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
    const pool = await this.connect();
    try {
      const res = await pool
        .request()
        .input("schema", sql.VarChar, this.schema)
        .query(`
          SELECT t.TABLE_NAME, t.TABLE_TYPE,
                 (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
                  WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = t.TABLE_NAME) AS column_count
          FROM INFORMATION_SCHEMA.TABLES t
          WHERE t.TABLE_SCHEMA = @schema
          ORDER BY t.TABLE_NAME
        `);
      return res.recordset.map((r) => ({
        name: r.TABLE_NAME,
        type: r.TABLE_TYPE === "BASE TABLE" ? "table" : "view",
        column_count: Number(r.column_count),
      }));
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    const pool = await this.connect();
    try {
      const columns = await this._getColumns(pool, tableName);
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
    const pool = await this.connect();
    try {
      const res = await pool.request().query(sqlText);
      if (res.recordset && res.recordset.columns) {
        const columns = Object.keys(res.recordset.columns);
        const rows = res.recordset.map((row) => columns.map((c) => row[c]));
        return { columns, rows };
      }
      return { affected_rows: res.rowsAffected?.[0] || 0 };
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { SQLServerConnector };
