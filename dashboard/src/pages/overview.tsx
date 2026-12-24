import { Activity as Pulse, CalendarClock, CircleAlert, Database, Lightbulb, DatabaseZap, FileStack, PencilLine, Phone, PlugZap, Rows3, Table2, Timer } from "lucide-react"
import { useMemo, useState } from "react"
import { Link } from "react-router"
import { Bars, Fact, Facts, over, Panel, Plot } from "@/components/charts"
import { Loading, Time } from "@/components/common"
import { Dot, hue, KindMark, Stack } from "@/components/marks"
import { Undeployed } from "@/components/start"
import { fnHref, tableHref } from "@/components/workbench"
import { Button } from "@/components/ui/button"
import { useDeployment, useLastPush, useSystem } from "@/lib/deployment"
import { hm, lasted, num, plural } from "@/lib/format"
import { COLUMNS, STEP, sum, useBusiest, useCalls, useClients, useDelay, useFunctions, useInsights, useIssues, useTook, type Calls, type Fn, type Took } from "@/lib/metrics"
import { cn } from "@/lib/utils"

export function Overview() {
  const d = useDeployment()
  const pushed = useLastPush()
  const documents = useSystem<number>("tableSize:sizeOfAllTables")
  const files = useSystem<number>("fileStorageV2:numFiles")
  const all = useFunctions()
  const calls = useCalls()
  const issues = useIssues(!!calls.data?.rows.some((r) => sum(r.failed) > 0)).data ?? []
  const insights = useInsights().data ?? []
  const clients = useClients().data
  const delay = useDelay().data
  const rows = useBusiest().data
  const fns = useMemo(() => new Map(all?.map((f) => [f.full, f])), [all])
  const known = calls.data?.rows
  const took = useTook(all && known ? known.map((r) => ({ name: r.name, query: fns.get(r.name)?.kind === "query" })) : []).data
  if (pushed === undefined || (!calls.data && !calls.error)) return <Loading />
  if (pushed === null) return <Undeployed />
  const from = calls.data?.from ?? 0, rest = calls.data?.rest ?? []
  const failed = sum((known ?? []).flatMap((r) => r.failed)), total = sum((known ?? []).flatMap((r) => r.calls)) + sum(rest)
  // Of each query it is known which share came from memory, so the busiest count for more.
  const queries = (known ?? []).flatMap((r) => { const c = took?.get(r.name)?.cached; return c === null || c === undefined ? [] : [{ n: sum(r.calls), c }] })
  const asked = sum(queries.map((x) => x.n))
  const kinds = (["query", "mutation", "action"] as const).map((k) => ({ k, over: columns((known ?? []).filter((r) => fns.get(r.name)?.kind === k).map((r) => r.calls)) }))
  const others = columns([rest, ...(known ?? []).filter((r) => !fns.has(r.name)).map((r) => r.calls)])
  const series = [{ name: "Queries", color: hue("query") }, { name: "Mutations", color: hue("mutation") }, { name: "Actions", color: hue("action") }]
  const lists = kinds.map((x) => x.over)
  if (sum(others) > 0) { series.push({ name: "Others", color: hue("http") }); lists.push(others) }
  const written = rows?.written ?? []
  const slowest = (known ?? []).flatMap((r) => { const n = took?.get(r.name)?.slow, f = fns.get(r.name); return n && f ? [{ name: r.name, n, color: hue(f.kind), icon: <KindMark kind={f.kind} />, to: fnHref(d.name, f) }] : [] }).sort((a, b) => b.n - a.n).slice(0, 5)
  const busiest = (rows?.read ?? []).map((t) => ({ ...t, icon: <Table2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />, to: tableHref(d.name, t.name) })).filter((t) => t.n > 0).slice(0, 5)
  const rowsWritten = sum(written), late = delay?.late.some((n) => (n ?? 0) > 0), online = clients?.over.some((n) => (n ?? 0) > 0)
  return (
    <div className="flex flex-col gap-4 p-4">
      <h1 className="sr-only">Overview of {d.name}</h1>
      <Facts>
        <Fact icon={Phone} name="Calls this hour" value={num(total)} />
        <Fact icon={CircleAlert} name="Failed" value={num(failed)} bad={failed > 0} />
        {asked > 0 && <Fact icon={DatabaseZap} name="From the cache" about="How many calls of the busiest queries were answered from memory" value={`${Math.round(sum(queries.map((x) => x.n * x.c)) / asked)} %`} />}
        <Fact icon={PlugZap} name="Connected now" value={clients ? num(clients.now) : "–"} />
        <Fact icon={Rows3} name="Documents" value={documents === undefined ? "–" : num(documents)} />
        {!!files && <Fact icon={FileStack} name="Files" value={num(files)} />}
      </Facts>
      {issues.slice(0, 5).map((i) => { const f = fns.get(i.fn); return (
        <section key={`${i.fn} ${i.error}`} className="flex flex-col gap-2">
          <h2>{f ? <Link to={fnHref(d.name, f)} className="font-medium outline-none hover:underline focus-visible:underline">{i.fn}</Link> : <span className="font-medium">{i.fn}</span>} failed, the last time <Time at={i.last} /></h2>
          <Stack>{i.error}</Stack>
        </section>
      ) })}
      {insights.length > 0 && (
        <section aria-label="Worth a look" className="flex flex-col gap-2 rounded-lg border bg-card p-3.5">
          <h2 className="flex items-center gap-2 font-medium"><Lightbulb className="size-4 text-muted-foreground" aria-hidden /><span>Worth a look<span className="font-normal text-muted-foreground">, from the last three days</span></span></h2>
          <ul className="flex flex-col gap-1.5">
            {insights.slice(0, 8).map((i) => { const full = i.component ? `${i.component}/${i.fn}` : i.fn, f = fns.get(full), [words, bad] = FOUND[i.kind] ?? [i.kind, false]; return (
              <li key={`${i.kind} ${full} ${i.table}`} className="flex items-baseline gap-2"><Dot state={bad ? "bad" : "waiting"} /><span className="min-w-0">{f ? <Link to={fnHref(d.name, f)} className="font-medium outline-none hover:underline focus-visible:underline">{full}</Link> : <span className="font-medium">{full}</span>} {words}{i.table && <>, in <span className="font-medium">{i.table}</span></>}, {plural(i.n, "time")}</span></li>
            ) })}
          </ul>
        </section>
      )}
      {calls.data && known!.length === 0 ? <Quiet fns={all ?? []} deployed={pushed._creationTime} others={total > 0} /> : <Activity from={from} rows={known ?? []} fns={fns} took={took} deployed={pushed._creationTime} />}
      {/* What has nothing to show is not here. */}
      <div className="grid gap-4 empty:hidden md:grid-cols-2 2xl:grid-cols-3">
        {total > 0 && <Panel icon={Pulse} title="Calls by kind" value={num(total)}><Plot title="Calls by kind" data={over(from, STEP, lists)} series={series} /></Panel>}
        {slowest.length > 0 && <Panel icon={Timer} title="Slowest functions" about="95 of 100 calls are faster than this"><Bars show={lasted} of={slowest} none="" /></Panel>}
        {busiest.length > 0 && <Panel icon={Database} title="Busiest tables" about="Rows read this hour"><Bars of={busiest} none="" /></Panel>}
        {rowsWritten > 0 && <Panel icon={PencilLine} title="Rows written" value={num(rowsWritten)}><Plot title="Rows written" data={over(rows!.from, STEP, [written])} series={[{ name: "rows", color: hue("mutation") }]} /></Panel>}
        {online && <Panel icon={PlugZap} title="Connected clients" value={num(clients!.now)}><Plot kind="lines" title="Connected clients" data={over(clients!.from, STEP, [clients!.over])} series={[{ name: "clients", color: hue("query") }]} /></Panel>}
        {late && <Panel icon={CalendarClock} title="Delay of scheduled functions" value={lasted((delay!.late.at(-1) ?? 0) * 1000)}><Plot kind="lines" title="Delay of scheduled functions" show={(v) => lasted(v * 1000)} data={over(delay!.from, STEP, [delay!.late])} series={[{ name: "late", color: hue("action") }]} /></Panel>}
      </div>
    </div>
  )
}

/// So many functions are offered to try.
const OFFERED = 8

/// Instead of charts of nothing: what one can do here.
function Quiet({ fns, deployed, others }: { fns: Fn[]; deployed: number; others: boolean }) {
  const d = useDeployment()
  const own = fns.filter((f) => f.component === "" && f.kind !== "http").sort((a, b) => Number(a.internal) - Number(b.internal))
  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-card p-3.5">
      <h2 className="font-medium">{others ? "None of your functions ran in the last hour" : "Nothing ran in the last hour"}<span className="ml-3 text-xs font-normal text-muted-foreground">Last deploy: <Time at={deployed} /></span></h2>
      {own.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Try one:</span>
          {own.slice(0, OFFERED).map((f) => <Button key={f.full} size="sm" variant="outline" asChild><Link to={fnHref(d.name, f)}><KindMark kind={f.kind} />{f.id}</Link></Button>)}
          {own.length > OFFERED && <Button size="sm" variant="ghost" asChild><Link to={`/d/${d.name}/functions`}>All {num(own.length)}</Link></Button>}
        </div>
      )}
    </section>
  )
}

/// What the kinds of insights say about a function, and whether it failed for that.
const FOUND: Record<string, [words: string, bad: boolean]> = {
  occFailedPermanently: ["gave up after conflicts with other writes", true], occRetried: ["had to run again because of other writes", false], documentsReadLimit: ["was stopped because it read too many documents", true], bytesReadLimit: ["was stopped because it read too much", true],
  documentsReadThreshold: ["read nearly as many documents as it may", false], bytesReadThreshold: ["read nearly as much as it may", false],
}

/// Adds lists up, bucket by bucket.
const columns = (lists: number[][]) => Array.from({ length: COLUMNS }, (_, i) => sum(lists.map((l) => l[i] ?? 0)))

/// So many functions are shown at first.
const SHOWN = 12
const GRID = "grid grid-cols-[13rem_1fr_3.5rem_5rem_3.5rem] items-center gap-x-4 max-lg:grid-cols-[10rem_1fr_3.5rem] max-sm:grid-cols-[8rem_1fr_3rem]"

/// A row for every function and a square for every two minutes. What is wrong is red, what is busy is dark.
function Activity({ from, rows, fns, took, deployed }: { from: number; rows: Calls[]; fns: Map<string, Fn>; took?: Map<string, Took>; deployed: number }) {
  const d = useDeployment()
  const [on, setOn] = useState<{ fn: string; i: number } | null>(null)
  const [all, setAll] = useState(false)
  const sorted = rows.map((r) => ({ r, calls: sum(r.calls), failed: sum(r.failed) })).sort((a, b) => b.failed - a.failed || b.calls - a.calls)
  const most = Math.max(1, ...rows.flatMap((r) => r.calls))
  const place = deployed > from ? (100 * (deployed - from)) / (COLUMNS * STEP) : null
  const now = on && rows.find((r) => r.name === on.fn)
  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-card p-3.5">
      <div className="flex min-h-5 flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 font-medium"><Pulse className="size-4 text-muted-foreground" aria-hidden />The last hour, two minutes to a square</h2>
        <p className="text-xs text-muted-foreground tabular-nums" role="status">
          {now ? <><span className="font-medium text-foreground">{now.name}</span>, {hm(from + on.i * STEP)} to {hm(from + (on.i + 1) * STEP)}: {plural(now.calls[on.i], "call")}{now.failed[on.i] > 0 && `, ${num(now.failed[on.i])} failed`}</> : (
            <span className="flex items-center gap-3">
              <span className="flex items-center gap-1">few{[0.12, 0.35, 0.65, 1].map((o) => <span key={o} className="size-2.5 rounded-[2px]" style={{ background: `color-mix(in oklab, var(--chart-calls) ${o * 100}%, var(--card))` }} />)}many</span>
              <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] bg-(--chart-bad)" />some failed</span>
            </span>
          )}
        </p>
      </div>
      {rows.length > 0 && (
        <div onPointerLeave={() => setOn(null)}>
          <div aria-hidden className={cn(GRID, "pb-1.5 text-xs text-muted-foreground")}>
            <span />
            <span className="relative flex h-4 justify-between tabular-nums"><span>{hm(from)}</span>{place !== null && <span className="absolute text-foreground max-sm:hidden" style={place > 85 ? { right: `${100 - place}%` } : { left: `${Math.max(12, place)}%` }}>Deploy</span>}{(place === null || place < 75) && <span>now</span>}</span>
            <span className="text-right">Calls</span><span className="text-right max-lg:hidden">Slowest 5 %</span><span className="text-right max-lg:hidden">Failed</span>
          </div>
          {sorted.slice(0, all ? undefined : SHOWN).map(({ r, calls, failed }) => {
            const f = fns.get(r.name), slow = took?.get(r.name)?.slow
            return (
              <Link key={r.name} to={f ? fnHref(d.name, f) : "functions"} aria-label={`${r.name}: ${plural(calls, "call")}, ${num(failed)} failed`} className={cn(GRID, "rounded-md py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring")}>
                <span className="flex min-w-0 items-center gap-2">{f && <KindMark kind={f.kind} />}<span className="truncate" title={r.name}>{r.name}</span></span>
                <span className="relative flex gap-0.5 max-sm:gap-px">
                  {r.calls.map((n, i) => <span key={i} onPointerEnter={() => setOn({ fn: r.name, i })} className={cn("h-6 min-w-0 flex-1 rounded-[3px] max-sm:rounded-[1px]", on?.fn === r.name && on.i === i && "ring-2 ring-foreground")} style={{ background: r.failed[i] ? "var(--chart-bad)" : n ? `color-mix(in oklab, var(--chart-calls) ${Math.round(12 + (88 * n) / most)}%, var(--card))` : "var(--muted)" }} />)}
                  {place !== null && <span className="absolute -inset-y-0.5 w-px bg-foreground" style={{ left: `${place}%` }} />}
                </span>
                <span className="text-right tabular-nums">{num(calls)}</span>
                <span className="text-right text-muted-foreground tabular-nums max-lg:hidden">{slow ? lasted(slow) : "–"}</span>
                <span className={cn("text-right tabular-nums max-lg:hidden", failed ? "font-medium text-destructive" : "text-muted-foreground")}>{num(failed)}</span>
              </Link>
            )
          })}
          {sorted.length > SHOWN && <Button variant="ghost" size="xs" className="mt-1" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${sorted.length}`}</Button>}
        </div>
      )}
    </section>
  )
}
