const test = require('node:test');
const assert = require('node:assert/strict');
const estimate = require('../public/estimate.js');

const { computeItemReport, applyFilters, limitBreaches, getOrdinaryPrice, typicalOrdersPerDay, defaultConfig } = estimate;
const { roundMils, recencyWeight, dayAge } = estimate._internal;

const NOW = new Date('2026-06-01T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const M = 1e6;

const dateForAge = age => new Date(Date.UTC(2026, 5, 1) - age * DAY_MS).toISOString().slice(0, 10);
const isoHoursAgo = hours => new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();

// A flat day (highest === lowest === average) counts all its volume as sell-side volume.
const flatDay = (age, price, volume) => ({ date: dateForAge(age), average: price, highest: price, lowest: price, volume, order_count: 1 });
const flatHistory = (fromAge, toAge, price, volume) => {
	const days = [];
	for (let age = toAge; age >= fromAge; age--) days.push(flatDay(age, price, volume));
	return days;
};

const sellOrder = (price, volume_remain, hoursAgo = 48) => ({ price, volume_remain, is_buy_order: false, issued: isoHoursAgo(hoursAgo) });

const weightTotal = (() => {
	let total = 0;
	for (let age = 1; age <= defaultConfig.DAYS_CONSIDERED; age++) total += recencyWeight(age, defaultConfig.RECENCY_HALF_LIFE_DAYS);
	return total;
})();

const approx = (actual, expected, eps = 1e-6) => assert.ok(Math.abs(actual - expected) <= eps, `${actual} !== ${expected} (±${eps})`);

// Base scenario: 30 full days at 10M, 10 units/day => dailyDemand 10.
// Dest best 9M => sellPrice 9M - 0.01; every order is within the 75% supply band (edge 15.75M).
const baseDays = () => flatHistory(1, 30, 10 * M, 10);
const baseDest = () => [
	sellOrder(9 * M, 3),
	sellOrder(9.8 * M, 4),
	sellOrder(10 * M, 5, 60 * 24) // 60 days idle, so it carries no rival weight
];
const SELL_PRICE = 9 * M - 0.01;
// the two orders touched 2 days ago count 0.75^2 each: 1.125 rivals, a share of 1 / 2.125 = 0.47, so the
// cap is 10/day x 0.47 x 5 days = 23.5 => 23 units
const BASE_RIVALS = 2 * 0.75 * 0.75;
const BASE_SHARE = 1 / (1 + BASE_RIVALS);
const REVENUE_BEFORE_RELISTS = SELL_PRICE * (1 - defaultConfig.SELL_TAX);
// each rival re-prices about once a day, each answered by one relist over the 5-day horizon: 5.625 relists at
// the default listing fee rate on half the stock = 5.625 x 2.4% x 9M x 0.5 = 0.61M
const BASE_RELISTS = BASE_RIVALS * defaultConfig.REPRICES_PER_RIVAL_PER_DAY * defaultConfig.DAYS_TO_COMPLETE;
const RELIST_PER_ITEM = BASE_RELISTS * defaultConfig.RELIST_FEE_RATE * SELL_PRICE * defaultConfig.RELIST_REMAINING_FRACTION;
const REVENUE_PER_ITEM = REVENUE_BEFORE_RELISTS - RELIST_PER_ITEM;

test('getOrdinaryPrice returns dominant bucket price; null for no days', () => {
	assert.equal(getOrdinaryPrice([]), null);
	const days = [flatDay(1, 100, 10), flatDay(2, 101, 10), flatDay(3, 300, 5)];
	approx(getOrdinaryPrice(days), 100.5);
});

test('ordinary price ignores days older than ORDINARY_PRICE_DAYS', () => {
	// Recent 90 days: high 2M, low 1M, average 1.5M, except a spike to 8M yesterday.
	// Older days: 10M with huge volume.
	const recent = [];
	for (let age = 90; age >= 1; age--) recent.push({ date: dateForAge(age), average: 1.5 * M, highest: age === 1 ? 8 * M : 2 * M, lowest: 1 * M, volume: 10 });
	const old = flatHistory(91, 200, 10 * M, 100000);
	// No dest orders, so sellPrice = average of the last 5 profitable days' capped highs, where the
	// cap is max(ordinaryPrice, trailing 10-day average high). With the 90-day window the ordinary
	// price is 1.5M, so the spike day is capped at the trailing average (9*2M + 8M)/10 = 2.6M and
	// the last five days average (4*2M + 2.6M)/5 = 2.12M. With old days included the ordinary price
	// would be ~10M and the spike would count in full (3.2M).
	const report = computeItemReport({
		srcOrders: [sellOrder(0.5 * M, 1000)],
		destOrders: [],
		destDays: [...old, ...recent],
		now: NOW
	});
	assert.equal(report.revenuePerItemMil, Number(roundMils(Math.floor(2.12 * M * (1 - defaultConfig.SELL_TAX)), 3)));
});

test('recency weight: a day 30 days old counts half', () => {
	approx(recencyWeight(30, 30), 0.5);
	approx(recencyWeight(0, 30), 1);

	const run = age => computeItemReport({
		srcOrders: [sellOrder(1 * M, 1000)],
		destOrders: [],
		destDays: [flatDay(age, 10 * M, 1000)],
		now: NOW
	});
	const old = run(30);
	approx(old.dailyDemand, Math.round(0.5 * 1000 / weightTotal * 100) / 100, 0.001);
	const fresh = run(1);
	approx(fresh.dailyDemand, Math.round(recencyWeight(1, 30) * 1000 / weightTotal * 100) / 100, 0.001);
	assert.ok(old.dailyDemand < fresh.dailyDemand);
	// days beyond DAYS_CONSIDERED contribute nothing
	assert.equal(run(31).dailyDemand, 0);
});

test('full window of constant volume gives dailyDemand equal to that volume', () => {
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.dailyDemand, 10);
	assert.equal(report.activeDaysFraction, 1);
});

test('listed stock is not subtracted: the cap follows the rivals, not the units they list', () => {
	// the sell price is at most the cheapest listing - 0.01, so no listed unit is ahead of ours; only each
	// seller's chance of undercutting us counts. Ten times the units on the same orders give the same cap.
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	const deep = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest().map(o => ({ ...o, volume_remain: o.volume_remain * 10 })), destDays: baseDays(), now: NOW });
	assert.equal(report.horizonVolume, 23);
	assert.equal(deep.horizonVolume, report.horizonVolume);
	assert.equal(deep.volume, report.volume);
	assert.equal(deep.rivals, report.rivals);
	assert.equal(deep.daysToClear, report.daysToClear);
	assert.ok(deep.daysOfSupply > report.daysOfSupply, 'days of supply still counts the listed stock');
	assert.ok(!('competingVolume' in report));
	assert.ok(!('COMPETE_BAND' in defaultConfig), 'no competing band is read any more');
});

test('days of supply counts dest orders within SUPPLY_BAND of sellPrice; null without demand or sellPrice', () => {
	const destOrders = [sellOrder(1 * M, 4), sellOrder(1.6 * M, 6), sellOrder(1.8 * M, 50)];
	const report = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders, destDays: baseDays(), now: NOW });
	assert.equal(report.dailyDemand, 10);
	assert.equal(report.daysOfSupply, 1); // (4 + 6) / 10; the 1.8M order is outside the 75% band (edge 1.7325M)

	const noDemand = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders, destDays: [], now: NOW });
	assert.equal(noDemand.daysOfSupply, null);

	const noSellPrice = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [], destDays: [], now: NOW });
	assert.equal(noSellPrice.daysOfSupply, null);
});

test('buy cap = demand x share x horizon, walked up the source book', () => {
	// demand 10/day x share 1 / (1 + 1.125 rivals) x 5 days = 23.5 => 23 units (demand minus listed stock gave 43)
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.rivals, 1.13);
	assert.equal(report.share, 0.471);
	assert.equal(report.volume, Math.floor(10 * BASE_SHARE * 5));
	assert.equal(report.volume, 23);
	assert.equal(report.stopReason, 'horizon');
	assert.equal(report.horizonVolume, 23);
	assert.equal(report.daysToClear, 4.89); // 23 / (10 x 0.47): the cap bound, so just under the horizon
	assert.equal(report.stopPriceMil, null);
	assert.equal(report.stopRoi, null);
	assert.equal(report.floored, false);
});

test('a cap under one unit (slow demand split among many rivals) => 1 unit shown, filtered as nothing to buy', () => {
	// 1/day of demand and five sellers who touched their orders just now at 12M (in band; the sell price is the
	// history's 10M): share 1/6, cap 1 x 1/6 x 5 = 0.83, so the walk buys 0 and the figures are for 1 unit
	const destOrders = [1, 2, 3, 4, 5].map(() => sellOrder(12 * M, 10, 0));
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders, destDays: flatHistory(1, 30, 10 * M, 1), now: NOW });
	assert.equal(report.rivals, 5);
	assert.equal(report.share, 0.167);
	assert.equal(report.volume, 1);
	assert.equal(report.floored, true);
	assert.equal(report.stopReason, 'horizon');
	assert.equal(report.horizonVolume, 0);
	assert.equal(report.sellPriceMil, 10);
	assert.equal(report.costPerItemMil, 1.1);
	// 10M less 10.4% tax and listing fee, less 5 rivals x 5 days = 25 relists x 2.4% x 10M x half the stock (3M)
	assert.equal(report.expectedRelists, 25);
	assert.equal(report.relistCostPerItemMil, 3);
	assert.equal(report.revenuePerItemMil, 5.96);
	assert.equal(report.roi, 5.42);
	assert.equal(report.daysToClear, 6); // 1 unit / (1/day x 1/6)
	assert.equal(report.dailyProfitMil, 0.81); // (5.96M - 1.1M) / 6, truncated
	assert.equal(report.filteredReason, 'nothing to buy');
});

test('ROI floor on the cheapest order: 1 unit shown, filtered as nothing to buy', () => {
	// 8M returns REVENUE_PER_ITEM / 8.8M = 0.85x, below MIN_ROI, so the walk buys nothing
	const report = computeItemReport({ srcOrders: [sellOrder(8 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.volume, 1);
	assert.equal(report.floored, true);
	assert.equal(report.stopReason, 'roi');
	assert.equal(report.stopPriceMil, 8);
	assert.equal(report.stopRoi, 0.85);
	assert.equal(report.horizonVolume, 23);
	assert.equal(report.costPerItemMil, 8.8);
	assert.equal(report.roi, 0.85);
	assert.equal(report.daysToClear, 0.21); // 1 / (10 x 0.47)
	assert.equal(report.filteredReason, 'nothing to buy');
	// the figures are below the ROI floor; that is the page's ROI column filter to flag, not limitBreaches's
	assert.ok(report.roi < defaultConfig.MIN_ROI);
	assert.ok(!limitBreaches(report, {}).includes('roi'));
});

test('an empty book keeps the volume-0 fallback', () => {
	// a sell order with nothing left: no unit to show
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 0)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.volume, 0);
	assert.equal(report.floored, false);
	assert.equal(report.stopReason, 'book');
	assert.equal(report.costPerItemMil, 1); // no hauling in the fallback
	assert.equal(report.dailyProfitMil, 0);
	assert.equal(report.filteredReason, 'not profitable');
});

test('nothing is floored without a sell price to value the unit at, or when the cheapest order is over the spend cap', () => {
	// no dest orders and no profitable day: no sell price, so the raw-prices fallback stays
	const noPrice = computeItemReport({ srcOrders: [sellOrder(100 * M, 10)], destOrders: [], destDays: flatHistory(1, 30, 10 * M, 10), now: NOW });
	assert.equal(noPrice.volume, 0);
	assert.equal(noPrice.floored, false);
	assert.equal(noPrice.sellPriceMil, null);
	assert.equal(noPrice.filteredReason, 'not profitable');

	// the cheapest order alone is over COST_LIMIT: the walk stops on the spend cap and nothing is floored
	const dear = computeItemReport({ srcOrders: [sellOrder(2 * M, 10)], destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { COST_LIMIT: 1 * M } });
	assert.equal(dear.volume, 0);
	assert.equal(dear.floored, false);
	assert.equal(dear.stopReason, 'cost');
});

test('marginal ROI stop walks only the cheap orders; caller orders are not mutated', () => {
	// ROI vs ~7.46M revenue (after the relists): 1M -> 6.8, 4M -> 1.69, 6M -> 1.13 (< 1.5, stop); the cap is 23
	const srcOrders = [sellOrder(6 * M, 10), sellOrder(1 * M, 10), sellOrder(4 * M, 10)];
	const report = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.volume, 20);
	assert.equal(report.stopReason, 'roi');
	assert.deepEqual(srcOrders.map(o => o.volume_remain), [10, 10, 10]);

	// daysToClear = 20 / (10 x 0.47)
	assert.equal(report.daysToClear, 4.25);

	const cost = 10 * 1 * M * 1.1 + 10 * 4 * M * 1.1;
	const revenue = 20 * REVENUE_PER_ITEM;
	const profit = revenue - cost;
	assert.equal(report.dailyProfitMil, Number(roundMils(profit / (20 / (10 * BASE_SHARE)))));
	assert.equal(report.roi, Math.round(revenue / cost * 100) / 100);
	assert.equal(report.costPerItemMil, Number(roundMils(Math.ceil(cost / 20), 3)));
	assert.equal(report.revenuePerItemMil, Number(roundMils(Math.floor(revenue / 20), 3)));
	assert.equal(report.profitPerItemMil, Number(roundMils(profit / 20, 3)));
});

test('daysToClear below 1 does not inflate daily profit', () => {
	// Demand 100/day, no competition, only 20 units available => daysToClear 0.2
	const report = computeItemReport({
		srcOrders: [sellOrder(1 * M, 20)],
		destOrders: [],
		destDays: flatHistory(1, 30, 10 * M, 100),
		now: NOW
	});
	assert.equal(report.volume, 20);
	assert.equal(report.daysToClear, 0.2);
	const profit = 20 * (10 * M * (1 - defaultConfig.SELL_TAX) - 1.1 * M);
	assert.equal(report.dailyProfitMil, Number(roundMils(profit / 1)));
});

test('COST_LIMIT caps the spend', () => {
	const report = computeItemReport({
		srcOrders: [sellOrder(1 * M, 1000)],
		destOrders: baseDest(),
		destDays: baseDays(),
		now: NOW,
		config: { COST_LIMIT: 10 * M }
	});
	// Budget is tracked on cost incl. hauling (1.1M/unit) but units are sized
	// by order price, as in the old code: day 1 buys 4 (4.4M), day 2 buys 5 (9.9M), day 3 cannot afford one.
	assert.equal(report.volume, 9);
	assert.equal(report.stopReason, 'cost');
	assert.equal(report.stopPriceMil, 1);
});

test('ROI floor stops the walk and reports the order it stopped at', () => {
	// 1M clears the floor; the 8M order returns REVENUE_PER_ITEM / 8.8M = 0.85x, below MIN_ROI
	const srcOrders = [sellOrder(1 * M, 10), sellOrder(8 * M, 1000)];
	const report = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.volume, 10);
	assert.equal(report.stopReason, 'roi');
	assert.equal(report.stopPriceMil, 8);
	assert.equal(report.stopRoi, Math.round(REVENUE_PER_ITEM / (8 * M * 1.1) * 100) / 100);
	assert.equal(report.stopRoi, 0.85);
	assert.equal(report.horizonVolume, 23);
});

test('source book running out is reported, unless it ran out exactly at the cap', () => {
	const short = computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(short.volume, 10);
	assert.equal(short.stopReason, 'book');
	assert.equal(short.stopPriceMil, null);
	assert.equal(short.stopRoi, null);
	assert.equal(short.horizonVolume, 23);

	// 23 is exactly the cap: the cap wins
	const exact = computeItemReport({ srcOrders: [sellOrder(1 * M, 23)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(exact.volume, 23);
	assert.equal(exact.stopReason, 'horizon');
});

test('target volume walks the source book to the target, past the ROI floor', () => {
	// the 8M order returns 0.85x, below MIN_ROI, so the recommendation stops at the 10 cheap units
	const srcOrders = [sellOrder(1 * M, 10), sellOrder(8 * M, 1000)];
	const recommended = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(recommended.volume, 10);
	assert.equal(recommended.stopReason, 'roi');
	assert.equal(recommended.targetVolume, null);

	const report = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW, targetVolume: 30 });
	assert.equal(report.volume, 30);
	assert.equal(report.stopReason, 'target');
	assert.equal(report.targetVolume, 30);
	assert.equal(report.horizonVolume, 23); // the demand cap is still reported
	assert.equal(report.stopPriceMil, null);
	assert.equal(report.stopRoi, null);
	assert.equal(report.costPerItemMil, 6.23); // (10 x 1.1M + 20 x 8.8M) / 30 = 6.233M
	assert.equal(report.roi, 1.2); // 30 x 7.46M / 187M
	assert.equal(report.roi < defaultConfig.MIN_ROI, true);
	assert.equal(report.filteredReason, null); // a slim ROI is the page's column filter now, not the estimate's; the page keeps the recommendation's filtered state anyway
	assert.deepEqual(srcOrders.map(o => o.volume_remain), [10, 1000]);
});

test('a target below the recommendation buys only the cheapest units', () => {
	const srcOrders = [sellOrder(1 * M, 10), sellOrder(2 * M, 100)];
	const recommended = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(recommended.volume, 23);
	assert.ok(recommended.costPerItemMil > 1.1);

	const report = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW, targetVolume: 5 });
	assert.equal(report.volume, 5);
	assert.equal(report.costPerItemMil, 1.1);
	assert.equal(report.stopReason, 'target');
});

test('a target beyond the book reports the book', () => {
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destOrders: baseDest(), destDays: baseDays(), now: NOW, targetVolume: 20 });
	assert.equal(report.volume, 10);
	assert.equal(report.stopReason, 'book');
	assert.equal(report.targetVolume, 20);
});

test('a target under the spend cap reports the cap', () => {
	const report = computeItemReport({
		srcOrders: [sellOrder(1 * M, 1000)],
		destOrders: baseDest(),
		destDays: baseDays(),
		now: NOW,
		targetVolume: 20,
		config: { COST_LIMIT: 10 * M }
	});
	assert.equal(report.volume, 9); // as the COST_LIMIT test above: 4 a day for two days (8.8M), then 1 more fits
	assert.equal(report.stopReason, 'cost');
	assert.equal(report.stopPriceMil, 1);
});

test('target 0 buys nothing', () => {
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, targetVolume: 0 });
	assert.equal(report.volume, 0);
	assert.equal(report.floored, false); // a targeted walk is never floored
	assert.equal(report.stopReason, 'target');
	assert.equal(report.dailyProfitMil, 0);
	assert.equal(report.filteredReason, 'not profitable');
});

test('a loss keeps its digits: negative mils are not cut to -0', () => {
	assert.equal(roundMils(-2940, 3), '-0.00294');
	assert.equal(roundMils(-12345, 3), '-0.0123');
	// a cheap item bought toward a target past the ROI floor: 9,500 ISK a unit against a 9,000 ISK best dest sell
	const report = computeItemReport({ srcOrders: [sellOrder(9500, 100)], destOrders: [sellOrder(9000, 3)], destDays: flatHistory(1, 30, 10000, 10), now: NOW, targetVolume: 20 });
	assert.equal(report.volume, 20);
	assert.ok(report.profitPerItemMil < 0, `profitPerItemMil ${report.profitPerItemMil}`);
	assert.ok(report.dailyProfitMil < 0, `dailyProfitMil ${report.dailyProfitMil}`);
});

test('always-show ignores the ROI stop but still respects the cap, and bypasses filters', () => {
	const srcOrders = [sellOrder(6 * M, 10), sellOrder(1 * M, 10), sellOrder(4 * M, 10), sellOrder(7 * M, 100)];
	const report = computeItemReport({ srcOrders, destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { isAlwaysShow: true } });
	assert.equal(report.volume, 23);
	assert.equal(report.stopReason, 'horizon');
	assert.equal(report.filteredReason, null);
	assert.equal(applyFilters({ volume: 0, dailyProfitMil: 0 }, { isAlwaysShow: true }), null);
});

test('no source sell orders => null', () => {
	assert.equal(computeItemReport({ srcOrders: [], destOrders: baseDest(), destDays: baseDays(), now: NOW }), null);
	const buyOnly = [{ price: 1 * M, volume_remain: 10, is_buy_order: true, issued: isoHoursAgo(1) }];
	assert.equal(computeItemReport({ srcOrders: buyOnly, destOrders: baseDest(), destDays: baseDays(), now: NOW }), null);
});

test('bad input is caught and returns null', () => {
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destDays: [{ date: null }], now: NOW }), null);
	} finally {
		console.warn = warn;
	}
});

test('seller count and days since update', () => {
	const destOrders = [sellOrder(9 * M, 1, 12), sellOrder(9.5 * M, 1, 20), sellOrder(9.6 * M, 1, 30), sellOrder(9.7 * M, 1, 100)];
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destOrders, destDays: baseDays(), now: NOW });
	assert.equal(report.activeSellers, 3); // 12h, 20h, 30h are within 24h of the newest (12h); 100h is not
	assert.equal(report.daysSinceSellerUpdate, 0.5);
	assert.equal(report.daysSinceInBandSellerUpdate, 0.5); // all four orders are in band here, so the in-band figure matches

	const ignored = computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destOrders, destDays: baseDays(), now: NOW, config: { ignoreOneActiveSeller: true } });
	assert.equal(ignored.activeSellers, 2);

	const none = computeItemReport({ srcOrders: [sellOrder(1 * M, 10)], destOrders: [], destDays: baseDays(), now: NOW });
	assert.equal(none.activeSellers, null);
	assert.equal(none.daysSinceSellerUpdate, null);
	assert.equal(none.daysSinceInBandSellerUpdate, null);
});

test('applyFilters reasons', () => {
	const ok = {
		volume: 10,
		costPerItemMil: 1,
		revenuePerItemMil: 5,
		dailyProfitMil: 20,
		activeDaysFraction: 0.5,
		daysSinceSellerUpdate: 3,
		activeSellers: 0
	};
	assert.equal(applyFilters(ok, {}), null);
	assert.equal(applyFilters(null, {}), 'no report');
	assert.equal(applyFilters({ ...ok, volume: 0 }, {}), 'not profitable');
	// daily profit, ROI and active days are the page's column filters now: alone, a low value passes
	assert.equal(applyFilters({ ...ok, dailyProfitMil: 0.5 }, {}), null);
	assert.equal(applyFilters({ ...ok, revenuePerItemMil: 1.2 }, {}), null);
	assert.equal(applyFilters({ ...ok, activeDaysFraction: 0.1 }, {}), null);
	// all three low at once, with units to buy, an idle seller and no rivals, still passes
	assert.equal(applyFilters({ ...ok, roi: 1.2, revenuePerItemMil: 1.2, dailyProfitMil: 0.5, activeDaysFraction: 0.1 }, {}), null);
	// a seller who just updated is no reason to hide a row (that filter is gone), whichever idle figure is short
	// and whatever the daily profit
	assert.equal(applyFilters({ ...ok, dailyProfitMil: 2, daysSinceSellerUpdate: 0.5 }, {}), null);
	assert.equal(applyFilters({ ...ok, dailyProfitMil: 2, daysSinceSellerUpdate: 0.01, daysSinceInBandSellerUpdate: 0.01 }, {}), null);
	assert.equal(applyFilters({ ...ok, dailyProfitMil: 2, daysSinceSellerUpdate: 1.01 }, {}), null);
	// many rivals beside a thin ROI and daily profit filter nothing: the share already lowered the quantity and
	// the daily profit, and the relists the revenue (the old rule hid this row: 5 + 1 > ROI 3 and 10 < 3 x 5)
	assert.equal(applyFilters({ ...ok, revenuePerItemMil: 3, dailyProfitMil: 10, activeSellers: 5, daysSinceSellerUpdate: 2, rivals: 5 }, {}), null);
	assert.equal(applyFilters({ ...ok, revenuePerItemMil: 1.1, dailyProfitMil: 0.1, rivals: 50 }, {}), null);
	assert.equal(applyFilters({ ...ok, revenuePerItemMil: 3, dailyProfitMil: 20, activeSellers: 5, daysSinceSellerUpdate: 2 }, {}), null);
	// what is left: no report, nothing to buy (a floored unit) and not profitable (nothing to show a unit of)
	assert.equal(applyFilters({ ...ok, floored: true, rivals: 50 }, {}), 'nothing to buy');
	// every reason is bypassed for always-show
	assert.equal(applyFilters({ ...ok, activeDaysFraction: 0 }, { isAlwaysShow: true }), null);
});

test('applyFilters: a floored report is filtered as nothing to buy, unless always-show', () => {
	assert.equal(applyFilters({ floored: true, volume: 1, dailyProfitMil: 50 }, {}), 'nothing to buy');
	assert.equal(applyFilters({ floored: true, volume: 1, dailyProfitMil: 50 }, { isAlwaysShow: true }), null);
	assert.equal(applyFilters({ floored: false, volume: 1, costPerItemMil: 1, revenuePerItemMil: 5, dailyProfitMil: 50, activeDaysFraction: 0.5 }, {}), null);
});

test('limitBreaches names the fields that break a limit', () => {
	// a low daily profit, ROI and active days are the page's column filters: they are not named here
	const broken = { volume: 10, dailyProfitMil: 0.5, revenuePerItemMil: 1, costPerItemMil: 1, activeDaysFraction: 0.1, daysSinceInBandSellerUpdate: 10, rivals: 0, daysToClear: 9 };
	assert.deepEqual(limitBreaches({ ...broken, daysToClear: 4 }, { DAYS_TO_COMPLETE: 5 }), []);
	assert.deepEqual(limitBreaches(broken, { DAYS_TO_COMPLETE: 5 }), ['daysToClear']);

	const healthy = { volume: 10, dailyProfitMil: 20, revenuePerItemMil: 5, costPerItemMil: 1, activeDaysFraction: 0.5, daysSinceInBandSellerUpdate: 3, rivals: 0, daysToClear: 4 };
	assert.deepEqual(limitBreaches(healthy, { DAYS_TO_COMPLETE: 5 }), []);
	assert.deepEqual(limitBreaches(healthy), [], 'the default config has the 5-day horizon');

	// a seller who just updated breaks no limit: the idle figures, short or not, are never named
	assert.deepEqual(limitBreaches({ ...healthy, daysSinceInBandSellerUpdate: 0.01, daysSinceSellerUpdate: 9 }, {}), []);
	const { daysSinceInBandSellerUpdate, ...noInBand } = healthy;
	assert.deepEqual(limitBreaches({ ...noInBand, daysSinceSellerUpdate: 0.01 }, {}), []);

	// rivals are never a breach, however many beside however thin a profit (the case the old competition rule named)
	assert.deepEqual(limitBreaches({ ...healthy, revenuePerItemMil: 3, costPerItemMil: 1, dailyProfitMil: 10, rivals: 5 }, {}), []);
	assert.deepEqual(limitBreaches({ ...healthy, revenuePerItemMil: 1.1, costPerItemMil: 1, dailyProfitMil: 0.1, rivals: 50 }, {}), []);

	// the horizon is the config's: the same days to clear is fine against a longer one
	assert.deepEqual(limitBreaches({ ...healthy, daysToClear: 9 }, { DAYS_TO_COMPLETE: 10 }), []);
	assert.deepEqual(limitBreaches({ ...healthy, daysToClear: null }, {}), []);

	// always-show and floored do not matter
	assert.deepEqual(limitBreaches({ ...healthy, volume: 0, dailyProfitMil: 0 }, {}), []);
	assert.deepEqual(limitBreaches({ ...broken, floored: true }, { isAlwaysShow: true, DAYS_TO_COMPLETE: 5 }), ['daysToClear']);
	assert.deepEqual(limitBreaches(null, {}), []);

	// a healthy estimate has none of them and still passes applyFilters
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(applyFilters(report, {}), null);
	assert.equal(report.filteredReason, null);
	assert.deepEqual(limitBreaches(report, {}), []);
});

test('regression: realistic fixture produces the full report shape', () => {
	// 60 days of noisy history around 25M with a spike day and some quiet days.
	const destDays = [];
	for (let age = 60; age >= 1; age--) {
		if (age % 7 === 3) continue; // no trades that day
		const base = 25 * M + ((age * 7919) % 11 - 5) * 0.2 * M;
		const spike = age === 12;
		destDays.push({
			date: dateForAge(age),
			average: spike ? base * 1.4 : base,
			highest: spike ? base * 2 : base * 1.08,
			lowest: base * 0.9,
			volume: 4 + (age % 5),
			order_count: 3
		});
	}
	const destOrders = [
		sellOrder(24.5 * M, 6, 30),
		sellOrder(26.0 * M, 3, 50),
		sellOrder(31.0 * M, 10, 400),
		{ price: 15 * M, volume_remain: 50, is_buy_order: true, issued: isoHoursAgo(5) }
	];
	const srcOrders = [
		sellOrder(9.8 * M, 5, 10),
		sellOrder(10.2 * M, 12, 10),
		sellOrder(13.5 * M, 8, 10),
		sellOrder(16.0 * M, 40, 10)
	];
	const before = JSON.stringify(srcOrders);
	const report = computeItemReport({ srcOrders, destOrders, destDays, typeId: 12345, now: NOW });
	assert.equal(JSON.stringify(srcOrders), before);

	// the observed-figure fields: all at their no-observation values here (see the 'observed' tests below)
	const OBSERVED_KEYS = ['observedFractionEvents', 'observedFractionVolume', 'dailyDemandModel', 'dailyDemandModelUncapped', 'demandSpike', 'dailyDemandObserved', 'dailyDemandObservedUncapped', 'fillSpike', 'rivalsModel', 'rivalsObserved', 'avgDaysIdle', 'avgDaysIdleCensored', 'stockTrendPerDay', 'observedCoverage'];
	const CONTEXT_KEYS = ['activeDays', 'supplyVolume', 'sellPriceMil', 'srcBestSellPriceMil', 'destBestSellPriceMil', 'destBestBuyPriceMil', 'destSellOrderCount', 'stopReason', 'stopPriceMil', 'stopRoi', 'horizonVolume', 'targetVolume', 'floored', ...OBSERVED_KEYS];
	assert.ok(!('competingVolume' in report), 'the share replaced the stock subtraction');
	assert.deepEqual(Object.keys(report).sort(), [
		'activeDaysFraction',
		'activeSellers',
		'capBoundSellPrice',
		'costPerItemMil',
		'dailyDemand',
		'dailyProfitAtListingMil',
		'dailyProfitMil',
		'daysOfSupply',
		'daysSinceInBandSellerUpdate',
		'daysSinceSellerUpdate',
		'daysToClear',
		'expectedRelists',
		'filteredReason',
		'listPriceMil',
		'listRoi',
		'profitPerItemMil',
		'recentTradeCapMaxMil',
		'recentTradeCapMil',
		'relistCostPerItemMil',
		'revenuePerItemMil',
		'roi',
		'rivalModel',
		'rivals',
		'share',
		'volume',
		...CONTEXT_KEYS
	].sort());
	for (const [key, val] of Object.entries(report)) {
		if (key === 'filteredReason' || key === 'stopReason' || key === 'floored' || key === 'capBoundSellPrice' || key === 'rivalModel') continue; // text and booleans
		if (val === null && (key === 'stopPriceMil' || key === 'stopRoi')) continue; // null when the demand cap bound
		if (val === null && key === 'targetVolume') continue; // null for a recommendation
		if (key === 'avgDaysIdleCensored') { assert.equal(val, false); continue; } // a boolean
		if (val === null && OBSERVED_KEYS.includes(key)) continue; // null without observation (observedCoverage is an object when observed)
		assert.equal(typeof val, 'number', `${key} should be a number`);
		assert.ok(Number.isFinite(val), `${key} should be finite`);
	}

	const context = {};
	for (const key of CONTEXT_KEYS) { context[key] = report[key]; delete report[key]; }
	assert.deepEqual(context, {
		activeDays: 26,
		supplyVolume: 19,
		sellPriceMil: 24.49, // 24.5M - 0.01, truncated
		srcBestSellPriceMil: 9.8,
		destBestSellPriceMil: 24.5,
		destBestBuyPriceMil: 15,
		destSellOrderCount: 3,
		stopReason: 'horizon', // the demand cap (6) bound the volume, not the book or the ROI floor
		stopPriceMil: null,
		stopRoi: null,
		horizonVolume: 6,
		targetVolume: null,
		floored: false,
		observedFractionEvents: 0,
		observedFractionVolume: 0,
		dailyDemandModel: 2.83, // = dailyDemand: nothing observed
		dailyDemandModelUncapped: 2.83, // the spike cap cut nothing here (the biggest day's volume is within 3x the runner-up)
		demandSpike: null,
		dailyDemandObserved: null,
		dailyDemandObservedUncapped: null,
		fillSpike: null,
		rivalsModel: 1.26, // = rivals
		rivalsObserved: null,
		avgDaysIdle: null,
		avgDaysIdleCensored: false,
		stockTrendPerDay: null,
		observedCoverage: null
	});

	assert.deepEqual(report, {
		// demand 2.83/day x share 0.443 x 5 days => cap 6.28: 5 from the 9.8M order and 1 from the 10.2M one
		volume: 6,
		costPerItemMil: 10.85, // (5 x 10.78M + 11.22M) / 6
		revenuePerItemMil: 20.1, // 24.49M x (1 - 10.4%) - 1.85M relists = 20.107M, truncated
		profitPerItemMil: 9.25,
		roi: 1.85,
		dailyProfitMil: 11.6, // 55.52 / 4.77
		daysToClear: 4.77, // 6 / (2.83 x 0.443)
		daysOfSupply: 6.7, // 19 within 75% of sellPrice (31.0M is inside) / ~2.834
		rivals: 1.26, // 0.75^1.25 + 0.75^2.08 + 0.75^16.7 (all within the 75% band)
		rivalModel: 'decay', // the default rule
		share: 0.443, // 1 / (1 + 1.2554)
		relistCostPerItemMil: 1.84, // 6.277 relists x 2.4% x 24.49M x half the stock = 1.845M, truncated
		expectedRelists: 6.28, // 1.2554 rivals x 1 a day x 5 days
		dailyDemand: 2.83,
		activeSellers: 2,
		daysSinceSellerUpdate: 1.25,
		daysSinceInBandSellerUpdate: 1.25, // every order is within the 75% band, so same as daysSinceSellerUpdate
		activeDaysFraction: 0.86,
		// the listing (24.50M - 0.01) is below the recent-trade cap, so the sell price is the listing price and
		// the listing columns repeat the row's own ROI and daily profit
		listPriceMil: 24.49,
		recentTradeCapMil: 27.51, // mean of the last 5 profitable days' highs, 27.0 / 27.216 / 27.432 / 27.864 / 28.08M
		recentTradeCapMaxMil: 28.08, // the newest of them
		capBoundSellPrice: false,
		listRoi: 1.85,
		dailyProfitAtListingMil: 11.6,
		filteredReason: null
	});
	assert.ok(report.roi >= defaultConfig.MIN_ROI);
});

test('rising recent prices count even when the ordinary price is lower', () => {
	// 20 days at 10M (10/day) dominate volume, so ordinaryPrice is 10M. The last 10 days sold at 20M.
	// Jita 9M + 10% haul = 9.9M needs an 11.05M sell price, so the 10M cap alone would give zero
	// profitable days. The trailing 10-day average high reaches 12M once two of the ten days are
	// at 20M (ages 9..1), so nine days count.
	const days = [...flatHistory(11, 30, 10 * M, 10), ...flatHistory(1, 10, 20 * M, 1)];
	const report = computeItemReport({
		srcOrders: [sellOrder(9 * M, 1000)],
		destOrders: [],
		destDays: days,
		now: NOW
	});
	assert.ok(report.volume > 0, `volume ${report.volume}`);
	assert.equal(report.activeDaysFraction, 0.3);
});

test('zero-volume fallback with no dest orders uses the history price', () => {
	// Jita 100M, Amarr history flat at 10M: nothing is profitable and there are no dest orders.
	const report = computeItemReport({
		srcOrders: [sellOrder(100 * M, 10)],
		destOrders: [],
		destDays: flatHistory(1, 30, 10 * M, 10),
		now: NOW
	});
	assert.equal(report.volume, 0);
	assert.equal(report.revenuePerItemMil, 10);
	assert.equal(report.roi, 0.1);
});

test('buy-order-fill days do not drag the recent high cap down', () => {
	// Like the rising-price case, but every other recent day is a buy-order fill at 2M
	// (highest === lowest === 2M, below the recent middle). Those days must be ignored when
	// averaging recent highs. With them included the cap for the last five profitable days
	// averages ~10.6M (revenue ~9.5M); excluded, it averages ~14.9M (revenue ~13.3M).
	const days = [...flatHistory(11, 30, 10 * M, 10)];
	for (let age = 10; age >= 1; age--) days.push(flatDay(age, age % 2 === 0 ? 2 * M : 20 * M, 1));
	const report = computeItemReport({
		srcOrders: [sellOrder(7 * M, 1000)],
		destOrders: [],
		destDays: days,
		now: NOW
	});
	assert.ok(report.volume > 0, `volume ${report.volume}`);
	assert.ok(report.revenuePerItemMil > 12, `revenuePerItemMil ${report.revenuePerItemMil}`);
});

test('active sellers and days idle count every dest sell order; the in-band idle figure and days of supply stay in-band', () => {
	// Best dest order 1M (48h old) plus a joke order at 10M (refreshed 1h ago). sellPrice ~1M, band edge 1.75M,
	// so the 10M order is out of band: not supply, and not in the in-band idle figure. It is still a seller.
	const destOrders = [sellOrder(1 * M, 4, 48), sellOrder(10 * M, 6, 1)];
	const report = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders, destDays: baseDays(), now: NOW });
	// The 10M order (1h) is the newest; the 1M order (48h) is 47h older, outside the 24h window.
	assert.equal(report.activeSellers, 1);
	assert.equal(report.daysSinceSellerUpdate, 0.04); // 1 whole hour / 24, 2dp
	assert.equal(report.daysSinceInBandSellerUpdate, 2); // only the 1M order is in band: 48h / 24
	assert.equal(report.daysOfSupply, 0.4); // 4 in-band units / 10 per day

	// A second order within 24h of the newest counts as an active seller whatever its price.
	const two = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(1 * M, 4, 20), sellOrder(10 * M, 6, 1)], destDays: baseDays(), now: NOW });
	assert.equal(two.activeSellers, 2);
	assert.equal(two.daysSinceSellerUpdate, 0.04);
	assert.equal(two.daysSinceInBandSellerUpdate, 0.83); // 20h / 24
	const twoIgnored = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(1 * M, 4, 20), sellOrder(10 * M, 6, 1)], destDays: baseDays(), now: NOW, config: { ignoreOneActiveSeller: true } });
	assert.equal(twoIgnored.activeSellers, 1);

	// Only the joke order, with history at 1M so the sell price stays ~1M: it is the one seller, but nothing is in band.
	const onlyJoke = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(10 * M, 6, 1)], destDays: flatHistory(1, 30, 1 * M, 10), now: NOW });
	assert.equal(onlyJoke.activeSellers, 1);
	assert.equal(onlyJoke.daysSinceSellerUpdate, 0.04);
	assert.equal(onlyJoke.daysSinceInBandSellerUpdate, null);
	assert.equal(onlyJoke.daysOfSupply, 0);
});

test('a recently updated seller does not hide an item, whether the fresh order is in band or far above the market', () => {
	// Modest-profit item (history 1M, source 0.1M, dailyProfit ~6.5M): the old filter's threshold for it was ~0.46 day.
	// In-band order at 0.9M, joke order at 9M.
	const run = (inBandHoursAgo, jokeHoursAgo) => computeItemReport({
		srcOrders: [sellOrder(0.1 * M, 1000)],
		destOrders: [sellOrder(0.9 * M, 3, inBandHoursAgo), sellOrder(9 * M, 5, jokeHoursAgo)],
		destDays: flatHistory(1, 30, 1 * M, 10),
		now: NOW
	});

	// In-band seller idle 2 days, joke order refreshed 1h ago: the all-orders figure is 0.04, the in-band one 2.
	const jokeFresh = run(48, 1);
	assert.equal(jokeFresh.daysSinceSellerUpdate, 0.04);
	assert.equal(jokeFresh.daysSinceInBandSellerUpdate, 2);
	assert.ok(jokeFresh.dailyProfitMil < 10, `dailyProfitMil ${jokeFresh.dailyProfitMil}`);
	assert.equal(jokeFresh.filteredReason, null);

	// The same item with the in-band order refreshed 1h ago used to be filtered; both idle figures stay reported, the row stays.
	const inBandFresh = run(1, 1);
	assert.equal(inBandFresh.daysSinceSellerUpdate, 0.04);
	assert.equal(inBandFresh.daysSinceInBandSellerUpdate, 0.04);
	assert.equal(inBandFresh.filteredReason, null);
	assert.deepEqual(limitBreaches(inBandFresh, {}), []);

	// Hand-built reports: no combination of the two idle figures filters a row.
	const ok = { volume: 10, costPerItemMil: 1, revenuePerItemMil: 5, dailyProfitMil: 2, activeDaysFraction: 0.5, activeSellers: 0 };
	assert.equal(applyFilters({ ...ok, daysSinceSellerUpdate: 0.5 }, {}), null);
	assert.equal(applyFilters({ ...ok, daysSinceSellerUpdate: 0.5, daysSinceInBandSellerUpdate: 3 }, {}), null);
	assert.equal(applyFilters({ ...ok, daysSinceSellerUpdate: 3, daysSinceInBandSellerUpdate: 0.5 }, {}), null);
	assert.equal(applyFilters({ ...ok, daysSinceSellerUpdate: 0.5, daysSinceInBandSellerUpdate: null }, {}), null);
});

test('days priced at or below the best dest buy order are buy-order fills and add no demand', () => {
	// 30 flat days at 0.05M, 1000/day. With a dest buy order at 0.05M those are buy fills: no demand.
	const days = flatHistory(1, 30, 0.05 * M, 1000);
	const buyOrder = { price: 0.05 * M, volume_remain: 5000, is_buy_order: true, issued: isoHoursAgo(1) };
	const withBuy = computeItemReport({ srcOrders: [sellOrder(0.01 * M, 100000)], destOrders: [buyOrder], destDays: days, now: NOW });
	assert.equal(withBuy.dailyDemand, 0);
	assert.equal(withBuy.volume, 0);
	assert.equal(withBuy.destBestBuyPriceMil, 0.05);
	// Without buy orders the same days count as sell-side demand.
	const without = computeItemReport({ srcOrders: [sellOrder(0.01 * M, 100000)], destOrders: [], destDays: days, now: NOW });
	assert.equal(without.dailyDemand, 1000);
	assert.ok(without.volume > 0);
	// A buy order well below the traded price (0.02M vs 0.05M) does not reclassify the days.
	const lowBuy = computeItemReport({ srcOrders: [sellOrder(0.01 * M, 100000)], destOrders: [{ ...buyOrder, price: 0.02 * M }], destDays: days, now: NOW });
	assert.equal(lowBuy.dailyDemand, 1000);
});

test('rivals: recency decays 0.75 per idle day, proximity falls as 1/multiple^2 beyond the band edge', () => {
	// sellPrice ~1M (best dest order 1M), band edge 1.75M.
	const day = 24;
	// A fresh 1M order anchors the sell price in every case and itself counts 1 (or 0.75^2 when 2 days idle).
	const cases = [
		{ orders: [sellOrder(1 * M, 1, 0)], expect: 1 },
		{ orders: [sellOrder(1 * M, 1, 2 * day)], expect: 0.5625 },
		{ orders: [sellOrder(1 * M, 1, 0), sellOrder(3.5 * M, 1, 0)], expect: 1.25 },        // twice the band edge: 1/2^2
		{ orders: [sellOrder(1 * M, 1, 0), sellOrder(17.5 * M, 1, 0)], expect: 1.01 },       // ten times the edge
		{ orders: [sellOrder(1 * M, 1, 0), sellOrder(3.5 * M, 1, 2 * day)], expect: 1.1406 } // 1 + 0.25 * 0.75^2
	];
	for (const { orders, expect } of cases) {
		const report = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: orders, destDays: baseDays(), now: NOW });
		approx(report.rivals, expect, 0.011);
	}
});

test('an out-of-band seller cuts the share only by its rival weight, whatever it lists', () => {
	// best dest order 1M (fresh, in band) counts 1; 3.5M fresh is twice the band edge (1.75M), weight 0.25:
	// 1.25 rivals, share 1 / 2.25, cap 10 x 0.444 x 5 = 22.2 => 22
	const run = (outVolume, outHoursAgo) => computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(1 * M, 3, 0), sellOrder(3.5 * M, outVolume, outHoursAgo)], destDays: baseDays(), now: NOW });
	const report = run(100, 0);
	assert.equal(report.rivals, 1.25);
	assert.equal(report.share, 0.444);
	assert.equal(report.horizonVolume, 22);
	// its units do not count: a hundred times as many leave the same cap
	assert.equal(run(10000, 0).horizonVolume, 22);
	// twelve days idle it adds only 0.25 x 0.75^12 = 0.008: share 0.498, cap 24.9 => 24
	const stale = run(100, 12 * 24);
	approx(stale.rivals, 1.01, 0.001);
	assert.equal(stale.share, 0.498);
	assert.equal(stale.horizonVolume, 24);
});

// ---- typicalOrdersPerDay

test('typicalOrdersPerDay: a flat history gives its order count; none gives 1; a missing day lowers it', () => {
	const flat = (count, fromAge = 1, toAge = 30) => flatHistory(fromAge, toAge, 10 * M, 10).map(day => ({ ...day, order_count: count }));
	assert.equal(typicalOrdersPerDay(flat(4), NOW), 4);
	assert.equal(typicalOrdersPerDay([], NOW), 1, 'no history: the floor');
	assert.equal(typicalOrdersPerDay(flat(0), NOW), 1, 'a quiet history is floored at 1');
	assert.equal(typicalOrdersPerDay(flat(0.4), NOW), 1);

	// a day with no trades counts 0, at its recency weight: dropping age 2 takes 4 x w(2) / sum(w) off
	const missing = flat(4).filter(day => day.date !== dateForAge(2));
	const expected = 4 - 4 * recencyWeight(2, defaultConfig.RECENCY_HALF_LIFE_DAYS) / weightTotal;
	assert.equal(typicalOrdersPerDay(missing, NOW), Math.round(expected * 100) / 100);
	assert.ok(typicalOrdersPerDay(missing, NOW) < 4);

	// 10 days of history instead of 30: only their weights count, the rest of the window is 0
	const tenDays = flat(4, 1, 10);
	let tenWeights = 0;
	for (let age = 1; age <= 10; age++) tenWeights += recencyWeight(age, defaultConfig.RECENCY_HALF_LIFE_DAYS);
	assert.equal(typicalOrdersPerDay(tenDays, NOW), Math.round(4 * tenWeights / weightTotal * 100) / 100);
});

test('typicalOrdersPerDay: recent days weigh more, days past DAYS_CONSIDERED are ignored, today counts as age 1', () => {
	// the same two counts either way round, split at 15 days: the half-life weights favour the recent half
	const history = (recentCount, oldCount) => flatHistory(1, 30, 10 * M, 10).map(day => ({ ...day, order_count: dayAge(day.date, NOW) <= 15 ? recentCount : oldCount }));
	assert.ok(typicalOrdersPerDay(history(20, 2), NOW) > typicalOrdersPerDay(history(2, 20), NOW));

	const base = flatHistory(1, 30, 10 * M, 10).map(day => ({ ...day, order_count: 4 }));
	const withOld = [...base, { ...flatDay(31, 10 * M, 10), order_count: 500 }, { ...flatDay(45, 10 * M, 10), order_count: 500 }];
	assert.equal(typicalOrdersPerDay(withOld, NOW), 4);

	// age 0 is today's partial day, weighed as age 1 (the same as calcDemand): one 4-order day today alone is w(1) x 4 / sum(w)
	const today = [{ ...flatDay(0, 10 * M, 10), order_count: 4 }];
	assert.equal(typicalOrdersPerDay(today, NOW), Math.max(1, Math.round(4 * recencyWeight(1, defaultConfig.RECENCY_HALF_LIFE_DAYS) / weightTotal * 100) / 100));
	// the clock and the config are read: a shorter window counts a shorter history
	assert.equal(typicalOrdersPerDay(base, NOW, { DAYS_CONSIDERED: 10 }), 4);
	// ten days later the same history is aged 11..40: the days still within 30 weigh at their new, older age
	let laterWeights = 0;
	for (let age = 11; age <= 30; age++) laterWeights += recencyWeight(age, defaultConfig.RECENCY_HALF_LIFE_DAYS);
	assert.equal(typicalOrdersPerDay(base, new Date(NOW.getTime() + 10 * DAY_MS)), Math.round(4 * laterWeights / weightTotal * 100) / 100);
});

// ---- observed figures blended into the report

// What computeMarketStats answers, built by hand: only the fields the estimate reads.
const observedOf = (over = {}) => ({
	coverage: { windowDays: 3, samples: 40, medianGapHours: 1, maxGapHours: 2, from: '2026-05-29T12:00:00.000Z', to: '2026-06-01T12:00:00.000Z', events: { gapHours: 3, coveredDays: 3, fraction: 1 }, volume: { gapHours: 24, coveredDays: 3, fraction: 1 } },
	repriceEvents: 7,
	avgDaysIdle: 0.4,
	censored: false,
	undercutsPerDay: 2,
	fillsPerDay: 20,
	vanishedUnitsPerDay: 1,
	stockTrendPerDay: -3,
	...over
});
const withFractions = (events, volume, over = {}) => {
	const observed = observedOf(over);
	observed.coverage.events.fraction = events;
	observed.coverage.volume.fraction = volume;
	return observed;
};
const baseReport = (observed) => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed });

test('observed, fully covered: demand is the observed fills, rivals are the undercutting sellers, the cap is demand x share x horizon', () => {
	const report = baseReport(observedOf());
	assert.equal(report.dailyDemand, 20);
	assert.equal(report.dailyDemandObserved, 20);
	assert.equal(report.dailyDemandModel, 10);
	// 2 undercuts a day from rivals who each re-price once a day: 2 rivals, known before the walk
	assert.equal(report.rivalsObserved, 2 / defaultConfig.REPRICES_PER_RIVAL_PER_DAY);
	assert.equal(report.rivals, report.rivalsObserved);
	assert.equal(report.rivals, 2);
	assert.equal(report.share, 0.333); // 1 / 3
	// ...and each undercut over the 5-day horizon is answered by a relist
	assert.equal(report.expectedRelists, 10);
	assert.equal(report.horizonVolume, 33, 'the demand cap is observed demand x share x horizon: 20 x 1/3 x 5 = 33.3');
	assert.equal(report.volume, 33, 'against 1000 units on the book');
	assert.equal(report.stopReason, 'horizon');
	assert.equal(report.daysToClear, 4.95); // 33 / (20 x 1/3)
	assert.equal(report.rivalsModel, baseReport(null).rivals, 'the model figure is what no observation gives');
	assert.equal(report.observedFractionEvents, 1);
	assert.equal(report.observedFractionVolume, 1);
	assert.equal(report.avgDaysIdle, 0.4);
	assert.equal(report.avgDaysIdleCensored, false);
	assert.equal(report.stockTrendPerDay, -3);
	assert.deepEqual(report.observedCoverage, observedOf().coverage);
	// everything downstream follows the blended figures: days of supply and daily profit
	assert.equal(report.daysOfSupply, 0.6); // 12 units listed within the band / 20 a day
	approx(report.dailyProfitMil, report.profitPerItemMil * 33 / 4.95, 1.5); // profit over max(days to clear, 1), roundNonZero truncating
	// the doubled demand outweighs the extra rival; the 10 relists (against the model's 5.6) cost revenue per item
	assert.ok(report.dailyProfitMil > baseReport(null).dailyProfitMil);
	assert.ok(report.revenuePerItemMil < baseReport(null).revenuePerItemMil);
});

test('observed at half coverage: the midpoint of the observed and the model figures', () => {
	const model = baseReport(null);
	const half = baseReport(withFractions(0.5, 0.5));
	assert.equal(model.dailyDemand, 10);
	assert.equal(half.dailyDemand, 15); // 0.5 x 20 + 0.5 x 10
	assert.equal(half.dailyDemandModel, model.dailyDemand);
	assert.equal(half.dailyDemandObserved, 20);
	assert.equal(half.observedFractionEvents, 0.5);
	assert.equal(half.observedFractionVolume, 0.5);
	// rivals: observed = 2 undercuts a day / 1 a day per rival; the model sum is untouched by the observation
	approx(half.rivalsModel, model.rivals, 0.011);
	assert.equal(half.rivalsObserved, 2);
	approx(half.rivals, 0.5 * half.rivalsObserved + 0.5 * half.rivalsModel, 0.011);
	// 1.5625 rivals: share 1 / 2.5625, cap 15 x 0.39 x 5 = 29.3
	const halfShare = 1 / (1 + 0.5 * 2 + 0.5 * BASE_RIVALS);
	assert.equal(half.horizonVolume, Math.floor(15 * halfShare * 5));
	assert.equal(half.horizonVolume, 29);
	assert.equal(half.daysToClear, round2Of(half.volume / (15 * halfShare)));
	assert.ok(half.rivals > half.rivalsModel && half.rivals < half.rivalsObserved, 'between the model and the observed figure');

	// the two fractions are independent: events fully covered, volume not at all
	const eventsOnly = baseReport(withFractions(1, 0));
	assert.equal(eventsOnly.dailyDemand, model.dailyDemand, 'no volume coverage: the model demand');
	assert.equal(eventsOnly.rivals, eventsOnly.rivalsObserved);
	const volumeOnly = baseReport(withFractions(0, 1));
	assert.equal(volumeOnly.dailyDemand, 20);
	assert.equal(volumeOnly.rivals, volumeOnly.rivalsModel);
});
const round2Of = (x) => Math.round(x * 100) / 100;

test('observed with no coverage is the same as no observation, apart from the carried fields', () => {
	const none = baseReport(null);
	const zero = baseReport(withFractions(0, 0, { avgDaysIdle: null, undercutsPerDay: null, fillsPerDay: null, stockTrendPerDay: null }));
	const figures = (report) => {
		const { observedCoverage, ...rest } = report;
		return rest;
	};
	assert.deepEqual(figures(zero), figures(none));
	// even with rates present, a fraction of 0 leaves the model alone
	const ignored = baseReport(withFractions(0, 0));
	assert.equal(ignored.dailyDemand, none.dailyDemand);
	assert.equal(ignored.rivals, none.rivals);
	assert.equal(ignored.volume, none.volume);
	assert.equal(ignored.daysToClear, none.daysToClear);
	assert.equal(ignored.dailyProfitMil, none.dailyProfitMil);
	assert.equal(ignored.dailyDemandObserved, 20, 'the observed figure is still reported');
	assert.equal(ignored.rivalsObserved, 2 / defaultConfig.REPRICES_PER_RIVAL_PER_DAY);
	assert.deepEqual(none.observedCoverage, null);
});

test('observed: a null rate leaves the model figure whatever the coverage says', () => {
	const none = baseReport(null);
	const noFills = baseReport(observedOf({ fillsPerDay: null }));
	assert.equal(noFills.dailyDemand, none.dailyDemand, 'fraction 1 but nothing to blend: the model demand');
	assert.equal(noFills.dailyDemandObserved, null);
	// the observed undercuts still blend into rivals before the walk, so the volume is the model demand at that
	// share (10/day x 1/3 x 5 = 16.7), as with no volume coverage at all
	assert.equal(noFills.volume, baseReport(withFractions(1, 0)).volume);
	assert.equal(noFills.volume, 16);
	assert.equal(noFills.observedFractionVolume, 1, 'the coverage is still reported');
	const noUndercuts = baseReport(observedOf({ undercutsPerDay: null }));
	assert.equal(noUndercuts.rivals, none.rivals);
	assert.equal(noUndercuts.rivalsObserved, null);
	assert.equal(noUndercuts.dailyDemand, 20, 'the fills still blend');
	// no demand at all: days to clear is null, and the observed rivals do not need it
	const noDemand = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: [], now: NOW, observed: withFractions(1, 0) });
	assert.equal(noDemand.daysToClear, null);
	assert.equal(noDemand.rivalsObserved, 2);
	assert.equal(noDemand.rivals, 2);
});

test('observed: censored, the idle figure and the stock trend pass through unblended; the input is never mutated', () => {
	const observed = observedOf({ avgDaysIdle: 1.5, censored: true, repriceEvents: 0, stockTrendPerDay: null });
	const before = JSON.stringify(observed);
	const report = baseReport(observed);
	assert.equal(JSON.stringify(observed), before);
	assert.equal(report.avgDaysIdle, 1.5);
	assert.equal(report.avgDaysIdleCensored, true);
	assert.equal(report.stockTrendPerDay, null);
	const nobody = baseReport(observedOf({ avgDaysIdle: null, censored: false }));
	assert.equal(nobody.avgDaysIdle, null);
	assert.equal(nobody.avgDaysIdleCensored, false);
	// a half-covered observation still reports the observed idle figure as it is
	assert.equal(baseReport(withFractions(0.25, 0.25, { avgDaysIdle: 0.4 })).avgDaysIdle, 0.4);
	// the report does not share the model figures with the page by accident: a re-estimate with the same
	// observation (the page's factor path) is the same report
	const again = baseReport(observed);
	assert.deepEqual(again, report);
});

test('observed: a malformed observation counts as none rather than failing the report', () => {
	const none = baseReport(null);
	for (const bad of [{}, { coverage: {} }, { coverage: { events: {}, volume: {} }, fillsPerDay: 'x' }, { coverage: { events: { fraction: NaN }, volume: { fraction: NaN } }, fillsPerDay: 20, undercutsPerDay: 2 }]) {
		const report = baseReport(bad);
		assert.notEqual(report, null);
		assert.equal(report.dailyDemand, none.dailyDemand);
		assert.equal(report.rivals, none.rivals);
	}
	// fractions are held to [0, 1]
	assert.equal(baseReport(withFractions(7, 7)).observedFractionVolume, 1);
	assert.equal(baseReport(withFractions(-1, -1)).observedFractionVolume, 0);
});

test('the blended rivals set the share; rivals are never a filter or a limit of their own', () => {
	// observing 5 undercuts a day makes 5 rivals: the share falls to 1/6 and the quantity with it
	// (20/day x 1/6 x 5 = 16.7), but the row is not filtered and the rivals break no limit
	const calm = baseReport(null);
	assert.equal(calm.filteredReason, null);
	const busy = baseReport(observedOf({ undercutsPerDay: 5 }));
	assert.equal(busy.rivals, 5);
	assert.equal(busy.rivals, busy.rivalsObserved);
	assert.equal(busy.horizonVolume, 16);
	assert.ok(busy.horizonVolume < calm.horizonVolume, 'five rivals take more than the doubled demand gives');
	assert.equal(busy.filteredReason, null);
	assert.deepEqual(limitBreaches(busy, {}), []);
	// 30 rivals: 150 relists would cost more than the unit nets, so revenue is 0 and the ROI floor leaves
	// nothing to buy; that is the floor's reason, never a competition filter
	const crowd = baseReport(observedOf({ undercutsPerDay: 30 }));
	assert.equal(crowd.rivals, 30);
	assert.equal(crowd.revenuePerItemMil, 0);
	assert.equal(crowd.stopReason, 'roi');
	assert.equal(crowd.filteredReason, 'nothing to buy');
	assert.ok(!limitBreaches(crowd, {}).includes('rivals'));
});

// ---- share of demand (plan decision 1) and the expected relists (decision 3)

// The plan's worked examples: demand 10/day, horizon 5, plenty of cheap source stock, and the relist charge
// off so only the share moves the quantity. Each seller lists at 9M or a little above (all in band).
const workedExample = (destOrders, config = {}) => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders, destDays: baseDays(), now: NOW, config: { RELIST_FEE_RATE: 0, ...config } });

test('share: no rivals => cap = demand x horizon, and no relist cost', () => {
	// no dest orders: the sell price is the history's 10M; nothing to share with, nothing to relist against
	const none = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [], destDays: baseDays(), now: NOW });
	assert.equal(none.rivals, 0);
	assert.equal(none.share, 1);
	assert.equal(none.horizonVolume, 50);
	assert.equal(none.volume, 50);
	assert.equal(none.daysToClear, 5);
	assert.equal(none.expectedRelists, 0);
	assert.equal(none.relistCostPerItemMil, 0);
	assert.equal(none.revenuePerItemMil, Number(roundMils(Math.floor(10 * M * (1 - defaultConfig.SELL_TAX)), 3)));
	// a seller idle 60 days carries no rival weight, and its 1000 listed units are not subtracted either
	const stale = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [sellOrder(9 * M, 1000, 60 * 24)], destDays: baseDays(), now: NOW });
	assert.equal(stale.rivals, 0);
	assert.equal(stale.horizonVolume, 50);
	assert.equal(stale.relistCostPerItemMil, 0);
	assert.equal(stale.revenuePerItemMil, Number(roundMils(Math.floor(REVENUE_BEFORE_RELISTS), 3)));
});

test('share: one just-touched in-band seller halves the cap (worked example: 25 units, 5 days to clear)', () => {
	// recency 1 (touched now) x proximity 1 (in band) = 1 rival, share 1/2: 10/day x 1/2 x 5 = 25
	// (demand minus its 30 listed units gave 20)
	const report = workedExample([sellOrder(9 * M, 30, 0)]);
	assert.equal(report.rivals, 1);
	assert.equal(report.share, 0.5);
	assert.equal(report.horizonVolume, 25);
	assert.equal(report.volume, 25);
	assert.equal(report.stopReason, 'horizon');
	assert.equal(report.daysToClear, 5);
});

test('share: the same seller idle 20 days leaves the cap within 1 % (worked example: 49 units)', () => {
	// 0.75^20 = 0.003 rivals: share 0.997, cap 49.84, 49 whole units (demand minus its 30 units gave 20)
	const report = workedExample([sellOrder(9 * M, 30, 20 * 24)]);
	approx(report.share, 1 / (1 + Math.pow(0.75, 20)), 0.0005);
	assert.ok(Math.abs(10 * report.share * 5 - 50) <= 0.5, `cap ${10 * report.share * 5} within 1 % of 50`);
	assert.equal(report.horizonVolume, 49);
	assert.equal(report.volume, 49);
	assert.equal(report.stopReason, 'horizon');
});

test('share: three just-touched in-band sellers quarter the cap (worked example: 12 units)', () => {
	// 3 rivals, share 1/4: 10/day x 1/4 x 5 = 12.5 => 12 (demand minus their 60 listed units gave 0)
	const report = workedExample([sellOrder(9 * M, 20, 0), sellOrder(9.2 * M, 20, 0), sellOrder(9.5 * M, 20, 0)]);
	assert.equal(report.rivals, 3);
	assert.equal(report.share, 0.25);
	assert.equal(report.horizonVolume, 12);
	assert.equal(report.volume, 12);
	assert.equal(report.daysToClear, 4.8); // 12 / (10 x 1/4): the cap's whole units, just inside the horizon
});

test('share: observed undercuts at full events coverage give rivals = undercutsPerDay / re-prices per rival per day', () => {
	// 2 undercuts a day from rivals who re-price once a day = 2 rivals: a third of the observed 20/day => cap 33.3
	const report = baseReport(observedOf({ undercutsPerDay: 2 }));
	assert.equal(report.observedFractionEvents, 1);
	assert.equal(report.rivalsObserved, 2);
	assert.equal(report.rivals, 2);
	assert.equal(report.share, 0.333);
	assert.equal(report.horizonVolume, 33);
	assert.equal(report.expectedRelists, 10); // 2 rivals x 1 a day x 5 days
	// the horizon counts the relists, not the sellers: 10 days keeps 2 rivals and doubles the relists
	const longer = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 2 }), config: { DAYS_TO_COMPLETE: 10 } });
	assert.equal(longer.rivalsObserved, 2);
	assert.equal(longer.rivals, 2);
	assert.equal(longer.expectedRelists, 20);
});

test('share: REPRICES_PER_RIVAL_PER_DAY 2 halves the observed rivals but leaves the relists', () => {
	// the same 2 undercuts a day come from 1 seller re-pricing twice a day: share 1/2, still 10 relists over 5 days
	const once = baseReport(observedOf());
	const twice = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf(), config: { REPRICES_PER_RIVAL_PER_DAY: 2 } });
	assert.equal(twice.rivalsObserved, once.rivalsObserved / 2);
	assert.equal(twice.rivals, 1);
	assert.equal(twice.share, 0.5);
	assert.equal(twice.horizonVolume, 50); // 20/day x 1/2 x 5
	assert.equal(twice.expectedRelists, once.expectedRelists);
	assert.equal(twice.expectedRelists, 10);
	assert.equal(twice.relistCostPerItemMil, once.relistCostPerItemMil);
});

test('share: REPRICES_PER_RIVAL_PER_DAY 0 (rivals never re-price): the model stands alone and no relists are charged', () => {
	const zero = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf(), config: { REPRICES_PER_RIVAL_PER_DAY: 0 } });
	assert.equal(zero.rivalsObserved, null, 'undercut events cannot be read as sellers without a rate');
	assert.equal(zero.rivals, zero.rivalsModel);
	assert.equal(zero.expectedRelists, 0);
	assert.equal(zero.relistCostPerItemMil, 0);
	// a rate that is not a number is treated the same, never a division by it
	const nan = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf(), config: { REPRICES_PER_RIVAL_PER_DAY: 'often' } });
	assert.equal(nan.rivals, nan.rivalsModel);
	assert.equal(nan.expectedRelists, 0);
});

test('observed: a negative undercut rate counts as none', () => {
	// a damaged log must not push rivals below 0 (a share above 1, or a division by zero at -1)
	const report = baseReport(observedOf({ undercutsPerDay: -3 }));
	assert.equal(report.rivalsObserved, 0);
	assert.equal(report.rivals, 0);
	assert.equal(report.share, 1);
	assert.equal(report.expectedRelists, 0);
	assert.equal(report.relistCostPerItemMil, 0);
	assert.equal(report.horizonVolume, 100); // the observed 20/day x 5, all ours
});

test('days to clear is the horizon when demand bound the walk, shorter when the ROI floor did', () => {
	// one just-touched seller: we sell 10/day x 1/2 = 5 a day
	const bound = workedExample([sellOrder(9 * M, 30, 0)]);
	assert.equal(bound.stopReason, 'horizon');
	assert.equal(bound.daysToClear, defaultConfig.DAYS_TO_COMPLETE);
	const shortHorizon = workedExample([sellOrder(9 * M, 30, 0)], { DAYS_TO_COMPLETE: 3 });
	assert.equal(shortHorizon.stopReason, 'horizon');
	assert.equal(shortHorizon.volume, 15);
	assert.equal(shortHorizon.daysToClear, 3);
	// 10 cheap units, then an 8M order the ROI floor refuses (0.92x): 10 units at 5 a day clear in 2 days
	const cut = computeItemReport({ srcOrders: [sellOrder(1 * M, 10), sellOrder(8 * M, 1000)], destOrders: [sellOrder(9 * M, 30, 0)], destDays: baseDays(), now: NOW, config: { RELIST_FEE_RATE: 0 } });
	assert.equal(cut.stopReason, 'roi');
	assert.equal(cut.volume, 10);
	assert.equal(cut.daysToClear, 2);
});

// One rival (a seller who touched an order at 12M just now, in band) and a 10M sell price: the history's
// 10M is under 12M - 0.01, so it sets the price.
const relistCase = (srcOrders, config = {}) => computeItemReport({ srcOrders, destOrders: [sellOrder(12 * M, 5, 0)], destDays: baseDays(), now: NOW, config });

test('relists: one rival over a 5-day horizon at a 0.6 % listing fee on a 10M sell price takes 0.15M off revenue per item', () => {
	const charged = relistCase([sellOrder(1 * M, 1000)], { RELIST_FEE_RATE: 0.006 });
	const free = relistCase([sellOrder(1 * M, 1000)], { RELIST_FEE_RATE: 0 });
	assert.equal(charged.sellPriceMil, 10);
	assert.equal(charged.rivals, 1);
	assert.equal(charged.expectedRelists, 5); // 1 rival x 1 re-price a day x 5 days
	assert.equal(charged.relistCostPerItemMil, 0.15); // 5 x 0.006 x 0.5 x 10M
	assert.equal(free.relistCostPerItemMil, 0);
	assert.equal(free.revenuePerItemMil, 8.96); // 10M x (1 - 10.4%)
	assert.equal(charged.revenuePerItemMil, 8.81);
	approx(free.profitPerItemMil - charged.profitPerItemMil, 0.15, 1e-9);
	// the charge moves the money, not the share or the cap
	assert.equal(charged.share, free.share);
	assert.equal(charged.volume, free.volume);
	assert.equal(charged.volume, 25);
});

test('relists: the marginal ROI stop and the 1-unit floor see the net revenue', () => {
	// gross revenue 8.96M clears 1.5x on a 5.4M order (cost 5.94M: 1.508x); 5 relists at 0.6% on half of 10M
	// take 0.15M off, leaving 8.81M: 1.483x, under the floor
	const src = () => [sellOrder(1 * M, 10), sellOrder(5.4 * M, 100)];
	const free = relistCase(src(), { RELIST_FEE_RATE: 0 });
	assert.equal(free.stopReason, 'horizon');
	assert.equal(free.volume, 25); // 10 cheap units and 15 at 5.4M
	const charged = relistCase(src(), { RELIST_FEE_RATE: 0.006 });
	assert.equal(charged.relistCostPerItemMil, 0.15);
	assert.equal(charged.stopReason, 'roi');
	assert.equal(charged.volume, 10);
	assert.equal(charged.stopPriceMil, 5.4);
	assert.equal(charged.stopRoi, 1.48);
	// with only the 5.4M order on the book the relists alone leave nothing worth buying: 1 unit shown at the net figures
	const onlyDear = relistCase([sellOrder(5.4 * M, 100)], { RELIST_FEE_RATE: 0.006 });
	assert.equal(onlyDear.floored, true);
	assert.equal(onlyDear.filteredReason, 'nothing to buy');
	assert.equal(onlyDear.revenuePerItemMil, 8.81);
	assert.equal(onlyDear.roi, 1.48);
	assert.equal(relistCase([sellOrder(5.4 * M, 100)], { RELIST_FEE_RATE: 0 }).floored, false);
});

test('relists: the charge stops at what the unit nets, so revenue per item is never negative', () => {
	// 20 just-touched rivals: 100 relists x 2.4% x 10M x 0.5 = 12M, more than the 8.96M the unit nets after tax
	// and the listing fee. The charge is capped there: revenue 0, the ROI floor refuses every order, 1 unit shown.
	const destOrders = Array.from({ length: 20 }, () => sellOrder(12 * M, 10, 0));
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders, destDays: baseDays(), now: NOW });
	assert.equal(report.rivals, 20);
	assert.equal(report.expectedRelists, 100);
	assert.equal(report.sellPriceMil, 10);
	assert.equal(report.relistCostPerItemMil, Number(roundMils(10 * M * (1 - defaultConfig.SELL_TAX), 3))); // = gross, 8.96
	assert.equal(report.relistCostPerItemMil, 8.96);
	assert.equal(report.revenuePerItemMil, 0);
	assert.equal(report.roi, 0);
	assert.equal(report.stopReason, 'roi');
	assert.equal(report.floored, true);
	assert.equal(report.filteredReason, 'nothing to buy');
});

test('relists: RELIST_FEE_RATE 0 restores the revenue before relists exactly', () => {
	assert.equal(defaultConfig.RELIST_FEE_RATE, estimate.BROKER_FEE_DEFAULT);
	assert.equal(defaultConfig.REPRICES_PER_RIVAL_PER_DAY, 1);
	const free = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { RELIST_FEE_RATE: 0 } });
	assert.ok(free.rivals > 0);
	assert.equal(free.expectedRelists, 5.63, 'the re-prices are still expected (1.125 rivals x 5 days), only not charged');
	assert.equal(free.relistCostPerItemMil, 0);
	assert.equal(free.revenuePerItemMil, Number(roundMils(Math.floor(REVENUE_BEFORE_RELISTS), 3)));
	assert.equal(free.roi, Math.round(REVENUE_BEFORE_RELISTS / (1.1 * M) * 100) / 100);
	// the default rate charges 5.625 relists (1.125 rivals x 5 days) x 2.4% x 9M x half the stock
	const charged = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(charged.relistCostPerItemMil, Number(roundMils(RELIST_PER_ITEM, 3)));
	assert.equal(charged.revenuePerItemMil, Number(roundMils(Math.floor(REVENUE_PER_ITEM), 3)));
	assert.equal(charged.roi, Math.round(REVENUE_PER_ITEM / (1.1 * M) * 100) / 100);
});

// The listing-price figures: what the row would earn if it sold at the cheapest destination listing - 0.01
// instead of the sell price (the lower of that and the recent-trade cap). Information beside the recommendation:
// the sell price, the quantity and every existing figure are the ones the tests above pin.
const LIST_MIL = 12 * M - 0.01; // relistCase's one rival lists at 12M
const round2Test = num => Math.round(num * 100) / 100;

test('listing below the cap: the sell price is the listing price, so the listing figures repeat the row\'s own', () => {
	// best listing 9M => listing price 9M - 0.01, under the history's 10M cap
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(report.listPriceMil, 8.99); // 9M - 0.01, truncated
	assert.equal(report.sellPriceMil, report.listPriceMil);
	assert.equal(report.recentTradeCapMil, 10);
	assert.equal(report.capBoundSellPrice, false);
	assert.equal(report.listRoi, report.roi);
	assert.equal(report.dailyProfitAtListingMil, report.dailyProfitMil);
	assert.ok(report.listRoi > 0 && report.dailyProfitAtListingMil > 0);
});

test('listing above the cap: the cap sets the sell price and the listing figures show the price a stepped-up book would pay', () => {
	// one rival at 12M, history flat at 10M: the cap (10M) is the sell price, the listing price 12M - 0.01 sits above it.
	// 1 rival over 5 days = 5 relists; share 1/2 => 25 units from the 1M order (1.1M a unit with the haul)
	const report = relistCase([sellOrder(1 * M, 1000)]);
	assert.equal(report.sellPriceMil, 10);
	assert.equal(report.listPriceMil, 11.99); // 12M - 0.01, truncated
	assert.equal(report.recentTradeCapMil, 10);
	assert.equal(report.capBoundSellPrice, true);
	assert.equal(report.volume, 25);
	assert.equal(report.daysToClear, 5);
	// the rule itself is untouched: the sell price is the cap, so revenue per item is the cap's, after 5 relists at 10M
	assert.equal(report.relistCostPerItemMil, Number(roundMils(5 * defaultConfig.RELIST_FEE_RATE * 10 * M * 0.5, 3)));
	assert.equal(report.revenuePerItemMil, Number(roundMils(Math.floor(10 * M * (1 - defaultConfig.SELL_TAX) - 5 * defaultConfig.RELIST_FEE_RATE * 10 * M * 0.5), 3)));

	// the relists are charged at the listing price: 5 x 2.4% x half the stock of a 12M unit = 0.72M (0.6M at 10M)
	const gross = LIST_MIL * (1 - defaultConfig.SELL_TAX);
	const relistsAtListing = Math.min(gross, 5 * defaultConfig.RELIST_FEE_RATE * LIST_MIL * 0.5);
	const listRevenue = gross - relistsAtListing;
	assert.ok(relistsAtListing > report.relistCostPerItemMil * M, 'the relist charge follows the price');
	assert.equal(report.listRoi, round2Test(listRevenue / (1.1 * M)));
	assert.ok(report.listRoi > report.roi);
	// same quantity, cost and days to clear; only the price differs
	assert.equal(report.dailyProfitAtListingMil, Number(roundMils((listRevenue - 1.1 * M) * 25 / Math.max(5, 1))));
	assert.ok(report.dailyProfitAtListingMil > report.dailyProfitMil);

	// without relists the listing's revenue is the price less the tax and listing fee alone
	const free = relistCase([sellOrder(1 * M, 1000)], { RELIST_FEE_RATE: 0 });
	assert.equal(free.listRoi, round2Test(gross / (1.1 * M)));
});

test('no destination orders: the listing figures are null and the cap comes from history', () => {
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [], destDays: baseDays(), now: NOW });
	assert.equal(report.sellPriceMil, 10); // the recent-trade cap alone
	assert.equal(report.listPriceMil, null);
	assert.equal(report.listRoi, null);
	assert.equal(report.dailyProfitAtListingMil, null);
	assert.equal(report.capBoundSellPrice, false);
	assert.equal(report.recentTradeCapMil, 10);
	assert.equal(report.recentTradeCapMaxMil, 10);
	assert.ok(report.volume > 0 && report.roi > 0, 'the row itself is unchanged');

	// no history either: no cap, no listing, no sell price
	const none = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [], destDays: [], now: NOW });
	assert.equal(none.recentTradeCapMil, null);
	assert.equal(none.recentTradeCapMaxMil, null);
	assert.equal(none.listPriceMil, null);
	assert.equal(none.listRoi, null);
	assert.equal(none.capBoundSellPrice, false);
});

test('the recent-trade cap: the mean of the last DAYS_TO_COMPLETE profitable days\' capped highs, and the max of those same days', () => {
	// 25 days at 10M then five rising days (10, 12, 14, 16, 18M). Each day's high is capped at the trailing
	// 10-day mean high, so the five capped highs are 10, 10.2, 10.6, 11.2 and 12M: mean 10.8M, max 12M
	const rising = [...flatHistory(6, 30, 10 * M, 10)];
	[10, 12, 14, 16, 18].forEach((price, i) => rising.push(flatDay(5 - i, price * M, 10)));
	const report = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [], destDays: rising, now: NOW });
	assert.equal(report.recentTradeCapMil, 10.8);
	assert.equal(report.recentTradeCapMaxMil, 12);
	assert.ok(report.recentTradeCapMaxMil >= report.recentTradeCapMil);
	// the sell price with no listing is the mean cap, never the max
	assert.equal(report.sellPriceMil, report.recentTradeCapMil);

	// a flat history: mean and max agree
	const flat = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(flat.recentTradeCapMaxMil, flat.recentTradeCapMil);
	// only the last DAYS_TO_COMPLETE days count: a spike older than that moves neither
	const old = [...flatHistory(7, 30, 10 * M, 10), flatDay(6, 10 * M, 10)];
	const oldReport = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [], destDays: [...old, ...flatHistory(1, 5, 10 * M, 10)], now: NOW });
	assert.equal(oldReport.recentTradeCapMaxMil, 10);
	assert.equal(oldReport.recentTradeCapMil, 10);
});

test('listing figures: a floored row uses its 1 unit; an empty book and a row with no pace have nothing to divide by', () => {
	// five just-touched rivals at 12M against 1/day of demand: the walk buys nothing, 1 unit shown (see the cap-under-one-unit test)
	const destOrders = [1, 2, 3, 4, 5].map(() => sellOrder(12 * M, 10, 0));
	const floored = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders, destDays: flatHistory(1, 30, 10 * M, 1), now: NOW });
	assert.equal(floored.floored, true);
	assert.equal(floored.capBoundSellPrice, true);
	// one unit: 11.99999M less 10.4 % less 25 relists x 2.4% x half of it
	const unit = LIST_MIL * (1 - defaultConfig.SELL_TAX - 25 * defaultConfig.RELIST_FEE_RATE * 0.5);
	assert.equal(floored.listRoi, round2Test(unit / (1.1 * M)));
	assert.equal(floored.dailyProfitAtListingMil, Number(roundMils((unit - 1.1 * M) / Math.max(6, 1))));

	// an empty book: no unit to price, so no ROI or daily profit, but the listing price is still shown
	const empty = computeItemReport({ srcOrders: [sellOrder(1 * M, 0)], destOrders: baseDest(), destDays: baseDays(), now: NOW });
	assert.equal(empty.volume, 0);
	assert.equal(empty.listPriceMil, 8.99);
	assert.equal(empty.listRoi, null);
	assert.equal(empty.dailyProfitAtListingMil, null);

	// a listing and no history: the unit is shown at the listing price but there is no demand, so no days to clear
	const noPace = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [sellOrder(9 * M, 3)], destDays: [], now: NOW });
	assert.equal(noPace.floored, true);
	assert.equal(noPace.daysToClear, null);
	assert.equal(noPace.listRoi, noPace.roi);
	assert.equal(noPace.dailyProfitAtListingMil, null);
});

// ---- the spike cap (SPIKE_CAP_MULTIPLE): the biggest profitable day counts at most K x the runner-up

const spikeReport = (destDays, config = {}, observed = null) => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays, now: NOW, config, observed });
// every other day empty, so the listed volumes are the whole history
const onlyDays = (volumes, extra = {}) => Object.entries(volumes).map(([age, volume]) => ({ ...flatDay(Number(age), 10 * M, volume), ...(extra[age] || {}) }));
const demandOf = (days, config = {}) => {
	const weighted = days.reduce((sum, d) => sum + recencyWeight(Math.max(1, dayAge(d.date, NOW)), defaultConfig.RECENCY_HALF_LIFE_DAYS) * d.volume, 0);
	return weighted / weightTotal;
};

test('spike cap: one huge day among 300, 250 and 200 counts as 3 x 300 = 900, and the demand follows', () => {
	const days = onlyDays({ 1: 300, 2: 250, 3: 200, 4: 75455 }, { 4: { order_count: 41 } });
	const report = spikeReport(days);
	const capped = [{ ...days[0] }, { ...days[1] }, { ...days[2] }, { ...days[3], volume: 900 }];
	approx(report.dailyDemandModel, round2Of(demandOf(capped)), 0.006);
	approx(report.dailyDemandModelUncapped, round2Of(demandOf(days)), 0.006);
	assert.ok(report.dailyDemandModelUncapped > report.dailyDemandModel);
	assert.equal(report.dailyDemand, report.dailyDemandModel); // no observation: the blend is the capped model
	assert.deepEqual(report.demandSpike, { date: dateForAge(4), volume: 75455, highVolume: 75455, orderCount: 41, countedAs: 900 });
});

test('spike cap: two big days both stand (the runner-up is big too)', () => {
	const days = onlyDays({ 1: 40, 2: 5000, 3: 4000, 4: 30 });
	const report = spikeReport(days);
	assert.equal(report.demandSpike, null);
	assert.equal(report.dailyDemandModel, report.dailyDemandModelUncapped);
});

test('spike cap: equal top two days cut nothing, and exactly K x the runner-up is not cut', () => {
	assert.equal(spikeReport(onlyDays({ 1: 100, 2: 5000, 3: 5000 })).demandSpike, null);
	assert.equal(spikeReport(onlyDays({ 1: 100, 2: 900, 3: 300 })).demandSpike, null);
});

test('spike cap: the runner-up reads as at least one unit, so a lone big day counts as K units, never 0', () => {
	// a profitable day of 0 units beside one of 2,000: the cap is 3 x max(1, 0) = 3
	const lone = spikeReport(onlyDays({ 1: 0, 2: 2000 }));
	assert.equal(lone.demandSpike.countedAs, 3);
	assert.equal(lone.demandSpike.highVolume, 2000);
	assert.ok(lone.dailyDemandModel > 0, 'the lone day still counts a little');
	assert.equal(spikeReport(onlyDays({ 1: 0, 2: 3 })).demandSpike, null, 'a lone 3 is within the floor');
	assert.equal(spikeReport(onlyDays({ 1: 0, 2: 4 })).demandSpike.countedAs, 3, 'a lone 4 is cut to the floor');
});

test('spike cap: a single profitable day is never capped (no runner-up)', () => {
	const report = spikeReport(onlyDays({ 3: 75455 }));
	assert.equal(report.demandSpike, null);
	assert.equal(report.dailyDemandModel, report.dailyDemandModelUncapped);
	assert.ok(report.dailyDemandModel > 0);
});

test('spike cap: a missing or non-finite order_count is null in the spike', () => {
	const days = onlyDays({ 1: 300, 2: 250, 4: 75455 }, { 4: { order_count: undefined } });
	assert.equal(spikeReport(days).demandSpike.orderCount, null);
});

test('spike cap: SPIKE_CAP_MULTIPLE 0 (or non-finite) restores the uncapped figures, and a realistic fixture is unchanged by the default', () => {
	const days = onlyDays({ 1: 300, 2: 250, 3: 200, 4: 75455 });
	for (const off of [0, -1, NaN, Infinity]) {
		const report = spikeReport(days, { SPIKE_CAP_MULTIPLE: off });
		assert.equal(report.demandSpike, null);
		assert.equal(report.dailyDemandModel, report.dailyDemandModelUncapped);
		assert.equal(report.dailyDemandModel, spikeReport(days).dailyDemandModelUncapped);
	}
	// the realistic regression fixture (no day to cut): the cap on or off gives the same demand fields
	const destDays = [];
	for (let age = 60; age >= 1; age--) {
		if (age % 7 === 3) continue;
		const base = 25 * M + ((age * 7919) % 11 - 5) * 0.2 * M;
		const spike = age === 12;
		destDays.push({ date: dateForAge(age), average: spike ? base * 1.4 : base, highest: spike ? base * 2 : base * 1.08, lowest: base * 0.9, volume: 4 + (age % 5), order_count: 3 });
	}
	const srcOrders = [sellOrder(9.8 * M, 5, 10), sellOrder(10.2 * M, 12, 10)];
	const destOrders = [sellOrder(24.5 * M, 6, 30), sellOrder(26.0 * M, 3, 50)];
	const pick = r => ({ dailyDemand: r.dailyDemand, dailyDemandModel: r.dailyDemandModel, volume: r.volume, daysToClear: r.daysToClear, dailyProfitMil: r.dailyProfitMil });
	const on = computeItemReport({ srcOrders, destOrders, destDays, now: NOW });
	const off = computeItemReport({ srcOrders, destOrders, destDays, now: NOW, config: { SPIKE_CAP_MULTIPLE: 0 } });
	assert.deepEqual(pick(on), pick(off));
	assert.equal(on.demandSpike, null);
});

test('spike cap: observed fillsPerDayUncapped and fillSpike pass through; without them both are null', () => {
	const fillSpike = { sample: '2026-05-31T10:00:00.000Z', fills: 900, countedAs: 90 };
	const withThem = baseReport(observedOf({ fillsPerDay: 20, fillsPerDayUncapped: 31.456, fillSpike }));
	assert.equal(withThem.dailyDemandObservedUncapped, 31.46);
	assert.deepEqual(withThem.fillSpike, fillSpike);
	assert.equal(withThem.dailyDemandObserved, 20);
	assert.equal(withThem.dailyDemand, 20); // the blend uses the (capped) fillsPerDay
	const without = baseReport(observedOf());
	assert.equal(without.dailyDemandObservedUncapped, null);
	assert.equal(without.fillSpike, null);
	assert.equal(baseReport(null).fillSpike, null);
});

// ---- the observed demand in days (plan 2026-12-10, M4): fillsByDay capped against the model's day, recency-weighted

const { capDays } = estimate._internal;
// the stats' fillsByDay, oldest first: { age: units } over ages from..to, every day fully covered unless `hours` says
const fillsByDay = (units, fromAge = 1, toAge = 30, hours = {}) => {
	const days = [];
	for (let age = toAge; age >= fromAge; age--) days.push({ date: dateForAge(age), units: units[age] || 0, coveredHours: hours[age] === undefined ? 24 : hours[age] });
	return days;
};
const w = age => recencyWeight(Math.max(1, age), defaultConfig.RECENCY_HALF_LIFE_DAYS);

test('capDays: the biggest day counts at most K x max(runner-up, floor, 1); ties, one day without a floor and K off cut nothing', () => {
	const K = defaultConfig.SPIKE_CAP_MULTIPLE;
	assert.deepEqual(capDays([300, 250, 200, 75455], 0, K), { counted: [300, 250, 200, 900], cutIndex: 3, countedAs: 900 });
	assert.deepEqual(capDays([0, 2000], 0, K), { counted: [0, 3], cutIndex: 1, countedAs: 3 }, 'the 1-unit floor');
	assert.equal(capDays([3000], 55, K).countedAs, 165, 'one day: the floor is the baseline, 3 x 55');
	assert.equal(capDays([3000, 40, 50], 55, K).countedAs, 165, 'the model day (55) beats the runner-up (50)');
	assert.equal(capDays([3000, 900], 55, K).countedAs, 2700, 'the runner-up (900) beats the model day');
	assert.deepEqual(capDays([5000, 100, 5000], 55, K), { counted: [5000, 100, 5000], cutIndex: -1, countedAs: null }, 'ties stand');
	assert.equal(capDays([3000], 0, K).cutIndex, -1, 'one day and no floor: no baseline, no cap');
	assert.equal(capDays([], 55, K).cutIndex, -1);
	for (const off of [0, -1, NaN, Infinity]) assert.deepEqual(capDays([3000, 40], 55, off).counted, [3000, 40]);
	const input = [3000, 40];
	capDays(input, 55, K);
	assert.deepEqual(input, [3000, 40], 'the input is not changed');
});

test('observed by day: Enduring Electronics (41269), a ~50-a-day type with one 3,000-unit day, recommends tens, not 2,649', () => {
	// The Domain history of 2026-12-17 (notes.md §13), on the sell side only (no buy orders, so no day reads as a
	// buy-order fill): 133 (really age 37, put at 29 to keep it in the window), 61, 65, 96 and 3,000 two days ago.
	const days = onlyDays({ 29: 133, 20: 61, 12: 65, 6: 96, 2: 3000 });
	// the book log over 30 days, every day fully covered: a handful of 40-150 days and the same 3,000 day
	const observedUnits = { 27: 120, 22: 40, 17: 150, 11: 75, 7: 60, 4: 90, 2: 3000 };
	const byDay = fillsByDay(observedUnits);
	// the stats' plain mean (3,535 / 30 = 117.8) is ignored when the days are given; the events are not observed,
	// so the rivals are the model's 1.125 (share 1 / 2.125)
	const observed = withFractions(0, 1, { fillsPerDay: 3535 / 30, fillsByDay: byDay });
	const report = spikeReport(days, {}, observed);

	// history: the 3,000 day counts 3 x its runner-up 133 = 399; the model is then 29.0 a day (145.1 uncapped)
	assert.equal(report.demandSpike.countedAs, 399);
	const model = demandOf(onlyDays({ 29: 133, 20: 61, 12: 65, 6: 96, 2: 399 }));
	approx(report.dailyDemandModel, round2Of(model), 0.006);
	assert.equal(report.dailyDemandModel, 29);
	// observed: the 3,000 day counts 3 x max(observed runner-up 150, model 29.0) = 450
	assert.deepEqual(report.fillSpike, { date: dateForAge(2), units: 3000, countedAs: 450 });
	// Σ w x counted / Σ w over ages 1..30 (every day 24 h) = 37.89 a day; 151.72 without the cap
	const weighted = (units) => Object.entries(units).reduce((sum, [age, u]) => sum + w(Number(age)) * u, 0) / weightTotal;
	const observedDemand = weighted({ ...observedUnits, 2: 450 });
	approx(report.dailyDemandObserved, round2Of(observedDemand), 0.006);
	assert.equal(report.dailyDemandObserved, 37.89, 'tens, not hundreds');
	assert.equal(report.dailyDemandObservedUncapped, round2Of(weighted(observedUnits)));
	assert.equal(report.dailyDemandObservedUncapped, 151.72);
	// with fV = 1 the demand is the observed figure, and the recommendation is 5 days x demand x share:
	// 37.89 x (1 / 2.125) x 5 = 89.15 => 89 units (against 2,649 from the 5-day window of the old observed figure)
	assert.equal(report.dailyDemand, report.dailyDemandObserved);
	assert.equal(report.horizonVolume, Math.floor(observedDemand * BASE_SHARE * 5));
	assert.equal(report.horizonVolume, 89);
	assert.equal(report.volume, 89);
	assert.ok(report.volume < 1000);
});

test('observed by day: one observed day alone is cut against the model\'s day (3,000 with a model of 55 counts 165)', () => {
	const observed = withFractions(0, 1, { fillsByDay: [{ date: dateForAge(2), units: 3000, coveredHours: 24 }] });
	const report = spikeReport(flatHistory(1, 30, 10 * M, 55), {}, observed);
	assert.equal(report.dailyDemandModel, 55);
	assert.deepEqual(report.fillSpike, { date: dateForAge(2), units: 3000, countedAs: 165 });
	assert.equal(report.dailyDemandObserved, 165); // one day: its weight cancels
	assert.equal(report.dailyDemandObservedUncapped, 3000);
	assert.equal(report.dailyDemand, 165);
});

test('observed by day: recency weighting cancels on a flat window and lowers a window whose fills are old', () => {
	// two equal days, ages 1 and 29, equally covered: the plain mean
	const flat = baseReport(withFractions(0, 1, { fillsByDay: fillsByDay({ 1: 30, 29: 30 }, 1, 29).filter(d => d.units > 0) }));
	assert.equal(flat.dailyDemandObserved, 30);
	assert.equal(flat.fillSpike, null, 'a tie cuts nothing');
	// 30 covered days, 10 units on each of ages 21..30 and none since: the plain mean is 100 / 30 = 3.33, the
	// weighted one Σ_{21..30} w x 10 / Σ_{1..30} w = 2.60
	const units = {};
	for (let age = 21; age <= 30; age++) units[age] = 10;
	const old = baseReport(withFractions(0, 1, { fillsPerDay: 100 / 30, fillsByDay: fillsByDay(units) }));
	assert.equal(old.dailyDemandObserved, 2.6);
	assert.ok(old.dailyDemandObserved < round2Of(100 / 30));
	assert.equal(old.dailyDemandObserved, old.dailyDemandObservedUncapped, 'nothing cut');
});

test('observed by day: a partly covered day counts at its own rate; no covered time is no observed demand', () => {
	// 10 units in 12 covered hours is 20 a day, so beside a full day of 20 the demand is 20, whatever the weights
	const partial = baseReport(withFractions(0, 1, { fillsByDay: [{ date: dateForAge(5), units: 10, coveredHours: 12 }, { date: dateForAge(1), units: 20, coveredHours: 24 }] }));
	assert.equal(partial.dailyDemandObserved, 20);
	const alone = baseReport(withFractions(0, 1, { fillsByDay: [{ date: dateForAge(5), units: 10, coveredHours: 12 }] }));
	assert.equal(alone.dailyDemandObserved, 20);
	// days with no covered time: nothing to divide by, so the model stands (fV is still reported)
	const none = baseReport(withFractions(0, 1, { fillsByDay: [{ date: dateForAge(5), units: 10, coveredHours: 0 }] }));
	assert.equal(none.dailyDemandObserved, null);
	assert.equal(none.dailyDemandObservedUncapped, null);
	assert.equal(none.dailyDemand, baseReport(null).dailyDemand);
});

test('observed by day: an absent or empty fillsByDay keeps the stats\' own figures; SPIKE_CAP_MULTIPLE 0 turns the day cap off', () => {
	const fillSpike = { sample: '2026-05-31T10:00:00.000Z', fills: 900, countedAs: 90 };
	for (const fills of [undefined, []]) {
		const report = baseReport(observedOf({ fillsPerDay: 20, fillsPerDayUncapped: 31.456, fillSpike, fillsByDay: fills }));
		assert.equal(report.dailyDemandObserved, 20);
		assert.equal(report.dailyDemandObservedUncapped, 31.46);
		assert.deepEqual(report.fillSpike, fillSpike);
	}
	const observed = withFractions(0, 1, { fillsByDay: [{ date: dateForAge(2), units: 3000, coveredHours: 24 }] });
	const off = spikeReport(flatHistory(1, 30, 10 * M, 55), { SPIKE_CAP_MULTIPLE: 0 }, observed);
	assert.equal(off.dailyDemandObserved, 3000);
	assert.equal(off.fillSpike, null);
});

// ---- RIVAL_MODEL 'rate': each order's idle time read as its owner's re-price rate (plan 2026-12-10, M2)

const RATE = { RIVAL_MODEL: 'rate' };
// one or more in-band sellers at 9M against demand 10/day over 5 days, relists not charged (see workedExample)
const rateExample = (destOrders, config = {}) => workedExample(destOrders, { ...RATE, ...config });

test('rate: one in-band seller\'s idle time reads as a re-price rate a day, 1 / (2 x idle days)', () => {
	// 12 h idle: 1 a day, as often as we re-price: 1 rival, share 1/2
	const twelve = rateExample([sellOrder(9 * M, 30, 12)]);
	assert.equal(twelve.rivalModel, 'rate');
	assert.equal(twelve.rivals, 1);
	assert.equal(twelve.rivalsModel, 1);
	assert.equal(twelve.rivalsObserved, null);
	assert.equal(twelve.share, 0.5);
	// 3 h idle: 4 a day, four times the competition: share 1/5 (the decay rule read 0.75^0.125 = 0.96 rivals)
	const three = rateExample([sellOrder(9 * M, 30, 3)]);
	assert.equal(three.rivals, 4);
	assert.equal(three.share, 0.2);
	assert.equal(three.horizonVolume, 10); // 10/day x 1/5 x 5
	// 10 days idle: 1 / 20 = 0.05 a day: share 1 / 1.05 = 0.952
	const ten = rateExample([sellOrder(9 * M, 30, 240)]);
	assert.equal(ten.rivals, 0.05);
	assert.equal(ten.share, 0.952);
	// 5 minutes idle reads as the 1-hour floor: 1 / (2 x 1/24) = 12 a day, the cap; share 1/13
	const fresh = rateExample([sellOrder(9 * M, 30, 5 / 60)]);
	assert.equal(fresh.rivals, 12);
	assert.equal(fresh.share, 0.077);
	// the cap and the floor each bind on their own: a half-hour floor reads 24, cut to the cap of 12; a cap of
	// 100 leaves the 1-hour floor's 12
	assert.equal(rateExample([sellOrder(9 * M, 30, 5 / 60)], { RIVAL_MIN_IDLE_HOURS: 0.5 }).rivals, 12);
	assert.equal(rateExample([sellOrder(9 * M, 30, 5 / 60)], { RIVAL_MIN_IDLE_HOURS: 0.5, RIVAL_RATE_CAP: 100 }).rivals, 24);
	assert.equal(rateExample([sellOrder(9 * M, 30, 5 / 60)], { RIVAL_RATE_CAP: 100 }).rivals, 12);
	// two sellers at 12 h: 2 a day, 2 rivals
	const two = rateExample([sellOrder(9 * M, 30, 12), sellOrder(9.2 * M, 30, 12)]);
	assert.equal(two.rivals, 2);
	assert.equal(two.share, 0.333);
});

test('rate: proximity still applies, a seller at 10x the band edge counts its rate x (1/10)^2', () => {
	// sell price ~1M, band edge 1.75M: the 1M seller at 12 h counts 1, the 17.5M seller at 3 h 4 x 0.01 = 0.04
	const report = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(1 * M, 1, 12), sellOrder(17.5 * M, 1, 3)], destDays: baseDays(), now: NOW, config: RATE });
	approx(report.rivals, 1.04, 0.001);
	// twice the edge: 4 x 1/4 = 1 more
	const twice = computeItemReport({ srcOrders: [sellOrder(0.1 * M, 1000)], destOrders: [sellOrder(1 * M, 1, 12), sellOrder(3.5 * M, 1, 3)], destDays: baseDays(), now: NOW, config: RATE });
	approx(twice.rivals, 2, 0.001);
});

test('rate: relists are the undercuts we answer at our next check, H x our rate x (1 - e^(-R / our rate))', () => {
	// R = 0.2 (one in-band seller 2.5 days idle): 5 x (1 - e^-0.2) = 0.906, about R x H = 1
	const slow = rateExample([sellOrder(9 * M, 30, 60)]);
	assert.equal(slow.rivals, 0.2);
	assert.equal(slow.expectedRelists, 0.91);
	approx(5 * (1 - Math.exp(-0.2)), 0.906, 0.001);
	// R = 40 (observed, full coverage): every daily check finds us undercut, 5 relists, never R x H = 200
	const busy = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 40 }), config: RATE });
	assert.equal(busy.rivals, 40);
	assert.equal(busy.expectedRelists, 5);
	// R = 0: no relists, no charge
	const calm = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 0 }), config: RATE });
	assert.equal(calm.rivals, 0);
	assert.equal(calm.share, 1);
	assert.equal(calm.expectedRelists, 0);
	assert.equal(calm.relistCostPerItemMil, 0);
	// our rate 2 against R = 2: 1 rival in units of us, share 1/2, relists 5 x 2 x (1 - e^-1) = 6.32
	const twice = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 2 }), config: { ...RATE, OUR_REPRICES_PER_DAY: 2 } });
	assert.equal(twice.rivals, 1);
	assert.equal(twice.rivalsObserved, 1);
	assert.equal(twice.share, 0.5);
	assert.equal(twice.expectedRelists, 6.32);
	// REPRICES_PER_RIVAL_PER_DAY is not read under 'rate'; a cadence that is not a positive number reads as the default 1
	const once = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 2 }), config: RATE });
	assert.deepEqual(computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 2 }), config: { ...RATE, REPRICES_PER_RIVAL_PER_DAY: 0 } }), once);
	assert.deepEqual(computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 2 }), config: { ...RATE, OUR_REPRICES_PER_DAY: 0 } }), once);
});

test('rate: the observed undercuts a day blend with the model\'s rate by the events coverage', () => {
	// fully covered: the 3 undercuts a day are the rivals' rate, 3 rivals in units of our once a day
	const full = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [sellOrder(9 * M, 30, 12)], destDays: baseDays(), now: NOW, observed: observedOf({ undercutsPerDay: 3 }), config: RATE });
	assert.equal(full.rivalsObserved, 3);
	assert.equal(full.rivalsModel, 1);
	assert.equal(full.rivals, 3);
	assert.equal(full.share, 0.25);
	// half covered, one 12-h seller: 0.5 x 3 + 0.5 x 1 = 2
	const half = computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [sellOrder(9 * M, 30, 12)], destDays: baseDays(), now: NOW, observed: withFractions(0.5, 0, { undercutsPerDay: 3 }), config: RATE });
	assert.equal(half.rivals, 2);
	assert.equal(half.share, 0.333);
	assert.equal(half.dailyDemand, 10, 'no volume coverage: the model demand');
});

test('rate: the worked examples (demand 10/day, horizon 5)', () => {
	// one seller 12 h idle: 1 a day, share 1/2: 10 x 1/2 x 5 = 25 units, 5 days to clear (as under 'decay')
	const one = rateExample([sellOrder(9 * M, 30, 12)]);
	assert.equal(one.horizonVolume, 25);
	assert.equal(one.volume, 25);
	assert.equal(one.daysToClear, 5);
	// the same seller 20 days idle: 1 / 40 = 0.025 a day, share 1 / 1.025 = 0.9756: 10 x 0.9756 x 5 = 48.8 => 48
	// (the decay rule's 0.75^20 = 0.003 gave 49; the rate falls off as 1 / idle, slower than 0.75^idle)
	const idle = rateExample([sellOrder(9 * M, 30, 20 * 24)]);
	assert.equal(idle.rivals, 0.03); // 0.025, rounded
	assert.equal(idle.share, 0.976);
	assert.equal(idle.horizonVolume, 48);
	assert.equal(idle.volume, 48);
	// three sellers 12 h idle: 3 a day, share 1/4: 10 x 1/4 x 5 = 12.5 => 12 (as under 'decay')
	const three = rateExample([sellOrder(9 * M, 20, 12), sellOrder(9.2 * M, 20, 12), sellOrder(9.5 * M, 20, 12)]);
	assert.equal(three.rivals, 3);
	assert.equal(three.share, 0.25);
	assert.equal(three.horizonVolume, 12);
	assert.equal(three.daysToClear, 4.8);
});

test('RIVAL_MODEL: \'decay\' is the default and the report says so; \'decay\' or an unknown value give the default report', () => {
	assert.equal(defaultConfig.RIVAL_MODEL, 'decay');
	for (const observed of [null, observedOf(), withFractions(0.5, 0.5)]) {
		const base = baseReport(observed);
		assert.equal(base.rivalModel, 'decay');
		const run = config => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, observed, config });
		assert.deepEqual(run({ RIVAL_MODEL: 'decay' }), base);
		assert.deepEqual(run({ RIVAL_MODEL: 'Rate' }), base, 'an unknown rule reads as decay');
		assert.deepEqual(run({ RIVAL_MODEL: undefined }), { ...base });
	}
	// and the base fixture's decay figures stand: 2 x 0.75^2 rivals
	assert.equal(baseReport(null).rivals, Math.round(BASE_RIVALS * 100) / 100);
});

test('rate: an order idle longer than RIVAL_MAX_IDLE_DAYS counts 0 (the 1 / idle tail); decay ignores it', () => {
	// 31 days idle: past the 30-day cutoff, no rival; 29 days still reads 1 / 58
	assert.equal(rateExample([sellOrder(9 * M, 30, 31 * 24)]).rivals, 0);
	approx(rateExample([sellOrder(9 * M, 30, 29 * 24)], {}).share, 1 / (1 + 1 / 58), 0.0005);
	assert.equal(rateExample([sellOrder(9 * M, 30, 29 * 24)]).rivals, 0.02); // 0.0172, rounded
	// the base fixture's 60-day order carries 0: only the two 2-day sellers count, 2 x 1/4 = 0.5
	const run = config => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { ...RATE, ...config } });
	assert.equal(run({}).rivals, 0.5);
	// the cutoff off (0, or not a number) restores the 60-day order's 1 / 120 = 0.0083 reading
	const sixty = config => computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: [sellOrder(9 * M, 30, 60 * 24)], destDays: baseDays(), now: NOW, config: { ...RATE, ...config } });
	assert.equal(sixty({}).rivals, 0);
	assert.equal(sixty({ RIVAL_MAX_IDLE_DAYS: 0 }).rivals, 0.01); // 0.0083, rounded
	assert.equal(sixty({ RIVAL_MAX_IDLE_DAYS: 'never' }).rivals, 0.01);
	approx(sixty({ RIVAL_MAX_IDLE_DAYS: 0 }).share, 1 / (1 + 1 / 120), 0.0005);
	assert.equal(run({ RIVAL_MAX_IDLE_DAYS: 0 }).rivals, 0.51);
	// 'decay' reads no cutoff: the same figures with it at 1 day or off
	assert.deepEqual(baseReport(null), computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { RIVAL_MAX_IDLE_DAYS: 1 } }));
	assert.deepEqual(baseReport(null), computeItemReport({ srcOrders: [sellOrder(1 * M, 1000)], destOrders: baseDest(), destDays: baseDays(), now: NOW, config: { RIVAL_MAX_IDLE_DAYS: 0 } }));
});
