import { Router } from 'express';
import { pool } from '../db/pool.js';
import { redisConnection } from '../infrastructure/redis.js';

const router = Router();

async function checkDependency(name, check) {
  try {
    await check();
    return 'ok';
  } catch (error) {
    console.error(`${name} health check failed (${error.code ?? error.name})`);
    return 'error';
  }
}

router.get('/', async (_request, response) => {
  const [database, redis] = await Promise.all([
    checkDependency('PostgreSQL', () => pool.query('SELECT 1')),
    checkDependency('Redis', async () => {
      if (redisConnection.status !== 'ready') {
        throw new Error(`Connection is ${redisConnection.status}`);
      }

      await redisConnection.ping();
    }),
  ]);

  const available = database === 'ok' && redis === 'ok';

  response.status(available ? 200 : 503).json({
    status: available ? 'ok' : 'error',
    checks: { database, redis },
  });
});

export default router;
