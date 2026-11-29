# M1 — Fee rates from the ledger; active days default 0.1

Size: sm, three phases (P1.1–P1.3). Dependencies: none. Review gate: end of P1.2 (a browser check
of the header with Rocky). Agent: sonnet, with the exact lines named below.

## Scope

The estimate's sales tax and listing fee come from the selling character's ledger, newest paired
rows first, shown in the report header with their source and date, saved with the run; the
defaults (8 %, 2.4 %) remain the fallback. The active days column's default minimum becomes 0.1.

Out of scope: relist fees in the estimate (plan decision 3), a manual fee input, the buy side's
fees (Jita buys from sell orders pay none), anything about competition or triage.

## P1.1 — the rates (`public/results-calc.js`, `lib/fee-rates.js`, tests)

- `results-calc.js compute` already pairs `transaction_tax` rows with sells (rule 4, `matchTax`,
  about lines 384–450) and keeps `ctx.observedTaxRate` = the newest pair's rate; it also matches
  `brokers_fee` rows to sell orders at D and labels the first as `listing`, later ones `relist`
  (about lines 497–505). Expose, in `compute`'s output, `feeRates: {salesTax: {rate, at,
  characterId} | null, listing: {rate, at, characterId, orderId} | null}`: the newest pair of each
  kind. Listing rate = fee ÷ (the order's price at listing × `volume_total`); the price at listing
  is the first entry of the order's price path (results-calc tracks it for relists), else the
  order's current price with `approx: true`. Add tests beside the existing fee tests.
- New `lib/fee-rates.js` (server, like `lib/sold-before.js`): `feeRatesAt({ledgers, stationId,
  now})` runs `compute` on the pooled ledgers for the last 90 days with the station as D, then
  picks: the character with the newest sell transaction at the station; else any linked character;
  else nothing. Returns `{salesTax: {rate, source: 'ledger' | 'default', characterId,
  characterName, at}, listingFee: {…}}`, defaults filled from `estimate.defaultConfig`'s 0.08 and
  0.024 (move those two into named constants `SALES_TAX_DEFAULT`, `BROKER_FEE_DEFAULT` there).
  Pure given its inputs; tests with the sold-before fixture (`test-support/sold-before-fixture.js`).

## P1.2 — the route, the header, the estimate (`lib/api.js`, `public/export.js`, `export.html`, `estimate.js`, `export-persist.js`)

- `GET /api/fee-rates?stationId=` (`requireConfigured`), answers cached 60 s per station like
  sold-before; 503 before SSO is set up, like the other ledger routes.
- The page reads it when Run is pressed (a Run-time input, like days to clear and min ROI; nothing
  to type), once per run, and on failure or 503 uses the defaults and says so. `reportConfig`
  gets `SELL_TAX: salesTax + listingFee`; the row's `minRoi`/`daysToComplete` plumbing gains
  `fees` so re-estimates and search lookups use the run's rates. `sellPriceOf`, the revenue/item,
  order revenue and ROI helps and tooltips use the run's two rates instead of the util constants.
- Report header: `Jita → Amarr · 5 days to clear · min ROI 1.5 · fees 3.75 % tax + 2.4 % listing
  (Grant, paid 2026-11-27)`; with defaults: `fees 8 % tax + 2.4 % listing (defaults: no ledger)`.
  The header's title attribute explains "newest paired sale and listing of the character who last
  sold at the destination".
- Saved runs: `config.SALES_TAX`, `config.BROKER_FEE`, `config.SELL_TAX` already exist
  (`CONFIG_FIELDS`); they now carry the run's rates. No schema change.
- `estimate.js`: `SELL_TAX` stays the one config the estimate reads; only its default moves to the
  two named constants. No formula change.

## P1.3 — active days default 0.1 (`public/export.js`, docs)

- The seed block (about line 797) seeds `activeDaysFraction` min 0.2 once under `colFiltersSeeded`.
  Add a versioned step: when `colFiltersSeedVersion < 2`, set the min to 0.1 if the stored value is
  exactly 0.2 (or the key is absent and the first seed has run), then record version 2. A value the
  owner changed is left alone. The column help says "the default min is 0.1".
- Docs: `docs/export-improvements-plan.md` Phase 2 item 11 and Phase 3 item 12 (0.2 → 0.1);
  `docs/ui-decisions/2026-11-25--status--colour-a-cell-red-when-it-breaks-a-filter-limit.md`
  gains a dated note; new ruling `2026-11-29--layout--active-days-default-min-is-0-1.md` (Situation
  / Proposed: drop the default / Chosen: 0.1, kept / Why: "drop to 0.1 but keep it" / Pattern none /
  Status ruling); new ruling `2026-11-29--status--fee-rates-come-from-the-ledger-newest-first.md`
  with Rocky's "most recent rate ... (not the average)". README: the export page section names the
  header's fee line and the route.

## Validation

`node --test test/*.test.js` green; `node --check` per changed file. Browser (a worktree server
with `EFLIP_DATA_DIR` pointed at the inventory-ui-updates data, `PORT=5002`): the header shows
Grant's rates with a date; with `EFLIP_DATA_DIR` unset it shows the defaults and says so; the ROI
of a row moves accordingly; the active days min reads 0.1 after a reload of a page that had 0.2.

## Definition of done

The constants 0.08 and 0.024 appear only as the named defaults; the header, the tooltips and the
saved run agree on the run's rates; the active days default is 0.1 everywhere it is written; gates
green; docs and the two rulings in place.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
