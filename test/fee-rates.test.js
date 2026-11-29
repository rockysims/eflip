const test = require('node:test');
const assert = require('node:assert/strict');
const { feeRatesAt, readInputs, lastSeller } = require('../lib/fee-rates');
const estimate = require('../public/estimate.js');
const { buildLedgers, IVAN, GRANT, OUTSIDER, JITA, AMARR, OTHER, NOW_MS } = require('../test-support/sold-before-fixture');

// planning/2026-11-29-export-filtering-strategy, M1: the sales tax and listing fee the estimate charges, read
// from the ledgers (lib/fee-rates.js). The fixture is the "sold before" one: GRANT's last sale at AMARR is on
// 2026-11-19T10:00:00Z and every sale pays 7.5 % tax; IVAN's last is on 2026-11-18T10:00:00Z. Nothing in it pays
// a broker fee, so the listing tests add a fee row and an order of their own.

const DAY = 24 * 60 * 60 * 1000;
const NAMES = { [IVAN]: 'Ivan', [GRANT]: 'Grant' };
const DEFAULT_SIDE = (rate) => ({ rate, source: 'default', characterId: null, characterName: null, at: null });

const ratesAt = (over = {}) => {
	const { ledgers, snapshots } = buildLedgers();
	return feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS, ...over });
};

// a sale of `character` at `station` with its transaction_tax row at `rate`, same second (the pairing rule 4's first pass)
let nextId = 9000000;
const addSale = (ledgers, character, { date, rate, station = AMARR, price = 1000000, qty = 1, client = OUTSIDER }) => {
	const tx = { client_id: client, date, is_buy: false, is_personal: true, journal_ref_id: 0, location_id: station, quantity: qty, transaction_id: ++nextId, type_id: 34, unit_price: price };
	const market = { id: (nextId += 10), amount: price * qty, balance: 0, context_id: tx.transaction_id, context_id_type: 'market_transaction_id', date, description: 'Market: someone bought stuff', first_party_id: client, second_party_id: character, ref_type: 'market_transaction', reason: '' };
	const tax = { id: market.id + 1, amount: -price * qty * rate, balance: 0, date, description: 'Sales tax paid to the SCC', first_party_id: character, second_party_id: 1000132, ref_type: 'transaction_tax', reason: '' };
	ledgers[character].transactions.push(tx);
	ledgers[character].journal.push(market, tax);
};
// a sell order of `character` (at AMARR unless told), seen in a snapshot, and the brokers_fee row of its placement
const addListing = (ledgers, snapshots, character, { orderId, date, price, total, fee, station = AMARR }) => {
	ledgers[character].journal.push({ id: ++nextId, amount: -fee, balance: 0, date, description: 'Broker fee', first_party_id: character, second_party_id: 1000035, ref_type: 'brokers_fee', reason: '' });
	const order = { duration: 90, is_corporation: false, issued: date, location_id: station, order_id: orderId, price, range: 'region', region_id: 10000043, type_id: 34, volume_remain: total, volume_total: total };
	snapshots[character].push({ syncedAt: new Date(Date.parse(date) + 60 * 60 * 1000).toISOString(), orders: [order], assets: [], balance: 0 });
};

test('the character who last sold at the station: Grant\'s newest paired tax; no listing fee in the ledger, so the default', () => {
	assert.deepEqual(ratesAt(), {
		salesTax: { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' },
		listingFee: DEFAULT_SIDE(0.024)
	});
});

test('the defaults are the estimate\'s named constants, and SELL_TAX is their sum', () => {
	assert.equal(estimate.SALES_TAX_DEFAULT, 0.08);
	assert.equal(estimate.BROKER_FEE_DEFAULT, 0.024);
	assert.equal(estimate.defaultConfig.SELL_TAX, estimate.SALES_TAX_DEFAULT + estimate.BROKER_FEE_DEFAULT);
	const out = ratesAt({ ledgers: {}, snapshots: {} });
	assert.equal(out.salesTax.rate, estimate.SALES_TAX_DEFAULT);
	assert.equal(out.listingFee.rate, estimate.BROKER_FEE_DEFAULT);
});

test('the newest sale at the station picks the character, whose own rate is used, not the pool\'s newest', () => {
	const { ledgers, snapshots } = buildLedgers();
	// Ivan sells at AMARR after Grant's last sale, at 3.75 %; Grant's newest pair anywhere is still 7.5 %, newer than Ivan's other sales
	addSale(ledgers, IVAN, { date: '2026-11-19T12:00:00Z', rate: 0.0375 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(out.salesTax, { rate: 0.0375, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-19T12:00:00Z' });
	// Grant's sale at AMARR a moment later is the newest again
	addSale(ledgers, GRANT, { date: '2026-11-19T13:00:00Z', rate: 0.021 });
	assert.deepEqual(feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS }).salesTax, { rate: 0.021, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T13:00:00Z' });
});

test('the most recent rate, never an average: an older, different rate of the same character does not count', () => {
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, GRANT, { date: '2026-11-20T09:00:00Z', rate: 0.0375 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(out.salesTax.rate, 0.0375, 'Grant\'s earlier sales paid 7.5 %');
});

test('a sale inside the pool, a corporation\'s sale and a sale outside the window do not pick the character', () => {
	const { ledgers } = buildLedgers();
	assert.equal(lastSeller(ledgers, [IVAN, GRANT], AMARR, NOW_MS - 90 * DAY, NOW_MS), GRANT);
	// Ivan's other AMARR rows are no sales: 07-01 is before the window, 11-12 went to Grant, 11-13 is a corporation's.
	// With the window opening after Grant's 11-19 sale (and Ivan's 11-18 one) nobody is left.
	assert.equal(lastSeller(ledgers, [IVAN, GRANT], AMARR, Date.parse('2026-11-19T11:00:00Z'), NOW_MS), null);
	assert.equal(lastSeller(ledgers, [IVAN, GRANT], AMARR, Date.parse('2026-11-18T11:00:00Z'), NOW_MS), GRANT);
	assert.equal(lastSeller(ledgers, [IVAN], AMARR, NOW_MS - 90 * DAY, NOW_MS), IVAN);
	assert.equal(lastSeller(ledgers, [IVAN, GRANT], JITA, NOW_MS - 90 * DAY, NOW_MS), null, 'nobody sold at the source');
	assert.equal(lastSeller(ledgers, [IVAN, GRANT], AMARR, NOW_MS - 90 * DAY, Date.parse('2026-11-18T11:00:00Z')), IVAN, 'a sale after now is not yet');
});

test('nobody sold at the station: the newest pair of any linked character', () => {
	const out = ratesAt({ stationId: JITA });
	assert.deepEqual(out.salesTax, { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' });
	assert.deepEqual(out.listingFee, DEFAULT_SIDE(0.024));
	// a sale at another station counts for the tax (a tax rate is not a station's) but picks no one at AMARR
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, IVAN, { date: '2026-11-19T15:00:00Z', rate: 0.0375, station: OTHER });
	assert.equal(feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS }).salesTax.characterId, GRANT, 'Grant sold at AMARR last');
	assert.deepEqual(feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: JITA, now: NOW_MS }).salesTax,
		{ rate: 0.0375, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-19T15:00:00Z' });
});

test('no ledgers, or nothing paired in the last 90 days: both defaults', () => {
	const none = { salesTax: DEFAULT_SIDE(0.08), listingFee: DEFAULT_SIDE(0.024) };
	assert.deepEqual(feeRatesAt({ ledgers: {}, stationId: AMARR, now: NOW_MS }), none);
	assert.deepEqual(feeRatesAt({ stationId: AMARR, now: NOW_MS }), none);
	assert.deepEqual(ratesAt({ ledgers: { [IVAN]: {}, [GRANT]: { transactions: [], journal: [] } } }), none);
	// the whole ledger is older than the window
	assert.deepEqual(ratesAt({ now: NOW_MS + 100 * DAY }), none);
	// ...and 89 days after Grant's last pair it still counts
	assert.equal(ratesAt({ now: Date.parse('2026-11-19T10:00:00Z') + 89 * DAY }).salesTax.source, 'ledger');
});

test('the listing fee: the newest sell order at the station, its first fee over its price at listing x volume_total', () => {
	const { ledgers, snapshots } = buildLedgers();
	addListing(ledgers, snapshots, GRANT, { orderId: 8101, date: '2026-11-10T09:00:00Z', price: 2000000, total: 10, fee: 480000 });
	addListing(ledgers, snapshots, GRANT, { orderId: 8102, date: '2026-11-15T09:00:00Z', price: 1500000, total: 20, fee: 525000 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(out.listingFee, { rate: 0.0175, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-15T09:00:00Z' });
	assert.equal(out.salesTax.characterId, GRANT);
});

test('an approximate listing rate says so: the placement\'s own fee row is missing, so the order\'s current price stands in', () => {
	const { ledgers, snapshots } = buildLedgers();
	const order = { duration: 90, is_corporation: false, issued: '2026-11-14T09:00:00Z', location_id: AMARR, order_id: 8110, price: 300000, range: 'region', region_id: 10000043, type_id: 34, volume_remain: 10, volume_total: 10 };
	snapshots[GRANT].push({ syncedAt: '2026-11-14T10:00:00.000Z', orders: [order], assets: [], balance: 0 });
	snapshots[GRANT].push({ syncedAt: '2026-11-15T10:00:00.000Z', orders: [{ ...order, issued: '2026-11-15T09:00:00Z', price: 280000 }], assets: [], balance: 0 });
	ledgers[GRANT].journal.push({ id: ++nextId, amount: -56000, balance: 0, date: '2026-11-15T09:00:00Z', description: 'Broker fee', first_party_id: GRANT, second_party_id: 1000035, ref_type: 'brokers_fee', reason: '' });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(out.listingFee, { rate: 0.02, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-15T09:00:00Z', approx: true });
	assert.equal('approx' in out.salesTax, false);
});

test('a listing fee is read at the destination only, and from the character picked there', () => {
	const { ledgers, snapshots } = buildLedgers();
	addListing(ledgers, snapshots, IVAN, { orderId: 8103, date: '2026-11-15T09:00:00Z', price: 1000000, total: 10, fee: 100000 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(out.salesTax.characterId, GRANT);
	assert.deepEqual(out.listingFee, DEFAULT_SIDE(0.024), 'Grant sold last at AMARR and paid no listing fee in his ledger; Ivan\'s is not borrowed');
});

test('nobody sold at the station: the pool is read as a whole, so the tax and the listing may be two characters\' rows', () => {
	const { ledgers, snapshots } = buildLedgers();
	const NOWHERE = 60011893; // a station nobody sold at
	addListing(ledgers, snapshots, IVAN, { orderId: 8105, date: '2026-11-16T09:00:00Z', price: 1000000, total: 10, fee: 150000, station: NOWHERE });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: NOWHERE, now: NOW_MS });
	assert.deepEqual(out.salesTax, { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' });
	assert.deepEqual(out.listingFee, { rate: 0.015, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-16T09:00:00Z' });
});

test('a character with no name on file is named null; the rates are rounded to six decimals', () => {
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, GRANT, { date: '2026-11-20T09:00:00Z', rate: 1 / 27, price: 3000000 });
	const out = feeRatesAt({ ledgers, snapshots, stationId: AMARR, now: NOW_MS });
	assert.equal(out.salesTax.characterName, null);
	assert.equal(out.salesTax.rate, 0.037037);
});

test('pure: the inputs are not changed and the same inputs give the same answer', () => {
	const { ledgers, snapshots } = buildLedgers();
	const copy = JSON.stringify({ ledgers, snapshots });
	const first = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(JSON.stringify({ ledgers, snapshots }), copy);
	assert.deepEqual(feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS }), first);
});

test('readInputs: every character\'s whole ledger, their snapshots from a week before the window (else the newest), and the names on file', () => {
	const calls = [];
	const ledger = {
		readAll: (id) => { calls.push(['readAll', id]); return { transactions: [], journal: [] }; },
		readSnapshots: (id, { since }) => { calls.push(['readSnapshots', id, since]); return id === 1 ? [{ syncedAt: 'a' }] : []; },
		latestSnapshot: (id) => (id === 2 ? { syncedAt: 'newest' } : null)
	};
	const out = readInputs({
		ledger,
		records: [{ characterId: 1, name: 'One' }, { characterId: 2, name: '' }, { characterId: 3 }, null],
		characterIds: [1, 2, 3],
		sinceMs: 100 * DAY
	});
	assert.deepEqual(Object.keys(out.ledgers), ['1', '2', '3']);
	assert.deepEqual(out.snapshots, { 1: [{ syncedAt: 'a' }], 2: [{ syncedAt: 'newest' }], 3: [] });
	assert.deepEqual(out.names, { 1: 'One' });
	assert.deepEqual(calls.filter(c => c[0] === 'readSnapshots').map(c => c[2]), [93 * DAY, 93 * DAY, 93 * DAY]);
});
