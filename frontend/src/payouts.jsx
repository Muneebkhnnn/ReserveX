import React, { useState } from "react";
import { api } from "./api.js";
import { Pager, PasswordInput, State, title, usd, useData, values, when } from "./shared.jsx";

const FIELDS = { UPI: [["upiId", "UPI ID"]], PAYPAL: [["email", "PayPal email"]], BANK: [["accountHolder", "Account holder"], ["accountNumber", "Account number"], ["ifsc", "IFSC code"]] };

export function Payouts({ run }) {
  const [page, setPage] = useState(1);
  const [bal, reloadBal] = useData("/payouts/balance");
  const [history, reload] = useData(`/payouts?page=${page}`);
  const [saved, reloadMethod] = useData("/payouts/method");
  const [type, setType] = useState("UPI");
  const save = (e) => {
    const f = values(e);
    const form = e.target;
    run(async () => {
      await api("/payouts/method", { ...f, type }, "PUT");
      form.reset(); setType("UPI"); await reloadMethod();
    }, "Payout details saved");
  };
  const withdraw = () => run(async () => { await api("/payouts", {}); await reload(); await reloadBal(); }, "Withdrawal requested");
  return <section className="panel"><h2>Balance {bal && !bal.error ? usd(bal.availableCents) : ""}</h2>
    {bal?.error ? <p role="alert">{bal.error}</p> : bal && <p className="muted">{usd(bal.heldSalesCents)} still held. Platform fee {bal.feePercent}%, minimum withdrawal {usd(bal.minimumCents)}.</p>}
    <p><button className="primary" disabled={!bal?.canWithdraw} onClick={withdraw}>Withdraw balance</button></p>
    <h3>Payout details</h3>
    <p>{saved?.method ? `Paying to ${saved.method.type} ${saved.method.hint}` : "No payout details saved."}</p>
    <form className="row" onSubmit={save}>
      <label>Method<select value={type} onChange={(e) => setType(e.target.value)}>{Object.keys(FIELDS).map((t) => <option key={t}>{t}</option>)}</select></label>
      {FIELDS[type].map(([n, l]) => <label key={n}>{l}<input name={n} required /></label>)}
      <label>Your password<PasswordInput name="password" autoComplete="current-password" required /></label>
      <button>Save details</button></form>
    {history?.payouts?.length > 0 && <h3>History</h3>}
    {history?.payouts?.map((p) => <p key={p.id}>{when(p.requestedAt)}: {usd(p.amountCents)}, {title(p.status)}{p.transactionRef && `, ref ${p.transactionRef}`}{p.rejectReason && `, ${p.rejectReason}`}</p>)}
    <Pager page={page} set={setPage} total={history?.total} />
  </section>;
}

export function AdminPayouts({ run }) {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [data, load] = useData(`/admin/payouts?page=${page}${status && `&status=${status}`}`);
  const [detail, setDetail] = useState(null);
  const act = (id, name, body, ok) => run(async () => { await api(`/admin/payouts/${id}/${name}`, body); await load(); }, ok);
  const paid = (id) => (e) => { const f = values(e); act(id, "paid", { transactionRef: f.ref, ...(f.inr && { paidInrPaise: Math.round(f.inr * 100) }) }, "Marked paid"); };
  return <><h2>Payout requests</h2>
    <select aria-label="Filter by status" value={status} onChange={(e) => { setPage(1); setStatus(e.target.value); }}>
      <option value="">All</option>{["REQUESTED", "IN_PROGRESS", "PAID", "REJECTED"].map((s) => <option key={s} value={s}>{title(s)}</option>)}</select>
    <State data={data} list="payouts" empty="No payout requests." />
    {data?.payouts?.map((p) => <section className="panel" key={p.id}><p>{usd(p.amountCents)} to {p.method.hint}, {title(p.status)}{p.rejectReason && `: ${p.rejectReason}`}</p>
      {["REQUESTED", "IN_PROGRESS"].includes(p.status) && <div className="row">
        <button onClick={() => run(async () => setDetail((await api(`/admin/payouts/${p.id}`)).payout))}>Show details</button>
        {p.status === "REQUESTED" && <button className="primary" onClick={() => act(p.id, "approve", {}, "Approved")}>Approve</button>}
        <button className="danger" onClick={() => { const reason = prompt("Why reject? The organizer is emailed this reason."); if (reason) act(p.id, "reject", { reason }, "Rejected"); }}>Reject</button></div>}
      {detail?.id === p.id && <pre>{JSON.stringify({ ...detail.details, overdrawnCents: detail.overdrawnCents }, null, 1)}</pre>}
      {p.status === "IN_PROGRESS" && <form className="row" onSubmit={paid(p.id)}><input name="ref" placeholder="Transaction id" aria-label="Transaction id" required /><input name="inr" type="number" step="0.01" placeholder="INR sent" aria-label="INR sent" /><button className="primary">Mark paid</button></form>}
    </section>)}
    <Pager page={page} set={setPage} total={data?.total} />
  </>;
}
