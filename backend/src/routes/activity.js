const express = require("express");
const db = require("../db");
const { asyncHandler } = require("../middleware/errorHandler");
const { getCurrentUser } = require("../middleware/auth");

const router = express.Router();

router.get(
  "/activity/overview",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const user = req.user;
    const companyId = user.company_id;

    let usersRows = [];
    let dbsRows = [];
    if (companyId !== null && companyId !== undefined) {
      usersRows = (await db.query("SELECT * FROM users WHERE company_id = $1", [companyId])).rows;
      dbsRows = (await db.query("SELECT * FROM database_connections WHERE company_id = $1 ORDER BY created_at DESC", [companyId])).rows;
    } else {
      usersRows = [user];
      dbsRows = (await db.query("SELECT * FROM database_connections WHERE created_by = $1 ORDER BY created_at DESC", [user.id])).rows;
    }

    const userMap = new Map(usersRows.map((u) => [u.id, u]));
    const dbMap = new Map(dbsRows.map((d) => [d.id, d]));
    const companyUserIds = usersRows.length ? usersRows.map((u) => u.id) : [user.id];

    let rawQueries = [];
    let totalMsgTokens = 0;
    let totalQueryTokens = 0;
    let totalQueries = 0;

    if (companyId !== null && companyId !== undefined) {
      const ph = companyUserIds.map((_, i) => `$${i + 2}`).join(", ");
      const qTokRow = await db.queryOne(
        `SELECT COALESCE(SUM(tokens_used), 0) AS tok, COUNT(*) AS cnt FROM queries WHERE company_id = $1 OR user_id IN (${ph})`,
        [companyId, ...companyUserIds]
      );
      totalQueryTokens = Number(qTokRow?.tok || 0);
      totalQueries = Number(qTokRow?.cnt || 0);

      const mTokRow = await db.queryOne(
        `SELECT COALESCE(SUM(cm.tokens_used), 0) AS tok
         FROM conversation_messages cm
         JOIN conversations c ON cm.conversation_id = c.id
         WHERE c.company_id = $1 OR c.user_id IN (${ph})`,
        [companyId, ...companyUserIds]
      );
      totalMsgTokens = Number(mTokRow?.tok || 0);

      rawQueries = (
        await db.query(
          `SELECT * FROM queries WHERE company_id = $1 OR user_id IN (${ph}) ORDER BY created_at DESC LIMIT 100`,
          [companyId, ...companyUserIds]
        )
      ).rows;
    } else {
      const qTokRow = await db.queryOne(
        "SELECT COALESCE(SUM(tokens_used), 0) AS tok, COUNT(*) AS cnt FROM queries WHERE user_id = $1",
        [user.id]
      );
      totalQueryTokens = Number(qTokRow?.tok || 0);
      totalQueries = Number(qTokRow?.cnt || 0);

      const mTokRow = await db.queryOne(
        `SELECT COALESCE(SUM(cm.tokens_used), 0) AS tok
         FROM conversation_messages cm
         JOIN conversations c ON cm.conversation_id = c.id
         WHERE c.user_id = $1`,
        [user.id]
      );
      totalMsgTokens = Number(mTokRow?.tok || 0);

      rawQueries = (
        await db.query("SELECT * FROM queries WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [user.id])
      ).rows;
    }

    const totalTokens = totalQueryTokens + totalMsgTokens;
    const totalUsers = usersRows.length;

    const recentQueries = rawQueries.map((q) => {
      const u = userMap.get(q.user_id);
      const d = dbMap.get(q.database_id);
      return {
        id: q.id,
        question: q.natural_language || "SQL Query",
        generated_sql: q.generated_sql ?? null,
        status: q.status || "completed",
        tokens_used: Number(q.tokens_used || 0),
        execution_time_ms: q.execution_time_ms ?? null,
        row_count: Number(q.row_count || 0),
        created_at: db.toIsoDate(q.created_at) || new Date().toISOString(),
        user_id: q.user_id,
        user_name: u ? u.full_name : `User #${q.user_id}`,
        user_email: u ? u.email : null,
        database_id: q.database_id ?? null,
        database_name: d ? d.name : q.database_id ? `Database #${q.database_id}` : "No Database",
        database_type: d ? d.type : null,
        database_host: d ? d.host : null,
        database_port: d ? d.port : null,
      };
    });

    const databaseLifecycle = [];
    const seenDbIds = new Set();
    for (const d of dbsRows) {
      seenDbIds.add(String(d.id));
      const u = userMap.get(d.created_by);
      const isActive = db.toBool(d.is_active, true);
      const createdAt = db.toIsoDate(d.created_at) || new Date().toISOString();
      const updatedAt = db.toIsoDate(d.updated_at);
      const dismissedAt = !isActive && updatedAt && updatedAt > createdAt ? updatedAt : null;

      databaseLifecycle.push({
        id: d.id,
        name: d.name,
        type: d.type,
        host: d.host,
        port: Number(d.port),
        database_name: d.database_name,
        username: d.username,
        is_active: isActive,
        health_status: d.health_status === null || d.health_status === undefined ? null : db.toBool(d.health_status),
        health_latency_ms: d.health_latency_ms ?? null,
        created_at: createdAt,
        updated_at: updatedAt,
        dismissed_at: dismissedAt,
        created_by_user_id: d.created_by,
        created_by_name: u ? u.full_name : `User #${d.created_by}`,
        created_by_email: u ? u.email : null,
      });
    }

    const deletedAuditQuery =
      companyId !== null && companyId !== undefined
        ? await db.query(
            "SELECT * FROM audit_logs WHERE resource_type = 'database' AND action = 'delete' AND company_id = $1 ORDER BY created_at DESC",
            [companyId]
          )
        : await db.query(
            "SELECT * FROM audit_logs WHERE resource_type = 'database' AND action = 'delete' AND user_id = $1 ORDER BY created_at DESC",
            [user.id]
          );

    for (const al of deletedAuditQuery.rows) {
      if (al.resource_id && !seenDbIds.has(String(al.resource_id))) {
        seenDbIds.add(String(al.resource_id));
        const details = db.parseJsonField(al.details, {}) || {};
        const u = userMap.get(al.user_id);
        const dbIdInt = parseInt(al.resource_id, 10) || 0;
        const ts = db.toIsoDate(al.created_at);
        databaseLifecycle.push({
          id: dbIdInt,
          name: details.name || `Dismissed DB #${al.resource_id}`,
          type: details.type || "postgresql",
          host: details.host || "disconnected",
          port: details.port || 5432,
          database_name: details.database_name || "—",
          username: details.username || "—",
          is_active: false,
          health_status: false,
          health_latency_ms: null,
          created_at: ts,
          updated_at: ts,
          dismissed_at: ts,
          created_by_user_id: al.user_id,
          created_by_name: u ? u.full_name : `User #${al.user_id}`,
          created_by_email: u ? u.email : null,
        });
      }
    }

    const activeDatabases = databaseLifecycle.filter((d) => d.is_active).length;
    const dismissedDatabases = databaseLifecycle.filter((d) => !d.is_active).length;

    const cutoff = new Date(Date.now() - days * 86400000);
    const timelineMap = new Map();
    for (let i = 0; i <= days; i += 1) {
      const dayStr = new Date(cutoff.getTime() + i * 86400000).toISOString().slice(0, 10);
      timelineMap.set(dayStr, { tokens: 0, queries: 0 });
    }
    for (const q of rawQueries) {
      const iso = db.toIsoDate(q.created_at);
      if (iso && new Date(iso) >= cutoff) {
        const dayStr = iso.slice(0, 10);
        const bucket = timelineMap.get(dayStr) || { tokens: 0, queries: 0 };
        bucket.tokens += Number(q.tokens_used || 0);
        bucket.queries += 1;
        timelineMap.set(dayStr, bucket);
      }
    }

    const tokenTimeline = [...timelineMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, val]) => ({ date, tokens: val.tokens, queries_count: val.queries }));

    res.json({
      total_tokens: totalTokens,
      total_queries: totalQueries,
      total_databases: databaseLifecycle.length,
      active_databases: activeDatabases,
      dismissed_databases: dismissedDatabases,
      total_users: totalUsers,
      recent_queries: recentQueries,
      database_lifecycle: databaseLifecycle,
      token_timeline: tokenTimeline,
    });
  })
);

module.exports = router;
