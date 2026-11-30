---
kind: plan
size: lg
depth: roadmap
status: done
repo: eflip
created: 2026-11-29
completed: 2026-11-29
commit: e0d5878
adr: none
---

# Export page: a less pessimistic estimate that still rejects the clear losers

Size `lg`: five milestones, each small enough to run as its own implementation pass. No ADR: this
repo records lasting decisions in `docs/*-plan.md` and `docs/ui-decisions/`, and this plan adds to
both.

## Goal

Rocky (2026-11-29): "we may be filtering excessively / too pessimistically ... recommended
quantity subtracts competition rather than assuming I'll compete with them for an equal share of
the volume ... revenue/item assumes an average sell price even if the real sell price is
potentially much higher ... I have a hunch we're filtering out some good opportunities."

The export page's recommendation and ranking stop charging competition three times and stop
assuming fees the seller does not pay, show the upside the current book offers without acting on
it, let items with no destination sellers reach a report, and gain a backtest that scores every
rule against what the market did afterwards, so the remaining pessimism is chosen on evidence.

Acceptance:
- Revenue per item is after the sales tax, the listing fee and the expected relists (one per rival,
  on half the stock), and the tooltips say so.
- Quantity and days to clear follow a share of demand, `1 / (1 + rivals)`, with no stock
  subtraction; the "too much competition" filter is gone; the rivals column stays.
- The report header names the sales tax and listing fee the estimate used, their source (the
  newest paired rows of the selling character's ledger, or the defaults) and when they were paid.
- A row whose book is priced above the recent-trade cap shows the ROI and the daily profit it would
  earn at the listing price, as columns and in the tooltips; the sell price rule itself is unchanged
  until the backtest.
- A type with source station sell orders and none at the destination station gets a report; the
  Fuzzwork rejects are re-tested against the station books once they are loaded.
- The active days column's default minimum is 0.1 and the filter stays.
- Every row's prediction is saved with a run, and `scripts/backtest.js` scores the sell price rule,
  the share model and the filters against the destination history after each run and the ledger.
- Every figure stays traceable: the estimate stays pure and tested, terms are defined where first
  shown, colour never carries meaning alone.

## Scope

In: `public/estimate.js`, `public/export.js`, `public/export.html`, `public/export-persist.js`,
`lib/runs.js`, `lib/api.js` (one route), `public/results-calc.js` (expose two fee rates), a new
`lib/fee-rates.js`, a new `scripts/backtest.js`; tests beside each; `docs/export-improvements-plan.md`,
`docs/ui-decisions/`, `README.md`.

Out: the orders, results and insights pages (except that insights' calibration keeps working), the
demand model (recency-weighted sell-side volume on profitable days, buy-fill days excluded), the
ordinary-price buckets, the 10 % hauling reward (it matches every finished courier in the ledger:
reward = 10 % of collateral), the min ROI floor (a Run input, Rocky's lever), structure markets,
source-side history, relist fees in the estimate (decision 3 says why).

## Discovery

See [notes.md](notes.md): the live rules, where each leans low, the ledger measurements (Grant's
realized prices against history, the implied 3.75 % sales tax, the 10 % courier reward), Rocky's
answers of 2026-11-29 and the rough edges.

## Decisions (Rocky, 2026-11-29: every default accepted)

1. **Share of demand replaces subtraction.** We always list below every destination order (the
   sell price is at most the cheapest listing − 0.01), so at listing nothing is ahead of us; the
   competition is the undercutting that follows, and Rocky undercuts back ("yes I undercut").
   With `r` expected undercutters over the horizon the sellers alternate at the front, so our share
   of the station's sell-side demand is `s = 1 / (1 + r)`:
   - `rivals` (the column and the share) counts competing sellers: `fE × undercutsPerDay ÷
     REPRICES_PER_RIVAL_PER_DAY + (1 − fE) × Σ rivalWeight` over the destination sell orders
     (`rivalWeight`, recency × proximity, unchanged). An active rival re-prices about once a day
     (`REPRICES_PER_RIVAL_PER_DAY = 1`), so the observed daily undercut rate stands in for the number
     of active rivals. Rivals is known before the walk now (today's observed part used days to
     clear, after it). Amended 2026-11-29 at the P2.1 review: the first cut counted undercut events
     over the horizon, which made one busy seller ten rivals.
   - demand cap `= dailyDemand × s × H`, walked up the source book as today (ROI floor, spend cap,
     1-unit floor, stop reasons unchanged); `horizonVolume = floor(cap)`.
   - days to clear `= volume ÷ (dailyDemand × s)`; daily profit follows. Days of supply (in-band
     stock ÷ demand) is unchanged: it is about the price step-up, not about us.
   - `competingVolume` leaves the estimate and the tooltips; saved runs keep the key, null from now.
   Worked example, demand 10/day, horizon 5: one active seller holding 30 units → today 20 units,
   now 25; the same seller idle 20 days → today 20, now 49; three active sellers → today 0, now 12.
2. **The "too much competition" filter goes.** Its job (rivals + 1 > ROI and daily profit
   < 3M × rivals) is done by the share, which already lowers quantity and daily profit as rivals
   rise. `applyFilters` keeps `no report`, `nothing to buy`, `not profitable`; `limitBreaches`
   keeps `daysToClear` only; the rivals cell no longer turns red; no rivals maximum is seeded (the
   column's min/max filter is there for the owner, per the 2026-11-25 column-filters ruling).
3. **Fee rates come from the ledger, newest first.** Rocky: "it's the most recent rate that should
   be used (not the average)". Sales tax = the implied rate of the newest sell paired with its
   `transaction_tax` row (results-calc rule 4 already pairs them; `observedTaxRate` is the newest);
   listing fee = the newest sell order's first matched `brokers_fee` ÷ (its price at listing ×
   `volume_total`). Both for the linked character with the newest sale at the destination station,
   else any linked character's newest, else the defaults 8 % and 2.4 %. The page reads them when
   Run is pressed (`GET /api/fee-rates?stationId=`), shows them in the report header with source
   and date, passes `SELL_TAX = salesTax + listingFee` to the estimate, and saves them in the run's
   `config` (the fields exist). **Relists are charged** (amended 2026-11-29 after M1's review; Rocky:
   "Yes, charge relists"): a relist costs about the same as the listing, the listing fee rate on the
   value still unsold, whatever the price change, and Grant's orders relist many times (one order:
   nine times in three days; 274 broker rows on 122 sales). Each expected rival is answered by one
   re-price a day over the horizon (`expectedRelists = rivals × REPRICES_PER_RIVAL_PER_DAY × H`), so
   the estimate charges `expectedRelists × listing fee rate × sell price × 0.5` per unit (half: the
   stock left, on average, when a re-price comes) as `relistCostPerItem`, taken off revenue per item
   beside the tax and the listing fee and never past it (revenue stays at or above 0); it lands with
   M2, since rivals is its figure. M5 reports the realized relist share per unit so the 0.5, the one
   re-price a day and the rival count are checked.
4. **Active days: default minimum 0.1, filter kept** (Rocky: "drop to 0.1 but keep it"). A
   one-time re-seed moves the stored minimum only where it is still the old seed, 0.2.
5. **Triage: Fuzzwork first, the station books second, no destination sellers is not a reject.**
   Fuzzwork stays the first pass so rows stream in before the books load. Once both station books
   are in memory, its rejects (negative spread, slim margin, no destination price) are re-tested
   with station prices: a spread that clears min ROI gets a report, and a type with source station
   sell orders and no destination station sell orders gets a report (the estimate values it from
   history). P3.1 measures how many that is; if the pass-through runs into the thousands (a history
   request each), P3.2 gates it on a Fuzzwork Domain buy order existing for the type.
6. **The listing-price upside is shown, not acted on.** Two columns, blank without destination
   orders: "ROI at listing" = revenue at (cheapest listing − 0.01) ÷ cost/item, and "daily profit
   at listing" = (that revenue − cost/item) × quantity ÷ max(days to clear, 1), with the row's own
   quantity and days to clear (Rocky, 2026-11-29: "Lets also add a 'Daily profit at listing'
   column on export.html"); the revenue/item and
   ROI tooltips say when the recent-trade cap (the mean of the last five profitable days' capped
   highs) set the sell price and by how much the listing exceeds it. The sell price rule is not
   changed here: Grant's 54 sales with same-day history sat at a median 0.89 of the trailing
   five-day mean high, so the cap is not obviously too low (notes.md). M5 decides between the mean
   (today), the max of those days and the listing price.
7. **Backtest.** From P5.1 a run saves every row's prediction (shown and filtered; no market
   context for rows that were not copied), so rejected items can be scored later.
   `scripts/backtest.js` re-estimates saved rows under each rule variant and scores them against
   the destination history after the run and the ledger's realized sales; Rocky runs it on the live
   machine and pastes the summary. P5.1 lands right after M1 so data accrues while M2–M4 are built.
8. **Terms.** "share", "rivals", "listing price" and "recent-trade cap" are defined in the column
   helps and tooltips where first shown; "competing" disappears from the page.

## Files and docs expected to change

Code: `public/estimate.js`, `public/export.js`, `public/export.html`, `public/export-persist.js`,
`public/results-calc.js`, `lib/runs.js`, `lib/api.js`, `lib/fee-rates.js` (new),
`scripts/backtest.js` (new). Tests: `test/estimate.test.js`, `test/fee-rates.test.js` (new),
`test/runs.test.js`, `test/results-calc.test.js`, `test/backtest.test.js` (new, pure parts).
Docs: `docs/export-improvements-plan.md` (Phase 2 items 4, 5, 7, 11, 13, the fees, the columns),
`docs/ui-decisions/` (one file per ruling: share not subtraction; no "too much competition"
filter; fee rates from the ledger newest first; active days default 0.1; ROI at listing as a
column; no destination sellers is not a reject), `README.md` (export page figures, the backtest).

## Conventions

Vanilla HTML/JS, no framework or build step; page styles in the page's `<style>`; tabs; pure
modules are UMD and tested with `node --test test/*.test.js` (not `node --test test/`); worktrees
need a `node_modules` symlink to the main checkout; every ESI answer is stored raw first; no
generic ESI proxy; dense 13 px tables; terms defined where first shown; colour never alone;
sub-agents never commit; `feature/export-rework` is fast-forwarded after each green gate; the
day-to-day server is another computer on that branch.

## Validation

`node --test test/*.test.js` green and `node --check` on each changed file after every phase; a
browser smoke of `export.html` (Jita → Amarr) after M1, M2, M3 and M4 checking the header, the
quantity and days-to-clear tooltips, the new column, a no-destination-sellers row; the backtest
summary from the live machine after M5.

## Milestones

| Milestone | Size | Summary | Why this size | Needs own planning? | Notes |
|---|---|---|---|---|---|
| M1 | sm | Fee rates from the ledger in the header and the estimate; active days default 0.1 | One route, one module, config plumbing, a re-seed | No | First: smallest, and it moves every ROI |
| M2 | md | Share of demand; expected relists charged; the competition filter removed | Estimate semantics and tests, tooltips, saved fields, docs | No | opus for the estimate |
| M3 | sm | Station-book re-check of Fuzzwork rejects; no destination sellers gets a report | A second pass over collected rejects, a measurement | No | P3.2 waits for P3.1's count |
| M4 | sm | "ROI at listing" and "daily profit at listing" columns and tooltips | Four report fields, two columns | No | Information only |
| M5 | md | Save every row's prediction; `scripts/backtest.js` | A persist change, a script with pure scoring | No | P5.1 lands right after M1 |

Files: [01-fee-rates.md](01-fee-rates.md), [02-competition-share.md](02-competition-share.md),
[03-triage.md](03-triage.md), [04-listing-upside.md](04-listing-upside.md),
[05-backtest.md](05-backtest.md).

## Agent roster

- M1: sonnet (bounded: a route like sold-before, config plumbing, a re-seed); P1.1 touches
  results-calc's pairing, so a careful brief with the exact lines.
- M2: opus for P2.1 (the estimate's semantics and its tests); sonnet for P2.2 (page words, docs).
- M3: sonnet. M4: sonnet.
- M5: sonnet for P5.1 (persist and validation); opus for P5.2 (the scoring has to be right).
- Fable: design review, the crux diffs, gates re-run, browser smoke with real input, commits and
  fast-forwards.
