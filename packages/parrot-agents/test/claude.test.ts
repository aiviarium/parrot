// The stream-json translation, fed lines shaped like those Claude Code sends (a turn with a streamed answer,
// a Bash permission prompt, AskUserQuestion, ExitPlanMode, a result with usage).
import { describe, expect, test } from "bun:test"
import { type ClaudeOffer, ClaudeProtocol, unifiedDiff } from "../src/claude"
import type { TurnEnd } from "../src/sink"
import { recordingSink } from "./sink"

function setup(opts: { onTurnEnd?: (e: TurnEnd) => void; onReplay?: () => void } = {}) {
  const sink = recordingSink()
  const written: any[] = []
  const offers: ClaudeOffer[] = []
  const p = new ClaudeProtocol(sink, (l) => written.push(JSON.parse(l)), {
    ...opts,
    onOffer: (o) => offers.push(o),
  })
  const lines = (...ms: object[]) => {
    for (const m of ms) p.line(JSON.stringify(m))
  }
  return { p, sink, written, offers, lines }
}

const sid = "05fd0190-777c-45a1-811f-5f46a4acfa5d"
const ev = (event: object) => ({ type: "stream_event", event, parent_tool_use_id: null })
const assistant = (id: string, ...content: object[]) => ({
  type: "assistant",
  message: { id, role: "assistant", content },
  parent_tool_use_id: null,
})
const toolResult = (id: string, content: string, isError = false) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  parent_tool_use_id: null,
})
const canUse = (id: string, tool: string, input: object, extra: object = {}) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "can_use_tool", tool_name: tool, input, ...extra },
})

describe("ClaudeProtocol", () => {
  test("a streamed answer is one assistant item, replaced by the whole block", () => {
    const { lines, sink, offers } = setup()
    lines(
      {
        type: "system",
        subtype: "init",
        session_id: sid,
        model: "claude-haiku-5-5",
        permissionMode: "manual",
        skills: ["research"],
        slash_commands: ["review", "research"],
      },
      ev({ type: "message_start", message: { id: "msg_1", content: [] } }),
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "p" } }),
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ong" } }),
      assistant("msg_1", { type: "text", text: "pong" }),
      {
        type: "result",
        subtype: "success",
        is_error: false,
        total_cost_usd: 0.003,
        usage: {
          input_tokens: 2,
          output_tokens: 4,
          cache_read_input_tokens: 25990,
          cache_creation_input_tokens: 14735,
        },
        modelUsage: { "claude-haiku-5-5": { contextWindow: 1000000 } },
      },
    )
    expect(sink.nativeRef).toEqual({ id: sid })
    expect(sink.seen).toEqual({ model: "claude-haiku-5-5", mode: "manual" })
    expect(offers.at(-1)!.commands).toEqual([
      { name: "review", kind: "command" },
      { name: "research", kind: "skill" },
    ])
    expect(sink.events.filter((e) => e[0] === "delta").map((e) => e[3])).toEqual(["p", "ong"])
    expect(sink.items.get("msg_1:t1")).toEqual({
      body: { variant: "assistant", value: { text: "pong" } },
      streaming: false,
    })
    expect(sink.lastUsage).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 25990,
      costUsd: 0.003,
      contextWindow: 1000000,
    })
    expect(sink.ends).toEqual([
      {
        status: "completed",
        stop: "end",
        usage: {
          inputTokens: 2,
          outputTokens: 4,
          cacheReadTokens: 25990,
          cacheWriteTokens: 14735,
          contextTokens: 40727,
          costUsd: 0.003,
          contextWindow: 1000000,
        },
      },
    ])
  })

  test("a thinking block without text, as a transcript keeps it, shows nothing", () => {
    const { lines, sink } = setup()
    lines(
      assistant("msg_t", { type: "thinking", thinking: "", signature: "abc" }),
      assistant("msg_t", { type: "text", text: "Heron." }),
    )
    expect([...sink.items.keys()]).toEqual(["msg_t:t1"])
  })

  test("tool calls show as commands, file changes, web, subagents, plans and tools", () => {
    const { lines, sink } = setup()
    lines(
      assistant(
        "msg_x",
        { type: "tool_use", id: "t_bash", name: "Bash", input: { command: "ls", description: "List" } },
        {
          type: "tool_use",
          id: "t_edit",
          name: "Edit",
          input: { file_path: "/s/a.ts", old_string: "a\nb", new_string: "a\nc" },
        },
        { type: "tool_use", id: "t_web", name: "WebFetch", input: { url: "https://example.com/x" } },
        {
          type: "tool_use",
          id: "t_task",
          name: "Task",
          input: { description: "Look around", prompt: "..." },
        },
        {
          type: "tool_use",
          id: "t_todo",
          name: "TodoWrite",
          input: {
            todos: [
              { content: "One", status: "completed" },
              { content: "Two", status: "in_progress" },
            ],
          },
        },
        { type: "tool_use", id: "t_mcp", name: "mcp__notes__search", input: { q: "x" } },
      ),
      {
        ...assistant("msg_sub", {
          type: "tool_use",
          id: "t_sub",
          name: "Read",
          input: { file_path: "/s/b" },
        }),
        parent_tool_use_id: "t_task",
      },
      toolResult("t_bash", "a.ts\n"),
      toolResult("t_mcp", "not found", true),
      toolResult("t_todo", "ok"),
    )
    expect(sink.items.get("t_bash")!.body).toEqual({
      variant: "command",
      value: { command: "ls", status: "completed", output: "a.ts\n" },
    })
    expect(sink.items.get("t_edit")!.body).toEqual({
      variant: "fileChange",
      value: {
        changes: [{ path: "/s/a.ts", op: "modify", diff: unifiedDiff("/s/a.ts", "a\nb", "a\nc") }],
        status: "running",
      },
    })
    expect(sink.items.get("t_web")!.body).toEqual({
      variant: "web",
      value: { url: "https://example.com/x", status: "running" },
    })
    expect(sink.items.get("t_task")!.body).toEqual({
      variant: "subagent",
      value: { title: "Look around", status: "running" },
    })
    expect(sink.items.get("t_todo")!.body).toEqual({
      variant: "plan",
      value: {
        steps: [
          { text: "One", status: "completed" },
          { text: "Two", status: "inProgress" },
        ],
        status: "draft",
      },
    })
    expect(sink.items.get("t_mcp")!.body).toEqual({
      variant: "tool",
      value: {
        name: "search",
        title: "notes: search",
        input: '{"q":"x"}',
        status: "failed",
        output: "not found",
        server: "notes",
      },
    })
    expect(sink.items.get("t_sub")).toMatchObject({
      parent: "t_task",
      body: { variant: "tool", value: { name: "Read" } },
    })
  })

  test("a permission prompt is an approval, and the answer goes back as a control response", () => {
    const { lines, sink, p, written } = setup()
    const input = { command: "touch hello.txt", description: "Create hello.txt" }
    lines(
      assistant("msg_2", { type: "tool_use", id: "toolu_1", name: "Bash", input }),
      canUse("req-1", "Bash", input, {
        description: "Create hello.txt",
        permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
        tool_use_id: "toolu_1",
      }),
    )
    expect(sink.requests.get("req-1")).toEqual({
      open: true,
      item: "toolu_1",
      body: {
        variant: "approval",
        value: {
          title: "Run a command",
          detail: "Create hello.txt",
          subject: { kind: "command", tool: "Bash", command: "touch hello.txt", paths: [] },
          choices: [
            { id: "allow", label: "Allow", intent: "allow", scope: "once" },
            { id: "allowSession", label: "Allow for this session", intent: "allow", scope: "session" },
            { id: "deny", label: "Deny", intent: "deny", scope: "once" },
          ],
        },
      },
    })
    expect(sink.items.get("toolu_1")!.body.value).toMatchObject({ status: "pending" })
    expect(p.answer("req-1", { choice: "allowSession", answers: [] })).toBe(true)
    expect(written.pop()).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "req-1",
        response: {
          behavior: "allow",
          updatedInput: input,
          updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
        },
      },
    })
    expect(sink.items.get("toolu_1")!.body.value).toMatchObject({ status: "running" })
    expect(p.answer("req-1", { choice: "allow", answers: [] })).toBe(false)
    lines(toolResult("toolu_1", "(Bash completed with no output)"))
    expect(sink.items.get("toolu_1")!.body.value).toMatchObject({
      status: "completed",
      output: "(Bash completed with no output)",
    })
  })

  test("a denial carries a message, and the call it declined says so", () => {
    const { lines, sink, p, written } = setup()
    const input = { file_path: "/x/a.txt", content: "hi" }
    lines(
      assistant("m", { type: "tool_use", id: "tw", name: "Write", input }),
      canUse("w1", "Write", input, { tool_use_id: "tw" }),
    )
    expect(sink.requests.get("w1")!.body.value).toMatchObject({
      subject: { kind: "files", paths: ["/x/a.txt"] },
    })
    p.answer("w1", { choice: "deny", answers: [], text: "Not that file" })
    expect(written.pop().response.response).toEqual({ behavior: "deny", message: "Not that file" })
    lines(toolResult("tw", "The user doesn't want to proceed", true))
    expect(sink.items.get("tw")!.body.value).toMatchObject({ status: "declined" })
  })

  test("AskUserQuestion is questions, answered by question id", () => {
    const { lines, sink, p, written } = setup()
    const input = {
      questions: [
        {
          question: "Tea or coffee?",
          header: "Drink",
          options: [{ label: "Tea" }, { label: "Coffee" }],
          multiSelect: false,
        },
      ],
    }
    lines(
      assistant("m", { type: "tool_use", id: "tq", name: "AskUserQuestion", input }),
      canUse("q1", "AskUserQuestion", input, { tool_use_id: "tq" }),
    )
    expect(sink.items.has("tq")).toBe(false)
    expect(sink.requests.get("q1")!.body).toEqual({
      variant: "question",
      value: {
        questions: [
          {
            id: "q0",
            text: "Tea or coffee?",
            header: "Drink",
            options: [{ label: "Tea" }, { label: "Coffee" }],
            multiple: false,
            free: true,
          },
        ],
      },
    })
    p.answer("q1", { answers: [{ question: "q0", values: ["Tea"] }] })
    expect(written.pop().response.response).toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Tea or coffee?": "Tea" } },
    })
  })

  test("ExitPlanMode proposes a plan, and starting on it accepts the plan", () => {
    const { lines, sink, p, written } = setup()
    const input = { plan: "1. Read\n2. Write" }
    lines(
      assistant("m", { type: "tool_use", id: "tp", name: "ExitPlanMode", input }),
      canUse("pl", "ExitPlanMode", input, { tool_use_id: "tp" }),
    )
    expect(sink.items.get("tp")!.body).toEqual({
      variant: "plan",
      value: { steps: [], text: "1. Read\n2. Write", status: "proposed" },
    })
    expect(sink.requests.get("pl")).toMatchObject({
      item: "tp",
      body: { value: { subject: { kind: "plan" } } },
    })
    p.answer("pl", { choice: "allow", answers: [] })
    expect(sink.items.get("tp")!.body.value).toMatchObject({ status: "accepted" })
    lines(toolResult("tp", "The user approved the plan"))
    expect(sink.items.get("tp")!.body.value).toMatchObject({ status: "accepted" })
    lines({ type: "control_request", request_id: "h", request: { subtype: "hook_callback" } })
    expect(written.pop().response.subtype).toBe("error")
  })

  test("the end of a turn withdraws what it left open; an interrupt and a failure say so", () => {
    const ends: TurnEnd[] = []
    const { lines, sink } = setup({ onTurnEnd: (e) => ends.push(e) })
    lines(canUse("r", "Bash", { command: "x" }), {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "interrupted",
    })
    expect(sink.requests.get("r")!.open).toBe(false)
    lines({ type: "result", subtype: "error_max_turns", is_error: true, result: "Too many turns" })
    expect(ends.map((e) => [e.status, e.stop, e.error])).toEqual([
      ["interrupted", "cancelled", undefined],
      ["failed", "error_max_turns", "Too many turns"],
    ])
    expect(sink.ends).toEqual([])
  })

  test("a replayed prompt is reported, a cancelled request withdrawn", () => {
    let replays = 0
    const { lines, sink } = setup({ onReplay: () => replays++ })
    lines(
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
        parent_tool_use_id: null,
      },
      canUse("c", "Bash", { command: "x" }),
      { type: "control_cancel_request", request_id: "c" },
    )
    expect(replays).toBe(1)
    expect(sink.requests.get("c")!.open).toBe(false)
  })

  test("a user message puts the context first and the files after the text", () => {
    const { p } = setup()
    p.sessionId = sid
    const m = JSON.parse(
      p.userMessage({
        text: "Summarise it",
        context: [{ uri: "note://1", title: "Plan", text: "Ship it" }],
        attachments: [{ name: "a.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) }],
      }),
    )
    expect(m.message.content).toEqual([
      { type: "text", text: '<context uri="note://1" title="Plan">\nShip it\n</context>' },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
      { type: "text", text: "Summarise it" },
    ])
    expect(m.session_id).toBe(sid)
  })

  test("a prompt that is a slash command keeps its text as the last block, where Claude Code reads it", () => {
    const { p } = setup()
    const m = JSON.parse(
      p.userMessage({
        text: "/compact keep the plan",
        context: [{ uri: "note://1", text: "Ship it" }],
        attachments: [{ name: "a.png", contentType: "image/png", data: new Uint8Array([1]) }],
      }),
    )
    expect(m.message.content.at(-1)).toEqual({ type: "text", text: "/compact keep the plan" })
  })

  test("images, PDFs and text files are passed as what they are, with their kind in any case", () => {
    const { p } = setup()
    const m = JSON.parse(
      p.userMessage({
        text: "Look",
        context: [],
        attachments: [
          { name: "a.PNG", contentType: "IMAGE/PNG", data: new Uint8Array([1]) },
          { name: "b.pdf", contentType: "application/pdf", data: new Uint8Array([2]) },
          { name: "c.json", contentType: "application/json", data: new TextEncoder().encode('{"a":1}') },
          { name: "d.md", contentType: "text/markdown", data: new TextEncoder().encode("# Hi") },
        ],
      }),
    )
    expect(m.message.content.slice(0, -1)).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQ==" } },
      {
        type: "document",
        title: "b.pdf",
        source: { type: "base64", media_type: "application/pdf", data: "Ag==" },
      },
      {
        type: "document",
        title: "c.json",
        source: { type: "text", media_type: "text/plain", data: '{"a":1}' },
      },
      { type: "document", title: "d.md", source: { type: "text", media_type: "text/plain", data: "# Hi" } },
    ])
  })

  test("a binary file is refused with what Claude Code takes, not decoded as text", () => {
    const { p } = setup()
    const prompt = (name: string, contentType: string, data: Uint8Array) => ({
      text: "x",
      context: [],
      attachments: [{ name, contentType, data }],
    })
    expect(() => p.userMessage(prompt("a.zip", "application/zip", new Uint8Array([80, 75, 3, 4])))).toThrow(
      'Claude Code takes PNG, JPEG, GIF and WebP images, PDFs and text files, and "a.zip" is application/zip',
    )
    expect(() => p.userMessage(prompt("a.bmp", "image/bmp", new Uint8Array([66, 77])))).toThrow("a.bmp")
    // Text by its type, and binary by its bytes.
    expect(() => p.userMessage(prompt("a.txt", "text/plain", new Uint8Array([0xff, 0xfe, 0, 1])))).toThrow(
      "not valid text",
    )
    expect(() => p.userMessage(prompt("a", "", new Uint8Array([65])))).toThrow("of no known type")
  })
})
