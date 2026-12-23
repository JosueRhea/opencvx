import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { ConvexError } from "convex/values";

const text = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const param = (req: Request, k: string) => new URL(req.url).searchParams.get(k);
const parts = (list: string[], ms: number, end?: () => void) => new ReadableStream({ async pull(c) { const p = list.shift(); if (p === undefined) { if (end) end(); return c.close(); } if (ms) await wait(ms); c.enqueue(text(p)); } });

type Handler = Parameters<typeof httpAction>[0];
const errors: Record<string, () => any> = {
  convex: () => { throw new ConvexError({ code: 7 }); },
  number: () => { throw 5; },
  notResponse: () => "text",
  nothing: () => undefined,
  uncatchable: () => (new Request("http://a") as any).mode,
  never: () => new Promise(() => {}),
  rejection: () => { void Promise.reject(new Error("dangling")); return new Response("sent"); },
  badStatus: () => new Response("x", { status: 99 }),
};
async function status(_: any, req: Request) { return new Response("s", { status: Number(param(req, "s")), statusText: "Mine" }); }
async function failing(_: any, req: Request) { return errors[param(req, "kind")!](); }
export const routes: [string, string, Handler][] = [
  ["POST", "/runtime/inspect", async (_, req) => Response.json({ method: req.method, path: new URL(req.url).pathname, type: req.headers.get("content-type"), used: req.bodyUsed, hasBody: req.body !== null, body: await req.text(), after: req.bodyUsed, isRequest: req instanceof Request, signal: typeof req.signal })],
  ["GET", "/runtime/inspect", async (_, req) => Response.json({ hasBody: req.body !== null, body: await req.text(), url: req.url.replace(/^https?:\/\/[^/]+/, ""), x: req.headers.get("x-test") })],
  ["POST", "/runtime/form", async (_, req) => { const f = await req.formData(); const out: any[] = []; for (const [k, x] of f as any) out.push(typeof x === "string" ? [k, x] : [k, x.name, x.type, await x.text()]); return Response.json(out); }],
  ["POST", "/runtime/target", async (_, req) => Response.json({ m: "POST", body: await req.text(), x: req.headers.get("x-test"), auth: req.headers.get("authorization"), type: req.headers.get("content-type") })],
  ["PUT", "/runtime/target", async (_, req) => Response.json({ m: "PUT", body: await req.text() })],
  ["GET", "/runtime/target", async (_, req) => Response.json({ m: "GET", x: req.headers.get("x-test"), auth: req.headers.get("authorization"), type: req.headers.get("content-type"), length: req.headers.get("content-length") })],
  ...["POST", "PUT"].map((m): [string, string, Handler] => [m, "/runtime/to", async (_, req) => new Response(null, { status: Number(param(req, "status")), headers: { location: "/runtime/target" } })]),
  ["GET", "/runtime/loop", async () => new Response(null, { status: 302, headers: { location: "/runtime/loop" } })],
  ["GET", "/runtime/nowhere", async () => new Response("no location", { status: 302 })],
  ["GET", "/runtime/parts", async () => new Response(parts(["one ", "two ", "three"], 10), { headers: { "content-type": "text/plain" } })],
  ["GET", "/runtime/slow", async () => { await wait(200); return new Response("slow"); }],
  ["GET", "/runtime/headers", async (_, req) => Response.json([...req.headers].filter(([k]) => !["host", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-for", "forwarded", "traceparent"].includes(k)).map(([k, x]) => [k, k === "convex-request-id" ? x.length : x]).sort())],
  ["GET", "/runtime/cookies", async () => { const h = new Headers({ "x-one": "1" }); h.append("set-cookie", "a=1"); h.append("set-cookie", "b=2"); h.append("x-two", "a"); h.append("x-two", "b"); return new Response("ok", { headers: h }); }],
  ["GET", "/runtime/empty", async () => new Response(null, { status: 204 })],
  ["GET", "/runtime/big", async (_, req) => new Response(new Uint8Array(Number(param(req, "n"))))],
  ["GET", "/runtime/error", failing],
  ["GET", "/runtime/streamError", async () => new Response(parts(["begun "], 0, () => { throw new Error("mid stream"); }))],
  ["GET", "/runtime/status", status],
  ["GET", "/runtime/chain", async (ctx) => { const n = await ctx.runMutation(internal.runtimeCalls.add, { name: "runtimeHttp", by: 0 }); return Response.json([n, await ctx.runQuery(internal.runtimeCalls.whoami, {}), await ctx.runAction(internal.runtimeCalls.slowAction, { ms: 1, tag: "t" })]); }],
  ["GET", "/runtime/env", async (_, req) => Response.json([new URL(req.url).origin === process.env.CONVEX_SITE_URL])],
  ["POST", "/runtime/pipe", async (_, req) => new Response(req.body)],
  ["OPTIONS", "/runtime/inspect", async () => new Response(null, { status: 204, headers: { "access-control-allow-origin": "*" } })],
  ["GET", "/runtime/stringStream", async () => new Response(new ReadableStream({ start(c) { c.enqueue("text"); c.close(); } }))],
];
