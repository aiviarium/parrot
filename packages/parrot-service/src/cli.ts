#!/usr/bin/env bun
// The parrot command: serves the runtime on a hub or to a parent process, and prints the interface.
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { agentsDocument, agentsInterface } from "@aiviarium/parrot-api"
import { cbor } from "@aiviarium/sparrow"
import { DEFAULT_MAX_TURNS } from "./capacity"
import { HostLink } from "./hostlink"
import type { Provider } from "./provider"
import { builtinProviders } from "./providers"
import { AcpProvider, acpAgent } from "./providers/acp"
import { FakeProvider } from "./providers/fake"
import { TerminalProvider, terminalAgent } from "./providers/terminal"
import { rookeryConfig } from "./rookery-config"
import { Runtime } from "./runtime"
import { serveHub, serveStdio, VERSION } from "./serve"
import { messageOf } from "./session"
import { SqliteStore } from "./sqlite"
import { MemoryStore } from "./store"

const USAGE = `Usage:
  parrot serve --hub URL --node ID [options]   serve on a Sparrow hub, as the node ID
  parrot serve --stdio [options]               serve to the parent process on standard input and output
  parrot interface [--hash | --ref-interfaces] write the parrot.agents interface document, its hash, or
                                               the reference hub's ref.interfaces extension holding it, as hex
  parrot version

Options of serve:
  --facet NAME             the facet's name: the node's id or a name under it (default: the node's id,
                           or parrot with --stdio)
  --credential-file FILE   the node's link credential (default: $PARROT_HUB_CREDENTIAL)
  --state-dir DIR          where sessions are kept (default: $XDG_STATE_HOME/parrot)
  --memory                 keep sessions in memory only
  --max-turns N            turns that run at once on one provider's account, the rest wait in line
                           (default: $PARROT_MAX_TURNS, the feature's
                           maxTurns on a Rookery host, or 4)
  --provider ID            run this provider; repeat it for several (default: every built-in one: claude, codex, pi,
                           opencode, and every --acp agent)
  --acp ID=COMMAND         add an ACP agent as the provider ID, such as gemini="gemini --experimental-acp"; the
                           command is split at spaces; repeat it for several
  --terminal ID=COMMAND    add an agent that has only a terminal screen as the provider ID, such as
                           claude-tui=claude; it runs in a terminal of the Rookery host (ROOKERY_NODE), whose
                           profile for the program reads its screen; repeat it for several
  --fake                   add the fake provider, a scripted agent for trying a client
  --fake-sign-in           with the fake provider, start it signed out, so a client can try signing in, with an account or a key
  --fake-transcripts DIR   a folder of fake transcripts for the fake provider to discover

Environment:
  ROOKERY_CONFIG           on a Rookery host, the feature's config as JSON: fake, true to add the fake provider
`

const log = (m: string) => process.stderr.write(`parrot: ${m}\n`)

function fail(message: string): never {
  log(message)
  process.exit(2)
}

async function main(argv: string[]) {
  const [command, ...rest] = argv
  switch (command) {
    case "serve":
      return serve(rest)
    case "interface": {
      const { values } = parseArgs({
        args: rest,
        options: { hash: { type: "boolean" }, "ref-interfaces": { type: "boolean" } },
      })
      if (values.hash) process.stdout.write(`${agentsInterface.hash}\n`)
      else if (values["ref-interfaces"])
        process.stdout.write(`${Buffer.from(cbor.encode([agentsDocument()])).toString("hex")}\n`)
      else process.stdout.write(agentsDocument())
      return
    }
    case "version":
      process.stdout.write(`parrot ${VERSION} (${agentsInterface.name}@${agentsInterface.version})\n`)
      return
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE)
      return
    default:
      fail(`unknown command ${command}\n${USAGE}`)
  }
}

async function serve(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      hub: { type: "string" },
      node: { type: "string" },
      stdio: { type: "boolean" },
      facet: { type: "string" },
      "credential-file": { type: "string" },
      "state-dir": { type: "string" },
      memory: { type: "boolean" },
      "max-turns": { type: "string" },
      provider: { type: "string", multiple: true },
      acp: { type: "string", multiple: true },
      terminal: { type: "string", multiple: true },
      fake: { type: "boolean" },
      "fake-sign-in": { type: "boolean" },
      "fake-transcripts": { type: "string" },
    },
  })
  if (!!values.hub === !!values.stdio) fail(`serve needs one of --hub and --stdio\n${USAGE}`)
  if (values.hub && !values.node) fail("--hub needs --node, the node's id on the hub")

  const hostLink = new HostLink()
  const hostNode = HostLink.nodeOf()
  let acp: Provider[]
  let terminals: Provider[]
  let addFake = !!values.fake
  let hostMaxTurns: number | undefined
  try {
    // On a Rookery host the feature's config adds to the options: rookeryd sets ROOKERY_CONFIG.
    const rookery = rookeryConfig()
    addFake ||= rookery.fake
    hostMaxTurns = rookery.maxTurns
    acp = (values.acp ?? []).map((spec) => new AcpProvider(acpAgent(spec)))
    terminals = (values.terminal ?? []).map((spec) => new TerminalProvider(terminalAgent(spec), hostLink))
  } catch (e) {
    fail((e as Error).message)
  }
  if (terminals.length && !values.stdio)
    fail(
      "--terminal runs agents in the terminals of the Rookery host this service is started by, so it needs --stdio",
    )
  if (terminals.length && !hostNode)
    fail("--terminal needs the host's node in $ROOKERY_NODE, which the host sets")
  const builtin = [...builtinProviders(), ...acp, ...terminals]
  const fake = new FakeProvider({
    ...(values["fake-sign-in"] ? { signedOut: true, keySignIn: true } : {}),
    ...(values["fake-transcripts"] ? { transcripts: values["fake-transcripts"] } : {}),
  })
  // Without --provider the providers are the built-in ones as they are: an agent in a terminal named fake is not
  // the fake provider.
  const providers: Provider[] = []
  for (const id of values.provider ?? []) {
    const p = builtin.find((b) => b.id === id) ?? (id === "fake" ? fake : undefined)
    if (!p)
      fail(`there is no provider ${id}; the ones there are: ${builtin.map((b) => b.id).join(", ")}, and fake`)
    providers.push(p)
  }
  if (!values.provider) providers.push(...builtin)
  if ((addFake || values["fake-transcripts"]) && !providers.includes(fake)) providers.push(fake)
  for (const [i, p] of providers.entries())
    if (providers.findIndex((q) => q.id === p.id) !== i) fail(`two providers are called ${p.id}`)
  const stateDir =
    values["state-dir"] ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "parrot")
  const store = values.memory
    ? new MemoryStore()
    : new SqliteStore(join(stateDir, "parrot.db"), {
        onError: (e) => log(`the database did not take a write, which is tried again: ${e.message}`),
      })
  const maxTurns = Number(
    values["max-turns"] ?? process.env.PARROT_MAX_TURNS ?? hostMaxTurns ?? DEFAULT_MAX_TURNS,
  )
  if (!Number.isInteger(maxTurns) || maxTurns < 1) fail("--max-turns takes a whole number of at least 1")
  const runtime = new Runtime({ providers, store, log, maxTurns })

  const ac = new AbortController()
  const stop = () => ac.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    if (values.stdio)
      await serveStdio(runtime, values.facet ?? "parrot", log, (session) => {
        if (hostNode) hostLink.bind(session, hostNode)
      })
    else {
      const credential = values["credential-file"]
        ? (await Bun.file(values["credential-file"]).text()).trim()
        : process.env.PARROT_HUB_CREDENTIAL
      if (!credential)
        fail("the hub needs the node's credential: --credential-file FILE or $PARROT_HUB_CREDENTIAL")
      await serveHub(runtime, {
        url: values.hub!,
        node: values.node!,
        facet: values.facet ?? values.node!,
        credential,
        signal: ac.signal,
        log,
      })
    }
  } finally {
    await runtime.close()
  }
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (e) => {
    log(messageOf(e))
    process.exit(1)
  },
)
