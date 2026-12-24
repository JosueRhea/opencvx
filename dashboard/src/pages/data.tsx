import { ArrowDownWideNarrow, ArrowUpNarrowWide, Braces, Brackets, ChartColumn, CircleHelp, Clock, Eye, Funnel, Hash, KeyRound, ListFilter, MoreHorizontal, PencilLine, Plus, ToggleLeft, Trash2, Type, X, type LucideIcon } from "lucide-react"
import { useMemo, useState, type FormEvent, type ReactNode } from "react"
import { convexToJson, type Value } from "convex/values"
import { Navigate, useParams } from "react-router"
import { Empty, over, Panel, Plot, Share } from "@/components/charts"
import { Act, Confirm, CopyButton, Loading, More, Nothing, said } from "@/components/common"
import { hue } from "@/components/marks"
import { tableHref, useBench } from "@/components/workbench"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useComponent, useDeployment, useSystem, useSystemMutation, useSystemPages } from "@/lib/deployment"
import { ago, num, plural, show, when } from "@/lib/format"
import { STEP, sum, useRows, useTables } from "@/lib/metrics"
import { cn } from "@/lib/utils"
import { parse, parseObject } from "@/lib/value"

type Doc = Record<string, Value> & { _id: string; _creationTime: number }
type Clause = { id: string; field: string; op: string; value: Value | undefined; text: string }
type Schema = { active?: string }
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
  return { id: crypto.randomUUID(), field, op: OPS[op], value, text: `${field} ${op} ${typeof value === "string" ? value : show(value)}` }
}

const iconOf = (v: Value | undefined): LucideIcon => (typeof v === "number" || typeof v === "bigint" ? Hash : typeof v === "boolean" ? ToggleLeft : typeof v === "string" ? Type : Array.isArray(v) ? Brackets : v === undefined || v === null ? CircleHelp : Braces)
const isNumber = (v: Value | undefined) => typeof v === "number" || typeof v === "bigint"

/// A value for people: text without quotes, and what is not text a little apart. The editor shows it as it is.
function Cell({ v }: { v: Value | undefined }) {
  if (v === undefined) return <span className="text-muted-foreground/60" title="unset">–</span>
  if (v === "") return <span className="text-muted-foreground/60">empty text</span>
  if (typeof v === "string") return <>{v.slice(0, 200)}</>
  if (isNumber(v)) return <>{String(v)}</>
  return <span className="font-mono text-[11px] text-muted-foreground">{show(v).slice(0, 200)}</span>
}

const CHARTS = "charts of tables"

function Documents({ table, component, componentId }: { table: string; component: string; componentId: string | null }) {
  const d = useDeployment()
  const { inspect, looking, closeTab } = useBench()
  const [clauses, setClauses] = useState<Clause[]>([])
  const [text, setText] = useState("")
  const [wrong, setWrong] = useState("")
  const [order, setOrder] = useState<"asc" | "desc">("desc")
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [charts, setCharts] = useState(() => localStorage.getItem(CHARTS) !== "off" && innerWidth >= 768)
  const [clearing, setClearing] = useState(false)
  const [dropping, setDropping] = useState(false)
  // A value of every field that was seen so far. It stays when a filter leaves nothing.
  const [fields, setFields] = useState<Record<string, Value>>({})
  const size = useSystem<number>("tableSize", { tableName: table, componentId })
  const filters = useMemo(() => {
    if (clauses.length === 0 && order === "desc") return null
    const json = JSON.stringify({ order, clauses: clauses.map((c) => ({ id: c.id, field: c.field, op: c.op, enabled: true, value: c.value === undefined ? "__undefined__" : convexToJson(c.value) })) })
    return btoa(String.fromCharCode(...new TextEncoder().encode(json)))
  }, [clauses, order])
  const { rows, status, more } = useSystemPages<Doc | { filter: number; error: string }>("paginatedTableDocuments", { table, componentId, filters })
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
    setClauses([...clauses, c])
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
              <DropdownMenuItem onSelect={() => setOrder(order === "desc" ? "asc" : "desc")}>{order === "desc" ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}{order === "desc" ? "Oldest first" : "Newest first"}</DropdownMenuItem>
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
              <button type="button" aria-label={`Remove ${c.text}`} className="rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setClauses(clauses.filter((x) => x.id !== c.id))}><X className="size-3" /></button>
            </span>
          ))}
          <input aria-label="Filter" list="fields" value={text} onChange={(e) => { setText(e.target.value); setWrong("") }} onKeyDown={(e) => { if (e.key === "Backspace" && text === "") setClauses(clauses.slice(0, -1)) }} placeholder={clauses.length > 0 ? "and…" : `Filter, like ${example(fields)}`} className="min-w-40 flex-1 bg-transparent px-1.5 text-base outline-none placeholder:text-muted-foreground md:text-xs" />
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
                {columns.map((c) => <Head key={c} icon={iconOf(fields[c])} right={isNumber(fields[c])}>{c}</Head>)}
                <Head icon={Clock}>_creationTime</Head>
                <Head icon={KeyRound}>_id</Head>
              </tr>
            </thead>
            <tbody>
              {docs.map((r) => (
                <tr key={r._id} aria-selected={looking === r._id} onClick={() => edit(r)} className={cn("cursor-pointer border-b border-border/60 hover:bg-muted", (chosen.has(r._id) || looking === r._id) && "bg-accent hover:bg-accent")}>
                  <td className={cn(pad, "pl-3")} onClick={(e) => e.stopPropagation()}>
                    <Checkbox aria-label={`Choose ${r._id}`} checked={chosen.has(r._id)} onCheckedChange={(yes) => { const next = new Set(chosen); if (yes) next.add(r._id); else next.delete(r._id); setChosen(next) }} />
                  </td>
                  {columns.map((c) => <td key={c} className={cn(pad, "max-w-72 truncate", isNumber(fields[c]) && "text-right tabular-nums")}><Cell v={r[c]} /></td>)}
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

const Head = ({ icon: I, right, children }: { icon: LucideIcon; right?: boolean; children: ReactNode }) => <th className={cn("px-2.5 py-1.5 font-medium", right && "text-right")}><span className="inline-flex items-center gap-1.5"><I className="size-3.5 text-muted-foreground" aria-hidden />{children}</span></th>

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

function Editor({ doc, table, componentId, close }: { doc: Doc | "new"; table: string; componentId: string | null; close: () => void }) {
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

function About({ table, componentId }: { table: string; componentId: string | null }) {
  const schemas = useSystem<Schema>("getSchemas", { componentId })
  const indexes = useSystem<{ name: string; fields: string[] | { searchField?: string; vectorField?: string }; staged: boolean; backfill: { state: string } }[]>("indexes", { tableName: table, tableNamespace: componentId })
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
