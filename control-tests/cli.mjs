// Drives the control plane with the real CLI, as a person would who was given an account. Run it with
//   node control-tests/cli.mjs
// It needs bin/opencvx and the development Postgres, and cleans up after itself.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(repo, "conformance/package.json"));
const pg = require("pg");
const modules = path.join(repo, "conformance/node_modules");
const cli = path.join(modules, "convex/bin/main.js");
const bin = process.env.OPENCVX_BIN ?? path.join(repo, "bin/opencvx");
const server = process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329";
const database = `opencvx_control_${process.pid}`;
const db = `${server}/${database}?sslmode=disable`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "control-"));

let failed = 0;
const ok = (name, yes, seen) => {
  if (!yes) failed++;
  console.log(`${yes ? "ok  " : "FAIL"} ${name}${yes ? "" : `\n     ${typeof seen === "string" ? seen.trim().replaceAll("\n", "\n     ") : JSON.stringify(seen)}`}`);
};
const freePort = () => new Promise((done) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

async function sql(text, base = "postgres") {
  const c = new pg.Client(`${server}/${base}`);
  await c.connect();
  try { return (await c.query(text)).rows; } finally { await c.end(); }
}

const [port, sitePort] = [await freePort(), await freePort()];
const control = `http://localhost:${port}`;
const url = `http://{}.localhost:${port}`;
const at = (name) => `http://127.0.0.1:${port}`;

/// A folder with an app in it. Nothing of the real account or environment of whoever runs this gets in.
function app(name) {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, "convex"), { recursive: true });
  fs.symlinkSync(modules, path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, private: true, type: "module", dependencies: { convex: "*" } }));
  fs.writeFileSync(path.join(dir, "convex/hello.ts"), `import { query, mutation } from "./_generated/server";\ndeclare const process: { env: Record<string, string | undefined> };\nexport const who = query({ args: {}, handler: async (ctx) => \`\${process.env.GREETING ?? "hello"} from ${name}, \${(await ctx.db.query("notes").collect()).length} notes\` });\nexport const add = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("notes", {}); } });\n`);
  return dir;
}

/// Runs `convex ARGS` in an app. With `token` as that person, otherwise with what `env` says.
const convex = (dir, args, { token, env = {} } = {}) => new Promise((done) => {
  const clean = { PATH: process.env.PATH, HOME: path.join(work, "home"), CI: "1", CONVEX_PROVISION_HOST: control, ...(token ? { CONVEX_OVERRIDE_ACCESS_TOKEN: token } : {}), ...env };
  execFile(process.execPath, [cli, ...args], { cwd: dir, env: clean, timeout: 60000 }, (error, out, err) => done({ code: error ? (error.code ?? 1) : 0, out: out.trim(), text: `${out}${err}` }));
});

const ask = async (token, method, where, body, host = control) => {
  const r = await fetch(`${host}${where}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "convex-client": "npm-cli-1.52.0", ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { /* an empty answer, or none in JSON */ }
  return { status: r.status, json, text };
};
const member = (email) => execFileSync(bin, ["member", "create", email, "--db", db]).toString().trim();

await sql(`CREATE DATABASE ${database}`);
fs.mkdirSync(path.join(work, "home"));
const ada = member("Ada@example.com");
const log = fs.openSync(path.join(work, "node.log"), "w");
const node = spawn(bin, ["serve", "--db", db, "--port", `${port}`, "--site-port", `${sitePort}`, "--url", url, "--site-url", `http://{}.localhost:${sitePort}`, "--control-url", control], { stdio: ["ignore", log, log] });

try {
  for (let i = 0; ; i++) {
    if ((await fetch(`${at()}/version`).catch(() => null))?.ok) break;
    if (i > 100) throw new Error("the node does not start");
    await new Promise((r) => setTimeout(r, 100));
  }

  // ---- One person: a project out of nothing, then production --------------------------------------
  const shop = app("shop");
  let r = await convex(shop, ["dev", "--once", "--configure", "new", "--project", "My Shop", "--dev-deployment", "cloud", "--team", "ada"], { token: ada });
  ok("convex dev makes a project and pushes to it", r.code === 0, r.text);
  const local = fs.existsSync(path.join(shop, ".env.local")) ? fs.readFileSync(path.join(shop, ".env.local"), "utf8") : "";
  const dev = local.match(/^CONVEX_DEPLOYMENT=dev:([a-z]+-[a-z]+-\d+)/m)?.[1];
  ok("the app remembers its deployment and address", dev && local.includes(`http://${dev}.localhost:${port}`), local);
  r = await convex(shop, ["run", "hello:who"], { token: ada });
  ok("a function runs on it", r.out.includes("hello from shop, 0 notes"), r.text);

  const teams = (await ask(ada, "GET", "/api/teams")).json;
  ok("ada has a team", teams?.length === 1 && teams[0].slug === "ada", teams);
  const team = teams[0].id;
  const projects = (await ask(ada, "GET", `/v1/teams/${team}/projects`)).json;
  const project = projects?.items[0];
  ok("the project is listed with its dev deployment", project?.slug === "my-shop" && project.devDeploymentName === dev && !project.prodDeploymentName, projects);

  r = await convex(shop, ["env", "default", "set", "GREETING", "welcome", "--type", "prod"], { token: ada });
  ok("a default variable is set", r.code === 0, r.text);
  r = await convex(shop, ["deploy", "-y"], { token: ada });
  ok("convex deploy makes production", r.code === 0, r.text);
  r = await convex(shop, ["run", "--prod", "hello:who"], { token: ada });
  ok("production is another deployment and has the default variable", r.out.includes("welcome from shop, 0 notes"), r.text);
  const prod = (await ask(ada, "GET", `/v1/projects/${project.id}`)).json?.prodDeploymentName;

  // ---- Keys -----------------------------------------------------------------------------------------
  r = await convex(shop, ["deployment", "token", "create", "ci", "--deployment", "prod"], { token: ada });
  const key = r.out.split("\n").at(-1);
  ok("a deploy key for production", key.startsWith(`prod:${prod}|`), r.text);
  const withKey = { env: { CONVEX_DEPLOY_KEY: key } };
  r = await convex(shop, ["deploy", "-y"], withKey);
  ok("the key alone deploys", r.code === 0, r.text);
  const admin = (k, host = prod) => fetch(`${at()}/api/check_admin_key`, { headers: { authorization: `Convex ${k.replace(/^[a-z]+:/, "")}`, host } }).then((x) => x.status);
  ok("the key opens production", (await admin(key)) === 200);
  ok("a changed key does not", (await admin(key.slice(0, -1) + (key.endsWith("0") ? "1" : "0"))) === 401);
  ok("nor does it open another deployment", (await admin(key.replace(prod, dev))) === 401);
  r = await convex(shop, ["deployment", "token", "delete", "ci", "--deployment", "prod"], { token: ada });
  ok("the key is taken back", r.code === 0 && (await admin(key)) === 401, r.text);
  r = await convex(shop, ["deploy", "-y"], withKey);
  ok("and deploys no longer", r.code !== 0, r.text);

  // ---- More deployments, and previews -----------------------------------------------------------------
  r = await convex(shop, ["deployment", "create", "staging", "--type", "dev"], { token: ada });
  ok("a deployment with a reference", r.code === 0, r.text);
  r = await convex(shop, ["env", "set", "GREETING", "hi", "--deployment", "staging"], { token: ada });
  const staged = await convex(shop, ["env", "list", "--deployment", "staging"], { token: ada });
  ok("which commands find by it", r.code === 0 && staged.out.includes("GREETING=hi"), r.text + staged.text);
  const preview = (await ask(ada, "POST", `/v1/projects/${project.id}/create_preview_deploy_key`, { name: "vercel" })).json?.previewDeployKey;
  ok("a key for previews", preview?.startsWith("preview:ada:my-shop|"), preview);
  const branch = { env: { CONVEX_DEPLOY_KEY: preview } };
  r = await convex(shop, ["deploy", "-y", "--preview-create", "fix/Header"], branch);
  ok("a preview for a branch", r.code === 0, r.text);
  const list = async () => (await ask(ada, "GET", `/v1/projects/${project.id}/list_deployments`)).json;
  const first = (await list()).find((d) => d.deploymentType === "preview");
  ok("it ends by itself", first?.expiresAt > Date.now() + 13 * 86400e3 && first.reference === "preview/fix/header", first);
  r = await convex(shop, ["deploy", "-y", "--preview-create", "fix/Header"], branch);
  const again = (await list()).filter((d) => d.deploymentType === "preview");
  ok("the next one replaces it", r.code === 0 && again.length === 1 && again[0].name !== first.name, r.text);
  ok("a key for previews does not open production", (await ask(preview, "POST", "/api/deployment/provision_and_authorize", { teamSlug: "ada", projectSlug: "my-shop", deploymentType: "prod" })).status === 403);
  ok("nor may it delete the project", (await ask(preview, "POST", `/v1/projects/${project.id}/delete`)).status === 403);

  // ---- Somebody else ------------------------------------------------------------------------------------
  const bob = member("bob@example.com");
  await Promise.all([
    ["GET", `/v1/projects/${project.id}`], ["GET", `/v1/teams/ada/projects/my-shop`], ["GET", `/v1/teams/${team}/projects`], ["GET", `/v1/deployments/${prod}`], ["GET", `/v1/teams/${team}/list_members`],
    ["POST", `/v1/projects/${project.id}/delete`], ["POST", `/v1/deployments/${prod}/delete`], ["POST", `/v1/deployments/${prod}/create_deploy_key`, { name: "x" }], ["GET", `/v1/deployments/${prod}/list_deploy_keys`],
    ["GET", `/api/deployment/${prod}/team_and_project`], ["POST", "/api/deployment/authorize_prod", { deploymentName: prod }], ["POST", "/api/deployment/provision_and_authorize", { teamSlug: "ada", projectSlug: "my-shop", deploymentType: "dev" }],
    ["POST", "/api/claim_preview_deployment", { projectSelection: { kind: "teamAndProjectSlugs", teamSlug: "ada", projectSlug: "my-shop" }, identifier: "x" }],
  ].map(async ([method, where, body]) => {
    const seen = await ask(bob, method, where, body);
    ok(`a stranger gets nothing from ${method} ${where.replace(prod, "PROD")}`, seen.status === 404, seen);
    const none = await ask(null, method, where, body);
    ok(`and without a token neither`, none.status === 401, none);
  }));

  // Bob joins as a developer: his own dev deployment, but not production.
  const [{ id: bobId }] = await sql("SELECT id FROM members WHERE email = 'bob@example.com'", database);
  await sql(`INSERT INTO team_members VALUES (${team}, ${bobId}, 'developer')`, database);
  const his = await ask(bob, "POST", "/api/deployment/provision_and_authorize", { teamSlug: "ada", projectSlug: "my-shop", deploymentType: "dev" });
  ok("a developer has a dev deployment of their own", his.status === 200 && his.json.deploymentName !== dev, his);
  const bobKey = his.json.adminKey;
  ok("whose key works", (await admin(bobKey, his.json.deploymentName)) === 200);
  ok("a developer may not open production", (await ask(bob, "POST", "/api/deployment/authorize_prod", { deploymentName: prod })).status === 403);
  ok("nor delete the project", (await ask(bob, "POST", `/v1/projects/${project.id}/delete`)).status === 403);
  ok("nor read the audit log", (await ask(bob, "GET", `/v1/teams/${team}/list_audit_log_events`)).status === 403);
  await sql(`DELETE FROM team_members WHERE member = ${bobId} AND team = ${team}`, database);
  ok("who leaves the team loses the keys at once", (await admin(bobKey, his.json.deploymentName)) === 401);
  ok("the last admin stays one", (await ask(ada, "POST", `/v1/teams/${team}/update_team_member_role`, { memberId: (await sql("SELECT id FROM members WHERE email = 'ada@example.com'", database))[0].id * 1, role: "developer" })).status === 400);

  // ---- The rest of what is asked --------------------------------------------------------------------------
  const pat = (await ask(ada, "POST", "/v1/create_personal_access_token", { name: "laptop" })).json?.accessToken;
  ok("a token of one's own", (await ask(pat, "HEAD", "/api/authorize")).status === 200, pat);
  await ask(ada, "POST", "/v1/delete_personal_access_token", { id: pat });
  ok("and it is gone when deleted", (await ask(pat, "HEAD", "/api/authorize")).status === 401);
  const page = (await ask(ada, "GET", `/v1/teams/${team}/list_deployments?limit=2`)).json;
  const rest = (await ask(ada, "GET", `/v1/teams/${team}/list_deployments?limit=1000&cursor=${page?.pagination.nextCursor}`)).json;
  ok("pages do not overlap", page?.items.length === 2 && page.pagination.hasMore && !rest.pagination.hasMore && !rest.items.some((d) => page.items.some((e) => e.id === d.id)), page);
  const events = (await ask(ada, "GET", `/v1/teams/${team}/list_audit_log_events?from=0&to=9999999999999`)).json?.items.map((e) => e.action);
  ok("the audit log knows it", ["project:create", "deployment:create", "deployment:token:create", "deployment:token:delete"].every((a) => events?.includes(a)), events);
  ok("the same paths on another host do not exist", (await ask(ada, "GET", "/api/teams", undefined, at())).status === 404);
  const renamed = await ask(ada, "PATCH", `/v1/projects/${project.id}`, { name: "Shop", slug: "shop" });
  ok("a project is renamed", renamed.json?.slug === "shop" && renamed.json.name === "Shop", renamed);
  await Promise.all(["%00", "9999999999999999999999", "-1", "'", "1e3", "ada%27--"].map(async (bad) => {
    const seen = await Promise.all([ask(ada, "GET", `/v1/projects/${bad}`), ask(ada, "GET", `/v1/teams/${bad}/projects`), ask(ada, "GET", `/v1/deployments/${bad}`), ask(ada, "GET", `/v1/teams/${team}/projects?cursor=${bad}`)]);
    ok(`nonsense is refused: ${bad}`, seen.every((s) => s.status >= 400 && s.status < 500), seen);
  }));

  const knows = (domain, headers = {}) => fetch(`${at()}/_opencvx/knows?domain=${domain}`, { headers }).then((x) => x.status);
  ok("certificates are for names that are here", (await knows(`${prod}.localhost`)) === 200 && (await knows("localhost")) === 200);
  ok("and for no others", (await Promise.all(["nobody.localhost", "example.com", "", `x.${prod}.localhost`, "%00"].map((d) => knows(d)))).every((s) => s === 404));
  ok("strangers cannot ask", (await knows(`${prod}.localhost`, { "x-forwarded-for": "1.2.3.4" })) === 404);

  // ---- The end ------------------------------------------------------------------------------------------
  const gone = await ask(ada, "POST", `/v1/projects/${project.id}/delete`);
  ok("the project is deleted", gone.status === 200, gone);
  ok("and its deployments with it", (await sql("SELECT (SELECT count(*) FROM deployments) + (SELECT count(*) FROM placed) AS n", database))[0].n === "0");
} finally {
  node.kill("SIGTERM");
  await once(node, "exit");
  await sql(`DROP DATABASE ${database} WITH (FORCE)`);
  if (failed) console.log(`the log of the node: ${path.join(work, "node.log")}`);
  else fs.rmSync(work, { recursive: true });
}
console.log(failed ? `${failed} FAILED` : "all well");
process.exit(failed ? 1 : 0);
