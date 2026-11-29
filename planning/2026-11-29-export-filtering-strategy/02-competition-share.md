# M2 — Competition as a share of demand; the "too much competition" filter removed

Size: md, two phases. Dependencies: M1 merged (the tooltips it rewrites mention the fees). Review
gate: end of P2.1 (Fable reads the estimate diff and the worked examples before P2.2 starts).
Agents: opus for P2.1 (semantics), sonnet for P2.2 (page words, persistence, docs).

## Scope

Plan decisions 1 and 2. The recommended quantity and days to clear follow our share of the
destination's sell-side demand, `1 / (1 + rivals)`, with no stock subtraction; `competingVolume`
leaves the estimate; the "too much competition" filter and its red cell go.

Out of scope: the demand model, days of supply, the rivals weights (recency × proximity), the
observed blend's coverage rules, the walk (ROI floor, spend cap, 1-unit floor, stop reasons).

## P2.1 — `public/estimate.js` and `test/estimate.test.js` (opus)

Rules, in `computeItemReport`:

```
rivalsModel     = Σ rivalWeight(order) over destSellOrders            (unchanged)
rivalsObserved  = observed.undercutsPerDay × c.DAYS_TO_COMPLETE       (was × max(daysToClear, 1))
rivals          = fE > 0 && rivalsObserved !== null ? fE × rivalsObserved + (1 − fE) × rivalsModel : rivalsModel
share           = 1 / (1 + rivals)
demandCap       = dailyDemand × share × c.DAYS_TO_COMPLETE            (was dailyDemand × H − competingVolume)
daysToClearRaw  = dailyDemand > 0 ? total.volume / (dailyDemand × share) : null
daysOfSupplyRaw = unchanged (supplyVolume / dailyDemand)
```

- Rivals is computed before the walk now (it no longer needs days to clear); the blend stays
  exactly today's otherwise, and `rivalsObserved` in the report is the horizon figure.
- `competingVolume` and its computation go. A comment where the cap is formed says why nothing is
  subtracted: the sell price is at most the cheapest listing − 0.01, so no destination stock is
  ahead of us at listing; what competes is undercutting, and that is the share.
- Report: add `share` (3 dp); remove `competingVolume`; keep `rivals`, `rivalsModel`,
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
- Docs: `docs/export-improvements-plan.md` Phase 2 items 4, 5, 7, 11, 13 and the report shape;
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
