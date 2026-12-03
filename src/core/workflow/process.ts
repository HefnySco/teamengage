import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { parseDuration } from "../model/workspace.js";

/**
 * A pack-free process runner (TE-0476 / K9-3). It knows how to start one
 * shell command, stream and store its full output, stop it at a declared
 * deadline and mask caller-declared secret values before the output is
 * posted. It carries no node type, lifecycle state or relation vocabulary:
 * callers adapt their own work items to this small command surface.
 */
export interface ProcessCommand {
  id: string;
  command: string;
  cwd?: string;
  timeout?: string;
  /** caller-declared output note written when the timeout kills the command */
  timeout_note?: string;
}

export interface ProcessResult {
  exit_code: number;
  /** full captured output after secret masking — safe to hand to a caller */
  output: string;
  log_file: string;
  started: string;
  /** ISO deadline computed when the command starts, when a timeout is declared */
  deadline?: string;
  timed_out?: boolean;
}

export interface ProcessRunOptions {
  /** the storage key under logsRoot — commonly the owning work item id */
  owner: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  /** machine-local full logs — never synced */
  logsRoot: string;
  /** raw terminal stream — masking is applied only to the returned output */
  out?: (chunk: string) => void;
  shell?: string;
  /** secret values to replace in the returned output */
  secretValues?: readonly (string | undefined)[];
  clock?: Clock;
}

/** Replace every non-empty declared secret value in `text` with `***`. */
export function maskSecretValues(text: string, values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (value) text = text.split(value).join("***");
  }
  return text;
}

/** Start one shell command and resolve with its captured result. */
export async function runProcessCommand(
  command: ProcessCommand,
  opts: ProcessRunOptions,
): Promise<ProcessResult> {
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const dir = join(opts.logsRoot, opts.owner);
  mkdirSync(dir, { recursive: true });
  const log_file = join(dir, `${command.id}.log`);
  let timeout_ms = 0;
  if (command.timeout) {
    try {
      timeout_ms = parseDuration(command.timeout);
    } catch {
      throw new Error(`command '${command.id}' has a bad timeout '${command.timeout}'`);
    }
  }
  const startedMs = clock.now();
  const started = new Date(startedMs).toISOString();
  const deadline = timeout_ms ? new Date(startedMs + timeout_ms).toISOString() : undefined;
  const ran = await new Promise<{ code: number; output: string; timed_out?: boolean }>((resolvePromise, rejectPromise) => {
    const stream = createWriteStream(log_file);
    const child = spawn(opts.shell ?? "bash", ["-c", command.command], {
      cwd: command.cwd ? resolve(opts.cwd, command.cwd) : opts.cwd,
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    });
    let text = "";
    let timed_out = false;
    const timer = timeout_ms
      ? setTimeout(() => {
          timed_out = true;
          child.kill("SIGKILL");
        }, timeout_ms)
      : undefined;
    const take = (chunk: Buffer) => {
      const part = chunk.toString("utf8");
      text += part;
      stream.write(part);
      opts.out?.(part);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      stream.end();
      rejectPromise(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timed_out) {
        const note = command.timeout_note ?? `\n[te] command timed out after ${command.timeout}\n`;
        text += note;
        stream.write(note);
      }
      stream.end(() => resolvePromise({ code: timed_out ? -1 : (code ?? -1), output: text, timed_out }));
    });
  });
  const output = maskSecretValues(ran.output, opts.secretValues ?? []);
  return {
    exit_code: ran.code,
    output,
    log_file,
    started,
    ...(deadline === undefined ? {} : { deadline }),
    ...(ran.timed_out === undefined ? {} : { timed_out: ran.timed_out }),
  };
}
