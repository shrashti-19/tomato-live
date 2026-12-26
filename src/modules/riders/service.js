import { pool } from '../../db/pool.js';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/app-error.js';
import {
  findNearbyLocations,
  storeRiderLocation,
} from './location-store.js';
import { publishRiderLocation } from '../tracking/events.js';
import { redispatchNearbyNoRiderOrder } from '../dispatch/redispatch.js';
import {
  dispatchErrorCode,
  logDispatchDiagnostic,
} from '../../shared/dispatch-diagnostics.js';
import {
  validateLocation,
  validateNearbySearch,
  validateRiderId,
} from './validation.js';

export async function updateRiderLocation(riderIdValue, actor, body) {
  const riderId = validateRiderId(riderIdValue);
  const { latitude, longitude } = validateLocation(body);

  if (actor.role === 'rider' && actor.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Riders may update only their own location');
  }

  const result = await pool.query(
    `UPDATE riders r
     SET last_seen_at = NOW(), updated_at = NOW()
     FROM users u
     WHERE r.user_id = $1 AND u.id = r.user_id AND u.role = 'rider'
     RETURNING r.last_seen_at`,
    [riderId],
  );
  const rider = result.rows[0];
  if (!rider) {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile was not found');
  }

  let eligibleRiders;
  let redispatchTriggered;
  let diagnosticStage = 'location_store';
  try {
    await storeRiderLocation(riderId, longitude, latitude);
    diagnosticStage = 'nearby_rider_discovery';
    eligibleRiders = await findNearbyRiders(latitude, longitude);
    const currentRiderEligible = eligibleRiders.some(
      ({ rider_id }) => rider_id === riderId,
    );
    logDispatchDiagnostic(
      'dispatch.redispatch.rider_discovery',
      {
        rider_id: riderId,
        eligible_rider_count: eligibleRiders.length,
        current_rider_eligible: currentRiderEligible,
      },
      { throttleKey: riderId },
    );

    diagnosticStage = 'redispatch';
    redispatchTriggered = await redispatchNearbyNoRiderOrder(
      riderId,
      latitude,
      longitude,
      eligibleRiders,
    );
    diagnosticStage = 'tracking_publish';
    await publishRiderLocation(
      riderId,
      latitude,
      longitude,
      rider.last_seen_at,
    );
  } catch (error) {
    logDispatchDiagnostic(
      'dispatch.redispatch.location_update_failed',
      {
        rider_id: riderId,
        stage: diagnosticStage,
        error_code: dispatchErrorCode(error),
      },
      { level: 'error' },
    );
    throw error;
  }

  logDispatchDiagnostic(
    'dispatch.redispatch.location_update_completed',
    {
      rider_id: riderId,
      redispatch_triggered: redispatchTriggered,
    },
    { throttleKey: riderId },
  );

  return {
    rider_id: riderId,
    latitude,
    longitude,
    last_seen_at: rider.last_seen_at,
    online: true,
  };
}

export async function findNearbyRiders(
  latitude,
  longitude,
  radiusMeters = env.riderSearchRadiusMeters,
) {
  const search = validateNearbySearch(latitude, longitude, radiusMeters);
  const locations = await findNearbyLocations(
    search.longitude,
    search.latitude,
    search.radiusMeters,
  );
  if (locations.length === 0) {
    return [];
  }

  const riderIds = locations.map(({ riderId }) => riderId);
  const result = await pool.query(
    `SELECT r.user_id,
            r.capacity,
            r.availability_status,
            COUNT(o.id) FILTER (
              WHERE o.status IN ('READY', 'PICKED_UP')
            )::int AS active_order_count
     FROM riders r
     LEFT JOIN orders o ON o.assigned_rider_id = r.user_id
     WHERE r.user_id = ANY($1::uuid[])
       AND r.availability_status = 'AVAILABLE'
     GROUP BY r.user_id
     HAVING COUNT(o.id) FILTER (
       WHERE o.status IN ('READY', 'PICKED_UP')
     ) < r.capacity`,
    [riderIds],
  );
  const eligibleRiders = new Map(
    result.rows.map((rider) => [rider.user_id, rider]),
  );

  return locations
    .filter(({ riderId }) => eligibleRiders.has(riderId))
    .map(({ riderId, distanceMeters }) => {
      const rider = eligibleRiders.get(riderId);
      return {
        rider_id: rider.user_id,
        capacity: rider.capacity,
        remaining_capacity: rider.capacity - rider.active_order_count,
        availability_status: rider.availability_status,
        distance_meters: Math.round(distanceMeters * 10) / 10,
      };
    });
}
