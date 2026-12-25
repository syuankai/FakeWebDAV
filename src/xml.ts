import { encodeHref } from "./path";
import { etagHeader, nodeSize, type LockRow, type NodeRow } from "./types";

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function httpDate(d: Date): string {
  return new Date(d).toUTCString();
}

function lockDiscovery(lock: LockRow): string {
  const timeout = Math.max(
    0,
    Math.floor((new Date(lock.expires_at).getTime() - Date.now()) / 1000),
  );
  return (
    `<D:lockdiscovery><D:activelock>` +
    `<D:locktype><D:write/></D:locktype>` +
    `<D:lockscope><D:exclusive/></D:lockscope>` +
    `<D:depth>${lock.depth}</D:depth>` +
    `<D:owner><D:href>${escapeXml(lock.owner)}</D:href></D:owner>` +
    `<D:timeout>Second-${timeout}</D:timeout>` +
    `<D:locktoken><D:href>opaquelocktoken:${lock.token}</D:href></D:locktoken>` +
    `<D:lockroot><D:href>${escapeXml(encodeHref(lock.path, false))}</D:href></D:lockroot>` +
    `</D:activelock></D:lockdiscovery>`
  );
}

const SUPPORTED_LOCK =
  `<D:supportedlock><D:lockentry>` +
  `<D:lockscope><D:exclusive/></D:lockscope>` +
  `<D:locktype><D:write/></D:locktype>` +
  `</D:lockentry></D:supportedlock>`;

export function nodeResponse(node: NodeRow, lock?: LockRow | null): string {
  const isDir = node.kind === "dir";
  const href = encodeHref(node.path ?? "/", isDir);
  const displayName = node.path === "/" ? "" : node.name;
  let props =
    `<D:displayname>${escapeXml(displayName)}</D:displayname>` +
    `<D:getlastmodified>${httpDate(node.updated_at)}</D:getlastmodified>` +
    `<D:creationdate>${new Date(node.created_at).toISOString()}</D:creationdate>` +
    (isDir
      ? `<D:resourcetype><D:collection/></D:resourcetype>`
      : `<D:resourcetype/>` +
        `<D:getcontentlength>${nodeSize(node)}</D:getcontentlength>` +
        (node.content_type
          ? `<D:getcontenttype>${escapeXml(node.content_type)}</D:getcontenttype>`
          : "") +
        (etagHeader(node)
          ? `<D:getetag>${escapeXml(etagHeader(node)!)}</D:getetag>`
          : "")) +
    SUPPORTED_LOCK +
    (lock ? lockDiscovery(lock) : "");
  return (
    `<D:response><D:href>${escapeXml(href)}</D:href>` +
    `<D:propstat><D:prop>${props}</D:prop>` +
    `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
  );
}

export function multistatus(responses: string[]): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`
  );
}

export function lockResponse(lock: LockRow): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<D:prop xmlns:D="DAV:">${lockDiscovery(lock)}</D:prop>`
  );
}

export function xmlResponse(body: string, status = 207): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
}
