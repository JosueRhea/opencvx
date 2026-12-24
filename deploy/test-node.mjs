// node deploy/test-node.mjs [IMAGE]: whether actions in Node.js and analytics work in the image, started as compose.yaml says, and
// actions are kept away from what they must not reach. The cluster is a project called opencvx-node-test on ports 8181 and
// 8544, and is removed at the end. Without IMAGE it builds one.
import { execFileSync } from "node:child_process";
import { walls } from "./walls.mjs";

const here = import.meta.dirname;
const url = "http://one.localhost:8181";
const env = { ...process.env, COMPOSE_PROJECT_NAME: "opencvx-node-test", OPENCVX_IMAGE: process.argv[2] ?? "opencvx-node-test", HTTP_PORT: "8181", HTTPS_PORT: "8544", POSTGRES_PASSWORD: "of-the-server", OPENCVX_NODE_DISK: "400m", OPENCVX_URL: "http://{}.localhost", OPENCVX_SITE_URL: "http://{}.site.localhost", API_HOSTS: "http://localhost, http://*.localhost", SITE_HOSTS: "http://*.site.localhost" };
const compose = (...a) => execFileSync("docker", ["compose", ...a], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
let wrong = 0;
const check = (what, ok, more = "") => { console.log(`${ok ? "ok  " : "BAD "} ${what} ${ok ? "" : JSON.stringify(more)}`); if (!ok) wrong++; };

try {
  if (!process.argv[2]) compose("build", "opencvx-1");
  compose("up", "-d", "--wait");
  const count = (n) => +compose("exec", "-T", n, "bash", "-c", "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -o 's[l]eep 98765' | wc -l");
  const key = compose("exec", "-T", "opencvx-1", "opencvx", "deployment", "create", "one");
  await walls({ url, key, check, closed: ["postgres/5432", "opencvx-1/3210", "opencvx-2/3210", "caddy/80", "169.254.169.254/80"], secrets: ["of-the-server"], strays: () => count("opencvx-1") + count("opencvx-2") });
  // Both nodes, one after the other: the load balancer takes turns.
  const analytics = async (method, where, body) => (await fetch(`${url}/api/v1/analytics${where}`, { method, headers: { authorization: `Convex ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  await analytics("PUT", "", { enabled: true });
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await analytics("POST", "/query", { sql: "SELECT 42 AS n" }));
  const copies = compose("exec", "-T", "opencvx-1", "bash", "-c", "ls -d /var/cache/opencvx/analytics/*/*/data");
  check("analytics, with a copy for each node in the volume", answers.every((a) => a.rows?.[0][0] === 42) && copies.split("\n").length === 2, [answers, copies]);
  const said = compose("logs", "opencvx-1", "opencvx-2");
  check("the servers complain about nothing", !/only a guard|turned off|no directory/.test(said), said.slice(-500));
} finally {
  compose("down", "-v", "--remove-orphans");
  if (!process.argv[2]) try { execFileSync("docker", ["image", "rm", "opencvx-node-test"], { stdio: "ignore" }); } catch {}
}
process.exit(wrong ? 1 : 0);
