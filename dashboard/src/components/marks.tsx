// Small signs that mean the same everywhere.
import { Eye, OctagonAlert, PencilLine, Webhook, Zap, type LucideIcon } from "lucide-react"
import { CopyButton } from "@/components/common"
import type { Kind } from "@/lib/api"
import type { Udf } from "@/lib/metrics"
import { cn } from "@/lib/utils"

/// The ring of the logo, filled as far as people depend on the deployment: production is full.
export const Ring = ({ kind }: { kind: Kind }) => (
  <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 text-foreground" aria-hidden>
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
    {kind === "prod" && <circle cx="8" cy="8" r="3.5" fill="currentColor" />}
    {(kind === "custom" || kind === "preview") && <path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />}
  </svg>
)

const KINDS: Record<Udf, [LucideIcon, string]> = { query: [Eye, "Query"], mutation: [PencilLine, "Mutation"], action: [Zap, "Action"], http: [Webhook, "HTTP action"] }
export const kindName = (k: Udf) => KINDS[k][1]
export const hue = (k: Udf) => `var(--k-${k})`
export function KindMark({ kind }: { kind: Udf }) {
  const [I, name] = KINDS[kind]
  return (
    <span role="img" aria-label={name} title={name} className="inline-flex size-5 shrink-0 items-center justify-center rounded-[5px]" style={{ color: `color-mix(in oklab, ${hue(kind)} 70%, var(--foreground))`, background: `color-mix(in oklab, ${hue(kind)} 22%, transparent)` }}>
      <I className="size-3" strokeWidth={2.25} />
    </span>
  )
}

export const Dot = ({ state }: { state: "good" | "bad" | "waiting" }) => <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", { good: "bg-(--good)", bad: "bg-(--chart-bad)", waiting: "bg-(--waiting)" }[state])} />

/// An error with the way it took through the code.
export function Stack({ children }: { children: string }) {
  const [first, ...rest] = children.split("\n")
  return (
    <div className="flex items-start gap-2.5 rounded-lg bg-destructive/6 py-2.5 pr-2 pl-3.5 dark:bg-destructive/12">
      <OctagonAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
      <pre className="max-h-72 min-w-0 flex-1 overflow-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap"><span className="font-medium text-destructive">{first}</span>{rest.length > 0 && <span className="text-muted-foreground">{`\n${rest.join("\n")}`}</span>}</pre>
      <CopyButton text={children} label="Copy the error" />
    </div>
  )
}
