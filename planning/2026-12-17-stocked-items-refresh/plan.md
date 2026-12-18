---
kind: plan
size: md
depth: roadmap
status: done
started: 2026-12-17
repo: eflip
created: 2026-12-17
adr: none
---

# Stocked items from the linked characters, and what is in transit

Size `md`: one ledger reader (`lib/stock.js`) and its route, a Refresh button and the words around
it on `public/export.html` / `public/export.js`, tests, README, a decision entry. No ADR: lasting
decisions go into `docs/export-improvements-plan.md` (decision 22) and a `docs/ui-decisions/` file
for the list's shape. Discovery: [notes.md](notes.md).

## Goal

Rocky (2026-12-17): "add a refresh button to 'stocked items' that looks at linked characters to get
the list ... stocked items to either include items in transit or ... add 'items in transit' textarea
... Keeping track of what's in stock and what's in transit is proving to be a significant enough
amount of work that I'd like to automate it."

Terms (the page's own words where it has them):
- **stocked items**: the page's list of item names that always get a report, are greyed and struck,
  and are never hidden by the filters or the search; today typed by hand. After this work: the
  types a linked character has at the destination station, listed (an open sell order there) or
  held (in the station hangar), read from the synced data.
- **in transit** (new): the types bought for the destination that are not there yet: in a courier
  from the start station to the destination that is `outstanding` or `in_progress`, in an
  outstanding item exchange between two linked characters. Not a hangar at the start station
  (Q2, revised 2026-12-17: notes.md §9).
- **Refresh**: the button beside the list that reads the linked characters' synced data (after a
  sync, pending Q4) and rewrites the list's generated lines.
- **the synced data**: the per-character snapshot `{orders, assets}` of the last sync and the
  contracts with their items, in `data/ledger/`; every figure is ESI's, no Fuzzwork.

Acceptance:
- Refresh fills the stocked-items list from the linked characters' synced snapshots and contracts,
  with no ESI call from the page beyond naming a type `types.json` lacks; the note line says whose
  data and how old ("Grant Isk synced 14:05 (23 min ago), Ivan 14:05").
- A type listed or held at the destination by any linked character is stocked; a type in a courier
  Jita → Amarr that is outstanding or in progress, or in an outstanding item exchange inside the pool,
  is in transit; an assembled ship, a fitted module, a courier that finished, was deleted or expired,
  and a hand-off to an unlinked character are none of these.
- In-transit items are kept out of the recommendations exactly as stocked ones (greyed, struck,
  never re-bought) and told apart in the list and in the row's tooltip.
- Lines Rocky typed himself survive a Refresh; the generated lines are replaced as a block.
- Tooltips and help words follow `docs/ui-decisions/` (the list is "stocked items" everywhere).
- `node --test test/*.test.js` is green (Node 24; a worktree needs the node_modules symlink).
- README (Export page, Data) and `docs/export-improvements-plan.md` decision 22 record the rule.

Out of scope: subtracting our own stock from the recommended quantity (unless Q3 says so), the
results page, the orders page, a new ESI scope or route (none is needed), the backtest.

## Questions for Rocky (2026-12-17), with the proposed defaults

1. **Whose stock counts as stocked at the destination?** Default: every linked character's sell
   orders and station-hangar stacks at the end station (Grant at Amarr today; a future linked seller
   there too). Not Ivan's Jita hangar (that is Q2).
2. **What is in transit?** Default: (a) items of a courier start → end that is outstanding or in
   progress, (b) items of an outstanding item exchange between two linked characters, and (c) stacks
   in a linked character's hangar at the start station (bought, not yet handed over or wrapped; an
   assembled ship or a fitted module is not a stack). Alternative: (a) and (b) only, and you type (c).
3. **Should the quantities feed the estimate?** Default: no. The names keep working as today (greyed,
   never re-bought); the units show in the list line and the row tooltip ("stocked: 12 listed, 3 in
   hangar; in transit: 5"). Alternative: a stocked row recommends the recommended quantity minus what
   is held and in transit, and is greyed only when that reaches 0 (changes the estimate, saved runs
   and the backtest read).
4. **What does Refresh do about stale data?** Default: it syncs the linked characters first (orders,
   assets, contracts; no market snapshot; a few seconds and under 1 % of the char-asset and
   char-contract buckets), then reads, and the note says the sync time. Alternative: it reads what the
   last sync left and says how old it is, and you press Sync on results.html when you want it fresher.
5. **One list or two?** Default: one textarea; Refresh rewrites a generated block under a marker line
   (`// --- from the linked characters, refreshed 14:05 ---`), one line per type with a trailing
   comment (`Griffin // 12 listed, 3 held (Grant, Amarr)`, `Griffin // in transit: 5, courier
   238064411 accepted Dec 11`); lines above the marker are yours and stay. Alternative: a second
   "items in transit" textarea with the same Refresh.

## Decisions (notes.md §6, 2026-12-17)

Settled: Q1, Q2 (revised to couriers and exchanges only, notes.md §9), Q3 (units shown, not in the estimate) and Q5 (one
textarea, Rocky's lines above the marker survive) as proposed. Q4: Refresh syncs first (uncontested),
and the previous generated block is kept once under the new one, commented out; the one before that
is dropped (Rocky's words in notes.md §6). The start is given.

## The contract between M1 and M2 (fixed before either starts)

`GET /api/stock?stationId=<end>&sourceStationId=<start>` answers

```
{ stationId, sourceStationId,
  characters: [{ characterId, characterName, syncedAt (ISO | null), status ('ok'|'partial'|'failed'|'relink'|'skipped'|null) }],
  stocked:   [{ typeId, name (string | null), listed, held,
                byCharacter: [{ characterId, characterName, listed, held }] }],
  inTransit: [{ typeId, name, units,
                stages: [{ stage: 'courier' | 'exchange', units,
                           contractId (number | null), since (ISO | null), characterId, characterName }] }] }
```

Arrays are sorted by name (a null name last, then by typeId); a type can be in both. `listed` is the
summed `volume_remain` of the character's open sell orders at `stationId`; `held` the summed
`quantity` of `assets` rows with `location_type 'station'`, `location_id === stationId`,
`location_flag 'Hangar'` and `is_singleton === false`. A `courier` stage is a contract of type
`courier`, status `outstanding` or `in_progress`, `start_location_id === sourceStationId`,
`end_location_id === stationId`, issued by a linked character, its items with `is_included !== false`,
`since` = `date_accepted` else `date_issued`. An `exchange` stage is an `item_exchange` with status
`outstanding`, `issuer_id` and `assignee_id` both linked, `since` = `date_issued`, `characterId` the
issuer. A contract seen in two linked ledgers counts once (by contract id). (A `source-hangar` stage, the
held rule at `sourceStationId`, was in the first build and dropped on 2026-12-17: notes.md §9.) Names come from `ledger.readTypes()`
(`name: null` when absent; the page names those itself with `util.getTypeName`). `characters` lists
every linked character from the token store with `GET /api/sync`'s `syncedAt` and `status` for it.
400 for a missing or malformed id; with no character linked, empty arrays. The answer is cached a
minute per (stationId, sourceStationId) like `/api/fee-rates`.

## M1 — the stock reader and its route (`lib/stock.js`, `lib/api.js`) (done 2026-12-17, sonnet)

Size sm. Agent: sonnet (a bounded ledger read with a fixture, like `lib/sold-before.js`). Review
gate: Fable reads the stage rules against notes.md §3 before M2 starts.

### P1.1 `lib/stock.js`

`stockByType({ snapshots, ledgers, characters, stationId, sourceStationId, types, nowMs })` →
`{stocked: {<typeId>: {listed, held, byCharacter: [{characterId, listed, held}]}}, inTransit:
{<typeId>: {units, stages: [{stage, units, contractId, since, characterId}]}}}`.
- listed: `orders` rows, `!is_buy_order`, `location_id === stationId`, summed `volume_remain`.
- held: `assets` rows, `location_type 'station'`, `location_id === stationId`, `location_flag
  'Hangar'`, `is_singleton === false`, summed `quantity`. (Q1 may widen to container contents.)
- in transit: per notes.md §3 (a) (b) and, per Q2, (c); a contract seen from both linked sides
  counts once (by contract id); a courier's stage is `outstanding` or `in_progress`; an exchange
  counts when `issuer_id` and `assignee_id` are both linked and status is `outstanding`.
- names from `ledger.readTypes()`; a type without one answers `name: null`.

### P1.2 `GET /api/stock?stationId=&sourceStationId=` (`lib/api.js`)

Reads every linked character's latest snapshot and contracts; answers
`{stationId, sourceStationId, characters: [{characterId, characterName, syncedAt}], stocked: [...],
inTransit: [...]}` (arrays sorted by name), 400 on a bad station id, `[]`s with no character linked.
Cached a minute like `/api/fee-rates`. README Data/Export words.

### P1.3 tests `test/stock.test.js`, `test/sync-api.test.js`

A fixture in `test-support/stock-fixture.js` (two linked characters, a hangar with a stack, an
assembled ship and a fitted module, a sell order, a finished courier, an in-progress courier, an
outstanding exchange inside the pool, an exchange to an outsider).

## M2 — Refresh on the page (`public/export.html`, `public/export.js`, `public/export-persist.js`) (done 2026-12-17, sonnet; notes.md §8 for the synced words)

Size sm–md. Agent: sonnet for the DOM and words, with the exact strings from the UI decision file
Fable writes first. Review gate: Fable smoke-tests in the browser against the scratchpad data copy.

### P2.1 the button and the note

A `Refresh` button beside the summary (inside the `<details>`, above the textarea), disabled while a
refresh runs ("syncing…", "reading…"); the note line says the characters and their sync times, or
why nothing came ("no character linked", "the server is not configured", "Grant last synced 3 days
ago: sync failed (relink needed)"). Per Q4, `POST /api/sync {market: false, force: true}` first.

### P2.2 the list's generated block (notes.md §7)

`export-persist.js` gets pure helpers, tested in `test/export-persist.test.js` (new):
`splitStockedText(text)` → `{own, generated, previous}` (arrays of lines) by the two marker lines
(`// --- from the linked characters, refreshed … ---` and `// --- before that, refreshed … ---`);
`stockedLinesFrom(answer, {nowMs})` → the generated lines with trailing comments; `stockedNameOf(line)`
→ the name before the first ` //` (null for a blank or comment line; used by `alwaysShowNamesFromUi`);
`mergeStockedText(text, lines, {nowMs, characters})` → the new text: own lines, the new marker, the
new lines, then, when there was a generated block, the "before that" marker with its time and that
block's lines each prefixed `// `; the older "before that" block is dropped. Items in transit get
`// in transit: …`; a type both stocked and in transit gets one line with both parts.

### P2.3 the rows

`alwaysShowIds` is built as today from the names; a parallel map `stockedById` (typeId → the
answer's entry) feeds the row tooltip on the name cell ("stocked: 12 listed, 3 held (Grant); in
transit: 5 in courier 238064411") and, per Q3, nothing else. The saved run's prediction keeps
`isAlwaysShow` and gains `stocked: {listed, held, inTransit}` or null (`lib/runs.js` accepts it).

### P2.4 words and decisions

`docs/ui-decisions/2026-12-17--copy--stocked-items-are-read-from-the-linked-characters.md`;
decision 22 in `docs/export-improvements-plan.md`; README Export page and Data; the textarea
placeholder and the column help ("Greyed rows are stocked items" gains "or in transit").

## M3 — smoke test and PR (done 2026-12-17, notes.md §8)

Fable: scratchpad copy of the real data dir, `EFLIP_DATA_DIR`, `.env` of the other worktree,
`EFLIP_REGION_BOOK=0`, port 5003; press Refresh, read the list and a tooltip; delete the copy.
Then commit, push, PR against master (never a local merge).

## Gates

`node --test test/*.test.js` green; no displayed number from Fuzzwork; no new ESI scope.

## Agent roster

- M1: sonnet, a bounded reader with a fixture and worked numbers.
- M2: sonnet, DOM and words from fixed strings; Fable writes the UI decision file first.
- Review and smoke test: Fable.
