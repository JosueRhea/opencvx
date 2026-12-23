// Helpers of the runtime scenarios: run small expressions and describe what came out exactly.
export const hex = (b: any): string =>
  [...(b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength))].map((x: number) => x.toString(16).padStart(2, "0")).join("");
export const bytes = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((x) => parseInt(x, 16)));

// Text that tells apart what JSON would merge: undefined, -0, NaN, bigint, bytes, class names.
export const show = (v: any, depth = 0): string => {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "symbol" || typeof v === "boolean") return String(v);
  if (typeof v === "function") return `fn ${v.name}/${v.length}`;
  if (depth > 4) return "...";
  if (v instanceof ArrayBuffer) return `buffer:${hex(v)}`;
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}:${hex(v)}`;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (Array.isArray(v)) return `[${v.map((x) => show(x, depth + 1)).join(", ")}]`;
  if (v instanceof Map) return `Map${show([...v], depth + 1)}`;
  if (v instanceof Set) return `Set${show([...v], depth + 1)}`;
  if (v instanceof Date) return `Date:${v.getTime()}`;
  const name = Object.getPrototypeOf(v)?.constructor?.name;
  // A leading underscore marks the internals of one implementation.
  const body = Object.keys(v).filter((k) => !k.startsWith("_")).map((k) => `${k}: ${show(v[k], depth + 1)}`).join(", ");
  return `${name === "Object" ? "" : name + " "}{${body}}`;
};

export type Probes = Record<string, () => any>;

export const run = async (probes: Probes, names?: string[]) => {
  const out: Record<string, string> = {};
  for (const k of names ?? Object.keys(probes)) {
    try {
      out[k] = show(await probes[k]());
    } catch (e: any) {
      out[k] = `throws ${e instanceof Error ? e.constructor.name + " " : ""}${e?.name}: ${e?.message}${e?.code !== undefined ? ` (${e.code})` : ""}`;
    }
  }
  return out;
};
