// What a provider is to the runtime. A provider runs one kind of agent CLI: it says what the CLI offers,
// starts it for a session, and reads the sessions the CLI recorded. The runtime owns everything else: ids,
// turns, the queue, requests, sequence numbers, the store and the watchers. A provider reports what its CLI
// does through a Sink and never sees a session's log.

import type { PromptPayload, Settings, Sink } from "@aiviarium/parrot-agents/sink"
import type { Answer, NativeRef, Provider as ProviderInfo } from "@aiviarium/parrot-api"
import type { SignInFlow } from "./signin"

export type {
  ItemOptions,
  PromptFile,
  PromptPayload,
  Settings,
  Sink,
  TurnEnd,
} from "@aiviarium/parrot-agents/sink"
export type { SignInFlow, SignInStepInfo } from "./signin"
export type { ProviderInfo }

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
  /**
   * Throws, with what to do about it, when the CLI cannot take a prompt, such as an attachment of a kind it does
   * not read. Called before anything changes, so a refused prompt leaves no trace.
   */
  checkPrompt?(prompt: PromptPayload): void
  /**
   * Signs the CLI in, as the account the service runs as: runs its own login, tells the person what to do through
   * the flow, and resolves once the CLI is signed in. A failed sign-in rejects with what the CLI said, and the
   * signal aborts a sign-in a client cancelled. Only for CLIs whose login the service can drive.
   */
  signIn?(flow: SignInFlow, signal: AbortSignal, method?: string): Promise<void>
  /** Signs the CLI out. Only with signIn. */
  signOut?(): Promise<void>
  /**
   * A digest of the account identity the CLI's own status command reports, such as its email and organisation,
   * or undefined when it reports none. Never a credential: only what the official status prints.
   */
  identity?(): Promise<string | undefined>
  /** Forgets what info() knew, so the next call finds out again, such as after a sign-in. */
  refresh?(): void
  /** The sessions the CLI recorded, the most recently changed first. Only with the attach feature. */
  discover?(query: { under?: string; limit?: number }): Promise<Recorded[]>
  /**
   * Reads a recorded session into the sink, with `transcript` as the items' source, and resolves once its
   * history is read. With follow, it goes on reporting what the record gains until the signal aborts.
   */
  open?(native: NativeRef, sink: Sink, opts: { follow: boolean; signal: AbortSignal }): Promise<Recorded>
}
