import { badRequest, forbidden } from "./errors";

export interface ParsedPath {
  /** Normalized absolute path, e.g. "/docs/a.txt". Root is "/". */
  path: string;
  segments: string[];
  /** Last segment; "" for root. */
  name: string;
  /** Parent path; null for root. */
  parentPath: string | null;
  trailingSlash: boolean;
}

const MAX_DEPTH = 64;
const MAX_PATH_CHARS = 4096;
const MAX_NAME_BYTES = 255;

function validateSegment(seg: string): void {
  if (
    seg === "." ||
    seg === ".." ||
    seg.includes("/") ||
    seg.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(seg)
  ) {
    throw badRequest(`Illegal path segment: ${JSON.stringify(seg)}`);
  }
  if (new TextEncoder().encode(seg).length > MAX_NAME_BYTES) {
    throw badRequest("Path segment too long");
  }
}

/**
 * Parse and normalize a URL pathname into a safe WebDAV path.
 * Rejects traversal (..), encoded slashes (%2F), backslashes, NUL/control
 * characters and absurd lengths. Collapses duplicate slashes, which some
 * clients produce. Decoding is per-segment so %2F can never become a
 * real separator.
 */
export function parsePath(pathname: string): ParsedPath {
  if (!pathname.startsWith("/")) throw badRequest("Path must be absolute");
  if (pathname.length > MAX_PATH_CHARS) throw badRequest("Path too long");

  const trailingSlash = pathname.length > 1 && pathname.endsWith("/");
  const rawSegments = pathname.split("/").filter((s) => s.length > 0);
  if (rawSegments.length > MAX_DEPTH) throw badRequest("Path too deep");

  const segments = rawSegments.map((raw) => {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      throw badRequest("Malformed percent-encoding in path");
    }
    validateSegment(seg);
    return seg;
  });

  const path = "/" + segments.join("/");
  return {
    path,
    segments,
    name: segments.length ? segments[segments.length - 1] : "",
    parentPath:
      segments.length === 0
        ? null
        : segments.length === 1
          ? "/"
          : "/" + segments.slice(0, -1).join("/"),
    trailingSlash,
  };
}

/** Parse a MOVE/COPY Destination header; must stay on this origin. */
export function parseDestination(
  header: string | null,
  requestUrl: URL,
): ParsedPath {
  if (!header) throw badRequest("Missing Destination header");
  let dest: URL;
  try {
    dest = new URL(header, requestUrl);
  } catch {
    throw badRequest("Malformed Destination header");
  }
  if (dest.origin !== requestUrl.origin) {
    throw forbidden("Destination must be on the same server");
  }
  return parsePath(dest.pathname);
}

/** Percent-encode a stored path for use in an href. */
export function encodeHref(path: string, isDir: boolean): string {
  if (path === "/") return "/";
  const encoded =
    "/" + path.slice(1).split("/").map(encodeURIComponent).join("/");
  return isDir ? encoded + "/" : encoded;
}

/** True if `path` is strictly inside directory `dir`. */
export function isDescendant(path: string, dir: string): boolean {
  if (dir === "/") return path !== "/";
  return path.startsWith(dir + "/");
}

export function isSelfOrDescendant(path: string, dir: string): boolean {
  return path === dir || isDescendant(path, dir);
}
