import React, { useState } from "react";
import { api } from "./api.js";
import { usd, values, useData, Numbers } from "./shared.jsx";
import { EventExtras } from "./more.jsx";

// Remembered per browser, so an offer still shows when some tickets are free again (the event is no longer "sold out").
const waitKey = (userId, eventId) => `rx-wait:${userId}:${eventId}`;
export const joinedWaitlist = (userId, eventId) => !!localStorage.getItem(waitKey(userId, eventId));

export function Waitlist({ event, user, run }) {
  const [data, load] = useData(`/waitlist/${event.id}`);
  const entry = data?.entry;
  const act = (fn, ok) => () => run(async () => { await fn(); await load(); }, ok);
  if (entry?.status === "OFFERED") return <button onClick={act(async () => { await api("/orders", { eventId: event.id, quantity: entry.quantity, fromWaitlist: true }); localStorage.removeItem(waitKey(user.id, event.id)); location.hash = "orders"; })}>Claim your tickets</button>;
  if (entry?.status === "WAITING") return <button onClick={act(async () => { await api(`/waitlist/${event.id}`, undefined, "DELETE"); localStorage.removeItem(waitKey(user.id, event.id)); }, "Left the waitlist")}>Leave waitlist (position {entry.position})</button>;
  return <button onClick={act(async () => { await api(`/waitlist/${event.id}`, { quantity: 1 }); localStorage.setItem(waitKey(user.id, event.id), "1"); }, "Joined the waitlist")}>Join waitlist</button>;
}

function Panel({ ev, run, reload }) {
  const base = `/host/events/${ev.id}`;
  const [stats] = useData(`${base}/stats`);
  const [door, reloadDoor] = useData(`${base}/check-in`);
  const [promos, reloadPromos] = useData(`${base}/promo-codes`);
  const scan = (e) => { const f = values(e); run(async () => { const r = await api(`${base}/check-in`, f); e.target.reset(); await reloadDoor(); alert(`Let in: ${r.ticket.seatLabel}`); }); };
  const addPromo = (e) => { const f = values(e); run(async () => { await api(`${base}/promo-codes`, { code: f.code, discountType: f.type, value: f.type === "PERCENT" ? Number(f.value) : Math.round(f.value * 100) }); await reloadPromos(); }, "Promo code added"); };
  const upload = (e) => { const file = e.target.files[0]; if (file) run(() => api(`${base}/images`, file).then(reload), "Image uploaded"); };
  return <div>
    <h3>Sales</h3><Numbers of={stats?.sales} /><Numbers of={stats?.tickets} />{stats?.error && <p>{stats.error}</p>}
    <h3>Door check-in</h3><Numbers of={door} /><form onSubmit={scan}><input name="code" placeholder="Ticket code" required /><button>Check in</button></form>
    <h3>Promo codes</h3>
    {promos?.promoCodes?.map((p) => <p key={p.id}>{p.code}, {p.discountType === "PERCENT" ? `${p.value}%` : usd(p.value)} off{" "}
      <button onClick={() => run(async () => { await api(`${base}/promo-codes/${p.id}`, { active: !p.active }, "PATCH"); await reloadPromos(); })}>{p.active ? "Switch off" : "Switch on"}</button></p>)}
    <form onSubmit={addPromo}><input name="code" placeholder="CODE" required /><select name="type"><option value="PERCENT">% off</option><option value="FIXED">USD off</option></select><input name="value" type="number" min="1" step="0.01" placeholder="Amount" required /><button>Add code</button></form>
    <h3>Image</h3><input type="file" accept="image/jpeg,image/png,image/webp" onChange={upload} />
    <EventExtras ev={ev} run={run} reload={reload} />
  </div>;
}

export function Manage({ ev, run, reload }) {
  const [open, setOpen] = useState(false);
  const act = (name, ok) => () => { if (name !== "cancel" || confirm("Cancel this event and refund buyers?")) run(async () => { await api(`/host/events/${ev.id}/${name}`, {}); await reload(); }, ok); };
  return <>
    {ev.status === "PUBLISHED" && <button onClick={act("pause", "Paused")}>Pause sales</button>}
    {ev.status === "PAUSED" && <button onClick={act("resume", "Resumed")}>Resume sales</button>}
    {ev.status !== "CANCELLED" && <button onClick={act("cancel", "Cancelled")}>Cancel event</button>}
    <button onClick={() => setOpen(!open)}>{open ? "Close" : "Manage"}</button>
    {open && <Panel ev={ev} run={run} reload={reload} />}
  </>;
}

export function AdminPayouts({ run }) {
  const [data, load] = useData("/admin/payouts");
  const [detail, setDetail] = useState(null);
  const act = (id, name, body, ok) => run(async () => { await api(`/admin/payouts/${id}/${name}`, body); await load(); }, ok);
  const paid = (id) => (e) => { const f = values(e); act(id, "paid", { transactionRef: f.ref, ...(f.inr && { paidInrPaise: Math.round(f.inr * 100) }) }, "Marked paid"); };
  return <><h2>Payout requests</h2>{data?.error && <p>{data.error}</p>}
    {data?.payouts?.map((p) => <section key={p.id}><p>{usd(p.amountCents)} to {p.method.hint}, {p.status}</p>
      {["REQUESTED", "IN_PROGRESS"].includes(p.status) && <>
        <button onClick={() => run(async () => setDetail((await api(`/admin/payouts/${p.id}`)).payout))}>Show details</button>
        {p.status === "REQUESTED" && <button onClick={() => act(p.id, "approve", {}, "Approved")}>Approve</button>}
        <button onClick={() => { const reason = prompt("Why reject?"); if (reason) act(p.id, "reject", { reason }, "Rejected"); }}>Reject</button></>}
      {detail?.id === p.id && <pre>{JSON.stringify({ ...detail.details, overdrawnCents: detail.overdrawnCents }, null, 1)}</pre>}
      {p.status === "IN_PROGRESS" && <form onSubmit={paid(p.id)}><input name="ref" placeholder="Transaction id" required /><input name="inr" type="number" step="0.01" placeholder="INR sent" /><button>Mark paid</button></form>}
    </section>)}</>;
}
