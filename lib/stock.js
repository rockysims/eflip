// stock.js: what the linked characters have at a destination station and what is on its way there, for the
// export page's "stocked items" Refresh (planning/2026-12-17-stocked-items-refresh, M1). A fact about our own
// goods, not an estimate: it reads the synced ledgers (the newest snapshot and the contracts with their items
// of every linked character) and calls no ESI.
//
// An item moves from Ivan's hangar at the start station, through the escrow of an item exchange to the seller,
// through the plastic wrap of a courier, to the hangar and then the sell orders at the end station. Every
// stage but "sold" is in the synced data, and this module names the stages that are not yet "at the end station":
//   - stocked: at `stationId`, a linked character's open sell orders (`listed`, the summed volume_remain) and the
//     stacks in the station hangar (`held`: assets with location_type 'station', that station, flag 'Hangar' and
//     is_singleton false, so an assembled ship is no stock, and neither is a fitted module nor anything inside a
//     container, whose location_type is 'item').
//   - in transit, `courier`: the included items of a courier from `sourceStationId` to `stationId`, issued by a
//     linked character, still outstanding or in progress (a finished one is in the hangar by the same sync; a
//     deleted, expired or failed one is nothing).
//   - in transit, `exchange`: the included items of an outstanding item exchange whose issuer and assignee are
//     both linked (the hand-off, planning/2026-11-30-item-exchange-seller-change: in neither character's assets
//     while it is open); one to someone outside the pool has left it and counts for nothing.
//   - in transit, `source-hangar`: the held rule at `sourceStationId` (bought, not yet handed over or wrapped).
// A contract that both linked characters' ledgers hold counts once, by contract id. Buy orders are never stock.
// Names come from the ledger's types.json, null for a type it lacks (the page names those itself).

const COURIER_STATUSES = new Set(['outstanding', 'in_progress']);
const STAGES = ['courier', 'exchange', 'source-hangar'];

const isoOrNull = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);
const num = (value) => (Number.isFinite(value) ? value : 0);

// Reads what `stockByType` needs for every id of `characterIds`: the newest snapshot (null when none), the contract
// rows and the items of those contracts, plus the characters' names and sync state. `ledger` is lib/ledger.js
// createLedger; `records` the token store's character records ({characterId, name}); `syncStatus` the answer of
// sync.status() ({characters: {<id>: {syncedAt, status}}}).
const readInputs = ({ ledger, records = [], syncStatus = null, characterIds }) => {
	const snapshots = {};
	const contracts = {};
	const contractItems = {};
	for (const id of characterIds) {
		snapshots[id] = ledger.latestSnapshot(id);
		contracts[id] = ledger.readRows(id, 'contracts');
		contractItems[id] = ledger.readContractItems(id);
	}
	const names = {};
	for (const record of records) {
		if (record && typeof record.name === 'string' && record.name !== '') names[record.characterId] = record.name;
	}
	const states = (syncStatus && syncStatus.characters) || {};
	const characters = characterIds.map(id => {
		const state = states[id] || {};
		return { characterId: id, characterName: names[id] || null, syncedAt: state.syncedAt || null, status: state.status || null };
	});
	return { snapshots, contracts, contractItems, characters, types: ledger.readTypes() };
};

// The answer's arrays are sorted by name, a null name last, then by type id.
const byNameThenId = (a, b) => {
	if ((a.name === null) !== (b.name === null)) return a.name === null ? 1 : -1;
	if (a.name !== null && a.name !== b.name) return a.name < b.name ? -1 : 1;
	return a.typeId - b.typeId;
};

// Summed `quantity` per type of one snapshot's hangar stacks at `stationId`.
const heldAt = (snapshot, stationId) => {
	const held = new Map();
	for (const row of (snapshot && snapshot.assets) || []) {
		if (row.location_type !== 'station' || row.location_id !== stationId || row.location_flag !== 'Hangar' || row.is_singleton !== false) continue;
		held.set(row.type_id, (held.get(row.type_id) || 0) + num(row.quantity));
	}
	return held;
};

// {characters, stocked, inTransit} (the shapes of GET /api/stock) from the inputs `readInputs` reads:
// `snapshots` {<id>: {orders, assets} | null}, `contracts` {<id>: [contract]}, `contractItems` {<id>: {<contractId>:
// [{type_id, quantity, is_included}]}}, `characters` [{characterId, characterName, syncedAt, status}] (every
// linked character; the pool), `types` {<typeId>: {name}}.
//   stocked:   [{typeId, name, listed, held, byCharacter: [{characterId, characterName, listed, held}]}]
//   inTransit: [{typeId, name, units, stages: [{stage, units, contractId, since, characterId, characterName}]}]
// A type appears in `stocked` when its listed + held is above 0, in `inTransit` when it has a stage with units;
// both when both. `byCharacter` runs by character id; `stages` by stage (courier, exchange, source-hangar), then
// contract id, then character id.
const stockByType = ({ snapshots = {}, contracts = {}, contractItems = {}, characters = [], types = {}, stationId, sourceStationId }) => {
	const pool = new Map(characters.map(c => [c.characterId, c]));
	const ids = [...pool.keys()].sort((a, b) => a - b);
	const nameOf = (typeId) => {
		const record = types[typeId];
		return record && typeof record.name === 'string' && record.name !== '' ? record.name : null;
	};
	const characterName = (id) => (pool.has(id) ? pool.get(id).characterName : null);

	// stocked
	const stocked = new Map();
	const stockedEntry = (typeId) => {
		if (!stocked.has(typeId)) stocked.set(typeId, { typeId, name: nameOf(typeId), listed: 0, held: 0, byCharacter: [] });
		return stocked.get(typeId);
	};
	for (const id of ids) {
		const snapshot = snapshots[id] || null;
		const perType = new Map();
		const part = (typeId) => {
			if (!perType.has(typeId)) perType.set(typeId, { characterId: id, characterName: characterName(id), listed: 0, held: 0 });
			return perType.get(typeId);
		};
		for (const row of (snapshot && snapshot.orders) || []) {
			if (row.is_buy_order || row.location_id !== stationId) continue;
			part(row.type_id).listed += num(row.volume_remain);
		}
		for (const [typeId, quantity] of heldAt(snapshot, stationId)) part(typeId).held += quantity;
		for (const [typeId, share] of perType) {
			if (share.listed + share.held <= 0) continue;
			const entry = stockedEntry(typeId);
			entry.listed += share.listed;
			entry.held += share.held;
			entry.byCharacter.push(share);
		}
	}

	// in transit
	const transit = new Map();
	const addStage = (typeId, stage) => {
		if (stage.units <= 0) return;
		if (!transit.has(typeId)) transit.set(typeId, { typeId, name: nameOf(typeId), units: 0, stages: [] });
		const entry = transit.get(typeId);
		entry.units += stage.units;
		entry.stages.push(stage);
	};
	const seen = new Set();
	for (const id of ids) {
		for (const contract of contracts[id] || []) {
			if (seen.has(contract.contract_id)) continue;
			let stage = null;
			if (contract.type === 'courier' && COURIER_STATUSES.has(contract.status)
				&& contract.start_location_id === sourceStationId && contract.end_location_id === stationId && pool.has(contract.issuer_id)) {
				stage = { stage: 'courier', since: isoOrNull(contract.date_accepted) || isoOrNull(contract.date_issued) };
			} else if (contract.type === 'item_exchange' && contract.status === 'outstanding' && pool.has(contract.issuer_id) && pool.has(contract.assignee_id)) {
				stage = { stage: 'exchange', since: isoOrNull(contract.date_issued) };
			}
			if (stage === null) continue;
			seen.add(contract.contract_id);
			// the items were stored with whichever linked ledger synced them first
			let items = [];
			for (const other of ids) {
				const found = (contractItems[other] || {})[String(contract.contract_id)];
				if (Array.isArray(found) && found.length > 0) {
					items = found;
					break;
				}
			}
			const perType = new Map();
			for (const item of items) {
				if (item.is_included === false) continue;
				perType.set(item.type_id, (perType.get(item.type_id) || 0) + num(item.quantity));
			}
			for (const [typeId, units] of perType) {
				addStage(typeId, { stage: stage.stage, units, contractId: contract.contract_id, since: stage.since, characterId: contract.issuer_id, characterName: characterName(contract.issuer_id) });
			}
		}
	}
	for (const id of ids) {
		for (const [typeId, units] of heldAt(snapshots[id] || null, sourceStationId)) {
			addStage(typeId, { stage: 'source-hangar', units, contractId: null, since: null, characterId: id, characterName: characterName(id) });
		}
	}
	for (const entry of transit.values()) {
		entry.stages.sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage)
			|| (a.contractId || 0) - (b.contractId || 0) || a.characterId - b.characterId);
	}

	return {
		characters: characters.map(c => ({ characterId: c.characterId, characterName: c.characterName, syncedAt: c.syncedAt, status: c.status })),
		stocked: [...stocked.values()].sort(byNameThenId),
		inTransit: [...transit.values()].sort(byNameThenId)
	};
};

module.exports = { stockByType, readInputs, heldAt, byNameThenId, COURIER_STATUSES, STAGES };
