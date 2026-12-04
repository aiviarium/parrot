// A sink that records what a translator reports, and keeps the items as a client would see them.
import type { ItemBody, NativeRef, RequestBody, Usage } from "@aiviarium/parrot-api"
import type { Settings, Sink, TurnEnd } from "../src/sink"

export interface Recorded extends Sink {
  events: [string, ...unknown[]][]
  items: Map<string, { body: ItemBody; streaming: boolean; parent?: string }>
  requests: Map<string, { body: RequestBody; item?: string; open: boolean }>
  ends: TurnEnd[]
  starts: (string | undefined)[]
  nativeRef?: NativeRef
  /** Every setting reported, the latest of each. */
  seen: Settings
  lastUsage?: Usage
}

export function recordingSink(): Recorded {
  const items: Recorded["items"] = new Map()
  const requests: Recorded["requests"] = new Map()
  const events: Recorded["events"] = []
  const ends: TurnEnd[] = []
  const starts: (string | undefined)[] = []
  const r = {
    seen: {},
    events,
    items,
    requests,
    ends,
    starts,
    item(id, body, o = {}) {
      events.push(["item", id, body, o])
      items.set(id, { body, streaming: !!o.streaming, ...(o.parent ? { parent: o.parent } : {}) })
    },
    patch(id, fields, o = {}) {
      events.push(["patch", id, fields, o])
      const it = items.get(id)
      if (!it) throw new Error(`patch of ${id}, which was never reported`)
      it.body = { variant: it.body.variant, value: { ...(it.body.value as object), ...fields } } as ItemBody
      if (o.streaming !== undefined) it.streaming = o.streaming
    },
    delta(id, field, text) {
      events.push(["delta", id, field, text])
      const it = items.get(id)!
      const v = it.body.value as Record<string, string>
      it.body = { variant: it.body.variant, value: { ...v, [field]: (v[field] ?? "") + text } } as ItemBody
    },
    removed(id) {
      events.push(["removed", id])
      items.delete(id)
    },
    request(id, body, o = {}) {
      events.push(["request", id, body, o])
      requests.set(id, { body, ...(o.item ? { item: o.item } : {}), open: true })
    },
    withdrawn(id) {
      events.push(["withdrawn", id])
      const q = requests.get(id)
      if (q) q.open = false
    },
    turnStarted(key) {
      events.push(["turnStarted", key])
      starts.push(key)
    },
    turnEnded(end) {
      events.push(["turnEnded", end])
      ends.push(end)
    },
    usage(u) {
      events.push(["usage", u])
      r.lastUsage = u
    },
    native(ref) {
      events.push(["native", ref])
      r.nativeRef = ref
    },
    settings(s) {
      events.push(["settings", s])
      Object.assign(r.seen, s)
    },
    exited(error) {
      events.push(["exited", error])
    },
  } as Recorded
  return r
}
