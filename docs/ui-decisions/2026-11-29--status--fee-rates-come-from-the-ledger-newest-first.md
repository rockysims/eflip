# Fee rates come from the ledger, newest first

- Situation: the estimate charged a fixed 8 % sales tax and 2.4 % listing fee on every sale, while the owner's ledger shows what is really paid (the sales tax implied by Grant's paired sales has a median of 3.75 %), so revenue per item and ROI were understated and a true 1.5x showed as 1.43x.
- Proposed: read the rates from the ledger instead of assuming them.
- Chosen: the rates are the newest paired rows of the linked character who last sold at the destination: the sales tax of the newest sale paired with its tax row, the listing fee of the newest sell order's first fee over its price at listing x volume. The page reads them once when Run is pressed and the report header names them with whose they are and when they were paid ("fees 3.75 % tax + 2.4 % listing (Grant, paid 2026-11-27)"); its tooltip says which rows. With no pair in the ledger, or when the server cannot be asked, the estimate's defaults (8 %, 2.4 %) stand and the header says so ("defaults: no ledger"). The run's rates are used for every row (re-estimates for a factor, live refreshes, search lookups), shown in the revenue/item, ROI and order revenue helps and tooltips, and saved with the run.
- Why: "its the most recent rate that should be used (not the average)" (owner's words, 2026-11-29).
- Pattern: none
- Status: ruling
