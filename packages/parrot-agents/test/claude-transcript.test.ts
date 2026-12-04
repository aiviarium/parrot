// Reading a Claude Code transcript, made up but shaped like those CLI 2.1.336 writes.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ClaudeTranscript } from "../src/claude-transcript"
import { recordingSink } from "./sink"

const fixture = readFileSync(join(import.meta.dir, "fixtures/claude-transcript.jsonl"), "utf8").split("\n")

describe("ClaudeTranscript", () => {
  test("reads prompts, items and turns, with the ids the live protocol gives them", () => {
    const sink = recordingSink()
    const t = new ClaudeTranscript(sink)
    for (const l of fixture) t.line(l)
    expect(t.meta).toEqual({
      sessionId: "3f2a9c1e-0b7d-4e55-9a61-2c8d7e4f1b90",
      cwd: "/src/notes",
      title: "Fix the notes count",
    })
    expect([...sink.items].map(([id, i]) => [id, i.body.variant])).toEqual([
      ["u-1", "user"],
      ["msg_01A:t1", "assistant"],
      ["toolu_01", "command"],
      ["toolu_02", "fileChange"],
      ["msg_01C:t1", "assistant"],
      ["u-4", "user"],
      ["msg_01D:t1", "assistant"],
      ["u-7", "user"],
    ])
    expect(sink.items.get("toolu_01")!.body.value).toMatchObject({ status: "failed", output: "1 fail" })
    expect(sink.items.get("toolu_02")!.body.value).toMatchObject({ status: "completed" })
    expect(sink.starts).toEqual(["u-1", "u-4", "u-7"])
    expect(sink.ends.map((e) => e.status)).toEqual(["completed", "interrupted"])
  })

  test("without a summary the first prompt names the session", () => {
    const sink = recordingSink()
    const t = new ClaudeTranscript(sink)
    for (const l of fixture.slice(1)) t.line(l)
    expect(t.meta.title).toBe("Fix the failing test in notes.ts")
  })
})
