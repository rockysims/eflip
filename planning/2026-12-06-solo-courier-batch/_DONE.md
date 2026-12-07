# Done (2026-12-06)

Implemented on `claude/batch-recognition-no-exchange-1676bc` in d660eea, then this closure. Gate:
`node --test test/*.test.js` 695 passing (680 before: 11 calc tests net, 4 sync and ledger tests).

## What landed

- **`public/results-calc.js`**: `indexCouriers` (records and dead-courier roll-in) runs before
  `buildBatches`, which now walks finished hand-offs and live route couriers together in
  `date_issued` order (hand-off first on a tie). `claimCourier` is the old claiming; when a courier
  claims nothing, `courierBatch` forms a batch under the courier's id, `kind: 'courier'`: the
  item-list path (per type, the issuer's own lots, newest first, rest unsourced) or the empty-list
  path (candidates in the hour before at S, cluster at 10-minute gaps, whole cluster only when
  Σ qty × packaged m³ equals the contract volume within 0.01 m³; else `courierNoFit` or
  `courierVolumeUnknown` and nothing). `buildCouriers` is cost only, over the batches a courier
  claimed or formed; the two no-batch fallbacks are gone. New input `types` (packaged volumes,
  matching only); options `courierLotWindowMinutes`, `courierLotGapMinutes`,
  `courierVolumeEpsilon`; `batchOut` adds `kind` and `collateral`.
- **Sync and ledger**: `typeRecords` fetches the public `/universe/types/{id}` for every type in a
  character's transactions and contract items that `data/ledger/types.json` lacks (cap
  `MAX_TYPE_CALLS` 60, leftover in `typesPending`; a 404 is remembered); `ledger.readTypes` and
  `mergeTypes`; `derive.buildTypes` rebuilds the file from raw; `/api/ledger` returns `types`;
  `results-shared.js` passes it to `compute` and seeds item names from it.
- **Pages**: the courier batch line ("Courier contract N (delivered, reward …), issued …, <name>
  bought and sells, k types from purchases, collateral …, bought for …, v m³ · no hand-off"), the
  two warnings, "hand-off or courier" in the waiting line, the unbatched-lots help and the insights
  empty states.
- **Docs**: rules 2 and 6, inputs, as-built decision 2, the test list, decision 24;
  `docs/ui-decisions/2026-12-06--copy--a-courier-with-no-hand-off-is-a-batch.md`.

## Validation

- Gate green (695).
- Real ledger on this Mac, read-only, old and new calc side by side: identical (every courier
  there has a hand-off). The volume identity (contract volume = Σ qty × packaged m³) holds on
  all seven contracts with items.
- Inference dry run: each hand-off removed and its courier re-issued by the buyer. The two
  single-session couriers form a courier batch of exactly the hand-off's lots (7 and 8 lots). The
  courier that carried two sessions 36 minutes apart is refused, `courierNoFit` 47 m³ against
  206.51 m³, as plan.md predicted.
- Browser, on a mutated copy of that ledger in the scratchpad (one courier re-issued by Ivan, its
  hand-off removed, `types.json` filled): the results page's "All synced history" window lists
  "4 batches in this window, 1 seller change" and the courier batch line reads as ruled, with the
  later hand-off's seller change hanging off it; no console errors.
- Not checked in a browser: the two warning texts (unit-tested through the calc, rendered from the
  same code path as the pool-edge warnings) and the insights page.
- On the live machine, after a pull and one sync per character: `types.json` fills (60 types a
  sync); nothing else changes until Max Isk is linked and issues a courier.
