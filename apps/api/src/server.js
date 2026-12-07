import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createClient } from "redis";

const port = Number(process.env.PORT ?? 8080);
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
// Testing knobs, all off by default.
const startDelay = Number(process.env.START_DELAY ?? 0) * 1000;
const failHealth = process.env.FAIL_HEALTH === "1";
const dataDir = process.env.DATA_DIR;
const startedAt = new Date();

if (!databaseUrl || !redisUrl) {
  console.error("DATABASE_URL and REDIS_URL must be set");
  process.exit(1);
}

const db = new pg.Pool({ connectionString: databaseUrl, max: 5 });
db.on("error", (err) => console.error("postgres:", err.message));

const cache = createClient({
  url: redisUrl,
  socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
});
cache.on("error", (err) => console.error("redis:", err.message));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The database services may still be starting when the app boots, so keep
// trying instead of crashing the container.
const migrate = async () => {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.query(`
        CREATE TABLE IF NOT EXISTS notes (
          id BIGSERIAL PRIMARY KEY,
          body TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS jobs (
          id BIGSERIAL PRIMARY KEY,
          input TEXT NOT NULL,
          output TEXT,
          worker TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          done_at TIMESTAMPTZ
        );
      `);
      console.log("postgres ready");
      return;
    } catch (err) {
      console.error(`postgres not ready (attempt ${attempt}): ${err.message}`);
      await sleep(Math.min(attempt * 500, 5000));
    }
  }
};

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, null, 2));
};

const readJson = async (req) => {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error("body too large");
  }
  return raw ? JSON.parse(raw) : {};
};

const check = async (fn) => {
  const started = performance.now();
  try {
    await fn();
    return { ok: true, ms: Math.round(performance.now() - started) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
};

const health = async () => {
  const [postgres, redis] = await Promise.all([
    check(() => db.query("SELECT 1")),
    check(() => cache.ping()),
  ]);
  const waiting = Date.now() - startedAt.getTime() < startDelay;
  const ok = postgres.ok && redis.ok && !waiting && !failHealth;
  return { ok, postgres, redis, ...(waiting && { waiting: true }), ...(failHealth && { failing: true }) };
};

const whoami = () => ({
  service: process.env.MERIDIAN_SERVICE_NAME ?? null,
  project: process.env.MERIDIAN_PROJECT_NAME ?? null,
  node: process.env.MERIDIAN_NODE_NAME ?? null,
  commit: process.env.MERIDIAN_GIT_COMMIT_SHA ?? null,
  domain: process.env.MERIDIAN_PUBLIC_DOMAIN ?? null,
  private_domain: process.env.MERIDIAN_PRIVATE_DOMAIN ?? null,
  version: process.env.APP_VERSION ?? null,
  container: hostname(),
  started_at: startedAt.toISOString(),
});

// Memory held on purpose by POST /stress, so a memory limit can be hit.
const held = [];

const NOTES_KEY = "notes:latest";

const listNotes = async () => {
  const cached = await cache.get(NOTES_KEY);
  if (cached) return { source: "redis", notes: JSON.parse(cached) };
  const { rows } = await db.query(
    "SELECT id, body, created_at FROM notes ORDER BY id DESC LIMIT 20",
  );
  await cache.set(NOTES_KEY, JSON.stringify(rows), { EX: 30 });
  return { source: "postgres", notes: rows };
};

const addNote = async (body) => {
  const { rows } = await db.query(
    "INSERT INTO notes (body) VALUES ($1) RETURNING id, body, created_at",
    [body],
  );
  await cache.del(NOTES_KEY);
  return rows[0];
};

const routes = {
  "GET /": async () => [
    200,
    {
      app: "meridian-test",
      ...whoami(),
      endpoints: Object.keys(routes),
    },
  ],
  "GET /whoami": async () => [200, whoami()],
  "GET /health": async () => {
    const result = await health();
    return [result.ok ? 200 : 503, result];
  },
  "GET /visits": async () => {
    const visits = await cache.incr("visits");
    const { rows } = await db.query("SELECT now() AS now, version() AS version");
    return [200, { visits, postgres: rows[0] }];
  },
  "GET /notes": async () => [200, await listNotes()],
  "POST /notes": async (req) => {
    const { body } = await readJson(req);
    if (typeof body !== "string" || !body.trim()) {
      return [400, { error: 'send JSON like {"body": "hello"}' }];
    }
    return [201, await addNote(body.trim())];
  },
  // Queues a job for the worker, which writes the result back to Postgres.
  "POST /jobs": async (req) => {
    const { input } = await readJson(req);
    if (typeof input !== "string" || !input.trim()) {
      return [400, { error: 'send JSON like {"input": "hello"}' }];
    }
    const { rows } = await db.query(
      "INSERT INTO jobs (input) VALUES ($1) RETURNING id, input, created_at",
      [input.trim()],
    );
    await cache.lPush("jobs", String(rows[0].id));
    return [202, rows[0]];
  },
  "GET /jobs": async () => {
    const { rows } = await db.query(
      "SELECT id, input, output, worker, created_at, done_at FROM jobs ORDER BY id DESC LIMIT 20",
    );
    return [200, { queued: await cache.lLen("jobs"), jobs: rows }];
  },
  // Answers after ?ms=, to keep a request open across a deploy.
  "GET /slow": async (req) => {
    const ms = Math.min(Number(new URL(req.url, "http://x").searchParams.get("ms") ?? 5000), 60_000);
    await sleep(ms);
    return [200, { slept: ms, ...whoami() }];
  },
  // Exits the process right after answering, to test the restart policy.
  "POST /crash": async () => {
    setTimeout(() => process.exit(1), 100);
    return [200, { crashing: true, ...whoami() }];
  },
  // Holds ?mb= more MiB, to hit a memory limit.
  "POST /stress": async (req) => {
    const mb = Number(new URL(req.url, "http://x").searchParams.get("mb") ?? 64);
    for (let i = 0; i < mb; i++) held.push(Buffer.alloc(1024 * 1024, 1));
    return [200, { held_mb: held.length, rss_mb: Math.round(process.memoryUsage().rss / 1048576) }];
  },
  // Spins the CPU for ?ms=, to show a CPU limit in the charts.
  "POST /cpu": async (req) => {
    const ms = Math.min(Number(new URL(req.url, "http://x").searchParams.get("ms") ?? 2000), 60_000);
    const end = Date.now() + ms;
    let n = 0;
    while (Date.now() < end) n++;
    return [200, { spun_ms: ms, loops: n }];
  },
  // Lines written to a file in the service's volume, kept across deploys.
  "GET /files": async () => {
    if (!dataDir) return [404, { error: "DATA_DIR is not set" }];
    await mkdir(dataDir, { recursive: true });
    const lines = await readFile(join(dataDir, "lines.txt"), "utf8").catch(() => "");
    return [200, { dir: dataDir, files: await readdir(dataDir), lines: lines.split("\n").filter(Boolean) }];
  },
  "POST /files": async (req) => {
    if (!dataDir) return [404, { error: "DATA_DIR is not set" }];
    const { line } = await readJson(req);
    if (typeof line !== "string" || !line.trim()) {
      return [400, { error: 'send JSON like {"line": "hello"}' }];
    }
    await mkdir(dataDir, { recursive: true });
    await appendFile(join(dataDir, "lines.txt"), `${line.trim()}\n`);
    return [201, { line: line.trim(), ...whoami() }];
  },
  "GET /logs": async (req) => {
    const n = Math.min(Number(new URL(req.url, "http://x").searchParams.get("n") ?? 100), 10_000);
    for (let i = 1; i <= n; i++) console.log(`log line ${i} of ${n}`);
    console.error(`${n} lines written, this one to stderr`);
    return [200, { written: n }];
  },
};

const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const route = routes[`${req.method} ${path}`];
  if (!route) return send(res, 404, { error: "not found" });
  try {
    const [status, body] = await route(req);
    send(res, status, body);
  } catch (err) {
    console.error(`${req.method} ${path}:`, err.message);
    send(res, 500, { error: err.message });
  }
});

// Stops taking connections and waits for open requests (GET /slow among
// them) before closing the databases, so a deploy drops none.
const shutdown = () => {
  console.log("shutting down");
  server.close(async () => {
    await Promise.allSettled([db.end(), cache.quit()]);
    process.exit(0);
  });
  server.closeIdleConnections();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(port, () =>
  console.log(`listening on :${port} on ${process.env.MERIDIAN_NODE_NAME ?? hostname()}`),
);
cache.connect().catch((err) => console.error("redis connect:", err.message));
migrate();
