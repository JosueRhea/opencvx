// What a customer with bad intentions deploys.
import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";

const rsa = { name: "RSA-OAEP", modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
export const primes = action({
  args: { times: v.number() },
  handler: async (_, { times }) => {
    for (let i = 0; i < times; i++) await crypto.subtle.generateKey(rsa, true, ["encrypt", "decrypt"]);
    return times;
  },
});

/** Sends bodies to somebody who never reads them, and keeps nothing itself. */
export const flood = action({
  args: { url: v.string(), streams: v.number(), mb: v.number() },
  handler: async (_, { url, streams, mb }) => {
    for (let i = 0; i < streams; i++) {
      let sent = false;
      const body = new ReadableStream({ pull(c) { if (sent) return new Promise(() => {}); sent = true; c.enqueue(new Uint8Array(mb << 20)); } });
      void fetch(url, { method: "POST", body, duplex: "half" } as any).catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 3000));
    return "sent";
  },
});

export const slow = query({ args: { n: v.number(), ms: v.number() }, handler: async (_, { n, ms }) => { for (const end = performance.now() + 1e9, k = [0]; k[0] < ms * 100000; k[0]++) if (end < 0) return n; return n; } });
export const uploadUrl = mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() });
