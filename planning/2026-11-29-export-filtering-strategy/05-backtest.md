# M5 — Save every row's prediction; `scripts/backtest.js`

Size: md, two phases. Dependencies: P5.1 none (lands right after M1 so data accrues); P5.2 after
M2 and M4 (it re-estimates with the share and scores the cap variants). Review gate: P5.2's first
summary from the live machine, read with Rocky. Agents: sonnet for P5.1, opus for P5.2.

## Scope

Plan decision 7. A run saves the prediction of every row the table had, not only the copied ones,
so rejected items can be scored later; a script re-estimates saved rows under rule variants and
scores them against the destination history after the run and against the ledger.

Out of scope: changing any rule from the script's findings (that is a decision Rocky takes on the
summary, then a plan amendment); fetching anything but public history.

## P5.1 — every row's prediction with the run (`public/export-persist.js`, `public/export.js`, `lib/runs.js`)

- `buildRun` gains `predictions`: one entry per row in the table at the copy (shown, filtered,
  stocked), `{typeId, name, isAlwaysShow, filteredReason, recommended, recommendation, roi,
  activeDaysFraction, rivals, share, listRoi, …PREDICTION_FIELDS}`, numbers or null; no market
  context for rows that were not copied (`context` stays keyed by the copied rows). `rows`
  (the orders) is unchanged, so every reader of runs keeps working.
- Size: about 450 bytes an entry as built (the figures live in `recommendation` only, not repeated
  flat beside it); `MAX_PREDICTIONS = 6000` (2.6 MB), the page capping at the same figure with the
  filtered rows dropped first so a huge table still saves; `RUNS_MAX_BYTES` (5 MiB since M4 added the
  listing-price figures, about 600 bytes an entry) holds.
  `lib/runs.js` validates the array (absent allowed for older pages) and keeps it when the storage
  budget trims `context`; the run list leaves `predictions` out unless `?predictions=1`, so the
  results page's reads stay small. Tests in `test/runs.test.js` and `test/storage.test.js`.
- README: the run file's shape.

## P5.2 — `scripts/backtest.js` (opus) and `public/backtest-calc.js` (pure scoring, tested)

Inputs: `--data <EFLIP_DATA_DIR>` (default from `.env`), `--since <date>`, `--horizon` (default:
each run's), `--rules today,share,capMean,capMax,capList`. Reads the runs (`lib/runs.js`), the
pooled ledgers, and the destination history per predicted type: from `data/raw/public` when the
hourly sync stored it, else one public ESI request per type through `lib/esi.js` (rate limits
honoured, stored raw first like every other answer).

Per run and prediction, with the history after `copiedAt`:
- **Price held** (per cap rule, from the saved prediction's own figures, no re-estimate): the share
  of rows whose highest sell-side price over the following horizon reached the rule's sell price, and
  the median of `that high ÷ the rule's sell price`. Rules: `capMean` (today: `sellPriceMil`), `capMax`
  (`recentTradeCapMaxMil`, saved by M4), `capList` (`listPriceMil`, saved by M4). Runs saved before
  M4 have only `capMean`.
- **Quantity** (copied rows only, from the ledger via results-calc): realized units sold in the
  horizon ÷ the recommended quantity under `today` and under `share` (re-estimated from the saved
  context, 20 orders a side), medians and the share of rows that sold out.
- **Filters**: among rows a variant rejects ("nothing to buy", the old "too much competition",
  active days below 0.2 / 0.1), the share whose following-horizon price would have cleared the
  run's min ROI against the saved cost/item (missed opportunities); among rows it accepts, the
  share that would not have (wrong accepts). Variants: today's rules and the plan's.
- **Fees**: the realized relist share per unit sold in the window (results-calc `relistShare`) as
  a fraction of the sell price, so decision 3 can be revisited on a number.

Output: one text table per block (rule × metric × n), plus the counts of rows with and without
context and the history requests made. No file the user would read is written outside `--out`.

The pure parts (scoring a prediction against a history slice, re-estimating from a context, the
cap variants) live in `public/backtest-calc.js` (UMD, `node:test`); the script does I/O only.

## Validation

`node --test test/*.test.js` green; `node --check`. On this Mac: the script runs against the
inventory-ui-updates data (no runs → a clear "no runs since …" line). On the live machine: Rocky
runs `node scripts/backtest.js --since 2026-11-01` and pastes the summary; the first summary
decides the cap rule and is recorded in notes.md.

## Definition of done

A run saved by the page carries every row's prediction; the script answers on both machines; the
scoring is unit-tested; README documents the script; the first live summary is in notes.md.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
