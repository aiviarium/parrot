import { describe, expect, test } from "bun:test"
import { rookeryConfig } from "../src/rookery-config"

const of = (config: unknown) =>
  rookeryConfig({ ROOKERY_CONFIG: typeof config === "string" ? config : JSON.stringify(config) })

describe("the feature config of a Rookery host", () => {
  test("is empty without ROOKERY_CONFIG", () => {
    expect(rookeryConfig({})).toEqual({ fake: false })
    expect(of("")).toEqual({ fake: false })
  })

  test("takes fake, and ignores the plugin's other fields", () => {
    expect(of({ claude: true, terminals: ["claude-tui=claude"], fake: true })).toEqual({ fake: true })
    expect(of({})).toEqual({ fake: false })
  })

  test("refuses what it can't read, and says which part", () => {
    expect(() => of("{")).toThrow("not JSON")
    expect(() => of([])).toThrow("not an object")
    expect(() => of({ fake: "yes" })).toThrow("fake is not true or false")
  })
})
