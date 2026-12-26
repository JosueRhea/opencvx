# Installing opencvx on a server

You need a server with Debian 13, Ubuntu 24.04, or newer (arm64 or amd64), at best for opencvx alone, with 4 GB of memory or more. And a domain:
`example.com` and `*.example.com` in DNS, both pointing to the server, with ports 80 and 443 open.

```sh
curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/install.sh | sudo sh -s -- example.com you@example.com
```

At the end it prints a link where you choose your password, and then you are in the dashboard, at `https://example.com`. With `localhost` instead of the domain you can try it without DNS and certificates.
Then, on your computer (macOS on Apple silicon, or Linux):

```sh
curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/cli.sh | sh
opencvx login https://example.com
```

[cli.md](cli.md) shows what this command can do. Convex's own CLI works too, [as it is](projects.md#logging-in-the-cli).

[projects.md](projects.md) goes on from here. A deployment without a project is `opencvx deployment create NAME`, on the server.

## What it does

| | |
|---|---|
| `/opt/opencvx/VERSION` | The program, V8, Node.js and Caddy. `/opt/opencvx/current` is the version that runs |
| `opencvx@1`, `opencvx@2` | Two nodes, as services of systemd. Each may use 30% of the memory, and sees nothing else of the machine |
| `opencvx-caddy` | The load balancer. It gets certificates from Let's Encrypt when the first client comes for a name |
| `postgresql@18-opencvx` | A Postgres of its own, from postgresql.org's packages unless your system has version 18. Another one on the machine is left alone |
| `opencvx-backup.timer` | A backup every night to `/var/backups/opencvx`, where Postgres also archives its log. **Copy it to another machine**: [backup.md](backup.md) |
| `/opt/opencvx/current/share/monitor.sh` | Not started by itself: tells your phone when something is wrong. [monitoring.md](monitoring.md) |
| `opencvx-heal.timer` | Restarts, every minute, what runs but does not answer |
| `/etc/opencvx` | The settings: `env` for the nodes, with the password of the database, `caddy.env` for the names, `tls` and `sites` for [more of Caddy](deploy.md#certificates) |

Everything starts again by itself after a crash or a restart of the machine. `journalctl -u 'opencvx@*'` shows what the nodes say.

- **Another Postgres:** `curl … | sudo OPENCVX_DB='postgres://USER:PASSWORD@HOST/NAME?sslmode=verify-full' sh -s -- example.com`. Then none is installed, and backups are yours.
- **Files in S3 or R2** instead of Postgres: set it in `/etc/opencvx/env` before the first file, and restart one node after the other.
- **More memory for the nodes, or less:** `systemctl edit opencvx@`, with `[Service]` and `MemoryMax=8G`.

## Upgrading

```sh
sudo opencvx upgrade            # to the newest version
sudo opencvx upgrade 0.1.0      # to this one, also back
```

It downloads the version, compares its checksum, and restarts one node after the other, so that apps notice nothing. New settings of the load
balancer are taken while it runs. Only when Caddy itself is new, nobody answers for about three seconds. If the new version does not start, the old one goes on. Going back works as long as the old version can live with the schema of the database, which it checks itself.
The checksum is from the same place as the download: it finds damage, not somebody who has taken over the repository on GitHub.

## Removing it

```sh
sudo systemctl disable --now opencvx@1 opencvx@2 opencvx-caddy opencvx-heal.timer opencvx-backup.timer opencvx-alive.timer
sudo rm -r /opt/opencvx /usr/local/bin/opencvx /etc/systemd/system/opencvx* /var/lib/private/opencvx-caddy
```

This leaves the data. **These lines delete it**, with the backups: `sudo pg_dropcluster --stop 18 opencvx`, `sudo rm -r /var/backups/opencvx /etc/opencvx`.

## Making a release

Set the version in `package.blood`, `src/main.blood`, `cli/package.blood` and `cli/src/main.blood`, commit, push `main`, and start `.github/workflows/release.yml` there by hand (`gh workflow run release.yml`). It builds it for
both processors and installs it on new machines with Debian and Ubuntu (`deploy/test-install.mjs`). Then push a tag `vVERSION` for the same commit, which publishes what was
built, as soon as all of that has worked. After this no step in `sql/schema.sql` that was released may change.

To try something on a server of your own without a release: `scripts/ship.sh HOST` builds what is checked out on a Mac for linux-arm64 and has it running in about half a
minute. It needs `scripts/cross.sh` once.
