"use strict";
import "./trace";
import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";
import { run, hex, bytes, show, type Probes } from "./runtimeProbe";

const S: any = crypto.subtle;
const enc = (s: string) => new TextEncoder().encode(s);
const tryIt = async (f: () => any) => { try { return show(await f()); } catch (e: any) { return `${e?.name}: ${e?.message}`; } };
const all = async (fs: (() => any)[]) => { const out = []; for (const f of fs) out.push(await tryIt(f)); return out; };
const describe = (k: any) => [k.type, k.extractable, k.usages, show(k.algorithm)];
const pair = async (alg: any, uses: string[], ex = true) => S.generateKey(alg, ex, uses);
const msg = enc("message");

const P256 = {
  jwk: { kty: "EC", crv: "P-256", x: "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4", y: "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM", d: "870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE" },
};

const probes: Probes = {
  shape: () => [Object.getOwnPropertyNames(Object.getPrototypeOf(crypto)).sort().join(" "), Object.getOwnPropertyNames(Object.getPrototypeOf(S)).filter((k) => !k.startsWith("_")).sort().join(" "), String(crypto), String(S), crypto instanceof (globalThis as any).Crypto],
  random: () => { const a = new Uint32Array(4); return [crypto.getRandomValues(a) === a, a.some((x) => x), crypto.randomUUID().length]; },
  randomBad: () => all([() => crypto.getRandomValues(new Float32Array(1) as any), () => crypto.getRandomValues(new Uint8Array(65537)), () => crypto.getRandomValues("x" as any), () => crypto.getRandomValues(new Uint8Array(0)).length, () => crypto.getRandomValues(new DataView(new ArrayBuffer(1)) as any), () => (crypto as any).getRandomValues(), () => crypto.getRandomValues(new BigInt64Array(1)).length]),
  digest: async () => { const out: any[] = []; for (const h of ["SHA-1", "SHA-256", "sha-384", "SHA-512"]) out.push(hex(await S.digest(h, msg))); out.push(hex(await S.digest({ name: "SHA-256" }, msg.buffer)), hex(await S.digest("SHA-256", new DataView(msg.buffer, 1, 2)))); return out; },
  digestBad: () => all([() => S.digest("MD5", msg), () => S.digest("nope", msg), () => S.digest(5, msg), () => S.digest({}, msg), () => S.digest("SHA-256"), () => S.digest("SHA-256", "text"), () => S.digest(), () => S.digest("SHA3-256", msg)]),
  hmac: async () => {
    const out: any[] = [];
    for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      const k = await S.importKey("raw", enc("key"), { name: "HMAC", hash }, true, ["sign", "verify"]);
      const sig = await S.sign("HMAC", k, msg);
      out.push(describe(k), hex(sig), await S.verify("HMAC", k, sig, msg), await S.verify("HMAC", k, sig, enc("other")), hex(await S.exportKey("raw", k)), await S.exportKey("jwk", k));
    }
    return out;
  },
  hmacGenerate: async () => { const k = await S.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]); const j = await S.generateKey({ name: "HMAC", hash: "SHA-512", length: 256 }, true, ["sign"]); return [describe(k), (await S.exportKey("raw", k)).byteLength, (await S.exportKey("raw", j)).byteLength]; },
  hmacJwk: async () => { const k = await S.importKey("jwk", { kty: "oct", k: "a2V5", alg: "HS256" }, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]); return hex(await S.sign("HMAC", k, msg)); },
  hmacBad: () => all([
    () => S.importKey("raw", enc("key"), "HMAC", true, ["sign"]),
    () => S.importKey("raw", enc("key"), { name: "HMAC", hash: "MD5" }, true, ["sign"]),
    () => S.importKey("raw", new Uint8Array(0), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
    () => S.importKey("raw", enc("key"), { name: "HMAC", hash: "SHA-256" }, true, []),
    () => S.importKey("raw", enc("key"), { name: "HMAC", hash: "SHA-256" }, true, ["encrypt"]),
    () => S.importKey("raw", enc("key"), { name: "HMAC", hash: "SHA-256" }, true, ["bogus"]),
    () => S.importKey("spki", enc("key"), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
    () => S.importKey("weird", enc("key"), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
    () => S.importKey("raw", "text", { name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
    () => S.importKey("jwk", { kty: "RSA" }, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
    () => S.importKey("raw", enc("key"), { name: "Nope" }, true, ["sign"]),
    () => S.importKey("raw"),
  ]),
  keyMisuse: async () => {
    const k = await S.importKey("raw", enc("key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return all([() => S.verify("HMAC", k, new Uint8Array(32), msg), () => S.exportKey("raw", k), () => S.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, k, msg), () => S.sign("HMAC", {}, msg), () => S.sign("ECDSA", k, msg), () => S.sign("nope", k, msg), () => S.sign("HMAC", k), () => String(k), () => { (k as any).type = "x"; return k.type; }, () => new CryptoKey()]);
  },
  aesGcm: async () => {
    const k = await S.importKey("raw", bytes("000102030405060708090a0b0c0d0e0f"), "AES-GCM", true, ["encrypt", "decrypt"]);
    const iv = bytes("000102030405060708090a0b");
    const c = await S.encrypt({ name: "AES-GCM", iv }, k, msg);
    const d = await S.encrypt({ name: "AES-GCM", iv, additionalData: enc("aad"), tagLength: 96 }, k, msg);
    const bad = new Uint8Array(c.slice(0)); bad[0] ^= 1;
    return [describe(k), hex(c), hex(d), hex(await S.decrypt({ name: "AES-GCM", iv }, k, c)), hex(await S.decrypt({ name: "AES-GCM", iv, additionalData: enc("aad"), tagLength: 96 }, k, d)), await all([() => S.decrypt({ name: "AES-GCM", iv }, k, bad), () => S.decrypt({ name: "AES-GCM", iv }, k, new Uint8Array(3)), () => S.encrypt({ name: "AES-GCM" }, k, msg), () => S.encrypt({ name: "AES-GCM", iv, tagLength: 5 }, k, msg), () => S.encrypt({ name: "AES-GCM", iv: new Uint8Array(16) }, k, msg), () => S.encrypt({ name: "AES-GCM", iv: new Uint8Array(0) }, k, msg)]), await S.exportKey("jwk", k)];
  },
  aesCbcCtr: async () => {
    const out: any[] = [];
    const iv = bytes("0f0e0d0c0b0a09080706050403020100");
    for (const len of [128, 192, 256]) {
      const raw = new Uint8Array(len / 8).fill(7);
      const k = await S.importKey("raw", raw, { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
      const c = await S.encrypt({ name: "AES-CBC", iv }, k, msg);
      const k2 = await S.importKey("raw", raw, { name: "AES-CTR" }, false, ["encrypt", "decrypt"]);
      const d = await S.encrypt({ name: "AES-CTR", counter: iv, length: 64 }, k2, msg);
      out.push(describe(k), hex(c.slice(0, 8)), hex(c.slice(8)), hex(await S.decrypt({ name: "AES-CBC", iv }, k, c)), hex(d), hex(await S.decrypt({ name: "AES-CTR", counter: iv, length: 64 }, k2, d)));
      if (len === 128) out.push(await all([() => S.decrypt({ name: "AES-CBC", iv }, k, new Uint8Array(16)), () => S.decrypt({ name: "AES-CBC", iv }, k, new Uint8Array(5)), () => S.encrypt({ name: "AES-CBC", iv: new Uint8Array(4) }, k, msg), () => S.encrypt({ name: "AES-CTR", counter: new Uint8Array(3), length: 64 }, k2, msg), () => S.encrypt({ name: "AES-CTR", counter: iv, length: 0 }, k2, msg), () => S.encrypt({ name: "AES-CTR", counter: iv, length: 129 }, k2, msg)]));
    }
    return out;
  },
  aesBad: () => all([() => S.importKey("raw", new Uint8Array(5), "AES-GCM", true, ["encrypt"]), () => S.importKey("raw", new Uint8Array(16), "AES-GCM", true, ["sign"]), () => S.generateKey({ name: "AES-GCM", length: 100 }, true, ["encrypt"]), () => S.generateKey({ name: "AES-GCM" }, true, ["encrypt"]), () => S.generateKey({ name: "AES-GCM", length: 256 }, true, [])]),
  aesGenerate: async () => { const k = await S.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]); return [describe(k), (await S.exportKey("raw", k)).byteLength]; },
  derive: async () => {
    const p = await S.importKey("raw", enc("password"), "PBKDF2", false, ["deriveBits", "deriveKey"]);
    const h = await S.importKey("raw", enc("secret"), "HKDF", false, ["deriveBits", "deriveKey"]);
    const pb = { name: "PBKDF2", salt: enc("salt"), iterations: 1000, hash: "SHA-256" };
    const hk = { name: "HKDF", salt: enc("salt"), info: enc("info"), hash: "SHA-512" };
    const dk = await S.deriveKey(pb, p, { name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const dh = await S.deriveKey(hk, h, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    return [describe(p), describe(h), hex(await S.deriveBits(pb, p, 256)), hex(await S.deriveBits(hk, h, 512)), describe(dk), hex(await S.exportKey("raw", dk)), describe(dh), hex(await S.exportKey("raw", dh)),
      await all([() => S.deriveBits(pb, p, 7), () => S.deriveBits(pb, p, 0), () => S.deriveBits(pb, p), () => S.deriveBits({ ...pb, iterations: 0 }, p, 256), () => S.deriveBits({ name: "PBKDF2" }, p, 256), () => S.deriveBits(hk, p, 256), () => S.deriveBits(hk, h, 8 * 64 * 256), () => S.importKey("raw", enc("p"), "PBKDF2", true, ["deriveBits"]), () => S.importKey("raw", enc("p"), "HKDF", false, ["sign"])])];
  },
  ecJwk: async () => {
    const { d, ...pub } = P256.jwk;
    const priv = await S.importKey("jwk", P256.jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const pubk = await S.importKey("jwk", pub, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    const sig = await S.sign({ name: "ECDSA", hash: "SHA-256" }, priv, msg);
    return [describe(priv), describe(pubk), sig.byteLength, await S.verify({ name: "ECDSA", hash: "SHA-256" }, pubk, sig, msg), await S.verify({ name: "ECDSA", hash: "SHA-256" }, pubk, sig, enc("no")), await S.verify({ name: "ECDSA", hash: "SHA-256" }, pubk, new Uint8Array(3), msg), await S.exportKey("jwk", priv), await S.exportKey("jwk", pubk), hex(await S.exportKey("raw", pubk)), hex(await S.exportKey("spki", pubk)), hex(await S.exportKey("pkcs8", priv))];
  },
  ecCurves: async () => {
    const out: any[] = [];
    for (const namedCurve of ["P-256", "P-384", "P-521"]) {
      out.push(await tryIt(async () => {
        const { publicKey, privateKey } = await pair({ name: "ECDSA", namedCurve }, ["sign", "verify"]);
        const sig = await S.sign({ name: "ECDSA", hash: "SHA-384" }, privateKey, msg);
        const back = await S.importKey("pkcs8", await S.exportKey("pkcs8", privateKey), { name: "ECDSA", namedCurve }, false, ["sign"]);
        const pub = await S.importKey("raw", await S.exportKey("raw", publicKey), { name: "ECDSA", namedCurve }, true, ["verify"]);
        const spki = await S.importKey("spki", await S.exportKey("spki", publicKey), { name: "ECDSA", namedCurve }, true, ["verify"]);
        const sig2 = await S.sign({ name: "ECDSA", hash: "SHA-256" }, back, msg);
        return [describe(publicKey), describe(privateKey), sig.byteLength, await S.verify({ name: "ECDSA", hash: "SHA-384" }, publicKey, sig, msg), await S.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig2, msg), await S.verify({ name: "ECDSA", hash: "SHA-256" }, spki, sig2, msg)];
      }));
    }
    return out;
  },
  ecBad: () => all([() => pair({ name: "ECDSA", namedCurve: "P-111" }, ["sign"]), () => pair({ name: "ECDSA" }, ["sign"]), () => pair({ name: "ECDSA", namedCurve: "P-256" }, []), () => pair({ name: "ECDSA", namedCurve: "P-256" }, ["encrypt"]), () => S.importKey("raw", new Uint8Array(3), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]), () => S.importKey("jwk", { ...P256.jwk, crv: "P-384" }, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]), () => S.importKey("jwk", { kty: "EC" }, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]), () => S.importKey("pkcs8", new Uint8Array(3), { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]), () => S.importKey("jwk", P256.jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"])]),
  ecdh: async () => {
    const out: any[] = [];
    for (const alg of [{ name: "ECDH", namedCurve: "P-256" }, { name: "ECDH", namedCurve: "P-384" }, { name: "X25519" }] as any[])
      out.push(await tryIt(async () => {
        const a = await pair(alg, ["deriveBits", "deriveKey"]), b = await pair(alg, ["deriveBits"]);
        const x = await S.deriveBits({ name: alg.name, public: b.publicKey }, a.privateKey, 256), y = await S.deriveBits({ name: alg.name, public: a.publicKey }, b.privateKey, 256);
        const k = await S.deriveKey({ name: alg.name, public: b.publicKey }, a.privateKey, { name: "AES-GCM", length: 128 }, true, ["encrypt"]);
        const full = await S.deriveBits({ name: alg.name, public: b.publicKey }, a.privateKey, null);
        return [hex(x) === hex(y), describe(a.publicKey), describe(a.privateKey), describe(k), full.byteLength, await all([() => S.deriveBits({ name: alg.name, public: b.publicKey }, a.privateKey, 1024), () => S.deriveBits({ name: alg.name }, a.privateKey, 256), () => S.deriveBits({ name: alg.name, public: a.privateKey }, a.privateKey, 256)])];
      }));
    return out;
  },
  ed25519: async () => {
    const priv = await S.importKey("pkcs8", bytes("302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"), "Ed25519", true, ["sign"]);
    const pub = await S.importKey("raw", bytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"), { name: "Ed25519" }, true, ["verify"]);
    const sig = await S.sign("Ed25519", priv, new Uint8Array(0));
    const g = await pair("Ed25519", ["sign", "verify"]);
    return [describe(priv), describe(pub), hex(sig), await S.verify("Ed25519", pub, sig, new Uint8Array(0)), await S.verify("Ed25519", pub, sig, msg), await S.exportKey("jwk", priv), await S.exportKey("jwk", pub), hex(await S.exportKey("spki", pub)), hex(await S.exportKey("pkcs8", priv)), describe(g.publicKey)];
  },
  rsa: async () => {
    const out: any[] = [];
    for (const [name, sign, extra] of [["RSASSA-PKCS1-v1_5", true, {}], ["RSA-PSS", true, { saltLength: 32 }], ["RSA-OAEP", false, { label: enc("l") }]] as any[]) {
      const { publicKey, privateKey } = await pair({ name, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, sign ? ["sign", "verify"] : ["encrypt", "decrypt"]);
      out.push(describe(publicKey), describe(privateKey));
      const uses = sign ? [["sign"], ["verify"]] : [["decrypt"], ["encrypt"]];
      const priv = await S.importKey("jwk", await S.exportKey("jwk", privateKey), { name, hash: "SHA-256" }, true, uses[0]);
      const pub = await S.importKey("spki", await S.exportKey("spki", publicKey), { name, hash: "SHA-256" }, true, uses[1]);
      const priv2 = await S.importKey("pkcs8", await S.exportKey("pkcs8", privateKey), { name, hash: "SHA-256" }, true, uses[0]);
      if (sign) { const sig = await S.sign({ name, ...extra }, priv, msg); out.push(sig.byteLength, await S.verify({ name, ...extra }, pub, sig, msg), await S.verify({ name, ...extra }, pub, await S.sign({ name, ...extra }, priv2, msg), msg), await S.verify({ name, ...extra }, pub, sig, enc("x"))); }
      else { const c = await S.encrypt({ name, ...extra }, pub, msg); out.push(c.byteLength, hex(await S.decrypt({ name, ...extra }, priv, c)), await tryIt(() => S.decrypt({ name }, priv, c)), await tryIt(() => S.encrypt({ name }, pub, new Uint8Array(300)))); }
      const j = await S.exportKey("jwk", publicKey); out.push([Object.keys(j).sort(), j.kty, j.alg, j.e, j.key_ops, j.ext]);
    }
    return out;
  },
  rsaBad: () => all([() => pair({ name: "RSA-PSS", modulusLength: 100, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, ["sign"]), () => pair({ name: "RSA-PSS", modulusLength: 2048, publicExponent: new Uint8Array([2]), hash: "SHA-256" }, ["sign"]), () => pair({ name: "RSA-PSS" }, ["sign"]), () => S.importKey("spki", new Uint8Array(4), { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]), () => S.importKey("raw", new Uint8Array(4), { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]), () => S.importKey("jwk", { kty: "RSA", n: "AQ" }, { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"])]),
  mlKem: async () => {
    const out: any[] = [];
    for (const name of ["ML-KEM-512", "ML-KEM-768", "ML-KEM-1024"])
      out.push(await tryIt(async () => {
        const { publicKey, privateKey } = await S.generateKey({ name }, true, ["encapsulateBits", "decapsulateBits", "encapsulateKey", "decapsulateKey"]);
        const e = await S.encapsulateBits({ name }, publicKey);
        const d = await S.decapsulateBits({ name }, privateKey, e.ciphertext);
        const raw = await S.exportKey("raw-public", publicKey), seed = await S.exportKey("raw-seed", privateKey);
        return [describe(publicKey), describe(privateKey), e.ciphertext.byteLength, hex(d) === hex(e.sharedKey), raw.byteLength, seed.byteLength];
      }));
    return out;
  },
  mlDsa: async () => {
    const out: any[] = [];
    for (const name of ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"])
      out.push(await tryIt(async () => {
        const { publicKey, privateKey } = await S.generateKey({ name }, true, ["sign", "verify"]);
        const sig = await S.sign({ name }, privateKey, msg);
        return [describe(publicKey), sig.byteLength, await S.verify({ name }, publicKey, sig, msg), await S.verify({ name, context: enc("c") }, publicKey, sig, msg), (await S.exportKey("raw-public", publicKey)).byteLength, (await S.exportKey("raw-seed", privateKey)).byteLength];
      }));
    return out;
  },
  thisCheck: () => all([() => S.digest.call({}, "SHA-256", msg), () => (0, crypto.randomUUID as any)()]),
};
const args = { names: v.optional(v.array(v.string())) };
export const q = query({ args, handler: (_, a) => run(probes, a.names) });
export const m = mutation({ args, handler: (_, a) => run(probes, a.names) });
export const act = action({ args, handler: (_, a) => run(probes, a.names) });
export const repeat = query({ args: {}, handler: () => [Math.random(), crypto.randomUUID()] });
export const repeatM = mutation({ args: {}, handler: () => [Math.random(), crypto.randomUUID()] });
