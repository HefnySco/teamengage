#!/usr/bin/env node
// TE-0389 (K6 spike) — the kernel-guard literal scan in report mode over all
// of src/ and web/. The guard test (src/core/pack/kernel-guard.test.ts) scans
// the five kernel folders and fails on a hit; this script scans everything
// and prints each hit with file and line so docs/KERNEL-SURFACES.md can list
// every hard-coded pack word outside the kernel.
//
// The literal set is read from every shipped pack the same way the guard
// reads it (types, statuses, relations), plus two pack vocabularies the
// guard does not scan yet, reported under their own kinds:
//   action — transition action names (`"submit"`, `"accept"`)
//   field  — member access `.name` where name is a relation's stored field
//            (`meta.depends_on`); unquoted, so the guard rule misses it
//
// Usage: node scripts/kernel-surface-report.mjs [--json] [--dir <prefix>]

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import console from "node:console";
import process from "node:process";
import YAML from "yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
const WEB = join(ROOT, "web");

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const dirFlag = argv.indexOf("--dir");
const onlyDir = dirFlag >= 0 ? argv[dirFlag + 1] : null;

// --- the pack vocabulary, read from every shipped pack like the guard does

function packWords() {
  const words = { type: new Set(), status: new Set(), relation: new Set(), action: new Set(), field: new Set() };
  for (const dir of readdirSync(join(SRC, "packs"))) {
    let yaml;
    try {
      yaml = YAML.parse(readFileSync(join(SRC, "packs", dir, "pack.yaml"), "utf8"));
    } catch {
      continue; // not a pack dir or an unreadable file — nothing to scan
    }
    for (const t of yaml.types ?? []) words.type.add(t.id);
    for (const s of yaml.statuses ?? []) words.status.add(s.id);
    for (const r of yaml.relations ?? []) {
      words.relation.add(r.id);
      if (r.field) words.field.add(r.field);
    }
    for (const t of yaml.transitions ?? []) if (t.action) words.action.add(t.action);
  }
  return words;
}

// --- sources: every .ts under src/ (tests excluded) and every .js under
// web/ (web/dist excluded) — the same rule the guard applies, wider folders

function sources() {
  const out = [];
  const walk = (dir, ext, skip) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (skip && skip(p)) continue;
        walk(p, ext, skip);
      } else if (ext(p)) out.push(p);
    }
  };
  walk(SRC, (p) => p.endsWith(".ts") && !p.endsWith(".test.ts"), null);
  walk(WEB, (p) => p.endsWith(".js"), (p) => basename(p) === "dist");
  return out;
}

function basename(p) {
  return p.slice(p.lastIndexOf("/") + 1);
}

// Line and block comments hold prose, not literals — blank them out.
// Unlike the guard's version, newlines are kept so line numbers stay true.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- the scan: quoted literals (the guard's rule) on every line, plus
// `.field` member access for each relation's stored field name

function scan(words) {
  const literalRe = {};
  for (const kind of ["type", "status", "relation", "action"]) {
    literalRe[kind] = [...words[kind]].map((lit) => ({
      lit,
      re: new RegExp(`["']${escapeRe(lit)}["']`, "g"),
    }));
  }
  const fieldRes = [...words.field].map((f) => ({
    lit: f,
    re: new RegExp(`\\.${escapeRe(f)}\\b`, "g"),
  }));

  const hits = [];
  for (const file of sources()) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    if (onlyDir && !rel.startsWith(onlyDir)) continue;
    const lines = stripComments(readFileSync(file, "utf8")).split("\n");
    for (const [kind, entries] of Object.entries(literalRe)) {
      for (const { lit, re } of entries) {
        lines.forEach((line, i) => {
          for (const _ of line.matchAll(re)) {
            hits.push({ file: rel, line: i + 1, kind, lit, text: line.trim().slice(0, 140) });
          }
        });
      }
    }
    for (const { lit, re } of fieldRes) {
      lines.forEach((line, i) => {
        for (const _ of line.matchAll(re)) {
          hits.push({ file: rel, line: i + 1, kind: "field", lit, text: line.trim().slice(0, 140) });
        }
      });
    }
  }
  hits.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return hits;
}

const words = packWords();
const hits = scan(words);

if (asJson) {
  console.log(JSON.stringify(hits, null, 2));
  process.exit(0);
}

// text report: every hit with file and line, then a per-file count
let last = null;
for (const h of hits) {
  if (h.file !== last) {
    last = h.file;
    console.log(`\n${h.file}`);
  }
  console.log(`  ${h.line}\t${h.kind}\t"${h.lit}"\t${h.text}`);
}
console.log("\n# per-file counts");
const byFile = new Map();
for (const h of hits) byFile.set(h.file, (byFile.get(h.file) ?? 0) + 1);
for (const [f, n] of [...byFile].sort()) console.log(`${n}\t${f}`);
console.log(`\n${hits.length} hits in ${byFile.size} files`);
