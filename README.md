# meridian-test

A small app for testing Meridian end to end. It is a Turborepo monorepo with two apps, a JSON API that uses Postgres and Redis and a web front end, and all four run as services in one Meridian project.

| App | What it is | Domain |
| --- | --- | --- |
| [`apps/api`](apps/api) | Node API using Postgres and Redis | `meridian-test-api.yoginth.com` |
| [`apps/web`](apps/web) | React + Vite page served by a small Node server, which sends `/api/*` to the API over the private network | `meridian-test.yoginth.com` |

## API endpoints

| Route | What it does |
| --- | --- |
| `GET /` | App info: service, project, commit and domain, from Meridian's variables |
| `GET /health` | Pings Postgres and Redis. Returns 200, or 503 if either is down |
| `GET /visits` | Adds one to a counter in Redis and reads the time and version from Postgres |
| `GET /notes` | Lists the latest 20 notes, cached in Redis for 30 s (`source` says where they came from) |
| `POST /notes` | `{"body": "hello"}` adds a note to Postgres and clears the cache |

The API creates the `notes` table on startup. If Postgres isn't up yet it keeps retrying, so it doesn't matter which service starts first. The web app calls the same routes under `/api`, and answers `GET /healthz` on its own.

## Meridian setup

Create one project, `meridian-test`, with four services. The private names below (`api.meridian.internal`, `postgres.meridian.internal`, `redis.meridian.internal`) depend on the service names, so if you name the services differently, change the URLs to match.

Both repo services build from the repo root, because each Dockerfile needs the whole workspace (it runs `turbo prune`). Leave the root directory as `/` and set the Dockerfile path instead.

### `postgres`: image service

- Image: `postgres:17-alpine`
- Volume path: `/var/lib/postgresql/data`
- Variables:
  - `POSTGRES_USER=meridian`
  - `POSTGRES_DB=meridian`
  - `POSTGRES_PASSWORD=<generate one: openssl rand -hex 24>`
- No domain

### `redis`: image service

- Image: `redis:8-alpine`
- Volume path: `/data`
- No variables, no domain

### `api`: repo service

- Repo: this repository, branch `main`, root `/`
- Dockerfile path: `apps/api/Dockerfile`
- Watch paths: `apps/api/**`, `pnpm-lock.yaml`
- Port: `8080` (Meridian passes it in as `PORT`)
- Health path: `/health`
- Variables:
  - `DATABASE_URL=postgres://meridian:<same password>@postgres.meridian.internal:5432/meridian`
  - `REDIS_URL=redis://redis.meridian.internal:6379`
- Domain: `meridian-test-api.yoginth.com`

### `web`: repo service

- Repo: this repository, branch `main`, root `/`
- Dockerfile path: `apps/web/Dockerfile`
- Watch paths: `apps/web/**`, `pnpm-lock.yaml`
- Port: `8080`
- Health path: `/healthz`
- Variables:
  - `API_URL=http://api.meridian.internal:8080` (this is also the default)
- Domain: `meridian-test.yoginth.com`

## Running locally

```bash
docker run -d --rm --name mt-postgres -e POSTGRES_USER=meridian -e POSTGRES_PASSWORD=local -e POSTGRES_DB=meridian -p 55432:5432 postgres:17-alpine
docker run -d --rm --name mt-redis -p 56379:6379 redis:8-alpine
pnpm install
DATABASE_URL=postgres://meridian:local@localhost:55432/meridian REDIS_URL=redis://localhost:56379 pnpm dev
```

`pnpm dev` starts the API on `:8080` and the web app on `:5173`, which sends `/api` to the API.
