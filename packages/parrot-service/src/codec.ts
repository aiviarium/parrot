// The interface's values as bytes, in the Sparrow encoding the wire uses. The store keeps them this way, so
// what it holds has the interface's types and grows with them.
import { agentsDocument } from "@aiviarium/parrot-api"
import { Codec, schema } from "@aiviarium/sparrow"

export const agentsDefinition: schema.Interface = schema.decodeInterface(agentsDocument())

/** A facet with the interface's definitions, under a name and ID. */
export function agentsFacet(name: string, id = schema.FIRST_FREE_FACET_ID): schema.Facet {
  return {
    id,
    name,
    version: agentsDefinition.version,
    types: agentsDefinition.types.map(schema.cloneTypeDef),
    services: agentsDefinition.services.map((s) => ({ ...s, methods: s.methods.map(schema.cloneMethod) })),
    sigils: agentsDefinition.sigils.map((s) => ({ ...s, annotations: { ...s.annotations } })),
    implements: schema.interfaceHash(agentsDefinition),
    retired: [],
    annotations: {},
  }
}

const codec = new Codec(agentsFacet("parrot"))

export function typeId(name: string): number {
  const t = agentsDefinition.types.find((x) => x.name === name)
  if (!t) throw new Error(`parrot.agents has no type ${name}`)
  return t.id
}

export const encodeAs = (type: string, value: unknown): Uint8Array => codec.encode(typeId(type), value)
export const decodeAs = <T>(type: string, bytes: Uint8Array): T => codec.decode(typeId(type), bytes) as T
