import { createHash } from "node:crypto";
import { printUsage } from "../usage.js";
import { join } from "node:path";
import { daemonApi } from "../client.js";
import { resolveRepoDirs, resolveWorkspace, teHome } from "../../core/config/config.js";
import { runChecks, type CheckRun, type RunnableCheck } from "../../core/verify/verify.js";

/**
 * `te verify <ID>` (GL-0357 + GL-0358): run the item's ## Checks — each
 * under bash in the claim worktree of its repo (or the resource base when
 * the item is not claimed here), with its timeout. Prints name / exit code
 * / pass or not / HEAD commit per check; secret-looking env values are
 * masked. Posts one result per check to the daemon, which stores them on
 * the item (`--session` or TE_SESSION names the posting agent session).
 */

interface BriefItem {
  meta: { id: string; targets: string[] };
  claim?: { machine?: string; dead?: boolean; paths?: Record<string, string> } | null;
}
interface Brief {
  item: BriefItem;
  checks?: RunnableCheck[];
  /** TE-0396 / K-f: checks a waiver keeps off the item — shown, never run */
  checks_waived?: { name: string; source: string; title?: string; reason?: string }[];
  targets?: { resource: string; path?: string }[];
}

const api = <T>(method: string, path: string, body: unknown, home?: string) =>
  daemonApi(method, path, body, home) as Promise<T>;

const fmt = (r: CheckRun): string => {
  const at = r.commit ? ` @${r.commit.slice(0, 10)}` : "";
  if (r.error) return `${r.name}: not run — ${r.error}`;
  if (r.timed_out) return `${r.name}: timeout${at}`;
  if (r.passed) return `${r.name}: passed (exit ${r.exit_code})${at}`;
  return `${r.name}: not passed (exit ${r.exit_code}, want ${r.expect_exit})${at}`;
};

export async function verifyCmd(args: string[], home?: string): Promise<number> {
  const json = args.includes("--json");
  const id = args[0]?.toUpperCase();
  if (!id || id.startsWith("--")) {
    printUsage("usage: te verify <ID> [--ws w] [--json]");
    return 4;
  }
  const wsi = args.indexOf("--ws");
  const ws = wsi === -1 ? "" : `?ws=${encodeURIComponent(args[wsi + 1])}`;
  const si = args.indexOf("--session");
  const session = si === -1 ? process.env.TE_SESSION : args[si + 1];
  try {
    const brief = await api<Brief>("GET", `/api/items/${id}${ws}`, undefined, home);
    const checks = brief.checks ?? [];
    const waived = brief.checks_waived ?? [];
    if (checks.length === 0) {
      if (json) return console.log(JSON.stringify({ item: id, checks: [], waived }, null, 2)), 0;
      for (const w of waived) console.log(`${w.name}: waived — ${w.reason ?? "no reason"}`);
      console.log(`${id}: no checks`);
      return 0;
    }
    const wsc = await api<{ root: string; machine: string }>(
      "GET", `/api/workspace${ws}`, undefined, home,
    );
    const lw = resolveWorkspace(wsc.root, { home });
    // repo name → run dir: resources, then the repos: globs and the root —
    // the same names history and evidence resolve (DE-0244) — overridden by
    // the claim worktree only when the claim is live and on THIS machine —
    // a foreign claim's paths do not exist here
    const dirs: Record<string, string> = {};
    for (const [name, r] of lw.resources) if (r.path) dirs[name] = r.path;
    const repoDirs = resolveRepoDirs(lw);
    for (const [n, p] of repoDirs) dirs[n] ??= p;
    // TE-0608 / RL4: the base ref each repo's changed_only check merges
    // against — a git resource's declared base, main for repos:-only names
    const baseRefs: Record<string, string> = {};
    for (const [name, r] of lw.resources) {
      if (r.config.kind === "git") baseRefs[name] = r.config.base;
    }
    for (const n of repoDirs.keys()) baseRefs[n] ??= "main";
    const claim = brief.item.claim;
    if (claim && !claim.dead && claim.machine === wsc.machine) {
      for (const [r, p] of Object.entries(claim.paths ?? {})) if (p) dirs[r] = p;
    }
    const first = brief.targets?.[0]?.resource;
    const default_dir = (first && dirs[first]) || wsc.root;
    const results = await runChecks({
      item_id: id,
      checks,
      dirs,
      default_dir,
      logsDir: join(teHome(home), "verify-logs"),
      base_refs: baseRefs,
    });
    // post one result per check — a check that could not run posts nothing
    const posted: string[] = [];
    for (const r of results) {
      if (r.error) continue;
      try {
        await api("POST", `/api/items/${id}/verify${ws}`, {
          check: r.name,
          exit_code: r.exit_code,
          passed: r.passed,
          commit: r.commit || undefined,
          output_tail: r.output,
          output_sha256: createHash("sha256").update(r.output).digest("hex"),
          session,
        }, home);
        posted.push(r.name);
      } catch (e) {
        r.error = `post failed: ${(e as Error).message}`;
      }
    }
    if (json) return console.log(JSON.stringify({ item: id, results, waived }, null, 2)), results.every((r) => r.passed) ? 0 : 1;
    for (const r of results) console.log(fmt(r));
    // TE-0608 / RL4: a failed rule check prints the rule id and text
    // before its script output
    for (const r of results) {
      if (r.passed || r.rule_id === undefined || r.error) continue;
      console.log(`rule ${r.rule_id} — ${r.rule_text ?? ""}`);
      const tail = r.output.replace(/\n+$/, "").split("\n").slice(-20);
      // the header already leads short outputs — do not print it twice
      if (tail[0]?.startsWith(`rule ${r.rule_id}`)) tail.shift();
      for (const line of tail) console.log(line);
    }
    for (const w of waived) console.log(`${w.name}: waived — ${w.reason ?? "no reason"}`);
    const failed = results.filter((r) => !r.passed).length;
    console.log(`${id}: ${results.length - failed}/${results.length} checks passed`);
    if (posted.length) console.log(`posted ${posted.length} result(s)`);
    return failed === 0 ? 0 : 1;
  } catch (e) {
    console.log(`verify ${id} failed: ${(e as Error).message}`);
    return 4;
  }
}
