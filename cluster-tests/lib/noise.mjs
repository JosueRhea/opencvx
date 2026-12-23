// What a deployment can do to annoy its neighbours. Runs as a process of its own, so that whoever measures the
// neighbours does not measure how busy this one is: `node noise.mjs KIND URL`, until it is told to stop.
import { Client } from "./client.mjs";
import { call, sleep } from "./cluster.mjs";

const [name, N] = process.argv.slice(2);
const told = {};
let on = true;
// One after the other: macOS lets only 128 connections wait to be accepted, whoever they are for.
const many = (n, f) => Array.from({ length: n }, async (_, i) => { await sleep(i); while (on) try { await f(i); told.ok = (told.ok ?? 0) + 1; } catch (e) { const why = e.message.split("\n").slice(0, 2).join(" ").replace(/\[Request.*?\] /, "").slice(0, 120); told[why] = (told[why] ?? 0) + 1; await sleep(20); } });
const noises = {
  burn: () => many(100, () => call(N, "query", "work:burn", { ms: 500, salt: Math.random() })),
  burnWrites: () => many(60, () => call(N, "mutation", "work:burnThenPut", { ms: 300, box: "x" })),
  burnActions: () => many(60, () => call(N, "action", "work:burnAction", { ms: 1500 })),
  waits: () => many(1500, () => call(N, "action", "work:wait", { ms: 3000 })),
  floods: () => many(12, () => call(N, "mutation", "work:flood", { box: `f${Math.random()}`, rows: 4000, size: 500 })),
  sessions: () => {
    const all = [];
    const come = (async () => { for (let i = 0; on && i < 2000; i++) { const s = new Client(N); s.watch("work:list", { box: "crowd" }); all.push(s); if (i % 4 === 3) await sleep(1); } })();
    const writes = many(8, (i) => call(N, "mutation", "work:poke", { box: "crowd", body: Math.random() }));
    return [...writes, come, (async () => { while (on) await sleep(50); for (const s of all) s.close(); })()];
  },
  log: () => many(20, () => call(N, "mutation", "work:poke", { box: "log", body: Math.random() })),
};
process.once("disconnect", () => process.exit(1));
const running = noises[name]();
process.once("message", async () => {
  on = false;
  await Promise.all(running);
  process.send(told, () => process.exit(0));
});
