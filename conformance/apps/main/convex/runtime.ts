"use strict";
import "./trace";
import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";

const attempt = async (f: () => any) => {
  try {
    const r = await f();
    return r === undefined ? "undefined" : r;
  } catch (e: any) {
    return `${e?.name}: ${String(e?.message).split("\n")[0]}`;
  }
};
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as any)].map((x) => x.toString(16).padStart(2, "0")).join("");

const probes: Record<string, () => any> = {
  globals: () =>
    ["fetch", "Request", "Response", "Headers", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "Blob", "File", "FormData",
     "crypto", "structuredClone", "atob", "btoa", "setTimeout", "clearTimeout", "setInterval", "setImmediate", "queueMicrotask",
     "ReadableStream", "WritableStream", "TransformStream", "AbortController", "AbortSignal", "Event", "EventTarget", "DOMException",
     "performance", "WebAssembly", "process", "Buffer", "global", "window", "self", "Intl", "Temporal", "CustomEvent",
     "WeakRef", "FinalizationRegistry", "SharedArrayBuffer", "Atomics", "TextDecoderStream", "CompressionStream", "navigator"]
      .map((k) => `${k}:${typeof (globalThis as any)[k]}`),
  dateFixed: () => { const a = Date.now(); for (let i = 0; i < 1e6; i++); return Date.now() === a && new Date().getTime() === a; },
  randomRange: () => { const r = Math.random(); return r >= 0 && r < 1 && Math.random() !== r; },
  eval: () => (0, eval)("1+1"),
  newFunction: () => new Function("return 1")(),
  url: () => {
    const u = new URL("../x/./y?a=1&b=%20c#frag", "https://user:pw@Example.com:8443/base/dir/");
    u.searchParams.append("d", "é&");
    return [u.href, u.host, u.hostname, u.port, u.pathname, u.search, u.hash, u.origin, u.protocol, u.username, u.password];
  },
  urlDefaults: () => [new URL("http://a.com:80/").href, new URL("https://a.com").href, new URL("https://a.com/a b?q=ü").href],
  urlBad: () => new URL("not a url"),
  params: () => {
    const p = new URLSearchParams("a=1&a=2&b=x+y");
    p.set("c", "1 2");
    return [p.toString(), p.getAll("a"), p.get("b"), p.has("z"), [...p.keys()]];
  },
  text: () => [hex(new TextEncoder().encode("aé€😀")), new TextDecoder().decode(new Uint8Array([0xf0, 0x9f, 0x98, 0x80, 0xff]))],
  textFatal: () => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff])),
  base64: () => [btoa("hello\xff"), atob("aGk="), atob(" aG k= ")],
  base64Bad: () => btoa("é€"),
  clone: () => {
    const m: any = structuredClone({ d: new Date(5), m: new Map([[1, new Set([2])]]), a: new Uint8Array([1, 2]) });
    return [m.d.getTime(), [...m.m.get(1)], m.a instanceof Uint8Array];
  },
  cloneFn: () => structuredClone(() => 1),
  headers: () => {
    const h = new Headers({ "X-B": "2", "x-a": "1" });
    h.append("x-a", "3");
    return [[...h], h.get("X-A"), h.has("nope")];
  },
  request: async () => {
    const r = new Request("https://a.com/p", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "content-type": "application/json" } });
    return [r.method, r.url, r.headers.get("content-type"), await r.json(), r.bodyUsed];
  },
  response: async () => {
    const r = new Response("hi", { status: 201, headers: { a: "b" } });
    const c = r.clone();
    return [r.status, r.ok, await r.text(), await c.text(), Response.json({ z: 1 }).headers.get("content-type")];
  },
  blob: async () => {
    const b = new Blob(["ab", new Uint8Array([99])], { type: "text/plain" });
    return [b.size, b.type, await b.text(), await b.slice(1, 3).text()];
  },
  formData: () => { const f = new FormData(); f.append("a", "1"); f.append("a", "2"); return [f.getAll("a"), f.get("b")]; },
  stream: async () => {
    const s = new ReadableStream({ start(c) { c.enqueue("a"); c.enqueue("b"); c.close(); } });
    const out: any[] = [];
    for await (const x of s as any) out.push(x);
    return out;
  },
  transform: async () => {
    const t = new TransformStream({ transform(x: any, c: any) { c.enqueue(x * 2); } });
    const w = t.writable.getWriter();
    void w.write(21).then(() => w.close());
    const r = t.readable.getReader();
    return [await r.read(), await r.read()];
  },
  abort: () => { const a = new AbortController(); let n = 0; a.signal.addEventListener("abort", () => n++); a.abort(); return [a.signal.aborted, n, a.signal.reason?.name]; },
  uuid: () => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()),
  randomValues: () => { const a = crypto.getRandomValues(new Uint8Array(16)); return a.length === 16 && a.some((x) => x !== 0); },
  digest: async () => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc"))),
  hmac: async () => {
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("msg"));
    return [hex(sig), await crypto.subtle.verify("HMAC", k, sig, new TextEncoder().encode("msg"))];
  },
  setTimeout: () => new Promise((r) => setTimeout(() => r("fired"), 5)),
  fetch: () => fetch("http://127.0.0.1:1/"),
  intl: () => [new Intl.NumberFormat("en-US").format(1234567.891), new Date(0).toISOString(), (1234.5).toLocaleString("en-US")],
  dateLocal: () => new Date(0).getTimezoneOffset(),
  microtasks: async () => { const o: string[] = []; queueMicrotask(() => o.push("m")); await null; o.push("a"); await null; return o; },
  performanceNow: () => typeof performance.now(),
  event: () => { const t = new EventTarget(); let got = ""; t.addEventListener("x", (e) => (got = e.type)); t.dispatchEvent(new Event("x")); return got; },
};
const run = async (names?: string[]) => {
  const out: Record<string, any> = {};
  for (const k of names ?? Object.keys(probes)) out[k] = await attempt(probes[k]);
  return out;
};
export const names = query({ args: {}, handler: () => Object.keys(probes) });
export const inQuery = query({ args: { names: v.optional(v.array(v.string())) }, handler: (_, a) => run(a.names) });
export const inMutation = mutation({ args: { names: v.optional(v.array(v.string())) }, handler: (_, a) => run(a.names) });
export const inAction = action({ args: { names: v.optional(v.array(v.string())) }, handler: (_, a) => run(a.names) });

let leaked = 0;
export const moduleState = query({ args: {}, handler: () => ++leaked });
