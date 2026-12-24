# Upgrades

Installed with [the installer](install.md): `sudo opencvx upgrade`. With the compose file:

```sh
git pull && deploy/upgrade.sh        # builds, then replaces one node after the other
```

On several machines: load the new image everywhere, then replace node after node, and wait each time until `/_opencvx/health` says 200.
Take a backup before (`deploy/backup.sh`). To watch whether anybody notices: `node deploy/load.mjs URL ADMIN_KEY --steady 120` on a
deployment made for it.

Go back by starting the old image. That works as long as the old version can live with the schema, which it
checks itself. If it cannot, it says `this opencvx is too old for the database`.

## How the schema changes

The database knows its version (`schema_version`). A node that starts brings it to its own version first, and nodes that
start together take turns. `opencvx deployment ...` does the same, so do not run a new image against the database "just to list" before
you want the upgrade. Nodes of the version before go on serving meanwhile, and may even restart. A node that can no longer work
with the database ends within about a second, and does not start again.

`cluster-tests/tests/upgrade.mjs` does all this with a million documents and constant writes, and kills the node that
changes the schema.

## Writing a change

`sql/schema.sql` is a list of steps. Everything before the first line with `--@` is version 1. **Until the first
release, version 1 may still change. After that nothing in the file ever changes again; it only grows.**

```sql
--@ 2 when a deployment was made
ALTER TABLE deployments ADD COLUMN born timestamptz;
--@ 3 alone, an index
DROP INDEX IF EXISTS docs_born;
CREATE INDEX CONCURRENTLY docs_born ON docs (dep, ts);
--@ 4 oldest=3 the old column goes
ALTER TABLE deployments DROP COLUMN made;
```

- A step is one transaction, and either happens or does not. It waits 2 seconds for locks and is tried again after that, so that it does
  not hold up everybody else.
- **`alone`** runs each statement for itself, without a transaction, as `CREATE INDEX CONCURRENTLY` demands. A
  semicolon at the end of a line ends a statement. It must be possible to run the step again from the start: a node can die in the middle.
- **`oldest=N`** says that versions before N cannot work with the result. Then upgrades from those need all nodes stopped.
- Nodes of the previous version run while a step happens and for as long as the operator likes. So a change that old
  nodes do not understand takes two releases: the first adds the new form, and its code writes both and reads either. The second,
  with `oldest=`, removes the old form.
- Never rewrite a large table in a step (`ALTER COLUMN ... TYPE`, `UPDATE` of everything): it locks out all tenants. Fill in the
  background instead, as chores do.
