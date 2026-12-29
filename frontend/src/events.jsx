import React, { useState } from "react";
import { api } from "./api.js";
import { CATEGORIES, Pager, State, title, usd, useData, values, when } from "./shared.jsx";

function DateBlock({ at }) {
  const d = new Date(at);
  return <div className="date" aria-hidden="true"><b>{d.getDate()}</b><span>{d.toLocaleString("en", { month: "short" })}</span></div>;
}

export function Events() {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data] = useData(`/inventory/events?page=${page}&${query}`);
  const search = (e) => { const f = values(e); setPage(1); setQuery(new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString()); };
  return <>
    <h1>What’s on</h1>
    <form className="row filters" onSubmit={search}>
      <input name="q" placeholder="Event or venue" aria-label="Search events" />
      <input name="city" placeholder="City" aria-label="City" />
      <select name="category" aria-label="Category"><option value="">All categories</option>{CATEGORIES.map((c) => <option key={c} value={c}>{title(c)}</option>)}</select>
      <button className="primary">Search</button>
    </form>
    <State data={data} list="events" empty="No upcoming events match. Organizers can publish one from the Organizer page." />
    {data?.events?.map((e) => <article className="ticket" key={e.id}>
      <DateBlock at={e.startsAt} />
      <div className="info"><h2><a href={`#event/${e.id}`}>{e.title}</a></h2><p>{when(e.startsAt)}<br />{e.venue.name}, {e.venue.city}</p></div>
      <div className="stub"><strong>{usd(e.price)}</strong><small>{e.soldOut ? "Sold out" : e.salesOpen ? `${e.available} left` : "Sales closed"}</small>
        <a className="button primary" href={`#event/${e.id}`}>{e.salesOpen ? "Book" : "View"}</a></div>
    </article>)}
    <Pager page={page} set={setPage} total={data?.total} />
  </>;
}

// Remembered per browser, so an offer still shows when some tickets are free again (the event is no longer "sold out").
const waitKey = (userId, eventId) => `rx-wait:${userId}:${eventId}`;

function Waitlist({ event, user, run }) {
  const [data, load] = useData(`/waitlist/${event.id}`);
  const entry = data?.entry;
  const key = waitKey(user.id, event.id);
  const act = (fn, ok) => () => run(async () => { await fn(); await load(); }, ok);
  if (entry?.status === "OFFERED") return <button className="primary" onClick={act(async () => { await api("/orders", { eventId: event.id, quantity: entry.quantity, fromWaitlist: true }); localStorage.removeItem(key); location.hash = "orders"; })}>Claim your tickets</button>;
  if (entry?.status === "WAITING") return <button onClick={act(async () => { await api(`/waitlist/${event.id}`, undefined, "DELETE"); localStorage.removeItem(key); }, "Left the waitlist")}>Leave waitlist (position {entry.position})</button>;
  return event.soldOut ? <button onClick={act(async () => { await api(`/waitlist/${event.id}`, { quantity: 1 }); localStorage.setItem(key, "1"); }, "Joined the waitlist")}>Join waitlist</button> : null;
}

export function EventPage({ id, user, run }) {
  const [data] = useData(`/inventory/events/${encodeURIComponent(id)}`);
  const [shown, setShown] = useState(0);
  const e = data?.event;
  if (!e) return <><State data={data} /><a href="#">Back to all events</a></>;
  const images = e.images || [];
  const cancelled = e.status === "CANCELLED";
  const book = (ev) => {
    const f = values(ev);
    if (!user) return (location.hash = "account");
    run(async () => {
      await api("/orders", { eventId: e.id, quantity: Number(f.quantity), ...(f.promo && { promoCode: f.promo }) });
      location.hash = "orders";
    }, "Tickets held. Pay before the hold ends.");
  };
  return <>
    <p><a href="#">All events</a></p>
    {images.length > 0 && <img className="hero" src={(images[shown] || images[0]).cardUrl} alt={`${e.title}, image ${shown + 1}`} />}
    {images.length > 1 && <div className="row">{images.map((i, n) => <button key={i.id} className="thumb" aria-label={`Show image ${n + 1}`} aria-pressed={n === shown} onClick={() => setShown(n)}><img src={i.thumbUrl} alt="" /></button>)}</div>}
    <h1>{e.title}</h1>
    <article className="ticket">
      <DateBlock at={e.startsAt} />
      <div className="info"><p><b>{when(e.startsAt)}</b>{e.endsAt && ` to ${when(e.endsAt)}`}<br />{e.venue.name}{e.venue.address && `, ${e.venue.address}`}, {e.venue.city}</p><p className="muted">{title(e.category)}</p></div>
      <div className="stub"><strong>{usd(e.price)}</strong><small>{cancelled ? "Cancelled" : e.soldOut ? "Sold out" : `${e.available} left`}</small></div>
    </article>
    {cancelled ? <p role="alert">This event was cancelled. Paid orders are refunded automatically.</p> : e.salesOpen ? (
      <form className="row panel" onSubmit={book}>
        <label>Tickets<input name="quantity" type="number" min="1" max={Math.min(e.maxPerCustomer, e.available)} defaultValue="1" required /></label>
        <label>Promo code<input name="promo" placeholder="Optional" /></label>
        <button className="primary">{user ? "Hold tickets" : "Log in to book"}</button>
        <p className="muted">Limit {e.maxPerCustomer} per person. Tickets are held for 2 minutes while you start payment.</p>
      </form>
    ) : !e.soldOut && <p>Sales are closed.</p>}
    {user && !cancelled && (e.soldOut || localStorage.getItem(waitKey(user.id, e.id))) && <Waitlist event={e} user={user} run={run} />}
    <p className="prose">{e.description}</p>
  </>;
}
