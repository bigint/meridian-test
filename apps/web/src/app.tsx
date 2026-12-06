import { type FormEvent, useCallback, useEffect, useState } from "react";

type Check = { ok: boolean; ms?: number; error?: string };
type Health = { ok: boolean; postgres: Check; redis: Check };
type Info = { service: string | null; project: string | null; commit: string | null };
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
          {info?.project ?? "local"} / {info?.service ?? "api"}
          {info?.commit && ` · ${info.commit.slice(0, 7)}`}
        </p>
      </header>
      <HealthPanel />
      <VisitsPanel />
      <NotesPanel />
    </main>
  );
};
