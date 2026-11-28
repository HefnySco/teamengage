import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";

/**
 * The serverInfo every MCP entry point advertises — the HTTP endpoint and the
 * stdio shim must agree, so the object is built once here (SEP-2640 icons).
 *
 * The icon is the square mark (web/favicon.svg, not the wide web/logo.svg),
 * embedded as data URIs — no HTTP route serves it. A PNG render
 * (web/favicon.png, 256x256) comes first: the MCP spec tells clients to treat
 * SVG with caution, and some clients show only PNG/JPEG icons.
 */
const here = dirname(fileURLToPath(import.meta.url));
// src/mcp/server-info.ts and dist/mcp/server-info.js both sit two levels
// under the repo root, so the same relative path reaches web/ in both.
const web = join(here, "..", "..", "web");
const faviconSvg = readFileSync(join(web, "favicon.svg"));
const faviconPng = readFileSync(join(web, "favicon.png"));

export const SERVER_INFO: Implementation = {
  name: "teamengage",
  version: "0.1.0",
  icons: [
    {
      src: `data:image/png;base64,${faviconPng.toString("base64")}`,
      mimeType: "image/png",
      sizes: ["256x256"],
    },
    {
      src: `data:image/svg+xml;base64,${faviconSvg.toString("base64")}`,
      mimeType: "image/svg+xml",
      sizes: ["64x64"],
    },
  ],
};
