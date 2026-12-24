import { Globe, Plus } from "lucide-react"
import { Act, Ask, Code, Confirm, Failed, Loading, Nothing, Page, Row, Rows, Section } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { post, useApi } from "@/lib/api"
import { useDeployment, useSystem } from "@/lib/deployment"

type Domain = { creationTime: number; requestDestination: "convexCloud" | "convexSite"; domain: string; verificationTime: number | null }

export function Domains() {
  const d = useDeployment()
  const base = `/v1/deployments/${d.name}`
  const all = useApi<{ domains: Domain[] }>(`${base}/custom_domains`)
  const cloud = new URL(d.url).hostname
  const site = useSystem<string>("convexSiteUrl")
  const target = (x: Domain) => (x.requestDestination === "convexSite" && site ? new URL(site).hostname : cloud)
  const add = (
    <Ask
      trigger={<Button size="sm"><Plus />Add a domain</Button>}
      title="Add a domain"
      fields={[
        { name: "domain", label: "Domain", placeholder: "api.your-app.com" },
        { name: "requestDestination", label: "It is for", of: [{ value: "convexCloud", label: "The functions, for the client" }, { value: "convexSite", label: "HTTP actions" }] },
      ]}
      action="Add"
      run={async (given) => {
        await post(`${base}/create_custom_domain`, given)
        await all.mutate()
      }}
    />
  )
  return (
    <Page title="Domains" about="Names of your own for this deployment. The certificate comes by itself." actions={add}>
      <Section title="This deployment always has">
        <Code>{d.url}</Code>
        {site && <Code>{site}</Code>}
      </Section>
      <Section title="Your own">
        {all.error ? <Failed error={all.error} /> : !all.data ? <Loading /> : all.data.domains.length === 0 ? <Nothing title="None yet" /> : (
          <Rows>
            {all.data.domains.map((x) => (
              <div key={x.domain}>
                <Row icon={Globe} title={x.verificationTime ? <a className="underline-offset-4 hover:underline" href={`https://${x.domain}`} target="_blank" rel="noreferrer">{x.domain}</a> : x.domain} about={x.requestDestination === "convexSite" ? "HTTP actions" : "The functions"}>
                  {x.verificationTime ? <Badge>Works</Badge> : (
                    <Act size="sm" variant="outline" run={async () => {
                      await post(`${base}/validate_custom_domains`)
                      const now = await all.mutate()
                      if (!now?.domains.find((y) => y.domain === x.domain)?.verificationTime) throw new Error("DNS does not say so yet. A change can take a few minutes, sometimes an hour.")
                    }} done="It works.">Check again</Act>
                  )}
                  <Confirm trigger={<Button size="sm" variant="ghost">Remove</Button>} title={`Remove ${x.domain}?`} action="Remove" run={async () => { await post(`${base}/delete_custom_domain`, { domain: x.domain, requestDestination: x.requestDestination }); await all.mutate() }}>
                    Apps that use this name stop working.
                  </Confirm>
                </Row>
                {!x.verificationTime && (
                  <div className="flex flex-col gap-2 px-3.5 pb-3.5">
                    <p className="text-muted-foreground">Add this record where you manage the DNS of the domain:</p>
                    <Table className="font-mono text-xs">
                      <TableHeader><TableRow><TableHead>Type</TableHead><TableHead>Name</TableHead><TableHead>Value</TableHead></TableRow></TableHeader>
                      <TableBody><TableRow><TableCell>CNAME</TableCell><TableCell>{x.domain}</TableCell><TableCell>{target(x)}</TableCell></TableRow></TableBody>
                    </Table>
                    <p className="text-xs text-muted-foreground">If it cannot be a CNAME, as with a domain that has no name before it, or Cloudflare’s proxy: point it here in another way, and add a TXT record <span className="font-mono">_opencvx.{x.domain}</span> with the value <span className="font-mono">{d.name}</span>.</p>
                  </div>
                )}
              </div>
            ))}
          </Rows>
        )}
      </Section>
    </Page>
  )
}
