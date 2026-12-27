import { execSync } from "child_process";
import { signAccessToken } from "./test-utils.mjs";

// Usage: node load-test.js <eventId> [quantity]
// Point it at an event with few tickets (e.g. 1) to watch 1,010 users race for them:
// exactly as many orders succeed as there are tickets, everyone else gets a clean 409.
const eventId = process.argv[2] || process.env.EVENT_ID;
const quantity = Number(process.argv[3] || process.env.QUANTITY || 1);
if (!eventId) throw new Error("Pass an event id: node load-test.js <eventId> [quantity]");

const userOutput = execSync(
  `docker compose exec -T auth-db psql -U auth -d auth_db -At -c "SELECT id FROM \\"User\\" ORDER BY email LIMIT 1010;"`,
  { encoding: "utf8" }
);

const allUsers = userOutput
  .trim()
  .split("\n")
  .filter(Boolean);

console.log("Total users:", allUsers.length);

if (allUsers.length !== 1010) {
  throw new Error(`Expected 1010 users, got ${allUsers.length}`);
}

const requests = allUsers.map((userId) =>
  fetch("http://localhost:3000/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${signAccessToken(userId)}`,
      // simulates 1,000 separate clients from one machine; only honoured when the gateway
      // has RATE_LIMIT_TRUST_API_KEY=true
      "x-api-key": userId,
    },
    body: JSON.stringify({ eventId, quantity }),
  })
);

console.time("total");
const results = await Promise.all(requests);
console.timeEnd("total");

const byStatus = {};
for (const r of results) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
console.log("By status:", byStatus);

const successful = results.filter((r) => r.ok).length;
const rateLimited = results.filter((r) => r.status === 429).length;
const otherFailed = results.filter(
  (r) => !r.ok && r.status !== 429
).length;

console.log("Requests sent:", results.length);
console.log("Successful:", successful);
console.log("Rate limited:", rateLimited);
console.log("Other failed:", otherFailed);