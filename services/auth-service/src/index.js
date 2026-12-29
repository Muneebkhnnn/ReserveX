import express from "express";
import bcrypt from "bcryptjs";
import { config } from "./config.js";
import { prisma } from "./db.js";
import { requireInternalSecret } from "./gatewayAuth.js";
import { wrap } from "./http.js";
import { verifyPassword } from "./passwordCheck.js";
import authRoutes from "./routes/auth.js";
import organizerRoutes from "./routes/organizer.js";
import adminRoutes from "./routes/admin.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

app.get("/health", (req, res) => res.json({ status: "ok" }));

// Used by order-service to resolve a recipient email for the post-payment
// confirmation email. Service-to-service only (x-internal-secret).
app.get(
  "/users/:id",
  requireInternalSecret,
  wrap(async (req, res) => {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { id: true, email: true },
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ user });
  })
);

// Service-to-service only, like the lookup above.
app.post("/users/:id/verify-password", requireInternalSecret, wrap(verifyPassword));

app.use("/organizer", organizerRoutes);
app.use("/admin", adminRoutes);
app.use("/", authRoutes);

app.use((req, res) => res.status(404).json({ error: "Not found" }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON body" });
  if (err.type === "entity.too.large") return res.status(413).json({ error: "Request body too large" });
  console.error(err);
  res.status(500).json({ error: "Internal error" });
});

// Creates the first admin (or promotes an existing account) from env. Admins approve organizers.
async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;

  const existing = await prisma.user.findUnique({ where: { email: config.adminEmail } });
  if (!existing) {
    await prisma.user.create({
      data: {
        email: config.adminEmail,
        passwordHash: await bcrypt.hash(config.adminPassword, config.bcryptRounds),
        role: "ADMIN",
        emailVerified: true,
      },
    });
    console.log(`Admin account created for ${config.adminEmail}`);
  } else if (existing.role !== "ADMIN") {
    await prisma.user.update({ where: { id: existing.id }, data: { role: "ADMIN", emailVerified: true } });
    console.log(`Existing account ${config.adminEmail} promoted to ADMIN`);
  }
}

// Housekeeping. Revoked refresh tokens are kept 30 days so reuse can still be detected.
async function cleanupTokens() {
  const now = new Date();
  const revokedCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await prisma.refreshToken.deleteMany({
    where: { OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: revokedCutoff } }] },
  });
  await prisma.authToken.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { usedAt: { not: null } }] } });
}

ensureAdmin().catch((err) => console.error("ensureAdmin failed:", err.message));
setInterval(() => cleanupTokens().catch((err) => console.error("cleanupTokens failed:", err.message)), 60 * 60 * 1000).unref();

app.listen(config.port, () => console.log(`auth-service listening on ${config.port}`));
