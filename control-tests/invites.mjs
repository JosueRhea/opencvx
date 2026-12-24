// node control-tests/invites.mjs: how people come into a team and leave it.
import { ask, command, control, member, ok, run, sql } from "./rig.mjs";

const visit = async (where, { form, cookie, origin = control } = {}) => {
  const r = await fetch(where.startsWith("http") ? where : control + where, { method: form ? "POST" : "GET", redirect: "manual", headers: { ...(cookie ? { cookie } : {}), ...(form ? { origin, "content-type": "application/x-www-form-urlencoded" } : {}) }, body: form && new URLSearchParams(form).toString() });
  return { status: r.status, to: r.headers.get("location"), cookie: r.headers.get("set-cookie")?.split(";")[0], text: await r.text() };
};

await run(async () => {
  const ada = member("ada@example.com"), bob = member("bob@example.com");
  const team = (await ask(ada, "GET", "/api/teams")).json[0].id, at = `/v1/teams/${team}`;
  const invite = (email, role = "developer", who = ada) => ask(who, "POST", `${at}/invite_team_member`, { email, role });
  const pending = async () => (await ask(ada, "GET", `${at}/list_pending_invites`)).json.items;
  const members = async () => (await ask(ada, "GET", `${at}/list_members`)).json.items;

  ok("who is not in the team cannot invite", (await invite("x@example.com", "admin", bob)).status === 404);
  ok("custom roles are refused", (await invite("x@example.com", "custom")).status === 400);
  ok("so is what is no address", (await invite("nobody")).status === 400);
  ok("so is who is in it", (await invite("ada@example.com")).status === 400);
  const old = await invite("Cy@Example.com"), cy = await invite("cy@example.com");
  ok("an invitation is a link", cy.status === 200 && cy.json.link.startsWith(`${control}/invite/`), cy);
  ok("and waits", JSON.stringify(await pending()) === JSON.stringify([{ email: "cy@example.com", expired: false, role: "developer" }]), await pending());
  ok("a newer one replaces it", (await visit(old.json.link)).status === 404);
  const page = await visit(cy.json.link);
  ok("the page asks a new person for a password", page.status === 200 && page.text.includes("new-password") && page.text.includes("cy@example.com"), page);
  ok("a form from elsewhere is refused", (await visit(cy.json.link, { form: { password: "a long password" }, origin: "http://app.localhost" })).status === 403);
  ok("so is a short password, and the link stays", (await visit(cy.json.link, { form: { password: "short" } })).status === 400 && (await visit(cy.json.link)).status === 200);
  const joined = await visit(cy.json.link, { form: { password: "cy has a password" } });
  ok("who joins is signed in", joined.status === 303 && joined.to === "/account" && (await visit("/account", { cookie: joined.cookie })).text.includes("cy@example.com"), joined);
  ok("and in the team, in the role", (await members()).find((m) => m.email === "cy@example.com")?.role === "developer" && (await pending()).length === 0, await members());
  ok("the link works once", (await visit(cy.json.link)).status === 404);

  // Bob has a team and a token, and no password.
  const taken = (await invite("bob@example.com", "admin")).json.link;
  ok("nobody chooses a password for an account that exists", (await visit(taken)).status === 403 && (await visit(taken, { form: { password: "chosen by another" } })).status === 403 && (await sql("SELECT password FROM members WHERE email = 'bob@example.com'"))[0].password === null);
  const own = await visit(command("member", "link", "bob@example.com", "--control-url", control), { form: { password: "bob has a password" } });
  ok("with a password he has to give it", (await visit(taken)).text.includes("current-password") && (await visit(taken, { form: { password: "wrong password" } })).status === 403);
  ok("unless he is signed in", !(await visit(taken, { cookie: own.cookie })).text.includes("type=password"));
  ok("another person who is signed in is not him", (await visit(taken, { cookie: joined.cookie })).text.includes("current-password"));
  ok("he joins with one click", (await visit(taken, { cookie: own.cookie, form: { join: "1" } })).status === 303 && (await members()).find((m) => m.email === "bob@example.com")?.role === "admin");

  await invite("dee@example.com");
  ok("an invitation is cancelled", (await ask(ada, "POST", `${at}/cancel_team_member_invite`, { email: "dee@example.com" })).status === 200 && (await pending()).length === 0);
  ok("once", (await ask(ada, "POST", `${at}/cancel_team_member_invite`, { email: "dee@example.com" })).status === 404);
  const late = (await invite("eli@example.com")).json.link;
  await sql("UPDATE invites SET expires = 1700000000000 + 100000000000 WHERE email = 'eli@example.com'");
  await sql("UPDATE invites SET expires = (extract(epoch FROM now()) * 1000)::bigint - 1000 WHERE email = 'eli@example.com'");
  ok("an old one is over", (await visit(late)).status === 404 && (await pending())[0].expired === true);

  const [a, b, c] = ["ada", "bob", "cy"].map((n) => n + "@example.com"), id = async (e) => (await members()).find((m) => m.email === e)?.id;
  const [ia, ib, ic] = [await id(a), await id(b), await id(c)];
  const remove = (who, memberId) => ask(who, "POST", `${at}/remove_team_member`, { memberId });
  ok("an admin removes a member", (await remove(bob, ic)).status === 200 && (await id(c)) === undefined);
  ok("who then sees nothing of the team", (await ask(bob, "GET", `${at}/projects`)).status === 200 && !(await visit("/account", { cookie: joined.cookie })).text.includes("Teams: ada"));
  ok("somebody may leave", (await remove(bob, ib)).status === 200 && (await ask(bob, "GET", `${at}/projects`)).status === 404);
  ok("but not the last admin", (await remove(ada, ia)).status === 400 && (await id(a)) === ia);
  const log = (await ask(ada, "GET", `${at}/list_audit_log_events`)).json.items.map((e) => e.action);
  ok("all of it is in the audit log", ["member:invite", "member:join", "member:cancelInvitation", "member:remove"].every((x) => log.includes(x)), log);
});
