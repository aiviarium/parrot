// What a provider is to the runtime. A provider runs one kind of agent CLI: it says what the CLI offers,
// starts it for a session, and reads the sessions the CLI recorded. The runtime owns everything else: ids,
// turns, the queue, requests, sequence numbers, the store and the watchers. A provider reports what its CLI
// does through a Sink and never sees a session's log.
import type {
  Answer,
  ItemBody,
  NativeRef,
  Provider as ProviderInfo,
  RequestBody,
  Source,
  Usage,
} from "@aiviarium/parrot-api"

export type { ProviderInfo }

/** A file of a prompt, with its bytes. */
export interface PromptFile {
  name: string
  contentType: string
  data: Uint8Array
}

/** What a binding sends the CLI. */
export interface PromptPayload {
  text: string
  attachments: PromptFile[]
  context: { uri: string; title?: string; text: string }[]
}

export interface StartOptions {
  /** The session's id on this service, for logs and the CLI's environment. */
  session: string
  cwd: string
  model?: string
  effort?: string
  mode?: string
  /** The provider's record of the session, to resume it. */
  resume?: NativeRef
  /** Settings of the provider's own, by name. */
  options: Record<string, string>
}

export interface Settings {
  model?: string
  effort?: string
  mode?: string
}

export interface ItemOptions {
  parent?: string
  /** Its text is still arriving. False when absent. */
  streaming?: boolean
  /** Where its content came from. `native` when absent. */
  source?: Source
}

export interface TurnEnd {
  status: "completed" | "interrupted" | "failed"
  stop?: string
  error?: string
  usage?: Usage
}

/**
 * Where a provider reports what its CLI does. Item and request ids are the provider's and unique in the
 * session; reporting an id again replaces what it held. A binding's sink goes quiet once the binding ends.
 */
export interface Sink {
  /** An item, new or replaced as a whole. */
  item(id: string, body: ItemBody, opts?: ItemOptions): void
  /** Changes fields of an item's body, and its streaming flag. */
  patch(id: string, fields: Record<string, unknown>, opts?: { streaming?: boolean }): void
  /** Adds text to a streaming item's field: text, or output for a tool or command. */
  delta(id: string, field: "text" | "output", text: string): void
  removed(id: string): void
  /** The CLI asks a person something. The turn waits until it is answered or withdrawn. */
  request(id: string, body: RequestBody, opts?: { item?: string }): void
  /** The CLI no longer waits for the request. */
  withdrawn(id: string): void
  /**
   * A turn the CLI started by itself, or one a transcript shows. Prompts sent through a binding start their
   * own. A key, such as the id of the prompt that started it, gives the turn the same id each time the
   * transcript is read.
   */
  turnStarted(key?: string): void
  turnEnded(end: TurnEnd): void
  /** The session's usage so far. */
  usage(usage: Usage): void
  /** The CLI's record of the session, once it has one. */
  native(ref: NativeRef): void
  /** Settings the CLI reports, such as the model it resolved. */
  settings(settings: Settings): void
  /** The CLI ended. With an error when it failed. */
  exited(error?: string): void
}

/** One run of a CLI for a session. */
export interface Binding {
  /** Starts a turn with the prompt. Resolves once the CLI has taken it. */
  send(prompt: PromptPayload): Promise<void>
  /** Adds the prompt to the running turn. Only for providers with the steer feature. */
  steer(prompt: PromptPayload): Promise<void>
  /** Interrupts the running turn. The turn's end arrives through the sink. */
  interrupt(): Promise<void>
  /** Answers a request the CLI asked through the sink. */
  answer(request: string, answer: Answer): Promise<void>
  /** Applies settings that changed. Without the live feature for one, it applies at the next start. */
  configure(settings: Settings): Promise<void>
  /** Ends the CLI. Resolves once it has ended. */
  close(): Promise<void>
}

/** A session a provider recorded. */
export interface Recorded {
  native: NativeRef
  cwd: string
  title: string
  updatedAt: Date
}

export interface Provider {
  readonly id: string
  /** What the CLI offers now. Cheap to call: a provider caches what is slow to find out. */
  info(): Promise<ProviderInfo>
  start(opts: StartOptions, sink: Sink): Promise<Binding>
  /** The sessions the CLI recorded, the most recently changed first. Only with the attach feature. */
  discover?(query: { under?: string; limit?: number }): Promise<Recorded[]>
  /**
   * Reads a recorded session into the sink, with `transcript` as the items' source, and resolves once its
   * history is read. With follow, it goes on reporting what the record gains until the signal aborts.
   */
  open?(native: NativeRef, sink: Sink, opts: { follow: boolean; signal: AbortSignal }): Promise<Recorded>
}
