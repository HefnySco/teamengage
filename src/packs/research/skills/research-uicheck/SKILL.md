---
name: research-uicheck
description: >-
  Compares screen layouts between a product and its reference product
  with imgdiff.py (structure, not colour) and checks colour contrast in
  a token file against WCAG AA with contrast.py. Two standard-library
  Python tools. Use when a study asks whether screens match, where a
  layout differs, or whether a palette passes contrast.
---

# research-uicheck

Two tools in this folder, both standard-library Python, no installs:

```bash
python3 imgdiff.py reference.png studied.png --out diff.png
python3 imgdiff.py reference.png studied.png --json > diffs/screen.json
python3 contrast.py tokens.json
python3 contrast.py "#6b7280" "#ffffff"
```

The study item names the output folder. Write every file there.

## What a layout score means

**A match means the information sits in the same places, not that the
colours match.** Layout mode turns both screenshots into edge maps, cuts
them into a grid and compares where things are. Colour is ignored on
purpose - two products brand the same layout differently.

## Step 1: layout diff

For each key screen, take two screenshots at the **same viewport**
(1440x900 desktop, 390x844 mobile) in the **same state** (same data
shape, same tab open). The reference product's shots come from public
pages or your own account - save them under `screens/`. The studied
product's go under `screens-studied/`, or the names the study item
gives.

```bash
python3 imgdiff.py screens/S07.png screens-studied/S07.png --out diffs/S07.png
```

It reports the score (matches 90+, close 75+, partly 50+, different),
the regions that differ (in the reference's pixel coordinates, biggest
first), and a height difference when one page is much longer. Retina and
non-retina screenshots compare fine: both are scaled to the same width.

`--mode pixel` is exact comparison. Use it for same-product regressions
(a screen today against last week), not against the reference.

`--json` writes the report a scoring tool can read. research-parity
folds the JSON scores into its overall number.

## Step 2: contrast check

Fill `tokens.json` (template in this folder) with the colours under
study: colour roles, not raw brand colours. List every text and
background pair in `pairs`, then:

```bash
python3 contrast.py tokens.json
```

AA is the floor: 4.5:1 for body text, 3:1 for large text and for input
borders and focus rings. It exits 1 on a failure. Fix it in the tokens,
not per component.

## Step 3: behaviour diff

Walk each flow in both products and compare what the scores cannot see:
clicks to finish the core flow, what happens on errors, what is
remembered between visits. Fewer clicks than the reference is a finding
worth keeping. Write each difference as: flow, reference does, studied
product does.

## Step 4: turn defects into work

Each layout defect or contrast failure becomes a propose call on the
study's task bank - one item per defect, with the diff image or the
failing pair as evidence. Do not leave them as a markdown list only.

## Output

The diff images and JSON under `diffs/`, the contrast report, and the
top differences. The results feed the study's submit evidence.
