// inventory-service -> order-service calls (internal secret). Inventory owns events, order-service owns orders.
const ORDER_URL = process.env.ORDER_SERVICE_URL || "http://order-service:4003";

const headers = () => ({ "Content-Type": "application/json", "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET });

export async function postEventCancelled(payload) {
  const res = await fetch(`${ORDER_URL}/internal/events/cancelled`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`order-service answered ${res.status}`);
}

export async function postEventUpdated(payload) {
  const res = await fetch(`${ORDER_URL}/internal/events/updated`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`order-service answered ${res.status}`);
}

export async function getRefundSummary(eventId) {
  const res = await fetch(`${ORDER_URL}/internal/events/${encodeURIComponent(eventId)}/refunds`, {
    headers: headers(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`order-service answered ${res.status}`);
  return res.json();
}

// Sales numbers, funnel and time series of one event. A 400 from order-service (bad range) is passed on as such.
export async function getEventStats(eventId, query = {}) {
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined)).toString();
  const res = await fetch(`${ORDER_URL}/internal/events/${encodeURIComponent(eventId)}/stats${qs ? `?${qs}` : ""}`, {
    headers: headers(),
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 400) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || "Invalid statistics query"), { status: 400, code: body.code });
  }
  if (!res.ok) throw new Error(`order-service answered ${res.status}`);
  return res.json();
}

// { [eventId]: sales } for any number of events (order-service takes 500 per call).
export async function getSalesTotals(eventIds) {
  const totals = {};
  for (let i = 0; i < eventIds.length; i += 500) {
    const res = await fetch(`${ORDER_URL}/internal/events/sales-totals`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ eventIds: eventIds.slice(i, i + 500) }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`order-service answered ${res.status}`);
    Object.assign(totals, (await res.json()).totals);
  }
  return totals;
}

// Promo codes live in order-service. Its validation answers (400 / 404 / 409) are passed on to the organizer.
export async function promoRequest(method, eventId, { promoId, body } = {}) {
  const res = await fetch(
    `${ORDER_URL}/internal/events/${encodeURIComponent(eventId)}/promo-codes${promoId ? `/${promoId}` : ""}`,
    { method, headers: headers(), body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) }
  );
  if (res.status >= 500 || res.status === 403) throw new Error(`order-service answered ${res.status}`);
  return { status: res.status, body: await res.json() };
}

export async function postWaitlistOffered(payload) {
  const res = await fetch(`${ORDER_URL}/internal/waitlist/offered`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`order-service answered ${res.status}`);
}
