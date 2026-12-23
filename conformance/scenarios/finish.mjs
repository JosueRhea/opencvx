// What the first wave left open.
const call = (t) => async (kind, path, args = {}, key = t.target.adminKey, more = {}) => {
  const r = await t.fetch(`/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Convex ${key}` } : {}) }, body: JSON.stringify({ path, args, format: "json", ...more }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};

export const scenarios = {
  // Handles and references that lead nowhere.
  async finishCalls(t) {
    const go = call(t);
    const id = "0".repeat(32);
    // An ID that means something, but no handle.
    const other = (await go("mutation", "finish:askM", { op: "1.0/insert", args: { table: "finishNotes", value: {} } })).body.value._id;
    const targets = {
      "no prefix": { functionHandle: "nope" }, "short": { functionHandle: "function://nope" }, "empty": { functionHandle: "function://" },
      "bad digit": { functionHandle: `function://${"u".repeat(32)}` }, "zeros": { functionHandle: `function://${id}` }, "other": { functionHandle: `function://${other}` }, "with a name": { functionHandle: "function://nope#finish:near" },
      "reference": { reference: "_reference/x" }, "reference text": { reference: "x" }, "no reference": { reference: "" },
      "child": { reference: "_reference/childComponent/none/lib/f" }, "short child": { reference: "_reference/childComponent/none" }, "function": { reference: "_reference/function/finish/nope" },
      "function name": { reference: "_reference/function/finish:near" }, "missing name": { name: "finish:nope" }, "bad name": { name: "a b:c" }, "current": { reference: "_reference/currentSystemUdfInComponent/x" }, "current of": { reference: "_reference/currentSystemUdfInComponent/" + "0".repeat(32) }, "slash": { reference: "_reference/" }, "no function": { reference: "_reference/function" }, "nothing": {}, "wrong type": { name: 5 }, "null name": { name: null },
    };
    for (const [label, target] of Object.entries(targets)) {
      await t.try(`query ${label}`, () => go("query", "finish:askQ", { op: "1.0/runUdf", args: { udfType: "query", args: {}, ...target } }));
      await t.try(`action ${label}`, () => go("action", "finish:askA", { op: "1.0/actions/query", args: { version: "1.0", args: {}, ...target } }));
      await t.try(`handle ${label}`, () => go("mutation", "finish:askM", { op: "1.0/createFunctionHandle", args: { version: "1.0", ...target } }).then((r) => (typeof r.body.value === "string" ? { ...r, body: r.body.value.replace(/[0-9a-z]{31,37}/, "ID") } : r)));
      await t.try(`action handle ${label}`, () => go("action", "finish:askA", { op: "1.0/createFunctionHandle", args: { version: "1.0", ...target } }).then((r) => (typeof r.body.value === "string" ? { ...r, body: r.body.value.replace(/[0-9a-z]{31,37}/, "ID") } : r)));
    }
  },
  async finishSystem(t) {
    const go = call(t);
    for (const key of [t.target.adminKey, null])
      for (const kind of ["query", "mutation", "action"])
        for (const path of ["_system/x:y", "_system/cli/tables:nope", "_system/cli/tables", "_system/frontend/modules:list"])
          await t.try(`${kind} ${path} ${key ? "admin" : "nobody"}`, () => go(kind, path, path === "_system/cli/tables" ? { paginationOpts: { cursor: null, numItems: 0 } } : { componentId: "nope" }, key).then((r) => (r.body.value ? r.status : r)));
    for (const path of ["finish:nope", "_system/cli/tables"]) await t.try(`unknown component ${path}`, () => go("function", path, {}, undefined, { componentPath: "nope" }));
  },
  async finishTemporal(t) {
    const go = call(t);
    for (const f of ["uses", "mistakes", "texts"]) for (const [k, v] of Object.entries((await go("query", `finishTemporal:${f}`)).body.value)) t.rec(`${f} ${k}`, v);
  },
  // What counts as a query of the database: the reference reads modules, components and variables.
  async finishBooks(t) {
    const go = call(t);
    await t.try("one after another", () => go("query", "finish:counts"));
  },
};
