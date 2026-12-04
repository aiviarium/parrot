import { describe, expect, test } from "bun:test"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Channel } from "../src/channel"
import type { ParrotError } from "../src/errors"
import { LineTail } from "../src/tail"
import { folder, within } from "./helpers"

describe("LineTail", () => {
  test("reads complete lines only, a character split across writes included", async () => {
    const path = join(folder(), "t.jsonl")
    const lines: string[] = []
    const tail = new LineTail(path, (l) => lines.push(l))
    const bytes = Buffer.from("héllo\n")
    writeFileSync(path, "first\nsec")
    await tail.read()
    expect(lines).toEqual(["first"])
    appendFileSync(path, Buffer.concat([Buffer.from("ond\n"), bytes.subarray(0, 2)]))
    await tail.read()
    appendFileSync(path, bytes.subarray(2))
    await tail.read()
    expect(lines).toEqual(["first", "second", "héllo"])
  })

  test("starts over when the file is written anew", async () => {
    const path = join(folder(), "t.jsonl")
    const lines: string[] = []
    const tail = new LineTail(path, (l) => lines.push(l))
    writeFileSync(path, "one\ntwo\n")
    await tail.read()
    writeFileSync(path, "three\n")
    await tail.read()
    expect(lines).toEqual(["one", "two", "three"])
  })

  test("follows what the file gains until the signal aborts", async () => {
    const path = join(folder(), "t.jsonl")
    writeFileSync(path, "")
    const seen: string[] = []
    let wake = () => {}
    const tail = new LineTail(path, (l) => {
      seen.push(l)
      wake()
    })
    const ac = new AbortController()
    tail.follow(ac.signal)
    const next = (n: number) =>
      within(
        new Promise<void>((r) => {
          wake = () => seen.length >= n && r()
          wake()
        }),
        `${n} lines`,
      )
    for (const [i, l] of ["a", "b", "c"].entries()) {
      appendFileSync(path, `${l}\n`)
      await next(i + 1)
    }
    expect(seen).toEqual(["a", "b", "c"])
    ac.abort()
  })
})

describe("Channel", () => {
  test("hands values over in order and ends without an error", async () => {
    const ch = new Channel<number>(10)
    ch.push(1)
    ch.push(2)
    ch.end()
    const got: number[] = []
    for await (const v of ch) got.push(v)
    expect(got).toEqual([1, 2])
    expect(ch.push(3)).toBe(false)
  })

  test("ends with resource_exhausted when the reader falls too far behind", async () => {
    let ended = false
    const ch = new Channel<number>(2, () => {
      ended = true
    })
    expect([ch.push(1), ch.push(2), ch.push(3)]).toEqual([true, true, false])
    expect(ended).toBe(true)
    const err = await (async () => {
      for await (const _ of ch) {
      }
    })().catch((e: ParrotError) => e.code)
    expect(err).toBe("resource_exhausted")
  })
})
