// A typed client for parrot.agents facets over any Sparrow session. It needs only the session's call and
// stream methods, so a Session of @aiviarium/sparrow fits. Finding facets uses Sparrow's compat functions.
import { compat } from "@aiviarium/sparrow"
import { agentsInterface, type Methods } from "./generated"
import { agentsKnown } from "./known"

/** What the client needs of a Sparrow session. */
export interface Caller {
  call(facet: string | number, method: string | number, input?: unknown, opts?: CallOptions): Promise<unknown>
  stream(
    facet: string | number,
    method: string | number,
    input?: unknown,
    opts?: CallOptions,
  ): AsyncIterable<unknown>
}

export interface CallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export type MethodName = keyof Methods
export type UnaryMethod = { [M in MethodName]: Methods[M]["kind"] extends "unary" ? M : never }[MethodName]
export type StreamMethod = {
  [M in MethodName]: Methods[M]["kind"] extends "serverStream" ? M : never
}[MethodName]
export type Input<M extends MethodName> = Methods[M]["input"]
export type Output<M extends MethodName> = Methods[M]["output"]

/** Calls the methods of one parrot.agents facet. */
export class AgentsClient {
  constructor(
    readonly caller: Caller,
    /** The facet's name or ID in the caller's schema, such as host.<id>.parrot. */
    readonly facet: string | number,
  ) {}

  call<M extends UnaryMethod>(method: M, input: Input<M>, opts?: CallOptions): Promise<Output<M>> {
    return this.caller.call(this.facet, method, input, opts) as Promise<Output<M>>
  }

  stream<M extends StreamMethod>(method: M, input: Input<M>, opts?: CallOptions): AsyncIterable<Output<M>> {
    return this.caller.stream(this.facet, method, input, opts) as AsyncIterable<Output<M>>
  }
}

/** The interface's hash as bytes, as a facet's `implements` holds it. */
export const agentsHash: Uint8Array = Uint8Array.from(
  agentsInterface.hash.match(/../g)!.map((h) => Number.parseInt(h, 16)),
)

/**
 * The interface document of this version as bytes. A hub that checks `implements` claims needs the document
 * of every version its services run: those are the files in this package's interfaces/ folder.
 */
export function agentsDocument(): Uint8Array {
  return Uint8Array.from(atob(agentsInterface.document), (c) => c.charCodeAt(0))
}

/** A facet as a schema lists it. */
export interface FacetEntry {
  id: number
  name: string
  implements: Uint8Array | null
}

/** What finding facets reads of a schema: its facets and its annotations, where a hub names the interfaces. */
export interface AgentsSchema<F extends FacetEntry> extends compat.SchemaLike {
  facets: ReadonlyArray<F>
}

/** The facets that implement parrot.agents in this package's major version, and the problems with finding them. */
export interface AgentsFound<F extends FacetEntry> {
  /** In ascending order of facet ID. A service one minor version older or newer is among them. */
  facets: F[]
  /**
   * What to tell the person, worded by `compat.message`: an older minor version (a warning, since some
   * methods are missing), a newer or older major version, or no service at all.
   */
  problems: compat.Problem[]
}

/**
 * Finds the facets of a schema that implement parrot.agents from the version this package is built for up to
 * its major version's end, by the hash of the document each claims and the interface list of the hub.
 */
export function findAgents<F extends FacetEntry>(schema: AgentsSchema<F>): AgentsFound<F> {
  const found = compat.facetsImplementing(
    schema,
    agentsInterface.name,
    `^${agentsInterface.version}`,
    agentsKnown,
  )
  const byId = new Map<number, F>(schema.facets.map((f) => [f.id, f]))
  return { facets: found.matches.map((m) => byId.get(m.id)!), problems: found.problems }
}

/** The facets of a schema that implement parrot.agents@1: one for each machine with a Parrot service. It ignores the problems `findAgents` reports. */
export function agentsFacets<F extends FacetEntry>(schema: AgentsSchema<F>): F[] {
  return findAgents(schema).facets
}
