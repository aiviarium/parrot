// A small builder for Sparrow interface documents with every ID written down. IDs are part of the wire
// format, so nothing here numbers anything by position except struct field and union variant tags, which
// follow their order: add a field or a variant at the end and the tags of the others stay.
import { schema } from "@aiviarium/sparrow"

type Ref = schema.TypeRef

/** The built-in types by the names the definitions use. */
export const T = {
  unit: schema.T.unit,
  bool: schema.T.bool,
  int: schema.T.int,
  uint: schema.T.uint,
  float: schema.T.float64,
  string: schema.T.string,
  bytes: schema.T.bytes,
  time: schema.T.timestamp,
} as const

export const list = (of: Ref): Ref => schema.list(of)
/** Values by string key. */
export const map = (of: Ref): Ref => schema.mapOf(schema.T.string, of)
export const stream = (of: Ref): Ref => schema.stream(of)

/** A struct field or a union variant. Optional fields may be absent; a variant is never optional. */
export interface Member {
  name: string
  type: Ref
  doc: string
  optional: boolean
}

/** A required field. */
export const F = (name: string, type: Ref, doc: string): Member => ({ name, type, doc, optional: false })
/** An optional field. */
export const O = (name: string, type: Ref, doc: string): Member => ({ name, type, doc, optional: true })
/** A union variant. */
export const V = (name: string, type: Ref, doc: string): Member => ({ name, type, doc, optional: false })
/** An enum value with its sigil ID. */
export const E = (id: number, name: string, doc: string) => ({ id, name, doc })

const ann = (doc: string): schema.Annotations => ({ doc })

const members = (ms: Member[]): schema.Field[] =>
  ms.map((m, tag) => ({
    tag,
    name: m.name,
    type: m.type,
    flags: m.optional ? schema.FieldFlags.optional : 0,
    annotations: ann(m.doc),
  }))

export interface MethodOptions {
  idempotent?: boolean
  /** Who may call it, as the hub's policy reads `sparrow.level`. */
  level?: "use" | "manage"
}

export class Service {
  constructor(private readonly s: schema.Service) {}

  method(id: number, name: string, input: Ref, output: Ref, doc: string, o: MethodOptions = {}): this {
    this.s.methods.push({
      id,
      name,
      input,
      output,
      errors: [],
      flags: o.idempotent ? schema.MethodFlags.idempotent : 0,
      annotations: { doc, "sparrow.level": o.level ?? "use" },
    })
    return this
  }
}

export class Builder {
  private readonly types: schema.TypeDef[] = []
  private readonly services: schema.Service[] = []
  private readonly sigils: schema.Sigil[] = []

  constructor(
    readonly name: string,
    readonly version: string,
  ) {}

  struct(id: number, name: string, doc: string, ...fields: Member[]): number {
    this.types.push({ kind: "struct", id, name, fields: members(fields), flags: 0, annotations: ann(doc) })
    return id
  }

  union(id: number, name: string, doc: string, ...variants: Member[]): number {
    this.types.push({ kind: "union", id, name, variants: members(variants), annotations: ann(doc) })
    return id
  }

  enum(id: number, name: string, doc: string, ...values: ReturnType<typeof E>[]): number {
    for (const v of values)
      this.sigils.push({
        id: v.id,
        name: `${name}.${v.name}`,
        kind: schema.SigilKind.enumValue,
        annotations: ann(v.doc),
      })
    this.types.push({ kind: "enum", id, name, values: values.map((v) => v.id), annotations: ann(doc) })
    return id
  }

  service(id: number, name: string, doc: string): Service {
    const s: schema.Service = { id, name, methods: [], annotations: ann(doc) }
    this.services.push(s)
    return new Service(s)
  }

  /** The interface document in canonical form, with flags 0x8 and 0x10 set from the types. */
  build(): schema.Interface {
    const index = schema.typeIndex(this.types)
    for (const s of this.services)
      for (const m of s.methods) {
        if (schema.needsEnd(m.input, index)) m.flags |= schema.MethodFlags.inputEnds
        if (schema.needsEnd(m.output, index)) m.flags |= schema.MethodFlags.outputEnds
      }
    const i = schema.canonicalInterface({
      name: this.name,
      version: this.version,
      types: this.types,
      services: this.services,
      sigils: this.sigils,
    })
    schema.validateInterface(i)
    return i
  }
}
