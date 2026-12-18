const test = require('node:test');
const assert = require('node:assert/strict');
const ep = require('../public/export-persist.js');

// The stocked items list: Rocky's lines, and the block Refresh generates (planning/2026-12-17-stocked-items-refresh/notes.md §7).

const NOW = Date.parse('2026-12-17T14:05:30Z');
const CHARACTERS = [
	{ characterName: 'Grant Isk', syncedAt: '2026-12-17T14:05:00Z' },
	{ characterName: 'Ivan', syncedAt: '2026-12-17T14:05:10Z' }
];
const ANSWER = {
	stationId: 60008494, sourceStationId: 60003760,
	stocked: [
		{ typeId: 1, name: 'Griffin', listed: 12, held: 3, byCharacter: [{ characterId: 9, characterName: 'Grant Isk', listed: 12, held: 3 }] },
		{ typeId: 2, name: 'Ladar Sensor Cluster', listed: 0, held: 2, byCharacter: [{ characterId: 9, characterName: 'Grant Isk', listed: 0, held: 2 }] },
		{ typeId: 4, name: null, listed: 1, held: 0, byCharacter: [{ characterId: 9, characterName: 'Grant Isk', listed: 1, held: 0 }] }
	],
	inTransit: [
		{ typeId: 2, name: 'Ladar Sensor Cluster', units: 10, stages: [{ stage: 'source-hangar', units: 10, contractId: null, since: null, characterId: 8, characterName: 'Ivan' }] },
		{ typeId: 3, name: 'Small Pulse Laser Battery', units: 5, stages: [{ stage: 'courier', units: 5, contractId: 238064411, since: '2026-12-11T10:00:00Z', characterId: 9, characterName: 'Grant Isk' }] },
		{ typeId: 5, name: 'Warp Scrambler', units: 1, stages: [{ stage: 'exchange', units: 1, contractId: 77, since: '2026-12-16T01:00:00Z', characterId: 8, characterName: 'Ivan' }] }
	]
};
const OPTIONS = { stationNames: { 60003760: 'Jita' }, names: { 4: 'Resolved Name' } };

test('stockedNameOf: the name before the first " //", null for blank and comment lines', () => {
	assert.equal(ep.stockedNameOf('Griffin'), 'Griffin');
	assert.equal(ep.stockedNameOf('  Griffin  '), 'Griffin');
	assert.equal(ep.stockedNameOf('Griffin // 12 listed, 3 held (Grant Isk)'), 'Griffin');
	assert.equal(ep.stockedNameOf('Griffin//x'), 'Griffin//x', 'only a space before // starts a comment');
	assert.equal(ep.stockedNameOf(''), null);
	assert.equal(ep.stockedNameOf('   '), null);
	assert.equal(ep.stockedNameOf('// a comment'), null);
	assert.equal(ep.stockedNameOf('  // --- from the linked characters, refreshed x ---'), null);
});

test('splitStockedText: no marker is all own; the markers split own, generated and previous', () => {
	assert.deepEqual(ep.splitStockedText('A\nB'), { own: ['A', 'B'], generated: [], previous: [] });
	const text = ['A', '// mine', `${ep.STOCKED_MARKER_PREFIX} 2026-12-17 14:05 UTC ---`, 'G1', 'G2', `${ep.STOCKED_PREVIOUS_PREFIX} 2026-12-16 09:12 UTC ---`, '// P1'].join('\n');
	assert.deepEqual(ep.splitStockedText(text), { own: ['A', '// mine'], generated: ['G1', 'G2'], previous: ['// P1'] });
	assert.deepEqual(ep.splitStockedText(`${ep.STOCKED_MARKER_PREFIX} x ---\nG`), { own: [], generated: ['G'], previous: [] });
});

test('stockedLinesFrom: one line per type, both parts merged, words for each stage, a nameless type a comment', () => {
	assert.deepEqual(ep.stockedLinesFrom(ANSWER, OPTIONS), [
		'Griffin // 12 listed, 3 held (Grant Isk)',
		'Ladar Sensor Cluster // 2 held (Grant Isk); in transit: 10, Ivan\'s hangar at Jita',
		'Resolved Name // 1 listed (Grant Isk)',
		'Small Pulse Laser Battery // in transit: 5, courier 238064411 since 2026-12-11',
		'Warp Scrambler // in transit: 1, exchange 77 since 2026-12-16'
	]);
	assert.equal(ep.stockedLinesFrom(ANSWER)[2], '// type 4 // 1 listed (Grant Isk)');
	assert.deepEqual(ep.stockedLinesFrom({ stocked: [], inTransit: [] }), []);
	for (const line of ep.stockedLinesFrom(ANSWER, OPTIONS)) assert.notEqual(ep.stockedNameOf(line), null);
});

test('mergeStockedText: the exact text of notes.md section 7, own lines kept, one previous block', () => {
	const own = 'Blood Brass Tag\n// my own notes stay here';
	const first = ep.mergeStockedText(own, ['Griffin // 12 listed (Grant Isk)'], { nowMs: Date.parse('2026-12-16T09:12:00Z'), characters: [{ characterName: 'Grant Isk', syncedAt: '2026-12-16T09:12:00Z' }] });
	assert.equal(first, [
		'Blood Brass Tag',
		'// my own notes stay here',
		'// --- from the linked characters, refreshed 2026-12-16 09:12 UTC (Grant Isk synced 09:12) ---',
		'Griffin // 12 listed (Grant Isk)'
	].join('\n'));
	const second = ep.mergeStockedText(first + '\n\n', ep.stockedLinesFrom(ANSWER, OPTIONS).slice(0, 2), { nowMs: NOW, characters: CHARACTERS });
	assert.equal(second, [
		'Blood Brass Tag',
		'// my own notes stay here',
		'// --- from the linked characters, refreshed 2026-12-17 14:05 UTC (Grant Isk synced 14:05, Ivan synced 14:05) ---',
		'Griffin // 12 listed, 3 held (Grant Isk)',
		'Ladar Sensor Cluster // 2 held (Grant Isk); in transit: 10, Ivan\'s hangar at Jita',
		'// --- before that, refreshed 2026-12-16 09:12 UTC ---',
		'// Griffin // 12 listed (Grant Isk)'
	].join('\n'));
	// a third refresh: only one previous block, own lines intact, the previous commented lines are not doubled
	const third = ep.mergeStockedText(second, ['Zed'], { nowMs: NOW + 3600e3, characters: [{ characterName: 'Grant Isk', syncedAt: null }] });
	const parts = ep.splitStockedText(third);
	assert.deepEqual(parts.own, ['Blood Brass Tag', '// my own notes stay here']);
	assert.deepEqual(parts.generated, ['Zed']);
	assert.deepEqual(parts.previous, ['// Griffin // 12 listed, 3 held (Grant Isk)', '// Ladar Sensor Cluster // 2 held (Grant Isk); in transit: 10, Ivan\'s hangar at Jita']);
	assert.match(third, /refreshed 2026-12-17 15:05 UTC \(Grant Isk never synced\) ---/);
	assert.match(third, /before that, refreshed 2026-12-17 14:05 UTC ---/);
	assert.equal(third.split('\n').filter(l => l.startsWith(ep.STOCKED_PREVIOUS_PREFIX)).length, 1);
	// no earlier block: no "before that"
	assert.equal(ep.mergeStockedText('', ['A'], { nowMs: NOW, characters: [] }).includes('before that'), false);
});

test('syncedWordsOf: the time alone today, the date on another day, the status when the sync did not go well, never synced', () => {
	const NOW = Date.parse('2026-12-17T14:30:00Z');
	assert.equal(ep.syncedWordsOf({ characterName: 'Grant Isk', syncedAt: '2026-12-17T14:05:00Z', status: 'ok' }, NOW), 'Grant Isk synced 14:05');
	assert.equal(ep.syncedWordsOf({ characterName: 'Grant Isk', syncedAt: '2026-12-07T18:40:18Z', status: 'relink' }, NOW), 'Grant Isk synced 2026-12-07 18:40 (needs re-linking)');
	assert.equal(ep.syncedWordsOf({ characterName: 'Ivan', syncedAt: '2026-12-17T01:00:00Z', status: 'failed' }, NOW), 'Ivan synced 01:00 (last sync failed)');
	assert.equal(ep.syncedWordsOf({ characterName: 'Ivan', syncedAt: '2026-12-17T01:00:00Z', status: 'partial' }, NOW), 'Ivan synced 01:00 (last sync partial)');
	assert.equal(ep.syncedWordsOf({ characterId: 7, characterName: null, syncedAt: null, status: null }, NOW), 'character 7 never synced');
	assert.match(ep.mergeStockedText('', ['A'], { nowMs: NOW, characters: [{ characterName: 'Grant Isk', syncedAt: '2026-12-07T18:40:18Z', status: 'relink' }] }), /\(Grant Isk synced 2026-12-07 18:40 \(needs re-linking\)\) ---/);
});
