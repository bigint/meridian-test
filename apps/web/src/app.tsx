import { type FormEvent, useCallback, useEffect, useState } from "react";

type Check = { ok: boolean; ms?: number; error?: string };
type Health = { ok: boolean; postgres: Check; redis: Check };
type Who = {
  service: string | null;
  node: string | null;
  commit: string | null;
  container: string;
  started_at: string;
};
type Info = Who & { project: string | null; version: string | null };
type Job = {
  id: string;
  input: string;
  output: string | null;
  worker: string | null;
  done_at: string | null;
};
type Jobs = { queued: number; jobs: Job[] };
type Files = { dir: string; lines: string[] };
type Live = { tick: number; at: string; web: Who; api?: Who; api_error?: string };
type Visits = { visits: number; postgres: { now: string; version: string } };
type Note = { id: string; body: string; created_at: string };
type Notes = { source: "postgres" | "redis"; notes: Note[] };

const api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const body = await res.json().catch(() => ({}));
  // /health answers 503 with a body worth showing, so only throw when
  // there is nothing useful in it.
  if (!res.ok && !("ok" in body)) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
};

const Spinner = () => <span className="spinner" aria-label="Loading" />;

const Status = ({ name, check }: { name: string; check?: Check }) => (
  <div className="status">
    <span className={`dot ${check ? (check.ok ? "up" : "down") : ""}`} />
    <span className="status-name">{name}</span>
    <span className="muted">
      {!check ? <Spinner /> : check.ok ? `${check.ms} ms` : check.error}
    </span>
  </div>
);

const HealthPanel = () => {
  const [health, setHealth] = useState<Health>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setHealth(await api<Health>("/health"));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <section>
      <h2>Health</h2>
      {error ? (
        <p className="error">API unreachable: {error}</p>
      ) : (
        <>
          <Status name="Postgres" check={health?.postgres} />
          <Status name="Redis" check={health?.redis} />
        </>
      )}
    </section>
  );
};

const VisitsPanel = () => {
  const [visits, setVisits] = useState<Visits>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const hit = async () => {
    setBusy(true);
    try {
      setVisits(await api<Visits>("/visits"));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2>Visits</h2>
      <p className="muted">Counted in Redis; the timestamp comes from Postgres.</p>
      <div className="row">
        <button type="button" onClick={hit} disabled={busy}>
          {busy ? <Spinner /> : "Count a visit"}
        </button>
        {visits && (
          <span>
            <strong>{visits.visits}</strong>
            <span className="muted"> at {new Date(visits.postgres.now).toLocaleTimeString()}</span>
          </span>
        )}
      </div>
      {visits && <p className="muted small">{visits.postgres.version}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
};

const NotesPanel = () => {
  const [notes, setNotes] = useState<Notes>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setNotes(await api<Notes>("/notes"));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    setSaving(true);
    try {
      await api<Note>("/notes", { method: "POST", body: JSON.stringify({ body: draft }) });
      setDraft("");
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <h2>
        Notes
        {notes && <span className="badge">from {notes.source}</span>}
      </h2>
      <form className="row" onSubmit={add}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Write a note"
          maxLength={500}
        />
        <button type="submit" disabled={saving || !draft.trim()}>
          {saving ? <Spinner /> : "Add"}
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      {!notes && !error ? (
        <Spinner />
      ) : notes?.notes.length === 0 ? (
        <p className="muted">No notes yet.</p>
      ) : (
        <ul className="notes">
          {notes?.notes.map((note) => (
            <li key={note.id}>
              <span>{note.body}</span>
              <span className="muted small">{new Date(note.created_at).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="link" onClick={load}>
        Reload
      </button>
    </section>
  );
};

const where = (who?: Who | null) =>
  who ? `${who.node ?? "local"} · ${who.container.slice(0, 12)}` : "…";

// A WebSocket to the web server, which sends the api's details every two
// seconds: it passing through Meridian's proxy is the check.
const LivePanel = () => {
  const [live, setLive] = useState<Live>();
  const [state, setState] = useState("connecting");

  useEffect(() => {
    let socket: WebSocket;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    const open = () => {
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${scheme}://${location.host}/ws`);
      socket.onopen = () => setState("open");
      socket.onmessage = (event) => setLive(JSON.parse(event.data));
      socket.onclose = () => {
        setState("closed, retrying");
        if (!closed) retry = setTimeout(open, 2000);
      };
    };
    open();
    return () => {
      closed = true;
      clearTimeout(retry);
      socket.close();
    };
  }, []);

  return (
    <section>
      <h2>
        Live
        <span className="badge">WebSocket {state}</span>
      </h2>
      {!live ? (
        <Spinner />
      ) : (
        <>
          <p>
            <span className="muted">web on </span>
            {where(live.web)}
          </p>
          <p>
            <span className="muted">api on </span>
            {live.api ? where(live.api) : <span className="error">{live.api_error}</span>}
          </p>
          <p className="muted small">
            message {live.tick} at {new Date(live.at).toLocaleTimeString()}
          </p>
        </>
      )}
    </section>
  );
};

const JobsPanel = () => {
  const [jobs, setJobs] = useState<Jobs>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setJobs(await api<Jobs>("/jobs"));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [load]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    try {
      await api("/jobs", { method: "POST", body: JSON.stringify({ input: draft }) });
      setDraft("");
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <section>
      <h2>
        Jobs
        {jobs && <span className="badge">{jobs.queued} queued</span>}
      </h2>
      <p className="muted">The api queues them in Redis; the worker, which has no domain, does them.</p>
      <form className="row" onSubmit={add}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Text for the worker"
          maxLength={200}
        />
        <button type="submit" disabled={!draft.trim()}>
          Queue
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      <ul className="notes">
        {jobs?.jobs.map((job) => (
          <li key={job.id}>
            <span>
              {job.input} → {job.output ?? <Spinner />}
            </span>
            <span className="muted small">{job.worker ?? "waiting"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
};

const FilesPanel = () => {
  const [files, setFiles] = useState<Files>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      setFiles(await api<Files>("/files"));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    try {
      await api("/files", { method: "POST", body: JSON.stringify({ line: draft }) });
      setDraft("");
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <section>
      <h2>Volume</h2>
      <p className="muted">Lines in a file on the api's volume. They should outlive a redeploy.</p>
      <form className="row" onSubmit={add}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="A line to keep"
          maxLength={200}
        />
        <button type="submit" disabled={!draft.trim()}>
          Save
        </button>
      </form>
      {error && <p className="error">{error}</p>}
      <ul className="notes">
        {files?.lines.map((line, i) => (
          <li key={`${i}-${line}`}>{line}</li>
        ))}
      </ul>
    </section>
  );
};

export const App = () => {
  const [info, setInfo] = useState<Info>();

  useEffect(() => {
    api<Info>("/")
      .then(setInfo)
      .catch(() => {});
  }, []);

  return (
    <main>
      <header>
        <h1>meridian-test</h1>
        <p className="muted small">
          {info?.project ?? "local"} / {info?.service ?? "api"} on {info?.node ?? "local"}
          {info?.commit && ` · ${info.commit.slice(0, 7)}`}
          {info?.version && ` · v${info.version}`}
        </p>
      </header>
      <HealthPanel />
      <VisitsPanel />
      <NotesPanel />
      <LivePanel />
      <JobsPanel />
      <FilesPanel />
    </main>
  );
};
