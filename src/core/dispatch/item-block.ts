/** TE-0208: the reason prefix the per-item breaker writes — automatic-block guards match it. */
export const AUTO_ITEM_BLOCK = "two failed dispatch runs";

/** The breaker's own block: legacy records can lack the actor, so the reason prefix decides there. */
export function isAutomaticItemBlock(block: { reason: string; actor?: string } | undefined): boolean {
  return (
    !!block &&
    block.reason.startsWith(AUTO_ITEM_BLOCK) &&
    (block.actor === undefined || block.actor === "daemon")
  );
}
