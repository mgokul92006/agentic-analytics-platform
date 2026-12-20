const crypto = require("crypto");
const db = require("../db");
const { getConnector } = require("./connectionService");

function jsonSafeCell(val) {
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val)) return val.toString("hex");
  if (val === undefined) return null;
  try {
    JSON.stringify(val);
    return val;
  } catch {
    return String(val);
  }
}

function serializeRows(rows = []) {
  return rows.map((row) => (Array.isArray(row) ? row.map(jsonSafeCell) : []));
}

function computeHash(results) {
  const raw = JSON.stringify(results);
  return crypto.createHash("sha256").update(raw).digest("hex");
}

async function executeWidgetQuery(databaseId, sql) {
  const conn = await db.queryOne("SELECT * FROM database_connections WHERE id = $1", [databaseId]);
  if (!conn) {
    return { error: `Database connection #${databaseId} no longer exists` };
  }
  try {
    const connector = await getConnector(conn);
    const raw = await connector.executeQuery(sql);
    const columns = raw.columns || [];
    const rows = serializeRows(raw.rows || []);
    return {
      columns,
      rows,
      row_count: rows.length,
    };
  } catch {
    return { error: `Database unreachable: ${conn.name || "connection"} is offline` };
  }
}

class WidgetPollManager {
  constructor() {
    this._timers = new Map();
    this._hashes = new Map();
    this._broadcastCb = null;
  }

  setBroadcastCb(cb) {
    this._broadcastCb = cb;
  }

  _taskKey(dashboardId, widgetId) {
    return `${dashboardId}:${widgetId}`;
  }

  start({ dashboardId, widgetId, interval, databaseId, sql }) {
    const key = this._taskKey(dashboardId, widgetId);
    if (this._timers.has(key)) return;

    const state = { cancelled: false, timer: null };
    this._timers.set(key, state);

    const tick = async () => {
      if (state.cancelled) return;
      const results = await executeWidgetQuery(databaseId, sql);
      if (state.cancelled) return;

      let lastOk = false;
      if (results && results.error) {
        this._hashes.delete(key);
        if (this._broadcastCb) {
          this._broadcastCb(dashboardId, {
            type: "widget_error",
            widget_id: widgetId,
            error: results.error,
          });
        }
      } else if (results) {
        const newHash = computeHash(results);
        if (this._hashes.get(key) !== newHash) {
          this._hashes.set(key, newHash);
          if (this._broadcastCb) {
            this._broadcastCb(dashboardId, {
              type: "widget_update",
              widget_id: widgetId,
              results,
            });
          }
        }
        lastOk = true;
      }

      if (!state.cancelled) {
        const waitMs = (lastOk ? interval : 5) * 1000;
        state.timer = setTimeout(tick, waitMs);
        if (state.timer.unref) state.timer.unref();
      }
    };

    tick();
  }

  stop(dashboardId, widgetId) {
    const key = this._taskKey(dashboardId, widgetId);
    const state = this._timers.get(key);
    if (state) {
      state.cancelled = true;
      if (state.timer) clearTimeout(state.timer);
      this._timers.delete(key);
    }
    this._hashes.delete(key);
  }

  stopAll(dashboardId) {
    const prefix = `${dashboardId}:`;
    for (const key of [...this._timers.keys()]) {
      if (key.startsWith(prefix)) {
        const state = this._timers.get(key);
        if (state) {
          state.cancelled = true;
          if (state.timer) clearTimeout(state.timer);
        }
        this._timers.delete(key);
        this._hashes.delete(key);
      }
    }
  }

  isPolling(dashboardId, widgetId) {
    return this._timers.has(this._taskKey(dashboardId, widgetId));
  }
}

module.exports = {
  pollManager: new WidgetPollManager(),
  serializeRows,
};
