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
