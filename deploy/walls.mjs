// Whether actions in Node.js work, and are kept away from what they must not reach. For test-node.mjs and test-install.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
// As cluster-tests/run.mjs does, because its packages are those of the conformance suite.
try { fs.symlinkSync("../conformance/node_modules", path.join(here, "../cluster-tests/node_modules")); } catch (e) { if (e.code !== "EEXIST") throw e; }
const { call, deploy, until } = await import("../cluster-tests/lib/cluster.mjs");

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
export const long = action({ args: {}, handler: async () => { const p = spawnSync("sleep", ["5"]); return [p.status, p.signal]; } });
export const taint = action({ args: {}, handler: async () => { const file = createRequire(import.meta.url).resolve("xtend"); try { fs.appendFileSync(file, "//"); return "wrote " + file; } catch (e: any) { return e.code; } } });
export const self = action({ args: {}, handler: async () => [process.getuid!(), fs.readFileSync("/proc/self/status", "latin1").match(/^(CapEff|CapBnd|NoNewPrivs):.*$/gm), { ...process.env }] });
`);

// `closed`: addresses, `hidden`: files, `secrets`: texts, `strays`: how many processes `sleep 98765` there are, `meanwhile`: what
// else to check during the minute that this takes. It must leave the nodes and their actions alone, which would end the processes.
// The app with which all of this is tried.
export const prepare = (url, key) => deploy(url, key, app);
export const walls = async ({ url, key, check, closed, hidden = [], secrets, strays, meanwhile = async () => {} }) => {
  await prepare(url, key);
  const works = await call(url, "action", "acts:works");
  check("an action calls back, uses a package and stores a file", JSON.stringify(works) === '[2,{"a":1,"b":2},"file"]', works);
  for (const to of closed) {
    const got = await call(url, "action", "acts:reach", { to });
    check(`${to} is out of reach`, got === "", got);
  }
  const out = await call(url, "action", "acts:reach", { to: "example.com/80" });
  check("the internet is within reach", out === "reached\n", out);
  for (const file of ["/proc/1/environ", "/proc/1/mem", "/proc/1/maps", "/etc/shadow", ...hidden]) {
    const got = await call(url, "action", "acts:read", { file });
    check(`${file} cannot be read`, ["EACCES", "EPERM", "ENOENT"].includes(got), got.slice(0, 40));
  }
  const [uid, status, given] = await call(url, "action", "acts:self");
  check("it is a user of its own without rights", uid >= 100_000_000 && status.length === 3 && /CapEff:\s+0+$/m.test(status.join("\n")) && /NoNewPrivs:\s+1/.test(status.join("\n")), [uid, status]);
  check("its environment has no secret", !secrets.some((s) => JSON.stringify(given).includes(s)), Object.keys(given));
  const long = await Promise.all(Array.from({ length: 6 }, () => call(url, "action", "acts:long").catch((e) => e.message)));
  check("a node leaves the processes of the other one alone", long.every((r) => JSON.stringify(r) === "[0,null]"), long);
  const taint = await call(url, "action", "acts:taint").catch((e) => e.message);
  check("an action cannot change the packages of later ones", taint === "EACCES", taint);
  for (let i = 0; i < 4; i++) await call(url, "action", "acts:stray");
  // What was seen beside its parent is only stopped, and ends with the idle worker after a minute.
  const [ended] = await Promise.all([until(() => strays() === 0, 75000, 1000), meanwhile()]);
  check("no process outlives its action for long", ended, strays());
  const full = await call(url, "action", "acts:fill").catch((e) => e.message);
  check("who fills the disk is ended", /filled the disk/.test(full), full);
  check("and the next one runs", JSON.stringify(await call(url, "action", "acts:works")) === '[2,{"a":1,"b":2},"file"]');
  fs.rmSync(app, { recursive: true, force: true });
};
