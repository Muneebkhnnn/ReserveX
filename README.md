# ReserveX — Flash-Sale Ticket Booking Platform

ReserveX is a backend-focused **microservices ticket-booking system** designed for high-concurrency scenarios such as flash sales, where many users may try to reserve the same ticket at the same time.

The project focuses on the parts of booking systems that become difficult under load: preventing overselling, keeping ticket and order state consistent, handling Stripe webhooks safely, processing work asynchronously, and recovering when jobs or services fail.

The reservation flow has been tested with **1,000 concurrent requests against a single ticket with zero duplicate bookings**.

---

## What the project does

A typical booking flow is:

```text
Client
  |
  v
API Gateway
  |
  +-------------------+-------------------+
  |                   |                   |
  v                   v                   v
Auth Service      Order Service     Inventory Service
  |                   |                   |
  v                   v                   v
Auth DB           Order DB        Inventory DB
                      |
                 Stripe Checkout
                      |
                Stripe Webhook
                      |
             Transactional Outbox
                      |
                   BullMQ
                      |
                      v
             Notification Service

                    Redis
          +---------+---------+
          |         |         |
       Locks      Queues   Rate Limiting
```

Each service owns its own PostgreSQL database. Redis is shared for distributed locking, BullMQ, and API rate limiting. Stripe is the external payment authority.

---

## Main ticket lifecycle

```text
AVAILABLE
   |
   v
RESERVED (2-minute hold)
   |
   v
PENDING PAYMENT (10-minute application window)
   |
   +--------------------+
   |                    |
   v                    v
Payment succeeds    Payment expires/fails
   |                    |
   v                    v
PAID ORDER           FAILED ORDER
   |
   v
INVENTORY /sell      INVENTORY /release
   |                    |
   v                    v
SOLD                AVAILABLE
```

The **2-minute reservation hold** and the **10-minute payment window** are separate clocks:

- `Ticket.reservedUntil` controls the ticket reservation hold in inventory-service.
- `Order.paymentExpiresAt` controls the application-level payment deadline in order-service.

---

## Why the architecture exists

### Concurrency-safe reservations

Many users can compete for the same ticket simultaneously. ReserveX uses multiple layers of protection:

1. **Redis distributed locking** reduces contention around the reservation critical section.
2. **PostgreSQL row-level locking (`SELECT ... FOR UPDATE`)** provides database-level serialization.
3. **Optimistic version checks** provide an additional correctness guard.

PostgreSQL remains the final correctness authority. The result is that a single ticket cannot be successfully reserved by multiple concurrent requests.

### Payment is confirmed by Stripe webhooks

The `/pay` endpoint starts the Stripe Checkout flow; it does not assume that creating a Checkout Session means payment succeeded.

The Stripe webhook:

- verifies the Stripe signature,
- records event IDs so redelivered events are handled idempotently,
- applies atomic order-state transitions,
- and triggers downstream fulfillment through the outbox flow.

### Transactional Outbox

Order state changes and their downstream events are committed together through the **Transactional Outbox Pattern**.

This prevents a situation where the database says an order changed but the event needed to fulfill the ticket or send a notification was lost because the service crashed immediately afterward.

The outbox relay publishes work to BullMQ using stable job IDs. Downstream processing is therefore safe to retry.

### BullMQ and retries

BullMQ handles asynchronous work such as:

- ticket fulfillment,
- ticket release/expiry work,
- notifications,
- background payment/session-expiry work.

Jobs use retries and exponential backoff for transient failures.

### Reconciliation and recovery

The order service has a periodic reconciliation loop as a backup for the normal payment-expiry path.

It can:

- find overdue `PENDING` orders,
- re-check the corresponding Stripe Checkout Session,
- recover a payment if Stripe says it succeeded but the webhook was delayed or lost,
- expire an overdue open Stripe session,
- fail an order when its payment window has elapsed,
- and fail abandoned orders where the user never reached `/pay`.

This gives the system a recovery path instead of assuming every webhook or scheduled job will always run successfully.

---

## Gateway and rate limiting

All normal client traffic goes through the API Gateway on port `3000`.

The gateway:

- proxies requests to the individual services,
- applies Redis-backed rate limiting,
- and keeps the Stripe webhook route outside the public-client rate limiter so legitimate Stripe retries are not blocked.

Current limits in the gateway are:

- global client limiter: **60 requests/minute**,
- order API limiter: **5 requests/10 seconds**.

---

## Services

### API Gateway — `3000`

Routes traffic to the internal services and applies rate limiting.

### Auth Service — `4001`

Handles user registration/login and internal user lookup.

### Inventory Service — `4002`

Owns events and tickets, including reservation, payment-state transitions, selling, releasing, and reservation expiry.

### Order Service — `4003`

Owns orders and payment flow, including Stripe Checkout, Stripe webhooks, order transitions, outbox processing, and reconciliation.

### Notification Service — `4004`

Consumes notification jobs from BullMQ and sends email notifications through Resend.

---

## API overview

The public API is exposed through the gateway at `http://localhost:3000`.

### Auth

```text
POST /api/auth/register
POST /api/auth/login
```

Internal user lookup:

```text
GET /api/auth/users/:id
```

### Inventory

```text
POST /api/inventory/tickets/:id/reserve
GET  /api/inventory/tickets/:id
POST /api/inventory/tickets/:id/mark-pending
POST /api/inventory/tickets/:id/sell
POST /api/inventory/tickets/:id/release
```

`mark-pending`, `sell`, and `release` are internal service-to-service operations.

### Orders

Create an order:

```text
POST /api/orders
```

Start payment:

```text
POST /api/orders/:id/pay
```

Stripe webhook:

```text
POST /api/orders/webhooks/stripe
```

Health check:

```text
GET /api/orders/health
```

Successful payments redirect to:

```text
GET /payment-success?session_id=...
```

---

## Tech stack

### Backend

- Node.js
- Express.js

### Data

- PostgreSQL 16
- Prisma
- Redis 7

### Asynchronous processing

- BullMQ
- ioredis

### Payments

- Stripe Checkout
- Stripe Webhooks

### Infrastructure

- Docker
- Docker Compose

### Authentication / security

- JWT
- Internal service secret checks
- Stripe signature verification

---

## Project structure

```text
flash-sale-booking/
|
+-- services/
|   +-- api-gateway/
|   +-- auth-service/
|   +-- inventory-service/
|   +-- notification-service/
|   +-- order-service/
|
+-- docker-compose.yml
+-- load-test.js
+-- queue-test.js
+-- rate-limit-normal.js
+-- rate-limiting-test.js
+-- info.md
+-- README.md
```

Each service contains its own source code, Prisma schema/migrations where applicable, `.env.example`, `Dockerfile`, and package configuration.

---

# Running the project locally

## Prerequisites

Install:

- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- Node.js
- Git
- Stripe CLI (only required for local Stripe webhook testing)

---

## 1. Clone the repository

```bash
git clone https://github.com/Muneebkhnnn/ReserveX.git
cd ReserveX
```

---

## 2. Configure environment variables

Each service has a `.env.example` file.

Create a `.env` file from each example:

```text
services/api-gateway/.env
services/auth-service/.env
services/inventory-service/.env
services/notification-service/.env
services/order-service/.env
```

At minimum, configure the following values appropriately for your environment:

### API Gateway

```env
PORT=3000
REDIS_URL=redis://redis:6379
AUTH_SERVICE_URL=http://auth-service:4001
INVENTORY_SERVICE_URL=http://inventory-service:4002
ORDER_SERVICE_URL=http://order-service:4003
```

### Auth Service

```env
DATABASE_URL=postgresql://auth:auth@auth-db:5432/auth_db
PORT=4001
JWT_SECRET=replace-me
INTERNAL_SERVICE_SECRET=replace-me
```

### Inventory Service

```env
DATABASE_URL=postgresql://inventory:inventory@inventory-db:5432/inventory_db
REDIS_URL=redis://redis:6379
PORT=4002
INTERNAL_SERVICE_SECRET=replace-me
```

### Notification Service

```env
REDIS_URL=redis://redis:6379
PORT=4004
RESEND_API_KEY=re_replace_me
RESEND_FROM_EMAIL=onboarding@resend.dev
SIMULATE_NOTIFICATION_FAILURES=false
```

### Order Service

```env
DATABASE_URL=postgresql://order_user:order_pass@order-db:5432/order_db
REDIS_URL=redis://redis:6379
INVENTORY_SERVICE_URL=http://inventory-service:4002
AUTH_SERVICE_URL=http://auth-service:4001
PORT=4003
INTERNAL_SERVICE_SECRET=replace-me

STRIPE_SECRET_KEY=sk_test_replace_me
STRIPE_WEBHOOK_SECRET=whsec_replace_me
STRIPE_SUCCESS_URL=http://localhost:3000/payment-success?session_id={CHECKOUT_SESSION_ID}
STRIPE_CANCEL_URL=http://localhost:3000/payment-cancelled
```

Use your own secrets/credentials. Do not commit real secret values to Git.

---

## 3. Start the entire stack

From the project root:

```bash
docker compose up --build
```

Docker Compose starts:

- Redis
- Auth PostgreSQL
- Inventory PostgreSQL
- Order PostgreSQL
- Auth Service
- Inventory Service
- Order Service
- Notification Service
- API Gateway

The Prisma-backed services run `prisma migrate deploy` during container startup, so checked-in migrations are applied automatically.

---

## 4. Check service health

Inventory and order services expose health endpoints internally:

```text
http://localhost:4002/health
http://localhost:4003/health
```

The main application gateway is available at:

```text
http://localhost:3000
```

---

## 5. Local Stripe webhook testing

Install and authenticate the Stripe CLI, then run:

```bash
stripe listen --forward-to localhost:4003/webhooks/stripe
```

Stripe CLI will print a webhook signing secret such as:

```text
whsec_...
```

Put that value in the order-service `.env` as `STRIPE_WEBHOOK_SECRET` and restart the stack if needed.

---

# Testing and validation

The repository contains small scripts for validating the main reliability properties of the system.

## Concurrency test

`load-test.js` can send a large number of users against the same ticket to test the reservation critical section.

The goal is to demonstrate:

```text
Many concurrent requests
        |
        v
Same ticket
        |
        v
Only valid reservations succeed
        |
        v
No duplicate booking / overselling
```

A recent run used **1,000 concurrent requests against one ticket and produced one successful reservation with zero duplicate bookings**.

## Queue test

```bash
node queue-test.js
```

Used to exercise asynchronous queue behavior.

## Rate-limit tests

```bash
node rate-limiting-test.js
node rate-limit-normal.js
```

These scripts exercise the API Gateway's Redis-backed request limits.

---

# Important failure cases handled

ReserveX is intentionally built around failure scenarios rather than only the happy path.

### Reservation / concurrency

- Many requests attempting to reserve the same ticket
- Redis lock unavailable during a reservation attempt
- Concurrent sell/release retries
- Ticket expiry racing with `/pay`
- Reservation sweep racing with a state transition

### Payment

- Double-clicking `/pay`
- Payment deadline passing while Stripe still reports the session as open
- Duplicate Stripe webhook delivery
- Invalid Stripe webhook signature
- Unknown/already-resolved order events
- Payment and expiry/reconciliation racing each other
- Stripe payment succeeding while the normal webhook is delayed or lost
- Stripe Checkout creation failures
- Database failure after a Stripe session is created

### Background processing

- Inventory service temporarily unavailable
- BullMQ retries after transient failures
- Outbox relay restarting between queueing and marking an event published
- Notification provider failures
- Abandoned orders that never reach `/pay`

### Infrastructure

- Redis persistence for BullMQ data
- Database readiness through Docker health checks
- Automatic migration deployment during service startup

---

# Design decisions worth looking at

### Why Redis locking is not the only concurrency guarantee

Redis helps reduce contention, but correctness must not depend solely on a distributed lock. PostgreSQL row-level locking and the reservation transaction provide the final database-level guarantee.

### Why Stripe webhooks are authoritative for payment

Creating a Checkout Session is not the same thing as completing payment. The system therefore treats Stripe's signed webhook/payment state as the source of truth before transitioning an order to `PAID`.

### Why the Transactional Outbox is used

Without the outbox, a service could commit an order transition and then crash before publishing the event needed by inventory or notifications. The outbox keeps the database change and the event record in the same transaction.

### Why reconciliation exists

Queues, timers, and webhooks are not assumed to be perfect. Reconciliation provides an independent recovery mechanism that can inspect the durable order state and Stripe state and repair a missed transition.

---

# Known portfolio simplifications

This is a portfolio project, so some production concerns are intentionally simplified:

- JWT middleware is not currently wired into the gateway; some request flows still carry `userId` in the request body.
- Each event currently has one price for all tickets. `Event.price` is stored in inventory-service and `Order.amountCents` snapshots that price when payment starts.
- The outbox relay uses polling and stable BullMQ job IDs, providing at-least-once delivery with idempotent downstream handling.
- There is no inventory read replica or separate payment service.

---

# Author

**Muneeb Khan**

- GitHub: https://github.com/Muneebkhnnn
- LinkedIn: https://www.linkedin.com/in/muneeb-khan-1281b31bb/
- Portfolio: https://muneebkhan.me/
