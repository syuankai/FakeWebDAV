import { HttpError } from "./errors";

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Parse a single-range `Range: bytes=...` header.
 * Returns null when there is no (usable) range. Throws 416 for a range
 * that cannot be satisfied. Multi-range requests are rejected with 416
 * rather than silently returning the whole file.
 */
export function parseRange(
  header: string | null,
  size: number,
): ByteRange | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) {
    throw new HttpError(416, "Range Not Satisfiable");
  }
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") {
    throw new HttpError(416, "Range Not Satisfiable");
  }
  if (size === 0) throw new HttpError(416, "Range Not Satisfiable");

  let start: number;
  let end: number;
  if (rawStart === "") {
    // Suffix range: last N bytes.
    const suffix = Number(rawEnd);
    if (suffix <= 0) throw new HttpError(416, "Range Not Satisfiable");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (start > end || start >= size) {
    throw new HttpError(416, "Range Not Satisfiable");
  }
  return { start, end };
}
