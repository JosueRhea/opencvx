// The whole conformance suite with three nodes behind the balancer: whatever equals the reference on
// one node must on three. `--only=a,b` picks scenarios. What one node gets wrong is not looked at here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../../conformance/lib/targets.mjs";
import { diff } from "../../conformance/lib/normalize.mjs";

// What each node does for itself: it remembers the keys of an issuer, so each asks for them once, and the results
// of queries, so there are fewer hits. `want` and `got` are whole answers, `a` and `b` find those of other lines.
const HITS = "added: cacheHits ops:quiet Query", MISSES = "added: cacheMisses ops:quiet Query";
const fewer = (want, got) => got(HITS) <= want(HITS) && got(HITS) + got(MISSES) === want(HITS) + want(MISSES);
const PER_NODE = {
  "authKeys: keys are asked for once": (want, got) => want.ok === 1 && got.ok > 1 && got.ok <= 3,
  [`opsMetrics: ${HITS}`]: (want, got, { a, b }) => fewer(a, b),
  [`opsMetrics: ${MISSES}`]: (want, got, { a, b }) => fewer(a, b),
  // Without a hit there is no share of hits, and no line in the ranking.
  "opsMetrics: hits in percent": (want, got, { b }) => b(HITS) === 0 && got.ok?.buckets === want.ok.buckets,
  "opsMetrics: cache_hit_percentage_top_k: names": (want, got) => Array.isArray(got.ok) && got.ok.every((n) => want.ok.includes(n)),
  "opsMetrics: cache_hit_percentage_top_k: one": (want, got) => got.ok?.[0] === 1 && got.ok[2] === want.ok[2],
};

// Logs of runs on different nodes may come in another order, and a query's result is kept by the node that ran it.
// So these scenarios are compared as sets without numbers. Nothing may be missing, come twice or say anything
// else, but a query that the reference found in memory may have run again.
const UNORDERED = {
  opsLogs: /^(text|lines) \d+(?=:)/, opsNode: /^(end|lines) \d+(?=:)/, opsActions: /^(end|lines|text) \d+(?=:)/,
  opsHooks: /^((?:console|function_execution) .*) \d+$/, opsEdges: /^(entry) \d+$/, opsServices: /^(sentry|record) \d+$|^(errors)$/,
};
const sorted = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : typeof x === "string" ? x.replace(/<(execution|request) \d+>/g, "<$1>") : x));
const isHit = (v) => (v?.udfType === "Query" && v.cachedResult === true) || (v?.function?.type === "query" && v.function.cached === true);
const isMiss = (v) => (v?.udfType === "Query" && v.cachedResult === false) || (v?.function?.type === "query" && v.function.cached === false);
// What a run that found its result in memory does not say.
const COSTS = /^(cachedResult|cached|userExecutionTime|user_execution_time_ms|databaseReadBytes|databaseReadDocuments|databaseIoReadBytes|database_read_bytes|database_read_documents|database_io_read_bytes|memoryUsedMb|memory_used_mb)$/;
const withoutCosts = (v) => sorted(JSON.parse(JSON.stringify(v, (k, x) => (COSTS.test(k) ? null : x))));
export const asSets = (name, want, got) => {
  const groups = (lines) => {
    const out = new Map();
    for (const [label, v] of lines) {
      const m = label.match(UNORDERED[name]), key = m ? label.replace(UNORDERED[name], (_, a, b) => a ?? b) : label;
      // The errors of a service come as one list.
      const list = m && Array.isArray(v) ? v : [v];
      out.set(key, { any: !!m, all: [...(out.get(key)?.all ?? []), ...list] });
    }
    return out;
  };
  const [a, b] = [groups(want), groups(got)], out = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key)?.all ?? [], y = b.get(key)?.all ?? [];
    if (!(a.get(key) ?? b.get(key)).any) { out.push(...diff(x[0], y[0]).slice(0, 1).map((d) => [key, x.length && y.length ? d : { at: "", oracle: x.length > 0, got: y.length > 0 }])); continue; }
    const pair = (same) => { for (let i = x.length; i--; ) { const j = y.findIndex((g) => same(x[i], g)); if (j >= 0) { x.splice(i, 1); y.splice(j, 1); } } };
    pair((r, g) => sorted(r) === sorted(g));
    pair((r, g) => isHit(r) && isMiss(g) && withoutCosts(r) === withoutCosts(g));
    if (x.length || y.length) out.push([key, { at: "", oracle: x, got: y }]);
  }
  return out;
};

export default async (t, flag) => {
  const base = path.join(import.meta.dirname, `../.out/conformance-${process.pid}`);
  const run = (nodes, only) => new Promise((r) => {
    const p = spawn(process.execPath, ["run.mjs", "--jobs", `${flag("jobs", 2)}`, "--out", `${base}-${nodes}`, ...(only ? ["--only", only] : [])], { cwd: ROOT, env: { ...process.env, OPENCVX_NODES: `${nodes}` }, stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    p.stdout.on("data", (d) => (said += d));
    p.on("close", () => r(said.match(/\d+\/\d+ checks identical to the reference/)?.[0] ?? said.slice(-2000)));
  });
  const read = (nodes, who) => JSON.parse(fs.readFileSync(`${base}-${nodes}/${who}.json`));
  const wrong = (nodes) => {
    const [a, b] = [read(nodes, "reference"), read(nodes, "candidate")];
    const out = new Map();
    for (const [name, lines] of Object.entries(a)) {
      if (nodes > 1 && UNORDERED[name]) {
        for (const [l, d] of asSets(name, lines, b[name] ?? [])) out.set(`${name}: ${l}`, d);
        continue;
      }
      const got = new Map(b[name] ?? []), want = new Map(lines);
      for (const l of new Set([...want.keys(), ...got.keys()])) {
        const d = got.has(l) && want.has(l) ? diff(want.get(l), got.get(l)) : [{ at: "", oracle: want.has(l), got: got.has(l) }];
        if (d.length && !(nodes > 1 && got.has(l) && want.has(l) && PER_NODE[`${name}: ${l}`]?.(want.get(l), got.get(l), { a: (k) => want.get(k), b: (k) => got.get(k) }))) out.set(`${name}: ${l}`, d[0]);
      }
    }
    return out;
  };
  // The comparison itself: what is lost, comes twice or says something else must show.
  const line = (i, o = {}) => [`text ${i}: Completion ops:read`, { udfType: "Query", identifier: "ops:read", cachedResult: false, executionId: `<execution ${i}>`, caller: "HttpApi", ...o }];
  const some = [line(0), line(1, { cachedResult: true }), line(2, { error: "x" })], seen = (got) => asSets("opsLogs", some, got).length > 0;
  t.check("only order and what is remembered may differ", !seen([line(0, { error: "x" }), line(1), line(2)]) && [some.slice(1), [...some, line(3)], [line(0), line(1), line(2)], [line(0, { cachedResult: true }), line(1, { cachedResult: true }), line(2, { error: "x" })], [line(0), line(1, { caller: "Cron" }), line(2, { error: "x" })]].every(seen));
  t.say(`three nodes: ${await run(3, flag("only"))}`);
  t.say(`one node:    ${await run(1, flag("only"))}`);
  const one = wrong(1), three = wrong(3);
  let more = [...three].filter(([k]) => !one.has(k));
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
