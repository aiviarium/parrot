// Signing in to an agent CLI outside any session: the CLI's own login command runs as the account the service
// runs as, and what a person has to do is read from what it prints. The CLI keeps its own credentials, so the
// service never sees a token.
import { type ChildProcess, spawn } from "node:child_process"
import type { EventEmitter } from "node:events"

/** What a person has to do for a sign-in to go on. */
export interface SignInStepInfo {
  text: string
  /** The page to open. */
  url?: string
  /** A code to enter there. */
  code?: string
}

/** What a provider's sign-in tells the person, and asks of them. */
export interface SignInFlow {
  /** A step with nothing to send back: the CLI goes on when the person has done it. */
  show(step: SignInStepInfo): void
  /** A step whose answer is a code the person pastes back. Rejects when the sign-in ends first. */
  ask(step: SignInStepInfo): Promise<string>
}

/** How long a sign-in may take: the codes the CLIs hand out last 15 minutes. */
export const SIGN_IN_TIMEOUT_MS = 15 * 60_000

/** How long to wait for more output when the CLI has shown part of what a person needs. */
const QUIET_MS = 1_500

/** How much of the CLI's output is kept. */
const KEPT = 16 * 1024

/** What the output of a login command says so far. */
export interface Reading {
  url?: string
  code?: string
  /** The CLI waits for a code to be pasted. */
  prompt?: boolean
  /** Nothing more is needed to show the step. */
  complete: boolean
}

export interface LoginOptions {
  command: string[]
  env: Record<string, string | undefined>
  flow: SignInFlow
  signal: AbortSignal
  /** The step to show for what the output says, or nothing when it says too little yet. */
  read(output: string): Reading
  /** The text of the step. */
  text(r: Reading): string
  timeoutMs?: number
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape sequences a terminal program writes
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][A-Z0-9]/g

/** The text of what a program wrote, without its colors and cursor movements. */
export function plain(s: string): string {
  return s.replace(ANSI, "").replace(/\r(?!\n)/g, "\n")
}

/** The first web address in the text, without the punctuation that follows it in a sentence. */
export function firstUrl(s: string): string | undefined {
  return /https?:\/\/[^\s"'<>]+/.exec(s)?.[0]?.replace(/[.,;:)\]]+$/, "")
}

/**
 * Runs a CLI's login command until it ends. Resolves when it exits with 0; rejects with what it said when it
 * fails, and when the signal aborts or the time is up it stops it first.
 */
export function runLogin(o: LoginOptions): Promise<void> {
  const [bin, ...args] = o.command
  if (!bin) return Promise.reject(new Error("no command to run"))
  return new Promise((resolve, reject) => {
    if (o.signal.aborted) return reject(new Error("the sign-in was cancelled"))
    const env = Object.fromEntries(
      Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined),
    )
    let child: ChildProcess
    try {
      child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true })
    } catch (e) {
      return reject(e)
    }
    const answered = new Set<string>()
    let output = ""
    let shown = ""
    let quiet: ReturnType<typeof setTimeout> | undefined
    let over = false
    const finish = (err?: Error) => {
      if (over) return
      over = true
      clearTimeout(quiet)
      clearTimeout(limit)
      o.signal.removeEventListener("abort", onAbort)
      if (child.exitCode === null && child.signalCode === null) kill(child)
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => finish(new Error("the sign-in was cancelled"))
    o.signal.addEventListener("abort", onAbort, { once: true })
    const limit = setTimeout(
      () =>
        finish(
          new Error(
            `the sign-in took longer than ${Math.round((o.timeoutMs ?? SIGN_IN_TIMEOUT_MS) / 60_000)} minutes`,
          ),
        ),
      o.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
    )

    const show = (r: Reading) => {
      const step = { text: o.text(r), ...(r.url ? { url: r.url } : {}), ...(r.code ? { code: r.code } : {}) }
      if (r.prompt) {
        o.flow
          .ask(step)
          .then((code) => {
            if (code) answered.add(code)
            if (!over) child.stdin?.write(`${code}\n`)
          })
          .catch(() => {})
      } else o.flow.show(step)
    }
    const look = () => {
      const r = o.read(plain(output))
      if (!r.url && !r.code && !r.prompt) return
      clearTimeout(quiet)
      const key = JSON.stringify([r.url, r.code, !!r.prompt])
      if (key === shown) return
      const emit = () => {
        if (over || key === shown) return
        shown = key
        show(r)
      }
      if (r.complete) emit()
      else quiet = setTimeout(emit, QUIET_MS)
    }
    const take = (b: Buffer) => {
      output = (output + b.toString("utf8")).slice(-KEPT)
      look()
    }
    child.stdout?.on("data", take)
    child.stderr?.on("data", take)
    child.stdin?.on("error", () => {})
    // The typings of ChildProcess hide its EventEmitter methods from this TypeScript, though it is one.
    const events = child as unknown as EventEmitter
    events.once("error", (e: Error) => finish(e))
    events.once("exit", (code: number | null, signal: string | null) => {
      if (code === 0) return finish()
      // A CLI may echo a refused code back, and a code is as good as a key: it is not told.
      let said = plain(output).trim().split("\n").slice(-3).join(" ")
      for (const c of answered) said = said.split(c).join("[code]")
      said = said.slice(0, 300)
      finish(
        new Error(`${bin} ended ${signal ? `on ${signal}` : `with code ${code}`}${said ? `: ${said}` : ""}`),
      )
    })
  })
}

/** Runs a command that signs out, or any short command that has to succeed. */
export function runShort(
  command: string[],
  env: Record<string, string | undefined>,
  ms = 30_000,
): Promise<void> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  return runLogin({
    command,
    env,
    signal: ac.signal,
    flow: { show() {}, ask: () => new Promise(() => {}) },
    read: () => ({ complete: true }),
    text: () => "",
    timeoutMs: ms,
  })
    .catch((e: Error) => {
      throw ac.signal.aborted
        ? new Error(`${command.join(" ")} took longer than ${Math.round(ms / 1000)} s`)
        : e
    })
    .finally(() => clearTimeout(timer))
}

function kill(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM")
  } catch {
    child.kill("SIGTERM")
  }
}
