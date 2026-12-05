// Codex, through its app server: `codex app-server` speaking JSON-RPC on standard input and output, one
// process per session. Approvals and questions are its requests to us. Sessions started elsewhere are read
// from its rollout files under `~/.codex/sessions`, or `$CODEX_HOME/sessions`.
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { type CodexOffer, CodexProtocol } from "@aiviarium/parrot-agents/codex"
import { CodexTranscript } from "@aiviarium/parrot-agents/codex-transcript"
import type { Answer, Choice, Feature, NativeRef } from "@aiviarium/parrot-api"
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
import { askKey, firstUrl, runLogin, runShort, type SignInFlow } from "../signin"
import { LineTail } from "../tail"
import { VERSION } from "../version"
import { headLines, older, QUIET, versionOf, within, withTimeout } from "./records"

export interface CodexOptions {
  /** The command that runs Codex. `codex` on the PATH by default. */
  command?: string[]
  /** Codex's home folder. `$CODEX_HOME`, or `~/.codex`. */
  home?: string
  /** Variables added to the CLI's environment. */
  env?: Record<string, string>
}

/** How long what the CLI said about itself is trusted before it is asked again. */
const PROBE_TTL_MS = 5 * 60_000
/** How soon a probe that found the CLI not ready looks again (parrot.providers.contract.status_rechecked): an apply may have just installed or signed it in. */
const NOT_READY_PROBE_TTL_MS = 30_000
/** How long the app server may take to open the thread after it starts. */
const START_TIMEOUT_MS = 60_000
/** How much of a rollout is read to describe it; its first line holds the instructions, which can be long. */
const HEAD_BYTES = 512 * 1024
/** The oldest version whose app server the provider was checked against. */
const OLDEST: [number, number, number] = [0, 160, 0]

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
  "liveMode",
  "usage",
]

const choice = (id: string, label: string, description: string): Choice => ({
  id,
  label,
  description,
  efforts: [],
})

/** The modes: each an approval policy, a sandbox and a collaboration mode. */
const MODES: Choice[] = [
  choice("default", "Ask when needed", "Work in the folder; ask before anything outside the sandbox"),
  choice("read-only", "Read only", "Read anything; ask before any change"),
  choice("untrusted", "Ask first", "Ask before commands that are not known to be safe"),
  choice("plan", "Plan", "Plan without changing anything"),
  choice("full", "Full access", "Never ask, and no sandbox"),
]

const SIGN_IN_METHODS = [
  { id: "account", label: "ChatGPT account", help: "Open a page and enter a code there" },
  { id: "key", label: "OpenAI API key", help: "Paste a key from the OpenAI platform" },
]

const KEY_TEXT =
  "Paste an OpenAI API key. Codex keeps it in its own store, which only the agent account can read."

export class CodexProvider implements Provider {
  readonly id = "codex"
  private probed: { at: number; ttl: number; info: Promise<ProviderInfo> } | undefined
  private offer: CodexOffer = {}
  readonly command: string[]
  readonly home: string

  constructor(private readonly o: CodexOptions = {}) {
    this.command = o.command ?? ["codex"]
    this.home = o.home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex")
  }

  env(): Record<string, string | undefined> {
    return { ...process.env, ...this.o.env, CODEX_HOME: this.home }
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
        : { signInMethods: SIGN_IN_METHODS }),
      models: this.offer.models ?? base.models,
      efforts: this.offer.efforts ?? base.efforts,
      commands: this.offer.commands ?? base.commands,
    }
  }

  learn(offer: CodexOffer) {
    if (offer.models?.length) this.offer.models = offer.models
    if (offer.efforts?.length) this.offer.efforts = offer.efforts
    if (offer.commands) this.offer.commands = offer.commands
  }

  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: "Codex",
      status: "ready",
      features: FEATURES,
      models: [],
      efforts: [],
      modes: MODES,
      defaultMode: "default",
      commands: [],
      // OpenAI lets a plan run background work of its owner's, who has to say so.
      automation: "accountWithConsent",
    }
    const env = this.env()
    const v = await probe([...this.command, "--version"], env)
    if ("error" in v || v.code !== 0)
      return {
        ...info,
        status: "missing",
        detail: `${this.command[0]} --version failed: install Codex, or put it on the PATH`,
      }
    const { version, parts } = versionOf(v.stdout)
    if (version) info.version = version
    if (older(parts, OLDEST))
      return {
        ...info,
        status: "unsupported",
        detail: `Codex ${version} is older than ${OLDEST.join(".")}, whose app server the provider needs`,
      }
    // The CLI's own status decides, and a key in the environment is not taken for a sign-in. The status goes to
    // the error output, and only whether it names a key is read: it shows part of the key.
    const a = await probe([...this.command, "login", "status"], env, 10_000, true)
    if ("error" in a)
      return { ...info, status: "error", detail: `${this.command[0]} login status gave no answer` }
    if (a.code !== 0)
      return {
        ...info,
        status: "signedOut",
        detail: "Codex is not signed in: sign in through Providers.signIn",
      }
    info.credential = /API key/i.test(a.stdout) ? "apiKey" : "account"
    await this.models().catch(() => {})
    return info
  }

  /**
   * Signs in with an API key, which `codex login --with-api-key` reads from its standard input and keeps in
   * Codex's own store, or with an account: `codex login --device-auth` prints a page and a code to enter there,
   * and ends once the person has done so. The browser flow of `codex login` redirects to the machine it runs on,
   * which is not the person's.
   */
  async signIn(flow: SignInFlow, signal: AbortSignal, method?: string) {
    if (method === "key") {
      const key = await askKey(flow, KEY_TEXT)
      await runLogin({
        command: [...this.command, "login", "--with-api-key"],
        env: this.env(),
        flow,
        signal,
        stdin: `${key}\n`,
        secrets: [key],
        read: () => ({ complete: true }),
        text: () => "",
      })
      return
    }
    await runLogin({
      command: [...this.command, "login", "--device-auth"],
      env: this.env(),
      flow,
      signal,
      read: (out) => {
        const url = firstUrl(out)
        const code = /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,6}\b/.exec(out)?.[0]
        return { ...(url ? { url } : {}), ...(code ? { code } : {}), complete: !!url && !!code }
      },
      text: () => "Open the page and enter the code to sign in with your ChatGPT account.",
    })
  }

  async signOut() {
    await runShort([...this.command, "logout"], this.env())
  }

  /** Asks an app server which models there are, so they are listed before any session starts. */
  private async models() {
    const protocol = new CodexProtocol(QUIET, (l) => proc.write(l), this.home, {
      onOffer: (o) => this.learn(o),
    })
    const proc = await CliProcess.start([...this.command, "app-server"], {
      cwd: homedir(),
      env: this.env(),
      onLine: (l) => protocol.line(l),
    })
    try {
      await withTimeout(protocol.probe(VERSION), 15_000, "Codex did not list its models")
    } finally {
      protocol.closed("done")
      await proc.stop(1_000)
    }
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    const b = new CodexBinding(this, opts, sink)
    await b.spawn()
    return b
  }

  async discover(q: { under?: string; limit?: number }): Promise<Recorded[]> {
    const files = await rollouts(join(this.home, "sessions"))
    files.sort((a, b) => b.at.getTime() - a.at.getTime())
    const limit = q.limit ?? 50
    const out: Recorded[] = []
    for (const f of files) {
      if (out.length >= limit) break
      const reader = new CodexTranscript(QUIET)
      for (const l of await headLines(f.path, HEAD_BYTES)) {
        reader.line(l)
        if (reader.meta.threadId && reader.meta.cwd && reader.meta.title) break
      }
      const { threadId, cwd, title, subagent } = reader.meta
      if (!threadId || !cwd || !title || subagent) continue
      if (q.under && !within(cwd, q.under)) continue
      out.push({ native: { id: threadId, path: f.path }, cwd, title, updatedAt: f.at })
    }
    return out
  }

  async open(native: NativeRef, sink: Sink, o: { follow: boolean; signal: AbortSignal }): Promise<Recorded> {
    const path =
      native.path ??
      (await rollouts(join(this.home, "sessions"))).find((f) => f.path.endsWith(`-${native.id}.jsonl`))?.path
    if (!path) throw new Error(`no rollout of thread ${native.id} under ${join(this.home, "sessions")}`)
    const reader = new CodexTranscript(sink)
    const tail = new LineTail(path, (l) => reader.line(l))
    await tail.read()
    if (!reader.meta.cwd) throw new Error(`${path} is not a Codex rollout`)
    if (o.follow) tail.follow(o.signal)
    return {
      native: { id: native.id, path },
      cwd: reader.meta.cwd,
      title: reader.meta.title ?? "",
      updatedAt: (await stat(path)).mtime,
    }
  }
}

/** Every rollout file under the sessions folder, which Codex sorts into year, month and day folders. */
async function rollouts(root: string): Promise<{ path: string; at: Date }[]> {
  const out: { path: string; at: Date }[] = []
  const walk = async (dir: string, depth: number) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name)
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1)
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        const st = await stat(p).catch(() => undefined)
        if (st) out.push({ path: p, at: st.mtime })
      }
    }
  }
  await walk(root, 0)
  return out
}

/** One `codex app-server` for a session. */
export class CodexBinding implements Binding {
  private proc: CliProcess | undefined
  private protocol: CodexProtocol | undefined
  private closing = false
  private starting = false

  constructor(
    private readonly provider: CodexProvider,
    private readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {}

  async spawn() {
    this.starting = true
    try {
      await this.launch()
    } finally {
      this.starting = false
    }
  }

  private async launch() {
    const protocol = new CodexProtocol(this.sink, (l) => this.proc?.write(l), this.opts.cwd, {
      onOffer: (o) => this.provider.learn(o),
    })
    this.protocol = protocol
    let proc: CliProcess
    try {
      proc = await CliProcess.start([...this.provider.command, "app-server"], {
        cwd: this.opts.cwd,
        env: this.provider.env(),
        onLine: (l) => protocol.line(l),
      })
    } catch (e) {
      throw new Error(`cannot start ${this.provider.command[0]}: ${(e as Error).message}`)
    }
    this.proc = proc
    const exited = proc.exited.then((x) => {
      protocol.closed(`Codex exited${x.stderr ? `: ${x.stderr}` : ""}`)
      return x
    })
    void exited.then((x) => this.exited(proc, x.code, x.stderr))
    try {
      await withTimeout(
        protocol.open({
          version: VERSION,
          ...(this.opts.resume ? { resume: this.opts.resume.id } : {}),
          ...(this.opts.model ? { model: this.opts.model } : {}),
          ...(this.opts.effort ? { effort: this.opts.effort } : {}),
          ...(this.opts.mode ? { mode: this.opts.mode } : {}),
        }),
        START_TIMEOUT_MS,
        "Codex did not open the thread",
      )
    } catch (e) {
      await proc.stop(500)
      const x = await exited
      throw new Error((e as Error).message || x.stderr)
    }
  }

  async send(prompt: PromptPayload) {
    await this.protocol!.turn(prompt)
  }

  async steer(prompt: PromptPayload) {
    // A turn that ended while the prompt was on its way: the prompt gets a turn of its own.
    if (await this.protocol!.steer(prompt)) return
    this.sink.turnStarted()
    await this.protocol!.turn(prompt)
  }

  async interrupt() {
    await this.protocol!.interrupt()
  }

  async answer(request: string, answer: Answer) {
    if (!this.protocol!.answer(request, answer)) throw new Error(`Codex has no open request ${request}`)
  }

  /** Settings travel with every turn, so a change applies from the next one. */
  async configure(s: Settings) {
    const p = this.protocol!
    if (s.model) p.model = s.model
    if (s.effort) p.effort = s.effort
    if (s.mode) p.mode = s.mode
  }

  async close() {
    this.closing = true
    await this.proc?.stop()
  }

  private exited(proc: CliProcess, code: number | null, stderr: string) {
    if (proc !== this.proc || this.starting) return
    if (this.closing) {
      this.sink.exited()
      return
    }
    this.sink.exited(code === 0 ? undefined : stderr || `Codex exited with code ${code}`)
  }
}
