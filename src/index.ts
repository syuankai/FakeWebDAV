import { runCleanup } from "./cleanup";
import { HttpError } from "./errors";
import { handleWebDav } from "./handlers";
import type { Env } from "./types";

/** Serialize an error with MySQL/Hyperdrive fields for Worker logs. */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const e = err as Error & Record<string, unknown>;
    const parts = [err.name, err.message];
    for (const key of ["code", "errno", "sqlState", "sqlMessage"]) {
      if (e[key] !== undefined) parts.push(`${key}=${String(e[key])}`);
    }
    return parts.filter(Boolean).join(" | ");
  }
  return String(err);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      // Basic auth over plain HTTP would leak the password. Allow it
      // only for local development.
      const isLocal =
        url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (
        url.protocol !== "https:" &&
        !isLocal &&
        env.ALLOW_INSECURE_HTTP !== "1"
      ) {
        throw new HttpError(400, "HTTPS required");
      }
      return await handleWebDav(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        const headers =
          (err as HttpError & { headers?: Record<string, string> }).headers ??
          {};
        return new Response(err.message, { status: err.status, headers });
      }
      console.error("webdav error:", describeError(err));
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      runCleanup(env)
        .then((report) => console.log("cleanup", JSON.stringify(report)))
        .catch((err) => console.error("cleanup failed:", describeError(err))),
    );
  },
} satisfies ExportedHandler<Env>;
