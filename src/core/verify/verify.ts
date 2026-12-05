import { execStep } from "../ops/runner.js";
import { git, isRepo, revParse } from "../../resources/git/git.js";
import type { Check } from "../model/item.js";
import type { PlaybookStep } from "../ops/playbook.js";

/**
 * TE-0608 / RL4: the extra fields a rule-carried check adds on top of
 * Check — `changed_only` exports TE_BASE (the merge base of the item
 * branch) to the script, and `rule_id`/`rule_text` name the enforcing
 * rule so a failure prints it before the script output.
 */
export interface RuleCheckFields {
  changed_only?: boolean;
  rule_id?: string;
  rule_text?: string;
}

/** A check runChecks accepts — an item Check plus the RL4 rule fields. */
export type RunnableCheck = Check & RuleCheckFields;

/**
 * `te verify` — run an item's ## Checks in the worktree of each repo
 * (GL-0357). Reuses the ops step runner for the bash spawn, timeout kill
 * and secret masking; prints nothing itself. The result list is what the
 * CLI prints; GL-0358 stores it back on the item.
 */

export interface CheckRun {
  name: string;
  repo?: string;
  /** directory the check ran in (worktree when the item is claimed here) */
  dir: string;
  /** HEAD commit of dir, "" when not a git repo */
  commit: string;
  exit_code?: number;
  expect_exit: number;
  passed: boolean;
  timed_out?: boolean;
  /** set when the check could not run at all (no run, unknown repo) */
  error?: string;
  log_file?: string;
  /** full output, masked for secret values — a failed rule check's
   *  output starts with `rule <id> — <text>` (TE-0608 / RL4) */
  output: string;
  /** TE-0608 / RL4: the enforcing rule's id/text on a rule-carried check */
  rule_id?: string;
  rule_text?: string;
}

const SECRET_NAME = /(secret|token|pass|pwd|credential|api_key|private_key|_key$)/i;

/**
 * Env names whose values are masked in check output — secret-looking names
 * only, and only values long enough to be a real secret (masking a short
 * value like "1" would corrupt unrelated output).
 */
export function secretEnvNames(env: Record<string, string | undefined> = process.env): string[] {
  return Object.keys(env).filter((k) => SECRET_NAME.test(k) && (env[k]?.length ?? 0) >= 6);
}

export interface RunChecksOptions {
  item_id: string;
  checks: RunnableCheck[];
  /** resource name → run directory (claim worktree or resource base) */
  dirs: Record<string, string>;
  /** run dir for a check with no repo — the first target's dir or the ws root */
  default_dir: string;
  logsDir: string;
  env?: Record<string, string | undefined>;
  bash?: string;
  /**
   * TE-0608 / RL4: repo name → base ref, tried first when a
   * `changed_only` check computes its merge base — a workspace
   * `repos:`/resource branch the item branch forks from.
   */
  base_refs?: Record<string, string>;
}

export async function runChecks(opts: RunChecksOptions): Promise<CheckRun[]> {
  const results: CheckRun[] = [];
  const playbook = { secret_env: secretEnvNames(opts.env ?? process.env) };
  const job = { id: `verify-${opts.item_id}`, params: {} };
  for (const check of opts.checks) {
    const expect_exit = check.expect_exit ?? 0;
    const base: CheckRun = {
      name: check.name,
      repo: check.repo,
      dir: "",
      commit: "",
      expect_exit,
      passed: false,
      output: "",
    };
    const dir = check.repo ? opts.dirs[check.repo] : opts.default_dir;
    if (!check.run) {
      results.push({ ...base, dir: dir ?? "", error: "no run command" });
      continue;
    }
    if (!dir) {
      results.push({
        ...base,
        error: check.repo ? `unknown repo '${check.repo}'` : "no run directory",
      });
      continue;
    }
    base.dir = dir;
    base.commit = (await isRepo(dir)) ? await revParse(dir, "HEAD").catch(() => "") : "";
    base.rule_id = check.rule_id;
    base.rule_text = check.rule_text;
    // TE-0608 / RL4: changed_only exports TE_BASE — the merge base of the
    // item branch against its base ref — so the script checks only the
    // files the branch changed.
    let stepEnv = opts.env;
    if (check.changed_only === true) {
      const mergeBase = base.commit
        ? await ruleCheckMergeBase(dir, check.repo, opts.base_refs)
        : undefined;
      if (mergeBase === undefined) {
        results.push({
          ...base,
          error: base.commit
            ? "changed_only: no merge base with the base branch"
            : "changed_only: not a git repo",
        });
        continue;
      }
      stepEnv = { ...(opts.env ?? {}), TE_BASE: mergeBase };
    }
    const step: PlaybookStep = {
      id: check.name.replace(/[^A-Za-z0-9._-]+/g, "-"),
      kind: "check",
      run: check.run,
      expect_exit,
      timeout: check.timeout ? `${check.timeout}s` : "10m",
      on_fail: "fail",
      optional: false,
    };
    const ran = await execStep(step, job, {
      playbook,
      cwd: dir,
      env: stepEnv,
      logsDir: opts.logsDir,
      bash: opts.bash,
    });
    const passed = !ran.timed_out && ran.exit_code === expect_exit;
    // RL4: a failed rule check's output starts with the rule id and text.
    const output =
      !passed && check.rule_id !== undefined
        ? `rule ${check.rule_id} — ${check.rule_text ?? ""}\n${ran.output}`
        : ran.output;
    results.push({
      ...base,
      exit_code: ran.exit_code,
      timed_out: ran.timed_out,
      log_file: ran.log_file,
      output,
      passed,
    });
  }
  return results;
}

/**
 * The merge base a `changed_only` check diffs against (TE-0608 / RL4):
 * the item's repo base ref first, then origin/HEAD, then master/main —
 * the first ref that resolves in `dir`.
 */
async function ruleCheckMergeBase(
  dir: string,
  repo: string | undefined,
  baseRefs: Record<string, string> | undefined,
): Promise<string | undefined> {
  const candidates = [
    ...new Set(
      [repo ? baseRefs?.[repo] : undefined, "origin/HEAD", "master", "main"].filter(
        (c): c is string => typeof c === "string" && c.length > 0,
      ),
    ),
  ];
  for (const candidate of candidates) {
    const ok = await revParse(dir, `${candidate}^{commit}`).then(
      () => true,
      () => false,
    );
    if (!ok) continue;
    try {
      const base = (await git(dir, ["merge-base", "HEAD", candidate])).trim();
      if (base) return base;
    } catch {
      // this base ref does not share history — try the next one
    }
  }
  return undefined;
}
