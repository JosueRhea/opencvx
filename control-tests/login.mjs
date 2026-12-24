// How people sign in, in a browser and with `convex login`, and what must not get anybody in.
//   node control-tests/login.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app, ask, cli, command, control, direct, member, ok, port, run, sql, until, work } from "./rig.mjs";

/// A browser: it keeps cookies, sends its origin with forms and follows nothing by itself.
function browser(origin = control) {
  let jar = "";
  const go = async (method, where, fields) => {
    const r = await fetch(`${control}${where}`, { method, redirect: "manual", headers: { ...(jar ? { cookie: jar } : {}), ...(fields ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(method === "POST" && origin ? { origin } : {}) }, body: fields && new URLSearchParams(fields).toString() });
    const set = r.headers.get("set-cookie");
    if (set) jar = set.split(";")[0];
    return { status: r.status, to: r.headers.get("location"), text: await r.text(), set, headers: r.headers };
  };
  return { get: (where) => go("GET", where), post: (where, fields = {}) => go("POST", where, fields), take: (cookie) => { jar = cookie; }, cookie: () => jar };
}
const oauth = async (what, fields) => { const r = await fetch(`${control}/oauth/${what}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }); return { status: r.status, json: await r.json() }; };
const grant = "urn:ietf:params:oauth:grant-type:device_code";
const password = "correct horse battery";

await run(async () => {
  // ---- The first password --------------------------------------------------------------------------
  const link = command("member", "link", "ada@example.com", "--control-url", control);
  ok("a link for a new member", link.startsWith(`${control}/welcome/`), link);
  const welcome = link.slice(control.length);
  const me = browser();
  let r = await me.get(welcome);
  ok("it says for whom it is", r.status === 200 && r.text.includes("ada@example.com"), r);
  ok("pages cannot be framed, kept or scripted", r.headers.get("content-security-policy").includes("frame-ancestors 'none'") && r.headers.get("content-security-policy").includes("default-src 'none'") && r.headers.get("cache-control") === "no-store" && !r.headers.get("access-control-allow-origin"), [...r.headers]);
  ok("a link is no token", (await ask(welcome.split("/").at(-1), "GET", "/api/teams")).status === 401);
  ok("a short password is refused", (await me.post(welcome, { password: "short" })).status === 400);
  ok("another site cannot send the form", (await browser("https://evil.example").post(welcome, { password })).status === 403 && (await browser(`http://app.localhost:${port}`).post(welcome, { password })).status === 403 && (await browser(null).post(welcome, { password })).status === 403);
  r = await me.post(welcome, { password });
  ok("the password is taken and the browser signed in", r.status === 303 && r.to === "/account" && /HttpOnly; SameSite=Lax/.test(r.set), r);
  ok("the link works once", (await browser().post(welcome, { password: "somebody else's" })).status === 404 && (await browser().get(welcome)).status === 404);
  r = await me.get("/account");
  ok("the account says how to begin", r.text.includes("ada@example.com") && r.text.includes(`CONVEX_PROVISION_HOST=${control}`), r);

  // ---- Signing in ------------------------------------------------------------------------------------
  const other = browser();
  ok("without a session one is asked to sign in", (await other.get("/account")).to === "/login" && (await other.get("/")).to === "/account" && (await other.get("/device?code=BCDF-GHJK")).to === "/login?code=BCDF-GHJK");
  const wrong = await other.post("/login", { email: "ada@example.com", password: "not this one" });
  const nobody = await other.post("/login", { email: "nobody@example.com", password: "not this one" });
  ok("a wrong password and an unknown address look the same", wrong.status === 400 && wrong.text === nobody.text && !wrong.set, wrong);
  r = await other.post("/login", { email: " Ada@Example.com", password, code: "bcdfghjk" });
  ok("the right one signs in and goes on with the code", r.status === 303 && r.to === "/device?code=BCDF-GHJK" && r.set, r);
  ok("nothing of a client gets into a page", !(await other.get("/device?code=%3Cscript%3E")).text.includes("<script") && !(await other.get('/login?code="><script>')).text.includes("<script") && (await other.post("/login", { email: "x", password: "y", code: "https://evil.example" })).to === null);
  ok("the API does not know the cookie", (await fetch(`${control}/api/teams`, { headers: { cookie: other.cookie() } })).status === 401);
  ok("the pages are only on this host", (await fetch(`${direct}/login`)).status === 404 && (await fetch(`${direct}/oauth/device`, { method: "POST" })).status === 404);
  const bad = browser();
  bad.take("session=0123");
  ok("a made-up cookie is nobody", (await bad.get("/account")).to === "/login");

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
  r = await me.get(`/device?code=${shown}`);
  ok("the page shows it too", r.text.includes(shown), r);
  ok("another site cannot confirm it", (await (() => { const b = browser("https://evil.example"); b.take(me.cookie()); return b.post("/device", { code: shown, answer: "yes" }); })()).status === 403);
  r = await me.post("/device", { code: shown, answer: "yes" });
  ok("it is confirmed", r.status === 200 && r.text.includes("logged in"), r);
  await until(async () => seen, (s) => s.code !== undefined);
  ok("convex login succeeds", seen.code === 0, seen);
  // It says so on the error stream.
  const status = spawnSync(process.execPath, [cli, "login", "status"], { cwd: dir, env, encoding: "utf8" });
  ok("and the CLI knows it", status.status === 0 && /logged in/i.test(status.stderr) && !/not logged in/i.test(status.stderr) && status.stderr.includes("ada"), status.stderr);
  const tokens = (await sql("SELECT a.name FROM access a JOIN members m ON m.id = a.member WHERE m.email = 'ada@example.com' ORDER BY a.id")).map((x) => x.name);
  ok("its token has the name of the device", tokens.includes("laptop"), tokens);
  ok("a code is used once", (await me.post("/device", { code: shown, answer: "yes" })).status === 404);

  // What a command line gets that nobody lets in.
  const asked = (await oauth("device", { client_id: "x" })).json;
  ok("it has to wait", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "authorization_pending");
  await me.post("/device", { code: asked.user_code, answer: "no" });
  ok("a refusal is told", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "access_denied");
  ok("and only once", (await oauth("token", { grant_type: grant, device_code: asked.device_code })).json.error === "expired_token");
  ok("the short code is not the long one", (await oauth("token", { grant_type: grant, device_code: asked.user_code })).json.error === "expired_token");
  ok("other grants are refused", (await oauth("token", { grant_type: "password", username: "ada@example.com", password })).json.error === "unsupported_grant_type");
  const late = (await oauth("device", {})).json;
  await me.post("/device", { code: late.user_code, answer: "yes" });
  await sql("UPDATE logins SET expires = 1");
  ok("a late one gets nothing", (await oauth("token", { grant_type: grant, device_code: late.device_code })).json.error === "expired_token");

  // ---- Changing the password, and signing out --------------------------------------------------------
  r = await me.post("/account", { old: "not this one", password: "another password" });
  ok("the old password is needed for a new one", r.text.includes("wrong") && (await browser().post("/login", { email: "ada@example.com", password })).status === 303, r);
  r = await me.post("/account", { old: password, password: "another password" });
  ok("it is changed", r.text.includes("is changed") && (await browser().post("/login", { email: "ada@example.com", password })).status === 400 && (await browser().post("/login", { email: "ada@example.com", password: "another password" })).status === 303, r);
  ok("other browsers are signed out, this one is not", (await other.get("/account")).to === "/login" && (await me.get("/account")).status === 200);
  const old = me.cookie();
  ok("signing out", (await me.post("/logout")).to === "/login" && (await me.get("/account")).to === "/login");
  me.take(old);
  ok("ends the session, not only the cookie", (await me.get("/account")).to === "/login");

  // ---- Guessing -----------------------------------------------------------------------------------------
  const guesses = [];
  for (let i = 0; i < 14; i += 2) guesses.push(...await Promise.all([0, 1].map((n) => browser().post("/login", { email: "ada@example.com", password: `guess number ${i + n}` }))));
  ok("guessing ends after a few tries", guesses.filter((g) => g.text.includes("Too many attempts")).length >= 4, guesses.map((g) => g.status));
  ok("even with the right password", (await browser().post("/login", { email: "ada@example.com", password: "another password" })).text.includes("Too many attempts"));
  await sql("UPDATE login_tries SET until = 1");
  ok("until it is over", (await browser().post("/login", { email: "ada@example.com", password: "another password" })).status === 303);
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => browser().post("/login", { email: `p${i}@example.com`, password })));
  ok("a crowd is told to wait, and harms nobody", many.every((m) => [400, 503].includes(m.status)) && (await fetch(`${direct}/version`)).ok, many.map((m) => m.status));
  const kept = (await sql("SELECT password FROM members WHERE email = 'ada@example.com'"))[0].password;
  ok("what is stored is a hash", /^1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(kept), kept);
  ok("a token made on the server still works", (await ask(member("ada@example.com"), "GET", "/api/teams")).status === 200);
});
