---
te: DE-0001
---
# Connect Studio to Betaflight SITL

**Depends on:** DE-0002
**Touches:** TBD

## Objective

Let Studio run a Betaflight SITL integration test through the production adapter path.

## Acceptance

The test uses MSP_SET_RAW_RC for input. It uses GLOBAL_POSITION_INT and ATTITUDE for feedback. Truth pose appears only in assertions and diagnostics.
