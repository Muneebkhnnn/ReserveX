import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { session, MOCK } from "./api.js";
import { Events, EventPage } from "./events.jsx";
import { Orders, Account } from "./account.jsx";
import { Organizer, ManageEvent } from "./organizer.jsx";
import "./styles.css";

// Coming back from Stripe Checkout (STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL) or from a password-reset email.
const params = new URLSearchParams(location.search);
const PAYMENT = {
  success: "Payment received. Your order updates within a few seconds; press Refresh.",
  cancelled: "Payment cancelled, nothing was charged. Your tickets stay held for a few minutes.",
}[params.get("payment")] || "";
if (PAYMENT) history.replaceState(null, "", `${location.pathname}#orders`);
if (params.has("reset")) history.replaceState(null, "", `${location.pathname}${location.search}#account`);

function App() {
  const [hash, setHash] = useState(location.hash.slice(1));
  const [user, setUser] = useState(session.get()?.user);
  const [msg, setMsg] = useState({ text: PAYMENT });
  useEffect(() => {
    const route = () => { setHash(location.hash.slice(1)); setMsg({ text: "" }); scrollTo(0, 0); };
    const out = () => setUser(null);
    addEventListener("hashchange", route); addEventListener("rx-logout", out);
    return () => { removeEventListener("hashchange", route); removeEventListener("rx-logout", out); };
  }, []);
  const run = async (fn, ok = "") => {
    setMsg({ text: "" });
    try { await fn(); if (ok) setMsg({ text: ok }); } catch (e) { setMsg({ text: e.message, error: true }); }
  };
  const [page, id] = hash.split("/");
  const organizer = user?.role === "ORGANIZER";
  const View = (page === "event" && id && EventPage) || (page === "manage" && id && organizer && ManageEvent)
    || { orders: user && Orders, organizer: organizer && Organizer, account: Account }[page] || Events;
  const link = (to, text) => <a href={`#${to}`} aria-current={page === to ? "page" : undefined}>{text}</a>;
  return <>
    <nav><a className="brand" href="#">ReserveX</a>{link("", "Events")}{user && link("orders", "My orders")}{organizer && link("organizer", "Organizer")}{link("account", user ? "Account" : "Log in")}</nav>
    <main>{MOCK && <p className="muted">Mock data mode</p>}<View key={hash} id={id} user={user} setUser={setUser} run={run} /></main>
    <div role="status" aria-live="polite">{msg.text && <button className={`toast ${msg.error ? "no" : ""}`} title="Dismiss" onClick={() => setMsg({ text: "" })}>{msg.text}</button>}</div>
  </>;
}
createRoot(document.getElementById("root")).render(<App />);
