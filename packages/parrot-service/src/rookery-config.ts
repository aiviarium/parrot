// The feature config a Rookery host gives its service. rookeryd sets ROOKERY_CONFIG to a JSON object of the
// feature's fields, so one command serves every host and what differs is read here.
export interface RookeryConfig {
  /** Whether to also offer the fake provider. */
  fake: boolean
  /** How many turns run at once on one provider's account, when the feature says. */
  maxTurns?: number
}

/** What ROOKERY_CONFIG holds, with a default for what it leaves out. Other fields are the plugin's, and ignored. */
export function rookeryConfig(env: Record<string, string | undefined> = process.env): RookeryConfig {
  const out: RookeryConfig = { fake: false }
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
  const { fake, maxTurns } = config as Record<string, unknown>
  if (fake !== undefined) {
    if (typeof fake !== "boolean") throw new Error("ROOKERY_CONFIG: fake is not true or false")
    out.fake = fake
  }
  if (maxTurns !== undefined && maxTurns !== null) {
    if (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1)
      throw new Error("ROOKERY_CONFIG: maxTurns is not a whole number of at least 1")
    out.maxTurns = maxTurns
  }
  return out
}
