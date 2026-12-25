import {
  advisoryLockPath,
  descendantLike,
  pathHash,
  tx,
  type DbClient,
} from "./db";
import { badRequest, conflict, locked } from "./errors";
import { isDescendant } from "./path";
import type { LockRow } from "./types";

/** Extract opaquelocktoken UUIDs from an If / Lock-Token header. */
export function parseLockTokens(header: string | null): string[] {
  if (!header) return [];
  const tokens: string[] = [];
  const re = /opaquelocktoken:([0-9a-fA-F-]{36})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) !== null) tokens.push(m[1].toLowerCase());
  return tokens;
}

/** "/a/b/c" -> ["/", "/a", "/a/b", "/a/b/c"] */
function selfAndAncestors(path: string): string[] {
  if (path === "/") return ["/"];
  const parts = path.slice(1).split("/");
  const out = ["/"];
  for (let i = 1; i <= parts.length; i++) {
    out.push("/" + parts.slice(0, i).join("/"));
  }
  return out;
}

/** Locks that could possibly affect `path`: itself, ancestors, descendants. */
async function candidateLocks(
  client: DbClient,
  path: string,
): Promise<LockRow[]> {
  const ancestors = selfAndAncestors(path);
  const placeholders = ancestors.map(() => "?").join(", ");
  const { rows } = await client.query<LockRow>(
    `SELECT token, path, owner, depth, created_at, expires_at
       FROM dav_locks
      WHERE expires_at > NOW(3)
        AND (path_hash IN (${placeholders})
             OR path LIKE ? ESCAPE '\\\\')`,
    [...ancestors.map(pathHash), descendantLike(path)],
  );
  return rows;
}

function lockAppliesTo(
  lock: LockRow,
  path: string,
  includeDescendants: boolean,
): boolean {
  if (lock.path === path) return true;
  // Ancestor lock covers children only at depth infinity.
  if (isDescendant(path, lock.path)) return lock.depth === "infinity";
  // A lock inside a directory blocks deleting/moving the directory.
  if (includeDescendants && isDescendant(lock.path, path)) return true;
  return false;
}

/**
 * Throw 423 if `path` is locked by someone whose token the request
 * does not present in its If header.
 */
export async function assertNotLocked(
  client: DbClient,
  path: string,
  request: Request,
  includeDescendants = false,
): Promise<void> {
  const locks = await candidateLocks(client, path);
  if (locks.length === 0) return;
  const presented = new Set(parseLockTokens(request.headers.get("If")));
  for (const lock of locks) {
    if (
      lockAppliesTo(lock, path, includeDescendants) &&
      !presented.has(lock.token.toLowerCase())
    ) {
      throw locked(`Locked by ${lock.owner} until ${new Date(lock.expires_at).toISOString()}`);
    }
  }
}

export async function getLockForPath(
  client: DbClient,
  path: string,
): Promise<LockRow | null> {
  const locks = await candidateLocks(client, path);
  return locks.find((l) => lockAppliesTo(l, path, false)) ?? null;
}

function parseTimeout(header: string | null, fallback: number): number {
  if (!header) return fallback;
  const m = /Second-(\d+)/i.exec(header);
  if (!m) return fallback;
  return Math.min(3600, Math.max(30, Number(m[1])));
}

const LOCK_COLS = "token, path, owner, depth, created_at, expires_at";

export async function acquireLock(
  client: DbClient,
  path: string,
  request: Request,
  owner: string,
  defaultSeconds: number,
): Promise<LockRow> {
  const depthHeader = (request.headers.get("Depth") ?? "infinity").toLowerCase();
  const depth = depthHeader === "0" ? "0" : "infinity";
  const seconds = parseTimeout(request.headers.get("Timeout"), defaultSeconds);

  const body = await request.text().catch(() => "");
  if (body.length > 64 * 1024) throw badRequest("LOCK body too large");

  // Refresh: empty body + If header carrying our token.
  const presented = parseLockTokens(request.headers.get("If"));
  if (body.trim() === "" && presented.length > 0) {
    const { rows: found } = await client.query<LockRow>(
      `SELECT ${LOCK_COLS} FROM dav_locks
        WHERE token = ? AND path = ? AND expires_at > NOW(3)`,
      [presented[0], path],
    );
    if (!found[0]) throw conflict("Lock token not found or expired");
    await client.query(
      `UPDATE dav_locks
          SET expires_at = DATE_ADD(NOW(3), INTERVAL ? SECOND)
        WHERE token = ?`,
      [seconds, presented[0]],
    );
    const { rows } = await client.query<LockRow>(
      `SELECT ${LOCK_COLS} FROM dav_locks WHERE token = ?`,
      [presented[0]],
    );
    return rows[0];
  }

  // Owner href from the XML body, if the client sent one.
  const ownerMatch = /<[^>]*owner[^>]*>[\s\S]*?<[^>]*href[^>]*>([^<]+)</i.exec(body);
  const lockOwner = ownerMatch ? ownerMatch[1].trim().slice(0, 256) : owner;

  // Conflict check + insert must be atomic against other LOCKs on
  // overlapping paths, so take the path mutex first.
  return tx(client, async () => {
    await advisoryLockPath(client, path);
    const existing = await candidateLocks(client, path);
    for (const lock of existing) {
      const conflicts =
        lockAppliesTo(lock, path, depth === "infinity") ||
        (depth === "infinity" && isDescendant(lock.path, path));
      if (conflicts) {
        throw locked(`Already locked by ${lock.owner}`);
      }
    }
    const token = crypto.randomUUID();
    await client.query(
      `INSERT INTO dav_locks (token, path, path_hash, owner, depth, expires_at)
       VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(3), INTERVAL ? SECOND))`,
      [token, path, pathHash(path), lockOwner, depth, seconds],
    );
    const { rows } = await client.query<LockRow>(
      `SELECT ${LOCK_COLS} FROM dav_locks WHERE token = ?`,
      [token],
    );
    return rows[0];
  });
}

export async function releaseLock(
  client: DbClient,
  path: string,
  request: Request,
): Promise<void> {
  const tokens = parseLockTokens(request.headers.get("Lock-Token"));
  if (tokens.length === 0) throw badRequest("Missing Lock-Token header");
  const { rowCount } = await client.query(
    "DELETE FROM dav_locks WHERE token = ? AND path = ?",
    [tokens[0], path],
  );
  if (!rowCount) throw conflict("Lock token does not match this resource");
}
