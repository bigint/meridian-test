import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { createServer, request } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createClient } from "redis";

const port = Number(process.env.PORT ?? 8080);
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const clickhouseUrl = process.env.CLICKHOUSE_URL;
const uploadsUrl = new URL(process.env.UPLOADS_URL ?? "http://uploads.meridian.internal:8080");
const echoUrl = new URL(process.env.ECHO_URL ?? "http://echo.meridian.internal:8080");
// Testing knobs, all off by default.
const startDelay = Number(process.env.START_DELAY ?? 0) * 1000;
const failHealth = process.env.FAIL_HEALTH === "1";
const dataDir = process.env.DATA_DIR;
const startedAt = new Date();

if (!databaseUrl || !redisUrl || !clickhouseUrl) {
  console.error("DATABASE_URL, REDIS_URL and CLICKHOUSE_URL must be set");
  process.exit(1);
}

const db = new pg.Pool({ connectionString: databaseUrl, max: 5 });
db.on("error", (err) => console.error("postgres:", err.message));

const cache = createClient({
  url: redisUrl,
  socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
});
cache.on("error", (err) => console.error("redis:", err.message));

// ClickHouse over its HTTP port. fetch refuses a URL with a user and
// password in it, so they go in a header instead.
const clickhouseTarget = new URL(clickhouseUrl);
const clickhouseAuth = `Basic ${Buffer.from(
  `${decodeURIComponent(clickhouseTarget.username)}:${decodeURIComponent(clickhouseTarget.password)}`,
).toString("base64")}`;
clickhouseTarget.username = "";
clickhouseTarget.password = "";

const clickhouse = async (query, { params = {}, body } = {}) => {
  const url = new URL(clickhouseTarget);
  url.searchParams.set("query", query);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(`param_${name}`, value);
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: clickhouseAuth },
    body,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`clickhouse: ${text.trim().split("\n")[0]}`);
  return text;
};

const clickhouseRows = async (query, params) =>
  JSON.parse(await clickhouse(`${query} FORMAT JSON`, { params })).data;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The database services may still be starting when the app boots, so keep
// trying instead of crashing the container.
const retry = async (name, fn) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await fn();
      console.log(`${name} ready`);
      return;
    } catch (err) {
      console.error(`${name} not ready (attempt ${attempt}): ${err.message}`);
      await sleep(Math.min(attempt * 500, 5000));
    }
  }
};

const migrate = () =>
  Promise.all([
    retry("postgres", () =>
      db.query(`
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
      `),
    ),
    retry("clickhouse", () =>
      clickhouse(`
        CREATE TABLE IF NOT EXISTS events (
          at DateTime64(3) DEFAULT now64(3),
          kind LowCardinality(String),
          detail String,
          node String
        ) ENGINE = MergeTree ORDER BY at
      `),
    ),
  ]);

// One row in ClickHouse for each visit, note and job, and for e2e markers.
const record = (kind, detail = "") =>
  clickhouse("INSERT INTO events (kind, detail, node) FORMAT JSONEachRow", {
    body: JSON.stringify({ kind, detail, node: process.env.MERIDIAN_NODE_NAME ?? hostname() }),
  });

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
  const [postgres, redis, clickhouseCheck] = await Promise.all([
    check(() => db.query("SELECT 1")),
    check(() => cache.ping()),
    check(() => clickhouse("SELECT 1")),
  ]);
  const waiting = Date.now() - startedAt.getTime() < startDelay;
  const ok = postgres.ok && redis.ok && clickhouseCheck.ok && !waiting && !failHealth;
  return { ok, postgres, redis, clickhouse: clickhouseCheck, ...(waiting && { waiting: true }), ...(failHealth && { failing: true }) };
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

const listNotes = async (body) => {
  // A search skips the cache: the e2e check looks for an older note this way.
  if (body) {
    const { rows } = await db.query(
      "SELECT id, body, created_at FROM notes WHERE body = $1 ORDER BY id DESC LIMIT 20",
      [body],
    );
    return { source: "postgres", notes: rows };
  }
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
  await record("note");
  return rows[0];
};

// Sends a request on to another service over the private network, body
// and all, for routes that belong to that service.
const forward = (req, res, target, path) => {
  const upstream = request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path,
      headers: { ...req.headers, host: target.host },
      timeout: 30_000,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
  upstream.on("error", (err) => {
    console.error(`${target.host} ${req.method} ${path}:`, err.message);
    if (res.headersSent) return res.destroy();
    send(res, 502, { error: `${target.hostname} unreachable: ${err.message}` });
  });
  req.pipe(upstream);
};

// Calls every copy of the echo service: its private name has one address
// for each node it runs on.
const echo = async () => {
  const addresses = (await lookup(echoUrl.hostname, { all: true, family: 4 })).map((a) => a.address);
  const answers = await Promise.all(
    addresses.map(async (address) => {
      try {
        const res = await fetch(`http://${address}:${echoUrl.port || 80}/`, {
          signal: AbortSignal.timeout(3000),
        });
        return { address, ...(await res.json()) };
      } catch (err) {
        return { address, error: err.message };
      }
    }),
  );
  return { host: echoUrl.hostname, answers };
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
    await record("visit");
    return [200, { visits, postgres: rows[0] }];
  },
  "GET /notes": async (req) => [
    200,
    await listNotes(new URL(req.url, "http://x").searchParams.get("body")),
  ],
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
    await record("job", String(rows[0].id));
    return [202, rows[0]];
  },
  "GET /jobs": async () => {
    const { rows } = await db.query(
      "SELECT id, input, output, worker, created_at, done_at FROM jobs ORDER BY id DESC LIMIT 20",
    );
    return [200, { queued: await cache.lLen("jobs"), jobs: rows }];
  },
  // Events in ClickHouse: counts by kind, the latest few, and with
  // ?detail= how many have that detail.
  "GET /events": async (req) => {
    const detail = new URL(req.url, "http://x").searchParams.get("detail");
    const [kinds, recent, matching] = await Promise.all([
      clickhouseRows("SELECT kind, count() AS count FROM events GROUP BY kind ORDER BY kind"),
      clickhouseRows("SELECT at, kind, detail, node FROM events ORDER BY at DESC LIMIT 10"),
      detail === null
        ? null
        : clickhouseRows("SELECT count() AS count FROM events WHERE detail = {detail:String}", {
            detail,
          }),
    ]);
    const total = kinds.reduce((sum, row) => sum + Number(row.count), 0);
    return [
      200,
      {
        total,
        kinds: kinds.map((row) => ({ kind: row.kind, count: Number(row.count) })),
        recent,
        ...(matching && { matching: Number(matching[0].count) }),
      },
    ];
  },
  "POST /events": async (req) => {
    const { kind, detail } = await readJson(req);
    if (typeof kind !== "string" || !kind.trim()) {
      return [400, { error: 'send JSON like {"kind": "e2e", "detail": "run 1"}' }];
    }
    await record(kind.trim(), typeof detail === "string" ? detail : "");
    return [201, { kind: kind.trim(), detail: detail ?? "" }];
  },
  "GET /echo": async () => [200, await echo()],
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
  // /uploads/* belongs to the uploads service.
  if (path === "/uploads" || path.startsWith("/uploads/")) {
    return forward(req, res, uploadsUrl, req.url.slice("/uploads".length) || "/");
  }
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
