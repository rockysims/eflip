// What the export page saves when "Copy orders" is pressed, and when it syncs on load. Pure: no
// DOM, no network, no clock (callers pass `now`), only `crypto.subtle` for the content hash. The
// page, lib/runs.js (which checks every posted run against it) and the tests share this one file.
//
// Browser: <script src="export-persist.js"></script> defines `window.exportPersist`.
// Node:    const exportPersist = require('./public/export-persist.js');
//
// A run (Comparison 1 of docs/trade-results-plan.md) is the export report as it stood when the
// orders were copied. It is the plan, not the truth: the hand-off contract says what was bought.
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.exportPersist = factory();
})(typeof self !== 'undefined' ? self : this, () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const MINUTE_MS = 60 * 1000;

	// The saved market context: this many best orders of each book side, and the destination history
	// rows no older than the estimator reads (the page passes its own figure).
	const BOOK_DEPTH = 20;
	const DEFAULT_HISTORY_DAYS = 90;
	// Order and history fields kept, with their types. The five the plan names, plus the ids and
	// totals that tie an order to later market snapshots (Data principle: save raw, derive later).
	// Anything else ESI sends (type_id, location_id, is_buy_order, ...) is the same for the whole
	// book or implied by its side, so it is not repeated.
	const ORDER_FIELDS = Object.freeze({
		order_id: 'number', price: 'number', volume_remain: 'number', volume_total: 'number',
		issued: 'string', duration: 'number', range: 'string', min_volume: 'number'
	});
	const HISTORY_FIELDS = Object.freeze({
		date: 'string', average: 'number', highest: 'number', lowest: 'number', order_count: 'number', volume: 'number'
	});
	// The per-row prediction fields a run keeps (numbers, or null when the report has none). competingVolume stays
	// although the estimate no longer computes it (the share of demand replaced the stock subtraction, M2): a new
	// report has none, so it saves as null, and a run saved before M2 still validates and keeps its figure.
	// The last two (the spike cap, M1 of planning/2026-12-10-demand-spikes-and-idle-days) are the demand the model
	// and the observation would have shown without the cap; `dailyDemand` is the capped, blended figure. A run saved
	// before them reads null (lib/runs.js LATE_PREDICTION_FIELDS).
	const PREDICTION_FIELDS = Object.freeze([
		'costPerItemMil', 'revenuePerItemMil', 'sellPriceMil', 'profitPerItemMil', 'dailyProfitMil',
		'daysToClear', 'dailyDemand', 'competingVolume', 'dailyDemandModelUncapped', 'dailyDemandObservedUncapped'
	]);
	const LATE_PREDICTION_FIELDS = Object.freeze(['dailyDemandModelUncapped', 'dailyDemandObservedUncapped']);
	// The observed-figure fields a run keeps per row, from the row's report (numbers, or null without observation):
	// the share of the window the events and the volume were observed over (0 without), the observed mean days
	// between price moves, and the observed demand and rivals the report blended with its model figures.
	const OBSERVED_FIELDS = Object.freeze([
		'observedFractionEvents', 'observedFractionVolume', 'avgDaysIdle', 'dailyDemandObserved', 'rivalsObserved'
	]);
	// The "sold before" fields a run keeps per row, after the observed ones: the units of the type the linked
	// characters sold at the destination in the last 90 days (POST /api/sold-before), null when none or unknown.
	const SOLD_FIELDS = Object.freeze(['soldBeforeUnits']);
	// The competition figures a run keeps per row, after the sold-before one, from the row's report (the copied
	// quantity's; the first four do not depend on the quantity): our share of the destination's demand
	// (1 / (1 + rivals)), the rivals (competing sellers), the re-prices expected over the horizon and what they cost
	// per item, in millions (off revenue per item). Then the listing-price figures (M4): the ROI and the daily profit
	// the row would earn at the cheapest destination listing - 0.01 (those two are the copied quantity's), that listing
	// price, the recent-trade cap (the mean of the last days-to-clear-horizon profitable days' capped highs) and the
	// max of those same days, which the backtest scores as a candidate cap (the last three in millions). Numbers or
	// null, and tolerant: a page from before a field existed leaves it out and the run saves null, like
	// OBSERVED_FIELDS. The prediction entries carry the same ones (PREDICTION_EXTRA_FIELDS).
	const ROW_EXTRA_FIELDS = Object.freeze([
		'share', 'rivals', 'expectedRelists', 'relistCostPerItemMil',
		'listRoi', 'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil'
	]);
	// What a saved prediction (the run's `predictions`, one per table row) keeps beside the recommendation (which
	// already holds the PREDICTION_FIELDS, so they are not repeated): the factor-1 report's ROI, the share of the
	// days considered that had trades, and the expected rivals, then the share of demand, the ROI at the listing
	// price, the expected relists over the horizon and what they cost per item (in millions, off revenue), then the
	// daily profit at the listing price, the listing price, the recent-trade cap and the max of the same days
	// (M4; null without a destination listing, or without profitable days for the two caps), and last the share of the
	// demand window the book log observed (the fV the estimate blended with: the backtest needs it to form the uncapped
	// blend of the spike cap's two uncapped demands; null without observation, and for a run from before it).
	const PREDICTION_EXTRA_FIELDS = Object.freeze([
		'roi', 'activeDaysFraction', 'rivals', 'share', 'listRoi', 'relistCostPerItemMil', 'expectedRelists',
		'dailyProfitAtListingMil', 'listPriceMil', 'recentTradeCapMil', 'recentTradeCapMaxMil', 'observedFractionVolume'
	]);
	// How many predictions a run keeps (lib/runs.js refuses more): every row of the table, not only the copied
	// ones, and the export triage can leave a few thousand. Past the cap the rows the filters hid go first,
	// so a huge table still saves and the rows that were shown are all there.
	const MAX_PREDICTIONS = 6000;
	// Which limit bound the volume of a saved recommendation (estimate.js stopReason).
	const STOP_REASONS = Object.freeze(['horizon', 'roi', 'book', 'cost', 'target']);
	const CONFIG_FIELDS = Object.freeze(['SELL_TAX', 'SALES_TAX', 'BROKER_FEE', 'HAULING_REWARD_FRACTION', 'MIN_ROI']);
	const ROUTE_ID_FIELDS = Object.freeze(['startStationId', 'endStationId', 'startRegionId', 'endRegionId']);

	// A page load syncs when any linked character was last synced longer ago than this.
	const SYNC_MAX_AGE_MS = 60 * MINUTE_MS;

	const pick = (source, fields) => {
		const out = {};
		if (source === null || typeof source !== 'object') return out;
		for (const key of Object.keys(fields)) {
			if (source[key] !== undefined) out[key] = source[key];
		}
		return out;
	};
	const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	// Float noise out of the sums: ISK precision on millions.
	const round6 = (v) => Math.round(v * 1e6) / 1e6;

	const routeName = (route) => `${route.start}-${route.end}`;

	// What the content hash covers: the copied rows' type ids and quantities and nothing else, in
	// type id order, so the table's sort order or a changed factor that lands on the same quantity
	// makes no new run.
	const contentKey = (rows) => rows
		.map(row => [Number(row.typeId), Number(row.qty)])
		.sort((a, b) => a[0] - b[0] || a[1] - b[1])
		.map(([typeId, qty]) => `${typeId}:${qty}`)
		.join(',');

	const sha256Hex = async (text) => {
		const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
		return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
	};
	// 16 hex characters (64 bits) of the SHA-256 of the content key.
	const contentHash = async (rows) => (await sha256Hex(contentKey(rows))).slice(0, 16);

	// `<route>-<reportGeneratedAt ISO>-<contentHash>`. Takes a run body or the parts of one.
	const runId = async ({ route, reportGeneratedAt, rows }) => `${routeName(route)}-${reportGeneratedAt}-${await contentHash(rows)}`;

	// The best orders of one book (the orders at one station for one type): the cheapest sells and
	// the dearest buys, each at most BOOK_DEPTH deep. `filter` copies, so the input keeps its order.
	const bookContext = (orders) => {
		const list = Array.isArray(orders) ? orders : [];
		return {
			sell: list.filter(o => o.is_buy_order !== true).sort((a, b) => a.price - b.price).slice(0, BOOK_DEPTH).map(o => pick(o, ORDER_FIELDS)),
			buy: list.filter(o => o.is_buy_order === true).sort((a, b) => b.price - a.price).slice(0, BOOK_DEPTH).map(o => pick(o, ORDER_FIELDS))
		};
	};

	// What the estimator was given for one type: both books and the destination history, trimmed.
	// History rows keep their ESI date ("YYYY-MM-DD", UTC) and the ones aged at most `historyDays`
	// whole days at `now` stay, oldest first, which is the same cut the estimator makes.
	const marketContext = ({ srcOrders, destOrders, destDays, now, historyDays = DEFAULT_HISTORY_DAYS }) => {
		const nowMs = now instanceof Date ? now.getTime() : Number(now);
		const days = (Array.isArray(destDays) ? destDays : [])
			.filter(day => day && typeof day.date === 'string' && Math.floor((nowMs - Date.parse(`${day.date}T00:00:00Z`)) / DAY_MS) <= historyDays)
			.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
		return {
			src: bookContext(srcOrders),
			dest: bookContext(destOrders),
			history: days.map(day => pick(day, HISTORY_FIELDS))
		};
	};

	// The factor-1 estimate of a row, kept beside the figures of the quantity actually copied (which are the
	// re-estimate for the factored quantity): the recommended volume, whether it was floored to 1 unit,
	// the limit that bound it, the demand cap, and the same prediction fields.
	const recommendationOf = (base) => ({
		volume: base.volume,
		floored: !!base.floored,
		stopReason: base.stopReason ?? null,
		horizonVolume: numOrNull(base.horizonVolume),
		...Object.fromEntries(PREDICTION_FIELDS.map(key => [key, numOrNull(base[key])]))
	});

	// One entry of a run's `predictions`: what the table showed for a row at the copy, from its factor-1
	// recommendation (the row's own quantity is a copy-time choice, so the factored report is not the prediction).
	// A row of the table the copy did not pick is here too, so the backtest can score rejected items. The
	// prediction fields are the recommendation's only: a second flat copy would make each entry about 40 % bigger.
	// `demandSpike` ({date, volume, highVolume, orderCount, countedAs}) and `fillSpike` ({date, units, countedAs};
	// runs saved 2026-12-11..17 hold {from, to, units, countedAs}, a book-log sample pair) are the history day and the
	// observed day the spike cap cut, or null (estimate.js report).
	// {listed, held, inTransit} (numbers) or null: what the linked characters had of this type at the last Refresh.
	const stockedOf = (value) => (value && typeof value === 'object'
		? { listed: numOrNull(value.listed) ?? 0, held: numOrNull(value.held) ?? 0, inTransit: numOrNull(value.inTransit) ?? 0 }
		: null);
	const predictionOf = (row) => {
		const base = row.base || row.report;
		return {
			typeId: row.typeId,
			name: row.name,
			isAlwaysShow: row.isAlwaysShow === true,
			filteredReason: typeof base.filteredReason === 'string' && base.filteredReason !== '' ? base.filteredReason : null,
			recommended: base.volume,
			recommendation: recommendationOf(base),
			...Object.fromEntries(PREDICTION_EXTRA_FIELDS.map(key => [key, numOrNull(base[key])])),
			demandSpike: base.demandSpike ? { ...base.demandSpike } : null,
			fillSpike: base.fillSpike ? { ...base.fillSpike } : null,
			stocked: stockedOf(row.stocked)
		};
	};

	// At most MAX_PREDICTIONS, in the table's order. Over the cap the filtered rows go first, the last ones in the
	// table before the earlier ones; only when the shown rows alone exceed the cap are the last of them dropped.
	const capPredictions = (predictions) => {
		if (predictions.length <= MAX_PREDICTIONS) return predictions;
		const shown = predictions.filter(p => p.filteredReason === null).length;
		let hiddenLeft = Math.max(0, MAX_PREDICTIONS - shown);
		return predictions.filter(p => {
			if (p.filteredReason === null) return true;
			if (hiddenLeft > 0) { hiddenLeft--; return true; }
			return false;
		}).slice(0, MAX_PREDICTIONS);
	};

	// The run to save, without its id (add it with `withId`). Synchronous, so it reads the page's
	// state at the moment of the click. Input:
	//   copiedAt, reportGeneratedAt: ISO strings (toISOString)
	//   route: {start, end, startStationId, endStationId, startRegionId, endRegionId}
	//   horizonDays, config: {SELL_TAX, SALES_TAX, BROKER_FEE, HAULING_REWARD_FRACTION, MIN_ROI}
	//   sellerId: the character whose ledger the run's SALES_TAX and BROKER_FEE came from (the page's "seller" input),
	//     a number, or null when there was none (the server could not be asked, or no character is linked); it sits
	//     beside horizonDays rather than in `config` because CONFIG_FIELDS are numbers the estimate reads, and a
	//     caller that leaves it out saves null
	//   rows: the copied rows, {typeId, name, m3, qty, factor, base, report, context, orderCostMil,
	//     orderRevenueMil, km3}; the page works out qty and the order figures (it owns those formulas).
	//     base is the factor-1 estimate (the recommendation), report the estimate for the quantity (the
	//     same object at factor 1); a row without base falls back to report. A row keeps its report's
	//     OBSERVED_FIELDS after the prediction fields, then its soldBefore ({units, ...} or null) as
	//     SOLD_FIELDS, then its report's ROW_EXTRA_FIELDS (share, rivals, expected relists and their cost, the listing-price figures).
	//   allRows: every row the table had at the copy, shown, filtered and stocked alike, {typeId, name,
	//     isAlwaysShow, base, report}; they become `predictions`, with no market context (that stays keyed by
	//     the copied rows). Left out, the copied rows are the table's rows.
	// Rows of quantity 0 are no order and are left out of `rows`; null when nothing is left to save.
	const buildRun = ({ copiedAt, reportGeneratedAt, route, horizonDays, sellerId = null, config, rows, allRows = rows }) => {
		const kept = rows.filter(row => row.qty >= 1);
		if (kept.length === 0) return null;
		const cost = kept.reduce((sum, row) => sum + row.orderCostMil, 0);
		const revenue = kept.reduce((sum, row) => sum + row.orderRevenueMil, 0);
		const context = {};
		for (const row of kept) context[row.typeId] = row.context;
		return {
			copiedAt,
			reportGeneratedAt,
			route: { start: route.start, end: route.end, ...Object.fromEntries(ROUTE_ID_FIELDS.map(key => [key, route[key]])) },
			horizonDays,
			sellerId: Number.isSafeInteger(sellerId) && sellerId >= 1 ? sellerId : null,
			config: Object.fromEntries(CONFIG_FIELDS.map(key => [key, config[key]])),
			rows: kept.map(row => {
				const base = row.base || row.report;
				return {
					typeId: row.typeId,
					name: row.name,
					m3: numOrNull(row.m3),
					qty: row.qty,
					factor: row.factor,
					recommended: base.volume,
					recommendation: recommendationOf(base),
					...Object.fromEntries(PREDICTION_FIELDS.map(key => [key, numOrNull(row.report[key])])),
					...Object.fromEntries(OBSERVED_FIELDS.map(key => [key, numOrNull(row.report[key])])),
					soldBeforeUnits: numOrNull(row.soldBefore ? row.soldBefore.units : null),
					...Object.fromEntries(ROW_EXTRA_FIELDS.map(key => [key, numOrNull(row.report[key])]))
				};
			}),
			totals: {
				costMil: round6(cost),
				revenueMil: round6(revenue),
				profitMil: round6(revenue - cost),
				km3: round6(kept.reduce((sum, row) => sum + row.km3, 0))
			},
			predictions: capPredictions(allRows.filter(row => row.base || row.report).map(predictionOf)),
			context
		};
	};

	// The body to POST: the run with its id first.
	const withId = async (run) => ({ id: await runId(run), ...run });

	// Whether a page load should ask the server to sync: `status` is the answer of GET /api/sync.
	// True when some linked character has never synced or last synced more than `maxAgeMs` ago.
	// A character that is syncing right now does not count. The server skips fresh characters
	// anyway, so a true answer costs at most a few cheap checks.
	const syncIsStale = (status, nowMs, maxAgeMs = SYNC_MAX_AGE_MS) => {
		const characters = status && typeof status === 'object' && status.characters && typeof status.characters === 'object'
			? Object.values(status.characters)
			: [];
		return characters.some(character => {
			if (!character || typeof character !== 'object') return true;
			if (character.running === true) return false;
			return !(Date.parse(character.syncedAt) > nowMs - maxAgeMs);
		});
	};

	// --- the stocked items list: lines Rocky types, and the block Refresh generates under a marker ---
	const STOCKED_MARKER_PREFIX = '// --- from the linked characters, refreshed';
	const STOCKED_PREVIOUS_PREFIX = '// --- before that, refreshed';

	// The item name of one line of the list: what stands before the first " //", trimmed; null for a blank
	// line or a comment line.
	const stockedNameOf = (line) => {
		const text = String(line ?? '').trim();
		if (text === '' || text.startsWith('//')) return null;
		const at = text.indexOf(' //');
		const name = (at < 0 ? text : text.slice(0, at)).trim();
		return name === '' ? null : name;
	};

	// The list's lines in three parts: Rocky's own (before the marker), the generated block, the previous one.
	const splitStockedText = (text) => {
		const lines = String(text ?? '').split('\n');
		const first = lines.findIndex(line => line.trim().startsWith(STOCKED_MARKER_PREFIX));
		if (first < 0) return { own: lines, generated: [], previous: [] };
		const rest = lines.slice(first + 1);
		const second = rest.findIndex(line => line.trim().startsWith(STOCKED_PREVIOUS_PREFIX));
		return {
			own: lines.slice(0, first),
			generated: second < 0 ? rest : rest.slice(0, second),
			previous: second < 0 ? [] : rest.slice(second + 1)
		};
	};

	const isoDay = (iso) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 10) : null);
	const hhmmUtc = (ms) => new Date(ms).toISOString().slice(11, 16);
	const stampUtc = (ms) => `${new Date(ms).toISOString().slice(0, 10)} ${hhmmUtc(ms)} UTC`;
	const sameUtcDay = (a, b) => new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
	// what the last sync of one character means, beside its time: nothing while it went well
	const SYNC_STATUS_WORDS = { relink: 'needs re-linking', failed: 'last sync failed', partial: 'last sync partial' };
	// "Grant Isk synced 14:05", "Grant Isk synced 2026-12-07 18:40 (needs re-linking)" (the date when it is not
	// today's), "Grant Isk never synced": one character of GET /api/stock's `characters` as the words say it.
	const syncedWordsOf = (character, nowMs) => {
		const at = Date.parse(character.syncedAt);
		const name = character.characterName || `character ${character.characterId}`;
		const status = SYNC_STATUS_WORDS[character.status] ? ` (${SYNC_STATUS_WORDS[character.status]})` : '';
		if (!Number.isFinite(at)) return `${name} never synced${status}`;
		return `${name} synced ${sameUtcDay(at, nowMs) ? hhmmUtc(at) : `${new Date(at).toISOString().slice(0, 10)} ${hhmmUtc(at)}`}${status}`;
	};

	const stagePhrase = (stage, { stationNames = {}, sourceStationId = null } = {}) => {
		const day = isoDay(stage.since);
		const since = day ? ` since ${day}` : '';
		if (stage.stage === 'courier') return `courier ${stage.contractId}${since}`;
		if (stage.stage === 'exchange') return `exchange ${stage.contractId}${since}`;
		const place = stationNames[sourceStationId] ?? (sourceStationId != null ? `station ${sourceStationId}` : 'the start station');
		return `${stage.characterName ?? 'a character'}'s hangar at ${place}`;
	};

	// The words of the trailing comment: "12 listed, 3 held (Grant Isk); in transit: 5, courier 238064411 since 2026-12-11".
	// `stock` is a stocked entry or null, `transit` an inTransit entry or null.
	const stockedWords = (stock, transit, options = {}) => {
		const parts = [];
		if (stock) {
			const counts = [];
			if (stock.listed > 0) counts.push(`${stock.listed} listed`);
			if (stock.held > 0) counts.push(`${stock.held} held`);
			if (counts.length) {
				const who = [...new Set((stock.byCharacter || []).filter(c => c.listed > 0 || c.held > 0).map(c => c.characterName).filter(Boolean))];
				parts.push(counts.join(', ') + (who.length ? ` (${who.join(', ')})` : ''));
			}
		}
		if (transit && transit.units > 0) {
			const stages = (transit.stages || []).map(stage => stagePhrase(stage, options));
			parts.push(`in transit: ${[transit.units, ...[...new Set(stages)]].join(', ')}`);
		}
		return parts.join('; ');
	};

	// The generated lines of a GET /api/stock answer, one per type, in the answer's order (stocked first, then the
	// types only in transit). options: {stationNames: {<stationId>: name}, names: {<typeId>: name} for the names the
	// server lacked}. A type with no name stays a comment ("// type 123 // ..."), it cannot resolve.
	const stockedLinesFrom = (answer, options = {}) => {
		const stocked = Array.isArray(answer?.stocked) ? answer.stocked : [];
		const inTransit = Array.isArray(answer?.inTransit) ? answer.inTransit : [];
		const wordsOptions = { stationNames: options.stationNames, sourceStationId: answer?.sourceStationId ?? null };
		const transitById = new Map(inTransit.map(entry => [entry.typeId, entry]));
		const seen = new Set();
		const lines = [];
		const add = (typeId, name, stock, transit) => {
			const words = stockedWords(stock, transit, wordsOptions);
			const resolved = name ?? options.names?.[typeId] ?? null;
			lines.push(resolved ? (words ? `${resolved} // ${words}` : resolved) : `// type ${typeId} // ${words}`);
		};
		for (const entry of stocked) {
			seen.add(entry.typeId);
			add(entry.typeId, entry.name, entry, transitById.get(entry.typeId) ?? null);
		}
		for (const entry of inTransit) {
			if (!seen.has(entry.typeId)) add(entry.typeId, entry.name, null, entry);
		}
		return lines;
	};

	// The text after a Refresh: Rocky's lines, the new marker and lines, then the last block commented out under
	// "before that" (the one before it is dropped). options: {nowMs, characters: [{characterName, syncedAt}]}.
	const mergeStockedText = (text, lines, { nowMs, characters = [] } = {}) => {
		const { own, generated } = splitStockedText(text);
		while (own.length && own[own.length - 1].trim() === '') own.pop();
		const synced = characters.map(c => syncedWordsOf(c, nowMs));
		const out = [...own, `${STOCKED_MARKER_PREFIX} ${stampUtc(nowMs)}${synced.length ? ` (${synced.join(', ')})` : ''} ---`, ...lines];
		const kept = generated.filter(line => line.trim() !== '');
		if (kept.length) {
			const oldMarker = String(text ?? '').split('\n').find(line => line.trim().startsWith(STOCKED_MARKER_PREFIX)) || '';
			const when = (/refreshed (\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC)/.exec(oldMarker) || [])[1];
			out.push(`${STOCKED_PREVIOUS_PREFIX} ${when ?? 'earlier'} ---`);
			for (const line of kept) out.push(line.trim().startsWith('//') ? line : `// ${line}`);
		}
		return out.join('\n');
	};

	return {
		STOCKED_MARKER_PREFIX,
		STOCKED_PREVIOUS_PREFIX,
		stockedNameOf,
		splitStockedText,
		stockedWords,
		stockedLinesFrom,
		mergeStockedText,
		syncedWordsOf,
		BOOK_DEPTH,
		ORDER_FIELDS,
		HISTORY_FIELDS,
		PREDICTION_FIELDS,
		LATE_PREDICTION_FIELDS,
		PREDICTION_EXTRA_FIELDS,
		MAX_PREDICTIONS,
		OBSERVED_FIELDS,
		SOLD_FIELDS,
		ROW_EXTRA_FIELDS,
		STOP_REASONS,
		CONFIG_FIELDS,
		ROUTE_ID_FIELDS,
		SYNC_MAX_AGE_MS,
		contentKey,
		contentHash,
		runId,
		marketContext,
		buildRun,
		withId,
		syncIsStale
	};
});
