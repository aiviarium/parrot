// What the providers share: reading the start of a record, a sink that drops everything, folder
// containment, versions and deadlines.
import { open as openFile } from "node:fs/promises"
import type { Sink } from "../provider"

/** The complete lines in the first `bytes` of a file, none when it cannot be read. */
export async function headLines(path: string, bytes: number): Promise<string[]> {
  const f = await openFile(path, "r").catch(() => undefined)
  if (!f) return []
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await f.read(buf, 0, bytes, 0)
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n")
    // A line cut by the end of the read is left out.
    if (bytesRead === bytes) lines.pop()
    return lines
  } finally {
    await f.close()
  }
}

/** A sink that drops everything, for reading a record's description alone. */
export const QUIET: Sink = {
  item() {},
  patch() {},
  delta() {},
  removed() {},
  request() {},
  withdrawn() {},
  turnStarted() {},
  turnEnded() {},
  usage() {},
  native() {},
  settings() {},
  exited() {},
}

/** The path is the folder or inside it. */
export function within(path: string, folder: string) {
  const f = folder.replace(/\/$/, "")
  return path === f || path.startsWith(`${f}/`)
}

/** The parts of a dotted version, missing ones as zero. */
export function versionOf(text: string): { version?: string; parts: [number, number, number] } {
  const version = text.match(/\d+\.\d+\.\d+/)?.[0]
  const [a = 0, b = 0, c = 0] = (version ?? "0.0.0").split(".").map(Number)
  return { ...(version ? { version } : {}), parts: [a, b, c] }
}

/** a is older than b. */
export function older(a: [number, number, number], b: [number, number, number]) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!
  return false
}

/** The promise, or a rejection saying what did not happen when it takes longer than ms. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error(`${what} in ${ms} ms`)), ms)
    }),
  ])
}

/**
 * What a CLI that is signed in to a plan of a subscription, which a third-party harness holds, is refused with:
 * a plan is for the provider's own clients, and Parrot is not one.
 */
export function planRefusal(cli: string, plan: string): string {
  return `${cli} is signed in to ${plan}, which Parrot doesn't run through third-party tools. Use an API key: see the provider policy`
}
