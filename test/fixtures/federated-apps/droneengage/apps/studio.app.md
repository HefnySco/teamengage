---
id: studio
title: DroneEngage Studio
status: active
kind: tool
version: 1
repo: droneengage-studio-fixture
aliases: [de studio]
domains: [simulation, verification]
uses: [betaflight-adapter]
---
# DroneEngage Studio

## Integration specification

Studio drives integration tests through the Betaflight adapter. It selects the same adapter for stock hardware and SITL. It uses truth pose and fault controls only as test diagnostics. Production behavior must come from stock telemetry.

## Test rule

A Studio test that depends on truth as feedback is invalid. Assertions may compare truth with stock telemetry, but control decisions must use the production adapter output.
