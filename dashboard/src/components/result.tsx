// What a function or a query returned: documents as a table, and anything as it is written in JavaScript.
import { convexToJson, type Value } from "convex/values"
import { useState } from "react"
import { CopyButton } from "@/components/common"
import { Cell, isNumber, useOpenDocument } from "@/components/document"
import { Choose } from "@/components/runs"
import { plural, show } from "@/lib/format"
import { cn } from "@/lib/utils"

/// So many rows are drawn at first.
const SHOWN = 200

type Row = Record<string, Value>
const isRow = (v: Value): v is Row => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof ArrayBuffer)

export function Result({ value, componentId }: { value: Value; componentId: string | null }) {
  const rows = Array.isArray(value) && value.length > 0 && value.every(isRow) ? value : null
  const [how, setHow] = useState<"table" | "text">("table")
  const [most, setMost] = useState(SHOWN)
  const open = useOpenDocument(componentId)
  const names = rows ? [...new Set(rows.flatMap((r) => Object.keys(r)))] : []
  // People look for what is theirs, so what every document has comes last, as in the tables.
  const columns = [...names.filter((n) => !n.startsWith("_")), ...names.filter((n) => n.startsWith("_")).sort()]
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1">
        {rows ? <Choose label="How to show it" value={how} set={setHow} of={[["table", "Table"], ["text", "Text"]]} /> : null}
        <span className="text-xs text-muted-foreground tabular-nums">{Array.isArray(value) ? plural(value.length, "entry", "entries") : ""}</span>
        <span className="ml-auto"><CopyButton text={JSON.stringify(convexToJson(value), null, 2)} label="Copy as JSON" /></span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {rows && how === "table" ? (
          <table className="w-full border-collapse text-xs whitespace-nowrap">
            <thead className="sticky top-0 bg-background"><tr className="border-b text-left">{columns.map((c) => <th key={c} className={cn("px-2.5 py-1.5 font-medium", rows.some((r) => isNumber(r[c])) && c !== "_creationTime" && "text-right")}>{c}</th>)}</tr></thead>
            <tbody>
              {rows.slice(0, most).map((r, i) => (
                <tr key={i} className="border-b border-border/60 hover:bg-muted">
                  {columns.map((c) => <td key={c} className={cn("max-w-72 truncate px-2.5 py-1", isNumber(r[c]) && c !== "_creationTime" && "text-right tabular-nums")}>{c === "_creationTime" && typeof r[c] === "number" ? <span className="text-muted-foreground">{new Date(r[c]).toLocaleString()}</span> : <Cell v={r[c]} open={open} />}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        ) : <pre className="p-3 font-mono text-xs leading-5 whitespace-pre-wrap">{show(value, 2)}</pre>}
        {rows && how === "table" && rows.length > most && <button type="button" className="w-full p-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline" onClick={() => setMost(most + 5 * SHOWN)}>Show more</button>}
      </div>
    </>
  )
}
