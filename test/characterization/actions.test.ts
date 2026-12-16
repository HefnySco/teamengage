/**
 * Characterization: availableActions (TE-0278, B7).
 * The kernel's actions list is a probe through the same transition() a real
 * call runs — the round-trip holds by construction and this test freezes it:
 * every entry's `call` replayed against the item must admit when the entry
 * says ok, and throw the entry's `reason` when it does not.
 */
import { describe, it, expect } from "vitest";
import {
  availableActions,
  transition,
  type ActorKind,
} from "../../src/core/state/machine.js";
import {
  ACTORS,
  ACTOR_KINDS,
  ITEM_TYPES,
  STATUSES,
  agent1,
  claimFor,
  ctxFor,
  metaFor,
} from "./helpers.js";

const ctxForKind = (kind: ActorKind, claimed: boolean) =>
  ctxFor({
    depsDone: true,
    ...(claimed
      ? { claim: claimFor(kind === "agent" ? ACTORS[kind].session : agent1.session) }
      : {}),
  });

// the round-trip is a synchronous CPU burst — yield between cells so a
// loaded worker's RPC channel stays alive, and give it the timeout the
// machine matrix's coverage replay already carries (TE-0817: the skill
// lifecycle rows grew the probe set past the default 60 s, and a loaded
// parity worker doubles it again)
const tick = () => new Promise((r) => setImmediate(r));

describe("availableActions answers what the call does", () => {
  for (const claimed of [false, true]) {
    it(`round-trips every entry — ${claimed ? "claimed" : "unclaimed"} item`, { timeout: 300_000 }, async () => {
      for (const type of ITEM_TYPES) {
        for (const status of STATUSES) {
          for (const kind of ACTOR_KINDS) {
            const actor = ACTORS[kind];
            const meta = metaFor(type, status);
            const ctx = ctxForKind(kind, claimed);
            const where = `${type}/${status}/${kind}/${claimed ? "claimed" : "plain"}`;
            for (const entry of availableActions(meta, actor, ctx)) {
              try {
                transition(meta, entry.call, actor, ctx);
                expect(entry.ok, `${where}: ${entry.action} admitted but listed refused`).toBe(true);
              } catch (e) {
                expect(entry.ok, `${where}: ${entry.action} refused but listed ok`).toBe(false);
                expect(entry.reason, `${where}: ${entry.action} reason`).toBe(
                  e instanceof Error ? e.message : String(e),
                );
              }
            }
            await tick();
          }
        }
      }
    });
  }

  it("a refused ui-hinted entry draws only hints marked refused", () => {
    // a claimed in_review item: release refuses (wrong status) and its hint
    // is marked `refused`; accept is ok and draws enabled
    const meta = metaFor("task", "in_review");
    const ctx = ctxFor({ depsDone: true, claim: claimFor(agent1.session) });
    const list = availableActions(meta, ACTORS.human, ctx);
    const release = list.find((a) => a.action === "release")!;
    expect(release.ok).toBe(false);
    expect(release.ui!.length).toBe(1);
    const hold = list.find((a) => a.action === "hold")!;
    // in_review admits a hold but the bar draws nothing (statuses scope)
    expect(hold.ok).toBe(true);
    expect(hold.ui).toBeUndefined();
  });
});
