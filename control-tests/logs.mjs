// The logs: with the real CLI of Convex, which has to work as it does with Convex's own servers, and as our own tools read them.
//   node control-tests/logs.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app, ask, cli, control, convex, member, ok, on, run, until, work } from "./rig.mjs";

await run(async () => {
  const ada = member("ada@example.com");
  const shop = app("shop");
  fs.appendFileSync(path.join(shop, "convex/hello.ts"), `
import { action } from "./_generated/server";
import { api } from "./_generated/api";
export const say = mutation(async (_ctx, args: any) => { console.log("number " + args.n); });
export const fail = mutation(async () => { throw new Error("no more stock"); });
export const seen = query(async (_ctx, args: any) => { if (args.warn) console.warn("careful"); return 1; });
export const both: any = action(async (ctx) => { await ctx.runQuery((api as any).hello.seen, { warn: true }); await ctx.runMutation((api as any).hello.say, { n: "both" }); });
export const race = mutation(async (ctx) => { const all = await ctx.db.query("notes").collect(); await ctx.db.insert("notes", { n: all.length } as any); });
export const fill = mutation(async (ctx) => { for (let i = 0; i < 1000; i++) await ctx.db.insert("notes", { n: i } as any); });
export const heavy = query(async (ctx) => { for (let i = 0; i < 40; i++) await ctx.db.query("notes").take(1000); });\n`);
  let r = await convex(shop, ["dev", "--once", "--configure", "new", "--project", "Shop", "--dev-deployment", "cloud", "--team", "ada"], { token: ada });
  ok("the app is there", r.code === 0, r.text);
  const env = fs.readFileSync(path.join(shop, ".env.local"), "utf8");
  const name = env.match(/^CONVEX_DEPLOYMENT=dev:(\S+)/m)[1];
  const host = env.match(/^CONVEX_URL="?([^"\s]+)/m)[1];
  const say = (n) => fetch(`${host}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "hello:say", args: { n }, format: "json" }) }).then((x) => x.json());
  const MANY = 1400;
  for (let n = 0; n < MANY; n += 20) await Promise.all(Array.from({ length: 20 }, (_, i) => say(n + i)));
  await say("last");
  await new Promise((f) => setTimeout(f, 700));

  // ---- `convex logs` ------------------------------------------------------------------------------------
  const watch = spawn(process.execPath, [cli, "logs", "--history", "5"], { cwd: shop, env: { PATH: process.env.PATH, HOME: path.join(work, "home"), CI: "1", CONVEX_PROVISION_HOST: control, CONVEX_OVERRIDE_ACCESS_TOKEN: ada } });
  let out = "";
  watch.stdout.on("data", (x) => (out += x));
  await until(() => out, (x) => x.includes("number"));
  await new Promise((f) => setTimeout(f, 1500));
  const lines = out.trim().split("\n");
  ok("convex logs --history 5 shows the five newest, and nothing old after them", lines.length === 5 && lines.at(-1).endsWith("number last'") , `${lines.length} lines: ${lines.slice(0, 7).join("\n")}`);
  await say("new");
  await until(() => out, (x) => x.includes("number new"));
  ok("and then what comes", out.includes("number new"), out.slice(-300));
  watch.kill();

  // ---- Finding runs --------------------------------------------------------------------------------------
  const key = (await ask(ada, "POST", "/api/deployment/authorize_within_current_project", { selectedDeploymentName: name, projectSelection: { kind: "deploymentName", deploymentName: name } })).json.adminKey;
  const go = on(name, key);
  const call = async (path, args = {}) => (await go("POST", "/api/function", { path, args, format: "json" })).json;
  const find = async (q) => (await go("GET", `/_opencvx/logs?${new URLSearchParams(q)}`)).json;
  const said = (r) => r.entries.map((e) => e.logLines[0]?.messages[0]);
  await call("hello:fail");
  await call("hello:both");
  await call("hello:fill");
  await call("hello:heavy");
  await Promise.all(Array.from({ length: 24 }, () => call("hello:race")));
  await until(() => find({ fn: "hello:race" }), (r) => r?.entries.length >= 24);
  let f = await find({ fn: "hello:say", limit: 2 });
  ok("the newest runs of a function come first", said(f).join() === "'number both','number new'" && f.cursor > 0, f);
  let all = [], at = {};
  for (let i = 0; i < 9; i++) { const page = await find({ fn: "hello:say", limit: 400, ...at }); all.push(...said(page)); if (page.before === null) break; at = { before: page.before }; }
  ok("pages go back to the first, each run once", all.length === MANY + 3 && new Set(all).size === MANY + 3, [all.length, new Set(all).size]);
  f = await find({ failed: true });
  ok("what failed", f.entries.length > 0 && f.entries.every((e) => e.error) && f.entries.some((e) => e.error.includes("no more stock")), f);
  f = await find({ text: "NUMBER 77'" });
  ok("a text, in whatever case", said(f).join() === "'number 77'", said(f));
  f = await find({ text: "istruncated" });
  ok("but not the names of fields", f.entries.length === 0, f);
  f = await find({ level: "warn" });
  ok("warnings and what is worse", f.entries.some((e) => e.logLines.some((l) => l.level === "WARN")) && f.entries.every((e) => e.error || e.logLines.some((l) => l.level !== "LOG")), f);
  const act = (await find({ kind: "action" })).entries[0];
  f = await find({ request: act.requestId });
  ok("a request with all that it called", f.entries.length === 3 && f.entries.filter((e) => e.parentExecutionId === act.executionId).length === 2, f);
  ok("a module, and nobody else's", (await find({ fn: "hello" })).entries.length > 0 && (await find({ fn: "hell" })).entries.length === 0);
  f = await go("GET", "/_opencvx/logs?before=x");
  ok("nonsense is refused", f.status === 400, f);
  ok("strangers get nothing", (await fetch(`${host}/_opencvx/logs`)).status >= 400 && (await fetch(`${host}/_opencvx/insights`)).status >= 400);

  // ---- `convex insights` ----------------------------------------------------------------------------------
  r = await convex(shop, ["insights", "--details"], { token: ada });
  ok("convex insights knows of conflicts", r.code === 0 && /OCC Retried.*hello:race.*notes/.test(r.text) && /retries:/.test(r.text), r.text);
  ok("and of functions that read too much", /Documents Read Limit Exceeded.*hello:heavy/.test(r.text) && /notes\(\d+ docs/.test(r.text), r.text);
  r = await convex(shop, ["insights", "--json"], { token: ada });
  ok("also as JSON", r.code === 0 && JSON.parse(r.out).insights.length >= 2, r.text);
  const bob = member("bob@example.com");
  const [team] = (await ask(ada, "GET", "/api/teams")).json;
  ok("others do not see it", (await ask(bob, "GET", `/api/dashboard/teams/${team.id}/usage/query?queryId=9ab3b74e-a725-480b-88a6-43e6bd70bd82&deploymentName=${name}`)).status === 404);
});
