import { KeyRound, Plus, Settings, Trash2 } from "lucide-react"
import { useState } from "react"
import { Link, useNavigate, useParams } from "react-router"
import { Act, Ask, Confirm, Failed, KindBadge, Loading, Nothing, Once, Page, Row, Rows, Said, Section, Time } from "@/components/common"
import { Doing, Door, usePulses } from "@/components/door"
import { Ring } from "@/components/marks"
import { Connect, ConnectAnother } from "@/components/start"
import { Button } from "@/components/ui/button"
import { post, refresh, useApi, useMe, useMembers, type Deployment, type Kind, type Page as List, type Project, type Token } from "@/lib/api"
import { Tokens } from "@/pages/account"

function useProject() {
  const { team = "", project = "" } = useParams()
  return { team, slug: project, ...useApi<Project>(`/v1/teams/${team}/projects/${project}`) }
}

const ORDER: Kind[] = ["prod", "custom", "dev", "preview"]

export function ProjectPage() {
  const { team, slug, data: p, error } = useProject()
  const go = useNavigate()
  const base = p && `/v1/projects/${p.id}`
  const me = useMe().data
  const [waiting, setWaiting] = useState(true)
  // While somebody connects a folder, this page notices.
  const all = useApi<Deployment[]>(base ? `${base}/list_deployments` : null, waiting ? 3000 : 0)
  const pulses = usePulses(all.data?.map((d) => d.name) ?? [], waiting ? 3000 : undefined)
  const members = useMembers(team).data?.items ?? []
  if (error ?? all.error) return <Failed error={error ?? all.error} />
  if (!p || !all.data || !me) return <Loading />
  const list = all.data.toSorted((a, b) => ORDER.indexOf(a.deploymentType) - ORDER.indexOf(b.deploymentType) || a.createTime - b.createTime)
  const prod = list.find((d) => d.deploymentType === "prod" && d.isDefault), dev = list.find((d) => d.deploymentType === "dev" && d.isDefault && d.creator === me.id)
  const others = list.filter((d) => d !== prod && d !== dev)
  const connected = !!dev && !!pulses?.[dev.name]?.deployed
  if (pulses && waiting === connected) setWaiting(!connected)
  const create = (
    <Ask
      trigger={<Button size="sm" variant="outline"><Plus />New deployment</Button>}
      title="New deployment"
      about="Each deployment has its own data, functions, files and settings."
      fields={[
        {
          name: "type",
          label: "Kind",
          value: prod ? "custom" : "prod",
          of: [
            { value: "prod", label: "Production" },
            { value: "dev", label: "Development" },
            { value: "preview", label: "Preview, for two weeks" },
            { value: "custom", label: "Custom, such as staging" },
          ],
        },
        { name: "reference", label: "Reference", optional: true, placeholder: "staging", about: "A name of your own to choose it with. Without one it becomes the default production or development." },
      ]}
      action="Create"
      run={async ({ type, reference }) => {
        const made = await post<Deployment>(`${base}/create_deployment`, { type, ...(reference ? { reference } : {}) })
        await refresh("/v1/")
        go(`/d/${made.name}`)
      }}
    />
  )
  const missing = "flex flex-col justify-center gap-0.5 rounded-lg border border-dashed p-3.5"
  return (
    <Page
      title={p.name}
      actions={
        <>
          {connected && <ConnectAnother to={`${team}/${slug}`} />}
          {create}
          <Button size="sm" variant="outline" asChild><Link to={`/t/${team}/p/${slug}/settings`}><Settings />Settings</Link></Button>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        {prod ? <Door name={prod.name} kind="prod" title="Production" pulses={pulses} /> : <div className={missing}><span className="font-medium">Production</span><span className="text-muted-foreground"><Said>The first `opencvx deploy` makes it.</Said></span></div>}
        {dev ? <Door name={dev.name} kind="dev" title="Your development" pulses={pulses} /> : <div className={missing}><span className="font-medium">Your development</span><span className="text-muted-foreground">A deployment of your own to try things in. It is made when you connect a folder.</span></div>}
      </div>
      {pulses && !connected && (
        <Section title="Connect your app" about="Then every change you save is deployed to your development.">
          <div className="rounded-lg border bg-card p-4"><Connect to={`${team}/${slug}`} /></div>
        </Section>
      )}
      {others.length > 0 && (
        <Section title="Other deployments">
          <Rows>
            {others.map((d) => {
              const pulse = pulses?.[d.name], by = d.creator ? (members.find((m) => m.id === d.creator)?.email ?? "somebody who left") : null
              return (
                <Row
                  key={d.id}
                  icon={<Ring kind={d.deploymentType} />}
                  to={pulses && !pulse ? undefined : `/d/${d.name}`}
                  title={<>{d.deploymentType === "dev" && d.isDefault ? `Development of ${by}` : d.reference}<KindBadge kind={d.deploymentType} /></>}
                  about={<>{d.name}, made <Time at={d.createTime} />{by && !(d.deploymentType === "dev" && d.isDefault) && ` by ${by}`}{d.expiresAt && <>, ends <Time at={d.expiresAt} /></>}</>}
                >
                  <span className="hidden text-xs sm:block">{pulse ? <Doing pulse={pulse} /> : pulses && <span className="text-muted-foreground">Only for admins</span>}</span>
                </Row>
              )
            })}
          </Rows>
        </Section>
      )}
    </Page>
  )
}

type Default = { name: string; value: string; deploymentTypes: Kind[] }

export function ProjectSettings() {
  const { team, data: p, error } = useProject()
  const go = useNavigate()
  const base = p && `/v1/projects/${p.id}`
  const env = useApi<List<Default>>(base ? `${base}/list_default_environment_variables` : null)
  const keys = useApi<{ items: Token[] }>(base ? `${base}/list_preview_deploy_keys` : null)
  if (error) return <Failed error={error} />
  if (!p || !base) return <Loading />
  return (
    <Page
      title="Project settings"
      about={p.name}
      actions={
        <Ask
          trigger={<Button size="sm" variant="outline">Rename</Button>}
          title="Rename the project"
          fields={[
            { name: "name", label: "Name", value: p.name },
            { name: "slug", label: "Slug", value: p.slug, about: "It is part of addresses and of `npx convex dev --project`." },
          ]}
          action="Save"
          run={async (given) => {
            const now = await post<Project>(base, given, "PATCH")
            await refresh("/v1/")
            go(`/t/${team}/p/${now.slug}/settings`, { replace: true })
          }}
          done="Saved."
        />
      }
    >
      <Section
        title="Default environment variables"
        about="New deployments begin with these. Those that exist stay as they are."
        actions={
          <Ask
            trigger={<Button size="sm" variant="outline">Add</Button>}
            title="Default environment variable"
            fields={[
              { name: "name", label: "Name", placeholder: "OPENAI_API_KEY" },
              { name: "value", label: "Value" },
              { name: "deploymentType", label: "For new deployments of the kind", of: [{ value: "dev", label: "Development" }, { value: "preview", label: "Preview" }, { value: "prod", label: "Production" }, { value: "custom", label: "Custom" }] },
            ]}
            action="Save"
            run={async (change) => {
              await post(`${base}/update_default_environment_variables`, { changes: [change] })
              await refresh(`${base}/list_default`)
            }}
          />
        }
      >
        {env.error ? (
          <Failed error={env.error} />
        ) : !env.data?.items.length ? (
          <Nothing title="None yet" />
        ) : (
          <Rows>
            {env.data.items.map((v) => (
              <Row key={v.name + v.value} icon={KeyRound} title={<span className="font-mono text-xs">{v.name}</span>} about={<Hidden>{v.value}</Hidden>}>
                {v.deploymentTypes.map((k) => (
                  <KindBadge key={k} kind={k} />
                ))}
                <Act
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Delete ${v.name}`}
                  run={async () => {
                    await post(`${base}/update_default_environment_variables`, { changes: v.deploymentTypes.map((deploymentType) => ({ name: v.name, deploymentType })) })
                    await refresh(`${base}/list_default`)
                  }}
                >
                  <Trash2 />
                </Act>
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      <Section
        title="Preview deploy keys"
        about="For a build of every branch: with CONVEX_DEPLOY_KEY set to one, `npx convex deploy` makes a preview deployment."
        actions={
          <Ask
            trigger={<Button size="sm" variant="outline">New key</Button>}
            title="New preview deploy key"
            fields={[{ name: "name", label: "What it is for", placeholder: "Vercel" }]}
            action="Create"
            run={async (given) => {
              const made = await post<{ previewDeployKey: string }>(`${base}/create_preview_deploy_key`, given)
              await refresh(`${base}/list_preview`)
              return <Once text={made.previewDeployKey}>Set CONVEX_DEPLOY_KEY to this, and CONVEX_PROVISION_HOST to {location.origin}. The key is not shown again.</Once>
            }}
          />
        }
      >
        {!keys.data?.items.length ? (
          <Nothing title="No keys" />
        ) : (
          <Tokens
            rows={keys.data.items}
            remove={async (id) => {
              await post(`${base}/delete_preview_deploy_key`, { id: String(id) })
              await refresh(`${base}/list_preview`)
            }}
          />
        )}
      </Section>
      <Section title="Delete" about="Deletes every deployment of the project with its data, files and backups.">
        <div>
          <Confirm
            trigger={
              <Button variant="destructive">Delete the project</Button>
            }
            title={`Delete ${p.name}?`}
            action="Delete everything"
            type={p.slug}
            run={async () => {
              await post(`${base}/delete`)
              await refresh("/v1/")
              go(`/t/${team}`, { replace: true })
            }}
            done="The project is deleted."
          >
            All of its deployments go, with all of their data and backups. Nobody can bring them back.
          </Confirm>
        </div>
      </Section>
    </Page>
  )
}

/// A secret that shows itself on demand.
export function Hidden({ children }: { children: string }) {
  const [open, setOpen] = useState(false)
  return (
    <button type="button" className="rounded text-left font-mono break-all outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setOpen(!open)} title={open ? "Hide" : "Show"}>
      {open ? children : "••••••••"}
    </button>
  )
}
