-- One Postgres database ("shard") holds many deployments. Every row starts with its deployment,
-- and every statement filters on it. Owned by the lead (AGENTS.md, "Contracts").
CREATE TABLE deployments (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name     text   NOT NULL UNIQUE,
  secret   bytea  NOT NULL,
  -- Commit clock. Locked FOR UPDATE by whichever node is committing.
  last_ts  bigint NOT NULL DEFAULT 0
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

-- Wake-ups for scheduled functions. The job itself is a document, so running it exactly once
-- is decided by the transaction, not by the lease.
CREATE TABLE jobs (
  dep         bigint NOT NULL,
  id          bytea  NOT NULL,
  due         bigint NOT NULL,
  lease_until bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (dep, id)
);
CREATE INDEX jobs_due ON jobs (greatest(due, lease_until));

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

-- Function executions for `convex logs` and the dashboard. Safe to lose in a crash.
CREATE UNLOGGED TABLE fnlogs (
  dep  bigint NOT NULL,
  seq  bigint GENERATED ALWAYS AS IDENTITY,
  at   timestamptz NOT NULL DEFAULT now(),
  body text   NOT NULL,
  PRIMARY KEY (dep, seq)
);
