const express = require("express");
const db = require("../db");
const { settings } = require("../config/env");
const { asyncHandler } = require("../middleware/errorHandler");
const connectionService = require("../services/connectionService");
const queryService = require("../services/queryService");
const {
  inspectSqlSafety,
  inspectPromptInjection,
  triggerSecurityIncident,
} = require("../services/securityGuardService");

const router = express.Router();

function mcpAuthMiddleware(req, res, next) {
  if (!settings.MCP_API_KEY) return next();
  const apiKey = req.headers["x-api-key"] || req.query.api_key || "";
  if (apiKey !== settings.MCP_API_KEY) {
    return res.status(401).type("text/plain").send("Unauthorized");
  }
  return next();
}

const TOOLS_DEFINITION = [
  { name: "list_databases", description: "List all active database connections available for querying." },
  { name: "get_schema", description: "Get the full schema for a database: tables, columns, data types, and relationships." },
  { name: "get_tables", description: "List all tables in a database with estimated row counts." },
  { name: "get_table_details", description: "Get column details for a specific table." },
  { name: "execute_sql", description: "Execute a raw SQL query against a database and return the results." },
  { name: "query_data", description: "Ask a natural language question about data in a database." },
  { name: "check_health", description: "Check if a database connection is healthy and return ping latency in milliseconds." },
];

async function callMcpTool(name, args = {}) {
  const dbId = args.db_id ?? args.database_id;

  if (name === "list_databases") {
    const res = await db.query(
      "SELECT * FROM database_connections WHERE is_active = $1 ORDER BY name ASC",
      [true]
    );
    return res.rows.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      host: c.host,
      port: c.port,
      database: c.database_name,
      schema: c.schema_name || "",
    }));
  }

  if (name === "get_schema") {
    const res = await connectionService.getSchema(Number(dbId), { includeAll: true });
    return res || { error: `Database with id ${dbId} not found` };
  }

  if (name === "get_tables") {
    const res = await connectionService.getTables(Number(dbId), { includeAll: true });
    return res || [{ error: `Database with id ${dbId} not found` }];
  }

  if (name === "get_table_details") {
    const res = await connectionService.getTableDetails(Number(dbId), args.table_name, { includeAll: true });
    return res || [{ error: `Database with id ${dbId} not found` }];
  }

  if (name === "check_health") {
    const res = await connectionService.checkHealth(Number(dbId), { includeAll: true });
    return res || { error: `Database with id ${dbId} not found` };
  }

  if (name === "execute_sql") {
    const sqlText = String(args.sql || "");
    const safety = inspectSqlSafety(sqlText);
    if (!safety.isSafe) {
      const alert = await triggerSecurityIncident({
        userId: 0,
        companyId: null,
        naturalLanguage: null,
        attemptedSql: sqlText,
        violationType: safety.violationType || "SECURITY_VIOLATION",
        reason: safety.reason || "Destructive or prohibited SQL operation detected.",
        source: "MCP Server (execute_sql)",
      });
      return {
        error: `SECURITY VIOLATION BLOCKED: ${safety.reason}`,
        is_security_violation: true,
        security_alert: alert,
      };
    }
    const dbConn = await connectionService.getDatabase(Number(dbId), { userId: 0, includeAll: true });
    if (!dbConn) return { error: `Database with id ${dbId} not found` };
    const connector = await connectionService.getConnector(dbConn);
    const result = await connector.executeQuery(sqlText);
    return {
      columns: result.columns || [],
      rows: result.rows || [],
      row_count: (result.rows || []).length,
    };
  }

  if (name === "query_data") {
    const question = String(args.question || "");
    const safety = inspectPromptInjection(question);
    if (!safety.isSafe) {
      await triggerSecurityIncident({
        userId: 0,
        companyId: null,
        naturalLanguage: question,
        attemptedSql: null,
        violationType: safety.violationType || "PROMPT_INJECTION",
        reason: safety.reason || "Prompt injection or destructive instruction detected.",
        source: "MCP Server (query_data)",
      });
      return `SECURITY VIOLATION BLOCKED: ${safety.reason}. A high-priority incident notification has been dispatched to the SuperAdmin.`;
    }
    const result = await queryService.executeNaturalLanguageQuery(
      { database_id: Number(dbId), natural_language: question },
      0,
      { includeAll: true }
    );
    if (result.is_security_violation) {
      return `SECURITY VIOLATION BLOCKED: ${result.error_message}. A high-priority incident notification has been dispatched to the SuperAdmin.`;
    }
    if (result.status === "failed") {
      return `Query failed: ${result.error_message}`;
    }
    const lines = [`SQL: ${result.generated_sql}`];
    if (result.results) {
      lines.push(`Results (${result.results.row_count} rows):`);
      lines.push(`Columns: ${(result.results.columns || []).join(", ")}`);
      for (const row of (result.results.rows || []).slice(0, 20)) {
        lines.push(`  ${JSON.stringify(row)}`);
      }
    }
    return lines.join("\n");
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

router.use("/mcp", mcpAuthMiddleware);

router.get("/mcp/sse", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.write(`event: endpoint\ndata: /mcp/messages\n\n`);
  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 20000);
  req.on("close", () => clearInterval(heartbeat));
});

const jsonRpcHandler = asyncHandler(async (req, res) => {
  const { jsonrpc = "2.0", id = null, method, params = {} } = req.body || {};
  try {
    if (method === "initialize") {
      return res.json({
        jsonrpc,
        id,
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "Data-Taker", version: settings.APP_VERSION },
          capabilities: { tools: {} },
        },
      });
    }
    if (method === "tools/list") {
      return res.json({ jsonrpc, id, result: { tools: TOOLS_DEFINITION } });
    }
    if (method === "tools/call") {
      const toolResult = await callMcpTool(params.name, params.arguments || {});
      return res.json({
        jsonrpc,
        id,
        result: {
          content: [{ type: "text", text: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult) }],
          structuredContent: typeof toolResult === "object" ? toolResult : null,
        },
      });
    }
    return res.status(400).json({ jsonrpc, id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    return res.status(500).json({ jsonrpc, id, error: { code: -32603, message: err.message } });
  }
});

router.post("/mcp", jsonRpcHandler);
router.post("/mcp/messages", jsonRpcHandler);

module.exports = router;
