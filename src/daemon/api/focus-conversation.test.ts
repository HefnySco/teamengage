import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cpSync, mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./events.js";
import { registerApiRoutes } from "./api.js";

/**
 * TE-0697: POST /api/focus/conversations against the real Focus demo pack —
 * pasted chat, .eml and .mbox each land conversation document(s) plus a
 * `.transcript.md` sidecar under conversations/, From/To/Cc resolve
 * against person keys, an unknown address lands exactly one draft person
 * in the inbox across captures, and the secret scan refuses a leaky paste.
 */

let home: string;
let wsRoot: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const here = dirname(fileURLToPath(import.meta.url));
const demoFocus = join(here, "..", "..", "..", "demos", "focus");

function post(path: string, body: unknown) {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const convDir = () => join(wsRoot, "conversations");
const people = () =>
  readdirSync(join(wsRoot, "people")).map((f) => ({
    file: f,
    text: readFileSync(join(wsRoot, "people", f), "utf8"),
  }));

const eml = (id: string, subject: string, opts: { from?: string; to?: string; cc?: string; refs?: string } = {}) =>
  [
    `From sara@focus.example  Fri Dec 04 10:00:00 2026`,
    `From: ${opts.from ?? "Sara Haddad <sara@focus.example>"}`,
    `To: ${opts.to ?? "Me <me@home.example>"}`,
    opts.cc ? `Cc: ${opts.cc}` : undefined,
    `Subject: ${subject}`,
    `Date: Fri, 04 Dec 2026 10:00:0${id.slice(-1)} +0200`,
    `Message-ID: <${id}@mail.example>`,
    opts.refs ? `References: ${opts.refs}` : undefined,
    "",
    `body of ${id}`,
    "",
  ]
    .filter((l): l is string => l !== undefined)
    .join("\n");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-focus-conv-"));
  wsRoot = join(home, "focus-ws");
  cpSync(demoFocus, wsRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.name", "t"], { cwd: wsRoot });
  execFileSync("git", ["add", "-A"], { cwd: wsRoot });
  execFileSync("git", ["commit", "-m", "init"], { cwd: wsRoot });

  const ws = resolveWorkspace(wsRoot, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["demo_focus", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);

  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("POST /api/focus/conversations (TE-0697)", () => {
  it("needs text or path", async () => {
    expect((await post("/api/focus/conversations", {})).status).toBe(400);
    expect((await post("/api/focus/conversations", { text: "   " })).status).toBe(400);
    expect((await post("/api/focus/conversations", { path: "nope.eml" })).status).toBe(404);
  });

  it("a pasted chat becomes one conversation with its transcript file", async () => {
    const res = await post("/api/focus/conversations", {
      text: "Sara: did the deck go out?\nOmar: not yet — waiting on legal",
      title: "deck status",
    });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { conversations: { id: string; title: string; file: string }[] };
    expect(saved.conversations).toHaveLength(1);
    const conv = saved.conversations[0];
    expect(conv.id).toMatch(/^CON-\d+$/);
    const abs = join(wsRoot, conv.file);
    expect(existsSync(abs)).toBe(true);
    // the sidecar keeps the raw words; the doc declares it under ## Artifacts
    const sidecar = abs.replace(/\.md$/i, ".transcript.md");
    expect(existsSync(sidecar)).toBe(true);
    expect(readFileSync(sidecar, "utf8")).toContain("waiting on legal");
    expect(readFileSync(abs, "utf8")).toContain("## Artifacts");
    // the list endpoint shows the new conversation
    const list = (await (await api("/api/focus/conversations")).json()) as {
      conversations: { id: string; kind: string; state: string }[];
    };
    const row = list.conversations.find((c) => c.id === conv.id);
    expect(row?.kind).toBe("chat");
    expect(row?.state).toBe("needs_reply");
    // the transcript endpoint pages the raw text
    const t = (await (
      await api(`/api/focus/conversations/${conv.id}/transcript?page=1`)
    ).json()) as { page: number; pages: number; text: string };
    expect(t.page).toBe(1);
    expect(t.text).toContain("did the deck go out?");
  });

  it("the secret scan refuses a paste that leaks a key", async () => {
    const before = readdirSync(convDir()).filter((f) => f.endsWith(".conversation.md")).length;
    const res = await post("/api/focus/conversations", {
      text: "ops: the old aws key AKIA1234567890ABCDEF still works",
    });
    expect(res.status).toBe(400);
    const msg = (await res.json()) as { error?: string };
    expect(JSON.stringify(msg)).toContain("secret-looking");
    // nothing landed — the file count is what it was before the refused paste
    expect(readdirSync(convDir()).filter((f) => f.endsWith(".conversation.md"))).toHaveLength(before);
    // sensitive: true keeps the text and tags the artifact
    const kept = await post("/api/focus/conversations", {
      text: "ops: the old aws key AKIA1234567890ABCDEF still works",
      sensitive: true,
      title: "leaky paste",
    });
    expect(kept.status).toBe(200);
  });

  it("an .eml maps From, To and Cc onto existing persons by email key", async () => {
    const res = await post("/api/focus/conversations", {
      text: eml("m1", "contract sign-off", {
        from: "Sara Haddad <sara@focus.example>",
        to: "Omar <omar@focus.example>",
        cc: "Sara's work <sara.haddad@telco.example>",
      }),
      filename: "signoff.eml",
    });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as {
      conversations: { id: string; title: string; participants: string[] }[];
      persons: { id: string; name: string }[];
    };
    const conv = saved.conversations[0];
    expect(conv.title).toBe("contract sign-off");
    // both addresses are Sara's keys — she lands once, Omar by his address,
    // and the unknown To: "Me" of other tests is absent here
    expect(conv.participants).toEqual(expect.arrayContaining(["Sara", "Omar"]));
    // every address resolved — no draft persons this time
    expect(saved.persons).toHaveLength(0);
  });

  it("an .mbox with three threads makes three conversations", async () => {
    const mbox = [
      eml("m1", "budget question", { refs: undefined }),
      eml("m2", "Re: budget question", { refs: "<m1@mail.example>" }),
      eml("m3", "lunch friday"),
      eml("m4", "printer is down again"),
      eml("m5", "Re: lunch friday", { refs: "<m3@mail.example>" }),
    ].join("\n");
    const file = join(wsRoot, "inbox.mbox");
    writeFileSync(file, mbox);
    const res = await post("/api/focus/conversations", { path: "inbox.mbox" });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { conversations: { id: string; title: string }[] };
    expect(saved.conversations).toHaveLength(3);
    expect(saved.conversations.map((c) => c.title).sort()).toEqual([
      "budget question",
      "lunch friday",
      "printer is down again",
    ]);
  });

  it("an unknown sender lands exactly one draft person — a second capture adds none", async () => {
    const before = people().length;
    const res = await post("/api/focus/conversations", {
      text: eml("m9", "hello from a stranger", { from: "Ghost Writer <ghost@elsewhere.example>" }),
      filename: "ghost.eml",
    });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { persons: { id: string; name: string }[] };
    // the eml also addresses "Me <me@home.example>" — already drafted by the
    // earlier test, so only the stranger is new
    expect(saved.persons).toHaveLength(1);
    const after = people();
    expect(after.length).toBe(before + 1);
    const draft = after.find((p) => p.text.includes("ghost@elsewhere.example"));
    expect(draft).toBeTruthy();
    expect(draft!.text).toContain("status: draft");

    // a second capture naming the same address makes no second card
    const res2 = await post("/api/focus/conversations", {
      text: eml("m10", "still me", { from: "Ghost <ghost@elsewhere.example>" }),
      filename: "ghost2.eml",
    });
    expect(res2.status).toBe(200);
    const saved2 = (await res2.json()) as { persons: { id: string }[] };
    expect(saved2.persons).toHaveLength(0);
    expect(people().length).toBe(before + 1);
  });
});
