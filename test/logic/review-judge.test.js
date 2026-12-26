// review-judge.js: one move judged against a stored mistake, with the real rules and a fake engine.
const {vm, eq, chessWorld, source} = require('./harness');
const engines = [], c = chessWorld({console, Promise}, ['src/scripts/classify-core.js', 'src/options/pages/review/review-core.js']);
let boot = null, answer = async () => ({lines: [{cp: 100}]});
c.MephistoEngines = {LIMIT_INFINITE: 1e9, makeEngine: (id, opts, client) => { const e = {id, opts, client, asked: [], disposed: 0, stopped: 0, stopSearch: () => { e.stopped++; }, start: async () => { await boot; e.started = true; }, analyse: async (fen, turn) => { if (!e.started) throw new Error('not started'); e.asked.push(turn); e.fen = fen; return answer(fen); }, dispose() { e.disposed++; }}; engines.push(e); return e; }};
vm.runInContext(source('src/options/pages/review/review-judge.js'), c, {filename: 'review-judge.js'});
const Core = c.MephistoReviewCore, Chess = vm.runInContext('Chess', c), {createJudge} = c.MephistoReviewJudge;

const FEN = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
const Q = {fen: FEN, color: 'w', lines: [{cp: 300, pv: ['d2d3']}, {cp: 150, pv: ['b1c3']}], uci: 'h5e5', after: -400, rating: 1500, prevLost: 0, prevCapture: null, engineId: 'sf', opts: {limitKind: 'depth', limitValue: 12, threads: 2, hash: 64}};
const ask = (judge, san, q = Q) => { const chess = new Chess('chess', q.fen), mv = chess.move(san); return judge.judge(q, mv, chess); };
const brief = (g) => g && [g.klass, g.rank, g.cp];

(async () => {
    const j = createJudge();
    eq('JUDGE: a stored line, the game\'s own move and a mate are graded at once, without an engine',
        [brief(ask(j, 'd3').grade), brief(ask(j, 'Nc3').grade), brief(ask(j, 'Qxe5').grade), brief(ask(j, 'Qxf7').grade), engines.length],
        [['great', 1, 300], [ask(j, 'Nc3').grade.klass, 2, 150], ['blunder', null, -400], ['best', null, Core.MATE_CP], 0]);
    const stale = {...Q, fen: '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1', uci: 'f1a1', after: 900, lines: [{cp: 990, pv: ['f1f8']}]};
    eq('JUDGE: ...and so is a stalemate, as a draw', brief(ask(j, 'Qf7', stale).grade).slice(1), [null, 0]);
    eq('JUDGE: a game move whose score is not known takes a search like any other', !!ask(j, 'Qxe5', {...Q, after: undefined}).later, true);
    eq('JUDGE: ...unless it ended the game; a mate by Black counts for Black',
        [brief(ask(j, 'Qxf7', {...Q, uci: 'h5f7', after: undefined}).grade)?.[2], brief(ask(j, 'Qh4', {...Q, fen: 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2', color: 'b', lines: [{cp: -90, pv: ['d7d5']}], uci: 'a7a6'}).grade)], [Core.MATE_CP, ['best', null, -Core.MATE_CP]]);
    j.stop();
    engines.length = 0;

    const g = await ask(j, 'Nf3').later;
    eq('JUDGE: any other move gets one search on the review\'s engine and budget', [g.cp, g.rank, engines.length, engines[0].id, engines[0].client, {...engines[0].opts}, engines[0].started, engines[0].asked],
        [100, null, 1, 'sf', 'review-retry', {variant: 'chess', multipv: 1, limitKind: 'depth', limitValue: 12, threads: 2, hash: 64}, true, ['b']]);
    await ask(j, 'a3').later;
    eq('JUDGE: ...and the next one uses the same engine', [engines.length, engines[0].asked.length, engines[0].disposed], [1, 2, 0]);
    j.stop();
    eq('JUDGE: stop() frees it', engines[0].disposed, 1);
    await ask(createJudge(), 'Nf3', {...Q, opts: {limitKind: 'time', limitValue: 1e9}}).later;
    eq('JUDGE: an unbounded review has no budget to reuse: depth 16', [engines[1].opts.limitKind, engines[1].opts.limitValue], ['depth', 16]);

    let free; answer = () => new Promise(r => { free = () => r({lines: [{cp: 100}]}); });
    const k = createJudge(), first = ask(k, 'Nf3').later;
    await new Promise(r => setTimeout(r, 0)); const freeFirst = free; k.stop(); freeFirst();
    eq('JUDGE: an answer that comes after stop() says so instead of a grade', (await first) === undefined, true);
    const one = ask(k, 'Nf3').later; await new Promise(r => setTimeout(r, 0)); const freeOne = free;
    const two = ask(k, 'a3').later; await new Promise(r => setTimeout(r, 0)); freeOne(); free();
    eq('JUDGE: ...and so does one that a later move overtook', [(await one) === undefined, (await two).cp], [true, 100]);
    {   // the engine is still starting when the next move comes, and the caller's board goes on
        let up; boot = new Promise(r => { up = r; }); answer = async () => ({lines: [{cp: 100}]});
        const s = createJudge(), at = engines.length, chess = new Chess('chess', FEN), mv = chess.move('Nf3'), played = chess.fen();
        const a = s.judge(Q, mv, chess).later, b = s.judge(Q, mv, chess).later; chess.move('Nxh5'); up(); boot = null;
        eq('JUDGE: a move made while the engine starts waits for it, and is searched as it was played', [(await a) === undefined, (await b)?.cp, engines.length - at, engines[at].fen === played], [true, 100, 1, true]);
        s.stop();
    }
    {   // practising: one mistake after the other, from games reviewed on different budgets
        answer = async () => ({lines: [{cp: 100}]});
        const p = createJudge('review-practice'), at = engines.length;
        await ask(p, 'Nf3').later; p.cancel(); await ask(p, 'a3').later;
        eq('JUDGE: cancel() between two questions keeps the engine, and stops nothing where no search is out', [engines.length - at, engines[at].asked.length, engines[at].stopped, engines[at].disposed], [1, 2, 0, 0]);
        answer = () => new Promise(r => { free = () => r({lines: [{cp: 100}]}); });
        const out = ask(p, 'Nf3').later; await new Promise(r => setTimeout(r, 0)); p.cancel(); free();
        eq('JUDGE: ...and a search under way is stopped, its answer dropped', [await out, engines[at].stopped, engines[at].disposed], [undefined, 1, 0]);
        answer = async () => ({lines: [{cp: 100}]});
        await ask(p, 'Nf3', {...Q, opts: {...Q.opts, limitValue: 18}}).later;
        eq('JUDGE: a game with another budget gets its own engine, and the old one is freed', [engines.length - at, engines[at].disposed, engines[at + 1].opts.limitValue], [2, 1, 18]);
        p.stop();
        eq('JUDGE: leaving the practice frees it', engines[at + 1].disposed, 1);
    }
    answer = async () => { throw new Error('dead'); };
    const before = engines.length, dead = await ask(k, 'Nf3').later, held = engines[before - 1].disposed; answer = async () => ({lines: []});
    eq('JUDGE: an engine that fails gives no score, is dropped, and the next move starts another', [dead, held, await ask(k, 'Nf3').later, engines.length - before], [null, 1, null, 1]);

    // the opponent's last move matters: a recapture is not brilliant, and a gift not taken is a Miss
    const take = {...Q, fen: 'rnbqkb1r/ppp1pppp/8/3n4/8/2N5/PPPP1PPP/R1BQKBNR w KQkq - 0 4', lines: [{cp: 120, pv: ['c3d5']}], uci: 'a2a3', after: -200};
    const seen = [], real = Core.gradeAttempt; c.MephistoReviewCore.gradeAttempt = (o) => { seen.push([o.isRecapture, o.prevLost, o.rating]); return real(o); };
    ask(k, 'Nxd5', {...take, prevCapture: 'd5', prevLost: 12, rating: 2000}); ask(k, 'Nxd5', {...take, prevCapture: null}); ask(k, 'a3', {...take, prevCapture: 'a3'});
    eq('JUDGE: a capture on the square the opponent just captured on is a recapture', seen, [[true, 12, 2000], [false, 0, 1500], [false, 0, 1500]]);
    k.stop();
})().catch(e => { fails++; console.log('FAIL JUDGE threw: ' + (e && e.stack || e)); });
