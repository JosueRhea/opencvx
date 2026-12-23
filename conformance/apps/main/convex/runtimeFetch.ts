import "./trace";
import { action } from "./_generated/server";
import { v } from "convex/values";

const text = (s: string) => new TextEncoder().encode(s);
const pieces = (parts: string[], ms = 0) => new ReadableStream({ async pull(c) { const p = parts.shift(); if (ms) await new Promise((r) => setTimeout(r, ms)); if (p === undefined) c.close(); else c.enqueue(text(p)); } });
const fails = (p: Promise<any>) => p.then((r) => `ok ${r?.status}`, (e) => `${e?.name}: ${e?.message}`);
const about = async (r: Response) => [r.status, r.statusText, r.ok, r.redirected, r.type, new URL(r.url).pathname, r.headers.get("content-type"), (await r.text()).slice(0, 400)];

// `echo` is the harness's own server; `site` is this deployment calling itself.
const cases: Record<string, (echo: string, site: string) => any> = {
  json: async (e) => about(await fetch(e + "/json")),
  notFound: async (e) => about(await fetch(e + "/missing")),
  post: async (e) => about(await fetch(e + "/echo", { method: "POST", body: "hello", headers: { "x-test": "t" } })),
  lowerCaseMethods: async (e) => [await about(await fetch(e + "/echo", { method: "post", body: "x" })), await about(await fetch(e + "/echo", { method: "patch", body: "x" }))],
  head: async (e) => about(await fetch(e + "/json", { method: "HEAD" })),
  del: async (e) => about(await fetch(e + "/echo", { method: "DELETE" })),
  bodyOnGet: (e) => fails((async () => fetch(e + "/echo", { body: "x" } as any))()),
  bytes: async (e) => about(await fetch(e + "/echo", { method: "POST", body: text("bytes") })),
  params: async (e, site) => about(await fetch(site + "/runtime/inspect", { method: "POST", body: new URLSearchParams({ a: "1 2", b: "é" }) })),
  form: async (_, site) => { const f = new FormData(); f.append("a", "1"); f.append("file", new Blob(["content"], { type: "text/x" }), "n.txt"); return about(await fetch(site + "/runtime/form", { method: "POST", body: f })); },
  blob: async (_, site) => about(await fetch(site + "/runtime/inspect", { method: "POST", body: new Blob(["b"], { type: "text/y" }) })),
  streamUp: async (_, site) => about(await fetch(site + "/runtime/inspect", { method: "POST", body: pieces(["one", "two", "three"], 5), duplex: "half" } as any)),
  streamUpFails: (_, site) => fails(fetch(site + "/runtime/inspect", { method: "POST", body: new ReadableStream({ pull() { throw new Error("no more"); } }), duplex: "half" } as any)),
  streamStringUp: (_, site) => fails(fetch(site + "/runtime/inspect", { method: "POST", body: new ReadableStream({ start(c) { c.enqueue("text"); c.close(); } }), duplex: "half" } as any)),
  streamDown: async (_, site) => { const r = await fetch(site + "/runtime/parts"); const reader = r.body!.getReader(); let out = ""; for (;;) { const { done, value } = await reader.read(); if (done) break; out += new TextDecoder().decode(value); } return [out, r.bodyUsed]; },
  streamCancel: async (_, site) => { const r = await fetch(site + "/runtime/parts"); const reader = r.body!.getReader(); await reader.read(); await reader.cancel(); return [r.bodyUsed, await fails(r.text())]; },
  request: async (e) => about(await fetch(new Request(e + "/echo", { method: "PUT", body: "r", headers: { "x-test": "1" } }))),
  requestAndInit: async (e) => about(await fetch(new Request(e + "/echo", { method: "PUT", body: "r" }), { headers: { "x-test": "2" } })),
  url: async (e) => about(await fetch(new URL(e + "/json"))),
  hash: async (e) => about(await fetch(e + "/json#frag")),
  redirect: async (e) => about(await fetch(e + "/redirect")),
  redirectManual: async (e) => { const r = await fetch(e + "/redirect", { redirect: "manual" }); return [r.status, r.headers.get("location"), r.redirected, r.type]; },
  redirectError: (e) => fails(fetch(e + "/redirect", { redirect: "error" })),
  redirectPost: async (_, site) => Promise.all([301, 302, 303, 307, 308].map(async (s) => about(await fetch(site + "/runtime/to?status=" + s, { method: "POST", body: "kept", headers: { "x-test": "k", authorization: "secret" } })))),
  redirectPut: async (_, site) => Promise.all([301, 303].map(async (s) => about(await fetch(site + "/runtime/to?status=" + s, { method: "PUT", body: "kept" })))),
  redirectStream: (_, site) => fails(fetch(site + "/runtime/to?status=307", { method: "POST", body: pieces(["a"]), duplex: "half" } as any)),
  redirectLoop: (_, site) => fails(fetch(site + "/runtime/loop")),
  redirectNowhere: (_, site) => fails(fetch(site + "/runtime/nowhere")),
  abortBefore: (e) => { const a = new AbortController(); a.abort(); return fails(fetch(e + "/json", { signal: a.signal })); },
  abortReason: (e) => { const a = new AbortController(); a.abort(new Error("mine")); return fails(fetch(e + "/json", { signal: a.signal })); },
  abortDuring: (e) => { const a = new AbortController(); setTimeout(() => a.abort(), 30); return fails(fetch(e + "/slow", { signal: a.signal })); },
  abortTimeout: (e) => fails(fetch(e + "/slow", { signal: AbortSignal.timeout(30) })),
  abortBody: async (_, site) => { const a = new AbortController(); const r = await fetch(site + "/runtime/parts", { signal: a.signal }); a.abort(); return fails(r.text()); },
  badUrl: () => fails((async () => fetch("not a url"))()),
  relative: () => fails((async () => fetch("/x"))()),
  scheme: () => fails(fetch("ftp://127.0.0.1/")),
  file: () => fails(fetch("file:///etc/passwd")),
  data: () => fails(fetch("data:text/plain,hi")),
  credentials: (e) => fails(fetch(e.replace("http://", "http://u:p@") + "/json")),
  unknownHost: () => fetch("http://nope.invalid/").then(() => "ok", (e) => `${e.name}: ${e.message}`.split(":").slice(0, 3).join(":")),
  badMethod: (e) => fails((async () => fetch(e + "/json", { method: "A B" }))()),
  badHeader: (e) => fails((async () => fetch(e + "/json", { headers: { "a b": "1" } }))()),
  badHeaderValue: (e) => fails((async () => fetch(e + "/json", { headers: { a: "x\ny" } }))()),
  badHeaderUnicode: (e) => fails((async () => fetch(e + "/json", { headers: { a: "é" } }))()),
  parallel: async (e) => { const t = Date.now(); const r = await Promise.all(Array.from({ length: 6 }, () => fetch(e + "/slow").then((r) => r.text()))); return [r, Date.now() - t < 1200]; },
  sentHeaders: async (_, site) => about(await fetch(site + "/runtime/headers", { headers: { "X-Mixed": "Case", cookie: "a=b", "user-agent": "me" } })),
  defaultHeaders: async (_, site) => about(await fetch(site + "/runtime/headers")),
  setCookie: async (_, site) => { const r = await fetch(site + "/runtime/cookies"); return [r.headers.get("set-cookie"), (r.headers as any).getSetCookie?.() ?? null, [...r.headers].filter(([k]) => k !== "date").map(([k]) => k).sort()]; },
  bodyTwice: async (e) => { const r = await fetch(e + "/json"); await r.json(); return fails(r.text()); },
  clone: async (e) => { const r = await fetch(e + "/json"); const c = r.clone(); return [await r.text(), await c.text()]; },
  noContent: async (_, site) => { const r = await fetch(site + "/runtime/empty"); return [r.status, r.body === null, await r.text()]; },
  binary: async (_, site) => [...new Uint8Array(await (await fetch(site + "/bytes")).arrayBuffer())],
  big: async (_, site) => (await (await fetch(site + "/runtime/big?n=3000000")).arrayBuffer()).byteLength,
};
export const run = action({
  args: { kind: v.string(), echo: v.string() },
  handler: async (_, { kind, echo }) => cases[kind](echo, process.env.CONVEX_SITE_URL!),
});
export const kinds = action({ args: {}, handler: async () => Object.keys(cases) });
