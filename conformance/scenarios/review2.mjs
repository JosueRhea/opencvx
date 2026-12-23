// Defects that the second review found at the edges.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

// IDs are random, so neither their values nor their order may count. Where a page could be split is
// advice that depends on how much the page read.
const plain = (x) => {
  if (Array.isArray(x)) return x.map(plain).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (x === null || typeof x !== "object") return typeof x === "string" ? x.replace(/\b[0-9a-z]{31,37}\b/g, "ID") : x;
  return Object.fromEntries(Object.entries(x).filter(([k]) => !/^(_creationTime|continueCursor|splitCursor|version|serverVersion)$/.test(k)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, plain(v)]));
};

export const scenarios = {
  // The CLI names a component by its path and leaves the ID out.
  async reviewSystemInside(t) {
    const post = async (name, args, componentPath) => {
      const r = await t.fetch("/api/function", { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${t.target.adminKey}` }, body: JSON.stringify({ path: `_system/${name}`, args, format: "json", componentPath }) });
      const { logLines, ...body } = await r.json();
      return { status: r.status, body: plain(body) };
    };
    // As the CLI asks: over the WebSocket. `/api/function` looks for the function in the component itself.
    const ask = (name, args, componentPath) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`${t.target.url.replace("http", "ws")}/api/1.52.0/sync`);
      ws.on("error", reject);
      ws.on("open", () => {
        for (const m of [
          { type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: "InitialConnect", clientTs: 0 },
          { type: "Authenticate", baseVersion: 0, tokenType: "Admin", value: t.target.adminKey },
          { type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: `_system/${name}`, args: [args], componentPath }] },
        ]) ws.send(JSON.stringify(m));
      });
      ws.on("message", (text) => {
        const found = JSON.parse(text).modifications?.find((x) => x.queryId === 0);
        if (!found) return;
        ws.terminate();
        resolve(plain({ type: found.type, value: found.value, error: found.errorMessage }));
      });
      setTimeout(() => (ws.terminate(), reject(new Error("no answer"))), 10_000).unref();
    });
    const look = async (when, componentPath) => {
      for (const [name, args = {}] of [
        ["cli/modules:apiSpec"], ["cli/modules:apiSpec", { componentId: null }], ["cli/modules:paginatedApiSpec", { paginationOpts: { numItems: 100, cursor: null } }],
        ["frontend/modules:list"], ["frontend/modules:argsValidator", { function: "lib:q" }], ["frontend/modules:argsValidator", { function: "lib.js:q" }], ["frontend/modules:argsValidator", { function: "lib" }], ["frontend/modules:argsValidator", { function: "" }], ["frontend/getSchemas:default"], ["frontend/getSchemas:schemaValidationProgress"],
        ["frontend/indexes:default", { tableName: "inside", tableNamespace: null }], ["frontend/indexes:backfilling"], ["cli/queryEnvironmentVariables:default"], ["cli/queryEnvironmentVariables:get", { name: "X" }], ["frontend/listEnvironmentVariables:default"], ["frontend/components:list"],
        ["frontend/getVersion:default"], ["cli/convexUrl:cloudUrl"], ["cli/tables:default", { paginationOpts: { numItems: 100, cursor: null } }],
      ]) await t.try(`${when}: ${name} ${JSON.stringify(args)}`, async () => { const r = await ask(name, args, componentPath); return name.startsWith("frontend/components") ? r.type : r; });
      for (const name of ["frontend/getVersion", "frontend/getVersion:default", "cli/modules:apiSpec"]) await t.try(`${when}: ${name} by HTTP`, () => post(name, {}, componentPath));
    };
    const dir = t.tmp("convex/reviewpart"), file = t.tmp("convex/convex.config.ts");
    const deploy = (label) => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
    fs.mkdirSync(dir, { recursive: true });
    t.write(path.join(dir, "convex.config.ts"), 'import { defineComponent } from "convex/server"; export default defineComponent("reviewpart");');
    t.write(path.join(dir, "schema.ts"), 'import { defineSchema, defineTable } from "convex/server"; import { v } from "convex/values"; export default defineSchema({ inside: defineTable({ a: v.number() }).index("by_a", ["a"]) });');
    t.write(path.join(dir, "lib.ts"), 'import { queryGeneric as query } from "convex/server"; import { v } from "convex/values"; export const q = query({ args: { a: v.number() }, handler: () => 1 });');
    try {
      t.write(file, 'import { defineApp } from "convex/server"; import part from "./reviewpart/convex.config"; const app = defineApp(); app.use(part, { name: "reviewpart" }); export default app;');
      await deploy("mount");
      await look("mounted", "reviewpart");
      t.write(file, 'import { defineApp } from "convex/server"; export default defineApp();');
      await deploy("unmount");
      await look("unmounted", "reviewpart");
      await look("unknown", "reviewnever");
    } finally {
      fs.rmSync(file);
      fs.rmSync(dir, { recursive: true });
      await deploy("restore the app");
    }
  },

  // A change that is taken back is a push of its own, though its code is that of an earlier one.
  async reviewPushTakenBack(t) {
    const file = t.tmp("convex/schema.ts"), text = fs.readFileSync(file, "utf8");
    const deploy = (label) => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
    const look = (when) => t.try(when, async () => {
      const r = await t.fetch("/api/query", { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${t.target.adminKey}` }, body: JSON.stringify({ path: "_system/frontend/modules:list", args: {}, format: "json" }) });
      const of = Object.fromEntries((await r.json()).value.map(([path, m]) => [path, m.sourcePackageId]));
      return { "schema.js came with fns.js": of["schema.js"] === of["fns.js"], "auth.js came with fns.js": of["auth.js"] === of["fns.js"] };
    });
    await deploy("as it is");
    t.write(file, `${text}\nexport const reviewed = 1;\n`);
    await deploy("change");
    await look("changed");
    t.write(file, text);
    await deploy("take it back");
    await look("taken back");
    await deploy("nothing new");
    await look("the same");
  },
};
