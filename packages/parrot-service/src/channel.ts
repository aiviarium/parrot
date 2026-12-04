// A bounded queue between a producer that must never wait, such as a session that emits an event, and one
// consumer that reads at its own pace. When the consumer falls more than `limit` values behind, the channel
// ends with an error instead of holding on to more.
import { ParrotError } from "./errors"

export class Channel<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private waiting: ((r: IteratorResult<T>) => void) | undefined
  private failed: ((e: Error) => void) | undefined
  private error: Error | undefined
  private ended = false

  constructor(
    private readonly limit: number,
    private readonly onEnd: () => void = () => {},
  ) {}

  /** Adds a value. False once the channel has ended. */
  push(value: T): boolean {
    if (this.ended) return false
    if (this.waiting) {
      const w = this.waiting
      this.waiting = this.failed = undefined
      w({ value, done: false })
      return true
    }
    if (this.values.length >= this.limit) {
      this.end(
        new ParrotError(
          "resource_exhausted",
          "the watcher fell too far behind; watch again from the last seq",
        ),
      )
      return false
    }
    this.values.push(value)
    return true
  }

  /** Ends the channel: the consumer reads what is queued, then the error if there is one. */
  end(error?: Error) {
    if (this.ended) return
    this.ended = true
    this.error = error
    if (error) this.values.length = 0
    this.onEnd()
    if (this.waiting) {
      const w = this.waiting
      const f = this.failed!
      this.waiting = this.failed = undefined
      if (error) f(error)
      else w({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.values.length) return Promise.resolve({ value: this.values.shift()!, done: false })
        if (this.ended)
          return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve, reject) => {
          this.waiting = resolve
          this.failed = reject
        })
      },
      return: () => {
        this.end()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}
