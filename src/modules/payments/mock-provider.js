import { createHmac, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';

export async function createPendingPayment(client, orderId, amount) {
  const providerReference = `mock_${randomUUID()}`;
  const result = await client.query(
    `INSERT INTO payments (order_id, amount, status, provider_reference)
     VALUES ($1, $2, 'PENDING', $3)
     RETURNING id, order_id, amount, status, provider_reference`,
    [orderId, amount, providerReference],
  );

  return result.rows[0];
}

export function createSuccessEvent(orderId, amount, eventId = `mock_${randomUUID()}`) {
  return {
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  };
}

export function signRawWebhookBody(rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const timestampText = String(timestamp);
  const signature = createHmac('sha256', env.paymentWebhookSecret)
    .update(`${timestampText}.`)
    .update(rawBody)
    .digest('hex');

  return `t=${timestampText},v1=${signature}`;
}
