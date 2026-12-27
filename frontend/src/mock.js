// Stand-in for the backend (VITE_MOCK=true). Reloading the page resets it.
const ev = (id, title, city, price) => ({ id, title, price, status: "PUBLISHED", startsAt: "2027-02-14T13:30:00Z", venue: { name: "Town Hall", city }, available: 40, totalTickets: 40, salesOpen: true, maxPerCustomer: 4 });
const events = [ev("e1", "Indie Night", "Delhi", 1500), ev("e2", "Dev Meetup", "Pune", 500)];
const orders = [];
const find = (list, id) => list.find((x) => x.id === id);
export async function mock(path, body) {
  const [, a, b, c, d] = path.split("?")[0].split("/");
  if (a === "waitlist") return { entry: null };
  if (a === "admin") return { payouts: [{ id: "p1", status: "REQUESTED", amountCents: 3600, method: { hint: "••••ao@okaxis" } }], payout: { details: { upiId: "demo@okaxis" } } };
  if (d === "check-in") return body ? { ticket: { seatLabel: "GA-0001" } } : { sold: 3, checkedIn: 1, remaining: 2 };
  if (d === "stats") return { sales: { grossCents: 4000 }, tickets: { sold: 2 } };
  if (d === "promo-codes") return { promoCodes: [{ id: "c1", code: "EARLY10", discountType: "PERCENT", value: 10, active: true }] };
  if (["images", "tickets", "refunds", "waitlist"].includes(d)) return {};
  if (a === "auth") return b === "login" ? { user: { email: body.email, role: body.email.startsWith("admin") ? "ADMIN" : "ORGANIZER" } } : { applications: [] };
  if (a === "inventory") return { events: events.filter((e) => e.status === "PUBLISHED") };
  if (a === "host") {
    if (c) find(events, c).status = { publish: "PUBLISHED", resume: "PUBLISHED", pause: "PAUSED", cancel: "CANCELLED" }[d];
    else if (body && !c) events.push({ ...ev(`m${events.length}`, body.title, body.city, body.price), status: "DRAFT", available: body.totalTickets });
    return { events };
  }
  if (a === "orders") {
    if (c === "pay") find(orders, b).status = "PAID";
    else if (c === "tickets") return { tickets: [{ id: b, seatLabel: "GA-0001", code: "MOCK-" + b }] };
    else if (body) {
      const e = find(events, body.eventId);
      orders.unshift({ id: `o${orders.length}`, status: "PENDING", eventName: e.title, quantity: body.quantity, amountCents: e.price * body.quantity });
    }
    return { orders };
  }
  return b === "balance" ? { availableCents: 3600, heldSalesCents: 2000 } : {};
}
