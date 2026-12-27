import crypto from "crypto";

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// Identity forwarded by the API gateway after it verified the user's JWT. The x-gateway-secret
// header proves the request really came through the gateway: the service port is also reachable
// directly, and without this check anyone could send their own x-user-id.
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

// Service-to-service calls (inventory-service -> order-service). The gateway strips x-internal-secret from
// client requests and blocks /api/orders/internal, so only services on the Docker network can get here.
export function requireInternalSecret(req, res, next) {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  if (!secret || !safeEqual(req.headers["x-internal-secret"], secret)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}
