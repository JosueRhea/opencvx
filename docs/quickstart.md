# Quick start

You need Docker with Compose, Node.js 22 or newer, port 80, and this checkout. The first build downloads the
compiler and V8.

```sh
cp deploy/env.example deploy/.env
sed -i.bak "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" deploy/.env && rm deploy/.env.bak
docker compose -f deploy/compose.yaml up -d --build --wait
docker compose -f deploy/compose.yaml exec opencvx-1 opencvx deployment create main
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
