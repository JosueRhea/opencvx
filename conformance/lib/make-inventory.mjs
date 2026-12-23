// node lib/make-inventory.mjs CONVEX_BACKEND_CHECKOUT
// Lists everything the reference exposes, from its own source plus the OpenAPI documents a running
// reference serves, into inventory.json. Coverage is measured against this list.
import fs from "node:fs";
import path from "node:path";
import { ROOT, startOracle } from "./targets.mjs";
import { freePorts } from "./proxy.mjs";

const src = process.argv[2];
const read = (p) => fs.readFileSync(path.join(src, p), "utf8");
const router = read("crates/local_backend/src/router.rs");
const body = (fn) => {
  const at = router.indexOf(`pub fn ${fn}`);
  const next = router.indexOf("\npub fn ", at + 1);
  return router.slice(at, next < 0 ? undefined : next);
};
const routes = new Set();
const add = (prefix, text) => {
  for (const m of text.matchAll(/\.route\(\s*"([^"]*)",\s*(?:axum::routing::)?(get|post|put|delete|patch)?/g)) {
    routes.add(`${(m[2] ?? "any").toUpperCase()} ${prefix}${m[1]}`.replace(/([^ ])\/$/, "$1"));
  }
};
// The exports and the well-known routes sit inside router() under other prefixes.
const main = body("router(");
const exportsPart = main.match(/let snapshot_export_routes[\s\S]*?;/)[0];
add("/api/export", exportsPart);
const rest = main.replace(exportsPart, "");
add("/api", rest.replace(/\.route\("\/\.well-known[^)]*\)/, "").replace(/let platform_routes = Router::new\(\)\.merge[\s\S]*?;/, ""));
routes.add("GET /.well-known/jwks.json");
add("/api", body("public_api_routes"));
add("/api/storage", body("storage_api_routes"));
add("/api/actions", body("action_callback_routes"));
add("/api", body("import_routes"));
add("/http", body("http_action_routes"));
add("/api/app_metrics", body("app_metrics_routes"));
add("", body("health_check_routes"));
add("/api/streaming_import", body("streaming_import_routes"));
add("/api", body("streaming_export_routes"));

const [port, sitePort] = await freePorts(2);
const oracle = await startOracle({ port, sitePort, log: "inventory" });
const headers = { authorization: `Convex ${oracle.adminKey}` };
for (const doc of ["dashboard_openapi.json", "public_openapi.json", "v1/openapi.json"]) {
  const r = await fetch(`${oracle.url}/api/${doc}`, { headers });
  if (!r.ok) throw new Error(`${doc}: ${r.status}`);
  const j = await r.json();
  const base = (j.servers?.[0]?.url ?? "/api").replace(/^.*(?=\/api)/, "").replace(/\/$/, "");
  const n = Object.entries(j.paths ?? {});
  for (const [p, ops] of n) for (const m of Object.keys(ops)) if (/^(get|post|put|delete|patch)$/.test(m)) routes.add(`${m.toUpperCase()} ${base}${p}`);
  console.log(`${doc}: ${n.length} paths under ${base}`);
}
oracle.stop();

const syscalls = new Set();
for (const f of ["action/async_syscall.rs", "action/syscall.rs", "udf/async_syscall.rs", "udf/syscall.rs"])
  for (const m of read(`crates/isolate/src/environment/${f}`).matchAll(/^\s*"([a-zA-Z0-9.]+\/[A-Za-z_/]+)"(?:\s+if [^=]*)?\s*=>/gm)) syscalls.add(m[1]);

const proto = read("npm-packages/convex/src/browser/sync/protocol.ts");
const types = [...new Set([...proto.matchAll(/type: "(\w+)"/g)].map((m) => m[1]))];
const server = new Set(["Transition", "TransitionChunk", "MutationResponse", "ActionResponse", "AuthError", "FatalError", "Ping"]);
const parts = { Add: "client ModifyQuerySet.Add", Remove: "client ModifyQuerySet.Remove", QueryUpdated: "server Transition.QueryUpdated", QueryFailed: "server Transition.QueryFailed", QueryRemoved: "server Transition.QueryRemoved" };
const sync = types.filter((t) => t !== "Authenticate").map((t) => parts[t] ?? `${server.has(t) ? "server" : "client"} ${t}`);
sync.push("client Authenticate.Admin", "client Authenticate.User", "client Authenticate.None");

const system = [];
const base = path.join(src, "npm-packages/system-udfs/convex/_system");
for (const dir of ["cli", "frontend", "repl"])
  for (const f of fs.readdirSync(path.join(base, dir)))
    if (f.endsWith(".ts") && !/\.test\.ts$/.test(f)) {
      const code = fs.readFileSync(path.join(base, dir, f), "utf8");
      for (const m of code.matchAll(/^export (?:const (\w+)|(default))\s*=?\s*(?:\w*[qQ]uery\w*|\w*[mM]utation\w*|\w*[aA]ction\w*)[<(]/gm)) system.push(`_system/${dir}/${f.slice(0, -3)}:${m[1] ?? "default"}`);
    }
const out = { route: [...routes].sort(), syscall: [...syscalls].sort(), sync: [...new Set(sync)].sort(), system: system.sort() };
fs.writeFileSync(path.join(ROOT, "inventory.json"), JSON.stringify(out, null, 1) + "\n");
console.log(Object.entries(out).map(([k, v]) => `${k} ${v.length}`).join(", "));
