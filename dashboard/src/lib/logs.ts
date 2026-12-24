// What functions did and do.
import { useEffect, useRef, useState } from "react"
import useSWR from "swr"
import { said } from "@/components/common"
import { useDeployment, type Open } from "@/lib/deployment"
import { bytes, lasted, num, plainPath, plural } from "@/lib/format"
import type { Udf } from "@/lib/metrics"

export type Line = { level: string; text: string; at: number }
type Spent = { databaseReadBytes: number; databaseReadDocuments: number; databaseWriteBytes: number; databaseWriteDocuments: number }
type Met = { tableName: string | null; documentId: string | null; writeSource: string | null; retryCount: number }
type Entry = {
  kind: "Completion" | "Progress"; udfType: string; componentPath: string | null; identifier: string; requestId: string; executionId: string; parentExecutionId?: string | null; timestamp: number; cachedResult?: boolean; executionTime?: number
  error?: string | null; caller?: string; usageStats?: Spent; occInfo?: Met | null; willRetry?: boolean; logLines: ({ messages: string[]; level: string; timestamp: number } | string)[]
}
/// One run of a function with all that it said. `took` is in milliseconds, and `null` while it runs. `at` is its end, or when it said something last.
export type Run = {
  id: string; at: number; fn: string; path: string; component: string; kind: Udf; request: string; execution: string; parent?: string; caller?: string; cached: boolean; took: number | null; error?: string; lines: Line[]
  spent?: Spent; met?: Met; again: boolean; live: boolean
}

export type Only = "all" | "failed" | "warn" | "said"
/// What somebody looks for. `since` is in minutes, and 0 is as far back as there is something.
export type Look = { q: string; only: Only; kind: "" | Udf; since: number; fn?: { id: string; component: string } }
export const EVERYTHING: Look = { q: "", only: "all", kind: "", since: 0 }

/// So many runs stay on the page before it begins again with the newest, and so many lines of each.
const KEPT = 5000
const LINES = 500
const PAGE = 100
const KIND: Record<string, Udf> = { Query: "query", Mutation: "mutation", Action: "action", HttpAction: "http" }
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms))

/// Text that was logged comes in quotes. Without them it reads as it was written.
const bare = (s: string) => /^'([^'\\]*)'$/.exec(s)?.[1] ?? s

/// What came from memory has no name of its own.
let unnamed = 0

/// Adds what came to the runs, the oldest first. An action tells its lines while it runs, and its end later.
function add(old: Run[], entries: Entry[], live: boolean): Run[] {
  const by = new Map(old.map((r) => [r.id, r]))
  for (const e of entries) {
    const was = by.get(e.executionId), going = was?.took === null ? was : undefined
    const id = e.executionId === "" || (was && !going) ? `run ${++unnamed}` : e.executionId
    const at = e.timestamp * 1000, done = e.kind === "Completion", name = plainPath(e.identifier)
    const fresh = e.logLines.map((l): Line => (typeof l === "string" ? { level: "log", text: l, at } : { level: l.level.toLowerCase(), text: l.messages.map(bare).join(" "), at: l.timestamp }))
    by.set(id, {
      id, at, fn: e.componentPath ? `${e.componentPath}/${name}` : name, path: name, component: e.componentPath ?? "", kind: KIND[e.udfType] ?? "query", request: e.requestId, execution: e.executionId, parent: e.parentExecutionId ?? undefined, caller: e.caller,
      cached: !!e.cachedResult, took: done ? (e.executionTime ?? 0) * 1000 : null, error: e.error ?? undefined, lines: [...(going?.lines ?? []), ...fresh].slice(-LINES), spent: e.usageStats, met: e.occInfo ?? undefined, again: !!e.willRetry, live,
    })
  }
  return [...by.values()]
}

const loud = (r: Run) => r.lines.some((l) => l.level === "warn" || l.level === "error")
/// Whether a run that has just come is meant too. The server decides about all others.
export const fits = (l: Look, r: Run) =>
  !r.live ||
  ((l.only === "all" || !!r.error || (l.only === "warn" && loud(r)) || (l.only === "said" && r.lines.length > 0)) &&
    (l.kind === "" || r.kind === l.kind) &&
    (!l.fn || (r.path === l.fn.id && r.component === l.fn.component)) &&
    (l.q === "" || `${r.fn} ${r.request} ${r.error ?? ""} ${r.lines.map((x) => x.text).join(" ")}`.toLowerCase().includes(l.q.toLowerCase())))

type Found = { entries: Entry[]; before: number | null; cursor: number }
function find(d: Open, l: Look, limit: number, before: number | null, signal?: AbortSignal) {
  const q = new URLSearchParams({ limit: String(limit) })
  if (l.q) q.set("text", l.q)
  if (l.only === "failed" || l.only === "said") q.set(l.only, "true")
  if (l.only === "warn") q.set("level", "warn")
  if (l.kind) q.set("kind", l.kind)
  if (l.since) q.set("since", String(Date.now() - l.since * 60_000))
  if (l.fn) { q.set("fn", l.fn.id); q.set("component", l.fn.component) }
  if (before !== null) q.set("before", String(before))
  return d.ask<Found>(`/_opencvx/logs?${q}`, { signal })
}

/// At most `most` of the runs that match, the oldest first, however few of them are on the page.
export async function collect(d: Open, l: Look, most: number): Promise<Run[]> {
  let runs: Run[] = [], before: number | null = null
  do {
    const page: Found = await find(d, l, Math.min(500, most - runs.length), before)
    runs = [...add([], page.entries.reverse(), false), ...runs]
    before = page.before
  } while (before !== null && runs.length < most)
  return runs
}

/// The newest runs that match, the oldest first, and those that come. `older` gets more of what was before them.
export function useLogs(look: Look, paused: boolean) {
  const d = useDeployment()
  const key = JSON.stringify(look)
  const [got, setGot] = useState<{ key: string; runs: Run[]; before: number | null } | null>(null)
  const [trouble, setTrouble] = useState("")
  const [busy, setBusy] = useState(false)
  // How far this page has read, and for which question.
  const at = useRef<{ key: string; cursor: number } | null>(null)
  const count = got?.key === key ? got.runs.length : 0
  useEffect(() => {
    if (count > KEPT) at.current = null
  }, [count])
  useEffect(() => {
    const stop = new AbortController(), signal = stop.signal, asked = JSON.parse(key) as Look
    void (async () => {
      while (!signal.aborted) {
        try {
          if (at.current?.key !== key) {
            const page = await find(d, asked, PAGE, null, signal)
            at.current = { key, cursor: page.cursor }
            setGot({ key, runs: add([], page.entries.reverse(), false), before: page.before })
          }
          setTrouble("")
          if (paused) return
          const page = await d.ask<{ entries: Entry[]; newCursor: number }>(`/api/stream_function_logs?cursor=${at.current.cursor}`, { signal })
          if (at.current) at.current.cursor = page.newCursor
          if (page.entries.length > 0) setGot((g) => (g?.key === key ? { ...g, runs: add(g.runs, page.entries, true) } : g))
        } catch (e) {
          if (signal.aborted) return
          setTrouble(said(e))
          await sleep(2000)
        }
      }
    })()
    return () => stop.abort()
  }, [d, key, paused])
  const older = async () => {
    if (!got || got.before === null || busy) return
    setBusy(true)
    try {
      const page = await find(d, look, PAGE * 3, got.before)
      setGot((g) => (g?.key === got.key && g.before === got.before ? { ...g, runs: [...add([], page.entries.reverse(), false), ...g.runs], before: page.before } : g))
    } catch (e) {
      setTrouble(said(e))
    }
    setBusy(false)
  }
  return { runs: got?.runs, fresh: got?.key === key, more: got !== null && got.before !== null, older, busy, trouble }
}

/// A run and how deep it is in what called it.
export type Branch = { r: Run; depth: number }
/// All runs of a request: each below the one that called it, in the order in which they began.
export function useRequest(r: Run) {
  const d = useDeployment()
  const { data } = useSWR(r.request ? [d.name, "request", r.request, r.took === null] : null, async () => {
    const page = await d.ask<Found>(`/_opencvx/logs?limit=500&request=${encodeURIComponent(r.request)}`)
    return tree(add([], page.entries.reverse(), false))
  }, { revalidateOnFocus: false })
  return data
}
export const began = (r: Run) => (r.took === null ? (r.lines[0]?.at ?? r.at) : r.at - r.took)
function tree(runs: Run[]): Branch[] {
  const sorted = [...runs].sort((a, b) => began(a) - began(b)), known = new Set(sorted.map((r) => r.execution)), out: Branch[] = [], seen = new Set<Run>()
  const go = (r: Run, depth: number) => {
    if (seen.has(r)) return
    seen.add(r)
    out.push({ r, depth })
    // An attempt that had to run again has the same number as the one that worked.
    if (r.execution) for (const c of sorted) if (c.parent === r.execution) go(c, depth + 1)
  }
  for (const r of sorted) if (!r.parent || !known.has(r.parent)) go(r, 0)
  return out
}

// ---- As text ------------------------------------------------------------------------------------------

/// An error without the number of the request and the words that every one begins with.
export const plainError = (e: string) => e.replace(/^\[Request ID: \w+\] ?(Server Error\n)?/, "").replace(/^Uncaught (Error: )?/, "")
const cost = (r: Run) => (r.took === null ? "still running" : r.cached ? "cached" : lasted(r.took))
export const spentOf = (r: Run) => [
  ...(r.spent?.databaseReadDocuments ? [`read ${plural(r.spent.databaseReadDocuments, "document")} (${bytes(r.spent.databaseReadBytes)})`] : []),
  ...(r.spent?.databaseWriteDocuments ? [`wrote ${num(r.spent.databaseWriteDocuments)} (${bytes(r.spent.databaseWriteBytes)})`] : []),
]
export const metOf = (r: Run) => r.met && `Another write${r.met.writeSource ? ` by ${plainPath(r.met.writeSource)}` : ""}${r.met.tableName ? ` to ${r.met.tableName}` : ""} came first, so it ${r.again ? "ran again" : "failed"}.`

export type Form = "text" | "json" | "ai"
export const FORMS: [Form, string][] = [["text", "As text"], ["json", "As JSON"], ["ai", "For an AI"]]
export function written(form: Form, d: Open, all: Branch[]): string {
  if (form === "json")
    return JSON.stringify(all.map(({ r }) => ({
      time: new Date(r.at).toISOString(), function: r.path, component: r.component || undefined, kind: r.kind, error: r.error, durationMs: r.took, cached: r.cached || undefined, requestId: r.request, executionId: r.execution || undefined, parentExecutionId: r.parent, caller: r.caller, conflict: r.met,
      documentsRead: r.spent?.databaseReadDocuments, bytesRead: r.spent?.databaseReadBytes, documentsWritten: r.spent?.databaseWriteDocuments, lines: r.lines.map((l) => ({ level: l.level, text: l.text })),
    })), null, 2)
  const text = all.map(({ r, depth }) => {
    const pad = "  ".repeat(depth), indent = (s: string) => s.trim().split("\n").map((l) => `${pad}  ${l}`).join("\n")
    return [
      `${pad}${new Date(r.at).toISOString()} ${r.kind} ${r.fn} ${cost(r)}${r.error ? " FAILED" : ""}${form === "ai" || r.error ? ` request ${r.request}` : ""}`,
      ...(form === "ai" && r.spent ? spentOf(r).map((s) => `${pad}  ${s}`) : []),
      ...(r.met ? [indent(metOf(r)!)] : []),
      ...r.lines.map((l) => indent(`[${l.level}] ${l.text}`)),
      ...(r.error ? [indent(plainError(r.error))] : []),
    ].join("\n")
  }).join("\n")
  if (form === "text") return text
  // A row of quotes that is longer than any in the text, so that nothing in there ends it.
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  const failed = all.filter(({ r }) => r.error).length
  return `Logs of the Convex ${d.kind === "prod" ? "production " : ""}deployment \`${d.name}\`: ${plural(all.length, "run")} of functions, ${failed} failed. The oldest is first and times are UTC. What a function called is below it, further in. A path such as \`orders:pay\` is the function \`pay\` in \`convex/orders.ts\`.\n\n${fence}\n${text}\n${fence}\n`
}
