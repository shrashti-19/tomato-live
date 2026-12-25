import 'dotenv/config';
import { randomBytes } from 'node:crypto';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
  || 'postgres://test:test@127.0.0.1:1/tomato_live_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:1';
process.env.QUEUE_NAME = process.env.TEST_QUEUE_NAME || 'tomato-live-test-jobs';
process.env.DISPATCH_OFFER_TTL_SECONDS = process.env.TEST_DISPATCH_OFFER_TTL_SECONDS || '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.PAYMENT_WEBHOOK_SECRET = randomBytes(32).toString('hex');
delete process.env.EVAL_ACTORS_ENABLED;
process.env.AI_PROVIDER_URL = '';
process.env.AI_MODEL = '';
process.env.AI_API_KEY = '';
