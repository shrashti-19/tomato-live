import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize-roles.js';
import {
  acceptRiderOffer,
  listRiderOffers,
  rejectRiderOffer,
} from '../dispatch/service.js';
import { updateRiderLocation } from './service.js';
import { validateOfferId, validateRiderId } from './validation.js';

const router = Router();

router.get(
  '/:id/offers',
  authenticate,
  authorizeRoles('rider'),
  async (request, response) => {
    const riderId = validateRiderId(request.params.id);
    const result = await listRiderOffers(riderId, request.user);
    response.status(200).json(result);
  },
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorizeRoles('rider'),
  async (request, response) => {
    const riderId = validateRiderId(request.params.id);
    const offerId = validateOfferId(request.params.offerId);
    const result = await acceptRiderOffer(riderId, offerId, request.user);
    response.status(200).json(result);
  },
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorizeRoles('rider'),
  async (request, response) => {
    const riderId = validateRiderId(request.params.id);
    const offerId = validateOfferId(request.params.offerId);
    const result = await rejectRiderOffer(riderId, offerId, request.user);
    response.status(200).json(result);
  },
);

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
