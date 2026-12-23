// A WebSocket client that behaves like the official one where it matters (it reconnects and repeats what
// was not answered) and tells everything the official one hides: timestamps and every transition.
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { sleep } from "./cluster.mjs";

export const ts = (b64) => Buffer.from(b64, "base64").readBigUInt64LE();
const ZERO = "AAAAAAAAAAA=";

export class Client {
  // `url` is a string, or a function that names the address of the next connection.
  constructor(url, { onTransition = () => {}, headers = {} } = {}) {
    Object.assign(this, { url, headers, onTransition, session: randomUUID(), next: 0, open: new Map(), queries: new Map(), state: {}, seen: ZERO, connects: 0, closed: false, codes: [] });
    this.connect();
  }
  connect() {
    if (this.closed) return;
    const ws = new WebSocket(`${(typeof this.url === "function" ? this.url() : this.url).replace("http", "ws")}/api/1.52.0/sync`, { perMessageDeflate: false, headers: this.headers, handshakeTimeout: 5000 });
    this.ws = ws;
    this.heard = Date.now();
    ws.on("open", () => {
      this.send({ type: "Connect", sessionId: this.session, connectionCount: this.connects++, lastCloseReason: null, maxObservedTimestamp: this.seen === ZERO ? undefined : this.seen, clientTs: Date.now() });
      this.version = { querySet: 0, identity: 0, ts: ZERO };
      this.set = 0;
      if (this.queries.size) this.modify([...this.queries].map(([queryId, [udfPath, args]]) => ({ type: "Add", queryId, udfPath, args: [args] })));
      for (const [requestId, m] of this.open) if (m.type === "Mutation" || !m.sent) this.push(requestId, m);
    });
    ws.on("message", (raw) => this.on(JSON.parse(raw)));
    ws.on("error", () => {});
    ws.on("close", async (code) => {
      if (this.ws !== ws) return;
      this.codes.push(code);
      await sleep(20 + Math.random() * 200);
      this.connect();
    });
    // The official client gives up on a server that says nothing for 30 seconds.
    clearInterval(this.timer);
    this.timer = setInterval(() => Date.now() - this.heard > (this.patience ?? 30000) && ws.terminate(), 500);
  }
  send(m) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(m)); }
  modify(modifications) { this.send({ type: "ModifyQuerySet", baseVersion: this.set, newVersion: ++this.set, modifications }); }
  push(requestId, m) { m.sent = true; this.send({ type: m.type, requestId, udfPath: m.path, args: [m.args] }); }
  run(type, path, args) {
    const requestId = this.next++;
    return new Promise((ok, no) => {
      const m = { type, path, args, ok, no };
      this.open.set(requestId, m);
      if (this.ws.readyState === 1) this.push(requestId, m);
    });
  }
  mutation(path, args) { return this.run("Mutation", path, args); }
  action(path, args) { return this.run("Action", path, args); }
  watch(path, args) {
    const queryId = this.next++;
    this.queries.set(queryId, [path, args]);
    if (this.ws.readyState === 1) this.modify([{ type: "Add", queryId, udfPath: path, args: [args] }]);
    return queryId;
  }
  on(m) {
    this.heard = Date.now();
    if (m.type === "MutationResponse" || m.type === "ActionResponse") {
      const w = this.open.get(m.requestId);
      this.open.delete(m.requestId);
      if (m.success) w?.ok({ value: m.result, ts: m.ts && ts(m.ts) });
      else w?.no(Object.assign(new Error(m.result), { failed: true }));
    }
    if (m.type === "FatalError") this.fatal = m.error;
    if (m.type === "Transition") {
      if (JSON.stringify(m.startVersion) !== JSON.stringify(this.version)) this.gap = `${JSON.stringify(m.startVersion)} after ${JSON.stringify(this.version)}`;
      this.version = m.endVersion;
      if (ts(m.endVersion.ts) > ts(this.seen)) this.seen = m.endVersion.ts;
      for (const x of m.modifications) {
        if (x.type === "QueryUpdated") this.state[x.queryId] = x.value;
        if (x.type === "QueryFailed") this.failure = x.errorMessage;
      }
      this.onTransition(this, m);
    }
  }
  cut() { this.ws.terminate(); }
  close() { this.closed = true; clearInterval(this.timer); this.ws.terminate(); }
}
