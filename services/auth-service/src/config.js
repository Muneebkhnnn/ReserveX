import "dotenv/config";

const positiveNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const bool = (value, fallback = false) =>
  value === undefined || value === "" ? fallback : String(value).toLowerCase() === "true";

const missing = ["JWT_SECRET", "INTERNAL_SERVICE_SECRET"].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`auth-service: missing required env: ${missing.join(", ")}`);
  process.exit(1);
}

export const config = {
  port: positiveNumber(process.env.PORT, 4001),
  redisUrl: process.env.REDIS_URL || "redis://redis:6379",

  jwtSecret: process.env.JWT_SECRET,
  internalSecret: process.env.INTERNAL_SERVICE_SECRET,

  // Short-lived access token + long-lived rotating refresh token.
  accessTtlSeconds: positiveNumber(process.env.JWT_ACCESS_TTL_SECONDS, 15 * 60),
  refreshTtlDays: positiveNumber(process.env.JWT_REFRESH_TTL_DAYS, 7),
  bcryptRounds: positiveNumber(process.env.BCRYPT_ROUNDS, 10),

  // Off by default so local testing works with Resend's sandbox sender
  // (which can only deliver to your own address). Turn on for real use.
  requireEmailVerification: bool(process.env.REQUIRE_EMAIL_VERIFICATION, false),

  verifyTokenTtlHours: 24,
  resetTokenTtlMinutes: 60,

  // Links in emails point at the gateway until there is a frontend.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, ""),
  // Optional frontend page for password reset, e.g. https://app.example.com/reset-password?token={token}
  passwordResetUrl: process.env.PASSWORD_RESET_URL || "",

  // Bootstrap admin (created/promoted at startup when both are set).
  adminEmail: (process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || "",
};
