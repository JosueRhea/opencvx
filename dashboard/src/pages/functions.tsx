import { Activity as Pulse, CircleAlert, DatabaseZap, Phone, Play, Search, Timer, Turtle } from "lucide-react"
import { useRef, useState, type FormEvent } from "react"
import { useParams } from "react-router"
import { Empty, Fact, Facts, over, Panel, Plot } from "@/components/charts"
import { Loading, Nothing, Page, Row, Rows, said, Time } from "@/components/common"
import { hue, KindMark, kindName, Stack } from "@/components/marks"
import { fnHref } from "@/components/workbench"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { run, useComponent, useDeployment, useSystem, type Ran } from "@/lib/deployment"
import { lasted, num, plural, show } from "@/lib/format"
import { STEP, sum, useCalls, useCallsOf, useFunctions, useIssues, useTimes, useTook, type Fn } from "@/lib/metrics"
import { parseObject } from "@/lib/value"

/// All functions of the app or of a component.
export function Functions() {
  const d = useDeployment()
  const component = useComponent()
  const all = useFunctions()
  const calls = useCalls().data
  const [q, setQ] = useState("")
  if (!all) return <Loading />
  const own = all.filter((f) => f.component === component.path), shown = own.filter((f) => f.id.toLowerCase().includes(q.toLowerCase()))
  return (
    <Page title="Functions" about={component.path ? `Of the component ${component.path}` : undefined}>
      {own.length > 0 && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" aria-label="Find a function" placeholder="Find a function" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}
      {shown.length === 0 ? <Nothing title={q ? "No function is called that" : "Nothing is deployed here yet"} /> : (
        <Rows>
          {shown.map((f) => {
            const c = calls?.rows.find((r) => r.name === f.full), failed = c ? sum(c.failed) : 0
            return (
              <Row key={`${f.module} ${f.id}`} to={fnHref(d.name, f)} icon={<KindMark kind={f.kind} />} title={f.id} about={`${f.internal ? "Internal " : "Public "}${kindName(f.kind).replace(/^[A-Z](?=[a-z])/, (x) => x.toLowerCase())}`}>
                {c && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{plural(sum(c.calls), "call")} this hour{failed > 0 && <span className="text-destructive">, {num(failed)} failed</span>}</span>}
              </Row>
            )
          })}
        </Rows>
      )}
    </Page>
  )
}

export function FunctionPage() {
  const id = useParams().fn ?? ""
  const component = useComponent()
  const all = useFunctions()
  const f = all?.find((x) => x.id === id && x.component === component.path)
  if (!all) return <Loading />
  if (!f) return <div className="flex flex-1 p-4"><Nothing title={`There is no function ${id}`}>It may have been renamed, or belong to code that was deployed before.</Nothing></div>
  return <One key={f.full} f={f} />
}

function One({ f }: { f: Fn }) {
  const issues = useIssues().data?.filter((i) => i.fn === f.full) ?? []
  return (
    <div className="flex flex-col gap-5 p-4">
      <h1 className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-base font-semibold"><KindMark kind={f.kind} /><span className="break-all">{f.full}</span><span className="text-[13px] font-normal text-muted-foreground">{f.internal ? "Internal" : "Public"} {f.kind === "http" ? "HTTP action" : kindName(f.kind).toLowerCase()}</span></h1>
      {f.kind === "http" ? <Http f={f} /> : <><Runner f={f} /><Numbers f={f} /></>}
      {issues.map((i) => (
        <section key={i.error} className="flex flex-col gap-2">
          <h2 className="font-medium">It failed, the last time <Time at={i.last} /></h2>
          <Stack>{i.error}</Stack>
        </section>
      ))}
    </div>
  )
}

function Http({ f }: { f: Fn }) {
  const site = useSystem<string>("convexSiteUrl")
  return <p className="max-w-2xl text-muted-foreground">Call it at <span className="font-mono text-xs break-all text-foreground">{site}{f.id.replace(/^\S+ /, "")}</span>. HTTP actions are not counted by the minute. Each call is in the logs below.</p>
}

/// The last hour of one function.
function Numbers({ f }: { f: Fn }) {
  const pushed = useSystem<{ _creationTime: number } | null>("deploymentEvents:lastPushEvent")
  const calls = useCallsOf(f.full).data
  const times = useTimes(f.full).data
  const took = useTook([{ name: f.full, query: f.kind === "query" }]).data?.get(f.full)
  const all = sum(calls?.calls ?? []), failed = sum(calls?.failed ?? [])
  const share = all ? (100 * failed) / all : 0
  const mark = calls && pushed && pushed._creationTime > calls.from ? { at: (100 * (pushed._creationTime - calls.from)) / (calls.calls.length * STEP), name: "Deploy" } : undefined
  const time = (n?: number | null) => (n === null || n === undefined ? "–" : lasted(n))
  return (
    <>
      <Facts>
        <Fact icon={Phone} name="Calls this hour" value={calls ? num(all) : "–"} />
        <Fact icon={CircleAlert} name="Failed" value={!calls ? "–" : failed ? `${share < 1 ? "under 1" : Math.round(share)} %` : "0"} bad={failed > 0} />
        <Fact icon={Timer} name="Usual time" value={time(took?.usual)} />
        <Fact icon={Turtle} name="Slowest 5 % take" value={time(took?.slow)} />
        {f.kind === "query" && <Fact icon={DatabaseZap} name="From the cache" value={took?.cached === null || took?.cached === undefined ? "–" : `${Math.round(took.cached)} %`} />}
      </Facts>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel icon={Pulse} title="Calls">
          {calls && all ? <Plot title="Calls" className="h-28" mark={mark} data={over(calls.from, STEP, [calls.calls.map((n, i) => Math.max(0, n - calls.failed[i])), calls.failed])} series={[{ name: "worked", color: "var(--chart-calls)" }, { name: "failed", color: "var(--chart-bad)" }]} /> : <Empty>{calls ? "Nobody called it in the last hour." : "…"}</Empty>}
        </Panel>
        <Panel icon={Timer} title="Response time">
          {times && times.lists[0]?.some((n) => n !== null) ? <Plot kind="lines" title="Response time" className="h-28" show={lasted} data={over(times.from, 300_000, times.lists)} series={[{ name: "Usual", color: hue("query") }, { name: "Slowest 5 %", color: hue("mutation") }]} /> : <Empty>{times ? "Nobody called it in the last hour." : "…"}</Empty>}
        </Panel>
      </div>
    </>
  )
}

function Runner({ f }: { f: Fn }) {
  const d = useDeployment()
  const [text, setText] = useState("{}")
  const [out, setOut] = useState<{ ran: Ran; took: number } | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const stop = useRef<AbortController | null>(null)
  const validator = useSystem<string | null>("modules:argsValidator", { componentId: f.componentId, function: `${f.module}:${f.name}` })
  const start = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    setError("")
    let args
    try {
      args = parseObject(text)
    } catch (x) {
      return setError(said(x))
    }
    const signal = (stop.current = new AbortController()).signal
    setBusy(true)
    const from = performance.now()
    try {
      setOut({ ran: await run(d, f.component, f.id, args, signal), took: performance.now() - from })
    } catch (x) {
      if (!signal.aborted) setError(said(x))
    }
    setBusy(false)
  }
  const box = "max-h-80 min-h-28 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5 whitespace-pre-wrap"
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <form onSubmit={start} className="flex min-w-0 flex-col gap-2">
        <label htmlFor="args" className="font-medium">Arguments</label>
        <Textarea id="args" spellCheck={false} className="min-h-28 font-mono text-xs leading-5 md:text-xs" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start() }} aria-describedby="takes" />
        <p id="takes" className="text-xs text-muted-foreground"><ArgsHint text={validator} /></p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex items-center gap-3">
          {busy ? <Button type="button" variant="outline" onClick={() => stop.current?.abort()}><Spinner />Stop waiting</Button> : <Button type="submit"><Play />{d.kind === "prod" && f.kind !== "query" ? "Run on production" : "Run"}</Button>}
          <span className="text-xs text-muted-foreground max-sm:hidden">⌘ Enter</span>
        </div>
      </form>
      <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
        <h2 className="font-medium">{out?.ran.status === "error" ? "It failed" : "Result"}{out && <span className="font-normal text-muted-foreground"> after {lasted(out.took)}, with the way there and back</span>}</h2>
        {!out ? <p className="flex min-h-28 items-center justify-center rounded-lg border border-dashed p-4 text-muted-foreground">What it returns appears here.</p> : out.ran.status === "error" ? <Stack>{out.ran.errorMessage}</Stack> : <pre className={box}>{show(out.ran.value, 2)}</pre>}
        {out?.ran.status === "error" && out.ran.errorData !== undefined && <pre className={box}>{show(out.ran.errorData, 2)}</pre>}
        {!!out?.ran.logLines.length && <><h3 className="font-medium">It logged</h3><pre className="max-h-60 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted-foreground">{out.ran.logLines.join("\n")}</pre></>}
      </div>
    </div>
  )
}

type Validator = { type: string; value?: unknown; tableName?: string }
function ArgsHint({ text }: { text: string | null | undefined }) {
  if (!text) return null
  let v: Validator
  try {
    v = JSON.parse(text) as Validator
  } catch {
    return null
  }
  if (v.type !== "object") return <>Anything goes: the function has no validator.</>
  const fields = Object.entries(v.value as Record<string, { fieldType: Validator; optional: boolean }>)
  return fields.length === 0 ? <>It takes none.</> : <span className="font-mono">{fields.map(([k, f]) => `${k}${f.optional ? "?" : ""}: ${f.fieldType.type === "id" ? `Id<"${f.fieldType.tableName}">` : f.fieldType.type === "bigint" ? "int64" : f.fieldType.type}`).join(", ")}</span>
}
