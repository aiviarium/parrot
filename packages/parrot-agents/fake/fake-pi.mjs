#!/usr/bin/env node
// A fake Pi in RPC mode for tests, in the shapes of Pi 1.8.0's docs (docs/rpc.md, rpc-commands.md,
// json.md, rpc-extension-ui.md, session-format.md): `fake-pi.mjs --mode rpc --session-id <id>`. It keeps
// its session file where Pi does, under `$PI_CODING_AGENT_DIR/sessions/--<path>--/`, and opens an existing
// one with the same id, as Pi does. It reads the MCP server from `$PI_CODING_AGENT_DIR/mcp.json`. A message
// that steers a run is answered "Steered: <message>" at its next step. With FAKE_PI_NO_MODELS it has no
// model it can use, as a Pi signed in to nothing. With FAKE_PI_NEEDS_AUTH it has none until `auth.json` in the
// agent folder holds a provider: `auth login <provider> --no-browser` (only in a terminal, as the real one) signs
// in to anthropic (a page, then a code to paste: `fake-code`) or openai-codex (a page and a code to enter there,
// done after FAKE_PI_LOGIN_MS, 300), `auth login <provider> --api-key` asks for a key at a line, reads it with
// no echo and keeps it as {"type":"api_key","key":...}, and `auth logout <provider>` removes a credential. Plain Node (18+, no dependencies).
//
//   [[text:Hello]]  [[slow:40]]  [[think:...]]  [[tool:notes_search {"query":"x"}]]  [[bash:echo hi]]
//   [[edit:a.txt|old|new]]  [[confirm:Run the migration?]] (an extension's confirm dialog)
//   [[select:Pick one|A|B]]  [[input:Your name?]]  [[hold]] (waits until steered or aborted)
//   [[sleep:2000]]  [[recall]]  [[settings]] (says the model and thinking level)  [[crash]]  [[fail:Overloaded]]
import { execSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("1.8.0\n")
  process.exit(0)
}
const arg = (n) => {
  const i = args.indexOf(n)
  return i >= 0 ? args[i + 1] : undefined
}
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")
const authFile = join(agentDir, "auth.json")
const credentials = () => {
  try {
    return JSON.parse(readFileSync(authFile, "utf8"))
  } catch {
    return {}
  }
}
const noModels = () =>
  process.env.FAKE_PI_NO_MODELS || (process.env.FAKE_PI_NEEDS_AUTH && !Object.keys(credentials()).length)
const saveCredential = (name, value) => {
  mkdirSync(agentDir, { recursive: true })
  const all = credentials()
  if (value) all[name] = value
  else delete all[name]
  writeFileSync(authFile, JSON.stringify(all))
}
if (args[0] === "auth") {
  const [, verb, name] = args
  if (verb === "logout") {
    saveCredential(name, undefined)
    process.stdout.write(`Removed stored credentials for ${name}.\n`)
  } else if (verb === "login") {
    if (!process.stdin.isTTY) {
      process.stderr.write(
        '"pi auth login <provider> [--api-key] [--no-browser]" requires an interactive terminal\n',
      )
      process.exit(1)
    }
    if (args.includes("--api-key")) {
      process.stdout.write(`Enter ${name} API key: `)
      process.stdin.setRawMode(true)
      let key = ""
      for await (const chunk of process.stdin) {
        key += chunk
        if (/[\r\n]/.test(key)) break
      }
      key = key.split(/[\r\n]/)[0].trim()
      if (!key) {
        process.stderr.write("\nNo API key entered.\n")
        process.exit(1)
      }
      saveCredential(name, { type: "api_key", key })
      process.stdout.write(`\nSaved API key for ${name}.\n`)
    } else if (name === "openai-codex") {
      process.stdout.write(
        "Select OpenAI Codex login method: Device code login (headless)\nOpen https://example.com/fake-pi/device and enter code: FAKE-12345\nWaiting for authentication...\n",
      )
      await new Promise((r) => setTimeout(r, Number(process.env.FAKE_PI_LOGIN_MS ?? 300)))
      saveCredential(name, { type: "oauth" })
      process.stdout.write("Logged in to OpenAI Codex\n")
    } else if (name === "anthropic") {
      process.stdout.write(
        "Select Anthropic login method: Copy code login (headless)\nOpen this URL to sign in:\n  https://example.com/fake-pi/oauth/authorize?code=true\nComplete login in your browser, then copy the code Anthropic shows and paste it here.\n",
      )
      process.stdout.write("Paste the code Anthropic shows after you sign in: (code#state): ")
      const line = await new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin })
        rl.once("line", resolve)
        rl.once("close", () => resolve(undefined))
      })
      if (line?.trim() !== "fake-code") {
        process.stderr.write(`\nLogin failed: invalid code ${line?.trim()}\n`)
        process.exit(1)
      }
      saveCredential(name, { type: "oauth" })
      process.stdout.write("\nLogged in to Anthropic\n")
    } else if (name === "openrouter") {
      process.stdout.write(
        "Open this URL to sign in:\n  https://example.com/fake-pi/openrouter/auth?callback_url=http%3A%2F%2Flocalhost%3A3000%2Fcallback\nThe browser is sent to an address that may not load: copy it from the address bar and paste it here.\n",
      )
      process.stdout.write("Paste the address your browser is sent to: ")
      const line = await new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin })
        rl.once("line", resolve)
        rl.once("close", () => resolve(undefined))
      })
      if (!line?.includes("code=fake-code")) {
        // As a CLI that says what it could not use, with the address in it.
        process.stderr.write(`\nLogin failed: no valid code in ${line?.trim()}\n`)
        process.exit(1)
      }
      saveCredential(name, { type: "api_key", key: "sk-or-made-up-by-the-fake" })
      process.stdout.write("\nLogged in to OpenRouter\n")
    } else {
      process.stderr.write(`Unknown provider "${name}".\n`)
      process.exit(1)
    }
  } else if (verb === "check") {
    // As `pi auth check --provider <p> --json`: the status and the kind of credential, never the credential.
    const provider = arg("--provider")
    const held = credentials()[provider]
    const out = held
      ? { status: "ready", provider, authType: held.type }
      : { status: "not_ready", provider, reason: "credentials_not_configured" }
    process.stdout.write(`${JSON.stringify(out)}\n`)
    process.exit(held ? 0 : 1)
  }
  process.exit(0)
}
const persist = !args.includes("--no-session")
const sessionId = arg("--session-id") ?? randomUUID()
let model = arg("--model") ?? (noModels() ? "unknown/none" : "fake/fake-1")
let thinking = arg("--thinking") ?? "off"
const cwd = process.cwd()
const dir = join(agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`)

// The session file: the current folder's file with this id, or a new one.
let file =
  persist && existsSync(dir) ? readdirSync(dir).find((n) => n.endsWith(`_${sessionId}.jsonl`)) : undefined
const said = []
let last = null
if (file) {
  file = join(dir, file)
  for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(l)
    if (e.id && e.type !== "session") last = e.id
    if (e.type === "message" && e.message?.role === "user") said.push(e.message.content)
  }
} else if (persist) {
  file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`)
  mkdirSync(dir, { recursive: true })
  appendFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
  )
}
const entry = (fields) => {
  if (!file) return
  const id = randomUUID().slice(0, 8)
  appendFileSync(
    file,
    `${JSON.stringify({ id, parentId: last, timestamp: new Date().toISOString(), ...fields })}\n`,
  )
  last = id
}

const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let run = null // { aborted, steers, steered, wake }
const dialogs = new Map()
let stamp = Date.now()
const nextStamp = () => {
  stamp = Math.max(stamp + 1, Date.now())
  return stamp
}

function mcpServer() {
  try {
    const cfg = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"))
    const [name, s] = Object.entries(cfg.mcpServers ?? {}).find(([, v]) => v.url) ?? []
    if (!s) return null
    const headers = {}
    for (const [k, v] of Object.entries(s.headers ?? {}))
      headers[k] = String(v).replace(/\$\{(\w+)\}/g, (_, n) => process.env[n] ?? "")
    return { name, url: s.url, headers }
  } catch {
    return null
  }
}

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.0001 } }

/** One assistant message, streamed block by block, and written to the session file. */
async function assistant(blocks, delay, stopReason = "stop", extra = {}) {
  const timestamp = nextStamp()
  out({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp },
  })
  for (const [i, b] of blocks.entries()) {
    const kind = b.type === "thinking" ? "thinking" : b.type === "text" ? "text" : null
    if (!kind) continue
    const text = b.text ?? b.thinking
    out({ type: "message_update", assistantMessageEvent: { type: `${kind}_start`, contentIndex: i } })
    for (const w of text.split(/(?<= )/)) {
      if (run?.aborted) break
      out({
        type: "message_update",
        assistantMessageEvent: { type: `${kind}_delta`, contentIndex: i, delta: w },
      })
      if (delay) await sleep(delay)
    }
    out({
      type: "message_update",
      assistantMessageEvent: { type: `${kind}_end`, contentIndex: i, content: text },
    })
  }
  const message = {
    role: "assistant",
    content: blocks,
    provider: model.split("/")[0],
    model: model.split("/")[1],
    usage: USAGE,
    stopReason,
    timestamp,
    ...extra,
  }
  out({ type: "message_end", message })
  entry({ type: "message", message })
}

const text = (t, delay) => assistant([{ type: "text", text: t }], delay)

function dialog(method, fields) {
  const id = randomUUID()
  out({ type: "extension_ui_request", id, method, ...fields })
  return new Promise((r) => dialogs.set(id, r))
}

async function tool(name, input, exec) {
  const toolCallId = `call_${randomUUID().slice(0, 8)}`
  await assistant([{ type: "toolCall", id: toolCallId, name, arguments: input }], 0, "toolUse")
  out({ type: "tool_execution_start", toolCallId, toolName: name, args: input })
  let content
  let isError = false
  try {
    content = [{ type: "text", text: await exec() }]
  } catch (e) {
    content = [{ type: "text", text: String(e.message ?? e) }]
    isError = true
  }
  out({
    type: "tool_execution_end",
    toolCallId,
    toolName: name,
    result: { content, details: {} },
    isError,
    durationMs: 1,
  })
  entry({
    type: "message",
    message: { role: "toolResult", toolCallId, toolName: name, content, isError, timestamp: nextStamp() },
  })
  return { text: content[0].text, isError }
}

function user(t) {
  said.push(t)
  out({ type: "message_start", message: { role: "user", content: t } })
  out({ type: "message_end", message: { role: "user", content: t } })
  entry({ type: "message", message: { role: "user", content: t, timestamp: nextStamp() } })
}

/** Answers the messages that steered the run since its last step. */
async function steered(delay) {
  while (run.steers.length && !run.aborted) {
    const t = run.steers.shift()
    user(t)
    await text(`Steered: ${t}`, delay)
  }
}

async function prompt(t) {
  run = { aborted: false, steers: [], steered: false, wake: null }
  out({ type: "agent_start" })
  user(t)
  let delay = 0
  let error = null
  const ds = [...t.matchAll(/\[\[(\w+)(?::([\s\S]*?))?\]\]/g)]
  if (!ds.length) await text(`You said: ${t}`, delay)
  for (const [, op, a = ""] of ds) {
    await steered(delay)
    if (run.aborted || error) break
    switch (op) {
      case "text":
        await text(a, delay)
        break
      case "slow":
        delay = Number(a) || 0
        break
      case "think":
        await assistant([{ type: "thinking", thinking: a }], delay)
        break
      case "tool": {
        const sp = a.indexOf(" ")
        const name = sp < 0 ? a : a.slice(0, sp)
        const input = sp < 0 ? {} : JSON.parse(a.slice(sp + 1))
        const s = mcpServer()
        const r = await tool(`mcp__${s?.name ?? "parrot"}__${name}`, input, async () => {
          if (!s) throw new Error("no MCP server in mcp.json")
          const headers = {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...s.headers,
          }
          const post = async (id, method, params) => {
            const res = await fetch(s.url, {
              method: "POST",
              headers,
              body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            })
            const b = await res.json()
            if (b.error) throw new Error(b.error.message)
            return b.result
          }
          await post(1, "initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "fake-pi", version: "1" },
          })
          const res = await post(2, "tools/call", { name, arguments: input })
          return (res.content ?? []).map((c) => c.text ?? "").join("\n")
        })
        await text(r.isError ? `The tool failed: ${r.text}` : `The tool said: ${r.text.slice(0, 300)}`, delay)
        break
      }
      case "bash":
        await tool("bash", { command: a }, async () => execSync(a, { cwd, encoding: "utf8" }))
        await text("Ran it.", delay)
        break
      case "edit": {
        const [path, oldText, newText] = a.split("|")
        await tool("edit", { path, edits: [{ oldText, newText }] }, async () => `Edited ${path}`)
        break
      }
      case "confirm": {
        const r = await dialog("confirm", { title: a, message: "An extension asks first" })
        if (run.aborted) break
        await text(r?.confirmed ? "Confirmed." : "Not confirmed.", delay)
        break
      }
      case "select": {
        const [title, ...options] = a.split("|")
        const r = await dialog("select", { title, options })
        if (run.aborted) break
        await text(r?.cancelled ? "Nothing picked." : `You picked ${r?.value}.`, delay)
        break
      }
      case "input": {
        const r = await dialog("input", { title: a })
        if (run.aborted) break
        await text(r?.cancelled ? "No answer." : `You wrote ${r?.value}.`, delay)
        break
      }
      case "hold":
        // A message that steered the run before it got here counts too.
        while (!run.steered && !run.aborted) await new Promise((r) => (run.wake = r))
        break
      case "sleep": {
        const until = Date.now() + (Number(a) || 1000)
        while (Date.now() < until && !run.aborted) await sleep(25)
        break
      }
      case "recall":
        await text(`Before this you said: ${said.slice(0, -1).join(" / ") || "nothing"}`, delay)
        break
      case "settings":
        await text(`Settings: model=${model} thinking=${thinking}`, delay)
        break
      case "crash":
        process.stderr.write("fake-pi: crashing as asked\n")
        process.exit(3)
        break
      case "fail":
        error = a || "failed"
        await assistant([], 0, "error", { errorMessage: error })
        break
    }
  }
  if (!error) await steered(delay)
  if (run.aborted)
    entry({
      type: "message",
      message: { role: "assistant", content: [], stopReason: "aborted", timestamp: nextStamp() },
    })
  out({ type: "agent_end", messages: [], willRetry: false })
  const aborted = run.aborted
  run = null
  out({ type: "agent_settled", aborted })
}

const MODELS = [
  {
    id: "fake-1",
    name: "Fake 1",
    provider: "fake",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 100000,
  },
  { id: "fake-2", name: "Fake 2", provider: "fake", reasoning: false, input: ["text"], contextWindow: 50000 },
]

const handlers = {
  get_state: () => ({
    ...(model.startsWith("unknown/")
      ? {}
      : { model: { id: model.split("/")[1], name: "Fake 1", provider: model.split("/")[0] } }),
    thinkingLevel: thinking,
    isStreaming: !!run,
    sessionId,
    ...(file ? { sessionFile: file } : {}),
    messageCount: said.length,
  }),
  get_available_models: () => ({ models: noModels() ? [] : MODELS }),
  get_available_thinking_levels: () => ({ levels: ["off", "low", "medium", "high"] }),
  get_commands: () => ({
    commands: [
      { name: "review", description: "Review the changes", source: "prompt" },
      { name: "skill:fake-skill", description: "A skill the fake offers", source: "skill" },
    ],
  }),
  set_model: (m) => {
    model = `${m.provider}/${m.modelId}`
    entry({ type: "model_change", provider: m.provider, modelId: m.modelId })
    return { id: m.modelId, provider: m.provider, name: m.modelId }
  },
  set_thinking_level: (m) => {
    thinking = m.level
    entry({ type: "thinking_level_change", thinkingLevel: m.level })
    return undefined
  },
}

let buf = ""
process.stdin.on("data", (d) => {
  buf += d
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let m
    try {
      m = JSON.parse(line)
    } catch {
      out({ type: "response", command: "parse", success: false, error: "Failed to parse command" })
      continue
    }
    const reply = (fields) =>
      out({ ...(m.id ? { id: m.id } : {}), type: "response", command: m.type, ...fields })
    if (m.type === "extension_ui_response") {
      const r = dialogs.get(m.id)
      if (r) {
        dialogs.delete(m.id)
        r(m)
      }
    } else if (m.type === "prompt") {
      if (model.startsWith("unknown/"))
        reply({ success: false, error: "No API key found for the selected model" })
      else if (run && !m.streamingBehavior)
        reply({ success: false, error: "The agent is streaming; set streamingBehavior" })
      else {
        reply({ success: true, data: { disposition: run ? "queued" : "started" } })
        if (!run) prompt(m.message)
      }
    } else if (m.type === "steer") {
      reply({ success: true, data: { disposition: "queued" } })
      if (run) {
        run.steers.push(m.message)
        run.steered = true
        run.wake?.()
      }
    } else if (m.type === "abort") {
      if (run) {
        run.aborted = true
        run.wake?.()
      }
      for (const [id, r] of dialogs) {
        dialogs.delete(id)
        r({ cancelled: true })
      }
      const wait = async () => {
        while (run) await sleep(10)
        reply({ success: true })
      }
      wait()
    } else if (handlers[m.type]) {
      reply({ success: true, data: handlers[m.type](m) })
    } else reply({ success: false, error: `Unknown command: ${m.type}` })
  }
})
process.stdin.on("end", async () => {
  while (run) await sleep(10)
  process.exit(0)
})
