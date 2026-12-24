// Starts opencvx with a deployment in a database of its own, on the development Postgres. With
// OPENCVX_NODES=3 it is three nodes, and each request goes to the next one.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { ROOT, track, waitFor } from "./targets.mjs";
import { freePorts } from "./proxy.mjs";
import { balancer } from "../../cluster-tests/lib/balancer.mjs";

const repo = path.resolve(ROOT, "..");
const bin = process.env.OPENCVX_BIN ?? path.join(repo, "bin/opencvx");
const server = process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329";

async function sql(text) {
  const c = new pg.Client(`${server}/postgres`);
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

export async function startOpencvx({ port, sitePort, log = "opencvx" }) {
  const name = "conformance";
  const database = `opencvx_conf_${process.pid}_${port}`;
  await sql(`CREATE DATABASE ${database}`);
  const db = `${server}/${database}?sslmode=disable`;
  const adminKey = execFileSync(bin, ["deployment", "create", name, "--db", db]).toString().trim();
  const siteUrl = `http://127.0.0.1:${sitePort}`;
  const count = +(process.env.OPENCVX_NODES ?? 1);
  const ports = count > 1 ? await freePorts(2 * count) : [port, sitePort];
  const args = ["serve", "--db", db, "--url", `http://127.0.0.1:${port}`, "--site-url", siteUrl, "--deployment", name, ...(count > 1 ? ["--workers", "4"] : [])];
  fs.mkdirSync(path.join(ROOT, ".oracle"), { recursive: true });
  const nodes = Array.from({ length: count }, (_, i) => track(spawn(bin, [...args, "--port", `${ports[i]}`, "--site-port", `${ports[count + i]}`], { env: { ...process.env, OPENCVX_ALLOW_PRIVATE_FETCH: "1" }, stdio: ["ignore", "pipe", "pipe"] }), path.join(ROOT, `.oracle/${log}${i ? `-${i}` : ""}.log`)));
  await Promise.all(nodes.map((p, i) => waitFor(`http://127.0.0.1:${ports[i]}/version`, 20000, p.status)));
  const balancers = count > 1 ? [await balancer(ports.slice(0, count), port), await balancer(ports.slice(count), sitePort)] : [];
  return {
    name: "opencvx",
    url: `http://127.0.0.1:${port}`,
    siteUrl,
    adminKey,
    log: nodes[0].log,
    status: () => nodes.map((p) => p.status()).find(Boolean) ?? null,
    stop() {
      for (const b of balancers) b.stop();
      for (const p of nodes) p.child.kill("SIGKILL");
      return sql(`DROP DATABASE ${database} WITH (FORCE)`);
    },
  };
}
