---
kind: plan
size: sm
depth: roadmap
status: proposed
repo: eflip
created: 2026-12-06
adr: none
---

# A courier with no hand-off is a batch

Size `sm`: one implementation pass in `public/results-calc.js` and its tests, wording on the
results and insights pages, and the docs. No ADR: this repo records lasting decisions in
`docs/*-plan.md` (decision 24 of docs/trade-results-plan.md).

## Goal

Rocky (2026-12-06) will buy in Jita, courier to Amarr and sell in Amarr with one character (Max
Isk), with no item exchange. Today a batch is only the hand-off contract between buyer and seller,
so that trip has no batch line, its export run shows "Waiting for the hand-off contract" forever,
and the insights pages have nothing to follow from arrival to sold out, although since mode already
prices and matches its sales through the courier. See [notes.md](notes.md).

Terms (the UI's own words where it has them):
- **hand-off**: the item exchange contract from the buying character to the selling character
  (rule 2); every batch so far came from one.
- **courier batch** (new): a batch formed by a courier contract that claims no hand-off, holding
  what its issuer bought for it.
- **in play**: a lot that a batch took or a courier hauled; what the holdings and run views count.

Acceptance:
- A live courier (outstanding, in progress or finished; never deleted, cancelled, rejected or
  reversed) issued by a linked character from S to D that claims no hand-off batch forms a batch
  under its own contract id when it finds at least one lot. Issuer and receiver are its issuer.
- Its items come from the issuer's **own** not-yet-batched lots bought by its `date_issued`:
  with an item list, per included type, newest lot first, splitting a lot if needed, the rest
  `unsourced` and warned about (as rule 2b and 2c); with an empty item list, every such lot that
  is also not yet hauled and sits at S or in S's solar system, one item per type.
- The batch joins a run like any other (latest run copied at most 7 days before the courier's
  `date_issued`); the run stops waiting. Its lots carry the run id.
- The courier's cost lands on the batch's lots by buy value as before; a courier batch has no
  hand-off cost. Arrival is the courier's completion. Custody starts with the issuer, so a later
  item exchange from the issuer to another linked character is a change of seller from this batch,
  not a new batch.
- A courier that finds no lot forms no batch and stays unattributed, as today, so the Ivan → Grant
  flow is unchanged when a hand-off is not yet synced. A courier that claims a hand-off batch is
  unchanged: the issuer's own lots at S stay unbatched (notes, question 2).
- The results page names a courier batch for what it is on its batch line, the insights empty
  states say "hand-off or courier", and `facts.batches` carries `kind: 'handoff' | 'courier'`.
- `node --test test/*.test.js` is green (680 before; the two "courier with no batch" tests become
  courier-batch tests).

## Scope

In: `public/results-calc.js` (`buildCouriers`: the no-batch branches become `courierBatch`;
`mapBatchesToRuns` moves after `buildCouriers` in `compute`; `batchOut` gains `kind`; comments on
rules 2 and 6), `test/results-calc.test.js` (the two no-batch courier tests rewritten; the new cases
below), `public/results.js` (batch line wording, the "unbatched lots" help, the waiting line),
`public/insights.js` (the two empty states), `docs/trade-results-plan.md` (rules 2 and 6, as-built
decision 2, the test list, decision 24), `docs/ui-decisions/` (one ruling on the batch line
wording), this folder.

Out: the export page (the seller input already names a solo character as seller); courier-to-
hand-off matching (`pickBatchesByVolume`); inferring contents from the courier's volume or from
asset snapshots; the mixed case (question 2); the orders page (it reads lots, which gain a batch id
and nothing else); backfilling on the live machine (pages recompute from the ledger on load).

## The rule (rule 6, after claiming)

```
for each live courier k on the route, in date_issued order, that claimed no batch:
  items = included items of k, if the list is non-empty
  if items:
    per type T: take the issuer's lots of T with batchId null and ms <= k.issuedMs,
      newest first, splitting the last; the rest of T is unsourced
  else:
    take every lot of the issuer with batchId null, courierId null, nearS(locationId)
      and ms <= k.issuedMs; one item per type, qty = units taken
  if no lot was taken: no batch (k stays unattributed, as today)
  else: batch {batchId: k.courierId, kind: 'courier', issuerId: receiverId: k.issuer,
      issuedMs: k.issuedMs, completedMs, locationId: k.start_location_id, volume: k.volume,
      items, holders: issuer, handoffCost: 0, courierId: k.courierId}
    lots.batchId = k.courierId; then the courier's cost and arrival land as for any batch
runs: mapBatchesToRuns runs once, after buildCouriers, over hand-off and courier batches alike
```

Hand-off batches are built first (stage 5) and claimed first; a courier batch is only ever the
remainder. `attributeHandoffs` loops `ctx.handoffs` and the batches with hand-off cost, so courier
batches (cost 0) pass through it untouched whether it runs before or after.

## Tests (test/results-calc.test.js)

1. Solo trip: one character buys 10 × T1 and 5 × T2 at S, issues a finished courier with an empty
   item list, sells at D. One batch, `kind: 'courier'`, id = the courier's, two items, both lots
   batched and hauled, arrival = completion, haul = the courier's cost by buy value, FIFO sells
   `arrived`, realized profit right; `facts.sells[].batchId` set.
2. Run mapping: a run copied the day before → `runId` set, `waiting: false`, run mode rows show
   actuals; a courier 8 days after the run → unplanned batch.
3. Item list present: 6 of a 10-unit lot → newest-first, lot split, 4 units stay unbatched; a listed
   type the issuer never bought → `unsourcedQty` and an `unsourced` warning.
4. A courier whose issuer has no lot forms no batch and is `unattributed` (today's behaviour).
5. Mixed: a courier that claims an Ivan → Grant hand-off leaves Grant's own lot at S unbatched.
6. Outstanding courier: batch formed, nothing arrived (sells `unarrived`), deposit pending; the
   same courier finished later in a second compute → arrived.
7. Dead courier: no batch; its cost rolls into the next live courier as before.
8. Change of seller out of a courier batch: the solo character hands 3 units to another linked
   character → custody moves, no new batch, the fee is haul on the courier batch.
9. Two solo couriers back to back: the second takes only the lots the first left.
10. A lot the issuer bought at D, or elsewhere, is not taken by an empty-list courier.

## Validation

- Gate: `node --test test/*.test.js`.
- Real ledger on this Mac (Grant and Ivan): old and new calc side by side, read-only: every
  existing batch, run match, courier claim and lot's haul unchanged (no courier there lacks a
  hand-off), so the diff should be empty.
- On the live machine, after Max Isk is linked and the first solo courier is issued: the batches
  expandable shows "Courier contract N … Max Isk bought and sells", the run stops waiting, the
  insights sell-through page draws the batch once the courier is delivered.
