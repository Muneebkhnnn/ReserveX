import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import dotenv from "dotenv";
import { rateLimiter } from "./middleware/rateLimiter.js";
import { authenticate, requireRole, stripIdentityHeaders } from "./middleware/auth.js";
import { cors, trustProxy } from "./middleware/network.js";

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET;
const GATEWAY_SECRET = process.env.INTERNAL_SERVICE_SECRET;
if (!JWT_SECRET || !GATEWAY_SECRET) {
  console.error("api-gateway: JWT_SECRET and INTERNAL_SERVICE_SECRET are required");
  process.exit(1);
}

const ORDER_URL = process.env.ORDER_SERVICE_URL || "http://order-service:4003";
const INVENTORY_URL = process.env.INVENTORY_SERVICE_URL || "http://inventory-service:4002";
const AUTH_URL = process.env.AUTH_SERVICE_URL || "http://auth-service:4001";

const requireAuth = authenticate({ jwtSecret: JWT_SECRET, gatewaySecret: GATEWAY_SECRET });

const proxyTo = (target, prefix) =>
  createProxyMiddleware({
    target,
    changeOrigin: true,
    pathRewrite: { [`^${prefix}`]: "" },
  });

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const app = express();
app.disable("x-powered-by");
trustProxy(app);
app.use(cors());

// Liveness only (Docker / Cloud Run), so it is before the rate limiter.
app.get("/health", (req, res) => res.json({ status: "ok" }));

// Identity headers are set only by this gateway, never by clients.
app.use(stripIdentityHeaders);

// Stripe webhook — no public-client rate limiting, no JWT (Stripe signs it instead).
// Express strips the mount path, so the proxy would otherwise forward this to "/" (the create-order route)
// instead of "/webhooks/stripe". The target path is therefore fixed explicitly.
app.use(
  "/api/orders/webhooks/stripe",
  createProxyMiddleware({
    target: ORDER_URL,
    changeOrigin: true,
    pathRewrite: () => "/webhooks/stripe",
  })
);

app.get("/payment-success", (req, res) => {
  const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";

  // session_id comes from the URL, so it must be escaped before going into HTML.
  res.send(`
    <h1>Payment Successful</h1>
    <p>Your payment has been received.</p>
    <p>Session ID: ${escapeHtml(sessionId || "N/A")}</p>
    <p>Your ticket is being confirmed.</p>
  `);
});

// Stripe sends people here when they back out of Checkout.
app.get("/payment-cancelled", (req, res) => {
  const orderId = typeof req.query.order_id === "string" && /^[\w-]{1,64}$/.test(req.query.order_id) ? req.query.order_id : "";

  res.send(`
    <h1>Payment cancelled</h1>
    <p>No payment was taken.</p>
    <p>Your tickets stay reserved for a few minutes so you can try again.${
      orderId
        ? ` To release them straight away, cancel the order: <code>POST /api/orders/${escapeHtml(orderId)}/cancel</code>.`
        : ""
    }</p>
  `);
});

// Door scanning. Registered BEFORE the global limiter on purpose: that one allows 60 requests a minute per IP,
// and all the scanners at a venue usually share one Wi-Fi address. It gets its own, much higher limit per
// organizer account instead (authentication comes first, so anonymous requests never reach the service).
app.post(
  "/api/host/events/:eventId/check-in",
  requireAuth,
  requireRole("ORGANIZER"),
  rateLimiter({ name: "checkin", windowMs: 60_000, max: 600 }),
  createProxyMiddleware({
    target: INVENTORY_URL,
    changeOrigin: true,
    pathRewrite: (path) => `/host${path.replace(/^\/api\/host/, "")}`,
  })
);

// Global client rate limiter
app.use(rateLimiter({ name: "global", windowMs: 60_000, max: Number(process.env.RATE_LIMIT_GLOBAL_MAX) || 60 }));

// Auth service. Only these routes work without a token; everything else under /api/auth
// (/me, /logout-all, /organizer/*, /admin/*) needs a valid access token.
const PUBLIC_AUTH_ROUTES = new Set([
  "POST /register",
  "POST /login",
  "POST /refresh",
  "POST /logout",
  "POST /forgot-password",
  "POST /reset-password",
  "POST /resend-verification",
  "GET /verify-email",
  "POST /verify-email",
]);
// Credential-guessing and email-sending routes get a much tighter limit than the global one.
const sensitiveAuthLimiter = rateLimiter({ name: "auth", windowMs: 60_000, max: 10 });
const SENSITIVE_AUTH_ROUTES = new Set([
  "POST /register",
  "POST /login",
  "POST /forgot-password",
  "POST /reset-password",
  "POST /resend-verification",
]);

app.use(
  "/api/auth",
  (req, res, next) => {
    // Fails closed: anything not listed requires a token.
    const route = `${req.method} ${req.path}`;
    if (SENSITIVE_AUTH_ROUTES.has(route)) return sensitiveAuthLimiter(req, res, next);
    next();
  },
  (req, res, next) => (PUBLIC_AUTH_ROUTES.has(`${req.method} ${req.path}`) ? next() : requireAuth(req, res, next)),
  proxyTo(AUTH_URL, "/api/auth")
);

// Order-service's internal API (inventory-service tells it about cancelled events, ...) is for services only.
app.use("/api/orders/internal", (req, res) => res.status(404).json({ error: "Not found" }));

// Payouts live in order-service but have their own public paths.
app.use(["/api/orders/payouts", "/api/orders/admin"], (req, res) => res.status(404).json({ error: "Not found" }));

const payoutLimiter = rateLimiter({ name: "payouts", windowMs: 10_000, max: 5 });
for (const [prefix, role, target] of [
  ["/api/payouts", "ORGANIZER", "/payouts"],
  ["/api/admin/payouts", "ADMIN", "/admin/payouts"],
]) {
  app.use(
    prefix,
    requireAuth,
    requireRole(role),
    (req, res, next) => (req.method === "GET" ? next() : payoutLimiter(req, res, next)),
    createProxyMiddleware({
      target: ORDER_URL,
      changeOrigin: true,
      pathRewrite: (path) => `${target}${path.replace(new RegExp(`^${prefix}`), "")}`,
    })
  );
}

// Orders: authenticated. The order service takes the user from the verified token, never from the body.
// The tight limiter protects booking (POST); reading your orders is only covered by the global limiter.
const ordersWriteLimiter = rateLimiter({ name: "orders", windowMs: 10_000, max: 5 });
app.use(
  "/api/orders",
  requireAuth,
  (req, res, next) => (req.method === "GET" ? next() : ordersWriteLimiter(req, res, next)),
  proxyTo(ORDER_URL, "/api/orders")
);

// Waitlist: customers join, check their place or leave. Claiming an offer is POST /api/orders.
const waitlistLimiter = rateLimiter({ name: "waitlist", windowMs: 10_000, max: 5 });
app.use(
  "/api/waitlist",
  requireAuth,
  (req, res, next) => (req.method === "GET" ? next() : waitlistLimiter(req, res, next)),
  createProxyMiddleware({
    target: INVENTORY_URL,
    changeOrigin: true,
    pathRewrite: (path) => `/waitlist${path.replace(/^\/api\/waitlist/, "")}`,
  })
);

// Organizer tools (events, ticket inventory, capacity planning). ORGANIZER role only; the inventory
// service checks the gateway identity again. The mount point is stripped by Express, so the /host
// prefix is added back explicitly (robust whichever way the proxy library reports the path).
app.use(
  "/api/host",
  requireAuth,
  requireRole("ORGANIZER"),
  rateLimiter({ name: "host", windowMs: 10_000, max: 20 }),
  createProxyMiddleware({
    target: INVENTORY_URL,
    changeOrigin: true,
    pathRewrite: (path) => `/host${path.replace(/^\/api\/host/, "")}`,
  })
);

// A ticket row says who holds it, so tickets are internal. The public sees events and availability.
app.use("/api/inventory/tickets", (req, res) => res.status(404).json({ error: "Not found" }));

// Inventory: read-only through the public API. Reserve / sell / release are driven by the
// order service, so letting clients POST to them here would bypass the order flow entirely.
app.use(
  "/api/inventory",
  (req, res, next) =>
    req.method === "GET" || req.method === "HEAD"
      ? next()
      : res.status(403).json({ error: "Not available through the public API" }),
  proxyTo(INVENTORY_URL, "/api/inventory")
);

app.use((req, res) => res.status(404).json({ error: "Not found" }));

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => console.log(`api-gateway listening on ${PORT}`));

/* The client only talks to the API Gateway on port 3000. The gateway verifies the access token (JWT),
rate limits, and forwards the verified identity to the service as x-user-* headers plus x-gateway-secret.
It then rewrites the path and proxies the request to the target service on the Docker network. */
