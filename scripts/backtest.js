#!/usr/bin/env node
// scripts/backtest.js: scores the export page's saved predictions against what the destination market did over
// each run's horizon and against the owner's realized sales (planning/2026-11-29-export-filtering-strategy, M5
// P5.2). The scoring is public/backtest-calc.js (pure, tested); this file only reads and fetches.
//
//   node scripts/backtest.js                       every run copied in the last 60 days, each over its own horizon
//   node scripts/backtest.js --since 2026-11-01    runs copied on or after that UTC day
//   node scripts/backtest.js --horizon 7           every run over 7 days instead of its own horizon
//   node scripts/backtest.js --rules capMean,capMax   score only these sell price rules (default all three)
//   node scripts/backtest.js --no-fetch            use only the history already in the raw store; nothing is
//                                                  fetched and nothing is written
//   node scripts/backtest.js --out report.txt      also write the report to that file
//   node scripts/backtest.js --data <dir>          the data directory (default EFLIP_DATA_DIR from .env)
//   node scripts/backtest.js --help                the usage lines (also -h); exit code 0
//
// What it reads: the saved runs (lib/runs.js, with their predictions and context), the destination history of
// every predicted type, and the pooled ledgers of the linked characters (the token store's list; without one, every
// character directory under ledger/). The history of a region/type pair comes from data/raw/public when a stored
// answer is recent enough to cover every window that needs it, else from one public ESI request through lib/esi.js,
// which stores the answer raw before it is used and honours Expires and the rate limits (the request count is in
// the header). A run whose window has not ended is listed and not scored.
// Each copied row's window is split into days before the first listing, days listed with stock and days after the sold-out
// day, with the share on the listed-with-stock days alone ("share while listed"). The first listing is the earliest issue
// date of a sell order of the type at the destination, from the pooled characters' order log (ledger/<id>/order-log.json),
// their orders-history rows and their snapshots, among the orders still up at the copy; where the ledger holds none, the
// first sale stands in and the report says so.
// The quantity block also scores each copied row's recommendation and share estimated again with the rivals read as
// a re-price rate (RIVAL_MODEL 'rate', from the market context the run saved), under the saved 'decay' figures.
// What it writes: the raw history it fetches and the ESI client's own bookkeeping (data/esi-cache), both inside the
// data directory, and the `--out` file. Nothing else; with --no-fetch, nothing at all but `--out`.
// Exit code: 0 the report was printed; 1 something failed while reading; 2 a usage error, or no runs since the date.
const fs = require('fs');
const path = require('path');
const { createRunStore } = require('../lib/runs');
const { createLedger } = require('../lib/ledger');
const { createEsiClient, slugFor } = require('../lib/esi');
const { createTokenStore, DEFAULT_DATA_DIR } = require('../lib/tokenStore');
const soldBefore = require('../lib/sold-before');
const resultsCalc = require('../public/results-calc.js');
const backtest = require('../public/backtest-calc.js');
const estimate = require('../public/estimate.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SINCE_DAYS = 60;
const DEFAULT_USER_AGENT = 'eflip (local)';
// ESI publishes a day's history row with the daily downtime (11:00 UTC) the day after, so a window counts as over,
// and a stored answer as covering it, from noon UTC the day after its last day.
const HISTORY_PUBLISHED_MS = 12 * 60 * 60 * 1000;
// Public history requests in flight at once (lib/sync.js's market step uses the same), and the run of consecutive
// failed requests that stops the fetching (the error limit counts every failure).
const FETCH_CONCURRENCY = 4;
const MAX_FAILURES = 5;
const PROGRESS_EVERY = 250;

const USAGE = `usage: node scripts/backtest.js [--data <dir>] [--since <YYYY-MM-DD>] [--horizon <days>] [--rules ${backtest.RULES.join(',')}] [--no-fetch] [--out <file>]
  The quantity table also scores the rivals as a re-price rate (RIVAL_MODEL 'rate') beside the saved 'decay' figures.`;

class UsageError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (text) => DATE.test(text || '') && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

const valueOf = (argv, i, flag) => {
	const value = argv[i + 1];
	if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
	return value;
};

// The options; `since` and `horizon` null mean the defaults (60 days back, each run's horizon).
const parseArgs = (argv) => {
	const options = { data: null, since: null, horizon: null, rules: [...backtest.RULES], fetch: true, out: null, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--help' || arg === '-h') options.help = true;
		else if (arg === '--no-fetch') options.fetch = false;
		else if (arg === '--data') options.data = valueOf(argv, i++, arg);
		else if (arg === '--out') options.out = valueOf(argv, i++, arg);
		else if (arg === '--since') {
			const text = valueOf(argv, i++, arg);
			if (!isDate(text)) throw new UsageError(`--since needs a date like 2026-11-01, got ${JSON.stringify(text)}`);
			options.since = text;
		} else if (arg === '--horizon') {
			const text = valueOf(argv, i++, arg);
			if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > 365) throw new UsageError(`--horizon needs whole days from 1 to 365, got ${JSON.stringify(text)}`);
			options.horizon = Number(text);
		} else if (arg === '--rules') {
			const names = valueOf(argv, i++, arg).split(',').map(name => name.trim()).filter(name => name !== '');
			const unknown = names.filter(name => !backtest.RULES.includes(name));
			if (names.length === 0 || unknown.length > 0) throw new UsageError(`--rules takes ${backtest.RULES.join(', ')}${unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : ''}`);
			options.rules = backtest.RULES.filter(name => names.includes(name)); // in the tables' order, once each
		} else throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
	}
	return options;
};

const HISTORY_PATH = (regionId) => `/markets/${regionId}/history`;
const pairKey = (regionId, typeId) => `${regionId}:${typeId}`;
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? word : many}`;

// The newest stored history answer of a pair, as {rows, asOfMs}, or null. asOfMs is when the answer was last known
// to be ESI's: its fetch, or a later check that found it unchanged (a 304, or a 200 whose body matched and so was
// not stored again; lib/esi.js keeps that time in its bookkeeping). The storage budget never trims a route's newest
// file, so the newest file is the one that check saw.
const storedHistory = (esi, regionId, typeId) => {
	const query = { type_id: typeId };
	const slug = slugFor(HISTORY_PATH(regionId), query);
	const stamp = esi.raw.latestStamp('public', slug);
	if (stamp === null) return null;
	const record = esi.raw.read('public', slug, stamp);
	if (!record || !Array.isArray(record.body)) return null;
	let asOfMs = Date.parse(record.fetchedAt || stamp);
	const state = esi.stateOf('public', HISTORY_PATH(regionId), query);
	if (state && (state.status === 200 || state.status === 304)) {
		const checked = Date.parse(state.checkedAt);
		if (checked > asOfMs) asOfMs = checked;
	}
	return { rows: record.body, asOfMs };
};

// Keeps the rows the windows read (history reaches back a year; a backtest of thousands of types holds only these).
const trimRows = (rows, from, to) => rows.filter(day => day && typeof day.date === 'string' && day.date >= from && day.date <= to);

// Fetches the pairs' history through the ESI client, a few at a time, until done or the client says to stop (a
// pause, a 420/429, or MAX_FAILURES failures in a row). Answers the tally; `onAnswer(pair, {rows, asOfMs} | null,
// outcome)` gets each pair's result.
const fetchHistories = async (esi, pairs, { now, concurrency, onAnswer, progress }) => {
	const tally = { requests: 0, stored: 0, notModified: 0, notDue: 0, notFound: 0, errors: 0, stop: null, done: 0 };
	let next = 0;
	let failures = 0;
	const worker = async () => {
		while (tally.stop === null && next < pairs.length) {
			const pair = pairs[next++];
			const query = { type_id: pair.typeId };
			const outcome = await esi.get({ owner: 'public', path: HISTORY_PATH(pair.regionId), query, rememberNotFound: true });
			const fresh = () => {
				const stored = storedHistory(esi, pair.regionId, pair.typeId);
				return stored ? { rows: stored.rows, asOfMs: now() } : null;
			};
			if (outcome.outcome === 'ok') {
				tally.requests++;
				if (outcome.stored) tally.stored++;
				failures = 0;
				onAnswer(pair, Array.isArray(outcome.body) ? { rows: outcome.body, asOfMs: Date.parse(outcome.fetchedAt) } : null, 'fetched');
			} else if (outcome.outcome === 'not-modified') {
				tally.requests++;
				tally.notModified++;
				failures = 0;
				onAnswer(pair, fresh(), 'fetched');
			} else if (outcome.outcome === 'not-due') {
				// ESI said the stored answer holds until its Expires: it is current now
				tally.notDue++;
				onAnswer(pair, fresh(), 'not due');
			} else if (outcome.outcome === 'not-found') {
				if (!outcome.cached) tally.requests++;
				tally.notFound++;
				onAnswer(pair, null, 'no market');
			} else if (outcome.outcome === 'paused') {
				tally.stop = { reason: outcome.reason === 'group' ? `paused (${outcome.group})` : 'error limit low', until: outcome.until };
			} else if (outcome.outcome === 'rate-limited') {
				tally.requests++;
				tally.stop = { reason: `rate limited (${outcome.status})`, until: outcome.until };
			} else {
				if (outcome.status || outcome.kind === 'network') tally.requests++;
				tally.errors++;
				if (++failures >= MAX_FAILURES) tally.stop = { reason: `${MAX_FAILURES} failed requests in a row (${outcome.message || outcome.kind || outcome.outcome})`, until: null };
			}
			tally.done++;
			if (progress && tally.done % PROGRESS_EVERY === 0) progress(`history: ${tally.done} of ${pairs.length} pairs asked`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, pairs.length)) }, worker));
	return tally;
};

// The linked characters whose ledgers are pooled: the token store's list, as the server's routes pool them; a data
// directory without a token store (a copy, say) falls back on every character directory under ledger/.
const poolCharacters = (dataDir) => {
	try {
		const ids = createTokenStore({ dataDir }).list().map(record => record.characterId).filter(Number.isSafeInteger);
		if (ids.length > 0) return { ids: ids.sort((a, b) => a - b), source: 'linked' };
	} catch (e) {
		// unreadable: the ledger directories below
	}
	let names = [];
	try {
		names = fs.readdirSync(path.join(dataDir, 'ledger'), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{1,15}$/.test(entry.name)).map(entry => Number(entry.name));
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
	}
	return { ids: names.sort((a, b) => a - b), source: 'ledger directories' };
};

// What the linked characters sold over one run's window, per copied type, from results-calc compute over the pooled
// ledgers with the run's route and the window [copy, window end). A type counts every unit sold at the destination
// in the window, whichever lot it came from (FIFO is pooled); whether the bought quantity sold out compares those
// units with the run's own lots of the type when results-calc tied lots to the run (a hand-off within 7 days of the
// copy), else with the copied quantity. The relist share and the profit are over the sales matched to a lot.
const realizedForRun = ({ run, window, inputs, ids, nowMs }) => {
	const input = {
		characterIds: ids,
		ledgers: Object.fromEntries(ids.map(id => {
			const snaps = inputs.snapshots[id] || [];
			const newest = snaps.length > 0 ? snaps[snaps.length - 1] : null;
			return [id, { ...inputs.ledgers[id], orders: newest ? newest.orders || [] : [], snapshots: snaps }];
		})),
		route: { startStationId: run.route.startStationId, endStationId: run.route.endStationId },
		runs: inputs.runs,
		window: { since: window.copiedMs, until: window.endMs - 1 },
		now: nowMs
	};
	const result = resultsCalc.compute(input);
	const station = run.route.endStationId;
	const sells = result.facts.sells.filter(row => row.locationId === null || row.locationId === station);
	const out = new Map();
	for (const row of run.rows) {
		const typeSells = sells.filter(s => s.typeId === row.typeId);
		const uncovered = result.uncoveredSells.filter(u => u.typeId === row.typeId).reduce((sum, u) => sum + u.qty, 0);
		const matchedUnits = typeSells.reduce((sum, s) => sum + s.qty, 0);
		const units = matchedUnits + uncovered;
		const ownLots = result.facts.lots.filter(lot => lot.runId === run.id && lot.typeId === row.typeId);
		const boughtUnits = ownLots.reduce((sum, lot) => sum + lot.qty, 0);
		const gross = typeSells.reduce((sum, s) => sum + s.gross, 0);
		const sales = [
			...typeSells.map(s => ({ date: s.date, qty: s.qty })),
			...result.uncoveredSells.filter(u => u.typeId === row.typeId).map(u => ({ date: u.date, qty: u.qty }))
		];
		out.set(row.typeId, {
			sales,
			boughtUnits: boughtUnits > 0 ? boughtUnits : row.qty,
			units,
			soldOut: boughtUnits > 0 ? units >= boughtUnits : units >= row.qty,
			basis: boughtUnits > 0 ? 'run' : 'type',
			relistFraction: gross > 0 ? typeSells.reduce((sum, s) => sum + s.relistShare, 0) / gross : null,
			profitPerUnit: matchedUnits > 0 ? typeSells.reduce((sum, s) => sum + s.profit, 0) / matchedUnits : null
		});
	}
	return out;
};

// When the pooled characters first had a sell order of `typeId` at `stationId` that was still up at `copiedMs`, in ms, or
// null. `orders` is a list of {issuedMs, aliveUntilMs} (see listingsOf). The earliest issue date wins.
const firstListedMs = (listings, typeId, stationId, copiedMs) => {
	let first = null;
	for (const o of listings) {
		if (o.typeId !== typeId || o.locationId !== stationId || !(o.aliveUntilMs >= copiedMs)) continue;
		if (first === null || o.issuedMs < first) first = o.issuedMs;
	}
	return first;
};

// Every sell order the pooled characters' ledgers show, as {typeId, locationId, issuedMs, aliveUntilMs}: the order log's
// orders (the first issue date on the path; alive until the order's end, or still up), orders-history rows (issued, and
// issued + duration as the latest it could have been up) and the open orders of the snapshots (up at the snapshot).
const listingsOf = (ledger, ids, inputs) => {
	const out = [];
	const ms = (text) => Date.parse(text);
	for (const id of ids) {
		let log = {};
		try {
			log = ledger.readOrderLog(id) || {};
		} catch (e) {
			// an unreadable log: the other two sources below
		}
		for (const entry of Object.values(log)) {
			if (!entry || entry.isBuy || !Array.isArray(entry.path) || entry.path.length === 0) continue;
			const issued = Math.min(...entry.path.map(step => ms(step.issued)).filter(Number.isFinite));
			if (!Number.isFinite(issued)) continue;
			out.push({ typeId: entry.typeId, locationId: entry.locationId, issuedMs: issued, aliveUntilMs: entry.end ? ms(entry.end.at) : Infinity });
		}
		for (const row of (inputs.ledgers[id] && inputs.ledgers[id].ordersHistory) || []) {
			if (!row || row.is_buy_order) continue;
			const issued = ms(row.issued);
			if (Number.isFinite(issued)) out.push({ typeId: row.type_id, locationId: row.location_id, issuedMs: issued, aliveUntilMs: issued + (Number(row.duration) || 0) * DAY_MS });
		}
		for (const snap of inputs.snapshots[id] || []) {
			for (const order of snap.orders || []) {
				if (!order || order.is_buy_order) continue;
				const issued = ms(order.issued);
				if (Number.isFinite(issued)) out.push({ typeId: order.type_id, locationId: order.location_id, issuedMs: issued, aliveUntilMs: ms(snap.syncedAt) });
			}
		}
	}
	return out;
};

// A copied row standing in for a prediction, for a run saved before predictions were (P5.1).
const rowAsPrediction = (row) => ({
	...row,
	isAlwaysShow: false,
	filteredReason: null,
	recommendation: row.recommendation || null
});

const hasM4Fields = (prediction) => prediction.listPriceMil !== undefined || prediction.recentTradeCapMaxMil !== undefined;

const TERMS = [
	'terms: window = the horizon\'s UTC days after the copy day (sales count from the copy itself); a run is scored once its window is over (noon UTC the day after)',
	'  held = the window\'s highest daily trade price (ESI region history) reached the rule\'s sell price; ratio = that high ÷ the price',
	'  capMean = the saved sell price (the lower of the listing price and the mean of the last profitable days\' highs);',
	'  capMax = the lower of the listing price and the max of those highs; capList = the listing price (cheapest destination listing - 0.01)',
	'  shown = not filtered by the estimate (column filters are not saved); share = 1 ÷ (1 + rivals), predicted; realized share = sold ÷ the market\'s sell-side volume',
	'  share while listed = units sold on the days listed with stock ÷ the market\'s sell-side volume on those days (days before the first listing and after the sold-out day left out)',
	'  clears = the window\'s high reached cost/item × min ROI ÷ (1 - sell tax), relists ignored; a window without trades does not clear',
	'  rejected-missed = the variant rejected the row and the market cleared it; rejected-right = rejected, not cleared;',
	'  accepted-right = accepted and cleared; accepted-wrong = accepted, not cleared',
	`  variants: saved = the run's own filter reasons; plan = those without "too much competition", plus active days < ${backtest.PLAN_ACTIVE_DAYS_MIN};`,
	`  old = any saved reason, the old "too much competition" rule on the saved figures, and active days < ${backtest.OLD_ACTIVE_DAYS_MIN}`
];

// deps (tests): env, fetch, now, out, err, concurrency.
const main = async (argv, deps = {}) => {
	const {
		env = process.env,
		fetch = globalThis.fetch,
		now = () => Date.now(),
		out = (text) => console.log(text),
		err = (text) => console.error(text),
		concurrency = FETCH_CONCURRENCY,
	} = deps;

	let options;
	try {
		options = parseArgs(argv);
	} catch (e) {
		if (!(e instanceof UsageError)) throw e;
		err(`${e.message}\n${USAGE}`);
		return 2;
	}
	if (options.help) {
		out(USAGE);
		return 0;
	}
	const nowMs = now();
	const dataDir = path.resolve(options.data || env.EFLIP_DATA_DIR || DEFAULT_DATA_DIR);
	const since = options.since || utcDate(nowMs - DEFAULT_SINCE_DAYS * DAY_MS);
	const sinceMs = Date.parse(`${since}T00:00:00Z`);
	const log = { info: () => {}, warn: (line) => err(line) };

	// ---- the runs (read-only)
	let runs;
	const store = createRunStore({ dataDir, log });
	try {
		runs = store.list({ context: true, predictions: true })
			.filter(run => Date.parse(run.copiedAt) >= sinceMs && Array.isArray(run.rows) && run.route)
			.sort((a, b) => Date.parse(a.copiedAt) - Date.parse(b.copiedAt) || (a.id < b.id ? -1 : 1));
	} catch (e) {
		err(`runs unreadable: ${e.message}`);
		return 1;
	}
	if (runs.length === 0) {
		err(`no runs since ${since} in ${dataDir}`);
		return 2;
	}

	const windows = new Map();
	const scored = [];
	const open = [];
	for (const run of runs) {
		const window = backtest.horizonWindow(run.copiedAt, options.horizon || run.horizonDays);
		if (window === null) continue;
		windows.set(run.id, window);
		if (nowMs >= window.endMs + HISTORY_PUBLISHED_MS) scored.push(run);
		else open.push(run);
	}
	const itemsOf = (run) => (Array.isArray(run.predictions) ? run.predictions : run.rows.map(rowAsPrediction));

	// ---- the history each scored run needs: per region/type pair, the latest window end and the days read
	const needs = new Map();
	for (const run of scored) {
		const window = windows.get(run.id);
		const regionId = run.route.endRegionId;
		const types = new Set([...itemsOf(run).map(p => p.typeId), ...run.rows.map(row => row.typeId)]);
		for (const typeId of types) {
			const key = pairKey(regionId, typeId);
			const need = needs.get(key) || { regionId, typeId, needMs: -Infinity, from: window.from, to: window.to };
			need.needMs = Math.max(need.needMs, window.endMs + HISTORY_PUBLISHED_MS);
			if (window.from < need.from) need.from = window.from;
			if (window.to > need.to) need.to = window.to;
			needs.set(key, need);
		}
	}

	const esi = createEsiClient({ dataDir, fetch, now, userAgent: env.ESI_USER_AGENT || DEFAULT_USER_AGENT, compatDate: env.ESI_COMPAT_DATE || undefined });
	const histories = new Map(); // pair key -> {rows (trimmed), asOfMs}
	const sources = { raw: 0, fetched: 0, notDue: 0, noMarket: 0, missing: 0, skipped: 0 };
	const toFetch = [];
	for (const [key, need] of needs) {
		let stored = null;
		try {
			stored = storedHistory(esi, need.regionId, need.typeId);
		} catch (e) {
			err(`history ${key}: the stored answer is unreadable (${e.message})`);
		}
		if (stored) histories.set(key, { rows: trimRows(stored.rows, need.from, need.to), asOfMs: stored.asOfMs });
		if (stored && stored.asOfMs >= need.needMs) sources.raw++;
		else if (options.fetch) toFetch.push(need);
		else sources.skipped++;
	}
	let tally = { requests: 0, stored: 0, errors: 0, stop: null };
	if (toFetch.length > 0) {
		esi.loadLimits();
		try {
			tally = await fetchHistories(esi, toFetch, {
				now,
				concurrency,
				progress: (line) => err(line),
				onAnswer: (pair, answer, how) => {
					const key = pairKey(pair.regionId, pair.typeId);
					if (how === 'no market') {
						histories.delete(key);
						sources.noMarket++;
					} else if (answer) {
						histories.set(key, { rows: trimRows(answer.rows, pair.from, pair.to), asOfMs: answer.asOfMs });
						if (how === 'not due') sources.notDue++;
						else sources.fetched++;
					}
				}
			});
		} finally {
			if (tally.requests > 0) esi.flushLimits();
		}
	}
	const historyFor = (regionId, typeId, window) => {
		const entry = histories.get(pairKey(regionId, typeId));
		return entry && entry.asOfMs >= window.endMs + HISTORY_PUBLISHED_MS ? entry.rows : null;
	};

	// ---- the ledgers (read-only), for the copied rows' realized sales
	const pool = poolCharacters(dataDir);
	let inputs = null;
	let ledgerNote = null;
	if (pool.ids.length > 0 && scored.length > 0) {
		try {
			const earliest = Math.min(...scored.map(run => windows.get(run.id).copiedMs));
			inputs = soldBefore.readInputs({ ledger: createLedger({ dataDir }), runs: store, characterIds: pool.ids, sinceMs: earliest });
		} catch (e) {
			ledgerNote = `the ledgers could not be read (${e.message})`;
		}
	}

	let listings = [];
	if (inputs !== null) {
		try {
			listings = listingsOf(createLedger({ dataDir }), pool.ids, inputs);
		} catch (e) {
			ledgerNote = `${ledgerNote ? `${ledgerNote}; ` : ''}the order log could not be read (${e.message}); first sales stand in for first listings`;
		}
	}

	// ---- score
	const points = [];
	const counts = { predictions: 0, shown: 0, copied: 0, noContext: 0, noHistory: 0, noM4: 0, realizedRows: 0, byRun: 0, byType: 0, computeFailures: 0, rateRows: 0, capOffRuns: 0, checked: 0, exact: 0, within1: 0, mismatches: [] };
	for (const run of runs) {
		const trimmed = run.contextTrimmedAt !== undefined || !run.context || typeof run.context !== 'object';
		for (const row of run.rows) if (trimmed || !run.context[row.typeId]) counts.noContext++;
		counts.copied += run.rows.length;
	}
	for (const run of scored) {
		const window = windows.get(run.id);
		const regionId = run.route.endRegionId;
		const copiedTypes = new Set(run.rows.map(row => row.typeId));
		const hasPredictions = Array.isArray(run.predictions);
		for (const p of itemsOf(run)) {
			counts.predictions++;
			const shown = !(typeof p.filteredReason === 'string' && p.filteredReason !== '');
			if (shown) counts.shown++;
			if (!hasM4Fields(p)) counts.noM4++;
			const rows = historyFor(regionId, p.typeId, window);
			if (rows === null) {
				counts.noHistory++;
				continue;
			}
			const copied = copiedTypes.has(p.typeId);
			const days = backtest.daysInWindow(rows, window);
			for (const rule of options.rules) {
				if (backtest.rulePriceMil(p, rule) === null) continue;
				if (days.length === 0) points.push({ block: 'price', rule, shown, copied, noTrades: true });
				else points.push({ block: 'price', rule, shown, copied, ...backtest.priceHeld(p, rows, window, rule) });
			}
			const marketVolume = backtest.windowVolume(rows, window);
			const demand = backtest.demandScore(p, marketVolume, window.days);
			if (demand !== null) points.push({ block: 'demand', ratio: demand, ratioUncapped: backtest.demandScoreUncapped(p, marketVolume, window.days) });
			// the filters judge the table's rows, so only runs that saved them (a copied-only run has no rejects)
			if (hasPredictions) {
				const clear = backtest.clearPrice(p, run.config);
				if (clear !== null) {
					const cleared = days.length > 0 && Math.max(...days.map(day => day.highest)) >= clear;
					const verdicts = backtest.filterScore(p, cleared);
					if (verdicts) for (const variant of backtest.FILTER_VARIANTS) points.push({ block: 'filter', variant, verdict: verdicts[variant] });
				}
			}
		}
		if (inputs === null) continue;
		let realized;
		try {
			realized = realizedForRun({ run, window, inputs, ids: pool.ids, nowMs });
		} catch (e) {
			counts.computeFailures++;
			err(`realized sales of ${run.id} could not be worked out: ${e.message}`);
			continue;
		}
		// the run's own cap state: a run saved before the spike cap is estimated again without it
		const hadCap = backtest.runHadSpikeCap(run);
		const estimateConfig = backtest.estimateConfigOf(run.config, run.horizonDays, { spikeCapOff: !hadCap });
		let capOffCounted = false;
		for (const row of run.rows) {
			const sale = realized.get(row.typeId);
			if (!sale) continue;
			const rows = historyFor(regionId, row.typeId, window);
			const quantity = backtest.quantityScore(row, { ...sale, marketVolume: rows === null ? null : backtest.windowVolume(rows, window).volume });
			if (quantity) {
				// the rivals as a re-price rate, from the context the run saved, at the clock of the report
				const trimmed = run.contextTrimmedAt !== undefined || !run.context || typeof run.context !== 'object';
				const args = [row, trimmed ? null : run.context[row.typeId], estimateConfig, estimate, run.reportGeneratedAt];
				const rate = backtest.reEstimate(...args);
				if (rate) {
					counts.rateRows++;
					if (!hadCap && !capOffCounted) {
						capOffCounted = true;
						counts.capOffRuns++;
					}
				}
				// self-check: the same inputs under 'decay' should give the recommendation the run saved
				const decay = rate ? backtest.reEstimate(...args, 'decay') : null;
				const check = backtest.checkScore(row, decay);
				if (check) {
					counts.checked++;
					if (check.exact) counts.exact++;
					if (check.within1) counts.within1++;
					if (!check.exact) counts.mismatches.push(`${row.typeId} saved ${check.saved} vs ${check.estimated}`);
				}
				counts.realizedRows++;
				if (sale.basis === 'run') counts.byRun++;
				else counts.byType++;
				const listing = backtest.listingScore({ window, sales: sale.sales, bought: sale.boughtUnits, firstListedMs: firstListedMs(listings, row.typeId, run.route.endStationId, window.copiedMs), historyDays: rows });
				const daysToFirstListing = listing.firstListedDay === null ? null : Math.max(0, Math.round((Date.parse(`${listing.firstListedDay}T00:00:00Z`) - Math.floor(window.copiedMs / DAY_MS) * DAY_MS) / DAY_MS));
				points.push({ block: 'quantity', ...quantity, ...backtest.rateScore(quantity, rate), ...backtest.decayScore(quantity, decay), ...listing, daysToFirstListing, windowDays: window.days });
			}
			const relist = backtest.relistScore(row, sale);
			if (relist) points.push({ block: 'relist', ...relist });
		}
	}

	// ---- print
	const lines = [];
	const noPredictions = runs.filter(run => !Array.isArray(run.predictions));
	lines.push(`eflip backtest, ${new Date(nowMs).toISOString().slice(0, 16).replace('T', ' ')} UTC: data ${dataDir}; runs copied since ${since}; horizon ${options.horizon ? `${options.horizon} days` : 'each run\'s own'}; rules ${options.rules.join(', ')}`);
	lines.push(`runs: ${runs.length} (${scored.length} scored, ${open.length} still inside the window); copied rows ${counts.copied} (${counts.noContext} without context); predictions of the scored runs ${counts.predictions} (${counts.shown} shown; ${counts.noHistory} without history covering the window, left out)`);
	const fetchText = options.fetch
		? `${sources.fetched} fetched, ${sources.notDue} current by ESI's Expires, ${sources.noMarket} with no market${tally.errors > 0 ? `, ${tally.errors} failed` : ''}`
		: `${sources.skipped} not fetched (--no-fetch)`;
	lines.push(`history: ${plural(needs.size, 'region/type pair')}; ${sources.raw} from the raw store, ${fetchText}; ESI requests made: ${tally.requests}`);
	if (tally.stop) lines.push(`  fetching stopped: ${tally.stop.reason}${tally.stop.until ? ` until ${new Date(tally.stop.until).toISOString()}` : ''}; ${toFetch.length - (tally.done || 0)} pairs not asked`);
	const ledgerText = ledgerNote || (pool.ids.length === 0 ? 'none found, so no realized sales' : `${plural(pool.ids.length, 'character')} pooled (${pool.source})`);
	lines.push(`ledgers: ${ledgerText}; copied rows with realized sales scored: ${counts.realizedRows} (${counts.byRun} by the run's own lots, ${counts.byType} by type only)${counts.computeFailures > 0 ? `; ${counts.computeFailures} runs failed` : ''}`);
	const summary = backtest.summarize(points, { rules: options.rules });
	const left = summary.quantity.leftOut;
	lines.push(`rivals as a rate: ${counts.rateRows} of the ${counts.realizedRows} scored copied rows estimated again from the run's saved context (RIVAL_MODEL 'rate', at the report's clock; the demand as saved); re-estimated recommendations under 1 unit left out of the two re-estimated sold ÷ recommended lines: ${left.decay} as decay, ${left.rate} as a rate`);
	lines.push(`re-estimate check: ${counts.exact} of ${counts.checked} rows reproduce the saved recommendation under 'decay' (${counts.within1} within 1 unit; cap off for ${plural(counts.capOffRuns, 'run')} saved before it)${counts.mismatches.length > 0 ? `; not exact: ${counts.mismatches.slice(0, 3).join(', ')}` : ''}`);
	lines.push(...TERMS);
	lines.push('');
	lines.push(...backtest.renderTable(summary));
	lines.push('');
	lines.push(noPredictions.length === 0
		? 'runs without predictions (saved before P5.1): none'
		: `runs without predictions (saved before P5.1; their copied rows stand in, and the filters skip them): ${noPredictions.map(run => run.id).join(', ')}`);
	lines.push(`predictions without the M4 fields (listPriceMil, recentTradeCapMaxMil; capMax and capList skip them): ${counts.noM4} of ${counts.predictions}`);
	if (open.length > 0) lines.push(`runs still inside the window (not scored): ${open.map(run => `${run.id} (window ends ${windows.get(run.id).to})`).join(', ')}`);

	const text = lines.join('\n');
	out(text);
	if (options.out) {
		try {
			fs.writeFileSync(path.resolve(options.out), `${text}\n`);
		} catch (e) {
			err(`--out: ${e.message}`);
			return 1;
		}
	}
	return 0;
};

if (require.main === module) {
	require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(e) => {
			console.error(`backtest failed: ${e && e.message}`);
			process.exit(1);
		},
	);
}

module.exports = { main, parseArgs, UsageError, USAGE, HISTORY_PUBLISHED_MS };
