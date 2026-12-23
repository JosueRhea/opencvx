import "./trace";
import { query, action } from "./_generated/server";

const attempt = (f: () => any) => { try { const r = f(); if (r?.catch) { r.catch(() => {}); return "a promise"; } return typeof r; } catch (e: any) { return `${e?.name}: ${e?.message}`; } };
// Evaluated while the module is imported, where most things are not allowed.
const atImport: any = {
  url: attempt(() => new URL("http://a").href),
  text: attempt(() => new TextEncoder().encode("a")),
  env: attempt(() => process.env.CONVEX_CLOUD_URL),
  noEnv: attempt(() => process.env.NOT_SET),
  crypto: attempt(() => crypto.randomUUID()),
  now: attempt(() => performance.now()),
  db: attempt(() => (globalThis as any).Convex.syscall("1.0/queryStreamNext", "{}")),
};
const [day, random, uuid] = [Date.now(), Math.random(), crypto.randomUUID()];
const values = crypto.getRandomValues(new Uint8Array(8)).join();
let calls = 0;
let late: any = "pending";
const rejections: any = {};
for (const [k, f] of Object.entries({ fetch: () => fetch("http://127.0.0.1:1"), digest: () => crypto.subtle.digest("SHA-256", new Uint8Array(1)), plain: () => Promise.resolve(1) }))
  try { void (f() as any).then((r: any) => (rejections[k] = typeof r), (e: any) => (rejections[k] = `${e?.name}: ${e?.message}`)); } catch (e: any) { rejections[k] = `sync ${e?.name}: ${e?.message}`; }
void Promise.resolve().then(() => (late = "ran"));

const seenNow = () => ({ atImport, rejections, late, calls: ++calls, importedBeforeNow: day <= Date.now(), types: [typeof day, random >= 0 && random < 1, uuid.length] });
export const q = query({ args: {}, handler: seenNow });
export const act = action({ args: {}, handler: seenNow });
// The clock and seed of an import are fixed, so every run sees the same values.
const fixed = () => [day, random, uuid, values];
export const fixedQ = query({ args: {}, handler: fixed });
export const fixedA = action({ args: {}, handler: fixed });
export const meta = query({ args: {}, handler: () => { try { return typeof (import.meta as any).url; } catch (e: any) { return `${e?.name}: ${e?.message}`; } } });
export const leak = query({ args: {}, handler: () => { const g = globalThis as any; const had = [g.leaked, (Array.prototype as any).leaked, (Object as any).leaked]; g.leaked = 1; (Array.prototype as any).leaked = 1; (Object as any).leaked = 1; return had.map((x) => x ?? null); } });
export const env = query({ args: {}, handler: () => ({ keys: Object.keys(process.env), unset: process.env.NOPE ?? null, has: "NOPE" in process.env, url: typeof process.env.CONVEX_CLOUD_URL }) });
export const clock = query({ args: {}, handler: () => { const a = [Date.now(), performance.now(), new Date().getTime()]; for (let i = 0; i < 1e6; i++); const b = [Date.now(), performance.now(), new Date().getTime()]; return [a.join() === b.join(), a[0] === a[2], Math.abs(a[0] - Date.UTC(2026, 0)) > 0, new Date(0).toString(), Date().slice(-32)]; } });
