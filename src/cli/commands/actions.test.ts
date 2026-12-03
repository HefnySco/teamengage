import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import { answerCmd, draftCmd, holdCmd, releaseCmd, unholdCmd } from "./actions.js";

let home: string;
let daemon: DaemonHandle;
let urls: string[];
let bodies: unknown[];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "te-actions-"));
  urls = [];
  bodies = [];
  daemon = await startDaemon({
    home,
    register: (app) => {
      app.post("/api/items/:id/:action", async (req) => {
        urls.push(req.raw.url ?? "");
        bodies.push(req.body);
        return { meta: { status: "ok" } };
      });
    },
  });
});

afterEach(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

async function capture(
  fn: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((c: unknown) => (
    (out += String(c)),
    true
  )) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => (
    (err += String(c)),
    true
  )) as typeof process.stderr.write;
  try {
    return { code: await fn(), out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("human item action commands", () => {
  it("keeps the --ws operand on a multi-workspace call", async () => {
    const calls: Array<[string, (args: string[], home?: string) => Promise<number>]> = [
      ["answer", answerCmd],
      ["hold", holdCmd],
      ["release", releaseCmd],
      ["draft", draftCmd],
      ["unhold", unholdCmd],
    ];

    for (const [action, cmd] of calls) {
      const args =
        action === "unhold" ? ["WS-0001", "--ws", "second"] : ["WS-0001", "--ws", "second", "note"];
      const r = await capture(() => cmd(args, home));
      expect(r.code, action).toBe(0);
      expect(r.err, action).toBe("");
    }

    expect(urls).toEqual([
      "/api/items/WS-0001/answer?ws=second",
      "/api/items/WS-0001/hold?ws=second",
      "/api/items/WS-0001/release?ws=second",
      "/api/items/WS-0001/draft?ws=second",
      "/api/items/WS-0001/unhold?ws=second",
    ]);
    expect(bodies[0]).toEqual({ text: "note" });
  });
});
