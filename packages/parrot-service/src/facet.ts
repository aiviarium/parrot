// The runtime as a Sparrow facet implementing parrot.agents@1. Handlers pass calls on to the runtime with
// the caller's principal, which the hub sets on every call it forwards, and turn the runtime's errors into
// Sparrow statuses.
import { type CallContext, type HandlerMap, SparrowError, Status, type schema } from "@aiviarium/sparrow"
import { agentsFacet } from "./codec"
import { ParrotError } from "./errors"
import type { Runtime } from "./runtime"
import { messageOf } from "./session"
import { VERSION } from "./version"

/** The facet's annotation that names the service's version, for a client's health view. */
export const VERSION_ANNOTATION = "parrot.version"

/** The facet's definition, under the name it is published as, annotated with the service's version. */
export function parrotFacet(name: string): schema.Facet {
  return { ...agentsFacet(name), annotations: { [VERSION_ANNOTATION]: VERSION } }
}

type Unary = (input: any, principal: string) => unknown
type Streaming = (input: any, signal: AbortSignal, principal: string) => AsyncIterable<unknown>

/** The handlers of the facet, keyed by its name as Session's options take them. */
export function parrotHandlers(name: string, runtime: Runtime): HandlerMap {
  const unary: Record<string, Unary> = {
    "Providers.list": () => runtime.listProviders(),
    "Providers.answerSignIn": (input) => runtime.answerSignIn(input),
    "Providers.signOut": (id) => runtime.signOut(id),
    "Sessions.list": (q) => runtime.list(q),
    "Sessions.get": (id) => runtime.get(id),
    "Sessions.start": (input, principal) => runtime.start(input, principal),
    "Sessions.prompt": (input, principal) => runtime.prompt(input, principal),
    "Sessions.interrupt": (id) => runtime.interrupt(id),
    "Sessions.configure": (input) => runtime.configure(input),
    "Sessions.stop": (id) => runtime.stop(id),
    "Sessions.remove": (id) => runtime.remove(id),
    "Sessions.history": (q) => runtime.history(q),
    "Sessions.unqueue": (ref) => runtime.unqueue(ref),
    "Sessions.resume": (id, principal) => runtime.resume(id, principal),
    "Sessions.edit": (input) => runtime.edit(input),
    "Sessions.move": (input) => runtime.move(input),
    "Sessions.promote": (ref, principal) => runtime.promote(ref, principal),
    "Sessions.discover": (q) => runtime.discover(q),
    "Sessions.attach": (input, principal) => runtime.attach(input, principal),
    "Requests.list": (q) => runtime.requests(q),
    "Requests.answer": (input, principal) => runtime.answer(input, principal),
  }
  const streaming: Record<string, Streaming> = {
    "Providers.signIn": (input, signal, principal) => runtime.signIn(input, signal, principal),
    "Sessions.watch": (input, signal) => runtime.watch(input, signal),
    "Sessions.watchList": (q, signal) => runtime.watchList(q, signal),
  }
  const handlers: Record<string, (input: any, ctx: CallContext) => unknown> = {}
  for (const [method, fn] of Object.entries(unary))
    handlers[method] = async (input, ctx) => {
      try {
        return await fn(input, ctx.principal)
      } catch (e) {
        throw toSparrow(e)
      }
    }
  for (const [method, fn] of Object.entries(streaming))
    handlers[method] = (input, ctx) => relay(() => fn(input, ctx.signal, ctx.principal))
  return { [name]: handlers }
}

async function* relay(open: () => AsyncIterable<unknown>): AsyncIterable<unknown> {
  try {
    yield* open()
  } catch (e) {
    throw toSparrow(e)
  }
}

function toSparrow(e: unknown): unknown {
  if (e instanceof SparrowError) return e
  if (e instanceof ParrotError) return new SparrowError(Status[e.code], e.message)
  return new SparrowError(Status.internal, messageOf(e))
}
