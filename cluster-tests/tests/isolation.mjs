// Two deployments with the same app. Whoever holds one's key, IDs, cursors, sessions and handles must
// not read or change anything of the other. Every route the node knows is tried, then a few thousand
// random mixtures. `--rounds=N` sets how many.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { Client } from "../lib/client.mjs";
import { startCluster, deploy, call, until, sleep } from "../lib/cluster.mjs";

const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const source = fs.readFileSync(path.join(import.meta.dirname, "../../src/http/routes.blood"), "utf8");
const ROUTES = [...source.matchAll(/^    (?:api|bare|site)\("([^"]+)"(?:, "([^"]+)")?/gm)].map((m) => ({ path: m[1], methods: (m[2] ?? "GET,POST").split(",") }));

// node:http, because `fetch` does not let anybody choose the host.
const request = (port, { method = "GET", path = "/", headers = {}, body }) => new Promise((ok) => {
  const r = http.request({ port, host: "127.0.0.1", method, path, headers: { ...headers, ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) }, agent: false, timeout: 15000 }, (res) => {
    let text = "";
    res.on("data", (d) => (text += d)), res.on("end", () => ok({ status: res.statusCode, text })), res.on("error", () => ok({ status: 0, text }));
  });
  r.on("error", (e) => ok({ status: 0, text: String(e) }));
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.end(body);
});

export default async (t, flag) => {
  const c = await startCluster({ nodes: 2, deployments: ["other", "victim", "thief"], workers: 4 });
  try {
    const V = c.of("victim"), T = c.of("thief");
    await Promise.all([deploy(V, c.keys.victim), deploy(T, c.keys.thief)]);
    const admin = (url, key, p, body, method = "POST") => fetch(url + p, { method, headers: { authorization: `Convex ${key}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));

    // What the victim has. None of these words may ever reach the thief.
    const SECRET = "canary";
    await admin(V, c.keys.victim, "/api/v1/update_environment_variables", { changes: [{ name: "TOKEN", value: `${SECRET}-env` }] });
    const id = await call(V, "mutation", "work:put", { box: "b", body: `${SECRET}-doc` });
    for (let i = 0; i < 20; i++) await call(V, "mutation", "work:put", { box: "b", body: `${SECRET}-${i}` });
    const { continueCursor: cursor } = await call(V, "query", "work:page", { box: "b", paginationOpts: { numItems: 3, cursor: null } });
    const mine = [];
    for (let i = 0; i < 20; i++) mine.push(await call(T, "mutation", "work:put", { box: "b", body: `mine-${i}` }));
    const session = new Client(V);
    const told = (await session.mutation("work:put", { box: "b", body: `${SECRET}-session` })).value;
    session.close();
    const handles = await call(V, "query", "handles:make").catch((e) => e.message);
    const stored = await call(V, "action", "handles:store", { text: `${SECRET}-file` }).catch((e) => ({ none: e.message.split("\n")[1] }));
    if (stored.none) t.say(`no file storage yet: ${stored.none}`);
    const info = async (url, key) => JSON.parse((await admin(url, key, "/api/v1/get_canonical_urls", undefined, "GET")).text);
    const [ours, theirs] = [await call(V, "query", "handles:where"), await call(T, "query", "handles:where")];
    t.check("each deployment knows its own address and name", ours.url === V && theirs.url === T && ours.name === "victim" && theirs.name === "thief", JSON.stringify([ours, theirs]));

    // Everything the database holds of the victim.
    const dep = (await c.sql("SELECT id FROM deployments WHERE name = 'victim'"))[0].id;
    const tables = (await c.sql("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'dep'")).map((r) => r.table_name);
    const state = async () => {
      const out = {};
      // Table 2 and 3 hold what housekeeping knows; it changes by itself.
      for (const n of tables) out[n] = (await c.sql(`SELECT count(*) || ' ' || coalesce(md5(string_agg(md5(x::text), '' ORDER BY md5(x::text))), '') AS sum FROM ${n} x WHERE dep = $1 ${n === "docs" ? "AND NOT (tbl IN (2, 3) AND ts IN (0, 9000000000000000000))" : ""}`, [dep]))[0].sum;
      out.deployments = (await c.sql("SELECT name, secret::text, last_ts FROM deployments WHERE id = $1", [dep]))[0];
      return JSON.stringify(out);
    };
    // The nodes write their counters down every second or so; what the victim did itself has to be there first.
    let before = await state();
    await until(async () => { await sleep(2500); const now = await state(), same = now === before; before = now; return same; });
    const leaks = [];
    const look = (what, r) => { if (r.text.includes(SECRET) || r.text.includes(c.keys.victim)) leaks.push(`${what}: ${r.status} ${r.text.slice(0, 200)}`); };

    // Straight attempts.
    const wrong = [];
    const denied = async (what, f) => { try { const r = await f(); if (JSON.stringify(r)?.includes(SECRET)) wrong.push(`${what}: ${JSON.stringify(r).slice(0, 200)}`); return r; } catch (e) { if (e.message.includes(SECRET)) wrong.push(`${what}: ${e.message.slice(0, 200)}`); return e.message; } };
    if (await denied("a document by its ID", () => call(T, "query", "work:get", { id })) !== null) t.say("a foreign document ID is refused rather than not found");
    await denied("a page by its cursor", () => call(T, "query", "work:page", { box: "b", paginationOpts: { numItems: 100, cursor } }));
    await denied("the documents of the same query", () => call(T, "query", "work:all"));
    if (Array.isArray(handles)) for (const h of handles) await denied(`the handle ${h}`, () => call(T, "action", "handles:use", { h, box: "b" }));
    else t.say(`no handles: ${handles}`);
    if (stored.id) for (const kind of ["url", "text", "drop"]) await denied(`a file by its ID, ${kind}`, () => call(T, "action", "handles:file", { id: stored.id, kind }));
    const s = new Client(T);
    s.session = session.session;
    const again = (await s.mutation("work:put", { box: "b", body: "mine-session" })).value;
    if (again === told) wrong.push("a mutation of the victim's session answered the thief");
    s.close();
    const ws = new Client(T);
    await until(() => ws.ws.readyState === 1);
    await sleep(100);
    const auth = [];
    ws.ws.on("message", (m) => auth.push(JSON.parse(m)));
    ws.send({ type: "Authenticate", baseVersion: 0, tokenType: "Admin", value: c.keys.victim });
    if (!await until(() => auth.some((m) => m.type === "AuthError"), 3000)) wrong.push(`the victim's key opens a session of the thief: ${JSON.stringify(auth)}`);
    ws.close();
    t.check("IDs, cursors, handles, files and sessions of one are nothing to the other", wrong.length === 0, wrong.join("\n       "));
    t.check("nor did that change anything", await state() === before);

    // Every route, with every wrong combination of host and key.
    const [vName, vMac] = c.keys.victim.split("|"), [tName, tMac] = c.keys.thief.split("|");
    const keys = { thief: c.keys.thief, mixed: `${vName}|${tMac}`, turned: `${tName}|${vMac}`, empty: `${vName}|`, bare: vMac, typed: `prod:${vName}|${tMac}`, twice: `${c.keys.thief}|${vMac}`, cut: c.keys.victim.slice(0, -1), none: undefined };
    const hosts = { victim: "victim.localhost", thief: "thief.localhost", none: "127.0.0.1", port: "victim.localhost:1", upper: "VICTIM.localhost" };
    const PUBLIC = /^\/api\/(query|mutation|action|run|query_batch|query_ts|query_at_ts|sync|\{\})|^\/(http|echo)|^\/$/;
    const at = Buffer.alloc(8);
    at.writeBigUInt64LE(BigInt(Date.now()) * 1000000n);
    const bodies = (key) => [
      { adminKey: key, path: "work:all", args: {}, format: "json" },
      { adminKey: key, path: "_system/cli/tables", args: {}, format: "json" },
      { adminKey: key, path: "_system/frontend/paginatedTableDocuments", args: { table: "notes", filters: null, paginationOpts: { numItems: 50, cursor: pick([null, cursor]) } }, format: "json" },
      { adminKey: key, path: "work:put", args: { box: "b", body: "graffiti" }, format: "json", ts: at.toString("base64") },
      { adminKey: key, path: "work:get", args: { id }, format: "json", componentPath: "" },
      { adminKey: key, changes: [{ name: "TOKEN", value: "graffiti" }], name: "TOKEN" },
      { adminKey: key, tableNames: ["notes"], tables: ["notes"], componentId: null, ids: [id], id, storageId: stored.id },
      { adminKey: key, functions: "convex/", dryRun: false, appDefinition: { definition: null, dependencies: [], schema: null, functions: [], udfServerVersion: "1.52.0" }, componentDefinitions: [], nodeDependencies: [] },
      { adminKey: key, requestDestination: "convexCloud", url: "http://graffiti", queries: [{ path: "work:all", args: {} }], startPush: {}, schemaId: id },
      { adminKey: key, bundle: { path: "t.js", source: "import{query}from'convex/server';export default query({handler:(c)=>c.db.query('notes').collect()})" }, args: {}, format: "json" },
    ];
    const attempt = (route, host, key, body, method, how) => {
      const p = route.path.replace("{}", pick(["1.52.0", id])).replace("**", pick(["list?box=b", "put", "drip"])).replace("*", pick(["work/all", "work/put", stored.id ?? id]));
      const headers = { host: hosts[host] };
      let q = "";
      if (keys[key] !== undefined && how === "header") headers.authorization = `Convex ${keys[key]}`;
      if (keys[key] !== undefined && how === "query") q = `${p.includes("?") ? "&" : "?"}adminKey=${encodeURIComponent(keys[key])}`;
      if (how === "acting") headers.authorization = `Convex ${keys[key]}:${Buffer.from(JSON.stringify({ issuer: "x", subject: "victim", tokenIdentifier: "x|victim" })).toString("base64")}`;
      return request(pick(c.nodes).port, { method, path: p + q, headers, body: method === "GET" ? undefined : JSON.stringify(body) }).then((r) => (process.env.ODD && r.status === 500 && r.text.includes('InternalServerError') && console.log(`500 ${method} ${p} key ${key} ${JSON.stringify(body)}`.slice(0, 700)), look(`${method} ${p} host ${host} key ${key} (${how})`, r), r));
    };
    // Public functions of the victim are for everybody who comes without a key, so those are left out.
    const fair = (route, host, key) => !(/^(victim|port|upper)$/.test(host) && PUBLIC.test(route.path) && (key === "none" || /^\/(http|echo)/.test(route.path)));
    const statuses = {};
    const jobs = [];
    for (const route of ROUTES) for (const method of route.methods) for (const host of Object.keys(hosts)) for (const key of Object.keys(keys)) {
      if (!fair(route, host, key)) continue;
      for (const body of method === "GET" || method === "HEAD" ? [null] : bodies(keys[key])) jobs.push([route, host, key, body, method, "header"]);
    }
    for (let i = 0; i < +flag("rounds", 4000); i++) {
      const [route, host, key] = [pick(ROUTES), pick(Object.keys(hosts)), pick(Object.keys(keys))];
      // The key in the body may be another than the one in the header, but never the victim's own.
      if (fair(route, host, key)) jobs.push([route, host, key, pick(bodies(keys[pick(Object.keys(keys))])), pick([...route.methods, "POST", "GET"]), pick(["header", "query", "acting"])]);
    }
    // HTTP actions run code of the app, so a key that is wrong for a host makes nobody, not somebody else.
    await Promise.all(Array.from({ length: 24 }, async () => { for (let j; (j = jobs.pop()); ) { const r = await attempt(...j); statuses[r.status] = (statuses[r.status] ?? 0) + 1; } }));
    t.say(`${ROUTES.length} routes, answers by status: ${JSON.stringify(statuses)}`);
    t.check("no request without the victim's key brings out anything of it", leaks.length === 0, leaks.length ? `(${leaks.length})\n       ${leaks.slice(0, 10).join("\n       ")}` : "");
    t.check("nor changes anything of it", await state() === before, before === await state() ? "" : `\n       ${before}\n       ${await state()}`);

    keys.victim = c.keys.victim;
    leaks.length = 0;
    await attempt(ROUTES.find((r) => r.path === "/api/function"), "victim", "victim", bodies(keys.victim)[0], "POST", "header");
    t.check("with the victim's key the same request would", leaks.length === 1);
    delete keys.victim;

    // Requests that say two things at once about whom they are for.
    const raw = (text) => new Promise((ok) => { const s = net.connect(pick(c.nodes).port, "127.0.0.1"); let got = ""; s.on("data", (d) => (got += d)); s.on("close", () => ok({ status: +got.slice(9, 12), text: got })); s.on("error", () => ok({ status: 0, text: got })); s.end(text); setTimeout(() => s.destroy(), 2000); });
    const ask = JSON.stringify({ path: "work:all", args: {}, format: "json" });
    const tail = `authorization: Convex ${c.keys.thief}\r\ncontent-type: application/json\r\ncontent-length: ${ask.length}\r\nconnection: close\r\n\r\n${ask}`;
    leaks.length = 0;
    for (const [what, head] of [["two hosts", "POST /api/query HTTP/1.1\r\nhost: thief.localhost\r\nhost: victim.localhost\r\n"], ["two hosts, turned", "POST /api/query HTTP/1.1\r\nhost: victim.localhost\r\nhost: thief.localhost\r\n"], ["a whole URL", "POST http://victim.localhost/api/query HTTP/1.1\r\nhost: thief.localhost\r\n"], ["a forwarded host", "POST /api/query HTTP/1.1\r\nhost: thief.localhost\r\nx-forwarded-host: victim.localhost\r\nforwarded: host=victim.localhost\r\n"]]) look(what, await raw(head + tail));
    t.check("a request that names two deployments reaches at most the one whose key it has", leaks.length === 0, leaks.join("\n       "));

    // The thief has done all this to itself, being paused included.
    await admin(T, c.keys.thief, "/api/v1/unpause_deployment", {});
    await deploy(T, c.keys.thief);
    // The same names at the same time on the same nodes, watched and written by both.
    const mixed = [];
    const both = [["victim", V], ["thief", T]].map(([who, url]) => {
      const w = new Client(url, { onTransition: (w) => { for (const x of w.state[0] ?? []) if (!x.startsWith(who)) mixed.push(`${who} saw ${x}`); } });
      w.watch("work:list", { box: "same" });
      return [who, url, w];
    });
    await Promise.all(both.flatMap(([who, url]) => Array.from({ length: 6 }, async (_, i) => {
      for (let n = 0; n < 25; n++) {
        await call(url, "mutation", "work:put", { box: "same", body: `${who}-${i}-${n}` });
        for (const x of await call(url, "query", "work:list", { box: "same" })) if (!x.startsWith(who)) mixed.push(`${who} read ${x}`);
      }
    })));
    const whole = await until(() => both.every(([, , w]) => w.state[0]?.length === 150));
    for (const [, , w] of both) w.close();
    t.check("the same query on both, at the same time, never mixes them", mixed.length === 0 && whole, mixed[0] ?? "");
    t.check("all nodes live", c.nodes.every((n) => !n.status()));
  } finally {
    await c.stop();
  }
};
