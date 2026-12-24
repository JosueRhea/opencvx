import { useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

export type Point = { at: number; n: number | null }
const hour = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })

/// One measure over time, as columns. Each says its number when the pointer is on it, and a table says all of them.
export function Columns({ title, points, total, show, bad }: { title: string; points: Point[]; total: string; show: (n: number) => string; bad?: boolean }) {
  const [on, setOn] = useState<number | null>(null)
  const most = Math.max(...points.map((p) => p.n ?? 0), 0)
  const one = on === null ? null : points[on]
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-sm font-normal text-muted-foreground">{title}</CardTitle>
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-2xl font-semibold">{one ? show(one.n ?? 0) : total}</span>
          <span className="text-xs text-muted-foreground">{one ? hour(one.at) : ""}</span>
        </div>
      </CardHeader>
      <CardContent>
        <div aria-hidden className="flex h-28 items-end gap-0.5 border-b" onPointerLeave={() => setOn(null)}>
          {points.map((p, i) => (
            <div key={p.at} className="group flex h-full flex-1 items-end justify-center" onPointerEnter={() => setOn(i)}>
              <div className={`w-full max-w-6 rounded-t-sm ${bad ? "bg-(--chart-bad)" : "bg-(--chart-calls)"} ${on === null || on === i ? "" : "opacity-50"}`} style={{ height: most === 0 || !p.n ? 0 : `max(2px, ${(100 * p.n) / most}%)` }} />
            </div>
          ))}
        </div>
        <div aria-hidden className="flex justify-between pt-1 text-xs text-muted-foreground tabular-nums">
          <span>{points[0] && hour(points[0].at)}</span>
          <span>now</span>
        </div>
        <table className="sr-only">
          <caption>{title}</caption>
          <tbody>
            {points.map((p) => (
              <tr key={p.at}>
                <th scope="row">{hour(p.at)}</th>
                <td>{show(p.n ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  )
}
