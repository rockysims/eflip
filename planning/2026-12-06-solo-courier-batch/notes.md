# A courier with no hand-off is a batch — discovery notes

Repo `eflip`, plan folder `planning/2026-12-06-solo-courier-batch/`. Branch
`claude/batch-recognition-no-exchange-1676bc`, fast-forwarded onto `origin/feature/export-rework`
(efbf210) on 2026-12-06 before any reading. No live data on this Mac; the reading is from the code
and its tests.

## Rocky's question (2026-12-06)

"If I buy items in Jita with Max Isk, send them to Amarr via courier contract, and sell the items in
Amarr, will that get recognized as a batch (see results.html's batches expandable) even though
there is no item exchange contract?"

Answer: no. Rocky: "Yes, plan it" (a rule that recognises it).

## How the calc reads that trip today

`public/results-calc.js`, in `compute` order:

- **Lots** (rule 1): every buy by a linked character is a lot. Max Isk's Jita buys become lots as
  long as Max Isk is linked (set L = the linked characters).
- **Batches** (rule 2, `isHandoff`): a batch is a finished `item_exchange` contract whose issuer is
  in L and whose assignee or acceptor is in L. A solo trip has none, so `ctx.batches` is empty
  for it: the batches expandable lists nothing, and the hand-off fee attribution has nothing to
  land on.
- **Runs** (`mapBatchesToRuns`): a batch joins the latest run copied at most 7 days before its
  `date_issued`. With no batch, the run keeps `waiting: true` and run mode shows "Waiting for the
  hand-off contract" forever: no actuals, no cross-check, no days-to-clear comparison.
- **Couriers** (rule 6, `buildCouriers`): a live courier issued by L from S to D claims the
  unclaimed batches issued before it (by item overlap, or by volume fit since ESI returns courier
  item lists empty, as-built decision 2). With no batch it falls back: with an item list, the
  **oldest** unhauled lots of each item type bought before it; with none, **all** of the issuer's
  unhauled lots at S bought before it. Those lots get `courierId`, an arrival time (when finished)
  and the courier's cost split by buy value (decision 23). They count as `inPlay` (batched or
  hauled), so in **since** mode they are in the holdings and their sales are matched, FIFO and all.
- So in since mode the solo trip's P&L is computed, but nothing names it as a unit: no batch line,
  no run match, and the insights sell-through page says "No hand-off to the seller was issued".

A later item exchange from Max Isk to another linked seller would today read as a batch of its own
(custody finds nothing to move, so it takes Max's lots: rule 2b), which is the right fallback but
the wrong label once the courier is the batch.

## What makes the solo case different from the hand-off case

A hand-off contract carries an item list (`is_included` items with quantities), so a batch knows
what it holds and what it could not source. A courier contract's item list comes back empty from
ESI (every courier in the 2026-11-19 sample; as-built decision 2), so a courier batch has to infer
its contents from the issuer's purchases. The courier does have a `volume`, but the calc dropped
packaged volumes on 2026-12-03 (decision 23) and bringing them back only to check the inference
is more plumbing than the check is worth; the plan infers from lots and notes the limit.

## Open questions for Rocky (asked 2026-12-06, one numbered list)

1. **Which lots go in a courier batch with no item list.** Proposed: all of the issuer's own
   not-yet-batched, not-yet-hauled lots bought at S (or S's system) by the courier's
   `date_issued`. This is what the cost fallback already takes. Alternative: stop at the last run's
   planned types, which would miss impulse buys. Default: all.
2. **Mixed case.** A courier that claims a hand-off batch (Ivan → Grant) while its issuer (Grant)
   also holds his own unbatched lots at S: proposed to leave as today (those lots stay unbatched
   and out of the view) because with an empty item list the calc cannot tell whether they were in
   that courier or still sit in Jita. Default: leave.
3. **Live but undelivered couriers.** Proposed: an outstanding or in-progress courier already forms
   the batch (the goods are committed), arrival waits for `date_completed`, as today for hand-off
   batches claimed by such a courier. Default: yes.
4. **Wording on the batch line.** Proposed: "Courier contract 123 (delivered, reward 21M), issued
   2026-12-06 14:02, Max Isk bought and sells, 7 types from purchases · no hand-off". Default: that.

## Rocky's answers so far (2026-12-06)

- 1: asked back whether the default really lets a lot bought and left in Jita read as shipped. Yes:
  the courier's item list is empty, so the contents are a guess. Better guesses cost more: a
  volume fit of the lots to the courier's `volume` (needs packaged volumes back in the calc), or
  checking the next asset snapshot for units still in the Jita hangar. Open: does Rocky ever buy
  in Jita and not ship it in the next courier? If never, the default stands; if so, volume fit.
- 2: the question was unclear; rephrased (a seller who also buys at the source: do his own lots
  join the courier's hand-off batch or stay unbatched?). Open.
- 3: **yes**, an outstanding or in-progress courier already forms the batch.
- 4: **yes**, that wording.
- The item-list path (per type, newest first, rest unsourced, as a hand-off): **yes**.
- Implementation not to start yet.

## Alternatives considered

- Synthesise an item-exchange-shaped contract and feed it to rule 2: fewer code paths, but it
  would need an item list the courier does not have and would mislabel the batch as a hand-off in
  the fact table and the UI. Rejected.
- Pick the lots by the courier's `volume` with packaged volumes (`m3`): the volumes were removed
  from the calc on 2026-12-03 and ESI volumes are per-type lookups the pages make lazily; the
  inference would change as volumes arrive, which decision 23 just stopped. Rejected; left as a
  known limit (a lot bought at Jita and kept there reads as shipped).
- Leave it: the solo trip stays invisible as a batch and run mode never resolves. Rejected by
  Rocky ("Yes, plan it").
