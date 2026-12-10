---
name: research-voices
description: >-
  Collects what a product's real users say in public reviews (app
  stores, G2, Capterra, Trustpilot, Reddit, Hacker News, the product's
  own feature-request board), then ranks what they hate, what is missing
  and what is unsolved. Every quote is real, verbatim and linked. Use
  when a study asks what users complain about, what features they ask
  for, or where the gaps are.
---

# research-voices

One tool in this folder, standard-library Python:

```bash
python3 reviews.py reviews.csv --out feedback.md
python3 reviews.py reviews.csv --json
python3 reviews.py reviews.csv --themes my-themes.json
```

The study item names the output folder. Write every file there.

## The rules, which are not negotiable

- **Never fabricate.** No invented reviews, quotes, ratings, counts,
  users or sources. If a source cannot be reached, say so and move on.
  If there are 14 reviews, say 14.
- **Every quote is verbatim and linked.** Copied exactly from the page,
  with the URL of the review or thread. `reviews.py` drops any row
  without a link.
- **Reading, not scraping.** Read review pages the way a person does and
  copy rows into the sheet. No scraping against sites whose terms forbid
  it. Official public feeds and APIs are fine within their terms:
  Apple's customer reviews RSS feed
  (`https://itunes.apple.com/us/rss/customerreviews/id=<APP_ID>/sortBy=mostRecent/json`),
  the Hacker News Algolia API (`hn.algolia.com/api/v1/search?query=...`),
  Reddit's official API under its terms.
- **Reviewers are not your testimonials.** Their words are research.
- **Every count states its sample size.**

## Step 1: collect

Aim for 100+ reviews across at least three sources, recent first:

| source | where |
| --- | --- |
| App Store | the app page, Ratings and Reviews, See All; or the RSS feed above |
| Google Play | the listing, See all reviews, sort by newest |
| G2, Capterra, Trustpilot | the product's review pages, filter to 1 to 3 stars too |
| Reddit | search "X alternative", "switched from X", "X sucks", "X vs" |
| Hacker News | the Algolia API or site search, same queries |
| the product's own board | its public roadmap or feature-request board and the vote counts |
| its changelog | what it shipped, so you do not report what is already fixed |

Each row in `reviews.csv`: `source,url,date,rating,text`, text copied
exactly. Read the 3 and 4 star reviews too. "Love it, but..." is where
the best findings hide.

## Step 2: rank

```bash
python3 reviews.py reviews.csv --out feedback.md
```

It sorts reviews into themes (`themes.json` in this folder - edit it for
the product's category), weights low ratings and recent reviews higher,
marks themes with fewer than 3 reviews or only one source as thin, lists
every request in the users' own words, and surfaces low ratings that
matched no theme. Read that last list by hand. It is often the best
part.

## Step 3: three lists

From `feedback.md`, write three ranked lists. Each item: the problem in
one line, how many reviews, how many sources, one or two linked quotes.

1. **What they hate.** Complaints about things the product does.
2. **What is missing.** Features people ask for by name.
3. **What is unsolved.** Whole jobs or groups the product ignores.

Thin themes are listed as thin. Do not present three angry comments as a
trend.

## Step 4: turn findings into work

Each missing feature and each clear bug becomes a propose call on the
study's task bank - one item per finding, with the linked quotes as
evidence. Do not leave them as a markdown list only.

## Output

`reviews.csv` and `feedback.md` in the study output folder. The three
lists go into the study item's `## Complaints` section. The summary
states the sample size and goes in the study's submit evidence.
