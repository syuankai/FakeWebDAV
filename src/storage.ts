import { createHash } from "node:crypto";
import type { Config } from "./config";
import {
  advisoryLockPath,
  descendantLike,
  getNode,
  getNodeForUpdate,
  listSubtree,
  pathHash,
  tx,
  type DbClient,
} from "./db";
import {
  badRequest,
  conflict,
  forbidden,
  HttpError,
  notFound,
  preconditionFailed,
} from "./errors";
import { assertNotLocked } from "./locks";
import { isSelfOrDescendant, type ParsedPath } from "./path";
import { parseRange } from "./range";
import { etagHeader, nodeSize, type NodeRow } from "./types";

// ---------------------------------------------------------------------------
// Conditional requests / change detection
// ---------------------------------------------------------------------------

function etagMatches(headerValue: string, etag: string | null): boolean {
  const values = headerValue.split(",").map((v) => v.trim().replace(/^W\//, ""));
  if (values.includes("*")) return etag !== null;
  return etag !== null && values.includes(`"${etag}"`);
}

/** Enforce If-Match / If-None-Match against the current node (or absence). */
export function checkPreconditions(
  request: Request,
  existing: NodeRow | null,
): void {
  const ifMatch = request.headers.get("If-Match");
  if (ifMatch && !etagMatches(ifMatch, existing?.etag ?? null)) {
    throw preconditionFailed("If-Match failed");
  }
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (
    ifNoneMatch &&
    existing &&
    etagMatches(ifNoneMatch, existing.etag)
  ) {
    throw preconditionFailed("If-None-Match failed");
  }
}

function parseExpiry(request: Request): Date | null {
  const at = request.headers.get("X-Expires-At");
  if (at) {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) throw badRequest("Invalid X-Expires-At");
    return d;
  }
  const after = request.headers.get("X-Expire-After-Seconds");
  if (after) {
    const secs = Number(after);
    if (!Number.isFinite(secs) || secs <= 0) {
      throw badRequest("Invalid X-Expire-After-Seconds");
    }
    return new Date(Date.now() + secs * 1000);
  }
  return null;
}

// ---------------------------------------------------------------------------
// PUT: streaming upload into a staging node, then one atomic swap
// ---------------------------------------------------------------------------

export interface PutResult {
  status: 201 | 204;
  etag: string;
  size: number;
  unchanged: boolean;
}

export async function putFile(
  client: DbClient,
  config: Config,
  request: Request,
  target: ParsedPath,
): Promise<PutResult> {
  if (target.path === "/") throw forbidden("Cannot PUT to the root collection");

  const declaredLength = request.headers.get("Content-Length");
  const expectedSize =
    declaredLength === null ? null : Number(declaredLength);
  if (expectedSize !== null && (!Number.isFinite(expectedSize) || expectedSize < 0)) {
    throw badRequest("Invalid Content-Length");
  }
  if (
    config.maxFileSize > 0 &&
    expectedSize !== null &&
    expectedSize > config.maxFileSize
  ) {
    throw new HttpError(413, "File too large");
  }
  const expiresAt = parseExpiry(request);
  const contentType =
    request.headers.get("Content-Type")?.split(";")[0].trim() ||
    "application/octet-stream";

  // Fail fast before consuming the body: parent must be a collection,
  // target must not be a collection, locks and preconditions must pass.
  // All of this is re-checked inside the final transaction.
  const parent = await getNode(client, target.parentPath!);
  if (!parent) throw conflict("Parent collection does not exist");
  if (parent.kind !== "dir") throw conflict("Parent is not a collection");
  const existingBefore = await getNode(client, target.path);
  if (existingBefore?.kind === "dir") {
    throw forbidden("Cannot PUT over a collection");
  }
  await assertNotLocked(client, target.path, request);
  checkPreconditions(request, existingBefore);

  // Staging node: chunks land here while streaming. Invisible to readers
  // (path IS NULL); swept by cleanup if this request dies mid-upload.
  const stagingId = crypto.randomUUID();
  await client.query(
    `INSERT INTO dav_nodes (id, name, kind) VALUES (?, ?, 'staging')`,
    [stagingId, `.__staging__${stagingId}`],
  );

  const sha256 = createHash("sha256");
  const md5 = createHash("md5");
  let total = 0;
  let chunkIdx = 0;
  let chunked = false;
  let parts: Uint8Array[] = [];
  let buffered = 0;

  const flushChunk = async () => {
    if (buffered === 0) return;
    const data = Buffer.concat(parts, buffered);
    parts = [];
    buffered = 0;
    await client.query(
      `INSERT INTO dav_chunks (node_id, idx, data, size, sha256)
       VALUES (?, ?, ?, ?, ?)`,
      [
        stagingId,
        chunkIdx++,
        data,
        data.length,
        createHash("sha256").update(data).digest("hex"),
      ],
    );
    chunked = true;
  };

  try {
    const reader = request.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        sha256.update(value);
        md5.update(value);
        total += value.length;
        if (config.maxFileSize > 0 && total > config.maxFileSize) {
          throw new HttpError(413, "File too large");
        }
        // Slice the incoming piece so the in-memory buffer never exceeds
        // one chunk, however the client frames its stream.
        let offset = 0;
        while (offset < value.length) {
          const take = Math.min(config.chunkSize - buffered, value.length - offset);
          parts.push(value.subarray(offset, offset + take));
          buffered += take;
          offset += take;
          if (buffered === config.chunkSize) await flushChunk();
        }
      }
    }

    if (expectedSize !== null && total !== expectedSize) {
      throw badRequest(
        `Content-Length mismatch: declared ${expectedSize}, received ${total}`,
      );
    }
    const digest = sha256.digest("hex");
    const clientSha = request.headers.get("X-Content-Sha256");
    if (clientSha && clientSha.trim().toLowerCase() !== digest) {
      throw badRequest("X-Content-Sha256 mismatch");
    }
    const clientMd5 = request.headers.get("Content-MD5");
    if (clientMd5 && clientMd5.trim() !== md5.digest("base64")) {
      throw badRequest("Content-MD5 mismatch");
    }

    // Small file that never spilled: keep it inline in the node row.
    // Anything bigger is forced into chunks, even a single partial chunk.
    let inlineData: Buffer | null = null;
    if (!chunked && total <= config.inlineMax) {
      inlineData = Buffer.concat(parts, buffered);
      parts = [];
      buffered = 0;
    } else {
      await flushChunk();
    }

    // Atomic swap: one short transaction flips staging -> live file and
    // retires the previous version to trash. Readers see either the old
    // file or the new file, never a mixture.
    return await tx(client, async () => {
      await advisoryLockPath(client, target.path);
      const parentNow = await getNodeForUpdate(client, target.parentPath!);
      if (!parentNow || parentNow.kind !== "dir") {
        throw conflict("Parent collection no longer exists");
      }
      const existing = await getNodeForUpdate(client, target.path);
      if (existing?.kind === "dir") {
        throw forbidden("Cannot PUT over a collection");
      }
      await assertNotLocked(client, target.path, request);
      checkPreconditions(request, existing);

      // Change detection: identical content already stored -> keep the
      // existing node (and its mtime/version), discard the upload.
      if (
        existing &&
        existing.etag === digest &&
        nodeSize(existing) === total &&
        (existing.content_type ?? "application/octet-stream") === contentType &&
        !expiresAt
      ) {
        await client.query("DELETE FROM dav_nodes WHERE id = ?", [stagingId]);
        return {
          status: 204 as const,
          etag: digest,
          size: total,
          unchanged: true,
        };
      }

      if (existing) {
        await retireNode(client, config, existing);
      }
      await client.query(
        `UPDATE dav_nodes
            SET parent_id = ?, name = ?, path = ?, path_hash = ?,
                kind = 'file', size = ?, content_type = ?, etag = ?,
                inline_data = ?, chunk_size = ?, expires_at = ?,
                version = ?, updated_at = NOW(3)
          WHERE id = ?`,
        [
          parentNow.id,
          target.name,
          target.path,
          pathHash(target.path),
          total,
          contentType,
          digest,
          inlineData,
          chunked ? config.chunkSize : null,
          expiresAt,
          existing ? Number(existing.version) + 1 : 1,
          stagingId,
        ],
      );
      return {
        status: existing ? (204 as const) : (201 as const),
        etag: digest,
        size: total,
        unchanged: false,
      };
    });
  } catch (err) {
    // Best effort: remove the staging upload and its chunks. If this
    // fails too, the hourly cleanup sweeps stale staging nodes.
    await client
      .query("DELETE FROM dav_nodes WHERE id = ?", [stagingId])
      .catch(() => {});
    throw err;
  }
}

/**
 * Soft-delete (trash) or hard-delete a node subtree, per retention.
 * Locks on the path are removed unless removeLocks is false, which is
 * what a PUT overwrite wants: the lock holder replaces the content and
 * keeps holding the lock.
 */
async function retireSubtree(
  client: DbClient,
  config: Config,
  path: string,
  removeLocks = true,
): Promise<void> {
  if (config.trashRetentionDays === 0) {
    // Deleting the subtree root cascades to children and chunks.
    await client.query("DELETE FROM dav_nodes WHERE path = ?", [path]);
  } else {
    await client.query(
      `UPDATE dav_nodes
          SET deleted_at = NOW(3), path = NULL, path_hash = NULL
        WHERE deleted_at IS NULL
          AND (path = ? OR path LIKE ? ESCAPE '\\\\')`,
      [path, descendantLike(path)],
    );
  }
  if (removeLocks) {
    await client.query(
      "DELETE FROM dav_locks WHERE path = ? OR path LIKE ? ESCAPE '\\\\'",
      [path, descendantLike(path)],
    );
  }
}

async function retireNode(
  client: DbClient,
  config: Config,
  node: NodeRow,
): Promise<void> {
  await retireSubtree(client, config, node.path!, false);
}

// ---------------------------------------------------------------------------
// GET / HEAD: streaming download, one chunk at a time
// ---------------------------------------------------------------------------

/**
 * Build a GET/HEAD response. Takes ownership of `client`: for a streamed
 * body the client is closed when the stream ends or is cancelled; for
 * HEAD / inline / error paths it is closed before returning.
 */
export async function getFileResponse(
  client: DbClient,
  config: Config,
  request: Request,
  node: NodeRow,
  headOnly: boolean,
): Promise<Response> {
  const size = nodeSize(node);
  const etag = etagHeader(node);

  // Conditional GET.
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && etagMatches(ifNoneMatch, node.etag)) {
    await client.end().catch(() => {});
    return new Response(null, { status: 304, headers: { ETag: etag! } });
  }

  let range = null;
  const ifRange = request.headers.get("If-Range");
  if (!ifRange || (etag && ifRange.trim() === etag)) {
    try {
      range = parseRange(request.headers.get("Range"), size);
    } catch (err) {
      await client.end().catch(() => {});
      if (err instanceof HttpError && err.status === 416) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      throw err;
    }
  }

  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const length = size === 0 ? 0 : end - start + 1;

  const headers: Record<string, string> = {
    "Content-Type": node.content_type ?? "application/octet-stream",
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Last-Modified": new Date(node.updated_at).toUTCString(),
    "Content-Disposition":
      `inline; filename*=UTF-8''${encodeURIComponent(node.name)}`,
  };
  if (etag) headers.ETag = etag;
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  const status = range ? 206 : 200;

  if (headOnly || size === 0) {
    await client.end().catch(() => {});
    return new Response(null, { status, headers });
  }

  // Inline small file: one bounded read.
  if (!node.chunk_size) {
    const { rows } = await client.query<{ inline_data: Buffer | null }>(
      "SELECT inline_data FROM dav_nodes WHERE id = ?",
      [node.id],
    );
    await client.end().catch(() => {});
    const data = rows[0]?.inline_data ?? Buffer.alloc(0);
    return new Response(data.subarray(start, end + 1), { status, headers });
  }

  // Chunked file: pull one chunk per read, slice for the range.
  const chunkSize = node.chunk_size;
  let nextIdx = Math.floor(start / chunkSize);
  const lastIdx = Math.floor(end / chunkSize);
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await client.end().catch(() => {});
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (nextIdx > lastIdx) {
          controller.close();
          await close();
          return;
        }
        const idx = nextIdx++;
        const { rows } = await client.query<{
          data: Buffer;
          sha256: string;
        }>(
          "SELECT data, sha256 FROM dav_chunks WHERE node_id = ? AND idx = ?",
          [node.id, idx],
        );
        if (!rows[0]) {
          throw new Error(`Missing chunk ${idx} for ${node.path}`);
        }
        const data = rows[0].data;
        if (
          config.verifyChunksOnRead &&
          createHash("sha256").update(data).digest("hex") !== rows[0].sha256
        ) {
          throw new Error(`Chunk ${idx} of ${node.path} failed SHA-256 check`);
        }
        const chunkStart = idx * chunkSize;
        const sliceFrom = Math.max(0, start - chunkStart);
        const sliceTo = Math.min(data.length, end - chunkStart + 1);
        controller.enqueue(
          new Uint8Array(data.subarray(sliceFrom, sliceTo)),
        );
        if (idx === lastIdx) {
          controller.close();
          await close();
        }
      } catch (err) {
        controller.error(err);
        await close();
      }
    },
    async cancel() {
      await close();
    },
  });

  return new Response(stream, { status, headers });
}

// ---------------------------------------------------------------------------
// MKCOL / DELETE / MOVE / COPY
// ---------------------------------------------------------------------------

export async function makeCollection(
  client: DbClient,
  request: Request,
  target: ParsedPath,
): Promise<void> {
  if (target.path === "/") {
    throw new HttpError(405, "Root collection already exists");
  }
  const body = await request.text().catch(() => "");
  if (body.trim() !== "") {
    throw new HttpError(415, "MKCOL with a body is not supported");
  }
  await tx(client, async () => {
    await advisoryLockPath(client, target.path);
    const parent = await getNodeForUpdate(client, target.parentPath!);
    if (!parent) throw conflict("Parent collection does not exist");
    if (parent.kind !== "dir") throw conflict("Parent is not a collection");
    const existing = await getNode(client, target.path);
    if (existing) throw new HttpError(405, "Resource already exists");
    await assertNotLocked(client, target.path, request);
    await client.query(
      `INSERT INTO dav_nodes (id, parent_id, name, path, path_hash, kind)
       VALUES (?, ?, ?, ?, ?, 'dir')`,
      [crypto.randomUUID(), parent.id, target.name, target.path, pathHash(target.path)],
    );
  });
}

export async function deleteNode(
  client: DbClient,
  config: Config,
  request: Request,
  target: ParsedPath,
): Promise<void> {
  if (target.path === "/") throw forbidden("Cannot delete the root collection");
  await tx(client, async () => {
    await advisoryLockPath(client, target.path);
    const node = await getNodeForUpdate(client, target.path);
    if (!node) throw notFound();
    await assertNotLocked(client, target.path, request, true);
    await retireSubtree(client, config, target.path);
  });
}

async function prepareDestination(
  client: DbClient,
  config: Config,
  request: Request,
  dest: ParsedPath,
): Promise<NodeRow> {
  const destParent = await getNodeForUpdate(client, dest.parentPath!);
  if (!destParent) throw conflict("Destination parent does not exist");
  if (destParent.kind !== "dir") {
    throw conflict("Destination parent is not a collection");
  }
  const existingDest = await getNodeForUpdate(client, dest.path);
  if (existingDest) {
    const overwrite = (request.headers.get("Overwrite") ?? "T").toUpperCase();
    if (overwrite === "F") {
      throw preconditionFailed("Destination exists and Overwrite is F");
    }
    await assertNotLocked(client, dest.path, request, true);
    await retireSubtree(client, config, dest.path);
  } else {
    await assertNotLocked(client, dest.path, request);
  }
  return destParent;
}

export async function moveNode(
  client: DbClient,
  config: Config,
  request: Request,
  source: ParsedPath,
  dest: ParsedPath,
): Promise<201 | 204> {
  if (source.path === "/") throw forbidden("Cannot move the root collection");
  if (dest.path === "/") throw forbidden("Cannot move over the root collection");
  if (source.path === dest.path) throw forbidden("Source and destination are the same");
  if (isSelfOrDescendant(dest.path, source.path)) {
    throw forbidden("Cannot move a collection into itself");
  }
  return tx(client, async () => {
    for (const p of [source.path, dest.path].sort()) {
      await advisoryLockPath(client, p);
    }
    const node = await getNodeForUpdate(client, source.path);
    if (!node) throw notFound();
    await assertNotLocked(client, source.path, request, true);
    const destExisted = (await getNode(client, dest.path)) !== null;
    const destParent = await prepareDestination(client, config, request, dest);

    // Rewrite the path prefix for the whole subtree in one statement.
    // path_hash is assigned first: MySQL evaluates SET assignments
    // left-to-right, so its expression must still see the old path.
    // SHA2 over utf8mb4 bytes matches the JS-side pathHash().
    await client.query(
      `UPDATE dav_nodes
          SET path_hash = SHA2(CONCAT(?, SUBSTRING(path, CHAR_LENGTH(?) + 1)), 256),
              path = CONCAT(?, SUBSTRING(path, CHAR_LENGTH(?) + 1)),
              updated_at = NOW(3)
        WHERE deleted_at IS NULL
          AND (path = ? OR path LIKE ? ESCAPE '\\\\')`,
      [
        dest.path, source.path,
        dest.path, source.path,
        source.path, descendantLike(source.path),
      ],
    );
    await client.query(
      "UPDATE dav_nodes SET parent_id = ?, name = ? WHERE id = ?",
      [destParent.id, dest.name, node.id],
    );
    // Locks follow the resource.
    await client.query(
      `UPDATE dav_locks
          SET path_hash = SHA2(CONCAT(?, SUBSTRING(path, CHAR_LENGTH(?) + 1)), 256),
              path = CONCAT(?, SUBSTRING(path, CHAR_LENGTH(?) + 1))
        WHERE path = ? OR path LIKE ? ESCAPE '\\\\'`,
      [
        dest.path, source.path,
        dest.path, source.path,
        source.path, descendantLike(source.path),
      ],
    );
    return destExisted ? 204 : 201;
  });
}

export async function copyNode(
  client: DbClient,
  config: Config,
  request: Request,
  source: ParsedPath,
  dest: ParsedPath,
): Promise<201 | 204> {
  if (dest.path === "/") throw forbidden("Cannot copy over the root collection");
  if (source.path === dest.path) throw forbidden("Source and destination are the same");
  if (isSelfOrDescendant(dest.path, source.path)) {
    throw forbidden("Cannot copy a collection into itself");
  }
  const depth = (request.headers.get("Depth") ?? "infinity").toLowerCase();

  return tx(client, async () => {
    await advisoryLockPath(client, dest.path);
    const node = await getNode(client, source.path);
    if (!node) throw notFound();
    const destExisted = (await getNode(client, dest.path)) !== null;
    const destParent = await prepareDestination(client, config, request, dest);

    const subtree =
      node.kind === "dir" && depth !== "0"
        ? await listSubtree(client, source.path, config.copyMaxNodes + 1)
        : [node];
    if (subtree.length > config.copyMaxNodes) {
      throw new HttpError(507, "Collection too large to copy in one request");
    }

    // Metadata first (parents before children), content copied inside
    // the database with INSERT ... SELECT, so big files never enter
    // Worker memory.
    const idMap = new Map<string, string>();
    for (const old of subtree) {
      const newId = crypto.randomUUID();
      idMap.set(old.id, newId);
      const isRoot = old.id === node.id;
      const newParentId = isRoot
        ? destParent.id
        : idMap.get(old.parent_id!)!;
      const newPath = isRoot
        ? dest.path
        : dest.path + old.path!.slice(source.path.length);
      const newName = isRoot ? dest.name : old.name;

      let inlineData: Buffer | null = null;
      if (old.kind === "file" && !old.chunk_size) {
        const { rows } = await client.query<{ inline_data: Buffer | null }>(
          "SELECT inline_data FROM dav_nodes WHERE id = ?",
          [old.id],
        );
        inlineData = rows[0]?.inline_data ?? null;
      }

      await client.query(
        `INSERT INTO dav_nodes
           (id, parent_id, name, path, path_hash, kind, size, content_type,
            etag, inline_data, chunk_size, version, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          newId,
          newParentId,
          newName,
          newPath,
          pathHash(newPath),
          old.kind,
          old.size,
          old.content_type,
          old.etag,
          inlineData,
          old.chunk_size,
          old.expires_at,
        ],
      );
      if (old.kind === "file" && old.chunk_size) {
        await client.query(
          `INSERT INTO dav_chunks (node_id, idx, data, size, sha256)
           SELECT ?, idx, data, size, sha256
             FROM dav_chunks WHERE node_id = ?`,
          [newId, old.id],
        );
      }
    }
    return destExisted ? 204 : 201;
  });
}
