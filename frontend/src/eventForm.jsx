import React, { useState } from "react";
import { api } from "./api.js";
import { CATEGORIES, local, title, values } from "./shared.jsx";

const FIELDS = [["title", "Title"], ["venueName", "Venue"], ["venueAddress", "Address"], ["city", "City"], ["startsAt", "Starts", "datetime-local"],
  ["endsAt", "Ends", "datetime-local"], ["price", "Price (USD)", "number"], ["totalTickets", "Tickets", "number"], ["maxPerCustomer", "Limit per buyer", "number"]];
const REQUIRED = ["title", "venueName", "city", "startsAt", "price", "totalTickets"];
const NUMBERS = ["totalTickets", "maxPerCustomer", "venueAreaM2", "verifiedMaxOccupancy"];
const CLEARABLE = { endsAt: null, venueAreaM2: null, venueArrangement: null, verifiedMaxOccupancy: null, description: "", venueAddress: "" };
const LIMITED_BY = { area: "floor area", declared_occupancy: "your occupancy limit", platform_limit: "the platform limit" };

// Advisory only: asks the API how many people fit, and can copy the answer into "Tickets".
function Capacity({ start }) {
  const [result, setResult] = useState(null);
  const estimate = (e) => {
    const f = e.target.form.elements;
    const num = (v) => (v ? Number(v) : undefined);
    api("/host/capacity-estimate", { areaM2: Number(f.venueAreaM2.value), arrangement: f.venueArrangement.value || "STANDING",
      declaredMaxOccupancy: num(f.verifiedMaxOccupancy.value) })
      .then(setResult).catch((err) => setResult({ error: err.message }));
  };
  const use = (e) => { e.target.form.elements.totalTickets.value = result.recommendedMaxTickets; };
  return <details className="wide"><summary>Estimate venue capacity</summary>
    <div className="row">
      <label>Usable area (m²)<input name="venueAreaM2" type="number" min="1" step="0.1" defaultValue={start.venueAreaM2 ?? ""} /></label>
      <label>Arrangement<select name="venueArrangement" defaultValue={start.venueArrangement ?? ""}><option value="">Not set</option><option value="STANDING">Standing</option><option value="SEATED">Seated</option><option value="MIXED">Seating + standed</option></select></label>
      <label>Venue’s occupancy limit<input name="verifiedMaxOccupancy" type="number" min="1" defaultValue={start.verifiedMaxOccupancy ?? ""} /></label>
      <button type="button" onClick={estimate}>Estimate</button>
    </div>
    {result?.error && <p role="alert">{result.error}</p>}
    {result?.recommendedMaxTickets !== undefined && <>
      <p>Up to <b>{result.recommendedMaxTickets}</b> tickets, limited by {LIMITED_BY[result.limitedBy]}. <button type="button" onClick={use}>Use this number</button></p>
      {result.warnings.map((w) => <p className="muted" key={w}>{w}</p>)}</>}
  </details>;
}

// One form for create and edit. Editing sends only what changed, so untouched dates are not re-validated.
export function EventForm({ event, run, done }) {
  const start = event ? { ...event, ...event.capacityPlanning, venueName: event.venue.name, venueAddress: event.venue.address, city: event.venue.city,
    startsAt: local(event.startsAt), endsAt: local(event.endsAt), price: event.price / 100 } : {};
  const save = (e) => {
    const f = values(e);
    const form = e.target;
    const body = {};
    for (const [k, v] of Object.entries(f)) {
      if (v === String(start[k] ?? "")) continue;
      if (v === "") { if (event && k in CLEARABLE) body[k] = CLEARABLE[k]; continue; }
      body[k] = k.endsWith("At") ? new Date(v).toISOString() : k === "price" ? Math.round(v * 100) : NUMBERS.includes(k) ? Number(v) : v;
    }
    if (!event) body.maxPerCustomer ??= Math.min(4, body.totalTickets);
    run(async () => {
      await api(event ? `/host/events/${event.id}` : "/host/events", body, event ? "PATCH" : "POST");
      if (!event) form.reset();
      await done();
    }, event ? "Saved" : "Draft created");
  };
  return <form className="fields" onSubmit={save}>
    {FIELDS.map(([n, l, t]) => <label key={n}>{l}<input name={n} type={t || "text"} step={n === "price" ? "0.01" : undefined} defaultValue={start[n] ?? ""} required={REQUIRED.includes(n)} /></label>)}
    <label>Category<select name="category" defaultValue={start.category || "OTHER"}>{CATEGORIES.map((c) => <option key={c} value={c}>{title(c)}</option>)}</select></label>
    <label className="wide">Description<textarea name="description" rows="3" defaultValue={start.description ?? ""} /></label>
    <Capacity start={start} />
    <button className="primary">{event ? "Save changes" : "Create draft"}</button></form>;
}
