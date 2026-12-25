import { pool } from '../../db/pool.js';

const queueJobNames = {
  DISPATCH_ORDER: 'dispatch-order',
  EXPIRE_OFFER: 'expire-offer',
};

export async function createDispatchTask(
  client,
  orderId,
  taskType,
  sourceOfferId = null,
  availableAt = null,
) {
  const result = await client.query(
    `INSERT INTO dispatch_outbox (
       order_id, task_type, source_offer_id, available_at
     )
     VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW()))
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [orderId, taskType, sourceOfferId, availableAt],
  );

  return result.rows[0]?.id ?? null;
}

export async function publishPendingDispatchTasks(limit = 100) {
  const result = await pool.query(
    `SELECT id, task_type, available_at, schedule_version
     FROM dispatch_outbox
     WHERE published_at IS NULL
     ORDER BY created_at
     LIMIT $1`,
    [limit],
  );
  if (result.rowCount === 0) {
    return 0;
  }

  const { backgroundQueue } = await import('../../infrastructure/queue.js');
  let publishedCount = 0;
  for (const task of result.rows) {
    const jobId = `dispatch-${task.id}-${task.schedule_version}`;
    await backgroundQueue.add(
      queueJobNames[task.task_type],
      { taskId: task.id },
      {
        jobId,
        delay: Math.max(0, new Date(task.available_at).getTime() - Date.now()),
        attempts: 5,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: true,
        removeOnFail: 1000,
      },
    );

    const updated = await pool.query(
      `UPDATE dispatch_outbox
       SET published_at = NOW()
       WHERE id = $1
         AND schedule_version = $2
         AND published_at IS NULL`,
      [task.id, task.schedule_version],
    );
    publishedCount += updated.rowCount;
  }

  return publishedCount;
}

export function startDispatchOutboxRelay(intervalMilliseconds = 1000) {
  let publishing = false;

  const relay = async () => {
    if (publishing) {
      return;
    }

    publishing = true;
    try {
      await publishPendingDispatchTasks();
    } catch (error) {
      console.error('Dispatch outbox publication failed:', error.message);
    } finally {
      publishing = false;
    }
  };

  void relay();
  const timer = setInterval(relay, intervalMilliseconds);
  timer.unref();
  return () => clearInterval(timer);
}
