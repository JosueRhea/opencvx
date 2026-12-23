import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api } from "./_generated/api";

const http = httpRouter();
http.route({ path: "/put", method: "POST", handler: httpAction(async (ctx, req) => { const { box, body } = await req.json(); return new Response(await ctx.runMutation(api.work.put, { box, body })); }) });
http.route({ path: "/list", method: "GET", handler: httpAction(async (ctx, req) => Response.json(await ctx.runQuery(api.work.list, { box: new URL(req.url).searchParams.get("box")! }))) });
http.route({ path: "/drip", method: "GET", handler: httpAction(async () => new Response(new ReadableStream({ async start(c) { for (let i = 0; i < 20; i++) { c.enqueue(new TextEncoder().encode(`${i} `)); await new Promise((r) => setTimeout(r, 100)); } c.close(); } }))) });
export default http;
