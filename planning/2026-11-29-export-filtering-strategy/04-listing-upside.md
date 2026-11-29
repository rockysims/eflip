# M4 — "ROI at listing" and "daily profit at listing": the upside the current book offers, shown and not acted on

Size: sm, one phase. Dependencies: M1 (fees in the tooltips), M2 (the ROI tooltip's words).
Review gate: none. Agent: sonnet.

## Scope

Plan decision 6. The sell price rule is unchanged: `min(cheapest listing − 0.01, recent-trade
cap)`, the cap being the mean of the last `DAYS_TO_COMPLETE` profitable days' capped highs. The page
shows what the row would earn at the listing price, so a book that stepped up above recent trades
is visible without changing a quantity, a filter or the ranking. Rocky (2026-11-29) asked for the
daily profit at that price beside the ROI. M5 decides whether the cap rule changes (mean, max of
those days, or the listing price).

Out of scope: any change to `sellPrice`, `revenuePerItem` or the walk.

## Phase — `public/estimate.js`, `public/export.js`, persistence, docs

- Estimate report gains: `listPriceMil` (= `destBestSellPrice − 0.01`, null without destination
  sell orders), `recentTradeCapMil` (= `destRecentAverageSellPrice`, null when there were no
  profitable days), `listRoi` (= `listPrice × (1 − SELL_TAX) ÷ (total.cost ÷ total.volume)`, 2 dp,
  null without a list price; for a floored row the 1-unit cost), `dailyProfitAtListingMil`
  (= `(listPrice × (1 − SELL_TAX) − total.cost ÷ total.volume) × total.volume ÷ max(daysToClearRaw, 1)`
  in millions, the row's own quantity and days to clear, null without a list price or with no
  days to clear), `capBoundSellPrice` (true when `sellPrice < listPrice`, the cap set the sell
  price). Tests: the three cases (listing below the cap, listing above the cap, no destination
  orders), each checking both new figures.
- Column "ROI at listing" after "ROI": `val` listRoi, blank when null; sorts and filters like the
  others; help: "revenue at the listing price (cheapest destination listing − 0.01) ÷ cost/item.
  The recommendation uses the lower of the listing price and the recent-trade cap (the mean of
  the last 5 profitable days' capped highs); when the cap is lower, this column shows what the
  listing price would earn instead". Tip: "listing 13.99M; recent-trade cap 10.8M set the sell
  price (listing 30 % above it)" or "listing is the sell price".
- Column "daily profit at listing" after "daily profit": `val` dailyProfitAtListingMil, blank when
  null; help: "profit on the quantity at the listing price ÷ max(days to clear, 1), in millions.
  Same quantity and days to clear as daily profit; only the price differs. Blank without
  destination orders". Tip: "(13.99M × (1 − fees) − 7.2M cost/item) × 25 = 125M over max(5 days
  to clear, 1)".
- The revenue/item and ROI tooltips end with the same sentence when `capBoundSellPrice`. No colour.
- The report also carries `recentTradeCapMaxMil`: the max (not the mean) of the same five profitable
  days' capped highs, the candidate cap M5 scores beside the mean and the listing price. Shown
  nowhere; saved so the backtest needs no re-estimate for the price variants.
- Saved runs: `listRoi`, `dailyProfitAtListingMil`, `listPriceMil`, `recentTradeCapMil` and
  `recentTradeCapMaxMil` join `PREDICTION_EXTRA_FIELDS` (predictions) and `ROW_EXTRA_FIELDS` (copied
  rows), number or null, absent allowed.
- Docs: `docs/export-improvements-plan.md` report shape and columns; ruling
  `2026-11-29--layout--roi-at-listing-is-a-column-the-sell-price-rule-is-unchanged.md` (Why: Rocky's
  "revenue/item assumes an average sell price even if the real sell price is potentially much
  higher", and the ledger reading in notes.md that argues for measuring before changing).

## Validation

`node --test test/*.test.js` green; `node --check`. Browser: sort by "ROI at listing" and by "daily
profit at listing" descending and hover a row whose listing exceeds the cap; a type with no
destination orders shows blank cells.

## Definition of done

The two columns and the tooltips agree with the report fields; no quantity, filter or sort default
changed; gates green; docs and the ruling in place.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
