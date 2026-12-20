const express = require("express");
const { z } = require("zod");
const { asyncHandler } = require("../middleware/errorHandler");
const { getCurrentUser } = require("../middleware/auth");
const templateService = require("../services/templateService");

const router = express.Router();

const createTplSchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().nullable().optional(),
  natural_language: z.string().min(1),
  generated_sql: z.string().nullable().optional(),
  database_id: z.number().int().nullable().optional(),
});

const updateTplSchema = z.object({
  title: z.string().min(1).max(255).nullable().optional(),
  description: z.string().nullable().optional(),
  natural_language: z.string().min(1).nullable().optional(),
  generated_sql: z.string().nullable().optional(),
});

router.get(
  "/templates",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 50));
    const search = req.query.search ? String(req.query.search) : null;
    res.json(await templateService.listTemplates(req.user.id, page, perPage, search));
  })
);

router.post(
  "/templates",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const data = createTplSchema.parse(req.body);
    const tpl = await templateService.createTemplate(data, req.user.id);
    res.status(201).json(tpl);
  })
);

router.get(
  "/templates/:templateId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.templateId, 10);
    res.json(await templateService.getTemplate(id, req.user.id));
  })
);

router.put(
  "/templates/:templateId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.templateId, 10);
    const data = updateTplSchema.parse(req.body);
    res.json(await templateService.updateTemplate(id, data, req.user.id));
  })
);

router.delete(
  "/templates/:templateId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.templateId, 10);
    await templateService.deleteTemplate(id, req.user.id);
    res.json({ message: "Template deleted" });
  })
);

router.post(
  "/templates/:templateId/instantiate",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.templateId, 10);
    res.json(await templateService.getTemplate(id, req.user.id));
  })
);

module.exports = router;
