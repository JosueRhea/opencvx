// The `opencvx` command of a developer, against a node of our own. It has to find the login and the deployment where the CLI of
// Convex keeps them, and hand everything else over to that CLI.
//   (cd cli && blood build -o ../bin/opencvx-cli) && node control-tests/opencvx.mjs
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app, ask, control, member, ok, port, run, until, work } from "./rig.mjs";

const bin = process.env.OPENCVX_CLI ?? path.join(import.meta.dirname, "../bin/opencvx-cli");

await run(async () => {
  const ada = member("ada@example.com");
  const home = path.join(work, "home");
  const shop = app("shop");
  // The login as Convex's CLI writes it, and the server as `opencvx login` remembers it.
  fs.mkdirSync(path.join(home, `.convex-test-${port}`));
  fs.writeFileSync(path.join(home, `.convex-test-${port}/config.json`), JSON.stringify({ accessToken: ada }));
  fs.mkdirSync(path.join(home, ".opencvx"));
  fs.writeFileSync(path.join(home, ".opencvx/server"), `${control}\n`);
  const base = { PATH: process.env.PATH, HOME: home, CI: "1" };
  const cvx = (args, { cwd = shop, env = {}, input } = {}) => new Promise((done) => {
    const p = execFile(bin, args, { cwd, env: { ...base, ...env }, timeout: 60000 }, (error, out, err) => done({ code: error ? (error.code ?? 1) : 0, out: out.trim(), err: err.trim(), text: `${out}${err}` }));
    p.stdin.end(input);
  });
  fs.appendFileSync(path.join(shop, "convex/hello.ts"), `
import { action } from "./_generated/server";
import { api } from "./_generated/api";
export const say = mutation(async (_ctx, args: any) => { console.log("number " + args.n); await _ctx.db.insert("notes", { n: args.n } as any); return args; });
export const fail = mutation(async (_ctx, args: any) => { throw new Error("no more " + (args.what ?? "stock")); });
export const both: any = action(async (ctx) => { await ctx.runMutation((api as any).hello.say, { n: "both\\u001b[2J" }); console.warn("careful"); });\n`);

  const version = fs.readFileSync(path.join(import.meta.dirname, "../package.blood"), "utf8").match(/version: "(.+)"/)[1];
  ok("the version is that of the server", (await cvx(["version"])).out === version);

  // ---- Handing over ------------------------------------------------------------------------------------
  let r = await cvx(["dev", "--once", "--configure", "new", "--project", "Shop", "--dev-deployment", "cloud", "--team", "ada"]);
  ok("opencvx dev is convex dev, at our server", r.code === 0 && fs.readFileSync(path.join(shop, ".env.local"), "utf8").includes("CONVEX_DEPLOYMENT=dev:"), r.text);
  const name = fs.readFileSync(path.join(shop, ".env.local"), "utf8").match(/^CONVEX_DEPLOYMENT=dev:(\S+)/m)[1];
  r = await cvx(["env", "set", "GREETING", "hi"]);
  ok("opencvx env", r.code === 0, r.text);
  r = await cvx(["run", "hello:who", "--push"]);
  ok("options that only Convex's CLI has go to it", r.code === 0 && r.out.includes("hi from shop"), r.text);
  r = await cvx(["nonsense"]);
  ok("its exit code comes back", r.code !== 0, r.text);
  r = await cvx(["login", "status"]);
  ok("opencvx login status", r.code === 0 && /logged in/i.test(r.text), r.text);

  // ---- Functions, data and queries -------------------------------------------------------------------------
  r = await cvx(["run", "hello:who"]);
  ok("run", r.code === 0 && r.out === '"hi from shop, 0 notes"', r.text);
  r = await cvx(["run", "hello:say", "n=1", "name=Ada B"]);
  ok("run with NAME=VALUE", r.code === 0 && r.err.includes("number 1") && JSON.stringify(JSON.parse(r.out)) === '{"n":1,"name":"Ada B"}', r.text);
  r = await cvx(["run", "hello:say", '{"n":2}']);
  ok("run with JSON", r.code === 0 && JSON.parse(r.out).n === 2, r.text);
  r = await cvx(["run", "hello:fail", "what=time"]);
  ok("a function that fails is a command that fails", r.code === 1 && r.err.includes("no more time") && r.out === "", r.text);
  r = await cvx(["data"], { cwd: path.join(shop, "convex") });
  ok("data lists the tables, from a folder below too", r.code === 0 && r.out === "notes", r.text);
  r = await cvx(["data", "notes", "n=2", "--json"]);
  ok("data with a filter", r.code === 0 && JSON.parse(r.out).length === 1 && JSON.parse(r.out)[0].n === 2, r.text);
  r = await cvx(["query", 'db.query("notes")']);
  ok("an unfinished query gives documents", r.code === 0 && JSON.parse(r.out).length === 2, r.text);
  r = await cvx(["query"], { input: 'const all = await db.query("notes").collect();\nreturn all.map((x) => x.n);' });
  ok("statements, from the standard input", r.code === 0 && JSON.stringify(JSON.parse(r.out)) === "[1,2]", r.text);
  r = await cvx(["query", 'db.insert("notes", {})']);
  ok("a query cannot write", r.code === 1 && r.out === "", r.text);
  r = await cvx(["query", 'db.query("notes"']);
  ok("a mistake in the code is told", r.code === 1 && /Syntax|Unexpected|missing/i.test(r.err), r.text);

  // ---- SQL ---------------------------------------------------------------------------------------------------------
  r = await cvx(["sql", "SELECT 1"]);
  ok("sql says how to switch it on", r.code === 1 && r.err.includes("opencvx sql --on"), r.text);
  r = await cvx(["sql", "--on"]);
  ok("and does", r.code === 0 && r.out.startsWith("Analytics is on"), r.text);
  r = await cvx(["sql", "SELECT count(*) AS n, sum(n) AS n, 'é\n' AS text FROM notes"]);
  ok("sql gives objects, with every column", r.code === 0 && JSON.stringify(JSON.parse(r.out)) === '[{"n":2,"n_2":3,"text":"é\\n"}]', r.text);
  r = await cvx(["sql", "--json"], { input: "SELECT _id FROM notes\nWHERE n = 7" });
  ok("sql from the standard input, and no rows", r.code === 0 && r.out === "[]", r.text);
  r = await cvx(["sql", "SELECT nothing FROM notes"]);
  ok("a mistake in the SQL is told", r.code === 1 && r.err.includes("nothing") && r.out === "", r.text);
  r = await cvx(["sql", "SELECT 1", "--off"]);
  ok("a query does not switch it off", r.code === 1, r.text);
  r = await cvx(["sql", "--off"]);
  ok("sql --off", r.code === 0 && (await cvx(["sql", "SELECT 1"])).code === 1, r.text);

  // ---- Logs ---------------------------------------------------------------------------------------------------
  await cvx(["run", "hello:both"]);
  await cvx(["run", "hello:fail"]);
  await cvx(["run", "hello:fail"]);
  await until(() => cvx(["logs", "--failed"]), (x) => x.out.split("\n").length >= 3);
  r = await cvx(["logs", "hello:say"]);
  ok("logs of a function, the newest last", r.code === 0 && r.out.indexOf("number 1") < r.out.indexOf("number 2") && !r.out.includes("hello:who"), r.text);
  ok("nothing that a terminal would obey", r.out.includes("number both") && !r.out.includes("\x1b"), JSON.stringify(r.out));
  r = await cvx(["logs", "--failed", "--json"]);
  const failed = r.out.split("\n").map((x) => JSON.parse(x));
  ok("logs as JSON, a run in each line", failed.length === 3 && failed.every((x) => x.error.includes("no more")), r.text);
  r = await cvx(["logs", "--level", "warn", "-n", "1", "--text", "CAREFUL"]);
  ok("logs by level and text", r.out.includes("hello:both") && r.out.includes("careful"), r.text);
  r = await cvx(["errors"]);
  ok("errors, each once", r.code === 0 && /2x\s+hello:fail\s+no more stock/.test(r.out) && /1x\s+hello:fail\s+no more time/.test(r.out), r.text);
  const id = r.out.match(/--request (\S+)/)[1];
  r = await cvx(["logs", "--request", id]);
  ok("and the request that the line names", r.code === 0 && r.out.includes("no more stock") && r.out.split("\n").length === 1, r.text);
  const follow = spawn(bin, ["logs", "hello:say", "-f", "-n", "1"], { cwd: shop, env: base });
  let out = "";
  follow.stdout.on("data", (x) => (out += x));
  await until(() => out, (x) => x.includes("both"));
  await cvx(["run", "hello:fail"]);
  await cvx(["run", "hello:say", "n=77"]);
  await until(() => out, (x) => x.includes("number 77"));
  ok("logs -f goes on, with the same filter", out.includes("number 77") && !out.includes("no more") && out.match(/number both/g).length === 1, out);
  follow.kill();
  r = await cvx(["insights"]);
  ok("insights", r.code === 0 && r.out.includes("Nothing stands out"), r.text);

  // ---- Which deployment ------------------------------------------------------------------------------------
  r = await cvx(["open", "logs", "--no-open"]);
  ok("open", r.out === `${control}/d/${name}/logs`, r.text);
  r = await cvx(["data", "--deployment", name], { cwd: home });
  ok("a deployment by its name, from anywhere", r.code === 0 && r.out === "notes", r.text);
  r = await cvx(["data"], { cwd: home });
  ok("no deployment here", r.code === 1 && r.err.includes("This folder has no deployment"), r.text);
  r = await cvx(["data", "--prod"]);
  ok("a production without anything in it", r.code === 0 && r.out === "There are no tables yet.", r.text);
  r = await cvx(["deploy", "-y"]);
  ok("opencvx deploy", r.code === 0, r.text);
  r = await cvx(["run", "hello:who", "--prod"]);
  ok("--prod is another deployment", r.code === 0 && r.out === '"hello from shop, 0 notes"', r.text);
  const key = (await ask(ada, "POST", "/api/deployment/authorize_within_current_project", { selectedDeploymentName: name, projectSelection: { kind: "deploymentName", deploymentName: name } })).json;
  r = await cvx(["data"], { cwd: home, env: { CONVEX_SELF_HOSTED_URL: key.url, CONVEX_SELF_HOSTED_ADMIN_KEY: key.adminKey } });
  ok("with an address and a key", r.code === 0 && r.out === "notes", r.text);
  r = await cvx(["data"], { env: { CONVEX_OVERRIDE_ACCESS_TOKEN: member("bob@example.com") } });
  ok("not that of others", r.code === 1 && r.out === "", r.text);
  fs.rmSync(path.join(home, ".opencvx"), { recursive: true });
  r = await cvx(["deploy"], { cwd: home });
  ok("without a server nothing goes to Convex's cloud", r.code === 1 && r.err.includes("opencvx login"), r.text);
});
