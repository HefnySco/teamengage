import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { Index } from "../src/core/index/index.js";
import { effectivePolicy, type PolicyWorkspace } from "../src/core/policy/policy.js";
import { policyFindings } from "../src/core/validate/validate.js";
import { policyCmd } from "../src/cli/commands/policy.js";
import { JobStore } from "../src/core/ops/job.js";
import { EventLog } from "../src/core/events/log.js";
import { Playbook } from "../src/core/ops/playbook.js";
import { loadWorkspaceConfig } from "../src/core/config/config.js";

/**
 * TE-0797 — per-App and per-domain delegation policies. effectivePolicy
 * is a pure fold: the strictest value per field over the item's resolved
 * Apps (a container's derived set), their app_groups and the item's
 * domain policies; a cross-cutting item or one with no App gets the
 * workspace default plus its domain policies. te validate flags a
 * policy key that names nothing; te policy show prints the effective
 * policy and its sources; ops playbook starts never read policies.
 */

describe("effectivePolicy — the strictest value per field", () => {
  const ws: PolicyWorkspace = {
    autonomy: "solo",
    app_policies: {
      droneengage_mavlink: { autonomy: "approve_each", min_tier: "standard" },
      droneengage_studio: { autonomy: "auto_accept" },
      "group:robotics": { autonomy: "approve_each", review: "deep" },
    },
    app_groups: { robotics: ["droneengage_mavlink"] },
    domain_policies: { security: { autonomy: "human_only" } },
  };
  const names = (id: string) => (id === "app-studio" ? ["app-studio", "studio-sim"] : [id]);

  it("two Apps — approve_each and min_tier standard win, each with its source", () => {
    const p = effectivePolicy({ apps: ["droneengage_mavlink", "droneengage_studio"] }, ws, names);
    expect(p.autonomy.value).toBe("approve_each");
    // mavlink's own policy and its group policy tie at approve_each — both are sources
    expect(p.autonomy.sources).toEqual([
      { kind: "app", name: "droneengage_mavlink" },
      { kind: "group", name: "group:robotics" },
    ]);
    expect(p.min_tier?.value).toBe("standard");
    expect(p.min_tier?.sources).toEqual([{ kind: "app", name: "droneengage_mavlink" }]);
  });

  it("an App alias keys its policy like the id", () => {
    const p = effectivePolicy({ apps: ["app-studio"] }, ws, names);
    // studio-sim is an alias of app-studio — a policy keyed by it applies
    const p2 = effectivePolicy(
      { apps: ["app-studio"] },
      { ...ws, app_policies: { "studio-sim": { autonomy: "human_only" } } },
      names,
    );
    expect(p2.autonomy.value).toBe("human_only");
    expect(p2.autonomy.sources).toEqual([{ kind: "app", name: "studio-sim" }]);
    expect(p.autonomy.value).toBe("auto_accept");
  });

  it("a group policy reaches every member App", () => {
    const p = effectivePolicy({ apps: ["droneengage_mavlink"] }, ws, names);
    expect(p.review?.value).toBe("deep");
    expect(p.review?.sources).toEqual([{ kind: "group", name: "group:robotics" }]);
  });

  it("a domain policy beats every App policy", () => {
    const p = effectivePolicy(
      { apps: ["droneengage_mavlink", "droneengage_studio"], domains: ["Security"] },
      ws,
      names,
    );
    expect(p.autonomy.value).toBe("human_only");
    expect(p.autonomy.sources).toEqual([{ kind: "domain", name: "security" }]);
  });

  it("a cross-cutting item gets the workspace default plus its domain policies", () => {
    const p = effectivePolicy({ cross_cutting: true, domains: ["security"] }, ws, names);
    expect(p.autonomy.value).toBe("human_only");
    expect(p.autonomy.sources).toEqual([{ kind: "domain", name: "security" }]);
    const plain = effectivePolicy({ cross_cutting: true }, ws, names);
    expect(plain.autonomy.value).toBe("auto_accept"); // solo default
    expect(plain.autonomy.sources).toEqual([{ kind: "workspace", name: "default" }]);
  });

  it("an item no policy reaches gets the workspace default", () => {
    const solo = effectivePolicy({ apps: ["droneengage_camera"] }, ws, names);
    expect(solo.autonomy.value).toBe("auto_accept");
    expect(solo.autonomy.sources).toEqual([{ kind: "workspace", name: "default" }]);
    const strict = effectivePolicy(
      { apps: ["droneengage_camera"] },
      { ...ws, autonomy: "strict" },
      names,
    );
    expect(strict.autonomy.value).toBe("approve_each");
  });

  it("a workspace with no policies behaves as today — strict or solo", () => {
    const bare: PolicyWorkspace = { autonomy: "strict" };
    const p = effectivePolicy({ apps: ["anything"] }, bare);
    expect(p.autonomy.value).toBe("approve_each");
    expect(p.min_tier).toBeUndefined();
    expect(p.review).toBeUndefined();
    const solo = effectivePolicy({}, { autonomy: "solo" });
    expect(solo.autonomy.value).toBe("auto_accept");
  });

  it("TE-0802: one App's policy change leaves the other Apps' fold untouched", () => {
    // the fold reads only the policies naming the item's Apps — mutating
    // app A's entry (what policy set writes) cannot reach app B's item
    const before = effectivePolicy({ apps: ["droneengage_studio"] }, ws, names);
    const changed: PolicyWorkspace = {
      ...ws,
      app_policies: {
        ...ws.app_policies,
        droneengage_mavlink: { autonomy: "human_only", review: "deep" },
      },
    };
    const after = effectivePolicy({ apps: ["droneengage_studio"] }, changed, names);
    expect(after).toEqual(before);
    // and the changed App's own fold did move — the write is real
    const moved = effectivePolicy({ apps: ["droneengage_mavlink"] }, changed, names);
    expect(moved.autonomy.value).toBe("human_only");
  });
});

/* ---- fixture workspace: overlay mode, packs [teamengage, apps] ---- */

let home: string;
let root: string;
let plans: string;
let index: Index;
let cfg: PolicyWorkspace;

function item(id: string, status: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

/** An overlay draft whose Touches line and domains live in its task file / frontmatter. */
function draftWithTouches(id: string, touches: string, domains: string[]) {
  item(id, "draft", `source: tasks/${id}.md\ndomains: [${domains.join(", ")}]\n`);
  doc(
    `tasks/${id}.md`,
    `---\nte: ${id}\n---\n# ${id} — draft\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-policy-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\n" +
      "prefix: WS\n" +
      "mode: overlay\n" +
      "commit: false\n" +
      "autonomy: solo\n" +
      "packs: [teamengage, apps]\n" +
      "domains:\n" +
      "  security: {description: security work}\n" +
      "  bug: {cross_cutting: true}\n" +
      "app_policies:\n" +
      "  droneengage_mavlink: {autonomy: approve_each, min_tier: standard}\n" +
      "  droneengage_studio: {autonomy: auto_accept}\n" +
      "  group:robotics: {autonomy: approve_each, review: deep}\n" +
      "app_groups:\n" +
      "  robotics: [droneengage_mavlink, droneengage_camera]\n" +
      "domain_policies:\n" +
      "  security: {autonomy: human_only}\n",
  );

  doc(
    "apps/mavlink.app.md",
    "---\nid: droneengage_mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: droneengage_studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\naliases: [studio-sim]\ndomains: [simulation]\n---\n\nthe studio app\n",
  );
  doc(
    "apps/camera.app.md",
    "---\nid: droneengage_camera\ntitle: camera module\nstatus: active\nkind: module\n" +
      "repo: droneengage_camera\ndomains: [camera]\n---\n\nthe camera app\n",
  );

  // two Apps — the stricter approve_each + min_tier standard win
  draftWithTouches("WS-0001", "droneengage_mavlink: src/**; droneengage_studio: test/**", []);
  // a hand domain with a domain policy — human_only beats approve_each
  draftWithTouches("WS-0002", "droneengage_mavlink: src/**", ["security"]);
  // cross-cutting — workspace default plus domain policies
  draftWithTouches("WS-0003", "cross-cutting — spans every repo", []);
  // an App no policy names — the workspace default answers
  draftWithTouches("WS-0004", "droneengage_camera: src/**", []);

  index = await Index.load(plans);
  const c = loadWorkspaceConfig(plans);
  cfg = {
    autonomy: c.autonomy,
    app_policies: c.app_policies,
    app_groups: c.app_groups,
    domain_policies: c.domain_policies,
  };
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("resolved policies on fixture items", () => {
  it("WS-0001 resolves both Apps — approve_each and standard, with sources", () => {
    const it = index.items.get("WS-0001")!;
    expect(it.resolved_apps).toEqual(
      expect.arrayContaining(["droneengage_mavlink", "droneengage_studio"]),
    );
    const p = effectivePolicy({ apps: it.resolved_apps, domains: it.meta.domains }, cfg);
    expect(p.autonomy.value).toBe("approve_each");
    expect(p.min_tier?.value).toBe("standard");
  });

  it("WS-0002's security domain forces human_only", () => {
    const it = index.items.get("WS-0002")!;
    const p = effectivePolicy({ apps: it.resolved_apps, domains: it.meta.domains }, cfg);
    expect(p.autonomy.value).toBe("human_only");
    expect(p.autonomy.sources).toEqual([{ kind: "domain", name: "security" }]);
  });

  it("WS-0003 is cross-cutting — the solo default answers", () => {
    const it = index.items.get("WS-0003")!;
    expect(it.cross_cutting).toBeDefined();
    const p = effectivePolicy(
      { apps: it.resolved_apps, domains: it.meta.domains, cross_cutting: true },
      cfg,
    );
    expect(p.autonomy.value).toBe("auto_accept");
    expect(p.autonomy.sources).toEqual([{ kind: "workspace", name: "default" }]);
  });

  it("WS-0004's App sits in group:robotics — the group policy applies", () => {
    const it = index.items.get("WS-0004")!;
    const p = effectivePolicy({ apps: it.resolved_apps, domains: it.meta.domains }, cfg);
    expect(p.autonomy.value).toBe("approve_each");
    expect(p.review?.value).toBe("deep");
    expect(p.autonomy.sources).toEqual([{ kind: "group", name: "group:robotics" }]);
  });
});

describe("te validate — policy keys", () => {
  it("flags an app_policies key that is no App, alias or group", () => {
    const yamlPath = join(plans, "workspace.yaml");
    const text = readFileSync(yamlPath, "utf8");
    const anchor = "  group:robotics: {autonomy: approve_each, review: deep}\n";
    expect(text).toContain(anchor);
    writeFileSync(
      yamlPath,
      text.replace(anchor, `${anchor}  nosuchapp: {autonomy: auto_accept}\n`),
    );
    try {
      const findings = policyFindings(index).filter((f) => f.kind === "policy_key");
      expect(
        findings.some(
          (f) => f.message.includes("'nosuchapp'") && f.message.includes("app_policies"),
        ),
      ).toBe(true);
    } finally {
      writeFileSync(yamlPath, text);
    }
  });

  it("stays silent on the declared policies", () => {
    const findings = policyFindings(index);
    expect(findings.filter((f) => f.kind === "policy_key")).toEqual([]);
  });
});

describe("te policy show", () => {
  beforeAll(() => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "workspaces.yaml"),
      YAML.stringify({ workspaces: { ws: { root } } }),
    );
  });

  const capture = async (args: string[]) => {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out.push(String(c));
      return true;
    });
    try {
      const code = await policyCmd(args, home);
      return { code, text: out.join("") };
    } finally {
      spy.mockRestore();
    }
  };

  it("prints each field and the App or domain that set it", async () => {
    const { code, text } = await capture(["show", "WS-0001", "--ws", "ws"]);
    expect(code).toBe(0);
    expect(text).toContain("policy: WS-0001");
    expect(text).toContain("autonomy: approve_each");
    expect(text).toContain("droneengage_mavlink");
    expect(text).toContain("min_tier: standard");
    expect(text).toContain("review: deep");
    expect(text).toContain("group:robotics");
  });

  it("shows an App's own effective policy", async () => {
    const { code, text } = await capture(["show", "droneengage_studio", "--ws", "ws"]);
    expect(code).toBe(0);
    expect(text).toContain("app droneengage_studio");
    expect(text).toContain("autonomy: auto_accept");
  });
});

describe("ops playbook start is not affected", () => {
  it("a hooked playbook expands the same steps with policies in workspace.yaml", async () => {
    const h = mkdtempSync(join(tmpdir(), "te-policy-ops-"));
    try {
      const r = join(h, "ws");
      const teDir = join(r, ".teamengage");
      mkdirSync(join(teDir, "ops"), { recursive: true });
      mkdirSync(join(r, "apps"), { recursive: true });
      writeFileSync(
        join(teDir, "workspace.yaml"),
        "name: opsws\nprefix: OP\ncommit: false\n" +
          "app_policies:\n  lint: {autonomy: human_only}\n" +
          "app_groups:\n  tools: [lint]\n" +
          "domain_policies:\n  security: {autonomy: human_only}\n",
      );
      writeFileSync(
        join(r, "apps", "lint.app.md"),
        "---\nid: lint\ntitle: Lint\nkind: tool\nrun: make lint\n---\n",
      );
      writeFileSync(
        join(r, "apps", "report.app.md"),
        "---\nid: report\ntitle: Report\nkind: script\nrun: ./report.sh\n---\n",
      );
      const playbook = Playbook.parse({
        name: "deploy",
        steps: [{ id: "build", kind: "cmd", run: "make" }],
        hooks: [
          { to: "lint", phase: "prebuild" },
          { to: "report", phase: "postbuild" },
        ],
      });
      writeFileSync(join(teDir, "ops", "deploy.playbook.yaml"), YAML.stringify(playbook));
      const store = new JobStore(r, teDir, "laptop", {
        events: new EventLog(join(teDir, "events"), "laptop"),
      });
      const job = await store.start(playbook, { by: "tester" });
      expect(job.steps.map((s) => s.id)).toEqual(["prebuild-lint", "build", "postbuild-report"]);
      expect(job.step_specs?.[0]).toMatchObject({ kind: "cmd", run: "make lint" });
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});
