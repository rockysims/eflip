# Haul cost split by value, not volume — discovery notes

Repo `eflip`, plan folder `planning/2026-12-03-haul-split-by-value/`. Branch
`claude/siren-ii-profit-bug-cf1e8f`, fast-forwarded onto `origin/feature/export-rework` (2d3cc8b)
on 2026-12-03 before any reading. The live data is on Rocky's other computer; this Mac's ledger
(worktree inventory-ui-updates-0ad212, synced 2026-12-03) has no Siren II trade, so the diagnosis
is from the code and the figures Rocky read off the live orders page.

## Rocky's report (2026-12-03)

"Seems like there is something wrong with orders.html that is causing 4 'Siren II' to show a
profit of '-20.6M' (-5M each) but when I look in game I bought them for 28.27M each and sold for
44.91M each so it sure seems like the negative profit figure is incorrect..."

The export-snapshot panel of the Siren II sales row on the live machine (run figure vs now):

| row | export run | now |
|---|---|---|
| sell price / the day's average price | 44.91M | 44.91M |
| cost per item / landed cost of the units sold | 31.10M | 46.18M |
| profit per item / the day's profit per unit | +11.46M | −5.15M |
| days to clear / days since listed | 2.9d | 4h |
| daily demand / daily volume now | 1.46 | 7.00 |

The per-type-and-day table: gross 179.6M, net 164.1M, profit −20.60M.

## What the figures say

- Gross 179.6M = 4 × 44.91M. Net 164.1M, so tax and fees took 15.5M (8.6 %): ordinary.
- Net − profit = 184.7M = the landed cost charged, 46.18M a unit. The buy price is 28.27M, so
  17.91M a unit (71.6M over the four) is haul and buy-order fee. Buy-order fees are a few
  thousand ISK; the rest is haul.
- The export snapshot's 31.10M is 28.27M × 1.10: `estimate.js` and `export.js` price haul at
  `HAULING_REWARD_FRACTION = 0.10` of the buy price. That is how Rocky sets a courier's reward:
  10 % of the collateral, and the collateral is the goods' value (every delivered courier in the
  local ledger has reward / collateral = 0.100).

## Why the calc charged 71.6M to four units

`public/results-calc.js`, rule 6 of docs/trade-results-plan.md: a courier's cost (reward, broker
fee, rolled-in dead couriers, bonus when counted) is split over the units it carries by packaged
volume, `perUnitByM3`. Siren II (type 40570, group Support Fighter) has a packaged volume of
3,000 m³ per unit (public ESI `/universe/types/40570`): the four were 12,000 m³. The couriers in
the local ledger carry 13 to 207 m³ in total. Whatever else shared that courier was a rounding
error next to the fighters, so they absorbed nearly all of its cost, and the rest of that courier
was hauled almost for free: the total per courier is right, its split between items is not.

The hand-off fee (rule 7, decision 22) reaches a batch's lots per m³ the same way; it is small.

## Confirmed on the live machine

Rocky hovered the Siren II cost-of-goods cell on the results page ("buy X + haul Y + buy-order
fees Z"): haul was the ~71.6M expected. Not FIFO taking older, pricier lots.

## Rocky's decisions (2026-12-03, asked as one numbered list)

1. The results page shows haul of about 71.6M for Siren II: **yes**.
2. Switch the courier-cost split from volume to value share: **yes**.
3. Hand-off broker fees (rule 7) follow the same value split: **yes**.

## Alternatives considered

- Keep the volume split and accept that bulky items show losses: rejected (2).
- Use the courier's `collateral` as the denominator: it is a rounded total Rocky types (210M,
  260M, 140M in the local ledger), so shares would not sum to the cost; the carried lots' summed
  buy value is self-consistent and lands the whole cost on lots.
- Per-lot weights (a lot bought at 120 carries more haul than one at 100): more precise than the
  type's mean price but harder to state and to check by hand; the collateral is a rounded total
  anyway. The rule uses the type's mean buy price over its carried lots.
- Dropping a type with no lot from the split (its units' share landing on the others): overstates
  the known lots' haul. Valuing it at the mean of the carried lots and flagging `est` keeps the
  known lots' per-unit cost closest to right, which is what the old "m3 unknown → by units" case
  did for volume.
