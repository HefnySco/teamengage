import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "../src/core/index/index.js";
import { validate, type Finding } from "../src/core/validate/validate.js";
import { workspaceSkillEntries } from "../src/core/skills/workspace.js";
import { typeSpec } from "../src/core/pack/index.js";

/**
 * TEO-0028: Contributor Kit marks — public Apps, public skills, the
 * good-first seed domain and the optional kit.yaml workspace declaration.
 */

const dirs: string[] = [];

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-kit-marks-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeWorkspace(root: string, kitYaml?: string): string {
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: kit-test\nprefix: KT\nplans: .teamengage\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );
  if (kitYaml !== undefined) writeFileSync(join(root, "kit.yaml"), kitYaml);
  return plans;
}

function writeApp(root: string, id: string, extra = ""): void {
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", `${id}.app.md`),
    `---\nid: ${id}\ntitle: ${id}\nkind: module\n${extra}---\n\n## Purpose\nx\n`,
  );
}

function writeSkill(root: string, name: string, extra = ""): void {
  mkdirSync(join(root, "skills", name), { recursive: true });
  writeFileSync(
    join(root, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} skill\n${extra}---\n# ${name}\n`,
  );
}

async function loadAndValidate(root: string): Promise<{ index: Index; findings: Finding[] }> {
  const index = await Index.load(join(root, ".teamengage"));
  return { index, findings: validate(index, { webDir: null }) };
}

describe("Contributor Kit public marks", () => {
  it("accepts an App card with public: true and public_repo", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeApp(
      root,
      "public-tool",
      "public: true\npublic_repo: https://github.com/example/public-tool.git\n",
    );

    const { index, findings } = await loadAndValidate(root);

    expect(findings).toEqual([]);
    expect(index.items.get("public-tool")?.meta.public).toBe(true);
    expect(index.items.get("public-tool")?.meta.public_repo).toBe(
      "https://github.com/example/public-tool.git",
    );
  });

  it("reports public: \"yes\" as the wrong type", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeApp(root, "bad-public", 'public: "yes"\npublic_repo: https://github.com/example/x.git\n');

    const { findings } = await loadAndValidate(root);
    const finding = findings.find((f) => f.kind === "app_public" && f.item === "bad-public");

    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("not a boolean");
  });

  it("accepts an App card with status: stub", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeApp(root, "empty-seat", "status: stub\npublic: true\nrepo: example/empty-seat\n");

    const { index, findings } = await loadAndValidate(root);
    const apps = index.loadedPacks().find((pack) => pack.name === "apps");

    expect(findings).toEqual([]);
    expect(index.items.get("empty-seat")?.meta.status).toBe("stub");
    expect(apps && typeSpec(apps, "app")?.statuses).toContain("stub");
  });

  it("warns when a public App names neither public_repo nor repo", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeApp(root, "missing-url", "public: true\n");
    writeApp(root, "repo-only", "public: true\nrepo: example/repo-only\n");

    const { findings } = await loadAndValidate(root);
    const publicFindings = findings.filter((f) => f.kind === "app_public");

    expect(publicFindings).toHaveLength(1);
    expect(publicFindings[0].severity).toBe("warning");
    expect(publicFindings[0].item).toBe("missing-url");
    expect(publicFindings[0].message).toContain("no public_repo and no repo");
  });

  it("reads public: true in skill frontmatter and treats its absence as not public", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeSkill(root, "public-skill", "public: true\n");
    writeSkill(root, "private-skill");

    const entries = workspaceSkillEntries(root);
    const { index, findings } = await loadAndValidate(root);

    expect(entries.find((skill) => skill.name === "public-skill")?.public).toBe(true);
    expect(entries.find((skill) => skill.name === "private-skill")?.public).toBe(false);
    expect(index.items.get("public-skill")?.meta.public).toBe(true);
    expect(index.items.get("private-skill")?.meta.public).toBeUndefined();
    expect(findings).toEqual([]);
  });

  it("reports a skill public mark with the wrong type", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeSkill(root, "wrong-public-skill", 'public: "yes"\n');

    const entries = workspaceSkillEntries(root);
    const { findings } = await loadAndValidate(root);
    const finding = findings.find((f) => f.kind === "workspace_skill");

    expect(entries.find((skill) => skill.name === "wrong-public-skill")?.public).toBe(false);
    expect(finding?.severity).toBe("error");
    expect(finding?.item).toBe("wrong-public-skill");
    expect(finding?.message).toContain("not a boolean");
  });

  it("accepts kit.yaml with url_map entries", async () => {
    const root = fixture();
    writeWorkspace(
      root,
      [
        "title: Example kit",
        "author: Example Author",
        "author_url: https://example.com/author",
        "license: MIT",
        "badge: true",
        "url_map:",
        "  - private: git@github.com:HefnySco/prv_",
        "    public: https://github.com/DroneEngage/",
        "include_lessons: true",
        "",
      ].join("\n"),
    );

    const { findings } = await loadAndValidate(root);

    expect(findings).toEqual([]);
  });

  it("reports kit.yaml with url_map as a string", async () => {
    const root = fixture();
    writeWorkspace(root, 'title: Example kit\nurl_map: "not-a-list"\n');

    const { findings } = await loadAndValidate(root);
    const finding = findings.find((f) => f.kind === "kit_config");

    expect(finding?.severity).toBe("error");
    expect(finding?.path).toBe(join(root, "kit.yaml"));
    expect(finding?.message).toContain("url_map");
  });

  it("stores good-first as the public seed domain on an item", async () => {
    const root = fixture();
    const plans = writeWorkspace(root);
    mkdirSync(join(plans, "items", "KT"), { recursive: true });
    writeFileSync(
      join(plans, "items", "KT", "KT-0001.md"),
      "---\nid: KT-0001\ntype: task\ntitle: Seed task\nstatus: ready\nversion: 1\ncreated: 2026-12-24T00:00:00Z\ndomains: [good-first]\n---\n\n## Summary\nx\n",
    );

    const { index, findings } = await loadAndValidate(root);

    expect(index.items.get("KT-0001")?.meta.domains).toContain("good-first");
    expect(findings).toEqual([]);
  });

  it("keeps a workspace with no kit.yaml and no public marks free of new findings", async () => {
    const root = fixture();
    writeWorkspace(root);
    writeApp(root, "plain-app");

    const { index, findings } = await loadAndValidate(root);

    expect(index.items.get("plain-app")?.meta.public).toBe(false);
    expect(findings).toEqual([]);
  });
});
