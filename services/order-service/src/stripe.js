import "dotenv/config";
import Stripe from "stripe";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
});

export async function createCheckoutSession({ order, ticket, amountCents }) {
  return stripe.checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: { name: `Ticket — Seat ${ticket.seatLabel}` },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
      ],
      metadata: {
        orderId: order.id,
        ticketId: order.ticketId,
        userId: order.userId,
      },
      success_url:
        process.env.STRIPE_SUCCESS_URL ||
        "http://localhost:3000/payment-success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: process.env.STRIPE_CANCEL_URL || "http://localhost:3000/payment-cancelled",
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    },
    {
    
      // in case of double click for the same order resolve to the same Checkout Session.
      idempotencyKey: `checkout-session:${order.id}`,
    }
  );
}
