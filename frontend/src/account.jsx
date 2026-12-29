import React, { useState } from "react";
import { api, session } from "./api.js";
import { Pager, PasswordInput, State, usd, useData, values, when } from "./shared.jsx";
import { AdminPayouts } from "./payouts.jsx";

export function Orders({ run }) {
  const [page, setPage] = useState(1);
  const [data, load] = useData(`/orders?page=${page}`);
  const [tickets, setTickets] = useState({});
  const pay = (id) => run(async () => { const r = await api(`/orders/${id}/pay`, {}); if (r.url) location.href = r.url; else await load(); });
  const show = (id) => run(async () => { const r = await api(`/orders/${id}/tickets`); setTickets((t) => ({ ...t, [id]: r.tickets })); });
  const cancel = (id) => run(async () => { await api(`/orders/${id}/cancel`, {}); await load(); }, "Order cancelled");
  return <><div className="row between"><h1>My orders</h1><button onClick={load}>Refresh</button></div>
    <State data={data} list="orders" empty="No orders yet. Pick an event and book a ticket." />
    {data?.orders?.map((o) => <section className="panel" key={o.id}>
      <div className="row between"><h2>{o.eventName}</h2><span className={`status ${o.status}`}>{o.status.toLowerCase().replace("_", " ")}</span></div>
      <p>{o.quantity} ticket{o.quantity > 1 && "s"}, {usd(o.amountCents)}{o.discountCents > 0 && ` (saved ${usd(o.discountCents)})`}
        {o.status === "PENDING" && (o.paymentExpiresAt || o.reservedUntil) && <><br />Pay before {when(o.paymentExpiresAt || o.reservedUntil)}</>}</p>
      <div className="row">
        {o.status === "PENDING" && <><button className="primary" onClick={() => pay(o.id)}>Pay</button><button onClick={() => cancel(o.id)}>Cancel order</button></>}
        {o.status === "PAID" && <button onClick={() => show(o.id)}>Show tickets</button>}
      </div>
      <div className="row">{tickets[o.id]?.map((t) => <figure className="qr" key={t.id}><img src={t.qrDataUrl} alt={`QR code for ticket ${t.seatLabel}`} /><figcaption><b>{t.seatLabel}</b><code>{t.code}</code></figcaption></figure>)}</div>
    </section>)}
    <Pager page={page} set={setPage} total={data?.total} />
  </>;
}

function Recover({ run }) {
  const token = new URLSearchParams(location.search).get("reset");
  if (token) return <form className="row" onSubmit={(e) => { const f = values(e); run(async () => { await api("/auth/reset-password", { token, ...f }); history.replaceState(null, "", "/#account"); }, "Password changed. Log in."); }}>
    <PasswordInput name="newPassword" minLength="8" placeholder="New password" autoComplete="new-password" required /><button className="primary">Set new password</button></form>;
  return <form className="row" onSubmit={(e) => { const { email } = values(e); const resend = e.nativeEvent.submitter.value === "verify";
    run(() => api(resend ? "/auth/resend-verification" : "/auth/forgot-password", { email }), "If that account exists, an email is on its way."); }}>
    <input name="email" type="email" placeholder="Email" aria-label="Email" required /><button value="forgot">Reset password</button><button value="verify">Resend verification</button></form>;
}

export function Account({ user, setUser, run }) {
  const [apps, load] = useData(user?.role === "ADMIN" ? "/auth/admin/organizer-applications" : null);
  const auth = (e) => {
    const create = e.nativeEvent.submitter.value === "register";
    const f = values(e);
    run(async () => {
      if (create) await api("/auth/register", f);
      const s = await api("/auth/login", f); session.set(s); setUser(s.user); location.hash = "";
    });
  };
  const decide = (id, name, body, ok) => run(async () => { await api(`/auth/admin/organizers/${id}/${name}`, body); await load(); }, ok);
  if (!user) return <><h1>Log in</h1><form className="row panel" onSubmit={auth}>
    <label>Email<input name="email" type="email" autoComplete="email" required /></label><label>Password<PasswordInput name="password" minLength="8" autoComplete="current-password" required /></label>
    <button className="primary" value="login">Log in</button><button value="register">Create account</button></form><h2>Trouble logging in?</h2><Recover run={run} /></>;
  return <><h1>Account</h1><p>{user.email}</p>
    {user.role === "USER" && <form className="row panel" onSubmit={(e) => { const f = values(e); run(() => api("/auth/organizer/apply", f), "Applied. Log in again once approved."); }}>
      <input name="organizerName" placeholder="Organizer name" aria-label="Organizer name" required /><button className="primary">Apply to organize</button></form>}
    {user.role === "ADMIN" && <><h2>Organizer applications</h2><State data={apps} list="applications" empty="No applications waiting." />
      {apps?.applications?.map((a) => <p className="row" key={a.id}>{a.organizerName} ({a.email})
        <button className="primary" onClick={() => decide(a.id, "approve", {}, "Approved")}>Approve</button>
        <button onClick={() => { const reason = prompt("Reason for rejecting?"); if (reason !== null) decide(a.id, "reject", { reason }, "Rejected"); }}>Reject</button></p>)}
      <AdminPayouts run={run} /></>}
    <p><button onClick={() => { api("/auth/logout", { refreshToken: session.get()?.refreshToken }).catch(() => {}); session.set(null); setUser(null); location.hash = ""; }}>Log out</button></p></>;
}
