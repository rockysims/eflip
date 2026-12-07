---
kind: plan
size: md
depth: roadmap
status: proposed
repo: eflip
created: 2026-12-06
adr: none
---

# A courier with no hand-off is a batch

Size `md`: one pass in `public/results-calc.js` and its tests, a sync step that keeps packaged
volumes in the ledger, wording on the results and insights pages, and the docs. No ADR: this repo
records lasting decisions in `docs/*-plan.md` (decision 24 of docs/trade-results-plan.md).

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
- **candidates**: the issuer's own lots a courier batch may hold: not yet batched, not yet hauled,
  bought at S (or in S's solar system) in the hour before the courier was issued.
- **cluster**: the candidates bought together: from the newest back, until a gap of more than
  10 minutes between one buy and the next older one.
- **volume fit**: the subset of the cluster whose summed packaged volume matches the courier's
  `volume` (a contract's volume is exactly Σ qty × packaged m³ of its items: notes).
- **in play**: a lot that a batch took or a courier hauled; what the holdings and run views count.

Acceptance:
- A live courier (outstanding, in progress or finished; never deleted, cancelled, rejected or
  reversed) issued by a linked character from S to D that claims no hand-off batch forms a batch
  under its own contract id when it finds at least one lot. Issuer and receiver are its issuer.
- With a non-empty item list its items come from the issuer's own not-yet-batched lots bought by
  its `date_issued`, per included type, newest first, splitting a lot if needed, the rest
  `unsourced` and warned about (as rule 2b and 2c). Rocky: "yes that's good".
- With an empty item list (what ESI returns) its items are the cluster's lots, one item per type:
  - when the courier's volume and every cluster type's packaged volume are known and a subset of
    the cluster fits the volume within 1 % (`courierVolumeTolerance`, as hand-off matching), that
    subset; the rest of the cluster stays unbatched (bought and kept at S);
  - otherwise the whole cluster, flagged `est`, with a warning naming the courier's volume and the
    inferred contents' volume (or the types whose volume is unknown).
  Rocky: "within 1 hour before", "within 10 minutes of the most recent candidate", "volume fit".
- The batch joins a run like any other (latest run copied at most 7 days before the courier's
  `date_issued`); the run stops waiting. Its lots carry the run id.
- The courier's cost lands on the batch's lots by buy value as before; a courier batch has no
  hand-off cost. Arrival is the courier's completion. Custody starts with the issuer, so a later
  item exchange from the issuer to another linked character is a change of seller from this batch,
  not a new batch.
- An outstanding or in-progress courier already forms the batch; arrival waits (Rocky: yes).
- A courier that finds no lot forms no batch and stays unattributed, as today, so the Ivan → Grant
  flow is unchanged when a hand-off is not yet synced. A courier that claims a hand-off batch is
  unchanged: the issuer's own lots at S stay unbatched (Rocky: agreed).
- The collateral is shown on the batch line beside the inferred buy value, never used to filter.
- Packaged volumes reach the calc from the ledger at load (`types`), kept by the sync from the
  public `/universe/types/{id}` route for every type in the linked ledgers; no page recomputes
  when a volume arrives.
- The results page names a courier batch for what it is on its batch line, the insights empty
  states say "hand-off or courier", and `facts.batches` carries `kind: 'handoff' | 'courier'`.
- `node --test test/*.test.js` is green (680 before; the two "courier with no batch" tests become
  courier-batch tests).

## Scope

In: `public/results-calc.js` (`buildCouriers`: the no-batch branches become `courierBatch`;
`mapBatchesToRuns` moves after `buildCouriers` in `compute`; `types` input; `batchOut` gains
`kind`, `collateral`, `inferredVolume`; options `courierLotWindowMinutes: 60`,
`courierLotGapMinutes: 10`; comments on rules 2 and 6), `lib/sync.js` and `lib/ledger.js` (types
step and `types.json`), `lib/api.js` or `server.js` (`/api/ledger` returns `types`),
`public/results-shared.js` (passes `types`; names from it first), `test/results-calc.test.js`
(the two no-batch courier tests rewritten; the new cases below), `test/ledger.test.js` or
`test/sync.test.js` (the types step), `public/results.js` (batch line wording, the "unbatched
lots" help, the waiting line, the volume warning), `public/insights.js` (the two empty states),
`docs/trade-results-plan.md` (rules 2 and 6, as-built decision 2, the test list, decision 24),
`docs/ui-decisions/` (one ruling on the batch line wording), this folder.

Out: the export page (the seller input already names a solo character as seller; its own
`util.getTypeM3` stays); courier-to-hand-off matching (`pickBatchesByVolume`, reused as is); the
mixed case; asset snapshots as a second check; the orders page (it reads lots, which gain a batch
id and nothing else); backfilling on the live machine (pages recompute from the ledger on load).

## The rule (rule 6, after claiming)

```
for each live courier k on the route, in date_issued order, that claimed no batch:
  items = included items of k, if the list is non-empty
  if items:
    per type T: take the issuer's lots of T with batchId null and ms <= k.issuedMs,
      newest first, splitting the last; the rest of T is unsourced
  else:
    candidates = issuer's lots with batchId null, courierId null, nearS(locationId),
      k.issuedMs - 60 min < ms <= k.issuedMs, newest first
    cluster = candidates up to the first gap > 10 min between consecutive buys
    if k.volume known and m3 known for every cluster type:
      fit = subset of cluster lots with |Σ qty × m3 - k.volume| <= 1 % of k.volume
            (closest; ties prefer the newest; the existing pickBatchesByVolume over lots)
      taken = fit if one exists, else cluster with est + warning courierVolumeMismatch
    else: taken = cluster with est + warning courierVolumeUnknown (the types without m3)
    one item per type, qty = units taken
  if nothing taken: no batch (k stays unattributed, as today)
  else: batch {batchId: k.courierId, kind: 'courier', issuerId = receiverId = k.issuer,
      issuedMs: k.issuedMs, completedMs, locationId: k.start_location_id, volume: k.volume,
      inferredVolume, collateral: k.collateral, items, holders: issuer, handoffCost: 0,
      courierId: k.courierId}
    lots.batchId = k.courierId; then the courier's cost and arrival land as for any batch
runs: mapBatchesToRuns runs once, after buildCouriers, over hand-off and courier batches alike
```

Hand-off batches are built first (stage 5) and claimed first; a courier batch is only ever the
remainder. `attributeHandoffs` loops `ctx.handoffs` and the batches with hand-off cost, so courier
batches (cost 0) pass through it untouched.

## Volumes in the ledger (sync)

After the contracts and their items, the sync lists every `type_id` in the linked characters'
transactions and contract items that `types.json` lacks and fetches `GET /universe/types/{id}`
(public, no scope, etag-cached by `lib/esi.js`), keeping `{typeId, name, packagedVolume,
volume, groupId, fetchedAt}` raw-first in `data/ledger/types.json`. Bounded per sync like the item
calls (`MAX_ITEM_CALLS`); a missing type is `est` in the calc until the next sync. `/api/ledger`
returns `types`; `results-shared.js` passes it to `compute` and takes names from it before its
own lookup.

## Tests (test/results-calc.test.js unless said)

1. Solo trip: one character buys 10 × T1 and 5 × T2 at S within 3 minutes, issues a finished
   courier 2 minutes later with an empty item list and the matching volume, sells at D. One batch,
   `kind: 'courier'`, id = the courier's, two items, both lots batched and hauled, arrival =
   completion, haul = the courier's cost by buy value, FIFO sells `arrived`, realized profit right;
   `facts.sells[].batchId` set; no `est`, no warning.
2. Run mapping: a run copied the day before → `runId` set, `waiting: false`, run mode rows show
   actuals; a courier 8 days after the run → unplanned batch.
3. Item list present: 6 of a 10-unit lot → newest-first, lot split, 4 units stay unbatched; a listed
   type the issuer never bought → `unsourcedQty` and an `unsourced` warning.
4. Window: a lot bought 61 minutes before the courier is not a candidate; one bought 59 minutes
   before, with a 12-minute gap to the next newer buy, is outside the cluster; with a 9-minute gap
   it is inside.
5. Volume fit: cluster of three lots (volumes 10, 20, 30), courier volume 30 → the 30 lot alone,
   or 10 + 20 if closer (ties newest); the rest stay unbatched, not `est`. Courier volume 45 →
   no fit: whole cluster, `est`, `courierVolumeMismatch` warning (inferred 60 vs 45). A type with
   no `types` entry → whole cluster, `est`, `courierVolumeUnknown` naming the type.
6. A courier whose issuer has no candidate forms no batch and is `unattributed` (today's behaviour).
7. Mixed: a courier that claims an Ivan → Grant hand-off leaves Grant's own lot at S unbatched.
8. Outstanding courier: batch formed, nothing arrived (sells `unarrived`), deposit pending; the
   same courier finished later in a second compute → arrived.
9. Dead courier: no batch; its cost rolls into the next live courier as before.
10. Change of seller out of a courier batch: the solo character hands 3 units to another linked
    character → custody moves, no new batch, the fee is haul on the courier batch.
11. Two solo couriers back to back: the second takes only the lots the first left.
12. A lot the issuer bought at D, or elsewhere, is not a candidate.
13. Sync (test/sync.test.js or ledger.test.js): the types step fetches the missing ids only,
    writes `types.json`, respects the per-sync cap, and `/api/ledger` returns them.

## Validation

- Gate: `node --test test/*.test.js`.
- Real ledger on this Mac (Grant and Ivan): old and new calc side by side, read-only: every
  existing batch, run match, courier claim and lot's haul unchanged (every courier there has a
  hand-off), so the diff should be empty. After one sync, `types.json` holds every type in the
  two ledgers with a packaged volume.
- The four hand-offs in that ledger as a dry run of the inference: feed each hand-off's courier
  to the cluster + volume fit with the hand-off removed and check it picks exactly the hand-off's
  lots (the notes' table says it should: spreads under 4 minutes, volumes equal).
- On the live machine, after Max Isk is linked and the first solo courier is issued: the batches
  expandable shows "Courier contract N … Max Isk bought and sells", the run stops waiting, the
  insights sell-through page draws the batch once the courier is delivered.
