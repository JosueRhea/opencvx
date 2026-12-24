import { ChartColumn, EyeOff, Plus } from "lucide-react"
import useSWR from "swr"
import { Act, Ask, Code, Confirm, Failed, Once, Row, Rows, Section, Time } from "@/components/common"
import { Button } from "@/components/ui/button"
import { useDeployment } from "@/lib/deployment"
import { Tokens } from "@/pages/account"

type State = { enabled: boolean; hidden: string[]; asOf?: number | null; problem?: string | null }
type Key = { id: string; name: string; creationTime: number; lastUsedTime: number | null }

/// SQL over a copy of the data: whether there is one, what is not in it, and who may ask it.
export function Analytics() {
  const d = useDeployment()
  const state = useSWR([d.name, "analytics"], () => d.ask<State>("/api/v1/analytics"))
  const on = state.data?.enabled === true
  const keys = useSWR(on ? [d.name, "analytics keys"] : null, () => d.ask<{ keys: Key[] }>("/api/v1/analytics/keys"))
  const set = async (to: { enabled: boolean; hidden?: string[] }) => void (await state.mutate(await d.ask<State>("/api/v1/analytics", { method: "PUT", body: to }), { revalidate: false }))
  if (state.error) return <Section title="Analytics"><Failed error={state.error} /></Section>
  if (!state.data) return null
  const { hidden, asOf, problem } = state.data
  return (
    <Section
      title="Analytics"
      about="Count, sum and join all of the data with SQL. It reads a copy, so the app does not wait for it."
      actions={
        on ? (
          <Ask
            trigger={<Button size="sm" variant="outline"><Plus />New key</Button>}
            title="New key for analytics"
            about="It may read everything in the copy, and do nothing else."
            fields={[{ name: "name", label: "What it is for", placeholder: "Reports" }]}
            action="Create"
            run={async (body) => {
              const made = await d.ask<{ key: string }>("/api/v1/analytics/keys", { body })
              await keys.mutate()
              return <Once text={made.key}>Send it as “Authorization: Convex KEY”. It is not shown again.</Once>
            }}
          />
        ) : (
          <Act size="sm" variant="outline" run={() => set({ enabled: true })} done="The copy is made with the first query.">Turn on</Act>
        )
      }
    >
      {on && (
        <div className="flex flex-col gap-3">
          <Code>{`curl ${d.url}/api/v1/analytics/query -H "Authorization: Convex $KEY" -H "Content-Type: application/json" -d '{"sql": "SELECT count(*) FROM my_table"}'`}</Code>
          <Rows>
            <Row icon={ChartColumn} title="The copy" about={problem ? problem : asOf ? <>As the data was <Time at={asOf} />. A query brings it up to date.</> : "It is made or brought up to date with the next query."}>
              <Confirm trigger={<Button size="sm" variant="outline">Turn off</Button>} title="Turn analytics off?" action="Turn off" run={() => set({ enabled: false })} done="The copy will be deleted.">
                Queries are refused from then on. The data itself stays as it is.
              </Confirm>
            </Row>
            <Row icon={EyeOff} title="Left out" about={hidden.length ? hidden.join(", ") : "Nothing: every table and field is in the copy."}>
              <Ask
                trigger={<Button size="sm" variant="outline">Change</Button>}
                title="Leave out of the copy"
                about="Tables and fields that no query is to see."
                fields={[{ name: "hidden", label: "Tables and fields", type: "lines", optional: true, value: hidden.join("\n"), placeholder: "sessions\nusers.email", about: "One in each line. The copy is made again." }]}
                action="Save"
                run={({ hidden }) => set({ enabled: true, hidden: hidden.split("\n").map((l) => l.trim()).filter(Boolean) })}
                done="Saved."
              />
            </Row>
          </Rows>
          {!!keys.data?.keys.length && <Tokens rows={keys.data.keys.map((k) => ({ ...k, id: Number(k.id), expiresAt: null, creator: null }))} remove={async (id) => { await d.ask(`/api/v1/analytics/keys/${id}`, { method: "DELETE" }); await keys.mutate() }} />}
        </div>
      )}
    </Section>
  )
}
