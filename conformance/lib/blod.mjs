// Starts blod with a deployment in a database of its own, on the development Postgres.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { ROOT, track, waitFor } from "./targets.mjs";

const repo = path.resolve(ROOT, "..");
const bin = process.env.BLOD_BIN ?? path.join(repo, "bin/blod");
const server = process.env.BLOD_PG ?? "postgres://blod@127.0.0.1:54329";

async function sql(text) {
  const c = new pg.Client(`${server}/postgres`);
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

export async function startBlod({ port, sitePort, log = "blod" }) {
  const name = "conformance";
  const database = `blod_conf_${process.pid}_${port}`;
  await sql(`CREATE DATABASE ${database}`);
  const db = `${server}/${database}?sslmode=disable`;
  const adminKey = execFileSync(bin, ["deployment", "create", name, "--db", db]).toString().trim();
  const siteUrl = `http://127.0.0.1:${sitePort}`;
  const args = ["serve", "--db", db, "--port", `${port}`, "--site-port", `${sitePort}`, "--site-url", siteUrl, "--deployment", name];
  fs.mkdirSync(path.join(ROOT, ".oracle"), { recursive: true });
  const p = track(spawn(bin, args, { env: { ...process.env, BLOD_ALLOW_PRIVATE_FETCH: "1" }, stdio: ["ignore", "pipe", "pipe"] }), path.join(ROOT, `.oracle/${log}.log`));
  await waitFor(`http://127.0.0.1:${port}/version`, 20000, p.status);
  return {
    name: "blod",
    url: `http://127.0.0.1:${port}`,
    siteUrl,
    adminKey,
    log: p.log,
    status: p.status,
    stop() {
      p.child.kill("SIGKILL");
      return sql(`DROP DATABASE ${database} WITH (FORCE)`);
    },
  };
}
