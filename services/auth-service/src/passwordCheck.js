// "Is this still the account owner?" Asked by order-service before payout details are changed.
// Counted per user in Redis, so a stolen access token cannot be used to guess the password.
import Redis from "ioredis";
import bcrypt from "bcryptjs";
import { config } from "./config.js";
import { prisma } from "./db.js";

const MAX_ATTEMPTS = 5;
const WINDOW_SECONDS = 15 * 60;

// Unlike the mail queue's connection this one gives up quickly: with Redis down the check fails closed.
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
redis.on("error", (err) => console.error("passwordCheck redis error:", err.message));

export async function verifyPassword(req, res) {
  const { password } = req.body ?? {};
  if (typeof password !== "string" || !password || password.length > 200) {
    return res.status(400).json({ error: "password is required" });
  }

  const key = `pwcheck:${req.params.id}`;
  let attempts;
  try {
    // Count first, then compare: parallel guesses cannot all slip past the limit.
    attempts = await redis.incr(key);
    if (attempts === 1) await redis.expire(key, WINDOW_SECONDS);
  } catch (err) {
    console.error("passwordCheck failed:", err.message);
    return res.status(503).json({ error: "Please try again in a moment." });
  }
  if (attempts > MAX_ATTEMPTS) return res.status(429).json({ error: "Too many wrong passwords. Try again in 15 minutes." });

  const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { passwordHash: true } });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) return res.json({ valid: false });

  await redis.del(key).catch(() => {});
  res.json({ valid: true });
}
