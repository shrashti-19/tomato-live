import { getOrder } from '../orders/service.js';
import { pool } from '../../db/pool.js';
import { AppError } from '../../shared/app-error.js';
import { getOrderEta } from './events.js';
import { trackingHub } from './subscriber.js';

const maxBufferedEvents = 100;

function writeEvent(response, eventName, payload) {
  if (response.writableEnded || response.destroyed) {
    return false;
  }
  const canContinue = response.write(
    `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`,
  );
  if (!canContinue) {
    response.end();
  }
  return canContinue;
}

async function readTrackingSnapshot(orderId) {
  const result = await pool.query(
    `SELECT o.id, o.status, o.total, o.assigned_rider_id,
            o.created_at, o.updated_at,
            r.latitude AS restaurant_latitude,
            r.longitude AS restaurant_longitude
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  const order = result.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  }

  return {
    order_id: order.id,
    status: order.status,
    total: Number(order.total),
    assigned_rider_id: order.assigned_rider_id,
    created_at: order.created_at,
    updated_at: order.updated_at,
    eta: await getOrderEta(
      order.id,
      order.assigned_rider_id,
      order.restaurant_latitude === null || order.restaurant_longitude === null
        ? null
        : {
          latitude: Number(order.restaurant_latitude),
          longitude: Number(order.restaurant_longitude),
        },
      order.status,
    ),
  };
}

function writeSnapshot(response, snapshot) {
  writeEvent(response, 'order_snapshot', {
    order_id: snapshot.order_id,
    status: snapshot.status,
    total: snapshot.total,
    assigned_rider_id: snapshot.assigned_rider_id,
    created_at: snapshot.created_at,
    updated_at: snapshot.updated_at,
  });
  if (snapshot.eta) {
    writeEvent(response, 'eta_update', snapshot.eta);
  }
}

export async function openOrderTracking(request, response, orderId) {
  const pendingEvents = [];
  let snapshotSent = false;
  let eventBufferOverflowed = false;
  let unsubscribe = () => {};
  let stopHeartbeat = () => {};
  let removeStreamCloser = () => {};
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    stopHeartbeat();
    unsubscribe();
    removeStreamCloser();
  };
  const onEvent = (eventName, payload) => {
    if (eventName === 'tracking_reconnected' && snapshotSent) {
      void readTrackingSnapshot(orderId)
        .then((snapshot) => writeSnapshot(response, snapshot))
        .catch((error) => {
          console.error(`Could not refresh tracking snapshot for order ${orderId}:`, error.message);
          writeEvent(response, 'tracking_error', {
            message: 'Could not refresh order state after reconnecting',
          });
        });
      return;
    }
    if (!snapshotSent) {
      if (eventBufferOverflowed) {
        return;
      }
      if (pendingEvents.length >= maxBufferedEvents) {
        pendingEvents.length = 0;
        eventBufferOverflowed = true;
        return;
      }
      pendingEvents.push([eventName, payload]);
      return;
    }
    writeEvent(response, eventName, payload);
  };

  request.on('aborted', cleanup);
  response.on('close', cleanup);
  response.on('error', cleanup);
  removeStreamCloser = trackingHub.registerStreamCloser(() => {
    response.end();
    cleanup();
  });

  try {
    await getOrder(orderId, request.user);
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }

    unsubscribe = await trackingHub.subscribe(orderId, onEvent);
    if (response.destroyed || response.writableEnded) {
      unsubscribe();
      cleanup();
      return;
    }

    const heartbeat = setInterval(() => {
      if (!response.writableEnded && !response.destroyed) {
        if (!response.write(': keep-alive\n\n')) {
          response.end();
        }
      }
    }, 15000);
    heartbeat.unref();
    stopHeartbeat = () => clearInterval(heartbeat);

    const snapshot = await readTrackingSnapshot(orderId);
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    response.status(200);
    response.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    writeSnapshot(response, snapshot);
    snapshotSent = true;
    for (const [eventName, payload] of pendingEvents) {
      writeEvent(response, eventName, payload);
    }
    if (eventBufferOverflowed) {
      writeEvent(response, 'tracking_error', {
        message: 'Updates arrived faster than the initial snapshot could load; reconnect to refresh',
      });
    }
    pendingEvents.length = 0;
  } catch (error) {
    cleanup();
    throw error;
  }
}
