// Logic checks: blocks that read no source file the splitter recognises.
// Run alone with: node test/logic/misc.test.js
const {fs, vm, ROOT, ok, eq} = require('./harness');
// G3: tt-probe.js against a fake React tree: what a bot game and an online game send
{
    const tt = fs.readFileSync(ROOT + '/src/scripts/tt-probe.js', 'utf8');
    const run = (tree) => {
        const ls = {}, ev = [];
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f),
            querySelector: (s) => { tree.walks = (tree.walks ?? 0) + 1; return s === 'canvas' ? tree.canvas : null; },
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        const w = vm.createContext({document: doc, JSON, Map, Set, Object, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            setInterval: () => 0, clearInterval() {}, setTimeout: () => 0});
        vm.runInContext(tt, w);
        const sid = JSON.parse(ev[0].detail).s;
        const ask = () => { const n = ev.length; doc.dispatchEvent({type: sid + 'q'}); const s = ev.slice(n).find(e => e.type === sid + 's'); return s && JSON.parse(s.detail); };
        return {ev, sid, ask};
    };
    const gameTree = (sans) => {
        const positions = new Map([['root', {childIds: sans.length ? ['n0'] : []}]]);
        sans.forEach((s, i) => positions.set('n' + i, {san: s[0], uci: s[1], childIds: i + 1 < sans.length ? ['n' + (i + 1)] : []}));
        return {positions, rootId: 'root'};
    };
    const mkTree = ({machineCtx, boardCtx, asProp = true}) => {
        const subs = [];
        const machine = machineCtx && {_snapshot: {context: machineCtx}, subscribe: (f) => { subs.push(f); return {unsubscribe() {}}; }};
        const board = boardCtx && {_snapshot: {context: Object.assign({parentRef: machine || {_snapshot: {context: {}}}}, boardCtx)},
            subscribe: (f) => { subs.push(f); return {unsubscribe() {}}; }};
        const boardFiber = {memoizedProps: {actor: board}, memoizedState: null};
        const root = {memoizedProps: asProp ? {takePlayActor: machine} : {}, child: boardFiber};
        boardFiber.return = root;
        return {canvas: {'__reactFiber$x': boardFiber}, subs};
    };
    const bot = run(mkTree({
        machineCtx: {game: {state: {fen: 'FENX', activeColor: 'white', whiteClockMs: 60000, blackClockMs: 59000},
                            moves: [{san: 'e4', uci: 'e2e4'}], viewer: {color: 'white', canMove: true}, variant: 'standard'},
                     matchmakingConfig: {increment: '2'}},
        boardCtx: {gameTree: gameTree([['e4', 'e2e4'], ['e5', 'e7e5']])}}));
    ok('G3: tt-probe announces on m9 as type tt', JSON.parse(bot.ev[0].detail).t === 'tt');
    const bp = bot.ask();
    ok('G3: a bot game sends the server fen, the longer optimistic move list, ms clocks, increment and colour',
       bp && bp.fen === 'FENX' && bp.moves.length === 2 && bp.moves[1].uci === 'e7e5' && bp.whiteClockMs === 60000
       && bp.blackClockMs === 59000 && bp.increment === 2 && bp.myColor === 'white' && bp.canMove === true && bp.activeColor === 'white', bp);
    const online = run(mkTree({machineCtx: null,
        boardCtx: {gameTree: gameTree([['d4', 'd2d4']]), playerColor: 'black', variant: 'chess960',
                   parentRef: {_snapshot: {context: {clock: {white: {remainingMs: 1000}, black: {remainingMs: 2000}}, color: 'white'}}}}}));
    const op = online.ask();
    ok('G3: an online game (no .game) sends the standard start, the tree, the parent clocks and no increment',
       op && op.fen === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' && op.moves.length === 1
       && op.whiteClockMs === 1000 && op.blackClockMs === 2000 && op.increment === null && op.myColor === 'black'
       && op.canMove === false && op.activeColor === null && op.variant === 'chess960', op);
    const none = run({canvas: null});
    ok('G3: a page with no canvas answers null', none.ask() === null);
    const t = mkTree({machineCtx: {game: {state: {fen: 'F'}, moves: []}}, boardCtx: {gameTree: gameTree([['e4', 'e2e4']])}});
    const sub = run(t);
    sub.ask();
    const pushes = () => sub.ev.filter(e => e.type === sub.sid + 'u').length;
    t.subs[t.subs.length - 1]();
    t.subs[t.subs.length - 1]();
    ok('G3: tt-probe pushes on a subscription tick only when the move list changed', pushes() === 1, pushes());
    // the canvas is looked up once per walk: one for the query, one for the first list
    const tick = () => { t.subs[t.subs.length - 1](); return [pushes(), t.walks]; }, boardOf = () => t.canvas['__reactFiber$x'].memoizedProps;
    for (let i = 0; i < 100; i++) tick();
    const idle = [pushes(), t.walks];
    boardOf().actor._snapshot.context.gameTree = gameTree([['e4', 'e2e4'], ['e5', 'e7e5']]);
    const moved = [tick(), tick()];
    // the board is mounted anew: the next question finds it, and its first change is pushed once
    const fresh = mkTree({machineCtx: {game: {state: {fen: 'F'}, moves: []}}, boardCtx: {gameTree: gameTree([['d4', 'd2d4']])}});
    boardOf().actor = fresh.canvas['__reactFiber$x'].memoizedProps.actor; sub.ask();
    fresh.subs[0]?.(); fresh.subs[0]?.();
    const asked = [pushes(), t.walks];
    // ...and mounted anew without a question: the old one's next change finds it, once
    const old = boardOf().actor;
    boardOf().actor = mkTree({machineCtx: null, boardCtx: {gameTree: gameTree([['c4', 'c2c4']])}}).canvas['__reactFiber$x'].memoizedProps.actor;
    old._snapshot.context.gameTree = gameTree([]);
    for (let i = 0; i < 5; i++) fresh.subs[0]?.();
    eq('G3: ...and walks the page for the actors only then, not on each tick', [idle, moved, asked, [pushes(), t.walks]], [[1, 2], [[2, 3], [2, 3]], [3, 5], [4, 6]]);
}
// G3: cb-probe.js: the query answer, a bad FEN, and the push on a position change
{
    const cb = fs.readFileSync(ROOT + '/src/scripts/cb-probe.js', 'utf8');
    let fen = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', listener = null;
    const ls = {}, ev = [];
    const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f),
        dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
    const gameKernel = {game: {addOnCurPosChangedListener(f) { listener = f; }}, getCurPos: () => ({toFEN: () => fen})};
    const w = vm.createContext({document: doc, JSON, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
        window: {V35s: {gameKernel}}, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0});
    vm.runInContext(cb, w);
    const ann = JSON.parse(ev[0].detail);
    ok('G3: cb-probe announces on m9 as type cb', ev[0].type === 'm9' && ann.t === 'cb' && /^n/.test(ann.s));
    const ask = () => { const n = ev.length; doc.dispatchEvent({type: ann.s + 'q'}); return JSON.parse(ev.slice(n).find(e => e.type === ann.s + 's').detail); };
    const a = ask();
    ok('G3: a query answers {fen, geo}, geo null without a board window', a && a.fen === fen && a.geo === null, a);
    ok('G3: ...and subscribes to the model once', typeof listener === 'function');
    fen = 'not a fen';
    ok('G3: a model FEN that is not a FEN answers null', ask() === null);
    fen = '8/8/8/8/8/8/8/k6K b - - 0 1';
    const n = ev.length;
    listener();
    const pushed = ev.slice(n).filter(e => e.type === ann.s + 'u').map(e => JSON.parse(e.detail));
    ok('G3: a position change pushes the new fen on the update channel', pushed.length === 1 && pushed[0].fen === fen, pushed);
}
// G3: key-guard.js: a hook that arrives after the guard is still called, and events pass whole
{
    const reg = [];
    const g = vm.createContext({window: {addEventListener: (t, f, cap) => reg.push([t, f, cap])}});
    g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/key-guard.js', 'utf8'), g);
    ok('G3: key-guard registers exactly twelve capture listeners, one per type', reg.length === 12 && new Set(reg.map(r => r[0])).size === 12 && reg.every(r => r[2] === true));
    const got = [];
    g.MephistoPanelTextGuard = (e) => got.push(e);
    const evt = {type: 'paste', id: 7};
    reg.find(r => r[0] === 'paste')[1](evt);
    ok('G3: the hook is looked up at event time and receives the very event object', got.length === 1 && got[0] === evt);
}
// G5: syzygy.js table names, dependency closure, the 50-move verdict and lichess ordering
{
    const c = vm.createContext({});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/syzygy.js', 'utf8'), c);
    const S = c.MephistoSyzygy;
    ok('G5: normalizeTablename puts the stronger side first and sorts each side K Q R B N P',
       S.normalizeTablename('KvKQ') === 'KQvK' && S.normalizeTablename('KNQvKR') === 'KQNvKR' && S.normalizeTablename('KQvK', true) === 'KvKQ',
       [S.normalizeTablename('KvKQ'), S.normalizeTablename('KNQvKR'), S.normalizeTablename('KQvK', true)]);
    ok('G5: normalizeTablename keeps the crossed comparison: the side with fewer men but stronger pieces stays first in KRvKPP',
       S.normalizeTablename('KPPvKR') === S.normalizeTablename('KRvKPP'), [S.normalizeTablename('KPPvKR'), S.normalizeTablename('KRvKPP')]);
    const miss = new S.MissingTableError('dtz', 'KRPvKR');
    ok('G5: a missing table names its kind, its table and the file that holds it', [miss.kind, miss.table, miss.file].join() === 'dtz,KRPvKR,KRPvKR.rtbz'
       && new S.MissingTableError('wdl', 'KQvK').file === 'KQvK.rtbw', miss);
    ok('G5: halfmoveCategory turns a win past the 50-move edge into a cursed win and a loss into a blessed loss',
       S.halfmoveCategory('win', 60, 50) === 'cursed-win' && S.halfmoveCategory('loss', -60, 50) === 'blessed-loss' && S.halfmoveCategory('draw', 0, 99) === 'draw');
    ok('G5: halfmoveCategory leaves the verdict at clock 0, inside the edge, with no dtz, and on a mate',
       S.halfmoveCategory('win', 120, 0) === 'win' && S.halfmoveCategory('win', 50, 50) === 'win' && S.halfmoveCategory('win', null, 90) === 'win' && S.halfmoveCategory('loss', -1, 100, true) === 'loss');
    const sorted = S.sortMovesLikeLichess([
        {uci: 'draw', category: 'draw', dtz: 0}, {uci: 'slow', category: 'loss', dtz: -30, zeroing: false},
        {uci: 'fast', category: 'loss', dtz: -3, zeroing: false}, {uci: 'zero', category: 'loss', dtz: -40, zeroing: true},
        {uci: 'mate', category: 'loss', dtz: -1, checkmate: true}, {uci: 'bad', category: 'win', dtz: 5}, {uci: 'unk', category: 'unknown', dtz: 0}]).map(m => m.uci);
    ok('G5: sortMovesLikeLichess ranks by category, then mate, then a zeroing move while winning, then the fastest win (dtz closest to zero)',
       sorted.join() === 'mate,zero,fast,slow,draw,bad,unk', sorted);
    const dtm = S.sortMovesLikeLichess([{uci: 'a', category: 'loss', dtz: -3, dtm: -9}, {uci: 'b', category: 'loss', dtz: -5, dtm: -3}]).map(m => m.uci);
    ok('G5: when every move has a mate distance it outranks dtz', dtm.join() === 'b,a', dtm);
}

{
    // declSrc: the by-name extractor the slice checks use. A whole function, a one-line const, and a
    // throw (never a silent first match) for a missing or twice-declared name.
    const {declSrc} = require('./harness');
    const src = 'const A = 1;\nfunction f(x) {\n    if (x) {\n        return 1;\n    }\n    return 2;\n}\n\nfunction g() { return 3; }\nfunction d() {}\nfunction d() {}\n';
    eq('declSrc: a whole function, closing brace included', declSrc(src, 'f'), 'function f(x) {\n    if (x) {\n        return 1;\n    }\n    return 2;\n}');
    eq('declSrc: a one-line declaration', [declSrc(src, 'A'), declSrc(src, 'g')], ['const A = 1;', 'function g() { return 3; }']);
    const throws = (n) => { try { declSrc(src, n); return false; } catch { return true; } };
    eq('declSrc: a missing or twice-declared name throws', [throws('nope'), throws('d')], [true, true]);
}

{
    // declSrc never cuts a declaration short where the indent lies: a column-0 template literal or
    // comment, a multi-line parameter list, a chain continued on the next line. A regex character
    // in the name is literal.
    const {declSrc} = require('./harness');
    const tpl = 'function a() {\n    const s = `\nline\n`;\n// note\n    return s;\n}';
    const params = 'function b(\n    p,\n    q\n) {\n    return p;\n}';
    const chain = 'const c = foo\n.bar()\n.baz();\nconst z = 1;';
    eq('declSrc: template literal and column-0 comment stay inside', declSrc(tpl, 'a'), tpl);
    eq('declSrc: a multi-line parameter list keeps its body', declSrc(params, 'b'), params);
    eq('declSrc: a chain continued on the next line', declSrc(chain, 'c'), 'const c = foo\n.bar()\n.baz();');
    let threw = false; try { declSrc('function aXb() {}', 'a.b'); } catch { threw = true; }
    eq('declSrc: `.` in a name matches only a dot', threw, true);
}
