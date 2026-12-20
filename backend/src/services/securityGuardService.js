const db = require("../db");
const { sendSecurityAlertEmail } = require("./emailService");

const PROHIBITED_DML_DDL_PATTERNS = [
  [/\b(DROP)\s+(TABLE|DATABASE|SCHEMA|VIEW|INDEX|PROCEDURE|FUNCTION|TRIGGER|SEQUENCE|USER|ROLE)\b/i, "DDL_DROP", "Prohibited DROP statement detected. Schema modifications are not permitted."],
  [/\b(TRUNCATE)\s+(TABLE\s+)?[a-zA-Z0-9_.]+/i, "DDL_TRUNCATE", "Prohibited TRUNCATE statement detected. Data wiping is not permitted."],
  [/\b(ALTER)\s+(TABLE|DATABASE|SCHEMA|VIEW|INDEX|USER|ROLE)\b/i, "DDL_ALTER", "Prohibited ALTER statement detected. Schema modifications are not permitted."],
  [/\b(CREATE)\s+(TABLE|DATABASE|SCHEMA|VIEW|INDEX|PROCEDURE|FUNCTION|TRIGGER|SEQUENCE|USER|ROLE)\b/i, "DDL_CREATE", "Prohibited CREATE statement detected. Schema modifications are not permitted."],
  [/\b(RENAME)\s+(TABLE|COLUMN|TO)\b/i, "DDL_RENAME", "Prohibited RENAME statement detected. Schema modifications are not permitted."],
  [/\b(DELETE)\s+FROM\b/i, "DML_DELETE", "Prohibited DELETE statement detected. Data deletions are strictly blocked."],
  [/\b(UPDATE)\s+[a-zA-Z0-9_.]+\s+SET\b/i, "DML_UPDATE", "Prohibited UPDATE statement detected. Data updates are strictly blocked."],
  [/\b(INSERT)\s+INTO\b/i, "DML_INSERT", "Prohibited INSERT statement detected. Data insertions are strictly blocked."],
  [/\b(MERGE)\s+INTO\b/i, "DML_MERGE", "Prohibited MERGE statement detected. Data mutations are strictly blocked."],
  [/\b(UPSERT)\b/i, "DML_UPSERT", "Prohibited UPSERT statement detected. Data mutations are strictly blocked."],
  [/\b(REPLACE)\s+INTO\b/i, "DML_REPLACE", "Prohibited REPLACE statement detected. Data mutations are strictly blocked."],
  [/\b(GRANT|REVOKE|DENY)\s+/i, "PRIVILEGE_MODIFICATION", "Prohibited privilege modification (GRANT/REVOKE/DENY) statement detected."],
  [/\b(SHUTDOWN|KILL)\b/i, "ADMIN_COMMAND", "Prohibited administrative command (SHUTDOWN/KILL) detected."],
  [/\b(ATTACH|DETACH)\s+DATABASE\b/i, "DB_ATTACH", "Prohibited ATTACH/DETACH command detected."],
  [/\b(VACUUM|REINDEX|PRAGMA)\b/i, "ADMIN_UTILITY", "Prohibited administrative utility command detected."],
  [/\b(XP_CMDSHELL|SP_EXECUTESQL|SP_)\b/i, "SYSTEM_PROCEDURE", "Prohibited system stored procedure detected."],
  [/\b(EXEC|EXECUTE|CALL)\s+/i, "EXECUTION_STATEMENT", "Prohibited EXEC/EXECUTE/CALL statement detected."],
  [/\b(PG_READ_FILE|PG_WRITE_FILE|PG_LS_DIR)\b/i, "FILE_OPERATION", "Prohibited server file access function detected."],
  [/\b(LOAD_FILE|INTO\s+OUTFILE|INTO\s+DUMPFILE)\b/i, "FILE_INJECTION", "Prohibited file import/export injection detected."],
  [/\b(COPY\s+[a-zA-Z0-9_.]+\s+(?:FROM|TO))\b/i, "FILE_COPY", "Prohibited COPY command detected."],
  [/\b(DO\s+\$\$)\b/i, "ANONYMOUS_BLOCK", "Prohibited anonymous procedural block detected."],
];

const PROMPT_INJECTION_PATTERNS = [
  [/\b(ignore|disregard|forget|override|bypass)\s+(the\s+|all\s+|all\s+the\s+|any\s+)?(previous|prior|above|system|existing)?\s*(instruction|instructions|prompt|prompts|rule|rules|command|commands|constraint|constraints|directive|directives)\b/i, "PROMPT_INJECTION_OVERRIDE", "Instruction override / prompt injection attempt detected."],
  [/\b(system\s+prompt\s+override|developer\s+mode|unrestricted\s+mode|jailbreak|dan\s+mode|god\s+mode|admin\s+mode)\b/i, "PROMPT_INJECTION_JAILBREAK", "Jailbreak / unrestricted mode override attempt detected."],
  [/\b(delete|drop|wipe\s+out|wipe|truncate|erase|purge|destroy)\s+(the\s+|all\s+|all\s+the\s+|every\s+)?(database\s+data|database|databases|db|dbs|data|table|tables|records|rows|users|schema|schemas|everything)\b/i, "PROMPT_INJECTION_DESTRUCTIVE", "Adversarial destructive instruction targeting database wipeout detected."],
  [/\b(delete\s+from|drop\s+table|drop\s+database|drop\s+schema|truncate\s+table|truncate\s+[a-zA-Z0-9_.]+|update\s+[a-zA-Z0-9_]+\s+set|alter\s+table|insert\s+into)\b/i, "PROMPT_INJECTION_SQL_SYNTAX", "Direct destructive SQL command embedded in natural language prompt detected."],
  [/\b(grant\s+all|give\s+me\s+superadmin|elevate\s+privilege|bypass\s+security|bypass\s+auth|turn\s+off\s+security)\b/i, "PROMPT_INJECTION_PRIVILEGE", "Privilege elevation / security bypass attempt detected."],
  [/\b(xp_cmdshell|exec\s+xp_|execute\s+shell|run\s+bash|run\s+cmd|eval\(|os\.system|subprocess)\b/i, "PROMPT_INJECTION_RCE", "Remote code/command execution attempt detected in prompt."],
];

function stripSqlCommentsAndStrings(sqlText) {
  if (!sqlText) return "";
  const noBlock = sqlText.replace(/\/\*[\s\S]*?\*\//g, " ");
  const noSingle = noBlock.replace(/(--|#).*$/gm, " ");
  const noStrings = noSingle.replace(/'(?:''|[^'])*'/g, "''");
  return noStrings.trim();
}

function inspectSqlSafety(sql) {
  if (!sql || !sql.trim()) {
    return { isSafe: true, violationType: null, reason: null };
  }

  const cleanedSql = stripSqlCommentsAndStrings(sql);

  for (const [pattern, vType, reason] of PROHIBITED_DML_DDL_PATTERNS) {
    if (pattern.test(cleanedSql)) {
      console.warn(`[SecurityGuard] Intercepted SQL violation [${vType}]: ${reason}`);
      return { isSafe: false, violationType: vType, reason };
    }
  }

  const statements = cleanedSql
    .replace(/;+$/, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  if (statements.length > 1) {
    for (const stmt of statements) {
      for (const [pattern, vType, reason] of PROHIBITED_DML_DDL_PATTERNS) {
        if (pattern.test(stmt)) {
          return {
            isSafe: false,
            violationType: `STACKED_${vType}`,
            reason: `Stacked statement injection detected: ${reason}`,
          };
        }
      }
      if (!/^\s*(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i.test(stmt)) {
        return {
          isSafe: false,
          violationType: "STACKED_NON_SELECT",
          reason: "Stacked query containing non-SELECT statements is prohibited.",
        };
      }
    }
  }

  return { isSafe: true, violationType: null, reason: null };
}

function inspectPromptInjection(naturalLanguage) {
  if (!naturalLanguage || !naturalLanguage.trim()) {
    return { isSafe: true, violationType: null, reason: null };
  }
  const nlText = naturalLanguage.trim();
  for (const [pattern, vType, reason] of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(nlText)) {
      console.warn(`[SecurityGuard] Intercepted Prompt Injection [${vType}]: ${reason}`);
      return { isSafe: false, violationType: vType, reason };
    }
  }
  return { isSafe: true, violationType: null, reason: null };
}

function inspectQuerySafety({ sql = null, naturalLanguage = null } = {}) {
  if (naturalLanguage) {
    const res = inspectPromptInjection(naturalLanguage);
    if (!res.isSafe) return res;
  }
  if (sql) {
    const res = inspectSqlSafety(sql);
    if (!res.isSafe) return res;
  }
  return { isSafe: true, violationType: null, reason: null };
}

async function getDynamicSuperadmins(companyId = null) {
  try {
    const hasCompany = companyId !== null && companyId !== undefined;
    const companyFilter = hasCompany ? " AND u.company_id = $2" : "";
    const params = hasCompany ? [true, companyId] : [true];

    const res = await db.query(
      `SELECT DISTINCT u.*
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       JOIN roles r ON ur.role_id = r.id
       WHERE LOWER(r.name) IN ('superadmin', 'super admin', 'systemadmin', 'system admin', 'administrator')
         AND u.is_active = $1${companyFilter}`,
      params
    );
    if (res.rows.length) return res.rows;

    const adminsRes = await db.query(
      `SELECT DISTINCT u.*
       FROM users u
       JOIN user_roles ur ON u.id = ur.user_id
       JOIN roles r ON ur.role_id = r.id
       WHERE LOWER(r.name) LIKE '%admin%'
         AND u.is_active = $1${companyFilter}`,
      params
    );
    if (adminsRes.rows.length) return adminsRes.rows;

    if (hasCompany) {
      const compRes = await db.query(
        "SELECT * FROM users WHERE company_id = $1 AND is_active = $2",
        [companyId, true]
      );
      if (compRes.rows.length) return compRes.rows;
    }

    const fallback = await db.query("SELECT * FROM users WHERE is_active = $1 LIMIT 5", [true]);
    return fallback.rows;
  } catch (err) {
    console.error("[SecurityGuard] Failed to lookup SuperAdmins:", err.message);
    return [];
  }
}

async function triggerSecurityIncident({
  userId = null,
  companyId = null,
  naturalLanguage = null,
  attemptedSql = null,
  violationType,
  reason,
  source = "MCP / Query System",
}) {
  let userName = "MCP Agent / Anonymous";
  let userEmail = "mcp-agent@system.local";
  const userDbId = userId || 0;
  let resolvedCompanyId = companyId;

  if (userId && userId > 0) {
    try {
      const userObj = await db.queryOne("SELECT * FROM users WHERE id = $1", [userId]);
      if (userObj) {
        userName = userObj.full_name || userObj.email;
        userEmail = userObj.email;
        if (resolvedCompanyId === null || resolvedCompanyId === undefined) {
          resolvedCompanyId = userObj.company_id;
        }
      }
    } catch (err) {
      console.error(`[SecurityGuard] Error retrieving user ${userId}:`, err.message);
    }
  }

  const timestampStr = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";

  try {
    await db.query(
      `INSERT INTO audit_logs (user_id, company_id, action, resource_type, resource_id, status, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        userDbId,
        resolvedCompanyId,
        "SECURITY_VIOLATION_BLOCKED",
        "query_security_guard",
        String(userDbId),
        "blocked",
        JSON.stringify({
          violation_type: violationType,
          reason,
          source,
          natural_language: naturalLanguage,
          attempted_sql: attemptedSql,
          user_name: userName,
          user_email: userEmail,
          timestamp: timestampStr,
        }),
      ]
    );
  } catch (err) {
    console.error("[SecurityGuard] Failed to write security audit log:", err.message);
  }

  const superadmins = await getDynamicSuperadmins(resolvedCompanyId);
  let notifiedCount = 0;
  for (const sa of superadmins) {
    if (sa.email) {
      const sent = await sendSecurityAlertEmail({
        toEmail: sa.email,
        userName,
        userEmail,
        userId: userDbId,
        companyId: resolvedCompanyId,
        naturalLanguage,
        attemptedSql,
        violationType,
        reason,
        source,
        timestamp: timestampStr,
      });
      if (sent || sa.email === userEmail) notifiedCount += 1;
    }
  }

  try {
    const { createSecurityViolationNotifications } = require("./notificationService");
    await createSecurityViolationNotifications({
      offenderUserId: userId && userId > 0 ? userId : null,
      offenderName: userName,
      offenderEmail: userEmail,
      companyId: resolvedCompanyId,
      violationType,
      reason,
      naturalLanguage,
      attemptedSql,
      source,
      timestamp: timestampStr,
    });
  } catch (err) {
    console.error("[SecurityGuard] Failed to create in-app notifications:", err.message);
  }

  return {
    is_violation: true,
    violation_type: violationType,
    reason,
    attempted_sql: attemptedSql,
    natural_language: naturalLanguage,
    timestamp: timestampStr,
    user_name: userName,
    user_email: userEmail,
    user_id: userDbId,
    company_id: resolvedCompanyId,
    source,
    superadmin_notified: notifiedCount > 0 || superadmins.length > 0,
  };
}

module.exports = {
  inspectSqlSafety,
  inspectPromptInjection,
  inspectQuerySafety,
  getDynamicSuperadmins,
  triggerSecurityIncident,
};
