// The sync protocol, spoken by hand over a WebSocket and by the official client.
// Transitions may be split or merged differently by two correct backends, so scenarios wait for a
// quiet socket and record messages only where the protocol fixes them.
import { randomUUID } from "node:crypto";
import { BaseConvexClient, ConvexClient } from "convex/browser";
import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v || Date.now() > end) return v;
    await sleep(10);
  }
};
const ZERO = "AAAAAAAAAAA=";
const num = (ts) => Buffer.from(ts, "base64").readBigUInt64LE();
const enc = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b.toString("base64"); };

// One raw connection. `got` holds every message but pings; `chunks` are put together again.
// `direct` goes around the recording proxy, which drops headers and refusals.
async function open(t, { path = "/api/1.52.0/sync", session = randomUUID(), connect = {}, headers, direct } = {}) {
  const ws = new WebSocket((direct ? t.target.directUrl : t.target.url).replace("http", "ws") + path, { headers });
  const c = { ws, session, got: [], pings: 0, chunks: 0, closed: null, set: 0, ident: 0, req: 0, ts: ZERO, state: {}, journals: {}, errors: {} };
  let parts = "";
  const take = (j) => {
    if (j.type === "Ping") return void c.pings++;
    if (j.type === "TransitionChunk") {
      c.chunks++;
      if (j.partNumber === 0) parts = "";
      parts += j.chunk;
      if (j.partNumber === j.totalParts - 1) take(JSON.parse(parts));
      return;
    }
    if (j.type === "Transition") {
      if (j.startVersion.ts !== c.ts) c.gap = `transition starts at ${j.startVersion.ts}, not ${c.ts}`;
      if (num(j.endVersion.ts) < num(c.ts)) c.gap = "time went backwards";
      c.ts = j.endVersion.ts;
      for (const m of j.modifications) {
        delete c.state[m.queryId], delete c.errors[m.queryId];
        if (m.type === "QueryUpdated") c.state[m.queryId] = m.value;
        if (m.type === "QueryFailed") c.errors[m.queryId] = m.errorMessage;
        if (m.type !== "QueryRemoved") c.journals[m.queryId] = m.journal;
      }
    }
    c.got.push(j);
  };
  ws.on("message", (m) => take(JSON.parse(m)));
  ws.on("close", (code, reason) => (c.closed ??= { code, reason: reason.toString() }));
  ws.on("error", () => {});
  await Promise.race([new Promise((r) => ws.on("open", r)), new Promise((r) => ws.on("close", r))]);
  c.send = (m) => ws.send(typeof m === "string" || Buffer.isBuffer(m) ? m : JSON.stringify(m));
  c.wait = (f, ms) => until(() => c.closed || f(), ms);
  c.add = (queryId, udfPath, args = {}, more = {}) => ({ type: "Add", queryId, udfPath, args: [args], ...more });
  c.modify = async (...modifications) => {
    c.send({ type: "ModifyQuerySet", baseVersion: c.set, newVersion: ++c.set, modifications });
    await c.wait(() => c.got.some((m) => m.endVersion?.querySet === c.set));
    return c.got.findLast((m) => m.endVersion?.querySet === c.set);
  };
  c.auth = async (token) => {
    c.send({ type: "Authenticate", baseVersion: c.ident++, ...token });
    await c.wait(() => c.got.some((m) => m.endVersion?.identity === c.ident));
    return c.got.findLast((m) => m.endVersion?.identity === c.ident);
  };
  c.ask = (type, udfPath, args = {}, more = {}) => {
    const requestId = c.req++;
    c.send({ type, requestId, udfPath, args: [args], ...more });
    return requestId;
  };
  c.answer = async (requestId) => { await c.wait(() => c.got.some((m) => m.requestId === requestId)); return c.got.find((m) => m.requestId === requestId); };
  c.mutate = (path, args, more) => c.answer(c.ask("Mutation", path, args, more));
  c.act = (path, args, more) => c.answer(c.ask("Action", path, args, more));
  c.close = () => ws.terminate();
  if (connect) c.send({ type: "Connect", sessionId: session, connectionCount: 0, lastCloseReason: "InitialConnect", clientTs: Date.now(), ...connect });
  return c;
}
// What two correct backends agree on in a message.
const plain = (m) => {
  if (!m) return "nothing";
  const { clientClockSkew, serverTs, ...x } = m;
  const v = (s) => s && { ...s, ts: s.ts === ZERO ? "zero" : "set" };
  if (x.ts) x.ts = "set";
  return m.type === "Transition" ? { ...x, startVersion: v(x.startVersion), endVersion: v(x.endVersion) } : x;
};
// Sends one message on a fresh connection and tells how the server reacts.
async function provoke(t, label, messages, options) {
  const c = await open(t, options);
  for (const m of [messages].flat()) c.send(m);
  await until(() => c.closed, 3000);
  t.rec(label, { got: c.got.filter((m) => m.type !== "Transition").map(plain), closed: c.closed });
  c.close();
}

export const scenarios = {
  // ---- Messages the server must refuse -------------------------------------------------------
  async syncMalformed(t) {
    const connect = { type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: null };
    const modify = (...modifications) => ({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications });
    const cases = {
      "not JSON": "hello",
      "empty": "",
      "cut short": '{"type":"Connect"',
      "trailing text": '{"type":"Event","eventType":"x","event":1} x',
      "a number": "5",
      "an array": "[]",
      "no type": {},
      "unknown type": { type: "Nope" },
      "type is a number": { type: 7 },
      "connect without session": { ...connect, sessionId: undefined },
      "connect without count": { ...connect, connectionCount: undefined },
      "session is not a UUID": { ...connect, sessionId: "abc" },
      "session is a number": { ...connect, sessionId: 5 },
      "negative count": { ...connect, connectionCount: -1 },
      "count is a fraction": { ...connect, connectionCount: 1.5 },
      "observed timestamp not base64": { ...connect, maxObservedTimestamp: "!!!" },
      "observed timestamp too short": { ...connect, maxObservedTimestamp: "AAAA" },
      "client time is text": { ...connect, clientTs: "now" },
      "no modifications": { type: "ModifyQuerySet", baseVersion: 0, newVersion: 1 },
      "modifications is an object": { type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: {} },
      "no new version": { type: "ModifyQuerySet", baseVersion: 0, modifications: [] },
      "version is text": { type: "ModifyQuerySet", baseVersion: "0", newVersion: 1, modifications: [] },
      "version too large": { type: "ModifyQuerySet", baseVersion: 0, newVersion: 2 ** 32, modifications: [] },
      "unknown modification": modify({ type: "Change", queryId: 0 }),
      "modification without type": modify({ queryId: 0 }),
      "remove without ID": modify({ type: "Remove" }),
      "bad query ID": modify({ type: "Add", queryId: -1, udfPath: "sync:list", args: [{ box: "a" }] }),
      "path with a space": modify({ type: "Add", queryId: 0, udfPath: "sy nc:list", args: [{ box: "a" }] }),
      "bad function name": modify({ type: "Add", queryId: 0, udfPath: "sync:1-2", args: [{ box: "a" }] }),
      "mutation without args": { type: "Mutation", requestId: 0, udfPath: "sync:add" },
      "mutation without path": { type: "Mutation", requestId: 0, args: [{}] },
      "mutation without ID": { type: "Mutation", udfPath: "sync:add", args: [{}] },
      "mutation path is a number": { type: "Mutation", requestId: 0, udfPath: 3, args: [{}] },
      "action without args": { type: "Action", requestId: 0, udfPath: "sync:waitThenAdd" },
      "authenticate without base": { type: "Authenticate", tokenType: "None" },
      "authenticate without token type": { type: "Authenticate", baseVersion: 0 },
      "unknown token type": { type: "Authenticate", tokenType: "Magic", baseVersion: 0 },
      "user token without value": { type: "Authenticate", tokenType: "User", baseVersion: 0 },
      "event without name": { type: "Event", event: 1 },
      "event without body": { type: "Event", eventType: "x" },
      "binary message": Buffer.from(JSON.stringify(connect)),
    };
    await Promise.all(Object.entries(cases).map(async ([label, m]) => {
      const one = [];
      await provoke({ ...t, rec: (l, v) => one.push(v) }, label, m, { connect: null });
      cases[label] = one[0];
    }));
    for (const [label, r] of Object.entries(cases)) t.rec(label, r);
    const c = await open(t);
    c.send({ type: "Connect", sessionId: c.session, connectionCount: 0, lastCloseReason: null, more: 1, args: 5 });
    t.rec("unknown fields are fine", plain(await c.modify({ ...c.add(0, "fns:echo", { v: 1 }), extra: true })));
    c.close();
  },
  // ---- Versions ------------------------------------------------------------------------------
  async syncVersions(t) {
    const set = (baseVersion, newVersion, ...modifications) => ({ type: "ModifyQuerySet", baseVersion, newVersion, modifications });
    const add = (queryId) => ({ type: "Add", queryId, udfPath: "fns:echo", args: [{ v: 1 }] });
    await provoke(t, "query set from the wrong base", set(3, 4));
    await provoke(t, "query set that does not advance", set(0, 0));
    await provoke(t, "second query set from an old base", [set(0, 1, add(0)), set(0, 1)]);
    await provoke(t, "identity from the wrong base", { type: "Authenticate", tokenType: "None", baseVersion: 1 });
    await provoke(t, "same query ID twice", set(0, 1, add(0), add(0)));
    await provoke(t, "remove a query that is not there", set(0, 1, { type: "Remove", queryId: 5 }));
    const c = await open(t);
    t.rec("versions may jump", plain(await (c.send(set(0, 7, add(3), add(1), add(2))), c.wait(() => c.got.length), c.wait(() => c.got[0]).then(() => c.got[0]))));
    c.set = 7;
    t.rec("remove, then add again", plain(await c.modify({ type: "Remove", queryId: 1 }, c.add(1, "fns:echo", { v: "new" }))));
    t.rec("add, then remove at once", plain(await c.modify(c.add(9, "fns:echo", { v: 9 }), { type: "Remove", queryId: 9 })));
    t.rec("nothing changes", plain(await c.modify()));
    c.close();
    const d = await open(t);
    d.send(set(0, 1, add(0)));
    d.send(set(1, 2, add(1)));
    d.send(set(2, 3, { type: "Remove", queryId: 0 }));
    await d.wait(() => d.got.some((m) => m.endVersion?.querySet === 3));
    t.rec("three changes in a row end in the same state", { state: d.state, gap: d.gap, closed: d.closed });
    d.close();
  },
  // ---- The shape of transitions --------------------------------------------------------------
  async syncTransitions(t) {
    const c = await open(t, { connect: { clientTs: Date.now() - 3600_000 } });
    const first = await c.modify(c.add(0, "sync:list", { box: "shape" }), c.add(1, "sync:isEmpty", { box: "shape" }), c.add(2, "sync:nothing"), c.add(3, "sync:list", { box: 7 }), c.add(4, "sync:add", { box: "x", item: 1 }), c.add(5, "sync:hidden"));
    t.rec("first", plain(first));
    t.rec("clock skew", [Math.round(first.clientClockSkew / 60000), typeof first.serverTs, Math.abs(first.serverTs / 1e6 - Date.now()) < 60000]);
    const at = c.got.length;
    await c.mutate("sync:add", { box: "shape", item: "one" });
    await c.wait(() => c.state[0].length === 1 && c.got.length >= at + 2);
    // Usually in this order. Under load both send a transition without changes now and then.
    const m = c.got.slice(at).find((x) => x.type === "MutationResponse"), tr = c.got.slice(at).find((x) => x.modifications?.length);
    t.rec("mutation, then the change", [m, tr].map(plain));
    t.rec("the transition reaches the mutation", num(tr.endVersion.ts) >= num(m.ts));
    await sleep(100);
    const quiet = c.got.length;
    await t.http.mutation("sync:add", { box: "elsewhere", item: 1 });
    await sleep(200);
    t.rec("unrelated writes are silent", c.got.slice(quiet).map(plain));
    await t.http.mutation("sync:add", { box: "shape", item: "two" });
    await c.wait(() => c.state[0].length === 2);
    await sleep(100);
    // `isEmpty` ran again too, with the same answer.
    t.rec("only changed results are sent", c.got.slice(quiet).map(plain));
    const before = c.got.length;
    await t.http.mutation("sync:drop", { box: "shape", item: "never" });
    await sleep(200);
    t.rec("a mutation that writes nothing is silent", c.got.slice(before).map(plain));
    t.rec("read-only mutation", plain(await c.mutate("sync:peek", { box: "shape" })));
    t.rec("missing mutation", plain(await c.mutate("sync:nothing", {})));
    t.rec("mutation called as action", plain(await c.act("sync:add", { box: "x", item: 1 })));
    t.rec("action called as mutation", plain(await c.mutate("more:leaf", { x: 1 })));
    t.rec("logs", plain(await c.mutate("sync:add", { box: "logs", item: { a: [1] } })));
    const id = c.got.length;
    c.send({ type: "Event", eventType: "ClientConnect", event: { session: "x", marks: [] } });
    c.send({ type: "Event", eventType: "Whatever", event: null });
    await sleep(100);
    t.rec("events get no answer", c.got.slice(id).filter((m) => m.type !== "Transition").map(plain));
    c.close();
    const d = await open(t, { connect: null });
    const lone = await d.modify(d.add(0, "sync:list", { box: "shape" }));
    t.rec("without Connect", [plain(lone), lone.clientClockSkew]);
    t.rec("mutation without Connect", plain(await d.mutate("sync:add", { box: "loner", item: 1 })));
    d.close();
  },
  // ---- Exactly once --------------------------------------------------------------------------
  async syncExactlyOnce(t) {
    const box = "once";
    const add = (requestId, args) => ({ type: "Mutation", requestId, udfPath: "sync:add", args: [{ box, ...args }] });
    const a = await open(t);
    a.send(add(0, { item: "a" }));
    const first = await a.answer(0);
    t.rec("first", plain(first));
    a.close();
    const b = await open(t, { session: a.session, connect: { connectionCount: 1, maxObservedTimestamp: first.ts } });
    b.send(add(0, { item: "a" }));
    const again = await b.answer(0);
    t.rec("repeated after a reconnect", plain(again));
    t.rec("same timestamp", again.ts === first.ts);
    b.got.length = 0;
    b.send(add(0, { item: "other arguments" }));
    t.rec("repeated with other arguments", plain(await b.answer(0)));
    t.rec("ran once", await t.http.query("sync:list", { box }));
    b.send(add(1, { item: "b", fail: true }));
    t.rec("failed", (await b.answer(1)).success);
    b.got.length = 0;
    b.send(add(1, { item: "b" }));
    t.rec("a failure is not remembered", plain(await b.answer(1)));
    b.send({ type: "Mutation", requestId: 2, udfPath: "sync:peek", args: [{ box }] });
    await b.answer(2);
    b.send(add(3, { item: "c" }));
    await b.answer(3);
    b.got.length = 0;
    b.send({ type: "Mutation", requestId: 2, udfPath: "sync:peek", args: [{ box }] });
    t.rec("a mutation that only reads is remembered too", plain(await b.answer(2)));
    const c = await open(t);
    c.send(add(0, { item: "d" }));
    t.rec("another session, same request ID", plain(await c.answer(0)));
    c.close();
    // Both connections of one session send the same request at the same time.
    const [x, y] = await Promise.all([open(t, { session: b.session }), open(t, { session: b.session })]);
    x.send(add(50, { item: "race", spin: 20 }));
    y.send(add(50, { item: "race", spin: 20 }));
    const [p, q] = await Promise.all([x.answer(50), y.answer(50)]);
    t.rec("two at once", [p.success, q.success, p.result === q.result, p.ts === q.ts]);
    t.rec("in the end", await t.http.query("sync:list", { box }));
    // A connection that dies before the answer: the client cannot know, asks again, and one row is there.
    for (let i = 0; i < 5; i++) {
      const d = await open(t, { session: b.session });
      d.send(add(60, { item: "cut", spin: 5 }));
      await sleep(i * 15);
      d.close();
    }
    const e = await open(t, { session: b.session });
    e.send(add(60, { item: "cut", spin: 5 }));
    t.rec("after five broken connections", (await e.answer(60)).success);
    t.rec("still once", (await t.http.query("sync:list", { box })).filter((v) => v === "cut").length);
    for (const s of [b, x, y, e]) s.close();
  },
  // ---- Order ---------------------------------------------------------------------------------
  async syncOrder(t) {
    const c = await open(t);
    await c.modify(c.add(0, "sync:list", { box: "order" }), c.add(1, "sync:list", { box: "other" }));
    const ids = [30, 0, 10, 0, 0, 5, 0, 0].map((spin, i) => c.ask("Mutation", "sync:add", { box: "order", item: i, spin }));
    await c.answer(ids.at(-1));
    await c.wait(() => c.state[0].length === 8);
    t.rec("mutations run in the order they were sent", c.state[0]);
    t.rec("and are answered in it", c.got.filter((m) => m.type === "MutationResponse").map((m) => [m.requestId, m.result]));
    // No transition may show a mutation whose answer has not been sent.
    let early = 0;
    for (const m of c.got) {
      if (m.type === "Transition") for (const x of m.modifications) if (x.queryId === 0) {
        const have = c.got.slice(0, c.got.indexOf(m)).filter((r) => r.type === "MutationResponse").length;
        if (x.value.length > have) early++;
      }
    }
    t.rec("transitions before their mutation's answer", early);
    // A slow mutation holds up neither the session's updates nor its actions.
    const at = c.got.length;
    const slow = c.ask("Mutation", "sync:add", { box: "order", item: "slow", spin: 90 });
    await sleep(30);
    const act = c.ask("Action", "more:leaf", { x: 2 });
    await t.http.mutation("sync:add", { box: "other", item: "meanwhile" });
    await c.wait(() => c.state[1].length === 1);
    await c.answer(act);
    t.rec("while a mutation is slow", { update: c.state[1], mutationAnswered: c.got.slice(at).some((m) => m.requestId === slow) });
    t.rec("then it ends", (await c.answer(slow)).success);
    // Actions overlap.
    const start = c.got.length;
    const a = c.ask("Action", "sync:waitThenAdd", { box: "acts", item: "slow", ms: 400 });
    const b = c.ask("Action", "sync:waitThenAdd", { box: "acts", item: "fast", ms: 10 });
    await c.answer(a);
    t.rec("actions finish in any order", c.got.slice(start).filter((m) => m.type === "ActionResponse").map((m) => [m.requestId === b ? "fast" : "slow", m.result]));
    t.rec("no gaps", c.gap ?? "none");
    c.close();
  },
  // ---- Journals ------------------------------------------------------------------------------
  async syncJournal(t) {
    const box = "journal";
    for (const i of [1, 2, 3, 4, 5]) await t.http.mutation("sync:add", { box, item: i });
    const page = { box, paginationOpts: { numItems: 2, cursor: null } };
    const c = await open(t);
    await c.modify(c.add(0, "sync:page", page), c.add(1, "sync:list", { box }));
    const j = c.journals[0];
    t.rec("a page has a journal, a list has none", [c.state[0], typeof j, c.journals[1]]);
    await t.http.mutation("sync:drop", { box, item: 1 });
    await c.wait(() => c.state[1].length === 4);
    await sleep(100);
    t.rec("the page keeps its end", c.state[0]);
    c.close();
    const d = await open(t, { session: c.session });
    await d.modify(d.add(0, "sync:page", page, { journal: j }), d.add(1, "sync:page", page), d.add(2, "sync:page", page, { journal: null }));
    t.rec("a journal given on reconnect decides the page", [d.state[0], d.state[1], d.state[2]]);
    t.rec("journal of a query without decisions", plain(await d.modify(d.add(3, "sync:list", { box }, { journal: j }))));
    d.close();
  },
  // ---- Identity ------------------------------------------------------------------------------
  async syncAuth(t) {
    const admin = { tokenType: "Admin", value: t.target.adminKey };
    const user = { subject: "u1", issuer: "https://issuer.example", name: "Ann", email: "ann@example.com", emailVerified: true, custom: { deep: [1] } };
    const c = await open(t);
    await c.modify(c.add(0, "sync:who"), c.add(1, "sync:list", { box: "auth" }), c.add(2, "sync:hidden"));
    t.rec("anonymous", [c.state, c.errors[2]]);
    t.rec("none again changes nothing", plain(await c.auth({ tokenType: "None" })));
    t.rec("admin sees internal functions", plain(await c.auth(admin)));
    t.rec("mutation as admin", plain(await c.mutate("sync:hiddenAdd", { box: "auth" })));
    t.rec("acting as a user", plain(await c.auth({ ...admin, impersonating: user })));
    t.rec("mutation as that user", plain(await c.mutate("sync:whoM", {})));
    t.rec("acting as another user", plain(await c.auth({ ...admin, impersonating: { ...user, subject: "u2" } })));
    t.rec("the same user again", plain(await c.auth({ ...admin, impersonating: { ...user, subject: "u2" } })));
    t.rec("back to nobody", plain(await c.auth({ tokenType: "None" })));
    t.rec("internal mutation as nobody", plain(await c.mutate("sync:hiddenAdd", { box: "auth" })));
    c.close();
    const d = await open(t);
    d.send({ type: "Authenticate", baseVersion: 0, ...admin });
    d.send({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [d.add(0, "sync:hidden")] });
    await d.wait(() => d.state[0]);
    t.rec("identity and queries together", [d.state, d.errors, d.got.at(-1).endVersion.identity, d.got.at(-1).endVersion.querySet]);
    d.close();
    await provoke(t, "wrong admin key", { type: "Authenticate", baseVersion: 0, ...admin, value: "conformance|00ff" });
    await provoke(t, "admin key of nothing", { type: "Authenticate", baseVersion: 0, ...admin, value: "nonsense" });
    await provoke(t, "impersonating nobody in particular", { type: "Authenticate", baseVersion: 0, ...admin, impersonating: { name: "x" } });
    await provoke(t, "a token that is not one", { type: "Authenticate", baseVersion: 0, tokenType: "User", value: "a.b.c" });
    const jwt = [{ alg: "RS256", typ: "JWT", kid: "k" }, { sub: "u", iss: "https://nobody.example", aud: "convex", iat: 1, exp: 4102444800 }].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".") + ".c2ln";
    await provoke(t, "a token of an unknown issuer", { type: "Authenticate", baseVersion: 0, tokenType: "User", value: jwt });
    const e = await open(t);
    await e.auth({ tokenType: "None" });
    e.send({ type: "Authenticate", baseVersion: 1, tokenType: "User", value: "garbage" });
    await until(() => e.closed, 3000);
    t.rec("the error names the version that still holds", plain(e.got.at(-1)));
    e.close();
  },
  // ---- Components and fields for administrators ----------------------------------------------
  async syncComponentPath(t) {
    const admin = { tokenType: "Admin", value: t.target.adminKey };
    const c = await open(t);
    t.rec("root path as nobody", plain(await c.modify(c.add(0, "fns:echo", { v: 1 }, { componentPath: "" }), c.add(1, "sync:hidden", {}, { componentPath: "" }))));
    t.rec("root mutation as nobody", plain(await c.mutate("sync:add", { box: "root", item: 1 }, { componentPath: "" })));
    t.rec("root action as nobody", plain(await c.act("more:leaf", { x: 1 }, { componentPath: "" })));
    c.close();
    const q = { type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [c.add(0, "fns:echo", { v: 1 }, { componentPath: "nowhere" })] };
    const m = { type: "Mutation", requestId: 0, udfPath: "sync:add", args: [{ box: "z", item: 1 }], componentPath: "nowhere" };
    await provoke(t, "component query as nobody", q);
    await provoke(t, "component mutation as nobody", m);
    await provoke(t, "component action as nobody", { ...m, type: "Action" });
    await provoke(t, "component path that is not text", { ...m, componentPath: 5 });
    const d = await open(t);
    await d.auth(admin);
    t.rec("missing component as admin", plain(await d.modify(d.add(0, "fns:echo", { v: 1 }, { componentPath: "nowhere" }))));
    t.rec("missing component mutation as admin", plain(await d.mutate("sync:add", { box: "z", item: 1 }, { componentPath: "nowhere" })));
    t.rec("root as admin", plain(await d.modify(d.add(1, "sync:hidden", {}, { componentPath: "" }))));
    d.close();
  },
  // ---- Reconnecting --------------------------------------------------------------------------
  async syncReconnect(t) {
    const a = await open(t);
    await a.modify(a.add(0, "sync:list", { box: "re" }));
    const m = await a.mutate("sync:add", { box: "re", item: 1 });
    await a.wait(() => a.state[0].length === 1);
    a.close();
    await t.http.mutation("sync:add", { box: "re", item: 2 });
    const b = await open(t, { session: a.session, connect: { connectionCount: 1, lastCloseReason: "test", maxObservedTimestamp: a.ts } });
    const r = await b.modify(b.add(0, "sync:list", { box: "re" }));
    t.rec("everything again from version zero", plain(r));
    t.rec("time never goes back", num(r.endVersion.ts) >= num(m.ts) && num(r.endVersion.ts) >= num(a.ts));
    b.close();
    const future = enc(num(r.endVersion.ts) + 10n ** 15n);
    await provoke(t, "a client from the future", { type: "Connect", sessionId: a.session, connectionCount: 2, lastCloseReason: "test", maxObservedTimestamp: future }, { connect: null });
    const c = await open(t);
    const id = randomUUID();
    c.send({ type: "Connect", sessionId: id, connectionCount: 0, lastCloseReason: null });
    t.rec("Connect twice", plain(await c.mutate("sync:add", { box: "twice", item: 1 })));
    c.close();
    const d = await open(t, { session: id });
    t.rec("the last session ID counts", plain(await d.mutate("sync:add", { box: "twice", item: 1 })));
    d.close();
  },
  // ---- Size and quantity ---------------------------------------------------------------------
  async syncChunks(t) {
    const see = async (label, path, args, headers) => {
      const c = await open(t, { path, headers, direct: !!headers });
      const r = await c.modify(...args.map((a, i) => c.add(i, "sync:big", a)));
      t.rec(label, { chunks: c.chunks, lengths: r?.modifications?.map((m) => [m.type, m.value?.length, m.value?.at(0), m.value?.at(-1)]), closed: c.closed });
      c.close();
    };
    await see("small", "/api/1.52.0/sync", [{ size: 1000, fill: "x" }]);
    await see("one large result", "/api/1.52.0/sync", [{ size: 6_000_000, fill: "x" }]);
    await see("two results that are large together", "/api/1.52.0/sync", [{ size: 3_000_000, fill: "y" }, { size: 3_000_000, fill: "z" }]);
    await see("characters of several bytes", "/api/1.52.0/sync", [{ size: 2_000_001, fill: "é€" }]);
    await see("first version with chunks", "/api/1.28.0/sync", [{ size: 6_000_000, fill: "x" }]);
    await see("old client", "/api/1.27.0/sync", [{ size: 6_000_000, fill: "x" }]);
    await see("no version", "/api/sync", [{ size: 6_000_000, fill: "x" }]);
    await see("header instead of path", "/api/sync", [{ size: 6_000_000, fill: "x" }], { "convex-client": "npm-1.52.0" });
    const c = await open(t);
    const many = 300;
    const r = await c.modify(...Array.from({ length: many }, (_, i) => c.add(i, "fns:echo", { v: i })));
    t.rec("many queries", [r.modifications.length, r.modifications.every((m, i) => m.queryId === i && m.value === i)]);
    c.close();
    const d = await open(t, { direct: true });
    d.ask("Mutation", "sync:add", { box: "flood", item: 0, spin: 90 });
    for (let i = 0; i < 1001; i++) d.ask("Mutation", "sync:peek", { box: "flood" });
    await until(() => d.closed, 5000);
    t.rec("too many waiting mutations", d.closed);
    d.close();
  },
  async syncUpgrade(t) {
    for (const path of ["/api/sync", "/api/1.52.0/sync", "/api/99.0.0-alpha.1/sync"]) {
      const c = await open(t, { path });
      t.rec(`socket at ${path}`, plain(await c.modify(c.add(0, "fns:echo", { v: 1 }))));
      c.close();
    }
    for (const [path, client] of [["/api/not-a-version/sync"], ["/api/1.0/sync"], ["/api/0.19.1/sync"], ["/api/sync", "npm-0.1.0"], ["/api/sync", "nonsense"], ["/api/1/2/sync"]]) {
      const ws = new WebSocket(t.target.directUrl.replace("http", "ws") + path, { headers: client ? { "convex-client": client } : {} });
      ws.on("error", () => {});
      const r = await new Promise((done) => {
        ws.on("open", () => done("open"));
        ws.on("unexpected-response", async (_, res) => { let body = ""; for await (const d of res) body += d; done([res.statusCode, body]); });
      });
      t.rec(`refused at ${path} ${client ?? ""}`, r);
      ws.terminate();
    }
    for (const path of ["/api/sync", "/api/1.52.0/sync"]) {
      const r = await t.fetch(path);
      t.rec(`plain GET ${path}`, [r.status, await r.text()]);
    }
  },
  // ---- The official client -------------------------------------------------------------------
  async syncClient(t) {
    const sockets = [];
    class Socket extends WebSocket { constructor(...a) { super(...a); sockets.push(this); } }
    const seen = [];
    let base;
    base = new BaseConvexClient(t.target.url, (paths) => { for (const p of paths) seen.push(base.localQueryResultByToken(p)); }, { webSocketConstructor: Socket, logger: false });
    const { unsubscribe } = base.subscribe("sync:list", { box: "client" });
    await until(() => seen.length === 1);
    const optimistic = (item) => ({ optimisticUpdate: (store) => store.setQuery("sync:list", { box: "client" }, [...(store.getQuery("sync:list", { box: "client" }) ?? []), `${item}?`]) });
    await base.mutation("sync:add", { box: "client", item: "a" }, optimistic("a"));
    t.rec("resolved only once its change is visible", base.localQueryResult("sync:list", { box: "client" }));
    t.rec("optimistic, then real", seen.splice(0));
    const failing = await base.mutation("sync:add", { box: "client", item: "b", fail: true }, optimistic("b")).catch((e) => e.message.split("\n")[0].slice(0, 30));
    // The last transition of the mutation before it may still arrive here, and changes nothing.
    const shown = () => seen.map((x) => JSON.stringify(x)).filter((x, i, all) => x !== all[i - 1]);
    await until(() => shown().length >= 2 && !shown().at(-1).includes("b?"));
    const steps = shown().map((x) => JSON.parse(x));
    seen.length = 0;
    t.rec("a failed one is rolled back", [failing, steps.slice(steps.findIndex((x) => x.includes("b?")))]);
    // The network breaks while mutations wait: each takes effect once.
    const waiting = ["c", "d", "e", "f"].map((item) => base.mutation("sync:add", { box: "client", item, spin: 10 }));
    await sleep(25);
    sockets.at(-1).terminate();
    t.rec("answers across a broken connection", await Promise.all(waiting));
    t.rec("each once", base.localQueryResult("sync:list", { box: "client" }));
    t.rec("it did reconnect", sockets.length);
    unsubscribe();
    await base.close();

    const c = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket, logger: false });
    const a = [], b = [];
    const offA = c.onUpdate("sync:list", { box: "pair" }, (v) => a.push(v)), offB = c.onUpdate("sync:list", { box: "pair" }, (v) => b.push(v));
    await until(() => a.length && b.length);
    await c.mutation("sync:add", { box: "pair", item: 1 });
    offA();
    await c.mutation("sync:add", { box: "pair", item: 2 });
    await until(() => b.length === 3);
    t.rec("two listeners, one leaves", [a, b]);
    offB();
    c.setAuth(async () => null);
    t.rec("query after signing out", await c.query("sync:who", {}));
    await c.close();
  },
  // The server speaks first after 15 seconds of silence.
  async syncPing(t) {
    const c = await open(t);
    await c.modify(c.add(0, "sync:list", { box: "ping" }));
    const start = Date.now();
    await c.wait(() => c.pings, 20000);
    const s = (Date.now() - start) / 1000;
    t.rec("ping", [c.pings, s > 13.5 && s < 17.5, c.closed]);
    c.close();
  },
};
