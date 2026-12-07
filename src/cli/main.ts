#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { teHome } from "../core/config/config.js";
import { initCmd } from "./commands/init.js";
import { guardCmd, hooksCmd } from "./commands/guard.js";
import { skillsCmd } from "./commands/skills.js";
import { devinScopeCmd } from "./commands/devin-scope.js";
import { domainsCmd, domainCmd, tagCmd } from "./commands/domains.js";
import { agentsMdText, TEMPLATE_EXAMPLE } from "../core/files/template.js";
import { agentsMdCheckCmd, agentsMdGlobalCmd } from "./commands/agents-md.js";
import {
  lsCmd,
  ideasCmd,
  showCmd,
  graphCmd,
  historyCmd,
  whyCmd,
  searchCmd,
  glossaryCmd,
  nowCmd,
  validateCmd,
  statusCmd,
  syncCmd,
} from "./commands/read.js";
import { originBackfillCmd } from "./commands/backfill.js";
import { importCmd } from "./commands/import.js";
import { artifactsCmd } from "./commands/artifacts.js";
import { discussCmd } from "./commands/discuss.js";
import { runCmd, waitCmd } from "./commands/run.js";
import { restartCmd } from "./commands/restart.js";
import { opsCmd } from "./commands/ops.js";
import { appsCmd } from "./commands/apps.js";
import { verifyCmd } from "./commands/verify.js";
import { metricsCmd } from "./commands/metrics.js";
import { visionCmd } from "./commands/vision.js";
import { dispatchCmd } from "./commands/dispatch.js";
import { mandateCmd } from "./commands/mandate.js";
import { scheduleCmd } from "./commands/schedule.js";
import { demoCmd } from "./commands/demo.js";
import { foldersCmd } from "./commands/folders.js";

// the schedule command word is the pack type's spelling — pack data,
// so it rides an object key like every other pack-flavoured wire word
const SCHEDULE_CMD = Object.keys({ schedule: 0 })[0];
import { discoverCmd } from "./commands/discover.js";
import { digestCmd } from "./commands/digest.js";
import { pruneCmd } from "./commands/prune.js";
import { adviseCmd } from "./commands/advise.js";
import { memoryCmd } from "./commands/memory.js";
import { machinesCmd, envCmd, ENV_COMMAND } from "./commands/machines.js";
import { HOLD_ACTION, DRAFT_STATUS, DONE_STATUS, FEATURE_TYPE } from "./pack.js";
import {
  approveCmd,
  acceptCmd,
  humanClaimCmd,
  answerCmd,
  rejectCmd,
  dropCmd,
  undropCmd,
  unflagCmd,
  depsCmd,
  relateCmd,
  foundByCmd,
  holdCmd,
  delayCmd,
  remindCmd,
  snoozeCmd,
  dismissCmd,
  archiveCmd,
  keyCmd,
  deleteCmd,
  unarchiveCmd,
  starCmd,
  unstarCmd,
  unholdCmd,
  tierCmd,
  draftCmd,
  doneCmd,
  releaseCmd,
  rollbackCmd,
  renumberCmd,
  reparentCmd,
  featureCmd,
  attachCmd,
  detachCmd,
  tellCmd,
  supersedeCmd,
} from "./commands/actions.js";

function version(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

// help on a tty, like droneengage_studio's sim/ctl help: command green,
// <params>/[flags] yellow, description white; plain off a tty / NO_COLOR
const PARAM_RX = /<[^>]*>|\[[^\]]*\]|\.\.\.|--\S+/g;
const printUsage = (doc: string) => {
  if (!process.stdout.isTTY || process.env.NO_COLOR) {
    process.stdout.write(doc);
    return;
  }
  const [green, yellow, white, reset] = ["\x1b[32m", "\x1b[33m", "\x1b[37m", "\x1b[0m"];
  const out = doc.split("\n").map((line) => {
    // "usage: <cmd>" — the label white, the command like a usage row
    const mu = /^(usage:\s+)(.*)$/.exec(line);
    if (mu)
      return `${white}${mu[1]}${reset}${green}${mu[2].replace(PARAM_RX, `${yellow}$&${green}`)}${reset}`;
    // a usage row is "  <cmd><2+ spaces><description>"
    const m = /^( {2}\S.*?)(?:( {2,})(\S.*))?$/.exec(line);
    if (!m) return line.trim() ? `${white}${line}${reset}` : line;
    const [, cmd, pad, desc] = m;
    // flag rows (-x, --x) and `default:` lines are params — yellow
    if (cmd.trimStart().startsWith("-") || (desc ?? "").startsWith("default:")) {
      return `${yellow}${cmd}${reset}${desc ? `${pad}${white}${desc}${reset}` : ""}`;
    }
    return `${green}${cmd.replace(PARAM_RX, `${yellow}$&${green}`)}${reset}${desc ? `${pad}${white}${desc}${reset}` : ""}`;
  });
  process.stdout.write(out.join("\n"));
};

const USAGE = `te — TeamEngage: you plan and decide, your AI agents do the work

the loop
  te run                 start agents on ready tasks; stops when only you can move things
  te wait --notify       block until something needs you (a question, a review)
  te status              what needs you now
  te advise              the advice an agent wrote on each thing that waits for you
  te approve <ID>        a draft may be worked
  te answer <ID> <text>  answer an agent's question
  te accept <ID>         take the work (merges its branch)
  te reject <ID> [why]   send it back to the holder (--release: free the claim → ready)

workspaces
  --ws <name>            pick the workspace — required once more than one is registered;
                         the error names the registered workspaces when it is missing

two machines (home ↔ work)
  te sync                pull + push the plans and the code
  te sync --leave        before you go: hand this machine's tasks over, then sync
  te sync --dry-run      what it would pull and push

look around
  te ls [--status s]     te show <ID>     te ui (the board)
  te vision              every feature's quality + the graph's missing links

set up
  te init --overlay --root <task folder> [--repos '../*']
  te import <folder> [--ws <name>] --apply
  te hooks --install              te skills --install
  te devin-scope --install        Write() grants so spawned devin agents can write the repos
  ~/.teamengage/machine.yaml      which agents te run starts (te run --help)
  te restart             restart the daemon (systemd unit, or kill + respawn); rebuilds a stale web/dist, --build forces it
  te demo --list         list the demos; te demo <name> [--reset] [--port n] starts one in a throwaway workspace

te help all — every command (hold, drop, archive, deps, tier, rollback, …)
`;

const USAGE_ALL = `te — every command

  init [--plans <path>] [--name <n>] [--prefix <P>] [--root <dir>] [--overlay] [--repos <globs>]
                   create a workspace (.teamengage plans repo)
  run [--watch] [--max n] [--dry-run]   start this machine's agents on ready tasks
  wait [--notify] [--any] [--timeout d]  block until something new needs you
  sync [--leave] [--dry-run] [-m msg] [--status]   plans + code to/from your other machines
  ops list|targets|jobs|probe|watch|start|exec|status|note|approve|abort|resume|rollback [--ws w] [--json]
                   playbook jobs — exec runs the steps, posts results (exit 0/1/2/3)
  demo --list | demo <name> [--reset] [--port n]   start a demo in a throwaway workspace under ~/.teamengage/demos
  apps matrix <app> | apps diff <app> <machine-a> <machine-b> [--ws w] [--json]
                   install facts for one app on every machine, or the differing facts on two
  ideas [--state draft|ready|done|dropped] [--json]  table: id, title, state, done, total
  folders list|mkdir|rename|mv|rm …   folder trees and filing (TE-0527)
  ls [--status s] [--state s] [--type t] [--project p] [--domain d] [--text t] [--q words]
                   [--claimed|--unclaimed] [--held-by name] [--ready|--blocked] [--starred]
                   [--resource name] [--archived[=all]] [--json]
  show <ID> [--json]
  now [--minutes N] [--energy low] [--json]   the human next-pick — one item and the reason
  graph [--root <ID>] [--depth n]
  history <path> [--repo <name>] [--limit N] [--json]   the finished items that changed a path
  why <ID|#domain|D-NNNN> [field|record] [--json]   who wrote a value, when, on what basis
  search <words…> [--domain d] [--limit N] [--json]   deep search over finished work, decisions, lessons
  glossary [word] [--json]   one sentence per tool word the UI shows
  validate [--json]
  verify <ID> [--ws w] [--json]               run the item's ## Checks and print pass/fail per check
  status [--json]
  metrics [--plan <ID>] [--json]  scorecards derived from the event log
  digest [--since 24h]            finished / stuck / waits-for-you since your last action
  prune [(<ID> | --plan <ID> | --older <dur>)] [--apply] [--json]
                   move mechanical done-item records to the archive (dry run unless --apply)
  advise [--run] [--ws w]         the daily advice — what to accept, approve, drop, answer; --run starts the advisor agent
  memory list|show|approve|drop|edit|retire|import [args] [--ws w] [--json]
                   the memory records — lessons, preferences, facts, rules;
                   memory import reads agent memory files into the pending queue (te memory help)
  vision [--json]                 every feature's quality + the graph's missing links (read-only)
  dispatch on|off|set|status|pause|resume|block|unblock|push|unpush|reset|stop
                   [--max n] [--filter expr] [--kill] [--now] [--release] [--ws w]
                   the daemon's agent launcher; dispatch --help explains the forced levers
  mandate list|show|propose|confirm|pause|resume|end|ack
                   M-NNNN records — scoped powers an agent may use on seat actions once the human confirms
  schedule new|list|pause         recurring work — the daemon spawns a fresh item each cadence (TE-0460)
  discover [--ws w]               reattach orphaned agent processes after a restart (TE-0219)
  approve | accept | claim | release <ID> [note]
  answer <ID> <text>
  tell <ID> [--urgent|--normal] <text>   send a message to the item's holder (urgent by default on stop/pause/halt)
  supersede <id> --line "old" --correct "new" [--stream s] [--reason r]
                   append a correction to a record stream (TE-0388)
  reject | drop <ID> [reason]     (reject --release: claim freed → ready for another agent)
  undrop <ID>         restore a dropped item back to draft
  unflag <ID>         dismiss an agent's drop flag — the item stays
  deps <ID> [REF…|--off]   replace an item's depends_on (--off clears)
  origin-backfill [--apply] [--keep IDs] move old origin links from depends_on to found_by (dry run unless --apply; human only)
  found-by <ID> [REF…|--off] set where the problem was found — reference only, no ordering
  relate <ID> [REF…|--off] replace an item's relates — loose refs like source ideas
  hold <ID> [reason]  park a draft/ready item (agents can't see or claim it)
  delay <ID> <when>|--clear   hold until an ISO datetime or +period (+2h, +1d); clear resumes it — a re-hold with a past ready_at fires at once, so delay again for a new time
  remind <ID> [<ID>...] <when> [--note <text>]   pin a reminder on one or more items (ISO datetime or +period)
  snooze <ID> <period>  move a reminder forward from now
  dismiss <ID>          clear a reminder date and note
  unhold <ID>         release a hold → ready
  tier <ID> <t> [--reset]  model tier needed: light|standard|heavy|any; --reset zeroes attempts
  key <ID> [--review|--off]   key task: dependents wait for its acceptance
  archive <ID> [reason] / unarchive <ID>   hide / restore an item (status kept)
  star <ID> [yellow|red|green|blue] / unstar <ID>   bookmark an item (board ★)
  delete <ID> [reason] --yes   remove from tracking; task file stays (untagged, ignored)
  draft <ID> [reason] send a ready, held or done item back to draft
  done <ID> [note]    mark done from any status (no review, no merge)
  renumber <OLD> <NEW>
  reparent <ID> <PARENT|--off>   set or clear an item's parent epic (plan membership)
  feature <EPIC> <FEATURE|--off>   an existing epic names the feature it delivers
  rollback <ID> [--yes]  restore claim snapshots onto live targets
  import <folder|file> [--project p] [--type t] [--dry-run|--apply] [--ws w] [--json]
                   import Markdown task files (--type idea for a source doc; dry run unless --apply)
  attach <ID> <file> --caption "…" [--domain x]… [--sensitive]
             add a file to the item's ## Artifacts (copied to .artifacts/)
  detach <ID> <path>   remove an artifact line — the file stays
  artifacts import [--apply]   attach loose .artifacts/ files by name prefix
             (<prefix><digits>-<name> → <PREFIX>-<digits>; dry run without --apply)
  discuss save <file> --title <t> [--project p] [--summary s] [--redact|--sensitive]
             save a chat as a discussion (JSONL → Markdown; secret-scanned)
  mcp        stdio MCP shim (auto-starts the daemon)
             mcp --human            the human seat: dispatch levers, status, answer (teamengage-human)
             mcp --print-config <profile>   print the IDE mcpServers block for a profile
  agents-md [--global [--install]|--check] [--ws <name>]
             print the short agent protocol snippet; --global prints the IDE
             global-rules pointer, --global --install writes it, --check reports stale copies
  template   print the standard task-file template
  domains [suggest [--apply] | untagged]   list domains / keyword suggestions / untagged items
  domain add|rename|rm …           manage the domain list (rename onto an existing one merges)
  tag <ID> name… [-name…]          add / remove domains on an item
  hooks [--install|--uninstall] [--settings <file>]
             Claude Code guard hooks (default ~/.claude/settings.json)
  devin-scope [--install|--uninstall|--check] [--ws <name>]
             Write() grants in <tasks>/.devin/config.local.json — without them a
             spawned 'devin -p' agent cannot write outside the task folder and
             its scope request is rejected unanswered (print mode)
  skills [--install|--uninstall|--check] [--dir <path>] [--src <dir>] [--ws <name>]
             link skills/te-* into the agent skill dirs (link, never copy —
             copies go stale and teach agents an outdated protocol); --ws links
             a workspace's pack skills into its project-level skill dirs
  guard      hook handler (reads hook JSON on stdin; TE_GUARD=off disables)
  daemon     run the daemon in the foreground
  restart    restart the daemon (systemd unit if installed, else kill + respawn)
             rebuilds web/dist first when web sources are newer than the bundle; --build forces a rebuild
             systemd service (Linux): npm run autorun (install) | npm run restart | scripts/service.sh stop|status
  machines list|show|graph|probe|note|trans|rename   the machine registry + env reach edges
  env [show|use|test|live]  which deployment env the CLI and the MCP shim target
  ui         print + open the board URL

options:
  --ws <name>  pick a workspace when several are registered
  --json       machine-readable output
  --version    print version
`;

/**
 * `te env test` / `te env live` — print the shell exports that point the CLI
 * and the MCP shim at the test deployment (TEAMENGAGE_HOME + TE_PORT) or back
 * at the real one. Usage: `eval "$(te env test)"`. The test deployment itself
 * is installed by `scripts/service.sh install --env test`.
 */
const TEST_ENV = { home: ".teamengage-test", port: 4848 };
function envSwitchCmd(which: "test" | "live"): number {
  if (which === "live") {
    process.stdout.write("unset TEAMENGAGE_HOME\nunset TE_PORT\n");
    return 0;
  }
  const installed = existsSync(join(teHome(join(homedir(), TEST_ENV.home)), "daemon.json"));
  process.stdout.write(
    `export TEAMENGAGE_HOME="$HOME/${TEST_ENV.home}"\nexport TE_PORT="${TEST_ENV.port}"\n` +
      `# te and the MCP shim now talk to the test daemon — back to the real one: eval "$(te env live)"\n` +
      (installed ? "" : `# not installed yet — run scripts/service.sh install --env test\n`),
  );
  return 0;
}

// `te … | head` closes stdout early — that's not an error, just stop quietly
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

async function main(argv: string[]): Promise<number> {
  const args = argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    console.log(version());
    return 0;
  }
  if (
    args.length === 0 ||
    ((args.includes("--help") || args.includes("-h")) && args[0] !== "run")
  ) {
    printUsage(USAGE);
    return 0;
  }
  const [cmd, ...rest] = args;
  if (cmd === "help") {
    printUsage(rest[0] === "all" ? USAGE_ALL : USAGE);
    return 0;
  }
  const home = process.env.TEAMENGAGE_HOME;
  switch (cmd) {
    case "init":
      return initCmd(rest, home);
    case "ls":
      return lsCmd(rest, home);
    case "ideas":
      return ideasCmd(rest, home);
    case "folders":
      return foldersCmd(rest, home);
    case "show":
      return showCmd(rest, home);
    case "now":
      return nowCmd(rest, home);
    case "graph":
      return graphCmd(rest, home);
    case "history":
      return historyCmd(rest, home);
    case "why":
      return whyCmd(rest, home);
    case "search":
      return searchCmd(rest, home);
    case "glossary":
      return glossaryCmd(rest, home);
    case "validate":
      return validateCmd(rest, home);
    case "status":
      return statusCmd(rest, home);
    case "metrics":
      return metricsCmd(rest, home);
    case "digest":
      return digestCmd(rest, home);
    case "prune":
      return pruneCmd(rest, home);
    case "advise":
      return adviseCmd(rest, home);
    case "memory":
      return memoryCmd(rest, home);
    case "vision":
      return visionCmd(rest, home);
    case "dispatch":
      return dispatchCmd(rest, home);
    case "mandate":
      return mandateCmd(rest, home);
    case "discover":
      return discoverCmd(rest, home);
    case SCHEDULE_CMD:
      return scheduleCmd(rest, home);
    case "sync":
      return syncCmd(rest, home);
    case "ops":
      return opsCmd(rest, home);
    case "demo":
      return demoCmd(rest, home);
    case "apps":
      return appsCmd(rest, home);
    case "verify":
      return verifyCmd(rest, home);
    case "machines":
      return machinesCmd(rest, home);
    case ENV_COMMAND:
      // `te env test` / `te env live` select which daemon the CLI and the MCP
      // shim talk to; the deployment envs (machines registry) keep `use`.
      if (rest[0] === "test" || rest[0] === "live") return envSwitchCmd(rest[0]);
      return envCmd(rest, home);
    case "approve":
      return approveCmd(rest, home);
    case "answer":
      return answerCmd(rest, home);
    case "tell":
      return tellCmd(rest, home);
    case "supersede":
      return supersedeCmd(rest, home);
    case "accept":
      return acceptCmd(rest, home);
    case "reject":
      return rejectCmd(rest, home);
    case "drop":
      return dropCmd(rest, home);
    case "undrop":
      return undropCmd(rest, home);
    case "unflag":
      return unflagCmd(rest, home);
    case "deps":
      return depsCmd(rest, home);
    case "origin-backfill":
      return originBackfillCmd(rest, home);
    case "found-by":
      return foundByCmd(rest, home);
    case "relate":
      return relateCmd(rest, home);
    case HOLD_ACTION:
      return holdCmd(rest, home);
    case "delay":
      return delayCmd(rest, home);
    case "remind":
      return remindCmd(rest, home);
    case "snooze":
      return snoozeCmd(rest, home);
    case "dismiss":
      return dismissCmd(rest, home);
    case "archive":
      return archiveCmd(rest, home);
    case "key":
      return keyCmd(rest, home);
    case "delete":
      return deleteCmd(rest, home);
    case "unarchive":
      return unarchiveCmd(rest, home);
    case "star":
      return starCmd(rest, home);
    case "unstar":
      return unstarCmd(rest, home);
    case "unhold":
      return unholdCmd(rest, home);
    case "tier":
      return tierCmd(rest, home);
    case DRAFT_STATUS:
      return draftCmd(rest, home);
    case DONE_STATUS:
      return doneCmd(rest, home);
    case "claim":
      return humanClaimCmd(rest, home);
    case "release":
      return releaseCmd(rest, home);
    case "rollback":
      return rollbackCmd(rest, home);
    case "renumber":
      return renumberCmd(rest, home);
    case "reparent":
      return reparentCmd(rest, home);
    case FEATURE_TYPE:
      return featureCmd(rest, home);
    case "attach":
      return attachCmd(rest, home);
    case "detach":
      return detachCmd(rest, home);
    case "import":
      return importCmd(rest, home);
    case "artifacts":
      return artifactsCmd(rest, home);
    case "discuss":
      return discussCmd(rest, home);
    case "run":
      return runCmd(rest, home);
    case "wait":
      return waitCmd(rest, home);
    case "restart":
      return restartCmd(rest, home);
    case "mcp": {
      const { runShim } = await import("../mcp/shim/shim.js");
      await runShim(home);
      return 0;
    }
    case "daemon": {
      const { spawnSync } = await import("node:child_process");
      const here = dirname(fileURLToPath(import.meta.url));
      const r = spawnSync(process.execPath, [join(here, "..", "daemon", "main.js")], {
        stdio: "inherit",
        windowsHide: true,
      });
      return r.status ?? 1;
    }
    case "domains":
      return domainsCmd(rest, home);
    case "domain":
      return domainCmd(rest, home);
    case "tag":
      return tagCmd(rest, home);
    case "guard":
      return guardCmd(rest, home);
    case "hooks":
      return hooksCmd(rest);
    case "skills":
      return skillsCmd(rest, home);
    case "devin-scope":
      return devinScopeCmd(rest, home);
    case "template":
      process.stdout.write(TEMPLATE_EXAMPLE);
      return 0;
    case "agents-md": {
      if (rest.includes("--global")) return agentsMdGlobalCmd(rest, home);
      if (rest.includes("--check")) return agentsMdCheckCmd(rest, home);
      // the snippet names the daemon's real port — the bound port when a
      // daemon answers, else the port the auto-started daemon binds
      const { ensureDaemon } = await import("./client.js");
      const { port } = await ensureDaemon(home);
      process.stdout.write(agentsMdText(`http://127.0.0.1:${port}`));
      return 0;
    }
    case "ui": {
      const { ensureDaemon } = await import("./client.js");
      const { port, token } = await ensureDaemon(home);
      const url = `http://127.0.0.1:${port}/ui?token=${token}`;
      process.stdout.write(`${url}\n`);
      const { spawn } = await import("node:child_process");
      // xdg-open is Linux-only; on Windows `start` is a cmd builtin
      const open =
        process.platform === "win32"
          ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
          : spawn("xdg-open", [url], { detached: true, stdio: "ignore", windowsHide: true });
      open.on("error", () => {}).unref();
      return 0;
    }
    default:
      process.stderr.write(`te: unknown command '${cmd}'\n`);
      process.stdout.write(USAGE);
      return 2;
  }
}

main(process.argv).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`te: ${(e as Error).message}\n`);
    process.exitCode = 1;
  },
);
