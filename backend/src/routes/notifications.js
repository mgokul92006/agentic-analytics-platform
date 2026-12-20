const express = require("express");
const { asyncHandler, HttpError } = require("../middleware/errorHandler");
const { getCurrentUser } = require("../middleware/auth");
const notificationService = require("../services/notificationService");

const router = express.Router();

router.get(
  "/notifications",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const unreadOnly = req.query.unread_only === "true";
    const result = await notificationService.listNotifications(req.user.id, {
      unreadOnly,
      limit,
      page,
    });
    res.json(result);
  })
);

router.put(
  "/notifications/read-all",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const count = await notificationService.markAllRead(req.user.id);
    res.json({ message: `Marked ${count} notifications as read` });
  })
);

router.put(
  "/notifications/:notificationId/read",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.notificationId, 10);
    const ok = await notificationService.markNotificationRead(id, req.user.id);
    if (!ok) throw new HttpError(404, "Notification not found");
    res.json({ message: "Notification marked as read" });
  })
);

router.delete(
  "/notifications/:notificationId",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.notificationId, 10);
    const ok = await notificationService.deleteNotification(id, req.user.id);
    if (!ok) throw new HttpError(404, "Notification not found");
    res.json({ message: "Notification deleted" });
  })
);

module.exports = router;
