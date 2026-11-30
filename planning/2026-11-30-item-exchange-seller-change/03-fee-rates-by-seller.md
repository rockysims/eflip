# M3 — Fee rates keyed by character: a "seller" Run input on the export page

Size: sm, two phases (P3.1 server, P3.2 page). Dependencies: none (independent of M1 and M2).
Review gate: end of P3.2 (a browser check of the header with both sellers). Agent: sonnet.

## Scope

Rocky (2026-11-30): "fee rates should be keyed by character (since different characters can have
different skills which can lead to different fee rates I think)". The route answers every linked
character's rates from that character's ledger alone; the export page lets the owner pick whose
rates a run charges, defaulting to today's choice (the last to sell at the destination).

Out of scope: rates from skills and standings, the estimate's formulas, the orders page (its
relist-fee rate is already per character and station, order-monitor decision 15), "sold before"
(pooled by design).

## P3.1 — the server (`lib/fee-rates.js`, `lib/api.js`, tests)

- `feeRatesAt({ledgers, snapshots, names, stationId, now})` answers
  `{sellers: [{characterId, characterName, lastSoldAt, salesTax, listingFee}], suggestedId}`:
  one entry per linked character (every key of `ledgers`), each side computed by running
  `resultsCalc.compute` on that character's ledger alone (as the single-character path does today),
  the defaults where that ledger has no pair inside the 90-day window; `lastSoldAt` the character's
  newest sale at the station inside the window, else null; sorted by `lastSoldAt` desc, then name,
  then id. `suggestedId` = `lastSeller(...)` (today's rule), null when nobody sold. `readInputs`
  unchanged.
- `GET /api/fee-rates?stationId=` answers the new shape; the 60 s per-station cache and the 503
  before SSO stay. `test/fee-rates.test.js`: two sellers with different paired rows get their own
  rates (never one's tax with the other's listing); a seller with no rows gets the defaults with
  `source: 'default'`; `suggestedId` is the last seller; the sort. `test/sync-api.test.js` (or
  wherever the route is tested): the answer shape.

## P3.2 — the page (`public/export.js`, `public/export.html`, `public/export-persist.js`)

- Run inputs (`export.html` about line 255, beside "days to clear" and "min ROI"): `<label>seller
  <select id="seller"></select></label>`, title "whose ledger the sales tax and listing fee come
  from; read when you press Run". Filled from the fee-rates answer at page load and again at Run
  (names and ids come with it; no second request); hidden (`hidden` attribute) while the answer
  lists fewer than two sellers, per the character-column ruling of 2026-11-26. The chosen id is
  remembered per destination station in `localStorage` (`sellerId:<stationId>`); with none stored,
  or a stored id no longer in the answer, the `suggestedId` is selected.
- `fetchFeeRates` / `feesFromAnswer` (about lines 195–270): `feesFromAnswer(answer, sellerId)`
  picks that seller's entry; on a failed or 503 fetch the defaults stand and the header says so, as
  today. `reportConfig` unchanged otherwise (`SELL_TAX`, `RELIST_FEE_RATE` from the picked rates).
- Header: as today, naming the seller: `fees 3.75 % tax + 0.6 % listing (Grant Isk, tax paid …,
  listing paid …)`; with defaults: `fees 8 % tax + 2.4 % listing (Max: defaults, no paired sale or
  listing at Amarr in 90 days)`; without a server: unchanged wording.
- Saved runs: a top-level tolerant field `sellerId` (number or null, absence allowed) beside
  `horizonDays` in `export-persist.js buildRun`; `lib/runs.js` validates it as an optional integer
  beside `horizonDays` (about lines 169 and 224) and lists it with the run (about line 273). Older
  files without it still validate. One test in `test/runs.test.js`, which covers `buildRun` and
  the store's validation.

## Ruling and docs

- `docs/ui-decisions/2026-11-30--layout--seller-is-a-run-input.md`: Situation (the rates came from
  whichever linked character sold last at the destination, so with two sellers the header could
  switch between them from one run to the next, and a run planned for the new seller charged the
  old one's rates); Proposed (keep the last-seller rule); Chosen (a "seller" Run input, default the
  last seller, remembered per destination, hidden with one linked character; the header names the
  seller; the run saves the choice); Why (Rocky's words above); Pattern: the 2026-11-26
  character-column ruling (hide while one character has rows); Status ruling.
- `docs/ui-decisions/2026-11-29--status--fee-rates-come-from-the-ledger-newest-first.md`: a dated
  note that the character is now chosen by the Run input.
- `docs/export-improvements-plan.md`: the fee line gains the seller input; `README.md` export page
  section: the Run inputs list.

## Validation

`node --test test/*.test.js` green; `node --check` per changed file. Browser (Fable), a worktree
server with `EFLIP_DATA_DIR` at the inventory-ui-updates data: `export.html` Jita → Amarr lists
Ivan and Grant in the seller input with Grant selected; Run shows Grant's rates with dates; picking
Ivan and Run shows the defaults with "no paired sale or listing at Amarr"; the saved run's JSON
carries `sellerId`; a reload keeps the choice. With `EFLIP_DATA_DIR` unset the input is hidden and
the header reads as today.

## Definition of done

Two sellers never mix rates; the input shows only with two or more linked characters; the header,
the tooltips and the saved run agree on the seller; gate green; the ruling in place.

Sub-agent reminders: do not commit; do not expand scope; do not change the estimate's formulas;
stop and report if blocked; report what changed, what was validated and any deviation.
