import { statSync } from "node:fs";
import { resolve } from "node:path";
import { scanLeakGate } from "../../core/kit/leak-gate.js";

/**
 * `te kit` — Contributor Kit commands. `check` is local and read-only: it
 * scans a folder with the leak gate and never starts the daemon or calls the
 * network.
 */
export async function kitCmd(args: string[], home?: string): Promise<number> {
  const [sub, ...rest] = args;
  const usage = "usage: te kit check <dir> [--workspace <dir>]\n";
  if (sub !== "check") {
    process.stderr.write(usage);
    return 2;
  }
  const positional: string[] = [];
  let workspace: string | undefined;
  let workspaceFlag = false;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "--workspace") {
      if (workspaceFlag) {
        process.stderr.write(usage);
        return 2;
      }
      workspaceFlag = true;
      workspace = rest[index + 1];
      index++;
    } else if (rest[index].startsWith("--")) {
      process.stderr.write(`te kit check: unknown option: ${rest[index]}\n`);
      process.stderr.write(usage);
      return 2;
    } else {
      positional.push(rest[index]);
    }
  }
  const dir = positional[0];
  if (!dir || positional.length !== 1 || (workspaceFlag && !workspace)) {
    process.stderr.write(usage);
    return 2;
  }
  const abs = resolve(dir);
  try {
    if (!statSync(abs).isDirectory()) throw new Error("not a folder");
  } catch {
    process.stderr.write(`te kit check: not a folder: ${dir}\n`);
    return 2;
  }
  const workspaceAbs = workspace ? resolve(workspace) : undefined;
  if (workspaceAbs) {
    try {
      if (!statSync(workspaceAbs).isDirectory()) throw new Error("not a folder");
    } catch {
      process.stderr.write(`te kit check: not a folder: ${workspace}\n`);
      return 2;
    }
  }
  try {
    const hits = scanLeakGate(abs, {
      workspaceDir: workspaceAbs,
      ...(home === undefined ? {} : { home }),
    });
    for (const hit of hits) {
      process.stdout.write(`${hit.file}:${hit.line}:${hit.rule}\n`);
    }
    if (hits.length) return 1;
    process.stdout.write(`${dir}: clean\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`te kit check: ${(error as Error).message}\n`);
    return 2;
  }
}
