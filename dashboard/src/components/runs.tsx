// The runs of functions, as they happen, and those from before.
import { ChevronDown, Clock, Copy, Eye, Fingerprint, GitMerge, Layers, Play, Search, Shapes, SquareArrowOutUpRight, Timer, UserRound, X, type LucideIcon } from "lucide-react"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { toast } from "sonner"
import { CopyButton, said } from "@/components/common"
import { Dot, hue, KindMark, kindName, Stack } from "@/components/marks"
import { useBench } from "@/components/workbench"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useDeployment } from "@/lib/deployment"
import { clock, lasted, num, plural, when } from "@/lib/format"
import { began, collect, fits, FORMS, metOf, plainError, spentOf, useLogs, useRequest, written, type Branch, type Form, type Look, type Run } from "@/lib/logs"
import { cn } from "@/lib/utils"

/// So many runs are drawn at first. The others are there on demand.
const SHOWN = 100
/// So many runs are copied at most.
const COPIED = 1000

export function Choose<T extends string>({ value, set, of, label }: { value: T; set: (to: T) => void; of: [T, string][]; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 rounded-lg bg-muted p-0.5">
      {of.map(([v, name]) => <button key={v} type="button" aria-pressed={v === value} onClick={() => set(v)} className={cn("h-6 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring", v === value ? "bg-background font-medium shadow-xs dark:bg-foreground/15" : "text-muted-foreground hover:text-foreground")}>{name}</button>)}
    </div>
  )
}

function Pick({ value, set, of, label }: { value: string; set: (to: string) => void; of: [string, string][]; label: string }) {
  return (
    <Select value={value} onValueChange={set}>
      <SelectTrigger size="sm" aria-label={label} className="text-xs"><SelectValue /></SelectTrigger>
      <SelectContent>{of.map(([v, name]) => <SelectItem key={v} value={v}>{name}</SelectItem>)}</SelectContent>
    </Select>
  )
}

/// Copies what `get` makes, in the form that somebody chooses.
function CopyAs({ get, label }: { get: (form: Form) => Promise<{ text: string; n: number }>; label: string }) {
  const copy = async (form: Form) => {
    let n = 0
    const text = get(form).then((x) => { n = x.n; return x.text })
    try {
      // The browser has to see at once that somebody wants to copy, though the text comes later.
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })])
      toast.success(`Copied ${plural(n, "run")}.`)
    } catch {
      toast.error(await text.then(() => "The browser did not allow copying.", said))
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" aria-label={label} title={label}><Copy />Copy<ChevronDown className="text-muted-foreground" /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">{FORMS.map(([form, name]) => <DropdownMenuItem key={form} onSelect={() => void copy(form)}>{name}</DropdownMenuItem>)}</DropdownMenuContent>
    </DropdownMenu>
  )
}

/// What a run says on its one line: why it failed, or what it said first.
const gist = (r: Run) => (r.error ? plainError(r.error).split("\n")[0] : (r.lines[0]?.text ?? (r.met ? metOf(r)! : "")))

/// The runs that `look` is about.
export function Runs({ look, set, tools }: { look: Look; set: (look: Look) => void; tools?: ReactNode }) {
  const d = useDeployment()
  const [paused, setPaused] = useState(false)
  // Every letter would be a question to the server. It waits for the end of the word.
  const [q, setQ] = useState(look.q)
  const [before, setBefore] = useState(look.q)
  if (before !== look.q) { setBefore(look.q); setQ(look.q) }
  useEffect(() => {
    if (q === look.q) return
    const soon = setTimeout(() => set({ ...look, q }), 250)
    return () => clearTimeout(soon)
  }, [q, look, set])
  const { runs, fresh, more, older, busy, trouble } = useLogs(look, paused)
  const { inspect, looking } = useBench()
  const [once, setOnce] = useState(false)
  const [most, setMost] = useState(SHOWN)
  const found = useMemo(() => {
    const all = (runs ?? []).filter((r) => fits(look, r)).reverse()
    if (!once) return all.map((r) => ({ r, n: 1 }))
    const by = new Map<string, { r: Run; n: number }>()
    for (const r of all) {
      const key = `${r.fn}\n${gist(r)}`, was = by.get(key)
      if (was) was.n++
      else by.set(key, { r, n: 1 })
    }
    return [...by.values()]
  }, [runs, look, once])
  const plain = look.q === "" && look.only === "all" && look.kind === "" && look.since === 0 && !look.fn
  const show = (r: Run) => inspect({ id: r.id, title: r.fn, stays: true, body: <Detail r={r} open={show} only={(q) => set({ ...look, q, only: "all", kind: "", since: 0, fn: undefined })} /> })
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-2 py-1.5">
        <div className="relative min-w-40 flex-1">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="Find in the logs" placeholder="Function, text or request" className="h-7 pl-8 text-xs md:text-xs" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {look.fn && <span className="inline-flex max-w-60 items-center gap-1 rounded-md bg-accent py-0.5 pr-0.5 pl-2 text-xs"><span className="truncate">{look.fn.component && `${look.fn.component}/`}{look.fn.id}</span><button type="button" aria-label="All functions" title="All functions" className="rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => set({ ...look, fn: undefined })}><X className="size-3" /></button></span>}
        <Choose label="What to show" value={look.only} set={(only) => set({ ...look, only })} of={[["all", "All"], ["failed", "Failed"], ["warn", "Warnings"], ["said", "With output"]]} />
        {!look.fn && <Pick label="Kind of function" value={look.kind || "all"} set={(k) => set({ ...look, kind: k === "all" ? "" : (k as Look["kind"]) })} of={[["all", "Every kind"], ["query", "Queries"], ["mutation", "Mutations"], ["action", "Actions"], ["http", "HTTP actions"]]} />}
        <Pick label="Since when" value={String(look.since)} set={(n) => set({ ...look, since: Number(n) })} of={[["0", "Any time"], ["10", "Last 10 minutes"], ["60", "Last hour"], ["1440", "Last day"]]} />
        <Button variant={once ? "secondary" : "outline"} size="sm" aria-pressed={once} title="Show what repeats in one line, with how often it is there" onClick={() => setOnce(!once)}><Layers />Group</Button>
        <CopyAs label={`Copy all that match, at most ${num(COPIED)} runs`} get={async (form) => { const all = await collect(d, look, COPIED); return { text: written(form, d, all.map((r) => ({ r, depth: 0 }))), n: all.length } }} />
        <Button variant="outline" size="sm" aria-pressed={!paused} title={paused ? "Show what comes" : "Hold the logs still"} onClick={() => setPaused(!paused)}>{paused ? <Play /> : <Dot state="good" />}Live</Button>
        {tools}
      </div>
      {trouble && <p role="alert" className="border-b px-3 py-2 text-destructive">{trouble}</p>}
      <div className={cn("min-h-0 flex-1 overflow-auto", !fresh && runs && "opacity-60")} aria-busy={!fresh}>
        {fresh && found.length === 0 && <p className="p-6 text-center text-muted-foreground">{plain ? "Nothing has run lately. What functions do appears here at once." : more ? "Nothing in the newest runs matches." : "Nothing matches."}</p>}
        <ol>
          {found.slice(0, most).map(({ r, n }) => (
            <li key={r.id}>
              <button type="button" aria-pressed={looking === r.id} onClick={() => show(r)} className={cn("flex w-full items-center gap-3 px-3 py-0.5 text-left text-xs leading-5 outline-none hover:bg-muted focus-visible:bg-muted", looking === r.id && "bg-accent")}>
                <time title={when(r.at)} className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden">{clock(r.at)}</time>
                <span className="flex w-2 shrink-0">{r.error ? <Dot state="bad" /> : r.lines.some((l) => l.level === "warn" || l.level === "error") ? <Dot state="waiting" /> : null}</span>
                <KindMark kind={r.kind} />
                <span className="w-44 shrink-0 truncate font-medium max-sm:w-32">{r.fn}</span>
                {n > 1 && <span className="shrink-0 rounded bg-muted px-1.5 font-medium tabular-nums" title={`${num(n)} times in what is loaded`}>{num(n)}×</span>}
                <span className={cn("min-w-0 flex-1 truncate", r.error ? "text-destructive" : "text-muted-foreground")}>{gist(r)}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden">{r.took === null ? "running" : r.cached ? "cached" : lasted(r.took)}</span>
              </button>
            </li>
          ))}
        </ol>
        {(found.length > most || more) && <div className="flex justify-center p-3"><Button size="sm" variant="ghost" disabled={busy} onClick={() => { setMost(most + 5 * SHOWN); if (found.length <= most + 5 * SHOWN) void older() }}>{busy ? "Looking…" : "Older ones"}</Button></div>}
      </div>
    </div>
  )
}

function Detail({ r, open, only }: { r: Run; open: (r: Run) => void; only: (request: string) => void }) {
  const d = useDeployment()
  const all = useRequest(r)
  const family: Branch[] = all?.some((b) => b.r.execution === r.execution) ? all : [{ r, depth: 0 }]
  const by = family.find((b) => b.r.execution === r.parent && r.parent)?.r
  const facts: [string, ReactNode, LucideIcon][] = [["When", `${new Date(r.at).toLocaleDateString(undefined, { dateStyle: "medium" })}, ${clock(r.at)}`, Clock], ["Kind", kindName(r.kind), Shapes], ["Took", r.took === null ? "It still runs" : r.cached ? "Nothing, it was cached" : lasted(r.took), Timer]]
  if (spentOf(r).length > 0) facts.push(["Data", spentOf(r).join(", "), Eye])
  if (r.met) facts.push(["Conflict", metOf(r)!, GitMerge])
  if (by || r.caller) facts.push(["Called by", by ? by.fn : r.caller!, UserRound])
  facts.push(["Request", r.request, Fingerprint])
  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex flex-wrap gap-2">
        <CopyAs label="Copy this run and all of its request" get={(form) => Promise.resolve({ text: written(form, d, family), n: family.length })} />
        <Button size="sm" variant="outline" asChild><Link to={`/d/${d.name}/functions/${encodeURIComponent(r.path)}${r.component ? `?component=${encodeURIComponent(r.component)}` : ""}`}><SquareArrowOutUpRight />Open the function</Link></Button>
        <Button size="sm" variant="outline" onClick={() => only(r.request)}>Only this request</Button>
      </div>
      {r.error && <Stack>{r.error}</Stack>}
      {r.lines.length > 0 && (
        <ol aria-label="What it said" className="flex flex-col font-mono text-xs leading-5">
          {r.lines.map((l, i) => (
            <li key={i} className="group -mx-1 flex items-start rounded px-1 hover:bg-muted">
              <span className="min-w-0 flex-1 break-words whitespace-pre-wrap"><span className={cn("mr-1.5", l.level === "error" ? "text-destructive" : l.level === "warn" ? "text-(--waiting)" : "text-muted-foreground")}>{l.level}</span>{l.text}</span>
              <span className="-my-0.5 h-6 shrink-0 overflow-hidden opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 [&_button]:size-6"><CopyButton text={l.text} label="Copy this line" /></span>
            </li>
          ))}
        </ol>
      )}
      {family.length > 1 && <Tree all={family} now={r} open={open} />}
      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1">
        {facts.map(([k, v, I]) => (
          <div key={k} className="contents">
            <dt className="flex items-center gap-1.5 self-start text-muted-foreground"><I className="size-3.5" aria-hidden />{k}</dt>
            <dd className="break-words">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/// The runs of one request below each other, with when each began and how long it took.
function Tree({ all, now, open }: { all: Branch[]; now: Run; open: (r: Run) => void }) {
  const from = Math.min(...all.map((b) => began(b.r))), span = Math.max(1, ...all.map((b) => b.r.at - from))
  return (
    <section className="flex flex-col gap-1">
      <h3 className="font-medium">The whole request<span className="font-normal text-muted-foreground">, {lasted(span)}</span></h3>
      <ol aria-label="Runs of this request" className="flex flex-col text-xs">
        {all.map(({ r, depth }) => (
          <li key={r.id}>
            <button type="button" aria-current={r.execution === now.execution ? "true" : undefined} onClick={() => open(r)} title={gist(r)} className={cn("flex w-full flex-col gap-0.5 rounded px-1 py-1 text-left outline-none hover:bg-muted focus-visible:bg-muted", r.execution === now.execution && "bg-accent")}>
              <span className="flex w-full items-center gap-1.5" style={{ paddingLeft: Math.min(depth, 8) * 12 }}><KindMark kind={r.kind} /><span className="min-w-0 flex-1 truncate">{r.fn}</span>{r.error && <Dot state="bad" />}<span className="text-muted-foreground tabular-nums">{r.took === null ? "running" : r.cached ? "cached" : lasted(r.took)}</span></span>
              <span aria-hidden className="relative h-1 w-full rounded-full bg-muted"><span className="absolute h-1 min-w-0.5 rounded-full" style={{ left: `${Math.min(99, (100 * (began(r) - from)) / span)}%`, width: `${(100 * (r.at - began(r))) / span}%`, background: r.error ? "var(--chart-bad)" : hue(r.kind) }} /></span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  )
}
