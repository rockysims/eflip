const test = require('node:test');
const assert = require('node:assert/strict');
const bt = require('../public/backtest-calc.js');
const estimate = require('../public/estimate.js');

// public/backtest-calc.js: the pure scoring behind scripts/backtest.js (planning/2026-11-29-export-filtering-strategy,
// M5 P5.2). Every expected figure is worked out by hand in the comments.

const MIL = 1e6;
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message || ''} ${actual} vs ${expected}`);
const day = (date, highest, lowest, average, volume) => ({ date, highest, lowest, average, volume, order_count: 3 });
// the window 2026-11-15..2026-11-19 of a copy on 2026-11-14 with a 5-day horizon
const WINDOW = bt.horizonWindow('2026-11-14T10:00:00.000Z', 5);
const CONFIG = { SELL_TAX: 0.104, SALES_TAX: 0.08, BROKER_FEE: 0.024, HAULING_REWARD_FRACTION: 0.1, MIN_ROI: 1.5 };

test('horizonWindow: the UTC days after the copy day, through the horizon', () => {
	assert.deepEqual(WINDOW, {
		from: '2026-11-15', to: '2026-11-19', days: 5,
		copiedMs: Date.UTC(2026, 10, 14, 10), startMs: Date.UTC(2026, 10, 15), endMs: Date.UTC(2026, 10, 20)
	});
	// the last millisecond of a day and the first of the next fall on different windows
	assert.equal(bt.horizonWindow('2026-11-14T23:59:59.999Z', 1).from, '2026-11-15');
	assert.equal(bt.horizonWindow('2026-11-15T00:00:00.000Z', 1).from, '2026-11-16');
	// across a month end
	assert.deepEqual([bt.horizonWindow('2026-11-28T08:00:00.000Z', 5).from, bt.horizonWindow('2026-11-28T08:00:00.000Z', 5).to], ['2026-11-29', '2026-12-03']);
	for (const [stamp, days] of [['not a date', 5], ['2026-11-14T10:00:00.000Z', 0], ['2026-11-14T10:00:00.000Z', 1.5], ['2026-11-14T10:00:00.000Z', '5']]) {
		assert.equal(bt.horizonWindow(stamp, days), null, `${stamp} ${days}`);
	}
});

test('daysInWindow keeps the rows dated inside the window, oldest first', () => {
	const rows = [day('2026-11-19', 3, 1, 2, 1), day('2026-11-14', 9, 1, 5, 1), day('2026-11-15', 2, 1, 1.5, 1), day('2026-11-20', 9, 1, 5, 1), { date: '2026-11-16' }, null];
	assert.deepEqual(bt.daysInWindow(rows, WINDOW).map(d => d.date), ['2026-11-15', '2026-11-19']);
	assert.deepEqual(bt.daysInWindow(null, WINDOW), []);
});

test('rulePriceMil: capMean is the saved sell price; capMax and capList never price above the listing', () => {
	const p = { recommendation: { sellPriceMil: 2.1 }, sellPriceMil: 9, listPriceMil: 2.3, recentTradeCapMaxMil: 2.15 };
	assert.equal(bt.rulePriceMil(p, 'capMean'), 2.1, 'the recommendation\'s sell price first');
	assert.equal(bt.rulePriceMil({ recommendation: null, sellPriceMil: 2.0 }, 'capMean'), 2.0, 'a copied row\'s flat price without a recommendation');
	assert.equal(bt.rulePriceMil(p, 'capMax'), 2.15, 'the max cap under the listing');
	assert.equal(bt.rulePriceMil({ ...p, recentTradeCapMaxMil: 2.5 }, 'capMax'), 2.3, 'the listing under the max cap');
	assert.equal(bt.rulePriceMil({ ...p, listPriceMil: null }, 'capMax'), 2.15, 'no destination listing: the cap alone');
	assert.equal(bt.rulePriceMil({ ...p, recentTradeCapMaxMil: null }, 'capMax'), null, 'no profitable days: no cap');
	assert.equal(bt.rulePriceMil({ recommendation: { sellPriceMil: 2.1 } }, 'capMax'), null, 'a run from before M4');
	assert.equal(bt.rulePriceMil(p, 'capList'), 2.3);
	assert.equal(bt.rulePriceMil({ ...p, listPriceMil: null }, 'capList'), null);
	assert.equal(bt.rulePriceMil({ recommendation: { sellPriceMil: 0 } }, 'capMean'), null, 'a zero price is no price');
	assert.equal(bt.rulePriceMil(p, 'other'), null);
	assert.equal(bt.rulePriceMil(null, 'capMean'), null);
});

test('priceHeld: the window\'s highest price against each rule\'s price, in ISK', () => {
	const p = { recommendation: { sellPriceMil: 2.1 }, listPriceMil: 2.3, recentTradeCapMaxMil: 2.15 };
	const history = [
		day('2026-11-14', 9.9 * MIL, 1 * MIL, 5 * MIL, 1), // the copy day: not in the window
		day('2026-11-15', 1.9 * MIL, 1.8 * MIL, 1.85 * MIL, 2),
		day('2026-11-17', 2.0 * MIL, 1.9 * MIL, 1.95 * MIL, 2),
		day('2026-11-19', 2.2 * MIL, 2.0 * MIL, 2.1 * MIL, 2),
		day('2026-11-20', 5 * MIL, 1 * MIL, 2 * MIL, 1) // after the window
	];
	const mean = bt.priceHeld(p, history, WINDOW, 'capMean');
	assert.deepEqual([mean.rulePrice, mean.maxHigh, mean.held], [2.1 * MIL, 2.2 * MIL, true]);
	close(mean.ratio, 2.2 / 2.1);
	const max = bt.priceHeld(p, history, WINDOW, 'capMax');
	assert.deepEqual([max.rulePrice, max.held], [2.15 * MIL, true]);
	close(max.ratio, 2.2 / 2.15);
	const list = bt.priceHeld(p, history, WINDOW, 'capList');
	assert.deepEqual([list.rulePrice, list.held], [2.3 * MIL, false]);
	close(list.ratio, 2.2 / 2.3);
	assert.equal(bt.priceHeld({ recommendation: { sellPriceMil: 2.2 } }, history, WINDOW, 'capMean').held, true, 'reaching the price exactly holds');
	assert.equal(bt.priceHeld(p, [history[0], history[4]], WINDOW, 'capMean'), null, 'no trades in the window');
	assert.equal(bt.priceHeld({ recommendation: {} }, history, WINDOW, 'capMean'), null, 'no price');
});

test('windowVolume: the sell-side part of each day\'s volume, split like estimate.js calcDemand', () => {
	const history = [
		day('2026-11-15', 110, 90, 105, 100), // highFrac (105 - 90) / (110 - 90) = 0.75: 75 units
		day('2026-11-16', 100, 100, 100, 40), // one price, at the window's middle: mean of (100, 100, 80) = 93.3 -> all sell side
		day('2026-11-17', 80, 80, 80, 10), // one price, under the middle: all buy side
		day('2026-11-18', 100, 90, 95, 0), // no volume: not a trade day
		day('2026-11-21', 100, 50, 99, 1000) // after the window
	];
	assert.deepEqual(bt.windowVolume(history, WINDOW), { volume: 115, tradeDays: 3, days: 5 });
	// calcDemand's lowFrac = (highest - average) / (highest - lowest) = 0.25, so its highFrac is the same 0.75
	assert.deepEqual(bt.windowVolume([day('2026-11-15', 110, 90, 120, 10)], WINDOW), { volume: 10, tradeDays: 1, days: 5 }, 'an average above the high is clamped to all sell side');
	assert.deepEqual(bt.windowVolume([], WINDOW), { volume: 0, tradeDays: 0, days: 5 });
});

test('demandScore: the window\'s sell-side volume against daily demand × the window\'s days', () => {
	close(bt.demandScore({ recommendation: { dailyDemand: 10 } }, { volume: 115 }, 5), 2.3);
	close(bt.demandScore({ recommendation: null, dailyDemand: 4 }, { volume: 10 }, 5), 0.5, 'a copied row\'s flat demand');
	assert.equal(bt.demandScore({ recommendation: { dailyDemand: 0 } }, { volume: 115 }, 5), null);
	assert.equal(bt.demandScore({ recommendation: { dailyDemand: 10 } }, null, 5), null);
});

test('demandScoreUncapped: the market volume against fV × observed + (1 − fV) × model, both uncapped', () => {
	const rec = (over) => ({ dailyDemand: 10, dailyDemandModelUncapped: 40, dailyDemandObservedUncapped: 60, ...over });
	// fV 0.5: blend 50 a day, 5 days: 250 units expected
	close(bt.demandScoreUncapped({ recommendation: rec(), observedFractionVolume: 0.5 }, { volume: 125 }, 5), 0.5);
	close(bt.demandScoreUncapped({ recommendation: rec(), observedFractionVolume: 0 }, { volume: 100 }, 5), 0.5, 'fV 0: the model figure');
	close(bt.demandScoreUncapped({ recommendation: rec(), observedFractionVolume: 1 }, { volume: 150 }, 5), 0.5, 'fV 1: the observed figure');
	// nothing observed: the model figure whatever fV says; fV unknown: the model figure too
	close(bt.demandScoreUncapped({ recommendation: rec({ dailyDemandObservedUncapped: null }), observedFractionVolume: 0.5 }, { volume: 100 }, 5), 0.5);
	close(bt.demandScoreUncapped({ recommendation: rec() }, { volume: 100 }, 5), 0.5);
	// the capped ratio is untouched beside it
	close(bt.demandScore({ recommendation: rec() }, { volume: 100 }, 5), 2);
	// a copied row's flat figures, when there is no recommendation
	close(bt.demandScoreUncapped({ recommendation: null, dailyDemandModelUncapped: 20 }, { volume: 100 }, 5), 1);
	// a run from before the cap, a missing volume and a zero demand score nothing
	assert.equal(bt.demandScoreUncapped({ recommendation: { dailyDemand: 10 } }, { volume: 100 }, 5), null);
	assert.equal(bt.demandScoreUncapped({ recommendation: rec() }, null, 5), null);
	assert.equal(bt.demandScoreUncapped({ recommendation: rec({ dailyDemandModelUncapped: 0, dailyDemandObservedUncapped: null }) }, { volume: 100 }, 5), null);
});

test('quantityScore: units sold in the window against the copied quantity, with the share and profit beside', () => {
	const row = { qty: 20, recommended: 16, share: 0.5, profitPerItemMil: 0.8 };
	const q = bt.quantityScore(row, { units: 15, soldOut: false, marketVolume: 60, profitPerUnit: 833000 });
	assert.deepEqual({ ...q, profitRatio: undefined }, {
		recommended: 16, bought: 20, soldInWindow: 15, soldOut: false, ratio: 0.75,
		ratioRecommended: 0.9375, realizedShare: 0.25, predictedShare: 0.5, profitRatio: undefined
	});
	close(q.profitRatio, 833000 / 800000);
	const bare = bt.quantityScore({ qty: 4, recommended: 0 }, { units: 4, soldOut: true });
	assert.deepEqual(bare, { recommended: 0, bought: 4, soldInWindow: 4, soldOut: true, ratio: 1, ratioRecommended: null, realizedShare: null, predictedShare: null, profitRatio: null });
	assert.equal(bt.quantityScore({ qty: 4 }, { units: 9, marketVolume: 3 }).realizedShare, 1, 'our units cannot be more than the market\'s');
	assert.equal(bt.quantityScore({ qty: 0 }, { units: 1 }), null);
	assert.equal(bt.quantityScore({ qty: 3 }, null), null);
});

test('relistScore: the realized relist fraction beside the run\'s charge ÷ its sell price', () => {
	const r = bt.relistScore({ relistCostPerItemMil: 0.021, sellPriceMil: 2.1 }, { relistFraction: 0.0058 });
	assert.equal(r.realized, 0.0058);
	close(r.predicted, 0.01);
	assert.deepEqual(bt.relistScore({ relistCostPerItemMil: null, sellPriceMil: 2.1 }, { relistFraction: 0 }), { realized: 0, predicted: null }, 'a run from before M2');
	assert.equal(bt.relistScore({ sellPriceMil: 2.1 }, { relistFraction: null }), null, 'nothing sold');
});

test('clearPrice: cost/item × min ROI ÷ (1 - sell tax), the haul added back where no unit was shown', () => {
	close(bt.clearPrice({ recommendation: { costPerItemMil: 3, volume: 1, floored: true } }, CONFIG), 3 * MIL * 1.5 / 0.896);
	close(bt.clearPrice({ recommendation: { costPerItemMil: 2, volume: 0, floored: false } }, CONFIG), 2 * MIL * 1.1 * 1.5 / 0.896, 'the bare source price plus the 10 % reward');
	close(bt.clearPrice({ recommendation: null, costPerItemMil: 1 }, CONFIG), 1 * MIL * 1.5 / 0.896, 'a copied row\'s flat cost');
	assert.equal(bt.clearPrice({ recommendation: { costPerItemMil: 0 } }, CONFIG), null);
	assert.equal(bt.clearPrice({ recommendation: { costPerItemMil: 1 } }, { MIN_ROI: 1.5 }), null);
	assert.equal(bt.clearPrice({ recommendation: { costPerItemMil: 1 } }, { ...CONFIG, SELL_TAX: 1 }), null);
});

test('tooMuchCompetition: rivals + 1 above the ROI and daily profit under 3M per rival', () => {
	const p = (rivals, dailyProfitMil) => ({ rivals, recommendation: { revenuePerItemMil: 1.5, costPerItemMil: 1, dailyProfitMil } });
	assert.equal(bt.tooMuchCompetition(p(2, 5)), true, '3 > 1.5 and 5 < 6');
	assert.equal(bt.tooMuchCompetition(p(2, 7)), false, '7 is not under 6');
	assert.equal(bt.tooMuchCompetition(p(0, -1)), false, '1 is not above 1.5');
	assert.equal(bt.tooMuchCompetition({ rivals: 3, recommendation: null }), false);
});

test('filterScore: each variant\'s verdict from its rules and whether the market cleared', () => {
	const pred = (over) => ({ isAlwaysShow: false, filteredReason: null, activeDaysFraction: 0.5, rivals: 0, recommendation: { revenuePerItemMil: 2, costPerItemMil: 1, dailyProfitMil: 10 }, ...over });
	assert.deepEqual(bt.filterScore(pred({ filteredReason: 'nothing to buy' }), true),
		{ saved: 'rejected-missed', plan: 'rejected-missed', old: 'rejected-missed' });
	assert.deepEqual(bt.filterScore(pred({ filteredReason: 'too much competition' }), false),
		{ saved: 'rejected-right', plan: 'accepted-wrong', old: 'rejected-right' }, 'the plan dropped that filter');
	assert.deepEqual(bt.filterScore(pred({ activeDaysFraction: 0.15 }), true),
		{ saved: 'accepted-right', plan: 'accepted-right', old: 'rejected-missed' }, 'active days between the two minimums');
	assert.deepEqual(bt.filterScore(pred({ activeDaysFraction: 0.05 }), false),
		{ saved: 'accepted-wrong', plan: 'rejected-right', old: 'rejected-right' });
	assert.deepEqual(bt.filterScore(pred({ rivals: 2, recommendation: { revenuePerItemMil: 1.5, costPerItemMil: 1, dailyProfitMil: 5 } }), true),
		{ saved: 'accepted-right', plan: 'accepted-right', old: 'rejected-missed' }, 'the old competition heuristic on the saved figures');
	assert.deepEqual(bt.filterScore(pred({ activeDaysFraction: null }), false),
		{ saved: 'accepted-wrong', plan: 'accepted-wrong', old: 'accepted-wrong' }, 'unknown active days filter nothing');
	assert.equal(bt.filterScore(pred({ isAlwaysShow: true, filteredReason: null }), true), null, 'an always-show row is the owner\'s pick');
	assert.equal(bt.filterScore(pred({}), null), null, 'unknown outcome');
	assert.deepEqual(bt.filterScore(pred({ activeDaysFraction: 0.15 }), true, { variants: ['plan'], planActiveDaysMin: 0.2 }), { plan: 'rejected-missed' });
	assert.throws(() => bt.filterScore(pred({}), true, { variants: ['nope'] }), /unknown filter variant/);
});

test('summarize: the figures per rule and subset, metric and variant', () => {
	const points = [
		{ block: 'price', rule: 'capMean', shown: true, copied: true, held: true, ratio: 1.2 },
		{ block: 'price', rule: 'capMean', shown: true, copied: false, held: false, ratio: 0.8 },
		{ block: 'price', rule: 'capMean', shown: false, copied: false, held: true, ratio: 1.0 },
		{ block: 'price', rule: 'capMean', shown: false, copied: false, noTrades: true },
		{ block: 'quantity', ratio: 0.5, ratioRecommended: 1, realizedShare: 0.2, predictedShare: 0.5, profitRatio: 1.1, soldOut: false },
		{ block: 'quantity', ratio: 1, ratioRecommended: null, realizedShare: null, predictedShare: null, profitRatio: null, soldOut: true },
		{ block: 'demand', ratio: 0.4, ratioUncapped: 0.2 },
		{ block: 'demand', ratio: 0.6, ratioUncapped: null },
		{ block: 'filter', variant: 'saved', verdict: 'rejected-missed' },
		{ block: 'filter', variant: 'saved', verdict: 'rejected-right' },
		{ block: 'filter', variant: 'saved', verdict: 'accepted-right' },
		{ block: 'filter', variant: 'saved', verdict: 'accepted-right' },
		{ block: 'filter', variant: 'saved', verdict: 'accepted-wrong' },
		{ block: 'relist', realized: 0.01, predicted: 0.02 },
		{ block: 'relist', realized: 0.03, predicted: null },
		null
	];
	const s = bt.summarize(points);
	assert.equal(s.price.length, 9, 'three rules × three subsets');
	assert.deepEqual(s.price[0], { rule: 'capMean', subset: 'all', n: 3, held: 2, shareHeld: 2 / 3, median: 1.0, p25: 0.9, p75: 1.1, noTrades: 1 });
	assert.deepEqual(s.price[1], { rule: 'capMean', subset: 'shown', n: 2, held: 1, shareHeld: 0.5, median: 1.0, p25: 0.9, p75: 1.1, noTrades: 0 });
	assert.deepEqual([s.price[2].subset, s.price[2].n, s.price[2].held], ['copied', 1, 1]);
	assert.deepEqual(s.price[3], { rule: 'capMax', subset: 'all', n: 0, held: 0, shareHeld: null, median: null, p25: null, p75: null, noTrades: 0 });
	assert.deepEqual(s.quantity.rows[0], { metric: 'sold ÷ bought', n: 2, median: 0.75, p25: 0.625, p75: 0.875, mean: 0.75 });
	const by = (name) => s.quantity.rows.find(m => m.metric === name);
	assert.deepEqual([by('sold ÷ recommended').n, by('realized share').median, by('predicted share').median, by('realized ÷ predicted profit/unit').median], [1, 0.2, 0.5, 1.1]);
	assert.deepEqual(by('market volume ÷ predicted demand'), { metric: 'market volume ÷ predicted demand', n: 2, median: 0.5, p25: 0.45, p75: 0.55, mean: 0.5 });
	assert.deepEqual(by('market volume ÷ predicted demand, uncapped'), { metric: 'market volume ÷ predicted demand, uncapped', n: 1, median: 0.2, p25: 0.2, p75: 0.2, mean: 0.2 }, 'only the points with an uncapped ratio');
	assert.deepEqual(s.quantity.soldOut, { n: 2, count: 1, share: 0.5 });
	assert.deepEqual(s.filters[0], { variant: 'saved', n: 5, rejected: 2, rejectedMissed: 1, rejectedRight: 1, accepted: 3, acceptedRight: 2, acceptedWrong: 1, missedShare: 0.5, wrongShare: 1 / 3 });
	assert.deepEqual(s.filters.map(f => f.variant), ['saved', 'plan', 'old']);
	assert.equal(s.filters[1].n, 0);
	assert.deepEqual([s.relist[0].metric, s.relist[0].n], ['realized', 2]);
	close(s.relist[0].median, 0.02);
	close(s.relist[0].p25, 0.015);
	close(s.relist[0].p75, 0.025);
	close(s.relist[0].mean, 0.02);
	assert.deepEqual([s.relist[1].n, s.relist[1].median], [1, 0.02]);
	// fewer rules asked for: only theirs
	assert.deepEqual(bt.summarize(points, { rules: ['capList'] }).price.map(p => p.rule), ['capList', 'capList', 'capList']);
	assert.deepEqual(bt.summarize([]).quantity.soldOut, { n: 0, count: 0, share: null });
});

test('quantile interpolates between the nearest ranks', () => {
	const { quantile } = bt._internal;
	assert.deepEqual([quantile([1, 2, 3, 4], 0.5), quantile([1, 2, 3, 4], 0.25), quantile([1, 2, 3, 4], 0.75)], [2.5, 1.75, 3.25]);
	assert.equal(quantile([7], 0.25), 7);
	assert.equal(quantile([], 0.5), null);
});

test('renderTable: one fixed-width table per block, figures right-aligned, no trailing spaces', () => {
	const s = bt.summarize([
		{ block: 'price', rule: 'capMean', shown: true, copied: true, held: true, ratio: 1.2 },
		{ block: 'price', rule: 'capMean', shown: true, copied: false, held: false, ratio: 0.8 },
		{ block: 'price', rule: 'capMean', shown: false, copied: false, held: true, ratio: 1.0 },
		{ block: 'price', rule: 'capMean', shown: false, copied: false, noTrades: true },
		{ block: 'filter', variant: 'old', verdict: 'rejected-missed' },
		{ block: 'relist', realized: 0.0058, predicted: 0.01 }
	], { rules: ['capMean'] });
	const lines = bt.renderTable(s);
	const text = lines.join('\n');
	assert.match(text, /^rule\s+rows\s+n\s+held\s+share held\s+median ratio\s+p25\s+p75\s+no trades$/m);
	assert.match(text, /^capMean\s+all\s+3\s+2\s+0\.67\s+1\.00\s+0\.90\s+1\.10\s+1$/m);
	assert.match(text, /^capMean\s+copied\s+1\s+1\s+1\.00\s+1\.20\s+1\.20\s+1\.20\s+0$/m);
	assert.match(text, /^sold ÷ bought\s+0\s+-\s+-\s+-\s+-$/m, 'an empty metric shows dashes');
	assert.match(text, /^sold out in the window: 0 of 0 \(-\)$/m);
	assert.match(text, /^old\s+1\s+1\s+1\s+0\s+0\s+0\s+0\s+1\.00\s+-$/m);
	assert.match(text, /^realized\s+1\s+0\.0058\s+0\.0058$/m);
	assert.match(text, /^predicted\s+1\s+0\.0100\s+0\.0100$/m);
	for (const line of lines) assert.equal(line, line.trimEnd(), `no trailing spaces: ${JSON.stringify(line)}`);
	// within a table every line is as wide as its header (the last column is a right-aligned figure)
	const head = lines.findIndex(line => line.startsWith('rule'));
	for (let i = head; i < head + 4; i++) assert.equal(lines[i].length, lines[head].length, lines[i]);
	assert.ok(!/\x1b\[/.test(text), 'no colour codes');
});

//--- the rivals rule compared: a copied row estimated again with RIVAL_MODEL 'rate'

// A copy at 2026-11-14T09:30Z of a type with one source order (200 units at 1M) and one destination sell order at 2.3M
// (40 units) last touched two days before, over 30 days of history trading 20 units a day between 2.0M and 2.2M.
const REPORT_AT = new Date('2026-11-14T09:30:00Z');
const bookOrder = (id, price, issued, volume) => ({ order_id: id, price, volume_remain: volume, volume_total: volume, issued, duration: 90, range: 'region', min_volume: 1 });
const savedContext = () => ({
	src: { sell: [bookOrder(1, 1 * MIL, '2026-11-13T00:00:00Z', 200)], buy: [] },
	dest: { sell: [bookOrder(2, 2.3 * MIL, '2026-11-12T09:30:00Z', 40)], buy: [] },
	history: Array.from({ length: 30 }, (_, i) => day(new Date(REPORT_AT.getTime() - (30 - i) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), 2.2 * MIL, 2.0 * MIL, 2.1 * MIL, 20))
});
const RUN_CONFIG = bt.estimateConfigOf({ SELL_TAX: 0.104, SALES_TAX: 0.08, BROKER_FEE: 0.024, HAULING_REWARD_FRACTION: 0.1, MIN_ROI: 1.5 }, 5);

test('estimateConfigOf: the saved fees, floor and horizon as estimate config; null without them', () => {
	assert.deepEqual(RUN_CONFIG, { DAYS_TO_COMPLETE: 5, HAULING_REWARD_FRACTION: 0.1, MIN_ROI: 1.5, SELL_TAX: 0.104, RELIST_FEE_RATE: 0.024 });
	assert.equal(bt.estimateConfigOf(null, 5), null);
	assert.equal(bt.estimateConfigOf({ SELL_TAX: 0.1 }, 5), null);
	assert.equal(bt.estimateConfigOf(CONFIG, 0), null);
});

test('reEstimate: a seller idle 2 days is 0.25 rivals as a rate against 0.5625 as a decay, so the share and the quantity rise', () => {
	const row = { typeId: 34 };
	const base = { srcOrders: savedContext().src.sell, destOrders: savedContext().dest.sell, destDays: savedContext().history, typeId: 34, now: REPORT_AT, config: RUN_CONFIG };
	const decay = estimate.computeItemReport(base);
	assert.equal(decay.rivalModel, 'decay');
	close(decay.rivals, 0.56, 'decay: 0.75 ^ 2 = 0.5625'); // rounded to two decimals in the report
	assert.equal(decay.share, 0.64); // 1 / 1.5625
	const rate = bt.reEstimate(row, savedContext(), RUN_CONFIG, estimate, REPORT_AT);
	// 1 / (2 x 2 days) = 0.25 a day over our 1 a day: share 1 / 1.25 = 0.8; relists 5 x (1 - e^-0.25) = 1.11
	assert.deepEqual(rate, { recommended: 40, share: 0.8, rivals: 0.25, expectedRelists: 1.11 });
	assert.ok(rate.share > decay.share && rate.rivals < decay.rivals && rate.recommended > decay.volume && rate.expectedRelists < decay.expectedRelists);
	// the clock is the report's: a day later the same order is 3 days idle, 1 / 6 = 0.17 rivals
	assert.equal(bt.reEstimate(row, savedContext(), RUN_CONFIG, estimate, new Date(REPORT_AT.getTime() + 24 * 60 * 60 * 1000)).rivals, 0.17);
	assert.deepEqual(bt.reEstimate(row, savedContext(), RUN_CONFIG, estimate, REPORT_AT.toISOString()), rate, 'a stamp works as a Date');
	// the input is not changed
	assert.equal(savedContext().dest.sell[0].is_buy_order, undefined);
});

test('reEstimate under decay on the same fixture gives the decay figures, and checkScore compares them with the saved recommendation', () => {
	const decay = bt.reEstimate({ typeId: 34 }, savedContext(), RUN_CONFIG, estimate, REPORT_AT, 'decay');
	// 0.75 ^ 2 = 0.5625 rivals (0.56 reported), share 1 / 1.5625 = 0.64, 32 units against the rate rule's 40
	assert.deepEqual([decay.recommended, decay.share, decay.rivals], [32, 0.64, 0.56]);
	assert.deepEqual(bt.checkScore({ recommended: 32 }, decay), { saved: 32, estimated: 32, exact: true, within1: true });
	assert.deepEqual(bt.checkScore({ recommended: 33 }, decay), { saved: 33, estimated: 32, exact: false, within1: true });
	assert.deepEqual(bt.checkScore({ recommended: 20 }, decay), { saved: 20, estimated: 32, exact: false, within1: false });
	assert.equal(bt.checkScore({ recommended: null }, decay), null);
	assert.equal(bt.checkScore({ recommended: 32 }, null), null);
	assert.deepEqual(bt.decayScore({ soldInWindow: 16 }, decay), { decayRecommended: 32, decayRatioRecommended: 0.5, decayLeftOut: false });
	assert.deepEqual(bt.decayScore({ soldInWindow: 16 }, null), { decayRecommended: null, decayRatioRecommended: null, decayLeftOut: false });
});

test('reEstimate: the observed figures the row kept are rebuilt, so the demand stays the saved one', () => {
	const observed = { typeId: 34, observedFractionEvents: 0.5, observedFractionVolume: 0.5, dailyDemandObserved: 15, rivalsObserved: 1 };
	// rivalsObserved 1 in decay units = REPRICES_PER_RIVAL_PER_DAY undercuts a day, read as a rate over our 1 a day: rivals = 0.5 x that + 0.5 x 0.25
	const withObserved = bt.reEstimate(observed, savedContext(), RUN_CONFIG, estimate, REPORT_AT);
	const expectedRivals = 0.5 * estimate.defaultConfig.REPRICES_PER_RIVAL_PER_DAY + 0.5 * 0.25;
	assert.ok(Math.abs(withObserved.rivals - expectedRivals) <= 0.0051, `blended rate (report rounds to two decimals): ${withObserved.rivals} vs ${expectedRivals}`);
	assert.ok(withObserved.recommended < 40, 'a blended demand of 17.5 a day cuts the recommendation');
	assert.notDeepEqual(withObserved, bt.reEstimate({ typeId: 34 }, savedContext(), RUN_CONFIG, estimate, REPORT_AT));
});

test('reEstimate: null when the context or the clock lacks what the estimate needs', () => {
	const row = { typeId: 34 };
	const go = (context, config = RUN_CONFIG, now = REPORT_AT) => bt.reEstimate(row, context, config, estimate, now);
	assert.equal(go(null), null, 'no context');
	assert.equal(go({}), null, 'a trimmed run\'s empty context');
	assert.equal(go({ ...savedContext(), src: { sell: [], buy: [] } }), null, 'nothing to buy: no report');
	assert.equal(go({ ...savedContext(), history: undefined }), null, 'no history');
	assert.equal(go({ ...savedContext(), dest: undefined }), null, 'no destination book');
	assert.equal(go(savedContext(), null), null, 'no config');
	assert.equal(go(savedContext(), RUN_CONFIG, 'not a date'), null, 'no clock');
	assert.equal(bt.reEstimate(row, savedContext(), RUN_CONFIG, null, REPORT_AT), null, 'no estimate module');
	assert.equal(bt.reEstimate(null, savedContext(), RUN_CONFIG, estimate, REPORT_AT), null);
});

test('rateScore: sold ÷ the rate recommendation and the rate share; nulls without a re-estimate', () => {
	const quantity = { soldInWindow: 30, recommended: 20 };
	assert.deepEqual(bt.rateScore(quantity, { recommended: 40, share: 0.8 }), { rateRecommended: 40, rateShare: 0.8, rateRatioRecommended: 0.75, rateLeftOut: false });
	assert.deepEqual(bt.rateScore(quantity, { recommended: 0, share: 0.8 }), { rateRecommended: 0, rateShare: 0.8, rateRatioRecommended: null, rateLeftOut: true }, 'a zero recommendation is no ratio');
	assert.deepEqual(bt.rateScore(quantity, null), { rateRecommended: null, rateShare: null, rateRatioRecommended: null, rateLeftOut: false });
});

test('summarize and renderTable: the rate lines sit under the quantity metrics, n counting only the rows re-estimated', () => {
	const points = [
		{ block: 'quantity', ratio: 0.5, ratioRecommended: 1, realizedShare: 0.2, predictedShare: 0.5, profitRatio: 1.1, soldOut: false, rateRatioRecommended: 0.5, rateShare: 0.8 },
		{ block: 'quantity', ratio: 1, ratioRecommended: 2, realizedShare: null, predictedShare: 0.4, profitRatio: null, soldOut: true, rateRatioRecommended: null, rateShare: null },
		{ block: 'quantity', ratio: 1, ratioRecommended: 2, realizedShare: null, predictedShare: 0.4, profitRatio: null, soldOut: true }
	];
	const s = bt.summarize(points);
	const names = s.quantity.rows.map(m => m.metric);
	assert.deepEqual(names.slice(-3), ['sold ÷ recommended, rivals as decay (re-estimated)', 'sold ÷ recommended, rivals as a rate', 'predicted share, rivals as a rate'], 'the re-estimated lines come last');
	const by = (name) => s.quantity.rows.find(m => m.metric === name);
	assert.equal(by('sold ÷ recommended, rivals as decay (re-estimated)').n, 0, 'no decay re-estimates in these points');
	assert.deepEqual(by('sold ÷ recommended, rivals as a rate'), { metric: 'sold ÷ recommended, rivals as a rate', n: 1, median: 0.5, p25: 0.5, p75: 0.5, mean: 0.5 });
	assert.deepEqual(by('predicted share, rivals as a rate'), { metric: 'predicted share, rivals as a rate', n: 1, median: 0.8, p25: 0.8, p75: 0.8, mean: 0.8 });
	assert.equal(by('predicted share').n, 3, 'the decay share counts every row');
	const text = bt.renderTable(s).join('\n');
	assert.match(text, /^sold ÷ recommended, rivals as a rate\s+1\s+0\.50\s+0\.50\s+0\.50\s+0\.50$/m);
	assert.match(text, /^predicted share, rivals as a rate\s+1\s+0\.80\s+0\.80\s+0\.80\s+0\.80$/m);
	// no points: both lines print with n 0
	assert.match(bt.renderTable(bt.summarize([])).join('\n'), /^predicted share, rivals as a rate\s+0\s+-\s+-\s+-\s+-$/m);
});

test('summarize: the realized share and sold ÷ recommended split by sold out and not sold out', () => {
	const points = [
		{ block: 'quantity', ratio: 1, ratioRecommended: 2, realizedShare: 0.2, soldOut: true },
		{ block: 'quantity', ratio: 1, ratioRecommended: 4, realizedShare: 0.4, soldOut: true },
		{ block: 'quantity', ratio: 0.5, ratioRecommended: 0.5, realizedShare: 0.8, soldOut: false },
		{ block: 'quantity', ratio: 0.2, ratioRecommended: 1, realizedShare: null, soldOut: false },
		{ block: 'quantity', ratio: 0.1, ratioRecommended: 0.1, realizedShare: 0.6 }
	];
	const s = bt.summarize(points);
	const by = (name) => s.quantity.rows.find(m => m.metric === name);
	const so = by('realized share, sold out');
	assert.equal(so.n, 2);
	close(so.median, 0.3);
	close(so.p25, 0.25);
	close(so.p75, 0.35);
	assert.deepEqual([by('realized share, not sold out').n, Math.round(by('realized share, not sold out').median * 100) / 100], [2, 0.7], 'a point without soldOut counts as not sold out; a null share is no value');
	assert.deepEqual([by('sold ÷ recommended, sold out').n, by('sold ÷ recommended, sold out').median], [2, 3]);
	assert.deepEqual([by('sold ÷ recommended, not sold out').n, by('sold ÷ recommended, not sold out').median], [3, 0.5]);
	assert.equal(by('realized share').n, 4, 'the whole-set line still counts everyone');
	const text = bt.renderTable(s).join('\n');
	assert.match(text, /^realized share, sold out\s+2\s+0\.30\s+0\.25\s+0\.35\s+0\.30$/m);
	assert.match(text, /^sold ÷ recommended, not sold out\s+3\s+0\.50\s+/m);
});

// A hand-made row: the window 2026-11-15..19 (copy 2026-11-14, 5 days). History (average halfway between low and high, so half of
// each day's volume is sell side): 15th 10 units, 16th 20, 17th 20, 18th 40, 19th 40, sell side 5, 10, 10, 20, 20.
const listingHistory = () => [
	day('2026-11-15', 2, 1, 1.5, 10), day('2026-11-16', 2, 1, 1.5, 20), day('2026-11-17', 2, 1, 1.5, 20),
	day('2026-11-18', 2, 1, 1.5, 40), day('2026-11-19', 2, 1, 1.5, 40)
];

test('listingScore: days before the first listing and after the sold-out day are left out of the share', () => {
	// first listed the 16th (day 2 of 5), sold out the 18th (day 4): the listed-with-stock days are the 16th, 17th, 18th
	const sales = [
		{ date: '2026-11-16T10:00:00Z', qty: 4 }, { date: '2026-11-17T10:00:00Z', qty: 6 }, { date: '2026-11-18T10:00:00Z', qty: 10 }
	];
	const r = bt.listingScore({ window: WINDOW, sales, bought: 20, firstListedMs: Date.parse('2026-11-16T08:00:00Z'), historyDays: listingHistory() });
	assert.equal(r.firstListedDay, '2026-11-16');
	assert.equal(r.firstListedSource, 'ledger');
	assert.equal(r.soldOutDay, '2026-11-18');
	assert.deepEqual(r.listedDays, ['2026-11-16', '2026-11-17', '2026-11-18']);
	assert.equal(r.unlistedDays, 1);
	assert.equal(r.daysAfterSoldOut, 1);
	assert.equal(r.unitsListed, 20);
	close(r.volumeListed, 10 + 10 + 20, 'sell side of the 16th, 17th and 18th');
	close(r.shareWhileListed, 20 / 40);
	// the whole-window share would be 20 ÷ 65: the unlisted and sold-out days are why it is lower
	// not sold out: the days after the first listing all count
	const open = bt.listingScore({ window: WINDOW, sales: sales.slice(0, 2), bought: 40, firstListedMs: Date.parse('2026-11-16T08:00:00Z'), historyDays: listingHistory() });
	assert.equal(open.soldOutDay, null);
	assert.equal(open.listedDays.length, 4);
	close(open.shareWhileListed, 10 / 60);
	// a share cannot pass 1
	assert.equal(bt.listingScore({ window: WINDOW, sales: [{ date: '2026-11-16T10:00:00Z', qty: 500 }], bought: 1000, firstListedMs: Date.parse('2026-11-16T08:00:00Z'), historyDays: listingHistory() }).shareWhileListed, 1);
	// a listing before the window lists the whole window; one after it lists nothing
	assert.equal(bt.listingScore({ window: WINDOW, sales: [], bought: 5, firstListedMs: Date.parse('2026-11-10T00:00:00Z'), historyDays: listingHistory() }).listedDays.length, 5);
	const late = bt.listingScore({ window: WINDOW, sales: [], bought: 5, firstListedMs: Date.parse('2026-11-25T00:00:00Z'), historyDays: listingHistory() });
	assert.deepEqual([late.listedDays.length, late.unlistedDays, late.shareWhileListed], [0, 5, null]);
});

test('listingScore: without listing data the first sale stands in; without either there is no listed day', () => {
	const sales = [{ date: '2026-11-17T10:00:00Z', qty: 5 }, { date: '2026-11-18T10:00:00Z', qty: 5 }];
	const r = bt.listingScore({ window: WINDOW, sales, bought: 30, firstListedMs: null, historyDays: listingHistory() });
	assert.equal(r.firstListedDay, '2026-11-17');
	assert.equal(r.firstListedSource, 'first sale');
	assert.deepEqual(r.listedDays, ['2026-11-17', '2026-11-18', '2026-11-19']);
	close(r.shareWhileListed, 10 / 50);
	// a sale before the ledger's first listing proves the listing earlier
	const early = bt.listingScore({ window: WINDOW, sales, bought: 30, firstListedMs: Date.parse('2026-11-19T00:00:00Z'), historyDays: listingHistory() });
	assert.equal(early.firstListedDay, '2026-11-17');
	assert.equal(early.firstListedSource, 'ledger');
	const none = bt.listingScore({ window: WINDOW, sales: [], bought: 30, firstListedMs: null, historyDays: listingHistory() });
	assert.deepEqual([none.firstListedDay, none.firstListedSource, none.listedDays, none.unlistedDays, none.shareWhileListed], [null, null, [], 5, null]);
	// no history for the window: the days are known, the share is not
	assert.equal(bt.listingScore({ window: WINDOW, sales, bought: 30, firstListedMs: null, historyDays: null }).shareWhileListed, null);
});

test('summarize and renderTable: share while listed, and the listed line says when the first sale stood in', () => {
	const row = (over) => ({ block: 'quantity', ratio: 1, soldOut: false, windowDays: 5, ...over });
	const s = bt.summarize([
		row({ firstListedDay: '2026-11-16', firstListedSource: 'ledger', listedDays: ['2026-11-16', '2026-11-17'], unlistedDays: 1, daysToFirstListing: 2, shareWhileListed: 0.5 }),
		row({ firstListedDay: '2026-11-17', firstListedSource: 'first sale', listedDays: ['2026-11-17'], unlistedDays: 2, daysToFirstListing: 3, shareWhileListed: 0.3 }),
		row({ firstListedDay: null, firstListedSource: null, listedDays: [], unlistedDays: 5, daysToFirstListing: null, shareWhileListed: null })
	]);
	assert.equal(s.quantity.rows.find(m => m.metric === 'share while listed').n, 2);
	assert.equal(s.quantity.listing.listed, 2);
	assert.equal(s.quantity.listing.fromSale, 1);
	const text = bt.renderTable(s).join('\n');
	assert.match(text, /^listed: 2 of 3 copied rows listed inside the window; first listing median 2\.5 days after the copy; unlisted days median 2\.0 of the window \(5 days\); first sale stands in for the first listing on 1 rows \(the ledger gave none\)$/m);
	assert.match(bt.renderTable(bt.summarize([])).join('\n'), /^listed: 0 of 0 copied rows listed inside the window; first listing median - days after the copy; unlisted days median - of the window$/m);
});

test('the guard: a re-estimate recommending under 1 unit is left out of the re-estimated sold ÷ recommended lines and counted', () => {
	const quantity = { soldInWindow: 30, recommended: 20 };
	const low = { recommended: 0.4, share: 0.8 };
	assert.deepEqual(bt.decayScore(quantity, low), { decayRecommended: 0.4, decayRatioRecommended: null, decayLeftOut: true });
	assert.deepEqual(bt.rateScore(quantity, low), { rateRecommended: 0.4, rateShare: 0.8, rateRatioRecommended: null, rateLeftOut: true });
	assert.equal(bt.decayScore(quantity, { recommended: 1, share: 1 }).decayRatioRecommended, 30, 'exactly 1 unit stays');
	assert.equal(bt.decayScore(quantity, null).decayLeftOut, false, 'no re-estimate is not a left-out row');
	const points = [
		{ block: 'quantity', ratio: 1, ratioRecommended: 1, ...bt.decayScore(quantity, low), ...bt.rateScore(quantity, low) },
		{ block: 'quantity', ratio: 1, ratioRecommended: 1, ...bt.decayScore(quantity, { recommended: 15, share: 1 }), ...bt.rateScore(quantity, { recommended: 10, share: 1 }) }
	];
	const s = bt.summarize(points);
	const by = (name) => s.quantity.rows.find(m => m.metric === name);
	assert.deepEqual([by('sold ÷ recommended, rivals as decay (re-estimated)').n, by('sold ÷ recommended, rivals as decay (re-estimated)').mean], [1, 2]);
	assert.deepEqual([by('sold ÷ recommended, rivals as a rate').n, by('sold ÷ recommended, rivals as a rate').mean], [1, 3]);
	assert.deepEqual(s.quantity.leftOut, { decay: 1, rate: 1 });
});

test('runHadSpikeCap and estimateConfigOf: the run\'s own cap state; a run saved before the cap is estimated with the cap off', () => {
	assert.equal(bt.runHadSpikeCap({ predictions: [{ recommendation: { dailyDemandModelUncapped: 12 } }], rows: [] }), true);
	assert.equal(bt.runHadSpikeCap({ predictions: [{ recommendation: { dailyDemandModelUncapped: null } }, { dailyDemandModelUncapped: 3 }], rows: [] }), true, 'any prediction, beside the recommendation too');
	assert.equal(bt.runHadSpikeCap({ predictions: [{ recommendation: { dailyDemandModelUncapped: null } }], rows: [{ recommendation: {} }] }), false);
	assert.equal(bt.runHadSpikeCap({ rows: [{ recommendation: { dailyDemandModelUncapped: 7 } }] }), true, 'a run without predictions: its copied rows');
	assert.equal(bt.runHadSpikeCap({ rows: [{}] }), false);
	assert.equal(bt.runHadSpikeCap(null), false);
	assert.equal(bt.estimateConfigOf(CONFIG, 5).SPIKE_CAP_MULTIPLE, undefined, 'the estimate\'s default cap');
	assert.equal(bt.estimateConfigOf(CONFIG, 5, { spikeCapOff: true }).SPIKE_CAP_MULTIPLE, 0);
});
