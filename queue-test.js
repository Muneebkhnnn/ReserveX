import { gatewayHeaders } from "./test-utils.mjs";

const TOTAL = Number(process.argv[2] || 50);

for (let i = 1; i <= TOTAL; i++) {
  try {
    const res = await fetch("http://localhost:4003/", {
      method: "POST",
      // talks to order-service directly (skipping the gateway rate limit), so it sends the
      // identity headers the gateway would normally add after verifying a JWT
      headers: { "Content-Type": "application/json", ...gatewayHeaders(`user-${i}`) },
      body: JSON.stringify({ ticketId: `ticket-${i}` }),
    });

    console.log(`#${i}: ${res.status}`);
  } catch (err) {
    console.log(`#${i}: ERROR`);
  }
}