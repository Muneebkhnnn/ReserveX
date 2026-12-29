import React, { useState } from "react";
import { api } from "./api.js";
import { local, Numbers, Pager, State, title, usd, useData, values, when } from "./shared.jsx";
import { EventForm } from "./eventForm.jsx";
import { Payouts } from "./payouts.jsx";
import { Scanner } from "./scanner.jsx";

export function Organizer({ run }) {
  const [page, setPage] = useState(1);
  const [data, load] = useData(`/host/events?page=${page}`);
  const [overview] = useData("/host/stats?limit=1"); // totals cover every event, whatever the page
  const t = overview?.totals;
  return <><h1>Organizer</h1>
    {overview?.error && <p role="alert">{overview.error}</p>}
    {t && <Numbers of={{ events: t.events, ticketsSold: t.ticketsSold, ticketsHeld: t.ticketsReserved, paidOrders: t.paidOrders, grossCents: t.grossRevenueCents, refundedCents: t.refundedCents + t.refundPendingCents, netCents: t.netRevenueCents }} />}
    <details className="panel"><summary>New event</summary><EventForm run={run} done={load} /></details>
    <h2>Your events</h2>
    <State data={data} list="events" empty="No events yet. Create your first one above." />
    {data?.events?.map((ev) => <section className="panel row between" key={ev.id}>
      <div><h3><a href={`#manage/${ev.id}`}>{ev.title}</a></h3><p className="muted">{when(ev.startsAt)}, {ev.tickets?.sold ?? 0} of {ev.totalTickets} sold</p></div>
      <span className={`status ${ev.status}`}>{ev.status.toLowerCase()}</span></section>)}
    <Pager page={page} set={setPage} total={data?.total} />
    <Payouts run={run} />
  </>;
}

const RANGES = { "7d": ["Last 7 days, hourly", "hour", 7], "30d": ["Last 30 days", "day", 30], all: ["Since first sale", "day"] };

function SalesChart({ points, metric, hourly }) {
  const max = Math.max(...points.map((p) => p[metric]), 0);
  if (!max) return <p className="muted">No sales in this period.</p>;
  const show = (v) => (metric === "revenueCents" ? usd(v) : `${v} tickets`);
  const at = (p) => (hourly ? when(p.start) : new Date(p.start).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }));
  const step = 640 / Math.max(points.length, 14); // a few buckets should not become huge blocks
  return <figure className="chart">
    <figcaption>Peak {show(max)} per {hourly ? "hour" : "day (UTC)"}</figcaption>
    <svg viewBox="0 0 640 160" preserveAspectRatio="none" role="img" aria-label={`Sales over time, peak ${show(max)}`}>
      {points.map((p, i) => <rect key={p.start} x={i * step} width={step * 0.8} y={160 - (p[metric] / max) * 156} height={(p[metric] / max) * 156}><title>{`${at(p)}: ${show(p[metric])}`}</title></rect>)}
    </svg>
    <div className="row between muted"><span>{at(points[0])}</span><span>{at(points.at(-1))}</span></div>
  </figure>;
}

function Sales({ ev }) {
  const [range, setRange] = useState("30d");
  const [metric, setMetric] = useState("revenueCents");
  const [, bucket, days] = RANGES[range];
  // Starts on a bucket boundary: exactly N buckets, and the same request between renders.
  const unit = bucket === "hour" ? 3600e3 : 86400e3;
  const count = bucket === "hour" ? days * 24 : days;
  const from = days ? `&from=${new Date((Math.floor(Date.now() / unit) - count + 1) * unit).toISOString()}` : "";
  const [stats, reload] = useData(`/host/events/${ev.id}/stats?bucket=${bucket}${from}`);
  const [wait] = useData(`/host/events/${ev.id}/waitlist`);
  const [refunds] = useData(ev.status === "CANCELLED" ? `/host/events/${ev.id}/refunds` : null);
  return <>
    <div className="row">
      <select aria-label="Period" value={range} onChange={(e) => setRange(e.target.value)}>{Object.entries(RANGES).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select>
      <select aria-label="Measure" value={metric} onChange={(e) => setMetric(e.target.value)}><option value="revenueCents">Revenue</option><option value="tickets">Tickets</option></select>
      <button onClick={reload}>Refresh</button>
    </div>
    <State data={stats} />
    {stats?.series && <><SalesChart points={stats.series.points} metric={metric} hourly={stats.series.bucket === "hour"} />
      <Numbers of={stats.sales} /><h3>Tickets</h3><Numbers of={stats.tickets} /><h3>Orders</h3><Numbers of={stats.funnel} /></>}
    {refunds && <><h3>Refunds</h3><Numbers of={refunds.refunds || refunds} /></>}
    <h3>Waitlist</h3><Numbers of={wait?.waitlist} />
  </>;
}

function CheckIn({ ev }) {
  const base = `/host/events/${ev.id}/check-in`;
  const [door] = useData(base);
  const [added, setAdded] = useState(0); // counted here, so a busy door does not reload the totals after every scan
  const [result, setResult] = useState(null);
  const check = async (code) => {
    try {
      const r = await api(base, { code });
      setAdded((n) => n + 1);
      setResult({ ok: true, text: `Let in: ${r.ticket.seatLabel}`, at: Date.now() });
    } catch (e) {
      setResult({ ok: false, text: e.message, at: Date.now() });
    }
    navigator.vibrate?.(100);
  };
  return <>
    <State data={door} />
    {door && !door.error && <Numbers of={{ sold: door.sold, checkedIn: door.checkedIn + added, remaining: door.remaining - added }} />}
    <Scanner onCode={check} />
    {result && <p key={result.at} role="status" className={`scan ${result.ok ? "ok" : "no"}`}>{result.text}</p>}
    <form className="row" onSubmit={(e) => { const f = values(e); e.target.reset(); check(f.code); }}>
      <input name="code" placeholder="Or type the ticket code" aria-label="Ticket code" required /><button>Check in</button></form>
  </>;
}

// Limits of a promo code. Empty field = no limit. Only changed fields are sent.
function PromoLimits({ promo, save }) {
  const start = { maxUses: promo?.maxUses ?? "", perUserLimit: promo?.perUserLimit ?? 1, startsAt: local(promo?.startsAt), endsAt: local(promo?.endsAt) };
  return <>
    <label>Total uses<input name="maxUses" type="number" min="1" placeholder="No limit" defaultValue={start.maxUses} /></label>
    <label>Uses per buyer<input name="perUserLimit" type="number" min="1" max="20" defaultValue={start.perUserLimit} required /></label>
    <label>Valid from<input name="startsAt" type="datetime-local" defaultValue={start.startsAt} /></label>
    <label>Valid until<input name="endsAt" type="datetime-local" defaultValue={start.endsAt} /></label>
  </>;
}
const limitsFrom = (f, before) => {
  const body = {};
  for (const k of ["maxUses", "perUserLimit", "startsAt", "endsAt"]) {
    const old = k.endsWith("At") ? local(before?.[k]) : String(before?.[k] ?? "");
    if (f[k] === old) continue;
    body[k] = f[k] === "" ? null : k.endsWith("At") ? new Date(f[k]).toISOString() : Number(f[k]);
  }
  return body;
};

function Promos({ ev, run }) {
  const base = `/host/events/${ev.id}/promo-codes`;
  const [data, load] = useData(base);
  const [editing, setEditing] = useState(null);
  const change = (id, body, ok) => run(async () => { await api(`${base}/${id}`, body, "PATCH"); setEditing(null); await load(); }, ok);
  const add = (e) => {
    const f = values(e);
    const form = e.target;
    run(async () => {
      await api(base, { code: f.code, discountType: f.type, value: f.type === "PERCENT" ? Number(f.value) : Math.round(f.value * 100), ...limitsFrom(f) });
      form.reset(); await load();
    }, "Promo code added");
  };
  return <>
    <State data={data} list="promoCodes" empty="No promo codes yet." />
    {data?.promoCodes?.map((p) => <div className="panel" key={p.id}>
      <p><b>{p.code}</b>, {p.discountType === "PERCENT" ? `${p.value}%` : usd(p.value)} off{!p.active && ", switched off"}<br />
        <span className="muted">Used {p.usedCount}{p.maxUses && ` of ${p.maxUses}`}, {p.perUserLimit} per buyer{p.endsAt && `, until ${when(p.endsAt)}`}</span></p>
      <div className="row"><button onClick={() => setEditing(editing === p.id ? null : p.id)}>{editing === p.id ? "Close" : "Edit limits"}</button>
        {ev.status !== "CANCELLED" && <button onClick={() => change(p.id, { active: !p.active })}>{p.active ? "Switch off" : "Switch on"}</button>}</div>
      {editing === p.id && <form className="row" onSubmit={(e) => { const body = limitsFrom(values(e), p); if (Object.keys(body).length) change(p.id, body, "Limits saved"); else setEditing(null); }}>
        <PromoLimits promo={p} /><button className="primary">Save limits</button></form>}
    </div>)}
    {ev.status !== "CANCELLED" && <><h3>New code</h3><form className="row" onSubmit={add}>
      <label>Code<input name="code" required /></label>
      <label>Type<select name="type"><option value="PERCENT">% off</option><option value="FIXED">USD off</option></select></label>
      <label>Amount<input name="value" type="number" min="0.01" step="0.01" required /></label>
      <PromoLimits /><button className="primary">Add code</button></form></>}
  </>;
}

function Details({ ev, run, reload }) {
  const base = `/host/events/${ev.id}`;
  const images = ev.images || [];
  const change = (fn, ok) => () => run(async () => { await fn(); await reload(); }, ok);
  const upload = (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) change(() => api(`${base}/images`, file), "Image uploaded")(); };
  return <>
    <h3>Images</h3>
    <div className="row">{images.map((i, n) => <figure className="qr" key={i.id}><img src={i.thumbUrl} alt={`Event image ${n + 1}`} />
      {n > 0 && <button onClick={change(() => api(`${base}/images/order`, { imageIds: [i.id, ...images.filter((x) => x.id !== i.id).map((x) => x.id)] }, "PUT"), "Cover changed")}>Make cover</button>}
      <button onClick={change(() => api(`${base}/images/${i.id}`, undefined, "DELETE"), "Image deleted")}>Delete image</button></figure>)}</div>
    {ev.status !== "CANCELLED" && <><input type="file" aria-label="Upload an image" accept="image/jpeg,image/png,image/webp" onChange={upload} />
      <h3>Edit event</h3><EventForm key={ev.updatedAt} event={ev} run={run} done={reload} /></>}
  </>;
}

function Tickets({ ev }) {
  const [page, setPage] = useState(1);
  const [data] = useData(`/host/events/${ev.id}/tickets?page=${page}&limit=20`);
  return <><State data={data} list="tickets" empty="Tickets are created when the event is published." />
    {data?.tickets?.map((t) => <div key={t.id}>{t.seatLabel}, {t.status.toLowerCase()}{t.checkedInAt && ", checked in"}</div>)}
    <Pager page={page} set={setPage} more={data?.tickets?.length === 20} /></>;
}

const TABS = { sales: ["Sales", Sales], checkin: ["Check-in", CheckIn], promos: ["Promo codes", Promos], details: ["Details and images", Details], tickets: ["Tickets", Tickets] };

export function ManageEvent({ id, run }) {
  const [data, load] = useData(`/host/events/${encodeURIComponent(id)}`);
  const [tab, setTab] = useState("sales");
  const ev = data?.event;
  if (!ev) return <><State data={data} /><a href="#organizer">Back to your events</a></>;
  const act = (name, ok) => () => run(async () => { await api(`/host/events/${ev.id}/${name}`, {}); await load(); }, ok);
  const remove = () => confirm("Delete this draft?") && run(async () => { await api(`/host/events/${ev.id}`, undefined, "DELETE"); location.hash = "organizer"; }, "Deleted");
  const Tab = TABS[tab][1];
  return <>
    <p><a href="#organizer">Your events</a></p>
    <div className="row between"><h1>{ev.title}</h1><span className={`status ${ev.status}`}>{title(ev.status)}</span></div>
    <p className="muted">{when(ev.startsAt)}, {ev.venue.name}, {ev.venue.city}</p>
    {ev.warnings?.map((w) => <p className="muted" key={w}>{w}</p>)}
    <div className="row">
      {ev.status === "DRAFT" && <><button className="primary" onClick={act("publish", "Published")}>Publish</button><button className="danger" onClick={remove}>Delete draft</button></>}
      {ev.status === "PUBLISHED" && <button onClick={act("pause", "Paused")}>Pause sales</button>}
      {ev.status === "PAUSED" && <button onClick={act("resume", "Resumed")}>Resume sales</button>}
      {ev.status !== "CANCELLED" && <button className="danger" onClick={() => confirm("Cancel this event and refund buyers?") && act("cancel", "Cancelled")()}>Cancel event</button>}
      {ev.status !== "DRAFT" && <a href={`#event/${ev.id}`}>View public page</a>}
    </div>
    <div className="row tabs" role="tablist">{Object.entries(TABS).map(([k, [l]]) => <button key={k} role="tab" aria-selected={k === tab} onClick={() => setTab(k)}>{l}</button>)}</div>
    <Tab key={tab} ev={ev} run={run} reload={load} />
  </>;
}
