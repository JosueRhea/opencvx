// An import of 40 MB while mutations write to the same deployment. Then another one, whose node is paused for
// longer than its lease and goes on beside its successor, which dies. Each row is there once.
import { startCluster, deploy, call, sleep, until, quantile } from "../lib/cluster.mjs";

const MB = 1024 * 1024, ROWS = 20_000, PART = 6 * MB, PAD = "x".repeat(2000);

export default async (t) => {
  const c = await startCluster({ nodes: 3 });
  const [a, b, third] = c.nodes;
  // The nodes that answer now.
  let able = c.nodes;
  const some = () => able[Math.floor(Math.random() * able.length)].url;
  try {
    await deploy(c.url, c.keys.main);
    const send = async (method, path, body, type = "application/json") => {
      for (let i = 0; ; i++) {
        try {
          const r = await fetch(`${some()}${path}`, { method, headers: { authorization: `Convex ${c.keys.main}`, "content-type": type }, body, signal: AbortSignal.timeout(30000) });
          const text = await r.text();
          if (r.status !== 200) throw new Error(`${path}: ${r.status} ${text.slice(0, 200)}`);
          return text ? JSON.parse(text) : undefined;
        } catch (e) {
          if (i > 20) throw e;
          await sleep(200);
        }
      }
    };
    const doc = async (importId) => (await send("POST", "/api/query", JSON.stringify({ path: "_system/cli/queryImport:default", args: { importId }, format: "json" }))).value;
    // Brings the table to a state in which the import waits for a yes.
    const begin = async (first, size) => {
      const body = Buffer.from(Array.from({ length: size }, (_, n) => `{"box":"import","body":${first + n},"pad":"${PAD}"}\n`).join(""));
      const { uploadToken } = await send("POST", "/api/import/start_upload");
      const partTokens = [];
      for (let at = 0; at < body.length; at += PART) partTokens.push(await send("POST", `/api/import/upload_part?uploadToken=${encodeURIComponent(uploadToken)}&partNumber=${partTokens.length + 1}`, body.subarray(at, at + PART), "application/octet-stream"));
      const { importId } = await send("POST", "/api/import/finish_upload", JSON.stringify({ import: { tableName: "streamingLoose", format: "jsonLines", mode: "append" }, uploadToken, partTokens }));
      for (let i = 0; (await doc(importId)).state.state !== "waiting_for_confirmation"; i++) { if (i > 600) throw new Error("the import never waited"); await sleep(100); }
      return { importId, mb: body.length / MB };
    };
    // How often each number is in the table.
    const count = async () => {
      const seen = new Map();
      for (let cursor = null, at = null; ; ) {
        const r = await fetch(`${some()}/api/list_snapshot`, { method: "POST", headers: { authorization: `Convex ${c.keys.main}`, "content-type": "application/json" }, body: `{"snapshot":${at},"cursor":${JSON.stringify(cursor)},"tableName":"streamingLoose"}` });
        const text = await r.text();
        if (r.status !== 200) throw new Error(text.slice(0, 200));
        at = /"snapshot":(\d+)/.exec(text)[1];
        const page = JSON.parse(text);
        for (const d of page.values) if (d.box === "import") seen.set(d.body, (seen.get(d.body) ?? 0) + 1);
        if (!(cursor = page.cursor)) return seen;
      }
    };
    const run = async (first, disturb, ready, size = ROWS) => {
      const { importId, mb } = await begin(first, size);
      ready?.();
      const took = [], failed = [];
      let running = true;
      // They only add, so that every row of the import stays.
      const writers = [0, 1, 2, 3].map(async () => {
        while (running) {
          const from = performance.now();
          await call(some(), "mutation", "streaming:churn", { n: 3, grow: 1 }, { ms: 40000 }).then(() => took.push(performance.now() - from), (e) => failed.push(e.message.slice(0, 120)));
          await sleep(20);
        }
      });
      const from = performance.now();
      await send("POST", "/api/perform_import", JSON.stringify({ importId }));
      const trouble = disturb?.(importId);
      let d;
      for (;;) {
        d = await doc(importId);
        if (["completed", "failed"].includes(d.state.state) || performance.now() - from > 240_000) break;
        await sleep(200);
      }
      const seconds = (performance.now() - from) / 1000;
      await trouble;
      running = false;
      await Promise.all(writers);
      return { state: d.state.state, error: d.state.error_message, mb: +mb.toFixed(1), seconds: +seconds.toFixed(1), mutations: took.length, failed, p50: Math.round(quantile(took, 0.5)), p99: Math.round(quantile(took, 0.99)), slowest: Math.round(Math.max(...took)) };
    };
    const rows = async (id) => (await doc(id)).checkpoints?.reduce((n, x) => n + Number(x.num_rows_written), 0) ?? 0;
    const once = async (n) => { const seen = await count(); return [seen.size === n && [...seen.values()].every((x) => x === 1), `(${seen.size} of ${n}, ${[...seen.values()].filter((x) => x > 1).length} more than once)`]; };
    const failures = (r) => r.failed.length;

    const calm = await run(0);
    t.check("an import of 40 MB completes", calm.state === "completed" && calm.mb > 38, JSON.stringify(calm));
    t.check("while every mutation succeeds", failures(calm) === 0 && calm.mutations > 100);
    t.check("each row is there once", ...(await once(ROWS)));

    let took = [];
    const rough = await run(ROWS, async (id) => {
      const moved = async (what) => { const from = await rows(id); took.push([what, await until(async () => (await rows(id)) > from, 60000, 100)]); };
      await moved("the first node works");
      able = [b], a.signal("SIGSTOP"), b.signal("SIGCONT");
      await moved("the second took it over");
      able = [a, b], a.signal("SIGCONT");
      await moved("both go on");
      able = [a, third], third.signal("SIGCONT");
      await b.kill();
      await moved("the second is dead");
    }, () => { able = [a], b.signal("SIGSTOP"), third.signal("SIGSTOP"); });
    t.check("the nodes took turns", took.every(([, ok]) => ok), JSON.stringify(took));
    t.check("an import whose nodes are paused and die completes", rough.state === "completed", JSON.stringify(rough));
    t.check("and each row is there once", ...(await once(2 * ROWS)));

    // It takes longer than a node may take to end.
    let ms = 0;
    const handed = await run(2 * ROWS, async (id) => {
      await until(async () => (await rows(id)) > 0, 60000, 100);
      able = [third], third.signal("SIGCONT");
      const from = performance.now(), gone = new Promise((r) => a.p.child.once("exit", r));
      a.signal("SIGTERM");
      await gone;
      ms = performance.now() - from;
    }, () => { able = [a], third.signal("SIGSTOP"); }, 3 * ROWS);
    t.check("a node that is told to end hands an import over", ms > 0 && ms < 40000 && handed.state === "completed", `${ms.toFixed(0)} ms ${JSON.stringify(handed)}`);
    t.check("and every row is there once", ...(await once(5 * ROWS)));
  } finally {
    await c.stop();
  }
};
