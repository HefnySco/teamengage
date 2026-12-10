---
name: research-parity
description: >-
  Scores a feature matrix against a reference product: a weighted parity
  score (must 3, should 2, could 1) and the missing must-haves in
  priority order. Each missing must-have becomes a propose call, not a
  markdown list. One standard-library Python tool. Use when a study asks
  how close a product is to its reference, what is missing, or for a
  parity check on features.csv.
---

# research-parity

One tool in this folder, standard-library Python, no installs:

```bash
python3 parity.py features.csv
python3 parity.py features.csv --markdown > parity.md
python3 parity.py features.csv --visual diffs/*.json --markdown > parity.md
python3 parity.py features.csv --fail-under 80
```

The study item names the output folder. Write the report there.

## What parity means here

**Parity means the product does the same job, not that it looks the
same.** The feature score is the number that matters: can a user do
everything they could do in the reference product.

## Step 1: check the matrix

Make sure `features.csv` is current. Every row's `clone` column is
`yes`, `partial` (with a note), `no`, or `skip` (with a reason). `clone`
is the product under study; `original` is the reference product.

## Step 2: score

```bash
python3 parity.py features.csv
```

It weights must 3, should 2, could 1, counts partial as half, and leaves
out `skip` rows and rows where `original` is `no`. It prints: the score,
must-haves done of total, each area weakest first, and the missing list
in priority order. Must-haves not done means the product does not cover
the core job, and the report says so.

## Step 3: fold in screens (optional)

When research-uicheck has written image diffs as JSON, fold them in:

```bash
python3 parity.py features.csv --visual diffs/*.json --markdown > parity.md
```

The overall score becomes 80% features + 20% layout.

## Step 4: turn gaps into work

Each missing must-have becomes a propose call on the study's task bank -
one item per gap, with the matrix row as evidence. Do not leave the gaps
as a markdown list only. A bug you find while checking becomes a propose
call too, tagged as a bug.

## Step 5: the verdict

`parity.md` holds: overall score, feature score, layout score per
screen, missing features in priority order, and a verdict:

- **gap**: any must-have missing
- **covered**: all must-haves done, feature score 80+
- **ahead**: covered, plus features the reference does not have

Give honest numbers. A product at 62% is at 62%.

## Output

`parity.md` in the study output folder. The missing list goes into the
study item's `## Feature Matrix` section. The score and the verdict go
in the study's submit evidence.
