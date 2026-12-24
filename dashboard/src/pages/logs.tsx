import { useCallback, useMemo } from "react"
import { useSearchParams } from "react-router"
import { Runs } from "@/components/runs"
import { useDeployment } from "@/lib/deployment"
import { EVERYTHING, type Look, type Only } from "@/lib/logs"
import type { Udf } from "@/lib/metrics"

const one = <T extends string>(x: string | null, of: readonly T[], otherwise: T) => of.find((y) => y === x) ?? otherwise

/// What is looked for is in the address, so it can be sent to somebody and survives a reload.
export function Logs() {
  const { name } = useDeployment()
  const [search, setSearch] = useSearchParams()
  const look = useMemo((): Look => {
    const fn = search.get("fn"), since = Number(search.get("since"))
    return {
      q: search.get("q") ?? "", only: one<Only>(search.get("only"), ["all", "failed", "warn", "said"], "all"), kind: one<"" | Udf>(search.get("kind"), ["", "query", "mutation", "action", "http"], ""),
      since: Number.isInteger(since) && since > 0 ? since : 0, ...(fn ? { fn: { id: fn, component: search.get("in") ?? "" } } : {}),
    }
  }, [search])
  const set = useCallback((to: Look) => {
    const next = new URLSearchParams(location.search)
    const given = { q: to.q, only: to.only === EVERYTHING.only ? "" : to.only, kind: to.kind, since: to.since ? String(to.since) : "", fn: to.fn?.id ?? "", in: to.fn?.component ?? "" }
    for (const [k, v] of Object.entries(given)) if (v) next.set(k, v); else next.delete(k)
    setSearch(next, { replace: true })
  }, [setSearch])
  return (
    <>
      <h1 className="sr-only">Logs of {name}</h1>
      <Runs look={look} set={set} />
    </>
  )
}
