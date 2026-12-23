// One test's findings.
export class Report {
  constructor(name) { Object.assign(this, { name, wrong: 0, lines: [] }); }
  say(line) { console.log(`     ${this.name}: ${line}`); }
  check(what, ok, more = "") {
    console.log(`${ok ? "ok  " : "BAD "} ${this.name}: ${what} ${more}`);
    if (!ok) this.wrong++;
    return ok;
  }
}
