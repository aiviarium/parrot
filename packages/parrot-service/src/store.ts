// Where the runtime keeps sessions, turns and items, so a restart keeps every session and its history.
// Requests are not kept: they belong to a running CLI, and a restart ends it. Reads are synchronous, so a
// watcher can take a snapshot and start listening in the same tick, without missing a change between.
import type { Item, Session, Turn } from "@aiviarium/parrot-api"

/** An item, or the tombstone of one that was removed. */
export type StoredItem = { item: Item } | { removed: string; seq: number }

export interface StoredTurn {
  turn: Turn
  /** The sequence number of the turn's last change. */
  seq: number
}

export interface Store {
  sessions(): Session[]
  putSession(session: Session): void
  /** Forgets a session, its turns and its items. */
  removeSession(id: string): void
  /** A session's items and tombstones, in the order the items started. */
  items(session: string): StoredItem[]
  putItem(item: Item): void
  removeItem(session: string, id: string, seq: number): void
  turns(session: string): StoredTurn[]
  putTurn(turn: Turn, seq: number): void
  close(): void
}

/** A store in memory, for tests and for a service that keeps nothing. */
export class MemoryStore implements Store {
  private readonly all = new Map<string, Session>()
  private readonly itemsBy = new Map<string, Map<string, StoredItem>>()
  private readonly turnsBy = new Map<string, Map<string, StoredTurn>>()

  sessions() {
    return [...this.all.values()].map((s) => structuredClone(s))
  }
  putSession(s: Session) {
    this.all.set(s.id, structuredClone(s))
  }
  removeSession(id: string) {
    this.all.delete(id)
    this.itemsBy.delete(id)
    this.turnsBy.delete(id)
  }
  items(session: string) {
    return [...(this.itemsBy.get(session)?.values() ?? [])].map((x) => structuredClone(x))
  }
  putItem(item: Item) {
    this.of(this.itemsBy, item.session).set(item.id, { item: structuredClone(item) })
  }
  removeItem(session: string, id: string, seq: number) {
    this.of(this.itemsBy, session).set(id, { removed: id, seq })
  }
  turns(session: string) {
    return [...(this.turnsBy.get(session)?.values() ?? [])].map((x) => structuredClone(x))
  }
  putTurn(turn: Turn, seq: number) {
    this.of(this.turnsBy, turn.session).set(turn.id, { turn: structuredClone(turn), seq })
  }
  close() {}

  private of<V>(m: Map<string, Map<string, V>>, session: string): Map<string, V> {
    let x = m.get(session)
    if (!x) {
      x = new Map()
      m.set(session, x)
    }
    return x
  }
}
