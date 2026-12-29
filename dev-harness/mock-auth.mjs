import http from "http";
// Stand-in for auth-service's two internal routes. The "right" password is always correct-password.
http.createServer((req, res) => {
  const m = req.url.match(/^\/users\/([^/]+)(\/verify-password)?$/);
  if (!m || req.headers["x-internal-secret"] !== "testsecret-internal") { res.statusCode = 403; return res.end("{}"); }
  res.setHeader("content-type", "application/json");
  if (!m[2]) return res.end(JSON.stringify({ user: { id: m[1], email: `${m[1]}@test.local` } }));
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => res.end(JSON.stringify({ valid: JSON.parse(body).password === "correct-password" })));
}).listen(4001);
