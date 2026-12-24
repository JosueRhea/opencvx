// Runs a function with arguments that somebody writes, and shows what came of it.
import { History, Play } from "lucide-react"
import { useRef, useState, type FormEvent } from "react"
import { Loading, said } from "@/components/common"
import { Stack } from "@/components/marks"
import { Result } from "@/components/result"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { run, useDeployment, useSystem, type Ran } from "@/lib/deployment"
import { lasted, show } from "@/lib/format"
import type { Fn } from "@/lib/metrics"
import { useTyped } from "@/lib/remember"
import { parseObject } from "@/lib/value"

type Validator = { type: string; value?: unknown; tableName?: string; keys?: Validator; values?: { fieldType: Validator } }
type Fields = Record<string, { fieldType: Validator; optional: boolean }>

/// A value that fits a validator, to be written over. The parser of values leaves out comments.
function sample(v: Validator, within = "  "): string {
  switch (v.type) {
    case "string": return '""'
    case "number": return "0"
    case "bigint": return "0n"
    case "boolean": return "false"
    case "bytes": return 'Bytes("")'
    case "null": return "null"
    case "array": return "[]"
    case "record": return "{}"
    case "id": return `"" /* Id<"${v.tableName}"> */`
    case "literal": return typeof v.value === "object" && v.value !== null ? "0n" : JSON.stringify(v.value)
    case "union": {
      const of = v.value as Validator[], words = of.filter((x) => x.type === "literal").map((x) => JSON.stringify(x.value))
      return of.length === 0 ? "null" : sample(of[0], within) + (words.length > 1 ? ` /* ${words.join(" | ").replaceAll("*/", "")} */` : "")
    }
    case "object": {
      const fields = Object.entries(v.value as Fields)
      if (fields.length === 0) return "{}"
      const name = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k))
      // What may be left out is there as a comment, so its name can be seen and it is not sent. A comment ends with its line.
      return `{\n${fields.map(([k, f]) => (f.optional ? `${within}// ${name(k)}: ${sample(f.fieldType, `${within}  `).replace(/\s*\n\s*/g, " ")},` : `${within}${name(k)}: ${sample(f.fieldType, `${within}  `)},`)).join("\n")}\n${within.slice(2)}}`
    }
    default: return "null"
  }
}

function read(text: string | null | undefined): Validator | null {
  try {
    return text ? (JSON.parse(text) as Validator) : null
  } catch {
    return null
  }
}

const SOMEBODY = '{\n  subject: "user_1",\n  issuer: "https://example.com",\n  name: "Ada",\n}'

export function Runner({ f }: { f: Fn }) {
  const validator = useSystem<string | null>("modules:argsValidator", { componentId: f.componentId, function: `${f.module}:${f.name}` })
  // The arguments to begin with come from it. If they came later, they would change under the hands of who writes already.
  return validator === undefined ? <Loading /> : <Form f={f} validator={read(validator)} />
}

function Form({ f, validator }: { f: Fn; validator: Validator | null }) {
  const d = useDeployment()
  const [past, remember] = useTyped(`${d.name} ${f.full}`)
  const [users, rememberUser] = useTyped(`${d.name} as`)
  const [text, setText] = useState(() => past[0] ?? (validator?.type === "object" ? sample(validator) : "{}"))
  const [as, setAs] = useState(false)
  const [user, setUser] = useState<string | null>(null)
  const who = user ?? users[0] ?? SOMEBODY
  const [out, setOut] = useState<{ ran: Ran; took: number } | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const stop = useRef<AbortController | null>(null)
  const start = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    setError("")
    let args, identity
    try {
      args = parseObject(text)
      if (as) identity = parseObject(who)
    } catch (x) {
      return setError(said(x))
    }
    remember(text)
    if (as) rememberUser(who)
    const signal = (stop.current = new AbortController()).signal
    setBusy(true)
    const from = performance.now()
    try {
      setOut({ ran: await run(d, f.component, f.id, args, signal, identity), took: performance.now() - from })
    } catch (x) {
      if (!signal.aborted) setError(said(x))
    }
    setBusy(false)
  }
  const box = "max-h-80 min-h-28 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5 whitespace-pre-wrap"
  const enter = (e: React.KeyboardEvent) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start() }
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <form onSubmit={start} className="flex min-w-0 flex-col gap-2">
        <div className="flex h-7 items-center justify-between gap-2">
          <label htmlFor="args" className="font-medium">Arguments</label>
          {past.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="ghost"><History />Earlier</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-w-96">
                {past.map((t) => <DropdownMenuItem key={t} onSelect={() => setText(t)}><span className="truncate font-mono text-xs">{t.replace(/\s+/g, " ")}</span></DropdownMenuItem>)}
                {validator?.type === "object" && <DropdownMenuItem onSelect={() => setText(sample(validator))}>Begin again</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        <Textarea id="args" spellCheck={false} className="min-h-28 font-mono text-xs leading-5 md:text-xs" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={enter} aria-describedby="takes" />
        <p id="takes" className="text-xs text-muted-foreground"><ArgsHint v={validator} /></p>
        {f.component === "" && <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" className="accent-primary" checked={as} onChange={(e) => setAs(e.target.checked)} />As a user who is logged in</label>}
        {as && <Textarea aria-label="User" spellCheck={false} className="min-h-24 font-mono text-xs leading-5 md:text-xs" value={who} onChange={(e) => setUser(e.target.value)} onKeyDown={enter} aria-describedby="user" />}
        {as && <p id="user" className="text-xs text-muted-foreground">What <span className="font-mono">ctx.auth.getUserIdentity()</span> returns. It takes a subject and an issuer, or a tokenIdentifier.</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex items-center gap-3">
          {busy ? <Button type="button" variant="outline" onClick={() => stop.current?.abort()}><Spinner />Stop waiting</Button> : <Button type="submit"><Play />{d.kind === "prod" && f.kind !== "query" ? "Run on production" : "Run"}</Button>}
          <span className="text-xs text-muted-foreground max-sm:hidden">⌘ Enter</span>
        </div>
      </form>
      <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
        <h2 className="flex h-7 items-center font-medium"><span>{out?.ran.status === "error" ? "It failed" : "Result"}{out && <span className="font-normal text-muted-foreground"> after {lasted(out.took)}, with the way there and back</span>}</span></h2>
        {!out ? <p className="flex min-h-28 items-center justify-center rounded-lg border border-dashed p-4 text-muted-foreground">What it returns appears here.</p> : out.ran.status === "error" ? <Stack>{out.ran.errorMessage}</Stack> : <div className="flex max-h-96 min-h-28 flex-col overflow-hidden rounded-lg border"><Result value={out.ran.value} componentId={f.componentId} /></div>}
        {out?.ran.status === "error" && out.ran.errorData !== undefined && <pre className={box}>{show(out.ran.errorData, 2)}</pre>}
        {!!out?.ran.logLines.length && <><h3 className="font-medium">It logged</h3><pre className="max-h-60 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted-foreground">{out.ran.logLines.join("\n")}</pre></>}
      </div>
    </div>
  )
}

function ArgsHint({ v }: { v: Validator | null }) {
  if (!v) return null
  if (v.type !== "object") return <>Anything goes: the function has no validator.</>
  const fields = Object.entries(v.value as Fields)
  return fields.length === 0 ? <>It takes none.</> : <span className="font-mono">{fields.map(([k, f]) => `${k}${f.optional ? "?" : ""}: ${f.fieldType.type === "id" ? `Id<"${f.fieldType.tableName}">` : f.fieldType.type === "bigint" ? "int64" : f.fieldType.type}`).join(", ")}</span>
}
