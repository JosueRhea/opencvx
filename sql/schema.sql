-- One Postgres database ("shard") holds many deployments. Every row starts with its deployment,
-- and every statement filters on it. Owned by the lead (AGENTS.md, "Contracts").
CREATE TABLE deployments (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name     text   NOT NULL UNIQUE,
  secret   bytea  NOT NULL,
  -- Commit clock. Locked FOR UPDATE by whichever node is committing.
  last_ts  bigint NOT NULL DEFAULT 0,
  -- All bytes ever written by its commits.
  wrote    bigint NOT NULL DEFAULT 0
);

-- Deployments that were deleted, but still have rows in other tables (src/cluster/tenants.blood). Every
-- other table with a column `dep` is emptied for them.
CREATE TABLE doomed (
  dep   bigint PRIMARY KEY,
  since timestamptz NOT NULL DEFAULT now()
);

-- Every version of every document. A null body is a deletion.
CREATE TABLE docs (
  dep  bigint NOT NULL,
  tbl  integer NOT NULL,
  id   bytea  NOT NULL,
  ts   bigint NOT NULL,
  body text,
  PRIMARY KEY (dep, tbl, id, ts)
);

-- Every version of every index entry. A null id means the key left the index at `ts`.
-- `key` is at most 2000 bytes, then a sha256 of the rest (Postgres caps btree entries at 2704).
CREATE TABLE idx (
  dep bigint NOT NULL,
  ix  integer NOT NULL,
  key bytea  NOT NULL,
  ts  bigint NOT NULL,
  tbl integer NOT NULL,
  id  bytea
);
CREATE UNIQUE INDEX idx_scan ON idx (dep, ix, key, ts DESC);
CREATE INDEX idx_scan_desc ON idx (dep, ix, key DESC, ts DESC);

-- Every version of what the text and vector indexes know about each document (src/search). A null
-- body means that the document left the index. Nodes load an index in order of `ts` and then follow it.
CREATE TABLE search (
  dep  bigint  NOT NULL,
  id   bytea   NOT NULL,
  ix   integer NOT NULL,
  ts   bigint  NOT NULL,
  body bytea STORAGE EXTERNAL,
  PRIMARY KEY (dep, id, ix, ts)
);
CREATE INDEX search_news ON search (dep, ix, ts, id);

-- The log every node tails. `keys` is what the commit touched, for conflict checks and
-- subscriptions; `token` lets a node find out whether a commit it lost contact with happened.
CREATE TABLE commits (
  dep   bigint NOT NULL,
  ts    bigint NOT NULL,
  token uuid   NOT NULL,
  keys  bytea  NOT NULL,
  -- The function that wrote, and how many bytes.
  source text  NOT NULL DEFAULT '',
  size  bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (dep, ts)
);
CREATE INDEX commits_token ON commits (dep, token);

-- What is to be done and when, in nanoseconds of this server's clock: scheduled functions (pool 0),
-- crons (1) and results to forget (2). The job itself is a document, so whether it ran is decided
-- by the transaction. A lease only keeps two nodes from trying at the same time.
CREATE TABLE jobs (
  dep         bigint   NOT NULL,
  pool        smallint NOT NULL,
  id          bytea    NOT NULL,
  due         bigint   NOT NULL,
  lease_until bigint   NOT NULL DEFAULT 0,
  PRIMARY KEY (dep, pool, id)
);
CREATE INDEX jobs_due ON jobs (dep, pool, due) WHERE lease_until = 0;
CREATE INDEX jobs_leased ON jobs (dep, pool, lease_until) WHERE lease_until > 0;

-- When to look at a deployment's jobs again. With it, nobody has to look at every deployment, and one
-- with many jobs that are due is looked at as seldom as any other. Whoever changes jobs changes this
-- first: its row is their lock.
CREATE TABLE wakes (
  dep  bigint   NOT NULL,
  pool smallint NOT NULL,
  due  bigint   NOT NULL,
  PRIMARY KEY (dep, pool)
);
CREATE INDEX wakes_due ON wakes (due);

CREATE FUNCTION clock_ns() RETURNS bigint LANGUAGE sql VOLATILE AS $$ SELECT (extract(epoch FROM clock_timestamp()) * 1000000000)::bigint $$;

-- Part of a commit: jobs that are due at another time now, or, without one, not at all. The times
-- come from a node whose clock says `wall`. Crons follow the clock on the wall, which is ours; what
-- a function puts off for a second comes a second later, whatever its node takes the time to be.
CREATE FUNCTION note_jobs(d bigint, pools smallint[], ids bytea[], dues bigint[], wall bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t bigint := clock_ns();
BEGIN
  INSERT INTO wakes SELECT d, p, min(CASE WHEN u IS NULL THEN t WHEN p = 1 THEN u ELSE u + t - wall END) FROM unnest(pools, dues) AS x(p, u) GROUP BY p ORDER BY p
    ON CONFLICT (dep, pool) DO UPDATE SET due = least(wakes.due, excluded.due);
  DELETE FROM jobs j USING unnest(pools, ids, dues) AS x(p, i, u) WHERE j.dep = d AND j.pool = x.p AND j.id = x.i AND x.u IS NULL;
  INSERT INTO jobs SELECT d, p, i, CASE WHEN p = 1 THEN u ELSE u + t - wall END, 0 FROM unnest(pools, ids, dues) AS x(p, i, u) WHERE u IS NOT NULL
    ON CONFLICT (dep, pool, id) DO UPDATE SET due = excluded.due, lease_until = 0;
END $$;

-- Leases up to `most` jobs that are due, those longest due first, but no more of a deployment than may
-- run at once, each with the time by this server's clock. The last row has no job, and says how long
-- nothing else will be due.
CREATE FUNCTION claim_jobs(most integer, lease bigint) RETURNS TABLE (o_dep bigint, o_pool smallint, o_id bytea, o_wait bigint) LANGUAGE plpgsql AS $$
DECLARE
  w record;
  t bigint := clock_ns();
  room integer := most;
  width integer;
  busy integer;
  got integer;
  soon bigint;
BEGIN
  FOR w IN SELECT x.dep, x.pool FROM wakes x WHERE x.due <= t ORDER BY x.due LIMIT 64 FOR UPDATE SKIP LOCKED LOOP
    EXIT WHEN room <= 0;
    width := CASE WHEN w.pool = 2 THEN 256 ELSE 8 END;
    SELECT count(*) INTO busy FROM jobs j WHERE j.dep = w.dep AND j.pool = w.pool AND j.lease_until > t;
    -- Results are forgotten in bulk, one bulk at a time.
    IF w.pool = 2 AND busy > 0 THEN busy := width; END IF;
    got := 0;
    IF busy < width THEN
      RETURN QUERY WITH late AS (
        SELECT j.id FROM jobs j WHERE j.dep = w.dep AND j.pool = w.pool AND j.lease_until > 0 AND j.lease_until <= t ORDER BY j.lease_until LIMIT width - busy
      ), next AS (
        SELECT j.id FROM jobs j WHERE j.dep = w.dep AND j.pool = w.pool AND j.lease_until = 0 AND j.due <= t ORDER BY j.due LIMIT width - busy
      ), chosen AS (SELECT id FROM (SELECT id, 0 AS k FROM late UNION ALL SELECT id, 1 FROM next) c ORDER BY k LIMIT CASE WHEN w.pool = 2 THEN width ELSE least(width - busy, room) END)
      UPDATE jobs j SET lease_until = t + lease FROM chosen c WHERE j.dep = w.dep AND j.pool = w.pool AND j.id = c.id
        RETURNING j.dep, j.pool, j.id, t;
      GET DIAGNOSTICS got = ROW_COUNT;
      room := room - CASE WHEN w.pool = 2 THEN least(got, 1) ELSE got END;
    END IF;
    SELECT min(j.lease_until) INTO soon FROM jobs j WHERE j.dep = w.dep AND j.pool = w.pool AND j.lease_until > 0;
    -- While all places are taken, only an end of one of them matters, and that is a commit.
    IF busy + got < width THEN
      soon := least(soon, (SELECT min(j.due) FROM jobs j WHERE j.dep = w.dep AND j.pool = w.pool AND j.lease_until = 0));
    END IF;
    UPDATE wakes x SET due = coalesce(soon, 9223372036854775807) WHERE x.dep = w.dep AND x.pool = w.pool;
  END LOOP;
  RETURN QUERY SELECT NULL::bigint, NULL::smallint, NULL::bytea, greatest(0, coalesce(min(x.due), 9223372036854775807) - t) FROM wakes x;
END $$;

-- Gives a job back that cannot run now, and leaves its deployment alone for `pause`.
CREATE FUNCTION park_job(d bigint, p smallint, i bytea, pause bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE wakes SET due = clock_ns() + pause WHERE dep = d AND pool = p;
  UPDATE jobs SET lease_until = 0 WHERE dep = d AND pool = p AND id = i;
END $$;

CREATE TABLE bundles (
  dep  bigint NOT NULL,
  hash bytea  NOT NULL,
  part integer NOT NULL,
  pack bytea  NOT NULL,
  PRIMARY KEY (dep, hash, part)
);

-- File contents when no S3-compatible store is configured, in 1 MiB parts.
CREATE TABLE blobs (
  dep  bigint  NOT NULL,
  key  text    NOT NULL,
  part integer NOT NULL,
  data bytea   NOT NULL,
  PRIMARY KEY (dep, key, part)
);

-- Contents that perhaps no document owns, and when (in milliseconds) to look. A content gets its row
-- before its first byte is written, and again when a version of a document that owned it is deleted.
-- Whoever looks deletes the row if some version of a document has the content, or else the content too.
CREATE TABLE loose_files (
  dep   bigint NOT NULL,
  key   text   NOT NULL,
  until bigint NOT NULL,
  PRIMARY KEY (dep, key)
);
CREATE INDEX loose_files_due ON loose_files (until);
-- A document that owns a content says so in its first field.
CREATE INDEX docs_files ON docs (dep, substring(body from 11 for 32)) WHERE body LIKE '{"$file":"%';

-- When some node must look at an import or export (in milliseconds). What there is to do is in its document.
CREATE TABLE file_jobs (
  dep   bigint NOT NULL,
  id    text   NOT NULL,
  due   bigint NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  PRIMARY KEY (dep, id)
);
CREATE INDEX file_jobs_due ON file_jobs (due);

-- What functions did and said, for the logs, the dashboard and log streams. Nodes write it many runs at a
-- time, some moments late, and all of it may be lost in a crash. `seq` is a time in microseconds of this
-- server's clock and the reader's cursor.
CREATE UNLOGGED TABLE fnlogs (
  dep   bigint  NOT NULL,
  seq   bigint  NOT NULL,
  -- 0 is something an action said, 1 the end of a run. -1 is of interest to log streams only, and is not
  -- kept if there are none.
  kind  smallint NOT NULL,
  -- The request of a client that this is the answer to.
  root  text    NOT NULL,
  -- A JSON object without its last brace, a JSON array of its lines, and what only log streams send.
  head  text    NOT NULL,
  lines text    NOT NULL,
  more  text    NOT NULL,
  PRIMARY KEY (dep, seq)
);

-- The last row of each deployment. Whoever adds rows locks it first, so rows appear in the order of `seq`
-- and a reader never misses one.
CREATE UNLOGGED TABLE log_heads (
  dep  bigint PRIMARY KEY,
  last bigint NOT NULL,
  -- About how much there is.
  rows bigint NOT NULL,
  size bigint NOT NULL
);
CREATE INDEX log_heads_old ON log_heads (last);

-- The last failures of each deployment, one for each stack.
CREATE UNLOGGED TABLE fnerrors (
  dep  bigint NOT NULL,
  key  text   NOT NULL,
  seq  bigint NOT NULL,
  head text   NOT NULL,
  PRIMARY KEY (dep, key)
);

-- Nodes forbid hash joins (see `PLANS` in src/store/db.blood), but here every row would be compared with every
-- deployment without them.
CREATE FUNCTION put_logs(d bigint[], k smallint[], r text[], h text[], l text[], m text[]) RETURNS void LANGUAGE plpgsql SET enable_hashjoin = on SET enable_nestloop = off AS $$
DECLARE
  g record;
  cut bigint;
  t bigint := clock_ns() / 1000;
BEGIN
  -- One statement for all deployments: however many there are, the arrays are read once.
  FOR g IN
    WITH x AS MATERIALIZED (SELECT * FROM unnest(d, k, r, h, l, m) WITH ORDINALITY AS x(dep, kind, root, head, lines, more, o)),
    n AS MATERIALIZED (SELECT x.dep, count(*) AS n, sum(octet_length(x.head) + octet_length(x.lines) + 200) AS size FROM x GROUP BY 1),
    p AS (INSERT INTO log_heads AS p SELECT n.dep, t + n.n, n.n, n.size FROM n ORDER BY 1
      ON CONFLICT (dep) DO UPDATE SET last = greatest(p.last, t) + excluded.rows, rows = p.rows + excluded.rows, size = p.size + excluded.size
      RETURNING p.dep, p.last, p.rows, p.size),
    put AS (INSERT INTO fnlogs SELECT x.dep, p.last - n.n + row_number() OVER (PARTITION BY x.dep ORDER BY x.o), x.kind, x.root, x.head, x.lines, x.more FROM x JOIN n ON n.dep = x.dep JOIN p ON p.dep = x.dep WHERE x.kind >= 0 OR EXISTS (SELECT 1 FROM sinks s WHERE s.dep = x.dep))
    SELECT p.dep, p.rows AS have, p.size AS much FROM p WHERE p.rows > 3000 OR p.size > 64000000 ORDER BY 1
  LOOP
    cut := NULL;
    SELECT w.seq INTO cut FROM (SELECT f.seq, row_number() OVER (ORDER BY f.seq DESC) AS n, sum(octet_length(f.head) + octet_length(f.lines) + 200) OVER (ORDER BY f.seq DESC) AS s FROM fnlogs f WHERE f.dep = g.dep) w WHERE w.n > 1500 OR w.s > 32000000 ORDER BY w.seq DESC LIMIT 1;
    -- A log stream that is behind gets some time to catch up.
    cut := least(cut, (SELECT CASE WHEN g.have > 12000 OR g.much > 128000000 THEN NULL ELSE min(s.seq) END FROM sinks s WHERE s.dep = g.dep AND s.seq > 0));
    DELETE FROM fnlogs f WHERE f.dep = g.dep AND f.seq <= cut;
    UPDATE log_heads p SET (rows, size) = (SELECT count(*), coalesce(sum(octet_length(f.head) + octet_length(f.lines) + 200), 0) FROM fnlogs f WHERE f.dep = g.dep) WHERE p.dep = g.dep;
  END LOOP;
END $$;

-- What the metrics are made of, by minute. A node writes its own rows and no others.
CREATE UNLOGGED TABLE stats (
  dep    bigint NOT NULL,
  what   text   NOT NULL,
  name   text   NOT NULL,
  minute bigint NOT NULL,
  node   text   NOT NULL,
  n      bigint NOT NULL,
  more   text   NOT NULL,
  PRIMARY KEY (dep, what, name, minute, node)
);
CREATE INDEX stats_old ON stats (minute);

-- Log streams, one row for each that has something to do: which node sends, until when, and when it is due
-- again, all in nanoseconds of this server's clock. While a node has a row, `due` is the end of its lease,
-- unless somebody has announced a change since.
CREATE TABLE sinks (
  dep         bigint NOT NULL,
  id          text   NOT NULL,
  due         bigint NOT NULL,
  lease_until bigint NOT NULL DEFAULT 0,
  holder      text   NOT NULL DEFAULT '',
  -- How far everything was sent: the row of `fnlogs`, how many events of the next one, and the entry of the
  -- audit log. A `seq` of 0 means that the stream has not begun.
  seq         bigint NOT NULL DEFAULT 0,
  skip        bigint NOT NULL DEFAULT 0,
  audit_ts    bigint NOT NULL DEFAULT 0,
  audit_key   bytea  NOT NULL DEFAULT '',
  -- Failures in a row, and when it was first asked whether the service listens.
  tries       bigint NOT NULL DEFAULT 0,
  began       bigint NOT NULL DEFAULT 0,
  -- Bytes sent since the state of the deployment was told last, when that was, and what it was.
  egress      bigint NOT NULL DEFAULT 0,
  told_at     bigint NOT NULL DEFAULT 0,
  told        text   NOT NULL DEFAULT '',
  PRIMARY KEY (dep, id)
);
CREATE INDEX sinks_due ON sinks (due);

-- What deployments have used, by day (since 1970, UTC). All nodes add to the same row.
CREATE TABLE usage (
  dep         bigint NOT NULL,
  day         bigint NOT NULL,
  calls       bigint NOT NULL,
  io          bigint NOT NULL,
  egress      bigint NOT NULL,
  function_ms bigint NOT NULL,
  action_ms   bigint NOT NULL,
  node_ms     bigint NOT NULL,
  cpu_ms      bigint NOT NULL,
  PRIMARY KEY (dep, day)
) WITH (fillfactor = 50);
CREATE INDEX usage_old ON usage (day);

-- Deployments with usage limits, and when each is compared with them again. `told` is what the audit log
-- knows already: by the ID of a limit, since when it counts and how high it was.
CREATE TABLE limited (
  dep  bigint PRIMARY KEY,
  due  bigint NOT NULL,
  told text   NOT NULL DEFAULT '{}'
);
CREATE INDEX limited_due ON limited (due);
--@ 2 the control plane: people, teams, projects and keys (src/control)
-- Times are milliseconds since 1970. Tables with a column `dep` are emptied when that deployment is deleted.
CREATE TABLE members (
  id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text   NOT NULL UNIQUE,
  name  text   NOT NULL DEFAULT '',
  made  bigint NOT NULL,
  -- a hash, or NULL for who has not chosen one (src/control/login.blood)
  password text
);
-- Command lines that wait for somebody to let them in. `member` is who has answered.
CREATE TABLE logins (
  device  bytea   PRIMARY KEY,
  code    text    NOT NULL UNIQUE,
  member  bigint,
  denied  boolean NOT NULL DEFAULT false,
  expires bigint  NOT NULL
);
-- Attempts to sign in with an address, whether somebody has it or not.
CREATE TABLE login_tries (
  email text   PRIMARY KEY,
  n     int    NOT NULL,
  until bigint NOT NULL
);
CREATE TABLE teams (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name    text   NOT NULL,
  slug    text   NOT NULL UNIQUE,
  creator bigint,
  made    bigint NOT NULL
);
CREATE TABLE team_members (
  team   bigint NOT NULL,
  member bigint NOT NULL,
  -- admin or developer
  role   text   NOT NULL,
  PRIMARY KEY (team, member)
);
CREATE INDEX team_members_of ON team_members (member, team);
-- Who was asked into a team and has not come yet. The link that they get has a token, of which this is a hash.
CREATE TABLE invites (
  team    bigint NOT NULL,
  email   text   NOT NULL,
  role    text   NOT NULL,
  hash    bytea  NOT NULL UNIQUE,
  made    bigint NOT NULL,
  expires bigint NOT NULL,
  PRIMARY KEY (team, email)
);
CREATE TABLE projects (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team    bigint NOT NULL,
  name    text   NOT NULL,
  slug    text   NOT NULL,
  creator bigint,
  made    bigint NOT NULL,
  UNIQUE (team, slug)
);
-- Which project a deployment belongs to, and as what. Deployments made with `opencvx deployment create` have no row.
CREATE TABLE placed (
  dep        bigint PRIMARY KEY,
  project    bigint  NOT NULL,
  -- prod, dev, preview or custom
  kind       text    NOT NULL,
  ref        text    NOT NULL,
  is_default boolean NOT NULL,
  -- 0 if no member made it but a key
  creator    bigint  NOT NULL,
  made       bigint  NOT NULL,
  expires    bigint,
  UNIQUE (project, ref)
);
CREATE UNIQUE INDEX placed_prod ON placed (project) WHERE is_default AND kind = 'prod';
CREATE UNIQUE INDEX placed_dev ON placed (project, creator) WHERE is_default AND kind = 'dev';
CREATE INDEX placed_expires ON placed (expires) WHERE expires IS NOT NULL;
-- What lets somebody in. `kind` says for whom it speaks: a member, a whole team, a project, the previews of a
-- project, or one deployment. A `link` only lets a member choose a password. Only a hash of the token is kept. A key of a deployment has none: it is signed with the deployment's secret.
CREATE TABLE access (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind    text   NOT NULL,
  hash    bytea  UNIQUE,
  name    text   NOT NULL,
  member  bigint,
  team    bigint,
  project bigint,
  dep     bigint,
  -- the member who made it
  creator bigint,
  made    bigint NOT NULL,
  used    bigint,
  expires bigint
);
CREATE INDEX access_expires ON access (expires) WHERE expires IS NOT NULL;
CREATE INDEX access_member ON access (member, id);
CREATE INDEX access_team ON access (team, id);
CREATE INDEX access_project ON access (project, id);
CREATE INDEX access_dep ON access (dep, id);
-- The variables that new deployments of a project begin with.
CREATE TABLE project_env (
  project bigint NOT NULL,
  name    text   NOT NULL,
  kind    text   NOT NULL,
  value   text   NOT NULL,
  PRIMARY KEY (project, name, kind)
);
-- Domains that lead to a deployment besides its own name (src/control/domains.blood). Several may claim one, but only one can
-- have it: whom DNS names.
CREATE TABLE domains (
  dep      bigint  NOT NULL,
  host     text    NOT NULL,
  -- for HTTP actions, not for the API
  site     boolean NOT NULL,
  made     bigint  NOT NULL,
  verified bigint,
  PRIMARY KEY (dep, host)
);
CREATE UNIQUE INDEX domains_host ON domains (host) WHERE verified IS NOT NULL;
-- When a deployment backs itself up (src/files/backups.blood). `keep` is in seconds, `next` a time.
CREATE TABLE backup_plans (
  dep      bigint  PRIMARY KEY,
  cronspec text    NOT NULL,
  keep     bigint  NOT NULL,
  files    boolean NOT NULL,
  next     bigint  NOT NULL
);
CREATE INDEX backup_plans_next ON backup_plans (next);
-- Who did what in a team.
CREATE TABLE team_log (
  team    bigint NOT NULL,
  id      bigint GENERATED ALWAYS AS IDENTITY,
  at      bigint NOT NULL,
  member  bigint,
  access  bigint,
  action  text   NOT NULL,
  details text   NOT NULL,
  PRIMARY KEY (team, id)
);
--@ 3 longer logs, and insights
-- A deployment keeps its last 50,000 runs or 32 MB of them, whatever is less, and at most twice that for a moment.
CREATE OR REPLACE FUNCTION put_logs(d bigint[], k smallint[], r text[], h text[], l text[], m text[]) RETURNS void LANGUAGE plpgsql SET enable_hashjoin = on SET enable_nestloop = off AS $$
DECLARE
  g record;
  cut bigint;
  t bigint := clock_ns() / 1000;
BEGIN
  -- One statement for all deployments: however many there are, the arrays are read once.
  FOR g IN
    WITH x AS MATERIALIZED (SELECT * FROM unnest(d, k, r, h, l, m) WITH ORDINALITY AS x(dep, kind, root, head, lines, more, o)),
    n AS MATERIALIZED (SELECT x.dep, count(*) AS n, sum(octet_length(x.head) + octet_length(x.lines) + 200) AS size FROM x GROUP BY 1),
    p AS (INSERT INTO log_heads AS p SELECT n.dep, t + n.n, n.n, n.size FROM n ORDER BY 1
      ON CONFLICT (dep) DO UPDATE SET last = greatest(p.last, t) + excluded.rows, rows = p.rows + excluded.rows, size = p.size + excluded.size
      RETURNING p.dep, p.last, p.rows, p.size),
    put AS (INSERT INTO fnlogs SELECT x.dep, p.last - n.n + row_number() OVER (PARTITION BY x.dep ORDER BY x.o), x.kind, x.root, x.head, x.lines, x.more FROM x JOIN n ON n.dep = x.dep JOIN p ON p.dep = x.dep WHERE x.kind >= 0 OR EXISTS (SELECT 1 FROM sinks s WHERE s.dep = x.dep))
    SELECT p.dep, p.rows AS have, p.size AS much FROM p WHERE p.rows > 100000 OR p.size > 64000000 ORDER BY 1
  LOOP
    cut := NULL;
    SELECT w.seq INTO cut FROM (SELECT f.seq, row_number() OVER (ORDER BY f.seq DESC) AS n, sum(octet_length(f.head) + octet_length(f.lines) + 200) OVER (ORDER BY f.seq DESC) AS s FROM fnlogs f WHERE f.dep = g.dep) w WHERE w.n > 50000 OR w.s > 32000000 ORDER BY w.seq DESC LIMIT 1;
    -- A log stream that is behind gets some time to catch up.
    cut := least(cut, (SELECT CASE WHEN g.have > 200000 OR g.much > 128000000 THEN NULL ELSE min(s.seq) END FROM sinks s WHERE s.dep = g.dep AND s.seq > 0));
    DELETE FROM fnlogs f WHERE f.dep = g.dep AND f.seq <= cut;
    UPDATE log_heads p SET (rows, size) = (SELECT count(*), coalesce(sum(octet_length(f.head) + octet_length(f.lines) + 200), 0) FROM fnlogs f WHERE f.dep = g.dep) WHERE p.dep = g.dep;
  END LOOP;
END $$;
-- What slows functions down or will soon stop them, by hour: conflicts between writes, and reads near the limits or over them. `tab` is
-- the table of a conflict, `events` the last five as JSON.
CREATE TABLE insights (
  dep       bigint NOT NULL,
  hour      bigint NOT NULL,
  kind      text   NOT NULL,
  component text   NOT NULL,
  fn        text   NOT NULL,
  tab       text   NOT NULL,
  n         bigint NOT NULL,
  events    jsonb  NOT NULL,
  PRIMARY KEY (dep, hour, kind, component, fn, tab)
);
CREATE INDEX insights_old ON insights (hour);
--@ 4 analytics
-- Deployments whose data may be queried with SQL (src/analytics). `hidden` is a JSON list of the tables and fields that are not copied.
CREATE TABLE analytics (
  dep    bigint PRIMARY KEY,
  hidden text   NOT NULL
);
-- Keys that open nothing but that. `hash` is of the secret in the key, the times are in milliseconds.
CREATE TABLE analytics_keys (
  dep  bigint NOT NULL,
  id   bigint GENERATED ALWAYS AS IDENTITY,
  hash bytea  NOT NULL,
  name text   NOT NULL,
  made bigint NOT NULL,
  used bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (dep, id)
);
CREATE UNIQUE INDEX analytics_keys_hash ON analytics_keys (dep, hash);
