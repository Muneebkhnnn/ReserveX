import "dotenv/config";
import Stripe from "stripe";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
});

// Where Stripe sends the customer if they back out of Checkout. The order id lets that page
// tell them how to release their tickets straight away.
function cancelUrl(orderId) {
  const url = new URL(process.env.STRIPE_CANCEL_URL || "http://localhost:3000/payment-cancelled");
  url.searchParams.set("order_id", orderId);
  return url.toString();
}

export async function createCheckoutSession({ order, eventName, unitAmountCents, quantity }) {
  return stripe.checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: { name: eventName ? `${eventName} — ticket` : "Event ticket" },
            unit_amount: unitAmountCents,
          },
          quantity,
        },
      ],
      metadata: {
        orderId: order.id,
        eventId: order.eventId ?? "",
        userId: order.userId,
        quantity: String(quantity),
      },
      success_url:
        process.env.STRIPE_SUCCESS_URL ||
        "http://localhost:3000/payment-success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: cancelUrl(order.id),
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    },
    {
      // in case of double click for the same order resolve to the same Checkout Session.
      idempotencyKey: `checkout-session:${order.id}`,
    }
  );
}
