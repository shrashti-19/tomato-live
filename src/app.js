import express from 'express';
import healthRouter from './routes/health.js';
import authRouter from './modules/auth/routes.js';
import orderRouter from './modules/orders/routes.js';
import paymentWebhookRouter from './modules/payments/routes.js';
import restaurantRouter from './modules/restaurants/routes.js';
import riderRouter from './modules/riders/routes.js';
import supportRouter from './modules/support/routes.js';
import evalActorsRouter from './modules/eval/routes.js';
import docsRouter from './docs/routes.js';
import { errorHandler } from './shared/error-handler.js';

export const app = express();

app.use(
  '/api/payments/webhook',
  express.raw({ type: 'application/json', limit: '100kb' }),
  paymentWebhookRouter,
);
app.use(express.json());
app.use('/docs', docsRouter);
app.use('/health', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/restaurants', restaurantRouter);
app.use('/api/orders', orderRouter);
app.use('/api/riders', riderRouter);
app.use('/api/support', supportRouter);
app.use('/api/eval', evalActorsRouter);

app.use((_request, response) => {
  response.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found',
    },
  });
});

app.use(errorHandler);
