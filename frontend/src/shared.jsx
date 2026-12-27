import React, { useEffect, useState } from "react";
import { api } from "./api.js";

export const usd = (c) => `$${((c || 0) / 100).toFixed(2)}`;
export const values = (e) => { e.preventDefault(); return Object.fromEntries(new FormData(e.target)); };
export function useData(path) {
  const [data, setData] = useState(null);
  const load = () => api(path).then(setData).catch((e) => setData({ error: e.message }));
  useEffect(() => { load(); }, [path]);
  return [data, load];
}
export const Numbers = ({ of }) => <p>{Object.entries(of || {}).filter(([, v]) => typeof v === "number").map(([k, v]) =>
  <span key={k} style={{ marginRight: 16 }}>{k.replace("Cents", "")}: <b>{k.endsWith("Cents") ? usd(v) : v}</b></span>)}</p>;
