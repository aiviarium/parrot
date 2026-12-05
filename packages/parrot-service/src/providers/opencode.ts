// opencode, through its server: `opencode serve` on a loopback port of its own, with a password only this
// service knows, one server per session, started in the session's folder. Calls are HTTP under `/api`, and
// what the session does arrives on the server's event stream. Sessions opencode keeps, those started in its
// own interface among them, are listed and read through a short-lived server.
import { homedir } from "node:os"
import {
  agents,
  commands,
  modelRef,
  models,
  OpencodeSession,
  permissionReply,
} from "@aiviarium/parrot-agents/opencode"
import type { Answer, Choice, Command, Feature, NativeRef } from "@aiviarium/parrot-api"
import { CliProcess, probe } from "../cli-process"
import type {
  Binding,
  PromptPayload,
  Provider,
  ProviderInfo,
  Recorded,
  Settings,
  Sink,
  StartOptions,
} from "../provider"
import { askKey, plain, publicUrl, runLogin, runShort, type SignInFlow } from "../signin"
import { older, versionOf, within } from "./records"

export interface OpencodeOptions {
  /** The command that runs opencode. `opencode` on the PATH by default. */
  command?: string[]
  /** Variables added to the CLI's environment. */
  env?: Record<string, string>
}

const PROBE_TTL_MS = 5 * 60_000
/** How soon a probe that found the CLI not ready looks again: an apply may have just installed or signed it in. */
const NOT_READY_PROBE_TTL_MS = 10_000
/** How long the server may take to listen after it starts. */
const START_TIMEOUT_MS = 30_000
/** How long a call to the server may take. */
const CALL_TIMEOUT_MS = 30_000
/** The oldest version whose v2 server API the provider covers. */
const OLDEST: [number, number, number] = [1, 19, 0]
/** How long a server that just started may take to load its catalog. */
const MODELS_WAIT_MS = 5_000
/** How many messages one page of a session's history holds. */
const PAGE = 200

const FEATURES: Feature[] = [
  "steer",
  "interrupt",
  "resume",
  "attach",
  "images",
  "files",
  "liveModel",
  "liveMode",
  "usage",
]

type Json = Record<string, any>

/** A running `opencode serve`, and how to call it. */
class Server {
  private constructor(
    readonly proc: CliProcess,
    readonly url: string,
    private readonly auth: string,
  ) {}

  static async start(
    command: string[],
    cwd: string,
    env: Record<string, string | undefined>,
  ): Promise<Server> {
    const password = crypto.randomUUID()
    let listening: (url: string) => void = () => {}
    const url = new Promise<string>((resolve) => {
      listening = resolve
    })
    const proc = await CliProcess.start([...command, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd,
      // The password reaches the server through its environment, never its arguments.
      env: { ...env, OPENCODE_PASSWORD: password },
      onLine: (l) => {
        const m = l.match(/server listening on (http:\/\/\S+)/)
        if (m) listening(m[1]!)
      },
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const failed = new Promise<never>((_, reject) => {
      void proc.exited.then((x) => reject(new Error(x.stderr || `opencode serve exited with code ${x.code}`)))
      timer = setTimeout(
        () => reject(new Error(`opencode serve did not listen in ${START_TIMEOUT_MS} ms`)),
        START_TIMEOUT_MS,
      )
    })
    try {
      const u = await Promise.race([url, failed])
      return new Server(proc, u, `Basic ${btoa(`opencode:${password}`)}`)
    } catch (e) {
      await proc.stop(500, true)
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  async call(method: string, path: string, body?: Json): Promise<Json> {
    const res = await fetch(this.url + path, {
      method,
      headers: { authorization: this.auth, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    })
    const text = await res.text()
    let v: Json = {}
    try {
      v = text ? JSON.parse(text) : {}
    } catch {}
    if (!res.ok)
      throw new Error(`opencode answered ${method} ${path} with ${res.status}: ${v.message ?? text}`)
    return v
  }

  /** Follows the event stream until the signal aborts, giving each event to the handler. */
  async events(signal: AbortSignal, onEvent: (e: Json) => void): Promise<void> {
    const res = await fetch(`${this.url}/api/event`, {
      headers: { authorization: this.auth, accept: "text/event-stream" },
      signal,
    })
    if (!res.ok || !res.body) throw new Error(`opencode refused its event stream: ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return
          buf += decoder.decode(value, { stream: true })
          for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
            const frame = buf.slice(0, i)
            buf = buf.slice(i + 2)
            const data = frame
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n")
            if (!data) continue
            try {
              const e = JSON.parse(data)
              onEvent(typeof e === "string" ? JSON.parse(e) : e)
            } catch {}
          }
        }
      } catch {
        // The stream ends with the server, or when the signal aborts.
      }
    })()
  }

  stop() {
    return this.proc.stop(3_000, true)
  }
}

/**
 * The sign-ins that `opencode auth login <integration> --method <method>` runs with no terminal of a person's:
 * a code to enter on a page. Its other methods take an API key, or a form, and are done with the CLI in a terminal.
 */
const SIGN_IN_METHODS = [
  {
    id: "openai/chatgpt-headless",
    label: "OpenAI, with ChatGPT",
    help: "Open a page, and enter a code there",
    integration: "openai",
    method: "chatgpt-headless",
  },
  {
    id: "github-copilot/device",
    label: "GitHub Copilot, on github.com",
    help: "Open a page, and enter a code there",
    integration: "github-copilot",
    method: "device",
    // The CLI first asks where GitHub is; its first choice is github.com.
    keys: [{ when: /Select GitHub deployment type/, send: "\r" }],
  },
]

/** The integrations opencode takes an API key for, with `--method key`: it asks for the key in a terminal. */
const KEY_INTEGRATIONS = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
]

type Stored = { id: string; connections?: { type: string; id: string; method?: string }[] }[]

export class OpencodeProvider implements Provider {
  readonly id = "opencode"
  private probed: { at: number; ttl: number; info: Promise<ProviderInfo> } | undefined
  private offer: { models?: Choice[]; commands?: Command[]; modes?: Choice[] } = {}
  /** The one run of a server to find out what opencode offers, which probes share. */
  private learning: Promise<void> | undefined
  readonly command: string[]

  constructor(private readonly o: OpencodeOptions = {}) {
    this.command = o.command ?? ["opencode"]
  }

  env(): Record<string, string | undefined> {
    return { ...process.env, ...this.o.env }
  }

  /** Forgets what the last probe found, so the next listing looks again. */
  refresh() {
    this.probed = undefined
  }

  async info(): Promise<ProviderInfo> {
    if (!this.probed || Date.now() - this.probed.at > this.probed.ttl) {
      const probed = { at: Date.now(), ttl: PROBE_TTL_MS, info: this.probe() }
      void probed.info.then(
        (i) => {
          if (i.status !== "ready") probed.ttl = NOT_READY_PROBE_TTL_MS
        },
        () => {},
      )
      this.probed = probed
    }
    const base = await this.probed.info
    return {
      ...base,
      ...(base.status === "missing" || base.status === "unsupported"
        ? {}
        : {
            signInMethods: [
              ...SIGN_IN_METHODS.map(({ id, label, help }) => ({ id, label, help })),
              ...KEY_INTEGRATIONS.map((i) => ({
                id: `${i.id}/key`,
                label: `${i.label} API key`,
                help: "Paste a key from the provider's console",
              })),
            ],
          }),
      models: this.offer.models ?? base.models,
      modes: this.offer.modes ?? base.modes,
      commands: this.offer.commands ?? base.commands,
    }
  }

  /** Runs `opencode auth login <integration> --method <method>`, which prints a code to enter on a page. */
  async signIn(flow: SignInFlow, signal: AbortSignal, method?: string) {
    const key = KEY_INTEGRATIONS.find((i) => `${i.id}/key` === method)
    if (key) {
      const secret = await askKey(
        flow,
        `Paste an ${key.label} API key. opencode keeps it in its own store, which only the agent account can read.`,
      )
      await runLogin({
        command: [...this.command, "auth", "login", key.id, "--method", "key", "--standalone"],
        env: this.env(),
        flow,
        signal,
        terminal: true,
        keys: [{ when: /Enter your .*API key/i, send: `${secret}\r` }],
        secrets: [secret],
        read: () => ({ complete: true }),
        text: () => "",
      })
      return
    }
    const how = SIGN_IN_METHODS.find((m) => m.id === method)
    if (!how) throw new Error(`no way to sign in called ${method}`)
    await runLogin({
      command: [...this.command, "auth", "login", how.integration, "--method", how.method, "--standalone"],
      env: this.env(),
      flow,
      signal,
      // Its menus are drawn for a terminal, and it takes no key or form that is not typed to one.
      terminal: true,
      ...(how.keys ? { keys: how.keys } : {}),
      read: (out) => {
        const text = plain(out)
        const url = publicUrl(text)
        const code = /enter code:\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/i.exec(text)?.[1]
        return { ...(url ? { url } : {}), ...(code ? { code } : {}), complete: !!url && !!code }
      },
      text: () => "Open the page and enter the code to sign in.",
    })
  }

  /** What opencode stores, as `opencode auth list` names it: which integrations, and how, never what they hold. */
  private async stored(): Promise<Stored> {
    const listed = await probe(
      [...this.command, "auth", "list", "--format", "json", "--standalone"],
      this.env(),
    )
    if ("error" in listed || listed.code !== 0)
      throw new Error(
        "opencode auth list failed: sign out with `opencode auth logout` as the account the service runs as",
      )
    return JSON.parse(listed.stdout) as Stored
  }

  /** Removes every credential opencode stores. */
  async signOut() {
    for (const integration of await this.stored())
      for (const c of integration.connections ?? [])
        if (c.type === "credential")
          await runShort(
            [...this.command, "auth", "logout", integration.id, c.id, "--standalone"],
            this.env(),
          )
  }

  /** Reads the models and commands a server offers. */
  learn(server: Server) {
    return Promise.all([
      untilSome(server, "/api/model?all=true", models).then((m) => {
        if (m.length) this.offer.models = m
      }),
      untilSome(server, "/api/command", commands).then((c) => {
        if (c.length) this.offer.commands = c
      }),
      server.call("GET", "/api/agent").then((a) => {
        const found = agents(a)
        if (found.length) this.offer.modes = found
      }),
    ]).catch(() => {})
  }

  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: "opencode",
      status: "ready",
      features: FEATURES,
      models: [],
      efforts: [],
      modes: [],
      commands: [],
    }
    const v = await probe([...this.command, "--version"], this.env())
    if ("error" in v || v.code !== 0)
      return {
        ...info,
        status: "missing",
        detail: `${this.command[0]} --version failed: install opencode, or put it on the PATH`,
      }
    const { version, parts } = versionOf(v.stdout)
    if (version) info.version = version
    if (older(parts, OLDEST))
      return {
        ...info,
        status: "unsupported",
        detail: `opencode ${version} is older than ${OLDEST.join(".")}, whose server API the provider needs`,
      }
    // What opencode stores says whether it is signed in, and needs no server. A server is started once, for
    // the models, modes and commands it offers, and by a session after that: a probe never starts one.
    let connections: NonNullable<Stored[number]["connections"]>
    try {
      connections = (await this.stored()).flatMap((i) => i.connections ?? [])
    } catch (e) {
      return { ...info, status: "error", detail: (e as Error).message }
    }
    if (!connections.length)
      return {
        ...info,
        status: "signedOut",
        detail: "opencode is not signed in: sign in through Providers.signIn",
      }
    const held = connections.filter((c) => c.type === "credential")
    if (held.length) info.credential = held.every((c) => c.method === "key") ? "apiKey" : "account"
    await this.learnOnce()
    return info
  }

  /** Finds out what opencode offers with one short-lived server, once; a failed attempt may be tried again. */
  private learnOnce(): Promise<void> {
    if (this.offer.models) return Promise.resolve()
    this.learning ??= this.withServer(homedir(), async (s) => {
      await this.learn(s)
    })
      .catch(() => {})
      .finally(() => {
        this.learning = undefined
      })
    return this.learning
  }

  /** Runs a short-lived server for one task, such as listing sessions. */
  private async withServer<T>(cwd: string, task: (s: Server) => Promise<T>): Promise<T> {
    const s = await Server.start(this.command, cwd, this.env())
    try {
      return await task(s)
    } finally {
      await s.stop()
    }
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    const server = await Server.start(this.command, opts.cwd, this.env()).catch((e: Error) => {
      throw new Error(`cannot start ${this.command[0]}: ${e.message}`)
    })
    try {
      void this.learn(server)
      let id: string | undefined
      if (opts.resume) {
        const r = await server.call("GET", `/api/session/${opts.resume.id}`).catch(() => undefined)
        if (r) id = opts.resume.id
        else throw new Error(`opencode has no session ${opts.resume.id}`)
      }
      // The effort is the model's variant, so it goes with a model; without one opencode's own default stays.
      const ref = opts.model ? withVariant(modelRef(opts.model), opts.effort) : undefined
      if (!id) {
        const created = await server.call("POST", "/api/session", {
          ...(ref ? { model: ref } : {}),
          ...(opts.mode ? { agent: opts.mode } : {}),
        })
        id = String(created.data?.id ?? "")
        if (!id) throw new Error("opencode made no session")
      } else {
        // A session that is taken up again gets the settings the person chose for it.
        if (opts.mode) await server.call("POST", `/api/session/${id}/agent`, { agent: opts.mode })
        if (ref) await server.call("POST", `/api/session/${id}/model`, { model: ref })
      }
      const b = new OpencodeBinding(server, id, sink, opts.model)
      // The stream is followed before anything is sent, so no event of the first turn is lost.
      await b.follow()
      sink.native({ id })
      if (opts.model) sink.settings({ model: opts.model })
      if (opts.mode) sink.settings({ mode: opts.mode })
      if (opts.model && opts.effort) sink.settings({ effort: opts.effort })
      return b
    } catch (e) {
      await server.stop()
      throw e
    }
  }

  async discover(q: { under?: string; limit?: number }): Promise<Recorded[]> {
    const list = await this.withServer(homedir(), (s) => s.call("GET", "/api/session"))
    const out: Recorded[] = []
    for (const s of (list.data ?? []) as Json[]) {
      const cwd = String(s.location?.directory ?? "")
      if (s.parentID || !cwd || !s.title) continue
      if (q.under && !within(cwd, q.under)) continue
      out.push({
        native: { id: String(s.id) },
        cwd,
        title: String(s.title),
        updatedAt: new Date(Number(s.time?.updated ?? 0)),
      })
    }
    out.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    return out.slice(0, q.limit ?? 50)
  }

  async open(native: NativeRef, sink: Sink, _o: { follow: boolean; signal: AbortSignal }): Promise<Recorded> {
    return this.withServer(homedir(), async (s) => {
      const info = (await s.call("GET", `/api/session/${native.id}`)).data ?? {}
      const reader = new OpencodeSession(sink, native.id)
      let cursor: string | undefined
      for (;;) {
        // The cursor carries the order of the first page, and opencode refuses both together.
        const query = cursor
          ? `cursor=${encodeURIComponent(cursor)}&limit=${PAGE}`
          : `order=asc&limit=${PAGE}`
        const page = await s.call("GET", `/api/session/${native.id}/message?${query}`)
        const data = (page.data ?? []) as Json[]
        reader.history(data)
        cursor = page.cursor?.next
        if (!cursor || data.length < PAGE) break
      }
      return {
        native: { id: native.id },
        cwd: String(info.location?.directory ?? ""),
        title: String(info.title ?? ""),
        updatedAt: new Date(Number(info.time?.updated ?? 0)),
      }
    })
  }
}

/**
 * A list a server offers, asked again for a few seconds while it comes back empty: a server that just started
 * may not have loaded its catalog yet.
 */
async function untilSome<T>(server: Server, path: string, parse: (v: Json) => T[]): Promise<T[]> {
  const deadline = Date.now() + MODELS_WAIT_MS
  for (;;) {
    const list = parse(await server.call("GET", path))
    if (list.length || Date.now() >= deadline) return list
    await new Promise((r) => setTimeout(r, 250))
  }
}

/** A model reference with the variant that is its effort, when there is one. */
function withVariant(ref: Json | undefined, effort: string | undefined): Json | undefined {
  return ref && effort ? { ...ref, variant: effort } : ref
}

/** One `opencode serve` for a session. */
export class OpencodeBinding implements Binding {
  private readonly session: OpencodeSession
  private readonly stream = new AbortController()
  private closing = false

  constructor(
    private readonly server: Server,
    private readonly id: string,
    private readonly sink: Sink,
    private model?: string,
  ) {
    this.session = new OpencodeSession(sink, id)
    void server.proc.exited.then((x) => {
      this.stream.abort()
      if (this.closing) this.sink.exited()
      else this.sink.exited(x.stderr || `opencode exited with code ${x.code}`)
    })
  }

  follow() {
    return this.server.events(this.stream.signal, (e) => this.session.event(e))
  }

  private body(prompt: PromptPayload, steer: boolean): Json {
    const texts = prompt.context.map((c) => `<context uri="${c.uri}">\n${c.text}\n</context>`)
    texts.push(prompt.text)
    const files = prompt.attachments.map((f) => ({
      uri: `data:${f.contentType};base64,${Buffer.from(f.data).toString("base64")}`,
      filename: f.name,
      mime: f.contentType,
    }))
    return {
      text: texts.join("\n\n"),
      ...(files.length ? { files } : {}),
      ...(steer ? { delivery: "steer" } : {}),
    }
  }

  async send(prompt: PromptPayload) {
    this.session.began()
    await this.server.call("POST", `/api/session/${this.id}/prompt`, this.body(prompt, false))
  }

  async steer(prompt: PromptPayload) {
    if (!this.session.busy) {
      // The turn ended while the prompt was on its way: it gets a turn of its own.
      this.sink.turnStarted()
      return this.send(prompt)
    }
    await this.server.call("POST", `/api/session/${this.id}/prompt`, this.body(prompt, true))
  }

  async interrupt() {
    await this.server.call("POST", `/api/session/${this.id}/interrupt`, {})
  }

  async answer(request: string, answer: Answer) {
    const session = this.session.answered(request)
    if (session === undefined) throw new Error(`opencode has no open permission ${request}`)
    await this.server.call(
      "POST",
      `/api/session/${session}/permission/${request}/reply`,
      permissionReply(answer),
    )
  }

  async configure(s: Settings) {
    // Each setting is reported once opencode has taken it, so a refused one leaves the session as it was.
    if (s.mode) {
      await this.server.call("POST", `/api/session/${this.id}/agent`, { agent: s.mode })
      this.sink.settings({ mode: s.mode })
    }
    if (s.model || s.effort) {
      const model = s.model ?? this.model
      if (!model) throw new Error("opencode needs a model to set an effort on: pick one first")
      const ref = modelRef(model)
      if (ref) {
        await this.server.call("POST", `/api/session/${this.id}/model`, { model: withVariant(ref, s.effort) })
        this.model = model
        this.sink.settings({
          ...(s.model ? { model: s.model } : {}),
          ...(s.effort ? { effort: s.effort } : {}),
        })
      }
    }
  }

  async close() {
    this.closing = true
    this.stream.abort()
    await this.server.stop()
  }
}
