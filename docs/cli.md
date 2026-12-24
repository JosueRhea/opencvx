# The `opencvx` command on your computer

```sh
curl -fsSL https://github.com/JosueRhea/opencvx/releases/latest/download/cli.sh | sh
opencvx login https://cloud.example.com
```

It is one file in `~/.local/bin`, for macOS on Apple silicon and for Linux, and needs `curl`. The same line brings it to the newest version. (On a server, `opencvx` is the server's own program.)

It uses the login and the `.env.local` of Convex's CLI. What it does not know itself, such as `opencvx dev`, `deploy` or `env set`, it hands to `npx convex` with
the address of your server, so nobody has to set `CONVEX_PROVISION_HOST`. `npx convex` by itself works as before.

| | |
|---|---|
| `opencvx logs` | The last 50 runs, and back to the prompt. `-f` goes on with what comes |
| `opencvx logs orders:pay --failed --since 1h` | Of one function or one file (`orders`), only what failed, since when. Also `--level warn`, `--text TEXT`, `--kind action` |
| `opencvx logs --request ID` | One request and all that it called |
| `opencvx errors` | What failed in the last day: each error once, with how often |
| `opencvx insights` | Write conflicts, and functions that read too much |
| `opencvx query 'db.query("orders").take(5)'` | Any code that reads, from an expression to several lines with `return`, also from the standard input. The server refuses writes |
| `opencvx sql 'SELECT status, count(*) FROM orders GROUP BY status'` | Counts, sums and joins over all of the data, in a [copy for analytics](analytics.md). `opencvx sql --on` switches it on first |
| `opencvx data orders status=paid` | The newest documents, or those with such a value. It reads the table to find them, so use `query` with an index on a large one |
| `opencvx run orders:pay id=k57… amount=5` | Runs a function. Arguments as `NAME=VALUE` or as JSON |
| `opencvx open logs` | The dashboard, at this deployment |

`--prod` and `--deployment NAME` choose another deployment, and `--json` prints JSON, for `jq` or an AI. `opencvx --help` has the rest.

A deployment keeps its last 50,000 runs or 32 MB of logs, and drops the oldest when there is twice as much. For more, send them somewhere with a log stream.
