# src/core/policy/ — delegation policies

Per-App and per-domain autonomy (TE-0797, Stage 4 of the App-as-focus
roadmap). The human declares them in `workspace.yaml` — `app_policies`
(App id, alias or `group:<name>`), `app_groups`, `domain_policies` —
and `effectivePolicy` folds them into the strictest value per field
(`autonomy`, `min_tier`, `review`) with the source of each value. The
workspace `autonomy` (`strict`/`solo`) maps to the default policy. Ops
playbooks and targets never read this — deploy autonomy stays with the
machine and its target.
