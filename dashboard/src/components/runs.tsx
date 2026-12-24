// The runs of functions, as they happen.
import { Clock, Fingerprint, Play, Search, Shapes, SquareArrowOutUpRight, Timer, UserRound, type LucideIcon } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { Dot, KindMark, kindName, Stack } from "@/components/marks"
import { useBench } from "@/components/workbench"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useDeployment } from "@/lib/deployment"
import { clock, lasted, num } from "@/lib/format"
import { useLogs, type Run } from "@/lib/logs"
import { cn } from "@/lib/utils"

/// So many runs are drawn at first. The others are there on demand.
const SHOWN = 100

export function Choose<T extends string>({ value, set, of, label }: { value: T; set: (to: T) => void; of: [T, string][]; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 rounded-lg bg-muted p-0.5">
      {of.map(([v, name]) => <button key={v} type="button" aria-pressed={v === value} onClick={() => set(v)} className={cn("h-6 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring", v === value ? "bg-background font-medium shadow-xs dark:bg-foreground/15" : "text-muted-foreground hover:text-foreground")}>{name}</button>)}
    </div>
  )
}

type Only = "all" | "failed" | "said"
const matches = (r: Run, text: string, only: Only) =>
  (only === "failed" ? !!r.error : only === "said" ? r.lines.length > 0 : true) && (text === "" || `${r.fn} ${r.request} ${r.error ?? ""} ${r.lines.map((l) => l.text).join(" ")}`.toLowerCase().includes(text))
/// What a run says on its one line: why it failed, or what it said first.
const gist = (r: Run) => (r.error ? r.error.replace(/^\[Request ID: \w+\] ?(Server Error\n)?/, "").split("\n")[0].replace(/^Uncaught (Error: )?/, "") : (r.lines[0]?.text ?? ""))

/// All runs since `minutes` ago, or only those of the function `fn`.
export function Runs({ minutes, fn, words, tools }: { minutes: number; fn?: string; words: string; tools?: ReactNode }) {
  const [paused, setPaused] = useState(false)
  const { runs, trouble } = useLogs(minutes, paused)
  const { inspect, looking } = useBench()
  const [q, setQ] = useState("")
  const [only, setOnly] = useState<Only>("all")
  const [most, setMost] = useState(SHOWN)
  const found = useMemo(() => runs.filter((r) => (!fn || r.fn === fn) && matches(r, q.toLowerCase(), only)).reverse(), [runs, fn, q, only])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-2 py-1.5">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="Find in the logs" placeholder="Function, text or request" className="h-7 pl-8 text-xs md:text-xs" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Choose label="What to show" value={only} set={setOnly} of={[["all", "All"], ["failed", "Failed"], ["said", "With output"]]} />
        <Button variant="outline" size="sm" aria-pressed={!paused} title={paused ? "Show what comes" : "Hold the logs still"} onClick={() => setPaused(!paused)}>{paused ? <Play /> : <Dot state="good" />}Live</Button>
        {tools}
      </div>
      {trouble && <p role="alert" className="border-b px-3 py-2 text-destructive">{trouble}</p>}
      <div className="min-h-0 flex-1 overflow-auto">
        {found.length === 0 && <p className="p-6 text-center text-muted-foreground">{runs.length === 0 ? words : "Nothing matches."}</p>}
        <ol>
          {found.slice(0, most).map((r) => (
            <li key={r.id}>
              <button type="button" aria-pressed={looking === r.id} onClick={() => inspect({ id: r.id, title: r.fn, stays: true, body: <Detail r={r} only={(id) => { setQ(id); setOnly("all"); inspect(null) }} /> })} className={cn("flex w-full items-center gap-3 px-3 py-0.5 text-left text-xs leading-5 outline-none hover:bg-muted focus-visible:bg-muted", looking === r.id && "bg-accent")}>
                <time className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden">{clock(r.at)}</time>
                <span className="flex w-2 shrink-0">{r.error ? <Dot state="bad" /> : r.lines.some((l) => l.level === "warn" || l.level === "error") ? <Dot state="waiting" /> : null}</span>
                <KindMark kind={r.kind} />
                <span className="w-44 shrink-0 truncate font-medium max-sm:w-32">{r.fn}</span>
                <span className={cn("min-w-0 flex-1 truncate", r.error ? "text-destructive" : "text-muted-foreground")}>{gist(r)}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden">{r.took === null ? "running" : r.cached ? "cached" : lasted(r.took)}</span>
              </button>
            </li>
          ))}
        </ol>
        {found.length > most && <div className="flex justify-center p-3"><Button size="sm" variant="ghost" onClick={() => setMost(most + 5 * SHOWN)}>Show older ones ({num(found.length - most)})</Button></div>}
      </div>
    </div>
  )
}

function Detail({ r, only }: { r: Run; only: (request: string) => void }) {
  const d = useDeployment()
  const facts: [string, string, LucideIcon][] = [["When", clock(r.at), Clock], ["Kind", kindName(r.kind), Shapes], ["Took", r.took === null ? "It still runs" : r.cached ? "Nothing, it was cached" : lasted(r.took), Timer], ["Request", r.request, Fingerprint]]
  if (r.caller) facts.push(["Called by", r.caller, UserRound])
  return (
    <div className="flex flex-col gap-3 p-3">
      {r.error && <Stack>{r.error}</Stack>}
      {r.lines.length > 0 && (
        <ol className="flex flex-col gap-1 font-mono text-xs leading-5">
          {r.lines.map((l, i) => <li key={i} className="break-words whitespace-pre-wrap"><span className={cn("mr-1.5", l.level === "error" ? "text-destructive" : l.level === "warn" ? "text-(--waiting)" : "text-muted-foreground")}>{l.level}</span>{l.text}</li>)}
        </ol>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1">
        {facts.map(([k, v, I]) => (
          <div key={k} className="contents">
            <dt className="flex items-center gap-1.5 text-muted-foreground"><I className="size-3.5" aria-hidden />{k}</dt>
            <dd className="break-all">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild><Link to={`/d/${d.name}/functions/${encodeURIComponent(r.path)}${r.component ? `?component=${encodeURIComponent(r.component)}` : ""}`}><SquareArrowOutUpRight />Open the function</Link></Button>
        <Button size="sm" variant="outline" onClick={() => only(r.request)}>Only this request</Button>
      </div>
    </div>
  )
}
