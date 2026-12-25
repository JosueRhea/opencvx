// Who the caller is: tokens of OIDC and custom issuers over HTTP, HTTP actions and the sync
// protocol, admin keys, and the tokens a function can get. The issuers run in this process.
// Backends may keep an issuer's keys for minutes, so every case has its own URL.
// No token here has a time past the year 262142: the official backend dies of one, signed or not,
// nor a `kid` that names a secret (`oct`) key: it dies of that too.
import { constants, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import WebSocket from "ws";
import { helpers } from "../lib/normalize.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(10); } };
const b64 = (x) => Buffer.from(typeof x === "string" || Buffer.isBuffer(x) ? x : JSON.stringify(x)).toString("base64url");
const LATER = 4102444800;
const now = () => Math.floor(Date.now() / 1000);

// ---- Keys and tokens ---------------------------------------------------------------------------
// Made once in a checkout: the reference's answers that are on record speak of these keys.
const made = new URL("../.oracle/keys.json", import.meta.url), options = { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } };
const old = fs.existsSync(made) ? JSON.parse(fs.readFileSync(made, "utf8")) : [], fresh = [];
const pair = (type, more) => {
  const k = old[fresh.length] ?? generateKeyPairSync(type, { ...options, ...more });
  fresh.push(k);
  return { publicKey: createPublicKey(k.publicKey), privateKey: createPrivateKey(k.privateKey) };
};
const keys = {
  rsa: pair("rsa", { modulusLength: 2048 }), rsa2: pair("rsa", { modulusLength: 2048 }), small: pair("rsa", { modulusLength: 1024 }),
  p256: pair("ec", { namedCurve: "P-256" }), p384: pair("ec", { namedCurve: "P-384" }), ed: pair("ed25519", {}),
};
if (!old.length) { fs.mkdirSync(new URL(".", made), { recursive: true }); fs.writeFileSync(made, JSON.stringify(fresh), { mode: 0o600 }); }
const jwk = (name, more = {}) => ({ ...keys[name].publicKey.export({ format: "jwk" }), kid: name, use: "sig", ...more });
const algorithms = {
  RS256: (d, k) => sign("sha256", d, k), RS384: (d, k) => sign("sha384", d, k), RS512: (d, k) => sign("sha512", d, k),
  PS256: (d, k) => sign("sha256", d, { key: k, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }),
  ES256: (d, k) => sign("sha256", d, { key: k, dsaEncoding: "ieee-p1363" }), ES384: (d, k) => sign("sha384", d, { key: k, dsaEncoding: "ieee-p1363" }),
  EdDSA: (d, k) => sign(null, d, k),
};
// `claims` may be text, to write what no serializer would.
function token(alg, key, claims, header = {}) {
  const head = { alg, typ: "JWT", kid: key, ...header };
  const data = `${b64(head)}.${b64(claims)}`;
  return `${data}.${b64(algorithms[alg](Buffer.from(data), keys[key].privateKey))}`;
}
const flip = (jwt) => { const [h, p, s] = jwt.split("."); const b = Buffer.from(s, "base64url"); b[10] ^= 1; return [h, p, b64(b)].join("."); };

// ---- The issuers -------------------------------------------------------------------------------
const pages = new Map();
const hits = new Map();
let base;
async function issuers() {
  if (base) return base;
  base = new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
      const page = pages.get(req.url);
      if (typeof page === "function") return page(req, res);
      if (page === undefined) return res.writeHead(404).end("missing");
      res.setHeader("content-type", "application/json").end(typeof page === "string" ? page : JSON.stringify(page));
    });
    s.listen(0, "127.0.0.1", () => { s.unref(); helpers.set(`127.0.0.1:${s.address().port}`, "<issuers>"); resolve(`http://127.0.0.1:${s.address().port}`); });
  });
  return base;
}
const answer = (status, headers, body) => (_, res) => res.writeHead(status, headers).end(typeof body === "string" ? body : JSON.stringify(body));
const discovery = (issuer, more = {}) => ({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], ...more });

// Deploys the app with these providers, does the work and deploys the app as it was.
async function withProviders(t, providers, work) {
  const file = t.tmp("convex/auth.config.ts");
  const deploy = (label) => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
  t.write(file, `export default { providers: ${JSON.stringify(providers)} };`);
  try {
    await deploy("deploy the providers");
    await work();
  } finally {
    fs.rmSync(file, { force: true });
    await deploy("restore the app");
  }
}

const ask = async (t, authorization, path = "auth:who", more = {}, url = "/api/query") => {
  const r = await t.fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) }, body: JSON.stringify({ path, args: {}, format: "json", ...more }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
// Errors tell for how long a token is over or not yet valid.
const span = (s) => s.replace(/(expired|valid in) \d+/g, "$1 N");
const bearer = (t, jwt, ...more) => ask(t, `Bearer ${jwt}`, ...more);
const site = async (t, path, authorization) => {
  const r = await fetch(t.target.siteUrl + path, { headers: authorization ? { authorization } : {} });
  return { status: r.status, type: r.headers.get("content-type"), body: await r.text() };
};

// ---- The sync protocol, as much as is needed here ----------------------------------------------
async function open(t) {
  const ws = new WebSocket(t.target.url.replace("http", "ws") + "/api/1.52.0/sync");
  const c = { ws, got: [], closed: null, state: {}, errors: {}, set: 0, ident: 0, req: 0 };
  ws.on("message", (m) => {
    const j = JSON.parse(m);
    if (j.type === "Ping") return;
    for (const x of j.modifications ?? []) {
      delete c.state[x.queryId], delete c.errors[x.queryId];
      if (x.type === "QueryUpdated") c.state[x.queryId] = x.value;
      if (x.type === "QueryFailed") c.errors[x.queryId] = x.errorMessage;
    }
    c.got.push(j);
  });
  ws.on("close", (code, reason) => (c.closed ??= { code, reason: reason.toString() }));
  ws.on("error", () => {});
  await new Promise((r) => ws.on("open", r).on("close", r));
  c.send = (m) => ws.send(JSON.stringify(m));
  c.wait = (f, ms) => until(() => c.closed || f(), ms);
  c.query = async (...paths) => {
    c.send({ type: "ModifyQuerySet", baseVersion: c.set, newVersion: ++c.set, modifications: paths.map(([queryId, udfPath, args = {}]) => ({ type: "Add", queryId, udfPath, args: [args] })) });
    await c.wait(() => c.got.some((m) => m.endVersion?.querySet === c.set));
  };
  c.auth = async (x) => {
    c.send({ type: "Authenticate", baseVersion: c.ident++, ...x });
    await c.wait(() => c.got.some((m) => m.endVersion?.identity === c.ident));
  };
  c.user = (value) => c.auth({ tokenType: "User", value });
  c.call = async (type, udfPath, args = {}, ms) => {
    const requestId = c.req++;
    c.send({ type, requestId, udfPath, args: [args] });
    await c.wait(() => c.got.some((m) => m.requestId === requestId), ms);
    return c.got.find((m) => m.requestId === requestId);
  };
  c.close = () => ws.terminate();
  c.send({ type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: "InitialConnect", clientTs: Date.now() });
  return c;
}
const plain = (m) => { if (!m) return "nothing"; const { ts, clientClockSkew, serverTs, startVersion, endVersion, ...x } = m; return x; };
const errors = (c) => ({ got: c.got.filter((m) => m.type !== "Transition").map(plain), closed: c.closed });
const subject = (v) => (v && typeof v === "object" && "who" in v ? (v.who?.subject ?? null) : v);

export const scenarios = {
  // ---- Custom JWT providers --------------------------------------------------------------------
  async authCustom(t) {
    const at = await issuers();
    const iss = (n) => `${at}/custom/${n}`;
    const set = (n, ...ks) => (pages.set(`/custom/${n}/jwks`, { keys: ks }), `${iss(n)}/jwks`);
    const p = (n, algorithm, ks, more = {}) => ({ type: "customJwt", issuer: iss(n), jwks: set(n, ...ks), algorithm, applicationID: "app", ...more });
    const { alg, ...bare } = { ...jwk("rsa"), alg: 1 };
    delete bare.kid; delete bare.use;
    const providers = [
      p("rs", "RS256", [jwk("rsa"), jwk("rsa2"), jwk("small"), jwk("p256")]),
      p("es", "ES256", [jwk("p256"), jwk("p384"), jwk("rsa")]),
      p("es3", "ES384", [jwk("p384")]),
      p("noaud", "RS256", [jwk("rsa")], { applicationID: undefined }),
      p("slash", "RS256", [jwk("rsa")], { issuer: iss("slash") + "/" }),
      p("nokid", "RS256", [bare]),
      p("nokid2", "RS256", [bare, jwk("rsa2")]),
      p("algs", "RS256", [jwk("rsa", { alg: "RS256" }), { ...jwk("rsa2"), alg: "RS384" }]),
      p("use", "RS256", [jwk("rsa", { use: "enc" })]),
      p("twins", "RS256", [jwk("rsa2", { kid: "rsa" }), jwk("rsa")]),
      p("empty", "RS256", []),
      { type: "customJwt", issuer: "https://data.example", jwks: `data:text/plain;charset=utf-8;base64,${Buffer.from(JSON.stringify({ keys: [jwk("rsa")] })).toString("base64")}`, algorithm: "RS256" },
      { type: "customJwt", issuer: "https://plain-data.example", jwks: `data:,${encodeURIComponent(JSON.stringify({ keys: [jwk("rsa")] }))}`, algorithm: "RS256" },
      { type: "customJwt", issuer: "https://bad-data.example", jwks: "data:text/plain;base64,%%%", algorithm: "RS256" },
      { type: "customJwt", issuer: "bare.example.com", jwks: set("bare", jwk("rsa")), algorithm: "RS256" },
      p("both", "RS256", [jwk("rsa")], { applicationID: "first" }),
      p("both", "RS256", [jwk("rsa")], { applicationID: "second" }),
    ];
    const claims = (n, more = {}) => ({ iss: iss(n), sub: "ann", aud: "app", iat: 1700000000, exp: LATER, ...more });
    const good = claims("rs");
    const rs = (more, header) => token("RS256", "rsa", { ...good, ...more }, header);
    const without = (k) => { const c = { ...good }; delete c[k]; return token("RS256", "rsa", c); };
    await withProviders(t, providers, async () => {
      const tokens = {
        "RS256": rs(), "second key": token("RS256", "rsa2", good), "ES256": token("ES256", "p256", claims("es")), "ES384": token("ES384", "p384", claims("es3")),
        "1024 bit key": token("RS256", "small", good),
        "a signature that is wrong": flip(rs()), "an ES256 signature that is wrong": flip(token("ES256", "p256", claims("es"))),
        "kid of another key": rs({}, { kid: "rsa2" }), "kid of a key of another kind": rs({}, { kid: "p256" }), "unknown kid": rs({}, { kid: "nope" }), "no kid": rs({}, { kid: undefined }), "kid is a number": rs({}, { kid: 5 }), "kid with quotes": rs({}, { kid: "a'\"\n<b>" }),
        ...Object.fromEntries(["none", "HS256", "RS384", "RS512", "PS256", "ES256", "EdDSA", "rs256", "nope", 5, null].map((a) => [`header says ${a}`, rs({}, { alg: a })])),
        "signed with RS384": token("RS384", "rsa", good), "signed with RS512": token("RS512", "rsa", good), "signed with PS256": token("PS256", "rsa", good),
        "ES384 for an ES256 provider": token("ES384", "p384", claims("es")), "RS256 for an ES256 provider": token("RS256", "rsa", claims("es")),
        "none without a signature": `${b64({ alg: "none" })}.${b64(good)}.`, "no typ": rs({}, { typ: undefined }), "another typ": rs({}, { typ: "at+jwt" }), "cty": rs({}, { cty: "JWT" }), "crit": rs({}, { crit: ["exp"] }), "extra header": rs({}, { extra: 1 }), "jwk in the header": rs({}, { jwk: jwk("rsa") }),
        "two parts": rs().split(".").slice(0, 2).join("."), "four parts": rs() + ".x", "empty": "", "dots": "..", "payload is not JSON": `${b64({ alg: "RS256" })}.${b64("nope")}.x`, "payload is a list": token("RS256", "rsa", []), "payload is a number": token("RS256", "rsa", "5"), "header is not JSON": `${b64("nope")}.${b64(good)}.x`, "header is not base64": `%%.${b64(good)}.x`, "signature is not base64": rs().replace(/[^.]*$/, "%%"), "empty signature": rs().replace(/[^.]*$/, ""), "padded": rs() + "==", "standard base64": rs().split(".").map((x, i) => (i === 1 ? Buffer.from(JSON.stringify({ ...good, x: "???>>>" })).toString("base64") : x)).join("."),
        "spaces around": `  ${rs()}  `,
        "no issuer": without("iss"), "issuer is a number": rs({ iss: 5 }), "issuer with a slash": rs({ iss: good.iss + "/" }), "issuer with slashes": rs({ iss: good.iss + "///" }), "another issuer": rs({ iss: "https://nobody.example" }), "issuer in capitals": rs({ iss: good.iss.toUpperCase() }), "issuer without a scheme": rs({ iss: good.iss.slice(7) }), "empty issuer": rs({ iss: "" }),
        "provider with a slash": token("RS256", "rsa", claims("slash")), "both with a slash": token("RS256", "rsa", claims("slash", { iss: iss("slash") + "/" })),
        "bare issuer": token("RS256", "rsa", claims("rs", { iss: "bare.example.com" })), "bare issuer with a scheme": token("RS256", "rsa", claims("rs", { iss: "https://bare.example.com" })),
        "no audience": without("aud"), "another audience": rs({ aud: "other" }), "audiences": rs({ aud: ["other", "app"] }), "other audiences": rs({ aud: ["other", "x\"y"] }), "no audiences": rs({ aud: [] }), "audience is a number": rs({ aud: 5 }), "audience in capitals": rs({ aud: "APP" }),
        "audience nobody asked for": token("RS256", "rsa", claims("noaud", { aud: "whatever" })), "no audience is asked": token("RS256", "rsa", claims("noaud", { aud: undefined })),
        "first of two apps": token("RS256", "rsa", claims("both", { aud: "first" })), "second of two apps": token("RS256", "rsa", claims("both", { aud: "second" })),
        "no subject": without("sub"), "subject is a number": rs({ sub: 5 }), "empty subject": rs({ sub: "" }), "subject with a bar": rs({ sub: "a|b" }), "unicode": rs({ sub: "ünï✓", name: "Ω" }),
        "no exp": without("exp"), "no iat": without("iat"), "exp as text": rs({ exp: "4102444800" }), "exp with a fraction": rs({ exp: LATER + 0.5 }), "exp is negative": rs({ exp: -1 }), "exp is far away": rs({ exp: 8e12 }), "exp is zero": rs({ exp: 0 }),
        "nbf in the past": rs({ nbf: 5 }), "nbf in the future": rs({ nbf: LATER - 10 }), "iat in the future": rs({ iat: LATER - 10 }), "over and not yet valid": rs({ exp: 5, nbf: LATER }), "over and issued later": rs({ exp: 5, iat: LATER }), "over and without a subject": rs({ exp: 5, sub: undefined }), "over and for another app": rs({ exp: 5, aud: "x" }), "nbf as text": rs({ nbf: "5" }),
        "keys without kid, no kid": token("RS256", "rsa", claims("nokid"), { kid: undefined }), "keys without kid, kid": token("RS256", "rsa", claims("nokid")), "two keys, no kid": token("RS256", "rsa", claims("nokid2"), { kid: undefined }),
        "key names RS256": token("RS256", "rsa", claims("algs")), "key names another algorithm": token("RS256", "rsa2", claims("algs")), "key is for encryption": token("RS256", "rsa", claims("use")), "two keys share a kid": token("RS256", "rsa", claims("twins")), "two keys share a kid, the first signed": token("RS256", "rsa2", claims("twins"), { kid: "rsa" }), "no keys": token("RS256", "rsa", claims("empty")),
        "keys in a data URL": token("RS256", "rsa", claims("rs", { iss: "https://data.example" })), "keys in a plain data URL": token("RS256", "rsa", claims("rs", { iss: "https://plain-data.example" })), "broken data URL": token("RS256", "rsa", claims("rs", { iss: "https://bad-data.example" })),
        "same claim twice": token("RS256", "rsa", JSON.stringify({ ...good, role: "a" }).slice(0, -1) + ',"role":"b"}'), "subject twice": token("RS256", "rsa", JSON.stringify(good).slice(0, -1) + ',"sub":"bob"}'), "issuer twice": token("RS256", "rsa", JSON.stringify(good).slice(0, -1) + ',"iss":"https://nobody.example"}'), "alg twice": (() => { const d = `${b64('{"alg":"none","alg":"RS256","kid":"rsa"}')}.${b64(good)}`; return `${d}.${b64(algorithms.RS256(Buffer.from(d), keys.rsa.privateKey))}`; })(),
        "standard claims": rs({ name: "Ann", given_name: "A", family_name: "B", nickname: "n", preferred_username: "p", profile: "https://p", picture: "https://i", website: "https://w", email: "a@b.c", email_verified: true, gender: "f", birthdate: "2000-01-02", zoneinfo: "UTC", locale: "en", phone_number: "1", phone_number_verified: false, address: { formatted: "street", country: "C" }, updated_at: 1700000000 }),
        "custom claims": rs({ role: "admin", n: 1.5, big: 12345678901234567890, yes: true, nothing: null, list: [1, { a: "b" }, []], org: { id: "o", deep: { er: [1], x: {} } }, empty: {}, jti: "j", fva: [1, 2], azp: "z", "https://a.b/c": "url", "a.b": 1, camelCase: 2, issuer: "x", subject: "y", tokenIdentifier: "z" }),
        "a large token": rs({ big: "x".repeat(5000) }), "a very large token": rs({ big: "x".repeat(40000) }),
        "null claims": rs({ aud: "app", name: null, nbf: null, iat: null, jti: null }), "no exp but null": rs({ exp: null }), "null issuer": rs({ iss: null }), "null subject": rs({ sub: null }), "null audience": rs({ aud: null }), "jti is a number": rs({ jti: 5 }), "a number among audiences": rs({ aud: ["app", 5] }), "exp is just below zero": rs({ exp: -0.5 }), "null kid": rs({}, { kid: null }), "no alg": rs({}, { alg: undefined }), "typ is a number": rs({}, { typ: 5 }), "crit is text": rs({}, { crit: "exp" }), "empty kid": rs({}, { kid: "" }), "typ in lower case": rs({}, { typ: "jwt" }), "exp in exponents": token("RS256", "rsa", JSON.stringify({ ...good, exp: 0 }).replace('"exp":0', '"exp":4.1e9')), "spaces in the payload": token("RS256", "rsa", JSON.stringify(good, null, 2)), "text after the payload": token("RS256", "rsa", JSON.stringify(good) + " x"), "a second object after the payload": token("RS256", "rsa", JSON.stringify(good) + "{}"), "not UTF-8": token("RS256", "rsa", Buffer.concat([Buffer.from(JSON.stringify(good).slice(0, -1) + ',"z":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')])), "half a surrogate": token("RS256", "rsa", JSON.stringify(good).slice(0, -1) + ',"z":"\\ud800"}'),
        "deep claims": rs({ d: JSON.parse("[".repeat(60) + "]".repeat(60)) }),
      };
      const pairs = Object.entries(tokens), got = [];
      for (let i = 0; i < pairs.length; i += 8) got.push(...(await Promise.all(pairs.slice(i, i + 8).map(async ([label, jwt]) => [label, await bearer(t, jwt)]))));
      for (const [label, r] of got) t.rec(label, JSON.parse(span(JSON.stringify(r))));
      // How long a token may be over or not yet valid. The texts say by how much.
      const edge = async (label, more) => { const r = await bearer(t, rs(more())); t.rec(label, [r.status, r.body.status ?? r.body.code, span(r.body.message ?? "")]); };
      await edge("over for 2 seconds", () => ({ exp: now() - 2 }));
      await edge("over for 9 seconds", () => ({ exp: now() - 9 }));
      await edge("valid in 3 seconds", () => ({ nbf: now() + 3 }));
      await edge("valid in 12 seconds", () => ({ nbf: now() + 12 }));
      await edge("issued in 12 seconds", () => ({ iat: now() + 12 }));
      // The other ways in.
      const jwt = rs({ role: "admin" });
      await t.try("mutation", () => bearer(t, jwt, "auth:whoM", {}, "/api/mutation"));
      await t.try("action", () => bearer(t, jwt, "auth:whoA", {}, "/api/action"));
      await t.try("query batch", () => ask(t, `Bearer ${jwt}`, "", { queries: [{ path: "auth:who", args: {} }, { path: "auth:nested", args: { salt: "b" } }] }, "/api/query_batch"));
      await t.try("run", () => ask(t, `Bearer ${jwt}`, "", { args: {} }, "/api/run/auth/who"));
      await t.try("internal function", () => bearer(t, jwt, "auth:hidden"));
      await t.try("as an administrator's route", () => ask(t, `Bearer ${jwt}`, "auth:who", {}, "/api/function"));
      await t.try("official client", async () => { t.http.setAuth(jwt); try { return subject(await t.http.query("auth:who", {})); } finally { t.http.clearAuth(); } });
      await t.try("HTTP action", () => site(t, "/auth/who", `Bearer ${jwt}`));
      await t.try("HTTP action with lower case", () => site(t, "/auth/who", `bearer ${jwt}`));
      await t.try("HTTP action that lets a query look, with a bad token", async () => span(JSON.stringify(await site(t, "/auth/inner", "Bearer nope"))));
      await t.try("HTTP action without a token", () => site(t, "/auth/who"));
      for (const [label, h] of Object.entries({ "a bad token": "Bearer nope", "an expired token": `Bearer ${rs({ exp: 5 })}`, "an unknown issuer": `Bearer ${rs({ iss: "https://nobody.example" })}`, "another scheme": "Basic abc", "a bad admin key": "Convex nope", "an admin key": `Convex ${t.target.adminKey}` })) {
        const clean = (r) => ({ ...r, body: span(r.body) });
        await t.try(`HTTP action with ${label}`, async () => clean(await site(t, "/auth/who", h)));
        await t.try(`HTTP action that does not look, with ${label}`, async () => clean(await site(t, "/auth/quiet", h)));
      }
    });
    await t.try("the providers are gone", () => bearer(t, rs()));
  },

  // ---- OpenID Connect --------------------------------------------------------------------------
  async authOidc(t) {
    const at = await issuers();
    const iss = (n) => `${at}/oidc/${n}`;
    const provider = (n, ks = [jwk("rsa"), jwk("rsa2"), jwk("ed"), jwk("p256")], more = {}) => {
      pages.set(`/oidc/${n}/.well-known/openid-configuration`, discovery(iss(n), more));
      pages.set(`/oidc/${n}/jwks`, { keys: ks });
      return { domain: iss(n), applicationID: "app" };
    };
    const config = (n) => `/oidc/${n}/.well-known/openid-configuration`;
    const providers = [
      provider("good"), provider("slash"), provider("mismatch", undefined, { issuer: "https://other.example" }), provider("nokid", [{ ...jwk("rsa"), kid: undefined, use: undefined }]), provider("alg", [jwk("rsa", { alg: "RS256" })]), provider("odd", [jwk("rsa"), { kty: "nope", kid: "x" }, { kty: "oct", k: "aaaa", kid: "o" }]), provider("enc", [jwk("rsa", { use: "enc" })]),
      provider("few", undefined, { response_types_supported: undefined }), provider("extra", undefined, { something: { new: 1 } }), provider("unknownalg", undefined, { id_token_signing_alg_values_supported: ["XX1"] }), provider("minimal"), provider("jwks500"), provider("jwksgone"), provider("jwksbad"), provider("jwkstype"), provider("single", [jwk("rsa")]), provider("mixed", [jwk("rsa"), jwk("ed"), jwk("p256")]), provider("twins", [jwk("rsa"), jwk("rsa2", { kid: "rsa" })]), provider("moreoftwo", [jwk("rsa", { use: undefined })]), provider("charset"), provider("odddoc", undefined, { jwks_uri: 5 }), provider("badurl", undefined, { jwks_uri: "nope" }), provider("nokeys", []), provider("brokenkeys", [{ ...jwk("rsa"), n: "%%" }]),
      ...["issuer", "authorization_endpoint", "jwks_uri", "subject_types_supported", "id_token_signing_alg_values_supported", "token_endpoint"].map((k) => provider(`no-${k}`, undefined, { [k]: undefined })),
      ...["404", "500", "503", "429", "401", "400", "302", "html", "json", "list", "gone", "noctype"].map((n) => ({ domain: iss(n), applicationID: "app" })),
    ];
    providers[1].domain += "/";
    pages.set(config("minimal"), { issuer: iss("minimal"), authorization_endpoint: `${at}/a`, jwks_uri: `${iss("minimal")}/jwks`, response_types_supported: [], subject_types_supported: [], id_token_signing_alg_values_supported: [] });
    for (const c of [404, 500, 503, 429, 401, 400]) pages.set(config(c), answer(c, { "content-type": "text/plain" }, `sorry ${c}`));
    pages.set(config("302"), answer(302, { location: `/oidc/302/moved` }, ""));
    pages.set("/oidc/302/moved", discovery(iss("302"), { jwks_uri: `${iss("good")}/jwks` }));
    pages.set(config("html"), answer(200, { "content-type": "text/html" }, "<html>"));
    pages.set(config("json"), "{");
    pages.set(config("list"), []);
    pages.set(config("noctype"), (_, res) => { res.end(JSON.stringify(discovery(iss("noctype"), { jwks_uri: `${iss("good")}/jwks` }))); });
    pages.set("/oidc/jwks500/jwks", answer(500, {}, "no"));
    pages.set("/oidc/jwksgone/jwks", (_, res) => res.destroy());
    pages.set(config("gone"), (_, res) => res.destroy());
    pages.set("/oidc/jwksbad/jwks", { nope: 1 });
    pages.set("/oidc/jwkstype/jwks", answer(200, { "content-type": "text/plain" }, { keys: [jwk("rsa")] }));
    pages.set(config("charset"), answer(200, { "content-type": "Application/JSON; charset=latin1" }, discovery(iss("charset"))));
    const claims = (n, more = {}) => ({ iss: iss(n), sub: "ann", aud: "app", iat: 1700000000, exp: LATER, ...more });
    const rs = (more = {}, header) => token("RS256", "rsa", claims("good", more), header);
    const of = (n, more, header) => token("RS256", "rsa", claims(n, more), header);
    await withProviders(t, providers, async () => {
      const profile = { name: "Ann", given_name: "A", family_name: "B", middle_name: "M", nickname: "n", preferred_username: "p", profile: "https://p.example", picture: "https://i.example", website: "https://w.example", email: "a@b.c", email_verified: true, gender: "f", birthdate: "2000-01-02", zoneinfo: "UTC", locale: "en-US", phone_number: "+1", phone_number_verified: false, address: { formatted: "street", street_address: "s", country: "C" }, updated_at: 1700000000 };
      const tokens = {
        "RS256": rs(), "second key": token("RS256", "rsa2", claims("good")), "EdDSA": token("EdDSA", "ed", claims("good")), "ES256": token("ES256", "p256", claims("good")), "RS384": token("RS384", "rsa", claims("good")), "PS256": token("PS256", "rsa", claims("good")),
        "none": `${b64({ alg: "none" })}.${b64(claims("good"))}.`, "HS256": rs({}, { alg: "HS256" }), "unknown algorithm": rs({}, { alg: "XX" }),
        "a signature that is wrong": flip(rs()), "an EdDSA signature that is wrong": flip(token("EdDSA", "ed", claims("good"))), "unknown kid": rs({}, { kid: "nope" }), "no kid": rs({}, { kid: undefined }), "kid of another key": rs({}, { kid: "rsa2" }), "no typ": rs({}, { typ: undefined }), "another typ": rs({}, { typ: "at+jwt" }), "crit": rs({}, { crit: ["exp"] }), "cty": rs({}, { cty: "JWT" }), "extra header": rs({}, { extra: 1 }),
        "key without kid": of("nokid"), "key without kid, token without": of("nokid", {}, { kid: undefined }), "key names its algorithm": of("alg"), "odd keys beside": of("odd"), "one key, no kid": of("single", {}, { kid: undefined }), "one key of its kind, no kid": of("mixed", {}, { kid: undefined }), "one key, another kid": of("single", {}, { kid: "x" }), "two keys share a kid": of("twins"), "key without a use": of("moreoftwo"), "no keys": of("nokeys"), "broken keys": of("brokenkeys"), "document as another charset": of("charset"), "keys have no URL": of("odddoc"), "URL of the keys is none": of("badurl"),
        ...Object.fromEntries(["issuer", "authorization_endpoint", "jwks_uri", "subject_types_supported", "id_token_signing_alg_values_supported", "token_endpoint"].map((k) => [`document without ${k}`, of(`no-${k}`)])),
        "updated_at with a fraction": rs({ updated_at: 1700000000.5 }), "updated_at before 1970": rs({ updated_at: -5 }), "updated_at is false": rs({ updated_at: false }), "updated_at elsewhere": rs({ updated_at: "2024-01-02T03:04:05.123+02:00" }), "phone_number_verified as text": rs({ phone_number_verified: "true" }), "auth_time is text": rs({ auth_time: "x" }), "nonce is a number": rs({ nonce: 5 }), "acr is a number": rs({ acr: 5 }), "amr is text": rs({ amr: "pwd" }), "azp is a number": rs({ azp: 5 }), "address is empty": rs({ address: {} }), "address is odd": rs({ address: { formatted: 5 } }), "gender is a number": rs({ gender: 5 }), "locale is odd": rs({ locale: "??" }), "nulls": rs({ email: null, email_verified: null, updated_at: null, address: null, auth_time: null, nonce: null, amr: null, azp: null, custom: null }), "email in a language": rs({ "email#fr": "x" }), "custom claim with a hash": rs({ "role#x": "y" }), "nested order": rs({ z: { b: 1, a: { d: 1, c: 2 } }, a: 1 }), "key is for encryption": of("enc"),
        "issuer with a slash": rs({ iss: iss("good") + "/" }), "provider with a slash": of("slash"), "both with a slash": of("slash", { iss: iss("slash") + "/" }), "issuer document names another": of("mismatch"), "two slashes": rs({ iss: iss("good") + "//" }),
        "audiences": rs({ aud: ["app", "other"] }), "one audience in a list": rs({ aud: ["app"] }), "another audience": rs({ aud: "other" }), "no audience": rs({ aud: undefined }), "azp": rs({ azp: "app" }), "another azp": rs({ azp: "else" }), "audiences and azp": rs({ aud: ["app", "other"], azp: "app" }),
        "no subject": rs({ sub: undefined }), "empty subject": rs({ sub: "" }), "no exp": rs({ exp: undefined }), "no iat": rs({ iat: undefined }), "exp as a date": rs({ exp: "2100-01-01T00:00:00Z" }), "exp as text": rs({ exp: "4102444800" }), "exp with a fraction": rs({ exp: LATER + 0.5 }), "exp is far away": rs({ exp: 8e12 }), "nbf in the future": rs({ nbf: LATER - 10 }), "iat in the future": rs({ iat: LATER - 10 }), "nonce": rs({ nonce: "n" }), "auth_time": rs({ auth_time: 1700000000, acr: "a", amr: ["pwd"], at_hash: "x", c_hash: "y", jti: "j", fva: [1, 2], sid: "s" }),
        "profile": rs(profile), "updated_at as text": rs({ updated_at: "2024-01-02T03:04:05Z" }), "email is not text": rs({ email: 5 }), "email_verified as text": rs({ email_verified: "true" }), "email_verified as nonsense": rs({ email_verified: "yes" }), "birthdate is odd": rs({ birthdate: "someday" }), "name in languages": rs({ name: "Ann", "name#fr": "Anne" }), "only a name in a language": rs({ "name#fr": "Anne" }), "address is text": rs({ address: "street" }), "profile is no URL": rs({ profile: "nope", picture: "x" }), "null name": rs({ name: null }),
        "custom claims": rs({ role: "admin", n: 1.5, big: 12345678901234567890, yes: true, nothing: null, list: [1, { a: "b" }], org: { id: "o", deep: { er: [1] } }, "https://a.b/c": "url", camelCase: 1, tokenIdentifier: "z", issuer: "i", subject: "s", givenName: "g" }),
        "null claims": rs({ aud: "app", name: null, nbf: null, iat: null, jti: null }), "no exp but null": rs({ exp: null }), "null issuer": rs({ iss: null }), "null subject": rs({ sub: null }), "null audience": rs({ aud: null }), "jti is a number": rs({ jti: 5 }), "a number among audiences": rs({ aud: ["app", 5] }), "exp is just below zero": rs({ exp: -0.5 }), "null kid": rs({}, { kid: null }), "no alg": rs({}, { alg: undefined }), "typ is a number": rs({}, { typ: 5 }), "crit is text": rs({}, { crit: "exp" }), "empty kid": rs({}, { kid: "" }), "typ in lower case": rs({}, { typ: "jwt" }), "exp in exponents": token("RS256", "rsa", JSON.stringify({ ...claims("good"), exp: 0 }).replace('"exp":0', '"exp":4.1e9')), "spaces in the payload": token("RS256", "rsa", JSON.stringify(claims("good"), null, 2)), "text after the payload": token("RS256", "rsa", JSON.stringify(claims("good")) + " x"), "a second object after the payload": token("RS256", "rsa", JSON.stringify(claims("good")) + "{}"), "not UTF-8": token("RS256", "rsa", Buffer.concat([Buffer.from(JSON.stringify(claims("good")).slice(0, -1) + ',"z":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')])), "half a surrogate": token("RS256", "rsa", JSON.stringify(claims("good")).slice(0, -1) + ',"z":"\\ud800"}'),
        "same claim twice": token("RS256", "rsa", JSON.stringify(claims("good")).slice(0, -1) + ',"sub":"bob"}'), "custom claim twice": token("RS256", "rsa", JSON.stringify(claims("good", { role: "a" })).slice(0, -1) + ',"role":"b"}'),
        "a document with few fields": of("few"), "a document with more fields": of("extra"), "a document with an unknown algorithm": of("unknownalg"), "a document with empty lists": of("minimal"), "keys fail with 500": of("jwks500"), "keys hang up": of("jwksgone"), "keys are something else": of("jwksbad"), "keys as text/plain": of("jwkstype"),
        ...Object.fromEntries(["404", "500", "503", "429", "401", "400", "302", "html", "json", "list", "gone", "noctype"].map((n) => [`document ${n}`, of(n)])),
      };
      const pairs = Object.entries(tokens), got = [];
      for (let i = 0; i < pairs.length; i += 8) got.push(...(await Promise.all(pairs.slice(i, i + 8).map(async ([label, jwt]) => [label, await bearer(t, jwt)]))));
      for (const [label, r] of got) t.rec(label, JSON.parse(span(JSON.stringify(r))));
      await t.try("over for a second", async () => (await bearer(t, rs({ exp: now() - 1 }))).body.code);
      await t.try("issued in a minute", async () => (await bearer(t, rs({ iat: now() + 60 }))).status);
      await t.try("action", () => bearer(t, rs(profile), "auth:whoA", {}, "/api/action"));
      await t.try("HTTP action", () => site(t, "/auth/who", `Bearer ${rs(profile)}`));
      const list = await ask(t, `Convex ${t.target.adminKey}`, "_system/frontend/listAuthProviders");
      t.rec("list of providers", [list.status, list.body.status, list.body.value?.length]);
    });
  },

  // ---- Fetching keys ---------------------------------------------------------------------------
  async authKeys(t) {
    const at = await issuers();
    const mine = `/keys/${new URL(t.target.directUrl).port}`;
    const page = (n) => `${mine}/${n}`;
    const good = { keys: [jwk("rsa")] };
    const J = { "content-type": "application/json" };
    const answers = {
      "json with charset": answer(200, { "content-type": "application/json; charset=utf-8" }, good), "charset in capitals": answer(200, { "content-type": "Application/JSON; Charset=UTF-8" }, good), "another charset": answer(200, { "content-type": "application/json; charset=latin1" }, good), "jwk-set": answer(200, { "content-type": "application/jwk-set+json" }, good), "text": answer(200, { "content-type": "text/plain" }, good), "no type": answer(200, {}, good),
      "201": answer(201, J, good), "204": answer(204, {}, ""), "301": answer(301, { location: page("target") }, ""), "302 away and back": answer(302, { location: `${at}${page("301")}` }, ""), "302 in a circle": answer(302, { location: page("302 in a circle").replaceAll(" ", "%20") }, ""), "302 to nowhere": answer(302, {}, ""), "404": answer(404, J, good), "418": answer(418, J, good), "500": answer(500, J, good), "599": answer(599, J, good),
      "not JSON": answer(200, J, "nope"), "a list": answer(200, J, "[]"), "no keys": answer(200, J, "{}"), "keys is text": answer(200, J, '{"keys":"x"}'), "extra fields": answer(200, J, { ...good, more: 1 }),
      "a key of an unknown kind": answer(200, J, { keys: [{ kty: "XX", kid: "x" }, ...good.keys] }), "a key without a kind": answer(200, J, { keys: [{ kid: "x" }, ...good.keys] }), "an Ed25519 key beside": answer(200, J, { keys: [jwk("ed"), ...good.keys] }), "an unknown curve beside": answer(200, J, { keys: [{ kty: "EC", crv: "P-1", x: "AA", y: "AA", kid: "c" }, ...good.keys] }), "an unknown alg beside": answer(200, J, { keys: [{ ...jwk("rsa2"), alg: "XX" }, ...good.keys] }), "a broken modulus": answer(200, J, { keys: [{ ...jwk("rsa"), n: "%%" }] }), "certificates": answer(200, J, { keys: [{ ...jwk("rsa"), x5c: ["AA=="], x5t: "a", key_ops: ["verify"] }] }), "a secret key beside": answer(200, J, { keys: [{ kty: "oct", k: "c2VjcmV0", kid: "o" }, ...good.keys] }),
      "hangs up": (_, res) => res.destroy(), "sends half": (_, res) => { res.writeHead(200, { ...J, "content-length": 1000 }); res.write('{"keys":'); setTimeout(() => res.destroy(), 50); },
      "the header it wants": (req, res) => (req.headers.accept === "application/json" && req.method === "GET" && !req.headers.authorization ? answer(200, J, good) : answer(400, J, good))(req, res),
      "slow": (req, res) => void setTimeout(() => answer(200, J, good)(req, res), 1500),
    };
    pages.set(page("target"), good);
    const names = Object.keys(answers);
    names.forEach((n) => pages.set(page(encodeURIComponent(n)), answers[n]));
    let rotated = [jwk("rsa")];
    pages.set(page("rotating"), (_, res) => answer(200, { ...J, "cache-control": "max-age=1" }, { keys: rotated })(_, res));
    const provider = (n, jwks = `${at}${page(encodeURIComponent(n))}`) => ({ type: "customJwt", issuer: `https://${n.toLowerCase().replaceAll(/[^a-z0-9]/g, "-")}.example`, jwks, algorithm: "RS256" });
    const odd = { "bad url": "not a url", "no such port": "http://127.0.0.1:1/jwks", "another scheme": "ftp://127.0.0.1/jwks", "no host": "http:///jwks", "relative": "/jwks", "empty url": "" };
    const jwt = (n, key = "rsa") => token("RS256", key, { iss: `https://${n.toLowerCase().replaceAll(/[^a-z0-9]/g, "-")}.example`, sub: "ann", iat: 1700000000, exp: LATER });
    const tidy = (x) => JSON.parse(JSON.stringify(x).replaceAll(mine, "/keys/N"));
    const { cli } = t;
    t.cli = async (label, args) => cli(label, args);
    await withProviders(t, [...names.map((n) => provider(n)), provider("rotating"), ...Object.entries(odd).map(([n, u]) => provider(n, u))], async () => {
      const all = [...names, ...Object.keys(odd)], got = [];
      for (let i = 0; i < all.length; i += 8) got.push(...(await Promise.all(all.slice(i, i + 8).map(async (n) => [n, await bearer(t, jwt(n))]))));
      for (const [n, r] of got) t.rec(n, tidy(r));
      await t.try("keys are asked for once", async () => { for (let i = 0; i < 5; i++) await bearer(t, jwt("jwk-set")); return hits.get(page("jwk-set")); });
      await t.try("before the rotation", async () => [(await bearer(t, jwt("rotating"))).status, (await bearer(t, jwt("rotating", "rsa2"))).status]);
      rotated = [jwk("rsa2")];
      await t.try("the new key is accepted", async () => !!(await until(async () => (await bearer(t, jwt("rotating", "rsa2"))).status === 200)));
      await t.try("the old key is refused", async () => !!(await until(async () => (await bearer(t, jwt("rotating"))).status === 401)));
    });
  },

  // ---- Over the sync protocol ------------------------------------------------------------------
  async authSync(t) {
    const at = await issuers();
    pages.set("/sync/jwks", { keys: [jwk("rsa")] });
    pages.set("/sync/oidc/jwks", { keys: [jwk("rsa")] });
    pages.set("/sync/oidc/.well-known/openid-configuration", discovery(`${at}/sync/oidc`));
    pages.set("/sync/broken/.well-known/openid-configuration", answer(500, {}, "broken"));
    pages.set("/sync/slow/jwks", (req, res) => void setTimeout(() => answer(200, { "content-type": "application/json" }, { keys: [jwk("rsa")] })(req, res), 700));
    const custom = (issuer, jwks) => ({ type: "customJwt", issuer, jwks, algorithm: "RS256", applicationID: "app" });
    const providers = [custom("https://sync.example", `${at}/sync/jwks`), custom("https://slow.example", `${at}/sync/slow/jwks`), { domain: `${at}/sync/oidc`, applicationID: "app" }, { domain: `${at}/sync/broken`, applicationID: "app" }];
    const jwt = (more = {}, header) => token("RS256", "rsa", { iss: "https://sync.example", sub: "ann", aud: "app", iat: 1700000000, exp: LATER, ...more }, header);
    await withProviders(t, providers, async () => {
      const c = await open(t);
      await c.query([0, "auth:who"], [1, "auth:maybe", { look: false, salt: "s" }], [2, "auth:maybe", { look: true, salt: "s" }]);
      const state = () => [subject(c.state[0]), c.state[1], c.state[2], c.errors];
      t.rec("nobody", state());
      await c.user(jwt({ role: "admin" }));
      t.rec("ann", [c.state[0], state()]);
      t.rec("mutation", plain(await c.call("Mutation", "auth:whoM")));
      t.rec("action", plain(await c.call("Action", "auth:whoA")));
      const last = () => c.got.findLast((m) => m.type === "Transition").modifications.map((m) => m.queryId).sort();
      await c.user(jwt({ role: "user" }));
      t.rec("another token of the same user", [c.state[0], last()]);
      await c.user(jwt({ role: "user", exp: LATER + 1 }));
      t.rec("a refreshed token", [last(), state()]);
      await c.user(jwt({ sub: "bob" }));
      t.rec("bob", [last(), state()]);
      await c.user(jwt({ iss: `${at}/sync/oidc`, name: "Ann" }));
      t.rec("ann of the other issuer", [c.state[0], state()]);
      // The keys take a while. What comes later must wait for them.
      c.send({ type: "Authenticate", baseVersion: c.ident++, tokenType: "User", value: jwt({ iss: "https://slow.example", sub: "slow" }) });
      t.rec("mutation right after a slow token", plain(await c.call("Mutation", "auth:whoM")));
      await c.wait(() => c.got.some((m) => m.endVersion?.identity === c.ident));
      t.rec("slow", state());
      await c.auth({ tokenType: "None" });
      t.rec("nobody again", state());
      c.send({ type: "Authenticate", baseVersion: c.ident, tokenType: "User", value: jwt({ iss: "https://nobody.example" }) });
      await until(() => c.closed, 4000);
      t.rec("refused later on", errors(c).got.at(-1));
      c.close();
      for (const [label, value] of Object.entries({ "wrong signature": flip(jwt()), "unknown kid": jwt({}, { kid: "nope" }), "another audience": jwt({ aud: "x" }), "no issuer": jwt({ iss: undefined }), "broken issuer": jwt({ iss: `${at}/sync/broken` }), "wrong OIDC signature": flip(jwt({ iss: `${at}/sync/oidc` })), "expired OIDC token": jwt({ iss: `${at}/sync/oidc`, exp: 5 }), "empty": "", "alg none": jwt({}, { alg: "none" }) })) {
        const d = await open(t);
        d.send({ type: "Authenticate", baseVersion: 0, tokenType: "User", value });
        await until(() => d.closed, 4000);
        t.rec(label, errors(d));
        d.close();
      }
    });
  },
  // A token that ends while its session goes on.
  async authExpiry(t) {
    const at = await issuers();
    pages.set("/expiry/jwks", { keys: [jwk("rsa")] });
    const providers = [{ type: "customJwt", issuer: "https://expiry.example", jwks: `${at}/expiry/jwks`, algorithm: "RS256" }];
    const jwt = (exp, sub = "ann") => token("RS256", "rsa", { iss: "https://expiry.example", sub, iat: 1700000000, exp });
    await withProviders(t, providers, async () => {
      const start = async () => { const c = await open(t); await c.query([0, "auth:maybe", { look: true, salt: "expiry" }]); await c.user(jwt(now() + 3)); return c; };
      const [a, b, c, d, e] = await Promise.all([start(), start(), start(), start(), start()]);
      t.rec("while it is valid", [a.state, plain(await a.call("Mutation", "auth:whoM")).result?.who?.subject]);
      await sleep(4200);
      t.rec("nothing happens by itself", [a.closed, a.state, errors(a).got.filter((m) => m.type !== "MutationResponse")]);
      const after = async (label, s, f) => { await f(s); await until(() => s.closed, 4000); t.rec(label, errors({ ...s, got: s.got.filter((m) => m.requestId !== 0 || s !== a) })); s.close(); };
      await after("mutation", a, (s) => s.call("Mutation", "auth:whoM", {}, 4000));
      await after("action", b, (s) => s.call("Action", "auth:whoA", {}, 4000));
      await after("query", c, (s) => s.query([1, "auth:who"]));
      await d.user(jwt(LATER));
      t.rec("a new token in time", [d.state, d.closed, plain(await d.call("Mutation", "auth:whoM"))?.result?.who?.subject]);
      d.close();
      await e.auth({ tokenType: "None" });
      t.rec("logged out", [e.state, e.closed]);
      e.close();
      const f = await open(t);
      f.send({ type: "Authenticate", baseVersion: 0, tokenType: "User", value: jwt(now() - 2) });
      await f.wait(() => f.got.some((m) => m.endVersion?.identity === 1), 4000);
      t.rec("over, but within the leeway", errors(f));
      f.close();
      await t.try("over, but within the leeway, over HTTP", () => bearer(t, jwt(now() - 2)));
      await t.try("over, but within the leeway, for a mutation", () => bearer(t, jwt(now() - 2), "auth:whoM", {}, "/api/mutation"));
      await t.try("over, but within the leeway, for an action", () => bearer(t, jwt(now() - 2), "auth:whoA", {}, "/api/action"));
      await t.try("over, but within the leeway, for an HTTP action", () => site(t, "/auth/who", `Bearer ${jwt(now() - 2)}`));
    });
  },
  // Results must not travel from one caller to another, whoever asked first and wherever.
  async authCaches(t) {
    const at = await issuers();
    pages.set("/caches/jwks", { keys: [jwk("rsa")] });
    const providers = [{ type: "customJwt", issuer: "https://caches.example", jwks: `${at}/caches/jwks`, algorithm: "RS256" }];
    const jwt = (sub, more = {}) => token("RS256", "rsa", { iss: "https://caches.example", sub, iat: 1700000000, exp: LATER, ...more });
    await withProviders(t, providers, async () => {
      const callers = [undefined, `Bearer ${jwt("ann")}`, `Bearer ${jwt("bob")}`, `Convex ${t.target.adminKey}`, `Convex ${t.target.adminKey}:${Buffer.from(JSON.stringify({ subject: "cat", issuer: "https://caches.example" })).toString("base64")}`];
      const each = async (path, args) => { const out = []; for (const h of [...callers, ...callers.toReversed()]) out.push((await ask(t, h, path, { args })).body.value); return out; };
      await t.try("looks", () => each("auth:maybe", { look: true, salt: "c" }));
      await t.try("does not look", () => each("auth:maybe", { look: false, salt: "c" }));
      await t.try("an inner query looks", () => each("auth:nested", { salt: "c" }));
      await t.try("whole identities", async () => (await each("auth:who", {})).map(subject));
      const cs = await Promise.all(["ann", "bob", null, "ann"].map(async (sub) => { const c = await open(t); if (sub) await c.user(jwt(sub)); await c.query([0, "auth:nested", { salt: "c" }], [1, "auth:who"], [2, "auth:maybe", { look: false, salt: "c" }]); return c; }));
      t.rec("sessions side by side", cs.map((c) => [c.state[0], subject(c.state[1]), c.state[2]]));
      await cs[0].user(jwt("bob"));
      await cs[1].user(jwt("ann", { role: "x" }));
      t.rec("they change places", cs.map((c) => [c.state[0], subject(c.state[1]), c.state[1]?.who?.role]));
      await t.try("and HTTP again", () => each("auth:nested", { salt: "c" }));
      cs.forEach((c) => c.close());
    });
  },

  // ---- The configuration -----------------------------------------------------------------------
  async authConfig(t) {
    const start = async (source) => {
      const r = await t.fetch("/api/deploy2/start_push", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ adminKey: t.target.adminKey, dryRun: true, functions: "convex/", appDefinition: { definition: null, dependencies: [], schema: null, changedModules: [{ path: "auth.config.js", source, environment: "isolate" }], unchangedModuleHashes: [], udfServerVersion: "1.52.0" }, componentDefinitions: [], nodeDependencies: [] }) });
      const body = await r.json();
      return r.status === 200 ? { status: 200, auth: body.appAuth } : { status: r.status, body };
    };
    const jwt = { type: "customJwt", issuer: "https://i.example.com", jwks: "https://i.example.com/jwks", algorithm: "RS256" };
    const oidc = { domain: "https://x.example.com", applicationID: "convex" };
    const providers = {
      none: [], oidc: [oidc], "typed oidc": [{ ...oidc, type: "oidc" }], jwt: [jwt], several: [oidc, jwt, { ...oidc, applicationID: "a" }, oidc], "ES256": [{ ...jwt, algorithm: "ES256" }], "ES384": [{ ...jwt, algorithm: "ES384" }],
      "applicationId": [{ domain: oidc.domain, applicationId: "x" }], "applicationid": [oidc, { ...jwt, applicationid: "x" }], "unknown type": [{ ...oidc, type: "saml" }], "type is a number": [{ ...oidc, type: 5 }], "jwt with a domain": [{ ...jwt, domain: "https://a.com" }], "oidc with an issuer": [{ ...oidc, issuer: "https://a.com" }], "issuer without a type": [{ ...jwt, type: undefined }], "typed oidc with an issuer": [{ ...oidc, type: "oidc", issuer: "x" }],
      "workos without an application": [{ ...jwt, issuer: "https://api.workos.com/" }], "workos without a slash": [{ ...jwt, issuer: "https://api.workos.com" }], "workos with an application": [{ ...jwt, issuer: "https://api.workos.com/", applicationID: "c" }], "workos as oidc": [{ domain: "https://api.workos.com", applicationID: "c" }],
      "no application": [{ domain: oidc.domain }], "no domain": [{ applicationID: "c" }], "a list": [[]], "text": ["x"], "null": [null], "no jwks": [{ ...jwt, jwks: undefined }], "no algorithm": [{ ...jwt, algorithm: undefined }], ...Object.fromEntries(["HS256", "RS384", "EdDSA", "none", "rs256", 5].map((a) => [`algorithm ${a}`, [{ ...jwt, algorithm: a }]])), "application is null": [{ ...jwt, applicationID: null }], "application is a number": [{ ...jwt, applicationID: 5 }], "jwks is odd": [{ ...jwt, jwks: "nonsense" }],
      ...Object.fromEntries(["x.example.com", "http://x.example.com", "https://x.example.com/", "https://x.example.com/a/b/", "https://x.example.com?q=1", "https://x.example.com#h", "HTTPS://X.Example.COM", "ftp://x.example.com", "\"https://x.example.com\"", "", "token", "abc.nonsense", "localhost", "localhost:3000", "http://localhost:3000", "127.0.0.1", "http://127.0.0.1:99999", "https://", "x.dev", "x.example.com:8080", "x.example.com/path", " https://x.example.com", "https://x.example.com ", "https://user:pw@x.example.com", "https://xn--nxasmq6b.com", "https://ünï.com", "ünï.com", "https://a b.com", "mailto:a@b.com", "//x.example.com", "co.uk", "X.COM"].flatMap((domain) => [[`domain ${domain}`, [{ ...oidc, domain }]], [`issuer ${domain}`, [{ ...jwt, issuer: domain }]]])),
    };
    for (const [label, p] of Object.entries(providers)) await t.try(label, () => start(`export default { providers: ${JSON.stringify(p)} };`));
    for (const [label, source] of Object.entries({ "undefined": "export default undefined;", "null": "export default null;", "a function": "export default () => 1;", "a list": "export default [];", "providers is an object": "export default { providers: {} };", "providers is null": "export default { providers: null };", "more fields": "export default { providers: [], more: 1 };", "a circle": "const a = { providers: [] }; a.a = a; export default a;", "bigint": "export default { providers: [1n] };", "import": 'import x from "./other.js"; export default x;', "syntax": "export default {", "fetch": 'await fetch("https://a.example"); export default { providers: [] };', "syscall": 'Convex.syscall("1.0/x", "{}"); export default { providers: [] };', "a promise": "export default Promise.resolve({ providers: [] });", "top level await": "const p = await Promise.resolve([]); export default { providers: p };" })) await t.try(`config is ${label}`, () => start(source));
  },
  // What is kept of a configuration, and what a change of it does.
  async authProviders(t) {
    const list = async (label) => {
      const r = await ask(t, `Convex ${t.target.adminKey}`, "_system/frontend/listAuthProviders");
      t.rec(label, { ...r.body, value: r.body.value?.map(({ _id, _creationTime, ...x }) => ({ ...x, _id: typeof _id, _creationTime: typeof _creationTime })), logLines: undefined });
      return r.body.value;
    };
    await list("none");
    await t.try("not for everybody", () => ask(t, undefined, "_system/frontend/listAuthProviders"));
    const a = { domain: "b.example.com", applicationID: "one" }, b = { domain: "https://a.example.com/", applicationID: "two" }, c = { type: "customJwt", issuer: "https://c.example.com/x/", jwks: "https://c.example.com/jwks", algorithm: "ES256", applicationID: "three" }, d = { type: "customJwt", issuer: "https://d.example.com", jwks: "data:,{}", algorithm: "RS256" };
    const jwt = token("RS256", "rsa", { iss: "https://nobody.example", sub: "ann", aud: "app", exp: LATER });
    let first;
    await withProviders(t, [a, c, b, d, a], async () => {
      first = await list("four, one of them twice");
      await t.try("the order in an error", () => bearer(t, jwt));
      t.write(t.tmp("convex/auth.config.ts"), `export default { providers: ${JSON.stringify([d, { ...a, applicationID: "zero" }, b])} };`);
      await t.cli("change them", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
      const second = await list("after a change");
      t.rec("kept", second?.map((x) => first?.some((y) => y._id === x._id)));
      await t.try("the order after a change", () => bearer(t, jwt));
    });
    await list("none again");
  },

  // What a component sees of the app's caller, and in whose name it signs.
  async authComponents(t) {
    const dir = t.tmp("convex/authpart"), file = t.tmp("convex/convex.config.ts"), app = t.tmp("convex/authMounted.ts");
    const deploy = (label) => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
    fs.mkdirSync(dir, { recursive: true });
    t.write(`${dir}/convex.config.ts`, 'import { defineComponent } from "convex/server"; export default defineComponent("authpart");');
    t.write(`${dir}/lib.ts`, `import "../trace"; import { queryGeneric as query, mutationGeneric as mutation, actionGeneric as action, componentsGeneric, makeFunctionReference } from "convex/server"; import { signJwt } from "convex/server";
      const who = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject ?? null;
      export const q = query({ handler: who }); export const m = mutation({ handler: who });
      export const a = action({ handler: async (ctx: any): Promise<any> => ({ own: await who(ctx), query: await ctx.runQuery(makeFunctionReference<"query">("lib:q"), {}) }) });
      export const sign = mutation({ handler: async () => JSON.parse(atob((await signJwt({ claims: { aud: "x" }, expiresInSeconds: 60 })).split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))).iss });
      export const signA = action({ handler: async () => JSON.parse(atob((await signJwt({ claims: { aud: "x" }, expiresInSeconds: 60 })).split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))).iss });`);
    t.write(file, 'import { defineApp } from "convex/server"; import part from "./authpart/convex.config"; const app = defineApp(); app.use(part, { name: "part" }); export default app;');
    t.write(app, `import "./trace"; import { componentsGeneric } from "convex/server"; import { query, mutation, action } from "./_generated/server"; const part = (componentsGeneric() as any).part.lib;
      export const q = query({ handler: async (ctx) => await ctx.runQuery(part.q, {}) });
      export const m = mutation({ handler: async (ctx) => ({ query: await ctx.runQuery(part.q, {}), mutation: await ctx.runMutation(part.m, {}) }) });
      export const a = action({ handler: async (ctx) => ({ query: await ctx.runQuery(part.q, {}), mutation: await ctx.runMutation(part.m, {}), action: await ctx.runAction(part.a, {}) }) });
      export const sign = mutation({ handler: async (ctx) => await ctx.runMutation(part.sign, {}) });
      export const signA = action({ handler: async (ctx) => await ctx.runAction(part.signA, {}) });`);
    const at = await issuers();
    pages.set("/parts/jwks", { keys: [jwk("rsa")] });
    const jwt = token("RS256", "rsa", { iss: "https://parts.example", sub: "ann", exp: LATER });
    try {
      await withProviders(t, [{ type: "customJwt", issuer: "https://parts.example", jwks: `${at}/parts/jwks`, algorithm: "RS256" }], async () => {
        const acting = `Convex ${t.target.adminKey}:${Buffer.from(JSON.stringify({ subject: "cat", issuer: "i" })).toString("base64")}`;
        for (const [who, h] of Object.entries({ "ann": `Bearer ${jwt}`, "an administrator as cat": acting, "nobody": undefined }))
          for (const [k, url] of Object.entries({ q: "query", m: "mutation", a: "action" })) await t.try(`${url} of ${who}`, async () => (await ask(t, h, `authMounted:${k}`, {}, `/api/${url}`)).body);
        await t.try("issuer", () => t.http.mutation("authMounted:sign", {}));
        await t.try("issuer in an action", () => t.http.action("authMounted:signA", {}));
        for (const x of [file, app, dir]) fs.rmSync(x, { recursive: true, force: true });
      });
    } finally {
      for (const x of [file, app, dir]) fs.rmSync(x, { recursive: true, force: true });
    }
    await deploy("deploy without the component");
  },

  // ---- Tokens for functions --------------------------------------------------------------------
  async authSignJwt(t) {
    const run = (kind, options) => t.http[kind === "M" ? "mutation" : kind === "A" ? "action" : "query"](`auth:sign${kind}`, { options });
    const claims = { aud: "https://api.example" };
    const jwks = async () => { const r = await t.fetch("/.well-known/jwks.json"); return { status: r.status, cache: r.headers.get("cache-control"), type: r.headers.get("content-type"), cors: r.headers.get("access-control-allow-origin"), text: await r.text() }; };
    const set = await jwks(), key = JSON.parse(set.text).keys?.[0];
    const hide = (s) => s.replace(/"(kid|x|y)":"([^"]*)"/g, (_, k, v) => `"${k}":"<${v.length}>"`);
    t.rec("the public keys", { ...set, text: hide(set.text) });
    t.rec("they stay the same", (await jwks()).text === set.text);
    t.rec("kid is the thumbprint", key?.kid === createHash("sha256").update(JSON.stringify({ crv: key?.crv, kty: key?.kty, x: key?.x, y: key?.y })).digest("base64url"));
    for (const m of ["HEAD", "POST", "OPTIONS"]) await t.try(`${m} of the keys`, async () => { const r = await t.fetch("/.well-known/jwks.json", { method: m }); return [r.status, r.headers.get("cache-control"), hide(await r.text())]; });
    await t.try("the keys on the other port", async () => { const r = await fetch(t.target.siteUrl + "/.well-known/jwks.json"); return [r.status, hide(await r.text())]; });
    const look = (jwt) => {
      const [h, p, s] = jwt.split("."), claims = JSON.parse(Buffer.from(p, "base64url"));
      const { iat, exp, jti, ...rest } = claims;
      return { header: Buffer.from(h, "base64url").toString().replace(/"kid":"[^"]*"/, '"kid":"<kid>"'), order: Object.keys(claims), rest, life: exp - iat, fresh: Math.abs(iat - now()) < 30, jti: /^[\w-]{22}$/.test(jti) ? "random" : jti, kid: JSON.parse(Buffer.from(h, "base64url")).kid === key.kid, valid: verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey({ key, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")) };
    };
    for (const k of ["M", "A"]) await t.try(`sign in ${k}`, async () => look(await run(k, { claims, expiresInSeconds: 60 })));
    await t.try("sign in Q", () => run("Q", { claims, expiresInSeconds: 60 }));
    const more = (x, expiresInSeconds = 60) => ({ claims: { ...claims, ...x }, expiresInSeconds });
    for (const [label, o] of Object.entries({
      "all kinds of claims": more({ sub: "u", jti: "mine", n: 1, f: 1.5, neg: -0, big: 1e300, yes: true, no: null, list: [1, "a", { b: 2 }], deep: { a: { b: 1 } }, text: "ünï ✓ \"\\\n" }), "several audiences": more({ aud: ["a", "b"] }), "one audience in a list": more({ aud: ["a"] }), "an hour": more({}, 3600), "a second": more({}, 1), "half a second more": more({}, 1.5), "just under an hour": more({}, 3599.9),
      "more than an hour": more({}, 3601), "zero": more({}, 0), "negative": more({}, -5), "half a second": more({}, 0.5), "life as text": more({}, "60"), "life is null": more({}, null), "no life": { claims }, "life is endless": more({}, 1e300),
      "no claims": { expiresInSeconds: 60 }, "claims are text": { claims: "x", expiresInSeconds: 60 }, "claims are a list": { claims: [], expiresInSeconds: 60 }, "empty claims": { claims: {}, expiresInSeconds: 60 },
      ...Object.fromEntries(["iss", "iat", "exp", "convex", "convexRole", "CONVEX_x", "cvx1", "nbf", "Iss"].map((c) => [`claim ${c}`, more({ [c]: "x" })])),
      ...Object.fromEntries([["sub", ""], ["sub", 5], ["sub", null], ["jti", ""], ["jti", 5], ["aud", ""], ["aud", []], ["aud", ["a", ""]], ["aud", ["a", 1]], ["aud", 5], ["aud", null]].map(([c, x]) => [`${c} ${JSON.stringify(x)}`, more({ [c]: x })])),
      "several mistakes": { claims: { iss: "x", cvx: 1, sub: "" }, expiresInSeconds: 9999 }, "reserved before subject": { claims: { cvx: 1, sub: "" }, expiresInSeconds: 60 }, "nbf before audience": { claims: { nbf: 1 }, expiresInSeconds: 9999 }, "life after audience": { claims: {}, expiresInSeconds: 9999 }, "life after nbf": more({ nbf: 1 }, 9999),
      "too large": more({ jti: "j", big: "x".repeat(6000) }), "large": more({ jti: "j", big: "x".repeat(5000) }), "more options": { ...more({}), extra: 1 },
      "undefined claim": more({ a: undefined }), "bigint claim": more({ a: 5n }), "bytes claim": more({ a: new ArrayBuffer(2) }),
    })) await t.try(label, async () => look(await run("M", o)));
    await t.try("in an action", () => run("A", more({}, 0)));
    for (const k of ["Q", "M", "A"]) await t.try(`keys from ${k}`, async () => { const v = await t.http[{ Q: "query", M: "mutation", A: "action" }[k]](`auth:raw${k}`, { op: "1.0/getDeploymentJwks", args: {} }); return [typeof v, JSON.stringify(v) === set.text || v === set.text, hide(typeof v === "string" ? v : JSON.stringify(v))]; });
    await t.try("a token of the deployment is not a login", async () => bearer(t, await run("M", more({ sub: "u" }))));
  },
  async authServices(t) {
    const kinds = { Q: "query", M: "mutation", A: "action" };
    const raw = (k, op, args, sync) => t.http[kinds[k]](`auth:raw${k}`, { op, args, ...(sync ? { sync } : {}) });
    for (const k of ["Q", "M", "A"]) {
      await t.try(`service token in ${k}`, () => raw(k, "1.0/createServiceToken", { service: "ai-gateway", version: "1.52.0" }));
      await t.try(`service URL in ${k}`, () => raw(k, "1.0/getServiceUrl", { service: "ai-gateway", version: "1.52.0" }));
      for (const operation of ["ViewData", "Deploy", "Nope"]) await t.try(`${operation} in ${k}`, () => raw(k, "1.0/requireOperation", { operation }, true));
    }
    for (const [label, args] of Object.entries({ "another service": { service: "stripe" }, "empty service": { service: "" }, "odd service": { service: "a\"b" }, "no service": {}, "service is a number": { service: 5 }, "service in capitals": { service: "AI-Gateway" } })) {
      await t.try(`token for ${label}`, () => raw("A", "1.0/createServiceToken", args));
      await t.try(`URL of ${label}`, () => raw("A", "1.0/getServiceUrl", args));
    }
    // Whether an operation is allowed depends on who asks.
    const acting = `:${Buffer.from(JSON.stringify({ subject: "u", issuer: "https://i.example" })).toString("base64")}`;
    const ops = ["ViewData", "WriteData", "Deploy", "RunInternalQueries", "ActAsUser", "ViewLogs", "viewData", "Unknown", ""];
    for (const [who, h] of Object.entries({ "an administrator": `Convex ${t.target.adminKey}`, "one acting as a user": `Convex ${t.target.adminKey}${acting}` }))
      for (const operation of ops) await t.try(`${operation || "nothing"} for ${who}`, async () => (await ask(t, h, "auth:rawQ", { args: { op: "1.0/requireOperation", args: { operation }, sync: true } })).body);
    for (const [label, args] of Object.entries({ "no operation": {}, "operation is a number": { operation: 5 }, "arguments are a list": [] })) await t.try(label, async () => (await ask(t, `Convex ${t.target.adminKey}`, "auth:rawQ", { args: { op: "1.0/requireOperation", args, sync: true } })).body);
  },

  // ---- Admin keys ------------------------------------------------------------------------------
  async authAdmin(t) {
    const key = t.target.adminKey, [name, secret] = key.split("|");
    const as = (x) => `${key}:${Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64")}`;
    const user = { subject: "u1", issuer: "https://i.example" };
    const get = async (authorization, url = "/api/check_admin_key") => { const r = await t.fetch(url, { headers: authorization ? { authorization } : {} }); const text = await r.text(); try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text]; } };
    for (const [label, h] of Object.entries({
      nothing: undefined, "the key": `Convex ${key}`, "acting as a user": `Convex ${as(user)}`, "a prefix": `Convex prod:${key}`, "another prefix": `Convex anything:${key}`, "two prefixes": `Convex a:b:${key}`, "preview": `Convex preview:${key}`, "project": `Convex project:x:${key}`, "no name": `Convex ${secret}`, "an empty name": `Convex |${secret}`, "another name": `Convex other|${secret}`, "name in capitals": `Convex ${name.toUpperCase()}|${secret}`,
      "cut short": `Convex ${key.slice(0, -2)}`, "longer": `Convex ${key}00`, "one digit changed": `Convex ${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`, "capitals": `Convex ${name}|${secret.toUpperCase()}`, "two bars": `Convex ${name}||${secret}`, "nothing after the bar": `Convex ${name}|`, "not hex": `Convex ${name}|zz`, "very long": `Convex ${name}|${"0".repeat(5000)}`, "a user token": "Bearer x", "a space after": `Convex ${key} `, "two spaces": `Convex  ${key}`,
    })) await t.try(`check ${label}`, () => get(h));
    await t.try("check with POST", async () => { const r = await t.fetch("/api/check_admin_key", { method: "POST", headers: { authorization: `Convex ${key}` } }); return [r.status, await r.text()]; });
    await t.try("check with the key in the query", () => get(undefined, `/api/check_admin_key?adminKey=${encodeURIComponent(key)}`));
    // Acting as a user.
    const cases = {
      "subject and issuer": user, "everything": { ...user, name: "Ann", givenName: "A", familyName: "B", nickname: "n", preferredUsername: "p", profileUrl: "p", pictureUrl: "i", websiteUrl: "w", email: "a@b.c", emailVerified: true, gender: "f", birthday: "2000", timezone: "UTC", language: "en", phoneNumber: "1", phoneNumberVerified: false, address: "s", updatedAt: "2024" },
      "custom claims": { ...user, role: "admin", n: 1, deep: { a: [1, null] }, nothing: null }, "tokenIdentifier": { tokenIdentifier: "t|1" }, "tokenIdentifier and the rest": { ...user, tokenIdentifier: "else" }, "only a subject": { subject: "u" }, "only an issuer": { issuer: "https://i" }, "empty": {}, "name is a number": { ...user, name: 5 }, "subject is a number": { ...user, subject: 5 }, "emailVerified as text": { ...user, emailVerified: "true" }, "snake case": { ...user, given_name: "A", email_verified: true }, "null name": { ...user, name: null }, "text": "\"x\"", "not JSON": "{", "a list": "[]", "subject twice": '{"subject":"a","subject":"b","issuer":"i"}', "role twice": '{"subject":"a","issuer":"i","role":1,"role":2}', "nothing": "",
    };
    for (const [label, x] of Object.entries(cases)) await t.try(`act as ${label}`, () => ask(t, `Convex ${as(x)}`));
    await t.try("act with URL-safe text", () => ask(t, `Convex ${key}:${Buffer.from(JSON.stringify({ ...user, name: "???>>>" })).toString("base64url")}`));
    const h = `Convex ${as(user)}`;
    await t.try("acting users may call internal functions", () => ask(t, h, "auth:hidden"));
    await t.try("acting in a mutation", () => ask(t, h, "auth:whoM", {}, "/api/mutation"));
    await t.try("acting in an action", () => ask(t, h, "auth:whoA", {}, "/api/action"));
    await t.try("acting in an HTTP action", () => site(t, "/auth/who", h));
    await t.try("acting through /api/function", () => ask(t, h, "auth:who", {}, "/api/function"));
    await t.try("acting users may not deploy", () => get(h, "/api/list_environment_variables"));
    await t.try("acting users read system tables", () => ask(t, h, "_system/frontend/listAuthProviders"));
    await t.try("the key itself has no identity", () => ask(t, `Convex ${key}`));
  },
};
