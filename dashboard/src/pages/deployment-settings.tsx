import { ArrowRightLeft, KeyRound, Pause, Pencil, Play, Plus, Trash2, Zap } from "lucide-react"
import { useNavigate } from "react-router"
import useSWR from "swr"
import { Act, Ask, Code, Confirm, KindBadge, Loading, Nothing, Once, Page, Row, Rows, Section } from "@/components/common"
import { Button } from "@/components/ui/button"
import { post, refresh, useApi, useIsAdmin, type Page as List, type Project, type Token } from "@/lib/api"
import { useDeployment, useDeploymentInfo, useSystem } from "@/lib/deployment"
import { Tokens } from "@/pages/account"
import { Hidden } from "@/pages/project"

export function DeploymentSettings() {
  const d = useDeployment()
  const go = useNavigate()
  const base = `/v1/deployments/${d.name}`
  const info = useDeploymentInfo(d.name).data
  const site = useSystem<string>("convexSiteUrl")
  const state = useSystem<{ state: string }>("deploymentState:deploymentState")?.state
  const vars = useSystem<{ _id: string; name: string; value: string }[]>("listEnvironmentVariables")
  const keys = useApi<Token[]>(`${base}/list_deploy_keys`)
  const reuse = useSWR([d.name, "reuse"], () => d.ask<{ on: boolean }>("/_opencvx/reuse"))
  const setReuse = async (on: boolean) => { await d.ask("/_opencvx/reuse", { body: { on } }); await reuse.mutate() }
  const admin = useIsAdmin(d.place.teamId)
  const projects = useApi<List<Project>>(admin ? `/v1/teams/${d.place.teamId}/projects?limit=1000` : null).data?.items.filter((p) => p.id !== d.place.projectId) ?? []
  const project = `/t/${d.place.team}/p/${d.place.project}`
  const set = (changes: { name: string; value?: string }[]) => d.ask("/api/update_environment_variables", { body: { changes } })
  if (!info || !vars) return <Loading />
  return (
    <Page
      title="Settings"
      about={<span className="flex flex-wrap items-center gap-2">{d.name}<KindBadge kind={info.deploymentType} />{info.reference}</span>}
      actions={
        <Ask
          trigger={<Button size="sm" variant="outline">Change</Button>}
          title="Change this deployment"
          fields={[
            { name: "reference", label: "Reference", value: info.reference, about: "To choose it with: `npx convex deployment select`." },
            { name: "deploymentType", label: "Kind", value: info.deploymentType, of: [{ value: "prod", label: "Production" }, { value: "dev", label: "Development" }, { value: "preview", label: "Preview" }, { value: "custom", label: "Custom" }] },
          ]}
          action="Save"
          run={async ({ reference, deploymentType }) => {
            await post(base, { ...(reference !== info.reference ? { reference } : {}), ...(deploymentType !== info.deploymentType ? { deploymentType } : {}) }, "PATCH")
            await Promise.all([refresh("/v1/"), refresh("/api/deployment/")])
          }}
          done="Saved."
        />
      }
    >
      <Section title="Addresses" about="For the client, and for HTTP actions.">
        <Code>{d.url}</Code>
        {site && <Code>{site}</Code>}
      </Section>
      <Section
        title="Environment variables"
        about="Functions read them with process.env."
        actions={
          <>
            <Paste set={set} />
            <Ask trigger={<Button size="sm" variant="outline"><Plus />Add</Button>} title="Environment variable" fields={[{ name: "name", label: "Name", placeholder: "OPENAI_API_KEY" }, { name: "value", label: "Value" }]} action="Save" run={async ({ name, value }) => void (await set([{ name, value }]))} />
          </>
        }
      >
        {vars.length === 0 ? <Nothing title="None yet" /> : (
          <Rows>
            {vars.map((v) => (
              <Row key={v._id} icon={KeyRound} title={<span className="font-mono text-xs">{v.name}</span>} about={<Hidden>{v.value}</Hidden>}>
                <Ask trigger={<Button size="icon-sm" variant="ghost" aria-label={`Change ${v.name}`}><Pencil /></Button>} title={v.name} fields={[{ name: "value", label: "Value", value: v.value }]} action="Save" run={async ({ value }) => void (await set([{ name: v.name, value }]))} />
                <Confirm trigger={<Button size="icon-sm" variant="ghost" aria-label={`Delete ${v.name}`}><Trash2 /></Button>} title={`Delete ${v.name}?`} action="Delete" run={() => set([{ name: v.name }])}>
                  Functions that read it get undefined.
                </Confirm>
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      <Section
        title="Deploy keys"
        about="For a build server: with CONVEX_DEPLOY_KEY set to one, `npx convex deploy` deploys here."
        actions={
          <Ask
            trigger={<Button size="sm" variant="outline"><Plus />New key</Button>}
            title="New deploy key"
            about="It may do everything with this deployment."
            fields={[{ name: "name", label: "What it is for", placeholder: "GitHub" }]}
            action="Create"
            run={async (given) => {
              const made = await post<{ deployKey: string }>(`${base}/create_deploy_key`, given)
              await keys.mutate()
              return <Once text={made.deployKey}>Set CONVEX_DEPLOY_KEY to this, and CONVEX_PROVISION_HOST to {location.origin}. The key is not shown again.</Once>
            }}
          />
        }
      >
        {!keys.data?.length ? <Nothing title="No keys" /> : (
          <Tokens rows={keys.data} remove={async (id) => { await post(`${base}/delete_deploy_key`, { id: String(id) }); await keys.mutate() }} />
        )}
      </Section>
      <Section title="Speed">
        <Rows>
          <Row icon={Zap} title={reuse.data?.on ? "Code stays loaded between calls" : "Every call loads the code anew"} about="As if each file with queries or mutations had experimental_reuseContext = true. A large app gets many times faster. Without it, only the files that have that line stay loaded, as in Convex.">
            {reuse.data?.on ? (
              <Act variant="outline" size="sm" run={() => setReuse(false)} done="Every call loads the code anew.">Turn off</Act>
            ) : (
              <Confirm trigger={<Button variant="outline" size="sm" disabled={!reuse.data}>Keep it loaded</Button>} title="Keep the code loaded?" action="Keep it loaded" run={() => setReuse(true)} done="The code stays loaded.">
                Variables outside of functions then keep their values from one call to the next, also when the next call is of somebody else. Do this only if none of them holds anything about a user. It counts for the app’s own queries and mutations, and for components in its own folder, not for actions and not for components of packages.
              </Confirm>
            )}
          </Row>
        </Rows>
      </Section>
      <Section title="Take care">
        <Rows>
          <Row icon={state === "paused" ? Play : Pause} title={state === "paused" ? "It is paused" : "Pause"} about="While it is paused no function runs, crons neither. The data stays.">
            <Act variant="outline" size="sm" disabled={!state} run={() => d.ask(`/api/v1/${state === "paused" ? "unpause" : "pause"}_deployment`, { method: "POST" })}>{state === "paused" ? "Resume" : "Pause"}</Act>
          </Row>
          {projects.length > 0 && (
            <Row icon={ArrowRightLeft} title="Move to another project" about="Its address, data and keys stay the same.">
              <Ask
                trigger={<Button variant="outline" size="sm">Move</Button>}
                title="Move this deployment"
                fields={[{ name: "to", label: "Project", of: projects.map((p) => ({ value: String(p.id), label: p.name })) }]}
                action="Move"
                run={async ({ to }) => {
                  await post(`${base}/transfer`, { destinationProjectId: Number(to) })
                  await Promise.all([refresh("/v1/"), refresh("/api/deployment/")])
                }}
                done="It is moved."
              />
            </Row>
          )}
          <Row icon={Trash2} title="Delete this deployment" about="With all of its documents, files and backups.">
            <Confirm
              trigger={<Button variant="destructive" size="sm">Delete</Button>}
              title={`Delete ${d.name}?`}
              action="Delete everything"
              type={d.name}
              run={async () => {
                await post(`${base}/delete`)
                go(project, { replace: true })
                await refresh("/v1/")
              }}
              done="The deployment is deleted."
            >
              Nobody can bring it back.
            </Confirm>
          </Row>
        </Rows>
      </Section>
    </Page>
  )
}

/// Many variables at once, as they stand in a file `.env`.
function Paste({ set }: { set: (changes: { name: string; value: string }[]) => Promise<unknown> }) {
  return (
    <Ask
      trigger={<Button size="sm" variant="ghost">Paste many</Button>}
      title="Paste environment variables"
      about="As in a file .env: NAME=value, one in each line."
      fields={[{ name: "text", label: "Variables", type: "lines" }]}
      action="Save"
      run={async ({ text }) => {
        const all = text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l !== "" && !l.startsWith("#"))
          .map((l) => {
            const [, name, value] = /^(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(l) ?? []
            if (!name) throw new Error(`This is not NAME=value: ${l.slice(0, 40)}`)
            const quoted = /^(["'])(.*)\1$/.exec(value)
            return { name, value: quoted ? quoted[2] : value }
          })
        await set(all)
      }}
    />
  )
}
