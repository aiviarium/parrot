#!/usr/bin/env node
// A fake Claude Code for tests, in two shapes like the real CLI: with `-p` it speaks stream-json
// (./stream-json.mjs); without, it draws a terminal UI close to the real one (./tui.mjs) that the
// `claude-code` TUI profile reads, and writes the JSONL transcript a terminal driver can follow. Both
// keep what was said in one place per session id, so a session switched from one mode to the other
// resumes with its history. The directives they understand are listed in each. `auth status --json` says it
// is signed in, unless FAKE_CLAUDE_SIGNED_OUT is set. With FAKE_CLAUDE_STATE, a file, it is signed in while
// the file exists: `auth login` prints a page to open, waits for the code on stdin (`fake-code`) and
// creates the file, and `auth logout` removes it.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
const state = process.env.FAKE_CLAUDE_STATE
// Like the real CLI, a key in the environment counts as signed in, and the status says so.
// The account the sign-in was made as: the state file holds the email `auth login` was told by FAKE_CLAUDE_LOGIN_AS,
// as the real status prints the email and organisation of the account.
const identity = () => {
  try {
    const email = readFileSync(state, "utf8").trim()
    return email.includes("@") ? { email, orgId: "org-fake" } : {}
  } catch {
    return {}
  }
}
const signedIn = () =>
  process.env.ANTHROPIC_API_KEY || (state ? existsSync(state) : !process.env.FAKE_CLAUDE_SIGNED_OUT)
if (args.includes("--version")) process.stdout.write("2.1.325 (Claude Code, fake)\n")
else if (args[0] === "auth" && args[1] === "status" && process.env.FAKE_CLAUDE_STATUS_GARBAGE)
  process.stdout.write("something went wrong\n")
else if (args[0] === "auth" && args[1] === "status")
  process.stdout.write(
    `${JSON.stringify({ loggedIn: !!signedIn(), authMethod: process.env.ANTHROPIC_API_KEY ? "api_key" : "fake", ...identity() })}\n`,
  )
else if (args[0] === "auth" && args[1] === "logout") {
  if (state) rmSync(state, { force: true })
  process.stdout.write("Successfully logged out\n")
} else if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write(
    "Opening browser to sign in…\nIf the browser did not open, visit: https://example.com/fake-claude/oauth/authorize?code=true\n\n",
  )
  process.stdout.write("Paste code here if prompted > ")
  const line = await new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin })
    rl.once("line", resolve)
    rl.once("close", () => resolve(undefined))
  })
  if (line?.trim() !== "fake-code") {
    process.stderr.write(`\nLogin failed: invalid code ${line?.trim()}\n`)
    process.exit(1)
  }
  if (state) writeFileSync(state, `${process.env.FAKE_CLAUDE_LOGIN_AS ?? "signed in"}\n`)
  process.stdout.write("\nLogin successful\n")
  process.exit(0)
} else if (args.includes("-p")) await import("./stream-json.mjs")
else await import("./tui.mjs")
