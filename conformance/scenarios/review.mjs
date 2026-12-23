// What an independent reviewer looked at.
import WebSocket from "ws";
import { randomUUID } from "node:crypto";

const steps = async (t, label, list) => {
  const out = await t.http.mutation("data:mut", { steps: list }).catch((e) => ({ failed: e.message }));
  if (!Array.isArray(out)) return t.rec(label, out);
  list.forEach((s, i) => t.rec(`${label}: ${i} ${s[0]}`, out[i]));
  return out;
};

// Sends one message on a socket of its own and gives the first answer.
const ask = async (t, text) => {
  const ws = new WebSocket(t.target.directUrl.replace("http", "ws") + "/api/1.52.0/sync");
  const got = new Promise((done) => {
    ws.on("message", (m) => { const j = JSON.parse(m); if (j.type !== "Ping") done(j.type === "Transition" ? j.modifications : j); });
    ws.on("close", (code, why) => done([code, why.toString()]));
    ws.on("error", () => {});
    setTimeout(() => done("nothing"), 5000);
  });
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: null }));
  ws.send(text);
  const said = await got;
  ws.close();
  return said;
};

export const scenarios = {
  // JSON may name a field twice. Validators and functions have to see the same one of the two.
  async reviewTwice(t) {
    const post = async (path, args, format = "json") => {
      const r = await t.fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: `{"path":"${path}","args":${args},"format":"${format}"}` });
      return [r.status, await r.text()];
    };
    const results = [];
    const cases = [
      ["fns:required", '{"must":1,"must":"x"}'], ["fns:required", '{"must":"x","must":1}'], ["fns:typed", '{"obj":{"x":"a","x":1}}'], ["fns:typed", '{"obj":{"x":1,"x":"a"}}'],
      ["fns:echo", '{"v":{"b":1,"a":2,"b":3}}'], ["fns:echo", '{"v":{"$integer":"AQAAAAAAAAA=","$integer":"AgAAAAAAAAA="}}'], ["fns:echo", '{"v":{"a":{"q":1},"a":{"r":2}}}'],
      ["fns:echo", '{"v":{"$bytes":"AA==","a":1}}'], ["fns:echo", '{"v":{"$undefined":null}}'],
    ];
    for (const [path, args] of cases) t.rec(`${path} ${args}`, await post(path, args));
    // One socket for each, because the message as a whole may be refused.
    const deep = (n) => "[".repeat(n) + "]".repeat(n);
    const more = [["fns:echo", '{"v":{"é":1}}'], ["fns:echo", '{"v":{"$integer":5}}'], ["fns:echo", '{"v":{"$integer":"AQ=="}}'], ["fns:echo", '{"v":{"$bytes":"*"}}'], ["fns:echo", '{"v":{"$float":"AAAAAAAA8D8="}}'],
      ["fns:echo", `{"v":${deep(62)}}`], ["fns:echo", `{"v":${deep(63)}}`], ["fns:echo", `{"v":${deep(70)}}`], ["fns:echo", "5"], ["fns:nowhere", '{"$x":1}'], ["fns:secret", '{"$x":1}']];
    await Promise.all([...cases, ...more].map(async ([path, args], i) => {
      const said = await ask(t, `{"type":"ModifyQuerySet","baseVersion":0,"newVersion":1,"modifications":[{"type":"Add","queryId":0,"udfPath":"${path}","args":[${args}]}]}`);
      const did = await ask(t, `{"type":"Mutation","requestId":0,"udfPath":"${path}","args":[${args}]}`);
      results[i] = [`${path} ${args.slice(0, 60)} ${args.length}`, said, did];
    }));
    for (const [name, said, did] of results) t.rec(`socket: ${name}`, { said, did });
    for (const args of ["5", "null", "{}", '{"v":1}', "[]", '[{"v":1},2]', '["x"]']) t.rec(`socket: args ${args}`, await ask(t, `{"type":"ModifyQuerySet","baseVersion":0,"newVersion":1,"modifications":[{"type":"Add","queryId":0,"udfPath":"fns:echo","args":${args}}]}`));
  },
  // What a failed nested mutation had scheduled, read and written, and what is left to its caller.
  async reviewNested(t) {
    const job = ["sys", "1.0/schedule", JSON.stringify({ name: "db:bump", ts: Date.now() / 1000 + 3600, args: { name: "never" }, version: "1.52.0" })];
    const usage = ["metrics"];
    await steps(t, "a", [job, usage, job, usage]);
    await steps(t, "b", [["nestedM", [job]], usage, job, usage]);
    await steps(t, "c", [["nestedM", [job, ["fail"]]], usage, job, usage]);
    await steps(t, "d", [["nestedM", [["fail"]]], usage, job, usage]);
    await steps(t, "e", [["nestedM", []], usage, job, usage]);
    await steps(t, "f", [["nestedM", [["insert", "messages", { channel: "z", body: "z" }], ["fail"]]], usage]);
    await steps(t, "scheduled and failed", [usage, ["nestedM", [job, job, ["fail"]]], usage, job, usage, ["nestedM", [job, ["nestedM", [job, ["fail"]]], usage]], usage, ["pluck", "name", { table: "_scheduled_functions" }]]);
    await steps(t, "cancelled inside", [job, ["nestedM", [["pluck", "_id", { table: "_scheduled_functions", limits: [1] }], ["sys", "1.0/cancel_job", '{"id":"@0"}'], ["fail"]]], ["pluck", "state", { table: "_scheduled_functions" }]]);
    for (let i = 0; i < 3; i++) await steps(t, `many jobs of nested ones ${i}`, [["nestedM", [...Array(400).fill(job), ["fail"]]], ["nestedM", Array(400).fill(job).concat([["count", "messages"]])], ["nestedM", Array(300).fill(job)]].slice(0, i + 1).concat([usage, ["fail"]]));
  },
  // Where two numbers are the same to one part of the backend and different to another.
  async reviewNumbers(t) {
    const post = async (path, args) => {
      const r = await t.fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: `{"path":"${path}","args":${args},"format":"json"}` });
      return [r.status, await r.text()];
    };
    for (const x of ["0", "-0", "-0.0", "0.1", "1e-1", "0.10000000000000001", '{"$integer":"BQAAAAAAAAA="}', "5", '"é"', '{"$float":"AAAAAAAAAIA="}', '{"$float":"AAAAAAAA+H8="}', "null"]) t.rec(`literal ${x}`, await post("review:literals", `{"x":${x}}`));
    for (const x of ['{"k":"b","b":[{"q":null}]}', '{"k":"b","b":[{"q":1}]}', '{"k":"c","a":"x"}', '{"k":"a","a":"x","b":1}', "[]"]) t.rec(`member ${x}`, await post("review:members", `{"x":${x}}`));
    const values = [0, -0, 1, 1n, NaN, Infinity, "@undef", null];
    const table = "dataDocs";
    await steps(t, "insert", values.map((v, i) => ["insert", table, { i, v }]));
    for (const [from, to] of [[0, -0], [-0, 0], [NaN, NaN], [{ a: [0] }, { a: [-0] }]]) for (const how of ["patch", "replace"]) await steps(t, `${how} ${JSON.stringify(from)} ${Object.is(to, -0) ? "-0" : ""}`, [["insert", table, { v: from }], [how, "@0", { v: to }], ["get", "@0"], ["pluck", "_id", { table, filters: [["eq", ["field", "v"], typeof to === "object" ? to.a[0] : to]] }], ["metrics"], ["delete", "@0"]]);
    for (const x of [0, -0, 0n, NaN, 1, null]) for (const op of ["eq", "neq", "lt", "gte"]) await steps(t, `${op} ${Object.is(x, -0) ? "-0" : x}`, [["pluck", "i", { table, filters: [[op, ["field", "v"], x]] }]]);
    for (const e of [["div", 0, -0], ["mod", -5, 5], ["mod", 5, Infinity], ["neg", 0], ["mul", -1, 0], ["mod", -5n, 3n], ["div", -7n, 2n], ["mod", -9223372036854775808n, -1n], ["div", -9223372036854775808n, -1n], ["add", 9007199254740993n, 1n]])
      await steps(t, `${e}`, [["pluck", "i", { table, filters: [["eq", e, e[0] === "neg" ? -0 : ["field", "v"]]] }], ["pluck", "i", { table, filters: [["eq", e, -2n]] }], ["pluck", "i", { table, filters: [e] }]]);
  },
};
