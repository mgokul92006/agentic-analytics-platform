class ConnectionManager {
  constructor() {
    this._connections = new Map();
  }

  connect(dashboardId, ws) {
    const key = Number(dashboardId);
    if (!this._connections.has(key)) {
      this._connections.set(key, new Set());
    }
    this._connections.get(key).add(ws);
  }

  disconnect(dashboardId, ws) {
    const key = Number(dashboardId);
    const set = this._connections.get(key);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      this._connections.delete(key);
    }
  }

  broadcast(dashboardId, message) {
    const key = Number(dashboardId);
    const set = this._connections.get(key);
    if (!set || set.size === 0) return;

    const payload = JSON.stringify(message);
    for (const ws of [...set]) {
      if (ws.readyState === 1) {
        try {
          ws.send(payload);
        } catch {
          set.delete(ws);
        }
      } else {
        set.delete(ws);
      }
    }
    if (set.size === 0) {
      this._connections.delete(key);
    }
  }

  hasConnections(dashboardId) {
    const set = this._connections.get(Number(dashboardId));
    return Boolean(set && set.size > 0);
  }

  getConnectionCount(dashboardId) {
    const set = this._connections.get(Number(dashboardId));
    return set ? set.size : 0;
  }
}

module.exports = { manager: new ConnectionManager() };
