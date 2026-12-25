import { pool } from '../../db/pool.js';
import { env } from '../../config/env.js';
import { redisConnection } from '../../infrastructure/redis.js';
import { riderOnlineKey } from '../riders/location-store.js';
import { createDispatchTask, publishPendingDispatchTasks } from './outbox.js';

const earthRadiusMeters = 6372797.560856;
const maxCandidateOrdersPerPing = 100;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function searchBounds(latitude, longitude, radiusMeters) {
  const latitudeDelta = (radiusMeters / earthRadiusMeters) * (180 / Math.PI);
  const minLatitude = Math.max(-90, latitude - latitudeDelta);
  const maxLatitude = Math.min(90, latitude + latitudeDelta);
  const maxAbsoluteLatitude = Math.max(
    Math.abs(minLatitude),
    Math.abs(maxLatitude),
  );

  if (maxAbsoluteLatitude >= 90) {
    return {
      minLatitude,
      maxLatitude,
      minLongitude: -180,
      maxLongitude: 180,
      wrapsLongitude: false,
    };
  }

  const longitudeDelta = latitudeDelta / Math.cos(toRadians(maxAbsoluteLatitude));
  if (longitudeDelta >= 180) {
    return {
      minLatitude,
      maxLatitude,
      minLongitude: -180,
      maxLongitude: 180,
      wrapsLongitude: false,
    };
  }

  const minLongitude = longitude - longitudeDelta;
  const maxLongitude = longitude + longitudeDelta;
  return {
    minLatitude,
    maxLatitude,
    minLongitude: ((minLongitude + 180) % 360 + 360) % 360 - 180,
    maxLongitude: ((maxLongitude + 180) % 360 + 360) % 360 - 180,
    wrapsLongitude: minLongitude < -180 || maxLongitude > 180,
  };
}

function sqlDistanceMeters(latitudeExpression, longitudeExpression, latitudeParam, longitudeParam) {
  return `2 * ${earthRadiusMeters} * ASIN(SQRT(LEAST(1,
    POWER(SIN(RADIANS(${latitudeExpression} - ${latitudeParam}) / 2), 2)
    + COS(RADIANS(${latitudeParam}))
      * COS(RADIANS(${latitudeExpression}))
      * POWER(SIN(RADIANS(${longitudeExpression} - ${longitudeParam}) / 2), 2)
  )))`;
}

async function beginTransaction() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return client;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function rollbackTransaction(client, error) {
  try {
    await client.query('ROLLBACK');
  } catch (rollbackError) {
    console.error('Redispatch transaction rollback failed:', rollbackError.message);
  }
  throw error;
}

async function findCandidateOrders(riderId, latitude, longitude, radiusMeters) {
  const bounds = searchBounds(latitude, longitude, radiusMeters);
  let longitudeCondition = 'r.longitude BETWEEN $4 AND $5';
  if (bounds.minLongitude > bounds.maxLongitude || bounds.wrapsLongitude) {
    longitudeCondition = '(r.longitude >= $4 OR r.longitude <= $5)';
  }
  const distanceExpression = sqlDistanceMeters('r.latitude', 'r.longitude', '$6', '$7');

  const result = await pool.query(
    `SELECT o.id, r.latitude, r.longitude
     FROM restaurants r
     JOIN orders o ON o.restaurant_id = r.id
     WHERE r.latitude BETWEEN $2 AND $3
       AND ${longitudeCondition}
       AND o.status = 'READY'
       AND o.dispatch_status = 'NO_RIDERS'
       AND o.assigned_rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM rider_offers ro
         WHERE ro.order_id = o.id
           AND (ro.rider_id = $1 OR ro.status = 'PENDING')
       )
       AND ${distanceExpression} <= $8
     ORDER BY o.created_at, o.id
     LIMIT ${maxCandidateOrdersPerPing}`,
    [
      riderId,
      bounds.minLatitude,
      bounds.maxLatitude,
      bounds.minLongitude,
      bounds.maxLongitude,
      latitude,
      longitude,
      radiusMeters,
    ],
  );

  return result.rows.map(({ id }) => id);
}

async function redispatchCandidate(orderId, riderId, latitude, longitude, radiusMeters) {
  const client = await beginTransaction();
  try {
    const distanceExpression = sqlDistanceMeters('r.latitude', 'r.longitude', '$3', '$4');
    const orderResult = await client.query(
      `SELECT o.id, r.latitude, r.longitude
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
         AND o.status = 'READY'
         AND o.dispatch_status = 'NO_RIDERS'
         AND o.assigned_rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM rider_offers ro
           WHERE ro.order_id = o.id
             AND (ro.rider_id = $2 OR ro.status = 'PENDING')
         )
         AND ${distanceExpression} <= $5
       FOR UPDATE OF o`,
      [orderId, riderId, latitude, longitude, radiusMeters],
    );
    const order = orderResult.rows[0];
    if (!order) {
      await client.query('COMMIT');
      return false;
    }

    const riderResult = await client.query(
      `SELECT capacity, availability_status
       FROM riders
       WHERE user_id = $1
       FOR UPDATE`,
      [riderId],
    );
    const rider = riderResult.rows[0];
    const online = await redisConnection.exists(riderOnlineKey(riderId));
    if (!rider || rider.availability_status !== 'AVAILABLE' || online !== 1) {
      await client.query('COMMIT');
      return false;
    }

    const activeOrders = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE assigned_rider_id = $1
         AND status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );
    if (activeOrders.rows[0].count >= rider.capacity) {
      await client.query('COMMIT');
      return false;
    }

    await client.query(
      `UPDATE orders
       SET dispatch_status = 'SEARCHING'
       WHERE id = $1`,
      [orderId],
    );
    await createDispatchTask(client, orderId, 'DISPATCH_ORDER');
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await rollbackTransaction(client, error);
  } finally {
    client.release();
  }
}

export async function redispatchNearbyNoRiderOrder(
  riderId,
  latitude,
  longitude,
  eligibleRiders,
) {
  const eligibleRider = eligibleRiders.find(({ rider_id }) => rider_id === riderId);
  if (!eligibleRider) {
    return false;
  }

  const radiusMeters = env.riderSearchRadiusMeters;
  const candidateOrderIds = await findCandidateOrders(
    riderId,
    latitude,
    longitude,
    radiusMeters,
  );

  for (const orderId of candidateOrderIds) {
    const redispatched = await redispatchCandidate(
      orderId,
      riderId,
      latitude,
      longitude,
      radiusMeters,
    );
    if (redispatched) {
      await publishPendingDispatchTasks();
      return true;
    }
  }

  return false;
}
