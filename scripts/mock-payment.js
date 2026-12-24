import { randomUUID } from 'node:crypto';
import { pool } from '../src/db/pool.js';
import { env } from '../src/config/env.js';
import { createSuccessEvent, signRawWebhookBody } from '../src/modules/payments/mock-provider.js';
import { validateOrderId } from '../src/modules/orders/validation.js';

try {
  const orderId = validateOrderId(process.argv[2]);
  const result = await pool.query(
    `SELECT p.amount, p.status AS payment_status, o.status AS order_status
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     WHERE p.order_id = $1`,
    [orderId],
  );
  const payment = result.rows[0];

  if (!payment || payment.payment_status !== 'PENDING' || payment.order_status !== 'PLACED') {
    throw new Error('Order must have a pending payment and PLACED status');
  }

  const event = createSuccessEvent(
    orderId,
    payment.amount,
    `mock-${randomUUID()}`,
  );
  const rawBody = Buffer.from(JSON.stringify(event));
  const response = await fetch(`http://127.0.0.1:${env.port}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signRawWebhookBody(rawBody),
    },
    body: rawBody,
  });

  const responseBody = await response.text();
  console.log(`Mock payment webhook returned ${response.status}: ${responseBody}`);
  if (!response.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error('Mock payment failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
