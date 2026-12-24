import { ArrowDownWideNarrow, ArrowUpNarrowWide, ListFilter, MoreHorizontal, Plus, Table2, X } from "lucide-react"
import { useMemo, useState } from "react"
import { convexToJson, type Value } from "convex/values"
import { useNavigate, useParams } from "react-router"
import { Act, Ask, ComponentPicker, Confirm, Loading, More, Nothing, said } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"
import { useComponent, useDeployment, useSystem, useSystemMutation, useSystemPages } from "@/lib/deployment"
import { show, when } from "@/lib/format"
import { parse, parseObject } from "@/lib/value"

type Doc = Record<string, Value> & { _id: string; _creationTime: number }
type Clause = { id: string; field: string; op: string; value: string }
type Schema = { active?: string }
type TableSchema = { tableName: string; indexes: { indexDescriptor: string; fields: string[] }[]; searchIndexes: { indexDescriptor: string; searchField: string }[]; vectorIndexes: { indexDescriptor: string; vectorField: string }[]; documentType: ValidatorJson | null }
type ValidatorJson = { type: string; value?: unknown; tableName?: string; keys?: ValidatorJson; values?: { fieldType: ValidatorJson } }

const OPS = [["eq", "is"], ["neq", "is not"], ["gt", "is more than"], ["gte", "is at least"], ["lt", "is less than"], ["lte", "is at most"]]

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
  const go = useNavigate()
  const mapping = useSystem<Record<string, string>>("getTableMapping", component.ready ? { componentId: component.id } : "skip")
  const create = useSystemMutation("createTable")
  const tables = useMemo(() => Object.values(mapping ?? {}).filter((t) => !t.startsWith("_")).sort(), [mapping])
  const q = component.path ? `?component=${encodeURIComponent(component.path)}` : ""
  if (!mapping) return <Loading />
  const now = table ?? tables[0]
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <nav aria-label="Tables" className="flex max-h-48 shrink-0 flex-col border-b md:max-h-none md:w-56 md:border-r md:border-b-0">
        <div className="flex items-center justify-between gap-2 p-3">
          <h1 className="text-sm font-medium">Tables</h1>
          <Ask
            trigger={<Button size="icon-sm" variant="ghost" aria-label="New table"><Plus /></Button>}
            title="New table"
            fields={[{ name: "table", label: "Name", placeholder: "messages" }]}
            action="Create"
            run={async ({ table }) => {
              await create({ table, componentId: component.id })
              go(`/d/${name}/data/${table}${q}`)
            }}
          />
        </div>
        <div className="px-3 empty:hidden">
          <ComponentPicker {...component} choose={(path) => go(`/d/${name}/data${path ? `?component=${encodeURIComponent(path)}` : ""}`)} />
        </div>
        <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto p-2">
          {tables.map((t) => (
            <li key={t}>
              <Button variant={t === now ? "secondary" : "ghost"} size="sm" className="w-full justify-start font-normal" aria-current={t === now ? "page" : undefined} onClick={() => go(`/d/${name}/data/${t}${q}`)}>
                <Table2 className="text-muted-foreground" />
                <span className="truncate">{t}</span>
              </Button>
            </li>
          ))}
        </ul>
      </nav>
      {now && tables.includes(now) ? (
        <Documents key={`${component.path} ${now}`} table={now} componentId={component.id} leave={() => go(`/d/${name}/data${q}`)} />
      ) : (
        <div className="flex flex-1 p-4">
          <Nothing title={table ? `There is no table ${table}` : "No tables yet"}>Tables come with the first document, with a schema, or with the button here.</Nothing>
        </div>
      )}
    </div>
  )
}

function Documents({ table, componentId, leave }: { table: string; componentId: string | null; leave: () => void }) {
  const d = useDeployment()
  const [clauses, setClauses] = useState<Clause[]>([])
  const [applied, setApplied] = useState<Clause[]>([])
  const [filtering, setFiltering] = useState(false)
  const [wrong, setWrong] = useState("")
  const [order, setOrder] = useState<"asc" | "desc">("desc")
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState<Doc | "new" | null>(null)
  const [about, setAbout] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [dropping, setDropping] = useState(false)
  const size = useSystem<number>("tableSize", { tableName: table, componentId })
  const filters = useMemo(() => {
    if (applied.length === 0 && order === "desc") return null
    const text = JSON.stringify({ order, clauses: applied.map((c) => ({ id: c.id, field: c.field, op: c.op, enabled: true, value: c.value.trim() === "undefined" ? "__undefined__" : convexToJson(parse(c.value)) })) })
    return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
  }, [applied, order])
  const { rows, status, more } = useSystemPages<Doc | { filter: number; error: string }>("paginatedTableDocuments", { table, componentId, filters })
  const remove = useSystemMutation("deleteDocuments")
  const clear = useSystemMutation("clearTablePage")
  const fault = rows.find((r): r is { filter: number; error: string } => !("_id" in r))
  const docs = rows.filter((r): r is Doc => "_id" in r)
  const columns = useMemo(() => {
    const seen = new Set<string>()
    for (const r of docs) for (const k of Object.keys(r)) if (k !== "_id" && k !== "_creationTime") seen.add(k)
    return ["_id", ...seen, "_creationTime"]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])
  const apply = () => {
    try {
      for (const c of clauses) if (c.value.trim() !== "undefined") parse(c.value)
      setWrong("")
      setApplied(clauses.filter((c) => c.field !== ""))
    } catch (e) {
      setWrong(`${said(e)}. Write text in quotes, like "Ada".`)
    }
  }
  const change = (id: string, to: Partial<Clause>) => setClauses(clauses.map((c) => (c.id === id ? { ...c, ...to } : c)))
  const add = () => setClauses([...clauses, { id: crypto.randomUUID(), field: columns[1] ?? "_id", op: "eq", value: "" }])
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <h2 className="font-medium">{table}</h2>
        <span className="text-sm text-muted-foreground tabular-nums">{size === undefined ? "" : `${size.toLocaleString()} ${size === 1 ? "document" : "documents"}`}</span>
        <div className="ml-auto flex items-center gap-2">
          {chosen.size > 0 && (
            <Confirm
              trigger={<Button size="sm" variant="destructive">Delete {chosen.size}</Button>}
              title={`Delete ${chosen.size} ${chosen.size === 1 ? "document" : "documents"}?`}
              action="Delete"
              run={async () => {
                await remove({ componentId, toDelete: [...chosen].map((id) => ({ id, tableName: table })) })
                setChosen(new Set())
              }}
            >
              They are gone for good{d.kind === "prod" ? ", and this is production" : ""}.
            </Confirm>
          )}
          <Button size="icon-sm" variant="ghost" aria-label={order === "desc" ? "Newest first" : "Oldest first"} title={order === "desc" ? "Newest first" : "Oldest first"} onClick={() => setOrder(order === "desc" ? "asc" : "desc")}>
            {order === "desc" ? <ArrowDownWideNarrow /> : <ArrowUpNarrowWide />}
          </Button>
          <Button size="sm" variant={applied.length > 0 ? "secondary" : "outline"} onClick={() => { setFiltering(!filtering); if (!filtering && clauses.length === 0) add() }}>
            <ListFilter />
            Filter{applied.length > 0 && ` (${applied.length})`}
          </Button>
          <Button size="sm" onClick={() => setOpen("new")}>
            <Plus />
            Add
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="More about this table"><MoreHorizontal /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onSelect={() => setAbout(true)}>Schema and indexes</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setClearing(true)}>Delete all documents</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setDropping(true)}>Delete the table</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {filtering && (
        <form className="flex flex-col gap-2 border-b bg-muted/30 p-3" onSubmit={(e) => { e.preventDefault(); apply() }}>
          {clauses.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2">
              <Input list="fields" aria-label="Field" className="w-40 font-mono text-xs" value={c.field} onChange={(e) => change(c.id, { field: e.target.value })} />
              <Select value={c.op} onValueChange={(op) => change(c.id, { op })}>
                <SelectTrigger aria-label="Comparison" className="w-36"><SelectValue /></SelectTrigger>
                <SelectContent>{OPS.map(([op, word]) => <SelectItem key={op} value={op}>{word}</SelectItem>)}</SelectContent>
              </Select>
              <Input aria-label="Value" placeholder='"Ada", 36, true, undefined' className="min-w-40 flex-1 font-mono text-xs" value={c.value} onChange={(e) => change(c.id, { value: e.target.value })} />
              <Button type="button" size="icon-sm" variant="ghost" aria-label="Remove this condition" onClick={() => { const left = clauses.filter((x) => x.id !== c.id); setClauses(left); if (left.length === 0) { setApplied([]); setFiltering(false) } }}><X /></Button>
            </div>
          ))}
          <datalist id="fields">{columns.map((c) => <option key={c} value={c} />)}</datalist>
          {(wrong || fault) && <p role="alert" className="text-sm text-destructive">{wrong || fault?.error}</p>}
          <div className="flex gap-2">
            <Button type="submit" size="sm">Apply</Button>
            <Button type="button" size="sm" variant="outline" onClick={add}>Add a condition</Button>
          </div>
        </form>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto">
        {status === "LoadingFirstPage" ? <Loading /> : docs.length === 0 ? (
          <div className="flex flex-1 p-4"><Nothing title={applied.length > 0 ? "Nothing matches" : "This table is empty"} /></div>
        ) : (
          <Table className="font-mono text-xs">
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow>
                <TableHead className="w-8 pl-3">
                  <Checkbox aria-label="Choose all" checked={chosen.size === 0 ? false : chosen.size === docs.length ? true : "indeterminate"} onCheckedChange={(yes) => setChosen(new Set(yes ? docs.map((r) => r._id) : []))} />
                </TableHead>
                {columns.map((c) => <TableHead key={c} className="font-mono text-xs">{c}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {docs.map((r) => (
                <TableRow key={r._id} data-state={chosen.has(r._id) ? "selected" : undefined} className="cursor-pointer" onClick={() => setOpen(r)}>
                  <TableCell className="pl-3" onClick={(e) => e.stopPropagation()}>
                    <Checkbox aria-label={`Choose ${r._id}`} checked={chosen.has(r._id)} onCheckedChange={(yes) => { const next = new Set(chosen); if (yes) next.add(r._id); else next.delete(r._id); setChosen(next) }} />
                  </TableCell>
                  {columns.map((c, i) => (
                    <TableCell key={c} className="max-w-72 truncate">
                      {i === 0 ? <button type="button" className="outline-none focus-visible:underline" onClick={() => setOpen(r)}>{r._id.slice(0, 8)}…</button> : c === "_creationTime" ? <span className="text-muted-foreground">{when(r._creationTime)}</span> : r[c] === undefined ? <span className="text-muted-foreground/60">unset</span> : show(r[c]).slice(0, 200)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <More status={status} more={more} />
      </div>
      {open && <Editor key={open === "new" ? "new" : open._id} doc={open} table={table} componentId={componentId} close={() => setOpen(null)} />}
      <Sheet open={about} onOpenChange={setAbout}>
        <SheetContent className="w-full overflow-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{table}</SheetTitle>
            <SheetDescription>What the schema says, and the indexes that there are.</SheetDescription>
          </SheetHeader>
          {about && <About table={table} componentId={componentId} />}
        </SheetContent>
      </Sheet>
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
      <Confirm open={dropping} onOpenChange={setDropping} title={`Delete the table ${table}?`} action="Delete the table" type={table} done="The table is deleted." run={async () => { await d.ask("/api/delete_tables", { body: { tableNames: [table], componentId } }); leave() }}>
        All of its documents go with it{d.kind === "prod" ? ", and this is production" : ""}.
      </Confirm>
    </section>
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
    <Sheet open onOpenChange={(to) => to || close()}>
      <SheetContent className="w-full sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className={fresh ? "" : "font-mono text-sm break-all"}>{fresh ? `Add to ${table}` : doc._id}</SheetTitle>
          <SheetDescription>{fresh ? "One document, or a list of them in [ ]." : `Made ${when(doc._creationTime)}`}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-2 px-4">
          <Textarea aria-label="Document" spellCheck={false} className="min-h-0 flex-1 resize-none font-mono text-xs leading-5" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save() }} />
          {error && <p role="alert" className="max-h-32 overflow-auto text-sm whitespace-pre-wrap text-destructive">{error}</p>}
          <p className="text-xs text-muted-foreground">Written as in JavaScript: 36 is a number and 36n a whole one of 64 bits.</p>
        </div>
        <SheetFooter className="flex-row">
          <Act run={save}>Save</Act>
          <Button variant="outline" onClick={close}>Cancel</Button>
          {!fresh && (
            <Confirm trigger={<Button variant="ghost" className="ml-auto text-destructive">Delete</Button>} title="Delete this document?" action="Delete" run={async () => { await remove({ componentId, toDelete: [{ id: doc._id, tableName: table }] }); close() }}>
              It is gone for good.
            </Confirm>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}

function About({ table, componentId }: { table: string; componentId: string | null }) {
  const schemas = useSystem<Schema>("getSchemas", { componentId })
  const indexes = useSystem<{ name: string; fields: string[] | { searchField?: string; vectorField?: string }; staged: boolean; backfill: { state: string } }[]>("indexes", { tableName: table, tableNamespace: componentId })
  if (!schemas || !indexes) return <Loading />
  const t = schemas.active ? (JSON.parse(schemas.active) as { tables: TableSchema[] }).tables.find((x) => x.tableName === table) : undefined
  const fields = t?.documentType?.type === "object" ? Object.entries(t.documentType.value as Record<string, { fieldType: ValidatorJson; optional: boolean }>) : null
  return (
    <div className="flex flex-col gap-6 px-4 pb-6 text-sm">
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
