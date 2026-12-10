// Checks a deployed meridian-test end to end, through its public domains:
// pnpm e2e. Each run leaves a marker in every service with a volume and
// keeps it in .e2e.json; the next run, after a redeploy, checks the
// markers are still there.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const web = new URL(process.env.E2E_WEB ?? "https://meridian-test.yoginth.com");
const apiDomain = new URL(process.env.E2E_API ?? "https://meridian-test-api.yoginth.com");
const stateFile = join(import.meta.dirname, "..", ".e2e.json");
const run = `e2e-${new Date().toISOString().replace(/[:.]/g, "-")}`;

const states = JSON.parse(await readFile(stateFile, "utf8").catch(() => "{}"));
const before = states[web.origin];
const after = { run };
let failed = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const step = async (name, fn) => {
  try {
    const note = await fn();
    console.log(`✓ ${name}${note ? `: ${note}` : ""}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${name}: ${err.message}`);
  }
};

const expect = (ok, message) => {
  if (!ok) throw new Error(message);
};

const call = async (base, path, { method = "GET", json, body, headers } = {}) => {
  const res = await fetch(new URL(path, base), {
    method,
    headers: json ? { "content-type": "application/json" } : headers,
    body: json ? JSON.stringify(json) : body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data };
};

const api = (path, init) => call(web, `/api${path}`, init);

const ok = async (base, path, init) => {
  const res = await call(base, path, init);
  expect(res.status < 300, `${path} answered ${res.status}: ${JSON.stringify(res.data).slice(0, 200)}`);
  return res.data;
};

const checks = (health) =>
  ["postgres", "pgbouncer", "redis"]
    .map((name) => `${name} ${health[name]?.ok ? `${health[name].ms} ms` : `down (${health[name]?.error})`}`)
    .join(", ");

console.log(`meridian-test e2e, run ${run}`);
console.log(`web ${web.origin}, api ${apiDomain.origin}`);
console.log(before ? `earlier run ${before.run}` : "no earlier run: the volume checks start next time");
console.log();

await step("web page loads", async () => {
  const res = await call(web, "/");
  expect(res.status === 200, `answered ${res.status}`);
  expect(String(res.data).includes('id="root"'), "no app in the page");
});

await step("web health", async () => {
  await ok(web, "/healthz");
});

await step("api health on its own domain", async () => {
  const res = await call(apiDomain, "/health");
  expect(res.status === 200, `answered ${res.status}: ${checks(res.data)}`);
  return checks(res.data);
});

await step("api health through web", async () => {
  const res = await api("/health");
  expect(res.status === 200, `answered ${res.status}: ${checks(res.data)}`);
});

await step("visits count up in Redis", async () => {
  const first = await ok(web, "/api/visits");
  const second = await ok(web, "/api/visits");
  expect(second.visits > first.visits, `went from ${first.visits} to ${second.visits}`);
  after.visits = second.visits;
  if (before?.visits) {
    expect(second.visits > before.visits, `${second.visits} now, ${before.visits} last run: Redis lost its data`);
  }
  return `${second.visits}`;
});

await step("notes save to Postgres", async () => {
  await ok(web, "/api/notes", { method: "POST", json: { body: run } });
  const { notes } = await ok(web, `/api/notes?body=${encodeURIComponent(run)}`);
  expect(notes.length === 1, "the new note isn't there");
  after.note = run;
});

if (before?.note) {
  await step("last run's note is still in Postgres", async () => {
    const { notes } = await ok(web, `/api/notes?body=${encodeURIComponent(before.note)}`);
    expect(notes.length > 0, `no note "${before.note}": Postgres lost its data`);
  });
}

await step("the worker does a queued job", async () => {
  const job = await ok(web, "/api/jobs", { method: "POST", json: { input: run } });
  const want = [...run].reverse().join("").toUpperCase();
  for (let i = 0; i < 30; i++) {
    const { jobs } = await ok(web, "/api/jobs");
    const done = jobs.find((row) => String(row.id) === String(job.id));
    if (done?.output) {
      expect(done.output === want, `wrong output ${done.output}`);
      return `by ${done.worker}`;
    }
    await sleep(1000);
  }
  throw new Error(`job ${job.id} not done after 30 s`);
});

await step("replicas in other regions get the note", async () => {
  for (let i = 0; i < 15; i++) {
    const { replicas } = await ok(web, `/api/replicas?body=${encodeURIComponent(run)}`);
    expect(replicas.length > 0, "no replicas: set REPLICA_URLS on the api");
    const broken = replicas.filter((replica) => replica.error);
    expect(broken.length === 0, broken.map((replica) => `${replica.host}: ${replica.error}`).join(", "));
    const primary = replicas.filter((replica) => !replica.replica);
    expect(primary.length === 0, `${primary.map((replica) => replica.host).join(", ")} is no replica`);
    if (replicas.every((replica) => replica.matching === 1)) {
      return replicas.map((replica) => `${replica.host} on ${replica.node}`).join(", ");
    }
    await sleep(1000);
  }
  throw new Error("the note didn't reach every replica in 15 s");
});

if (before?.note) {
  await step("last run's note is still on every replica", async () => {
    const { replicas } = await ok(web, `/api/replicas?body=${encodeURIComponent(before.note)}`);
    const lost = replicas.filter((replica) => !(replica.matching > 0));
    expect(
      lost.length === 0,
      `no note "${before.note}" on ${lost.map((replica) => replica.host).join(", ")}: lost its data`,
    );
  });
}

await step("a line saves to the api's volume", async () => {
  await ok(web, "/api/files", { method: "POST", json: { line: run } });
  const { lines } = await ok(web, "/api/files");
  expect(lines.includes(run), "the new line isn't there");
  after.line = run;
});

if (before?.line) {
  await step("last run's line is still on the api's volume", async () => {
    const { lines } = await ok(web, "/api/files");
    expect(lines.includes(before.line), `no line "${before.line}": the volume lost its data`);
  });
}

await step("a file uploads to the uploads service", async () => {
  const name = `${run}.txt`;
  const body = `uploaded by ${run}\n`;
  await ok(web, `/api/uploads/files/${name}`, {
    method: "PUT",
    body,
    headers: { "content-type": "application/octet-stream" },
  });
  const back = await ok(web, `/api/uploads/files/${name}`);
  expect(back === body, "the file came back different");
  after.upload = name;
});

if (before?.upload) {
  await step("last run's file is still on the uploads volume", async () => {
    const { files } = await ok(web, "/api/uploads/files");
    expect(
      files.some((file) => file.name === before.upload),
      `no file ${before.upload}: the volume lost its data`,
    );
  });
}

await step("echo answers from every node", async () => {
  const { answers } = await ok(web, "/api/echo");
  const broken = answers.filter((answer) => answer.error);
  expect(answers.length > 0, "its private name has no addresses");
  expect(broken.length === 0, broken.map((answer) => `${answer.address}: ${answer.error}`).join(", "));
  expect(answers.every((answer) => answer.start_command), "a copy didn't get the start command");
  const nodes = new Set(answers.map((answer) => answer.node));
  expect(nodes.size > 1, `only on ${[...nodes].join("")}: run it on two or more nodes`);
  return [...nodes].sort().join(", ");
});

await step("WebSocket through the proxy", async () => {
  const scheme = web.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${scheme}//${web.host}/ws`);
  const message = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no message in 10 s")), 10_000);
    socket.onmessage = (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(event.data));
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error("couldn't connect"));
    };
  });
  socket.close();
  expect(message.api, `api unreachable from web: ${message.api_error}`);
  return `web on ${message.web.node ?? "local"}, api on ${message.api.node ?? "local"}`;
});

states[web.origin] = { ...before, ...after };
await writeFile(stateFile, `${JSON.stringify(states, null, 2)}\n`);

console.log();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
