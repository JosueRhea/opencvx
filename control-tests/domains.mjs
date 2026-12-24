// node control-tests/domains.mjs: domains of people's own, with a name server of ours that says whom they belong to.
import dgram from "node:dgram";
import http from "node:http";
import { app, ask, control, convex, direct, member, ok, port, run, sitePort, until } from "./rig.mjs";

const records = {}; // NAME: { cname } or { txt }
const text = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);
const name = (s) => Buffer.concat([...s.split(".").map(text), Buffer.from([0])]);
const dns = dgram.createSocket("udp4", (q, from) => {
  let at = 12;
  const labels = [];
  while (q[at]) { labels.push(q.toString("latin1", at + 1, at + 1 + q[at])); at += 1 + q[at]; }
  const kind = q.readUInt16BE(at + 1), found = records[labels.join(".").toLowerCase()];
  const data = kind === 5 && found?.cname ? name(found.cname) : kind === 16 && found?.txt ? text(found.txt) : null;
  const head = Buffer.from(q.subarray(0, 12));
  head.writeUInt16BE(0x8180, 2); head.writeUInt16BE(data ? 1 : 0, 6); head.writeUInt32BE(0, 8);
  const answer = data ? Buffer.concat([Buffer.from([0xc0, 12, 0, kind, 0, 1, 0, 0, 0, 1, 0, data.length]), data]) : Buffer.alloc(0);
  dns.send(Buffer.concat([head, q.subarray(12, at + 5), answer]), from.port, from.address);
});
await new Promise((done) => dns.bind(0, "127.0.0.1", done));
process.env.OPENCVX_NAMESERVER = `127.0.0.1:${dns.address().port}`;

// `fetch` does not send another Host.
const come = (host, path, { method = "GET", body, to = port } = {}) => new Promise((done, no) => {
  const r = http.request({ host: "127.0.0.1", port: to, path, method, headers: { host, ...(body ? { "content-type": "application/json" } : {}) } }, (a) => { let all = ""; a.on("data", (d) => (all += d)); a.on("end", () => done({ status: a.statusCode, text: all })); });
  r.on("error", no); r.end(body);
});
const query = (host) => come(host, "/api/query", { method: "POST", body: JSON.stringify({ path: "hello:who", args: {}, format: "json" }) });

await run(async () => {
  const ada = member("ada@example.com"), eve = member("eve@example.com");
  const deployed = async (token, dirName, project) => {
    const dir = app(dirName);
    const team = (await ask(token, "GET", "/api/teams")).json[0];
    const made = await ask(token, "POST", `/v1/teams/${team.id}/create_project`, { projectName: project, deploymentType: "prod" });
    const key = (await ask(token, "POST", `/v1/deployments/${made.json.deploymentName}/create_deploy_key`, { name: "k" })).json.deployKey;
    const r = await convex(dir, ["deploy"], { env: { CONVEX_DEPLOY_KEY: key } });
    if (r.code !== 0) throw new Error(r.text);
    return made.json.deploymentName;
  };
  const [one, two] = await Promise.all([deployed(ada, "one", "one"), deployed(eve, "two", "two")]);
  const at = (d) => `/v1/deployments/${d}`;
  const add = (who, d, domain, requestDestination = "convexCloud") => ask(who, "POST", `${at(d)}/create_custom_domain`, { domain, requestDestination });
  const list = async (who, d) => (await ask(who, "GET", `${at(d)}/custom_domains`)).json.domains;

  for (const bad of ["nodots", "a b.com", "10.0.0.1", "-a.com", "a..com", "x".repeat(64) + ".com", `x.localhost`]) ok(`"${bad.slice(0, 20)}" is refused`, (await add(ada, one, bad)).status === 400);
  ok("a stranger's deployment is not found", (await add(eve, one, "api.ada.dev")).status === 404);
  const first = await add(ada, one, "API.ada.dev.");
  ok("a domain is added", first.status === 200 && first.text === "", first);
  let all = await list(ada, one);
  ok("and waits for DNS", all.length === 1 && all[0].domain === "api.ada.dev" && all[0].verificationTime === null && all[0].requestDestination === "convexCloud" && all[0].deploymentName === one && all[0].creationTime > 1.7e12, all);
  ok("before that no certificate is made for it", (await come("127.0.0.1", "/_opencvx/knows?domain=api.ada.dev")).status === 404);
  ok("and nobody answers at it", (await query("api.ada.dev")).status === 404);

  records["api.ada.dev"] = { cname: `${one}.localhost` };
  ok("somebody else cannot take it", (await add(eve, two, "api.ada.dev")).status === 200 && (await list(eve, two))[0].verificationTime === null);
  ok("validate", (await ask(ada, "POST", `${at(one)}/validate_custom_domains`)).status === 200 && (await list(ada, one))[0].verificationTime > 1.7e12, await list(ada, one));
  ok("a certificate may be made", (await come("127.0.0.1", "/_opencvx/knows?domain=api.ada.dev")).status === 200);
  const seen = await until(() => query("api.ada.dev"), (x) => x.status === 200);
  ok("the deployment answers at its domain", seen.text.includes("from one"), seen);
  ok("with a port and capitals too", (await query("API.ada.dev:443")).text.includes("from one"));

  records["_opencvx.ada.dev"] = { txt: one };
  await add(ada, one, "ada.dev", "convexSite");
  ok("a TXT record is as good", (await list(ada, one)).find((d) => d.domain === "ada.dev").verificationTime > 1.7e12);
  // The app has no HTTP actions, and says so in the way of its site, though it came to the port of the API.
  const site = await until(() => come("ada.dev", "/api/query"), (x) => /HTTP actions/.test(x.text)), usual = await come(`${one}.localhost`, "/api/query", { to: sitePort });
  ok("a domain for HTTP actions leads to them", site.status === usual.status && site.text === usual.text, [site, usual]);

  records["api.ada.dev"] = { cname: `${two}.localhost` };
  await ask(eve, "POST", `${at(two)}/validate_custom_domains`);
  ok("who points a domain elsewhere moves it", (await until(() => query("api.ada.dev"), (x) => x.text.includes("from two"))).text.includes("from two") && (await list(ada, one)).find((d) => d.domain === "api.ada.dev").verificationTime === null);
  const gone = await ask(eve, "POST", `${at(two)}/delete_custom_domain`, { domain: "api.ada.dev", requestDestination: "convexCloud" });
  ok("a domain is deleted", gone.status === 200 && (await list(eve, two)).length === 0, gone);
  ok("once", (await ask(eve, "POST", `${at(two)}/delete_custom_domain`, { domain: "api.ada.dev", requestDestination: "convexCloud" })).status === 404);
  ok("and nobody answers any more", (await until(() => query("api.ada.dev"), (x) => x.status === 404)).status === 404);
  await ask(ada, "POST", `${at(one)}/delete`);
  ok("those of a deleted deployment go with it", (await until(() => come("127.0.0.1", "/_opencvx/knows?domain=ada.dev"), (x) => x.status === 404)).status === 404);
  ok("the node is well", (await fetch(`${direct}/_opencvx/health`)).status === 200);
  void control;
}).finally(() => dns.close());
