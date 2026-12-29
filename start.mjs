// One command for local testing: env files, Docker services, Stripe webhooks, frontend.
// Needs Docker Desktop (running) and Node 18+. Run from the project root:  node start.mjs
import fs from "fs";
import crypto from "crypto";
import readline from "readline/promises";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));

const fail = (msg) => {
  console.error(`\n${msg}`);
  process.exit(1);
};
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0)
    fail(
      `Failed: ${cmd} ${args.join(" ")}\nCopy the output above (mask any keys) and share it.`,
    );
};

if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0)
  fail("Docker is not running. Start Docker Desktop and retry.");

// ---- fill-me.env
const FILE = "fill-me.env";
if (!fs.existsSync(FILE)) {
  fs.writeFileSync(
    FILE,
    fs
      .readFileSync(`${FILE}.example`, "utf8")
      .replace(/^ADMIN_EMAIL=/m, "ADMIN_EMAIL=admin@example.com")
      .replace(
        /^ADMIN_PASSWORD=/m,
        `ADMIN_PASSWORD=${crypto.randomBytes(8).toString("hex")}`,
      ),
  );
}
const get = (k) =>
  (
    fs
      .readFileSync(FILE, "utf8")
      .match(new RegExp(`^${k}=([^#\\r\\n]*)`, "m"))?.[1] || ""
  ).trim();
const set = (k, v) =>
  fs.writeFileSync(
    FILE,
    fs
      .readFileSync(FILE, "utf8")
      .replace(
        new RegExp(`^${k}=[^#\\r\\n]*?([ \\t]*(#.*)?)(\\r?)$`, "m"),
        (_, tail, c, cr) => `${k}=${v}${tail}${cr}`,
      ),
  );

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
if (!get("STRIPE_SECRET_KEY"))
  set(
    "STRIPE_SECRET_KEY",
    (await rl.question("Stripe TEST secret key (sk_test_...): ")).trim(),
  );
if (!get("RESEND_API_KEY"))
  set(
    "RESEND_API_KEY",
    (await rl.question("Resend API key (Enter to skip, no emails): ")).trim(),
  );
rl.close();
const key = get("STRIPE_SECRET_KEY");
if (!key.startsWith("sk_test_")) {
  set("STRIPE_SECRET_KEY", "");
  fail("That is not a test key. It must start with sk_test_.");
}

// ---- webhook secret (Stripe CLI from Docker, nothing to install)
const stripeEnv = { ...process.env, STRIPE_API_KEY: key };
const secret = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "-e",
    "STRIPE_API_KEY",
    "stripe/stripe-cli",
    "listen",
    "--print-secret",
  ],
  { env: stripeEnv, encoding: "utf8" },
);
const whsec = `${secret.stdout}${secret.stderr}`.match(
  /whsec_[A-Za-z0-9]+/,
)?.[0];
if (!whsec)
  fail(`Could not get the webhook secret from Stripe:\n${secret.stderr}`);
set("STRIPE_WEBHOOK_SECRET", whsec);

run(process.execPath, ["apply-env.mjs"]);
const composeFailed = () => {
  spawnSync("docker", ["compose", "ps", "-a"], { stdio: "inherit" });
  spawnSync("docker", ["compose", "logs", "--tail", "30"], {
    stdio: "inherit",
  });
  fail("The services did not come up. Share the output above (mask any keys).");
};
if (
  spawnSync("docker", ["compose", "up", "-d", "--build"], { stdio: "inherit" })
    .status !== 0
)
  composeFailed();

spawnSync("docker", ["rm", "-f", "reservex-stripe"], { stdio: "ignore" });
// The listener joins the Compose network, because order-service publishes no port.
const config = spawnSync("docker", ["compose", "config", "--format", "json"], {
  encoding: "utf8",
});
const network = JSON.parse(config.stdout).networks.default.name;
run(
  "docker",
  [
    "run",
    "-d",
    "--name",
    "reservex-stripe",
    "--network",
    network,
    "-e",
    "STRIPE_API_KEY",
    "stripe/stripe-cli",
    "listen",
    "--events",
    "checkout.session.completed,checkout.session.expired,refund.created,refund.updated,refund.failed,charge.refunded,charge.dispute.created,charge.dispute.closed",
    "--forward-to",
    "http://order-service:4003/webhooks/stripe",
  ],
  { env: stripeEnv },
);

// ---- wait for the API, then the frontend
process.stdout.write("Waiting for the API");
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  // Compose already waited for the other services to be healthy before starting the gateway.
  up = await fetch("http://localhost:3000/health")
    .then((r) => r.ok)
    .catch(() => false);
  if (!up) {
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 2000));
  }
}
if (!up) composeFailed();
const npm = { cwd: "frontend", shell: true };
run("npm", ["install"], npm);
console.log(`\n
Open      http://localhost:5173
Admin     ${get("ADMIN_EMAIL")} / ${get("ADMIN_PASSWORD")}
Card      4242 4242 4242 4242 (any future date, any CVC). After paying, return to the app and press Refresh.
Logs      docker compose logs -f     and     docker logs -f reservex-stripe
Stop      Ctrl+C, then: docker rm -f reservex-stripe && docker compose down
`);
spawnSync("npm", ["run", "dev"], { stdio: "inherit", ...npm });
