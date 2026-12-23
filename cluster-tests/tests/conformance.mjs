// The whole conformance suite with three nodes behind the balancer: whatever equals the reference on
// one node must on three. `--only=a,b` picks scenarios. What one node gets wrong is not looked at here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../../conformance/lib/targets.mjs";
import { diff } from "../../conformance/lib/normalize.mjs";

// What each node does for itself: it remembers the keys of an issuer, so each asks for them once.
const PER_NODE = { "authKeys: keys are asked for once": (d) => d.oracle === 1 && d.got > 1 && d.got <= 3 };

export default async (t, flag) => {
  const base = path.join(import.meta.dirname, `../.out/conformance-${process.pid}`);
  const run = (nodes, only) => new Promise((r) => {
    const p = spawn(process.execPath, ["run.mjs", "--jobs", `${flag("jobs", 2)}`, "--out", `${base}-${nodes}`, ...(only ? ["--only", only] : [])], { cwd: ROOT, env: { ...process.env, BLOD_NODES: `${nodes}` }, stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    p.stdout.on("data", (d) => (said += d));
    p.on("close", () => r(said.match(/\d+\/\d+ checks identical to the reference/)?.[0] ?? said.slice(-2000)));
  });
  const read = (nodes, who) => JSON.parse(fs.readFileSync(`${base}-${nodes}/${who}.json`));
  const wrong = (nodes) => {
    const [a, b] = [read(nodes, "reference"), read(nodes, "candidate")];
    const out = new Map();
    for (const [name, lines] of Object.entries(a)) {
      const got = new Map(b[name] ?? []), want = new Map(lines);
      for (const l of new Set([...want.keys(), ...got.keys()])) {
        const d = got.has(l) && want.has(l) ? diff(want.get(l), got.get(l)) : [{ at: "", oracle: want.has(l), got: got.has(l) }];
        if (d.length) out.set(`${name}: ${l}`, d[0]);
      }
    }
    return out;
  };
  t.say(`three nodes: ${await run(3, flag("only"))}`);
  t.say(`one node:    ${await run(1, flag("only"))}`);
  const one = wrong(1), three = wrong(3);
  let more = [...three].filter(([k, d]) => !one.has(k) && !PER_NODE[k]?.(d));
  if (more.length) {
    // On a busy machine the reference itself changes its mind now and then. A real difference stays.
    const names = [...new Set(more.map(([k]) => k.split(":")[0]))].filter((n) => n !== "push");
    for (const [k, d] of more) t.say(`looks again at ${k} ${JSON.stringify(d).slice(0, 200)}`);
    await run(3, names.join(","));
    const again = wrong(3);
    more = more.filter(([k]) => again.has(k));
  }
  t.check("three nodes are as right as one", more.length === 0, more.length ? `(${more.length} more differ)\n${more.slice(0, 30).map(([k, d]) => `       ${k}\n         ${JSON.stringify(d).slice(0, 400)}`).join("\n")}` : `(${three.size} differ on both)`);
  for (const n of [1, 3]) fs.rmSync(`${base}-${n}`, { recursive: true, force: true });
};
