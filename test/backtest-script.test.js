const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { main, parseArgs, UsageError } = require('../scripts/backtest');
const { createRawStore } = require('../lib/dataFiles');
const { createLedger } = require('../lib/ledger');
const { createTokenStore } = require('../lib/tokenStore');
const { slugFor } = require('../lib/esi');
const soldFixture = require('../test-support/sold-before-fixture');
const { tmpDataDir, contract, contractItem } = require('../test-support/esi-fake');

// scripts/backtest.js on a hand-made data directory: three saved runs, the stored destination history, the
// two-character ledger of test-support/sold-before-fixture.js, and a stubbed ESI for the history not stored.
//
// The clock is 2026-11-21T12:00Z. Run A (Jita -> Amarr, copied 2026-11-14T10:00Z, 5 days: window 2026-11-15..19,
// over at 2026-11-20T12:00Z) saved every row's prediction and copied 20 units of type 34. Run B (copied
// 2026-11-15T08:00Z, 3 days) was saved before predictions were (its one copied row, type 55, stands in) and its
// context was trimmed. Run C (copied 2026-11-20T09:00Z) is still inside its window. Run D (2026-09-01) is older
// than the default 60 days.

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0);
const MIL = 1e6;
const REGION = 10000043;
const ROUTE = { start: 'Jita', end: 'Amarr', startStationId: soldFixture.JITA, endStationId: soldFixture.AMARR, startRegionId: 10000002, endRegionId: REGION };
const CONFIG = { SELL_TAX: 0.104, SALES_TAX: 0.08, BROKER_FEE: 0.024, HAULING_REWARD_FRACTION: 0.1, MIN_ROI: 1.5 };
const STORED_AT = '2026-11-21T06:00:00.000Z'; // after every scored window's noon-after

const day = (date, highest, lowest, average, volume) => ({ date, average: average * MIL, highest: highest * MIL, lowest: lowest * MIL, order_count: 4, volume });
// The destination history of each type (prices in millions here). Volume on the sell side: (average - lowest) ÷
// (highest - lowest) of each day's.
const HISTORY = {
	// window max 2.2M; sell side 0.5 × 4 + 0.8 × 12 + 0.8 × 6 = 16.4 units
	34: [day('2026-11-13', 2.5, 2.3, 2.4, 3), day('2026-11-15', 2.0, 1.9, 1.95, 4), day('2026-11-18', 2.05, 1.95, 2.03, 12), day('2026-11-19', 2.2, 2.0, 2.16, 6), day('2026-11-21', 9, 1, 5, 1)],
	50: [day('2026-11-16', 5.5, 5.0, 5.2, 3)], // max 5.5M; 1.2 units
	51: [day('2026-11-17', 1.5, 1.4, 1.45, 5)], // max 1.5M; 2.5 units
	52: [day('2026-11-16', 0.9, 0.8, 0.85, 3)], // not stored: ESI answers it; max 0.9M; 1.5 units
	54: [day('2026-11-10', 3, 2, 2.5, 2)], // nothing in the window
	55: [day('2026-11-17', 3.3, 3.1, 3.2, 2)], // run B's window 2026-11-16..18: max 3.3M; 1 unit
	// 56: ESI answers 404 (no market)
};
const STORED_TYPES = [34, 50, 51, 54, 55];

const recommendation = (over) => ({
	volume: 1, floored: false, stopReason: 'horizon', horizonVolume: 1, costPerItemMil: 1, revenuePerItemMil: 1.5, sellPriceMil: 1.7,
	profitPerItemMil: 0.5, dailyProfitMil: 0.1, daysToClear: 5, dailyDemand: 1, competingVolume: null, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null, ...over
});
const prediction = (typeId, rec, over = {}) => ({
	typeId, name: `Item ${typeId}`, isAlwaysShow: false, filteredReason: null, recommended: rec.volume, recommendation: rec,
	roi: 1.6, activeDaysFraction: 0.5, rivals: 0, share: 1, listRoi: null, relistCostPerItemMil: 0, expectedRelists: 0,
	dailyProfitAtListingMil: null, listPriceMil: null, recentTradeCapMil: null, recentTradeCapMaxMil: null, observedFractionVolume: null, ...over
});
const withoutM4 = (p) => {
	const { dailyProfitAtListingMil, listPriceMil, recentTradeCapMil, recentTradeCapMaxMil, ...rest } = p;
	return rest;
};

const REC34 = recommendation({ volume: 20, horizonVolume: 20, costPerItemMil: 1.1, revenuePerItemMil: 1.9, sellPriceMil: 2.1, profitPerItemMil: 0.8, dailyProfitMil: 3.2, dailyDemand: 8, dailyDemandModelUncapped: 12, dailyDemandObservedUncapped: 20 });
const M4_34 = { listRoi: 2.0, dailyProfitAtListingMil: 3.6, listPriceMil: 2.3, recentTradeCapMil: 2.1, recentTradeCapMaxMil: 2.15 };
const PREDICTIONS_A = [
	// copied; clears 1.1 × 1.5 ÷ 0.896 = 1.84M
	prediction(34, REC34, { roi: 1.73, activeDaysFraction: 0.9, rivals: 1, share: 0.5, relistCostPerItemMil: 0.021, expectedRelists: 5, observedFractionVolume: 0.5, ...M4_34 }),
	// nothing to buy; clears 3 × 1.5 ÷ 0.896 = 5.02M, and the window reached 5.5M: a miss
	prediction(50, recommendation({ volume: 1, floored: true, stopReason: 'roi', horizonVolume: 3, costPerItemMil: 3.0, revenuePerItemMil: 4.0, sellPriceMil: 4.5, profitPerItemMil: 1.0, dailyProfitMil: 0.2, dailyDemand: 0.6, dailyDemandModelUncapped: 0.6 }),
		{ filteredReason: 'nothing to buy', activeDaysFraction: 0.3, listPriceMil: 4.8, recentTradeCapMil: 4.5, recentTradeCapMaxMil: 4.6 }),
	// shown, not copied; clears 1.67M, the window reached 1.5M: a wrong accept
	prediction(51, recommendation({ volume: 6, horizonVolume: 6, costPerItemMil: 1.0, revenuePerItemMil: 1.6, sellPriceMil: 1.8, profitPerItemMil: 0.6, dailyProfitMil: 0.72, dailyDemand: 2.4 }),
		{ rivals: 0.2, listPriceMil: 1.95, recentTradeCapMil: 1.8, recentTradeCapMaxMil: 1.9 }),
	// shown, active days 0.15 (the old 0.2 minimum hid it), saved before M4; clears 0.84M, the window reached 0.9M
	withoutM4(prediction(52, recommendation({ volume: 4, horizonVolume: 4, costPerItemMil: 0.5, revenuePerItemMil: 0.85, sellPriceMil: 0.95, profitPerItemMil: 0.35, dailyProfitMil: 0.28, dailyDemand: 1.6 }),
		{ activeDaysFraction: 0.15 })),
	// nothing to buy, no trades in the window; clears 3.35M
	prediction(54, recommendation({ volume: 1, floored: true, stopReason: 'roi', horizonVolume: 2, costPerItemMil: 2.0, revenuePerItemMil: 2.3, sellPriceMil: 2.6, profitPerItemMil: 0.3, dailyProfitMil: 0.02, dailyDemand: 0.4 }),
		{ filteredReason: 'nothing to buy', activeDaysFraction: 0.3, listPriceMil: 2.6 }),
	// shown; no market at all
	prediction(56, recommendation({ volume: 2, horizonVolume: 2 }))
];

const order = (id, price) => ({ order_id: id, price, volume_remain: 30, volume_total: 30, issued: '2026-11-13T08:00:00Z', duration: 90, range: 'region', min_volume: 1 });
const context = () => ({ src: { sell: [order(1, 1.0 * MIL)], buy: [] }, dest: { sell: [order(2, 2.31 * MIL)], buy: [] }, history: [HISTORY[34][0]] });

const copiedRow = (typeId, qty, rec, over = {}) => ({
	typeId, name: `Item ${typeId}`, m3: 1, qty, factor: 1, recommended: rec.volume, recommendation: rec,
	costPerItemMil: rec.costPerItemMil, revenuePerItemMil: rec.revenuePerItemMil, sellPriceMil: rec.sellPriceMil, profitPerItemMil: rec.profitPerItemMil,
	dailyProfitMil: rec.dailyProfitMil, daysToClear: rec.daysToClear, dailyDemand: rec.dailyDemand, competingVolume: null,
	observedFractionEvents: null, observedFractionVolume: null, avgDaysIdle: null, dailyDemandObserved: null, rivalsObserved: null, soldBeforeUnits: null,
	share: null, rivals: null, expectedRelists: null, relistCostPerItemMil: null, ...over
});

// A run file as lib/runs.js saves it (the id names the file).
const savedRun = ({ hash, copiedAt, reportGeneratedAt, horizonDays, rows, predictions, context: ctx, trimmed = false }) => ({
	id: `Jita-Amarr-${reportGeneratedAt}-${hash}`,
	copiedAt, reportGeneratedAt, route: ROUTE, horizonDays, config: CONFIG, rows,
	totals: { costMil: 1, revenueMil: 2, profitMil: 1, km3: 0.001 },
	...(predictions ? { predictions } : {}),
	lastCopiedAt: copiedAt, copyCount: 1,
	context: ctx,
	...(trimmed ? { contextTrimmedAt: '2026-11-20T00:00:00.000Z' } : {})
});
const RUNS = [
	savedRun({
		hash: 'aaaaaaaaaaaaaaaa', copiedAt: '2026-11-14T10:00:00.000Z', reportGeneratedAt: '2026-11-14T09:30:00.000Z', horizonDays: 5,
		rows: [copiedRow(34, 20, REC34, { share: 0.5, rivals: 1, expectedRelists: 5, relistCostPerItemMil: 0.021, ...M4_34 })],
		predictions: PREDICTIONS_A, context: { 34: context() }
	}),
	savedRun({
		hash: 'bbbbbbbbbbbbbbbb', copiedAt: '2026-11-15T08:00:00.000Z', reportGeneratedAt: '2026-11-15T07:45:00.000Z', horizonDays: 3,
		rows: [copiedRow(55, 4, recommendation({ volume: 4, horizonVolume: 4, costPerItemMil: 1.5, revenuePerItemMil: 2.7, sellPriceMil: 3.0, profitPerItemMil: 1.2, dailyDemand: 1 }))],
		context: {}, trimmed: true
	}),
	savedRun({
		hash: 'cccccccccccccccc', copiedAt: '2026-11-20T09:00:00.000Z', reportGeneratedAt: '2026-11-20T08:50:00.000Z', horizonDays: 5,
		rows: [copiedRow(57, 3, recommendation({ volume: 3 }))], predictions: [prediction(57, recommendation({ volume: 3 }))], context: { 57: context() }
	}),
	savedRun({
		hash: 'dddddddddddddddd', copiedAt: '2026-09-01T09:00:00.000Z', reportGeneratedAt: '2026-09-01T08:50:00.000Z', horizonDays: 5,
		rows: [copiedRow(58, 3, recommendation({ volume: 3 }))], predictions: [prediction(58, recommendation({ volume: 3 }))], context: { 58: context() }
	})
];

const historySlug = (typeId) => slugFor(`/markets/${REGION}/history`, { type_id: typeId });

// The fixture's ledgers on disk, with one relist of IVAN's sell order of type 34 inside run A's window: the order
// (listed 2026-11-10, fee 180,000) was re-issued 2026-11-15T08:00Z for another 180,000. Over the window's 15 units
// sold (10 at 2.0M, 5 at 2.2M) that is 12,000 a unit, 180,000 ÷ 31M = 0.0058 of the gross.
const writeLedgers = (dataDir) => {
	const ledger = createLedger({ dataDir });
	const { ledgers, snapshots } = soldFixture.buildLedgers();
	const { IVAN, GRANT, AMARR } = soldFixture;
	const fee = (id, date) => ({ id, amount: -180000, balance: 0, date, description: 'Market order commission', first_party_id: IVAN, second_party_id: 1000132, ref_type: 'brokers_fee', reason: '' });
	ledgers[IVAN].journal.push(fee(7100001, '2026-11-10T00:00:00Z'), fee(7100002, '2026-11-15T08:00:00Z'));
	snapshots[IVAN].push({
		syncedAt: '2026-11-16T00:00:00.000Z',
		orders: [{ duration: 90, is_corporation: false, issued: '2026-11-15T08:00:00Z', location_id: AMARR, order_id: 8001, price: 2000000, range: 'region', region_id: REGION, type_id: 34, volume_remain: 15, volume_total: 15 }],
		assets: [], balance: 1000000
	});
	// IVAN hands 10 units of type 34 to GRANT the day after run A's copy, before run B's (a batch goes to the latest run
	// copied before it): results-calc makes it a batch of run A,
	// taking the newest lots first (GRANT's 5, then 5 of IVAN's 10), so run A's own lots hold 10 units
	ledger.mergeInto(IVAN, 'contracts', [contract(9101, { issuer_id: IVAN, assignee_id: GRANT, acceptor_id: GRANT, price: 0, volume: 10, date_issued: '2026-11-15T07:00:00Z', date_accepted: '2026-11-15T07:05:00Z', date_completed: '2026-11-15T07:05:00Z' })]);
	ledger.writeContractItems(IVAN, 9101, [contractItem(1, 34, 10)]);
	for (const id of [IVAN, GRANT]) {
		ledger.mergeInto(id, 'transactions', ledgers[id].transactions);
		ledger.mergeInto(id, 'journal', ledgers[id].journal);
		for (const snapshot of snapshots[id]) ledger.writeSnapshot(id, snapshot);
		createTokenStore({ dataDir }).upsert({ characterId: id, name: `Char ${id}`, ownerHash: 'o', scopes: [], refreshToken: 'secret-refresh', status: 'ok' });
	}
};

const setup = (t, { ledgers = true } = {}) => {
	const dataDir = tmpDataDir(t, 'eflip-backtest-test-');
	fs.mkdirSync(path.join(dataDir, 'runs'), { recursive: true });
	for (const run of RUNS) fs.writeFileSync(path.join(dataDir, 'runs', `${run.id}.json`), JSON.stringify(run) + '\n');
	const raw = createRawStore({ dataDir });
	for (const typeId of STORED_TYPES) {
		raw.write('public', historySlug(typeId), { fetchedAt: STORED_AT, url: `https://esi.evetech.net/markets/${REGION}/history?type_id=${typeId}`, status: 200, headers: {}, body: HISTORY[typeId] });
	}
	if (ledgers) writeLedgers(dataDir);
	// ESI: the history of the types it knows, 404 for the rest
	const calls = [];
	const fetch = async (url) => {
		calls.push(url);
		const m = /\/markets\/(\d+)\/history\?type_id=(\d+)$/.exec(url);
		const body = m ? HISTORY[m[2]] : undefined;
		if (body === undefined || STORED_TYPES.includes(Number(m[2]))) {
			return new Response(JSON.stringify({ error: 'Type not found!' }), { status: 404, headers: { 'content-type': 'application/json', 'x-esi-error-limit-remain': '99', 'x-esi-error-limit-reset': '30' } });
		}
		return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag: '"h"', expires: new Date(NOW + 60 * 60 * 1000).toUTCString(), 'x-esi-error-limit-remain': '100', 'x-esi-error-limit-reset': '60' } });
	};
	const lines = [];
	const errors = [];
	const run = (argv) => main(['--data', dataDir, ...argv], { env: {}, fetch, now: () => NOW, out: (text) => lines.push(text), err: (text) => errors.push(text), concurrency: 2 });
	return { dataDir, calls, run, lines, errors, text: () => lines.join('\n') };
};

// Every file and directory under `dir` with its size and time, to show a run wrote nothing.
const listing = (dir) => {
	const out = [];
	const walk = (d) => {
		for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const file = path.join(d, entry.name);
			const stat = fs.statSync(file);
			out.push(`${path.relative(dir, file)} ${stat.size} ${stat.mtimeMs}`);
			if (entry.isDirectory()) walk(file);
		}
	};
	walk(dir);
	return out;
};

test('arguments: defaults, each flag, and the mistakes that are usage errors', () => {
	assert.deepEqual(parseArgs([]), { data: null, since: null, horizon: null, rules: ['capMean', 'capMax', 'capList'], fetch: true, out: null, help: false });
	assert.deepEqual(parseArgs(['--data', '/d', '--since', '2026-11-01', '--horizon', '7', '--rules', 'capList,capMean', '--no-fetch', '--out', 'r.txt']),
		{ data: '/d', since: '2026-11-01', horizon: 7, rules: ['capMean', 'capList'], fetch: false, out: 'r.txt', help: false });
	assert.deepEqual(parseArgs(['--rules', 'capMax,capMax']).rules, ['capMax'], 'once each, in the tables\' order');
	assert.equal(parseArgs(['-h']).help, true);
	for (const bad of [['--bogus'], ['--since'], ['--since', '2026-02-30'], ['--since', '11/01/2026'], ['--horizon', '0'], ['--horizon', '1.5'], ['--horizon', '400'],
		['--rules', 'capFoo'], ['--rules', ','], ['--data'], ['--out', '--no-fetch']]) {
		assert.throws(() => parseArgs(bad), UsageError, bad.join(' '));
	}
});

test('a usage error exits 2 with the usage line; --help exits 0', async (t) => {
	const ctx = setup(t, { ledgers: false });
	assert.equal(await ctx.run(['--horizon', 'x']), 2);
	assert.match(ctx.errors.join('\n'), /--horizon needs whole days[\s\S]*usage: node scripts\/backtest\.js/);
	assert.equal(await ctx.run(['--help']), 0);
	assert.match(ctx.text(), /^usage: node scripts\/backtest\.js/);
	assert.match(ctx.text(), /^\s+The quantity table also scores the rivals as a re-price rate \(RIVAL_MODEL 'rate'\)/m, 'the help names the comparison');
});

test('no runs since the date: one line, exit 2, and the data directory is not created', async (t) => {
	const dataDir = tmpDataDir(t, 'eflip-backtest-empty-');
	const lines = [];
	const errors = [];
	const code = await main(['--data', dataDir, '--no-fetch'], { env: {}, now: () => NOW, out: (text) => lines.push(text), err: (text) => errors.push(text) });
	assert.equal(code, 2);
	assert.deepEqual(errors, [`no runs since 2026-09-22 in ${dataDir}`], '60 days back by default');
	assert.deepEqual(lines, []);
	assert.equal(fs.existsSync(dataDir), false, 'read-only: nothing was made');
	// runs exist, but none since the date asked
	const ctx = setup(t);
	assert.equal(await ctx.run(['--since', '2026-11-21']), 2);
	assert.deepEqual(ctx.errors, [`no runs since 2026-11-21 in ${ctx.dataDir}`]);
});

test('a run scores the price rules, the quantity, the filters and the relists, fetching only the history not stored', async (t) => {
	const ctx = setup(t);
	const code = await ctx.run([]);
	assert.equal(code, 0, ctx.errors.join('\n'));
	assert.deepEqual(ctx.errors, []);
	const text = ctx.text();

	// the header: runs C (open) and D (older than 60 days) are not scored; B's context was trimmed
	assert.match(text, /^runs: 3 \(2 scored, 1 still inside the window\); copied rows 3 \(1 without context\); predictions of the scored runs 7 \(5 shown; 1 without history covering the window, left out\)$/m);
	assert.match(text, /^history: 7 region\/type pairs; 5 from the raw store, 1 fetched, 0 current by ESI's Expires, 1 with no market; ESI requests made: 2$/m);
	assert.match(text, /^ledgers: 2 characters pooled \(linked\); copied rows with realized sales scored: 2 \(1 by the run's own lots, 1 by type only\)$/m);
	assert.match(text, /^\s+held = the window's highest daily trade price/m, 'held is defined');
	assert.match(text, /^\s+rejected-missed = the variant rejected the row and the market cleared it/m, 'rejected-missed is defined');
	assert.deepEqual(ctx.calls.sort(), [`https://esi.evetech.net/markets/${REGION}/history?type_id=52`, `https://esi.evetech.net/markets/${REGION}/history?type_id=56`]);

	// the fetched answer was stored raw first, and the type without a market is remembered
	const raw = createRawStore({ dataDir: ctx.dataDir });
	assert.deepEqual(raw.latest('public', historySlug(52)).body, HISTORY[52]);
	assert.equal(raw.latest('public', historySlug(56)), null);
	const state56 = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'esi-cache', 'public', `${historySlug(56)}.json`), 'utf8'));
	assert.equal(state56.notFound, true);

	// price held. capMean: 34 2.2 ÷ 2.1, 50 5.5 ÷ 4.5, 51 1.5 ÷ 1.8, 52 0.9 ÷ 0.95, B's 55 3.3 ÷ 3.0; 54 had no trades
	assert.match(text, /^capMean\s+all\s+5\s+3\s+0\.60\s+1\.05\s+0\.95\s+1\.10\s+1$/m);
	assert.match(text, /^capMean\s+shown\s+4\s+2\s+0\.50\s+1\.00\s+0\.92\s+1\.06\s+0$/m);
	assert.match(text, /^capMean\s+copied\s+2\s+2\s+1\.00\s+1\.07\s+1\.06\s+1\.09\s+0$/m);
	// capMax: 34 under min(2.3, 2.15), 50 under 4.6, 51 under 1.9; 52 and 55 lack the M4 fields, 54 has no cap
	assert.match(text, /^capMax\s+all\s+3\s+2\s+0\.67\s+1\.02\s+0\.91\s+1\.11\s+0$/m);
	// capList: 34 under 2.3, 50 under 4.8, 51 under 1.95; 54 listed at 2.6 but had no trades
	assert.match(text, /^capList\s+all\s+3\s+1\s+0\.33\s+0\.96\s+0\.86\s+1\.05\s+1$/m);

	// quantity: 34 sold 15 of the 20 copied in the window (10 + 5), and so all 10 of run A's own lots; 55 sold none
	assert.match(text, /^sold ÷ bought\s+2\s+0\.38\s+0\.19\s+0\.56\s+0\.38$/m);
	assert.match(text, /^sold ÷ recommended\s+2\s+0\.38\s+/m);
	// our part of the market's sell side: 15 ÷ 16.4 and 0 ÷ 1; the run predicted 0.5 for 34 (B has no share)
	assert.match(text, /^realized share\s+2\s+0\.46\s+/m);
	assert.match(text, /^predicted share\s+1\s+0\.50\s+/m);
	// realized profit (20M + 11M - 2.325M tax - 0.18M relist - 16M cost) ÷ 15 = 0.833M against 0.8M predicted
	assert.match(text, /^realized ÷ predicted profit\/unit\s+1\s+1\.04\s+/m);
	// the window's sell-side volume ÷ (daily demand × days): 0 (54), 0.19 (52), 0.21 (51), 0.33 (55), 0.40 (50), 0.41 (34)
	assert.match(text, /^market volume ÷ predicted demand\s+6\s+0\.27\s+/m);
	// the same against the uncapped blend, for the two predictions that carry one: 34's blend is 0.5 × 20 + 0.5 × 12 = 16
	// a day (0.41 × 8 ÷ 16 = 0.21), 50's is its model's 0.6 (0.40, as capped)
	assert.match(text, /^market volume ÷ predicted demand, uncapped\s+2\s+0\.3\d\s+/m);
	assert.match(text, /^sold out in the window: 1 of 2 \(0\.50\)$/m);
	// the split by sold out: 34 sold the 10 units of the run's own lots by 2026-11-18 (sold out; 15 sold ÷ 20 recommended),
	// 55 sold nothing (not sold out)
	assert.match(text, /^sold ÷ recommended, sold out\s+1\s+0\.75\s+/m);
	assert.match(text, /^sold ÷ recommended, not sold out\s+1\s+0\.00\s+/m);
	assert.match(text, /^realized share, sold out\s+1\s+0\.91\s+/m, '15 ÷ 16.4');
	assert.match(text, /^realized share, not sold out\s+1\s+0\.00\s+/m);
	// share while listed: 34's order (issued 2026-11-15T08:00Z, in IVAN's snapshot) was up from the 15th and the 10 units of the
	// run's lots were gone on the 18th, so the days are the 15th through the 18th: 10 units sold on the 18th ÷ (4 × 0.5 + 12 × 0.8)
	// of the market's sell side on them; the 19th (5 units, after the sold-out day) is left out. 55 never listed.
	assert.match(text, /^share while listed\s+1\s+0\.86\s+/m);
	assert.match(text, /^listed: 1 of 2 copied rows listed inside the window; first listing median 1\.0 days after the copy; unlisted days median 1\.5 of the window \(5 days\)$/m);
	assert.match(text, /^\s+share while listed = units sold on the days listed with stock/m);
	// the same rows with the rivals as a re-price rate (RIVAL_MODEL 'rate'), from the context run A saved: type 34's only
	// destination order was issued 2026-11-13T08:00Z, 25.5 h before the report (reportGeneratedAt 2026-11-14T09:30Z), so
	// 1 / (2 x 1.0625 days) = 0.47 rivals and a share of 0.68 (the decay lines above keep their figures); run B's context
	// was trimmed, so only 34 counts: n 1; the thin history recommends 1 unit, 15 sold ÷ 1
	// the self-check: the same inputs under 'decay' against the saved recommendation. The fixture's saved 20 units are
	// hand-made, not what the estimate gives on its one-row history (1 unit), so 34 does NOT reproduce: the check names it
	assert.match(text, /^re-estimate check: 0 of 1 rows reproduce the saved recommendation under 'decay' \(0 within 1 unit; cap off for 0 runs saved before it\); not exact: 34 saved 20 vs 1$/m);
	assert.match(text, /^sold ÷ recommended, rivals as decay \(re-estimated\)\s+1\s+15\.00\s+15\.00\s+15\.00\s+15\.00$/m);
	assert.match(text, /^rivals as a rate: 1 of the 2 scored copied rows estimated again/m);
	assert.match(text, /^sold ÷ recommended, rivals as a rate\s+1\s+15\.00\s+15\.00\s+15\.00\s+15\.00$/m);
	assert.match(text, /^predicted share, rivals as a rate\s+1\s+0\.68\s+0\.68\s+0\.68\s+0\.68$/m);

	// filters over run A's predictions with history: 34 accepted, cleared; 50 rejected, cleared; 51 accepted, not;
	// 52 accepted (old: rejected, active days 0.15), cleared; 54 rejected, no trades
	assert.match(text, /^saved\s+5\s+2\s+1\s+1\s+3\s+2\s+1\s+0\.50\s+0\.33$/m);
	assert.match(text, /^plan\s+5\s+2\s+1\s+1\s+3\s+2\s+1\s+0\.50\s+0\.33$/m);
	assert.match(text, /^old\s+5\s+3\s+2\s+1\s+2\s+1\s+1\s+0\.67\s+0\.50$/m);

	// relists: 180,000 ÷ 31M realized against 0.021 ÷ 2.1 charged
	assert.match(text, /^realized\s+1\s+0\.0058\s+0\.0058$/m);
	assert.match(text, /^predicted\s+1\s+0\.0100\s+0\.0100$/m);

	// the footer
	assert.match(text, /^runs without predictions \(saved before P5\.1; their copied rows stand in, and the filters skip them\): Jita-Amarr-2026-11-15T07:45:00\.000Z-bbbbbbbbbbbbbbbb$/m);
	assert.match(text, /^predictions without the M4 fields \(listPriceMil, recentTradeCapMaxMil; capMax and capList skip them\): 2 of 7$/m);
	assert.match(text, /^runs still inside the window \(not scored\): Jita-Amarr-2026-11-20T08:50:00\.000Z-cccccccccccccccc \(window ends 2026-11-25\)$/m);
	assert.ok(!text.includes('secret-refresh'));
});

test('the re-estimate runs under the run\'s own cap state, and the first sale stands in for a listing the ledger does not hold', async (t) => {
	const ctx = setup(t);
	// run A saved before the spike cap: no uncapped figure anywhere in its predictions or rows
	const file = path.join(ctx.dataDir, 'runs', `${RUNS[0].id}.json`);
	const old = JSON.parse(fs.readFileSync(file, 'utf8'));
	const strip = (entry) => ({ ...entry, recommendation: { ...entry.recommendation, dailyDemandModelUncapped: null, dailyDemandObservedUncapped: null } });
	old.predictions = old.predictions.map(strip);
	old.rows = old.rows.map(strip);
	fs.writeFileSync(file, JSON.stringify(old) + '\n');
	// and no open-order snapshot, so the ledger holds no listing of type 34 (the sales are what is left)
	for (const id of [soldFixture.IVAN, soldFixture.GRANT]) fs.rmSync(path.join(ctx.dataDir, 'ledger', String(id), 'snapshots'), { recursive: true, force: true });
	const code = await ctx.run([]);
	assert.equal(code, 0, ctx.errors.join('\n'));
	const text = ctx.text();
	assert.match(text, /^re-estimate check: 0 of 1 rows reproduce the saved recommendation under 'decay' \(0 within 1 unit; cap off for 1 run saved before it\)/m);
	// type 34's first sale is on the 18th (10 units, the sold-out day): that day alone is listed with stock
	assert.match(text, /^listed: 1 of 2 copied rows listed inside the window; first listing median 4\.0 days after the copy; unlisted days median [\d.]+ of the window \(5 days\); first sale stands in for the first listing on 1 rows \(the ledger gave none\)$/m);
	assert.match(text, /^share while listed\s+1\s+1\.00\s+/m, '10 units ÷ 9.6 of sell side that day, capped at 1');
});

test('--no-fetch reads only the stored history and writes nothing; --out keeps a copy of the report', async (t) => {
	const ctx = setup(t);
	const before = listing(ctx.dataDir);
	const outFile = path.join(path.dirname(ctx.dataDir), 'report.txt');
	const code = await ctx.run(['--no-fetch', '--out', outFile]);
	assert.equal(code, 0, ctx.errors.join('\n'));
	assert.deepEqual(ctx.calls, []);
	assert.deepEqual(listing(ctx.dataDir), before, 'nothing in the data directory changed');
	const text = ctx.text();
	assert.match(text, /^history: 7 region\/type pairs; 5 from the raw store, 2 not fetched \(--no-fetch\); ESI requests made: 0$/m);
	assert.match(text, /predictions of the scored runs 7 \(5 shown; 2 without history covering the window, left out\)$/m);
	// 52 drops out of the filters
	assert.match(text, /^saved\s+4\s+2\s+1\s+1\s+2\s+1\s+1\s+0\.50\s+0\.50$/m);
	assert.equal(fs.readFileSync(outFile, 'utf8'), `${text}\n`);
});

test('--horizon replaces each run\'s horizon and --rules narrows the price table; without ledgers nothing is realized', async (t) => {
	const ctx = setup(t, { ledgers: false });
	const code = await ctx.run(['--no-fetch', '--horizon', '2', '--rules', 'capList']);
	assert.equal(code, 0, ctx.errors.join('\n'));
	const text = ctx.text();
	assert.match(text, /horizon 2 days; rules capList$/m);
	assert.match(text, /^ledgers: none found, so no realized sales; copied rows with realized sales scored: 0/m);
	// run A over 2026-11-15..16: 34 reached 2.0M of 2.3M, 50 5.5M of 4.8M; 51 (2026-11-17) and 54 had no trades in it
	assert.match(text, /^capList\s+all\s+2\s+1\s+0\.50\s+/m);
	assert.match(text, /^capList\s+all\s+2\s+1\s+0\.50\s+\S+\s+\S+\s+\S+\s+2$/m);
	assert.ok(!/^capMean/m.test(text) && !/^capMax/m.test(text), 'only the rule asked for');
	assert.match(text, /^sold ÷ bought\s+0\s+-/m);
	// no realized sales, so no re-estimate either: both rate lines print with n 0
	assert.match(text, /^rivals as a rate: 0 of the 0 scored copied rows/m);
	assert.match(text, /^sold ÷ recommended, rivals as a rate\s+0\s+-\s+-\s+-\s+-$/m);
	assert.match(text, /^predicted share, rivals as a rate\s+0\s+-\s+-\s+-\s+-$/m);
	assert.match(text, /^re-estimate check: 0 of 0 rows reproduce the saved recommendation under 'decay' \(0 within 1 unit; cap off for 0 runs saved before it\)$/m);
	assert.match(text, /^sold ÷ recommended, rivals as decay \(re-estimated\)\s+0\s+-/m);
});
