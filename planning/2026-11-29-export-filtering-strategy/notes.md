# Export page: less pessimistic estimate — discovery notes

Repo `eflip`, plan folder `planning/2026-11-29-export-filtering-strategy/`. Branch
`claude/export-filtering-strategy-253d59`, fast-forwarded onto `origin/feature/export-rework`
(51feeba) on 2026-11-29 before any analysis: the desktop app had cut it from `master`, 82 commits
behind the live page. Planning started 2026-11-29.

## Rocky's ask (2026-11-29)

"Seems like we may be filtering excessively / too pessimistically. For example, it seems like
recommended quantity (export.html) subtracts competition rather than assuming I'll compete with
them for an equal share of the volume. Also revenue/item assumes an average sell price even if the
real sell price is potentially much higher ... In a way its good to be cautious and look for the
very best/surest/quickest ROI items to export but I have a hunch we're filtering out some good
opportunities. Help me identify potential changes we could make that could help us identify more
potentially profitable opportunities while still filtering out all the items that are clearly not
good/profitable opportunities."

## The live rules (public/estimate.js at 51feeba) and where each leans low

| Figure | Rule | Lean |
|---|---|---|
| quantity | `H × demand − competing`; stock within 10 % above the sell price in full, dearer stock by rival weight | nothing is ahead of us at listing (sell price ≤ cheapest − 0.01), so "in full" says every near seller surely undercuts and sells their whole stock first, a 20-day-idle one included |
| days to clear | `(quantity + competing) ÷ demand` | the same assumption again; halves daily profit on busy items |
| "too much competition" | `rivals + 1 > ROI and daily profit < 3M × rivals` | a third charge, by a heuristic with no model |
| revenue/item | `min(cheapest − 0.01, mean of the last 5 profitable days' capped highs) × (1 − 10.4 %)` | the mean lags when cheap stock just sold out; but see the ledger below |
| fees | 8 % sales tax + 2.4 % listing | Grant's ledger implies 3.75 % tax; revenue understated ~4.7 %, so a true 1.5x shows as 1.43x |
| triage | Fuzzwork regional `sell.min` both ends; no destination price = skipped | no Amarr sellers never gets a report though the estimate values it from history; a cheap order elsewhere in Domain fails the margin test |
| active days | column default min 0.2 | hides items selling < 6 of 30 days; daily profit already prices slowness |
| min ROI 1.5 | Run input | with 10 % haul and 10.4 % fees it needs a raw spread of 1.84x (1.76x after the fee fix); Rocky's lever |

Not pessimistic: the demand model (missing days count 0, buy-order days excluded, profitable-day
gating, recency half-life 30 d), the ordinary-price buckets, the 10 % hauling reward (below).

## Ledger measurements (this Mac, worktree inventory-ui-updates-0ad212, read 2026-11-29)

- Characters: 2119856536 (Grant) has 122 sells at Amarr 60008494 and the tax, broker and courier
  rows; 95379857 (Ivan) has 99 buys at Jita and no sells.
- Implied sales tax, `transaction_tax` ÷ gross on same-second single-sell pairs (n = 118): median
  3.75 %, min 2.1 %, max 7.5 % (the tails are pairing noise). The estimate assumes 8 %.
- Courier contracts: every finished one paid reward = 10 % of collateral (21M/210M, 26M/260M,
  14M/140M). `HAULING_REWARD_FRACTION = 0.10` matches reality; no change.
- Broker fees: 274 `brokers_fee` rows for 122 sells, 1.16 B in all (relists). Material; outside
  the estimate for now (plan decision 3); M5 reports the realized relist share per unit.
- Realized price against regional history, 54 sells with same-day Domain history here (56 types
  have no history on this Mac, 12 sales fell on days without a row):

  | realized ÷ | median | p25 | p75 |
  |---|---|---|---|
  | same-day highest | 1.000 | 1.000 | 1.000 |
  | same-day average | 1.000 | 1.000 | 1.031 |
  | trailing 5-day mean high | 0.890 | 0.822 | 0.956 |
  | 90-day ordinary price | 1.004 | 0.917 | 1.501 |
  | max(ordinary, 5-day mean high) | 0.847 | 0.746 | 0.912 |

  Reading: his sale is usually the day's top price (thin markets), and he gets less than the
  recent mean high, not more. So the revenue cap is not obviously too low. Caveat, survivorship:
  these are items the current filter liked, sold after undercut fights. The arbiter is the
  insights page's calibration ("Prediction against what happened") on the live machine, and M5.
- Saved runs: none on this Mac (`data/runs` empty); they live on the live machine.

## Rocky's answers (2026-11-29, every default accepted)

1. Priority: both more items passing and bigger quantities, in the order fees, competition,
   triage, revenue upside, active days.
2. Competition: "yes I undercut" → the share model.
3. Fee rates from the ledger: yes, "keep in mind its the most recent rate that should be used
   (not the average)".
4. Revenue: information first; the cap changes only after the backtest. Asked where to check
   realized vs predicted: insights.html, section "Prediction against what happened".
5. Triage: pass no-destination-price items through; the station-book re-check after a count.
6. Active days: "drop to 0.1 but keep it".
7. Backtest: the agent writes it, Rocky runs it on the live machine.
8. Process: a plan here, phases fast-forwarded to `feature/export-rework` after green gates, fees
   first.

## Rough edges (agent, 2026-11-29; resolutions in plan.md)

1. Rivals and days to clear were circular for the share: the observed rivals used days to clear,
   which needs the share. Resolved by measuring rivals over the Run horizon (decision 1).
2. "Stock at or below our price" is always zero by construction, so the share model subtracts
   nothing; the comment in the estimate must say why, or a reader will think it was forgotten.
3. Relist fees: real and large, but a function of how often we re-price. Out of the estimate
   until M5 measures the realized share per unit (decision 3).
4. A saved run keeps only the copied rows (`qty ≥ 1`) with 20 orders a side of context; a
   backtest of rejected rows needs every row's prediction saved (decision 7). Runs before P5.1
   lands can score copied rows only.
5. The pass-through of no-destination-seller types may be thousands (Jita lists far more types
   than Amarr), each needing a history request (24 h cache); P3.1 counts before P3.2 commits.
6. `PREDICTION_FIELDS` in `export-persist.js` is validated as number-or-null and required; new
   fields go in a tolerant list (like `OBSERVED_FIELDS`) so older files and pages still validate;
   `competingVolume` stays accepted and is written as null.
7. Column defaults are seeded once (`colFiltersSeeded`); a default change needs a versioned
   re-seed that moves only an untouched old value.
8. `git reset --hard` is refused by the desktop app's auto-mode classifier; `git merge --ff-only`
   does the branch move.

## Calibration reading (Rocky, live machine, 2026-11-29)

"there isn't much data yet (2 points on each graph). Profit per item has one item that brought in
about 1x prediction and another that brought in about 0.75x prediction. Days to clear has one item
that sold much faster and another that is selling much slower but on average the line looks right."
Reading: too few points to settle anything, and nothing says realized profit runs above the
prediction; that is the same direction as the ledger table above. Information first (M4) and the
backtest (M5) stand.

## Amendment (Rocky, 2026-11-29): "Daily profit at listing"

"Lets also add a 'Daily profit at listing' column on export.html": the daily profit the row would
earn at the listing price, with its own quantity and days to clear. Folded into plan decision 6 and
[04-listing-upside.md](04-listing-upside.md). Fast-forward of `feature/export-rework` after each
green gate approved for this run ("1. approved").

## M1 review (Fable, 2026-11-29)

- Gate re-run independently: 578 pass (555 before M1), `node --check` clean. The util.js fee
  constants (`SALES_TAX`, `BROKER_FEE`, `SELL_TAX`, `BUY_TAX`) were dead after the page stopped
  reading them and are removed.
- Browser, two servers from this worktree: unconfigured (port 5003) and ledger-backed (5005,
  `EFLIP_DATA_DIR` at the inventory-ui-updates data). Fresh profile seeds active days min 0.1 at
  seed version 2; a stored 0.2 at the old flag becomes 0.1; a stored 0.3 stays. Header without a
  ledger: `fees 8 % tax + 2.4 % listing (defaults: fee rates unavailable)` (the agent's refinement:
  "no ledger" is a 200 with no pair, "unavailable" a failed request or a 503; kept). Header with
  Grant's ledger: `fees 3.75 % tax + 0.6 % listing (Grant Isk, tax paid 2026-11-27, listing paid
  2026-11-25)`; `/api/fee-rates?stationId=60008494` answers both sides from the ledger, no `approx`.
- **The 0.6 % listing fee is real, not a mis-pairing.** Checked against the 22 snapshots: every
  sell order's first-seen `issued` with full volume has a fee row of 0.53–0.60 % of price ×
  volume_total (five placements, Nov 17–25); the picked order 7476665715 was placed at
  2026-11-25T19:31:50Z (index 0 of 10 issues) at 0.60 %. The assumed 2.4 % was four times too
  high. (ESI's `issued` moves on every relist, so orders-history alone cannot tell a placement from
  a relist; the snapshots' path can.)
- **Relists cost about as much as the listing, each time.** A relist fee row is ~0.60 % of price ×
  volume_remain (0.40 % of the original total at 2 of 3 units left), whatever the price change,
  and the picked order was re-issued nine times in three days. So an order's relist fees run to
  several times its listing fee: Grant's 274 broker rows on 122 sales, 1.16 B. Plan decision 3
  (relists stay out of the estimate until M5 measures them) is now a known understatement of cost,
  the one place M1 leaves the estimate optimistic; M5 reports the realized relist share per unit,
  and M2's `rivals` is the natural count of expected re-prices if it is to be modelled.
- Agent deviations accepted: header keeps `min ROI 1.5x`; a cleared active days bound is not
  re-seeded (it is the owner's); `approx` only when the fee row is not the placement's; both rates
  from one character where one sold at the station; the 90-day window on the rows' dates; Run
  claims itself before the fee fetch so a second click cannot start a second run; fee percentages
  show two decimals.

## Answer (Rocky, 2026-11-29, after the M1 review): "Yes, charge relists"

M2 charges `rivals × listing fee rate × sell price × 0.5` per unit as expected relist cost, off
revenue per item (plan decision 3 amended; 02-competition-share.md). The 0.5 is the agent's
assumption (stock left when a re-price comes, averaged over the clearing time); M5's realized relist
share per unit checks it and the one-re-price-per-rival rule.

## P5.1 review (Fable, 2026-11-29)

Built by a sonnet agent, reviewed and merged: `buildRun` takes `allRows` and writes `predictions`
(typeId, name, isAlwaysShow, filteredReason, recommended, recommendation with the prediction fields,
roi, activeDaysFraction, rivals, share, listRoi; the last two null until M2 and M4), about 450 bytes
an entry, at most 6000 (the page drops filtered rows first, table order kept; runs.js refuses more);
`list()` and `GET /api/runs` leave predictions out unless asked (`?predictions=1`), the storage trim
keeps them. The agent's size estimate of 150 bytes in the spec was wrong (about 600 with the flat
duplicate, 450 without); corrected in 05-backtest.md. 604 tests (603 from the agent plus the cap test).

## P2.1 review (Fable, 2026-11-29): rivals are sellers, relists are events

The first cut followed the spec literally and set `rivalsObserved = undercutsPerDay × H`: in the
"fully covered" fixture two undercuts a day over five days became ten rivals and a 1/11 share, so the
observed demand doubling lost to the share. The spec conflated two quantities. Corrected (plan
decisions 1 and 3, 02-competition-share.md): `rivals` counts competing sellers (model Σ rivalWeight;
observed undercutsPerDay ÷ REPRICES_PER_RIVAL_PER_DAY, one re-price a day per active rival) and sets
the share; `expectedRelists = rivals × REPRICES_PER_RIVAL_PER_DAY × H` counts our re-prices and sets
the relist charge, capped so revenue never goes below 0. Two of the agent's open points fixed the
same way: a negative observed undercut rate counts as 0; revenue per item is clamped at 0 (the owner
stops re-pricing before paying more than the item nets). `COMPETE_BAND` leaves the config.

## P2.2 review (Fable, 2026-11-29)

Built by a sonnet agent: the page's words (quantity, days to clear, rivals, revenue/item, ROI, order
revenue; `recommendedClause`; no "competing" left), `RELIST_FEE_RATE` from the run's listing fee,
`ROW_EXTRA_FIELDS` (share, rivals, expectedRelists, relistCostPerItemMil) on copied rows and the two
relist fields on predictions (absence tolerated so a tab still running the older page saves), three
rulings, the plan doc. Added at review: the observed mark on quantity, days to clear ("demand 40 %
observed · rivals 20 % observed") and revenue/item ("rivals 20 % observed"), since they now follow
the blended rivals; the days-to-clear input's title and two CSS comments in export.html; a dated
note on the 2026-11-25 colour ruling. Left as is: the orders page's snapshot panel shows a dash
beside "competing volume" for new runs (a later cleanup); a saved prediction is now about 500
bytes, 3 MB at the cap. 624 tests.

## P3.1 review and the first full run (Fable, 2026-11-29)

Built by a sonnet agent, reviewed and merged: Fuzzwork's rejects are collected by reason, the
station books re-test them once loaded (in memory), a type is reported once whichever pass sent it,
Stop is honoured, the progress line and a console summary carry the counts, the progress line's
tooltip defines the re-check. Full Jita → Amarr run from this worktree against the dev ledger,
2 min 12 s, 616 rows shown and 4,307 filtered:

    triage: 16,924 of 16,925 types; fuzz rejects: no src price 1,155, no dest price 2,723,
    negative 3,029, slim 5,475; passed 4,542; station re-check: +376 margin, 7,044 slim,
    471 no source sellers, 3,336 no destination sellers

So the regional minimum had hidden 376 types whose station spread clears 1.5x (8 % more reports),
and 3,336 types have Jita sellers and no Amarr sellers: far past the plan's 1,500, so P3.2 gates
them on Fuzzwork's Domain aggregate (a buy order exists, no regional sell price below the source).
The 16,924 of 16,925 is one type id listed twice by ESI's type list; P3.2 de-duplicates it. The top
rows after M2 read sensibly: White Noise Generation Battery 10M/day at ROI 2.5 (6 units: 2.18/day ×
share 0.621 × 5), Corelum C-Type Thermal Energized Membrane 9.5M/day with no rivals and no relists.

## P3.2 review and the gated run (Fable, 2026-11-29)

Built by a sonnet agent, checked in a stub harness, reviewed and merged: the gate
(`noDestSellersGate`: a Domain buy order exists and no regional seller sits below the Jita price),
the de-duplicated type list, the counts in the progress line, its tooltip and the console summary,
and a revenue/item tooltip that says "no destination listing, so the sell price is the recent
sell-side trade average" for such a row. Added at review: the active sellers tooltip no longer
reads "cheapest ?" and "best buy order ?" for a type without listings or bids.

Second full Jita → Amarr run from this worktree (warm caches, 1 min 28 s): 16,938 types after the
de-duplication, 7,727 reports (4,932 before P3.2), `station re-check: +376 margin, 3,336 no
destination sellers (2,795 reported)`, 623 rows shown and 7,095 filtered (616 and 4,307 before).
The gate is loose: 84 % of the candidates pass it, and nearly all of those are filtered by the
estimate ("not profitable" or "nothing to buy"). What they yield: of the 97 rows the column filters
leave visible, 6 have no Amarr sellers at all, 5 of them passing: Caldari Drone Specialization
5.5M/day at ROI 3.23 (11 units, 93 % active days), Gistum C-Type Kinetic Shield Amplifier 4.8M/day
at 6.25, Inherent Implants 'Squire' Power Grid Management EG-601 3.8M/day, Mjolnir Heavy Missile
Blueprint 2.1M/day, Coreli C-Type Thermal Coating 1.4M/day: the zero-competition opportunities the
plan was after, about 5 % of the visible list, for some 2,800 history requests on the first run of
a day (cached 24 h after that). Rocky's call whether to tighten the gate (a buy order at the
station rather than the region, or a minimum bid) or leave it. Side effect: the table now has
more rows than the 6,000 saved predictions allow, so the filtered rows past the cap are not saved;
the shown ones all are.

## M4 review (Fable, 2026-11-29)

Built by a sonnet agent, reviewed and merged: `listPriceMil`, `recentTradeCapMil`,
`recentTradeCapMaxMil`, `capBoundSellPrice`, `listRoi`, `dailyProfitAtListingMil` in the report
(the listing-price revenue formed exactly like revenue per item, the walk's total moved by the
per-item difference so an unbound row gets its own ROI back), the two columns beside ROI and daily
profit, the cap sentence on the revenue and ROI tooltips, the fields saved with rows and
predictions, `RUNS_MAX_BYTES` raised to 5 MiB (a prediction is about 600 bytes now; accepted, the
stale 4 MB mentions corrected). Browser, full run (57 s, warm caches): both columns render and
sort; of the 98 rows the column filters leave visible, 56 are cap-bound, mostly by 3–7 % (White
Noise Generation Battery: listing 13.49M, cap 13.09M, ROI 2.5 → 2.58 at listing, daily profit 9.4
→ 9.9), an unbound row reads "listing 29.99M is the sell price", a no-listing row reads "no
destination listing, so no listing price". So the cap trims the visible list's revenue by a few
per cent, not by the large margins the hunch feared; M5 says whether even that is warranted.

## P5.2 review (Fable, 2026-11-29)

Built by an opus agent in four new files, reviewed and merged: `public/backtest-calc.js` (pure:
the horizon window, a rule's price from the saved figures, price held, the window's sell-side
volume mirroring calcDemand's split, quantity, demand, relist and filter scores, the summary and
its text tables) and `scripts/backtest.js` (reads runs, stored raw history and the ledgers; fetches
missing history through the ESI client, raw first, four at a time, stopping on a pause or five
failures; writes only that raw history, the client's bookkeeping and `--out`). Sensible judgement
calls accepted: capMax sells at min(listing, max cap) since the page never prices above the
listing; a window counts as over, and a stored answer as covering it, from noon UTC after its last
day (ESI publishes a day's row at downtime); filters score only runs with saved predictions; a
no-trades window counts as "not cleared". Not built: re-estimating quantity under the old rule from
the saved context (runs after M2 carry the share model's figures, runs before it the old ones, so
the quantity table compares by run date). On this Mac: `no runs since 2026-10-01 in …/data`, exit
2, nothing written. 659 tests (639 before).
