# export.html improvements — plan

Branch: `claude/export-html-improvements-5cbab1`. Scope: `public/export.html`,
`public/export.js`, `public/util.js`, plus a new `public/estimate.js` and
`test/estimate.test.js`. `exportAndSold.*`, `missing.*`, `resell.*`, `index.*`,
`server.js` are out of scope (the four page families are gone now; `missing.*`, `resell.*` and
`index.*` were removed on 2026-11-26).

Principle: every number shown to the user comes from ESI (station orders and
region history). Fuzzwork aggregates are used only to decide which types get a
full report; no Fuzzwork figure is displayed or used in a displayed figure.
(2026-11-25: the observed figures of Phase 2, items 14 to 16, come from the server's
book logs, which are stored ESI market orders, so the principle holds. 2026-11-26: the
"sold before" column of Phase 3, item 16, reads the user's own stored wallet transactions, ESI data too.
2026-11-29: the station re-check of Phase 3, item 1, tests Fuzzwork's rejects against the two station books, which are
ESI orders, so Fuzzwork still only decides which types are looked at, and no Fuzzwork figure is displayed.)

## Phase 1 — fetch layer (`public/util.js`)

1. Fix `fetchWithRetries`: await `res.json()`; treat non-2xx as failures;
   handle fetch errors (no `error.response`); exponential backoff with jitter
   (0.5s, 1s, 2s, 4s, 8s); keep returning `null` after exhausting retries.
2. Add a request queue with a concurrency cap (default 30 in flight). All
   network calls (`fetch` inside `fetchWithRetries`, including POST) go through
   it. Local `/file/` cache reads and writes do not need the cap.
3. Honour ESI error-limit headers: read `X-ESI-Error-Limit-Remain` and
   `X-ESI-Error-Limit-Reset`; when remaining drops below 20, pause the queue
   until reset. Treat HTTP 420 as a pause-until-reset signal.
4. Support cancellation: queue accepts an `AbortSignal`; aborted tasks reject
   with a distinguishable error and are not retried.
5. `getTypeIds`: use the `X-Pages` header instead of a fixed 16 pages (fall
   back to 16 if the header is absent because the response came from cache).
6. Expose from `util`: `createQueue`, `queueStats()` (in flight, queued, done,
   failed, paused-until) for the progress UI.

## Phase 2 — estimate (`public/estimate.js`, `public/export.js`)

Extract the pure calculation into `public/estimate.js` so it can be unit
tested in Node (`node --test test/estimate.test.js`) and loaded by the page
with a plain `<script>`; UMD-style export (`window.estimate` or
`module.exports`).

Inputs stay the same: source station sell orders, destination station sell
orders, destination region history. Changes:

1. **Ordinary price window**: `getOrdinaryPrice` receives only the last 90
   days of history.
2. **Recency-weighted demand**: daily demand = weighted sum of each day's
   sell-side volume (`highVolume`) over the 30 considered days, weight
   `0.5 ^ (age / 30)`, divided by the weighted day count. Profitable-day
   gating and `activeDaysFraction` unchanged.
3. **Sell price**: `min(destBestSellPrice - 0.01, destRecentAverageSellPrice)`
   as today (minus the undercut tick), with `destRecentAverageSellPrice` as
   fallback when no destination orders exist. The first is the *listing price*,
   the second the *recent-trade cap*: the mean of the last `DAYS_TO_COMPLETE`
   profitable days' capped highs (each day's high held at the ordinary price or
   the trailing 10-day mean high, whichever is higher, so a one-day spike does
   not count). (2026-11-29, M4: the rule is unchanged; the report also shows
   what the row would earn at the listing price, item 10, and the page's two
   "at listing" columns say when the cap set the sell price; ruling
   `2026-11-29--layout--roi-and-daily-profit-at-listing-are-columns-the-sell-price-rule-is-unchanged`.)
4. **Our share of demand** (amended 2026-11-29, M2 of
   `planning/2026-11-29-export-filtering-strategy`; this item was "competing
   volume" until then: the `volume_remain` of destination sell orders priced
   within `COMPETE_BAND = 0.10` of the sell price, reported as
   `competingVolume`; both are gone). `rivals` counts competing sellers (the
   per-order recency x proximity model, blended with the book log's observed
   undercuts, item 14) and our share of the station's sell-side demand is
   `share = 1 / (1 + rivals)`: each rival undercuts us and we undercut back,
   so the rivals + 1 sellers take turns at the front of the book and each
   sells about an equal part ("assuming I'll compete with them for an equal
   share of the volume"). Nothing is subtracted for the stock already listed:
   the sell price is at most the cheapest listing - 0.01, so no destination
   stock is ahead of us at listing; what competes is the undercutting that
   follows, and the share counts it. Ruling
   `2026-11-29--status--quantity-is-a-share-of-demand-not-demand-minus-stock`.
5. **Buy cap**: units to buy over the horizon =
   `max(0, dailyDemand * share * DAYS_TO_COMPLETE)`, cumulative per day as
   today (until 2026-11-29: `dailyDemand * DAYS_TO_COMPLETE - competingVolume`;
   with no rivals the share is 1 and the cap is the whole demand over the
   horizon). This replaces the `sellerCount` share divisor. `sellerCount`
   and `daysSinceSellerUpdate` are still computed and shown. The "seller
   updated too recently" filter is gone (2026-11-25: it made the best picks
   come and go as sellers re-priced; see `docs/ui-decisions/`); the idle
   figures stay as information only.
6. **Marginal stop rule**: while walking the source book, stop when the next
   order's `revenuePerItem / (price * (1 + HAULING_REWARD_FRACTION)) < MIN_ROI`.
   Replaces the `profitPerDayEstimate < 2000000` test. The page sets `MIN_ROI`
   per run from its "min ROI" input (Phase 3, item 13). A `targetVolume` input
   makes the walk buy toward that many units instead of the demand cap,
   ignoring the ROI floor (spend cap kept); the page uses it for a factor
   other than 1.
7. **Days to clear**: `volume / (dailyDemand * share)` (until 2026-11-29:
   `(volume + competingVolume) / dailyDemand`): we sell at our share of the
   demand, so a walk the demand cap bound clears in exactly the horizon and a
   walk the ROI floor or the book cut clears sooner. For a
   factor other than 1 the page re-runs the estimate with the factored
   quantity as `targetVolume`, so this follows the factor with real book
   prices.
8. **Daily profit**: `(revenue - cost) / max(daysToClear, 1)`. Ranking uses
   this. For one release the old `(revenue - cost) / DAYS_TO_COMPLETE` was also
   reported as `dailyProfitOldMil` so the two could be compared in the table;
   it has since been removed (2026-11-26). For a factor other than 1 the page
   re-runs the estimate with the factored quantity as `targetVolume`, so this
   follows the factor with real book prices.
9. Remove the dead "margin crashed" filter.
10. Report shape (all Mil values via `roundMils`): `volume`, `costPerItemMil`,
    `revenuePerItemMil`, `profitPerItemMil`, `roi`, `dailyProfitMil`,
    `daysToClear`, `dailyDemand`, `rivals` (competing sellers, item 14),
    `share` (`1 / (1 + rivals)`, 3 dp), `expectedRelists` (our re-prices over
    the horizon, 2 dp), `relistCostPerItemMil` (what they cost per item, as
    charged off `revenuePerItemMil`, item 17 of Phase 3; 3 dp),
    `listPriceMil` (the listing price, cheapest destination listing - 0.01, 3 dp;
    null without destination sell orders), `recentTradeCapMil` (the recent-trade
    cap, item 3; null when there were no profitable days),
    `recentTradeCapMaxMil` (the max, not the mean, of the same last
    `DAYS_TO_COMPLETE` profitable days' capped highs: shown nowhere, saved so
    the backtest can score it as a candidate cap without a re-estimate; null
    when none), `capBoundSellPrice` (true when the cap set the sell price: a
    sell price and a listing price, and the sell price below the listing price),
    `listRoi` (revenue at the listing price ÷ cost per item, 2 dp) and
    `dailyProfitAtListingMil` (`(revenue at the listing price - cost per item) x
    volume ÷ max(daysToClear, 1)`), the last two for the row's own quantity and
    days to clear with only the price swapped: revenue at the listing price is
    formed as revenue per item is at the sell price (the same sales tax and
    listing fee, the expected relists charged on the listing price, never past
    what the unit nets), `listRoi` is null without a listing price or a unit,
    `dailyProfitAtListingMil` also without days to clear (2026-11-29, M4),
    `activeSellers`, `daysSinceSellerUpdate` (idle days over every destination
    sell order), `daysSinceInBandSellerUpdate` (the same over the orders within
    `SUPPLY_BAND` above the sell price; the "days idle" cell tooltip),
    `activeDaysFraction`,
    `stopReason` (`'horizon' | 'roi' | 'book' | 'cost' | 'target'`: which
    limit bound the volume; `'target'` when a `targetVolume` was given and
    reached), `stopPriceMil` (the source order the walk stopped at, for
    `'roi'` and `'cost'`, else null), `stopRoi` (that order's ROI, for
    `'roi'`, else null), `horizonVolume` (the demand cap as whole units),
    `targetVolume` (the quantity asked for; null for a recommendation),
    `floored` (see 12), `filteredReason` (null when the item passes).
    (2026-11-25: the report also carries the observed-figure fields of item 16.
    2026-11-29: `competingVolume` is gone from the report; a saved run keeps the
    key, null from then on, and older runs keep their figure.)
11. Page-level filters move into `estimate.js` as `applyFilters(report,
    config)` returning a reason string or null, so filtered items can be shown
    with their reason. Reasons, in the order they are checked: `no report`,
    `nothing to buy`, `not profitable` (for a volume of 0 only: an empty
    source book, no sell price, a target of 0). (A `seller updated too
    recently` reason existed until 2026-11-25. A `too much competition` reason,
    rivals + 1 above the ROI and a daily profit under 3M x rivals, existed
    until 2026-11-29: the share already lowers the quantity and the daily
    profit as rivals rise and the relists lower the revenue, so no rule of its
    own is needed; the rivals column keeps its min/max filter for the owner;
    ruling `2026-11-29--status--no-too-much-competition-filter`.) The
    single-column limits (daily profit 1M/day, ROI, active days 0.1) are not
    estimate filters: they are the page's min/max column filters, seeded
    with those values (Phase 3, item 12). The estimate keeps only what no one
    column can say. (2026-11-29: the active days default was 0.2 until Rocky
    said "drop to 0.1 but keep it"; ruling
    `2026-11-29--layout--active-days-default-min-is-0-1`.)
12. **Floor of 1**: a recommendation of 0 units (a demand cap of 0, or the
    ROI floor on the cheapest order) shows 1 unit from the cheapest source
    order, so the row still has a real cost, ROI, days to clear and daily
    profit. The report has `floored: true`; `stopReason` stays what the walk
    recorded (`'horizon'` or `'roi'`). The floor changes the figures, not
    which rows pass: `applyFilters` returns `nothing to buy` for a floored
    report (always-show rows still pass). Only a recommendation is floored
    (a targeted walk buys what it was asked for, 0 included), and only when
    there is a sell price to value the unit at and the cheapest order is
    within `COST_LIMIT`; otherwise (an empty source book, no sell price) the
    volume-0 raw-prices fallback stays and the filter says `not profitable`.
13. `limitBreaches(report, config)` returns the report fields whose value
    breaks a limit of the estimate: `['daysToClear']` (beyond
    `DAYS_TO_COMPLETE`, the horizon: not a filter, a limit the user set) or
    `[]`. (Until 2026-11-29 it also named `rivals`, for too much competition;
    the rivals cell is never red now.) It ignores `isAlwaysShow` and `floored`:
    it describes the figures, not the row's filtered state. The column filters' limits
    (daily profit, ROI, active days) are the page's to check.
14. **Observed inputs and the blend rule** (2026-11-25;
    `planning/2026-11-25-export-history-columns`, M1). `computeItemReport`
    takes an optional `observed` (default null): what the destination
    station's book log saw for the type, the answer of `computeMarketStats`
    in `public/market-stats.js` (pure, UMD, tested in
    `test/market-stats.test.js`), which the page gets from
    `POST /api/market-stats` (Phase 3, item 15). It is never mutated, and the
    estimate stays pure: no network, no clock. Without `observed` every
    figure is the model's, exactly as before.
    For a figure with an observed form `o` and a model `m` over the window
    `W`: `shown = f·o + (1 − f)·m`, where `f` is the covered time inside `W`
    ÷ `W`. Covered time is the union of the intervals between consecutive
    book-log samples closer than the item's acceptable gap, clipped to `W`; a
    lone sample covers no time. `f = 0` is exactly the model. There are two
    acceptable gaps, because counted events and cumulative quantities lose
    different things across a gap:
    - events (re-prices, undercuts), fraction `observedFractionEvents`: a gap
      of at most half the typical interval between orders,
      `clamp(12 / ordersPerDay hours, 10 min, 24 h)`, with `ordersPerDay` from
      item 15. A covered gap is then unlikely to hide two moves of one order.
      A busy item sampled hourly is mostly uncovered, so it stays on the
      model, until denser sampling reaches it; a slow item is covered by
      hourly samples.
    - volume (fills, stock trend), fraction `observedFractionVolume`: a gap
      of at most 24 h, because volume drops add up across a gap and only the
      orders that vanished inside it are lost.
    `order_count` is region-wide, so it overstates the station's pace and
    shortens the events gap: the conservative side (more model).
    Blended figures:
    - `dailyDemand = fVolume × fillsPerDay + (1 − fVolume) × dailyDemandModel`,
      formed before the walk, so the demand cap, the walk, days to clear,
      daily profit and days of supply all follow it. `fillsPerDay` is the summed `volumeRemain` drops of orders
      present in two consecutive samples, per covered day (order monitor
      decision 13: a drop is a fill). Orders that vanished between samples
      (filled or withdrawn, unknown) are not counted; the stats module
      reports them as `vanishedUnitsPerDay`.
    - `rivals = fEvents × (undercutsPerDay ÷ REPRICES_PER_RIVAL_PER_DAY) + (1 −
      fEvents) × rivalsModel`, formed before the walk because the share needs
      it (amended 2026-11-29, M2: it was `undercutsPerDay × max(daysToClear,
      1)`, formed after the walk). `undercutsPerDay` counts re-prices and new
      orders that set a new lowest station sell price, per covered day; an
      active rival re-prices about once a day (`REPRICES_PER_RIVAL_PER_DAY =
      1`), so the daily undercut rate stands in for the number of active
      rivals (a negative rate counts as none). `rivals` counts sellers, not
      undercut events: one seller who re-prices twice a day is one rival.
    A null observed rate (nothing covered) or a fraction of 0 leaves the
    model's figure; fractions are clamped to [0, 1] and a malformed
    observation counts as none.
    Observed only, never blended: `avgDaysIdle` (covered days ÷ re-price
    events of the sellers within `SUPPLY_BAND` of the cheapest station
    listing; when nobody moved it is the covered days and
    `avgDaysIdleCensored` is true, a lower bound) and `stockTrendPerDay` (the
    least-squares slope of the in-band sell volume, units a day). `avgDaysIdle`
    has no model fallback: `daysSinceSellerUpdate` is a different quantity
    (time since the newest move, not the mean time between moves), so it stays
    its own column.
    The window is `W = max(run days to clear, 3)` days, at most 60 (the
    route's limit), ending at the newest sample at or before now. The
    three-day floor keeps a one-day horizon from averaging over a handful of
    re-prices. Until the hourly destination-book series (M2 of
    `planning/2026-11-25-export-history-columns`) runs, only types in play
    (listed, in transit, held, sold in the last 90 days) have book logs and so
    coverage; every other row has `f = 0` and looks as it did before.
    (Amended 2026-11-26, M2 P2.3: with `EFLIP_REGION_BOOK=1` the server takes
    the destination region's whole order book every hour and folds each
    type's orders into its book log, so after a few days every type at the
    destination station has a log, types never in play included, and `f` rises
    above 0 for them too. The job is opt-in. Its raw pages and the logs live
    under an optional storage budget, trimmed oldest first and never below the
    last 3 days of a log (this item's window floor). See the README, Syncing
    and Storage budget, and
    `planning/2026-11-25-export-history-columns/02-destination-book-series.md`.
    Without the flag nothing changes: only types in play have coverage.)
15. **`typicalOrdersPerDay(destDays, now, config)`** (2026-11-25), exported
    from `estimate.js`: the recency-weighted mean of the history's
    `order_count` over ages 1 to `DAYS_CONSIDERED`, with the demand weights
    (today's partial day counts as age 1, a missing day counts 0), floored at
    1 and rounded to 2 decimals. Every row has a history, so every row has a
    pace, book log or not. The page sends it with each type to
    `/api/market-stats`, where it sets the events gap of item 14.
16. **Observed-figure report fields** (2026-11-25), all null, 0 or false
    without observation:
    - `observedFractionEvents`, `observedFractionVolume`: the two fractions of
      item 14, 0 to 1 at 2 decimals.
    - `dailyDemandModel`, `dailyDemandObserved`: the history model's daily
      demand and the observed `fillsPerDay`; `dailyDemand` is their blend.
    - `rivalsModel`, `rivalsObserved`: the per-order model's rivals and the
      observed `undercutsPerDay ÷ REPRICES_PER_RIVAL_PER_DAY` (amended
      2026-11-29, M2); `rivals` is their blend.
    - `avgDaysIdle`, `avgDaysIdleCensored`, `stockTrendPerDay`: observed only
      (item 14).
    - `observedCoverage`: the stats module's `coverage` object, `{windowDays,
      samples, medianGapHours, maxGapHours, from, to, events: {gapHours,
      coveredDays, fraction}, volume: {gapHours, coveredDays, fraction}}`,
      null without observation.

Tests cover: ordinary price window, recency weights, the share of demand (no
rivals gives the whole demand over the horizon, one active seller halves it,
an idle one barely changes it), the expected relists and their cap, marginal
stop, days to clear, filters,
the observed blend (f = 0 is the model, f = 1 the observed figure, f = 0.5 the
midpoint, a censored average passes through) and `typicalOrdersPerDay`; the
stats module has its own `test/market-stats.test.js`.
Fixtures are small hand-written order/history arrays.

## Phase 3 — pipeline and UI (`public/export.html`, `public/export.js`)

1. Replace the batch loop with: triage chunks of 25 enqueued at once; each
   type that passes triage (or is in the always-show list) enqueues its report
   task immediately; results are rendered as they arrive.
   Second pass (2026-11-29, `docs/ui-decisions/2026-11-29--status--fuzzwork-rejects-are-re-tested-against-the-station-books.md`):
   Fuzzwork's regional minimum prices rejected types whose station spread clears the floor, so
   triage collects its rejects by reason (no source price, no destination price, negative spread,
   slim margin) and, once the Fuzzwork triage and the two order books (`loadBooks`) are both done,
   re-tests the last three in memory (no request): the cheapest sell order at the start station
   against the cheapest at the end station. A destination price of at least the start price times
   min ROI starts a report like any other; under it the type stays rejected; a type with start
   sellers and no destination sellers is a candidate (`noDestSellers`; the estimate values it from
   history, so it has no competition, but each report costs a history request, and the 2026-11-29
   run found 3,336 of them) that is reported when Fuzzwork's aggregates, read during triage, show
   a buy order for the type in the end region and no regional sell price below the start price
   (`docs/ui-decisions/2026-11-29--status--no-destination-sellers-is-not-a-reject.md`), and
   otherwise counted as skipped; a type with no start sellers, or with no Fuzzwork source price,
   stays rejected. Fuzzwork stays the first pass so rows stream in before the books have loaded;
   the station books are ESI data, so the principle at the top holds (the gate reads Fuzzwork to
   decide which types are looked at and shows nothing of it). The progress line gains "station
   re-check: +N margin, M no destination sellers (K reported)" once it has run, and the run ends
   with one console line of the reject counts, the re-check's and the candidate count with how many
   the gate reported and skipped. The type list is de-duplicated before triage (ESI's list can name
   an id twice).
2. Controls at the top: start station and end station dropdowns (Jita, Amarr,
   Dodixie, Rens, Stacmon; default Jita → Amarr), Run, Stop, global default
   factor, "show filtered" toggle, "Copy orders" button. Progress line:
   triaged / total, reports done / enqueued, in flight, paused-until if any,
   elapsed.
3. Table, sortable by any column, sticky header, numbers right-aligned with
   thousands separators. Columns (as built, 2026-11-26; 2026-11-29, M4 adds the
   two "at listing" columns): select, name, daily profit, daily profit at
   listing, ROI, ROI at listing, factor, quantity, days of supply left, active
   sellers, rivals, days idle, avg days idle, km3, active days, cost/item,
   revenue/item, order cost, order revenue, order profit, days to clear, sold
   before. With "show
   filtered", a row the filter left out shows dim, its reason in the name's
   tooltip. Default sort daily profit desc; live re-sort as rows arrive,
   suspended while the user is editing a row.
4. Factor per row (default = global factor at the time the row appears).
   At a factor other than 1 the row is re-estimated with `ceil(volume ×
   factor)` as `targetVolume`, bought for real up the source book past the
   ROI floor (spend cap kept), from the order books and history already in
   memory, so no request is made. The quantity shown and copied is what the
   book had; cost/item, ROI, order cost and revenue, days to clear and daily
   profit are those of that quantity, km3 scales with it. The filtered state
   stays the recommendation's, and the column filters test the
   recommendation's figures too (item 12), so a factor never hides a row;
   sorting uses the re-estimated figures. A blank row factor (cleared by the
   user) removes the row's own factor: the row follows the global factor again
   and is re-estimated; on commit a blank or invalid entry snaps back to the
   factor in force. The input is bold, with a tooltip, while the row has its
   own factor.
5. Footer over selected rows: total cost, revenue, profit, km3 — same figures
   the paste box produced.
6. Copy: one line per selected row, `name + '\t' + orderQty`, no trailing
   space after the name. Button shows "Copied" for a second.
7. Persist per route in localStorage: selected set, per-row factor, global
   factor, sort column, show-filtered. Always-show list stays in `export.js`.
8. Remove the mark textarea and its script; remove the duplicate moment.js
   tag.
9. The always-show and ignore-one-seller lists remain in `export.js`.
10. A cell turns dark red (`td.breach`) and its tooltip gains why when its
    displayed value is outside its column's min/max filter ("below the
    column's min 1.5", "above the column's max …"), or when `limitBreaches`
    names it: beyond the N-day horizon (the "too much competition" red on the
    rivals cell went with that filter, 2026-11-29). The colour marks
    the value, not the row's filtered state (filtered rows keep their
    dimming); the column helps say when a column goes red. A floored row's quantity tooltip says nothing was worth buying
    and the 1 unit is shown so the figures are real.
11. Saved run (Copy orders, `docs/trade-results-plan.md`): `recommended` is the
    factor-1 volume (`row.base.volume`), not the factored re-estimate's, and
    `recommendation` is the whole factor-1 estimate (`volume`, `floored`,
    `stopReason`, `horizonVolume` and the prediction fields), kept in case it
    is useful later. The row's own prediction fields are those of the copied
    quantity. `/api/runs` accepts a row without `recommendation` and saves it
    as `null`. The run's config carries the `MIN_ROI` the run used.
    (2026-11-25: each row also keeps its report's `OBSERVED_FIELDS`
    (`public/export-persist.js`) after the prediction fields:
    `observedFractionEvents`, `observedFractionVolume`, `avgDaysIdle`,
    `dailyDemandObserved`, `rivalsObserved`, numbers or null. `lib/runs.js`
    validates them like the prediction fields; a page from before they
    existed leaves them out and the run saves null. 2026-11-29, M2: after the
    `soldBeforeUnits` a row also keeps `ROW_EXTRA_FIELDS` from its report,
    `share`, `rivals`, `expectedRelists` and `relistCostPerItemMil`, tolerant
    the same way; every prediction (P5.1) carries `relistCostPerItemMil` and
    `expectedRelists` beside its `rivals` and `share`, and a prediction
    from a page that lacks them saves null. `competingVolume` stays in
    `PREDICTION_FIELDS` and saves null from a report that has none, so older
    runs still validate. 2026-11-29, M4: `listRoi`, `dailyProfitAtListingMil`,
    `listPriceMil`, `recentTradeCapMil` and `recentTradeCapMaxMil` (item 10 of
    Phase 2) join `ROW_EXTRA_FIELDS` and `PREDICTION_EXTRA_FIELDS`, numbers or
    null and absent allowed, so a run from before them still validates and the
    backtest finds the listing price and both candidate caps with the
    prediction. An entry grew to about 600 bytes, so `RUNS_MAX_BYTES` went from
    4 to 5 MiB to keep the room 6,000 predictions leave for the copied rows'
    market context, about 20 KB a row.)
12. **Column filters carry the single-column limits.** The min/max filter
    under each numeric column is seeded in versions (`colFiltersSeedVersion`,
    which reads the older flag `colFiltersSeeded` as version 1, so a bound the
    user clears stays cleared) with daily profit min 1, ROI min = the min ROI
    input's value, active days min 0.1 (only where the column has no min yet).
    Version 2 (2026-11-29) moved the active days min from 0.2 to 0.1 where the
    stored min was still exactly 0.2; a min the owner changed, or cleared, is
    left as it was. A filter hides a row by its recommendation's figures (the
    factor-1 report), so a factor never makes a row vanish; the red cells
    (item 10) use the displayed figures. "show filtered" reveals the rows
    either the estimate or the column filters hide, dimmed, with their red
    cells visible; the name tooltip gives the estimate's reason, else the
    first column outside its range ("ROI below the column's min 1.5"). The
    totals line counts the rows only the column filters hide ("N hidden by
    column filters", "N outside column filters" while show filtered is on).
    A changed bound refreshes every row's dimming and red marks before the
    table re-renders (150 ms debounce). Selected and stocked rows ignore the
    filters; "clear" removes every bound, the seeded ones included.
13. **min ROI** Run input (left of Run, default 1.5, a number of at least 1,
    persisted): read when Run is pressed, like days to clear. It is the ROI
    floor of triage (skip an item whose Fuzzwork margin is below it; the station re-check of
    item 1 applies it to the station prices), of the
    book walk (`MIN_ROI` in the estimate config, also for a factored
    re-estimate) and of the saved run's config, and the report header says
    which one the run used. The ROI column's min follows the input until the
    user sets their own (blank or another value stays as left). It can only
    tighten what a run produced, since a recommendation never buys below the
    floor.
14. **Avg days idle and the observed marks** (2026-11-25; the blend is
    Phase 2, item 14).
    - New column `avg days idle`, right after `days idle`: the observed mean
      days between price moves of the destination sellers priced within
      `SUPPLY_BAND` above the cheapest listing, over the observed part of the
      window. Shown like `days idle`, as "≥ n" when nobody moved in the
      observed time (`avgDaysIdleCensored`: a lower bound), blank without
      observation. It sorts and filters by the number. Its help says all of
      this; its tooltip says what the figure stands on ("2% observed (6
      samples)", the events coverage) or "no observation". It is observed only, so it carries no mark. `days idle`
      is unchanged and stays beside it.
    - `rivals` and `daily profit` cells get the class `observed` (a dotted
      underline, `td.observed` in `export.html`) when the fraction behind them
      is above 0: the events fraction for rivals, the volume fraction for daily
      profit (through demand). Their tooltips end with the observed share only:
      "40% observed" for rivals, "demand 40% observed" for daily profit (Rocky,
      2026-11-25: "make them more concise"; the figures behind the blend stay in
      the report and the saved run). A row without coverage has neither the
      mark nor the sentence. The mark is never the only carrier of
      the meaning: the column helps and the tooltips say it in words, and red
      (item 10) stays reserved for limits, so one cell can be both red and
      dotted.
    - The `days of supply left` tooltip gains "; stock trend +12/day" (the
      observed slope of the in-band sell volume) when there is one. Its value
      follows the blended demand.
15. **The stats fetch** (2026-11-25). `POST /api/market-stats` (`lib/api.js`,
    behind `requireConfigured`, so 503 while SSO is not set up; 1 MB body
    limit) takes `{regionId, stationId, windowDays, now?, types: [{typeId,
    ordersPerDay}]}`, 1 to 500 types, `windowDays` 1 to 60, and answers
    `{regionId, stationId, windowDays, now, types: {<typeId>: stats | null}}`,
    computed on each request from `data/ledger/market/<regionId>/<typeId>.json`
    (sell orders at that station only). A POST because each type carries its
    own `ordersPerDay`. A type answers null when it has no book log, when its
    entry is malformed, or when computing it fails; one bad type never fails
    the batch.
    The page makes one `createStatsFetcher` per run, for the end station, with
    `windowDays = min(60, max(days to clear, 3))`. Each report task asks
    `get(typeId, ordersPerDay)` once its history is in (`ordersPerDay` from
    `typicalOrdersPerDay`, Phase 2 item 15). Queued types go out as one request
    250 ms after the first is queued, or at 500 types; a type asked twice while
    queued shares one entry. After a failed request or any answer but 200 (the
    503 included) the fetcher answers null for everything queued and later,
    logs one line, and does not call the route again: observed figures are off
    for the rest of the run, and every row looks as it did before. A stopped
    run answers null quietly. `buildRow` passes the answer to the estimate and
    keeps it in the row's `inputs`, so a factor re-estimate uses the same
    observation without a request. A live refresh or a search lookup makes its
    own short-lived fetcher, so a route that was down is tried again. Report
    tasks hold a worker slot while they wait up to 250 ms for a batch, so
    batches hold about 40 types; ESI throughput stays the bottleneck.
    (Amended 2026-11-26: the logs are gzipped, `<typeId>.json.gz`, and read in
    either form. With the hourly destination book (M2, opt-in through
    `EFLIP_REGION_BOOK=1`) a type nobody trades has a log too, so the route
    answers null only for a type no snapshot has seen an order of. README,
    Syncing.)

16. **Sold before** (2026-11-26; planning/2026-11-25-export-history-columns,
    M3). New last column `sold before` (after `days to clear`): the units of the
    type the linked characters sold at the destination station in the last 90
    days, blank when none. It sorts and filters by the number like the other
    numeric columns (a blank passes a filter), has no mark and no limit, and
    does not touch the estimate. Its help says all of this; its tooltip reads
    "12 sales, last 2026-11-20; net 1.9M/unit; median 3.4 days on market", each
    part left out when its figure is null (a sale no bought lot stands behind,
    which FIFO could not match, has a count and a date but no margin and no
    days). It is a fact about the user's own trades, not an estimate: there is
    no model fallback and no ESI call, and it needs a linked character with a
    synced ledger (the column stays blank without one).
    `POST /api/sold-before` (`lib/api.js`, `lib/sold-before.js`, behind
    `requireConfigured`; 256 KB body limit) takes `{stationId, typeIds,
    days?, sourceStationId?}`: 1 to 500 type ids, `days` an integer 1 to 365
    (default 90), `sourceStationId` the route's start (optional: with it the
    courier hauls that carried the stock are found and counted in the margin).
    It pools every character in the token store, as the results page does, and
    answers `{stationId, days, types: {<typeId>: {units, sales, lastSoldAt,
    netMarginMilPerUnit, medianDaysOnMarket}}}`, a type with no sale left out.
    `units`, `sales` and `lastSoldAt` come from the wallet transactions: sells
    of a linked character at that station, within `days` of the server's clock,
    to someone outside the linked pool and not a corporation's (the results
    accounting's rule 1). `netMarginMilPerUnit` and `medianDaysOnMarket` come
    from `results-calc.js` `compute` over the same ledgers, snapshots, saved
    runs' volumes, route (source to station) and window the results page
    uses: the margin is profit (price less sales tax, broker fees, haul and buy
    fee, against the FIFO lot) over the units FIFO matched; the days are each
    matched sale's days since its unit was listed at the station (else since it
    arrived), median by units. Both are null when no sale was matched or
    `compute` failed (one warning; the counts stay). Working a ledger out takes
    a moment, so the answer for all types of one (station, source, days) is
    kept for a minute and the batches of a run share it.
    The page makes one `createSoldBeforeFetcher` per run and one per live
    refresh or lookup, built on the same `createBatchFetcher` as the stats
    fetcher (250 ms or 500 types, off for the rest of the run after a failure
    or 503, null on abort). `buildRow` asks it beside the stats and keeps the
    answer as `row.soldBefore` and in `inputs`. Each saved run row gains
    `soldBeforeUnits` (a number, or null), after the observed fields.
17. **Fee rates from the ledger** (2026-11-29;
    `planning/2026-11-29-export-filtering-strategy`, M1). The estimate reads
    one config figure, `SELL_TAX`, the sales tax plus the listing fee; its
    default is `SALES_TAX_DEFAULT` (8 %) + `BROKER_FEE_DEFAULT` (2.4 %), named
    constants in `estimate.js`, and the page overrides it per run with the
    rates the ledger shows (Rocky: "its the most recent rate that should be
    used (not the average)"; ruling
    `2026-11-29--status--fee-rates-come-from-the-ledger-newest-first`).
    Where they come from: `results-calc.js` `compute` exposes `feeRates`,
    `{salesTax: {rate, at, characterId} | null, listing: {rate, at,
    characterId, orderId, approx?} | null}`. The sales tax is the newest sale
    paired with its `transaction_tax` row (rule 4): tax / (price x quantity).
    The listing fee is the newest sell order at the destination whose first
    matched `brokers_fee` row is its listing (rule 5): the fee / (the order's
    price at listing x `volume_total`); the price at listing is its first
    price-path entry when that fee was charged for that very placement, else
    the order's current price with `approx: true`. No accounting rule changed.
    `lib/fee-rates.js` `feeRatesAt` runs `compute` for the last 90 days with
    the station as destination, once per linked character and on that
    character's ledger alone (amended 2026-11-30, see "By character" below);
    a side that ledger cannot give, or one older than the window, is the
    default. `GET /api/fee-rates?stationId=` (behind `requireConfigured`, so
    503 before SSO is set up; the answer for a station is kept for a minute)
    answers `{stationId, sellers: [{characterId, characterName, lastSoldAt,
    salesTax, listingFee}], suggestedId}`, the two rates each `{rate, source:
    'ledger' | 'default', characterId, characterName, at}` (`approx: true` too
    for a listing fee priced at the current price). The page asks when it
    loads and once when Run is pressed, beside days to clear and min ROI; a
    failed request, a timeout (5 s) or any answer but 200 uses the defaults,
    logs one console warning (at Run) and says so in the header. Every row
    keeps the run's `fees`, so a factor re-estimate, a live always-show
    refresh and a search lookup charge the same rates; `reportConfig` passes
    `SELL_TAX = salesTax + listingFee`. The report header reads `fees 3.75 %
    tax + 0.6 % listing (Grant Isk, tax paid 2026-11-27, listing paid
    2026-11-28)`, or, when the picked seller's ledger has no pair, `fees 8 %
    tax + 2.4 % listing (Ivan: defaults, no paired sale or listing at Amarr in
    90 days)` (`defaults: no ledger` with no character linked, `defaults: fee
    rates unavailable` when the server could not be asked); its tooltip says
    which rows the rates are. The revenue/item, ROI and order revenue helps
    and tooltips name the run's rates, and the saved run's `config.SELL_TAX`,
    `SALES_TAX` and `BROKER_FEE` are the run's rates.
    **By character** (amended 2026-11-30; `planning/2026-11-30-item-exchange-
    seller-change`, M3; Rocky: "fee rates should be keyed by character (since
    different characters can have different skills which can lead to different
    fee rates I think)"; ruling `2026-11-30--layout--seller-is-a-run-input`).
    The rates were the newest pair of the character who last sold at the
    destination (else of the pool as a whole), so with two sellers the header
    could switch between them from one run to the next. Now the route answers
    every linked character's rates, each read from that character's own
    ledger (never one character's tax with another's listing fee), sorted by
    `lastSoldAt` (that character's newest sale at the destination in the
    window, or null) newest first, then name, then id; `suggestedId` is the
    last to sell at the destination, null when nobody did. The export page has
    a "seller" Run input beside days to clear and min ROI, filled from that
    answer when the page loads and again at Run (so the page learns the linked
    characters from this answer and asks nothing else), hidden while fewer than
    two sellers are listed, remembered per destination station (`localStorage`
    `eflip.export.sellerId:<stationId>`), selecting the suggested seller (else
    the first listed) until the owner picks one. A run reads the picked
    seller's rates; the header names the seller. The saved run gains a
    top-level `sellerId` beside `horizonDays` (a character id, or null when the
    server could not be asked or no character is linked; absent in files saved
    before, which still list); `config` is unchanged, its fields being the
    numbers the estimate reads.
    **Relists are charged** (amended 2026-11-29, M2; Rocky: "Yes, charge
    relists", after the M1 review found that a relist costs the listing fee
    rate on the value still unsold, whatever the price change, and that
    orders relist several times a day: Grant's 274 broker rows on 122 sales;
    ruling `2026-11-29--status--expected-relists-are-charged-one-per-rival`).
    Each rival is answered by one re-price a day over the horizon, so
    `expectedRelists = rivals x REPRICES_PER_RIVAL_PER_DAY x DAYS_TO_COMPLETE`,
    and the estimate takes `min(gross, expectedRelists x RELIST_FEE_RATE x sell
    price x RELIST_REMAINING_FRACTION)` per unit off revenue per item
    (`gross = sell price x (1 - SELL_TAX)`, so revenue never goes below 0: the
    owner stops re-pricing before it costs more than the item nets). The 0.5 of
    `RELIST_REMAINING_FRACTION` (the stock left, on average, when a re-price
    comes) and the one re-price a day per rival (`REPRICES_PER_RIVAL_PER_DAY`)
    are assumptions that milestone M5's backtest checks against the realized
    relist share per unit. `reportConfig` passes `RELIST_FEE_RATE =
    fees.listingFee`, the run's own listing fee rate. The charge enters
    before the walk, so the marginal ROI stop and the 1-unit floor see the net
    revenue, and `relistCostPerItemMil` and `expectedRelists` are in the
    report.
18. **Share, relist and listing words** (2026-11-29, M2, M4). The quantity help defines the
    share ("your part of the station's sell-side demand, 1 ÷ (1 + rivals): each
    rival undercuts you and you undercut back, so the rivals + 1 sellers take
    turns at the front") and rivals where it first appears; its tooltip reads
    "Demand cap 25 (10/day × share 0.5 × 5 days)" and then the limit that
    bound. Days to clear: help "quantity ÷ (demand per day × your share)",
    tooltip "25 ÷ (10/day × share 0.5)", still red beyond the horizon. The
    rivals help keeps its weights and says it "sets your share of demand, 1 ÷
    (1 + rivals), and the expected relists"; the cell is never red. Revenue/item
    reads "sell price − 3.75% sales tax − 0.6% listing fee − the expected
    relists", its tooltip adds "0.42M expected relists (6 re-prices: 1.2 rivals
    × 1 a day × 5 days, at 0.6% on half the stock)" (or "no relists expected",
    or "capped at the item's net" when the charge took the whole of it); the
    ROI and order revenue helps and tooltips name the relists too.
    **The listing price and the recent-trade cap** (M4). "ROI at listing", right
    after ROI, shows the ROI the row would have if it sold at the listing price;
    its help: "revenue at the listing price (cheapest destination listing −
    0.01), after this run's 3.75% sales tax, 0.6% listing fee and the expected
    relists, ÷ cost/item. The recommendation uses the lower of the listing price
    and the recent-trade cap (the mean of the last 5 profitable days' highs,
    each capped against one-day spikes; 5 is the days-to-clear horizon); when
    the cap is lower, this column shows what the listing price would earn
    instead. Blank without a destination listing". Its tooltip: "listing 13.99M;
    the recent-trade cap 10.8M set the sell price (listing 30% above it)", or
    "listing 13.99M is the sell price" when the listing is the lower. "Daily
    profit at listing", right after daily profit: help "profit on the quantity
    at the listing price (cheapest destination listing − 0.01) ÷ max(days to
    clear, 1), in millions. Same quantity and days to clear as daily profit; only
    the price differs. Blank without a destination listing, and without demand to
    set a pace (no days to clear)" with the blended-figure sentence of daily
    profit, and its tooltip "(13.99M × (1 − 3.75% − 0.6%) − relists − 7.2M
    cost/item) × 25 = 125M over max(5 days to clear, 1)" (the relists term only
    when relists are expected). The revenue/item and ROI tooltips end with "; the
    recent-trade cap 10.8M set the sell price, the listing is 13.99M (30% above)"
    when the cap set the sell price (`capBoundSellPrice`), and their helps define
    the cap. Both new columns sort and filter like the other numeric ones (no
    seeded bound), their cells are never coloured for this, and the dotted mark of
    daily profit (demand observed) sits on daily profit at listing too, since its
    days to clear follow the same demand; ROI at listing has none, like ROI.

19. **The spike cap** (2026-12-10; planning/2026-12-10-demand-spikes-and-idle-days,
    M1). Rocky's ask: "one anomalously big purchase(s) spike (and one giant sale
    anomaly is not indicative of further sales)". One big day is not demand; two
    big days are. **The rule** (`defaultConfig.SPIKE_CAP_MULTIPLE = 3`; a
    non-finite or ≤ 0 value turns it off): among the profitable considered days
    of the 30-day history, the biggest day's high-side volume counts at most
    3 × the runner-up's, before the recency weighting (`calcDemand`); the same on
    the book log's side, where the sample pair with the most fills counts at most
    3 × the next-biggest pair (`computeMarketStats`, option `spikeCapMultiple`,
    which the page sends from the same config). Both sides read the runner-up as
    at least 1 unit, so a lone day of a few units on a quiet type is never cut
    below 3 units, and with fewer than two days (pairs) nothing is capped. Only
    the biggest day (pair) can be cut. The price side is untouched. **Why 3**
    (notes.md §2–3, this Mac's store, 332 types): the biggest day was at least 4×
    the mean of the others for 45 % of types and at least 30 % of the whole
    30-day volume for 12 %, so some rule is needed; "at most 2× the next-biggest"
    touches 22 % of types, "3×" 12 % (3 % lose more than 30 % of their 30-day
    volume; the tenth-percentile type keeps 98 %), against 36 % and 58 % for the
    rules built on the mean or the trade size, which clip legitimately lumpy
    demand. The backtest's uncapped metric (below) says whether 2 or 3 fits.
    **The report** carries the cut and the uncut figures: `dailyDemand` is the
    capped blend; `dailyDemandModelUncapped` and `dailyDemandObservedUncapped`
    (null without observation) are its two parts without the cap; `demandSpike`
    is null or `{date, volume, highVolume, orderCount, countedAs}` (the history
    day cut) and `fillSpike` null or `{from, to, units, countedAs}` (the pair;
    decision 21 replaces the per-pair cap with a per-day one, `{date, units,
    countedAs}`).
    **The words**: no new mark on any cell. The tooltips of quantity, daily
    profit and days to clear end with, when a day was cut, "; biggest day
    2026-11-18: 75,455 units in 12 trades, counted as 900 (3× the next-biggest
    day)" ("in N trades" is left out when the history day has no order count),
    and when a pair was cut, "; biggest observed fill 300 units (11-19
    14:00–15:00 UTC), counted as 15" (both dates when the pair spans midnight);
    both can appear. The quantity and daily profit helps say "Demand counts a
    type's biggest day at most 3× its next-biggest (and the biggest observed fill
    likewise): one big day is not demand; the tooltip names a day that was cut"
    (docs/ui-decisions/2026-12-10--copy--the-spike-cap-shows-in-tooltips-not-a-mark.md).
    **What the run saves**: `dailyDemandModelUncapped` and
    `dailyDemandObservedUncapped` join the prediction fields (the copied rows and
    the recommendation, so the predictions too); the prediction entries gain
    `demandSpike` and `fillSpike` (objects or null; `lib/runs.js` checks the exact
    keys) and `observedFractionVolume` (the fV the estimate blended with, which
    the backtest needs); a run from an older page saves them as null. **The
    backtest** (`scripts/backtest.js`): the demand block keeps the capped ratio
    "market volume ÷ predicted demand" and adds "market volume ÷ predicted
    demand, uncapped", formed as fV × dailyDemandObservedUncapped + (1 − fV) ×
    dailyDemandModelUncapped (the model figure when nothing was observed); runs
    from before the cap do not count in it. `POST /api/market-stats` accepts an
    optional `spikeCapMultiple` (a finite number, 0 turns the cap off; anything
    else is a 400).

20. **Rivals as a re-price rate (behind `RIVAL_MODEL`)** (2026-12-10/11;
    planning/2026-12-10-demand-spikes-and-idle-days, M2). Rocky's rule, in his
    words: "time on top is what matters so an opposing seller willing to update
    4 times as often is 4 times the competition". **Why the observed term already
    is that model and the per-order one is not**: the book log's undercuts a day
    are a count of how often the book was re-priced under us, a rate, and the
    share 1 ÷ (1 + rivals) with rivals in units of us is the time we spend on top.
    The per-order model gives each seller a chance that decays per idle day
    (`RIVAL_RECENCY_DECAY` 0.75), so a seller who re-prices four times a day
    counts about the same as one who re-prices once; it counts sellers, not
    re-prices. **The `'rate'` rule**: each destination sell order's rate a day is
    `min(RIVAL_RATE_CAP, 1 ÷ (2 × max(idle days, RIVAL_MIN_IDLE_HOURS ÷ 24)))`
    (a regular re-pricer is caught halfway between moves), 0 beyond
    `RIVAL_MAX_IDLE_DAYS`, times the same proximity weight as before; R is their
    sum, blended with the observed `undercutsPerDay` by the events coverage as
    before; `rivals = R ÷ OUR_REPRICES_PER_DAY` and `share = 1 ÷ (1 + rivals) =
    ours ÷ (ours + theirs)`. The four constants: `OUR_REPRICES_PER_DAY = 1` (the
    owner checks once a day), `RIVAL_RATE_CAP = 12` a day, `RIVAL_MIN_IDLE_HOURS =
    1` (an idle time under it reads as it), `RIVAL_MAX_IDLE_DAYS = 30` (the
    1 ÷ idle tail is harmonic: 60 days idle would still read 0.008 a day). **The
    relists** under `'rate'`: `expectedRelists = DAYS_TO_COMPLETE × OUR × (1 −
    e^(−R ÷ OUR))`: we answer an undercut at our next check, so about R × H while
    R is small and never more than our own checks (OUR × H); `'decay'` keeps
    rivals × 1 a day × H. **The noise of one idle-time reading** (the comment above
    `rivalWeight` in `estimate.js`): for a regular re-pricer the idle time is
    uniform over the gap between moves, so the reading is right at the median but
    high on average (a true once-a-day seller reads about 2.1 a day under the cap
    of 12 and the 1-hour floor; a 2-hour floor or a cap near 6 roughly halves
    that); an irregular (Poisson) re-pricer reads low (median about 0.72 × its
    rate). Against `'decay'` the rate reads higher for sellers idle under about
    14 h and lower between about 14 h and 9.6 days (2 days: 0.25 against 0.56),
    so for books whose sellers move every day or few `'rate'` lowers the rivals
    and raises the quantity. **Which rule is live**: `RIVAL_MODEL: 'decay'` stays
    the default (saved runs and the page keep today's figures, byte-identical,
    and no page words change) until the backtest's comparison says otherwise
    (M3's second read, after 2026-12-16); then a small follow-up flips the
    default and lands the rivals and share words and the saved runs' meaning
    changes with it. Any other value reads as `'decay'`. **The report** carries
    `rivalModel` (`'decay'` or `'rate'`), the rule the rivals were read by.
    **The backtest** (`scripts/backtest.js`, `public/backtest-calc.js`
    `reEstimate`): each scored copied row is estimated again under `'rate'` from
    its saved market context (the books at the copy and the destination history)
    at the run's `reportGeneratedAt`, with the run's saved fees, floor and horizon
    and the observed figures the row kept (coverage fractions, observed fill
    rate, observed undercuts), so the demand is the saved one and only the rivals
    rule differs; a run without context (older, or trimmed by the storage budget)
    is left out of those lines. Three lines follow the quantity metrics:
    "sold ÷ recommended, rivals as decay (re-estimated)" (the same re-estimate
    under `'decay'`, so the two rules are read from the same rebuilt inputs),
    "sold ÷ recommended, rivals as a rate" (units sold ÷ the `'rate'`
    recommendation) and "predicted share, rivals as a rate", their n counting only
    the rows re-estimated. Two header lines report how many rows were re-estimated
    and how many of them reproduce their saved recommendation under `'decay'`
    (exactly, and within one unit), naming up to three that do not: the context
    saves no clock, `COST_LIMIT` or `isAlwaysShow`, so a mismatch there is read
    before the comparison is.

21. **The observed demand by day, over 30 days** (2026-12-17;
    planning/2026-12-10-demand-spikes-and-idle-days, M4). Rocky's report, in his
    words: "one recent day with around 3000 sales and a history of much smaller,
    fairly regular sales before but only around 50 units per day ... and yet the
    recommended amount to export is around 2649", and "if configured for 5 days,
    does that mean only 5 days of history is considered?". **Why decision 19's
    book-log cap failed** (notes.md §12): it cut the biggest sample pair against
    the next-biggest pair, but 3,000 units sold over one day of hourly samples is
    24 pairs of about 125 units each, so no pair stood out; and the observed
    window was max(days to clear, 3) = 5 days, which the book log (region book on)
    covers fully, so the observed fills replaced the 30-day history model, and its
    cap, entirely: (3,000 ÷ 5 + 50) × share × 5 days = 2,649. **The rule**:
    `POST /api/market-stats` returns `fillsByDay`, the units sold and the covered
    hours of each UTC day of the volume window (a sample pair across midnight
    splits its units by time); the estimate caps the biggest observed day at
    `SPIKE_CAP_MULTIPLE` (3) × max(the runner-up day, the history model's own
    capped daily demand, 1), so the model's day is the floor and a window with
    only one other busy day cannot let the spike through; the days are weighted by
    the history's recency weight (half-life 30 days) and the observed daily demand
    is Σ (weight × counted units) ÷ Σ (weight × covered hours ÷ 24); the blend is as before
    with fV = the volume window's covered fraction. **Two windows**: the observed
    demand reads `VOLUME_WINDOW_DAYS = 30` (`public/export.js`, sent as
    `volumeWindowDays`) whatever the horizon, the history model's own span; avg
    days idle, rivals and their coverage keep max(days to clear, 3)
    (`windowDays`). **Why 30, not 14**: 14 was caution about the book logs'
    retention; the logs grow about 0.2 MB an hour, so the 45 % share of a 1 GB
    budget holds about three months. **The fields**: `fillSpike` is null or
    `{date, units, countedAs}` (the observed day cut); `dailyDemandObservedUncapped`
    stays (now formed in the estimate); `fillsPerDayUncapped`, the stats'
    `fillSpike` and `spikeCapMultiple` are gone from the stats answer and request.
    **The words**: the tooltips of quantity, daily profit and days to clear say,
    when it was cut, "; biggest observed day 2026-12-15: 3,000 units, counted as
    450"; the spike help says the observed demand is the book log's fills over the
    last 30 days, recency-weighted like the history, its biggest day counted at
    most 3× the next-biggest or the model's own day, whichever is larger; "demand
    N% observed" now reads the 30-day fraction. **The API**: `POST
    /api/market-stats` takes `volumeWindowDays` (1-60) beside `windowDays`. **Older
    runs**: a saved `fillSpike` of the old shape `{from, to, units, countedAs}`
    (runs saved 2026-12-11 to 17) still loads and is kept as it came
    (`lib/runs.js`); older stats answers without `fillsByDay` take the old
    uncapped path. **Enduring Electronics** (type 41269; 3,000 units in 2 trades on
    2026-12-15, runner-up 157, sell-side days 133, 61, 65, 96, median day 42): the
    3,000 day counts 450 (3 × the observed runner-up day of 150, which beat the
    model's 29), observed demand 37.89 a day against 151.72 uncapped, and 89 units
    recommended, where the 5-day plain mean gave 2,649.

22. **Stocked items from the linked characters, and what is in transit** (2026-12-17;
    planning/2026-12-17-stocked-items-refresh; UI decision
    2026-12-17--copy--stocked-items-are-read-from-the-linked-characters). Rocky's words: "add a
    refresh button to 'stocked items' that looks at linked characters to get the list ... stocked
    items to either include items in transit or ... add 'items in transit' textarea ... Keeping
    track of what's in stock and what's in transit is proving to be a significant enough amount of
    work that I'd like to automate it." **No new ESI route**: every hourly sync already stores each
    character's assets and open orders as a snapshot and every courier and item-exchange contract
    with its items (`lib/sync.js` `marketTypes` already tells listed, in transit and held apart,
    pool-wide). **The reader** (`lib/stock.js`, `GET /api/stock?stationId=&sourceStationId=`, no
    ESI call, cached a minute): *stocked* at the destination is a linked character's open sell
    orders there (`volume_remain`) plus the packaged stacks in the station hangar (`assets` rows
    with `location_type 'station'`, `location_flag 'Hangar'`, `is_singleton false`; an assembled
    ship, a fitted module or a container's contents are not counted); *in transit* is the items of
    a courier from the start station to the destination whose status is `outstanding` or
    `in_progress`, of an `outstanding` item exchange whose issuer and assignee are both linked
    (escrow, in nobody's assets). A hangar at the start station is not read: Rocky buys and
    wraps the courier at once, and "there will inevitably be a sprinkling of unrelated items"
    there (his words, 2026-12-17, dropping the plan's proposed third stage). A contract seen from two linked
    ledgers counts once; a finished, deleted or expired contract and a hand-off to an unlinked
    character are nothing (the warning of docs/trade-results-plan.md decision 22 already covers the last). Names come from
    `ledger/types.json`, else the page names the type itself. **The page**: a Refresh button
    beside the list syncs the linked characters first (`POST /api/sync {market: false, force:
    true}`; the routes honour their Expires, so a repeat click costs no call), then rewrites the
    generated block of the one textarea; the shape of the text, the marker lines and the words are
    the UI decision's. **The units do not feed the estimate** (question 3's default): the names
    grey and strike the rows as before, the row tooltip and the list line show the units, and the
    saved run's predictions carry `stocked: {listed, held, inTransit}` (null for a type not in the
    answer) so a backtest can read them later. **Why one list**: the estimate treats stocked and
    in-transit alike (never re-buy), so a second textarea would only split what the trailing
    comment already tells apart.

## Gates

- `node --test test/estimate.test.js` passes (Node 22+ treats the argument as a glob, so a bare directory does not work).
- `npm run start`, open `localhost:5001/export.html`, run Jita → Amarr, confirm
  rows stream in, sort, factor/qty linkage, footer sums, copied text format,
  Stop halts the queue, reload restores selections.
- Compare top 20 rows against a run of the current page (same cache) and
  note the ranking differences caused by the estimate changes.

## Agent roster

- Phase 1: sonnet (bounded, clear spec).
- Phase 2: opus (estimate semantics need care; writes the tests too).
- Phase 3: sonnet, after phases 1 and 2 land, since it consumes both.
- Fable: reviews each diff, reruns tests, browser smoke test, commits.
