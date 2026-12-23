// Which parts of the reference's surface (inventory.json) really crossed the wire.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./targets.mjs";

const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, "inventory.json"), "utf8"));
const pattern = (r) => {
  const [verb, p] = r.split(" ");
  const re = p.split("/").map((s) => (s.startsWith("{*") ? ".+" : s.startsWith("{") ? "[^/]+" : s.replace(/[.]/g, "\\."))).join("/");
  return [r, new RegExp(`^${verb === "ANY" ? "\\w+" : verb} ${re}$`), (p.match(/{/g) ?? []).length];
};
// Literal routes win over ones with parameters.
const routes = inventory.route.map(pattern).sort((a, b) => a[2] - b[2]);

// Every item belongs to exactly one work package: the first rule in owners.json that matches.
const owners = JSON.parse(fs.readFileSync(path.join(ROOT, "owners.json"), "utf8")).map(([o, re]) => [o, new RegExp(re)]);
export const ownerOf = (item) => owners.find(([, re]) => re.test(item))?.[0];
const orphans = Object.entries(inventory).flatMap(([k, all]) => all.map((x) => `${k} ${x}`)).filter((x) => !ownerOf(x));
if (orphans.length) throw new Error(`no work package owns: ${orphans.join(", ")}`);

export function coverage(seen) {
  const hit = { route: new Set(), syscall: new Set(), sync: new Set(), system: new Set() };
  for (const s of seen) {
    const kind = s.slice(0, s.indexOf(" "));
    const name = s.slice(kind.length + 1);
    const known = kind === "route" ? routes.find(([, re]) => re.test(name))?.[0] : inventory[kind].includes(name) ? name : undefined;
    if (known) hit[kind].add(known);
  }
  return Object.fromEntries(Object.entries(inventory).map(([k, all]) => [k, { all: all.length, hit: [...hit[k]].sort(), missing: all.filter((x) => !hit[k].has(x)) }]));
}
