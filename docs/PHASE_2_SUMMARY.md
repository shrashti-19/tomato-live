# Phase 2: Authentication and Authorization

## 1. What we built

We added user registration and login, password hashing, signed JWT access tokens, and middleware that checks a token and a user's role. We also added the users table and tests.

Authentication answers: **“Who are you?”**
Authorization answers: **“Are you allowed to do this?”**

## 2. Why each feature is needed

- **Users table:** keeps each account and its role in PostgreSQL.
- **Registration:** lets a customer, restaurant, or rider create an account.
- **bcrypt:** turns a password into a one-way hash before it is stored. The original password is never stored.
- **Login:** checks the submitted password against the stored hash.
- **JWT:** gives a successfully logged-in user a signed token to send with later requests.
- **Authentication middleware:** checks that token before a protected route runs.
- **Role middleware:** lets a route require a role, such as `restaurant` or `admin`.
- **Validation and common errors:** reject malformed input and keep error responses in one format.
- **Migration and tests:** create the database structure and check the important auth behavior.

## 3. Registration, step by step

1. Send a name, email, password, and optional role to `POST /api/auth/register`.
2. The server validates the values, trims the name and normalizes the email to lowercase.
3. Registration accepts `customer`, `restaurant`, or `rider`. It does not let a user grant themselves the `admin` role.
4. bcrypt hashes the password.
5. A parameterized SQL query inserts the user and hash into PostgreSQL.
6. A case-insensitive unique index prevents two accounts from using the same email.
7. The response includes safe user fields, never the password or its hash.

If two requests race to register the same email, PostgreSQL's unique index rejects one; the server returns `409 EMAIL_ALREADY_REGISTERED`.

## 4. Login and JWT authentication, step by step

1. Send an email and password to `POST /api/auth/login`.
2. The server finds the account by normalized email and asks bcrypt to compare the submitted password with the stored hash.
3. If the account is missing or the password does not match, the server returns the same `401 INVALID_CREDENTIALS` response.
4. If they match, the server signs a JWT with the user's ID (`sub`) and role. The token expires after one hour.
5. Send the token on protected requests as `Authorization: Bearer <token>`.
6. Authentication middleware verifies the signature, algorithm, expiry, user ID, and role before setting `request.user`.

The JWT signing key comes from `JWT_SECRET`. It must be at least 32 bytes and must not be committed to source control. For local setup, generate one with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put the generated value in the ignored `.env` file. `.env.example` contains only a placeholder.

## 5. What middleware does

Middleware is a function that runs between receiving a request and running its route handler. Here:

- `authenticate` reads and verifies the bearer token. No token or an invalid/expired token produces a `401`.
- `authorizeRoles('admin')` checks `request.user.role`. A signed-in user without that role receives `403`.
- The shared error handler converts expected and unexpected failures into the same JSON error shape.

Routes can use the two checks in order:

```js
router.get('/some-admin-resource', authenticate, authorizeRoles('admin'), handler);
```

## 6. Authentication vs authorization

- **Authentication:** proves identity. A valid JWT is like a signed event ticket showing which user presented it.
- **Authorization:** checks permissions. The role on that ticket determines whether the user may enter a particular area.

A valid token does not automatically grant access to every route.

## 7. How roles work

The database permits `customer`, `restaurant`, `rider`, and `admin`. Public registration permits the first three only. An administrator must be created through a trusted, non-public process; this phase does not add an admin-creation endpoint.

For example, an order-management route can later require `restaurant`, while a system-wide administration route can require `admin`. Role middleware is implemented now; business routes that use it will be added in later phases.

The role is copied into the JWT at login. A role change will take effect in new tokens; an already-issued token can retain its old role until it expires.

## 8. Important files

- `src/modules/auth/routes.js` — registration and login HTTP routes.
- `src/modules/auth/service.js` — password hashing, database access, and token creation.
- `src/modules/auth/validation.js` — request checks and normalization.
- `src/modules/auth/roles.js` — role names and roles available during public registration.
- `src/middleware/authenticate.js` — JWT verification.
- `src/middleware/authorize-roles.js` — role-based permission checks.
- `src/shared/app-error.js` and `src/shared/error-handler.js` — consistent application errors.
- `src/db/migrations/001_create_users.sql` — users table and unique email index.
- `scripts/migrate.js` — applies the users migration using the existing PostgreSQL pool.
- `tests/auth.test.js` and `tests/setup.js` — HTTP tests and test-only environment configuration.
- `src/app.js` — mounts `/api/auth` and keeps the existing `/health` route.
- `.env.example` — documents required local configuration without including a real key.

## 9. Database changes

The `users` table contains:

- `id`: generated UUID primary key.
- `name`: display name.
- `email`: normalized email address.
- `password_hash`: bcrypt hash, not the original password.
- `role`: one of the four supported role names.
- `created_at` and `updated_at`: timestamps.

The unique index on `LOWER(email)` makes email uniqueness case-insensitive. SQL values from requests use `$1`, `$2`, and similar parameters rather than string concatenation.

Apply the migration with `npm run db:migrate`. Integration tests use `TEST_DATABASE_URL`, a separate database, and clean up their own test users.

## 10. API endpoints

### Register

`POST /api/auth/register`

Request:

```json
{
  "name": "Asha",
  "email": "asha@example.com",
  "password": "a-long-password",
  "role": "customer"
}
```

Response (`201 Created`):

```json
{
  "user": {
    "id": "generated-uuid",
    "name": "Asha",
    "email": "asha@example.com",
    "role": "customer",
    "created_at": "database timestamp",
    "updated_at": "database timestamp"
  }
}
```

`role` is optional and defaults to `customer`. `admin` cannot be selected here.

### Login

`POST /api/auth/login`

Request:

```json
{
  "email": "asha@example.com",
  "password": "a-long-password"
}
```

Response (`200 OK`):

```json
{
  "token": "signed-jwt",
  "user": {
    "id": "generated-uuid",
    "name": "Asha",
    "email": "asha@example.com",
    "role": "customer"
  }
}
```

Use the token in later protected requests:

```text
Authorization: Bearer signed-jwt
```

## 11. Interview concepts to remember

- **Password hashing is not encryption:** a hash is designed to be checked, not decrypted back into the password.
- **bcrypt uses a work factor:** it intentionally makes password checks slower, which makes large-scale guessing more expensive.
- **JWTs are signed, not secret:** do not put passwords or other sensitive data in their payload.
- **A signature detects tampering:** changing the role inside a token invalidates its signature.
- **`401` vs `403`:** `401` means valid authentication is missing; `403` means the identity is known but lacks permission.
- **The database constraint is the final duplicate guard:** checking for an email before insert alone is not safe under concurrent requests.
- **Parameterized SQL prevents values from becoming SQL syntax:** user input is supplied separately from the query text.
- **Admin privilege must be provisioned carefully:** never trust a public registration request to grant it.

## 12. Common errors and handling

All errors use this shape:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Short explanation"
  }
}
```

- `400 VALIDATION_ERROR`: missing or malformed registration/login values, or a disallowed public role.
- `400 INVALID_JSON`: request body is not valid JSON.
- `401 INVALID_CREDENTIALS`: email is unknown or password does not match.
- `401 AUTHENTICATION_REQUIRED`: a protected route did not receive a bearer token.
- `401 INVALID_TOKEN`: token signature or claims are invalid, or token expired.
- `403 FORBIDDEN`: valid user lacks the required role.
- `409 EMAIL_ALREADY_REGISTERED`: PostgreSQL's unique email index rejected a duplicate.
- `500 INTERNAL_SERVER_ERROR`: unexpected failures are logged on the server; internal details are not sent to clients.

Registration and login require the database migration and a configured `DATABASE_URL`. Health checks remain available at `GET /health`; their path and behavior are unchanged.
