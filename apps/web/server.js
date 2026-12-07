// Serves the built app and sends /api/* to the api service over
// Meridian's private network, so the browser never talks to the API
// directly and needs no CORS.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { hostname } from "node:os";
import { extname, join, normalize } from "node:path";

const port = Number(process.env.PORT ?? 8080);
const apiUrl = new URL(process.env.API_URL ?? "http://api.meridian.internal:8080");
const dist = join(import.meta.dirname, "dist");
const startedAt = new Date().toISOString();

const whoami = () => ({
  service: process.env.MERIDIAN_SERVICE_NAME ?? null,
  node: process.env.MERIDIAN_NODE_NAME ?? null,
  commit: process.env.MERIDIAN_GIT_COMMIT_SHA ?? null,
  container: hostname(),
  started_at: startedAt,
});

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

const proxy = (req, res) => {
  const upstream = request(
    {
      protocol: apiUrl.protocol,
      hostname: apiUrl.hostname,
      port: apiUrl.port,
      method: req.method,
      path: req.url.replace(/^\/api/, "") || "/",
      headers: { ...req.headers, host: apiUrl.host },
      timeout: 10_000,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
  upstream.on("error", (err) => {
    console.error(`api ${req.method} ${req.url}:`, err.message);
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `api unreachable: ${err.message}` }));
  });
  req.pipe(upstream);
};

const file = async (pathname) => {
  const path = normalize(join(dist, pathname));
  if (!path.startsWith(`${dist}/`)) return null;
  try {
    const info = await stat(path);
    return info.isFile() ? path : null;
  } catch {
    return null;
  }
};

const serve = async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  // Anything that isn't a built file gets the app, which has one page.
  const path = (await file(decodeURIComponent(pathname))) ?? join(dist, "index.html");
  const immutable = pathname.startsWith("/assets/");
  res.writeHead(200, {
    "content-type": types[extname(path)] ?? "application/octet-stream",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  createReadStream(path).pipe(res);
};

// A WebSocket at /ws that sends the api's visit count every two seconds,
// to check upgrades pass through Meridian's proxy. Only the server sends,
// so it never reads frames: a text frame is 0x81, then the length.
const frame = (text) => {
  const body = Buffer.from(text);
  const head =
    body.length < 126
      ? Buffer.from([0x81, body.length])
      : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
};

const visits = async () => {
  try {
    const res = await fetch(new URL("/whoami", apiUrl), { signal: AbortSignal.timeout(2000) });
    return { api: await res.json() };
  } catch (err) {
    return { api_error: err.message };
  }
};

const upgrade = (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (req.url !== "/ws" || !key) return socket.destroy();
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let tick = 0;
  const send = async () => {
    tick++;
    socket.write(frame(JSON.stringify({ tick, web: whoami(), at: new Date().toISOString(), ...(await visits()) })));
  };
  send();
  const timer = setInterval(send, 2000);
  socket.on("data", (data) => {
    // 0x88 is a close frame from the browser.
    if ((data[0] & 0x0f) === 0x8) socket.end();
  });
  socket.on("close", () => clearInterval(timer));
  socket.on("error", () => clearInterval(timer));
};

const server = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  if (req.url === "/whoami") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(whoami(), null, 2));
  }
  if (req.url === "/api" || req.url.startsWith("/api/")) return proxy(req, res);
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    return res.end();
  }
  serve(req, res).catch((err) => {
    console.error(err);
    res.destroy();
  });
});

server.on("upgrade", upgrade);

const shutdown = () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // Open WebSockets would hold the close forever.
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(port, () => console.log(`listening on :${port}, api at ${apiUrl.origin}`));
