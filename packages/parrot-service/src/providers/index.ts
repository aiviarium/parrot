// The providers a service runs unless told otherwise: one for each agent CLI Parrot speaks to. A provider
// whose CLI is not installed is listed as missing.
import type { Provider } from "../provider"
import { ClaudeProvider } from "./claude"
import { CodexProvider } from "./codex"

export function builtinProviders(): Provider[] {
  return [new ClaudeProvider(), new CodexProvider()]
}
