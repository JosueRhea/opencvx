#!/bin/sh
# deploy/test-tls.sh: whether the load balancer gets certificates by itself, for deployments and for domains of people's own, and for
# nothing else. Two nodes of bin/opencvx on ports 4310 and up, Caddy in Docker with a certificate authority of its own on 4443.
set -eu
cd "$(dirname "$0")/.."
db=opencvx_tls_$$ work=$(mktemp -d) nodes=
sql() { node -e 'const pg=require("./conformance/node_modules/pg");(async()=>{const c=new pg.Client("postgres://opencvx@127.0.0.1:54329/"+process.argv[1]);await c.connect();await c.query(process.argv[2]);await c.end()})()' "$1" "$2"; }
end() { kill $nodes 2>/dev/null; docker rm -f opencvx-tls-test >/dev/null; sleep 2; sql postgres "DROP DATABASE $db WITH (FORCE)"; rm -rf "$work"; }
sql postgres "CREATE DATABASE $db"
trap end EXIT
export OPENCVX_DB="postgres://opencvx@127.0.0.1:54329/$db?sslmode=disable"
bin/opencvx deployment create one >/dev/null
sql "$db" "INSERT INTO domains (dep, host, site, made, verified) SELECT id, h.host, h.site, 0, h.verified FROM deployments, (VALUES ('api.friend.test', false, 1), ('friend.test', true, 1), ('soon.friend.test', false, NULL)) h (host, site, verified)"
for n in 4310 4320; do
  bin/opencvx serve --host 0.0.0.0 --port $n --site-port $((n + 1)) --url 'https://{}.example.test' --site-url 'https://{}.site.example.test' --control-url https://example.test 2>"$work/$n.log" &
  nodes="$nodes $!"
done
mkdir "$work/tls" "$work/sites"
printf 'tls {\n\ton_demand\n\tissuer internal\n}\n' >"$work/tls/on-demand.caddy"
printf 'https:// {\n\timport nodes {$API_NODES}\n}\n' >"$work/sites/domains.caddy"
h=host.docker.internal
docker run -d --name opencvx-tls-test -p 127.0.0.1:4443:443 -e API_HOSTS="https://example.test, https://*.example.test" -e SITE_HOSTS="https://*.site.example.test" \
  -e API_NODES="$h:4310 $h:4320" -e SITE_NODES="$h:4311 $h:4321" -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$work/tls:/etc/caddy/tls:ro" -v "$work/sites:/etc/caddy/sites:ro" caddy:2.11.9-alpine >/dev/null
sleep 5
bad=0
is() { # expected url
  got=$(curl -sk -m 10 --connect-to "::127.0.0.1:4443" -o "$work/body" -w '%{http_code}' "$2") || got=none
  [ "$got" = "$1" ] && echo "ok   $2 $got" || { echo "BAD  $2 $got, not $1"; bad=1; }
}
is 200 https://example.test/login
is 200 https://one.example.test/version
is 404 https://one.site.example.test/nothing
is 200 https://api.friend.test/version
is 404 https://friend.test/nothing
grep -q "HTTP actions" "$work/body" && echo "ok   and that is the answer of HTTP actions" || { echo "BAD  $(cat "$work/body")"; bad=1; }
is none https://soon.friend.test/version
is none https://nobody.example.test/version
is none https://stranger.test/version
exit $bad
