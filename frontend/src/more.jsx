import React, { useState } from "react";
import { api } from "./api.js";
import { usd, values, useData, Numbers } from "./shared.jsx";

const CATEGORIES = ["CONCERT", "FESTIVAL", "CLUB", "HOUSE", "SPORTS", "OTHER"];
const Select = ({ name, options, ...rest }) => <select name={name} {...rest}>{options.map((o) => <option key={o} value={o}>{o || "All categories"}</option>)}</select>;
export const Pager = ({ page, set, more }) => <p>
  <button disabled={page === 1} onClick={() => set(page - 1)}>Previous</button> Page {page} <button disabled={!more} onClick={() => set(page + 1)}>Next</button></p>;

export function Filters({ set }) {
  return <form onSubmit={(e) => { const f = values(e); set(new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString()); }}>
    <input name="q" placeholder="Search events" /><input name="city" placeholder="City" /><Select name="category" options={["", ...CATEGORIES]} /><button>Search</button></form>;
}

const local = (d) => (d ? new Date(new Date(d) - new Date(d).getTimezoneOffset() * 6e4).toISOString().slice(0, 16) : "");
const FIELDS = [["title", "Title"], ["description", "Description"], ["venueName", "Venue"], ["venueAddress", "Address"], ["city", "City"], ["startsAt", "Starts", "datetime-local"],
  ["endsAt", "Ends", "datetime-local"], ["price", "Price (USD)", "number"], ["totalTickets", "Tickets", "number"], ["maxPerCustomer", "Limit per buyer", "number"]];
const REQUIRED = ["title", "venueName", "city", "startsAt", "price", "totalTickets"];

// One form for create and edit. Editing sends only what changed, so untouched dates are not re-validated.
export function EventForm({ event, run, done }) {
  const start = event ? { ...event, venueName: event.venue.name, venueAddress: event.venue.address, city: event.venue.city,
    startsAt: local(event.startsAt), endsAt: local(event.endsAt), price: event.price / 100 } : {};
  const save = (e) => {
    const f = values(e);
    const body = {};
    for (const [k, v] of Object.entries(f)) {
      if (v === String(start[k] ?? "") || v === "") continue;
      body[k] = k.endsWith("At") ? new Date(v).toISOString() : k === "price" ? Math.round(v * 100) : ["totalTickets", "maxPerCustomer"].includes(k) ? Number(v) : v;
    }
    if (!event) body.maxPerCustomer ??= Math.min(4, body.totalTickets);
    run(async () => { await api(event ? `/host/events/${event.id}` : "/host/events", body, event ? "PATCH" : "POST"); await done(); }, event ? "Saved" : "Draft created");
  };
  return <form onSubmit={save}>
    {FIELDS.map(([n, l, t]) => <label key={n}>{l}<input name={n} type={t || "text"} step={n === "price" ? "0.01" : undefined} defaultValue={start[n] ?? ""} required={REQUIRED.includes(n)} /></label>)}
    <label>Category<Select name="category" options={CATEGORIES} defaultValue={start.category || "OTHER"} /></label>
    <button>{event ? "Save changes" : "Create draft"}</button></form>;
}

export function EventExtras({ ev, run, reload }) {
  const base = `/host/events/${ev.id}`;
  const [page, setPage] = useState(1);
  const [tickets] = useData(`${base}/tickets?page=${page}&limit=20`);
  const [refunds] = useData(`${base}/refunds`);
  const [wait] = useData(`${base}/waitlist`);
  const images = ev.images || [];
  const change = (fn, ok) => () => run(async () => { await fn(); await reload(); }, ok);
  return <>
    {images.map((i, n) => <figure key={i.id}><img src={i.thumbUrl} alt={`Event image ${n + 1}`} />
      {n > 0 && <button onClick={change(() => api(`${base}/images/order`, { imageIds: [i.id, ...images.filter((x) => x.id !== i.id).map((x) => x.id)] }, "PUT"), "Cover changed")}>Make cover</button>}
      <button onClick={change(() => api(`${base}/images/${i.id}`, undefined, "DELETE"), "Image deleted")}>Delete image</button></figure>)}
    {ev.status !== "CANCELLED" && <><h3>Edit event</h3><EventForm event={ev} run={run} done={reload} /></>}
    <h3>Tickets</h3>{tickets?.tickets?.map((t) => <div key={t.id}>{t.seatLabel}, {t.status.toLowerCase()}{t.checkedInAt && ", checked in"}</div>)}
    <Pager page={page} set={setPage} more={tickets?.tickets?.length === 20} />
    {ev.status === "CANCELLED" && <><h3>Refunds</h3><Numbers of={refunds?.refunds || refunds} /></>}
    <h3>Waitlist</h3><Numbers of={wait?.waitlist} />
  </>;
}

export function Payouts({ run }) {
  const [bal, reloadBal] = useData("/payouts/balance");
  const [history, reload] = useData("/payouts");
  const [saved, reloadMethod] = useData("/payouts/method");
  const [type, setType] = useState("UPI");
  const inputs = { UPI: ["upiId"], PAYPAL: ["email"], BANK: ["accountHolder", "accountNumber", "ifsc"] }[type];
  const save = (e) => { const f = values(e); run(async () => { await api("/payouts/method", { ...f, type }, "PUT"); await reloadMethod(); }, "Payout details saved"); };
  return <section><h2>Balance {usd(bal?.availableCents)}</h2><p>{bal?.error || `${usd(bal?.heldSalesCents)} still held`}</p>
    <p>{saved?.method ? `Paying to ${saved.method.type} ${saved.method.hint}` : "No payout details saved"}</p>
    <form onSubmit={save}><Select name="type" options={["UPI", "BANK", "PAYPAL"]} onChange={(e) => setType(e.target.value)} />
      {inputs.map((n) => <input key={type + n} name={n} placeholder={n} required />)}<button>Save details</button></form>
    <p><button onClick={() => run(async () => { await api("/payouts", {}); await reload(); await reloadBal(); }, "Withdrawal requested")}>Withdraw balance</button></p>
    {history?.payouts?.map((p) => <p key={p.id}>{usd(p.amountCents)}, {p.status}{p.transactionRef && `, ref ${p.transactionRef}`}{p.rejectReason && `, ${p.rejectReason}`}</p>)}
  </section>;
}

export function Recover({ run }) {
  const token = new URLSearchParams(location.search).get("reset");
  if (token) return <form onSubmit={(e) => { const f = values(e); run(async () => { await api("/auth/reset-password", { token, ...f }); history.replaceState(null, "", "/#account"); }, "Password changed. Log in."); }}>
    <input name="newPassword" type="password" minLength="8" placeholder="New password" required /><button>Set new password</button></form>;
  return <form onSubmit={(e) => { const email = values(e).email; const resend = e.nativeEvent.submitter.value === "verify";
    run(() => api(resend ? "/auth/resend-verification" : "/auth/forgot-password", { email }), "If that account exists, an email is on its way."); }}>
    <input name="email" type="email" placeholder="Email" required /><button value="forgot">Reset password</button><button value="verify">Resend verification</button></form>;
}
