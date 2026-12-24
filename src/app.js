import express from 'express';
import healthRouter from './routes/health.js';

export const app = express();

app.use(express.json());
app.use('/health', healthRouter);

app.use((_request, response) => {
  response.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Route not found',
    },
  });
});

app.use((error, _request, response, next) => {
  console.error('Unhandled request error:', error.message);

  if (response.headersSent) {
    next(error);
    return;
  }

  response.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal server error',
    },
  });
});
