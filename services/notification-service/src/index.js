import express from "express";
import { Worker } from "bullmq";
import Redis from "ioredis";
import dotenv from "dotenv";
import { Resend } from "resend";

dotenv.config();

const connection = new Redis(process.env.REDIS_URL || "redis://redis:6379", {
  maxRetriesPerRequest: null, // required by BullMQ's blocking connection usage
});

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM_ADDRESS = process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

// Values from users (organizer name, rejection note) end up in HTML emails, so escape them.
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function sendEmail({ to, subject, html }) {
  const { error } = await resend.emails.send({ from: FROM_ADDRESS, to, subject, html });
  // Throwing makes BullMQ retry with exponential backoff.
  if (error) throw new Error(`Resend error: ${error.message || JSON.stringify(error)}`);
}

// Emails requested by auth-service (verification, password reset, organizer decisions).
const authEmailTemplates = {
  "auth.verify_email": ({ link }) => ({
    subject: "Verify your ReserveX email",
    html: `<p>Welcome to ReserveX! Confirm your email address to finish setting up your account:</p>
           <p><a href="${escapeHtml(link)}">Verify my email</a></p>
           <p>This link expires in 24 hours. If you did not sign up, you can ignore this email.</p>`,
  }),
  "auth.password_reset": ({ link, token, expiresInMinutes }) => ({
    subject: "Reset your ReserveX password",
    html: link
      ? `<p>We received a request to reset your password.</p>
         <p><a href="${escapeHtml(link)}">Choose a new password</a></p>
         <p>This link expires in ${escapeHtml(expiresInMinutes)} minutes. If you did not ask for this, you can ignore this email.</p>`
      : `<p>We received a request to reset your password.</p>
         <p>Your reset token (valid for ${escapeHtml(expiresInMinutes)} minutes):</p>
         <p><code>${escapeHtml(token)}</code></p>
         <p>If you did not ask for this, you can ignore this email.</p>`,
  }),
  "auth.organizer_decision": ({ approved, organizerName, note }) => ({
    subject: approved ? "You can now host events on ReserveX" : "Update on your ReserveX organizer application",
    html: approved
      ? `<p>Good news${organizerName ? `, <strong>${escapeHtml(organizerName)}</strong>` : ""}! Your organizer application was approved.</p>
         <p>Log in again to start creating events.</p>`
      : `<p>Your organizer application${organizerName ? ` for <strong>${escapeHtml(organizerName)}</strong>` : ""} was not approved.</p>
         ${note ? `<p>Reason: ${escapeHtml(note)}</p>` : ""}
         <p>You are welcome to apply again.</p>`,
  }),
};

const money = (cents) => (Number.isInteger(cents) ? `$${(cents / 100).toFixed(2)}` : null);
const ticketsText = (quantity) => (quantity ? `${quantity} ticket${quantity === 1 ? "" : "s"}` : "tickets");

const worker = new Worker(
  "notifications",
  async (job) => {
    // auth.* payloads carry single-use tokens / links, so never write them to the logs.
    console.log(`Processing ${job.name}`, job.name.startsWith("auth.") ? "[payload hidden]" : job.data);

    if (job.name === "order.created") {
      console.log(`Reservation started for order ${job.data.orderId} (no email sent)`);
      return;
    }

    if (job.name === "order.paid") {
      const { orderId, email, eventName, quantity, ticketIds = [], ticketId, amountCents } = job.data;

      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }

      if (process.env.SIMULATE_NOTIFICATION_FAILURES === "true" && Math.random() < 0.1) {
        throw new Error("Simulated transient failure");
      }

      // Orders paid before multi-ticket booking only have a single ticketId.
      const tickets = ticketIds.length ? ticketIds : ticketId ? [ticketId] : [];
      const count = quantity ?? (tickets.length || 1);
      const total = Number.isInteger(amountCents) ? `$${(amountCents / 100).toFixed(2)}` : null;

      // Throws on failure, so BullMQ retries with exponential backoff.
      await sendEmail({
        to: email,
        subject: eventName ? `Your tickets for ${eventName} are confirmed` : "Your tickets are confirmed",
        html: `<p>Your order <strong>${escapeHtml(orderId)}</strong> is confirmed${
          eventName ? ` for <strong>${escapeHtml(eventName)}</strong>` : ""
        }. See you there!</p>
          <p>${escapeHtml(count)} ticket${count === 1 ? "" : "s"}${total ? `, total ${escapeHtml(total)}` : ""}</p>
          ${tickets.length ? `<p>Ticket IDs:</p><ul>${tickets.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}`,
      });

      console.log(`Confirmation email sent for order ${orderId}`);
      return;
    }

    if (job.name === "order.failed") {
      const { orderId, email, eventName, quantity, reason } = job.data;
      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }

      const tickets = quantity ? `${quantity} ticket${quantity === 1 ? "" : "s"}` : "tickets";
      const what = eventName ? `your ${tickets} for ${eventName}` : `your ${tickets}`;
      const explanation =
        {
          RESERVATION_EXPIRED: `Your reservation for ${what} expired before payment was started.`,
          PAYMENT_EXPIRED: `The payment window for ${what} ran out before the payment was completed.`,
          PAYMENT_FAILED: `We could not start the payment for ${what}.`,
        }[reason] ?? `We could not complete your order for ${what}.`;

      await sendEmail({
        to: email,
        subject: eventName ? `Your order for ${eventName} was not completed` : "Your order was not completed",
        html: `<p>${escapeHtml(explanation)}</p>
          <p>No payment was taken. The tickets have been released, so you may be able to book them again if they are still available.</p>
          <p>Order reference: <code>${escapeHtml(orderId)}</code></p>`,
      });

      console.log(`Order-failed email sent for order ${orderId} (${reason})`);
      return;
    }

    if (job.name === "order.cancelled") {
      const { orderId, email, eventName, quantity, reason } = job.data;
      if (reason !== "EVENT_CANCELLED") {
        console.log(`Order ${orderId} cancelled by the customer (no email sent)`);
        return;
      }

      // The organizer cancelled the event while this order was still unpaid.
      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }
      await sendEmail({
        to: email,
        subject: eventName ? `${eventName} has been cancelled` : "Your event has been cancelled",
        html: `<p>${eventName ? `<strong>${escapeHtml(eventName)}</strong> has` : "The event you were booking has"} been cancelled by the organizer.</p>
          <p>Your reservation for ${escapeHtml(ticketsText(quantity))} was released. No payment was taken.</p>
          <p>Order reference: <code>${escapeHtml(orderId)}</code></p>`,
      });
      console.log(`Event-cancelled email sent for unpaid order ${orderId}`);
      return;
    }

    // A paid order of an event that was cancelled: tell the buyer now, and again once the money is on its way back.
    if (job.name === "order.refund_pending") {
      const { orderId, email, eventName, quantity, amountCents } = job.data;
      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }
      const total = money(amountCents);
      await sendEmail({
        to: email,
        subject: eventName ? `${eventName} has been cancelled: your refund is on the way` : "Your event has been cancelled: your refund is on the way",
        html: `<p>${eventName ? `<strong>${escapeHtml(eventName)}</strong> has` : "The event you booked has"} been cancelled by the organizer. We are sorry.</p>
          <p>We have started a full refund${total ? ` of <strong>${escapeHtml(total)}</strong>` : ""} for your ${escapeHtml(ticketsText(quantity))}. You do not need to do anything.
          Depending on your bank it can take 5-10 business days to show up on your statement.</p>
          <p>Order reference: <code>${escapeHtml(orderId)}</code></p>`,
      });
      console.log(`Refund-started email sent for order ${orderId}`);
      return;
    }

    // The organizer changed the date, time or venue of an event this buyer has tickets for.
    if (job.name === "order.event_updated") {
      const { orderId, email, eventName, quantity, changes = {} } = job.data;
      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }
      const when = (iso) => (iso ? `${new Date(iso).toUTCString().replace("GMT", "UTC")}` : "not set");
      const lines = [];
      if (changes.startsAt) lines.push(`<li><strong>Starts:</strong> ${escapeHtml(when(changes.startsAt.from))} &rarr; <strong>${escapeHtml(when(changes.startsAt.to))}</strong></li>`);
      if (changes.endsAt) lines.push(`<li><strong>Ends:</strong> ${escapeHtml(when(changes.endsAt.from))} &rarr; <strong>${escapeHtml(when(changes.endsAt.to))}</strong></li>`);
      if (changes.venue) lines.push(`<li><strong>Venue:</strong> ${escapeHtml(changes.venue.from || "not set")} &rarr; <strong>${escapeHtml(changes.venue.to || "not set")}</strong></li>`);
      await sendEmail({
        to: email,
        subject: eventName ? `Update for ${eventName}: details have changed` : "Update for your event: details have changed",
        html: `<p>The organizer of ${eventName ? `<strong>${escapeHtml(eventName)}</strong>` : "your event"} has changed the details of the event. Your ${escapeHtml(ticketsText(quantity))} remain valid.</p>
          <ul>${lines.join("")}</ul>
          <p>If the new details do not work for you, please contact the organizer.</p>
          <p>Order reference: <code>${escapeHtml(orderId)}</code></p>`,
      });
      console.log(`Event-updated email sent for order ${orderId}`);
      return;
    }

    if (job.name === "order.refunded") {
      const { orderId, email, eventName, amountCents, refundId } = job.data;
      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }
      const total = money(amountCents);
      await sendEmail({
        to: email,
        subject: eventName ? `Your refund for ${eventName} has been issued` : "Your refund has been issued",
        html: `<p>Your refund${total ? ` of <strong>${escapeHtml(total)}</strong>` : ""}${eventName ? ` for <strong>${escapeHtml(eventName)}</strong>` : ""} has been issued to your original payment method.
          Banks usually take 5-10 business days to show it.</p>
          <p>Order reference: <code>${escapeHtml(orderId)}</code>${refundId ? `<br>Refund reference: <code>${escapeHtml(refundId)}</code>` : ""}</p>`,
      });
      console.log(`Refund-issued email sent for order ${orderId}`);
      return;
    }

    // Tickets are being held for someone on the waitlist.
    if (job.name === "waitlist.offered") {
      const { email, eventId, eventName, quantity, expiresAt } = job.data;
      if (!email || new Date(expiresAt) <= new Date()) {
        console.warn(`waitlist offer for event ${eventId}: ${email ? "already expired" : "no email"}, skipping send`);
        return;
      }
      await sendEmail({
        to: email,
        subject: `Tickets are available for ${eventName}`,
        html: `<p>Good news: ${escapeHtml(ticketsText(quantity))} for <strong>${escapeHtml(eventName)}</strong> ${quantity === 1 ? "is" : "are"} being held for you.</p>
          <p>Claim before <strong>${escapeHtml(new Date(expiresAt).toUTCString().replace("GMT", "UTC"))}</strong>, or they go to the next person in line.</p>
          <p>Event reference: <code>${escapeHtml(eventId)}</code></p>`,
      });
      console.log(`Waitlist offer email sent for event ${eventId}`);
      return;
    }

    // Organizer payouts. The admin alert holds the request id and amount only, never payout details.
    if (job.name === "payout.requested") {
      const { payoutId, email, amountCents } = job.data;
      if (!email) {
        console.warn(`ADMIN_EMAIL is not set, no alert for payout ${payoutId}`);
        return;
      }
      await sendEmail({
        to: email,
        subject: `Payout request of ${money(amountCents)} is waiting for approval`,
        html: `<p>An organizer asked to withdraw <strong>${escapeHtml(money(amountCents))}</strong>.</p>
          <p>Request: <code>${escapeHtml(payoutId)}</code></p>`,
      });
      return;
    }

    if (job.name === "payout.paid") {
      const { payoutId, email, amountCents, paidInrPaise, transactionRef } = job.data;
      if (!email) {
        console.warn(`No email on file for payout ${payoutId}, skipping send`);
        return;
      }
      const inr = paidInrPaise ? ` (₹${(paidInrPaise / 100).toFixed(2)} sent)` : "";
      await sendEmail({
        to: email,
        subject: "Your ReserveX payout has been sent",
        html: `<p>Your withdrawal of <strong>${escapeHtml(money(amountCents))}</strong>${escapeHtml(inr)} has been sent.</p>
          <p>Transaction reference: <code>${escapeHtml(transactionRef)}</code><br>Request: <code>${escapeHtml(payoutId)}</code></p>`,
      });
      return;
    }

    if (job.name === "payout.rejected") {
      const { payoutId, email, amountCents, reason } = job.data;
      if (!email) {
        console.warn(`No email on file for payout ${payoutId}, skipping send`);
        return;
      }
      await sendEmail({
        to: email,
        subject: "Your ReserveX payout request was not approved",
        html: `<p>Your withdrawal of <strong>${escapeHtml(money(amountCents))}</strong> was rejected.</p>
          <p>Reason: ${escapeHtml(reason)}</p>
          <p>The amount is back in your balance, so you can request it again once this is sorted out.</p>
          <p>Request: <code>${escapeHtml(payoutId)}</code></p>`,
      });
      return;
    }

    const authTemplate = authEmailTemplates[job.name];
    if (authTemplate) {
      if (!job.data.email) {
        console.warn(`${job.name}: no email address, skipping`);
        return;
      }
      await sendEmail({ to: job.data.email, ...authTemplate(job.data) });
      console.log(`${job.name} email sent`);
      return;
    }

    console.log(`Unhandled job type: ${job.name}`);
  },
  { connection, concurrency: 5 }
);

worker.on("failed", (job, err) => console.error(`Job ${job.id} failed: ${err.message}`));
worker.on("completed", (job) => console.log(`Job ${job.id} completed`));

const app = express();
app.get("/health", (req, res) => res.json({ status: "ok" }));
const PORT = process.env.PORT || 4004;
app.listen(PORT, () => console.log(`notification-service listening on ${PORT}`));
