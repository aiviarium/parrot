// Any agent that speaks the Agent Client Protocol, such as `gemini --experimental-acp`, `claude-agent-acp`
// or `opencode acp`: JSON-RPC on standard input and output, one process per session. Each ACP agent is a
// provider of its own, with an id, a label and the command that starts it.
import { homedir } from "node:os"
import { type AcpOffer, AcpProtocol, abilities, INITIALIZE } from "@aiviarium/parrot-agents/acp"
import type { Answer, Choice, Command, Feature } from "@aiviarium/parrot-api"
import { CliProcess } from "../cli-process"
import type {
  Binding,
  PromptPayload,
  Provider,
  ProviderInfo,
  Settings,
  Sink,
  StartOptions,
} from "../provider"
import { QUIET, withTimeout } from "./records"

export interface AcpAgent {
  /** The provider's id, such as gemini. */
  id: string
  /** Its name for people. The id by default. */
  label?: string
  /** The program and its arguments, such as ["gemini", "--experimental-acp"]. */
  command: string[]
  /** Variables added to the agent's environment. */
  env?: Record<string, string>
}

const PROBE_TTL_MS = 5 * 60_000
/** A probe that found no agent, or one that did not answer, is kept for less: it may be installed meanwhile. */
const FAILED_PROBE_TTL_MS = 30_000
const START_TIMEOUT_MS = 120_000

/** An ACP agent named on the command line as `ID=COMMAND`, the command split at spaces. */
export function acpAgent(spec: string): AcpAgent {
  const i = spec.indexOf("=")
  const id = spec.slice(0, i).trim()
  const command = spec
    .slice(i + 1)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (i <= 0 || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !command.length)
    throw new Error(
      `--acp takes ID=COMMAND, such as gemini="gemini --experimental-acp", not ${JSON.stringify(spec)}`,
    )
  return { id, command }
}

export class AcpProvider implements Provider {
  readonly id: string
  private probed: { at: number; ttl: number; info: Promise<ProviderInfo> } | undefined
  private offer: { models?: Choice[]; efforts?: Choice[]; modes?: Choice[]; commands?: Command[] } = {}

  constructor(readonly agent: AcpAgent) {
    this.id = agent.id
  }

  env(): Record<string, string | undefined> {
    return { ...process.env, ...this.agent.env }
  }

  learn(o: AcpOffer) {
    if (o.models?.length) this.offer.models = o.models
    if (o.efforts?.length) this.offer.efforts = o.efforts
    if (o.modes?.length) this.offer.modes = o.modes
    if (o.commands) this.offer.commands = o.commands
  }

  /** Forgets what the last probe found, so the next listing looks again. */
  refresh() {
    this.probed = undefined
  }

  async info(): Promise<ProviderInfo> {
    if (!this.probed || Date.now() - this.probed.at > this.probed.ttl) {
      const probed = { at: Date.now(), ttl: PROBE_TTL_MS, info: this.probe() }
      void probed.info.then((i) => {
        if (i.status !== "ready") probed.ttl = FAILED_PROBE_TTL_MS
      })
      this.probed = probed
    }
    const base = await this.probed.info
    const live: Feature[] = []
    if (this.offer.models) live.push("liveModel")
    if (this.offer.efforts) live.push("liveEffort")
    if (this.offer.modes) live.push("liveMode")
    return {
      ...base,
      features: base.status === "ready" ? [...base.features, ...live] : base.features,
      models: this.offer.models ?? base.models,
      efforts: this.offer.efforts ?? base.efforts,
      modes: this.offer.modes ?? base.modes,
      commands: this.offer.commands ?? base.commands,
    }
  }

  /** Starts the agent and asks `initialize`, which says what it can do without opening a session. */
  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: this.agent.label ?? this.id,
      status: "ready",
      features: [],
      models: [],
      efforts: [],
      modes: [],
      commands: [],
    }
    const protocol = new AcpProtocol(QUIET, (l) => proc?.write(l))
    let proc: CliProcess | undefined
    try {
      proc = await CliProcess.start(this.agent.command, {
        cwd: homedir(),
        env: this.env(),
        onLine: (l) => protocol.line(l),
      })
    } catch (e) {
      return {
        ...info,
        status: "missing",
        detail: `${this.agent.command[0]} did not start: ${(e as Error).message}`,
      }
    }
    try {
      const init = await withTimeout(
        protocol.request("initialize", INITIALIZE),
        30_000,
        "the agent did not answer initialize",
      )
      const can = abilities(init)
      if (init.agentInfo?.version) info.version = String(init.agentInfo.version)
      if (init.agentInfo?.title && !this.agent.label) info.label = String(init.agentInfo.title)
      info.features = [
        "interrupt",
        "usage",
        ...(can.resume || can.load ? ["resume" as const] : []),
        ...(can.images ? ["images" as const] : []),
        ...(can.files ? ["files" as const] : []),
      ]
      return info
    } catch (e) {
      return { ...info, status: "error", detail: (e as Error).message }
    } finally {
      protocol.closed("done")
      await proc.stop(1_000)
    }
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    const b = new AcpBinding(this, opts, sink)
    await b.spawn()
    return b
  }
}

/** One ACP agent process for a session. */
export class AcpBinding implements Binding {
  private proc: CliProcess | undefined
  private protocol: AcpProtocol | undefined
  private closing = false
  private starting = false

  constructor(
    private readonly provider: AcpProvider,
    private readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {}

  async spawn() {
    this.starting = true
    try {
      const protocol = new AcpProtocol(this.sink, (l) => this.proc?.write(l), {
        onOffer: (o) => this.provider.learn(o),
      })
      this.protocol = protocol
      let proc: CliProcess
      try {
        proc = await CliProcess.start(this.provider.agent.command, {
          cwd: this.opts.cwd,
          env: this.provider.env(),
          onLine: (l) => protocol.line(l),
        })
      } catch (e) {
        throw new Error(`cannot start ${this.provider.agent.command[0]}: ${(e as Error).message}`)
      }
      this.proc = proc
      const exited = proc.exited.then((x) => {
        protocol.closed(`the agent exited${x.stderr ? `: ${x.stderr}` : ""}`)
        return x
      })
      void exited.then((x) => this.exited(proc, x.code, x.stderr))
      try {
        await withTimeout(
          protocol.open({
            cwd: this.opts.cwd,
            ...(this.opts.resume ? { resume: this.opts.resume.id } : {}),
            ...(this.opts.model ? { model: this.opts.model } : {}),
            ...(this.opts.effort ? { effort: this.opts.effort } : {}),
            ...(this.opts.mode ? { mode: this.opts.mode } : {}),
          }),
          START_TIMEOUT_MS,
          "the agent did not open the session",
        )
      } catch (e) {
        await proc.stop(500)
        await exited
        throw e
      }
    } finally {
      this.starting = false
    }
  }

  async send(prompt: PromptPayload) {
    await this.protocol!.send(prompt)
  }

  async steer(): Promise<void> {
    throw new Error("an ACP agent takes no prompt while a turn runs")
  }

  async interrupt() {
    this.protocol!.cancel()
  }

  async answer(request: string, answer: Answer) {
    if (!this.protocol!.answer(request, answer)) throw new Error(`the agent has no open request ${request}`)
  }

  async configure(s: Settings) {
    if (s.mode) await this.protocol!.setMode(s.mode)
    if (s.model) await this.protocol!.setModel(s.model)
    if (s.effort) await this.protocol!.setEffort(s.effort)
  }

  async close() {
    this.closing = true
    await this.proc?.stop()
  }

  private exited(proc: CliProcess, code: number | null, stderr: string) {
    if (proc !== this.proc || this.starting) return
    if (this.closing) this.sink.exited()
    else this.sink.exited(code === 0 ? undefined : stderr || `the agent exited with code ${code}`)
  }
}
