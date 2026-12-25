import { pool } from '../../db/pool.js';
import { redisConnection } from '../../infrastructure/redis.js';
import { getOrder } from '../orders/service.js';
import { getRiderLocation, riderOnlineKey } from '../riders/location-store.js';
import { calculateEta } from '../tracking/eta.js';

export function createOrderSupportTools(orderId, actor) {
  let orderPromise;
  const authorizedOrder = () => {
    if (!orderPromise) {
      orderPromise = getOrder(orderId, actor);
    }
    return orderPromise;
  };

  return {
    async get_order_status() {
      const order = await authorizedOrder();
      return {
        status: order.status,
        created_at: order.created_at,
        updated_at: order.updated_at,
      };
    },

    async get_rider_assignment() {
      await authorizedOrder();
      const result = await pool.query(
        `SELECT assigned_rider_id, dispatch_status
         FROM orders
         WHERE id = $1`,
        [orderId],
      );
      const assignment = result.rows[0];
      return {
        assigned: assignment.assigned_rider_id !== null,
        dispatch_status: assignment.dispatch_status,
        rider_id: assignment.assigned_rider_id,
      };
    },

    async get_tracking_information() {
      const order = await authorizedOrder();
      const result = await pool.query(
        `SELECT o.assigned_rider_id, o.status,
                r.latitude AS restaurant_latitude,
                r.longitude AS restaurant_longitude
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId],
      );
      const tracking = result.rows[0];

      if (!tracking.assigned_rider_id) {
        return {
          rider_location: null,
          location_status: 'not_assigned',
          eta: null,
        };
      }

      const isOnline = await redisConnection.exists(
        riderOnlineKey(tracking.assigned_rider_id),
      );
      const riderLocation = isOnline === 1
        ? await getRiderLocation(tracking.assigned_rider_id)
        : null;
      const restaurantLocation = tracking.restaurant_latitude === null
        || tracking.restaurant_longitude === null
        ? null
        : {
          latitude: Number(tracking.restaurant_latitude),
          longitude: Number(tracking.restaurant_longitude),
        };
      const eta = tracking.status === 'READY' && riderLocation && isOnline === 1
        ? calculateEta(orderId, riderLocation, restaurantLocation)
        : null;

      return {
        rider_location: riderLocation
          ? {
            latitude: riderLocation.latitude,
            longitude: riderLocation.longitude,
          }
          : null,
        location_status: riderLocation ? 'available' : 'unavailable',
        eta,
      };
    },

    async get_order_events() {
      await authorizedOrder();
      const result = await pool.query(
        `SELECT from_status, to_status, created_at
         FROM order_events
         WHERE order_id = $1
         ORDER BY id DESC
         LIMIT 10`,
        [orderId],
      );
      return result.rows.reverse().map((event) => ({
        from_status: event.from_status,
        to_status: event.to_status,
        created_at: event.created_at,
      }));
    },
  };
}
