import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { workspaceOf } from "../src/workspace"
import { folder } from "./helpers"

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
}

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env, stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

describe("workspaceOf", () => {
  test("a folder outside git is a path alone", async () => {
    const dir = folder()
    expect(await workspaceOf(dir)).toEqual({ path: dir, worktree: false })
  })

  test("a service that cannot start git reports a path alone", async () => {
    const dir = folder()
    const path = process.env.PATH
    process.env.PATH = join(dir, "nothing-here")
    try {
      expect(await workspaceOf(dir)).toEqual({ path: dir, worktree: false })
    } finally {
      process.env.PATH = path
    }
  })

  test("a folder in a checkout names its root, branch and commit, and tells a linked worktree", async () => {
    const repo = folder()
    git(repo, "init", "-q", "-b", "main")
    writeFileSync(join(repo, "README.md"), "notes\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "first")
    const head = git(repo, "rev-parse", "HEAD")
    mkdirSync(join(repo, "src"))
    expect(await workspaceOf(join(repo, "src"))).toEqual({
      path: join(repo, "src"),
      root: repo,
      branch: "main",
      commit: head,
      worktree: false,
    })

    const linked = join(folder(), "feature")
    git(repo, "worktree", "add", "-q", "-b", "feature", linked)
    expect(await workspaceOf(linked)).toEqual({
      path: linked,
      root: linked,
      branch: "feature",
      commit: head,
      worktree: true,
    })

    git(linked, "checkout", "-q", "--detach")
    const detached = await workspaceOf(linked)
    expect(detached.branch).toBeUndefined()
    expect(detached.commit).toBe(head)
  })
})
