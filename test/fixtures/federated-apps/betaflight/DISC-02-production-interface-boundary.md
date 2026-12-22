---
te: BE-0013
---
# Keep the production interface identical on stock hardware and SITL

## Decision

The DroneEngage adapter must not change behavior when the aircraft is a simulator. Stock firmware messages carry production feedback. Simulator truth and fault controls stay test diagnostics.

## Boundary

MSP2_POSITION_ESTIMATE (0x3013) is a private diagnostic command in the fork used by this fixture. It is not a stock Betaflight capability. It reports the controller estimate when that estimate exists. It is not ground truth. Production consumers must not use it.

## Reason

If the consumer uses simulator truth as feedback, a test can pass while the production path has no equivalent input. The same adapter contract must serve stock hardware and SITL.
