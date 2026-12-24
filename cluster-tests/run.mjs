// node cluster-tests/run.mjs [names]
// Runs the tests of many nodes, each on clusters of its own. Without names all of them, one after
// another; name some to run them at the same time as others. Builds nothing: bin/opencvx must be there.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ours } from "./lib/pg.mjs";

const here = import.meta.dirname;
try { fs.symlinkSync("../conformance/node_modules", path.join(here, "node_modules")); } catch (e) { if (e.code !== "EEXIST") throw e; }
const all = fs.readdirSync(path.join(here, "tests")).filter((f) => f.endsWith(".mjs")).map((f) => f.slice(0, -4)).sort();
const asked = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const flags = process.argv.slice(2).filter((a) => a.startsWith("-"));
for (const n of asked) if (!all.includes(n)) { console.error(`no test ${n}; there are: ${all.join(", ")}`); process.exit(2); }
if (!process.env.OPENCVX_PG) {
  const pg = ours();
  pg.start();
  process.env.OPENCVX_PG = pg.url;
}
const bad = [];
for (const name of asked.length ? asked : all) {
  const t0 = Date.now();
  // A process each, so that one test's leftovers cannot hurt the next.
  const code = await new Promise((r) => spawn(process.execPath, [path.join(here, "lib/one.mjs"), name, ...flags], { stdio: "inherit" }).on("close", (c, s) => r(c ?? s)));
  console.log(`${code === 0 ? "PASS" : "FAIL"} ${name} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  if (code !== 0) bad.push(name);
}
if (bad.length) console.log(`failed: ${bad.join(", ")}`);
process.exit(bad.length ? 1 : 0);
