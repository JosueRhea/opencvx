// Who the caller is, seen from every kind of function, and the tokens a function can ask for.
import "./trace";
import { signJwt } from "convex/server";
import { v } from "convex/values";
import { api } from "./_generated/api";
import { action, httpAction, internalQuery, mutation, query } from "./_generated/server";
declare const Convex: any;

// The text as well: it shows the order of the fields, which transcripts otherwise sort.
const seen = async (ctx: any) => {
  const who = await ctx.auth.getUserIdentity();
  return { who, text: JSON.stringify(who) };
};
export const who = query({ args: {}, handler: seen });
export const whoM = mutation({ args: {}, handler: seen });
export const whoA = action({
  args: {},
  handler: async (ctx): Promise<any> => ({ own: (await seen(ctx)).who, query: (await ctx.runQuery(api.auth.who, {})).who, mutation: (await ctx.runMutation(api.auth.whoM, {})).who }),
});
export const hidden = internalQuery({ args: {}, handler: async () => "hidden" });

// One that looks at the identity only sometimes, one that never does.
export const maybe = query({
  args: { look: v.boolean(), salt: v.string() },
  handler: async (ctx, { look }) => (look ? ((await ctx.auth.getUserIdentity())?.subject ?? null) : "did not look"),
});
export const nested = query({ args: { salt: v.string() }, handler: async (ctx, { salt }): Promise<any> => ({ inner: await ctx.runQuery(api.auth.maybe, { look: true, salt }) }) });

export const signM = mutation({ args: { options: v.any() }, handler: async (ctx, { options }) => await (ctx.auth as any).signJwt(options) });
export const signA = action({ args: { options: v.any() }, handler: async (_, { options }) => await signJwt(options) });
export const signQ = query({ args: { options: v.any() }, handler: async (_, { options }) => await signJwt(options) });

// Syscalls that no function of the package makes in every kind of function.
const raw = async (_: any, { op, args, sync }: { op: string; args: any; sync?: boolean }) => (sync ? JSON.parse(Convex.syscall(op, JSON.stringify(args))) : JSON.parse(await Convex.asyncSyscall(op, JSON.stringify(args))));
const rawArgs = { op: v.string(), args: v.any(), sync: v.optional(v.boolean()) };
export const rawQ = query({ args: rawArgs, handler: raw });
export const rawM = mutation({ args: rawArgs, handler: raw });
export const rawA = action({ args: rawArgs, handler: raw });

export const whoHttp = httpAction(async (ctx) => {
  const own = await ctx.auth.getUserIdentity();
  return Response.json({ own, query: (await ctx.runQuery(api.auth.who, {})).who });
});
export const quietHttp = httpAction(async () => new Response("did not look"));
export const innerHttp = httpAction(async (ctx) => Response.json({ query: (await ctx.runQuery(api.auth.who, {})).who, mutation: (await ctx.runMutation(api.auth.whoM, {})).who }));
