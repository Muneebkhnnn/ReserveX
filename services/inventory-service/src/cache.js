// Redis read-through cache for the public event endpoints (the catalogue is read far more often than it changes).
//
//  - Entries live PUBLIC_CACHE_TTL_SECONDS (default 5, 0 turns the cache off) with +-20% jitter, so a popular page
//    does not expire everywhere at the same moment.
//  - Host changes (edit, publish, pause, resume, cancel, images) call invalidateEventCache(), which bumps a version
//    number that is part of every key: O(1), no key scanning, and the old entries simply age out.
//  - Ticket sales do NOT invalidate. `available` / `soldOut` / `salesOpen` can be up to one TTL old; the booking
//    path never uses them (it checks the database), so this can only make a page slightly optimistic.
//  - Concurrent identical misses inside one instance share a single database query (single flight).
//  - Redis is an optimisation: when it is down every call goes straight to Postgres (same fail-open breaker as
//    lock.js), and a failed invalidation is bounded by the TTL.
import "dotenv/config";
import Redis from "ioredis";
import crypto from "crypto";

const redis = new Redis(process.env.REDIS_URL || "redis://redis:6379", {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 500,
  commandTimeout: 200,
});
redis.on("error", () => {});

const NS = "cache:events:";
const VERSION_KEY = `${NS}version`;
const BREAKER_OPEN_MS = 5000;
let downUntil = 0;
const trip = () => { downUntil = Date.now() + BREAKER_OPEN_MS; };

const ttlMs = () => Math.max(0, Number(process.env.PUBLIC_CACHE_TTL_SECONDS ?? 5)) * 1000;
const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
const enabled = () => ttlMs() > 0 && Date.now() >= downUntil;

const inflight = new Map();

async function readThrough(key, compute) {
  try {
    const raw = await redis.get(key);
    if (raw !== null) return { value: JSON.parse(raw), status: "HIT" };
  } catch {
    trip();
    return { value: await compute(), status: "BYPASS" };
  }

  let flight = inflight.get(key);
  const leader = !flight;
  if (leader) {
    flight = compute().finally(() => inflight.delete(key));
    inflight.set(key, flight);
  }
  const value = await flight;
  if (leader) await redis.set(key, JSON.stringify(value), "PX", jitter(ttlMs())).catch(trip);
  return { value, status: "MISS" };
}

// `compute` returns a JSON-serialisable value. Returns { value, status: "HIT" | "MISS" | "BYPASS" } for X-Cache.
export async function cachedPublic(kind, keyParts, compute) {
  if (!enabled()) return { value: await compute(), status: "BYPASS" };
  let version;
  try {
    version = (await redis.get(VERSION_KEY)) ?? "0";
  } catch {
    trip();
    return { value: await compute(), status: "BYPASS" };
  }
  const digest = crypto.createHash("sha1").update(JSON.stringify(keyParts)).digest("hex");
  return readThrough(`${NS}${kind}:${version}:${digest}`, compute);
}

// Call AFTER the database change has committed.
export async function invalidateEventCache() {
  if (Date.now() < downUntil) return;
  try {
    await redis.incr(VERSION_KEY);
  } catch {
    trip();
  }
}
