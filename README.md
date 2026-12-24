# opencvx

> [!WARNING]
> **This is a test project.** It is an experiment to see how far a rewrite can go, and we are not committed to it. It has hardly
> run in production, nobody promises to maintain it, and anything may change or stop. Do not put data in it that you cannot lose.

A rewrite of the [Convex](https://www.convex.dev) backend in [Blood](https://github.com/anomalyco/blood). Apps keep their code, the
`convex` npm package and the CLI, and only point at another URL. It is not made by Convex or connected to it.

## Goals

- **Drop-in:** the same answers as Convex's own backend, down to the error texts. A test suite runs both side by side and compares them.
- **Scales out:** identical nodes that keep nothing that matters. Add them or kill them at any time.
- **Many tenants:** one cluster holds many deployments, isolated from each other, in [teams and projects](docs/projects.md) as with Convex's cloud.
- **Your own machines:** it needs Postgres, and nothing else. Files can go to an S3-compatible store.
- **[Analytics](docs/analytics.md):** SQL over all of an app's data, from its actions or with HTTP, beside the app and not at its expense.

## How it works

```
clients, CLI ──► load balancer ──► any node (V8) ──► Postgres
```

Functions run on any node against a snapshot. To commit, the node locks the deployment's row in Postgres, checks that nothing the
function read has changed, and writes. So each deployment has one order of writes, but no server owns it.

## Where it stands

All but two of about 8,700 checks are equal to Convex's backend, on macOS (arm64) and on Linux (amd64). These two are API documents left out for
their licence. The writes of one deployment do not get faster with more nodes, and all deployments share one Postgres.
In a trial with a real app and 2.4 million documents, its answers were
the same but for two records that are not explained yet, at about the same speed. [What is missing or not proven, and that trial](docs/status.md).

## Read on

- [Installing it on a server](docs/install.md), or a [quick start](docs/quickstart.md) with Docker
- [The `opencvx` command](docs/cli.md) for your computer: logs, errors, queries and data
- [Teams, projects, logging in and backups](docs/projects.md)
- [Deploying with containers](docs/deploy.md), [several machines](docs/machines.md), [monitoring](docs/monitoring.md), [capacity](docs/capacity.md), [backup](docs/backup.md), [upgrades](docs/upgrades.md)
- [Architecture and plan](PLAN.md), [rules for changing the code](AGENTS.md)

## Licence

There is none yet, so all rights are reserved. No code comes from Convex's backend, whose licence (FSL-1.1) restricts competing products:
get legal advice before you offer this as a service.
