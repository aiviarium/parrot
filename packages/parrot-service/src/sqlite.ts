// The store on disk: one SQLite database, values in the interface's own encoding. Writes made in one tick
// go to the database in one transaction at the end of it, and only the last write of a row counts, so text
// streaming in costs one write per chunk of the CLI's output, not one per delta. Values are encoded when the
// tick's writes are made, as they are at that moment. Writes stay queued until their transaction commits:
// one that fails, such as for a database another process holds locked, is reported and tried again.
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { Item, Request, Session, Turn } from "@aiviarium/parrot-api"
import { decodeAs, encodeAs } from "./codec"
import type {
  Store,
  StoredAccount,
  StoredItem,
  StoredProcess,
  StoredQueued,
  StoredRequest,
  StoredRequests,
  StoredTurn,
} from "./store"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS items (
  session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB,
  PRIMARY KEY (session, id)
);
CREATE TABLE IF NOT EXISTS turns (
  session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (session, id)
);
CREATE TABLE IF NOT EXISTS queue (
  session TEXT NOT NULL, item TEXT NOT NULL, position INTEGER NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (session, item)
);
CREATE TABLE IF NOT EXISTS requests (
  session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (session, id)
);
CREATE TABLE IF NOT EXISTS pruned (session TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS processes (
  pid INTEGER PRIMARY KEY, identity TEXT NOT NULL, program TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  provider TEXT PRIMARY KEY, principal TEXT NOT NULL, since INTEGER NOT NULL, identity TEXT
);
`

export interface SqliteOptions {
  /** How long a write waits for a lock another connection holds. */
  busyTimeoutMs?: number
  /** How long after a failed write the next try is made. */
  retryMs?: number
  /** Hears of a write that failed, which is tried again. */
  onError?: (error: Error) => void
}

export class SqliteStore implements Store {
  private readonly db: Database
  /** Writes waiting for the end of the tick, by the row they write, in the order they were last made. */
  private readonly pending = new Map<string, () => void>()
  private scheduled = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(
    path: string,
    private readonly options: SqliteOptions = {},
  ) {
    if (path !== ":memory:") {
      // The database holds prompts and code: only the account that runs the service reads it.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      this.db = new Database(path, { create: true })
      chmodSync(path, 0o600)
    } else this.db = new Database(path)
    // Another connection, such as a backup, holds the lock for a moment: wait for it instead of failing.
    this.db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5_000)};`)
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
    this.db.exec(SCHEMA)
    // A database from before the identity of an account was kept has the table without its column.
    if (
      !this.db
        .query<{ name: string }, []>("PRAGMA table_info(accounts)")
        .all()
        .some((c) => c.name === "identity")
    )
      this.db.exec("ALTER TABLE accounts ADD COLUMN identity TEXT")
  }

  sessions(): Session[] {
    this.flush()
    return this.db
      .query<{ data: Uint8Array }, []>("SELECT data FROM sessions")
      .all()
      .map((r) => decodeAs<Session>("Session", r.data))
  }

  putSession(s: Session) {
    // Encoded here, so a value that doesn't fit its type fails the writer, not a flush with others' writes.
    const data = encodeAs("Session", s)
    this.write(`s\0${s.id}`, () =>
      this.db.run(
        "INSERT INTO sessions (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
        [s.id, data],
      ),
    )
  }

  removeSession(id: string) {
    this.write(`s\0${id}`, () => {
      this.db.run("DELETE FROM sessions WHERE id = ?", [id])
      this.db.run("DELETE FROM items WHERE session = ?", [id])
      this.db.run("DELETE FROM turns WHERE session = ?", [id])
      this.db.run("DELETE FROM queue WHERE session = ?", [id])
      this.db.run("DELETE FROM requests WHERE session = ?", [id])
      this.db.run("DELETE FROM pruned WHERE session = ?", [id])
    })
  }

  items(session: string): StoredItem[] {
    this.flush()
    // An upsert keeps a row's rowid, so rowid order is the order the items started in.
    return this.db
      .query<{ id: string; seq: number; data: Uint8Array | null }, [string]>(
        "SELECT id, seq, data FROM items WHERE session = ? ORDER BY rowid",
      )
      .all(session)
      .map((r) => (r.data ? { item: decodeAs<Item>("Item", r.data) } : { removed: r.id, seq: r.seq }))
  }

  putItem(item: Item) {
    // Encoded here, so a value that doesn't fit its type fails the writer, not a flush with others' writes.
    const data = encodeAs("Item", item)
    this.write(`i\0${item.session}\0${item.id}`, () =>
      this.db.run(
        "INSERT INTO items (session, id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = excluded.data",
        [item.session, item.id, item.seq, data],
      ),
    )
  }

  removeItem(session: string, id: string, seq: number) {
    this.write(`i\0${session}\0${id}`, () =>
      this.db.run(
        "INSERT INTO items (session, id, seq, data) VALUES (?, ?, ?, NULL) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = NULL",
        [session, id, seq],
      ),
    )
  }

  turns(session: string): StoredTurn[] {
    this.flush()
    return this.db
      .query<{ seq: number; data: Uint8Array }, [string]>(
        "SELECT seq, data FROM turns WHERE session = ? ORDER BY rowid",
      )
      .all(session)
      .map((r) => ({ turn: decodeAs<Turn>("Turn", r.data), seq: r.seq }))
  }

  putTurn(turn: Turn, seq: number) {
    // Encoded here, so a value that doesn't fit its type fails the writer, not a flush with others' writes.
    const data = encodeAs("Turn", turn)
    this.write(`t\0${turn.session}\0${turn.id}`, () =>
      this.db.run(
        "INSERT INTO turns (session, id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = excluded.data",
        [turn.session, turn.id, seq, data],
      ),
    )
  }

  queue(session: string): StoredQueued[] {
    this.flush()
    return this.db
      .query<{ item: string; position: number; data: Uint8Array }, [string]>(
        "SELECT item, position, data FROM queue WHERE session = ? ORDER BY position",
      )
      .all(session)
      .map((r) => ({
        item: r.item,
        position: r.position,
        prompt: promptOf(decodeAs<PromptRecord>("Prompt", r.data)),
      }))
  }

  putQueued(session: string, queued: StoredQueued) {
    // Encoded here, so a value that doesn't fit its type fails the writer, not a flush with others' writes.
    const data = encodeAs("Prompt", queued.prompt)
    this.write(`q\0${session}\0${queued.item}`, () =>
      this.db.run(
        "INSERT INTO queue (session, item, position, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, item) DO UPDATE SET position = excluded.position, data = excluded.data",
        [session, queued.item, queued.position, data],
      ),
    )
  }

  removeQueued(session: string, item: string) {
    this.write(`q\0${session}\0${item}`, () =>
      this.db.run("DELETE FROM queue WHERE session = ? AND item = ?", [session, item]),
    )
  }

  requests(session: string): StoredRequests {
    this.flush()
    const requests = this.db
      .query<{ seq: number; data: Uint8Array }, [string]>(
        "SELECT seq, data FROM requests WHERE session = ? ORDER BY seq",
      )
      .all(session)
      .map((r): StoredRequest => ({ request: decodeAs<Request>("Request", r.data), seq: r.seq }))
    const pruned = this.db
      .query<{ seq: number }, [string]>("SELECT seq FROM pruned WHERE session = ?")
      .get(session)
    return { requests, prunedSeq: pruned?.seq ?? 0 }
  }

  putRequest(request: Request, seq: number) {
    // Encoded here, so a value that doesn't fit its type fails the writer, not a flush with others' writes.
    const data = encodeAs("Request", request)
    this.write(`r\0${request.session}\0${request.id}`, () =>
      this.db.run(
        "INSERT INTO requests (session, id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = excluded.data",
        [request.session, request.id, seq, data],
      ),
    )
  }

  pruneRequests(session: string, ids: string[], prunedSeq: number) {
    for (const id of ids)
      this.write(`r\0${session}\0${id}`, () =>
        this.db.run("DELETE FROM requests WHERE session = ? AND id = ?", [session, id]),
      )
    this.write(`p\0${session}`, () =>
      this.db.run(
        "INSERT INTO pruned (session, seq) VALUES (?, ?) ON CONFLICT (session) DO UPDATE SET seq = excluded.seq",
        [session, prunedSeq],
      ),
    )
  }

  processes(): StoredProcess[] {
    this.flush()
    return this.db.query<StoredProcess, []>("SELECT pid, identity, program FROM processes ORDER BY pid").all()
  }

  putProcess(process: StoredProcess) {
    this.write(`c\0${process.pid}`, () =>
      this.db.run(
        "INSERT INTO processes (pid, identity, program) VALUES (?, ?, ?) ON CONFLICT (pid) DO UPDATE SET identity = excluded.identity, program = excluded.program",
        [process.pid, process.identity, process.program],
      ),
    )
    // A CLI can outlive a crash that comes before the end of the tick, so this is written now.
    this.flush()
  }

  removeProcess(pid: number) {
    this.write(`c\0${pid}`, () => this.db.run("DELETE FROM processes WHERE pid = ?", [pid]))
  }

  accounts(): StoredAccount[] {
    this.flush()
    return this.db
      .query<{ provider: string; principal: string; since: number; identity: string | null }, []>(
        "SELECT provider, principal, since, identity FROM accounts ORDER BY provider",
      )
      .all()
      .map((a) => ({
        provider: a.provider,
        principal: a.principal,
        since: new Date(a.since),
        ...(a.identity ? { identity: a.identity } : {}),
      }))
  }

  putAccount(account: StoredAccount) {
    this.write(`a\0${account.provider}`, () =>
      this.db.run(
        "INSERT INTO accounts (provider, principal, since, identity) VALUES (?, ?, ?, ?) ON CONFLICT (provider) DO UPDATE SET principal = excluded.principal, since = excluded.since, identity = excluded.identity",
        [account.provider, account.principal, account.since.getTime(), account.identity ?? null],
      ),
    )
    // Who may use an account is not left to the next tick.
    this.flush()
  }

  removeAccount(provider: string) {
    this.write(`a\0${provider}`, () => this.db.run("DELETE FROM accounts WHERE provider = ?", [provider]))
  }

  close() {
    this.closed = true
    clearTimeout(this.retry)
    try {
      this.flush()
    } finally {
      this.db.close()
    }
  }

  /** Writes what is queued, in one transaction. A transaction that fails leaves everything queued. */
  flush() {
    if (!this.pending.size) return
    const batch = [...this.pending.values()]
    this.db.transaction(() => {
      for (const w of batch) w()
    })()
    // Only a committed transaction forgets its writes.
    this.pending.clear()
  }

  private write(key: string, w: () => void) {
    // A later write of a row goes after every write made before it, such as a session's removal after
    // its items.
    this.pending.delete(key)
    this.pending.set(key, w)
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      this.tryFlush()
    })
  }

  /** Flushes where nobody is waiting for the result: a failure is reported and tried again later. */
  private tryFlush() {
    try {
      this.flush()
    } catch (e) {
      this.options.onError?.(e instanceof Error ? e : new Error(String(e)))
      if (this.closed || this.retry) return
      this.retry = setTimeout(() => {
        this.retry = undefined
        this.tryFlush()
      }, this.options.retryMs ?? 1_000)
      this.retry.unref?.()
    }
  }
}

/** A queued prompt as the interface encodes it, which leaves out what a prompt of the queue never has. */
interface PromptRecord {
  text: string
  attachments?: { name: string; contentType: string; data: Uint8Array }[]
  context?: { uri: string; title?: string; text: string }[]
}

const promptOf = (r: PromptRecord) => ({
  text: r.text,
  attachments: (r.attachments ?? []).map((a) => ({ name: a.name, contentType: a.contentType, data: a.data })),
  context: (r.context ?? []).map((c) => ({
    uri: c.uri,
    ...(c.title ? { title: c.title } : {}),
    text: c.text,
  })),
})
