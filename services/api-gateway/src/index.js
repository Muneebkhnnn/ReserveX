import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import dotenv from "dotenv";
import { rateLimiter } from "./middleware/rateLimiter.js";

dotenv.config();

const app = express();

// Stripe webhook — no public-client rate limiting
app.use(
  "/api/orders/webhooks/stripe",
  createProxyMiddleware({
    target:
      process.env.ORDER_SERVICE_URL || "http://order-service:4003",
    changeOrigin: true,
    pathRewrite: {
      "^/api/orders": "",
    },
  })
);

app.get("/payment-success", (req, res) => {
  const { session_id } = req.query;

  res.send(`
    <h1>Payment Successful</h1>
    <p>Your payment has been received.</p>
    <p>Session ID: ${session_id || "N/A"}</p>
    <p>Your ticket is being confirmed.</p>
  `);
});

// Global client rate limiter
app.use(rateLimiter({ windowMs: 60_000, max: 60 }));

// Orders
app.use(
  "/api/orders",
  rateLimiter({ windowMs: 10_000, max: 5 }),
  createProxyMiddleware({
    target:
      process.env.ORDER_SERVICE_URL || "http://order-service:4003",
    changeOrigin: true,
    pathRewrite: {
      "^/api/orders": "",
    },
  })
);

// Inventory
app.use(
  "/api/inventory",
  createProxyMiddleware({
    target:
      process.env.INVENTORY_SERVICE_URL || "http://inventory-service:4002",
    changeOrigin: true,
    pathRewrite: {
      "^/api/inventory": "",
    },
  })
);

// Auth
app.use(
  "/api/auth",
  createProxyMiddleware({
    target:
      process.env.AUTH_SERVICE_URL || "http://auth-service:4001",
    changeOrigin: true,
    pathRewrite: {
      "^/api/auth": "",
    },
  })
);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () =>
  console.log(`api-gateway listening on ${PORT}`)
);

/* The client only talks to the API Gateway on port 3000. The gateway matches /api/auth, applies middleware like rate limiting if needed, rewrites the path, and proxies the request to the port where the auth service is running (auth-service:4001) on Docker . The auth service then handles the request and writes to auth_db */