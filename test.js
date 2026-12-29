const ticketId = process.argv[2];
const concurrency = Number(process.argv[3] || 10);

const url = `http://localhost:4002/tickets/${ticketId}/reserve`;
// an internal route: run with INTERNAL_SERVICE_SECRET set to the value the services use
const secret = process.env.INTERNAL_SERVICE_SECRET;
if (!secret) throw new Error("Set INTERNAL_SERVICE_SECRET first");

const requests = Array.from({ length: concurrency }, async (_, i) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-secret": secret },
    body: JSON.stringify({ userId: `load-test-${i + 1}` }),
  });

  let body = {};
  try {
    body = await res.json();
  } catch {}

  return { status: res.status, body };
});

const results = await Promise.all(requests);

const counts = {};
for (const r of results) {
  const key =
    r.status === 409 && r.body.error
      ? `409 - ${r.body.error}`
      : `${r.status}`;
  counts[key] = (counts[key] || 0) + 1;
}

console.log(`\n=== Concurrency: ${concurrency} ===`);
console.table(counts);