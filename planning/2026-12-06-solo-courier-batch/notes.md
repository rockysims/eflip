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

## Rocky's answers, round two (2026-12-06)

- Contents of a courier batch with no item list: "everything Max Isk bought in Jita **within 1 hour
  before** the courier contract and has not shipped yet", and "maybe also limit it to items bought
  within 10 minutes of the most recent candidate item (since I always buy all the items in the
  batch at once or at least very close together in time)". Also: "check if there is some other way
  to guess what was in the courier contract... for example maybe we can get the total km3 and use
  that as a cross check / filter".
- 1: "Volume fit seems like the right fix. It's possible I might buy something in Jita and resell
  it there later (so never ship it) though I haven't yet (not within the last year at least)."
- 2: leaving a seller's own source lots unbatched when his courier claims a hand-off: **agreed**.

## Measurements on this Mac's ledger (Ivan buys, Grant ships; 4 hand-offs, 4 couriers)

Script: lots of Ivan in the 24 h before each finished hand-off he issued, after the previous one.

| hand-off issued | buys | last buy → issue | first → last buy | largest gap between buys | hand-off m³ | courier m³ | buy value | collateral |
|---|---|---|---|---|---|---|---|---|
| 11-06 21:07 | 7 | 1.4 min | 0.0 min | 0.0 min | 13.07 | 13.07 | 208.1M | 210M |
| 11-07 01:38 | 8 | 1.1 min | 0.0 min | 0.0 min | 108.12 | 108.12 | 253.2M | 260M |
| 11-11 06:16 | 4 | 1.5 min | 1.6 min | 1.6 min | 159.51 | (deleted) | 35.2M | 35M |
| 11-11 06:52 | 5 | 1.1 min | 3.9 min | 3.9 min | 47 | 206.51 (both) | 116.9M | 140M (both: 152.1M) |

- No buy older than an hour sat unbatched before any hand-off. Rocky's 1 h window and 10 min gap
  hold with room to spare: the widest spread is 3.9 min, the longest wait 1.5 min.
- **A contract's `volume` is exactly Σ qty × packaged m³ of its items**: the hand-off volumes
  equal the courier volumes (13.07, 108.12; 159.51 + 47 = 206.51). So a courier's volume is a
  precise check of inferred contents, not an estimate.
- **Collateral** is the buy value rounded by hand: 1.01, 1.03, 0.99 and 0.92 of it. A loose
  check only, within about 10 %. Not used as a filter; recorded on the batch for the eye.
- The courier followed the hand-off by about 3 min each time.

## Where packaged volumes can come from

The calc dropped its `m3` input on 2026-12-03 (decision 23) so that pages stop recomputing when
volumes arrive. For the volume fit the volumes must be there at load, deterministically:

- `lib/esi.js` already serves unauthenticated requests (`owner: 'public'`, cached with etags in
  `data/esi-cache/public/`). The sync can fetch `GET /universe/types/{type_id}` once per type
  that appears in the linked characters' transactions or contract items (public route, no scope,
  the response hardly ever changes) and keep `packaged_volume` and `name` in the ledger
  (`data/ledger/types.json`, raw-first). `/api/ledger` returns it; `compute` takes `types`.
  Chosen: the pages then also stop looking names up one by one.
- The browser's `util.getTypeM3` (7-day cache via `/file/`) is what the export page uses; the
  export run rows carry `m3` per planned type. Not enough alone: an impulse buy is not in any
  run, and a lazy lookup recomputes on arrival.

## Rocky, round three (2026-12-06)

"Let's make the rule stricter so the items remain unbatched unless we have a clear match. If the
cluster matches the courier's km3 exactly (or almost exactly due to floating point encoding), else
don't try to batch it because it's not a clear and exact fit." Adopted: whole cluster or nothing;
subsets and near fits are gone; a courier that batches nothing also hauls nothing (the old
no-batch cost fallbacks go with it). Tolerance 0.01 m³, since ESI gives volumes to two decimals.

Asked to be reminded of decision 23 ("I may need to soften it"). Decision 23 (2026-12-03) has two
parts: (a) couriers and hand-off fees split their cost by **buy value**, not packaged volume (the
Siren II case); (b) the `m3` input to `results-calc.js` was removed and the pages stopped
recomputing when volumes arrived from the browser's lazy type lookups. This plan keeps (a) whole.
It reverses the letter of (b), volumes come back into the calc, but not its purpose: they arrive
from the ledger at load (the sync keeps them), so nothing recomputes when a lookup lands. Decision
24 should say so explicitly rather than soften 23.

## Rocky, round four (2026-12-06): the plumbing is mutable

The value split of decision 23 "is as it should be", but the plumbing part (no `m3` input, no
recompute when volumes arrive) "was only to serve the split" and is not set in stone: bringing
volumes back into the browser's lazy load is allowed, "but it's your call".

Choice: volumes come from the ledger at load (the sync keeps `types.json`), not from the lazy
browser lookups, because:
- a courier batch appearing or vanishing while the page fills in volumes would make the batch
  list, run match and insights jump on every first load of a new type, and the exact fit would
  read "unknown" until the lookup landed; the ledger makes one load give one answer;
- the names the pages look up one by one today come with the same route, so the lazy lookups can
  shrink rather than grow;
- it fits the raw-first rule (keep what might be useful; derive later), and the server already
  has an etag-cached public ESI client.
Cost: one bounded sync step and a small file. If that proves heavier than expected during
implementation, the fallback is the lazy path with the recompute restored; the rule itself is the
same either way.
