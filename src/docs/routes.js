import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './openapi.js';

const router = Router();

router.get('/openapi.json', (_request, response) => {
  response.json(openApiSpec);
});

router.use('/', swaggerUi.serve, swaggerUi.setup(openApiSpec, {
  swaggerOptions: {
    url: '/docs/openapi.json',
    persistAuthorization: false,
  },
}));

export default router;
