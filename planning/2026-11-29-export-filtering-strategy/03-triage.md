# M3 — Triage: the station books re-test Fuzzwork's rejects; no destination sellers is not a reject

Size: sm, two phases. Dependencies: none (independent of M1 and M2). Review gate: end of P3.1
(the counts decide P3.2's gate). Agent: sonnet.

## Scope

Plan decision 5. Fuzzwork stays the first pass. Once both station books are loaded (`loadBooks`),
the types Fuzzwork rejected are re-tested with station prices, and a type with source station
sell orders and no destination station sell orders gets a report.

Out of scope: dropping Fuzzwork, structure markets, the estimate.

## P3.1 — collect, re-test, count (`public/export.js`)

- Triage today only logs its rejects. Collect them per reason: `noSrcPrice`, `noDestPrice`,
  `negativeSpread`, `slimMargin`. Types with no source price stay rejected (nothing to buy; the
  estimate returns null for them anyway).
- After `booksPromise` resolves, a second pass over `noDestPrice ∪ negativeSpread ∪ slimMargin`:
  `srcBest` = cheapest sell at the source station from `books.src`, `destBest` = cheapest sell at
  the destination station from `books.dest`. No `srcBest` → still rejected. `destBest` present and
  `destBest ≥ srcBest × minRoi` → `startReport` (reason `stationMargin`). No `destBest` → a
  candidate `noDestSellers`: in P3.1 counted only, in P3.2 reported (below). Always-show types are
  untouched (they skip triage).
- Progress line gains `station re-check: +N margin, M no destination sellers`; the run's end
  summary (console) lists the four reject counts, the re-check passes and the candidate count.
- A re-checked type that gets a report is an ordinary row; nothing marks it.

## P3.2 — report the no-destination-sellers candidates (`public/export.js`)

- Default: every candidate gets a report (the estimate falls back to the recent profitable-day
  average, else the ordinary price, for its sell price, and the walk, the filters and the floor
  apply as usual). Each costs one history request (24 h `/file` cache), a name and an m3 lookup.
- Gate, only if P3.1's count on a Jita → Amarr run exceeds about 1,500: report only candidates
  whose Fuzzwork Domain aggregate shows a buy order (`buy.orderCount > 0`), someone in the region
  bidding for the type, and count the rest as `noDestSellersSkipped`. The threshold is Rocky's to
  move; P3.1's count is written into notes.md first.
- Docs: `docs/export-improvements-plan.md` Phase 3 item 1 (triage) and the principle paragraph
  (Fuzzwork remains triage-only; the station books are ESI data); ruling
  `2026-11-29--status--no-destination-sellers-is-not-a-reject.md`; README export section.

## Validation

`node --test test/*.test.js` green (the pipeline has no unit tests; `node --check`). Browser: run
Jita → Amarr; the progress line shows the re-check figures; search for a type the console listed
under `stationMargin` and see its row; after P3.2 a `noDestSellers` type shows a row whose
revenue/item tooltip says the sell price came from history (no cheapest listing).

## Definition of done

No type with a source station sell order and a destination spread over min ROI is left out by a
regional price; the no-destination-sellers count is known and, under the gate, reported; gates
green; docs and the ruling in place.

Sub-agent reminders: do not commit; do not expand scope; do not suppress warnings or disable
tests; stop and report if blocked; report what changed, what was validated and any deviation.
