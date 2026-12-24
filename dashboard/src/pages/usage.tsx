import { Cpu, Database, Phone, Search, Send, Zap, type LucideIcon } from "lucide-react"
import { Panel } from "@/components/charts"
import { Failed, Loading, Page } from "@/components/common"
import { useUsage } from "@/lib/metrics"

const NAMES: [key: string, name: string, icon: LucideIcon][] = [
  ["functionCalls", "Function calls", Phone],
  ["databaseIoGb", "Database traffic", Database],
  ["dataEgressGb", "Data sent", Send],
  ["queryMutationComputeGbHours", "Compute of queries and mutations", Cpu],
  ["actionComputeConvexGbHours", "Compute of actions", Zap],
  ["actionComputeNodeJsGbHours", "Compute of Node.js actions", Cpu],
  ["searchQueryGb", "Search", Search],
]
const small = (n: number) => (n > 0 && n < 0.01 ? "under 0.01" : n.toLocaleString(undefined, { maximumFractionDigits: n < 10 ? 2 : 0 }))

/// What the deployment used today, against an average day of the month.
export function Usage() {
  const usage = useUsage()
  if (usage.error) return <Failed error={usage.error} />
  if (!usage.data) return <Loading />
  // The server counts by days of UTC.
  const day = new Date().getUTCDate()
  return (
    <Page title="Usage" about="Today against an average day of this month. The dark line is the average.">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {NAMES.map(([key, name, icon]) => {
          const m = usage.data!.metrics[key]
          if (!m) return null
          const { current_day: today, current_month: month } = m.usage, mean = month / day, top = Math.max(today, mean) * 1.25 || 1
          return (
            <Panel key={key} icon={icon} title={name}>
              <div><span className="text-xl font-semibold tracking-tight">{small(month)}</span> <span className="text-muted-foreground">{m.unit} this month</span></div>
              <div aria-hidden className="relative mt-auto h-3 rounded-[4px]" style={{ background: "color-mix(in oklab, var(--chart-calls) 16%, transparent)" }}>
                <span className="absolute inset-y-0 left-0 rounded-[4px] bg-(--chart-calls)" style={{ width: `${(100 * today) / top}%` }} />
                <span className="absolute -inset-y-1 w-0.5 bg-foreground" style={{ left: `${(100 * mean) / top}%` }} />
              </div>
              <div className="flex justify-between text-xs text-muted-foreground"><span>{small(today)} today</span><span>{small(mean)} on average</span></div>
            </Panel>
          )
        })}
      </div>
    </Page>
  )
}
