import "dotenv/config";
import Redis from "ioredis";
import { randomUUID } from "crypto";

const redis = new Redis(process.env.REDIS_URL || "redis://redis:6379");

// SET NX PX gives us atomic "acquire if free, with an expiry" in one round trip.
// Release uses a Lua script so we only delete the lock if we still own it —


export async function withLock(key, ttlMs, fn) {
  const token = randomUUID();
  const lockKey = `lock:${key}`;
  let acquired = false;

  try {
    acquired = Boolean(await redis.set(lockKey, token, "PX", ttlMs, "NX"));
  } catch (err) {
    console.warn("Redis lock unavailable; falling back to PostgreSQL concurrency control:", err.message);
    return fn();
  }

  if (!acquired) {
    const err = new Error("Could not acquire lock, resource busy");
    err.code = "LOCK_BUSY";
    throw err;
  }

  try {
    return await fn();
  } finally {
    try {
      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;
      await redis.eval(releaseScript, 1, lockKey, token);
    } catch (err) {
      console.warn("Failed to release Redis lock:", err.message);
    }
  }
}

// The Lua release script checks that the lock still belongs to this caller before deleting it.
