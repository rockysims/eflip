// stock-fixture.js: a hand-made synced state of two linked characters for the stock reader's tests
// (lib/stock.js, GET /api/stock). Shaped like what lib/ledger.js reads back: the newest snapshot, the contract
// rows and the items of each contract, per character. Nothing here comes from data/. It lives outside test/
// because a bare `node --test` runs every .js file under test/ as a test.
//
// The route is JITA -> AMARR; IVAN buys at Jita and hands over to GRANT, who sells at Amarr. Type names are
// in `types` for every type but 47.
//
// What counts, type by type (the expected answer is EXPECTED below):
//   34 Tritanium: GRANT lists 12 at AMARR (a sell order) and holds 3 in the AMARR hangar, IVAN holds 2 there:
//        listed 12, held 5, by character IVAN (0, 2) then GRANT (12, 3). GRANT's sell order of 100 at OTHER does not count.
//   35 Pyerite: GRANT holds 10 at AMARR (stocked), and 5 are in the in-progress courier 9001 (in transit): both arrays.
//   36 Impairor (a ship): an assembled one (is_singleton) in GRANT's AMARR hangar, and one in IVAN's JITA hangar: neither counts.
//   37 a fitted module: GRANT's, location_type 'item', flag HiSlot0, inside the ship: not stock.
//   38 a stack of 40 in a container in GRANT's AMARR hangar (location_type 'item', flag Unlocked): not stock under this rule.
//   39 Isogen: IVAN holds 7 in the JITA hangar: in transit as `source-hangar`.
//   40 Griffin: 8 in courier 9001 plus 2 in the outstanding exchange 9005 (IVAN to GRANT): 10 in transit, two stages.
//   41: 99 in courier 9001 with is_included false (an item the issuer asks for in return, not one sent): not counted.
//   42, 43: items of a finished courier 9002 and a deleted one 9003: nothing (the finished one is in the hangar by
//        the same sync, and the fixture's snapshot leaves them out to show the contract alone adds nothing).
//   44 Hobgoblin I: 20 in the outstanding exchange 9005: in transit.
//   45: items of a finished exchange 9006: nothing. 46: items of an outstanding exchange 9007 to OUTSIDER, who is not linked: nothing.
//   47 (no name in types.json): GRANT holds 4 at AMARR: stocked, name null, sorted last.
//   48: GRANT's buy order for 50 at AMARR: not stock.
// The courier 9001 is in the contracts of both characters (GRANT issued it, IVAN's sync saw it too) with its items
// stored once, in GRANT's: it counts once. 9001 was issued 2026-12-10T10:00:00Z and accepted 2026-12-11T08:30:00Z
// (`since` is the acceptance); 9005 was issued 2026-12-16T09:00:00Z.
//
// By name (Griffin, Hobgoblin I, Isogen, Pyerite; Pyerite, Tritanium, then the unnamed 47 last), EXPECTED is
// the answer for stationId AMARR and sourceStationId JITA.
const IVAN = 90000001;
const GRANT = 90000002;
const OUTSIDER = 90000999;
const JITA = 60003760;
const AMARR = 60008494;
const OTHER = 60011866;
const SYNCED_AT = '2026-12-17T14:05:00.000Z';

const sellOrder = (id, type, location, remain, over = {}) => ({
	duration: 90, is_buy_order: false, is_corporation: false, issued: '2026-12-15T10:00:00Z', location_id: location,
	order_id: id, price: 1000, range: 'region', region_id: 10000043, type_id: type, volume_remain: remain, volume_total: remain, ...over
});
const stack = (id, type, location, quantity, over = {}) => ({
	is_singleton: false, item_id: id, location_flag: 'Hangar', location_id: location, location_type: 'station', quantity, type_id: type, ...over
});
const contract = (id, over = {}) => ({
	acceptor_id: 0, assignee_id: GRANT, availability: 'personal', collateral: 0, contract_id: id, date_accepted: null,
	date_expired: '2026-12-31T10:00:00Z', date_issued: '2026-12-10T10:00:00Z', days_to_complete: 0,
	end_location_id: JITA, for_corporation: false, issuer_corporation_id: 1000115, issuer_id: IVAN, price: 0, reward: 0,
	start_location_id: JITA, status: 'outstanding', title: '', type: 'item_exchange', volume: 1, ...over
});
const courier = (id, over = {}) => contract(id, { issuer_id: GRANT, assignee_id: 2113586354, start_location_id: JITA, end_location_id: AMARR, type: 'courier', collateral: 1000000, reward: 100000, days_to_complete: 3, ...over });
const item = (record, type, quantity, over = {}) => ({ is_included: true, is_singleton: false, quantity, record_id: record, type_id: type, ...over });

const buildInputs = () => {
	const courier9001 = courier(9001, { status: 'in_progress', acceptor_id: 2113586354, date_accepted: '2026-12-11T08:30:00Z' });
	const items9001 = [item(1, 35, 5), item(2, 40, 8), item(3, 41, 99, { is_included: false })];
	const exchange9005 = contract(9005, { date_issued: '2026-12-16T09:00:00Z' });
	const grantContracts = [
		courier9001,
		courier(9002, { status: 'finished', acceptor_id: 2113586354, date_accepted: '2026-12-02T08:00:00Z' }),
		courier(9003, { status: 'deleted' }),
		exchange9005,
		contract(9006, { status: 'finished', acceptor_id: GRANT, date_accepted: '2026-12-03T08:00:00Z' }),
		contract(9007, { assignee_id: OUTSIDER })
	];
	return {
		snapshots: {
			[IVAN]: {
				syncedAt: SYNCED_AT,
				orders: [],
				assets: [
					stack(501, 34, AMARR, 2),
					stack(502, 39, JITA, 7),
					stack(503, 36, JITA, 1, { is_singleton: true })
				],
				balance: 1000000
			},
			[GRANT]: {
				syncedAt: SYNCED_AT,
				orders: [
					sellOrder(8001, 34, AMARR, 12),
					sellOrder(8002, 34, OTHER, 100),
					sellOrder(8003, 48, AMARR, 50, { is_buy_order: true })
				],
				assets: [
					stack(601, 34, AMARR, 3),
					stack(602, 35, AMARR, 10),
					stack(603, 36, AMARR, 1, { is_singleton: true }),
					stack(604, 37, 603, 1, { is_singleton: true, location_type: 'item', location_flag: 'HiSlot0' }),
					stack(605, 38, 700000000001, 40, { location_type: 'item', location_flag: 'Unlocked' }),
					stack(606, 47, AMARR, 4)
				],
				balance: 2000000
			}
		},
		contracts: {
			[IVAN]: [courier9001, exchange9005],
			[GRANT]: grantContracts
		},
		contractItems: {
			[IVAN]: {},
			[GRANT]: {
				9001: items9001,
				9002: [item(1, 42, 6)],
				9003: [item(1, 43, 6)],
				9005: [item(1, 44, 20), item(2, 40, 2)],
				9006: [item(1, 45, 3)],
				9007: [item(1, 46, 9)]
			}
		},
		characters: [
			{ characterId: IVAN, characterName: 'Ivan Tester', syncedAt: SYNCED_AT, status: 'ok' },
			{ characterId: GRANT, characterName: 'Grant Tester', syncedAt: SYNCED_AT, status: 'ok' }
		],
		types: {
			34: { typeId: 34, name: 'Tritanium' },
			35: { typeId: 35, name: 'Pyerite' },
			36: { typeId: 36, name: 'Impairor' },
			37: { typeId: 37, name: 'Small Armor Repairer I' },
			38: { typeId: 38, name: 'Kernite' },
			39: { typeId: 39, name: 'Isogen' },
			40: { typeId: 40, name: 'Griffin' },
			41: { typeId: 41, name: 'Merlin' },
			42: { typeId: 42, name: 'Rifter' },
			43: { typeId: 43, name: 'Slasher' },
			44: { typeId: 44, name: 'Hobgoblin I' },
			45: { typeId: 45, name: 'Bantam' },
			46: { typeId: 46, name: 'Navitas' },
			48: { typeId: 48, name: 'Veldspar' }
		}
	};
};

const share = (characterId, characterName, listed, held) => ({ characterId, characterName, listed, held });
const EXPECTED = {
	characters: [
		{ characterId: IVAN, characterName: 'Ivan Tester', syncedAt: SYNCED_AT, status: 'ok' },
		{ characterId: GRANT, characterName: 'Grant Tester', syncedAt: SYNCED_AT, status: 'ok' }
	],
	stocked: [
		{ typeId: 35, name: 'Pyerite', listed: 0, held: 10, byCharacter: [share(GRANT, 'Grant Tester', 0, 10)] },
		{ typeId: 34, name: 'Tritanium', listed: 12, held: 5, byCharacter: [share(IVAN, 'Ivan Tester', 0, 2), share(GRANT, 'Grant Tester', 12, 3)] },
		{ typeId: 47, name: null, listed: 0, held: 4, byCharacter: [share(GRANT, 'Grant Tester', 0, 4)] }
	],
	inTransit: [
		{
			typeId: 40, name: 'Griffin', units: 10, stages: [
				{ stage: 'courier', units: 8, contractId: 9001, since: '2026-12-11T08:30:00Z', characterId: GRANT, characterName: 'Grant Tester' },
				{ stage: 'exchange', units: 2, contractId: 9005, since: '2026-12-16T09:00:00Z', characterId: IVAN, characterName: 'Ivan Tester' }
			]
		},
		{
			typeId: 44, name: 'Hobgoblin I', units: 20, stages: [
				{ stage: 'exchange', units: 20, contractId: 9005, since: '2026-12-16T09:00:00Z', characterId: IVAN, characterName: 'Ivan Tester' }
			]
		},
		{
			typeId: 39, name: 'Isogen', units: 7, stages: [
				{ stage: 'source-hangar', units: 7, contractId: null, since: null, characterId: IVAN, characterName: 'Ivan Tester' }
			]
		},
		{
			typeId: 35, name: 'Pyerite', units: 5, stages: [
				{ stage: 'courier', units: 5, contractId: 9001, since: '2026-12-11T08:30:00Z', characterId: GRANT, characterName: 'Grant Tester' }
			]
		}
	]
};

module.exports = { buildInputs, EXPECTED, IVAN, GRANT, OUTSIDER, JITA, AMARR, OTHER, SYNCED_AT };
