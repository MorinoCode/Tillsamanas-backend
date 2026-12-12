# Staging stack

One command builds and starts a disposable staging stack from this repository:

```bash
bash backend/scripts/staging/run.sh
```

Run it from the repository root or from `backend/`; the script finds its own
path. Docker Desktop or Docker Engine must be running. The first run builds the
backend, migration and web images, so it can take several minutes.

Prerequisites on a clean checkout:

- a sibling `frontend/` checkout next to `backend/`;
- `cd backend && npm ci`, because the config gate imports `tsx` from
  `backend/node_modules`;
- free ports `4100` (nginx), `3444` (web healthcheck), `55434` (Postgres),
  `56381` (Redis) and `4217` (migration gate);
- Docker with at least 2 GB free disk space.

## What it starts

- Postgres and Redis, with healthchecks.
- `migrate`: the migrator image runs `prisma migrate deploy` and exits. Backend
  replicas start only after it succeeds.
- Two backend replicas from the same runner image.
- The Next.js web build.
- nginx on `http://127.0.0.1:4100`, serving the web at `/` and the API at
  `/api/`, with Socket.IO kept sticky. The web bundle uses the same
  `127.0.0.1:4100` origin. API requests round-robin across both replicas, so
  `/api/health` exposes more than one `instance` value.
- The auth deployment release gate runs before the replicas start.
- nginx, backend, web, Postgres and Redis report healthy.

The script then seeds disposable demo rows (with `SEED_DEMO_DATA=1`) and runs
`backend/scripts/ci/smoke.mjs` against the live stack. It also waits for Docker
to report Postgres, Redis, both backend replicas, nginx and the web as healthy.
The smoke checks:

- `/api/health` and `/api/ready`;
- at least two distinct backend `instance` names through nginx;
- the web `/` HTML rendered from the API through the same origin;
- register, login, `/api/v1/users/me`, and the authenticated feed after the
  database migration.

The stack is torn down and its volumes are removed at the end. To inspect it:

```bash
KEEP_STACK=1 bash backend/scripts/staging/run.sh
# ...
bash backend/scripts/staging/run.sh down
```

All environment values come from the committed fake `backend/.env.ci` fixture
plus the same-origin overrides in `run.sh`. No real credentials are used or
needed. The project name is `tillsamanas-ci-staging`, so it cannot touch the
developer's `backend` Compose project.
