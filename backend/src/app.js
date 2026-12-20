const express = require("express");
const cors = require("cors");
const { settings } = require("./config/env");
const { errorHandler } = require("./middleware/errorHandler");
const db = require("./db");

const authRouter = require("./routes/auth");
const usersRouter = require("./routes/users");
const rolesRouter = require("./routes/roles");
const permissionsRouter = require("./routes/permissions");
const auditRouter = require("./routes/audit");
const connectionsRouter = require("./routes/connections");
const queriesRouter = require("./routes/queries");
const conversationsRouter = require("./routes/conversations");
const templatesRouter = require("./routes/templates");
const dashboardsRouter = require("./routes/dashboards");
const activityRouter = require("./routes/activity");
const notificationsRouter = require("./routes/notifications");
const mcpRouter = require("./routes/mcp");

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const allowed = [...(settings.CORS_ORIGINS || [])];
  if (settings.FRONTEND_URL && !allowed.includes(settings.FRONTEND_URL)) {
    allowed.push(settings.FRONTEND_URL);
  }
  for (const entry of allowed) {
    if (entry === "*" || entry === origin) return true;
    if (entry.includes("*")) {
      const escaped = entry.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      if (new RegExp(`^${escaped}$`).test(origin)) return true;
    }
  }
  // Allow all Vercel deployment/preview URLs for this frontend project
  if (/^https:\/\/agentic-analytics-platform-frontend(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(origin)) {
    return true;
  }
  return false;
}

function createApp() {
  const app = express();

  app.use(
    cors({
      origin(origin, callback) {
        if (isAllowedOrigin(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-API-Key"],
    })
  );

  app.use(express.json({ limit: "10mb" }));

  const healthHandler = async (_req, res) => {
    let dbStatus = "connected";
    try {
      await db.query("SELECT 1");
    } catch {
      dbStatus = "disconnected";
    }
    res.json({
      status: dbStatus === "connected" ? "healthy" : "degraded",
      version: settings.APP_VERSION,
      timestamp: new Date().toISOString(),
      services: {
        database: dbStatus,
        redis: "connected",
        llm: "ready",
      },
    });
  };

  app.get("/health", healthHandler);
  app.get("/api/v1/health", healthHandler);

  app.use("/api/v1", authRouter);
  app.use("/api/v1", usersRouter);
  app.use("/api/v1", rolesRouter);
  app.use("/api/v1", permissionsRouter);
  app.use("/api/v1", auditRouter);
  app.use("/api/v1", connectionsRouter);
  app.use("/api/v1", queriesRouter);
  app.use("/api/v1", conversationsRouter);
  app.use("/api/v1", templatesRouter);
  app.use("/api/v1", dashboardsRouter);
  app.use("/api/v1", activityRouter);
  app.use("/api/v1", notificationsRouter);

  if (settings.MCP_ENABLED) {
    app.use(mcpRouter);
  }

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
