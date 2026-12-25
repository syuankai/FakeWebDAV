import type { Env } from "./types";

export interface Config {
  chunkSize: number;
  inlineMax: number;
  maxFileSize: number; // 0 = unlimited
  stagingTtlHours: number;
  trashRetentionDays: number;
  lockDefaultSeconds: number;
  verifyChunksOnRead: boolean;
  propfindMaxNodes: number;
  copyMaxNodes: number;
}

function intVar(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getConfig(env: Env): Config {
  // One chunk lives in memory at a time (plus mysql2's hex encoding of
  // it, ~2x on the wire), so cap the chunk size well below both the
  // Workers memory limit and MySQL's max_allowed_packet.
  const chunkSize = intVar(env.CHUNK_SIZE_BYTES, 4 * 1024 * 1024, 64 * 1024, 8 * 1024 * 1024);
  const inlineMax = Math.min(
    chunkSize,
    intVar(env.INLINE_MAX_BYTES, 256 * 1024, 0, 8 * 1024 * 1024),
  );
  return {
    chunkSize,
    inlineMax,
    maxFileSize: intVar(env.MAX_FILE_SIZE_BYTES, 0, 0, Number.MAX_SAFE_INTEGER),
    stagingTtlHours: intVar(env.STAGING_TTL_HOURS, 6, 1, 24 * 30),
    trashRetentionDays: intVar(env.TRASH_RETENTION_DAYS, 7, 0, 3650),
    lockDefaultSeconds: intVar(env.LOCK_DEFAULT_SECONDS, 600, 30, 3600),
    verifyChunksOnRead: env.VERIFY_CHUNKS_ON_READ === "1",
    propfindMaxNodes: 5000,
    copyMaxNodes: 10000,
  };
}
