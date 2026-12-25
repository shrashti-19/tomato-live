const errorResponse = {
  description: 'Request failed',
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/ErrorResponse' },
    },
  },
};

const bearerSecurity = [{ bearerAuth: [] }];

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: [
      'Order dispatch, rider location, tracking, payments, and support API.',
      '',
      'JWT roles are customer, restaurant, rider, and admin. Authentication identifies a caller; each operation also applies role and, where relevant, resource ownership checks.',
      '',
      'The evaluation actor endpoint returns 404 unless `EVAL_ACTORS_ENABLED=true` is set in the server environment. It creates bounded evaluation fixtures and should only be enabled for a controlled evaluation deployment.',
    ].join('\n'),
  },
  servers: [{ url: '/', description: 'Current Tomato Live server' }],
  tags: [
    { name: 'Authentication' },
    { name: 'Restaurants' },
    { name: 'Orders' },
    { name: 'Riders' },
    { name: 'Payments' },
    { name: 'Support' },
    { name: 'Evaluation' },
    { name: 'Health' },
  ],
  paths: {
    '/api/auth/register': {
      post: {
        tags: ['Authentication'],
        summary: 'Register a customer, restaurant, or rider account',
        description: 'Public registration does not allow admin role creation. Rider registration creates a default rider profile. Restaurant registration creates its restaurant profile in the same transaction. The new profile has no location until provisioned.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RegistrationRequest' },
            },
          },
        },
        responses: {
          201: {
            description: 'Account created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RegistrationResponse' },
              },
            },
          },
          400: errorResponse,
          409: errorResponse,
          500: errorResponse,
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Authentication'],
        summary: 'Log in and obtain a JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/LoginRequest' },
            },
          },
        },
        responses: {
          200: {
            description: 'Signed JWT and public user fields',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LoginResponse' },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
        },
      },
    },
    '/api/restaurants/{id}/menu': {
      post: {
        tags: ['Restaurants'],
        summary: 'Create a menu item',
        description: 'The owning restaurant or an admin. `is_active` is optional and defaults to true. Prices must be positive and have at most two decimal places.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/RestaurantId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateMenuItemRequest' },
              example: { name: 'Tomato Pasta', price: 8.75, is_active: true },
            },
          },
        },
        responses: {
          201: {
            description: 'Created menu item',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/MenuItem' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
      get: {
        tags: ['Restaurants'],
        summary: 'List restaurant menu items',
        description: 'The owning restaurant or an admin. Includes active and inactive items; inactive items are not orderable.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/RestaurantId' }],
        responses: {
          200: {
            description: 'Menu items ordered by creation time',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/MenuItemsResponse' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/restaurants/{id}/menu/{itemId}': {
      patch: {
        tags: ['Restaurants'],
        summary: 'Update a menu item',
        description: 'The owning restaurant or an admin. Supply at least one of `name`, `price`, or `is_active`. Existing order item name and price snapshots do not change.',
        security: bearerSecurity,
        parameters: [
          { $ref: '#/components/parameters/RestaurantId' },
          { $ref: '#/components/parameters/MenuItemId' },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateMenuItemRequest' },
              example: { price: 9.25, is_active: true },
            },
          },
        },
        responses: {
          200: {
            description: 'Updated menu item',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/MenuItem' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
      delete: {
        tags: ['Restaurants'],
        summary: 'Deactivate a menu item',
        description: 'The owning restaurant or an admin. This is a soft delete that sets `is_active` to false; it never removes the row referenced by order history.',
        security: bearerSecurity,
        parameters: [
          { $ref: '#/components/parameters/RestaurantId' },
          { $ref: '#/components/parameters/MenuItemId' },
        ],
        responses: {
          200: {
            description: 'Deactivated menu item',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/MenuItem' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order',
        description: 'Customer only. The customer must own the request identity. Menu item IDs must belong to the requested active restaurant. Prices are read from the database; an optional total is checked. Creation is idempotent for a customer and key.',
        security: bearerSecurity,
        parameters: [{
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description: 'Client-generated key, 1–128 characters. Reusing it with different order contents returns 409.',
          schema: { type: 'string', minLength: 1, maxLength: 128 },
        }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateOrderRequest' },
            },
          },
        },
        responses: {
          201: {
            description: 'Order created (or existing idempotent order returned)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderSummary' },
                example: { id: '550e8400-e29b-41d4-a716-446655440000', status: 'PLACED', total: 22.5 },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order and its item snapshots',
        description: 'Customer owner, the order restaurant, or admin. A customer cannot read another customer’s order.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        responses: {
          200: {
            description: 'Order details',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Order' },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Advance or cancel an order',
        description: 'The service enforces PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. A restaurant can accept/mark ready only its own order; admin may advance legal transitions. The owning customer can cancel only PLACED orders. The owning restaurant or admin may cancel PLACED, ACCEPTED, or READY orders. Cancellation requires a reason. ACCEPTED requires a successful matching payment.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/UpdateOrderStatusRequest' },
              examples: {
                advance: { value: { status: 'ACCEPTED' } },
                cancel: { value: { status: 'CANCELLED', reason: 'Customer changed their mind' } },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Updated order summary',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/OrderSummary' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Subscribe to live order tracking using SSE',
        description: [
          'Customer owner or admin. The response remains open as `text/event-stream; charset=utf-8` and starts with an `order_snapshot` event. Supported events: `order_snapshot`, `order_status`, `rider_location`, `eta_update`, and `tracking_error`.',
          '',
          'Each event is framed as `event: <name>\\ndata: <JSON>\\n\\n`. An ETA is a straight-line estimate to the restaurant, not a road-route or final-delivery ETA. Reconnecting clients receive a fresh snapshot; Redis Pub/Sub does not replay missed events.',
          '',
          'Swagger UI’s normal request runner may wait for this long-lived response. Use an SSE-capable client (such as curl or a fetch stream) with the JWT Bearer header for interactive streaming.',
        ].join('\n'),
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        responses: {
          200: {
            description: 'Open Server-Sent Events stream. The event names and payload schemas are documented below.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                examples: {
                  snapshot: {
                    summary: 'Initial snapshot frame',
                    value: 'event: order_snapshot\\ndata: {"order_id":"550e8400-e29b-41d4-a716-446655440000","status":"READY","total":22.5,"assigned_rider_id":null,"created_at":"2026-01-01T12:00:00Z","updated_at":"2026-01-01T12:00:00Z"}\\n\\n',
                  },
                  location: {
                    summary: 'Rider location frame',
                    value: 'event: rider_location\\ndata: {"order_id":"550e8400-e29b-41d4-a716-446655440000","latitude":12.97,"longitude":77.59,"updated_at":"2026-01-01T12:01:00Z"}\\n\\n',
                  },
                },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
        'x-sse-events': {
          order_snapshot: { $ref: '#/components/schemas/TrackingSnapshot' },
          order_status: { $ref: '#/components/schemas/OrderStatusEvent' },
          rider_location: { $ref: '#/components/schemas/RiderLocationEvent' },
          eta_update: { $ref: '#/components/schemas/EtaEstimate' },
          tracking_error: { $ref: '#/components/schemas/TrackingErrorEvent' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update a rider’s current location',
        description: 'Rider may update only their own location; admin may update a rider location. Coordinates are stored as the current Redis GEO position with a 60-second online TTL. The response refreshes last_seen_at.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/RiderId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/RiderLocationRequest' },
            },
          },
        },
        responses: {
          200: {
            description: 'Location accepted',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RiderLocationResponse' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List current offers for a rider',
        description: 'Rider JWT must match the path rider ID. Only pending, non-expired offers are returned. The response contains exactly `offers` with `offer_id` and `order_id` fields.',
        security: bearerSecurity,
        parameters: [{ $ref: '#/components/parameters/RiderId' }],
        responses: {
          200: {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RiderOffersResponse' },
                example: { offers: [{ offer_id: '550e8400-e29b-41d4-a716-446655440001', order_id: '550e8400-e29b-41d4-a716-446655440000' }] },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept a rider offer',
        description: 'Rider JWT must match the path rider ID. The offer must still be pending and unexpired, the order must be READY and unassigned, and the rider must be online and below capacity.',
        security: bearerSecurity,
        parameters: [
          { $ref: '#/components/parameters/RiderId' },
          { $ref: '#/components/parameters/OfferId' },
        ],
        responses: {
          200: {
            description: 'Offer accepted and order assigned',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OfferAcceptanceResponse' },
                example: { offer_id: '550e8400-e29b-41d4-a716-446655440001', order_id: '550e8400-e29b-41d4-a716-446655440000', status: 'ACCEPTED' },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a rider offer',
        description: 'Rider JWT must match the path rider ID. The pending offer is rejected and dispatch queues the next eligible rider.',
        security: bearerSecurity,
        parameters: [
          { $ref: '#/components/parameters/RiderId' },
          { $ref: '#/components/parameters/OfferId' },
        ],
        responses: {
          200: {
            description: 'Offer rejected',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OfferRejectionResponse' },
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive a signed payment event',
        description: [
          'No JWT is required; authenticity is checked with `X-Signature`. The server verifies the HMAC over the exact raw HTTP body bytes using `HMAC-SHA256(secret, "<t>.<raw body>")`, where `t` is the Unix timestamp in seconds. The timestamp must be within `WEBHOOK_REPLAY_WINDOW_SECONDS`; event IDs are processed once.',
          '',
          'Swagger UI serializes the JSON request body and does not calculate the signature. For testing, calculate the signature over the exact bytes that will be sent; any formatting change invalidates it. Never place the webhook secret in this documentation or a client-side app.',
        ].join('\n'),
        parameters: [{
          name: 'X-Signature',
          in: 'header',
          required: true,
          description: 'Timestamped raw-body signature: `t=<unix seconds>,v1=<64 lowercase/uppercase hex chars>`.',
          schema: { type: 'string', pattern: '^t=[0-9]+,v1=[0-9a-fA-F]{64}$' },
        }],
        requestBody: {
          required: true,
          description: 'The endpoint captures raw JSON bytes before JSON parsing for signature verification.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/PaymentWebhookRequest' },
              example: {
                id: 'provider-event-123',
                type: 'payment.succeeded',
                data: { order_id: '550e8400-e29b-41d4-a716-446655440000', amount: 100 },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Payment event processed',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/PaymentWebhookResponse' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask about an order',
        description: 'Customer may ask only about an order they own; admin is also allowed. Facts are retrieved from backend order/tracking tools. Provider output is used only for intent classification; missing location/ETA or delay reason remains unavailable/unknown.',
        security: bearerSecurity,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/SupportQuestionRequest' },
              examples: {
                where: { value: { order_id: '550e8400-e29b-41d4-a716-446655440000', question: 'Where is my order?' } },
                whyLate: { value: { order_id: '550e8400-e29b-41d4-a716-446655440000', question: 'Why is my order late?' } },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Fact-grounded answer and retrieved order facts',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/SupportAnswer' } },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create bounded evaluation actors and restaurant menu fixtures',
        description: 'Enabled only when the server environment has `EVAL_ACTORS_ENABLED=true`; otherwise this route returns 404. Hard bounds: 0–100 riders, 0–50 restaurants, 0–350 customers, 1–500 actors total, rider capacity 1–10. Coordinates use the Redis GEO latitude range and longitude range. Each restaurant includes one active `menu_items` entry with an ID accepted by `POST /api/orders`.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/EvalActorsRequest' },
              example: { riders: 2, restaurants: 1, customers: 1, near: { lat: 37.7749, lng: -122.4194 }, rider_capacity: 2 },
            },
          },
        },
        responses: {
          201: {
            description: 'Generated actor IDs, JWTs, and usable restaurant menu IDs',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/EvalActorsResponse' } },
            },
          },
          400: errorResponse,
          404: {
            description: 'Evaluation actor hook is disabled',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ErrorResponse' },
              },
            },
          },
          500: errorResponse,
        },
      },
    },
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Check API dependencies',
        description: 'Checks PostgreSQL and Redis. Does not require authentication.',
        responses: {
          200: {
            description: 'Both dependencies responded',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } },
            },
          },
          503: {
            description: 'One or more dependencies are unavailable',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } },
            },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Use the token returned by POST /api/auth/login or /api/eval/actors as `Bearer <token>`. JWTs expire after one hour.',
      },
    },
    parameters: {
      OrderId: {
        name: 'id',
        in: 'path',
        required: true,
        description: 'Order UUID',
        schema: { type: 'string', format: 'uuid' },
      },
      RestaurantId: {
        name: 'id',
        in: 'path',
        required: true,
        description: 'Restaurant user UUID; restaurant callers must match this ID, admins may manage any existing restaurant',
        schema: { type: 'string', format: 'uuid' },
      },
      MenuItemId: {
        name: 'itemId',
        in: 'path',
        required: true,
        description: 'Menu item UUID belonging to the restaurant in the path',
        schema: { type: 'string', format: 'uuid' },
      },
      RiderId: {
        name: 'id',
        in: 'path',
        required: true,
        description: 'Rider user UUID; must match the rider JWT except for admin location updates',
        schema: { type: 'string', format: 'uuid' },
      },
      OfferId: {
        name: 'offerId',
        in: 'path',
        required: true,
        description: 'Rider offer UUID',
        schema: { type: 'string', format: 'uuid' },
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Request is invalid' },
            },
          },
        },
        example: { error: { code: 'VALIDATION_ERROR', message: 'A valid order ID is required' } },
      },
      PublicUser: {
        type: 'object',
        required: ['id', 'name', 'email', 'role'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          email: { type: 'string', format: 'email' },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
        },
      },
      RegistrationRequest: {
        type: 'object',
        required: ['name', 'email', 'password'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          email: { type: 'string', format: 'email', maxLength: 254 },
          password: { type: 'string', minLength: 8, maxLength: 72, description: 'At most 72 UTF-8 bytes.' },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'], default: 'customer' },
        },
      },
      RegistrationResponse: {
        type: 'object',
        required: ['user'],
        properties: {
          user: { $ref: '#/components/schemas/RegistrationUser' },
        },
      },
      RegistrationUser: {
        allOf: [
          { $ref: '#/components/schemas/PublicUser' },
          {
            type: 'object',
            required: ['created_at', 'updated_at'],
            properties: {
              created_at: { type: 'string', format: 'date-time' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
        ],
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8, maxLength: 72 },
        },
      },
      LoginResponse: {
        type: 'object',
        required: ['token', 'user'],
        properties: {
          token: { type: 'string', description: 'HS256 JWT, expires in one hour.' },
          user: { $ref: '#/components/schemas/PublicUser' },
        },
      },
      CreateMenuItemRequest: {
        type: 'object',
        required: ['name', 'price'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          price: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.01, description: 'Positive amount with at most two decimal places.' },
          is_active: { type: 'boolean', default: true },
        },
      },
      UpdateMenuItemRequest: {
        type: 'object',
        minProperties: 1,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          price: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.01, description: 'Positive amount with at most two decimal places.' },
          is_active: { type: 'boolean' },
        },
      },
      MenuItem: {
        type: 'object',
        required: ['id', 'restaurant_id', 'name', 'price', 'is_active', 'created_at', 'updated_at'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          name: { type: 'string', maxLength: 120 },
          price: { type: 'number', exclusiveMinimum: 0 },
          is_active: { type: 'boolean' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      MenuItemsResponse: {
        type: 'object',
        required: ['items'],
        properties: {
          items: { type: 'array', items: { $ref: '#/components/schemas/MenuItem' } },
        },
      },
      OrderItemRequest: {
        type: 'object',
        required: ['menu_item_id', 'quantity'],
        properties: {
          menu_item_id: { type: 'string', format: 'uuid' },
          quantity: { type: 'integer', minimum: 1, maximum: 99 },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id', 'items'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', minItems: 1, maxItems: 50, items: { $ref: '#/components/schemas/OrderItemRequest' } },
          total: { type: 'number', minimum: 0, multipleOf: 0.01, description: 'Optional expected total; must match database-priced items.' },
        },
      },
      OrderSummary: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number', minimum: 0, exclusiveMinimum: true },
        },
        example: { id: '550e8400-e29b-41d4-a716-446655440000', status: 'PLACED', total: 22.5 },
      },
      OrderStatus: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      Order: {
        allOf: [
          { $ref: '#/components/schemas/OrderSummary' },
          {
            type: 'object',
            required: ['customer_id', 'restaurant_id', 'created_at', 'updated_at', 'items'],
            properties: {
              customer_id: { type: 'string', format: 'uuid' },
              restaurant_id: { type: 'string', format: 'uuid' },
              created_at: { type: 'string', format: 'date-time' },
              updated_at: { type: 'string', format: 'date-time' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'menu_item_id', 'name', 'unit_price', 'quantity', 'line_total'],
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    menu_item_id: { type: 'string', format: 'uuid' },
                    name: { type: 'string' },
                    unit_price: { type: 'number' },
                    quantity: { type: 'integer' },
                    line_total: { type: 'number' },
                  },
                },
              },
            },
          },
        ],
      },
      UpdateOrderStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          reason: { type: 'string', maxLength: 500, description: 'Required for CANCELLED. Allowed transitions and role checks are enforced by the service.' },
        },
      },
      RiderLocationRequest: {
        type: 'object',
        required: ['latitude', 'longitude'],
        properties: {
          latitude: { type: 'number', minimum: -85.05112878, maximum: 85.05112878 },
          longitude: { type: 'number', minimum: -180, maximum: 180 },
        },
      },
      RiderLocationResponse: {
        type: 'object',
        required: ['rider_id', 'latitude', 'longitude', 'last_seen_at', 'online'],
        properties: {
          rider_id: { type: 'string', format: 'uuid' },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          last_seen_at: { type: 'string', format: 'date-time' },
          online: { type: 'boolean', enum: [true] },
        },
      },
      RiderOffer: {
        type: 'object',
        required: ['offer_id', 'order_id'],
        additionalProperties: false,
        properties: {
          offer_id: { type: 'string', format: 'uuid' },
          order_id: { type: 'string', format: 'uuid' },
        },
      },
      RiderOffersResponse: {
        type: 'object',
        required: ['offers'],
        additionalProperties: false,
        properties: {
          offers: { type: 'array', items: { $ref: '#/components/schemas/RiderOffer' } },
        },
        example: { offers: [{ offer_id: '550e8400-e29b-41d4-a716-446655440001', order_id: '550e8400-e29b-41d4-a716-446655440000' }] },
      },
      OfferAcceptanceResponse: {
        type: 'object',
        required: ['offer_id', 'order_id', 'status'],
        properties: {
          offer_id: { type: 'string', format: 'uuid' },
          order_id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['ACCEPTED'] },
        },
      },
      OfferRejectionResponse: {
        type: 'object',
        required: ['offer_id', 'order_id', 'status'],
        properties: {
          offer_id: { type: 'string', format: 'uuid' },
          order_id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['REJECTED'] },
        },
      },
      PaymentWebhookRequest: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 200 },
          type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', format: 'uuid' },
              amount: { type: 'number', minimum: 0, exclusiveMinimum: true, multipleOf: 0.01 },
            },
          },
        },
      },
      PaymentWebhookResponse: {
        type: 'object',
        required: ['event_id', 'order_id', 'payment_status'],
        properties: {
          event_id: { type: 'string' },
          order_id: { type: 'string', format: 'uuid' },
          payment_status: { type: 'string', enum: ['SUCCEEDED', 'FAILED'] },
        },
      },
      SupportQuestionRequest: {
        type: 'object',
        required: ['order_id', 'question'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          question: { type: 'string', minLength: 1, maxLength: 1000 },
        },
      },
      EtaEstimate: {
        type: 'object',
        required: ['order_id', 'estimated_minutes', 'distance_meters', 'average_speed_kmh', 'destination', 'method', 'is_estimate'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          estimated_minutes: { type: 'integer', minimum: 0 },
          distance_meters: { type: 'integer', minimum: 0 },
          average_speed_kmh: { type: 'number' },
          destination: { type: 'string', enum: ['restaurant'] },
          method: { type: 'string', enum: ['straight_line_distance'] },
          is_estimate: { type: 'boolean', enum: [true] },
        },
      },
      TrackingSnapshot: {
        type: 'object',
        required: ['order_id', 'status', 'total', 'assigned_rider_id', 'created_at', 'updated_at'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number' },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      OrderStatusEvent: {
        type: 'object',
        required: ['order_id', 'status', 'updated_at'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      RiderLocationEvent: {
        type: 'object',
        required: ['order_id', 'latitude', 'longitude', 'updated_at'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      TrackingErrorEvent: {
        type: 'object',
        required: ['message'],
        properties: {
          message: { type: 'string' },
        },
      },
      DelayReason: {
        type: 'object',
        required: ['code', 'certainty', 'explanation'],
        properties: {
          code: { type: 'string', enum: ['NO_ELIGIBLE_RIDER', 'RIDER_NOT_ASSIGNED', 'RIDER_LOCATION_UNAVAILABLE'] },
          certainty: { type: 'string', enum: ['confirmed', 'possible'] },
          explanation: { type: 'string' },
        },
      },
      DelayClassification: {
        type: 'object',
        required: ['certainty', 'reasons'],
        properties: {
          certainty: { type: 'string', enum: ['confirmed_condition', 'possible', 'unknown'] },
          reasons: { type: 'array', items: { $ref: '#/components/schemas/DelayReason' } },
        },
      },
      SupportAnswer: {
        type: 'object',
        required: ['order_id', 'intent', 'answer', 'facts', 'delay_classification'],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          intent: { type: 'string', enum: ['WHERE', 'WHY', 'GENERAL'] },
          answer: { type: 'string' },
          facts: {
            type: 'object',
            required: ['status', 'status_updated_at', 'rider_assigned', 'rider_location', 'eta', 'recent_events'],
            properties: {
              status: { $ref: '#/components/schemas/OrderStatus' },
              status_updated_at: { type: 'string', format: 'date-time' },
              rider_assigned: { type: 'boolean' },
              rider_location: {
                type: 'object',
                nullable: true,
                required: ['latitude', 'longitude'],
                properties: {
                  latitude: { type: 'number' },
                  longitude: { type: 'number' },
                },
              },
              eta: {
                type: 'object',
                nullable: true,
                required: ['order_id', 'estimated_minutes', 'distance_meters', 'average_speed_kmh', 'destination', 'method', 'is_estimate'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  estimated_minutes: { type: 'integer', minimum: 0 },
                  distance_meters: { type: 'integer', minimum: 0 },
                  average_speed_kmh: { type: 'number' },
                  destination: { type: 'string', enum: ['restaurant'] },
                  method: { type: 'string', enum: ['straight_line_distance'] },
                  is_estimate: { type: 'boolean', enum: [true] },
                },
              },
              recent_events: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['from_status', 'to_status', 'created_at'],
                  properties: {
                    from_status: {
                      type: 'string',
                      nullable: true,
                      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                    to_status: { $ref: '#/components/schemas/OrderStatus' },
                    created_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          delay_classification: { $ref: '#/components/schemas/DelayClassification' },
        },
      },
      EvalActorsRequest: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 100 },
          restaurants: { type: 'integer', minimum: 0, maximum: 50 },
          customers: { type: 'integer', minimum: 0, maximum: 350 },
          near: {
            type: 'object',
            required: ['lat', 'lng'],
            properties: {
              lat: { type: 'number', minimum: -85.05112878, maximum: 85.05112878 },
              lng: { type: 'number', minimum: -180, maximum: 180 },
            },
          },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
        },
        description: 'At least one actor is required, and the combined actor count may not exceed 500.',
      },
      EvalActor: {
        type: 'object',
        required: ['id', 'token'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          token: { type: 'string', description: 'One-hour JWT.' },
        },
      },
      EvalRider: {
        allOf: [
          { $ref: '#/components/schemas/EvalActor' },
          { type: 'object', required: ['capacity'], properties: { capacity: { type: 'integer', minimum: 1, maximum: 10 } } },
        ],
      },
      EvalRestaurant: {
        allOf: [
          { $ref: '#/components/schemas/EvalActor' },
          {
            type: 'object',
            required: ['menu_items'],
            properties: {
              menu_items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'name', 'price'],
                  properties: {
                    id: { type: 'string', format: 'uuid', description: 'Use as menu_item_id in POST /api/orders.' },
                    name: { type: 'string' },
                    price: { type: 'number' },
                  },
                },
              },
            },
          },
        ],
      },
      EvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: { type: 'array', items: { $ref: '#/components/schemas/EvalRider' } },
          restaurants: { type: 'array', items: { $ref: '#/components/schemas/EvalRestaurant' } },
          customers: { type: 'array', items: { $ref: '#/components/schemas/EvalActor' } },
        },
      },
      HealthResponse: {
        type: 'object',
        required: ['status', 'checks'],
        properties: {
          status: { type: 'string', enum: ['ok', 'error'] },
          checks: {
            type: 'object',
            required: ['database', 'redis'],
            properties: {
              database: { type: 'string', enum: ['ok', 'error'] },
              redis: { type: 'string', enum: ['ok', 'error'] },
            },
          },
        },
      },
    },
  },
};
