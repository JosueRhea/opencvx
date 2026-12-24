// Documents and the values in them, wherever they are shown.
import { Trash2 } from "lucide-react"
import { useState } from "react"
import type { Value } from "convex/values"
import { Act, Confirm, CopyButton, Loading, Nothing, said } from "@/components/common"
import { useBench } from "@/components/workbench"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useSystem, useSystemMutation } from "@/lib/deployment"
import { ago, show, when } from "@/lib/format"
import { isId, tableNumber } from "@/lib/ids"
import { parse, parseObject } from "@/lib/value"

export type Doc = Record<string, Value> & { _id: string; _creationTime: number }
export const isNumber = (v: Value | undefined) => typeof v === "number" || typeof v === "bigint"

/// A value for people: text without quotes, and what is not text a little apart. The editor shows it as it is.
export function Cell({ v, open }: { v: Value | undefined; open?: (id: string) => void }) {
  if (v === undefined) return <span className="text-muted-foreground/60" title="unset">–</span>
  if (v === "") return <span className="text-muted-foreground/60">empty text</span>
  if (open && isId(v)) return <button type="button" title="Open this document" className="font-mono text-[11px] underline decoration-muted-foreground/50 underline-offset-2 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={(e) => { e.stopPropagation(); open(v) }}>{v.slice(0, 8)}…</button>
  if (typeof v === "string") return <>{v.slice(0, 200)}</>
  if (isNumber(v)) return <>{String(v)}</>
  return <span className="font-mono text-[11px] text-muted-foreground">{show(v).slice(0, 200)}</span>
}

/// Opens a document in the panel at the right, whichever table it is in.
export function useOpenDocument(componentId: string | null) {
  const { inspect } = useBench()
  return (id: string) => inspect({ id, title: "Document", body: <Found key={id} id={id} componentId={componentId} close={() => inspect(null)} /> })
}

function Found({ id, componentId, close }: { id: string; componentId: string | null; close: () => void }) {
  const doc = useSystem<Doc | null>("getById", { id, componentId })
  const tables = useSystem<Record<string, string>>("getTableMapping", { componentId })
  if (doc === undefined || !tables) return <Loading />
  if (doc === null) return <div className="flex flex-1 p-3"><Nothing title="There is no such document">It was deleted, or this only looks like the ID of one.</Nothing></div>
  const table = tables[tableNumber(id)]
  // Files and scheduled functions are not changed by hand.
  if (!table || table.startsWith("_")) return <pre className="overflow-auto p-3 font-mono text-xs leading-5 whitespace-pre-wrap">{show(doc, 2)}</pre>
  return <><p className="px-3 pt-3 text-xs text-muted-foreground">In the table <span className="font-medium text-foreground">{table}</span></p><Editor doc={doc} table={table} componentId={componentId} close={close} /></>
}

export function Editor({ doc, table, componentId, close }: { doc: Doc | "new"; table: string; componentId: string | null; close: () => void }) {
  const fresh = doc === "new"
  const [text, setText] = useState(() => {
    if (fresh) return "{\n  \n}"
    return show(Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "_id" && k !== "_creationTime")), 2)
  })
  const [error, setError] = useState("")
  const add = useSystemMutation("addDocument")
  const replace = useSystemMutation("replaceDocument")
  const remove = useSystemMutation("deleteDocuments")
  const save = async () => {
    setError("")
    try {
      const value = fresh ? parse(text) : parseObject(text)
      if (fresh) await add({ table, componentId, documents: Array.isArray(value) ? value : [value] })
      else await replace({ id: doc._id, document: value, componentId })
      close()
    } catch (e) {
      setError(said(e))
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
      {fresh ? <p className="text-xs text-muted-foreground">One document, or a list of them in [ ].</p> : (
        <div className="flex items-center gap-1 text-xs text-muted-foreground"><span className="min-w-0 truncate font-mono">{doc._id}</span><CopyButton text={doc._id} label="Copy the ID" /><span className="ml-auto shrink-0" title={when(doc._creationTime)}>made {ago(doc._creationTime)}</span></div>
      )}
      <Textarea aria-label="Document" autoFocus={fresh} spellCheck={false} className="min-h-40 flex-1 resize-none font-mono text-xs leading-5 md:text-xs" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save() }} />
      {error && <p role="alert" className="max-h-32 shrink-0 overflow-auto whitespace-pre-wrap text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">Written as in JavaScript: 36 is a number and 36n a whole one of 64 bits.</p>
      <div className="flex items-center gap-2">
        <Act size="sm" run={save}>Save</Act>
        <Button size="sm" variant="outline" onClick={close}>Cancel</Button>
        {!fresh && (
          <Confirm trigger={<Button size="sm" variant="ghost" className="ml-auto text-destructive"><Trash2 />Delete</Button>} title="Delete this document?" action="Delete" run={async () => { await remove({ componentId, toDelete: [{ id: doc._id, tableName: table }] }); close() }}>
            It is gone for good.
          </Confirm>
        )}
      </div>
    </div>
  )
}
