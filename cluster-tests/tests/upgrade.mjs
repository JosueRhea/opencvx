// A database with data gets a new schema while nodes of two versions serve it, one is killed on the way,
// and a version that has become too old stops and stays away.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "../lib/client.mjs";
import { BIN, startCluster, deploy, call, sleep, until, load } from "../lib/cluster.mjs";

const repo = path.resolve(import.meta.dirname, "../..");

/// opencvx as it is here, but with more steps in its schema.
function version(dir, steps) {
  fs.mkdirSync(dir);
  for (const d of ["native", "runtime", "sql", "node-executor", "deploy"]) fs.cpSync(path.join(repo, d), path.join(dir, d), { recursive: true, filter: (p) => !p.startsWith(path.join(repo, "native/build/")) });
  const schema = path.join(dir, "sql/schema.sql");
  let n = 1 + (fs.readFileSync(schema, "utf8").match(/^--@/gm)?.length ?? 0);
  for (const s of steps) fs.appendFileSync(schema, `--@ ${++n} ${s.replace("oldest=me", `oldest=${n}`)}\n`);
  const build = path.join(dir, "native/build"), bin = path.join(dir, "opencvx");
  execFileSync("sh", [path.join(dir, "native/build.sh")], { env: { ...process.env, JSX_INSTALL_DIR: build }, stdio: ["ignore", "ignore", "inherit"] });
  fs.copyFileSync(BIN, bin);
  if (process.platform === "darwin") {
    const old = execFileSync("otool", ["-L", bin]).toString().match(/\S*libjsx\.dylib/)[0];
    execFileSync("install_name_tool", ["-change", old, path.join(build, "libjsx.dylib"), bin], { stdio: "ignore" });
    execFileSync("codesign", ["-f", "-s", "-", bin], { stdio: "ignore" });
  } else {
    const old = execFileSync("patchelf", ["--print-needed", bin]).toString().match(/\S*libjsx\.so/)[0];
    execFileSync("patchelf", ["--replace-needed", old, path.join(build, "libjsx.so"), bin]);
  }
  return { bin, schema: n };
}

const ADD = [
  "a column that new nodes fill\nALTER TABLE commits ADD COLUMN extra text;",
  "alone, an index\nDROP INDEX IF EXISTS docs_later;\nCREATE INDEX CONCURRENTLY docs_later ON docs (dep, ts);",
];

export default async (t, flag) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencvx-upgrade-"));
  let c;
  const failed = [];
  try {
    const next = version(path.join(dir, "next"), ADD), last = version(path.join(dir, "last"), [...ADD, "oldest=me what the first version still used\nALTER TABLE commits DROP COLUMN extra;"]);
    c = await startCluster({ nodes: 3, workers: 3 });
    await deploy(c.url, c.keys.main);
    const rows = +flag("rows", 1000000);
    await c.sql(`INSERT INTO docs SELECT d.id, 9999, decode(md5(n::text), 'hex'), 5 + n, '{}' FROM deployments d, generate_series(1, ${rows}) n`);
    const at = async () => { const [v] = await c.sql("SELECT version, oldest, (SELECT count(*)::int FROM pg_index WHERE indexrelid = to_regclass('docs_later') AND indisvalid) AS index FROM schema_version"); return `${v.version} ${v.oldest} ${v.index}`; };
    const base = next.schema - 2;
    t.check("a new database has the newest schema", (await at()) === `${base} 1 0`, await at());

    let on = true, serial = 0, slowest = 0;
    const wrote = [];
    const watcher = new Client(c.url);
    // Many short lists: one query may not read them all.
    const qs = Array.from({ length: 16 }, (_, i) => watcher.watch("work:list", { box: `u${i}` }));
    const writers = Array.from({ length: 4 }, async () => {
      while (on) {
        const n = serial++, t0 = Date.now();
        try { await call(c.url, "mutation", "work:put", { box: `u${n % 16}`, body: n }); wrote.push(n); } catch (e) { failed.push(e.message.slice(0, 200)); }
        slowest = Math.max(slowest, Date.now() - t0);
        await sleep(5);
      }
    });
    const restart = async (n, bin) => {
      // The last upgrade ends all others by themselves, perhaps before we ask.
      if (n.status() === null) {
        const gone = new Promise((r) => n.p.child.once("exit", r));
        n.signal("SIGTERM");
        await gone;
      }
      n.bin = bin;
      await n.start(false);
    };
    const well = (n) => until(async () => { try { return (await fetch(`${n.url}/_opencvx/health`)).ok; } catch { return false; } }, 60000, 50);
    const [a, b, old] = c.nodes;
    const was = old.bin;

    // The first new node dies while it builds the index. The next one finishes.
    await restart(a, next.bin);
    const building = await until(async () => (await c.sql("SELECT 1 FROM pg_stat_progress_create_index")).length, 20000, 2);
    a.signal("SIGKILL");
    t.check("a node is killed while it changes the schema", !!building && (await at()).startsWith(`${base + 1} 1`), await at());
    const t0 = Date.now();
    await Promise.all([a.start(false), restart(b, next.bin)]);
    t.check("two others finish it", (await well(a)) && (await well(b)) && (await at()) === `${base + 2} 1 1`, `${await at()} after ${Date.now() - t0} ms with ${rows} more documents`);
    t.check("the old node goes on", old.status() === null);
    await restart(old, was);
    t.check("and may even start again", await well(old));
    const during = failed.length;
    t.check("nobody noticed", during === 0, `${wrote.length} writes, ${during} failed ${[...new Set(failed)].slice(0, 3).join("; ")}; slowest ${slowest} ms`);

    // The next version takes away what the old one needs, against the rules, because an old node still runs.
    await restart(b, last.bin);
    t.check("a version that cannot work with the new schema stops by itself", await until(() => old.status() !== null, 10000), `${old.status()}; ${await at()}`);
    await old.start(false);
    await until(() => old.status() !== null, 10000);
    t.check("and does not start again", old.status() === "exited with 1" && fs.readFileSync(old.log, "utf8").includes("too old for the database"), old.status());
    await well(b);
    c.lb.out(2);
    await restart(a, last.bin);
    await well(a);
    on = false;
    await Promise.all(writers);
    const have = () => qs.flatMap((q) => watcher.state[q] ?? []).sort((x, y) => x - y);
    const lost = () => { const h = new Set(have()); return wrote.filter((n) => !h.has(n)); };
    t.check("every acknowledged write is there, once", await until(() => lost().length === 0 && new Set(have()).size === have().length, 10000), `${wrote.length} writes, ${lost().length} missing; load ${load()}`);
    watcher.close();
  } finally {
    await c?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
