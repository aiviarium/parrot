// A typed client for parrot.agents facets over any Sparrow session. It needs only the session's call and
// stream methods, so this package depends on no Sparrow library: a Session of @aiviarium/sparrow fits.
import { agentsInterface, type Methods } from "./generated"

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

/** The facets of a schema that implement parrot.agents@1: one for each machine with a Parrot service. */
export function agentsFacets<F extends FacetEntry>(schema: { facets: F[] }): F[] {
  return schema.facets.filter((f) => f.implements !== null && sameBytes(f.implements, agentsHash))
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i])
}
