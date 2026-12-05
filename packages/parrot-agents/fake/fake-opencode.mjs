#!/usr/bin/env node
// A fake `opencode serve` for tests: an HTTP server with the v2 routes Parrot calls, basic auth with the
// password in OPENCODE_PASSWORD, and an `/api/event` stream that plays a scripted reply instead of calling
// a model, in the shapes of opencode 2.4.4. Sessions and their messages are kept as JSON files in
// FAKE_OPENCODE_HOME, so another run of the fake lists and continues them, as opencode's own store does.
// It prints `server listening on http://127.0.0.1:<port>` once it listens. Plain Node (18+).
//
//   [[text:Hello]]  [[think:...]]  [[tool:read {"filePath":"a.txt"}]]  [[bash:echo hi]] (asks first)
//   [[subagent:Look around]]  [[hold]] (waits until steered or interrupted)  [[settings]] (says the model)
//   [[recall]]  [[fail:Overloaded]]  ([[settings]] says the model, its variant and the agent)
//
// `auth login <integration> --method <method>` (only in a terminal, as the real one) signs in the way the
// real one does it for openai/chatgpt-headless and github-copilot/device: a code to enter on a page, done after
// FAKE_OPENCODE_LOGIN_MS (300), and `--method key` for any integration asks for an API key in a terminal, echoing
// a mark for each character, as the real one does. The credentials are kept in FAKE_OPENCODE_HOME. `auth list --format json` and
// `auth logout <integration> <credential>` list and remove them.
import { execSync } from "node:child_process"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const args = process.argv.slice(2)
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("opencode v2.4.4 (fake)\n")
  process.exit(0)
}
const flag = (n) => {
  const i = args.indexOf(n)
  return i >= 0 ? args[i + 1] : undefined
}
const home = process.env.FAKE_OPENCODE_HOME ?? join(tmpdir(), "fake-opencode")
const password = process.env.OPENCODE_PASSWORD ?? ""
const directory = process.cwd()
mkdirSync(home, { recursive: true })

if (args[0] === "auth") {
  const file = join(home, "credentials.list")
  const stored = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"))
    } catch {
      return []
    }
  }
  const [, verb, integration] = args
  if (verb === "list") {
    const byIntegration = new Map()
    for (const c of stored()) {
      const l = byIntegration.get(c.integration) ?? []
      l.push({ type: "credential", id: c.id, label: c.integration, method: c.method })
      byIntegration.set(c.integration, l)
    }
    // A key in the environment is a connection of its own, as opencode lists one.
    if (process.env.FAKE_OPENCODE_ENV_KEY)
      byIntegration.set("fake-env", [{ type: "environment", id: "env_1", label: "FAKE_API_KEY" }])
    process.stdout.write(
      `${JSON.stringify([...byIntegration].map(([id, connections]) => ({ id, name: id, connections })))}\n`,
    )
  } else if (verb === "logout") {
    writeFileSync(
      file,
      JSON.stringify(stored().filter((c) => !(c.integration === integration && c.id === args[3]))),
    )
    process.stdout.write(`Removed account from ${integration}\n`)
  } else if (verb === "login") {
    if (!process.stdin.isTTY) {
      process.stdout.write("API key input requires an interactive terminal\n")
      process.exit(1)
    }
    const method = flag("--method")
    const wait = () => new Promise((r) => setTimeout(r, Number(process.env.FAKE_OPENCODE_LOGIN_MS ?? 300)))
    process.stdout.write("┌  Connect an integration\n│\n")
    if (integration === "github-copilot" && method === "device") {
      process.stdout.write(
        "◆  Select GitHub deployment type\n│  ● GitHub.com (Public)\n│  ○ GitHub Enterprise\n└\n",
      )
      await new Promise((r) => process.stdin.once("data", r))
      process.stdout.write("◇  Select GitHub deployment type\n│  GitHub.com\n│\n")
    } else if (method === "key") {
      process.stdout.write(`◆  Enter your ${integration} API key\n│  _\n└\n`)
      process.stdin.setRawMode(true)
      let key = ""
      for await (const chunk of process.stdin) {
        key += chunk
        process.stdout.write("▪".repeat(String(chunk).replace(/[\r\n]/g, "").length))
        if (/[\r\n]/.test(key)) break
      }
      key = key.split(/[\r\n]/)[0].trim()
      if (!key) {
        process.stdout.write("■  An API key is required\n")
        process.exit(1)
      }
      writeFileSync(
        file,
        JSON.stringify([...stored(), { integration, method, id: `cred_${stored().length + 1}`, key }]),
      )
      process.stdout.write(`\n◇  Connected to ${integration}\n│\n└  Done\n`)
      process.exit(0)
    } else if (!(integration === "openai" && method === "chatgpt-headless")) {
      process.stdout.write(`■  Authentication method not found: ${method}. Available: chatgpt-headless\n`)
      process.exit(1)
    }
    process.stdout.write(
      `◇  Authorization started\n│\n●  Enter code: FAKE-12345\n│\n●  https://example.com/fake-opencode/device\n│\n◇  Waiting for authorization...\n`,
    )
    await wait()
    writeFileSync(
      file,
      JSON.stringify([...stored(), { integration, method, id: `cred_${stored().length + 1}` }]),
    )
    process.stdout.write(`│\n◇  Connected to ${integration}\n│\n└  Done\n`)
  }
  process.exit(0)
}

const load = (id) => {
  try {
    return JSON.parse(readFileSync(join(home, `${id}.json`), "utf8"))
  } catch {
    return null
  }
}
const save = (s) => writeFileSync(join(home, `${s.id}.json`), JSON.stringify(s))
const sessions = () =>
  readdirSync(home)
    .filter((n) => n.endsWith(".json"))
    .map((n) => load(n.slice(0, -5)))
    .filter(Boolean)

let counter = 0
const id = (prefix) => `${prefix}_${process.pid}_${++counter}`
const listeners = new Set()
const emit = (type, data) => {
  const e = `data: ${JSON.stringify({ id: id("evt"), type, data })}\n\n`
  for (const res of listeners) res.write(e)
}
const runs = new Map() // session id → { aborted, steers, steered, wake }
const permissions = new Map() // request id → resolve

function view(s) {
  return {
    id: s.id,
    projectID: "fake-project",
    ...(s.parentID ? { parentID: s.parentID } : {}),
    ...(s.title ? { title: s.title } : {}),
    model: s.model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: s.created, updated: s.updated },
    location: { directory: s.directory },
  }
}

async function run(s, text) {
  const r = { aborted: false, steers: [], steered: false, wake: null }
  runs.set(s.id, r)
  const sid = s.id
  const say = (t) => {
    const mid = id("msg")
    emit("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 })
    for (const w of t.split(/(?<= )/))
      emit("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: w })
    emit("session.text.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: t })
    s.messages.push({ id: mid, type: "assistant", content: [{ type: "text", text: t }] })
  }
  const tick = () => new Promise((res) => setImmediate(res))
  const tool = (name, input, output, failed = false) => {
    const mid = id("msg")
    const cid = id("call")
    emit("session.tool.called", {
      sessionID: sid,
      assistantMessageID: mid,
      id: cid,
      input,
      native: { tool: name },
    })
    emit(failed ? "session.tool.failed" : "session.tool.success", {
      sessionID: sid,
      assistantMessageID: mid,
      id: cid,
      ...(failed ? { error: { message: output } } : { content: [{ type: "text", text: output }] }),
    })
    s.messages.push({
      id: mid,
      type: "assistant",
      content: [
        {
          type: "tool",
          id: cid,
          name,
          state: { status: failed ? "error" : "completed", input, content: [{ type: "text", text: output }] },
        },
      ],
    })
    return cid
  }
  const steered = () => {
    while (r.steers.length && !r.aborted) {
      const t = r.steers.shift()
      s.said.push(t)
      s.messages.push({ id: id("msg"), type: "user", text: t })
      say(`Steered: ${t}`)
    }
  }
  s.said.push(text)
  s.messages.push({ id: id("msg"), type: "user", text })
  s.title ??= text.split("\n")[0].slice(0, 80)
  emit("session.execution.started", { sessionID: sid })
  let failed = null
  const ds = [...text.matchAll(/\[\[(\w+)(?::([\s\S]*?))?\]\]/g)]
  if (!ds.length) say(`You said: ${text}`)
  for (const [, op, a = ""] of ds) {
    await tick()
    steered()
    if (r.aborted || failed) break
    switch (op) {
      case "text":
        say(a)
        break
      case "think": {
        const mid = id("msg")
        emit("session.reasoning.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 })
        emit("session.reasoning.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: a })
        s.messages.push({ id: mid, type: "assistant", content: [{ type: "reasoning", text: a }] })
        break
      }
      case "tool": {
        const sp = a.indexOf(" ")
        tool(sp < 0 ? a : a.slice(0, sp), sp < 0 ? {} : JSON.parse(a.slice(sp + 1)), "ok")
        break
      }
      case "bash": {
        const pid = id("per")
        const reply = new Promise((res) => permissions.set(pid, res))
        emit("permission.asked", { id: pid, sessionID: sid, action: "bash", resources: [a] })
        const answer = await Promise.race([reply, new Promise((res) => (r.wake = () => res(null)))])
        permissions.delete(pid)
        if (r.aborted || !answer) break
        emit("permission.replied", { sessionID: sid, requestID: pid, reply: answer.decision })
        if (answer.decision === "reject") {
          tool("shell", { command: a }, "The user rejected the command", true)
          say("I did not run it.")
        } else {
          tool("shell", { command: a }, execSync(a, { cwd: s.directory, encoding: "utf8" }))
          say("Ran it.")
        }
        break
      }
      case "subagent": {
        const child = id("ses")
        emit("session.created", { sessionID: child, parentID: sid, title: a })
        emit("session.idle", { sessionID: child })
        say("It is done.")
        break
      }
      case "hold":
        // A message that steered the turn before it got here counts too.
        while (!r.steered && !r.aborted) await new Promise((res) => (r.wake = res))
        break
      case "settings":
        say(
          `Settings: model=${s.model.providerID}/${s.model.id}${s.model.variant ? ` variant=${s.model.variant}` : ""}${s.agent && s.agent !== "build" ? ` agent=${s.agent}` : ""}`,
        )
        break
      case "recall":
        say(`Before this you said: ${s.said.slice(0, -1).join(" / ") || "nothing"}`)
        break
      case "fail":
        failed = a || "failed"
        break
    }
  }
  if (!failed) steered()
  emit("session.step.ended", {
    sessionID: sid,
    finish: "stop",
    tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 10, write: 0 } },
    cost: 0.002,
  })
  if (r.aborted) emit("session.execution.interrupted", { sessionID: sid, reason: "user" })
  else if (failed)
    emit("session.execution.failed", { sessionID: sid, error: { type: "UnknownError", message: failed } })
  else emit("session.execution.succeeded", { sessionID: sid })
  s.messages.push({
    id: id("msg"),
    type: "idle",
    outcome: r.aborted ? "interrupted" : failed ? "failed" : "succeeded",
  })
  s.updated = Date.now()
  save(s)
  runs.delete(sid)
  emit("session.idle", { sessionID: sid })
}

function body(req) {
  return new Promise((res) => {
    let b = ""
    req.on("data", (d) => {
      b += d
    })
    req.on("end", () => {
      try {
        res(b ? JSON.parse(b) : {})
      } catch {
        res({})
      }
    })
  })
}

// A test can count the servers that were started: each appends a line here.
if (process.env.FAKE_OPENCODE_SERVER_LOG) appendFileSync(process.env.FAKE_OPENCODE_SERVER_LOG, "serve\n")
const server = createServer(async (req, res) => {
  const send = (code, v) => {
    res.writeHead(code, { "content-type": "application/json" })
    res.end(JSON.stringify(v))
  }
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  if (!password || req.headers.authorization !== auth)
    return send(401, { _tag: "UnauthorizedError", message: "Authentication required" })
  const url = new URL(req.url, "http://fake")
  const parts = url.pathname.split("/").filter(Boolean)
  const b = req.method === "POST" ? await body(req) : {}
  const location = { directory }
  if (url.pathname === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(`data: ${JSON.stringify({ id: id("evt"), type: "server.connected", data: {} })}\n\n`)
    listeners.add(res)
    req.on("close", () => listeners.delete(res))
    return
  }
  // The models of every provider opencode has, as `?all=true` asks for.
  if (url.pathname === "/api/model")
    return send(200, {
      location,
      data: [
        { modelID: "fake-1", providerID: "fake", name: "Fake 1", enabled: true },
        { modelID: "fake-2", providerID: "fake", name: "Fake 2", enabled: true },
      ],
    })
  if (url.pathname === "/api/agent")
    return send(200, {
      location,
      data: [
        { id: "build", name: "Build", description: "The default agent.", mode: "primary", hidden: false },
        { id: "plan", name: "Plan", mode: "primary", hidden: false },
        { id: "general", name: "General", mode: "subagent", hidden: false },
        { id: "title", name: "Title", mode: "primary", hidden: true },
      ],
    })
  if (url.pathname === "/api/command")
    return send(200, { location, data: [{ name: "review", description: "review changes" }] })
  if (url.pathname === "/api/session" && req.method === "GET")
    return send(200, {
      data: sessions()
        .sort((x, y) => y.updated - x.updated)
        .map(view),
    })
  if (url.pathname === "/api/session" && req.method === "POST") {
    const now = Date.now()
    const s = {
      id: id("ses"),
      directory,
      created: now,
      updated: now,
      model: b.model
        ? {
            id: b.model.id,
            providerID: b.model.providerID,
            ...(b.model.variant ? { variant: b.model.variant } : {}),
          }
        : { id: "fake-1", providerID: "fake" },
      agent: b.agent ?? "build",
      said: [],
      messages: [],
    }
    save(s)
    return send(200, { data: view(s) })
  }
  const s = parts[0] === "api" && parts[1] === "session" && parts[2] ? load(parts[2]) : null
  if (parts[1] === "session" && !s)
    return send(404, {
      _tag: "SessionNotFoundError",
      sessionID: parts[2],
      message: `Session not found: ${parts[2]}`,
    })
  if (s && parts.length === 3) return send(200, { data: view(s) })
  if (s && parts[3] === "message") {
    // Pages of the history, oldest first: the cursor is where the next page starts, and carries the order.
    if (url.searchParams.has("cursor") && url.searchParams.has("order"))
      return send(400, { message: "Cursor cannot be combined with order" })
    if (!url.searchParams.has("cursor") && url.searchParams.get("order") !== "asc")
      return send(400, { message: "the fake serves order=asc" })
    const limit = Number(url.searchParams.get("limit") ?? 50)
    const start = Number(url.searchParams.get("cursor") ?? 0)
    const next = start + limit
    return send(200, {
      data: s.messages.slice(start, next),
      cursor: next < s.messages.length ? { next: String(next) } : {},
    })
  }
  if (s && parts[3] === "prompt") {
    const r = runs.get(s.id)
    if (r && b.delivery === "steer") {
      r.steers.push(b.text)
      r.steered = true
      r.wake?.()
      return send(200, { data: { disposition: "steered" } })
    }
    if (r) return send(409, { message: "busy" })
    run(s, String(b.text ?? ""))
    return send(200, { data: { disposition: "started" } })
  }
  if (s && parts[3] === "interrupt") {
    const r = runs.get(s.id)
    if (r) {
      r.aborted = true
      r.wake?.()
    }
    return send(200, { interrupted: !!r })
  }
  if (s && parts[3] === "model") {
    s.model = {
      id: b.model.id,
      providerID: b.model.providerID,
      ...(b.model.variant ? { variant: b.model.variant } : {}),
    }
    save(s)
    emit("session.model.selected", { sessionID: s.id, model: s.model })
    return send(200, { data: view(s) })
  }
  if (s && parts[3] === "agent") {
    s.agent = b.agent
    save(s)
    return send(200, { data: view(s) })
  }
  if (s && parts[3] === "permission" && parts[5] === "reply") {
    const resolve = permissions.get(parts[4])
    if (!resolve) return send(404, { message: "no such permission" })
    resolve(b)
    return send(200, { data: true })
  }
  send(404, { message: "not found" })
})

server.listen(Number(flag("--port") ?? 0), flag("--hostname") ?? "127.0.0.1", () => {
  process.stdout.write(`server listening on http://127.0.0.1:${server.address().port}\n`)
})
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0))
