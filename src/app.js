import express from 'express';
import healthRouter from './routes/health.js';
import authRouter from './modules/auth/routes.js';
import orderRouter from './modules/orders/routes.js';
import { errorHandler } from './shared/error-handler.js';

export const app = express();

app.use(express.json());
app.use('/health', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/orders', orderRouter);

app.use((_request, response) => {
  response.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found',
    },
  });
});

app.use(errorHandler);
