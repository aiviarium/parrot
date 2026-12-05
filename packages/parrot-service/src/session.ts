// One session: its turns, items, queue and requests, the CLI that runs it, and the watchers that follow it.
//
// Every change gets the next sequence number of the session and goes to the store and to every watcher as
// an event. A watcher that comes back with the last number it saw gets what changed since, read from the
// sequence numbers the store keeps with each item and turn, so there is no event log to keep or trim.
//
// Control calls (prompt, interrupt, configure, stop, unqueue, answer) run one at a time, in the order they
// came, and change the session only once the CLI has taken what they send. What the CLI reports arrives
// through a sink tied to one run of it, and is dropped once that run is over.
import type {
  Answer,
  AnswerInput,
  Delivery,
  Event,
  EventBody,
  Item,
  ItemBody,
  ItemPage,
  NativeRef,
  Prompt,
  PromptResult,
  Request,
  RequestBody,
  Session,
  Source,
  Turn,
  Usage,
  Workspace,
} from "@aiviarium/parrot-api"
import type { Capacity, Waiter } from "./capacity"
import { Channel } from "./channel"
import { ParrotError } from "./errors"
import { newId } from "./ids"
import type { Binding, PromptPayload, Provider, Recorded, Settings, Sink, TurnEnd } from "./provider"
import type { Store } from "./store"

/** The longest tool or command output an item keeps. */
export const OUTPUT_MAX = 64 * 1024
/** How many live events a watcher may fall behind before it is ended. */
export const WATCH_BACKLOG = 10_000
const HISTORY_PAGE = 200
/** How many answered or cancelled requests a session keeps, for watchers that come back after a gap. */
export const REQUESTS_KEPT = 32

export interface SessionContext {
  provider: Provider
  /** How many turns run at once on the provider's account. */
  capacity: Capacity
  store: Store
  now(): Date
  log(message: string): void
  workspace(path: string): Promise<Workspace>
  /** The session's listing changed: list watchers hear of it. */
  listed(session: SessionRuntime): void
}

interface Queued {
  item: string
  payload: PromptPayload
  /** Where the store keeps it in the queue, the smallest first. */
  position: number
}

type Tombstone = { removed: string; seq: number }
type Entry = Item | Tombstone
const isItem = (e: Entry | undefined): e is Item => !!e && "body" in e

export class SessionRuntime implements Waiter {
  private entries: Map<string, Entry> | undefined
  private turns: Map<string, { turn: Turn; seq: number }> | undefined
  private current: Turn | undefined
  private readonly queue: Queued[] = []
  private readonly requests = new Map<string, { request: Request; seq: number }>()
  private binding: Binding | undefined
  private starting = false
  private startingBinding: Promise<Binding> | undefined
  /** Bumped whenever a run of the CLI or of a transcript reader ends, so their late reports are dropped. */
  private run = 0
  private follow: AbortController | undefined
  private stopping = false
  private lost = false
  /** The session was removed: nothing it still has in flight may write it back or announce it. */
  private removed = false
  /** The session holds one of the account's turns: it began a turn the service cap counts. */
  private held = false
  /** The highest sequence number of a request that was pruned, which a watcher behind it cannot be sent. */
  private prunedSeq = 0
  private readonly watchers = new Set<Channel<Event>>()
  private chain: Promise<unknown> = Promise.resolve()
  /** The session as last announced, without the fields that change with every event. */
  private announced = ""

  constructor(
    public info: Session,
    private readonly ctx: SessionContext,
  ) {
    this.announced = this.digest()
  }

  get id() {
    return this.info.id
  }

  /** The session as it is now, a copy no later change touches. */
  snapshot(): Session {
    return structuredClone(this.info)
  }

  // ── control ──

  prompt(prompt: Prompt, delivery: Delivery | number = "auto"): Promise<PromptResult> {
    return this.serial(async () => {
      this.load()
      if (this.follow) this.stopFollowing()
      const payload = acceptedBy(this.ctx.provider, prompt)
      const id = newId("u")
      const body = (state: "queued" | "sent" | "steered"): ItemBody => ({
        variant: "user",
        value: {
          text: prompt.text,
          attachments: payload.attachments.map((a) => ({
            name: a.name,
            contentType: a.contentType,
            size: a.data.byteLength,
          })),
          context: payload.context,
          state,
        },
      })
      if (!this.info.title) this.info.title = titleOf(prompt.text)

      if (!this.current) {
        if (this.queue.length) {
          // The queue was paused by an interrupt: the prompt joins its end, and the queue goes on.
          this.putItem(id, body("queued"), { source: "runtime", turn: null })
          this.enqueue(id, payload, false)
          this.info.queuePaused = false
          this.refresh()
          await this.startNext()
          return { item: id, delivered: "queued" }
        }
        if (!this.takeTurn()) {
          // The account runs as many turns as it may: the prompt waits for one, in line with the others.
          this.putItem(id, body("queued"), { source: "runtime", turn: null })
          this.enqueue(id, payload, false)
          this.refresh()
          return { item: id, delivered: "queued" }
        }
        const turn = this.beginTurn(id)
        this.putItem(id, body("sent"), { source: "runtime", turn: turn.id })
        await this.send(payload)
        return { item: id, delivered: "started", turn: turn.id }
      }

      const steers = (await this.features()).includes("steer")
      if (delivery === "steer" || (delivery === "auto" && steers && this.binding)) {
        if (!steers)
          throw new ParrotError("unimplemented", `${this.info.provider} cannot steer a running turn`)
        if (!this.binding) throw new ParrotError("failed_precondition", "the turn runs outside Parrot")
        const turn = this.current.id
        // The prompt shows as steered only once the CLI has taken it.
        await this.binding.steer(payload)
        this.putItem(id, body("steered"), { source: "runtime", turn })
        return { item: id, delivered: "steered", turn }
      }
      if (delivery === "interrupt") await this.canInterrupt()
      this.putItem(id, body("queued"), { source: "runtime", turn: null })
      if (delivery === "interrupt") {
        this.enqueue(id, payload, true)
        this.info.queuePaused = false
        this.refresh()
        try {
          await this.interruptTurn()
        } catch (e) {
          // The prompt was refused with the interrupt, so it is not waiting for a turn that won't end.
          this.dequeue(id)
          this.removeItem(id)
          this.refresh()
          throw e
        }
      } else {
        this.enqueue(id, payload, false)
        this.refresh()
      }
      return { item: id, delivered: "queued" }
    })
  }

  /** Holds what waits in the queue until a person sends it on, as an interrupt does. */
  pauseQueue() {
    if (!this.queue.length || this.info.queuePaused) return
    this.info.queuePaused = true
    this.refresh()
  }

  interrupt(): Promise<void> {
    return this.serial(async () => {
      if (!this.current) return
      await this.canInterrupt()
      const paused = this.info.queuePaused
      if (this.queue.length) this.info.queuePaused = true
      this.refresh()
      try {
        await this.interruptTurn()
      } catch (e) {
        this.info.queuePaused = paused
        this.refresh()
        throw e
      }
    })
  }

  configure(change: {
    title?: string
    model?: string
    effort?: string
    mode?: string
    labels?: Record<string, string>
  }): Promise<Session> {
    return this.serial(async () => {
      const settings: Settings = {}
      for (const k of ["model", "effort", "mode"] as const) {
        const v = change[k]
        if (v !== undefined && v !== this.info[k]) settings[k] = v
      }
      // Nothing changes if the CLI refuses the settings.
      if (this.binding && Object.keys(settings).length) await this.binding.configure(settings)
      Object.assign(this.info, settings)
      if (change.title !== undefined) this.info.title = change.title
      if (change.labels) this.info.labels = { ...change.labels }
      this.refresh()
      return this.snapshot()
    })
  }

  stop(): Promise<Session> {
    return this.serial(async () => {
      await this.end()
      return this.snapshot()
    })
  }

  /**
   * Ends the session for good: stops its CLI, then leaves a tombstone, so what is still in flight, such as
   * a refresh of the workspace, cannot write the session back or announce it, and calls queued behind this
   * one find it gone.
   */
  discard(): Promise<void> {
    return this.serial(async () => {
      await this.end()
      this.removed = true
      this.queue.length = 0
    })
  }

  private async end() {
    // What waits is for a person to send on, not for a CLI that was stopped to start again by itself.
    if (this.queue.length) this.info.queuePaused = true
    this.held = false
    this.ctx.capacity.forget(this.info.provider, this)
    if (this.follow) this.stopFollowing()
    // A CLI still starting is dropped as soon as it is up.
    this.run++
    const b = this.binding
    if (b) {
      this.stopping = true
      try {
        await b.close()
      } finally {
        // The binding may end without telling its sink; end what it left the same way.
        if (this.binding === b) this.ended(undefined)
      }
    }
    this.refresh()
  }

  unqueue(item: string): Promise<void> {
    return this.serial(async () => {
      this.load()
      if (!this.dequeue(item)) {
        if (isItem(this.entries!.get(item)))
          throw new ParrotError("failed_precondition", "the prompt was already sent")
        throw new ParrotError("not_found", `item ${item} does not exist`)
      }
      if (!this.queue.length) this.info.queuePaused = false
      this.patchItem(item, { state: "cancelled" })
      this.refresh()
    })
  }

  /** The queued prompt of an item, or why there is none: it was sent, or it never existed. */
  private queuedOf(item: string): Queued {
    this.load()
    const q = this.queue.find((x) => x.item === item)
    if (q) return q
    if (isItem(this.entries!.get(item)))
      throw new ParrotError("failed_precondition", "the prompt was already sent")
    throw new ParrotError("not_found", `item ${item} does not exist`)
  }

  /** Replaces a queued prompt's text, attachments and context. It keeps its place and its item. */
  edit(item: string, prompt: Prompt): Promise<void> {
    return this.serial(async () => {
      const q = this.queuedOf(item)
      const payload = acceptedBy(this.ctx.provider, prompt)
      q.payload = payload
      this.ctx.store.putQueued(this.id, { item, position: q.position, prompt: payload })
      this.patchItem(item, {
        text: prompt.text,
        attachments: payload.attachments.map((a) => ({
          name: a.name,
          contentType: a.contentType,
          size: a.data.byteLength,
        })),
        context: payload.context,
      })
      this.refresh()
    })
  }

  /** Puts a queued prompt before another queued one, or at the end. */
  move(item: string, before?: string): Promise<void> {
    return this.serial(async () => {
      const q = this.queuedOf(item)
      if (before === item) throw new ParrotError("invalid_argument", "a prompt cannot go before itself")
      const rest = this.queue.filter((x) => x !== q)
      let at = rest.length
      if (before !== undefined) {
        at = rest.findIndex((x) => x.item === before)
        if (at < 0) throw new ParrotError("invalid_argument", `item ${before} is not queued`)
      }
      rest.splice(at, 0, q)
      // Positions stay what the store sorts by; only the prompts that changed place are written again.
      const positions = this.queue.map((x) => x.position).sort((a, b) => a - b)
      rest.forEach((x, i) => {
        if (x.position === positions[i]) return
        x.position = positions[i]!
        this.ctx.store.putQueued(this.id, { item: x.item, position: x.position, prompt: x.payload })
      })
      this.queue.splice(0, this.queue.length, ...rest)
      this.refresh()
    })
  }

  /**
   * Sends a queued prompt now. During a turn it joins it as a steer; with none running it starts the next
   * turn ahead of the rest, which stay as they were, paused or not. A prompt the CLI refuses stays queued.
   */
  promote(item: string): Promise<PromptResult> {
    return this.serial(async () => {
      const q = this.queuedOf(item)
      if (!this.current) {
        if (!this.takeTurn()) {
          const { running } = this.ctx.capacity.state(this.info.provider)
          this.refresh()
          throw new ParrotError(
            "resource_exhausted",
            `${running} turns already run on this account: the prompt stays queued and starts when one ends`,
          )
        }
        const { turn, error } = await this.startQueued(q)
        if (error) throw error
        return { item, delivered: "started", turn }
      }
      if (!(await this.features()).includes("steer"))
        throw new ParrotError("unimplemented", `${this.info.provider} cannot steer a running turn`)
      if (!this.binding) throw new ParrotError("failed_precondition", "the turn runs outside Parrot")
      const turn = this.current.id
      // Out of the queue while the CLI takes it, so a turn that ends meanwhile does not start it again.
      this.dequeue(item)
      try {
        await this.binding.steer(q.payload)
      } catch (e) {
        this.queue.push(q)
        this.queue.sort((a, b) => a.position - b.position)
        this.ctx.store.putQueued(this.id, { item, position: q.position, prompt: q.payload })
        throw e
      }
      this.patchItem(item, { state: "steered" }, undefined, turn)
      this.refresh()
      return { item, delivered: "steered", turn }
    })
  }

  /**
   * Runs a paused queue: starts the CLI again when it is not running, as a prompt would. A restart, a stop,
   * an interrupt and a prompt the CLI did not take pause the queue, and this is how a person says to go on.
   */
  resume(): Promise<Session> {
    return this.serial(async () => {
      this.load()
      if (this.follow) this.stopFollowing()
      if (!this.queue.length) throw new ParrotError("failed_precondition", "no prompt waits in the queue")
      if (this.info.queuePaused) {
        this.info.queuePaused = false
        this.refresh()
      }
      const failed = await this.startNext()
      if (failed) throw failed
      return this.snapshot()
    })
  }

  answer(input: AnswerInput, principal: string): Promise<Request> {
    // The first answer wins, and the calls take turns, so a second one finds the request closed.
    return this.serial(async () => {
      const open = this.requests.get(input.request)
      if (!open) throw new ParrotError("not_found", `request ${input.request} does not exist`)
      if (open.request.status !== "open")
        throw new ParrotError("aborted", `request ${input.request} is no longer open`)
      const answer = answerFor(open.request.body, input)
      const binding = this.binding
      if (!binding) throw new ParrotError("failed_precondition", "the CLI that asked runs outside Parrot")
      // A CLI that does not take the answer leaves the request open, to be answered again.
      try {
        await binding.answer(input.request, answer)
      } catch (e) {
        if (e instanceof ParrotError) throw e
        throw new ParrotError("failed_precondition", `the CLI did not take the answer: ${messageOf(e)}`)
      }
      // The turn may have ended while the CLI took the answer, which closed the request.
      const now = this.requests.get(input.request)?.request
      if (now?.status !== "open") return structuredClone(now ?? open.request)
      const request: Request = {
        ...now,
        status: "answered",
        answer,
        ...(principal ? { answeredBy: principal } : {}),
      }
      this.putRequest(request)
      this.refresh()
      return structuredClone(request)
    })
  }

  /** Starts the CLI, if it does not run yet. */
  ensureBinding(): Promise<Binding> {
    if (this.binding) return Promise.resolve(this.binding)
    if (this.startingBinding) return this.startingBinding
    const run = ++this.run
    this.starting = true
    this.refresh()
    this.startingBinding = (async () => {
      try {
        const b = await this.ctx.provider.start(
          {
            session: this.id,
            cwd: this.info.workspace.path,
            ...(this.info.model ? { model: this.info.model } : {}),
            ...(this.info.effort ? { effort: this.info.effort } : {}),
            ...(this.info.mode ? { mode: this.info.mode } : {}),
            ...(this.info.native ? { resume: this.info.native } : {}),
            options: { ...this.info.options },
          },
          this.sink(run, "native"),
        )
        if (run !== this.run) {
          await b.close()
          throw new ParrotError("aborted", "the session was stopped while its CLI started")
        }
        this.binding = b
        this.info.live = true
        this.lost = false
        delete this.info.error
        return b
      } catch (e) {
        if (e instanceof ParrotError) throw e
        this.info.error = messageOf(e)
        throw new ParrotError("failed_precondition", `${this.info.provider} did not start: ${messageOf(e)}`)
      } finally {
        this.starting = false
        this.startingBinding = undefined
        this.refresh()
      }
    })()
    return this.startingBinding
  }

  /** Reads the provider's record of the session, and follows it while no CLI of this service runs it. */
  async open(follow: boolean): Promise<Recorded> {
    const provider = this.ctx.provider
    if (!provider.open || !this.info.native)
      throw new ParrotError("unimplemented", `${provider.id} cannot attach`)
    this.load()
    const run = ++this.run
    const ac = new AbortController()
    this.follow = ac
    this.info.following = follow
    try {
      const rec = await provider.open(this.info.native, this.sink(run, "transcript"), {
        follow,
        signal: ac.signal,
      })
      if (!follow) this.follow = undefined
      this.refresh()
      return rec
    } catch (e) {
      this.stopFollowing()
      throw e
    }
  }

  get following() {
    return !!this.follow
  }

  get live() {
    return !!this.binding
  }

  /** Ends the CLI and the transcript reader, for a service that shuts down. */
  async close() {
    await this.stop().catch((e) => this.ctx.log(`session ${this.id}: ${messageOf(e)}`))
    for (const w of this.watchers) w.end()
  }

  /** Ends every watcher, for a session that is removed. */
  endWatchers() {
    for (const w of this.watchers) w.end()
  }

  // ── reading ──

  openRequests(): Request[] {
    return [...this.requests.values()]
      .filter((r) => r.request.status === "open")
      .map((r) => structuredClone(r.request))
  }

  history(before: string | undefined, limit = HISTORY_PAGE): ItemPage {
    this.load()
    const items = [...this.entries!.values()].filter(isItem)
    let end = items.length
    if (before !== undefined) {
      end = items.findIndex((i) => i.id === before)
      if (end < 0) throw new ParrotError("not_found", `item ${before} does not exist`)
    }
    const start = Math.max(0, end - Math.max(1, limit))
    return { items: items.slice(start, end).map((i) => structuredClone(i)), more: start > 0 }
  }

  /**
   * The session's events: what changed after `after`, or everything without it, then synced, then what
   * happens. Everything is read in this call, before it returns, so nothing is missed in between.
   */
  watch(after: number | undefined, signal: AbortSignal): AsyncIterable<Event> {
    this.load()
    const backlog: Event[] = []
    const at = this.ctx.now()
    // A watcher behind a pruned request cannot be told how it ended, so it starts over.
    const reset = after !== undefined && (after > this.info.seq || after < this.prunedSeq)
    const since = after === undefined || reset ? -1 : after
    if (reset) backlog.push({ seq: 0, at, body: { variant: "reset", value: null } })
    if (this.info.seq > since) backlog.push(this.event({ variant: "session", value: this.snapshot() }, at))
    for (const t of this.turns!.values())
      if (t.seq > since)
        backlog.push({ seq: t.seq, at, body: { variant: "turn", value: structuredClone(t.turn) } })
    for (const e of this.entries!.values()) {
      if (isItem(e)) {
        if (e.seq > since)
          backlog.push({ seq: e.seq, at, body: { variant: "item", value: structuredClone(e) } })
      } else if (e.seq > since && since >= 0)
        backlog.push({ seq: e.seq, at, body: { variant: "removed", value: e.removed } })
    }
    for (const r of this.requests.values())
      if (r.seq > since)
        backlog.push({ seq: r.seq, at, body: { variant: "request", value: structuredClone(r.request) } })
    backlog.push({ seq: 0, at, body: { variant: "synced", value: null } })

    const ch: Channel<Event> = new Channel(WATCH_BACKLOG + backlog.length, () => this.watchers.delete(ch))
    for (const e of backlog) ch.push(e)
    this.watchers.add(ch)
    if (signal.aborted) ch.end()
    else signal.addEventListener("abort", () => ch.end(), { once: true })
    return ch
  }

  // ── what the CLI reports ──

  private sink(run: number, source: Source): Sink {
    const live = () => run === this.run
    return {
      item: (id, body, o = {}) => {
        if (live())
          this.putItem(id, body, { source: o.source ?? source, parent: o.parent, streaming: o.streaming })
      },
      patch: (id, fields, o = {}) => {
        if (live()) this.patchItem(id, fields, o.streaming)
      },
      delta: (id, field, text) => {
        if (live()) this.delta(id, field, text)
      },
      removed: (id) => {
        if (live()) this.removeItem(id)
      },
      request: (id, body, o = {}) => {
        if (live()) this.openRequest(id, body, o.item)
      },
      withdrawn: (id) => {
        if (live()) this.closeRequest(id)
      },
      turnStarted: (key) => {
        if (live() && !this.current) this.beginTurn(undefined, key)
      },
      turnEnded: (end) => {
        if (live()) this.endTurn(end)
      },
      usage: (u) => {
        if (!live()) return
        this.info.usage = { ...u }
        this.refresh()
      },
      native: (ref) => {
        if (!live()) return
        this.info.native = { ...ref }
        this.refresh()
      },
      settings: (s) => {
        if (!live()) return
        for (const k of ["model", "effort", "mode"] as const) if (s[k] !== undefined) this.info[k] = s[k]
        this.refresh()
      },
      exited: (error) => {
        if (live() && source === "native") this.ended(error)
      },
    }
  }

  private ended(error: string | undefined) {
    this.run++
    this.binding = undefined
    this.info.live = false
    this.lost = !this.stopping && !error
    this.stopping = false
    if (error) this.info.error = error
    if (this.current) this.endTurn({ status: "failed", error: error ?? "the CLI ended" })
    for (const r of this.requests.values()) if (r.request.status === "open") this.closeRequest(r.request.id)
    this.refresh()
  }

  // ── turns ──

  private beginTurn(prompt: string | undefined, key?: string): Turn {
    this.load()
    const id = key ? `t-${key}` : newId("t")
    const turn: Turn = {
      id,
      session: this.id,
      status: "running",
      startedAt: this.turns!.get(id)?.turn.startedAt ?? this.ctx.now(),
      ...(prompt ? { prompt } : {}),
    }
    this.current = turn
    this.putTurn(turn)
    this.info.turn = turn.id
    this.refresh()
    return turn
  }

  private endTurn(end: TurnEnd) {
    const cur = this.current
    if (!cur) return
    const turn: Turn = {
      ...cur,
      status: end.status,
      endedAt: this.ctx.now(),
      ...(end.stop ? { stop: end.stop } : {}),
      ...(end.error ? { error: end.error } : {}),
      ...(end.usage ? { usage: { ...end.usage } } : {}),
    }
    this.current = undefined
    delete this.info.turn
    this.giveBack()
    this.putTurn(turn)
    for (const r of this.requests.values())
      if (r.request.status === "open" && r.request.turn === turn.id) this.closeRequest(r.request.id)
    // A streaming item its turn left open is as complete as it will get.
    for (const e of this.entries!.values())
      if (isItem(e) && e.turn === turn.id && e.streaming) this.patchItem(e.id, {}, false)
    this.refresh()
    void this.refreshWorkspace()
    if (this.queue.length && !this.info.queuePaused)
      void this.serial(() => this.startNext()).catch((e) =>
        this.ctx.log(`session ${this.id}: ${messageOf(e)}`),
      )
  }

  /** Takes one of the account's turns, or goes to the end of the line for one. */
  private takeTurn(): boolean {
    if (this.held) return true
    if (this.ctx.capacity.take(this.info.provider, this)) {
      this.held = true
      if (this.info.waiting) {
        delete this.info.waiting
        this.refresh()
      }
      return true
    }
    // The caller puts the prompt in the queue and refreshes, which is what the line is for.
    this.info.waiting = true
    return false
  }

  /** Gives the account's turn back, so that the session that waited longest starts. */
  private giveBack() {
    if (!this.held) return
    this.held = false
    this.ctx.capacity.release(this.info.provider, this)
  }

  /** Called by the account when a turn is free: starts the next queued prompt and says whether it took the turn. */
  startWaiting(): Promise<boolean> {
    return this.serial(async () => {
      if (this.removed || this.current || this.info.queuePaused || !this.queue.length) return false
      await this.startNext()
      return this.held
    })
  }

  /** Starts the first queued prompt, and returns why it did not start, which the session shows as well. */
  private async startNext(): Promise<unknown> {
    if (this.current || this.info.queuePaused) return
    const next = this.queue[0]
    if (!next) return
    if (!this.takeTurn()) {
      this.refresh()
      return
    }
    return (await this.startQueued(next)).error
  }

  /** Takes a queued prompt out of the queue and starts a turn with it. */
  private async startQueued(next: Queued): Promise<{ turn: string; error?: unknown }> {
    this.dequeue(next.item)
    const turn = this.beginTurn(next.item)
    this.patchItem(next.item, { state: "sent" }, undefined, turn.id)
    try {
      await this.send(next.payload)
      return { turn: turn.id }
    } catch (e) {
      this.ctx.log(`session ${this.id}: a queued prompt failed: ${messageOf(e)}`)
      return { turn: turn.id, error: e }
    }
  }

  /** Sends the prompt of the turn that just began, starting the CLI first when it is not running. */
  private async send(payload: PromptPayload) {
    try {
      const b = await this.ensureBinding()
      // Cleared before the send: a CLI that exits while taking the prompt reports its error meanwhile.
      delete this.info.error
      await b.send(payload)
    } catch (e) {
      // The prompts behind this one would fail the same way: they wait for a person to look at why.
      this.info.error = messageOf(e)
      if (this.queue.length) this.info.queuePaused = true
      this.endTurn({ status: "failed", error: messageOf(e) })
      throw e
    }
  }

  /** Throws unless the running turn can be interrupted, before anything has changed. */
  private async canInterrupt() {
    if (!this.current) return
    if (!this.binding) throw new ParrotError("failed_precondition", "the turn runs outside Parrot")
    if (!(await this.features()).includes("interrupt"))
      throw new ParrotError("unimplemented", `${this.info.provider} cannot interrupt a turn`)
  }

  private async interruptTurn() {
    await this.canInterrupt()
    await this.binding?.interrupt()
  }

  // ── the queue ──

  /** Adds a prompt to the end of the queue, or to its front, and keeps it in the store. */
  private enqueue(item: string, payload: PromptPayload, front: boolean) {
    const position = front ? (this.queue[0]?.position ?? 1) - 1 : (this.queue.at(-1)?.position ?? -1) + 1
    if (front) this.queue.unshift({ item, payload, position })
    else this.queue.push({ item, payload, position })
    this.ctx.store.putQueued(this.id, { item, position, prompt: payload })
  }

  /** Takes a prompt out of the queue, and says whether it was in it. */
  private dequeue(item: string): boolean {
    const i = this.queue.findIndex((q) => q.item === item)
    if (i < 0) return false
    this.queue.splice(i, 1)
    this.ctx.store.removeQueued(this.id, item)
    return true
  }

  // ── items ──

  private putItem(
    id: string,
    body: ItemBody,
    o: { source?: Source; parent?: string; streaming?: boolean; turn?: string | null },
  ) {
    this.load()
    const prev = this.entries!.get(id)
    const old = isItem(prev) ? prev : undefined
    const turn = o.turn === null ? undefined : (o.turn ?? old?.turn ?? this.current?.id)
    const parent = o.parent ?? old?.parent
    const item: Item = {
      id,
      session: this.id,
      ...(turn ? { turn } : {}),
      ...(parent ? { parent } : {}),
      source: o.source ?? old?.source ?? "native",
      at: old?.at ?? this.ctx.now(),
      streaming: o.streaming ?? false,
      seq: this.nextSeq(),
      body: capped(body),
    }
    this.entries!.set(id, item)
    this.ctx.store.putItem(item)
    this.emit({ variant: "item", value: item })
  }

  private patchItem(id: string, fields: Record<string, unknown>, streaming?: boolean, turn?: string) {
    const old = this.entries?.get(id)
    if (!isItem(old)) return this.ctx.log(`session ${this.id}: a change to item ${id}, which does not exist`)
    const body = {
      variant: old.body.variant,
      value: { ...(old.body.value as object), ...fields },
    } as ItemBody
    this.putItem(id, body, { streaming: streaming ?? old.streaming, ...(turn ? { turn } : {}) })
  }

  private delta(id: string, field: "text" | "output", text: string) {
    const old = this.entries?.get(id)
    if (!isItem(old)) return this.ctx.log(`session ${this.id}: text for item ${id}, which does not exist`)
    const value = old.body.value as Record<string, unknown>
    const had = typeof value[field] === "string" ? (value[field] as string) : ""
    if (field === "output" && had.length >= OUTPUT_MAX) return
    const item: Item = {
      ...old,
      seq: this.nextSeq(),
      body: capped({ variant: old.body.variant, value: { ...value, [field]: had + text } } as ItemBody),
    }
    this.entries!.set(id, item)
    this.ctx.store.putItem(item)
    this.emit({ variant: "delta", value: { item: id, field, text } })
  }

  private removeItem(id: string) {
    if (!isItem(this.entries?.get(id))) return
    const seq = this.nextSeq()
    this.entries!.set(id, { removed: id, seq })
    this.ctx.store.removeItem(this.id, id, seq)
    this.emit({ variant: "removed", value: id })
  }

  // ── requests ──

  private openRequest(id: string, body: RequestBody, item: string | undefined) {
    this.putRequest({
      id,
      session: this.id,
      ...(this.current ? { turn: this.current.id } : {}),
      ...(item ? { item } : {}),
      status: "open",
      createdAt: this.ctx.now(),
      body,
    })
    this.refresh()
  }

  private closeRequest(id: string) {
    const r = this.requests.get(id)?.request
    if (r?.status !== "open") return
    this.putRequest({ ...r, status: "cancelled" })
    this.refresh()
  }

  private putRequest(request: Request) {
    const seq = this.nextSeq()
    this.requests.set(request.id, { request, seq })
    this.ctx.store.putRequest(request, seq)
    this.emit({ variant: "request", value: request })
    if (request.status !== "open") this.pruneRequests()
  }

  /** Forgets the oldest closed requests beyond the ones kept. */
  private pruneRequests() {
    const closed = [...this.requests.values()].filter((r) => r.request.status !== "open")
    const dropped = closed.slice(0, Math.max(0, closed.length - REQUESTS_KEPT))
    if (!dropped.length) return
    for (const r of dropped) {
      this.requests.delete(r.request.id)
      this.prunedSeq = Math.max(this.prunedSeq, r.seq)
    }
    this.ctx.store.pruneRequests(
      this.id,
      dropped.map((r) => r.request.id),
      this.prunedSeq,
    )
  }

  // ── bookkeeping ──

  private putTurn(turn: Turn) {
    const seq = this.nextSeq()
    this.turns!.set(turn.id, { turn, seq })
    this.ctx.store.putTurn(turn, seq)
    this.emit({ variant: "turn", value: turn })
  }

  /** Reads the session's items and turns from the store the first time they are needed. */
  private load() {
    if (this.entries) return
    this.entries = new Map()
    for (const s of this.ctx.store.items(this.id)) {
      if ("item" in s) this.entries.set(s.item.id, s.item)
      else this.entries.set(s.removed, s)
      this.info.seq = Math.max(this.info.seq, "item" in s ? s.item.seq : s.seq)
    }
    this.turns = new Map()
    for (const t of this.ctx.store.turns(this.id)) {
      this.turns.set(t.turn.id, t)
      this.info.seq = Math.max(this.info.seq, t.seq)
    }
    const stored = this.ctx.store.requests(this.id)
    this.prunedSeq = stored.prunedSeq
    for (const r of stored.requests) {
      this.requests.set(r.request.id, r)
      this.info.seq = Math.max(this.info.seq, r.seq)
    }
    // A request is a question of the CLI that asked it, and a restart ended that CLI, which nobody can
    // answer for. It stays in the session's record, closed, so what was asked is not lost.
    for (const r of [...this.requests.values()])
      if (r.request.status === "open") this.putRequest({ ...r.request, status: "cancelled" })
    // A turn that ran when the service last stopped ended with it.
    for (const t of this.turns.values())
      if (t.turn.status === "running" && t.turn.id !== this.current?.id)
        this.putTurn({ ...t.turn, status: "failed", endedAt: this.ctx.now(), error: "the service stopped" })
  }

  private nextSeq() {
    // A restored session's items may be ahead of the seq its record holds.
    this.load()
    this.info.seq += 1
    this.info.updatedAt = this.ctx.now()
    return this.info.seq
  }

  private event(body: EventBody, at = this.ctx.now()): Event {
    return { seq: this.info.seq, at, body }
  }

  private emit(body: EventBody) {
    if (!this.watchers.size) return
    const e = this.event(body)
    for (const w of this.watchers) w.push(e)
  }

  /** Brings the session's derived fields up to date, and announces it when anything worth showing changed. */
  refresh() {
    if (this.removed) return
    const info = this.info
    info.queued = this.queue.length
    info.queue = this.queue.map((q) => q.item)
    if (!info.queued) info.queuePaused = false
    if (info.waiting && (!info.queued || info.queuePaused)) {
      delete info.waiting
      this.ctx.capacity.forget(info.provider, this)
    }
    info.requests = [...this.requests.values()].filter((r) => r.request.status === "open").length
    info.live = !!this.binding
    info.following = !!this.follow
    info.state = this.starting
      ? "starting"
      : this.current
        ? info.requests
          ? "waiting"
          : "running"
        : this.binding || this.follow
          ? "idle"
          : this.lost
            ? "lost"
            : "stopped"
    const digest = this.digest()
    if (digest === this.announced) return
    this.announced = digest
    this.nextSeq()
    this.ctx.store.putSession(info)
    this.emit({ variant: "session", value: this.snapshot() })
    this.ctx.listed(this)
  }

  private digest() {
    const { seq: _seq, updatedAt: _updatedAt, ...rest } = this.info
    return JSON.stringify(rest)
  }

  private async refreshWorkspace() {
    const ws = await this.ctx.workspace(this.info.workspace.path)
    if (this.removed) return
    if (JSON.stringify(ws) === JSON.stringify(this.info.workspace)) return
    this.info.workspace = ws
    this.refresh()
  }

  private async features() {
    return (await this.ctx.provider.info()).features
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(() => {
      if (this.removed) throw new ParrotError("not_found", `session ${this.id} does not exist`)
      return fn()
    })
    this.chain = p.catch(() => {})
    return p
  }

  private stopFollowing() {
    this.follow?.abort()
    this.follow = undefined
    this.run++
    // A turn the transcript showed running is no longer watched.
    if (this.current && !this.binding) this.endTurn({ status: "interrupted", stop: "detached" })
    this.refresh()
  }

  /** Marks a restored session as not running anything, as it is after a restart. */
  restored() {
    this.info.live = false
    this.info.following = false
    // What waited in the queue still waits, paused as an interrupt would pause it: a person decides
    // whether prompts written before a restart still make sense.
    this.queue.push(
      ...this.ctx.store
        .queue(this.id)
        .map((q) => ({ item: q.item, payload: q.prompt, position: q.position })),
    )
    this.info.queued = this.queue.length
    this.info.queue = this.queue.map((q) => q.item)
    this.info.queuePaused = this.queue.length > 0
    delete this.info.waiting
    this.info.requests = 0
    delete this.info.turn
    this.info.state = "stopped"
    this.announced = this.digest()
  }

  /** Updates fields that attaching found, such as the workspace, and announces them. */
  update(fields: Partial<Pick<Session, "title" | "workspace" | "native">>) {
    Object.assign(this.info, fields)
    this.refresh()
  }
}

/** The prompt as the provider's CLI would get it, or an invalid_argument error when the CLI cannot take it. */
export function acceptedBy(provider: Provider, prompt: Prompt): PromptPayload {
  const payload = payloadOf(prompt)
  try {
    provider.checkPrompt?.(payload)
  } catch (e) {
    throw new ParrotError("invalid_argument", messageOf(e))
  }
  return payload
}

function payloadOf(p: Prompt): PromptPayload {
  return {
    text: p.text,
    attachments: (p.attachments ?? []).map((a) => ({
      name: a.name,
      contentType: a.contentType,
      data: a.data,
    })),
    context: (p.context ?? []).map((c) => ({
      uri: c.uri,
      ...(c.title ? { title: c.title } : {}),
      text: c.text,
    })),
  }
}

/** A title from the first line of a prompt. */
export function titleOf(text: string): string {
  const line = text.trim().split("\n")[0]!.trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** The body with long outputs cut. */
function capped(body: ItemBody): ItemBody {
  const v = body.value as { output?: unknown } | null
  if (v && typeof v.output === "string" && v.output.length > OUTPUT_MAX)
    return { variant: body.variant, value: { ...v, output: v.output.slice(0, OUTPUT_MAX) } } as ItemBody
  return body
}

/** The answer an input gives a request, or invalid_argument when it does not fit the request. */
function answerFor(body: RequestBody, input: AnswerInput): Answer {
  const answers = input.answers ?? []
  const answer: Answer = {
    ...(input.choice ? { choice: input.choice } : {}),
    answers,
    ...(input.text !== undefined ? { text: input.text } : {}),
  }
  const bad = (why: string) => new ParrotError("invalid_argument", why)
  switch (body.variant) {
    case "approval":
      if (!input.choice || !body.value.choices.some((c) => c.id === input.choice))
        throw bad(`choose one of ${body.value.choices.map((c) => c.id).join(", ")}`)
      return answer
    case "question": {
      const ids = new Set(body.value.questions.map((q) => q.id))
      for (const a of answers) if (!ids.has(a.question)) throw bad(`there is no question ${a.question}`)
      if (!answers.length && !input.text) throw bad("answer the questions, or send text")
      return answer
    }
    case "input":
    case "auth":
      if (input.text === undefined && !input.choice) throw bad("send text")
      return answer
    default:
      if (input.text === undefined) throw bad("send text")
      return answer
  }
}

export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export type { NativeRef, Usage }
