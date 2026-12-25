# Phase 5: Rider Management and Location Tracking

## What we built

This phase adds rider profiles and the authenticated location endpoint:

```text
POST /api/riders/:id/location
```

A rider can update only their own location. An admin can update a rider's location. The application stores the latest coordinates in Redis GEO and refreshes a 60-second online heartbeat. PostgreSQL keeps the rider profile and its latest `last_seen_at` timestamp; it does not store a row for each ping.

Dispatch, rider offers, and live customer tracking are not part of this phase.

## Rider profiles, capacity, and availability

Migration `004_create_riders.sql` adds the `riders` table:

- `user_id` is the primary key and links the profile to its user.
- `capacity` is a positive integer representing how many orders the rider can carry.
- `availability_status` is `AVAILABLE`, `BUSY`, or `UNAVAILABLE`.
- `last_seen_at` records the most recent accepted location ping.
- `created_at` and `updated_at` record profile creation and changes.

Registering a rider creates an `AVAILABLE` profile with default capacity `2` in the same PostgreSQL transaction as the user account. Existing rider users are added when the migration runs. Future dispatch code can check capacity and availability; actual assigned-order counts are not implemented here.

Availability and online presence mean different things. A rider can be marked `AVAILABLE` in PostgreSQL but still be offline if the Redis heartbeat expired. Nearby search requires both an active heartbeat and an `AVAILABLE` profile with remaining capacity after counting active assigned orders.

## Latitude and longitude

Latitude describes north/south position; longitude describes east/west position. The location API accepts decimal numbers. Longitude must be between `-180` and `180`. Redis GEO uses the Mercator coordinate system and cannot index latitudes beyond about `±85.05112878`, so validation enforces that supported range.

Redis `GEOADD` takes coordinates in **longitude, latitude** order. The API request uses named fields (`latitude`, `longitude`) to avoid confusing that command order.

## Redis GEO: GEOADD and GEOSEARCH

**Redis GEO** stores coordinates in a sorted-set data structure and provides commands for finding members near a point.

- **GEOADD** adds or updates a member's coordinates. The rider's user ID is the member name. A later ping updates the same member, so there is only one current GEO location per rider.
- **GEOSEARCH** finds members within a radius of a center coordinate. The nearby-rider service asks Redis to return distances and sort candidates nearest-first.

The service then checks each candidate's online heartbeat in one Redis pipeline and checks its PostgreSQL profile for availability and remaining capacity. Phase 6 added the active assignment count used for this filter. It returns eligible rider IDs, capacity, remaining capacity, availability, and an approximate distance in meters.

The configured search radius comes from `RIDER_SEARCH_RADIUS_METERS` (default `5000`, allowed range `1`–`100000`). The service can also be called with a specific radius.

## Why Redis for frequent location pings?

Riders may send pings every few seconds. Redis is an in-memory data store with purpose-built geographic commands, so it can quickly replace the current coordinate and search nearby points. It avoids inserting an ever-growing history row for every ping.

PostgreSQL updates the existing rider profile's `last_seen_at` and `updated_at` fields. Redis stores the current coordinate in one shared GEO index and uses a separate per-rider heartbeat key. A ping refreshes that key with a 60-second expiration.

## Offline detection

The Redis heartbeat key expires after 60 seconds without a ping. Nearby search treats an expired or missing heartbeat as offline, even though its last coordinate may still be in the GEO index. When a search encounters a stale GEO member, it removes that member from the index. This keeps old coordinates from being returned as active riders without creating one Redis index per rider.

`last_seen_at` in PostgreSQL is useful for operational visibility, but the live online decision uses Redis TTL. A rider's profile availability is not overwritten when the heartbeat expires.

## Location API

### Update a rider location

`POST /api/riders/<rider-user-uuid>/location`

Headers:

```text
Authorization: Bearer <rider-jwt>
Content-Type: application/json
```

Request:

```json
{
  "latitude": 37.7749,
  "longitude": -122.4194
}
```

Successful response (`200 OK`):

```json
{
  "rider_id": "<rider-user-uuid>",
  "latitude": 37.7749,
  "longitude": -122.4194,
  "last_seen_at": "<timestamp>",
  "online": true
}
```

A rider token must match the ID in the URL. An admin token may update another rider. Missing/invalid authentication returns `401`, a rider attempting to update someone else returns `403`, and invalid coordinates return `400`. Errors use the shared `{ "error": { "code": "...", "message": "..." } }` response format.

### Nearby-rider service

Nearby search is currently a module service, not an HTTP endpoint. `findNearbyRiders(latitude, longitude, radiusMeters)` in `src/modules/riders/service.js` returns nearest eligible riders first. The default radius is read from configuration.

## Important files

- `src/db/migrations/004_create_riders.sql` — rider profiles, capacity/availability constraints, and backfill for existing rider users.
- `src/modules/auth/service.js` — creates a default rider profile atomically when registering a rider account.
- `src/modules/riders/routes.js` — defines the rider location endpoint and applies authentication/role checks.
- `src/modules/riders/validation.js` — validates rider IDs, coordinates, and search radius.
- `src/modules/riders/service.js` — checks ownership, updates `last_seen_at`, and filters nearby candidates by profile eligibility.
- `src/modules/riders/location-store.js` — writes GEO coordinates, refreshes the 60-second heartbeat, and searches/prunes Redis GEO candidates.
- `src/config/env.js` and `.env.example` — configure the nearby search radius and isolated test Redis URL.
- `tests/riders.test.js` — tests location authorization, validation, Redis GEO results, and heartbeat expiry.
- `tests/helpers/rider-api.js` — creates disposable rider and admin test profiles.
- `tests/setup.js` — directs integration tests to the test Redis database when configured.

## Interview questions and answers

**Why keep coordinates in Redis instead of adding a database row for each ping?**  
The latest coordinate is what nearby dispatch needs. Updating one GEO member avoids an unbounded location history table and makes radius searches efficient.

**What does GEOADD do?**  
It adds a member at a longitude/latitude position, or updates that member's existing position. This project's member is the rider's user ID.

**How does GEOSEARCH find candidates?**  
It takes a center point and radius, then returns GEO members within that radius. The service requests distances and sorts nearest-first.

**How do you know a rider is online?**  
Each ping refreshes a rider-specific Redis key that expires in 60 seconds. If the key is gone, the rider is offline even if an old GEO coordinate remains.

**Why is Redis GEO not the whole eligibility check?**  
GEO only answers where a rider is. PostgreSQL supplies durable capacity and availability, and Redis TTL supplies recent online presence. The service combines all three.

**Does changing a location update a history table?**  
No. Redis replaces the existing coordinate, and PostgreSQL updates the rider's existing `last_seen_at` and `updated_at` fields. There is no permanent row per ping.

## Migrations and tests

```powershell
npm run db:migrate
npm test
```

The rider integration tests need PostgreSQL at `TEST_DATABASE_URL` and Redis at `TEST_REDIS_URL`; the example config uses Redis database index 1 to separate test location data from the development index.

Phase 5 verification:

- Migration `004_create_riders` applied successfully.
- Full integration suite: **32 passed, 0 failed, 0 skipped** across authentication, orders, payments, and rider tracking.
- Rider coverage includes Redis GEO ordering/distance, profile availability filtering, and heartbeat expiration after a shortened test TTL.
