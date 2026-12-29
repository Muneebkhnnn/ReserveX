// Writes the values from fill-me.env into every services/*/.env and frontend/.env. Safe to rerun.
import fs from "fs";
import crypto from "crypto";
if (!fs.existsSync("fill-me.env")) throw new Error("Copy fill-me.env.example to fill-me.env first");
const lines = fs.readFileSync("fill-me.env", "utf8").split("\n");
const values = {};
for (const [i, line] of lines.entries()) {
  const m = line.match(/^([A-Z_]+)=([^#]*)/);
  if (!m) continue;
  let v = m[2].trim();
  if (!v && /^(JWT_SECRET|INTERNAL_SERVICE_SECRET|TICKET_SIGNING_SECRET|PAYOUT_ENCRYPTION_KEY)$/.test(m[1])) {
    v = crypto.randomBytes(32).toString("hex");
    lines[i] = `${m[1]}=${v}`;
  }
  if (v) values[m[1]] = v; else console.warn(`still empty: ${m[1]}`);
}
fs.writeFileSync("fill-me.env", lines.join("\n"));
for (const s of fs.readdirSync("services")) {
  const example = fs.readFileSync(`services/${s}/.env.example`, "utf8");
  const file = `services/${s}/.env`;
  let env = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : example;
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`^${k}=.*$`, "m");
    if (re.test(env)) env = env.replace(re, () => `${k}=${v}`);
    else if (new RegExp(`^${k}=`, "m").test(example)) env += `\n${k}=${v}\n`;
  }
  fs.writeFileSync(file, env);
}
fs.writeFileSync("frontend/.env", "VITE_MOCK=false\nAPI_URL=http://localhost:3000\n");
console.log("env files written");
