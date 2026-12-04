// What git says about the folder a session works in: the checkout, its branch and commit, and whether it is
// a linked worktree. A folder outside git is a workspace with a path alone.
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import type { Workspace } from "@aiviarium/parrot-api"

/** How long one git command may take before the workspace is reported without it. */
const GIT_TIMEOUT_MS = 5_000

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Starting git fails when it is not installed or not on the service's path: the folder is then a plain one.
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    })
    timer = setTimeout(() => proc.kill(), GIT_TIMEOUT_MS)
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return code === 0 ? out.trim() : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export async function workspaceOf(path: string): Promise<Workspace> {
  const top = await git(path, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir")
  if (!top) return { path, worktree: false }
  const [root, gitDir, commonDir] = top.split("\n")
  const [branch, commit] = await Promise.all([
    git(path, "symbolic-ref", "--quiet", "--short", "HEAD"),
    git(path, "rev-parse", "--verify", "--quiet", "HEAD"),
  ])
  // A linked worktree has a git dir of its own under the common one.
  const worktree =
    !!gitDir &&
    !!commonDir &&
    (await canonical(resolve(path, gitDir))) !== (await canonical(resolve(path, commonDir)))
  return {
    path,
    ...(root ? { root } : {}),
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
    worktree,
  }
}

async function canonical(p: string) {
  try {
    return await realpath(p)
  } catch {
    return p
  }
}
