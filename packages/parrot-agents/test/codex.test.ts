// Codex's app-server protocol on lines shaped as CLI 0.167.1 sends them, and its rollout files.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { type CodexOffer, CodexProtocol, shortCommand } from "../src/codex"
import { CodexTranscript, threadItem } from "../src/codex-transcript"
import type { TurnEnd } from "../src/sink"
import { recordingSink } from "./sink"

const T = "01a1de18-b7f0-78a0-aa1a-9082ae1a8fe6"
const U = "01a1de18-b809-7723-900b-c585bea1163d"

function setup(onTurnEnd?: (e: TurnEnd) => void) {
  const sink = recordingSink()
  const written: any[] = []
  const offers: CodexOffer[] = []
  const p = new CodexProtocol(sink, (l) => written.push(JSON.parse(l)), "/w", {
    ...(onTurnEnd ? { onTurnEnd } : {}),
    onOffer: (o) => offers.push(o),
  })
  return { p, sink, written, offers }
}

const n = (method: string, params: object) => ({ method, params })
const started = (item: object) => n("item/started", { item, threadId: T, turnId: U })
const completed = (item: object) => n("item/completed", { item, threadId: T, turnId: U })
const reqId = (sink: ReturnType<typeof recordingSink>) => [...sink.requests.keys()].at(-1)!

describe("CodexProtocol", () => {
  test("a turn: streamed text, an empty reasoning item dropped, a command that needs approval", () => {
    const ends: TurnEnd[] = []
    const { p, sink, written } = setup((e) => ends.push(e))
    for (const m of [
      n("turn/started", { threadId: T, turn: { id: U, items: [], status: "inProgress" } }),
      started({ type: "userMessage", id: "u1", content: [] }),
      started({ type: "agentMessage", id: "msg_1", text: "", phase: "commentary" }),
      n("item/agentMessage/delta", { threadId: T, turnId: U, itemId: "msg_1", delta: "I’ll" }),
      n("item/agentMessage/delta", { threadId: T, turnId: U, itemId: "msg_1", delta: " write it." }),
      completed({ type: "agentMessage", id: "msg_1", text: "I’ll write it.", phase: "commentary" }),
      started({ type: "reasoning", id: "rs_1", summary: [], content: [] }),
      completed({ type: "reasoning", id: "rs_1", summary: [], content: [] }),
      started({
        type: "commandExecution",
        id: "exec-5ff3",
        command: "/bin/bash -lc \"printf 'live' > live.txt\"",
        cwd: "/w",
        status: "inProgress",
        commandActions: [],
        aggregatedOutput: null,
        exitCode: null,
      }),
      n("item/commandExecution/outputDelta", { threadId: T, turnId: U, itemId: "exec-5ff3", delta: "ok" }),
      {
        method: "item/commandExecution/requestApproval",
        id: 0,
        params: {
          threadId: T,
          turnId: U,
          itemId: "exec-5ff3",
          reason: "Do you want to allow writing live.txt outside the sandbox?",
          command: "/bin/bash -lc \"printf 'live' > live.txt\"",
          cwd: "/w",
          availableDecisions: [
            "accept",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } },
            "cancel",
          ],
        },
      },
    ])
      p.message(m)
    expect([...sink.items.keys()]).toEqual(["msg_1", "exec-5ff3"])
    expect(sink.items.get("msg_1")).toEqual({
      body: { variant: "assistant", value: { text: "I’ll write it." } },
      streaming: false,
    })
    expect(sink.items.get("exec-5ff3")!.body.value).toMatchObject({
      command: "printf 'live' > live.txt",
      status: "pending",
      output: "ok",
    })
    const id = reqId(sink)
    expect(sink.requests.get(id)).toEqual({
      open: true,
      item: "exec-5ff3",
      body: {
        variant: "approval",
        value: {
          title: "Run a command",
          detail: "Do you want to allow writing live.txt outside the sandbox?",
          subject: { kind: "command", command: "printf 'live' > live.txt", paths: [] },
          choices: [
            { id: "allow", label: "Allow", intent: "allow", scope: "once" },
            { id: "deny", label: "Deny", intent: "deny", scope: "once" },
            { id: "cancel", label: "Deny and stop", intent: "deny", scope: "once" },
          ],
        },
      },
    })
    expect(p.answer(id, { choice: "allow", answers: [] })).toBe(true)
    expect(written.at(-1)).toEqual({ id: 0, result: { decision: "accept" } })
    p.message(
      completed({
        type: "commandExecution",
        id: "exec-5ff3",
        command: "x",
        status: "completed",
        aggregatedOutput: "ok",
        exitCode: 0,
      }),
    )
    p.message(
      n("thread/tokenUsage/updated", {
        threadId: T,
        turnId: U,
        tokenUsage: {
          total: { inputTokens: 53660, cachedInputTokens: 51200, outputTokens: 223 },
          last: { inputTokens: 18305, outputTokens: 100 },
          modelContextWindow: 258400,
        },
      }),
    )
    p.message(n("turn/completed", { threadId: T, turn: { id: U, status: "completed", error: null } }))
    expect(sink.items.get("exec-5ff3")!.body.value).toMatchObject({
      status: "completed",
      output: "ok",
      exitCode: 0,
    })
    expect(sink.lastUsage).toMatchObject({ inputTokens: 53660, contextWindow: 258400, contextTokens: 18405 })
    expect(ends).toEqual([{ status: "completed", stop: "end", usage: sink.lastUsage! }])
  })

  test("file changes, MCP calls, web searches, plans and compactions", () => {
    const { p, sink } = setup()
    p.message(
      completed({
        type: "fileChange",
        id: "patch-1",
        changes: [
          { path: "/w/a.ts", kind: { type: "add" }, diff: "+x" },
          { path: "/w/b.ts", kind: { type: "update", move_path: "/w/c.ts" }, diff: "@@" },
        ],
        status: "completed",
      }),
    )
    p.message(
      completed({
        type: "mcpToolCall",
        id: "m1",
        server: "notes",
        tool: "search",
        arguments: { q: "x" },
        status: "failed",
        result: null,
        error: { message: "boom" },
      }),
    )
    p.message(
      completed({
        type: "webSearch",
        id: "w1",
        query: "parrots",
        action: { type: "search", query: "parrots" },
      }),
    )
    p.message(
      n("turn/plan/updated", {
        threadId: T,
        turnId: U,
        explanation: null,
        plan: [
          { step: "One", status: "completed" },
          { step: "Two", status: "inProgress" },
        ],
      }),
    )
    p.message(completed({ type: "contextCompaction", id: "c1" }))
    expect(sink.items.get("patch-1")!.body).toEqual({
      variant: "fileChange",
      value: {
        changes: [
          { path: "/w/a.ts", op: "add", diff: "+x" },
          { path: "/w/c.ts", op: "rename", from: "/w/b.ts", diff: "@@" },
        ],
        status: "completed",
      },
    })
    expect(sink.items.get("m1")!.body).toEqual({
      variant: "tool",
      value: {
        name: "search",
        title: "notes: search",
        input: '{"q":"x"}',
        output: "boom",
        status: "failed",
        server: "notes",
        error: "boom",
      },
    })
    expect(sink.items.get("w1")!.body).toEqual({
      variant: "web",
      value: { query: "parrots", status: "completed" },
    })
    expect(sink.items.get(`plan-${U}`)!.body).toEqual({
      variant: "plan",
      value: {
        steps: [
          { text: "One", status: "completed" },
          { text: "Two", status: "inProgress" },
        ],
        status: "draft",
      },
    })
    expect(sink.items.get("c1")!.body).toEqual({ variant: "compaction", value: { auto: true } })
  })

  test("a denial, and questions from request_user_input by their ids", () => {
    const { p, sink, written } = setup()
    p.message({
      method: "item/fileChange/requestApproval",
      id: 4,
      params: { threadId: T, turnId: U, itemId: "patch-1", startedAtMs: 1 },
    })
    p.answer(reqId(sink), { choice: "deny", answers: [] })
    expect(written.at(-1).result).toEqual({ decision: "decline" })
    p.message({
      method: "item/tool/requestUserInput",
      id: 5,
      params: {
        threadId: T,
        turnId: U,
        itemId: "q",
        questions: [
          {
            id: "q1",
            header: "H",
            question: "Tea?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Tea", description: "" }],
          },
        ],
        isBlocking: true,
      },
    })
    const q = reqId(sink)
    expect(sink.requests.get(q)!.body).toEqual({
      variant: "question",
      value: {
        questions: [
          { id: "q1", text: "Tea?", header: "H", options: [{ label: "Tea" }], multiple: false, free: true },
        ],
      },
    })
    p.answer(q, { answers: [{ question: "q1", values: ["Tea"] }] })
    expect(written.at(-1)).toEqual({ id: 5, result: { answers: { q1: { answers: ["Tea"] } } } })
  })

  test("a failed turn ends with its error, and withdraws open requests; a request settled elsewhere is withdrawn", () => {
    const ends: TurnEnd[] = []
    const { p, sink } = setup((e) => ends.push(e))
    p.message({
      method: "item/commandExecution/requestApproval",
      id: 1,
      params: { threadId: T, turnId: U, itemId: "e", command: "ls" },
    })
    const first = reqId(sink)
    p.message({
      method: "item/commandExecution/requestApproval",
      id: 2,
      params: { threadId: T, turnId: U, itemId: "f", command: "pwd" },
    })
    p.message(n("serverRequest/resolved", { threadId: T, requestId: 2 }))
    expect(sink.requests.get(reqId(sink))!.open).toBe(false)
    p.message(
      n("turn/completed", {
        threadId: T,
        turn: { id: U, status: "failed", error: { message: "Overloaded" } },
      }),
    )
    expect(ends.map((e) => [e.status, e.error])).toEqual([["failed", "Overloaded"]])
    expect(sink.requests.get(first)!.open).toBe(false)
  })

  test("models and efforts from model/list, skills from skills/list", async () => {
    const { p, offers, written } = setup()
    const opened = p.open({ version: "0.1.0", model: "fake-mini", effort: "low", mode: "plan" })
    const answer = (result: object) => p.message({ id: written.at(-1).id, result })
    answer({})
    await Promise.resolve()
    answer({
      data: [
        {
          id: "m1",
          displayName: "M One",
          supportedReasoningEfforts: [{ reasoningEffort: "xhigh", description: "Most" }],
        },
      ],
    })
    await Promise.resolve()
    answer({ data: [{ skills: [{ name: "lint", description: "Lints", path: "/s/lint/SKILL.md" }] }] })
    await new Promise((r) => setImmediate(r))
    expect(written.at(-1)).toMatchObject({
      method: "thread/start",
      params: { approvalPolicy: "on-request", sandbox: "read-only", model: "fake-mini" },
    })
    answer({ thread: { id: T, path: "/c/sessions/r.jsonl" } })
    expect(await opened).toBe(T)
    expect(offers).toEqual([
      {
        models: [{ id: "m1", label: "M One", efforts: ["xhigh"] }],
        efforts: [{ id: "xhigh", label: "Extra high", description: "Most", efforts: [] }],
      },
      {
        commands: [
          expect.objectContaining({ name: "compact" }),
          expect.objectContaining({ name: "review" }),
          { name: "lint", description: "Lints", kind: "skill" },
        ],
      },
    ])
    expect(p.input({ text: "use $lint", attachments: [], context: [] })).toEqual([
      { type: "text", text: "use $lint", text_elements: [] },
      { type: "skill", name: "lint", path: "/s/lint/SKILL.md" },
    ])
  })

  test("shell wrappers are taken off commands", () => {
    expect(shortCommand("/bin/bash -lc 'echo hi'")).toBe("echo hi")
    expect(shortCommand(`/bin/bash -lc "printf 'a' > b"`)).toBe("printf 'a' > b")
    expect(shortCommand("ls -la")).toBe("ls -la")
  })
})

describe("CodexTranscript", () => {
  const fixture = readFileSync(join(import.meta.dir, "fixtures/codex-rollout.jsonl"), "utf8").split("\n")

  test("reads prompts, items, usage and turns from a rollout", () => {
    const sink = recordingSink()
    const t = new CodexTranscript(sink)
    for (const l of fixture) t.line(l)
    expect(t.meta).toEqual({
      threadId: "0b0b0b0b-4315-7e00-8886-1aca4758e1e9",
      cwd: "/src/notes",
      title: "Why does the build fail?",
    })
    expect([...sink.items].map(([id, i]) => [id, i.body.variant])).toEqual([
      ["um-1", "user"],
      ["rs_1", "reasoning"],
      ["exec-1", "command"],
      ["call_1", "fileChange"],
      ["mcp-1", "tool"],
      ["ws_1", "web"],
      ["msg_1", "assistant"],
      ["um-2", "user"],
    ])
    expect(sink.items.get("exec-1")!.body.value).toEqual({
      command: "make",
      cwd: "/src/notes",
      output: "missing notes.h\n",
      exitCode: 2,
      status: "failed",
    })
    expect(sink.items.get("call_1")!.body.value).toMatchObject({
      changes: [
        { path: "/src/notes/notes.h", op: "add", diff: "#pragma once\n" },
        { path: "/src/notes/new.c", op: "rename", from: "/src/notes/old.c" },
      ],
    })
    expect(sink.items.get("rs_1")!.body.value).toEqual({ text: "**Checking the build**", summary: true })
    expect(sink.lastUsage).toMatchObject({
      inputTokens: 2000,
      cacheReadTokens: 500,
      contextTokens: 960,
      contextWindow: 272000,
    })
    expect(sink.starts).toEqual([
      "0b0b0b0b-4c2e-7e82-8352-a667c456c775",
      "0b0b0b0b-5d3f-7e82-8352-a667c456c776",
    ])
    expect(sink.ends.map((e) => e.status)).toEqual(["completed", "interrupted"])
  })

  test("threadItem turns a core FileChange map into the app server's list", () => {
    expect(
      threadItem({ type: "FileChange", id: "f", changes: { "a.txt": { type: "add", unified_diff: "+x" } } })
        .changes,
    ).toEqual([{ path: "a.txt", kind: { type: "add", move_path: null }, diff: "+x" }])
  })
})
