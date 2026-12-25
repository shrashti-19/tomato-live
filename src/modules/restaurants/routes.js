import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize-roles.js';
import {
  createMenuItem,
  deactivateMenuItem,
  listMenuItems,
  updateMenuItem,
} from './service.js';

const router = Router();
const canManageMenu = [authenticate, authorizeRoles('restaurant', 'admin')];

router.post('/:id/menu', ...canManageMenu, async (request, response) => {
  const item = await createMenuItem(request.params.id, request.user, request.body);
  response.status(201).json(item);
});

router.get('/:id/menu', ...canManageMenu, async (request, response) => {
  const result = await listMenuItems(request.params.id, request.user);
  response.status(200).json(result);
});

router.patch('/:id/menu/:itemId', ...canManageMenu, async (request, response) => {
  const item = await updateMenuItem(
    request.params.id,
    request.params.itemId,
    request.user,
    request.body,
  );
  response.status(200).json(item);
});

router.delete('/:id/menu/:itemId', ...canManageMenu, async (request, response) => {
  const item = await deactivateMenuItem(
    request.params.id,
    request.params.itemId,
    request.user,
  );
  response.status(200).json(item);
});

export default router;
