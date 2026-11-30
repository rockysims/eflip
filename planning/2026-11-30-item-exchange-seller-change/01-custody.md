# M1 — Custody in `results-calc.js`: a hand-off is a change of seller first, a batch second

Size: md, two phases (P1.1 code and tests, P1.2 docs). Dependencies: none. Review gate: end of
P1.1 (Fable reads the classification diff and re-runs the gate). Agent: opus for P1.1, sonnet for
P1.2.

## Scope

Rule 2 of `docs/trade-results-plan.md` is rewritten: every finished hand-off (item exchange between
two linked characters) first moves the units its issuer holds from existing batches (a change of
seller), then takes the issuer's own not-yet-batched purchases (a batch), and warns about the rest.
`transferOf` and the "transfer" vocabulary go. Item exchanges that cross the edge of the linked
pool become warnings. Nothing about FIFO, couriers, runs, tax or broker fees changes.

Out of scope: the pages (M2), fee rates (M3), FIFO by custody (plan decision 4), lots carrying a
holder, the sync.

## P1.1 — the accounting (`public/results-calc.js`, `test/results-calc.test.js`)

### Data

- `batch.items[i]` gains `holders: Map<characterId, qty>`, created as `{receiverId → qty}`
  (unsourced units included: the receiver holds them, they are just untraced).
- `batch.sellerChanges: [{contractId, toId, atMs, items: [{typeId, qty}]}]`, `atMs` = the
  contract's `date_completed`, else `date_issued`.
- `ctx.sellerChanges: [{contractId, contract, issuerId, receiverId, issuedMs, completedMs,
  items: [{typeId, qty, from: [{batchId, qty}]}], cost, rolledIn, batchId}]` and
  `ctx.sellerChangeById`. `batchId` is the same contract's batch part when it has one, else null.
  These replace `ctx.transfers` / `ctx.transferById`.

### Classification (`buildBatches`, replacing `transferOf`)

For each finished hand-off `c` in `cmpIssued` order, with `issuer = c.issuer_id`, `receiver` as
today (`assignee_id` if linked, else `acceptor_id`), and `qtyByType` from its included items:

1. Item list not fetched (`ctx.items` has no entry): a batch with `noItems: true` and no items, as
   today. An empty list: a batch with no items, as today.
2. Per type `T` with `Q` units:
   a. **Held units first.** Over the batches built so far whose item for `T` has
      `holders.get(issuer) > 0`, newest first (`issuedMs` desc, then `batchId` desc): take
      `min(held, need)`, move it from `issuer` to `receiver` in that item's `holders` (delete a
      holder at 0), push `{batchId, qty}` to `from`, reduce `need`.
   b. **The issuer's own purchases next.** While `need > 0`: the lots with `typeId === T`,
      `batchId === null`, `characterId === issuer` and `ms <= issuedMs`, newest first (`cmpLot`
      reversed), split as today, `lot.batchId = c.contract_id`. (Tightening: today any linked
      character's lot qualifies.)
   c. **The rest is unsourced** on the batch part.
3. If any type moved units (2a), push a seller change with `items` = the moved parts. If any type
   has units left after 2a (sourced or unsourced), build a batch under `c.contract_id` whose items
   carry only those units (`qty` = units not moved, `sourcedQty`, `unsourcedQty`, `holders =
   {receiver → qty}`), with `unsourcedQty` summed as today; `sellerChange.batchId` points at it.
   A contract that moved everything makes no batch; one that moved nothing makes only a batch, so
   every current fixture (Ivan hands over what he bought) is unchanged.
4. Deleted, cancelled, rejected, reversed, outstanding, in progress: skipped here as today.

`mapBatchesToRuns`, `buildCouriers`, `runFifo`, `setFirstListed`: unchanged (they read
`ctx.batches` and lots). A seller change is never mapped to a run or claimed by a courier.

### Fees (`attributeHandoffs`)

For each hand-off `c` (any status):
- `contract_price` rows: `internal`, as today.
- Finished: `total = contractCost(c) + rolledIn`. Destinations: every `{batchId, qty}` in the seller
  change's `from` lists, plus `{batchId: own batch part, qty: its units}` when there is one. Each
  destination batch's `handoffCost += total × qty / Σqty`; with `Σqty === 0` (a batch with no items)
  the whole amount goes to the batch part. `feeInfo` for its rows: `{kind: 'sellerChange' | 'handoff',
  contractId, batchId, batchIds}` where `kind` is `'sellerChange'` when units moved and there is no
  batch part, else `'handoff'`; `batchId` is the destination with the most units (tie: newest),
  `batchIds` all of them. Run mode includes the row when any of `batchIds` is the run's (today:
  `runBatchIds.has(info.batchId)`).
- Dead (`isDead`): `rolledIn` of the next finished hand-off of the same issuer by `issuedMs`
  (batch or seller change, whichever it is), `feeInfo` kind `deletedHandoff` with that contract's
  `batchIds`; none → unattributed, as today.
- Otherwise pending, as today.
The per-batch spread to lots per m³ (`perUnitByM3`) is unchanged.

### Pool-edge warnings (new step after `buildBatches`)

For every finished `item_exchange` in `ctx.contracts` that `isHandoff` rejects:
- issuer linked, acceptor not linked and `> 0`: `{kind: 'leftPool', contractId, counterpartyId:
  acceptor_id, date (iso of completed else issued), price: c.price, items: [{typeId, qty}] from the
  included items (empty when the list is unknown, with `noItems: true`)}`.
- issuer not linked, acceptor or assignee linked: `{kind: 'enteredPool', …, counterpartyId:
  issuer_id}`.
Pushed to `ctx.warnings`, so `summarize` emits them with the others. No accounting change.

### Outputs (`summarize` and the `*Out` helpers)

- `totals.sellerChanges`, `totals.sellerChangedUnits` replace `transfers`, `transferredUnits`;
  `totals.haulPaid` counts kind `sellerChange` where it counted `transfer`; `isAttributed` and
  `crossCheckOf` likewise.
- `facts.sellerChanges` replaces `facts.transfers`: `{contractId, issuerId, receiverId, issuedAt,
  completedAt, items: [{typeId, qty, from: [{batchId, qty}]}], cost, batchId}`. The window
  selection keeps today's logic (since mode: dated by completion, else issue; run mode: those that
  moved units of the run's batches).
- `batchOut` adds `sellerChanges: [{contractId, toId, at, items}]` and `items[i].holders:
  [{characterId, qty}]` sorted by character id.
- Fees fact rows gain `batchIds` (array) beside `batchId`; `kind` `'sellerChange'` where
  `'transfer'` was.

### Tests (`test/results-calc.test.js`; the `transferFixture` becomes `sellerChangeFixture`)

Keep the twelve existing batch, transfer and courier tests passing with their meaning (rename
`transfers` → `sellerChanges` in assertions; the "seller who bought units himself" test changes
meaning per decision 2 and is rewritten as case 3 below). Add:

1. Grant hands 3 of 10 to Max after selling 7: one seller change, no batch, `holders` Grant 7 /
   Max 3, `batch.sellerChanges` one entry dated by completion, Max's sale costs from the lot,
   the run's rows include it (today's first transfer test, re-asserted on the new fields).
2. Chain: Max hands 1 of those 3 to Ivan a day later: a second seller change from the same batch;
   `holders` Grant 7 / Max 2 / Ivan 1; no batch, nothing unsourced.
3. Grant bought 2 of the type at the destination himself and hands 5 while holding 10: 5 move
   from custody, his own lot stays unbatched, no batch (today: a batch sourced from his purchase).
4. Grant holds 3 and hands 5, having bought 2 himself: 3 move, 2 come from his lot as a batch part
   under the same contract id; `facts.sellerChanges[0].batchId` is that batch; the courier logic
   leaves it alone when no courier follows.
5. Grant holds 3 and hands 5 with no own lot: 3 move, a batch part with 2 unsourced, the
   `unsourced` warning names the contract.
6. Two batches of the type held by Grant (older 10, newer 4), he hands 6: 4 from the newer, 2
   from the older; `from` lists both; the fee splits 4:2 over the two batches' `handoffCost`.
7. A deleted seller-to-seller hand-off moves nothing; its fee rolls into Grant's next finished
   hand-off, whether that one is a seller change or a batch.
8. Pool edge: an item exchange from Grant to an unlinked character and one from an unlinked
   character to Grant each produce their warning with items; with no item list the warning has
   `items: []` and `noItems: true`; totals and FIFO are unchanged.
9. First hand-off takes the issuer's own lots only: a lot Grant bought at Jita is not taken by
   Ivan's hand-off and stays unbatched.
10. A hauler bonus paid by Max (the new seller) within 48 h of the courier's delivery attaches to
    that courier; days on market of the type are unchanged by the seller change.
11. Since-mode window: a seller change completed inside the window is counted, one completed
    before it is not; run mode counts the one that moved the run's batch and includes its fee.
12. `facts.fees`: the seller change's broker rows carry `kind: 'sellerChange'`, `batchIds` with
    every destination, `counted` and `attributed` true; `crossCheck.unattributed` is 0.

## P1.2 — docs

- `docs/trade-results-plan.md`: rule 2 rewritten (the transfer paragraph replaced by custody, the
  three steps, newest batch first, the tightening to the issuer's own lots, the mixed contract);
  rule 7's sentence on a transfer's fees replaced by the split by units; rule 12's output list
  (`facts.sellerChanges`, `batches[].sellerChanges`, `holders`, the two warnings); decision 22
  (2026-11-30) with Rocky's words from the plan's Goal and decisions 2, 3, 4, 5, 10, naming the
  known limit (custody ignores sales: an over-hand-off shows later as uncovered units) and that
  decision 21's six limits are closed. Decision 21 stays as history with a pointer.
- `README.md`: the results page section's sentence on transfers becomes seller changes and the
  pool-edge warnings.

## Validation

`node --test test/*.test.js` green (today 659); `node --check public/results-calc.js`. Fable runs
the gate independently and reads the `buildBatches` and `attributeHandoffs` diff before the
fast-forward. No browser check in M1 (the page still reads `transfers` until M2; M1 and M2 land
together on `feature/export-rework` so the live page never sees a half state).

## Definition of done

`transferOf`, `facts.transfers`, `totals.transfers` and the word "transfer" are gone from
`results-calc.js` and its tests; the twelve new tests pass; the docs say the new rule; gate green.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
