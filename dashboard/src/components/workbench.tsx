// The frame of a deployment: all that is in it at the left, what is open in tabs, details at the right, and the logs below.
import { Archive, CalendarClock, ChevronDown, ChevronRight, Database, FileStack, Gauge, Globe, HardDrive, History, LayoutDashboard, Plus, Radio, ScrollText, Search, Settings, SquareArrowOutUpRight, SquareFunction, Table2, Terminal, X, type LucideIcon } from "lucide-react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Link, Outlet, useLocation, useNavigate, useParams } from "react-router"
import { Ask, ComponentPicker } from "@/components/common"
import { Dot, KindMark } from "@/components/marks"
import { Runs } from "@/components/runs"
import { useFrame } from "@/components/shell"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { DeploymentProvider, useComponent, useDeployment, useLastPush, useSystem, useSystemMutation } from "@/lib/deployment"
import { num } from "@/lib/format"
import { EVERYTHING, type Look as Wanted } from "@/lib/logs"
import { sum, useCalls, useFunctions, useTables, type Fn } from "@/lib/metrics"
import { cn } from "@/lib/utils"

/// What the panel at the right shows. It goes away with the page, unless it `stays`.
type Look = { id: string; title: string; body: ReactNode; stays?: boolean }
type Bench = { inspect: (look: Look | null) => void; looking?: string; closeTab: (href: string) => void }
const Here = createContext<Bench | null>(null)
export function useBench() {
  const b = useContext(Here)
  if (!b) throw new Error("There is no workbench here")
  return b
}

const SECTIONS: [path: string, label: string, icon: LucideIcon][] = [
  ["query", "Query", Terminal],
  ["logs", "Logs", ScrollText],
  ["files", "Files", FileStack],
  ["schedules", "Schedules", CalendarClock],
  ["usage", "Usage", Gauge],
  ["backups", "Backups", Archive],
  ["domains", "Domains", Globe],
  ["log-streams", "Log streams", Radio],
  ["history", "History", History],
  ["settings", "Settings", Settings],
]
/// Those that people open all the time stand above everything.
const ABOVE = 2
const withComponent = (component: string) => (component ? `?component=${encodeURIComponent(component)}` : "")
export const tableHref = (deployment: string, table: string, component = "") => `/d/${deployment}/data/${encodeURIComponent(table)}${withComponent(component)}`
export const fnHref = (deployment: string, f: { id: string; component: string }) => `/d/${deployment}/functions/${encodeURIComponent(f.id)}${withComponent(f.component)}`

/// What an address of this deployment is called, and its icon.
function named(href: string, fns: Fn[] | undefined): { title: string; icon: ReactNode; fn?: Fn } {
  const at = new URL(href, location.origin), [, , , page = "", raw] = at.pathname.split("/")
  const component = at.searchParams.get("component") ?? "", icon = (I: LucideIcon) => <I className="size-4 shrink-0 text-muted-foreground" aria-hidden />
  const one = raw === undefined ? "" : decodeURIComponent(raw), title = component ? `${component}/${one}` : one
  if (page === "data" && one) return { title, icon: icon(Table2) }
  if (page === "functions" && one) {
    const fn = fns?.find((f) => f.id === one && f.component === component)
    return { title, icon: fn ? <KindMark kind={fn.kind} /> : icon(SquareFunction), fn }
  }
  if (page === "functions") return { title: "Functions", icon: icon(SquareFunction) }
  const section = SECTIONS.find(([path]) => path === page)
  return section ? { title: section[1], icon: icon(section[2]) } : { title: "Overview", icon: icon(LayoutDashboard) }
}

export function InDeployment() {
  const { name = "" } = useParams()
  return (
    <DeploymentProvider key={name} name={name}>
      <Workbench />
    </DeploymentProvider>
  )
}

/// So many tabs stay open. The oldest go first.
const TABS = 16

/// The addresses that are open, for as long as the tab of the browser is.
function useTabs(home: string, here: string | null) {
  const key = `tabs ${home}`
  const [kept, setKept] = useState<string[]>(() => {
    try {
      const old = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown
      return Array.isArray(old) ? old.filter((x): x is string => typeof x === "string" && x.startsWith(`${home}/`)) : []
    } catch {
      return []
    }
  })
  // Between closing a tab and leaving its page, the page is still here.
  const [closed, setClosed] = useState<string | null>(null)
  if (closed !== null && here !== closed) setClosed(null)
  if (here !== null && here !== home && here !== closed && !kept.includes(here)) setKept([...kept, here].slice(-TABS))
  useEffect(() => sessionStorage.setItem(key, JSON.stringify(kept)), [key, kept])
  return { tabs: [home, ...kept], drop: (href: string) => { setClosed(href); setKept((all) => all.filter((x) => x !== href)) } }
}

function Workbench() {
  const d = useDeployment()
  const go = useNavigate()
  const { pathname, search } = useLocation()
  const { tree, finding, setFinding } = useFrame()
  const home = `/d/${d.name}`, component = new URLSearchParams(search).get("component") ?? ""
  // The address of all tables only leads to the first of them. The overview is about all components.
  const bare = pathname.replace(/\/$/, "")
  const here = bare === `${home}/data` ? null : bare === home ? home : bare + withComponent(component)
  const { tabs, drop } = useTabs(home, here)
  // A tab opens again with the filters that it had.
  const [asked, setAsked] = useState<Record<string, string>>({})
  if (here !== null && (asked[here] ?? "") !== search) setAsked({ ...asked, [here]: search })
  const [look, setLook] = useState<(Look & { at: string }) | null>(null)
  const fns = useFunctions()
  const calls = useCalls().data
  const pushed = useLastPush()
  const state = useSystem<{ state: string }>("deploymentState:deploymentState")?.state
  const failing = useMemo(() => new Set(calls?.rows.filter((r) => sum(r.failed) > 0).map((r) => r.name)), [calls])
  const shown = look && (look.stays || look.at === pathname) ? look : null
  const closeTab = (href: string) => {
    const i = tabs.indexOf(href)
    drop(href)
    if (href === here) void go(tabs[i + 1] ?? tabs[i - 1] ?? home, { replace: true })
  }
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "k" || !(e.metaKey || e.ctrlKey)) return
      e.preventDefault()
      setFinding(true)
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [setFinding])
  const open = here === null ? null : named(here, fns)
  return (
    <Here.Provider value={{ inspect: (to) => setLook(to && { ...to, at: pathname }), looking: shown?.id, closeTab }}>
      <Explorer className={tree ? "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:w-72 max-md:shadow-lg" : "max-md:hidden"} here={here} component={component} fns={fns} failing={failing} />
      <div className="flex min-w-0 flex-1 flex-col">
        <nav aria-label="Open" className="flex h-9 shrink-0 overflow-x-auto border-b [scrollbar-width:none]">
          {tabs.map((href) => {
            const { title, icon, fn } = named(href, fns), on = href === here
            return (
              <div key={href} ref={on ? (el) => el?.scrollIntoView({ block: "nearest", inline: "nearest" }) : undefined} className={cn("group flex shrink-0 items-center border-r pr-1", on ? "shadow-[inset_0_2px_0_var(--ring)]" : "text-muted-foreground hover:text-foreground")}>
                <Link to={asked[href] ? href.split("?")[0] + asked[href] : href} aria-current={on ? "page" : undefined} onAuxClick={(e) => { if (e.button === 1 && href !== home) { e.preventDefault(); closeTab(href) } }} className="flex h-full max-w-56 items-center gap-2 pr-2 pl-3 outline-none focus-visible:underline">
                  {icon}
                  <span className="truncate">{title}</span>
                  {fn && failing.has(fn.full) && <Dot state="bad" />}
                </Link>
                {href !== home && <button type="button" aria-label={`Close ${title}`} onClick={() => closeTab(href)} className={cn("rounded p-1 outline-none hover:bg-muted focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring", !on && "opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100")}><X className="size-3" /></button>}
              </div>
            )
          })}
        </nav>
        {state === "paused" && !pathname.endsWith("/settings") && <p className="flex shrink-0 items-center gap-2 border-b bg-destructive/6 px-3 py-1.5 text-destructive"><Dot state="bad" />This deployment is paused, so no function runs.<Link to={`${home}/settings`} className="underline underline-offset-4">Settings</Link></p>}
        <div className="relative flex min-h-0 flex-1">
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"><Outlet /></main>
          {shown && (
            <aside aria-label="Details" onKeyDown={(e) => e.key === "Escape" && !e.defaultPrevented && setLook(null)} className="flex w-88 max-w-full shrink-0 flex-col border-l bg-background max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-20 max-lg:shadow-lg max-sm:w-full">
              <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b pr-1.5 pl-3"><h2 className="truncate font-medium">{shown.title}</h2><Button size="icon-xs" variant="ghost" aria-label="Close the details" onClick={() => setLook(null)}><X /></Button></div>
              <div key={shown.id} className="flex min-h-0 flex-1 flex-col overflow-auto">{shown.body}</div>
            </aside>
          )}
        </div>
        {!pathname.endsWith("/logs") && pushed !== null && <Bottom fn={open?.fn} />}
      </div>
      <Finder open={finding} set={setFinding} component={component} fns={fns} />
    </Here.Provider>
  )
}

const LINE = "flex h-7 w-full items-center gap-2 pr-3 text-left outline-none focus-visible:underline"
/// So many functions stand in one list. More of them are put together by the module they are in.
const FLAT = 25

function Explorer({ className, here, component, fns, failing }: { className: string; here: string | null; component: string; fns?: Fn[]; failing: Set<string> }) {
  const d = useDeployment()
  const go = useNavigate()
  const chosen = useComponent()
  const tables = useTables(chosen.id, chosen.ready)
  const create = useSystemMutation("createTable")
  const [q, setQ] = useState("")
  const [turned, setTurned] = useState<Set<string>>(new Set())
  const turn = (name: string) => { const n = new Set(turned); if (!n.delete(name)) n.add(name); setTurned(n) }
  const text = q.toLowerCase(), home = `/d/${d.name}`, own = fns?.filter((f) => f.component === component)
  const mine = own?.filter((f) => f.id.toLowerCase().includes(text)), found = tables?.filter((t) => t.toLowerCase().includes(text))
  const line = (href: string, icon: ReactNode, name: string, side?: ReactNode, deep?: boolean) => (
    <li key={href}>
      <Link to={href} title={name} aria-current={href === here ? "page" : undefined} className={cn(LINE, deep ? "pl-10" : "pl-7", href === here ? "bg-accent font-medium" : "hover:bg-foreground/4")}>{icon}<span className="min-w-0 flex-1 truncate">{name}</span>{side}</Link>
    </li>
  )
  const fails = <span className="flex items-center" title="It failed in the last hour"><Dot state="bad" /><span className="sr-only">failed</span></span>
  const of = (f: Fn, deep?: boolean) => line(fnHref(d.name, f), <KindMark kind={f.kind} />, deep && f.kind !== "http" ? f.name : f.id, failing.has(f.full) && fails, deep)
  const group = (name: string, I: LucideIcon, children: ReactNode, tool?: ReactNode) => (
    <div className="py-1">
      <div className="flex items-center pr-2">
        <button type="button" aria-expanded={!turned.has(name)} onClick={() => turn(name)} className="flex h-7 min-w-0 flex-1 items-center gap-1 px-2 font-medium outline-none focus-visible:underline"><ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none", !turned.has(name) && "rotate-90")} /><I className="size-3.5 text-muted-foreground" aria-hidden />{name}</button>
        {tool}
      </div>
      {!turned.has(name) && <ul>{children}</ul>}
    </div>
  )
  const none = (what: string) => <li className="py-1 pr-3 pl-7 text-muted-foreground">{q ? "Nothing is called that" : what}</li>
  const modules = [...new Set(mine?.map((f) => f.module))]
  return (
    <nav aria-label="All in this deployment" className={cn("flex w-60 shrink-0 flex-col border-r bg-background", className)}>
      <div className="flex shrink-0 flex-col gap-1.5 p-2">
        <ComponentPicker {...chosen} choose={(to) => go(/\/(data|functions)(\/|$)/.test(location.pathname) ? `${home}/${location.pathname.split("/")[3]}${withComponent(to)}` : `${location.pathname}${withComponent(to)}`)} />
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="Filter tables and functions" placeholder="Filter" className="h-7 pl-7 text-xs md:text-xs" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-6">
        <Link to={home + withComponent(component)} aria-current={here === home ? "page" : undefined} className={cn(LINE, "pl-2.5 font-medium", here === home ? "bg-accent" : "hover:bg-foreground/4")}><LayoutDashboard className="size-4 shrink-0 text-muted-foreground" aria-hidden />Overview</Link>
        {SECTIONS.slice(0, ABOVE).map(([path, name, I]) => { const href = `${home}/${path}${withComponent(component)}`; return <Link key={path} to={href} aria-current={here === href ? "page" : undefined} className={cn(LINE, "pl-2.5 font-medium", here === href ? "bg-accent" : "hover:bg-foreground/4")}><I className="size-4 shrink-0 text-muted-foreground" aria-hidden />{name}</Link> })}
        {group("Tables", Database, found?.length === 0 ? none("None yet") : found?.map((t) => line(tableHref(d.name, t, component), <Table2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />, t, tables!.length <= 50 && <Size table={t} componentId={chosen.id} />)),
          <Ask trigger={<Button size="icon-xs" variant="ghost" aria-label="New table" title="New table"><Plus /></Button>} title="New table" fields={[{ name: "table", label: "Name", placeholder: "messages" }]} action="Create" run={async ({ table }) => { await create({ table, componentId: chosen.id }); void go(tableHref(d.name, table, component)) }} />
        )}
        {group("Functions", SquareFunction, mine?.length === 0 ? none("None yet") : own && own.length > FLAT ? modules.map((m) => {
          const all = mine!.filter((f) => f.module === m)
          // A module is open when one opened it, or when something in it is meant.
          const open = turned.has(`module ${m}`) !== (q !== "" || all.some((f) => fnHref(d.name, f) === here))
          return (
            <li key={m}>
              <button type="button" aria-expanded={open} onClick={() => turn(`module ${m}`)} title={m} className={cn(LINE, "pl-5 hover:bg-foreground/4")}><ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")} /><span className="min-w-0 flex-1 truncate">{m}</span>{!open && all.some((f) => failing.has(f.full)) && fails}<span className="text-xs text-muted-foreground tabular-nums">{all.length}</span></button>
              {open && <ul>{all.map((f) => of(f, true))}</ul>}
            </li>
          )
        }) : mine?.map((f) => of(f)),
          <Button size="icon-xs" variant="ghost" aria-label="All functions" title="All functions" asChild><Link to={`${home}/functions${withComponent(component)}`}><SquareArrowOutUpRight /></Link></Button>
        )}
        {group("Deployment", HardDrive, SECTIONS.slice(ABOVE).map(([path, name, I]) => line(`${home}/${path}${withComponent(component)}`, <I className="size-4 shrink-0 text-muted-foreground" aria-hidden />, name)))}
      </div>
    </nav>
  )
}

function Size({ table, componentId }: { table: string; componentId: string | null }) {
  const n = useSystem<number>("tableSize", { tableName: table, componentId })
  return <span className="text-xs text-muted-foreground tabular-nums">{n === undefined ? "" : num(n)}</span>
}

const HEIGHT = "height of the logs"
/// The logs. Its upper edge can be dragged, and moved with the arrows. When it is shut, nothing is asked of the server.
function Bottom({ fn }: { fn?: Fn }) {
  const d = useDeployment()
  const [height, setHeight] = useState(() => (innerWidth < 768 ? 0 : Number(localStorage.getItem(HEIGHT) ?? 200)))
  const [follow, setFollow] = useState(false)
  const [wanted, setWanted] = useState<Wanted>(EVERYTHING)
  const only = follow && fn ? fn : undefined, id = only?.id, component = only?.component ?? ""
  const look = useMemo(() => ({ ...wanted, fn: id === undefined ? undefined : { id, component } }), [wanted, id, component])
  const change = useCallback((to: Wanted) => { setWanted(to); if (!to.fn) setFollow(false) }, [])
  const from = useRef<{ y: number; h: number } | null>(null)
  const last = useRef(200)
  const set = (n: number) => {
    const to = n < 80 ? 0 : Math.min(Math.max(200, innerHeight - 240), n)
    if (to) last.current = to
    setHeight(to)
    localStorage.setItem(HEIGHT, String(to))
  }
  const key = (e: KeyboardEvent) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
    e.preventDefault()
    set(e.key === "ArrowUp" ? Math.max(120, height + 40) : height - 40)
  }
  const end = () => (from.current = null)
  return (
    <section aria-label="Logs" className="relative flex shrink-0 flex-col border-t bg-background">
      <div role="separator" aria-orientation="horizontal" aria-label="Height of the logs" aria-valuenow={height} tabIndex={0} onKeyDown={key} onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); from.current = { y: e.clientY, h: height } }} onPointerMove={(e) => { if (from.current) set(from.current.h + from.current.y - e.clientY) }} onPointerUp={end} onPointerCancel={end} className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize touch-none outline-none hover:bg-ring/40 focus-visible:bg-ring/60" />
      <div className="flex h-8 shrink-0 items-center gap-4 px-3">
        <button type="button" aria-expanded={height > 0} onClick={() => set(height ? 0 : last.current)} className="flex items-center gap-1.5 font-medium outline-none focus-visible:underline"><ScrollText className="size-3.5" aria-hidden />Logs<ChevronDown className={cn("size-3.5 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none", height === 0 && "rotate-180")} /></button>
        {fn && height > 0 && <label className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"><input type="checkbox" className="accent-primary" checked={follow} onChange={(e) => setFollow(e.target.checked)} /><span className="truncate">Only {fn.id}</span></label>}
        <Link to={`/d/${d.name}/logs`} className="ml-auto text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline">Open as a page</Link>
      </div>
      {height > 0 && <div className="flex min-h-0 flex-col border-t" style={{ height }}><Runs look={look} set={change} /></div>}
    </section>
  )
}

/// Goes to anything by its name.
function Finder({ open, set, component, fns }: { open: boolean; set: (yes: boolean) => void; component: string; fns?: Fn[] }) {
  const d = useDeployment()
  const chosen = useComponent()
  const tables = useTables(chosen.id, chosen.ready)
  const go = useNavigate()
  const [q, setQ] = useState("")
  const [i, setI] = useState(0)
  const home = `/d/${d.name}`
  const all = useMemo(() => [
    ...[home, `${home}/functions`, ...SECTIONS.map(([path]) => `${home}/${path}`)].map((href) => ({ href, what: "Page" })),
    ...(tables ?? []).map((t) => ({ href: tableHref(d.name, t, component), what: "Table" })),
    ...(fns ?? []).map((f) => ({ href: fnHref(d.name, f), what: "Function" })),
  ].map((x) => ({ ...x, ...named(x.href, fns) })), [home, d.name, component, tables, fns])
  const text = q.trim().toLowerCase()
  // What begins with the text comes before what only has it somewhere.
  const found = all.filter((x) => x.title.toLowerCase().includes(text)).sort((a, b) => Number(b.title.toLowerCase().startsWith(text)) - Number(a.title.toLowerCase().startsWith(text))).slice(0, 9)
  const close = (yes: boolean) => { set(yes); setQ(""); setI(0) }
  const pick = (href?: string) => { if (href) { close(false); void go(href) } }
  const key = (e: KeyboardEvent) => {
    if (e.key === "Enter") pick(found[i]?.href)
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    setI(Math.max(0, Math.min(found.length - 1, i + (e.key === "ArrowDown" ? 1 : -1))))
  }
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 duration-0 sm:max-w-md data-open:animate-none data-closed:animate-none">
        <DialogTitle className="sr-only">Go to anything</DialogTitle>
        <DialogDescription className="sr-only">Tables, functions and pages of this deployment.</DialogDescription>
        <input autoFocus role="combobox" aria-expanded aria-controls="found" aria-activedescendant={found[i] && `found-${i}`} aria-label="Find" placeholder="A table, a function, a page" value={q} onChange={(e) => { setQ(e.target.value); setI(0) }} onKeyDown={key} className="h-12 border-b bg-transparent px-4 text-base outline-none placeholder:text-muted-foreground md:text-sm" />
        <ul id="found" role="listbox" className="p-1.5">
          {found.map((x, j) => <li key={x.href} id={`found-${j}`} role="option" aria-selected={i === j} onPointerMove={() => setI(j)} onClick={() => pick(x.href)} className={cn("flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-sm", i === j && "bg-accent")}>{x.icon}<span className="truncate">{x.title}</span><span className="ml-auto shrink-0 text-xs text-muted-foreground">{x.what}</span></li>)}
          {found.length === 0 && <li className="p-6 text-center text-sm text-muted-foreground">Nothing is called that.</li>}
        </ul>
      </DialogContent>
    </Dialog>
  )
}
