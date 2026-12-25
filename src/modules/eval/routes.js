import { Router } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/app-error.js';
import { createEvaluationActors } from './service.js';
import { validateEvalActors } from './validation.js';

export function createEvalActorsRouter({ enabled = env.evalActorsEnabled } = {}) {
  const router = Router();

  router.post('/actors', async (request, response) => {
    if (!enabled) {
      throw new AppError(404, 'NOT_FOUND', 'Route not found');
    }

    const input = validateEvalActors(request.body);
    const actors = await createEvaluationActors(input);
    response.status(201).json(actors);
  });

  return router;
}

export default createEvalActorsRouter();
