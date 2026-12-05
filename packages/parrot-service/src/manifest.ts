// The release manifest, release.json: what this build provides and requires. `parrot version --json` prints it,
// and the release publishes that output, so the file and the binary can't disagree.
import { agentsInterface } from "@aiviarium/parrot-api"
import { ROOKERY_REQUIRES, VERSION } from "./version"

/** The 40 hex digits of the commit a release build was made from; the build sets PARROT_COMMIT, and a source run has none. */
export const COMMIT = process.env.PARROT_COMMIT || "0".repeat(40)

export interface ReleaseManifest {
  schema: 1
  component: "parrot"
  version: string
  commit: string
  provides: Record<string, string>
  requires: Record<string, string>
}

export function releaseManifest(): ReleaseManifest {
  return {
    schema: 1,
    component: "parrot",
    version: VERSION,
    commit: COMMIT,
    provides: { [agentsInterface.name]: agentsInterface.version },
    requires: {
      ...ROOKERY_REQUIRES,
      // Sparrow's wire protocol, session.ProtocolVersion in deps/sparrow/go/session/config.go, which the TypeScript package doesn't export.
      "sparrow.protocol": "^2.0.0",
    },
  }
}
