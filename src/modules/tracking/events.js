import { pool } from '../../db/pool.js';
import { redisConnection } from '../../infrastructure/redis.js';
import { getRiderLocation } from '../riders/location-store.js';
import { calculateEta } from './eta.js';
import { orderTrackingChannel } from './hub.js';

async function publish(orderId, event, payload) {
  try {
    await redisConnection.publish(
      orderTrackingChannel(orderId),
      JSON.stringify({ event, payload }),
    );
  } catch (error) {
    console.error(`Could not publish ${event} for order ${orderId}:`, error.message);
  }
}

export async function publishOrderStatus(orderId, status, updatedAt) {
  await publish(orderId, 'order_status', {
    order_id: orderId,
    status,
    updated_at: updatedAt,
  });
}

export async function publishRiderLocation(riderId, latitude, longitude, updatedAt) {
  let result;
  try {
    result = await pool.query(
      `SELECT o.id AS order_id, o.status,
            r.latitude AS restaurant_latitude,
            r.longitude AS restaurant_longitude
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.assigned_rider_id = $1
       AND o.status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );
  } catch (error) {
    console.error(`Could not find active tracking orders for rider ${riderId}:`, error.message);
    return;
  }

  const riderLocation = { latitude, longitude };
  await Promise.all(result.rows.map(async (order) => {
    await publish(order.order_id, 'rider_location', {
      order_id: order.order_id,
      latitude,
      longitude,
      updated_at: updatedAt,
    });

    const eta = order.status === 'READY' ? calculateEta(
      order.order_id,
      riderLocation,
      order.restaurant_latitude === null || order.restaurant_longitude === null
        ? null
        : {
          latitude: Number(order.restaurant_latitude),
          longitude: Number(order.restaurant_longitude),
        },
    ) : null;
    if (eta) {
      await publish(order.order_id, 'eta_update', eta);
    }
  }));
}

export async function getOrderEta(orderId, assignedRiderId, restaurantLocation, status) {
  if (!assignedRiderId || status !== 'READY') {
    return null;
  }

  const [riderLocation, online] = await Promise.all([
    getRiderLocation(assignedRiderId),
    redisConnection.exists(`tomato-live:riders:online:${assignedRiderId}`),
  ]);
  if (online !== 1) {
    return null;
  }

  return calculateEta(orderId, riderLocation, restaurantLocation);
}
