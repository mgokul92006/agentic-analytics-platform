const db = require("../db");
const { HttpError } = require("../middleware/errorHandler");
const { userHasPermissionById } = require("../middleware/auth");
const { getDatabase, getConnector } = require("./connectionService");
const { llmService } = require("./llmService");
const { serializeRows } = require("./widgetPoller");

function formatWidget(w) {
  return {
    id: w.id,
    dashboard_id: w.dashboard_id,
    query_id: w.query_id ?? null,
    widget_type: w.widget_type,
    title: w.title,
    position_x: Number(w.position_x ?? 0),
    position_y: Number(w.position_y ?? 0),
    width: Number(w.width ?? 6),
    height: Number(w.height ?? 4),
    config: db.parseJsonField(w.config, {}),
    created_at: db.toIsoDate(w.created_at),
    updated_at: db.toIsoDate(w.updated_at),
  };
}

function formatDashboardListItem(d, widgetCount = 0) {
  return {
    id: d.id,
    title: d.title,
    description: d.description ?? null,
    layout_config: db.parseJsonField(d.layout_config, { columns: 12 }),
    is_template: db.toBool(d.is_template, false),
    is_public: db.toBool(d.is_public, false),
    auto_generated: db.toBool(d.auto_generated, false),
    widget_count: Number(widgetCount),
    created_at: db.toIsoDate(d.created_at),
    updated_at: db.toIsoDate(d.updated_at),
  };
}

function formatDashboardDetail(d, widgets = []) {
  return {
    id: d.id,
    title: d.title,
    description: d.description ?? null,
    layout_config: db.parseJsonField(d.layout_config, { columns: 12 }),
    is_template: db.toBool(d.is_template, false),
    is_public: db.toBool(d.is_public, false),
    auto_generated: db.toBool(d.auto_generated, false),
    widgets: widgets.map(formatWidget),
    created_at: db.toIsoDate(d.created_at),
    updated_at: db.toIsoDate(d.updated_at),
  };
}

function buildScopeFilter({ userId = null, companyId = null, includeAll = false }, params) {
  const conditions = [];
  const pushParam = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (companyId !== null && companyId !== undefined) {
    const cRef = pushParam(companyId);
    const uRef = pushParam(userId ?? 0);
    conditions.push(`(company_id = ${cRef} OR (company_id IS NULL AND user_id = ${uRef}))`);
  } else if (userId !== null && userId !== undefined && !includeAll) {
    conditions.push(`user_id = ${pushParam(userId)}`);
  }
  return conditions;
}

async function listDashboards(skip = 0, limit = 50, scopeOpts = {}) {
  const params = [];
  const conditions = buildScopeFilter(scopeOpts, params);
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM dashboards ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);

  const res = await db.query(
    `SELECT d.*,
            (SELECT COUNT(*) FROM dashboard_widgets w WHERE w.dashboard_id = d.id) AS widget_count
     FROM dashboards d
     ${whereClause}
     ORDER BY d.updated_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, skip]
  );

  return {
    dashboards: res.rows.map((d) => formatDashboardListItem(d, d.widget_count)),
    total,
  };
}

async function getDashboardDetail(dashboardId, scopeOpts = {}) {
  const params = [dashboardId];
  const conditions = ["id = $1", ...buildScopeFilter(scopeOpts, params)];
  const dash = await db.queryOne(`SELECT * FROM dashboards WHERE ${conditions.join(" AND ")}`, params);
  if (!dash) return null;

  const wRes = await db.query(
    "SELECT * FROM dashboard_widgets WHERE dashboard_id = $1 ORDER BY position_y ASC, position_x ASC",
    [dashboardId]
  );
  return formatDashboardDetail(dash, wRes.rows);
}

async function createDashboard(data, userId, companyId = null) {
  let resolvedCompanyId = companyId;
  if (resolvedCompanyId === null || resolvedCompanyId === undefined) {
    const u = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
    if (u) resolvedCompanyId = u.company_id;
  }

  const dash = await db.queryOne(
    `INSERT INTO dashboards (user_id, company_id, title, description, is_template)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [userId, resolvedCompanyId, data.title, data.description ?? null, Boolean(data.is_template)]
  );
  return formatDashboardDetail(dash, []);
}

async function updateDashboard(dashboardId, data) {
  const existing = await db.queryOne("SELECT * FROM dashboards WHERE id = $1", [dashboardId]);
  if (!existing) throw new HttpError(404, "Dashboard not found");

  const updated = await db.queryOne(
    `UPDATE dashboards
     SET title = $1, description = $2, is_template = $3, is_public = $4, updated_at = $5
     WHERE id = $6 RETURNING *`,
    [
      data.title !== undefined ? data.title : existing.title,
      data.description !== undefined ? data.description : existing.description,
      data.is_template !== undefined ? Boolean(data.is_template) : db.toBool(existing.is_template),
      data.is_public !== undefined ? Boolean(data.is_public) : db.toBool(existing.is_public),
      new Date().toISOString(),
      dashboardId,
    ]
  );
  const wRes = await db.query(
    "SELECT * FROM dashboard_widgets WHERE dashboard_id = $1 ORDER BY position_y ASC, position_x ASC",
    [dashboardId]
  );
  return formatDashboardDetail(updated, wRes.rows);
}

async function deleteDashboard(dashboardId) {
  await db.query("DELETE FROM dashboard_widgets WHERE dashboard_id = $1", [dashboardId]);
  await db.query("DELETE FROM dashboards WHERE id = $1", [dashboardId]);
}

async function addWidget({
  dashboardId,
  widgetType,
  title,
  positionX = 0,
  positionY = 0,
  width = 6,
  height = 4,
  queryId = null,
  config = {},
}) {
  const widget = await db.queryOne(
    `INSERT INTO dashboard_widgets
      (dashboard_id, query_id, widget_type, title, position_x, position_y, width, height, config)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [dashboardId, queryId ?? null, widgetType, title, positionX, positionY, width, height, JSON.stringify(config || {})]
  );
  return formatWidget(widget);
}

async function updateWidget(widgetId, dashboardId, data) {
  const existing = await db.queryOne(
    "SELECT * FROM dashboard_widgets WHERE id = $1 AND dashboard_id = $2",
    [widgetId, dashboardId]
  );
  if (!existing) throw new HttpError(404, "Widget not found");

  const updated = await db.queryOne(
    `UPDATE dashboard_widgets
     SET widget_type = $1, title = $2, position_x = $3, position_y = $4, width = $5, height = $6,
         query_id = $7, config = $8, updated_at = $9
     WHERE id = $10 RETURNING *`,
    [
      data.widget_type !== undefined ? data.widget_type : existing.widget_type,
      data.title !== undefined ? data.title : existing.title,
      data.position_x !== undefined ? data.position_x : existing.position_x,
      data.position_y !== undefined ? data.position_y : existing.position_y,
      data.width !== undefined ? data.width : existing.width,
      data.height !== undefined ? data.height : existing.height,
      data.query_id !== undefined ? data.query_id : existing.query_id,
      JSON.stringify(data.config !== undefined ? data.config : db.parseJsonField(existing.config, {})),
      new Date().toISOString(),
      widgetId,
    ]
  );
  return formatWidget(updated);
}

async function deleteWidget(widgetId, dashboardId) {
  const existing = await db.queryOne(
    "SELECT id FROM dashboard_widgets WHERE id = $1 AND dashboard_id = $2",
    [widgetId, dashboardId]
  );
  if (!existing) return false;
  await db.query("DELETE FROM dashboard_widgets WHERE id = $1", [widgetId]);
  return true;
}

async function updateLayout(dashboardId, items) {
  const nowIso = new Date().toISOString();
  for (const item of items) {
    await db.query(
      `UPDATE dashboard_widgets
       SET position_x = $1, position_y = $2, width = $3, height = $4, updated_at = $5
       WHERE id = $6 AND dashboard_id = $7`,
      [item.position_x, item.position_y, item.width, item.height, nowIso, item.id, dashboardId]
    );
  }
  const res = await db.query(
    "SELECT * FROM dashboard_widgets WHERE dashboard_id = $1 ORDER BY position_y ASC, position_x ASC",
    [dashboardId]
  );
  return res.rows.map(formatWidget);
}

function normalizeChartType(value) {
  const allowed = new Set(["bar_chart", "line_chart", "pie_chart", "area_chart", "kpi", "table"]);
  if (allowed.has(value)) return value;
  const t = String(value || "").toLowerCase();
  if (t.includes("pie") || t.includes("share") || t.includes("proportion")) return "pie_chart";
  if (/(per day|over time|trend|daily|monthly|timeline|by date)/.test(t)) return "line_chart";
  if (/(distribution|percentage|breakdown|by|per |ranking|compare)/.test(t)) return "bar_chart";
  if (/(total|sum|count|number of|amount|revenue)/.test(t)) return "kpi";
  return "table";
}

function heuristicSchemaPlan(schemaContext, queryText) {
  const tableMatches = [...String(schemaContext).matchAll(/Table:\s*(\w+)\s*\[([^\]]*)\]/g)];
  const tablesInfo = tableMatches.map((m) => {
    const cols = m[2]
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => c.split(/\s+/)[0]);
    return [m[1], cols];
  });

  if (!tablesInfo.length) {
    return [{ title: "Overview", question: queryText || "Show overview data", chart_type: "table" }];
  }

  const qClean = (queryText || "").trim().toLowerCase();
  const keywords = qClean ? (qClean.match(/\w+/g) || []).filter((w) => w.length > 2) : [];

  let [primaryTable, primaryCols] = tablesInfo[0];
  let bestScore = -1;
  for (const [tName, cols] of tablesInfo) {
    let score = 0;
    const tLow = tName.toLowerCase();
    if (keywords.length) {
      for (const kw of keywords) {
        if (tLow.includes(kw)) score += 10;
        for (const c of cols) if (c.toLowerCase().includes(kw)) score += 5;
      }
    } else if (/(employee|sale|order|product|user|customer|transaction|item)/.test(tLow)) {
      score += 5;
    }
    if (score > bestScore) {
      bestScore = score;
      primaryTable = tName;
      primaryCols = cols;
    }
  }

  let numCol = null;
  for (const kw of keywords) {
    numCol = primaryCols.find((c) => c.toLowerCase().includes(kw)) || null;
    if (numCol) break;
  }
  if (!numCol) {
    numCol = primaryCols.find((c) => /(salary|amount|price|total|revenue|sales|qty|quantity|cost|balance|rate|score|val)/.test(c.toLowerCase())) || null;
  }

  const catCol =
    primaryCols.find((c) => c !== numCol && /(department|dept|category|status|role|type|gender|country|city|brand|state)/.test(c.toLowerCase())) ||
    primaryCols.find((c) => c !== numCol && (c.toLowerCase().endsWith("_id") || c.toLowerCase().includes("name"))) ||
    primaryCols[0] ||
    "CATEGORY";

  const topicLabel = numCol || (keywords[0] || primaryTable);
  const titleize = (s) => String(s).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  return [
    {
      title: titleize(`${topicLabel} Distribution by ${catCol}`),
      question: `Show ${topicLabel} distribution grouped by ${catCol} in ${primaryTable} as a pie chart`,
      chart_type: "pie_chart",
    },
    {
      title: titleize(`Average ${topicLabel} by ${catCol}`),
      question: numCol
        ? `Show average ${numCol} by ${catCol} in ${primaryTable} as a bar chart`
        : `Show count of ${primaryTable} grouped by ${catCol} as a bar chart`,
      chart_type: "bar_chart",
    },
    {
      title: titleize(`Top ${topicLabel} Ranking`),
      question: numCol
        ? `Show highest ${numCol} records in ${primaryTable} as a bar chart`
        : `Show count of records in ${primaryTable} as a bar chart`,
      chart_type: "bar_chart",
    },
    {
      title: titleize(`Top 10 ${primaryTable}`),
      question: numCol
        ? `Show top 10 rows from ${primaryTable} ordered by ${numCol} descending`
        : `Show recent rows from ${primaryTable} table`,
      chart_type: "table",
    },
  ];
}

function heuristicSql(question, schemaContext, connectionType = "postgresql") {
  const cType = String(connectionType || "").toLowerCase();
  const isOracle = cType.includes("oracle");
  const isSqlServer = cType.includes("sqlserver") || cType.includes("mssql");

  const tableMatches = [...String(schemaContext).matchAll(/Table:\s*(\w+)\s*\[([^\]]*)\]/g)];
  if (!tableMatches.length) {
    return isOracle ? "SELECT 1 FROM DUAL WHERE 1=0" : "SELECT 1 WHERE 1=0";
  }

  let table = tableMatches[0][1];
  let colsRaw = tableMatches[0][2];
  for (const m of tableMatches) {
    if (question.toLowerCase().includes(m[1].toLowerCase())) {
      table = m[1];
      colsRaw = m[2];
      break;
    }
  }
  const allCols = colsRaw.split(",").map((c) => c.trim().split(/\s+/)[0]).filter(Boolean);
  const q = question.toLowerCase();

  const amountCol = allCols.find((c) => /(salary|amount|price|total|revenue|value|sum|cost|sales|qty)/.test(c.toLowerCase()));
  const catCol = allCols.find((c) => /(department|dept|category|role|status|type|gender|city|country|brand|state)/.test(c.toLowerCase())) || allCols[0];

  if ((q.includes("by") || q.includes("per")) && catCol) {
    if (amountCol) {
      if (q.includes("avg") || q.includes("average")) {
        return `SELECT ${catCol}, ROUND(AVG(${amountCol}), 2) AS avg_${amountCol.toLowerCase()} FROM ${table} GROUP BY ${catCol} ORDER BY avg_${amountCol.toLowerCase()} DESC`;
      }
      return `SELECT ${catCol}, SUM(${amountCol}) AS total_${amountCol.toLowerCase()} FROM ${table} GROUP BY ${catCol} ORDER BY total_${amountCol.toLowerCase()} DESC`;
    }
    return `SELECT ${catCol}, COUNT(*) AS total_count FROM ${table} GROUP BY ${catCol} ORDER BY total_count DESC`;
  }

  if (["pie", "distribution", "breakdown", "proportion", "share"].some((k) => q.includes(k)) && catCol) {
    return `SELECT ${catCol}, COUNT(*) AS total_count FROM ${table} GROUP BY ${catCol} ORDER BY total_count DESC`;
  }

  const limitNum = q.includes("top 10") ? 10 : 100;
  if (isSqlServer) return `SELECT TOP ${limitNum} * FROM ${table}`;
  if (isOracle) return `SELECT * FROM ${table} FETCH FIRST ${limitNum} ROWS ONLY`;
  return `SELECT * FROM ${table} LIMIT ${limitNum}`;
}

async function planWidgets(queryText, schemaContext) {
  if (!llmService.useMock) {
    try {
      const prompt = `Analyze the database schema and design 4 visualization widgets${queryText ? ` focused on '${queryText}'` : ""}. Return ONLY a JSON array with objects having keys: title, question, chart_type ('pie_chart'|'bar_chart'|'line_chart'|'table'|'kpi').\n\nSchema:\n${schemaContext.slice(0, 3000)}`;
      const raw = await llmService.callLlm(
        [
          { role: "system", content: "You output strictly JSON." },
          { role: "user", content: prompt },
        ],
        0.2,
        1024
      );
      if (raw) {
        const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed) && parsed.length >= 2) {
          const specs = parsed.slice(0, 6).filter((x) => x && (x.question || x.title)).map((item) => ({
            title: item.title || String(item.question).slice(0, 40),
            question: String(item.question || item.title).trim(),
            chart_type: normalizeChartType(item.chart_type),
          }));
          if (specs.length >= 2) return specs;
        }
      }
    } catch {
      // fallback below
    }
  }
  return heuristicSchemaPlan(schemaContext, queryText);
}

async function autoGenerateFromQuery({ databaseId, queryText = null, userId = null }) {
  const canManageAll = await userHasPermissionById(userId || 0, "access.manage");
  const dbConn = await getDatabase(databaseId, { userId: userId || 0, includeAll: canManageAll });
  if (!dbConn) throw new HttpError(404, "Database connection not found");

  const cType = dbConn.type || dbConn.connection_type || "postgresql";
  let schemaContext = "Schema unavailable";
  try {
    const connector = await getConnector(dbConn);
    const schema = await Promise.race([
      connector.getSchema(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Schema timeout")), 12000)),
    ]);
    schemaContext = (schema.tables || [])
      .slice(0, 50)
      .map((t) => {
        const cols = (t.columns || []).slice(0, 25).map((c) => `${c.name} (${c.data_type})`).join(", ");
        return `Table: ${t.name} [${cols}]`;
      })
      .join("\n");
  } catch {
    // use fallback
  }

  const specs = await planWidgets(queryText, schemaContext);
  let title = `${dbConn.name} Analytics Dashboard`;
  let desc = `AI-generated analytics dashboard analyzing ${dbConn.name} database.`;
  if (queryText && queryText.trim()) {
    const cleanQ = queryText.trim();
    title = cleanQ.slice(0, 60).replace(/^./, (c) => c.toUpperCase());
    if (!/[?.!]$/.test(title) && !title.toLowerCase().endsWith("analytics")) title += " Analytics";
    desc = `AI-generated analytics dashboard focused on '${cleanQ}' from ${dbConn.name}.`;
  }

  const userRow = userId ? await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]) : null;
  const companyId = dbConn.company_id || (userRow ? userRow.company_id : null);

  const dash = await db.queryOne(
    `INSERT INTO dashboards (user_id, company_id, title, description, auto_generated)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [userId || 0, companyId, title, desc, true]
  );

  let col = 0;
  let row = 0;
  for (const spec of specs) {
    let sql = "";
    let explanation = "";
    try {
      const gen = await Promise.race([
        llmService.generateSql(spec.question, schemaContext, cType),
        new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
      ]);
      if (gen && gen.sql) {
        sql = gen.sql;
        explanation = gen.explanation;
      }
    } catch {
      // fallback
    }
    if (!sql || sql.trim() === ";") {
      sql = heuristicSql(spec.question, schemaContext, cType);
      explanation = "Generated from database schema analysis.";
    }

    let status = "completed";
    let resultColumns = null;
    let resultRows = null;
    let rowCount = 0;
    let errorMessage = null;
    try {
      const connector = await getConnector(dbConn);
      const raw = await Promise.race([
        connector.executeQuery(sql),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Query timed out")), 12000)),
      ]);
      resultColumns = raw.columns || [];
      resultRows = serializeRows(raw.rows || []).slice(0, 1000);
      rowCount = (raw.rows || []).length;
    } catch (err) {
      status = "failed";
      errorMessage = String(err.message || err).slice(0, 300);
    }

    const queryRec = await db.queryOne(
      `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, explanation, status, result_columns, result_rows, row_count, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        dash.user_id,
        dash.company_id,
        databaseId,
        spec.question,
        sql,
        explanation,
        status,
        resultColumns ? JSON.stringify(resultColumns) : null,
        resultRows ? JSON.stringify(resultRows) : null,
        rowCount,
        errorMessage,
      ]
    );

    await addWidget({
      dashboardId: dash.id,
      widgetType: spec.chart_type,
      title: spec.title,
      positionX: col * 6,
      positionY: row * 4,
      width: 6,
      height: 4,
      queryId: queryRec.id,
      config: {
        auto_generated: true,
        natural_language: spec.question,
        database_id: databaseId,
        sql,
      },
    });

    col = 1 - col;
    if (col === 0) row += 1;
  }

  return getDashboardDetail(dash.id, { includeAll: true });
}

module.exports = {
  listDashboards,
  getDashboardDetail,
  createDashboard,
  updateDashboard,
  deleteDashboard,
  addWidget,
  updateWidget,
  deleteWidget,
  updateLayout,
  autoGenerateFromQuery,
};
