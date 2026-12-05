// The file that keeps an API key for an agent CLI that reads it from its environment: who can read it, and what
// comes of setting and clearing a key.
import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentKeys, clearAgentKey, hasAgentKey, isKey, setAgentKey } from "../src/agent-keys"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function keyFile(text?: string, mode = 0o600): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "parrot-keys-"))
  dirs.push(dir)
  const file = join(dir, "config", "agents.env")
  if (text !== undefined) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    chmodSync(file, mode)
  }
  return { PARROT_AGENT_KEYS: file }
}

const FILE = "ANTHROPIC_API_KEY=sk-made-up-a\nOPENAI_API_KEY=sk-made-up-o\nOTHER=x\n=y\nNOVALUE=\n"

describe("reading the key file", () => {
  test("gives the keys it names, one variable for each provider, and nothing else", () => {
    expect(agentKeys(keyFile(FILE))).toEqual({
      ANTHROPIC_API_KEY: "sk-made-up-a",
      OPENAI_API_KEY: "sk-made-up-o",
    })
  })

  test("is not used when others can read it", () => {
    expect(agentKeys(keyFile(FILE, 0o640))).toEqual({})
    expect(agentKeys(keyFile(FILE, 0o604))).toEqual({})
    expect(hasAgentKey("ANTHROPIC_API_KEY", keyFile(FILE, 0o640))).toBe(false)
  })

  test("is not an error when there is none", () => {
    expect(agentKeys({ PARROT_AGENT_KEYS: "/nonexistent/agents.env" })).toEqual({})
  })

  test("yields to a variable the service was started with", () => {
    const env = { ...keyFile(FILE), ANTHROPIC_API_KEY: "sk-made-up-set" }
    expect(agentKeys(env).ANTHROPIC_API_KEY).toBeUndefined()
    expect(hasAgentKey("ANTHROPIC_API_KEY", env)).toBe(true)
  })
})

describe("writing the key file", () => {
  test("creates a folder and a file that only the owner can read, from the first moment", () => {
    const env = keyFile()
    setAgentKey("ANTHROPIC_API_KEY", "sk-made-up-new", env)
    const file = env.PARROT_AGENT_KEYS as string
    expect(readFileSync(file, "utf8")).toBe("ANTHROPIC_API_KEY=sk-made-up-new\n")
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
    // No half-written copy is left behind.
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false)
  })

  test("replaces the key it holds, and clearing it removes the file when nothing else is in it", () => {
    const env = keyFile("ANTHROPIC_API_KEY=sk-made-up-old\n")
    setAgentKey("ANTHROPIC_API_KEY", "sk-made-up-new", env)
    expect(agentKeys(env)).toEqual({ ANTHROPIC_API_KEY: "sk-made-up-new" })
    expect(clearAgentKey("ANTHROPIC_API_KEY", env)).toBe(true)
    expect(existsSync(env.PARROT_AGENT_KEYS as string)).toBe(false)
    expect(clearAgentKey("ANTHROPIC_API_KEY", env)).toBe(false)
  })

  test("refuses a key that is not one word, without saying what it was", () => {
    const env = keyFile()
    for (const bad of ["", "two words", "line\nbreak", "tab\tbed", "\u001b[31mred"]) {
      expect(isKey(bad)).toBe(false)
      expect(() => setAgentKey("ANTHROPIC_API_KEY", bad, env)).toThrow("an API key is one word")
      try {
        setAgentKey("ANTHROPIC_API_KEY", bad, env)
      } catch (e) {
        expect((e as Error).message).toBe("an API key is one word, with no spaces or line breaks in it")
      }
    }
    expect(existsSync(env.PARROT_AGENT_KEYS as string)).toBe(false)
  })
})

describe("keys by provider", () => {
  test("the file may hold a key for each provider, and a CLI is handed only the ones it takes", () => {
    const env = keyFile(
      "ANTHROPIC_API_KEY=sk-made-up-a\nOPENAI_API_KEY=sk-made-up-o\nOPENROUTER_API_KEY=sk-made-up-r\n",
    )
    expect(agentKeys(env)).toEqual({
      ANTHROPIC_API_KEY: "sk-made-up-a",
      OPENAI_API_KEY: "sk-made-up-o",
      OPENROUTER_API_KEY: "sk-made-up-r",
    })
    expect(agentKeys(env, ["ANTHROPIC_API_KEY"])).toEqual({ ANTHROPIC_API_KEY: "sk-made-up-a" })
    expect(agentKeys(env, [])).toEqual({})
  })
})
