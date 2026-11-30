// fee-rates.js: the sales tax and the listing fee the export page's estimate charges, read from the linked
// characters' ledgers instead of assumed (planning/2026-11-29-export-filtering-strategy, M1; keyed by character
// in planning/2026-11-30-item-exchange-seller-change, M3). The rule is Rocky's: the most recent rate, never an
// average, because the rates move with the seller's skills and standings, which differ from one character to
// the next ("fee rates should be keyed by character", 2026-11-30). It reads the ledger and calls no ESI.
//
// public/results-calc.js `compute` pairs every sale with its transaction_tax row and every sell order at the
// destination with its brokers_fee rows, and exposes the newest pair of each kind as `feeRates`. This module
// runs it once per linked character, on that character's ledger alone, so a seller's tax is never read with
// another seller's listing fee, and answers every linked character's rates beside the one the export page
// should pick when its owner has not chosen: the character who sold something at the destination most recently
// (a sale to someone outside the linked pool, in the last 90 days, the scope of "sold before"). A rate a
// character's ledger cannot give, or one older than the window, is the estimate's default
// (public/estimate.js SALES_TAX_DEFAULT and BROKER_FEE_DEFAULT).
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

// The newest sale of one character at `stationId` between `sinceMs` and `now`: {ms, date} (the transaction's own
// date text), or null. A sale is a sell transaction of the character at the station, to someone outside the pool
// (`pool`, a Set of character ids) and not a corporation's (results-calc.js "Profit accounting rules" 1).
const newestSale = (ledgers, id, pool, stationId, sinceMs, now) => {
	let best = null;
	for (const t of (ledgers[id] || {}).transactions || []) {
		if (t.is_buy !== false || t.is_personal !== true || t.location_id !== stationId || pool.has(t.client_id)) continue;
		const ms = Date.parse(t.date);
		if (!Number.isFinite(ms) || ms < sinceMs || ms > now) continue;
		if (best === null || ms > best.ms) best = { ms, date: t.date };
	}
	return best;
};

// The linked character with the newest sale at `stationId` between `sinceMs` and `now`, or null. A tie goes to the
// lower character id (`ids` ascending).
const lastSeller = (ledgers, ids, stationId, sinceMs, now) => {
	const pool = new Set(ids);
	let best = null;
	for (const id of ids) {
		const sale = newestSale(ledgers, id, pool, stationId, sinceMs, now);
		if (sale !== null && (best === null || sale.ms > best.ms)) best = { id, ms: sale.ms };
	}
	return best === null ? null : best.id;
};

// What the page needs, from the ledgers of the linked characters ({<characterId>: lib/ledger.js readAll()},
// with `snapshots` {<characterId>: [snapshot]} and `names` {<characterId>: name} beside them) at `now` (ms):
//   {sellers: [{characterId, characterName, lastSoldAt, salesTax, listingFee}], suggestedId}
// one seller for every key of `ledgers`, newest `lastSoldAt` first (a seller with no sale at `stationId` in the
// window last, `lastSoldAt` null), then by name, then by id. `characterName` is null when none is on file.
// `lastSoldAt` is the date of the character's newest sale at the station inside the window. `suggestedId` is the
// seller to pick when the owner has chosen none: the one who sold at the station last, null when nobody did.
// `salesTax` and `listingFee` are each {rate, source: 'ledger' | 'default', characterId, characterName, at}: `at` is
// when the row was paid (ISO, whole seconds); a default has null for the character and the time. A listing fee whose
// price at listing is only approximate (results-calc.js feeRates) also says `approx: true`.
// Each side is read from that seller's own ledger alone, so the page can name whose rates they are; a side that
// ledger cannot give is the default, never another character's.
const feeRatesAt = ({ ledgers = {}, snapshots = {}, names = {}, stationId, now }) => {
	const ids = Object.keys(ledgers).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
	const sinceMs = now - WINDOW_DAYS * DAY_MS;
	const pool = new Set(ids);

	const side = (pair, fallback) => {
		const at = pair ? Date.parse(pair.at) : NaN;
		if (!pair || !(at >= sinceMs && at <= now)) return { rate: fallback, source: 'default', characterId: null, characterName: null, at: null };
		// `approx` (listing only, and only when true): the order's current price stood in for its price at listing
		return { rate: round6(pair.rate), source: 'ledger', characterId: pair.characterId, characterName: names[pair.characterId] || null, at: pair.at, ...(pair.approx ? { approx: true } : {}) };
	};
	const ratesOf = (id) => {
		const snaps = snapshots[id] || [];
		const newest = snaps.length > 0 ? snaps[snaps.length - 1] : null;
		return resultsCalc.compute({
			characterIds: [id],
			ledgers: { [id]: { ...ledgers[id], orders: newest ? newest.orders || [] : [], snapshots: snaps } },
			route: { startStationId: null, endStationId: stationId },
			window: { since: sinceMs },
			now
		}).feeRates;
	};

	const entries = ids.map(id => {
		const found = ratesOf(id);
		const sale = newestSale(ledgers, id, pool, stationId, sinceMs, now);
		return {
			ms: sale === null ? null : sale.ms,
			seller: {
				characterId: id,
				characterName: names[id] || null,
				lastSoldAt: sale === null ? null : sale.date,
				salesTax: side(found.salesTax, estimate.SALES_TAX_DEFAULT),
				listingFee: side(found.listing, estimate.BROKER_FEE_DEFAULT)
			}
		};
	});
	const shown = (seller) => seller.characterName || `character ${seller.characterId}`;
	entries.sort((a, b) => {
		if (a.ms !== b.ms) return a.ms === null ? 1 : b.ms === null ? -1 : b.ms - a.ms;
		return shown(a.seller).localeCompare(shown(b.seller)) || a.seller.characterId - b.seller.characterId;
	});
	return { sellers: entries.map(entry => entry.seller), suggestedId: lastSeller(ledgers, ids, stationId, sinceMs, now) };
};

module.exports = { feeRatesAt, readInputs, lastSeller, WINDOW_DAYS };
