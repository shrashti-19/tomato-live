import { pool } from '../../db/pool.js';
import { env } from '../../config/env.js';
import { redisConnection } from '../../infrastructure/redis.js';
import { AppError } from '../../shared/app-error.js';
import {
  findNearbyRiders,
} from '../riders/service.js';
import { riderOnlineKey } from '../riders/location-store.js';
import {
  createDispatchTask,
  publishPendingDispatchTasks,
} from './outbox.js';
import {
  dispatchErrorCode,
  logDispatchDiagnostic,
} from '../../shared/dispatch-diagnostics.js';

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
    console.error('Dispatch transaction rollback failed:', rollbackError.message);
  }
  throw error;
}

async function readTask(taskId) {
  const result = await pool.query(
    `SELECT id, order_id, task_type, source_offer_id
     FROM dispatch_outbox
     WHERE id = $1`,
    [taskId],
  );
  return result.rows[0] ?? null;
}

async function deleteTask(client, taskId) {
  await client.query('DELETE FROM dispatch_outbox WHERE id = $1', [taskId]);
}

async function processDispatchOrder(taskId) {
  let task;
  try {
    task = await readTask(taskId);
  } catch (error) {
    logDispatchDiagnostic(
      'dispatch.worker.job_failed',
      {
        task_id: taskId,
        job_name: 'dispatch-order',
        error_code: dispatchErrorCode(error),
      },
      { level: 'error' },
    );
    throw error;
  }
  if (!task) {
    logDispatchDiagnostic('dispatch.worker.order_skipped', {
      task_id: taskId,
      reason: 'outbox_task_not_found',
    });
    return;
  }

  try {
    await processDispatchOrderTask(taskId, task);
  } catch (error) {
    logDispatchDiagnostic(
      'dispatch.worker.job_failed',
      {
        task_id: taskId,
        order_id: task.order_id,
        job_name: 'dispatch-order',
        error_code: dispatchErrorCode(error),
      },
      { level: 'error' },
    );
    throw error;
  }
}

async function processDispatchOrderTask(taskId, task) {
  if (task.task_type !== 'DISPATCH_ORDER') {
    throw new Error(`Dispatch task ${taskId} has an unexpected type`);
  }

  const orderResult = await pool.query(
    `SELECT o.id, o.status, o.assigned_rider_id,
            r.latitude, r.longitude
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [task.order_id],
  );
  const orderSnapshot = orderResult.rows[0];
  if (!orderSnapshot) {
    logDispatchDiagnostic('dispatch.worker.order_skipped', {
      task_id: taskId,
      order_id: task.order_id,
      reason: 'order_not_found',
    });
    return;
  }
  if (
    orderSnapshot.status === 'READY'
    && !orderSnapshot.assigned_rider_id
    && (orderSnapshot.latitude === null || orderSnapshot.longitude === null)
  ) {
    throw new Error(`Restaurant location is required to dispatch order ${task.order_id}`);
  }

  const nearbyRiders = orderSnapshot.status === 'READY' && !orderSnapshot.assigned_rider_id
    ? await findNearbyRiders(
      Number(orderSnapshot.latitude),
      Number(orderSnapshot.longitude),
      env.riderSearchRadiusMeters,
    )
    : [];

  const client = await beginTransaction();
  try {
    const lockedOrderResult = await client.query(
      `SELECT id, status, assigned_rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [task.order_id],
    );
    const lockedTaskResult = await client.query(
      'SELECT id FROM dispatch_outbox WHERE id = $1 FOR UPDATE',
      [taskId],
    );
    const lockedOrder = lockedOrderResult.rows[0];
    if (!lockedTaskResult.rows[0] || !lockedOrder) {
      await client.query('COMMIT');
      logDispatchDiagnostic('dispatch.worker.order_skipped', {
        task_id: taskId,
        order_id: task.order_id,
        reason: !lockedTaskResult.rows[0]
          ? 'outbox_task_not_found_after_lock'
          : 'order_not_found_after_lock',
      });
      return;
    }

    if (lockedOrder.status !== 'READY' || lockedOrder.assigned_rider_id) {
      await deleteTask(client, taskId);
      await client.query('COMMIT');
      logDispatchDiagnostic('dispatch.worker.order_skipped', {
        task_id: taskId,
        order_id: task.order_id,
        reason: lockedOrder.status !== 'READY'
          ? 'order_not_ready'
          : 'order_already_assigned',
      });
      return;
    }

    const pendingOffer = await client.query(
      `SELECT id
       FROM rider_offers
       WHERE order_id = $1 AND status = 'PENDING'`,
      [task.order_id],
    );
    if (pendingOffer.rowCount > 0) {
      await client.query(
        "UPDATE orders SET dispatch_status = 'OFFERED' WHERE id = $1",
        [task.order_id],
      );
      await deleteTask(client, taskId);
      await client.query('COMMIT');
      logDispatchDiagnostic('dispatch.worker.order_skipped', {
        task_id: taskId,
        order_id: task.order_id,
        reason: 'pending_offer_exists',
      });
      return;
    }

    const triedRiders = await client.query(
      'SELECT rider_id FROM rider_offers WHERE order_id = $1',
      [task.order_id],
    );
    const triedIds = new Set(triedRiders.rows.map(({ rider_id }) => rider_id));
    const nextRider = nearbyRiders.find(({ rider_id }) => !triedIds.has(rider_id));

    if (!nextRider) {
      await client.query(
        "UPDATE orders SET dispatch_status = 'NO_RIDERS' WHERE id = $1",
        [task.order_id],
      );
      await deleteTask(client, taskId);
      await client.query('COMMIT');
      logDispatchDiagnostic('dispatch.worker.order_outcome', {
        task_id: taskId,
        order_id: task.order_id,
        outcome: 'no_riders',
        reason: 'no_eligible_untried_rider',
      });
      return;
    }

    const offerResult = await client.query(
      `INSERT INTO rider_offers (order_id, rider_id, expires_at)
       VALUES ($1, $2, NOW() + ($3::int * INTERVAL '1 second'))
       RETURNING id, expires_at`,
      [task.order_id, nextRider.rider_id, env.dispatchOfferTtlSeconds],
    );
    const offer = offerResult.rows[0];
    await client.query(
      "UPDATE orders SET dispatch_status = 'OFFERED' WHERE id = $1",
      [task.order_id],
    );
    await createDispatchTask(
      client,
      task.order_id,
      'EXPIRE_OFFER',
      offer.id,
      offer.expires_at,
    );
    await deleteTask(client, taskId);
    await client.query('COMMIT');
    logDispatchDiagnostic('dispatch.worker.order_outcome', {
      task_id: taskId,
      order_id: task.order_id,
      rider_id: nextRider.rider_id,
      offer_id: offer.id,
      outcome: 'offer_created',
    });
  } catch (error) {
    await rollbackTransaction(client, error);
  } finally {
    client.release();
  }

  await publishPendingDispatchTasks();
}

async function processOfferExpiry(taskId) {
  let task;
  try {
    task = await readTask(taskId);
  } catch (error) {
    logDispatchDiagnostic(
      'dispatch.worker.job_failed',
      {
        task_id: taskId,
        job_name: 'expire-offer',
        error_code: dispatchErrorCode(error),
      },
      { level: 'error' },
    );
    throw error;
  }
  if (!task) {
    logDispatchDiagnostic('dispatch.worker.order_skipped', {
      task_id: taskId,
      reason: 'outbox_task_not_found',
    });
    return;
  }

  try {
    await processOfferExpiryTask(taskId, task);
  } catch (error) {
    logDispatchDiagnostic(
      'dispatch.worker.job_failed',
      {
        task_id: taskId,
        order_id: task.order_id,
        job_name: 'expire-offer',
        error_code: dispatchErrorCode(error),
      },
      { level: 'error' },
    );
    throw error;
  }
}

async function processOfferExpiryTask(taskId, task) {
  if (task.task_type !== 'EXPIRE_OFFER' || !task.source_offer_id) {
    throw new Error(`Expiry task ${taskId} has an unexpected type`);
  }

  const client = await beginTransaction();
  try {
    const orderResult = await client.query(
      `SELECT id, status, assigned_rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [task.order_id],
    );
    const offerResult = await client.query(
      `SELECT id, status, expires_at, expires_at > NOW() AS is_unexpired
       FROM rider_offers
       WHERE id = $1 AND order_id = $2
       FOR UPDATE`,
      [task.source_offer_id, task.order_id],
    );
    const lockedTask = await client.query(
      'SELECT id FROM dispatch_outbox WHERE id = $1 FOR UPDATE',
      [taskId],
    );
    const order = orderResult.rows[0];
    const offer = offerResult.rows[0];

    if (!lockedTask.rows[0]) {
      await client.query('COMMIT');
      return;
    }
    if (!order || !offer || offer.status !== 'PENDING') {
      await deleteTask(client, taskId);
      await client.query('COMMIT');
      return;
    }

    if (offer.is_unexpired) {
      await client.query(
        `UPDATE dispatch_outbox
         SET available_at = $2,
             schedule_version = schedule_version + 1,
             published_at = NULL
         WHERE id = $1`,
        [taskId, offer.expires_at],
      );
      await client.query('COMMIT');
    } else {
      await client.query(
        `UPDATE rider_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1`,
        [offer.id],
      );

      if (order.status === 'READY' && !order.assigned_rider_id) {
        await client.query(
          "UPDATE orders SET dispatch_status = 'SEARCHING' WHERE id = $1",
          [order.id],
        );
        await createDispatchTask(
          client,
          order.id,
          'DISPATCH_ORDER',
          offer.id,
        );
      }
      await deleteTask(client, taskId);
      await client.query('COMMIT');
    }
  } catch (error) {
    await rollbackTransaction(client, error);
  } finally {
    client.release();
  }

  await publishPendingDispatchTasks();
}

export async function processDispatchJob(job) {
  if (!job || typeof job.data?.taskId !== 'string') {
    const error = new Error('Dispatch job is missing its task ID');
    logDispatchDiagnostic(
      'dispatch.worker.job_failed',
      { job_name: 'invalid', error_code: 'INVALID_TASK_ID' },
      { level: 'error' },
    );
    throw error;
  }

  if (job.name === 'dispatch-order') {
    await processDispatchOrder(job.data.taskId);
    return;
  }
  if (job.name === 'expire-offer') {
    await processOfferExpiry(job.data.taskId);
    return;
  }

  const error = new Error(`Unsupported dispatch job type: ${job.name}`);
  logDispatchDiagnostic(
    'dispatch.worker.job_failed',
    {
      task_id: job.data.taskId,
      job_name: 'unsupported',
      error_code: 'UNSUPPORTED_JOB_TYPE',
    },
    { level: 'error' },
  );
  throw error;
}

export async function acceptRiderOffer(riderId, offerId, actor) {
  return respondToOffer(riderId, offerId, actor, 'ACCEPTED');
}

export async function rejectRiderOffer(riderId, offerId, actor) {
  return respondToOffer(riderId, offerId, actor, 'REJECTED');
}

async function respondToOffer(riderId, offerId, actor, responseStatus) {
  if (actor.role !== 'rider' || actor.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Riders may respond only to their own offers');
  }

  const initialOffer = await pool.query(
    'SELECT order_id FROM rider_offers WHERE id = $1 AND rider_id = $2',
    [offerId, riderId],
  );
  const orderId = initialOffer.rows[0]?.order_id;
  if (!orderId) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Rider offer was not found');
  }

  const client = await beginTransaction();
  let failure = null;
  let accepted = false;
  try {
    const orderResult = await client.query(
      `SELECT id, status, assigned_rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );
    const offerResult = await client.query(
      `SELECT id, status, expires_at, expires_at <= NOW() AS is_expired
       FROM rider_offers
       WHERE id = $1 AND order_id = $2 AND rider_id = $3
       FOR UPDATE`,
      [offerId, orderId, riderId],
    );
    const order = orderResult.rows[0];
    const offer = offerResult.rows[0];

    if (!order || !offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Rider offer was not found');
    }
    if (offer.status !== 'PENDING') {
      const code = offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING';
      throw new AppError(409, code, 'This offer is no longer pending');
    }

    if (offer.is_expired) {
      await client.query(
        `UPDATE rider_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1`,
        [offerId],
      );
      if (order.status === 'READY' && !order.assigned_rider_id) {
        await client.query(
          "UPDATE orders SET dispatch_status = 'SEARCHING' WHERE id = $1",
          [orderId],
        );
        await createDispatchTask(client, orderId, 'DISPATCH_ORDER', offerId);
      }
      failure = new AppError(409, 'OFFER_EXPIRED', 'This rider offer has expired');
    } else if (order.status !== 'READY' || order.assigned_rider_id) {
      await client.query(
        `UPDATE rider_offers
         SET status = 'REJECTED', responded_at = NOW()
         WHERE id = $1`,
        [offerId],
      );
      failure = new AppError(409, 'ORDER_NOT_ASSIGNABLE', 'This order is no longer available for assignment');
    } else if (responseStatus === 'REJECTED') {
      await client.query(
        `UPDATE rider_offers
         SET status = 'REJECTED', responded_at = NOW()
         WHERE id = $1`,
        [offerId],
      );
      await client.query(
        "UPDATE orders SET dispatch_status = 'SEARCHING' WHERE id = $1",
        [orderId],
      );
      await createDispatchTask(client, orderId, 'DISPATCH_ORDER', offerId);
    } else {
      const riderResult = await client.query(
        `SELECT capacity, availability_status
         FROM riders
         WHERE user_id = $1
         FOR UPDATE`,
        [riderId],
      );
      const rider = riderResult.rows[0];
      const online = await redisConnection.exists(riderOnlineKey(riderId));
      const activeOrders = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM orders
         WHERE assigned_rider_id = $1
           AND status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );

      if (!rider || rider.availability_status !== 'AVAILABLE' || online !== 1) {
        await client.query(
          `UPDATE rider_offers
           SET status = 'REJECTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId],
        );
        await client.query(
          "UPDATE orders SET dispatch_status = 'SEARCHING' WHERE id = $1",
          [orderId],
        );
        await createDispatchTask(client, orderId, 'DISPATCH_ORDER', offerId);
        failure = new AppError(409, 'RIDER_UNAVAILABLE', 'Rider is no longer available online');
      } else if (activeOrders.rows[0].count >= rider.capacity) {
        await client.query(
          `UPDATE rider_offers
           SET status = 'REJECTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId],
        );
        await client.query(
          "UPDATE orders SET dispatch_status = 'SEARCHING' WHERE id = $1",
          [orderId],
        );
        await createDispatchTask(client, orderId, 'DISPATCH_ORDER', offerId);
        failure = new AppError(409, 'RIDER_CAPACITY_REACHED', 'Rider has no remaining order capacity');
      } else {
        await client.query(
          `UPDATE rider_offers
           SET status = 'ACCEPTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId],
        );
        await client.query(
          `UPDATE orders
           SET assigned_rider_id = $2,
               assigned_at = NOW(),
               dispatch_status = 'ASSIGNED',
               updated_at = NOW()
           WHERE id = $1`,
          [orderId, riderId],
        );
        accepted = true;
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await rollbackTransaction(client, error);
  } finally {
    client.release();
  }

  if (failure || responseStatus === 'REJECTED') {
    await publishPendingDispatchTasks();
  }
  if (failure) {
    throw failure;
  }

  if (accepted) {
    logDispatchDiagnostic('dispatch.assignment.completed', {
      order_id: orderId,
      rider_id: riderId,
      offer_id: offerId,
    });
  }

  return { offer_id: offerId, order_id: orderId, status: accepted ? 'ACCEPTED' : 'REJECTED' };
}

export async function listRiderOffers(riderId, actor) {
  if (actor.role !== 'rider' || actor.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Riders may view only their own offers');
  }

  const result = await pool.query(
    `SELECT id AS offer_id, order_id
     FROM rider_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at`,
    [riderId],
  );

  return {
    offers: result.rows.map(({ offer_id, order_id }) => ({ offer_id, order_id })),
  };
}
