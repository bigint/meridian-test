# meridian-test

A small JSON API for trying out Meridian. It uses Postgres and Redis, and all three run as services in one Meridian project. It is served at `meridian-test.yoginth.com`.

## Endpoints

| Route | What it does |
| --- | --- |
| `GET /` | App info: service, project, commit and domain, from Meridian's variables |
| `GET /health` | Pings Postgres and Redis. Returns 200, or 503 if either is down |
| `GET /visits` | Adds one to a counter in Redis and reads the time and version from Postgres |
| `GET /notes` | Lists the latest 20 notes, cached in Redis for 30 s (`source` says where they came from) |
| `POST /notes` | `{"body": "hello"}` adds a note to Postgres and clears the cache |

The app creates the `notes` table on startup. If Postgres isn't up yet it keeps retrying, so it doesn't matter which service starts first.

## Meridian setup

Create one project, `meridian-test`, with three services. The private names below (`postgres.meridian.internal`, `redis.meridian.internal`) depend on the service names, so if you name the services differently, change the URLs to match.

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
- Build: the `Dockerfile` (found on its own)
- Port: `8080` (Meridian passes it in as `PORT`)
- Health path: `/health`
- Variables:
  - `DATABASE_URL=postgres://meridian:<same password>@postgres.meridian.internal:5432/meridian`
  - `REDIS_URL=redis://redis.meridian.internal:6379`
- Domain: `meridian-test.yoginth.com`

## Running locally

```bash
docker run -d --rm --name mt-postgres -e POSTGRES_USER=meridian -e POSTGRES_PASSWORD=local -e POSTGRES_DB=meridian -p 55432:5432 postgres:17-alpine
docker run -d --rm --name mt-redis -p 56379:6379 redis:8-alpine
npm install
DATABASE_URL=postgres://meridian:local@localhost:55432/meridian REDIS_URL=redis://localhost:56379 npm start
```
