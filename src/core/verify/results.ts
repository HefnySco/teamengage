import { appendFile, mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { eventFileName } from "../events/log.js";
import type { Event } from "../model/event.js";
import { InvalidError, NotFoundError, ValidationError } from "../model/errors.js";
import { Record as KernelRecord } from "../model/record.js";
import { keyValues } from "../model/refs.js";
import type { Pack } from "../pack/index.js";
import type { Index, IndexedItem } from "../index/index.js";

/**
 * App result records (TE-0443): the file stream a pack declares for the
 * works/fails verdict of one app on one machine and build. The lines are
 * JSON because the pack names a `.jsonl` file; provenance rides the same
 * actor/at/basis shape every kernel record carries.
 */

const MACHINE_KEY = Object.keys({ machine: 0 })[0]!;
const PROOF_KEY = Object.keys({ proof: 0 })[0]!;
const HASH_KEY = Object.keys({ artifact_hash: 0 })[0]!;
const VERDICT_KEY = Object.keys({ verdict: 0 })[0]!;
const WORKS = Object.keys({ works: 0 })[0]!;

const StoredResult = z
  .object({
    at: z.string().optional(),
    actor: z.object({ session: z.string().optional(), machine: z.string().optional() }).optional(),
    basis: z.object({ kind: z.string().optional(), ref: z.string().optional() }).optional(),
    verdict: z.enum(["works", "fails"]),
    machine: z.string().min(1),
    artifact_hash: z.string().min(1),
    proof: z.string().min(1),
  })
  .passthrough();

export type ResultVerdict = keyof { works: 0; fails: 0 };

export interface ResultActor {
  session: string;
  machine: string;
}

export interface ResultWrite {
  app: string;
  verdict: ResultVerdict;
  machine: string;
  artifact_hash: string;
  proof?: string;
  item: string;
  actor: ResultActor;
  at?: string;
}

export interface ResultWriteHost {
  plansDir: string;
  machine: string;
  enqueue<T>(job: () => Promise<T>): Promise<T>;
  logEvent(e: Omit<Event, "seq">): Promise<Event>;
  commitPlanFiles(paths: string[], message: string): Promise<void>;
  onFileWrite?: (absPath: string, content: string | null) => void;
}

type ResultStream = NonNullable<Pack["records"]>[number];

/** The file stream whose fields are a result verdict on a machine and build. */
export function resultStreamOf(pack: Pack | undefined): ResultStream | undefined {
  return (pack?.records ?? []).find(
    (r) =>
      r.storage?.kind === "file" &&
      r.fields?.includes(VERDICT_KEY) &&
      r.fields?.includes(MACHINE_KEY) &&
      r.fields?.includes(HASH_KEY) &&
      r.fields?.includes(PROOF_KEY),
  );
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Resolve an app ref against the id and declared keys of nodes carrying a result stream. */
export function resultNode(index: Index, ref: string): IndexedItem | undefined {
  const direct = index.get(ref);
  if (direct && resultStreamOf(index.packOf(direct))) return direct;
  const wanted = ref.trim().toLowerCase();
  const matches = [...index.items.values()].filter((it) => {
    const pack = index.packOf(it);
    if (!resultStreamOf(pack)) return false;
    return keyValues(pack!, it.meta).some((k) => k.toLowerCase() === wanted);
  });
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  const exact = matches.find((it) => sameName(it.meta.id, ref));
  if (exact) return exact;
  throw new InvalidError(`'${ref}' resolves to more than one app — use the app id`);
}


/** The record file path, with the declared `{node}` expansion and no escape from the plans dir. */
export function resultFileRel(spec: ResultStream, node: string): string {
  const raw = spec.storage?.path;
  if (!raw) throw new ValidationError(`record '${spec.id}' declares no file path`);
  const rel = raw.replaceAll("{node}", node).replaceAll("\\", "/");
  const parts = rel.split("/");
  if (isAbsolute(rel) || parts.includes("..") || parts.some((p) => !p)) {
    throw new ValidationError(`record '${spec.id}' path escapes the plans dir: ${rel}`);
  }
  return rel;
}

const lineBody = (r: z.infer<typeof StoredResult>): string =>
  `${r.verdict} on ${r.machine} — build ${r.artifact_hash} — proof ${r.proof}`;

function parseResultLine(line: string, n: number, stream: string, node: string): KernelRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = StoredResult.safeParse(raw);
  if (!parsed.success) return undefined;
  const r = parsed.data;
  return KernelRecord.parse({
    id: `${stream}:${n}`,
    stream,
    node,
    at: r.at ?? "unknown",
    actor: {
      session: r.actor?.session ?? "unknown",
      machine: r.actor?.machine ?? "unknown",
    },
    basis: {
      kind: r.basis?.kind === "item" || r.basis?.kind === "commit" || r.basis?.kind === "record" ? r.basis.kind : "unknown",
      ...(r.basis?.ref ? { ref: r.basis.ref } : {}),
    },
    body: lineBody(r),
    fields: {
      verdict: r.verdict,
      machine: r.machine,
      artifact_hash: r.artifact_hash,
      proof: r.proof,
      line: n,
    },
  });
}

function resultTimeCmp(a: KernelRecord, b: KernelRecord): number {
  const at = a.at.localeCompare(b.at);
  if (at !== 0) return at;
  const session = a.actor.session.localeCompare(b.actor.session);
  if (session !== 0) return session;
  return Number(a.fields.line ?? 0) - Number(b.fields.line ?? 0);
}

/** Mark the automatic supersede chain: a newer verdict for the same machine+build replaces the previous leaf. */
function markResultSupersedes(records: KernelRecord[]): void {
  const byId = new Map(records.map((r) => [r.id, r]));
  const leaf = new Map<string, KernelRecord>();
  for (const rec of [...records].sort(resultTimeCmp)) {
    const key = `${String(rec.fields.machine ?? "").toLowerCase()}\n${String(rec.fields.artifact_hash ?? "")}`;
    const prev = leaf.get(key);
    if (prev) {
      prev.fields.superseded = true;
      prev.fields.superseded_by = rec.id;
      rec.fields.supersedes_id = prev.id;
    }
    leaf.set(key, rec);
  }
  for (const rec of records) {
    if (rec.fields.superseded !== true) continue;
    let cur = rec;
    for (let n = 0; n < 20; n++) {
      const next = byId.get(String(cur.fields.superseded_by));
      if (!next) break;
      cur = next;
      if (cur.fields.superseded !== true) break;
    }
    rec.fields.live = cur.fields.verdict;
  }
}

/** Parse one app's result stream text. Malformed lines stay on disk and are skipped on read. */
export function parseResultRecords(
  text: string,
  spec: ResultStream,
  nodeId: string,
): KernelRecord[] {
  const out: KernelRecord[] = [];
  const lines = text.split("\n").filter((l) => l.trim());
  for (const [i, line] of lines.entries()) {
    const rec = parseResultLine(line, i + 1, spec.id, nodeId);
    if (rec) out.push(rec);
  }
  markResultSupersedes(out);
  return out;
}

/**
 * Read one app's result stream synchronously. The relation context projection
 * is synchronous and the stream is a small append-only local file.
 */
export function readResultRecordsSync(
  plansDir: string,
  pack: Pack | undefined,
  nodeId: string,
): KernelRecord[] {
  const spec = resultStreamOf(pack);
  if (!spec) return [];
  const abs = join(plansDir, resultFileRel(spec, nodeId));
  if (!existsSync(abs)) return [];
  return parseResultRecords(readFileSync(abs, "utf8"), spec, nodeId);
}

/** Read one app's result stream. Malformed lines stay on disk and are skipped on read. */
export async function readResultRecords(
  plansDir: string,
  index: Index,
  node: IndexedItem,
): Promise<KernelRecord[]> {
  const pack = index.packOf(node);
  const spec = resultStreamOf(pack);
  if (!spec) return [];
  const rel = resultFileRel(spec, node.meta.id);
  const abs = join(plansDir, rel);
  if (!existsSync(abs)) return [];
  return parseResultRecords(await readFile(abs, "utf8"), spec, node.meta.id);
}

/** The last good build is the newest live works verdict for one machine — a fold, never a stored field. */
export function lastGoodBuild(records: KernelRecord[], machine: string): string | undefined {
  const live = records.filter(
    (r) =>
      r.fields.superseded !== true &&
      r.fields.verdict === WORKS &&
      sameName(String(r.fields.machine ?? ""), machine),
  );
  const newest = live.sort(resultTimeCmp).at(-1);
  return typeof newest?.fields.artifact_hash === "string" ? newest.fields.artifact_hash : undefined;
}


/** The one result-carrying app a task resolves to through its target/touches prefixes — undefined when none or ambiguous. */
export function inferredResultApp(index: Index, item: IndexedItem): string | undefined {
  const candidates = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== "string") return;
    const first = v.trim().replace(/^@/, "").split(":", 1)[0]?.trim();
    if (first) candidates.add(first.toLowerCase());
  };
  for (const t of item.meta.targets ?? []) add(t);
  const touches = (item.meta as unknown as Record<string, unknown>).touches;
  for (const t of Array.isArray(touches) ? touches : []) add(t);
  if (!candidates.size) return undefined;
  const matches = new Set<string>();
  for (const node of index.items.values()) {
    const pack = index.packOf(node);
    if (!resultStreamOf(pack)) continue;
    const keys = keyValues(pack!, node.meta).map((k) => k.toLowerCase());
    if (keys.some((k) => candidates.has(k))) matches.add(node.meta.id);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** Append one result record through the daemon's write queue and commit it with its event. */
export async function writeResultRecord(
  host: ResultWriteHost,
  index: Index,
  input: ResultWrite,
): Promise<{ record: KernelRecord; path: string; last_good?: string }> {
  const proof = input.proof?.trim() ?? "";
  if (!proof) {
    throw new InvalidError("a result needs proof — name the verify record, ops job or artifact that proves it").withNext(
      `result ${input.app} {machine:"${input.machine}",artifact_hash:"${input.artifact_hash}",verdict:"${input.verdict}",proof:"verify:<ID>",item:"<ID>"}`,
    );
  }
  const source_item = input.item.trim().toUpperCase();
  if (!source_item) {
    throw new InvalidError("a result needs the source item that made the test").withNext(
      `result ${input.app} {machine:"${input.machine}",artifact_hash:"${input.artifact_hash}",verdict:"${input.verdict}",proof:"${proof}",item:"<ID>"}`,
    );
  }
  if (!index.get(source_item)) throw new NotFoundError(`unknown source item '${source_item}'`);
  const node = resultNode(index, input.app);
  if (!node) throw new NotFoundError(`no app '${input.app}' with a result record stream`);
  const pack = index.packOf(node);
  const spec = resultStreamOf(pack)!;
  const rel = resultFileRel(spec, node.meta.id);
  const at = input.at ?? new Date().toISOString();
  return host.enqueue(async () => {
    const abs = join(host.plansDir, rel);
    await mkdir(dirname(abs), { recursive: true });
    const stored = {
      at,
      actor: input.actor,
      basis: { kind: "item", ref: source_item },
      verdict: input.verdict,
      machine: input.machine,
      artifact_hash: input.artifact_hash,
      proof,
    };
    const line = `${JSON.stringify(stored)}\n`;
    await appendFile(abs, line, "utf8");
    host.onFileWrite?.(abs, null);
    const ev = await host.logEvent({
      ts: at,
      actor: input.actor.session,
      session: input.actor.session,
      item: source_item,
      action: spec.id,
      note: `${input.verdict} on ${input.machine} — ${node.meta.id} @${input.artifact_hash.slice(0, 12)}`,
      data: {
        node: node.meta.id,
        verdict: input.verdict,
        machine: input.machine,
        artifact_hash: input.artifact_hash,
        proof,
      },
    });
    await host.commitPlanFiles(
      [rel, join("events", host.machine, eventFileName(ev.ts))],
      `te: ${node.meta.id} ${spec.id} ${input.verdict} on ${input.machine} by ${input.actor.session}`,
    );
    const records = await readResultRecords(host.plansDir, index, node);
    const record = records.filter((r) => r.body === lineBody(stored)).sort(resultTimeCmp).at(-1)!;
    return { record, path: rel, last_good: lastGoodBuild(records, input.machine) };
  });
}

const actorText = (session: string, machine: string): string =>
  machine === "unknown" || session.includes("@") || session === "unknown" ? session : `${session}@${machine}`;

/**
 * The `why` answer for `why <app> result[:n]`. Returns undefined when the
 * ref does not name a result-carrying node or `what` does not name its
 * result stream, so the ordinary why path keeps its meaning.
 */
export async function resultWhyLines(
  plansDir: string,
  index: Index,
  ref: string,
  what?: string,
): Promise<string[] | undefined> {
  let node: IndexedItem | undefined;
  try {
    node = resultNode(index, ref);
  } catch (e) {
    if (e instanceof InvalidError) throw e;
    return undefined;
  }
  if (!node) return undefined;
  const spec = resultStreamOf(index.packOf(node));
  if (!spec) return undefined;
  const w = (what ?? "").trim().toLowerCase();
  const m = new RegExp(`^${spec.id}(?::(\\d+))?$`).exec(w);
  if (!m) return undefined;
  const records = await readResultRecords(plansDir, index, node);
  if (!records.length) return [`${spec.id} — no results recorded for ${node.meta.id}`];
  const rec = m[1]
    ? records.find((r) => Number(r.fields.line) === Number(m[1]))
    : [...records].sort(resultTimeCmp).at(-1);
  if (!rec) return [`${spec.id} — no result ${m[1]} for ${node.meta.id}`];
  const machine = String(rec.fields.machine ?? "?");
  const hash = String(rec.fields.artifact_hash ?? "?");
  const proof = String(rec.fields.proof ?? "?");
  const lines = [
    `${rec.id} — ${rec.fields.verdict} on ${machine} — build ${hash} — proof ${proof} — by ${actorText(rec.actor.session, rec.actor.machine)} at ${rec.at}` +
      (rec.fields.superseded === true ? ` — superseded by ${rec.fields.superseded_by}` : ""),
  ];
  if (rec.basis.kind === "item" && rec.basis.ref) lines.push(`basis: item ${rec.basis.ref}`);
  else if (rec.basis.kind !== "unknown") lines.push(`basis: ${rec.basis.kind} ${rec.basis.ref ?? "?"}`);
  else lines.push("basis unknown — the stored text predates the Record contract");
  const good = lastGoodBuild(records, machine);
  lines.push(`last good build on ${machine}: ${good ?? "none"}`);
  return lines.slice(0, 3);
}
