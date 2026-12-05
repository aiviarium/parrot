// A CLI must not outlive the service that started it: the service records each one it starts, and the next
// start ends those that a crash left behind, but never a process that only has the same pid.
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import type { EventEmitter } from "node:events"
import { CliProcess, processIdentity, recordProcesses } from "../src/cli-process"
import { FakeProvider } from "../src/providers/fake"
import { Runtime } from "../src/runtime"
import { MemoryStore, type StoredProcess } from "../src/store"
import { within } from "./helpers"

/** A program that runs until it is ended, in a group of its own as the service starts CLIs. */
function leftBehind() {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" })
  const gone = new Promise<string | null>((resolve) =>
    // The typings of ChildProcess hide its EventEmitter methods from this TypeScript, though it is one.
    (child as unknown as EventEmitter).once("exit", (_code: number | null, signal: string | null) =>
      resolve(signal),
    ),
  )
  return { pid: child.pid!, gone, child }
}

const exists = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("the ledger of CLIs", () => {
  test("a CLI is recorded when it starts and forgotten when it ends", async () => {
    const seen: string[] = []
    const stop = recordProcesses({
      started: (p) => seen.push(`started ${p.program}`),
      ended: () => seen.push("ended"),
    })
    try {
      const p = await CliProcess.start(["sleep", "60"], {
        cwd: process.cwd(),
        env: process.env,
        onLine: () => {},
      })
      expect(seen).toEqual(["started sleep"])
      expect(processIdentity(p.pid)).toBeString()
      await p.stop(50)
      expect(seen).toEqual(["started sleep", "ended"])
    } finally {
      stop()
    }
  })
})

describe("a service that starts after a crash", () => {
  const recorded = (pid: number, identity: string | undefined): StoredProcess => ({
    pid,
    identity: identity ?? "",
    program: "sleep",
  })

  test("ends the CLIs the crashed one left running, and forgets them", async () => {
    const orphan = leftBehind()
    try {
      const store = new MemoryStore()
      store.putProcess(recorded(orphan.pid, processIdentity(orphan.pid)))
      const log: string[] = []
      const runtime = new Runtime({
        providers: [new FakeProvider()],
        store,
        log: (m) => log.push(m),
        reapGraceMs: 50,
      })
      expect(await within(orphan.gone, "the orphan to end")).toBe("SIGTERM")
      await within(runtime.reaped, "the reaping to finish")
      expect(store.processes()).toEqual([])
      expect(log.some((l) => l.includes(`sleep (pid ${orphan.pid})`))).toBe(true)
      await runtime.close()
    } finally {
      orphan.child.kill("SIGKILL")
    }
  })

  test("leaves alone a process that only has the pid of a CLI that ended", async () => {
    const bystander = leftBehind()
    try {
      const store = new MemoryStore()
      store.putProcess(recorded(bystander.pid, "not-its-start-time"))
      const runtime = new Runtime({ providers: [new FakeProvider()], store, reapGraceMs: 50 })
      await within(runtime.reaped, "the reaping to finish")
      expect(exists(bystander.pid)).toBe(true)
      expect(store.processes()).toEqual([])
      await runtime.close()
    } finally {
      bystander.child.kill("SIGKILL")
    }
  })
})
