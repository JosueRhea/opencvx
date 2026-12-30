// How people sign in, in a browser and with `convex login`, and what must not get anybody in.
//   node control-tests/login.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app, ask, cli, command, control, direct, member, ok, port, run, sql, until, work } from "./rig.mjs";

/// The dashboard in a browser: it keeps cookies, says that it is the dashboard and sends its origin with what it posts.
function browser(origin = control, headers = { "opencvx-dashboard": "1" }) {
  let jar = "";
  const go = async (method, where, body) => {
    const r = await fetch(`${control}${where}`, { method, redirect: "manual", headers: { ...headers, ...(jar ? { cookie: jar } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(method === "POST" && origin ? { origin } : {}) }, body: body && JSON.stringify(body) });
    const set = r.headers.get("set-cookie");
    if (set) jar = set.split(";")[0];
    return { status: r.status, text: await r.text(), set, headers: r.headers };
  };
  return { get: (where) => go("GET", where), post: (where, fields = {}) => go("POST", where, fields), take: (cookie) => { jar = cookie; }, cookie: () => jar };
}
const oauth = async (what, fields) => { const r = await fetch(`${control}/oauth/${what}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }); return { status: r.status, json: await r.json() }; };
const grant = "urn:ietf:params:oauth:grant-type:device_code";
const password = "correct horse battery";

await run(async () => {
  // Two bytes of one character around the place where the word ends: once this ended the node, for everybody.
  const odd = await fetch(`${control}/api/teams`, { headers: { authorization: "abcdef\u00c3\u00a9x" } }).then((x) => x.status, () => 0);
  ok("a header that is no text is refused, and the node lives", odd === 401 && (await fetch(`${direct}/version`).then((x) => x.ok, () => false)), odd);
  // ---- The first password --------------------------------------------------------------------------
  const link = command("member", "link", "ada@example.com", "--control-url", control);
  ok("a link for a new member", link.startsWith(`${control}/welcome/`), link);
  const token = link.split("/").at(-1), welcome = `/app/welcome/${token}`;
  const me = browser();
  const signedIn = async (b) => (await b.get("/app/me")).status === 200;
  let r = await me.get(welcome);
  ok("it says for whom it is", r.status === 200 && JSON.parse(r.text).email === "ada@example.com", r);
  ok("answers are not kept, and are for no other site", r.headers.get("cache-control") === "no-store" && !r.headers.get("access-control-allow-origin"), [...r.headers]);
  ok("a link is no token", (await ask(token, "GET", "/api/teams")).status === 401);
  ok("a short password is refused", (await me.post(welcome, { password: "short" })).status === 400);
  ok("another site cannot send it", (await browser("https://evil.example").post(welcome, { password })).status === 403 && (await browser(`http://app.localhost:${port}`).post(welcome, { password })).status === 403 && (await browser(null).post(welcome, { password })).status === 403);
  r = await me.post(welcome, { password });
  ok("the password is taken and the browser signed in", r.status === 200 && /HttpOnly; SameSite=Lax/.test(r.set) && (await me.get("/app/me")).text.includes("ada@example.com"), r);
  ok("the link works once", (await browser().post(welcome, { password: "somebody else's" })).status === 404 && (await browser().get(welcome)).status === 404);

  // ---- The dashboard ---------------------------------------------------------------------------------
  const page = await fetch(`${control}/welcome/x`), policy = page.headers.get("content-security-policy") ?? "";
  ok("every address of a person gets the dashboard", page.status === 200 && page.headers.get("content-type").startsWith("text/html") && page.headers.get("cache-control") === "no-cache", [...page.headers]);
  ok("it cannot be framed, and runs only its own code", policy.includes("frame-ancestors 'none'") && policy.includes("script-src 'self';") && policy.includes(`connect-src 'self' http://*.localhost:${port} ws://*.localhost:${port}`), policy);
  const script = (await page.text()).match(/src="(\/assets\/[^"]+)"/)?.[1], got = await fetch(control + script);
  ok("its files may be kept", got.status === 200 && got.headers.get("content-type").startsWith("text/javascript") && got.headers.get("cache-control").includes("immutable"), [script, ...got.headers]);
  ok("one that is gone is missing, and so is what looks like an API", (await fetch(`${control}/assets/gone.js`)).status === 404 && (await fetch(`${control}/api/nonsense`)).status === 404 && (await fetch(`${control}/app/nonsense`)).status === 404);
  ok("it is only on this host", (await fetch(`${direct}/login`)).status === 404 && (await fetch(`${direct}/oauth/device`, { method: "POST" })).status === 404 && (await fetch(`${direct}/app/me`)).status === 404);

  // ---- Signing in ------------------------------------------------------------------------------------
  const other = browser();
  ok("without a session nobody is signed in", (await other.get("/app/me")).status === 401 && (await other.get("/api/teams")).status === 401);
  const wrong = await other.post("/app/login", { email: "ada@example.com", password: "not this one" });
  const nobody = await other.post("/app/login", { email: "nobody@example.com", password: "not this one" });
  ok("a wrong password and an unknown address look the same", wrong.status === 403 && wrong.text === nobody.text && !wrong.set, wrong);
  r = await other.post("/app/login", { email: " Ada@Example.com", password });
  ok("the right one signs in", r.status === 200 && r.set && await signedIn(other), r);
  ok("the cookie opens the API for the dashboard", (await other.get("/api/teams")).status === 200 && (await other.post("/v1/teams/create_team", { name: "Second" })).status === 200);
  // Browsers send the cookie of this site along with what its neighbours do.
  const plain = browser(control, {}), neighbour = browser(`http://app.localhost:${port}`);
  plain.take(other.cookie()); neighbour.take(other.cookie());
  ok("but not for another site", (await plain.get("/api/teams")).status === 401 && (await plain.post("/v1/teams/create_team", { name: "x" })).status === 401 && (await neighbour.post("/v1/teams/create_team", { name: "x" })).status === 401);
  const may = await fetch(`${control}/v1/teams/create_team`, { method: "OPTIONS", headers: { origin: `http://app.localhost:${port}`, "access-control-request-method": "POST", "access-control-request-headers": "opencvx-dashboard" } });
  ok("which a browser does not even let ask", !may.headers.get("access-control-allow-origin") && !may.headers.get("access-control-allow-headers"), [...may.headers]);
  const bad = browser();
  bad.take("session=0123");
  ok("a made-up cookie is nobody", !await signedIn(bad));

  // ---- `convex login`, as a person does it ----------------------------------------------------------
  const dir = app("login");
  const home = path.join(work, "home-login");
  fs.mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, CONVEX_PROVISION_HOST: control };
  const login = () => {
    const p = spawn(process.execPath, [cli, "login", "--override-auth-url", control, "--device-name", "laptop", "--no-open", "--accept-opt-ins"], { cwd: dir, env });
    const seen = { text: "", code: undefined };
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { seen.text += d; });
    p.on("exit", (code) => { seen.code = code ?? -1; });
    return seen;
  };
  const code = async (seen) => { await until(async () => seen, (s) => /seconds|minutes/.test(s.text) || s.code !== undefined); return seen.text.match(/code=([A-Z]{4}-[A-Z]{4})/)?.[1]; };
  let seen = login();
  let shown = await code(seen);
  ok("the command line shows a code", shown, seen.text);
  ok("nobody confirms it without a session", (await browser().post("/app/device", { code: shown, allow: true })).status === 401);
  ok("another site cannot confirm it", (await (() => { const b = browser("https://evil.example"); b.take(me.cookie()); return b.post("/app/device", { code: shown, allow: true }); })()).status === 403);
  r = await me.post("/app/device", { code: shown, allow: true });
  ok("it is confirmed", r.status === 200, r);
  await until(async () => seen, (s) => s.code !== undefined);
  ok("convex login succeeds", seen.code === 0, seen);
  // It says so on the error stream.
  const status = spawnSync(process.execPath, [cli, "login", "status"], { cwd: dir, env, encoding: "utf8" });
  ok("and the CLI knows it", status.status === 0 && /logged in/i.test(status.stderr) && !/not logged in/i.test(status.stderr) && status.stderr.includes("ada"), status.stderr);
  const tokens = (await sql("SELECT a.name FROM access a JOIN members m ON m.id = a.member WHERE m.email = 'ada@example.com' ORDER BY a.id")).map((x) => x.name);
  ok("its token has the name of the device", tokens.includes("laptop"), tokens);
  ok("a code is used once", (await me.post("/app/device", { code: shown, allow: true })).status === 404);

  // What a command line gets that nobody lets in.
  const asked = (await oauth("device", { client_id: "x" })).json;
  ok("it has to wait", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "authorization_pending");
  await me.post("/app/device", { code: asked.user_code, allow: false });
  ok("a refusal is told", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "access_denied");
  ok("and only once", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "expired_token");
  ok("the short code is not the long one", (await oauth("token", { grant_type: grant, device_code: asked.user_code })).json.error === "expired_token");
  ok("other grants are refused", (await oauth("token", { grant_type: "password", username: "ada@example.com", password })).json.error === "unsupported_grant_type");
  const late = (await oauth("device", {})).json;
  await me.post("/app/device", { code: late.user_code, allow: true });
  await sql("UPDATE logins SET expires = 1");
  ok("a late one gets nothing", (await oauth("token", { grant_type: grant, device_code: late.device_code })).json.error === "expired_token");

  // ---- Changing the password, and signing out --------------------------------------------------------
  const enter = (given) => browser().post("/app/login", { email: "ada@example.com", password: given });
  r = await me.post("/app/password", { old: "not this one", password: "another password" });
  ok("the old password is needed for a new one", r.status === 403 && (await enter(password)).status === 200, r);
  r = await me.post("/app/password", { old: password, password: "another password" });
  ok("it is changed", r.status === 200 && (await enter(password)).status === 403 && (await enter("another password")).status === 200, r);
  ok("other browsers are signed out, this one is not", !await signedIn(other) && await signedIn(me));
  const old = me.cookie();
  ok("signing out", (await me.post("/app/logout")).status === 200 && !await signedIn(me));
  me.take(old);
  ok("ends the session, not only the cookie", !await signedIn(me));

  // ---- Guessing -----------------------------------------------------------------------------------------
  const guesses = [];
  for (let i = 0; i < 14; i += 2) guesses.push(...await Promise.all([0, 1].map((n) => enter(`guess number ${i + n}`))));
  ok("guessing ends after a few tries", guesses.filter((g) => g.text.includes("Too many attempts")).length >= 4, guesses.map((g) => g.status));
  ok("even with the right password", (await enter("another password")).text.includes("Too many attempts"));
  const elsewhere = browser(control, { "opencvx-dashboard": "1", "x-forwarded-for": "203.0.113.9" });
  ok("but whoever did not guess still gets in", (await elsewhere.post("/app/login", { email: "ada@example.com", password: "another password" })).status === 200);
  await sql("UPDATE login_tries SET until = 1");
  ok("until it is over", (await enter("another password")).status === 200);
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => browser().post("/app/login", { email: `p${i}@example.com`, password })));
  ok("a crowd is told to wait, and harms nobody", many.every((m) => [403, 503].includes(m.status)) && (await fetch(`${direct}/version`)).ok, many.map((m) => m.status));
  const kept = (await sql("SELECT password FROM members WHERE email = 'ada@example.com'"))[0].password;
  ok("what is stored is a hash", /^1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(kept), kept);
  ok("a token made on the server still works", (await ask(member("ada@example.com"), "GET", "/api/teams")).status === 200);
});
