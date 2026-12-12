#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { arch, homedir, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

const fetch = globalThis.fetch;
const AbortSignal = globalThis.AbortSignal;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function npmInvocation(args) {
  let npmCli = process.env.npm_execpath;
  if (!npmCli?.endsWith("npm-cli.js")) {
    const found = spawnSync("which", [npm], { encoding: "utf8" });
    if (found.status === 0) {
      try {
        npmCli = join(dirname(realpathSync(found.stdout.trim())), "npm-cli.js");
      } catch {
        npmCli = "";
      }
    }
  }
  if (npmCli && existsSync(npmCli)) return { command: process.execPath, args: ["--single-threaded", npmCli, ...args] };
  return { command: npm, args };
}

function runNpm(args, opts = {}) {
  const invocation = npmInvocation(args);
  return run(invocation.command, invocation.args, opts);
}

function runNpmLogged(args, logPath, opts = {}) {
  const invocation = npmInvocation(args);
  return runLogged(invocation.command, invocation.args, logPath, opts);
}

function fail(message) {
  throw new Error(`package smoke: ${message}`);
}

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: opts.cwd ?? root,
    env: opts.env ?? process.env,
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
  });
  if (result.error) {
    fail(`${command} ${args.join(" ")} did not complete — ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(
      `${command} ${args.join(" ")} exited ${result.status}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function runLogged(command, args, logPath, opts = {}) {
  const out = openSync(logPath, "w");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: opts.cwd ?? root,
      env: opts.env ?? process.env,
      stdio: ["ignore", out, out],
    });
    let timedOut = false;
    let forceTimer;
    const finish = (error, log) => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      closeSync(out);
      if (error) rejectPromise(new Error(`package smoke: ${error}
${log.slice(-4_000)}`));
      else resolvePromise(log);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    }, opts.timeout ?? 120_000);
    child.on("error", (error) => {
      finish(`${command} ${args.join(" ")} did not complete — ${error.message}`, "");
    });
    child.on("close", (status) => {
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      if (timedOut) finish(`${command} ${args.join(" ")} timed out`, log);
      else if (status !== 0) finish(`${command} ${args.join(" ")} exited ${status}`, log);
      else finish(undefined, log);
    });
  });
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function fetchJson(url, token) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) fail(`${url} answered HTTP ${response.status}`);
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) fail(`${url} answered HTTP ${response.status}`);
  return response.text();
}

for (const required of [
  "dist/cli/main.js",
  "dist/daemon/main.js",
  "web/dist/app.js",
]) {
  assert(existsSync(join(root, required)), `${required} is missing — run npm run build first`);
}

const tmp = mkdtempSync(join(tmpdir(), "teamengage-package-smoke-"));
const installDir = join(tmp, "install");
const home = join(tmp, "home");
const teamengageHome = join(home, ".teamengage");
mkdirSync(installDir, { recursive: true });
mkdirSync(home, { recursive: true });

const isolatedEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  TEAMENGAGE_HOME: home,
  NPM_CONFIG_CACHE: process.env.TEAMENGAGE_SMOKE_NPM_CACHE ?? join(homedir(), ".npm"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
};
delete isolatedEnv.TE_SESSION;
delete isolatedEnv.TE_PORT;
delete isolatedEnv.TE_URL;

const demosStarted = [];
const keepTemp = process.env.TEAMENGAGE_SMOKE_KEEP === "1";
let report;

async function stopDemo(name, info) {
  try {
    process.kill(info.pid, "SIGTERM");
  } catch (error) {
    if (error?.code === "ESRCH") return;
    throw error;
  }
  for (let n = 0; n < 40; n++) {
    if (!pidAlive(info.pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail(`the ${name} demo daemon did not stop`);
}

async function openDemo(name, workspace) {
  const output = run(
    teBin,
    ["demo", name, "--reset"],
    { cwd: installDir, env: isolatedEnv, timeout: 90_000 },
  );
  const daemonFile = join(teamengageHome, "demo-homes", name, ".teamengage", "daemon.json");
  assert(existsSync(daemonFile), `${name} demo did not write ${daemonFile}
command output:
${output}`);
  const info = JSON.parse(readFileSync(daemonFile, "utf8"));
  demosStarted.push({ name, info });
  const match = output.match(/team page: (\S+)/);
  assert(match, `${name} demo did not print its team page link`);
  const html = await fetchText(match[1]);
  assert(html.includes("TeamEngage") && html.includes("/assets/app.js"), `${name} local board did not render the app shell`);
  const workspaces = await fetchJson(`http://127.0.0.1:${info.port}/api/workspaces`, info.token);
  assert(
    workspaces.workspaces?.length === 1 && workspaces.workspaces[0]?.name === workspace,
    `${name} demo serves ${JSON.stringify(workspaces.workspaces)} instead of only ${workspace}`,
  );
  return { info, output };
}

let teBin;
try {
  const packText = runNpm(["pack", "--json", "--pack-destination", tmp], {
    cwd: root,
    timeout: 120_000,
  });
  const packJson = packText.slice(packText.indexOf("["));
  const pack = JSON.parse(packJson)[0];
  const archive = join(tmp, pack.filename);
  assert(existsSync(archive), `npm pack did not create ${archive}`);
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");

  await runNpmLogged(
    [
      "install",
      "--prefix",
      installDir,
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      "--no-save",
      archive,
    ],
    join(tmp, "npm-install.log"),
    { cwd: installDir, env: isolatedEnv, timeout: 600_000 },
  );

  const packageDir = join(installDir, "node_modules", "teamengage");
  teBin = join(installDir, "node_modules", ".bin", process.platform === "win32" ? "te.cmd" : "te");
  for (const required of [
    "LICENSE",
    "demos/tasks/workspace.yaml",
    "demos/strategy/workspace.yaml",
    "demos/strategy/packs/strategy/pack.yaml",
    "web/decision-card.js",
    "skills/te-work/SKILL.md",
    "skills/te-review/SKILL.md",
  ]) {
    assert(existsSync(join(packageDir, required)), `installed archive omits ${required}`);
  }

  const version = run(teBin, ["--version"], { cwd: installDir, env: isolatedEnv }).trim();
  assert(version === pkg.version, `te --version printed ${version}, expected ${pkg.version}`);

  const demoList = run(teBin, ["demo", "--list"], { cwd: installDir, env: isolatedEnv });
  for (const demo of ["tasks", "strategy"]) {
    assert(new RegExp(`^${demo}( — |$)`, "m").test(demoList), `te demo --list omits ${demo}`);
  }

  const skills = run(teBin, ["skills", "--check"], { cwd: installDir, env: isolatedEnv });
  const bundledSkills = join(packageDir, "skills");
  assert(skills.includes(`skills source: ${bundledSkills}`), `te skills resolved a different source:\n${skills}`);

  const tasks = await openDemo("tasks", "demo_tasks");
  const taskItems = await fetchJson(`http://127.0.0.1:${tasks.info.port}/api/items`, tasks.info.token);
  assert(JSON.stringify(taskItems).includes("TD-0001"), "the tasks demo board has no TD-0001 task");

  const strategy = await openDemo("strategy", "demo_strategy");
  const strategyView = await fetchJson(
    `http://127.0.0.1:${strategy.info.port}/api/view/strategy`,
    strategy.info.token,
  );
  const strategyText = JSON.stringify(strategyView);
  assert(strategyText.includes("ST-0001"), "the strategy view omits the sample cycle ST-0001");
  assert(strategyText.includes("Fableline"), "the strategy view omits the sample company");

  report = {
    version,
    archive: pack.filename,
    sha256,
    platform: `${platform()} ${arch()}, Node ${process.version}`,
    install: `npm install --prefix ${shellQuote(installDir)} --ignore-scripts --prefer-offline --no-audit --no-fund --no-save ${shellQuote(archive)}`,
    remove: `rm -rf ${shellQuote(installDir)} ${shellQuote(home)}`,
  };
} finally {
  const stopErrors = [];
  for (const demo of [...demosStarted].reverse()) {
    try {
      await stopDemo(demo.name, demo.info);
    } catch (error) {
      stopErrors.push(error);
    }
  }
  if (stopErrors.length) {
    console.error(`package smoke: keeping ${tmp} because a demo daemon did not stop`);
    for (const error of stopErrors) console.error(error.message);
    process.exitCode = 1;
  } else if (keepTemp) {
    console.error(`package smoke: keeping ${tmp}`);
  } else {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (report) {
  console.log("package smoke PASS");
  console.log(`version: ${report.version}`);
  console.log(`archive: ${report.archive}`);
  console.log(`sha256: ${report.sha256}`);
  console.log(`tested platform: ${report.platform}`);
  console.log(`install command used: ${report.install}`);
  console.log(`removal command: ${report.remove}`);
}
