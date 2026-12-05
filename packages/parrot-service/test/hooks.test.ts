// The status hooks of rookery-plugin/hooks/: the installer that adds Parrot's entries to Claude Code's and Codex's
// hook settings, and status.sh, which turns a hook event into a report. Everything runs in temporary homes with
// fake CLIs and a fake curl, so no real settings, credentials or sockets are involved.
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { folder } from "./helpers"

const HOOKS = join(import.meta.dir, "../../../rookery-plugin/hooks")
const INSTALLER = join(HOOKS, "agent-hooks.ts")
const STATUS = join(HOOKS, "status.sh")
const SCRIPT = "/usr/local/lib/parrot/hooks/status.sh"

/** A folder with a fake program in it, which prints `output`. */
function fakeBin(programs: Record<string, string>) {
  const bin = folder()
  for (const [name, output] of Object.entries(programs)) {
    const p = join(bin, name)
    writeFileSync(p, `#!/bin/sh\n${output}\n`)
    chmodSync(p, 0o755)
  }
  return bin
}

async function installer(action: string, cli: string, home: string, bin: string) {
  const p = Bun.spawn([process.execPath, INSTALLER, action, cli, "--home", home], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { code: await p.exited, out: out.trim(), err }
}

const claudeBin = (v = "2.1.90") => fakeBin({ claude: `echo '${v} (Claude Code)'` })
const codexBin = (v = "0.140.0") => fakeBin({ codex: `echo 'codex-cli ${v}'` })
const json = (f: string) => JSON.parse(readFileSync(f, "utf8"))

const USER_HOOK = { type: "command", command: "echo mine" }
const COMPOSITE = { type: "command", command: `echo before; ${SCRIPT} claude Stop` }

function seed(home: string, rel: string, content: unknown, mode = 0o644) {
  const f = join(home, rel)
  mkdirSync(join(f, ".."), { recursive: true })
  writeFileSync(f, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode })
  chmodSync(f, mode)
  return f
}

describe("the status hooks installer", () => {
  test("adds Claude's events and keeps a user's own hooks, even ones that mention the script", async () => {
    const home = folder()
    const f = seed(home, ".claude/settings.json", {
      model: "x",
      hooks: {
        Stop: [{ hooks: [USER_HOOK, COMPOSITE] }],
        Notification: [{ hooks: [USER_HOOK] }],
      },
    })
    const r = await installer("install", "claude", home, claudeBin())
    expect(r).toMatchObject({ code: 0, out: `changed: ${f}` })
    const c = json(f)
    expect(c.model).toBe("x")
    expect(c.hooks.Notification).toEqual([{ hooks: [USER_HOOK] }])
    // The user's entry stays first and whole, and one of ours follows it.
    expect(c.hooks.Stop).toHaveLength(2)
    expect(c.hooks.Stop[0]).toEqual({ hooks: [USER_HOOK, COMPOSITE] })
    expect(Object.keys(c.hooks).sort()).toEqual(
      [
        "Elicitation",
        "ElicitationResult",
        "Notification",
        "PermissionRequest",
        "PostToolUse",
        "PostToolUseFailure",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "StopFailure",
        "UserPromptSubmit",
      ].sort(),
    )
    expect(c.hooks.PreToolUse.at(-1)).toEqual({
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: `if [ -n "\${ROOKERY_STATUS_SOCKET-}" ] && [ -x ${SCRIPT} ]; then ${SCRIPT} claude PreToolUse; else printf '{}\\n'; cat >/dev/null; fi`,
          timeout: 10,
        },
      ],
    })
    expect(c.hooks.Stop.at(-1)).not.toHaveProperty("matcher")
  })

  test("is idempotent", async () => {
    const home = folder()
    const bin = claudeBin()
    const first = await installer("install", "claude", home, bin)
    const f = join(home, ".claude/settings.json")
    expect(first.out).toBe(`changed: ${f}`)
    const text = readFileSync(f, "utf8")
    expect((await installer("install", "claude", home, bin)).out).toBe(`unchanged: ${f}`)
    expect(readFileSync(f, "utf8")).toBe(text)
  })

  test("remove takes out only Parrot's entries and empty event keys", async () => {
    const home = folder()
    const bin = claudeBin()
    const f = seed(home, ".claude/settings.json", {
      hooks: { Stop: [{ hooks: [USER_HOOK, COMPOSITE] }], Notification: [{ hooks: [USER_HOOK] }] },
    })
    await installer("install", "claude", home, bin)
    const r = await installer("remove", "claude", home, bin)
    expect(r.out).toBe(`changed: ${f}`)
    const c = json(f)
    expect(c.hooks).toEqual({
      Stop: [{ hooks: [USER_HOOK, COMPOSITE] }],
      Notification: [{ hooks: [USER_HOOK] }],
    })
    expect(JSON.stringify(c)).not.toContain("ROOKERY_STATUS_SOCKET")
    expect((await installer("remove", "claude", home, bin)).out).toBe(`unchanged: ${f}`)
  })

  test("remove leaves a file with none of Parrot's entries as it is, and creates none", async () => {
    const home = folder()
    const f = seed(home, ".claude/settings.json", '{"a":1,   "hooks":{"Stop":[]}}')
    expect((await installer("remove", "claude", home, claudeBin())).out).toBe(`unchanged: ${f}`)
    expect(readFileSync(f, "utf8")).toBe('{"a":1,   "hooks":{"Stop":[]}}')
    const empty = folder()
    expect((await installer("remove", "codex", empty, codexBin())).out).toStartWith("unchanged:")
    expect(existsSync(join(empty, ".codex"))).toBe(false)
  })

  test("a file that does not parse stays byte for byte, and the installer says so", async () => {
    const home = folder()
    const bad = '{ "hooks": // mine\n }'
    const f = seed(home, ".claude/settings.json", bad)
    for (const action of ["install", "remove"]) {
      const r = await installer(action, "claude", home, claudeBin())
      expect(r).toMatchObject({ code: 0, out: `skipped: ${f} does not parse; it was left as it is` })
    }
    expect(readFileSync(f, "utf8")).toBe(bad)
    expect(existsSync(`${f}.bak`)).toBe(false)
    // Neither a list nor hooks of another shape is ours to rewrite.
    for (const content of ["[]", '{"hooks": []}']) {
      writeFileSync(f, content)
      expect((await installer("install", "claude", home, claudeBin())).out).toStartWith("skipped:")
      expect(readFileSync(f, "utf8")).toBe(content)
    }
  })

  test("keeps a file's mode, makes a new file private, and keeps one backup", async () => {
    const home = folder()
    const bin = claudeBin()
    const f = seed(home, ".claude/settings.json", { hooks: {} }, 0o644)
    const before = readFileSync(f, "utf8")
    await installer("install", "claude", home, bin)
    expect(statSync(f).mode & 0o777).toBe(0o644)
    expect(readFileSync(`${f}.bak`, "utf8")).toBe(before)
    const afterInstall = readFileSync(f, "utf8")
    await installer("remove", "claude", home, bin)
    // The backup is the version before the last change, and there is only the one.
    expect(readFileSync(`${f}.bak`, "utf8")).toBe(afterInstall)

    const fresh = folder()
    await installer("install", "claude", fresh, bin)
    const n = join(fresh, ".claude/settings.json")
    expect(statSync(n).mode & 0o777).toBe(0o600)
    expect(statSync(join(fresh, ".claude")).mode & 0o777).toBe(0o700)
    expect(existsSync(`${n}.bak`)).toBe(false)

    const private_ = seed(folder(), ".claude/settings.json", { hooks: {} }, 0o600)
    const h = join(private_, "../..")
    await installer("install", "claude", h, bin)
    expect(statSync(private_).mode & 0o777).toBe(0o600)
  })

  test("Codex: its own events, other top-level keys kept, no matcher, a short interrupt", async () => {
    const home = folder()
    const f = seed(home, ".codex/hooks.json", {
      version: 1,
      hooks: { Stop: [{ hooks: [USER_HOOK] }] },
    })
    expect((await installer("install", "codex", home, codexBin())).out).toBe(`changed: ${f}`)
    const c = json(f)
    expect(c.version).toBe(1)
    expect(Object.keys(c.hooks).sort()).toEqual(
      [
        "Interrupt",
        "PermissionRequest",
        "PostToolUse",
        "PreToolUse",
        "SessionStart",
        "Stop",
        "UserPromptSubmit",
      ].sort(),
    )
    expect(c.hooks.Stop[0]).toEqual({ hooks: [USER_HOOK] })
    const entry = c.hooks.PreToolUse[0]
    expect(entry).not.toHaveProperty("matcher")
    expect(entry.hooks[0]).toMatchObject({ type: "command", timeout: 10, statusMessage: "Reporting status" })
    expect(entry.hooks[0].command).toContain(`${SCRIPT} codex PreToolUse;`)
    expect(c.hooks.Interrupt[0].hooks[0].timeout).toBe(3)
    await installer("remove", "codex", home, codexBin())
    expect(json(f)).toEqual({ version: 1, hooks: { Stop: [{ hooks: [USER_HOOK] }] } })
  })

  test("skips a CLI that is older than its hook events, or whose version it cannot read", async () => {
    const home = folder()
    const old = await installer("install", "claude", home, claudeBin("2.1.77"))
    expect(old.code).toBe(0)
    expect(old.out).toBe(
      "skipped: Claude Code 2.1.77 is older than 2.1.78; status comes from the terminal until it updates",
    )
    expect((await installer("install", "codex", home, codexBin("0.132.9"))).out).toStartWith(
      "skipped: Codex 0.132.9 is older than 0.133.0;",
    )
    expect((await installer("install", "codex", home, fakeBin({ codex: "echo nothing" }))).out).toStartWith(
      "skipped: Codex (version unknown)",
    )
    // No CLI on the path at all.
    expect((await installer("install", "claude", home, folder())).out).toStartWith("skipped:")
    expect(existsSync(join(home, ".claude"))).toBe(false)
    expect(existsSync(join(home, ".codex"))).toBe(false)
    // The versions at the minimum, and later ones, are current.
    expect((await installer("install", "claude", home, claudeBin("2.1.78"))).out).toStartWith("changed:")
    expect((await installer("install", "codex", home, codexBin("1.0.0"))).out).toStartWith("changed:")
    // Removing needs no version.
    expect((await installer("remove", "codex", home, folder())).out).toStartWith("changed:")
  })

  test("never opens a credential file", () => {
    const src = readFileSync(INSTALLER, "utf8")
    expect(src).not.toMatch(/credentials|auth\.json|\.claude\.json/)
  })
})

describe("status.sh", () => {
  /** Runs the script with a fake curl that records its arguments. `env` replaces the Rookery variables. */
  async function report(cli: string, event: string, payload: string, env: Record<string, string> | null) {
    const dir = folder()
    const log = join(dir, "curl.log")
    const bin = fakeBin({ curl: `printf '%s\\n' "$@" >> '${log}'` })
    const p = Bun.spawn(["/bin/sh", STATUS, cli, event], {
      env: { PATH: `${bin}:/usr/bin:/bin`, ...(env ?? {}) },
      stdin: new Blob([payload]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdout = await new Response(p.stdout).text()
    const code = await p.exited
    const args = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
    return { stdout, code, args, body: args[args.indexOf("--data-binary") + 1] }
  }
  const ROOKERY = { ROOKERY_STATUS_SOCKET: "/run/test/status.sock", ROOKERY_SESSION: "t-1" }
  const rep = (cli: string, event: string, payload = '{"tool_name":"Bash"}') =>
    report(cli, event, payload, ROOKERY)

  const rows: [string, string, string | null, string?][] = [
    ["claude", "SessionStart", "state=idle:app=claude-code"],
    ["claude", "UserPromptSubmit", "state=working:app=claude-code"],
    ["claude", "PreToolUse", "state=working:app=claude-code"],
    [
      "claude",
      "PreToolUse",
      "state=blocked:kind=question:app=claude-code",
      '{"tool_name":"AskUserQuestion"}',
    ],
    [
      "claude",
      "PreToolUse",
      "state=blocked:kind=question:app=claude-code",
      '{"tool_name": "AskUserQuestion"}',
    ],
    ["claude", "PreToolUse", null, '{"agent_id":"a1","tool_name":"Bash"}'],
    ["claude", "PostToolUse", "state=working:app=claude-code"],
    ["claude", "PostToolUse", null, '{"agent_id":"a1"}'],
    ["claude", "PostToolUseFailure", "state=working:app=claude-code"],
    ["claude", "PostToolUseFailure", null, '{"agent_id":"a1"}'],
    ["claude", "PermissionRequest", "state=blocked:kind=permission:app=claude-code"],
    [
      "claude",
      "PermissionRequest",
      "state=blocked:kind=question:app=claude-code",
      '{"tool_name":"AskUserQuestion"}',
    ],
    ["claude", "Elicitation", "state=blocked:kind=question:app=claude-code"],
    ["claude", "ElicitationResult", "state=working:app=claude-code"],
    ["claude", "Stop", "state=done:app=claude-code"],
    ["claude", "StopFailure", "state=error:app=claude-code"],
    ["claude", "SessionEnd", "state=clear"],
    ["codex", "SessionStart", "state=idle:app=codex"],
    ["codex", "UserPromptSubmit", "state=working:app=codex"],
    ["codex", "PreToolUse", "state=working:app=codex"],
    ["codex", "PostToolUse", "state=working:app=codex"],
    ["codex", "PermissionRequest", "state=blocked:kind=permission:app=codex"],
    ["codex", "Stop", "state=done:app=codex"],
    ["codex", "Interrupt", "state=idle:app=codex"],
    ["claude", "Notification", null],
    ["codex", "SessionEnd", null],
    ["pi", "Stop", null],
  ]
  for (const [cli, event, body, payload] of rows) {
    test(`${cli} ${event}${payload?.includes("agent_id") ? " of a child" : payload?.includes("Ask") ? " asking" : ""} reports ${body ?? "nothing"}`, async () => {
      const r = await rep(cli, event, payload)
      expect(r).toMatchObject({ stdout: "{}\n", code: 0 })
      if (body === null) return expect(r.args).toEqual([])
      expect(r.body).toBe(body)
      expect(r.args).toContain("--unix-socket")
      expect(r.args).toContain("/run/test/status.sock")
      expect(r.args).toContain("http://localhost/v1/terminals/t-1/status")
      // The payload never goes on the command line.
      expect(r.args.join(" ")).not.toContain("tool_name")
    })
  }

  test("outside a Rookery terminal it prints {} and calls nothing", async () => {
    for (const env of [
      {} as Record<string, string>,
      { ROOKERY_SESSION: "t-1" },
      { ROOKERY_STATUS_SOCKET: "/run/test/status.sock" },
    ]) {
      const r = await report("claude", "Stop", "{}", env)
      expect(r).toMatchObject({ stdout: "{}\n", code: 0, args: [] })
    }
  })

  test("never fails, even when curl does", async () => {
    const bin = fakeBin({ curl: "exit 7" })
    const p = Bun.spawn(["/bin/sh", STATUS, "claude", "Stop"], {
      env: { PATH: `${bin}:/usr/bin:/bin`, ...ROOKERY },
      stdin: new Blob(["{}"]),
      stdout: "pipe",
    })
    expect(await new Response(p.stdout).text()).toBe("{}\n")
    expect(await p.exited).toBe(0)
  })
})

describe("the hook command", () => {
  const command = (cli: string, event: string) =>
    `if [ -n "\${ROOKERY_STATUS_SOCKET-}" ] && [ -x ${SCRIPT} ]; then ${SCRIPT} ${cli} ${event}; else printf '{}\\n'; cat >/dev/null; fi`

  test("outside a Rookery terminal it drains its input and prints {}", async () => {
    const p = Bun.spawn(["/bin/sh", "-c", command("claude", "Stop")], {
      env: { PATH: "/usr/bin:/bin" },
      stdin: new Blob(['{"x":1}']),
      stdout: "pipe",
    })
    expect(await new Response(p.stdout).text()).toBe("{}\n")
    expect(await p.exited).toBe(0)
  })

  test("with the script gone it still prints {} and succeeds", async () => {
    const p = Bun.spawn(["/bin/sh", "-c", command("codex", "Stop")], {
      env: { PATH: "/usr/bin:/bin", ROOKERY_STATUS_SOCKET: "/run/test/status.sock" },
      stdin: new Blob(["{}"]),
      stdout: "pipe",
    })
    expect(await new Response(p.stdout).text()).toBe("{}\n")
    expect(await p.exited).toBe(0)
  })
})
