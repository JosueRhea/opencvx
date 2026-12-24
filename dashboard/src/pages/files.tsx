import { File, FileAudio, FileCode, FileImage, FileText, FileVideo, HardDrive, Trash2, Upload, type LucideIcon } from "lucide-react"
import { useRef, useState } from "react"
import { Panel, Share } from "@/components/charts"
import { attempt, Confirm, CopyButton, Loading, More, Nothing, Page, Row, Rows, Time } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { read } from "@/lib/api"
import { bytes, plural } from "@/lib/format"
import { useComponent, useDeployment, useSystem, useSystemMutation, useSystemPages } from "@/lib/deployment"

type Stored = { _id: string; _creationTime: number; contentType?: string | null; sha256: string; size: number; url: string }

const iconOf = (type?: string | null): LucideIcon => (type?.startsWith("image/") ? FileImage : type?.startsWith("video/") ? FileVideo : type?.startsWith("audio/") ? FileAudio : /json|javascript|html|css|xml/.test(type ?? "") ? FileCode : /^text\/|pdf/.test(type ?? "") ? FileText : File)
/// How much space each kind of files takes.
function byKind(rows: Stored[]): [string, number][] {
  const by = new Map<string, number>()
  for (const f of rows) by.set(f.contentType ?? "no type", (by.get(f.contentType ?? "no type") ?? 0) + f.size)
  return [...by]
}

export function Files() {
  const d = useDeployment()
  const component = useComponent()
  const within = { componentId: component.id }
  const n = useSystem<number>("fileStorageV2:numFiles", component.ready ? within : "skip")
  const { rows, status, more } = useSystemPages<Stored>("fileStorageV2:fileMetadata", component.ready ? { ...within, filters: { order: "desc" } } : "skip")
  const place = useSystemMutation("fileStorageV2:generateUploadUrl")
  const remove = useSystemMutation("fileStorageV2:deleteFile")
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    setBusy(true)
    await attempt(async () => {
      for (const file of files) {
        // The address may be a domain of the app's own. This page may only speak to the name that the deployment always has.
        const to = new URL((await place(within)) as unknown as string)
        await read(await fetch(d.url + to.pathname + to.search, { method: "POST", headers: file.type ? { "content-type": file.type } : {}, body: file }))
      }
    }, files.length === 1 ? "The file is here." : `${files.length} files are here.`)
    setBusy(false)
  }
  return (
    <Page
      title="Files"
      about={n === undefined ? undefined : `${plural(n, "file")} in the storage of ${component.path ? `the component ${component.path}` : "this app"}`}
      actions={
        <>
          <input ref={input} type="file" multiple hidden onChange={(e) => { void upload(e.target.files); e.target.value = "" }} />
          <Button size="sm" disabled={busy} onClick={() => input.current?.click()}>{busy ? <Spinner /> : <Upload />}Upload</Button>
        </>
      }
    >
      {rows.length > 1 && <Panel icon={HardDrive} title="What kinds of files" value={bytes(rows.reduce((a, f) => a + f.size, 0))} about={`By size, of the ${rows.length} loaded below`}><Share show={bytes} of={byKind(rows)} /></Panel>}
      {status === "LoadingFirstPage" ? <Loading /> : rows.length === 0 ? <Nothing title="No files yet" /> : (
        <Rows>
          {rows.map((f) => (
            <Row key={f._id} icon={iconOf(f.contentType)} title={<a href={f.url} target="_blank" rel="noreferrer" className="font-mono text-xs break-all underline-offset-4 hover:underline">{f._id}</a>} about={<>{f.contentType ?? "no type"} · {bytes(f.size)} · <Time at={f._creationTime} /></>}>
              <CopyButton text={f._id} label="Copy the ID" />
              <Confirm trigger={<Button size="icon-sm" variant="ghost" aria-label={`Delete ${f._id}`}><Trash2 /></Button>} title="Delete this file?" action="Delete" run={() => remove({ ...within, storageId: f._id })}>
                Documents that name it keep an ID that leads nowhere.
              </Confirm>
            </Row>
          ))}
        </Rows>
      )}
      <More status={status} more={more} />
    </Page>
  )
}
