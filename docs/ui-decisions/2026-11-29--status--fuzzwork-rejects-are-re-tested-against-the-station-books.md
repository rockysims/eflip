# Fuzzwork rejects are re-tested against the station books

- Situation: triage decided which types get a report from Fuzzwork's regional minimum prices alone. A region's cheapest listing can sit in another system, so types whose spread between the two stations clears the min ROI were rejected before the page had looked at a station order.
- Proposed: triage on the station books only (drop the Fuzzwork pass).
- Chosen: Fuzzwork stays the first pass, so rows stream in before the order books have loaded. Once the Fuzzwork triage and both station books are done, the types it rejected for a missing destination price, a negative spread or a slim margin are tested again, in memory, with the cheapest sell order at each station: a destination price of at least the start price times min ROI gets a report like any other row (nothing marks it). A type with no Fuzzwork source price, or no sell order at the start station, stays rejected. A type with start sellers and no destination sellers is counted now ("station re-check: +N margin, M no destination sellers" on the progress line, and one console line at the run's end) and is reported by the next phase of the export filtering strategy (P3.2), which may gate it on the count.
- Why: the owner accepted the plan's default for this on 2026-11-29 (every default of the export filtering strategy accepted); no other reason given.
- Pattern: none
- Status: ruling
