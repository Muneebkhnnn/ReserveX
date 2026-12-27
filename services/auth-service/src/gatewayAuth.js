import crypto from "crypto";
import { config } from "./config.js";

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Service-to-service calls (order-service -> auth-service).
export function requireInternalSecret(req, res, next) {
  if (!safeEqual(req.headers["x-internal-secret"], config.internalSecret)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// Identity forwarded by the API gateway after it verified the user's JWT.
// A separate header from x-internal-secret on purpose: the gateway attaches this one to
// user requests, so it must never unlock the service-to-service endpoints.
export function requireGatewayAuth(req, res, next) {
  const userId = req.headers["x-user-id"];
  if (!safeEqual(req.headers["x-gateway-secret"], config.internalSecret) || !userId) {
    return res.status(401).json({ error: "Authentication required" });
  }
  req.auth = {
    userId: String(userId),
    role: req.headers["x-user-role"] || "USER",
    email: req.headers["x-user-email"],
  };
  next();
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.auth?.role) ? next() : res.status(403).json({ error: "Forbidden" });
