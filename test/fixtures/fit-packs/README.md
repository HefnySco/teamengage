# Fit-pack fixtures

The `*.pack.yaml` files are flat fixtures for schema fit tests. They cannot
hold one sibling `skills/` dir per pack without sharing it, so the
pack-scoped skill construct (TE-0520) is proved in
`src/core/pack/pack-skills.test.ts` and in the strategy demo pack instead:
a real pack directory may carry `skills/<pack>-<name>/SKILL.md` beside its
`pack.yaml`, and the loader refuses names outside the pack namespace or
names that collide with kernel skills.
