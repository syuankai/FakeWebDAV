export interface Env {
  /** Hyperdrive binding. Must be named `db` in wrangler.toml. */
  db: Hyperdrive;
  WEBDAV_USERNAME?: string;
  WEBDAV_PASSWORD?: string;
  /** Alternative to WEBDAV_PASSWORD: hex SHA-256 of the password. */
  WEBDAV_PASSWORD_SHA256?: string;
  WEBDAV_READONLY_USERNAME?: string;
  WEBDAV_READONLY_PASSWORD?: string;
  WEBDAV_BEARER_TOKEN?: string;
  CHUNK_SIZE_BYTES?: string;
  INLINE_MAX_BYTES?: string;
  MAX_FILE_SIZE_BYTES?: string;
  STAGING_TTL_HOURS?: string;
  TRASH_RETENTION_DAYS?: string;
  LOCK_DEFAULT_SECONDS?: string;
  VERIFY_CHUNKS_ON_READ?: string;
  ALLOW_INSECURE_HTTP?: string;
}

export interface NodeRow {
  id: string;
  parent_id: string | null;
  name: string;
  path: string | null;
  kind: "file" | "dir" | "staging";
  size: number; // BIGINT; exact up to 2^53, far beyond any real file
  content_type: string | null;
  etag: string | null;
  chunk_size: number | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
}

export interface LockRow {
  token: string;
  path: string;
  owner: string;
  depth: "0" | "infinity";
  created_at: Date;
  expires_at: Date;
}

export interface AuthUser {
  name: string;
  role: "write" | "read";
}

export function nodeSize(node: NodeRow): number {
  return Number(node.size);
}

/** Strong ETag: quoted SHA-256 of the content. */
export function etagHeader(node: NodeRow): string | null {
  return node.etag ? `"${node.etag}"` : null;
}
