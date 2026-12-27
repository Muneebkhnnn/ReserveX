import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, session, MOCK } from "./api.js";
import { Waitlist, joinedWaitlist, Manage, AdminPayouts } from "./extra.jsx";
import { Filters, Pager, EventForm, EventExtras, Payouts, Recover } from "./more.jsx";
import { usd, values, useData } from "./shared.jsx";
import "./styles.css";

const when = (d) => new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const State = ({ data, list, empty }) =>
  !data ? <p>Loading…</p> : data.error ? <p role="alert">{data.error}</p> : !data[list]?.length ? <p>{empty}</p> : null;

function Events({ user, run }) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data] = useData(`/inventory/events?page=${page}&${query}`);
  const book = (id) => (e) => {
    const f = values(e);
    if (!user) return (location.hash = "account");
    run(async () => {
      await api("/orders", { eventId: id, quantity: Number(f.quantity), ...(f.promo && { promoCode: f.promo }) });
      location.hash = "orders";
    }, "Tickets held. Pay before the hold ends.");
  };
  return <><h1>Upcoming events</h1><Filters set={(q) => { setPage(1); setQuery(q); }} /><State data={data} list="events" empty="No events yet. Publish one from Organizer." />
    {data?.events?.map((e) => <article key={e.id}>
      <div><h2>{e.title}</h2><p>{when(e.startsAt)}<br />{e.venue.name}, {e.venue.city}</p><small>{e.available} left</small><p>{e.description}</p>{e.coverImage && <img src={e.coverImage.cardUrl} alt="" style={{ maxWidth: "100%" }} />}</div>
      <form onSubmit={book(e.id)}><b>{usd(e.price)}</b>
        <input name="quantity" type="number" min="1" max={e.maxPerCustomer} defaultValue="1" aria-label="Quantity" />
        <input name="promo" placeholder="Promo code" />
        <button disabled={!e.salesOpen}>{e.salesOpen ? "Book" : "Sales closed"}</button></form>
      {user && (e.soldOut || joinedWaitlist(user.id, e.id)) && <Waitlist event={e} user={user} run={run} />}
    </article>)}<Pager page={page} set={setPage} more={data?.total > page * 20} /></>;
}

function Orders({ run }) {
  const [data, load] = useData("/orders");
  const [tickets, setTickets] = useState({});
  const pay = (id) => run(async () => { const r = await api(`/orders/${id}/pay`, {}); if (r.url) location.href = r.url; else await load(); });
  const show = (id) => run(async () => { const r = await api(`/orders/${id}/tickets`); setTickets((t) => ({ ...t, [id]: r.tickets })); });
  return <><h1>My orders</h1><button onClick={load}>Refresh</button><State data={data} list="orders" empty="No orders yet." />
    {data?.orders?.map((o) => <section key={o.id}>
      <h2>{o.eventName}</h2><p>{o.quantity} ticket(s), {usd(o.amountCents)}, {o.status.toLowerCase()}</p>
      {o.status === "PENDING" && <button onClick={() => pay(o.id)}>Pay</button>}
      {o.status === "PENDING" && <button onClick={() => run(async () => { await api(`/orders/${o.id}/cancel`, {}); await load(); }, "Order cancelled")}>Cancel order</button>}
      {o.status === "PAID" && <button onClick={() => show(o.id)}>Show tickets</button>}
      {tickets[o.id]?.map((t) => { const img = Object.values(t).find((v) => String(v).startsWith("data:image"));
        return <figure key={t.id}>{img && <img src={img} alt="Ticket QR code" />}<figcaption>{t.seatLabel}<br /><code>{t.code}</code></figcaption></figure>; })}
    </section>)}</>;
}

function Organizer({ run }) {
  const [data, load] = useData("/host/events");
  return <><h1>Organizer</h1>
    <Payouts run={run} />
    <section><h2>New event</h2><EventForm run={run} done={load} /></section>
    <State data={data} list="events" empty="No events yet." />
    {data?.events?.map((ev) => <section key={ev.id}><h2>{ev.title}</h2><p>{ev.status.toLowerCase()}</p>
      {ev.status === "DRAFT" && <button onClick={() => run(async () => { await api(`/host/events/${ev.id}/publish`, {}); await load(); }, "Published")}>Publish</button>}
      <Manage ev={ev} run={run} reload={load} />
      {ev.status === "DRAFT" && <button onClick={() => confirm("Delete this draft?") && run(async () => { await api(`/host/events/${ev.id}`, undefined, "DELETE"); await load(); }, "Deleted")}>Delete draft</button>}</section>)}</>;
}

function Account({ user, setUser, run }) {
  const [apps, load] = useData(user?.role === "ADMIN" ? "/auth/admin/organizer-applications" : "/inventory/events");
  const auth = (e) => {
    const create = e.nativeEvent.submitter.value === "register";
    const f = values(e);
    run(async () => {
      if (create) await api("/auth/register", f);
      const s = await api("/auth/login", f); session.set(s); setUser(s.user); location.hash = "";
    });
  };
  if (!user) return <><h1>Log in</h1><form onSubmit={auth}>
    <label>Email<input name="email" type="email" required /></label><label>Password<input name="password" type="password" minLength="8" required /></label>
    <button value="login">Log in</button><button value="register">Create account</button></form><h2>Trouble logging in?</h2><Recover run={run} /></>;
  return <><h1>{user.email}</h1>
    {user.role === "USER" && <form onSubmit={(e) => { const f = values(e); run(() => api("/auth/organizer/apply", f), "Applied. Log in again once approved."); }}>
      <input name="organizerName" placeholder="Organizer name" required /><button>Apply to organize</button></form>}
    {apps?.applications?.map((a) => <p key={a.id}>{a.organizerName} ({a.email}) <button onClick={() => run(async () => { await api(`/auth/admin/organizers/${a.id}/approve`, {}); await load(); }, "Approved")}>Approve</button> <button onClick={() => { const reason = prompt("Reason for rejecting?"); if (reason !== null) run(async () => { await api(`/auth/admin/organizers/${a.id}/reject`, { reason }); await load(); }, "Rejected"); }}>Reject</button></p>)}
    {user.role === "ADMIN" && <AdminPayouts run={run} />}
    <button onClick={() => { api("/auth/logout", { refreshToken: session.get()?.refreshToken }).catch(() => {}); session.set(null); setUser(null); }}>Log out</button></>;
}

function App() {
  const [page, setPage] = useState(location.search.includes("reset=") ? "account" : location.hash.slice(1));
  const [user, setUser] = useState(session.get()?.user);
  const [msg, setMsg] = useState("");
  useEffect(() => { addEventListener("hashchange", () => setPage(location.hash.slice(1))); addEventListener("rx-logout", () => setUser(null)); }, []);
  const run = async (fn, ok = "") => { setMsg(""); try { await fn(); setMsg(ok); } catch (e) { setMsg(e.message); } };
  const View = { orders: user && Orders, organizer: user?.role === "ORGANIZER" && Organizer, account: Account }[page] || Events;
  return <><nav><strong>ReserveX</strong><a href="#">Events</a>{user && <a href="#orders">My orders</a>}
    {user?.role === "ORGANIZER" && <a href="#organizer">Organizer</a>}<a href="#account">{user ? "Account" : "Log in"}</a></nav>
    <main>{MOCK && <p>Mock data mode</p>}<p role="status">{msg}</p><View user={user} setUser={setUser} run={run} /></main></>;
}
createRoot(document.getElementById("root")).render(<App />);
