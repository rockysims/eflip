# Active days default minimum is 0.1

- Situation: the "active days" column's min/max filter was seeded with a minimum of 0.2, which hides every item that sold profitably on fewer than 6 of the last 30 days. The daily profit column already prices a slow item, so the hide cut some candidates the owner would look at.
- Proposed: drop the default minimum.
- Chosen: the default minimum is 0.1 and the filter stays. A profile seeded with the old 0.2 is moved to 0.1 once (a versioned re-seed, `colFiltersSeedVersion` 2); a minimum the owner changed or cleared is left as they set it. The column's help says "the default min is 0.1".
- Why: "drop to 0.1 but keep it" (owner's words, 2026-11-29).
- Pattern: none
- Status: ruling
