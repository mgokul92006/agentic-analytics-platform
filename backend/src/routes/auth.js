const express = require("express");
const { z } = require("zod");
const { asyncHandler } = require("../middleware/errorHandler");
const { getCurrentUser } = require("../middleware/auth");
const authService = require("../services/authService");
const { createAuditLog } = require("../services/auditService");

const router = express.Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  full_name: z.string().min(2),
  phone: z.string().nullable().optional(),
  company_name: z.string().nullable().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  remember_me: z.boolean().optional().default(false),
});

const refreshSchema = z.object({
  refresh_token: z.string().min(1),
});

const forgotSchema = z.object({
  email: z.string().email(),
});

const resetSchema = z.object({
  token: z.string().min(1),
  new_password: z.string().min(8),
});

const changePwSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8),
});

router.post(
  "/auth/register",
  asyncHandler(async (req, res) => {
    const data = registerSchema.parse(req.body);
    const result = await authService.registerUser(data, req.ip || null);
    res.status(201).json(result);
  })
);

router.post(
  "/auth/login",
  asyncHandler(async (req, res) => {
    const data = loginSchema.parse(req.body);
    const result = await authService.loginUser(data, req.ip || null);
    res.json(result);
  })
);

router.post(
  "/auth/logout",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    await createAuditLog(req.user.id, "logout", "auth", String(req.user.id), null, "success", req.ip || null);
    res.json({ message: "Logged out successfully" });
  })
);

router.post(
  "/auth/refresh",
  asyncHandler(async (req, res) => {
    const data = refreshSchema.parse(req.body);
    const result = await authService.refreshToken(data.refresh_token);
    res.json(result);
  })
);

router.post(
  "/auth/forgot-password",
  asyncHandler(async (req, res) => {
    const data = forgotSchema.parse(req.body);
    await authService.forgotPassword(data);
    res.json({ message: "If the email exists, a reset link has been sent" });
  })
);

router.post(
  "/auth/reset-password",
  asyncHandler(async (req, res) => {
    const data = resetSchema.parse(req.body);
    await authService.resetPassword(data);
    res.json({ message: "Password reset successful" });
  })
);

router.post(
  "/auth/change-password",
  getCurrentUser,
  asyncHandler(async (req, res) => {
    const data = changePwSchema.parse(req.body);
    await authService.changePassword(req.user.id, data.current_password, data.new_password);
    res.json({ message: "Password changed successfully" });
  })
);

module.exports = router;
