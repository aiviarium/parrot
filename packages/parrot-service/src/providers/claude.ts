// Claude Code, in its programmatic mode: `claude -p` speaking stream-json on standard input and output, with
// permission prompts sent to us as control requests (`--permission-prompt-tool stdio`). Sessions started
// elsewhere are read from the CLI's transcripts under `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR`.
import { createHash } from "node:crypto"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { type ClaudeOffer, ClaudeProtocol, checkPrompt, INHERITED } from "@aiviarium/parrot-agents/claude"
import { ClaudeTranscript } from "@aiviarium/parrot-agents/claude-transcript"
import type { Answer, Choice, Command, Feature, NativeRef } from "@aiviarium/parrot-api"
import { agentKeys, clearAgentKey, setAgentKey } from "../agent-keys"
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
  TurnEnd,
} from "../provider"
import { askKey, firstUrl, runLogin, runShort, type SignInFlow } from "../signin"
import { LineTail } from "../tail"
import { headLines, older, QUIET, versionOf, within } from "./records"

export interface ClaudeOptions {
  /** The command that runs Claude Code. `claude` on the PATH by default. */
  command?: string[]
  /** Claude Code's config folder. `$CLAUDE_CONFIG_DIR`, or `~/.claude`. */
  configDir?: string
  /** Variables added to the CLI's environment. */
  env?: Record<string, string>
}

/** How long what the CLI said about itself is trusted before it is asked again. */
const PROBE_TTL_MS = 5 * 60_000
/** How long the identity of the account is kept: every prompt asks, and a sign-in outside the service shows within it. */
const IDENTITY_TTL_MS = 15_000
/** How soon a probe that found the CLI not ready looks again (parrot.providers.contract.status_rechecked): an apply may have just installed or signed it in. */
const NOT_READY_PROBE_TTL_MS = 30_000
/** How long the CLI may take to answer `initialize` after it starts. */
const START_TIMEOUT_MS = 60_000
/** How much of a transcript is read to describe it. */
const HEAD_BYTES = 64 * 1024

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

const EFFORTS = ["low", "medium", "high", "xhigh", "max"]

/** The models before a CLI has said which it offers: the aliases every version takes. */
const MODELS: Choice[] = [
  { id: "opus", label: "Opus", efforts: EFFORTS },
  { id: "sonnet", label: "Sonnet", efforts: EFFORTS },
  { id: "haiku", label: "Haiku", efforts: [] },
]

const choice = (id: string, label: string, description: string): Choice => ({
  id,
  label,
  description,
  efforts: [],
})

/** Permission modes since 2.1.300, when `manual` and `auto` replaced `default`. */
const MODES: Choice[] = [
  choice("manual", "Ask first", "Ask before edits and commands"),
  choice("auto", "Auto", "A classifier decides what to ask about"),
  choice("acceptEdits", "Accept edits", "Edit files without asking"),
  choice("plan", "Plan", "Plan without changing anything"),
  choice("dontAsk", "Don't ask", "Deny whatever would need asking"),
  choice("bypassPermissions", "Bypass permissions", "Never ask"),
]
const OLD_MODES: Choice[] = [
  choice("default", "Ask first", "Ask before edits and commands"),
  ...MODES.slice(2),
]

/** Claude Code's folder name for a working directory. */
const SIGN_IN_METHODS = [
  { id: "account", label: "Claude account", help: "Open a page, sign in, and paste the code it shows" },
  { id: "key", label: "Anthropic API key", help: "Paste a key from the Anthropic Console" },
]

const KEY_TEXT =
  "Paste an Anthropic API key. It stays on this machine, in a file only the agent account can read."

export const projectFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-")

export class ClaudeProvider implements Provider {
  readonly id = "claude"
  private probed: { at: number; ttl: number; info: Promise<ProviderInfo> } | undefined
  private offer: { models?: Choice[]; commands?: Command[] } = {}
  private readonly command: string[]
  readonly configDir: string
  private identified: { at: number; digest: string | undefined } | undefined

  constructor(private readonly o: ClaudeOptions = {}) {
    this.command = o.command ?? ["claude"]
    this.configDir = o.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")
  }

  /** Where the API key file is looked for: the service's environment, and what the provider was given. */
  private keyEnv(): Record<string, string | undefined> {
    return { ...process.env, ...this.o.env }
  }

  /** The environment the CLI runs in: ours without a parent Claude Code's markers, and the config folder. */
  env(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...agentKeys(this.keyEnv(), ["ANTHROPIC_API_KEY"]),
      ...this.o.env,
      CLAUDE_CONFIG_DIR: this.configDir,
    }
    for (const v of INHERITED) delete env[v]
    // A token of a subscription, made for one's own scripts, is never handed to a CLI the service runs: a
    // subscription is signed in to by the person it belongs to, through the CLI's own login.
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    return env
  }

  /** Forgets what the last probe found, so the next listing looks again. */
  refresh() {
    this.probed = undefined
    this.identified = undefined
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
      commands: this.offer.commands ?? base.commands,
    }
  }

  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: "Claude Code",
      status: "ready",
      features: FEATURES,
      models: MODELS,
      efforts: EFFORTS.map((e) => ({
        id: e,
        label: e === "xhigh" ? "Extra high" : e[0]!.toUpperCase() + e.slice(1),
        efforts: [],
      })),
      modes: MODES,
      commands: [],
    }
    const v = await probe([...this.command, "--version"], this.env())
    if ("error" in v || v.code !== 0) {
      return {
        ...info,
        status: "missing",
        detail: `${this.command[0]} --version failed: install Claude Code, or put it on the PATH`,
      }
    }
    const { version, parts } = versionOf(v.stdout)
    if (version) info.version = version
    if (older(parts, [2, 1, 0]))
      return {
        ...info,
        status: "unsupported",
        detail: `Claude Code ${version} is older than 2.1, which the provider needs`,
      }
    if (older(parts, [2, 1, 300])) info.modes = OLD_MODES
    // The CLI's own status decides, as it does for the CLI itself: a key in the environment is not taken for
    // a sign-in here. Only `loggedIn` and the kind of credential are read, so the account's details stay out
    // of the service, and the key is never sent anywhere by the service.
    const a = await probe([...this.command, "auth", "status", "--json"], this.env())
    let auth: { loggedIn?: unknown; authMethod?: unknown } = {}
    if ("stdout" in a)
      try {
        auth = JSON.parse(a.stdout)
      } catch {}
    if (auth.loggedIn === false)
      return {
        ...info,
        status: "signedOut",
        detail: "Claude Code is not signed in: sign in through Providers.signIn",
      }
    if (auth.loggedIn !== true)
      return { ...info, status: "error", detail: `${this.command[0]} auth status gave no answer` }
    info.credential = auth.authMethod === "api_key" ? "apiKey" : "account"
    return info
  }

  /**
   * A digest of the account that `claude auth status --json` names, its organisation and email. Only what the
   * official status prints is read, never a credential, and only the digest is kept. Asked at most every 15
   * seconds, since every prompt asks.
   */
  async identity(): Promise<string | undefined> {
    if (this.identified && Date.now() - this.identified.at < IDENTITY_TTL_MS) return this.identified.digest
    const a = await probe([...this.command, "auth", "status", "--json"], this.env())
    let digest: string | undefined
    if ("stdout" in a)
      try {
        const { email, orgId } = JSON.parse(a.stdout) as { email?: unknown; orgId?: unknown }
        const parts = [orgId, email].map((x) => (typeof x === "string" ? x.trim().toLowerCase() : ""))
        if (parts.some(Boolean)) digest = createHash("sha256").update(parts.join("\n")).digest("hex")
      } catch {}
    this.identified = { at: Date.now(), digest }
    return digest
  }

  /**
   * Signs in with an API key, which the service keeps for the account it runs as and gives to the CLI in its
   * environment, or with an account: `claude auth login` prints the page to open and waits for the code that
   * page shows, which goes to its standard input.
   */
  async signIn(flow: SignInFlow, signal: AbortSignal, method?: string) {
    if (method === "key") {
      setAgentKey("ANTHROPIC_API_KEY", await askKey(flow, KEY_TEXT), this.keyEnv())
      return
    }
    // A key in the environment would be used instead of the account the person is about to sign in to, so the
    // login runs without one. The key itself goes only once the login has succeeded: a cancelled login must
    // leave the person with the key that worked.
    await runLogin({
      command: [...this.command, "auth", "login"],
      env: { ...this.env(), ANTHROPIC_API_KEY: undefined },
      flow,
      signal,
      read: (out) => {
        const url = firstUrl(out)
        const prompt = /paste code here/i.test(out)
        return { ...(url ? { url } : {}), prompt, complete: !!url && prompt }
      },
      text: () => "Open the page, sign in with your Anthropic account, and paste the code it shows.",
    })
    clearAgentKey("ANTHROPIC_API_KEY", this.keyEnv())
  }

  async signOut() {
    const hadKey = clearAgentKey("ANTHROPIC_API_KEY", this.keyEnv())
    // A CLI that was signed in with a key only has no account to sign out of, and may say so.
    await runShort([...this.command, "auth", "logout"], this.env()).catch((e) => {
      if (!hadKey) throw e
    })
  }

  /** What a running CLI said it offers, which every later listing shows. */
  learn(offer: ClaudeOffer) {
    if (offer.models?.length) this.offer.models = offer.models
    if (offer.commands) this.offer.commands = offer.commands
  }

  checkPrompt(prompt: PromptPayload) {
    checkPrompt(prompt)
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    // Since 2.1.300 the CLI takes `manual` and reports the same mode as `default`, its older name.
    const manual = (await this.info()).modes.some((m) => m.id === "manual")
    const b = new ClaudeBinding(this, opts, manual ? renamingDefault(sink) : sink)
    await b.spawn(opts.resume?.id)
    return b
  }

  /** The transcript of a session, where the CLI writes it. */
  transcript(cwd: string, id: string) {
    return join(this.configDir, "projects", projectFolder(cwd), `${id}.jsonl`)
  }

  async discover(q: { under?: string; limit?: number }): Promise<Recorded[]> {
    const root = join(this.configDir, "projects")
    const prefix = q.under ? projectFolder(q.under.replace(/\/$/, "")) : ""
    const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(
      (d) => d.isDirectory() && d.name.startsWith(prefix),
    )
    const files: { path: string; at: Date }[] = []
    for (const f of folders) {
      const dir = join(root, f.name)
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith(".jsonl")) continue
        const st = await stat(join(dir, name)).catch(() => undefined)
        if (st?.isFile()) files.push({ path: join(dir, name), at: st.mtime })
      }
    }
    files.sort((a, b) => b.at.getTime() - a.at.getTime())
    const limit = q.limit ?? 50
    const out: Recorded[] = []
    for (const f of files) {
      if (out.length >= limit) break
      const meta = await describe(f.path)
      if (!meta.cwd || !meta.title) continue
      if (q.under && !within(meta.cwd, q.under)) continue
      out.push({
        native: { id: basename(f.path, ".jsonl"), path: f.path },
        cwd: meta.cwd,
        title: meta.title,
        updatedAt: f.at,
      })
    }
    return out
  }

  async open(native: NativeRef, sink: Sink, o: { follow: boolean; signal: AbortSignal }): Promise<Recorded> {
    const path = native.path ?? (await this.find(native.id))
    if (!path)
      throw new Error(`no transcript of session ${native.id} under ${join(this.configDir, "projects")}`)
    const reader = new ClaudeTranscript(sink)
    const tail = new LineTail(path, (l) => reader.line(l))
    await tail.read()
    if (!reader.meta.cwd) throw new Error(`${path} is not a Claude Code transcript`)
    if (o.follow) tail.follow(o.signal)
    return {
      native: { id: native.id, path },
      cwd: reader.meta.cwd,
      title: reader.meta.title ?? "",
      updatedAt: (await stat(path)).mtime,
    }
  }

  private async find(id: string): Promise<string | undefined> {
    const root = join(this.configDir, "projects")
    for (const d of await readdir(root).catch(() => [] as string[])) {
      const path = join(root, d, `${id}.jsonl`)
      if (
        await stat(path)
          .then((s) => s.isFile())
          .catch(() => false)
      )
        return path
    }
    return undefined
  }

  get cliCommand() {
    return this.command
  }
}

/** The session's folder and title, from the start of its transcript. */
async function describe(path: string): Promise<{ cwd?: string; title?: string }> {
  const reader = new ClaudeTranscript(QUIET)
  for (const l of await headLines(path, HEAD_BYTES)) {
    reader.line(l)
    if (reader.meta.cwd && reader.meta.title) break
  }
  return reader.meta
}

/** The sink with the mode `default` reported as `manual`. */
function renamingDefault(sink: Sink): Sink {
  return { ...sink, settings: (s) => sink.settings(s.mode === "default" ? { ...s, mode: "manual" } : s) }
}

/** One run of `claude -p` for a session. */
export class ClaudeBinding implements Binding {
  private proc: CliProcess | undefined
  private protocol: ClaudeProtocol | undefined
  private running = false
  /** Messages written that the CLI has not yet taken. */
  private untaken = 0
  private interrupting = false
  /** The CLI is being started again to apply settings, so its exit is not an end. */
  private respawning = false
  private closing = false
  /** The CLI is starting: a failure then is the start's error, not an end of the session. */
  private starting = false
  private settings: Settings
  private pending: Settings | undefined
  private sessionId: string | undefined
  /** The CLI is being started again: what is written waits for the new one, which takes the old one's place. */
  private restarting: Promise<void> | undefined

  constructor(
    private readonly provider: ClaudeProvider,
    private readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {
    this.settings = { model: opts.model, effort: opts.effort, mode: opts.mode }
  }

  /** Starts the CLI, resuming the session when it has one, and waits until it answers. */
  async spawn(resume: string | undefined) {
    this.starting = true
    try {
      await this.launch(resume)
    } finally {
      this.starting = false
    }
  }

  private async launch(resume: string | undefined) {
    const id = resume ?? crypto.randomUUID()
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--replay-user-messages",
      "--permission-prompt-tool",
      "stdio",
      ...(resume ? ["--resume", resume] : ["--session-id", id]),
      ...(this.settings.model ? ["--model", this.settings.model] : []),
      ...(this.settings.effort ? ["--effort", this.settings.effort] : []),
      ...(this.settings.mode ? ["--permission-mode", this.settings.mode] : []),
    ]
    const protocol = new ClaudeProtocol(this.sink, (l) => this.proc?.write(l), {
      onTurnEnd: (end) => this.turnEnded(end),
      onReplay: () => {
        this.untaken = Math.max(0, this.untaken - 1)
      },
      onOffer: (o) => this.provider.learn(o),
    })
    protocol.sessionId = id
    this.protocol = protocol
    let proc: CliProcess
    try {
      proc = await CliProcess.start([...this.provider.cliCommand, ...args], {
        cwd: this.opts.cwd,
        env: this.provider.env(),
        onLine: (l) => protocol.line(l),
      })
    } catch (e) {
      throw new Error(`cannot start ${this.provider.cliCommand[0]}: ${(e as Error).message}`)
    }
    this.proc = proc
    const exited = proc.exited.then((x) => {
      protocol.closed(`Claude Code exited${x.stderr ? `: ${x.stderr}` : ""}`)
      return x
    })
    void exited.then((x) => this.exited(proc, x.code, x.stderr))
    try {
      await protocol.initialize(START_TIMEOUT_MS)
    } catch (e) {
      await proc.stop(500)
      const x = await exited
      throw new Error(x.stderr || (e as Error).message)
    }
    this.sessionId = id
    this.sink.native({ id, path: this.provider.transcript(this.opts.cwd, id) })
  }

  async send(prompt: PromptPayload) {
    await this.restarted()
    this.running = true
    this.interrupting = false
    this.write(prompt)
  }

  async steer(prompt: PromptPayload) {
    await this.restarted()
    this.write(prompt)
  }

  async interrupt() {
    if (!this.running) return
    this.interrupting = true
    await this.protocol!.request("interrupt", {}, 15_000)
  }

  async answer(request: string, answer: Answer) {
    if (!this.protocol!.answer(request, answer)) throw new Error(`Claude Code has no open request ${request}`)
  }

  async configure(s: Settings) {
    await this.restarted()
    // Each setting is recorded as soon as the CLI has taken it, so a failure of a later one leaves the
    // session showing what the CLI really runs with.
    if (s.model) {
      await this.protocol!.request("set_model", { model: s.model })
      this.settings.model = s.model
      this.sink.settings({ model: s.model })
    }
    if (s.mode) {
      await this.protocol!.request("set_permission_mode", { mode: s.mode })
      this.settings.mode = s.mode
      this.sink.settings({ mode: s.mode })
    }
    // The effort is a flag of the CLI: it takes effect when the CLI starts again, before the next turn.
    if (s.effort) {
      if (this.running) this.pending = { ...this.pending, effort: s.effort }
      else {
        // The restart reads the effort from the settings, and a restart that fails leaves the old one.
        const before = this.settings.effort
        this.settings.effort = s.effort
        try {
          await this.respawn()
        } catch (e) {
          this.settings.effort = before
          throw e
        }
      }
      this.settings.effort = s.effort
      this.sink.settings({ effort: s.effort })
    }
  }

  async close() {
    this.closing = true
    await this.proc?.stop()
  }

  private write(prompt: PromptPayload) {
    // A CLI that has ended cannot take the prompt, which must not look as if it had.
    if (!this.proc?.write(this.protocol!.userMessage(prompt))) throw new Error("Claude Code is not running")
    this.untaken++
  }

  /** Resolves once a restart in progress is over, and rejects when it failed. */
  private async restarted() {
    while (this.restarting) await this.restarting
  }

  private turnEnded(end: TurnEnd) {
    const status = this.interrupting && end.status !== "failed" ? "interrupted" : end.status
    this.sink.turnEnded({ ...end, status })
    // A message the CLI had not taken when the turn ended starts a turn of its own.
    if (this.untaken > 0) {
      this.sink.turnStarted()
      return
    }
    this.running = false
    this.interrupting = false
    if (this.pending) {
      this.pending = undefined
      // A failed restart is reported as the CLI's end; there is nobody to throw to.
      void this.respawn().catch(() => {})
    }
  }

  /**
   * Starts the CLI again on the same session, so flags that changed take effect. Restarts run one after
   * another, and writes wait for them, so none goes to the CLI that is ending. A restart that fails ends
   * the session's run, as a CLI that crashed would.
   */
  private respawn(): Promise<void> {
    const after = (this.restarting ?? Promise.resolve()).catch(() => {})
    const p = after.then(async () => {
      this.respawning = true
      try {
        await this.proc?.stop()
        await this.spawn(this.sessionId)
      } catch (e) {
        this.sink.exited(`Claude Code did not start again: ${(e as Error).message}`)
        throw e
      } finally {
        this.respawning = false
      }
    })
    this.restarting = p
    const clear = () => {
      if (this.restarting === p) this.restarting = undefined
    }
    p.then(clear, clear)
    return p
  }

  private exited(proc: CliProcess, code: number | null, stderr: string) {
    if (proc !== this.proc || this.closing) {
      if (this.closing && proc === this.proc) this.sink.exited()
      return
    }
    if (this.respawning || this.starting) return
    this.running = false
    this.sink.exited(code === 0 ? undefined : stderr || `Claude Code exited with code ${code}`)
  }
}
