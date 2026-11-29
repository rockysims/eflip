# M2 — Competition as a share of demand; the "too much competition" filter removed

Size: md, two phases. Dependencies: M1 merged (the tooltips it rewrites mention the fees). Review
gate: end of P2.1 (Fable reads the estimate diff and the worked examples before P2.2 starts).
Agents: opus for P2.1 (semantics), sonnet for P2.2 (page words, persistence, docs).

## Scope

Plan decisions 1, 2 and 3 (relists). The recommended quantity and days to clear follow our share
of the destination's sell-side demand, `1 / (1 + rivals)`, with no stock subtraction;
`competingVolume` leaves the estimate; the "too much competition" filter and its red cell go; the
expected relist fees, one re-price per expected rival on half the stock, come off revenue per item.

Out of scope: the demand model, days of supply, the rivals weights (recency × proximity), the
observed blend's coverage rules, the walk (ROI floor, spend cap, 1-unit floor, stop reasons).

## P2.1 — `public/estimate.js` and `test/estimate.test.js` (opus)

Rules, in `computeItemReport`:

```
rivalsModel     = Σ rivalWeight(order) over destSellOrders            (unchanged)
rivalsObserved  = max(0, observed.undercutsPerDay) / c.REPRICES_PER_RIVAL_PER_DAY   (sellers, not events: was undercuts × max(daysToClear, 1))
rivals          = fE > 0 && rivalsObserved !== null ? fE × rivalsObserved + (1 − fE) × rivalsModel : rivalsModel
share           = 1 / (1 + rivals)
demandCap       = dailyDemand × share × c.DAYS_TO_COMPLETE            (was dailyDemand × H − competingVolume)
daysToClearRaw  = dailyDemand > 0 ? total.volume / (dailyDemand × share) : null
daysOfSupplyRaw = unchanged (supplyVolume / dailyDemand)
expectedRelists = rivals × c.REPRICES_PER_RIVAL_PER_DAY × c.DAYS_TO_COMPLETE                (our re-prices over the horizon)
gross           = sellPrice × (1 − c.SELL_TAX)
relistCostPerItem = sellPrice === null ? 0 : min(gross, expectedRelists × c.RELIST_FEE_RATE × sellPrice × c.RELIST_REMAINING_FRACTION)
revenuePerItem  = sellPrice === null ? 0 : gross − relistCostPerItem   (never negative; was without the relists)
```

Two quantities, not one (amended 2026-11-29 at the P2.1 review: the first cut counted undercut
EVENTS over the horizon as rivals, so one seller re-pricing twice a day became ten rivals and a 1/11
share): `rivals` counts competing SELLERS and sets the share; `expectedRelists` counts our RE-PRICES
and sets the relist charge. An active rival re-prices about once a day (`REPRICES_PER_RIVAL_PER_DAY
= 1`), so the observed daily undercut rate stands in for the number of active rivals, and each rival
costs one re-price a day over the horizon.

New config: `RELIST_FEE_RATE` (default `BROKER_FEE_DEFAULT`; the page passes the run's listing fee
rate, `fees.listingFee`), `RELIST_REMAINING_FRACTION = 0.5` (the stock left, on average, when a
re-price comes: re-prices spread over the clearing time while the stock runs down linearly) and
`REPRICES_PER_RIVAL_PER_DAY = 1` (M5 tunes it against the realized relist share). `COMPETE_BAND`
leaves defaultConfig (nothing reads it). Why
one re-price per rival: Rocky undercuts back ("yes I undercut"), and a relist costs the listing fee
rate on the value still unsold whatever the price change (notes.md, M1 review). The relist cost
enters before the walk, so the marginal ROI stop and the floor see the net revenue. `calcDemand`'s
profitable-day test keeps its own `sellRevenue` without relists: it asks whether a day's trades
were profitable at all, not what we net.

- Rivals is computed before the walk now (it no longer needs days to clear); the blend stays
  exactly today's otherwise, and `rivalsObserved` in the report is the horizon figure.
- `competingVolume` and its computation go. A comment where the cap is formed says why nothing is
  subtracted: the sell price is at most the cheapest listing − 0.01, so no destination stock is
  ahead of us at listing; what competes is undercutting, and that is the share.
- Report: add `share` (3 dp), `relistCostPerItemMil` (3 dp, milsNum, as charged) and `expectedRelists`
  (2 dp, so the tooltip can say "6 expected relists"); remove `competingVolume`; keep `rivals`, `rivalsModel`,
  `rivalsObserved`, `supplyVolume`, `horizonVolume`, `stopReason` and the rest unchanged.
- `tooMuchCompetition` is deleted; `applyFilters` keeps `no report`, `nothing to buy`, `not
  profitable`; `limitBreaches` returns `['daysToClear']` or `[]`.
- Tests: rewrite `competing volume counts only dest orders within the band`, `buy cap without
  overhang`, `buy cap with overhang`, `out-of-band stock counts toward competing volume only by its
  rival weight`, the `applyFilters reasons` competition case and the `limitBreaches` rivals case.
  Add: no rivals gives `cap = demand × H`; one just-touched in-band seller halves it; the same
  seller idle 20 days leaves it within 1 %; three active sellers quarter it; observed undercuts at
  `fE = 1` set rivals to `undercutsPerDay × H`; days to clear equals the horizon when demand bound
  the walk and is shorter when the ROI floor did; the realistic regression fixture's new figures.
- Relist tests: no rivals charges nothing; one rival over a 5-day horizon at a 0.6 % listing fee on a
  10M sell price means 5 expected relists and takes 0.15M off revenue per item (5 × 0.006 × 0.5 ×
  10M); the marginal stop sees the net figure (a fixture where the relists alone push the next order
  under the floor); many rivals clamp revenue at 0 ('nothing to buy'); a negative observed undercut
  rate counts as 0; `REPRICES_PER_RIVAL_PER_DAY` 2 halves the observed rivals and leaves
  expectedRelists unchanged; `RELIST_FEE_RATE` 0 restores today's revenue exactly.
- Worked examples to assert (demand 10/day, horizon 5, enough cheap source stock): one active
  seller → 25 units, days to clear 5; same seller 20 days idle → 49–50; three active → 12.

## P2.2 — page words, persistence, docs (sonnet)

- `public/export.js`: the quantity help and `recommendedClause` ("Recommended = 5 days of demand ×
  your share 1 / (1 + rivals), bought while each order still clears 1.5x ROI"); the quantity tip
  ("demand 10/day × share 0.5 × 5 days"); the days to clear help and tip ("quantity ÷ (demand ×
  share)"); the rivals help ends "…sets your share of demand, 1 / (1 + rivals)" and loses the
  filter and red sentences; `BREACH_TEXT` loses `rivals`; the "competing" word disappears from the
  page. Define "share" and "rivals" in the quantity help where they first appear.
- `public/export-persist.js` / `lib/runs.js`: `competingVolume` stays in `PREDICTION_FIELDS`
  (written as null from now, so older files still validate); `share` and `rivals` join a tolerant
  per-row list (number or null, absent allowed), validated like `OBSERVED_FIELDS`. Tests in
  `test/runs.test.js`.
- `public/insights.js` / `insights-calc.js`: the calibration reads `profitPerItemMil` and
  `daysToClear` only; confirm nothing reads `competingVolume`.
- `reportConfig` passes `RELIST_FEE_RATE: fees.listingFee`. The revenue/item help and tooltip name the
  relists: "sell price 13.99M − 3.75% sales tax − 0.6% listing fee − 0.42M expected relists (6 re-prices:
  1.2 rivals × 1 a day × 5 days, at 0.6% on half the stock)"; the two `COMPETE_BAND` mentions in the
  helps go; the order revenue help and tip the same; the ROI help's
  "revenue being after ..." adds "and the expected relists". The saved run keeps
  `relistCostPerItemMil` in the tolerant per-row list.
- Docs: `docs/export-improvements-plan.md` Phase 2 items 4, 5, 7, 11, 13, item 17 (fees: relists now
  charged) and the report shape; ruling `2026-11-29--status--expected-relists-are-charged-one-per-rival.md`
  (Why: Rocky's "Yes, charge relists" after the M1 review's finding);
  rulings `2026-11-29--status--quantity-is-a-share-of-demand-not-demand-minus-stock.md` and
  `2026-11-29--status--no-too-much-competition-filter.md` (Situation / Proposed / Chosen / Why with
  Rocky's words "assuming I'll compete with them for an equal share of the volume", "yes I
  undercut" / Pattern none / Status ruling).

## Validation

`node --test test/*.test.js` green; `node --check` per file. Browser: a row with one active seller
roughly doubles its quantity against the saved run of the same route (compare with a run saved
before M2 on the live machine when available); the rivals cell is never red; hovering quantity and
days to clear reads the share.

## Definition of done

`competingVolume` is computed nowhere in `public/`; "too much competition" appears nowhere in
`public/` or `test/`; every quantity and days-to-clear tooltip names the share; gates green; docs
and the two rulings in place.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
