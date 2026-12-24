import { Loading, More, Nothing, Page, Row, Rows, Time } from "@/components/common"
import { useMembers } from "@/lib/api"
import { useDeployment, useSystemPages } from "@/lib/deployment"

type Event = { _id: string; _creationTime: number; action: string; member_id: bigint | null; metadata: Record<string, unknown> | null }
type Diff = { added?: string[]; removed?: string[]; deleted?: string[]; updated?: string[] }
type Push = { component_diffs?: { component_diff: { moduleDiff?: Diff; cronDiff?: Diff; indexDiff?: { added_indexes?: { name: string }[]; removed_indexes?: { name: string }[] }; schemaDiff?: unknown } }[] }

const WORDS: Record<string, string> = {
  push_config: "Functions deployed", push_config_with_components: "Functions deployed", create_environment_variable: "Environment variable added", update_environment_variable: "Environment variable changed", delete_environment_variable: "Environment variable deleted", replace_environment_variable: "Environment variable renamed",
  build_indexes: "Indexes built", change_deployment_state: "Paused or resumed", snapshot_import: "Data imported", clear_tables: "Tables emptied", update_canonical_url: "Address changed", create_table: "Table created", delete_tables: "Tables deleted", add_documents: "Documents added", delete_documents: "Documents deleted", update_documents: "Documents changed", delete_files: "Files deleted", generate_upload_url: "File uploaded", cancel_scheduled_function: "Scheduled function canceled", cancel_all_scheduled_functions: "Scheduled functions canceled",
  create_integration: "Log stream added", update_integration: "Log stream changed", delete_integration: "Log stream deleted", request_export: "Backup made",
  pause_deployment: "Paused", unpause_deployment: "Goes on after a pause", download_export: "Backup downloaded",
  set_backup_schedule: "Backup schedule changed", delete_backup_schedule: "Backup schedule turned off",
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
  return (
    <Page title="History" about="Who deployed and what was changed by hand. A deploy changes the code and the schema, never the documents.">
      {status === "LoadingFirstPage" ? <Loading /> : rows.length === 0 ? <Nothing title="Nothing has happened yet" /> : (
        <Rows>
          {rows.map((e) => (
            <Row key={e._id} title={WORDS[e.action] ?? e.action.replaceAll("_", " ")} about={details(e)}>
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
