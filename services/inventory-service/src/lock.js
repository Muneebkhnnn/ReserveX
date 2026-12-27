import "dotenv/config";
import Redis from "ioredis";
import { randomUUID } from "crypto";

// Redis is only an optimisation here (it cuts contention before Postgres is touched).
// Correctness lives in the DB, so when Redis is down we must fail OPEN *quickly*.
//
// ioredis defaults are the opposite of that: commands are queued while it reconnects
// and retried up to 20 times, so each request would hang ~10s before the fallback ran.
const redis = new Redis(process.env.REDIS_URL || "redis://redis:6379", {
  enableOfflineQueue: false, // reject immediately when not connected instead of queueing
  maxRetriesPerRequest: 1, // Number of times to retry a failed command before throwing an error
  connectTimeout: 500,
  commandTimeout: 200, // a healthy Redis answers in ~1ms; never wait longer than this
});

redis.on("error", () => {}); // errors are handled per call below; avoids log spam + unhandled 'error' events

// Tiny circuit breaker: after a Redis failure, skip Redis entirely for a few seconds
// so we don't pay even the 200ms timeout on every request while it is down.
const BREAKER_OPEN_MS = 5000;
let redisDownUntil = 0;

const RELEASE_SCRIPT = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

export async function withLock(key, ttlMs, fn) {
  // if down Go straight to Postgres.
  if (Date.now() < redisDownUntil) return fn();

  const token = randomUUID();
  const lockKey = `lock:${key}`;
  let acquired = false;

  try {
    acquired = Boolean(await redis.set(lockKey, token, "PX", ttlMs, "NX")); //"PX", ttlMs sets the expiration time in milliseconds, and "NX" ensures that the key is set only if it does not already exist.
  } catch (err) {
    redisDownUntil = Date.now() + BREAKER_OPEN_MS;
    console.warn("Redis lock unavailable; falling back to PostgreSQL:", err.message);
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
    // The Lua release script checks that the lock still belongs to this caller before deleting it.
    redis.eval(RELEASE_SCRIPT, 1, lockKey, token).catch((err) =>
      console.warn("Failed to release Redis lock:", err.message)
    );
  }
}