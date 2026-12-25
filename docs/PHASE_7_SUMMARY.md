# Phase 7: Real-Time Customer Tracking and ETA

## What real-time tracking means

The customer can keep one HTTP connection open and receive order updates as they happen. The endpoint is:

```text
GET /api/orders/:id/track
```

It sends an initial snapshot and then events for order status, an assigned rider's location, and an approximate ETA when enough data exists. The customer may track only their own order. Admins are also permitted to subscribe.

## What SSE is

**Server-Sent Events (SSE)** is a browser-friendly way for a server to send a stream of text events over a single HTTP response. The client makes a normal HTTP GET, the server responds with `Content-Type: text/event-stream`, and it keeps the response open. Each message has an event name and JSON data:

```text
event: rider_location
data: {"order_id":"<order-uuid>","latitude":12.97,"longitude":77.59}

```

The blank line ends one event. The server also sends an occasional comment heartbeat so idle network connections are less likely to be closed by intermediaries.

### SSE versus polling versus WebSockets

- **Polling** repeatedly asks “has anything changed?” It is simple, but creates repeated requests and can show updates only after the next poll.
- **SSE** keeps one HTTP connection open and sends events from server to client. It is a good fit here because the customer mostly receives updates; each status change, rider ping, or acceptance still arrives through a normal HTTP API.
- **WebSockets** provide persistent two-way communication. They are useful for interactive client/server messaging, but require more protocol and lifecycle handling than this one-way tracking stream needs.

The endpoint uses bearer-token authentication. Browser `EventSource` does not allow setting an `Authorization` header; a browser client that must use this exact auth scheme can use `fetch()` streaming, or a future secure cookie-based approach. Do not put a bearer token in a URL query string.

## How the connection and authorization work

The existing JWT middleware authenticates the request. The route accepts `customer` or `admin` roles. It then calls the existing `getOrder` service, which checks that a customer owns the order (or that the user is an admin). It does not duplicate the order-access rule.

After authorization, the server subscribes to the order's tracking event channel, then reads the current database snapshot. Subscribing before reading reduces the chance of a status change falling between the snapshot and listener setup. Events that arrive while the snapshot is being loaded are briefly buffered and written after the snapshot.

The response includes:

```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

On client disconnect, the server clears the heartbeat and removes that connection's event listener. During shutdown it ends all open tracking streams before closing the HTTP server and Redis subscriber.

## Redis Pub/Sub and event flow

**Redis Pub/Sub** lets one process publish a message on a named channel while any subscribed process receives it. It is lightweight and works across multiple running app instances that share the same Redis.

Channels use this pattern:

```text
tomato-live:tracking:orders:<order-id>
```

Responsibilities are separated:

1. The order service validates and commits a state transition using its existing state machine. After commit, it publishes `order_status`.
2. The rider location service stores the latest ping using the existing Redis GEO mechanism, finds that rider's active assigned orders, and publishes a location event for each relevant order.
3. The tracking hub uses one dedicated Redis subscriber connection and routes each received channel message only to local SSE listeners for that order.
4. Each authorized SSE response serializes the event name and payload to its customer.

Every app instance subscribes to the order-channel pattern. Redis delivers a published event to each instance; each instance sends it only to customers that have already passed order authorization and subscribed locally.

Pub/Sub is not a durable event log. If an instance or client is disconnected during a publish, that event may be missed. On subscriber reconnection, the stream sends a refreshed `order_snapshot` and available ETA. A client reconnecting at the HTTP level also gets a fresh initial snapshot. The snapshot provides current state, but does not reconstruct every missed intermediate event.

## Event types and payloads

### `order_snapshot`

Sent immediately after a successful subscription:

```json
{
  "order_id": "<order-uuid>",
  "status": "READY",
  "total": 22.5,
  "assigned_rider_id": "<rider-user-uuid-or-null>",
  "created_at": "<timestamp>",
  "updated_at": "<timestamp>"
}
```

### `order_status`

Sent after a committed order transition. It follows the existing lifecycle: `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`.

```json
{
  "order_id": "<order-uuid>",
  "status": "PICKED_UP",
  "updated_at": "<timestamp>"
}
```

### `rider_location`

Sent only to orders that are currently assigned to the pinging rider and in an active `READY` or `PICKED_UP` state:

```json
{
  "order_id": "<order-uuid>",
  "latitude": 12.97,
  "longitude": 77.59,
  "updated_at": "<timestamp>"
}
```

A rider with multiple active assigned orders produces one event per order, each on that order's channel. A different rider's ping is never sent to an unrelated customer's order.

### `eta_update`

Sent when the rider is assigned, online, and both the current rider position and restaurant coordinates are available:

```json
{
  "order_id": "<order-uuid>",
  "estimated_minutes": 8,
  "distance_meters": 2450,
  "average_speed_kmh": 20,
  "destination": "restaurant",
  "method": "straight_line_distance",
  "is_estimate": true
}
```

## ETA calculation and limitations

The current ETA uses the Haversine formula to estimate straight-line distance from the rider's latest coordinate to the restaurant. It divides that distance by `AVERAGE_TRAVEL_SPEED_KMH` (20 km/h by default; allowed values are 1–100) and rounds the time up to a whole minute.

This is intentionally simple and explainable. It is **not** a road-route estimate: it does not account for streets, traffic, or road closures. The existing schema has no customer delivery coordinates, so the estimate is specifically time for the rider to reach the restaurant. After `PICKED_UP`, the service does not invent a customer-delivery ETA; the destination coordinates are unavailable. If the rider is offline or either coordinate is missing or invalid, no ETA event is sent.

## Connection cleanup and failure handling

- Each SSE response has a bounded set of per-order listeners and a heartbeat timer.
- Disconnect, response error, and server shutdown remove the listener and timer.
- Redis subscriber errors are logged and surfaced to open clients as `tracking_error`.
- ioredis reconnects the subscriber and restores its pattern subscription. The hub emits `tracking_reconnected`; each open stream refreshes its snapshot.
- Status/location publication errors are logged. The database write is already committed and is not falsely rolled back because Pub/Sub is transient; reconnecting clients obtain a current snapshot.

## Important files and flow

- `src/modules/orders/routes.js` — mounts the protected tracking endpoint.
- `src/modules/tracking/stream.js` — performs ownership authorization, sends the initial snapshot and SSE events, and cleans up streams.
- `src/modules/tracking/hub.js` — maps Redis Pub/Sub messages to listeners for a specific order and handles subscriber errors/recovery.
- `src/modules/tracking/subscriber.js` — creates the shared, dedicated subscriber hub.
- `src/modules/tracking/events.js` — publishes committed order status and relevant rider-location/ETA events.
- `src/modules/tracking/eta.js` — calculates the straight-line estimate or reports that the information is insufficient.
- `src/modules/riders/location-store.js` — reads the latest rider coordinate from the existing Redis GEO index.
- `src/modules/riders/service.js` — stores a location ping and asks the tracking publisher to notify only active assigned orders.
- `src/modules/orders/service.js` — keeps the existing state machine and publishes status only after its transaction commits.
- `src/config/env.js` and `.env.example` — configure the assumed average travel speed.
- `src/server.js` — closes open tracking streams and the subscriber during shutdown.
- `tests/tracking.test.js` — covers authorization, initial snapshot, the full status lifecycle, assigned location updates, multiple orders, ETA, disconnect cleanup, and Redis subscriber recovery.

There is no Phase 7 database migration and no location-history table. The live stream reuses the assignment fields added in Phase 6 and the latest coordinate already stored in Redis GEO.

## Interview questions and answers

**Why use SSE instead of polling?**  
The server can push status and location events immediately over one HTTP response, avoiding repeated “anything changed?” requests. The interaction is mostly server-to-customer, so WebSocket two-way messaging is not needed.

**How is the customer authorized?**  
JWT middleware identifies the user. The existing order service verifies the customer owns the requested order before the stream is opened. An admin role is also allowed.

**How does a rider ping reach a customer?**  
The location service queries active orders assigned to that rider. For each order, it publishes on that order's Redis channel; the tracking hub forwards it only to SSE listeners of that order.

**How does this work with multiple app instances?**  
Every instance has a dedicated Redis Pub/Sub subscriber using the same channel pattern. Redis sends published messages to each instance, and each instance serves only its own authorized local streams.

**What happens if Redis Pub/Sub disconnects?**  
The error is logged and active streams receive a tracking error. ioredis reconnects and resubscribes; when the subscriber is ready again, each open stream sends a fresh snapshot. Pub/Sub does not replay messages missed while disconnected.

**What does the ETA mean?**  
It is straight-line rider-to-restaurant travel time using a configurable assumed speed. There is no routing provider or customer destination in this phase, so it is not a road-route or delivery ETA.

**Why are updates published after the database transaction?**  
The tracking event represents committed state. Publishing before commit could tell a customer about a change that later rolls back.

## Verification

Run the complete suite with:

```powershell
npm test
```

Tracking integration tests need the isolated PostgreSQL and Redis test configuration. They use bounded event waits and abort the HTTP stream after each test.

Phase 7 verification:

- Existing migrations reran successfully; Phase 7 required no schema migration.
- Complete integration suite: **51 passed, 0 failed, 0 skipped** across Phases 1–7.
- Syntax checks passed for all 47 JavaScript files.
- The SSE integration tests exercised the live HTTP stream and Redis Pub/Sub event delivery.
