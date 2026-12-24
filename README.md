# Tomato Live

Real-time food order dispatch and rider tracking backend.

## Phase 1: Local setup

Requirements: Node.js 20 or newer, npm, and Docker Desktop with its Linux container engine running.

1. Install the Node.js dependencies:

   ```powershell
   npm install
   ```

2. Create a local environment file:

   ```powershell
   Copy-Item .env.example .env
   ```

   The example contains local development placeholders. Change `POSTGRES_PASSWORD` and the matching password in `DATABASE_URL` together if you change it.

3. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d
   ```

4. Start the backend in development mode:

   ```powershell
   npm run dev
   ```

   To run without the file watcher, use `npm start`.

5. Check the API and its dependencies:

   ```powershell
   curl.exe http://localhost:3000/health
   ```

   When both dependencies are reachable, the response is:

   ```json
   {"status":"ok","checks":{"database":"ok","redis":"ok"}}
   ```

Stop the local database and Redis containers with `docker compose down`. Their data is kept in a named Docker volume.

## Phase 1 contents

This phase provides application startup, environment configuration, PostgreSQL and Redis connections, a BullMQ queue, Docker Compose services, and the health endpoint. Authentication and business features are not included yet.
