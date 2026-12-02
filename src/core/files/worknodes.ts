import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import YAML from "yaml";
import type { Pack } from "../pack/index.js";
import { typeSpec } from "../pack/index.js";
import { ValidationError } from "../model/errors.js";
import { scanDocumentFiles } from "./documents.js";
import type { WorkNode, WorkNodeStore } from "../state/work.js";

/** Same temp → fsync → rename → dir-fsync write order the daemon store uses. */
function writeFileAtomicSync(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dfd = openSync(dir, "r");
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
}

function templatePath(root: string, template: string, node: WorkNode): string {
  const rel = template.replaceAll(/\{([a-zA-Z0-9_]+)\}/g, (_m, field: string) => {
    const value = node[field];
    if (typeof value !== "string" || value === "") {
      throw new ValidationError(`node '${node.id}' has no '${field}' for its document path`);
    }
    return value;
  });
  return join(root, rel);
}

/**
 * YAML-document persistence for mutable work nodes (TE-0475 / K9-2). The
 * type's `files` glob supplies reads; its `document.path` template supplies
 * writes. The file stores node fields only — `type` is path data, not file
 * data. Nothing in this class names a pack type, status or relation.
 */
export class YamlWorkNodeStore implements WorkNodeStore {
  constructor(
    readonly root: string,
    readonly pack: Pack,
    readonly recordWriter?: (node: WorkNode, stream: string, record: Record<string, unknown>) => void | Promise<void>,
  ) {}

  read(id: string): WorkNode | undefined {
    for (const type of this.pack.types) {
      if (type.files === undefined) continue;
      for (const scanned of scanDocumentFiles(this.root, this.pack, type)) {
        if (scanned.node === undefined) continue;
        const meta = scanned.node.meta;
        if (meta.id !== id) continue;
        // stored fields only — the document reader's derived defaults and
        // kernel convenience fields are not part of the mutable YAML node
        const derived: Record<string, unknown> = {};
        if (type.document?.sha256 !== undefined) derived[type.document.sha256] = meta[type.document.sha256];
        return {
          ...scanned.node.source,
          ...derived,
          id: String(meta.id),
          type: type.id,
          status: String(meta.status),
        } as WorkNode;
      }
    }
    return undefined;
  }

  write(node: WorkNode): void {
    const type = typeSpec(this.pack, node.type);
    const template = type?.document?.path;
    if (type?.files === undefined || template === undefined) {
      throw new ValidationError(`type '${node.type}' declares no writable document path`);
    }
    const path = templatePath(this.root, template, node);
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key !== "type" && value !== undefined) data[key] = value;
    }
    writeFileAtomicSync(path, YAML.stringify(data));
  }

  appendRecord(node: WorkNode, stream: string, record: Record<string, unknown>): void | Promise<void> {
    if (this.recordWriter === undefined) throw new ValidationError(`record stream '${stream}' has no writer`);
    return this.recordWriter(node, stream, record);
  }
}

/** Read one writable YAML node by absolute path, stamping its declared type. */
export function readYamlWorkNode(path: string, type: string): WorkNode {
  const data = YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return { ...data, type } as WorkNode;
}
