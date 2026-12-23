import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";
import { httpRoutes } from "./httpx";
import { filesRoutes } from "./filesRoutes";
import { innerHttp as authInner, quietHttp as authQuiet, whoHttp as authWho } from "./auth";
import { routes as runtimeRoutes } from "./runtimeRoutes";
import { page as opsPage } from "./ops";

const http = httpRouter();
http.route({ path: "/hello", method: "GET", handler: httpAction(async (_, req) => new Response("hi " + new URL(req.url).searchParams.get("who"))) });
http.route({
  path: "/post",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const body = await req.text();
    const n = await ctx.runMutation(api.db.bump, { name: "http" });
    return new Response(JSON.stringify({ body, n, h: req.headers.get("x-test"), method: req.method }), {
      status: 202,
      headers: { "content-type": "application/json", "x-reply": "yes" },
    });
  }),
});
http.route({ pathPrefix: "/pre/", method: "GET", handler: httpAction(async (_, req) => new Response(new URL(req.url).pathname)) });
http.route({ path: "/throws", method: "GET", handler: httpAction(async () => { throw new Error("http boom"); }) });
http.route({ path: "/bytes", method: "GET", handler: httpAction(async () => new Response(new Uint8Array([0, 1, 255]), { headers: { "content-type": "application/octet-stream" } })) });
http.route({ path: "/redirect", method: "GET", handler: httpAction(async () => new Response(null, { status: 302, headers: { Location: "/hello?who=r" } })) });
http.route({
  path: "/stream",
  method: "GET",
  handler: httpAction(async () => new Response(new ReadableStream({ start(c) { for (const x of ["a", "b", "c"]) c.enqueue(new TextEncoder().encode(x)); c.close(); } }))),
});
httpRoutes(http);
filesRoutes(http);
for (const [method, path, handler] of runtimeRoutes) http.route({ path, method: method as any, handler: httpAction(handler) });
http.route({ path: "/auth/who", method: "GET", handler: authWho });
http.route({ path: "/auth/inner", method: "GET", handler: authInner });
http.route({ path: "/auth/quiet", method: "GET", handler: authQuiet });
http.route({ path: "/ops/page", method: "GET", handler: opsPage });
http.route({ pathPrefix: "/ops/under/", method: "POST", handler: opsPage });
export default http;
