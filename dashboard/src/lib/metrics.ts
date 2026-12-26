// What the server has counted. It keeps the last hour, by the minute.
import { useCallback, useMemo } from "react"
import useSWR from "swr"
import { useDeployment, useSystem, type Component, type Open } from "@/lib/deployment"
import { plainPath } from "@/lib/format"

export const MINUTE = 60_000
/// So many columns has a chart of the hour, of two minutes each.
export const COLUMNS = 30
export const STEP = 2 * MINUTE

type Bucket = [{ secs_since_epoch: number }, number | null]
type Named = [string, Bucket[]][]

/// The last hour until the end of this minute, which is when a new count begins.
function hour(buckets: number) {
  const end = Math.ceil(Date.now() / MINUTE) * 60
  const window = { start: { secs_since_epoch: end - 3600, nanos_since_epoch: 0 }, end: { secs_since_epoch: end, nanos_since_epoch: 0 }, num_buckets: buckets }
  return { from: (end - 3600) * 1000, param: `window=${encodeURIComponent(JSON.stringify(window))}` }
}

type Asked = { line: string; ok: (x: never) => void; no: (e: unknown) => void }
const waiting = new WeakMap<Open["ask"], Asked[]>()
/// What is asked for at the same time goes in one request: a server far away would be waited for each time otherwise.
function metric<T>(d: Open, what: string, params = "", buckets = COLUMNS): Promise<T> {
  return new Promise<T>((ok, no) => {
    const first = !waiting.has(d.ask), all = waiting.get(d.ask) ?? []
    all.push({ line: `${what}?${params}${params && "&"}${hour(buckets).param}`, ok, no })
    waiting.set(d.ask, all)
    if (first) setTimeout(() => void send(d), 0)
  })
}
async function send(d: Open) {
  const all = waiting.get(d.ask) ?? []
  waiting.delete(d.ask)
  // The server takes 200 at once.
  for (let i = 0; i < all.length; i += 200) {
    const some = all.slice(i, i + 200)
    try {
      const got = await d.ask<never[]>("/api/app_metrics/many", { body: { ask: some.map((x) => x.line) } })
      some.forEach((x, n) => x.ok(got[n]))
    } catch (e) {
      some.forEach((x) => x.no(e))
    }
  }
}
const values = (s: Bucket[]) => s.map(([, n]) => n ?? 0)
/// A gauge that nobody has read for a while still stands where it was.
const held = (s: Bucket[]) => {
  let last = 0
  return s.map(([, n]) => (last = n ?? last))
}
export const sum = (l: number[]) => l.reduce((a, b) => a + b, 0)

/// Counts for each second, as numbers for each bucket.
const counted = async (d: Open, what: string, params: string, buckets = COLUMNS) => values(await metric<Bucket[]>(d, what, params, buckets)).map((n) => Math.round((n * 3600) / buckets))
const rate = (d: Open, name: string, which: "invocations" | "errors") => counted(d, "udf_rate", `metric=${which}&udfPath=${encodeURIComponent(name)}`)

/// A function by its name in the metrics, which begins with the component if there is one.
export type Calls = { name: string; calls: number[]; failed: number[] }

/// The 25 busiest functions and those that fail most, and what all the others were called.
export function useCalls() {
  const d = useDeployment()
  return useSWR(
    [d.name, "calls"],
    async () => {
      const { from } = hour(COLUMNS)
      const [calls, failures] = await Promise.all([metric<Named>(d, "function_call_count_top_k", "k=25"), metric<Named>(d, "failure_percentage_top_k", "k=25")])
      const rest = values(calls.find(([name]) => name === "_rest")?.[1] ?? [])
      const rows = new Map(calls.filter(([name]) => name !== "_rest").map(([name, s]): [string, Calls] => [name, { name: plainPath(name), calls: values(s), failed: s.map(() => 0) }]))
      const others = failures.filter(([name]) => name !== "_rest" && !rows.has(name))
      // Failures come as a share of the calls of each function.
      for (const [name, s] of failures) {
        const row = rows.get(name)
        if (row) row.failed = values(s).map((n, i) => Math.round((n / 100) * row.calls[i]))
      }
      // Who fails but is seldom called is not among the busiest, and still worth knowing.
      for (const row of await Promise.all(others.map(async ([name]): Promise<Calls & { raw: string }> => { const [all, failed] = await Promise.all([rate(d, name, "invocations"), rate(d, name, "errors")]); return { raw: name, name: plainPath(name), calls: all, failed } }))) {
        rows.set(row.raw, row)
        row.calls.forEach((n, i) => (rest[i] = Math.max(0, (rest[i] ?? 0) - n)))
      }
      return { from, rows: [...rows.values()], rest }
    },
    { refreshInterval: 30_000 }
  )
}

/// Calls and failures of one function.
export function useCallsOf(name: string | null) {
  const d = useDeployment()
  return useSWR(name === null ? null : [d.name, "calls", name], async () => ({ from: hour(COLUMNS).from, calls: await rate(d, name!, "invocations"), failed: await rate(d, name!, "errors") }), { refreshInterval: 30_000 })
}

const latency = (d: Open, name: string, buckets: number) => metric<[number, Bucket[]][]>(d, "latency_percentiles", `percentiles=[50,95]&udfPath=${encodeURIComponent(name)}`, buckets)
/// How long a function takes, in milliseconds: usually, and the slowest of twenty calls. `null` where nothing ran.
export type Took = { usual: number | null; slow: number | null; cached: number | null }
const toMs = (s: number | null | undefined) => (s === null || s === undefined ? null : s * 1000)

async function took(d: Open, name: string, query: boolean): Promise<Took> {
  const [times, cached] = await Promise.all([latency(d, name, 1), query ? metric<Bucket[]>(d, "cache_hit_percentage", `udfPath=${encodeURIComponent(name)}`, 1) : null])
  return { usual: toMs(times[0]?.[1][0]?.[1]), slow: toMs(times[1]?.[1][0]?.[1]), cached: cached?.[0]?.[1] ?? null }
}
export function useTook(of: { name: string; query: boolean }[]) {
  const d = useDeployment()
  return useSWR(of.length === 0 ? null : [d.name, "took", of.map((x) => x.name).sort().join("\n")], async () => new Map(await Promise.all(of.map(async (x): Promise<[string, Took]> => [x.name, await took(d, x.name, x.query)]))), { refreshInterval: 60_000, keepPreviousData: true })
}
/// The same for one function over the hour, in steps of five minutes.
export function useTimes(name: string | null) {
  const d = useDeployment()
  return useSWR(name === null ? null : [d.name, "times", name], async () => ({ from: hour(12).from, lists: (await latency(d, name!, 12)).map(([, s]) => s.map(([, n]) => toMs(n))) }), { refreshInterval: 60_000 })
}

/// Rows that functions read from a table and wrote to it.
export function useRows(table: string) {
  const d = useDeployment()
  return useSWR(
    [d.name, "rows", table],
    async () => {
      const [read, written] = await Promise.all((["rowsRead", "rowsWritten"] as const).map((which) => counted(d, "table_rate", `name=${encodeURIComponent(table)}&metric=${which}`)))
      return { from: hour(COLUMNS).from, read, written }
    },
    { refreshInterval: 30_000 }
  )
}
/// The tables that are read most, and what was written to all of them.
export function useBusiest() {
  const d = useDeployment()
  return useSWR(
    [d.name, "busiest"],
    async () => {
      const [read, written] = await Promise.all((["rowsRead", "rowsWritten"] as const).map((which) => metric<Named>(d, "table_rate_top_k", `metric=${which}&k=25`)))
      const rows = (s: Bucket[]) => values(s).map(Math.round)
      return {
        from: hour(COLUMNS).from,
        read: read.filter(([name]) => !name.startsWith("_")).map(([name, s]) => ({ name, n: sum(rows(s)) })),
        written: written.reduce((all, [, s]) => rows(s).map((n, i) => n + all[i]), Array.from({ length: COLUMNS }, () => 0)),
      }
    },
    { refreshInterval: 30_000 }
  )
}

export function useDelay() {
  const d = useDeployment()
  return useSWR([d.name, "delay"], async () => ({ from: hour(COLUMNS).from, late: held(await metric<Bucket[]>(d, "scheduled_job_lag")) }), { refreshInterval: 30_000 })
}
export function useClients() {
  const d = useDeployment()
  return useSWR([d.name, "clients"], async () => { const x = await metric<{ timeseries: Bucket[]; current: number }>(d, "active_subscriptions"); return { from: hour(COLUMNS).from, over: held(x.timeseries), now: x.current } }, { refreshInterval: 30_000 })
}

export type Usage = { metrics: Record<string, { unit: string; usage: { current_day: number; current_month: number } }> }
export function useUsage() {
  const d = useDeployment()
  return useSWR([d.name, "usage"], () => d.ask<Usage>("/api/v1/get_current_usage"), { refreshInterval: 60_000 })
}

type Fault = { identifier: string; componentPath: string | null; timestamp: number; error: string }
export type Issue = { fn: string; error: string; last: number }
/// The errors of the last hour, the newest first. Of those that repeat the server keeps only some, so they are not counted.
/// The server writes a failure down a moment before its reason: with `failed` there must be one, and it is asked for again soon.
export function useIssues(failed = false) {
  const d = useDeployment()
  const pause = useCallback((known?: Issue[]) => (failed && !known?.length ? 3000 : 30_000), [failed])
  return useSWR(
    [d.name, "issues"],
    async () => {
      const by = new Map<string, Issue>()
      for (const f of (await d.ask<{ entries: Fault[] }>("/api/recent_errors")).entries) {
        const last = f.timestamp * 1000
        if (last < Date.now() - 60 * MINUTE) continue
        const fn = (f.componentPath ? `${f.componentPath}/` : "") + plainPath(f.identifier), error = f.error.replace(/\[Request ID: \w+\] ?/, "").trim()
        by.set(`${fn}\n${error}`, { fn, error, last })
      }
      return [...by.values()].sort((a, b) => b.last - a.last)
    },
    { refreshInterval: pause }
  )
}

type Told = { occTableName?: string | null; occCalls?: number; count?: number }
export type Insight = { kind: string; fn: string; component: string; table: string; n: number }
/// What slowed functions down or stopped them in the last three days.
export function useInsights() {
  const d = useDeployment()
  return useSWR([d.name, "insights"], async () => (await d.ask<[string, string, string, string][]>("/_opencvx/insights")).map(([kind, fn, component, more]): Insight => {
    const m = JSON.parse(more) as Told
    return { kind, fn: plainPath(fn), component: component === "-root-component-" ? "" : component, table: m.occTableName ?? "", n: m.occCalls ?? m.count ?? 0 }
  }), { refreshInterval: 60_000 })
}

export type Udf = "query" | "mutation" | "action" | "http"
/// A function of the app. `id` is how code calls it, `full` how metrics and logs do.
export type Fn = { id: string; full: string; module: string; name: string; kind: Udf; internal: boolean; component: string; componentId: string | null }
type Module = [path: string, { functions: { name: string; udfType: string; visibility?: { kind: string } | null }[] }]
const KIND: Record<string, Udf> = { Query: "query", Mutation: "mutation", Action: "action", HttpAction: "http" }

/// All functions of the app and of its components, by name.
export function useFunctions(): Fn[] | undefined {
  const all = useSystem<[string | null, Module[]][]>("modules:namesForAllComponents")
  const components = useSystem<Component[]>("components:list")
  return useMemo(() => {
    if (!all || !components) return undefined
    return all
      .flatMap(([componentId, modules]) => {
        const component = components.find((c) => c.id === componentId)?.path ?? ""
        return modules
          .filter(([path]) => !path.startsWith("_"))
          .flatMap(([path, m]) => m.functions.map((f): Fn => {
            const module = plainPath(path), kind = KIND[f.udfType] ?? "query", id = kind === "http" ? f.name : `${module}:${f.name}`
            return { id, full: component ? `${component}/${id}` : id, module, name: f.name, kind, internal: f.visibility?.kind === "internal", component, componentId }
          }))
      })
      .sort((a, b) => a.full.localeCompare(b.full))
  }, [all, components])
}

/// The tables of the app or of a component, by name.
export function useTables(componentId: string | null, ready = true): string[] | undefined {
  const mapping = useSystem<Record<string, string>>("getTableMapping", ready ? { componentId } : "skip")
  return useMemo(() => mapping && Object.values(mapping).filter((t) => !t.startsWith("_")).sort(), [mapping])
}
