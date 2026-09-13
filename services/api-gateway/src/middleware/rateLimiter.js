import "dotenv/config";
import Redis from "ioredis";
import { randomUUID } from "crypto";

const redis = new Redis(process.env.REDIS_URL || "redis://redis:6379");

// More accurate than a fixed-window counter as when fixed window gets filled then user need to wait for the window to become empty entirely and then make requsts but with sliding window each requsts comes and get stored while the previous automically cleans up

const slidingWindowScript = `
  redis.call("ZREMRANGEBYSCORE", KEYS[1], 0, ARGV[1])
  local count = redis.call("ZCARD", KEYS[1])
  if count >= tonumber(ARGV[3]) then
    redis.call("PEXPIRE", KEYS[1], ARGV[2])
    return {0, count}
  end
  redis.call("ZADD", KEYS[1], ARGV[4], ARGV[5])
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
  return {1, count + 1}
`;

export function rateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  return async (req, res, next) => {
    const identifier = req.headers["x-api-key"] || req.ip;
    const key = `rl:${identifier}`;
    const now = Date.now();
    const windowStart = now - windowMs;
    const member = `${now}-${randomUUID()}`;

    try {
      const [allowed, count] = await redis.eval(
        slidingWindowScript,
        1,
        key,
        windowStart,
        windowMs,
        max,
        now,
        member
      );

      res.set("X-RateLimit-Limit", String(max));
      res.set("X-RateLimit-Remaining", String(Math.max(0, max - count)));

      if (!allowed) {
        return res.status(429).json({ error: "Too many requests, slow down" });
      }

      next();
    } catch (err) {
      console.error("rateLimiter error:", err);
      next();
    }
  };
}
