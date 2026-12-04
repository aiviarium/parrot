import { describe, expect, test } from "bun:test"
import { rookeryConfig } from "../src/rookery-config"

const of = (config: unknown) =>
  rookeryConfig({ ROOKERY_CONFIG: typeof config === "string" ? config : JSON.stringify(config) })

describe("the feature config of a Rookery host", () => {
  test("is empty without ROOKERY_CONFIG", () => {
    expect(rookeryConfig({})).toEqual({ terminals: [], fake: false })
    expect(of("")).toEqual({ terminals: [], fake: false })
  })

  test("takes terminals and fake, and ignores the plugin's other fields", () => {
    expect(
      of({ ref: "main", terminals: ["claude-tui=claude", " ", " codex-tui=codex "], fake: true }),
    ).toEqual({
      terminals: ["claude-tui=claude", "codex-tui=codex"],
      fake: true,
    })
    expect(of({})).toEqual({ terminals: [], fake: false })
  })

  test("refuses what it can't read, and says which part", () => {
    expect(() => of("{")).toThrow("not JSON")
    expect(() => of([])).toThrow("not an object")
    expect(() => of({ terminals: "claude=claude" })).toThrow("terminals is not a list")
    expect(() => of({ terminals: [1] })).toThrow("terminals is not a list")
    expect(() => of({ fake: "yes" })).toThrow("fake is not true or false")
  })
})
