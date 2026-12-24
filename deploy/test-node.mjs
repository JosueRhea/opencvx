// node deploy/test-node.mjs [IMAGE]: whether actions in Node.js work in the image, started as compose.yaml says, and
// are kept away from what they must not reach. The cluster is a project called opencvx-node-test on ports 8181 and
// 8544, and is removed at the end. Without IMAGE it builds one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
// As cluster-tests/run.mjs does, because its packages are those of the conformance suite.
try { fs.symlinkSync("../conformance/node_modules", path.join(here, "../cluster-tests/node_modules")); } catch (e) { if (e.code !== "EEXIST") throw e; }
const { call, deploy } = await import("../cluster-tests/lib/cluster.mjs");
const url = "http://one.localhost:8181";
const env = { ...process.env, COMPOSE_PROJECT_NAME: "opencvx-node-test", OPENCVX_IMAGE: process.argv[2] ?? "opencvx-node-test", HTTP_PORT: "8181", HTTPS_PORT: "8544", POSTGRES_PASSWORD: "of-the-server", OPENCVX_NODE_DISK: "400m", OPENCVX_URL: "http://{}.localhost", OPENCVX_SITE_URL: "http://{}.site.localhost", API_HOSTS: "http://localhost, http://*.localhost", SITE_HOSTS: "http://*.site.localhost" };
const compose = (...a) => execFileSync("docker", ["compose", ...a], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
let wrong = 0;
const check = (what, ok, more = "") => { console.log(`${ok ? "ok  " : "BAD "} ${what} ${ok ? "" : JSON.stringify(more)}`); if (!ok) wrong++; };

const app = fs.mkdtempSync(path.join(os.tmpdir(), "node-app-"));
fs.mkdirSync(path.join(app, "convex"));
fs.writeFileSync(path.join(app, "package.json"), '{"name":"node-app","dependencies":{"convex":"*","xtend":"4.0.2"}}');
fs.writeFileSync(path.join(app, "convex.json"), '{"node":{"externalPackages":["xtend"]}}');
fs.writeFileSync(path.join(app, "convex", "plain.ts"), 'import { queryGeneric as query } from "convex/server";\nexport const two = query({ args: {}, handler: async () => 2 });\n');
fs.writeFileSync(path.join(app, "convex", "acts.ts"), `"use node";
import { actionGeneric as action, anyApi } from "convex/server";
import { v } from "convex/values";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import extend from "xtend";
export const works = action({ args: {}, handler: async (ctx) => {
  const id = await ctx.storage.store(new Blob(["file"], { type: "text/plain" }));
  return [await ctx.runQuery(anyApi.plain.two, {}), extend({ a: 1 }, { b: 2 }), await (await ctx.storage.get(id))!.text()];
} });
export const reach = action({ args: { to: v.string() }, handler: async (_, { to }) => spawnSync("/bin/bash", ["-c", \`exec 3<>/dev/tcp/\${to} && echo reached\`], { encoding: "utf8", timeout: 5000 }).stdout });
export const read = action({ args: { file: v.string() }, handler: async (_, { file }) => { try { return fs.readFileSync(file, "latin1"); } catch (e: any) { return e.code; } } });
export const fill = action({ args: {}, handler: async () => { for (let n = 0; ; n++) { try { fs.writeFileSync(os.tmpdir() + "/" + n, Buffer.alloc(1 << 24, 1)); } catch {} await new Promise((r) => setTimeout(r, 50)); } } });
export const stray = action({ args: {}, handler: async () => spawnSync("/bin/bash", ["-c", "setsid bash -c '(sleep 98765 &) ; exit 0' > /dev/null 2>&1 &"]).status });
export const taint = action({ args: {}, handler: async () => { const file = createRequire(import.meta.url).resolve("xtend"); try { fs.appendFileSync(file, "//"); return "wrote " + file; } catch (e: any) { return e.code; } } });
export const self = action({ args: {}, handler: async () => [process.getuid!(), fs.readFileSync("/proc/self/status", "latin1").match(/^(CapEff|CapBnd|NoNewPrivs):.*$/gm), { ...process.env }] });
`);
try {
  if (!process.argv[2]) compose("build", "opencvx-1");
  compose("up", "-d", "--wait");
  await deploy(url, compose("exec", "-T", "opencvx-1", "opencvx", "deployment", "create", "one"), app);
  const works = await call(url, "action", "acts:works");
  check("an action calls back, uses a package and stores a file", JSON.stringify(works) === '[2,{"a":1,"b":2},"file"]', works);
  for (const to of ["postgres/5432", "opencvx-1/3210", "opencvx-2/3210", "caddy/80", "169.254.169.254/80"]) {
    const got = await call(url, "action", "acts:reach", { to });
    check(`${to} is out of reach`, got === "", got);
  }
  const out = await call(url, "action", "acts:reach", { to: "example.com/80" });
  check("the internet is within reach", out === "reached\n", out);
  for (const file of ["/proc/1/environ", "/proc/1/mem", "/proc/1/maps", "/etc/shadow"]) {
    const got = await call(url, "action", "acts:read", { file });
    check(`${file} cannot be read`, got === "EACCES" || got === "EPERM", got.slice(0, 40));
  }
  const [uid, status, given] = await call(url, "action", "acts:self");
  check("it is a user of its own without rights", uid >= 100_000_000 && status.length === 3 && /CapEff:\s+0+$/m.test(status.join("\n")) && /NoNewPrivs:\s+1/.test(status.join("\n")), [uid, status]);
  check("its environment has no secret", !JSON.stringify(given).includes("of-the-server"), Object.keys(given));
  const taint = await call(url, "action", "acts:taint").catch((e) => e.message);
  check("an action cannot change the packages of later ones", taint === "EACCES", taint);
  for (let i = 0; i < 4; i++) await call(url, "action", "acts:stray");
  await new Promise((r) => setTimeout(r, 3500));
  const left = ["opencvx-1", "opencvx-2"].map((n) => compose("exec", "-T", n, "bash", "-c", "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -o 's[l]eep 98765' | wc -l").trim());
  check("no process outlives its action", left.join() === "0,0", left);
  const full = await call(url, "action", "acts:fill").catch((e) => e.message);
  check("who fills the disk is ended", /filled the disk/.test(full), full);
  check("and the next one runs", JSON.stringify(await call(url, "action", "acts:works")) === '[2,{"a":1,"b":2},"file"]');
  const said = compose("logs", "opencvx-1", "opencvx-2");
  check("the servers complain about nothing", !/only a guard|turned off|no directory/.test(said), said.slice(-500));
} finally {
  compose("down", "-v", "--remove-orphans");
  if (!process.argv[2]) try { execFileSync("docker", ["image", "rm", "opencvx-node-test"], { stdio: "ignore" }); } catch {}
  fs.rmSync(app, { recursive: true, force: true });
}
process.exit(wrong ? 1 : 0);
