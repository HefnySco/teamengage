#!/usr/bin/env node
/**
 * te-focus-digest — one conversation → summary + ## Timeline lines + draft asks.
 *
 * Flow: GET /agent/focus_digest/<id> (input) → the workspace's digest model
 * → POST /agent/focus_digest/<id> (write). The model is the local teaboy
 * endpoint unless workspace.yaml sets `digest_model: claude`. A conversation
 * already digested exits early — the daemon skips the write anyway.
 *
 * Usage: node digest.mjs <CONV-ID>
 * Env:   TE_URL (daemon, default http://127.0.0.1:4747), TE_SESSION (token —
 *        without it the script hellos as te-focus-digest)
 */
import { spawnSync } from "node:child_process";
import console from "node:console";
import process from "node:process";

const fetch = globalThis.fetch;

const TE = (process.env.TE_URL ?? "http://127.0.0.1:4747").replace(/\/+$/, "");
const id = process.argv[2];
if (!id) {
  console.error("usage: node digest.mjs <CONV-ID>");
  process.exit(2);
}

const fail = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};

let session = process.env.TE_SESSION;
if (!session) {
  const r = await fetch(`${TE}/agent/hello`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent: "te-focus-digest" }),
  });
  const t = await r.text();
  session = /^token (\S+)/m.exec(t)?.[1];
  if (!session) fail(`hello failed:\n${t}`);
}

const agent = async (tool, body) => {
  const r = await fetch(`${TE}/agent/${tool}/${id}`, {
    method: "POST",
    headers: { "X-TE-Session": session, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const t = await r.text();
  if (!r.ok || t.startsWith("ERROR")) fail(`${tool}: ${t}`);
  return t;
};

const input = JSON.parse(await agent("focus_digest"));
if (input.digested) {
  console.log(`${input.id} is digested already — nothing to add`);
  process.exit(0);
}
if (!input.transcript?.trim()) fail(`${input.id} has no transcript text`);

const prompt = `You are the slicing agent for one captured conversation.
Participants: ${input.participants?.join(", ") || "(none recorded)"}

Transcript:
${input.transcript}

Answer with ONLY a JSON object — no prose, no code fence:
{"summary": "<2-4 sentences — what the thread is and where it stands>",
 "state": "needs_reply" | "waiting_on_them" | "closed",
 "persons": [{"person": "<participant name>", "line": "<what they said or committed>"}],
 "asks": [{"title": "<imperative>", "direction": "i_owe" | "they_owe",
           "person": "<participant name>", "due": "YYYY-MM-DD (optional)"}]}

Rules:
- one persons[] entry per participant; the line says what THEY said, asked or committed
- i_owe: the human owes that person — they_owe: the human waits on them
- state: needs_reply when the last message asks the human something,
  waiting_on_them when the human already replied and waits,
  closed when nothing is open
- asks come from the transcript only — none invented`;

let raw;
if (input.model?.kind === "claude") {
  // digest_command, split on whitespace — prompt goes on stdin
  const parts = (input.model.command ?? "claude -p").split(/\s+/);
  const p = spawnSync(parts[0], parts.slice(1), { input: prompt, encoding: "utf8" });
  if (p.error || p.status !== 0) fail(`claude failed: ${p.error ?? p.stderr}`);
  raw = p.stdout;
} else {
  const r = await fetch(input.model?.endpoint ?? "http://localhost:8080/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "local",
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!r.ok) fail(`model endpoint ${r.status}: ${(await r.text()).slice(0, 400)}`);
  const j = await r.json();
  raw = j.choices?.[0]?.message?.content ?? "";
}

const block = /\{[\s\S]*\}/.exec(raw);
if (!block) fail(`the model returned no JSON:\n${raw.slice(0, 800)}`);
let digest;
try {
  digest = JSON.parse(block[0]);
} catch (e) {
  fail(`the model returned bad JSON: ${e.message}\n${block[0].slice(0, 800)}`);
}

console.log(await agent("focus_digest", { digest }));
