# Limits, and what is not proven

## Limits

- **The writes of one deployment** go one after the other through one row in Postgres. More nodes do not raise that, only more
  deployments ([numbers](capacity.md)). All deployments of a cluster share one Postgres.
- Of Convex's own cloud there are teams, projects, deployments, previews, keys and backups ([projects.md](projects.md)). There is no billing, and none of these:
  own roles, deploy keys that allow only some actions, tags, regions, and getting back what was deleted. The dashboard is our own.
- The two OpenAPI documents that Convex's backend serves are missing.
- **Post-quantum keys in `crypto.subtle`** (ML-KEM and ML-DSA) need OpenSSL 3.5 on the server. Debian 13 has it, Ubuntu 24.04 does not: there they fail
  with a `TypeError`. Everything else in `crypto.subtle` works on both.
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

- **It has hardly run in production.** Since 24 December 2026 it is on one server at Hetzner (4 ARM cores, 8 GB, installed as in [install.md](install.md)), with the functions of one large app and no users yet. There
  the whole dashboard, `convex login`, a deploy, backups and certificates were tried once, and a restart of the machine. Everything else here comes from tests.
- **Failures between machines** were tried for an hour on six servers, one at a time and with little load ([results](machines.md#what-was-tried)). Two at once, a whole data centre
  and weeks of ordinary use were not.
- **Amazon S3** itself. All checks of files pass with Cloudflare R2 (23 December 2026, over the internet), Garage 2.1 and SeaweedFS, also a file of 200 MB. With R2
  one import needed a second try: it took longer than the 15 seconds that the check waits.
- **Encrypted connections to Postgres** use the TLS of the Blood packages, which nobody has audited. Clients' TLS ends at the load balancer.
- **Blood itself** is young. The compiler version is fixed, and a fault in it would be a fault in opencvx.

## A trial with a large app

On 23 December 2026 a real app with about 2.4 million documents, without its files, ran on Convex's backend and on opencvx next to each other, on one
rented server (16 cores of an AMD Genoa, 32 GB). Both got the same calls. While functions wrote, neither could reach the internet.

| | Convex | opencvx |
|---|---|---|
| Import of the backup | 25 min 17 s | 20 min 0 s |
| 2,594 queries | | the same answers, but for 2 that depend on the time and 113 with a warning about their duration |
| 2,326 mutations | | 2,165 the same; the rest differs in times, warnings, random values and what follows from them, except for two records (below) |
| First call of a query, median | 337 ms | 368 ms |
| The same again, from the cache | 2.3 ms | 2.8 ms |
| Different queries, 12 at a time | 20.5 per second | 20.8 per second |
| 60 actions at once | 11 to 15 s | 11 to 16 s |

- The import shared the machine with the other one for about half of the time, so these two numbers are rough.
- **Two of the records differ for a reason that is not proven:** a total that one of the servers had updated and the other had not. Actions that failed
  without internet probably caused it.
- These numbers are from before calls stopped copying the code of the app, which made a made-up large app about 1.5 times as fast
  ([capacity.md](capacity.md#large-apps)).
- **Measured again on 25 December 2026** with 0.1.19, on a server with 4 ARM cores and 8 GB, one after the other, 8 queries at once and none from the cache. With the
  app kept loaded between calls, Convex answered 43 to 63 per second and opencvx 112 to 135. Without that, 5.8 and 7.1.
- **After a restart** a node has to load a large app again: its first calls take about 4 seconds. The first text search of the
  largest index took about 6, and does again when nobody has searched it for some minutes.
- **Memory:** after these tests the node with 32 GB around it held 3.4 GB, and one that was given 4 GB held 2.7 GB and answered 13 to 19 of
  those queries per second ([capacity.md](capacity.md#memory)).
- **Many sessions at once:** on this server, while one deployment opened 2,000 sessions, the slowest 1 % of the calls of
  another one took 0.2 to 0.4 seconds, and once 0.8. The test wants 0.25, which it gets on a laptop.
