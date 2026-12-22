---
id: be-sitl
title: Standalone Betaflight SITL
status: active
kind: module
version: 2
repo: betaflight-sitl-fixture
run: ./betaflight_SITL.elf --model quad --lockstep
aliases: [betaflight sitl, flight sim]
domains: [betaflight, sitl, simulation]
publishes:
  - to: [droneengage]
    fields: [title, version, repo, run]
    sections: [Contract, Simulation diagnostics]
---
# Standalone Betaflight SITL

## Contract

The production interface uses only stock Betaflight messages:

- MSP_SET_RAW_RC carries pilot input in ANGLE mode.
- GLOBAL_POSITION_INT carries position feedback with time_boot_ms in milliseconds.
- ATTITUDE carries attitude feedback.
- MSP_RAW_IMU carries stock inertial feedback when firmware supplies it.

The same message contract applies to stock hardware and to SITL. Host, port and UART wiring are environment settings. They are not behavior changes. Lockstep mode does not change the production message set.

## Simulation diagnostics

Truth pose output and fault injection are simulator diagnostics for tests. MSP2_POSITION_ESTIMATE (0x3013) is a private diagnostic command in this fork. It is not a stock firmware capability. It reports the controller estimate when that estimate exists. It is not ground truth. No production consumer may use truth, fault controls or 0x3013 as feedback.

## Physics

The fixture model stands in for the fork physics work. It names the interface boundary only. It does not model a real flight dynamics implementation.
