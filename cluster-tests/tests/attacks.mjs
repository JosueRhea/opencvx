// What one customer, or nobody in particular, must not be able to do to the others.
import http from "node:http";
import net from "node:net";
import { startCluster, deploy, call, sleep } from "../lib/cluster.mjs";

const within = (ms, p) => Promise.race([p.then((x) => x ?? true, (e) => `${e}`), sleep(ms).then(() => "too late")]);

export default async (t) => {
  const c = await startCluster({ nodes: 1, workers: 4, deployments: ["good", "bad"], env: { OPENCVX_ALLOW_PRIVATE_FETCH: "1" } });
  const sinks = [];
  try {
    const [n] = c.nodes, good = c.of("good", n.port), bad = c.of("bad", n.port);
    await Promise.all([deploy(good, c.keys.good), deploy(bad, c.keys.bad)]);
    const fine = async (what) => {
      const q = await within(5000, call(good, "query", "work:one")), a = await within(15000, call(good, "action", "attacks:primes", { times: 0 }));
      t.check(`others go on: ${what}`, q === 1 && a === 0, `${q} ${a}`);
    };

    // More memory than an action may have, where V8 does not see it.
    const sink = net.createServer((s) => { s.on("error", () => {}); s.once("data", () => s.pause()); sinks.push(s); });
    await new Promise((r) => sink.listen(0, "127.0.0.1", r));
    const before = n.usage().mb;
    let most = before;
    const watch = setInterval(() => { most = Math.max(most, n.usage().mb); }, 100);
    await within(20000, call(bad, "action", "attacks:flood", { url: `http://127.0.0.1:${sink.address().port}`, streams: 8, mb: 60 }));
    clearInterval(watch); sink.close(); sinks.forEach((s) => s.destroy());
    t.check("bodies that nobody reads are counted", most - before < 350, `${before} MB, then ${most} MB`);

    // A push that claims a component is mounted inside itself.
    const post = (url, body) => fetch(`${bad}${url}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${c.keys.bad}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const key = { adminKey: c.keys.bad, dryRun: false };
    const code = `export default Object.assign(() => {}, { isRouter: true, getRoutes: () => [], lookup: () => null, runRequest: async () => "" });`;
    const start = await post("/api/deploy2/start_push", { ...key, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], schema: null, unchangedModuleHashes: [], udfServerVersion: "1.48.0", changedModules: [{ path: "http.js", source: code, sourceMap: null, environment: "isolate" }] } });
    t.check("the push begins", start.status === 200, JSON.stringify(start).slice(0, 200));
    start.body.analysis[""].definition ??= {};
    start.body.analysis[""].definition.httpMounts = { "/": "_reference/childComponent/" };
    const end = await post("/api/deploy2/finish_push", { ...key, startPush: start.body });
    t.say(`finish_push ${end.status}`);
    const site = (path) => new Promise((ok) => http.get({ host: "127.0.0.1", port: n.sitePort, path, headers: { host: `bad.localhost:${n.sitePort}` } }, (r) => { r.resume(); ok(r.statusCode); }).on("error", (e) => ok(`${e.code}`)));
    const got = await Promise.all(Array.from({ length: 16 }, () => within(3000, site("/x"))));
    t.check("a mount in a circle is no route", got.every((x) => x === 404), [...new Set(got)].join());
    await fine("a circle of mounts");

    // Bodies that trickle to where anybody may send them.
    const trickles = Array.from({ length: 80 }, (_, i) => {
      const s = net.connect(n.port, "127.0.0.1");
      s.on("error", () => {});
      s.write(`POST /echo HTTP/1.1\r\nhost: ${i % 2 ? "bad" : "nobody"}.localhost\r\ntransfer-encoding: chunked\r\n\r\n1\r\na\r\n`);
      const more = setInterval(() => s.write("400\r\n" + "a".repeat(1024) + "\r\n"), 300);
      return () => { clearInterval(more); s.destroy(); };
    });
    await sleep(1000);
    const up = await within(5000, (async () => { const { value } = await fetch(`${good}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "attacks:uploadUrl", args: {} }) }).then((r) => r.json()); const r = await fetch(value.replace(/^http:\/\/[^/]+/, good), { method: "POST", body: "hello" }); return r.status; })());
    t.check("others can upload while echoes trickle", up === 200, up);
    trickles.forEach((f) => f());
    await fine("trickling echoes");
    t.check("the node is alive", n.status() === null || n.status() === undefined, n.status());
  } finally { sinks.forEach((s) => s.destroy()); await c.stop(); }
};
