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

## Decisions to confirm with Rocky before P1.1 (defaults in bold)

1. Spike rule: **A, a day ≤ K × the next-biggest day, K = 3**; or K = 2 (notes.md §3 has both).
2. Where the cap shows: **the quantity, daily profit and days-to-clear tooltips name the day and the
   cut; no new cell mark** (red stays for limits, the dotted underline for the blend); or a visible
   marker on the quantity cell when a cap fired (a UI ruling file either way).
3. Observed fills: **left as they are**; or cap them in the same step.
4. Idle: **(c) observed rivals become a seller count, with an `'off'` switch**; or (b) the blend off
   for good; or (a) the old filter back as a red cell that hides nothing.
5. Confirm the diagnosis: were the rows that looked wrong ones whose rivals exceeded the sellers you
   could see in game?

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

### P1.2 page words, persistence, backtest, docs (`public/export.js`, `public/export-persist.js`, `lib/runs.js`, `public/backtest-calc.js`, `scripts/backtest.js`, docs)

- Quantity, daily profit and days-to-clear tooltips gain, when `demandSpike` is set: "biggest day
  2026-11-18: 75,455 units in 12 trades, counted as 900 (3× the next-biggest day)". The quantity
  help and the daily profit help say the rule in one sentence.
- `PREDICTION_FIELDS` gains `dailyDemandUncapped`; the prediction entry gains `demandSpike` (object
  or null; `lib/runs.js` validates its shape, older runs without it still load). Run-file shape in
  README.
- `backtest-calc.js` `demandScore` reports the market volume ÷ predicted demand for both the capped
  and the uncapped figure (two metric lines), so the live machine's report says which K fits.
  Tests beside.
- `docs/export-improvements-plan.md` decision 19 (the rule, the fields, the words);
  `README.md` (the export page's demand sentence); a `docs/ui-decisions/` file for Q2's ruling.

## M2 — observed rivals as sellers

Size sm–md. Agents: opus for P2.1 (hourly-sample subtleties in the paths), sonnet for P2.2.
Review gate: Fable reads the market-stats diff and the worked examples before P2.2.

### P2.1 `public/market-stats.js`, `test/market-stats.test.js`, `public/estimate.js`, `test/estimate.test.js`

- `computeMarketStats` returns `activeSellersObserved`: the number of distinct station sell orders
  with at least one counted event in the window (a re-price while in band, or a first entry below
  the previous sample's best), counted exactly where `repriceEvents` and `undercuts` are counted
  today, each order once. `null` when the events coverage is 0.
- `estimate.js`: `defaultConfig.OBSERVED_RIVALS = 'sellers'` (`'events'` keeps today's rate rule,
  `'off'` disables the rivals blend; `fE` then reads 0 for the mark). With `'sellers'`,
  `rivalsObserved = observed.activeSellersObserved` (a count; `REPRICES_PER_RIVAL_PER_DAY` keeps
  its role in `expectedRelists`). The blend by `fE` is unchanged.
- Tests: one order re-pricing four times over a covered day → 1 seller; two orders → 2; none → 0
  and `censored`; an order that only moved inside an uncovered gap is not counted; `'events'`
  reproduces today's figures exactly; `'off'` gives `rivalsModel` and `observedFractionEvents` 0;
  the share and quantity worked examples of planning/2026-11-29 under the new rule.

### P2.2 page words, docs (`public/export.js`, docs)

- The rivals help: observed rivals are "the sellers the book log saw move their price in the
  observed part of the window" (not undercuts a day). `BLENDED_HELP` unchanged. Nothing changes in
  the saved run's keys (`rivalsObserved` keeps its name; its meaning is recorded).
- `docs/export-improvements-plan.md` decision 20; README; the avg days idle ruling file gains a
  line that the column stays information.

## M3 — the live check (Rocky, with Fable)

After M1 and M2 are on `feature/export-rework` and the live machine has pulled them: a few days of
runs, then `node scripts/backtest.js --since 2026-11-29` there (the 2026-12-20 reminder already
set). Read: the demand ratio capped vs uncapped (choose K), the relist share and quantity verdicts
under `'sellers'` vs the saved runs' `'events'`. Decide K and the rivals rule; amend here.

## Files

`public/estimate.js`, `public/market-stats.js`, `public/export.js`, `public/export-persist.js`,
`lib/runs.js`, `public/backtest-calc.js`, `scripts/backtest.js`, tests beside each,
`docs/export-improvements-plan.md`, `docs/ui-decisions/`, `README.md`. Not touched:
`public/results*.js`, `public/orders*.js`, `public/insights*.js`, `lib/sync.js`, `lib/derive.js`.
