# Done (2026-12-03)

Implemented on `claude/siren-ii-profit-bug-cf1e8f` in 81f10a2, then this closure. Gate:
`node --test test/*.test.js` 680 passing (679 before; one test replaced, one added).

## What landed

- **`public/results-calc.js`**: `perUnitByM3` became `perUnitByValue(cost, qtyByType, lots)`:
  a type's value is the quantity-weighted mean buy price of its carried lots, a type with no lot
  takes the mean of the rest and flags `est`, and per-unit cost is cost × value_T / Σ qty × value.
  A courier's split is worked out once, after its carried lots are known (the batches branch used
  to split before it had them); a hand-off's fee reaches the batch's lots the same way. The `m3`
  input and `m3Of` are gone; `pickBatchesByVolume` (contract volume) is untouched.
- **Pages**: `results-shared.js` looks up item names only and no longer recomputes when volumes
  arrive; `orders.js` and `insights.js` drop the volume count from their cache keys; the status
  text reads "looking up item names". `lib/sold-before.js` and `scripts/backtest.js` stop
  passing `m3`.
- **Tests** (`test/results-calc.test.js`): titles and arithmetic comments say buy value; the
  hand-off fee case (T1 from three lots at 120, 110, 100 and T2 at 1000: 5000/9 and 5000 a unit);
  a type with no lot at all (valued at the mean of the rest, `est` on lot, batch and type row);
  Rocky's case (4 units at 28.27M and 100 at 1M, reward 10 % of their value: each lot carries 10 %
  of its price, with or without volumes passed in).
- **Docs**: `docs/trade-results-plan.md` rules 6 and 7, the Phase 4 test note and decision 10,
  decision 23.

## Validation

- Gate green (680).
- Real ledger on this Mac (Grant and Ivan, 103 lots, 4 couriers; the live data is on the other
  computer), old and new calc side by side, read-only: every courier's cost still lands in full on
  its lots; the new haul-to-price ratio is constant within each courier (0.120, 0.103, 0.125: the
  reward plus fees over the goods' value, Rocky's 10 % of a rounded-up collateral) where the unit
  fallback had ranged 0.0002 to 2.74; 24 `est` lots became 0; realized profit over everything
  moved 819.35M to 822.24M only because haul shifted between sold and unsold units.
- Not checked here: the pages in a browser against live data (no Siren II trade on this Mac). On
  the live machine, after a pull, the Siren II row should read a landed cost of about 31.1M and a
  profit of about +9.9M a unit, and the other items of that courier should move the other way by
  71.6M in all.
