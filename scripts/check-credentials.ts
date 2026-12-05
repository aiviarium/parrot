// Fails when code reads what a provider's CLI keeps secret: its credential files, its token variables, the
// keychain entries it writes. Parrot runs each official CLI and lets it keep its own credentials, and asks the
// CLI's own status command what it is signed in with. A new hit is a mistake to fix, or an entry of ALLOW with the
// reason it is not a read of a credential. An entry that no longer matches fails too, so the list stays honest.
//
//   bun scripts/check-credentials.ts
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "..")

/** What a provider keeps secret. Each has a name for the report. */
const RULES: { id: string; pattern: RegExp; what: string }[] = [
  {
    id: "credential-file",
    pattern:
      /\.credentials\.json|(?<![\w-])auth\.json|\.claude\.json|mcp-auth\.json|opencode[\w./~-]*\/auth\b/,
    what: "a CLI's credential file",
  },
  {
    id: "token-variable",
    pattern: /\b[A-Z][A-Z0-9_]*(?:OAUTH|ACCESS|REFRESH|AUTH)_TOKEN\b/,
    what: "a variable that holds a provider's token",
  },
  {
    id: "keychain",
    pattern: /Claude Code-credentials|find-generic-password|secret-tool\b/,
    what: "a keychain entry of a CLI",
  },
]

/**
 * Where a hit is not a read of a credential. `file` is a path or a folder (ending in /), and `rule` the rule's id.
 * Every entry says why, and has to match at least one hit.
 */
const ALLOW: { file: string; rule: string; why: string }[] = [
  {
    file: "packages/parrot-service/src/providers/claude.ts",
    rule: "token-variable",
    why: "Deletes CLAUDE_CODE_OAUTH_TOKEN from the environment of the CLI it starts, so a subscription token made for someone's scripts never reaches it.",
  },
  {
    file: "rookery-plugin/scripts/try-agents.sh",
    rule: "credential-file",
    why: "Writes made-up credential files for a signed-in CLI, and checks that the agents feature's tasks leave them alone. It reads no credential.",
  },
  {
    file: "packages/parrot-agents/fake/",
    rule: "credential-file",
    why: "The fake CLIs keep their fake sign-ins in a file of the same name as the real CLI's, which is what the tests of the service's own commands run against. They hold no real credential.",
  },
  {
    file: "packages/parrot-service/test/",
    rule: "credential-file",
    why: "Tests read what a fake CLI saved, to check what the service did with it. The files are the fakes' and hold made-up values.",
  },
  {
    file: "packages/parrot-service/test/",
    rule: "token-variable",
    why: "Tests give a provider a made-up token variable to check that it is not handed on.",
  },
]

const SCANNED = /\.(ts|mjs|js|yml|yaml|sh)$/
const SKIPPED = new Set(["node_modules", "dist", ".git", "deps", "site"])
/** This check, which names what it looks for, and its test. */
const SELF = new Set(["scripts/check-credentials.ts", "packages/parrot-service/test/check-credentials.test.ts"])

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else if (SCANNED.test(name) && name !== "generated.ts") yield path
  }
}

interface Hit {
  file: string
  line: number
  rule: string
  what: string
  text: string
}

export function scan(root = ROOT): Hit[] {
  const hits: Hit[] = []
  for (const area of ["packages", "rookery-plugin", "scripts"]) {
    let dir: string
    try {
      dir = join(root, area)
      statSync(dir)
    } catch {
      continue
    }
    for (const path of files(dir)) {
      const file = relative(root, path).split("\\").join("/")
      if (SELF.has(file)) continue
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((text, i) => {
          for (const r of RULES)
            if (r.pattern.test(text))
              hits.push({ file, line: i + 1, rule: r.id, what: r.what, text: text.trim() })
        })
    }
  }
  return hits
}

const allows = (a: (typeof ALLOW)[number], h: Hit) =>
  a.rule === h.rule && (a.file.endsWith("/") ? h.file.startsWith(a.file) : h.file === a.file)

export function check(root = ROOT): string[] {
  const problems: string[] = []
  const hits = scan(root)
  for (const h of hits)
    if (!ALLOW.some((a) => allows(a, h)))
      problems.push(`${h.file}:${h.line}: ${h.what} (${h.rule}): ${h.text.slice(0, 100)}`)
  for (const a of ALLOW)
    if (!hits.some((h) => allows(a, h)))
      problems.push(`allowlist: ${a.file} ${a.rule} matches nothing: remove it`)
  for (const a of ALLOW) if (!a.why.trim()) problems.push(`allowlist: ${a.file} ${a.rule} has no reason`)
  return problems
}

if (import.meta.main) {
  const problems = check()
  if (problems.length) {
    console.error(
      `Code reads what a provider's CLI keeps secret. Ask the CLI's own status command instead, or add the line to ALLOW in scripts/check-credentials.ts with the reason:\n`,
    )
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
  console.log("credentials: no code reads a provider's credential files or token variables")
}
