const test = require('node:test');
const assert = require('node:assert/strict');
const { stockByType, readInputs } = require('../lib/stock');
const { createLedger } = require('../lib/ledger');
const { tmpDataDir } = require('../test-support/esi-fake');
const { buildInputs, EXPECTED, IVAN, GRANT, OUTSIDER, JITA, AMARR, SYNCED_AT } = require('../test-support/stock-fixture');

// planning/2026-12-17-stocked-items-refresh, M1: what the linked characters have at a destination and what is on
// its way (lib/stock.js). The fixture and its hand-worked answer are in test-support/stock-fixture.js.

const answer = (change = () => {}, over = {}) => {
	const inputs = buildInputs();
	change(inputs);
	return stockByType({ ...inputs, stationId: AMARR, sourceStationId: JITA, ...over });
};
const stockedIds = (out) => out.stocked.map(entry => entry.typeId);
const transitIds = (out) => out.inTransit.map(entry => entry.typeId);

test('the fixture: the whole answer, by hand', () => {
	const out = answer();
	assert.deepEqual(out, EXPECTED);
	assert.deepEqual(Object.keys(out), ['characters', 'stocked', 'inTransit']);
	assert.deepEqual(Object.keys(out.stocked[0]), ['typeId', 'name', 'listed', 'held', 'byCharacter']);
	assert.deepEqual(Object.keys(out.inTransit[0]), ['typeId', 'name', 'units', 'stages']);
	assert.deepEqual(Object.keys(out.inTransit[0].stages[0]), ['stage', 'units', 'contractId', 'since', 'characterId', 'characterName']);
});

test('an assembled ship, a fitted module, a stack in a container and a buy order are not stock', () => {
	const out = answer();
	assert.deepEqual(stockedIds(out), [35, 34, 47]);
	for (const typeId of [36, 37, 38, 48]) assert.ok(!stockedIds(out).includes(typeId), `type ${typeId}`);
});

test('a sell order at another station is not stock at this one, and the other station answers its own', () => {
	assert.equal(answer().stocked.find(entry => entry.typeId === 34).listed, 12);
	const other = answer(() => {}, { stationId: 60011866 });
	assert.deepEqual(other.stocked, [{ typeId: 34, name: 'Tritanium', listed: 100, held: 0, byCharacter: [{ characterId: GRANT, characterName: 'Grant Tester', listed: 100, held: 0 }] }]);
});

test('a type both held at the destination and in a courier is in both arrays', () => {
	const out = answer();
	assert.ok(stockedIds(out).includes(35) && transitIds(out).includes(35));
	assert.equal(out.stocked.find(entry => entry.typeId === 35).held, 10);
	assert.equal(out.inTransit.find(entry => entry.typeId === 35).units, 5);
});

test('a courier seen in both linked ledgers counts once', () => {
	const out = answer();
	assert.equal(out.inTransit.find(entry => entry.typeId === 35).stages.length, 1);
	// and the same when only the other ledger holds the items
	const flipped = answer(inputs => {
		inputs.contractItems[IVAN] = { 9001: inputs.contractItems[GRANT][9001] };
		delete inputs.contractItems[GRANT][9001];
	});
	assert.deepEqual(flipped, EXPECTED);
});

test('a courier counts only while outstanding or in progress, from the start station to the end station, from a linked issuer', () => {
	assert.deepEqual(transitIds(answer()).filter(id => id === 42 || id === 43), [], 'finished and deleted couriers');
	const outstanding = answer(inputs => { inputs.contracts[GRANT][0].status = 'outstanding'; });
	assert.equal(outstanding.inTransit.find(entry => entry.typeId === 35).stages[0].since, '2026-12-11T08:30:00Z', 'outstanding counts as well as in progress; date_accepted when there is one');
	const unaccepted = answer(inputs => { inputs.contracts[GRANT][0] = { ...inputs.contracts[GRANT][0], status: 'outstanding', date_accepted: null }; inputs.contracts[IVAN][0] = inputs.contracts[GRANT][0]; });
	assert.equal(unaccepted.inTransit.find(entry => entry.typeId === 35).stages[0].since, '2026-12-10T10:00:00Z');
	const elsewhere = answer(inputs => { inputs.contracts[GRANT][0] = { ...inputs.contracts[GRANT][0], end_location_id: 60011866 }; inputs.contracts[IVAN][0] = inputs.contracts[GRANT][0]; });
	assert.ok(!transitIds(elsewhere).includes(35), 'a courier to another station is not on its way here');
	const stranger = answer(inputs => { inputs.contracts[GRANT][0] = { ...inputs.contracts[GRANT][0], issuer_id: OUTSIDER }; inputs.contracts[IVAN][0] = inputs.contracts[GRANT][0]; });
	assert.ok(!transitIds(stranger).includes(35), 'a courier of someone unlinked is not ours');
});

test('an item the courier is asked to return (is_included false) is not in transit', () => {
	assert.ok(!transitIds(answer()).includes(41));
});

test('an outstanding exchange between two linked characters is in transit; a finished one, one to an unlinked character and one the other way round from an unlinked one are not', () => {
	const out = answer();
	assert.deepEqual(out.inTransit.find(entry => entry.typeId === 44).stages.map(stage => [stage.stage, stage.contractId, stage.characterId]), [['exchange', 9005, IVAN]]);
	for (const typeId of [45, 46]) assert.ok(!transitIds(out).includes(typeId), `type ${typeId}`);
	const incoming = answer(inputs => { inputs.contracts[GRANT][3] = { ...inputs.contracts[GRANT][3], issuer_id: OUTSIDER }; inputs.contracts[IVAN] = []; });
	assert.ok(!transitIds(incoming).includes(44), 'an unlinked issuer is not in the pool');
});

test('a type in a courier and an exchange has one entry whose units are the sum and whose stages run courier then exchange', () => {
	const griffin = answer().inTransit.find(entry => entry.typeId === 40);
	assert.equal(griffin.units, 10);
	assert.deepEqual(griffin.stages.map(stage => [stage.stage, stage.units]), [['courier', 8], ['exchange', 2]]);
});

test('a stack in a linked hangar at the start station is in transit as source-hangar, with no contract and no date; an assembled ship there is not', () => {
	const isogen = answer().inTransit.find(entry => entry.typeId === 39);
	assert.deepEqual(isogen.stages, [{ stage: 'source-hangar', units: 7, contractId: null, since: null, characterId: IVAN, characterName: 'Ivan Tester' }]);
	assert.ok(!transitIds(answer()).includes(36));
});

test('held counts only the station hangar: a stack of an assembled ship (is_singleton) or inside a container or ship is left out', () => {
	const out = answer(inputs => {
		inputs.snapshots[GRANT].assets.push({ is_singleton: false, item_id: 9, location_flag: 'Hangar', location_id: AMARR, location_type: 'station', quantity: 3, type_id: 34 });
	});
	assert.equal(out.stocked.find(entry => entry.typeId === 34).held, 8);
	// a missing is_singleton is not "false": the contract asks for === false
	const odd = answer(inputs => { delete inputs.snapshots[GRANT].assets[1].is_singleton; });
	assert.ok(!stockedIds(odd).includes(35));
});

test('a type whose name types.json lacks answers name null and sorts last; names sort alphabetically, equal names by type id', () => {
	const out = answer();
	assert.equal(out.stocked[out.stocked.length - 1].name, null);
	const tied = answer(inputs => {
		inputs.types[47] = { typeId: 47, name: 'Pyerite' };
		inputs.types[35].name = 'Pyerite';
	});
	assert.deepEqual(stockedIds(tied), [35, 47, 34], 'Pyerite twice (35 then 47), then Tritanium');
});

test('no character linked, or no snapshot and no contracts yet: empty arrays', () => {
	assert.deepEqual(stockByType({ stationId: AMARR, sourceStationId: JITA }), { characters: [], stocked: [], inTransit: [] });
	const bare = stockByType({ snapshots: { [IVAN]: null }, contracts: {}, contractItems: {}, characters: [{ characterId: IVAN, characterName: null, syncedAt: null, status: null }], types: {}, stationId: AMARR, sourceStationId: JITA });
	assert.deepEqual(bare, { characters: [{ characterId: IVAN, characterName: null, syncedAt: null, status: null }], stocked: [], inTransit: [] });
});

test('readInputs reads the newest snapshot, the contracts and their items, the names and the sync state off a real ledger', (t) => {
	const ledger = createLedger({ dataDir: tmpDataDir(t) });
	const inputs = buildInputs();
	for (const id of [IVAN, GRANT]) {
		ledger.writeSnapshot(id, inputs.snapshots[id]);
		ledger.mergeInto(id, 'contracts', inputs.contracts[id]);
		for (const [contractId, items] of Object.entries(inputs.contractItems[id])) ledger.writeContractItems(id, contractId, items);
	}
	ledger.mergeTypes(Object.values(inputs.types));
	const read = readInputs({
		ledger,
		records: [{ characterId: IVAN, name: 'Ivan Tester' }, { characterId: GRANT, name: 'Grant Tester' }],
		syncStatus: { characters: { [IVAN]: { syncedAt: SYNCED_AT, status: 'ok' }, [GRANT]: { syncedAt: SYNCED_AT, status: 'ok' } } },
		characterIds: [IVAN, GRANT]
	});
	assert.deepEqual(stockByType({ ...read, stationId: AMARR, sourceStationId: JITA }).stocked.map(entry => entry.typeId), [35, 34, 47]);
	assert.deepEqual(stockByType({ ...read, stationId: AMARR, sourceStationId: JITA }), EXPECTED);
});
