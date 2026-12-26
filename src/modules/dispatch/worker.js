import { Worker } from 'bullmq';
import { env } from '../../config/env.js';
import { redisConnection } from '../../infrastructure/redis.js';
import { processDispatchJob } from './service.js';

export function createDispatchWorker(processJob = processDispatchJob) {
  const worker = new Worker(env.queueName, processJob, {
    connection: redisConnection,
    concurrency: 5,
  });

  worker.on('error', (error) => {
    console.error(`Dispatch worker connection error (${error.code ?? error.name})`);
  });

  return worker;
}
