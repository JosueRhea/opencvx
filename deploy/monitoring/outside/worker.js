// Watches from outside what cannot tell of its own death: the machine, its network, its name and certificate, and the
// monitoring on it. A Cloudflare Worker that runs every minute. See docs/monitoring.md.
//   HEALTH_URL   https://NAME/_opencvx/health
//   ALERT_URL    where to send messages, an ntfy topic
//   ALERT_TOKEN  of an ntfy account. Without it ntfy.sh mostly refuses: Workers share their addresses with many others
//   SECRET       the monitoring calls /beat/SECRET every five minutes
const SILENT_MS = 16 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reachable(url) {
  let why;
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(8000);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), cache: "no-store" });
      if (r.status === 200) return;
      why = `it answers ${r.status}`;
    } catch (e) { why = e.message; }
  }
  return why;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || !env.SECRET || new URL(request.url).pathname !== `/beat/${env.SECRET}`) return new Response("", { status: 404 });
    await env.STATE.put("beat", `${Date.now()}`);
    return new Response("", { status: 200 });
  },
  async scheduled(_, env) {
    const [why, beat, before] = await Promise.all([reachable(env.HEALTH_URL), env.STATE.get("beat"), env.STATE.get("trouble")]);
    // Before the first sign of life there is nothing to miss.
    const silent = beat && Date.now() - +beat > SILENT_MS;
    const now = [why && "server", silent && "monitoring"].filter(Boolean).join();
    if (now === (before ?? "")) return;
    const text = [why && `The server cannot be reached from outside: ${why}`, silent && `The monitoring has said nothing for ${Math.round((Date.now() - +beat) / 60_000)} minutes`].filter(Boolean).join(". ") || "The server and its monitoring are back.";
    const r = await fetch(env.ALERT_URL, { method: "POST", body: text, headers: { ...(env.ALERT_TOKEN && { authorization: `Bearer ${env.ALERT_TOKEN}` }), title: now ? "opencvx is in trouble" : "opencvx is well again", priority: now ? "urgent" : "default", tags: now ? "rotating_light" : "white_check_mark" } });
    // Said only when it was heard; otherwise the next minute tries again.
    if (r.ok) await env.STATE.put("trouble", now);
    else throw new Error(`the message was refused: ${r.status}`);
  },
};
