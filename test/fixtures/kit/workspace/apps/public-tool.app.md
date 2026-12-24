---
id: public-tool
title: Public Tool
status: stub
kind: module
repo: git@github.com:HefnySco/prv_camera.git
public: true
public_repo: git@github.com:HefnySco/prv_camera.git
build: npm run build
run: te public-tool
cwd: /home/private/public-tool
links:
  upstream: https://private.example.com/public-tool
machines:
  - builder
deploy_targets:
  - prod
aliases:
  - public-tool
domains:
  - teamengage
skill: public-skill
---

# Public Tool

## Purpose

Open camera module for contributors.

<!-- apps-from-repos:begin -->
## On machines

- builder — prod
<!-- apps-from-repos:end -->

<!-- apps-from-repos-state: eyJpZCI6InB1YmxpYy10b29sIn0= -->

## Verification

Run the public test suite.
