# Jev backtest

Measures whether TypeSafe's Jev classifier could sort a candidate rule into
pass, reject or ask, from the user's request and the before/after pairs in the
review dataset. It only measures: nothing in the workflow calls it.

## Run

```bash
bun install && bunx playwright install chromium   # once
bun scripts/jev-backtest.mjs --dataset /path/to/dataset \
  --calls 3 --margin 0.9
```

The key is `TYPESAFE_API_KEY` in the main checkout's `.env` (gitignored). Setting
it in the environment or passing another file with `--env-file` also works.
The run sends TypeSafe the dataset's screenshots and, from `v5` on, the text of
`prompt.txt` with links, mentions and attachment names removed. Notes, labels,
folder names and file names are never sent.

Add `--offline` to rebuild the report from the cache without a key or any
request. It still needs the same `--dataset` and `--out`.

| Option | Default | Meaning |
|---|---|---|
| `--out` | `tmp/jev-backtest` | images, cache, results and report (gitignored) |
| `--questions` | `v13` | version, `v1` to `v13` (see the version log) |
| `--calls` | `1` | identical requests per item, averaged |
| `--margin` | `1` | pass cutoff as a share of the lowest bad score, for the report tables |
| `--summary` | | print only the comparison table (all margins) |
| `--side` | `all` | `tune` or `held` to run one side of the split |
| `--only` | | comma-separated parts of item ids, for a smoke test |
| `--repeats` | `0` | extra runs on every real rejection and as many approved items |
| `--model` | `jev-1.16.0` | pinned model id |

## Method

- **Items.** Each session root labelled `approve` is an approved candidate and
  each `rejected-N/` a rejected one that shares the root's annotations. A root
  labelled `deny` is rejected too, unless a `rejected-N/` already holds the same
  rule and pairs. Unlabelled roots are left out. Sessions without an annotated
  screenshot, and rejections that were not about the page, are left out.
  Fragile-selector rejections are reported as their own row.
- **Frozen list.** The session names are saved to `manifest.json` on the first
  run. Delete it to take in new sessions.
- **Images.** Every shot is fitted to Jev's 280 to 1568 px limits the same way:
  downscaled, padded with grey, and cut into tiles when very tall. From `v6`,
  `jev-diff.mjs` also finds what differs within a pair and sends enlarged crops.
- **Synthetic bad examples**, built from approved items: every after shot
  replaced by its before (`syn-unchanged`), one pair replaced that way
  (`syn-one-unchanged`), one element's pair removed (`syn-missing-pair`, noisy
  labels), another session's pairs (`syn-other-page`), part of the removed block
  put back (`syn-leftover`) and one of two removals undone (`syn-one-left`).
- **Scoring.** An item's badness is its worst answer. It passes below the low
  cutoff, is rejected above the high one, and is otherwise asked. The low cutoff
  is the margin times the lowest badness of a real or easy synthetic bad example,
  the high one the 95th percentile of approved items.
- **Cross-validation.** Versions are compared leaving one session out: cutoffs
  never come from the session being judged, nor from a synthetic example that
  borrows its screenshots. The questions themselves were chosen after looking at
  all the data, so expect live results to be worse.
- **Held-out split.** By session, 60/40. It was blind only for `v4`.

The price in the report is the standard $0.042 per million input tokens
(https://docs.typesafe.ai/models.md). Output is free.

## Version log

Real rejections passed / approved passed, leaving one session out, at margins
1.0 and 0.9. There are 14 real rejections and 111 approved items. AUC is real
rejections against approved. Figures from one call move by about 10 approved
items between runs, so smaller differences are noise.

| version | change | calls | margin 1.0 | margin 0.9 | AUC |
|---|---|---|---|---|---|
| `v1` | whole-set questions about circled elements | 1 | tuning side only | | 0.85 on tuning |
| `v2` | v1 with context about the loops | 1 | tuning side only | | 0.83 on tuning |
| `v3` | questions per before/after pair | 1 | tuning side only | | 0.79 on tuning |
| `v4` | v3 plus an overlay check | 1 | 1/14, 30 | 1/14, 25 | 0.774 |
| `v5` | request text, one general wording, 10 candidate questions | 1 | 1/14, 57 | 0/14, 52 | 0.829 |
| `v5` | same | 3 | 1/14, 44 | 1/14, 39 | 0.823 |
| `v6` | v5 plus enlarged crops of what differs | 1 | 1/14, 47 | 1/14, 42 | 0.836 |
| `v7` | v6 plus more phrasings, choice and score questions | 1 | 1/14, 40 | 0/14, 33 | 0.792 |
| `v8` | 10 picked questions, one request per pair and one for the item | 1 | 1/14, 61 | 0/14, 54 | 0.838 |
| `v8` | same | 3 | 1/14, 60 | 0/14, 56 | 0.839 |
| `v9` | "a pair may show only one removal", empty areas count, "satisfied" split | 3 | 1/14, 56 | 1/14, 50 | 0.818 |
| `v10` | new questions only: "satisfied" rephrased; before shots alone | 1 | 1/14, 32 | 1/14, 30 | 0.849 |
| `v11` | v8 plus "is a requested thing missing from all before shots?" asked without the after shots | 3 | 1/14, 74 | 0/14, 67 | 0.887 |
| `v12` | per pair, only the enlarged crops: "removed something unasked?", "part still there?" | 1 | 0/14, 35 | 0/14, 33 | 0.817 |
| `v13` | only the four questions that still decide something in `v11` | 3 | 1/14, 77 | 0/14, 73 | 0.891 |

Tried on the saved answers and dropped:

- Choosing the best 1 to 3 questions inside each fold: passes more approved
  items but usually more bad ones too (2 to 4 of 14 real rejections at margin 1.0
  on `v5`, `v6`, `v8` and `v9`; 1 on `v7`).
- A weighted (logistic) combination fitted inside each fold: no better than the
  worst answer.
- Replacing "satisfied" with any of four rewordings: worse.
- Adding any of `v12`'s crop-only questions to `v11`: no gain.

## Final version: `v13`

Three kinds of request, each repeated `--calls` times. The answers are averaged
and the worst one is the item's badness.

**State.** `user_message` (when there is one), `user_screenshots`, and `pairs`
of `before`, `after` and, where the two differ in a small area, `zooms`.

**Shared opening** of the first two requests:

> A user asked for something to be removed from a web page. `user_screenshots`,
> and `user_message` if there is one, show what they want removed. Each entry of
> `pairs` shows the page before and after a change, possibly cropped and at
> another screen size. Where `zooms` is present, it enlarges the areas where that
> pair's two shots differ: the same area before and after.

1. **One request per pair** (`pairs` holds just that pair):
   - `wanted` (bad when no): Look at what `pairs[0].before` shows and
     `pairs[0].after` no longer shows. Is that what the user wanted removed?
   - `remnant` (bad when yes): Does `pairs[0].after` still show a part of what
     was being removed, such as its heading, label, button or empty frame?
2. **One request for the item** (all pairs):
   - `satisfied` (bad when no): Would the user agree that the change removed what
     they asked for and nothing else?
3. **One request without the after shots**, with `before_screenshots` instead of
   `pairs` and this opening:

   > A user asked for something to be removed from a web page.
   > `user_screenshots`, and `user_message` if there is one, show what they want
   > removed. `before_screenshots` show parts of the page before any change.

   - `absent` (bad when yes): Is one of the things the user wants removed missing
     from all of `before_screenshots`?

## What `v13` supports

**Pass or ask only, never reject.** A high score does not separate bad rules
from good ones well enough to reject on:

| reject above | real rejections caught | approved wrongly rejected |
|---|---|---|
| 0.7 | 13/14 | 32/111 |
| 0.8 | 10/14 | 23/111 |
| 0.9 | 6/14 | 4/111 |
| 0.95 | 2/14 | 1/111 |

**Fixed pass cutoff.** Passing an item when its badness is below 0.55, and
asking otherwise, gives:

| passed | count |
|---|---|
| approved | 67/111 |
| real rejections | 0/14 |
| fragile-selector rejections | 0/2 |
| `syn-leftover` | 3/74 |
| `syn-one-left` | 3/17 |
| `syn-missing-pair`, `syn-other-page`, `syn-unchanged` | 0 |

The lowest real rejection scored 0.690. The 0.55 was picked after seeing these
scores.

**Questions and margin chosen inside each fold**, so that neither comes from the
session being judged:

| questions chosen from | real rejections passed | approved passed |
|---|---|---|
| all of `v11`'s | 2/14 | 74/111 |
| `v13`'s four | 0/14 | 73/111 |

The `v11` row is the more honest estimate, because `v13`'s four questions were
themselves picked using all the data. Expect some bad rules to pass in live use.
These two rows come from a one-off analysis of the saved answers, not from the
script.

## Live trial

`jev-check.mjs` scores one candidate folder with `v13` at 3 calls and writes
`jev.json` there. It only says "Jev would pass this" (below 0.55) or "Jev isn't
sure". `jev-score.mjs` holds the method for both scripts.

```bash
bun scripts/jev-check.mjs dataset/<item>/
bun scripts/jev-check.mjs --summary    # verdicts against labels, from the main checkout's dataset/
bun test ./scripts/jev-check.test.mjs  # no request leaves the machine
```

Changing anything in the method means a new version number in `jev-check.mjs`.

## Cost

A `v13` candidate at 3 calls used 82,381 input tokens on average, about $0.0035.
