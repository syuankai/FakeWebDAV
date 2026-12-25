import { createHash, timingSafeEqual } from "node:crypto";
import { HttpError } from "./errors";
import type { AuthUser, Env } from "./types";

function sha256(data: string): Buffer {
  return createHash("sha256").update(data, "utf8").digest();
}

/** Constant-time string comparison (via fixed-length digests). */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function safeEqualHexDigest(value: string, expectedHex: string): boolean {
  const expected = Buffer.from(expectedHex.trim().toLowerCase(), "hex");
  if (expected.length !== 32) return false;
  return timingSafeEqual(sha256(value), expected);
}

/**
 * Authenticate a request. Fails closed: if no credentials are configured
 * the server refuses everything instead of becoming an open file store.
 *
 * Supported:
 *  - HTTP Basic with WEBDAV_USERNAME + WEBDAV_PASSWORD
 *    (or WEBDAV_PASSWORD_SHA256 instead of the plaintext password)
 *  - Optional read-only Basic account
 *  - Optional Bearer token for scripts (write access)
 *
 * Basic auth is only acceptable over HTTPS; index.ts enforces that.
 */
export function authenticate(request: Request, env: Env): AuthUser {
  const writeUser = env.WEBDAV_USERNAME;
  const hasWriteCreds = Boolean(
    writeUser && (env.WEBDAV_PASSWORD || env.WEBDAV_PASSWORD_SHA256),
  );
  if (!hasWriteCreds && !env.WEBDAV_BEARER_TOKEN) {
    throw new HttpError(
      500,
      "Server not configured: set WEBDAV_USERNAME and WEBDAV_PASSWORD (secret)",
    );
  }

  const header = request.headers.get("Authorization") ?? "";

  if (env.WEBDAV_BEARER_TOKEN && header.startsWith("Bearer ")) {
    if (safeEqual(header.slice(7), env.WEBDAV_BEARER_TOKEN)) {
      return { name: "bearer", role: "write" };
    }
    throw unauthorized();
  }

  if (header.startsWith("Basic ")) {
    let decoded: string;
    try {
      decoded = atob(header.slice(6));
    } catch {
      throw unauthorized();
    }
    const colon = decoded.indexOf(":");
    if (colon < 0) throw unauthorized();
    const user = decoded.slice(0, colon);
    const pass = decoded.slice(colon + 1);

    if (hasWriteCreds && safeEqual(user, writeUser!)) {
      const ok = env.WEBDAV_PASSWORD_SHA256
        ? safeEqualHexDigest(pass, env.WEBDAV_PASSWORD_SHA256)
        : safeEqual(pass, env.WEBDAV_PASSWORD!);
      if (ok) return { name: user, role: "write" };
    }

    if (
      env.WEBDAV_READONLY_USERNAME &&
      env.WEBDAV_READONLY_PASSWORD &&
      safeEqual(user, env.WEBDAV_READONLY_USERNAME) &&
      safeEqual(pass, env.WEBDAV_READONLY_PASSWORD)
    ) {
      return { name: user, role: "read" };
    }
  }

  throw unauthorized();
}

function unauthorized(): HttpError {
  const err = new HttpError(401, "Unauthorized");
  (err as HttpError & { headers?: Record<string, string> }).headers = {
    "WWW-Authenticate": 'Basic realm="WebDAV", charset="UTF-8"',
  };
  return err;
}

export function requireWrite(user: AuthUser): void {
  if (user.role !== "write") {
    throw new HttpError(403, "Read-only account");
  }
}
