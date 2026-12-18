// runs.js: the export runs the export page saves when "Copy orders" is pressed
// (docs/trade-results-plan.md, Comparison 1), one file each under <dataDir>/runs/<id>.json.
//
// A run is the report as it stood at the copy: the prediction rows, the settings and the market
// context (top of every order book and the destination history behind each row). It is the plan,
// not the truth, so nothing here reaches ESI or needs EVE SSO: these are local files.
//
// The id is `<route>-<reportGeneratedAt ISO>-<content hash>`; the content hash covers the copied
// rows' typeId and qty only (public/export-persist.js, shared with the page). The server derives
// the id from the body and refuses a body whose id disagrees, so a file name never comes from
// anything but a validated route name, an ISO stamp and 16 hex digits. Saving the same id again
// (the same orders copied twice) only bumps `copyCount` and `lastCopiedAt`.
//
// `predictions` is the factor-1 prediction of every row the table had at the copy, the copied ones
// and the rejected ones alike (public/export-persist.js predictionOf), so a backtest can score what
// the copy left out; each entry also carries the spike cap's cut day and book-log pair (`demandSpike`, `fillSpike`, objects or null). It has no market context and is optional (a page from before it sends none).
// Like `rows`, it is not part of the id. The list leaves it out unless asked (`list({predictions: true})`,
// GET /api/runs?predictions=1): a table is a few hundred KB a run, and the other readers want the rows.
//
// Files are written atomically, 0600 in a 0700 directory (lib/dataFiles.js).
//
// The storage budget (lib/storage.js, kind `runContexts`) may drop a run's `context` once the run is
// old: the file is rewritten with `context: {}` and `contextTrimmedAt`; the rows, predictions,
// settings and totals stay.
const fs = require('fs');
const path = require('path');
const { writeFileAtomic, readJsonFile } = require('./dataFiles');
const exportPersist = require('../public/export-persist');

// A saved run is mostly market context, about 20 KB a row, beside up to MAX_PREDICTIONS predictions of about 750
// bytes each (4.3 MB at the cap with the spike cap's fields null; 3.6 MB before them; 4 MiB when the entry was 11 fields shorter, before M4's listing-price figures took
// the room context needs). POST /api/runs parses its own body up to this size (lib/api.js); server.js's 5 MB
// parser serves only the /file cache routes.
const RUNS_MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 2000;
// Every row of the table, not only the copied ones (the page caps them at the same figure, filtered rows first).
const MAX_PREDICTIONS = exportPersist.MAX_PREDICTIONS;
const MAX_HISTORY_ROWS = 400;

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATION_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const RUN_ID = /^[A-Za-z][A-Za-z0-9]{0,31}-[A-Za-z][A-Za-z0-9]{0,31}-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-[0-9a-f]{16}$/;

// An error that carries the HTTP status the route answers with.
class RunError extends Error {
	constructor(status, message) {
		super(message);
		this.name = 'RunError';
		this.status = status;
	}
}
const bad = (detail) => new RunError(400, detail);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const needObject = (value, at) => {
	if (!isObject(value)) throw bad(`${at} must be an object`);
	return value;
};
const needArray = (value, at, max) => {
	if (!Array.isArray(value)) throw bad(`${at} must be an array`);
	if (value.length > max) throw bad(`${at} has more than ${max} entries`);
	return value;
};
const needNumber = (value, at) => {
	if (!isNumber(value)) throw bad(`${at} must be a number`);
	return value;
};
const needNumberOrNull = (value, at) => {
	if (value !== null && !isNumber(value)) throw bad(`${at} must be a number or null`);
	return value;
};
const needInt = (value, at, min, max = Number.MAX_SAFE_INTEGER) => {
	if (!Number.isSafeInteger(value) || value < min || value > max) throw bad(`${at} must be an integer from ${min} to ${max}`);
	return value;
};
const needText = (value, at, max) => {
	if (typeof value !== 'string' || value === '' || value.length > max) throw bad(`${at} must be a text of 1 to ${max} characters`);
	return value;
};
// toISOString() output, and a real date (not 2026-02-31).
const needStamp = (value, at) => {
	if (typeof value !== 'string' || !STAMP.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
		throw bad(`${at} must be an ISO time stamp like 2026-11-19T12:00:00.000Z`);
	}
	return value;
};

// A station name as the page's route selector spells it (Jita, Amarr, ...): it goes into the id.
const needStation = (value, at) => {
	if (typeof value !== 'string' || !STATION_NAME.test(value)) throw bad(`${at} must be a name of letters and digits`);
	return value;
};

// Fields of one order or history row: those named in `fields` that are present, typed.
const needFields = (value, at, fields) => {
	needObject(value, at);
	const out = {};
	for (const [key, type] of Object.entries(fields)) {
		if (value[key] === undefined) continue;
		if (type === 'number') out[key] = needNumber(value[key], `${at}.${key}`);
		else out[key] = needText(value[key], `${at}.${key}`, 64);
	}
	return out;
};
const needBookSide = (value, at) => needArray(value, at, exportPersist.BOOK_DEPTH)
	.map((order, i) => needFields(order, `${at}[${i}]`, exportPersist.ORDER_FIELDS));
const needBook = (value, at) => {
	needObject(value, at);
	return { sell: needBookSide(value.sell, `${at}.sell`), buy: needBookSide(value.buy, `${at}.buy`) };
};

// A prediction field that came later (the spike cap's uncapped demands) is null when a page from before it leaves it out.
const lateNull = (key, value) => (value === undefined && exportPersist.LATE_PREDICTION_FIELDS.includes(key) ? null : value);

// The spike cap's cut day and cut book-log pair, as the estimate's report carries them (public/estimate.js
// demandSpike, fillSpike): null, or an object with exactly the keys named, the numbers finite (a day's orderCount
// may be null). A page from before them sends nothing, which saves as null. fillSpike is {date, units, countedAs}
// (the observed day the cap cut, M4) or the older {from, to, units, countedAs} (a book-log sample pair, runs saved
// 2026-12-11..17), kept as it came.
const needExactKeys = (value, at, keys) => {
	needObject(value, at);
	const got = Object.keys(value).sort().join(',');
	if (got !== [...keys].sort().join(',')) throw bad(`${at} must have exactly the keys ${keys.join(', ')}`);
};
const needDay = (value, at) => {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) throw bad(`${at} must be a date like 2026-11-18`);
	return value;
};
const needDemandSpike = (value, at) => {
	if (value === undefined || value === null) return null;
	needExactKeys(value, at, ['date', 'volume', 'highVolume', 'orderCount', 'countedAs']);
	return {
		date: needDay(value.date, `${at}.date`),
		volume: needNumber(value.volume, `${at}.volume`),
		highVolume: needNumber(value.highVolume, `${at}.highVolume`),
		orderCount: needNumberOrNull(value.orderCount, `${at}.orderCount`),
		countedAs: needNumber(value.countedAs, `${at}.countedAs`)
	};
};
const needFillSpike = (value, at) => {
	if (value === undefined || value === null) return null;
	needObject(value, at);
	if (!('date' in value)) {
		needExactKeys(value, at, ['from', 'to', 'units', 'countedAs']);
		return {
			from: needStamp(value.from, `${at}.from`),
			to: needStamp(value.to, `${at}.to`),
			units: needNumber(value.units, `${at}.units`),
			countedAs: needNumber(value.countedAs, `${at}.countedAs`)
		};
	}
	needExactKeys(value, at, ['date', 'units', 'countedAs']);
	return {
		date: needDay(value.date, `${at}.date`),
		units: needNumber(value.units, `${at}.units`),
		countedAs: needNumber(value.countedAs, `${at}.countedAs`)
	};
};

// The factor-1 estimate a row was recommended from (export-persist.js recommendationOf): optional,
// absent or null saves as null. Only the known keys are kept, in the page's order.
const needRecommendation = (value, at) => {
	if (value === undefined || value === null) return null;
	needObject(value, at);
	if (typeof value.floored !== 'boolean') throw bad(`${at}.floored must be true or false`);
	if (value.stopReason !== null && !exportPersist.STOP_REASONS.includes(value.stopReason)) {
		throw bad(`${at}.stopReason must be null or one of ${exportPersist.STOP_REASONS.join(', ')}`);
	}
	const clean = {
		volume: needInt(value.volume, `${at}.volume`, 0),
		floored: value.floored,
		stopReason: value.stopReason,
		horizonVolume: needNumberOrNull(value.horizonVolume, `${at}.horizonVolume`),
	};
	for (const key of exportPersist.PREDICTION_FIELDS) clean[key] = needNumberOrNull(lateNull(key, value[key]), `${at}.${key}`);
	return clean;
};

// A text, or null: the reason a row was filtered out.
const needTextOrNull = (value, at, max) => (value === null ? null : needText(value, at, max));

// One row's prediction (export-persist.js predictionOf): the same checks a copied row gets for the
// figures they share, null where the page had none. Only the known keys are kept, in the page's order,
// so the flat prediction fields an earlier page sent beside the recommendation are dropped.
const needStocked = (value, at) => {
	if (value === undefined || value === null) return null;
	needObject(value, at);
	return { listed: needNumber(value.listed, `${at}.listed`), held: needNumber(value.held, `${at}.held`), inTransit: needNumber(value.inTransit, `${at}.inTransit`) };
};
const needPrediction = (value, at) => {
	needObject(value, at);
	if (typeof value.isAlwaysShow !== 'boolean') throw bad(`${at}.isAlwaysShow must be true or false`);
	const clean = {
		typeId: needInt(value.typeId, `${at}.typeId`, 1),
		name: needText(value.name, `${at}.name`, 200),
		isAlwaysShow: value.isAlwaysShow,
		filteredReason: needTextOrNull(value.filteredReason, `${at}.filteredReason`, 200),
		recommended: needInt(value.recommended, `${at}.recommended`, 0),
		recommendation: needRecommendation(value.recommendation, `${at}.recommendation`),
	};
	// a page from before a field existed (the expected relists came with M2, the listing-price figures with M4) leaves it out, which saves as null
	for (const key of exportPersist.PREDICTION_EXTRA_FIELDS) clean[key] = needNumberOrNull(value[key] === undefined ? null : value[key], `${at}.${key}`);
	// the spike cap's cut day and pair (left out by a page from before them: null)
	clean.demandSpike = needDemandSpike(value.demandSpike, `${at}.demandSpike`);
	clean.fillSpike = needFillSpike(value.fillSpike, `${at}.fillSpike`);
	// what the linked characters held of the type at the last Refresh (optional: left out by an older page, null for a type not stocked)
	clean.stocked = needStocked(value.stocked, `${at}.stocked`);
	return clean;
};

// The body of a POST as the run it describes, or a RunError (400). Only the known fields come
// through; `id`, `lastCopiedAt` and `copyCount` are the server's to set.
const sanitizeRun = (body) => {
	needObject(body, 'body');
	const copiedAt = needStamp(body.copiedAt, 'copiedAt');
	const reportGeneratedAt = needStamp(body.reportGeneratedAt, 'reportGeneratedAt');

	const route = needObject(body.route, 'route');
	const cleanRoute = {
		start: needStation(route.start, 'route.start'),
		end: needStation(route.end, 'route.end'),
	};
	for (const key of exportPersist.ROUTE_ID_FIELDS) cleanRoute[key] = needInt(route[key], `route.${key}`, 1);

	const horizonDays = needInt(body.horizonDays, 'horizonDays', 1, 3650);
	// whose ledger the run's fee rates came from (the export page's "seller" input): a character id, or null when the
	// server could not be asked or no character is linked. A page from before the input sends none, which saves as null.
	const sellerId = body.sellerId === undefined || body.sellerId === null ? null : needInt(body.sellerId, 'sellerId', 1);
	const config = needObject(body.config, 'config');
	const cleanConfig = {};
	for (const key of exportPersist.CONFIG_FIELDS) cleanConfig[key] = needNumber(config[key], `config.${key}`);

	const rows = needArray(body.rows, 'rows', MAX_ROWS);
	if (rows.length === 0) throw bad('rows must not be empty');
	const seen = new Set();
	const cleanRows = rows.map((row, i) => {
		const at = `rows[${i}]`;
		needObject(row, at);
		const typeId = needInt(row.typeId, `${at}.typeId`, 1);
		if (seen.has(typeId)) throw bad(`${at}.typeId ${typeId} is listed twice`);
		seen.add(typeId);
		const clean = {
			typeId,
			name: needText(row.name, `${at}.name`, 200),
			m3: needNumberOrNull(row.m3, `${at}.m3`),
			qty: needInt(row.qty, `${at}.qty`, 1),
			factor: needNumber(row.factor, `${at}.factor`),
			recommended: needInt(row.recommended, `${at}.recommended`, 0),
			recommendation: needRecommendation(row.recommendation, `${at}.recommendation`),
		};
		if (clean.factor < 0) throw bad(`${at}.factor must not be negative`);
		for (const key of exportPersist.PREDICTION_FIELDS) clean[key] = needNumberOrNull(lateNull(key, row[key]), `${at}.${key}`);
		// the observed figures: a page from before they existed leaves them out, which saves as null
		for (const key of exportPersist.OBSERVED_FIELDS) clean[key] = needNumberOrNull(row[key] === undefined ? null : row[key], `${at}.${key}`);
		// and the units sold before, likewise left out by a page from before the column
		for (const key of exportPersist.SOLD_FIELDS) clean[key] = needNumberOrNull(row[key] === undefined ? null : row[key], `${at}.${key}`);
		// and the share, rivals, expected relists (M2) and listing-price figures (M4), left out by a page from before them
		for (const key of exportPersist.ROW_EXTRA_FIELDS) clean[key] = needNumberOrNull(row[key] === undefined ? null : row[key], `${at}.${key}`);
		return clean;
	});

	const totals = needObject(body.totals, 'totals');
	const cleanTotals = {};
	for (const key of ['costMil', 'revenueMil', 'profitMil', 'km3']) cleanTotals[key] = needNumber(totals[key], `totals.${key}`);

	// The market context of every copied row, and of nothing else.
	const context = needObject(body.context, 'context');
	for (const key of Object.keys(context)) {
		if (!seen.has(Number(key)) || String(Number(key)) !== key) throw bad(`context.${key} is not a copied row`);
	}
	const cleanContext = {};
	for (const row of cleanRows) {
		const at = `context.${row.typeId}`;
		const entry = needObject(context[row.typeId], at);
		cleanContext[row.typeId] = {
			src: needBook(entry.src, `${at}.src`),
			dest: needBook(entry.dest, `${at}.dest`),
			history: needArray(entry.history, `${at}.history`, MAX_HISTORY_ROWS)
				.map((day, i) => needFields(day, `${at}.history[${i}]`, exportPersist.HISTORY_FIELDS)),
		};
	}

	const run = { copiedAt, reportGeneratedAt, route: cleanRoute, horizonDays, sellerId, config: cleanConfig, rows: cleanRows, totals: cleanTotals, context: cleanContext };

	// Absent from an older page: the run then has no `predictions` at all, which a reader tells from
	// an empty table. Present, it is checked like the rows.
	if (body.predictions !== undefined) {
		const predictionTypes = new Set();
		run.predictions = needArray(body.predictions, 'predictions', MAX_PREDICTIONS).map((entry, i) => {
			const clean = needPrediction(entry, `predictions[${i}]`);
			if (predictionTypes.has(clean.typeId)) throw bad(`predictions[${i}].typeId ${clean.typeId} is listed twice`);
			predictionTypes.add(clean.typeId);
			return clean;
		});
	}
	return run;
};

const laterOf = (a, b) => (Date.parse(b) > Date.parse(a) ? b : a);

// options: {dataDir, log}. Nothing touches the disk until a save or a list.
const createRunStore = ({ dataDir, log = console }) => {
	const dir = path.join(path.resolve(dataDir), 'runs');
	const fileOf = (id) => {
		if (!RUN_ID.test(id)) throw new Error('run store: bad run id');
		return path.join(dir, `${id}.json`);
	};

	// Saves the run a POST describes. Answers {id, created, copyCount, lastCopiedAt}: `created` is
	// false when the same orders were copied before (the file only has its counters bumped).
	// Throws RunError for a body that is not a run (400) or is too big (413), anything else for
	// a disk problem.
	const save = async (body) => {
		const run = sanitizeRun(body);
		const id = await exportPersist.runId(run);
		if (body.id !== id) throw bad(`id does not match the content (expected ${id})`);
		const file = fileOf(id);

		// From here on nothing awaits, so two posts of one id cannot interleave their read and write.
		const existing = readJsonFile(file);
		if (existing !== null) {
			const copyCount = Number.isSafeInteger(existing.copyCount) && existing.copyCount >= 1 ? existing.copyCount + 1 : 2;
			const lastCopiedAt = laterOf(existing.lastCopiedAt || existing.copiedAt, run.copiedAt);
			writeFileAtomic(file, JSON.stringify({ ...existing, lastCopiedAt, copyCount }) + '\n');
			return { id, created: false, copyCount, lastCopiedAt };
		}
		const saved = {
			id,
			copiedAt: run.copiedAt,
			reportGeneratedAt: run.reportGeneratedAt,
			route: run.route,
			horizonDays: run.horizonDays,
			sellerId: run.sellerId,
			config: run.config,
			rows: run.rows,
			totals: run.totals,
			...(run.predictions === undefined ? {} : { predictions: run.predictions }),
			lastCopiedAt: run.copiedAt,
			copyCount: 1,
			context: run.context,
		};
		const text = JSON.stringify(saved) + '\n';
		if (Buffer.byteLength(text) > RUNS_MAX_BYTES) throw new RunError(413, 'run too large');
		writeFileAtomic(file, text);
		return { id, created: true, copyCount: 1, lastCopiedAt: run.copiedAt };
	};

	// Every saved run, the most recently copied first. `context` (the market books, the bulk of a
	// file) and `predictions` (every table row's prediction) are left out unless asked for. A file that
	// does not parse is logged and skipped.
	const list = ({ context = false, predictions = false } = {}) => {
		let names = [];
		try {
			names = fs.readdirSync(dir);
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
		const runs = [];
		for (const name of names) {
			if (!name.endsWith('.json') || !RUN_ID.test(name.slice(0, -'.json'.length))) continue;
			let run = null;
			try {
				run = readJsonFile(path.join(dir, name));
			} catch (e) {
				log.warn(`runs: ${name} is unreadable (${e.message}); skipped`);
				continue;
			}
			if (!isObject(run) || typeof run.id !== 'string') continue;
			if (!context) {
				const { context: omitted, ...rest } = run;
				run = rest;
			}
			if (!predictions) {
				const { predictions: omitted, ...rest } = run;
				run = rest;
			}
			runs.push(run);
		}
		const copied = (run) => Date.parse(run.lastCopiedAt || run.copiedAt) || 0;
		return runs.sort((a, b) => copied(b) - copied(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	};

	// The size of each run's context for the storage budget: [{id, copiedAt, lastCopiedAt, bytes}],
	// `bytes` the length of the context's JSON, for every run whose context is not empty. A file is
	// read again only when its size or time changed, so asking often costs a stat per run.
	const contextCache = new Map(); // file name -> {mtimeMs, size, entry (or null: nothing to count)}
	const contexts = () => {
		let names = [];
		try {
			names = fs.readdirSync(dir);
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
		const out = [];
		const seen = new Set();
		for (const name of names) {
			if (!name.endsWith('.json') || !RUN_ID.test(name.slice(0, -'.json'.length))) continue;
			seen.add(name);
			let stat;
			try {
				stat = fs.statSync(path.join(dir, name));
			} catch (e) {
				continue;
			}
			let cached = contextCache.get(name);
			if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
				let entry = null;
				try {
					const run = readJsonFile(path.join(dir, name));
					if (isObject(run) && typeof run.id === 'string' && isObject(run.context) && Object.keys(run.context).length > 0) {
						entry = { id: run.id, copiedAt: run.copiedAt || null, lastCopiedAt: run.lastCopiedAt || run.copiedAt || null, bytes: Buffer.byteLength(JSON.stringify(run.context)) };
					}
				} catch (e) {
					entry = null; // unreadable: list() reports it
				}
				cached = { mtimeMs: stat.mtimeMs, size: stat.size, entry };
				contextCache.set(name, cached);
			}
			if (cached.entry) out.push(cached.entry);
		}
		for (const name of contextCache.keys()) if (!seen.has(name)) contextCache.delete(name);
		return out.sort((a, b) => (a.copiedAt < b.copiedAt ? -1 : a.copiedAt > b.copiedAt ? 1 : a.id < b.id ? -1 : 1));
	};

	// Drops a run's market context (the storage budget): the file keeps everything else (the
	// predictions too: they are small and the backtest needs them after the context is gone) and gains
	// `contextTrimmedAt`. Answers the context bytes freed (0 when there was none, or no such run).
	const trimContext = (id, { at }) => {
		const file = fileOf(id);
		const run = readJsonFile(file);
		if (!isObject(run) || !isObject(run.context) || Object.keys(run.context).length === 0) return 0;
		const bytes = Buffer.byteLength(JSON.stringify(run.context));
		writeFileAtomic(file, JSON.stringify({ ...run, context: {}, contextTrimmedAt: at }) + '\n');
		return bytes;
	};

	return { save, list, contexts, trimContext };
};

module.exports = { createRunStore, RunError, RUNS_MAX_BYTES, MAX_ROWS, MAX_PREDICTIONS };
