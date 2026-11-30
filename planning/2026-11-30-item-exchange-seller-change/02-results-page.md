# M2 — Results page: name the seller changes, warn at the edge of the pool

Size: sm, one phase. Dependencies: M1 (reads `batches[].sellerChanges`, `totals.sellerChanges`,
the two warnings). Review gate: Fable's browser check on the staged ledger. Agent: sonnet.

## Scope

`public/results.js` shows what M1 computes; two rulings record the words. No change to the
per-type table, the insights page or the orders page (plan decisions 6 and 7).

## The page (`public/results.js`)

- `renderRunInfo`, the batch line (about lines 412–426): after the courier clause, one clause per
  entry of `b.sellerChanges`, oldest first: `· seller changed: 3 × <item> to <first name> on <stamp>
  (contract <id>)`; several types in one change read `3 × A and 2 × B to Max …`. Names through
  `charName` and `nameOf` as the line already does. The `<details>` summary gains the count when
  there is one: `2 batches in this run, 1 seller change`.
- Totals strip (about line 462): the entry `transfers between characters` becomes `seller changes`,
  value `totals.sellerChanges` with `totals.sellerChangedUnits` dimmed beside it (`1 (3 units)`),
  tooltip: "item-exchange contracts that passed units of a batch from one linked seller to another;
  the batch, its run, cost and haul are unchanged, and the new seller's sales are counted with it".
- Warnings: `leftPool` and `enteredPool` render as `warnLine`s below the batch list, filtered to the
  view: since mode, dated inside the window; run mode, dated at or after the run's `copiedAt`.
  Text: `⚠ 500 × <item> went to character 2119659763 by item exchange contract <id> on <stamp>; that
  character is not linked, so what it sells is not counted. Link it to keep counting.` and
  `⚠ 500 × <item> came from character <id> (not linked) by item exchange contract <id> on <stamp>;
  sales of these units will show as uncovered.` With `noItems`, "its items" replaces the count.
  `charName` falls back to "character <id>" already.
- Nothing else: `results-shared.js` reads `result.batches` only; `insights.js` reads none of the
  renamed keys (checked 2026-11-29).

## Rulings (`docs/ui-decisions/`)

- `2026-11-30--copy--seller-changes-are-named-on-the-batch-line.md`: Situation (a hand-off
  between two sellers was a bare count, "transfers between characters", and the batch line still
  read "Ivan → Grant"); Proposed (a count only); Chosen (one clause per change on the batch line
  with the units, the receiver and the date; the totals entry reads "seller changes" with the
  units); Why (Rocky, 2026-11-30: "properly understood as a change of seller (not a new batch)",
  answer 6 "default"); Pattern none; Status ruling.
- `2026-11-30--status--item-exchanges-across-the-linked-pool-warn.md`: Situation (an item exchange
  to or from a character that is not linked was invisible, and its units sat as remaining or sold
  as uncovered with no explanation); Proposed (ignore, or count the price as a sale); Chosen (a
  warning line with the units, the character id and the date, "link that character to keep
  counting"; the accounting does not change until the character is linked); Why (answer 5
  "default"; the accounting cannot know whose the units become); Pattern none; Status ruling.

## Docs

`docs/trade-results-plan.md` UI section (the batch list and the totals strip), `README.md` results
page section (the two warnings, the "seller changes" entry).

## Validation

`node --test test/*.test.js` green; `node --check public/results.js`. Browser (Fable), a worktree
server with `EFLIP_DATA_DIR` at a **staged copy** of the inventory-ui-updates data in the
scratchpad: the copy gains one finished item exchange from Grant (2119856536) to Ivan (95379857)
at Amarr (60008494), dated 2026-11-27, in both `contracts.json` files, its item list (three units
of a type the 2026-11-11 batch 238064352 holds) under both `contract-items/`, Ivan's
`contract_price` pair and Grant's 10,000 ISK `contract_brokers_fee` in the journals. Checks:
the batch line of 238064352 reads "seller changed: 3 × … to Ivan on 27 Nov (contract …)"; the
totals strip reads "seller changes 1 (3 units)"; no new batch, no unsourced warning; the
2026-11-26 item exchange from 2119659763 shows as an "came from character … (not linked)" line.
On the untouched dev data: no seller change, the same warning. The staged copy is deleted after.

## Definition of done

The three strings above appear on the page with real data; the word "transfer" is gone from the
page; the two rulings and the docs are in place; gate green.

Sub-agent reminders: do not commit; do not expand scope; do not touch `results-calc.js`; stop and
report if blocked; report what changed, what was validated and any deviation.
