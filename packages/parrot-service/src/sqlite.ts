// The store on disk: one SQLite database, values in the interface's own encoding. Writes made in one tick
// go to the database in one transaction at the end of it, and only the last write of a row counts, so text
// streaming in costs one write per chunk of the CLI's output, not one per delta. Values are encoded when the
// tick's writes are made, as they are at that moment.
import { Database } from "bun:sqlite"
import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { Item, Session, Turn } from "@aiviarium/parrot-api"
import { decodeAs, encodeAs } from "./codec"
import type { Store, StoredItem, StoredTurn } from "./store"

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
`

export class SqliteStore implements Store {
  private readonly db: Database
  /** Writes waiting for the end of the tick, by the row they write, in the order they were last made. */
  private readonly pending = new Map<string, () => void>()
  private scheduled = false

  constructor(path: string) {
    if (path !== ":memory:") {
      // The database holds prompts and code: only the account that runs the service reads it.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      this.db = new Database(path, { create: true })
      chmodSync(path, 0o600)
    } else this.db = new Database(path)
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
    this.db.exec(SCHEMA)
  }

  sessions(): Session[] {
    this.flush()
    return this.db
      .query<{ data: Uint8Array }, []>("SELECT data FROM sessions")
      .all()
      .map((r) => decodeAs<Session>("Session", r.data))
  }

  putSession(s: Session) {
    this.write(`s\0${s.id}`, () =>
      this.db.run(
        "INSERT INTO sessions (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
        [s.id, encodeAs("Session", s)],
      ),
    )
  }

  removeSession(id: string) {
    this.write(`s\0${id}`, () => {
      this.db.run("DELETE FROM sessions WHERE id = ?", [id])
      this.db.run("DELETE FROM items WHERE session = ?", [id])
      this.db.run("DELETE FROM turns WHERE session = ?", [id])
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
    this.write(`i\0${item.session}\0${item.id}`, () =>
      this.db.run(
        "INSERT INTO items (session, id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = excluded.data",
        [item.session, item.id, item.seq, encodeAs("Item", item)],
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
    this.write(`t\0${turn.session}\0${turn.id}`, () =>
      this.db.run(
        "INSERT INTO turns (session, id, seq, data) VALUES (?, ?, ?, ?) ON CONFLICT (session, id) DO UPDATE SET seq = excluded.seq, data = excluded.data",
        [turn.session, turn.id, seq, encodeAs("Turn", turn)],
      ),
    )
  }

  close() {
    this.flush()
    this.db.close()
  }

  /** Writes what the current tick queued, in one transaction. */
  flush() {
    if (!this.pending.size) return
    const batch = [...this.pending.values()]
    this.pending.clear()
    this.db.transaction(() => {
      for (const w of batch) w()
    })()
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
      this.flush()
    })
  }
}
