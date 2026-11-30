const test = require('node:test');
const assert = require('node:assert/strict');
const { feeRatesAt, readInputs, lastSeller } = require('../lib/fee-rates');
const estimate = require('../public/estimate.js');
const { buildLedgers, IVAN, GRANT, OUTSIDER, JITA, AMARR, OTHER, NOW_MS } = require('../test-support/sold-before-fixture');

// planning/2026-11-29-export-filtering-strategy, M1, and planning/2026-11-30-item-exchange-seller-change, M3: the
// sales tax and listing fee the estimate charges, read from the ledgers, one answer per linked character, each from
// that character's ledger alone (lib/fee-rates.js). The fixture is the "sold before" one: GRANT's last sale at AMARR
// is on 2026-11-19T10:00:00Z and every sale pays 7.5 % tax; IVAN's last is on 2026-11-18T10:00:00Z. Nothing in it pays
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

const sellerOf = (out, id) => out.sellers.find(seller => seller.characterId === id);

test('every linked character gets its own entry, newest last sale at the station first; the suggested one is the last to sell there', () => {
	assert.deepEqual(ratesAt(), {
		sellers: [
			{ characterId: GRANT, characterName: 'Grant', lastSoldAt: '2026-11-19T10:00:00Z', salesTax: { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' }, listingFee: DEFAULT_SIDE(0.024) },
			{ characterId: IVAN, characterName: 'Ivan', lastSoldAt: '2026-11-18T10:00:00Z', salesTax: { rate: 0.075, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-18T10:00:00Z' }, listingFee: DEFAULT_SIDE(0.024) }
		],
		suggestedId: GRANT
	});
});

test('the defaults are the estimate\'s named constants, and SELL_TAX is their sum', () => {
	assert.equal(estimate.SALES_TAX_DEFAULT, 0.08);
	assert.equal(estimate.BROKER_FEE_DEFAULT, 0.024);
	assert.equal(estimate.defaultConfig.SELL_TAX, estimate.SALES_TAX_DEFAULT + estimate.BROKER_FEE_DEFAULT);
	// a ledger with nothing paired in it (a character linked a moment ago) gets both
	const out = ratesAt({ ledgers: { [IVAN]: {} }, snapshots: {} });
	assert.equal(out.sellers[0].salesTax.rate, estimate.SALES_TAX_DEFAULT);
	assert.equal(out.sellers[0].listingFee.rate, estimate.BROKER_FEE_DEFAULT);
});

test('two sellers with different paired rows each get their own rates: never one\'s tax with the other\'s listing fee', () => {
	const { ledgers, snapshots } = buildLedgers();
	// Ivan sells at AMARR at 3.75 % after Grant's last sale and has never paid a listing fee; Grant's newest sale still
	// paid 7.5 %, and he listed an order at 1.75 % (a 525000 fee on 20 x 1.5M)
	addSale(ledgers, IVAN, { date: '2026-11-19T12:00:00Z', rate: 0.0375 });
	addListing(ledgers, snapshots, GRANT, { orderId: 8102, date: '2026-11-15T09:00:00Z', price: 1500000, total: 20, fee: 525000 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(sellerOf(out, IVAN).salesTax, { rate: 0.0375, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-19T12:00:00Z' });
	assert.deepEqual(sellerOf(out, IVAN).listingFee, DEFAULT_SIDE(0.024), 'Grant\'s listing fee is not Ivan\'s');
	assert.deepEqual(sellerOf(out, GRANT).salesTax, { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' });
	assert.deepEqual(sellerOf(out, GRANT).listingFee, { rate: 0.0175, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-15T09:00:00Z' });
	// and the other way round: a listing fee only Ivan paid
	const { ledgers: l2, snapshots: s2 } = buildLedgers();
	addListing(l2, s2, IVAN, { orderId: 8103, date: '2026-11-15T09:00:00Z', price: 1000000, total: 10, fee: 100000 });
	const out2 = feeRatesAt({ ledgers: l2, snapshots: s2, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(sellerOf(out2, IVAN).listingFee, { rate: 0.01, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-15T09:00:00Z' });
	assert.deepEqual(sellerOf(out2, GRANT).listingFee, DEFAULT_SIDE(0.024), 'Grant sold last at AMARR and paid no listing fee in his ledger; Ivan\'s is not borrowed');
	for (const seller of [...out.sellers, ...out2.sellers]) {
		for (const side of [seller.salesTax, seller.listingFee]) assert.ok(side.characterId === null || side.characterId === seller.characterId, 'a side is the seller\'s own row or the default');
	}
});

test('a seller whose ledger has no paired sale or listing gets the defaults, source \'default\', and is listed last with no last sale', () => {
	const { ledgers, snapshots } = buildLedgers();
	const MAX = 90000003;
	ledgers[MAX] = { transactions: [], journal: [], ordersHistory: [], contracts: [], contractItems: {} };
	snapshots[MAX] = [];
	const out = feeRatesAt({ ledgers, snapshots, names: { ...NAMES, [MAX]: 'Max' }, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(out.sellers.map(seller => seller.characterId), [GRANT, IVAN, MAX]);
	assert.deepEqual(sellerOf(out, MAX), { characterId: MAX, characterName: 'Max', lastSoldAt: null, salesTax: DEFAULT_SIDE(0.08), listingFee: DEFAULT_SIDE(0.024) });
	assert.equal(sellerOf(out, MAX).salesTax.source, 'default');
	assert.equal(sellerOf(out, MAX).listingFee.source, 'default');
	assert.equal(out.suggestedId, GRANT, 'a seller who never sold here is not the suggestion');
});

test('suggestedId is the last seller at the station, and null when nobody sold there', () => {
	const { ledgers, snapshots } = buildLedgers();
	// Ivan sells at AMARR after Grant's last sale, at 3.75 %: he is the last seller and his own rate is his, whatever Grant's newest pair is
	addSale(ledgers, IVAN, { date: '2026-11-19T12:00:00Z', rate: 0.0375 });
	let out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(out.suggestedId, IVAN);
	assert.deepEqual(out.sellers.map(seller => [seller.characterId, seller.lastSoldAt]), [[IVAN, '2026-11-19T12:00:00Z'], [GRANT, '2026-11-19T10:00:00Z']]);
	assert.deepEqual(sellerOf(out, IVAN).salesTax, { rate: 0.0375, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-19T12:00:00Z' });
	// Grant's sale at AMARR a moment later is the newest again, and Ivan's rate stays his
	addSale(ledgers, GRANT, { date: '2026-11-19T13:00:00Z', rate: 0.021 });
	out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(out.suggestedId, GRANT);
	assert.deepEqual(out.sellers.map(seller => seller.characterId), [GRANT, IVAN]);
	assert.equal(sellerOf(out, GRANT).salesTax.rate, 0.021);
	assert.equal(sellerOf(out, IVAN).salesTax.rate, 0.0375);
	// nobody sold at the source: nobody is suggested, no one has a last sale, and the order falls back to the name
	out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: JITA, now: NOW_MS });
	assert.equal(out.suggestedId, null);
	assert.deepEqual(out.sellers.map(seller => [seller.characterName, seller.lastSoldAt]), [['Grant', null], ['Ivan', null]]);
});

test('sort: newest last sale first, a seller with none last; ties by name, then by character id', () => {
	const { ledgers, snapshots } = buildLedgers();
	const [A, B, C, D] = [90000010, 90000011, 90000012, 90000013];
	const names = { ...NAMES, [A]: 'Zed', [B]: 'Amy', [C]: 'Amy', [D]: 'Aaron' };
	for (const id of [A, B, C, D]) {
		ledgers[id] = { transactions: [], journal: [], ordersHistory: [], contracts: [], contractItems: {} };
		snapshots[id] = [];
	}
	for (const id of [A, B, C]) addSale(ledgers, id, { date: '2026-11-19T11:00:00Z', rate: 0.05 });
	const out = feeRatesAt({ ledgers, snapshots, names, stationId: AMARR, now: NOW_MS });
	// B and C and A sold at the same second (newest), then Grant (10:00 on 11-19), Ivan (11-18), then D with no sale at AMARR
	assert.deepEqual(out.sellers.map(seller => seller.characterId), [B, C, A, GRANT, IVAN, D]);
	// a seller without a name on file sorts by the "character <id>" the page shows
	const unnamed = feeRatesAt({ ledgers, snapshots, names: {}, stationId: JITA, now: NOW_MS });
	assert.deepEqual(unnamed.sellers.map(seller => seller.characterId), [IVAN, GRANT, A, B, C, D], 'nobody sold at JITA, so by "character <id>"');
});

test('the most recent rate, never an average: an older, different rate of the same character does not count', () => {
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, GRANT, { date: '2026-11-20T09:00:00Z', rate: 0.0375 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(sellerOf(out, GRANT).salesTax.rate, 0.0375, 'Grant\'s earlier sales paid 7.5 %');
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
	// the same rules give each seller's lastSoldAt: Ivan's is his 11-18 sale, not the pool trade of 11-12 or the corporation's of 11-13
	assert.equal(sellerOf(ratesAt(), IVAN).lastSoldAt, '2026-11-18T10:00:00Z');
});

test('a tax rate is not a station\'s: a sale at another station gives the tax but no last sale at the destination', () => {
	const out = ratesAt({ stationId: JITA });
	assert.equal(out.suggestedId, null);
	assert.deepEqual(sellerOf(out, GRANT).salesTax, { rate: 0.075, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-19T10:00:00Z' });
	assert.deepEqual(sellerOf(out, GRANT).listingFee, DEFAULT_SIDE(0.024));
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, IVAN, { date: '2026-11-19T15:00:00Z', rate: 0.0375, station: OTHER });
	const atAmarr = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.equal(atAmarr.suggestedId, GRANT, 'Grant sold at AMARR last');
	assert.equal(sellerOf(atAmarr, IVAN).lastSoldAt, '2026-11-18T10:00:00Z');
	assert.deepEqual(sellerOf(atAmarr, IVAN).salesTax, { rate: 0.0375, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-19T15:00:00Z' });
});

test('no ledgers, or nothing paired in the last 90 days: no sellers, or sellers with both defaults', () => {
	const none = { sellers: [], suggestedId: null };
	assert.deepEqual(feeRatesAt({ ledgers: {}, stationId: AMARR, now: NOW_MS }), none);
	assert.deepEqual(feeRatesAt({ stationId: AMARR, now: NOW_MS }), none);
	const bare = (id, name) => ({ characterId: id, characterName: name, lastSoldAt: null, salesTax: DEFAULT_SIDE(0.08), listingFee: DEFAULT_SIDE(0.024) });
	assert.deepEqual(ratesAt({ ledgers: { [IVAN]: {}, [GRANT]: { transactions: [], journal: [] } } }), { sellers: [bare(GRANT, 'Grant'), bare(IVAN, 'Ivan')], suggestedId: null });
	// the whole ledger is older than the window
	assert.deepEqual(ratesAt({ now: NOW_MS + 100 * DAY }), { sellers: [bare(GRANT, 'Grant'), bare(IVAN, 'Ivan')], suggestedId: null });
	// ...and 89 days after Grant's last pair it still counts
	const late = ratesAt({ now: Date.parse('2026-11-19T10:00:00Z') + 89 * DAY });
	assert.equal(sellerOf(late, GRANT).salesTax.source, 'ledger');
	assert.equal(sellerOf(late, GRANT).lastSoldAt, '2026-11-19T10:00:00Z');
});

test('the listing fee: the newest sell order at the station, its first fee over its price at listing x volume_total', () => {
	const { ledgers, snapshots } = buildLedgers();
	addListing(ledgers, snapshots, GRANT, { orderId: 8101, date: '2026-11-10T09:00:00Z', price: 2000000, total: 10, fee: 480000 });
	addListing(ledgers, snapshots, GRANT, { orderId: 8102, date: '2026-11-15T09:00:00Z', price: 1500000, total: 20, fee: 525000 });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(sellerOf(out, GRANT).listingFee, { rate: 0.0175, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-15T09:00:00Z' });
	assert.equal(sellerOf(out, GRANT).salesTax.characterId, GRANT);
});

test('an approximate listing rate says so: the placement\'s own fee row is missing, so the order\'s current price stands in', () => {
	const { ledgers, snapshots } = buildLedgers();
	const order = { duration: 90, is_corporation: false, issued: '2026-11-14T09:00:00Z', location_id: AMARR, order_id: 8110, price: 300000, range: 'region', region_id: 10000043, type_id: 34, volume_remain: 10, volume_total: 10 };
	snapshots[GRANT].push({ syncedAt: '2026-11-14T10:00:00.000Z', orders: [order], assets: [], balance: 0 });
	snapshots[GRANT].push({ syncedAt: '2026-11-15T10:00:00.000Z', orders: [{ ...order, issued: '2026-11-15T09:00:00Z', price: 280000 }], assets: [], balance: 0 });
	ledgers[GRANT].journal.push({ id: ++nextId, amount: -56000, balance: 0, date: '2026-11-15T09:00:00Z', description: 'Broker fee', first_party_id: GRANT, second_party_id: 1000035, ref_type: 'brokers_fee', reason: '' });
	const out = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(sellerOf(out, GRANT).listingFee, { rate: 0.02, source: 'ledger', characterId: GRANT, characterName: 'Grant', at: '2026-11-15T09:00:00Z', approx: true });
	assert.equal('approx' in sellerOf(out, GRANT).salesTax, false);
});

test('a listing fee is read at the destination only', () => {
	const { ledgers, snapshots } = buildLedgers();
	const NOWHERE = 60011893; // a station nobody sold at
	addListing(ledgers, snapshots, IVAN, { orderId: 8105, date: '2026-11-16T09:00:00Z', price: 1000000, total: 10, fee: 150000, station: NOWHERE });
	const atAmarr = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: AMARR, now: NOW_MS });
	assert.deepEqual(sellerOf(atAmarr, IVAN).listingFee, DEFAULT_SIDE(0.024));
	// at the station the order was listed at, the listing is Ivan's own and his tax is his, never Grant's: nobody sold there, so nobody is suggested
	const atNowhere = feeRatesAt({ ledgers, snapshots, names: NAMES, stationId: NOWHERE, now: NOW_MS });
	assert.equal(atNowhere.suggestedId, null);
	assert.deepEqual(sellerOf(atNowhere, IVAN).salesTax, { rate: 0.075, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-18T10:00:00Z' });
	assert.deepEqual(sellerOf(atNowhere, IVAN).listingFee, { rate: 0.015, source: 'ledger', characterId: IVAN, characterName: 'Ivan', at: '2026-11-16T09:00:00Z' });
	assert.deepEqual(sellerOf(atNowhere, GRANT).listingFee, DEFAULT_SIDE(0.024));
});

test('a character with no name on file is named null; the rates are rounded to six decimals', () => {
	const { ledgers, snapshots } = buildLedgers();
	addSale(ledgers, GRANT, { date: '2026-11-20T09:00:00Z', rate: 1 / 27, price: 3000000 });
	const out = feeRatesAt({ ledgers, snapshots, stationId: AMARR, now: NOW_MS });
	assert.equal(sellerOf(out, GRANT).characterName, null);
	assert.equal(sellerOf(out, GRANT).salesTax.characterName, null);
	assert.equal(sellerOf(out, GRANT).salesTax.rate, 0.037037);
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
