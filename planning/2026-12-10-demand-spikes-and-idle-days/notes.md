# Demand spikes and "days idle" — discovery notes

Repo `eflip`, plan folder `planning/2026-12-10-demand-spikes-and-idle-days/`. Branch
`claude/purchase-spikes-idle-days-9ae2c5`, fast-forwarded onto `feature/export-rework` (2a777d4) on
2026-12-10 before any reading. The live data is on Rocky's other computer; the figures below come
from this Mac's raw store (worktree inventory-ui-updates-0ad212, 332 Domain types with history,
newest file per type, the last 30 days of each).

## Rocky's ask (2026-12-10)

"I've noticed some items looking good on the review but when I check in game its because there was
one anomalously big purchase(s) spike (and one giant sale anomaly is not indicative of further
sales). Also I'm considering going back to days idle instead of avg days idle (which would become
info only since days idle would take its place in the formulas again)."

## 1. Where one big day enters the figures today

- **The history demand model** (`public/estimate.js` `calcDemand`): the recency-weighted mean of
  each profitable day's sell-side volume over the last 30 days, half-life 30 days. The weights sum
  to about 21.3, so one day of V units adds V/22 (yesterday) to V/43 (30 days ago) units a day, and
  stays in the figure for the whole window, fading to half. A type that sells 5 a day with one
  1,000-unit day shows 28–51 a day: the cap, the quantity and the daily profit go up 5–10×.
- **The observed demand** (`public/market-stats.js` `fillsPerDay`): volume drops of orders present
  in two consecutive samples, per covered day, over max(days to clear, 3) days. One partial fill of
  300 units in a 3-day window is 100 a day. Blended by the volume coverage fraction.
- **The sell price**: a spike day's capped high is one of the last 5 profitable days' highs behind
  the recent-trade cap. Already bounded (each high is capped against one-day price spikes). Not the
  complaint.
- "Sold before" is Rocky's own trades and is not affected.

## 2. How common it is (this Mac's store)

| the type's biggest day in the last 30 days | share of 332 types |
|---|---|
| ≥ 4× the mean of the other days | 45 % |
| ≥ 8× the mean of the other days | 20 % |
| ≥ 30 % of the 30-day volume | 12 % |
| ≥ 50 % of the 30-day volume | 4 % |
| ≥ 4× the others AND its trade size (volume ÷ order_count) ≥ 5× the type's median trade size | 31 % |
| ≥ 4× the others AND an ordinary trade size (many small trades, a broad day) | 2 % |

So the pattern is common, and almost always a few big trades rather than a busy day. Worst cases:
type 263, one day 75,455 of 93,546 units (81 %) in 12 trades (median trade 31 units); type 3812,
1.16M of 1.64M units in 67 trades; type 606, 1,455 of 1,635 units in 1,455 one-unit trades (a
broad day, but still one day that says nothing about tomorrow).

Script: a scratch `node` pass over `data/raw/public/markets-10000043-history-type-id-*` (not kept;
plain 30-day sums stand in for the weighted mean).

## 3. Candidate rules, measured

Each caps a day's volume before the weighting; two big days both stay (a repeated pattern is
demand, one day is not).

| rule | types touched | types whose 30-day volume drops > 30 % | 10th-percentile kept share |
|---|---|---|---|
| A2: a day counts at most 2× the next-biggest day | 22 % | 4 % | 0.89 |
| **A3: a day counts at most 3× the next-biggest day** | 12 % | 3 % | 0.98 |
| B: at most 5× the mean of the other days | 36 % | 7 % | 0.77 |
| C: at most 3 × typical trade size × order_count | 58 % | 16 % | 0.62 |

C looked tempting (it names the "one big buyer" day exactly) but the median trade is 1 unit for
most types, so it clips every multi-unit day. B leans on the zero days, so a type that sells 20
every fourth day gets clipped. A is surgical: on the worst twelve types it keeps 13–79 % of the
volume under K = 2 and 15–96 % under K = 3, and leaves 78–88 % of types untouched.

A median instead of a mean is out: most days are zero for most types, so a median would gut
legitimately lumpy demand (a buyer who takes 10 every few days).

Proposed: A with `SPIKE_CAP_MULTIPLE = 3` (config), the backtest's demand ratio (market volume ÷
predicted demand, already a block of `scripts/backtest.js`) to choose between 2 and 3.

## 4. "Days idle" and "avg days idle": what is in the formulas today

Neither column is in a formula. "Days idle" (time since the newest destination sell order was
touched) left the formulas on 2026-11-25 when the "seller updated too recently" filter was removed
at Rocky's ask (the list flickered as sellers re-priced; docs/ui-decisions/2026-11-25--status--no-
seller-updated-too-recently-filter.md). "Avg days idle" arrived display-only, never blended.

What the rivals figure (which sets the share, the quantity and the relists) does use:

- `rivalsModel`: every destination sell order's own idle days, `0.75^idleDays × proximity`. That is
  the days-idle idea, per order and continuous: a seller who just moved counts 1, one idle 10 days
  counts 0.06. Available for every type, no book-log coverage needed.
- `rivalsObserved`: the book log's undercuts per day ÷ `REPRICES_PER_RIVAL_PER_DAY` (1, untuned),
  blended in by the events coverage `fE`. The undercuts come from the same re-price events behind
  "avg days idle" (avg days idle = covered days ÷ re-prices), so avg days idle is in the formulas
  only in spirit, through its sibling rate.

So "days idle back in the formulas" can mean three different things:

(a) The old filter back (hide, or colour red, when the in-band seller moved within 1–30 h). It
    brings back the flicker it was removed for. A red cell that hides nothing is possible.
(b) Drop the observed rivals blend: rivals = the per-order recency model alone; undercuts/day and
    avg days idle become information. One config switch; the observed information is lost.
(c) Fix the likely fault in the observed term: it counts EVENTS, not SELLERS. One active seller who
    re-prices four times a day reads as 4 rivals, share 1/5 instead of 1/2, so the quantity and the
    daily profit are cut 2.5× too far. The per-order model can never count one order as more than
    1. The M2 review (2026-11-29) hit the same thing once (events over the horizon read as ten
    rivals) and fixed it by assuming one re-price a day per rival. The book log knows every order's
    path, so the observed rivals can be a seller count in the model's own unit: the distinct in-band
    orders that re-priced, or arrived below the best, in the covered part of the window. That is
    robust to how often a seller re-prices and to hourly undersampling (an order that moved shows at
    least once).

Proposed: (c), with an `OBSERVED_RIVALS` config (`'sellers'` default, `'off'` for (b)) so the two
can be compared on the live machine; "avg days idle" stays as it is (information). The backtest's
relist and quantity scoring decides. A later step could also read the re-prices per rival per day
off the same paths (re-prices ÷ (sellers × covered days)) and blend `expectedRelists`.

Open: what Rocky saw that prompted the idea (rows whose rivals looked too high against the sellers
he sees in game would confirm (c); rows that jumped when coverage changed would point at the blend
weight instead).

## 5. Raw-first

The report keeps the uncapped demand and the spike facts (date, volume, order_count, what it was
counted as), the tooltip says them, and the saved run carries them, so the backtest can score the
capped and the uncapped figure side by side and the live machine's runs decide K.

## 6. Rocky's answers (2026-12-10, second round)

- Q1 K = 3, Q2 tooltips only: as proposed.
- Q3: cap the observed fills too.
- Q4, on §4 (c): "I think one fifth share is actually correct because time on top is what matters so
  an opposing seller willing to update 4 times as often is 4 times the competition." So (c) is
  dropped: observed rivals keep counting re-prices, not sellers. See §7.
- Q5: not rows with too many rivals; "a considerably slower turnover rate for a lot of my recent
  batches since the recent relaxing of some restrictions (to get a wider selection of candidates)".
  The relaxations: the "seller updated too recently" filter gone (2026-11-25); "too much
  competition" gone, the active-days minimum 0.2 → 0.1, no destination sellers no longer a reject,
  Fuzzwork rejects re-tested (2026-11-29). The backtest's `old` / `plan` filter variants score
  exactly this difference, and its demand ratio says whether the demand (spikes) or the share
  (competition) is the over-estimate: run it on the live machine (`--since 2026-11-29`) before
  choosing which lever to pull hardest.
- Q6: retire `feature/export-rework`; master becomes the branch we work from. Checked 2026-12-10:
  origin/master is wholly inside feature/export-rework (113 commits ahead, 0 behind; the courier
  batch branch is merged; local = origin). The rule "main only receives merges from PRs on GitHub"
  stands, so the move is one PR, feature/export-rework → master, merged by Rocky on GitHub.
- "Don't start implementation quite yet."

## 7. Time on top: the share model Rocky states, and where "days idle" fits

Rocky's rule: competition is proportional to how often a rival re-prices, because what matters is
the fraction of the time our order is on top. Written out:

    share = our re-price rate ÷ (our re-price rate + Σ rivals' re-price rates)

with each rival's rate scaled by proximity as today. The observed term already is this model:
`rivals = undercutsPerDay ÷ REPRICES_PER_RIVAL_PER_DAY` with the constant 1 means "our rate is one
a day", and `share = 1 ÷ (1 + rivals)` is the formula above. So the book log side honours the
argument and keeps counting events. "Avg days idle" is the inverse of the observed re-price rate
(covered days ÷ re-prices), so it is in the formulas already, through its sibling; it stays a column
of information.

The side that does NOT see frequency is the per-order model (`rivalWeight = 0.75^idleDays ×
proximity`): a seller touched 3 h ago weighs 0.97 and one touched 12 h ago 0.87, both "about one
rival", where by time on top they are about 4 a day and 1 a day, four to one. This is the place
where "days idle takes its place in the formulas" means something concrete: each order's idle time
is a one-shot reading of its owner's re-price rate. A seller who re-prices regularly r times a day
is caught, at a random moment, an average 1 ÷ (2r) days after the last move, so

    rate ≈ 1 ÷ (2 × idleDays)            (capped: RIVAL_RATE_CAP, say 12 a day; idle under 1 h reads as 1 h)
    rivalWeight = proximity × rate ÷ OUR_REPRICES_PER_DAY

The model and the observed term are then in the same unit (re-prices a day) and the blend compares
like with like. A seller idle 10 days reads 0.05 a day, nearly nothing, as today; one idle 12 h
reads 1, as today; one idle 3 h reads 4 where today it reads 0.97. Caveats: one reading per order is
noisy, so the cap and the floor matter, and `OUR_REPRICES_PER_DAY` (Rocky's own cadence; 1 today,
implicit) becomes an explicit run constant that `expectedRelists` should share. To confirm with
Rocky before it is planned in detail: is this the "days idle in the formulas" he means, and how often
does he actually re-price (once a day, or several times)?

## 8. Rocky's answers (2026-12-10, third round)

- Q1 (§7, the rate-from-idle-time weight, scored against today's decay rule first): recommended, so
  yes.
- Q2 his cadence: "Lets say twice a day". `OUR_REPRICES_PER_DAY = 2`.
- Q3: the paste was `scripts/sync.js --region-book-report` and `--storage-report` from 2026-11-26
  (region book healthy: 11 snapshots in 12 h, 4 partial; storage 7 % of 1 GB), not
  `node scripts/backtest.js --since 2026-11-29`. The backtest read is still pending.
- Q4: Rocky merged feature/export-rework into master himself; origin/master is 2a777d4, the same
  tip (a fast-forward). M0's code side is done; his live checkout still showed
  `(feature/export-rework)` in the paste, so the live machine still has to switch to master.
- "Still not quite ready to start implementation."

What twice a day does to the model (§7): share = 2 ÷ (2 + R) where R is the rivals' summed
re-price rate a day (proximity-scaled). A rival at 1 a day gives 2/3 (today 1/2); at 4 a day 1/3
(today 1/5). Raising our rate from the implicit 1 to 2 raises EVERY share, so quantities go up,
which is the opposite of the slower turnover Rocky reports; the rate reading of active sellers
(4 a day for a seller touched 3 h ago, where today reads 0.97) pulls the other way. Which wins is
an empirical question, hence M3's "score before it replaces". Relists: we answer an undercut at our
next check, so over H days expected relists = H × 2 × (1 − e^(−R/2)), which is ≈ R × H (today's
form) when R is small and never above 2 × H.

## 9. First backtest run (2026-12-11 02:18 UTC, live machine)

36 runs since 2026-11-29, 175 copied rows, none without context, 0 scored: every window was still
open (a run scores from noon UTC the day after its window's last day; the earliest windows end
2026-12-10). Scorable: 3 runs after 2026-12-11 12:00 UTC, 17 after 2026-12-13 12:00, all 36 after
2026-12-16 12:00. Rerun then; M3's first read waits for it.

## 10. Start (2026-12-11)

Rocky: "Actually lets stick with the assumption I update once a day" (`OUR_REPRICES_PER_DAY = 1`:
share = 1 ÷ (1 + R), rivals = R, as today's form); the backtest waits for the 16th; the live machine
is on master; "Go ahead with implementation when ready." Branch claude/purchase-spikes-idle-days-9ae2c5,
from master 2a777d4; goes to master by its own PR.

## 11. Implementation notes (2026-12-11)

- Wave 1 (2cee2ac): the spec's cap had a hole the fills agent found: with every other pair (or day)
  at zero, a lone fill was cut to 3 × 0 = 0. Fixed in both caps: the runner-up reads as at least one
  unit, so the cap is never below K units. A lone 3 stands, a lone 300 counts 3.
- Wave 2 (3adbb61): P1.2 and M2. Smoke test on the export page (scratchpad data copy, port 5003,
  region book off): the run finished (7,671 reports, 639 rows); 20 of the 160 rendered rows named a
  capped day in the quantity tooltip, e.g. "biggest day 2026-11-20: 99,032 units in 6 trades, counted
  as 77,427 (3× the next-biggest day)". fillSpike words are unit-tested only (no coverage locally).
- Beyond the brief, kept: `observedFractionVolume` is now saved on prediction entries (the backtest's
  uncapped blend needs fV; raw-first).
- Known edge: a prediction entry grew from ~575 to ~710 bytes, so a maximal 6,000-prediction run
  measures 4.3 MB against `RUNS_MAX_BYTES` 5 MiB. Real tables are hundreds to low thousands of rows.
  If a 413 ever shows, lower `MAX_PREDICTIONS` or raise the limit; not changed today.
- M2's agent on the one-shot rate reading (now a comment above `rivalWeight`): a true once-a-day
  seller reads ≈ 2.1 a day on average under cap 12 / floor 1 h (a 2 h floor or a cap near 6 halves
  that); an irregular seller reads low (median ≈ 0.72 × its rate); 'rate' and 'decay' cross at ≈ 14 h
  and ≈ 9.6 days, so for sellers idle 1–9 days 'rate' reads LOWER (2 days: 0.25 vs 0.56) and raises
  quantities, against Rocky's slower-turnover report; beyond 9.6 days the 1/idle tail never reaches
  the noise cutoff, hence `RIVAL_MAX_IDLE_DAYS = 30`. On the base fixture (two sellers idle 2 days)
  'rate' gives 0.51 rivals / 33 units where 'decay' gives 1.13 / 23. M3 decides.
- Wave 3: the backtest re-estimates every copied row with context under both rules and prints a
  "re-estimate check" header (how many reproduce the saved recommendation under 'decay'); whether
  real rows reproduce is unverified on this Mac (no saved runs here): read that line first on the
  live machine. The new metric lines sit after the existing seven (test indexes), not interleaved.

## 12. Rocky's report (2026-12-17): a 3,000-unit day still recommends 2,649

"one recent day with around 3000 sales and a history of much smaller, fairly regular sales before
but only around 50 units per day, and yet the recommended amount to export is around 2649. Does the
single day spike get kept in full because the other 4 days around it ... have 0 sales? Also, if
configured for 5 days, does that mean only 5 days of history is considered?"

Facts on 2026-12-17: PR #1 is open, master is still 2a777d4, so the live machine has NO cap yet.
With the PR as it stands:

- History side (30 days considered, half-life 30): the 3,000 day is compared with the next-biggest
  of the 30 days (≈ 50), counted as 150. The 30-day model would read ≈ 55/day. Fine.
- Observed side: the book log's fills over max(days to clear, 3) = 5 days. The 3,000 units sold
  across one day of hourly samples, so no single sample PAIR dwarfs the next (each ≈ 125 units):
  the per-pair cap does not bite. fillsPerDay ≈ 3,000 ÷ 5 + 50 ≈ 650. With the region book on the
  log covers the whole window, fV ≈ 1, so the blend is ≈ 100 % observed and the 30-day model (and
  its cap) is displaced. 650 × share ≈ 0.8 × 5 days ≈ 2,600. That is the 2,649.

So: Q1, the history cap does not depend on the neighbouring days (it compares against the best
other day in 30), but the observed fills do, and that side carried the day in full. Q2: the history
model reads 30 days; the observed demand reads max(days to clear, 3) days, and with full coverage
it replaces the model, so in effect yes, the demand was the last 5 days of fills (decision 4 of
2026-11-25, which blends by covered share of that window). The fills cap per sample pair (P1.1b)
was the wrong grain: a spree spans many pairs.

Fix: M4 below. One rule on both sides, in days: a day counts at most K × the next-biggest day,
the observed days read against the history model's day as the floor of the runner-up; and the
observed DEMAND window becomes 14 days (events, i.e. avg days idle and rivals, keep max(days to
clear, 3)), so a 5-day horizon no longer means 5 days of demand evidence.

## 13. 30 days, not 14 (2026-12-17); the example grounded

Rocky: "how about 30 days? why 14?" The 14 was caution about book-log retention, and the README's
measured figure refutes it: the logs grow about 0.2 MB an hour, so the 45 % share of a 1 GB budget
holds about three months. 30 it is, the same span as the history model's DAYS_CONSIDERED, and with
the same recency weighting (half-life 30 days) on the observed days so a flat 30-day mean does not
lag a change in demand. fV becomes covered days ÷ 30, so short coverage leans on the model by itself.
A volume window of 30 days of hourly samples is ~720 samples a type per request: P4.1 measures the
cost of /api/market-stats on a full table and says if it needs a cache.

Enduring Electronics (41269), Domain history fetched 2026-12-17: 2026-12-15 sold 3,000 units in
2 trades at 99,860 ISK; the runner-up of the last 30 days is 157 (a buy-order-fill day at 1,501)
and the sell-side days (17,890–100,000 ISK) are 133, 61, 65 and 96 units; median day 42. PR #1
merged and live 2026-12-17: the history side now counts the day as 3 × the sell-side runner-up
(≈ 400), and the observed side (3,000 inside the 5-day window, full coverage) still carries it:
the case M4 fixes. Test fixture for P4.2.

Smoke test 2026-12-17 (scratchpad copy of this Mac's data, region book off, port 5003): run finished,
7,765 reports, 638 rows; three rendered rows named a cut observed day, the help names 30 days, console
errors only the page's cache-miss 404s. A split day reads fractional units (3.634), so the tooltip rounds
them. P4.1's timing: 358 logs at a 30-day window compute in ~14 ms, so no cache.

## 14. The backtest read (M3), 2026-12-18 04:38 UTC on the live machine

62 runs since 2026-11-29, 40 scored, 188 copied rows with realized sales. What it says:

- **'rate' vs 'decay'.** Re-estimated from the saved context, 'rate' recommends slightly MORE than
  'decay' (sold ÷ recommended median 0.44 vs 0.50, same p75 0.67) and predicts the same share
  (median 0.83 both; p25 0.68 vs 0.66). Rocky's report is slower turnover, so 'rate' moves the wrong
  way, as the M2 noise analysis predicted for sellers idle 1–9 days. Decision: 'decay' stays live;
  the 'rate' switch stays in the code for a later look, not as a candidate on this evidence.
- **The share is the gap.** Predicted share 0.83 median (mean 0.79); realized 0.27 (mean 0.43).
  Relists realized 0.017 of the sell price per unit (mean 0.040) against 0.012 predicted (mean 0.017).
  Both say the same thing: more competition than the per-order model reads. Caveat: realized share is
  sold ÷ the market's sell-side volume with sold-out rows included, and 86 of 188 rows sold out, so on
  those the realized share is bounded by what he had, not by rivals. The split (rows that sold out vs
  rows that did not) is not in the report yet; it is the next backtest line to add before any model
  change is sized from this.
- **K cannot be read yet.** "market volume ÷ predicted demand, uncapped" has n = 0: the scored runs
  were saved before the cap fields existed (PR #1 live 2026-12-17). The capped line reads median
  1.36 (p25 0.44, p75 4.33): the market sold more than the model's demand at the median, so the cap
  is not starving the recommendation overall. Runs from 2026-12-17 on carry the fields; the first
  are scorable 2026-12-22 noon UTC, all 22 open ones by 2026-12-23 noon.
- **Re-estimate check:** 142 of 188 reproduce the saved recommendation under 'decay', 159 within 1
  unit. The misses run lower (62572: saved 3742, re-estimated 2772), consistent with the re-estimate
  applying the spike cap the saved run did not have; one runs slightly higher (5555 vs 5578), cause
  not traced. The check should re-estimate with the saved run's own cap state (none before 12-17) to
  be exact; and the re-estimated means (210.9) are swamped by a row whose re-estimate recommends ~0,
  so those lines want a guard (recommended ≥ 1).
- **Prices:** capMean (live) held in 73 % of copied rows, capMax 55 %, capList 45 %. Realized ÷
  predicted profit per unit 0.95 median. The price side is fine.
- **Quantity:** sold ÷ bought 0.67 median, 46 % sold out; sold ÷ recommended 0.50.

## 15. Reading the share (2026-12-18), and volume by price

Rocky: "I think that might be a key insight. Let's think about how to split those (and help me build a
better mental model)." And: when he reads a history he stratifies volume into price buckets; 100 a day
at 10M for a few days then 10 a day at 30M averaged together loses the meaning.

### The share, decomposed

Predicted share is time on top: ours ÷ (ours + rivals' re-price rates), applied to the whole horizon.
Realized share in the backtest is units sold ÷ the market's sell-side volume over the window, on every
copied row. The two differ for three separable reasons, and only the third is the rivals model's error:

1. **Not listed yet.** The window starts on the copy day; the haul reaches Amarr a day or two later
   and is listed after that. Those days are zero share by construction. A five-day window with two
   unlisted days scales the realized share by 0.6 whatever the competition.
2. **Sold out.** After the last unit goes the share is zero again, and that is success, not
   competition. On a sold-out row the realized share is bounded by quantity ÷ market volume: with the
   recommendation Q = demand × share × H and the market selling V ≈ demand × H, it reads ≈ predicted
   share × (predicted ÷ actual demand), so a market that sold 1.36× the model (the report's median)
   drags it to ≈ 0.6 even if the competition model were exact. A sold-out row is a lower bound.
3. **On top less than modelled** while listed with stock. This is the competition gap, measured only
   on listed-with-stock days: sold on those days ÷ the market's sell-side volume on those days.

So the split is not "sold out vs not" but a decomposition of each window's days into unlisted, listed
with stock, and after sold out; "share while listed" is the number to compare with the predicted
share. The ledger has what it takes (order-log.json, orders-history.json per seller: when each sell
order appeared and its state), and the backtest already fetches daily history, so the per-day market
volume is there. Added to the backtest 2026-12-18 with the plain sold-out split beside it (the plain
split is cheap and shows how much the bound bites). Expected shape of the result: the share while
listed sits between 0.27 and 0.83; how far below 0.83 is the rivals model's error, and the unlisted
days tell whether the horizon should start at listing rather than at the copy.

### Volume by price

What the history model does already: a day counts only when selling at that day's (capped) high is
profitable at our costs (a day-level price gate), and of a counted day only the high-side fraction
counts, highFrac = (average − low) ÷ (high − low), i.e. how much of the day's volume traded near the
high. Rocky's example (one day: 100 units at 10M and 10 at 30M, so average ≈ 11.8M) reads highFrac
≈ 0.09 → 10 units at the high: the stratification he does by eye, inferred from ESI's avg/high/low.
Across days: at a sell price of 30M the 10M days are unprofitable and fall out (demand 10/day); at
10M every day counts, and the 30M days' 10 units would also have sold at 10M (demand ≈ 85/day, a
little low). At 20M only the 30M days count (10/day), conservative. The history side is a step
demand curve at day grain, and the step is in the right direction.

The gap is the observed side. Since M4 the book log's fills over 30 days dominate the demand at full
coverage, and a fill counts whatever the filled order's price: 100 units filled off a 10M order say
nothing about demand at 30M. Fix shape: market-stats records the fills' prices (fillsByDay gains the
units by price band, or per fill {price, units}, raw-first), and the estimate counts towards the
observed demand only fills on orders priced at or above our sell price × (1 − tolerance), the same
gate the history has. A tooltip line would show the curve: "fills by price, 30 days: ≥ 30M 10/day ·
10–30M 90/day". That is also Rocky's mental model made visible. Decide the gate after seeing the
curve on real rows (the data first, the formula second). Not started; Rocky to say.
