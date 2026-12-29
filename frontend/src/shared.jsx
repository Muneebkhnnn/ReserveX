import React, { useEffect, useRef, useState } from "react";
import { api } from "./api.js";

export const usd = (c) => `$${((c || 0) / 100).toFixed(2)}`;
export const when = (d) => new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
export const values = (e) => { e.preventDefault(); return Object.fromEntries(new FormData(e.target)); };
export function PasswordInput(props) {
  const [visible, setVisible] = useState(false);
  return <span className="password-field">
    <input {...props} type={visible ? "text" : "password"} />
    <button type="button" className="password-toggle" aria-label={visible ? "Hide password" : "Show password"}
      aria-pressed={visible} onClick={() => setVisible((v) => !v)}>{visible ? "Hide" : "Show"}</button>
  </span>;
}
// ISO time <-> the value of a datetime-local input (the viewer's own time zone)
export const local = (d) => (d ? new Date(new Date(d) - new Date(d).getTimezoneOffset() * 6e4).toISOString().slice(0, 16) : "");
export const CATEGORIES = ["CONCERT", "FESTIVAL", "CLUB", "HOUSE", "SPORTS", "OTHER"];
export const title = (s) => s.charAt(0) + s.slice(1).toLowerCase().replaceAll("_", " ");

// `path` null = do not load. A slow answer for an old path is ignored.
export function useData(path) {
  const [data, setData] = useState(null);
  const latest = useRef(path);
  latest.current = path;
  const keep = (d) => latest.current === path && setData(d);
  const load = () => (path ? api(path).then(keep).catch((e) => keep({ error: e.message })) : Promise.resolve());
  useEffect(() => { load(); }, [path]);
  return [data, load];
}

export const State = ({ data, list, empty }) =>
  !data ? <p className="muted">Loading…</p> : data.error ? <p role="alert">{data.error}</p> : list && !data[list]?.length ? <p className="muted">{empty}</p> : null;

export const Pager = ({ page, set, total, size = 20, more = total > page * size }) =>
  page === 1 && !more ? null : (
    <p className="row pager"><button disabled={page === 1} onClick={() => set(page - 1)}>Previous</button>
      <span>Page {page}{total ? ` of ${Math.ceil(total / size)}` : ""}</span>
      <button disabled={!more} onClick={() => set(page + 1)}>Next</button></p>
  );

const label = (k) => title(k.replace("Cents", "").replace(/([a-z])([A-Z])/g, "$1 $2").toUpperCase().replaceAll(" ", "_"));
// A few names and values that would read badly as generated.
const SPECIAL = { sellThroughPercent: ["Sell-through", (v) => `${v}%`], conversionRate: ["Checkout conversion", (v) => `${Math.round(v * 100)}%`] };
export const Numbers = ({ of }) => <dl className="numbers">{Object.entries(of || {}).filter(([, v]) => typeof v === "number").map(([k, v]) => {
  const [name, show] = SPECIAL[k] || [label(k), k.endsWith("Cents") ? usd : String];
  return <div key={k}><dt>{name}</dt><dd>{show(v)}</dd></div>;
})}</dl>;
