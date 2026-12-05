// Pi, in its RPC mode: `pi --mode rpc` speaking JSON lines on standard input and output, one process per
// session. A session is a Pi session id, which Pi opens again in the same folder. Sessions started
// elsewhere are read from Pi's session files under `~/.pi/agent/sessions`, or `$PI_CODING_AGENT_DIR`.
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { type PiOffer, PiProtocol } from "@aiviarium/parrot-agents/pi"
import { PiTranscript } from "@aiviarium/parrot-agents/pi-transcript"
import type { Answer, Choice, Command, Feature, NativeRef } from "@aiviarium/parrot-api"
import { agentKeys } from "../agent-keys"
import { CliProcess, probe } from "../cli-process"
import { ParrotError } from "../errors"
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
import { LineTail } from "../tail"
import { headLines, older, planRefusal, QUIET, versionOf, within, withTimeout } from "./records"

export interface PiOptions {
  /** The command that runs Pi. `pi` on the PATH by default. */
  command?: string[]
  /** Pi's agent folder. `$PI_CODING_AGENT_DIR`, or `~/.pi/agent`. */
  agentDir?: string
  /** Variables added to the CLI's environment. */
  env?: Record<string, string>
}

const PROBE_TTL_MS = 5 * 60_000
/** How soon a probe that found the CLI not ready looks again (parrot.providers.contract.status_rechecked): an apply may have just installed or signed it in. */
const NOT_READY_PROBE_TTL_MS = 30_000
const START_TIMEOUT_MS = 60_000
const HEAD_BYTES = 256 * 1024
/** The oldest version whose RPC mode the provider covers. */
const OLDEST: [number, number, number] = [1, 5, 0]

/**
 * The model providers Pi signs in to with an account that is not a subscription: OpenRouter's sign-in ends in an
 * API key. `pi auth login <provider> --no-browser` drives it in a terminal: a page to open, and the address it
 * sends the browser to, to paste back. Pi's sign-ins to a Claude or ChatGPT plan are not offered: a plan's terms
 * decide whether a third-party harness may use it, and none of them says that Pi may.
 */
const SIGN_IN_METHODS = [
  {
    id: "openrouter",
    label: "OpenRouter",
    help: "Open a page, and paste the address it sends the browser to",
  },
]

/**
 * The model providers Pi takes an API key for, which `pi auth login <provider> --api-key` asks for in a terminal
 * and keeps in its auth file.
 */
const KEY_PROVIDERS = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "openrouter", label: "OpenRouter" },
]

/** The model providers the service signs in to, by account or by key. */
const MODEL_PROVIDERS = [...new Set([...SIGN_IN_METHODS.map((m) => m.id), ...KEY_PROVIDERS.map((p) => p.id)])]

/**
 * The model providers Pi signs in to with a plan of a subscription, which Parrot never runs on: Pi's `auth check`
 * says a credential of another kind than an API key for one of them.
 */
const PLAN_PROVIDERS = [
  { id: "anthropic", plan: "a Claude plan" },
  { id: "openai-codex", plan: "a ChatGPT plan" },
  { id: "openai", plan: "a ChatGPT plan" },
  { id: "github-copilot", plan: "a GitHub Copilot plan" },
]

const ALL_SIGN_IN_METHODS = [
  ...SIGN_IN_METHODS,
  ...KEY_PROVIDERS.map((p) => ({
    id: `${p.id}/key`,
    label: `${p.label} API key`,
    help: "Paste a key from the provider's console",
  })),
]

/** The code a device sign-in has the person enter on the page. */
const DEVICE_CODE = /\bcode:\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/

const FEATURES: Feature[] = [
  "steer",
  "interrupt",
  "resume",
  "attach",
  "follow",
  "images",
  "files",
  "liveModel",
  "liveEffort",
  "usage",
]

export class PiProvider implements Provider {
  readonly id = "pi"
  private probed: { at: number; ttl: number; info: Promise<ProviderInfo> } | undefined
  private offer: { models?: Choice[]; efforts?: Choice[]; commands?: Command[] } = {}
  readonly command: string[]
  readonly agentDir: string

  constructor(private readonly o: PiOptions = {}) {
    this.command = o.command ?? ["pi"]
    this.agentDir = o.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")
  }

  /** The keys of the agent account's key file that Pi takes, which reach each CLI the service starts. */
  env(): Record<string, string | undefined> {
    const own = { ...process.env, ...this.o.env }
    return { ...own, ...agentKeys(own), PI_CODING_AGENT_DIR: this.agentDir }
  }

  learn(o: PiOffer) {
    if (o.models) this.offer.models = o.models
    if (o.efforts?.length) this.offer.efforts = o.efforts
    if (o.commands) this.offer.commands = o.commands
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
        : { signInMethods: ALL_SIGN_IN_METHODS }),
      models: this.offer.models ?? base.models,
      efforts: this.offer.efforts ?? base.efforts,
      commands: this.offer.commands ?? base.commands,
    }
  }

  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: "Pi",
      status: "ready",
      features: FEATURES,
      models: [],
      efforts: [],
      modes: [],
      commands: [],
    }
    const env = this.env()
    const v = await probe([...this.command, "--version"], env)
    if ("error" in v || v.code !== 0)
      return {
        ...info,
        status: "missing",
        detail: `${this.command[0]} --version failed: install Pi, or put it on the PATH`,
      }
    const { version, parts } = versionOf(v.stdout)
    if (version) info.version = version
    if (older(parts, OLDEST))
      return {
        ...info,
        status: "unsupported",
        detail: `Pi ${version} is older than ${OLDEST.join(".")}, whose RPC mode the provider needs`,
      }
    // Pi signs in per model provider: it can work when it lists a model it may use.
    const offer = await this.ask().catch(() => undefined)
    if (offer && !offer.models?.length)
      return {
        ...info,
        status: "signedOut",
        detail:
          "Pi has no model it can use: sign in to a model provider through Providers.signIn, or run `pi auth login <provider>` as the account the service runs as, or set an API key",
      }
    const plan = await this.plan()
    if (plan) return { ...info, status: "error", detail: planRefusal("Pi", plan) }
    const credential = await this.credential()
    if (credential) info.credential = credential
    return info
  }

  /**
   * The plan Pi is signed in to, when it says a model provider holds a credential that is not an API key.
   * A Pi that gives no kind is taken as it says: the provider can't tell more.
   */
  private async plan(): Promise<string | undefined> {
    const held = await Promise.all(PLAN_PROVIDERS.map(async (p) => ({ p, a: await this.authOf(p.id) })))
    return held.find(({ a }) => a.status === "ready" && a.authType && a.authType !== "api_key")?.p.plan
  }

  /**
   * What Pi's own `auth check` says a model provider is signed in with, without refreshing a token: its status
   * and the kind of credential, never the credential itself.
   */
  private async authOf(provider: string): Promise<{ status?: string; authType?: string }> {
    const r = await probe(
      [...this.command, "auth", "check", "--provider", provider, "--json", "--no-refresh"],
      this.env(),
    )
    if (!("stdout" in r)) return {}
    try {
      const { status, authType } = JSON.parse(r.stdout) as { status?: unknown; authType?: unknown }
      return {
        ...(typeof status === "string" ? { status } : {}),
        ...(typeof authType === "string" ? { authType } : {}),
      }
    } catch {
      return {}
    }
  }

  /** The kind of credential, by what Pi says of the model providers the service signs in to. */
  private async credential(): Promise<ProviderInfo["credential"]> {
    const held = (await Promise.all(MODEL_PROVIDERS.map((p) => this.authOf(p)))).filter(
      (a) => a.status === "ready",
    )
    if (!held.length) return undefined
    return held.every((a) => a.authType === "api_key") ? "apiKey" : "account"
  }

  /** Asks a Pi that keeps no session which models and thinking levels it offers. */
  private async ask(): Promise<PiOffer> {
    const protocol = new PiProtocol(QUIET, (l) => proc.write(l), { onOffer: (o) => this.learn(o) })
    const proc = await CliProcess.start([...this.command, "--mode", "rpc", "--no-session"], {
      cwd: homedir(),
      env: this.env(),
      onLine: (l) => protocol.line(l),
    })
    try {
      return await withTimeout(protocol.offer(), 15_000, "Pi did not list its models")
    } finally {
      protocol.closed("done")
      await proc.stop(1_000)
    }
  }

  /**
   * Runs `pi auth login <provider> --no-browser`, which refuses to run without a terminal. With an API key it
   * runs `--api-key` instead, and types the key at the line that asks for it: a terminal shows nothing of it.
   */
  async signIn(flow: SignInFlow, signal: AbortSignal, method?: string) {
    if (!method) throw new Error("no model provider to sign in to")
    const key = KEY_PROVIDERS.find((p) => `${p.id}/key` === method)
    if (key) {
      const secret = await askKey(
        flow,
        `Paste a ${key.label} API key. Pi keeps it in a file only the agent account can read.`,
      )
      await runLogin({
        command: [...this.command, "auth", "login", key.id, "--api-key"],
        env: this.env(),
        flow,
        signal,
        terminal: true,
        keys: [{ when: /API key:\s*$/, send: `${secret}\r` }],
        secrets: [secret],
        read: () => ({ complete: true }),
        text: () => "",
      })
      return
    }
    await runLogin({
      command: [...this.command, "auth", "login", method, "--no-browser"],
      env: this.env(),
      flow,
      signal,
      terminal: true,
      read: (out) => {
        const text = plain(out)
        const url = publicUrl(text)
        const code = DEVICE_CODE.exec(text)?.[1]
        // The CLI waits at a line that asks for what the page showed.
        const last = text.trimEnd().split("\n").pop() ?? ""
        const prompt = /\bpaste\b.*:(\s*\([^)]*\):?)?$/i.test(last)
        return {
          ...(url ? { url } : {}),
          ...(code ? { code } : {}),
          prompt,
          complete: !!url && (prompt || !!code),
        }
      },
      text: (r) =>
        r.code
          ? "Open the page and enter the code to sign in."
          : "Open the page and sign in. Paste what it shows, a code or the address your browser is sent to, which may not load.",
    })
  }

  /**
   * Signs out of the model providers the service signs in to, and of any plan Pi holds, with Pi's own `auth logout`, for each that Pi says
   * it holds a credential for. Pi has no command that lists the others, and its auth file is not read.
   */
  async signOut() {
    for (const name of new Set([...MODEL_PROVIDERS, ...PLAN_PROVIDERS.map((p) => p.id)]))
      if ((await this.authOf(name)).status !== "not_ready")
        await runShort([...this.command, "auth", "logout", name], this.env())
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    // A plan may have been signed in to in Pi's own interface since the last probe: look again before a session.
    const plan = await this.plan()
    if (plan) {
      this.refresh()
      throw new ParrotError("failed_precondition", planRefusal("Pi", plan))
    }
    const b = new PiBinding(this, opts, sink)
    await b.spawn()
    return b
  }

  async discover(q: { under?: string; limit?: number }): Promise<Recorded[]> {
    const root = join(this.agentDir, "sessions")
    const files: { path: string; at: Date }[] = []
    for (const d of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue
      for (const name of await readdir(join(root, d.name)).catch(() => [] as string[])) {
        if (!name.endsWith(".jsonl")) continue
        const p = join(root, d.name, name)
        const st = await stat(p).catch(() => undefined)
        if (st) files.push({ path: p, at: st.mtime })
      }
    }
    files.sort((a, b) => b.at.getTime() - a.at.getTime())
    const limit = q.limit ?? 50
    const out: Recorded[] = []
    for (const f of files) {
      if (out.length >= limit) break
      const reader = new PiTranscript(QUIET)
      for (const l of await headLines(f.path, HEAD_BYTES)) reader.line(l)
      const { sessionId, cwd, title } = reader.meta
      if (!sessionId || !cwd || !title) continue
      if (q.under && !within(cwd, q.under)) continue
      out.push({ native: { id: sessionId, path: f.path }, cwd, title, updatedAt: f.at })
    }
    return out
  }

  async open(native: NativeRef, sink: Sink, o: { follow: boolean; signal: AbortSignal }): Promise<Recorded> {
    const path = native.path ?? (await this.find(native.id))
    if (!path) throw new Error(`no session file of ${native.id} under ${join(this.agentDir, "sessions")}`)
    const reader = new PiTranscript(sink)
    const tail = new LineTail(path, (l) => reader.line(l))
    await tail.read()
    if (!reader.meta.cwd) throw new Error(`${path} is not a Pi session file`)
    if (o.follow) tail.follow(o.signal)
    return {
      native: { id: native.id, path },
      cwd: reader.meta.cwd,
      title: reader.meta.title ?? "",
      updatedAt: (await stat(path)).mtime,
    }
  }

  private async find(id: string): Promise<string | undefined> {
    const root = join(this.agentDir, "sessions")
    for (const d of await readdir(root).catch(() => [] as string[]))
      for (const name of await readdir(join(root, d)).catch(() => [] as string[]))
        if (name.endsWith(`_${id}.jsonl`)) return join(root, d, name)
    return undefined
  }
}

/** One `pi --mode rpc` for a session. */
export class PiBinding implements Binding {
  private proc: CliProcess | undefined
  private protocol: PiProtocol | undefined
  private closing = false
  private starting = false

  constructor(
    private readonly provider: PiProvider,
    private readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {}

  async spawn() {
    this.starting = true
    try {
      const protocol = new PiProtocol(this.sink, (l) => this.proc?.write(l), {
        onOffer: (o) => this.provider.learn(o),
      })
      this.protocol = protocol
      const args = [
        "--mode",
        "rpc",
        "--session-id",
        this.opts.resume?.id ?? crypto.randomUUID(),
        ...(this.opts.model ? ["--model", this.opts.model] : []),
        ...(this.opts.effort ? ["--thinking", this.opts.effort] : []),
      ]
      let proc: CliProcess
      try {
        proc = await CliProcess.start([...this.provider.command, ...args], {
          cwd: this.opts.cwd,
          env: this.provider.env(),
          onLine: (l) => protocol.line(l),
        })
      } catch (e) {
        throw new Error(`cannot start ${this.provider.command[0]}: ${(e as Error).message}`)
      }
      this.proc = proc
      const exited = proc.exited.then((x) => {
        protocol.closed(`Pi exited${x.stderr ? `: ${x.stderr}` : ""}`)
        return x
      })
      void exited.then((x) => this.exited(proc, x.code, x.stderr))
      try {
        await withTimeout(protocol.open(), START_TIMEOUT_MS, "Pi did not answer")
      } catch (e) {
        await proc.stop(500)
        const x = await exited
        throw new Error(x.stderr.split("\n").at(-1) || (e as Error).message)
      }
    } finally {
      this.starting = false
    }
  }

  async send(prompt: PromptPayload) {
    await this.protocol!.prompt(prompt)
  }

  async steer(prompt: PromptPayload) {
    if (await this.protocol!.steer(prompt)) return
    // The turn ended while the prompt was on its way: it gets a turn of its own.
    this.sink.turnStarted()
    await this.protocol!.prompt(prompt)
  }

  async interrupt() {
    await this.protocol!.abort()
  }

  async answer(request: string, answer: Answer) {
    if (!this.protocol!.answer(request, answer)) throw new Error(`Pi has no open dialog ${request}`)
  }

  async configure(s: Settings) {
    if (s.model) await this.protocol!.setModel(s.model)
    if (s.effort) await this.protocol!.setThinking(s.effort)
  }

  async close() {
    this.closing = true
    await this.proc?.stop()
  }

  private exited(proc: CliProcess, code: number | null, stderr: string) {
    if (proc !== this.proc || this.starting) return
    if (this.closing) this.sink.exited()
    else this.sink.exited(code === 0 ? undefined : stderr || `Pi exited with code ${code}`)
  }
}
