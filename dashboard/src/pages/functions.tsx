import { Play, Search } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { Failed, ComponentPicker, Loading, Nothing, said, Section } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { plainPath, show } from "@/lib/format"
import { run, useComponent, useDeployment, useSystem, type Ran } from "@/lib/deployment"
import { parseObject } from "@/lib/value"

type Fn = { name: string; udfType: "Query" | "Mutation" | "Action" | "HttpAction"; visibility: { kind: "public" | "internal" } | null; lineno?: number }
type Module = [path: string, { functions: Fn[] }]

export function Functions() {
  const component = useComponent()
  const modules = useSystem<Module[]>("modules:list", component.ready ? { componentId: component.id } : "skip")
  const [q, setQ] = useState("")
  const [open, setOpen] = useState<string | null>(null)
  const all = useMemo(
    () =>
      (modules ?? [])
        .filter(([path]) => !path.startsWith("_"))
        .flatMap(([path, m]) => m.functions.map((f) => ({ ...f, module: plainPath(path), id: `${plainPath(path)}:${f.name}` }))),
    [modules]
  )
  if (!modules) return <Loading />
  const shown = all.filter((f) => f.id.toLowerCase().includes(q.toLowerCase()))
  const now = all.find((f) => f.id === open) ?? shown[0]
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <nav aria-label="Functions" className="flex max-h-64 shrink-0 flex-col gap-2 border-b p-3 md:max-h-none md:w-72 md:border-r md:border-b-0">
        <h1 className="text-sm font-medium">Functions</h1>
        <ComponentPicker {...component} />
        <div className="relative">
          <Search className="absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden />
          <Input type="search" aria-label="Find a function" placeholder="Find a function" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <ul className="-mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto">
          {shown.map((f) => (
            <li key={f.id}>
              <Button variant={f === now ? "secondary" : "ghost"} size="sm" className="w-full justify-start gap-2 font-mono text-xs font-normal" aria-current={f === now ? "true" : undefined} onClick={() => setOpen(f.id)}>
                <span className="min-w-0 flex-1 truncate text-left">{f.udfType === "HttpAction" ? f.name : f.id}</span>
                <span className="font-sans text-muted-foreground">{f.udfType === "HttpAction" ? "HTTP" : f.udfType}</span>
              </Button>
            </li>
          ))}
        </ul>
      </nav>
      {now ? <One key={`${component.path} ${now.id}`} f={now} component={component.path} componentId={component.id} /> : <div className="flex flex-1 p-4"><Nothing title={q ? "No function is called that" : "Nothing is deployed here yet"} /></div>}
    </div>
  )
}

function One({ f, component, componentId }: { f: Fn & { id: string; module: string }; component: string; componentId: string | null }) {
  const d = useDeployment()
  const [text, setText] = useState("{}")
  const [out, setOut] = useState<{ ran: Ran; took: number } | null>(null)
  const [error, setError] = useState("")
  const stop = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const validator = useSystem<string | null>("modules:argsValidator", f.udfType === "HttpAction" ? "skip" : { componentId, function: `${f.module}:${f.name}` })
  if (f.udfType === "HttpAction")
    return (
      <div className="flex flex-1 flex-col gap-2 p-4">
        <h2 className="font-mono text-sm font-medium">{f.name}</h2>
        <p className="text-sm text-muted-foreground">An HTTP action. Call it at the HTTP address of this deployment, which is in its settings.</p>
      </div>
    )
  const start = async () => {
    setError("")
    let args
    try {
      args = parseObject(text)
    } catch (e) {
      return setError(said(e))
    }
    stop.current = new AbortController()
    setBusy(true)
    const from = performance.now()
    try {
      setOut({ ran: await run(d, component, f.id, args, stop.current.signal), took: performance.now() - from })
    } catch (e) {
      if (!stop.current.signal.aborted) setError(said(e))
    }
    setBusy(false)
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-5 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-mono text-sm font-medium break-all">{f.id}</h2>
        <Badge variant="secondary">{f.udfType}</Badge>
        {f.visibility?.kind === "internal" && <Badge variant="outline">Internal</Badge>}
      </div>
      <Section title="Arguments" about={<ArgsHint text={validator} />}>
        <Textarea aria-label="Arguments" spellCheck={false} className="min-h-28 font-mono text-xs leading-5" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start() }} />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex items-center gap-3">
          {busy ? <Button variant="outline" onClick={() => stop.current?.abort()}><Spinner />Stop waiting</Button> : <Button onClick={start}><Play />Run</Button>}
          {d.kind === "prod" && f.udfType !== "Query" && <span className="text-sm text-muted-foreground">This is production: it changes real data.</span>}
        </div>
      </Section>
      {out && (
        <Section title={out.ran.status === "success" ? "Result" : "It failed"} about={`${Math.round(out.took)} ms with the way there and back`}>
          <pre className={`max-h-96 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap ${out.ran.status === "error" ? "text-destructive" : ""}`}>{out.ran.status === "success" ? show(out.ran.value, 2) : out.ran.errorMessage}</pre>
          {out.ran.status === "error" && out.ran.errorData !== undefined && <pre className="overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs">{show(out.ran.errorData, 2)}</pre>}
          {out.ran.logLines.length > 0 && <pre className="max-h-60 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted-foreground">{out.ran.logLines.join("\n")}</pre>}
        </Section>
      )}
      {!out && busy && <Loading />}
    </div>
  )
}

type Validator = { type: string; value?: unknown; tableName?: string }
function ArgsHint({ text }: { text: string | null | undefined }) {
  if (!text) return null
  let v: Validator
  try {
    v = JSON.parse(text) as Validator
  } catch {
    return <Failed error="" />
  }
  if (v.type !== "object") return <>Anything goes: the function has no validator.</>
  const fields = Object.entries(v.value as Record<string, { fieldType: Validator; optional: boolean }>)
  return fields.length === 0 ? <>It takes none.</> : <span className="font-mono text-xs">{fields.map(([k, f]) => `${k}${f.optional ? "?" : ""}: ${f.fieldType.type === "id" ? `Id<"${f.fieldType.tableName}">` : f.fieldType.type === "bigint" ? "int64" : f.fieldType.type}`).join(", ")}</span>
}
