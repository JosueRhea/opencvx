// HTTP actions that report what they were given and answer in every shape the wire has.
import { HttpRouter } from "convex/server";
import { httpAction } from "./_generated/server";

const what = httpAction(async (_, req) => {
  const headers = [...req.headers].filter(([k]) => k.startsWith("x-") && !k.startsWith("x-forwarded"));
  const body = await req.text();
  return Response.json({ url: req.url, method: req.method, headers, body: body.length < 100 ? body : body.length });
});

export function httpRoutes(http: HttpRouter) {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) http.route({ path: "/httpx/what", method, handler: what });
  http.route({ pathPrefix: "/httpx/any/", method: "GET", handler: what });
  http.route({ path: "/httpx/bad", method: "GET", handler: httpAction(async () => "text" as any) });
  http.route({ path: "/httpx/length", method: "GET", handler: httpAction(async () => new Response("four", { headers: { "content-length": "4", "x-a": "1" } })) });
  http.route({ path: "/httpx/status", method: "GET", handler: httpAction(async (_, req) => new Response(null, { status: +new URL(req.url).searchParams.get("s")! })) });
  http.route({
    path: "/httpx/cookies",
    method: "GET",
    handler: httpAction(async () => {
      const headers = new Headers({ "x-a": "1" });
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response("c", { headers });
    }),
  });
  http.route({
    path: "/httpx/slow",
    method: "GET",
    handler: httpAction(async () => new Response(new ReadableStream({
      async start(c) {
        for (const x of ["one ", "two ", "three"]) {
          c.enqueue(new TextEncoder().encode(x));
          await new Promise((r) => setTimeout(r, 20));
        }
        c.close();
      },
    }))),
  });
}
