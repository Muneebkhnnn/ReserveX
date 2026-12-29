import { prisma } from "./db.js";
import { config } from "./config.js";
import { generateOpaqueToken, hashToken } from "./tokens.js";
import { enqueueEmail } from "./mailQueue.js";

const RESEND_THROTTLE_MS = 60 * 1000;

// Issues a fresh single-use token and invalidates any older unused one of the same type.
export async function createAuthToken(userId, type, ttlMs) {
  const raw = generateOpaqueToken();
  await prisma.$transaction([
    prisma.authToken.deleteMany({ where: { userId, type, usedAt: null } }),
    prisma.authToken.create({
      data: { userId, type, tokenHash: hashToken(raw), expiresAt: new Date(Date.now() + ttlMs) },
    }),
  ]);
  return raw;
}

// Stops someone from using resend / forgot-password to spam another person's inbox.
export async function issuedRecently(userId, type) {
  const latest = await prisma.authToken.findFirst({
    where: { userId, type, createdAt: { gt: new Date(Date.now() - RESEND_THROTTLE_MS) } },
    select: { id: true },
  });
  return Boolean(latest);
}

// Atomically marks the token used. Returns the userId, or null if unknown / expired / already used.
export async function consumeAuthToken(raw, type) {
  const row = await prisma.authToken.findUnique({ where: { tokenHash: hashToken(raw) } });
  if (!row || row.type !== type) return null;

  const { count } = await prisma.authToken.updateMany({
    where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  return count === 1 ? row.userId : null;
}

export async function sendVerificationEmail(user) {
  const token = await createAuthToken(user.id, "EMAIL_VERIFY", config.verifyTokenTtlHours * 60 * 60 * 1000);
  await enqueueEmail("auth.verify_email", {
    email: user.email,
    link: `${config.publicBaseUrl}/api/auth/verify-email?token=${encodeURIComponent(token)}`,
  });
}

export async function sendPasswordResetEmail(user) {
  const token = await createAuthToken(user.id, "PASSWORD_RESET", config.resetTokenTtlMinutes * 60 * 1000);
  const link = config.passwordResetUrl
    ? config.passwordResetUrl.replace("{token}", encodeURIComponent(token))
    : null;
  // Without a frontend page, the email shows the raw token for use with POST /api/auth/reset-password.
  await enqueueEmail("auth.password_reset", {
    email: user.email,
    link,
    token: link ? undefined : token,
    expiresInMinutes: config.resetTokenTtlMinutes,
  });
}
