const http = require("http");
const { URL } = require("url");
const { WebSocketServer } = require("ws");
const { settings } = require("./config/env");
const db = require("./db");
const { initSchema } = require("./db/schema");
const { createApp } = require("./app");
const { getUserFromBearerToken, userHasPermissionById } = require("./middleware/auth");
const { manager } = require("./services/wsManager");
const { pollManager } = require("./services/widgetPoller");
const { seed } = require("../seed");

pollManager.setBroadcastCb((dashboardId, msg) => manager.broadcast(dashboardId, msg));

async function getDashboardWidgetsForUser(dashboardId, user) {
  const includeAll = await userHasPermissionById(user.id, "access.manage");
  let dash;
  if (user.company_id !== null && user.company_id !== undefined) {
    dash = await db.queryOne(
      "SELECT * FROM dashboards WHERE id = $1 AND (company_id = $2 OR (company_id IS NULL AND user_id = $3))",
      [dashboardId, user.company_id, user.id]
    );
  } else if (!includeAll) {
    dash = await db.queryOne("SELECT * FROM dashboards WHERE id = $1 AND user_id = $2", [
      dashboardId,
      user.id,
    ]);
  } else {
    dash = await db.queryOne("SELECT * FROM dashboards WHERE id = $1", [dashboardId]);
  }
  if (!dash) return null;

  const wRes = await db.query(
    "SELECT * FROM dashboard_widgets WHERE dashboard_id = $1 ORDER BY position_y ASC, position_x ASC",
    [dashboardId]
  );
  return wRes.rows;
}

async function resolveWidgetPollTarget(widget) {
  const cfg = db.parseJsonField(widget.config, {}) || {};
  let databaseId = cfg.database_id || null;
  let sql = cfg.sql || null;
  let interval = parseInt(cfg.refresh_interval || 0, 10) || 0;

  if ((!sql || !databaseId) && widget.query_id) {
    const q = await db.queryOne("SELECT generated_sql, database_id FROM queries WHERE id = $1", [
      widget.query_id,
    ]);
    if (q) {
      sql = sql || q.generated_sql;
      databaseId = databaseId || q.database_id;
    }
  }

  if (!interval && sql && databaseId) interval = 15;
  return { databaseId, sql, interval };
}

async function restartPoller(dashboardId, widget) {
  pollManager.stop(dashboardId, widget.id);
  const { databaseId, sql, interval } = await resolveWidgetPollTarget(widget);
  if (interval > 0 && widget.query_id && sql && databaseId) {
    pollManager.start({ dashboardId, widgetId: widget.id, interval, databaseId, sql });
    return true;
  }
  return false;
}

function attachWebSockets(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", async (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
      const match = reqUrl.pathname.match(/^\/ws\/dashboards\/(\d+)$/);
      if (!match) {
        socket.destroy();
        return;
      }

      const dashboardId = parseInt(match[1], 10);
      const token = reqUrl.searchParams.get("token");

      wss.handleUpgrade(request, socket, head, async (ws) => {
        const user = await getUserFromBearerToken(token);
        if (!user || !db.toBool(user.is_active, true)) {
          ws.close(4001, "Unauthorized");
          return;
        }

        const widgets = await getDashboardWidgetsForUser(dashboardId, user);
        if (widgets === null) {
          ws.close(4003, "Dashboard not found");
          return;
        }

        manager.connect(dashboardId, ws);

        const active = [];
        for (const w of widgets) {
          const { databaseId, sql, interval } = await resolveWidgetPollTarget(w);
          if (interval > 0 && w.query_id && sql && databaseId) {
            pollManager.start({ dashboardId, widgetId: w.id, interval, databaseId, sql });
            active.push(w.id);
          }
        }

        ws.send(JSON.stringify({ type: "connected", dashboard_id: dashboardId, active_pollers: active }));

        ws.on("message", async (raw) => {
          let msg;
          try {
            msg = JSON.parse(raw.toString());
          } catch {
            ws.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
            return;
          }

          if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
          } else if (msg.type === "refresh_all") {
            for (const w of widgets) {
              await restartPoller(dashboardId, w);
            }
            ws.send(JSON.stringify({ type: "refresh_all", status: "started" }));
          } else if (msg.type === "refresh_widget" && msg.widget_id) {
            const w = widgets.find((x) => Number(x.id) === Number(msg.widget_id));
            if (w) {
              const started = await restartPoller(dashboardId, w);
              ws.send(
                JSON.stringify({
                  type: "refresh_widget",
                  widget_id: msg.widget_id,
                  status: started ? "started" : "skipped",
                })
              );
            }
          }
        });

        ws.on("close", () => {
          manager.disconnect(dashboardId, ws);
          if (!manager.hasConnections(dashboardId)) {
            pollManager.stopAll(dashboardId);
          }
        });
      });
    } catch {
      socket.destroy();
    }
  });

  return wss;
}

async function startServer() {
  await db.waitForDb();
  await initSchema();
  await seed({ skipExit: true });

  const app = createApp();
  const server = http.createServer(app);
  attachWebSockets(server);

  server.listen(settings.PORT, settings.HOST, () => {
    console.log(`[server] ${settings.APP_NAME} (Express.js) listening on http://${settings.HOST}:${settings.PORT}`);
  });
  return server;
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error("[server] Fatal startup error:", err);
    process.exit(1);
  });
}

module.exports = { startServer, attachWebSockets };
