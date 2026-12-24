# Tomato Live

Real-time food order dispatch and rider tracking backend.

## Phase 1: Local setup

Requirements: Node.js 20.6 or newer, npm, and Docker Desktop with its Linux container engine running.

1. Install the Node.js dependencies:

   ```powershell
   npm install
   ```

2. Create a local environment file:

   ```powershell
   if (-not (Test-Path .env)) { Copy-Item .env.example .env }
   ```

   The example contains local development placeholders. If `.env` already exists, keep it and add any new variables from `.env.example` rather than overwriting it. Change `POSTGRES_PASSWORD` and its matching password in `DATABASE_URL` and `TEST_DATABASE_URL` together if you change it.

3. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d
   ```

4. Create a separate database for integration tests:

   ```powershell
   docker compose exec postgres createdb -U tomato tomato_live_test
   ```

   Set `TEST_DATABASE_URL` in `.env` to that database. Generate a JWT secret and put the result in `JWT_SECRET`:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

5. Apply database migrations:

   ```powershell
   npm run db:migrate
   ```

6. Start the backend in development mode:

   ```powershell
   npm run dev
   ```

   To run without the file watcher, use `npm start`.

7. Check the API and its dependencies:

   ```powershell
   curl.exe http://localhost:3000/health
   ```

   When both dependencies are reachable, the response is:

   ```json
   {"status":"ok","checks":{"database":"ok","redis":"ok"}}
   ```

Stop the local database and Redis containers with `docker compose down`. Their data is kept in a named Docker volume.

Run the authentication integration tests against the separate test database:

```powershell
npm test
```

The test runner reads `TEST_DATABASE_URL`; it does not use `DATABASE_URL` for test records.

## Phase 1 and 2 contents

The project includes application startup, environment configuration, PostgreSQL and Redis connections, a BullMQ queue, Docker Compose services, health checks, and JWT-based authentication with role authorization. Orders, payments, and dispatch are not implemented yet.
