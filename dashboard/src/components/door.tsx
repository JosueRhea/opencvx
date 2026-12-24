// The way into a deployment, which says from outside how it is doing.
import { Link } from "react-router"
import { Time } from "@/components/common"
import { Dot, Ring } from "@/components/marks"
import { useApi, type Kind } from "@/lib/api"
import { num, plural } from "@/lib/format"
import { cn } from "@/lib/utils"

/// `calls` are those of the last hour, in pieces of five minutes. What somebody may not open has no pulse.
export type Pulse = { deployed: number | null; calls: number[]; failed: number }

/// The server tells of so many at once.
const MOST = 100
export const usePulses = (names: string[], every = 15_000) => useApi<Record<string, Pulse>>(names.length ? `/app/pulse?of=${names.slice(0, MOST).join(",")}` : null, every).data

const total = (p: Pulse) => p.calls.reduce((a, b) => a + b, 0)

/// When it was deployed, and what it did since.
export function Doing({ pulse: p }: { pulse: Pulse }) {
  if (p.deployed === null) return <span className="text-muted-foreground">Nothing deployed yet</span>
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Dot state={p.failed ? "bad" : "good"} />
      <span className="min-w-0 truncate"><span className="text-muted-foreground">{total(p) ? `${plural(total(p), "call")} this hour` : "Quiet this hour"}</span>{p.failed > 0 && <span className="text-destructive">, {num(p.failed)} failed</span>}</span>
    </span>
  )
}

/// The calls of the last hour, small. The words beside it say the number.
function Spark({ of }: { of: number[] }) {
  const most = Math.max(...of, 1)
  return <span aria-hidden className="flex h-8 w-24 shrink-0 items-end gap-0.5">{of.map((n, i) => <span key={i} className={cn("flex-1 rounded-[2px]", n ? "bg-(--chart-calls)" : "bg-muted")} style={{ height: n ? `${Math.max(12, (100 * n) / most)}%` : "3px" }} />)}</span>
}

/// `pulses` are not there until the server has answered.
export function Door({ name, kind, title, pulses }: { name: string; kind: Kind; title: string; pulses?: Record<string, Pulse> }) {
  const p = pulses?.[name], shut = pulses && !p
  const inside = (
    <>
      <span className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 flex-col gap-0.5"><span className="flex items-center gap-2 font-medium"><Ring kind={kind} />{title}</span><span className="truncate text-xs text-muted-foreground">{name}</span></span>
        {p?.deployed && <Spark of={p.calls} />}
      </span>
      <span className="flex min-h-5 items-center justify-between gap-3">{p ? <Doing pulse={p} /> : shut && <span className="text-muted-foreground">Only admins of the team may open it</span>}{p?.deployed && <span className="shrink-0 text-xs text-muted-foreground">Deployed <Time at={p.deployed} /></span>}</span>
    </>
  )
  const box = "flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3.5"
  return shut ? <div className={box}>{inside}</div> : <Link to={`/d/${name}`} aria-label={`${title}, ${name}`} className={cn(box, "outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring")}>{inside}</Link>
}

/// The same in a line of a list.
export function SmallDoor({ name, title, pulses }: { name: string | null; title: string; pulses?: Record<string, Pulse> }) {
  const p = name ? pulses?.[name] : undefined
  const label = <span className="text-xs text-muted-foreground md:sr-only">{title} </span>
  if (!name || (pulses && !p)) return <span className="flex min-w-0 flex-col px-2 py-1.5 text-muted-foreground max-md:px-0">{label}{name ? "Only for admins" : "None yet"}</span>
  return <Link to={`/d/${name}`} title={name} className="flex min-w-0 flex-col rounded-md px-2 py-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:-mx-2">{label}{p ? <Doing pulse={p} /> : <span className="text-muted-foreground">…</span>}</Link>
}
