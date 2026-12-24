import { Activity, Archive, CalendarClock, ChevronsUpDown, CodeXml, Database, File, FolderKanban, Globe, History, LogOut, Moon, Plus, Radio, ScrollText, Settings, SquareFunction, Sun, User, Users } from "lucide-react"
import { useEffect, type ComponentType } from "react"
import { Link, Navigate, NavLink, Outlet, useLocation, useMatch, useNavigate, useParams } from "react-router"
import { Failed, KindBadge, Loading, Nothing } from "@/components/common"
import { useTheme } from "@/components/theme-provider"
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar"
import { forget, post, useApi, useMe, useTeams, type Deployment, type Project } from "@/lib/api"
import { DeploymentProvider, usePlace } from "@/lib/deployment"

type Item = [path: string, label: string, icon: ComponentType]

const OF_TEAM: Item[] = [
  ["", "Projects", FolderKanban],
  ["/members", "Members", Users],
  ["/audit", "Audit log", History],
  ["/settings", "Settings", Settings],
]
const OF_DEPLOYMENT: Item[] = [
  ["", "Health", Activity],
  ["/data", "Data", Database],
  ["/functions", "Functions", SquareFunction],
  ["/logs", "Logs", ScrollText],
  ["/files", "Files", File],
  ["/schedules", "Schedules", CalendarClock],
]
const TO_RUN_IT: Item[] = [
  ["/backups", "Backups", Archive],
  ["/domains", "Domains", Globe],
  ["/log-streams", "Log streams", Radio],
  ["/history", "History", History],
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

export function InDeployment() {
  const { name = "" } = useParams()
  return (
    <DeploymentProvider key={name} name={name}>
      <Outlet />
    </DeploymentProvider>
  )
}

/// The team, the project and the deployment that the address is about.
function useWhere() {
  const team = useMatch("/t/:team/*")?.params.team
  const project = useMatch("/t/:team/p/:project/*")?.params.project
  const deployment = useMatch("/d/:name/*")?.params.name
  const place = usePlace(deployment).data
  // On pages about no team, such as the account, the menu stays with the last one.
  return { team: team ?? place?.team ?? (deployment ? undefined : (localStorage.getItem(LAST) ?? undefined)), project: project ?? place?.project, deployment }
}

function Menu({ label, base, items }: { label: string; base: string; items: Item[] }) {
  const { setOpenMobile } = useSidebar()
  const { pathname } = useLocation()
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map(([path, name, Icon]) => (
            <SidebarMenuItem key={path}>
              <SidebarMenuButton asChild tooltip={name} isActive={path === "" ? pathname === base || pathname.startsWith(`${base}/p/`) : pathname.startsWith(base + path)}>
                <NavLink to={base + path} end={path === ""} onClick={() => setOpenMobile(false)}>
                  <Icon />
                  <span>{name}</span>
                </NavLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

function TeamPicker({ now }: { now?: string }) {
  const teams = useTeams().data ?? []
  const go = useNavigate()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton size="lg">
          <img src="/icon.svg" alt="" className="size-7 rounded-md" />
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate font-medium">{teams.find((t) => t.slug === now)?.name ?? "opencvx"}</span>
            <span className="text-xs text-muted-foreground">Team</span>
          </span>
          <ChevronsUpDown className="ml-auto" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-56">
        <DropdownMenuLabel>Teams</DropdownMenuLabel>
        {teams.map((t) => (
          <DropdownMenuCheckboxItem key={t.id} checked={t.slug === now} onSelect={() => go(`/t/${t.slug}`)}>
            {t.name}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go("/account#teams")}>
          <Plus />
          New team
        </DropdownMenuItem>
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
        <SidebarMenuButton>
          <User />
          <span className="truncate">{me?.email}</span>
          <ChevronsUpDown className="ml-auto" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="min-w-56">
        <DropdownMenuItem onSelect={() => go("/account")}>
          <User />
          Account
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setTheme(dark ? "light" : "dark")}>
          {dark ? <Sun /> : <Moon />}
          {dark ? "Light" : "Dark"} appearance
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            await post("/app/logout").catch(() => null)
            await forget()
            go("/login")
          }}
        >
          <LogOut />
          Sign out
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
        <Button variant="ghost" size="sm" className="-mx-1.5 min-w-0">
          <span className="truncate">{now}</span>
          {one && <KindBadge kind={one.deploymentType} />}
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-96">
        {all.map((d) => (
          <DropdownMenuCheckboxItem key={d.id} checked={d.name === now} onSelect={() => go(`/d/${d.name}${page ? `/${page}` : ""}`)}>
            <span className="flex-1">{d.name}</span>
            <KindBadge kind={d.deploymentType} />
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Path({ team, project, deployment }: ReturnType<typeof useWhere>) {
  const p = useApi<Project>(team && project ? `/v1/teams/${team}/projects/${project}` : null).data
  if (!team || !project) return null
  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="min-w-0">
          {deployment ? (
            <BreadcrumbLink asChild>
              <Link to={`/t/${team}/p/${project}`} className="truncate">
                {p?.name ?? project}
              </Link>
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage className="truncate">{p?.name ?? project}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {deployment && (
          <>
            <BreadcrumbSeparator />
            <BreadcrumbItem className="min-w-0">{p ? <DeploymentPicker project={p} now={deployment} /> : deployment}</BreadcrumbItem>
          </>
        )}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

/// Everything that needs somebody to be signed in.
export function Shell() {
  const me = useMe()
  const where = useWhere()
  const { pathname, search } = useLocation()
  useEffect(() => {
    if (where.team) localStorage.setItem(LAST, where.team)
  }, [where.team])
  useEffect(() => {
    document.title = [where.deployment ?? where.project ?? where.team, "opencvx"].filter(Boolean).join(" · ")
  }, [where.deployment, where.project, where.team])
  if (me.error?.status === 401) return <Navigate to={pathname === "/" ? "/login" : `/login?next=${encodeURIComponent(pathname + search)}`} replace />
  if (me.error) return <Failed error={me.error} />
  if (!me.data) return <Loading />
  return (
    <SidebarProvider className="h-svh">
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <TeamPicker now={where.team} />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          {where.deployment && <Menu label="Deployment" base={`/d/${where.deployment}`} items={OF_DEPLOYMENT} />}
          {where.deployment && <Menu label="Manage" base={`/d/${where.deployment}`} items={TO_RUN_IT} />}
          {where.team && !where.deployment && <Menu label="Team" base={`/t/${where.team}`} items={OF_TEAM} />}
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild tooltip="Documentation">
                <a href="https://docs.convex.dev" target="_blank" rel="noreferrer">
                  <CodeXml />
                  <span>How to write functions</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <Person />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="min-w-0 overflow-hidden">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
          <SidebarTrigger />
          <Path {...where} />
        </header>
        <main className="flex min-h-0 flex-1 flex-col overflow-auto">
          <Outlet />
        </main>
      </SidebarInset>
    </SidebarProvider>
  )
}
