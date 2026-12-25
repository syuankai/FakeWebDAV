-- webdav-hyperdrive schema (MySQL 8.0+)
-- Run once against the database behind your Hyperdrive config:
--   mysql -h HOST -u USER -p DBNAME < migrations/0001_init.sql
--
-- utf8mb4_bin everywhere: the default collation is case-insensitive,
-- which would make 'A.txt' and 'a.txt' the same file. They are not.

-- One row per file / directory / in-flight upload ("staging").
--   kind = 'dir'     -> collection
--   kind = 'file'    -> inline_data set (small) OR rows in dav_chunks (large)
--   kind = 'staging' -> upload in progress; path IS NULL, invisible to WebDAV.
--                       Flipped to 'file' in one transaction when complete,
--                       so readers never see a half-written file.
-- Soft-deleted rows have deleted_at set and path/path_hash NULL; the
-- hourly cleanup hard-deletes them after TRASH_RETENTION_DAYS.
-- MySQL has no partial indexes, so uniqueness of live paths is enforced
-- by a UNIQUE index on path_hash: NULLs never conflict, so staging and
-- trashed rows (path_hash NULL) are exempt automatically.
CREATE TABLE IF NOT EXISTS dav_nodes (
  id           CHAR(36) NOT NULL,
  parent_id    CHAR(36) NULL,
  name         VARCHAR(255) NOT NULL,
  path         TEXT NULL,
  path_hash    CHAR(64) NULL,      -- SHA-256 hex of path, live rows only
  kind         VARCHAR(16) NOT NULL,
  size         BIGINT NOT NULL DEFAULT 0,
  content_type VARCHAR(255) NULL,
  etag         CHAR(64) NULL,      -- SHA-256 hex of the file content
  inline_data  LONGBLOB NULL,      -- small files only (<= INLINE_MAX_BYTES)
  chunk_size   INT NULL,           -- chunk size used, for chunked files
  version      BIGINT NOT NULL DEFAULT 1,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at   DATETIME(3) NULL,   -- optional; cleanup deletes after this
  deleted_at   DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_dav_nodes_path_hash (path_hash),
  KEY idx_dav_nodes_parent (parent_id),
  KEY idx_dav_nodes_path_prefix (path(191)),
  KEY idx_dav_nodes_cleanup (kind, created_at),
  KEY idx_dav_nodes_deleted (deleted_at),
  KEY idx_dav_nodes_expires (expires_at),
  CONSTRAINT fk_dav_nodes_parent
    FOREIGN KEY (parent_id) REFERENCES dav_nodes (id) ON DELETE CASCADE,
  CONSTRAINT chk_dav_nodes_kind CHECK (kind IN ('file', 'dir', 'staging'))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_bin;

-- File content for anything bigger than INLINE_MAX_BYTES, one row per chunk.
-- Reads and writes touch one chunk at a time, so Worker memory stays bounded
-- no matter how large the file is.
CREATE TABLE IF NOT EXISTS dav_chunks (
  node_id CHAR(36) NOT NULL,
  idx     INT NOT NULL,
  data    LONGBLOB NOT NULL,
  size    INT NOT NULL,
  sha256  CHAR(64) NOT NULL,
  PRIMARY KEY (node_id, idx),
  CONSTRAINT fk_dav_chunks_node
    FOREIGN KEY (node_id) REFERENCES dav_nodes (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_bin;

-- Virtual WebDAV locks, keyed by path (the target need not exist yet,
-- which is how lock-null resources work). Expired rows are ignored and
-- swept by the cleanup job.
CREATE TABLE IF NOT EXISTS dav_locks (
  token      CHAR(36) NOT NULL,
  path       TEXT NOT NULL,
  path_hash  CHAR(64) NOT NULL,
  owner      VARCHAR(256) NOT NULL,
  depth      VARCHAR(16) NOT NULL DEFAULT 'infinity',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (token),
  KEY idx_dav_locks_path_hash (path_hash),
  KEY idx_dav_locks_path_prefix (path(191)),
  KEY idx_dav_locks_expires (expires_at),
  CONSTRAINT chk_dav_locks_depth CHECK (depth IN ('0', 'infinity'))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_bin;

-- Per-path mutex rows: writers SELECT ... FOR UPDATE the row for their
-- path inside their transaction, serializing same-path writes. This is
-- transaction-scoped (unlike GET_LOCK, which is session-scoped and
-- would leak into Hyperdrive's connection pool). Rows are tiny and
-- kept forever, one per path ever written.
CREATE TABLE IF NOT EXISTS dav_mutex (
  path_hash  CHAR(64) NOT NULL,
  path       TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (path_hash)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_bin;

-- Root collection, fixed id so this migration is idempotent.
INSERT IGNORE INTO dav_nodes (id, parent_id, name, path, path_hash, kind)
VALUES (
  '00000000-0000-0000-0000-000000000001', NULL, '', '/',
  SHA2('/', 256), 'dir'
);
