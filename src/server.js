import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { backgroundQueue } from './infrastructure/queue.js';
import { redisConnection } from './infrastructure/redis.js';

const server = app.listen(env.port, () => {
  console.log(`Tomato Live API listening on port ${env.port}`);
});

server.on('error', (error) => {
  console.error('HTTP server failed:', error.message);
  process.exitCode = 1;
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);

  server.close(async (error) => {
    if (error) {
      console.error('HTTP server shutdown failed:', error.message);
      process.exitCode = 1;
      return;
    }

    try {
      await backgroundQueue.close();
      await redisConnection.quit();
      await pool.end();
    } catch (shutdownError) {
      console.error('Dependency shutdown failed:', shutdownError.message);
      process.exitCode = 1;
    }
  });
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
