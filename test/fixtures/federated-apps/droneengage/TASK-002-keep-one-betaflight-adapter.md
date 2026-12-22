---
te: DE-0002
---
# Keep one Betaflight adapter for hardware and SITL

**Depends on:** nothing
**Touches:** TBD

## Objective

Keep one production adapter contract for stock hardware and SITL. Do not add a simulator-only feedback path.

## Acceptance

The adapter reads only stock Betaflight messages in production. Simulation truth and fault controls stay outside the production feedback path.
