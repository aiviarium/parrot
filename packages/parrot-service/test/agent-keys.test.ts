// The API keys the `parrot/agents` feature leaves for the agent account, and how providers use them.
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentKeys } from "../src/agent-keys"
import { ClaudeProvider } from "../src/providers/claude"
import { CodexProvider } from "../src/providers/codex"
import { OpencodeProvider } from "../src/providers/opencode"
import { PiProvider } from "../src/providers/pi"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function keyFile(text: string, mode = 0o600): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "parrot-keys-"))
  dirs.push(dir)
  const file = join(dir, "agents.env")
  writeFileSync(file, text)
  chmodSync(file, mode)
  return { PARROT_AGENT_KEYS: file }
}

const FILE =
  "ANTHROPIC_API_KEY=sk-made-up-a\nOPENAI_API_KEY=sk-made-up-o\nGEMINI_API_KEY=made-up-g\nOTHER=x\n=y\nNOVALUE=\n"

describe("the agents' API key file", () => {
  test("gives the keys it names and nothing else", () => {
    expect(agentKeys(keyFile(FILE))).toEqual({
      ANTHROPIC_API_KEY: "sk-made-up-a",
      OPENAI_API_KEY: "sk-made-up-o",
      GEMINI_API_KEY: "made-up-g",
    })
  })

  test("is not used when others can read it", () => {
    expect(agentKeys(keyFile(FILE, 0o640))).toEqual({})
    expect(agentKeys(keyFile(FILE, 0o604))).toEqual({})
  })

  test("is not an error when there is none", () => {
    expect(agentKeys({ PARROT_AGENT_KEYS: "/nonexistent/agents.env" })).toEqual({})
  })

  test("yields to a variable the service was started with, and to what a provider omits", () => {
    const env = { ...keyFile(FILE), ANTHROPIC_API_KEY: "sk-made-up-set" }
    expect(agentKeys(env).ANTHROPIC_API_KEY).toBeUndefined()
    expect(agentKeys(keyFile(FILE), ["OPENAI_API_KEY"]).OPENAI_API_KEY).toBeUndefined()
  })

  test("reaches the CLIs Parrot starts, except Codex's OpenAI key, which Codex keeps in its own store", () => {
    const saved = process.env.PARROT_AGENT_KEYS
    for (const v of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"]) delete process.env[v]
    process.env.PARROT_AGENT_KEYS = keyFile(FILE).PARROT_AGENT_KEYS
    try {
      expect(new ClaudeProvider().env().ANTHROPIC_API_KEY).toBe("sk-made-up-a")
      expect(new PiProvider().env().OPENAI_API_KEY).toBe("sk-made-up-o")
      expect(new OpencodeProvider().env().GEMINI_API_KEY).toBe("made-up-g")
      const codex = new CodexProvider().env()
      expect(codex.OPENAI_API_KEY).toBeUndefined()
      expect(codex.ANTHROPIC_API_KEY).toBe("sk-made-up-a")
    } finally {
      if (saved === undefined) delete process.env.PARROT_AGENT_KEYS
      else process.env.PARROT_AGENT_KEYS = saved
    }
  })
})
