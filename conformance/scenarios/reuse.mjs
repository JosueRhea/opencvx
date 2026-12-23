// `export const experimental_reuseContext = true` lets a backend keep a module loaded between calls. It need not,
// so what is compared is what holds whenever it does or does not.
import WebSocket from "ws";
import { ConvexClient } from "convex/browser";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMES = 40;
let salt = 0;
const times = async (n, f) => { const out = []; for (let i = 0; i < n; i++) out.push(await f(++salt)); return out; };
const same = (xs) => new Set(xs.map((x) => JSON.stringify(x))).size === 1;
const facts = (xs) => ({
  everFirst: xs.some((x) => x.calls === 1), everAgain: xs.some((x) => x.calls > 1), together: xs.every((x) => x.calls === x.global),
  spoiled: xs.some((x) => x.spoiled), sameImport: same(xs.map((x) => [x.at, x.luck])), clockMoves: xs.every((x, i) => x.now > x.at && (!i || x.now >= xs[i - 1].now)), diceDiffer: new Set(xs.map((x) => x.dice)).size === xs.length,
});

export const scenarios = {
  async reuseCalls(t) {
    for (const [f, kind] of [["count", "query"], ["countM", "mutation"], ["countA", "action"]]) {
      // Whether one of the calls is the first of its isolate depends on what ran before.
      const { everFirst, ...rest } = facts(await times(TIMES, (salt) => t.http[kind](`reuse:${f}`, { salt })));
      t.rec(`reuse ${f}`, rest);
      t.rec(`not ${f}`, facts(await times(10, (salt) => t.http[kind](`reuseNot:${f}`, { salt }))));
    }
    t.rec("work", same((await times(10, (salt) => t.http.mutation("reuse:work", { salt }))).map(({ body, ...x }) => [/^reuse \d+$/.test(body), x])));
    await t.try("work once", async () => ({ ...(await t.http.mutation("reuse:work", { salt: 1 })) }));
    // Only a call that loads the module writes the line that loading it writes.
    const lines = await times(TIMES, async (salt) => (await (await t.fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "reuse:count", args: { salt }, format: "json" }) })).json()).logLines ?? []);
    t.rec("some calls load nothing", lines.some((l) => l.length === 0));
    t.rec("the lines there are", [...new Set(lines.flat())].every((l) => /'loaded'/.test(l)));
  },
  async reuseFailures(t) {
    for (const how of ["throw", "never", "reject"]) {
      for (let i = 0; i < 5; i++) {
        await times(4, (salt) => t.http.query("reuse:count", { salt }));
        await t.try(`${how} ${i}`, () => t.http.query("reuse:spoil", { salt: ++salt, how }));
      }
      t.rec(`after ${how}`, facts(await times(TIMES, (salt) => t.http.query("reuse:count", { salt }))).spoiled);
    }
    await t.try("bad arguments", () => t.http.query("reuse:count", { salt: "x" }));
    await t.try("no such function", () => t.http.query("reuse:nothing", {}));
    await t.try("the option is no function", () => t.http.query("reuse:experimental_reuseContext", {}));
  },
  // What a module has read while it was loaded counts for every call that does not load it again.
  async reuseVariables(t) {
    const set = (value) => t.fetch("/api/update_environment_variables", { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${t.target.adminKey}` }, body: JSON.stringify({ changes: [{ name: "REUSE_WORD", value }] }) });
    const client = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    try {
      let seen;
      for (const [i, value] of ["one", "two", null, "three", null].entries()) {
        await set(value ?? undefined);
        t.rec(`${i} words`, [...new Set((await times(TIMES, (salt) => t.http.query("reuse:count", { salt }))).map((x) => x.word))]);
        // The subscription began in an isolate that had the module already.
        if (i === 0) client.onUpdate("reuse:word1", {}, (v) => (seen = v));
        for (let n = 0; n < 200 && seen !== value; n++) await sleep(20);
        t.rec(`${i} seen`, seen);
      }
    } finally { await client.close(); }
  },
  async reuseAnalysis(t) {
    const fn = "Object.assign((x) => x, { isQuery: true, isPublic: true, exportArgs: () => '{\"type\":\"any\"}', exportReturns: () => '{\"type\":\"any\"}', invokeQuery: async () => '1', _handler: () => 1 })";
    for (const value of ["true", "false", "1", "'true'", "new Boolean(true)", "null", "undefined"]) {
      const changedModules = [{ path: "x.js", environment: "isolate", source: `export const q = ${fn}; export const experimental_reuseContext = ${value};` }];
      const r = await t.fetch("/api/deploy2/start_push", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ adminKey: t.target.adminKey, dryRun: true, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], changedModules, unchangedModuleHashes: [], udfServerVersion: "1.52.0", schema: null } }) });
      const body = await r.json();
      t.rec(value, { status: r.status, x: body.analysis?.[""]?.functions?.["x.js"] ?? body });
    }
  },
};
