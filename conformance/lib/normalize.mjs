// Replaces what may legitimately differ between two correct backends (IDs, clocks, opaque
// cursors, ports) with stable names. The same ID gets the same name everywhere in a transcript,
// so identity and ordering are still compared.
export const helpers = new Map(); // where the servers of the scenarios themselves listen: "host:port" -> name
export function makeNormalizer(target) {
  const names = new Map();
  const name = (kind, raw) => {
    const k = kind + raw;
    if (!names.has(k)) names.set(k, `<${kind}${[...names.keys()].filter((x) => x.startsWith(kind)).length + 1}>`);
    return names.get(k);
  };
  const hosts = [
    [target.siteUrl, "<site>"],
    [target.url, "<url>"],
    [target.directUrl, "<url>"],
  ].filter(([h]) => h);
  const text = (s) => {
    for (const [h, n] of [...hosts, ...helpers]) s = s.replaceAll(h, n);
    return s
      .replace(/\b1[6-9]\d{11}(\.\d+)?\b/g, "<time>")
      .replace(/\[Request ID: [0-9a-f]+\]/g, "[Request ID: <req>]")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (m) => name("uuid", m))
      .replace(/\b[0-9a-hjkmnp-tv-z]{31,37}\b/g, (m) => (/\d/.test(m) && /[a-z]/.test(m) ? name("id", m) : m));
  };
  const walk = (v, key) => {
    if (typeof v === "bigint") return `<bigint ${v}>`;
    if (v === undefined) return "<undefined>";
    if (typeof v === "string") {
      if (/^(continueCursor|splitCursor|cursor|journal)$/.test(key ?? "") && v.length > 8) return "<cursor>";
      return text(v);
    }
    if (typeof v === "number") {
      if (/^(_creationTime|scheduledTime|completedTime|now|ts|startedTs|completedTs)$/.test(key ?? "") && v > 1e11) return "<time>";
      return v;
    }
    if (v instanceof ArrayBuffer) return `<bytes ${Buffer.from(v).toString("hex")}>`;
    // Syscall trace lines are for coverage, not part of the application's own output.
    if (Array.isArray(v)) return v.filter((x) => typeof x !== "string" || !x.includes("@@syscall ")).map((x) => walk(x));
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[text(k)] = walk(v[k], k);
      return out;
    }
    return v;
  };
  return walk;
}

// First few differences, as `path: reference -> candidate`.
export function diff(a, b, at = "", out = []) {
  if (out.length > 40) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], at ? `${at}.${k}` : k, out);
  } else if (!Object.is(a, b)) {
    out.push({ at, oracle: a, got: b });
  }
  return out;
}
