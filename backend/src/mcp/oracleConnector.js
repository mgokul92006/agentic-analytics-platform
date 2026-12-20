const oracledb = require("oracledb");
const { friendlyError } = require("../utils/errorMessages");

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

class OracleConnector {
  constructor({ host, port, database, user, password, schema = null, ssl = false }) {
    this.host = host;
    this.port = port || 1521;
    this.database = database;
    this.user = user;
    this.password = password;
    this.schema = (schema || user || "").toUpperCase();
    this.ssl = ssl;
    this._conn = null;
  }

  async _rawConnect() {
    const attempts = [
      `${this.host}:${this.port}/${this.database}`,
      `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${this.host})(PORT=${this.port}))(CONNECT_DATA=(SID=${this.database})))`,
    ];
    let lastErr = null;
    for (const connectString of attempts) {
      try {
        return await oracledb.getConnection({
          user: this.user,
          password: this.password,
          connectString,
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  async connect() {
    if (!this._conn) {
      this._conn = await this._rawConnect();
    }
    return this._conn;
  }

  async close() {
    if (this._conn) {
      await this._conn.close().catch(() => {});
      this._conn = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    let conn = null;
    try {
      conn = await this._rawConnect();
      let version = "Oracle Database";
      try {
        const res = await conn.execute("SELECT banner FROM v$version WHERE ROWNUM = 1");
        if (res.rows?.[0]?.[0]) version = String(res.rows[0][0]);
      } catch {
        // ignore
      }
      return {
        success: true,
        message: "Connection successful",
        latency_ms: Date.now() - start,
        server_version: version.split("\n")[0].trim(),
      };
    } catch (err) {
      return {
        success: false,
        message: friendlyError(err.message),
        latency_ms: null,
        server_version: null,
      };
    } finally {
      if (conn) await conn.close().catch(() => {});
    }
  }

  async _getForeignKeys(conn) {
    const owner = this.schema && this.schema !== "PUBLIC" ? this.schema : String(this.user).toUpperCase();
    try {
      const res = await conn.execute(
        `SELECT a.table_name, a_col.column_name, c_pk.table_name AS ref_table, r_col.column_name AS ref_col
         FROM all_constraints a
         JOIN all_cons_columns a_col ON a.constraint_name = a_col.constraint_name AND a.owner = a_col.owner
         JOIN all_constraints c_pk ON a.r_constraint_name = c_pk.constraint_name AND a.r_owner = c_pk.owner
         JOIN all_cons_columns r_col ON c_pk.constraint_name = r_col.constraint_name AND c_pk.owner = r_col.owner AND a_col.position = r_col.position
         WHERE a.constraint_type = 'R'
           AND a.owner = :owner
           AND a.table_name NOT LIKE '%$%'
           AND a.table_name NOT LIKE 'AQ$%'
           AND a.table_name NOT LIKE 'MVIEW$%'
         ORDER BY a.table_name, a_col.position`,
        { owner }
      );
      return (res.rows || []).map((r) => ({
        table_name: r[0],
        column_name: r[1],
        referenced_table: r[2],
        referenced_column: r[3],
      }));
    } catch {
      return [];
    }
  }

  async _getColumns(conn, tableName, owner, fkColsSet) {
    const pkRes = await conn.execute(
      `SELECT cols.column_name
       FROM all_constraints cons
       JOIN all_cons_columns cols ON cons.constraint_name = cols.constraint_name AND cons.owner = cols.owner
       WHERE cons.constraint_type = 'P' AND cons.owner = :owner AND cons.table_name = :tname`,
      { owner, tname: tableName }
    );
    const pkSet = new Set((pkRes.rows || []).map((r) => r[0]));

    const res = await conn.execute(
      `SELECT column_name, data_type, nullable, data_default, data_length
       FROM all_tab_columns
       WHERE owner = :owner AND table_name = :tname
       ORDER BY column_id`,
      { owner, tname: tableName }
    );

    const cols = [];
    for (const r of res.rows || []) {
      const cName = r[0];
      const dType = r[1];
      const maxLen = r[4] ?? null;
      const colInfo = {
        name: cName,
        data_type: dType,
        nullable: r[2] === "Y",
        is_primary_key: pkSet.has(cName),
        is_foreign_key: fkColsSet.has(cName),
        default_value: r[3] !== null && r[3] !== undefined ? String(r[3]).trim() : null,
        max_length: maxLen,
        sample_values: null,
      };
      if (["VARCHAR2", "CHAR", "NVARCHAR2", "NCHAR"].includes(String(dType).toUpperCase()) && (!maxLen || maxLen <= 255)) {
        try {
          const sRes = await conn.execute(
            `SELECT DISTINCT ${quoteIdent(cName)} FROM ${quoteIdent(owner)}.${quoteIdent(tableName)} WHERE ${quoteIdent(cName)} IS NOT NULL FETCH FIRST 8 ROWS ONLY`
          );
          const samples = (sRes.rows || []).map((sr) => String(sr[0])).filter(Boolean);
          if (samples.length) colInfo.sample_values = samples;
        } catch {
          // ignore
        }
      }
      cols.push(colInfo);
    }
    return cols;
  }

  async getSchema() {
    const conn = await this.connect();
    const owner = this.schema && this.schema !== "PUBLIC" ? this.schema : String(this.user).toUpperCase();
    try {
      const fks = await this._getForeignKeys(conn);
      const fkByTable = {};
      for (const fk of fks) {
        const key = String(fk.table_name).toUpperCase();
        fkByTable[key] = fkByTable[key] || [];
        fkByTable[key].push(fk);
      }

      const tRes = await conn.execute(
        `SELECT table_name, num_rows FROM all_tables WHERE owner = :owner AND table_name NOT LIKE '%$%' ORDER BY table_name`,
        { owner }
      );
      const tables = [];
      for (const r of tRes.rows || []) {
        const tName = r[0];
        const tFks = fkByTable[String(tName).toUpperCase()] || [];
        const fkColsSet = new Set(tFks.map((f) => f.column_name));
        const columns = await this._getColumns(conn, tName, owner, fkColsSet);
        tables.push({
          name: tName,
          schema_name: owner,
          type: "table",
          row_count: r[1] ?? null,
          columns,
          foreign_keys: tFks,
        });
      }

      const vRes = await conn.execute(
        `SELECT view_name FROM all_views WHERE owner = :owner ORDER BY view_name`,
        { owner }
      );
      const views = [];
      for (const r of vRes.rows || []) {
        const vName = r[0];
        const columns = await this._getColumns(conn, vName, owner, new Set());
        views.push({
          name: vName,
          schema_name: owner,
          type: "view",
          row_count: null,
          columns,
          foreign_keys: [],
        });
      }

      return {
        database_id: 0,
        schema_name: owner,
        tables,
        views,
        foreign_keys: fks,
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
    const owner = this.schema && this.schema !== "PUBLIC" ? this.schema : String(this.user).toUpperCase();
    try {
      const res = await conn.execute(
        `SELECT table_name,
                (SELECT COUNT(*) FROM all_tab_columns WHERE owner = :owner AND table_name = t.table_name) AS column_count
         FROM all_tables t
         WHERE t.owner = :owner
         ORDER BY t.table_name`,
        { owner }
      );
      return (res.rows || []).map((r) => ({
        name: r[0],
        type: "table",
        column_count: Number(r[1]),
      }));
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    const conn = await this.connect();
    const owner = this.schema && this.schema !== "PUBLIC" ? this.schema : String(this.user).toUpperCase();
    try {
      const columns = await this._getColumns(conn, tableName.toUpperCase(), owner, new Set());
      return {
        name: tableName,
        schema_name: owner,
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
      const cleaned = sqlText.trim().replace(/;+$/, "");
      const res = await conn.execute(cleaned);
      if (res.metaData && res.metaData.length) {
        return {
          columns: res.metaData.map((m) => m.name),
          rows: res.rows || [],
        };
      }
      return { affected_rows: res.rowsAffected || 0 };
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { OracleConnector };
