import { httpAction } from "./_generated/server";

// Storage used from HTTP actions: store what comes in, serve what is there.
export function filesRoutes(http: any) {
  http.route({
    path: "/files/store",
    method: "POST",
    handler: httpAction(async (ctx, req) => {
      const id = await ctx.storage.store(await req.blob());
      return Response.json({ id, meta: await ctx.storage.getMetadata(id), url: await ctx.storage.getUrl(id) });
    }),
  });
  http.route({
    path: "/files/serve",
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      const blob = await ctx.storage.get(new URL(req.url).searchParams.get("id")!);
      return blob === null ? new Response("none", { status: 404 }) : new Response(blob);
    }),
  });
  http.route({
    path: "/files/link",
    method: "POST",
    handler: httpAction(async (ctx) => new Response(await ctx.storage.generateUploadUrl())),
  });
}
