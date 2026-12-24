import { CalendarClock, Timer } from "lucide-react"
import { useState } from "react"
import { Empty, over, Panel, Plot } from "@/components/charts"
import { hue, KindMark } from "@/components/marks"
import { Act, attempt, Confirm, Loading, More, Nothing, Page, Row, Rows, Section, Time } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { fromNs, hm, lasted, plainPath } from "@/lib/format"
import { STEP, useDelay, useFunctions, type Udf } from "@/lib/metrics"
import { useComponent, useDeployment, useSystem, useSystemPages } from "@/lib/deployment"

type Schedule = { type: string; seconds?: bigint; minuteUTC?: bigint; hourUTC?: bigint; day?: bigint; dayOfWeek?: bigint; cronExpr?: string }
type Run = { ts: bigint; status: { type: string; error?: string }; executionTime: number }
type Cron = { _id: string; name: string; cronSpec: { cronSchedule: Schedule; udfPath: string }; lastRun: Run | null; nextRun: { nextTs: bigint; state: { type: string } } }
type Job = { _id: string; udfPath: string; nextTs: bigint | null; state: { type: string }; _creationTime: number }

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
function words(s: Schedule) {
  const at = `${String(s.hourUTC ?? 0).padStart(2, "0")}:${String(s.minuteUTC ?? 0).padStart(2, "0")} UTC`
  switch (s.type) {
    case "interval": {
      const n = Number(s.seconds)
      const [each, unit] = n % 3600 === 0 ? [n / 3600, "hour"] : n % 60 === 0 ? [n / 60, "minute"] : [n, "second"]
      return each === 1 ? `every ${unit}` : `every ${each} ${unit}s`
    }
    case "hourly": return `every hour at minute ${s.minuteUTC}`
    case "daily": return `every day at ${at}`
    case "weekly": return `every ${DAYS[Number(s.dayOfWeek)]} at ${at}`
    case "monthly": return `every month on day ${s.day} at ${at}`
    default: return s.cronExpr ?? s.type
  }
}

export function Schedules() {
  const d = useDeployment()
  const component = useComponent()
  const crons = useSystem<Cron[]>("listCronJobs", component.ready ? { componentId: component.id } : "skip")
  const { rows, status, more } = useSystemPages<Job>("paginatedScheduledJobs", component.ready ? { componentId: component.id } : "skip")
  const fns = useFunctions()
  const delay = useDelay().data
  const kindOf = (path: string) => fns?.find((f) => f.component === component.path && f.id === plainPath(path))?.kind
  const mark = (path: string) => { const kind = kindOf(path); return kind ? <KindMark kind={kind} /> : CalendarClock }
  if (!crons) return <Loading />
  const soon: Soon[] = [...crons.map((c) => ({ id: c._id, name: c.name, path: c.cronSpec.udfPath, at: fromNs(c.nextRun.nextTs) })), ...rows.flatMap((j) => (j.nextTs === null ? [] : [{ id: j._id, name: plainPath(j.udfPath), path: j.udfPath, at: fromNs(j.nextTs) }]))].map((x) => ({ ...x, kind: kindOf(x.path) }))
  return (
    <Page title="Schedules" about={component.path ? `Of the component ${component.path}` : undefined}>
      <div className="grid gap-3 md:grid-cols-2">
        <Panel icon={CalendarClock} title="The next hour" about="The next run of each cron, and what waits"><NextHour of={soon} /></Panel>
        <Panel icon={Timer} title="Delay" value={delay && lasted((delay.late.at(-1) ?? 0) * 1000)} about="Between the time asked for and the start">{delay ? <Plot kind="lines" title="Delay" show={(v) => lasted(v * 1000)} data={over(delay.from, STEP, [delay.late])} series={[{ name: "late", color: hue("action") }]} /> : <Empty>…</Empty>}</Panel>
      </div>
      <Section title="Crons" about="What the code in convex/crons.ts runs again and again.">
        {crons.length === 0 ? <Nothing title="No crons" /> : (
          <Rows>
            {crons.map((c) => (
              <Row key={c._id} icon={mark(c.cronSpec.udfPath)} title={c.name} about={<><span className="font-mono">{plainPath(c.cronSpec.udfPath)}</span>, {words(c.cronSpec.cronSchedule)}</>}>
                <div className="flex flex-col items-end gap-0.5 text-xs text-muted-foreground">
                  <span>{c.nextRun.state.type === "inProgress" ? "Running" : <>Next <Time at={fromNs(c.nextRun.nextTs)} /></>}</span>
                  {c.lastRun && <span>Last <Time at={fromNs(c.lastRun.ts)} /></span>}
                </div>
                {c.lastRun && c.lastRun.status.type !== "success" && <Badge variant="destructive">{c.lastRun.status.type === "err" ? "Failed" : "Left out"}</Badge>}
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      <Section
        title="Scheduled functions"
        about="What functions asked for with ctx.scheduler, the next first."
        actions={
          rows.length > 0 && (
            <Confirm trigger={<Button size="sm" variant="outline">Cancel all</Button>} title="Cancel all scheduled functions?" action="Cancel all" run={() => d.ask("/api/cancel_all_jobs", { body: { componentId: component.id } })}>
              None of those that wait will run.
            </Confirm>
          )
        }
      >
        {status === "LoadingFirstPage" ? <Loading /> : rows.length === 0 ? <Nothing title="Nothing waits" /> : (
          <Rows>
            {rows.map((j) => (
              <Row key={j._id} icon={mark(j.udfPath)} title={<span className="font-mono text-xs">{plainPath(j.udfPath)}</span>} about={j.nextTs === null ? "Running" : <>Runs <Time at={fromNs(j.nextTs)} /></>}>
                <Act size="sm" variant="outline" run={() => attempt(() => d.ask("/api/cancel_job", { body: { id: j._id, componentId: component.id } }))}>Cancel</Act>
              </Row>
            ))}
          </Rows>
        )}
        <More status={status} more={more} />
      </Section>
    </Page>
  )
}

type Soon = { id: string; name: string; at: number; kind?: Udf }
/// When what is due in an hour from now will run, the next first.
function NextHour({ of }: { of: Soon[] }) {
  const [now] = useState(() => Date.now())
  const due = of.filter((x) => x.at < now + 3_600_000).sort((a, b) => a.at - b.at)
  if (due.length === 0) return <Empty>Nothing is due in an hour from now.</Empty>
  return (
    <div className="flex flex-1 flex-col gap-1.5 text-xs">
      <ul className="flex flex-col gap-1.5">
        {due.slice(0, 5).map((x) => (
          <li key={x.id} className="flex items-center gap-3">
            <span className="w-32 shrink-0 truncate" title={x.name}>{x.name}</span>
            <span aria-hidden className="relative h-4 flex-1 rounded bg-muted"><span className="absolute inset-y-0 w-1.5 rounded-full" style={{ left: `${Math.min(98, Math.max(0, (100 * (x.at - now)) / 3_600_000))}%`, background: hue(x.kind ?? "http") }} /></span>
            <span className="w-14 text-right text-muted-foreground tabular-nums">{hm(x.at)}</span>
          </li>
        ))}
      </ul>
      {due.length > 5 && <p className="text-muted-foreground">And {due.length - 5} more.</p>}
    </div>
  )
}
