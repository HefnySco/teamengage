---
te: BE-0002
---
# Standalone Betaflight SITL with built-in physics

**Depends on:** nothing
**Touches:** TBD

## Objective

Run Betaflight SITL without an external simulator. Keep MSP and MAVLink telemetry on TCP UART endpoints. Add a truth pose output and a fault input for tests. Support more than one aircraft instance.

## Testable interface

- MSP_SET_RAW_RC carries pilot input in ANGLE mode.
- GLOBAL_POSITION_INT and ATTITUDE carry stock telemetry.
- The truth pose output is a diagnostic stream for assertions.
- The fault input accepts motor out, GPS loss, RC loss and low battery events.
- `-I n` selects an instance, offsets ports and selects a MAVLink system id.
- `--home lat,lon,alt,hdg` selects the start position.
- `--speedup N` selects the simulation rate. Lockstep mode removes wall-clock coupling.

## Acceptance

A consumer can use the same production adapter contract on stock hardware and on SITL. Simulation-only data stays outside that contract.
