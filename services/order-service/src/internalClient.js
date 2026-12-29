import "dotenv/config";
import fetch from "node-fetch";

export const INVENTORY_URL = process.env.INVENTORY_SERVICE_URL || "http://inventory-service:4002";
export const AUTH_URL = process.env.AUTH_SERVICE_URL || "http://auth-service:4001";
const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET;

export function internalHeaders() {
  return { "Content-Type": "application/json", "x-internal-secret": INTERNAL_SECRET };
}

export async function callInventoryOrThrow(path, body) {
  const res = await fetch(`${INVENTORY_URL}${path}`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`inventory-service ${path} failed: ${res.status} ${text}`);
  }
  return res;
}

// Like callInventoryOrThrow, but hands back the status and body so the caller can pass inventory's
// answer (409 sold out, limit exceeded, ...) on to the customer. A timeout keeps a slow inventory
// service from tying up customer requests.
export async function callInventory(path, body, { timeoutMs = 8000 } = {}) {
  const res = await fetch(`${INVENTORY_URL}${path}`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: json };
}

export async function resolveUserEmail(userId) {
  try {
    const res = await fetch(`${AUTH_URL}/users/${userId}`, { headers: internalHeaders() });

    if (res.status === 404) return null; 

    if (!res.ok) {
      console.error(`resolveUserEmail: auth-service returned ${res.status} for user ${userId}`);
      return null;
    }

    const body = await res.json();
    return body.user?.email ?? null;
  } catch (err) {
    // auth-service unreachable entirely 
    console.error(`resolveUserEmail: failed to reach auth-service for user ${userId}:`, err.message);
    return null;
  }
}

// Like resolveUserEmail, but tells "this user has no email / does not exist" apart from "auth-service is not
// answering right now". Emails that must not be lost (refunds) are retried in the second case.
export async function lookupUserEmail(userId) {
  try {
    const res = await fetch(`${AUTH_URL}/users/${userId}`, { headers: internalHeaders(), signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return { status: "missing", email: null };
    if (!res.ok) return { status: "unavailable", email: null };
    const body = await res.json();
    return { status: "ok", email: body.user?.email ?? null };
  } catch (err) {
    console.error(`lookupUserEmail: failed to reach auth-service for user ${userId}:`, err.message);
    return { status: "unavailable", email: null };
  }
}

// { status: "ok" | "wrong" | "locked" | "unavailable" }. Never logs the password.
export async function checkPassword(userId, password) {
  try {
    const res = await fetch(`${AUTH_URL}/users/${encodeURIComponent(userId)}/verify-password`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 429) return { status: "locked" };
    if (!res.ok) return { status: "unavailable" };
    return { status: (await res.json()).valid === true ? "ok" : "wrong" };
  } catch (err) {
    console.error("checkPassword: failed to reach auth-service:", err.message);
    return { status: "unavailable" };
  }
}
