import { execSync } from "child_process";

const ticketId = "ticket-112";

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
      "x-api-key": userId,
    },
    body: JSON.stringify({
      userId,
      ticketId,
    }),
  })
);

console.time("total");
const results = await Promise.all(requests);
console.timeEnd("total");

const successful = results.filter((r) => r.ok).length;
const rateLimited = results.filter((r) => r.status === 429).length;
const otherFailed = results.filter(
  (r) => !r.ok && r.status !== 429
).length;

console.log("Requests sent:", results.length);
console.log("Successful:", successful);
console.log("Rate limited:", rateLimited);
console.log("Other failed:", otherFailed);