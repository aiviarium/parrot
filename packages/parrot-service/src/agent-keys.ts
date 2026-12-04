// API keys for the agent CLIs, from the file the `parrot/agents` feature writes for the agent account:
// `~/.config/parrot/agents.env`, or the file `$PARROT_AGENT_KEYS` names. Its lines are NAME=KEY. The file is
// read each time a CLI starts, so a key set by an apply reaches the next session with no restart. A file that
// others can read is not used, and the keys are never logged.
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** The variables the file may set. Others in it are ignored. */
export const AGENT_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] as const

export function agentKeysFile(env: Record<string, string | undefined> = process.env): string {
  return env.PARROT_AGENT_KEYS || join(homedir(), ".config", "parrot", "agents.env")
}

/**
 * The keys in the file, by variable name. Empty when there is no file, or when others can read it. Variables the
 * environment already sets win, so that whoever starts the service by hand can override the file.
 * `omit` leaves out names a provider takes another way.
 */
export function agentKeys(
  env: Record<string, string | undefined> = process.env,
  omit: readonly string[] = [],
): Record<string, string> {
  const file = agentKeysFile(env)
  let text: string
  try {
    if (statSync(file).mode & 0o077) return {}
    text = readFileSync(file, "utf8")
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const at = line.indexOf("=")
    if (at < 1) continue
    const name = line.slice(0, at).trim()
    const value = line.slice(at + 1).trim()
    if (!value || omit.includes(name) || env[name]) continue
    if ((AGENT_KEY_NAMES as readonly string[]).includes(name)) out[name] = value
  }
  return out
}
