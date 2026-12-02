import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import { Index } from "../index/index.js";
import { validate } from "../validate/validate.js";

/** TE-0474 / K9-1 — YAML document nodes and workspace-collection nodes. */

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function write(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function workspace(targets = "  cloud: { machine: pi, app: web, probe: 'echo v1' }\n") {
  const root = mkdtempSync(join(tmpdir(), "te-doc-forms-"));
  roots.push(root);
  const plansDir = join(root, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    `name: ws\nprefix: WS\nplans: .teamengage\npacks: [ops, apps]\ntargets:\n${targets}`,
  );
  write(root, "machines/pi.machine.md", "---\nid: Pi\napps:\n  - {name: web}\n---\nnotes\n");
  return { root, plansDir };
}

const fields = (node: { meta: unknown } | undefined) =>
  (node?.meta ?? {}) as Record<string, unknown>;

describe("pack-declared document forms (TE-0474 / K9-1)", () => {
  it("loads a playbook YAML file as a document node and derives sha256 from its bytes", async () => {
    const { root, plansDir } = workspace();
    const playbook = YAML.stringify({
      name: "deploy",
      title: "Deploy",
      target: "cloud",
      steps: [{ id: "build", kind: "cmd", run: "make" }],
    });
    write(root, "ops/deploy.playbook.yaml", playbook);

    const idx = await Index.load(plansDir);
    const node = idx.get("deploy");
    expect(node).toBeDefined();
    expect(fields(node).type).toBe("playbook");
    expect(fields(node).status).toBe("active");
    expect(fields(node).sha256).toBe(createHash("sha256").update(playbook).digest("hex"));
    expect(node?.stored_fields?.has("sha256")).toBe(false);
    expect(readFileSync(join(root, "ops/deploy.playbook.yaml"), "utf8")).toBe(playbook);
  });

  it("loads workspace.yaml target entries as reusable target nodes without migration", async () => {
    const { plansDir } = workspace();
    const before = readFileSync(join(plansDir, "workspace.yaml"), "utf8");
    const idx = await Index.load(plansDir);
    const target = idx.get("cloud");
    expect(target).toBeDefined();
    expect(fields(target).type).toBe("target");
    expect(fields(target).status).toBe("active");
    expect(fields(target).machine).toBe("pi");
    expect(fields(target).app).toBe("web");
    expect(target?.path).toBe("workspace.yaml#targets/cloud");
    expect(readFileSync(join(plansDir, "workspace.yaml"), "utf8")).toBe(before);
  });

  it("upserting workspace.yaml refreshes collection nodes", async () => {
    const { plansDir } = workspace();
    const idx = await Index.load(plansDir);
    expect(idx.get("cloud")).toBeDefined();
    const file = join(plansDir, "workspace.yaml");
    writeFileSync(
      file,
      "name: ws\nprefix: WS\nplans: .teamengage\npacks: [ops, apps]\ntargets:\n  staging: { machine: pi, app: web }\n",
    );
    await idx.upsertFile(file);
    expect(idx.get("cloud")).toBeUndefined();
    expect(fields(idx.get("staging")).type).toBe("target");
  });

  it("loads env documents and converts machine ids without refusing case", async () => {
    const { root, plansDir } = workspace();
    write(
      root,
      "envs/home.env.md",
      "---\nid: Home\nmachines:\n  - {id: PI, row: 0, col: 0}\nreach:\n  - {from: PI, to: pi, via: ssh}\n---\nhome notes\n",
    );
    const idx = await Index.load(plansDir);
    expect(idx.get("pi")).toBeDefined();
    const env = idx.get("home");
    expect(env).toBeDefined();
    expect(fields(env).type).toBe("env");
    expect(env?.preamble).toContain("home notes");
  });

  it("target machine and app strings resolve through the declared K-b relations", async () => {
    const { root, plansDir } = workspace();
    write(root, "apps/web.app.md", `---\nid: web\ntitle: Web\nkind: module\nstatus: active\n---\n`);
    const idx = await Index.load(plansDir);
    const target = idx.get("cloud");
    expect(target?.resolved?.target_machine?.[0]).toMatchObject({ key: "pi", nodes: ["pi"] });
    expect(target?.resolved?.target_app?.[0]).toMatchObject({ key: "web", nodes: ["web"] });
  });

  it("compatibility loaders and kernel nodes read the same static documents", async () => {
    const { root, plansDir } = workspace();
    const playbookText = YAML.stringify({
      name: "deploy",
      target: "cloud",
      steps: [{ id: "build", run: "make" }],
    });
    write(root, "ops/deploy.playbook.yaml", playbookText);
    write(root, "envs/home.env.md", `---\nid: home\nmachines:\n  - {id: pi}\n---\nnotes\n`);
    const [{ loadPlaybooks }, { loadMachines }, { loadEnvs }] = await Promise.all([
      import("../ops/playbook.js"),
      import("../ops/machine.js"),
      import("../ops/env.js"),
    ]);
    const idx = await Index.load(plansDir);
    const playbook = loadPlaybooks(root)[0];
    expect(playbook.error).toBeUndefined();
    expect(playbook.sha256).toBe(fields(idx.get("deploy")).sha256);
    expect(playbook.playbook?.steps[0].kind).toBe("cmd");
    expect(fields(idx.get("deploy")).steps).toEqual([{ id: "build", run: "make" }]);
    expect(loadMachines(root)[0].machine?.id).toBe("pi");
    expect(fields(idx.get("pi")).apps).toEqual([{ name: "web" }]);
    expect(loadEnvs(root)[0].env?.id).toBe("home");
    expect(fields(idx.get("home")).machines).toEqual([{ id: "pi" }]);
  });

  it("pack validation reports machine, env and target semantic faults", async () => {
    const { root, plansDir } = workspace(
      "  bad: { machine: ghost, app: web, version_match: '(a)(b)' }\n",
    );
    write(
      root,
      "machines/pi.machine.md",
      `---\nid: pi\nkind: spaceship\nssh: {password: hunter2}\napps:\n  - {name: web}\nedges:\n  - {kind: teleport, to: nowhere}\n  - {kind: deploy, to: pi}\n---\n`,
    );
    write(
      root,
      "envs/bad.env.md",
      `---\nid: badenv\nmachines:\n  - {id: ghost}\nreach:\n  - {from: pi, to: mars, via: pigeon}\n---\n`,
    );
    const idx = await Index.load(plansDir);
    const messages = validate(idx, { webDir: null }).map((finding) => finding.message);
    for (const part of [
      "kind 'spaceship'",
      "ssh field 'password' is not allowed",
      "edge kind 'teleport'",
      "edge to unknown machine 'nowhere'",
      "deploy edge to 'pi' names no app",
      "env badenv names unknown machine id 'ghost'",
      "reach to unknown machine 'mars'",
      "reach via 'pigeon'",
      "target 'bad': machine 'ghost' has no machines/ghost.machine.md",
      "target 'bad': version_match '(a)(b)' must have exactly one capture group",
    ]) {
      expect(messages, part).toContainEqual(expect.stringContaining(part));
    }
  });

  it("pack validation reports the same semantic playbook and target faults", async () => {
    const { root, plansDir } = workspace();
    write(
      root,
      "ops/bad.playbook.yaml",
      YAML.stringify({
        name: "bad",
        target: "ghost",
        version_from: "missing",
        steps: [{ id: "one" }, { id: "one", kind: "gate", run: "echo no" }],
      }),
    );
    const idx = await Index.load(plansDir);
    const messages = validate(idx, { webDir: null }).map((finding) => finding.message);
    expect(messages.some((m) => m.includes("unknown target 'ghost'"))).toBe(true);
    expect(messages.some((m) => m.includes("duplicate step id 'one'"))).toBe(true);
    expect(messages.some((m) => m.includes("cmd step 'one' has no run"))).toBe(true);
    expect(messages.some((m) => m.includes("gate step 'one' has run"))).toBe(true);
    expect(messages.some((m) => m.includes("version_from 'missing' names no step"))).toBe(true);
  });

  it("reports a duplicate document id with the first file's path", async () => {
    const { root, plansDir } = workspace();
    write(root, "machines/zz-copy.machine.md", "---\nid: pi\ntitle: Copy\n---\n");
    const idx = await Index.load(plansDir);
    const messages = validate(idx, { webDir: null }).map((finding) => finding.message);
    expect(messages).toContainEqual(
      expect.stringContaining("machine id 'pi' is also declared in machines/pi.machine.md"),
    );
  });
});
