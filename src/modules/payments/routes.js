import { Router } from 'express';
import { processPaymentWebhook } from './service.js';

const router = Router();

router.post('/', async (request, response) => {
  const result = await processPaymentWebhook(
    request.get('X-Signature'),
    request.body,
  );
  response.status(200).json(result);
});

export default router;
