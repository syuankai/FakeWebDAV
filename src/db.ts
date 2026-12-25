import { createHash } from "node:crypto";
import { createConnection, type Connection } from "mysql2/promise";
import type { Env, NodeRow } from "./types";

/**
 * Thin wrapper so the rest of the code can use one query shape.
 * Note: mysql2 `query()` interpolates parameters client-side, so a
 * 4 MiB chunk travels as ~8 MiB of hex. The server's max_allowed_packet
 * must comfortably exceed that (see README).
 */
export class DbClient {
  constructor(private conn: Connection) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[]; rowCount: number }> {
    const [result] = await this.conn.query(sql, params as never[]);
    if (Array.isArray(result)) {
      return { rows: result as T[], rowCount: result.length };
    }
    return { rows: [], rowCount: result.affectedRows };
  }

  async end(): Promise<void> {
    await this.conn.end();
  }
}

/**
 * Open one MySQL connection through Hyperdrive for this request.
 * Workers cannot reuse a connection across requests, and Hyperdrive
 * pools on its side, so one short-lived connection per request is right.
 */
export async function connect(env: Env): Promise<DbClient> {
  const conn = await createConnection({
    host: env.db.host,
    user: env.db.user,
    password: env.db.password,
    database: env.db.database,
    port: env.db.port,
    // Required for mysql2 on Workers: static result parsing, no eval().
    disableEval: true,
    charset: "utf8mb4",
    timezone: "Z",
    connectTimeout: 10_000,
  });
  const client = new DbClient(conn);
  // Keep NOW(3) in UTC so it agrees with JS Dates, and fail lock waits
  // instead of pinning the request forever.
  await client.query("SET SESSION time_zone = '+00:00'");
  await client.query("SET SESSION innodb_lock_wait_timeout = 30");
  return client;
}

export async function withClient<T>(
  env: Env,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await connect(env);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Run fn inside a single transaction on this connection. */
export async function tx<T>(
  client: DbClient,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("START TRANSACTION");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export function pathHash(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

/** Escape a literal string for use inside a LIKE pattern. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/** LIKE pattern matching everything strictly under `path`. */
export function descendantLike(path: string): string {
  return likeEscape(path === "/" ? "" : path) + "/%";
}

/**
 * Serialize writers touching the same path (PUT swap, DELETE, MOVE...)
 * for the duration of the transaction, via a row lock on dav_mutex.
 * This is the MySQL stand-in for PostgreSQL advisory locks; GET_LOCK is
 * deliberately not used because it is session-scoped and would leak
 * into Hyperdrive's connection pool if a release were ever missed.
 * Call inside tx(), with paths sorted when locking more than one.
 */
export async function advisoryLockPath(
  client: DbClient,
  path: string,
): Promise<void> {
  const hash = pathHash(path);
  await client.query(
    "INSERT IGNORE INTO dav_mutex (path_hash, path) VALUES (?, ?)",
    [hash, path],
  );
  await client.query(
    "SELECT path_hash FROM dav_mutex WHERE path_hash = ? FOR UPDATE",
    [hash],
  );
}

// Metadata columns only: never drag inline_data into listings.
export const NODE_COLS =
  "id, parent_id, name, path, kind, size, content_type, etag, chunk_size, version, created_at, updated_at, expires_at";

export async function getNode(
  client: DbClient,
  path: string,
): Promise<NodeRow | null> {
  // path_hash carries the unique index (a full TEXT path cannot);
  // the exact path comparison guards against hash collisions.
  const { rows } = await client.query<NodeRow>(
    `SELECT ${NODE_COLS} FROM dav_nodes
      WHERE path_hash = ? AND path = ? AND deleted_at IS NULL
        AND kind <> 'staging'`,
    [pathHash(path), path],
  );
  return rows[0] ?? null;
}

export async function getNodeForUpdate(
  client: DbClient,
  path: string,
): Promise<NodeRow | null> {
  const { rows } = await client.query<NodeRow>(
    `SELECT ${NODE_COLS} FROM dav_nodes
      WHERE path_hash = ? AND path = ? AND deleted_at IS NULL
        AND kind <> 'staging'
      FOR UPDATE`,
    [pathHash(path), path],
  );
  return rows[0] ?? null;
}

export async function listChildren(
  client: DbClient,
  parentId: string,
  limit: number,
): Promise<NodeRow[]> {
  const { rows } = await client.query<NodeRow>(
    `SELECT ${NODE_COLS} FROM dav_nodes
      WHERE parent_id = ? AND deleted_at IS NULL AND kind <> 'staging'
      ORDER BY kind DESC, name ASC
      LIMIT ?`,
    [parentId, limit],
  );
  return rows;
}

/** Node plus its whole subtree (metadata only), shallowest first. */
export async function listSubtree(
  client: DbClient,
  path: string,
  limit: number,
): Promise<NodeRow[]> {
  const { rows } = await client.query<NodeRow>(
    `SELECT ${NODE_COLS} FROM dav_nodes
      WHERE deleted_at IS NULL AND kind <> 'staging'
        AND (path = ? OR path LIKE ? ESCAPE '\\\\')
      ORDER BY CHAR_LENGTH(path) ASC, path ASC
      LIMIT ?`,
    [path, descendantLike(path), limit],
  );
  return rows;
}
