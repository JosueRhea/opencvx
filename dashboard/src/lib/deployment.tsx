// One deployment, opened with a key that the control plane lends to this browser session. The key stays in memory and ends
// with the session.
import { ConvexProvider, ConvexReactClient, useMutation, usePaginatedQuery, useQuery } from "convex/react"
import { makeFunctionReference, type DefaultFunctionArgs } from "convex/server"
import { convexToJson, jsonToConvex, type JSONValue, type Value } from "convex/values"
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"
import { useSearchParams } from "react-router"
import useSWR from "swr"
import { Failed, Loading, said } from "@/components/common"
import { ApiError, post, read, type Deployment, type Kind, useApi } from "@/lib/api"

type Lent = { adminKey: string; url: string; deploymentName: string; deploymentType: Kind; reference: string }
type Place = { team: string; project: string; teamId: number; projectId: number; reference: string; isDefault: boolean }
export type Open = { name: string; url: string; kind: Kind; reference: string; place: Place; adminKey: string; ask: <T>(path: string, init?: { method?: string; body?: unknown; raw?: BodyInit; signal?: AbortSignal; as?: string }) => Promise<T> }

const Here = createContext<Open | null>(null)
export function useDeployment() {
  const d = useContext(Here)
  if (!d) throw new Error("There is no deployment here")
  return d
}

export const usePlace = (name: string | undefined) => useApi<Place>(name ? `/api/deployment/${name}/team_and_project` : null)
export const useDeploymentInfo = (name: string) => useApi<Deployment>(`/v1/deployments/${name}`)

/// A key to a deployment for as long as this browser session lasts.
export const lend = (name: string) => post<Lent>("/api/deployment/authorize_within_current_project", { selectedDeploymentName: name, projectSelection: { kind: "deploymentName", deploymentName: name } })

const useLent = (name: string | undefined) => useSWR<Lent, ApiError>(name ? ["key", name] : null, () => lend(name!), { revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false, shouldRetryOnError: false })

/// Asks for what a page of a deployment cannot do without, while it is still being found out who is signed in: the server may be
/// far away.
export const useAhead = (name: string | undefined) => { useLent(name) }

// Of the round trips until a page shows something, most go into its connections. When the page of a deployment is loaded whose
// address this browser knows, they are begun at once, without a key.
const ADDRESS = "address of "
let early = begin(/^\/d\/([^/]+)/.exec(location.pathname)?.[1])
function begin(name: string | undefined) {
  const url = name && localStorage.getItem(ADDRESS + name)
  if (!url) return null
  const link = Object.assign(document.createElement("link"), { rel: "preconnect", href: url, crossOrigin: "anonymous" })
  document.head.append(link)
  const client = new ConvexReactClient(url, { unsavedChangesWarning: false })
  // It connects when it is first asked for something.
  client.connectionState()
  return { url, client }
}
function connect(name: string, url: string) {
  localStorage.setItem(ADDRESS + name, url)
  const begun = early
  early = null
  if (begun?.url === url) return begun.client
  void begun?.client.close()
  return new ConvexReactClient(url, { unsavedChangesWarning: false })
}

export function DeploymentProvider({ name, children }: { name: string; children: ReactNode }) {
  const place = usePlace(name)
  const lent = useLent(name)
  const [open, setOpen] = useState<{ client: ConvexReactClient; name: string } | null>(null)
  const { adminKey, url } = lent.data ?? {}
  useEffect(() => {
    if (!adminKey || !url) return
    const client = connect(name, url)
    // The client has this method for dashboards, without telling it in its types.
    ;(client as unknown as { setAdminAuth(key: string): void }).setAdminAuth(adminKey)
    // The connection is opened and closed with this effect, so it can only be known here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpen({ client, name })
    return () => {
      setOpen(null)
      void client.close()
    }
  }, [adminKey, url, name])
  const ask = useCallback<Open["ask"]>(
    async (path, { method, body, raw, signal, as } = {}) =>
      read(await fetch(`${url}${path}`, { method: method ?? (body || raw ? "POST" : "GET"), signal, headers: { authorization: `Convex ${adminKey}${as ? `:${btoa(String.fromCharCode(...new TextEncoder().encode(as)))}` : ""}`, "convex-client": "dashboard-1.0.0", ...(body ? { "content-type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) })),
    [url, adminKey]
  )
  const error = lent.error ?? place.error
  if (error) return <main className="flex flex-1"><Failed error={error} /></main>
  if (!open || open.name !== name || !lent.data || !place.data) return <Loading />
  return (
    <Here.Provider value={{ name, url: lent.data.url, kind: lent.data.deploymentType, reference: place.data.reference, place: place.data, adminKey: lent.data.adminKey, ask }}>
      <ConvexProvider client={open.client}>{children}</ConvexProvider>
    </Here.Provider>
  )
}

const query = (name: string) => makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`_system/frontend/${name.includes(":") ? name : `${name}:default`}`)

/// What a function of the system says, live. `undefined` until it has.
export const useSystem = <T,>(name: string, args: Record<string, Value | undefined> | "skip" = {}) => useQuery(query(name), args as DefaultFunctionArgs | "skip") as T | undefined

/// When the last deploy was, live. `null` if there was none yet.
export const useLastPush = () => useSystem<{ _creationTime: number } | null>("deploymentEvents:lastPushTime")

/// The same, page by page.
export function useSystemPages<T>(name: string, args: Record<string, Value | undefined> | "skip", size = 50) {
  const got = usePaginatedQuery(query(name) as never, args as never, { initialNumItems: size })
  return { rows: got.results as T[], status: got.status, more: () => got.loadMore(size) }
}

/// A change by the system. Some say in their answer why they did nothing.
export function useSystemMutation(name: string) {
  const change = useMutation(makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>(`_system/frontend/${name.includes(":") ? name : `${name}:default`}`))
  return async (args: Record<string, Value | undefined>) => {
    // The client puts the name of the system's function and more around the reason, which is all that people need.
    const out = (await change(args as DefaultFunctionArgs).catch((e: unknown) => { throw new Error(said(e).replace(/^\[CONVEX [^\]]*\] ?/, "").replace(/^\[Request ID: \w+\] ?/, "").replace(/^Server Error\n/, "").replace(/^Uncaught (?:Convex)?Error: /, "").replace(/\s*Called by client$/, "")) })) as { success?: boolean; error?: string; continueCursor?: string; hasMore?: boolean } | null
    if (out?.success === false) throw new Error(out.error)
    return out
  }
}

export type Ran = { status: "success"; value: Value; logLines: string[] } | { status: "error"; errorMessage: string; errorData?: Value; logLines: string[] }

type Answer = { status: string; value?: JSONValue; errorMessage?: string; errorData?: JSONValue; logLines?: string[] }
/// Runs a function of the app, public or internal, and tells what it logged. `as` is the user that it sees.
export const run = async (d: Open, component: string, path: string, args: Record<string, Value>, signal?: AbortSignal, as?: Record<string, Value>) =>
  ran(await d.ask<Answer>("/api/function", { signal, as: as && JSON.stringify(convexToJson(as)), body: { path, componentPath: component || undefined, args: convexToJson(args), format: "convex_encoded_json" } }))

/// Runs a query that is not deployed. The server lets it read and nothing else.
export const runSource = async (d: Open, componentId: string | null, source: string, signal?: AbortSignal) =>
  ran(await d.ask<Answer>("/api/run_test_function", { signal, body: { adminKey: d.adminKey, componentId: componentId ?? undefined, args: {}, bundle: { path: "testQuery.js", source }, format: "convex_encoded_json" } }))

function ran(r: Answer): Ran {
  const logLines = r.logLines ?? []
  if (r.status === "success") return { status: "success", value: jsonToConvex(r.value ?? null), logLines }
  return { status: "error", errorMessage: r.errorMessage ?? "", errorData: r.errorData === undefined ? undefined : jsonToConvex(r.errorData), logLines }
}

export type Component = { id: string; path: string; name: string | null; state: string }

/// The component that the page is about: the app itself is the one with no path.
export function useComponent() {
  const all = useSystem<Component[]>("components:list")
  const [search, setSearch] = useSearchParams()
  const path = search.get("component") ?? ""
  const now = all?.find((c) => c.path === path)
  return {
    all: all ?? [],
    path,
    id: path === "" ? null : (now?.id ?? null),
    ready: path === "" || !!now,
    choose: (to: string) => setSearch(to === "" ? {} : { component: to }),
  }
}
