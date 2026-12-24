import { KeyRound, Users } from "lucide-react"
import { useState } from "react"
import { useNavigate, useSearchParams } from "react-router"
import { Ask, Code, Confirm, Failed, Loading, Once, Page, Row, Rows, Section, Time, attempt } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { post, refresh, useApi, useMe, useTeams, type Page as List, type Token, type Team } from "@/lib/api"
import { NEW_PASSWORD } from "@/pages/sign-in"

/// What to type to use this server from a command line.
export const CommandLine = () => <Code>{`export CONVEX_PROVISION_HOST=${location.origin}\nnpx convex login --override-auth-url ${location.origin}\nnpx convex dev`}</Code>

/// Tokens of a person or of a team, and a way to take them back.
export const Tokens = ({ rows, remove }: { rows: Token[]; remove: (id: number) => Promise<unknown> }) => (
  <Rows>
    {rows.map((t) => (
      <Row
        key={t.id}
        icon={KeyRound}
        title={t.name}
        about={
          <>
            Made <Time at={t.creationTime} />, {t.lastUsedTime ? <>used <Time at={t.lastUsedTime} /></> : "never used"}
            {t.expiresAt && <>, ends <Time at={t.expiresAt} /></>}
          </>
        }
      >
        <Confirm trigger={<Button variant="outline" size="sm">Revoke</Button>} title={`Revoke “${t.name}”?`} action="Revoke" run={() => remove(t.id)} done="It no longer works.">
          Whatever uses it stops working at once.
        </Confirm>
      </Row>
    ))}
  </Rows>
)

export function Account() {
  const me = useMe().data
  const teams = useTeams()
  const tokens = useApi<List<Token>>("/v1/list_personal_access_tokens")
  const go = useNavigate()
  if (!me) return <Loading />
  return (
    <Page
      title="Your account"
      about={me.email}
      actions={
        <Ask
          trigger={<Button size="sm" variant="outline">Change password</Button>}
          title="Change your password"
          about="Other browsers are signed out."
          fields={[{ name: "old", label: "Password until now", type: "password", autoComplete: "current-password" }, NEW_PASSWORD]}
          action="Change it"
          run={async (given) => {
            await post("/app/password", given)
          }}
          done="The password is changed."
        />
      }
    >
      <Section title="Command line" about="Run this once in the folder of an app. The login opens a page here that asks you to confirm.">
        <CommandLine />
      </Section>
      <Section
        title="Teams"
        actions={
          <Ask
            trigger={<Button size="sm" variant="outline">New team</Button>}
            title="New team"
            about="A team holds projects, and people whom you invite."
            fields={[{ name: "name", label: "Name" }]}
            action="Create"
            run={async ({ name }) => {
              const team = await post<Team>("/v1/teams/create_team", { name })
              await refresh("/api/teams")
              go(`/t/${team.slug}`)
            }}
          />
        }
      >
        <Rows>{teams.data?.map((t) => <Row key={t.id} icon={Users} to={`/t/${t.slug}`} title={t.name} about={t.slug} />)}</Rows>
      </Section>
      <Section
        title="Access tokens"
        about="They do everything that you can, for scripts and for the logins of your command lines."
        actions={
          <Ask
            trigger={<Button size="sm" variant="outline">New token</Button>}
            title="New access token"
            fields={[{ name: "name", label: "What it is for" }]}
            action="Create"
            run={async ({ name }) => {
              const made = await post<{ accessToken: string }>("/v1/create_personal_access_token", { name })
              await refresh("/v1/list_personal")
              return <Once text={made.accessToken}>Copy it now. It is not shown again.</Once>
            }}
          />
        }
      >
        {tokens.error ? (
          <Failed error={tokens.error} />
        ) : (
          <Tokens
            rows={tokens.data?.items ?? []}
            remove={async (id) => {
              await post("/v1/delete_personal_access_token", { id: String(id) })
              await refresh("/v1/list_personal")
            }}
          />
        )}
      </Section>
    </Page>
  )
}

/// Lets a command line in that shows a code: `convex login` opens this page.
export function Device() {
  const [search, setSearch] = useSearchParams()
  const code = search.get("code") ?? ""
  const [answer, setAnswer] = useState<boolean | null>(null)
  const [typed, setTyped] = useState("")
  const decide = async (yes: boolean) => {
    if (await attempt(() => post("/app/device", { code, allow: yes }))) setAnswer(yes)
  }
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-md">
        {answer !== null ? (
          <CardHeader>
            <CardTitle>{answer ? "It is logged in" : "It was not let in"}</CardTitle>
            <CardDescription>You can close this window.</CardDescription>
          </CardHeader>
        ) : code === "" ? (
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault()
              setSearch({ code: typed.trim() })
            }}
          >
            <CardHeader>
              <CardTitle>Log in a command line</CardTitle>
              <CardDescription>Type the code that it shows.</CardDescription>
            </CardHeader>
            <CardContent>
              <Input aria-label="Code" autoFocus required autoComplete="off" className="font-mono tracking-widest uppercase" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </CardContent>
            <CardFooter>
              <Button type="submit">Continue</Button>
            </CardFooter>
          </form>
        ) : (
          <>
            <CardHeader>
              <CardTitle>Log in a command line?</CardTitle>
              <CardDescription>
                Go on only if you have just run <code>convex login</code> yourself and it shows this code. It will be able to do everything that you can.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Badge variant="outline" className="h-auto px-4 py-2 font-mono text-xl tracking-widest">
                {code}
              </Badge>
            </CardContent>
            <CardFooter className="gap-2">
              <Button onClick={() => decide(true)}>Log it in</Button>
              <Button variant="outline" onClick={() => decide(false)}>
                Cancel
              </Button>
            </CardFooter>
          </>
        )}
      </Card>
    </div>
  )
}
