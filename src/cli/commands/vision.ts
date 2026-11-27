import { daemonApi } from "../client.js";
import type { FeatureQuality } from "../../core/index/feature.js";
import type { Status } from "../../core/model/item.js";

/**
 * `te vision` (TE-0256) — the feature coverage report: one line per
 * feature (headline, progress, open problems, unfinished parts) then the
 * graph's missing links — a feature no plan names, an active plan naming
 * no feature, a problem item with neither parent nor found_by, an active
 * work item with no parent, a done item with unfinished dependencies.
 * Read-only: no state write, no check, probe or runtime command.
 */

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const flag = (args: string[], n: string) => args.includes(n);

interface VisionFeature {
  id: string;
  title: string;
  status: string;
  quality: FeatureQuality;
}
interface VisionGap {
  kind: string;
  id: string;
  title: string;
  status: Status;
  detail?: string;
}
interface Vision {
  features: VisionFeature[];
  gaps: VisionGap[];
}

const GAP_LABELS: Record<string, string> = {
  feature_no_plan: "feature with no plan",
  plan_no_feature: "active plan with no feature",
  problem_unlinked: "problem with no parent or found_by",
  work_no_parent: "active work item with no parent",
  done_open_deps: "done item with unfinished deps",
};

function table(head: string[], rows: string[][]) {
  const w = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const fmt = (r: string[]) =>
    r
      .map((v, c) => v.padEnd(w[c]))
      .join("  ")
      .trimEnd();
  process.stdout.write(fmt(head) + "\n");
  for (const r of rows) process.stdout.write(fmt(r) + "\n");
}

export async function visionCmd(args: string[], home?: string): Promise<number> {
  const w = opt(args, "--ws");
  const q = w ? `?ws=${encodeURIComponent(w)}` : "";
  const data = (await daemonApi("GET", `/api/vision${q}`, undefined, home)) as Vision;
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    return 0;
  }

  process.stdout.write("features\n");
  if (!data.features.length) {
    process.stdout.write("  nothing there\n");
  } else {
    table(
      ["id", "headline", "progress", "problems", "unfinished", "title"],
      data.features.map((f) => [
        f.id,
        f.quality.headline,
        `${f.quality.progress.done}/${f.quality.progress.total}`,
        String(f.quality.open_problems.length),
        String(f.quality.unfinished_parts.length),
        f.title,
      ]),
    );
  }
  process.stdout.write("\ngaps\n");
  if (!data.gaps.length) {
    process.stdout.write("  nothing there\n");
  } else {
    table(
      ["kind", "id", "title", "detail"],
      data.gaps.map((g) => [GAP_LABELS[g.kind] ?? g.kind, g.id, g.title, g.detail ?? ""]),
    );
  }
  return 0;
}
