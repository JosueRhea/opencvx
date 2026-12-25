import { Archive, Clock, CloudUpload, Database, FileStack, History as Past, KeyRound, Power, Radio, type LucideIcon } from "lucide-react"
import { useMemo } from "react"
import { Panel, Plot } from "@/components/charts"
import { Loading, More, Nothing, Page, Row, Rows, Time } from "@/components/common"
import { hue } from "@/components/marks"
import { useMembers } from "@/lib/api"
import { useDeployment, useSystemPages } from "@/lib/deployment"

type Event = { _id: string; _creationTime: number; action: string; member_id: bigint | null; metadata: Record<string, unknown> | null }
type Diff = { added?: string[]; removed?: string[]; deleted?: string[]; updated?: string[] }
type Push = { component_diffs?: { component_diff: { moduleDiff?: Diff; cronDiff?: Diff; indexDiff?: { added_indexes?: { name: string }[]; removed_indexes?: { name: string }[] }; schemaDiff?: unknown } }[] }

const WORDS: Record<string, string> = {
  push_config: "Functions deployed", push_config_with_components: "Functions deployed", create_environment_variable: "Environment variable added", update_environment_variable: "Environment variable changed", delete_environment_variable: "Environment variable deleted", replace_environment_variable: "Environment variable renamed",
  build_indexes: "Indexes built", change_deployment_state: "Paused or resumed", snapshot_import: "Data imported", clear_tables: "Tables emptied", update_canonical_url: "Address changed", create_table: "Table created", delete_tables: "Tables deleted", add_documents: "Documents added", delete_documents: "Documents deleted", update_documents: "Documents changed", delete_files: "Files deleted", generate_upload_url: "File uploaded", cancel_scheduled_function: "Scheduled function canceled", cancel_all_scheduled_functions: "Scheduled functions canceled",
  create_integration: "Log stream added", update_integration: "Log stream changed", delete_integration: "Log stream deleted", request_export: "Backup made",
  pause_deployment: "Paused", unpause_deployment: "Goes on after a pause", update_reuse_context: "Loaded code: kept or not", download_export: "Backup downloaded",
  set_backup_schedule: "Backup schedule changed", delete_backup_schedule: "Backup schedule turned off",
}

const ICONS: [RegExp, LucideIcon][] = [[/^push_config/, CloudUpload], [/environment_variable/, KeyRound], [/export|import|backup/, Archive], [/integration/, Radio], [/pause|state/, Power], [/schedule/, Clock], [/file|upload/, FileStack], [/table|document|index/, Database]]
const iconOf = (action: string) => ICONS.find(([r]) => r.test(action))?.[1] ?? Past

const DAY = 86_400_000
/// How many of the events fell on each of the last days, as far back as they are loaded, two weeks at most.
function daily(rows: Event[], complete: boolean) {
  const start = (at: number) => new Date(at).setHours(0, 0, 0, 0), by = new Map<number, number>()
  for (const e of rows) by.set(start(e._creationTime), (by.get(start(e._creationTime)) ?? 0) + 1)
  const today = start(rows[0]?._creationTime ?? 0), first = start(rows.at(-1)?._creationTime ?? 0), out = []
  // Of the oldest day there may be more than is loaded. A day is not always 24 hours long, so its noon is asked.
  for (let i = 13; i >= 0; i--) {
    const at = start(today + DAY / 2 - i * DAY)
    if (complete ? at >= first : at > first) out.push({ label: new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" }), values: [by.get(at) ?? 0] })
  }
  return out
}

/// What changed, in a line.
function details(e: Event) {
  const m = e.metadata ?? {}
  const diffs = (m as Push).component_diffs
  if (diffs) {
    const said: string[] = []
    for (const { component_diff: x } of diffs) {
      const say = (what: string, d?: Diff) => {
        for (const [word, names] of [["added", d?.added], ["changed", d?.updated], ["removed", d?.removed ?? d?.deleted]] as const) if (names?.length) said.push(`${what} ${word}: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ` and ${names.length - 8} more` : ""}`)
      }
      say("modules", x.moduleDiff)
      say("crons", x.cronDiff)
      say("indexes", { added: x.indexDiff?.added_indexes?.map((i) => i.name), removed: x.indexDiff?.removed_indexes?.map((i) => i.name) })
      if (x.schemaDiff) said.push("the schema changed")
    }
    return said.join(". ") || "The code of some functions"
  }
  return Object.entries(m)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k.replaceAll("_", " ")}: ${typeof v === "string" ? v : JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? String(x) : x))}`)
    .join(", ")
    .slice(0, 400)
}

export function History() {
  const d = useDeployment()
  const { rows, status, more } = useSystemPages<Event>("paginatedDeploymentEvents", { filters: { minDate: 0 } })
  const members = useMembers(d.place.teamId).data?.items ?? []
  const days = useMemo(() => daily(rows, status === "Exhausted"), [rows, status])
  return (
    <Page title="History" about="Who deployed and what was changed by hand. A deploy changes the code and the schema, never the documents.">
      {days.length > 1 && (
        <Panel icon={Past} title="Changes a day">
          <Plot title="Changes a day" ends={[days[0].label, days.at(-1)!.label]} data={days} series={[{ name: "changes", color: hue("action") }]} />
        </Panel>
      )}
      {status === "LoadingFirstPage" ? <Loading /> : rows.length === 0 ? <Nothing title="Nothing has happened yet" /> : (
        <Rows>
          {rows.map((e) => (
            <Row key={e._id} icon={iconOf(e.action)} title={WORDS[e.action] ?? e.action.replaceAll("_", " ")} about={details(e)}>
              <div className="text-right text-xs text-muted-foreground">
                <div>{members.find((m) => BigInt(m.id) === e.member_id)?.email}</div>
                <Time at={e._creationTime} />
              </div>
            </Row>
          ))}
        </Rows>
      )}
      <More status={status} more={more} />
    </Page>
  )
}
