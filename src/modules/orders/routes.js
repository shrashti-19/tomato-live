import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize-roles.js';
import { createOrder, getOrder, updateOrderStatus } from './service.js';
import {
  validateIdempotencyKey,
  validateOrderId,
} from './validation.js';

const router = Router();

router.post(
  '/',
  authenticate,
  authorizeRoles('customer'),
  async (request, response) => {
    const key = validateIdempotencyKey(request.get('Idempotency-Key'));
    const order = await createOrder(request.user, key, request.body);
    response.status(201).json(order);
  },
);

router.get(
  '/:id',
  authenticate,
  authorizeRoles('customer', 'restaurant', 'admin'),
  async (request, response) => {
    const orderId = validateOrderId(request.params.id);
    const order = await getOrder(orderId, request.user);
    response.status(200).json(order);
  },
);

router.post(
  '/:id/status',
  authenticate,
  authorizeRoles('customer', 'restaurant', 'admin'),
  async (request, response) => {
    const orderId = validateOrderId(request.params.id);
    const order = await updateOrderStatus(orderId, request.user, request.body);
    response.status(200).json(order);
  },
);

export default router;
