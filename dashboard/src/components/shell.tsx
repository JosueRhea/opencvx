import { BookOpen, ChevronsUpDown, FolderKanban, History, LogOut, Menu, Moon, Plus, Search, Settings, Sun, User, Users, type LucideIcon } from "lucide-react"
import { createContext, useContext, useEffect, useState } from "react"
import { Link, Navigate, NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router"
import { Failed, KindBadge, Loading, Nothing } from "@/components/common"
import { Ring } from "@/components/marks"
import { useTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { forget, post, useApi, useMe, useTeams, type Deployment, type Project } from "@/lib/api"
import { useAhead, usePlace } from "@/lib/deployment"
import { cn } from "@/lib/utils"

const OF_TEAM: [path: string, label: string, icon: LucideIcon][] = [
  ["", "Projects", FolderKanban],
  ["/members", "Members", Users],
  ["/audit", "Audit log", History],
  ["/settings", "Settings", Settings],
]

const LAST = "last-team"

/// Where somebody begins: the team they looked at last.
export function FirstTeam() {
  const teams = useTeams()
  if (teams.error) return <Failed error={teams.error} />
  if (!teams.data) return <Loading />
  const last = teams.data.find((t) => t.slug === localStorage.getItem(LAST)) ?? teams.data[0]
  if (!last) return <Nothing title="You are in no team">Ask an admin of a team for an invitation.</Nothing>
  return <Navigate to={`/t/${last.slug}`} replace />
}

/// What the header opens in the page below it: the menu, on a phone, and the finder.
const Frame = createContext({ tree: false, finding: false, setFinding: (() => {}) as (yes: boolean) => void })
export const useFrame = () => useContext(Frame)

/// The team, the project and the deployment that the address is about.
function useWhere() {
  const team = useMatch("/t/:team/*")?.params.team
  const project = useMatch("/t/:team/p/:project/*")?.params.project
  const deployment = useMatch("/d/:name/*")?.params.name
  const place = usePlace(deployment).data
  // On pages about no team, such as the account, the menu stays with the last one.
  return { team: team ?? place?.team ?? (deployment ? undefined : (localStorage.getItem(LAST) ?? undefined)), project: project ?? place?.project, deployment }
}

function TeamPicker({ now, className }: { now?: string; className?: string }) {
  const teams = useTeams().data ?? []
  const go = useNavigate()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={cn("min-w-0 text-[13px]", className)}>
          <span className="truncate">{teams.find((t) => t.slug === now)?.name ?? "opencvx"}</span>
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuLabel>Teams</DropdownMenuLabel>
        {teams.map((t) => <DropdownMenuCheckboxItem key={t.id} checked={t.slug === now} onSelect={() => go(`/t/${t.slug}`)}>{t.name}</DropdownMenuCheckboxItem>)}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go("/account#teams")}><Plus />New team</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Person() {
  const me = useMe().data
  const go = useNavigate()
  const { theme, setTheme } = useTheme()
  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Account of ${me?.email}`} title={me?.email}><User /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel className="truncate">{me?.email}</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => go("/account")}><User />Account</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setTheme(dark ? "light" : "dark")}>{dark ? <Sun /> : <Moon />}{dark ? "Light" : "Dark"} appearance</DropdownMenuItem>
        <DropdownMenuItem asChild><a href="https://docs.convex.dev" target="_blank" rel="noreferrer"><BookOpen />How to write functions</a></DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            await post("/app/logout").catch(() => null)
            await forget()
            void go("/login")
          }}
        >
          <LogOut />Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/// Goes to the same page of another deployment of the project.
function DeploymentPicker({ project, now }: { project: Project; now: string }) {
  const all = useApi<Deployment[]>(`/v1/projects/${project.id}/list_deployments`).data ?? []
  const { pathname } = useLocation()
  const go = useNavigate()
  const page = pathname.split("/")[3]
  const one = all.find((d) => d.name === now)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="min-w-0 gap-2 text-[13px]" aria-label={`Deployment ${now}. Change it`}>
          {one && <Ring kind={one.deploymentType} />}
          <span className="truncate">{now}</span>
          {one && <span className="max-md:hidden"><KindBadge kind={one.deploymentType} /></span>}
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-96 min-w-72">
        <DropdownMenuLabel>Deployments of {project.name}</DropdownMenuLabel>
        {all.map((d) => (
          <DropdownMenuCheckboxItem key={d.id} checked={d.name === now} onSelect={() => go(`/d/${d.name}${page ? `/${page}` : ""}`)} className="gap-2.5 py-1.5">
            <Ring kind={d.deploymentType} />
            <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{d.name}</span><span className="truncate text-xs text-muted-foreground">{d.reference}</span></span>
            <KindBadge kind={d.deploymentType} />
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const Slash = () => <span aria-hidden className="text-border max-md:hidden">/</span>
function Path({ team, project, deployment }: ReturnType<typeof useWhere>) {
  const p = useApi<Project>(team && project ? `/v1/teams/${team}/projects/${project}` : null).data
  if (!team || !project) return deployment ? <span className="truncate px-2">{deployment}</span> : null
  return (
    <>
      <Slash />
      <Button variant="ghost" size="sm" className={cn("min-w-0 shrink text-[13px]", deployment && "max-md:hidden")} asChild><Link to={`/t/${team}/p/${project}`}><span className="truncate">{p?.name ?? project}</span></Link></Button>
      {deployment && <><Slash />{p ? <DeploymentPicker project={p} now={deployment} /> : <span className="truncate px-2">{deployment}</span>}</>}
    </>
  )
}

function TeamMenu({ team, className }: { team?: string; className: string }) {
  const base = `/t/${team}`
  const { pathname } = useLocation()
  return (
    <nav aria-label="Team" className={cn("w-60 shrink-0 border-r bg-background py-2", className)}>
      {team && OF_TEAM.map(([path, name, I]) => (
        <NavLink key={path} to={base + path} end={path === ""} className={({ isActive }) => cn("flex h-7 items-center gap-2 px-3 outline-none focus-visible:underline", isActive || (path === "" && pathname.startsWith(`${base}/p/`)) ? "bg-accent font-medium" : "hover:bg-foreground/4")}>
          <I className="size-4 shrink-0 text-muted-foreground" aria-hidden />{name}
        </NavLink>
      ))}
    </nav>
  )
}

/// Everything that needs somebody to be signed in.
export function Shell() {
  const me = useMe()
  const where = useWhere()
  useAhead(where.deployment)
  const { pathname, search, key } = useLocation()
  // The menu is open on the page where it was opened, so going anywhere shuts it.
  const [treeOn, setTreeOn] = useState<string | null>(null)
  const [finding, setFinding] = useState(false)
  useEffect(() => {
    if (where.team) localStorage.setItem(LAST, where.team)
  }, [where.team])
  useEffect(() => {
    document.title = [where.deployment ?? where.project ?? where.team, "opencvx"].filter(Boolean).join(" · ")
  }, [where.deployment, where.project, where.team])
  if (me.error?.status === 401) return <Navigate to={pathname === "/" ? "/login" : `/login?next=${encodeURIComponent(pathname + search)}`} replace />
  if (me.error) return <Failed error={me.error} />
  if (!me.data) return <Loading />
  const tree = treeOn === key
  const over = "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:w-72 max-md:shadow-lg"
  return (
    <div className="flex h-svh flex-col overflow-hidden text-[13px]">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b px-2.5">
        <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label="Menu" aria-expanded={tree} onClick={() => setTreeOn(tree ? null : key)}><Menu /></Button>
        <Link to={where.team ? `/t/${where.team}` : "/"} aria-label="Projects" className="shrink-0 rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-ring"><img src="/icon.svg" alt="" className="size-5 rounded-[5px]" /></Link>
        <TeamPicker now={where.team} className={where.project || where.deployment ? "max-md:hidden" : undefined} />
        <Path {...where} />
        <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
          {where.deployment && <button type="button" onClick={() => setFinding(true)} className="flex h-7 items-center gap-2 rounded-md border px-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring lg:w-60"><Search className="size-3.5" aria-hidden /><span className="max-lg:sr-only">Go to anything</span><kbd className="ml-auto font-sans text-xs max-lg:hidden">⌘K</kbd></button>}
          <Person />
        </div>
      </header>
      <Frame.Provider value={{ tree, finding, setFinding }}>
        <div className="relative flex min-h-0 flex-1">
          {where.deployment ? <Outlet /> : <><TeamMenu team={where.team} className={tree ? over : "max-md:hidden"} /><main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"><Outlet /></main></>}
        </div>
      </Frame.Provider>
    </div>
  )
}
