---
name: research-recon
description: >-
  Maps one product against a reference product from public sources only:
  a screen inventory, user flows, a component list, an inferred data
  model and a feature matrix (features.csv, must/should/could). The
  first step of a research pack study. Use when the study asks what a
  product does, which screens it has, how a user moves through it, or
  how it compares to the reference product.
---

# research-recon

The other research skills read what this skill writes. A bad map means a
bad study, so take the time here.

The study item names the output folder. Write every file there:

```
features.csv    the feature matrix (template: features.csv in this folder)
recon.md        the recon map (template: recon-map.md in this folder)
screens/        reference screenshots of the products. Research only.
```

## The rules, before anything else

This skill compares **functionality and UX patterns**. It studies what a
product does and how a user moves through it. It does not take anything
a product owns.

- **Public sources and your own accounts only.** Never log into an
  account that is not yours. Never ask for a password. Never get past a
  paywall or a login.
- **Reading, not scraping.** No crawlers, no bulk downloads, no loops.
- **No source code, no private APIs.** Do not read or save JavaScript
  bundles. Do not decompile a binary. Do not log network calls. Public
  API docs are fine to read.
- **Check the terms.** Some products forbid use of an account to study
  them for a competing product. Say so and work from public sources
  only.
- **Screenshots are reference.** They live in `screens/` and never ship.
- **Every count states its sample size.** Write how many pages, reviews
  or screenshots each number rests on.

## Step 1: scope

Ask three things, or propose answers and get a yes:

1. **Which products.** The product under study and the reference
   product. The study item's `subject` names the reference product.
2. **Which slice.** "All of X" is not a study. "X's pages, blocks and
   sharing" is. Default to the core loop: the one flow users pay for.
3. **Who it is for.** A business, a niche, a product to sell.

## Step 2: list the sources

Build a sources table first, with a URL on every row. Stamp each row
with the date you read it. In order of value:

| source | what it gives you |
| --- | --- |
| help center / docs | the most complete feature list there is, and the settings |
| pricing page | which features matter (they gate them) |
| changelog | what was added recently, what the team thinks is important |
| app store listing | screenshots of every key screen, the pitch, ratings |
| public walkthrough videos | real flows, click by click |
| marketing site | positioning, the core loop in their words |
| your own account | the real thing, every state, driven by you |
| public API docs | the data model, almost for free |

## Step 3: screen inventory

One row per screen, per product. IDs are stable: S01, S02... Every other
file refers to them.

`ID | screen | route or how you get there | purpose | key components | states seen`

States matter: empty, loading, filled, error, permission denied, mobile.
An empty state you did not record is an empty state you will not
compare.

## Step 4: user flows

F01, F02... Each one is a goal and the screens it passes through:

```
F01 Guest books a meeting
    S07 booking page -> S08 pick a time -> S09 details form -> S10 confirmed
    edge: no slots this week, time zone differs, slot taken while filling the form
```

Count the clicks on the happy path. It is the number to compare.

## Step 5: components

Every repeated UI part: buttons, inputs, date pickers, modals, tables,
toasts, nav. Name, variants, states, which screens use it.

## Step 6: inferred data model

Entities, fields and relationships, each with its evidence and a
confidence:

```
Booking  id, event_type_id, start_at, end_at, guest_name, guest_email,
         status (confirmed | cancelled | rescheduled), answers (json)
         evidence: S09 form fields, S10 confirmation, help article "Cancel a booking"
         confidence: high
```

Mark guesses as guesses.

## Step 7: feature matrix

Write `features.csv` (columns: feature, area, priority, original, clone,
notes). Priority is must / should / could. `original` says the reference
product has the feature. `clone` says the product under study has it:
yes, partial (with a note), no, or skip (with a reason). research-parity
scores it.

## Step 8: what cannot be compared

List it honestly, as `skip` rows with a reason: licensed content, the
network and its users, data the product owns, partner deals, hardware,
regulated licences.

## Step 9: size the difference

Screens, flows, entities, and the hard parts (realtime, sync, payments,
calendar or email integrations, offline). Give a size: S (a weekend of
study), M (a few weeks), L (a quarter), XL (rescope it).

## Output

`recon.md` and `features.csv` in the study output folder. Copy the
sources table into the study item's `## Sources` section and the matrix
summary into `## Feature Matrix`. End with a five-line summary: the core
loop, screen and flow counts, the three hardest parts, what is out of
scope, and the next step: research-parity.
