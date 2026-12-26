#!/bin/sh
# Watches opencvx on this server, and sends what is wrong to a phone: Prometheus, Alertmanager and two exporters from the
# distribution, on 127.0.0.1 only. docs/monitoring.md has the rest. Run it again to change the addresses.
#   sudo sh /opt/opencvx/current/share/monitor.sh https://ntfy.sh/TOPIC [HEARTBEAT_URL]
set -eu
umask 022
alert=${1:-} heartbeat=${2:-}
share=/opt/opencvx/current/share etc=/etc/opencvx/monitoring
die() { echo "opencvx: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run it as root, with sudo"
[ -n "$alert" ] || die "say where alerts go, such as https://ntfy.sh/opencvx-$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
port=$(pg_lsclusters -h 2>/dev/null | awk '$1 == 18 && $2 == "opencvx" { print $3 }')
[ -n "$port" ] || die "this is for the Postgres that the installer makes. For another one see docs/monitoring.md"

mkdir -p "$etc"
cat >"$etc/prometheus.yml" <<YAML
global: { scrape_interval: 5s, evaluation_interval: 5s }
rule_files: [$share/alerts.yaml]
alerting: { alertmanagers: [{ static_configs: [{ targets: ["127.0.0.1:9093"] }] }] }
scrape_configs:
  - job_name: opencvx
    metrics_path: /_opencvx/metrics
    static_configs:
      - { targets: ["127.0.0.1:3210"], labels: { instance: opencvx@1 } }
      - { targets: ["127.0.0.1:3220"], labels: { instance: opencvx@2 } }
  - { job_name: postgres, static_configs: [{ targets: ["127.0.0.1:9187"], labels: { instance: "$(hostname)" } }] }
  - { job_name: machine, static_configs: [{ targets: ["127.0.0.1:9100"], labels: { instance: "$(hostname)" } }] }
YAML
# What ntfy makes of an alert. In the address and not in headers, which the Alertmanager of Ubuntu 24.04 cannot send.
encoded() { od -An -v -tx1 | tr -d ' \n' | sed 's/../%&/g'; }
title=$(printf %s '{{if eq .status "resolved"}}Over: {{end}}{{.commonLabels.alertname}}' | encoded)
message=$(printf %s '{{range .alerts}}{{if and (eq .status "resolved") (eq $.status "firing")}}Over: {{end}}{{.annotations.summary}}{{"\n"}}{{end}}' | encoded)
priority=$(printf %s '{{if eq .status "resolved"}}2{{else if has .commonLabels.alertname (list "AllNodesDown" "DatabaseDown" "NoPrimary")}}5{{else}}4{{end}}' | encoded)
outside=
[ -z "$heartbeat" ] || outside=", webhook_configs: [{ url: '$heartbeat', send_resolved: false }]"
# The addresses are in here and not in files of their own: with those, the Alertmanager of Ubuntu 24.04 crashes when it is refused
# a message. Whoever knows them can read the alerts.
rm -f "$etc/alertmanager.yml" "$etc/send"
(umask 077 && cat >"$etc/alertmanager.yml") <<YAML
route:
  receiver: people
  group_by: [alertname]
  group_wait: 10s
  group_interval: 1m
  repeat_interval: 4h
  routes: [{ matchers: [alertname = Alive], receiver: outside, group_wait: 0s, group_interval: 5m, repeat_interval: 5m }]
# One alert for one trouble.
inhibit_rules:
  - { source_matchers: [alertname = AllNodesDown], target_matchers: [alertname = NodeDown] }
  - { source_matchers: [alertname = DatabaseDown], target_matchers: [alertname =~ "NodeWithoutDatabase|ManyFailures|WorkWaits"] }
receivers:
  - { name: people, webhook_configs: [{ url: '$alert?template=yes&title=$title&message=$message&priority=$priority', send_resolved: true }] }
  - { name: outside$outside }
YAML

# Before the packages, whose services start at once and would listen for everybody.
service() {
  mkdir -p "/etc/systemd/system/$1.service.d"
  printf 'ARGS="%s"\n%s\n' "$2" "${3:-}" >"$etc/$1.env"
  printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nEnvironmentFile=%s\nRestart=always\nRestartSec=1\nMemoryMax=512M\n' "$etc/$1.env" >"/etc/systemd/system/$1.service.d/opencvx.conf"
}
service prometheus "--config.file=$etc/prometheus.yml --web.listen-address=127.0.0.1:9090 --storage.tsdb.retention.time=30d --storage.tsdb.retention.size=2GB"
service prometheus-alertmanager "--config.file=$etc/alertmanager.yml --web.listen-address=127.0.0.1:9093 --cluster.listen-address="
service prometheus-node-exporter "--web.listen-address=127.0.0.1:9100 --collector.textfile.directory=/var/backups/opencvx/metrics"
service prometheus-postgres-exporter "--web.listen-address=127.0.0.1:9187 --no-collector.stat_bgwriter" "DATA_SOURCE_NAME=\"postgresql:///opencvx?host=/var/run/postgresql&port=$port\""
systemctl daemon-reload
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
apt-get update -qq
apt-get install -y -qq --no-install-recommends prometheus prometheus-alertmanager prometheus-node-exporter prometheus-postgres-exporter >/dev/null

(umask 077 && printf %s "$alert" >"$etc/alert" && printf %s "$heartbeat" >"$etc/heartbeat")
chown prometheus "$etc/alertmanager.yml"
# The exporter logs in as the user of the system that it runs as, without a password.
runuser -u postgres -- psql -q -v ON_ERROR_STOP=1 -p "$port" >/dev/null <<'SQL'
SELECT 'CREATE ROLE prometheus LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'prometheus') \gexec
GRANT pg_monitor TO prometheus;
SQL
install -d -m 755 -o postgres -g postgres /var/backups/opencvx/metrics
systemctl restart prometheus prometheus-alertmanager prometheus-node-exporter prometheus-postgres-exporter
systemctl enable -q --now opencvx-alive.timer
for _ in $(seq 30); do
  curl -sf -o /dev/null http://127.0.0.1:9090/-/ready && curl -sf -o /dev/null http://127.0.0.1:9093/-/ready && {
    curl -sf -m 20 --retry 3 --retry-max-time 60 -o /dev/null -H "X-Title: opencvx is being watched" -H "X-Priority: 3" -d "What goes wrong on $(hostname) arrives here." "$alert" || die "$alert does not take messages"
    echo "opencvx is being watched. A message about this is on its way to you."
    exit 0
  }
  sleep 1
done
journalctl -u prometheus -u prometheus-alertmanager -n 15 --no-pager -o cat >&2
die "the monitoring does not start"
