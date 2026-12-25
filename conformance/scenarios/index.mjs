// Collects every scenario file, so work packages add files instead of editing a shared one.
import fs from "node:fs";
const here = new URL(".", import.meta.url);
export const scenarios = {};
export const fileOf = {}; // the file a scenario is in
for (const f of fs.readdirSync(here).filter((f) => f.endsWith(".mjs") && f !== "index.mjs").sort((a, b) => (b === "core.mjs") - (a === "core.mjs") || a.localeCompare(b)))
  for (const [name, fn] of Object.entries((await import(new URL(f, here))).scenarios)) {
    if (scenarios[name]) throw new Error(`two scenarios are called ${name}`);
    scenarios[name] = fn;
    fileOf[name] = f;
  }
