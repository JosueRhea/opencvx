// What functions do, as it happens.
import { useEffect, useRef, useState } from "react"
import { said } from "@/components/common"
import { useDeployment } from "@/lib/deployment"
import { plainPath } from "@/lib/format"
import type { Udf } from "@/lib/metrics"

export type Line = { level: string; text: string; at: number }
type Entry = { kind: "Completion" | "Progress"; udfType: string; componentPath: string | null; identifier: string; requestId: string; executionId: string; timestamp: number; cachedResult?: boolean; executionTime?: number; error?: string | null; caller?: string; logLines: ({ messages: string[]; level: string; timestamp: number } | string)[] }
/// One run of a function with all that it said. `took` is in milliseconds, and `null` while it runs.
export type Run = { id: string; at: number; fn: string; path: string; component: string; kind: Udf; request: string; caller?: string; cached: boolean; took: number | null; error?: string; lines: Line[] }

/// So many runs stay on the page, and so many lines of each.
const KEPT = 2000
const LINES = 500
const KIND: Record<string, Udf> = { Query: "query", Mutation: "mutation", Action: "action", HttpAction: "http" }
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms))

/// Text that was logged comes in quotes. Without them it reads as it was written.
const bare = (s: string) => /^'([^'\\]*)'$/.exec(s)?.[1] ?? s

/// What came from memory has no name of its own.
let unnamed = 0

/// Adds what came to the runs, the oldest first. An action tells its lines while it runs, and its end later.
function add(old: Run[], entries: Entry[]): Run[] {
  const by = new Map(old.map((r) => [r.id, r]))
  for (const e of entries) {
    const was = by.get(e.executionId), going = was?.took === null ? was : undefined
    const id = e.executionId === "" || (was && !going) ? `run ${++unnamed}` : e.executionId
    const at = e.timestamp * 1000, done = e.kind === "Completion", name = plainPath(e.identifier)
    const fresh = e.logLines.map((l): Line => (typeof l === "string" ? { level: "log", text: l, at } : { level: l.level.toLowerCase(), text: l.messages.map(bare).join(" "), at: l.timestamp }))
    by.set(id, {
      id, at, fn: e.componentPath ? `${e.componentPath}/${name}` : name, path: name, component: e.componentPath ?? "", kind: KIND[e.udfType] ?? "query", request: e.requestId, caller: e.caller,
      cached: !!e.cachedResult, took: done ? (e.executionTime ?? 0) * 1000 : null, error: e.error ?? undefined, lines: [...(going?.lines ?? []), ...fresh].slice(-LINES),
    })
  }
  return [...by.values()].slice(-KEPT)
}

/// The runs since `minutes` ago, the oldest first, and those that come.
export function useLogs(minutes: number, paused: boolean) {
  const d = useDeployment()
  const [runs, setRuns] = useState<Run[]>([])
  const [trouble, setTrouble] = useState("")
  const [from] = useState(() => Date.now() - minutes * 60_000)
  const cursor = useRef(from)
  useEffect(() => {
    if (paused) return
    const stop = new AbortController()
    void (async () => {
      while (!stop.signal.aborted) {
        try {
          const page = await d.ask<{ entries: Entry[]; newCursor: number }>(`/api/stream_function_logs?cursor=${cursor.current}`, { signal: stop.signal })
          cursor.current = page.newCursor
          setTrouble("")
          if (page.entries.length > 0) setRuns((old) => add(old, page.entries))
        } catch (e) {
          if (stop.signal.aborted) return
          setTrouble(said(e))
          await sleep(2000)
        }
      }
    })()
    return () => stop.abort()
  }, [d, paused])
  return { runs, trouble }
}
