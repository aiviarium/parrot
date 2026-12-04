// The feature config a Rookery host gives its service. rookeryd sets ROOKERY_CONFIG to a JSON object of the
// feature's fields, so one command serves every host and what differs is read here.
export interface RookeryConfig {
  /** Agents in terminals, one ID=COMMAND each, as for --terminal. */
  terminals: string[]
  /** Whether to also offer the fake provider. */
  fake: boolean
}

/** What ROOKERY_CONFIG holds, with a default for what it leaves out. Other fields are the plugin's, and ignored. */
export function rookeryConfig(env: Record<string, string | undefined> = process.env): RookeryConfig {
  const out: RookeryConfig = { terminals: [], fake: false }
  const text = env.ROOKERY_CONFIG?.trim()
  if (!text) return out
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch {
    throw new Error("ROOKERY_CONFIG is not JSON")
  }
  if (typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error("ROOKERY_CONFIG is not an object")
  const { terminals, fake } = config as Record<string, unknown>
  if (terminals !== undefined) {
    if (!Array.isArray(terminals) || terminals.some((t) => typeof t !== "string"))
      throw new Error("ROOKERY_CONFIG: terminals is not a list of ID=COMMAND")
    out.terminals = (terminals as string[]).map((t) => t.trim()).filter(Boolean)
  }
  if (fake !== undefined) {
    if (typeof fake !== "boolean") throw new Error("ROOKERY_CONFIG: fake is not true or false")
    out.fake = fake
  }
  return out
}
