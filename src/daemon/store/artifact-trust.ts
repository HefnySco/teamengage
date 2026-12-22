import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { teHome } from "../../core/config/config.js";
import { writeFileAtomic } from "./atomic.js";

/**
 * TE-0876: one human approval of one exact artifact bytes version. The
 * key is workspace + repo-relative path + sha256 — never the file alone —
 * so a write in the plans repository cannot mint trust, a same-named file
 * in another workspace stays untrusted, and one changed byte withdraws the
 * approval. Records live under the machine-local teHome because the file's
 * author may control the shared repository but not this store.
 */
export interface ArtifactTrustRecord {
  workspace: string;
  path: string;
  sha256: string;
  approved_at: string;
}

const workspaceKey = (workspace: string): string => workspace.trim().toLowerCase();
const approvalKey = (workspace: string, path: string, sha256: string): string =>
  `${workspaceKey(workspace)}\n${path}\n${sha256}`;

export class ArtifactTrustStore {
  private dir: string;

  constructor(home?: string) {
    this.dir = join(teHome(home), "artifact-trust");
  }

  private fileFor(workspace: string, path: string, sha256: string): string {
    const digest = createHash("sha256").update(approvalKey(workspace, path, sha256)).digest("hex");
    return join(this.dir, `${digest}.json`);
  }

  /** Corrupt or partial records answer as absent — trust fails closed. */
  approval(workspace: string, path: string, sha256: string): ArtifactTrustRecord | undefined {
    const file = this.fileFor(workspace, path, sha256);
    if (!existsSync(file)) return undefined;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as Partial<ArtifactTrustRecord>;
      if (
        workspaceKey(data.workspace ?? "") !== workspaceKey(workspace) ||
        data.path !== path ||
        data.sha256 !== sha256 ||
        typeof data.approved_at !== "string"
      ) {
        return undefined;
      }
      return data as ArtifactTrustRecord;
    } catch {
      return undefined;
    }
  }

  async approve(workspace: string, path: string, sha256: string, approved_at: string): Promise<ArtifactTrustRecord> {
    const record: ArtifactTrustRecord = { workspace, path, sha256, approved_at };
    const file = this.fileFor(workspace, path, sha256);
    await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  /** Test and diagnostics helper: valid records only, never throws on bad files. */
  records(): ArtifactTrustRecord[] {
    if (!existsSync(this.dir)) return [];
    const out: ArtifactTrustRecord[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const data = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as ArtifactTrustRecord;
        if (
          typeof data.workspace === "string" &&
          typeof data.path === "string" &&
          typeof data.sha256 === "string" &&
          typeof data.approved_at === "string"
        ) {
          out.push(data);
        }
      } catch {
        // fail closed: a damaged record is not an approval
      }
    }
    return out;
  }
}
