import { readFileSync, existsSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { DaemonCtx } from "../server/context.js";
import type { LocalizedText } from "../../core/pack/schema.js";

/**
 * Web UI static serving (UI-0001): the daemon serves `web/` at `/` — the
 * preact bundle and lazy chunks from `web/dist` (built by `npm run build:web`).
 * `__TE_VERSION__` in index.html is replaced with the package version.
 * Auth rides the global hook (te_token_<port> cookie / ?token=).
 */

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "web");

const version = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(webRoot, "..", "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version ? `v${pkg.version}` : "";
  } catch {
    return "";
  }
})();

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
};

const sameTagline = (a: LocalizedText, b: LocalizedText): boolean =>
  typeof a === "string" || typeof b === "string" ? a === b : a.en === b.en && a.ar === b.ar;

const taglineLabel = (tagline: LocalizedText): string =>
  typeof tagline === "string" ? tagline : tagline.en;

/**
 * TE-0625: the instance tagline — one brand line per daemon, resolved at
 * start from the packs of the workspaces it serves. The first registered
 * workspace's pack wins; when the served packs disagree the daemon logs
 * one note and keeps the first answer. No tagline anywhere → undefined,
 * and the header renders exactly as before (never a meta.title fallback).
 */
export function resolveTagline(ctx?: DaemonCtx): LocalizedText | undefined {
  if (ctx === undefined) return undefined;
  const found: { workspace: string; pack: string; tagline: LocalizedText }[] = [];
  for (const [workspace, wsr] of ctx.workspaces) {
    for (const p of wsr.store.idx.loadedPacks()) {
      const tagline = p.meta?.tagline;
      if (tagline !== undefined) found.push({ workspace, pack: p.name, tagline });
    }
  }
  const first = found[0];
  if (first === undefined) return undefined;
  if (found.slice(1).some((f) => !sameTagline(f.tagline, first.tagline))) {
    process.stdout.write(
      `teamengaged: packs disagree on meta.tagline — using '${taglineLabel(first.tagline)}' ` +
        `from workspace '${first.workspace}' (pack '${first.pack}')\n`,
    );
  }
  return first.tagline;
}

export function registerUiRoutes(app: FastifyInstance, ctx?: DaemonCtx): void {
  const tagline = resolveTagline(ctx);
  // embedded as a JS literal — `<` escaped so a tagline can never close the tag
  const taglineJson =
    tagline === undefined ? "null" : JSON.stringify(tagline).replace(/</g, "\\u003c");
  const send = (reply: FastifyReply, path: string) => {
    if (!existsSync(path) || !path.startsWith(webRoot)) {
      return reply.code(404).send({ error: "not found" });
    }
    // revalidate every load: a rebuilt bundle must reach open tabs on reload
    return reply
      .type(MIME[extname(path)] ?? "application/octet-stream")
      .header("cache-control", "no-cache")
      .send(readFileSync(path));
  };

  const index = (reply: FastifyReply) =>
    reply
      .type(MIME[".html"])
      .header("cache-control", "no-cache")
      .send(
        readFileSync(join(webRoot, "index.html"), "utf8")
          .replaceAll("__TE_VERSION__", version)
          .replaceAll("__TE_TAGLINE_JSON__", taglineJson),
      );

  app.get("/", async (_req, reply) => index(reply));
  app.get("/ui", async (_req, reply) => index(reply));
  // the mark: favicon and header logo (web/favicon.svg, web/logo.svg)
  app.get("/favicon.svg", async (_req, reply) => send(reply, join(webRoot, "favicon.svg")));
  app.get("/favicon.ico", async (_req, reply) => send(reply, join(webRoot, "favicon.svg")));
  app.get("/logo.svg", async (_req, reply) => send(reply, join(webRoot, "logo.svg")));
  app.get("/assets/:file", async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (file.includes("..")) return reply.code(404).send({ error: "not found" });
    return send(reply, join(webRoot, "dist", file));
  });
}
