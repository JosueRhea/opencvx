// Records which syscalls the convex package really made, so syscall coverage is measured rather
// than claimed. The harness strips these lines from transcripts before comparing.
declare const Convex: any;
if (typeof Convex !== "undefined" && !(globalThis as any).__traced) {
  (globalThis as any).__traced = true;
  const seen = new Set<string>();
  for (const k of ["syscall", "asyncSyscall", "jsSyscall"]) {
    const orig = Convex[k];
    if (!orig) continue;
    try {
      Convex[k] = (op: string, args: any) => {
        if (!seen.has(op)) {
          seen.add(op);
          console.log("@@syscall " + op);
        }
        return orig.call(Convex, op, args);
      };
    } catch {}
  }
}
export {};
