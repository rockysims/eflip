# Done — export page: a less pessimistic estimate

Implemented 2026-11-29 on `claude/export-filtering-strategy-253d59`, each milestone fast-forwarded
onto `feature/export-rework` after a green gate and a browser check; last commit e0d5878 (659 tests,
555 before this plan).

## Outcome

The export page's recommendation charges competition once, as a share of demand, instead of three
times; its fees are the seller's real ones from the ledger (3.75 % tax and 0.6 % listing for Grant,
not 8 % and 2.4 %), with the relists that answer rivals' undercuts charged beside them; items the
regional price had hidden and items with no Amarr sellers at all reach a report; the upside the
current book offers is shown without being acted on; every row's prediction is saved and a backtest
scores the rules against what the market then did.

## Completed work

- M1 (2e03b19): `GET /api/fee-rates`, `lib/fee-rates.js`, results-calc's `feeRates` (newest paired
  sale and listing), the header's fee line, the run's rates on every row and in the saved config,
  active days default 0.1 with a versioned re-seed; two rulings.
- P5.1 (777d4fb): every table row's prediction saved with a run (capped at 6000, filtered rows
  dropped first), the run list without them unless asked.
- M2 (39c748d, 04f2494): rivals count competing sellers and set the share `1 / (1 + rivals)`;
  quantity = demand × share × horizon with no stock subtraction; days to clear = quantity ÷ (demand ×
  share); expected relists = rivals × one re-price a day × horizon, charged at the listing fee rate
  on half the stock and capped at the unit's net; the "too much competition" filter and
  `competingVolume` gone; the words, the saved fields, three rulings.
- M3 (9a2e6f3, a2f002c): Fuzzwork's rejects re-tested against the station books (+376 reports on
  the first run); types with Jita sellers and no Amarr sellers reported behind a Domain buy-order
  gate (2,795 of 3,336; five reached the visible list); the type list de-duplicated; two rulings.
- M4 (e9eb725): "ROI at listing" and "daily profit at listing" columns, the cap sentence on the
  revenue and ROI tooltips, the listing price, the cap and the max-of-highs cap saved for the
  backtest; `RUNS_MAX_BYTES` 5 MiB; one ruling.
- P5.2 (e0d5878): `scripts/backtest.js` and `public/backtest-calc.js`.

## Validation

`node --test test/*.test.js`: 659 pass. Browser checks from this worktree against the dev ledger
after M1, M2, M3 and M4 (two servers, one unconfigured; full Jita → Amarr runs for M3 and M4; the
figures are in notes.md). The backtest ran on this Mac's data directory (no runs: exit 2, nothing
written) and on fixtures; it has not run on the live machine, which holds the saved runs.

## Deviations from the plan

- Rivals and relists were one figure in the spec; the P2.1 review split them (sellers set the
  share, re-prices set the relist charge; `REPRICES_PER_RIVAL_PER_DAY = 1`).
- Relists were out of the estimate in the first plan; Rocky said "Yes, charge relists" after the M1
  review found a relist costs the listing fee on the remaining value and orders relist several times
  a day.
- The listing fee turned out to be 0.6 %, not the assumed 2.4 %: the fee correction was larger
  than planned.
- The no-destination-sellers gate was taken (3,336 candidates); it is loose (84 % pass) and Rocky's
  to tighten.
- `RUNS_MAX_BYTES` 4 → 5 MiB (a prediction is about 600 bytes with the M4 fields).
- The backtest's capMax sells at min(listing, max cap); the `today`/`share` quantity re-estimate
  was not built (runs carry the figures of the rule they were saved under).

## Follow-up work

- Run `node scripts/backtest.js --since 2026-11-29` on the live machine once a few weeks of runs
  with predictions exist; decide the sell price rule (mean, max, listing), the relist constants
  (0.5 of the stock, one re-price a day per rival) and the active days minimum on its tables; record
  the summary in notes.md.
- Tighten or keep the no-destination-sellers gate on the rows it yields (a buy order at the station
  rather than the region, or a minimum bid).
- The orders page's snapshot panel shows a dash beside "competing volume" for runs saved after M2.
- The quantity, days to clear and revenue cells carry the observed mark; ROI and the order totals,
  which follow them, do not.
