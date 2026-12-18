// Pure scoring for scripts/backtest.js (planning/2026-11-29-export-filtering-strategy, M5 P5.2): the export
// page's saved predictions against what the destination market did over the horizon after the copy (ESI region
// history) and against the owner's realized sales (which the script works out with results-calc.js). No I/O, no
// clock: the script reads the runs, the history and the ledgers and hands them in, so every figure here is
// unit tested (test/backtest-calc.test.js).
//
// Every price a saved run holds is in millions (estimate.js milsNum: truncated to about three significant
// digits); history is in ISK. A rule's price is converted here, so a high within that truncation of the price
// counts as reaching it.
//
// Browser: <script src="backtest-calc.js"></script> defines `window.backtestCalc` (no page loads it yet).
// Node:    const backtestCalc = require('./public/backtest-calc.js');
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.backtestCalc = factory();
})(typeof self !== 'undefined' ? self : this, () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const MIL = 1e6;

	// The sell price rules scored (plan decision 6: M5 chooses the cap). Each sells at most at the listing price
	// (the cheapest destination listing - 0.01), as the page does: the rule only chooses the cap above which it
	// will not price. capMean is today's rule (the mean of the last horizon's profitable days' capped highs),
	// capMax the max of those same highs, capList no cap at all.
	const RULES = Object.freeze(['capMean', 'capMax', 'capList']);
	// Which predictions a price figure is over: every row of the table, the rows the estimate did not filter
	// (the page's column filters are not saved, so "shown" can include rows a column filter hid), the copied ones.
	const SUBSETS = Object.freeze(['all', 'shown', 'copied']);
	// The filter rule sets scored:
	//   saved  what the estimate filtered at the copy (the run's filteredReason, as it stood then);
	//   plan   the plan's rules, as the page runs now: the estimate's own reasons without the old "too much
	//          competition" (a run saved before M2 still carries it), and the active days column's default
	//          minimum of 0.1 (plan decision 4);
	//   old    the rules before the plan: any saved reason, the old "too much competition" heuristic worked out
	//          on the saved figures, and the old active days minimum of 0.2. On a run saved after M1/M2 the
	//          figures under it (fees, rivals) are the new ones, so this is the old rule on today's numbers.
	const FILTER_VARIANTS = Object.freeze(['saved', 'plan', 'old']);
	const VERDICTS = Object.freeze(['rejected-missed', 'rejected-right', 'accepted-right', 'accepted-wrong']);
	const PLAN_ACTIVE_DAYS_MIN = 0.1;
	const OLD_ACTIVE_DAYS_MIN = 0.2;
	const OLD_COMPETITION_REASON = 'too much competition';

	const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
	const numOrNull = (v) => (isNum(v) ? v : null);
	const clamp01 = (v) => Math.min(1, Math.max(0, v));
	const avg = (list) => list.reduce((sum, v) => sum + v, 0) / list.length;
	const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

	// The UTC days the horizon covers: from the day after the copy through `horizonDays` days, as ESI history
	// dates ("YYYY-MM-DD"). Also the copy's time and the window's end (the first moment after its last day), in ms,
	// for the ledger's sales and for the script's "has this window ended" test. null for a bad stamp or horizon.
	const horizonWindow = (copiedAt, horizonDays) => {
		const copiedMs = Date.parse(copiedAt);
		if (!Number.isFinite(copiedMs) || !Number.isInteger(horizonDays) || horizonDays < 1) return null;
		const copyDayMs = Math.floor(copiedMs / DAY_MS) * DAY_MS;
		const startMs = copyDayMs + DAY_MS;
		const endMs = copyDayMs + (horizonDays + 1) * DAY_MS;
		return { from: utcDate(startMs), to: utcDate(endMs - DAY_MS), days: horizonDays, copiedMs, startMs, endMs };
	};

	// The history rows dated inside the window (ESI leaves out a day without trades, so these are the days that
	// had any), oldest first.
	const daysInWindow = (historyDays, window) => (Array.isArray(historyDays) && window ? historyDays : [])
		.filter(day => day && typeof day.date === 'string' && day.date >= window.from && day.date <= window.to && isNum(day.highest))
		.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

	// A rule's sell price for one prediction, in millions, or null when the run did not save what it needs.
	// capMean is the saved sell price itself (the lower of the listing price and the mean cap). capMax and capList
	// read the M4 fields, which runs saved before M4 lack. The factor-1 recommendation holds the sell price; a copied
	// row also has it flat (it does not depend on the quantity), which is what a run from before the recommendation
	// was saved offers.
	const rulePriceMil = (prediction, rule) => {
		if (!prediction || typeof prediction !== 'object') return null;
		const rec = prediction.recommendation && typeof prediction.recommendation === 'object' ? prediction.recommendation : {};
		const listing = numOrNull(prediction.listPriceMil);
		let price = null;
		if (rule === 'capMean') price = isNum(rec.sellPriceMil) ? rec.sellPriceMil : numOrNull(prediction.sellPriceMil);
		else if (rule === 'capMax') {
			const cap = numOrNull(prediction.recentTradeCapMaxMil);
			price = cap === null ? null : listing === null ? cap : Math.min(listing, cap);
		} else if (rule === 'capList') price = listing;
		return price !== null && price > 0 ? price : null;
	};

	// Whether the window's highest daily trade price reached a rule's sell price: {rulePrice, maxHigh (both ISK),
	// held, ratio: maxHigh / rulePrice}, or null when the rule has no price for the row or the window had no trades.
	// History's `highest` is the day's top trade on either side of the book; a thin market's top is a sell-side fill
	// whenever one happened, which is the question.
	const priceHeld = (prediction, historyDays, window, rule) => {
		const priceMil = rulePriceMil(prediction, rule);
		if (priceMil === null) return null;
		const days = daysInWindow(historyDays, window);
		if (days.length === 0) return null;
		const rulePrice = priceMil * MIL;
		const maxHigh = Math.max(...days.map(day => day.highest));
		return { rulePrice, maxHigh, held: maxHigh >= rulePrice, ratio: maxHigh / rulePrice };
	};

	// The sell-side volume the destination traded over the window, and the days with trades. Each day's volume is
	// split by where the average sits between the low and the high: highFrac = (average - lowest) / (highest -
	// lowest) of it went at the high end, the sell side. A day traded at one price is all sell side when that price
	// is at or above the window's middle (the mean of its days' (highest + lowest) / 2), else all buy side. This
	// mirrors estimate.js calcDemand's split (copied, so this module stays self-contained); calcDemand's day filters
	// (buy-order-fill days, unprofitable days, spikes) are left out: this is what the market did, not what we could
	// have sold.
	const sellSideByDay = (historyDays, window) => {
		const days = daysInWindow(historyDays, window)
			.filter(day => isNum(day.volume) && day.volume > 0 && isNum(day.average) && isNum(day.lowest));
		const byDate = new Map();
		if (days.length === 0) return { byDate, tradeDays: 0 };
		const middle = avg(days.map(day => (day.highest + day.lowest) / 2));
		for (const day of days) {
			const highFrac = day.highest === day.lowest
				? (day.highest >= middle ? 1 : 0)
				: clamp01((day.average - day.lowest) / (day.highest - day.lowest));
			byDate.set(day.date, highFrac * day.volume);
		}
		return { byDate, tradeDays: days.length };
	};
	const windowVolume = (historyDays, window) => {
		const span = window && Number.isInteger(window.days) ? window.days : null;
		const { byDate, tradeDays } = sellSideByDay(historyDays, window);
		let volume = 0;
		for (const part of byDate.values()) volume += part;
		return { volume, tradeDays, days: span };
	};

	// The market's sell-side volume over the window against the demand the prediction expected over it (daily
	// demand x the window's days): a check on the demand model under the share. null without either.
	const demandScore = (prediction, volume, days) => {
		const rec = prediction && prediction.recommendation && typeof prediction.recommendation === 'object' ? prediction.recommendation : {};
		const daily = isNum(rec.dailyDemand) ? rec.dailyDemand : numOrNull(prediction && prediction.dailyDemand);
		if (daily === null || daily <= 0 || !volume || !isNum(volume.volume) || !(days > 0)) return null;
		return volume.volume / (daily * days);
	};

	// The same ratio for the demand the spike cap did not cut: the market's volume against the uncapped blend of the
	// prediction's two uncapped figures, formed the way estimate.js blends the capped ones:
	//   fV x dailyDemandObservedUncapped + (1 - fV) x dailyDemandModelUncapped,   fV = observedFractionVolume
	// falling back to the model figure when the observed one is null (nothing observed, fV is 0 then). The figures sit
	// in the recommendation (the prediction fields), fV beside it on the prediction entry or the copied row. null for
	// a run saved before the cap (no uncapped figure), and as demandScore for a missing volume or a zero demand.
	const demandScoreUncapped = (prediction, volume, days) => {
		const rec = prediction && prediction.recommendation && typeof prediction.recommendation === 'object' ? prediction.recommendation : {};
		const pick = (key) => (isNum(rec[key]) ? rec[key] : numOrNull(prediction && prediction[key]));
		const model = pick('dailyDemandModelUncapped');
		if (model === null) return null;
		const observed = pick('dailyDemandObservedUncapped');
		const fV = numOrNull(prediction && prediction.observedFractionVolume);
		const daily = observed === null || fV === null ? model : fV * observed + (1 - fV) * model;
		if (!(daily > 0) || !volume || !isNum(volume.volume) || !(days > 0)) return null;
		return volume.volume / (daily * days);
	};

	// A copied row against what the linked characters sold of its type at the destination over the window.
	// realized: {units (sold in the window), soldOut (the bought quantity sold out by the window's end), and,
	// optional, marketVolume (windowVolume's), profitPerUnit (ISK, realized over the sales FIFO matched to a lot)}.
	// Answers {recommended, bought (the copied quantity), soldInWindow, soldOut, ratio: soldInWindow / bought}, and
	// beside them, null where a part is missing: the units against the factor-1 recommendation, our part of the
	// market's sell-side volume against the share the run predicted (1 / (1 + rivals); runs from before M2 have
	// none), and the realized profit per unit against the predicted one.
	const quantityScore = (row, realized) => {
		if (!row || !realized || !isNum(row.qty) || row.qty <= 0 || !isNum(realized.units)) return null;
		const units = realized.units;
		const recommended = isNum(row.recommended) ? row.recommended : null;
		const predictedProfit = isNum(row.profitPerItemMil) ? row.profitPerItemMil * MIL : null;
		return {
			recommended,
			bought: row.qty,
			soldInWindow: units,
			soldOut: realized.soldOut === true,
			ratio: units / row.qty,
			ratioRecommended: recommended !== null && recommended > 0 ? units / recommended : null,
			realizedShare: isNum(realized.marketVolume) && realized.marketVolume > 0 ? Math.min(1, units / realized.marketVolume) : null,
			predictedShare: numOrNull(row.share),
			profitRatio: isNum(realized.profitPerUnit) && predictedProfit !== null && predictedProfit > 0 ? realized.profitPerUnit / predictedProfit : null
		};
	};

	// The UTC days of a window as dates, oldest first.
	const windowDates = (window) => {
		const out = [];
		if (!window || !Number.isInteger(window.days)) return out;
		for (let i = 0; i < window.days; i++) out.push(utcDate(window.startMs + i * DAY_MS));
		return out;
	};

	// One copied row's window split into days it could not sell and days it could (planning/2026-12-10-demand-spikes-and-
	// idle-days, notes 15): before the first listing (nothing for sale yet, so the share is zero by construction), listed
	// with stock, and after the sold-out day (nothing left). Then the share on the listed-with-stock days alone: units sold
	// on them ÷ the market's sell-side volume on the same days (sellSideByDay, the split windowVolume uses).
	//   window         horizonWindow's
	//   sales          [{date (ISO), qty}] the type's sales at the destination in the window (the copy day included)
	//   bought         the quantity that sold out means selling (the run's own lots of the type, else the copied one)
	//   firstListedMs  when the pooled characters first had a sell order of the type there (ms), or null when the ledger
	//                  gave none; a sale proves a listing, so an earlier first sale replaces a later (or missing) listing
	//   historyDays    the destination's region history rows (ESI), or null without them
	// Answers {firstListedDay (UTC date or null), firstListedSource ('ledger' | 'first sale' | null), soldOutDay (the first
	// day the cumulative units reached `bought`, or null), listedDays (the dates counted), unlistedDays (count before the
	// first listing, all of them without one), daysAfterSoldOut (count), shareWhileListed (null without listed days, or
	// without market volume on them), unitsListed, volumeListed}. firstListedDay may precede the window (an order that was
	// already up at the copy).
	const listingScore = ({ window, sales, bought, firstListedMs, historyDays }) => {
		const dates = windowDates(window);
		const list = (Array.isArray(sales) ? sales : []).filter(sale => sale && isNum(sale.qty) && sale.qty > 0 && Number.isFinite(Date.parse(sale.date)))
			.map(sale => ({ day: utcDate(Date.parse(sale.date)), qty: sale.qty }))
			.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
		let soldOutDay = null;
		if (isNum(bought) && bought > 0) {
			let cumulative = 0;
			for (const sale of list) {
				cumulative += sale.qty;
				if (cumulative >= bought) {
					soldOutDay = sale.day;
					break;
				}
			}
		}
		const ledgerDay = isNum(firstListedMs) ? utcDate(firstListedMs) : null;
		const saleDay = list.length > 0 ? list[0].day : null;
		let firstListedDay = ledgerDay;
		let firstListedSource = ledgerDay === null ? null : 'ledger';
		if (saleDay !== null && (firstListedDay === null || saleDay < firstListedDay)) {
			firstListedDay = saleDay;
			firstListedSource = ledgerDay === null ? 'first sale' : 'ledger';
		}
		const listedDays = dates.filter(d => firstListedDay !== null && d >= firstListedDay && (soldOutDay === null || d <= soldOutDay));
		const unlistedDays = dates.filter(d => firstListedDay === null || d < firstListedDay).length;
		const daysAfterSoldOut = dates.filter(d => soldOutDay !== null && d > soldOutDay && firstListedDay !== null && d >= firstListedDay).length;
		const { byDate } = sellSideByDay(historyDays, window);
		const used = new Set(listedDays);
		const unitsListed = list.filter(sale => used.has(sale.day)).reduce((sum, sale) => sum + sale.qty, 0);
		const volumeListed = listedDays.reduce((sum, d) => sum + (byDate.get(d) || 0), 0);
		return {
			firstListedDay, firstListedSource, soldOutDay, listedDays, unlistedDays, daysAfterSoldOut, unitsListed, volumeListed,
			shareWhileListed: listedDays.length > 0 && historyDays && volumeListed > 0 ? Math.min(1, unitsListed / volumeListed) : null
		};
	};

	//--- the rivals rule compared (planning/2026-12-10-demand-spikes-and-idle-days, M2/M3)

	// The estimate config a saved run lets us rebuild: its saved fees and floor (config: SELL_TAX, BROKER_FEE,
	// HAULING_REWARD_FRACTION, MIN_ROI) and its horizon. The listing fee a relist is charged at is BROKER_FEE. Everything
	// else (the history windows, the cost limit, the rivals constants) is the estimate's default. null for a run
	// without a usable config or horizon.
	const estimateConfigOf = (config, horizonDays, { spikeCapOff = false } = {}) => {
		if (!config || !isNum(config.SELL_TAX) || !isNum(config.MIN_ROI) || !isNum(config.HAULING_REWARD_FRACTION) || !Number.isInteger(horizonDays) || horizonDays < 1) return null;
		return {
			DAYS_TO_COMPLETE: horizonDays,
			HAULING_REWARD_FRACTION: config.HAULING_REWARD_FRACTION,
			MIN_ROI: config.MIN_ROI,
			SELL_TAX: config.SELL_TAX,
			RELIST_FEE_RATE: isNum(config.BROKER_FEE) ? config.BROKER_FEE : 0,
			// a non-positive multiple turns estimate.js's spike cap off (capDays)
			...(spikeCapOff ? { SPIKE_CAP_MULTIPLE: 0 } : {})
		};
	};

	// Whether a saved run's predictions were made with the spike cap: they carry dailyDemandModelUncapped (added with the
	// cap, in the recommendation or beside it on the entry), as a number, on any prediction or copied row of the run. A
	// run saved before the cap has none, and re-estimating it with today's cap would cut days its own estimate kept.
	const runHadSpikeCap = (run) => {
		const has = (entry) => {
			if (!entry || typeof entry !== 'object') return false;
			const rec = entry.recommendation && typeof entry.recommendation === 'object' ? entry.recommendation : {};
			return isNum(rec.dailyDemandModelUncapped) || isNum(entry.dailyDemandModelUncapped);
		};
		return !!run && ((Array.isArray(run.predictions) && run.predictions.some(has)) || (Array.isArray(run.rows) && run.rows.some(has)));
	};

	// What the book log saw of a copied row, as far as the row kept it (the run saves the blend's parts, not the log):
	// the coverage fractions, the capped observed fill rate, and the observed undercuts a day (the row's rivalsObserved
	// in 'decay' units times the estimate's REPRICES_PER_RIVAL_PER_DAY). null when the row was not observed at all.
	// Rounded as the row saved them (two decimals).
	const observedOf = (row, estimate) => {
		const fE = numOrNull(row.observedFractionEvents);
		const fV = numOrNull(row.observedFractionVolume);
		if (!(fE > 0) && !(fV > 0)) return null;
		const perRival = estimate.defaultConfig && isNum(estimate.defaultConfig.REPRICES_PER_RIVAL_PER_DAY) ? estimate.defaultConfig.REPRICES_PER_RIVAL_PER_DAY : null;
		return {
			coverage: { events: { fraction: fE || 0 }, volume: { fraction: fV || 0 } },
			fillsPerDay: numOrNull(row.dailyDemandObserved),
			undercutsPerDay: isNum(row.rivalsObserved) && perRival !== null ? row.rivalsObserved * perRival : null
		};
	};

	// A copied row estimated again under RIVAL_MODEL 'rate' from the market context the run saved (its books at the
	// copy and the destination history), at the factor-1 quantity: {recommended, share, rivals, expectedRelists}, or null
	// when the context lacks what the estimate needs (a run saved before the context, a trimmed one, no source sell
	// orders) or the estimate has no report. `config` is the estimate config (estimateConfigOf); `now` the clock of
	// the report (the run's reportGeneratedAt: the context holds no clock of its own); `estimate` is public/estimate.js,
	// passed in so this module stays pure. The observed figures are rebuilt from the row (observedOf), so the demand is
	// the saved one and only the rivals rule differs from the figures the run saved.
	const reEstimate = (row, context, config, estimate, now, model = 'rate') => {
		const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
		const books = (side) => (context && context[side] && Array.isArray(context[side].sell) ? context[side] : null);
		const src = books('src');
		const dest = books('dest');
		if (!row || !estimate || typeof estimate.computeItemReport !== 'function' || !config || !Number.isFinite(nowMs) || !src || !dest
			|| src.sell.length === 0 || !Array.isArray(context.history)) return null;
		const flat = (book) => [
			...book.sell.map(order => ({ ...order, is_buy_order: false })),
			...(Array.isArray(book.buy) ? book.buy : []).map(order => ({ ...order, is_buy_order: true }))
		];
		const report = estimate.computeItemReport({
			srcOrders: flat(src),
			destOrders: flat(dest),
			destDays: context.history,
			typeId: row.typeId,
			now: new Date(nowMs),
			observed: observedOf(row, estimate),
			config: { ...config, RIVAL_MODEL: model === 'decay' ? 'decay' : 'rate' }
		});
		if (!report || !isNum(report.volume) || !isNum(report.share)) return null;
		return { recommended: report.volume, share: report.share, rivals: numOrNull(report.rivals), expectedRelists: numOrNull(report.expectedRelists) };
	};

	// The self-check of the re-estimate: the same rebuilt inputs under 'decay' (reEstimate's `model`) against the factor-1
	// recommendation the row saved. {saved, estimated, exact, within1}, or null without either.
	const checkScore = (row, decayEstimate) => {
		if (!row || !decayEstimate || !isNum(row.recommended) || !isNum(decayEstimate.recommended)) return null;
		return { saved: row.recommended, estimated: decayEstimate.recommended, exact: row.recommended === decayEstimate.recommended, within1: Math.abs(row.recommended - decayEstimate.recommended) <= 1 };
	};

	// The 'decay' re-estimate beside a quantity point: {decayRecommended, decayRatioRecommended: sold ÷ it}, null without one.
	// A re-estimate recommending under 1 unit (a 0) leaves the ratio null and sets decayLeftOut: a row that "should have"
	// bought nothing makes sold ÷ recommended huge and swamps the mean. summarize counts them.
	const MIN_RATIO_RECOMMENDED = 1;
	const decayScore = (quantity, decayEstimate) => ({
		decayRecommended: decayEstimate ? decayEstimate.recommended : null,
		decayRatioRecommended: decayEstimate && quantity && decayEstimate.recommended >= MIN_RATIO_RECOMMENDED && isNum(quantity.soldInWindow) ? quantity.soldInWindow / decayEstimate.recommended : null,
		decayLeftOut: !!decayEstimate && isNum(decayEstimate.recommended) && decayEstimate.recommended < MIN_RATIO_RECOMMENDED
	});

	// The 'rate' re-estimate beside a quantity point: {rateRecommended, rateShare, rateRatioRecommended: sold ÷ the 'rate'
	// recommendation}, all null without a re-estimate.
	const rateScore = (quantity, reEstimated) => ({
		rateRecommended: reEstimated ? reEstimated.recommended : null,
		rateShare: reEstimated ? reEstimated.share : null,
		rateRatioRecommended: reEstimated && quantity && reEstimated.recommended >= MIN_RATIO_RECOMMENDED && isNum(quantity.soldInWindow) ? quantity.soldInWindow / reEstimated.recommended : null,
		rateLeftOut: !!reEstimated && isNum(reEstimated.recommended) && reEstimated.recommended < MIN_RATIO_RECOMMENDED
	});

	// The relists a copied row's sales paid, as a fraction of the sell price, beside what the run charged for them:
	// realized = realized.relistFraction (results-calc relistShare summed over the window's sales of the type ÷ their
	// gross), predicted = the row's relist cost per item ÷ its sell price (decision 3's expectedRelists x listing fee
	// rate x 0.5; null on runs from before M2). null when the row sold nothing in the window.
	const relistScore = (row, realized) => {
		if (!row || !realized || !isNum(realized.relistFraction)) return null;
		const cost = numOrNull(row.relistCostPerItemMil);
		const price = numOrNull(row.sellPriceMil);
		return { realized: realized.relistFraction, predicted: cost !== null && price !== null && price > 0 ? cost / price : null };
	};

	// The price at which the copied cost/item would have returned the run's min ROI after the sell tax:
	// cost/item x MIN_ROI ÷ (1 - SELL_TAX), in ISK (relists ignored). A row the estimate had no unit to show of
	// (volume 0 and not floored) saved the bare source price as cost/item, so the hauling reward is added back to
	// compare like with like. null without a cost/item or a usable config.
	const clearPrice = (prediction, config) => {
		const rec = prediction && prediction.recommendation && typeof prediction.recommendation === 'object' ? prediction.recommendation : null;
		const cost = rec && isNum(rec.costPerItemMil) ? rec.costPerItemMil : numOrNull(prediction && prediction.costPerItemMil);
		if (cost === null || cost <= 0 || !config || !isNum(config.MIN_ROI) || !isNum(config.SELL_TAX) || config.SELL_TAX >= 1) return null;
		const noUnit = rec !== null && rec.volume === 0 && rec.floored !== true;
		const haul = noUnit && isNum(config.HAULING_REWARD_FRACTION) ? 1 + config.HAULING_REWARD_FRACTION : 1;
		return cost * haul * MIL * config.MIN_ROI / (1 - config.SELL_TAX);
	};

	// The old "too much competition" filter (estimate.js before the plan, at 51feeba): rivals + 1 above the ROI and
	// daily profit under 3M per rival.
	const tooMuchCompetition = (prediction) => {
		const rec = prediction && prediction.recommendation;
		if (!rec || !isNum(rec.revenuePerItemMil) || !isNum(rec.costPerItemMil) || rec.costPerItemMil <= 0 || !isNum(rec.dailyProfitMil)) return false;
		const rivals = isNum(prediction.rivals) ? prediction.rivals : 0;
		return rivals + 1 > rec.revenuePerItemMil / rec.costPerItemMil && rec.dailyProfitMil < rivals * 3;
	};

	// Whether a variant rejects a prediction. config may set planActiveDaysMin and oldActiveDaysMin.
	const rejects = (variant, prediction, config = {}) => {
		const reason = typeof prediction.filteredReason === 'string' && prediction.filteredReason !== '' ? prediction.filteredReason : null;
		const active = numOrNull(prediction.activeDaysFraction);
		if (variant === 'saved') return reason !== null;
		if (variant === 'plan') {
			const min = isNum(config.planActiveDaysMin) ? config.planActiveDaysMin : PLAN_ACTIVE_DAYS_MIN;
			return (reason !== null && reason !== OLD_COMPETITION_REASON) || (active !== null && active < min);
		}
		if (variant === 'old') {
			const min = isNum(config.oldActiveDaysMin) ? config.oldActiveDaysMin : OLD_ACTIVE_DAYS_MIN;
			return reason !== null || tooMuchCompetition(prediction) || (active !== null && active < min);
		}
		throw new Error(`backtest: unknown filter variant ${variant}`);
	};

	// One prediction's verdict under each filter variant, given whether the window's highest price cleared
	// clearPrice (`held`: true or false; the script decides it, a window without trades did not clear):
	//   rejected-missed  the variant rejected it, but the market traded at a price that would have returned the floor
	//   rejected-right   rejected, and the market never reached that price
	//   accepted-right   accepted, and the market reached it
	//   accepted-wrong   accepted, and it did not
	// {saved, plan, old}, or null when `held` is unknown or the row is an always-show one (the owner's pick: no
	// filter judged it). config: rejects's thresholds, and `variants` to score fewer.
	const filterScore = (prediction, held, config = {}) => {
		if (!prediction || typeof held !== 'boolean' || prediction.isAlwaysShow === true) return null;
		const out = {};
		for (const variant of Array.isArray(config.variants) ? config.variants : FILTER_VARIANTS) {
			const rejected = rejects(variant, prediction, config);
			out[variant] = rejected ? (held ? 'rejected-missed' : 'rejected-right') : (held ? 'accepted-right' : 'accepted-wrong');
		}
		return out;
	};

	//--- summary

	// The q-quantile of ascending values, interpolated between the two nearest ranks.
	const quantile = (sorted, q) => {
		if (sorted.length === 0) return null;
		const pos = (sorted.length - 1) * q;
		const lo = Math.floor(pos);
		const hi = Math.ceil(pos);
		return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
	};
	const stats = (values) => {
		const sorted = values.filter(isNum).sort((a, b) => a - b);
		return {
			n: sorted.length,
			median: quantile(sorted, 0.5),
			p25: quantile(sorted, 0.25),
			p75: quantile(sorted, 0.75),
			mean: sorted.length > 0 ? avg(sorted) : null
		};
	};
	const inSubset = (point, subset) => subset === 'all' || (subset === 'shown' && point.shown === true) || (subset === 'copied' && point.copied === true);

	// The tables' figures from the script's points, each tagged with its block:
	//   {block: 'price', rule, shown, copied, held, ratio} (priceHeld's), or {block: 'price', rule, shown, copied,
	//     noTrades: true} for a row whose window had no trades
	//   {block: 'quantity', ...quantityScore, ...rateScore (rateRecommended, rateShare, rateRatioRecommended)}; {block: 'demand', ratio, ratioUncapped} (ratioUncapped null for a run from before the spike cap)
	//   {block: 'filter', variant, verdict}; {block: 'relist', realized, predicted}
	// Every rule and variant asked for gets its rows, with n 0 when nothing scored. Plain objects, no rounding.
	const summarize = (points, { rules = RULES, variants = FILTER_VARIANTS } = {}) => {
		const list = (Array.isArray(points) ? points : []).filter(point => point && typeof point === 'object');
		const of = (block) => list.filter(point => point.block === block);

		const price = [];
		for (const rule of rules) {
			for (const subset of SUBSETS) {
				const mine = of('price').filter(point => point.rule === rule && inSubset(point, subset));
				const scored = mine.filter(point => point.noTrades !== true && typeof point.held === 'boolean');
				const held = scored.filter(point => point.held).length;
				const s = stats(scored.map(point => point.ratio));
				price.push({ rule, subset, n: scored.length, held, shareHeld: scored.length > 0 ? held / scored.length : null, median: s.median, p25: s.p25, p75: s.p75, noTrades: mine.length - scored.length });
			}
		}

		const q = of('quantity');
		const metric = (name, values) => ({ metric: name, ...stats(values) });
		const soldOut = q.filter(point => point.soldOut === true).length;
		const out = q.filter(point => point.soldOut === true);
		const kept = q.filter(point => point.soldOut !== true);
		const listed = q.filter(point => typeof point.firstListedDay === 'string' && point.listedDays !== undefined);
		const inside = listed.filter(point => Array.isArray(point.listedDays) && point.listedDays.length > 0);
		const quantity = {
			rows: [
				metric('sold ÷ bought', q.map(point => point.ratio)),
				metric('sold ÷ recommended', q.map(point => point.ratioRecommended)),
				metric('sold ÷ recommended, sold out', out.map(point => point.ratioRecommended)),
				metric('sold ÷ recommended, not sold out', kept.map(point => point.ratioRecommended)),
				metric('realized share', q.map(point => point.realizedShare)),
				metric('realized share, sold out', out.map(point => point.realizedShare)),
				metric('realized share, not sold out', kept.map(point => point.realizedShare)),
				metric('share while listed', q.map(point => point.shareWhileListed)),
				metric('predicted share', q.map(point => point.predictedShare)),
				metric('realized ÷ predicted profit/unit', q.map(point => point.profitRatio)),
				metric('market volume ÷ predicted demand', of('demand').map(point => point.ratio)),
				metric('market volume ÷ predicted demand, uncapped', of('demand').map(point => point.ratioUncapped).filter(isNum)),
				metric('sold ÷ recommended, rivals as decay (re-estimated)', q.map(point => point.decayRatioRecommended)),
				// the same rows estimated again with the rivals read as a re-price rate (RIVAL_MODEL 'rate'); n counts only the rows that could be
				metric('sold ÷ recommended, rivals as a rate', q.map(point => point.rateRatioRecommended)),
				metric('predicted share, rivals as a rate', q.map(point => point.rateShare))
			],
			soldOut: { n: q.length, count: soldOut, share: q.length > 0 ? soldOut / q.length : null },
			// when the copied rows' windows began selling: rows listed inside the window, the days from the copy to the first
			// listing (never under 0) and the window days before it; fromSale counts the rows whose first sale stood in
			listing: {
				n: q.length,
				listed: inside.length,
				fromSale: listed.filter(point => point.firstListedSource === 'first sale').length,
				firstDays: stats(inside.map(point => point.daysToFirstListing).filter(isNum)),
				unlistedDays: stats(q.map(point => point.unlistedDays).filter(isNum)),
				windowDays: q.length > 0 && isNum(q[0].windowDays) ? q[0].windowDays : null
			},
			// re-estimated rows whose recommendation was under 1 unit, left out of the two re-estimated sold ÷ recommended lines
			leftOut: { decay: q.filter(point => point.decayLeftOut === true).length, rate: q.filter(point => point.rateLeftOut === true).length }
		};

		const filters = variants.map(variant => {
			const mine = of('filter').filter(point => point.variant === variant);
			const count = (verdict) => mine.filter(point => point.verdict === verdict).length;
			const rejectedMissed = count('rejected-missed');
			const rejectedRight = count('rejected-right');
			const acceptedRight = count('accepted-right');
			const acceptedWrong = count('accepted-wrong');
			const rejected = rejectedMissed + rejectedRight;
			const accepted = acceptedRight + acceptedWrong;
			return {
				variant, n: rejected + accepted, rejected, rejectedMissed, rejectedRight, accepted, acceptedRight, acceptedWrong,
				missedShare: rejected > 0 ? rejectedMissed / rejected : null,
				wrongShare: accepted > 0 ? acceptedWrong / accepted : null
			};
		});

		const r = of('relist');
		const relist = [
			{ metric: 'realized', ...stats(r.map(point => point.realized)) },
			{ metric: 'predicted', ...stats(r.map(point => point.predicted)) }
		];
		return { price, quantity, filters, relist };
	};

	//--- text

	const fixed = (digits) => (v) => (isNum(v) ? v.toFixed(digits) : '-');
	const ratioText = fixed(2);
	const fractionText = fixed(4);
	// Columns padded to their widest cell, two spaces apart; `left` names how many leading columns are text
	// (left-aligned), the rest are figures (right-aligned). No trailing spaces.
	const columns = (head, rows, left = 1) => {
		const all = [head, ...rows].map(row => row.map(cell => String(cell)));
		const widths = head.map((_, i) => Math.max(...all.map(row => row[i].length)));
		return all.map(row => row.map((cell, i) => (i < left ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join('  ').trimEnd());
	};

	// The summary as text lines, one fixed-width table per block, a blank line between blocks; no colours.
	const renderTable = (summary) => {
		const lines = [];
		lines.push('price held: did the window\'s highest daily price reach the rule\'s sell price (ratio = that high ÷ the price)');
		lines.push(...columns(
			['rule', 'rows', 'n', 'held', 'share held', 'median ratio', 'p25', 'p75', 'no trades'],
			summary.price.map(p => [p.rule, p.subset, p.n, p.held, ratioText(p.shareHeld), ratioText(p.median), ratioText(p.p25), ratioText(p.p75), p.noTrades]),
			2
		));
		lines.push('');
		lines.push('quantity: copied rows, sold = units of the type the linked characters sold at the destination in the window');
		lines.push(...columns(
			['metric', 'n', 'median', 'p25', 'p75', 'mean'],
			summary.quantity.rows.map(m => [m.metric, m.n, ratioText(m.median), ratioText(m.p25), ratioText(m.p75), ratioText(m.mean)])
		));
		const so = summary.quantity.soldOut;
		lines.push(`sold out in the window: ${so.count} of ${so.n} (${ratioText(so.share)})`);
		const li = summary.quantity.listing;
		if (li) {
			const days = (m) => (isNum(m.median) ? m.median.toFixed(1) : '-');
			lines.push(`listed: ${li.listed} of ${li.n} copied rows listed inside the window; first listing median ${days(li.firstDays)} days after the copy; unlisted days median ${days(li.unlistedDays)} of the window${isNum(li.windowDays) ? ` (${li.windowDays} days)` : ''}${li.fromSale > 0 ? `; first sale stands in for the first listing on ${li.fromSale} rows (the ledger gave none)` : ''}`);
		}
		lines.push('');
		lines.push('filters: each variant\'s verdicts on the saved predictions; clears = the window\'s high reached the price returning the min ROI');
		lines.push(...columns(
			['variant', 'n', 'rejected', 'rejected-missed', 'rejected-right', 'accepted', 'accepted-right', 'accepted-wrong', 'missed share', 'wrong share'],
			summary.filters.map(f => [f.variant, f.n, f.rejected, f.rejectedMissed, f.rejectedRight, f.accepted, f.acceptedRight, f.acceptedWrong, ratioText(f.missedShare), ratioText(f.wrongShare)])
		));
		lines.push('');
		lines.push('fees: relist cost per unit sold in the window as a fraction of the sell price (copied rows with sales)');
		lines.push(...columns(
			['relists', 'n', 'median', 'mean'],
			summary.relist.map(m => [m.metric, m.n, fractionText(m.median), fractionText(m.mean)])
		));
		return lines;
	};

	return {
		RULES,
		SUBSETS,
		FILTER_VARIANTS,
		VERDICTS,
		PLAN_ACTIVE_DAYS_MIN,
		OLD_ACTIVE_DAYS_MIN,
		horizonWindow,
		daysInWindow,
		rulePriceMil,
		priceHeld,
		windowVolume,
		demandScore,
		demandScoreUncapped,
		quantityScore,
		listingScore,
		sellSideByDay,
		runHadSpikeCap,
		MIN_RATIO_RECOMMENDED,
		estimateConfigOf,
		reEstimate,
		checkScore,
		decayScore,
		rateScore,
		relistScore,
		clearPrice,
		tooMuchCompetition,
		rejects,
		filterScore,
		summarize,
		renderTable,
		// exposed for tests
		_internal: { quantile, stats, columns }
	};
});
