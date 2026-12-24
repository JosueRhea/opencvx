import { convexToJson, type Value } from "convex/values"

export const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
export const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 })

export const num = (n: number) => n.toLocaleString(undefined, { notation: Math.abs(n) >= 100_000 ? "compact" : "standard", maximumFractionDigits: 1 })
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`
/// Hours and minutes.
export const hm = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
/// A duration in milliseconds.
export const lasted = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : ms > 0 && ms < 1 ? "under 1 ms" : `${Math.round(ms)} ms`)

const STEPS: [number, Intl.RelativeTimeFormatUnit][] = [[60, "second"], [60, "minute"], [24, "hour"], [30, "day"], [12, "month"], [Infinity, "year"]]
export function ago(ms: number) {
  let n = (ms - Date.now()) / 1000
  if (Math.abs(n) < 5) return "now"
  for (const [most, unit] of STEPS) {
    if (Math.abs(n) < most) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(n), unit)
    n /= most
  }
  return ""
}

export function bytes(n: number) {
  const units = ["B", "kB", "MB", "GB", "TB"]
  let i = 0
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000
    i++
  }
  return `${n.toLocaleString(undefined, { maximumFractionDigits: i === 0 || n >= 100 ? 0 : 1 })} ${units[i]}`
}

/// Nanoseconds, as the database keeps some times, in milliseconds.
export const fromNs = (ns: unknown) => (typeof ns === "bigint" ? Number(ns / 1_000_000n) : Number(ns) / 1e6)

/// `messages.js:list` as people write it.
export const plainPath = (path: string) => path.replace(/\.js(?=:|$)/, "")

/// A value as it is written in JavaScript: what `parse` in `value.ts` reads back.
export function show(v: Value | undefined, indent = 0, within = ""): string {
  if (v === undefined) return "undefined"
  if (typeof v === "bigint") return `${v}n`
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v)
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (v instanceof ArrayBuffer) return `Bytes(${JSON.stringify((convexToJson(v) as { $bytes: string }).$bytes)})`
  const inner = within + " ".repeat(indent)
  const [open, close, parts] = Array.isArray(v)
    ? ["[", "]", v.map((x) => show(x, indent, inner))]
    : ["{", "}", Object.entries(v).map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${show(x as Value, indent, inner)}`)]
  if (parts.length === 0) return open + close
  if (indent > 0) return `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${within}${close}`
  return open === "{" ? `{ ${parts.join(", ")} }` : `[${parts.join(", ")}]`
}
