# Done (2026-11-30)

Implemented on `claude/item-exchange-seller-change-b0cd4d` and fast-forwarded into
`feature/export-rework`: a105385 (the plan), 542dea3 (M1), 9d09940 (M3), 0187f59 (M2), then this
closure. Gate: `node --test test/*.test.js` 679 passing (659 before; 15 seller-change tests
replaced 5 transfer tests, M3 added its own).

## What landed

- **M1, custody in `public/results-calc.js`** (rule 2, decision 22): a finished hand-off first
  moves the units its issuer holds from existing batches, newest batch first (a change of seller;
  custody is `holders` per batch item), then takes the issuer's own not-yet-batched lots as a
  batch part under the same contract id, and the rest is unsourced. FIFO stays pooled. The
  hand-off's fee is haul, split by units over the batches it moved units from; a deleted hand-off
  rolls into the issuer's next finished hand-off of either kind. `transfers` became
  `sellerChanges` (fact table, totals, fee kind). Item exchanges across the edge of the linked
  pool are warnings (`leftPool`, `enteredPool`). Docs: rule 2 rewritten, rule 7 and rule 12,
  decision 22; README.
- **M2, `public/results.js`**: the batch line's "seller changed: …" clause, the summary count, the
  "seller changes" totals entry with units, the two warning lines. Rulings:
  `2026-11-30--copy--seller-changes-are-named-on-the-batch-line`,
  `2026-11-30--status--item-exchanges-across-the-linked-pool-warn`.
- **M3, fee rates keyed by character**: `GET /api/fee-rates` answers every linked character's
  rates from that character's ledger alone plus the suggested one; the export page's "seller" Run
  input (hidden with one linked character, remembered per destination); the header names the
  seller or says the defaults stand and why; the saved run carries `sellerId`. Ruling
  `2026-11-30--layout--seller-is-a-run-input`; a dated note on the 2026-11-29 fee-rates ruling.

## Validation

Gate green after each milestone and re-run by the orchestrator. Browser: `export.html` on the dev
ledger (the seller input lists Ivan Isk and Grant Isk with Grant selected; Grant's run header
reads the ledger rates with dates; Ivan's reads "defaults, no paired sale or listing at Amarr in
90 days"; the pick survives a reload). `results.html` on a staged copy of the dev ledger with one
synthetic Grant → Ivan item exchange (3 × Low-grade Talon Omega from the 2026-11-11 batch): the
batch line names the change, the summary reads "4 batches in this window, 1 seller change", the
totals strip reads "seller changes 1 (3 units)", nothing is unsourced, and the 2026-11-26 item
exchange from an unlinked character shows as "500 × PLEX came from character 2119659763 (not
linked) …". The untouched dev ledger shows no seller change and the same warning. The staged copy
was deleted afterwards.

## For Rocky: the first real hand-off

1. Link the new seller on `results.html` ("+ Add character") and let its first sync finish.
2. Issue the item exchange from Grant to the new seller; the price does not matter (internal).
3. After the next sync, the run's batch line reads "seller changed: … to <name> …", the totals
   strip shows one seller change, no new batch appears and nothing is unsourced.
4. The new seller's sales appear in the run's rows and on the orders page under their name.
5. On `export.html`, pick the seller in the "seller" input; until that character has a paired
   sale and a listing at Amarr the header says the defaults stand.

## Known limits and leftovers

- Custody ignores sales (decision 22): a hand-off of more units than the issuer still has is
  allocated without a flag and shows later as uncovered units on the receiver's sales.
- The "Unplanned batches" view builds its own totals and has no "seller changes" entry; the batch
  lines and warnings still show there.
- In a "since" window, a seller change dated inside the window on a batch issued before it counts
  in the totals but has no batch line on screen (the batch list is by issue date).
- The orders page is unchanged by design (its "character" column names the seller).
- Fee rates from skills and standings (`profile.json` has them) are a possible later plan.
