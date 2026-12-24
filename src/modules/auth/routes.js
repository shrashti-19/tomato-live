import { Router } from 'express';
import { login, register } from './service.js';

const router = Router();

router.post('/register', async (request, response) => {
  const user = await register(request.body);
  response.status(201).json({ user });
});

router.post('/login', async (request, response) => {
  const result = await login(request.body);
  response.status(200).json(result);
});

export default router;
