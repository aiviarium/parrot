// The check that no code reads what a provider's CLI keeps secret: it finds each kind of read, passes the
// repository as it is, and fails a stale entry of its allowlist.
import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { check, scan } from "../../../scripts/check-credentials"
import { folder } from "./helpers"

function tree(files: Record<string, string>): string {
  const root = folder()
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return root
}

describe("the check for credential reads", () => {
  test("finds a CLI's credential files, token variables and keychain entries", () => {
    const root = tree({
      "packages/a/src/x.ts": [
        'const a = join(home, ".claude", ".credentials.json")',
        'const b = readFileSync(join(homedir(), ".codex/auth.json"))',
        'const c = "~/.pi/agent/auth.json"',
        'const d = "~/.local/share/opencode/auth.json"',
        "const e = process.env.CLAUDE_CODE_OAUTH_TOKEN",
        "const f = env.ANTHROPIC_AUTH_TOKEN",
        'run("security find-generic-password -s Claude Code-credentials")',
      ].join("\n"),
    })
    const hits = scan(root)
    expect(hits.map((h) => `${h.line}:${h.rule}`)).toEqual([
      "1:credential-file",
      "2:credential-file",
      "3:credential-file",
      "4:credential-file",
      "5:token-variable",
      "6:token-variable",
      "7:keychain",
    ])
  })

  test("leaves what is not a credential alone", () => {
    const root = tree({
      "packages/a/src/y.ts": [
        "const key = env.ANTHROPIC_API_KEY",
        "const hub = process.env.PARROT_TOKEN",
        'const auth = "auth login"',
        'const file = join(dir, "sessions.json")',
        'const oauth = "oauth"',
      ].join("\n"),
      "packages/a/node_modules/z.ts": 'const a = ".credentials.json"',
    })
    expect(scan(root)).toEqual([])
  })

  test("passes this repository, and every entry of the allowlist still matches something", () => {
    expect(check()).toEqual([])
  })

  test("fails a file that reads a credential, and a stale entry", () => {
    const root = tree({ "packages/a/src/x.ts": 'readFileSync(join(home, ".codex", "auth.json"))' })
    const problems = check(root)
    expect(problems.some((p) => p.startsWith("packages/a/src/x.ts:1: a CLI's credential file"))).toBe(true)
    expect(problems.some((p) => p.includes("matches nothing"))).toBe(true)
  })
})
