// The dashboard as a person uses it, in a real browser: from the link of the first person to deleting the project.
//   (cd dashboard && npm ci && npx playwright install chromium && npm run build) && node control-tests/dashboard.mjs
// SHOTS=DIRECTORY keeps a picture after every step, in both appearances and as on a phone.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "../dashboard/node_modules/playwright/index.mjs";
import { app, ask, cli, command, control, convex, ok, run, until, work } from "./rig.mjs";
import { spawn } from "node:child_process";

const password = "correct horse battery";

await run(async () => {
  const chrome = await chromium.launch();
  const complaints = [];
  const open = async () => {
    const page = await (await chrome.newContext({ viewport: { width: 1360, height: 850 }, acceptDownloads: true })).newPage();
    page.setDefaultTimeout(6000);
    // Refusals that a step provokes appear in the console too, as failed requests.
    page.on("console", (m) => m.type() === "error" && !/status of 4\d\d|\[CONVEX M/.test(m.text()) && complaints.push(m.text()));
    page.on("pageerror", (e) => complaints.push(e.stack));
    return page;
  };
  let p = await open(), shots = 0;
  const picture = async (name) => {
    if (!process.env.SHOTS) return;
    fs.mkdirSync(process.env.SHOTS, { recursive: true });
    const at = path.join(process.env.SHOTS, `${String(++shots).padStart(2, "0")}-${name.replace(/\W+/g, "-").slice(0, 40)}`);
    await p.waitForTimeout(400);
    for (const [kind, width, colorScheme] of [["light", 1360, "light"], ["dark", 1360, "dark"], ["phone", 390, "light"]]) {
      await p.setViewportSize({ width, height: 850 });
      await p.emulateMedia({ colorScheme });
      await p.waitForTimeout(250);
      await p.screenshot({ path: `${at}-${kind}.png` });
    }
    await p.setViewportSize({ width: 1360, height: 850 });
    await p.emulateMedia({ colorScheme: "light" });
  };
  /// One thing that somebody does, and what they must see afterwards.
  const step = async (name, what) => {
    try {
      const seen = await what();
      ok(name, seen !== false, "not seen");
      await picture(name);
    } catch (e) {
      ok(name, false, `${e.message.slice(0, 600)}\n${(await p.locator("body").innerText().catch(() => "")).slice(0, 600)}`);
      if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, `failed-${++shots}.png`) });
      await p.keyboard.press("Escape");
      await p.keyboard.press("Escape");
    }
  };
  const button = (name, within = p) => within.getByRole("button", { name, exact: true });
  const dialog = () => p.getByRole("dialog").or(p.getByRole("alertdialog")).last();
  const field = (label) => p.getByLabel(label, { exact: true });
  const see = (text, within = p) => within.getByText(text).first().waitFor();
  const gone = (text) => p.getByText(text).first().waitFor({ state: "hidden" });
  const pick = async (label, option) => { await p.getByLabel(label, { exact: true }).click(); await p.getByRole("option", { name: option }).click(); };
  const row = (text) => p.locator("li, div").filter({ hasText: text }).filter({ has: p.getByRole("button") }).last();

  // ---- Somebody new ------------------------------------------------------------------------------------
  const link = command("member", "link", "ada@example.com", "--control-url", control);
  await step("the first person chooses a password", async () => {
    await p.goto(link);
    await field("New password").fill("short");
    await button("Continue").click();
    await see(/10 characters/);
    await field("New password").fill(password);
    await button("Continue").click();
    await p.waitForURL("**/t/ada");
    await see("No projects yet");
  });
  await step("signs out, and in", async () => {
    await p.getByRole("button", { name: /ada@example.com/ }).click();
    await p.getByRole("menuitem", { name: "Sign out" }).click();
    await p.waitForURL("**/login");
    await p.goto(`${control}/account`);
    await p.waitForURL("**/login?next=*");
    await field("Email").fill("ada@example.com");
    await field("Password").fill("wrong wrong wrong");
    await button("Sign in").click();
    await p.getByRole("alert").waitFor();
    await field("Password").fill(password);
    await button("Sign in").click();
    await p.waitForURL("**/account");
  });
  await step("makes a project", async () => {
    await p.goto(`${control}/t/ada`);
    await button("New project").first().click();
    await field("Name").fill("Shop");
    await button("Create").click();
    await p.waitForURL("**/t/ada/p/shop");
  });
  await step("which has production, and gets a deployment for staging", async () => {
    await see("Production");
    await button("New deployment").first().click();
    await p.getByLabel(/^Reference/).fill("staging");
    await button("Create", dialog()).click();
    await p.waitForURL("**/d/*");
    await p.goto(`${control}/t/ada/p/shop`);
    await see(/staging/);
  });

  // ---- The CLI, logged in by the browser ---------------------------------------------------------------
  const shop = app("shop"), home = path.join(work, "home");
  fs.writeFileSync(path.join(shop, "convex/schema.ts"), `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ text: v.optional(v.string()), n: v.optional(v.int64()) }).index("by_n", ["n"]) });\n`);
  fs.appendFileSync(path.join(shop, "convex/hello.ts"), `export const fail = mutation({ args: {}, handler: async () => { console.warn("careful now"); throw new Error("no more stock"); } });\nexport const later = mutation({ args: {}, handler: async (ctx) => { await ctx.scheduler.runAfter(864e5, "hello:add" as any, {}); } });\n`);
  fs.writeFileSync(path.join(shop, "convex/crons.ts"), `import { cronJobs } from "convex/server";\nconst crons = cronJobs();\ncrons.daily("every night", { hourUTC: 3, minuteUTC: 0 }, "hello:add" as any, {});\nexport default crons;\n`);
  await step("logs the CLI in", async () => {
    const env = { PATH: process.env.PATH, HOME: home, CI: "1", CONVEX_PROVISION_HOST: control };
    const login = spawn(process.execPath, [cli, "login", "--no-open", "--device-name", "laptop", "--override-auth-url", control], { cwd: shop, env });
    let said = "";
    for (const s of [login.stdout, login.stderr]) s.on("data", (x) => (said += x));
    const ended = new Promise((f) => login.on("close", f));
    const code = await until(() => said.match(/[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0], (x) => x);
    await p.goto(`${control}/device?code=${code}`);
    await see(code);
    await button("Log it in").click();
    if ((await ended) !== 0) throw new Error(said);
  });
  await step("whose token is in the account", async () => { await p.goto(`${control}/account`); await see(/laptop/); });
  const pushed = await convex(shop, ["dev", "--once", "--configure", "existing", "--project", "shop", "--dev-deployment", "cloud", "--team", "ada"]);
  ok("which deploys", pushed.code === 0, pushed.text);
  const name = fs.readFileSync(path.join(shop, ".env.local"), "utf8").match(/dev:([\w-]+)/)[1], at = `${control}/d/${name}`;

  // ---- A deployment ------------------------------------------------------------------------------------
  await step("its overview, which counts what the CLI has called", async () => {
    const called = await convex(shop, ["run", "hello:who"]);
    if (called.code !== 0) throw new Error(called.text);
    // The node writes its counts down after a moment, and the page asks again after half a minute.
    await until(async () => { await p.goto(at); return p.getByRole("link", { name: /^hello:who: \d+ calls?, 0 failed$/ }).waitFor({ timeout: 1500 }).then(() => true, () => false); }, (x) => x);
    await see("Calls this hour");
    await see("Connected clients");
  });
  await step("documents: one is added", async () => {
    await p.goto(`${at}/data/notes`);
    await see("This table is empty");
    await button("Add document").click();
    await field("Document").fill('[{ text: "first", n: 1n }, { text: "second", n: 2n }, { text: "third" }]');
    await button("Save").click();
    await see("3 documents");
    await p.getByRole("cell", { name: "second", exact: true }).waitFor();
  });
  await step("what the schema forbids is refused, with the reason", async () => {
    await button("Add document").click();
    await field("Document").fill("{ text: 5 }");
    await button("Save").click();
    await see(/does not match/, p.getByRole("alert"));
    await button("Cancel").click();
  });
  await step("one is changed", async () => {
    await p.getByRole("cell", { name: "first", exact: true }).click();
    await field("Document").fill('{ text: "changed", n: 1n }');
    await button("Save").click();
    await p.getByRole("cell", { name: "changed", exact: true }).waitFor();
  });
  await step("they are filtered", async () => {
    const cell = (name) => p.getByRole("cell", { name, exact: true });
    const filter = async (text) => { await field("Filter").fill(text); await field("Filter").press("Enter"); };
    // The field holds whole numbers of 64 bits, and nobody has to say so.
    await filter("n = 2");
    await cell("changed").waitFor({ state: "hidden" });
    await cell("second").waitFor();
    await button("Remove n = 2n").click();
    await cell("changed").waitFor();
    await filter("text = second");
    await cell("changed").waitFor({ state: "hidden" });
    await filter("n = undefined");
    await see("Nothing matches");
    await field("Filter").press("Backspace");
    await field("Filter").press("Backspace");
    await cell("changed").waitFor();
    await filter("hello");
    await see(/Write a field, a comparison and a value/);
    await field("Filter").fill("");
  });
  await step("some are deleted", async () => {
    await p.getByRole("row", { name: /third/ }).getByRole("checkbox").click();
    await button("Delete 1").click();
    await button("Delete", dialog()).click();
    await see("2 documents");
  });
  await step("the schema and the indexes", async () => {
    await button("Schema").click();
    const details = p.getByRole("complementary", { name: "Details" });
    await see("by_n", details);
    await see("int64", details);
    await button("Close the details").click();
    await details.waitFor({ state: "hidden" });
  });
  await step("a table is made and deleted", async () => {
    await button("New table").click();
    await field("Name").fill("extra");
    await button("Create").click();
    await p.waitForURL("**/data/extra");
    await button("More about this table").click();
    await p.getByRole("menuitem", { name: "Delete the table" }).click();
    ok("  only after typing its name", await button("Delete the table", dialog()).isDisabled());
    await dialog().getByRole("textbox").fill("extra");
    await button("Delete the table", dialog()).click();
    await gone("extra");
    await p.getByRole("navigation", { name: "Open" }).getByRole("link", { name: "extra" }).waitFor({ state: "hidden" });
  });
  const call = async (fn) => { await p.goto(`${at}/functions`); await p.locator("main").getByRole("link", { name: new RegExp(`\\b${fn}\\b`) }).click(); await button("Run").click(); };
  await step("a function is run", async () => { await call("who"); await see(/hello from shop, 2 notes/); });
  await step("one that fails says why, and what it logged", async () => { await call("fail"); await see(/no more stock/); await see(/careful now/, p.locator("main")); });
  await step("it is counted as failed, there and in the overview", async () => {
    await until(async () => { await p.goto(at); return p.getByRole("link", { name: /^hello:fail: 1 call, 1 failed$/ }).waitFor({ timeout: 1500 }).then(() => true, () => false); }, (x) => x);
    await see(/no more stock/, p.locator("main"));
    // Everything that the server counted comes in a few requests: it may be far away.
    const asked = [];
    p.on("request", (r) => r.method() !== "OPTIONS" && r.url().includes("/api/app_metrics/") && asked.push(r.url()));
    await p.reload();
    await see("No rows were read in the last hour.");
    if (asked.length > 5 || asked.some((u) => !u.endsWith("/many"))) throw new Error(asked.join("\n"));
    await p.getByRole("link", { name: /^hello:fail: / }).click();
    await see("100 %", p.locator("main"));
  });
  await step("anything is found by its name", async () => {
    await p.keyboard.press("ControlOrMeta+k");
    await field("Find").fill("notes");
    await field("Find").press("Enter");
    await p.waitForURL("**/data/notes");
    await p.getByRole("navigation", { name: "Open" }).getByRole("link", { name: "hello:fail" }).click();
    await p.waitForURL("**/functions/hello%3Afail");
    await button("Close hello:fail").click();
    await p.getByRole("navigation", { name: "Open" }).getByRole("link", { name: "hello:fail" }).waitFor({ state: "hidden" });
    if (p.url().includes("fail")) return false;
  });
  await step("the logs have it", async () => {
    await p.goto(`${at}/logs`);
    await p.getByRole("button", { name: /hello:fail/ }).first().waitFor();
    await p.getByRole("button", { name: /hello:fail/ }).first().click();
    await see(/careful now/, p.getByRole("complementary", { name: "Details" }));
  });
  await step("the logs are below every page, too", async () => {
    await p.goto(`${at}/usage`);
    await p.getByRole("region", { name: "Logs" }).getByRole("button", { name: /hello:fail/ }).first().waitFor();
    await see("Function calls");
  });
  await step("a file is uploaded, opened and deleted", async () => {
    await p.goto(`${at}/files`);
    await see("No files yet");
    await p.locator("input[type=file]").setInputFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("of mine") });
    await see(/text\/plain/);
    const url = await p.locator("main a[target=_blank]").getAttribute("href");
    if ((await (await fetch(url)).text()) !== "of mine") return false;
    await p.getByRole("button", { name: /^Delete / }).click();
    await button("Delete", dialog()).click();
    await see("No files yet");
  });
  await step("what is scheduled can be canceled", async () => {
    await call("later");
    await see("null");
    await p.goto(`${at}/schedules`);
    await see("every night");
    await button("Cancel all").click();
    await button("Cancel all", dialog()).click();
    await see("Nothing waits");
  });
  let backup;
  await step("a backup is made and downloaded", async () => {
    await p.goto(`${at}/backups`);
    await button("Back up now").click();
    await p.getByRole("menuitem").first().click();
    await button("Restore").waitFor();
    const [file] = await Promise.all([p.waitForEvent("download"), button("Download").click()]);
    backup = fs.readFileSync(await file.path());
    return backup.subarray(0, 2).toString() === "PK";
  });
  await step("and restored, over what came later", async () => {
    await p.goto(`${at}/data/notes`);
    await button("Add document").click();
    await field("Document").fill('{ text: "too late" }');
    await button("Save").click();
    await see("3 documents");
    await p.goto(`${at}/backups`);
    await button("Restore").click();
    await button("Go on").click();
    await p.getByRole("button", { name: /Replace the data/ }).click();
    if (await dialog().isVisible().catch(() => false)) await dialog().getByRole("button").last().click();
    await see(/Done|Finished|Completed|complete/i, p.locator("section").filter({ hasText: "Restores and imports" }));
    await p.goto(`${at}/data/notes`);
    await see("2 documents");
  });
  await step("the downloaded file is imported, over what came later", async () => {
    await p.goto(`${at}/data/notes`);
    await button("Add document").click();
    await field("Document").fill('{ text: "too late again" }');
    await button("Save").click();
    await see("3 documents");
    await p.goto(`${at}/backups`);
    await p.locator("input[type=file]").setInputFiles({ name: "backup.zip", mimeType: "application/zip", buffer: backup });
    await button("Replace the data").click();
    // The restore above is done too, so the newest one has to be.
    await see("Done", p.locator("section").filter({ hasText: "Restores and imports" }).locator("div").filter({ hasText: /^Import/ }));
    await p.goto(`${at}/data/notes`);
    await see("2 documents");
  });
  await step("backups by themselves", async () => {
    await p.goto(`${at}/backups`);
    await button("Turn on").click();
    await pick("Keep each for", "14 days");
    await button("Save").click();
    await see("Every day");
  });
  await step("a domain tells which record it needs", async () => {
    await p.goto(`${at}/domains`);
    await button("Add a domain").first().click();
    await field("Domain").fill("api.friend.test");
    await button("Add", dialog()).click();
    await see("CNAME");
    await button("Remove").click();
    await button("Remove", dialog()).click();
    await see("None yet");
  });
  await step("a log stream", async () => {
    await p.goto(`${at}/log-streams`);
    await button("Add a stream").first().click();
    await button("Webhook").click();
    await field("Address").fill("https://logs.example.com/in");
    await button("Add", dialog()).click();
    await see("https://logs.example.com/in");
  });
  await step("environment variables", async () => {
    await p.goto(`${at}/settings`);
    await button("Add").click();
    await field("Name").fill("GREETING");
    await field("Value").fill("good day");
    await button("Save", dialog()).click();
    await see("GREETING");
    await button("Paste many").click();
    await field("Variables").fill("# mine\nA=1\nB=\"two words\"\n");
    await button("Save", dialog()).click();
    await button("Change B").waitFor();
    await call("who");
    await see(/good day from shop/);
  });
  await step("a deploy key works", async () => {
    await p.goto(`${at}/settings`);
    await button("New key").click();
    await field("What it is for").fill("GitHub");
    await button("Create", dialog()).click();
    const key = await dialog().locator("pre").innerText();
    const ran = await convex(shop, ["run", "hello:who"], { env: { CONVEX_DEPLOY_KEY: key } });
    if (!/good day/.test(ran.text)) throw new Error(ran.text);
    await button("Done").click();
    await see("GitHub");
  });
  await step("it is paused, and goes on", async () => {
    await button("Pause").click();
    if (await dialog().isVisible().catch(() => false)) await dialog().getByRole("button").last().click();
    await see(/^It is paused$/);
    await p.getByRole("button", { name: /Go on|Resume/ }).click();
    await gone(/^It is paused$/);
  });
  await step("the history tells all of that", async () => { await p.goto(`${at}/history`); await see("Functions deployed"); await see(/A, B|environment variable/i); });

  // ---- Other people ------------------------------------------------------------------------------------
  let invitation;
  await step("somebody is invited", async () => {
    await p.goto(`${control}/t/ada/members`);
    await button("Invite").click();
    await field("Email").fill("bob@example.com");
    await button("Make a link").click();
    invitation = await dialog().locator("pre").innerText();
    await button("Done").click();
    await see("bob@example.com");
  });
  const mine = p;
  p = await open();
  await step("who chooses a password and is in", async () => {
    await p.goto(invitation);
    await see(/Join/);
    await field("New password").fill("another password");
    await button("Join").click();
    await p.waitForURL("**/t/ada");
    await see("Shop");
  });
  await step("but may not touch production", async () => {
    await p.goto(`${control}/t/ada/p/shop`);
    await see("Production");
    await p.getByRole("link").filter({ hasText: "Production" }).first().click();
    await see(/not|admin/i, p.locator("main"));
  });
  p = mine;
  await step("until they are removed", async () => {
    await p.goto(`${control}/t/ada/members`);
    await button("What to do with bob@example.com").click();
    await p.getByRole("menuitem", { name: /Remove/ }).click();
    await button("Remove", dialog()).click();
    await gone("bob@example.com");
  });
  await step("tokens of the team", async () => {
    await p.goto(`${control}/t/ada/settings`);
    await button("New token").click();
    await field("What it is for").fill("CI");
    await button("Create", dialog()).click();
    const token = await dialog().locator("pre").innerText();
    const r = await ask(token, "GET", "/v1/token_details");
    if (r.status !== 200) throw new Error(r.text);
    await button("Done").click();
    await see("CI");
  });
  await step("the audit log", async () => { await p.goto(`${control}/t/ada/audit`); await see(/project/i); });

  // ---- The project -------------------------------------------------------------------------------------
  await step("default variables and preview keys", async () => {
    await p.goto(`${control}/t/ada/p/shop/settings`);
    await button("Add").click();
    await field("Name").fill("SHARED");
    await field("Value").fill("yes");
    await button("Save", dialog()).click();
    await see("SHARED");
    await button("New key").click();
    await field("What it is for").fill("Vercel");
    await button("Create", dialog()).click();
    await see(/preview:/, dialog());
    await button("Done").click();
    await see("Vercel");
  });
  await step("it gets another name", async () => {
    await button("Rename").click();
    await field("Name").fill("Store");
    await field("Slug").fill("store");
    await button("Save", dialog()).click();
    await p.waitForURL("**/p/store/settings");
  });
  await step("a deployment is deleted", async () => {
    await p.goto(`${at}/settings`);
    await button("Delete").last().click();
    await dialog().getByRole("textbox").fill(name);
    await button("Delete everything", dialog()).click();
    await p.waitForURL("**/t/ada/p/store");
    await gone(name);
  });
  await step("and the project", async () => {
    await p.goto(`${control}/t/ada/p/store/settings`);
    await button("Delete the project").click();
    await dialog().getByRole("textbox").fill("store");
    await button("Delete everything", dialog()).click();
    await p.waitForURL("**/t/ada");
    await see("No projects yet");
  });
  await step("what is not there says so", async () => { await p.goto(`${control}/d/nobody-here-1`); await see(/not found|no deployment|not exist|find/i); });
  await step("the password is changed", async () => {
    await p.goto(`${control}/account`);
    await button("Change password").click();
    await field("Password until now").fill(password);
    await field("New password").fill("a third password");
    await button("Change it").click();
    await see(/changed|signed out/i);
  });
  ok("the browser complains about nothing", complaints.length === 0, complaints.slice(0, 5).join("\n"));
  await chrome.close();
});
