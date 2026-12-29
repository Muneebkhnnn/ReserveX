// Password re-check with the REAL auth-service, and the gateway's deployment settings.
// Run after:  REAL_AUTH=1 timeout 120 /tmp/rx3/fresh.sh
import fs from "fs";
import { execSync, spawn } from "child_process";

const GW = "http://localhost:3000";
let pass = 0, fail = 0;
const ok = (c, name, extra = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"}  ${name}${c ? "" : "   -> " + extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redis = (cmd) => execSync(`redis-cli ${cmd}`, { encoding: "utf8" }).trim();
const resetLimits = () => execSync(`redis-cli --scan --pattern 'rl:*' | xargs -r redis-cli del >/dev/null`, { shell: "/bin/bash" });
const sql = (db, text) => execSync(`PGPASSWORD=rx psql -h localhost -U rx -d ${db} -tAq -c ${JSON.stringify(text)}`, { encoding: "utf8" }).trim();
async function call(method, path, { body, token, headers = {}, keep } = {}) {
  if (!keep) resetLimits();
  const res = await fetch(GW + path, { method, headers: { ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: body && JSON.stringify(body) });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, headers: res.headers };
}
const login = async (email, password) => (await call("POST", "/api/auth/login", { body: { email, password } })).json;

console.log("\n--- password re-check (real auth-service)");
const email = "org@test.local", password = "organizer-pass-1";
await call("POST", "/api/auth/register", { body: { email, password } });
let s = await login(email, password);
await call("POST", "/api/auth/organizer/apply", { token: s.accessToken, body: { organizerName: "Test Org" } });
const admin = await login("admin@test.local", "admin-password-1");
await call("POST", `/api/auth/admin/organizers/${s.user.id}/approve`, { token: admin.accessToken });
s = await login(email, password);
ok(s.user.role === "ORGANIZER", "organizer registered and approved", JSON.stringify(s.user));
const put = (pw, upiId = "asha@okaxis") => call("PUT", "/api/payouts/method", { token: s.accessToken, body: { type: "UPI", upiId, password: pw } });
let r = await put(password);
ok(r.status === 200 && !r.text.includes(password), "right password saves the details", r.text);
r = await put("wrong-pass-1", "thief@okaxis");
ok(r.status === 403, "wrong password -> 403", r.text);
for (let i = 0; i < 4; i++) await put("wrong-pass-1");
r = await put(password);
ok(r.status === 429 && r.json.code === "TOO_MANY_ATTEMPTS", "after 5 wrong tries even the right password is locked out", r.text);
ok(Number(redis(`ttl pwcheck:${s.user.id}`)) > 800, "lock expires after 15 minutes");
redis(`del pwcheck:${s.user.id}`);
r = await put(password, "new@okaxis");
ok(r.status === 200, "works again after the lock expires", r.text);
for (let i = 0; i < 6; i++) { r = await put(password); }
ok(r.status === 200, "correct passwords are never counted", r.text);
await put("x-wrong-pass");
const guesses = await Promise.all(Array.from({ length: 4 }, () => put("x-wrong-pass")));
ok((await put(password)).status === 429, "parallel guesses are all counted", guesses.map((g) => g.status).join());
r = await call("POST", `/api/auth/users/${s.user.id}/verify-password`, { token: s.accessToken, body: { password } });
ok(r.status === 403, "the check is not callable through the gateway", `${r.status} ${r.text}`);
const logs = ["auth-service", "order-service", "api-gateway"].map((n) => fs.readFileSync(`${n}.log`, "utf8")).join("");
ok(!logs.includes(password) && !logs.includes("wrong-pass"), "no password in any log");
ok(!sql("ord_test", `SELECT encrypted || hint FROM "PayoutMethod"`).includes(password), "password not stored with the details");

async function gateway(env) {
  execSync(`for p in $(ps -eo pid,args | grep "[n]ode src/gw-entry.js" | awk '{print $1}'); do kill $p; done; fuser -k 3000/tcp >/dev/null 2>&1 || true`, { shell: "/bin/bash" });
  await sleep(500);
  fs.copyFileSync("api-gateway/src/index.js", "api-gateway/src/gw-entry.js");
  spawn("node", ["src/gw-entry.js"], { cwd: "api-gateway", detached: true, stdio: "ignore", env: { ...process.env, PORT: "3000", JWT_SECRET: "testsecret-jwt", INTERNAL_SERVICE_SECRET: "testsecret-internal",
    REDIS_URL: "redis://localhost:6379", AUTH_SERVICE_URL: "http://localhost:4001", ORDER_SERVICE_URL: "http://localhost:4003", INVENTORY_SERVICE_URL: "http://localhost:4002", ...env } }).unref();
  for (let i = 0; i < 30; i++) { await sleep(300); if (await fetch(GW + "/health").then((x) => x.ok).catch(() => false)) return; }
  throw new Error("gateway did not start");
}
const remaining = async (ip) => Number((await call("GET", "/api/inventory/events", { keep: true, headers: { "x-forwarded-for": ip } })).headers.get("x-ratelimit-remaining"));

console.log("\n--- rate limit behind a proxy");
await gateway({});
resetLimits();
ok((await remaining("1.1.1.1")) === 59 && (await remaining("2.2.2.2")) === 58, "without TRUST_PROXY the header is ignored (one shared counter)");
await gateway({ TRUST_PROXY: "1", RATE_LIMIT_GLOBAL_MAX: "5" });
resetLimits();
ok((await remaining("1.1.1.1")) === 4 && (await remaining("2.2.2.2")) === 4, "with TRUST_PROXY=1 each client has its own counter");
ok((await remaining("9.9.9.9, 1.1.1.1")) === 3, "a forged entry left of the proxy's is ignored");
for (let i = 0; i < 4; i++) await remaining("2.2.2.2");
r = await call("GET", "/api/inventory/events", { keep: true, headers: { "x-forwarded-for": "2.2.2.2" } });
ok(r.status === 429, "RATE_LIMIT_GLOBAL_MAX is applied", r.status);
ok((await call("GET", "/health", { keep: true, headers: { "x-forwarded-for": "2.2.2.2" } })).status === 200, "/health is not rate limited");

console.log("\n--- CORS");
const preflight = (origin) => call("OPTIONS", "/api/orders", { headers: { origin, "access-control-request-method": "POST" } });
await gateway({ CORS_ORIGINS: "https://app.example.com/" });
r = await preflight("https://app.example.com");
ok(r.status === 204 && r.headers.get("access-control-allow-origin") === "https://app.example.com" && r.headers.get("access-control-allow-headers").includes("Authorization"), "preflight from the allowed origin", r.status);
r = await call("GET", "/api/inventory/events", { headers: { origin: "https://app.example.com" } });
ok(r.status === 200 && r.headers.get("access-control-allow-origin") === "https://app.example.com", "proxied response carries the header", r.status);
r = await call("GET", "/api/orders", { headers: { origin: "https://app.example.com" } });
ok(r.status === 401 && r.headers.get("access-control-allow-origin") !== null, "so do errors, so the app can read them");
r = await preflight("https://evil.example.com");
ok(r.headers.get("access-control-allow-origin") === null, "another origin gets no CORS headers");
await gateway({});
r = await preflight("https://app.example.com");
ok(r.headers.get("access-control-allow-origin") === null, "CORS is off by default");
execSync(`fuser -k 3000/tcp >/dev/null 2>&1 || true; rm -f api-gateway/src/gw-entry.js`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
