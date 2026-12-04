// The way a service reaches the Rookery host it runs on. A host starts the service with `--stdio` and
// relays its facet; on the same session the service can call the host's own facet, `host.<id>`, as the
// account it runs as. The host names its node in ROOKERY_NODE. Terminals, and the accessibility tree of a
// program in one, are methods of that facet.
//
// Only the types come from Rookery's published API (deps/rookery/api), so the service needs nothing of it
// at run time.
import type { Session } from "@aiviarium/sparrow"
import type { host } from "@rookery/api"

export type HostMethods = host.Methods
export type HostMethod = keyof HostMethods

/** What a provider calls on the host. A test gives it a scripted host. */
export interface HostCalls {
  /** Calls a method of the host's facet. A call to a host that is not there fails with the reason. */
  call<M extends HostMethod>(
    method: M,
    input: HostMethods[M]["input"],
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<HostMethods[M]["output"]>
  /** The items of a method that streams, until the signal aborts or the host ends the call. */
  stream<M extends HostMethod>(
    method: M,
    input: HostMethods[M]["input"],
    signal: AbortSignal,
  ): AsyncIterable<HostMethods[M]["output"]>
}

/** How long a call to the host may take beyond the wait it asks for. */
const SLACK_MS = 15_000
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * A HostCalls that is bound to the service's session once it exists: providers are made before the session
 * connects. Until then, and when the service is not on a host, every call fails saying so.
 */
export class HostLink implements HostCalls {
  private bound: { session: Session; node: string } | undefined

  /** The node of the host this service runs on, from ROOKERY_NODE. */
  static nodeOf(env: Record<string, string | undefined> = process.env): string | undefined {
    const n = env.ROOKERY_NODE?.trim()
    return n || undefined
  }

  /** Whether the service is bound to a host. */
  get available(): boolean {
    return !!this.bound
  }

  bind(session: Session, node: string) {
    this.bound = { session, node }
  }

  private target() {
    if (!this.bound)
      throw new Error(
        "this service does not run on a Rookery host: ROOKERY_NODE names none, or it is not connected",
      )
    return this.bound
  }

  async call<M extends HostMethod>(
    method: M,
    input: HostMethods[M]["input"],
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<HostMethods[M]["output"]> {
    const { session, node } = this.target()
    const out = await session.call(node, method, input, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    return out as HostMethods[M]["output"]
  }

  async *stream<M extends HostMethod>(
    method: M,
    input: HostMethods[M]["input"],
    signal: AbortSignal,
  ): AsyncIterable<HostMethods[M]["output"]> {
    const { session, node } = this.target()
    const call = session.stream(node, method, input, { signal })
    try {
      for await (const item of call) yield item as HostMethods[M]["output"]
    } finally {
      call.cancel()
    }
  }
}

/** The call timeout for a wait of `waitMs` on the host. */
export const waitTimeout = (waitMs: number) => waitMs + SLACK_MS
