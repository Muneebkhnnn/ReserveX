import http from "http";
http.createServer((req, res) => {
  const m = req.url.match(/^\/users\/(.+)$/);
  if (!m || req.headers["x-internal-secret"] !== "testsecret-internal") { res.statusCode = 403; return res.end("{}"); }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ user: { id: m[1], email: `${m[1]}@test.local` } }));
}).listen(4001);
