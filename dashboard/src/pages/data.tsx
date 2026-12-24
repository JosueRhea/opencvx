import { ArrowDown, ArrowDownWideNarrow, ArrowUp, ArrowUpNarrowWide, Braces, Brackets, ChartColumn, CircleHelp, Clock, Eye, Funnel, Hash, KeyRound, ListFilter, MoreHorizontal, PencilLine, Plus, ToggleLeft, Trash2, Type, X, type LucideIcon } from "lucide-react"
import { useMemo, useState, type FormEvent, type ReactNode } from "react"
import { convexToJson, type Value } from "convex/values"
import { Navigate, useParams, useSearchParams } from "react-router"
import { toast } from "sonner"
import { Empty, over, Panel, Plot, Share } from "@/components/charts"
import { Confirm, Loading, More, Nothing, said } from "@/components/common"
import { Cell, Editor, isNumber, useOpenDocument, type Doc } from "@/components/document"
import { hue } from "@/components/marks"
import { tableHref, useBench } from "@/components/workbench"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useComponent, useDeployment, useSystem, useSystemMutation, useSystemPages } from "@/lib/deployment"
import { ago, num, plural, show, when } from "@/lib/format"
import { STEP, sum, useRows, useTables } from "@/lib/metrics"
import { cn } from "@/lib/utils"
import { parse } from "@/lib/value"

/// A condition. Its `id` is what `readClause` reads as the same one, whatever is in the table, and stands in the address.
type Clause = { id: string; field: string; op: string; value: Value | undefined; text: string }
type Schema = { active?: string }
type Index = { name: string; fields: string[] | { searchField?: string; vectorField?: string }; staged: boolean; backfill: { state: string } }
type TableSchema = { tableName: string; indexes: { indexDescriptor: string; fields: string[] }[]; searchIndexes: { indexDescriptor: string; searchField: string }[]; vectorIndexes: { indexDescriptor: string; vectorField: string }[]; documentType: ValidatorJson | null }
type ValidatorJson = { type: string; value?: unknown; tableName?: string; keys?: ValidatorJson; values?: { fieldType: ValidatorJson } }

/// A validator as people write types.
function typeText(v: ValidatorJson | null | undefined): string {
  if (!v) return "any"
  switch (v.type) {
    case "id": return `Id<"${v.tableName}">`
    case "array": return `${typeText(v.value as ValidatorJson)}[]`
    case "union": return (v.value as ValidatorJson[]).map(typeText).join(" | ")
    case "literal": return JSON.stringify(v.value)
    case "object": return `{ ${Object.entries(v.value as Record<string, { fieldType: ValidatorJson; optional: boolean }>).map(([k, f]) => `${k}${f.optional ? "?" : ""}: ${typeText(f.fieldType)}`).join(", ")} }`
    case "record": return `Record<${typeText(v.keys)}, ${typeText(v.values?.fieldType)}>`
    case "bigint": return "int64"
    default: return v.type
  }
}

export function Data() {
  const { name = "", table } = useParams()
  const component = useComponent()
  const tables = useTables(component.id, component.ready)
  if (!tables) return <Loading />
  if (!table && tables.length > 0) return <Navigate to={tableHref(name, tables[0], component.path)} replace />
  if (!table || !tables.includes(table)) return <div className="flex flex-1 p-4"><Nothing title={table ? `There is no table ${table}` : "No tables yet"}>Tables come with the first document, with a schema, or with the plus beside “Tables”.</Nothing></div>
  return <Documents key={`${component.path} ${table}`} table={table} component={component.path} componentId={component.id} />
}

const OPS: Record<string, string> = { "=": "eq", "!=": "neq", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" }
/// Reads a condition such as `status = failed` or `total > 100`. Text needs no quotes. `like` is a value that the field
/// has somewhere: a whole number of 64 bits is never equal to an ordinary one, so it says which one is meant.
function readClause(text: string, like: Record<string, Value>): Clause | null {
  const m = /^\s*([\w$.]+)\s*(!=|>=|<=|=|>|<)\s*(.+?)\s*$/.exec(text)
  if (!m) return null
  const [, field, op, said] = m
  let value: Value | undefined
  if (said !== "undefined") {
    try {
      value = parse(said)
    } catch {
      value = said
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && typeof like[field] === "bigint") value = BigInt(value)
  }
  return { id: `${field} ${op} ${show(value)}`, field, op: OPS[op], value, text: `${field} ${op} ${typeof value === "string" ? value : show(value)}` }
}

const iconOf = (v: Value | undefined): LucideIcon => (typeof v === "number" || typeof v === "bigint" ? Hash : typeof v === "boolean" ? ToggleLeft : typeof v === "string" ? Type : Array.isArray(v) ? Brackets : v === undefined || v === null ? CircleHelp : Braces)
const CHARTS = "charts of tables"

function Documents({ table, component, componentId }: { table: string; component: string; componentId: string | null }) {
  const d = useDeployment()
  const { inspect, looking, closeTab } = useBench()
  // What is looked for and in which order is in the address, so it can be sent to somebody and survives a reload.
  const [search, setSearch] = useSearchParams()
  const clauses = useMemo(() => [...new Set(search.getAll("f"))].flatMap((t) => readClause(t, {}) ?? []), [search])
  const order = search.get("order") === "asc" ? "asc" : "desc", by = search.get("by") ?? ""
  // Two changes may come before the page is drawn again, so each begins with the address as it is by then.
  const put = (change: (to: URLSearchParams) => void) => { const to = new URLSearchParams(location.search); change(to); setSearch(to, { replace: true }) }
  const setClauses = (change: (all: string[]) => string[]) => put((to) => { const all = change(to.getAll("f")); to.delete("f"); for (const f of all) to.append("f", f) })
  const sort = (field: string, to: "asc" | "desc") => put((q) => { if (field) q.set("by", field); else q.delete("by"); if (to === "asc") q.set("order", to); else q.delete("order") })
  const [text, setText] = useState("")
  const [wrong, setWrong] = useState("")
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [charts, setCharts] = useState(() => localStorage.getItem(CHARTS) !== "off" && innerWidth >= 768)
  const [clearing, setClearing] = useState(false)
  const [dropping, setDropping] = useState(false)
  // A value of every field that was seen so far. It stays when a filter leaves nothing.
  const [fields, setFields] = useState<Record<string, Value>>({})
  const size = useSystem<number>("tableSize", { tableName: table, componentId })
  const indexes = useSystem<Index[]>("indexes", { tableName: table, tableNamespace: componentId })
  // Only an index has documents in the order of a field. Sorting what is loaded would look like all of them.
  const sortable = useMemo(() => new Map((indexes ?? []).filter((i) => Array.isArray(i.fields) && !i.staged && i.backfill.state === "done").reverse().map((i) => [(i.fields as string[])[0], i.name])), [indexes])
  const index = sortable.get(by)
  const filters = useMemo(() => {
    if (clauses.length === 0 && order === "desc" && !index) return null
    const json = JSON.stringify({ order, ...(index ? { index: { name: index, clauses: [] } } : {}), clauses: clauses.map((c) => ({ id: c.id, field: c.field, op: c.op, enabled: true, value: c.value === undefined ? undefined : convexToJson(c.value) })) })
    return btoa(String.fromCharCode(...new TextEncoder().encode(json)))
  }, [clauses, order, index])
  const { rows, status, more } = useSystemPages<Doc | { filter: number; error: string }>("paginatedTableDocuments", by && !indexes ? "skip" : { table, componentId, filters })
  const openDocument = useOpenDocument(componentId)
  const patch = useSystemMutation("patchDocumentsFields")
  const [changing, setChanging] = useState<{ id: string; field: string } | null>(null)
  const remove = useSystemMutation("deleteDocuments")
  const clear = useSystemMutation("clearTablePage")
  const fault = rows.find((r): r is { filter: number; error: string } => !("_id" in r))
  const docs = useMemo(() => rows.filter((r): r is Doc => "_id" in r), [rows])
  const fresh = docs.flatMap((r) => Object.entries(r)).filter(([k, v]) => !k.startsWith("_") && (!(k in fields) || (fields[k] === null && v !== null)))
  if (fresh.length > 0) setFields({ ...fields, ...Object.fromEntries(fresh.filter(([, v]) => v === null)), ...Object.fromEntries(fresh.filter(([, v]) => v !== null)) })
  const columns = Object.keys(fields)
  const add = (e: FormEvent) => {
    e.preventDefault()
    if (!text.trim()) return
    const c = readClause(text, fields)
    if (!c) return setWrong("Write a field, a comparison and a value, like status = failed or total > 100.")
    setWrong("")
    setText("")
    setClauses((all) => [...all, c.id])
  }
  const edit = (doc: Doc | "new") => inspect({ id: doc === "new" ? "new" : doc._id, title: doc === "new" ? `Add to ${table}` : `One of ${table}`, body: <Editor doc={doc} table={table} componentId={componentId} close={() => inspect(null)} /> })
  const schema = () => inspect({ id: "schema", title: `Schema of ${table}`, body: <About table={table} componentId={componentId} /> })
  const pad = "px-2.5 py-1"
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
        <h1 className="font-medium">{component && `${component}/`}{table}</h1>
        <span className="text-muted-foreground tabular-nums">{size !== undefined && plural(size, "document")}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {chosen.size > 0 && (
            <Confirm
              trigger={<Button size="sm" variant="destructive"><Trash2 />Delete {chosen.size}</Button>}
              title={`Delete ${plural(chosen.size, "document")}?`}
              action="Delete"
              run={async () => {
                await remove({ componentId, toDelete: [...chosen].map((id) => ({ id, tableName: table })) })
                setChosen(new Set())
              }}
            >
              They are gone for good{d.kind === "prod" ? ", and this is production" : ""}.
            </Confirm>
          )}
          <Button size="sm" variant="outline" aria-pressed={charts} onClick={() => { localStorage.setItem(CHARTS, charts ? "off" : "on"); setCharts(!charts) }}><ChartColumn />{charts ? "Hide charts" : "Charts"}</Button>
          <Button size="sm" variant="outline" onClick={schema}><Braces />Schema</Button>
          <Button size="sm" onClick={() => edit("new")}><Plus />Add document</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="More about this table"><MoreHorizontal /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onSelect={() => sort(by, order === "desc" ? "asc" : "desc")}>{order === "desc" ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}{index ? (order === "desc" ? "Smallest first" : "Largest first") : order === "desc" ? "Oldest first" : "Newest first"}</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setClearing(true)}><Trash2 />Delete all documents</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setDropping(true)}><Trash2 />Delete the table</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {charts && <Charts table={table} shared={component !== ""} docs={docs} fields={columns} filtered={clauses.length > 0} />}
      <form onSubmit={add} className="flex shrink-0 flex-col gap-1.5 border-b px-3 py-1.5">
        <div className="flex min-h-7 flex-wrap items-center gap-1.5 rounded-lg border border-input px-1.5 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30">
          <Funnel aria-hidden className="ml-1 size-3.5 shrink-0 text-muted-foreground" />
          {clauses.map((c) => (
            <span key={c.id} className="inline-flex max-w-full items-center gap-1 rounded-md bg-accent py-0.5 pr-0.5 pl-2 text-xs">
              <span className="truncate">{c.text}</span>
              <button type="button" aria-label={`Remove ${c.text}`} className="rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setClauses((all) => all.filter((f) => f !== c.id))}><X className="size-3" /></button>
            </span>
          ))}
          <input aria-label="Filter" list="fields" value={text} onChange={(e) => { setText(e.target.value); setWrong("") }} onKeyDown={(e) => { if (e.key === "Backspace" && text === "") setClauses((all) => all.slice(0, -1)) }} placeholder={clauses.length > 0 ? "and…" : `Filter, like ${example(fields)}`} className="min-w-40 flex-1 bg-transparent px-1.5 text-base outline-none placeholder:text-muted-foreground md:text-xs" />
          <datalist id="fields">{["_id", ...columns, "_creationTime"].map((c) => <option key={c} value={`${c} = `} />)}</datalist>
          {text.trim() && <Button type="submit" size="xs" variant="ghost"><ListFilter />Apply</Button>}
        </div>
        {(wrong || fault) && <p role="alert" className="text-destructive">{wrong || fault?.error}</p>}
      </form>
      <div className="flex min-h-64 flex-1 flex-col gap-3 overflow-auto pb-3">
        {status === "LoadingFirstPage" ? <Loading /> : docs.length === 0 ? (
          <div className="flex flex-1 p-4"><Nothing title={clauses.length > 0 ? "Nothing matches" : "This table is empty"} /></div>
        ) : (
          <table className="w-full border-collapse text-xs whitespace-nowrap">
            <thead className="sticky top-0 z-10 bg-background">
              <tr className="border-b text-left">
                <th className={cn(pad, "w-8 pl-3")}><Checkbox aria-label="Choose all" checked={chosen.size === 0 ? false : chosen.size === docs.length ? true : "indeterminate"} onCheckedChange={(yes) => setChosen(new Set(yes ? docs.map((r) => r._id) : []))} /></th>
                {columns.map((c) => <Head key={c} icon={iconOf(fields[c])} right={isNumber(fields[c])} sorted={by === c && index ? order : undefined} sort={sortable.has(c) ? () => sort(c, by === c && order === "asc" ? "desc" : "asc") : undefined}>{c}</Head>)}
                <Head icon={Clock} sorted={index ? undefined : order} sort={() => sort("", index || order === "asc" ? "desc" : "asc")}>_creationTime</Head>
                <Head icon={KeyRound}>_id</Head>
              </tr>
            </thead>
            <tbody>
              {docs.map((r) => (
                <tr key={r._id} aria-selected={looking === r._id} onClick={() => edit(r)} className={cn("cursor-pointer border-b border-border/60 hover:bg-muted", (chosen.has(r._id) || looking === r._id) && "bg-accent hover:bg-accent")}>
                  <td className={cn(pad, "pl-3")} onClick={(e) => e.stopPropagation()}>
                    <Checkbox aria-label={`Choose ${r._id}`} checked={chosen.has(r._id)} onCheckedChange={(yes) => { const next = new Set(chosen); if (yes) next.add(r._id); else next.delete(r._id); setChosen(next) }} />
                  </td>
                  {columns.map((c) => changing?.id === r._id && changing.field === c ? (
                    <td key={c} className="p-0" onClick={(e) => e.stopPropagation()}><Change old={r[c]} like={fields[c]} label={`${c} of ${r._id}`} close={() => setChanging(null)} save={async (v) => { await patch({ table, componentId, ids: [r._id], fields: { [c]: v } }) }} /></td>
                  ) : (
                    <td key={c} className={cn(pad, "group/cell relative max-w-72 truncate", isNumber(fields[c]) && "text-right tabular-nums")}>
                      <Cell v={r[c]} open={openDocument} />
                      <button type="button" tabIndex={-1} aria-label={`Change ${c} of ${r._id}`} title="Change it here" className={cn("absolute inset-y-0.5 hidden items-center rounded border bg-background px-1 text-muted-foreground shadow-xs group-hover/cell:flex hover:text-foreground", isNumber(fields[c]) ? "left-1" : "right-1")} onClick={(e) => { e.stopPropagation(); setChanging({ id: r._id, field: c }) }}><PencilLine className="size-3" /></button>
                    </td>
                  ))}
                  <td className={cn(pad, "text-muted-foreground")} title={when(r._creationTime)}>{ago(r._creationTime)}</td>
                  <td className={cn(pad, "font-mono text-[11px] text-muted-foreground")}><button type="button" aria-label={`Open ${r._id}`} className="outline-none focus-visible:underline" onClick={(e) => { e.stopPropagation(); edit(r) }}>{r._id.slice(0, 8)}…</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <More status={status} more={more} />
      </div>
      <Confirm open={clearing} onOpenChange={setClearing} title={`Delete all documents of ${table}?`} action="Delete all" type={table} done="The table is empty." run={async () => {
        let cursor: string | null = null
        for (;;) {
          const out = await clear({ componentId, tableName: table, cursor }) as { continueCursor: string; hasMore: boolean } | null
          if (!out?.hasMore) return
          cursor = out.continueCursor
        }
      }}>
        They are gone for good{d.kind === "prod" ? ", and this is production" : ""}. The table and its indexes stay.
      </Confirm>
      <Confirm open={dropping} onOpenChange={setDropping} title={`Delete the table ${table}?`} action="Delete the table" type={table} done="The table is deleted." run={async () => { await d.ask("/api/delete_tables", { body: { tableNames: [table], componentId } }); closeTab(tableHref(d.name, table, component)) }}>
        All of its documents go with it{d.kind === "prod" ? ", and this is production" : ""}.
      </Confirm>
    </>
  )
}

/// The head of a column. With `sort` a click puts the documents in the order of it.
function Head({ icon: I, right, sorted, sort, children }: { icon: LucideIcon; right?: boolean; sorted?: "asc" | "desc"; sort?: () => void; children: ReactNode }) {
  const what = <><I className="size-3.5 text-muted-foreground" aria-hidden />{children}{sorted === "asc" ? <ArrowUp className="size-3" aria-hidden /> : sorted === "desc" ? <ArrowDown className="size-3" aria-hidden /> : null}</>
  const look = "inline-flex items-center gap-1.5"
  return <th aria-sort={sorted && (sorted === "asc" ? "ascending" : "descending")} className={cn("px-2.5 py-1.5 font-medium", right && "text-right")}>{sort ? <button type="button" title="Put them in this order" className={cn(look, "rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")} onClick={sort}>{what}</button> : <span className={look}>{what}</span>}</th>
}

/// Changes one field where it stands. Text stays text, and needs no quotes. Everything else is written as in JavaScript.
function Change({ old, like, label, save, close }: { old: Value | undefined; like: Value | undefined; label: string; save: (v: Value) => Promise<void>; close: () => void }) {
  const words = typeof old === "string" || (old === undefined && typeof like === "string")
  const [text, setText] = useState(words ? ((old as string | undefined) ?? "") : old === undefined ? "" : show(old))
  const [busy, setBusy] = useState(false)
  const done = async () => {
    setBusy(true)
    try {
      let v: Value = text
      if (!words) {
        v = parse(text)
        if (typeof v === "number" && Number.isSafeInteger(v) && typeof (old ?? like) === "bigint") v = BigInt(v)
      }
      await save(v)
      close()
    } catch (e) {
      toast.error(said(e))
      setBusy(false)
    }
  }
  const field = { "aria-label": label, autoFocus: true, value: text, readOnly: busy, title: "Enter saves, Escape leaves it as it was", className: "w-full min-w-40 bg-background px-2.5 py-1 font-mono text-xs outline-2 outline-ring", onBlur: () => { if (!busy) close() } }
  // Text of many lines would lose them in a field of one.
  if (text.includes("\n")) return <textarea {...field} rows={Math.min(8, text.split("\n").length + 1)} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") close(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void done() }} title="⌘ Enter saves, Escape leaves it as it was" />
  return <input {...field} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") close(); if (e.key === "Enter") void done() }} />
}

/// A condition that somebody could write for these fields.
function example(fields: Record<string, Value>) {
  const text = Object.keys(fields).find((k) => typeof fields[k] === "string" && /^[\w -]{1,24}$/.test(fields[k])), n = Object.keys(fields).find((k) => isNumber(fields[k]))
  return text ? `${text} = ${String(fields[text])}` : n ? `${n} > 100` : "name = Ada"
}

/// How much a table is used, and what is in it as far as it is loaded. The server counts rows by the name of the table,
/// whichever component it is in.
function Charts({ table, shared, docs, fields, filtered }: { table: string; shared: boolean; docs: Doc[]; fields: string[]; filtered: boolean }) {
  const [picked, setPicked] = useState("")
  const got = useRows(useMemo(() => [table], [table])).data, used = got?.tables[0]
  // Fields with a few values that come again and again, such as a status, can be shown as parts of a whole.
  const parts = useMemo(() => {
    const out = new Map<string, [string, number][]>()
    for (const f of fields) {
      const by = new Map<string, number>()
      for (const r of docs) {
        const v = r[f]
        if (v !== undefined && (v === null || typeof v !== "object")) by.set(typeof v === "string" ? v || "empty text" : show(v), (by.get(typeof v === "string" ? v || "empty text" : show(v)) ?? 0) + 1)
      }
      if (by.size >= 2 && by.size <= 12 && by.size <= docs.length / 2) out.set(f, [...by])
    }
    // What people wrote to tell things apart is most often text, and the fewer the values the clearer the picture.
    return new Map([...out].sort(([a, x], [b, y]) => Number(typeof docs.find((r) => r[b] !== undefined)?.[b] === "string") - Number(typeof docs.find((r) => r[a] !== undefined)?.[a] === "string") || x.length - y.length))
  }, [docs, fields])
  const field = parts.has(picked) ? picked : [...parts.keys()][0]
  const of = shared ? `Of all tables called ${table}, in every component` : undefined
  return (
    <div className="grid shrink-0 gap-3 border-b p-3 md:grid-cols-3">
      <Panel icon={Eye} title="Rows read this hour" about={of} value={used && num(sum(used.read))}>{used && sum(used.read) ? <Plot className="h-14" title="Rows read" data={over(got!.from, STEP, [used.read])} series={[{ name: "read", color: hue("query") }]} /> : <Empty>{used ? "Nobody read it in the last hour." : "…"}</Empty>}</Panel>
      <Panel icon={PencilLine} title="Rows written this hour" about={of} value={used && num(sum(used.written))}>{used && sum(used.written) ? <Plot className="h-14" title="Rows written" data={over(got!.from, STEP, [used.written])} series={[{ name: "written", color: hue("mutation") }]} /> : <Empty>{used ? "Nobody wrote to it in the last hour." : "…"}</Empty>}</Panel>
      <Panel icon={ChartColumn} title={field ? `By ${field}` : "What is in it"}
        value={parts.size > 1 && (
          <Select value={field} onValueChange={setPicked}>
            <SelectTrigger size="sm" aria-label="Field to add up" className="-my-1 text-xs font-normal"><SelectValue /></SelectTrigger>
            <SelectContent>{[...parts.keys()].map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}</SelectContent>
          </Select>
        )}
        about={field && `The ${plural(docs.length, "document")} loaded below${filtered ? ", which match" : ""}`}>
        {field ? <Share of={parts.get(field)!} /> : <Empty>No field has a few values that repeat.</Empty>}
      </Panel>
    </div>
  )
}

function About({ table, componentId }: { table: string; componentId: string | null }) {
  const schemas = useSystem<Schema>("getSchemas", { componentId })
  const indexes = useSystem<Index[]>("indexes", { tableName: table, tableNamespace: componentId })
  if (!schemas || !indexes) return <Loading />
  const t = schemas.active ? (JSON.parse(schemas.active) as { tables: TableSchema[] }).tables.find((x) => x.tableName === table) : undefined
  const fields = t?.documentType?.type === "object" ? Object.entries(t.documentType.value as Record<string, { fieldType: ValidatorJson; optional: boolean }>) : null
  return (
    <div className="flex flex-col gap-6 p-3">
      <div className="flex flex-col gap-2">
        <h3 className="font-medium">Fields</h3>
        {fields ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 font-mono text-xs">
            {fields.map(([k, f]) => (
              <div key={k} className="contents">
                <dt>{k}{f.optional && <span className="text-muted-foreground">?</span>}</dt>
                <dd className="break-words text-muted-foreground">{typeText(f.fieldType)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-muted-foreground">{t ? typeText(t.documentType) : "The schema does not say anything about this table."}</p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="font-medium">Indexes</h3>
        {indexes.length === 0 ? <p className="text-muted-foreground">None but those by ID and by creation time.</p> : (
          <ul className="flex flex-col gap-2">
            {indexes.map((i) => (
              <li key={i.name} className="flex flex-wrap items-center gap-2 font-mono text-xs">
                <span>{i.name}</span>
                <span className="text-muted-foreground">{Array.isArray(i.fields) ? i.fields.join(", ") : (i.fields.searchField ?? i.fields.vectorField)}</span>
                {!Array.isArray(i.fields) && <Badge variant="secondary">{i.fields.searchField ? "Search" : "Vector"}</Badge>}
                {i.staged && <Badge variant="outline">Staged</Badge>}
                {i.backfill.state !== "done" && <Badge variant="outline">Being built</Badge>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
