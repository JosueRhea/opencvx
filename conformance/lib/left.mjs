// node lib/left.mjs DIR [scenario,..]: what still differs in a run written with --out DIR, one line each.
import fs from "node:fs";
import { diff } from "./normalize.mjs";
const [dir, only] = process.argv.slice(2);
const read = (n) => JSON.parse(fs.readFileSync(`${dir}/${n}.json`, "utf8"));
const [a, b] = [read("reference"), read("candidate")];
const cut = (v) => (JSON.stringify(v) ?? "undefined").slice(0, 170);
for (const [name, lines] of Object.entries(a)) {
  if (only && !only.split(",").includes(name)) continue;
  const got = new Map(b[name] ?? []);
  for (const [label, want] of lines) {
    const d = got.has(label) ? diff(want, got.get(label)) : [{ at: "", oracle: want, got: "(missing)" }];
    if (d.length) console.log(`${name} | ${label} | ${d[0].at}\n   ref ${cut(d[0].oracle)}\n   got ${cut(d[0].got)}`);
  }
}
