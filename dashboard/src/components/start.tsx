// From an empty project to an app that runs, and what a deployment shows until then.
import { Check, KeyRound } from "lucide-react"
import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { Act, Code, Said } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { post, useApi, useMe, type Page, type Token } from "@/lib/api"
import { useDeployment, useDeploymentInfo } from "@/lib/deployment"
import { cn } from "@/lib/utils"

const INSTALL = "curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/cli.sh | sh"

/// What to type to use this server from a command line, with nothing but Convex's own.
export const CommandLine = () => <Code>{`export CONVEX_PROVISION_HOST=${location.origin}\nnpx convex login --override-auth-url ${location.origin}\nnpx convex dev`}</Code>

const Waiting = ({ children }: { children: string }) => <p role="status" className="flex items-center gap-2 text-muted-foreground"><Spinner className="size-3.5" aria-hidden />{children}</p>

const Step = ({ n, done, title, children }: { n: number; done?: boolean; title: string; children: ReactNode }) => (
  <li className="flex gap-3">
    <span className={cn("flex size-5 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums", done && "border-transparent bg-(--good) text-white dark:text-background")}>{done ? <Check className="size-3" strokeWidth={3} aria-label="Done" /> : n}</span>
    <div className="flex min-w-0 flex-1 flex-col gap-1.5"><h3 className={cn("font-medium", done && "text-muted-foreground")}><Said>{title}</Said></h3>{!done && children}</div>
  </li>
)

/// The way from a folder on somebody's computer to a deployment of their own. A step that is done is ticked by itself. With `again`
/// nothing is, for one more folder.
export function Connect({ to, again }: { to: string; again?: boolean }) {
  // Browsers have tokens too, but only a command line needs to log in here.
  const tokens = useApi<Page<Token>>("/v1/list_personal_access_tokens", again ? 0 : 3000).data?.items
  const known = !again && !!tokens?.some((t) => t.name !== "browser")
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ol className="flex flex-col gap-4">
        <Step n={1} done={known} title="Get the `opencvx` command, for macOS and Linux"><Code>{INSTALL}</Code></Step>
        <Step n={2} done={known} title="Log in to this server"><Code>{`opencvx login ${location.origin}`}</Code></Step>
        <Step n={3} title="In the folder of your app"><Code>{`opencvx dev --project ${to}`}</Code></Step>
      </ol>
      {!again && <Waiting>{known ? "Waiting for the first deploy" : "Waiting for your login"}</Waiting>}
      <details className="text-muted-foreground">
        <summary className="w-fit cursor-pointer outline-none hover:text-foreground focus-visible:underline">Without installing anything, with Convex&apos;s own CLI</summary>
        <div className="mt-2 text-foreground"><CommandLine /></div>
      </details>
    </div>
  )
}

export const ConnectAnother = ({ to }: { to: string }) => (
  <Dialog>
    <DialogTrigger asChild><Button size="sm" variant="outline">Connect a folder</Button></DialogTrigger>
    <DialogContent className="sm:max-w-xl">
      <DialogHeader><DialogTitle>Connect a folder</DialogTitle><DialogDescription>Another computer, or another copy of the app. It uses your development deployment.</DialogDescription></DialogHeader>
      <Connect to={to} again />
    </DialogContent>
  </Dialog>
)

/// What a build server needs to deploy with a key.
export const withKey = (key: string) => `export CONVEX_PROVISION_HOST=${location.origin}\nexport CONVEX_DEPLOY_KEY='${key}'\nnpx convex deploy`

/// A deployment without code. As soon as there is some, the page changes by itself.
export function Undeployed() {
  const d = useDeployment()
  const me = useMe().data
  const info = useDeploymentInfo(d.name).data
  const [key, setKey] = useState("")
  if (!info || !me) return null
  const own = info.deploymentType === "dev" && info.isDefault && info.creator === me.id, project = `/t/${d.place.team}/p/${d.place.project}`
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-base font-semibold tracking-tight">Nothing is deployed here yet</h1>
        <p className="text-muted-foreground">Your tables, functions and logs appear here as soon as there is something.</p>
      </div>
      {own ? <Connect to={`${d.place.team}/${d.place.project}`} /> : (
        <>
          {info.deploymentType === "prod" && info.isDefault && (
            <section className="flex flex-col gap-2">
              <h2 className="font-medium">From the folder of your app</h2>
              <Code>opencvx deploy</Code>
              <p className="text-muted-foreground">The folder is not connected yet? <Link to={project} className="text-foreground underline underline-offset-4">Do that first</Link>.</p>
            </section>
          )}
          <section className="flex flex-col gap-2">
            <h2 className="font-medium">From a build server, with a key</h2>
            {key ? <><Code>{withKey(key)}</Code><p className="text-muted-foreground">Copy it now. The key is not shown again, and may do everything with this deployment.</p></> : (
              <div><Act size="sm" variant="outline" run={async () => setKey((await post<{ deployKey: string }>(`/v1/deployments/${d.name}/create_deploy_key`, { name: "First deploy" })).deployKey)}><KeyRound />Make a deploy key</Act></div>
            )}
          </section>
          <Waiting>Waiting for the first deploy</Waiting>
        </>
      )}
    </div>
  )
}
