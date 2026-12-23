// The wire: what the backend answers byte for byte. Most checks use raw sockets, because fetch
// refuses to send, or hides, exactly the things that matter here.
import net from "node:net";
import WebSocket from "ws";

const enc = encodeURIComponent;
const big = (n) => ({ $integer: Buffer.from(new BigInt64Array([BigInt(n)]).buffer).toString("base64") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The first complete response in `b` that starts at `at`, or undefined while it is incomplete.
function response(b, at, head) {
  const end = b.indexOf("\r\n\r\n", at, "latin1");
  if (end < 0) return;
  const [line, ...rest] = b.toString("latin1", at, end).split("\r\n");
  const headers = {};
  for (const h of rest) {
    const name = h.slice(0, h.indexOf(":")), value = h.slice(h.indexOf(":") + 1).trim();
    if (name === "date") continue;
    if (headers[name] !== value) headers[name] = name in headers ? `${headers[name]}; ${value}` : value;
  }
  let pos = end + 4, body = Buffer.alloc(0);
  const none = head || /^HTTP\/1\.. (1\d\d|204|304)/.test(line);
  if (none) {
  } else if (headers["transfer-encoding"] === "chunked") {
    for (;;) {
      const nl = b.indexOf("\r\n", pos, "latin1");
      if (nl < 0) return;
      const n = parseInt(b.toString("latin1", pos, nl), 16);
      if (b.length < nl + 2 + n + 2) return;
      body = Buffer.concat([body, b.subarray(nl + 2, nl + 2 + n)]);
      pos = nl + 2 + n + 2;
      if (n === 0) break;
    }
  } else if ("content-length" in headers) {
    const n = +headers["content-length"];
    if (b.length < pos + n) return;
    body = b.subarray(pos, pos + n);
    pos += n;
  } else return { line, headers, rest: b.toString("latin1", pos), next: b.length, open: true };
  let text = body.toString("latin1");
  // Request IDs differ, and with them nothing else: they have one length.
  try { text = JSON.parse(body.toString()); } catch {}
  return { line, headers, body: text, next: pos };
}

// Sends `parts` (strings and buffers; numbers are pauses) and reads `n` responses, then waits a
// moment to see whether the server closes the connection.
function talk(port, parts, { n = 1, head = false, wait = 4000, linger = 500 } = {}) {
  return new Promise((done) => {
    const s = net.connect(port, "127.0.0.1");
    let b = Buffer.alloc(0), end = "open", timer;
    const finish = () => {
      clearTimeout(timer);
      s.destroy();
      const all = [];
      for (let at = 0; at < b.length; ) {
        const r = response(b, at, head);
        if (!r) { all.push({ partial: b.toString("latin1", at).slice(0, 300) }); break; }
        at = r.next;
        delete r.next;
        all.push(r);
      }
      done({ end, all });
    };
    const count = () => { let c = 0; for (let at = 0; at < b.length; c++) { const r = response(b, at, head); if (!r || r.open) break; at = r.next; } return c; };
    const arm = (ms) => (clearTimeout(timer), (timer = setTimeout(finish, ms)));
    s.on("data", (d) => ((b = Buffer.concat([b, d])), count() >= n && arm(linger)));
    s.on("end", () => ((end = "closed"), finish()));
    s.on("close", () => (end === "open" && (end = "closed"), finish()));
    s.on("error", () => ((end = "closed"), finish()));
    s.on("connect", async () => {
      s.setNoDelay(true);
      arm(wait);
      for (const p of parts) if (typeof p === "number") await sleep(p); else s.write(p);
    });
  });
}

const port = (url) => +new URL(url).port;
const get = (path, h = "", m = "GET") => `${m} ${path} HTTP/1.1\r\nHost: x.test\r\n${h}\r\n`;
const json = (path, body, h = "") => {
  const b = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return Buffer.concat([Buffer.from(`POST ${path} HTTP/1.1\r\nHost: x.test\r\nContent-Type: application/json\r\n${h}Content-Length: ${b.length}\r\n\r\n`), b]);
};
// All of a table of requests at once, recorded in its order.
async function table(t, p, rows) {
  const got = await Promise.all(rows.map(([, req, o]) => talk(p, Array.isArray(req) ? req : [req], o)));
  rows.forEach(([label], i) => t.rec(label, got[i]));
}
const echo = (v, o = {}) => ({ path: "fns:echo", args: { v }, ...o });

export const scenarios = {
  async httpRoutes(t) {
    const p = port(t.target.directUrl), O = "Origin: https://a.b\r\n";
    const seen = async (path, init) => { const r = await t.fetch(path, init); return { status: r.status, type: r.headers.get("content-type"), body: await r.text() }; };
    await t.try("instance_version", () => seen("/instance_version"));
    await t.try("echo", () => seen("/echo", { method: "POST", body: "héllo\u0000" }));
    await t.try("/http without slash", () => seen("/http", { method: "PUT", body: "x" }));
    await t.try("any /http", () => seen("/http/nothing", { method: "PUT", body: "x" }));
    await table(t, p, [
      ...["/", "/version", "/instance_name", "/instance_version", "/api/nope", "/api", "/api/", "/api/query/", "//version", "/Version", "/%76ersion", "/http", "/http/", "/version?x=1", "/api/run/x", "/api/x/sync/y"].map((x) => [`GET ${x}`, get(x, O)]),
      ...["/", "/version", "/api/query", "/echo", "/nope"].flatMap((x) => [[`HEAD ${x}`, get(x, "", "HEAD"), { head: true }], [`PUT ${x}`, get(x, O, "PUT")]]),
      ...["/", "/version", "/api/query", "/api/mutation", "/api/run/a/b", "/api/shapes2", "/echo", "/nope", "/api/sync"].map((x) => [`OPTIONS ${x}`, get(x, O + "Access-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: content-type, x-y\r\n", "OPTIONS")]),
      ["OPTIONS plain", get("/api/query", "", "OPTIONS")],
      ["GET /api/mutation", get("/api/mutation")],
      ["GET /api/action", get("/api/action")],
      ["query with origin", json("/api/query", echo(1), O)],
      ["error with origin", json("/api/query", {}, O)],
      ["echo sized", json("/echo", "abc")],
      ["echo chunked", ["POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n", 30, "2\r\nde\r\n0\r\n\r\n"]],
      ["echo empty", get("/echo", "", "POST")],
    ]);
  },
  async httpDocuments(t) {
    for (const name of ["public", "dashboard"])
      await t.try(`${name} openapi`, async () => { const r = await t.fetch(`/api/${name}_openapi.json`); return { status: r.status, type: r.headers.get("content-type"), body: await r.json() }; });
  },
  async httpShapes(t) {
    const admin = { authorization: `Convex ${t.target.adminKey}` };
    const shapes = async (q, headers) => { const r = await t.fetch("/api/shapes2" + q, { headers }); return { status: r.status, body: await r.json() }; };
    // What a shape says depends on when the reference last summarised the table, so only the tables count.
    await t.try("tables", async () => { const r = await shapes("", admin); return { status: r.status, tables: Object.keys(r.body).sort(), typed: Object.values(r.body).every((x) => typeof x.type === "string") }; });
    await t.try("no admin", () => shapes("", {}));
    await t.try("bad admin", () => shapes("", { authorization: "Convex zz" }));
    await t.try("no component", () => shapes("?component=zz", admin));
  },
  async httpFormats(t) {
    const p = port(t.target.directUrl);
    const values = [1, 0.1, 1e21, 1e-7, 5e-324, 123456789012345680, { $float: "AAAAAAAA+H8=" }, { $float: "AAAAAAAA8H8=" }, { $float: "AAAAAAAAAIA=" }, big(-7), { $bytes: "AAH/" }, "é\u0001\"", [null, true, { b: big(2), a: 2 }]];
    await table(t, p, [
      ...[undefined, null, "json", "convex_json", "convex_encoded_json", "convex_clean_json", "export_json", "nope", ""].map((format) => [`format ${format}`, json("/api/query", echo(values, { format }))]),
      ...["convex_encoded_json", "export_json"].map((format) => [`error data ${format}`, json("/api/query", { path: "fns:throwQ", args: { kind: "convex" }, format })]),
      ...["npm-1.0.0", "npm-1.4.0", "npm-1.4.1", "npm-cli-1.0.0", "actions-1.0.0", "python-0.4.0", "python-0.5.0", "rust-0.2.0", "npm-9999.0.0", "mine-0.0.1"].map((c) => [`client ${c}`, json("/api/query", echo([1, big(2)]), `Convex-Client: ${c}\r\n`)]),
      ["run client npm-1.0.0", json("/api/run/fns/echo", { args: { v: big(2) } }, "Convex-Client: npm-1.0.0\r\n")],
      ["args array", json("/api/query", { path: "fns:echo", args: [{ v: 1 }] })],
      ["args two", json("/api/query", { path: "fns:echo", args: [{ v: 1 }, 2] })],
      ["args number", json("/api/query", { path: "fns:echo", args: 5 })],
      ["args null", json("/api/query", { path: "fns:echo", args: null })],
      ["args duplicate key", json("/api/query", '{"path":"fns:echo","args":{"v":1,"v":2}}')],
      ["body as array", json("/api/query", ["fns:echo", { v: 1 }, "json"])],
      ["unknown field", json("/api/query", echo(1, { other: [{}] }))],
      ["no log lines", json("/api/query", { path: "fns:returnsUndefined", args: {} })],
      ["path with js", json("/api/query", { path: "fns.js:echo", args: { v: 1 } })],
    ]);
  },
  async httpBodies(t) {
    const p = port(t.target.directUrl), q = (b) => [`body ${b}`, json("/api/query", b)];
    await table(t, p, [
      ...['', '{', '{"pa', '{"path":"a"', '{"path":"a', '{"path":"a",}', '{,}', '{"path" 1}', '{"path":"a" "args":1}', '{"path":"a\nb"}', '{"path":"a\\qb"}', '{"path":"\\ud800"}', '{"path":"a","args":{"x":"a\\q"}}', '{"path":"a","args":[1,]}',
        '{"path":"a","args":[1 2]}', '{"path":"a","args":{"a" 1}}', '{"path":"a","args":{1:1}}', '{"path":"a","args":-}', '{"path":"a","args":1.}', '{"path":"a","args":1e}', '{"path":"a","args":01}', '{"path":"a","args":}', '{"path":"a","args":{"a":1', '{"path":"a","args":[1',
        '{"path":"a","args":tr', '{"path":"a","args":trux}', '{"path":"a","args":{},"zz":}', '{"path":"a","args":1}x', '{"path":[]}', '{"path":{}}', '{"path":1.5}', '{"path":true}', '{"path":null}', '{"path":-3}', '{"path":12345678901234567890}', '{"path":1e400}', '{"path":"a","path":"b"}',
        '{}', '{"path":"a"}', ' {"path":"a"} ', '\n{\n"path":3}', '[1,2]', '["fns:echo"]', '[]', '"abc"', 'true', 'null', '1.5', '7', '-', 'x'].map(q),
      ["too deep", json("/api/query", `{"path":"a","args":${"[".repeat(200)}${"]".repeat(200)}}`)],
      ["wrong type", [`POST /api/query HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\n{}`]],
      ["no type", [`POST /api/query HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}`]],
      ["type with charset", [`POST /api/query HTTP/1.1\r\nHost: x\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 2\r\n\r\n{}`]],
      ["type with suffix", [`POST /api/query HTTP/1.1\r\nHost: x\r\nContent-Type: application/x+json\r\nContent-Length: 2\r\n\r\n{}`]],
      ["not utf-8", json("/api/query", Buffer.from('{"path":"a\xff"}', "latin1").toString("latin1"))],
      ...["path=fns:echo", "args={}", `path=fns:echo&args=${enc('{"v":2}')}&format=json`, "path=fns:echo&path=b", ""].map((x) => [`GET query ${x}`, get(`/api/query?${x}`)]),
    ]);
  },
  async httpPaths(t) {
    const p = port(t.target.directUrl), long = "a".repeat(65);
    await table(t, p, [
      ...["", ":", ":x", "a:", "fns", "a:1b", "a:b c", "a:___", `a:${long}`, `${long}:x`, "a b:x", "/a:b", "../a:b", "./a:b", "a/./b:c", "a/../b:c", "a//b:c", "a/:b", "a.ts:b", "a.js:b", "_:x", "é:x", "a:é", "fns:echo:x", "a\\b:c"].map((path) => [`path ${path}`, json("/api/query", { path, args: {} })]),
      ...["fns/echo", "fns/", "a/b/c", "fns.js/echo", "fns%2Fecho", "fns/ec%68o", "%ff/x", "fns//echo", "fns:echo/x", "fns/secret", "more/leaf", "fns"].map((x) => [`run ${x}`, json(`/api/run/${x}`, { args: x === "more/leaf" ? { x: 1 } : { v: 1 } })]),
      ["run without args", json("/api/run/fns/echo", {})],
      ["run GET", get("/api/run/fns/echo")],
    ]);
  },
  async httpAuth(t) {
    const p = port(t.target.directUrl), key = t.target.adminKey, A = `Authorization: Convex ${key}\r\n`;
    const as = (v) => [`authorization ${v.replaceAll(key, "KEY").replaceAll(key.split("|")[1], "SECRET").replaceAll(key.split("|")[0], "NAME")}`, json("/api/query", { path: "fns:secret", args: {} }, `Authorization: ${v}\r\n`)];
    const fn = (label, body, h = A) => [`function ${label}`, json("/api/function", body, h)];
    await table(t, p, [
      ...["", "Bearer", "Bearer ", "Bearer x", "Bearer a.b.c", "Convex", "Convex ", "Convex zz", "Basic abc", "Unknown", `convex ${key}`, `CONVEX ${key}`, `Convex prod:${key}`, `Convex ${key.split("|")[0]}|00`, `Convex other|${key.split("|")[1]}`, `Convex ${key}:%%`, `Convex ${key}:${Buffer.from("{}").toString("base64")}`, `Bearer \xe9\xe9`].map((v) => as(Buffer.from(v, "latin1").toString("latin1"))),
      ["admin key in the query", json(`/api/query?adminKey=${enc(key)}`, { path: "fns:secret", args: {} })],
      ["bad admin key in the query", json(`/api/query?adminKey=zz`, { path: "fns:secret", args: {} })],
      fn("without key", echo(1), ""),
      fn("ok", echo(1)),
      fn("internal", { path: "fns:secret", args: {} }),
      fn("missing", { path: "fns:nope", args: {} }),
      fn("mutation", { path: "db:bump", args: { name: "httpfn" } }),
      fn("bad path", { path: "a b", args: {} }),
      fn("bad path without key", { path: "a b", args: {} }, ""),
      fn("no path", {}),
      ...["", null, "zz", "a b"].map((componentPath) => fn(`component ${componentPath}`, echo(1, { componentPath }))),
      ["bad version", json("/api/query", echo(1), "Convex-Client: zz\r\n")],
      ...["npm-0.19.1", "npm-0.20.0", "npm-x.y", "npm-", "python-0.0.2", "python-0.2.0", "rust-0.0.1", "mine-1"].flatMap((c) => [[`client ${c}`, json("/api/query", echo(1), `Convex-Client: ${c}\r\nOrigin: https://a.b\r\n`)]]),
      ...["/", "/version", "/nope", "/http/hello", "/instance_name"].map((x) => [`unsupported client ${x}`, get(x, "Convex-Client: npm-0.1.0\r\n")]),
    ]);
  },
  async httpBatch(t) {
    const p = port(t.target.directUrl), b = (label, queries) => [label, json("/api/query_batch", { queries })];
    await t.try("batch", async () => { const r = await t.fetch("/api/query_batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ queries: [echo(1, { format: "json" }), { path: "fns:throwQ", args: { kind: "convex" } }, echo(big(1), { format: "convex_encoded_json" }), { path: "fns:nope", args: {} }] }) }); return { status: r.status, body: await r.json() }; });
    await table(t, p, [
      b("empty", []), b("number", 5), b("no path", [{}]), b("second bad path", [echo(1), { path: "a b", args: {} }]), b("second bad format", [echo(1), echo(1, { format: "x" })]), b("second bad type", [echo(1), { path: 5 }]), b("mutation", [{ path: "db:bump", args: { name: "x" } }]), b("logs", [{ path: "fns:logs", args: {} }]),
      ["no queries", json("/api/query_batch", {})],
      ["ts without body", get("/api/query_ts", "Content-Length: 0\r\n", "PATCH")],
      ...[undefined, 1, "zz", "AAE=", "AAAAAAAAAAA="].map((ts) => [`at_ts ${ts}`, json("/api/query_at_ts", echo(1, { ts }))]),
    ]);
  },
  // Ad hoc queries, as `convex run --inline-query` and the dashboard send them.
  async httpTestFunction(t) {
    const w = 'import { query } from "convex:/_system/repl/wrappers.js"; ';
    const run = async (source, args = {}, o = {}) => {
      const r = await t.fetch("/api/run_test_function", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ adminKey: t.target.adminKey, bundle: { path: "testQuery.js", source }, args, format: "convex_clean_json", ...o }).padStart(1000) }); // Admin keys differ in length, and errors give positions.
      return { status: r.status, body: await r.json() };
    };
    await t.try("reads", () => run(w + 'export default query({handler: async (ctx, a) => { console.log("hi", a); return (await ctx.db.query("nothere").take(1)).length + a.a; }})', { a: 1 }));
    await t.try("bigint", () => run(w + "export default query({handler: async () => 1n})"));
    await t.try("bigint encoded", () => run(w + "export default query({handler: async () => 1n})", {}, { format: "convex_encoded_json" }));
    await t.try("throws", () => run(w + 'export default query({handler: async () => { throw new Error("boo") }})'));
    await t.try("syntax", () => run("export default ("));
    await t.try("no default", () => run("export const a = 1"));
    await t.try("not a function", () => run("export default {isQuery: true}"));
    await t.try("no import", () => run('import { nope } from "convex:/_system/repl/wrappers.js"; export default nope'));
    await t.try("component", () => run(w + "export default query({handler: async () => 1})", {}, { componentId: "zz" }));
    await t.try("bad path", () => run("1", {}, { bundle: { path: "a b", source: "1" } }));
    await t.try("not admin", () => run("1", {}, { adminKey: "zz" }));
    await t.try("no format", () => run("1", {}, { format: undefined }));
  },
  // HTTP/1.1 itself.
  async httpWire(t) {
    const p = port(t.target.directUrl), H = "Host: x\r\n", J = "Content-Type: application/json\r\n", E = "POST /echo HTTP/1.1\r\n" + H, C = "Transfer-Encoding: chunked\r\n";
    const body = '{"path":"fns:echo","args":{"v":1}}', n = body.length, Q = "POST /api/query HTTP/1.1\r\n" + H + J;
    await table(t, p, [
      ["pipelined", get("/version") + get("/instance_name") + get("/nope") + get("/version"), { n: 4 }],
      ["pipelined bodies", Buffer.concat([json("/api/query", echo(1)), json("/api/query", echo(2)), Buffer.from(get("/version"))]), { n: 3 }],
      ["byte by byte", [..."GET /version HTTP/1.1\r\nHost: x\r\n\r\n"].flatMap((c) => [c, 1])],
      ["body in pieces", [`${Q}Content-Length: ${n}\r\n\r\n`, 30, body.slice(0, 9), 30, body.slice(9)]],
      ["chunks in pieces", [`${Q}${C}\r\n`, 10, n.toString(16), 10, "\r", 10, "\n" + body.slice(0, 5), 10, body.slice(5) + "\r", 10, "\n0", 10, "\r\n\r", 10, "\n"]],
      ["chunk extensions and trailers", `${E}${C}\r\n3;a=b\r\nabc\r\n0\r\nX-T: 1\r\n\r\n`],
      ["upper case chunk size", `${E}${C}\r\nA\r\n0123456789\r\n0\r\n\r\n`],
      ["expect continue", [`${Q}Expect: 100-continue\r\nContent-Length: ${n}\r\n\r\n`, 200, body], { n: 2 }],
      ["expect continue on 404", [`POST /nope HTTP/1.1\r\n${H}Expect: 100-continue\r\nContent-Length: 3\r\n\r\n`]],
      ["equal lengths twice", `${E}Content-Length: 3\r\nContent-Length: 3\r\n\r\nabc`],
      ...["3, 3", "-1", "+3", "3x", "", "99999999999999999999999", "0x3"].map((v) => [`content-length '${v}'`, `${E}Content-Length: ${v}\r\n\r\nabc`]),
      ["different lengths", `${E}Content-Length: 3\r\nContent-Length: 4\r\n\r\nabcd`],
      ["length and chunked", `${E}Content-Length: 3\r\n${C}\r\n1\r\na\r\n0\r\n\r\n`],
      ["chunked and length", `${E}${C}Content-Length: 3\r\n\r\n1\r\na\r\n0\r\n\r\n`],
      ["chunked twice", `${E}${C}${C}\r\n1\r\na\r\n0\r\n\r\n`],
      ...["Chunked", "gzip", "chunked, gzip", "identity", "xchunked"].map((v) => [`transfer-encoding ${v}`, `${E}Transfer-Encoding: ${v}\r\n\r\n1\r\na\r\n0\r\n\r\n`]),
      ["space before colon", `${E}Content-Length : 3\r\n\r\nabc`],
      ["folded header", `GET /version HTTP/1.1\r\n${H}X: a\r\n b\r\n\r\n`],
      ["header without colon", `GET /version HTTP/1.1\r\n${H}Xa\r\n\r\n`],
      ["empty header name", `GET /version HTTP/1.1\r\n${H}: a\r\n\r\n`],
      ["nul in header", `GET /version HTTP/1.1\r\n${H}X: a\0b\r\n\r\n`],
      ["latin1 header", Buffer.from(`GET /version HTTP/1.1\r\n${H}X: \xe9\r\n\r\n`, "latin1")],
      ["bare newlines", "GET /version HTTP/1.1\nHost: x\n\n"],
      ["leading newlines", "\r\n\r\n" + get("/version")],
      ["no host", "GET /version HTTP/1.1\r\n\r\n"],
      ["http 1.0", "GET /version HTTP/1.0\r\n\r\n"],
      ["http 1.0 keep-alive", "GET /version HTTP/1.0\r\nConnection: keep-alive\r\n\r\n"],
      ["http 1.2", "GET /version HTTP/1.2\r\n\r\n"],
      ["http 3.0", "GET /version HTTP/3.0\r\n\r\n"],
      ["no version", "GET /version\r\n\r\n"],
      ["garbage", "\x16\x03\x01\x02\r\n\r\n"],
      ["connection close", get("/version", "Connection: foo, Close\r\n")],
      ["lower case method", get("/version", "", "get")],
      ["odd method", get("/version", "", "FOO")],
      ["absolute target", get("http://x/version")],
      ["star target", get("*", "", "OPTIONS")],
      ["fragment", get("/version#a")],
      ["99 headers", get("/version", Array.from({ length: 99 }, (_, i) => `X-${i}: a\r\n`).join(""))],
      ["101 headers", get("/version", Array.from({ length: 100 }, (_, i) => `X-${i}: a\r\n`).join(""))],
      ["long target", get("/version?" + "a".repeat(60000))],
      ["too long target", get("/version?" + "a".repeat(66000))],
      ["big header", get("/version", `X: ${"a".repeat(200000)}\r\n`)],
      ["unread body arrived", `POST /nope HTTP/1.1\r\n${H}Content-Length: 3\r\n\r\nabc` + get("/version"), { n: 2 }],
      ...["zz", "3 x", "-1", "fffffffffffffffff", ""].map((v) => [`chunk size '${v}'`, `${Q}${C}\r\n${v}\r\nabc\r\n0\r\n\r\n`]),
      ["chunk without end", `${Q}${C}\r\n3\r\nabcd\r\n0\r\n\r\n`],
    ]);
    await t.try("alive after", () => t.http.query("fns:echo", { v: 1 }));
  },
  async httpSize(t) {
    const p = port(t.target.directUrl), max = (1 << 24) + 2000;
    const pad = (n) => { const b = '{"args":{"v":1},"zz":""}'; return b.slice(0, -2) + "a".repeat(n - b.length) + b.slice(-2); };
    await table(t, p, [["at the limit", json("/api/query", pad(max))], ["above the limit", json("/api/query", pad(max + 1))]]);
    await t.try("alive after", () => t.http.query("fns:echo", { v: 1 }));
    const blob = Buffer.alloc(9 << 20, "0123456789abcdef");
    await t.try("9 MiB both ways", async () => { const r = await fetch(t.target.directUrl + "/echo", { method: "POST", body: blob }); return [r.status, Buffer.from(await r.arrayBuffer()).equals(blob)]; });
  },
  // HTTP actions, on the site port and below /http.
  async httpSite(t) {
    const site = port(t.target.siteUrl), main = port(t.target.directUrl);
    const rows = [
      ["what", get("/httpx/what?a=1&b=%20", "X-Forwarded-Proto: https\r\n")],
      ["forwarded", get("/httpx/what", "Forwarded: for=1;proto=https\r\n")],
      ["url is normalised", get("/httpx/any/a%2Fb//c/../d")],
      ["url without host", "GET /httpx/what HTTP/1.1\r\n\r\n"],
      ["header names and values", get("/httpx/what", "X-B: 1\r\nX-A: 2\r\nx-b: 3\r\n")],
      ...["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "FOO"].map((m) => [m, get("/httpx/what", "Content-Length: 2\r\n", m) + "hi"]),
      ["HEAD", get("/httpx/what", "", "HEAD"), { head: true }],
      ["chunked body", `POST /httpx/what HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n1\r\nc\r\n0\r\n\r\n`],
      ["bad auth", get("/httpx/what", "Authorization: Bearer zz\r\n")],
      ["odd auth", get("/httpx/what", "Authorization: zz\r\n")],
      ["cookies", get("/httpx/cookies")],
      ["no content", get("/httpx/status?s=204")],
      ["status 299", get("/httpx/status?s=299")],
      ["status 404", get("/httpx/status?s=404")],
      ["own length", get("/httpx/length")],
      ["stream", get("/httpx/slow")],
      ["stream 1.0", "GET /httpx/slow HTTP/1.0\r\nHost: x\r\n\r\n"],
      ["stream HEAD", get("/httpx/slow", "", "HEAD"), { head: true }],
      ["pipelined with streams", get("/httpx/slow") + get("/httpx/what") + get("/httpx/slow"), { n: 3 }],
      ["origin", get("/httpx/what", "Origin: https://a.b\r\n")],
      ["not a response", get("/httpx/bad")],
      ["throws", get("/throws")],
      ["root", get("/")],
      ["no route", get("/nope")],
    ];
    await table(t, site, rows);
    await table(t, main, rows.map(([l, r, o]) => [`main: ${l}`, String(r).replace(/^(\w+) \//g, "$1 /http/").replace(/\r\n\r\n(GET) \//g, "\r\n\r\n$1 /http/"), o]));
    await table(t, site, ["/version", "/instance_name", "/api/query", "/http/hello"].map((x) => [`site ${x}`, get(x)]));
    await t.try("big body", async () => { const r = await fetch(t.target.siteUrl + "/httpx/what", { method: "POST", body: "a".repeat(3 << 20) }); return [r.status, (await r.text()).length]; });
  },
  async httpSocket(t) {
    const p = port(t.target.directUrl), K = "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", U = "Connection: Upgrade\r\nUpgrade: websocket\r\n", V = "Sec-WebSocket-Version: 13\r\n";
    const X = "Sec-WebSocket-Extensions: ";
    await table(t, p, [
      ...[["ok", U + K + V], ["list", `Connection: keep-alive, UPGRADE\r\nUpgrade: WebSocket\r\n${K}${V}`], ["origin", U + K + V + "Origin: https://a.b\r\n"], ["no upgrade", K + V], ["no connection", "Upgrade: websocket\r\n" + K + V], ["no websocket", "Connection: Upgrade\r\n" + K + V], ["no key", U + V], ["no version", U + K], ["version 12", U + K + "Sec-WebSocket-Version: 12\r\n"],
        ["deflate", U + K + V + X + "permessage-deflate; client_max_window_bits\r\n"], ["other deflate", U + K + V + X + "permessage-deflate; server_no_context_takeover\r\n"], ["protocol", U + K + V + "Sec-WebSocket-Protocol: chat\r\n"]].map(([l, h]) => [`upgrade ${l}`, get("/api/1.17.0/sync", h), { linger: 100 }]),
      ["upgrade without version", get("/api/sync", U + K + V), { linger: 100 }],
      ["upgrade bad version", get("/api/abc/sync", U + K + V)],
      ["upgrade old version", get("/api/0.1.0/sync", U + K + V)],
      ["upgrade POST", get("/api/1.17.0/sync", U + K + V, "POST")],
    ].map(([l, r, o]) => [l, r, { wait: 1500, ...o }]));
    // Frames: a connection that breaks a rule is closed; the others still get an answer.
    const mask = (op, payload, { fin = true, masked = true, rsv = 0, length } = {}) => {
      const b = Buffer.from(payload), n = length ?? b.length, k = Buffer.from([1, 2, 3, 4]);
      const head = n < 126 ? Buffer.from([0, n]) : n < 65536 ? Buffer.from([0, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0, 127]), (() => { const x = Buffer.alloc(8); x.writeBigUInt64BE(BigInt(n)); return x; })()]);
      head[0] = (fin ? 128 : 0) | (rsv << 4) | op;
      if (masked) head[1] |= 128;
      return Buffer.concat(masked ? [head, k, b.map((x, i) => x ^ k[i % 4])] : [head, b]);
    };
    const hello = JSON.stringify({ type: "Connect", sessionId: "6f1c9b1e-1111-4222-8333-444455556666", connectionCount: 0, lastCloseReason: null, clientTs: 0 });
    const query = JSON.stringify({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "fns:echo", args: [{ v: 7 }] }] });
    const works = (frames) => new Promise((done) => {
      const s = net.connect(p, "127.0.0.1");
      let b = Buffer.alloc(0), up = false;
      const seen = [];
      const end = (v) => (clearTimeout(timer), s.destroy(), done([...seen, v]));
      const timer = setTimeout(() => end("silent"), 3000);
      s.on("connect", () => s.write(get("/api/1.17.0/sync", U + K + V)));
      s.on("close", () => end("cut"));
      s.on("error", () => end("cut"));
      s.on("data", (d) => {
        b = Buffer.concat([b, d]);
        if (!up) {
          const e = b.indexOf("\r\n\r\n");
          if (e < 0) return;
          up = true;
          b = b.subarray(e + 4);
          for (const f of frames) s.write(f);
        }
        while (b.length >= 2) {
          let n = b[1] & 127, at = 2;
          if (n === 126) { if (b.length < 4) return; (n = b.readUInt16BE(2)), (at = 4); }
          if (n === 127) { if (b.length < 10) return; (n = Number(b.readBigUInt64BE(2))), (at = 10); }
          if (b.length < at + n) return;
          const op = b[0] & 15, data = b.subarray(at, at + n);
          b = b.subarray(at + n);
          if (op === 8) return end(`close ${n >= 2 ? data.readUInt16BE(0) : "-"} ${data.subarray(2)}`);
          if (op === 10) seen.push(`pong ${data}`);
          if (op === 1 && data.includes('"QueryUpdated"')) return end("answered");
        }
      });
    });
    const h = mask(1, hello), q = mask(1, query), half = query.length >> 1;
    const rows = [
      ["whole frames", [h, q]],
      ["fragments with a ping inside", [h, mask(1, query.slice(0, half), { fin: false }), mask(9, "p"), mask(0, query.slice(half))]],
      ["empty fragments", [h, mask(1, "", { fin: false }), mask(0, query, { fin: false }), mask(0, "")]],
      ["long ping", [mask(9, "x".repeat(125)), h, q]],
      ["pong unasked", [mask(10, "x"), h, q]],
      ["close", [h, mask(8, Buffer.from([3, 232]))]],
      ["close with reason", [h, mask(8, Buffer.from("\x03\xe9bye", "latin1"))]],
      ["close empty", [h, mask(8, "")]],
      ["unmasked", [mask(1, hello, { masked: false }), q]],
      ["reserved bit", [mask(1, hello, { rsv: 4 }), q]],
      ["reserved opcode", [mask(3, hello), q]],
      ["fragmented ping", [mask(9, "x", { fin: false }), h]],
      ["ping too long", [mask(9, "x".repeat(126)), h]],
      ["continuation first", [mask(0, hello), q]],
      ["text inside a fragment", [mask(1, "{", { fin: false }), h]],
      ["bad utf-8", [mask(1, Buffer.from([0xff, 0xfe])), h]],
      ["binary", [mask(2, hello), q]],
      ["not json", [mask(1, "nope"), q]],
      ["huge length", [mask(1, "x", { length: 2 ** 40 })]],
      ["close code 1005", [h, mask(8, Buffer.from([3, 237]))]],
      ["close one byte", [h, mask(8, "x")]],
    ];
    const got = await Promise.all(rows.map(([, f]) => works(f)));
    rows.forEach(([l], i) => t.rec(l, got[i]));
    // With compression, through a client that really compresses.
    await t.try("compressed", () => new Promise((done, fail) => {
      const ws = new WebSocket(t.target.directUrl.replace("http", "ws") + "/api/1.17.0/sync", { perMessageDeflate: { threshold: 0 } });
      const ends = setTimeout(() => (ws.terminate(), fail(new Error("silent"))), 5000);
      let version = 0;
      const ask = (v) => ws.send(JSON.stringify({ type: "ModifyQuerySet", baseVersion: version, newVersion: ++version, modifications: [{ type: "Add", queryId: version, udfPath: "fns:echo", args: [{ v }] }] }));
      const seen = [];
      ws.on("error", fail);
      ws.on("open", () => (ws.send(hello), ask("one " + "ab".repeat(3000))));
      ws.on("message", (m) => {
        for (const x of JSON.parse(m).modifications ?? []) seen.push([x.type, String(x.value).length]);
        if (seen.length === version && version < 3) ask("more " + "ab".repeat(20000));
        else if (seen.length >= 3) (clearTimeout(ends), ws.close(), done({ seen, extensions: ws.extensions }));
      });
    }));
  },
};
