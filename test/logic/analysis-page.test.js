// Logic checks: the Analysis page as a whole. The real analysis.js and large-board.js run on the page's real
// HTML (test/fake-page.js) with stand-in engines that write down every load, search, stop and dispose.
// Run alone with: node test/logic/analysis-page.test.js
const {vm, source, largeBoardSource, ANALYSIS_FILES, chessWorld, ok, eq} = require('./harness');
const {fakePage, fakeWindow, moduleBody, sink} = require('../fake-page');

const PAGE = 'src/options/pages/analysis/', HTML = source(PAGE + 'analysis.html');
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// One visit to the page. `conf`: stored settings. `hold(id)`: true for an engine whose start() waits for land().
// `log`: what the engines did, as '<n>:<engine> <what>' with n counting the engines built.
async function visit(conf = {}, {hold = () => false} = {}) {
    const P = fakePage(HTML), log = [], built = [], timers = [];
    let now = 0;
    class Engine {
        constructor(id, opts, client) {
            Object.assign(this, {id, opts: {...opts}, client, sent: [], listeners: [], n: built.push(this)});
            this.name = `${this.n}:${id}`;
        }
        say(what) { log.push(`${this.name} ${what}`); }
        async start() {
            this.say('load');
            if (hold(this.id)) await new Promise((land, fail) => Object.assign(this, {land, fail}));
        }
        send(line) { this.sent.push(line); }
        async configure(o) { Object.assign(this.opts, o); this.say('configure ' + JSON.stringify(o)); }
        async isready() {}
        // the human nets: the first legal moves, equally likely. A match's engine thinks until it is stopped.
        async analyse(fen) {
            this.say('ask');
            if (/match/.test(this.client)) return new Promise(r => { this.answer = r; });
            if (hold('pass ' + this.id)) await new Promise(r => { this.pass = r; });
            const ms = new w.Chess('chess', fen).moves({verbose: true});
            return {lines: ms.slice(0, this.opts.multipv).map(m => ({pv: [m.from + m.to], prob: 1 / ms.length, cp: 0})), depth: 1};
        }
        startInfinite(fen, turn, onUpdate, o) {
            this.say('search ' + fen);
            this.emit = (res) => onUpdate({lines: [], nodes: 0, done: false, ...res});
            this.budget = o;
            return {stop: async () => { this.say('stop'); await this.drain; }};   // `drain`: the wait for the bestmove
        }
        stopSearch() { this.say('stop'); this.answer?.({lines: []}); }
        dispose() { this.say('dispose'); this.disposed = true; this.fail?.(new Error('engine disposed')); }
    }
    const visiting = new AbortController();   // ends as options.js ends it, when the page is left
    const store = new Map(Object.entries({an_human: '', ...conf}).map(([k, v]) => [k, JSON.stringify(v)]));
    const w = chessWorld({
        document: P.doc, window: fakeWindow(), location: {hash: '#analysis'}, navigator: {}, console,
        MutationObserver: function () { return sink; }, Event: class { constructor(type) { this.type = type; } },
        MephistoConfig: {get: (k) => store.get(k), set: (k, v) => store.set(k, v)},
        MephistoPolyglot: {bufferLookup: () => []}, MephistoBoard: () => ({position() {}}),
        chrome: {runtime: {lastError: null, getURL: (p) => p, connect: () => sink,
            // no tablebase: an error at once, or no answer at all when the test holds it
            sendMessage: (m, cb) => { if (m.tablebaseLookup) { log.push('tablebase'); if (hold('tablebase')) return; } cb?.({error: 'none'}); }}},
        fetch: async () => ({ok: false}), requestAnimationFrame: (f) => setImmediate(f),
        setTimeout: (f, ms) => timers.push({f, at: now + ms, on: true}), clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].on = false; },
        setInterval: () => 0, clearInterval() {},
        wirePgnDrop: (zone, el, onText) => { w.drop = onText; },
        refreshLimitWarnings() {}, __define: (m) => { w.module = m; },
    }, ['src/scripts/classify-core.js', 'src/options/pages/review/review-core.js']);
    vm.runInContext(`(() => { ${source('src/options/util/engines.js')} })()`, w);
    // Fairy as large-board.js asks it: `d` prints the position, `go perft 1` lists its moves (c3c4 in any)
    class Fairy extends Engine {
        send(line) {
            super.send(line);
            const [, fen, moves] = /^position fen (.+?)(?: moves (.*))?$/.exec(line) || [];
            if (fen) this.at = fen.replace(/ ([wb]) /, (m, t) => ` ${(moves?.split(' ').length ?? 0) % 2 ? (t === 'w' ? 'b' : 'w') : t} `);
            const out = {d: ['Fen: ' + this.at, 'Checkers: '], 'go perft 1': ['c3c4: 1', 'Nodes searched: 1']}[line] || [];
            if (out.length) setImmediate(() => out.forEach(l => this.listeners.slice().forEach(f => f({kind: 'line', line: l}))));
        }
        once(pred) { return new Promise(r => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); r(m); } }; this.listeners.push(f); }); }
    }
    w.MephistoEngines = {...w.MephistoEngines, WasmEngine: Fairy, makeEngine: (id, opts, client) => new Engine(id, opts, client), nativeHostAvailable: async () => true};
    const shared = 'showLargeGame, hideLargeGame, pauseLargeGame, resumeLargeGame, $, esc, storedOr, setCfg, saveBlob, inlineText, inlineImage, FILE_BOARD_CSS, tr, nodesText, numText, lineRow, noteRow, setLineRows, wireLineRows';
    vm.runInContext(`var {${shared}} = (() => { ${largeBoardSource()}; return {${shared}}; })();`, w);
    vm.runInContext(`(() => { ${source('src/options/util/rows.js').replace('export function', 'function')}\nbuildRows(document); })()`, w);   // as options.js does with every page
    vm.runInContext(source('src/i18n/i18n.js'), w);
    w.MephistoI18n.apply = () => {};
    // the real base class; only what the store would fill in is left out
    vm.runInContext(moduleBody(source('src/options/util/SettingsPage.js')).body.replace('export class SettingsPage', 'var SettingsPage = class'), w);
    vm.runInContext('Object.assign(SettingsPage.prototype, {registerFormElement() {}, pullConfigValues() {}, wireFilter() {}});', w);
    vm.runInContext(moduleBody(ANALYSIS_FILES.slice(2).map(f => source(f)).join('\n')).body, w);
    const run = (code) => vm.runInContext(code, w);
    const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
    const page = {leave: () => visiting.abort(), w, P, log, built, run, settle, $: (id) => P.byId[id],
        stored: (k) => JSON.parse(store.get(k) ?? 'null'),
        // what was logged since the last call, once everything that can go on has gone on
        since: async () => { await settle(); return log.splice(0); },
        pick: (id, value) => { P.byId[id].value = value; const key = id.replace(/_(select|input|range)$/, ''); if (key !== id) store.set(key, JSON.stringify(value)); P.byId[id].dispatchEvent({type: 'change'}); },
        tick: async (ms) => { now += ms; for (const t of timers) if (t.on && t.at <= now) { t.on = false; t.f(); } await settle(); }};
    await w.module.page.onInit(visiting.signal);
    await settle();
    return page;
}
const fenOf = (line) => line.replace(/^.*? search /, '');

(async () => {
    // ---- a burst of changes is one search: only the newest call of the queue runs ----
    {
        const p = await visit();
        eq('the page opens with one engine and one search', await p.since(), ['1:stockfish-18-nnue load', '1:stockfish-18-nnue search ' + START]);
        p.pick('an_variant_select', 'crazyhouse');
        eq('a variant change searches once, on the new engine; the old one never gets the new variant\'s position', await p.since(),
           ['1:stockfish-18-nnue stop', '1:stockfish-18-nnue dispose', '2:fairy-stockfish-14-nnue load',
            '2:fairy-stockfish-14-nnue search rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[] w KQkq - 0 1']);
    }
    {
        const p = await visit({an_human: 'maia3', an_engine2: 'stockfish-11-hce'});
        p.$('an_pgn').value = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7';
        p.$('an_load').click();
        await p.since();
        for (let i = 0; i < 10; i++) p.$('an_next').click();
        const log = await p.since(), at = p.run('positions[cursor].fen');
        eq('ten quick steps search each engine once, the last position', log.filter(l => / search /.test(l)).map(l => [l.split(' ')[0], fenOf(l) === at]),
           [['1:stockfish-18-nnue', true], ['2:stockfish-11-hce', true]]);
        ok('...load no engine again, and sweep the ratings of that position only', !log.some(l => / load| dispose/.test(l))
           && log.filter(l => /maia3 ask/.test(l)).length <= 22, log.filter(l => /maia3 ask/.test(l)).length);
    }
    // ---- nobody looks: the budget of a page that was only opened, and a search without a limit in a hidden tab ----
    {
        const searches = (log) => log.map(l => l.split(' ')[1]).filter(w => w === 'search' || w === 'stop');
        const p = await visit();
        p.built[0].emit({depth: 18, lines: [{pv: ['e2e4'], cp: 30, depth: 18}]});
        await p.since(); await p.tick(29000); const early = searches(await p.since()); await p.tick(1500);
        eq('with no search time stored the search ends after 30 s and says so', [early, searches(await p.since()), p.$('an_engine_meta').textContent], [[], ['stop'], 'depth 18 · done (30s)']);
        const hide = async (q, hidden, ms = 0) => { q.w.document.hidden = hidden; q.P.L.visibilitychange.forEach(f => f({})); await q.tick(ms); return searches(await q.since()); };
        const away = async (conf, before = () => {}) => { const q = await visit(conf); before(q); await q.since(); return [await hide(q, true, 59000), await hide(q, false), await hide(q, true, 61000), await hide(q, false), await hide(q, false)]; };
        eq('without a limit it stops a minute after the tab is hidden, on both columns, and goes on when it is back; a shorter look away changes nothing',
           [await away({an_time: 61}), await away({an_time: 61, an_engine2: 'stockfish-11-hce'})], [[[], [], ['stop'], ['search'], []], [[], [], ['stop', 'stop'], ['search', 'search'], []]]);
        const quiet = [[], [], [], [], []];
        eq('a depth, a time that is still running and a match are left alone', [await away({an_time: 61, an_limit_kind: 'depth', an_depth: 30}), (await away({an_time: 60})).flat().includes('search'), (await away({an_time: 61}, q => q.run('match = {running: true, engines: []}'))).flat()], [quiet, false, []]);
        const g = await away({an_game: 'shogi', an_time: 61}, q => q.tick(300));
        eq('shogi and xiangqi pause and go on the same way', g.map(l => l.join()), ['', '', 'stop', 'search', '']);
        const left = await visit({an_time: 61}); await left.since(); left.w.document.hidden = true; left.P.L.visibilitychange.forEach(f => f({})); left.leave(); await left.since(); await left.tick(61000);
        eq('a page that was left has nothing to pause', await left.since(), []);
    }
    // ---- an engine that cannot start: its column stops claiming a search, the status line says why, a later step tries again ----
    for (const [id, col] of [['stockfish-18-nnue', 'an_engine'], ['stockfish-11-hce', 'an_engine2']]) {
        let hold = true;
        const p = await visit({an_engine2: 'stockfish-11-hce'}, {hold: (e) => hold && e === id});
        p.built.find(e => e.id === id).fail(new Error('no memory'));
        await p.since();
        eq(`${col}: the column of an engine that did not start says so`, [p.$(`${col}_meta`).textContent,
            /no memory/.test(p.$('an_status').textContent), p.$('an_status').className], ['not running', true, 'an-status an-err']);
        p.run('render()');
        ok('...in its lines too, also when the page is drawn again', /not running/.test(p.$(`${col}_lines`).innerHTML), p.$(`${col}_lines`).innerHTML);
        hold = false;
        p.run("playUci('e2e4')");
        ok('...and the next position loads it again', (await p.since()).some(l => l.endsWith(`${id} load`)));
    }
    // ---- Chess960: a native pick is run as a WASM build in both columns (the native hosts drop 960 castling rights) ----
    {
        const p = await visit({an_variant: 'fischerandom', an_engine: 'sf-native', an_engine2: 'fairy-native'});
        eq('Chess960 replaces a native engine in either column', p.built.map(e => e.id), ['stockfish-19-nnue', 'fairy-stockfish-14-nnue']);
    }
    // ---- a step past either end, or a click on the current move, leaves the running search alone ----
    {
        const p = await visit();
        p.$('an_pgn').value = '1. e4 e5';
        p.$('an_load').click();
        await p.since();
        const key = (key) => p.P.L.keydown.forEach(f => f({key, target: p.P.doc.body, preventDefault() {}}));
        p.$('an_prev').click(); p.$('an_first').click(); key('ArrowLeft');
        eq('back from the start position does nothing', await p.since(), []);
        p.$('an_last').click();
        eq('...and End goes to the last move', (await p.since()).map(l => / search /.test(l) && fenOf(l)).filter(Boolean), [p.run('positions[2].fen')]);
        p.$('an_next').click(); p.$('an_last').click(); key('ArrowRight');
        p.$('an_moves').querySelector(`[data-node="${p.run('treeNode.id')}"]`).click();
        eq('forward from the last move, or a click on it in the list, does nothing', await p.since(), []);
        key('ArrowLeft');
        eq('an arrow key that moves still searches', (await p.since()).filter(l => / search /.test(l)).length, 1);
        const cell = p.$('an_moves').querySelectorAll('[data-node]')[1];
        cell.click();
        ok('a click in the move list marks the clicked move, and no other', p.run('cursor') === 2 && p.P.all.filter(e => e.classes.has('an-sel')).map(e => e.dataset.node).join() === cell.dataset.node
           && p.$('an_moves').querySelectorAll('.an-sel').length === 1, p.$('an_moves').innerHTML);
    }
    // ---- back on a position analysed before: its deeper answer stays, and a finished depth is not searched again ----
    {
        const p = await visit({an_limit_kind: 'depth', an_depth: 22});
        const line = (depth, cp, done) => ({depth, done, lines: [{pv: ['e2e4'], cp, depth}]});
        const [e] = p.built, meta = () => p.$('an_engine_meta').textContent, rows = () => p.$('an_engine_lines').children.map(r => r.innerHTML).join();
        p.$('an_pgn').value = '1. e4 e5';
        p.$('an_load').click();
        await p.since();
        eq('a depth budget goes to the engine', e.budget.depth, 22);
        e.emit(line(22, 31, true));
        p.$('an_next').click(); await p.since();
        p.$('an_prev').click();
        eq('a depth already reached is shown as done, with no search', [(await p.since()).filter(l => / search /.test(l)), meta(), /\+0\.31/.test(rows())], [[], 'depth 22 · done', true]);
        p.run("setCfg('an_depth', 30)");
        p.$('an_next').click(); await p.since(); p.$('an_prev').click(); await p.since();
        e.emit(line(1, -500));
        eq('a deeper budget searches again, and depth 1 does not replace depth 22', [e.budget.depth, meta(), /\+0\.31/.test(rows())], [30, 'depth 22', true]);
        e.emit(line(23, 40));
        eq('...until the search is deeper', [meta(), /\+0\.40/.test(rows())], ['depth 23', true]);
    }
    {
        // the same board with other pieces in hand is another position: the answer of one is not shown for the other
        const p = await visit({an_variant: 'crazyhouse', an_engine: 'fairy-stockfish-14-nnue', an_limit_kind: 'depth', an_depth: 10});
        p.$('an_pgn').value = '1. e4 d5 2. exd5 Qxd5';
        p.$('an_load').click();
        p.$('an_last').click();
        await p.since();
        p.built[0].emit({depth: 10, done: true, lines: [{pv: ['P@e4'], cp: 77, depth: 10}]});
        p.run("Object.assign(positions[cursor], {holdings: {w: '', b: 'p'}}); go(cursor)");
        eq('crazyhouse: with an empty pocket the position is searched anew', [(await p.since()).filter(l => / search /.test(l)).length, /\+0\.77/.test(p.$('an_engine_lines').innerHTML)], [1, false]);
    }
    // ---- another engine picked while the queue waits for the second one: the old one's answers are not the new one's ----
    for (const [conf, name] of [[{an_limit_kind: 'depth', an_depth: 20}, 'depth budget'], [{an_time: 5}, 'time budget']]) {
        const p = await visit({an_engine2: 'stockfish-11-hce', ...conf}, {hold: (id) => id === 'stockfish-11-hce'});
        await p.since();
        const line = (depth, cp, done) => ({depth, done, lines: [{pv: ['e2e4'], cp, depth}]}), text = () => p.$('an_engine_lines').innerHTML;
        const [old, second] = p.built;
        old.emit(line(20, 77, true));
        p.pick('an_engine_select', 'stockfish-19-nnue');
        await p.settle();
        old.emit(line(20, 77, true));
        second.land();
        const log = await p.since();
        eq(`${name}: the new engine searches the position itself, and its column has none of the old lines`,
           [log.filter(l => /^3:.* search /.test(l)).length, /\+0\.77/.test(text())], [1, false]);
        p.built[2].emit?.(line(3, 12));
        eq('...and its first line is shown', [/\+0\.12/.test(text()), p.$('an_engine_meta').textContent], [true, 'depth 3']);
    }
    {
        const p = await visit({an_engine2: 'stockfish-11-hce', an_limit_kind: 'depth', an_depth: 20});
        const line = {depth: 20, done: true, lines: [{pv: ['e2e4'], cp: 77, depth: 20}]};
        await p.since();
        let drained;
        p.built[0].drain = new Promise(r => { drained = r; });
        p.pick('an_engine2_select', 'stockfish-19-nnue');
        p.built[1].emit(line);
        drained();
        eq('the second engine\'s column goes the same way', [(await p.since()).filter(l => /^3:.* search /.test(l)).length, /\+0\.77/.test(p.$('an_engine2_lines').innerHTML)], [1, false]);
    }
    // ---- the rows of a search, redrawn while someone uses them ----
    {
        const p = await visit();
        await p.since();
        const host = p.$('an_engine_lines'), e = p.built[0], doc = p.P.doc;
        const draw = (...ucis) => e.emit({lines: ucis.map(u => ({pv: [u], cp: 10, depth: 9})), depth: 9});
        const rows = () => host.children.map(r => [r.dataset.uci, /<span class="an-lmove">(\w+)/.exec(r.innerHTML)?.[1]]);
        const on = (type, target, more) => host.dispatchEvent({type, target, ...more}), last = () => p.run('treeNode.san ?? "start"');
        draw('e2e4', 'd2d4', 'g1f3');
        const [first, second] = host.children;
        second.focus();
        draw('d2d4', 'c2c4', 'g1f3');
        eq('a redraw writes into the rows that are there, so the press and the focus on one survive it',
           [host.children[0] === first, doc.activeElement === second, rows()], [true, true, [['d2d4', 'd4'], ['c2c4', 'c4'], ['g1f3', 'Nf3']]]);
        draw('d2d4');
        ok('...and with fewer rows the focus goes to the last one', host.children.length === 1 && doc.activeElement === host.children[0]);
        on('click', host.children[0]);
        const played = [last()];
        await p.since();
        draw('g8f6', 'd7d5');
        let kept = 0;
        const key = (key, target) => on('keydown', target, {key, preventDefault() { kept++; }});
        key('a', host.children[1]);
        key('Enter', host.children[1]); played.push(last(), kept);
        await p.since();
        draw('c2c4', 'g1f3');
        key(' ', host.children[1]); played.push(last(), kept);
        await p.since();
        draw('g8f6');
        for (const f of p.P.L.keydown) f({key: ' ', target: null, preventDefault() { kept++; }});
        played.push(last(), kept);
        eq('a click, Enter and Space play the row, another key nothing, and Space elsewhere the first row', played, ['d4', 'd5', 1, 'Nf3', 2, 'Nf6', 3]);
    }
    // ---- a press on a row that another move takes before the release ----
    {
        const p = await visit();
        await p.since();
        const host = p.$('an_engine_lines'), draw = (...ucis) => p.built[0].emit({lines: ucis.map(u => ({pv: [u], cp: 10, depth: 9})), depth: 9});
        const on = (type, target, detail) => host.dispatchEvent({type, target, detail}), last = () => p.run('treeNode.san ?? "start"');
        draw('e2e4', 'g1f3');
        on('pointerdown', host.children[1]);
        draw('g1f3', 'd2d4');
        on('click', host.children[1], 1);
        const played = [last()];
        p.run('go(0)'); await p.since();
        draw('e2e4', 'd2d4');
        on('click', host.children[1], 0);
        eq('the move under the pointer at the press is played; a click without a pointer plays the row', [...played, last()], ['Nf3', 'd4']);
    }
    // ---- three men on the board: the human answer draws the position a second time ----
    {
        const p = await visit({an_human: 'maia'}, {hold: (id) => id === 'tablebase'});
        await p.since();
        p.$('an_pgn').value = '8/8/8/8/8/k7/8/K6Q w - - 0 1';
        p.$('an_load').click();
        eq('the tablebase is asked once for a position, however often it is drawn while the answer is out', (await p.since()).filter(l => l === 'tablebase').length, 1);
    }
    // ---- the rating chart of Maia 1 ----
    {
        const p = await visit({an_human: 'maia', an_band: 1500});
        await p.tick(300); await p.settle();
        const nets = () => p.built.filter(e => e.id === 'maia'), asks = (since) => since.filter(l => /maia ask/.test(l)).length;
        const first = await p.since();
        eq('the chart loads nine nets for Maia 1\'s ten bands: the human column\'s own net answers its band',
           [nets().length, asks(first), nets().filter(e => !e.disposed).map(e => [e.client, e.opts.maiaLevel])], [10, 11, [['analysis-human', '1500']]]);
        eq('...twelve moves a band in the chart, five in the column', [p.run(`Object.values([...bandCache.values()][0]).map(l => l.length)`).join(), p.run(`[...humanCache.values()][0].length`)],
           [Array(10).fill(12).join(), 5]);
        p.pick('an_band_select', '1900');
        await p.settle();
        eq('another rating takes the net of that rating, and the chart is drawn again', nets().filter(e => !e.disposed).map(e => e.opts.maiaLevel), ['1900']);
    }
    // ---- a number the running engine takes: its net stays loaded ----
    {
        const p = await visit({an_engine2: 'fairy-stockfish-14-nnue', an_threads: 1, an_wdl: false});
        await p.settle();
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const both = (what) => ['1:stockfish-18-nnue', '2:fairy-stockfish-14-nnue'].map(n => `${n} ${what}`);
        const change = async (id, v) => {
            await p.since(); await p.tick(300); await p.since();
            const el = p.$(id);
            if (typeof v === 'boolean') { p.w.MephistoConfig.set(id.replace(/_checkbox$/, ''), JSON.stringify(v)); el.checked = v; } else { p.w.MephistoConfig.set(id.replace(/_input$/, ''), JSON.stringify(v)); el.value = v; }
            el.dispatchEvent({type: 'change', target: el, isTrusted: true});
            await p.settle(); await p.tick(300);
            return (await p.since());
        };
        const tuned = (o) => [...both('stop'), ...both('configure ' + o), ...both('search ' + START)];
        eq('two threads: both engines stop, are told so and search again, nothing is loaded', await change('an_threads_input', 2), tuned('{"threads":2}'));
        eq('more memory and win/draw/loss go the same way', [await change('an_hash_input', 256), await change('an_wdl_checkbox', true)],
           [tuned('{"hash":256}'), tuned('{"wdl":true}')]);
        eq('win/draw/loss off only hides it', await change('an_wdl_checkbox', false), []);
        eq('less memory builds them again: a WASM memory never shrinks', (await change('an_hash_input', 16)).filter(l => / load/.test(l)).length, 2);
    }
    // ---- a game against the engine: the hidden columns work for nobody ----
    {
        const p = await visit({an_human: 'maia3', an_engine2: 'fairy-stockfish-14-nnue'}, {hold: (id) => id === 'pass maia3'});
        await p.settle();
        const net = p.built.find(e => e.id === 'maia3'), asks = (log) => log.filter(l => /maia3 ask/.test(l)).length;
        const chart = () => p.$('an_bands_meta').textContent;
        net.pass(); await p.since();
        const during = chart();
        p.pick('an_play_select', 'b');
        for (let i = 0; i < 5; i++) { net.pass(); await p.settle(); }
        eq('playing the engine frees the second one and ends the chart after the band it is at; the column\'s own question is the last',
           [during, chart(), asks(await p.since()), p.built.find(e => e.client === 'analysis-b').disposed], ['2/21', '2/21', 1, true]);
        p.pick('an_play_select', '');
        await p.settle();
        net.pass();
        const after = await p.since();
        eq('...the first analysis after the game has both again', [after.filter(l => /fairy.* search/.test(l)).length, chart()], [1, '2/21']);
    }
    {
        const p = await visit({an_human: 'maia'});
        p.w.drop('1. e4 e5');
        await p.since();
        p.pick('an_play_select', 'b');
        await p.since();
        await p.tick(5000);
        eq('...and the chart of the next move, still waiting for its turn, is not swept during the game', (await p.since()).filter(l => /maia/.test(l)), []);
    }
    // ---- a match owns the page: what works on the analysis position is locked until it ends ----
    {
        const p = await visit({an_human: 'maia'});
        p.pick('an_play_select', 'w');
        await p.since();
        const locks = () => ({setup: p.$('an_human_select').closest('[inert]') !== null && p.$('an_load').closest('[inert]') !== null, nets: p.$('an_cmp').hasAttribute('inert'),
            form: ['an_match_run', 'an_match_games', 'an_copy_fen', 'an_copy_pgn', 'an_export'].every(id => p.$(id).disabled),
            stepper: p.$('an_match_games').closest('.set-step').querySelectorAll('.set-step-btn').every(b => b.disabled),
            stop: !p.$('an_match_stop').disabled, playing: p.$('an-board').classes.has('an-playing')});
        const free = {setup: false, nets: false, form: false, stepper: false, stop: false, playing: true};
        eq('before a match nothing is locked', locks(), free);
        p.$('an_match_run').click();
        await p.settle();
        eq('a running match locks Setup, Compare nets, its own form and the copies, and shows its engines\' lines although you play the engine',
           locks(), {setup: true, nets: true, form: true, stepper: true, stop: true, playing: false});
        const root = p.run('treeRoot.id');
        p.w.drop('1. d4 d5');
        ok('...a file dropped on the page is not loaded over it', p.run('treeRoot.id') === root && p.$('an_pgn').value === '');
        p.$('an_match_stop').click();
        await p.settle();
        eq('...and its end gives everything back', locks(), free);
        p.w.drop('1. d4 d5');
        ok('a dropped file loads again after it', p.run('positions.length') === 3);
    }
    {
        const p = await visit({an_game: 'shogi'});
        await p.tick(300);
        await p.since();
        p.pick('an_game_select', 'chess');
        const log = await p.since();
        eq('back from Shogi the chess engine is loaded once', log.filter(l => /18-nnue load/.test(l)).length, 1);
    }
    // ---- the letters and numbers of the large board stand on its wood: below it they were dark on the dark page ----
    for (const game of ['shogi', 'xiangqi']) {
        const p = await visit({an_game: game});
        await p.tick(300);
        const svg = p.$('an_lg_board').innerHTML, [x, y, w, h] = /<rect x="(\S+)" y="(\S+)" width="(\S+)" height="(\S+)" class="an-lg-wood"/.exec(svg).slice(1).map(Number);
        const marks = [...svg.matchAll(/<text x="(\S+)" y="(\S+)" class="an-lg-coord">(\w+)</g)].map(m => [+m[1], +m[2], m[3]]), half = 0.13;   // of the letters' size in analysis.css
        eq(`${game}: every file letter and rank number is drawn on the wood`, [marks.length, marks.filter(([mx, my, t]) =>
            my + half > y + h || my - half < y || mx - 0.57 * half * t.length < x || mx + half > x + w)], [game === 'shogi' ? 18 : 19, []]);
    }
    {
        // the shogi net (159 MB) is still being read when the user picks another game
        const p = await visit({}, {hold: (id) => /large/.test(id)}), large = 'fairy-stockfish-14-large-nnue';
        await p.since();
        p.pick('an_game_select', 'shogi');
        await p.since();
        p.pick('an_game_select', 'xiangqi');
        eq('Shogi picked by mistake: Xiangqi loads at once, without waiting for the shogi net', await p.since(), [`2:${large} dispose`, `3:${large} load`]);
        eq('...and the line under the board is Xiangqi\'s, not the dropped engine\'s', p.$('an_lg_status').textContent, 'Loading the large-board engine…');
        p.pick('an_game_select', 'chess');
        eq('...back to chess drops it the same way', (await p.since()).filter(l => /large/.test(l)), [`3:${large} dispose`]);
    }
    {
        const p = await visit({an_game: 'shogi', an_time: 5, an_lines: 3});
        await p.tick(300);
        p.w.MephistoConfig.set('an_lines', '5');
        p.$('an_lines_input').dispatchEvent({type: 'change'});
        await p.settle();
        eq('Shogi takes a new number of lines without loading its net again', [p.built.length, p.built[0].opts.multipv, (await p.since()).slice(-3).map(l => l.split(' ').slice(1, 3).join(' '))],
           [1, 5, ['stop', 'configure {"multipv":5}', 'search ' + p.built[0].at.split(' ')[0]]]);
        const e = p.built.at(-1), sent = () => e.sent.splice(0).map(l => l.replace(/fen .* moves/, '... moves').replace(/fen .*/, '...'));
        let drained;
        e.emit({depth: 9, lines: [{pv: ['c3c4'], cp: 20, depth: 9}]});
        e.drain = new Promise(r => { drained = r; });
        sent(); p.log.length = 0;
        await p.tick(5000);
        p.$('an_lg_lines').dispatchEvent({type: 'click', target: p.$('an_lg_lines').querySelector('[data-uci]')});
        eq('the time is up under Shogi: a move played while the search still drains asks the engine nothing', [await p.since(), sent()], [[`${e.name} stop`], []]);
        drained(); await p.settle();
        eq('...and goes to it once the search has ended', sent(), ['position ... moves c3c4', 'd', 'position ... moves c3c4', 'go perft 1']);
    }
    // ---- a score reads the same in both boards' lines, on the bar and in Game Review: "+0.44", "#-3" ----
    for (const [game, id, pv] of [['chess', 'an_engine_lines', ['e2e4', 'd2d4', 'c2c4', 'g1f3']], ['shogi', 'an_lg_lines', ['c3c4', 'c3c4', 'c3c4', 'c3c4']]]) {
        const p = await visit({an_game: game});
        await p.tick(300);
        p.built.at(-1).emit({depth: 9, lines: [44, -151, 0, -99997].map((cp, i) => ({pv: [pv[i]], cp, depth: 9}))});
        eq(`${game}: the lines' scores`, p.$(id).querySelectorAll('.an-lval').map(e => e.textContent), ['+0.44', '-1.51', '0.00', '#-3']);
        if (game === 'chess') eq('...and the bar has one decimal and no plus', p.$('an_evallabel').textContent, '0.4');
    }
    {
        const p = await visit({an_human: 'maia3', an_band: 1500}), share = (id) => p.$(id).querySelectorAll('.an-lrow').map(e => +(/--an-share:([\d.]+)%/.exec(e.attrs.style) || [])[1]);
        await p.tick(300);
        p.built[0].emit({depth: 9, lines: [{pv: ['e2e4'], cp: 30, depth: 9}, {pv: ['d2d4'], cp: 20, depth: 9}]});
        eq('a human row draws how often people play the move, an engine row does not', [share('an_human_lines').map(Math.round), share('an_engine_lines')], [[5, 5, 5, 5, 5], [NaN, NaN]]);
        p.run("setLineRows($('an_human_lines'), [60, 30, 5, 3, 2].map((n, i) => lineRow(i, '#a8657f', 'e4', '', `${n}%`, 'e2e4', n)).join(''))");
        eq('...also when the next position has as many rows', share('an_human_lines'), [60, 30, 5, 3, 2]);
    }
    {
        const p = await visit({an_lines: 4}), box = p.$('an_lines_input'), [less, more] = box.closest('.set-step').querySelectorAll('.set-step-btn');
        box.value = 4;
        await p.since();
        eq('a number has one - and one +', box.closest('.set-step').querySelectorAll('.set-step-btn').length, 2);
        more.click();
        const one = [box.value, (await p.since()).filter(l => / search /.test(l)).length];
        more.click();
        eq('+ beside a number adds one step and stops at its limit, where it asks the engine nothing', [one, box.value, (await p.since()).length], [[5, 1], 5, 0]);
        less.click();
        eq('...and - takes one off', box.value, 4);
    }
    {
        const p = await visit({an_lines: 4});
        p.pick('an_play_select', 'b');
        await p.settle();
        p.pick('an_game_select', 'shogi');
        await p.settle();
        const loaded = p.built.map(e => [/large/.test(e.id), e.opts.multipv]);
        const beside = () => p.$('an_controls').parentElement.id, shogi = beside();
        p.pick('an_game_select', 'chess');
        await p.settle();
        eq('the budget and the engine settings stand beside the board that is shown', [shogi, beside()], ['an_lg_side', 'an_side']);
        const note = p.$('an_play_text').textContent;
        p.$('an_play_off').click();
        eq('a game against the engine is named over the controls, and its Off button ends it',
           [note, p.$('an_play_select').value, p.$('an-board').classList.contains('an-playing')], ['Play against the engine: I play Black', '', false]);
        eq('Shogi lists the chosen number of lines also when the chess board is set to play', loaded, [[false, 1], [true, 4]]);
    }
    {
        const p = await visit({an_engine2: 'stockfish-11-hce'});
        await p.since();
        p.pick('an_lines_input', 5);
        const log = await p.since();
        eq('a new number of lines reaches both engines, with one search each', log.filter(l => / search /.test(l)).map(l => p.built[l[0] - 1].opts.multipv), [5, 5]);
        // an analysis still in the queue when the page is left must not start one behind the next page
        p.run('go(cursor)');
        p.w.location.hash = '#settings';
        p.leave();
        eq('leaving the page with a search in the queue starts nothing', (await p.since()).filter(l => / load| search /.test(l)), []);
    }
})().catch(e => { fails++; console.log('FAIL the Analysis page checks threw: ' + (e && e.stack || e)); });
