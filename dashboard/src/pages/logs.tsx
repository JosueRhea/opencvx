import { Pause, Play } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Nothing, said } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { clock } from "@/lib/format"
import { useDeployment } from "@/lib/deployment"

type Line = { messages: string[]; level: string; timestamp: number }
type Entry = { kind: "Completion" | "Progress"; udfType: string; componentPath: string | null; identifier: string; requestId: string; executionId: string; timestamp: number; cachedResult?: boolean; executionTime?: number; error?: string | null; caller?: string; logLines: (Line | string)[] }
type Shown = { id: string; at: number; what: Entry; line?: Line }

/// So many lines stay on the page.
const KEPT = 2000
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms))

export function Logs() {
  const d = useDeployment()
  const [rows, setRows] = useState<Shown[]>([])
  const [paused, setPaused] = useState(false)
  const [trouble, setTrouble] = useState("")
  const [q, setQ] = useState("")
  const [only, setOnly] = useState("all")
  const [open, setOpen] = useState<string | null>(null)
  const [from] = useState(() => Date.now() - 3_600_000)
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
          if (page.entries.length === 0) continue
          const fresh = page.entries.flatMap((e, i): Shown[] => {
            const id = `${page.newCursor} ${i}`
            const lines = e.logLines.map((l, j): Shown => ({ id: `${id} ${j}`, at: typeof l === "string" ? e.timestamp * 1000 : l.timestamp, what: e, line: typeof l === "string" ? { messages: [l], level: "LOG", timestamp: 0 } : l }))
            return e.kind === "Completion" ? [...lines, { id, at: e.timestamp * 1000, what: e }] : lines
          })
          setRows((old) => [...fresh.reverse(), ...old].slice(0, KEPT))
        } catch (e) {
          if (stop.signal.aborted) return
          setTrouble(said(e))
          await sleep(2000)
        }
      }
    })()
    return () => stop.abort()
  }, [d, paused])
  const shown = useMemo(() => {
    const text = q.toLowerCase()
    return rows.filter((r) => {
      if (only === "errors" && !(r.line ? r.line.level === "ERROR" : r.what.error)) return false
      if (only === "lines" && !r.line) return false
      return text === "" || `${r.what.identifier} ${r.what.requestId} ${r.line?.messages.join(" ") ?? r.what.error ?? ""}`.toLowerCase().includes(text)
    })
  }, [rows, q, only])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <h1 className="mr-2 text-sm font-medium">Logs</h1>
        <Input type="search" aria-label="Find in the logs" placeholder="Function, text or request" className="min-w-40 flex-1" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select value={only} onValueChange={setOnly}>
          <SelectTrigger aria-label="What to show" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Everything</SelectItem>
            <SelectItem value="lines">Only console</SelectItem>
            <SelectItem value="errors">Only errors</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={() => setPaused(!paused)}>{paused ? <Play /> : <Pause />}{paused ? "Go on" : "Pause"}</Button>
      </div>
      {trouble && <p role="alert" className="border-b px-3 py-2 text-sm text-destructive">{trouble}</p>}
      {shown.length === 0 ? (
        <div className="flex flex-1 p-4"><Nothing title={rows.length === 0 ? "Nothing in the last hour" : "Nothing matches"}>{rows.length === 0 && "What functions do appears here at once."}</Nothing></div>
      ) : (
        <ol className="min-h-0 flex-1 overflow-auto font-mono text-xs">
          {shown.map((r) => {
            const text = r.line ? r.line.messages.join(" ") : r.what.error
            const bad = r.line ? r.line.level === "ERROR" : !!r.what.error
            return (
              <li key={r.id} className="border-b border-border/50">
                <button type="button" aria-expanded={open === r.id} className="flex w-full items-baseline gap-x-3 px-3 max-sm:flex-wrap py-1 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <time className="shrink-0 text-muted-foreground tabular-nums">{clock(r.at)}</time>
                  <span className={`w-14 shrink-0 text-right tabular-nums ${bad ? "text-destructive" : "text-muted-foreground"}`}>{r.line ? r.line.level.toLowerCase() : r.what.error ? "failed" : r.what.cachedResult ? "cached" : `${Math.max(1, Math.round((r.what.executionTime ?? 0) * 1000))} ms`}</span>
                  <span className="w-48 shrink-0 truncate max-sm:w-auto max-sm:flex-1">{r.what.componentPath ? `${r.what.componentPath}/` : ""}{r.what.identifier}</span>
                  <span className={`min-w-0 flex-1 max-sm:basis-full ${open === r.id ? "break-words whitespace-pre-wrap" : "truncate"} ${bad ? "text-destructive" : ""}`}>{text}</span>
                </button>
                {open === r.id && (
                  <div className="flex flex-wrap gap-2 px-3 pb-2 font-sans">
                    <Badge variant="outline">{r.what.udfType}</Badge>
                    {r.what.caller && <Badge variant="outline">Called by {r.what.caller}</Badge>}
                    <Button variant="outline" size="xs" onClick={() => setQ(r.what.requestId)}>Only request {r.what.requestId}</Button>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
