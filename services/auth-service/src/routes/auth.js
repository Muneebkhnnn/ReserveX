import express from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { hashToken, issueSession } from "../tokens.js";
import { emailSchema, newPasswordSchema, parseOr400, publicUser, wrap } from "../http.js";
import { requireGatewayAuth } from "../gatewayAuth.js";
import {
  consumeAuthToken,
  issuedRecently,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "../accountTokens.js";

const router = express.Router();

// Compared against when the email is unknown so login takes about the same time either way.
const DUMMY_HASH = bcrypt.hashSync("reservex-timing-dummy", config.bcryptRounds);

const tokenSchema = z.string().min(10).max(300);
const registerSchema = z.object({ email: emailSchema, password: newPasswordSchema });
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(200) });
const refreshSchema = z.object({ refreshToken: tokenSchema });
const emailOnlySchema = z.object({ email: emailSchema });
const resetSchema = z.object({ token: tokenSchema, newPassword: newPasswordSchema });

const page = (title, message) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:480px;margin:10vh auto;padding:0 16px">
<h1>${title}</h1><p>${message}</p></body></html>`;

router.post(
  "/register",
  wrap(async (req, res) => {
    const data = parseOr400(registerSchema, req.body, res);
    if (!data) return;

    try {
      const passwordHash = await bcrypt.hash(data.password, config.bcryptRounds);
      const user = await prisma.user.create({ data: { email: data.email, passwordHash } });
      await sendVerificationEmail(user).catch((err) => console.error("verification email failed:", err.message));
      res.status(201).json({ id: user.id, email: user.email, emailVerified: false });
    } catch (err) {
      if (err.code === "P2002") return res.status(409).json({ error: "Email already registered" });
      throw err;
    }
  })
);

router.post(
  "/login",
  wrap(async (req, res) => {
    const data = parseOr400(loginSchema, req.body, res);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { email: data.email } });
    const passwordOk = await bcrypt.compare(data.password, user ? user.passwordHash : DUMMY_HASH);
    if (!user || !passwordOk) return res.status(401).json({ error: "Invalid credentials" });

    if (config.requireEmailVerification && !user.emailVerified) {
      return res.status(403).json({ error: "Please verify your email first", code: "EMAIL_NOT_VERIFIED" });
    }

    const session = await issueSession(user);
    res.json({ success: true, user: publicUser(user), ...session });
  })
);

// Refresh-token rotation: every use revokes the presented token and issues a new pair.
// Presenting a token that was already used means it leaked (or a client retried badly),
// so all of that user's sessions are revoked.
router.post(
  "/refresh",
  wrap(async (req, res) => {
    const data = parseOr400(refreshSchema, req.body, res);
    if (!data) return;

    const row = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(data.refreshToken) },
      include: { user: true },
    });
    if (!row) return res.status(401).json({ error: "Invalid refresh token", code: "INVALID_REFRESH_TOKEN" });

    const reuse = async () => {
      await prisma.refreshToken.updateMany({
        where: { userId: row.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return res
        .status(401)
        .json({ error: "Refresh token was already used. Please log in again.", code: "TOKEN_REUSED" });
    };

    if (row.revokedAt) return reuse();
    if (row.expiresAt <= new Date()) {
      return res.status(401).json({ error: "Refresh token expired", code: "REFRESH_TOKEN_EXPIRED" });
    }

    // Atomic claim: if two requests race with the same token, only one wins.
    const { count } = await prisma.refreshToken.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count !== 1) return reuse();

    const session = await issueSession(row.user);
    res.json({ user: publicUser(row.user), ...session });
  })
);

router.post(
  "/logout",
  wrap(async (req, res) => {
    const data = parseOr400(refreshSchema, req.body, res);
    if (!data) return;
    await prisma.refreshToken.updateMany({
      where: { tokenHash: hashToken(data.refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
    res.status(204).end();
  })
);

router.post(
  "/logout-all",
  requireGatewayAuth,
  wrap(async (req, res) => {
    await prisma.refreshToken.updateMany({
      where: { userId: req.auth.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    res.status(204).end();
  })
);

router.get(
  "/me",
  requireGatewayAuth,
  wrap(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ user: publicUser(user) });
  })
);

// ---- email verification -------------------------------------------------------------

async function verifyEmail(token) {
  const userId = await consumeAuthToken(token, "EMAIL_VERIFY");
  if (!userId) return false;
  await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
  return true;
}

// The emailed link is a plain GET so it works before there is a frontend.
router.get(
  "/verify-email",
  wrap(async (req, res) => {
    const parsed = tokenSchema.safeParse(req.query.token);
    const ok = parsed.success && (await verifyEmail(parsed.data));
    res
      .status(ok ? 200 : 400)
      .type("html")
      .send(
        ok
          ? page("Email verified", "Your email is verified. You can close this tab and log in.")
          : page("Link invalid or expired", "Request a new verification email and try again.")
      );
  })
);

router.post(
  "/verify-email",
  wrap(async (req, res) => {
    const data = parseOr400(z.object({ token: tokenSchema }), req.body, res);
    if (!data) return;
    if (!(await verifyEmail(data.token))) {
      return res.status(400).json({ error: "Token invalid or expired" });
    }
    res.json({ message: "Email verified" });
  })
);

const GENERIC_MAIL_RESPONSE = { message: "If that account exists, an email is on its way." };

router.post(
  "/resend-verification",
  wrap(async (req, res) => {
    const data = parseOr400(emailOnlySchema, req.body, res);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { email: data.email } });
    if (user && !user.emailVerified && !(await issuedRecently(user.id, "EMAIL_VERIFY"))) {
      await sendVerificationEmail(user).catch((err) => console.error("verification email failed:", err.message));
    }
    // Same response whether or not the account exists, so this cannot be used to probe for emails.
    res.json(GENERIC_MAIL_RESPONSE);
  })
);

// ---- password reset ---------------------------------------------------------------

router.post(
  "/forgot-password",
  wrap(async (req, res) => {
    const data = parseOr400(emailOnlySchema, req.body, res);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { email: data.email } });
    if (user && !(await issuedRecently(user.id, "PASSWORD_RESET"))) {
      await sendPasswordResetEmail(user).catch((err) => console.error("reset email failed:", err.message));
    }
    res.json(GENERIC_MAIL_RESPONSE);
  })
);

router.post(
  "/reset-password",
  wrap(async (req, res) => {
    const data = parseOr400(resetSchema, req.body, res);
    if (!data) return;

    const userId = await consumeAuthToken(data.token, "PASSWORD_RESET");
    if (!userId) return res.status(400).json({ error: "Token invalid or expired" });

    const passwordHash = await bcrypt.hash(data.newPassword, config.bcryptRounds);
    await prisma.$transaction([
      // Receiving the reset email also proves the address is theirs.
      prisma.user.update({ where: { id: userId }, data: { passwordHash, emailVerified: true } }),
      // Anyone holding an old session (possibly the attacker) is logged out everywhere.
      prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);

    res.json({ message: "Password updated. Please log in again." });
  })
);

export default router;
