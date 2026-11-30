# Item exchange as a change of seller — discovery notes

Repo `eflip`, plan folder `planning/2026-11-30-item-exchange-seller-change/`. Branch
`claude/item-exchange-seller-change-b0cd4d`, fast-forwarded onto `origin/feature/export-rework`
(c14c4c1) on 2026-11-29 before any reading. Planning 2026-11-29/30; this session was started by
the export-filtering session, which relayed Rocky's ask.

## Rocky's ask (2026-11-30)

"I'd like to be able to do an Item Exchange contract from one character to another and have it
properly understood as a change of seller (not a new batch). Help me plan that."

## What exists today (`public/results-calc.js` at c14c4c1)

- **The hand-off is the batch.** `buildBatches` makes a batch from every finished `item_exchange`
  whose issuer and assignee or acceptor are linked (`isHandoff`); `batchId = contract_id`; per
  included type it takes the newest not-yet-batched lots bought by any linked character before
  `date_issued`, splitting a lot if needed (rule 2, decisions 7 and 10). Units it cannot cover are
  `unsourced` and warned about.
- **A change of seller already exists**, as a "transfer" (decision 21, 2026-11-26, `transferOf`):
  a finished hand-off whose issuer got every included type through an earlier hand-off and bought
  no not-yet-batched lot of any of them. It consumes no lot, is listed in `facts.transfers`,
  counted as "transfers between characters" on the results totals strip, and its broker fee is haul
  on the newest source batch. Tests: `test/results-calc.test.js` lines 706–820 (five cases).
- **Cost basis is pooled FIFO** across linked characters (rule 3): a sale at the destination takes
  the oldest arrived units of the type, whoever sells. So the new seller's sale already draws the
  same lot cost; nothing is "carried across".
- **The clock and the bonus do not depend on the seller.** Days on market run from the courier's
  delivery (`arrivedMs`); a hauler bonus is a `player_donation` from any linked character to the
  courier's acceptor within 48 h of delivery (rule 7, `matchDonations`); `setFirstListed` reads
  every linked character's sell orders at the destination.
- **Runs**: a batch belongs to the latest run on the route copied at most 7 days before it; a
  transfer is never mapped to a run, never claimed by a courier, never counted as a hand-off by the
  insights page. Run-mode rows include the new seller's sales because the selection is by
  `lot.runId`.

## The six limits of decision 21 (what this plan closes)

1. A second hop (the new seller handing on, or back) reads as a new batch with every unit
   unsourced: the receiver of a transfer has no batch of his own.
2. If the issuer ever bought any of the handed-over type himself, the whole contract becomes a
   batch and consumes his purchase (the discriminator is all-or-nothing).
3. A contract moving more units than the issuer received is not flagged.
4. The contract's broker fee lands on the newest source batch only.
5. A hand-off to a character that is not linked is invisible (`isHandoff` needs both ends in L);
   the units stay "remaining" for ever and the physical-versus-accounting mismatch flag trips.
6. The pages never name the new seller: the batch line reads "Ivan → Grant"; the totals strip has
   a count; the orders page's "character" column already names the owner of each order and sale.

## Live ledger facts (this Mac, worktree inventory-ui-updates-0ad212, read 2026-11-29)

- Four finished Ivan → Grant item exchanges at Jita (2026-11-06, 11-07, 11-11 twice; prices 35 M to
  256 M ISK, which appear as `contract_price` on both sides and are internal; the issuer pays a
  10,000 ISK `contract_brokers_fee`), one deleted (238064260). Four Grant couriers Jita → Amarr
  (reward 10 % of collateral), one deleted (its 5 M reward refunded). Two hauler bonuses (4 M, 5 M)
  within the hour of delivery. One 1 B donation Grant → Ivan (internal).
- One finished item exchange from an unlinked character (2119659763) to Grant at Amarr on
  2026-11-26, price 0, 500 units of one type: ignored by the accounting today; Rocky says it is
  unrelated to this plan. It will show as an "entered the pool" warning after M2.
- Contract items come back empty for couriers and full for item exchanges (`is_included`,
  `quantity`, `type_id`, `record_id`, `is_singleton`).

## Pool-wide consumers checked (none keys on who holds a unit)

`lib/sold-before.js` (sells by any linked character at the station), `lib/fee-rates.js` (the
character who last sold at the destination; one character's rows only), `public/orders-calc.js`
(rows per open order with the owner's character; lots pooled; relist-fee rate per character and
station, decision 15), `public/insights-calc.js` (sell-through per batch, pooled sells).

## Rocky's answers (2026-11-30)

1. "This will be the first seller to seller hand off (so I want to make sure the system can
   understand it properly before I do the hand off). I'm not sure what the 'one item exchange
   from an unlinked character' is about but that's not what I'm referring to."
2. Custody rule: default. 3. Newest batch first: default. 4. Pooled FIFO kept: default.
5. Pool-edge warning: default. 6. Naming on the results page: default. 7. Orders page: default.
8. "fee rates should be keyed by character (since different characters can have different skills
   which can lead to different fee rates I think)".
9. Couriers: default.
10. "default unless you can think of an easier/simpler way (the exchange contract's fee will be
    trivial so no need to spend much effort assigning them properly though I do think hauling is a
    reasonable place for them)... thoughts?" → resolved as plan decision 10: haul, split by units,
    because the split is one multiplication once the units per batch are known.
11. Process: default.

## Design notes (agent, 2026-11-30)

- **Custody lives on the batch item, not the lot.** `batch.items[i].holders` (character → units)
  starts as the receiver holding everything, unsourced units included (they exist, they are just
  untraced). A change of seller moves units between holders. Lots are untouched because decision 4
  keeps FIFO pooled, so a per-lot `holderId` would be a record nothing reads; and splitting lots
  again would interleave with the FIFO ordering for no gain.
- **Custody ignores sales.** FIFO runs after classification and is pooled, so "units held" means
  "received and not yet passed on", not "unsold". A hand-off of more units than the issuer still
  physically has (he sold some) is allocated from custody without a flag and shows later as
  `uncovered` units on the receiver's sales. Recorded as decision 22's known limit; a post-FIFO
  reconciliation is possible if a case appears.
- **Pipeline order is unchanged**: classification needs only batches built so far and the issuer's
  unbatched lots; couriers, FIFO and the window run after it as today.
- **Why the fee split is free**: decision 2 produces `from: [{batchId, qty}]` per type; the fee
  is `cost × qty / Σqty` per destination. Today's "newest source batch only" needs a sort; this
  needs a sum.
- **Tightening**: the batch part takes the issuer's own lots. Every fixture and the live ledger
  already satisfy it (Ivan issues, Ivan's lots), so no test changes meaning; one new test asserts
  it.
- **Why rename `transfers` to `sellerChanges`**: Rocky's word is "change of seller"; "transfer"
  reads as a wallet transfer in EVE. Fact table key, totals keys, fee kind and page labels move
  together; the insights page reads none of them.

## Rough edges

1. `feeInfo.batchId` is one id and run mode includes a fee row when that batch is the run's;
   a fee split over two batches needs `batchIds` and an any-match. The fees fact row keeps a
   single `batchId` (the destination with the most units) and gains `batchIds`.
2. A deleted hand-off's fee today rolls into the next finished *batch* of the same issuer; with
   changes of seller the next finished hand-off may make no batch. Rule: roll into the next
   finished hand-off of the same issuer whatever it is, then distribute with that contract's own
   fee.
3. The export page learns the linked characters only through the fee-rates answer today; the
   "seller" select is filled from that answer (names included) rather than a second request.
4. `CONFIG_FIELDS` in `export-persist.js` are numbers; the seller goes in as a top-level tolerant
   run field `sellerId` (number or null, absence allowed), like the tolerant extra fields.
5. No real seller change exists in any ledger on this Mac; the browser check uses a staged copy of
   the dev ledger in the scratchpad (one hand-crafted contract in both characters' files). The
   copy never goes near the repo or the live data.
