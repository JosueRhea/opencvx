# Limits, and what is not proven

## Limits

- **The writes of one deployment** go one after the other through one row in Postgres. More nodes do not raise that, only more
  deployments ([numbers](capacity.md)). All deployments of a cluster share one Postgres.
- Teams, billing and Convex's hosted dashboard are not part of it.
- The two OpenAPI documents that Convex's backend serves are missing.
- **`"use node"` actions of tenants you do not trust** need Linux and the rights in `compose.yaml`: only there a firewall keeps them out of
  your network. Elsewhere a guard inside the process does, which hostile code gets around ([details](deploy.md)).
- **Nobody counts requests per client.** A deployment has limits for its own work, memory and connections of the database, so it
  cannot stop the others, but who floods the servers with connections or large uploads slows them down for everybody. Put
  limits per address into the load balancer or in front of it.
- **An action in Node.js can reach its own node's API**, as anybody on the internet can, because it calls back there. What it
  is given for that is good for its own deployment only.
- The configuration of log streams, with its keys, can be read by whoever has an admin key, as with Convex's backend.
- A node that dies loses about the last second of its function logs and usage counts. No acknowledged write.

## What is not proven

- **It has never run in production.** Everything here comes from tests on one laptop.
- **Growing over several machines.** All nodes were on the same machine in every test.
- **amd64.** The image was built and started under emulation only. The test suites ran on arm64.
- **A real S3 store.** Tests used a small substitute.
- **Encrypted connections to Postgres** use the TLS of the Blood packages, which nobody has audited. Clients' TLS ends at the load balancer.
- **Blood itself** is young. The compiler version is fixed, and a fault in it would be a fault in blod.
