import { Plus, Radio } from "lucide-react"
import useSWR from "swr"
import { Ask, Confirm, Failed, Loading, Nothing, Page, Row, Rows, type Asked } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { useDeployment } from "@/lib/deployment"

type Stream = { id: string; logStreamType: string; status: { type: string; reason?: string }; url?: string; datasetName?: string; siteLocation?: string; host?: string; hmacSecret?: string }
type Sort = { label: string; fields: Asked[]; body: (given: Record<string, string>) => object }

const some = (given: Record<string, string>) => Object.fromEntries(Object.entries(given).filter(([, v]) => v !== ""))
const KEY: Asked = { name: "apiKey", label: "API key", type: "password" }
const SORTS: Record<string, Sort> = {
  webhook: { label: "Webhook", fields: [{ name: "url", label: "Address", type: "url", placeholder: "https://" }, { name: "format", label: "Format", of: [{ value: "json", label: "JSON, a list in each request" }, { value: "jsonl", label: "JSONL, one event in each line" }] }], body: some },
  axiom: { label: "Axiom", fields: [KEY, { name: "datasetName", label: "Dataset" }], body: (g) => ({ ...some(g), attributes: [] }) },
  datadog: { label: "Datadog", fields: [{ name: "ddApiKey", label: "API key", type: "password" }, { name: "siteLocation", label: "Site", of: ["US1", "US3", "US5", "EU", "AP1", "AP2", "UK1", "US1_FED", "US2_FED"].map((x) => ({ value: x, label: x })) }, { name: "service", label: "Service", optional: true }], body: (g) => ({ ...some(g), ddTags: [] }) },
  sentry: { label: "Sentry, for errors", fields: [{ name: "dsn", label: "DSN" }], body: some },
  postHogLogs: { label: "PostHog logs", fields: [KEY, { name: "host", label: "Host", optional: true, placeholder: "https://us.i.posthog.com" }], body: some },
  postHogErrorTracking: { label: "PostHog errors", fields: [KEY, { name: "host", label: "Host", optional: true, placeholder: "https://us.i.posthog.com" }], body: some },
}

export function LogStreams() {
  const d = useDeployment()
  const all = useSWR([d.name, "log streams"], () => d.ask<Stream[]>("/api/v1/list_log_streams"), { refreshInterval: 10_000 })
  const add = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="sm"><Plus />Add a stream</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="flex min-w-52 flex-col">
        {Object.entries(SORTS).map(([sort, { label, fields, body }]) => (
          <Ask key={sort} trigger={<Button variant="ghost" size="sm" className="justify-start font-normal">{label}</Button>} title={`Send logs to ${label}`} fields={fields} action="Add" run={async (given) => { await d.ask("/api/v1/create_log_stream", { body: { logStreamType: sort, ...body(given) } }); await all.mutate() }} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return (
    <Page title="Log streams" about="Sends what functions log, and how they end, to a service that keeps it." actions={add}>
      {all.error ? <Failed error={all.error} /> : !all.data ? <Loading /> : all.data.length === 0 ? <Nothing title="No streams">Logs stay here for a while in any case.</Nothing> : (
        <Rows>
          {all.data.map((s) => (
            <Row key={s.id} icon={Radio} title={SORTS[s.logStreamType]?.label ?? s.logStreamType} about={<>{s.url ?? s.datasetName ?? s.siteLocation ?? s.host}{s.status.type === "failed" && <span className="text-destructive"> {s.status.reason}</span>}{s.hmacSecret && <> · signed with <span className="font-mono">{s.hmacSecret.slice(0, 4)}…</span></>}</>}>
              <Badge variant={s.status.type === "failed" ? "destructive" : s.status.type === "active" ? "default" : "secondary"}>{s.status.type === "active" ? "Works" : s.status.type === "failed" ? "Fails" : s.status.type === "deleting" ? "Going away" : "Being tried"}</Badge>
              <Confirm trigger={<Button size="sm" variant="ghost">Remove</Button>} title="Remove this stream?" action="Remove" run={async () => { await d.ask(`/api/v1/delete_log_stream/${s.id}`, { method: "POST" }); await all.mutate() }}>
                Nothing more is sent there.
              </Confirm>
            </Row>
          ))}
        </Rows>
      )}
    </Page>
  )
}
