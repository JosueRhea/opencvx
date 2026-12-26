#!/bin/sh
# While all is well, puts off a message that waits at ntfy and says that this machine is silent. Nobody puts it off when the machine
# is dead, so it arrives. Run it every 10 minutes from cron: ntfy.sh takes 250 messages a day from an address. Needs ALERT_URL and
# HEALTH_URL in .env.
set -eu
cd "$(dirname "$0")"
of() { sed -n "s/^$1=//p" .env; }
curl -sf -m 10 --retry 2 -o /dev/null "$(of HEALTH_URL)"
for part in prometheus:9090 alertmanager:9093; do docker compose exec -T caddy wget -T 10 -qO /dev/null http://$part/-/healthy </dev/null; done
# ntfy may say to come again in hours, and curl would wait for that.
curl -sf -m 20 --retry 3 --retry-max-time 60 -o /dev/null -H "X-Delay: ${1:-25m}" -H "X-Sequence-ID: silent" -H "X-Title: The server is silent" -H "X-Priority: 5" \
  -d "Either the machine is gone, or its public address or its monitoring does not work." "$(of ALERT_URL)"
