import { Act, attempt, ComponentPicker, Confirm, Loading, More, Nothing, Page, Row, Rows, Section, Time } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { fromNs, plainPath } from "@/lib/format"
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
  if (!crons) return <Loading />
  return (
    <Page title="Schedules" actions={<ComponentPicker {...component} />}>
      <Section title="Crons" about="What the code in convex/crons.ts runs again and again.">
        {crons.length === 0 ? <Nothing title="No crons" /> : (
          <Rows>
            {crons.map((c) => (
              <Row key={c._id} title={c.name} about={<><span className="font-mono">{plainPath(c.cronSpec.udfPath)}</span>, {words(c.cronSpec.cronSchedule)}</>}>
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
              <Row key={j._id} title={<span className="font-mono text-xs">{plainPath(j.udfPath)}</span>} about={j.nextTs === null ? "Running" : <>Runs <Time at={fromNs(j.nextTs)} /></>}>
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
