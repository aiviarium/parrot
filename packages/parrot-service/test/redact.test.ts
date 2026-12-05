// What a failed sign-in may say of the CLI's output: pasted codes and the secrets in addresses, forms and JSON
// are gone, and the rest of the line stays readable.
import { describe, expect, test } from "bun:test"
import { redact } from "../src/signin"

describe("redact", () => {
  test("a pasted code, and each piece of it, becomes [code]", () => {
    const pasted = "abc123secretcode#state9876543"
    expect(redact(`Login failed: invalid code ${pasted}`, [pasted])).toBe("Login failed: invalid code [code]")
    // The CLI echoes only the half it could not use.
    expect(redact("invalid code abc123secretcode", [pasted])).toBe("invalid code [code]")
    expect(redact("invalid state state9876543", [pasted])).toBe("invalid state [code]")
  })

  test("the code, token and key parameters of an address are redacted, whatever was pasted", () => {
    const said = redact(
      "no valid code in http://localhost:3000/callback?code=AbC123xyz&state=s3cr3tstate&access_token=tok1&refresh_token=tok2&id_token=tok3&scope=read",
    )
    expect(said).toBe(
      "no valid code in http://localhost:3000/callback?code=[redacted]&state=[redacted]&access_token=[redacted]&refresh_token=[redacted]&id_token=[redacted]&scope=read",
    )
  })

  test("form fields, JSON fields, bearer tokens and strings shaped like keys are redacted", () => {
    expect(redact("grant_type=authorization_code&client_secret=shh123&code_verifier=ver1fier")).toBe(
      "grant_type=authorization_code&client_secret=[redacted]&code_verifier=[redacted]",
    )
    expect(redact('{"access_token":"tok123","token_type":"bearer","expires_in":3600}')).toBe(
      '{"access_token":"[redacted]","token_type":"[redacted]","expires_in":3600}',
    )
    expect(redact("Authorization: Bearer abcdef0123456789.xyz")).toBe("Authorization: Bearer [redacted]")
    expect(redact("rejected sk-ant-api03-madeUpKey_123")).toBe("rejected [redacted]")
  })

  test("plain words are left alone", () => {
    const text = "the browser did not open: visit https://example.com/login and try again"
    expect(redact(text, ["pasted-code"])).toBe(text)
  })
})
