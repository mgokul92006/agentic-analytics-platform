const db = require("../db");
const { HttpError } = require("../middleware/errorHandler");

function formatTemplate(t) {
  return {
    id: t.id,
    title: t.title,
    description: t.description ?? null,
    natural_language: t.natural_language,
    generated_sql: t.generated_sql ?? null,
    database_id: t.database_id ?? null,
    created_at: db.toIsoDate(t.created_at),
    updated_at: db.toIsoDate(t.updated_at),
  };
}

async function listTemplates(userId, page = 1, perPage = 50, search = null) {
  const conditions = ["user_id = $1"];
  const params = [userId];

  if (search && search.trim()) {
    const ref = `$${params.length + 1}`;
    params.push(`%${search.trim().toLowerCase()}%`);
    conditions.push(`(LOWER(title) LIKE ${ref} OR LOWER(natural_language) LIKE ${ref})`);
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`;
  const countRow = await db.queryOne(`SELECT COUNT(*) AS cnt FROM query_templates ${whereClause}`, params);
  const total = Number(countRow?.cnt || 0);

  const offset = (page - 1) * perPage;
  const res = await db.query(
    `SELECT * FROM query_templates ${whereClause} ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, perPage, offset]
  );

  return { templates: res.rows.map(formatTemplate), total };
}

async function createTemplate(data, userId) {
  const user = await db.queryOne("SELECT company_id FROM users WHERE id = $1", [userId]);
  const companyId = user ? user.company_id : null;

  const row = await db.queryOne(
    `INSERT INTO query_templates (user_id, company_id, database_id, title, description, natural_language, generated_sql)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      userId,
      companyId,
      data.database_id ?? null,
      data.title,
      data.description ?? null,
      data.natural_language,
      data.generated_sql ?? null,
    ]
  );
  return formatTemplate(row);
}

async function getTemplate(templateId, userId) {
  const row = await db.queryOne(
    "SELECT * FROM query_templates WHERE id = $1 AND user_id = $2",
    [templateId, userId]
  );
  if (!row) throw new HttpError(404, "Template not found");
  return formatTemplate(row);
}

async function updateTemplate(templateId, data, userId) {
  const existing = await db.queryOne(
    "SELECT * FROM query_templates WHERE id = $1 AND user_id = $2",
    [templateId, userId]
  );
  if (!existing) throw new HttpError(404, "Template not found");

  const updated = await db.queryOne(
    `UPDATE query_templates
     SET title = $1, description = $2, natural_language = $3, generated_sql = $4, updated_at = $5
     WHERE id = $6 RETURNING *`,
    [
      data.title !== undefined ? data.title : existing.title,
      data.description !== undefined ? data.description : existing.description,
      data.natural_language !== undefined ? data.natural_language : existing.natural_language,
      data.generated_sql !== undefined ? data.generated_sql : existing.generated_sql,
      new Date().toISOString(),
      templateId,
    ]
  );
  return formatTemplate(updated);
}

async function deleteTemplate(templateId, userId) {
  const existing = await db.queryOne(
    "SELECT id FROM query_templates WHERE id = $1 AND user_id = $2",
    [templateId, userId]
  );
  if (!existing) throw new HttpError(404, "Template not found");
  await db.query("DELETE FROM query_templates WHERE id = $1", [templateId]);
  return true;
}

module.exports = {
  listTemplates,
  createTemplate,
  getTemplate,
  updateTemplate,
  deleteTemplate,
};
