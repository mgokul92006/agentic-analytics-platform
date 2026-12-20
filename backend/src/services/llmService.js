const fs = require("fs");
const { settings } = require("../config/env");

class LLMService {
  get useMock() {
    return Boolean(settings.LLM_USE_MOCK) || String(settings.LLM_PROVIDER || "auto").toLowerCase() === "mock";
  }

  get modelName() {
    return this.resolveProvider().model;
  }

  _getLocalProviderConfig() {
    let rawUrl = settings.VLLM_API_URL || "http://localhost:11434/v1";
    if ((rawUrl.includes("localhost:11434") || rawUrl.includes("127.0.0.1:11434")) && fs.existsSync("/.dockerenv")) {
      rawUrl = rawUrl.replace("localhost:11434", "ollama:11434").replace("127.0.0.1:11434", "ollama:11434");
    }
    return {
      provider: "local",
      baseUrl: rawUrl.replace(/\/+$/, ""),
      apiKey: settings.VLLM_API_KEY || "",
      model: settings.LLM_MODEL || "qwen2.5-coder:3b",
      headers: {},
      timeoutMs: 120000,
    };
  }

  getProviderChain() {
    if (this.useMock) {
      return [{ provider: "mock", baseUrl: "", apiKey: "", model: "mock", headers: {}, timeoutMs: 5000 }];
    }

    const providerOverride = String(settings.LLM_PROVIDER || "auto").toLowerCase().trim();
    const chain = [];
    const seen = new Set();

    const addConfig = (cfg) => {
      if (cfg && !seen.has(cfg.provider)) {
        chain.push(cfg);
        seen.add(cfg.provider);
      }
    };

    const openrouterKey = (settings.OPENROUTER_API_KEY || "").trim();
    if (openrouterKey) {
      addConfig({
        provider: "openrouter",
        baseUrl: (settings.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
        apiKey: openrouterKey,
        model: settings.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct",
        headers: {
          "HTTP-Referer": settings.OPENROUTER_SITE_URL || "http://localhost:3000",
          "X-Title": settings.OPENROUTER_APP_NAME || "Data-Analyzer",
        },
        timeoutMs: 120000,
      });
    }

    const groqKey = (settings.GROQ_API_KEY || "").trim();
    const grokKey = (settings.GROK_API_KEY || "").trim() || (settings.XAI_API_KEY || "").trim();
    if (groqKey || (grokKey && grokKey.startsWith("gsk_"))) {
      addConfig({
        provider: "groq",
        baseUrl: (settings.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
        apiKey: groqKey || grokKey,
        model: settings.GROQ_MODEL || "openai/gpt-oss-120b",
        headers: {},
        timeoutMs: 120000,
      });
    } else if (grokKey) {
      addConfig({
        provider: "grok",
        baseUrl: (settings.GROK_BASE_URL || "https://api.x.ai/v1").replace(/\/+$/, ""),
        apiKey: grokKey,
        model: settings.GROK_MODEL || "grok-2-latest",
        headers: {},
        timeoutMs: 120000,
      });
    }

    const proxyUrl = (settings.LOCAL_PROXY_URL || "").trim();
    if (proxyUrl) {
      let rawProxy = proxyUrl;
      if ((rawProxy.includes("localhost") || rawProxy.includes("127.0.0.1")) && fs.existsSync("/.dockerenv")) {
        rawProxy = rawProxy.replace("localhost", "host.docker.internal").replace("127.0.0.1", "host.docker.internal");
      }
      addConfig({
        provider: "local_proxy",
        baseUrl: rawProxy.replace(/\/+$/, ""),
        apiKey: (settings.LOCAL_PROXY_API_KEY || "").trim(),
        model: (settings.LOCAL_PROXY_MODEL || "").trim() || settings.LLM_MODEL || "qwen2.5-coder:3b",
        headers: {},
        timeoutMs: 120000,
      });
    }

    const openaiKey = (settings.OPENAI_API_KEY || "").trim();
    if (openaiKey) {
      addConfig({
        provider: "openai",
        baseUrl: (settings.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
        apiKey: openaiKey,
        model: settings.OPENAI_MODEL || "gpt-4o-mini",
        headers: {},
        timeoutMs: 120000,
      });
    }

    addConfig(this._getLocalProviderConfig());

    if (providerOverride && !["auto", "mock"].includes(providerOverride)) {
      const idx = chain.findIndex((c) => c.provider === providerOverride);
      if (idx > 0) {
        const [picked] = chain.splice(idx, 1);
        chain.unshift(picked);
      }
    }

    return chain;
  }

  resolveProvider() {
    const chain = this.getProviderChain();
    return chain[0] || this._getLocalProviderConfig();
  }

  getProviderInfo() {
    const chain = this.getProviderChain();
    const primary = chain[0] || this._getLocalProviderConfig();
    return {
      active_provider: primary.provider,
      model: primary.model,
      base_url: primary.baseUrl,
      has_api_key: Boolean(primary.apiKey),
      fallback_provider: "local",
      fallback_chain: chain.map((c) => `${c.provider} (${c.model})`),
      total_providers_available: chain.length,
      local_model: settings.LLM_MODEL || "qwen2.5-coder:3b",
      local_url: settings.VLLM_API_URL || "http://localhost:11434/v1",
      is_mock: this.useMock,
    };
  }

  async _executeChatCompletion(config, messages, temperature = 0.1, maxTokens = 1024) {
    if (!config.baseUrl) return null;
    try {
      const headers = {
        "Content-Type": "application/json",
        ...(config.headers || {}),
      };
      if (config.apiKey && config.apiKey !== "not-needed") {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }

      const resp = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: config.model,
          messages,
          temperature,
          max_tokens: maxTokens,
        }),
        signal: AbortSignal.timeout(config.timeoutMs || 15000),
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      return data?.choices?.[0]?.message?.content?.trim() || null;
    } catch (err) {
      console.warn(`[LLM] Provider '${config.provider}' (${config.model}) failed: ${err.message}`);
      return null;
    }
  }

  async callLlm(messages, temperature = 0.1, maxTokens = 1024) {
    if (this.useMock) return null;
    const chain = this.getProviderChain();
    for (let i = 0; i < chain.length; i += 1) {
      const config = chain[i];
      const content = await this._executeChatCompletion(config, messages, temperature, maxTokens);
      if (content !== null) return content;
    }
    return null;
  }

  getDbDialect(connectionType) {
    const map = {
      postgresql: "PostgreSQL",
      mysql: "MySQL",
      mariadb: "MySQL",
      mssql: "T-SQL",
      sqlserver: "T-SQL",
      oracle: "Oracle SQL",
      mongodb: "MongoDB Query",
      sqlite: "SQLite",
    };
    return map[connectionType] || "SQL";
  }

  _buildSchemaPrompt(schemaContext, dialect) {
    let dialectRules = "";
    if (dialect === "Oracle SQL") {
      dialectRules = `
- ORACLE SQL SYNTAX RULES:
  * NEVER use the 'AS' keyword for table aliases.
  * NEVER use LIMIT. Use 'FETCH FIRST n ROWS ONLY'.
  * Always add 'NULLS LAST' when ordering descending.
  * String concatenation uses ||.`;
    } else if (dialect === "T-SQL") {
      dialectRules = `
- SQL SERVER SYNTAX RULES:
  * Use 'SELECT TOP n' instead of LIMIT.
  * String concatenation uses +.`;
    } else if (dialect === "PostgreSQL") {
      dialectRules = `
- POSTGRESQL SYNTAX RULES:
  * Use LIMIT n to limit rows.
  * For table listing use: SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';`;
    } else if (dialect === "MySQL") {
      dialectRules = `
- MYSQL SYNTAX RULES:
  * String concatenation uses CONCAT(). Use LIMIT n.
  * For table listing use: SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE();`;
    } else if (dialect === "SQLite") {
      dialectRules = `
- SQLITE SYNTAX RULES:
  * String concatenation uses ||. Use LIMIT n.
  * For table listing use: SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';`;
    }

    return `You are an expert SQL engineer. Given a database schema and a natural language user question, generate a single valid ${dialect} query that accurately answers the user's EXACT question.

DATABASE CONTEXT AND SCHEMA:
${schemaContext}

## SQL GENERATION PRINCIPLES:
1. ONLY USE VERIFIED REAL SCHEMA TABLES & COLUMNS from the schema context above.
2. GROUP AGGREGATIONS ('in each', 'per', 'by', 'for every') MUST use GROUP BY and return all distinct groups (never LIMIT 1).
3. MINIMAL JOINS: if one table contains both the grouping column and metric, query it directly without unnecessary joins.
4. ENTITY IDENTIFICATION: always include the primary name/label column when asking 'Which <entity>'.
5. PREVENT ROW MULTIPLICATION: aggregate child tables in separate CTEs before joining.
6. TEMPORAL INTEGRITY: when year and quarter columns exist separately, always group by BOTH year and quarter.
7. DIALECT COMPLIANCE:${dialectRules}
8. OUTPUT FORMAT: Provide ONLY the single executable ${dialect} query enclosed strictly inside a \`\`\`sql ... \`\`\` block.`;
  }

  fixupSql(raw, dialect = "") {
    if (!raw || !raw.trim()) return "";
    const trimmed = raw.trim();
    const fenceMatch = trimmed.match(/```(?:sql|json)?\s*([\s\S]*?)\s*```/i);
    let sql = "";
    if (fenceMatch) {
      sql = fenceMatch[1].trim();
    } else {
      const kwMatch = trimmed.match(/\b(WITH\s+[a-zA-Z0-9_]+\s+AS|SELECT\b|SHOW\b|DESCRIBE\b)[\s\S]*/i);
      sql = kwMatch ? kwMatch[0].trim() : "";
    }
    if (!sql) return "";
    if (sql.includes(";")) {
      const parts = sql.split(";").map((p) => p.trim()).filter(Boolean);
      sql = parts[0] || "";
    }
    sql = sql.replace(/\n+/g, "\n").trim().replace(/;+$/, "") + ";";
    if (dialect === "Oracle SQL") {
      sql = sql.replace(/\b(FROM|JOIN)\s+([a-zA-Z0-9_]+)\s+AS\s+([a-zA-Z0-9_]+)\b/gi, "$1 $2 $3");
      sql = sql.replace(/\bLIMIT\s+(\d+)\s*;?$/gi, "FETCH FIRST $1 ROWS ONLY;");
      sql = sql.replace(/\bFETCH\s+FIRST\s+(\d+)\s+ROW\s+ONLY/gi, "FETCH FIRST $1 ROWS ONLY");
      sql = sql.replace(/\bDESC\b(?!\s+NULLS)/gi, "DESC NULLS LAST");
    }
    return sql;
  }

  estimateTokens(nl, sql) {
    return String(nl || "").split(/\s+/).filter(Boolean).length * 3 + String(sql || "").split(/\s+/).filter(Boolean).length * 2;
  }

  async generateSql(naturalLanguage, schemaContext, connectionType) {
    const dialect = this.getDbDialect(connectionType);
    const systemPrompt = this._buildSchemaPrompt(schemaContext, dialect);
    const raw = await this.callLlm(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: naturalLanguage },
      ],
      0.1
    );

    if (!raw || raw.trim().startsWith("ERROR:")) {
      return {
        sql: "",
        explanation: "The AI model was unable to generate a SQL query for this question.",
        tokens: 0,
      };
    }

    const rawTrimmed = raw.trim();
    if (rawTrimmed.startsWith("UNRELATED:")) {
      const msg = rawTrimmed.slice("UNRELATED:".length).trim();
      return { sql: "UNRELATED", explanation: msg, tokens: this.estimateTokens(naturalLanguage, msg) };
    }
    if (rawTrimmed.startsWith("AMBIGUOUS:")) {
      const msg = rawTrimmed.slice("AMBIGUOUS:".length).trim();
      return { sql: "AMBIGUOUS", explanation: msg, tokens: this.estimateTokens(naturalLanguage, msg) };
    }

    const sql = this.fixupSql(raw, dialect);
    const tokens = this.estimateTokens(naturalLanguage, sql);
    const expRaw = await this.callLlm(
      [
        { role: "system", content: "You are a database assistant. Explain what the following SQL query does in 1-2 concise, clear sentences." },
        { role: "user", content: `User question: ${naturalLanguage}\nGenerated SQL:\n${sql}` },
      ],
      0.1,
      256
    );
    const explanation = expRaw ? expRaw.trim() : `Executes query for: ${naturalLanguage}`;
    return { sql, explanation, tokens };
  }

  async fixSql(naturalLanguage, sql, error, schemaContext, connectionType) {
    const dialect = this.getDbDialect(connectionType);
    const systemPrompt = this._buildSchemaPrompt(schemaContext, dialect);
    const fixPrompt =
      `The following ${dialect} query failed validation or execution.\n\n` +
      `User Question: ${naturalLanguage}\n\nPrevious SQL:\n${sql}\n\nError Diagnostic:\n${error}\n\n` +
      `Regenerate ONLY the corrected raw SQL query strictly inside a \`\`\`sql ... \`\`\` block using verified schema tables and columns.`;

    const raw = await this.callLlm(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: fixPrompt },
      ],
      0.1
    );

    if (!raw || raw.trim().startsWith("ERROR:")) {
      return { sql, explanation: `Query execution failed: ${error}`, tokens: 0 };
    }

    const fixedSql = this.fixupSql(raw, dialect);
    const tokens = this.estimateTokens(naturalLanguage, fixedSql);
    const expRaw = await this.callLlm(
      [
        { role: "system", content: "Explain briefly in 1-2 sentences what correction was made to fix the query error." },
        { role: "user", content: `Question: ${naturalLanguage}\nFixed SQL:\n${fixedSql}\nPrevious Error:\n${error}` },
      ],
      0.1,
      256
    );
    return {
      sql: fixedSql,
      explanation: expRaw ? expRaw.trim() : `Corrected SQL to resolve: ${error}`,
      tokens,
    };
  }

  async explainSql(sql, naturalLanguage) {
    const raw = await this.callLlm(
      [
        { role: "system", content: "You are a database assistant. Explain what the SQL query does in 1-2 concise sentences." },
        { role: "user", content: `Question: ${naturalLanguage}\nSQL:\n${sql}` },
      ],
      0.1,
      256
    );
    return raw ? raw.trim() : "Executes the specified SQL query.";
  }

  async optimizeQuery(sql) {
    const raw = await this.callLlm(
      [
        {
          role: "system",
          content:
            "You are a database performance expert. Analyze the SQL query and return ONLY a valid JSON array of objects with keys: 'type' (string), 'description' (string), 'impact' ('high'|'medium'|'low').",
        },
        { role: "user", content: `Analyze and optimize this SQL query:\n${sql}` },
      ],
      0.1,
      512
    );
    if (raw) {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // fallback below
      }
    }
    return [
      {
        type: "general",
        description: "Ensure appropriate indexes exist on filtered and joined columns.",
        impact: "medium",
      },
    ];
  }

  suggestVisualizations(columns = [], rows = [], naturalLanguage = "") {
    if (!columns.length || !rows || !rows.length) {
      return [{ type: "table", title: "Data Table", config: {} }];
    }

    const rowCount = rows.length;
    const isColNumeric = (idx) => {
      let numCount = 0;
      const sample = rows.slice(0, 20);
      for (const r of sample) {
        if (idx < r.length && r[idx] !== null && r[idx] !== undefined && r[idx] !== "") {
          if (!Number.isNaN(Number(r[idx]))) numCount += 1;
        }
      }
      return numCount >= Math.min(sample.length, 1);
    };

    const numIndices = [];
    const textIndices = [];
    for (let i = 0; i < columns.length; i += 1) {
      if (isColNumeric(i)) numIndices.push(i);
      else textIndices.push(i);
    }

    const titleCase = (s) => String(s).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

    if (rowCount === 1 && columns.length === 1 && numIndices.length === 1) {
      return [
        { type: "kpi", title: titleCase(columns[0]), config: { metric: columns[0] } },
        { type: "table", title: "Data Table", config: {} },
      ];
    }

    if (rowCount === 1 && numIndices.length && textIndices.length) {
      const dimCol = columns[textIndices[0]];
      const metricCol = columns[numIndices[0]];
      return [
        { type: "bar_chart", title: `${titleCase(metricCol)} by ${titleCase(dimCol)}`, config: { x: dimCol, y: metricCol } },
        { type: "table", title: "Data Table", config: {} },
      ];
    }

    if (rowCount === 1 || !numIndices.length) {
      return [{ type: "table", title: rowCount === 1 ? "Record Details" : "Data Table", config: {} }];
    }

    const metricCol = columns[numIndices[0]];
    const dimCol = textIndices.length ? columns[textIndices[0]] : columns[0];
    const isTimeSeries = /(date|time|month|quarter|year|day)/i.test(dimCol);
    const yLabel = titleCase(metricCol);
    const xLabel = titleCase(dimCol);
    const nlLower = String(naturalLanguage || "").toLowerCase();

    const wantsLine = ["line chart", "line graph", "trend", "over time", "timeline", "monthly", "yearly", "daily"].some((w) => nlLower.includes(w));
    const wantsArea = ["area chart", "area graph", "area plot"].some((w) => nlLower.includes(w));
    const wantsPie = ["pie chart", "donut", "distribution", "share", "proportion", "percentage", "breakdown"].some((w) => nlLower.includes(w));

    const suggestions = [];
    if (wantsLine) {
      suggestions.push({ type: "line_chart", title: `${yLabel} Trend by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: isTimeSeries ? "asc" : "none" } });
      suggestions.push({ type: "bar_chart", title: `${yLabel} by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: "desc" } });
    } else if (wantsArea) {
      suggestions.push({ type: "area_chart", title: `${yLabel} Area by ${xLabel}`, config: { x: dimCol, y: metricCol } });
      suggestions.push({ type: "line_chart", title: `${yLabel} Trend by ${xLabel}`, config: { x: dimCol, y: metricCol } });
    } else if (wantsPie && rowCount <= 10) {
      suggestions.push({ type: "pie_chart", title: `${yLabel} Distribution by ${xLabel}`, config: { label: dimCol, value: metricCol } });
      suggestions.push({ type: "bar_chart", title: `${yLabel} by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: "desc" } });
    } else if (isTimeSeries) {
      suggestions.push({ type: "line_chart", title: `${yLabel} Trend by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: "asc" } });
      suggestions.push({ type: "area_chart", title: `${yLabel} Area by ${xLabel}`, config: { x: dimCol, y: metricCol } });
      suggestions.push({ type: "bar_chart", title: `${yLabel} by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: "desc" } });
    } else {
      suggestions.push({ type: "bar_chart", title: `${yLabel} by ${xLabel}`, config: { x: dimCol, y: metricCol, sort: "desc" } });
      if (rowCount <= 10) {
        suggestions.push({ type: "pie_chart", title: `${yLabel} Distribution by ${xLabel}`, config: { label: dimCol, value: metricCol } });
      }
    }
    suggestions.push({ type: "table", title: "Data Table", config: {} });
    return suggestions;
  }

  async synthesizeDataSummary(naturalLanguage, sql, columns, rows) {
    if (!rows || !rows.length || !columns || !columns.length) {
      return `Query executed successfully, but returned 0 rows for question: '${naturalLanguage}'.`;
    }
    const sampleRows = rows.slice(0, 20).map((r) => JSON.stringify(r)).join("\n");
    const dataPreview = `Columns: ${columns.join(", ")}\nTotal Rows: ${rows.length}\nResults Sample:\n${sampleRows}`;

    const summary = await this.callLlm(
      [
        {
          role: "system",
          content:
            "You are the final answer extraction engine for an AI Analytics system. Answer the user's question concisely using ONLY the validated SQL result. Format with ### Direct Answer and ### Key Calculated Values.",
        },
        {
          role: "user",
          content: `User Request: ${naturalLanguage}\n\nExecuted SQL Query:\n${sql}\n\nDatabase Results Data:\n${dataPreview}\n\nExtract and provide the exact answer:`,
        },
      ],
      0.1,
      700
    );
    return summary ? summary.trim() : `Query executed successfully (${rows.length} rows returned).`;
  }

  _extractSchemaDetails(schemaContext) {
    const tables = {};
    for (const rawLine of String(schemaContext || "").split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(/^Table:\s*([^\s\[]+)\s*\[(.*)\]/);
      if (m) {
        const tableName = m[1].trim();
        const cols = m[2].split(",").map((c) => c.split("(")[0].trim()).filter(Boolean);
        tables[tableName] = cols;
      } else {
        const m2 = line.match(/^Table:\s*([^\s\[]+)/);
        if (m2) tables[m2[1].trim()] = [];
      }
    }
    return tables;
  }

  analyzeIntentAndClarify(naturalLanguage, schemaContext) {
    if (!schemaContext || !schemaContext.trim()) return { status: "direct" };
    const promptClean = naturalLanguage.trim().toLowerCase();
    const schemaTables = this._extractSchemaDetails(schemaContext);
    const allTableNames = Object.keys(schemaTables);
    const allColumns = Object.values(schemaTables).flat().map((c) => c.toLowerCase());

    const isSchemaPrompt =
      ["table", "tables", "schema", "schemas", "database", "structure", "entities"].some((kw) => promptClean.includes(kw)) &&
      ["what", "which", "show", "list", "available", "exist", "all", "describe", "tell", "display", "see"].some((kw) => promptClean.includes(kw)) &&
      !["count", "sum", "average", "avg", "highest", "lowest", "calculate", "spent", "salary", "revenue", "price", "cost"].some((kw) => promptClean.includes(kw));

    if (isSchemaPrompt && allTableNames.length) {
      const formattedTables = allTableNames
        .map((t) => `- **\`${t}\`** (${(schemaTables[t] || []).length} columns)`)
        .join("\n");
      return {
        status: "clarify",
        message: `Here are the tables available in your connected database:\n\n${formattedTables}\n\nSelect an option below to explore any table or ask a specific question:`,
        options: allTableNames.slice(0, 6).map((t) => ({
          id: `explore_${t.toLowerCase()}`,
          label: `📊 Explore ${t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
          prompt: `Show summary and top 10 records from ${t}`,
          description: `Inspect sample records and columns in ${t}`,
          icon: "📊",
        })),
      };
    }

    const words = (promptClean.match(/\b[a-z]{3,}\b/g) || []);
    if (promptClean.split(/\s+/).length <= 3 && allTableNames.length) {
      const matchesTable = allTableNames.some((t) => t.toLowerCase().includes(promptClean) || words.some((w) => t.toLowerCase().includes(w)));
      const matchesCol = allColumns.some((c) => c.includes(promptClean) || words.some((w) => c.includes(w)));
      const hasAction = ["count", "show", "find", "get", "list", "select", "which", "what", "how", "top", "best", "total"].some((kw) =>
        promptClean.includes(kw)
      );
      if (!matchesTable && !matchesCol && !hasAction) {
        const tableListStr = allTableNames.slice(0, 8).map((t) => `\`${t}\``).join(", ");
        return {
          status: "unrelated",
          message: `I searched your connected database, but couldn't find data matching '${naturalLanguage}'.\n\nYour database contains the following tables: ${tableListStr}.\nYou can choose one of the suggestions below or ask about any of these tables:`,
          options: allTableNames.slice(0, 4).map((t) => ({
            id: `table_${t}`,
            label: `📊 Explore ${t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
            prompt: `Show summary and top records from ${t}`,
            description: `Overview of data in ${t}`,
            icon: "📊",
          })),
        };
      }
    }

    return { status: "direct" };
  }

  generateFollowUpSuggestions(naturalLanguage, _sql, columns = []) {
    const suggestions = [];
    const nlLower = String(naturalLanguage || "").toLowerCase();
    const numericCols = [];
    const textCols = [];
    const dateCols = [];

    for (const c of columns || []) {
      const cl = c.toLowerCase();
      if (/(date|time|year|month|day|quarter|created|updated|period)/.test(cl)) dateCols.push(c);
      else if (/(id|code|num|no)$/.test(cl)) {
        // skip IDs
      } else if (/(amount|sum|total|avg|count|revenue|profit|price|cost|salary|expense|rate|pct|margin|qty|quantity|val|value|balance|score)/.test(cl)) {
        numericCols.push(c);
      } else {
        textCols.push(c);
      }
    }

    if (numericCols.length && textCols.length) {
      suggestions.push(`Show ${numericCols[0]} breakdown by ${textCols[0]}`);
      suggestions.push(`Show top 5 ${textCols[0]} ranked by ${numericCols[0]}`);
    } else if (numericCols.length) {
      suggestions.push(`Show highest and lowest records by ${numericCols[0]}`);
      suggestions.push(`Show summary statistics for ${numericCols[0]}`);
    }
    if (dateCols.length) suggestions.push(`Show trend over time by ${dateCols[0]}`);
    if (textCols.length >= 2) suggestions.push(`Group records by ${textCols[0]} and ${textCols[1]}`);
    if (!suggestions.length) {
      suggestions.push("Show summary breakdown for these results");
      suggestions.push("Show top records ranked by key metric");
    }

    const unique = [];
    for (const s of suggestions) {
      if (s.toLowerCase() !== nlLower && !unique.includes(s)) unique.push(s);
      if (unique.length >= 4) break;
    }
    return unique;
  }
}

module.exports = { llmService: new LLMService() };
