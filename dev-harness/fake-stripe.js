
// ---- TEST ONLY: in-memory Checkout, state shared with the test script through files
import fs from "fs";
const created = new Map();
const paidFlag = (id) => fs.existsSync(`/tmp/rx3/paid-${id}`);
stripe.checkout = {
  sessions: {
    async create(params, opts) {
      if (created.has(opts.idempotencyKey)) return created.get(opts.idempotencyKey);
      const id = "cs_test_" + Math.random().toString(36).slice(2, 12);
      const session = { id, url: `https://checkout.test/${id}`, status: "open", payment_status: "unpaid" };
      created.set(opts.idempotencyKey, session);
      fs.appendFileSync("/tmp/rx3/stripe-created.jsonl", JSON.stringify({ id, params }) + "\n");
      return session;
    },
    async retrieve(id) {
      const s = [...created.values()].find((x) => x.id === id) || { id, status: "open" };
      return { ...s, payment_status: paidFlag(id) ? "paid" : "unpaid", status: paidFlag(id) ? "complete" : s.status, payment_intent: "pi_test_" + id };
    },
    async expire(id) {
      if (paidFlag(id)) throw new Error("Only open sessions can be expired");
      const s = [...created.values()].find((x) => x.id === id);
      if (s) s.status = "expired";
      return { id, status: "expired" };
    },
  },
};

// ---- TEST ONLY: refunds. Behaviour per payment intent is switched with a file /tmp/rx3/refund-mode-<payment_intent>:
//   (none)            refund succeeds immediately
//   pending           refund is created as "pending" (finished by a webhook or by /tmp/rx3/refund-settled-<refund id>)
//   failed            refund is created as "failed"
//   error-transient   Stripe API error (retried)
//   error-permanent   invalid request (not retried)
//   already           charge_already_refunded
const refundsById = new Map();
const refundsByKey = new Map();
const refundMode = (pi) => { try { return fs.readFileSync(`/tmp/rx3/refund-mode-${pi}`, "utf8").trim(); } catch { return ""; } };
const stripeError = (type, code, message) => Object.assign(new Error(message), { type, code });
stripe.refunds = {
  async create(params, opts) {
    if (refundsByKey.has(opts.idempotencyKey)) return refundsByKey.get(opts.idempotencyKey);
    const mode = refundMode(params.payment_intent);
    if (mode === "error-transient") throw stripeError("StripeAPIError", undefined, "Stripe is having a bad day");
    if (mode === "error-permanent") throw stripeError("StripeInvalidRequestError", "charge_expired_for_refund", "This charge is too old to refund");
    if (mode === "already") throw stripeError("StripeInvalidRequestError", "charge_already_refunded", "Charge has already been refunded.");
    const id = "re_test_" + Math.random().toString(36).slice(2, 12);
    const status = mode === "pending" ? "pending" : mode === "failed" ? "failed" : "succeeded";
    const refund = { id, status, amount: params.amount, payment_intent: params.payment_intent, metadata: params.metadata, ...(status === "failed" ? { failure_reason: "expired_or_canceled_card" } : {}) };
    refundsById.set(id, refund);
    refundsByKey.set(opts.idempotencyKey, refund);
    fs.appendFileSync("/tmp/rx3/refunds-created.jsonl", JSON.stringify({ ...refund, idempotencyKey: opts.idempotencyKey }) + "\n");
    return refund;
  },
  async retrieve(id) {
    const r = refundsById.get(id);
    if (!r) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such refund: " + id);
    return fs.existsSync(`/tmp/rx3/refund-settled-${id}`) ? { ...r, status: "succeeded" } : r;
  },
  async list({ payment_intent }) {
    return { data: [...refundsById.values()].filter((r) => r.payment_intent === payment_intent) };
  },
};
