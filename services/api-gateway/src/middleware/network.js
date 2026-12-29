// Settings that matter once the gateway is deployed.

// Behind a proxy (Cloud Run, nginx, a load balancer) req.ip is the proxy, so every anonymous visitor would share
// one rate limit. TRUST_PROXY = the number of proxies in front of the gateway; Express then takes the client
// address from X-Forwarded-For. Never set it higher than the real number: clients could then fake their address.
export function trustProxy(app, value = process.env.TRUST_PROXY) {
  if (!value) return;
  if (!/^\d+$/.test(value)) throw new Error(`TRUST_PROXY must be a number of proxies, got "${value}"`);
  app.set("trust proxy", Number(value));
}

// Only needed when the frontend is served from another origin than the API. Comma-separated exact origins.
// No cookies are used (tokens travel in the Authorization header), so credentials are not allowed.
export function cors(value = process.env.CORS_ORIGINS || "") {
  const allowed = new Set(value.split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean));
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!allowed.size || !origin) return next();
    res.vary("Origin");
    if (!allowed.has(origin)) return next(); // no CORS headers: the browser blocks the response
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Expose-Headers", "X-RateLimit-Limit, X-RateLimit-Remaining");
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
      res.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.set("Access-Control-Max-Age", "600");
      return res.status(204).end(); // preflights are answered here and do not count against rate limits
    }
    next();
  };
}
