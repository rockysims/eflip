const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { mountApi } = require('../lib/api');
const { createRunStore, RunError, RUNS_MAX_BYTES, MAX_ROWS, MAX_PREDICTIONS } = require('../lib/runs');
const { marketRegions } = require('../lib/sync');
const exportPersist = require('../public/export-persist.js');
const resultsCalc = require('../public/results-calc.js');
const { tmpDataDir, makeLog } = require('../test-support/esi-fake');

// Phase 5 of docs/trade-results-plan.md: POST|GET /api/runs (lib/runs.js) and the pure helper the
// export page shares with the server (public/export-persist.js).

const T1 = '2026-11-19T10:00:00.000Z';
const T2 = '2026-11-19T10:05:00.000Z';
const T3 = '2026-11-19T10:09:00.000Z';
const G1 = '2026-11-19T09:30:00.000Z'; // report generated
const G2 = '2026-11-19T11:00:00.000Z';
const NOW = new Date('2026-11-19T12:00:00.000Z');
const MINUTE = 60 * 1000;

const ROUTE = { start: 'Jita', end: 'Amarr', startStationId: 60003760, endStationId: 60008494, startRegionId: 10000002, endRegionId: 10000043 };
const CONFIG = { SELL_TAX: 0.104, SALES_TAX: 0.0375, BROKER_FEE: 0.03, HAULING_REWARD_FRACTION: 0.1, MIN_ROI: 1.5 };

// node:http rather than fetch: undici's fetch silently drops a custom Host header.
const request = (port, method, urlPath, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
	const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
	const h = { Host: `localhost:${port}`, ...headers };
	if (payload !== undefined) {
		h['Content-Type'] = h['Content-Type'] || 'application/json';
		h['Content-Length'] = Buffer.byteLength(payload);
	}
	const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h }, res => {
		const chunks = [];
		res.on('data', chunk => chunks.push(chunk));
		res.on('end', () => {
			const text = Buffer.concat(chunks).toString('utf8');
			let json = null;
			try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
			resolve({ status: res.statusCode, headers: res.headers, text, json });
		});
	});
	req.on('error', reject);
	if (payload !== undefined) req.write(payload);
	req.end();
});

// No EVE SSO credentials unless asked: the run routes must work without them.
const startApp = async (t, { configured = false } = {}) => {
	const dataDir = tmpDataDir(t);
	const app = express();
	const server = await new Promise(resolve => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	t.after(() => new Promise(resolve => server.close(resolve)));
	const port = server.address().port;
	const env = configured ? { EVE_CLIENT_ID: 'client-id', EVE_CLIENT_SECRET: 'client-secret' } : {};
	const log = makeLog();
	mountApi(app, { env, dataDir, log });
	const runsDir = path.join(dataDir, 'runs');
	return {
		port, dataDir, runsDir, log,
		get: (p, o) => request(port, 'GET', p, o),
		post: (p, body, o = {}) => request(port, 'POST', p, { ...o, body }),
		files: () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort() : []),
		read: (id) => JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), 'utf8')),
	};
};

// ---- fixtures: an order as ESI sends it, and a copied row as the page hands it to buildRun

const ord = (i, price, { buy = false } = {}) => ({
	order_id: 5000 + i, price, volume_remain: 10 + i, volume_total: 50, issued: '2026-11-18T08:00:00Z', duration: 90,
	range: buy ? 'station' : 'region', min_volume: 1, is_buy_order: buy, type_id: 34, location_id: 60003760, system_id: 30000142,
});
const day = (date) => ({ date, average: 100, highest: 110, lowest: 90, order_count: 12, volume: 400 });
const context = () => exportPersist.marketContext({
	srcOrders: [ord(1, 100), ord(2, 101)],
	destOrders: [ord(3, 150), ord(4, 160), ord(5, 40, { buy: true })],
	destDays: [day('2026-11-17'), day('2026-11-18'), day('2025-01-01')],
	now: NOW,
});
// base is the factor-1 estimate, report the estimate for the copied quantity: the same object at factor 1
const copiedRow = (typeId, qty, over = {}) => {
	const report = over.report || { volume: qty, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 16, daysToClear: 5, dailyDemand: 20, competingVolume: 3, floored: false, stopReason: 'horizon', horizonVolume: qty };
	return {
		typeId, name: `Item ${typeId}`, m3: 2.5, qty, factor: 1,
		base: report, report,
		context: context(),
		orderCostMil: 1.1 * qty, orderRevenueMil: 1.9 * qty, km3: Math.ceil(qty * 2.5) / 1000,
		...over,
	};
};
// allRows: every row of the table (the page's predictions); left out, the copied rows
const makeBody = ({ rows = [copiedRow(34, 100), copiedRow(35, 40)], allRows, copiedAt = T1, reportGeneratedAt = G1, route = ROUTE, sellerId } = {}) =>
	exportPersist.withId(exportPersist.buildRun({ copiedAt, reportGeneratedAt, route, horizonDays: 5, sellerId, config: CONFIG, rows, allRows }));

// ---- public/export-persist.js

test('the content hash covers typeId and qty only, in type id order', async () => {
	const rows = [{ typeId: 34, qty: 5 }, { typeId: 12, qty: 7 }];
	assert.equal(exportPersist.contentKey(rows), '12:7,34:5');
	const expected = crypto.createHash('sha256').update('12:7,34:5').digest('hex').slice(0, 16);
	assert.equal(await exportPersist.contentHash(rows), expected);

	const noisy = [
		{ typeId: 12, qty: 7, name: 'x', factor: 2, report: { volume: 99 } },
		{ typeId: 34, qty: 5, name: 'y' },
	];
	assert.equal(await exportPersist.contentHash(noisy), expected, 'other fields and the row order do not matter');
	assert.notEqual(await exportPersist.contentHash([{ typeId: 34, qty: 6 }, { typeId: 12, qty: 7 }]), expected, 'a quantity');
	assert.notEqual(await exportPersist.contentHash([{ typeId: 35, qty: 5 }, { typeId: 12, qty: 7 }]), expected, 'a type');
	assert.notEqual(await exportPersist.contentHash([{ typeId: 12, qty: 7 }]), expected, 'a missing row');
	assert.match(expected, /^[0-9a-f]{16}$/);
});

test('the run id is <route>-<reportGeneratedAt>-<content hash>', async () => {
	const rows = [{ typeId: 34, qty: 5 }];
	const id = await exportPersist.runId({ route: ROUTE, reportGeneratedAt: G1, rows });
	assert.equal(id, `Jita-Amarr-${G1}-${await exportPersist.contentHash(rows)}`);
	assert.notEqual(await exportPersist.runId({ route: ROUTE, reportGeneratedAt: G2, rows }), id, 'a new Run is a new id');
	assert.notEqual(await exportPersist.runId({ route: { ...ROUTE, end: 'Dodixie' }, reportGeneratedAt: G1, rows }), id);
});

test('marketContext keeps the best 20 of each book side, the listed fields, and the history the estimator reads', () => {
	const perm = (i) => (i * 7) % 25; // a shuffle of 0..24
	const sells = Array.from({ length: 25 }, (_, i) => ord(i, 100 + perm(i)));
	const buys = Array.from({ length: 25 }, (_, i) => ord(100 + i, 50 + perm(i), { buy: true }));
	const before = JSON.stringify([sells, buys]);
	// the destination book holds both sides in one array; the source here only sells
	const ctx = exportPersist.marketContext({
		srcOrders: sells,
		destOrders: [...buys, ...sells],
		destDays: [day('2026-08-21'), day('2026-08-20'), day('2026-11-19'), day('2026-11-01'), { date: 5 }, null],
		now: NOW,
	});
	assert.equal(JSON.stringify([sells, buys]), before, 'the caller\'s orders are not reordered');

	assert.deepEqual(ctx.src.sell.map(o => o.price), Array.from({ length: 20 }, (_, i) => 100 + i), 'cheapest sells first');
	assert.deepEqual(ctx.src.buy, []);
	assert.deepEqual(ctx.dest.buy.map(o => o.price), Array.from({ length: 20 }, (_, i) => 74 - i), 'dearest buys first');
	assert.equal(ctx.dest.sell.length, 20);
	assert.deepEqual(Object.keys(ctx.src.sell[0]).sort(), ['duration', 'issued', 'min_volume', 'order_id', 'price', 'range', 'volume_remain', 'volume_total'], 'no type_id, location_id or is_buy_order');

	// aged 90 whole days at NOW is kept, 91 is not; oldest first
	assert.deepEqual(ctx.history.map(d => d.date), ['2026-08-21', '2026-11-01', '2026-11-19']);
	assert.deepEqual(ctx.history[0], day('2026-08-21'));
	assert.deepEqual(exportPersist.marketContext({ srcOrders: undefined, destOrders: null, destDays: undefined, now: NOW }), { src: { sell: [], buy: [] }, dest: { sell: [], buy: [] }, history: [] });
	const short = exportPersist.marketContext({ srcOrders: [], destOrders: [], destDays: [day('2026-11-10'), day('2026-11-12')], now: NOW, historyDays: 7 });
	assert.deepEqual(short.history.map(d => d.date), ['2026-11-12'], 'the page passes the span its estimator reads');
});

test('buildRun: the run as saved, rows of quantity 0 left out, totals summed from the page\'s own figures', () => {
	// the factor-0.7 row: its report is the re-estimate for the 40 copied units, its base the factor-1 estimate of 55
	// the observed figures are the row's report's (the copied quantity's), not the base's: base35 carries others to show it
	const base35 = { volume: 55, costPerItemMil: 2.5, revenuePerItemMil: 3.5, sellPriceMil: 3.9, profitPerItemMil: 1, dailyProfitMil: 9, daysToClear: 7.5, dailyDemand: 4, competingVolume: 1, floored: false, stopReason: 'roi', horizonVolume: 80, extra: 'x', observedFractionEvents: 0.1, rivalsObserved: 9, share: 0.9, rivals: 0.1, expectedRelists: 0.5, relistCostPerItemMil: 0.01, listRoi: 9, dailyProfitAtListingMil: 99, listPriceMil: 9, recentTradeCapMil: 9, recentTradeCapMaxMil: 9 };
	const report35 = { volume: 40, costPerItemMil: 2, revenuePerItemMil: 3, sellPriceMil: null, profitPerItemMil: 1, dailyProfitMil: 8, daysToClear: null, dailyDemand: 4, competingVolume: 0, dailyDemandModelUncapped: 6.5, dailyDemandObservedUncapped: 30, floored: false, stopReason: 'target', horizonVolume: 80, observedFractionEvents: 0.62, observedFractionVolume: 0.8, avgDaysIdle: 2.1, dailyDemandObserved: 23.5, rivalsObserved: 1.9, observedCoverage: { windowDays: 3 }, avgDaysIdleCensored: true, share: 0.4, rivals: 1.5, expectedRelists: 7.5, relistCostPerItemMil: 0.42, listRoi: 2.6, dailyProfitAtListingMil: 12.5, listPriceMil: 4.2, recentTradeCapMil: 3.8, recentTradeCapMaxMil: 4.6, capBoundSellPrice: true };
	const soldBefore35 = { units: 15, sales: 2, lastSoldAt: '2026-11-19T10:00:00Z', netMarginMilPerUnit: 0.845, medianDaysOnMarket: 8.417 };
	const rows = [copiedRow(34, 100), copiedRow(36, 0), copiedRow(35, 40, { m3: undefined, base: base35, report: report35, factor: 0.7, orderCostMil: 80, orderRevenueMil: 120, km3: 0.05, soldBefore: soldBefore35 })];
	rows[0].orderCostMil = 110;
	rows[0].orderRevenueMil = 190;
	rows[0].km3 = 0.25;
	const frozen = JSON.stringify(rows);
	const run = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: { ...ROUTE, extra: 1 }, horizonDays: 5, config: { ...CONFIG, other: 2 }, rows });
	assert.equal(JSON.stringify(rows), frozen, 'inputs are not modified');

	assert.deepEqual(Object.keys(run), ['copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'predictions', 'context']);
	assert.deepEqual(run.route, ROUTE);
	assert.deepEqual(run.config, CONFIG);
	assert.deepEqual(run.rows.map(r => r.typeId), [34, 35]);
	assert.deepEqual(Object.keys(run.rows[0]), ['typeId', 'name', 'm3', 'qty', 'factor', 'recommended', 'recommendation', 'costPerItemMil', 'revenuePerItemMil', 'sellPriceMil', 'profitPerItemMil', 'dailyProfitMil', 'daysToClear', 'dailyDemand', 'competingVolume', 'dailyDemandModelUncapped', 'dailyDemandObservedUncapped', 'observedFractionEvents', 'observedFractionVolume', 'avgDaysIdle', 'dailyDemandObserved', 'rivalsObserved', 'soldBeforeUnits', 'share', 'rivals', 'expectedRelists', 'relistCostPerItemMil', 'listRoi', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil']);
	assert.deepEqual(exportPersist.OBSERVED_FIELDS, ['observedFractionEvents', 'observedFractionVolume', 'avgDaysIdle', 'dailyDemandObserved', 'rivalsObserved']);
	assert.deepEqual(exportPersist.SOLD_FIELDS, ['soldBeforeUnits'], 'after the observed fields');
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS, ['share', 'rivals', 'expectedRelists', 'relistCostPerItemMil', 'listRoi', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil'], 'after the sold-before field');
	assert.deepEqual(Object.keys(run.rows[0].recommendation), ['volume', 'floored', 'stopReason', 'horizonVolume', ...exportPersist.PREDICTION_FIELDS]);
	// the prediction fields are the copied quantity's (report); recommended and recommendation are the factor-1 estimate's (base)
	assert.deepEqual(run.rows[1], {
		typeId: 35, name: 'Item 35', m3: null, qty: 40, factor: 0.7, recommended: 55,
		recommendation: {
			volume: 55, floored: false, stopReason: 'roi', horizonVolume: 80,
			costPerItemMil: 2.5, revenuePerItemMil: 3.5, sellPriceMil: 3.9, profitPerItemMil: 1, dailyProfitMil: 9, daysToClear: 7.5, dailyDemand: 4, competingVolume: 1, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null,
		},
		costPerItemMil: 2, revenuePerItemMil: 3,
		sellPriceMil: null, profitPerItemMil: 1, dailyProfitMil: 8, daysToClear: null, dailyDemand: 4, competingVolume: 0, dailyDemandModelUncapped: 6.5, dailyDemandObservedUncapped: 30,
		observedFractionEvents: 0.62, observedFractionVolume: 0.8, avgDaysIdle: 2.1, dailyDemandObserved: 23.5, rivalsObserved: 1.9,
		soldBeforeUnits: 15,
		share: 0.4, rivals: 1.5, expectedRelists: 7.5, relistCostPerItemMil: 0.42,
		listRoi: 2.6, dailyProfitAtListingMil: 12.5, listPriceMil: 4.2, recentTradeCapMil: 3.8, recentTradeCapMaxMil: 4.6,
	});
	// the share, the rivals and the relists are the copied quantity's report's, not the base's; a report without them (a new
	// report has no competingVolume either) saves null, and so does a figure that is not a finite number
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => run.rows[0][key]), [null, null, null, null, null, null, null, null, null]);
	const [odd2] = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(40, 5, { report: { ...report35, share: NaN, rivals: '2', expectedRelists: Infinity, relistCostPerItemMil: 0, listRoi: NaN, dailyProfitAtListingMil: '12.5', listPriceMil: null, recentTradeCapMil: Infinity, recentTradeCapMaxMil: 0 } })] }).rows;
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => odd2[key]), [null, null, null, 0, null, null, null, null, 0]);
	// a row a report of M2 made carries no competingVolume: the prediction field stays in the shape, null
	const [m2] = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(41, 5, { report: { volume: 5, costPerItemMil: 2, revenuePerItemMil: 3, sellPriceMil: 3.3, profitPerItemMil: 1, dailyProfitMil: 2, daysToClear: 4, dailyDemand: 2, floored: false, stopReason: 'horizon', horizonVolume: 5, share: 0.5, rivals: 1, expectedRelists: 5, relistCostPerItemMil: 0.15 } })] }).rows;
	assert.equal(m2.competingVolume, null);
	assert.equal(m2.recommendation.competingVolume, null);
	// ... and a report from before M4 has no listing-price figures: they save null
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => m2[key]), [0.5, 1, 5, 0.15, null, null, null, null, null]);
	// the listing-price figures are the copied quantity's report's, not the base's (which carries 9s to show it), and a
	// report's other new fields (capBoundSellPrice, a boolean for the page's tooltips) are not saved
	assert.equal('capBoundSellPrice' in run.rows[1], false);
	// a row the characters never sold saves null, and so does one whose figure is not a finite number
	assert.equal(run.rows[0].soldBeforeUnits, null);
	for (const units of [NaN, Infinity, '15', undefined]) {
		const [odd] = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(39, 5, { soldBefore: { units } })] }).rows;
		assert.equal(odd.soldBeforeUnits, null, String(units));
	}
	// a report without observation (or with a figure that is not a finite number) saves null for each
	assert.deepEqual(exportPersist.OBSERVED_FIELDS.map(key => run.rows[0][key]), [null, null, null, null, null]);
	const [odd] = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(38, 5, { report: { ...report35, avgDaysIdle: NaN, rivalsObserved: Infinity, dailyDemandObserved: '3', observedFractionEvents: 0 } })] }).rows;
	assert.deepEqual(exportPersist.OBSERVED_FIELDS.map(key => odd[key]), [0, 0.8, null, null, null]);
	assert.equal(run.rows[1].recommended, run.rows[1].recommendation.volume);
	assert.equal('observedFractionEvents' in run.rows[1].recommendation, false, 'the recommendation keeps the prediction fields only');
	assert.notEqual(run.rows[1].recommended, report35.volume, 'not the re-estimate\'s volume');
	assert.deepEqual(run.rows[0].recommendation, { volume: 100, floored: false, stopReason: 'horizon', horizonVolume: 100, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 16, daysToClear: 5, dailyDemand: 20, competingVolume: 3, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null });
	assert.deepEqual(run.totals, { costMil: 190, revenueMil: 310, profitMil: 120, km3: 0.3 });
	assert.deepEqual(Object.keys(run.context), ['34', '35']);
	assert.deepEqual(run.context[34], rows[0].context);

	// a floored 1 unit is a recommendation of nothing, shown for its figures; a row passed without base falls back to its report
	const floored = { volume: 1, floored: true, stopReason: 'roi', horizonVolume: 12, costPerItemMil: 8.8, revenuePerItemMil: 8.06, sellPriceMil: 9, profitPerItemMil: -0.74, dailyProfitMil: -0.9, daysToClear: 0.8, dailyDemand: 10, competingVolume: 7, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null };
	const [noBase] = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [{ ...copiedRow(37, 1, { report: floored }), base: undefined }] }).rows;
	assert.deepEqual(noBase.recommendation, floored);
	assert.equal(noBase.recommended, 1);
	assert.equal(noBase.recommendation.floored, true);

	assert.equal(exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(36, 0)] }), null, 'nothing to save');
	assert.equal(exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [] }), null);
});

// The run's predictions: one entry per row the table had, copied or not, from the factor-1 report.
test('buildRun: predictions for every row of the table from its factor-1 report, no context for the ones not copied', () => {
	const report = (over = {}) => ({ volume: 55, costPerItemMil: 2.5, revenuePerItemMil: 3.5, sellPriceMil: 3.9, profitPerItemMil: 1, dailyProfitMil: 9, daysToClear: 7.5, dailyDemand: 4, competingVolume: 1, floored: false, stopReason: 'roi', horizonVolume: 80, roi: 1.4, activeDaysFraction: 0.62, rivals: 1.9, share: 0.345, expectedRelists: 9.5, relistCostPerItemMil: 0.12, listRoi: 1.6, dailyProfitAtListingMil: 11, listPriceMil: 4.4, recentTradeCapMil: 3.8, recentTradeCapMaxMil: 4.1, filteredReason: null, ...over });
	// copied at factor 0.7: the report is the re-estimate for 40 units, the base the factor-1 recommendation of 55
	const copiedBase = report();
	const copiedReport = report({ volume: 40, costPerItemMil: 2, roi: 1.6, rivals: 0.5, dailyProfitMil: 8, listRoi: 2.1, dailyProfitAtListingMil: 20 });
	const copied = copiedRow(35, 40, { base: copiedBase, report: copiedReport, factor: 0.7 });
	const table = [
		{ typeId: 35, name: 'Item 35', isAlwaysShow: false, base: copiedBase, report: copiedReport },
		// shown but not copied
		{ typeId: 36, name: 'Item 36', isAlwaysShow: false, base: report({ volume: 12, roi: 1.9 }), report: report({ volume: 12, roi: 1.9 }) },
		// filtered out: 1 unit shown for its figures, the recommendation was to buy nothing
		{ typeId: 37, name: 'Item 37', isAlwaysShow: false, base: report({ volume: 1, floored: true, filteredReason: 'nothing to buy', roi: 0.8, activeDaysFraction: null }), report: report({ volume: 1, floored: true, filteredReason: 'nothing to buy', roi: 0.8, activeDaysFraction: null }) },
		// stocked (always-show), filtered; its report, not its base, is at another factor
		{ typeId: 38, name: 'Item 38', isAlwaysShow: true, base: report({ filteredReason: 'not profitable', share: 0.4, listRoi: 1.7 }), report: report({ volume: 80, filteredReason: 'not profitable', roi: 1.1 }) },
		// a row handed over without a base falls back to its report
		{ typeId: 39, name: 'Item 39', isAlwaysShow: false, report: report({ volume: 3, filteredReason: 'not profitable', daysToClear: NaN, rivals: '2', competingVolume: Infinity, share: NaN, expectedRelists: '3', relistCostPerItemMil: 0, listRoi: NaN, listPriceMil: '4' }) },
		// a filteredReason that is not a text saves as null
		{ typeId: 40, name: 'Item 40', isAlwaysShow: false, base: report({ filteredReason: '' }), report: report() },
		{ typeId: 41, name: 'Item 41', isAlwaysShow: false, base: report({ filteredReason: 5 }), report: report() },
	];
	const frozen = JSON.stringify([copied, table]);
	const run = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: table });
	assert.equal(JSON.stringify([copied, table]), frozen, 'inputs are not modified');

	assert.deepEqual(run.predictions.map(p => p.typeId), [35, 36, 37, 38, 39, 40, 41], 'every row of the table, in its order');
	assert.deepEqual(run.rows.map(r => r.typeId), [35], 'the orders are the copied rows only');
	assert.deepEqual(Object.keys(run.context), ['35'], 'no market context for a row that was not copied');
	assert.deepEqual(exportPersist.PREDICTION_EXTRA_FIELDS, ['roi', 'activeDaysFraction', 'rivals', 'share', 'listRoi', 'relistCostPerItemMil', 'expectedRelists', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil', 'observedFractionVolume']);
	assert.deepEqual(Object.keys(run.predictions[0]), ['typeId', 'name', 'isAlwaysShow', 'filteredReason', 'recommended', 'recommendation', ...exportPersist.PREDICTION_EXTRA_FIELDS, 'demandSpike', 'fillSpike', 'stocked']);
	for (const key of exportPersist.PREDICTION_FIELDS) assert.equal(key in run.predictions[0], false, `${key} is the recommendation's, not repeated beside it`);

	// the copied row: its prediction is the factor-1 base's, not the factor-0.7 report's the order was priced from
	assert.deepEqual(run.predictions[0], {
		typeId: 35, name: 'Item 35', isAlwaysShow: false, filteredReason: null, recommended: 55,
		recommendation: { volume: 55, floored: false, stopReason: 'roi', horizonVolume: 80, costPerItemMil: 2.5, revenuePerItemMil: 3.5, sellPriceMil: 3.9, profitPerItemMil: 1, dailyProfitMil: 9, daysToClear: 7.5, dailyDemand: 4, competingVolume: 1, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null },
		roi: 1.4, activeDaysFraction: 0.62, rivals: 1.9, share: 0.345, listRoi: 1.6, relistCostPerItemMil: 0.12, expectedRelists: 9.5,
		dailyProfitAtListingMil: 11, listPriceMil: 4.4, recentTradeCapMil: 3.8, recentTradeCapMaxMil: 4.1,
		observedFractionVolume: null, demandSpike: null, fillSpike: null, stocked: null,
	});
	// the listing-price figures are the base's, like the rest: the factor-0.7 report's (2.1, 20) is the order's, not the prediction
	assert.equal(run.rows[0].roi, undefined, 'the order rows are as they were');
	assert.equal(run.rows[0].costPerItemMil, 2, 'a row keeps the figures of the quantity copied');
	// a filtered row says why, and a floored one recommends 1 unit it flags as floored
	assert.equal(run.predictions[2].filteredReason, 'nothing to buy');
	assert.equal(run.predictions[2].recommendation.floored, true);
	assert.equal(run.predictions[2].activeDaysFraction, null, 'a report without the figure saves null');
	// a stocked row, with the base's share and ROI at the listing when a report has them
	assert.equal(run.predictions[3].isAlwaysShow, true);
	assert.equal(run.predictions[3].filteredReason, 'not profitable');
	assert.equal(run.predictions[3].recommended, 55, 'the base, not the report at 80');
	assert.equal(run.predictions[3].roi, 1.4);
	assert.deepEqual([run.predictions[3].share, run.predictions[3].listRoi], [0.4, 1.7]);
	// a row with no destination listing (or no profitable day) has no listing price or cap: null, not a gap in the shape
	const noListing = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: [{ typeId: 44, name: 'Item 44', isAlwaysShow: false, report: report({ listRoi: null, dailyProfitAtListingMil: null, listPriceMil: null, recentTradeCapMil: null, recentTradeCapMaxMil: null }) }] }).predictions[0];
	assert.deepEqual(['listRoi', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil'].map(key => noListing[key]), [null, null, null, null, null]);
	// no base: the report; numbers that are not finite numbers save null
	assert.equal(run.predictions[4].recommended, 3);
	assert.equal(run.predictions[4].filteredReason, 'not profitable');
	assert.deepEqual([run.predictions[4].rivals, run.predictions[4].recommendation.daysToClear, run.predictions[4].recommendation.competingVolume], [null, null, null]);
	assert.deepEqual([run.predictions[4].share, run.predictions[4].expectedRelists, run.predictions[4].relistCostPerItemMil], [null, null, 0], 'no relists is a 0 cost, not a missing one');
	assert.deepEqual([run.predictions[4].listRoi, run.predictions[4].listPriceMil, run.predictions[4].recentTradeCapMil], [null, null, 3.8]);
	// a report of M2 has no competingVolume: the recommendation keeps the key, null
	assert.equal(run.predictions[1].recommendation.competingVolume, 1, 'an older report keeps its figure');
	const noCompeting = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: [{ typeId: 43, name: 'Item 43', isAlwaysShow: false, report: { ...report(), competingVolume: undefined } }] }).predictions[0];
	assert.equal(noCompeting.recommendation.competingVolume, null);
	assert.equal('competingVolume' in noCompeting.recommendation, true, 'the key stays, so a reader finds the same shape in every run');
	assert.deepEqual([run.predictions[5].filteredReason, run.predictions[6].filteredReason], [null, null]);
	assert.equal(JSON.stringify(run.predictions).includes('NaN'), false);

	// a page that passes no allRows predicts the rows it copies
	const same = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied] });
	assert.deepEqual(same.predictions.map(p => p.typeId), [35]);
	// a table with no copied quantity still saves nothing
	assert.equal(exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(36, 0)], allRows: table }), null);
	// a row with no report at all is not a prediction
	const orphan = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: [...table, { typeId: 42, name: 'Item 42' }] });
	assert.equal(orphan.predictions.length, 7);
});

test('withId puts the id first and matches runId', async () => {
	const run = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(34, 100)] });
	const body = await exportPersist.withId(run);
	assert.equal(Object.keys(body)[0], 'id');
	assert.equal(body.id, await exportPersist.runId(run));
	assert.equal('id' in run, false, 'the run itself is not modified');
});

test('syncIsStale: some linked character never synced or synced over an hour ago', () => {
	const now = Date.parse('2026-11-19T12:00:00.000Z');
	const at = (minutesAgo) => new Date(now - minutesAgo * MINUTE).toISOString();
	const status = (...characters) => ({ characters: Object.fromEntries(characters.map((c, i) => [90000001 + i, c])), market: {} });
	assert.equal(exportPersist.SYNC_MAX_AGE_MS, 60 * MINUTE);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(5) }), now), false);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(59) }), now), false);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(61) }), now), true);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: null }), now), true, 'never synced');
	assert.equal(exportPersist.syncIsStale(status({}), now), true, 'no syncedAt at all');
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: 'garbage' }), now), true);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(5) }, { syncedAt: at(300) }), now), true, 'one stale character is enough');
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(5) }, { syncedAt: at(6) }), now), false);
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(300), running: true }), now), false, 'already syncing');
	assert.equal(exportPersist.syncIsStale(status(), now), false, 'no characters linked: nothing to sync');
	for (const odd of [null, undefined, {}, { error: 'not configured' }, [], 'x']) assert.equal(exportPersist.syncIsStale(odd, now), false, JSON.stringify(odd));
	assert.equal(exportPersist.syncIsStale(status({ syncedAt: at(30) }), now, 10 * MINUTE), true, 'the age is a parameter');
});

// ---- POST /api/runs

test('three identical posts leave one file with copyCount 3, and nothing else in it changes', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	assert.match(body.id, /^Jita-Amarr-2026-11-19T09:30:00\.000Z-[0-9a-f]{16}$/);

	const first = await app.post('/api/runs', body);
	assert.equal(first.status, 201);
	assert.deepEqual(first.json, { id: body.id, created: true, copyCount: 1, lastCopiedAt: T1 });
	const afterFirst = app.read(body.id);

	const second = await app.post('/api/runs', { ...body, copiedAt: T2 });
	assert.equal(second.status, 200);
	assert.deepEqual(second.json, { id: body.id, created: false, copyCount: 2, lastCopiedAt: T2 });
	const third = await app.post('/api/runs', { ...body, copiedAt: T3, rows: [...body.rows].reverse() });
	assert.deepEqual(third.json, { id: body.id, created: false, copyCount: 3, lastCopiedAt: T3 });

	const names = app.files();
	assert.deepEqual(names, [`${body.id}.json`], 'one file, no temp files');
	const saved = app.read(body.id);
	assert.equal(saved.copyCount, 3);
	assert.equal(saved.lastCopiedAt, T3);
	assert.equal(saved.copiedAt, T1, 'the first copy stays the run\'s copiedAt');
	assert.deepEqual({ ...saved, lastCopiedAt: T1, copyCount: 1 }, afterFirst, 'rows, totals and context are the first copy\'s');

	// a duplicate that arrives late does not move lastCopiedAt back
	const late = await app.post('/api/runs', { ...body, copiedAt: T1 });
	assert.deepEqual(late.json, { id: body.id, created: false, copyCount: 4, lastCopiedAt: T3 });
});

test('the saved file: exact shape, the context of every copied row, private modes', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	await app.post('/api/runs', body);
	const saved = app.read(body.id);

	assert.deepEqual(Object.keys(saved), ['id', 'copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'predictions', 'lastCopiedAt', 'copyCount', 'context']);
	assert.equal(saved.id, body.id);
	assert.equal(saved.copiedAt, T1);
	assert.equal(saved.reportGeneratedAt, G1);
	assert.deepEqual(saved.route, ROUTE);
	assert.equal(saved.horizonDays, 5);
	assert.deepEqual(saved.config, CONFIG);
	assert.deepEqual(saved.rows, body.rows);
	assert.deepEqual(saved.totals, body.totals);
	assert.deepEqual(saved.predictions, body.predictions);
	assert.equal(saved.lastCopiedAt, T1);
	assert.equal(saved.copyCount, 1);
	assert.deepEqual(Object.keys(saved.context).sort(), ['34', '35'], 'a context for every copied row');
	for (const typeId of ['34', '35']) {
		const entry = saved.context[typeId];
		assert.deepEqual(Object.keys(entry), ['src', 'dest', 'history']);
		assert.deepEqual(entry.src.sell.map(o => o.price), [100, 101]);
		assert.deepEqual(entry.dest.sell.map(o => o.price), [150, 160]);
		assert.deepEqual(entry.dest.buy.map(o => o.price), [40]);
		assert.deepEqual(entry.history.map(d => d.date), ['2026-11-17', '2026-11-18']);
	}

	const file = path.join(app.runsDir, `${body.id}.json`);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.equal(fs.statSync(app.runsDir).mode & 0o777, 0o700);
	// a bump keeps the modes
	await app.post('/api/runs', { ...body, copiedAt: T2 });
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('a changed quantity is a second file, a new reportGeneratedAt a third; the same orders in another order are one', async (t) => {
	const app = await startApp(t);
	const first = await makeBody();
	const changed = await makeBody({ rows: [copiedRow(34, 100), copiedRow(35, 41)], copiedAt: T2 });
	const newRun = await makeBody({ reportGeneratedAt: G2, copiedAt: T3 });
	const reordered = await makeBody({ rows: [copiedRow(35, 40), copiedRow(34, 100)], copiedAt: T3 });
	assert.equal(new Set([first.id, changed.id, newRun.id]).size, 3);
	assert.equal(reordered.id, first.id);

	assert.equal((await app.post('/api/runs', first)).status, 201);
	assert.equal((await app.post('/api/runs', changed)).status, 201);
	assert.equal((await app.post('/api/runs', newRun)).status, 201);
	assert.equal(app.files().length, 3);
	const again = await app.post('/api/runs', reordered);
	assert.deepEqual(again.json, { id: first.id, created: false, copyCount: 2, lastCopiedAt: T3 });
	assert.equal(app.files().length, 3);
	assert.equal(app.read(changed.id).copyCount, 1);
	assert.equal(app.read(newRun.id).copyCount, 1);
});

test('concurrent identical posts count every copy exactly once', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	const results = await Promise.all(Array.from({ length: 6 }, () => app.post('/api/runs', body)));
	assert.equal(results.filter(r => r.status === 201).length, 1);
	assert.equal(results.filter(r => r.status === 200).length, 5);
	assert.deepEqual(app.files(), [`${body.id}.json`]);
	assert.equal(app.read(body.id).copyCount, 6);
});

test('only the known fields are saved; id, lastCopiedAt and copyCount are the server\'s', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	body.copyCount = 99;
	body.lastCopiedAt = '2030-01-01T00:00:00.000Z';
	body.evil = { nested: true };
	body.rows[0].extra = 'x';
	body.route.extra = 'x';
	body.context[34].src.sell[0].type_id = 34;
	body.context[34].extra = [];
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201);
	const saved = app.read(body.id);
	assert.equal(saved.copyCount, 1);
	assert.equal(saved.lastCopiedAt, T1);
	assert.equal('evil' in saved, false);
	assert.equal('extra' in saved.rows[0], false);
	assert.equal('extra' in saved.route, false);
	assert.equal('type_id' in saved.context[34].src.sell[0], false);
	assert.equal('extra' in saved.context[34], false);
});

test('a row\'s recommendation (the factor-1 estimate) is saved with it, only its known keys', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	const recommendation = body.rows[0].recommendation;
	assert.deepEqual(Object.keys(recommendation), ['volume', 'floored', 'stopReason', 'horizonVolume', ...exportPersist.PREDICTION_FIELDS]);
	assert.deepEqual(recommendation, { volume: 100, floored: false, stopReason: 'horizon', horizonVolume: 100, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 16, daysToClear: 5, dailyDemand: 20, competingVolume: 3, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null });
	body.rows[0].recommendation = { ...recommendation, floored: true, stopReason: null, horizonVolume: null, sellPriceMil: null, extra: 'x' };
	body.rows[1].recommendation.stopReason = 'target';
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201, res.text);
	const saved = app.read(body.id);
	assert.deepEqual(Object.keys(saved.rows[0]).slice(5, 7), ['recommended', 'recommendation']);
	assert.deepEqual(saved.rows[0].recommendation, { ...recommendation, floored: true, stopReason: null, horizonVolume: null, sellPriceMil: null });
	assert.deepEqual(Object.keys(saved.rows[0].recommendation), ['volume', 'floored', 'stopReason', 'horizonVolume', ...exportPersist.PREDICTION_FIELDS], 'in the page\'s order, without the extra key');
	assert.equal(saved.rows[1].recommendation.stopReason, 'target');
	const listed = (await app.get('/api/runs')).json;
	assert.deepEqual(listed[0].rows[0].recommendation, saved.rows[0].recommendation, 'GET answers it too');
});

test('a row without a recommendation (an older page) is accepted and saved with recommendation null', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	delete body.rows[0].recommendation;
	body.rows[1].recommendation = null;
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201, res.text);
	const saved = app.read(body.id);
	assert.equal(saved.rows[0].recommendation, null);
	assert.equal(saved.rows[1].recommendation, null);
	assert.deepEqual(Object.keys(saved.rows[0]).slice(5, 7), ['recommended', 'recommendation']);
	assert.equal(saved.rows[0].recommended, 100);
});

test('a row\'s observed and competition figures are saved with it, in order; a row without them (an older page) saves nulls', async (t) => {
	const app = await startApp(t);
	const observed = { observedFractionEvents: 0.62, observedFractionVolume: 0.8, avgDaysIdle: 2.1, dailyDemandObserved: 23.5, rivalsObserved: 1.9 };
	// the share of demand, the rivals, the expected relists and what they cost per item (M2)
	const competition = { share: 0.4, rivals: 1.5, expectedRelists: 7.5, relistCostPerItemMil: 0.42 };
	// the ROI and the daily profit at the listing price, the listing price, the recent-trade cap and the max of the same days (M4)
	const listing = { listRoi: 2.6, dailyProfitAtListingMil: 12.5, listPriceMil: 4.2, recentTradeCapMil: 3.8, recentTradeCapMaxMil: 4.6 };
	const body = await makeBody({ rows: [copiedRow(34, 100, { report: { ...copiedRow(34, 100).report, ...observed, ...competition, ...listing, observedCoverage: { windowDays: 3 }, avgDaysIdleCensored: true }, soldBefore: { units: 15, sales: 2 } }), copiedRow(35, 40)] });
	assert.deepEqual(exportPersist.OBSERVED_FIELDS.map(key => body.rows[0][key]), Object.values(observed));
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => body.rows[0][key]), [...Object.values(competition), ...Object.values(listing)]);
	assert.deepEqual(exportPersist.SOLD_FIELDS.map(key => body.rows[0][key]), [15]);
	body.rows[0].extra = 'x';
	// the second row as an older page posts it: no observed keys, no sold-before key and no competition keys at all
	for (const key of [...exportPersist.OBSERVED_FIELDS, ...exportPersist.SOLD_FIELDS, ...exportPersist.ROW_EXTRA_FIELDS]) delete body.rows[1][key];
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201, res.text);
	const saved = app.read(body.id);
	const tail = [...exportPersist.OBSERVED_FIELDS, ...exportPersist.SOLD_FIELDS, ...exportPersist.ROW_EXTRA_FIELDS];
	assert.deepEqual(Object.keys(saved.rows[0]).slice(-tail.length), tail, 'after the prediction fields, in the page\'s order');
	assert.deepEqual(exportPersist.OBSERVED_FIELDS.map(key => saved.rows[0][key]), [0.62, 0.8, 2.1, 23.5, 1.9]);
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => saved.rows[0][key]), [0.4, 1.5, 7.5, 0.42, 2.6, 12.5, 4.2, 3.8, 4.6]);
	assert.equal(saved.rows[0].soldBeforeUnits, 15);
	assert.equal('extra' in saved.rows[0], false);
	assert.deepEqual(exportPersist.OBSERVED_FIELDS.map(key => saved.rows[1][key]), [null, null, null, null, null]);
	assert.equal(saved.rows[1].soldBeforeUnits, null);
	assert.deepEqual(exportPersist.ROW_EXTRA_FIELDS.map(key => saved.rows[1][key]), [null, null, null, null, null, null, null, null, null], 'absent saves null');
	assert.deepEqual(Object.keys(saved.rows[1]).slice(-tail.length), tail);
	const listed = (await app.get('/api/runs')).json;
	assert.equal(listed[0].rows[0].avgDaysIdle, 2.1, 'GET answers them too');
	assert.equal(listed[0].rows[0].expectedRelists, 7.5);
	assert.equal(listed[0].rows[0].recentTradeCapMaxMil, 4.6, 'the listing-price figures come back too');
});

// ---- predictions: every row of the table, not only the copied ones

// The rows of a table beyond the two copied ones: a shown one, a filtered one and a stocked one.
const tableRows = () => {
	const base = (over = {}) => ({ volume: 12, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 4, daysToClear: 3, dailyDemand: 5, competingVolume: 1, floored: false, stopReason: 'horizon', horizonVolume: 12, roi: 1.7, activeDaysFraction: 0.9, rivals: 0.4, share: 0.714, expectedRelists: 2, relistCostPerItemMil: 0.05, listRoi: 1.9, dailyProfitAtListingMil: 5, listPriceMil: 2.3, recentTradeCapMil: 2.2, recentTradeCapMaxMil: 2.5, filteredReason: null, ...over });
	return [
		{ typeId: 36, name: 'Item 36', isAlwaysShow: false, base: base(), report: base() },
		{ typeId: 37, name: 'Item 37', isAlwaysShow: false, base: base({ volume: 1, floored: true, filteredReason: 'nothing to buy', roi: 0.7 }), report: base({ volume: 1, floored: true, filteredReason: 'nothing to buy', roi: 0.7 }) },
		{ typeId: 38, name: 'Item 38', isAlwaysShow: true, base: base({ volume: 0, filteredReason: 'not profitable' }), report: base({ volume: 0, filteredReason: 'not profitable' }) },
	];
};
test('buildRun: at most MAX_PREDICTIONS predictions, the filtered rows dropped first (the last in the table first), the table order kept', () => {
	assert.equal(exportPersist.MAX_PREDICTIONS, MAX_PREDICTIONS);
	const report = (over = {}) => ({ volume: 5, costPerItemMil: 2, revenuePerItemMil: 3, sellPriceMil: 3.3, profitPerItemMil: 1, dailyProfitMil: 2, daysToClear: 4, dailyDemand: 2, competingVolume: 0, floored: false, stopReason: 'horizon', horizonVolume: 5, roi: 1.5, activeDaysFraction: 0.5, rivals: 0.2, filteredReason: null, ...over });
	const rowOf = (typeId, filtered) => ({ typeId, name: `Item ${typeId}`, isAlwaysShow: false, base: report(filtered ? { volume: 1, floored: true, filteredReason: 'nothing to buy' } : {}), report: report() });
	// 1,001 filtered rows first, then 5,000 shown: one over the cap
	const table = [];
	for (let typeId = 1; typeId <= 1001; typeId++) table.push(rowOf(typeId, true));
	for (let typeId = 1002; typeId <= 6001; typeId++) table.push(rowOf(typeId, false));
	const copied = copiedRow(1002, 5, { base: table[1001].base, report: table[1001].report });
	const run = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: table });
	assert.equal(run.predictions.length, MAX_PREDICTIONS);
	assert.equal(run.predictions.filter(p => p.filteredReason === null).length, 5000, 'every shown row is kept');
	assert.equal(run.predictions.filter(p => p.filteredReason !== null).length, 1000, 'the filtered rows fill what is left');
	assert.equal(run.predictions.some(p => p.typeId === 1001), false, 'the last filtered row in the table is the one dropped');
	assert.deepEqual(run.predictions.slice(0, 3).map(p => p.typeId), [1, 2, 3], 'the table order is kept');
	assert.equal(run.predictions[run.predictions.length - 1].typeId, 6001);
	// shown rows alone over the cap: the last of them go
	const allShown = [];
	for (let typeId = 1; typeId <= MAX_PREDICTIONS + 2; typeId++) allShown.push(rowOf(typeId, false));
	const run2 = exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copiedRow(1, 5, { base: allShown[0].base, report: allShown[0].report })], allRows: allShown });
	assert.equal(run2.predictions.length, MAX_PREDICTIONS);
	assert.equal(run2.predictions[MAX_PREDICTIONS - 1].typeId, MAX_PREDICTIONS);
	// under the cap nothing changes
	assert.equal(exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows: [copied], allRows: table.slice(0, 10) }).predictions.length, 10);
});

const makeBodyWithTable = async (over = {}) => {
	const rows = [copiedRow(34, 100), copiedRow(35, 40)];
	return makeBody({ rows, allRows: [...rows, ...tableRows()], ...over });
};

test('predictions: the page\'s run keeps every row of the table, copied or not, in the saved file', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	assert.deepEqual(body.predictions.map(p => p.typeId), [34, 35, 36, 37, 38]);
	assert.deepEqual(body.rows.map(r => r.typeId), [34, 35], 'the orders are the copied rows');
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201, res.text);

	const saved = app.read(body.id);
	assert.deepEqual(saved.predictions, body.predictions);
	assert.deepEqual(saved.predictions[3], {
		typeId: 37, name: 'Item 37', isAlwaysShow: false, filteredReason: 'nothing to buy', recommended: 1,
		recommendation: { volume: 1, floored: true, stopReason: 'horizon', horizonVolume: 12, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 4, daysToClear: 3, dailyDemand: 5, competingVolume: 1, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null },
		roi: 0.7, activeDaysFraction: 0.9, rivals: 0.4, share: 0.714, listRoi: 1.9, relistCostPerItemMil: 0.05, expectedRelists: 2,
		dailyProfitAtListingMil: 5, listPriceMil: 2.3, recentTradeCapMil: 2.2, recentTradeCapMaxMil: 2.5,
		observedFractionVolume: null, demandSpike: null, fillSpike: null, stocked: null,
	});
	assert.equal(saved.predictions[4].isAlwaysShow, true);
	assert.deepEqual(Object.keys(saved.context).sort(), ['34', '35'], 'context stays keyed by the copied rows');
	assert.deepEqual(saved.rows.map(r => r.typeId), [34, 35]);
	// GET leaves them out unless asked: they are the bulk of a run once the context is gone, and no page reads them
	const plain = (await app.get('/api/runs')).json[0];
	assert.equal('predictions' in plain, false);
	assert.deepEqual(Object.keys(plain), ['id', 'copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'lastCopiedAt', 'copyCount']);
	assert.equal('predictions' in (await app.get('/api/runs?context=1')).json[0], false, 'the context is a separate ask');
	assert.equal('predictions' in (await app.get('/api/runs?predictions=0')).json[0], false);
	assert.equal('predictions' in (await app.get('/api/runs?predictions=true')).json[0], false, 'only 1 asks, as for the context');
	const asked = (await app.get('/api/runs?predictions=1')).json[0];
	assert.deepEqual(asked.predictions, body.predictions);
	assert.equal('context' in asked, false, 'asking for the predictions does not bring the context');
	assert.deepEqual(Object.keys(asked), ['id', 'copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'predictions', 'lastCopiedAt', 'copyCount']);
	const both = (await app.get('/api/runs?context=1&predictions=1')).json[0];
	assert.deepEqual([both.predictions, Object.keys(both.context).sort()], [body.predictions, ['34', '35']]);
	// the store's own list takes the same two options
	const store = createRunStore({ dataDir: app.dataDir, log: makeLog() });
	assert.equal('predictions' in store.list()[0], false);
	assert.deepEqual(store.list({ predictions: true })[0].predictions, body.predictions);
	assert.deepEqual(store.list({ predictions: true, context: true })[0].predictions, body.predictions);
});

test('predictions: a run without them (an older page) still saves, and has none', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	delete body.predictions;
	const res = await app.post('/api/runs', body);
	assert.equal(res.status, 201, res.text);
	const saved = app.read(body.id);
	assert.equal('predictions' in saved, false, 'absent, not an empty list: a table with no rows is not the same as an older page');
	assert.deepEqual(Object.keys(saved), ['id', 'copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'lastCopiedAt', 'copyCount', 'context']);
	assert.equal('predictions' in (await app.get('/api/runs?predictions=1')).json[0], false, 'asked for, still none');
	// an empty list is a table with nothing in it, and is kept as that
	const empty = await makeBody({ copiedAt: T2, reportGeneratedAt: G2 });
	empty.predictions = [];
	assert.equal((await app.post('/api/runs', empty)).status, 201);
	assert.deepEqual(app.read(empty.id).predictions, []);
});

test('predictions: a prediction from before the relist figures (P5.1 page) saves them as null; the other extras are still required', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	const older = structuredClone(body);
	for (const entry of older.predictions) { delete entry.relistCostPerItemMil; delete entry.expectedRelists; }
	assert.equal((await app.post('/api/runs', older)).status, 201);
	const saved = app.read(body.id).predictions;
	assert.deepEqual(saved.map(p => [p.relistCostPerItemMil, p.expectedRelists]), saved.map(() => [null, null]));
	assert.deepEqual(Object.keys(saved[0]), ['typeId', 'name', 'isAlwaysShow', 'filteredReason', 'recommended', 'recommendation', ...exportPersist.PREDICTION_EXTRA_FIELDS, 'demandSpike', 'fillSpike', 'stocked']);
	assert.equal(saved[2].share, body.predictions[2].share, 'the figures it did send are kept');
	// a non-number is still refused (the validation table has those), and a recommendation still needs its prediction fields,
	// competingVolume among them: null from a page of M2, a number from an older one
	const noCompeting = structuredClone(body);
	delete noCompeting.predictions[0].recommendation.competingVolume;
	const res = await app.post('/api/runs', noCompeting);
	assert.equal(res.status, 400);
	assert.match(res.json.detail, /predictions\[0\]\.recommendation\.competingVolume/);
});

test('predictions: a prediction from before the listing-price figures (M2 page) saves them as null', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	const older = structuredClone(body);
	const listing = ['listRoi', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil'];
	for (const entry of older.predictions) for (const key of listing) delete entry[key];
	assert.equal((await app.post('/api/runs', older)).status, 201);
	const saved = app.read(body.id).predictions;
	assert.deepEqual(saved.map(p => listing.map(key => p[key])), saved.map(() => [null, null, null, null, null]));
	assert.deepEqual(Object.keys(saved[0]), ['typeId', 'name', 'isAlwaysShow', 'filteredReason', 'recommended', 'recommendation', ...exportPersist.PREDICTION_EXTRA_FIELDS, 'demandSpike', 'fillSpike', 'stocked']);
	assert.equal(saved[3].relistCostPerItemMil, body.predictions[3].relistCostPerItemMil, 'the figures it did send are kept');
});

test('predictions: only the known keys are kept, in the page\'s order', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	const noisy = structuredClone(body);
	// the flat prediction fields an earlier page sent beside the recommendation are accepted and dropped, whatever they hold
	const flat = Object.fromEntries(exportPersist.PREDICTION_FIELDS.map(key => [key, key === 'daysToClear' ? 'later' : 1]));
	noisy.predictions[2] = { extra: 'x', ...noisy.predictions[2], ...flat, other: { deep: 1 } };
	noisy.predictions[2].recommendation.extra = 'y';
	assert.equal((await app.post('/api/runs', noisy)).status, 201);
	const saved = app.read(body.id);
	assert.deepEqual(saved.predictions[2], body.predictions[2]);
	assert.deepEqual(Object.keys(saved.predictions[2]), ['typeId', 'name', 'isAlwaysShow', 'filteredReason', 'recommended', 'recommendation', ...exportPersist.PREDICTION_EXTRA_FIELDS, 'demandSpike', 'fillSpike', 'stocked']);
	assert.deepEqual(saved.predictions[2].recommendation, body.predictions[2].recommendation);
});

test('predictions: the spike cap\'s cut day and pair and the uncapped demands round-trip through save and list; an older page\'s entry saves them as null', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	const spiked = structuredClone(body);
	const demandSpike = { date: '2026-11-18', volume: 75455, highVolume: 80000, orderCount: 12, countedAs: 900 };
	const fillSpike = { date: '2026-12-15', units: 3000, countedAs: 450 };
	const oldFillSpike = { from: '2026-11-19T14:00:00.000Z', to: '2026-11-19T15:00:00.000Z', units: 300, countedAs: 15 };
	spiked.predictions[0].demandSpike = demandSpike;
	spiked.predictions[0].fillSpike = fillSpike;
	spiked.predictions[1].fillSpike = oldFillSpike;
	spiked.predictions[1].demandSpike = { ...demandSpike, orderCount: null };
	spiked.predictions[0].recommendation.dailyDemandModelUncapped = 4000.5;
	spiked.predictions[0].recommendation.dailyDemandObservedUncapped = null;
	spiked.rows[0].dailyDemandModelUncapped = 4000.5;
	assert.equal((await app.post('/api/runs', spiked)).status, 201);
	const store = createRunStore({ dataDir: app.dataDir, log: makeLog() });
	const [run] = store.list({ predictions: true });
	assert.deepEqual(run.predictions[0].demandSpike, demandSpike);
	assert.deepEqual(run.predictions[0].fillSpike, fillSpike);
	assert.equal(run.predictions[1].demandSpike.orderCount, null);
	assert.deepEqual(run.predictions[1].fillSpike, oldFillSpike, 'the older {from, to} shape is kept as it came');
	assert.equal(run.predictions[2].fillSpike, null);
	assert.equal(run.predictions[0].recommendation.dailyDemandModelUncapped, 4000.5);
	assert.equal(run.predictions[0].recommendation.dailyDemandObservedUncapped, null);
	assert.equal(run.rows[0].dailyDemandModelUncapped, 4000.5);
	assert.equal(run.predictions[2].demandSpike, null);

	// a page from before them sends none of it
	const older = await makeBodyWithTable({ copiedAt: T2, reportGeneratedAt: G2 });
	for (const entry of older.predictions) { delete entry.demandSpike; delete entry.fillSpike; delete entry.recommendation.dailyDemandModelUncapped; delete entry.recommendation.dailyDemandObservedUncapped; }
	for (const row of older.rows) { delete row.dailyDemandModelUncapped; delete row.dailyDemandObservedUncapped; delete row.recommendation.dailyDemandModelUncapped; delete row.recommendation.dailyDemandObservedUncapped; }
	assert.equal((await app.post('/api/runs', older)).status, 201);
	const saved = app.read(older.id);
	assert.deepEqual(saved.predictions.map(p => [p.demandSpike, p.fillSpike, p.recommendation.dailyDemandModelUncapped, p.recommendation.dailyDemandObservedUncapped]), saved.predictions.map(() => [null, null, null, null]));
	assert.deepEqual([saved.rows[0].dailyDemandModelUncapped, saved.rows[0].dailyDemandObservedUncapped], [null, null]);
});

test('predictions: the run id covers the copied rows only, so other predictions are the same run and bump copyCount', async (t) => {
	const app = await startApp(t);
	const plain = await makeBody();
	const table = await makeBodyWithTable();
	const other = await makeBodyWithTable({ allRows: tableRows() });
	assert.equal(table.id, plain.id);
	assert.equal(other.id, plain.id);
	assert.notDeepEqual(table.predictions, plain.predictions);
	assert.equal(await exportPersist.runId({ ...table, predictions: [] }), table.id);

	assert.equal((await app.post('/api/runs', plain)).status, 201);
	const again = await app.post('/api/runs', { ...table, copiedAt: T2 });
	assert.deepEqual(again.json, { id: plain.id, created: false, copyCount: 2, lastCopiedAt: T2 });
	assert.equal((await app.post('/api/runs', { ...other, copiedAt: T3 })).json.copyCount, 3);
	assert.deepEqual(app.files(), [`${plain.id}.json`]);
	// the file is the first copy's, as for the rows: a later copy only moves the counters
	assert.deepEqual(app.read(plain.id).predictions, plain.predictions);
});

test('predictions: at most MAX_PREDICTIONS, and a run of that many fits RUNS_MAX_BYTES', async (t) => {
	assert.equal(MAX_PREDICTIONS, 6000);
	const app = await startApp(t);
	const body = await makeBody();
	const entry = structuredClone(body.predictions[0]);
	const make = (n) => Array.from({ length: n }, (_, i) => ({ ...entry, typeId: 100000 + i, name: `Item ${100000 + i}` }));

	const tooMany = await app.post('/api/runs', { ...body, predictions: Array.from({ length: MAX_PREDICTIONS + 1 }, () => ({})) });
	assert.equal(tooMany.status, 400);
	assert.match(tooMany.json.detail, /predictions has more than 6000 entries/);
	assert.deepEqual(app.files(), []);

	// an entry is the recommendation (its figures once), eleven extras and the spike cap's two fields: about 710 here with them null, about 760 with real names and figures
	assert.ok(JSON.stringify(entry).length < 750, `${JSON.stringify(entry).length} bytes an entry`);
	const full = { ...body, predictions: make(MAX_PREDICTIONS) };
	const res = await app.post('/api/runs', full);
	assert.equal(res.status, 201, res.text);
	assert.equal(app.read(body.id).predictions.length, MAX_PREDICTIONS);
	const size = fs.statSync(path.join(app.runsDir, `${body.id}.json`)).size;
	assert.ok(size < RUNS_MAX_BYTES * 0.9, `the saved file (${size} bytes) leaves room for rows and context under the size limit`);
});

// ---- the seller: whose ledger the run's fee rates came from (the export page's "seller" input)

test('buildRun: sellerId sits beside horizonDays, a character id or null, and a caller that leaves it out saves null', async () => {
	const rows = [copiedRow(34, 100)];
	const build = (extra) => exportPersist.buildRun({ copiedAt: T1, reportGeneratedAt: G1, route: ROUTE, horizonDays: 5, config: CONFIG, rows, ...extra });
	assert.equal(build({ sellerId: 90000002 }).sellerId, 90000002);
	assert.deepEqual(Object.keys(build({ sellerId: 90000002 })).slice(2, 5), ['route', 'horizonDays', 'sellerId']);
	assert.equal(build({}).sellerId, null, 'left out: null, as the page sends it with no server or no linked character');
	assert.equal(build({ sellerId: null }).sellerId, null);
	for (const odd of ['90000002', 0, -4, 2.5, NaN, Infinity, {}]) assert.equal(build({ sellerId: odd }).sellerId, null, String(odd));
	// the seller is no part of the run's id: the same orders copied for another seller are the same run
	assert.equal(await exportPersist.runId(build({ sellerId: 90000001 })), await exportPersist.runId(build({ sellerId: 90000002 })));
});

test('POST /api/runs saves the seller beside horizonDays and GET lists it; absent or null saves null', async (t) => {
	const app = await startApp(t);
	const named = await makeBody({ sellerId: 90000002 });
	assert.equal(named.sellerId, 90000002);
	assert.equal((await app.post('/api/runs', named)).status, 201);
	assert.equal(app.read(named.id).sellerId, 90000002);
	assert.equal((await app.get('/api/runs')).json[0].sellerId, 90000002, 'the list carries it');

	// a page from before the input sends none: allowed, saved as null
	const old = await makeBody({ rows: [copiedRow(34, 50)], copiedAt: T2, reportGeneratedAt: G2 });
	delete old.sellerId;
	assert.equal((await app.post('/api/runs', old)).status, 201);
	assert.equal(app.read(old.id).sellerId, null);
	// ...and null (no server to ask, no character linked) is what the page sends then
	const none = await makeBody({ rows: [copiedRow(34, 60)], copiedAt: T2, reportGeneratedAt: G2, sellerId: null });
	assert.equal(none.sellerId, null);
	assert.equal((await app.post('/api/runs', none)).status, 201);
	assert.equal(app.read(none.id).sellerId, null);
	assert.deepEqual((await app.get('/api/runs')).json.map(r => [r.id, r.sellerId]).sort(), [[named.id, 90000002], [old.id, null], [none.id, null]].sort());
});

test('a run file saved before the seller input still lists and takes another copy', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	await app.post('/api/runs', body);
	// the file as the server wrote it before: no sellerId
	const file = path.join(app.runsDir, `${body.id}.json`);
	const { sellerId, ...older } = JSON.parse(fs.readFileSync(file, 'utf8'));
	fs.writeFileSync(file, JSON.stringify(older) + '\n');
	const listed = (await app.get('/api/runs')).json;
	assert.equal(listed.length, 1);
	assert.equal('sellerId' in listed[0], false, 'listed as it was saved: the field is simply absent');
	assert.equal(listed[0].horizonDays, 5);
	// the same orders copied again bump the counters and leave the file's other fields alone
	const again = await app.post('/api/runs', { ...body, copiedAt: T2 });
	assert.deepEqual(again.json, { id: body.id, created: false, copyCount: 2, lastCopiedAt: T2 });
	assert.equal('sellerId' in app.read(body.id), false);
});

// ---- validation

const bodyCases = [
	['copiedAt that is not a time', b => { b.copiedAt = 'yesterday'; }, /copiedAt/],
	['copiedAt with no milliseconds', b => { b.copiedAt = '2026-11-19T10:00:00Z'; }, /copiedAt/],
	['copiedAt on a day that does not exist', b => { b.copiedAt = '2026-02-31T00:00:00.000Z'; }, /copiedAt/],
	['missing reportGeneratedAt', b => { delete b.reportGeneratedAt; }, /reportGeneratedAt/],
	['missing route', b => { delete b.route; }, /route/],
	['a route name that is a path', b => { b.route.start = '../evil'; }, /route\.start/],
	['a route name with a dash', b => { b.route.end = 'Jita-Amarr'; }, /route\.end/],
	['a route name that is a number', b => { b.route.end = 5; }, /route\.end/],
	['a missing route name', b => { delete b.route.start; }, /route\.start/],
	['a station id that is text', b => { b.route.startStationId = '60003760'; }, /startStationId/],
	['a region id of zero', b => { b.route.endRegionId = 0; }, /endRegionId/],
	['horizonDays of 0', b => { b.horizonDays = 0; }, /horizonDays/],
	['horizonDays of 2.5', b => { b.horizonDays = 2.5; }, /horizonDays/],
	['sellerId as text', b => { b.sellerId = '90000002'; }, /sellerId/],
	['sellerId of 0', b => { b.sellerId = 0; }, /sellerId/],
	['sellerId of 2.5', b => { b.sellerId = 2.5; }, /sellerId/],
	['sellerId that is not finite', b => { b.sellerId = 'Infinity'; }, /sellerId/],
	['sellerId that is an object', b => { b.sellerId = {}; }, /sellerId/],
	['a config key missing', b => { delete b.config.MIN_ROI; }, /config\.MIN_ROI/],
	['a config value that is text', b => { b.config.SELL_TAX = '0.1'; }, /config\.SELL_TAX/],
	['rows that are not an array', b => { b.rows = {}; }, /rows/],
	['no rows', b => { b.rows = []; }, /rows must not be empty/],
	['a row that is not an object', b => { b.rows[0] = 5; }, /rows\[0\]/],
	['a type listed twice', b => { b.rows[1].typeId = b.rows[0].typeId; }, /listed twice/],
	['a typeId of 0', b => { b.rows[0].typeId = 0; }, /rows\[0\]\.typeId/],
	['qty 0', b => { b.rows[0].qty = 0; }, /rows\[0\]\.qty/],
	['qty 1.5', b => { b.rows[0].qty = 1.5; }, /rows\[0\]\.qty/],
	['qty as text', b => { b.rows[0].qty = '10'; }, /rows\[0\]\.qty/],
	['an empty name', b => { b.rows[0].name = ''; }, /rows\[0\]\.name/],
	['a negative factor', b => { b.rows[0].factor = -1; }, /rows\[0\]\.factor/],
	['a prediction field missing', b => { delete b.rows[0].costPerItemMil; }, /rows\[0\]\.costPerItemMil/],
	['a prediction field as text', b => { b.rows[1].daysToClear = '5'; }, /rows\[1\]\.daysToClear/],
	['an observed fraction as text', b => { b.rows[0].observedFractionEvents = '0.5'; }, /rows\[0\]\.observedFractionEvents/],
	['an observed demand that is not finite', b => { b.rows[1].dailyDemandObserved = 'Infinity'; }, /rows\[1\]\.dailyDemandObserved/],
	['a sold-before count as text', b => { b.rows[0].soldBeforeUnits = '15'; }, /rows\[0\]\.soldBeforeUnits/],
	['an avgDaysIdle that is an object', b => { b.rows[0].avgDaysIdle = {}; }, /rows\[0\]\.avgDaysIdle/],
	['a row share as text', b => { b.rows[0].share = '0.5'; }, /rows\[0\]\.share/],
	['a row rivals that is not finite', b => { b.rows[1].rivals = 'Infinity'; }, /rows\[1\]\.rivals/],
	['a row expectedRelists that is an object', b => { b.rows[0].expectedRelists = {}; }, /rows\[0\]\.expectedRelists/],
	['a row relistCostPerItemMil as text', b => { b.rows[1].relistCostPerItemMil = '0.4'; }, /rows\[1\]\.relistCostPerItemMil/],
	['a row listRoi as text', b => { b.rows[0].listRoi = '2.6'; }, /rows\[0\]\.listRoi/],
	['a row dailyProfitAtListingMil that is an object', b => { b.rows[1].dailyProfitAtListingMil = {}; }, /rows\[1\]\.dailyProfitAtListingMil/],
	['a row listPriceMil as text', b => { b.rows[0].listPriceMil = '4.2'; }, /rows\[0\]\.listPriceMil/],
	['a row recentTradeCapMil that is not finite', b => { b.rows[1].recentTradeCapMil = 'Infinity'; }, /rows\[1\]\.recentTradeCapMil/],
	['a row recentTradeCapMaxMil as text', b => { b.rows[0].recentTradeCapMaxMil = '4.6'; }, /rows\[0\]\.recentTradeCapMaxMil/],
	['a recommendation that is not an object', b => { b.rows[0].recommendation = 5; }, /rows\[0\]\.recommendation/],
	['a recommendation floored as text', b => { b.rows[0].recommendation.floored = 'yes'; }, /rows\[0\]\.recommendation\.floored/],
	['a recommendation without floored', b => { delete b.rows[0].recommendation.floored; }, /recommendation\.floored/],
	['a recommendation stopReason that is not one', b => { b.rows[1].recommendation.stopReason = 'maybe'; }, /rows\[1\]\.recommendation\.stopReason/],
	['a recommendation without stopReason', b => { delete b.rows[0].recommendation.stopReason; }, /recommendation\.stopReason/],
	['a recommendation volume that is negative', b => { b.rows[0].recommendation.volume = -1; }, /recommendation\.volume/],
	['a recommendation volume of 2.5', b => { b.rows[0].recommendation.volume = 2.5; }, /recommendation\.volume/],
	['a recommendation horizonVolume as text', b => { b.rows[0].recommendation.horizonVolume = '5'; }, /recommendation\.horizonVolume/],
	['a recommendation prediction field as text', b => { b.rows[0].recommendation.dailyProfitMil = '16'; }, /recommendation\.dailyProfitMil/],
	['missing totals', b => { delete b.totals; }, /totals/],
	['a totals value that is null', b => { b.totals.profitMil = null; }, /totals\.profitMil/],
	['missing context', b => { delete b.context; }, /context/],
	['context missing for a copied row', b => { delete b.context[35]; }, /context\.35/],
	['context for a row that was not copied', b => { b.context[999] = structuredClone(b.context[34]); }, /context\.999/],
	['a context key that is not a type id', b => { b.context.abc = {}; }, /context\.abc/],
	['a book side with no list', b => { delete b.context[34].dest.buy; }, /context\.34\.dest\.buy/],
	['a book side 21 deep', b => { b.context[34].src.sell = Array.from({ length: 21 }, (_, i) => ord(i, 100 + i)); }, /more than 20/],
	['an order price as text', b => { b.context[34].src.sell[0].price = '100'; }, /price/],
	['an order that is not an object', b => { b.context[34].src.sell[0] = 3; }, /src\.sell\[0\]/],
	['history that is not a list', b => { b.context[34].history = 'x'; }, /history/],
	['history of 401 days', b => { b.context[34].history = Array.from({ length: 401 }, () => day('2026-11-18')); }, /more than 400/],
	['a history date that is a number', b => { b.context[34].history[0].date = 20261118; }, /date/],
	['predictions that are not an array', b => { b.predictions = {}; }, /predictions must be an array/],
	['predictions that are null', b => { b.predictions = null; }, /predictions must be an array/],
	['a prediction that is not an object', b => { b.predictions[0] = 5; }, /predictions\[0\]/],
	['a prediction with a typeId of 0', b => { b.predictions[0].typeId = 0; }, /predictions\[0\]\.typeId/],
	['a prediction with an empty name', b => { b.predictions[1].name = ''; }, /predictions\[1\]\.name/],
	['a prediction with isAlwaysShow as text', b => { b.predictions[0].isAlwaysShow = 'false'; }, /predictions\[0\]\.isAlwaysShow/],
	['a prediction without isAlwaysShow', b => { delete b.predictions[0].isAlwaysShow; }, /predictions\[0\]\.isAlwaysShow/],
	['a prediction with a filteredReason that is a number', b => { b.predictions[0].filteredReason = 5; }, /predictions\[0\]\.filteredReason/],
	['a prediction with an empty filteredReason', b => { b.predictions[0].filteredReason = ''; }, /predictions\[0\]\.filteredReason/],
	['a prediction with recommended 2.5', b => { b.predictions[0].recommended = 2.5; }, /predictions\[0\]\.recommended/],
	['a prediction recommendation floored as text', b => { b.predictions[0].recommendation.floored = 'no'; }, /predictions\[0\]\.recommendation\.floored/],
	['a prediction recommendation stopReason that is not one', b => { b.predictions[1].recommendation.stopReason = 'maybe'; }, /predictions\[1\]\.recommendation\.stopReason/],
	['a prediction roi as text', b => { b.predictions[0].roi = '1.4'; }, /predictions\[0\]\.roi/],
	['a prediction share as text', b => { b.predictions[1].share = '0.4'; }, /predictions\[1\]\.share/],
	['a prediction listRoi that is an object', b => { b.predictions[0].listRoi = {}; }, /predictions\[0\]\.listRoi/],
	['a prediction expectedRelists as text', b => { b.predictions[0].expectedRelists = '6'; }, /predictions\[0\]\.expectedRelists/],
	['a prediction relistCostPerItemMil as text', b => { b.predictions[1].relistCostPerItemMil = '0.4'; }, /predictions\[1\]\.relistCostPerItemMil/],
	['a prediction dailyProfitAtListingMil as text', b => { b.predictions[0].dailyProfitAtListingMil = '12'; }, /predictions\[0\]\.dailyProfitAtListingMil/],
	['a prediction listPriceMil that is an object', b => { b.predictions[1].listPriceMil = {}; }, /predictions\[1\]\.listPriceMil/],
	['a prediction recentTradeCapMil as text', b => { b.predictions[0].recentTradeCapMil = '3.8'; }, /predictions\[0\]\.recentTradeCapMil/],
	['a prediction recentTradeCapMaxMil that is not finite', b => { b.predictions[1].recentTradeCapMaxMil = 'Infinity'; }, /predictions\[1\]\.recentTradeCapMaxMil/],
	['a prediction recommendation field as text', b => { b.predictions[0].recommendation.daysToClear = '5'; }, /predictions\[0\]\.recommendation\.daysToClear/],
	['a prediction recommendation field missing', b => { delete b.predictions[1].recommendation.dailyDemand; }, /predictions\[1\]\.recommendation\.dailyDemand/],
	['a prediction recommendation volume of 2.5', b => { b.predictions[0].recommendation.volume = 2.5; }, /predictions\[0\]\.recommendation\.volume/],
	['a prediction demandSpike that is not an object', b => { b.predictions[0].demandSpike = 5; }, /predictions\[0\]\.demandSpike/],
	['a prediction demandSpike with a missing key', b => { b.predictions[0].demandSpike = { date: '2026-11-18', volume: 75455, highVolume: 80000, orderCount: 12 }; }, /predictions\[0\]\.demandSpike must have exactly the keys/],
	['a prediction demandSpike with an extra key', b => { b.predictions[0].demandSpike = { date: '2026-11-18', volume: 1, highVolume: 1, orderCount: 1, countedAs: 1, more: 1 }; }, /predictions\[0\]\.demandSpike must have exactly the keys/],
	['a prediction demandSpike with a date that is not a day', b => { b.predictions[0].demandSpike = { date: '11-18', volume: 1, highVolume: 1, orderCount: null, countedAs: 1 }; }, /predictions\[0\]\.demandSpike\.date/],
	['a prediction demandSpike with a volume as text', b => { b.predictions[0].demandSpike = { date: '2026-11-18', volume: '1', highVolume: 1, orderCount: null, countedAs: 1 }; }, /predictions\[0\]\.demandSpike\.volume/],
	['a prediction fillSpike with a date that is not a day', b => { b.predictions[0].fillSpike = { date: '12-15', units: 3000, countedAs: 450 }; }, /predictions\[0\]\.fillSpike\.date/],
	['a prediction fillSpike with countedAs as text', b => { b.predictions[0].fillSpike = { date: '2026-12-15', units: 3000, countedAs: '450' }; }, /predictions\[0\]\.fillSpike\.countedAs/],
	['a prediction fillSpike with an extra key', b => { b.predictions[0].fillSpike = { date: '2026-12-15', units: 3000, countedAs: 450, more: 1 }; }, /predictions\[0\]\.fillSpike must have exactly the keys/],
	['a prediction fillSpike with a time that is not a stamp', b => { b.predictions[0].fillSpike = { from: 'noon', to: '2026-11-19T15:00:00.000Z', units: 300, countedAs: 15 }; }, /predictions\[0\]\.fillSpike\.from/],
	['a prediction fillSpike with units not finite', b => { b.predictions[0].fillSpike = { from: '2026-11-19T14:00:00.000Z', to: '2026-11-19T15:00:00.000Z', units: null, countedAs: 15 }; }, /predictions\[0\]\.fillSpike\.units/],
	['a prediction recommendation dailyDemandModelUncapped as text', b => { b.predictions[0].recommendation.dailyDemandModelUncapped = '5'; }, /predictions\[0\]\.recommendation\.dailyDemandModelUncapped/],
	['a type listed twice in predictions', b => { b.predictions[1].typeId = b.predictions[0].typeId; }, /predictions\[1\]\.typeId .* listed twice/],
];
for (const [label, mutate, detail] of bodyCases) {
	test(`POST /api/runs refuses ${label} with 400 and saves nothing`, async (t) => {
		const app = await startApp(t);
		const body = structuredClone(await makeBody());
		mutate(body);
		const res = await app.post('/api/runs', body);
		assert.equal(res.status, 400, res.text);
		assert.equal(res.json.error, 'bad request');
		assert.match(res.json.detail, detail);
		assert.deepEqual(app.files(), []);
	});
}

test('POST /api/runs refuses a wrong or missing id (and writes nowhere else)', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	const other = await makeBody({ rows: [copiedRow(34, 999)] });
	const cases = [
		['missing', (() => { const b = { ...body }; delete b.id; return b; })()],
		['from other content', { ...body, id: other.id }],
		['not a string', { ...body, id: 7 }],
		['a path', { ...body, id: '../../evil' }],
		['the right id with a suffix', { ...body, id: `${body.id}x` }],
	];
	for (const [label, b] of cases) {
		const res = await app.post('/api/runs', b);
		assert.equal(res.status, 400, label);
		assert.match(res.json.detail, /id does not match the content/, label);
	}
	assert.deepEqual(app.files(), []);
	assert.deepEqual(fs.readdirSync(path.dirname(app.dataDir)).filter(name => name !== 'data'), [], 'nothing outside the data directory');
	// and the one with the right id is accepted
	assert.equal((await app.post('/api/runs', body)).status, 201);
});

test('POST /api/runs refuses bodies that are not objects', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	const cases = [
		['an array', '[]'],
		['null', 'null'],
		['a bare string', '"run"'],
		['broken JSON', '{"id": '],
		['a number', '5'],
	];
	for (const [label, text] of cases) {
		const res = await app.post('/api/runs', text);
		assert.equal(res.status, 400, label);
		assert.equal(res.json.error, 'bad request', label);
	}
	const plain = await app.post('/api/runs', JSON.stringify(body), { headers: { 'Content-Type': 'text/plain' } });
	assert.equal(plain.status, 400, 'JSON sent as another content type is not parsed');
	const empty = await request(app.port, 'POST', '/api/runs', { headers: { 'Content-Length': '0' } });
	assert.equal(empty.status, 400);
	assert.deepEqual(app.files(), []);
});

test('size limits: a body over the limit is 413, as are too many rows (400) and a run too big to keep (413)', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	const huge = await app.post('/api/runs', { ...body, padding: 'x'.repeat(RUNS_MAX_BYTES + 1024) });
	assert.equal(huge.status, 413);
	assert.equal(huge.json.error, 'too large');
	assert.deepEqual(app.files(), []);

	const many = structuredClone(body);
	many.rows = Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({ ...many.rows[0], typeId: i + 1 }));
	const tooMany = await app.post('/api/runs', many);
	assert.equal(tooMany.status, 400);
	assert.match(tooMany.json.detail, /more than 2000/);

	// Under the body limit as sent, over it once saved: the store checks the file it would write too
	// (server.js's own 5 MB parser lets bodies up to 5 MB through before the route sees them).
	const deepOrder = (i) => ({ ...ord(i, 100 + i), range: 'region' });
	const fat = (typeId) => ({
		src: { sell: Array.from({ length: 20 }, (_, i) => deepOrder(i)), buy: Array.from({ length: 20 }, (_, i) => deepOrder(i)) },
		dest: { sell: Array.from({ length: 20 }, (_, i) => deepOrder(i)), buy: Array.from({ length: 20 }, (_, i) => deepOrder(i)) },
		history: Array.from({ length: 400 }, (_, i) => ({ ...day('2026-11-18'), volume: i })),
	});
	const rows = Array.from({ length: 120 }, (_, i) => copiedRow(1000 + i, 10, { context: fat(1000 + i) }));
	const big = await makeBody({ rows });
	assert.ok(JSON.stringify(big).length > RUNS_MAX_BYTES * 0.9, 'the fixture is near the limit');
	const store = createRunStore({ dataDir: app.dataDir, log: makeLog() });
	await assert.rejects(() => store.save(big), (e) => e instanceof RunError && e.status === 413);
	assert.deepEqual(app.files(), []);
});

// ---- GET /api/runs, and the guards

test('GET /api/runs lists the runs most recently copied first, without the context unless asked', async (t) => {
	const app = await startApp(t);
	assert.deepEqual((await app.get('/api/runs')).json, [], 'no runs yet, no directory yet');

	const a = await makeBody({ copiedAt: T1 });
	const b = await makeBody({ rows: [copiedRow(34, 50)], copiedAt: T2, reportGeneratedAt: G2 });
	await app.post('/api/runs', a);
	await app.post('/api/runs', b);
	let list = (await app.get('/api/runs')).json;
	assert.deepEqual(list.map(r => r.id), [b.id, a.id]);
	assert.equal('context' in list[0], false);
	assert.equal('predictions' in list[0], false, 'nor the predictions');
	assert.deepEqual(Object.keys(list[0]), ['id', 'copiedAt', 'reportGeneratedAt', 'route', 'horizonDays', 'sellerId', 'config', 'rows', 'totals', 'lastCopiedAt', 'copyCount']);
	assert.equal(list[1].copyCount, 1);

	// copying the older run's orders again makes it the newest
	await app.post('/api/runs', { ...a, copiedAt: T3 });
	list = (await app.get('/api/runs')).json;
	assert.deepEqual(list.map(r => [r.id, r.copyCount, r.lastCopiedAt]), [[a.id, 2, T3], [b.id, 1, T2]]);

	const withContext = (await app.get('/api/runs?context=1')).json;
	assert.deepEqual(Object.keys(withContext[0].context), ['34', '35']);
	assert.equal(withContext[0].context[34].src.sell.length, 2);
	assert.equal('context' in (await app.get('/api/runs?context=0')).json[0], false);
});

test('GET /api/runs skips files that are not runs, and says so for a broken one', async (t) => {
	const app = await startApp(t);
	const body = await makeBody();
	await app.post('/api/runs', body);
	const broken = `Jita-Amarr-${G2}-0123456789abcdef`;
	fs.writeFileSync(path.join(app.runsDir, `${broken}.json`), '{"id": ');
	fs.writeFileSync(path.join(app.runsDir, 'notes.json'), '{"id": "notes"}');
	fs.writeFileSync(path.join(app.runsDir, `.${body.id}.json.123.abc.tmp`), '{}');
	fs.writeFileSync(path.join(app.runsDir, `Jita-Amarr-${G1}-ffffffffffffffff.json`), '[]');
	const res = await app.get('/api/runs');
	assert.equal(res.status, 200);
	assert.deepEqual(res.json.map(r => r.id), [body.id]);
	assert.ok(app.log.lines.some(line => line.includes('warn:') && line.includes(broken)), app.log.lines.join('\n'));
});

test('the run routes work without EVE SSO and with it, and keep the Host and Origin guards', async (t) => {
	for (const configured of [false, true]) {
		const app = await startApp(t, { configured });
		const body = await makeBody();
		assert.equal((await app.post('/api/runs', body)).status, 201, `configured: ${configured}`);
		assert.equal((await app.get('/api/runs')).json.length, 1);
		assert.equal((await app.get('/api/config')).json.configured, configured);

		const fresh = await makeBody({ copiedAt: T2, rows: [copiedRow(34, 7)] });
		for (const [method, headers] of [['GET', { Host: 'evil.example' }], ['GET', { Origin: 'http://evil.example' }], ['POST', { Host: 'evil.example' }], ['POST', { Origin: 'http://evil.example' }]]) {
			const res = await request(app.port, method, '/api/runs', { headers, body: method === 'POST' ? fresh : undefined });
			assert.equal(res.status, 403, `${method} ${JSON.stringify(headers)}`);
			assert.equal(res.headers['access-control-allow-origin'], undefined);
		}
		assert.equal(app.files().length, 1, 'a refused post saves nothing');
		const sameOrigin = await app.post('/api/runs', fresh, { headers: { Origin: `http://localhost:${app.port}` } });
		assert.equal(sameOrigin.status, 201, 'the page\'s own Origin is let through');
	}
});

// ---- the saved files meet their readers

test('a saved run is what sync.js (the market region) and results-calc (the comparison) read', async (t) => {
	const app = await startApp(t);
	const older = await makeBody({ copiedAt: T1 });
	const newer = await makeBody({ copiedAt: T2, reportGeneratedAt: G2, route: { ...ROUTE, end: 'Dodixie', endStationId: 60011866, endRegionId: 10000032 } });
	await app.post('/api/runs', older);
	assert.deepEqual(marketRegions({ dataDir: app.dataDir, ledger: null, characterIds: [], now: Date.parse(T3) }), [10000043]);
	await app.post('/api/runs', newer);
	assert.deepEqual(marketRegions({ dataDir: app.dataDir, ledger: null, characterIds: [], now: Date.parse(T3) }), [10000032], 'the newest run\'s end region');
	await app.post('/api/runs', { ...older, copiedAt: T3 });
	assert.deepEqual(marketRegions({ dataDir: app.dataDir, ledger: null, characterIds: [], now: Date.parse(T3) }), [10000043], 'lastCopiedAt counts');

	const runs = (await app.get('/api/runs')).json;
	const calc = resultsCalc.compute({ now: '2026-11-20T00:00:00Z', runs, window: { runId: older.id } });
	assert.deepEqual(calc.runs.map(r => [r.runId, Date.parse(r.copiedAt), r.typeCount, r.waiting]), [
		[older.id, Date.parse(T1), 2, true],
		[newer.id, Date.parse(T2), 2, true],
	]);
	assert.equal(calc.runs[0].route.endRegionId, 10000043);
	assert.ok(Math.abs(calc.totals.predictedProfit - (older.totals.profitMil * 1e6)) < 1e-3, 'predicted profit is the run\'s totals.profitMil in ISK');
});

test('the storage budget reads each run\'s context size and can drop a context, keeping the rest of the run', async (t) => {
	const dataDir = tmpDataDir(t);
	const store = createRunStore({ dataDir, log: makeLog() });
	assert.deepEqual(store.contexts(), []);
	const first = await makeBodyWithTable();
	await store.save(first);
	const second = await makeBody({ copiedAt: T2, reportGeneratedAt: G2 });
	await store.save(second);
	const sizes = store.contexts();
	assert.deepEqual(sizes.map(run => run.id), [first.id, second.id], 'oldest copy first');
	for (const run of sizes) assert.equal(run.bytes, Buffer.byteLength(JSON.stringify(store.list({ context: true }).find(saved => saved.id === run.id).context)));
	assert.equal(store.contexts()[0], sizes[0], 'an unchanged file is not read again');

	const freed = store.trimContext(first.id, { at: '2026-11-25T12:00:00.000Z' });
	assert.equal(freed, sizes[0].bytes);
	const trimmed = store.list({ context: true, predictions: true }).find(run => run.id === first.id);
	assert.deepEqual(trimmed.context, {});
	assert.equal(trimmed.contextTrimmedAt, '2026-11-25T12:00:00.000Z');
	assert.equal(trimmed.rows.length, first.rows.length, 'the rows stay');
	assert.deepEqual(trimmed.predictions, first.predictions, 'the predictions stay: the backtest needs them after the context is gone');
	assert.equal(trimmed.predictions.length, 5, 'those of the rows that were not copied too');
	assert.deepEqual(store.contexts().map(run => run.id), [second.id], 'a run without a context is not counted');
	assert.equal(store.trimContext(first.id, { at: '2026-11-25T13:00:00.000Z' }), 0, 'nothing left to drop');
	// copied again later: the counters move, the context stays dropped
	assert.equal((await store.save({ ...first, copiedAt: T3 })).copyCount, 2);
	assert.deepEqual(store.list({ context: true }).find(run => run.id === first.id).context, {});
	assert.deepEqual(store.list({ predictions: true }).find(run => run.id === first.id).predictions, first.predictions, 'and after another copy');
});

test('predictions: stocked ({listed, held, inTransit} or null) round-trips; an older page\'s entry saves null; a non-number is refused', async (t) => {
	const app = await startApp(t);
	const body = await makeBodyWithTable();
	const stocked = structuredClone(body);
	stocked.predictions[0].stocked = { listed: 12, held: 3, inTransit: 5 };
	delete stocked.predictions[1].stocked;
	assert.equal((await app.post('/api/runs', stocked)).status, 201);
	const saved = app.read(body.id).predictions;
	assert.deepEqual(saved[0].stocked, { listed: 12, held: 3, inTransit: 5 });
	assert.equal(saved[1].stocked, null);
	const bad = structuredClone(body);
	bad.predictions[0].stocked = { listed: 'x', held: 0, inTransit: 0 };
	const res = await app.post('/api/runs', bad);
	assert.equal(res.status, 400);
	assert.match(res.json.detail, /predictions\[0\]\.stocked\.listed/);
});
