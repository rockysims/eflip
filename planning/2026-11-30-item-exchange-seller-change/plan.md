---
kind: plan
size: md
depth: roadmap
status: approved (Rocky, 2026-11-30: "Approved, start M1")
repo: eflip
created: 2026-11-30
adr: none
---

# An item exchange between two linked sellers is a change of seller, not a new batch

Size `md`: three milestones, each small enough to run as its own implementation pass and to end in
a green `node --test test/*.test.js`. No ADR: this repo records lasting decisions in
`docs/*-plan.md` and `docs/ui-decisions/`, and this plan adds to both.

## Goal

Rocky (2026-11-30): "I'd like to be able to do an Item Exchange contract from one character to
another and have it properly understood as a change of seller (not a new batch). Help me plan that."
And: "This will be the first seller to seller hand off (so I want to make sure the system can
understand it properly before I do the hand off)."

Terms used below, in the UI's own words where it has them:
- **hand-off**: an item exchange contract between two linked characters (the results page says
  "Hand-off (item exchange) contract N").
- **batch**: the first hand-off of some stock and the purchases it took (Ivan buys at Jita, hands
  the goods to Grant); its id is the contract id. The results, insights and orders pages group by it.
- **change of seller** (code: `sellerChange`): a later hand-off that passes units of a batch from
  the character holding them to another linked character. The batch, its run, courier, cost and
  dates stay; only who holds the units changes.
- **custody**: which linked character holds a batch's units of a type right now.
- **linked pool**: the characters with saved SSO tokens (set L in `results-calc.js`).
- **unsourced**: units in a hand-off with no matching purchase in the synced history.

Acceptance:
- A hand-off whose issuer holds the included types from earlier batches reads as a change of
  seller, whatever the hop count (seller to seller, back to the buyer, on to a third), and
  whatever else the issuer has bought: only the units beyond what the issuer holds make a batch,
  and units beyond those are unsourced with a warning. No purchase is counted twice.
- The new seller's sales at the destination cost the same as the old seller's (pooled FIFO), the
  batch's days on market keep running from the courier's delivery, a hauler bonus paid by either
  seller still attaches to the courier, and the run's rows include the new seller's sales.
- The results page's batch line names each change of seller with the units, the receiver and the
  date; the totals strip counts "seller changes"; an item exchange that crosses the edge of the
  linked pool, in either direction, is a warning line and nothing else.
- The export page's fee rates are keyed by character: a "seller" Run input picks whose ledger the
  tax and listing rates come from, the header names them, and the run saves the choice.
- Every figure stays traceable: `results-calc.js` stays pure and tested; terms are defined where
  first shown; colour never carries meaning alone.

## Scope

In: `public/results-calc.js` (rule 2 rewrite: custody, classification, fees, warnings, outputs),
`public/results.js` (batch line, warnings, totals label), `lib/fee-rates.js`, `lib/api.js`
(`GET /api/fee-rates` answer shape), `public/export.js`, `public/export.html`,
`public/export-persist.js` (one tolerant run field); tests beside each;
`docs/trade-results-plan.md`, `docs/ui-decisions/`, `README.md`.

Out: FIFO by custody (decision 4 keeps it pooled), any change to the orders page (its "character"
column already names the seller of each order and sale), the insights page (its sell-through and
hand-off counts read batches, which do not change), the sync (a change of seller needs nothing new
from ESI once the receiver is linked), couriers (a haul, never a change of seller; a courier issued
by the new seller claims the batch as Grant's does today), accounting for item exchanges that cross
the edge of the pool (warned, not counted), fee rates derived from skills and standings
(`profile.json` has them; a later plan), the unlinked-character item exchange of 2026-11-26 in
Grant's ledger (Rocky: "that's not what I'm referring to").

## Discovery

See [notes.md](notes.md): what exists today (the hand-off is the batch; decision 21 of 2026-11-26
already reads a seller-to-seller hand-off as a "transfer"), its six limits, the live ledger facts,
the pool-wide consumers checked, Rocky's eleven answers and the rough edges.

## Decisions (Rocky, 2026-11-30)

1. **First time.** No real case has gone wrong; the plan exists so the first seller-to-seller
   hand-off reads right when it happens. The new seller is linked before the hand-off.
2. **Custody replaces the transfer heuristic.** Per included type, a hand-off first moves the
   units the issuer holds from existing batches (a change of seller: the batch keeps its id, run,
   courier, cost and dates), then takes the issuer's own not-yet-batched purchases bought before
   `date_issued`, newest first (a batch under the same contract id, as today), and anything still
   uncovered is unsourced on that batch, with the existing warning. One contract can be both a
   change of seller and a batch. A tightening comes with it: the batch part takes the issuer's own
   purchases only, never another linked character's, because the issuer is the one physically
   holding what he contracts.
3. **Newest batch first.** When the issuer holds the type from several batches and hands over
   part, the units come from the newest batch first: FIFO sells the oldest units first, so the
   units still in hand are the newest.
4. **Cost stays pooled FIFO.** A sale at the destination takes the oldest arrived units of the
   type whoever holds them (rule 3, unchanged). Totals are identical either way; only the split
   between two runs of the same type can shift, which decision 10 already accepts. Custody is
   therefore a record for display and flags, never a cost input.
5. **Crossing the edge of the pool is a warning.** A finished item exchange from a linked
   character to one that is not linked ("left the pool") or the reverse ("entered the pool") gets
   a warning line on the results page with the units, the character id and the date, and "link
   that character to keep counting". The accounting does not change until the character is
   linked.
6. **Naming on the results page.** The batch line gains one clause per change of seller: "seller
   changed: 3 × Item to Max on 26 Nov (contract 238…)"; the totals strip entry "transfers between
   characters" becomes "seller changes" with the units moved; the per-type table is unchanged.
7. **Orders page unchanged.** Its "character" column names the seller of each open order and sale.
8. **Fee rates keyed by character.** Rocky: "fee rates should be keyed by character (since
   different characters can have different skills which can lead to different fee rates I think)".
   `GET /api/fee-rates` answers every linked character's rates from that character's ledger alone
   (never one character's tax with another's listing fee), plus the suggested one (the last to sell
   at the destination, today's rule). The export page gets a "seller" Run input, default the
   suggested character, remembered per destination station, hidden while fewer than two characters
   are linked (the pattern of the 2026-11-26 character-column ruling); the header names the seller
   and the rates, or says the defaults stand and why; the saved run carries `sellerId`. The orders
   page already keys its relist-fee rate by character and station (order-monitor decision 15).
9. **Couriers unchanged.** A courier contract is a haul, never a change of seller.
10. **The contract's own fee is haul, split by units.** Rocky: "the exchange contract's fee will be
    trivial so no need to spend much effort assigning them properly though I do think hauling is a
    reasonable place for them". The issuer's `contract_brokers_fee` (10,000 ISK in every sample)
    plus anything rolled in from a deleted hand-off of the same issuer is added to the hand-off
    cost of the batches the moved units came from, in proportion to the units from each, and to
    the contract's own batch part the same way; from there it reaches the lots per m³ as any
    hand-off fee does. This is the simplest rule once decision 2 knows the units per batch (one
    multiplication); putting the whole fee on one batch, today's rule, is no simpler and less
    even. The contract price stays internal on both sides (rule 7).
11. **Process.** This folder; three milestones, the accounting first; each ends in a green gate and
    is fast-forwarded into `feature/export-rework` (the cadence approved on 2026-11-29); every UI
    change is a ruling in `docs/ui-decisions/` when it lands.

## Files and docs expected to change

Code: `public/results-calc.js`, `public/results.js`, `lib/fee-rates.js`, `lib/api.js`,
`public/export.js`, `public/export.html`, `public/export-persist.js`. Tests:
`test/results-calc.test.js`, `test/fee-rates.test.js`, `test/sync-api.test.js` (the route's
shape), `test/runs.test.js` (the run field). Docs:
`docs/trade-results-plan.md` (rule 2 rewritten, rule 7 and rule 12 touched, decision 22),
`docs/export-improvements-plan.md` (the seller input), `docs/ui-decisions/` (three rulings: seller
changes named on the batch line; pool-edge hand-offs warn; the seller is a Run input), `README.md`
(results page and export page sections).

## Conventions

Vanilla HTML/JS, no framework or build step; page styles in the page's `<style>`; tabs; pure
modules are UMD and tested with `node --test test/*.test.js` (not `node --test test/`); worktrees
need a `node_modules` symlink to the main checkout; every ESI answer is stored raw first; no
generic ESI proxy; dense 13 px tables; terms defined where first shown; colour never alone;
sub-agents never commit; `feature/export-rework` is fast-forwarded after each green gate; the
day-to-day server is another computer on that branch.

## Validation

`node --test test/*.test.js` green and `node --check` on each changed file after every milestone.
Browser, from this worktree with `EFLIP_DATA_DIR` at the inventory-ui-updates data and a free port:
- after M2, `results.html` on a **staged copy** of the dev ledger in the scratchpad (never in the
  repo or the live data): the copy gains one finished item exchange from Grant to Ivan at Amarr,
  in both characters' `contracts.json` with its items and the two journal rows, moving three
  units of a type Grant holds from the 2026-11-11 batch. The batch line must read "seller changed:
  3 × … to Ivan …", the totals strip must count one seller change, nothing must be unsourced, and
  the unlinked-character item exchange of 2026-11-26 must show as an "entered the pool" warning.
  The same page on the untouched dev ledger shows no seller change.
- after M3, `export.html` (Jita → Amarr): the "seller" input lists Ivan and Grant with Grant
  suggested; picking Ivan makes the header say the defaults stand because Ivan has no paired sale
  or listing at Amarr; a saved run carries the choice.

The first real hand-off (Rocky, after M2 is on the live machine):
1. Link the new seller on `results.html` ("+ Add character") and let its first sync finish.
2. Issue the item exchange from Grant to the new seller; the price does not matter (internal).
3. After the next sync, the run's batch line reads "seller changed: … to <name> …", the totals
   strip shows one seller change, no new batch appears and nothing is unsourced.
4. The new seller's sales appear in the run's rows and on the orders page under their name.
5. On `export.html`, pick the seller in the Run input; until that character has a paired sale
   and a listing at Amarr the header says the defaults stand.

## Milestones

| Milestone | Size | Summary | Why this size | Needs own planning? | Notes |
|---|---|---|---|---|---|
| M1 | md | Custody in `results-calc.js`: classification, fee split, pool-edge warnings, outputs; rule 2 rewritten | The one semantic change; a dozen tests | No | opus; first: everything else reads its output |
| M2 | sm | Results page: the batch line's seller changes, the warnings, "seller changes" in the totals; two rulings | Page words and one list | No | sonnet; browser check on the staged ledger |
| M3 | sm | Fee rates per character: the route's answer, the "seller" Run input, the header, the saved run; one ruling | A route shape, a select, config plumbing | No | sonnet; independent of M1 and M2 |

Files: [01-custody.md](01-custody.md), [02-results-page.md](02-results-page.md),
[03-fee-rates-by-seller.md](03-fee-rates-by-seller.md).

## Agent roster

- M1: opus for P1.1 (the classification and its tests are the crux and must not regress the
  twelve batch, transfer and courier tests); sonnet for P1.2 (docs).
- M2: sonnet (bounded: one render function, one label, two rulings).
- M3: sonnet (a route like fee-rates today, a select, config plumbing); the exact lines are named.
- Fable: design review, the crux diffs, gates re-run independently, the staged-ledger and export
  browser checks, commits and fast-forwards.
