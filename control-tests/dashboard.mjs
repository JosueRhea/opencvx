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
    const page = await (await chrome.newContext({ viewport: { width: 1360, height: 850 }, acceptDownloads: true, permissions: ["clipboard-read", "clipboard-write"] })).newPage();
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
    await see("What are you building?");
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
  let production;
  await step("makes a project", async () => {
    await p.goto(`${control}/t/ada`);
    await field("Name of the project").fill("Shop");
    await button("Create the project").click();
    await p.waitForURL("**/t/ada/p/shop");
  });
  await step("which says how to begin", async () => { await see(`opencvx login ${control}`); await see("opencvx dev --project ada/shop"); await see("Waiting for your login"); });
  await step("its production is empty, and gives a key to change that", async () => {
    await p.getByRole("link", { name: /^Production, / }).click();
    await see("Nothing is deployed here yet");
    production = p.url().split("/d/")[1];
    await see("opencvx deploy");
    if (await p.getByRole("region", { name: "Logs" }).count()) throw new Error("the logs of nothing");
    await button("Make a deploy key").click();
    await see(/CONVEX_DEPLOY_KEY='prod:/);
    await see(`CONVEX_PROVISION_HOST=${control}`);
  });
  await step("which has production, and gets a deployment for staging", async () => {
    await p.goto(`${control}/t/ada/p/shop`);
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
  fs.appendFileSync(path.join(shop, "convex/hello.ts"), `import { action } from "./_generated/server";\nimport { v } from "convex/values";\nexport const both: any = action({ args: {}, handler: async (ctx) => { await ctx.runMutation("hello:write" as any, { text: "from an action" }); console.log("line one of both"); } });\nexport const write = mutation({ args: { text: v.string(), n: v.optional(v.int64()) }, handler: async (ctx, args) => { console.log("wrote " + args.text); return args.text; } });\nexport const me = query({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.name ?? "nobody" });\nexport const race = mutation({ args: {}, handler: async (ctx) => { const all = await ctx.db.query("notes").withIndex("by_n", (q) => q.eq("n", 777n)).collect(); for (const x of all) await ctx.db.delete(x._id); await ctx.db.insert("notes", { n: 777n }); } });\nexport const tidy = mutation({ args: {}, handler: async (ctx) => { for (const x of await ctx.db.query("notes").withIndex("by_n", (q) => q.eq("n", 777n)).collect()) await ctx.db.delete(x._id); } });\nexport const fail = mutation({ args: {}, handler: async () => { console.warn("careful now"); throw new Error("no more stock"); } });\nexport const later = mutation({ args: {}, handler: async (ctx) => { await ctx.scheduler.runAfter(864e5, "hello:add" as any, {}); } });\n`);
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
  await step("which the project has noticed", async () => { await p.goto(`${control}/t/ada/p/shop`); await see("Waiting for the first deploy"); if (await p.getByText(`opencvx login ${control}`).count()) throw new Error("it still asks for a login"); });
  await step("whose token is in the account", async () => { await p.goto(`${control}/account`); await see(/laptop/); });
  await p.goto(`${control}/t/ada/p/shop`);
  const pushed = await convex(shop, ["dev", "--once", "--configure", "existing", "--project", "shop", "--dev-deployment", "cloud", "--team", "ada"]);
  ok("which deploys", pushed.code === 0, pushed.text);
  const name = fs.readFileSync(path.join(shop, ".env.local"), "utf8").match(/dev:([\w-]+)/)[1], at = `${control}/d/${name}`;

  await step("which the open page notices", async () => {
    await p.getByRole("link", { name: `Your development, ${name}` }).waitFor();
    await gone("Connect your app");
    await button("Connect a folder").click();
    await see("opencvx dev --project ada/shop", dialog());
    const box = await dialog().boundingBox(), code = await dialog().locator("pre").first().boundingBox();
    if (code.x + code.width > box.x + box.width) throw new Error("the commands do not fit into the dialog");
    await p.keyboard.press("Escape");
  });
  await step("a quiet overview offers functions instead of empty charts", async () => {
    await p.goto(at);
    await see("Nothing ran in the last hour");
    if (await p.getByText(/Calls by kind|Slowest functions|Rows written/).count()) throw new Error("charts of nothing");
    await p.locator("main").getByRole("link", { name: "hello:who" }).click();
    await p.waitForURL("**/functions/hello%3Awho");
  });

  // ---- A deployment ------------------------------------------------------------------------------------
  await step("its overview, which counts what the CLI has called", async () => {
    const called = await convex(shop, ["run", "hello:who"]);
    if (called.code !== 0) throw new Error(called.text);
    // The node writes its counts down after a moment, and the page asks again after half a minute.
    await until(async () => { await p.goto(at); return p.getByRole("link", { name: /^hello:who: \d+ calls?, 0 failed$/ }).waitFor({ timeout: 1500 }).then(() => true, () => false); }, (x) => x);
    await see("Calls this hour");
    await see("Connected now");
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
    // A filter is in the address.
    await filter("n = undefined");
    await cell("changed").waitFor({ state: "hidden" });
    await cell("third").waitFor();
    await p.reload();
    await cell("third").waitFor();
    if (await cell("changed").isVisible()) return false;
    await button("Remove n = undefined").click();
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
  await step("they are put in the order of an index, and of no other field", async () => {
    const texts = () => p.locator("tbody tr td:nth-child(2)").allInnerTexts();
    const inOrder = async (want) => (await until(async () => (await texts()).join(), (x) => x === want)) === want;
    if (await button("text").count()) return false;
    await button("n").click();
    if (!(await inOrder("third,changed,second"))) throw new Error((await texts()).join());
    await button("n").click();
    if (!(await inOrder("second,changed,third"))) throw new Error((await texts()).join());
    await button("_creationTime").click();
    return inOrder("third,second,changed");
  });
  await step("a field is changed where it stands", async () => {
    const change = async (of, name, to, key = "Enter") => {
      const at = p.getByRole("row").filter({ has: p.getByRole("cell", { name: of, exact: true }) }).first();
      const pencil = await at.getByRole("button", { name: new RegExp(`^Change ${name} of`), includeHidden: true }).elementHandle();
      await (await pencil.evaluateHandle((b) => b.closest("td"))).hover();
      await pencil.click();
      // Under the mouse the button is a part of the name of its cell.
      await p.mouse.move(0, 0);
      await p.getByRole("textbox", { name: new RegExp(`^${name} of`) }).fill(to);
      await p.getByRole("textbox", { name: new RegExp(`^${name} of`) }).press(key);
    };
    const cell = (name) => p.getByRole("cell", { name, exact: true });
    await change("second", "text", "never", "Escape");
    await cell("second").waitFor();
    await change("second", "text", "2");
    await cell("2").first().waitFor();
    // What the schema forbids is told, and the others stay as they were.
    await change("third", "n", '"no"');
    await see(/^Failed to insert or update a document/);
    await p.keyboard.press("Escape");
    await change("third", "n", "5");
    await cell("5").waitFor();
    await cell("changed").waitFor();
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
  await step("its arguments are there already, and those from before", async () => {
    await p.goto(`${at}/functions/hello%3Awrite`);
    await until(() => field("Arguments").inputValue(), (x) => /text: ""/.test(x));
    if (!/\/\/ n: 0n/.test(await field("Arguments").inputValue())) throw new Error(await field("Arguments").inputValue());
    await button("Run").click();
    await see('""', p.locator("main pre"));
    await field("Arguments").fill('{ text: "mine" }');
    await field("Arguments").press("ControlOrMeta+Enter");
    await see('"mine"', p.locator("main pre"));
    await p.reload();
    await until(() => field("Arguments").inputValue(), (x) => /mine/.test(x));
    await button("Earlier").click();
    await p.getByRole("menuitem", { name: /text: ""/ }).click();
    return /text: ""/.test(await field("Arguments").inputValue());
  });
  await step("a function sees the user that one plays", async () => {
    await p.goto(`${at}/functions/hello%3Ame`);
    await button("Run").click();
    await see('"nobody"', p.locator("main pre"));
    await p.getByLabel("As a user who is logged in").check();
    await field("User").fill('{ subject: "7", issuer: "https://a.test", name: "Zoë" }');
    await button("Run").click();
    await see('"Zoë"', p.locator("main pre"));
  });
  const code = () => p.getByRole("textbox", { name: "Query" });
  await step("a query is written and run", async () => {
    await p.goto(`${at}/query`);
    await code().fill('db.query("notes")');
    await code().press("ControlOrMeta+Enter");
    await p.getByRole("cell", { name: "changed", exact: true }).waitFor();
    await see("2 entries");
    await p.locator("main").getByRole("button", { name: /^[a-z0-9]{8}…$/ }).first().click();
    await p.getByRole("complementary", { name: "Details" }).getByLabel("Document", { exact: true }).waitFor();
    await button("Close the details").click();
  });
  await step("what one writes at once is not changed by what the page learns later", async () => {
    for (const [where, box] of [["query", code], ["functions/hello%3Alater", () => field("Arguments")]]) {
      await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("typed ")).forEach((k) => localStorage.removeItem(k)));
      await p.goto(`${at}/${where}`);
      await box().waitFor();
      const first = await box().inputValue();
      await p.waitForTimeout(700);
      if ((await box().inputValue()) !== first) return false;
    }
    await p.goto(`${at}/query`);
    if (!(await code().inputValue()).includes('"notes"')) return false;
    await code().fill('db.query("notes")');
    await button("Run").click();
    await see("2 entries");
  });
  await step("one that writes is refused, and the first is still there", async () => {
    await code().fill('await db.insert("notes", {})');
    await button("Run").click();
    await p.locator("main").getByText(/insert/).last().waitFor();
    await code().fill('const all = await db.query("notes").collect();\nreturn all.length;');
    await button("Run").click();
    await until(() => p.locator("main pre").first().innerText(), (x) => x === "2");
    await p.getByRole("button", { name: 'db.query("notes")', exact: true }).click();
    return (await code().inputValue()) === 'db.query("notes")';
  });
  await step("one that fails says why, and what it logged", async () => { await call("fail"); await see(/no more stock/); await see(/careful now/, p.locator("main")); });
  await step("it is counted as failed, there and in the overview", async () => {
    await until(async () => { await p.goto(at); return p.getByRole("link", { name: /^hello:fail: 1 call, 1 failed$/ }).waitFor({ timeout: 1500 }).then(() => true, () => false); }, (x) => x);
    await see(/no more stock/, p.locator("main"));
    // Everything that the server counted comes in a few requests: it may be far away.
    const asked = [];
    let answered = 0;
    const counts = (r) => r.method() !== "OPTIONS" && r.url().includes("/api/app_metrics/");
    p.on("request", (r) => counts(r) && asked.push(r.url()));
    p.on("requestfinished", (r) => counts(r) && answered++);
    await p.reload();
    await see("Calls by kind");
    // What there is nothing of has no chart. The answers that say so have come by then.
    await until(async () => { const n = asked.length; await p.waitForTimeout(300); return n > 0 && n === asked.length && n === answered; }, (x) => x);
    if (await p.getByText("Busiest tables").count()) throw new Error("a chart of nothing");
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
  await step("they are filtered, and the address has it", async () => {
    await button("Failed").click();
    await p.locator("main ol").getByRole("button", { name: /hello:who/ }).first().waitFor({ state: "hidden" });
    await p.waitForURL(/only=failed/);
    await button("All").click();
    await field("Find in the logs").fill("WROTE MINE");
    await p.waitForURL(/q=WROTE/);
    await p.reload();
    await p.locator("main ol").getByRole("button", { name: /hello:write/ }).waitFor();
    if ((await p.locator("main ol").getByRole("button").count()) !== 1) return false;
    await field("Find in the logs").fill("");
    await p.waitForURL((u) => !u.search.includes("q="));
  });
  await step("what comes appears, and fits the filter", async () => {
    await p.goto(`${at}/logs?fn=hello%3Aboth`);
    await see("Nothing matches");
    const ran = await convex(shop, ["run", "hello:both"]);
    if (ran.code !== 0) throw new Error(ran.text);
    await p.locator("main ol").getByRole("button", { name: /hello:both.*line one/ }).waitFor();
    return !(await p.locator("main ol").getByRole("button", { name: /hello:write/ }).count());
  });
  await step("a request is shown with all that it called", async () => {
    await p.locator("main ol").getByRole("button", { name: /hello:both/ }).first().click();
    const tree = p.getByRole("list", { name: "Runs of this request" });
    await tree.getByRole("button", { name: /hello:both/ }).waitFor();
    await tree.getByRole("button", { name: /hello:write/ }).click();
    await see("wrote from an action", p.getByRole("list", { name: "What it said" }));
    await see("hello:both", p.getByRole("complementary", { name: "Details" }).locator("dl"));
  });
  await step("logs are copied: a request, and all that match", async () => {
    const copied = async () => p.evaluate(() => navigator.clipboard.readText());
    await button("Copy this run and all of its request").click();
    await p.getByRole("menuitem", { name: "For an AI" }).click();
    let text = await until(copied, (x) => x.includes("deployment"));
    if (!(text.includes("line one of both") && text.includes("  [log] wrote from an action") && text.includes(name))) throw new Error(text);
    await p.goto(`${at}/logs?only=failed`);
    await p.locator("main ol").getByRole("button", { name: /hello:fail/ }).first().waitFor();
    await p.getByRole("button", { name: /^Copy all that match/ }).click();
    await p.getByRole("menuitem", { name: "As JSON" }).click();
    text = await until(copied, (x) => x.startsWith("["));
    const all = JSON.parse(text);
    return all.length > 0 && all.every((r) => r.error) && all.some((r) => r.function === "hello:fail" && r.lines.some((l) => l.text === "careful now"));
  });
  await step("the same error is one line, with a count", async () => {
    for (let i = 0; i < 2; i++) await convex(shop, ["run", "hello:fail"]);
    await until(() => p.locator("main ol").getByRole("button", { name: /hello:fail/ }).count(), (n) => n >= 3);
    await button("Group").click();
    await p.locator("main ol").getByRole("button", { name: /hello:fail.*3×.*no more stock/ }).waitFor();
    return (await p.locator("main ol").getByRole("button", { name: /hello:fail/ }).count()) === 1;
  });
  await step("write conflicts are in the overview", async () => {
    const url = fs.readFileSync(path.join(shop, ".env.local"), "utf8").match(/^CONVEX_URL="?([^"\s]+)/m)[1];
    const race = (path) => fetch(`${url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, args: {}, format: "json" }) });
    await Promise.all(Array.from({ length: 24 }, () => race("hello:race")));
    await race("hello:tidy");
    await until(async () => { await p.goto(at); return p.getByRole("region", { name: "Worth a look" }).getByText(/hello:race/).first().waitFor({ timeout: 1500 }).then(() => true, () => false); }, (x) => x);
    await see(/had to run again because of other writes/);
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
    await see("Only admins of the team may open it");
    if (await p.getByRole("link").filter({ hasText: "Production" }).count()) throw new Error("a door that is shut looks open");
    // The server decides, whatever the page shows.
    await p.goto(`${control}/d/${production}`);
    await see(/do not have permission/i, p.locator("main"));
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
    await see("What are you building?");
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
