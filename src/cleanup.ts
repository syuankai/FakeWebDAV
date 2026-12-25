import { getConfig } from "./config";
import { withClient, type DbClient } from "./db";
import type { Env } from "./types";

export interface CleanupReport {
  expiredLocks: number;
  staleStaging: number;
  trashPurged: number;
  expiredFiles: number;
  orphanChunks: number;
}

const BATCH = 200;
const MAX_BATCHES = 50; // bound one run; the next hour continues

async function deleteBatched(
  client: DbClient,
  sql: string,
  params: unknown[],
): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { rowCount } = await client.query(sql, params);
    total += rowCount ?? 0;
    if (!rowCount || rowCount < BATCH) break;
  }
  return total;
}

/**
 * Sweep everything that is no longer useful. Runs hourly from the cron
 * trigger, and on demand via POST /.well-known/webdav-cleanup.
 * Each statement is its own small transaction, so cleanup never holds a
 * long lock against live WebDAV traffic.
 */
export async function runCleanup(env: Env): Promise<CleanupReport> {
  const config = getConfig(env);
  return withClient(env, async (client) => {
    const report: CleanupReport = {
      expiredLocks: 0,
      staleStaging: 0,
      trashPurged: 0,
      expiredFiles: 0,
      orphanChunks: 0,
    };

    report.expiredLocks = await deleteBatched(
      client,
      `DELETE FROM dav_locks WHERE expires_at <= NOW(3) LIMIT ${BATCH}`,
      [],
    );

    // Uploads that died mid-stream (Worker evicted, client vanished).
    report.staleStaging = await deleteBatched(
      client,
      `DELETE FROM dav_nodes
        WHERE kind = 'staging'
          AND created_at < DATE_SUB(NOW(3), INTERVAL ? HOUR)
        LIMIT ${BATCH}`,
      [config.stagingTtlHours],
    );

    // Files whose X-Expires-At / X-Expire-After-Seconds has passed.
    // Deleting a directory cascades to its children and all chunks.
    report.expiredFiles = await deleteBatched(
      client,
      `DELETE FROM dav_nodes
        WHERE deleted_at IS NULL AND kind <> 'staging'
          AND path IS NOT NULL AND path <> '/'
          AND expires_at IS NOT NULL AND expires_at <= NOW(3)
        LIMIT ${BATCH}`,
      [],
    );

    // Trash past its retention window. Children cascade from parents,
    // so row counts here are approximate.
    report.trashPurged = await deleteBatched(
      client,
      `DELETE FROM dav_nodes
        WHERE deleted_at IS NOT NULL
          AND deleted_at < DATE_SUB(NOW(3), INTERVAL ? DAY)
        LIMIT ${BATCH}`,
      [config.trashRetentionDays],
    );

    // Should be impossible with FK cascades; kept as a safety net.
    // (Single-table DELETE: MySQL multi-table DELETE has no LIMIT.)
    report.orphanChunks = await deleteBatched(
      client,
      `DELETE FROM dav_chunks
        WHERE NOT EXISTS (
          SELECT 1 FROM dav_nodes WHERE dav_nodes.id = dav_chunks.node_id
        )
        LIMIT ${BATCH}`,
      [],
    );

    return report;
  });
}
