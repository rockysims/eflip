// fee-rates.js: the sales tax and the listing fee the export page's estimate charges, read from the linked
// characters' ledgers instead of assumed (planning/2026-11-29-export-filtering-strategy, M1). The rule is
// Rocky's: the most recent rate, never an average, because the rates move with the seller's skills and
// standings. It reads the ledger and calls no ESI.
//
// public/results-calc.js `compute` pairs every sale with its transaction_tax row and every sell order at the
// destination with its brokers_fee rows, and exposes the newest pair of each kind as `feeRates`. This module
// chooses whose ledger to read: the linked character who sold something at the destination most recently
// (a sale to someone outside the linked pool, in the last 90 days, the scope of "sold before"), else the
// pool as a whole (the newest pair of any linked character). A rate the ledger cannot give, or one older than
// the window, is the estimate's default (public/estimate.js SALES_TAX_DEFAULT and BROKER_FEE_DEFAULT).
const resultsCalc = require('../public/results-calc.js');
const estimate = require('../public/estimate.js');
const { SNAPSHOT_MARGIN_DAYS } = require('./sold-before');

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 90;

const round6 = (value) => Math.round(value * 1e6) / 1e6;

// Reads what `feeRatesAt` needs: every character's ledger (all history, as sold-before does: the pairing
// needs the orders and fee rows that precede a sale), their snapshots from a week before the window (the
// newest one when there is none; the snapshots hold the orders' price paths) and the names to show.
// `ledger` is lib/ledger.js createLedger; `records` are the token store's character records ({characterId, name}).
const readInputs = ({ ledger, records = [], characterIds, sinceMs }) => {
	const ledgers = {};
	const snapshots = {};
	for (const id of characterIds) {
		ledgers[id] = ledger.readAll(id);
		let snaps = ledger.readSnapshots(id, { since: sinceMs - SNAPSHOT_MARGIN_DAYS * DAY_MS });
		if (snaps.length === 0) {
			const newest = ledger.latestSnapshot(id);
			snaps = newest ? [newest] : [];
		}
		snapshots[id] = snaps;
	}
	const names = {};
	for (const record of records) {
		if (record && typeof record.name === 'string' && record.name !== '') names[record.characterId] = record.name;
	}
	return { ledgers, snapshots, names };
};

// The linked character with the newest sale at `stationId` between `sinceMs` and `now`, or null. A sale is a
// sell transaction of a linked character at the station, to someone outside the pool and not a corporation's
// (results-calc.js "Profit accounting rules" 1). A tie goes to the lower character id.
const lastSeller = (ledgers, ids, stationId, sinceMs, now) => {
	const pool = new Set(ids);
	let best = null;
	for (const id of ids) {
		for (const t of ledgers[id].transactions || []) {
			if (t.is_buy !== false || t.is_personal !== true || t.location_id !== stationId || pool.has(t.client_id)) continue;
			const ms = Date.parse(t.date);
			if (!Number.isFinite(ms) || ms < sinceMs || ms > now) continue;
			if (best === null || ms > best.ms) best = { id, ms };
		}
	}
	return best === null ? null : best.id;
};

// What the page needs, from the ledgers of the linked characters ({<characterId>: lib/ledger.js readAll()},
// with `snapshots` {<characterId>: [snapshot]} and `names` {<characterId>: name} beside them) at `now` (ms):
//   {salesTax, listingFee}, each {rate, source: 'ledger' | 'default', characterId, characterName, at}.
// `at` is when the row was paid (ISO, whole seconds); a default has null for the character and the time. A listing
// fee whose price at listing is only approximate (results-calc.js feeRates) also says `approx: true`.
// Both rates come from one character (the last to sell at `stationId`) when there is one, so the page can name
// whose rates they are; a side that character's ledger cannot give is the default, never another character's.
const feeRatesAt = ({ ledgers = {}, snapshots = {}, names = {}, stationId, now }) => {
	const allIds = Object.keys(ledgers).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
	const sinceMs = now - WINDOW_DAYS * DAY_MS;
	const picked = lastSeller(ledgers, allIds, stationId, sinceMs, now);
	const ids = picked === null ? allIds : [picked];

	let found = { salesTax: null, listing: null };
	if (ids.length > 0) {
		const input = {
			characterIds: ids,
			ledgers: Object.fromEntries(ids.map(id => {
				const snaps = snapshots[id] || [];
				const newest = snaps.length > 0 ? snaps[snaps.length - 1] : null;
				return [id, { ...ledgers[id], orders: newest ? newest.orders || [] : [], snapshots: snaps }];
			})),
			route: { startStationId: null, endStationId: stationId },
			window: { since: sinceMs },
			now
		};
		found = resultsCalc.compute(input).feeRates;
	}

	const side = (pair, fallback) => {
		const at = pair ? Date.parse(pair.at) : NaN;
		if (!pair || !(at >= sinceMs && at <= now)) return { rate: fallback, source: 'default', characterId: null, characterName: null, at: null };
		// `approx` (listing only, and only when true): the order's current price stood in for its price at listing
		return { rate: round6(pair.rate), source: 'ledger', characterId: pair.characterId, characterName: names[pair.characterId] || null, at: pair.at, ...(pair.approx ? { approx: true } : {}) };
	};
	return {
		salesTax: side(found.salesTax, estimate.SALES_TAX_DEFAULT),
		listingFee: side(found.listing, estimate.BROKER_FEE_DEFAULT)
	};
};

module.exports = { feeRatesAt, readInputs, lastSeller, WINDOW_DAYS };
