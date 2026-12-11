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
