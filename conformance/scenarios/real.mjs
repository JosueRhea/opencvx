// What a large app of the owner needed and no other scenario had.
const post = (t) => async (url, body) => {
  const r = await t.fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${t.target.adminKey}` }, body: JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};

export const scenarios = {
  // An auth config that reads variables, as the one of Better Auth does.
  async realAuthVariables(t) {
    const go = post(t), adminKey = t.target.adminKey;
    const evaluate = async (issuer, before = "") => {
      const source = `${before}; export default { providers: [{ type: "customJwt", applicationID: "convex", algorithm: "RS256", issuer: ${issuer}, jwks: "https://x.example.com/j" }] };`;
      const r = await go("/api/deploy2/start_push", { adminKey, dryRun: true, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], schema: null, unchangedModuleHashes: [], udfServerVersion: "1.48.0", changedModules: [{ path: "auth.config.js", source, sourceMap: null, environment: "isolate" }] } });
      return r.status === 200 ? r.body.appAuth : r;
    };
    await go("/api/update_environment_variables", { changes: [{ name: "REAL_HOST", value: "https://real.example.com" }] });
    await t.try("a builtin", () => evaluate("process.env.CONVEX_SITE_URL"));
    await t.try("a variable", () => evaluate("process.env.REAL_HOST"));
    await t.try("a missing one", () => evaluate("process.env.REAL_NONE"));
    await t.try("the name of a method", () => evaluate("process.env.toString"));
    await t.try("a missing one, caught", () => evaluate("'https://' + z", "let z; try { z = process.env.REAL_NONE } catch (e) { z = e.message }"));
    await t.try("assigned", () => evaluate("process.env.REAL_NONE", "process.env.REAL_NONE = 'https://a.example.com'"));
    await t.try("asked with in", () => evaluate("'https://' + ('REAL_HOST' in process.env) + '.example.com'"));
    await go("/api/update_environment_variables", { changes: [{ name: "REAL_HOST" }] });
  },

  async realTestQueryPaused(t) {
    const go = post(t);
    const ask = () => go("/api/run_test_function", { adminKey: t.target.adminKey, args: {}, format: "convex_encoded_json", bundle: { path: "testQuery.js", source: "import { query } from 'convex:/_system/repl/wrappers.js'; export default query({ handler: async () => 1 });" } });
    await t.try("running", ask);
    await go("/api/v1/pause_deployment");
    await t.try("paused", ask);
    await go("/api/v1/unpause_deployment");
    await t.try("running again", ask);
  },

  // Functions that come close to a limit say so in their logs.
  async realWarnings(t) {
    const go = post(t);
    const call = (kind, name, args = {}) => t.try(`${kind} ${name} ${JSON.stringify(args).slice(0, 60)}`, async () => {
      const r = await go(`/api/${kind}`, { path: `realLimits:${name}`, args, format: "json" });
      if (typeof r.body.value === "string") r.body.value = r.body.value.length;
      r.body.logLines = r.body.logLines?.map((l) => l.replace(/"[0-9a-z]{32}"/, '"ID"')).filter((l) => !/took a long time/.test(l));
      return r;
    });
    const clear = async () => { for (let i = 0; i < 9; i++) if ((await go("/api/mutation", { path: "realLimits:clear", args: {}, format: "json" })).body.value) return; };
    await clear();
    await call("mutation", "big", { size: 800_000, n: 1, fail: false });
    await call("mutation", "big", { size: 850_000, n: 1, fail: false });
    await call("mutation", "big", { size: 850_000, n: 1, fail: true });
    for (const n of [9, 10, 11, 12, 13]) await call("mutation", "nested", { n });
    await call("mutation", "patched");
    await call("mutation", "around");
    await clear();
    await call("mutation", "big", { size: 1_000_000, n: 14, fail: false });
    await call("query", "all");
    await clear();
    for (const n of [3000, 3300]) await call("query", "looks", { n });
    await call("query", "large", { n: 13_000_000 });
    await call("query", "large", { n: 14_000_000 });
    await call("query", "given", { x: "x".repeat(14_000_000) });
    for (const [size, n] of [[14_000_000, 1], [1, 14_000_000], [14_000_000, 14_000_000]]) await call("action", "acts", { n, x: "x".repeat(size) });
  },
};
