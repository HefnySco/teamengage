import { existsSync, readFileSync } from "node:fs";
import { appRefKey, formatAppRef, tryParseAppRef } from "../../core/address/app-ref.js";
import type { Index, IndexedItem } from "../../core/index/index.js";
import type { Pack } from "../../core/pack/index.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import { loadMachines, sameApp, workspacePack } from "../../core/ops/machine.js";
import { ObservedStore } from "../../core/observed/observed.js";
import { recordStreamFilePath, streamSpec } from "../../core/files/records.js";
import { parseResultRecords, resultFileRel, resultStreamOf } from "../../core/verify/results.js";
import {
  appNode,
  nameList,
  type AppAccess,
  type AppReadFailure,
  type AppReadProjection,
  type AppReadRequestContext,
} from "./app-access.js";
import { AppConsumers, consumerRelations, type AppConsumerEdge } from "./app-consumers.js";
import {
  AppDirectory,
  type AppDirectoryEntry,
  type AppDirectorySource,
  type AppDirectoryVisibility,
} from "./app-directory.js";
import {
  appLinkOverlays,
  composeAppLink,
  type AppLinkOverlay,
  type ComposedAppLink,
} from "./app-overlay.js";
import { appValueText } from "./app-read.js";
import {
  readListedAppRevision,
  resolveLinkRevisionInput,
  scanAppRevisions,
  type AppRevisionEntry,
  type AppRevisionIdentity,
  type PinnedAppRead,
} from "./app-revisions.js";
import { join } from "node:path";

/**
 * TE-0867 / E6-10: the read-only impact report of a published contract
 * change (docs/FEDERATED-APPS.md §5–§6). The report compares two producer
 * revisions through the same publication policy a pinned read uses, joins
 * the derived direct consumers, and then separates three facts that are easy
 * to confuse:
 *
 * - current exposure — the consumer's live or pinned selection already
 *   carries the target revision;
 * - upgrade impact — a pinned older selection would cross the compared
 *   change only when the human re-selects or upgrades it;
 * - proof — result records and integration notes, each bound to the
 *   revision and build it names.
 *
 * The E3 evidence rule applies: confirmed, ruled out, or unverified. A
 * missing edge, a missing pin, an unauthorized consumer workspace or a test
 * that does not name the changed surface is never a clean bill of health.
 * The report stores nothing and moves nothing: no task, pin or deployment
 * changes.
 */

export type ImpactState = "confirmed" | "ruled_out" | "unverified";

export interface AppImpactEvidence {
  kind: "edge" | "pin" | "assumption" | "test" | "deployment" | "revision";
  text: string;
  locator?: string;
  /** the print label of an edge line — the relation id the pack declares, never a literal */
  label?: string;
}

export interface AppContractChange {
  part: "field" | "section";
  name: string;
  change: "added" | "removed" | "changed";
  locator: string;
}

export interface AppImpactConsumer {
  consumer: string;
  state: ImpactState;
  current: ImpactState;
  upgrade: ImpactState;
  summary: string;
  evidence: AppImpactEvidence[];
  gaps: string[];
}

export interface AppImpactReport {
  producer: string;
  state: ImpactState;
  from?: AppRevisionIdentity;
  to?: AppRevisionIdentity;
  changes: AppContractChange[];
  consumers: AppImpactConsumer[];
  gaps: string[];
  scanTruncated: boolean;
}

export interface AppImpactWorkspaceFiles {
  root: string;
  plansDir: string;
  home?: string;
  machine?: string;
}

export type AppImpactAnswer =
  | { ok: true; report: AppImpactReport }
  | { ok: false; code: AppReadFailure["code"]; message: string };

interface ResultFact {
  verdict: "works" | "fails";
  machine: string;
  artifactHash: string;
  proof: string;
  locator: string;
}

interface BuildFact {
  artifactHash: string;
  commit?: string;
  machine?: string;
  locator: string;
}

interface DeploymentFact {
  machine: string;
  install: string;
  artifactHash?: string;
  counted: boolean;
  build?: BuildFact;
  result?: ResultFact;
  locator: string;
}

interface IntegrationFacts {
  deployments: AppImpactEvidence[];
  resultFacts: ResultFact[];
  deploymentFacts: DeploymentFact[];
  gaps: string[];
}

const oneLine = (text: string): string =>
  text.replace(/[ \t]*[\r\n\u2028\u2029]+[ \t]*/g, " ").trim();

const valueText = (value: unknown): string => oneLine(appValueText(value));

const displayPath = (path: string): string => path.replace(/^(\.\.\/)+/, "");

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  ) ?? "undefined";

const revisionText = (revision: AppRevisionIdentity | undefined): string => {
  if (!revision) return "an unavailable revision";
  const hash = revision.sha256 ? `sha256 ${revision.sha256.slice(0, 12)}…` : "no content hash";
  return revision.version !== undefined
    ? `revision ${valueText(revision.version)} (${hash})`
    : `revision ${hash}`;
};

/** Provenance safe to print before the grant-filtered read answers — never the raw version field. */
const provenanceOfEntry = (entry: AppRevisionEntry): AppRevisionIdentity => ({
  sha256: entry.sha256,
  ...(entry.commit !== undefined ? { commit: entry.commit } : {}),
  origin: entry.origin,
});

const identityOfPin = (pin: { version: number; sha256: string }): AppRevisionIdentity => ({
  version: pin.version,
  sha256: pin.sha256,
});

const combineStates = (states: readonly ImpactState[]): ImpactState =>
  states.includes("confirmed")
    ? "confirmed"
    : states.includes("unverified")
      ? "unverified"
      : "ruled_out";

const qualifiedKey = (ref: string): string => {
  const parsed = tryParseAppRef(ref);
  return parsed ? appRefKey(parsed) : ref.trim().toLowerCase();
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function containsTerm(text: string, term: string): boolean {
  const clean = term.trim();
  if (!clean) return false;
  const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(clean)}([^A-Za-z0-9_]|$)`, "i");
  return re.test(text);
}

function mentionsAnyChange(text: string, changes: readonly AppContractChange[]): boolean {
  return changes.some((change) => containsTerm(text, change.name));
}

function matchingChanges(text: string, changes: readonly AppContractChange[]): AppContractChange[] {
  return changes.filter((change) => containsTerm(text, change.name));
}

const changeKey = (change: AppContractChange): string =>
  `${change.part}:${change.name.trim().toLowerCase()}`;

const changeNames = (changes: readonly AppContractChange[]): string =>
  changes.map((change) => change.name).join(", ");

/** Revision identity fields prove that a revision moved; they are not interface surface proof. */
function interfaceChanges(changes: readonly AppContractChange[]): AppContractChange[] {
  return changes.filter(
    (change) =>
      change.part !== "field" || !["version", "sha256"].includes(change.name.toLowerCase()),
  );
}

function mentionsRevision(text: string, revision: AppRevisionIdentity | undefined): boolean {
  if (!revision) return false;
  const lower = text.toLowerCase();
  const sha = revision.sha256?.toLowerCase();
  if (sha && (lower.includes(sha) || (sha.length >= 12 && lower.includes(sha.slice(0, 12))))) {
    return true;
  }
  if (revision.version === undefined) return false;
  const version = escapeRegExp(valueText(revision.version));
  return new RegExp(`\\b(?:revision|contract|version)\\s+${version}(?![0-9.])`, "i").test(text);
}

function proofHitsAnyChange(
  proof: string,
  revision: AppRevisionIdentity | undefined,
  changes: readonly AppContractChange[],
): boolean {
  return mentionsRevision(proof, revision) && mentionsAnyChange(proof, changes);
}

function sectionKeys(sections: readonly { heading: string; body: string }[]) {
  const counts = new Map<string, number>();
  return sections.map((section) => {
    const base = section.heading.trim().toLowerCase();
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return { key: `${base}~${n}`, heading: section.heading.trim(), body: section.body };
  });
}

function diffProjections(
  from: AppReadProjection,
  to: AppReadProjection,
  path: string,
): AppContractChange[] {
  const out: AppContractChange[] = [];
  const fieldNames = [...new Set([...Object.keys(from.fields), ...Object.keys(to.fields)])].sort(
    (a, b) => a.toLowerCase().localeCompare(b.toLowerCase()),
  );
  for (const name of fieldNames) {
    const a = from.fields[name];
    const b = to.fields[name];
    if (a === undefined && b === undefined) continue;
    const change = a === undefined ? "added" : b === undefined ? "removed" : "changed";
    if (change !== "changed" || canonical(a) !== canonical(b)) {
      out.push({
        part: "field",
        name,
        change,
        locator: `${path}#frontmatter:${name}`,
      });
    }
  }
  const aSections = new Map(sectionKeys(from.sections).map((s) => [s.key, s]));
  const bSections = new Map(sectionKeys(to.sections).map((s) => [s.key, s]));
  const keys = [...new Set([...aSections.keys(), ...bSections.keys()])].sort();
  for (const key of keys) {
    const a = aSections.get(key);
    const b = bSections.get(key);
    const name = b?.heading ?? a?.heading ?? key;
    const change = a === undefined ? "added" : b === undefined ? "removed" : "changed";
    if (change !== "changed" || a!.body !== b!.body) {
      out.push({ part: "section", name, change, locator: `${path}#${name}` });
    }
  }
  return out;
}

function revisionMatches(scanEntries: readonly AppRevisionEntry[], selector: string | number) {
  const raw = String(selector).trim().toLowerCase();
  if (!raw) return { matches: [] as number[], reason: "empty" };
  if ((typeof selector === "number" && Number.isInteger(selector)) || /^\d{1,7}$/.test(raw)) {
    const version = Number(raw);
    return {
      matches: scanEntries.flatMap((entry, index) => (entry.version === version ? [index] : [])),
      reason: "version",
    };
  }
  if (/^[0-9a-f]{8,64}$/.test(raw)) {
    return {
      matches: scanEntries.flatMap((entry, index) =>
        entry.sha256.toLowerCase().startsWith(raw) ? [index] : [],
      ),
      reason: "sha256",
    };
  }
  return { matches: [] as number[], reason: "shape" };
}

function selectRevision(
  scanEntries: readonly AppRevisionEntry[],
  selector: string | number | undefined,
  fallbackIndex: number,
  label: "from" | "to",
  gaps: string[],
): number | undefined {
  if (selector === undefined) {
    if (scanEntries[fallbackIndex] !== undefined) return fallbackIndex;
    gaps.push(`the ${label} revision is unavailable — the producer revision list is too short`);
    return undefined;
  }
  const matched = revisionMatches(scanEntries, selector);
  if (matched.matches.length === 1) return matched.matches[0];
  if (matched.reason === "shape") {
    gaps.push(
      `the ${label} revision selector '${String(selector)}' is not a version number or a sha256 prefix of at least 8 characters`,
    );
  } else if (matched.matches.length === 0) {
    gaps.push(`the ${label} revision selector '${String(selector)}' names no accessible revision`);
  } else {
    gaps.push(`the ${label} revision selector '${String(selector)}' is ambiguous`);
  }
  return undefined;
}

async function readComparedRevision(args: {
  revision: AppRevisionEntry;
  entry: AppDirectoryEntry;
  item: IndexedItem;
  index: Index;
  consumerWorkspace: string;
}): Promise<PinnedAppRead> {
  try {
    return await readListedAppRevision(args);
  } catch {
    return { ok: false, code: "UNAVAILABLE", message: "app source unavailable" };
  }
}

function linkFactLocator(path: string, link: string, fact: string): string {
  return `${path}#frontmatter:links.${link}.${fact}`;
}

function integrationTestEvidence(records: readonly ResultFact[]): AppImpactEvidence[] {
  return records.map((record) => ({
    kind: "test" as const,
    text:
      `result ${record.verdict} on ${record.machine} — build ${record.artifactHash} — ` +
      `proof ${record.proof}`,
    locator: record.locator,
  }));
}

function deploymentEvidence(deployments: readonly DeploymentFact[]): AppImpactEvidence[] {
  return deployments.map((deployment) => {
    const base = deployment.artifactHash
      ? `${deployment.machine} runs build ${deployment.artifactHash} as ${deployment.install}`
      : `${deployment.machine} installs ${deployment.install}, but no artifact hash is observed`;
    const detail = !deployment.artifactHash
      ? "the deployment is not counted"
      : !deployment.counted
        ? "no authorized build or result record matches it — the deployment is not counted"
        : [
            deployment.build ? `build record ${deployment.build.locator}` : undefined,
            deployment.result ? `result record ${deployment.result.locator}` : undefined,
          ]
            .filter(Boolean)
            .join(" and ");
    return {
      kind: "deployment" as const,
      text: detail ? `${base} — ${detail}` : base,
      locator: deployment.locator,
    };
  });
}

function readBuildFacts(
  plansDir: string,
  index: Index,
  item: IndexedItem,
): { facts: BuildFact[]; gaps: string[] } {
  const empty = { facts: [] as BuildFact[], gaps: [] as string[] };
  const pack = index.packOf(item);
  const spec = streamSpec("build", pack);
  if (!spec || spec.storage?.kind !== "file" || !spec.fields?.includes("artifact_hash")) return empty;
  let abs = "";
  try {
    abs = recordStreamFilePath(plansDir, "build", { node: item.meta.id }, pack);
  } catch {
    return { facts: [], gaps: ["the build record path is unavailable"] };
  }
  if (!existsSync(abs)) return empty;
  const rel = spec.storage.path?.replaceAll("{node}", item.meta.id) ?? `builds/${item.meta.id}.jsonl`;
  const out: BuildFact[] = [];
  const gaps: string[] = [];
  readFileSync(abs, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .forEach((line, n) => {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        gaps.push(`build record ${rel}:${n + 1} does not parse`);
        return;
      }
      if (typeof record.artifact_hash !== "string" || !record.artifact_hash) {
        gaps.push(`build record ${rel}:${n + 1} does not name an artifact hash`);
        return;
      }
      out.push({
        artifactHash: record.artifact_hash,
        ...(typeof record.commit === "string" ? { commit: record.commit } : {}),
        ...(typeof record.machine === "string" ? { machine: record.machine } : {}),
        locator: `${rel}:${n + 1}`,
      });
    });
  return { facts: out, gaps };
}


/**
 * The install-edge relation is found by construct, never by id: the
 * member-resolved relation whose observed artifact-hash instance field the
 * pack declares. A pack that declares zero or several joins no sighting.
 */
function installEdgeRelation(pack: Pack | undefined): string | undefined {
  if (!pack) return undefined;
  const hits = (pack.relations ?? []).filter(
    (r) =>
      typeof r.resolve === "object" &&
      r.resolve.member !== undefined &&
      Object.entries(r.instance_fields ?? {}).some(
        ([name, spec]) => name === "artifact_hash" && spec.observed !== undefined,
      ),
  );
  return hits.length === 1 ? hits[0].id : undefined;
}

async function readIntegrationFacts(args: {
  entry: AppDirectoryEntry;
  item: IndexedItem;
  index: Index;
  workspaceFiles?: AppImpactWorkspaceFiles;
}): Promise<IntegrationFacts> {
  const { entry, item, index, workspaceFiles } = args;
  const gaps: string[] = [];
  const resultFacts: ResultFact[] = [];
  let resultRel = `results/${item.meta.id}.jsonl`;
  try {
    const spec = resultStreamOf(index.packOf(item));
    let records: ReturnType<typeof parseResultRecords> = [];
    if (spec) {
      resultRel = resultFileRel(spec, item.meta.id);
      const resultAbs = join(index.plansDir, resultRel);
      if (existsSync(resultAbs)) {
        const text = readFileSync(resultAbs, "utf8");
        const resultLines = text.split("\n").filter((line) => line.trim()).length;
        records = parseResultRecords(text, spec, item.meta.id);
        if (resultLines !== records.length) {
          gaps.push(`${entry.qualified}: result records in ${resultRel} do not parse`);
        }
      }
    }
    for (const record of records) {
      if (record.fields.superseded === true) continue;
      const verdict = record.fields.verdict === "works" ? "works" : "fails";
      const machine = String(record.fields.machine ?? "");
      const artifactHash = String(record.fields.artifact_hash ?? "");
      const proof = String(record.fields.proof ?? "");
      if (!machine || !artifactHash || !proof) continue;
      resultFacts.push({
        verdict,
        machine,
        artifactHash,
        proof,
        locator: `${resultRel}:${String(record.fields.line ?? "?")}`,
      });
    }
  } catch {
    gaps.push(`${entry.qualified}: result records are unavailable`);
  }

  const deploymentFacts: DeploymentFact[] = [];
  if (!workspaceFiles) {
    gaps.push(`${entry.qualified}: workspace files are not authorized for this read`);
  } else {
    let buildFacts: BuildFact[] = [];
    try {
      const buildRead = readBuildFacts(workspaceFiles.plansDir, index, item);
      buildFacts = buildRead.facts;
      gaps.push(...buildRead.gaps.map((gap) => `${entry.qualified}: ${gap}`));
    } catch {
      gaps.push(`${entry.qualified}: build records are unavailable`);
    }
    let machines: ReturnType<typeof loadMachines> = [];
    try {
      machines = loadMachines(workspaceFiles.root, {
        ...(workspaceFiles.home !== undefined ? { home: workspaceFiles.home } : {}),
      });
    } catch {
      gaps.push(`${entry.qualified}: machine records are unavailable`);
    }
    const meta = item.meta as unknown as Record<string, unknown>;
    const names = new Set(
      [item.meta.id, ...nameList(meta.aliases), ...(typeof meta.repo === "string" ? [meta.repo] : [])].map(
        (name) => name.toLowerCase(),
      ),
    );
    let observed: ObservedStore | undefined;
    try {
      observed = new ObservedStore({
        pack: workspacePack(workspaceFiles.root, "ops"),
        workspace: entry.workspace,
        plansDir: workspaceFiles.plansDir,
        ...(workspaceFiles.home !== undefined ? { home: workspaceFiles.home } : {}),
        ...(workspaceFiles.machine !== undefined ? { machine: workspaceFiles.machine } : {}),
      });
    } catch {
      observed = undefined;
      gaps.push(`${entry.qualified}: install sightings are unavailable`);
    }
    let edgeRelation: string | undefined;
    try {
      edgeRelation = observed ? installEdgeRelation(observed.pack()) : undefined;
    } catch {
      edgeRelation = undefined;
    }
    if (observed && edgeRelation === undefined) {
      gaps.push(`${entry.qualified}: the install-edge relation is not declared in the pack`);
    }
    for (const loaded of machines) {
      const machine = loaded.machine;
      if (!machine) {
        gaps.push(
          `${entry.qualified}: machine record ${loaded.file} cannot be read` +
            (loaded.error ? ` — ${oneLine(loaded.error)}` : ""),
        );
        continue;
      }
      const installs = machine.apps.filter((install) => names.has(install.name.toLowerCase()));
      if (!installs.length) continue;
      for (const install of installs) {
        let artifactHash: string | undefined;
        try {
          const sighting = edgeRelation
            ? observed?.getEdge(edgeRelation, "artifact_hash", install.name, machine.id)
            : undefined;
          artifactHash = typeof sighting?.value === "string" ? sighting.value : undefined;
        } catch {
          artifactHash = undefined;
        }
        const build = artifactHash
          ? buildFacts.find((fact) => fact.artifactHash === artifactHash)
          : undefined;
        const result = artifactHash
          ? resultFacts.find(
              (fact) => fact.artifactHash === artifactHash && sameApp(fact.machine, machine.id),
            )
          : undefined;
        deploymentFacts.push({
          machine: machine.id,
          install: install.name,
          ...(artifactHash !== undefined ? { artifactHash } : {}),
          counted: build !== undefined || result !== undefined,
          ...(build !== undefined ? { build } : {}),
          ...(result !== undefined ? { result } : {}),
          locator: `${loaded.file}#frontmatter:apps`,
        });
      }
    }
  }

  return {
    deployments: deploymentEvidence(deploymentFacts),
    resultFacts,
    deploymentFacts,
    gaps,
  };
}

function matchingOverlays(
  entry: AppDirectoryEntry,
  item: IndexedItem,
  producer: string,
  edges: readonly AppConsumerEdge[],
): { overlay?: AppLinkOverlay; edge: AppConsumerEdge }[] {
  const overlays = appLinkOverlays(entry.qualified, item.meta);
  const wanted = tryParseAppRef(producer);
  const producerKey = wanted ? appRefKey(wanted) : producer.toLowerCase();
  return edges.map((edge) => ({
    edge,
    overlay: overlays.find((overlay) => {
      if (overlay.name.toLowerCase() !== edge.key.toLowerCase()) return false;
      const target = tryParseAppRef(overlay.target);
      return target !== undefined && appRefKey(target) === producerKey;
    }),
  }));
}

function overlayLocalEvidence(
  overlay: AppLinkOverlay,
  consumerPath: string,
  changes: readonly AppContractChange[],
  composed?: ComposedAppLink,
): {
  assumptions: AppImpactEvidence[];
  tests: AppImpactEvidence[];
  surfaceRelevant: boolean;
  relevantSurfaces: AppContractChange[];
} {
  const assumptions: AppImpactEvidence[] = [];
  const tests: AppImpactEvidence[] = [];
  const surface = interfaceChanges(changes);
  const relevant = new Map<string, AppContractChange>();
  const mark = (hits: readonly AppContractChange[]) => {
    for (const hit of hits) relevant.set(changeKey(hit), hit);
  };
  const path = displayPath(consumerPath);
  if (overlay.facts.compatibility !== undefined) {
    const text = valueText(overlay.facts.compatibility);
    mark(matchingChanges(text, surface));
    assumptions.push({
      kind: "assumption",
      text: `compatibility: ${text}`,
      locator: linkFactLocator(path, overlay.name, "compatibility"),
    });
  }
  for (const [name, claimed] of Object.entries(overlay.claims)) {
    const keyHits = surface.filter((change) => change.name.toLowerCase() === name.toLowerCase());
    const valueHits = matchingChanges(valueText(claimed), surface);
    if (!keyHits.length && !valueHits.length) continue;
    mark([...keyHits, ...valueHits]);
    const state = composed?.claims.find((claim) => claim.name.toLowerCase() === name.toLowerCase())?.state;
    assumptions.push({
      kind: "assumption",
      text: `claims ${name}: ${valueText(claimed)}${state ? ` — ${state} against the selected read` : ""}`,
      locator: linkFactLocator(path, overlay.name, name),
    });
  }
  if (overlay.facts.tests !== undefined) {
    const text = valueText(overlay.facts.tests);
    const hits = matchingChanges(text, surface);
    if (hits.length) {
      mark(hits);
      tests.push({
        kind: "test",
        text: `tests: ${text}`,
        locator: linkFactLocator(path, overlay.name, "tests"),
      });
    }
  }
  const relevantSurfaces = [...relevant.values()];
  return { assumptions, tests, surfaceRelevant: relevantSurfaces.length > 0, relevantSurfaces };
}

function upgradeImpactState(args: {
  results: readonly ResultFact[];
  deployments: readonly DeploymentFact[];
  target: AppRevisionIdentity;
  changes: readonly AppContractChange[];
  surfaceRelevant: boolean;
  relevantSurfaces: readonly AppContractChange[];
  evidenceGaps: readonly string[];
}): { state: ImpactState; reason: string } {
  const { results, deployments, target, changes, surfaceRelevant } = args;
  const surface = interfaceChanges(changes);
  const failing = results.filter(
    (record) => record.verdict === "fails" && proofHitsAnyChange(record.proof, target, surface),
  );
  if (failing.length) {
    return {
      state: "confirmed",
      reason: `failing proof covers the changed surface at ${revisionText(target)}`,
    };
  }
  if (args.evidenceGaps.length) {
    return {
      state: "unverified",
      reason: "integration evidence is incomplete, so the upgrade cannot be ruled out",
    };
  }
  const working = results.filter(
    (record) => record.verdict === "works" && proofHitsAnyChange(record.proof, target, surface),
  );
  if (!working.length) {
    const missing = surface.length ? ` — missing proof for ${changeNames(surface)}` : "";
    if (surfaceRelevant) {
      return {
        state: "confirmed",
        reason:
          `the consumer declares the changed surface and no passing proof covers ` +
          `${revisionText(target)}${missing}`,
      };
    }
    return {
      state: "unverified",
      reason: `no result proof names both the changed surface and ${revisionText(target)}${missing}`,
    };
  }
  const uncoveredSurfaces = surface.filter(
    (change) => !working.some((record) => containsTerm(record.proof, change.name)),
  );
  if (uncoveredSurfaces.length) {
    const declared = new Set(args.relevantSurfaces.map((change) => changeKey(change)));
    const declaredMissing = uncoveredSurfaces.some((change) => declared.has(changeKey(change)));
    const missing = `missing proof for ${changeNames(uncoveredSurfaces)}`;
    if (declaredMissing) {
      return {
        state: "confirmed",
        reason: `the consumer declares the changed surface, but ${missing} at ${revisionText(target)}`,
      };
    }
    return {
      state: "unverified",
      reason: `no passing proof covers every changed surface at ${revisionText(target)} — ${missing}`,
    };
  }
  const counted = deployments.filter((deployment) => deployment.counted);
  const uncounted = deployments.length - counted.length;
  const uncoveredDeployments = counted.filter((deployment) => {
    const localProof = working.filter(
      (record) =>
        sameApp(record.machine, deployment.machine) &&
        deployment.artifactHash !== undefined &&
        record.artifactHash === deployment.artifactHash,
    );
    return surface.some(
      (change) => !localProof.some((record) => containsTerm(record.proof, change.name)),
    );
  });
  if (uncounted > 0 || uncoveredDeployments.length > 0) {
    const parts = [
      uncounted > 0 ? `${uncounted} observed deployment(s) have no authorized matching build record` : undefined,
      uncoveredDeployments.length > 0 ? `proof does not cover every counted deployment at its observed build` : undefined,
    ].filter((part): part is string => part !== undefined);
    return { state: "unverified", reason: parts.join("; ") };
  }
  return {
    state: "ruled_out",
    reason: `working proof covers every changed surface at ${revisionText(target)}`,
  };
}

function usageAssessment(args: {
  mode: "live" | "pinned";
  selected?: AppRevisionIdentity;
  latest?: AppRevisionIdentity;
  pinProblem?: string;
  scanPositions: Map<string, number>;
  toIndex?: number;
  to?: AppRevisionIdentity;
  comparisonReady: boolean;
  integration: IntegrationFacts;
  upgradeChanges: readonly AppContractChange[];
  upgradeGap?: string;
  surfaceRelevant: boolean;
  relevantSurfaces: readonly AppContractChange[];
}): { current: ImpactState; upgrade: ImpactState; reasons: string[]; gaps: string[] } {
  const reasons: string[] = [];
  const gaps: string[] = [];
  let current: ImpactState = "unverified";
  let upgrade: ImpactState = "unverified";
  if (!args.comparisonReady || !args.to || args.toIndex === undefined) {
    gaps.push("the revision comparison is unavailable, so exposure cannot be verified");
    return { current, upgrade, reasons, gaps };
  }
  if (args.pinProblem) {
    gaps.push(args.pinProblem);
    return { current, upgrade, reasons, gaps };
  }

  const selectedSha = args.mode === "live" ? args.latest?.sha256 : args.selected?.sha256;
  const targetSha = args.to.sha256;
  const position = selectedSha ? args.scanPositions.get(selectedSha.toLowerCase()) : undefined;
  if (selectedSha && targetSha && selectedSha.toLowerCase() === targetSha.toLowerCase()) {
    current = "confirmed";
    upgrade = "ruled_out";
    reasons.push(`the selection already carries ${revisionText(args.to)}`);
  } else if (position !== undefined && position < args.toIndex) {
    current = "confirmed";
    upgrade = "ruled_out";
    reasons.push(`the selection is newer than ${revisionText(args.to)}`);
  } else if (position !== undefined) {
    current = "ruled_out";
    if (args.mode === "pinned") {
      if (args.upgradeGap) {
        upgrade = "unverified";
        reasons.push("the pin selects an older revision — the upgrade comparison is incomplete");
        gaps.push(args.upgradeGap);
      } else {
        const impact = upgradeImpactState({
          results: args.integration.resultFacts,
          deployments: args.integration.deploymentFacts,
          target: args.to,
          changes: args.upgradeChanges,
          surfaceRelevant: args.surfaceRelevant,
          relevantSurfaces: args.relevantSurfaces,
          evidenceGaps: args.integration.gaps,
        });
        upgrade = impact.state;
        reasons.push(`the pin selects an older revision — ${impact.reason}`);
      }
    } else {
      upgrade = "unverified";
      reasons.push("a live selection older than the compared target cannot be ordered");
    }
  } else {
    reasons.push("the selected revision is not in the accessible producer revision list");
  }
  return { current, upgrade, reasons, gaps };
}

function consumerSummary(
  consumer: string,
  current: ImpactState,
  upgrade: ImpactState,
  reasons: readonly string[],
): string {
  const reason = reasons.filter(Boolean)[0];
  return `${consumer} — current exposure ${stateLine(current)}; upgrade impact ${stateLine(upgrade)}${reason ? ` — ${reason}` : ""}`;
}

async function assessConsumer(args: {
  entry: AppDirectoryEntry;
  producer: string;
  request: AppReadRequestContext;
  access: AppAccess;
  consumers: AppConsumers;
  directory: AppDirectory;
  sources: readonly AppDirectorySource[];
  workspaceFiles?: AppImpactWorkspaceFiles;
  scanPositions: Map<string, number>;
  toIndex?: number;
  to?: AppRevisionIdentity;
  toProjection?: AppReadProjection;
  producerPath: string;
  comparisonReady: boolean;
  changes: readonly AppContractChange[];
  usesRelation?: string;
}): Promise<AppImpactConsumer> {
  const {
    entry,
    producer,
    request,
    access,
    consumers,
    directory,
    sources,
    workspaceFiles,
    scanPositions,
    toIndex,
    to,
    toProjection,
    producerPath,
    comparisonReady,
    changes,
    usesRelation,
  } = args;
  const evidence: AppImpactEvidence[] = [];
  const gaps: string[] = [];
  const ownWorkspace = sameWorkspaceName(entry.workspace, request.consumerWorkspace);
  if (!ownWorkspace) {
    evidence.push({
      kind: "edge",
      text: `a direct uses edge resolves to ${producer}`,
      ...(usesRelation !== undefined ? { label: usesRelation } : {}),
    });
    gaps.push(
      `${entry.workspace}: pins, integration notes, tests and deployments are consumer-owned and are not authorized for this read`,
    );
    const state = "unverified";
    return {
      consumer: entry.qualified,
      state,
      current: "unverified",
      upgrade: "unverified",
      summary: consumerSummary(
        entry.qualified,
        "unverified",
        "unverified",
        ["the consumer workspace evidence is not authorized for this read"],
      ),
      evidence,
      gaps,
    };
  }

  const source = directory.sourceFor(entry.workspace) ??
    sources.find((s) => sameWorkspaceName(s.workspace, entry.workspace));
  let item: IndexedItem | undefined;
  let index: Index | undefined;
  try {
    index = source?.index();
    item = index ? appNode(index, entry.id) : undefined;
  } catch {
    item = undefined;
    index = undefined;
  }
  if (!item || !index) {
    gaps.push(`${entry.qualified}: the consumer document is unavailable`);
    return {
      consumer: entry.qualified,
      state: "unverified",
      current: "unverified",
      upgrade: "unverified",
      summary: consumerSummary(entry.qualified, "unverified", "unverified", [
        "the consumer document is unavailable",
      ]),
      evidence,
      gaps,
    };
  }

  const producerKey = qualifiedKey(producer);
  let workspaceEdges: AppConsumerEdge[] = [];
  try {
    workspaceEdges = consumers.localEdgesOf(entry.workspace);
  } catch {
    gaps.push(`${entry.qualified}: the consumer workspace graph is unavailable`);
  }
  const allEdges = workspaceEdges.filter(
    (edge) =>
      qualifiedKey(edge.consumer) === qualifiedKey(entry.qualified) &&
      qualifiedKey(edge.producer) === producerKey,
  );
  if (!allEdges.length) {
    gaps.push(`${entry.qualified}: the derived consumer edge is not visible in the consumer workspace`);
  }
  const integration = await readIntegrationFacts({ entry, item, index, workspaceFiles });
  gaps.push(...integration.gaps);

  const usages = matchingOverlays(entry, item, producer, allEdges);
  const states: { current: ImpactState[]; upgrade: ImpactState[]; reasons: string[] } = {
    current: [],
    upgrade: [],
    reasons: [],
  };
  const proofChanges = new Map<string, AppContractChange>();
  for (const change of interfaceChanges(changes)) proofChanges.set(changeKey(change), change);
  for (const usage of usages) {
    const path = displayPath(usage.edge.consumerPath);
    evidence.push({
      kind: "edge",
      text: `uses key '${usage.edge.key}' resolves to ${producer}`,
      locator: `${path}#frontmatter:uses`,
      label: usage.edge.relation,
    });
    let mode: "live" | "pinned" = "live";
    let selected: AppRevisionIdentity | undefined;
    let latest: AppRevisionIdentity | undefined;
    let pinProblem: string | undefined;
    let surfaceRelevant = false;
    let relevantSurfaces: AppContractChange[] = [];
    let upgradeChanges = changes;
    let upgradeGap: string | undefined;
    if (usage.overlay) {
      const overlay = usage.overlay;
      const revisionInput = await resolveLinkRevisionInput({
        target: overlay.target,
        ...(overlay.pin !== undefined ? { pin: overlay.pin } : {}),
        consumerWorkspace: request.consumerWorkspace,
        ...(directory !== undefined ? { directory } : {}),
        sources,
      });
      const composed = composeAppLink(overlay, (ref) => access.read(ref, request), revisionInput);
      mode = composed.revisions.mode;
      selected = composed.revisions.selected;
      latest = composed.revisions.latest;
      const pinnedRead = revisionInput.pinned;
      const selectedPosition = selected?.sha256
        ? scanPositions.get(selected.sha256.toLowerCase())
        : undefined;
      if (
        mode === "pinned" &&
        pinnedRead?.ok === true &&
        toProjection !== undefined &&
        selected?.sha256 !== undefined &&
        to !== undefined &&
        selectedPosition !== undefined &&
        toIndex !== undefined &&
        selectedPosition > toIndex
      ) {
        upgradeChanges = diffProjections(pinnedRead.projection, toProjection, producerPath);
        const upgradeSurface = interfaceChanges(upgradeChanges);
        evidence.push({
          kind: "revision",
          text:
            `upgrade span ${revisionText(selected)} to ${revisionText(to)} — proof must cover ` +
            (upgradeSurface.length ? changeNames(upgradeSurface) : "no visible interface surface"),
        });
        if (!upgradeSurface.length) {
          upgradeGap =
            `the upgrade comparison from ${revisionText(selected)} to ${revisionText(to)} shows no visible interface surface — ` +
            "inaccessible or metadata-only changes are unverified";
        }
      }
      if (composed.revisions.pin) {
        evidence.push({
          kind: "pin",
          text: `pinned to ${revisionText(identityOfPin(composed.revisions.pin))}`,
          locator: linkFactLocator(path, overlay.name, "pin"),
        });
      } else {
        evidence.push({
          kind: "pin",
          text: "live link — no pinned revision",
          locator: linkFactLocator(path, overlay.name, "pin"),
        });
      }
      if (composed.revisions.pinMalformed) {
        pinProblem = `the pin is malformed — ${composed.revisions.pinMalformed}`;
      } else if (composed.producer.state === "unavailable" && composed.producer.code === "REVISION_UNAVAILABLE") {
        pinProblem = composed.producer.message;
      }
      const local = overlayLocalEvidence(overlay, usage.edge.consumerPath, upgradeChanges, composed);
      surfaceRelevant = local.surfaceRelevant;
      relevantSurfaces = local.relevantSurfaces;
      evidence.push(...local.assumptions, ...local.tests);
    } else {
      const revisionInput = await resolveLinkRevisionInput({
        target: producer,
        consumerWorkspace: request.consumerWorkspace,
        ...(directory !== undefined ? { directory } : {}),
        sources,
      });
      latest = revisionInput.latest;
      evidence.push({
        kind: "pin",
        text: "direct live use — no link entry and no pinned revision",
        locator: `${path}#frontmatter:uses`,
      });
    }
    for (const change of interfaceChanges(upgradeChanges)) proofChanges.set(changeKey(change), change);
    const assessed = usageAssessment({
      mode,
      ...(selected !== undefined ? { selected } : {}),
      ...(latest !== undefined ? { latest } : {}),
      ...(pinProblem !== undefined ? { pinProblem } : {}),
      scanPositions,
      ...(toIndex !== undefined ? { toIndex } : {}),
      ...(to !== undefined ? { to } : {}),
      comparisonReady,
      integration,
      upgradeChanges,
      ...(upgradeGap !== undefined ? { upgradeGap } : {}),
      surfaceRelevant,
      relevantSurfaces,
    });
    states.current.push(assessed.current);
    states.upgrade.push(assessed.upgrade);
    states.reasons.push(...assessed.reasons);
    gaps.push(...assessed.gaps);
  }
  if (!usages.length) {
    states.current.push("unverified");
    states.upgrade.push("unverified");
    states.reasons.push("the consumer edge cannot be traced to a live key or pin");
  }
  const proofChangeList = [...proofChanges.values()];
  const relevantResults = integration.resultFacts.filter(
    (record) => mentionsAnyChange(record.proof, proofChangeList) || mentionsRevision(record.proof, to),
  );
  evidence.push(...integrationTestEvidence(relevantResults), ...integration.deployments);
  const current = combineStates(states.current);
  const upgrade = combineStates(states.upgrade);
  const state = combineStates([current, upgrade]);
  return {
    consumer: entry.qualified,
    state,
    current,
    upgrade,
    summary: consumerSummary(entry.qualified, current, upgrade, states.reasons),
    evidence,
    gaps: [...new Set(gaps)],
  };
}

function ruledOutCandidate(args: {
  entry: AppDirectoryEntry;
  producer: string;
  producerRepo?: string;
  directory: AppDirectory;
  sources: readonly AppDirectorySource[];
}): AppImpactConsumer | undefined {
  const { entry, producer, producerRepo, directory, sources } = args;
  const source = directory.sourceFor(entry.workspace) ??
    sources.find((s) => sameWorkspaceName(s.workspace, entry.workspace));
  let item: IndexedItem | undefined;
  let usesRelation: string | undefined;
  try {
    const index = source?.index();
    item = index ? appNode(index, entry.id) : undefined;
    usesRelation = index && item ? consumerRelations(index.packOf(item))[0]?.id : undefined;
  } catch {
    item = undefined;
  }
  if (!item) return undefined;
  const meta = item.meta as unknown as Record<string, unknown>;
  const overlayHit = appLinkOverlays(entry.qualified, item.meta).some((overlay) => {
    const a = tryParseAppRef(overlay.target);
    const b = tryParseAppRef(producer);
    return a !== undefined && b !== undefined && appRefKey(a) === appRefKey(b);
  });
  const repo = typeof meta.repo === "string" ? meta.repo : undefined;
  const repoHit = producerRepo !== undefined && repo !== undefined && sameApp(repo, producerRepo);
  if (!overlayHit && !repoHit) return undefined;
  const evidence: AppImpactEvidence[] = [];
  const path = displayPath(item.path);
  if (overlayHit) {
    evidence.push({
      kind: "edge",
      text: `a link declaration names ${producer}, but no uses edge selects it`,
      locator: `${path}#frontmatter:links`,
      ...(usesRelation !== undefined ? { label: usesRelation } : {}),
    });
  }
  if (repoHit) {
    evidence.push({
      kind: "edge",
      text: "a shared repo is not a uses edge",
      locator: `${path}#frontmatter:repo`,
      ...(usesRelation !== undefined ? { label: usesRelation } : {}),
    });
  }
  return {
    consumer: entry.qualified,
    state: "ruled_out",
    current: "ruled_out",
    upgrade: "ruled_out",
    summary: `${entry.qualified} — current exposure ruled out; upgrade impact ruled out — no direct uses edge resolves to ${producer}`,
    evidence,
    gaps: [],
  };
}

/** Compare two producer revisions and derive the consumer impact report. */
export async function buildAppImpactReport(args: {
  ref: string;
  access: AppAccess;
  request: AppReadRequestContext;
  sources: readonly AppDirectorySource[];
  directory?: AppDirectory;
  consumers?: AppConsumers;
  visible?: AppDirectoryVisibility;
  workspaceFilesFor?: (workspace: string) => AppImpactWorkspaceFiles | undefined;
  from?: string | number;
  to?: string | number;
}): Promise<AppImpactAnswer> {
  const {
    ref,
    access,
    request,
    sources,
    directory: sharedDirectory,
    visible,
    workspaceFilesFor,
    from,
    to,
  } = args;
  const fail = (code: AppReadFailure["code"], message: string): AppImpactAnswer => ({
    ok: false,
    code,
    message,
  });
  const parsed = tryParseAppRef(ref);
  if (!parsed) return fail("USAGE", `bad app reference '${ref}'`);
  const producer = formatAppRef(parsed);
  const liveRead = access.read(producer, request);
  if (!liveRead.ok) return fail(liveRead.code, liveRead.message);

  const gaps: string[] = [];
  const directory = sharedDirectory ?? new AppDirectory(sources);
  const consumers = args.consumers ?? new AppConsumers(sources, directory);
  const report: AppImpactReport = {
    producer,
    state: "unverified",
    changes: [],
    consumers: [],
    gaps,
    scanTruncated: false,
  };
  const entry = directory.get(producer);
  const source = directory.sourceFor(parsed.workspace) ??
    sources.find((s) => sameWorkspaceName(s.workspace, parsed.workspace));
  if (!entry || !source) {
    gaps.push(`${producer}: the producer source is unavailable`);
    report.state = "unverified";
    return { ok: true, report };
  }
  let index: Index;
  let item: IndexedItem | undefined;
  try {
    index = source.index();
    item = appNode(index, parsed.app);
  } catch {
    gaps.push(`${producer}: the producer source is unavailable`);
    report.state = "unverified";
    return { ok: true, report };
  }
  if (!item) {
    gaps.push(`${producer}: the producer document is unavailable`);
    report.state = "unverified";
    return { ok: true, report };
  }

  // the edge-line print label is pack data — the consumer relation the
  // producer's own pack declares, never a literal (the kernel guard)
  const usesRelation = consumerRelations(index.packOf(item))[0]?.id;
  const absFile = join(index.plansDir, item.path);
  const scan = await scanAppRevisions(absFile);
  report.scanTruncated = scan.truncated;
  if (scan.truncated) {
    gaps.push("the producer revision scan is truncated — old revisions may be missing");
  }
  if (!scan.gitTracked) {
    gaps.push("the producer document is not git-tracked — only the current content is accessible");
  }
  const scanPositions = new Map(scan.entries.map((e, i) => [e.sha256.toLowerCase(), i]));
  const toIndex = selectRevision(scan.entries, to, 0, "to", gaps);
  const fromIndex = selectRevision(scan.entries, from, (toIndex ?? -1) + 1, "from", gaps);
  const toEntry = toIndex !== undefined ? scan.entries[toIndex] : undefined;
  const fromEntry = fromIndex !== undefined ? scan.entries[fromIndex] : undefined;
  if (toEntry && fromEntry && toEntry.sha256.toLowerCase() === fromEntry.sha256.toLowerCase()) {
    gaps.push("the from and to selectors name the same revision — there is no contract change to compare");
  }
  const revisionsOrdered =
    toIndex !== undefined && fromIndex !== undefined && fromIndex > toIndex;
  if (
    toEntry &&
    fromEntry &&
    toEntry.sha256.toLowerCase() !== fromEntry.sha256.toLowerCase() &&
    !revisionsOrdered
  ) {
    gaps.push("the from revision is not older than the to revision in the producer revision list");
  }

  let fromRead: PinnedAppRead | undefined;
  let toRead: PinnedAppRead | undefined;
  if (fromEntry) {
    fromRead = await readComparedRevision({
      revision: fromEntry,
      entry,
      item,
      index,
      consumerWorkspace: request.consumerWorkspace,
    });
    if (!fromRead.ok) gaps.push(`from ${revisionText(provenanceOfEntry(fromEntry))}: ${fromRead.message}`);
    report.from = fromRead.ok ? fromRead.revision : provenanceOfEntry(fromEntry);
  }
  if (toEntry) {
    toRead = await readComparedRevision({
      revision: toEntry,
      entry,
      item,
      index,
      consumerWorkspace: request.consumerWorkspace,
    });
    if (!toRead.ok) gaps.push(`to ${revisionText(provenanceOfEntry(toEntry))}: ${toRead.message}`);
    report.to = toRead.ok ? toRead.revision : provenanceOfEntry(toEntry);
  }
  const comparisonReady =
    fromEntry !== undefined &&
    toEntry !== undefined &&
    revisionsOrdered &&
    fromEntry.sha256.toLowerCase() !== toEntry.sha256.toLowerCase() &&
    fromRead?.ok === true &&
    toRead?.ok === true;
  const producerPath = displayPath(item.path);
  if (fromRead?.ok === true && toRead?.ok === true && comparisonReady) {
    report.changes = diffProjections(fromRead.projection, toRead.projection, producerPath);
    if (!report.changes.length) {
      gaps.push(
        "the revision content hashes differ, but no visible field or section differs — inaccessible or metadata-only changes are unverified",
      );
    }
  }

  const visibility = visible ?? (() => true);
  const consumerView = consumers.consumersOf(producer, visibility);
  if (consumerView.partial) {
    gaps.push("the consumer graph is partial — some consumers are hidden or unavailable");
  }
  const direct = new Set(consumerView.entries.map((e) => e.qualified.trim().toLowerCase()));
  for (const consumerEntry of consumerView.entries) {
    report.consumers.push(
      await assessConsumer({
        entry: consumerEntry,
        producer,
        request,
        access,
        consumers,
        directory,
        sources,
        ...(workspaceFilesFor !== undefined
          ? { workspaceFiles: workspaceFilesFor(consumerEntry.workspace) }
          : {}),
        scanPositions,
        ...(toIndex !== undefined ? { toIndex } : {}),
        ...(report.to !== undefined ? { to: report.to } : {}),
        ...(toRead?.ok === true ? { toProjection: toRead.projection } : {}),
        producerPath,
        comparisonReady,
        changes: report.changes,
        ...(usesRelation !== undefined ? { usesRelation } : {}),
      }),
    );
  }

  // A look-alike in the caller's own workspace gets an explicit ruled-out row:
  // a shared repo or an unused link is a false positive the report must not confirm.
  const producerRepo = liveRead.projection.fields.repo;
  for (const candidate of access.entries(request)) {
    if (candidate.qualified.trim().toLowerCase() === producer.toLowerCase()) continue;
    if (direct.has(candidate.qualified.trim().toLowerCase())) continue;
    if (!sameWorkspaceName(candidate.workspace, request.consumerWorkspace)) continue;
    const ruledOut = ruledOutCandidate({
      entry: candidate,
      producer,
      ...(typeof producerRepo === "string" ? { producerRepo } : {}),
      directory,
      sources,
    });
    if (ruledOut) report.consumers.push(ruledOut);
  }

  const states = report.consumers.map((consumer) => consumer.state);
  const consumersState = states.length ? combineStates(states) : "ruled_out";
  report.state =
    consumersState === "confirmed"
      ? "confirmed"
      : comparisonReady && report.changes.length > 0 && !gaps.length && consumersState === "ruled_out"
        ? "ruled_out"
        : consumersState === "unverified" || gaps.length > 0 || !comparisonReady
          ? "unverified"
          : consumersState;
  return { ok: true, report };
}

const stateLine = (state: ImpactState): string =>
  state === "confirmed" ? "confirmed" : state === "ruled_out" ? "ruled out" : "unverified";

function evidenceLine(evidence: AppImpactEvidence): string {
  return `    ${evidence.label ?? evidence.kind}: ${oneLine(evidence.text)}${evidence.locator ? ` — ${evidence.locator}` : ""}`;
}

/** Render the report as bounded agent text — evidence and gaps keep their locators. */
export function appImpactLines(report: AppImpactReport): string[] {
  const lines = [
    `impact ${report.producer} — ${stateLine(report.state)} — read-only; no task, pin or deployment changed`,
    `source revisions:`,
    `  from ${revisionText(report.from)}${report.from?.commit ? ` — commit ${report.from.commit.slice(0, 8)}` : ""}`,
    `  to ${revisionText(report.to)}${report.to?.commit ? ` — commit ${report.to.commit.slice(0, 8)}` : ""}`,
  ];
  if (report.changes.length) {
    lines.push("visible contract changes:");
    for (const change of report.changes) {
      lines.push(`  ${change.change} ${change.part} ${change.name} — ${change.locator}`);
    }
  } else {
    lines.push("visible contract changes: none in the accessible projection");
  }
  lines.push(
    "proof coverage limit: a surface counts when its name is a whole word in the proof text, even in a negative or unrelated sentence",
  );
  if (report.consumers.length) {
    lines.push("consumer results:");
    for (const consumer of report.consumers) {
      lines.push(`  ${consumer.summary}`);
      for (const evidence of consumer.evidence) lines.push(evidenceLine(evidence));
      for (const gap of consumer.gaps) lines.push(`    gap: ${oneLine(gap)}`);
    }
  } else {
    lines.push("consumer results: no direct consumers are visible");
  }
  if (report.gaps.length) {
    lines.push("report gaps:");
    for (const gap of report.gaps) lines.push(`  ${oneLine(gap)}`);
  }
  lines.push(
    report.gaps.length || report.state === "unverified"
      ? `overall: ${stateLine(report.state)} — evidence gaps remain; this is not a clean bill of health`
      : `overall: ${stateLine(report.state)}`,
  );
  return lines;
}
