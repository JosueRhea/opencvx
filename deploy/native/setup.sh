#!/bin/sh
# Makes the version of opencvx that install.sh has unpacked the one that runs: everything on a new server, one node after
# the other where it runs already.   setup.sh VERSION [DOMAIN [EMAIL]]
set -eu
umask 022
version=$1 domain=${2:-} email=${3:-}
root=/opt/opencvx etc=/etc/opencvx backups=/var/backups/opencvx
new=$root/$version
say() { echo "$*"; }
die() { echo "opencvx: $*" >&2; exit 1; }

# One at a time: `opencvx upgrade` twice would restart both nodes at once.
exec 9>/run/opencvx-setup.lock
flock -n 9 || die "another upgrade is running"

packages() {
  command -v apt-get >/dev/null || die "this needs Debian 13, Ubuntu 24.04, or newer. docs/deploy.md says how to run it in containers"
  missing=$(for p in "$@"; do dpkg-query -W -f '${db:Status-Status}' "$p" 2>/dev/null | grep -qx installed || printf '%s ' "$p"; done)
  [ -n "$missing" ] || return 0
  say "Installing $missing"
  # Ubuntu would tell at length which services to restart after each package.
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
  apt-get update -qq
  # shellcheck disable=SC2086
  apt-get install -y -qq --no-install-recommends $missing >/dev/null
}

well() { curl -sf -m 4 -o /dev/null "http://127.0.0.1:32${1}0/_opencvx/health"; }

# Until a node is well. Changing the schema of a large database takes its time, but a node that ends again and again
# will never be well.
await() {
  before=$(systemctl show -P NRestarts "opencvx@$1")
  for _ in $(seq 600); do
    well "$1" && return 0
    [ "$(systemctl show -P NRestarts "opencvx@$1")" -lt $((before + 4)) ] || break
    sleep 1
  done
  journalctl -u "opencvx@$1" -n 15 --no-pager -o cat >&2
  return 1
}

# From now on everything that starts is of this version.
point() {
  ln -s "$1" "$root/.current" && mv -T "$root/.current" "$root/current"
  cp "$root/current/share/units/"* /etc/systemd/system/
  ln -sf "$root/current/bin/opencvx" /usr/local/bin/opencvx
  systemctl daemon-reload
}

# Each node finishes what it does while the other one serves. The load balancer looks every second.
roll() {
  for node in 1 2; do
    say "Restarting node $node"
    systemctl restart "opencvx@$node"
    await "$node" || return 1
    sleep 3
  done
}

database() {
  apt-cache policy postgresql-18 2>/dev/null | grep -q 'Candidate: [0-9]' || {
    packages ca-certificates postgresql-common
    say "Adding the packages of postgresql.org"
    /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null
  }
  # A cluster of our own, so that another Postgres on this machine and its settings stay as they are. The one that the
  # package would make besides is of no use here.
  only=/etc/postgresql-common/createcluster.d/opencvx.conf
  mkdir -p "${only%/*}" && echo "create_main_cluster = false" >"$only"
  packages postgresql-18
  rm -f "$only"
  pg_lsclusters -h | grep -q '^18 *opencvx ' || pg_createcluster 18 opencvx --locale C -e UTF8 >/dev/null
  port=$(pg_lsclusters -h | awk '$1 == 18 && $2 == "opencvx" { print $3 }')
  # Others may see in `metrics` when the last backup was, and nothing else.
  install -d -m 711 -o postgres -g postgres "$backups"
  install -d -m 700 -o postgres -g postgres "$backups/wal" "$backups/base"
  megabytes=$(awk '/^MemTotal/ { print int($2 / 8192) }' /proc/meminfo)
  [ "$megabytes" -lt 4096 ] || megabytes=4096
  # docs/capacity.md says how many connections a node needs. The rest is what backups need (docs/backup.md). The log comes in
  # pieces of 16 MB, one a minute, which are mostly empty: packed they are small. One that is there already, from before a crash, is well.
  # After each checkpoint every page goes into the log whole once more, so they are seldom. After a crash Postgres takes a minute longer.
  cat >/etc/postgresql/18/opencvx/conf.d/opencvx.conf <<-CONF
	listen_addresses = '127.0.0.1'
	max_connections = 320
	shared_buffers = ${megabytes}MB
	wal_compression = lz4
	max_wal_size = 4GB
	checkpoint_timeout = 15min
	archive_mode = on
	archive_command = 'gzip -dc $backups/wal/%f.gz 2>/dev/null | cmp -s - %p || { test ! -f $backups/wal/%f.gz && gzip -1 <%p >$backups/wal/%f.part && sync $backups/wal/%f.part && mv $backups/wal/%f.part $backups/wal/%f.gz; }'
	archive_timeout = 60
	CONF
  # The package leaves that to its user. Stopping it by hand still stops it.
  mkdir -p /etc/systemd/system/postgresql@18-opencvx.service.d
  printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nRestart=on-failure\nRestartSec=1\n' >/etc/systemd/system/postgresql@18-opencvx.service.d/opencvx.conf
  systemctl daemon-reload
  systemctl enable -q postgresql@18-opencvx
  systemctl restart postgresql@18-opencvx
  password=$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')
  # Through a pipe: others can see arguments.
  runuser -u postgres -- psql -q -v ON_ERROR_STOP=1 -p "$port" >/dev/null <<-SQL
	SET log_statement = 'none';
	SELECT 'CREATE ROLE opencvx LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'opencvx') \gexec
	ALTER ROLE opencvx PASSWORD '$password';
	SELECT 'CREATE DATABASE opencvx OWNER opencvx' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'opencvx') \gexec
	SQL
  OPENCVX_DB="postgres://opencvx:$password@127.0.0.1:$port/opencvx?sslmode=disable"
}

settings() {
  if [ "$domain" = localhost ]; then scheme=http; else scheme=https; fi
  mkdir -p "$etc/tls" "$etc/sites"
  [ "$scheme" = http ] || printf 'tls {\n\ton_demand\n}\n' >"$etc/tls/on-demand.caddy"
  printf '# Every other name: domains that people bring along for their deployments.\n%s:// {\n\timport nodes {$API_NODES}\n}\n' "$scheme" >"$etc/sites/domains.caddy"
  cat >"$etc/caddy.env" <<-ENV
	# What the load balancer answers for. After a change: systemctl reload opencvx-caddy
	API_HOSTS=$scheme://$domain, $scheme://*.$domain
	SITE_HOSTS=$scheme://*.site.$domain
	ENV
  # Two nodes share the machine.
  workers=$(($(nproc) * 2))
  [ "$workers" -ge 4 ] || workers=4
  [ "$workers" -le 32 ] || workers=32
  # Last, and at once: with this file the machine counts as installed.
  (umask 077 && cat >"$etc/.env" <<-ENV
	# The settings of the nodes. After a change: systemctl restart opencvx@1, and then opencvx@2
	OPENCVX_DB=$OPENCVX_DB
	OPENCVX_URL=$scheme://{}.$domain
	OPENCVX_SITE_URL=$scheme://{}.site.$domain
	OPENCVX_CONTROL_URL=$scheme://$domain
	OPENCVX_WORKERS=$workers

	# Files in an S3-compatible store instead of Postgres. Decide before the first file: files do not move.
	# OPENCVX_S3_BUCKET=
	# OPENCVX_S3_REGION=
	# OPENCVX_S3_ENDPOINT=
	# AWS_ACCESS_KEY_ID=
	# AWS_SECRET_ACCESS_KEY=
	ENV
  )
  mv "$etc/.env" "$etc/env"
}

packages ca-certificates curl libatomic1 libcurl4t64 libssl3t64 libstdc++6 nftables zlib1g
[ "$("$new/bin/opencvx" version)" = "$version" ] || die "opencvx $version does not run on this machine"

if [ ! -e "$etc/env" ]; then
  [ -n "$domain" ] || die "say the domain that leads to this server, such as example.com, or localhost to try it without one"
  case "$domain" in *[!a-z0-9.-]* | .* | -* | *..*) die "$domain is not a domain" ;; esac
  busy=$(ss -Hltn '( sport = :80 or sport = :443 )' 2>/dev/null) || busy=
  [ -z "$busy" ] || systemctl is-active -q opencvx-caddy || die "something else listens on port 80 or 443 already"
  if [ -z "${OPENCVX_DB:-}" ]; then database; fi
  settings
  point "$new"
  timers=opencvx-heal.timer
  [ ! -d "$backups/base" ] || timers="$timers opencvx-backup.timer"
  # shellcheck disable=SC2086
  systemctl enable -q --now opencvx@1 opencvx@2 opencvx-caddy $timers
  say "Starting"
  await 1 && await 2 || die "it does not start. What went wrong is above, and in: journalctl -u opencvx@1"
  say "opencvx $version runs."
  [ "$domain" = localhost ] || for name in "$domain" "a.$domain" "a.site.$domain"; do
    getent ahosts "$name" >/dev/null || say "  $name leads nowhere yet. DNS needs $domain and *.$domain pointing to this server."
  done
  if [ -n "$email" ]; then
    say "Choose your password here. The link works once, for a week:"
    opencvx member link "$email"
  else
    say "Let somebody in with: opencvx member link you@example.com"
  fi
  exit 0
fi

old=$(readlink "$root/current" || echo "$new")
caddy=$(readlink -f "$root/current/bin/caddy" || true)
cmp -s "$caddy" "$new/bin/caddy" && balancer=same || balancer=new
[ $balancer = new ] || cmp -s "$old/share/Caddyfile" "$new/share/Caddyfile" || balancer=changed
point "$new"
if ! roll; then
  [ "$old" != "$new" ] || die "it does not start"
  say "opencvx $version does not start. Going back to ${old##*/}"
  point "$old"
  roll || die "${old##*/} does not start either"
  die "still ${old##*/}. Why $version did not start is above"
fi
# It takes new settings while it runs. Only for another Caddy it has to stop, and for a few seconds nobody answers. One that
# refuses its settings goes on with those it has, so it must not be stopped then.
case $balancer in
  new) systemctl restart opencvx-caddy ;;
  changed) systemctl reload-or-restart opencvx-caddy || die "$version runs, but the load balancer refuses its new settings and keeps the old ones. Why: journalctl -u opencvx-caddy" ;;
esac
# monitor.sh was run here, and there may be new rules.
[ ! -d "$etc/monitoring" ] || systemctl restart prometheus
# The version before stays, for the way back.
for each in "$root"/[0-9]*; do [ "$each" = "$new" ] || [ "$each" = "$old" ] || rm -rf "$each"; done
say "opencvx $version runs. The way back: opencvx upgrade ${old##*/}"
