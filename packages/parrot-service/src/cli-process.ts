// An agent CLI as a child process that speaks lines of JSON on its standard input and output. It runs in a
// process group of its own, so stopping it also stops what it started, such as a shell command of a tool.
import { type ChildProcess, spawn } from "node:child_process"
import type { EventEmitter } from "node:events"

// The typings of ChildProcess hide its EventEmitter methods from this TypeScript, though it is one.
const emitter = (x: object) => x as EventEmitter

/** How much of the CLI's standard error is kept, to say why it ended. */
const STDERR_KEPT = 4096

export interface CliExit {
  code: number | null
  signal: string | null
  /** The end of what it wrote to standard error. */
  stderr: string
}

export interface CliOptions {
  cwd: string
  env: Record<string, string | undefined>
  onLine: (line: string) => void
}

export class CliProcess {
  readonly exited: Promise<CliExit>
  private stderr = ""
  private done = false

  private constructor(private readonly child: ChildProcess) {
    child.stderr?.on("data", (b: Buffer) => {
      this.stderr = (this.stderr + b.toString("utf8")).slice(-STDERR_KEPT)
    })
    this.exited = new Promise((resolve) => {
      emitter(child).once("exit", (code: number | null, signal: string | null) => {
        this.done = true
        resolve({ code, signal, stderr: this.stderr.trim() })
      })
    })
  }

  /** Starts the program, and resolves once it runs; a program that cannot start rejects. */
  static start(command: string[], o: CliOptions): Promise<CliProcess> {
    const [bin, ...args] = command
    if (!bin) return Promise.reject(new Error("no command to run"))
    const child = spawn(bin, args, {
      cwd: o.cwd,
      env: Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined)),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    })
    const p = new CliProcess(child)
    // Lines end at LF alone: readline would also split at U+2028 and U+2029, which JSON strings may hold.
    const decoder = new TextDecoder()
    let partial = ""
    child.stdout!.on("data", (b: Buffer) => {
      const lines = (partial + decoder.decode(b, { stream: true })).split("\n")
      partial = lines.pop() ?? ""
      for (const l of lines) o.onLine(l.endsWith("\r") ? l.slice(0, -1) : l)
    })
    // A write to a CLI that already exited is reported by its exit, not here.
    child.stdin!.on("error", () => {})
    return new Promise((resolve, reject) => {
      emitter(child).once("spawn", () => resolve(p))
      emitter(child).once("error", (e: Error) => reject(e))
    })
  }

  get running() {
    return !this.done
  }

  /** Writes a line, and says whether the CLI could take it: a CLI that has ended or is ending cannot. */
  write(line: string): boolean {
    if (this.done || !this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded)
      return false
    this.child.stdin.write(`${line}\n`)
    return true
  }

  /**
   * Ends the CLI: closes its input, which a CLI in stream mode takes as the end, then terminates its
   * process group if it is still there after the grace period, and kills it after as long again. A server,
   * which reads no input, is terminated at once.
   */
  async stop(graceMs = 3_000, server = false): Promise<CliExit> {
    if (this.done) return this.exited
    this.child.stdin?.end()
    if (!server && (await this.within(graceMs))) return this.exited
    this.signal("SIGTERM")
    if (await this.within(graceMs)) return this.exited
    this.signal("SIGKILL")
    return this.exited
  }

  private signal(sig: NodeJS.Signals) {
    try {
      process.kill(-this.child.pid!, sig)
    } catch {
      this.child.kill(sig)
    }
  }

  private within(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), ms)
      void this.exited.then(() => {
        clearTimeout(t)
        resolve(true)
      })
    })
  }
}

/** Runs a program to its end and returns what it printed, or undefined when it fails or takes too long. */
export async function probe(
  command: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 10_000,
  /** Also read what the command writes to its error output, which some print their status to. */
  withStderr = false,
): Promise<{ stdout: string; code: number } | { error: string }> {
  const [bin, ...args] = command
  return new Promise((resolve) => {
    let out = ""
    let settled = false
    const finish = (r: { stdout: string; code: number } | { error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const child = spawn(bin!, args, {
      env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
      stdio: ["ignore", "pipe", withStderr ? "pipe" : "ignore"],
    })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ error: `${bin} ${args.join(" ")} did not answer in ${timeoutMs} ms` })
    }, timeoutMs)
    child.stdout!.on("data", (b: Buffer) => {
      out += b.toString("utf8")
    })
    child.stderr?.on("data", (b: Buffer) => {
      out += b.toString("utf8")
    })
    emitter(child).once("error", (e: Error) => finish({ error: e.message }))
    emitter(child).once("close", (code: number | null) => finish({ stdout: out, code: code ?? -1 }))
  })
}
