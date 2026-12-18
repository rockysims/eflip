---
kind: plan
size: md
depth: roadmap
status: in-progress
started: 2026-12-11
repo: eflip
created: 2026-12-10
adr: none
---

# One big day is not demand; rivals are sellers, not events

Size `md`: a rule in `public/estimate.js` and its tests, a seller count in `public/market-stats.js`
and its tests, tooltip and help words in `public/export.js`, saved-run fields, a backtest check on
the live machine, docs. No ADR: lasting decisions go into `docs/export-improvements-plan.md`.
Discovery and the measured candidates: [notes.md](notes.md).

## Goal

Rocky (2026-12-10): items look good on the export page because one anomalously big purchase day
inflated the demand; and the figures should lean on how recently sellers moved ("days idle") rather
than on "avg days idle", which becomes information. See notes.md §4 for what is actually in the
formulas: neither column is; the change that answers the ask is to the observed rivals term.

Terms (the page's own words where it has them):
- **daily demand**: units a day the destination sells on the sell side, recency-weighted over the
  last 30 days of regional history, blended with the book log's fills where covered.
- **spike cap** (new): a day's volume counts at most `SPIKE_CAP_MULTIPLE` × the next-biggest day in
  the 30-day window. Two big days both stand.
- **rivals**: the expected number of sellers who will undercut us; sets the share 1 ÷ (1 + rivals),
  the quantity, the relists.
- **observed rivals** (changed): the distinct in-band destination sell orders that re-priced, or
  arrived below the best, in the covered part of the stats window; today it is undercut events a
  day ÷ `REPRICES_PER_RIVAL_PER_DAY`.

Acceptance:
- A type with one day of 75,455 units among days of a few hundred shows a daily demand formed as
  if that day had 3× the next-biggest day; its quantity tooltip names the day, its volume, its
  trades and what it was counted as; the saved run carries the uncapped demand beside the capped.
- Two big days in the window are both counted in full.
- One in-band seller who re-prices four times a day over a fully covered window is 1 observed
  rival, not 4; two such sellers are 2; a seller who never moved is 0.
- With `OBSERVED_RIVALS: 'off'` the rivals are the per-order recency model alone and the page's
  rivals cell carries no observed mark.
- "Avg days idle" is unchanged.
- `node --test test/*.test.js` is green (Node 24; a worktree needs the node_modules symlink).

Out of scope: the observed fills (a spike inside the book log's 3–5 day window; notes.md §1, left
until the backtest or Rocky's experience says it matters), the price-side cap, the "seller updated
too recently" filter (removed at Rocky's ask on 2026-11-25; not restored unless he says so),
tuning `REPRICES_PER_RIVAL_PER_DAY`, the insights and results pages.

## Decisions (notes.md §6)

Settled 2026-12-10: K = 3 (Q1); the cap shows in the tooltips, no new cell mark (Q2); the observed
fills are capped too (Q3); the observed rivals keep counting re-prices, because time on top is what
matters and a seller who re-prices four times as often is four times the competition (Q4; the
"sellers" proposal is withdrawn); the work moves to master (Q6, M0).

Settled 2026-12-10, third round (notes.md §8): M2 is confirmed, the per-order rivals weight becomes a
re-price rate read off each order's idle time, scored against today's decay rule by the backtest
before it replaces it; Rocky's cadence: on 2026-12-11 he chose to keep the assumption of once a day (`OUR_REPRICES_PER_DAY = 1`; the twice-a-day figures in notes.md §8 are superseded); M0's merge is
done (origin/master = 2a777d4, a fast-forward). Still open: the first backtest read (M3), and the
start, which Rocky has not yet given.

## M0 — retire `feature/export-rework` (merged 2026-12-10)

Rocky merged feature/export-rework into master (origin/master 2a777d4, the same tip). Left: the live
machine's checkout switches to master (its shell still showed feature/export-rework); CLAUDE.md's
"claude/* merges into feature/*" line is Rocky's to reword. This branch descends from 2a777d4 and
goes to master by its own PR when green. Memory updated.

## M1 — the spike cap (done 2026-12-11: 2cee2ac, 3adbb61; the runner-up reads as at least 1 unit, notes.md §11)

Size sm. Agents: sonnet for P1.1 (a bounded rule with worked numbers), sonnet for P1.2. Review
gate: Fable reads the estimate diff and the tooltip words before P1.2 is merged.

### P1.1 `public/estimate.js`, `test/estimate.test.js`

- `defaultConfig.SPIKE_CAP_MULTIPLE = 3` (a non-finite or ≤ 0 value disables the cap).
- In `calcDemand`, after the profitable considered days are known and before the weighting: among
  those days' `highVolume`, the biggest counts at most `SPIKE_CAP_MULTIPLE × the second-biggest`
  (with one profitable day, no cap: there is no runner-up). Only the biggest day can be cut, by
  construction. The price side (`destSellPrices`) is untouched.
- `calcDemand` returns, beside `dailyDemand`, `dailyDemandUncapped` (the same weighting on the raw
  volumes) and `spike`: `null`, or `{date, volume, orderCount, countedAs}` (the day's `order_count`
  from history; `countedAs` the capped high-side volume, rounded) when a cap fired.
- Report: `dailyDemandModelUncapped` (2 dp) and `demandSpike` (the object or null). The blended
  `dailyDemand` follows the capped model as today; nothing else moves.
- Tests: one spike day is cut to 3× the runner-up and the demand follows; two big days stand; one
  profitable day is never capped; `SPIKE_CAP_MULTIPLE: 0` restores today's figures exactly; the
  report's new fields; the realistic regression fixture's figures (expected to be unchanged if it
  holds no spike; assert either way). Worked example: days of 300, 250, 200 and one of 75,455 →
  the big day counts 900.

### P1.1b `public/market-stats.js`, `test/market-stats.test.js` (the observed fills)

- The same rule on the book log: over the volume-covered sample pairs of the window, the pair with
  the most fills counts at most `SPIKE_CAP_MULTIPLE` × the next-biggest pair (`computeMarketStats`
  takes the multiple as an option; the page passes the run's). Pairs are of uneven length (five-minute
  watch samples beside hourly ones), so P1.1b's design note says whether to compare raw units or
  units per hour of the pair; raw units unless the tests show a watch-sampled type being clipped
  wrongly. `vanishedUnitsPerDay` is reported beside and not blended, so it is not capped.
- Returns `fillsPerDay` (capped), `fillsPerDayUncapped` and `fillSpike` (`null`, or `{from, to,
  units, countedAs}`); the estimate blends the capped figure and reports `dailyDemandObservedUncapped`
  and `fillSpike` beside `demandSpike`.
- Tests: one 300-unit drop among pairs of 0–5 is counted as 15; two big pairs stand; a window of one
  covered pair is never capped; multiple 0 restores today's figures.

### P1.2 page words, persistence, backtest, docs (`public/export.js`, `public/export-persist.js`, `lib/runs.js`, `public/backtest-calc.js`, `scripts/backtest.js`, docs)

- Quantity, daily profit and days-to-clear tooltips gain, when `demandSpike` is set: "biggest day
  2026-11-18: 75,455 units in 12 trades, counted as 900 (3× the next-biggest day)", and when
  `fillSpike` is set: "biggest observed fill 300 units (11-19 14:00–15:00), counted as 15". The
  quantity help and the daily profit help say the rule in one sentence.
- `PREDICTION_FIELDS` gains `dailyDemandUncapped`; the prediction entry gains `demandSpike` and
  `fillSpike` (object or null; `lib/runs.js` validates its shape, older runs without it still load). Run-file shape in
  README.
- `backtest-calc.js` `demandScore` reports the market volume ÷ predicted demand for both the capped
  and the uncapped figure (two metric lines), so the live machine's report says which K fits.
  Tests beside.
- `docs/export-improvements-plan.md` decision 19 (the rule, the fields, the words);
  `README.md` (the export page's demand sentence); a `docs/ui-decisions/` file for Q2's ruling.

## M2 — "days idle" as a re-price rate (done 2026-12-11: 3adbb61 and the backtest comparison commit; 'decay' stays live until M3; notes.md §7, §10–11)

Size sm–md. Agent: opus (the noise of a one-shot rate estimate needs judgment). Review gate: Fable
reads the worked examples before any page words change. The new rule runs beside today's until M3's
second read says it is better: `RIVAL_MODEL: 'rate' | 'decay'` in `defaultConfig`, `'decay'` the
default until then, so the saved runs carry today's figures and the backtest re-estimates under
`'rate'`.

- `defaultConfig`: `OUR_REPRICES_PER_DAY = 1` (Rocky's cadence, once a day; takes over the "our rate" role of
  `REPRICES_PER_RIVAL_PER_DAY`, which goes), `RIVAL_RATE_CAP = 12` (a day), `RIVAL_MIN_IDLE_HOURS = 1`,
  `RIVAL_MODEL`.
- Under `'rate'`: each destination sell order's rate = `min(RIVAL_RATE_CAP, 1 ÷ (2 × max(idleDays,
  1 h)))`; `R_model = Σ proximity × rate`; `R_observed = undercutsPerDay` (unchanged in form); `R` the
  blend by `fE` as today; `rivals = R ÷ OUR_REPRICES_PER_DAY` so the column keeps its meaning
  ("rivals, in units of us") and `share = 1 ÷ (1 + rivals) = OUR ÷ (OUR + R)`; `expectedRelists =
  DAYS_TO_COMPLETE × OUR × (1 − e^(−R ÷ OUR))` (we answer an undercut at our next check: ≈ R × H when
  R is small, never above OUR × H). Under `'decay'`: today's figures exactly, with `REPRICES_PER_RIVAL_PER_DAY`'s
  1 read from `OUR_REPRICES_PER_DAY`'s place only where it must to stay identical (the test pins it).
- Report: `rivalsModel`, `rivalsObserved`, `rivals`, `share`, `expectedRelists` as today, plus
  `rivalModel: 'rate' | 'decay'` so a saved run says which rule it used.
- Tests: idle 12 h → rate 1, rivals 1, share 1/2; 3 h → rate 4, rivals 4, share 1/5; 10 days →
  rate 0.05; 5 min reads as 1 h → 12 (the cap); the share and quantity worked examples of
  planning/2026-11-29 re-stated under both models; `'decay'` reproduces today's fixture figures
  exactly; relists at R = 0.2 ≈ 0.2 × H and at R = 40 ≈ 1 × H.
- `backtest-calc.js`: a quantity re-estimate under `'rate'` beside the saved `'decay'` (the script
  already re-estimates saved rows under rule variants), so M3's second read compares them.
- Page (only once `'rate'` becomes the default): the rivals help says the rule ("each seller's chance
  is their re-price rate, read off how long since they touched their order, against your once a
  day"); the quantity help's share sentence; docs decision 20. Until then no page words change.
- Watch: the rate reading raises active sellers' weight (3 h idle reads 4 where today reads 0.97) and
  lowers idle ones' faster. M3 decides; do not switch the default on judgment.

## M3 — the live check (Rocky, with Fable; the only open step)

Two reads. First, now, before M1 (still pending on 2026-12-10: the paste was the region-book and
storage reports, not this): `node scripts/backtest.js --since 2026-11-29` on the live machine
(eleven days of runs) to see what slowed the turnover (notes.md §6, Q5): the demand ratio (spikes),
the `old` vs `plan` filter verdicts (the relaxed restrictions), the relist share (competition).
Second, after M1 and M2 are on master and the live machine has pulled them: a few more days of runs,
the same command (the 2026-12-20 reminder). Read the demand ratio capped vs uncapped (confirm K) and
the quantity verdicts under `'rate'` vs `'decay'`; if `'rate'` wins, a small follow-up flips the
default and lands the page words. Amend here.

**Read 2026-12-18 (notes.md §14):** 'decay' stays live; 'rate' recommends more, not less. K is not
readable until the post-cap runs score (2026-12-22/23). New finding: predicted share 0.83 vs realized
0.27 median, relists under-predicted; the sold-out split is needed before sizing a change. Backtest
follow-ups: the split by sold-out, the re-estimate check with the run's own cap state, a guard on the
re-estimated means.


## Files

`public/estimate.js`, `public/market-stats.js`, `public/export.js`, `public/export-persist.js`,
`lib/runs.js`, `public/backtest-calc.js`, `scripts/backtest.js`, tests beside each,
`docs/export-improvements-plan.md`, `docs/ui-decisions/`, `README.md`. Not touched:
`public/results*.js`, `public/orders*.js`, `public/insights*.js`, `lib/sync.js`, `lib/derive.js`.

## M4 — the observed demand in days, over 30 days with recency weighting (added 2026-12-17; notes.md §12–13) — done 2026-12-17, gate 745

Size sm–md. Agents: sonnet for P4.1 (market-stats: a bounded data change), opus for P4.2 (the cap
with the model as the floor, in the estimate), sonnet for P4.3 (page words, persistence, docs).
Review gate: Fable reads the estimate diff and re-runs the 3,000-unit example before P4.3.

Why: with the region book on, the book log covers the whole stats window, so the observed fills
replace the 30-day history entirely, and a one-day spree of 3,000 units spread over hourly samples
passes the per-pair cap. Rocky, 2026-12-17: a 50-a-day type with one 3,000 day recommended 2,649.

Acceptance:
- That type: the observed demand counts the 3,000 day as at most 3 × the next-biggest observed day,
  and never above 3 × the history model's (capped) daily demand when the window holds fewer than two
  other days with fills; with 50-a-day history the recommendation comes out near 5 days × ~55 × share.
- The observed demand reads the last 30 days of the book log (`VOLUME_WINDOW_DAYS = 30`, the history
  model's span), whatever the horizon, each day weighted by the history model's recency weight
  (half-life 30 days); avg days idle, rivals and the events coverage keep max(days to clear, 3).
- The quantity tooltip's "biggest observed fill" line becomes "biggest observed day 2026-12-15:
  3,000 units, counted as 165", and the "demand N% observed" mark reads the 14-day coverage.
- Runs saved before M4 still load and the backtest still scores them.

### P4.1 `public/market-stats.js`, `test/market-stats.test.js`, `lib/api.js`, `test/sync-api.test.js` (sonnet)

- `computeMarketStats` takes `volumeWindowDays` (default = `windowDays`) and reads the volume
  figures (fills, vanished, stock trend, volume coverage) over that window, the events over
  `windowDays` as today. The per-pair cap and `spikeCapMultiple` go (the cap moves to the estimate,
  P4.2). New: `fillsByDay`: `[{date (UTC), units, coveredHours}]` for every UTC day the volume window
  touches, from the covered pairs (a pair that straddles midnight splits its units by time).
  `fillsPerDay` stays = Σ units ÷ covered days (uncapped now); `fillsPerDayUncapped` and `fillSpike` go.
  Measure: `POST /api/market-stats` for a few hundred types at a 30-day volume window on this Mac's
  data (region book off, so the in-play types only), and report the time; say if a cache is needed.
- `POST /api/market-stats` takes `volumeWindowDays` (1–60) beside `windowDays`; `spikeCapMultiple`
  goes. Tests for the split pair, the two windows, the coverage fractions per window.

### P4.2 `public/estimate.js`, `test/estimate.test.js` (opus)

- One cap, `capDays(days, floorUnits, K)`: among day volumes, the biggest counts at most
  K × max(second-biggest, floorUnits, 1). History: `calcDemand` as today (floor 1). Observed:
  `observed.fillsByDay` capped with `floorUnits = dailyDemandModel` (the capped history figure), then
  `dailyDemandObserved = Σ counted ÷ Σ coveredHours × 24`; `fillSpike` → `{date, units, countedAs}`
  formed here. Blend as today with `fV` = the volume window's fraction.
- Report: `dailyDemandObservedUncapped` kept (now computed here); `fillSpike` keeps its name with
  the new shape (date, units, countedAs; no from/to). Tests: Enduring Electronics (notes.md §13) end to end: sell-side
  history days of 133, 61, 65, 96 and the 3,000 day (2 trades), observed days ≈ 40–150 with the 3,000
  on 2026-12-15, full coverage → the observed day counts 3 × max(runner-up observed day, model day),
  demand in the tens a day, recommended ≈ 5 × that × share, not thousands; the floor from the model when the window has one other day; `fillsByDay`
  absent (older stats) → observed demand from `fillsPerDay` as today, uncapped, with a comment.

### P4.3 page, persistence, backtest, docs (sonnet)

- `public/export.js`: `VOLUME_WINDOW_DAYS = 30` sent as `volumeWindowDays`; the "biggest observed
  fill" words become "biggest observed day"; `coverageWords` and the demand mark read the volume
  window's coverage; the helps say 30 days. `lib/runs.js`: `fillSpike`'s new shape validated, the
  old shape (from/to) still accepted. Backtest: nothing new (the uncapped line stands). Docs:
  decision 21; README (the window sentence); the 2026-11-25 window ruling gains a line.
