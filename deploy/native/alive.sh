#!/bin/sh
# While all is well, puts off a message that waits at ntfy and says that this machine is silent. Nobody puts it off when the machine
# is dead, so it arrives. A timer runs this every 30 minutes: ntfy.sh takes 250 messages a day from
# an address, and every 10 minutes used them up, so that alerts were refused too.
set -eu
# As somebody outside sees it: through the name, the certificate and the load balancer.
curl -sf -m 10 --retry 2 -o /dev/null "$(sed -n 's/^OPENCVX_CONTROL_URL=//p' /etc/opencvx/env)/_opencvx/health"
for port in 9090 9093; do curl -sf -m 10 -o /dev/null "http://127.0.0.1:$port/-/healthy"; done
# ntfy may say to come again in hours, and curl would wait for that.
curl -sf -m 20 --retry 3 --retry-max-time 60 -o /dev/null -H "X-Delay: 75m" -H "X-Sequence-ID: silent" -H "X-Title: The server is silent" -H "X-Priority: 5" \
  -d "Either $(hostname) is gone, or its public address or its monitoring does not work." "$(cat /etc/opencvx/monitoring/alert)"
