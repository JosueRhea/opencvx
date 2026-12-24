import { useState, type FormEvent, type ReactNode } from "react"
import { useNavigate, useParams, useSearchParams } from "react-router"
import { Failed, Fields, Loading, said, type Asked } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Spinner } from "@/components/ui/spinner"
import { forget, post, useApi } from "@/lib/api"

export const NEW_PASSWORD: Asked = { name: "password", label: "New password", type: "password", autoComplete: "new-password", about: "At least 10 characters." }

/// A card in the middle of the window with one form.
function Door({ title, about, fields, action, send, to, children }: { title: string; about?: ReactNode; fields: Asked[]; action: string; send: (given: Record<string, string>) => Promise<unknown>; to: string; children?: ReactNode }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const go = useNavigate()
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const given = Object.fromEntries([...new FormData(e.currentTarget)].map(([k, v]) => [k, String(v)]))
    setBusy(true)
    setError("")
    try {
      await send(given)
      await forget()
      go(to, { replace: true })
    } catch (x) {
      setError(said(x))
      setBusy(false)
    }
  }
  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <img src="/icon.svg" alt="" className="mb-2 size-9" />
          <CardTitle className="text-lg">
            <h1>{title}</h1>
          </CardTitle>
          {about && <CardDescription>{about}</CardDescription>}
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Fields fields={fields} />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" size="lg" disabled={busy}>
              {busy && <Spinner />}
              {action}
            </Button>
            {children}
          </form>
        </CardContent>
      </Card>
    </main>
  )
}

export function Login() {
  const next = useSearchParams()[0].get("next") ?? "/"
  return (
    <Door
      title="Sign in"
      action="Sign in"
      fields={[
        { name: "email", label: "Email", type: "email", autoComplete: "username" },
        { name: "password", label: "Password", type: "password", autoComplete: "current-password" },
      ]}
      send={(given) => post("/app/login", given)}
      // Only to a page of ours, whatever the address says.
      to={/^\/(?![/\\])/.test(next) ? next : "/"}
    >
      <p className="text-xs text-muted-foreground">No password yet, or forgotten? Ask whoever runs this server for a link.</p>
    </Door>
  )
}

export function Welcome() {
  const { token } = useParams()
  const link = useApi<{ email: string }>(`/app/welcome/${token}`)
  if (link.error) return <Failed error={link.error} />
  if (!link.data) return <Loading />
  return (
    <Door
      title="Welcome"
      about={
        <>
          Choose a password for <b className="font-medium text-foreground">{link.data.email}</b>.
        </>
      }
      action="Continue"
      fields={[NEW_PASSWORD]}
      send={(given) => post(`/app/welcome/${token}`, given)}
      to="/"
    />
  )
}

export function Invite() {
  const { token } = useParams()
  const link = useApi<{ email: string; team: string; teamSlug: string; needs: "nothing" | "password" | "newPassword" }>(`/app/invite/${token}`)
  if (link.error) return <Failed error={link.error} />
  if (!link.data) return <Loading />
  const { email, team, teamSlug, needs } = link.data
  return (
    <Door
      title={`Join ${team}`}
      about={
        <>
          <b className="font-medium text-foreground">{email}</b> is invited to this team.
        </>
      }
      action="Join"
      fields={needs === "nothing" ? [] : needs === "password" ? [{ name: "password", label: "Your password", type: "password", autoComplete: "current-password" }] : [NEW_PASSWORD]}
      send={(given) => post(`/app/invite/${token}`, given)}
      to={`/t/${teamSlug}`}
    />
  )
}
