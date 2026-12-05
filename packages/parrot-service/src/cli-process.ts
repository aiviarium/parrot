// An agent CLI as a child process that speaks lines of JSON on its standard input and output. It runs in a
// process group of its own, so stopping it also stops what it started, such as a shell command of a tool.
//
// A CLI must not outlive the service that started it, as it would go on using quota and ports with nobody
// to hear it. Where the platform has a parent-death signal, the CLI asks for one. A ledger the service sets
// records every CLI and its process group, so the next start can end those a crash left behind.
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import type { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import type { StoredProcess } from "./store"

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

/** Where the service writes down the CLIs it started and sees end. */
export interface ProcessLedger {
  started(process: StoredProcess): void
  ended(pid: number): void
}

let ledger: ProcessLedger | undefined

/** Has every CLI started from now on recorded in the ledger, until the returned function is called. */
export function recordProcesses(l: ProcessLedger): () => void {
  ledger = l
  return () => {
    if (ledger === l) ledger = undefined
  }
}

/**
 * What tells a process from a later one that got the same pid: when it started. Undefined when the
 * platform doesn't say, which makes a process one that is never ended by its pid alone.
 */
export function processIdentity(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      // The command's name is in parentheses and may hold spaces; the start time is the 20th field after it.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      return stat
        .slice(stat.lastIndexOf(")") + 2)
        .split(" ")[19]
        ?.trim()
    }
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 })
    return r.status === 0 ? r.stdout.trim() || undefined : undefined
  } catch {
    return undefined
  }
}

/**
 * Ends what a crashed service left running: each recorded process whose start time is still the recorded
 * one has its process group terminated, and killed when it is still there after the grace period. Returns
 * a promise for the end of that, and the processes that were signalled.
 */
export function reap(
  recorded: StoredProcess[],
  graceMs = 3_000,
): { ended: StoredProcess[]; done: Promise<void> } {
  const mine = [process.pid, process.ppid]
  const stale = recorded.filter(
    (p) => p.pid > 1 && !mine.includes(p.pid) && p.identity && processIdentity(p.pid) === p.identity,
  )
  const signal = (pid: number, sig: NodeJS.Signals) => {
    try {
      // The CLI leads its group, so the group is everything it started.
      process.kill(-pid, sig)
    } catch {
      try {
        process.kill(pid, sig)
      } catch {}
    }
  }
  for (const p of stale) signal(p.pid, "SIGTERM")
  const done = stale.length
    ? new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          for (const p of stale) if (processIdentity(p.pid) === p.identity) signal(p.pid, "SIGKILL")
          resolve()
        }, graceMs)
        t.unref?.()
      })
    : Promise.resolve()
  return { ended: stale, done }
}

/**
 * The command with the request for a parent-death signal in front, where the platform has one. Linux sends
 * that signal when the thread that spawned the child ends, not the process, so CLIs must be spawned on the
 * service's main thread; moving the spawning to a worker would end CLIs at random.
 */
function withParentDeath(command: string[]): string[] {
  const [bin] = command
  if (process.platform !== "linux" || !bin) return command
  const setpriv = Bun.which("setpriv")
  // A program that is not there must fail to start, which it does only when nothing wraps it.
  if (!setpriv || !Bun.which(bin)) return command
  return [setpriv, "--pdeathsig", "SIGTERM", ...command]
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

  private constructor(
    private readonly child: ChildProcess,
    private readonly recorded: ProcessLedger | undefined,
  ) {
    child.stderr?.on("data", (b: Buffer) => {
      this.stderr = (this.stderr + b.toString("utf8")).slice(-STDERR_KEPT)
    })
    this.exited = new Promise((resolve) => {
      emitter(child).once("exit", (code: number | null, signal: string | null) => {
        this.done = true
        if (child.pid !== undefined) this.recorded?.ended(child.pid)
        resolve({ code, signal, stderr: this.stderr.trim() })
      })
    })
  }

  /** Starts the program, and resolves once it runs; a program that cannot start rejects. */
  static start(command: string[], o: CliOptions): Promise<CliProcess> {
    if (!command[0]) return Promise.reject(new Error("no command to run"))
    const [bin, ...args] = withParentDeath(command)
    const child = spawn(bin!, args, {
      cwd: o.cwd,
      env: Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined)),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    })
    const p = new CliProcess(child, ledger)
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
      emitter(child).once("spawn", () => {
        const identity = processIdentity(child.pid!)
        if (identity) p.recorded?.started({ pid: child.pid!, identity, program: basename(command[0]!) })
        resolve(p)
      })
      emitter(child).once("error", (e: Error) => reject(e))
    })
  }

  get pid(): number {
    return this.child.pid!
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
