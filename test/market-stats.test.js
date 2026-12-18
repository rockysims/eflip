const test = require('node:test');
const assert = require('node:assert/strict');
const { foldBook } = require('../lib/derive.js');
const marketStats = require('../public/market-stats.js');

const { computeMarketStats } = marketStats;
const { coveredIntervals } = marketStats._internal;

const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const STATION = 60008494;
const OTHER_STATION = 60002122;

// Times are T0 + n hours.
const at = (hours) => new Date(T0 + hours * HOUR_MS).toISOString();
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const round = (x) => Math.round(x * 1e4) / 1e4;
const approx = (actual, expected, eps = 1e-4) => assert.ok(Math.abs(actual - expected) <= eps, `${actual} !== ${expected} (±${eps})`);

// ---- literal builders: a sample, an order ([hours, price, volumeRemain] path entries), a log

const sample = (hours, stored = true) => ({ at: at(hours), stored });
const order = (id, { firstSeen, lastSeen, path, isBuy = false, locationId = STATION }) => [String(id), {
	isBuy,
	locationId,
	firstSeen: at(firstSeen),
	lastSeen: at(lastSeen),
	path: path.map(([hours, price, volumeRemain]) => ({ at: at(hours), price, volumeRemain, issued: at(firstSeen) }))
}];
const bookLog = (samples, orders = []) => ({ samples, orders: Object.fromEntries(orders) });

// ---- folded builders: the whole book at each check hour, folded by lib/derive.js foldBook

const row = (orderId, price, volume, { isBuy = false, locationId = STATION } = {}) => ({
	order_id: orderId, price, volume_remain: volume, is_buy_order: isBuy, location_id: locationId, issued: at(0)
});
const foldedLog = (hours, rowsAt) => {
	const log = { samples: [], orders: {} };
	for (const h of hours) foldBook(log, { at: at(h), stored: true, rows: rowsAt(h) });
	return log;
};

// The hourly scenario, five days of checks (hours 0..120) of one station's book:
//   A  10 units at 105, then re-prices every 12 h from hour 6, alternately to 99 (below B, an
//      undercut) and 102 (not below the best, A's own 99): hours 6, 18, 30, ...
//   B  a static 100 that sells one unit every 4 h (path entries without a price change)
//   C  out of band (above best × 1.75), re-pricing every 12 h between 300 and 310: never counted
// With `noise`, orders that must be ignored: a buy order at the station priced under every sell
// order, and a cheap sell order at another station, both re-pricing and filling every hour.
const priceA = (h) => (h < 6 ? 105 : Math.floor((h - 6) / 12) % 2 === 0 ? 99 : 102);
const scenarioRows = (noise) => (h) => {
	const rows = [
		row(1, priceA(h), 10),
		row(2, 100, 1000 - Math.floor(h / 4)),
		row(3, 300 + 10 * (Math.floor(h / 12) % 2), 7)
	];
	if (noise) {
		rows.push(row(4, 50 + (h % 2), 500 - h, { isBuy: true }));
		rows.push(row(5, 10 + (h % 2), 200 - h, { locationId: OTHER_STATION }));
	}
	return rows;
};
const hourlyLog = ({ hours = range(0, 120), noise = false } = {}) => foldedLog(hours, scenarioRows(noise));

const stats = (log, options = {}) => computeMarketStats({ log, stationId: STATION, now: at(120), ...options });

// ---- the covered-interval helper

test('coveredIntervals: consecutive samples within the gap cover the time between them, merged', () => {
	const h = (hours) => hours * HOUR_MS;
	const times = [0, 1, 2, 10, 11].map(h);
	assert.deepEqual(coveredIntervals(times, h(3), -Infinity, Infinity), { intervals: [[h(0), h(2)], [h(10), h(11)]], coveredMs: h(3) });
});

test('coveredIntervals: a gap exactly the acceptable size is covered, a millisecond more is not', () => {
	assert.equal(coveredIntervals([0, 3 * HOUR_MS], 3 * HOUR_MS, 0, Infinity).coveredMs, 3 * HOUR_MS);
	assert.equal(coveredIntervals([0, 3 * HOUR_MS + 1], 3 * HOUR_MS, 0, Infinity).coveredMs, 0);
});

test('coveredIntervals: clipped to the window; a lone sample covers nothing', () => {
	const h = (hours) => hours * HOUR_MS;
	assert.deepEqual(coveredIntervals([0, 1, 2, 10, 11].map(h), h(3), h(1), h(10.5)), { intervals: [[h(1), h(2)], [h(10), h(10.5)]], coveredMs: h(1.5) });
	assert.deepEqual(coveredIntervals([h(5)], h(3), 0, h(24)), { intervals: [], coveredMs: 0 });
	assert.deepEqual(coveredIntervals([0, h(5), h(10)], h(3), 0, h(24)), { intervals: [], coveredMs: 0 });
});

// ---- no data

test('no samples, or none at or before now: null', () => {
	assert.equal(computeMarketStats({ log: bookLog([]), stationId: STATION, now: at(0) }), null);
	assert.equal(computeMarketStats({ log: { samples: [], orders: {} }, stationId: STATION, now: at(0) }), null);
	assert.equal(computeMarketStats({ log: bookLog([sample(5), sample(6)]), stationId: STATION, now: at(4) }), null);
});

test('one sample: coverage 0, every rate null', () => {
	const log = bookLog([sample(0)], [order(1, { firstSeen: 0, lastSeen: 0, path: [[0, 100, 5]] })]);
	assert.deepEqual(computeMarketStats({ log, stationId: STATION, now: at(1) }), {
		coverage: {
			windowDays: 3, samples: 1, medianGapHours: null, maxGapHours: null, from: at(-72), to: at(0),
			events: { windowDays: 3, gapHours: 12, coveredDays: 0, fraction: 0 },
			volume: { windowDays: 3, gapHours: 24, coveredDays: 0, fraction: 0 }
		},
		repriceEvents: 0,
		avgDaysIdle: null,
		censored: false,
		undercutsPerDay: null,
		fillsPerDay: null,
		fillsByDay: [],
		vanishedUnitsPerDay: null,
		stockTrendPerDay: null
	});
});

// ---- the hourly scenario

test('hourly over 5 days, ordersPerDay 4 (events gap 3 h): re-prices, undercuts and fills over a 3-day window', () => {
	const result = stats(hourlyLog(), { ordersPerDay: 4 });
	const { stockTrendPerDay, fillsByDay, ...rest } = result;
	assert.deepEqual(rest, {
		coverage: {
			windowDays: 3, samples: 73, medianGapHours: 1, maxGapHours: 1, from: at(48), to: at(120),
			events: { windowDays: 3, gapHours: 3, coveredDays: 3, fraction: 1 },
			volume: { windowDays: 3, gapHours: 24, coveredDays: 3, fraction: 1 }
		},
		repriceEvents: 6, // A at 54, 66, 78, 90, 102, 114; C is out of band, B never re-prices
		avgDaysIdle: 0.5,
		censored: false,
		undercutsPerDay: 1, // A to 99 under B's 100 at 54, 78, 102
		fillsPerDay: 6, // B: one unit every 4 h, 18 in the window
		vanishedUnitsPerDay: 0
	});
	// In-band volume is A's 10 plus B's falling stock (C is out of band): about -6 a day.
	assert.ok(stockTrendPerDay < 0);
	approx(stockTrendPerDay, -6, 0.1);
});

test('the same log at ordersPerDay 48 (events gap 15 min): no events coverage, volume unchanged', () => {
	const log = hourlyLog();
	const slow = stats(log, { ordersPerDay: 4 });
	const busy = stats(log, { ordersPerDay: 48 });
	assert.deepEqual(busy.coverage.events, { windowDays: 3, gapHours: 0.25, coveredDays: 0, fraction: 0 });
	assert.deepEqual(busy.coverage.volume, slow.coverage.volume);
	assert.equal(busy.repriceEvents, 0);
	assert.equal(busy.avgDaysIdle, null);
	assert.equal(busy.censored, false);
	assert.equal(busy.undercutsPerDay, null);
	// Fills, vanished units and the stock trend do not depend on the pace.
	assert.equal(busy.fillsPerDay, 6);
	assert.equal(busy.vanishedUnitsPerDay, 0);
	assert.equal(busy.stockTrendPerDay, slow.stockTrendPerDay);
});

test('events gap: half the typical interval between orders, clamped to 10 min..24 h', () => {
	const log = hourlyLog({ hours: range(0, 2) });
	const gapAt = (ordersPerDay) => computeMarketStats({ log, stationId: STATION, now: at(2), ordersPerDay }).coverage.events.gapHours;
	assert.equal(gapAt(1), 12);
	assert.equal(gapAt(4), 3);
	assert.equal(gapAt(7), 1.7143);
	assert.equal(gapAt(0.25), 24);
	assert.equal(gapAt(0), 24);
	assert.equal(gapAt(100), 0.1667);
	assert.equal(computeMarketStats({ log, stationId: STATION, now: at(2) }).coverage.volume.gapHours, 24);
});

test('a 10 h gap shrinks events coverage, not volume coverage; no event in the gap counts, fills across it do', () => {
	// No checks at hours 77..85: samples 76 and 86 are 10 h apart. A's re-price at 78 (an undercut)
	// is first seen at 86, inside the gap; B's drops at 80 and 84 are seen at 86 as one drop of 2.
	const result = stats(hourlyLog({ hours: range(0, 120).filter(h => h < 77 || h > 85) }), { ordersPerDay: 4 });
	assert.equal(result.coverage.samples, 64);
	assert.equal(result.coverage.medianGapHours, 1);
	assert.equal(result.coverage.maxGapHours, 10);
	assert.deepEqual(result.coverage.events, { windowDays: 3, gapHours: 3, coveredDays: 2.5833, fraction: 0.8611 }); // 62 h of 72
	assert.deepEqual(result.coverage.volume, { windowDays: 3, gapHours: 24, coveredDays: 3, fraction: 1 });
	assert.equal(result.repriceEvents, 5);
	assert.equal(result.avgDaysIdle, 0.5167); // (62 / 24) / 5
	assert.equal(result.undercutsPerDay, 0.7742); // 2 / (62 / 24): 54 and 102, not 78
	assert.equal(result.fillsPerDay, 6);
	assert.equal(result.vanishedUnitsPerDay, 0);
});

test('censored: nothing re-prices, avg days idle is the covered days', () => {
	const log = foldedLog(range(0, 72), h => [row(2, 100, 1000 - Math.floor(h / 4)), row(6, 120, 3)]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(72), ordersPerDay: 4 });
	assert.equal(result.coverage.events.coveredDays, 3);
	assert.equal(result.repriceEvents, 0);
	assert.equal(result.avgDaysIdle, 3);
	assert.equal(result.censored, true);
	assert.equal(result.undercutsPerDay, 0);
});

test('windowDays and now clip the window: only samples in [to - windowDays, to] count', () => {
	const log = hourlyLog();
	const oneDay = stats(log, { ordersPerDay: 4, windowDays: 1 });
	assert.equal(oneDay.coverage.samples, 25);
	assert.equal(oneDay.coverage.from, at(96));
	assert.deepEqual(oneDay.coverage.events, { windowDays: 1, gapHours: 3, coveredDays: 1, fraction: 1 });
	assert.equal(oneDay.repriceEvents, 2); // 102, 114
	assert.equal(oneDay.avgDaysIdle, 0.5);
	assert.equal(oneDay.undercutsPerDay, 1); // 102
	assert.equal(oneDay.fillsPerDay, 6); // 100, 104, ..., 120

	// `now` between samples: the window ends at the newest sample at or before it; later ones are
	// ignored. A 3-day window ending at hour 60 starts before the first sample: 2.5 days covered.
	const early = computeMarketStats({ log, stationId: STATION, now: at(60.5), ordersPerDay: 4 });
	assert.equal(early.coverage.to, at(60));
	assert.equal(early.coverage.from, at(-12));
	assert.equal(early.coverage.samples, 61);
	assert.deepEqual(early.coverage.events, { windowDays: 3, gapHours: 3, coveredDays: 2.5, fraction: 0.8333 });
	assert.equal(early.repriceEvents, 5); // 6, 18, 30, 42, 54
	assert.equal(early.avgDaysIdle, 0.5);
	assert.equal(early.undercutsPerDay, 1.2); // 6, 30, 54 over 2.5 days
	assert.equal(early.fillsPerDay, 6); // 15 units over 2.5 days
});

test('buy orders and other stations are ignored; the station id may be a string', () => {
	const clean = stats(hourlyLog(), { ordersPerDay: 4 });
	assert.deepEqual(stats(hourlyLog({ noise: true }), { ordersPerDay: 4 }), clean);
	assert.deepEqual(stats(hourlyLog({ noise: true }), { ordersPerDay: 4, stationId: String(STATION) }), clean);
	// At the other station only its own order counts: one unit an hour, re-pricing every hour.
	const other = stats(hourlyLog({ noise: true }), { ordersPerDay: 4, stationId: OTHER_STATION });
	assert.equal(other.repriceEvents, 72);
	assert.equal(other.fillsPerDay, 24);
});

// ---- volume: fills, vanished orders, unstored samples

test('fills are drops of orders present in both samples; a vanished order counts apart; a new order is no fill', () => {
	// Checks at 0, 12, 24 over a 1-day window. P drops 10 -> 7 -> 4 (fills 6); V (5 units) is gone
	// at 24 (vanished 5); W arrives at 12 with 8 units at 98, under the best of 100 at hour 0.
	const log = bookLog([sample(0), sample(12), sample(24)], [
		order(1, { firstSeen: 0, lastSeen: 24, path: [[0, 100, 10], [12, 100, 7], [24, 100, 4]] }),
		order(2, { firstSeen: 0, lastSeen: 12, path: [[0, 101, 5]] }),
		order(3, { firstSeen: 12, lastSeen: 24, path: [[12, 98, 8]] })
	]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(24), windowDays: 1 });
	assert.deepEqual(result.coverage.events, { windowDays: 1, gapHours: 12, coveredDays: 1, fraction: 1 }); // 12 h apart is within a 12 h gap
	assert.deepEqual(result.coverage.volume, { windowDays: 1, gapHours: 24, coveredDays: 1, fraction: 1 });
	assert.equal(result.fillsPerDay, 6);
	assert.equal(result.vanishedUnitsPerDay, 5);
	assert.equal(result.repriceEvents, 0);
	assert.equal(result.censored, true);
	assert.equal(result.undercutsPerDay, 1); // W's first entry
	// In-band volume 15, 20, 12 at 0, 0.5, 1 days.
	assert.equal(result.stockTrendPerDay, -3);
});

test('a stored: false sample saw the book unchanged: orders stay present until a stored sample drops them', () => {
	// P (5 units) was last stored at 0 and is gone at the stored check at 4; Q drops 9 -> 6 at 4.
	const log = bookLog([sample(0), sample(1, false), sample(2, false), sample(3, false), sample(4)], [
		order(1, { firstSeen: 0, lastSeen: 0, path: [[0, 100, 5]] }),
		order(2, { firstSeen: 0, lastSeen: 4, path: [[0, 101, 9], [4, 101, 6]] })
	]);
	const before = computeMarketStats({ log, stationId: STATION, now: at(3) });
	assert.equal(before.vanishedUnitsPerDay, 0);
	assert.equal(before.fillsPerDay, 0);
	assert.equal(before.stockTrendPerDay, 0); // 14 units throughout

	const after = computeMarketStats({ log, stationId: STATION, now: at(4) });
	assert.equal(after.coverage.volume.coveredDays, 0.1667); // 4 h
	assert.equal(after.vanishedUnitsPerDay, 30); // 5 units over 4 h
	assert.equal(after.fillsPerDay, 18); // 3 units over 4 h
});

// ---- fillsByDay and the two windows

// One order at the station whose volumeRemain falls by drops[i] between hour i and hour i + 1.
const dropLog = (drops) => {
	const volumes = [10000];
	for (const d of drops) volumes.push(volumes[volumes.length - 1] - d);
	return bookLog(volumes.map((_, h) => sample(h)), [
		order(1, { firstSeen: 0, lastSeen: volumes.length - 1, path: volumes.map((v, h) => [h, 100, v]) })
	]);
};

test('fillsByDay: fills of one hourly pair inside one day make one entry with that hour covered', () => {
	const log = bookLog([sample(1), sample(2)], [order(1, { firstSeen: 1, lastSeen: 2, path: [[1, 100, 50], [2, 100, 42]] })]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(2), windowDays: 1 });
	assert.deepEqual(result.fillsByDay, [{ date: '2026-11-01', units: 8, coveredHours: 1 }]);
	assert.equal(result.fillsPerDay, 192); // 8 units / (1 h)
});

test('fillsByDay: a pair from 23:30 to 00:30 splits its units and time evenly across the two days', () => {
	const log = bookLog([sample(23.5), sample(24.5)], [order(1, { firstSeen: 23.5, lastSeen: 24.5, path: [[23.5, 100, 50], [24.5, 100, 40]] })]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(24.5), windowDays: 2 });
	assert.deepEqual(result.fillsByDay, [
		{ date: '2026-11-01', units: 5, coveredHours: 0.5 },
		{ date: '2026-11-02', units: 5, coveredHours: 0.5 }
	]);
});

test('fillsByDay: a pair across several midnights splits by time; a day with covered time and no fills reads 0 units', () => {
	// 22:00 on the 1st to 02:00 on the 3rd is 28 h, within a 30-hour gap only if we allow it: volume gap is 24 h, so use two pairs.
	const log = bookLog([sample(22), sample(46), sample(50)], [order(1, { firstSeen: 22, lastSeen: 50, path: [[22, 100, 100], [46, 100, 76], [50, 100, 76]] })]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(50), windowDays: 3 });
	assert.deepEqual(result.fillsByDay, [
		{ date: '2026-11-01', units: 2, coveredHours: 2 },
		{ date: '2026-11-02', units: 22, coveredHours: 24 },
		{ date: '2026-11-03', units: 0, coveredHours: 2 }
	]);
});

test('fillsByDay: a day with no covered time is absent; a sample older than both windows is not in it', () => {
	// hours 0-1 covered, then a 40 h gap (not covered), then hours 41-42
	const log = bookLog([sample(0), sample(1), sample(41), sample(42)], [
		order(1, { firstSeen: 0, lastSeen: 42, path: [[0, 100, 100], [1, 100, 90], [41, 100, 80], [42, 100, 70]] })
	]);
	const result = computeMarketStats({ log, stationId: STATION, now: at(42), windowDays: 3 });
	assert.deepEqual(result.fillsByDay.map(d => d.date), ['2026-11-01', '2026-11-02']);
	// a one-day window ending at hour 42 leaves out the hour 0-1 pair
	const short = computeMarketStats({ log, stationId: STATION, now: at(42), windowDays: 1 });
	assert.deepEqual(short.fillsByDay, [{ date: '2026-11-02', units: 10, coveredHours: 1 }]);
	assert.equal(short.coverage.samples, 2);
});

test('two windows: events over 1 day, volume over 2 days; both end at the newest sample', () => {
	// hourly samples over hours 0..48; one order loses 2 units an hour; A re-prices every 6 h
	const hours = range(0, 48);
	const log = bookLog(hours.map(h => sample(h)), [
		order(1, { firstSeen: 0, lastSeen: 48, path: hours.map(h => [h, 100, 1000 - 2 * h]) }),
		order(2, { firstSeen: 0, lastSeen: 48, path: hours.filter(h => h % 6 === 0).map(h => [h, 90 + (h / 6) % 2, 5]) })
	]);
	const both = computeMarketStats({ log, stationId: STATION, now: at(48), windowDays: 1, volumeWindowDays: 2, ordersPerDay: 4 });
	assert.equal(both.coverage.windowDays, 1);
	assert.deepEqual([both.coverage.events.windowDays, both.coverage.events.coveredDays, both.coverage.events.fraction], [1, 1, 1]);
	assert.deepEqual([both.coverage.volume.windowDays, both.coverage.volume.coveredDays, both.coverage.volume.fraction], [2, 2, 1]);
	assert.equal(both.coverage.samples, 25, 'the samples of the events window');
	assert.equal(both.coverage.from, at(24));
	assert.equal(both.fillsPerDay, 48); // 96 units over 2 days
	assert.deepEqual(both.fillsByDay.map(d => d.date), ['2026-11-01', '2026-11-02']); // ends exactly at midnight
	// the events figures equal those of a plain 1-day window
	const plain = computeMarketStats({ log, stationId: STATION, now: at(48), windowDays: 1, ordersPerDay: 4 });
	for (const key of ['repriceEvents', 'avgDaysIdle', 'censored', 'undercutsPerDay']) assert.equal(both[key], plain[key], key);
	assert.deepEqual(both.coverage.events, plain.coverage.events);
	assert.equal(plain.fillsPerDay, 48);
	// and the volume figures those of a plain 2-day window
	const wide = computeMarketStats({ log, stationId: STATION, now: at(48), windowDays: 2, ordersPerDay: 4 });
	for (const key of ['fillsPerDay', 'fillsByDay', 'vanishedUnitsPerDay', 'stockTrendPerDay']) assert.deepEqual(both[key], wide[key], key);
	assert.deepEqual(both.coverage.volume, wide.coverage.volume);
	assert.ok(both.repriceEvents < wide.repriceEvents, 'the events window is the shorter one');
});

test('volumeWindowDays defaults to windowDays and is validated like it', () => {
	const log = dropLog([1, 2, 3]);
	const base = { log, stationId: STATION, now: at(3), windowDays: 1 };
	assert.deepEqual(computeMarketStats(base), computeMarketStats({ ...base, volumeWindowDays: 1 }));
	for (const bad of [0, -1, NaN, Infinity]) assert.throws(() => computeMarketStats({ ...base, volumeWindowDays: bad }), RangeError);
});

test('fillsByDay: units x 24 / covered hours equals fillsPerDay on a multi-day fixture', () => {
	const result = computeMarketStats({ log: hourlyLog({ hours: range(0, 100) }), stationId: STATION, now: at(100), windowDays: 4 });
	const units = result.fillsByDay.reduce((sum, d) => sum + d.units, 0);
	const hours = result.fillsByDay.reduce((sum, d) => sum + d.coveredHours, 0);
	assert.ok(result.fillsByDay.length >= 4);
	assert.ok(units > 0);
	approx(units * 24 / hours, result.fillsPerDay, 1e-3);
});

test('no spike cap here: one big pair among small ones counts in full (the estimate caps by day)', () => {
	const result = computeMarketStats({ log: dropLog([2, 0, 300, 5, 3, 1]), stationId: STATION, now: at(6), windowDays: 1 });
	assert.equal(result.fillsPerDay, 1244); // 311 units / 0.25 days
	assert.deepEqual(result.fillsByDay, [{ date: '2026-11-01', units: 311, coveredHours: 6 }]);
	assert.equal('fillSpike' in result || 'fillsPerDayUncapped' in result, false);
	assert.equal(result.vanishedUnitsPerDay, 0);
});

// ---- stock trend

test('stockTrendPerDay: positive when in-band stock grows, null with fewer than three covered samples', () => {
	// A new 10-unit order at 100 every 12 h: in-band stock steps up 20 a day.
	const growing = foldedLog(range(0, 72), h => range(0, Math.floor(h / 12)).map(k => row(10 + k, 100, 10)));
	const up = computeMarketStats({ log: growing, stationId: STATION, now: at(72) });
	assert.ok(up.stockTrendPerDay > 0);
	approx(up.stockTrendPerDay, 20, 1);

	const two = bookLog([sample(0), sample(12)], [order(1, { firstSeen: 0, lastSeen: 12, path: [[0, 100, 10], [12, 100, 8]] })]);
	assert.equal(computeMarketStats({ log: two, stationId: STATION, now: at(12) }).stockTrendPerDay, null);

	// Three samples in the window, but the third is 36 h after the second: only two are covered.
	const gappy = bookLog([sample(0), sample(12), sample(48)], [order(1, { firstSeen: 0, lastSeen: 48, path: [[0, 100, 10], [12, 100, 8], [48, 100, 2]] })]);
	const result = computeMarketStats({ log: gappy, stationId: STATION, now: at(48) });
	assert.equal(result.coverage.samples, 3);
	assert.equal(result.stockTrendPerDay, null);
	assert.equal(result.fillsPerDay, 4); // the covered pair only: 2 units over 12 h
});

// ---- in band

test('a re-price counts only while the order is in band at that sample', () => {
	// Best is 100 throughout; band edge 175 at the default 0.75, 120 at 0.2. X re-prices 150 -> 160 -> 150.
	const log = bookLog([sample(0), sample(6), sample(12)], [
		order(1, { firstSeen: 0, lastSeen: 12, path: [[0, 100, 5]] }),
		order(2, { firstSeen: 0, lastSeen: 12, path: [[0, 150, 5], [6, 160, 5], [12, 150, 5]] })
	]);
	assert.equal(computeMarketStats({ log, stationId: STATION, now: at(12), windowDays: 0.5 }).repriceEvents, 2);
	assert.equal(computeMarketStats({ log, stationId: STATION, now: at(12), windowDays: 0.5, supplyBand: 0.2 }).repriceEvents, 0);
});

test('invalid inputs throw', () => {
	const log = bookLog([sample(0)]);
	assert.throws(() => computeMarketStats({ log, stationId: STATION, now: 'not a time' }), TypeError);
	assert.throws(() => computeMarketStats({ log, stationId: STATION, now: at(0), windowDays: 0 }), RangeError);
	assert.throws(() => computeMarketStats({ log, stationId: STATION, now: at(0), ordersPerDay: -1 }), RangeError);
});
