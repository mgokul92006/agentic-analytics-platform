const db = require("../db");
const { HttpError } = require("../middleware/errorHandler");
const { userHasPermissionById } = require("../middleware/auth");
const { getConnector } = require("./connectionService");
const { llmService } = require("./llmService");
const { serializeRows } = require("./widgetPoller");
const {
  inspectPromptInjection,
  inspectSqlSafety,
  triggerSecurityIncident,
} = require("./securityGuardService");

function formatConversation(c) {
  return {
    id: c.id,
    title: c.title ?? null,
    database_id: c.database_id ?? null,
    context: db.parseJsonField(c.context, {}),
    message_count: Number(c.message_count || 0),
    total_tokens: Number(c.total_tokens || 0),
    created_at: db.toIsoDate(c.created_at),
    updated_at: db.toIsoDate(c.updated_at),
  };
}

function formatMessage(m) {
  const toolResults = db.parseJsonField(m.tool_results, null);
  const toolCalls = db.parseJsonField(m.tool_calls, null);
  const resp = {
    id: m.id,
    conversation_id: m.conversation_id,
    role: m.role,
    content: m.content,
    tool_calls: toolCalls,
    generated_sql: undefined,
    results: undefined,
    clarification_options: undefined,
    quick_options: undefined,
    error_message: undefined,
    tokens_used: m.tokens_used ?? null,
    model_used: m.model_used ?? null,
    is_security_violation: false,
    security_alert: undefined,
    created_at: db.toIsoDate(m.created_at),
  };

  if (toolResults && typeof toolResults === "object") {
    if ("results" in toolResults) resp.results = toolResults.results;
    else if ("columns" in toolResults) resp.results = toolResults;
    if ("generated_sql" in toolResults) resp.generated_sql = toolResults.generated_sql;
    if ("quick_options" in toolResults) resp.quick_options = toolResults.quick_options;
    if ("error" in toolResults) resp.error_message = toolResults.error;
    if ("is_security_violation" in toolResults) resp.is_security_violation = Boolean(toolResults.is_security_violation);
    if ("security_alert" in toolResults) resp.security_alert = toolResults.security_alert;
  }

  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      if (tc && tc.type === "clarification" && Array.isArray(tc.options)) {
        resp.clarification_options = tc.options;
      }
    }
  }

  return resp;
}

async function listConversations(userId, page = 1, perPage = 20, companyId = null) {
  const conditions = [];
  const params = [];
  if (companyId !== null && companyId !== undefined) {
    params.push(companyId, userId);
    conditions.push("(company_id = $1 OR user_id = $2)");
  } else {
    params.push(userId);
    conditions.push("user_id = $1");
  }
  const whereClause = `WHERE ${conditions.join(" AND ")}`;
  const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM conversations ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);
  const offset = (page - 1) * perPage;
  const res = await db.query(
    `SELECT * FROM conversations ${whereClause} ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, perPage, offset]
  );
  return { conversations: res.rows.map(formatConversation), total };
}

async function createConversation(data, userId) {
  const creator = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
  const companyId = creator ? creator.company_id : null;
  const title = data.title || "New Conversation";
  const row = await db.queryOne(
    `INSERT INTO conversations (user_id, company_id, title, database_id)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [userId, companyId, title, data.database_id ?? null]
  );
  return formatConversation(row);
}

async function getConversation(conversationId, userId) {
  const row = await db.queryOne("SELECT * FROM conversations WHERE id = $1 AND user_id = $2", [
    conversationId,
    userId,
  ]);
  if (!row) throw new HttpError(404, "Conversation not found");
  return formatConversation(row);
}

async function deleteConversation(conversationId, userId) {
  const row = await db.queryOne("SELECT id FROM conversations WHERE id = $1 AND user_id = $2", [
    conversationId,
    userId,
  ]);
  if (!row) throw new HttpError(404, "Conversation not found");
  await db.query("DELETE FROM conversation_messages WHERE conversation_id = $1", [conversationId]);
  await db.query("DELETE FROM conversations WHERE id = $1", [conversationId]);
  return true;
}

async function updateConversation(conversationId, data, userId) {
  const row = await db.queryOne("SELECT * FROM conversations WHERE id = $1 AND user_id = $2", [
    conversationId,
    userId,
  ]);
  if (!row) throw new HttpError(404, "Conversation not found");
  const updated = await db.queryOne(
    `UPDATE conversations SET title = $1, database_id = $2, updated_at = $3 WHERE id = $4 RETURNING *`,
    [
      data.title !== undefined ? data.title : row.title,
      data.database_id !== undefined ? data.database_id : row.database_id,
      new Date().toISOString(),
      conversationId,
    ]
  );
  return formatConversation(updated);
}

async function getMessages(conversationId, userId, page = 1, perPage = 50) {
  const conv = await db.queryOne("SELECT id FROM conversations WHERE id = $1 AND user_id = $2", [
    conversationId,
    userId,
  ]);
  if (!conv) throw new HttpError(404, "Conversation not found");

  const countRow = await db.queryOne(
    "SELECT COUNT(*) AS cnt FROM conversation_messages WHERE conversation_id = $1",
    [conversationId]
  );
  const total = Number(countRow?.cnt || 0);
  const offset = (page - 1) * perPage;
  const res = await db.query(
    `SELECT * FROM conversation_messages WHERE conversation_id = $1 ORDER BY created_at ASC, id ASC LIMIT $2 OFFSET $3`,
    [conversationId, perPage, offset]
  );
  return { messages: res.rows.map(formatMessage), total };
}

async function sendMessage(conversationId, data, userId) {
  const conv = await db.queryOne("SELECT * FROM conversations WHERE id = $1 AND user_id = $2", [
    conversationId,
    userId,
  ]);
  if (!conv) throw new HttpError(404, "Conversation not found");

  await db.query(
    "INSERT INTO conversation_messages (conversation_id, role, content) VALUES ($1, 'user', $2)",
    [conversationId, data.content]
  );

  const userObj = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
  const companyId = userObj ? userObj.company_id : null;
  const nowIso = new Date().toISOString();

  const nlSafety = inspectPromptInjection(data.content);
  if (!nlSafety.isSafe) {
    const alert = await triggerSecurityIncident({
      userId,
      companyId,
      naturalLanguage: data.content,
      attemptedSql: null,
      violationType: nlSafety.violationType || "PROMPT_INJECTION",
      reason: nlSafety.reason || "Prompt injection / destructive instruction detected.",
      source: "Chat Conversation (User Prompt)",
    });
    const secMsg =
      `⚠️ **Security Violation Intercepted**\n\nYour prompt was identified as a prohibited security violation (${nlSafety.reason}). ` +
      `Execution has been blocked and a high-priority incident notification has been dispatched to the SuperAdmin.`;
    const assistantMsg = await db.queryOne(
      `INSERT INTO conversation_messages (conversation_id, role, content, tool_calls, tool_results, tokens_used, model_used)
       VALUES ($1, 'assistant', $2, NULL, $3, 0, $4) RETURNING *`,
      [
        conversationId,
        secMsg,
        JSON.stringify({
          is_security_violation: true,
          security_alert: alert,
          error: `SECURITY VIOLATION BLOCKED: ${nlSafety.reason}`,
        }),
        llmService.modelName,
      ]
    );
    await db.query(
      "UPDATE conversations SET message_count = COALESCE(message_count, 0) + 2, updated_at = $1 WHERE id = $2",
      [nowIso, conversationId]
    );
    return formatMessage(assistantMsg);
  }

  let schemaContext = "";
  let dbConn = null;
  if (conv.database_id) {
    const canManageAll = await userHasPermissionById(userId, "access.manage");
    if (companyId !== null && companyId !== undefined) {
      dbConn = await db.queryOne(
        "SELECT * FROM database_connections WHERE id = $1 AND (company_id = $2 OR created_by = $3)",
        [conv.database_id, companyId, userId]
      );
    } else if (!canManageAll) {
      dbConn = await db.queryOne(
        "SELECT * FROM database_connections WHERE id = $1 AND created_by = $2",
        [conv.database_id, userId]
      );
    } else {
      dbConn = await db.queryOne("SELECT * FROM database_connections WHERE id = $1", [conv.database_id]);
    }

    if (dbConn) {
      try {
        const connector = await getConnector(dbConn);
        const schema = await connector.getSchema();
        schemaContext = (schema.tables || [])
          .slice(0, 30)
          .map((t) => {
            const cols = (t.columns || []).slice(0, 25).map((c) => `${c.name} (${c.data_type})`).join(", ");
            return `Table: ${t.name} [${cols}]`;
          })
          .join("\n");
      } catch {
        // ignore unreachable DB during schema fetch
      }
    }
  }

  const dialect = dbConn ? dbConn.type || dbConn.connection_type : "postgresql";
  const intent = llmService.analyzeIntentAndClarify(data.content, schemaContext, dialect);
  if (["clarify", "unrelated"].includes(intent.status) && Array.isArray(intent.options) && intent.options.length) {
    const clarMsg = intent.message || "How would you like to view this data?";
    const assistantMsg = await db.queryOne(
      `INSERT INTO conversation_messages (conversation_id, role, content, tool_calls, tool_results, tokens_used, model_used)
       VALUES ($1, 'assistant', $2, $3, NULL, $4, $5) RETURNING *`,
      [
        conversationId,
        clarMsg,
        JSON.stringify([{ type: "clarification", options: intent.options }]),
        llmService.estimateTokens(data.content, clarMsg),
        llmService.modelName,
      ]
    );
    const newCount = Number(conv.message_count || 0) + 2;
    const newTitle = newCount <= 2 ? data.content.slice(0, 80) : conv.title;
    await db.query(
      "UPDATE conversations SET message_count = $1, title = $2, updated_at = $3 WHERE id = $4",
      [newCount, newTitle, nowIso, conversationId]
    );
    return formatMessage(assistantMsg);
  }

  let { sql, explanation, tokens: tokensUsed } = await llmService.generateSql(data.content, schemaContext, dialect);
  let generatedSql = sql;
  let results = null;
  let errorMessage = null;
  let isViolation = false;
  let securityAlertData = null;

  if (sql) {
    const sqlSafety = inspectSqlSafety(sql);
    if (!sqlSafety.isSafe) {
      isViolation = true;
      securityAlertData = await triggerSecurityIncident({
        userId,
        companyId,
        naturalLanguage: data.content,
        attemptedSql: sql,
        violationType: sqlSafety.violationType || "DESTRUCTIVE_SQL",
        reason: sqlSafety.reason || "Destructive or prohibited SQL operation detected.",
        source: "Chat Conversation (Generated SQL)",
      });
      errorMessage = `SECURITY VIOLATION BLOCKED: ${sqlSafety.reason}`;
    }
  }

  if (dbConn && sql && !isViolation && !sql.startsWith("ERROR:") && !["UNRELATED", "AMBIGUOUS"].includes(sql)) {
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const connector = await getConnector(dbConn);
        const start = Date.now();
        const rawResults = await connector.executeQuery(sql);
        const elapsed = Date.now() - start;
        const columns = rawResults.columns || [];
        const rows = serializeRows(rawResults.rows || []);
        results = {
          columns,
          rows: rows.slice(0, 1000),
          row_count: rows.length,
          execution_time_ms: elapsed,
        };
        errorMessage = null;
        break;
      } catch (err) {
        errorMessage = err.message;
        if (attempt < maxRetries) {
          const fixed = await llmService.fixSql(data.content, sql, errorMessage, schemaContext, dialect);
          sql = fixed.sql;
          explanation = fixed.explanation;
          const fixSafety = inspectSqlSafety(sql);
          if (!fixSafety.isSafe) {
            isViolation = true;
            securityAlertData = await triggerSecurityIncident({
              userId,
              companyId,
              naturalLanguage: data.content,
              attemptedSql: sql,
              violationType: fixSafety.violationType || "DESTRUCTIVE_SQL",
              reason: fixSafety.reason || "Destructive SQL detected in query fix.",
              source: "Chat Conversation (Fixed SQL)",
            });
            errorMessage = `SECURITY VIOLATION BLOCKED: ${fixSafety.reason}`;
            break;
          }
          generatedSql = sql;
          tokensUsed = (tokensUsed || 0) + (fixed.tokens || 0);
          if (sql.startsWith("ERROR:")) break;
        }
      }
    }
  }

  let quickOptions = [];
  let responseContent = "";
  if (isViolation) {
    responseContent =
      `⚠️ **Security Violation Intercepted**\n\n${errorMessage}\n\n` +
      `Execution has been blocked to protect database integrity. A high-priority incident notification has been dispatched to the SuperAdmin.`;
  } else if (results && results.rows && results.rows.length) {
    try {
      const summary = await llmService.synthesizeDataSummary(
        data.content,
        sql,
        results.columns || [],
        results.rows || []
      );
      responseContent = `${summary}\n\n\`\`\`sql\n${sql}\n\`\`\``;
    } catch {
      responseContent = `${explanation}\n\n\`\`\`sql\n${sql}\n\`\`\``;
    }
    quickOptions = llmService.generateFollowUpSuggestions(
      data.content,
      sql,
      results.columns || []
    );
  } else {
    const cleanedSql = (sql || "").trim().replace(/;+$/, "");
    const isDummy = ["SELECT 1", "SELECT 1 WHERE 1=0", "UNRELATED", "AMBIGUOUS", ""].includes(cleanedSql);
    if (isDummy) {
      responseContent = explanation;
    } else {
      responseContent = `${explanation}\n\n\`\`\`sql\n${sql}\n\`\`\``;
      if (errorMessage) responseContent += `\n\n*Error: ${errorMessage}*`;
    }
  }

  const storedToolResults = {
    results,
    generated_sql: generatedSql,
    quick_options: quickOptions,
    error: errorMessage,
    is_security_violation: isViolation,
    security_alert: securityAlertData,
  };

  const assistantMsg = await db.queryOne(
    `INSERT INTO conversation_messages (conversation_id, role, content, tool_calls, tool_results, tokens_used, model_used)
     VALUES ($1, 'assistant', $2, NULL, $3, $4, $5) RETURNING *`,
    [
      conversationId,
      responseContent,
      JSON.stringify(storedToolResults),
      tokensUsed || 0,
      llmService.modelName,
    ]
  );

  const newCount = Number(conv.message_count || 0) + 2;
  const newTokens = Number(conv.total_tokens || 0) + (tokensUsed || 0);
  const newTitle = newCount <= 2 ? data.content.slice(0, 80) : conv.title;
  await db.query(
    "UPDATE conversations SET message_count = $1, total_tokens = $2, title = $3, updated_at = $4 WHERE id = $5",
    [newCount, newTokens, newTitle, nowIso, conversationId]
  );

  return formatMessage(assistantMsg);
}

module.exports = {
  listConversations,
  createConversation,
  getConversation,
  deleteConversation,
  updateConversation,
  getMessages,
  sendMessage,
};
