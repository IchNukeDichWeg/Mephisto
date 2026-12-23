// REVIEWED GAMES, KEPT: one small record per game in the extension's own IndexedDB, with the player's mistakes in it
// as positions to practise. Nothing leaves this computer. A record holds what the judge (review-judge.js) needs, so a
// mistake is graded here as it was on the open report: under 1 KB a mistake.
(function (root) {
'use strict';

const Core = root.MephistoReviewCore;
const DB_NAME = 'mephisto-reviews', STORE = 'games';
const DAY = 24 * 60 * 60 * 1000;
// solved n times in a row: back after this many days. A failed one is back at once.
const REST_DAYS = [0, 1, 3, 7, 21, 60];

// Which side the player had, by any of the names; null = neither, or both (a game against yourself)
function mySide(tags, names) {
    const sides = new Set((names || []).map(n => Core.reviewSide(tags, n)).filter(Boolean));
    return sides.size === 1 ? [...sides][0] : null;
}

// The same game reviewed again is the same record, whatever the depth.
const gameId = (report, side) => [side, ...['White', 'Black', 'UTCDate', 'Date', 'UTCTime'].map(t => report.game.tags[t] || ''), report.moves.map(m => m.uci).join('')].join('|');

function gameRecord(report, side, now = Date.now()) {
    const {game, moves, positions, opts} = report, first = positions[0]?.fen;
    return {
        id: gameId(report, side), at: now, side, white: game.tags.White || '?', black: game.tags.Black || '?', date: game.tags.Date || '',
        result: game.result || '*', opening: report.book?.name || null, accuracy: report.accuracy?.[side] ?? null, moves: moves.filter(m => m.color === side).length,
        carried: !!report.carried,   // scored from the PGN's own evaluations, whatever depth those had
        engineId: report.engineId, opts: {limitKind: opts.limitKind, limitValue: opts.limitValue, threads: opts.threads, hash: opts.hash},
        mistakes: moves.filter(m => m.color === side && Core.RETRY_CLASSES.includes(m.klass) && positions[m.ply]?.lines?.[0]?.pv?.length).map(m => {
            const prev = moves[m.ply - 1], {num, white} = Core.plyMove(first, m.ply);
            return {
                ply: m.ply, no: `${num}${white ? '.' : '...'}`, fen: positions[m.ply].fen, uci: m.uci, san: m.san, klass: m.klass, winAfter: m.winAfter,
                after: positions[m.ply + 1]?.lines?.[0]?.cp ?? null, rating: Core.moverRating(game.tags, side), prevLost: Core.prevLoss(moves, m.ply),
                prevCapture: prev?.captured ? prev.to : null,
                lines: positions[m.ply].lines.map(l => ({cp: l.cp, pv: l.pv.slice(0, 8)})),
                streak: 0, tried: 0, last: 0,
            };
        }),
    };
}

// A game reviewed again brings new grades; what was practised in it stays with its move (one id = the same moves).
function keepProgress(record, old) {
    for (const m of record.mistakes) {
        const was = old?.mistakes.find(x => x.ply === m.ply);
        if (was) Object.assign(m, {streak: was.streak, tried: was.tried, last: was.last});
    }
    return record;
}

const dueAt = (m) => (m.tried ? m.last + REST_DAYS[Math.min(m.streak, REST_DAYS.length - 1)] * DAY : 0);

// The mistakes to practise now: failed last time first, then the new ones, then the solved ones whose rest is over;
// the longest wait first in each. `all`: those still resting too, at the end.
function practiceQueue(games, now = Date.now(), all = false) {
    const group = (m) => (!m.tried ? 1 : m.streak ? 2 : 0);
    return games.flatMap(game => game.mistakes.map(m => ({game, m}))).filter(({m}) => all || dueAt(m) <= now)
        .sort((a, b) => group(a.m) - group(b.m) || a.m.last - b.m.last || b.game.at - a.game.at || a.m.ply - b.m.ply);
}

const markTried = (m, solved, now = Date.now()) => Object.assign(m, {streak: solved ? m.streak + 1 : 0, tried: m.tried + 1, last: now});

// Months and openings with fewer games than this say more about chance than about the player.
const HISTORY_MIN = 10;

// The kept games in numbers: per month, and per opening family and side, each row {key, side, games, score, accuracy,
// mistakes} with score and accuracy in percent and mistakes per game (null = too little to average). Every game counts
// for the score. Accuracy and mistakes depend on the engine and its budget, so they come from the largest group reviewed
// the same way: {used, of}.
function history(games) {
    const by = (list, key) => { const m = new Map(); for (const g of list) { const k = key(g); if (k) m.set(k, [...(m.get(k) || []), g]); } return [...m]; };
    const latest = (l) => l.reduce((a, g) => Math.max(a, g.at), 0);
    const used = new Set(by(games, g => JSON.stringify([g.engineId, g.opts.limitKind, g.opts.limitValue, !!g.carried])).map(([, l]) => l)
        .sort((a, b) => b.length - a.length || latest(b) - latest(a))[0]);
    const mean = (xs, least = 1) => (xs.length >= least ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
    const row = (key, l, side = null) => { const same = l.filter(g => used.has(g) && g.accuracy != null); return {key, side, games: l.length, accuracy: mean(same.map(g => g.accuracy), HISTORY_MIN), mistakes: mean(same.map(g => g.mistakes.length), HISTORY_MIN),
        score: mean(l.map(g => ({'1/2-1/2': 50, '1-0': g.side === 'w' ? 100 : 0, '0-1': g.side === 'b' ? 100 : 0})[g.result]).filter(x => x != null))}; };
    const enough = ([, l]) => l.length >= HISTORY_MIN;
    return {used: used.size, of: games.length,
        months: by(games, g => /^\d{4}\.\d\d/.exec(g.date)?.[0]).filter(enough).sort().map(([k, l]) => row(k.split('.').reverse().join('.'), l)),
        openings: by(games, g => g.opening && g.side + g.opening.replace(/^[A-E]\d\d /, '').split(/[:,]/)[0]).filter(enough).sort((a, b) => b[1].length - a[1].length).map(([k, l]) => row(k.slice(1), l, k[0]))};
}

// ---- the database -------------------------------------------------------------------------------
function open() {
    return new Promise((resolve, reject) => {
        const rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = () => rq.result.createObjectStore(STORE, {keyPath: 'id'});
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
    });
}
// `fn` gets the object store and may return a request; settled by the TRANSACTION, whose commit can still fail
async function run(mode, fn) {
    const db = await open();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode), rq = fn(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(rq?.result);
            tx.onerror = tx.onabort = () => reject(tx.error || rq?.error || new Error('transaction aborted'));
        });
    } finally { db.close(); }
}
const games = () => run('readonly', s => s.getAll());
const clear = () => run('readwrite', s => s.clear());
// read and written in one transaction: the practice may be marking the same game in another tab
function change(id, make) {
    return run('readwrite', s => { const rq = s.get(id); rq.onsuccess = () => { const next = make(rq.result); if (next) s.put(next); }; });
}
const keep = (report, side) => { const record = gameRecord(report, side); return change(record.id, old => keepProgress(record, old)); };
const mark = (id, {ply}, solved) => change(id, (game) => {
    const m = game?.mistakes.find(x => x.ply === ply);
    return m && (markTried(m, solved), game);
});

root.MephistoReviewStore = {mySide, gameRecord, keepProgress, practiceQueue, markTried, dueAt, history, HISTORY_MIN, games, clear, keep, mark};
})(self);
