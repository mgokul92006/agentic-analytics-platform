const db = require("../db");
const { HttpError } = require("../middleware/errorHandler");
const { userHasPermissionById } = require("../middleware/auth");
const { getConnector, getDatabase } = require("./connectionService");
const { llmService } = require("./llmService");
const {
  inspectPromptInjection,
  inspectSqlSafety,
  triggerSecurityIncident,
} = require("./securityGuardService");
const { friendlyError } = require("../utils/errorMessages");
const { serializeRows } = require("./widgetPoller");

const SQL_FUNCTIONS = new Set([
  "SUM", "AVG", "COUNT", "MIN", "MAX", "ROUND", "NVL", "NVL2", "COALESCE", "NULLIF",
  "MEDIAN", "STDDEV", "VARIANCE", "LISTAGG", "GROUP_CONCAT", "STRING_AGG", "CORR",
  "ROW_NUMBER", "RANK", "DENSE_RANK", "PERCENT_RANK", "CUME_DIST", "NTILE",
  "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE", "NTH_VALUE", "RATIO_TO_REPORT",
  "TO_CHAR", "TO_DATE", "TO_NUMBER", "TO_TIMESTAMP", "CAST", "CONVERT", "EXTRACT",
  "TRUNC", "DATE_TRUNC", "SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP",
  "NOW", "ADD_MONTHS", "MONTHS_BETWEEN", "NEXT_DAY", "LAST_DAY", "YEAR", "MONTH", "DAY", "QUARTER",
  "UPPER", "LOWER", "INITCAP", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "SUBSTRING",
  "LENGTH", "INSTR", "REPLACE", "REGEXP_REPLACE", "REGEXP_SUBSTR", "REGEXP_LIKE",
  "LPAD", "RPAD", "CONCAT", "CONCAT_WS", "CHR", "ASCII", "TRANSLATE",
  "ABS", "CEIL", "CEILING", "FLOOR", "MOD", "POWER", "SQRT", "EXP", "LN", "LOG",
  "SIGN", "GREATEST", "LEAST", "DECODE", "BIN_TO_NUM",
  "JSON_VALUE", "JSON_QUERY", "JSON_ARRAY", "JSON_OBJECT", "XMLAGG", "XMLELEMENT",
]);

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "JOIN", "ON", "LEFT", "RIGHT", "INNER", "OUTER", "FULL",
  "CROSS", "NATURAL", "GROUP", "BY", "ORDER", "HAVING", "FETCH", "FIRST", "NEXT", "ROWS",
  "ROW", "ONLY", "WITH", "AS", "AND", "OR", "NOT", "NULL", "NULLS", "LAST", "IS",
  "CASE", "WHEN", "THEN", "ELSE", "END", "DESC", "ASC", "DUAL", "LIMIT", "OFFSET", "LIKE",
  "ILIKE", "IN", "EXISTS", "BETWEEN", "UNION", "INTERSECT", "MINUS", "EXCEPT", "ALL",
  "DISTINCT", "SHOW", "DESCRIBE", "TABLES", "COLUMNS", "DATABASE", "TABLE",
  "SCHEMA", "OVER", "PARTITION", "RANGE", "UNBOUNDED", "PRECEDING", "FOLLOWING", "CURRENT",
  "FILTER", "LATERAL", "USING", "SET", "VALUES", "INSERT", "UPDATE", "DELETE", "TRUNCATE",
  "DROP", "CREATE", "ALTER", "GRANT", "REVOKE", "TRUE", "FALSE", "TOP", "PERCENT", "TIES",
  "SIBLINGS", "PRIOR", "CONNECT", "START", "WINDOW",
]);

const SYSTEM_CATALOG_TABLES = new Set([
  "DUAL", "INFORMATION_SCHEMA", "TABLES", "COLUMNS", "VIEWS", "SCHEMATA", "KEY_COLUMN_USAGE",
  "TABLE_CONSTRAINTS", "STATISTICS", "ROUTINES", "PARAMETERS", "REFERENTIAL_CONSTRAINTS",
  "PG_CATALOG", "PG_TABLES", "PG_CLASS", "PG_NAMESPACE", "PG_ATTRIBUTE", "PG_TYPE",
  "PG_DATABASE", "PG_INDEX", "PG_STAT_USER_TABLES", "PG_VIEWS",
  "USER_TABLES", "ALL_TABLES", "DBA_TABLES", "USER_TAB_COLUMNS", "ALL_TAB_COLUMNS", "DBA_TAB_COLUMNS",
  "USER_CONSTRAINTS", "ALL_CONSTRAINTS", "USER_CONS_COLUMNS", "ALL_CONS_COLUMNS", "USER_VIEWS", "ALL_VIEWS",
  "USER_OBJECTS", "ALL_OBJECTS", "V$VERSION", "V$SESSION",
  "SQLITE_MASTER", "SQLITE_SCHEMA", "SQLITE_TEMP_MASTER", "SQLITE_TEMP_SCHEMA", "SQLITE_SEQUENCE",
  "SYS", "SYSOBJECTS", "SYSCOLUMNS", "SYSTABLES", "SYSTEM",
]);

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getVisualizationSuggestions(q) {
  const columns = db.parseJsonField(q.result_columns, []) || [];
  const rows = db.parseJsonField(q.result_rows, []) || [];
  if (!columns.length) return [];
  const suggestions = llmService.suggestVisualizations(columns, rows, q.natural_language || "");
  const validTypes = new Set([
    "bar_chart", "line_chart", "pie_chart", "table", "kpi",
    "scatter_plot", "area_chart", "heatmap", "histogram",
  ]);
  return suggestions.map((s) => {
    let vType = s.type || "table";
    if (!validTypes.has(vType)) {
      if (vType.includes("kpi")) vType = "kpi";
      else if (vType.includes("bar")) vType = "bar_chart";
      else if (vType.includes("line")) vType = "line_chart";
      else if (vType.includes("pie")) vType = "pie_chart";
      else vType = "table";
    }
    return {
      type: vType,
      title: s.title ?? null,
      config: s.config ?? null,
    };
  });
}

function formatQueryResponse(q, isSecurityViolation = false, securityAlert = null) {
  const cols = db.parseJsonField(q.result_columns, null);
  const rows = db.parseJsonField(q.result_rows, null);
  let results = null;
  if (cols && rows) {
    results = {
      columns: cols,
      rows,
      row_count: Number(q.row_count || rows.length || 0),
      execution_time_ms: q.execution_time_ms ?? null,
    };
  }
  return {
    id: q.id,
    status: q.status,
    natural_language: q.natural_language,
    generated_sql: q.generated_sql ?? null,
    explanation: q.explanation ?? null,
    results,
    suggested_visualizations: getVisualizationSuggestions(q),
    tokens_used: q.tokens_used ?? null,
    conversation_id: q.conversation_id ?? null,
    parent_query_id: q.parent_query_id ?? null,
    error_message: q.error_message ?? null,
    is_security_violation: Boolean(isSecurityViolation),
    security_alert: securityAlert || null,
    created_at: db.toIsoDate(q.created_at),
  };
}

async function getSchemaContext(dbConn) {
  const cType = dbConn.type || dbConn.connection_type || "postgresql";
  try {
    const connector = await getConnector(dbConn);
    const schema = await connector.getSchema();
    const lines = [
      `DATABASE TYPE: ${String(cType).toUpperCase()} (${dbConn.name})`,
      `SCHEMA / OWNER: ${dbConn.schema_name || "Default"}`,
      "",
      "AVAILABLE TABLES & STRUCTURE:",
    ];

    const allTableCols = {};
    const relatedTables = new Set();
    const categoricalMap = {};
    const numericCols = [];
    const stopWords = new Set(["paid", "active", "inactive", "booked", "completed", "in progress", "true", "false", "none", "null"]);

    const sortedTables = [...(schema.tables || [])].sort((a, b) => {
      const aHas = (a.row_count || 0) > 0 ? 0 : 1;
      const bHas = (b.row_count || 0) > 0 ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      return String(a.name).localeCompare(String(b.name));
    });

    const emptyTableNames = [];
    for (const table of sortedTables) {
      const tName = String(table.name).toUpperCase();
      allTableCols[tName] = new Set();

      for (const c of table.columns || []) {
        const cName = String(c.name).toUpperCase();
        allTableCols[tName].add(cName);
        if (Array.isArray(c.sample_values)) {
          for (const sv of c.sample_values) {
            const svStr = String(sv).trim();
            if (svStr.length >= 2 && !stopWords.has(svStr.toLowerCase())) {
              const key = svStr.toLowerCase();
              categoricalMap[key] = categoricalMap[key] || [];
              categoricalMap[key].push({ table: tName, column: cName, value: svStr });
            }
          }
        }
        if (/(NUMBER|INT|FLOAT|DECIMAL|NUMERIC|REAL|DOUBLE)/i.test(c.data_type || "")) {
          numericCols.push([tName, cName]);
        }
      }

      if (table.row_count === 0 && (!table.foreign_keys || table.foreign_keys.length === 0)) {
        emptyTableNames.push(table.name);
        continue;
      }

      const rowCountStr = table.row_count !== null && table.row_count !== undefined ? ` (Rows: ${table.row_count})` : "";
      lines.push(`Table: ${table.name}${rowCountStr}`);
      for (const c of table.columns || []) {
        const tags = [];
        if (c.is_primary_key) tags.push("[PRIMARY KEY]");
        if (c.is_foreign_key) tags.push("[FOREIGN KEY]");
        if (Array.isArray(c.sample_values) && c.sample_values.length) {
          tags.push(`[Sample Values: ${JSON.stringify(c.sample_values.slice(0, 8))}]`);
        }
        const tagStr = tags.length ? ` ${tags.join(" ")}` : "";
        lines.push(`  - ${c.name} (${c.data_type}${tagStr})`);
      }
      lines.push("");
    }

    if (emptyTableNames.length) {
      lines.push(`EMPTY TABLES (0 ROWS): ${emptyTableNames.sort().join(", ")}`);
      lines.push("");
    }

    const verifiedRelationships = [];
    const fkTuples = [];
    if (Array.isArray(schema.foreign_keys) && schema.foreign_keys.length) {
      for (const fk of schema.foreign_keys) {
        if (fk.table_name && fk.referenced_table) {
          const t1 = fk.table_name.toUpperCase();
          const t2 = fk.referenced_table.toUpperCase();
          const c1 = fk.column_name.toUpperCase();
          const c2 = fk.referenced_column.toUpperCase();
          relatedTables.add(t1);
          relatedTables.add(t2);
          fkTuples.push([t1, c1, t2, c2]);
          verifiedRelationships.push(`- ${t1}.${c1} relates to ${t2}.${c2}`);
        }
      }
    }

    if (!verifiedRelationships.length) {
      for (const [tUpper, tCols] of Object.entries(allTableCols)) {
        for (const cUpper of tCols) {
          if (cUpper.endsWith("_ID") || cUpper.endsWith("_CODE")) {
            for (const [targetT, targetCols] of Object.entries(allTableCols)) {
              if (targetT !== tUpper && targetCols.has(cUpper)) {
                relatedTables.add(tUpper);
                relatedTables.add(targetT);
                fkTuples.push([tUpper, cUpper, targetT, cUpper]);
                verifiedRelationships.push(`- ${tUpper}.${cUpper} relates to ${targetT}.${cUpper}`);
              }
            }
          }
        }
      }
    }

    if (verifiedRelationships.length) {
      lines.push("VERIFIED DATABASE RELATIONSHIPS (FOREIGN KEYS):");
      lines.push(...[...new Set(verifiedRelationships)].sort());
      lines.push("");
    }

    const independentTables = Object.keys(allTableCols).filter((t) => !relatedTables.has(t)).sort();
    if (independentTables.length) {
      lines.push("INDEPENDENT / COMPANY-WIDE TABLES (NO DIRECT FOREIGN KEYS):");
      lines.push(`- Tables: ${independentTables.join(", ")}`);
      lines.push("");
    }

    const activeTables = {};
    for (const t of sortedTables) {
      if ((t.row_count || 0) > 0) activeTables[t.name.toUpperCase()] = t;
    }

    return {
      schemaContext: lines.join("\n"),
      tableCols: allTableCols,
      schemaMetadata: {
        activeTables,
        allTableCols,
        categoricalMap,
        numericCols,
        foreignKeys: fkTuples,
      },
    };
  } catch {
    return {
      schemaContext: `Database Type: ${cType}. Schema unavailable.`,
      tableCols: {},
      schemaMetadata: {},
    };
  }
}

function analyzeIntentAndResolve(naturalLanguage, schemaMetadata, dialect) {
  const qLower = naturalLanguage.toLowerCase();
  const activeTables = schemaMetadata.activeTables || {};
  const numericCols = schemaMetadata.numericCols || [];
  const categoricalMap = schemaMetadata.categoricalMap || {};
  const fkList = schemaMetadata.foreignKeys || [];
  const allTableCols = schemaMetadata.allTableCols || {};

  const isSchemaQuestion =
    ["table", "tables", "schema", "schemas", "database", "structure", "columns"].some((w) => qLower.includes(w)) &&
    ["what", "which", "show", "list", "available", "exist", "all", "describe", "tell", "display"].some((w) => qLower.includes(w)) &&
    !["count", "sum", "average", "avg", "highest", "lowest", "calculate", "spent", "salary", "revenue", "price", "cost"].some((w) => qLower.includes(w));

  const ambiguousKeywords = ["best", "greatest", "top performer", "most successful", "worst", "lowest performer"];
  const hasAmbiguity = ambiguousKeywords.some((k) => new RegExp(`\\b${escapeRegex(k)}\\b`, "i").test(qLower));
  const metricsMentioned = numericCols.filter(
    ([, c]) =>
      qLower.includes(c.toLowerCase()) ||
      [c.toLowerCase().replace(/_/g, " "), "salary", "revenue", "profit", "budget", "spent", "score", "headcount", "cost", "margin", "amount", "price"].some((syn) =>
        qLower.includes(syn)
      )
  );

  if (hasAmbiguity && metricsMentioned.length === 0 && numericCols.length > 0) {
    const suggs = numericCols.slice(0, 6).map(([t, c]) => `- \`${t}.${c}\``);
    return {
      status: "AMBIGUOUS",
      message:
        `### 🎯 Direct Answer\nThe question is ambiguous because subjective terms like 'best' or 'greatest' require a specific metric.\n\n### 💡 Suggested Metrics\nPlease specify which metric you would like to evaluate, such as:\n${suggs.join("\n")}`,
      matched: [],
      guidance: "",
    };
  }

  const matched = [];
  for (const [valLower, entries] of Object.entries(categoricalMap)) {
    const pat = new RegExp(`\\b${escapeRegex(valLower)}\\b`, "i");
    if (pat.test(qLower)) {
      matched.push(...entries);
    }
  }

  if (!isSchemaQuestion && Object.keys(allTableCols).length > 0) {
    const tablePool = Object.keys(activeTables).length ? Object.keys(activeTables) : Object.keys(allTableCols);
    const allTableWords = new Set();
    for (const t of tablePool) {
      allTableWords.add(t.toLowerCase());
      allTableWords.add(t.toLowerCase().replace(/s$/, ""));
      for (const w of t.toLowerCase().split("_")) allTableWords.add(w);
    }
    const allColWords = new Set();
    for (const cols of Object.values(allTableCols)) {
      for (const c of cols) {
        allColWords.add(c.toLowerCase());
        for (const w of c.toLowerCase().split("_")) allColWords.add(w);
      }
    }
    const qWords = new Set(qLower.match(/\b[a-z]{3,}\b/g) || []);
    const matchedVals = new Set(matched.map((e) => e.value.toLowerCase()));
    const hasRelevantMatch = [...qWords].some((w) => allTableWords.has(w) || allColWords.has(w) || matchedVals.has(w));
    if (!hasRelevantMatch && matched.length === 0) {
      const topics = tablePool.slice(0, 8).map((t) => `- ${t.replace(/_/g, " ")}`);
      return {
        status: "UNRELATED",
        message:
          `### 🎯 Direct Answer\nThis question cannot be answered from the connected database. The database does not contain information to answer this question.\n\n### 💡 Available Topics\nBased on your database schema, you can query data related to:\n${topics.join("\n")}`,
        matched: [],
        guidance: "",
      };
    }
  }

  const guidance = [];
  if (isSchemaQuestion) {
    if (dialect === "MySQL") {
      guidance.push("- SCHEMA INTROSPECTION QUERY: Use SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE();");
    } else if (dialect === "PostgreSQL") {
      guidance.push("- SCHEMA INTROSPECTION QUERY: Use SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';");
    } else if (dialect === "Oracle SQL") {
      guidance.push("- SCHEMA INTROSPECTION QUERY: Use SELECT table_name FROM user_tables;");
    } else if (dialect === "SQLite") {
      guidance.push("- SCHEMA INTROSPECTION QUERY: Use SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';");
    }
  }

  if (matched.length) {
    guidance.push("DYNAMIC ENTITY RESOLUTION:");
    for (const m of matched) {
      guidance.push(`- Entity '${m.value}' was discovered in table ${m.table}, column ${m.column}.`);
      for (const [t1, c1, t2, c2] of fkList) {
        if (t1 === m.table) guidance.push(`  Relationship: ${t1}.${c1} relates to ${t2}.${c2}`);
        else if (t2 === m.table) guidance.push(`  Relationship: ${t2}.${c2} relates to ${t1}.${c1}`);
      }
      guidance.push(`  CRITICAL: Filter WHERE ${m.table}.${m.column} = '${m.value}'.`);
    }
  }

  return {
    status: "VALID",
    message: "",
    matched,
    guidance: guidance.join("\n"),
  };
}

function validateSqlBeforeExecution(sql, tableCols, dialect, matchedEntities = []) {
  if (!sql || !sql.trim()) {
    return { isValid: false, sanitized: "", error: "SQL query is empty." };
  }

  let sanitized = sql.trim().replace(/;+$/, "") + ";";
  const safety = inspectSqlSafety(sanitized);
  if (!safety.isSafe) {
    return { isValid: false, sanitized, error: `SECURITY VIOLATION BLOCKED: ${safety.reason}` };
  }

  if (/^\s*(SHOW\s+|DESCRIBE\s+|DESC\s+)/i.test(sanitized)) {
    return { isValid: true, sanitized, error: null };
  }

  if (dialect === "Oracle SQL") {
    sanitized = sanitized
      .replace(/\b(FROM|JOIN)\s+([a-zA-Z0-9_]+)\s+AS\s+([a-zA-Z0-9_]+)\b/gi, "$1 $2 $3")
      .replace(/\)\s*AS\s+([a-zA-Z0-9_]+)\b/gi, ") $1")
      .replace(/\bLIMIT\s+(\d+)\s*;?$/gi, "FETCH FIRST $1 ROWS ONLY;")
      .replace(/\bFETCH\s+FIRST\s+(\d+)\s+ROW\s+ONLY/gi, "FETCH FIRST $1 ROWS ONLY")
      .replace(/\bDESC\b(?!\s+NULLS)/gi, "DESC NULLS LAST");
  }

  if (matchedEntities && matchedEntities.length) {
    for (const m of matchedEntities) {
      const tbl = m.table.toUpperCase();
      if (!sanitized.toUpperCase().includes(tbl)) {
        return {
          isValid: false,
          sanitized,
          error: `The query is missing table '${tbl}'. Please JOIN table '${tbl}' and filter WHERE ${tbl}.${m.column} = '${m.value}'.`,
        };
      }
    }
  }

  if (tableCols && Object.keys(tableCols).length > 0) {
    const cteNames = new Set();
    const cteRe = /(?:\bWITH\s+|,)\s*([a-zA-Z0-9_]+)\s+AS\s*\(/gi;
    let m;
    while ((m = cteRe.exec(sanitized)) !== null) {
      cteNames.add(m[1].toUpperCase());
    }

    const activeSchemaTables = Object.keys(tableCols).filter((t) => !cteNames.has(t)).sort();
    const tableRe = /\b(?:FROM|JOIN)\s+([a-zA-Z0-9_.]+)(?:\s+(?:AS\s+)?([a-zA-Z0-9_]+))?/gi;
    const aliasToTable = {};
    const tablesInQuery = [];

    while ((m = tableRe.exec(sanitized)) !== null) {
      const tUpper = m[1].trim().replace(/;+$/, "").toUpperCase();
      const alias = m[2] ? m[2].toUpperCase() : null;
      const parts = tUpper.split(".");

      if (cteNames.has(tUpper)) continue;
      if (SYSTEM_CATALOG_TABLES.has(tUpper) || parts.some((p) => SYSTEM_CATALOG_TABLES.has(p)) || ["DUAL", "SELECT", "LATERAL"].includes(tUpper)) {
        if (alias && !["ON", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "CROSS", "SELECT", "SET"].includes(alias)) {
          aliasToTable[alias] = tUpper;
        }
        aliasToTable[tUpper] = tUpper;
        continue;
      }

      const matchedTbl = Object.keys(tableCols).find(
        (sTbl) => sTbl.toUpperCase() === tUpper || (parts.length > 1 && sTbl.toUpperCase() === parts[parts.length - 1])
      );
      if (!matchedTbl) {
        return {
          isValid: false,
          sanitized,
          error: `Table '${m[1]}' does not exist in the connected database schema. Available tables are: ${activeSchemaTables.join(", ")}.`,
        };
      }
      tablesInQuery.push(matchedTbl);
      if (alias && !["ON", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "CROSS"].includes(alias)) {
        aliasToTable[alias] = matchedTbl;
      }
      aliasToTable[matchedTbl] = matchedTbl;
    }

    const qualRe = /\b([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\b/g;
    while ((m = qualRe.exec(sanitized)) !== null) {
      const aliasUp = m[1].toUpperCase();
      const colUp = m[2].toUpperCase();
      if (aliasToTable[aliasUp]) {
        const targetTbl = aliasToTable[aliasUp];
        if (SYSTEM_CATALOG_TABLES.has(targetTbl) || targetTbl.split(".").some((p) => SYSTEM_CATALOG_TABLES.has(p))) {
          continue;
        }
        if (tableCols[targetTbl] && !tableCols[targetTbl].has(colUp)) {
          return {
            isValid: false,
            sanitized,
            error: `Column '${m[2]}' does not exist in table '${targetTbl}'. Available columns in '${targetTbl}' are: ${[...tableCols[targetTbl]].sort().join(", ")}.`,
          };
        }
      }
    }
  }

  return { isValid: true, sanitized, error: null };
}

function validateQueryResults(sql, columns, rows, naturalLanguage = "") {
  if (!rows || !rows.length || !columns || !columns.length) {
    return { ok: true, notes: "Query executed successfully; returned 0 rows matching criteria." };
  }
  if (naturalLanguage && rows.length <= 1) {
    const isMultiGroup = /\b(?:in\s+each|of\s+each|for\s+each|per\s+[a-zA-Z0-9_]+|for\s+every|by\s+[a-zA-Z0-9_]+|breakdown\s+by)\b/i.test(naturalLanguage);
    if (isMultiGroup && /\bJOIN\b/i.test(sql)) {
      return {
        ok: false,
        notes: "Multi-Group Result Anomaly: JOIN returned only 1 row for a multi-group breakdown. Query the primary table directly without joining secondary tables.",
      };
    }
  }
  if (rows.length === 1 && rows[0].every((c) => c === null || c === undefined)) {
    return { ok: false, notes: "Query returned NULL (0 rows matched the WHERE filter condition)." };
  }
  return { ok: true, notes: `Query returned ${rows.length} validated rows.` };
}

async function executeNaturalLanguageQuery(data, userId, { includeAll = null } = {}) {
  const canManageAll = includeAll !== null ? includeAll : await userHasPermissionById(userId, "access.manage");
  const dbConn = await getDatabase(data.database_id, { userId, includeAll: canManageAll });
  if (!dbConn) throw new HttpError(404, "Database not found");

  const user = await db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
  const companyId = dbConn.company_id || (user ? user.company_id : null);

  const nlSafety = inspectPromptInjection(data.natural_language);
  if (!nlSafety.isSafe) {
    const alert = await triggerSecurityIncident({
      userId,
      companyId,
      naturalLanguage: data.natural_language,
      attemptedSql: null,
      violationType: nlSafety.violationType || "PROMPT_INJECTION",
      reason: nlSafety.reason || "Prompt injection or destructive instruction detected.",
      source: "Analytics Workspace (NLP Prompt)",
    });
    const rec = await db.queryOne(
      `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, explanation, status, error_message, tokens_used, conversation_id, result_columns, result_rows, row_count)
       VALUES ($1, $2, $3, $4, NULL, $5, 'failed', $6, 0, $7, $8, $9, 0)
       RETURNING *`,
      [
        userId,
        companyId,
        data.database_id,
        data.natural_language,
        "Execution blocked by security guardrails.",
        `SECURITY VIOLATION BLOCKED: ${nlSafety.reason}`,
        data.conversation_id ?? null,
        JSON.stringify([]),
        JSON.stringify([]),
      ]
    );
    return formatQueryResponse(rec, true, alert);
  }

  const cType = dbConn.type || dbConn.connection_type || "postgresql";
  const { schemaContext, tableCols, schemaMetadata } = await getSchemaContext(dbConn);
  const dialect = llmService.getDbDialect(cType);

  const intent = analyzeIntentAndResolve(data.natural_language, schemaMetadata, dialect);
  if (intent.status === "UNRELATED" || intent.status === "AMBIGUOUS") {
    const rec = await db.queryOne(
      `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, explanation, status, tokens_used, conversation_id, result_columns, result_rows, row_count)
       VALUES ($1, $2, $3, $4, NULL, $5, 'completed', 10, $6, $7, $8, 0)
       RETURNING *`,
      [
        userId,
        companyId,
        data.database_id,
        data.natural_language,
        intent.message,
        data.conversation_id ?? null,
        JSON.stringify([]),
        JSON.stringify([]),
      ]
    );
    return formatQueryResponse(rec);
  }

  let promptNl = `Write a single executable ${dialect} query strictly inside a \`\`\`sql ... \`\`\` code block to retrieve data for:\n${data.natural_language}`;
  if (intent.guidance) promptNl += `\n\n${intent.guidance}`;

  let { sql, explanation, tokens: tokensUsed } = await llmService.generateSql(promptNl, schemaContext, cType);
  if (!sql || sql.trim() === ";") {
    sql = dialect === "Oracle SQL" ? "SELECT 1 FROM DUAL WHERE 1=0;" : "SELECT 1 WHERE 1=0;";
    explanation = "Could not generate a valid SQL query from your question. Try rephrasing or specifying the entity name.";
  }

  for (let i = 0; i < 3; i += 1) {
    const val = validateSqlBeforeExecution(sql, tableCols, dialect, intent.matched);
    if (val.isValid) {
      sql = val.sanitized;
      break;
    }
    const fixed = await llmService.fixSql(promptNl, sql, val.error, schemaContext, cType);
    sql = fixed.sql;
    explanation = fixed.explanation;
    tokensUsed = (tokensUsed || 0) + (fixed.tokens || 0);
  }

  let queryRecord = await db.queryOne(
    `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, explanation, status, tokens_used, conversation_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'executing', $7, $8)
     RETURNING *`,
    [userId, companyId, data.database_id, data.natural_language, sql, explanation, tokensUsed || 0, data.conversation_id ?? null]
  );

  const maxRetries = 3;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const val = validateSqlBeforeExecution(sql, tableCols, dialect, intent.matched);
      if (!val.isValid) {
        if ((val.error || "").includes("SECURITY VIOLATION BLOCKED")) {
          const sqlSafety = inspectSqlSafety(val.sanitized || sql);
          const alert = await triggerSecurityIncident({
            userId,
            companyId,
            naturalLanguage: data.natural_language,
            attemptedSql: val.sanitized || sql,
            violationType: sqlSafety.violationType || "DESTRUCTIVE_SQL",
            reason: sqlSafety.reason || "Prohibited SQL operation detected.",
            source: "Analytics Workspace (Generated SQL)",
          });
          queryRecord = await db.queryOne(
            "UPDATE queries SET status = 'failed', error_message = $1, updated_at = $2 WHERE id = $3 RETURNING *",
            [val.error, new Date().toISOString(), queryRecord.id]
          );
          return formatQueryResponse(queryRecord, true, alert);
        }
        if (attempt < maxRetries) {
          const fixed = await llmService.fixSql(promptNl, sql, val.error, schemaContext, cType);
          sql = fixed.sql;
          explanation = fixed.explanation;
          tokensUsed = (tokensUsed || 0) + (fixed.tokens || 0);
          continue;
        }
        throw new Error(`SQL Validation Error: ${val.error}`);
      }

      const execSql = val.sanitized;
      const connector = await getConnector(dbConn);
      const start = Date.now();
      const rawResults = await connector.executeQuery(execSql);
      const elapsed = Date.now() - start;

      const columns = rawResults.columns || [];
      const rows = serializeRows(rawResults.rows || []);
      const rowCount = rows.length;

      const resVal = validateQueryResults(execSql, columns, rows, data.natural_language);
      if (!resVal.ok && attempt < maxRetries) {
        const fixed = await llmService.fixSql(promptNl, execSql, resVal.notes, schemaContext, cType);
        sql = fixed.sql;
        explanation = fixed.explanation;
        tokensUsed = (tokensUsed || 0) + (fixed.tokens || 0);
        continue;
      }

      const summary = await llmService.synthesizeDataSummary(data.natural_language, execSql, columns, rows);
      queryRecord = await db.queryOne(
        `UPDATE queries
         SET status = 'completed', generated_sql = $1, explanation = $2, result_columns = $3,
             result_rows = $4, row_count = $5, execution_time_ms = $6, tokens_used = $7, updated_at = $8
         WHERE id = $9 RETURNING *`,
        [
          execSql,
          summary || explanation,
          JSON.stringify(columns),
          JSON.stringify(rows.slice(0, 1000)),
          rowCount,
          elapsed,
          tokensUsed || 0,
          new Date().toISOString(),
          queryRecord.id,
        ]
      );
      break;
    } catch (err) {
      if (attempt < maxRetries) {
        const fixed = await llmService.fixSql(promptNl, sql, err.message, schemaContext, cType);
        sql = fixed.sql;
        explanation = fixed.explanation;
        tokensUsed = (tokensUsed || 0) + (fixed.tokens || 0);
        if (sql.startsWith("ERROR:")) {
          queryRecord = await db.queryOne(
            "UPDATE queries SET status = 'failed', error_message = $1, generated_sql = $2, updated_at = $3 WHERE id = $4 RETURNING *",
            [friendlyError(err.message), sql, new Date().toISOString(), queryRecord.id]
          );
          break;
        }
      } else {
        queryRecord = await db.queryOne(
          "UPDATE queries SET status = 'failed', error_message = $1, generated_sql = $2, tokens_used = $3, updated_at = $4 WHERE id = $5 RETURNING *",
          [friendlyError(err.message), sql, tokensUsed || 0, new Date().toISOString(), queryRecord.id]
        );
        break;
      }
    }
  }

  return formatQueryResponse(queryRecord);
}

async function executeRawSql(data, userId) {
  const canManageAll = await userHasPermissionById(userId, "access.manage");
  const dbConn = await getDatabase(data.database_id, { userId, includeAll: canManageAll });
  if (!dbConn) throw new HttpError(404, "Database not found");

  const user = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
  const companyId = dbConn.company_id || (user ? user.company_id : null);

  const sqlSafety = inspectSqlSafety(data.sql);
  if (!sqlSafety.isSafe) {
    const alert = await triggerSecurityIncident({
      userId,
      companyId,
      naturalLanguage: `Execute raw SQL: ${data.sql.slice(0, 100)}`,
      attemptedSql: data.sql,
      violationType: sqlSafety.violationType || "DESTRUCTIVE_SQL",
      reason: sqlSafety.reason || "Destructive or prohibited SQL operation detected.",
      source: "API / Raw SQL Execution",
    });
    const rec = await db.queryOne(
      `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, status, error_message)
       VALUES ($1, $2, $3, $4, $5, 'failed', $6) RETURNING *`,
      [
        userId,
        companyId,
        data.database_id,
        `Execute raw SQL: ${data.sql.slice(0, 100)}`,
        data.sql,
        `SECURITY VIOLATION BLOCKED: ${sqlSafety.reason}`,
      ]
    );
    return formatQueryResponse(rec, true, alert);
  }

  let rec = await db.queryOne(
    `INSERT INTO queries (user_id, company_id, database_id, natural_language, generated_sql, status)
     VALUES ($1, $2, $3, $4, $5, 'executing') RETURNING *`,
    [userId, companyId, data.database_id, `Execute raw SQL: ${data.sql.slice(0, 100)}`, data.sql]
  );

  try {
    const connector = await getConnector(dbConn);
    const start = Date.now();
    const rawResults = await connector.executeQuery(data.sql);
    const elapsed = Date.now() - start;
    const columns = rawResults.columns || [];
    const rows = serializeRows(rawResults.rows || []);

    rec = await db.queryOne(
      `UPDATE queries
       SET status = 'completed', result_columns = $1, result_rows = $2, row_count = $3, execution_time_ms = $4, updated_at = $5
       WHERE id = $6 RETURNING *`,
      [JSON.stringify(columns), JSON.stringify(rows.slice(0, 1000)), rows.length, elapsed, new Date().toISOString(), rec.id]
    );
  } catch (err) {
    rec = await db.queryOne(
      "UPDATE queries SET status = 'failed', error_message = $1, updated_at = $2 WHERE id = $3 RETURNING *",
      [friendlyError(err.message), new Date().toISOString(), rec.id]
    );
  }

  return formatQueryResponse(rec);
}

async function followUpQuery(queryId, data, userId) {
  const parent = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!parent) throw new HttpError(404, "Query not found");

  const fullContext = `Previous question: ${parent.natural_language}\nPrevious SQL: ${parent.generated_sql}\nFollow-up: ${data.natural_language}`;
  const result = await executeNaturalLanguageQuery(
    { database_id: parent.database_id, natural_language: fullContext, conversation_id: parent.conversation_id },
    userId
  );
  await db.query("UPDATE queries SET parent_query_id = $1 WHERE id = $2", [queryId, result.id]);
  result.parent_query_id = queryId;
  return result;
}

async function listQueries(userId, page = 1, perPage = 20, databaseId = null, status = null) {
  const conditions = ["user_id = $1"];
  const params = [userId];
  const pushParam = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (databaseId) conditions.push(`database_id = ${pushParam(databaseId)}`);
  if (status) conditions.push(`status = ${pushParam(status)}`);

  const whereClause = `WHERE ${conditions.join(" AND ")}`;
  const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM queries ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const offset = (page - 1) * perPage;

  const limitRef = pushParam(perPage);
  const offsetRef = pushParam(offset);
  const res = await db.query(
    `SELECT * FROM queries ${whereClause} ORDER BY created_at DESC LIMIT ${limitRef} OFFSET ${offsetRef}`,
    params
  );

  return {
    queries: res.rows.map((q) => formatQueryResponse(q)),
    total,
    pages,
  };
}

async function getQuery(queryId, userId) {
  const q = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!q) throw new HttpError(404, "Query not found");
  return formatQueryResponse(q);
}

async function cancelQuery(queryId, userId) {
  const q = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!q) throw new HttpError(404, "Query not found");
  if (["pending", "executing"].includes(q.status)) {
    await db.query("UPDATE queries SET status = 'cancelled', updated_at = $1 WHERE id = $2", [
      new Date().toISOString(),
      queryId,
    ]);
    return true;
  }
  return false;
}

async function explainQuery(queryId, userId) {
  const q = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!q) throw new HttpError(404, "Query not found");
  const sql = q.generated_sql || "";
  const explanation = q.explanation || (await llmService.explainSql(sql, q.natural_language));
  return { explanation, generated_sql: sql };
}

async function optimizeQuery(queryId, userId) {
  const q = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!q) throw new HttpError(404, "Query not found");
  const suggestions = await llmService.optimizeQuery(q.generated_sql || "");
  return { suggestions };
}

async function visualizeQuery(queryId, userId) {
  const q = await db.queryOne("SELECT * FROM queries WHERE id = $1 AND user_id = $2", [queryId, userId]);
  if (!q) throw new HttpError(404, "Query not found");
  return { visualizations: getVisualizationSuggestions(q) };
}

async function getSuggestions(userId, q) {
  const like = `${q.toLowerCase()}%`;
  const qRes = await db.query(
    `SELECT DISTINCT natural_language
     FROM queries
     WHERE user_id = $1 AND LOWER(natural_language) LIKE $2 AND status = 'completed'
     LIMIT 8`,
    [userId, like]
  );
  const results = qRes.rows.map((r) => r.natural_language);
  const tRes = await db.query(
    `SELECT natural_language
     FROM query_templates
     WHERE user_id = $1 AND LOWER(natural_language) LIKE $2
     LIMIT 3`,
    [userId, like]
  );
  for (const r of tRes.rows) {
    if (!results.includes(r.natural_language)) results.push(r.natural_language);
  }
  return results.slice(0, 10);
}

module.exports = {
  executeNaturalLanguageQuery,
  executeRawSql,
  followUpQuery,
  listQueries,
  getQuery,
  cancelQuery,
  explainQuery,
  optimizeQuery,
  visualizeQuery,
  getSuggestions,
};
