// The plugin's service task against a source that follows releases: Ansible runs tasks/service.yml with the
// variables Rookery gives a task for such a source, the release being a made-up one served from a folder, and the
// binary it installs is then started as the service of a Rookery dev host (webdev). scripts/test-rookery.sh builds
// webdev of the pinned Rookery release and the binary from this repository, and runs this file with PARROT_WEBDEV,
// PARROT_RELEASE_BIN and ansible-playbook on the PATH; without them it skips.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Session } from "@aiviarium/sparrow"
import { VERSION } from "../src/version"
import { folder, within } from "./helpers"
import { connectOwner, startWebdev } from "./webdev"

const WEBDEV = process.env.PARROT_WEBDEV
const RELEASE_BIN = process.env.PARROT_RELEASE_BIN
const ROOT = join(import.meta.dir, "../../..")
const TASKS = join(ROOT, "rookery-plugin/tasks/service.yml")
const INTERFACE = join(ROOT, "rookery-plugin/interfaces/parrot.agents.cbor")
// The asset name the task picks for this machine.
const ASSET = `parrot-linux-${process.arch === "arm64" ? "arm64" : "amd64"}`

setDefaultTimeout(60_000)

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

/** Runs the service task as Rookery's role would, for a plugin source with these variables. */
async function apply(dir: string, vars: Record<string, unknown>) {
  const home = join(dir, "ansible")
  const playbook = join(dir, "play.yml")
  writeFileSync(
    playbook,
    JSON.stringify([
      {
        hosts: "localhost",
        connection: "local",
        gather_facts: true,
        tasks: [{ name: "Apply the service feature", "ansible.builtin.include_tasks": TASKS }],
      },
    ]),
  )
  const p = Bun.spawn(
    ["ansible-playbook", "-i", "localhost,", playbook, "--extra-vars", JSON.stringify(vars)],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        ANSIBLE_HOME: home,
        ANSIBLE_LOCAL_TEMP: join(home, "tmp"),
        ANSIBLE_NOCOLOR: "1",
      },
    },
  )
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  return { out: out + err, ok: code === 0 }
}

describe.skipIf(!WEBDEV || !RELEASE_BIN)("the service from a release", () => {
  // Folders for the whole describe: helpers' folder() is removed after each test, and these outlive the first.
  let base = ""
  let releases = ""
  let target = ""
  let server: ReturnType<typeof Bun.serve>
  let vars: Record<string, unknown>
  let stop: () => Promise<void> = async () => {}
  let session: Session
  let hostId = ""

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "parrot-release-")))
    releases = join(base, "releases")
    target = join(base, "lib")
    mkdirSync(releases)
    copyFileSync(RELEASE_BIN!, join(releases, ASSET))
    chmodSync(join(releases, ASSET), 0o755)
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const file = join(releases, new URL(req.url).pathname.replace(/^\/+/, "").replaceAll("/", "_"))
        return existsSync(file) ? new Response(Bun.file(file)) : new Response("not found", { status: 404 })
      },
    })
    // What a task gets for a source that follows releases: the version, the address of its files, ending in a
    // slash, and each file's SHA-256 by name.
    vars = {
      rookery_plugin_source_kind: "git",
      rookery_plugin_source_version: "9.9.9",
      rookery_plugin_source_release: `http://127.0.0.1:${server.port}/`,
      rookery_plugin_source_sha256: { [ASSET]: sha256(join(releases, ASSET)) },
      rookery_parrot_bin_dir: target,
    }
  })

  afterAll(async () => {
    server?.stop(true)
    await session?.close().catch(() => {})
    await stop()
    rmSync(base, { recursive: true, force: true })
  })

  test("installs the release's binary, and a second run changes nothing", async () => {
    const first = await apply(folder(), vars)
    expect(first.ok, first.out).toBe(true)
    expect(statSync(join(target, "parrot")).mode & 0o111).not.toBe(0)
    expect(sha256(join(target, "parrot"))).toBe(sha256(join(releases, ASSET)))
    const second = await apply(folder(), vars)
    expect(second.ok, second.out).toBe(true)
    expect(second.out).toContain("changed=0")
  })

  test("refuses a binary that isn't the one recorded, and installs nothing", async () => {
    const other = join(folder(), "lib")
    const bad = await apply(folder(), {
      ...vars,
      rookery_parrot_bin_dir: other,
      rookery_plugin_source_sha256: { [ASSET]: "0".repeat(64) },
    })
    expect(bad.ok).toBe(false)
    expect(bad.out).toMatch(/checksum/i)
    expect(existsSync(join(other, "parrot"))).toBe(false)
  })

  test("refuses a source that doesn't follow releases, in words", async () => {
    const res = await apply(folder(), {
      ...vars,
      rookery_plugin_source_release: "",
      rookery_plugin_source_sha256: {},
    })
    expect(res.ok).toBe(false)
    expect(res.out).toContain("releases followed")
  })

  test("the installed binary starts as a service of a Rookery host and answers", async () => {
    const out = Bun.spawnSync([join(target, "parrot"), "version"])
    expect(out.stdout.toString().trim()).toBe(`parrot ${VERSION}`)
    const web = await startWebdev(WEBDEV!, [
      "-service",
      `${join(target, "parrot")} serve --stdio`,
      "-service-facets",
      "parrot",
      "-service-config",
      JSON.stringify({ fake: true }),
      "-interface",
      INTERFACE,
    ])
    stop = web.stop
    hostId = web.info.host
    session = await connectOwner(web.info)
    const facet = `host.${hostId}.svc.webdev.service.parrot`
    const providers = (await within(
      (async () => {
        for (;;) {
          try {
            return await session.call(facet, "Providers.list", null)
          } catch {
            await new Promise((r) => setTimeout(r, 50))
          }
        }
      })(),
      "the installed service to answer",
      30_000,
    )) as { id?: string }[]
    expect(providers.length).toBeGreaterThan(0)
  })
})
