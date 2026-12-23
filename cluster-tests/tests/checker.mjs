// The checker itself: it has nothing to say about a right history, and notices each way of being wrong.
import { check } from "../lib/checker.mjs";

// A right history, made by doing one thing after the other and pretending that they overlapped a little.
function right() {
  const history = [], lists = { a: [], b: [], c: [] }, names = Object.keys(lists);
  const saw = (ks) => Object.fromEntries(ks.map((k) => [k, lists[k].map((x) => x.v)]));
  let clock = 0, ts = 1000n;
  for (let i = 0; i < 300; i++) {
    const start = clock, end = (clock += 10) + 4, ks = names.filter((_, j) => (i >> j) % 2);
    if (i % 3) { history.push({ type: "look", start, end, seen: saw(names) }); continue; }
    const add = [names[i % 2], ...(i % 5 ? [] : ["c"])];
    history.push({ type: "txn", start, end, seen: saw(ks), add, item: `v${i}`, ts: (ts += 10n) });
    for (const k of add) lists[k].push({ v: `v${i}`, ts: `${ts}` });
    history.push({ type: "view", session: 0, at: ts, seen: saw(names) });
  }
  return { history, final: lists };
}

const late = (h, type) => h.filter((x) => x.type === type).at(-5);
const FAULTS = {
  "a write that got lost": ({ history, final }) => { const { item } = late(history, "txn"); for (const k in final) final[k] = final[k].filter((x) => x.v !== item); },
  "a write that happened twice": ({ final }) => final.a.push({ v: final.a[3].v, ts: "9999" }),
  "half a mutation": ({ history, final }) => { const h = history.find((h) => h.add?.length === 2); final.c = final.c.filter((x) => x.v !== h.item); },
  "a refused mutation that happened": ({ history }) => { late(history, "txn").type = "no"; },
  "a value from nowhere": ({ final }) => final.b.push({ v: "ghost", ts: "9999" }),
  "writes in another order": ({ final }) => { [final.a[4], final.a[5]] = [final.a[5], final.a[4]]; },
  "a mutation that read an old state": ({ history }) => { const h = history.filter((h) => h.type === "txn" && h.seen.a?.length > 3).at(-1); h.seen.a = h.seen.a.slice(0, -1); },
  "a query of two moments": ({ history }) => { const h = late(history, "look"); h.seen.a = h.seen.a.slice(0, -3); },
  "a query that missed what was finished": ({ history }) => { const h = late(history, "look"); h.seen = history.find((h) => h.type === "look" && h.seen.a.length > 3).seen; },
  "a subscription that showed another state": ({ history }) => { const h = late(history, "view"); h.seen = { ...h.seen, a: h.seen.a.slice(0, -1) }; },
  "a session that went back": ({ history }) => { const v = history.filter((h) => h.type === "view"); history.push({ ...v[2] }); },
};

export default async (t) => {
  const { history, final } = right();
  const none = check(history, final);
  t.check("a right history is right", !none.length, none.slice(0, 3).join("\n"));
  for (const [what, spoil] of Object.entries(FAULTS)) {
    const h = right();
    spoil(h);
    const bad = check(h.history, h.final);
    t.check(`it notices ${what}`, bad.length > 0, bad[0]?.slice(0, 80));
  }
};
