// Stand-in for the backend (VITE_MOCK=true). Reloading the page resets it. Sample data only.
const ev = (id, name, city, price) => ({ id, title: name, price, status: "PUBLISHED", category: "CONCERT", description: "Sample event.",
  startsAt: "2027-02-14T13:30:00Z", updatedAt: "2027-01-01T00:00:00Z", venue: { name: "Town Hall", address: "", city }, images: [], warnings: [],
  available: 40, totalTickets: 40, tickets: { sold: 2 }, salesOpen: true, maxPerCustomer: 4 });
const events = [ev("e1", "Indie Night", "Delhi", 1500), ev("e2", "Dev Meetup", "Pune", 500)];
const orders = [];
const promos = [{ id: "c1", code: "EARLY10", discountType: "PERCENT", value: 10, active: true, usedCount: 1, maxUses: 50, perUserLimit: 1 }];
const find = (list, id) => list.find((x) => x.id === id);
const points = [2, 5, 3, 8, 4].map((tickets, i) => ({ start: new Date(Date.UTC(2027, 0, 1 + i)).toISOString(), tickets, revenueCents: tickets * 1500 }));

export async function mock(path, body) {
  const [, a, b, c, d] = path.split("?")[0].split("/");
  if (a === "waitlist") return { entry: null };
  if (a === "admin") return { payouts: [{ id: "p1", status: "REQUESTED", amountCents: 3600, method: { hint: "••••ao@okaxis" } }], payout: { details: { upiId: "demo@okaxis" } }, total: 1 };
  if (a === "auth") return b === "login" ? { user: { id: "u1", email: body.email, role: body.email.startsWith("admin") ? "ADMIN" : "ORGANIZER" } } : { applications: [] };
  if (a === "inventory") return c ? { event: find(events, c) } : { events: events.filter((e) => e.status === "PUBLISHED"), total: events.length };
  if (a === "host") {
    if (b === "capacity-estimate") {
      const defaultM2PerPerson = { STANDING: 0.5, SEATED: 1.0, MIXED: 0.75 }[body.arrangement] || 0.5;
      const limits = [
        { limit: Math.floor(body.areaM2 / defaultM2PerPerson), limitedBy: "area" },
        ...(body.declaredMaxOccupancy ? [{ limit: body.declaredMaxOccupancy, limitedBy: "declared_occupancy" }] : []),
        { limit: 10000, limitedBy: "platform_limit" },
      ];
      const binding = limits.reduce((a, b) => (b.limit < a.limit ? b : a));
      return { recommendedMaxTickets: binding.limit, limitedBy: binding.limitedBy, warnings: ["Advisory estimate only."] };
    }
    if (b === "stats") return { totals: { events: events.length, ticketsSold: 4, ticketsReserved: 0, paidOrders: 3, grossRevenueCents: 6000, refundedCents: 0, refundPendingCents: 0, netRevenueCents: 6000 } };
    if (d === "check-in") return body ? { ticket: { seatLabel: "GA-0001" } } : { sold: 3, checkedIn: 1, remaining: 2 };
    if (d === "stats") return { sales: { grossRevenueCents: 4000 }, tickets: { sold: 2 }, funnel: { paid: 2 }, series: { bucket: "day", points } };
    if (d === "promo-codes") return { promoCodes: promos };
    if (d === "tickets") return { tickets: [] };
    if (d === "waitlist" || d === "refunds") return {};
    if (d && find(events, c)) find(events, c).status = { publish: "PUBLISHED", resume: "PUBLISHED", pause: "PAUSED", cancel: "CANCELLED" }[d] || find(events, c).status;
    else if (body && !c) events.push({ ...ev(`m${events.length}`, body.title, body.city, body.price), status: "DRAFT", totalTickets: body.totalTickets, available: body.totalTickets, tickets: { sold: 0 } });
    return c ? { event: find(events, c) } : { events, total: events.length };
  }
  if (a === "orders") {
    if (c === "pay") find(orders, b).status = "PAID";
    else if (c === "tickets") return { tickets: [{ id: b, seatLabel: "GA-0001", code: "MOCK-" + b }] };
    else if (body) {
      const e = find(events, body.eventId);
      orders.unshift({ id: `o${orders.length}`, status: "PENDING", eventName: e.title, quantity: body.quantity, amountCents: e.price * body.quantity });
    }
    return { orders, total: orders.length };
  }
  if (b === "balance") return { availableCents: 3600, heldSalesCents: 2000, feePercent: 10, minimumCents: 1000, canWithdraw: true };
  return {};
}
