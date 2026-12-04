// The Agent Client Protocol, on messages shaped as `claude-agent-acp` 0.107.0 sent them and as the published
// schema (v1) describes the rest.
import { describe, expect, test } from "bun:test"
import { type AcpOffer, AcpProtocol } from "../src/acp"
import type { TurnEnd } from "../src/sink"
import { recordingSink } from "./sink"

function setup() {
  const sink = recordingSink()
  const written: any[] = []
  const ends: TurnEnd[] = []
  const offers: AcpOffer[] = []
  const p = new AcpProtocol(sink, (l) => written.push(JSON.parse(l)), {
    onTurnEnd: (e) => ends.push(e),
    onOffer: (o) => offers.push(o),
  })
  const answer = (id: number, result: any) => p.message({ jsonrpc: "2.0", id, result })
  const update = (u: object) =>
    p.message({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } })
  return { p, sink, written, ends, offers, answer, update }
}

const flush = () => new Promise((r) => setImmediate(r))
const prompt = (text: string) => ({ text, attachments: [], context: [] })

describe("AcpProtocol", () => {
  test("initialize and a new session: abilities, modes, models from config options, the mode asked for", async () => {
    const { p, sink, written, offers, answer } = setup()
    const opened = p.open({ cwd: "/w", mode: "plan" })
    await flush()
    expect(written[0]).toMatchObject({
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: { terminal: false } },
    })
    answer(1, {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: true, embeddedContext: true },
        loadSession: true,
        sessionCapabilities: { resume: {} },
      },
      agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.107.0" },
    })
    await flush()
    expect(written[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/w", mcpServers: [] },
    })
    answer(2, {
      sessionId: "6ef06461",
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "sonnet",
          options: [
            { value: "sonnet", name: "Sonnet" },
            { value: "opus", name: "Opus" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          type: "select",
          options: [{ group: "g", options: [{ value: "high", name: "High" }] }],
        },
      ],
    })
    await flush()
    expect(written[2]).toMatchObject({
      method: "session/set_mode",
      params: { sessionId: "6ef06461", modeId: "plan" },
    })
    answer(3, {})
    expect(await opened).toBe("6ef06461")
    expect(p.can).toEqual({ images: true, files: true, resume: true, load: true })
    expect(sink.nativeRef).toEqual({ id: "6ef06461" })
    expect(sink.seen).toEqual({ model: "sonnet", mode: "plan" })
    expect(offers).toEqual([
      {
        modes: [
          { id: "default", label: "Default", efforts: [] },
          { id: "plan", label: "Plan", efforts: [] },
        ],
      },
      {
        models: [
          { id: "sonnet", label: "Sonnet", efforts: [] },
          { id: "opus", label: "Opus", efforts: [] },
        ],
      },
      { efforts: [{ id: "high", label: "High", efforts: [] }] },
    ])
  })

  test("a turn: chunks by message id, an execute call with a permission, the stop reason and usage", async () => {
    const { p, sink, written, ends, update } = setup()
    p.sessionId = "s1"
    await p.send(prompt("go"))
    expect(written[0]).toMatchObject({
      id: 1,
      method: "session/prompt",
      params: { prompt: [{ type: "text", text: "go" }] },
    })
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" }, messageId: "m0" })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "On " }, messageId: "m1" })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "it." }, messageId: "m1" })
    update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "`ls`",
      kind: "execute",
      status: "pending",
      rawInput: { command: "ls" },
    })
    p.message({
      jsonrpc: "2.0",
      id: 0,
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: { toolCallId: "t1", title: "`ls`", kind: "execute", rawInput: { command: "ls" } },
        options: [
          { optionId: "allow_always", name: "Always Allow", kind: "allow_always" },
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    })
    expect(sink.requests.get(`acp-${p.run}-perm-0`)).toEqual({
      open: true,
      item: "t1",
      body: {
        variant: "approval",
        value: {
          title: "`ls`",
          subject: { kind: "command", command: "ls", paths: [] },
          choices: [
            { id: "allow_always", label: "Always Allow", intent: "allow", scope: "always" },
            { id: "allow", label: "Allow", intent: "allow", scope: "once" },
            { id: "reject", label: "Reject", intent: "deny", scope: "once" },
          ],
        },
      },
    })
    p.answer(`acp-${p.run}-perm-0`, { choice: "allow", answers: [] })
    expect(written.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 0,
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    })
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "a b" } }],
    })
    update({
      sessionUpdate: "usage_update",
      used: 1234,
      size: 200000,
      cost: { amount: 0.5, currency: "USD" },
    })
    p.message({
      jsonrpc: "2.0",
      id: 1,
      result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 20, cachedReadTokens: 5 } },
    })
    await flush()
    expect(sink.items.get("m0:r")!.body).toEqual({
      variant: "reasoning",
      value: { text: "Hmm", summary: false },
    })
    expect(sink.items.get("m1:t")).toEqual({
      body: { variant: "assistant", value: { text: "On it." } },
      streaming: false,
    })
    expect(sink.items.get("t1")!.body).toEqual({
      variant: "command",
      value: { command: "ls", status: "completed", output: "a b" },
    })
    expect(sink.lastUsage).toMatchObject({
      inputTokens: 10,
      contextTokens: 1234,
      contextWindow: 200000,
      costUsd: 0.5,
    })
    expect(ends).toEqual([
      {
        status: "completed",
        stop: "end",
        usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 },
      },
    ])
  })

  test("edits with diffs, plans and commands", async () => {
    const { p, sink, offers, update } = setup()
    p.sessionId = "s1"
    update({
      sessionUpdate: "tool_call",
      toolCallId: "e1",
      title: "Edit a.ts",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "/w/a.ts" }],
      content: [{ type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" }],
    })
    update({
      sessionUpdate: "plan",
      entries: [
        { content: "One", status: "completed" },
        { content: "Two", status: "in_progress" },
      ],
    })
    update({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "review", description: "Review", input: { hint: "[x]" } }],
    })
    expect(sink.items.get("e1")!.body).toEqual({
      variant: "fileChange",
      value: {
        changes: [
          { path: "/w/a.ts", op: "modify", diff: "--- a//w/a.ts\n+++ b//w/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n" },
        ],
        status: "running",
      },
    })
    expect(sink.items.get(`acp-${p.run}-plan-0`)!.body.value).toEqual({
      steps: [
        { text: "One", status: "completed" },
        { text: "Two", status: "inProgress" },
      ],
      status: "draft",
    })
    expect(offers).toEqual([
      { commands: [{ name: "review", description: "Review", argumentHint: "[x]", kind: "command" }] },
    ])
  })

  test("cancel answers open permission requests with cancelled; a refusal ends the turn failed", async () => {
    const { p, sink, written, ends } = setup()
    p.sessionId = "s1"
    await p.send(prompt("go"))
    p.message({
      jsonrpc: "2.0",
      id: "x",
      method: "session/request_permission",
      params: { toolCall: {}, options: [] },
    })
    p.cancel()
    expect(written.slice(-2)).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
      { jsonrpc: "2.0", id: "x", result: { outcome: { outcome: "cancelled" } } },
    ])
    expect(sink.requests.get(`acp-${p.run}-perm-x`)!.open).toBe(false)
    p.message({ jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } })
    await flush()
    await p.send(prompt("again"))
    p.message({ jsonrpc: "2.0", id: 2, result: { stopReason: "refusal" } })
    await flush()
    expect(ends.map((e) => [e.status, e.error])).toEqual([
      ["interrupted", undefined],
      ["failed", "The agent refused to go on."],
    ])
  })

  test("ids it makes carry a key of the run, so a new process does not reuse them", async () => {
    const a = setup()
    const b = setup()
    expect(a.p.run).toMatch(/^[0-9a-f]{8}$/)
    expect(a.p.run).not.toBe(b.p.run)
    for (const { p, update } of [a, b]) {
      p.sessionId = "s1"
      await p.send(prompt("go"))
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } })
    }
    expect([...a.sink.items.keys()]).toEqual([`acp-${a.p.run}-assistant-1-1`])
    expect([...b.sink.items.keys()]).toEqual([`acp-${b.p.run}-assistant-1-1`])
  })

  test("file system and terminal requests are refused", () => {
    const { p, written } = setup()
    p.message({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file", params: {} })
    expect(written.at(-1)).toMatchObject({ id: 7, error: { code: -32601 } })
  })
})
