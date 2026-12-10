# meridian-test

A small app for testing Meridian end to end. It is a Turborepo monorepo with five apps: a JSON API that uses Postgres through PgBouncer, Postgres read replicas in other regions and Redis, a worker, a web front end, a Python uploads service and a Go echo service. With Postgres, its replicas, PgBouncer and Redis they all run as services in one Meridian project, and `pnpm e2e` checks the whole thing.

| App | What it is | Domain |
| --- | --- | --- |
| [`apps/api`](apps/api) | Node API using Postgres, through PgBouncer, its read replicas and Redis | `meridian-test-api.yoginth.com` |
| [`apps/web`](apps/web) | React + Vite page served by a small Node server, which sends `/api/*` to the API over the private network and has a WebSocket at `/ws` | `meridian-test.yoginth.com` |
| [`apps/worker`](apps/worker) | Does the jobs the API queues in Redis. No Dockerfile, so Meridian builds it with Railpack | none |
| [`apps/uploads`](apps/uploads) | Python, no dependencies, built by Railpack. Keeps uploaded files on its volume; the API sends `/uploads/*` to it | none |
| [`apps/echo`](apps/echo) | Go, built by Railpack, on two or more nodes. Says which node and container answered | none |
| [`apps/postgres`](apps/postgres) | The Postgres primary: `postgres:17-alpine` that lets replicas stream from it | none |
| [`apps/postgres-replica`](apps/postgres-replica) | A read replica: copies the primary on its first start, then streams from it | none |
| [`apps/pgbouncer`](apps/pgbouncer) | PgBouncer in front of the primary, on every node | none |

## API endpoints

| Route | What it does |
| --- | --- |
| `GET /` | App info: service, project, commit and domain, from Meridian's variables |
| `GET /health` | Pings Postgres through PgBouncer, PgBouncer's own console and Redis. Returns 200, or 503 if any is down |
| `GET /visits` | Adds one to a counter in Redis and reads the time and version from Postgres |
| `GET /notes` | Lists the latest 20 notes, cached in Redis for 30 s (`source` says where they came from). `?body=` finds notes with that text, skipping the cache |
| `POST /notes` | `{"body": "hello"}` adds a note to Postgres and clears the cache |
| `GET /whoami` | Service, node, commit, version and container, from Meridian's variables |
| `POST /jobs`, `GET /jobs` | `{"input": "hello"}` queues a job; the worker writes the result back |
| `GET /files`, `POST /files` | `{"line": "hello"}` adds a line to a file in `DATA_DIR`, the service's volume |
| `GET /slow?ms=5000` | Answers late, to hold a request open across a deploy |
| `POST /crash` | Exits with status 1, to test the restart policy |
| `POST /stress?mb=64` | Holds that much more memory, to hit a memory limit |
| `POST /cpu?ms=2000` | Spins the CPU, to see a CPU limit |
| `GET /logs?n=100` | Writes that many log lines, and one to stderr |
| `GET /replicas` | Each read replica in `REPLICA_URLS`: its node and how long ago it last replayed a change. `?body=` adds how many notes with that text it has |
| `GET /echo` | Calls every address of `echo.meridian.internal`, one for each node it runs on, and lists who answered |
| `/uploads/*` | Sent on to the uploads service: `GET /uploads/files` lists files, `PUT /uploads/files/<name>` saves the body, `GET /uploads/files/<name>` reads it back |

Variables that change how the API behaves, all off by default: `START_DELAY` (seconds `/health` fails after start), `FAIL_HEALTH=1` (`/health` always fails), `DATA_DIR` (where `/files` writes) and `APP_VERSION` (shown by `/whoami`).

The API creates the `notes` table on startup. If Postgres isn't up yet it keeps retrying, so it doesn't matter which service starts first. The web app calls the same routes under `/api`, and answers `GET /healthz` on its own.

## Meridian setup

Create one project, `meridian-test`, with these services. The private names below (`api.meridian.internal`, `postgres.meridian.internal` and so on) depend on the service names, so if you name the services differently, change the URLs to match.

The api and web build from the repo root, because each Dockerfile needs the whole workspace (it runs `turbo prune`). Leave the root directory as `/` and set the Dockerfile path instead. The others build from their own folder.

Generate one Postgres password (`openssl rand -hex 24`) and use it everywhere below.

### `postgres`: repo service, the primary

- Repo: this repository, branch `main`, root `apps/postgres` (its Dockerfile)
- Watch paths: `apps/postgres/**`
- Volume path: `/var/lib/postgresql/data`
- Variables:
  - `POSTGRES_USER=meridian`
  - `POSTGRES_DB=meridian`
  - `POSTGRES_PASSWORD=<the password>`
- One node, say in `blr`. No domain

### `postgres-<region>`: repo service, one for each other region

For example `postgres-lhr`, `postgres-sin` and `postgres-iad`. Each is a read replica: on its first start it copies the primary into its volume, then it streams every change. A replica is read only.

- Repo: this repository, branch `main`, root `apps/postgres-replica` (its Dockerfile)
- Watch paths: `apps/postgres-replica/**`
- Volume path: `/var/lib/postgresql/data`
- Variables:
  - `POSTGRES_USER=meridian`
  - `POSTGRES_PASSWORD=<the password>`
  - `PRIMARY_HOST=postgres.meridian.internal` (this is also the default)
- One node in its region. No domain

### `pgbouncer`: repo service

- Repo: this repository, branch `main`, root `apps/pgbouncer` (its Dockerfile)
- Watch paths: `apps/pgbouncer/**`
- Port: `5432`
- Variables:
  - `DB_USER=meridian`
  - `DB_PASSWORD=<the password>`
  - `DB_NAME=meridian`
  - `DB_HOST=postgres.meridian.internal` (this is also the default)
- No volume, so it can run on more than one node: put it on two or more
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
- Volume path: `/data`
- Variables:
  - `DATABASE_URL=postgres://meridian:<the password>@pgbouncer.meridian.internal:5432/meridian`
  - `REPLICA_URLS=postgres://meridian:<the password>@postgres-lhr.meridian.internal:5432/meridian,postgres://meridian:<the password>@postgres-sin.meridian.internal:5432/meridian,postgres://meridian:<the password>@postgres-iad.meridian.internal:5432/meridian` (one for each replica)
  - `REDIS_URL=redis://redis.meridian.internal:6379`
  - `DATA_DIR=/data`
  - `UPLOADS_URL=http://uploads.meridian.internal:8080` and `ECHO_URL=http://echo.meridian.internal:8080` (these are also the defaults)
- Domain: `meridian-test-api.yoginth.com`

### `worker`: repo service

- Repo: this repository, branch `main`, root `apps/worker`, no Dockerfile path (Railpack)
- Watch paths: `apps/worker/**`
- Port: `8080`
- Health path: `/healthz`
- Variables: the same `DATABASE_URL` and `REDIS_URL` as `api`
- No domain

### `uploads`: repo service

- Repo: this repository, branch `main`, root `apps/uploads`, no Dockerfile path (Railpack finds `main.py`)
- Watch paths: `apps/uploads/**`
- Port: `8080`
- Health path: `/healthz`
- Volume path: `/data` (the app writes there; `DATA_DIR` changes it)
- No variables, no domain

### `echo`: repo service

- Repo: this repository, branch `main`, root `apps/echo`, no Dockerfile path (Railpack finds `go.mod`)
- Watch paths: `apps/echo/**`
- Start command: `./out -start-command` (Railpack names the binary `out`; the flag shows the command was used)
- Port: `8080`
- No health path, so Meridian waits for the port
- No volume, so it can run on more than one node: put it on two or more
- No variables, no domain

### `web`: repo service

- Repo: this repository, branch `main`, root `/`
- Dockerfile path: `apps/web/Dockerfile`
- Watch paths: `apps/web/**`, `pnpm-lock.yaml`
- Port: `8080`
- Health path: `/healthz`
- Variables:
  - `API_URL=http://api.meridian.internal:8080` (this is also the default)
- Domain: `meridian-test.yoginth.com`

## End-to-end check

```bash
pnpm e2e
```

It runs against `https://meridian-test.yoginth.com` and `https://meridian-test-api.yoginth.com`; set `E2E_WEB` and `E2E_API` to check another deploy. It checks, through the public domains:

- the web page loads, and `/health` is 200 with Postgres, PgBouncer and Redis up, on the API's own domain and through web
- visits count up in Redis, a note saves to Postgres and a queued job comes back done by the worker
- a new note reaches every read replica, each on its own node
- a line saves to the API's volume and a file round-trips through the uploads service
- every copy of echo answers, with the start command, from two or more nodes
- the WebSocket at `/ws` passes the proxy and says which node served web and api

Each run also leaves a marker in Postgres and its replicas, the API's volume and the uploads volume, and keeps it in `.e2e.json`. The next run checks they are still there and that the visit count didn't go back, so run it, redeploy, and run it again to test the volumes.

## Running locally

```bash
docker network create mt
docker build -t mt-postgres apps/postgres
docker build -t mt-postgres-replica apps/postgres-replica
docker build -t mt-pgbouncer apps/pgbouncer
docker run -d --rm --name mt-postgres --network mt -e POSTGRES_USER=meridian -e POSTGRES_PASSWORD=local -e POSTGRES_DB=meridian mt-postgres
docker run -d --rm --name mt-replica --network mt -e POSTGRES_USER=meridian -e POSTGRES_PASSWORD=local -e PRIMARY_HOST=mt-postgres -p 55433:5432 mt-postgres-replica
docker run -d --rm --name mt-pgbouncer --network mt -e DB_USER=meridian -e DB_PASSWORD=local -e DB_NAME=meridian -e DB_HOST=mt-postgres -p 55432:5432 mt-pgbouncer
docker run -d --rm --name mt-redis -p 56379:6379 redis:8-alpine
pnpm install
DATABASE_URL=postgres://meridian:local@localhost:55432/meridian REPLICA_URLS=postgres://meridian:local@localhost:55433/meridian REDIS_URL=redis://localhost:56379 UPLOADS_URL=http://localhost:8082 ECHO_URL=http://localhost:8083 DATA_DIR=./data pnpm dev
```

`pnpm dev` starts the API on `:8080` and the web app on `:5173`, which sends `/api` to the API. The uploads and echo services aren't Node apps, so start them on their own:

```bash
PORT=8082 DATA_DIR=./uploads-data python3 apps/uploads/main.py
```

```bash
cd apps/echo && PORT=8083 go run . -start-command
```
