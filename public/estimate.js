// Pure export estimate: given source/destination station sell orders and the
// destination region history for one type, work out how many units to haul and
// what that is worth. No network, no DOM, no globals, so it can be unit tested
// in Node (`node --test`) and loaded in the page with a plain <script>.
//
// The quantity is our share of the destination's sell-side demand over the horizon, not demand minus the
// stock already listed: we always list below every destination order, so at listing nothing is ahead of us.
// What competes is the sellers who undercut us afterwards (rivals), and the owner undercuts back, so with r
// of them the r + 1 sellers take turns at the front and our share is 1 / (1 + r). Every undercut is answered
// by one of our re-prices, and each costs a relist (the listing fee rate on the value still unsold), so
// revenue per unit is after the sales tax, the listing fee and the expected relists over the horizon.
// Rivals are counted in units of us. Under RIVAL_MODEL 'rate' they are the rivals' summed re-price rate (each
// read off how long since the seller touched their order) over ours, so the share is the time we spend on top,
// and the relists are the undercuts we answer at our next check; under 'decay' (the default until the
// backtest scores the two) each seller counts a chance that decays per idle day.
//
// Browser: <script src="estimate.js"></script> defines `window.estimate`.
// Node:    const estimate = require('./public/estimate.js');
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.estimate = factory();
})(typeof self !== 'undefined' ? self : this, () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const HOUR_MS = 60 * 60 * 1000;

	// The fee rates the estimate falls back on when the ledger has no paired sale or listing to read them from
	// (lib/fee-rates.js): the sales tax on a sale and the broker fee on listing. SELL_TAX is their sum, the one
	// figure the estimate reads; the export page overrides it with the run's own rates.
	const SALES_TAX_DEFAULT = 0.08;
	const BROKER_FEE_DEFAULT = 0.024;

	const defaultConfig = Object.freeze({
		DAYS_CONSIDERED: 30,
		DAYS_TO_COMPLETE: 5,
		HAULING_REWARD_FRACTION: 0.10,
		COST_LIMIT: 10 * Math.pow(10, 9),
		MIN_ROI: 1.5,
		SELL_TAX: SALES_TAX_DEFAULT + BROKER_FEE_DEFAULT,
		// Expected relists come off revenue per unit: every undercut is answered by one re-price (the owner
		// undercuts back), and a relist costs the listing fee rate on the value still unsold, whatever the price
		// change. The page passes the run's own listing fee rate. Re-prices spread over the clearing time while
		// the stock runs down linearly, so on average half of it is still listed when one comes.
		RELIST_FEE_RATE: BROKER_FEE_DEFAULT,
		RELIST_REMAINING_FRACTION: 0.5,
		// How often an active rival undercuts us, so how often we re-price per rival: about once a day, since the
		// owner undercuts back and Grant's orders relisted several times a day against only a few rivals. It turns
		// the book log's undercuts per day into a count of sellers (rivals) and the rivals back into re-prices
		// over the horizon (the relists). M5's backtest tunes it against the realized relist share per unit.
		REPRICES_PER_RIVAL_PER_DAY: 1,
		SUPPLY_BAND: 0.75,
		BUY_SIDE_MARGIN: 0.10, // a day priced at or below best dest buy order * (1 + this) is a buy-order-fill day
		RIVAL_RECENCY_DECAY: 0.75, // a seller's chance of undercutting us multiplies by this per day since they touched their order
		RIVAL_PROXIMITY_POWER: 2,  // ...and falls off as 1 / (price multiple above the SUPPLY_BAND edge) ^ this
		// Which rule turns the destination's sell orders into rivals. 'decay' is the rule above (a chance per
		// seller that multiplies by RIVAL_RECENCY_DECAY per idle day); it stays the default, and the saved runs
		// keep its figures, until the backtest says 'rate' scores better. 'rate' reads each order's idle time as
		// its owner's re-price rate (a seller who re-prices r times a day is caught on average 1 / (2r) days
		// after the last move), because what takes our share is time on top: a seller who re-prices four times
		// as often is four times the competition. Any other value is read as 'decay'.
		// (planning/2026-12-10-demand-spikes-and-idle-days/plan.md, M2)
		RIVAL_MODEL: 'decay',
		// Our own re-price cadence a day (the owner checks once a day). Under 'rate' the rivals are counted in
		// units of it, the share is it over it plus the rivals' rates, and it bounds the relists: we answer at
		// most one undercut per check.
		OUR_REPRICES_PER_DAY: 1,
		// The most re-prices a day one idle-time reading may claim. One reading is noisy, and a seller caught
		// just after a move would otherwise read as a near-endless re-pricer.
		RIVAL_RATE_CAP: 12,
		// An idle time under this many hours reads as this. ESI's `issued` is exact, but a seller who touched
		// their order minutes ago is not a 144-a-day machine: one move says little about the next.
		RIVAL_MIN_IDLE_HOURS: 1,
		// Under 'rate' an order idle longer than this many days counts 0. 1 / (2 x idle days) has a harmonic tail
		// that never reaches the noise cutoff (60 days idle still reads 0.008 a day), so a book of stale orders
		// would otherwise add a few tenths of a rival. 'decay' ignores it; a non-positive or non-numeric value
		// turns the cutoff off.
		RIVAL_MAX_IDLE_DAYS: 30,
		ORDINARY_PRICE_DAYS: 90,
		RECENCY_HALF_LIFE_DAYS: 30,
		RECENT_THRESHOLD_DAYS: 10,
		// One day is not demand; two big days are. The biggest profitable day counts at most this many times the
		// second-biggest, so a one-off day (a contract dump, a single huge buy-out) cannot carry a type's whole
		// demand figure, while a market that really sells in big lumps (two such days) stands as measured. The
		// measured K=3 touches about 12 % of types (planning/2026-12-10-demand-spikes-and-idle-days/notes.md).
		// A non-finite or non-positive value turns the cap off.
		SPIKE_CAP_MULTIPLE: 3,
		ignoreOneActiveSeller: false,
		isAlwaysShow: false
	});

	//--- helpers (copied from util.js so this module has no runtime dependencies)

	// Returns a string, like util.roundNonZero.
	const roundNonZero = (num, nonZeroDigits = 2) => {
		if (num < 0) return '-' + roundNonZero(-num, nonZeroDigits);
		const numStr = '' + num;
		if (numStr.indexOf('e') !== -1) return numStr;

		const index = numStr.search(/[^\.0]/);
		if (index === -1) return numStr;

		const dotIndex = numStr.indexOf('.');
		const end = Math.max(
			index + nonZeroDigits,
			dotIndex === -1
				? numStr.length
				: dotIndex + (
					num < Math.pow(10, nonZeroDigits)
						? nonZeroDigits
						: 0
				)
		);
		return numStr.substring(0, end);
	};

	const roundMils = (amount, nonZeroDigits = 2) => roundNonZero(amount / 1000000, nonZeroDigits);

	// Numeric versions used for report fields, so the table can sort them.
	const milsNum = (amount, nonZeroDigits = 2) => Number(roundMils(amount, nonZeroDigits));
	const nonZeroNum = (num, nonZeroDigits = 2) => Number(roundNonZero(num, nonZeroDigits));
	const round2 = num => Math.round(num * 100) / 100;
	const round3 = num => Math.round(num * 1000) / 1000;

	const avg = list => list.reduce((acc, cur) => acc + cur, 0) / list.length;

	// History dates are "YYYY-MM-DD" in UTC. Age in whole days, truncated.
	const dayAge = (dateStr, now) => {
		const [y, m, d] = dateStr.split('-').map(Number);
		return Math.floor((now.getTime() - Date.UTC(y, m - 1, d)) / DAY_MS);
	};

	//---

	// Takes days and buckets them into volume weighted price buckets then returns the price from the dominant bucket.
	// Callers pass only the last ORDINARY_PRICE_DAYS days (computeItemReport does the slicing).
	const getOrdinaryPrice = (days, priceBucketPercent = 0.2) => {
		if (days.length === 0) return null;

		// Step 1: compute reference price
		const overallAveragePrice = days.reduce((sum, day) => sum + day.average, 0) / days.length;

		// Step 2: fixed bucket size derived from reference price
		const bucketSize = overallAveragePrice * priceBucketPercent;

		// bucketKey -> bucket
		const bucketByKey = {};

		for (const day of days) {
			const averagePrice = day.average;
			const tradeVolume = day.volume;

			// Step 3: assign to bucket
			const bucketKey = Math.round(averagePrice / bucketSize);

			let bucket = bucketByKey[bucketKey];
			if (!bucket) {
				bucket = {
					totalVolume: 0,
					weightedPriceSum: 0
				};
				bucketByKey[bucketKey] = bucket;
			}

			// Step 4: accumulate
			bucket.totalVolume += tradeVolume;
			bucket.weightedPriceSum += averagePrice * tradeVolume;
		}

		// Step 5: find dominant bucket
		let dominantBucket = null;
		for (const bucket of Object.values(bucketByKey)) {
			if (
				dominantBucket === null ||
				bucket.totalVolume > dominantBucket.totalVolume
			) {
				dominantBucket = bucket;
			}
		}

		// Step 6: volume-weighted price of dominant bucket
		return dominantBucket.weightedPriceSum / dominantBucket.totalVolume;
	};

	const recencyWeight = (age, halfLifeDays) => Math.pow(0.5, age / halfLifeDays);

	// The one spike cap, in days: the biggest of `volumes` counts at most multiple x max(the second-biggest,
	// floorUnits, 1). The floor is a baseline the runner-up is read against: the history model passes 0 (only
	// its own days, with a 1-unit floor), the observed days pass the history model's (capped) daily demand, so
	// a lone observed spree is cut against what the type usually sells. With fewer than two days and no floor
	// there is no baseline, so no cap; with one day and a floor, the floor is the baseline. Equal top two cut
	// nothing (a market that sells in big lumps stands), and only the biggest day can be cut. A non-finite or
	// non-positive multiple turns the cap off. Returns the volumes as counted (a copy), the index of the cut
	// day (-1 when none) and what it counts as (null when none).
	const capDays = (volumes, floorUnits, multiple) => {
		const counted = volumes.slice();
		const none = { counted, cutIndex: -1, countedAs: null };
		if (!(Number.isFinite(multiple) && multiple > 0) || volumes.length === 0) return none;
		const floor = Number.isFinite(floorUnits) && floorUnits > 0 ? floorUnits : 0;
		if (volumes.length < 2 && floor === 0) return none;
		let top = 0;
		for (let i = 1; i < volumes.length; i++) if (volumes[i] > volumes[top]) top = i;
		let second = -Infinity;
		for (let i = 0; i < volumes.length; i++) if (i !== top) second = Math.max(second, volumes[i]);
		if (second === volumes[top]) return none;
		const limit = multiple * Math.max(second, floor, 1);
		if (!(volumes[top] > limit)) return none;
		counted[top] = limit;
		return { counted, cutIndex: top, countedAs: limit };
	};

	// Walks the destination history. Returns recency-weighted daily demand
	// (units/day sold on the sell side on profitable days), the number of
	// profitable days and the per-day sell prices of those days (oldest first).
	//
	// "Considered days" are ages 1..DAYS_CONSIDERED (age 0, today's partial day,
	// is counted as age 1). Days missing from history count as zero demand, so
	// the denominator sums the weight of every calendar day in the window.
	const calcDemand = (daysAsc, ordinaryPrice, srcBestSellPrice, destBestBuyPrice, now, c) => {
		//days priced no higher than the current best dest buy order (plus a margin) were buy-order fills
		const isBuySideDay = (d) => destBestBuyPrice !== null && d.highest <= destBestBuyPrice * (1 + c.BUY_SIDE_MARGIN);
		let activeDays = 0;
		const profitableDays = []; //{ age, highVolume, day } of every profitable considered day
		const destSellPrices = [];
		const pastDays = [];

		for (const day of daysAsc) {
			const age = dayAge(day.date, now);
			if (age > c.DAYS_CONSIDERED + c.RECENT_THRESHOLD_DAYS) continue;
			pastDays.push(day);
			if (age > c.DAYS_CONSIDERED) continue;

			//calc recentMiddlePrice (and skip day if crazy over priced || recent high/low prices are the same)
			const recentDays = pastDays.slice(-1 * c.RECENT_THRESHOLD_DAYS);
			const recentHighPrice = avg(recentDays.map(day => day.highest));
			const recentLowPrice = avg(recentDays.map(day => day.lowest));

			const recentMiddlePrice = recentHighPrice === recentLowPrice
				? ordinaryPrice
				: recentLowPrice + (recentHighPrice - recentLowPrice) * 0.5;

			if (day.highest > recentMiddlePrice * 10) continue; //crazy over priced so skip day
			if (isBuySideDay(day)) continue; //buy-order fills: no sell-side demand that day

			//calc highVolume
			const lowFrac = day.highest === day.lowest
				? (day.highest < recentMiddlePrice ? 1 : 0)
				: (day.highest - day.average) / (day.highest - day.lowest);
			const highFrac = 1 - lowFrac;
			const highVolume = highFrac * day.volume;

			//calc profitPerItem. The day's sell price is capped at the ordinary price or, when the
			//market has moved up recently, at the trailing RECENT_THRESHOLD_DAYS average high, so a
			//rising price counts within a couple of weeks while one-day spikes are still blocked.
			//Days whose high sits below the recent middle are buy-order-fill days (same rule as lowFrac
			//below); their "highs" are buy prices and must not drag the sell-side average down.
			const recentSellSideHighs = recentDays.filter(d => d.highest >= recentMiddlePrice && !isBuySideDay(d)).map(d => d.highest);
			const recentSellHighPrice = recentSellSideHighs.length > 0 ? avg(recentSellSideHighs) : recentHighPrice;
			const priceCap = Math.max(ordinaryPrice, recentSellHighPrice);
			const sellPrice = Math.min(day.highest, priceCap);
			const sellRevenue = sellPrice * (1 - c.SELL_TAX);
			const haulCost = c.HAULING_REWARD_FRACTION * srcBestSellPrice;
			const profitPerItem = sellRevenue - (srcBestSellPrice + haulCost);

			if (profitPerItem > 0) {
				destSellPrices.push(sellPrice);
				profitableDays.push({ age, highVolume, day });
				activeDays++;
			}
		}

		//The spike cap (capDays with no floor). Among the profitable days the biggest high-side volume counts at
		//most SPIKE_CAP_MULTIPLE x the second-biggest: one day is not demand, two big days are. With fewer than
		//two profitable days there is no runner-up, so no cap; equal top two means nothing to cut; only the
		//biggest day can ever be cut, since every other day is at most the runner-up. The runner-up is read as at
		//least one unit, so the cap is never below SPIKE_CAP_MULTIPLE units: a lone day of a few units on a quiet
		//type stands, a lone day of thousands counts as a few.
		const { cutIndex: spikeIndex, countedAs: cappedVolume } = capDays(profitableDays.map(d => d.highVolume), 0, c.SPIKE_CAP_MULTIPLE);

		let weightedVolume = 0;
		let weightedVolumeUncapped = 0;
		profitableDays.forEach((d, i) => {
			const w = recencyWeight(Math.max(1, d.age), c.RECENCY_HALF_LIFE_DAYS);
			weightedVolumeUncapped += w * d.highVolume;
			weightedVolume += w * (i === spikeIndex ? cappedVolume : d.highVolume);
		});
		let spike = null;
		if (spikeIndex >= 0) {
			const d = profitableDays[spikeIndex];
			const oc = d.day.order_count;
			spike = {
				date: d.day.date,
				volume: d.day.volume,
				highVolume: Math.round(d.highVolume),
				orderCount: Number.isFinite(oc) ? oc : null,
				countedAs: Math.round(cappedVolume)
			};
		}

		let weightTotal = 0;
		for (let age = 1; age <= c.DAYS_CONSIDERED; age++) weightTotal += recencyWeight(age, c.RECENCY_HALF_LIFE_DAYS);

		return {
			dailyDemand: weightTotal > 0 ? weightedVolume / weightTotal : 0,
			dailyDemandUncapped: weightTotal > 0 ? weightedVolumeUncapped / weightTotal : 0,
			spike,
			activeDays,
			destSellPrices
		};
	};

	// How many orders a day the destination region sees for a type: the recency-weighted mean of the
	// history's order_count over ages 1..DAYS_CONSIDERED, formed like calcDemand's demand (the same
	// weights; age 0, today's partial day, counts as age 1; a day missing from history counts 0, so
	// the denominator sums the weight of every calendar day in the window). Floored at 1 and rounded to
	// 2 decimals. The page sends it with each type to /api/market-stats, where it sets how close two
	// book-log samples must be to count as watching the book (half the typical interval between orders).
	const typicalOrdersPerDay = (destDays, now = new Date(), config = {}) => {
		const c = { ...defaultConfig, ...config };
		let weighted = 0;
		for (const day of Array.isArray(destDays) ? destDays : []) {
			const age = dayAge(day.date, now);
			if (age > c.DAYS_CONSIDERED) continue;
			const count = Number(day.order_count);
			if (Number.isFinite(count) && count > 0) weighted += recencyWeight(Math.max(1, age), c.RECENCY_HALF_LIFE_DAYS) * count;
		}
		let weightTotal = 0;
		for (let age = 1; age <= c.DAYS_CONSIDERED; age++) weightTotal += recencyWeight(age, c.RECENCY_HALF_LIFE_DAYS);
		return round2(Math.max(1, weightTotal > 0 ? weighted / weightTotal : 0));
	};

	// sellerCount = sell orders issued within 24h of the most recent one (minus one
	// if ignoreOneActiveSeller); daysSinceSellerUpdate = whole hours since the most
	// recent order / 24, to 2dp. Both are null when there are no orders. The caller
	// picks the order set: every dest sell order, or only the in-band ones.
	const calcDestSellers = (sellOrders, now, c) => {
		if (sellOrders.length === 0) return { sellerCount: null, daysSinceSellerUpdate: null };

		const issuedMs = sellOrders.map(order => new Date(order.issued).getTime());
		const mostRecentMs = Math.max(...issuedMs);
		const recentCount = issuedMs.filter(ms => mostRecentMs - ms < 24 * HOUR_MS).length;
		const sellerCount = Math.max(0, recentCount - (c.ignoreOneActiveSeller ? 1 : 0));
		const hoursSince = Math.trunc((now.getTime() - mostRecentMs) / HOUR_MS);
		const daysSinceSellerUpdate = Math.round(hoursSince / 24 * 100) / 100;

		return { sellerCount, daysSinceSellerUpdate };
	};

	// Inputs:
	//   srcOrders, destOrders: ESI market orders ALREADY filtered to the source /
	//     destination station by the caller. Buy orders are dropped here
	//     (anything with is_buy_order === true), so passing mixed orders is fine.
	//     The caller's order objects are never mutated.
	//   destDays: ESI region history for the destination region (any order).
	//   now: Date, defaults to new Date().
	//   config: overrides for defaultConfig.
	//   targetVolume: when a non-negative integer, the walk buys toward this many units instead of the
	//     demand cap, ignoring the ROI floor (the spend cap still applies). Used by the page for a factor
	//     other than 1. stopReason is then 'target' when the target was reached, else 'book' or 'cost'.
	//   observed: what the destination's book log saw for this type (public/market-stats.js computeMarketStats's
	//     answer; the page gets it from POST /api/market-stats), or null. It is blended in by covered time
	//     (plan: planning/2026-11-25-export-history-columns, decisions 1 and 4): daily demand =
	//     fV x the observed demand + (1 - fV) x the history model, rivals = fE x (undercutsPerDay / REPRICES_PER_RIVAL_PER_DAY)
	//     + (1 - fE) x the per-order model, where fV and fE are the volume and events coverage fractions. Under
	//     RIVAL_MODEL 'rate' both parts are re-price rates a day (undercutsPerDay as it is, the model the orders'
	//     rates read off their idle times), blended the same way and then divided by OUR_REPRICES_PER_DAY. A null
	//     rate (nothing to blend) or a fraction of 0 leaves the model's figure; without `observed` every number
	//     is the model's. The model's demand has the biggest day capped at SPIKE_CAP_MULTIPLE x the runner-up (calcDemand).
	//     The observed demand reads observed.fillsByDay, the book log's fills per UTC day over the stats' volume
	//     window (30 days, the history model's span, whatever the horizon; fV is covered days / 30), oldest first
	//     as { date, units, coveredHours }: the biggest day is capped by the same rule (capDays), its runner-up
	//     read as at least the history model's capped daily demand, so a one-day spree on a type with few other
	//     observed days is cut against what the type usually sells; then each day is weighted by the history
	//     model's recency weight (half-life RECENCY_HALF_LIFE_DAYS, age 0 read as 1), and the demand is the
	//     weighted units over the weighted covered days (coveredHours / 24), so a partly covered day counts at
	//     its own rate. Without fillsByDay (an older stats answer) the observed demand is observed.fillsPerDay as
	//     given, with fillsPerDayUncapped and fillSpike passed through as they were. (plan 2026-12-10, M4.)
	//     Never mutated.
	// Returns a report object, or null when there is nothing to buy (no source
	// sell orders) or the calculation fails (the reason is logged). A recommendation of 0 units is shown
	// as 1 unit from the cheapest source order (report.floored), filtered as 'nothing to buy'.
	const computeItemReport = ({ srcOrders = [], destOrders = [], destDays = [], typeId = null, now = new Date(), config = {}, targetVolume = null, observed = null } = {}) => {
		try {
			const c = { ...defaultConfig, ...config };

			const srcSellOrders = srcOrders.filter(order => order.is_buy_order !== true);
			const destSellOrders = destOrders.filter(order => order.is_buy_order !== true);
			const destBuyOrders = destOrders.filter(order => order.is_buy_order === true);
			if (srcSellOrders.length === 0) return null;
			const destBestBuyPrice = destBuyOrders.length > 0
				? Math.max(...destBuyOrders.map(order => order.price))
				: null;

			const srcBestSellPrice = Math.min(...srcSellOrders.map(order => order.price));
			const destBestSellPrice = destSellOrders.length > 0
				? Math.min(...destSellOrders.map(order => order.price))
				: null;

			const daysAsc = [...destDays].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
			const ordinaryDays = daysAsc.filter(day => dayAge(day.date, now) <= c.ORDINARY_PRICE_DAYS);
			const ordinaryPrice = getOrdinaryPrice(ordinaryDays) || 0;

			const { dailyDemand: dailyDemandModel, dailyDemandUncapped: dailyDemandModelUncapped, spike: demandSpike, activeDays, destSellPrices } = calcDemand(daysAsc, ordinaryPrice, srcBestSellPrice, destBestBuyPrice, now, c);

			//observed figures (null when the type has no book log or none is passed): how much of the window
			//each kind of figure was observed over, and the observed rates. Demand blends here, so the cap,
			//the walk, days to clear, daily profit and days of supply all follow; rivals blend once the sell
			//price is known, still before the walk, since they set our share of that demand.
			const coverageFraction = (part) => {
				const f = observed && observed.coverage && observed.coverage[part] ? observed.coverage[part].fraction : 0;
				return Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0;
			};
			const fV = coverageFraction('volume');
			const fE = coverageFraction('events');
			//the observed demand: by day when the stats give the days (M4), else the stats' own figure as it was
			let dailyDemandObserved = null;
			let dailyDemandObservedUncapped = null;
			let fillSpike = null;
			if (observed && Array.isArray(observed.fillsByDay) && observed.fillsByDay.length > 0) {
				const days = observed.fillsByDay
					.filter(d => d && typeof d.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date))
					.map(d => ({
						date: d.date,
						units: Number.isFinite(d.units) && d.units > 0 ? d.units : 0,
						coveredHours: Number.isFinite(d.coveredHours) && d.coveredHours > 0 ? d.coveredHours : 0
					}));
				const { counted, cutIndex, countedAs } = capDays(days.map(d => d.units), dailyDemandModel, c.SPIKE_CAP_MULTIPLE);
				let weightedUnits = 0;
				let weightedUnitsUncapped = 0;
				let weightedDays = 0;
				days.forEach((d, i) => {
					const w = recencyWeight(Math.max(1, dayAge(d.date, now)), c.RECENCY_HALF_LIFE_DAYS);
					weightedUnits += w * counted[i];
					weightedUnitsUncapped += w * d.units;
					weightedDays += w * d.coveredHours / 24;
				});
				if (weightedDays > 0) {
					dailyDemandObserved = weightedUnits / weightedDays;
					dailyDemandObservedUncapped = weightedUnitsUncapped / weightedDays;
				}
				if (cutIndex >= 0) fillSpike = { date: days[cutIndex].date, units: days[cutIndex].units, countedAs: Math.round(countedAs) };
			} else if (observed) {
				dailyDemandObserved = Number.isFinite(observed.fillsPerDay) ? observed.fillsPerDay : null;
				dailyDemandObservedUncapped = Number.isFinite(observed.fillsPerDayUncapped) ? observed.fillsPerDayUncapped : null;
				fillSpike = observed.fillSpike || null;
			}
			const dailyDemand = dailyDemandObserved !== null && fV > 0
				? fV * dailyDemandObserved + (1 - fV) * dailyDemandModel
				: dailyDemandModel;

			//calc sellPrice (undercut the best dest order, but never above the recent average). The listing price is
			//the undercut alone; the recent-trade cap is the mean of the last DAYS_TO_COMPLETE profitable days'
			//capped highs. The report shows both beside the sell price, and the max of those same days' highs (the
			//backtest's candidate cap), so a book that stepped up above recent trades can be read off the row.
			const recentTradePrices = destSellPrices.slice(-1 * c.DAYS_TO_COMPLETE);
			const destRecentAverageSellPrice = recentTradePrices.length > 0
				? avg(recentTradePrices)
				: null;
			const recentTradeCapMax = recentTradePrices.length > 0
				? Math.max(...recentTradePrices)
				: null;
			const listPrice = destBestSellPrice === null || !Number.isFinite(destBestSellPrice - 0.01)
				? null
				: destBestSellPrice - 0.01;
			const sellPriceCandidates = [
				listPrice,
				destRecentAverageSellPrice
			].filter(price => price !== null && Number.isFinite(price));
			const sellPrice = sellPriceCandidates.length > 0 ? Math.min(...sellPriceCandidates) : null;

			//which rule reads the sell orders as rivals (RIVAL_MODEL): 'rate' or, for anything else, 'decay'
			const rivalModel = c.RIVAL_MODEL === 'rate' ? 'rate' : 'decay';
			const positiveOr = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
			const ourRate = positiveOr(c.OUR_REPRICES_PER_DAY, defaultConfig.OUR_REPRICES_PER_DAY);
			const rateCap = positiveOr(c.RIVAL_RATE_CAP, defaultConfig.RIVAL_RATE_CAP);
			const minIdleDays = positiveOr(c.RIVAL_MIN_IDLE_HOURS, defaultConfig.RIVAL_MIN_IDLE_HOURS) / 24;
			const maxIdleDays = positiveOr(c.RIVAL_MAX_IDLE_DAYS, Infinity);

			//rivals: each dest sell order's weight = how readily its owner undercuts us × proximity (1 within
			//SUPPLY_BAND above our sellPrice, then 1 / multiple^POWER beyond the band edge: a seller parked far above
			//is unlikely to chase us). Under 'decay' the first factor is a chance that decays per idle day (an active
			//seller notices quickly), and the weights sum to an expected number of competitors. Under 'rate' it is the
			//owner's re-price rate a day read off the idle time, 1 / (2 × idle days) (a regular re-pricer is caught
			//halfway between moves), floored at RIVAL_MIN_IDLE_HOURS and capped at RIVAL_RATE_CAP, and the weights sum
			//to the rivals' re-price rate a day. Either way an active seller at 10x our price still counts a little.
			//Noise of the 'rate' reading (one idle time per order): for a regular re-pricer the idle time is uniform
			//over the gap between moves, so the reading is right at the median but high on average: a true
			//once-a-day seller reads about 12 x 1/24 + 0.5 x ln 24 = 2.1 a day under the cap of 12 and the 1-hour
			//floor (a 2-hour floor or a cap near 6 roughly halves that). An irregular (Poisson) re-pricer reads low
			//instead (median about 0.72 x its rate). Against 'decay' the rate reads higher for sellers idle under
			//about 14 h, lower between about 14 h and 9.6 days (2 days: 0.25 against 0.56), so for books whose
			//sellers move every day or few 'rate' lowers the rivals and raises the quantity; beyond 9.6 days its
			//1 / idle tail is longer, hence RIVAL_MAX_IDLE_DAYS. The backtest scores it; see plan M2/M3.
			const rivalWeight = (order) => {
				if (sellPrice === null) return 0;
				const idleDays = Math.max(0, now.getTime() - new Date(order.issued).getTime()) / DAY_MS;
				const recency = rivalModel === 'rate'
					? (idleDays > maxIdleDays ? 0 : Math.min(rateCap, 1 / (2 * Math.max(idleDays, minIdleDays))))
					: Math.pow(c.RIVAL_RECENCY_DECAY, idleDays);
				const multiple = order.price / (sellPrice * (1 + c.SUPPLY_BAND));
				const proximity = multiple <= 1 ? 1 : Math.pow(1 / multiple, c.RIVAL_PROXIMITY_POWER);
				const weight = recency * proximity;
				return weight < 0.001 ? 0 : weight; // noise cutoff
			};
			const rivalWeightSum = destSellOrders.reduce((acc, order) => acc + rivalWeight(order), 0);

			//rivals counts competing sellers, so the book log's undercut events are turned into sellers: an active
			//rival undercuts about REPRICES_PER_RIVAL_PER_DAY times a day. (A negative rate from a damaged log counts
			//as none, so it cannot break the share.) Blended with the per-order model by the share of the window the
			//events were observed over. It needs neither the walk nor days to clear, so it is known before the walk.
			//(A rate of 0 means rivals never re-price: the undercuts cannot be read as sellers, so the model stands alone
			//and the relists below come to nothing.)
			//Under 'rate' the undercuts a day already are the rivals' re-price rate, the model's own unit, so they
			//blend as they are; the blend is then divided by our own rate, so rivals (and both parts in the report)
			//stay in units of us. REPRICES_PER_RIVAL_PER_DAY is not read under 'rate'.
			const repricesPerDay = Number.isFinite(c.REPRICES_PER_RIVAL_PER_DAY) && c.REPRICES_PER_RIVAL_PER_DAY > 0 ? c.REPRICES_PER_RIVAL_PER_DAY : 0;
			let rivalsModel, rivalsObserved, rivals, rivalRate;
			if (rivalModel === 'rate') {
				const rateObserved = observed && Number.isFinite(observed.undercutsPerDay)
					? Math.max(0, observed.undercutsPerDay)
					: null;
				rivalRate = rateObserved !== null && fE > 0
					? fE * rateObserved + (1 - fE) * rivalWeightSum
					: rivalWeightSum;
				rivalsModel = rivalWeightSum / ourRate;
				rivalsObserved = rateObserved === null ? null : rateObserved / ourRate;
				rivals = rivalRate / ourRate;
			} else {
				rivalsModel = rivalWeightSum;
				rivalsObserved = observed && Number.isFinite(observed.undercutsPerDay) && repricesPerDay > 0
					? Math.max(0, observed.undercutsPerDay) / repricesPerDay
					: null;
				rivals = rivalsObserved !== null && fE > 0
					? fE * rivalsObserved + (1 - fE) * rivalsModel
					: rivalsModel;
			}

			//our share of the station's sell-side demand: each rival undercuts us and we undercut back, so the
			//rivals + 1 sellers take turns at the front of the book and each sells about an equal part. Under 'rate'
			//the same formula is the time we spend on top: our rate / (our rate + the rivals' summed rates).
			const share = 1 / (1 + rivals);

			//expected relists: every undercut over the horizon is answered by one of our re-prices, each at the
			//listing fee rate on the value still unsold (RELIST_REMAINING_FRACTION of the stock, on average). The
			//charge stops at what the unit nets after tax and the listing fee: an owner stops re-pricing before it
			//costs more than the item brings, and the revenue tooltip's subtraction then still adds up. It comes off
			//revenue here, before the walk, so the marginal ROI stop, the 1-unit floor and every per-item figure see
			//what we net. (calcDemand's profitable-day test keeps its own revenue without relists: it asks whether
			//a day's trades were profitable at all, not what we would net.)
			//Under 'rate' we answer an undercut at our next check, so of our OUR_REPRICES_PER_DAY checks a day the
			//ones that find us undercut (a Poisson chance 1 - e^(-R / our rate)) relist: about R a day while the
			//rivals' rate R is small, never more than our own checks.
			const expectedRelists = rivalModel === 'rate'
				? c.DAYS_TO_COMPLETE * ourRate * (1 - Math.exp(-rivalRate / ourRate))
				: rivals * repricesPerDay * c.DAYS_TO_COMPLETE;
			const grossRevenuePerItem = sellPrice === null ? 0 : sellPrice * (1 - c.SELL_TAX);
			const relistCostPerItem = sellPrice === null
				? 0
				: Math.min(grossRevenuePerItem, expectedRelists * c.RELIST_FEE_RATE * sellPrice * c.RELIST_REMAINING_FRACTION);
			const revenuePerItem = grossRevenuePerItem - relistCostPerItem;

			//revenue per item at the listing price, formed exactly as revenuePerItem is at the sell price (the same
			//tax and listing fee, the same expected relists charged on the price, capped at what the unit nets).
			//Rivals and the share are not re-derived at that price: only the price differs. Equal to revenuePerItem
			//whenever the listing price is the sell price. Null without destination sell orders.
			const listGrossRevenuePerItem = listPrice === null ? 0 : listPrice * (1 - c.SELL_TAX);
			const listRevenuePerItem = listPrice === null
				? null
				: listGrossRevenuePerItem - Math.min(listGrossRevenuePerItem, expectedRelists * c.RELIST_FEE_RATE * listPrice * c.RELIST_REMAINING_FRACTION);

			//dest orders priced close enough to our sellPrice to matter (within SUPPLY_BAND above it). Sellers
			//parked far above the market are neither supply nor competition. Without a sellPrice, all orders.
			const inBandDestSellOrders = sellPrice === null
				? destSellOrders
				: destSellOrders.filter(order => order.price <= sellPrice * (1 + c.SUPPLY_BAND));

			//calc supplyVolume (dest stock we'd have to sell through, or alongside, before the price steps up)
			const supplyVolume = sellPrice === null
				? 0
				: inBandDestSellOrders.reduce((acc, order) => acc + order.volume_remain, 0);

			//calc active sellers / days idle over ALL dest sell orders (the displayed figures count every
			//seller at any price); the in-band idle figure (only sellers priced near our sell price) is
			//reported beside it for the "days idle" tooltip. Neither hides a row: the page used to filter
			//on the in-band figure, which made the list of best picks fluctuate.
			const destSellers = calcDestSellers(destSellOrders, now, c);
			const inBandSellers = calcDestSellers(inBandDestSellOrders, now, c);

			//calc buy cap over the horizon: our share of the demand. No listed stock is subtracted: the sell price
			//is at most the cheapest listing - 0.01, so no destination stock is ahead of us when we list; what
			//competes is the undercutting that follows, and the share already counts it. A target volume replaces
			//the cap as the walk's cap.
			const targeting = Number.isFinite(targetVolume) && targetVolume >= 0;
			const demandCap = Math.max(0, dailyDemand * share * c.DAYS_TO_COMPLETE);
			const cap = targeting ? targetVolume : demandCap;

			//walk the source book cheapest first (copies, so the caller's orders aren't mutated)
			const book = srcSellOrders
				.map(order => ({ price: order.price, volume_remain: order.volume_remain }))
				.filter(order => order.volume_remain > 0)
				.sort((a, b) => a.price - b.price);
			let bookIndex = 0;
			let stopped = book.length === 0;
			//which limit ended the walk (the demand horizon / target is decided after the walk, see below)
			let stopReason = book.length === 0 ? 'book' : null;
			let stopPrice = null;
			let stopRoi = null;

			const dayReports = [];
			for (let d = 1; d <= c.DAYS_TO_COMPLETE; d++) {
				let volume = 0;
				let cost = 0;
				let revenue = 0;

				const pastDaysVolume = dayReports.reduce((acc, cur) => acc + cur.volume, 0);
				const pastDaysCost = dayReports.reduce((acc, cur) => acc + cur.cost, 0);
				// (tiny epsilon so float noise in dailyDemand doesn't floor 43 to 42)
				const todayVolumeLimit = Math.floor(cap * d / c.DAYS_TO_COMPLETE - pastDaysVolume + 1e-9);

				while (!stopped && volume < todayVolumeLimit) {
					const order = book[bookIndex];
					const costPerItem = order.price * (1 + c.HAULING_REWARD_FRACTION);

					//marginal stop: the book is ascending, so every later order is worse (a target buys past it)
					if (!c.isAlwaysShow && !targeting && revenuePerItem / costPerItem < c.MIN_ROI) {
						stopped = true;
						stopReason = 'roi';
						stopPrice = order.price;
						stopRoi = revenuePerItem / costPerItem;
						break;
					}

					const affordableVol = Math.floor((c.COST_LIMIT - (cost + pastDaysCost)) / order.price);
					if (affordableVol <= 0) {
						stopped = true;
						stopReason = 'cost';
						stopPrice = order.price;
						break;
					}

					const vol = Math.min(order.volume_remain, todayVolumeLimit - volume, affordableVol);
					order.volume_remain -= vol;
					volume += vol;
					cost += vol * costPerItem;
					revenue += vol * revenuePerItem;

					if (order.volume_remain <= 0) {
						bookIndex++;
						if (bookIndex >= book.length) {
							stopped = true;
							stopReason = 'book';
						}
					}
				}

				dayReports.push({ volume, cost, revenue });
			}

			let total = dayReports.reduce((acc, cur) => {
				acc.volume += cur.volume;
				acc.cost += cur.cost;
				acc.revenue += cur.revenue;
				return acc;
			}, { volume: 0, cost: 0, revenue: 0 });

			//a recommendation of 0 units is shown as 1 unit from the cheapest source order, so the row still has
			//a real cost, ROI and days to clear. Only a recommendation is floored (a targeted walk buys what it
			//was asked for), and only when there is a sell price to value the unit at and the unit is affordable
			//(otherwise the raw-prices fallback below stays). The walk's own volume still decides the stop reason.
			const walkedVolume = total.volume;
			let floored = false;
			if (!targeting && total.volume === 0 && sellPrice !== null && book.length > 0 && book[0].price <= c.COST_LIMIT) {
				total = { volume: 1, cost: book[0].price * (1 + c.HAULING_REWARD_FRACTION), revenue: revenuePerItem };
				floored = true;
			}

			//the demand horizon (or the target) bound when the walk reached its cap (same epsilon as the daily
			//limit). That covers a cap under one unit (slow demand, or a small share of it), and a book that ran
			//out exactly at the cap. horizonVolume is the demand cap in whole units, whatever the walk targeted.
			const horizonVolume = Math.floor(demandCap + 1e-9);
			if (targeting) {
				if (total.volume >= targetVolume) {
					stopReason = 'target';
					stopPrice = null;
					stopRoi = null;
				}
			} else if (walkedVolume >= horizonVolume) {
				stopReason = 'horizon';
				stopPrice = null;
				stopRoi = null;
			}
			if (stopReason === null) stopReason = targeting ? 'target' : 'horizon';

			//we sell at our share of the demand, so a walk the demand cap bound clears in the horizon; days of
			//supply is the listed stock against all of the demand (it is about where the price steps up, not us)
			const daysToClearRaw = dailyDemand > 0 ? total.volume / (dailyDemand * share) : null;
			const daysOfSupplyRaw = dailyDemand > 0 && sellPrice !== null ? supplyVolume / dailyDemand : null;

			//what the row would earn if it sold at the listing price instead: the same quantity, cost and days to
			//clear, only the price swapped. The revenue is the walk's own total moved by the per-item difference
			//(so a row whose listing price is its sell price gets exactly its own roi and daily profit back, not a
			//figure a float away). Null without a listing price or a unit; the daily profit also without days to
			//clear, since there is then no pace to divide by.
			const listTotalRevenue = listRevenuePerItem === null || total.volume <= 0
				? null
				: total.revenue + total.volume * (listRevenuePerItem - revenuePerItem);
			const listRoi = listTotalRevenue === null ? null : round2(listTotalRevenue / total.cost);
			const dailyProfitAtListing = listTotalRevenue === null || daysToClearRaw === null
				? null
				: (listTotalRevenue - total.cost) / Math.max(daysToClearRaw, 1);

			const common = {
				daysToClear: daysToClearRaw === null ? null : round2(daysToClearRaw),
				daysOfSupply: daysOfSupplyRaw === null ? null : round2(daysOfSupplyRaw),
				rivals: round2(rivals),
				//the rule the rivals were read by ('decay' or 'rate'; an unknown RIVAL_MODEL reads as 'decay')
				rivalModel,
				share: round3(share),
				//the relists as charged off revenue per item (capped at the item's net), and the re-prices over the
				//horizon they stand for
				relistCostPerItemMil: milsNum(relistCostPerItem, 3),
				expectedRelists: round2(expectedRelists),
				dailyDemand: round2(dailyDemand),
				//the blend's parts: the share of the window each kind of figure was observed over (0 without
				//observation), and each figure's model and observed value (observed null where there is none)
				observedFractionEvents: round2(fE),
				observedFractionVolume: round2(fV),
				dailyDemandModel: round2(dailyDemandModel),
				//the same without the spike cap, and the day the cap cut (null when none): the page can say what moved
				dailyDemandModelUncapped: round2(dailyDemandModelUncapped),
				demandSpike,
				//the observed demand without the cap, and the observed day the cap cut, { date, units, countedAs }
				//(its runner-up read as at least dailyDemandModel), null when none. From an older stats answer
				//(no fillsByDay) both are what the stats gave (fillsPerDayUncapped, fillSpike as it came).
				dailyDemandObservedUncapped: dailyDemandObservedUncapped === null ? null : round2(dailyDemandObservedUncapped),
				fillSpike,
				dailyDemandObserved: dailyDemandObserved === null ? null : round2(dailyDemandObserved),
				rivalsModel: round2(rivalsModel),
				rivalsObserved: rivalsObserved === null ? null : round2(rivalsObserved),
				//observed alone, never blended: mean days between price moves of the sellers within SUPPLY_BAND
				//of the best price (a lower bound when censored: nobody moved in the observed time), the in-band
				//stock's trend (units/day) and the coverage the observed figures stand on
				avgDaysIdle: observed && Number.isFinite(observed.avgDaysIdle) ? observed.avgDaysIdle : null,
				avgDaysIdleCensored: !!observed && observed.censored === true,
				stockTrendPerDay: observed && Number.isFinite(observed.stockTrendPerDay) ? observed.stockTrendPerDay : null,
				observedCoverage: observed && observed.coverage ? observed.coverage : null,
				activeSellers: destSellers.sellerCount,
				daysSinceSellerUpdate: destSellers.daysSinceSellerUpdate,
				daysSinceInBandSellerUpdate: inBandSellers.daysSinceSellerUpdate,
				activeDaysFraction: nonZeroNum(activeDays / c.DAYS_CONSIDERED),
				//context for tooltips
				activeDays,
				supplyVolume,
				sellPriceMil: sellPrice === null ? null : milsNum(sellPrice, 3),
				//the listing price (cheapest destination listing - 0.01), the recent-trade cap (the mean of the
				//last DAYS_TO_COMPLETE profitable days' capped highs) and the max of those days (shown nowhere:
				//saved for the backtest), each null when there is none; the sell price is the lower of the first
				//two, and capBoundSellPrice says the cap was the lower one (the listing price is above the sell price)
				listPriceMil: listPrice === null ? null : milsNum(listPrice, 3),
				recentTradeCapMil: destRecentAverageSellPrice === null ? null : milsNum(destRecentAverageSellPrice, 3),
				recentTradeCapMaxMil: recentTradeCapMax === null ? null : milsNum(recentTradeCapMax, 3),
				capBoundSellPrice: sellPrice !== null && listPrice !== null && sellPrice < listPrice,
				//the ROI and the daily profit at the listing price (information beside the recommendation, which
				//still sells at the sell price)
				listRoi,
				dailyProfitAtListingMil: dailyProfitAtListing === null ? null : milsNum(dailyProfitAtListing),
				srcBestSellPriceMil: milsNum(srcBestSellPrice, 3),
				destBestSellPriceMil: destBestSellPrice === null ? null : milsNum(destBestSellPrice, 3),
				destBestBuyPriceMil: destBestBuyPrice === null ? null : milsNum(destBestBuyPrice, 3),
				destSellOrderCount: destSellOrders.length,
				//which limit bound the volume: 'horizon' (demand cap), 'roi', 'book' or 'cost'; 'target' when
				//the walk was given a targetVolume and reached it
				stopReason,
				stopPriceMil: stopPrice === null ? null : milsNum(stopPrice, 3),
				stopRoi: stopRoi === null ? null : round2(stopRoi),
				horizonVolume,
				targetVolume: targeting ? targetVolume : null,
				//true when nothing was worth buying and the figures are for 1 unit from the cheapest source order,
				//so the row still shows a real cost, ROI and days to clear
				floored
			};

			let report;
			if (total.volume > 0) {
				const profit = total.revenue - total.cost;
				report = {
					volume: total.volume,
					costPerItemMil: milsNum(Math.ceil(total.cost / total.volume), 3),
					revenuePerItemMil: milsNum(Math.floor(total.revenue / total.volume), 3),
					profitPerItemMil: milsNum(profit / total.volume, 3),
					roi: round2(total.revenue / total.cost),
					dailyProfitMil: milsNum(profit / Math.max(daysToClearRaw, 1)),
					...common
				};
			} else {
				// Nothing to show a unit of (an empty source book, no sell price, an unaffordable cheapest
				// order, or a target of 0): show the raw best prices, like the old page did. With no dest
				// orders fall back to what history says buyers paid (recent profitable-day average, else
				// the ordinary price) so ROI is still informative.
				const destBest = destBestSellPrice !== null
					? destBestSellPrice
					: (destRecentAverageSellPrice !== null ? destRecentAverageSellPrice : ordinaryPrice);
				report = {
					volume: 0,
					costPerItemMil: milsNum(Math.ceil(srcBestSellPrice), 3),
					revenuePerItemMil: milsNum(Math.floor(destBest), 3),
					profitPerItemMil: milsNum(destBest - srcBestSellPrice, 3),
					roi: round2(destBest / srcBestSellPrice),
					dailyProfitMil: 0,
					...common
				};
			}

			// (a targeted report is filtered like any other; the page replaces filteredReason with the recommendation's)
			report.filteredReason = applyFilters(report, c);
			return report;
		} catch (reason) {
			console.warn(`estimate.computeItemReport failed (typeId: ${typeId})`, reason);
			return null;
		}
	};

	// Page-level filters. Returns a short reason string, or null when the item
	// passes (always-show items always pass). The single-column limits (daily profit, ROI, active days) are
	// not here: they are the page's min/max column filters now. What stays is what no one column can say:
	// nothing to buy, or nothing to show a unit of. Rivals filter nothing on their own: through the share they
	// already lower the quantity and the daily profit, and through the relists the revenue per item.
	const applyFilters = (report, config = {}) => {
		const c = { ...defaultConfig, ...config };
		if (c.isAlwaysShow) return null;
		if (!report) return 'no report';

		//a floored report is 1 unit shown for the figures' sake: the recommendation was to buy nothing
		if (report.floored) return 'nothing to buy';

		if (report.volume === 0) return 'not profitable';

		return null;
	};

	// The report fields whose value breaks a limit of the estimate: days to clear against the horizon
	// (DAYS_TO_COMPLETE; not a filter, a limit the user set). The column filters' limits (daily profit, ROI,
	// active days) are the page's to check. It describes the figures, not the row's filtered state, so
	// isAlwaysShow and floored are ignored.
	const limitBreaches = (report, config = {}) => {
		const c = { ...defaultConfig, ...config };
		if (!report) return [];
		return report.daysToClear > c.DAYS_TO_COMPLETE ? ['daysToClear'] : [];
	};

	return {
		defaultConfig,
		SALES_TAX_DEFAULT,
		BROKER_FEE_DEFAULT,
		computeItemReport,
		applyFilters,
		limitBreaches,
		getOrdinaryPrice,
		typicalOrdersPerDay,
		// exposed for tests
		_internal: { roundNonZero, roundMils, avg, dayAge, recencyWeight, capDays }
	};
});
