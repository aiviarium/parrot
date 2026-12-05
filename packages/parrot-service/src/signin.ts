// Signing in to an agent CLI outside any session: the CLI's own login command runs as the account the service
// runs as, and what a person has to do is read from what it prints. The CLI keeps its own credentials, so the
// service never sees a token.
import { spawn } from "node:child_process"
import type { EventEmitter } from "node:events"
import { isKey } from "./agent-keys"

/** What a person has to do for a sign-in to go on. */
export interface SignInStepInfo {
  text: string
  /** The page to open. */
  url?: string
  /** A code to enter there. */
  code?: string
  /** The answer is a secret, such as an API key, which a client takes in a password input. */
  secret?: boolean
}

/** What a provider's sign-in tells the person, and asks of them. */
export interface SignInFlow {
  /** A step with nothing to send back: the CLI goes on when the person has done it. */
  show(step: SignInStepInfo): void
  /** A step whose answer is a code the person pastes back. Rejects when the sign-in ends first. */
  ask(step: SignInStepInfo): Promise<string>
}

/**
 * Asks a person for an API key, in a step whose answer a client takes in a password input. An answer that is not
 * one word of printable characters is refused without saying what it was.
 */
export async function askKey(flow: SignInFlow, text: string): Promise<string> {
  const key = await flow.ask({ text, secret: true })
  if (!isKey(key)) throw new Error("an API key is one word, with no spaces or line breaks in it")
  return key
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
  /**
   * Run the command in a terminal of its own, for a CLI that refuses to sign in without one. What it writes is
   * then what a terminal shows, and a code is typed to it as a person would.
   */
  terminal?: boolean
  /** What to type when the output shows something, once each: a menu whose first choice is the one to take. */
  keys?: { when: RegExp; send: string }[]
  /** Written to the command's input, which then ends: what a login that reads a key from a pipe takes. */
  stdin?: string
  /** Text that must never be shown: it is taken out of what an error says the command wrote. */
  secrets?: string[]
}

/** A running login command, in pipes or in a terminal. */
interface Proc {
  readonly done: () => boolean
  write(text: string): void
  /** Writes the text and closes the input. */
  end(text: string): void
  kill(): void
  onData(cb: (text: string) => void): void
  onExit(cb: (code: number | null, signal: string | null) => void): void
  onError(cb: (e: Error) => void): void
}

function inPipes(bin: string, args: string[], env: Record<string, string>): Proc {
  const child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true })
  // The typings of ChildProcess hide its EventEmitter methods from this TypeScript, though it is one.
  const events = child as unknown as EventEmitter
  child.stdin?.on("error", () => {})
  return {
    done: () => child.exitCode !== null || child.signalCode !== null,
    write: (t) => void child.stdin?.write(t),
    end: (t) => void child.stdin?.end(t),
    kill: () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM")
      } catch {
        child.kill("SIGTERM")
      }
    },
    onData: (cb) => {
      child.stdout?.on("data", (b: Buffer) => cb(b.toString("utf8")))
      child.stderr?.on("data", (b: Buffer) => cb(b.toString("utf8")))
    },
    onExit: (cb) => void events.once("exit", cb),
    onError: (cb) => void events.once("error", cb),
  }
}

function inTerminal(bin: string, args: string[], env: Record<string, string>): Proc {
  const decoder = new TextDecoder()
  const listeners: ((t: string) => void)[] = []
  // A line the program writes is not wrapped by the terminal, however wide it is: long URLs stay whole.
  const proc = Bun.spawn([bin, ...args], {
    env,
    terminal: {
      cols: 500,
      rows: 50,
      data: (_t, d) => {
        const text = decoder.decode(d, { stream: true })
        for (const l of listeners) l(text)
      },
    },
  })
  return {
    done: () => proc.exitCode !== null || proc.signalCode !== null,
    write: (t) => void proc.terminal?.write(t),
    end: (t) => void proc.terminal?.write(t),
    kill: () => {
      try {
        process.kill(-proc.pid, "SIGTERM")
      } catch {
        proc.kill("SIGTERM")
      }
    },
    onData: (cb) => void listeners.push(cb),
    // Output that was written just before the end can still be on its way.
    onExit: (cb) =>
      void proc.exited.then((code) =>
        setTimeout(() => cb(code, typeof proc.signalCode === "string" ? proc.signalCode : null), 50),
      ),
    onError: () => {},
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape sequences a terminal program writes
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][A-Z0-9]/g

/** The text of what a program wrote, without its colors and cursor movements. */
export function plain(s: string): string {
  return s.replace(ANSI, "").replace(/\r(?!\n)/g, "\n")
}

/** The first web address that is not this machine's own, such as the one a CLI listens on for a redirect. */
export function publicUrl(s: string): string | undefined {
  for (const m of s.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    const url = m[0].replace(/[.,;:)\]]+$/, "")
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) return url
  }
  return undefined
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
    let proc: Proc
    try {
      proc = (o.terminal ? inTerminal : inPipes)(bin, args, env)
    } catch (e) {
      return reject(e)
    }
    const answered = new Set<string>(o.secrets)
    let output = ""
    let shown = ""
    let shownBase = ""
    let quiet: ReturnType<typeof setTimeout> | undefined
    let over = false
    const finish = (err?: Error) => {
      if (over) return
      over = true
      clearTimeout(quiet)
      clearTimeout(limit)
      o.signal.removeEventListener("abort", onAbort)
      if (!proc.done()) proc.kill()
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
            if (!over) proc.write(o.terminal ? `${code}\r` : `${code}\n`)
          })
          .catch(() => {})
      } else o.flow.show(step)
    }
    const look = () => {
      const r = o.read(plain(output))
      if (!r.url && !r.code && !r.prompt) return
      clearTimeout(quiet)
      const key = JSON.stringify([r.url, r.code, !!r.prompt])
      const base = JSON.stringify([r.url, r.code])
      // What was shown stays shown: the page is not shown again because the CLI goes on, say once a code was typed.
      if (key === shown || (!r.prompt && base === shownBase)) return
      const emit = () => {
        if (over || key === shown) return
        shown = key
        shownBase = base
        show(r)
      }
      if (r.complete) emit()
      else quiet = setTimeout(emit, QUIET_MS)
    }
    const keys = [...(o.keys ?? [])]
    const take = (text: string) => {
      output = (output + text).slice(-KEPT)
      for (const k of [...keys]) {
        if (!k.when.test(plain(output))) continue
        keys.splice(keys.indexOf(k), 1)
        proc.write(k.send)
      }
      look()
    }
    proc.onData(take)
    proc.onError((e) => finish(e))
    if (o.stdin !== undefined) proc.end(o.stdin)
    proc.onExit((code, signal) => {
      if (code === 0) return finish()
      // A CLI may echo a refused code back, and a code is as good as a key: it is not told.
      const said = redact(plain(output).trim().split("\n").slice(-3).join(" "), answered).slice(0, 300)
      finish(
        new Error(`${bin} ended ${signal ? `on ${signal}` : `with code ${code}`}${said ? `: ${said}` : ""}`),
      )
    })
  })
}

/** Parameters and fields whose value is a secret: a code, a token, a key, a password. */
const SECRET_PAIR =
  /\b((?:[a-z0-9_-]*(?:token|secret|password|passwd|credential|assertion)[a-z0-9_-]*|code|code_verifier|state|api[_-]?key|key|sig|signature|session[a-z0-9_-]*))(=|"\s*:\s*")([^&\s"'<>]+)/gi

/**
 * What a failed sign-in may say of what the CLI printed. Each code a person pasted is replaced with `[code]`,
 * and so is each piece of it, since a CLI echoes the part of a pasted address it didn't like. The values of
 * parameters and fields that carry a secret, such as `code`, `token`, `access_token` and `refresh_token`, are
 * replaced with `[redacted]`, whether they are in an address, a form or JSON, as are bearer tokens and
 * strings shaped like an API key. A CLI that prints a credential the service never saw must not leak it either.
 */
export function redact(text: string, answered: Iterable<string> = []): string {
  let out = text
  for (const code of answered) {
    if (!code) continue
    out = out.split(code).join("[code]")
    for (const part of code.split(/[#&=?\s]+/)) if (part.length >= 6) out = out.split(part).join("[code]")
  }
  return out
    .replace(SECRET_PAIR, (_all, name: string, glue: string) => `${name}${glue}[redacted]`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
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
