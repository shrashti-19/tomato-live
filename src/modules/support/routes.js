import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorizeRoles } from '../../middleware/authorize-roles.js';
import { answerSupportQuestion } from './service.js';
import { validateSupportQuestion } from './validation.js';

const router = Router();

router.post(
  '/ask',
  authenticate,
  authorizeRoles('customer', 'admin'),
  async (request, response) => {
    const question = validateSupportQuestion(request.body);
    const result = await answerSupportQuestion(request.user, question);
    response.status(200).json(result);
  },
);

export default router;
