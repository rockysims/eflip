---
kind: plan
size: sm
depth: roadmap
status: done
repo: eflip
created: 2026-12-03
completed: 2026-12-03
commit: 81f10a2
adr: none
---

# Courier and hand-off cost is split by buy value, not packaged volume

Size `sm`: one implementation pass in `public/results-calc.js` and its tests, the dead volume
plumbing on the three pages, and the docs. No ADR: this repo records lasting decisions in
`docs/*-plan.md` (decision 23 of docs/trade-results-plan.md).

## Goal

Rocky (2026-12-03): four Siren II bought at 28.27M and sold at 44.91M showed −5.15M profit a unit
on the orders page, because rule 6 split the courier's cost by packaged volume and a Support
Fighter is 3,000 m³. His reward is 10 % of the collateral, which is the goods' value, so haul cost
is a share of value, not of volume. See [notes.md](notes.md).

Terms (the UI's own words where it has them):
- **landed cost**: buy price plus haul plus buy-order fee per unit (the orders page's tooltip).
- **haul**: courier, hand-off and (if counted) hauler-bonus cost carried by units (results page
  column).
- **carried lots**: the lots a courier's cost lands on: the lots of the batches it claims, or
  the oldest unhauled lots of its item types, or the issuer's unhauled lots at the source (rule 6).

Acceptance:
- A courier's cost is split over the units it carries in proportion to their buy value:
  `share_T = qty_T × price_T / Σ qty × price`, `price_T` the quantity-weighted mean buy price of
  the carried lots of T. A courier whose reward is 10 % of the goods' value puts 10 % of each
  unit's buy price on it, whatever its volume (the test reproduces Rocky's case).
- A hand-off's own fees (rule 7) reach the batch's lots by the same split.
- A type carried with no lot at all is valued at the mean unit value of the carried lots and
  flags `est` on the lot, the batch and the type row; units of a sourced type beyond its lots
  (unsourced) are valued like its lots and their share reaches no lot, as before.
- `results-calc.js` no longer reads `m3`; the results, insights and orders pages stop recomputing
  when volumes arrive and their comments no longer say volumes split the haul.
- Totals per courier are unchanged; only the split between its items moves. `node --test
  test/*.test.js` is green (679 before).

## Scope

In: `public/results-calc.js` (`perUnitByM3` → `perUnitByValue`, its four callers, `m3Of`, the
`m3` input, comments), `test/results-calc.test.js` (titles, comments, the hand-off fee
expectations, the unknown-value case, Rocky's case), `public/results-shared.js`,
`public/orders.js`, `public/insights.js` (dead volume plumbing and comments), `scripts/backtest.js`
and `lib/sold-before.js` (the `m3` they fed to compute, if nothing else uses it),
`docs/trade-results-plan.md` (rules 6 and 7, Phase 4 notes, decision 23), this folder.

Out: the export page's estimate (`HAULING_REWARD_FRACTION`, already by value); courier-to-batch
matching by contract volume (`pickBatchesByVolume`, unrelated to type m³); the orders page's
layout; backfilling anything on the live machine (the pages recompute from the ledger on load).

## The rule

```
perUnitByValue(cost, qtyByType, lots):
  value_T  = Σ(unitPrice × qty) / Σ qty over the lots of T          (unknown when T has no lot)
  fallback = Σ(unitPrice × qty) / Σ qty over all lots                (for a T with no lot; est)
  perUnit_T = cost × value_T / Σ_T (qty_T × value_T)
```

## Validation

- Gate: `node --test test/*.test.js`.
- Rocky's case as a test: 4 units at 28,270,000 and 100 at 1,000,000 in one courier whose reward
  is 10 % of the buy value; each lot's `haulPerUnit` is 10 % of its unit price.
- On the live machine, after a pull: the Siren II row's landed cost should read about 31.1M and
  its profit about +9.9M a unit; the other items of that courier move the other way by 71.6M in
  all.
