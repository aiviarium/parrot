// Ids that sort by the time they were made, so a listing by id is a listing by age: 10 characters of
// milliseconds and 10 random ones, in Crockford's base 32, after a prefix that says what the id is for.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"

function encode(n: number, length: number): string {
  let out = ""
  for (let i = 0; i < length; i++) {
    out = ALPHABET[n % 32] + out
    n = Math.floor(n / 32)
  }
  return out
}

export function newId(prefix: string, now = Date.now()): string {
  const random = crypto.getRandomValues(new Uint8Array(10))
  let tail = ""
  for (const b of random) tail += ALPHABET[b % 32]
  return `${prefix}_${encode(now, 10)}${tail}`
}
