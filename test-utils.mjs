// Shared helpers for the demo / load-test scripts now that the API requires authentication.
import crypto from "crypto";
import fs from "fs";

function envValue(name) {
  if (process.env[name]) return process.env[name];
  // fall back to the auth-service .env so the scripts work without exporting anything
  try {
    const text = fs.readFileSync(new URL("./services/auth-service/.env", import.meta.url), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
    if (line) return line.slice(name.length + 1).trim();
  } catch {}
  throw new Error(`${name} is not set (export it or keep it in services/auth-service/.env)`);
}

const b64url = (input) => Buffer.from(input).toString("base64url");

// Mints an access token exactly like auth-service does (HS256, same issuer), without calling /login.
// Handy for load tests: logging in 1,000 users would mostly benchmark bcrypt.
export function signAccessToken(userId, role = "USER", ttlSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ role, iss: "reservex-auth", sub: userId, iat: now, exp: now + ttlSeconds })
  );
  const signature = crypto
    .createHmac("sha256", envValue("JWT_SECRET"))
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export const authHeader = (userId, role) => ({ Authorization: `Bearer ${signAccessToken(userId, role)}` });

// For scripts that call a service port directly (bypassing the gateway): the same headers
// the gateway would have added after verifying a token.
export function gatewayHeaders(userId, role = "USER") {
  return {
    "x-user-id": userId,
    "x-user-role": role,
    "x-gateway-secret": envValue("INTERNAL_SERVICE_SECRET"),
  };
}
