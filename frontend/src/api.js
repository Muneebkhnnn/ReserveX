import { mock } from "./mock.js";
export const MOCK = import.meta.env.VITE_MOCK === "true";
export const session = {
  get: () => JSON.parse(localStorage.getItem("rx") || "null"),
  set: (s) => (s ? localStorage.setItem("rx", JSON.stringify(s)) : localStorage.removeItem("rx")),
};
const BASE = (import.meta.env.VITE_API_BASE || "").replace(/\/$/, ""); // empty = same origin
const json = { "content-type": "application/json" };
let refreshing; // one refresh at a time: reusing a rotated refresh token logs out every session
export async function api(path, body, method = body ? "POST" : "GET", retry = true) {
  if (MOCK) return mock(path, body);
  const s = session.get();
  const file = body instanceof Blob;
  const res = await fetch(BASE + "/api" + path, { method, body: body && (file ? body : JSON.stringify(body)),
    headers: { ...(body && (file ? { "content-type": body.type } : json)), ...(s && { authorization: `Bearer ${s.accessToken}` }) } });
  if (res.status === 401 && s && retry && !path.startsWith("/auth/log")) {
    if (session.get()?.accessToken === s.accessToken) {
      refreshing ||= fetch(BASE + "/api/auth/refresh", { method: "POST", headers: json, body: JSON.stringify({ refreshToken: s.refreshToken }) })
        .then(async (r) => { session.set(r.ok ? await r.json() : null); if (!r.ok) dispatchEvent(new Event("rx-logout")); })
        .finally(() => (refreshing = null));
    }
    await refreshing;
    return api(path, body, method, false);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.details?.map((d) => `${d.field}: ${d.message}`).join(", ") || data.error || `Request failed (${res.status})`);
  return data;
}
