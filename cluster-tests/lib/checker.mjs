// Judges a history of list transactions (app/convex/history.ts). Every value is written once and carries
// the timestamp of its commit, so the order that the backend claims is known, and everything anybody
// saw can be compared with it exactly.
//   txn:  { start, end, seen, add, item, ts }   a mutation that was acknowledged
//   lost: { add, item }                         a mutation whose fate nobody was told
//   no:   { add, item }                         a mutation that was refused
//   look: { start, end, seen }                  a query
//   view: { at, seen, session }                 what a subscription showed as of the snapshot `at`
// `final` maps each list to its [{ v, ts }].
export function check(history, final) {
  const bad = [];
  const say = (what, x) => bad.push(`${what}: ${JSON.stringify(x, (_, v) => (typeof v === "bigint" ? `${v}` : v)).slice(0, 600)}`);
  const lists = {}, wrote = new Map();
  for (const [k, xs] of Object.entries(final)) {
    lists[k] = xs.map((x) => ({ v: x.v, ts: BigInt(x.ts) }));
    lists[k].forEach((x, i) => {
      if (i && x.ts <= lists[k][i - 1].ts) say("written out of order", { k, x, before: lists[k][i - 1] });
      const w = wrote.get(x.v) ?? { ts: x.ts, in: [] };
      if (w.in.includes(k)) say("written twice", { k, x });
      if (w.ts !== x.ts) say("one mutation with two timestamps", { k, x, w });
      w.in.push(k);
      wrote.set(x.v, w);
    });
  }
  const known = new Set();
  for (const h of history) {
    if (!h.add) continue;
    known.add(h.item);
    const w = wrote.get(h.item);
    const whole = w && h.add.every((k) => w.in.includes(k)) && w.in.length === new Set(h.add).size;
    if (h.type === "txn" && (!whole || w.ts !== h.ts)) say("an acknowledged write is lost or not as told", { item: h.item, add: h.add, ts: h.ts, found: w });
    if (h.type === "lost" && w && !whole) say("half a mutation", { item: h.item, add: h.add, found: w });
    if (h.type === "no" && w) say("a refused mutation took effect", { item: h.item });
  }
  for (const v of wrote.keys()) if (!known.has(v)) say("nobody wrote this", v);

  // How many values of list `k` there are at a snapshot. `strict` leaves out the snapshot itself.
  const upTo = (k, at, strict) => {
    const xs = lists[k] ?? [];
    let lo = 0, hi = xs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (strict ? xs[m].ts < at : xs[m].ts <= at) lo = m + 1; else hi = m; }
    return lo;
  };
  const prefix = (k, seen) => seen.every((v, i) => lists[k]?.[i]?.v === v);
  const exactly = (h, at, strict, what) => {
    for (const [k, seen] of Object.entries(h.seen)) if (!prefix(k, seen) || seen.length !== upTo(k, at, strict)) say(what, { k, at, saw: seen.slice(-3), n: seen.length, want: (lists[k] ?? []).slice(0, upTo(k, at, strict)).slice(-3), session: h.session });
  };
  for (const h of history) if (h.type === "txn") exactly(h, h.ts, true, "a mutation did not see the state right before its commit");
  const lastView = new Map();
  for (const h of history) {
    if (h.type !== "view") continue;
    exactly(h, h.at, false, "a subscription showed what is not the state at its timestamp");
    if ((lastView.get(h.session) ?? 0n) > h.at) say("a session went back in time", { session: h.session, at: h.at, before: lastView.get(h.session) });
    lastView.set(h.session, h.at);
  }

  // Real time. What has ended before something else starts comes before it.
  const spans = history.filter((h) => h.type === "txn" || h.type === "look");
  for (const h of spans) {
    if (h.type === "txn") { h.low = h.ts; h.high = h.ts; continue; }
    h.low = 0n, h.high = 1n << 62n;
    for (const [k, seen] of Object.entries(h.seen)) {
      if (!prefix(k, seen)) { say("a query saw what never was", { k, saw: seen.slice(-3), n: seen.length }); continue; }
      const xs = lists[k] ?? [];
      if (seen.length && xs[seen.length - 1].ts > h.low) h.low = xs[seen.length - 1].ts;
      if (seen.length < xs.length && xs[seen.length].ts - 1n < h.high) h.high = xs[seen.length].ts - 1n;
    }
    if (h.low > h.high) say("a query saw two different moments", { seen: Object.fromEntries(Object.entries(h.seen).map(([k, s]) => [k, s.length])), low: h.low, high: h.high });
  }
  const events = spans.flatMap((h) => [[h.start, 1, h], [h.end, 0, h]]).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let floor = 0n;
  for (const [, starts, h] of events) {
    if (!starts) { if (h.low > floor) floor = h.low; continue; }
    if (h.type === "txn" ? h.ts <= floor : h.high < floor) say(`a ${h.type === "txn" ? "mutation" : "query"} did not see what was finished before it began`, { floor, low: h.low, high: h.high, item: h.item });
  }
  return bad;
}
