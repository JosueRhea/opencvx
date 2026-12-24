# Teams, projects, logging in and backups

A node that is started with `--control-url URL` also does what Convex's own servers do for its cloud: people log in, make projects, and the
CLI makes the deployments. `URL` is an address that leads to the nodes and is not the address of a deployment. The CLI is the one of Convex,
unchanged.

## The first person

On a machine that reaches the database:

```sh
opencvx member link you@example.com --control-url https://cloud.example.com
```

It prints an address. Open it and choose a password. The link works once, within a week. The same command helps who has forgotten
the password. Nobody can register by themselves.

## Logging in the CLI

```sh
export CONVEX_PROVISION_HOST=https://cloud.example.com
npx convex login --override-auth-url https://cloud.example.com
npx convex dev
```

The first line has to be set whenever the CLI is used, for example in the shell's profile or with direnv. `login` shows a code and opens a
page where you confirm it. In CI, set `CONVEX_DEPLOY_KEY` instead, from `npx convex deployment token create NAME`, and also `CONVEX_PROVISION_HOST`.

`npx convex dev` asks for a project and makes it. Everybody in a team has a development deployment of their own, and the project has one for
production, which only admins of the team and whoever made the project may use. A preview lives for 14 days after the last deploy.

- **Keys** are asked about at every request. A key that is deleted, or a person who leaves the team, is out at once.
- **Deleting is final.** Deleting a project deletes its deployments and their backups.
- A deployment made with `opencvx deployment create` belongs to no project. `opencvx deployment place main my-team/my-app prod` puts it into one. Its
  key and address stay.

## Backups

Deployments in a project have the [backup API of Convex](https://docs.convex.dev/deployment-api): `/api/v1/backups` of the deployment, with
its key.

```sh
curl -X POST $URL/api/v1/backups/request -H "Authorization: Convex $KEY"
curl -X PUT  $URL/api/v1/backups/schedule -H "Authorization: Convex $KEY" -H 'Content-Type: application/json' \
     -d '{"frequency":"daily","hourUtc":3,"minuteUtc":0,"expirationDeltaSecs":1209600}'
curl         $URL/api/v1/backups          -H "Authorization: Convex $KEY"
curl -X POST $URL/api/v1/backups/restore -H "Authorization: Convex $KEY" -H 'Content-Type: application/json' -d '{"backupId":"ID"}'
```

- A backup is a ZIP file with all tables, and with the files unless `includeStorage` is `false`. It does not have the code, the environment
  variables or the scheduled functions. It is kept for 7 days, or for what a schedule says, up to 30.
- `restore` makes an import that replaces every table. It waits until somebody confirms it: `POST /api/v1/imports/IMPORT/confirm`.
- With `"sourceDeploymentName"` a backup of another deployment is restored, for example production into development. The key must be
  one that the control plane gave to a person or a project who may use both. A deploy key is only for its own deployment.
- **Backups are kept where files are:** in the same Postgres, unless there is an S3-compatible store. So they help against mistakes,
  not against the loss of the server. For that see [backup.md](backup.md).
- Nobody is told when a scheduled backup fails. Look at the list.
