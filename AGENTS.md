# Rules for every agent

Read this, then your row in [PLAN.md](PLAN.md), then the code you will touch. If a rule blocks you,
stop and tell the lead. Do not work around it.

## Start

```sh
git worktree add .wt/NAME -b wp/NAME && cd .wt/NAME     # the lead usually did this
scripts/setup.sh                                        # references, npm packages, V8 shim
scripts/pg.sh start                                     # shared Postgres; never stop it
```

Before writing Blood, read `.ref/blood/skills/blood/SKILL.md`, `references/language.md` and
`references/traps.md`. Then [docs/blood-notes.md](docs/blood-notes.md).
`blood guide std` lists the standard library. Look a signature up, don't guess it.

## The order of work

1. **Scenarios first.** List your items: `cd conformance && node run.mjs --self --coverage --owner NAME`.
   Write scenarios in `conformance/scenarios/NAME.mjs` until each one is exercised, including its
   errors and edge cases.
2. **Prove them.** `node run.mjs --self --only YOUR,SCENARIOS` must pass three times in a row.
3. **Then build**, until `scripts/gate.sh YOUR,SCENARIOS` passes.
4. **Finish** with the full `scripts/gate.sh`. Nothing that was green may turn red.

## Truth

- The official backend's **behaviour** decides, not its docs, your memory or what seems better.
  Bugs and error texts are behaviour. Read `.ref/convex-backend` to understand it.
- **Never copy code from `.ref/convex-backend`**, translated or not. Its licence forbids some uses.
  Only `npm-packages/convex` is Apache-2.0. Matching an error message or wire format is fine.
- Never make a check pass by weakening it. Only the lead changes `conformance/run.mjs`,
  `conformance/lib/`, `inventory.json`, `owners.json` and existing scenarios. If two correct backends can
  differ on something, show the lead two `--self` runs that differ.
- No special cases for the test app, no canned answers, no `TODO` that returns success. Unfinished
  means it fails loudly and is in your report.

## Ownership

- Edit only what your package owns in PLAN.md, plus: your scenario file; app modules
  `conformance/apps/main/convex/NAME*.ts`; and your own lines in its `schema.ts`, `http.ts` and
  `crons.ts` (names start with your package name).
- Each package is a namespace: `src/store/` is `namespace opencvx.store`.
- Need a change elsewhere? Send its owner the exact change. Don't edit it yourself.

## Contracts

`src/types.blood`, `src/hub.blood`, `src/main.blood`, `sql/schema.sql`, `package.blood` and these files belong to
the lead. To change one, send: what you need, the smallest change, and who else it affects. Then
continue against the current contract. Your public functions are a contract too: once
merged, change them only with their callers' agreement.

## Correctness

- **Tenancy:** every SQL statement filters on `dep`. Every cache key contains it.
- **Any node, any time:** nothing may depend on two requests reaching the same node, or on a node
  surviving. In memory there are only caches, and losing them is always safe.
- **Reads are recorded.** Whatever a query or mutation looked at goes into `Txn.reads`, including
  what it did *not* find. A missing range means a lost update or a dead subscription.
- **One clock:** order comes from commit timestamps, never from a machine's clock.
- **Never trap on outside data.** A trap kills the node for all tenants. No `v[i]`, unchecked
  arithmetic or slicing on request, database or JavaScript values: use the forms that fail.
- **Bound everything** a client controls: sizes, counts, depth, time, queue lengths.
- **Paging queries put `LIMIT` inside, before the join** (see `conformance/lib/schema-check.mjs`).
  Otherwise a page of 100 reads the whole range.
- No `NOTIFY` inside a commit. No network call while holding the deployment lock.
- Public keys and outgoing TLS go through `native/` (OpenSSL). Hashes, HMAC and AES-GCM are `std.crypto`, which runs in constant time. Never log secrets, tokens or document contents.

## Code

- Simplest thing that is right. No options, layers or helpers for later. No new dependency
  without the lead.
- Comments say why, in full sentences, and only when the code cannot.
- Tests live beside the code as `*_tests.blood`. Every bug fixed gets one that failed before.
- `blood lint` is clean for our code.

## Git and the machine

- Commit on your branch in small steps, each one compiling. Never push, never rebase or edit another branch, never
  commit secrets. The lead merges.
- The full gate takes about a minute with the default `GATE_JOBS=8`. While others work, use `GATE_JOBS=2`.
  The reference's answers are kept in `conformance/.reference/`, so it runs again only for what they depend on:
  after a change to a scenario its share of the scenarios, after one to the test app or the harness all of them
  (four minutes). What differs from a record is always asked of a running reference before it is reported.
  `GATE_OUT=DIR` keeps the transcripts; `node conformance/lib/left.mjs DIR [SCENARIO]` lists what differs.
- In scripts, search output for `identical`: when the reference dies, no `DIFF` line is printed either.
- The machine is shared: one full gate per agent at a time. Use your own `--out` directory, free
  ports and databases named `opencvx_NAME_*`; drop them afterwards. Stop only processes you started,
  **by PID**. Never `pkill`, `killall` or a kill by name: one such pattern matched `/Applications/` and closed the owner's apps.
- Rebuild with `native/build.sh` after changing `native/`, `runtime/` or `sql/`: they are embedded in the library.
- Your internal loop is `blood test`. Checks you write should finish in about a minute.
- Builders do not start agents of their own.

## Report

End with exactly this. Numbers come from commands you ran; "not done" is a good answer, a wrong
"done" is not.

```
PACKAGE    name, branch, last commit
GATE       last lines of scripts/gate.sh
COVERAGE   x/y of my inventory items; the missing ones and why
NOT DONE   everything incomplete, skipped or uncertain
REQUESTS   contract changes, changes for other packages
SURPRISES  behaviour of the reference or of Blood that others should know
```
