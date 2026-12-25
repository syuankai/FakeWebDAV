import { authenticate, requireWrite } from "./auth";
import { runCleanup } from "./cleanup";
import { getConfig } from "./config";
import { connect, getNode, listChildren, listSubtree, withClient } from "./db";
import { HttpError, notFound } from "./errors";
import { acquireLock, getLockForPath, releaseLock } from "./locks";
import { encodeHref, parseDestination, parsePath } from "./path";
import { SCHEMA_STATEMENTS } from "./schema";
import {
  copyNode,
  deleteNode,
  getFileResponse,
  makeCollection,
  moveNode,
  putFile,
} from "./storage";
import type { Env, NodeRow } from "./types";
import { escapeXml, lockResponse, multistatus, nodeResponse, xmlResponse } from "./xml";

const ALLOW =
  "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK";
const WRITE_METHODS = new Set([
  "PUT",
  "DELETE",
  "MKCOL",
  "MOVE",
  "COPY",
  "LOCK",
  "UNLOCK",
  "PROPPATCH",
]);

function davHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { DAV: "1, 2", Allow: ALLOW, "MS-Author-Via": "DAV", ...extra };
}

function htmlListing(node: NodeRow, children: NodeRow[]): Response {
  const rows = children
    .map((c) => {
      const href = encodeHref(c.path!, c.kind === "dir");
      const label = escapeXml(c.name) + (c.kind === "dir" ? "/" : "");
      return `<li><a href="${escapeXml(href)}">${label}</a></li>`;
    })
    .join("");
  const title = escapeXml(node.path ?? "/");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Index of ${title}</title>` +
      `<h1>Index of ${title}</h1><ul>${rows}</ul>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

export async function handleWebDav(
  request: Request,
  env: Env,
): Promise<Response> {
  const config = getConfig(env);
  const url = new URL(request.url);
  const user = authenticate(request, env);
  const method = request.method.toUpperCase();

  // Reserved admin endpoints (not WebDAV resources).
  if (url.pathname === "/.well-known/webdav-health") {
    return withClient(env, async (client) => {
      await client.query("SELECT 1");
      return Response.json({ ok: true, user: user.name, role: user.role });
    });
  }

  if (url.pathname === "/.well-known/webdav-init") {
    requireWrite(user);
    if (method === "GET") {
      return new Response(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
          `<title>FakeWebDAV init</title>` +
          `<h1>FakeWebDAV 初始化</h1>` +
          `<p>按下按鈕會在 MySQL 裡建立需要的資料表（dav_nodes / dav_chunks / dav_locks / dav_mutex）和根目錄。` +
          `全部是 IF NOT EXISTS，重複執行不會動到既有資料。</p>` +
          `<form method="POST"><button type="submit" style="font-size:1.2em;padding:.6em 1.2em">建立資料表</button></form>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }
    if (method !== "POST") throw new HttpError(405, "GET or POST only");
    return withClient(env, async (client) => {
      for (const stmt of SCHEMA_STATEMENTS) {
        await client.query(stmt);
      }
      return new Response(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
          `<title>FakeWebDAV init</title><h1>完成</h1>` +
          `<p>資料表已建立（或原本就存在）。現在可以回去讓 Via 同步了。</p>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    });
  }
  if (url.pathname === "/.well-known/webdav-cleanup") {
    if (method !== "POST") throw new HttpError(405, "POST only");
    requireWrite(user);
    return Response.json(await runCleanup(env));
  }

  const target = parsePath(url.pathname);
  if (WRITE_METHODS.has(method)) requireWrite(user);

  switch (method) {
    case "OPTIONS":
      return new Response(null, {
        status: 200,
        headers: davHeaders({ "Content-Length": "0" }),
      });

    case "PROPFIND":
      return withClient(env, async (client) => {
        const node = await getNode(client, target.path);
        if (!node) throw notFound();
        const depth = (request.headers.get("Depth") ?? "1").toLowerCase();
        let nodes: NodeRow[] = [node];
        if (node.kind === "dir" && depth === "1") {
          nodes = nodes.concat(
            await listChildren(client, node.id, config.propfindMaxNodes),
          );
        } else if (node.kind === "dir" && depth === "infinity") {
          nodes = await listSubtree(client, target.path, config.propfindMaxNodes);
        }
        const lock = await getLockForPath(client, target.path);
        const body = multistatus(
          nodes.map((n) => nodeResponse(n, n.path === target.path ? lock : null)),
        );
        return xmlResponse(body, 207);
      });

    case "GET":
    case "HEAD": {
      const client = await connect(env);
      try {
        const node = await getNode(client, target.path);
        if (!node) throw notFound();
        if (node.kind === "dir") {
          const children = await listChildren(
            client,
            node.id,
            config.propfindMaxNodes,
          );
          await client.end().catch(() => {});
          if (method === "HEAD") return new Response(null, { status: 200 });
          return htmlListing(node, children);
        }
        // getFileResponse takes ownership of the client.
        return await getFileResponse(
          client,
          config,
          request,
          node,
          method === "HEAD",
        );
      } catch (err) {
        await client.end().catch(() => {});
        throw err;
      }
    }

    case "PUT":
      return withClient(env, async (client) => {
        const result = await putFile(client, config, request, target);
        return new Response(null, {
          status: result.status,
          headers: davHeaders({ ETag: `"${result.etag}"` }),
        });
      });

    case "DELETE":
      return withClient(env, async (client) => {
        await deleteNode(client, config, request, target);
        return new Response(null, { status: 204, headers: davHeaders() });
      });

    case "MKCOL":
      return withClient(env, async (client) => {
        await makeCollection(client, request, target);
        return new Response(null, { status: 201, headers: davHeaders() });
      });

    case "MOVE":
    case "COPY": {
      const dest = parseDestination(request.headers.get("Destination"), url);
      return withClient(env, async (client) => {
        const status =
          method === "MOVE"
            ? await moveNode(client, config, request, target, dest)
            : await copyNode(client, config, request, target, dest);
        return new Response(null, { status, headers: davHeaders() });
      });
    }

    case "LOCK":
      return withClient(env, async (client) => {
        const lock = await acquireLock(
          client,
          target.path,
          request,
          user.name,
          config.lockDefaultSeconds,
        );
        return new Response(lockResponse(lock), {
          status: 200,
          headers: davHeaders({
            "Content-Type": "application/xml; charset=utf-8",
            "Lock-Token": `<opaquelocktoken:${lock.token}>`,
          }),
        });
      });

    case "UNLOCK":
      return withClient(env, async (client) => {
        await releaseLock(client, target.path, request);
        return new Response(null, { status: 204, headers: davHeaders() });
      });

    case "PROPPATCH": {
      // Property storage is not implemented; accept timestamp-style
      // patches as no-ops (Windows Explorer sends these) and report
      // success per property so clients do not error out.
      const body = await request.text().catch(() => "");
      if (body.length > 256 * 1024) throw new HttpError(413, "Body too large");
      return withClient(env, async (client) => {
        const node = await getNode(client, target.path);
        if (!node) throw notFound();
        const props = [...body.matchAll(/<([A-Za-z0-9]+):([A-Za-z0-9_-]+)[\s/>]/g)]
          .map((m) => m[2])
          .filter((p) => !["propertyupdate", "set", "remove", "prop"].includes(p));
        const unique = [...new Set(props)];
        const propXml = unique.map((p) => `<D:${p}/>`).join("");
        const href = encodeHref(target.path, node.kind === "dir");
        return xmlResponse(
          multistatus([
            `<D:response><D:href>${escapeXml(href)}</D:href>` +
              `<D:propstat><D:prop>${propXml}</D:prop>` +
              `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
          ]),
          207,
        );
      });
    }

    default:
      throw new HttpError(405, `Method ${method} not allowed`);
  }
}
