// Keys that somebody made up must not keep a thread busy for longer than a function may run.
import { generateKeyPairSync } from "node:crypto";
import { startCluster, deploy } from "../lib/cluster.mjs";

const inverse = (a, m) => { let [r0, r1, s0, s1] = [m, a % m, 0n, 1n]; while (r1) { const q = r0 / r1; [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1]; } return ((s0 % m) + m) % m; };
const bytes = (x) => { const h = x.toString(16); return Buffer.from(h.length % 2 ? `0${h}` : h, "hex"); };
// Known primes, so that large keys cost nothing to make.
const mersenne = (a, b) => { const p = (1n << a) - 1n, q = (1n << b) - 1n, e = 65537n, d = inverse(e, (p - 1n) * (q - 1n)); return { n: p * q, e, d, p, q, dp: d % (p - 1n), dq: d % (q - 1n), qi: inverse(q, p) }; };
const jwk = (k) => ({ kty: "RSA", ...Object.fromEntries(Object.entries(k).map(([name, x]) => [name, bytes(x).toString("base64url")])) });
const tlv = (tag, body) => { const n = bytes(BigInt(body.length)); return Buffer.concat([Buffer.from([tag]), body.length < 128 ? n : Buffer.concat([Buffer.from([0x80 | n.length]), n]), body]); };
const int = (x) => { const b = bytes(x); return tlv(2, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b); };
const pkcs8 = (k) => tlv(0x30, Buffer.concat([int(0n), Buffer.from("300d06092a864886f70d0101010500", "hex"), tlv(4, tlv(0x30, Buffer.concat([int(0n), ...Object.values(k).map(int)])))]));

export default async (t) => {
  const c = await startCluster({ nodes: 1, workers: 1 });
  try {
    await deploy(c.url, c.keys.main);
    const ask = async (format, key) => {
      const t0 = Date.now();
      const r = await fetch(`${c.url}/api/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "hostile:rsa", format: "json", args: { format, key: format === "jwk" ? key : { $bytes: key.toString("base64") } } }) });
      const v = await r.json();
      return { ms: Date.now() - t0, said: v.value ?? v.errorMessage.split("\n")[1] };
    };
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const usual = [await ask("jwk", privateKey.export({ format: "jwk" })), await ask("pkcs8", privateKey.export({ format: "der", type: "pkcs8" }))];
    t.check("an ordinary key signs", usual.every((x) => x.said === 256), JSON.stringify(usual));
    const small = mersenne(1279n, 2203n), large = mersenne(9689n, 4423n);
    const made = [await ask("pkcs8", pkcs8(small)), await ask("jwk", jwk(large)), await ask("pkcs8", pkcs8(large))];
    t.check("a large key does not hold up its thread", made[0].said === 436 && made.every((x) => x.ms < 3000), JSON.stringify(made));
    const bad = [await ask("jwk", jwk({ ...small, dp: small.dp + 2n })), await ask("pkcs8", pkcs8({ ...small, dp: small.dp + (small.p - 1n << 2000000n) })), await ask("pkcs8", pkcs8({ ...small, n: small.n + 2n }))];
    t.check("numbers that do not belong together are no key", bad.every((x) => typeof x.said === "string" && !x.said.includes("timed out") && x.ms < 3000), JSON.stringify(bad));
  } finally { await c.stop(); }
};
