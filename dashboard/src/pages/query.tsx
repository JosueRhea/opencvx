import { Play, Table2 } from "lucide-react"
import { useRef, useState } from "react"
import { Loading, said } from "@/components/common"
import { Stack } from "@/components/marks"
import { Result } from "@/components/result"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { runSource, useComponent, useDeployment, type Ran } from "@/lib/deployment"
import { lasted } from "@/lib/format"
import { useTables } from "@/lib/metrics"
import { useTyped } from "@/lib/remember"
import { sourceOf } from "@/lib/source"

/// Asks the database in the language of the functions. The server refuses every write.
export function Query() {
  const component = useComponent()
  const tables = useTables(component.id, component.ready)
  // The text to begin with names a table. If it came later, it would change under the hands of who writes already.
  return tables ? <Desk key={component.path} componentId={component.id} tables={tables} /> : <Loading />
}

function Desk({ componentId, tables }: { componentId: string | null; tables: string[] }) {
  const d = useDeployment()
  const [past, remember] = useTyped(`${d.name} query`)
  const [code, setCode] = useState(() => past[0] ?? `db.query(${JSON.stringify(tables[0] ?? "messages")}).order("desc").take(20)`)
  const [out, setOut] = useState<{ ran: Ran; took: number; n: number } | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const stop = useRef<AbortController | null>(null)
  const area = useRef<HTMLTextAreaElement | null>(null)
  const start = async (text: string) => {
    if (busy || text.trim() === "") return
    setCode(text)
    remember(text)
    setError("")
    setBusy(true)
    const signal = (stop.current = new AbortController()).signal, from = performance.now()
    try {
      const ran = await runSource(d, componentId, sourceOf(text), signal)
      setOut((was) => ({ ran, took: performance.now() - from, n: (was?.n ?? 0) + 1 }))
    } catch (e) {
      if (!signal.aborted) setError(said(e))
    }
    setBusy(false)
  }
  return (
    <div className="flex min-h-0 flex-1">
      <h1 className="sr-only">Query</h1>
      <div className="flex min-w-0 flex-1 flex-col">
        <form onSubmit={(e) => { e.preventDefault(); void start(code) }} className="flex shrink-0 flex-col gap-2 border-b p-3">
          <textarea
            ref={area} aria-label="Query" autoFocus spellCheck={false} autoCapitalize="off" autoCorrect="off" rows={Math.min(14, Math.max(3, code.split("\n").length + 1))} value={code} onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void start(code) } }}
            className="w-full resize-y rounded-lg border border-input bg-transparent px-3 py-2 font-mono text-base leading-5 outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 md:text-xs md:leading-5"
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {busy ? <Button type="button" size="sm" variant="outline" onClick={() => stop.current?.abort()}><Spinner />Stop waiting</Button> : <Button type="submit" size="sm"><Play />Run</Button>}
            <span className="text-xs text-muted-foreground max-sm:hidden">⌘ Enter. An expression, or some lines with a return. It can only read.</span>
            {out && <span className="ml-auto text-xs text-muted-foreground tabular-nums" role="status">{lasted(out.took)}</span>}
          </div>
        </form>
        {error && <p role="alert" className="shrink-0 border-b px-3 py-2 text-destructive">{error}</p>}
        <div className="flex min-h-40 flex-1 flex-col overflow-hidden" aria-live="polite">
          {!!out?.ran.logLines.length && <pre aria-label="It logged" className="max-h-32 shrink-0 overflow-auto border-b p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted-foreground">{out.ran.logLines.join("\n")}</pre>}
          {!out ? <p className="p-6 text-center text-muted-foreground">What it finds appears here.</p> : out.ran.status === "error" ? <div className="overflow-auto p-3"><Stack>{out.ran.errorMessage}</Stack></div> : <Result key={out.n} value={out.ran.value} componentId={componentId} />}
        </div>
      </div>
      <aside aria-label="To begin with" className="flex w-60 shrink-0 flex-col gap-4 overflow-auto border-l p-3 text-xs max-lg:hidden">
        <section className="flex flex-col gap-1">
          <h2 className="font-medium">Tables</h2>
          {tables.length === 0 && <p className="text-muted-foreground">None yet</p>}
          {tables.map((t) => <button key={t} type="button" title={`Ask for ${t}`} onClick={() => { setCode(`db.query(${JSON.stringify(t)}).order("desc").take(20)`); area.current?.focus() }} className="flex items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none hover:bg-muted focus-visible:bg-muted"><Table2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{t}</span></button>)}
        </section>
        {past.length > 0 && (
          <section className="flex flex-col gap-1">
            <h2 className="font-medium">Earlier</h2>
            {past.map((t) => <button key={t} type="button" title={t} onClick={() => { setCode(t); area.current?.focus() }} className="shrink-0 rounded px-1 py-0.5 text-left font-mono text-[11px] text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:bg-muted"><span className="line-clamp-2 break-all">{t}</span></button>)}
          </section>
        )}
      </aside>
    </div>
  )
}
