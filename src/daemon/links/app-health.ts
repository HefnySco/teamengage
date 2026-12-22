import { appLinksOf, tryParseAppRef } from "../../core/address/app-ref.js";
import type { Index } from "../../core/index/index.js";
import type { Finding } from "../../core/validate/validate.js";
import type { AppAccess, AppReadRequestContext, AppReadResult } from "./app-access.js";
import type { AppDirectory } from "./app-directory.js";

/**
 * TE-0868 / E6-11: bounded health for declared App links
 * (docs/FEDERATED-APPS.md §4.3, §6). A link is broken when its qualified
 * target cannot name a visible App right now — the workspace is not
 * visible, its index cannot be read, it has no Apps pack, or the App id is
 * gone. Permission is a separate axis: a target that resolves but refuses
 * the consumer's read is not a broken link, and the finding never carries
 * producer fields, sections or paths.
 *
 * The check is one hop: it reads the producer's read projection
 * through AppAccess and never expands the target's own links, so a
 * two-workspace cycle terminates. It stores nothing — the next pass after
 * a source change recomputes from the live indexes.
 */

const requestFor = (workspace: string): AppReadRequestContext => ({
  consumerWorkspace: workspace,
  writeWorkspace: workspace,
});

/**
 * One warning per broken link, named by the consumer item, the local link
 * name and the qualified target. Malformed declarations stay with the
 * validator's `app_link` shape findings — this pass only sees well-formed
 * `{name, target}` pairs with a parseable target.
 */
export function appLinkHealthFindings(
  index: Index,
  directory: AppDirectory,
  access: AppAccess,
  workspace: string,
): Finding[] {
  const request = requestFor(workspace);
  const out: Finding[] = [];
  for (const it of index.items.values()) {
    const links = appLinksOf(it.meta);
    if (!links.length) continue;
    for (const link of links) {
      const parsed = tryParseAppRef(link.target);
      if (!parsed) continue;
      const broken = (reason: string, fix: string) =>
        out.push({
          severity: "warning",
          kind: "app_link",
          item: it.meta.id,
          path: it.path,
          fix,
          message: `${it.meta.id} link '${link.name}' → ${link.target} is broken — ${reason}`,
        });

      const state = directory.sourceState(parsed.workspace);
      if (state.status === "missing") {
        broken(
          `workspace '${parsed.workspace}' is not visible here`,
          "register the workspace or update the link target",
        );
        continue;
      }
      if (state.status === "unavailable") {
        broken(
          `workspace '${parsed.workspace}' is unavailable`,
          "restore the workspace source or update the link target",
        );
        continue;
      }
      if (!state.hasAppsPack) {
        broken(
          `workspace '${parsed.workspace}' has no Apps pack`,
          "add the apps pack there or update the link target",
        );
        continue;
      }

      let entry: ReturnType<AppDirectory["get"]>;
      try {
        entry = directory.get(link.target);
      } catch {
        entry = undefined;
      }
      if (!entry) {
        broken(
          `App '${parsed.app}' is not in workspace '${parsed.workspace}'`,
          "restore the App or repoint the link — a renamed App never binds by name alone",
        );
        continue;
      }

      let read: AppReadResult;
      try {
        read = access.read(link.target, request);
      } catch {
        read = { ok: false, code: "UNAVAILABLE", message: "app source unavailable" };
      }
      if (read.ok) continue;
      // FORBIDDEN is the privacy policy of a private workspace answering
      // (TE-0875), not availability — the link still names a visible App,
      // so it is not a broken link.
      if (read.code === "FORBIDDEN") continue;
      broken(
        `App '${link.target}' is not readable right now`,
        "restore the App source or repoint the link",
      );
    }
  }
  return out;
}

/**
 * The foreign-index inputs the findings above read. The consumer index's
 * own revision already keys the findings cache; this adds every target
 * workspace's availability and revision so a restored source clears the
 * finding on the next pass without a consumer edit.
 */
export function appLinkHealthSignature(index: Index, directory: AppDirectory): string {
  const byWorkspace = new Map<string, string>();
  for (const it of index.items.values()) {
    for (const link of appLinksOf(it.meta)) {
      const parsed = tryParseAppRef(link.target);
      if (!parsed) continue;
      const key = parsed.workspace.toLowerCase();
      if (byWorkspace.has(key)) continue;
      const state = directory.sourceState(parsed.workspace);
      byWorkspace.set(
        key,
        state.status === "available"
          ? `available:${state.index.revision}:${state.generation}:${state.hasAppsPack ? 1 : 0}`
          : state.status,
      );
    }
  }
  return [...byWorkspace.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ws, sig]) => `${ws}=${sig}`)
    .join(";");
}
