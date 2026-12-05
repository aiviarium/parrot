// Where the runtime keeps sessions, turns, items, the queue of prompts, requests and the CLIs it started, so a
// restart keeps every session with its history and what was waiting. Reads are synchronous, so a watcher can
// take a snapshot and start listening in the same tick, without missing a change between. The writes of one
// tick are one transaction in a store that has them, so a session's queue, its requests and its sequence
// number never disagree on disk.
import type { Item, Request, Session, Turn } from "@aiviarium/parrot-api"
import type { PromptPayload } from "./provider"

/** An item, or the tombstone of one that was removed. */
export type StoredItem = { item: Item } | { removed: string; seq: number }

export interface StoredTurn {
  turn: Turn
  /** The sequence number of the turn's last change. */
  seq: number
}

/** A prompt that waits in a session's queue. */
export interface StoredQueued {
  item: string
  /** Where it is in the queue: the smallest first. A prompt that goes to the front takes a smaller one. */
  position: number
  prompt: PromptPayload
}

export interface StoredRequest {
  request: Request
  /** The sequence number of the request's last change. */
  seq: number
}

export interface StoredRequests {
  requests: StoredRequest[]
  /** The highest sequence number of a request that was dropped, so a watcher behind it can be reset. */
  prunedSeq: number
}

/** A CLI the service started and has not seen end. */
export interface StoredProcess {
  pid: number
  /** What tells this process from a later one with the same pid: its start time. */
  identity: string
  /** The program, without arguments. */
  program: string
}

/** Who signed in to the account a provider's CLI is signed in with. */
export interface StoredAccount {
  provider: string
  /** The principal that finished the sign-in. */
  principal: string
  since: Date
  /**
   * A digest of the account identity the CLI's own status reported at the sign-in, when it reports one. The
   * account counts as nobody's once the status reports another.
   */
  identity?: string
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
  /** A session's queued prompts, the first to run first. */
  queue(session: string): StoredQueued[]
  putQueued(session: string, queued: StoredQueued): void
  removeQueued(session: string, item: string): void
  requests(session: string): StoredRequests
  putRequest(request: Request, seq: number): void
  /** Forgets requests, and remembers the highest sequence number dropped so far, which only grows. */
  pruneRequests(session: string, ids: string[], prunedSeq: number): void
  processes(): StoredProcess[]
  /** Records a CLI. A store that keeps anything has written it when this returns, as the CLI may outlive a crash. */
  putProcess(process: StoredProcess): void
  removeProcess(pid: number): void
  /** The accounts that people signed in to through the service, one for each provider. */
  accounts(): StoredAccount[]
  putAccount(account: StoredAccount): void
  removeAccount(provider: string): void
  close(): void
}

/** A store in memory, for tests and for a service that keeps nothing. */
export class MemoryStore implements Store {
  private readonly all = new Map<string, Session>()
  private readonly itemsBy = new Map<string, Map<string, StoredItem>>()
  private readonly turnsBy = new Map<string, Map<string, StoredTurn>>()
  private readonly queueBy = new Map<string, Map<string, StoredQueued>>()
  private readonly requestsBy = new Map<string, Map<string, StoredRequest>>()
  private readonly prunedBy = new Map<string, number>()
  private readonly running = new Map<number, StoredProcess>()
  private readonly owned = new Map<string, StoredAccount>()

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
    this.queueBy.delete(id)
    this.requestsBy.delete(id)
    this.prunedBy.delete(id)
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
  queue(session: string) {
    return [...(this.queueBy.get(session)?.values() ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((x) => structuredClone(x))
  }
  putQueued(session: string, queued: StoredQueued) {
    this.of(this.queueBy, session).set(queued.item, structuredClone(queued))
  }
  removeQueued(session: string, item: string) {
    this.queueBy.get(session)?.delete(item)
  }
  requests(session: string) {
    return {
      requests: [...(this.requestsBy.get(session)?.values() ?? [])]
        .sort((a, b) => a.seq - b.seq)
        .map((x) => structuredClone(x)),
      prunedSeq: this.prunedBy.get(session) ?? 0,
    }
  }
  putRequest(request: Request, seq: number) {
    this.of(this.requestsBy, request.session).set(request.id, { request: structuredClone(request), seq })
  }
  pruneRequests(session: string, ids: string[], prunedSeq: number) {
    for (const id of ids) this.requestsBy.get(session)?.delete(id)
    this.prunedBy.set(session, prunedSeq)
  }
  processes() {
    return [...this.running.values()].map((x) => ({ ...x }))
  }
  putProcess(process: StoredProcess) {
    this.running.set(process.pid, { ...process })
  }
  removeProcess(pid: number) {
    this.running.delete(pid)
  }
  accounts() {
    return [...this.owned.values()].map((a) => ({ ...a }))
  }
  putAccount(account: StoredAccount) {
    this.owned.set(account.provider, { ...account })
  }
  removeAccount(provider: string) {
    this.owned.delete(provider)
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
