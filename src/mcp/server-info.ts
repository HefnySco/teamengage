import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";

/**
 * The serverInfo every MCP entry point advertises — the HTTP endpoint and the
 * stdio shim must agree, so the object is built once here (SEP-2640 icons).
 *
 * The icon is web/favicon.svg (the square mark, not the wide web/logo.svg)
 * embedded as a data URI — no HTTP route serves it.
 */
const here = dirname(fileURLToPath(import.meta.url));
// src/mcp/server-info.ts and dist/mcp/server-info.js both sit two levels
// under the repo root, so the same relative path reaches web/ in both.
const faviconSvg = readFileSync(join(here, "..", "..", "web", "favicon.svg"));

export const SERVER_INFO: Implementation = {
  name: "teamengage",
  version: "0.1.0",
  icons: [
    {
      src: `data:image/svg+xml;base64,${faviconSvg.toString("base64")}`,
      mimeType: "image/svg+xml",
      sizes: ["64x64"],
    },
  ],
};
