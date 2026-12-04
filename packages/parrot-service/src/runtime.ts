// The runtime: every session of this service, the providers that run them and the watchers of the list.
// It is the whole of parrot.agents without Sparrow: the facet only translates calls and errors, so tests and
// other hosts can drive it directly.
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import type {
  AnswerInput,
  AttachInput,
  ConfigureInput,
  Discovered,
  DiscoverQuery,
  Event,
  HistoryQuery,
  ItemPage,
  ItemRef,
  ListEvent,
  PromptInput,
  PromptResult,
  Request,
  RequestQuery,
  Session,
  SessionQuery,
  StartInput,
  WatchInput,
  Workspace,
} from "@aiviarium/parrot-api"
import { Channel } from "./channel"
import { notFound, ParrotError } from "./errors"
import { newId } from "./ids"
import type { Provider, ProviderInfo } from "./provider"
import { messageOf, SessionRuntime, titleOf, WATCH_BACKLOG } from "./session"
import type { Store } from "./store"
import { workspaceOf } from "./workspace"

export interface RuntimeOptions {
  providers: Provider[]
  store: Store
  now?: () => Date
  log?: (message: string) => void
  /** What git says about a folder; tests replace it. */
  workspace?: (path: string) => Promise<Workspace>
}

interface ListWatcher {
  query: SessionQuery
  channel: Channel<ListEvent>
  /** The sessions it was told of, which it must hear about when they stop matching. */
  listed: Set<string>
}

export class Runtime {
  private readonly providers: Map<string, Provider>
  private readonly sessions = new Map<string, SessionRuntime>()
  private readonly listWatchers = new Set<ListWatcher>()
  private readonly store: Store
  private readonly now: () => Date
  private readonly log: (message: string) => void
  private readonly workspace: (path: string) => Promise<Workspace>

  constructor(o: RuntimeOptions) {
    this.providers = new Map(o.providers.map((p) => [p.id, p]))
    this.store = o.store
    this.now = o.now ?? (() => new Date())
    this.log = o.log ?? (() => {})
    this.workspace = o.workspace ?? workspaceOf
    for (const info of this.store.sessions()) {
      const provider = this.providers.get(info.provider)
      if (!provider) {
        this.log(`session ${info.id} belongs to provider ${info.provider}, which this service does not run`)
        continue
      }
      const s = this.make(info, provider)
      s.restored()
      this.sessions.set(info.id, s)
    }
  }

  // ── providers ──

  async listProviders(): Promise<ProviderInfo[]> {
    return Promise.all(
      [...this.providers.values()].map((p) =>
        p.info().catch(
          (e): ProviderInfo => ({
            id: p.id,
            label: p.id,
            status: "error",
            detail: messageOf(e),
            features: [],
            models: [],
            efforts: [],
            modes: [],
            commands: [],
          }),
        ),
      ),
    )
  }

  private provider(id: string): Provider {
    const p = this.providers.get(id)
    if (!p)
      throw new ParrotError(
        "not_found",
        `provider ${id} does not exist; Providers.list names those there are`,
      )
    return p
  }

  // ── sessions ──

  list(q: SessionQuery): Session[] {
    const out = [...this.sessions.values()].map((s) => s.info).filter((s) => matches(q, s))
    out.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    return (q.limit ? out.slice(0, q.limit) : out).map((s) => structuredClone(s))
  }

  get(id: string): Session {
    return this.session(id).snapshot()
  }

  async start(input: StartInput, principal: string): Promise<Session> {
    const provider = this.provider(input.provider)
    const info = await provider.info()
    if (info.status !== "ready")
      throw new ParrotError(
        "failed_precondition",
        `${info.label} is ${info.status}${info.detail ? `: ${info.detail}` : ""}`,
      )
    await mustBeFolder(input.cwd)
    const now = this.now()
    const s = this.make(
      {
        id: newId("s"),
        provider: provider.id,
        title: input.title ?? (input.prompt ? titleOf(input.prompt.text) : ""),
        workspace: await this.workspace(input.cwd),
        state: "stopped",
        origin: "parrot",
        ...pick(input, info),
        labels: { ...input.labels },
        options: { ...input.options },
        createdAt: now,
        updatedAt: now,
        ...(principal ? { createdBy: principal } : {}),
        ...(input.parent ? { parent: input.parent } : {}),
        queued: 0,
        queuePaused: false,
        requests: 0,
        live: false,
        following: false,
        seq: 0,
      },
      provider,
    )
    // A session exists once its CLI runs, so a CLI that fails to start leaves nothing behind.
    try {
      await s.ensureBinding()
    } catch (e) {
      this.store.removeSession(s.id)
      throw e
    }
    this.sessions.set(s.id, s)
    this.listed(s)
    if (input.prompt) await s.prompt(input.prompt, "auto")
    return s.snapshot()
  }

  async prompt(input: PromptInput): Promise<PromptResult> {
    return this.session(input.session).prompt(input.prompt, input.delivery ?? "auto")
  }

  async interrupt(id: string): Promise<void> {
    await this.session(id).interrupt()
  }

  async configure(input: ConfigureInput): Promise<Session> {
    return this.session(input.session).configure(input)
  }

  async stop(id: string): Promise<Session> {
    return this.session(id).stop()
  }

  async remove(id: string): Promise<void> {
    const s = this.session(id)
    await s.stop()
    this.sessions.delete(id)
    this.store.removeSession(id)
    s.endWatchers()
    for (const w of this.listWatchers)
      if (w.listed.delete(id)) w.channel.push({ variant: "removed", value: id })
  }

  history(q: HistoryQuery): ItemPage {
    return this.session(q.session).history(q.before, q.limit)
  }

  watch(input: WatchInput, signal: AbortSignal): AsyncIterable<Event> {
    return this.session(input.session).watch(input.after, signal)
  }

  watchList(query: SessionQuery, signal: AbortSignal): AsyncIterable<ListEvent> {
    const sessions = this.list({ ...query, limit: undefined })
    const listed = new Set(sessions.map((s) => s.id))
    const w: ListWatcher = {
      query,
      listed,
      channel: new Channel(WATCH_BACKLOG + sessions.length + 1, () => this.listWatchers.delete(w)),
    }
    for (const s of sessions) w.channel.push({ variant: "session", value: s })
    w.channel.push({ variant: "synced", value: null })
    this.listWatchers.add(w)
    if (signal.aborted) w.channel.end()
    else signal.addEventListener("abort", () => w.channel.end(), { once: true })
    return w.channel
  }

  async unqueue(ref: ItemRef): Promise<void> {
    await this.session(ref.session).unqueue(ref.item)
  }

  async discover(q: DiscoverQuery): Promise<Discovered[]> {
    const providers = q.provider ? [this.provider(q.provider)] : [...this.providers.values()]
    const attached = new Map<string, string>()
    for (const s of this.sessions.values())
      if (s.info.native) attached.set(`${s.info.provider}\0${s.info.native.id}`, s.id)
    const found: Discovered[] = []
    for (const p of providers) {
      if (!p.discover) continue
      const recs = await p.discover({
        ...(q.under ? { under: q.under } : {}),
        ...(q.limit ? { limit: q.limit } : {}),
      })
      for (const r of recs) {
        const session = attached.get(`${p.id}\0${r.native.id}`)
        found.push({ provider: p.id, ...r, ...(session ? { session } : {}) })
      }
    }
    found.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    return q.limit ? found.slice(0, q.limit) : found
  }

  async attach(input: AttachInput, principal: string): Promise<Session> {
    const provider = this.provider(input.provider)
    const info = await provider.info()
    if (!provider.open || !info.features.includes("attach"))
      throw new ParrotError("unimplemented", `${info.label} cannot attach sessions`)
    const follow = info.features.includes("follow")
    for (const s of this.sessions.values())
      if (s.info.provider === provider.id && s.info.native?.id === input.native) {
        if (!s.live && !s.following) await s.open(follow)
        return s.snapshot()
      }
    const now = this.now()
    const s = this.make(
      {
        id: newId("s"),
        provider: provider.id,
        title: input.title ?? "",
        workspace: { path: "", worktree: false },
        state: "stopped",
        origin: "external",
        native: { id: input.native },
        labels: { ...input.labels },
        options: {},
        createdAt: now,
        updatedAt: now,
        ...(principal ? { createdBy: principal } : {}),
        queued: 0,
        queuePaused: false,
        requests: 0,
        live: false,
        following: false,
        seq: 0,
      },
      provider,
    )
    // Like a started one, an attached session is listed once its history is read.
    try {
      const rec = await s.open(follow)
      s.update({
        title: input.title ?? rec.title,
        workspace: await this.workspace(rec.cwd),
        native: rec.native,
      })
    } catch (e) {
      await s.stop()
      this.store.removeSession(s.id)
      throw e instanceof ParrotError
        ? e
        : new ParrotError("not_found", `${info.label} has no session ${input.native}: ${messageOf(e)}`)
    }
    this.sessions.set(s.id, s)
    this.listed(s)
    return s.snapshot()
  }

  // ── requests ──

  requests(q: RequestQuery): Request[] {
    const sessions = q.session ? [this.session(q.session)] : [...this.sessions.values()]
    return sessions.flatMap((s) => s.openRequests())
  }

  async answer(input: AnswerInput, principal: string): Promise<Request> {
    return this.session(input.session).answer(input, principal)
  }

  /** Stops every CLI and ends every watcher. */
  async close() {
    await Promise.all([...this.sessions.values()].map((s) => s.close()))
    for (const w of this.listWatchers) w.channel.end()
    this.store.close()
  }

  // ── inside ──

  private session(id: string): SessionRuntime {
    const s = this.sessions.get(id)
    if (!s) throw notFound(`session ${id}`)
    return s
  }

  private make(info: Session, provider: Provider): SessionRuntime {
    return new SessionRuntime(info, {
      provider,
      store: this.store,
      now: this.now,
      log: this.log,
      workspace: this.workspace,
      listed: (s) => this.listed(s),
    })
  }

  /** Tells list watchers that a session changed. A session not yet registered is not listed. */
  private listed(s: SessionRuntime) {
    if (this.sessions.get(s.id) !== s) return
    for (const w of this.listWatchers) {
      if (matches(w.query, s.info)) {
        w.listed.add(s.id)
        w.channel.push({ variant: "session", value: s.snapshot() })
      } else if (w.listed.delete(s.id)) w.channel.push({ variant: "removed", value: s.id })
    }
  }
}

function matches(q: SessionQuery, s: Session): boolean {
  if (q.provider && s.provider !== q.provider) return false
  if (q.under && !within(s.workspace.path, q.under)) return false
  if (q.root && s.workspace.root !== q.root) return false
  for (const [k, v] of Object.entries(q.labels ?? {})) if (s.labels[k] !== v) return false
  if (q.states?.length && !q.states.includes(s.state)) return false
  return true
}

function within(path: string, folder: string) {
  const f = folder.endsWith("/") ? folder.slice(0, -1) : folder
  return path === f || path.startsWith(`${f}/`)
}

async function mustBeFolder(path: string) {
  if (!isAbsolute(path)) throw new ParrotError("invalid_argument", `cwd ${path} is not an absolute path`)
  const st = await stat(path).catch(() => undefined)
  if (!st?.isDirectory()) throw new ParrotError("invalid_argument", `cwd ${path} is not a folder`)
}

/** The model, effort and mode a session starts with: those asked for, else the provider's defaults. */
function pick(input: StartInput, info: ProviderInfo) {
  const model = input.model ?? info.defaultModel
  const effort = input.effort ?? info.defaultEffort
  const mode = input.mode ?? info.defaultMode
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}) }
}
