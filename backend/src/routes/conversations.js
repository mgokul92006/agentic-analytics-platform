const express = require("express");
const { z } = require("zod");
const { asyncHandler } = require("../middleware/errorHandler");
const { getCurrentUser } = require("../middleware/auth");
const conversationService = require("../services/conversationService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const createConvSchema = z.object({
  title: z.string().nullable().optional(),
  database_id: z.number().int().nullable().optional(),
});

const updateConvSchema = z.object({
  title: z.string().nullable().optional(),
  database_id: z.number().int().nullable().optional(),
});

const sendMsgSchema = z.object({
  content: z.string().min(1),
});

router.get(
  "/conversations",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const result = await conversationService.listConversations(
      req.user.id,
      page,
      perPage,
      req.user.company_id
    );
    res.json(result);
  })
);

router.post(
  "/conversations",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const data = createConvSchema.parse(req.body || {});
    const result = await conversationService.createConversation(data, req.user.id);
    await createAuditLog(req.user.id, "create", "conversation", result.id, { title: result.title });
    res.status(201).json(result);
  })
);

router.get(
  "/conversations/:conversationId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.conversationId, 10);
    res.json(await conversationService.getConversation(id, req.user.id));
  })
);

router.delete(
  "/conversations/:conversationId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.conversationId, 10);
    await conversationService.deleteConversation(id, req.user.id);
    await createAuditLog(req.user.id, "delete", "conversation", id);
    res.json({ message: "Conversation deleted" });
  })
);

const updateHandler = asyncHandler(async (req, res) => {
  const id = parseInt(req.params.conversationId, 10);
  const data = updateConvSchema.parse(req.body);
  const result = await conversationService.updateConversation(id, data, req.user.id);
  await createAuditLog(req.user.id, "update", "conversation", id, { title: data.title });
  res.json(result);
});

router.patch("/conversations/:conversationId", getCurrentUser, updateHandler);
router.put("/conversations/:conversationId", getCurrentUser, updateHandler);

router.get(
  "/conversations/:conversationId/messages",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.conversationId, 10);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(req.query.per_page, 10) || 50));
    res.json(await conversationService.getMessages(id, req.user.id, page, perPage));
  })
);

router.post(
  "/conversations/:conversationId/messages",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.conversationId, 10);
    const data = sendMsgSchema.parse(req.body);
    const result = await conversationService.sendMessage(id, data, req.user.id);
    await createAuditLog(req.user.id, "send_message", "conversation", id, { message_id: result.id });
    res.json(result);
  })
);

module.exports = router;
