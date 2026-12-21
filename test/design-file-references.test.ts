import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveRepoDir, resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime, DaemonCtx } from "../src/daemon/server/context.js";
import { briefReply } from "../src/mcp/tools/read.js";
import {
  fileReferencesOf,
  loadPack,
  taskFolderOf,
  validatePack,
  type Pack,
} from "../src/core/pack/load.js";
import { validate } from "../src/core/validate/validate.js";

/**
 * TE-0849 — declared `file_ref` fields: a pack document field names
 * authoritative design files (schema.sql, openapi.yaml) by locator
 * only. `<path>` resolves under the field's declared root (`repo` =
 * the checkout the `repo_field` names, `workspace` = the task-folder
 * root); `<path>@<root>` qualifies another root — `workspace`, `repo`
 * or a repo name. Validation distinguishes missing (the root resolved,
 * the file is absent), unavailable (the repo has no checkout here —
 * never a false missing), undecided (no resolvable root — not
 * verified) and outside (the path escapes its root — content is never
 * exposed). The brief prints the locator and its state, never content.
 * Fixture: overlay workspace, `packs: [teamengage, apps]`, one repo
 * (`repoa`) and five Apps covering every state.
 */

let home: string;
let root: string;
let plans: string;
let ops: WorkspaceOps;
let ws: ReturnType<typeof resolveWorkspace>;

const APPS_PACK_PATH = join(process.cwd(), "src", "packs", "apps", "pack.yaml");

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function appDoc(id: string, repo: string | undefined, files: string[]): string {
  const repoLine = repo === undefined ? "" : `repo: ${repo}\n`;
  const list = files.map((f) => `  - ${f}`).join("\n");
  return (
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\n${repoLine}` +
    `design_files:\n${list}\n---\n\nthe app\n`
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-file-refs-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\nrepos: [repoa]\n",
  );

  // the one checkout this machine has — repoa resolves to <root>/repoa
  doc("repoa/db/schema.sql", "create table t (id int);\n");
  doc("repoa/api/openapi.yaml", "openapi: 3.0.0\n");
  doc("designs/spec.txt", "the workspace-held spec\n");

  doc(
    "apps/ok.app.md",
    appDoc("app-ok", "repoa", [
      "db/schema.sql",
      "api/openapi.yaml@repoa",
      "designs/spec.txt@workspace",
    ]),
  );
  doc("apps/miss.app.md", appDoc("app-miss", "repoa", ["db/gone.sql"]));
  doc("apps/unavail.app.md", appDoc("app-unavail", "ghostrepo", ["db/schema.sql"]));
  doc("apps/undecided.app.md", appDoc("app-undecided", undefined, ["db/schema.sql"]));
  doc(
    "apps/outside.app.md",
    appDoc("app-outside", "repoa", ["../escape.txt", "/etc/hostname"]),
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

const APPS = () => loadPack(APPS_PACK_PATH, "apps");
const ENV = () => ({
  taskRoot: taskFolderOf(plans),
  repoDir: (name: string) => resolveRepoDir(ws, name, undefined, home),
});
const fieldsOf = (id: string) => ops.index.get(id)!.meta as unknown as Record<string, unknown>;
const fileFindings = async () =>
  (await ops.findings()).filter((f) => f.kind === "file_reference");

describe("file_ref resolution states (TE-0849)", () => {
  it("a bare path resolves under the repo the repo_field names", () => {
    const hits = fileReferencesOf(APPS(), fieldsOf("app-ok"), ENV());
    const bare = hits.find((h) => h.value === "db/schema.sql")!;
    expect(bare.state).toBe("ok");
    expect(bare.root).toBe("repo");
    expect(bare.repo).toBe("repoa");
    expect(bare.file).toBe(join(root, "repoa", "db", "schema.sql"));
  });

  it("@<repo> and @workspace qualifiers pick their own roots", () => {
    const hits = fileReferencesOf(APPS(), fieldsOf("app-ok"), ENV());
    const byRepo = hits.find((h) => h.value === "api/openapi.yaml@repoa")!;
    expect(byRepo.state).toBe("ok");
    expect(byRepo.repo).toBe("repoa");
    expect(byRepo.path).toBe("api/openapi.yaml");
    const byWs = hits.find((h) => h.value === "designs/spec.txt@workspace")!;
    expect(byWs.state).toBe("ok");
    expect(byWs.root).toBe("workspace");
    expect(byWs.file).toBe(join(root, "designs", "spec.txt"));
  });

  it("missing, unavailable, undecided and outside stay distinct", () => {
    const states = Object.fromEntries(
      ["app-miss", "app-unavail", "app-undecided", "app-outside"].map((id) => [
        id,
        fileReferencesOf(APPS(), fieldsOf(id), ENV()).map((h) => h.state),
      ]),
    );
    expect(states["app-miss"]).toEqual(["missing"]);
    expect(states["app-unavail"]).toEqual(["unavailable"]);
    expect(states["app-undecided"]).toEqual(["undecided"]);
    expect(states["app-outside"]).toEqual(["outside", "outside"]);
  });

  it("a repo with no local checkout is unavailable, never missing", () => {
    const hit = fileReferencesOf(APPS(), fieldsOf("app-unavail"), ENV())[0]!;
    expect(hit.state).toBe("unavailable");
    expect(hit.repo).toBe("ghostrepo");
  });

  it("an outside path resolves but reports outside — the finding carries no content", () => {
    const hit = fileReferencesOf(APPS(), fieldsOf("app-outside"), ENV())[0]!;
    expect(hit.state).toBe("outside");
    expect(hit.file).toBe(join(root, "escape.txt"));
  });
});

describe("validate findings (TE-0849)", () => {
  it("missing names the doc and the reference; ok carries none", async () => {
    const findings = await fileFindings();
    const miss = findings.find((f) => f.item === "app-miss")!;
    expect(miss.message).toContain("app-miss");
    expect(miss.message).toContain("db/gone.sql");
    expect(miss.message).toContain("missing");
    expect(findings.some((f) => f.item === "app-ok")).toBe(false);
  });

  it("unavailable reads differently from missing", async () => {
    const findings = await fileFindings();
    const un = findings.find((f) => f.item === "app-unavail")!;
    expect(un.message).toContain("unavailable");
    expect(un.message).toContain("ghostrepo");
    expect(un.message).not.toContain("missing under");
  });

  it("undecided reports not-verified; outside reports the escape", async () => {
    const findings = await fileFindings();
    const un = findings.find((f) => f.item === "app-undecided")!;
    expect(un.message).toContain("undecided");
    const out = findings.filter((f) => f.item === "app-outside");
    expect(out).toHaveLength(2);
    expect(out[0]!.message).toContain("escapes its declared root");
  });

  it("restoring the file clears the finding", async () => {
    const target = join(root, "repoa", "db", "gone.sql");
    writeFileSync(target, "create table gone (id int);\n");
    try {
      const findings = validate(ops.index, {
        fileRepoDir: (name) => resolveRepoDir(ws, name, undefined, home),
      }).filter((f) => f.kind === "file_reference");
      expect(findings.some((f) => f.item === "app-miss")).toBe(false);
    } finally {
      rmSync(target);
    }
  });
});

describe("the brief names the source locator (TE-0849)", () => {
  it("prints each reference with its state — locators, never content", async () => {
    const ctx = { home } as DaemonCtx;
    const { lines, sections } = await briefReply(
      ops,
      ctx,
      await ops.brief("app-ok"),
    );
    const text = lines.join("\n");
    expect(text).toContain("references");
    expect(text).toContain("repoa:db/schema.sql — ok");
    expect(text).toContain("repoa:api/openapi.yaml — ok");
    expect(text).toContain("workspace:designs/spec.txt — ok");
    // the locator names the source; the file's bytes never appear
    expect(text).not.toContain("create table t");
    expect(sections.some((s) => s.name === "references")).toBe(true);
  });
});

describe("validatePack guards the declaration (TE-0849)", () => {
  const rawApps = () =>
    YAML.parse(readFileSync(APPS_PACK_PATH, "utf8")) as {
      fields: Record<string, Record<string, unknown>>;
    };

  it("the shipped apps pack declares design_files and still loads", () => {
    const pack: Pack = loadPack(APPS_PACK_PATH, "apps");
    expect(pack.fields.design_files?.file_ref).toEqual({
      root: "repo",
      repo_field: "repo",
    });
  });

  it("refuses file_ref on a non-string field", () => {
    const raw = rawApps();
    raw.fields.bad_refs = { kind: "int", optional: true, file_ref: { root: "repo" } };
    expect(() => validatePack(raw, APPS_PACK_PATH)).toThrow(/file_ref needs a string/);
  });

  it("refuses a repo_field that names no declared field", () => {
    const raw = rawApps();
    raw.fields.bad_refs = {
      kind: "string",
      optional: true,
      file_ref: { root: "repo", repo_field: "ghost" },
    };
    expect(() => validatePack(raw, APPS_PACK_PATH)).toThrow(/repo_field 'ghost'/);
  });
});
