import { Link } from "react-router"
import useSWR from "swr"
import { Columns, type Point } from "@/components/chart"
import { Code, Loading, Page, Row, Rows, Section, Time } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { plainPath } from "@/lib/format"
import { useDeployment, useSystem } from "@/lib/deployment"

type Bucket = [{ secs_since_epoch: number }, number | null]
type Series = [string, Bucket[]][]
type Usage = { metrics: Record<string, { unit: string; usage: { current_day: number; current_month: number } }> }
type Fault = { identifier: string; timestamp: number; error: string }

const MINUTES = 60
const BUCKETS = 30
const NAMES: Record<string, string> = { functionCalls: "Function calls", databaseIoGb: "Database traffic", dataEgressGb: "Data sent", queryMutationComputeGbHours: "Compute of queries and mutations", actionComputeConvexGbHours: "Compute of actions", actionComputeNodeJsGbHours: "Compute of Node.js actions", searchQueryGb: "Search" }

const windowOf = (minutes: number, buckets: number) => {
  const end = Math.floor(Date.now() / 1000)
  return encodeURIComponent(JSON.stringify({ start: { secs_since_epoch: end - minutes * 60, nanos_since_epoch: 0 }, end: { secs_since_epoch: end, nanos_since_epoch: 0 }, num_buckets: buckets }))
}
const points = (all: Bucket[][]): Point[] => (all[0] ?? []).map(([t], i) => ({ at: t.secs_since_epoch * 1000, n: all.reduce((sum, s) => sum + (s[i]?.[1] ?? 0), 0) }))
const count = (n: number) => n.toLocaleString(undefined, { notation: n >= 100_000 ? "compact" : "standard", maximumFractionDigits: 1 })

export function Health() {
  const d = useDeployment()
  const pushed = useSystem<{ _creationTime: number } | null>("deploymentEvents:lastPushEvent")
  const state = useSystem<{ state: string }>("deploymentState:deploymentState")
  const documents = useSystem<number>("tableSize:sizeOfAllTables")
  const files = useSystem<number>("fileStorageV2:numFiles")
  const numbers = useSWR([d.name, "metrics"], async () => {
    const w = windowOf(MINUTES, BUCKETS)
    const [calls, failures] = await Promise.all([d.ask<Series>(`/api/app_metrics/function_call_count_top_k?k=25&window=${w}`), d.ask<Series>(`/api/app_metrics/failure_percentage_top_k?k=25&window=${w}`)])
    // Failures come as a share of the calls of each function.
    const by = new Map(calls)
    const failed = failures.filter(([name]) => name !== "_rest").map(([name, s]) => s.map(([t, n], i): Bucket => [t, ((n ?? 0) / 100) * (by.get(name)?.[i]?.[1] ?? 0)]))
    return { calls: points(calls.map(([, s]) => s)), failed: points(failed), busiest: calls.filter(([name]) => name !== "_rest").map(([name, s]) => ({ name, n: s.reduce((a, [, n]) => a + (n ?? 0), 0) })) }
  }, { refreshInterval: 30_000 })
  const usage = useSWR([d.name, "usage"], () => d.ask<Usage>("/api/v1/get_current_usage"))
  const faults = useSWR([d.name, "faults"], () => d.ask<{ entries: Fault[] }>("/api/recent_errors"), { refreshInterval: 30_000 })
  if (!numbers.data && !numbers.error) return <Loading />
  const sum = (xs?: Point[]) => count(Math.round((xs ?? []).reduce((a, p) => a + (p.n ?? 0), 0)))
  const wrong = (faults.data?.entries ?? []).slice(-5).reverse()
  return (
    <Page
      title={d.name}
      about={
        <span className="flex flex-wrap items-center gap-2">
          {state?.state === "paused" ? <Badge variant="destructive">Paused</Badge> : state && <Badge variant="outline">Running</Badge>}
          {pushed ? (
            <span>
              Functions deployed <Time at={pushed._creationTime} />
            </span>
          ) : (
            pushed === null && <span>Nothing is deployed here yet</span>
          )}
        </span>
      }
    >
      {pushed === null && (
        <Section title="Deploy to it" about="Make a deploy key in the settings of this deployment, and run this in the folder of your app.">
          <Code>{"export CONVEX_DEPLOY_KEY='the key'\nnpx convex deploy"}</Code>
        </Section>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <Columns title="Function calls in the last hour" points={numbers.data?.calls ?? []} total={sum(numbers.data?.calls)} show={count} />
        <Columns title="Failed calls in the last hour" points={numbers.data?.failed ?? []} total={sum(numbers.data?.failed)} show={(n) => count(Math.round(n))} bad />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Stat title="Documents" to={`/d/${d.name}/data`} n={documents} />
        <Stat title="Files" to={`/d/${d.name}/files`} n={files} />
      </div>
      {!!numbers.data?.busiest.length && (
        <Section title="Busiest functions">
          <Rows>
            {numbers.data.busiest.slice(0, 5).map((f) => (
              <Row key={f.name} title={<span className="font-mono text-xs">{plainPath(f.name)}</span>}>
                <span className="text-sm tabular-nums">{count(f.n)}</span>
              </Row>
            ))}
          </Rows>
        </Section>
      )}
      {wrong.length > 0 && (
        <Section title="Last errors">
          <Rows>
            {wrong.map((f, i) => (
              <Row key={i} title={<span className="font-mono text-xs">{f.identifier}</span>} about={<span className="line-clamp-2 font-mono">{f.error}</span>}>
                <span className="text-xs text-muted-foreground">
                  <Time at={f.timestamp * 1000} />
                </span>
              </Row>
            ))}
          </Rows>
        </Section>
      )}
      {usage.data && (
        <Section title="Used this month">
          <Rows>
            {Object.entries(NAMES).map(([key, name]) => {
              const m = usage.data!.metrics[key]
              if (!m) return null
              const n = m.usage.current_month
              return (
                <Row key={key} title={<span className="font-normal">{name}</span>}>
                  <span className="text-sm tabular-nums">
                    {n > 0 && n < 0.01 ? "under 0.01" : count(n)} {m.unit}
                  </span>
                </Row>
              )
            })}
          </Rows>
        </Section>
      )}
    </Page>
  )
}

const Stat = ({ title, n, to }: { title: string; n?: number; to: string }) => (
  <Link to={to} className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
    <Card size="sm" className="hover:bg-muted/40">
      <CardHeader>
        <CardTitle className="text-sm font-normal text-muted-foreground">{title}</CardTitle>
      </CardHeader>
      <CardContent className="text-2xl font-semibold">{n === undefined ? "–" : count(n)}</CardContent>
    </Card>
  </Link>
)
