import crypto from "crypto";

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Identity forwarded by the API gateway after it verified the user's JWT. x-gateway-secret proves
// the request came through the gateway: this port is also reachable directly, and without the
// check anyone could send their own x-user-id / x-user-role.
export function requireGatewayAuth(req, res, next) {
  const userId = req.headers["x-user-id"];
  const secret = process.env.INTERNAL_SERVICE_SECRET;

  if (!secret || !safeEqual(req.headers["x-gateway-secret"], secret) || !userId) {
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

// Service-to-service calls (order-service -> inventory-service).
export function requireInternalSecret(req, res, next) {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!secret || !safeEqual(req.headers["x-internal-secret"], secret)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}
