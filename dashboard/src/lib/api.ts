// The control plane's API, as the browser session of whoever is signed in.
import { forgetTyped } from "@/lib/remember"
import useSWR, { mutate } from "swr"

/// An answer that says no. `code` is for the program, the message for people.
export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function read<T>(r: Response): Promise<T> {
  const text = await r.text()
  let body: unknown
  try {
    body = text === "" ? null : JSON.parse(text)
  } catch {
    body = null
  }
  if (r.ok) return body as T
  const said = body as { code?: string; message?: string } | null
  throw new ApiError(r.status, said?.code ?? "", said?.message ?? `The server answered ${r.status}.`)
}

// The server takes the cookie only together with this header, which no other site can send.
const headers = { "opencvx-dashboard": "1" }

export const get = async <T>(path: string) => read<T>(await fetch(path, { headers }))

export const post = async <T = null>(path: string, body: unknown = {}, method = "POST") =>
  read<T>(await fetch(path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }))

/// What `path` answers, kept and shared between screens. `null` asks nothing. With `every` it is asked again after so many milliseconds,
/// as long as somebody looks.
export const useApi = <T>(path: string | null, every = 0) => useSWR<T, ApiError>(path, get, { refreshInterval: every, shouldRetryOnError: (e: ApiError) => !(e.status >= 400 && e.status < 500) })

/// Asks again for everything whose path begins like this.
export const refresh = (start: string) => mutate((key) => typeof key === "string" && key.startsWith(start))

/// Forgets everything, when another person signs in.
export const forget = () => {
  forgetTyped()
  return mutate(() => true, undefined, { revalidate: false })
}

export type Me = { id: number; email: string; name: string | null }
export type Team = { id: number; name: string; slug: string; creator: number | null }
export type Page<T> = { items: T[]; pagination: { hasMore: boolean; nextCursor: string | null } }
export type Project = { id: number; name: string; slug: string; teamId: number; teamSlug: string; createTime: number; prodDeploymentName: string | null; devDeploymentName: string | null }
export type Kind = "dev" | "prod" | "preview" | "custom"
export type Deployment = { id: number; name: string; createTime: number; deploymentType: Kind; projectId: number; creator: number | null; previewIdentifier: string | null; isDefault: boolean; reference: string; deploymentUrl: string; expiresAt: number | null }
export type Member = { id: number; name: string | null; email: string; role: "admin" | "developer" }
export type Token = { id: number; name: string; creationTime: number; lastUsedTime: number | null; expiresAt: number | null; creator: number | null }

export const useMe = () => useApi<Me>("/app/me")
export const useTeams = () => useApi<Team[]>("/api/teams")
export const useMembers = (team: string | number) => useApi<{ items: Member[] }>(`/v1/teams/${team}/list_members`)
/// Whether I am an admin of the team. Only to hide what would be refused: the server decides.
export function useIsAdmin(team: string | number) {
  const me = useMe().data
  return useMembers(team).data?.items.find((m) => m.id === me?.id)?.role === "admin"
}
