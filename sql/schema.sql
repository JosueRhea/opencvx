-- One Postgres database ("shard") holds many deployments. Every row starts with its deployment,
-- and every statement filters on it. Owned by the lead (AGENTS.md, "Contracts").
CREATE TABLE deployments (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name     text   NOT NULL UNIQUE,
  secret   bytea  NOT NULL,
  -- Commit clock. Locked FOR UPDATE by whichever node is committing.
  last_ts  bigint NOT NULL DEFAULT 0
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
  pack bytea  NOT NULL,
  PRIMARY KEY (dep, hash)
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

-- Function executions for `convex logs` and the dashboard. Safe to lose in a crash.
CREATE UNLOGGED TABLE fnlogs (
  dep  bigint NOT NULL,
  seq  bigint GENERATED ALWAYS AS IDENTITY,
  at   timestamptz NOT NULL DEFAULT now(),
  body text   NOT NULL,
  PRIMARY KEY (dep, seq)
);
