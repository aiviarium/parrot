// The line for turns on an account: first come first served, and a provider's line never waits on another's.
import { describe, expect, test } from "bun:test"
import { Capacity, type Waiter } from "../src/capacity"
import { within } from "./helpers"

/** A session that holds its turn once it is started, and starts only when told to. */
function waiter(capacity: Capacity, provider: string, gate?: Promise<void>) {
  const w: Waiter & { started: number } = {
    started: 0,
    async startWaiting() {
      await gate
      w.started++
      return capacity.take(provider, w)
    },
  }
  return w
}

describe("the line for turns", () => {
  test("goes in the order the sessions asked, and a release starts the first", async () => {
    const c = new Capacity(1)
    const [a, b, d] = [waiter(c, "p"), waiter(c, "p"), waiter(c, "p")]
    expect(c.take("p", a)).toBe(true)
    expect(c.take("p", b)).toBe(false)
    expect(c.take("p", d)).toBe(false)
    c.release("p", a)
    await within(
      (async () => {
        while (!b.started) await new Promise((r) => setImmediate(r))
      })(),
      "b to start",
    )
    expect(c.state("p")).toEqual({ running: 1, waiting: 1 })
    expect(d.started).toBe(0)
  })

  test("a release on one provider drains its line while another provider's drain is still starting a session", async () => {
    const c = new Capacity(1)
    let open!: () => void
    const slow = new Promise<void>((r) => {
      open = r
    })
    const [a1, a2] = [waiter(c, "A", slow), waiter(c, "A", slow)]
    const [b1, b2] = [waiter(c, "B"), waiter(c, "B")]
    expect(c.take("A", a1)).toBe(true)
    expect(c.take("A", a2)).toBe(false)
    expect(c.take("B", b1)).toBe(true)
    expect(c.take("B", b2)).toBe(false)
    // A's drain is now waiting inside a2's start, as a session that is starting its CLI would.
    c.release("A", a1)
    // A turn on B ends meanwhile: B's line must go on without waiting for A's.
    c.release("B", b1)
    await within(
      (async () => {
        while (!b2.started) await new Promise((r) => setImmediate(r))
      })(),
      "b2 to start while A's drain is pending",
    )
    expect(a2.started).toBe(0)
    open()
    await within(
      (async () => {
        while (!a2.started) await new Promise((r) => setImmediate(r))
      })(),
      "a2 to start",
    )
  })

  test("a session that has nothing to send leaves the line and holds up no one", async () => {
    const c = new Capacity(1)
    const a = waiter(c, "p")
    const idle: Waiter = { startWaiting: async () => false }
    const b = waiter(c, "p")
    expect(c.take("p", a)).toBe(true)
    expect(c.take("p", idle)).toBe(false)
    expect(c.take("p", b)).toBe(false)
    c.release("p", a)
    await within(
      (async () => {
        while (!b.started) await new Promise((r) => setImmediate(r))
      })(),
      "b to start behind the idle one",
    )
  })
})
