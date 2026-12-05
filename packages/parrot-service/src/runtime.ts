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
  EditInput,
  Event,
  HistoryQuery,
  ItemPage,
  ItemRef,
  ListEvent,
  MoveInput,
  PromptInput,
  PromptResult,
  Request,
  RequestQuery,
  Session,
  SessionQuery,
  SignInAnswer,
  SignInEvent,
  SignInInput,
  StartInput,
  WatchInput,
  Workspace,
} from "@aiviarium/parrot-api"
import { Capacity } from "./capacity"
import { Channel } from "./channel"
import { reap, recordProcesses } from "./cli-process"
import { notFound, ParrotError } from "./errors"
import { newId } from "./ids"
import type { Provider, ProviderInfo } from "./provider"
import { acceptedBy, messageOf, SessionRuntime, titleOf, WATCH_BACKLOG } from "./session"
import type { SignInFlow, SignInStepInfo } from "./signin"
import type { Store, StoredAccount } from "./store"
import { workspaceOf } from "./workspace"

export interface RuntimeOptions {
  providers: Provider[]
  store: Store
  now?: () => Date
  log?: (message: string) => void
  /** What git says about a folder; tests replace it. */
  workspace?: (path: string) => Promise<Workspace>
  /** How long a CLI a crash left behind has to end before it is killed. */
  reapGraceMs?: number
  /**
   * How many turns run at once on one provider's account: a number for every provider, or one for each provider
   * by id, with `default` for the rest. DEFAULT_MAX_TURNS when it is not given. The rest wait in line.
   */
  maxTurns?: number | ({ default?: number } & Record<string, number>)
}

interface ListWatcher {
  query: SessionQuery
  channel: Channel<ListEvent>
  /** The sessions it was told of, which it must hear about when they stop matching. */
  listed: Set<string>
}

/** A sign-in that is going on: what cancels it, and the steps that wait for a pasted code. */
interface ActiveSignIn {
  abort: AbortController
  pending: Map<string, (code: string) => void>
}

/** How many steps a sign-in may have waiting for a client that reads slowly. */
const SIGN_IN_BACKLOG = 32

export class Runtime {
  private readonly signingIn = new Map<string, ActiveSignIn>()
  private readonly providers: Map<string, Provider>
  private readonly sessions = new Map<string, SessionRuntime>()
  /** Who signed in to the account of each provider's CLI. */
  private readonly owners = new Map<string, StoredAccount>()
  private readonly listWatchers = new Set<ListWatcher>()
  private readonly store: Store
  private readonly capacity: Capacity
  private readonly now: () => Date
  private readonly log: (message: string) => void
  private readonly workspace: (path: string) => Promise<Workspace>
  private readonly release: () => void
  /** Resolves when the CLIs a crashed service left behind are gone. */
  readonly reaped: Promise<void>

  constructor(o: RuntimeOptions) {
    this.providers = new Map(o.providers.map((p) => [p.id, p]))
    this.store = o.store
    const caps = typeof o.maxTurns === "number" ? { default: o.maxTurns } : (o.maxTurns ?? {})
    const { default: fallback, ...limits } = caps
    for (const n of [fallback, ...Object.values(limits)])
      if (n !== undefined && (!Number.isInteger(n) || n < 1))
        throw new Error("maxTurns takes a whole number of at least 1")
    this.capacity = new Capacity(fallback, limits)
    this.now = o.now ?? (() => new Date())
    this.log = o.log ?? (() => {})
    this.workspace = o.workspace ?? workspaceOf
    // A CLI that outlived a crash would use quota and ports with nobody to hear it.
    const stale = reap(this.store.processes(), o.reapGraceMs)
    for (const p of stale.ended)
      this.log(`ended ${p.program} (pid ${p.pid}), a CLI that the service started before it stopped`)
    for (const p of this.store.processes()) this.store.removeProcess(p.pid)
    this.reaped = stale.done
    for (const a of this.store.accounts()) this.owners.set(a.provider, a)
    this.release = recordProcesses({
      started: (p) => this.guarded("recording a CLI", () => this.store.putProcess(p)),
      ended: (pid) => this.guarded("forgetting a CLI", () => this.store.removeProcess(pid)),
    })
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
        this.described(p).catch(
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

  /**
   * Whether the CLI runs on an account of a person. A credential that the service can't tell is taken as an
   * account, as the interface says, when the provider signs in and is ready: an unknown credential of a CLI that
   * signs in is a plan, never an API key. A provider with no sign-in has none.
   */
  private isAccount(provider: Provider, info: ProviderInfo): boolean {
    if (info.credential) return info.credential === "account"
    return !!provider.signIn && info.status === "ready"
  }

  /** A provider's info, with the owner of the account it is signed in with. */
  private async described(provider: Provider): Promise<ProviderInfo> {
    const info = await provider.info()
    const owner = await this.ownerOf(provider, info)
    return owner ? { ...info, owner: owner.principal } : info
  }

  /**
   * Who owns the account the CLI is signed in with now. The record is bound to the identity the CLI's own status
   * reported when the owner signed in: when the status reports another, someone signed the CLI in again outside
   * the service, and the account is nobody's until a manager signs in through the service.
   */
  private async ownerOf(provider: Provider, info: ProviderInfo): Promise<StoredAccount | undefined> {
    if (!this.isAccount(provider, info)) return undefined
    const record = this.owners.get(provider.id)
    if (!record) return undefined
    if (record.identity) {
      const now = await provider.identity?.().catch(() => undefined)
      if (now !== undefined && now !== record.identity) return undefined
    }
    return record
  }

  /**
   * Refuses a caller that is not the owner of the account the provider's CLI is signed in with. An API key is
   * shared by everyone with use. A call with no principal is the host's own, as over a pipe, and is not held to
   * an owner. An account the service did not see signed in to has no owner, so nobody but a call of the host's
   * own may run on it until a manager signs in again through the service.
   */
  private async mustOwn(provider: Provider, principal: string): Promise<void> {
    if (!principal) return
    const info = await provider.info()
    if (!this.isAccount(provider, info)) return
    const owner = (await this.ownerOf(provider, info))?.principal
    if (owner === principal) return
    throw new ParrotError(
      "permission_denied",
      owner
        ? `${info.label} on this machine is signed in to the subscription of ${owner}, and a subscription is for the person it belongs to: ask a manager to set up an API key, and use that`
        : `${info.label} on this machine is signed in to a subscription that nobody signed in to through this service${this.owners.has(provider.id) ? ", or that someone signed in to again outside it" : ""}, so it can't tell whose it is: ask a manager to sign out and sign in again, or to set up an API key, and use that`,
    )
  }

  /**
   * What an unattended session may run on: an API key. On a subscription it takes the owner's explicit choice,
   * and a provider whose terms give a subscription to automation. Answers who made the choice, when one was made.
   */
  private mustBeUnattendedSafely(
    provider: Provider,
    info: ProviderInfo,
    input: StartInput,
    principal: string,
  ): string | undefined {
    if (!input.unattended) {
      if (input.accountChosen)
        throw new ParrotError(
          "invalid_argument",
          "accountChosen goes with unattended, which this start lacks",
        )
      return undefined
    }
    if (!this.isAccount(provider, info)) return undefined
    if (!input.accountChosen)
      throw new ParrotError(
        "failed_precondition",
        `${info.label} is signed in to a subscription, and unattended sessions run on API keys: set up an API key, or have the account's owner choose to run this one on the subscription where its terms allow that`,
      )
    if (info.automation !== "accountWithConsent")
      throw new ParrotError(
        "failed_precondition",
        `The terms of ${info.label}'s provider don't give a subscription to unattended work: use an API key`,
      )
    return principal
  }

  /**
   * What a session may go on with: the account's owner runs it, and an unattended session that began on an API
   * key does not move to a subscription that someone signed in to since.
   */
  private async mayRun(s: SessionRuntime, principal: string): Promise<void> {
    const provider = this.provider(s.info.provider)
    await this.mustOwn(provider, principal)
    if (s.info.unattended && s.info.accountChosenBy === undefined) {
      const info = await provider.info()
      if (this.isAccount(provider, info))
        throw new ParrotError(
          "failed_precondition",
          `This unattended session runs on API keys, and ${info.label} is now signed in to a subscription: set up an API key again, or start a new session with the owner's choice`,
        )
    }
  }

  /** Records who finished a sign-in, or forgets the owner when the CLI no longer has an account. */
  private async own(provider: Provider, info: ProviderInfo, principal: string) {
    // Prompts queued on the account of the last owner are not sent on the new owner's: the owner sends them on.
    const last = this.owners.get(provider.id)?.principal
    if (last && last !== principal) this.pauseQueues(provider.id)
    // An unattended session that runs on API keys must not go on a subscription that appeared under it.
    if (this.isAccount(provider, info))
      for (const s of this.sessions.values())
        if (s.info.provider === provider.id && s.info.unattended && s.info.accountChosenBy === undefined)
          s.pauseQueue()
    if (info.status === "ready" && this.isAccount(provider, info) && principal) {
      const identity = await provider.identity?.().catch(() => undefined)
      const account = {
        provider: provider.id,
        principal,
        since: this.now(),
        ...(identity ? { identity } : {}),
      }
      this.owners.set(provider.id, account)
      this.guarded("recording an account", () => this.store.putAccount(account))
    } else this.disown(provider.id)
  }

  private pauseQueues(provider: string) {
    for (const s of this.sessions.values()) if (s.info.provider === provider) s.pauseQueue()
  }

  private disown(id: string) {
    if (!this.owners.has(id)) return
    this.pauseQueues(id)
    if (this.owners.delete(id)) this.guarded("forgetting an account", () => this.store.removeAccount(id))
  }

  // ── signing in ──

  /**
   * Signs in to a provider's CLI and tells what the person has to do, step by step, until it ends with the
   * provider as it is then. A second sign-in to the same provider replaces the first.
   */
  signIn(input: SignInInput, signal: AbortSignal, principal = ""): AsyncIterable<SignInEvent> {
    const provider = this.provider(input.provider)
    if (!provider.signIn)
      throw new ParrotError(
        "failed_precondition",
        `${provider.id} has no sign-in through this service: sign in with its own CLI as the account the service runs as`,
      )
    this.signingIn.get(provider.id)?.abort.abort()
    const channel = new Channel<SignInEvent>(SIGN_IN_BACKLOG)
    const active: ActiveSignIn = { abort: new AbortController(), pending: new Map() }
    this.signingIn.set(provider.id, active)
    const stop = () => active.abort.abort()
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    const step = (info: SignInStepInfo, expectsCode: boolean) => {
      const id = newId("g")
      channel.push({
        variant: "step",
        value: {
          id,
          auth: {
            text: info.text,
            ...(info.url ? { url: info.url } : {}),
            ...(info.code ? { code: info.code } : {}),
          },
          expectsCode,
          ...(info.secret ? { secret: true } : {}),
        },
      })
      return id
    }
    const flow: SignInFlow = {
      show: (info) => void step(info, false),
      ask: (info) =>
        new Promise<string>((resolve, reject) => {
          const id = step(info, true)
          active.pending.set(id, resolve)
          active.abort.signal.addEventListener("abort", () => reject(new Error("the sign-in ended")), {
            once: true,
          })
        }),
    }
    void (async () => {
      try {
        const methods = (await provider.info()).signInMethods ?? []
        const ids = methods.map((m) => m.id)
        if (methods.length ? !ids.includes(input.method ?? "") : input.method !== undefined)
          throw new ParrotError(
            "failed_precondition",
            methods.length
              ? `${provider.id} signs in in one of these ways, which SignInInput.method names: ${ids.join(", ")}`
              : `${provider.id} has no sign-in method ${input.method}`,
          )
        // Signing in over another person's account takes them signing out first, or a manager saying so.
        const held = await this.described(provider)
        if (held.owner && held.owner !== principal && !input.replace)
          throw new ParrotError(
            "failed_precondition",
            `${held.label} is signed in to the subscription of ${held.owner}: they sign out first, or the sign-in says replace`,
          )
        await provider.signIn!(flow, active.abort.signal, input.method)
        provider.refresh?.()
        const info = await provider.info()
        await this.own(provider, info, principal)
        channel.push({ variant: "finished", value: await this.described(provider) })
        channel.end()
      } catch (e) {
        provider.refresh?.()
        channel.end(
          active.abort.signal.aborted
            ? undefined
            : e instanceof ParrotError
              ? e
              : new ParrotError(
                  "failed_precondition",
                  `signing in to ${provider.id} failed: ${messageOf(e)}`,
                ),
        )
      } finally {
        signal.removeEventListener("abort", stop)
        if (this.signingIn.get(provider.id) === active) this.signingIn.delete(provider.id)
      }
    })()
    return channel
  }

  /** Gives the open step of a sign-in the code a person pasted. */
  async answerSignIn(input: SignInAnswer): Promise<void> {
    const id = this.provider(input.provider).id
    if (!input.code.trim())
      throw new ParrotError("invalid_argument", "a sign-in step takes a code, and this one is empty")
    const resolve = this.signingIn.get(id)?.pending.get(input.step)
    if (!resolve)
      throw new ParrotError(
        "failed_precondition",
        `${input.provider} has no sign-in step ${input.step} waiting for a code`,
      )
    this.signingIn.get(id)!.pending.delete(input.step)
    resolve(input.code.trim())
  }

  /** Signs a provider's CLI out, and answers with the provider as it is then. */
  async signOut(id: string): Promise<ProviderInfo> {
    const provider = this.provider(id)
    if (!provider.signOut)
      throw new ParrotError(
        "failed_precondition",
        `${provider.id} has no sign-out through this service: sign out with its own CLI as the account the service runs as`,
      )
    this.signingIn.get(id)?.abort.abort()
    try {
      await provider.signOut()
    } catch (e) {
      provider.refresh?.()
      throw new ParrotError("failed_precondition", `signing out of ${provider.id} failed: ${messageOf(e)}`)
    }
    provider.refresh?.()
    this.disown(provider.id)
    return this.described(provider)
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

  async start(input: StartInput, principal = ""): Promise<Session> {
    const provider = this.provider(input.provider)
    const info = await provider.info()
    if (info.status !== "ready")
      throw new ParrotError(
        "failed_precondition",
        `${info.label} is ${info.status}${info.detail ? `: ${info.detail}` : ""}`,
      )
    await this.mustOwn(provider, principal)
    const chosenBy = this.mustBeUnattendedSafely(provider, info, input, principal)
    await mustBeFolder(input.cwd)
    // A first prompt the CLI cannot take fails the call before a session is made for it.
    if (input.prompt) acceptedBy(provider, input.prompt)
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
        ...(input.unattended ? { unattended: true } : {}),
        ...(chosenBy !== undefined ? { accountChosenBy: chosenBy } : {}),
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

  async prompt(input: PromptInput, principal = ""): Promise<PromptResult> {
    const s = this.session(input.session)
    await this.mayRun(s, principal)
    return s.prompt(input.prompt, input.delivery ?? "auto")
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
    await s.discard()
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

  async resume(id: string, principal = ""): Promise<Session> {
    const s = this.session(id)
    await this.mayRun(s, principal)
    return s.resume()
  }

  async edit(input: EditInput): Promise<void> {
    await this.session(input.session).edit(input.item, input.prompt)
  }

  async move(input: MoveInput): Promise<void> {
    await this.session(input.session).move(input.item, input.before)
  }

  async promote(ref: ItemRef, principal = ""): Promise<PromptResult> {
    const s = this.session(ref.session)
    await this.mayRun(s, principal)
    return s.promote(ref.item)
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
    // A sign-in's CLI must not outlive the service.
    for (const active of this.signingIn.values()) active.abort.abort()
    await Promise.all([...this.sessions.values()].map((s) => s.close()))
    for (const w of this.listWatchers) w.channel.end()
    this.release()
    this.store.close()
  }

  /** The ledger must not take a failed write for the end of the CLI it writes about. */
  private guarded(what: string, fn: () => void) {
    try {
      fn()
    } catch (e) {
      this.log(`${what} failed: ${messageOf(e)}`)
    }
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
      capacity: this.capacity,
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
