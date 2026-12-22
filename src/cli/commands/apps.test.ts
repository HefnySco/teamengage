import { describe, expect, it } from "vitest";
import { runAppsLink } from "./apps.js";
import type { AppLinkWriteResult } from "../../daemon/links/app-link-write.js";

/** CLI parsing and formatting for the human-only App-link command. */
describe("te apps link command", () => {
  it("builds the link request and formats the publication hint", async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const result: AppLinkWriteResult = {
      target: "owner:sim",
      name: "sitl",
      dry_run: true,
      consumer: {
        workspace: "consumer",
        app_id: "adapter",
        file: "apps/adapter.app.md",
        changed: true,
        diff: "diff consumer",
      },
      producer: {
        workspace: "owner",
        app_id: "sim",
        file: "apps/sim.app.md",
        changed: false,
        requested: false,
        published: false,
      },
      publish_command: "te apps link adapter owner:sim --name sitl --publish Purpose --ws consumer",
    };
    const [code, text] = await runAppsLink(
      [
        "adapter",
        "OWNER:SIM",
        "--name",
        "sitl",
        "--purpose",
        "Observer bridge",
        "--publish",
        "Purpose,Endpoints",
        "--publish-fields",
        "version",
        "-dry-run",
        "--ws",
        "CoNsUmEr",
      ],
      async (method, path, body) => {
        calls.push({ method, path, body });
        return result;
      },
    );

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].path).toBe("/api/apps/link?ws=CoNsUmEr");
    expect(calls[0].body).toEqual({
      consumer_app: "adapter",
      target: "OWNER:SIM",
      name: "sitl",
      purpose: "Observer bridge",
      publish: ["Purpose", "Endpoints"],
      publish_fields: ["version"],
      dry_run: true,
    });
    expect(text).toContain("dry run: link consumer:adapter -> owner:sim as sitl");
    expect(text).toContain("content is not published");
    expect(text).toContain(result.publish_command!);
  });

  it("prints the daemon refusal text and returns a nonzero exit", async () => {
    const err = Object.assign(new Error("workspace 'nowhere' is not registered on this machine"), {
      code: "NOT_FOUND",
    });
    const [code, text] = await runAppsLink(["adapter", "nowhere:sim"], async () => {
      throw err;
    });
    expect(code).toBe(3);
    expect(text).toContain("ERROR NOT_FOUND");
    expect(text).toContain("nowhere");
  });
});
