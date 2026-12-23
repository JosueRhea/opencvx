# Blood, as learned here

Read the official skill first. These are the things that cost us time.

- No imports. Items of a parent namespace are written in full (`blod.Val`).
- A `linear struct` can never be borrowed across forks. A plain struct holding channels and mutexes can, and must then be
  consumed by hand (`Hub.close`).
- `priv fn Type.method` is visible only in its own file; a free `priv fn` in the whole namespace.
- In `catch`, an arm that re-raises must be exactly `_ => ?`. An arm like `e => ...` that uses `e` as a value works only when
  one error type is possible: otherwise name each type.
- `let` and `match` with leading-dot variants need a type annotation.
- `.to_owned()` on views, `.clone()` on owned values, `.to_vec()` on slices. Slices of local strings need `.clone()`.
- `Map` has no mutable view: `with_value_mut`, or remove and insert.
- Evaluate arguments before passing `mut c` in the same call.
- `(a ?? b) == c` needs its parentheses. `$` in a string literal is `$$`.
- Function pointers carry no effects. A closure cannot contain another closure call. Pattern bindings cannot be `mut`.
- A linear value must be consumed on every path: put the fallible part in a function of its own, catch around it, then close.
- `blood build` finds moves out of borrows that `blood check` accepts. `blood build` does not see a changed `prelude.js` or
  `schema.sql`: run `native/build.sh` first. A stale native build shows up as "malformed JSON".
- A test that needs the database runs in `provide { std.sys.Host, std.tasks.PoolTasks } { ... }`; see `src/store/rig_tests.blood`.
- A thread blocked in C keeps its scheduler slot. Wait in Blood, not in C.
- On macOS a killed Postgres connection may never be reported to the client. Use `blod.store.query`, which has a read limit.
- The installed packages can differ from `.ref/blood`: `blood show NAME` tells the truth.
