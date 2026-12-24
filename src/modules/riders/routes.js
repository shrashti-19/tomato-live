import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize-roles.js';
import { updateRiderLocation } from './service.js';

const router = Router();

router.post(
  '/:id/location',
  authenticate,
  authorizeRoles('rider', 'admin'),
  async (request, response) => {
    const result = await updateRiderLocation(request.params.id, request.user, request.body);
    response.status(200).json(result);
  },
);

export default router;
