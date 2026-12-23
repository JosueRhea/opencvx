// Runs one test in this process. A test is `export default async (report, flags) => {}`.
import { Report } from "./report.mjs";
const [name, ...flags] = process.argv.slice(2);
const report = new Report(name);
const has = (n, d) => { const f = flags.find((f) => f === `--${n}` || f.startsWith(`--${n}=`)); return f ? (f.includes("=") ? f.split("=")[1] : true) : d; };
process.on("unhandledRejection", (e) => { report.check("no stray failure", false, String(e?.stack ?? e).slice(0, 500)); });
try {
  await (await import(`../tests/${name}.mjs`)).default(report, has);
} catch (e) {
  report.check("the test runs to its end", false, String(e?.stack ?? e).slice(0, 1500));
}
process.exit(report.wrong ? 1 : 0);
