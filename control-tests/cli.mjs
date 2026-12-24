// Drives the control plane with the real CLI, as a person would who was given an account. Run it with
//   node control-tests/cli.mjs
// It needs bin/opencvx and the development Postgres, and cleans up after itself, as do the others here.
import fs from "node:fs";
import path from "node:path";
import { app, ask, control, convex, direct, member, ok, port, run, sql, until } from "./rig.mjs";

await run(async () => {
  const ada = member("Ada@example.com");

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
  const admin = (k, host = prod) => fetch(`${direct}/api/check_admin_key`, { headers: { authorization: `Convex ${k.replace(/^[a-z]+:/, "")}`, host } }).then((x) => x.status);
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
  const [{ id: bobId }] = await sql("SELECT id FROM members WHERE email = 'bob@example.com'");
  await sql(`INSERT INTO team_members VALUES (${team}, ${bobId}, 'developer')`);
  const his = await ask(bob, "POST", "/api/deployment/provision_and_authorize", { teamSlug: "ada", projectSlug: "my-shop", deploymentType: "dev" });
  ok("a developer has a dev deployment of their own", his.status === 200 && his.json.deploymentName !== dev, his);
  const bobKey = his.json.adminKey;
  ok("whose key works", (await admin(bobKey, his.json.deploymentName)) === 200);
  const pulse = async (as, ...of) => (await ask(as, "GET", `/app/pulse?of=${of.join(",")}`));
  const beat = await until(async () => (await pulse(ada, dev, prod, "nobody-here-1")).json, (x) => x?.[dev]?.calls.reduce((a, b) => a + b, 0) > 0);
  ok("how several deployments are doing", Object.keys(beat).sort().join() === [dev, prod].sort().join() && beat[dev].calls.length === 12 && beat[dev].failed === 0 && Math.abs(Date.now() - beat[prod].deployed) < 300000, beat);
  const seen = (await pulse(bob, dev, prod, his.json.deploymentName)).json;
  ok("of production a developer learns nothing, and of what was never deployed to there is no time", !(prod in seen) && seen[his.json.deploymentName].deployed === null, seen);
  ok("a stranger learns nothing", (await pulse("0123", dev)).status === 401);
  ok("and nobody asks for too many", (await pulse(ada, ...Array(101).fill("x"))).status === 400);
  ok("a developer may not open production", (await ask(bob, "POST", "/api/deployment/authorize_prod", { deploymentName: prod })).status === 403);
  ok("nor delete the project", (await ask(bob, "POST", `/v1/projects/${project.id}/delete`)).status === 403);
  ok("nor read the audit log", (await ask(bob, "GET", `/v1/teams/${team}/list_audit_log_events`)).status === 403);
  await sql(`DELETE FROM team_members WHERE member = ${bobId} AND team = ${team}`);
  ok("who leaves the team loses the keys at once", (await admin(bobKey, his.json.deploymentName)) === 401);
  ok("the last admin stays one", (await ask(ada, "POST", `/v1/teams/${team}/update_team_member_role`, { memberId: (await sql("SELECT id FROM members WHERE email = 'ada@example.com'"))[0].id * 1, role: "developer" })).status === 400);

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
  ok("the same paths on another host do not exist", (await ask(ada, "GET", "/api/teams", undefined, direct)).status === 404);
  const renamed = await ask(ada, "PATCH", `/v1/projects/${project.id}`, { name: "Shop", slug: "shop" });
  ok("a project is renamed", renamed.json?.slug === "shop" && renamed.json.name === "Shop", renamed);
  await Promise.all(["%00", "9999999999999999999999", "-1", "'", "1e3", "ada%27--"].map(async (bad) => {
    const seen = await Promise.all([ask(ada, "GET", `/v1/projects/${bad}`), ask(ada, "GET", `/v1/teams/${bad}/projects`), ask(ada, "GET", `/v1/deployments/${bad}`), ask(ada, "GET", `/v1/teams/${team}/projects?cursor=${bad}`)]);
    ok(`nonsense is refused: ${bad}`, seen.every((s) => s.status >= 400 && s.status < 500), seen);
  }));

  const knows = (domain, headers = {}) => fetch(`${direct}/_opencvx/knows?domain=${domain}`, { headers }).then((x) => x.status);
  ok("certificates are for names that are here", (await knows(`${prod}.localhost`)) === 200 && (await knows("localhost")) === 200);
  ok("and for no others", (await Promise.all(["nobody.localhost", "example.com", "", `x.${prod}.localhost`, "%00"].map((d) => knows(d)))).every((s) => s === 404));
  ok("strangers cannot ask", (await knows(`${prod}.localhost`, { "x-forwarded-for": "1.2.3.4" })) === 404);

});
