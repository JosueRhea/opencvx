import { CalendarClock, DatabaseBackup, Download, HardDrive, MoreHorizontal, RotateCcw, Upload } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router"
import useSWR from "swr"
import { hue } from "@/components/marks"
import { Panel, Plot } from "@/components/charts"
import { Act, Ask, attempt, Confirm, Failed, Loading, Nothing, Page, Row, Rows, Section, Time } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { ApiError, read, useApi, type Deployment } from "@/lib/api"
import { lend, useDeployment, useSystem, type Open } from "@/lib/deployment"
import { bytes, when } from "@/lib/format"

type Backup = { id: string; includeStorage: boolean; requestedTime: number; state: "requested" | "inProgress" | "complete" | "failed" | "canceled"; expirationTime?: number; sizeBytes?: number; progressMessage?: string | null }
type Plan = { cronspec: string; expirationDeltaSecs: number; frequency?: "daily" | "weekly"; hourUtc?: number; minuteUtc?: number; dayOfWeek?: string; includeStorage: boolean; nextRun: number }
type Import = { _id: string; _creationTime: number; requestor: { type: string; sourceDeploymentName?: string; sourceRequestedTime?: bigint }; state: { state: string; message_to_confirm?: string | null; progress_message?: string; error_message?: string } }

const HOURS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, "0")}:00 UTC` }))
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
const capital = (s: string) => s[0].toUpperCase() + s.slice(1)

const day = (b: Backup) => new Date(b.requestedTime).toLocaleDateString(undefined, { day: "numeric", month: "short" })

export function Backups() {
  const d = useDeployment()
  const list = useSWR([d.name, "backups"], () => d.ask<{ backups: Backup[] }>("/api/v1/backups?limit=100"), { refreshInterval: (now) => (now?.backups.some((b) => b.state === "requested" || b.state === "inProgress") ? 1000 : 30_000) })
  const plan = useSWR([d.name, "backup plan"], () => d.ask<Plan | null>("/api/v1/backups/schedule"))
  const sized = (list.data?.backups ?? []).filter((b) => b.state === "complete" && b.sizeBytes !== undefined).sort((a, b) => a.requestedTime - b.requestedTime).slice(-30)
  const make = (includeStorage: boolean) =>
    attempt(async () => {
      await d.ask("/api/v1/backups/request", { body: { includeStorage } })
      await list.mutate()
    }, "A backup is being made.")
  return (
    <Page
      title="Backups"
      about="Each is a copy of all documents, and of the files if you want, at one moment."
      actions={
        <>
          <ImportFile />
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="sm"><DatabaseBackup />Back up now</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
              <DropdownMenuItem onSelect={() => make(true)}>With files</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => make(false)}>Only documents</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      <Restores />
      <Section
        title="Schedule"
        actions={
          <>
            {plan.data && <Act size="sm" variant="outline" run={async () => { await d.ask("/api/v1/backups/schedule", { method: "DELETE" }); await plan.mutate() }}>Turn off</Act>}
            <Ask
              trigger={<Button size="sm" variant="outline">{plan.data ? "Change" : "Turn on"}</Button>}
              title="Back up by itself"
              fields={[
                { name: "day", label: "How often", value: plan.data?.dayOfWeek ?? "daily", of: [{ value: "daily", label: "Every day" }, ...DAYS.map((x) => ({ value: x, label: `Every ${capital(x)}` }))] },
                { name: "hour", label: "At", value: String(plan.data?.hourUtc ?? 3), of: HOURS },
                { name: "keep", label: "Keep each for", value: String((plan.data?.expirationDeltaSecs ?? 604800) / 86400), of: [7, 14, 30].map((n) => ({ value: String(n), label: `${n} days` })) },
                { name: "files", label: "What", value: String(plan.data?.includeStorage ?? true), of: [{ value: "true", label: "Documents and files" }, { value: "false", label: "Only documents" }] },
              ]}
              action="Save"
              run={async ({ day, hour, keep, files }) => {
                await d.ask("/api/v1/backups/schedule", { method: "PUT", body: { ...(day === "daily" ? { frequency: "daily" } : { frequency: "weekly", dayOfWeek: day }), hourUtc: Number(hour), minuteUtc: 0, expirationDeltaSecs: Number(keep) * 86400, includeStorage: files === "true" } })
                await plan.mutate()
              }}
            />
          </>
        }
      >
        <Rows>
          {plan.error ? <Failed error={plan.error} /> : plan.data ? (
            <Row icon={CalendarClock} title={plan.data.frequency === "weekly" ? `Every ${capital(plan.data.dayOfWeek ?? "")}` : plan.data.frequency === "daily" ? "Every day" : <span className="font-mono">{plan.data.cronspec}</span>} about={`${plan.data.includeStorage ? "Documents and files" : "Only documents"}, kept for ${plan.data.expirationDeltaSecs / 86400} days`}>
              <span className="text-xs text-muted-foreground">Next {when(plan.data.nextRun)}</span>
            </Row>
          ) : (
            <Row icon={CalendarClock} title={plan.data === null ? "Off" : "…"} about="Nobody makes backups of this deployment unless you do." />
          )}
        </Rows>
      </Section>
      {sized.length > 1 && (
        <Panel icon={HardDrive} title="Size of the backups" value={bytes(sized.at(-1)!.sizeBytes!)} about={`The last ${sized.length}, the newest at the right`}>
          <Plot title="Size of the backups" show={bytes} ends={[day(sized[0]), day(sized.at(-1)!)]} data={sized.map((b) => ({ label: when(b.requestedTime), values: [b.sizeBytes!] }))} series={[{ name: "packed", color: hue("query") }]} />
        </Panel>
      )}
      <Section title="All backups">
        {list.error ? <Failed error={list.error} /> : !list.data ? <Loading /> : list.data.backups.length === 0 ? <Nothing title="No backups yet" /> : (
          <Rows>{list.data.backups.map((b) => <One key={b.id} b={b} again={() => list.mutate()} />)}</Rows>
        )}
      </Section>
    </Page>
  )
}

const PART = 8 * 1024 * 1024

/// Sends a backup file in parts, a few at a time, and makes an import of it that waits for a yes.
async function send(d: Open, file: File, signal: AbortSignal, sent: (bytes: number) => void) {
  const { uploadToken } = await d.ask<{ uploadToken: string }>("/api/import/start_upload", { method: "POST", signal })
  const partTokens: string[] = Array(Math.max(1, Math.ceil(file.size / PART)))
  let next = 0
  let done = 0
  const one = async (n: number) => {
    const raw = file.slice(n * PART, (n + 1) * PART)
    for (let tries = 1; ; tries++) {
      try {
        partTokens[n] = await d.ask<string>(`/api/import/upload_part?uploadToken=${encodeURIComponent(uploadToken)}&partNumber=${n + 1}`, { raw, signal })
        break
      } catch (e) {
        // A connection that broke, or a server that restarts, gets another chance. A refusal does not.
        if (signal.aborted || tries === 5 || (e instanceof ApiError && e.status < 500)) throw e
        await new Promise((r) => setTimeout(r, 1000 * tries))
      }
    }
    done += raw.size
    sent(done)
  }
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < partTokens.length) await one(next++) }))
  await d.ask("/api/import/finish_upload", { signal, body: { import: { format: "zip", mode: "replaceAll" }, uploadToken, partTokens } })
}

function ImportFile() {
  const d = useDeployment()
  const input = useRef<HTMLInputElement>(null)
  const stop = useRef<AbortController>(null)
  const [part, setPart] = useState<number>()
  useEffect(() => () => stop.current?.abort(), [])
  const start = async (file: File | undefined) => {
    if (!file) return
    const mine = (stop.current = new AbortController())
    setPart(0)
    await attempt(async () => {
      try {
        await send(d, file, mine.signal, (n) => setPart(n / file.size))
      } catch (e) {
        // One part that fails for good ends the others too.
        const canceled = mine.signal.aborted
        mine.abort()
        if (!canceled) throw e
      }
    })
    setPart(undefined)
  }
  return (
    <>
      <input ref={input} type="file" accept=".zip" aria-label="Backup file" hidden onChange={(e) => { void start(e.target.files?.[0]); e.target.value = "" }} />
      {part === undefined ? (
        <Button size="sm" variant="outline" onClick={() => input.current?.click()}><Upload />Import a file</Button>
      ) : (
        <>
          <span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums"><Spinner />Uploading, {Math.floor(part * 100)} %</span>
          <Button size="sm" variant="outline" onClick={() => stop.current?.abort()}>Cancel</Button>
        </>
      )}
    </>
  )
}

function One({ b, again }: { b: Backup; again: () => Promise<unknown> }) {
  const d = useDeployment()
  const go = useNavigate()
  const [removing, setRemoving] = useState(false)
  const all = useApi<Deployment[]>(`/v1/projects/${d.place.projectId}/list_deployments`).data ?? []
  const at = `/api/v1/backups/${b.id}`
  const going = b.state === "requested" || b.state === "inProgress"
  const download = () =>
    attempt(async () => {
      const { token } = await d.ask<{ token: string }>(`/api/export/zip/${b.id}/token`, { body: {} })
      location.assign(`${d.url}/api/export/zip/${b.id}?token=${token}`)
    })
  return (
    <Row
      icon={DatabaseBackup}
      title={when(b.requestedTime)}
      about={<>{b.includeStorage ? "Documents and files" : "Only documents"}{b.sizeBytes !== undefined && `, ${bytes(b.sizeBytes)}`}{b.expirationTime && b.state === "complete" && <>, kept until {when(b.expirationTime)}</>}</>}
    >
      {going ? (
        <>
          <span className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner />{b.progressMessage ?? "Waiting"}</span>
          <Act size="sm" variant="outline" run={async () => { await d.ask(`${at}/cancel`, { body: {} }); await again() }}>Cancel</Act>
        </>
      ) : b.state !== "complete" ? (
        <Badge variant={b.state === "failed" ? "destructive" : "secondary"}>{b.state === "failed" ? "Failed" : "Canceled"}</Badge>
      ) : (
        <>
          <Ask
            trigger={<Button size="sm" variant="outline">Restore</Button>}
            title="Restore this backup"
            about="It takes the place of everything in the deployment that you choose. Nothing happens until you have seen what changes, and said yes."
            fields={[{ name: "to", label: "Into", value: d.name, of: all.map((x) => ({ value: x.name, label: `${x.name} (${x.reference})` })) }]}
            action="Go on"
            run={async ({ to }) => {
              const lent = await lend(to)
              await read(await fetch(`${lent.url}/api/v1/backups/restore`, { method: "POST", headers: { authorization: `Convex ${lent.adminKey}`, "content-type": "application/json" }, body: JSON.stringify({ backupId: b.id, sourceDeploymentName: d.name }) }))
              if (to !== d.name) go(`/d/${to}/backups`)
            }}
          />
          <Button size="icon-sm" variant="ghost" aria-label="Download" title="Download" onClick={download}><Download /></Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More about this backup"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end"><DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>Delete</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>
          <Confirm open={removing} onOpenChange={setRemoving} title="Delete this backup?" action="Delete" run={async () => { await d.ask(at, { method: "DELETE" }); await again() }}>
            It is gone for good. The deployment itself does not change.
          </Confirm>
        </>
      )}
    </Row>
  )
}

/// Restores and imports that wait, run or ended a short while ago.
function Restores() {
  const d = useDeployment()
  const all = useSystem<Import[]>("snapshotImport:list") ?? []
  const [recent] = useState(() => Date.now() - 3_600_000)
  const now = all.filter((i) => ["waiting_for_confirmation", "in_progress", "uploaded", "uploading"].includes(i.state.state) || i._creationTime > recent).toSorted((a, b) => b._creationTime - a._creationTime).slice(0, 5)
  if (now.length === 0) return null
  return (
    <Section title="Restores and imports">
      <Rows>
        {now.map((i) => {
          const { state } = i.state
          return (
            <div key={i._id}>
              <Row
                icon={RotateCcw}
                title={i.requestor.type === "restore" ? `Restore of ${i.requestor.sourceDeploymentName}, ${when(Number(i.requestor.sourceRequestedTime))}` : "Import"}
                about={state === "failed" ? <span className="text-destructive">{i.state.error_message}</span> : (i.state.progress_message ?? <Time at={i._creationTime} />)}
              >
                {state === "waiting_for_confirmation" ? (
                  <>
                    <Act size="sm" variant="outline" run={() => d.ask("/api/cancel_import", { body: { importId: i._id } })}>Cancel</Act>
                    <Act size="sm" variant="destructive" run={() => d.ask("/api/perform_import", { body: { importId: i._id } })}>Replace the data</Act>
                  </>
                ) : (
                  <Badge variant={state === "completed" ? "default" : state === "failed" ? "destructive" : "secondary"}>{state === "completed" ? "Done" : state === "failed" ? "Failed" : state === "canceled" ? "Canceled" : <><Spinner />Running</>}</Badge>
                )}
              </Row>
              {state === "waiting_for_confirmation" && i.state.message_to_confirm && <pre className="overflow-auto px-4 pb-3 font-mono text-xs text-muted-foreground">{i.state.message_to_confirm.split("\n").filter((l) => !/npx convex import|has started/.test(l)).join("\n")}</pre>}
            </div>
          )
        })}
      </Rows>
    </Section>
  )
}
