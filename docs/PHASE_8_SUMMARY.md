# Phase 8: AI-Powered Customer Support

## What we built

`POST /api/support/ask` answers questions about a particular order using current order data from Tomato Live. A customer must be signed in and can ask only about their own order. An admin can use the endpoint under the existing admin authorization rules.

Request:

```http
POST /api/support/ask
Authorization: Bearer <customer-jwt>
Content-Type: application/json
```

```json
{
  "order_id": "<order-uuid>",
  "question": "Where is my order?"
}
```

Example response (some values abbreviated):

```json
{
  "order_id": "<order-uuid>",
  "intent": "WHERE",
  "answer": "Your order is currently READY. A rider has been assigned. An ETA is currently unavailable.",
  "facts": {
    "status": "READY",
    "status_updated_at": "<timestamp>",
    "rider_assigned": true,
    "rider_location": null,
    "eta": null,
    "recent_events": []
  },
  "delay_classification": {
    "certainty": "possible",
    "reasons": [
      {
        "code": "RIDER_LOCATION_UNAVAILABLE",
        "certainty": "possible",
        "explanation": "No fresh rider location is available; this limits tracking but does not prove a delivery delay."
      }
    ]
  }
}
```

## How a support question is answered

1. JWT middleware verifies the caller. The route permits only `customer` and `admin`.
2. Request validation checks that `order_id` is a UUID and that the question is not empty or longer than 1,000 characters.
3. Four backend tools retrieve the order status, rider assignment, tracking/ETA facts, and recent status events. Each tool uses the existing `getOrder` service, so the customer's ownership is checked before any order-specific data is returned.
4. If configured, the AI provider classifies the question as `WHERE`, `WHY`, or `GENERAL`. The provider sees only the question, not the order ID or data read from PostgreSQL/Redis.
5. The backend constructs the response from tool results. It does not return generated model prose or accept status, assignment, location, ETA, or cause claims from the provider.
6. If the provider is not configured, times out, or returns an invalid response, a small local keyword classifier selects the response style. The verified facts are still used.

The model is an intent classifier, not the source of order facts. This design gives the provider less responsibility, but prevents it from inventing customer-specific data.

## Backend tools

- `get_order_status` — calls the existing order service and returns the current status and timestamps.
- `get_rider_assignment` — checks whether a rider is assigned and reads the dispatch state. The raw rider ID and internal dispatch state are not included in the customer-facing `facts`.
- `get_tracking_information` — reads the latest Redis GEO location and online marker, and reuses the existing straight-line ETA calculation. Location and ETA are `null` when the data needed to produce them is unavailable.
- `get_order_events` — reads up to ten most recent status changes. It does not include arbitrary event notes in the AI prompt or customer response.

The tools use parameterized SQL. They do not return customer email, password hash, rider email, or other account details.

## Delay classification

The database does not define a delivery-time promise or SLA, so the service does not independently declare an order late based on elapsed time.

- **Confirmed condition:** if dispatch recorded `NO_RIDERS`, the response says the latest dispatch search found no eligible rider. This is a confirmed system condition, not proof that it is the only cause of a delay.
- **Possible contributor:** a ready order without an assigned rider may be waiting for pickup. An assigned rider without a fresh location ping may affect tracking. These observations are explicitly not presented as proven delay causes.
- **Unknown:** when no evidence above applies, the response says that the recorded order data does not contain a confirmed delay reason.

## Authentication and privacy

Authentication and role checks reuse `authenticate` and `authorizeRoles`. Ownership is checked through the existing `getOrder(orderId, actor)` service. Unknown orders use the normal `ORDER_NOT_FOUND` response; a customer who does not own an existing order gets the existing `FORBIDDEN` response.

`AI_PROVIDER_URL` is an optional operator-configured OpenAI-compatible chat-completions endpoint. When configured, the user-entered question text and model name are sent to it for intent classification. The app does not send the order ID, retrieved order data, or rider coordinates. If set, `AI_API_KEY` is sent only as the provider's bearer credential; keep it in the deployment environment, never in source control. Avoid entering sensitive personal details in questions sent to a provider you do not control. Without provider configuration, no external AI request is made.

The provider response is parsed as a strict intent choice. Extra fields or free-form text are ignored; an invalid response falls back to local intent classification. The order facts and customer-facing answer are always generated by the application.

## Configuration

Optional environment variables:

```dotenv
AI_PROVIDER_URL=
AI_MODEL=
AI_API_KEY=
AI_TIMEOUT_MS=5000
```

Set `AI_PROVIDER_URL` to the provider's chat-completions endpoint and set `AI_MODEL` to its model identifier. The URL and model must be supplied together. `AI_API_KEY` is optional for local/self-hosted endpoints. The timeout must be between 100 and 30,000 milliseconds.

No database migration or new package is required.

## Important files

- `src/modules/support/routes.js` — authenticated endpoint and role restrictions.
- `src/modules/support/validation.js` — request validation.
- `src/modules/support/tools.js` — status, assignment, tracking, and event lookup tools.
- `src/modules/support/provider.js` — optional provider intent classification and deterministic fallback.
- `src/modules/support/service.js` — tool orchestration, conservative delay classification, and fact-based response construction.
- `src/app.js` — mounts `/api/support`.
- `src/config/env.js` and `.env.example` — optional provider settings and validation.
- `tests/support.test.js` — support endpoint, privacy, authorization, fallback, verified ETA, and hallucination safeguards.

## Concepts to remember

- **Authentication** answers “Who is making this request?” A valid JWT identifies the user.
- **Authorization** answers “May this user see this order?” The existing order service checks customer ownership.
- **Backend tool** is a small server-side function that retrieves an approved fact from the database or Redis. It is not a command that lets a model run arbitrary SQL.
- **Grounding** means answers are built from retrieved, current facts rather than model memory or guesses.
- **Fallback** is a safe path when the optional provider is down. It still uses the same verified order tools.
- **Confirmed condition vs. confirmed cause:** a dispatch search can confirm that no eligible rider was found. It cannot prove that this is the sole reason the order is late.

## Interview questions

**How do you prevent the model from making up an order status?**

The model never supplies the status in the response. The backend retrieves status through the order service and inserts that verified value into a fixed response template.

**How do you prevent one customer from reading another customer's data?**

Every tool calls the existing `getOrder` service with the authenticated actor. It returns `FORBIDDEN` unless the customer owns the order; admins use the existing admin rule.

**What happens if the AI provider is unavailable?**

The provider error is logged without returning provider internals to the customer. A local intent classifier selects a response style, and the answer still uses the order facts retrieved by backend tools.

**Can the service prove why an order is late?**

Only when the data records a concrete operational condition, such as a dispatch search that found no eligible rider. Other observations are labeled possible contributors, and otherwise the cause is unknown. The app does not have an SLA to decide lateness based on elapsed time.

**Does the AI provider receive customer order data?**

No. The configured provider receives the question text for intent classification. The order ID and retrieved order, rider, and tracking facts remain inside the application.

## Verification

Run the full test suite with `npm test`. Support integration tests require the configured isolated `TEST_DATABASE_URL`; tests that exercise Redis-backed tracking data also require `TEST_REDIS_URL`.

Phase 8 verification:

- No database migration was needed; this phase adds no tables or columns.
- Complete integration suite: **58 passed, 0 failed, 0 skipped** across Phases 1–8.
- Syntax checks passed for all 53 JavaScript files.
- `git diff --check` passed.
