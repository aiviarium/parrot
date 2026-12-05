// How many turns run at once on one provider's account. A provider's account has rate limits that every session
// shares, so the service starts only so many turns together and queues the rest, in the order they asked, instead
// of letting parallel sessions storm the account.

/** A session that can wait for a turn. */
export interface Waiter {
  /** Starts the session's next queued prompt when it can, and says whether it now holds a turn. */
  startWaiting(): Promise<boolean>
}

/** The most turns at once on one account when nothing says otherwise. */
export const DEFAULT_MAX_TURNS = 4

export class Capacity {
  private readonly running = new Map<string, Set<Waiter>>()
  private readonly waiting = new Map<string, Waiter[]>()
  /** For each provider, whether its line is being drained, and whether a turn ended meanwhile. */
  private readonly draining = new Map<string, { again: boolean }>()

  /** `limits` gives the cap of a provider by id, and `fallback` the cap of every other. */
  constructor(
    private readonly fallback: number = DEFAULT_MAX_TURNS,
    private readonly limits: Record<string, number> = {},
  ) {}

  limit(provider: string): number {
    return this.limits[provider] ?? this.fallback
  }

  /**
   * Takes a turn for a session when the account has one free and nobody waited longer. Otherwise the session
   * goes to the end of the line, once, and is told when a turn is free.
   */
  take(provider: string, who: Waiter): boolean {
    const running = this.set(provider)
    if (running.has(who)) return true
    const line = this.line(provider)
    if (running.size < this.limit(provider) && (line.length === 0 || line[0] === who)) {
      if (line[0] === who) line.shift()
      running.add(who)
      return true
    }
    if (!line.includes(who)) line.push(who)
    return false
  }

  /** Gives a turn back, and offers it to the session that waited longest. */
  release(provider: string, who: Waiter) {
    if (this.set(provider).delete(who)) void this.drain(provider)
  }

  /** A session that stopped, or has nothing to send any more, leaves the line. */
  forget(provider: string, who: Waiter) {
    const line = this.line(provider)
    const i = line.indexOf(who)
    if (i >= 0) line.splice(i, 1)
    this.release(provider, who)
  }

  /** How many turns run and how many wait on an account. */
  state(provider: string): { running: number; waiting: number } {
    return { running: this.set(provider).size, waiting: this.line(provider).length }
  }

  private async drain(provider: string) {
    const running = this.draining.get(provider)
    if (running) {
      running.again = true
      return
    }
    const state = { again: false }
    this.draining.set(provider, state)
    try {
      do {
        state.again = false
        const line = this.line(provider)
        while (line.length && this.set(provider).size < this.limit(provider)) {
          const first = line[0]!
          const took = await first.startWaiting().catch(() => false)
          // A session that paused, stopped or had nothing to send doesn't hold the line up.
          if (!took && line[0] === first) line.shift()
        }
      } while (state.again)
    } finally {
      this.draining.delete(provider)
    }
  }

  private set(provider: string): Set<Waiter> {
    let s = this.running.get(provider)
    if (!s) {
      s = new Set()
      this.running.set(provider, s)
    }
    return s
  }

  private line(provider: string): Waiter[] {
    let l = this.waiting.get(provider)
    if (!l) {
      l = []
      this.waiting.set(provider, l)
    }
    return l
  }
}
