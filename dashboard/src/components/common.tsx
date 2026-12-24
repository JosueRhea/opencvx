import { Check, ChevronRight, Copy, type LucideIcon } from "lucide-react"
import { isValidElement, useState, type FormEvent, type ReactElement, type ReactNode } from "react"
import { Link } from "react-router"
import { toast } from "sonner"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import type { Kind } from "@/lib/api"
import { ago, when } from "@/lib/format"
import type { Component } from "@/lib/deployment"

export const said = (e: unknown) => (e instanceof Error ? e.message : String(e))

export const Loading = () => (
  <div className="flex flex-1 items-center justify-center p-16 text-muted-foreground">
    <Spinner aria-label="Loading" />
  </div>
)

export const Failed = ({ error }: { error: unknown }) => (
  <Empty className="flex-1">
    <EmptyHeader>
      <EmptyTitle>That did not work</EmptyTitle>
      <EmptyDescription>{said(error)}</EmptyDescription>
    </EmptyHeader>
  </Empty>
)

export const Nothing = ({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) => (
  <Empty className="flex-none border border-dashed">
    <EmptyHeader>
      <EmptyTitle>{title}</EmptyTitle>
      {children && <EmptyDescription>{children}</EmptyDescription>}
    </EmptyHeader>
    {action && <EmptyContent>{action}</EmptyContent>}
  </Empty>
)

/// Text with `commands` in it.
export const Said = ({ children }: { children: string }) => <>{children.split("`").map((part, i) => (i % 2 ? <code key={i} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">{part}</code> : part))}</>

/// The frame of a page with text and forms. Pages that are tools fill the window instead.
export const Page = ({ title, about, actions, children }: { title: string; about?: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 p-4 pb-10 md:px-6">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="text-base font-semibold tracking-tight text-balance">{title}</h1>
        {about && <div className="max-w-2xl text-[13px] text-muted-foreground">{typeof about === "string" ? <Said>{about}</Said> : about}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
    {children}
  </div>
)

export const Section = ({ title, about, actions, children }: { title: string; about?: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <section className="flex flex-col gap-3">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 className="font-medium">{title}</h2>
        {about && <div className="max-w-2xl text-[13px] text-muted-foreground">{typeof about === "string" ? <Said>{about}</Said> : about}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
    {children}
  </section>
)

/// Rows with a line between them.
export const Rows = ({ children }: { children: ReactNode }) => <div className="divide-y overflow-hidden rounded-lg border bg-card">{children}</div>
/// `icon` is a sign, or a picture that is given its place here.
export const Row = ({ to, icon, title, about, children }: { to?: string; icon?: LucideIcon | ReactElement; title: ReactNode; about?: ReactNode; children?: ReactNode }) => {
  const I = icon && !isValidElement(icon) ? (icon as LucideIcon) : null
  const text = (
    <>
      {icon && <span className="flex w-5 shrink-0 justify-center text-muted-foreground">{I ? <I className="size-4" aria-hidden /> : (icon as ReactElement)}</span>}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-medium [overflow-wrap:anywhere]">{title}</div>
        {about && <div className="text-xs break-words text-muted-foreground">{about}</div>}
      </div>
    </>
  )
  if (to)
    return (
      <Link to={to} className="flex items-center gap-3 px-3.5 py-2 outline-none hover:bg-muted focus-visible:bg-accent">
        {text}
        {children}
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
    )
  return (
    <div className="flex items-center gap-3 px-3.5 py-2">
      {text}
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

export const Time = ({ at }: { at: number }) => (
  <time dateTime={new Date(at).toISOString()} title={when(at)}>
    {ago(at)}
  </time>
)

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => {
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          },
          () => toast.error("The browser did not allow copying.")
        )
      }
    >
      {done ? <Check /> : <Copy />}
    </Button>
  )
}

/// Something to copy: a command, an address, a key.
export const Code = ({ children, wrap }: { children: string; wrap?: boolean }) => (
  <div className="flex items-start gap-1 rounded-lg border bg-muted/40 py-1 pr-1 pl-3">
    <pre className={`min-w-0 flex-1 py-1 font-mono text-xs leading-5 ${wrap ? "break-all whitespace-pre-wrap" : "overflow-x-auto"}`}>{children}</pre>
    <CopyButton text={children} />
  </div>
)

const KINDS: Record<Kind, string> = { prod: "Production", dev: "Development", preview: "Preview", custom: "Custom" }
export const KindBadge = ({ kind }: { kind: Kind }) => <Badge variant={kind === "prod" ? "default" : "secondary"}>{KINDS[kind]}</Badge>

/// Does something and says so, or says why not. True if it worked.
export async function attempt(what: () => Promise<unknown>, done?: string) {
  try {
    await what()
    if (done) toast.success(done)
    return true
  } catch (e) {
    toast.error(said(e))
    return false
  }
}

/// A button that is busy while what it does goes on.
export function Act({ run, done, ...rest }: { run: () => Promise<unknown>; done?: string } & Omit<React.ComponentProps<typeof Button>, "onClick">) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      {...rest}
      disabled={busy || rest.disabled}
      onClick={async () => {
        setBusy(true)
        await attempt(run, done)
        setBusy(false)
      }}
    />
  )
}

/// Asks before something that cannot be undone. With `type`, one has to type that word first.
export function Confirm({ trigger, title, children, action, type, run, done, open, onOpenChange }: { trigger?: ReactNode; title: string; children: ReactNode; action: string; type?: string; run: () => Promise<unknown>; done?: string; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const [own, setOwn] = useState(false)
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  const set = (to: boolean) => {
    setTyped("")
    ;(onOpenChange ?? setOwn)(to)
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    const worked = await attempt(run, done)
    setBusy(false)
    if (worked) set(false)
  }
  return (
    <AlertDialog open={open ?? own} onOpenChange={set}>
      {trigger && <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>}
      <AlertDialogContent>
        <form onSubmit={submit} className="contents">
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>{children}</div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {type && (
            <Field>
              <FieldLabel htmlFor="typed">
                <span>
                  Type <span className="font-mono">{type}</span> to go on
                </span>
              </FieldLabel>
              <Input id="typed" autoComplete="off" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
            </Field>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel type="button">Cancel</AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={busy || (!!type && typed !== type)}>
              {busy && <Spinner />}
              {action}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export type Asked = { name: string; label: string; about?: ReactNode; type?: string; value?: string; optional?: boolean; placeholder?: string; of?: { value: string; label: string }[]; autoComplete?: string }

/// The fields of a small form. They are read with `FormData`.
export const Fields = ({ fields }: { fields: Asked[] }) =>
  fields.map((f, i) => (
    <Field key={f.name}>
      <FieldLabel htmlFor={f.name}>
        {f.label}
        {f.optional && <span className="font-normal text-muted-foreground">optional</span>}
      </FieldLabel>
      {f.of ? (
        <Select name={f.name} defaultValue={f.value ?? f.of[0]?.value}>
          <SelectTrigger id={f.name} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {f.of.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : f.type === "lines" ? (
        <Textarea id={f.name} name={f.name} defaultValue={f.value} placeholder={f.placeholder} required={!f.optional} rows={8} className="font-mono text-xs" autoFocus={i === 0} />
      ) : (
        <Input id={f.name} name={f.name} type={f.type ?? "text"} defaultValue={f.value} required={!f.optional} placeholder={f.placeholder} autoFocus={i === 0} autoComplete={f.autoComplete ?? "off"} />
      )}
      {f.about && <FieldDescription>{typeof f.about === "string" ? <Said>{f.about}</Said> : f.about}</FieldDescription>}
    </Field>
  ))

/// A dialog with a few fields. `run` may return something to show in its place, such as a key that nobody sees again.
export function Ask({ trigger, title, about, fields, action, run, done }: { trigger: ReactNode; title: string; about?: ReactNode; fields: Asked[]; action: string; run: (given: Record<string, string>) => Promise<ReactNode | void>; done?: string }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [result, setResult] = useState<ReactNode>(null)
  const set = (to: boolean) => {
    setError("")
    setResult(null)
    setOpen(to)
  }
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const given = Object.fromEntries([...new FormData(e.currentTarget)].map(([k, v]) => [k, String(v)]))
    setBusy(true)
    setError("")
    try {
      const out = await run(given)
      if (out) setResult(out)
      else {
        set(false)
        if (done) toast.success(done)
      }
    } catch (x) {
      setError(said(x))
    }
    setBusy(false)
  }
  return (
    <Dialog open={open} onOpenChange={set}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {about && !result && (
            <DialogDescription asChild>
              <div>{about}</div>
            </DialogDescription>
          )}
        </DialogHeader>
        {result ? (
          <>
            {result}
            <DialogFooter>
              <DialogClose asChild>
                <Button>Done</Button>
              </DialogClose>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-4">
            <Fields fields={fields} />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy}>
                {busy && <Spinner />}
                {action}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

/// A key or a link that is shown once.
export const Once = ({ text, children }: { text: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-3 text-sm">
    <p className="text-muted-foreground">{children}</p>
    <Code wrap>{text}</Code>
  </div>
)

/// Chooses a component, if the app has any.
export const ComponentPicker = ({ all, path, choose }: { all: Component[]; path: string; choose: (path: string) => void }) =>
  all.length > 1 && (
    <Select value={path || "(app)"} onValueChange={(v) => choose(v === "(app)" ? "" : v)}>
      <SelectTrigger size="sm" aria-label="Component">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {all.map((c) => (
          <SelectItem key={c.id} value={c.path || "(app)"}>
            {c.path || "App"}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

/// Loads the next page of a list.
export const More = ({ status, more }: { status: string; more: () => void }) =>
  status === "CanLoadMore" || status === "LoadingMore" ? (
    <Button variant="outline" size="sm" className="self-center" disabled={status === "LoadingMore"} onClick={more}>
      {status === "LoadingMore" && <Spinner />}
      Show more
    </Button>
  ) : null
