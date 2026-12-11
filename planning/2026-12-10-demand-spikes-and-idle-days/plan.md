---
kind: plan
size: md
depth: roadmap
status: proposed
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

Open (notes.md §7): whether "days idle in the formulas" means the per-order rivals weight becoming a
re-price rate read off each order's idle time (M2 below is a sketch until Rocky confirms), and Rocky's
own re-price cadence, which that model needs as a constant.

## M0 — retire `feature/export-rework`

One PR on GitHub, feature/export-rework → master, merged by Rocky (master only ever receives PR
merges). Then: new worktrees come from master; the live machine's checkout switches to master; this
branch rebases or merges onto master and goes to master by its own PR when green. Memory and
CLAUDE.md's "claude/* merges into feature/*" line are updated to match. Nothing in the code.

## M1 — the spike cap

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

## M2 — "days idle" as a re-price rate (sketch; confirm notes.md §7 first)

Size sm. Agent: opus (the noise of a one-shot rate estimate needs judgment). Review gate: Fable
reads the worked examples before any page words change.

- `defaultConfig`: `OUR_REPRICES_PER_DAY` (Rocky's cadence; replaces the implicit 1 in
  `REPRICES_PER_RIVAL_PER_DAY`'s role as "our rate"), `RIVAL_RATE_CAP` (12 a day), `RIVAL_MIN_IDLE_HOURS`
  (1). `rivalWeight = proximity × min(RIVAL_RATE_CAP, 1 ÷ (2 × max(idleDays, minIdle))) ÷ OUR_REPRICES_PER_DAY`.
  `RIVAL_RECENCY_DECAY` goes (or stays as a `'decay'` mode behind a `RIVAL_MODEL` config so the backtest
  can score both: decide at planning).
- `rivalsObserved = undercutsPerDay ÷ OUR_REPRICES_PER_DAY` (unchanged in form); `expectedRelists`
  uses the same constant. The blend is unchanged.
- Tests: idle 12 h → 1 rival; 3 h → 4; 10 days → 0.05; 5 min reads as 1 h → 12 (the cap); the
  share and quantity worked examples of planning/2026-11-29 re-stated; `'decay'` mode reproduces
  today's figures exactly.
- Page: the rivals help says the rule ("each seller's chance is their re-price rate, read off how
  long since they touched their order, against yours"); docs decision 20.

## M3 — the live check (Rocky, with Fable)

Two reads. First, now, before M1: `node scripts/backtest.js --since 2026-11-29` on the live machine
(eleven days of runs) to see what slowed the turnover (notes.md §6, Q5): the demand ratio (spikes),
the `old` vs `plan` filter verdicts (the relaxed restrictions), the relist share (competition).
Second, after M1 and M2 are on master and the live machine has pulled them: a few more days of runs,
the same command (the 2026-12-20 reminder). Read the demand ratio capped vs uncapped (confirm K) and
the quantity verdicts under the new rivals rule. Amend here.

## Files

`public/estimate.js`, `public/market-stats.js`, `public/export.js`, `public/export-persist.js`,
`lib/runs.js`, `public/backtest-calc.js`, `scripts/backtest.js`, tests beside each,
`docs/export-improvements-plan.md`, `docs/ui-decisions/`, `README.md`. Not touched:
`public/results*.js`, `public/orders*.js`, `public/insights*.js`, `lib/sync.js`, `lib/derive.js`.
