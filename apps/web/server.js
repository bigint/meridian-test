// Serves the built app and sends /api/* to the api service over
// Meridian's private network, so the browser never talks to the API
// directly and needs no CORS.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { extname, join, normalize } from "node:path";

const port = Number(process.env.PORT ?? 8080);
const apiUrl = new URL(process.env.API_URL ?? "http://api.meridian.internal:8080");
const dist = join(import.meta.dirname, "dist");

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

const server = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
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

const shutdown = () => server.close(() => process.exit(0));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(port, () => console.log(`listening on :${port}, api at ${apiUrl.origin}`));
