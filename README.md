# Tomato Live

Real-time food order dispatch and rider tracking backend.

## Local setup

Requirements: Node.js 20.6 or newer, npm, and Docker Desktop with its Linux container engine running.

1. Install the Node.js dependencies:

   ```powershell
   npm install
   ```

2. Create a local environment file:

   ```powershell
   if (-not (Test-Path .env)) { Copy-Item .env.example .env }
   ```

   The example contains local development placeholders. If `.env` already exists, keep it and add any new variables from `.env.example` rather than overwriting it. Change `POSTGRES_PASSWORD` and its matching password in `DATABASE_URL` and `TEST_DATABASE_URL` together if you change it.

3. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d
   ```

4. Create a separate database for integration tests:

   ```powershell
   docker compose exec postgres createdb -U tomato tomato_live_test
   ```

   Set `TEST_DATABASE_URL` in `.env` to that database. Use Redis database 1 for test location and queue data by setting `TEST_REDIS_URL=redis://localhost:6379/1`; tests use a separate BullMQ queue name. Generate secrets for JWT signing and payment webhook verification, then put the results in `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET`:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Configure the required deployment webhook secret in the hosting provider's environment settings; do not commit it to the repository.

5. Apply database migrations:

   ```powershell
   npm run db:migrate
   ```

6. Start the backend in development mode:

   ```powershell
   npm run dev
   ```

   To run without the file watcher, use `npm start`.

7. Check the API and its dependencies:

   ```powershell
   curl.exe http://localhost:3000/health
   ```

   When both dependencies are reachable, the response is:

   ```json
   {"status":"ok","checks":{"database":"ok","redis":"ok"}}
   ```

Stop the local database and Redis containers with `docker compose down`. Their data is kept in a named Docker volume.

Run the authentication, order, payment, rider, dispatch, tracking, and support tests against the separate test database and Redis database:

```powershell
npm test
```

The test runner reads `TEST_DATABASE_URL` and `TEST_REDIS_URL`; it does not use `DATABASE_URL` or the development Redis database for test records. It applies pending migrations and removes its fixture users, orders, offers, and queue jobs when finished.

No production restaurant or menu records are seeded. Order creation requires a restaurant profile and active menu items to be provisioned in the database. Newly created orders receive a mock pending payment; a restaurant cannot accept an order until a valid payment-success webhook is processed.

To simulate a successful payment for a pending order while the backend is running, use:

```powershell
npm run mock:payment -- <order-id>
```

The mock provider signs the exact webhook request bytes and sends them to the local backend. `PAYMENT_WEBHOOK_SECRET` must match the value configured by the provider.

For dispatch, provision each restaurant's `latitude` and `longitude` in its `restaurants` row. Rider offers expire after 30 seconds by default; configure `DISPATCH_OFFER_TTL_SECONDS` to adjust that operational interval.

Customers can stream their own order updates with `GET /api/orders/<order-id>/track` and `Authorization: Bearer <customer-jwt>`. The stream sends `order_snapshot`, `order_status`, `rider_location`, and `eta_update` events. The ETA is a straight-line estimate of the assigned rider's travel to the restaurant, not a road-route or customer-delivery estimate. Configure its assumed speed with `AVERAGE_TRAVEL_SPEED_KMH`.

Ask about an order with `POST /api/support/ask`, using a customer JWT and a JSON body such as:

```json
{"order_id":"<order-uuid>","question":"Where is my order?"}
```

Customers can ask only about their own orders; admins use the existing admin authorization. Support retrieves status, assignment, recent status events, latest rider location, and an ETA from the backend before answering. It never treats missing information as a fact. Delay analysis distinguishes a confirmed dispatch condition from a possible contributor and an unknown cause; the system has no configured delivery SLA.

The AI provider is optional. To enable an OpenAI-compatible chat-completions endpoint, configure `AI_PROVIDER_URL`, `AI_MODEL`, and optionally `AI_API_KEY`; `AI_TIMEOUT_MS` controls the request timeout. The provider classifies question intent only. The support service builds the answer from its verified backend facts, so provider-generated status, assignment, ETA, or explanations are never returned. The question text and configured model are sent to the provider; order IDs and retrieved order/rider data stay in the application. If configured, `AI_API_KEY` is sent only as the provider's bearer credential. With no provider or when it is unavailable, a local intent fallback still returns a safe answer from verified data.

## Phase 1–8 contents

The project includes application startup, environment configuration, PostgreSQL and Redis connections, a BullMQ queue and dispatch worker, Docker Compose services, health checks, JWT authentication, role authorization, order management, mock payment webhook processing, rider profiles, Redis GEO location tracking through `POST /api/riders/:id/location`, asynchronous READY-order dispatch with persistent rider offers, SSE order tracking, and verified-data customer support.
