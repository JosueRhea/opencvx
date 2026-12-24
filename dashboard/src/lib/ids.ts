// IDs of documents: the number of their table, 16 bytes of their own and a checksum, in the letters of Crockford's base 32.
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz"

/// Whether a value looks like the ID of a document.
export const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-hjkmnp-tv-z]{31,37}$/.test(v) && /\d/.test(v)

/// The number of the table that an ID is of: seven bits in every byte, the lowest first, until a byte without the highest bit.
export function tableNumber(id: string): number {
  let bits = 0, held = 0, out = 0, shift = 0
  for (const c of id) {
    held = (held << 5) | LETTERS.indexOf(c)
    bits += 5
    if (bits < 8) continue
    bits -= 8
    const byte = (held >> bits) & 0xff
    held &= (1 << bits) - 1
    out += (byte & 0x7f) * 2 ** shift
    if (byte < 0x80 || shift > 28) return out
    shift += 7
  }
  return out
}
