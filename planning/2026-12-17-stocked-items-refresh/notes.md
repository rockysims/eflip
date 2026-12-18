# Stocked items from the linked characters — discovery notes

Repo `eflip`, plan folder `planning/2026-12-17-stocked-items-refresh/`. Branch
`claude/stocked-items-refresh-b83d0b` off master (4315455, PR #2 merged). The live data is on Rocky's
other computer; the figures below come from this Mac's copy (worktree inventory-ui-updates-0ad212,
last synced 2026-12-07), which has no open sell orders and no `types.json` yet.

## Rocky's ask (2026-12-17)

"I'd like to add a refresh button to 'stocked items' that looks at linked characters to get the list.
I'd also like stocked items to either include items in transit or we could add 'items in transit'
textarea for them. Keeping track of what's in stock and what's in transit is proving to be a
significant enough amount of work that I'd like to automate it."

## 1. What "stocked items" is on the page today

- `public/export.html`: a `<details id="alwaysShowDetails">` under the progress line, summary
  "stocked items", one textarea `#alwaysShowText` (one item name per line, `//` lines ignored) and a
  note line `#alwaysShowNote` ("12 resolved; not found: …").
- `public/export.js` (§"always-show list", ~line 1928): the textarea is the source of truth, persisted
  in localStorage as `alwaysShowNames` (seeded once from `DEFAULT_ALWAYS_SHOW_NAMES`, a 2026-11-06
  list). Edits apply live after 400 ms: names are resolved to type ids through ESI `/universe/ids`
  (`resolveTypeNames`), the set `alwaysShowIds` is swapped and every type that entered or left gets
  its row rebuilt (`buildRow`), fetching a report the run never produced.
- In the estimate: `isAlwaysShow` bypasses triage, the ROI stop and every filter (a stocked item
  always gets a report), the row is greyed to 0.3 and its name struck (UI decision 2026-11-12), it is
  never hidden by the column filters or the search, and it is excluded from the totals and from Copy
  orders unless ticked. Only the *name* matters: no quantity is read, nothing is subtracted from the
  recommended quantity (and decision 2026-11-29 says the quantity is a share of demand, not demand
  minus stock; that was about rivals' stock, not ours).
- Saved runs carry `isAlwaysShow` per prediction (`export-persist.js`, `lib/runs.js`); the backtest
  does not read it beyond that.

## 2. What the syncs already store (no new ESI route needed)

`lib/sync.js` syncs, per character and per hour, with the scopes already granted at link time
(`lib/api.js` SCOPES, assets and contracts included):

- **Assets**: `GET /characters/{id}/assets`, every page, raw under `data/raw/<id>/assets[-page-N]`.
  Rate group char-asset (1800 per 15 min); Ivan's are two pages, Grant's one.
- **Open orders**: `GET /characters/{id}/orders` (raw `orders`), with `location_id`, `type_id`,
  `volume_remain`, `is_buy_order`.
- **Snapshot**: after each sync with orders, wallet and assets current, `derive.snapshotFromRefs`
  writes `data/ledger/<id>/snapshots/<syncedAt>.json` = `{syncedAt, orders, assets, balance}`,
  skipped when unchanged. `ledger.latestSnapshot(id)` reads the newest one; `GET /api/snapshots`
  already serves them to the results page.
- **Contracts**: `GET /characters/{id}/contracts` merged into `ledger/<id>/contracts.json` (type,
  status, issuer_id, assignee_id, acceptor_id, start_location_id, end_location_id, dates), and the
  **items** of every courier and item-exchange contract once, `ledger/<id>/contract-items/<contractId>.json`
  (`type_id`, `quantity`, `is_included`). `ledger.readContractItems(id)` returns them by contract id.
- **Type names**: `ledger/types.json` (`readTypes()`), `{typeId, name, packagedVolume, …}` for every
  type in the ledgers, from the public `/universe/types/{id}` route (since 2026-12-06; this Mac's
  copy predates it, the live machine has it). A type the sync has not named yet can be named by the
  page's own `util.getTypeName` (ESI, public).
- **Staleness**: `GET /api/sync` reports each character's `syncedAt` and status; the export page
  already syncs on load (`market: false`) when `exportPersist.syncIsStale` says a character is an
  hour old. `POST /api/sync {characterIds, force, market: false}` syncs now; unforced, a character
  synced within the hour is skipped (`MIN_SYNC_INTERVAL_MS`).

`marketTypes` in `lib/sync.js` already classifies the types in play for the market snapshot: 0 listed
(an open sell order in the snapshot), 1 in transit (items of a courier whose status is `outstanding`
or `in_progress`), 2 held (any asset row), 3 sold in 90 days. It is the seed of the stock reader, but
it is pool-wide and ignores where: the export page needs *which station*.

## 3. What the data shows about the pipeline (this Mac's copy)

Contracts of Grant (2119856536) and Ivan (95379857), all finished or deleted by 2026-12-07:

| contract | type | from → to | issuer → assignee/acceptor | what it is |
|---|---|---|---|---|
| 237917107, 238063646, 238064352 | item_exchange | Jita → Jita (60003760) | Ivan → Grant | the hand-off (decision 22) |
| 237917185, 238064411 | courier | Jita → Amarr (60008494) | Grant → a hauler (2113586354, 1046870855) | the haul |
| 238063723 | courier | Jita → Amarr | Grant, deleted | a cancelled haul |
| 238568490 | item_exchange | Amarr → Amarr | 2119659763 (unlinked) → Grant | a seller change in (decision 22) |
| 238730832 | item_exchange | Amarr → Amarr | Grant → 2119660611 (unlinked) | a seller change out |
| 238936086 | item_exchange | Jita → Jita | Ivan → 2119659474 (unlinked, "Max Isk") | a hand-off to a seller not linked yet |

So an item moves: Ivan's Jita hangar (bought) → escrow of an outstanding item exchange (in neither
character's assets) → Grant's Jita hangar → a courier's plastic wrap (outstanding, then in_progress
once a hauler accepts; not in anyone's assets) → Grant's Amarr hangar (courier finished) → a sell
order at Amarr (in `orders`, not in `assets`) → sold. Every stage but "sold" is visible in the synced
data:

- **at the destination (stocked)**: a linked character's sell orders at the end station
  (`orders`, `!is_buy_order`, `location_id` = station) and hangar rows at the end station (`assets`,
  `location_type: 'station'`, `location_id` = station, `location_flag: 'Hangar'`). Grant's Amarr
  hangar on 2026-12-01 held 4 rows: 39 Tritanium (34), 1 Scythe (597), an assembled Impairor (596,
  `is_singleton`) and a Noctis SKIN… (17366, singleton). Assembled ships and fitted modules
  (`is_singleton: true`, or `location_type: 'item'` with a slot flag) are not stock; items in a
  container in the hangar (`location_type: 'item'`, flag `Unlocked`/`Locked`, parent at the station)
  arguably are. Ivan's 1,253 asset rows are mostly ships and fittings across 30 stations.
- **in transit**: (a) items of a courier from the start station to the end station whose status is
  `outstanding` or `in_progress` (contract items; `marketTypes` already does this); (b) items of an
  `outstanding` item exchange between two linked characters (escrow; both linked, so the sync of
  either has it; dedupe by contract id); (c) a linked character's hangar rows at the *start* station
  (bought, not yet handed over or wrapped). Ivan's Jita hangar on 2026-12-07 held 30 rows, 24 of
  them assembled ships (`is_singleton`), so (c) needs the singleton filter and will still catch a
  stack Ivan keeps at Jita for himself.
- A `finished` courier's items are in Grant's Amarr hangar within the same sync; a `deleted` or
  `expired` one is nothing. A finished item exchange across the pool to an unlinked seller (238936086)
  leaves the pool: not stocked, not in transit (results.html already warns about it, decision 22).

## 4. Names versus quantities

The page works in names (one per line, resolved to ids). The stock reader works in type ids with
units per stage. Two designs:

- **names only, annotated**: Refresh writes one line per type, `Name // 12 listed, 3 in hangar` or
  `Name // in transit: 5 (courier 238064411, accepted Dec 11)`; the line parser strips a trailing
  `// …` so the name still resolves. Behaviour in the table is unchanged (greyed, never re-bought).
- **quantities feed the estimate**: a stocked row recommends `max(0, recommended − held − in transit)`
  and is greyed only when that is 0. This changes the estimate and the saved runs, and the backtest's
  "sold ÷ recommended" reads; decision 2026-11-29 did not cover our own stock. Rocky's words are
  "keep already-held items out of the recommendations", which the greying does.

## 5. Where the refresh reads from and how stale it may be

A `GET /api/stock?stationId=<end>&sourceStationId=<start>` route reading the ledgers only (no ESI call,
like `/api/sold-before` and `/api/fee-rates`) answers in a few ms: `{stationId, sourceStationId,
characters: [{characterId, characterName, syncedAt}], stocked: [{typeId, name, listed, held,
byCharacter}], inTransit: [{typeId, name, units, stages: [{stage: 'courier'|'exchange'|'source-hangar',
contractId, since, characterId}]}]}`. The snapshot is as old as the last sync (up to an hour, more on a
machine where the server was down). Refresh can (a) read what is there and say how old it is ("from
the sync of 14:05, 23 min ago"), or (b) `POST /api/sync {market: false, force: true}` first (one
assets walk and one orders call per character, a few seconds; char-asset 1800 and char-contract 600 a
quarter hour, so a click costs under 1 % of either bucket), then read. The results page already has
"Sync all" and the orders page an unforced sync per tick, so (b) is in character.

## 6. Rocky's answers (2026-12-17)

1. default: every linked character's sell orders and hangar stacks at the end station.
2. default: couriers start → end outstanding or in progress, outstanding exchanges inside the pool,
   and the linked characters' hangar stacks at the start station.
3. default: the units are shown (list line, row tooltip) and do not feed the estimate.
4. "refresh can discard the old data or, better yet, leave it at the bottom of the new data but
   commented out (but only the most recent old data so it doesn't accumulate forever)". Read as: the
   generated block of the previous Refresh is kept once, under the new block, every line commented
   out; the one before that is dropped. The sync-first default was not contested and stands.
5. "Above the generated data should be mine to write in and I'll expect it to survive refresh."
   One textarea; the lines above the marker are Rocky's and survive.

## 7. The textarea's shape after a Refresh

```
Blood Brass Tag
// my own notes stay here
// --- from the linked characters, refreshed 2026-12-17 14:05 UTC (Grant Isk synced 14:05, Ivan synced 14:05) ---
Griffin // 12 listed, 3 held (Grant Isk)
Small Pulse Laser Battery // in transit: 5, courier 238064411 accepted 2026-12-11
Ladar Sensor Cluster // 2 held (Grant Isk); in transit: 10, Ivan's hangar at Jita
// --- before that, refreshed 2026-12-16 09:12 UTC ---
// Griffin // 12 listed (Grant Isk)
// Blood Brass Tag // 4 held (Grant Isk)
```

The name of a line is what stands before its first ` //`; a line starting with `//` is a comment.

## 8. Smoke test (2026-12-17, this Mac's copy of the data on port 5003)

`GET /api/stock` answered 2 stocked (Grant's Amarr hangar: 39 Tritanium, 1 Punisher) and 6 in transit
(Ivan's packaged stacks at Jita); the copy has no `types.json`, so every name came from the page's own
ESI lookup. Refresh kept the two typed lines, wrote the block, and a second Refresh moved the first
block under "before that", commented out. A Run greyed the nine rows and their name tooltips read
"stocked: 39 held (Grant Isk)" or "in transit: 1, Ivan Isk's hangar at Jita"; a reload kept the text.

Found and fixed: the copy's tokens need re-linking, so the forced sync did nothing, and the note said
"Grant Isk synced 18:40" for a sync ten days old. The synced words now carry the date when it is not
today's and the sync's own status when it did not go well: "Grant Isk synced 2026-12-07 18:40 (needs
re-linking)", "last sync failed", "last sync partial" (`syncedWordsOf` in export-persist.js, used by
the note and the marker line).

## 9. Q2 revised (2026-12-17, after PR #3 was opened)

Rocky: "(a) and (b) only. there will inevitably be a sprinkling of unrelated items so 'The cost is
that any packaged stack a linked character keeps at Jita for other reasons shows as in transit' is
too high a cost. Also I buy in jita and create the courier immediately after so the gap is unlikely
to manifest." The `source-hangar` stage is removed from the reader, the fixture, the page's words and
the docs; `sourceStationId` now only places the courier. He also re-linked all five characters on
the live machine a few days before.
