import jwt from "jsonwebtoken";

const JWT_ISSUER = "reservex-auth"; // must match auth-service

// Headers that carry identity between the gateway and the services. Clients must never be
// able to supply them, so they are stripped from every incoming request first.
const IDENTITY_HEADERS = ["x-user-id", "x-user-role", "x-user-email", "x-gateway-secret", "x-internal-secret"];

export function stripIdentityHeaders(req, _res, next) {
  for (const h of IDENTITY_HEADERS) delete req.headers[h];
  next();
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  return scheme && scheme.toLowerCase() === "bearer" && token ? token : null;
}

function reject(res, error, code) {
  res.set("WWW-Authenticate", "Bearer");
  return res.status(401).json({ error, ...(code ? { code } : {}) });
}

// Verifies the access token and forwards the identity to the upstream service as headers.
// x-gateway-secret proves to the service that the headers came from the gateway and not from a
// client that reached the service port directly. It is deliberately NOT x-internal-secret,
// because that header guards the service-to-service endpoints (sell, release, ...).
export function authenticate({ jwtSecret, gatewaySecret }) {
  return (req, res, next) => {
    const token = bearerToken(req);
    if (!token) return reject(res, "Missing bearer token");

    let claims;
    try {
      claims = jwt.verify(token, jwtSecret, { algorithms: ["HS256"], issuer: JWT_ISSUER });
    } catch (err) {
      if (err.name === "TokenExpiredError") return reject(res, "Access token expired", "TOKEN_EXPIRED");
      return reject(res, "Invalid token", "INVALID_TOKEN");
    }
    if (!claims.sub) return reject(res, "Invalid token", "INVALID_TOKEN");

    req.auth = { userId: claims.sub, role: claims.role || "USER", email: claims.email };
    req.headers["x-user-id"] = req.auth.userId;
    req.headers["x-user-role"] = req.auth.role;
    if (claims.email) req.headers["x-user-email"] = claims.email;
    req.headers["x-gateway-secret"] = gatewaySecret;
    delete req.headers.authorization; // services never need the raw token
    next();
  };
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.auth?.role) ? next() : res.status(403).json({ error: "Forbidden" });
