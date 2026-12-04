// What the tests share: a runtime on the fake provider, folders that clean up after themselves, and a
// client-side model of a session that applies watch events as a client would and waits, with a deadline,
// for what a test expects.
import { afterEach } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Event, Item, Request, Session, Turn } from "@aiviarium/parrot-api"
import type { Provider } from "../src/provider"
import { type FakeOptions, FakeProvider } from "../src/providers/fake"
import { Runtime } from "../src/runtime"
import { MemoryStore, type Store } from "../src/store"

/** How long a test waits for anything before it fails. */
export const DEADLINE_MS = 5_000

const folders: string[] = []
const runtimes: Runtime[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.close()))
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true })
})

/** A new empty folder, removed after the test. */
export function folder(): string {
  const f = realpathSync(mkdtempSync(join(tmpdir(), "parrot-test-")))
  folders.push(f)
  return f
}

export function setup(o: { fake?: FakeOptions; store?: Store } = {}) {
  const fake = new FakeProvider(o.fake)
  return { fake, ...runtimeWith([fake], o.store) }
}

/** A runtime on the given providers, closed after the test, and a folder to work in. */
export function runtimeWith(providers: Provider[], store: Store = new MemoryStore()) {
  const runtime = new Runtime({ providers, store, workspace: async (path) => ({ path, worktree: false }) })
  runtimes.push(runtime)
  return { runtime, cwd: folder() }
}

/** Rejects when the promise takes longer than the deadline. */
export function within<T>(p: Promise<T>, what: string, ms = DEADLINE_MS): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)
    }),
  ])
}

/** A session as a client sees it from its watch events. */
export class Model {
  session: Session | undefined
  readonly items = new Map<string, Item>()
  readonly turns = new Map<string, Turn>()
  readonly requests = new Map<string, Request>()
  readonly events: Event[] = []
  synced = false
  lastSeq = 0
  private readonly it: AsyncIterator<Event>
  private ended: Error | true | undefined
  private pending: Promise<IteratorResult<Event>> | undefined

  constructor(stream: AsyncIterable<Event>) {
    this.it = stream[Symbol.asyncIterator]()
  }

  apply(e: Event) {
    this.events.push(e)
    if (e.seq) this.lastSeq = Math.max(this.lastSeq, e.seq)
    const b = e.body
    switch (b.variant) {
      case "session":
        this.session = b.value
        break
      case "item":
        this.items.set(b.value.id, b.value)
        break
      case "delta": {
        const it = this.items.get(b.value.item)!
        const v = it.body.value as Record<string, string>
        this.items.set(it.id, {
          ...it,
          body: {
            ...it.body,
            value: { ...v, [b.value.field]: (v[b.value.field] ?? "") + b.value.text },
          } as Item["body"],
        })
        break
      }
      case "removed":
        this.items.delete(b.value)
        break
      case "turn":
        this.turns.set(b.value.id, b.value)
        break
      case "request":
        this.requests.set(b.value.id, b.value)
        break
      case "synced":
        this.synced = true
        break
      case "reset":
        this.items.clear()
        this.turns.clear()
        this.requests.clear()
        break
    }
  }

  /** Applies events until the condition holds. */
  async until(cond: (m: this) => boolean, what: string): Promise<this> {
    const deadline = Date.now() + DEADLINE_MS
    while (!cond(this)) {
      if (this.ended)
        throw new Error(
          `the watch ended before ${what}: ${this.ended === true ? "done" : this.ended.message}`,
        )
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timed out waiting for ${what}`)
      this.pending ??= this.it.next()
      const r = await within(this.pending, what, left).catch((e: Error) => {
        if (e.message.startsWith("timed out")) throw e
        this.ended = e
        return undefined
      })
      this.pending = undefined
      if (!r) continue
      if (r.done) this.ended = true
      else this.apply(r.value)
    }
    return this
  }

  /** Waits until the watch ends, and returns the error it ended with, if any. */
  async end(): Promise<Error | undefined> {
    await this.until((m) => !!m.ended, "the watch to end")
    return this.ended === true ? undefined : this.ended
  }

  stop() {
    void this.it.return?.()
  }

  get list(): Item[] {
    return [...this.items.values()]
  }

  /** The items of one kind, in the order they started. */
  of<K extends Item["body"]["variant"]>(kind: K) {
    return this.list.filter((i) => i.body.variant === kind)
  }

  texts(kind: "assistant" | "user" = "assistant"): string[] {
    return this.of(kind).map((i) => (i.body.value as { text: string }).text)
  }

  turnList(): Turn[] {
    return [...this.turns.values()]
  }

  open(): Request[] {
    return [...this.requests.values()].filter((r) => r.status === "open")
  }
}

/** Watches a session of the runtime from the start. */
export function watch(runtime: Runtime, session: string, after?: number) {
  const ac = new AbortController()
  const m = new Model(runtime.watch({ session, ...(after !== undefined ? { after } : {}) }, ac.signal))
  return Object.assign(m, { abort: () => ac.abort() })
}

/**
 * At least n turns have ended, and the session waits for a prompt. The watch must have synced too: a session
 * that was idle before the watch began sends its turns before its items.
 */
export const idleAfter = (n: number) => (m: Model) =>
  m.synced && m.turnList().filter((t) => t.status !== "running").length >= n && m.session?.state === "idle"
