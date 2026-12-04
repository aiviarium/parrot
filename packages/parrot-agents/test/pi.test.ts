// Pi's RPC mode, on records shaped as Pi 1.8.0's docs show them (docs/json.md, rpc-commands.md,
// rpc-extension-ui.md), and its session files (docs/session-format.md).
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type PiOffer, PiProtocol } from "../src/pi"
import { PiTranscript } from "../src/pi-transcript"
import type { TurnEnd } from "../src/sink"
import { recordingSink } from "./sink"

function setup() {
  const sink = recordingSink()
  const written: any[] = []
  const ends: TurnEnd[] = []
  const offers: PiOffer[] = []
  const p = new PiProtocol(sink, (l) => written.push(JSON.parse(l)), {
    onTurnEnd: (e) => ends.push(e),
    onOffer: (o) => offers.push(o),
  })
  return { p, sink, written, ends, offers }
}

const prompt = (text: string) => ({ text, attachments: [], context: [] })

describe("PiProtocol", () => {
  test("a refused prompt fails the send (Pi without a provider: No API key found)", async () => {
    const { p, written } = setup()
    const sent = p.prompt(prompt("say pong"))
    p.event({
      id: written[0].id,
      type: "response",
      command: "prompt",
      success: false,
      error: "No API key found for the selected model.",
    })
    await expect(sent).rejects.toThrow("No API key found")
  })

  test("a run: text deltas, a command, the message end with usage, settled", async () => {
    const { p, sink, written, ends } = setup()
    const sent = p.prompt(prompt("list files"))
    p.event({
      id: written[0].id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    })
    await sent
    for (const e of [
      { type: "agent_start" },
      {
        type: "message_start",
        message: { role: "assistant", content: [], stopReason: "pending", timestamp: 42 },
      },
      { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello " },
      },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hello there" },
      },
      {
        type: "tool_execution_start",
        toolCallId: "call_abc123",
        toolName: "bash",
        args: { command: "ls -la" },
      },
      {
        type: "tool_execution_update",
        toolCallId: "call_abc123",
        partialResult: { content: [{ type: "text", text: "partial" }] },
      },
      {
        type: "tool_execution_end",
        toolCallId: "call_abc123",
        toolName: "bash",
        result: { content: [{ type: "text", text: "complete output" }], details: {} },
        isError: false,
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "stop",
          usage: {
            input: 100,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 101,
            cost: { total: 0.01 },
          },
        },
      },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled", aborted: false },
    ])
      p.event(e)
    expect(sink.items.get("pi-42-0")).toEqual({
      body: { variant: "assistant", value: { text: "Hello there" } },
      streaming: false,
    })
    expect(sink.events.filter((e) => e[0] === "delta").map((e) => e[3])).toEqual(["Hello "])
    expect(sink.items.get("call_abc123")!.body).toEqual({
      variant: "command",
      value: { command: "ls -la", status: "completed", output: "complete output" },
    })
    expect(sink.lastUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 1,
      costUsd: 0.01,
      contextTokens: 101,
    })
    expect(ends).toEqual([{ status: "completed", stop: "end", usage: sink.lastUsage! }])
  })

  test("an aborted run is interrupted, a failed one says why", () => {
    const { p, ends } = setup()
    p.event({ type: "agent_settled", aborted: true })
    p.event({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Overloaded" },
    })
    p.event({ type: "agent_settled", aborted: false })
    expect(ends.map((e) => [e.status, e.error])).toEqual([
      ["interrupted", undefined],
      ["failed", "Overloaded"],
    ])
  })

  test("edits are file changes with a diff, other tools keep their input", () => {
    const { p, sink } = setup()
    p.event({
      type: "tool_execution_start",
      toolCallId: "e1",
      toolName: "edit",
      args: { path: "a.txt", edits: [{ oldText: "old", newText: "new" }] },
    })
    p.event({ type: "tool_execution_start", toolCallId: "r1", toolName: "read", args: { path: "b.txt" } })
    expect(sink.items.get("e1")!.body).toEqual({
      variant: "fileChange",
      value: {
        changes: [
          { path: "a.txt", op: "modify", diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n" },
        ],
        status: "running",
      },
    })
    expect(sink.items.get("r1")!.body).toEqual({
      variant: "tool",
      value: { name: "read", title: "b.txt", input: '{"path":"b.txt"}', status: "running" },
    })
  })

  test("an extension's confirm is an approval, its select a question, its input free text", () => {
    const { p, sink, written } = setup()
    p.event({
      type: "extension_ui_request",
      id: "uuid-2",
      method: "confirm",
      title: "Clear session?",
      message: "All messages will be lost.",
    })
    expect(sink.requests.get("pi-ui-uuid-2")!.body).toMatchObject({
      variant: "approval",
      value: { title: "Clear session?", detail: "All messages will be lost." },
    })
    p.answer("pi-ui-uuid-2", { choice: "allow", answers: [] })
    expect(written.at(-1)).toEqual({ type: "extension_ui_response", id: "uuid-2", confirmed: true })
    p.event({
      type: "extension_ui_request",
      id: "uuid-1",
      method: "select",
      title: "Allow dangerous command?",
      options: ["Allow", "Block"],
    })
    p.answer("pi-ui-uuid-1", { answers: [{ question: "q0", values: ["Block"] }] })
    expect(written.at(-1)).toEqual({ type: "extension_ui_response", id: "uuid-1", value: "Block" })
    p.event({ type: "extension_ui_request", id: "uuid-3", method: "input", title: "Your name?" })
    expect(sink.requests.get("pi-ui-uuid-3")!.body).toEqual({
      variant: "input",
      value: { prompt: "Your name?" },
    })
    p.answer("pi-ui-uuid-3", { answers: [], text: "Ada" })
    expect(written.at(-1)).toEqual({ type: "extension_ui_response", id: "uuid-3", value: "Ada" })
  })

  test("the offer: models as provider/id, thinking levels without off", async () => {
    const { p, written, offers } = setup()
    const o = p.offer()
    p.event({
      id: written.at(-1).id,
      type: "response",
      success: true,
      data: { models: [{ id: "m1", name: "M One", provider: "acme" }] },
    })
    await new Promise((r) => setImmediate(r))
    p.event({
      id: written.at(-1).id,
      type: "response",
      success: true,
      data: { levels: ["off", "low", "xhigh"] },
    })
    await o
    expect(offers).toEqual([
      {
        models: [{ id: "acme/m1", label: "M One", description: "acme", efforts: [] }],
        efforts: [
          { id: "low", label: "Low", efforts: [] },
          { id: "xhigh", label: "Extra high", efforts: [] },
        ],
      },
    ])
  })
})

describe("PiTranscript", () => {
  test("reads a session file into prompts, items and turns", () => {
    const sink = recordingSink()
    const t = new PiTranscript(sink)
    for (const l of readFileSync(join(import.meta.dir, "fixtures/pi-session.jsonl"), "utf8").split("\n"))
      t.line(l)
    expect(t.meta).toEqual({
      sessionId: "7c1e5a2b-3d4f-4a6b-8c9d-0e1f2a3b4c5d",
      cwd: "/src/notes",
      title: "Note count",
    })
    expect([...sink.items].map(([id, i]) => [id, i.body.variant])).toEqual([
      ["a0000002", "user"],
      ["pi-1793000000002-0", "reasoning"],
      ["call_1", "command"],
      ["pi-1793000000004-0", "assistant"],
      ["a0000007", "user"],
    ])
    expect(sink.items.get("call_1")!.body.value).toEqual({
      command: "ls notes | wc -l",
      status: "completed",
      output: "3\n",
    })
    expect(sink.starts).toEqual(["a0000002", "a0000007"])
    expect(sink.ends.map((e) => e.status)).toEqual(["completed", "interrupted"])
  })
})
