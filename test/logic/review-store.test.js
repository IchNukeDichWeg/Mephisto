// review-store.js: what is kept of a reviewed game, and which mistakes come up for practice when.
const fs = require('fs'), vm = require('vm'), path = require('path');
const {fakeIndexedDB} = require('../fake-page');
const ROOT = path.resolve(__dirname, '../..');
let fails = 0;
const same = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`); } };
const idb = fakeIndexedDB(), c = vm.createContext({console, Promise, indexedDB: idb}); c.self = c;
for (const f of ['lib/chess.js', 'src/scripts/classify-core.js', 'src/options/pages/review/review-core.js', 'src/options/pages/review/review-store.js']) vm.runInContext(fs.readFileSync(ROOT + '/' + f, 'utf8'), c, {filename: f});
const Store = c.MephistoReviewStore, DAY = 24 * 60 * 60 * 1000;

// a report as assemble() leaves it, on real positions
const Chess = vm.runInContext('Chess', c);
function report(sans, klasses, tags = {}) {
    const chess = new Chess('chess', undefined), moves = [], positions = [{fen: chess.fen(), lines: [{cp: 30, pv: ['e2e4', 'e7e5']}]}];
    sans.forEach((san, ply) => {
        const mv = chess.move(san);
        moves.push({ply, color: mv.color, uci: mv.from + mv.to, san: mv.san, from: mv.from, to: mv.to, captured: mv.captured, klass: klasses[ply], winBefore: 60, winAfter: 40 + ply});
        positions.push({fen: chess.fen(), lines: ply === sans.length - 1 ? [] : [1, 2, 3, 4].map(n => ({cp: 10 * ply + n, pv: Array(12).fill('a2a3'), depth: 20}))});
    });
    return {game: {tags: {White: 'Ann', Black: 'bob', Date: '2026.12.01', WhiteElo: '1500', BlackElo: '1600', ...tags}, result: '1-0'}, moves, positions,
            book: {name: 'Scandinavian'}, accuracy: {w: 81, b: 62}, engineId: 'sf', opts: {limitKind: 'depth', limitValue: 14, threads: 2, hash: 64, multipv: 3, variant: 'chess', extra: 1}};
}
const SANS = ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qe5+'], KL = ['book', 'inaccuracy', 'good', 'mistake', 'best', 'blunder'];

(async () => {
    same('STORE: the side of any of the names; nobody, or both sides, is nobody\'s game',
        [[['BOB']], [['x', 'ann']], [['x']], [[]], [['ann', 'bob']]].map(([n]) => Store.mySide({White: 'Ann', Black: 'bob'}, n)), ['b', 'w', null, null, null]);

    const g = Store.gameRecord(report(SANS, KL), 'b', 1000);
    same('STORE: a game keeps its facts and the one side\'s accuracy', [g.at, g.side, g.white, g.black, g.date, g.result, g.opening, g.accuracy, g.moves, g.engineId, g.opts],
        [1000, 'b', 'Ann', 'bob', '2026.12.01', '1-0', 'Scandinavian', 62, 3, 'sf', {limitKind: 'depth', limitValue: 14, threads: 2, hash: 64}]);
    const Core = c.MephistoReviewCore, wanted = SANS.map((s, i) => i).filter(i => i % 2 && Core.RETRY_CLASSES.includes(KL[i]));
    same('STORE: ...and the mistakes Retry would offer, of that side only', [wanted.length > 1, g.mistakes.map(m => m.ply)], [true, wanted]);
    const m = g.mistakes.find(x => x.ply === 3);
    same('STORE: a mistake holds what its judge needs', [m.no, m.uci, m.san, m.klass, m.winAfter, m.after, m.rating, m.prevCapture, m.fen.split(' ')[1], m.lines.length, m.lines[0].pv.length, m.lines[0].cp, [m.streak, m.tried, m.last]],
        ['2...', 'd8d5', 'Qxd5', 'mistake', 43, 31, 1600, 'd5', 'b', 4, 8, 21, [0, 0, 0]]);
    same('STORE: a last move without a score after it is kept without one', g.mistakes.find(x => x.ply === 5).after, null);
    same('STORE: a mistake in a position without a line is left out: it could not be judged',
        (() => { const r = report(SANS, KL); r.positions[3].lines = []; return Store.gameRecord(r, 'b').mistakes.some(x => x.ply === 3); })(), false);
    same('STORE: one game is one record at any depth; another day, side or move is another',
        [[r => r, 'b'], [r => { r.opts.limitValue = 30; }, 'b'], [r => { r.game.tags.Date = '2026.12.02'; }, 'b'], [r => r, 'w'], [r => { r.moves.pop(); }, 'b']]
            .map(([f, side]) => { const r = report(SANS, KL); f(r); return Store.gameRecord(r, side).id === g.id; }), [true, true, false, false, false]);

    // due: failed first, then new, then rested
    const mk = (name, streak, tried, last) => ({ply: 0, uci: name, streak, tried, last});
    const now = 100 * DAY;
    const games = [{id: 'a', at: 1, mistakes: [mk('new-old', 0, 0, 0), mk('rests', 1, 1, now - DAY / 2), mk('rested', 1, 1, now - DAY)]},
                   {id: 'b', at: 2, mistakes: [mk('failed', 0, 3, now - 1), mk('failed-before', 0, 1, now - DAY), mk('new', 0, 0, 0), mk('rested-long', 2, 2, now - 5 * DAY)]}];
    same('STORE: failed ones come first, then the new ones of the latest game, then those whose rest is over', Store.practiceQueue(games, now).map(x => x.m.uci),
        ['failed-before', 'failed', 'new', 'new-old', 'rested-long', 'rested']);
    same('STORE: ...and with `all` the resting ones too', Store.practiceQueue(games, now, true).map(x => x.m.uci).includes('rests'), true);
    const steps = []; const t = mk('t', 0, 0, 0);
    for (let i = 0; i < 7; i++) { Store.markTried(t, true, now); steps.push((Store.dueAt(t) - now) / DAY); }
    Store.markTried(t, false, now);
    same('STORE: solved in a row it rests 1, 3, 7, 21, then 60 days; one failure brings it back at once', [steps, t.streak, t.tried, Store.dueAt(t) - now], [[1, 3, 7, 21, 60, 60, 60], 0, 8, 0]);

    // the database
    await Store.keep(report(SANS, KL), 'b');
    await Store.mark(g.id, m, true);
    await Store.mark(g.id, {ply: 1}, true);
    await Store.mark('no such game', m, true);
    const KL2 = [...KL]; KL2[3] = 'blunder'; KL2[1] = 'good';
    await Store.keep(report(SANS, KL2), 'b');
    const all = await Store.games();
    same('STORE: reviewed again, the grades are the new ones and the practice results stay', [all.length, all[0].mistakes.map(x => [x.ply, x.klass, x.streak, x.tried])], [1, [[3, 'blunder', 1, 1], [5, 'blunder', 0, 0]]]);
    await Store.clear();
    same('STORE: clear() leaves nothing', (await Store.games()).length, 0);
})().catch(e => { fails++; console.log('FAIL STORE threw: ' + (e && e.stack || e)); })
    .finally(() => { console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0); });
