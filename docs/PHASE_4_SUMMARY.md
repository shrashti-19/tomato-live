# Phase 4: Payment System

## What we built

This phase adds a mock payment record for each new order and a signed webhook endpoint for payment results. The endpoint accepts successful and failed mock payment events. A payment must be verified before an order can move from `PLACED` to `ACCEPTED`.

The payment provider is a local simulator, not a real card processor. No card numbers or real payment credentials are collected.

## Why these features are needed

- **Payment records** let the application know whether an order is waiting for payment, paid, or failed.
- **Signed webhooks** help verify that a payment result came from a party that knows the shared secret and was not changed in transit.
- **Event IDs and a unique database constraint** prevent the same provider event from being processed twice.
- **A transaction and row locks** keep payment and order data consistent when deliveries overlap.
- **A payment check in the order state machine** prevents a restaurant from accepting an unpaid order.

## Webhooks, signatures, and raw request bytes

A **webhook** is an HTTP request that one system sends to another when something happens. Here, the mock payment provider sends the backend a `payment.succeeded` or `payment.failed` event.

The provider sends an `X-Signature` header in this exact shape:

```text
t=<unix-seconds>,v1=<64-character-hex-signature>
```

The signature is HMAC-SHA256 of the timestamp, a dot, and the original request body:

```text
HMAC-SHA256(secret, "<t>.<raw body>")
```

**HMAC** combines a message with a shared secret to create a keyed signature. **SHA-256** is a hash function: it creates a fixed-size fingerprint of the input. If even one byte changes, the fingerprint should change. The secret stays in environment configuration and is never placed in source code.

The application captures the webhook body as raw bytes before the normal JSON parser runs. This matters because parsing and re-serializing JSON can change spaces, escaping, or key formatting. A signature made for one byte sequence must not be checked against a different sequence.

The backend compares signatures with Node's `crypto.timingSafeEqual`, after confirming both signatures have the same byte length. This avoids revealing comparison progress through small timing differences.

## Replay protection and idempotency

A **replay attack** is when someone resends a previously valid request. The timestamp must be within `WEBHOOK_REPLAY_WINDOW_SECONDS` (300 seconds by default, configurable from 1 to 86,400 seconds). Old or far-future timestamps are rejected.

Every event has an ID. The `webhook_events.event_id` column is unique. The handler claims the event and updates the payment in one database transaction. If an event ID was already processed, the endpoint responds with `409 DUPLICATE_WEBHOOK_EVENT`. The unique constraint is the final protection when two identical deliveries arrive simultaneously.

## Payment and order transaction flow

1. `POST /api/orders` creates the order, order items, first order-history event, and a `PENDING` mock payment in one transaction.
2. The mock provider or payment provider sends a signed webhook.
3. The server verifies the signature and timestamp before opening a database transaction.
4. The transaction locks the order and payment rows, verifies the order/payment amount, records the event ID, updates the payment status, and touches the order timestamp.
5. A successful payment leaves the order in `PLACED`. The restaurant must still call the status endpoint to accept it.
6. The status service locks the order and payment, and permits `ACCEPTED` only if payment status is `SUCCEEDED` and its amount matches the order total.

If validation fails, the transaction rolls back. A failed payment cannot authorize acceptance. Parallel duplicate deliveries are serialized by the row locks and protected by the unique event ID.

## Database changes

`003_create_payments.sql` creates:

- **payments** — one row per order, with amount, `PENDING`/`SUCCEEDED`/`FAILED` status, mock provider reference, and timestamps. The unique `order_id` constraint prevents multiple payment records for one order.
- **webhook_events** — processed provider event IDs, event type, optional related order, and processing time. A unique constraint prevents reprocessing the same event ID.

## API endpoint and example

### Receive a payment webhook

`POST /api/payments/webhook`

The endpoint uses the exact raw JSON body to verify `X-Signature`. Example body:

```json
{
  "id": "provider-event-123",
  "type": "payment.succeeded",
  "data": {
    "order_id": "<order-uuid>",
    "amount": 22.5
  }
}
```

Example signature header (values are placeholders, not a real signature):

```text
X-Signature: t=<current-unix-seconds>,v1=<hex-hmac-sha256>
```

Successful response:

```json
{
  "event_id": "provider-event-123",
  "order_id": "<order-uuid>",
  "payment_status": "SUCCEEDED"
}
```

The response does not mark the order `ACCEPTED`; the restaurant must make that separate authenticated state transition. Invalid signatures return `401`, malformed events and amount mismatches return `400`, and duplicate or out-of-sequence events return `409`. Errors use the project's shared `{ "error": { "code": "...", "message": "..." } }` response format.

### Simulate payment locally

With the application running and an order that is still `PLACED` with a `PENDING` payment:

```powershell
npm run mock:payment -- <order-id>
```

The script loads the payment amount from PostgreSQL, creates a success event, signs its raw JSON body, and sends it to the local webhook endpoint. Set `PAYMENT_WEBHOOK_SECRET` in `.env`; configure the required deployment value in the hosting provider's environment settings without committing it.

## Important files

- `src/db/migrations/003_create_payments.sql` — payment and webhook event tables.
- `src/modules/payments/mock-provider.js` — creates pending payments and signed mock success events.
- `src/modules/payments/signature.js` — parses and verifies timestamped HMAC signatures.
- `src/modules/payments/service.js` — validates events and processes them transactionally.
- `src/modules/payments/routes.js` — defines the payment webhook endpoint.
- `src/modules/orders/service.js` — creates a pending payment with the order and requires successful payment for acceptance.
- `src/app.js` — mounts the raw-body webhook parser before the JSON parser.
- `src/config/env.js` and `.env.example` — define the webhook secret and replay-window configuration.
- `scripts/mock-payment.js` — sends a signed mock payment event to the running local backend.
- `tests/payments.test.js` — integration coverage for signatures, replay protection, amounts, concurrency, and order acceptance.
- `tests/helpers/order-api.js` — shared fixtures and a helper that sends the exact signed JSON bytes in webhook tests.

## Interview questions to remember

**Why must the webhook use the raw request body?**  
The signature is calculated from exact bytes. Parsing and re-serializing JSON can alter those bytes and make a valid signature impossible to verify correctly.

**Why use `timingSafeEqual`?**  
It compares equal-length byte strings without revealing how many initial bytes matched through timing.

**How do you prevent a repeated webhook from double-processing?**  
The event ID is unique in PostgreSQL. The insert and payment update share a transaction; concurrent duplicates serialize and only one transaction can claim the event.

**Why check both the payment amount and order total?**  
This ensures the signed event agrees with the amount stored for the payment and the amount the customer owes.

**Why does payment success not immediately accept the order?**  
Payment and restaurant acceptance are separate business events. The order remains `PLACED` until the restaurant performs its authorized state transition.

**What stops an unpaid order from being accepted?**  
The order status service locks the payment row and requires `SUCCEEDED` plus a matching amount before changing the order status.

## Migrations and test results

Run migrations and the integration suite with:

```powershell
npm run db:migrate
npm test
```

Phase 4 verification in this implementation run:

- Database migration `003_create_payments` applied successfully.
- JavaScript syntax checks passed.
- Full integration suite: **25 passed, 0 failed, 0 skipped** (authentication, order management, and payment webhook tests).
