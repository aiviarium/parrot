// Reads a growing file of lines, such as a CLI's transcript, from where it left off. Following it combines
// a file watch, which is quick, with a slow poll, because watches drop events: Bun's, for one, misses a
// change that comes right after the file was read.
import type { EventEmitter } from "node:events"
import { watch } from "node:fs"
import { open } from "node:fs/promises"

/** How often a followed file is checked when its watch says nothing. */
export const POLL_MS = 250

export class LineTail {
  private offset = 0
  private partial = ""
  private decoder = new TextDecoder()
  private reading: Promise<void> | undefined
  private again = false

  constructor(
    readonly path: string,
    private readonly onLine: (line: string) => void,
  ) {}

  /** Reads the complete lines added since the last read. A read asked for while one runs follows it. */
  read(): Promise<void> {
    if (this.reading) {
      this.again = true
      return this.reading
    }
    this.reading = (async () => {
      try {
        do {
          this.again = false
          await this.readOnce()
        } while (this.again)
      } finally {
        this.reading = undefined
      }
    })()
    return this.reading
  }

  /** Reads what the file gains until the signal aborts, or the file goes away. */
  follow(signal: AbortSignal, pollMs = POLL_MS) {
    if (signal.aborted) return
    const stop = () => {
      clearInterval(timer)
      w?.close()
    }
    const more = () => void this.read().catch(stop)
    let w: ReturnType<typeof watch> | undefined
    try {
      w = watch(this.path, more)
      ;(w as unknown as EventEmitter).on("error", () => w?.close())
    } catch {
      // The poll alone still follows it.
    }
    const timer = setInterval(more, pollMs)
    signal.addEventListener("abort", stop, { once: true })
    // Lines written between the last read and the watch would otherwise wait for the next change.
    more()
  }

  private async readOnce() {
    const f = await open(this.path, "r")
    try {
      const size = (await f.stat()).size
      // A file that shrank was written anew.
      if (size < this.offset) {
        this.offset = 0
        this.partial = ""
        this.decoder = new TextDecoder()
      }
      if (size === this.offset) return
      const buf = Buffer.alloc(size - this.offset)
      const { bytesRead } = await f.read(buf, 0, buf.length, this.offset)
      this.offset += bytesRead
      // A character cut by the end of the read is completed by the next one.
      const lines = (this.partial + this.decoder.decode(buf.subarray(0, bytesRead), { stream: true })).split(
        "\n",
      )
      this.partial = lines.pop() ?? ""
      for (const line of lines) if (line.trim()) this.onLine(line)
    } finally {
      await f.close()
    }
  }
}
