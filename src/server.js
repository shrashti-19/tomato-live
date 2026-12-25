import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { backgroundQueue } from './infrastructure/queue.js';
import { redisConnection } from './infrastructure/redis.js';
import { startDispatchOutboxRelay } from './modules/dispatch/outbox.js';
import { createDispatchWorker } from './modules/dispatch/worker.js';
import { trackingHub } from './modules/tracking/subscriber.js';

const dispatchWorker = createDispatchWorker();
const stopDispatchOutboxRelay = startDispatchOutboxRelay();

const server = app.listen(env.port, () => {
  console.log(`Tomato Live API listening on port ${env.port}`);
});

server.on('error', (error) => {
  console.error('HTTP server failed:', error.message);
  process.exitCode = 1;
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);

  trackingHub.closeAllStreams();
  server.close(async (error) => {
    if (error) {
      console.error('HTTP server shutdown failed:', error.message);
      process.exitCode = 1;
      return;
    }

    try {
      stopDispatchOutboxRelay();
      await trackingHub.close();
      await dispatchWorker.close();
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
