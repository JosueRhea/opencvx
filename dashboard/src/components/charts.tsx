// Charts. Each says its numbers to the pointer, to the arrow keys and in a hidden table.
import type { LucideIcon } from "lucide-react"
import { useState, type KeyboardEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { hm, num } from "@/lib/format"
import { cn } from "@/lib/utils"

export type Series = { name: string; color: string }
type Row = { label: string; values: (number | null)[] }

export const Panel = ({ icon: I, title, value, about, children }: { icon: LucideIcon; title: string; value?: ReactNode; about?: string; children: ReactNode }) => (
  <section className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3.5">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 font-medium"><I className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{title}</span></h2>
        {about && <p className="mt-0.5 text-xs text-muted-foreground">{about}</p>}
      </div>
      {value && <span className="shrink-0 text-base font-semibold tracking-tight">{value}</span>}
    </div>
    {children}
  </section>
)

/// The end of an axis: a round number that nothing exceeds.
function nice(n: number) {
  if (n > 0 && n < 2 && n % 1) return [0.2, 0.5, 1, 2].find((m) => m >= n)!
  const p = 10 ** Math.floor(Math.log10(Math.max(n, 1)))
  return Math.max(2, ((p < 10 ? [2, 4, 6, 8, 10] : [1, 1.2, 1.6, 2, 3, 4, 6, 8, 10]).find((m) => m * p >= n) ?? 10) * p)
}

/// Values at even steps of time, a list for each series.
export const over = (from: number, step: number, lists: (number | null)[][]): Row[] => (lists[0] ?? []).map((_, i) => ({ label: `${hm(from + i * step)} to ${hm(from + (i + 1) * step)}`, values: lists.map((l) => l[i]) }))

/// The points of a line without its gaps, in pieces.
function pieces(points: ([number, number] | null)[]) {
  const out: [number, number][][] = [[]]
  for (const p of points) if (p) out.at(-1)!.push(p); else if (out.at(-1)!.length) out.push([])
  return out.filter((l) => l.length > 0)
}

/// Something over time: columns, stacked if there are several series, or lines. `mark` is a moment, as a share of the width.
export function Plot({ kind = "columns", data, series, show = num, title, className, ends, mark }: { kind?: "columns" | "lines"; data: Row[]; series: Series[]; show?: (n: number) => string; title: string; className?: string; ends?: [string, string]; mark?: { at: number; name: string } }) {
  const [on, setOn] = useState<number | null>(null)
  const top = nice(Math.max(0, ...data.map((d) => (kind === "lines" ? Math.max(...d.values.map((v) => v ?? 0)) : d.values.reduce<number>((a, b) => a + (b ?? 0), 0)))))
  const n = data.length, one = on === null ? null : data[on]
  const key = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    e.preventDefault()
    setOn(Math.max(0, Math.min(n - 1, (on ?? n) + (e.key === "ArrowLeft" ? -1 : 1))))
  }
  const x = (i: number) => (100 * (i + 0.5)) / n
  return (
    <figure className="m-0 flex flex-1 flex-col justify-end">
      {series.length > 1 && (
        <div className="mb-2.5 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
          {series.map((s) => <span key={s.name} className="flex items-center gap-1.5"><span className={cn("w-2.5 rounded-[3px]", kind === "lines" ? "h-0.5" : "h-2.5")} style={{ background: s.color }} />{s.name}</span>)}
        </div>
      )}
      <div className={cn("relative h-24 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", mark && "mt-4", className)} role="group" tabIndex={0} aria-label={`${title}. The arrow keys go through the values.`} onKeyDown={key} onBlur={() => setOn(null)} onPointerLeave={() => setOn(null)}>
        <span aria-hidden className="absolute inset-x-0 top-0 border-t border-border/70"><span className="absolute top-0.5 right-0 z-10 bg-card/80 pl-1 text-[11px] text-muted-foreground tabular-nums">{show(top)}</span></span>
        <div aria-hidden className="absolute inset-0 flex border-b">
          {data.map((d, i) => (
            <div key={i} onPointerEnter={() => setOn(i)} className={cn("flex h-full flex-1 flex-col-reverse items-center gap-0.5 px-px", on === i && "bg-foreground/6")}>
              {kind === "columns" && series.map((s, j) => { const v = d.values[j] ?? 0; return v > 0 && <span key={s.name} className={cn("w-full max-w-6", d.values.slice(j + 1).every((r) => !r) && "rounded-t-[3px]")} style={{ background: s.color, height: `max(2px, ${(100 * v) / top}%)` }} /> })}
            </div>
          ))}
        </div>
        {kind === "lines" && (
          <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="pointer-events-none absolute inset-0 size-full overflow-visible">
            {series.map((s, j) => pieces(data.map((d, i) => { const v = d.values[j]; return v === null || v === undefined ? null : [x(i), 100 - (100 * v) / top] })).map((p, k) => {
              // A single value is a point: a line of no length with round ends.
              const line = (p.length === 1 ? [p[0], p[0]] : p).map((q) => q.join(",")).join(" ")
              return (
                <g key={`${s.name} ${k}`}>
                  {series.length === 1 && <polygon points={`${p[0][0]},100 ${line} ${p.at(-1)![0]},100`} fill={s.color} opacity="0.12" />}
                  <polyline points={line} fill="none" stroke={s.color} strokeWidth={p.length === 1 ? 6 : 2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                </g>
              )
            }))}
          </svg>
        )}
        {mark && <span aria-hidden className="pointer-events-none absolute -top-4 bottom-0 w-px bg-foreground/60" style={{ left: `${mark.at}%` }}><span className={cn("absolute top-0 text-[11px] whitespace-nowrap", mark.at > 80 ? "right-1.5" : "left-1.5")}>{mark.name}</span></span>}
        {kind === "lines" && one && series.map((s, j) => one.values[j] !== null && <span key={s.name} aria-hidden className="pointer-events-none absolute size-2.5 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-card" style={{ background: s.color, left: `${x(on!)}%`, bottom: `${(100 * (one.values[j] ?? 0)) / top}%` }} />)}
        {one && (
          <div role="status" className="pointer-events-none absolute bottom-full z-20 mb-1 w-max min-w-28 rounded-lg bg-popover p-2 text-xs text-popover-foreground shadow-lg ring-1 ring-foreground/10" style={on! > n / 2 ? { right: `${100 - x(on!)}%` } : { left: `${x(on!)}%` }}>
            <div className="mb-1 text-muted-foreground">{one.label}</div>
            {series.map((s, j) => <div key={s.name} className="flex items-center gap-2"><span className="h-0.5 w-3 rounded-full" style={{ background: s.color }} /><span className="font-semibold tabular-nums">{one.values[j] === null ? "–" : show(one.values[j]!)}</span><span className="text-muted-foreground">{s.name}</span></div>)}
          </div>
        )}
      </div>
      <div aria-hidden className="flex justify-between pt-1 text-[11px] text-muted-foreground tabular-nums"><span>{ends?.[0] ?? data[0]?.label.split(" to ")[0]}</span><span>{ends?.[1] ?? "now"}</span></div>
      <table className="sr-only">
        <caption>{title}</caption>
        <thead><tr><th>When</th>{series.map((s) => <th key={s.name}>{s.name}</th>)}</tr></thead>
        <tbody>{data.map((d, i) => <tr key={i}><th scope="row">{d.label}</th>{d.values.map((v, j) => <td key={j}>{v === null ? "nothing" : show(v)}</td>)}</tr>)}</tbody>
      </table>
    </figure>
  )
}

/// Things by size, the biggest first.
export function Bars({ of, show = num, none }: { of: { name: string; n: number; color?: string; icon: ReactNode; to: string }[]; show?: (n: number) => string; none: string }) {
  const most = Math.max(...of.map((x) => x.n), 0) || 1
  if (of.length === 0) return <Empty>{none}</Empty>
  return (
    <ul className="flex flex-1 flex-col gap-1">
      {of.map((x) => (
        <li key={x.name}>
          <Link to={x.to} title={x.name} className="flex items-center gap-3 rounded-md py-0.5 text-[13px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring">
            <span className="flex w-36 shrink-0 items-center gap-2">{x.icon}<span className="truncate">{x.name}</span></span>
            <span className="h-2 min-w-0 flex-1"><span className="block h-full min-w-0.5 rounded-r-[4px]" style={{ width: `${(100 * x.n) / most}%`, background: x.color ?? "var(--chart-calls)" }} /></span>
            <span className="w-16 shrink-0 text-right text-xs tabular-nums">{show(x.n)}</span>
          </Link>
        </li>
      ))}
    </ul>
  )
}

export const Empty = ({ children }: { children: ReactNode }) => <p className="flex min-h-24 flex-1 items-center justify-center rounded-md bg-muted/60 p-3 text-center text-xs text-muted-foreground">{children}</p>

const PARTS = ["var(--k-query)", "var(--k-mutation)", "var(--k-action)", "var(--k-http)"]
/// One whole in its parts: the three biggest and the others.
export function Share({ of, show = num }: { of: [name: string, n: number][]; show?: (n: number) => string }) {
  const sorted = of.toSorted((a, b) => b[1] - a[1])
  const parts = sorted.length > 4 ? [...sorted.slice(0, 3), [`${sorted.length - 3} others`, sorted.slice(3).reduce((a, [, n]) => a + n, 0)] as const] : sorted
  const all = parts.reduce((a, [, n]) => a + n, 0) || 1
  return (
    <div className="flex flex-1 flex-col justify-center gap-3">
      <div aria-hidden className="flex h-3 gap-0.5 overflow-hidden rounded-full">{parts.map(([name, n], i) => n > 0 && <span key={name} title={`${name}: ${show(n)}`} style={{ background: PARTS[i], flexGrow: n }} />)}</div>
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-4 gap-y-1 text-xs">
        {parts.map(([name, n], i) => (
          <li key={name} className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: PARTS[i] }} />
            <span className="truncate text-muted-foreground" title={name}>{name}</span>
            <span className="ml-auto shrink-0 tabular-nums">{show(n)}</span>
            <span className="w-9 shrink-0 text-right text-muted-foreground tabular-nums">{Math.round((100 * n) / all)} %</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export const Facts = ({ children }: { children: ReactNode }) => <dl className="grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] overflow-hidden rounded-lg border bg-card *:-mr-px *:-mb-px *:border-r *:border-b">{children}</dl>
export const Fact = ({ icon: I, name, value, about, bad }: { icon: LucideIcon; name: string; value: string; about?: string; bad?: boolean }) => (
  <div className="flex min-w-0 flex-col gap-1 px-4 py-3" title={about}>
    <dt className="flex items-center gap-1.5 text-xs text-muted-foreground"><I className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{name}</span></dt>
    <dd className={cn("text-xl font-semibold tracking-tight tabular-nums", bad && "text-destructive")}>{value}</dd>
  </div>
)
