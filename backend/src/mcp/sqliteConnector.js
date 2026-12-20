const { DatabaseSync } = require("node:sqlite");
const { friendlyError } = require("../utils/errorMessages");

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

class SQLiteConnector {
  constructor({ database }) {
    this.database = database;
    this._db = null;
  }

  async connect() {
    this._db = new DatabaseSync(this.database);
    return this._db;
  }

  async close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // ignore
      }
      this._db = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      const db = await this.connect();
      const row = db.prepare("SELECT sqlite_version() AS version").get();
      return {
        success: true,
        message: "Connection successful",
        latency_ms: Date.now() - start,
        server_version: `SQLite ${row?.version || ""}`,
      };
    } catch (err) {
      return {
        success: false,
        message: friendlyError(err.message),
        latency_ms: null,
        server_version: null,
      };
    } finally {
      await this.close();
    }
  }

  async _getTableColumns(db, tableName) {
    const cols = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all();
    const fkRows = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(tableName)})`).all();
    const fkCols = new Set(fkRows.map((f) => f.from));

    const result = [];
    for (const c of cols) {
      const colInfo = {
        name: c.name,
        data_type: c.type || "TEXT",
        nullable: c.notnull === 0,
        is_primary_key: c.pk > 0,
        is_foreign_key: fkCols.has(c.name),
        default_value: c.dflt_value !== null ? String(c.dflt_value) : null,
        max_length: null,
        sample_values: null,
      };
      const dt = String(c.type || "").toUpperCase();
      if (dt.includes("TEXT") || dt.includes("CHAR") || dt.includes("VARCHAR") || dt === "") {
        try {
          const sRows = db
            .prepare(`SELECT DISTINCT ${quoteIdent(c.name)} AS val FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(c.name)} IS NOT NULL LIMIT 8`)
            .all();
          const samples = sRows.map((r) => String(r.val)).filter(Boolean);
          if (samples.length) colInfo.sample_values = samples;
        } catch {
          // ignore
        }
      }
      result.push(colInfo);
    }
    return { columns: result, fks: fkRows };
  }

  async getSchema() {
    const db = await this.connect();
    try {
      const tableRows = db
        .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();

      const tables = [];
      const views = [];
      const allFks = [];

      for (const row of tableRows) {
        const { columns, fks } = await this._getTableColumns(db, row.name);
        let rowCount = null;
        if (row.type === "table") {
          try {
            const cnt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(row.name)}`).get();
            rowCount = Number(cnt?.cnt || 0);
          } catch {
            // ignore
          }
        }
        const tableFks = fks.map((f) => ({
          table_name: row.name,
          column_name: f.from,
          referenced_table: f.table,
          referenced_column: f.to,
        }));
        allFks.push(...tableFks);

        const item = {
          name: row.name,
          schema_name: "main",
          type: row.type,
          row_count: rowCount,
          columns,
          foreign_keys: tableFks,
        };
        if (row.type === "table") tables.push(item);
        else views.push(item);
      }

      return {
        database_id: 0,
        schema_name: "main",
        tables,
        views,
        foreign_keys: allFks,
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
    const db = await this.connect();
    try {
      const rows = db
        .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      return rows.map((r) => {
        const cols = db.prepare(`PRAGMA table_info(${quoteIdent(r.name)})`).all();
        return { name: r.name, type: r.type, column_count: cols.length };
      });
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    const db = await this.connect();
    try {
      const { columns } = await this._getTableColumns(db, tableName);
      return { name: tableName, schema_name: "main", type: "table", columns, foreign_keys: [] };
    } finally {
      await this.close();
    }
  }

  async executeQuery(sqlText) {
    const db = await this.connect();
    try {
      const stmt = db.prepare(sqlText);
      const rowsObj = stmt.all();
      const cols = stmt.columns ? stmt.columns().map((c) => c.name) : [];
      const columns = cols.length ? cols : rowsObj[0] ? Object.keys(rowsObj[0]) : [];
      const rows = rowsObj.map((r) => columns.map((c) => r[c]));
      return { columns, rows };
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { SQLiteConnector };
