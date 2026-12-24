#!/bin/sh
# Restarts what still runs but does not answer. systemd itself only starts what has ended. A timer runs this every minute.
# Something stopped by hand stays stopped.
set -eu
again() { echo "$1 does not answer, restarting it"; systemctl restart "$1"; exit 0; }
well() { for _ in 1 2 3; do curl -sf -m 4 -o /dev/null "http://127.0.0.1:32${1}0/_opencvx/health" && return 0; sleep 2; done; return 1; }

# Only the Postgres that the installer made.
if systemctl is-active -q postgresql@18-opencvx; then
  port=$(pg_lsclusters -h | awk '$1 == 18 && $2 == "opencvx" { print $3 }')
  answer=0
  pg_isready -q -h 127.0.0.1 -p "$port" -t 10 || answer=$?
  # 1: it reads its log after a crash, which may take long, and a restart would begin that again.
  # Without the database no node is well, and restarting them does not help.
  case $answer in 0) ;; 2) again postgresql@18-opencvx ;; *) exit 0 ;; esac
fi
# One at a time, so that the other can serve. A node that has just started gets a minute.
for node in 1 2; do
  systemctl is-active -q "opencvx@$node" || continue
  since=$(systemctl show -P ActiveEnterTimestampMonotonic "opencvx@$node")
  now=$(awk '{ print int($1) }' /proc/uptime)
  [ $((now - since / 1000000)) -ge 60 ] || continue
  well "$node" || again "opencvx@$node"
done
