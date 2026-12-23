# blod

blod runs apps written for [Convex](https://www.convex.dev) on your own machines, without changing them: same npm package
`convex`, same CLI, same results. One cluster holds many deployments that are isolated from each other. Nodes keep nothing that
matters: they all share one Postgres, any node answers any request, and nodes can be added or killed at any time.

It is written in [Blood](docs/blood-notes.md), runs functions in V8 and needs nothing but Postgres. It is not made by Convex.

## Quick start

You need Docker with Compose, Node.js 22 or newer, port 80, and this checkout. The first build downloads the
compiler and V8.

```sh
cp deploy/env.example deploy/.env
sed -i.bak "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" deploy/.env && rm deploy/.env.bak
docker compose -f deploy/compose.yaml up -d --build --wait
docker compose -f deploy/compose.yaml exec blod-1 blod deployment create main
```

The last line prints the admin key. Now an app, in a directory of its own:

```sh
mkdir hello && cd hello && npm init -y && npm install convex@1.52.0
mkdir convex && cat > convex/notes.ts <<'EOF'
import { mutationGeneric as mutation, queryGeneric as query } from "convex/server";
export const add = mutation(async ({ db }, { text }: { text: string }) => { await db.insert("notes", { text }); });
export const all = query(async ({ db }) => (await db.query("notes").collect()).map((n) => n.text));
EOF
export CONVEX_SELF_HOSTED_URL=http://main.localhost
export CONVEX_SELF_HOSTED_ADMIN_KEY='main|...'       # what `deployment create` printed
npx convex deploy
npx convex run notes:add '{"text":"hello"}'
npx convex run notes:all
```

The last command prints a list with `hello`. An app that exists needs only the two variables. (macOS and Linux with
systemd-resolved know every name under `localhost`. If yours does not, add `127.0.0.1 main.localhost` to `/etc/hosts`.) In a browser its client uses
`http://main.localhost`. To remove everything, data included: `docker compose -f deploy/compose.yaml down -v`.

## What is where

| | |
|---|---|
| [docs/deploy.md](docs/deploy.md) | One machine, several machines, names, certificates, what the load balancer must do |
| [docs/upgrades.md](docs/upgrades.md) | New versions without a gap, and how the schema changes |
| [docs/backup.md](docs/backup.md) | Backup, restore to a moment, failover of Postgres |
| [docs/capacity.md](docs/capacity.md) | Connections, memory, workers, and what we measured |
| [docs/shards.md](docs/shards.md), [docs/search.md](docs/search.md) | How deployments could be spread over databases; how search works |
| [PLAN.md](PLAN.md), [AGENTS.md](AGENTS.md) | Architecture, state and plan; the rules for changing the code |

`scripts/setup.sh && scripts/gate.sh` runs all checks on macOS, `deploy/test-linux.sh` in a Linux container. The most
important one compares every answer with the one of Convex's own backend.

## Limits

- **The writes of one deployment** go one after the other through one row in Postgres. More nodes do not raise that, only more
  deployments ([numbers](docs/capacity.md)). All deployments of a cluster share one Postgres.
- Teams, billing and Convex's hosted dashboard are not part of it.
- The two OpenAPI documents that Convex's backend serves are missing.
- **`"use node"` actions of tenants you do not trust** need Linux and the rights in `compose.yaml`: only there a firewall keeps them out of
  your network. Elsewhere a guard inside the process does, which hostile code gets around ([details](docs/deploy.md)).
- A node that dies loses about the last second of its function logs and usage counts. No acknowledged write.

## Licence

No code comes from Convex's backend, whose licence (FSL-1.1) forbids building a competing product with it. Using blod yourself is
fine; **get legal advice before you sell it as a service**.

## What is not proven

- **It has never run in production.** Everything here comes from tests on one laptop.
- **Growing over several machines.** All nodes were on the same machine in every test.
- **amd64.** The image was built and started under emulation only. The test suites ran on arm64.
- **A real S3 store.** Tests used a small substitute.
- **Encrypted connections to Postgres** use the TLS of the Blood packages, which nobody has audited. Clients' TLS ends at the load balancer.
- **Blood itself** is young. The compiler version is fixed, and a fault in it would be a fault in blod.
