// What a translator reports to: the parrot.agents model of items, requests and turns. The Parrot service
// gives each run of a CLI a Sink and keeps everything else (ids of its own, turns, the queue, the log), so
// a translator only says what the CLI did. Item and request ids are the CLI's, unique in the session and
// the same each time a CLI or its transcript reports the same thing.
import type { ItemBody, NativeRef, RequestBody, Source, Usage } from "@aiviarium/parrot-api"

export interface ItemOptions {
  parent?: string
  /** Its text is still arriving. False when absent. */
  streaming?: boolean
  /** Where its content came from. The sink's own default when absent. */
  source?: Source
}

export interface TurnEnd {
  status: "completed" | "interrupted" | "failed"
  stop?: string
  error?: string
  usage?: Usage
}

export interface Settings {
  model?: string
  effort?: string
  mode?: string
}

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
