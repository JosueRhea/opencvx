"use strict";
import "./trace";
import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";
import { run, hex, show, type Probes } from "./runtimeProbe";

const enc = (s: string) => new TextEncoder().encode(s);
const G = globalThis as any;
const members = (o: any) => Object.getOwnPropertyNames(o).filter((k) => !k.startsWith("_")).sort().join(" ");
const catchName = (f: () => any) => { try { return show(f()); } catch (e: any) { return `${e?.name}: ${e?.message}`; } };
const urlParts = (u: URL) => [u.href, u.protocol, u.username, u.password, u.host, u.hostname, u.port, u.pathname, u.search, u.hash, u.origin];
const parse = (s: string, b?: string) => catchName(() => new URL(s, b).href);

const globals: Probes = {
  names: () => members(globalThis),
  kinds: () => Object.fromEntries(Object.getOwnPropertyNames(globalThis).filter((k) => !/^__/.test(k)).map((k) => [k, typeof G[k]])),
  windowProto: () => [Object.prototype.toString.call(globalThis), Object.getPrototypeOf(globalThis) === Object.prototype, G.self === globalThis, globalThis instanceof EventTarget],
  legacyRegexp: () => { /(b)/.exec("abc"); return ["$1", "$&", "lastMatch", "input"].map((k) => typeof (RegExp as any)[k]); },
  process: () => [Object.keys(process), typeof process.env, process.env.NOPE, "NOPE" in process.env, typeof process.env.CONVEX_CLOUD_URL, typeof process.env.CONVEX_SITE_URL],
  processEnvSet: () => { (process.env as any).X = "1"; return process.env.X; },
  processEnvOps: () => [catchName(() => Object.keys(process.env)), catchName(() => delete process.env.X), catchName(() => JSON.stringify(process.env))],
  enumerable: () => Object.keys(globalThis).sort().filter((k) => !/^__/.test(k)),
  evalForms: () => [catchName(() => (0, eval)("1+1")), catchName(() => new Function("return 1")()), catchName(() => Function("return 1")()), catchName(() => new (async () => {}).constructor("return 1" as never))],
  weakRef: () => { const o = {}; return new WeakRef(o).deref() === o; },
  finalization: () => { const f = new FinalizationRegistry(() => {}); f.register({}, 1); return typeof f.unregister; },
  wasm: () => members(WebAssembly),
  intl: () => [new Intl.DateTimeFormat().resolvedOptions().timeZone, new Intl.DateTimeFormat().resolvedOptions().locale, new Date(0).toString(), new Date(0).toLocaleString(), new Intl.DateTimeFormat("de-DE", { dateStyle: "full" }).format(new Date(0)), new Intl.PluralRules("en").select(1), ["ä", "a", "z"].sort(new Intl.Collator("de").compare).join("")],
  queueMicrotaskBad: () => queueMicrotask(1 as any),
  asyncLocal: async () => {
    const S = new G.AsyncLocalStorage();
    const r = await S.run(5, async () => { await null; return S.getStore(); });
    return [r, S.getStore(), typeof G.AsyncResource];
  },
  dynamicImport: async () => Object.keys(await import("./runtimeProbe")).sort(),
  importMeta: () => typeof import.meta,
};

const url: Probes = {
  members: () => [members(URL), members(URL.prototype), members(URLSearchParams.prototype)],
  parts: () => urlParts(new URL("https://us%20er:p%40ss@EXAMPLE.com:8080/a/./b/../c%7e?x=1&y=é#fr ag")),
  schemes: () => ["http:a", "HTTP://A.B:80/", "ftp://x:21/", "file:///C|/x/../y", "file://host/p", "mailto:a@b.c", "data:text/plain,hi there ", "javascript:alert(1)", "blob:https://a.com/x", "ws://a:80", "wss://a:443/", "foo://Bar/baz/../q", "foo:bar baz", "about:blank", "http:///a", "http:\\\\a\\b"].map((s) => parse(s)),
  relative: () => ["", "x", "./x", "../x", "/x", "//h/x", "?q", "#f", "http:x", "https:x", "..", "x/..", "%2e%2E/x", "a b", "\ta\n"].map((s) => parse(s, "http://h.com/a/b/c?d#e")),
  opaqueBase: () => ["x", "#f", ""].map((s) => parse(s, "mailto:x@y")),
  hosts: () => ["http://1.2.3.4", "http://0x7f.1", "http://017700000001", "http://256.1.1.1", "http://1.2.3", "http://[::1]", "http://[2001:DB8:0:0:1:0:0:1]", "http://[::ffff:1.2.3.4]", "http://[1", "http://a_b.c", "http://a b", "http://ex%41mple", "http://%zz", "http://bücher.de", "http://ＧＯ.com", "http://xn--bcher-kva.de", "http://faß.de", "http://日本語。jp", "http://a..b", "http://a.b.", "http://a<b", "http://-a-", "http://a%00b", "http://☃.net/", "http://\u00AD.com"].map((s) => parse(s)),
  ports: () => ["http://a:0", "http://a:65535", "http://a:65536", "http://a:", "http://a:x", "http://a:08"].map((s) => parse(s)),
  encodes: () => [parse("http://a/ \"<>`{}|^\\'é%zz%"), parse("http://a/?\"<>'`{}é%zz #\"<>`é"), parse("foo:/é'\" ?'\"é"), parse("http://u:p:q@@a/"), parse("http://a/\ud800")],
  bad: () => ["", "x", "//x", "http://", "http://:80", "1:2", "http://a:b@"].map((s) => parse(s)),
  badBase: () => parse("x", "nope"),
  badArgs: () => [catchName(() => new (URL as any)()), catchName(() => new URL(1 as any)), catchName(() => new URL("http://a", null as any))],
  canParse: () => [catchName(() => (URL as any).canParse("http://a")), catchName(() => (URL as any).canParse("a")), catchName(() => (URL as any).parse("a"))],
  setters: () => {
    const u: any = new URL("http://a.com:81/p?q#h");
    const out: any[] = [];
    for (const [k, v] of [["protocol", "https"], ["protocol", "foo"], ["protocol", "http:zz"], ["host", "b.com:90"], ["host", "c.com"], ["hostname", "d.com:99"], ["hostname", ""], ["port", "443"], ["port", "12ab"], ["port", ""], ["port", "x"], ["pathname", "a b/../c"], ["pathname", ""], ["search", "?a=é"], ["search", ""], ["search", "x"], ["hash", "zz é"], ["hash", ""], ["username", "u@"], ["password", "p:"], ["href", "http://z/1"]]) {
      try { u[k] = v; out.push(`${k}=${v} ${u.href}`); } catch (e: any) { out.push(`${k}=${v} ${e.name}: ${e.message}`); }
    }
    return out;
  },
  setHref: () => { const u = new URL("http://a"); u.href = "bad"; return u.href; },
  setOpaque: () => { const u: any = new URL("mailto:x"); u.host = "a"; u.pathname = "z"; u.port = "1"; u.search = "s"; return u.href; },
  setOrigin: () => { const u: any = new URL("http://a"); u.origin = "http://b"; return u.origin; },
  linked: () => {
    const u = new URL("http://a/?x=1&y=2");
    const p = u.searchParams;
    p.append("z", "a b&=+é");
    const one = u.href;
    p.delete("x"); p.delete("y"); p.delete("z");
    const two = u.href;
    u.search = "?n=1";
    return [one, two, p.get("n"), u.searchParams === p, [...u.searchParams]];
  },
  json: () => [JSON.stringify(new URL("http://a/b")), String(new URL("http://a/b")), Object.prototype.toString.call(new URL("http://a"))],
  paramsInit: () => [new URLSearchParams("?a=b&&c&=d&e=%zz%41+").toString(), new URLSearchParams([["a", "1"], ["b", "2"]]).toString(), new URLSearchParams({ x: "1", y: "ü" }).toString(), new URLSearchParams(new URLSearchParams("q=1")).toString(), new URLSearchParams().toString(), new URLSearchParams(undefined).toString(), new URLSearchParams(new Map([["m", "1"]]) as any).toString()],
  paramsBadInit: () => [catchName(() => new URLSearchParams([["a"]] as any)), catchName(() => new URLSearchParams(5 as any).toString())],
  paramsOps: () => {
    const p = new URLSearchParams("b=2&a=1&b=3&c=");
    const out: any[] = [p.get("b"), p.getAll("b"), p.get("zz"), p.has("c"), (p as any).has("b", "3"), (p as any).has("b", "9"), (p as any).size];
    p.sort(); out.push(p.toString());
    p.set("b", "9"); out.push(p.toString());
    (p as any).delete("b", "8"); out.push(p.toString());
    p.set("new", "v"); out.push([...p.entries()], [...p.keys()], [...p.values()]);
    const seen: any[] = []; p.forEach((v, k, o) => seen.push([k, v, o === p])); out.push(seen);
    return out;
  },
  paramsEscapes: () => new URLSearchParams([["a*b-c.d_e~f", "!'()$,/:;?@ \u0000\n"]]).toString(),
  paramsNoArgs: () => [catchName(() => (new URLSearchParams("a") as any).get()), catchName(() => (new URLSearchParams() as any).append("a"))],
};

const text: Probes = {
  members: () => [members(TextEncoder.prototype), members(TextDecoder.prototype)],
  encode: () => [new TextEncoder().encoding, new TextEncoder().encode(), new TextEncoder().encode(undefined), new TextEncoder().encode(null as any), new TextEncoder().encode(5 as any), new TextEncoder().encode("\ud800x\udc00")],
  encodeInto: () => { const b = new Uint8Array(5); return [new TextEncoder().encodeInto("aé€x", b), b]; },
  decode: () => { const d = new TextDecoder(); return [d.encoding, d.fatal, d.ignoreBOM, d.decode(), d.decode(undefined), d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 65])), d.decode(new Uint8Array([0xe2, 0x82])), d.decode(enc("ok").buffer as ArrayBuffer), d.decode(new DataView(enc("view").buffer as ArrayBuffer, 1))]; },
  ignoreBom: () => new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array([0xef, 0xbb, 0xbf, 65])).length,
  stream: () => { const d = new TextDecoder(); return [d.decode(new Uint8Array([0xe2, 0x82]), { stream: true }), d.decode(new Uint8Array([0xac]), { stream: true }), d.decode(new Uint8Array([0xf0]), { stream: true }), d.decode()]; },
  labels: () => ["utf8", "UTF-8 ", "latin1", "ascii", "iso-8859-1", "utf-16", "utf-16le", "utf-16be", "shift_jis", "gbk", "euc-kr", "windows-1251", "koi8-r", "macintosh", "big5", "gb18030", "x-user-defined"].map((l) => catchName(() => new TextDecoder(l).encoding)),
  legacy: () => [["latin1", [0x80, 0xe9]], ["utf-16le", [65, 0, 0x3d, 0xd8, 0, 0xde]], ["utf-16be", [0, 65]], ["windows-1251", [0xcf, 0xf0]], ["shift_jis", [0x93, 0xfa, 0x96, 0x7b]], ["gbk", [0xc4, 0xe3]], ["euc-kr", [0xb0, 0xa1]], ["big5", [0xa4, 0xa4]], ["koi8-r", [0xf0]]].map(([l, b]: any) => catchName(() => new TextDecoder(l).decode(new Uint8Array(b)))),
  badLabel: () => new TextDecoder("nope"),
  fatal: () => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([65, 0xff])),
  badInput: () => [catchName(() => new TextDecoder().decode("x" as any)), catchName(() => new TextDecoder().decode({} as any)), catchName(() => new TextDecoder().decode(null as any))],
  invalid: () => new TextDecoder().decode(new Uint8Array([0xc0, 0x80, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xe1, 0x80, 65, 0xf0, 0x9f, 0x98])),
  streams: async () => {
    const chunks: any[] = [];
    const s = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0xe2, 0x82])); c.enqueue(new Uint8Array([0xac, 65])); c.close(); } });
    for await (const x of s.pipeThrough(new TextDecoderStream() as any) as any) chunks.push(x);
    const s2 = new ReadableStream({ start(c) { c.enqueue("a\ud83d"); c.enqueue("\ude00"); c.close(); } });
    for await (const x of s2.pipeThrough(new TextEncoderStream() as any) as any) chunks.push(x);
    return chunks;
  },
  atob: () => ["", "YQ==", "YQ", "Y Q = =", "YWI=", "YWJj", "/+8=", "_-8="].map((s) => catchName(() => atob(s))),
  atobBad: () => ["Y", "YQ=", "Y===", "=", "Y*==", "YQ==x", "YR=="].map((s) => catchName(() => atob(s))),
  atobArgs: () => [catchName(() => (atob as any)()), catchName(() => atob(null as any)), catchName(() => atob(1234 as any)), catchName(() => (btoa as any)()), catchName(() => btoa(null as any)), catchName(() => btoa("€")), btoa("\u00ff\u0000"), btoa(12 as any)],
};

const headers: Probes = {
  members: () => members(Headers.prototype),
  init: () => [[...new Headers([["B", "2"], ["a", "1"], ["b", "3"]] as any)], [...new Headers({ Zed: "1", Alpha: "2" })], [...new Headers(new Headers({ x: "y" }))], [...new Headers()], [...new Headers(undefined)]],
  badInit: () => [catchName(() => new Headers(null as any)), catchName(() => new Headers(5 as any)), catchName(() => new Headers([["a"]] as any)), catchName(() => new Headers("x" as any)), catchName(() => new Headers([["a b", "c"]] as any)), catchName(() => new Headers({ "": "c" }))],
  ops: () => {
    const h = new Headers();
    h.append("X-One", " a "); h.append("x-one", "b"); h.set("Two", "2");
    const out: any[] = [h.get("x-ONE"), h.has("TWO"), h.get("none"), [...h.entries()], [...h.keys()], [...h.values()]];
    h.set("x-one", "z"); out.push([...h]);
    h.delete("X-ONE"); out.push([...h]);
    const seen: any[] = []; h.forEach((v, k, o) => seen.push([k, v, o === h])); out.push(seen);
    return out;
  },
  cookies: () => { const h: any = new Headers(); h.append("Set-Cookie", "a=1"); h.append("set-cookie", "b=2"); return [h.get("set-cookie"), [...h], h.getSetCookie?.()]; },
  badNames: () => ["a b", "é", "", "a:b", "ok"].map((n) => catchName(() => { const h = new Headers(); h.append(n, "v"); return [...h]; })),
  badValues: () => ["a\nb", "a\r\n", "é", "\u0100", "\u0000", " x\t"].map((n) => catchName(() => { const h = new Headers(); h.set("k", n); return h.get("k"); })),
  badCalls: () => [catchName(() => new Headers().get("a b")), catchName(() => new Headers().has("é")), catchName(() => new Headers().delete("")), catchName(() => (new Headers() as any).append("a")), catchName(() => (new Headers() as any).get())],
  coerces: () => [...new Headers({ n: 1, b: true, u: undefined, z: null } as any)],
  live: () => { const h = new Headers({ a: "1" }); const it = h.entries(); h.append("b", "2"); return [...it]; },
};

const body: Probes = {
  members: () => [members(Request.prototype), members(Response.prototype), members(Response), members(Blob.prototype), members(File.prototype), members(FormData.prototype)],
  requestDefaults: () => { const r: any = new Request("https://a.com/x y?z#h"); return [r.url, r.method, [...r.headers], r.body, r.bodyUsed, r.redirect, r.referrer, r.referrerPolicy, r.keepalive, typeof r.signal].map((x) => show(x)); },
  requestMethods: () => ["get", "Post", "patch", "PATCH", "delete", "foo", "TRACE", "CONNECT", "a b", ""].map((m) => catchName(() => new Request("http://a", { method: m }).method)),
  requestBad: () => [catchName(() => new (Request as any)()), catchName(() => new Request("/rel")), catchName(() => new Request("ftp://a")), catchName(() => new Request("http://u:p@a").url), catchName(() => new Request("http://a", { body: "x" })), catchName(() => new Request("http://a", { method: "HEAD", body: "x" })), catchName(() => new Request("http://a", { signal: {} as any }))],
  requestCopy: async () => {
    const a = new Request("http://a/1", { method: "POST", body: "hi", headers: { k: "v" } });
    const b = new Request(a, { headers: { z: "1" } });
    const out: any[] = [b.method, b.url, [...b.headers], a.bodyUsed, await b.text(), a.bodyUsed];
    out.push(catchName(() => new Request(a)));
    return out;
  },
  requestObject: () => { const r = new Request({ toString: () => "http://o/" } as any); return r.url; },
  requestClone: async () => { const a = new Request("http://a", { method: "PUT", body: "q" }); const b = a.clone(); const out: any[] = [await a.text(), await b.text()]; out.push(catchName(() => a.clone() instanceof Request)); return out; },
  requestInspect: () => [String(new Request("http://a")), JSON.stringify(new Request("http://a"))],
  contentTypes: () => ["s", new URLSearchParams("a=1"), new Blob(["x"], { type: "A/B" }), new Blob(["x"]), new Uint8Array(1), new ArrayBuffer(1)].map((b: any) => [...new Response(b).headers]).concat([[...new Response("s", { headers: { "content-type": "mine" } }).headers]] as any),
  bodyKinds: async () => Promise.all(["s", new URLSearchParams("a=1&b=é"), new Blob(["x", "y"]), new Uint8Array([65, 66]), new Uint8Array([67]).buffer, new DataView(new Uint8Array([68]).buffer), 5, { a: 1 }, null, undefined, true].map(async (b: any) => { try { return await new Response(b).text(); } catch (e: any) { return `${e.name}: ${e.message}`; } })),
  readers: async () => {
    const mk = () => new Response('{"a":[1]}', { headers: { "content-type": "application/json" } });
    return [await mk().json(), await mk().arrayBuffer(), (await mk().blob()).type, await (mk() as any).bytes?.().catch((e: any) => e.message)];
  },
  bytesReader: () => typeof (Response.prototype as any).bytes,
  readTwice: async () => { const r = new Response("a"); await r.text(); return r.text(); },
  readTwiceRequest: async () => { const r = new Request("http://a", { method: "POST", body: "a" }); await r.json().catch(() => 0); return r.json(); },
  readEmpty: async () => { const r = new Response(); return [await r.text(), await r.text(), r.bodyUsed, r.body]; },
  jsonBad: async () => new Response("{").json(),
  jsonEmpty: async () => new Response("").json(),
  responseDefaults: () => { const r: any = new Response("x"); return [r.status, r.statusText, r.ok, r.type, r.url, r.redirected, r.bodyUsed, r.body?.constructor?.name]; },
  responseStatus: () => [199, 200, 204, 205, 304, 599, 600, 101, 0, NaN, "201", 200.9].map((s: any) => catchName(() => new Response(null, { status: s }).status)),
  responseNullBody: () => [204, 205, 304].map((s) => catchName(() => new Response("x", { status: s }).status)),
  responseStatusText: () => [catchName(() => new Response(null, { statusText: "Fine" }).statusText), catchName(() => new Response(null, { statusText: "a\nb" }).statusText), catchName(() => new Response(null, 5 as any).status), catchName(() => new Response(null, null as any).status)],
  responseError: () => { const r: any = Response.error(); return [r.status, r.type, r.ok]; },
  responseRedirect: () => [catchName(() => { const r = Response.redirect("http://b/x"); return [r.status, [...r.headers]]; }), catchName(() => Response.redirect("http://b", 301).status), catchName(() => Response.redirect("http://b", 200)), catchName(() => Response.redirect("/rel"))],
  responseJson: async () => { const r = Response.json({ a: 1 }, { status: 201, headers: { q: "1" } }); return [r.status, [...r.headers], await r.text(), catchName(() => Response.json(undefined)), catchName(() => Response.json(() => 1).status), catchName(() => Response.json(1n as any))]; },
  responseClone: async () => { const r = new Response("abc", { status: 202, headers: { a: "1" } }); const c = r.clone(); const out: any[] = [c.status, [...c.headers], await c.text(), await r.text()]; out.push(catchName(() => r.clone() instanceof Response)); return out; },
  streamBody: async () => {
    const mk = () => new ReadableStream({ start(c) { c.enqueue(enc("ab")); c.enqueue(enc("c")); c.close(); } });
    const r = new Response(mk());
    const same = [...r.headers];
    return [same, await r.text(), await new Response(mk()).arrayBuffer()];
  },
  streamBodyStrings: async () => new Response(new ReadableStream({ start(c) { c.enqueue("str"); c.close(); } })).text(),
  streamBodyError: async () => new Response(new ReadableStream({ start(c) { c.error(new RangeError("broke")); } })).text(),
  bodyReader: async () => { const r = new Response("xyz"); const rd = r.body!.getReader(); const a = await rd.read(); const b = await rd.read(); return [a, b, r.bodyUsed]; },
  bodyLocked: async () => { const r = new Response("xyz"); r.body!.getReader(); return [r.bodyUsed, await r.text().catch((e) => `${e.name}: ${e.message}`)]; },
  formUrl: async () => [...(await new Response(new URLSearchParams("a=1&a=2&b=%20")).formData())],
  formRound: async () => {
    const f = new FormData();
    f.append("t", "line\r\n\"q\""); f.append("u", "ü"); f.append("f", new File(["data"], "n\"a.txt", { type: "text/x" })); f.append("b", new Blob(["zz"]));
    const r = new Response(f);
    const type = r.headers.get("content-type")!;
    const g = await r.formData();
    const out: any[] = [type.replace(/boundary=.*/, "boundary=")];
    for (const [k, v] of g as any) out.push([k, typeof v === "string" ? v : [v.name, v.type, v.size, await v.text(), v.constructor.name]]);
    return out;
  },
  formWire: async () => { const f = new FormData(); f.append("a\"b", "1\n2"); f.append("f", new Blob(["x"]), "é.bin"); const r = new Response(f); const b = r.headers.get("content-type")!.split("boundary=")[1]; return (await r.text()).replaceAll(b, "BOUNDARY"); },
  formBad: async () => { const out = []; for (const h of [{}, { "content-type": "text/plain" }, { "content-type": "multipart/form-data" }, { "content-type": "multipart/form-data; boundary=x" }, { "content-type": "nonsense" }]) out.push(await new Response("zz", { headers: h as any }).formData().then((f) => [...f], (e) => `${e.name}: ${e.message}`)); return out; },
  formOps: () => {
    const f = new FormData();
    f.append("a", "1"); f.append("a", 2 as any); f.append("o", {} as any); f.set("b", "3"); f.set("a", "9"); f.append("blob", new Blob(["x"])); f.append("named", new Blob(["x"]), "nm");
    const out: any[] = [f.get("a"), f.getAll("a"), f.get("none"), f.has("b"), [...f.keys()], (f.get("blob") as File).name, (f.get("named") as File).name, f.get("o")];
    f.delete("a"); out.push([...f.keys()]);
    const seen: any[] = []; f.forEach((v, k) => seen.push(k)); out.push(seen);
    return out;
  },
  formArgs: () => [catchName(() => (new FormData() as any).append("a")), catchName(() => new FormData().append("a", "x" as any, "name")), catchName(() => new (FormData as any)({}))],
  blob: async () => {
    const b = new Blob(["héy", enc("X"), new Uint8Array([49]).buffer, new Blob(["n"]), 5 as any], { type: "Text/PLAIN" });
    return [b.size, b.type, await b.text(), await b.arrayBuffer(), String(b), await b.slice(-2).text(), await b.slice(1, -1).text(), b.slice(0, 2, "x/y").type, b.slice(5, 2).size];
  },
  blobStream: async () => { const out: any[] = []; for await (const c of new Blob(["abc"]).stream() as any) out.push(c); return out; },
  blobBad: () => [catchName(() => new Blob("x" as any)), catchName(() => new Blob([], { endings: "native" } as any).size), catchName(() => new Blob(null as any)), catchName(() => new Blob([], { type: "\u00e9" }).type), catchName(() => new Blob(new Set(["a"]) as any).size)],
  blobBytes: () => typeof (Blob.prototype as any).bytes,
  file: async () => { const f = new File(["ab"], "a/b.txt", { type: "t/x", lastModified: 5 }); return [f.name, f.type, f.size, f.lastModified, f instanceof Blob, String(f), await f.text(), typeof new File([], "z").lastModified, catchName(() => new (File as any)(["x"])), f.webkitRelativePath]; },
};

const streams: Probes = {
  members: () => [members(ReadableStream.prototype), members(WritableStream.prototype), members(TransformStream.prototype), members(ReadableStream)],
  readAll: async () => { const r = new ReadableStream({ start(c) { c.enqueue(1); c.enqueue(2); c.close(); } }).getReader(); return [await r.read(), await r.read(), await r.read(), await r.closed]; },
  pull: async () => { let n = 0; const s = new ReadableStream({ pull(c) { c.enqueue(++n); if (n === 3) c.close(); } }, { highWaterMark: 0 }); const out: any[] = []; for await (const x of s as any) out.push(x); return [out, n]; },
  desired: () => { let d: any; new ReadableStream({ start(c) { d = [c.desiredSize]; c.enqueue("a"); d.push(c.desiredSize); } }, new CountQueuingStrategy({ highWaterMark: 3 })); return d; },
  strategies: () => { let d: any; new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3)); d = c.desiredSize; } }, new ByteLengthQueuingStrategy({ highWaterMark: 10 })); return d; },
  error: async () => { const r = new ReadableStream({ start(c) { c.enqueue(1); c.error(new TypeError("bad")); } }).getReader(); return [await r.read().catch((e) => `${e.name}: ${e.message}`), await r.closed.catch((e) => e.message)]; },
  pullThrows: async () => new ReadableStream({ pull() { throw new RangeError("pull"); } }).getReader().read(),
  cancel: async () => { let why: any; const s = new ReadableStream({ cancel(r) { why = r; } }); await s.cancel("done"); return [why, await s.getReader().read()]; },
  locked: () => { const s = new ReadableStream(); s.getReader(); return [s.locked, catchName(() => s.getReader())]; },
  release: async () => { const s = new ReadableStream({ start(c) { c.enqueue(1); } }); const r = s.getReader(); r.releaseLock(); return [s.locked, await r.read().catch((e) => `${e.name}: ${e.message}`), await s.getReader().read()]; },
  closedTwice: () => { let out: any; new ReadableStream({ start(c) { c.close(); out = [catchName(() => c.close()), catchName(() => c.enqueue(1))]; } }); return out; },
  tee: async () => { const [a, b] = new ReadableStream({ start(c) { c.enqueue("x"); c.close(); } }).tee(); return [await a.getReader().read(), await b.getReader().read()]; },
  from: () => typeof (ReadableStream as any).from,
  bytes: async () => {
    const s = new ReadableStream({ type: "bytes", start(c: any) { c.enqueue(new Uint8Array([1, 2, 3, 4])); c.close(); } } as any);
    const r = s.getReader({ mode: "byob" } as any) as any;
    return [await r.read(new Uint8Array(3)), await r.read(new Uint8Array(3)), await r.read(new Uint8Array(2))];
  },
  byobPull: async () => {
    const s = new ReadableStream({ type: "bytes", pull(c: any) { const q = c.byobRequest; q.view[0] = 7; q.respond(1); } } as any);
    const r = s.getReader({ mode: "byob" } as any) as any;
    return (await r.read(new Uint8Array(2))).value;
  },
  writable: async () => { const got: any[] = []; const w = new WritableStream({ start() { got.push("start"); }, write(x) { got.push(x); }, close() { got.push("close"); } }).getWriter(); await w.write(1); await w.write(2); await w.close(); return [got, await w.closed, catchName(() => w.desiredSize)]; },
  writableError: async () => { const w = new WritableStream({ write() { throw new Error("no"); } }).getWriter(); w.closed.catch(() => {}); return [await w.write(1).catch((e) => e.message), await w.write(2).catch((e) => e.message)]; },
  writableAbort: async () => { let why: any; const s = new WritableStream({ abort(r) { why = r; } }); await s.abort("z"); return why; },
  pipe: async () => {
    const got: any[] = [];
    await new ReadableStream({ start(c) { for (const x of [1, 2, 3]) c.enqueue(x); c.close(); } })
      .pipeThrough(new TransformStream({ start(c) { c.enqueue("s"); }, transform(x: any, c) { c.enqueue(x * 2); }, flush(c) { c.enqueue("f"); } }))
      .pipeTo(new WritableStream({ write(x) { got.push(x); } }));
    return got;
  },
  pipeError: async () => { let ab: any; const e = await new ReadableStream({ start(c) { c.error("src"); } }).pipeTo(new WritableStream({ abort(r) { ab = r; } })).catch((e) => e); return [e, ab]; },
  pipeAbort: async () => { const a = new AbortController(); const p = new ReadableStream().pipeTo(new WritableStream(), { signal: a.signal }); a.abort(); return p.catch((e) => `${e.name}: ${e.message}`); },
  identity: async () => { const t = new TransformStream(); const w = t.writable.getWriter(); void w.write("q"); void w.close(); const out: any[] = []; for await (const x of t.readable as any) out.push(x); return out; },
  iterBreak: async () => { let c = "no"; const s = new ReadableStream({ start(k) { k.enqueue(1); k.enqueue(2); }, cancel() { c = "cancelled"; } }); for await (const _ of s as any) break; return [c, s.locked]; },
  badArgs: () => [catchName(() => new ReadableStream({ type: "x" } as any)), catchName(() => new ReadableStream(5 as any)), catchName(() => new (ReadableStreamDefaultReader as any)({})), catchName(() => new ReadableStream({}, { highWaterMark: -1 }))],
};

const events: Probes = {
  members: () => [members(Event.prototype), members(EventTarget.prototype), members(AbortSignal), members(AbortSignal.prototype), members(AbortController.prototype)],
  event: () => { const e: any = new Event("t", { bubbles: true, cancelable: true }); e.preventDefault(); return [e.type, e.bubbles, e.cancelable, e.composed, e.defaultPrevented, e.target, e.eventPhase, e.isTrusted, typeof e.timeStamp, String(e), e.returnValue]; },
  order: () => {
    const t = new EventTarget(); const out: any[] = [];
    const f = () => out.push("f");
    t.addEventListener("x", f); t.addEventListener("x", f); t.addEventListener("x", () => out.push("once"), { once: true });
    t.addEventListener("x", { handleEvent(e: any) { out.push(["obj", e.target === t, e.currentTarget === t, e.eventPhase]); } });
    t.addEventListener("x", (e) => { out.push("stop"); e.stopImmediatePropagation(); }); t.addEventListener("x", () => out.push("never"));
    out.push(t.dispatchEvent(new Event("x"))); t.removeEventListener("x", f); out.push(t.dispatchEvent(new Event("x")));
    return out;
  },
  prevented: () => { const t = new EventTarget(); t.addEventListener("x", (e) => e.preventDefault()); return [t.dispatchEvent(new Event("x", { cancelable: true })), t.dispatchEvent(new Event("x"))]; },
  bad: () => [catchName(() => new (Event as any)()), catchName(() => new EventTarget().dispatchEvent({} as any)), catchName(() => (new EventTarget() as any).addEventListener("x")), catchName(() => new EventTarget().addEventListener("x", 5 as any)), catchName(() => new EventTarget().addEventListener("x", null))],
  global: () => { let n = 0; addEventListener("zz", () => n++); dispatchEvent(new Event("zz")); return n; },
  subclass: () => { class E extends EventTarget {} class Ev extends Event { x = 1; } let got: any; const t = new E(); t.addEventListener("q", (e: any) => (got = e.x)); t.dispatchEvent(new Ev("q")); return got; },
  abort: () => {
    const a = new AbortController(); const out: any[] = [a.signal.aborted, a.signal.reason, String(a.signal), String(a)];
    a.signal.onabort = (e: any) => out.push(["on", e.type]);
    a.abort(); a.abort("second");
    return [...out, a.signal.aborted, show(a.signal.reason), a.signal.reason?.constructor?.name, catchName(() => a.signal.throwIfAborted())];
  },
  abortReason: () => { const a = new AbortController(); a.abort(new RangeError("mine")); return [show(a.signal.reason), catchName(() => a.signal.throwIfAborted())]; },
  abortStatics: () => [typeof (AbortSignal as any).abort, typeof (AbortSignal as any).timeout, typeof (AbortSignal as any).any, catchName(() => (AbortSignal as any).abort("r").reason), catchName(() => { const c = new AbortController(); const s = (AbortSignal as any).any([c.signal]); c.abort("z"); return [s.aborted, s.reason]; }), catchName(() => new (AbortSignal as any)())],
  dom: () => { const e: any = new DOMException("m", "AbortError"); return [e.name, e.message, e.code, e instanceof Error, String(e), Object.prototype.toString.call(e), (DOMException as any).ABORT_ERR, e.ABORT_ERR, new DOMException().name, new DOMException("x").code, new DOMException("a", "Weird").code, typeof e.stack]; },
  domNames: () => ["IndexSizeError", "NotFoundError", "NotSupportedError", "InvalidStateError", "SyntaxError", "InvalidAccessError", "TimeoutError", "QuotaExceededError", "DataCloneError", "OperationError"].map((n) => new DOMException("", n).code),
  quota: () => typeof G.QuotaExceededError === "function" ? (() => { const e = new G.QuotaExceededError("m", { quota: 1, requested: 2 }); return [e.name, e.code, e.quota, e.requested, e instanceof DOMException]; })() : "none",
};

const clone: Probes = {
  values: () => { const o: any = { a: [1, , 3], d: new Date(1), r: /x/gi, m: new Map([[{ k: 1 }, 2]]), s: new Set([1]), n: -0, b: 5n, u: undefined, buf: new Uint8Array([1, 2]).buffer, view: new Uint16Array([1]), bo: new Boolean(false), st: new String("s") }; o.self = o; const c = structuredClone(o); return [c.self === c, c.a.length, 1 in c.a, c.d, String(c.r), c.m, c.s, c.n, c.b, "u" in c, c.buf, c.view, typeof c.bo, c.st.length]; },
  errors: () => { const e: any = new RangeError("r", { cause: 1 }); e.extra = 1; const c = structuredClone(e); return [c.constructor.name, c.name, c.message, c.cause, c.extra, typeof c.stack]; },
  klass: () => { class A { x = 1; #y = 2; } const c = structuredClone(new A()); return [c.constructor === Object, c.x]; },
  bad: () => [() => {}, Symbol("s"), new WeakMap(), Promise.resolve(), { f() {} }].map((x) => catchName(() => structuredClone(x))),
  hosts: () => [new Blob(["x"]), new Headers({ a: "1" }), new URL("http://a"), new Request("http://a"), new DOMException("q")].map((x) => catchName(() => structuredClone(x))),
  transfer: () => catchName(() => structuredClone(new ArrayBuffer(1), { transfer: [new ArrayBuffer(1)] })),
  noArgs: () => catchName(() => (structuredClone as any)()),
};

const time: Probes = {
  performance: () => [members(Object.getPrototypeOf(performance)), typeof performance.now(), typeof performance.timeOrigin, String(performance), Object.keys((performance as any).toJSON?.() ?? {}).sort()],
  now: () => { const a = performance.now(); return [a >= 0, a <= performance.now(), Math.abs(a * 10 - Math.round(a * 10)) < 1e-3]; },
  marks: () => { performance.mark("a"); const m: any = performance.measure("m", "a"); const l = performance.getEntriesByType("mark").length; performance.clearMarks(); return [m.name, m.entryType, m.duration >= 0, l, performance.getEntries().length]; },
  markDetail: () => { const m: any = performance.mark("d", { detail: { x: 1 }, startTime: 5 }); return [m.detail, m.startTime, m.duration, m.entryType, String(m)]; },
  measureBad: () => catchName(() => performance.measure("m", "nope")),
  date: () => { const a = new Date(); return [Math.abs(a.getTime() - Date.now()) < 50, typeof Date(), new Date(2020, 0, 1).toISOString(), Date.UTC(2020, 1), new Date("2020-01-01").getTime(), new Date(NaN).getTime(), Date.length, Date.name, new Date() instanceof Date, Object.prototype.toString.call(new Date()), new (class X extends Date {})(5).getTime()]; },
  dateInvalid: () => new Date(NaN).toISOString(),
  temporal: () => (typeof G.Temporal === "object" ? [G.Temporal.Now.instant().epochMilliseconds === Date.now(), G.Temporal.Now.timeZoneId(), G.Temporal.PlainDate.from("2020-02-30").toString()] : "none"),
};

export const groups: Record<string, Probes> = { globals, url, text, headers, body, streams, events, clone, time };
const args = { group: v.string(), names: v.optional(v.array(v.string())) };
export const q = query({ args, handler: (_, a) => run(groups[a.group], a.names) });
export const m = mutation({ args, handler: (_, a) => run(groups[a.group], a.names) });
export const act = action({ args, handler: (_, a) => run(groups[a.group], a.names) });
