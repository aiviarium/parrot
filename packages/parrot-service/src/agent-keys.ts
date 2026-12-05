// The API key the service keeps for an agent CLI that reads it from its environment: a file of NAME=KEY lines,
// `~/.config/parrot/agents.env` or the file `$PARROT_AGENT_KEYS` names, which only the agent account can read.
// A sign-in with the apiKey method writes it and signing out removes it. The file is read each time a CLI
// starts, so a new key reaches the next session with no restart. A file that others can read is not used, and
// the keys are never logged. Each provider is handed only the variables its CLI takes, never the others'.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/** The variables the file may set, each a provider's own. Others in it are ignored. */
export const AGENT_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"] as const
export type AgentKeyName = (typeof AGENT_KEY_NAMES)[number]

export function agentKeysFile(env: Record<string, string | undefined> = process.env): string {
  return env.PARROT_AGENT_KEYS || join(homedir(), ".config", "parrot", "agents.env")
}

/** The lines of the file by name, or none when there is no file or others can read it. */
function stored(file: string): Map<string, string> {
  const out = new Map<string, string>()
  try {
    if (statSync(file).mode & 0o077) return out
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const at = line.indexOf("=")
      if (at < 1) continue
      const name = line.slice(0, at).trim()
      const value = line.slice(at + 1).trim()
      if (value && (AGENT_KEY_NAMES as readonly string[]).includes(name)) out.set(name, value)
    }
  } catch {}
  return out
}

/**
 * The keys in the file that a CLI takes, by variable name: the ones in `names`, which is a provider's own list.
 * Empty when there is no file, or when others can read it. Variables the environment already sets win, so that
 * whoever starts the service by hand can override the file.
 */
export function agentKeys(
  env: Record<string, string | undefined> = process.env,
  names: readonly AgentKeyName[] = AGENT_KEY_NAMES,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of stored(agentKeysFile(env)))
    if ((names as readonly string[]).includes(name) && !env[name]) out[name] = value
  return out
}

/** Whether the file holds a key for the name, whatever the environment sets. */
export function hasAgentKey(name: AgentKeyName, env: Record<string, string | undefined> = process.env) {
  return stored(agentKeysFile(env)).has(name)
}

/** A key is one word of printable characters: it is written to a file by lines and typed to a terminal. */
export function isKey(key: string): boolean {
  return /^[\x21-\x7e]{1,4096}$/.test(key)
}

/** Writes the file closed to others from the moment it exists: no moment when its key can be read. */
function write(file: string, lines: Map<string, string>) {
  if (!lines.size) return rmSync(file, { force: true })
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${[...lines].map(([n, v]) => `${n}=${v}`).join("\n")}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}

/** Keeps a key for the name, replacing the one there. The key is never part of an error. */
export function setAgentKey(
  name: AgentKeyName,
  key: string,
  env: Record<string, string | undefined> = process.env,
) {
  if (!isKey(key)) throw new Error("an API key is one word, with no spaces or line breaks in it")
  const file = agentKeysFile(env)
  const lines = stored(file)
  lines.set(name, key)
  write(file, lines)
}

/** Removes the key for the name. Answers whether there was one. */
export function clearAgentKey(name: AgentKeyName, env: Record<string, string | undefined> = process.env) {
  const file = agentKeysFile(env)
  const lines = stored(file)
  const had = lines.delete(name)
  if (had) write(file, lines)
  return had
}
