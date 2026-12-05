// Adds Parrot's status hooks to, or removes them from, a coding agent CLI's own hook settings: Claude Code's
// ~/.claude/settings.json and Codex's ~/.codex/hooks.json. The hooks run status.sh, which tells the Rookery terminal
// what the agent is doing.
//
//   bun agent-hooks.ts install|remove claude|codex [--home DIR]
//
// It prints one line: `changed: FILE`, `unchanged: FILE` or `skipped: REASON`, and exits 0 for all three. It only
// ever touches the entries it wrote, and leaves a file that does not parse as it is. It reads no credential file.
//
// The merge and the atomic write follow Orca's managed hooks (see THIRD_PARTY_NOTICES.md).
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const SCRIPT = "/usr/local/lib/parrot/hooks/status.sh"
const GUARD = 'if [ -n "${ROOKERY_STATUS_SOCKET-}" ] && [ -x '

type Json = Record<string, unknown>
type Cli = "claude" | "codex"

interface Plan {
  /** The file, under the account's home. */
  file: string
  /** The oldest CLI version whose hook events these are. */
  minimum: [number, number, number]
  events: { name: string; matcher?: string; timeout: number; statusMessage?: string }[]
}

const TOOL = "*"
const PLANS: Record<Cli, Plan> = {
  claude: {
    file: ".claude/settings.json",
    minimum: [2, 1, 78],
    events: [
      { name: "SessionStart" },
      { name: "UserPromptSubmit" },
      { name: "PreToolUse", matcher: TOOL },
      { name: "PostToolUse", matcher: TOOL },
      { name: "PostToolUseFailure", matcher: TOOL },
      { name: "PermissionRequest", matcher: TOOL },
      { name: "Elicitation", matcher: TOOL },
      { name: "ElicitationResult", matcher: TOOL },
      { name: "Stop" },
      { name: "StopFailure" },
      { name: "SessionEnd" },
    ].map((e) => ({ timeout: 10, ...e })),
  },
  codex: {
    file: ".codex/hooks.json",
    minimum: [0, 133, 0],
    events: [
      { name: "SessionStart" },
      { name: "UserPromptSubmit" },
      { name: "PreToolUse" },
      { name: "PostToolUse" },
      { name: "PermissionRequest" },
      { name: "Stop" },
      // Codex caps an interrupt hook's time.
      { name: "Interrupt", timeout: 3 },
    ].map((e) => ({ timeout: 10, statusMessage: "Reporting status", ...e })),
  },
}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

/** The command of one hook: it reports a Claude or Codex event to the terminal, and does nothing elsewhere. */
export function commandFor(cli: Cli, event: string): string {
  return `${GUARD}${SCRIPT} ]; then ${SCRIPT} ${cli} ${event}; else printf '{}\\n'; cat >/dev/null; fi`
}

/** Whether a command is Parrot's. Only a command this installer wrote counts, never one that merely mentions it. */
export function isOurs(command: unknown): boolean {
  return typeof command === "string" && command.startsWith(GUARD) && command.includes(`${SCRIPT} `)
}

const hookIsOurs = (h: unknown) => isObject(h) && isOurs(h.command)

/** The entries of one event without Parrot's commands. An entry that is not an object, or holds none of ours, stays. */
function withoutOurs(entries: unknown[]): unknown[] {
  return entries.flatMap((entry) => {
    if (!isObject(entry)) return [entry]
    const nested = Array.isArray(entry.hooks) ? entry.hooks : []
    const direct = isOurs(entry.command)
    if (!direct && !nested.some(hookIsOurs)) return [entry]
    const next: Json = { ...entry }
    if (direct) delete next.command
    if (nested.some(hookIsOurs)) {
      const kept = nested.filter((h) => !hookIsOurs(h))
      if (kept.length > 0) next.hooks = kept
      else delete next.hooks
    }
    const hasCommand = typeof next.command === "string" || (Array.isArray(next.hooks) && next.hooks.length > 0)
    return hasCommand ? [next] : []
  })
}

/** The config with Parrot's entries for the plan added (when `plan` is given) or removed, and every other entry kept. */
export function merge(config: Json, cli: Cli, plan: Plan["events"] | null): Json {
  if (!plan && config.hooks === undefined) return config
  const hooks: Json = { ...((config.hooks as Json | undefined) ?? {}) }
  const planned = new Set(plan?.map((e) => e.name))
  for (const [event, entries] of Object.entries(hooks)) {
    if (planned.has(event) || !Array.isArray(entries)) continue
    const kept = withoutOurs(entries)
    // An event with none of ours is left as it is, even when it is an empty list.
    if (kept.length === entries.length && kept.every((k, i) => k === entries[i])) continue
    if (kept.length === 0) delete hooks[event]
    else hooks[event] = kept
  }
  for (const e of plan ?? []) {
    const previous = Array.isArray(hooks[e.name]) ? (hooks[e.name] as unknown[]) : []
    const hook: Json = { type: "command", command: commandFor(cli, e.name), timeout: e.timeout }
    if (e.statusMessage) hook.statusMessage = e.statusMessage
    hooks[e.name] = [...withoutOurs(previous), { ...(e.matcher ? { matcher: e.matcher } : {}), hooks: [hook] }]
  }
  return { ...config, hooks }
}

/** Writes the file whole or not at all, keeps its mode and one backup, and makes a new file's folder and file private. */
function write(file: string, text: string): void {
  const target = existsSync(file) ? realpathSync(file) : file
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const existing = existsSync(target)
  const mode = existing ? statSync(target).mode & 0o777 : 0o600
  const tmp = join(dir, `.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`)
  try {
    writeFileSync(tmp, text, { mode, flag: "wx" })
    // A stricter umask would have narrowed the mode the file had.
    chmodSync(tmp, mode)
    if (existing) {
      copyFileSync(target, `${target}.bak`)
      chmodSync(`${target}.bak`, mode)
    }
    renameSync(tmp, target)
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp)
      } catch {
        // The temporary file is only a leftover.
      }
    }
  }
}

/** The CLI's version, or null when it cannot be read. */
function versionOf(cli: Cli): [number, number, number] | null {
  const r = spawnSync(cli, ["--version"], { encoding: "utf8", timeout: 10_000 })
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(`${r.stdout ?? ""}`)
  return r.status === 0 && m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

const atLeast = (v: number[], min: number[]) => {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return (v[i] as number) > (min[i] as number)
  return true
}

/** Does what `action` says for one CLI under `home` and answers the line to print. */
export function run(action: "install" | "remove", cli: Cli, home: string): string {
  const plan = PLANS[cli]
  const file = join(home, plan.file)
  const label = cli === "claude" ? "Claude Code" : "Codex"
  if (action === "install") {
    const v = versionOf(cli)
    if (!v || !atLeast(v, plan.minimum))
      return `skipped: ${label} ${v ? v.join(".") : "(version unknown)"} is older than ${plan.minimum.join(".")}; status comes from the terminal until it updates`
  }
  let config: Json = {}
  if (existsSync(file)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      parsed = undefined
    }
    if (!isObject(parsed) || (parsed.hooks !== undefined && !isObject(parsed.hooks)))
      return `skipped: ${file} does not parse; it was left as it is`
    config = parsed
  }
  const next = merge(config, cli, action === "install" ? plan.events : null)
  // A file with no entry of ours to remove is not rewritten, whatever its formatting.
  if (JSON.stringify(next) === JSON.stringify(config)) return `unchanged: ${file}`
  write(file, `${JSON.stringify(next, null, 2)}\n`)
  return `changed: ${file}`
}

if (import.meta.main) {
  const [action, cli, ...rest] = process.argv.slice(2)
  const at = rest.indexOf("--home")
  const home = at >= 0 && rest[at + 1] ? (rest[at + 1] as string) : homedir()
  if ((action !== "install" && action !== "remove") || (cli !== "claude" && cli !== "codex")) {
    console.error("usage: agent-hooks.ts install|remove claude|codex [--home DIR]")
    process.exit(2)
  }
  console.log(run(action, cli, home))
}
