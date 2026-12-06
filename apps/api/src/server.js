import { createServer } from "node:http";
import pg from "pg";
import { createClient } from "redis";

const port = Number(process.env.PORT ?? 8080);
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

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
        )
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
  return { ok: postgres.ok && redis.ok, postgres, redis };
};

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
      service: process.env.MERIDIAN_SERVICE_NAME ?? null,
      project: process.env.MERIDIAN_PROJECT_NAME ?? null,
      commit: process.env.MERIDIAN_GIT_COMMIT_SHA ?? null,
      domain: process.env.MERIDIAN_PUBLIC_DOMAIN ?? null,
      endpoints: ["GET /health", "GET /visits", "GET /notes", "POST /notes"],
    },
  ],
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

const shutdown = async () => {
  server.close();
  await Promise.allSettled([db.end(), cache.quit()]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(port, () => console.log(`listening on :${port}`));
cache.connect().catch((err) => console.error("redis connect:", err.message));
migrate();
