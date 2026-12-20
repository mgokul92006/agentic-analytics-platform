const { MongoClient } = require("mongodb");
const { friendlyError } = require("../utils/errorMessages");

function toNumber(val) {
  const n = Number(val);
  return Number.isNaN(n) ? null : n;
}

class MongoDBConnector {
  constructor({ host, port, database, user, password, ssl = false }) {
    this.host = host;
    this.port = port || 27017;
    this.database = database;
    this.user = user;
    this.password = password;
    this.ssl = ssl;
    this._client = null;
    this._db = null;
  }

  _getConnectionString() {
    if (this.user && this.password) {
      return `mongodb://${encodeURIComponent(this.user)}:${encodeURIComponent(this.password)}@${this.host}:${this.port}/${this.database}?authSource=admin`;
    }
    return `mongodb://${this.host}:${this.port}/${this.database}`;
  }

  async connect() {
    const client = new MongoClient(this._getConnectionString(), {
      serverSelectionTimeoutMS: 10000,
      tls: Boolean(this.ssl),
    });
    await client.connect();
    this._client = client;
    this._db = client.db(this.database);
    return client;
  }

  async close() {
    if (this._client) {
      await this._client.close().catch(() => {});
      this._client = null;
      this._db = null;
    }
  }

  async testConnection() {
    const start = Date.now();
    const client = new MongoClient(this._getConnectionString(), {
      serverSelectionTimeoutMS: 10000,
      tls: Boolean(this.ssl),
    });
    try {
      await client.connect();
      const info = await client.db(this.database).admin().serverInfo();
      return {
        success: true,
        message: "Connection successful",
        latency_ms: Date.now() - start,
        server_version: info?.version || "",
      };
    } catch (err) {
      return {
        success: false,
        message: friendlyError(err.message),
        latency_ms: null,
        server_version: null,
      };
    } finally {
      await client.close().catch(() => {});
    }
  }

  async _inferColumns(collName) {
    const doc = await this._db.collection(collName).findOne({});
    if (!doc) return [];
    const cols = [];
    for (const [key, value] of Object.entries(doc)) {
      if (key === "_id") {
        cols.push({
          name: "_id",
          data_type: "ObjectId",
          nullable: false,
          is_primary_key: true,
          is_foreign_key: false,
          default_value: null,
          max_length: null,
        });
        continue;
      }
      cols.push({
        name: key,
        data_type: value === null ? "null" : typeof value,
        nullable: true,
        is_primary_key: false,
        is_foreign_key: false,
        default_value: null,
        max_length: typeof value === "string" ? value.length : null,
      });
    }
    return cols;
  }

  async getSchema() {
    await this.connect();
    try {
      const colls = await this._db.listCollections().toArray();
      const names = colls.map((c) => c.name).sort();
      const tables = [];
      for (const name of names) {
        const columns = await this._inferColumns(name);
        tables.push({
          name,
          schema_name: this.database,
          type: "table",
          row_count: null,
          columns,
          foreign_keys: [],
        });
      }
      return {
        database_id: 0,
        schema_name: this.database,
        tables,
        views: [],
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
      tablesSynced = schema.tables.length;
      for (const t of schema.tables) columnsSynced += t.columns.length;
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
    await this.connect();
    try {
      const colls = await this._db.listCollections().toArray();
      const names = colls.map((c) => c.name).sort();
      const result = [];
      for (const name of names) {
        const cols = await this._inferColumns(name);
        result.push({ name, type: "table", column_count: cols.length });
      }
      return result;
    } finally {
      await this.close();
    }
  }

  async getTableDetails(tableName) {
    await this.connect();
    try {
      const columns = await this._inferColumns(tableName);
      return {
        name: tableName,
        schema_name: this.database,
        type: "table",
        columns,
        foreign_keys: [],
      };
    } finally {
      await this.close();
    }
  }

  async executeQuery(sqlText) {
    await this.connect();
    try {
      const sqlLower = sqlText.trim().toLowerCase();
      const countMatch = sqlLower.match(/^select\s+count\s*\(\s*(?:\*|1)\s*\)\s+from\s+(\w+)/);
      if (countMatch) {
        const count = await this._db.collection(countMatch[1]).countDocuments({});
        return { columns: ["count"], rows: [[count]] };
      }

      const selectMatch = sqlLower.match(
        /^select\s+(.+?)\s+from\s+(\w+)(?:\s+where\s+(.+?))?(?:\s+order\s+by\s+(.+?))?(?:\s+limit\s+(\d+))?\s*;?\s*$/
      );
      if (selectMatch) {
        const rawCols = selectMatch[1].trim();
        const coll = selectMatch[2];
        const whereClause = selectMatch[3];
        const orderClause = selectMatch[4];
        const limitClause = selectMatch[5];

        const queryFilter = {};
        if (whereClause) {
          for (const part of whereClause.split(/\s+and\s+/i)) {
            const opMatch = part.match(/(\w+)\s*(>=|<=|!=|=|>|<)\s*(.+)/);
            if (opMatch) {
              const [, field, op, rawVal] = opMatch;
              const val = rawVal.trim().replace(/^['"]|['"]$/g, "");
              const numVal = toNumber(val);
              const parsed = numVal !== null ? numVal : val;
              const opMap = { ">=": "$gte", "<=": "$lte", "!=": "$ne", "=": "$eq", ">": "$gt", "<": "$lt" };
              if (op === "=") {
                queryFilter[field] = parsed;
              } else {
                queryFilter[field] = queryFilter[field] || {};
                queryFilter[field][opMap[op] || "$eq"] = parsed;
              }
            }
          }
        }

        let cursor = this._db.collection(coll).find(queryFilter);
        if (orderClause) {
          const parts = orderClause.trim().split(/\s+/);
          const sortField = parts[0];
          const sortDir = parts[1] && parts[1].toLowerCase() === "desc" ? -1 : 1;
          cursor = cursor.sort({ [sortField]: sortDir });
        }
        cursor = cursor.limit(limitClause ? parseInt(limitClause, 10) : 100);
        const docs = await cursor.toArray();

        let columns = [];
        if (rawCols === "*") {
          const colSet = new Set();
          for (const d of docs) {
            for (const k of Object.keys(d)) colSet.add(k);
          }
          columns = [...colSet];
        } else {
          columns = rawCols.split(",").map((c) => c.trim());
        }

        const rows = docs.map((d) =>
          columns.map((c) => {
            const v = d[c];
            if (v && typeof v === "object" && v.toHexString) return v.toHexString();
            return v ?? null;
          })
        );
        return { columns, rows };
      }

      throw new Error("MongoDB connector supports SELECT ... FROM <collection> queries.");
    } catch (err) {
      throw new Error(friendlyError(err.message));
    } finally {
      await this.close();
    }
  }
}

module.exports = { MongoDBConnector };
