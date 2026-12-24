import { FolderKanban, History, Mail, MoreHorizontal, Plus, UserRound } from "lucide-react"
import { useState } from "react"
import { useNavigate, useParams } from "react-router"
import { Act, Ask, Confirm, Failed, Loading, Nothing, Once, Page, Row, Rows, Section, Time, attempt } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { get, post, refresh, useApi, useIsAdmin, useMe, useMembers, type Member, type Page as List, type Project, type Token } from "@/lib/api"
import { CommandLine, Tokens } from "@/pages/account"

const useTeam = () => useParams().team ?? ""
const ROLES = [
  { value: "developer", label: "Developer: everything but production" },
  { value: "admin", label: "Admin: everything" },
]

export function Projects() {
  const team = useTeam()
  const go = useNavigate()
  const [q, setQ] = useState("")
  const all = useApi<List<Project>>(`/v1/teams/${team}/projects?limit=100&q=${encodeURIComponent(q)}`)
  const create = (
    <Ask
      trigger={<Button size="sm"><Plus />New project</Button>}
      title="New project"
      about="An app: its production, and a development deployment for everybody in the team."
      fields={[{ name: "projectName", label: "Name", placeholder: "Shop" }]}
      action="Create"
      run={async ({ projectName }) => {
        const made = await post<{ slug: string }>(`/v1/teams/${team}/create_project`, { projectName, deploymentType: "prod" })
        await refresh(`/v1/teams/${team}/projects`)
        go(`/t/${team}/p/${made.slug}`)
      }}
    />
  )
  return (
    <Page title="Projects" actions={create}>
      {(q !== "" || all.data?.pagination.hasMore) && <Input type="search" aria-label="Find a project" placeholder="Find a project" value={q} onChange={(e) => setQ(e.target.value)} />}
      {all.error ? (
        <Failed error={all.error} />
      ) : !all.data ? (
        <Loading />
      ) : all.data.items.length === 0 ? (
        q === "" ? (
          <div className="flex flex-col gap-6">
            <Nothing title="No projects yet" action={create}>
              Create one here, or run this in the folder of an app and it does the rest.
            </Nothing>
            <CommandLine />
          </div>
        ) : (
          <Nothing title="No project is called that" />
        )
      ) : (
        <Rows>
          {all.data.items.map((p) => (
            <Row
              key={p.id}
              icon={FolderKanban}
              to={`/t/${team}/p/${p.slug}`}
              title={p.name}
              about={
                <>
                  Made <Time at={p.createTime} />
                </>
              }
            >
              <div className="hidden gap-2 sm:flex">
                {p.prodDeploymentName && <Badge>Production</Badge>}
                {p.devDeploymentName && <Badge variant="secondary">Development</Badge>}
              </div>
            </Row>
          ))}
        </Rows>
      )}
    </Page>
  )
}

export function Members() {
  const team = useTeam()
  const me = useMe().data
  const admin = useIsAdmin(team)
  const members = useMembers(team)
  const invites = useApi<{ items: { email: string; role: string; expired: boolean }[] }>(admin ? `/v1/teams/${team}/list_pending_invites` : null)
  const base = `/v1/teams/${team}`
  const go = useNavigate()
  if (members.error) return <Failed error={members.error} />
  if (!members.data) return <Loading />
  return (
    <Page
      title="Members"
      actions={
        admin && (
          <Ask
            trigger={<Button size="sm"><Plus />Invite</Button>}
            title="Invite somebody"
            about="You get a link to send to them. This server sends no email."
            fields={[
              { name: "email", label: "Email", type: "email" },
              { name: "role", label: "Role", of: ROLES },
            ]}
            action="Make a link"
            run={async (given) => {
              const { link } = await post<{ link: string }>(`${base}/invite_team_member`, given)
              await refresh(`${base}/list_pending`)
              return (
                <Once text={link}>
                  Send this to {given.email}. It works once, for a week.
                </Once>
              )
            }}
          />
        )
      }
    >
      <Rows>
        {members.data.items.map((m) => (
          <Person key={m.id} m={m} base={base} admin={admin} mine={m.id === me?.id} left={() => go("/")} />
        ))}
      </Rows>
      {!!invites.data?.items.length && (
        <Section title="Invited">
          <Rows>
            {invites.data.items.map((i) => (
              <Row key={i.email} icon={Mail} title={i.email} about={i.expired ? "The link is too old. Invite them again." : `As ${i.role}, not here yet`}>
                <Act
                  variant="outline"
                  size="sm"
                  run={async () => {
                    await post(`${base}/cancel_team_member_invite`, { email: i.email })
                    await refresh(`${base}/list_pending`)
                  }}
                >
                  Cancel
                </Act>
              </Row>
            ))}
          </Rows>
        </Section>
      )}
    </Page>
  )
}

function Person({ m, base, admin, mine, left }: { m: Member; base: string; admin: boolean; mine: boolean; left: () => void }) {
  const [asking, setAsking] = useState(false)
  const other = m.role === "admin" ? "developer" : "admin"
  return (
    <Row icon={UserRound} title={m.name || m.email} about={[m.name && m.email, mine && "You"].filter(Boolean).join(" · ") || undefined}>
      <Badge variant={m.role === "admin" ? "default" : "secondary"}>{m.role === "admin" ? "Admin" : "Developer"}</Badge>
      {(admin || mine) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`What to do with ${m.email}`}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {admin && !mine && (
              <DropdownMenuItem
                onSelect={() =>
                  attempt(async () => {
                    await post(`${base}/update_team_member_role`, { memberId: m.id, role: other })
                    await refresh(`${base}/list_members`)
                  }, `${m.email} is now ${other === "admin" ? "an admin" : "a developer"}.`)
                }
              >
                Make {other === "admin" ? "an admin" : "a developer"}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onSelect={() => setAsking(true)}>
              {mine ? "Leave the team" : "Remove from the team"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Confirm
        open={asking}
        onOpenChange={setAsking}
        title={mine ? "Leave this team?" : `Remove ${m.email}?`}
        action={mine ? "Leave" : "Remove"}
        run={async () => {
          await post(`${base}/remove_team_member`, { memberId: m.id })
          if (mine) {
            await refresh("/api/teams")
            left()
          } else await refresh(`${base}/list_members`)
        }}
      >
        Their tokens and command lines stop working for this team at once. What they made stays.
      </Confirm>
    </Row>
  )
}

export function TeamSettings() {
  const team = useTeam()
  const admin = useIsAdmin(team)
  const base = `/v1/teams/${team}`
  const tokens = useApi<List<Token>>(admin ? `${base}/list_access_tokens` : null)
  return (
    <Page title="Team settings">
      <Section
        title="Access tokens of the team"
        about="For programs that make projects and deployments, such as your own tools. They belong to the team, not to a person."
        actions={
          admin && (
            <Ask
              trigger={<Button size="sm" variant="outline">New token</Button>}
              title="New token for the team"
              about="It may do everything in this team."
              fields={[{ name: "name", label: "What it is for" }]}
              action="Create"
              run={async ({ name }) => {
                const made = await post<{ accessToken: string }>(`${base}/create_access_token`, { name })
                await refresh(`${base}/list_access_tokens`)
                return <Once text={made.accessToken}>Copy it now. It is not shown again.</Once>
              }}
            />
          )
        }
      >
        {!admin ? (
          <Nothing title="Only admins see these" />
        ) : tokens.error ? (
          <Failed error={tokens.error} />
        ) : tokens.data?.items.length === 0 ? (
          <Nothing title="No tokens" />
        ) : (
          <Tokens
            rows={tokens.data?.items ?? []}
            remove={async (id) => {
              await post(`${base}/delete_access_token`, { id: String(id) })
              await refresh(`${base}/list_access_tokens`)
            }}
          />
        )}
      </Section>
    </Page>
  )
}

type Deed = { actor: { kind: "member"; member_id: number } | { kind: "token"; token_id: number }; action: string; createTime: number; metadata: Record<string, unknown> | null }

export function Audit() {
  const team = useTeam()
  const admin = useIsAdmin(team)
  const members = useMembers(team).data?.items ?? []
  const first = useApi<List<Deed>>(admin ? `/v1/teams/${team}/list_audit_log_events?limit=50` : null)
  const [more, setMore] = useState<List<Deed>[]>([])
  const pages = first.data ? [first.data, ...more] : []
  const next = pages.at(-1)?.pagination.nextCursor
  if (!admin) return <Page title="Audit log"><Nothing title="Only admins see this" /></Page>
  if (first.error) return <Failed error={first.error} />
  if (!first.data) return <Loading />
  return (
    <Page title="Audit log" about="What people and tokens changed in this team. What happened inside of a deployment is in its own history.">
      {pages[0].items.length === 0 ? (
        <Nothing title="Nothing has happened yet" />
      ) : (
        <Rows>
          {pages.flatMap((p, i) =>
            p.items.map((d, j) => {
              const { actor } = d
              const who = actor.kind === "member" ? (members.find((m) => m.id === actor.member_id)?.email ?? `Member ${actor.member_id}`) : `Token ${actor.token_id}`
              return (
                <Row
                  key={`${i} ${j}`}
                  icon={History}
                  title={<span className="font-mono text-xs">{d.action}</span>}
                  about={Object.entries(d.metadata ?? {})
                    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
                    .join(", ")}
                >
                  <div className="text-right text-xs text-muted-foreground">
                    <div>{who}</div>
                    <Time at={d.createTime} />
                  </div>
                </Row>
              )
            })
          )}
        </Rows>
      )}
      {next && (
        <Act
          variant="outline"
          size="sm"
          className="self-center"
          run={async () => {
            const page = await get<List<Deed>>(`/v1/teams/${team}/list_audit_log_events?limit=50&cursor=${next}`)
            setMore([...more, page])
          }}
        >
          Show more
        </Act>
      )}
    </Page>
  )
}
