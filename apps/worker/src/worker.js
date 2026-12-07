// Takes job ids off the Redis list "jobs", which the api fills, and writes
// each result back to Postgres. It has no domain: only its health check
// answers on PORT.
import { createServer } from "node:http";
import { hostname } from "node:os";
import pg from "pg";
import { createClient } from "redis";

const port = Number(process.env.PORT ?? 8080);
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

if (!databaseUrl || !redisUrl) {
  console.error("DATABASE_URL and REDIS_URL must be set");
  process.exit(1);
}

const name = process.env.MERIDIAN_NODE_NAME ?? hostname();
const db = new pg.Pool({ connectionString: databaseUrl, max: 2 });
db.on("error", (err) => console.error("postgres:", err.message));

const queue = createClient({
  url: redisUrl,
  socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 5000) },
});
queue.on("error", (err) => console.error("redis:", err.message));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let done = 0;
let stopping = false;

const work = async (id) => {
  const { rows } = await db.query("SELECT input FROM jobs WHERE id = $1", [id]);
  if (!rows[0]) return;
  const output = [...rows[0].input].reverse().join("").toUpperCase();
  await db.query("UPDATE jobs SET output = $2, worker = $3, done_at = now() WHERE id = $1", [
    id,
    output,
    name,
  ]);
  done++;
  console.log(`job ${id} done`);
};

const loop = async () => {
  while (!stopping) {
    try {
      const item = await queue.brPop("jobs", 5);
      if (item) await work(item.element);
    } catch (err) {
      console.error("job:", err.message);
      await sleep(1000);
    }
  }
};

const server = createServer((req, res) => {
  res.writeHead(req.url === "/healthz" ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify({ worker: name, done, redis: queue.isReady }));
});

const shutdown = () => {
  stopping = true;
  server.close(async () => {
    await Promise.allSettled([db.end(), queue.quit()]);
    process.exit(0);
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(port, () => console.log(`worker listening on :${port} on ${name}`));
await queue.connect().catch((err) => console.error("redis connect:", err.message));
loop();
