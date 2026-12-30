# Deploying opencvx with containers

For one server there is an [installer](install.md) that needs no containers. This is for everything else.

A cluster is a Postgres database, any number of identical nodes, and a load balancer. Nodes keep nothing that
matters, so they can be added, stopped and killed at any time. All of them need the same arguments.

| | |
|---|---|
| Image | `docker build -f deploy/Dockerfile -t opencvx .` for linux/arm64 or linux/amd64, see [below](#the-image) |
| One machine | `deploy/compose.yaml`: Postgres, two nodes, Caddy |
| Operating it | [upgrades.md](upgrades.md), [backup.md](backup.md), [capacity.md](capacity.md) |

## One machine

```sh
cd deploy
cp env.example .env              # then set POSTGRES_PASSWORD, and the names of your domain
docker compose up -d --build
docker compose exec opencvx-1 opencvx deployment create main      # prints the admin key
```

Another node is one more line in `compose.yaml` (`opencvx-3: *node`) and one more upstream in each list of the `Caddyfile`.
On one machine two nodes are for upgrades without a gap, not for speed. Both together may hold twice `OPENCVX_MEMORY` (4 GB unless told otherwise), and
Postgres needs its share as well: with 8 GB set it to `2g`. [monitoring.md](monitoring.md) says how to hear of trouble.

## Names

A deployment is found in one of these ways, in this order:

1. **By host name.** `--url 'https://{}.example.com'` says that `main.example.com` is the deployment `main`.
   This is what apps use: a browser has no key. HTTP actions have names of their own, `--site-url 'https://{}.site.example.com'`.
2. **By admin key**, at any other name that leads to the nodes, such as `https://example.com`. Keys begin with
   the name of their deployment. This is enough for the CLI: one `CONVEX_SELF_HOSTED_URL` for all deployments.
3. **`--deployment NAME`** is used when nothing else says which. With it a cluster for a single app needs no pattern at all.

Every name that fits the pattern is a deployment's. With `https://{}.example.com`, `www.example.com` is the
deployment `www`, so use a domain or subdomain for opencvx alone.

The app gets `CONVEX_CLOUD_URL` and `CONVEX_SITE_URL` from these arguments, so they must be the addresses that
clients really use.

## Certificates

TLS ends at the load balancer. Port 3210 and 3211 of the nodes speak plain HTTP and must be reachable for nobody
else, because whoever reaches them can claim any `X-Forwarded-For`.

In both cases DNS needs `example.com` and `*.example.com` pointing here; in most zones the second one also covers `main.site.example.com`.

- **Certificates by themselves:** `API_HOSTS="https://example.com, https://*.example.com"`, `SITE_HOSTS="https://*.site.example.com"`, and a file
  `deploy/tls/on-demand.caddy` with
  ```
  tls {
  	on_demand
  }
  ```
  When the first client comes for a name, Caddy asks a node whether there is such a deployment and gets a certificate from Let's Encrypt, which takes a
  few seconds. Let's Encrypt gives 50 new certificates a week for a registered domain, and a deployment with HTTP actions needs two. That is enough for
  projects that people make by hand, not for a preview of every branch.
  For [domains of people's own](projects.md#domains-of-your-own) add `deploy/sites/domains.caddy`:
  ```
  https:// {
  	import nodes {$API_NODES:opencvx-1:3210 opencvx-2:3210}
  }
  ```
- **Many deployments:** a wildcard certificate each for `*.example.com` and `*.site.example.com` (one wildcard covers one
  level). Let's Encrypt gives these only for proof through DNS, for example with certbot and a plugin for your DNS provider.
  Put the files into `deploy/tls`, with a file `wildcard.caddy`
  ```
  tls /etc/caddy/tls/fullchain.pem /etc/caddy/tls/privkey.pem
  ```
  and `API_HOSTS="https://example.com, https://*.example.com"`, `SITE_HOSTS="https://*.site.example.com"`. One certificate may
  have all three names. After renewing: `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --force`.

## Several machines

[machines.md](machines.md) has a whole setup that survives the loss of any machine but the load balancer's, with monitoring. Nothing in opencvx has to know about it. Every machine runs containers with the same command:

```sh
docker run -d --name opencvx --restart unless-stopped --stop-timeout 40 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add KILL --cap-add NET_ADMIN --cap-add SETGID --cap-add SETUID \
  --tmpfs /var/tmp:exec,mode=755,size=2g \
  --env-file /etc/opencvx.env -p 10.0.0.11:3210:3210 -p 10.0.0.11:3211:3211 \
  opencvx serve --host 0.0.0.0 --url 'https://{}.example.com' --site-url 'https://{}.site.example.com' --workers 16
```

`/etc/opencvx.env` belongs to root, has mode 600 and holds the secrets: `OPENCVX_DB`, and `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` if files go to S3. Do not use `--db` for a password: arguments are visible to every user of the
machine. Where no registry is wanted, `docker save opencvx | ssh HOST docker load` moves the image.

The rights after `--cap-drop ALL` and the `--tmpfs` are for [actions in Node.js](#actions-in-nodejs).

- **Postgres** on a machine of its own, with a standby on another one ([backup.md](backup.md#failover)). Version 18 is what the
  compose file uses; the test suites ran with 19 beta. opencvx needs an ordinary role that owns an empty database, and no extension.
  A connection pooler is not needed. One in transaction mode does not work: nodes prepare statements and change settings of their session.
- **The connection to Postgres** is not encrypted with `sslmode=disable`. `sslmode=verify-full` works, but its TLS is the one of
  the Blood packages, which nobody has audited. Until then, prefer a private network or WireGuard between the machines.
- **The load balancer** is the `Caddyfile` with `10.0.0.11:3210 10.0.0.12:3210` instead of `opencvx-1:3210 opencvx-2:3210`. Two of them behind
  one address, or that of your provider, so that it is no single point of failure.
- **Clocks:** run NTP everywhere. Order comes from commits and scheduled functions follow the clock of Postgres, but the
  `Date.now()` that functions see is that of their node.
- **Files:** with more than a few gigabytes, use an S3-compatible store (`OPENCVX_S3_BUCKET`, `OPENCVX_S3_REGION`,
  `OPENCVX_S3_ENDPOINT`, `OPENCVX_S3_PREFIX`), the same for all nodes, from the start. Files do not move when this changes.
  For Cloudflare R2 the region is `auto`, the endpoint `https://ACCOUNT_ID.r2.cloudflarestorage.com`, and the key needs "Object Read & Write" for this one bucket.
  Every small file costs a request or more: imports and exports with many of them are slow when the store is far away.
  Without one, files are in Postgres, which all deployments share, so each deployment may keep 100 GiB of them there:
  `opencvx serve --file-limit GIB` changes that, and 0 is any amount. An upload beyond it is refused with `FileStorageFull`.

## What starts again by itself

- **What ends, by a crash or because the machine restarts:** Docker starts it again (`restart: unless-stopped`), unless you stopped it.
- **What hangs:** `* * * * * flock -n /run/opencvx-heal /srv/opencvx/deploy/heal.sh` in cron restarts Postgres and nodes that do not answer, one node at a time.

On a server with 4 ARM cores all containers were back within 20 seconds of being killed, a machine that was restarted after 61, a frozen node after 86 and a frozen
Postgres after about 90. Caddy and Prometheus are only started again when they end, not when they hang.

## The dashboard

It is at the address of the control plane (`OPENCVX_CONTROL_URL`), for people with an account: [projects.md](projects.md). Teams, members, projects and keys, and of every
deployment its data, functions, logs, files, schedules, backups, domains, log streams, history and settings. What is open stays in tabs, `⌘K` goes to
anything by its name, and the logs are below every page. Its charts show the last hour, which is how long the nodes keep their counts; HTTP actions are only in the logs. The nodes serve it, from the directory in `OPENCVX_DASHBOARD`, which
the image and the installer set. Without a control plane there is none.

A deployment has to be in a project to be seen there: `opencvx deployment place NAME TEAM/PROJECT prod` puts an old one into one.

It is `dashboard/` in this repository, made with Vite and shadcn/ui. To work on it: `OPENCVX_NODE=http://localhost:3210 npm run dev`, with a node whose control address is the one of Vite.

## What several nodes do differently

Apps do not notice how many nodes there are. Whoever watches a deployment can:

- **Order of logs.** Each node writes down what has run on it about ten times a second. Entries of one node are in the order in
  which things ended. Those of different nodes may be swapped if they ended within a few tenths of a second, in `convex logs`, the dashboard and
  log streams. None is missing or comes twice for this reason; `timestamp` has the true order, as good as the clocks of the nodes. Sorting on
  arrival would not help: an entry that was read already cannot be put behind one that a slower node has yet to write.
- **Cache.** Each node remembers results of queries for itself. The same query may run once on every node, so there are fewer hits in the metrics, and
  entries with `cachedResult: false`, with what they have read, where a single node would say `true`.
- **A node that dies** takes along the logs and metrics of its last moments. A log stream may then send some events again.
- **Too much for anybody to read.** Of one deployment, a node keeps about 1200 runs in a tenth of a second for the logs. The rest is counted
  in metrics and usage, but not logged. A log stream goes on without a batch that its receiver has refused 6 times, and one
  that is more than 12,000 entries behind misses the oldest.

`cluster-tests/tests/conformance.mjs` compares three nodes with the reference and allows for exactly the first two.

## What a load balancer must do

`deploy/Caddyfile` does all of this. For another one:

| | |
|---|---|
| Health | `GET /_opencvx/health` on port 3210, every second or two: 200 is well, 503 means stopping or without database. It is also the check for port 3211 |
| Choice | Least connections: WebSockets live long. No stickiness |
| Host | Pass on `Host` unchanged, and set `X-Forwarded-For` and `X-Forwarded-Proto` |
| WebSocket | Upgrade on `/api/VERSION/sync`. The server pings every 5 seconds, so any idle timeout from 30 seconds on is fine |
| Time limit for answers | None, or more than 10 minutes: an action may take that long before it says anything |
| Bodies | No limit of its own, no buffering in either direction: uploads can be large, and HTTP actions answer in pieces |
| Retries | Only when no connection could be made. Repeating a request that a node may have seen would run it twice |

## Stopping a node

On SIGTERM a node says 503 at `/_opencvx/health` and works on as before for `--notice` seconds (5). This must be longer than the load
balancer needs to notice. Then it closes its ports, sends WebSocket clients elsewhere (they reconnect and lose nothing),
finishes what runs for up to 30 more seconds, and ends with 0. So give it 40 seconds before SIGKILL. An action that takes longer is
cut off; the client gets an error, as when a node dies. SIGINT skips the notice.

## Actions in Node.js

Functions in the default runtime run inside opencvx, which gives them nothing but their own deployment. Actions with
`"use node"` are programs that can do whatever a process can. opencvx runs them in processes of their own, one deployment
in each, and what they can reach depends on how opencvx is started:

| | Files and memory of the server and of other deployments | Postgres, other nodes, cloud metadata |
|---|---|---|
| Linux, root with the rights below and `nft` (this is the image, and what the installer sets up) | Closed: each deployment is a user of its own | Closed by the kernel's firewall |
| Linux, root without `nft` or `NET_ADMIN` | These actions are refused, unless `OPENCVX_NODE_GUARD_ONLY=1`: then closed | Guard only |
| Linux, another user, with bubblewrap that works | These actions are refused, unless `OPENCVX_NODE_GUARD_ONLY=1`: then closed, a process sees the system's programs and its own files | Guard only |
| Linux, another user, without bubblewrap | These actions are refused, and everything else works | |
| macOS, for development | Closed by a sandbox | Closed for servers on this machine, guard for its network |

**A guard is not a wall.** It sits inside the process, where all connections of Node.js pass it. It stops what an app does by
mistake or through a library, not somebody who starts another program. So where the firewall cannot be set, opencvx refuses these actions until you set
`OPENCVX_NODE_GUARD_ONLY=1`, and says so when it starts. It looks every half minute whether the firewall is still there, and sets it again if not.
Let people deploy whom you do not trust only where the firewall is, or put one of your own in front of Postgres and the other nodes.

- **What is private** is the same as for `fetch` in the default runtime: loopback, private, link-local, shared and multicast
  addresses. Only the API of the same node is open, for the calls of the action. Name servers in `/etc/resolv.conf` can be asked on port 53.
- **`OPENCVX_ALLOW_PRIVATE_FETCH=1`** opens private networks for both runtimes, for all deployments. On Linux it also lets these actions
  run where nothing keeps deployments apart. It is for development and tests.
- **The rights:** `SETUID`, `SETGID` and `CHOWN` make the users (100000000 and up), `KILL` and `DAC_OVERRIDE` end and clean up what they
  have started, `NET_ADMIN` sets the firewall, a table called `opencvx` in the network of the container. Without a container, running opencvx
  as root on a machine with nftables does the same there. Two nodes on one machine must be two services of systemd, or they end each other's actions. Everything else of the machine is left alone.
- **Room:** `/var/tmp` holds the code, the packages and the temporary files of running actions. It must allow programs (`exec`), because
  packages may contain some. Here it is memory.
  When less than a quarter of it is free, an action that has filled more than an eighth is ended. Losing all of it is safe.
- **Installing packages** runs `npm install` at the push, scripts of the packages included, behind the same walls. A registry on a private
  network does not work. The image has no compiler and no Git, so packages must bring binaries and come from a registry.

`node deploy/test-node.mjs` checks all this in the image.

## The image

It has the node, V8, Node.js with npm, and Debian's libcurl, OpenSSL and nftables. It writes only to `/var/tmp`, and needs the rights above only for
actions in Node.js: with `--user 65532 --cap-drop ALL` and nothing else, all but these work.
All versions are fixed: see the comments in `deploy/Dockerfile` and `deploy/toolchain.sh`. V8 is Homebrew's build for Linux, which
is the version that macOS uses too. amd64 needs a processor from about 2013 on (x86-64-v3), arm64 one with Armv8.2 and dot product
(Graviton2, Raspberry Pi 5).

To take security fixes of Debian, move `DAY` and the digest of the base image in the Dockerfile and build again.
`deploy/test-linux.sh` runs the full gate, or any other command, in a Linux container.
