// Reads values as people write them in JavaScript, without running anything: `{ name: "Ada", age: 36n }`.
import { jsonToConvex, type Value } from "convex/values"

export class BadValue extends Error {}

const WORDS: Record<string, Value> = { true: true, false: false, null: null, NaN: NaN, Infinity: Infinity }

export function parse(text: string): Value {
  let at = 0
  const fail = (what: string): never => {
    const before = text.slice(0, at).split("\n")
    throw new BadValue(`${what} at line ${before.length}, column ${before[before.length - 1].length + 1}`)
  }
  const space = () => {
    at += /^(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*/.exec(text.slice(at))![0].length
  }
  const take = (c: string) => {
    space()
    if (text[at] !== c) return false
    at++
    return true
  }
  const string = (): string => {
    const quote = text[at]
    const from = ++at
    while (at < text.length && text[at] !== quote && text[at] !== "\n") at += text[at] === "\\" ? 2 : 1
    if (text[at] !== quote) fail("This text does not end")
    const raw = text.slice(from, at++)
    // JSON knows every escape that people use but \' and \`.
    const json = raw.replace(/\\[^]|["\t]/g, (m) => (m === "\\'" || m === "\\`" ? m[1] : m === '"' ? '\\"' : m === "\t" ? "\\t" : m))
    try {
      return JSON.parse(`"${json}"`) as string
    } catch {
      return fail("Something in this text is not allowed")
    }
  }
  const quoted = () => text[at] === '"' || text[at] === "'"
  const value = (depth: number): Value => {
    if (depth > 64) fail("This is nested too deeply")
    space()
    if (quoted()) return string()
    if (take("[")) {
      const out: Value[] = []
      while (!take("]")) {
        out.push(value(depth + 1))
        if (!take(",") && !(space(), text[at] === "]")) fail("Expected , or ]")
      }
      return out
    }
    if (take("{")) {
      const out = Object.create(null) as Record<string, Value>
      while (!take("}")) {
        space()
        let key: string
        if (quoted()) key = string()
        else {
          key = /^[\w$]+/.exec(text.slice(at))?.[0] ?? fail("Expected the name of a field")
          at += key.length
        }
        if (!take(":")) fail("Expected :")
        out[key] = value(depth + 1)
        if (!take(",") && !(space(), text[at] === "}")) fail("Expected , or }")
      }
      return out
    }
    const number = /^[-+]?(?:\d[\d_]*n|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|Infinity)(?![\w$])/.exec(text.slice(at))?.[0]
    if (number) {
      at += number.length
      return number.endsWith("n") ? BigInt(number.slice(0, -1).replaceAll("_", "").replace("+", "")) : Number(number)
    }
    const bytes = /^Bytes\("([\w+/=]*)"\)/.exec(text.slice(at))
    if (bytes) {
      at += bytes[0].length
      return jsonToConvex({ $bytes: bytes[1] })
    }
    const word = /^[A-Za-z]+/.exec(text.slice(at))?.[0]
    if (word && Object.hasOwn(WORDS, word)) {
      at += word.length
      return WORDS[word]
    }
    return fail(at >= text.length ? "Something is missing" : "This is not a value")
  }
  const out = value(0)
  space()
  if (at < text.length) fail("There is something after the value")
  return out
}

/// An object, for documents and arguments.
export function parseObject(text: string): Record<string, Value> {
  const v = parse(text.trim() === "" ? "{}" : text)
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof ArrayBuffer) throw new BadValue("This has to be an object, like { name: \"Ada\" }")
  return v as Record<string, Value>
}
