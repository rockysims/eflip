# The spike cap shows in tooltips, not a mark

- Situation: the export page now counts a type's biggest history day, and its biggest observed fill, at most 3× the next-biggest (plan decision 19), so a quantity, daily profit or days to clear can be lower than the raw volumes suggest. The page has to say when that happened without crowding the table: the observed-share mark (dotted underline and "demand 80% observed") already sits on those cells.
- Proposed: two ways to show it: (a) a visible marker on the cell of a row where a day was cut, or (b) words in the existing tooltips only, naming the day and the cut, with no new mark on the cell.
- Chosen: (b). The tooltips of quantity, daily profit and days to clear end with the cut: "biggest day 2026-11-18: 75,455 units in 12 trades, counted as 900 (3× the next-biggest day)" and, for the book log, "biggest observed fill 300 units (11-19 14:00–15:00 UTC), counted as 15". The quantity and daily profit column helps say the rule in one sentence. No new cell mark, colour or icon.
- Why: "tooltips only" (owner, 2026-12-10, question 2 of the plan's second round, taking the proposed default); the table already carries the dotted underline for observed figures, and a cut day is an explanation of a figure, not a state the reader must act on.
- Pattern: none
- Status: ruling
