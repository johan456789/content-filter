# Jev backtest

Measures whether TypeSafe's Jev classifier could sort a candidate rule into
pass, reject or ask, from the annotated screenshots and the before/after pairs
in the review dataset. It only measures: nothing in the workflow calls it.

## Run

```bash
bun install && bunx playwright install chromium   # once
bun scripts/jev-backtest.mjs --dataset /path/to/dataset \
  --env-file /path/to/.dev.vars --repeats 4
```

The key comes from `TYPESAFE_API_KEY`, in the environment or in `--env-file`.
The run sends the dataset's screenshots to TypeSafe. Notes, labels, folder
names and file names are never sent.

Add `--offline` to rebuild the report from the cache without a key or any
request. It still needs the same `--dataset` and `--out`.

| Option | Default | Meaning |
|---|---|---|
| `--out` | `tmp/jev-backtest` | images, cache, results and report (gitignored) |
| `--questions` | `v4` | question set: `v1` to `v4` |
| `--side` | `all` | `tune` or `held` to run one side of the split |
| `--only` | | comma-separated parts of item ids, for a smoke test |
| `--repeats` | `0` | extra calls per item on every real rejection and as many approved items |
| `--model` | `jev-1.16.0` | pinned model id |

## Method

- **Items.** Each session root is an approved candidate and each `rejected-N/` a
  rejected one that shares the root's annotations. Sessions without an annotated
  screenshot, and rejections that were not about the page, are left out.
  Fragile-selector rejections are reported as their own row.
- **Frozen list.** The session names are saved to `manifest.json` on the first
  run. Delete it to take in new sessions.
- **Images.** Every shot is fitted to Jev's 280 to 1568 px limits the same way:
  downscaled, padded with grey, and cut into tiles when very tall.
- **Synthetic bad examples**, built from approved items: every after shot
  replaced by its before (`syn-unchanged`), one pair replaced that way
  (`syn-one-unchanged`), one element's pair removed (`syn-missing-pair`, noisy
  labels) and another session's pairs (`syn-other-page`).
- **Scoring.** An item's badness is its worst check. It passes below the low
  cutoff, is rejected above the high one, and is otherwise asked. The low cutoff
  is the lowest badness of any bad example (apart from `syn-missing-pair`), the
  high one the 95th percentile of approved items.
- **Split.** By session, 60% tuning and 40% held out. Question sets were compared
  on tuning sessions only. The cross-validated table leaves one session out at a
  time; its question set was still picked on the tuning sessions.

The price in the report is the standard $0.042 per million input tokens
(https://docs.typesafe.ai/models.md). Output is free.
