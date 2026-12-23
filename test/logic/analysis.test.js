// Logic checks: the Analysis page.
// Run alone with: node test/logic/analysis.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc} = require('./harness');
// Whole declarations by name, in source order, so a check does not hang on comment text.
const decls = (src, ...names) => names.map((n) => declSrc(src, n)).join('\n') + '\n';
// The declaration a source head such as 'function name(' starts.
const declOf = (src, head) => declSrc(src, head.match(/\b(?:function\*?\s+|const\s+|let\s+|var\s+|class\s+)([\w$]+)/)[1]) + '\n';

// ---- analysis runs until you move on, and sweeps every rating band ---------------------------
{
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const eng = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const pins = [
        ['the driver can search without a budget, or to a depth',
            /startInfinite\(fen, turn, onUpdate, opts = \{\}\)/.test(eng)],
        ['...and uncapped really is `go infinite`, capped really is `go depth`',
            /this\.send\(this\.isMaia\(\) \? 'go' : \(capDepth \? `go depth \$\{capDepth\}` : 'go infinite'\)\);/.test(eng)],
        // 3.1.255: stop() now RESOLVES on bestmove -- a search told to stop keeps emitting until
        // then, and those lines describe the previous position
        ['...and stopping waits for the engine to really stop', /this\.send\('stop'\);\n\s+return done;/.test(eng)],
        // 3.1.290: a depth-capped search that already answered must not wait 8s for a second bestmove
        ['...unless the engine already answered', /this\.isMaia\(\) \|\| finished\b/.test(eng)],
        ['the depth setting has its own key, so switching units never reinterprets a number',
            /an_depth: 22/.test(aj) && /an_limit_kind: 'time'/.test(aj)],
        ['moving on waits for the old search before starting the new one',
            /function stopSearch\(\)/.test(aj) && /await stopSearch\(\);/.test(aj)],
        // the engine is fed engineFen(pos) -- the node's full state (crazyhouse pockets, 3check
        // counts) -- while the page keys its caches by the plain fen the board renders
        ['results stream in rather than arriving once', /startInfinite\(engineFen\(pos\), pos\.turn, \(res\) =>/.test(aj)],
        ['Maia 1 sweeps its own bands', /: MAIA_BANDS\.slice\(\);/.test(aj)],
        // The steps used to be spelled out here AND in the review page. They moved to engines.js
        // when Maia 2 was added, because the two nets do not take the same dial -- the values
        // themselves are pinned in the human-models section below.
        ['the dial models sweep the steps engines.js gives them',
            /takesRating\(kind\) \? ratingSteps\(kind\) : MAIA_BANDS\.slice\(\)/.test(aj)],
        ['the Maia 3 sweep reuses one net rather than loading twenty-one',
            /setoption name SelfElo value \$\{band\}/.test(aj) && /shared\?\.dispose/.test(aj)],
        ['a sweep whose position left the board is dropped', /run !== bandRun/.test(aj)],
    ];
    for (const [name, ok] of pins) {
        if (ok) console.log('ok   analysis: ' + name);
        else { fails++; console.log('FAIL analysis: ' + name); }
    }
}

{
    // Shogi / xiangqi board after a route change: the router re-injects the page HTML on every visit
    // but require.js caches the module, so a module-level `wired = true` left the second visit's
    // board with no click listeners. The REAL wire() runs against two fresh DOMs here.
    console.log('\nlarge board rewires a re-injected page:');
    const lj = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const w0 = lj.indexOf('function wire()'), w1 = lj.indexOf('// Show the large board');
    const dom = () => {
        const els = {};
        return {els, getElementById: (id) => els[id] || (els[id] = {n: 0, addEventListener() { this.n++; }})};
    };
    const wctx = vm.createContext({document: dom()});
    vm.runInContext('let wiredTo = null; const $ = (id) => document.getElementById(id);'
                    + 'function onBoardClick() {} function onHandClick() {}\n' + lj.slice(w0, w1), wctx);
    vm.runInContext('wire(); wire();', wctx);
    const first = wctx.document.els.an_lg_board.n;
    wctx.document = dom();                         // the route came back: a brand new copy of the page
    vm.runInContext('wire();', wctx);
    const second = wctx.document.els.an_lg_board?.n;
    const okW = w0 > 0 && w1 > w0 && first === 1 && second === 1;
    if (!okW) fails++;
    console.log(`${okW ? 'ok  ' : 'FAIL'} wire() attaches once per DOM and again to a re-injected one (got ${first}, ${second})`);
}

{
    // Leaving Analysis while its engine is still loading: teardown() only disposed `engine` if it was
    // already set, and the in-flight build assigned it afterwards (then analyseNow ran go infinite on
    // it). The REAL builders and teardown run here with a start() that finishes after the page left.
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const made = [];
    const ac = vm.createContext({made, Promise,
        makeEngine: () => { const e = {disposed: false, dispose() { this.disposed = true; }, send() {}};
                            e.start = () => new Promise(r => { e.finish = r; }); made.push(e); return e; },
        cfg: (k) => k === 'an_engine2' || k === 'an_human' ? 'x' : (k === 'an_wdl' ? false : 'y'),
        engineOpts: () => ({}), CFG: {an_band: 1500}, engineFor: (id) => id,
        hideLargeGame() {}, stopMatch() {}, stopSearch() {}, $: () => null});
    (async () => {
        vm.runInContext('let engine = null, human = null, humanKey = null, boardResizeObs = null, bandRun = 0, prefetchTimer = null;\n'
            + decls(aj, 'engineChain', 'ensureEngine', 'startEngine', 'dropCrashed', 'buildEngine', 'engine2', 'liveSearch2', 'evalCache2', 'engine2Chain', 'ensureEngine2', 'buildEngine2', 'reloadEngine2', 'humanChain', 'ensureHuman', 'buildHuman') + decls(aj, 'pageGen', 'leftDuringLoad', 'teardown'), ac);
        const got = vm.runInContext('[ensureEngine(), ensureEngine2(), ensureHuman()]', ac);
        await new Promise(r => setImmediate(r));                  // the builders are now awaiting start()
        vm.runInContext('teardown()', ac);                         // the route changed
        for (const e of made) e.finish();                          // ...and only now did the engines load
        const res = await Promise.all(got);
        const left = vm.runInContext('[engine, engine2, human]', ac);
        console.log('\nanalysis engine loaded after the page was left (async, prints late):');
        const okE = made.length === 3 && made.every(e => e.disposed) && res.every(r => r === null) && left.every(x => x === null);
        if (!okE) fails++;
        console.log(`${okE ? 'ok  ' : 'FAIL'} an engine, second engine or human model that finishes loading after teardown is disposed, not kept (${made.filter(e => e.disposed).length}/${made.length} disposed)`);
        // a build in the SAME generation still lands
        const p = vm.runInContext('ensureEngine()', ac);
        await new Promise(r => setImmediate(r));
        made[made.length - 1].finish();
        const e = await p;
        const okF = e && !e.disposed && vm.runInContext('engine', ac) === e;
        if (!okF) fails++;
        console.log(`${okF ? 'ok  ' : 'FAIL'} ...while a build that finishes on the live page is kept`);
    })().catch(e => { fails++; console.log('FAIL analysis engine teardown check threw: ' + (e && e.stack || e)); });
}

// ==== AGENT ANALYSIS CHECKS (engine vs engine, shogi / xiangqi) ====
{
    // The match's rules, executed: the REAL block sliced out of analysis.js, the real chess.js, and
    // the real PGN parser for the round trip. The loop itself needs engines; this pins what decides
    // a game and what gets written down about it.
    console.log('\nengine vs engine match:');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s0 = aj.indexOf('// ENGINE VS ENGINE'), s1 = aj.indexOf('const matchStatus =');
    ok('the match block can be sliced', s0 > 0 && s1 > s0);
    const mctx = {console};
    mctx.self = mctx;
    vm.createContext(mctx);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), mctx);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), mctx);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), mctx);
    vm.runInContext(declSrc(aj, 'tr') + '\n' + aj.slice(s0, s1), mctx);
    const run = (code) => vm.runInContext(code, mctx);
    const out = (fen, moves, plies = 0, v = 'chess') => run(`(() => { const c = new Chess('${v}'${fen ? `, '${fen}'` : ''});
        for (const m of ${JSON.stringify(moves)}) c.move(m); return matchOutcome(c, ${plies}); })()`);
    eq('match: checkmate ends it for the mating side', out('', ['f3', 'e5', 'g4', 'Qh4#']), {result: '0-1', reason: 'checkmate'});
    eq('match: stalemate', out('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', []), {result: '1/2-1/2', reason: 'stalemate'});
    eq('match: insufficient material', out('8/8/8/8/8/5k2/8/5K2 w - - 0 1', []), {result: '1/2-1/2', reason: 'insufficient material'});
    eq('match: threefold repetition', out('', ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']), {result: '1/2-1/2', reason: 'threefold repetition'});
    eq('match: the 50-move rule', out('7k/8/8/8/8/8/R7/K7 w - - 99 80', ['Ra3']), {result: '1/2-1/2', reason: '50-move rule'});
    eq('match: a mate on the hundredth quiet ply is a mate, not a draw', out('7k/8/6K1/8/8/8/8/R7 w - - 99 80', ['Ra8#']), {result: '1-0', reason: 'checkmate'});
    eq('match: the move cap adjudicates a draw', out('', [], run('MATCH_MAX_PLIES')), {result: '1/2-1/2', reason: 'move cap (200 moves)'});
    eq('match: a game still on is null', out('', ['e4']), null);
    const mv = (v, fen, uci) => run(`(() => { const m = matchMove(new Chess('${v}', '${fen}'), '${uci}'); return m ? m.san : null; })()`);
    const castle = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
    eq('match: a standard castle plays', mv('chess', castle, 'e1g1'), 'O-O');
    eq('match: a Chess960 engine castles king-takes-rook, and it is translated', [mv('fischerandom', castle, 'e1h1'), mv('fischerandom', castle, 'e1a1')], ['O-O', 'O-O-O']);
    eq('match: a promotion keeps its piece', mv('chess', '8/P6k/8/8/8/8/8/K7 w - - 0 1', 'a7a8n'), 'a8=N');
    eq('match: an illegal engine move is refused, not played', mv('chess', castle, 'e1e3'), null);
    eq('match: the score is kept from engine A\'s side', run(`matchScore([{white: 'A', result: '1-0'}, {white: 'B', result: '1-0'},
        {white: 'A', result: '1/2-1/2'}, {white: 'B', result: '*'}])`), {a: 1.5, b: 1.5, w: 1, d: 1, l: 1});
    const ENG = JSON.stringify([{id: 'w1', kind: 'wasm'}, {id: 'n1', kind: 'native'}, {id: 'n2', kind: 'native'}]);
    ok('match: the same WASM engine may play itself (two client ids, two instances)', run(`matchRefusal('w1', 'w1', 'chess', ${ENG})`) === null);
    // audit 3.1.337 ANALYSIS-6: every options-page port is its own host process, so the two sides are two processes
    ok('match: ...a native engine may play itself too (one port, one host process per side)', run(`matchRefusal('n1', 'n1', 'chess', ${ENG})`) === null);
    ok('match: ...two different native engines are fine', run(`matchRefusal('n1', 'n2', 'chess', ${ENG})`) === null);
    ok('match: a variant chess.js cannot end is refused', !!run(`matchRefusal('w1', 'w1', 'crazyhouse', ${ENG})`));
    ok('match: Chess960 on a native host is refused', !!run(`matchRefusal('w1', 'n1', 'fischerandom', ${ENG})`));
    ok('match: the two sides really get two client ids', /'analysis-match-a'/.test(aj) && /'analysis-match-b'/.test(aj));
    ok('match: one thread per engine', /multipv: 1, threads: 1, hash: MATCH_HASH/.test(aj));
    ok('match: the page\'s own analysis stands down while it plays',
       /async function analyseNow\(gen\) \{\n\s+if \(gen !== pageGen\) return;[^\n]*\n\s+if \(match\?\.running\) return;/.test(aj) && /if \(!pos \|\| match\?\.running\) return false;/.test(aj));
    // the PGN goes back through the page's own parser and replays to the same moves -- from a start
    // position with black to move, which is where move numbering goes wrong
    const rt = run(`(() => {
        const std = new Chess('chess').fen();
        const start = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
        const c = new Chess('chess', start);
        const sans = ['e5', 'Nf3', 'Nc6', 'Bb5'].map(m => c.move(m).san);
        const g = {round: 3, white: 'B', startFen: start, sans, result: '*', reason: 'stopped'};
        const pgn = matchPgn(g, {A: 'SF "A"', B: 'SF B'}, 'ev', 'chess', std);
        const back = self.MephistoReviewCore.parsePgn(pgn)[0];
        const r = new Chess('chess', back.startFen);
        const ok = back.moves.every(m => r.move(typeof m === 'string' ? m : m.san));
        return {ok, n: r.history().length, fen: back.startFen === start, num: /\\n1\\.\\.\\. e5 2\\. Nf3/.test(pgn),
                white: /\\[White "SF B"\\]/.test(pgn), reason: /\\{stopped\\} \\*$/.test(pgn), quote: /\\[Black "SF 'A'"\\]/.test(pgn)};
    })()`);
    eq('match: a game\'s PGN round-trips through the page\'s parser', rt, {ok: true, n: 4, fen: true, num: true, white: true, reason: true, quote: true});
}
{
    // SHOGI / XIANGQI. The page knows no rules (the large Fairy build is the authority); what it DOES
    // own is the FEN gate in front of the engine, the move-notation reader and the click->move
    // mapping. The REAL pure block of large-board.js runs here; the wiring is pinned from the sources.
    console.log('\nshogi / xiangqi (large board):');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lj = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const p0 = lj.indexOf('// ---- PURE'), p1 = lj.indexOf('// ---- END PURE');
    ok('large: the pure block can be sliced', p0 > 0 && p1 > p0);
    const lctx = {};
    vm.createContext(lctx);
    vm.runInContext(lj.slice(p0, p1) + ';this.P = {LARGE_GAMES, parseLargeFen, parseLargeMove, largeCandidates};', lctx);
    const P = lctx.P;
    const pieces = (v) => P.parseLargeFen(v, P.LARGE_GAMES[v].start).cells.flat().filter(Boolean).length;
    eq('large: both start positions parse, 40 shogi pieces and 32 xiangqi pieces, first player to move',
       [pieces('shogi'), pieces('xiangqi'), P.parseLargeFen('shogi', P.LARGE_GAMES.shogi.start).turn], [40, 32, 'w']);
    const s = P.parseLargeFen('shogi', 'lnsgkgsnl/1r5+B1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/7R1/LNSGKGSNL[Bbpp] b - - 0 2');
    eq('large: a promoted piece and both hands read as the engine printed them',
       [s.cells[7][7], s.hand, s.turn], ['+B', {w: {B: 1}, b: {b: 1, p: 2}}, 'b']);
    const why = (v, fen) => { try { P.parseLargeFen(v, fen); return 'accepted'; } catch (e) { return e.key; } };
    eq('large: the gate refuses what would crash or mislead the engine', [
        why('shogi', 'lnsg1gsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[] w - - 0 1'),     // no gote king
        why('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/LNSGKGSNL[] w - - 0 1'),          // 8 ranks
        why('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSN[] w - - 0 1'),     // 8 files
        why('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5Q1/LNSGKGSNL[] w - - 0 1'),    // a queen
        why('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5+G1/LNSGKGSNL[] w - - 0 1'),   // gold never promotes
        why('xiangqi', P.LARGE_GAMES.xiangqi.start.replace(' w ', '[P] w ')),                      // xiangqi has no hand
        why('xiangqi', P.LARGE_GAMES.xiangqi.start.replace(' w ', ' x ')),                         // side to move
    ], ['kings', 'shape', 'shape', 'piece', 'piece', 'hand', 'turn']);
    eq('large: Fairy move notation (promotion, drop, the xiangqi tenth rank, junk)',
       [P.parseLargeMove('b2h8+'), P.parseLargeMove('B@e5'), P.parseLargeMove('c10e8'), P.parseLargeMove('e2e4q'), P.parseLargeMove('')],
       [{from: [1, 1], to: [7, 7], promo: true}, {drop: 'B', to: [4, 4]}, {from: [2, 9], to: [4, 7], promo: false}, null, null]);
    const legal = ['b2g7', 'b2h8', 'b2h8+', 'B@h8', 'h2h3'];
    eq('large: a click can only mean moves on the engine\'s own list (optional promotion offers both)',
       [P.largeCandidates(legal, [1, 1], [7, 7]), P.largeCandidates(legal, 'B', [7, 7]), P.largeCandidates(legal, [1, 1], [0, 0])],
       [['b2h8', 'b2h8+'], ['B@h8'], []]);
    // wiring
    const oj = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const mapped = /'fairy-stockfish-14-large-nnue': '([^']+)'/.exec(oj)?.[1];
    ok('large: the offscreen loader maps the engine to a shipped file', !!mapped && fs.existsSync(ROOT + '/lib/engine/' + mapped), mapped);
    ok('large: ...and runs Fairy\'s variant + per-variant net path for it',
       /engineName\.startsWith\('fairy-'\)/.test(oj));
    const netDir = ROOT + '/lib/engine/fairy-stockfish-14-large/nnue/';
    const nets = ['shogi', 'xiangqi'].map(v => new RegExp(`'${v}': '([^']+)'`).exec(oj)?.[1]);
    // A net over GitHub's 100 MB file limit lives in the repo as .part0.. pieces (the loader joins them),
    // so read it whole OR reassembled. The whole-file-only version crashed the suite in the public
    // repo, where the 160 MB shogi net is four parts -- and a crash reads as "fewer checks", not a FAIL.
    const netBytes = (n) => {
        if (fs.existsSync(netDir + n)) return fs.readFileSync(netDir + n);
        const parts = []; for (let i = 0; fs.existsSync(`${netDir}${n}.part${i}`); i++) parts.push(fs.readFileSync(`${netDir}${n}.part${i}`));
        return parts.length ? Buffer.concat(parts) : null;
    };
    ok('large: shogi and xiangqi each map to a net that is in the large build\'s nnue folder',
       nets.every(n => n && netBytes(n)), nets);
    const man = JSON.parse(fs.readFileSync(ROOT + '/src/offscreen/engine-assets.json', 'utf8')).files;
    const crypto = require('crypto');
    ok('large: both nets are in the assets manifest with their real size and sha256',
       nets.every(n => man[n] && man[n].dir === 'lib/engine/fairy-stockfish-14-large/nnue' && man[n].tag === 'engines-v1'
           && man[n].size === netBytes(n).length
           && man[n].sha256 === crypto.createHash('sha256').update(netBytes(n)).digest('hex')));
    // Fairy names its nets <variant>-<first 12 hex of sha256>, so the file name is its own checksum
    ok('large: ...and each net\'s bytes match the hash in its name', nets.every(n => man[n]?.sha256.startsWith(n.replace(/^.*-|\.nnue$/g, ''))));
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('large: Analysis page only -- not in the shared ENGINES list the panel/settings parity checks read',
       !/\{id: 'fairy-stockfish-14-large-nnue'/.test(ej) && /'fairy-stockfish-14-large-nnue'/.test(lj));
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('large: the chess analysis stands down while a large game is shown',
       /if \(largeGame\(\)\) return;/.test(aj) && /hideLargeGame\(\);\n\s+stopMatch\(\);/.test(aj));
    ok('large: moves are played only off the engine\'s perft list, positions only off its `d`',
       /if \(!legal\.includes\(uci\)\) return;/.test(lj) && /'go perft 1'/.test(lj) && /\/\^Fen: \//.test(lj));
    // every string the large board shows, in all 14 locales, same placeholders as English
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const keys = [...new Set([...ah.matchAll(/data-i18n(?:-tip)?="(an\.(?:game[^"]*|tip\.game|lg_[^"]+))"/g), ...lj.matchAll(/'(an\.(?:game_|lg_)[^']+)'/g)].map(m => m[1]))];
    const locDir = ROOT + '/src/i18n/locales/';
    const en = JSON.parse(fs.readFileSync(locDir + 'en.json', 'utf8'));
    const ph = (s) => JSON.stringify((String(s).match(/\{\w+\}/g) || []).sort());
    const missing = [];
    for (const f of fs.readdirSync(locDir).filter(f => f.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(locDir + f, 'utf8'));
        for (const k of keys) if (!j[k] || ph(j[k]) !== ph(en[k])) missing.push(`${f}:${k}`);
    }
    ok(`large: all ${keys.length} strings translated in all 14 locales with matching placeholders`,
       keys.length >= 25 && fs.readdirSync(locDir).filter(f => f.endsWith('.json')).length === 14 && !missing.length, missing);
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('an Analysis engine that fails to start stops saying "thinking…" in its column and its lines, and says why on the status line',
       /const notRunning = \(col\) => \{\s*const m = \$\(`an_\$\{col\}_meta`\), l = \$\(`an_\$\{col\}_lines`\);\s*setMeta\(m, tr\('an\.not_running', 'not running'\)\);\s*if \(l\) l\.innerHTML = `[^`]*tr\('an\.not_running', 'not running'\)/.test(an)
       && /try \{ e = await ensureEngine\(\); \} catch \(err\) \{[\s\S]{0,300}?notRunning\('engine'\);[\s\S]{0,100}?return status\(String\(err\.message \|\| err\), 'err'\);/.test(an)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Compare nets asks Maia-1 only for a band it has (F15)
    const asrc = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8'), esrc = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const bands = esrc.match(/const MAIA_BANDS = (\[[^\]]*\]);/)[1];
    const c = vm.createContext({}); vm.runInContext(`var MAIA_BANDS = ${bands}; ${decls(asrc, 'nearestMaia1Band')}`, c);
    const nb = (r) => vm.runInContext(`nearestMaia1Band(${JSON.stringify(r)})`, c);
    const got = [nb('2600'), nb('2000'), nb('2100'), nb('1500'), nb('600'), nb('x')];
    ok('Compare nets plays Maia-1 at its nearest shipped band: 2600->2200, 2000->1900, 2100->2200, a band stays itself, 600->1100',
       JSON.stringify(got) === JSON.stringify(['2200', '1900', '2200', '1500', '1100', '1100']), got);
    ok('...the Maia-2 column says when it is Maia-3\'s opening answer, on the same ply limit as offscreen/maia2.js',
       asrc.match(/const MAIA2_FIRST_PLY = (\d+);/)[1] === fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8').match(/export const MAIA2_FIRST_PLY = (\d+);/)[1]
       && /net\.id === 'maia2' && fenPly\(pos\.fen\) < MAIA2_FIRST_PLY\) \? tr\('an\.cmp_maia3_opening', '\{net\} \(Maia 3 in the opening\)', \{net: net\.label\}\)/.test(asrc));
    ok('...and the column is labelled with the band it actually played (Maia-2 at the rating it can tell apart, ANALYSIS-6)', /const netBand = net\.id === 'maia' \? nearestMaia1Band\(band\)\s*: net\.id === 'maia2' \? ratingFor\('maia2', band\) : band;/.test(asrc) && /maiaLevel: netBand,\s*elos: \[netBand, netBand\]/.test(asrc)); }
// ---- OPT-5: analyses queued on a left page do not run ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('a call keeps the generation it was queued under', /const gen = pageGen;\s*const run = \(\) => analyseNow\(gen\);/.test(src));
    ok('analyseNow leaves on a moved generation, on entry and after the stop',
       /async function analyseNow\(gen\) \{\s*if \(gen !== pageGen\) return;/.test(src)
       && /await stopSearch\(\);[^\n]*\n\s*if \(gen !== pageGen\) return;\s*let e;/.test(src));
}
// ---- OPT-7: the Analysis tablebase line reads like the panel ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const tbLabel = vm.runInNewContext(declSrc(src, 'tr') + '\n' + declSrc(src, 'tbLabel') + '\ntbLabel');
    ok('dtm is plies: 17 is a mate in 9', tbLabel({category: 'win', dtm: 17, dtz: 3}) === 'Tablebase: mate in 9');
    ok('...and from the losing side too', tbLabel({category: 'loss', dtm: -16}) === 'Tablebase: mated in 8');
    ok('dtz alone is said as DTZ', tbLabel({category: 'win', dtz: 27}) === 'Tablebase: winning, DTZ 27');
    ok('no count is no number', tbLabel({category: 'win'}) === 'Tablebase: winning' && tbLabel({category: 'cursed-win'}) === 'Tablebase: winning (50-move drawn)');
    ok('a draw stays a draw', tbLabel({category: 'draw', dtz: 0}) === 'Tablebase: draw');
}
// ---- OPT-17: Crazyhouse drop lines play and draw ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const calls = [];
    const c = {playMove: (...a) => calls.push(a), flipped: false, Core: {clamp: (v, a, b) => Math.min(b, Math.max(a, v))}};
    vm.runInNewContext(decls(src, 'playUci') + decls(src, 'rankBadge', 'arrow')
        + ';this.playUci = playUci; this.arrow = arrow;', c);
    c.playUci('N@f3'); c.playUci('e7e8q');
    ok('a drop goes to playMove as a drop, a normal line as squares',
       JSON.stringify(calls.map(a => a.slice(0, 4))) === '[[null,"f3",null,"N"],["e7","e8","q",null]]', calls);
    const svg = c.arrow('N@f3', '#111', 0.1, 0.8, 2);
    ok('a drop draws a ring on the target (f3 = 5.5, 5.5) with its rank', /<circle cx="5.5" cy="5.5" r="0.36"/.test(svg) && />2<\/text>/.test(svg), svg);
    ok('a normal move still draws an arrow with its badge', /<polygon/.test(c.arrow('e2e4', '#111', 0.1, 0.8, 1)) && />1<\/text>/.test(c.arrow('e2e4', '#111', 0.1, 0.8, 1)));
    ok('every line click and the space key go through playUci',
       /row\.addEventListener\('click', \(\) => playUci\(uci\)\)/.test(src) && /if \(uci\) \{ playUci\(uci\); e\.preventDefault\(\); \}/.test(src));
}
// ---- OPT-18: an export only carries this position's chart ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const run = (last, human) => vm.runInNewContext(decls(src, 'bandsFor') + '; bandsFor({fen: "A"})',
        {lastBands: last, cfg: () => human, anVariant: () => variant});
    let variant = 'chess';
    const mine = {pos: {fen: 'A'}, kind: 'maia'};
    ok('same position, same model: the chart goes in', run(mine, 'maia') === mine);
    ok('another position, or another model, or none: it stays out',
       run({pos: {fen: 'B'}, kind: 'maia'}, 'maia') === null && run(mine, '') === null && run(null, 'maia') === null);
    // Crazyhouse, Atomic, ... start from chess's own FEN, and lastBands is still the chess sweep of it
    variant = 'crazyhouse';
    ok('...and a variant position with the same FEN as the chess one swept before', run(mine, 'maia') === null);
    variant = 'chess';
    ok('the export reads that, for the picture and the table',
       /const bands = bandsFor\(pos\);/.test(src) && /\$\{bands \? \$\('an_bands_wrap'\)/.test(src) && /exportBandTable\(bands\)/.test(src));
}
// ---- OPT-19: one bad move ends one book game ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('the move is caught singly', /let mv = null;\s*try \{ mv = c\.move\(san\); \} catch \(e\) \{[^}]*\}\s*if \(!mv\) break;/.test(src));
}
// ---- OPT-20: the Analysis move list numbers from the start FEN ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const core = {console: {log() {}}, URLSearchParams};
    core.self = core;
    vm.createContext(core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), core);
    const body = decls(src, 'CELL_KEYS', 'moveNumberOf', 'varLineHtml', 'renderMoves');
    const list = (fen, sans) => {
        const root = {fen, parent: null, children: []}; let n = root, id = 0;
        for (const san of sans) { const k = {san, id: ++id, parent: n, children: []}; n.children.push(k); n = k; }
        const alt = {san: 'alt', id: 99, parent: root.children[0], children: []};
        if (root.children[0].children[0]) root.children[0].children.push(alt);
        const el = {innerHTML: '', querySelectorAll: () => []};
        vm.runInNewContext(body + '; renderMoves();', {Core: core.MephistoReviewCore, treeRoot: root, nodeIndex: new Map(),
            $: () => el, esc: s => s});
        return el.innerHTML;
    };
    let h = list('4k3/8/8/8/8/8/8/4K3 b - - 0 30', ['Ke7', 'Ke2', 'Ke6']);
    ok('Black to move on move 30: White cell empty, row 30, reply on 31',
       /an-mnum">30<\/span><span class="an-mcell" >\.\.\.<\/span><span class="an-mcell" data-node="1"[^>]*>Ke7/.test(h)
       && /an-mnum">31<\/span><span class="an-mcell" data-node="2"[^>]*>Ke2<\/span><span class="an-mcell" data-node="3"[^>]*>Ke6/.test(h), h);
    ok('a variation on it is numbered from the FEN too', /31\. alt/.test(h), h);
    h = list('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', ['e4', 'e5', 'Nf3']);
    ok('a normal game is unchanged',
       /an-mnum">1<\/span><span class="an-mcell" data-node="1"[^>]*>e4<\/span><span class="an-mcell" data-node="2"[^>]*>e5/.test(h)
       && /an-mnum">2<\/span><span class="an-mcell" data-node="3"[^>]*>Nf3/.test(h), h);
}
// ---- audit 3.1.328 ANALYSIS-1: a disposed human net ends the band sweep ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = vm.createContext({Promise, Math, bandRun: 1, calls: 0, built: 0, bandCache: new Map(), bandKey: (f, k) => f + k, cfg: () => 1500,
        bandSteps: () => [600, 700, 800, 900], takesRating: () => true, BAND_MULTIPV: 12, makeEngine: () => { c.built++; return {start: async () => {}}; }});
    c.human = {send() {}, analyse: async () => { c.calls++; if (c.calls === 1) c.human = null; return {lines: [{pv: ['e2e4'], prob: 1}]}; }};
    c.ensureHuman = async () => c.human;
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands'), c);
    vm.runInContext('sweepBands({fen: "x", turn: "w"}, "maia3", bandRun, null)', c).then(r => {
        ok('the sweep stops at the next band once its borrowed net is gone', r === null && c.calls === 1 && c.built === 0, [r, c.calls, c.built]);
        c.bandRun = 2;
        return vm.runInContext('sweepBands({fen: "y", turn: "w"}, "maia3", 1, null)', c);
    }).then(r => ok('a sweep queued under an older run builds nothing', r === null && c.built === 0, [r, c.built]));
    ok('teardown, reloadHuman and the large-game switch all bump bandRun',
       /function teardown\(\) \{\s*pageGen\+\+;\s*bandRun\+\+;/.test(an) && /async function reloadHuman\(\) \{\s*bandRun\+\+;/.test(an) && /bandRun\+\+;   \/\/ see reloadHuman\s*showLargeGame/.test(an));
}
// ---- audit 3.1.328 ANALYSIS-8: a human-model build asked for before leaving Analysis builds nothing after ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const made = [];
    let band = 1500;
    const c = vm.createContext({Promise, made, cfg: (k) => (k === 'an_band' ? band : 'maia3'), CFG: {an_band: 1500}, engineOpts: () => ({}),
        makeEngine: () => { const e = {dispose() { e.disposed = true; }}; e.start = () => new Promise(r => { e.finish = r; }); made.push(e); return e; },
        hideLargeGame() {}, stopMatch() {}, stopSearch() {}, clearTimeout() {}});
    vm.runInContext('let human = null, humanKey = null, engine = null, engine2 = null, boardResizeObs = null, bandRun = 0, prefetchTimer = 7;\n'
        + decls(an, 'humanChain', 'ensureHuman', 'buildHuman') + decls(an, 'pageGen', 'leftDuringLoad', 'teardown'), c);
    (async () => {
        const first = vm.runInContext('ensureHuman()', c);
        await new Promise(r => setImmediate(r));
        band = 1900;                                            // a second build is queued behind the first
        const second = vm.runInContext('ensureHuman()', c);
        vm.runInContext('teardown()', c);                       // the page is left
        made[0].finish();
        const [a, b] = await Promise.all([first, second]);
        ok('the build queued before leaving loads nothing afterwards, and the prefetch timer is cleared',
           a === null && b === null && made.length === 1 && made[0].disposed && vm.runInContext('prefetchTimer', c) === null, [a, b, made.length]);
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-8 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.328 ANALYSIS-2: a finished position says so instead of "thinking…" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess;', c);
    const els = {an_evalfill: {style: {}}, an_evallabel: {textContent: '', classList: {toggle() {}}}, an_engine_lines: {innerHTML: '', querySelectorAll: () => []}};
    Object.assign(c, {wireLineClicks() {}, esc: String, $: id => els[id] || null, cfg: () => 3, anVariant: () => 'chess', Core: {MATE_CP: 100000, isMateScore: cp => Math.abs(cp) > 90000, clamp: (v, a, b) => Math.max(a, Math.min(b, v)), winPercent: () => 50}});
    vm.runInContext(decls(an, 'tr', 'newChess')
        + decls(an, 'numText', 'GAME_OVER_BY_RULES', 'HILL', 'ALL_SQUARES', 'variantEnd', 'gameOverAt', 'emptyColumnWord', 'evalBarText', 'renderEval') + '\n'
        + decls(an, 'legalHere', 'scoreText', 'engineRowsHtml', 'setLineRows', 'renderEngineLines'), c);
    const mate = {fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', turn: 'w'};
    vm.runInContext('renderEval', c)(mate, {lines: [], done: true});
    vm.runInContext('renderEngineLines', c)(mate, {lines: [], done: true});
    ok('Fool\'s mate: the bar fills to Black, and the column says Checkmate', els.an_evalfill.style.height === '0%' && /Checkmate/.test(els.an_engine_lines.innerHTML), [els.an_evalfill.style.height, els.an_engine_lines.innerHTML]);
    const stale = {fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', turn: 'b'};
    ok('stalemate is named, a finished search with no lines is "game over", a running one still "thinking…"',
       c.emptyColumnWord(stale, false) === 'Stalemate' && c.emptyColumnWord({fen: '8/8/8/8/8/8/8/K6k w - - 0 1', turn: 'w'}, true) === 'game over'
       && c.emptyColumnWord({fen: '8/8/8/8/8/8/8/K6k w - - 0 1', turn: 'w'}, false) === 'thinking…');
}
// ---- audit 3.1.328 ANALYSIS-3: Copy FEN, Export and Copy PGN keep pockets and check counts ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    let variant = 'crazyhouse';
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const c = vm.createContext({anVariant: () => variant, AN_VARIANTS: [['crazyhouse', 'Crazyhouse'], ['3check', 'Three-check']],
        newChess: () => ({fen: () => START}), Core: {plyMove: () => ({num: 1, white: true})}, positions: []});
    vm.runInContext(decls(an, 'threeCheckCounts', 'liftHoldings') + decls(an, 'engineFen')
        + decls(an, 'variantName') + decls(an, 'fullFen', 'pgnText'), c);
    const zh = {fen: 'rnbqkb1r/pppppppp/8/8/8/8/PPPPPPPP/RNBQKB1R w KQkq - 0 4', holdings: {w: 'n', b: 'n'}, checksLeft: {w: 3, b: 3}};
    ok('crazyhouse: the copied FEN carries both pockets', c.fullFen(zh) === 'rnbqkb1r/pppppppp/8/8/8/8/PPPPPPPP/RNBQKB1R[Nn] w KQkq - 0 4', c.fullFen(zh));
    c.positions = [zh];
    ok('crazyhouse: the PGN [FEN] tag carries them too', /\[FEN "rnbqkb1r\/pppppppp\/8\/8\/8\/8\/PPPPPPPP\/RNBQKB1R\[Nn\] w KQkq - 0 4"\]/.test(c.pgnText()), c.pgnText());
    c.positions = [{fen: START, holdings: {w: '', b: ''}, checksLeft: {w: 3, b: 3}}];
    ok('the plain start still writes no FEN tag', !/\[FEN/.test(c.pgnText()), c.pgnText());
    variant = '3check';
    const tc = {fen: START, holdings: {w: '', b: ''}, checksLeft: {w: 2, b: 3}};
    const out = c.fullFen(tc);
    ok('three-check: the copied FEN carries the counts and reads back to the same counts',
       out === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 2+3 0 1' && c.threeCheckCounts(out).left.w === 2 && c.threeCheckCounts(out).fen === START, out);
    ok('Copy FEN and the export use the full FEN, and the export picture includes the pockets',
       /copyOut\(fullFen\(positions\[cursor\]\), 'FEN'\)/.test(an) && /an-export-fen">\$\{esc\(fullFen\(pos\)\)\}/.test(an) && /\$\('an_pocket_top'\), document\.querySelector\('\.an-boardrow'\), \$\('an_pocket_bottom'\)/.test(an));
}
// ---- audit 3.1.328 ANALYSIS-4: a native engine on a Chess960 board runs as its WASM build ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const en = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const ids = [...en.matchAll(/\{id: '([^']+)', label: '[^']*', kind: '(\w+)'/g)].map(m => ({id: m[1], kind: m[2]}));
    let v = 'fischerandom';
    const c = vm.createContext({anVariant: () => v, ENGINES: ids});
    vm.runInContext(decls(an, 'NATIVE_960_WASM', 'engineFor'), c);
    const wasm = new Set(ids.filter(x => x.kind === 'wasm').map(x => x.id));
    ok('Chess960: every native engine resolves to a WASM build that exists, WASM picks are kept',
       ids.filter(x => x.kind === 'native').every(x => wasm.has(c.engineFor(x.id))) && c.engineFor('fairy-native') === 'fairy-stockfish-14-nnue' && c.engineFor('stockfish-19-nnue') === 'stockfish-19-nnue');
    v = 'chess';
    ok('standard chess keeps the native pick, and nothing is saved', c.engineFor('sf-native') === 'sf-native' && !/setCfg\('an_engine', NATIVE_960_WASM|setCfg\('an_engine', engineFor/.test(an));
    ok('both builders resolve through engineFor', /makeEngine\(engineFor\(id\)/.test(an) && /startEngine\(cfg\('an_engine'\)/.test(an) && /startEngine\(cfg\('an_engine2'\)/.test(an));
}
// ---- audit 3.1.328 ANALYSIS-6: a failed tablebase lookup is asked again ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const a = an.indexOf('    if (tbEl) {'), b = an.indexOf('\n    }\n}\n', a) + 7;
    const POS = {fen: '8/8/8/8/8/8/k7/K6Q w - - 0 1'};
    let answer = {error: 'lichess cooling down'}, asked = 0;
    const c = vm.createContext({tbCache: new Map(), TB_MAX_MEN: 7, pieceCount: () => 3, positions: [POS], cursor: 0, sanOf: () => 'Qb7', tbLabel: () => 'Tablebase: mate in 3',
        tbEl: {textContent: ''}, pos: POS, Promise,
        chrome: {runtime: {lastError: null, sendMessage: (m, cb) => { asked++; cb(answer); }}}});
    vm.runInContext('run = async () => {\n' + an.slice(a, b) + '\n};', c);
    c.run().then(() => {
        const first = c.tbCache.size;
        answer = {category: 'win', dtm: 5, moves: [{uci: 'h1b7'}]};
        return c.run().then(() => ok('an error answer is not cached, and the next visit asks and shows the verdict',
            first === 0 && asked === 2 && /Tablebase: mate in 3 - Qb7/.test(c.tbEl.textContent), [first, asked, c.tbEl.textContent]));
    });
}
// ---- audit 3.1.328 ANALYSIS-7: arrow keys and Space leave the hidden chess board alone ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    let large = 'shogi';
    const did = [];
    const c = vm.createContext({$: () => ({}), largeGame: () => large, cursor: 3, go: (i) => did.push('go' + i), playUci: (u) => did.push(u), topEngineUci: () => 'e2e4'});
    vm.runInContext(decls(an, 'onKey'), c);
    const key = (k) => c.onKey({key: k, target: {tagName: 'BODY'}, preventDefault() {}});
    key('ArrowLeft'); key(' ');
    const onLarge = did.length;
    large = null; key('ArrowLeft');
    ok('on shogi/xiangqi the keys do nothing; on chess they still step', onLarge === 0 && did.join() === 'go2', did);
    // Alt+Left (Cmd+Left on a Mac) is Back: the page swallowed it and stepped the board instead of leaving
    did.length = 0;
    let stopped = 0;
    for (const mod of ['altKey', 'metaKey', 'ctrlKey'])
        for (const k of ['ArrowLeft', 'ArrowRight', ' ']) c.onKey({key: k, [mod]: true, target: {tagName: 'BODY'}, preventDefault() { stopped++; }});
    ok('an arrow or Space with Alt, Cmd or Ctrl is left to the browser', did.length === 0 && stopped === 0, [did, stopped]);
}
// ---- audit 3.1.329 ANALYSIS-1: a crazyhouse PGN's [FEN] tag keeps its pockets when it is read back ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'crazyhouse'; const $ = (id) => (id === 'an_pgn' ? box : null); function status() {}
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {crazyhouse: 'crazyhouse'};
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R[Nq] w KQkq - 0 1';
        const load = (text) => { c.box.value = text; vm.runInContext('loadFromInput()', c); return vm.runInContext('treeRoot', c); };
        const pgnRoot = load(`[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1. N@d5 Q@h4 *`);
        res = {root: pgnRoot.holdings, afterDrop: pgnRoot.children[0]?.holdings, fen: pgnRoot.fen, fenBox: load(fen).holdings};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('ANALYSIS-1: the PGN branch lifts the [Nq] pocket out of the [FEN] tag onto the root, and a drop spends it',
       JSON.stringify(res) === JSON.stringify({root: {w: 'n', b: 'q'}, afterDrop: {w: '', b: 'q'},
           fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 1', fenBox: {w: 'n', b: 'q'}}), res);
    // Trap Door: a promotion on the spot is one move, written with a comma by this page and as two entries by chess.com
    const trap = (moves) => { try {
        const w = vm.createContext(Object.assign({}, {console, box: {value: `[Variant "Trap Door"]\n[SetUp "1"]\n[FEN "8/2P5/4k3/8/8/3K4/8/8 b - - 0 12"]\n\n${moves} *`}})); w.self = w;
        for (const f of ['/lib/chess.js', '/lib/trapdoor.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js']) vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), w);
        vm.runInContext(TRAP_PAGE, w); vm.runInContext('loadFromInput()', w);
        const out = []; for (let n = vm.runInContext('treeRoot', w)?.children[0]; n; n = n.children[0]) out.push(`${n.san} ${n.uci}`); return out;
    } catch (e) { return String(e.message || e); } };
    const TRAP_PAGE = `const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
        const anVariant = () => 'trapdoor'; const $ = (id) => (id === 'an_pgn' ? box : null); function status() {}
        const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
        function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
        function setCfg() {} function onVariantChange() {}
        ${decls(aj, 'PGN_VARIANTS', 'threeCheckCounts', 'liftHoldings', 'newChess', 'mkNode', 'tr', 'variantName', 'engineLabel', 'setPick', 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`;
    const both = [trap('12... Ke5 13. c7=Q,Qc5 Ke6'), trap('12... Ke5 13. c7=Q+ Qc5+ Ke6')];
    ok('Trap Door: a promotion on the spot loads from a PGN as one move, in one part or two',
       both.every(b => JSON.stringify(b) === JSON.stringify(['Ke5 e6e5', 'c7=Q,Qc5+ c7c5q', 'Ke6 e5e6'])), both);
}
// ---- audit 3.1.329 ANALYSIS-2: an Antichess or Horde win is not read as "Stalemate" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console, variant: 'chess'}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    Object.assign(c, {anVariant: () => c.variant, Core: {MATE_CP: 100000}});
    vm.runInContext(decls(an, 'tr', 'newChess')
        + decls(an, 'GAME_OVER_BY_RULES', 'HILL', 'ALL_SQUARES', 'variantEnd', 'gameOverAt', 'emptyColumnWord'), c);
    const word = (variant, fen, turn) => { c.variant = variant; return [c.emptyColumnWord({fen, turn}, true), c.gameOverAt({fen, turn})?.cp ?? null]; };
    // ANALYSIS-RARE-12 (3.1.343): these were left unscored (a 50/50 bar); the variant's own rule now scores them
    ok('ANALYSIS-2: Antichess, the side to move has no pieces: "game over", and White (out of pieces) has WON, no 0.0',
       JSON.stringify(word('antichess', '8/8/8/8/8/8/8/7q w - - 0 1', 'w')) === '["game over",100000]', word('antichess', '8/8/8/8/8/8/8/7q w - - 0 1', 'w'));
    ok('...Horde with White wiped out: "game over", Black has won', JSON.stringify(word('horde', 'rnbqkbnr/pppppppp/8/8/8/8/8/8 w kq - 0 1', 'w')) === '["game over",-100000]',
       word('horde', 'rnbqkbnr/pppppppp/8/8/8/8/8/8 w kq - 0 1', 'w'));
    ok('...standard stalemate and a Three-check mate still say so',
       word('chess', '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', 'b')[0] === 'Stalemate'
       && JSON.stringify(word('3check', 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', 'w')) === '["Checkmate",-100000]');
}
// ---- audit 3.1.329 ANALYSIS-3: the engine swap note on a variant change survives the reload ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const el = {textContent: '', className: ''};
    const conf = {};
    const c = vm.createContext({el, conf, loadLine: ['Position loaded.']});
    vm.runInContext(`const $ = (id) => (id === 'an_status' ? el : null);
        const cfg = (k) => conf[k]; const setCfg = (k, v) => { conf[k] = v; }; const anVariant = () => conf.an_variant;
        const ENGINES = [{id: 'sf-native', label: 'Stockfish (native)', kind: 'native'}, {id: 'stockfish-19-nnue', label: 'Stockfish 19', kind: 'wasm'}, {id: 'stockfish-18-nnue', label: 'Stockfish 18', kind: 'wasm'},
                         {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish', kind: 'wasm'}];
        const FAIRY_ONLY = ['crazyhouse']; const TRAPDOOR_ENGINE = 'trapdoor-native'; const FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
        const AN_VARIANTS = [['crazyhouse', 'Crazyhouse']];
        function syncBandRow() {} function reloadEngine() {} function reloadEngine2() {} let human = null;
        function loadFromInput() { status(...loadLine); }
        ${declSrc(an, 'status')}
        ${decls(an, 'NATIVE_960_WASM', 'engineFor')}
        ${decls(an, 'tr', 'variantName', 'engineLabel', 'setPick')}
        ${decls(an, 'variantTag', 'onVariantChange', 'refuseFairyOnly', 'swapNote')}`, c);
    Object.assign(conf, {an_variant: 'fischerandom', an_engine: 'sf-native', an_engine2: ''});
    c.onVariantChange(false);
    ok('ANALYSIS-3: native engine + Chess960: the swap note is on the status line after the reload, with the load line after it',
       el.textContent === 'Stockfish (native) cannot castle in Chess960; using Stockfish 19 here. Position loaded.' && el.className === 'an-status', [el.textContent, el.className]);
    Object.assign(conf, {an_variant: 'crazyhouse', an_engine: 'stockfish-18-nnue'});
    c.loadLine = ['illegal move in the PGN: Qxx9', 'err'];
    c.onVariantChange(false);
    ok('...a Fairy switch note too, and a load error keeps its error colour',
       /^Engine switched to Fairy-Stockfish: only it plays Crazyhouse\. illegal move/.test(el.textContent) && el.className === 'an-status an-err', [el.textContent, el.className]);
    Object.assign(conf, {an_variant: 'chess', an_engine: 'sf-native'});
    c.loadLine = [''];
    c.onVariantChange(false);
    ok('...no swap, no note: the load line stands alone', el.textContent === '' && el.className === 'an-status', [el.textContent, el.className]);
}
// ---- audit 3.1.329 ANALYSIS-4: the tablebase line is cleared while a new position's lookup is out ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const tbEl = {textContent: 'Tablebase: mate in 7 - Kd6'};
    const pending = [];
    const c = vm.createContext({tbEl, pending, positions: [{fen: 'K7/8/8/8/8/8/8/k6q b - - 0 1'}], cursor: 0, tbCache: new Map(), TB_MAX_MEN: 7,
        chrome: {runtime: {sendMessage: (m, cb) => pending.push(cb), lastError: null}}});
    vm.runInContext(`const $ = (id) => (id === 'an_tb' ? tbEl : null); const anVariant = () => 'chess';
        const pieceCount = () => 3; const sanOf = () => 'Qh8'; const tbLabel = () => 'Tablebase: win';
        ${decls(an, 'renderExtras')}`, c);
    const p = c.renderExtras(c.positions[0]);
    ok('ANALYSIS-4: a cache miss blanks the old verdict before the lookup answers', pending.length === 1 && tbEl.textContent === '', [pending.length, tbEl.textContent]);
    pending[0]({category: 'win', moves: [{uci: 'h1h8'}]});
    p.then(() => ok('...and the answer, when it lands, is written', tbEl.textContent === 'Tablebase: win - Qh8', tbEl.textContent));
}
// ---- audit 3.1.329 ANALYSIS-5: a sweep whose wait for the borrowed net outlived the page builds no private net ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = vm.createContext({Promise, Math, bandRun: 1, built: 0, human: null, bandCache: new Map(), bandKey: (f, k) => f + k, cfg: () => 1500,
        bandSteps: () => [600, 700], takesRating: () => true, BAND_MULTIPV: 12,
        makeEngine: () => { c.built++; return {start: async () => {}, send() {}, dispose() {}, analyse: async () => ({lines: [{pv: ['e2e4'], prob: 1}]})}; }});
    // the page is left while the sweep waits on the human build: teardown bumps bandRun, the build hands back null
    c.ensureHuman = async () => { c.bandRun++; return null; };
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands'), c);
    vm.runInContext('sweepBands({fen: "x", turn: "w"}, "maia3", bandRun, null)', c).then(r => {
        ok('ANALYSIS-5: the sweep ends without building its own copy of the net', r === null && c.built === 0, [r, c.built]);
        // the same null with the run still current (no human column) still sweeps on a private net
        c.ensureHuman = async () => null;
        return vm.runInContext('sweepBands({fen: "y", turn: "w"}, "maia3", bandRun, null)', c);
    }).then(r => ok('...with the run still current, a null still means "no shared net": one private net sweeps', !!r && c.built === 1 && r[600]?.[0]?.uci === 'e2e4', [r, c.built]));
}
// ---- audit 3.1.329 ANALYSIS-6: no human net or ratings sweep under a saved Shogi / Xiangqi game ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(an, head);
    const c = vm.createContext({Promise, game: 'shogi', asked: 0, swept: 0, made: []});
    vm.runInContext(`let bandRun = 0, human = null, humanKey = null, engine = null, engine2 = null, analyseChain = Promise.resolve(), humanChain = Promise.resolve();
        const cursor = 0, positions = [{fen: 'start', turn: 'w'}], humanCache = new Map(), bandCache = new Map(), CFG = {an_band: 1500};
        const cfg = (k) => (k === 'an_human' ? 'maia3' : k === 'an_game' ? game : 1500); const anVariant = () => 'chess';
        const $ = () => null; function syncBandRow() {} function stopMatch() {} async function stopSearch() {} function showLargeGame() {}
        function largeOpts() {} function hideLargeGame() {} function takesRating() { return true; } function ratingFor(k, b) { return b; }
        function renderHumanLines() {} function render() {} function status() {}
        function ensureHuman() { asked++; return Promise.resolve({}); } async function humanFor() {} function renderBands() { swept++; }
        ${fn('function largeGame()')}
        ${fn('function largeOpts(')}
        ${fn('function applyGame(')}
        ${fn('async function reloadHuman()')}`, c);
    (async () => {
        await vm.runInContext('reloadHuman()', c);
        ok('ANALYSIS-6: the human selects firing on a Shogi page load build no net and run no sweep', c.asked === 0 && c.swept === 0, [c.asked, c.swept]);
        c.game = 'chess';
        await vm.runInContext('reloadHuman()', c);
        ok('...on chess the same change still builds the model and draws the bands', c.asked === 1 && c.swept === 1, [c.asked, c.swept]);
        // a build already loading when the game switches to Xiangqi: it lands after applyGame's dispose ran

        vm.runInContext('humanChain = new Promise(r => { landHuman = () => { human = {dispose() { made.push("disposed"); }}; humanKey = "maia3|1500"; r(human); }; })', c);
        const land = vm.runInContext('landHuman', c);
        c.game = 'xiangqi';
        vm.runInContext('applyGame(true)', c);
        await vm.runInContext('analyseChain', c);
        land();
        await vm.runInContext('humanChain', c);
        ok('...a net still loading when Xiangqi is picked is disposed once it lands', c.made.join() === 'disposed' && vm.runInContext('human', c) === null, [c.made, vm.runInContext('human === null', c)]);
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-6 check threw: ' + (e && e.stack || e)); });
}
// ---- X1-1: a PGN's [Variant "Chess960"] tag (a quiet variant change) still names the engine swap ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const el = {textContent: '', className: ''};
    const conf = {};
    const c = vm.createContext({el, conf, loadLine: ['Loaded 12 moves.']});
    vm.runInContext(`const $ = (id) => (id === 'an_status' ? el : null);
        const cfg = (k) => conf[k]; const setCfg = (k, v) => { conf[k] = v; }; const anVariant = () => conf.an_variant;
        const ENGINES = [{id: 'sf-native', label: 'Stockfish (native)', kind: 'native'}, {id: 'stockfish-19-nnue', label: 'Stockfish 19', kind: 'wasm'}, {id: 'stockfish-18-nnue', label: 'Stockfish 18', kind: 'wasm'},
                         {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish', kind: 'wasm'}];
        const FAIRY_ONLY = ['crazyhouse']; const TRAPDOOR_ENGINE = 'trapdoor-native'; const FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
        const AN_VARIANTS = [['crazyhouse', 'Crazyhouse']];
        function syncBandRow() {} function reloadEngine() {} function reloadEngine2() {} let human = null;
        function loadFromInput() { status(...loadLine); }
        ${declSrc(an, 'status')}
        ${decls(an, 'NATIVE_960_WASM', 'engineFor')}
        ${decls(an, 'tr', 'variantName', 'engineLabel', 'setPick')}
        ${decls(an, 'variantTag', 'onVariantChange', 'refuseFairyOnly', 'swapNote')}`, c);
    Object.assign(conf, {an_variant: 'fischerandom', an_engine: 'sf-native', an_engine2: ''});
    c.onVariantChange(true);
    ok('X1-1: a quiet change to Chess960 (PGN tag) with a native engine still shows the swap note before the load line',
       el.textContent === 'Stockfish (native) cannot castle in Chess960; using Stockfish 19 here. Loaded 12 moves.', el.textContent);
    Object.assign(conf, {an_variant: 'crazyhouse', an_engine: 'stockfish-18-nnue'});
    c.onVariantChange(true);
    ok('...a quiet Fairy switch stays quiet (the Engine select itself shows Fairy-Stockfish)',
       el.textContent === 'Loaded 12 moves.' && conf.an_engine === 'fairy-stockfish-14-nnue', [el.textContent, conf.an_engine]);
}
// ---- X1-2: a crazyhouse FEN with a promoted-piece mark (Q~) loads as a FEN, and the mark is kept ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    c.st = [];
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'crazyhouse'; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {crazyhouse: 'crazyhouse'};
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const fen = 'r1bqkbnr/pppp1ppp/2n1p3/3Q~4/8/8/PPPP1PPP/RNB1KBNR[Nn] b KQkq - 0 1';
        const load = (text) => { c.st.length = 0; c.box.value = text; vm.runInContext('treeRoot = null; loadFromInput()', c); return vm.runInContext('treeRoot', c); };
        const fr = load(fen);
        const fenRes = {status: c.st[0]?.[0], fen: fr?.fen, promoted: fr?.promoted, holdings: fr?.holdings};
        const pr = load(`[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1... exd5 *`);
        res = {fenRes, pgnRoot: pr?.promoted, afterCapture: pr?.children[0]?.holdings};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('X1-2: the FEN box takes a crazyhouse FEN with "Q~": loaded as a position, the mark lifted onto the node, the placement intact',
       JSON.stringify(res?.fenRes) === JSON.stringify({status: 'Position loaded.', fen: 'r1bqkbnr/pppp1ppp/2n1p3/3Q4/8/8/PPPP1PPP/RNB1KBNR b KQkq - 0 1',
           promoted: 'd5', holdings: {w: 'n', b: 'n'}}), res);
    ok('...the same FEN in a PGN [FEN] tag keeps the mark, and capturing the promoted queen pockets a pawn',
       res?.pgnRoot === 'd5' && JSON.stringify(res?.afterCapture) === JSON.stringify({w: 'n', b: 'np'}), res);
}
// ---- X1-6: capturing the last promoted piece leaves no promoted square behind ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'crazyhouse'; const $ = (id) => (id === 'an_pgn' ? box : null); function status() {}
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {crazyhouse: 'crazyhouse'};
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        // a promoted queen on d5, taken by the e6 pawn; then the pawn that took it moves on to d4
        c.box.value = '[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "r1bqkbnr/pppp1ppp/2n1p3/3Q~4/8/8/PPPP1PPP/RNB1KBNR[Nn] b KQkq - 0 1"]\n\n1... exd5 2. N@c3 d4 *';
        vm.runInContext('loadFromInput()', c);
        const r = vm.runInContext('treeRoot', c);
        res = {root: r.promoted, afterCapture: r.children[0]?.promoted, afterPawnMove: r.children[0]?.children[0]?.children[0]?.promoted};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('X1-6: once the only promoted piece is captured no square stays marked, and the capturing pawn does not carry a mark on',
       JSON.stringify(res) === JSON.stringify({root: 'd5', afterCapture: '', afterPawnMove: ''}), res);
}
// ---- X1-7: the crazyhouse engine FEN marks promoted pieces (Q~), as Fairy writes and reads them ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'crazyhouse'; const $ = (id) => (id === 'an_pgn' ? box : null); function status() {}
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {crazyhouse: 'crazyhouse'};
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'engineFen')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        // b7xa8=Q: Fairy-Stockfish 14.0.1 itself answers "Q~6k/8/8/8/8/8/8/K7[R] b - - 0 1" for this line
        c.box.value = '[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "r6k/1P6/8/8/8/8/8/K7[] w - - 0 1"]\n\n1. bxa8=Q *';
        vm.runInContext('loadFromInput()', c);
        const promo = vm.runInContext('engineFen(treeRoot.children[0])', c);
        // and a loaded Q~ comes back out with its mark, so Copy FEN round-trips
        const fen = 'r1bqkbnr/pppp1ppp/2n1p3/3Q~4/8/8/PPPP1PPP/RNB1KBNR[Nn] b KQkq - 0 1';
        c.box.value = fen;
        vm.runInContext('loadFromInput()', c);
        res = {promo, roundTrip: vm.runInContext('engineFen(treeRoot)', c) === fen,
               plain: vm.runInContext(`engineFen({fen: '${'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'}', holdings: {w: '', b: ''}, promoted: ''})`, c)};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('X1-7: after b7xa8=Q the engine FEN is the one Fairy writes for that line, promoted queen marked',
       res?.promo === 'Q~6k/8/8/8/8/8/8/K7[R] b - - 0 1', res);
    ok('...a loaded Q~ FEN comes back out unchanged, and a position with no promoted piece carries no mark',
       res?.roundTrip === true && res?.plain === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[] w KQkq - 0 1', res);
}
// ---- audit 3.1.330 ANALYSISA-1: the panel's own Copy PGN tags load under their rules on Analysis and Review ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    c.st = [];
    c.conf = {an_variant: 'chess'};
    let res = null;
    try {
        // onVariantChange is stood in by what it does here: re-enter loadFromInput under the new rules
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => conf.an_variant; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg(k, v) { conf[k] = v; } function onVariantChange() { loadFromInput(); }
            ${declSrc(aj, 'PGN_VARIANTS')}
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const load = (from, text) => { c.conf.an_variant = from; c.st.length = 0; c.box.value = text; vm.runInContext('loadFromInput()', c);
            return {variant: c.conf.an_variant, last: c.st[c.st.length - 1]}; };
        res = {
            three: load('chess', '[Variant "3check"]\n\n1. e4 e5 2. Bc4 Nc6 3. Bxf7+ *'),
            std: load('crazyhouse', '[Variant "chess"]\n\n1. e4 e5 2. Nf3 *'),
            duck: load('crazyhouse', '[Variant "duck"]\n\n1. e4 e5 2. Nf3 *'),
            duckStd: load('chess', '[Variant "duck"]\n\n1. e4 e5 2. Nf3 *'),
            lichess: load('chess', '[Variant "Three-check"]\n\n1. e4 e5 2. Bc4 Nc6 3. Bxf7+ *'),
        };
        res.checks = vm.runInContext('treeRoot.children[0].children[0].children[0].children[0].children[0].checksLeft', c);
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('ANALYSISA-1: a panel Copy PGN tagged "3check" loads as Three-check, the check counted',
       res?.three?.variant === '3check' && JSON.stringify(res.three.last) === JSON.stringify(['Loaded 3 moves.', null])
       && JSON.stringify(res.checks) === JSON.stringify({w: 2, b: 3}), res);
    ok('...one tagged "chess" loads as standard from a Crazyhouse board',
       res?.std?.variant === 'chess' && JSON.stringify(res.std.last) === JSON.stringify(['Loaded 2 moves.', null]), res?.std);
    ok('...an unknown tag really switches to standard, and its warning survives the load line',
       res?.duck?.variant === 'chess' && res.duckStd?.variant === 'chess'
       && JSON.stringify(res.duck.last) === JSON.stringify(['Variant "duck" is not one this board can play -- loading as standard. Loaded 2 moves.', 'err'])
       && JSON.stringify(res.duckStd.last) === JSON.stringify(res.duck.last), [res?.duck, res?.duckStd]);
    ok('...the lichess spelling still maps', res?.lichess?.variant === '3check', res?.lichess);
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const rmap = vm.runInNewContext(declSrc(rv, 'RV_PGN_VARIANTS').replace('const RV_PGN_VARIANTS =', '(').replace(/};$/, '})'));
    const amap = vm.runInContext('PGN_VARIANTS', c);
    const ids = ['chess', 'fischerandom', 'crazyhouse', '3check', 'kingofthehill', 'antichess', 'atomic', 'horde', 'racingkings'];
    ok('...every variant id the panel writes maps to itself on Analysis and on Review',
       ids.every(id => amap?.[id] === id && rmap[id] === id), ids.map(id => [id, amap?.[id], rmap[id]]));
}
// ---- audit 3.1.330 ANALYSISA-2: a human net loading when Shogi / Xiangqi is picked is not rebuilt and swept ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(an, head);
    const c = vm.createContext({Promise, game: 'chess', built: 0, swept: 0, firstStart: null});
    vm.runInContext(`let bandRun = 0, human = null, humanKey = null, engine = null, engine2 = null, analyseChain = Promise.resolve(), humanChain = Promise.resolve();
        let pageGen = 0, lastBands = null, prefetching = null; const cursor = 0, positions = [{fen: 'start', turn: 'w'}], humanCache = new Map(), bandCache = new Map(), CFG = {an_band: 1500};
        const cfg = (k) => (k === 'an_human' ? 'maia1' : k === 'an_game' ? game : 1500);
        const el = () => ({style: {}, textContent: ''}); const $ = (id) => (['an_bands_wrap', 'an_bands', 'an_bands_meta'].includes(id) ? el() : null);
        function syncBandRow() {} function stopMatch() {} async function stopSearch() {} function showLargeGame() {}
        function largeOpts() {} function hideLargeGame() {} function takesRating() { return false; } function ratingFor(k, b) { return b; }
        function renderHumanLines() {} function render() {} function status() {} function engineOpts() { return {}; }
        function leftDuringLoad() { return false; } const anVariant = () => 'chess'; const humanCacheKey = (f) => f;
        const bandKey = (f, k) => f + k; function bandSteps() { return [1100, 1900]; } async function queueSweep(f) { return f(); }
        const tr = (k, d) => d;
        async function sweepBands() { swept++; return null; }
        function makeEngine() {
            built++;
            const start = !firstStart ? new Promise(r => { firstStart = r; }) : Promise.resolve();
            return {start: () => start, dispose() {}, analyse: async () => ({lines: []})};
        }
        ${fn('function largeGame()')}
        ${fn('function largeOpts(')}
        ${fn('function applyGame(')}
        ${fn('function ensureHuman(')}
        ${fn('async function buildHuman(')}
        ${fn('async function reloadHuman()')}
        ${fn('async function humanFor(')}
        ${fn('async function renderBands(')}`, c);
    (async () => {
        const settle = async () => { for (let i = 0; i < 50; i++) await null; };
        const done = vm.runInContext('reloadHuman()', c);   // the net starts loading on chess
        await settle();
        c.game = 'xiangqi';
        vm.runInContext('applyGame(true)', c);              // ...and Xiangqi is picked before it lands
        c.firstStart();
        await done; await settle();
        await vm.runInContext('humanChain', c); await settle();
        const res = {built: c.built, swept: c.swept, human: vm.runInContext('human === null', c)};
        ok('ANALYSISA-2: the net that lands after Xiangqi was picked is not rebuilt, and no ratings sweep runs',
           res.built === 1 && res.swept === 0 && res.human === true, res);
        c.game = 'chess'; c.built = 0; c.swept = 0;
        await vm.runInContext('reloadHuman()', c); await settle();
        ok('...back on chess the model builds and the bands sweep', c.built === 1 && c.swept === 1, [c.built, c.swept]);
    })().catch(e => { fails++; console.log('FAIL ANALYSISA-2 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 ANALYSISA-3 / REGRESS-1: a variant pick the box's [Variant] tag overrides swaps nothing for the rules not kept ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.el = {textContent: '', className: ''};
    c.box = {value: ''};
    c.conf = {};
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const $ = (id) => (id === 'an_pgn' ? box : id === 'an_status' ? el : null);
            const cfg = (k) => conf[k]; const setCfg = (k, v) => { conf[k] = v; }; const anVariant = () => conf.an_variant;
            const ENGINES = [{id: 'sf-native', label: 'Stockfish (native)', kind: 'native'}, {id: 'stockfish-19-nnue', label: 'Stockfish 19', kind: 'wasm'}, {id: 'stockfish-18-nnue', label: 'Stockfish 18', kind: 'wasm'},
                             {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish', kind: 'wasm'}];
            const FAIRY_ONLY = ['crazyhouse', '3check']; const TRAPDOOR_ENGINE = 'trapdoor-native'; const FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function syncBandRow() {} function reloadEngine() {} function reloadEngine2() {} let human = null;
            ${decls(aj, 'AN_VARIANTS')}
            ${declSrc(aj, 'status')}
            ${declSrc(aj, 'PGN_VARIANTS')}
            ${decls(aj, 'NATIVE_960_WASM', 'engineFor')}
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'onVariantChange', 'refuseFairyOnly', 'swapNote')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const pick = (variant, engine, text) => {
            Object.assign(c.conf, {an_variant: variant, an_engine: engine, an_engine2: ''});
            c.box.value = text; c.el.textContent = '';
            vm.runInContext('onVariantChange()', c);
            return {variant: c.conf.an_variant, engine: c.conf.an_engine, status: c.el.textContent};
        };
        res = {
            // a lichess game in the box, Crazyhouse picked: the tag keeps Standard
            zh: pick('crazyhouse', 'stockfish-18-nnue', '[Variant "Standard"]\n\n1. e4 e5 2. Nf3 *'),
            // REGRESS-1: native engine, a Crazyhouse game in the box, Chess960 picked
            c960: pick('fischerandom', 'sf-native', '[Variant "Crazyhouse"]\n\n1. e4 e5 2. Nf3 *'),
            // the tag is on the SECOND game of the box; the first is the one that loads
            second: pick('chess', 'stockfish-18-nnue', '[Event "a"]\n\n1. e4 e5 2. Nf3 *\n\n[Event "b"]\n[Variant "Antichess"]\n\n1. e3 b5 *'),
            secondPicked: pick('chess', 'stockfish-18-nnue', '[Event "a"]\n[Variant "Crazyhouse"]\n\n1. e4 e5 *\n\n[Event "b"]\n[Variant "Standard"]\n\n1. e3 *'),
            // no tag: the pick stands and its notes are given as before
            plain: pick('fischerandom', 'sf-native', '1. e4 e5 2. Nf3 *'),
        };
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('ANALYSISA-3: Crazyhouse picked over a Standard-tagged game: the engine is not switched to Fairy and no note names crazyhouse',
       res?.zh?.variant === 'chess' && res.zh.engine === 'stockfish-18-nnue' && !/Fairy|crazyhouse/.test(res.zh.status)
       && res.zh.status === 'The game in the box is tagged [Variant "Standard"], so it is analysed as Standard; clear the box to analyse Crazyhouse. Loaded 2 moves.', res?.zh);
    ok('...REGRESS-1: Chess960 picked over a Crazyhouse-tagged game says nothing about Chess960 castling, and the Fairy switch it did make is named',
       res?.c960?.variant === 'crazyhouse' && res.c960.engine === 'fairy-stockfish-14-nnue' && !/castle/.test(res.c960.status)
       && /^The game in the box is tagged \[Variant "Crazyhouse"\], so it is analysed as Crazyhouse; clear the box to analyse Chess960\. Engine switched to Fairy-Stockfish: only it plays Crazyhouse\. Loaded 2 moves\.$/.test(res.c960.status), res?.c960);
    ok('a [Variant] tag on a later game of the file does not change the rules of the one that loads',
       res?.second?.variant === 'chess' && res.second.engine === 'stockfish-18-nnue' && res.second.status === 'Loaded 2 moves.'
       && res?.secondPicked?.variant === 'crazyhouse', [res?.second, res?.secondPicked]);
    ok('...an untagged game keeps the pick and its Chess960 swap note',
       res?.plain?.variant === 'fischerandom' && res.plain.status === 'Stockfish (native) cannot castle in Chess960; using Stockfish 19 here. Loaded 2 moves.', res?.plain);
}
// ---- audit 3.1.330 ANALYSISA-4: picking a native engine on a Chess960 board says it runs the WASM build ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const cut = (a, b) => { const i = aj.indexOf(a), j = aj.indexOf(b, i); if (i < 0 || j < 0) throw new Error('slice ' + a); return aj.slice(i, j); };
    const c = vm.createContext({conf: {}, said: [], reloads: 0, handlers: {}});
    let res = null;
    try {
        vm.runInContext(`const $ = (id) => ({addEventListener: (ev, f) => { handlers[id] = f; }});
            const cfg = (k) => conf[k]; const anVariant = () => conf.an_variant;
            function status(t, k) { said.push([t, k]); } function reloadEngine() { reloads++; }
            const ENGINES = [{id: 'sf-native', label: 'Stockfish (native)', kind: 'native'}, {id: 'stockfish-19-nnue', label: 'Stockfish 19', kind: 'wasm'}, {id: 'stockfish-18-nnue', label: 'Stockfish 18', kind: 'wasm'}];
            ${decls(aj, 'NATIVE_960_WASM', 'engineFor')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${aj.includes('function swapNote(') ? decls(aj, 'swapNote') : ''}
            const TRAPDOOR_ENGINE = 'trapdoor-native'; const FAIRY_ENGINE = 'fairy-stockfish-14-nnue', FAIRY_ONLY = ['crazyhouse'];
            ${aj.includes('function refuseFairyOnly(') ? decls(aj, 'refuseFairyOnly') : ''}
            ${aj.includes('const picked = ') ? decls(aj, 'pulling', 'picked') : ''}
            ${cut("$('an_engine_select')?.addEventListener('change', ", "$('an_game_select')")}`, c);
        const pick = (variant, engine) => { c.said.length = 0; Object.assign(c.conf, {an_variant: variant, an_engine: engine}); c.handlers.an_engine_select(); return c.said.slice(); };
        res = {c960: pick('fischerandom', 'sf-native'), std: pick('chess', 'sf-native'), wasm: pick('fischerandom', 'stockfish-18-nnue'), reloads: c.reloads};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('ANALYSISA-4: native Stockfish picked on Chess960: the status line names the WASM build that runs',
       JSON.stringify(res?.c960) === JSON.stringify([['Stockfish (native) cannot castle in Chess960; using Stockfish 19 here.', null]]), res);
    ok('...on standard chess, or a WASM pick on Chess960, nothing is said; every pick still reloads the engine',
       res?.std?.length === 0 && res.wasm?.length === 0 && res.reloads === 3, res);
}
// ---- audit 3.1.330 ANALYSISB-3: the Analysis page answers a Polyglot book off its raw bytes, never parsing it into a Map ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const cut = (from, to) => { const a = an.indexOf(from), b = an.indexOf(to, a); return (a < 0 || b < 0) ? '' : an.slice(a, b); };
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, textContent: '', innerHTML: '', classList: {hidden: false, toggle(k, v) { this.hidden = !!v; }}});
    const c = vm.createContext({console, $: el, cfg: (k) => k === 'an_book', anVariant: () => 'chess', status: (t) => { c.said = t; },
        positions: [{fen: START}], cursor: 0, sanOf: (fen, uci) => uci, wireLineClicks: () => {},
        lineRow: (i, col, san, pv, val) => `<${san} ${val}>`, Core: {clamp: (x) => x}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/polyglot-random.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/polyglot.js', 'utf8'), c);
    const P = c.MephistoPolyglot;
    // a real sorted book: two moves from the start, one after 1.e4
    const enc = (u) => ((u.charCodeAt(1) - 49) << 9) | ((u.charCodeAt(0) - 97) << 6) | ((u.charCodeAt(3) - 49) << 3) | (u.charCodeAt(2) - 97);
    const rows = [[START, 'e2e4', 30], [START, 'd2d4', 10], [AFTER_E4, 'e7e5', 7]]
        .map(([f, u, w]) => ({k: P.polyglotKey(f), m: enc(u), w})).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : b.w - a.w));
    const buf = new ArrayBuffer(16 * rows.length), v = new DataView(buf);
    rows.forEach((r, i) => { v.setBigUint64(i * 16, r.k); v.setUint16(i * 16 + 8, r.m); v.setUint16(i * 16 + 10, r.w); });
    try { vm.runInContext('var bookMoves = null;\n' + cut('const {bufferLookup', 'import {wirePgnDrop}')
        + decls(an, 'tr', 'countText', 'onBookFile', 'keyOf', 'polyglotPositions', 'setLineRows', 'renderBook'), c); } catch (e) { console.log('slice threw: ' + e.message); }
    (async () => {
        try { await c.onBookFile({target: {files: [{name: 'big.bin', arrayBuffer: async () => buf}], value: 'x'}}); } catch (e) { c.said = 'threw ' + e.message; }
        ok('ANALYSISB-3: the status counts distinct positions (2, from 3 entries)', /big\.bin, 2 positions/.test(c.said || ''), c.said);
        ok('ANALYSISB-3: ...and the start position shows its two book moves, heaviest first',
           /^<e2e4 75%><d2d4 25%>$/.test(els.an_book_lines?.innerHTML || ''), els.an_book_lines?.innerHTML);
        c.positions = [{fen: AFTER_E4}];
        try { c.renderBook(); } catch (e) { /* reported below */ }
        ok('ANALYSISB-3: ...and 1.e4 shows its reply', els.an_book_lines?.innerHTML === '<e7e5 100%>', els.an_book_lines?.innerHTML);
    })();
}
// ---- audit 3.1.330 ANALYSISB-4: a JSON book written by another tool finds positions after a double pawn push ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, textContent: '', innerHTML: '', classList: {toggle() {}}});
    const c = vm.createContext({console, $: el, cfg: (k) => k === 'an_book', anVariant: () => 'chess', status: (t) => { c.said = t; },
        positions: [], cursor: 0, sanOf: (fen, uci) => uci, wireLineClicks: () => {},
        lineRow: (i, col, san) => `<${san}>`, Core: {clamp: (x) => x, parsePgn: () => []}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    try { vm.runInContext('var bookMoves = null; const lookupPolyglot = () => [];\n' + decls(an, 'onBookFile', 'keyOf', 'polyglotPositions', 'setLineRows', 'renderBook'), c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    // keys as lichess / python-chess / Stockfish write them: '-' unless a capture is possible
    const book = {
        'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1': ['c7c5', 'e7e5'],
        'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2': ['g1f3'],
        'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3': ['e5f6'],
        // one position reached at two move counts, as a tool that keys by the full FEN writes it
        'rnbqkb1r/pppppppp/5n2/8/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 2 2': [{uci: 'd2d4', weight: 3}, 'g2g3'],
        'rnbqkb1r/pppppppp/5n2/8/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 6 4': ['c2c4', 'g2g3'],
    };
    const board = new c.Chess();
    const after = (...sans) => { const g = new c.Chess(); sans.forEach(s => g.move(s)); return g.fen(); };
    const show = (fen) => { c.positions = [{fen}]; try { c.renderBook(); } catch (e) { return 'threw ' + e.message; } return els.an_book_lines?.innerHTML; };
    (async () => {
        try { await c.onBookFile({target: {files: [{name: 'repertoire.json', text: async () => JSON.stringify(book)}], value: 'x'}}); }
        catch (e) { c.said = 'threw ' + e.message; }
        ok('ANALYSISB-4: after 1.e4 (board FEN names e3) the book written with "-" answers', show(after('e4')) === '<c7c5><e7e5>', show(after('e4')));
        ok('ANALYSISB-4: ...and after 1.e4 c5 too', show(after('e4', 'c5')) === '<g1f3>', show(after('e4', 'c5')));
        ok('ANALYSISB-4: an en-passant square a pawn CAN take still keys the position (1.e4 d5 2.e5 f5: exf6 e.p.)',
           show(after('e4', 'd5', 'e5', 'f5')) === '<e5f6>', show(after('e4', 'd5', 'e5', 'f5')));
        ok('a position a JSON book lists twice, at two move counts, keeps the moves of both and adds their weights',
           show(after('Nf3', 'Nf6')) === '<d2d4><g2g3><c2c4>' && vm.runInContext(`bookMoves.entries.get(keyOf('${after('Nf3', 'Nf6')}')).map(m => m.weight).join()`, c) === '3,2,1',
           show(after('Nf3', 'Nf6')));
        ok('ANALYSISB-4: the key drops an en-passant square no pawn can take and keeps one it can (board and book keys alike)',
           /^[^ ]+ b KQkq -$/.test(c.keyOf(after('e4'))) && /f6$/.test(c.keyOf(after('e4', 'd5', 'e5', 'f5'))), c.keyOf(after('e4')));
    })();
}
// ---- 3.1.347 BUG-23: one bad game does not cost a PGN book the good ones, and only standard chess counts ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const said = [];
    const c = vm.createContext({console, $: () => null, status: (t, k) => said.push([t, k])});
    c.self = c;
    for (const f of ['/lib/chess.js', '/src/scripts/classify-core.js', '/src/options/pages/review/review-core.js']) vm.runInContext(fs.readFileSync(ROOT + f, 'utf8'), c);
    vm.runInContext('const Core = self.MephistoReviewCore; var bookMoves = null;\n'
        + decls(an, 'tr', 'countText', 'PGN_VARIANTS', 'onBookFile', 'keyOf', 'polyglotPositions') + 'function renderBook() {}', c);
    // -> [the status line, its kind, every book move in the file's order]
    const load = async (...games) => {
        said.length = 0; vm.runInContext('bookMoves = null', c);
        await c.onBookFile({target: {files: [{name: 'b.pgn', text: async () => games.join('\n\n')}], value: 'x'}});
        return [...(said[0] || []), vm.runInContext('bookMoves && [...bookMoves.entries.values()].flat().map(m => m.uci).join()', c)];
    };
    const GOOD = '[Event "good"]\n\n1. e4 e5 *', ANTI = '[Event "anti"]\n[Variant "Antichess"]\n\n1. e3 b5 *';
    const fen = (f) => `[Event "bad"]\n[SetUp "1"]\n[FEN "${f}"]\n\n1. Kd2 *`;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    let r = await load(GOOD);
    ok('BUG-23: a good PGN book loads with no word about skipped games', same(r, ['Book loaded: b.pgn, 2 positions.', null, 'e2e4,e7e5']), r);
    for (const [what, f] of [['a board-only FEN', '4k3/8/8/8/8/8/8/4K3'], ['a FEN that is just a word', 'nonsense']]) {
        r = await load(fen(f), GOOD);
        ok(`BUG-23: ${what} skips that game and says so; the good one loads`,
           same(r, ['Book loaded: b.pgn, 2 positions. Games skipped (another variant, or not readable): 1.', null, 'e2e4,e7e5']), r);
    }
    r = await load(ANTI, GOOD, ANTI.replace('Antichess', 'Crazyhouse'), ANTI.replace('Antichess', 'Chess960'), ANTI.replace('Antichess', 'Duck'));
    ok('BUG-23: games of another variant, known or not, add no move to the standard book', /, 2 positions\. .*: 4\.$/.test(r[0]) && r[2] === 'e2e4,e7e5', r);
    r = await load(...['Standard', 'From Position', 'chess'].map(v => ANTI.replace('Antichess', v)));
    ok('BUG-23: ...while the tags that mean standard chess do', same(r, ['Book loaded: b.pgn, 2 positions.', null, 'e2e3,b7b5']), r);
    r = await load(GOOD.replace('e5', 'e5 2. Ke4 Nc6'));
    ok('BUG-23: ...and a game with an illegal move keeps the moves before it', same(r, ['Book loaded: b.pgn, 2 positions.', null, 'e2e4,e7e5']), r);
    await load(GOOD);
    vm.runInContext('var kept = bookMoves', c); said.length = 0;
    await c.onBookFile({target: {files: [{name: 'v.pgn', text: async () => ANTI}], value: 'x'}});
    ok('BUG-23: a file of variant games only is refused with the reason, and the book loaded before stays',
       same(said, [['Could not read that book: it has no readable standard chess game, and a book here is for standard chess only', 'err']])
       && vm.runInContext('bookMoves === kept', c), said);
})().catch(e => { fails++; console.log('FAIL BUG-23 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 ANALYSISB-5: the Analysis book is standard chess only ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, textContent: '', innerHTML: '', classList: {hidden: false, toggle(k, v) { this.hidden = !!v; }}});
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const c = vm.createContext({console, $: el, cfg: (k) => k === 'an_book' || k === 'an_variant' ? (k === 'an_book' ? true : c.variant) : null,
        positions: [{fen: START}], cursor: 0, sanOf: (fen, uci) => uci, wireLineClicks: () => {},
        lineRow: (i, col, san) => `<${san}>`, Core: {clamp: (x) => x}, variant: 'chess'});
    try {
        vm.runInContext(declSrc(an, 'anVariant') + '\nconst lookupPolyglot = () => [];\nvar bookMoves = {name: "b.json", entries: new Map()};\n'
            + decls(an, 'keyOf', 'polyglotPositions', 'setLineRows', 'renderBook'), c);
        vm.runInContext(`bookMoves.entries.set(keyOf('${START}'), [{uci: 'e2e4', weight: 1}]);`, c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    const show = (v) => { c.variant = v; els.an_book_lines && (els.an_book_lines.innerHTML = ''); try { c.renderBook(); } catch (e) { return 'threw ' + e.message; }
        return els.an_book_wrap?.classList.hidden ? 'hidden' : els.an_book_lines?.innerHTML; };
    ok('ANALYSISB-5: standard chess shows the book move', show('chess') === '<e2e4>', show('chess'));
    for (const v of ['crazyhouse', '3check', 'kingofthehill', 'atomic', 'fischerandom']) {
        ok(`ANALYSISB-5: ${v} hides the standard-chess book at the same placement`, show(v) === 'hidden', show(v));
    }
}
// ---- audit 3.1.330 follow-up L5: a human answer landing after Xiangqi was picked does not redraw the hidden chess board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(an, head);
    const c = vm.createContext({Promise, game: 'chess', extras: 0, firstStart: null});
    vm.runInContext(`let bandRun = 0, match = null, human = null, humanKey = null, humanChain = Promise.resolve(), board = {position() {}};
        let pageGen = 0; const cursor = 0, positions = [{fen: 'start', turn: 'w'}], humanCache = new Map(), bandCache = new Map(), evalCache = new Map(), evalCache2 = new Map(), CFG = {an_band: 1500};
        const cfg = (k) => (k === 'an_human' ? 'maia1' : k === 'an_game' ? game : k === 'an_engine2' ? false : 1500);
        const $ = () => null; function syncBandRow() {} function takesRating() { return false; } function ratingFor(k, b) { return b; }
        function renderHumanLines() {} function status() {} function engineOpts() { return {}; } function leftDuringLoad() { return false; }
        const anVariant = () => 'chess'; const humanCacheKey = (f) => f; const bandKey = (f, k) => f + k;
        function buildBoard() {} function renderExtras() { extras++; } function renderEval() {} function renderEngineLines() {}
        function renderEngine2Lines() {} function renderArrows() {} function renderBook() {} function highlightMove() {} async function renderBands() {}
        function makeEngine() {
            const start = !firstStart ? new Promise(r => { firstStart = r; }) : Promise.resolve();
            return {start: () => start, dispose() {}, analyse: async () => ({lines: []})};
        }
        ${fn('function largeGame()')}
        ${fn('function largeOpts(')}
        ${fn('function ensureHuman(')}
        ${fn('async function buildHuman(')}
        ${fn('async function reloadHuman()')}
        ${fn('async function humanFor(')}
        function renderRing() {}
        ${fn('function render()')}`, c);
    (async () => {
        const settle = async () => { for (let i = 0; i < 50; i++) await null; };
        const done = vm.runInContext('reloadHuman()', c);   // the net starts loading on chess
        await settle();
        c.game = 'xiangqi';                                  // ...Xiangqi is picked before it lands
        c.firstStart();
        await done; await settle();
        ok('L5: reloadHuman finishing under Xiangqi does not render the hidden chess board (no opening/tablebase lookup)', c.extras === 0, c.extras);
        c.game = 'chess';
        vm.runInContext('render()', c);
        ok('...back on chess render() draws as before', c.extras === 1, c.extras);
    })().catch(e => { fails++; console.log('FAIL L5 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 follow-up L33: Analysis's tablebase line says when the local folder needs Re-allow, as the panel does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const tbEl = {textContent: ''}, keys = [];
    const P1 = {fen: 'K7/8/8/8/8/8/8/k6q b - - 0 1'}, P2 = {fen: 'K7/8/8/8/8/8/8/k6r b - - 0 1'};
    const answers = {[P1.fen]: {category: 'win', moves: [{uci: 'h1h8'}], localNeedsAllow: true}, [P2.fen]: {category: 'win', moves: [{uci: 'h1h8'}]}};
    const c = vm.createContext({tbEl, positions: [P1], cursor: 0, tbCache: new Map(), TB_MAX_MEN: 7, Promise,
        MephistoI18n: {t: (k, d) => { keys.push(k); return '(ALLOW)'; }},
        chrome: {runtime: {sendMessage: (m, cb) => cb(answers[m.tablebaseLookup.fen]), lastError: null}}});
    vm.runInContext(`const $ = (id) => (id === 'an_tb' ? tbEl : null); const anVariant = () => 'chess';
        const pieceCount = () => 3; const sanOf = () => 'Qh8'; const tbLabel = () => 'Tablebase: win';
        ${decls(an, 'renderExtras')}`, c);
    (async () => {
        await c.renderExtras(P1);
        ok('L33: an online answer flagged localNeedsAllow carries the panel\'s Re-allow note (same i18n key)',
           tbEl.textContent === 'Tablebase: win - Qh8 (ALLOW)' && keys.join() === 'panel.tb.local_allow', [tbEl.textContent, keys]);
        c.positions[0] = P2;
        await c.renderExtras(P2);
        ok('...an answer without the flag reads as before', tbEl.textContent === 'Tablebase: win - Qh8', tbEl.textContent);
    })().catch(e => { fails++; console.log('FAIL L33 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 follow-up L40/L41: a PGN with an illegal move keeps the loaded game and says "illegal move in the PGN" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''};
    c.st = [];
    let res = null;
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'chess'; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {};
            ${declSrc(aj, 'newChess')}
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const load = (text) => { c.st.length = 0; c.box.value = text; vm.runInContext('loadFromInput()', c); return vm.runInContext('[treeRoot, treeNode]', c); };
        const [good] = load('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6');
        const [root, node] = load('1. e4 f6 2. Qh5 a6');
        res = {kept: root === good && node === good, said: c.st[0]};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('L40: a PGN that stops on an illegal move leaves the loaded game\'s tree in place', res?.kept === true, res);
    ok('L41: ...and the page\'s own line reaches the user', JSON.stringify(res?.said) === JSON.stringify(['Illegal move in the PGN: a6', 'err']), res?.said);
}
// ---- audit 3.1.331 ANALYSIS-1: a start position whose side NOT to move is in check never reaches the engine (FEN box and PGN [FEN]) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console, MephistoI18n: {t: (k, d) => d}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''}; c.st = []; c.sent = []; c.v = 'chess';
    const load = (variant, text) => {
        c.v = variant; c.st.length = 0; c.sent.length = 0; c.box.value = text;
        try { vm.runInContext('treeRoot = null; loadFromInput()', c); } catch (e) { return {threw: String(e.message || e)}; }
        return {status: c.st[0]?.[0], kind: c.st[0]?.[1], engine: c.sent.length};
    };
    let res = {};
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => v; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {}
            function go() { sent.push(treeRoot.fen); }
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {};
            function newChess(fen) { return fen === undefined ? new Chess(anVariant()) : new Chess(anVariant(), fen); }
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const enPrise = '4k3/8/8/8/8/8/8/4R1K1 w - - 0 1';   // white to move with the black king in check from e1
        res = {fen: load('chess', enPrise), pgn: load('chess', `[SetUp "1"]\n[FEN "${enPrise}"]\n\n1. Kf2 *`),
               pgnNoKing: load('chess', '[SetUp "1"]\n[FEN "8/8/8/8/8/8/8/4K3 w - - 0 1"]\n\n1. Kf2 *'),
               zh: load('crazyhouse', '4k3/8/8/8/8/8/8/4R1K1[N] w - - 0 1'),
               legal: load('chess', '4k3/8/8/8/8/8/8/4R1K1 b - - 0 1'),
               legalPgn: load('chess', '[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4R1K1 b - - 0 1"]\n\n1... Kd7 *'),
               anti: load('antichess', '4k3/8/8/8/8/8/8/4R1K1 w - - 0 1')};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('331 ANALYSIS-1: a FEN with the side not to move in check is refused with a reason, and nothing goes to the engine',
       res.fen?.kind === 'err' && /not to move is in check/.test(res.fen?.status) && res.fen?.engine === 0, res);
    ok('331 ANALYSIS-1: ...the same position as a PGN [FEN] start is refused too (it was loaded as "Only 1 move understood")',
       res.pgn?.kind === 'err' && /not to move is in check/.test(res.pgn?.status) && res.pgn?.engine === 0, res.pgn);
    ok('331 ANALYSIS-1: a PGN [FEN] start now gets the FEN box\'s standard-chess checks (a missing king)',
       res.pgnNoKing?.kind === 'err' && /exactly one king/.test(res.pgnNoKing?.status) && res.pgnNoKing?.engine === 0, res.pgnNoKing);
    ok('331 ANALYSIS-1: ...and Crazyhouse, whose kings are royal, refuses it as well', res.zh?.kind === 'err' && res.zh?.engine === 0, res.zh);
    ok('331 ANALYSIS-1: the side TO move in check still loads, as a FEN and as a PGN start; antichess (no royal king) is not checked',
       res.legal?.status === 'Position loaded.' && res.legal?.engine === 1 && res.legalPgn?.engine === 1 && res.legalPgn?.kind !== 'err'
       && res.anti?.status === 'Position loaded.' && res.anti?.engine === 1, res);
}
// ---- audit 3.1.331 ANALYSIS-2: a crazyhouse drop is held to the rules (board, PGN replay, engine line) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console, MephistoI18n: {t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''}; c.st = [];
    let res = {};
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0, positions = [], match = null;
            const anVariant = () => 'crazyhouse'; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() { positions = [treeNode]; cursor = 0; } function buildBoard() {} function renderMoves() {} function renderPockets() {}
            function go() {} function armDrop() {} function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {crazyhouse: 'crazyhouse'};
            function newChess(fen) { return fen === undefined ? new Chess(anVariant()) : new Chess(anVariant(), fen); }
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess')}
            ${decls(aj, 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}
            let playing = '';
            ${decls(aj, 'playMove')}
            ${decls(aj, 'legalHere', 'scoreText', 'engineRowsHtml')}`, c);
        const drop = (fen, piece, sq) => { c.box.value = fen; vm.runInContext('loadFromInput()', c);
            return {played: vm.runInContext(`playMove(null, ${JSON.stringify(sq)}, null, ${JSON.stringify(piece)})`, c), fen: vm.runInContext('treeNode.fen', c)}; };
        const check = '4r2k/8/8/8/8/8/8/4K3[N] w - - 0 1';   // white in check from e8, a knight in hand
        res.inCheckElsewhere = drop(check, 'n', 'a3');
        res.block = drop(check, 'n', 'e4');
        res.pawnLast = drop('7k/8/8/8/8/8/8/4K3[P] w - - 0 1', 'p', 'e8');
        res.pawnFirst = drop('7k/8/8/8/8/8/8/4K3[P] w - - 0 1', 'p', 'a1');
        res.pawnOk = drop('7k/8/8/8/8/8/8/4K3[P] w - - 0 1', 'p', 'e4');
        const pgn = (mv) => { c.st.length = 0; c.box.value = `[Variant "Crazyhouse"]\n[SetUp "1"]\n[FEN "${check}"]\n\n1. ${mv} *`;
            vm.runInContext('loadFromInput()', c); return c.st[0]; };
        res.pgnBad = pgn('N@a3'); res.pgnGood = pgn('N@e4');
        res.legal = ['N@a3', 'N@e4', 'P@e1', 'P@e8'].map(u => vm.runInContext(`legalHere(${JSON.stringify(check)}, ${JSON.stringify(u)})`, c));
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('331 ANALYSIS-2: a drop that leaves the own king in check is refused, a drop that blocks the check is played',
       res.inCheckElsewhere?.played === false && res.block?.played === true && /^4r2k\/8\/8\/8\/4N3\//.test(res.block?.fen), res);
    ok('331 ANALYSIS-2: a pawn cannot be dropped on the last or the first rank, and still can in between',
       res.pawnLast?.played === false && res.pawnFirst?.played === false && res.pawnOk?.played === true, res);
    ok('331 ANALYSIS-2: a PGN replaying an illegal drop is refused, a legal one loads',
       res.pgnBad?.[1] === 'err' && /Illegal move in the PGN: N@a3/.test(res.pgnBad?.[0]) && res.pgnGood?.[1] !== 'err', [res.pgnBad, res.pgnGood]);
    ok('331 ANALYSIS-2: an engine drop line is legal here only when the drop is (not into check, not onto the king, not a back-rank pawn)',
       JSON.stringify(res.legal) === JSON.stringify([false, true, false, false]), res.legal);
}
// ---- audit 3.1.331 ANALYSIS-3: turning the human model Off clears its rating chart and its arrow at once ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(an, head);
    const c = vm.createContext({Promise, kind: '', calls: []});
    vm.runInContext(`let bandRun = 0, human = {dispose() {}}, humanKey = 'maia|1500', humanChain = Promise.resolve();
        const cursor = 0, positions = [{fen: 'start', turn: 'w'}], humanCache = new Map(), bandCache = new Map(), CFG = {an_band: 1500};
        const evalCache = new Map([['start', {lines: [{pv: ['e2e4']}]}]]);
        const cfg = (k) => (k === 'an_human' ? kind : 1500); const anVariant = () => 'chess';
        function syncBandRow() {} function largeGame() { return false; } function takesRating() { return false; } function ratingFor(k, b) { return b; }
        function renderHumanLines() {} function render() { calls.push('render'); } function status() {}
        function ensureHuman() { return Promise.resolve(null); } async function humanFor() {}
        function renderArrows(pos, ev, hum) { calls.push('arrows:' + (ev ? 'engine' : '-') + ':' + (hum ? 'human' : 'none')); }
        function renderBands(pos) { calls.push('bands:' + (kind || 'off')); }
        ${fn('async function reloadHuman()')}`, c);
    (async () => {
        await vm.runInContext('reloadHuman()', c);
        ok('331 ANALYSIS-3: Off redraws the arrows without the human one (engine arrows kept) and lets renderBands hide the chart',
           c.calls.join() === 'arrows:engine:none,bands:off', c.calls);
        // a build that came back null with a model still chosen is the page being left mid-load: no sweep for it
        c.calls.length = 0; c.kind = 'maia';
        vm.runInContext("human = null; humanKey = null", c);
        await vm.runInContext('reloadHuman()', c);
        ok('331 ANALYSIS-3: ...a null build with a model still chosen (the page left mid-load) draws nothing and starts no sweep', c.calls.length === 0, c.calls);
    })().catch(e => { fails++; console.log('FAIL 331 ANALYSIS-3 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.331 LARGEBOARD-1: no move is played off a perft list the board has already left ----
// The REAL large-board.js runs in a vm against a stub DOM and a stub engine that answers like Fairy:
// `d` prints the FEN after the moves it accepts and stops at the first one it rejects, `go perft 1`
// lists that position's moves. Answers are queued, so a check can land a click between two of them.
// The harness is shared with the LARGEBOARD-2/3/4 blocks below.
globalThis.largeBoardHarness = (table, {failStart = false} = {}) => {
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
        classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
        fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
    const queue = [], sent = [];
    class Eng {
        constructor(name, opts) { this.variant = opts.variant; this.listeners = []; this.pos = []; }
        async start() { if (failStart) throw new Error('Failed to fetch dynamically imported module'); }
        dispose() {}
        emit(lines) { for (const line of lines) for (const f of this.listeners.slice()) f({kind: 'line', line}); }
        once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
        at() {
            const T = table[this.variant]; let key = '';
            for (const m of this.pos) { const k = key ? key + ' ' + m : m; if (!T[key].legal.includes(m) || !T[k]) break; key = k; }
            return T[key];
        }
        send(c) {
            sent.push(c);
            const p = /^position fen .+?(?: moves (.*))?$/.exec(c);
            if (p) { this.pos = p[1] ? p[1].split(' ') : []; return; }
            const pos = this.at();
            if (c === 'd') queue.push(() => this.emit(['Fen: ' + pos.fen, 'Checkers: ']));
            if (c === 'go perft 1') queue.push(() => this.emit([...pos.legal.map(m => m + ': 1'), 'Nodes searched: ' + pos.legal.length]));
        }
        startInfinite() { return {stop: async () => {}}; }
    }
    const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false},
                                  setTimeout, clearTimeout, console});
    ctx.self = ctx;
    ctx.MephistoEngines = {WasmEngine: Eng};
    ctx.MephistoReviewCore = {isMateScore: () => false};
    // the real i18n layer (no locale loaded, so English): the meta's node count is its nodes()
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
    vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
    const tick = () => new Promise(r => setTimeout(r, 0));
    return {
        L: ctx.L, el, queue, sent, tick,
        // deliver queued answers until nothing new has been asked for a few ticks
        settle: async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } },
        until: async (cond) => { for (let i = 0; i < 500 && !cond(); i++) { await tick(); if (!cond() && queue.length) queue.shift()(); } return cond(); },
        sq: (f, r) => el('an_lg_board').fire('click', {target: {closest: (s) => s === '.an-lg-hit' ? {dataset: {f: String(f), r: String(r)}} : null}}),
        row: (mv) => el('an_lg_lines').fire('click', {target: {closest: (s) => s === '[data-move]' ? {dataset: {move: mv}} : null}}),
        text: (id) => el(id).innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
        opts: () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0}),
    };
};
// a few real positions; the page knows no rules, so only the FENs need to parse
globalThis.largeBoardTable = () => {
    const S0 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[] w - - 0 1';
    const S1 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL[] b - - 1 1';
    const S2 = 'lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL[] w - - 0 2';
    const X0 = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
    return {S0, S1, S2, X0, shogi: {'': {fen: S0, legal: ['c3c4', 'h3h4']}, 'c3c4': {fen: S1, legal: ['g7g6']},
                                    'c3c4 g7g6': {fen: S2, legal: []}},       // S2 stands in for a mate: no moves
            xiangqi: {'': {fen: X0, legal: ['h3e3']}}};
};
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const T = largeBoardTable();
    try {
        // a board move, then at once a click on an engine-line row from the position before it
        let h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.sq(2, 2); h.sq(2, 3); h.row('h3h4'); await h.settle();
        ok('LARGEBOARD-1: a line-row click before the refresh lands is not recorded as a move the engine then drops',
           h.text('an_lg_moves') === '1. c3c4' && h.el('an_lg_fen').value === T.S1, [h.text('an_lg_moves'), h.el('an_lg_fen').value]);
        // Prev while the refresh for c3c4 is still asking: that refresh's answer must not re-arm the board
        h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.sq(2, 2); h.sq(2, 3);
        await h.until(() => h.sent.filter(c => c === 'go perft 1').length === 2);
        h.el('an_lg_prev').fire('click');
        h.queue.shift()();                          // the c3c4 perft answer arrives after the Prev
        for (let i = 0; i < 5; i++) await h.tick();
        h.sq(6, 6); h.sq(6, 5);                     // Gote g7g6 off the superseded list
        await h.settle();
        ok('LARGEBOARD-1: ...nor off the answer of a refresh a newer one (Prev) has superseded',
           h.text('an_lg_moves') === '1. c3c4' && h.el('an_lg_fen').value === T.S0, [h.text('an_lg_moves'), h.el('an_lg_fen').value]);
        // Shogi -> Xiangqi: a click on the shogi board while the xiangqi engine loads
        h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.L.showLargeGame('xiangqi', h.opts);
        let threw = null;
        try { h.sq(2, 2); h.sq(2, 3); } catch (e) { threw = e.message; }
        await h.settle();
        ok('LARGEBOARD-1: a click on the old game\'s board during a game switch neither throws nor records a move',
           threw === null && h.text('an_lg_moves') === '' && h.el('an_lg_fen').value === T.X0 && h.el('an_lg_turn').textContent === 'Red to move',
           [threw, h.text('an_lg_moves'), h.el('an_lg_turn').textContent]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-1: the harness threw ' + e.message); }
})();
// ---- audit 3.1.331 LARGEBOARD-2: the game-over line and a refused Load do not outlive their position ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    if (!globalThis.largeBoardHarness) { fails++; return console.log('FAIL LARGEBOARD-2: the LARGEBOARD-1 harness is missing'); }
    const T = largeBoardTable();
    try {
        let h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        h.sq(6, 6); h.sq(6, 5); await h.settle();          // into the no-moves position
        const over = h.el('an_lg_status').textContent;
        h.el('an_lg_prev').fire('click'); await h.settle();
        ok('LARGEBOARD-2: Prev from a game-over position clears "No legal moves" once the live position is drawn',
           /No legal moves/.test(over) && h.el('an_lg_status').textContent === '' && h.el('an_lg_fen').value === T.S1,
           [over, h.el('an_lg_status').textContent]);
        h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.el('an_lg_fen').value = 'lnsgkgsnl/9 w - - 0 1';
        h.el('an_lg_load').fire('click');
        const refused = h.el('an_lg_status').textContent;
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        ok('LARGEBOARD-2: a refused Load\'s message goes once a move is played on the board below it',
           /^Not a Shogi FEN/.test(refused) && h.el('an_lg_status').textContent === '' && h.text('an_lg_moves') === '1. c3c4',
           [refused, h.el('an_lg_status').textContent]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-2: the harness threw ' + e.message); }
})();
// ---- audit 3.1.331 LARGEBOARD-3: the engine-lines column stops saying "thinking…" when nothing will search ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    if (!globalThis.largeBoardHarness) { fails++; return console.log('FAIL LARGEBOARD-3: the LARGEBOARD-1 harness is missing'); }
    const T = largeBoardTable();
    try {
        let h = largeBoardHarness(T);
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        const live = h.text('an_lg_lines');
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        h.sq(6, 6); h.sq(6, 5); await h.settle();          // into the no-moves position
        ok('LARGEBOARD-3: a game-over position shows "not running" in the lines column and meta, not "thinking…"',
           live === 'thinking…' && h.text('an_lg_lines') === 'not running' && h.el('an_lg_meta').textContent === 'not running',
           [live, h.text('an_lg_lines'), h.el('an_lg_meta').textContent]);
        h = largeBoardHarness(T, {failStart: true});
        h.L.showLargeGame('xiangqi', h.opts); await h.settle();
        ok('LARGEBOARD-3: ...and so does an engine that failed to start, with the reason in the status line',
           h.el('an_lg_status').textContent === 'Failed to fetch dynamically imported module' && h.text('an_lg_lines') === 'not running'
           && h.el('an_lg_meta').textContent === 'not running', [h.el('an_lg_status').textContent, h.text('an_lg_lines')]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-3: the harness threw ' + e.message); }
})();
// ---- audit 3.1.331 LARGEBOARD-4: a FEN with UCI tokens after it is refused, not sent ahead of the page's moves ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lj = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const lctx = vm.createContext({});
    vm.runInContext(decls(lj, 'LARGE_GAMES', 'parseLargeFen', 'parseLargeMove', 'sqName', 'kingEnPrise', 'largeCandidates') + ';this.P = {LARGE_GAMES, parseLargeFen};', lctx);
    const P = lctx.P, S0 = P.LARGE_GAMES.shogi.start, X0 = P.LARGE_GAMES.xiangqi.start;
    const why = (v, fen) => { try { P.parseLargeFen(v, fen); return 'accepted'; } catch (e) { return e.key; } };
    ok('LARGEBOARD-4: "<fen> moves c3c4", a seventh field, or a moves token in a short FEN is refused; the six-field and two-field forms still load',
       JSON.stringify([why('shogi', S0 + ' moves c3c4'), why('xiangqi', X0 + ' 7'), why('shogi', S0.split(' ').slice(0, 2).join(' ') + ' moves c3c4'),
                       why('shogi', S0), why('xiangqi', X0), why('shogi', S0.split(' ').slice(0, 2).join(' '))])
       === JSON.stringify(['extra', 'extra', 'extra', 'accepted', 'accepted', 'accepted']),
       [why('shogi', S0 + ' moves c3c4'), why('xiangqi', X0 + ' 7')]);
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    const miss = Object.entries(locs).filter(([k, l]) => !l['an.lg_err_extra'] || (k !== 'en' && l['an.lg_err_extra'] === locs.en['an.lg_err_extra'])).map(([k]) => k);
    ok('LARGEBOARD-4: ...its reason is translated in every locale', /extra: \['an\.lg_err_extra', /.test(lj) && miss.length === 0, miss);
    if (!globalThis.largeBoardHarness) { fails++; return console.log('FAIL LARGEBOARD-4: the LARGEBOARD-1 harness is missing'); }
    try {
        const h = largeBoardHarness(largeBoardTable());
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.el('an_lg_fen').value = S0 + ' moves c3c4';
        h.el('an_lg_load').fire('click'); await h.settle();
        const st = h.el('an_lg_status').textContent;
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        const pos = h.sent.filter(c => /^position /.test(c)).pop();
        ok('LARGEBOARD-4: Load refuses it with a reason, and the next board move is sent after the old start, once',
           /^Not a Shogi FEN: /.test(st) && pos === `position fen ${S0} moves c3c4` && h.text('an_lg_moves') === '1. c3c4', [st, pos]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-4: the harness threw ' + e.message); }
})();
// ---- audit 3.1.332 ANALYSIS-1: the Engine / Second-engine selects refuse a mainline Stockfish under a Fairy-only variant ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const store = {}, sels = {an_engine_select: {value: ''}, an_engine2_select: {value: ''}};
    const c = vm.createContext({CFG: {an_variant: 'chess', an_engine: 'stockfish-18-nnue', an_engine2: ''},
        MephistoConfig: {get: (k) => store[k], set: (k, v) => { store[k] = v; }},
        MephistoI18n: {t: (k, d, vars) => d.replace(/\{(\w+)\}/g, (_, n) => vars[n])},
        ENGINES: [{id: 'stockfish-18-nnue', label: 'Stockfish 18'}, {id: 'fairy-stockfish-14-nnue', label: 'Fairy-Stockfish 14'}],
        $: (id) => sels[id] || null});
    try {
        vm.runInContext(decls(aj, 'tr', 'AN_VARIANTS', 'FAIRY_ONLY', 'FAIRY_ENGINE', 'TRAPDOOR_ENGINE', 'anVariant', 'variantName', 'engineLabel', 'setPick') + decls(aj, 'cfg', 'setCfg')
            + declSrc(aj, 'refuseFairyOnly') + '\n', c);
    } catch (e) { console.log('ANALYSIS-1 slice threw: ' + e.message); }
    const set = (k, v) => { store[k] = JSON.stringify(v); };
    const run = (k, fb) => { try { return vm.runInContext(`refuseFairyOnly(${JSON.stringify(k)}, ${JSON.stringify(fb)})`, c); } catch (e) { return 'threw ' + e.message; } };
    set('an_variant', '3check'); set('an_engine', 'stockfish-18-nnue');
    const n1 = run('an_engine', 'fairy-stockfish-14-nnue');
    ok('ANALYSIS-1: picking Stockfish 18 as Engine under Three-check puts Fairy back and says why',
       /Three-check/.test(n1) && /Stockfish 18/.test(n1) && store.an_engine === '"fairy-stockfish-14-nnue"' && sels.an_engine_select.value === 'fairy-stockfish-14-nnue', [n1, store.an_engine]);
    set('an_variant', 'crazyhouse'); set('an_engine2', 'stockfish-18-nnue');
    const n2 = run('an_engine2', '');
    ok('ANALYSIS-1: ...a mainline Second engine under Crazyhouse is cleared', !!n2 && store.an_engine2 === '""' && sels.an_engine2_select.value === '', [n2, store.an_engine2]);
    set('an_engine', 'fairy-stockfish-14-nnue');
    ok('ANALYSIS-1: ...Fairy itself stands', run('an_engine', 'fairy-stockfish-14-nnue') === '');
    set('an_variant', 'fischerandom'); set('an_engine', 'stockfish-18-nnue');
    ok('ANALYSIS-1: ...and any engine stands under Chess960 / standard', run('an_engine', 'fairy-stockfish-14-nnue') === '' && store.an_engine === '"stockfish-18-nnue"');
    ok('ANALYSIS-1: ...both select handlers run the check before loading',
       /an_engine_select'\)\?\.addEventListener\('change', (?:picked\()?\(\) => \{\s*const refused = refuseFairyOnly\('an_engine', FAIRY_ENGINE\)/.test(aj)
       && /an_engine2_select'\)\?\.addEventListener\('change', (?:picked\()?\(\) => \{\s*const refused = refuseFairyOnly\('an_engine2', ''\)/.test(aj));
}
// ---- audit 3.1.332 ANALYSIS-2: a compare-nets table is discarded when the user steps along the same line meanwhile ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const i = aj.indexOf('async function compareNets()'), j = aj.indexOf('function renderCmp(', i);
    const els = {an_cmp_out: {innerHTML: '', classList: {remove() {}}}, an_cmp_meta: {textContent: ''}, an_cmp: {disabled: false}};
    const c = vm.createContext({els, drawn: [], step: null});
    vm.runInContext(`var positions = [], cursor = 0, pageGen = 0; const $ = (id) => els[id];
        const CMP_NETS = [{id: 'maia3', label: 'Maia-3'}]; const CFG = {an_band: '1500'}; const MAIA2_FIRST_PLY = 0;
        const anVariant = () => 'chess', cfg = () => '1500', nearestMaia1Band = (b) => b, fenPly = () => 9, engineOpts = () => ({});
        const makeEngine = () => ({start: async () => {}, dispose() {}, analyse: async () => { if (step) step(); return {lines: [{pv: ['e2e4'], prob: 0.5}]}; }});
        function renderCmp(pos, cols) { drawn.push(pos.ply); }
        const esc = String;
        ${decls(aj, 'tr')}
        ${i < 0 ? '' : aj.slice(i, j)}`, c);
    // one line of nodes; stepping rebuilds nothing, it only moves the cursor (go() keeps the same node objects)
    const run = async (from, to) => {
        c.drawn.length = 0; els.an_cmp_meta.textContent = '';
        vm.runInContext(`positions = Array.from({length: 12}, (_, k) => ({ply: k, fen: 'f' + k, turn: 'w'})); cursor = ${from};`, c);
        c.step = () => vm.runInContext(`cursor = ${to};`, c);
        await vm.runInContext('compareNets()', c);
        return {drawn: c.drawn.slice(), meta: els.an_cmp_meta.textContent};
    };
    const moved = await run(5, 10), stayed = await run(5, 5);
    ok('ANALYSIS-2: asked at ply 5, the board stepped to ply 10 on the same line: the table is discarded, not drawn',
       moved.drawn.length === 0 && /discarded/.test(moved.meta), moved);
    ok('ANALYSIS-2: ...a board still at ply 5 gets its table', JSON.stringify(stayed.drawn) === '[5]' && /ply 5/.test(stayed.meta), stayed);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.332 ANALYSIS-3: a pasted FEN with '-' for en passant after a double step still gets its opening name ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const cut = (a, b) => { const i = aj.indexOf(a), j = aj.indexOf(b, i); if (i < 0 || j < 0) throw new Error('slice ' + a); return aj.slice(i, j); };
    const table = fs.readFileSync(ROOT + '/src/options/pages/review/openings.json', 'utf8');
    const opEl = {textContent: 'x'};
    const c = vm.createContext({opEl, table});
    vm.runInContext(`let openingBook = null, tbCache = new Map(); var positions = [], cursor = 0;
        const $ = (id) => id === 'an_opening' ? opEl : null, anVariant = () => 'chess';
        const chrome = {runtime: {getURL: (p) => p}}; const fetch = async () => ({ok: true, json: async () => JSON.parse(table)});
        ${decls(aj, 'loadOpeningBook')}
        ${cut('async function renderExtras(pos)', '    if (tbEl) {')}}
        ${declSrc(aj, 'keyOf')}`, c);
    const name = async (fens) => {
        vm.runInContext(`positions = ${JSON.stringify(fens.map(f => ({fen: f})))}; cursor = positions.length - 1;`, c);
        opEl.textContent = 'x';
        await vm.runInContext('renderExtras(positions[cursor])', c);
        return opEl.textContent;
    };
    const lichessE4 = await name(['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1']);
    const played = await name(['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1']);
    const sicilian = await name(['rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2']);
    ok('ANALYSIS-3: the lichess FEN after 1.e4 (ep "-") is named like 1.e4 played on the board',
       lichessE4 !== '' && lichessE4 === played && /^B00/.test(played), [lichessE4, played]);
    ok('ANALYSIS-3: ...and the lichess FEN after 1.e4 c5 reads the Sicilian', /^B20 Sicilian/.test(sicilian), sicilian);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.332 ANALYSIS-4: no human net is built, or kept, for a chess-variant board ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (sig) => declOf(aj, sig).slice(0, -1);
    const store = {an_variant: '"crazyhouse"', an_human: '"maia3"', an_band: '"1500"', an_game: ''};
    const c = vm.createContext({store, started: []});
    vm.runInContext(`const MephistoConfig = {get: (k) => store[k]}; const CFG = {an_band: '1500', an_variant: 'chess'};
        ${fn('function cfg(key)')}
        let pageGen = 0, human = null, humanKey = null, bandRun = 0, cursor = 0, positions = [{fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'}];
        const humanCache = new Map(), bandCache = new Map(); let humanChain = Promise.resolve();
        function syncBandRow() {} function renderHumanLines() {} function render() {} function renderBands() {} function renderArrows() {} function status() {}
        function takesRating(k) { return k === 'maia3'; } function ratingFor(k, b) { return b; } function engineOpts() { return {}; } function leftDuringLoad() { return false; }
        function humanCacheKey(f) { return f; } function bandKey(f, k) { return f + k; } const evalCache = new Map();
        function makeEngine(kind) { return {start: async () => { started.push(['start', kind]); }, dispose() { started.push(['dispose']); }, send() {}, analyse: async () => ({lines: []})}; }
        ${['function anVariant()', 'function largeGame()', 'function ensureHuman(', 'async function buildHuman(', 'async function reloadHuman('].map(fn).join('\n')}`, c);
    await vm.runInContext('reloadHuman()', c);
    await vm.runInContext('humanChain', c);
    ok('ANALYSIS-4: the page-open change event under a saved Crazyhouse loads no human net',
       !c.started.some(x => x[0] === 'start') && vm.runInContext('human', c) === null, c.started);
    vm.runInContext(`human = {dispose() { started.push(['dispose']); }, send() {}}; humanKey = 'maia3|1500';`, c);
    c.started.length = 0;
    await vm.runInContext('reloadHuman()', c);
    ok('ANALYSIS-4: ...a net loaded on chess is freed once the board is a variant, not retuned and kept',
       JSON.stringify(c.started) === '[["dispose"]]' && vm.runInContext('human', c) === null, c.started);
    ok('ANALYSIS-4: ...and a variant change frees the loaded net', /if \(v !== 'chess' && human\) reloadHuman\(\);/.test(fn('function onVariantChange(')));
})().catch(e => { fails++; console.log('FAIL ANALYSIS-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.333 ANALYSIS-1: Lines/Threads/Memory rebuild the Second engine too ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const asrc = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('ANALYSIS-1 (3.1.333): a Lines/Threads/Memory change drops the Second engine as well as the first',
       /\['an_lines_input', 'an_threads_input', 'an_hash_input'\]\)\s*\$\(id\)\?\.addEventListener\('change', \(\) => \{ reloadEngine2\(false\); reloadEngine\(\); \}\)/.test(asrc));
    ok('ANALYSIS-1 (3.1.333): reloadEngine2(false) drops the engine without a second analyse', /function reloadEngine2\(rerun = true\)[\s\S]*?if \(rerun\) go\(cursor\);\n\}/.test(asrc)); }
// ---- audit 3.1.335 ANALYSIS-1: analyseNow stands down when the page was left while the second engine loaded ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const body = "let playing = '';\n" + decls(aj, 'tr', 'setMeta', 'engine2Unavailable', 'analyseNow');
    const els = {}, $ = (id) => (els[id] = els[id] || {id, textContent: '', innerHTML: '', dataset: {}, classList: {toggle() {}}});
    const calls = [];
    let release2 = null;
    const fake = {startInfinite: () => ({stop: () => Promise.resolve()})};
    const store = {an_time: 5, an_limit_kind: 'time', an_depth: 20, an_engine2: 'sf18'};
    const run = async (mode) => {
        calls.length = 0;
        const pc = vm.createContext({Math, String, Promise, Error, console, $, esc: String, cfg: (k) => store[k], CFG: {an_depth: 20}, AN_DEPTH_MAX: 99, AN_INFINITE: 999,
            pageGen: 0, match: null, largeGame: () => false, cursor: 0, positions: [{fen: 'f', turn: 'w'}], stopSearch: () => Promise.resolve(),
            ensureEngine: async () => fake,
            // the second engine is still loading when the page is left; it then resolves null (disposed) or throws
            ensureEngine2: () => new Promise((res, rej) => { release2 = () => (mode === 'throw' ? rej(new Error('gone')) : res(null)); }),
            status: (t) => calls.push('status'), engineFen: (p) => p.fen, evalCache: new Map(), evalCache2: new Map(), humanCache: new Map(),
            humanCacheKey: (f) => f, renderEval() {}, renderEngineLines() {}, renderEngine2Lines() {}, renderArrows() {},
            humanFor: () => { calls.push('humanFor'); return Promise.resolve(); }, render() {}, renderBands: () => calls.push('renderBands'),
            renderBook() {}, liveSearch: null, liveSearch2: null, searchTimer: null,
            setTimeout: (f, ms) => { calls.push('timer'); return 1; }});
        vm.runInContext(body, pc);
        const p = vm.runInContext('analyseNow(0)', pc);
        for (let k = 0; k < 20; k++) await null;
        pc.pageGen = 1;                       // teardown: the page was left
        release2();
        await p;
        return calls.slice();
    };
    const a = await run('null');
    ok('ANALYSIS-1 (3.1.335): a second engine disposed mid-load does not lead on to humanFor (no Maia net behind Settings)', !a.includes('humanFor') && !a.includes('renderBands'), a);
    ok('ANALYSIS-1 (3.1.335): ...nor arms the search timer for a page nobody is on', !a.includes('timer'), a);
    const b = await run('throw');
    ok('ANALYSIS-1 (3.1.335): a second engine that throws after the page was left does not lead on to humanFor either', !b.includes('humanFor') && !b.includes('renderBands'), b);
    // control: the same visit with the page still open reaches humanFor as before
    calls.length = 0;
    {
        const pc = vm.createContext({Math, String, Promise, Error, console, $, cfg: (k) => store[k], CFG: {an_depth: 20}, AN_DEPTH_MAX: 99, AN_INFINITE: 999,
            pageGen: 0, match: null, largeGame: () => false, cursor: 0, positions: [{fen: 'f', turn: 'w'}], stopSearch: () => Promise.resolve(),
            ensureEngine: async () => fake, ensureEngine2: async () => null,
            status() {}, engineFen: (p) => p.fen, evalCache: new Map(), evalCache2: new Map(), humanCache: new Map(),
            humanCacheKey: (f) => f, renderEval() {}, renderEngineLines() {}, renderEngine2Lines() {}, renderArrows() {},
            humanFor: () => { calls.push('humanFor'); return Promise.resolve(); }, render() {}, renderBands: () => calls.push('renderBands'),
            renderBook() {}, liveSearch: null, liveSearch2: null, searchTimer: null, setTimeout: () => 1});
        vm.runInContext(body, pc);
        await vm.runInContext('analyseNow(0)', pc);
    }
    ok('ANALYSIS-1 (3.1.335): ...while on the page the human column still runs', calls.includes('humanFor') && calls.includes('renderBands'), calls);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.335 ANALYSIS-2: Flip redraws the crazyhouse pockets onto the sides they belong to ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (sig) => declOf(aj, sig);
    const a = aj.indexOf("$('an_flip')?.addEventListener('click', "), flipLine = aj.slice(a, aj.indexOf('});', a) + 3);
    const els = {};
    const mk = (id) => ({id, innerHTML: '', listeners: {}, classList: {toggle() {}}, querySelectorAll: () => [], addEventListener(t, f) { this.listeners[t] = f; }});
    const $ = (id) => (els[id] = els[id] || mk(id));
    const c = vm.createContext({$, flipped: false, cursor: 0, armedDrop: null,
        positions: [{fen: 'f', turn: 'w', holdings: {w: 'p', b: 'n'}}], anVariant: () => 'crazyhouse',
        pocketHtml: (side, held) => `${side}:${held}`, armDrop() {}, buildBoard() {}, render() {}});
    vm.runInContext(fn('function renderPockets()') + '\n' + flipLine, c);
    vm.runInContext('renderPockets()', c);
    const before = [els.an_pocket_top.innerHTML, els.an_pocket_bottom.innerHTML];
    els.an_flip.listeners.click();
    const after = [els.an_pocket_top.innerHTML, els.an_pocket_bottom.innerHTML];
    ok('ANALYSIS-2 (3.1.335): before the flip Black\'s pocket is on top and White\'s at the bottom', /b:n/.test(before[0]) && /w:p/.test(before[1]), before);
    ok('ANALYSIS-2 (3.1.335): after Flip the strips swap with the board (White on top, Black at the bottom)', c.flipped === true && /w:p/.test(after[0]) && /b:n/.test(after[1]), after);
}
// ---- audit 3.1.335 ANALYSIS-3: render() during an engine match redraws the match's board, not the analysis position and its arrows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (sig) => declOf(aj, sig);
    const calls = [];
    const c = vm.createContext({calls, cursor: 0, positions: [{fen: 'ANALYSIS', turn: 'w'}],
        board: {position: (f) => calls.push('position ' + f)}, buildBoard() {}, largeGame: () => false,
        evalCache: new Map([['ANALYSIS', {lines: [{pv: ['e2e4']}]}]]), evalCache2: new Map(), humanCache: new Map(),
        humanCacheKey: (f) => f, cfg: () => '', $: () => null,
        renderExtras: () => calls.push('extras'), renderEval: () => calls.push('eval'), renderEngineLines: () => calls.push('lines'),
        renderEngine2Lines() {}, renderHumanLines: () => calls.push('human'), renderArrows: () => calls.push('arrows'),
        renderBook: () => calls.push('book'), highlightMove() {}});
    vm.runInContext('var match = {running: true, fen: "MATCH"}; function renderRing() {}\n' + fn('function render() {'), c);
    vm.runInContext('render()', c);
    const during = calls.splice(0);
    ok('ANALYSIS-3 (3.1.335): mid-match render() (Flip, resize, band change) puts the match position back on the board', during.includes('position MATCH') && !during.includes('position ANALYSIS'), during);
    ok('ANALYSIS-3 (3.1.335): ...and draws no analysis eval or arrows over it', !during.includes('arrows') && !during.includes('eval'), during);
    // runMatch records the position it shows, so render() has something to put back
    const rm = fn('async function runMatch() {');
    ok('ANALYSIS-3 (3.1.335): runMatch keeps the board\'s position on `match` at each game start and each move',
       /match\.fen = startFen;/.test(rm) && /match\.fen = c\.fen\(\);/.test(rm), null);
    vm.runInContext('match = {running: false, fen: "MATCH"}; render()', c);
    const after = calls.splice(0);
    ok('ANALYSIS-3 (3.1.335): with no match running render() draws the analysis as before', after.includes('position ANALYSIS') && after.includes('arrows') && after.includes('eval'), after);
}
// ---- audit 3.1.335 ANALYSIS-4: a human model that fails to load says "not running" in its column, not "thinking…" ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (sig) => declOf(aj, sig);
    const settle = async () => { for (let k = 0; k < 50; k++) await null; };
    const mkEls = () => { const els = {}; return [els, (id) => (els[id] = els[id] || {id, textContent: '', innerHTML: '', dataset: {}, classList: {toggle() {}}})]; };
    const extra = decls(aj, 'tr', 'setMeta', 'engine2Unavailable') + 'const esc = String;\n'
        + (aj.includes('function humanUnavailable(') ? fn('function humanUnavailable(') : '');
    // analyseNow: the swallowed rejection of humanFor
    {
        const [els, $] = mkEls();
        const st = [];
        const fake = {startInfinite: () => ({stop: () => Promise.resolve()})};
        const store = {an_time: 999, an_limit_kind: 'time', an_depth: 20, an_engine2: '', an_human: 'maia3', an_band: 1500};
        const pc = vm.createContext({Math, String, Promise, Error, console, $, cfg: (k) => store[k], CFG: {an_depth: 20}, AN_DEPTH_MAX: 99, AN_INFINITE: 999,
            pageGen: 0, match: null, largeGame: () => false, cursor: 0, positions: [{fen: 'f', turn: 'w'}], stopSearch: () => Promise.resolve(),
            ensureEngine: async () => fake, ensureEngine2: async () => null,
            status: (t, k) => st.push([t, k]), engineFen: (p) => p.fen, evalCache: new Map(), evalCache2: new Map(), humanCache: new Map(),
            humanCacheKey: (f) => f, renderEval() {}, renderEngineLines() {}, renderEngine2Lines() {}, renderArrows() {},
            humanFor: () => Promise.reject(new Error('maia3 weights missing')), render() {}, renderBands() {}, renderBook() {},
            liveSearch: null, liveSearch2: null, searchTimer: null});
        vm.runInContext("let playing = '';\n" + fn('async function analyseNow(gen) {') + '\n' + extra, pc);
        $('an_human_lines').innerHTML = '<span class="an-lval">thinking…</span>';
        await vm.runInContext('analyseNow(0)', pc);
        await settle();
        ok('ANALYSIS-4 (3.1.335): a failed human model load turns the column to "not running"', /not running/.test(els.an_human_lines.innerHTML) && !/thinking/.test(els.an_human_lines.innerHTML), els.an_human_lines.innerHTML);
        ok('ANALYSIS-4 (3.1.335): ...and the status line says why', st.some(([t, k]) => /Human model unavailable \(maia3 weights missing\)/.test(t) && k === 'err'), st);
    }
    // reloadHuman: a band or model change whose load fails
    {
        const [els, $] = mkEls();
        const st = [];
        const c = vm.createContext({Promise, Error, String, $, st, els});
        vm.runInContext(`let bandRun = 0, human = null, humanKey = null, match = null;
            const cursor = 0, positions = [{fen: 'f', turn: 'w'}], humanCache = new Map(), bandCache = new Map(), evalCache = new Map(), CFG = {an_band: 1500};
            const cfg = (k) => (k === 'an_human' ? 'maia3' : 1500);
            function syncBandRow() {} function largeGame() { return false; } function anVariant() { return 'chess'; } function takesRating() { return true; }
            function renderHumanLines() { $('an_human_lines').innerHTML = '<span class="an-lval">thinking…</span>'; }
            function status(t, k) { st.push([t, k]); } function render() {} function renderBands() {} function renderArrows() {}
            function ensureHuman() { return Promise.reject(new Error('offscreen load failed')); } function humanFor() { return Promise.resolve(); }
            ${fn('async function reloadHuman() {')}
            ${extra}`, c);
        await vm.runInContext('reloadHuman()', c);
        ok('ANALYSIS-4 (3.1.335): reloadHuman\'s failed load also leaves the column on "not running"', /not running/.test(els.an_human_lines.innerHTML), els.an_human_lines.innerHTML);
        ok('ANALYSIS-4 (3.1.335): ...with its status line as before', st.some(([t, k]) => /Human model unavailable \(offscreen load failed\)/.test(t) && k === 'err'), st);
    }
})().catch(e => { fails++; console.log('FAIL ANALYSIS-4 checks threw: ' + (e && e.stack || e)); });
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // A var() with no fallback naming an undefined property is invalid at computed-value time: the
    // background silently falls back to transparent. Every --mp-* the analysis page uses without a
    // fallback must be declared by options.css (the page's palette) or by the page itself.
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
    const acss = strip(fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8'));
    const ocss = strip(fs.readFileSync(ROOT + '/src/options/options.css', 'utf8'));
    const defined = new Set([...(ocss + acss).matchAll(/(--mp-[\w-]+)\s*:/g)].map(m => m[1]));
    const used = [...new Set([...acss.matchAll(/var\(\s*(--mp-[\w-]+)\s*\)/g)].map(m => m[1]))];
    const missing = used.filter(v => !defined.has(v));
    ok('CSS-3 (3.1.335): every --mp-* the analysis page uses without a fallback is defined', used.length > 0 && missing.length === 0, missing);
    const bg = (sel) => { const m = acss.match(new RegExp(sel.replace(/[.]/g, '\\.') + '\\s*\\{([^}]*)\\}')); return m && (m[1].match(/background:\s*([^;]+);/) || [])[1]; };
    ok('CSS-3 (3.1.335): the current mainline move is washed like Game Review\'s selected move', bg('.an-mcell.an-sel') === 'var(--mp-on-soft)', bg('.an-mcell.an-sel'));
    ok('CSS-3 (3.1.335): the current large-board move is marked the same way', bg('.an-lg-mv.an-lg-cur') === 'var(--mp-on-soft)', bg('.an-lg-mv.an-lg-cur'));
    ok('CSS-3 (3.1.335): hovering a move or an engine line shows the hairline wash',
       ['.an-lrow:hover', '.an-mcell:hover', '.an-lg-mv:hover'].every(s => bg(s) === 'var(--mp-hair)'),
       ['.an-lrow:hover', '.an-mcell:hover', '.an-lg-mv:hover'].map(bg));
})();
// ---- audit 3.1.335 LARGEBOARD-1: a Load or a game switch clears the old move list, and a stale click cannot set ply past the line ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL large-board.js against a stub DOM and a stub Fairy (the same shape as the 3.1.331 LARGEBOARD harness)
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const S0 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[] w - - 0 1';
    const S1 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL[] b - - 1 1';
    const S2 = 'lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL[] w - - 0 2';
    const X0 = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
    const table = {shogi: {'': {fen: S0, legal: ['c3c4', 'h3h4']}, 'c3c4': {fen: S1, legal: ['g7g6']}, 'c3c4 g7g6': {fen: S2, legal: ['a3a4']}},
                   xiangqi: {'': {fen: X0, legal: ['h3e3']}}};
    const harness = () => {
        const els = {};
        const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
            classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
            fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
        const queue = [], sent = [];
        class Eng {
            constructor(name, opts) { this.variant = opts.variant; this.listeners = []; this.pos = []; }
            async start() {}
            dispose() {}
            emit(lines) { for (const line of lines) for (const f of this.listeners.slice()) f({kind: 'line', line}); }
            once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
            at() {
                const T = table[this.variant]; let key = '';
                for (const m of this.pos) { const k = key ? key + ' ' + m : m; if (!T[key].legal.includes(m) || !T[k]) break; key = k; }
                return T[key];
            }
            send(c) {
                sent.push(c);
                const p = /^position fen .+?(?: moves (.*))?$/.exec(c);
                if (p) { this.pos = p[1] ? p[1].split(' ') : []; return; }
                const pos = this.at();
                if (c === 'd') queue.push(() => this.emit(['Fen: ' + pos.fen, 'Checkers: ']));
                if (c === 'go perft 1') queue.push(() => this.emit([...pos.legal.map(m => m + ': 1'), 'Nodes searched: ' + pos.legal.length]));
            }
            startInfinite() { return {stop: async () => {}}; }
        }
        const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
        ctx.self = ctx;
        ctx.MephistoEngines = {WasmEngine: Eng};
        ctx.MephistoReviewCore = {isMateScore: () => false};
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
        const tick = () => new Promise(r => setTimeout(r, 0));
        return {L: ctx.L, el, sent,
            settle: async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } },
            sq: (f, r) => el('an_lg_board').fire('click', {target: {closest: (s) => s === '.an-lg-hit' ? {dataset: {f: String(f), r: String(r)}} : null}}),
            mv: (n) => el('an_lg_moves').fire('click', {target: {closest: (s) => s === '[data-ply]' ? {dataset: {ply: String(n)}} : null}}),
            text: (id) => el(id).innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
            opts: () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0})};
    };
    const lastPos = (h) => h.sent.filter(c => /^position /.test(c)).pop();
    try {
        // a two-move shogi line, then Xiangqi: the shogi list must go at once, not when the new engine is up
        let h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        h.sq(6, 6); h.sq(6, 5); await h.settle();
        const before = h.text('an_lg_moves');
        h.L.showLargeGame('xiangqi', h.opts);
        const during = h.text('an_lg_moves');
        h.mv(2);                                   // a click on the old list's 2nd move while the switch is loading
        await h.settle();
        h.el('an_lg_next').fire('click'); await h.settle();
        ok('LARGEBOARD-1 (3.1.335): a game switch clears the old move list at once, and a click on it leaves ply inside the new (empty) line',
           before === '1. c3c4 g7g6' && during === '' && lastPos(h) === `position fen ${X0}` && h.text('an_lg_moves') === '',
           [before, during, lastPos(h)]);
        // Start position inside one game: same thing, the old list goes with the Load
        h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.sq(2, 2); h.sq(2, 3); await h.settle();
        h.el('an_lg_start').fire('click');
        const afterLoad = h.text('an_lg_moves');
        h.mv(1); await h.settle();
        ok('LARGEBOARD-1 (3.1.335): ...and so does Start position, so its old list cannot put a move back on an empty line',
           afterLoad === '' && lastPos(h) === `position fen ${S0}` && h.text('an_lg_moves') === '', [afterLoad, lastPos(h)]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-1 (3.1.335): the harness threw ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.335 LARGEBOARD-2: a search that ends on the time budget says "done", like the chess side ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL large-board.js against a stub DOM and a stub engine whose search behaves like WasmEngine.startInfinite:
    // it streams one info frame, and once stop() has been called the bestmove's done frame is never delivered
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const S0 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[] w - - 0 1';
    const harness = (opts) => {
        const els = {};
        const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
            classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
            fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
        const searches = [];
        class Eng {
            constructor() { this.listeners = []; }
            async start() {}
            dispose() {}
            emit(lines) { for (const line of lines) for (const f of this.listeners.slice()) f({kind: 'line', line}); }
            once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
            send(c) {
                if (c === 'd') setTimeout(() => this.emit(['Fen: ' + S0, 'Checkers: ']), 0);
                if (c === 'go perft 1') setTimeout(() => this.emit(['c3c4: 1', 'h3h4: 1', 'Nodes searched: 2']), 0);
            }
            startInfinite(fen, turn, onUpdate) {
                let stopped = false;
                const s = {stopped: () => stopped, stop: async () => { stopped = true; }};
                // the first info frame on a microtask, not a 0 ms timer: under load Node fired the 50 ms
                // budget timer first (trace start, stop, info skipped in 2 of 12 suite runs at load ~27),
                // the search ended before any depth was shown, and the check below read an empty meta
                Promise.resolve().then(() => { if (!stopped) onUpdate({depth: 17, nodes: 4210000, lines: [{pv: ['c3c4'], cp: 20}], done: false}); });
                searches.push(s);
                return s;
            }
        }
        const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
        ctx.self = ctx;
        ctx.MephistoEngines = {WasmEngine: Eng};
        ctx.MephistoReviewCore = {isMateScore: () => false};
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
        return {L: ctx.L, el, searches, opts: () => opts};
    };
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    try {
        let h = harness({multipv: 1, threads: 1, hash: 16, depth: 0, secs: 0.05});
        h.L.showLargeGame('shogi', h.opts);
        // waits on STATE, not on a fixed sleep: under load the search can start late or the 50 ms
        // timer can fire late, and a sleep-then-read check flaked at load average 15
        for (let i = 0; i < 1000 && !(h.searches.length && h.searches[0].stopped() && /done/.test(h.el('an_lg_meta').textContent)); i++) await wait(10);
        const end = h.el('an_lg_meta').textContent;
        ok('LARGEBOARD-2 (3.1.335): a time-budget search marks the meta "done" once the timer stops it',
           h.searches.length === 1 && h.searches[0].stopped() && end === 'depth 17 · 4.2M nodes · done (0.05s)', end);
        // the infinite notch (secs 0) never stops on its own, so it never claims to be done
        h = harness({multipv: 1, threads: 1, hash: 16, depth: 0, secs: 0});
        h.L.showLargeGame('shogi', h.opts);
        // wait for the search to be showing its depth (a fixed 120 ms sleep read an empty meta under
        // load), then give a wrong "done" time to appear
        for (let i = 0; i < 1000 && !/^depth /.test(h.el('an_lg_meta').textContent); i++) await wait(10);
        await wait(120);
        ok('LARGEBOARD-2 (3.1.335): ...while an infinite search keeps its live meta with no "done"',
           h.el('an_lg_meta').textContent === 'depth 17 · 4.2M nodes' && !h.searches[0].stopped(), h.el('an_lg_meta').textContent);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-2 (3.1.335): the harness threw ' + (e && e.stack || e)); }
})();
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // A <label> with no `for` activates its FIRST labelable descendant on any click on its text. If that
    // is a stepper's '-' button, clicking the field name lowers the setting and restarts both engines.
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const stack = [];
    const bad = [];
    const re = /<(\/?)(label|button|input|select|textarea|meter|output|progress)\b([^>]*)>/gi;
    let m;
    while ((m = re.exec(ah))) {
        const close = m[1] === '/', tag = m[2].toLowerCase(), attrs = m[3];
        if (tag === 'label') {
            if (close) stack.pop();
            else stack.push({ hasFor: /\sfor="/.test(attrs), first: null, at: ah.slice(0, m.index).split('\n').length });
            continue;
        }
        if (close) continue;
        if (tag === 'input' && /type="hidden"/.test(attrs)) continue;
        for (const l of stack) if (!l.first) l.first = { tag, attrs };
        const top = stack[stack.length - 1];
        if (top && !top.hasFor && top.first && top.first.tag === 'button' && !top.reported) {
            top.reported = true;
            bad.push('line ' + top.at);
        }
    }
    ok('SMALLPAGES-1 (3.1.335): no Analysis label without for= has a button as its labelled control', bad.length === 0, bad);
    for (const id of ['an_lines_input', 'an_threads_input', 'an_hash_input', 'an_match_games'])
        ok(`SMALLPAGES-1 (3.1.335): the ${id} row label is bound to its number field`,
           new RegExp(`<label class="an-f an-f-num" for="${id}">`).test(ah));
}
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The match budget field took 1..60000 for both units while runMatch clamps depth to 1..40 and
    // milliseconds to 10..60000, so a typed depth 50 played at 40 without a word.
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const tag = (ah.match(/<input id="an_match_value"[^>]*>/) || [''])[0];
    const depthMax = +(aj.match(/const AN_DEPTH_MAX = (\d+);/) || [])[1];
    const msMax = +(aj.match(/const MATCH_MAX_MS = (\d+);/) || [])[1];
    ok('SMALLPAGES-4 (3.1.335): the field starts with the depth bounds (the select starts on Depth)',
       /min="1"/.test(tag) && new RegExp(`max="${depthMax}"`).test(tag), tag);
    // the real kind-change handler, run against a fake field
    const a = aj.indexOf("$('an_match_kind')?.addEventListener('change'");
    const b = aj.indexOf('\n        });', a);
    const src = aj.slice(a, b + 12);
    const field = { min: '1', max: '60000', value: '8' };
    let handler;
    const ctx = { AN_DEPTH_MAX: depthMax, MATCH_MAX_MS: msMax,
        $: (id) => id === 'an_match_value' ? field : { addEventListener: (e, f) => { handler = f; } } };
    vm.runInNewContext(src, ctx);
    handler({ target: { value: 'time' } });
    ok('SMALLPAGES-4 (3.1.335): Milliseconds sets the field to 10..MATCH_MAX_MS',
       field.min === '10' && field.max === String(msMax) && field.value === '500', field);
    handler({ target: { value: 'depth' } });
    ok('SMALLPAGES-4 (3.1.335): Depth sets the field to 1..AN_DEPTH_MAX',
       field.min === '1' && field.max === String(depthMax) && field.value === '8', field);
    // a typed out-of-range number is still accepted by the browser: runMatch shows what it plays
    const r = aj.slice(aj.indexOf('async function runMatch()'), aj.indexOf('async function runMatch()') + 1500);
    ok('SMALLPAGES-4 (3.1.335): runMatch writes the clamped budget back into the field',
       /const value = kind === 'depth' \? Core\.clamp[^\n]*\n[\s\S]{0,400}\.value = String\(value\)/.test(r));
}
// ---- audit 3.1.337 ANALYSIS-1: reloadHuman does not redraw a position the board has already left ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(an, head);
    const c = vm.createContext({Promise, kind: 'maia3', calls: [], gate: null});
    vm.runInContext(`let bandRun = 0, human = null, humanKey = null, humanChain = Promise.resolve(), cursor = 0;
        const P = {fen: 'P', turn: 'w'}, Q = {fen: 'Q', turn: 'b'}, positions = [P, Q];
        const humanCache = new Map(), bandCache = new Map(), CFG = {an_band: 1500}, evalCache = new Map();
        const cfg = (k) => (k === 'an_human' ? kind : 1600); const anVariant = () => 'chess';
        function syncBandRow() {} function largeGame() { return false; } function takesRating(k) { return k === 'maia3'; } function ratingFor(k, b) { return b; }
        function renderHumanLines() {} function render() { calls.push('render'); } function status() {} function humanUnavailable() { calls.push('unavailable'); }
        function ensureHuman() { return new Promise(r => { gate = () => r(kind ? human || {send() {}, dispose() {}} : null); }); }
        function humanFor() { return new Promise(r => { gate = () => r([]); }); }
        function renderArrows(pos) { calls.push('arrows:' + pos.fen); }
        function renderBands(pos) { calls.push('bands:' + pos.fen); }
        ${fn('async function reloadHuman()')}`, c);
    const stepDuring = async (setup) => {
        c.calls.length = 0; c.gate = null;
        vm.runInContext(`cursor = 0; ${setup}`, c);
        const done = vm.runInContext('reloadHuman()', c);
        for (let k = 0; k < 20 && !c.gate; k++) await null;
        vm.runInContext('cursor = 1', c);   // the user steps to Q while P's pass is in flight
        c.gate();
        for (let k = 0; k < 20 && !c.gate; k++) await null;
        await done;
        return c.calls.slice();
    };
    // Maia 3 dial: human pass in flight for P, user steps to Q
    const dial = await stepDuring(`kind = 'maia3'; human = {send() {}, dispose() {}}; humanKey = 'maia3|1500';`);
    ok('ANALYSIS-1 (3.1.337): a Maia 3 dial change whose pass lands after a step draws nothing for the old position',
       !dial.some(x => /:P$/.test(x)) && !dial.includes('render'), dial);
    // net change (Maia 1 band): the new net lands after the step
    c.calls.length = 0; c.gate = null;
    vm.runInContext(`cursor = 0; kind = 'maia1'; human = null; humanKey = null;`, c);
    let done = vm.runInContext('reloadHuman()', c);
    for (let k = 0; k < 20 && !c.gate; k++) await null;
    vm.runInContext('cursor = 1', c);
    c.gate(); c.gate = null;
    for (let k = 0; k < 20 && !c.gate; k++) await null;
    if (c.gate) c.gate();
    await done;
    ok('ANALYSIS-1 (3.1.337): ...a new net that lands after a step draws nothing for the old position', !c.calls.some(x => /:P$/.test(x)), c.calls);
    // turned Off while the old load is still queued: no old-position arrows on the new board
    c.calls.length = 0; c.gate = null;
    vm.runInContext(`cursor = 0; kind = ''; human = null; humanKey = null;`, c);
    done = vm.runInContext('reloadHuman()', c);
    for (let k = 0; k < 20 && !c.gate; k++) await null;
    vm.runInContext('cursor = 1', c);
    c.gate();
    await done;
    ok('ANALYSIS-1 (3.1.337): ...Off landing after a step draws no arrows for the old position', !c.calls.some(x => /:P$/.test(x)), c.calls);
    // still on P: everything is drawn as before
    c.calls.length = 0; c.gate = null;
    vm.runInContext(`cursor = 0; kind = 'maia3'; human = {send() {}, dispose() {}}; humanKey = 'maia3|1500';`, c);
    done = vm.runInContext('reloadHuman()', c);
    for (let k = 0; k < 20 && !c.gate; k++) await null;
    c.gate();
    await done;
    ok('ANALYSIS-1 (3.1.337): ...a board still on the position gets its column and chart', c.calls.join() === 'render,bands:P', c.calls);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-1 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 ANALYSIS-2: the time-budget stop goes through the analysis queue, so the next search waits for the drain ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(aj, head);
    const els = {}, $ = (id) => (els[id] = els[id] || {id, textContent: '', innerHTML: '', dataset: {}, classList: {toggle() {}}});
    const log = [], timers = [], drains = [];
    let busy = 0;
    // a WASM-like engine: stop() resolves only when the old search's bestmove arrives (drain())
    const fake = {startInfinite: (fen) => {
        log.push((busy ? 'OVERLAP ' : '') + 'start:' + fen); busy++;
        let stopped = null;
        return {stop: () => stopped || (stopped = new Promise(r => drains.push(() => { busy--; log.push('drained:' + fen); r(); })))};
    }};
    const store = {an_time: 5, an_limit_kind: 'time', an_depth: 20, an_engine2: ''};
    const c = vm.createContext({Math, String, Promise, Error, $, store, fake, timers,
        setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout: () => {}});
    vm.runInContext(`let pageGen = 0, match = null, cursor = 0, liveSearch = null, liveSearch2 = null, searchTimer = null, playing = '';
        const positions = [{fen: 'p0', turn: 'w'}, {fen: 'p1', turn: 'b'}];
        const cfg = (k) => store[k], CFG = {an_depth: 20}, AN_DEPTH_MAX = 99, AN_INFINITE = 61;
        const largeGame = () => false, ensureEngine = async () => fake, ensureEngine2 = async () => null, status = () => {}, engineFen = (p) => p.fen;
        const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), humanCacheKey = (f) => f;
        function renderEval() {} function renderEngineLines() {} function renderEngine2Lines() {} function renderArrows() {} function render() {}
        function humanFor() { return Promise.resolve(); } function renderBands() {} function renderBook() {} function humanUnavailable() {}
        ${fn('function stopSearch()')}
        ${decls(aj, 'tr', 'setMeta', 'engine2Unavailable')}
        let analyseChain = Promise.resolve();
        ${fn('function analyseCurrent()')}
        ${fn('async function analyseNow(gen) {')}`, c);
    const settle = async () => { for (let k = 0; k < 50; k++) await null; };
    vm.runInContext('analyseCurrent()', c); await settle();
    const fire = timers.pop();
    ok('ANALYSIS-2 (3.1.337): a 5 s budget arms the stop timer', typeof fire === 'function', timers.length);
    if (typeof fire !== 'function') return;
    fire();                                              // the budget runs out: `stop` is sent
    vm.runInContext('cursor = 1; analyseCurrent();', c);  // the user steps before the bestmove has drained
    await settle();
    ok('ANALYSIS-2 (3.1.337): a step inside the drain window does not start the next search on a busy engine',
       !log.some(x => /^OVERLAP/.test(x)) && !log.includes('start:p1'), log);
    drains.splice(0).forEach(d => d()); await settle();
    ok('ANALYSIS-2 (3.1.337): ...the next search starts once the old one has drained', log.join() === 'start:p0,drained:p0,start:p1', log);
    // control: no step, the budget stop still marks the row done
    els.an_engine_meta.textContent = 'depth 18';
    timers.pop()();
    await settle();
    drains.splice(0).forEach(d => d()); await settle();
    ok('ANALYSIS-2 (3.1.337): ...with no step, the budget stop still marks the meta "done (5s)"', /depth 18 · done \(5s\)$/.test(els.an_engine_meta.textContent), els.an_engine_meta.textContent);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-2 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 ANALYSIS-3: a human net disposed on purpose mid-pass is not reported as "Human model unavailable" ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(aj, head);
    const c = vm.createContext({Promise, Error, Math, kind: 'maia1'});
    // a WasmEngine-like net: dispose() rejects every pending analyse with 'engine disposed' (engines.js once/bail)
    vm.runInContext(`let human = null, humanKey = null, pending = [], failNext = null;
        const makeNet = () => ({analyse: () => new Promise((res, rej) => { if (failNext) { const e = failNext; failNext = null; return rej(e); } pending.push(rej); }),
            dispose() { pending.splice(0).forEach(r => r(new Error('engine disposed'))); }});
        const humanCache = new Map(), bandCache = new Map();
        const cfg = (k) => (k === 'an_human' ? kind : '1500'), anVariant = () => 'chess', largeGame = () => false;
        const bandKey = (f, k) => f + '|' + k, takesRating = (k) => k === 'maia3', queueSweep = (f) => Promise.resolve().then(f);
        function ensureHuman() { return Promise.resolve(human); }
        ${fn('function humanCacheKey(fen)')}
        ${fn('async function humanFor(pos) {')}`, c);
    const settle = async () => { for (let k = 0; k < 30; k++) await null; };
    const outcome = (p) => p.then((v) => ({v}), (e) => ({err: String(e && e.message || e)}));
    for (const k of ['maia1', 'maia3']) {
        c.kind = k;
        vm.runInContext('human = makeNet(); humanCache.clear(); bandCache.clear();', c);
        const p = outcome(vm.runInContext(`humanFor({fen: 'f-${k}', turn: 'w'})`, c));
        await settle();
        // reloadHuman / buildHuman replace the net: human is cleared, the old one disposed
        vm.runInContext('{ const old = human; human = null; old.dispose(); }', c);
        const r = await p;
        ok(`ANALYSIS-3 (3.1.337): ${k}: a pass whose net is disposed on purpose answers null, not an "engine disposed" error`, !r.err && r.v === null, r);
    }
    // control: a net that is still current and really fails still reports the failure
    c.kind = 'maia1';
    vm.runInContext("human = makeNet(); humanCache.clear(); failNext = new Error('maia1 weights missing');", c);
    const r = await outcome(vm.runInContext("humanFor({fen: 'g', turn: 'w'})", c));
    ok('ANALYSIS-3 (3.1.337): ...a real failure of the current net still throws', r.err === 'maia1 weights missing', r);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-3 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 ANALYSIS-4: a human net that finishes loading after a switch to a chess variant is freed, not kept ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (sig) => declOf(aj, sig).slice(0, -1);
    const store = {an_variant: '"chess"', an_human: '"maia3"', an_band: '"1500"', an_game: ''};
    const c = vm.createContext({store, log: [], land: null});
    vm.runInContext(`const MephistoConfig = {get: (k) => store[k]}; const CFG = {an_band: '1500', an_variant: 'chess'};
        ${fn('function cfg(key)')}
        let pageGen = 0, human = null, humanKey = null, humanChain = Promise.resolve();
        function engineOpts() { return {}; }
        ${fn('function leftDuringLoad(')}
        function makeEngine(kind) { const id = log.length; log.push('make'); return {id, start: () => new Promise(r => { land = r; }), dispose() { log.push('dispose'); }}; }
        ${['function anVariant()', 'function largeGame()', 'function ensureHuman(', 'async function buildHuman('].map(fn).join('\n')}`, c);
    const settle = async () => { for (let k = 0; k < 30; k++) await null; };
    // Maia 3 saved on chess: the 92MB net starts loading; a pasted [Variant "Crazyhouse"] lands meanwhile
    let p = vm.runInContext('ensureHuman()', c); await settle();
    store.an_variant = '"crazyhouse"';
    c.land(); const got = await p;
    ok('ANALYSIS-4 (3.1.337): a net that lands after a switch to Crazyhouse is disposed and not kept',
       got === null && vm.runInContext('human', c) === null && c.log.join() === 'make,dispose', [got === null, c.log]);
    // control: switched back to chess before it landed, the net is kept
    c.log.length = 0; store.an_variant = '"chess"'; vm.runInContext('human = null; humanKey = null;', c);
    p = vm.runInContext('ensureHuman()', c); await settle();
    store.an_variant = '"atomic"'; store.an_variant = '"chess"';
    c.land(); await p;
    ok('ANALYSIS-4 (3.1.337): ...a net that lands on chess is kept', vm.runInContext('human !== null && humanKey === "maia3|1500"', c) && c.log.join() === 'make', c.log);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-4 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 ANALYSIS-5: Compare nets stops loading nets once the page is left ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const i = aj.indexOf('async function compareNets()'), j = aj.indexOf('function renderCmp(', i);
    if (i < 0 || j < 0) { ok('ANALYSIS-5 (3.1.337): compareNets slices out of analysis.js', false); return; }
    const els = {an_cmp_out: {innerHTML: '', classList: {remove() {}}}, an_cmp_meta: {textContent: ''}, an_cmp: {disabled: false}};
    const c = vm.createContext({els, log: [], onStart: null});
    vm.runInContext(`let pageGen = 0; var positions = [{ply: 0, fen: 'f0', turn: 'w'}], cursor = 0; const $ = (id) => els[id];
        const CMP_NETS = [{id: 'maia', label: 'Maia-1'}, {id: 'maia2', label: 'Maia-2'}, {id: 'maia3', label: 'Maia-3'}, {id: 'elite-leela', label: 'Elite Leela'}];
        const CFG = {an_band: '1500'}; const MAIA2_FIRST_PLY = 0;
        const anVariant = () => 'chess', cfg = () => '1500', nearestMaia1Band = (b) => b, ratingFor = (k, b) => b, fenPly = () => 9, engineOpts = () => ({});
        const makeEngine = (id) => { log.push('make:' + id); return {start: async () => { log.push('start:' + id); if (onStart) onStart(id); },
            dispose() { log.push('dispose:' + id); }, analyse: async () => { log.push('analyse:' + id); return {lines: [{pv: ['e2e4'], prob: 0.5}]}; }}; };
        function renderCmp() { log.push('render'); }
        ${decls(aj, 'tr')}
        ${aj.slice(i, j)}`, c);
    // the user leaves for Settings while Maia-2 loads (teardown bumps pageGen)
    c.onStart = (id) => { if (id === 'maia2') vm.runInContext('pageGen++', c); };
    await vm.runInContext('compareNets()', c);
    const left = c.log.slice();
    ok('ANALYSIS-5 (3.1.337): leaving the page mid-run loads no further net (no Maia-3, no Elite Leela)',
       !left.some(x => /maia3|elite/.test(x)), left);
    ok('ANALYSIS-5 (3.1.337): ...the net that was loading is disposed and nothing is drawn',
       left.includes('dispose:maia2') && !left.includes('analyse:maia2') && !left.includes('render'), left);
    ok('ANALYSIS-5 (3.1.337): ...and the button is released', els.an_cmp.disabled === false);
    // control: a run on a page still open loads all four and draws the table
    c.log.length = 0; c.onStart = null;
    await vm.runInContext('compareNets()', c);
    ok('ANALYSIS-5 (3.1.337): ...a run on the open page still loads all four nets and draws',
       c.log.filter(x => /^analyse:/.test(x)).length === 4 && c.log[c.log.length - 1] === 'render', c.log);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-5 (3.1.337) checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.337 ANALYSIS-6: a native engine may play itself in a match (each side is its own host process) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const fn = (head) => declOf(aj, head);
    const c = vm.createContext({});
    vm.runInContext(`const MATCH_VARIANTS = ['chess', 'fischerandom'];\n${fn('const tr =')}${fn('function matchRefusal(')}`, c);
    const ENG = [{id: 'n1', kind: 'native'}, {id: 'n2', kind: 'native'}, {id: 'w1', kind: 'wasm'}];
    c.ENG = ENG;
    // the premise: the worker keys every options-page port on its own, so each side gets its own process
    ok('ANALYSIS-6 (3.1.337): the service worker still gives each options-page port its own relay key',
       /const name = fromOptions \? `\$\{port\.name\}#options\$\{\+\+optionsPortSeq\}` : port\.name;/.test(bg));
    ok('ANALYSIS-6 (3.1.337): the same native engine on both sides is not refused', vm.runInContext("matchRefusal('n1', 'n1', 'chess', ENG)", c) === null,
       vm.runInContext("matchRefusal('n1', 'n1', 'chess', ENG)", c));
    ok('ANALYSIS-6 (3.1.337): ...Chess960 on a native host is still refused', !!vm.runInContext("matchRefusal('n1', 'n1', 'fischerandom', ENG)", c));
    ok('ANALYSIS-6 (3.1.337): ...no comment still claims one process per engine name', !/ONE process per (host|engine) name/.test(aj));
}
// ---- audit 3.1.337 LARGEBOARD-1: a large-board engine that died is replaced, not reused for every later position ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The REAL large-board.js against a stub DOM and a stub Fairy. The stub's once() and dispose() keep
    // WasmEngine's contract: dispose() rejects every pending once() with "engine disposed". A killed
    // stub answers nothing, and its once() rejects at once with the timeout text instead of after 20 s,
    // so no check waits on a clock.
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const S0 = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[] w - - 0 1';
    const harness = () => {
        const els = {};
        const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
            classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
            fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
        const queue = [], engines = [], stops = [];
        class Eng {
            constructor() { this.listeners = []; this.waiters = new Set(); this.dead = false; this.disposed = false; engines.push(this); }
            async start() {}
            dispose() { this.disposed = true; for (const b of [...this.waiters]) b(); this.waiters.clear(); this.listeners = []; }
            emit(msg) { for (const f of this.listeners.slice()) f(msg); }
            once(pred) {
                if (this.dead) return Promise.reject(new Error('the engine stopped answering after 20s'));
                return new Promise((res, rej) => {
                    const off = () => { this.waiters.delete(bail); const i = this.listeners.indexOf(f); if (i >= 0) this.listeners.splice(i, 1); };
                    const f = (m) => { if (pred(m)) { off(); res(m); } };
                    const bail = () => { off(); rej(new Error('engine disposed')); };
                    this.waiters.add(bail); this.listeners.push(f);
                });
            }
            send(c) {
                if (this.dead || this.disposed) return;
                if (c === 'd') queue.push(() => this.emit({kind: 'line', line: 'Fen: ' + S0}) || this.emit({kind: 'line', line: 'Checkers: '}));
                if (c === 'go perft 1') queue.push(() => ['c3c4: 1', 'h3h4: 1', 'Nodes searched: 2'].forEach(line => this.emit({kind: 'line', line})));
            }
            // the search shows one depth, then its bestmove never comes once the engine is dead
            startInfinite(fen, turn, onUpdate) {
                queue.push(() => onUpdate({depth: 17, nodes: 4210000, lines: [{pv: ['c3c4'], cp: 20}], done: false}));
                return {stop: () => {
                    stops.push(this);
                    const done = this.once(m => m.kind === 'line' && /^bestmove/.test(m.line)).catch(() => null);
                    if (!this.dead) queue.push(() => this.emit({kind: 'line', line: 'bestmove c3c4'}));
                    return done;
                }};
            }
            // the offscreen host's frame for an aborted WASM instance (offscreen.js engine.onError)
            die() { this.dead = true; this.emit({kind: 'error', error: 'RuntimeError: memory access out of bounds'}); }
        }
        const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
        ctx.self = ctx;
        ctx.MephistoEngines = {WasmEngine: Eng};
        ctx.MephistoReviewCore = {isMateScore: () => false};
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
        const tick = () => new Promise(r => setTimeout(r, 0));
        return {L: ctx.L, el, engines, stops, queue,
            settle: async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } },
            text: (id) => el(id).innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
            opts: () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0})};
    };
    try {
        // 1. the engine goes silent without an error frame: the refresh times out, and the next action must build a fresh engine
        let h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.engines[0].dead = true;
        h.el('an_lg_next').fire('click'); h.el('an_lg_start').fire('click'); await h.settle();
        const st1 = h.el('an_lg_status').textContent;
        h.el('an_lg_start').fire('click'); await h.settle();
        ok('LARGEBOARD-1 (3.1.337): after a refresh timed out on a silent engine, the next action builds a fresh engine and answers',
           h.engines.length === 2 && h.engines[0].disposed && h.el('an_lg_fen').value === S0 && h.el('an_lg_status').textContent === ''
           && h.el('an_lg_meta').textContent === 'depth 17 · 4.2M nodes',
           [h.engines.length, h.engines[0].disposed, st1, h.el('an_lg_status').textContent, h.el('an_lg_meta').textContent]);
        // 2. the WASM instance aborts during a live search: said at once, and the next action neither waits on its bestmove nor reuses it
        h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        const liveMeta = h.el('an_lg_meta').textContent;
        h.engines[0].die();
        const st2 = h.el('an_lg_status').textContent, meta2 = h.el('an_lg_meta').textContent;
        ok('LARGEBOARD-1 (3.1.337): an engine error frame during a live search shows the error and "not running" at once, not the last depth',
           liveMeta === 'depth 17 · 4.2M nodes' && st2 === 'RuntimeError: memory access out of bounds' && meta2 === 'not running'
           && h.text('an_lg_lines') === 'not running' && h.engines[0].disposed, [liveMeta, st2, meta2, h.text('an_lg_lines')]);
        h.el('an_lg_start').fire('click'); await h.settle();
        ok('LARGEBOARD-1 (3.1.337): ...and the next action runs on a fresh engine without stopping the dead search',
           h.engines.length === 2 && !h.stops.includes(h.engines[0]) && h.el('an_lg_status').textContent === ''
           && h.el('an_lg_meta').textContent === 'depth 17 · 4.2M nodes', [h.engines.length, h.stops.length, h.el('an_lg_status').textContent]);
        // 3. the abort lands while a refresh is asking: the status keeps the real reason, not "engine disposed"
        h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        h.el('an_lg_start').fire('click');
        // deliver the old search's bestmove, then stop once the refresh has asked `d`
        let asked = false;
        for (let i = 0; i < 50 && !asked; i++) { await new Promise(r => setTimeout(r, 0)); if (h.queue.length) { asked = !/bestmove/.test(String(h.queue[0])); if (!asked) h.queue.shift()(); } }
        h.engines[0].die();
        await h.settle();
        ok('LARGEBOARD-1 (3.1.337): an abort while a refresh is asking names the abort in the status, with "not running"',
           asked && h.el('an_lg_status').textContent === 'RuntimeError: memory access out of bounds' && h.el('an_lg_meta').textContent === 'not running',
           [asked, h.el('an_lg_status').textContent, h.el('an_lg_meta').textContent]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-1 (3.1.337): the harness threw ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.337 LARGEBOARD-2: a position where the side not to move is in check is refused, never searched ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The REAL large-board.js against a stub DOM and a stub Fairy that answers `d` and `go perft 1` from a
    // table. The page knows no rules, so the table's perft lists stand in for the engine's: with the wrong
    // turn letter the side to move can take the king, which Fairy lists like any other capture.
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const X0 = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
    const WRONG = '4k4/9/9/9/9/4R4/9/9/9/3K5 w - - 0 1';      // Red to move, its chariot already checks Black's king on e10
    const FACING = '4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1';       // the two generals face each other on an open file
    const SHOGI = '4k4/9/9/9/9/9/9/4R4/4K4[] w - - 0 1';      // Sente to move, its rook already checks Gote's king
    const table = {[X0]: ['h3e3', 'b3e3'], [WRONG]: ['e5e10', 'e5e6', 'd1d2'], [FACING]: ['e1d1', 'e1f1'],
                   [SHOGI]: ['e2e9', 'e2e3', 'e1d1']};
    const harness = () => {
        const els = {};
        const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
            classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
            fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
        const queue = [], searched = [];
        class Eng {
            constructor() { this.listeners = []; this.fen = ''; }
            async start() {}
            dispose() {}
            emit(lines) { for (const line of lines) for (const f of this.listeners.slice()) f({kind: 'line', line}); }
            once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
            send(c) {
                const p = /^position fen (.+?)(?: moves .*)?$/.exec(c);
                if (p) { this.fen = p[1]; return; }
                const fen = this.fen, legal = table[fen] || [];
                if (c === 'd') queue.push(() => this.emit(['Fen: ' + fen, 'Checkers: ']));
                if (c === 'go perft 1') queue.push(() => this.emit([...legal.map(m => m + ': 1'), 'Nodes searched: ' + legal.length]));
            }
            startInfinite(fen) { searched.push(fen); return {stop: async () => {}}; }
        }
        const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
        ctx.self = ctx;
        ctx.MephistoEngines = {WasmEngine: Eng};
        ctx.MephistoReviewCore = {isMateScore: () => false};
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
        const tick = () => new Promise(r => setTimeout(r, 0));
        return {L: ctx.L, el, searched,
            settle: async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } },
            sq: (f, r) => el('an_lg_board').fire('click', {target: {closest: (s) => s === '.an-lg-hit' ? {dataset: {f: String(f), r: String(r)}} : null}}),
            text: (id) => el(id).innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
            opts: () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0})};
    };
    const load = async (h, fen) => { h.el('an_lg_fen').value = fen; h.el('an_lg_load').fire('click'); await h.settle(); };
    const refusedMsg = /^Not a (Xiangqi|Shogi) FEN: the side not to move is in check/;
    try {
        let h = harness();
        h.L.showLargeGame('xiangqi', h.opts); await h.settle();
        const okStart = h.searched.length === 1 && h.searched[0] === X0;
        await load(h, WRONG);
        const st = h.el('an_lg_status').textContent;
        h.sq(4, 4); h.sq(4, 9); await h.settle();           // the king capture the engine listed
        ok('LARGEBOARD-2 (3.1.337): a xiangqi FEN with the wrong turn letter (Red can take the king) is refused: no search, no move off its list',
           okStart && h.searched.length === 1 && refusedMsg.test(st) && h.el('an_lg_meta').textContent === 'not running'
           && h.text('an_lg_moves') === '' && h.el('an_lg_fen').value === WRONG, [h.searched, st, h.el('an_lg_meta').textContent, h.text('an_lg_moves')]);
        await load(h, FACING);
        ok('LARGEBOARD-2 (3.1.337): ...so are two generals facing on an open file',
           h.searched.length === 1 && refusedMsg.test(h.el('an_lg_status').textContent), [h.searched, h.el('an_lg_status').textContent]);
        await load(h, X0);
        ok('LARGEBOARD-2 (3.1.337): ...and a legal position loaded after them is searched again with no error left up',
           h.searched.length === 2 && h.searched[1] === X0 && h.el('an_lg_status').textContent === '', [h.searched, h.el('an_lg_status').textContent]);
        h = harness();
        h.L.showLargeGame('shogi', h.opts); await h.settle();
        await load(h, SHOGI);
        ok('LARGEBOARD-2 (3.1.337): ...and the same holds in shogi (Sente to move with Gote\'s king already in check)',
           !h.searched.includes(SHOGI) && refusedMsg.test(h.el('an_lg_status').textContent), [h.searched, h.el('an_lg_status').textContent]);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-2 (3.1.337): the harness threw ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.337 LARGEBOARD-3: the move list numbers from the FEN's side to move and move number ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The REAL large-board.js against a stub DOM and a stub Fairy answering from a table keyed by the moves played.
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    const X0 = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
    const XB = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR b - - 0 30';
    const XW = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 12';
    const line = {'': ['h3e3', 'h8e8'], 'h3e3': ['h8e8'], 'h8e8': ['h3e3'], 'h3e3 h8e8': ['b3e3'], 'h8e8 h3e3': ['b8e8'],
                  'h3e3 h8e8 b3e3': [], 'h8e8 h3e3 b8e8': []};
    const harness = () => {
        const els = {};
        const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
            classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
            fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
        const queue = [];
        class Eng {
            constructor() { this.listeners = []; this.fen = ''; this.pos = ''; }
            async start() {}
            dispose() {}
            emit(lines) { for (const l of lines) for (const f of this.listeners.slice()) f({kind: 'line', line: l}); }
            once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
            send(c) {
                const p = /^position fen (.+?)(?: moves (.*))?$/.exec(c);
                if (p) { this.fen = p[1]; this.pos = p[2] || ''; return; }
                // the board itself does not matter to the numbering: the start FEN stands for every position
                const fen = this.fen, legal = line[this.pos] || [];
                if (c === 'd') queue.push(() => this.emit(['Fen: ' + fen, 'Checkers: ']));
                if (c === 'go perft 1') queue.push(() => this.emit([...legal.map(m => m + ': 1'), 'Nodes searched: ' + legal.length]));
            }
            startInfinite() { return {stop: async () => {}}; }
        }
        const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
        ctx.self = ctx;
        ctx.MephistoEngines = {WasmEngine: Eng};
        ctx.MephistoReviewCore = {isMateScore: () => false};
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame, hideLargeGame};', ctx);
        const tick = () => new Promise(r => setTimeout(r, 0));
        return {L: ctx.L, el,
            settle: async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } },
            row: (mv) => el('an_lg_lines').fire('click', {target: {closest: (s) => s === '[data-move]' ? {dataset: {move: mv}} : null}}),
            text: (id) => el(id).innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
            opts: () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0})};
    };
    const run = async (fen, mvs) => {
        const h = harness();
        h.L.showLargeGame('xiangqi', h.opts); await h.settle();
        if (fen !== X0) { h.el('an_lg_fen').value = fen; h.el('an_lg_load').fire('click'); await h.settle(); }
        for (const m of mvs) { h.row(m); await h.settle(); }
        return {list: h.text('an_lg_moves'), plies: [...h.el('an_lg_moves').innerHTML.matchAll(/data-ply="(\d+)"/g)].map(x => +x[1])};
    };
    try {
        const b = await run(XB, ['h8e8', 'h3e3', 'b8e8']);
        ok('LARGEBOARD-3 (3.1.337): a FEN with Black to move at move 30 lists "30… h8e8 31. h3e3 b8e8", with the clicks still on plies 1-3',
           b.list === '30… h8e8 31. h3e3 b8e8' && b.plies.join() === '1,2,3', b);
        const w = await run(XW, ['h3e3', 'h8e8', 'b3e3']);
        ok('LARGEBOARD-3 (3.1.337): ...a FEN with Red to move at move 12 starts at 12',
           w.list === '12. h3e3 h8e8 13. b3e3', w);
        const s = await run(X0, ['h3e3', 'h8e8']);
        ok('LARGEBOARD-3 (3.1.337): ...and the start position still reads "1. h3e3 h8e8"', s.list === '1. h3e3 h8e8', s);
    } catch (e) { fails++; console.log('FAIL LARGEBOARD-3 (3.1.337): the harness threw ' + (e && e.stack || e)); }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
    const acss = strip(fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8'));
    const ocss = strip(fs.readFileSync(ROOT + '/src/options/options.css', 'utf8'));
    const block = (css, sel) => { const m = css.match(new RegExp('(^|\\})\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}')); return m ? m[2] : ''; };
    const vars = (body) => Object.fromEntries([...body.matchAll(/(--mp-[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
    const light = vars(block(ocss, ':root')), dark = Object.assign({}, light, vars(block(ocss, 'html.dark')));
    const res = (v, pal) => { v = v.trim(); const m = v.match(/^var\(\s*(--mp-[\w-]+)\s*(?:,\s*([^)]+))?\)$/); return m ? (pal[m[1]] || (m[2] || '').trim()) : v; };
    const lum = (h) => { const n = h.length === 4 ? h.slice(1).split('').map(x => parseInt(x + x, 16)) : [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
        const l = n.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
    const named = { '#fff': '#ffffff', white: '#ffffff', black: '#000000' };
    const cr = (a, b) => { a = named[a] || a; b = named[b] || b; if (!/^#[0-9a-f]{3,6}$/i.test(a) || !/^#[0-9a-f]{3,6}$/i.test(b)) return 0;
        return (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05); };
    const badge = block(acss, '.an-pk i');
    const bg = (badge.match(/background:\s*([^;]+);/) || [])[1], fg = (badge.match(/(?:^|;|\s)color:\s*([^;]+);/) || [])[1];
    ok('CSS-5 (3.1.337): the crazyhouse pocket count badge rule is found', !!bg && !!fg, badge.trim());
    if (!bg || !fg) return;
    for (const [name, pal] of [['light', light], ['dark', dark]]) {
        const b = res(bg, pal), f = res(fg, pal), c = cr(f, b);
        ok(`CSS-5 (3.1.337): the pocket count reads on its badge in the ${name} theme (>= 4.5:1)`, c >= 4.5, { bg: b, fg: f, cr: +c.toFixed(2) });
    }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
    while ((m = re.exec(css))) rules.push({ sels: m[1].trim().replace(/^@[^{]*\{?\s*/, '').split(',').map(s => s.trim()), body: m[2], media: /@(?:media|container)[^{]*\{[^}]*$/.test(css.slice(0, m.index)) });
    const props = (sel) => { const out = {}; for (const r of rules) if (r.sels.includes(sel)) for (const d of r.body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].trim(); return out; };
    // the first grid track resolved for one element, at the base width and inside every media query
    const firstTrack = (sel, inMedia) => {
        const vars = props(sel);
        const r = rules.filter(x => x.sels.includes(sel) && /grid-template-columns/.test(x.body) && x.media === inMedia).pop();
        if (!r) return null;
        let t = r.body.match(/grid-template-columns:\s*([^;]+);/)[1].trim().split(/\s+(?![^(]*\))/)[0];
        const v = t.match(/^var\(\s*(--[\w-]+)\s*\)$/); if (v) t = vars[v[1]];
        return t;
    };
    const gap = (sel) => props(sel).gap;
    const board = firstTrack('.an-boardrow', false), boardNarrow = firstTrack('.an-boardrow', true), pocket = firstTrack('.an-pocket', false);
    ok('CSS-6 (3.1.337): the board row and pocket grids are found', !!board && !!pocket, { board, pocket });
    ok('CSS-6 (3.1.337): the pocket\'s gutter is the board row\'s bar column, so pieces in hand start at the a-file',
       board === pocket && (!boardNarrow || boardNarrow === pocket) && gap('.an-boardrow') === gap('.an-pocket'),
       { board, boardNarrow, pocket, gaps: [gap('.an-boardrow'), gap('.an-pocket')] });
})();
// ---- G6: large-board.js, the pure move and position helpers ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lj = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(decls(lj, 'LARGE_GAMES', 'parseLargeFen', 'parseLargeMove', 'sqName', 'kingEnPrise', 'largeCandidates') + ';this.P = {parseLargeFen, parseLargeMove, kingEnPrise, largeCandidates, sqName};', c);
    const P = c.P;
    const j = (x) => JSON.stringify(x);
    ok('G6: large: parseLargeMove reads a drop, a two-digit xiangqi rank and a shogi promotion; anything else is null',
       j(P.parseLargeMove('B@e5')) === j({drop: 'B', to: [4, 4]}) && j(P.parseLargeMove('c10e8')) === j({from: [2, 9], to: [4, 7], promo: false})
       && P.parseLargeMove('b2h8+').promo === true && P.parseLargeMove('j1j2') === null && P.parseLargeMove('') === null && P.parseLargeMove(undefined) === null
       && P.sqName([2, 9]) === 'c10');
    const err = (g, f) => { try { P.parseLargeFen(g, f); return 'ok'; } catch (e) { return e.key; } };
    ok('G6: large: parseLargeFen refuses a hand in xiangqi, a "moves" tail, a bad side to move, a missing king and a bad piece',
       err('xiangqi', 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR[P] w - - 0 1') === 'hand'
       && err('xiangqi', 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR[] w - - 0 1') === 'ok'
       && err('xiangqi', 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1 moves c3c4') === 'extra'
       && err('xiangqi', 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR x - - 0 1') === 'turn'
       && err('xiangqi', 'rnba1abnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1') === 'kings'
       && err('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNS+GKGSNL[] w - - 0 1') === 'piece'
       && err('shogi', 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL[K] w - - 0 1') === 'piece');
    const xq = (f) => P.parseLargeFen('xiangqi', f);
    ok('G6: large: kingEnPrise: xiangqi generals facing on an open file, not with a piece between, not on different files',
       P.kingEnPrise('xiangqi', xq('4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1'), []) === true
       && P.kingEnPrise('xiangqi', xq('4k4/9/9/9/4p4/9/9/9/9/4K4 w - - 0 1'), []) === false
       && P.kingEnPrise('xiangqi', xq('3k5/9/9/9/9/9/9/9/9/4K4 w - - 0 1'), []) === false);
    ok('G6: large: kingEnPrise: a move on the perft list that lands on the other king means the position cannot happen',
       P.kingEnPrise('xiangqi', xq('3k5/9/9/9/9/9/9/9/9/4K4 w - - 0 1'), ['e1e2', 'e1d10']) === true
       && P.kingEnPrise('xiangqi', xq('3k5/9/9/9/9/9/9/9/9/4K4 w - - 0 1'), ['e1e2']) === false);
    const legal = ['h2c2', 'b2h8+', 'b2h8', 'B@e5', 'P@e5'];
    ok('G6: large: largeCandidates: both promotion choices of a board move, and only the drop of the chosen letter',
       j(P.largeCandidates(legal, [1, 1], [7, 7])) === j(['b2h8+', 'b2h8']) && j(P.largeCandidates(legal, 'B', [4, 4])) === j(['B@e5'])
       && P.largeCandidates(legal, [0, 0], [7, 7]).length === 0);
}
// ---- G6: analysis.js, the pure helpers (FEN fields, book keys, tablebase words, the match) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (name) => declOf(an, name);
    const c = vm.createContext({console: {log() {}}, variant: 'chess'});
    c.self = c; c.window = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    vm.runInContext(`const Core = self.MephistoReviewCore; const MAIA_BANDS = ['1100', '1200', '1300', '1400', '1500', '1600', '1700', '1800', '1900', '2200'];
        function anVariant() { return variant; } function newChess(fen) { return fen === undefined ? new Chess(anVariant()) : new Chess(anVariant(), fen); }
        const AN_DEPTH_MAX = 40; const $ = () => null;
        ${['function threeCheckCounts(', 'function liftHoldings(', 'function keyOf(', 'function polyglotPositions(', 'const tr =', 'function tbLabel(',
           'function nearestMaia1Band(', 'function scoreText(', 'function fmtCp(', 'function uciOfMove(', 'function nodeExtras(', 'function playDrop(', 'function engineFen('].map(fn).join('\n')}
        ${decls(an, 'MAIA2_FIRST_PLY', 'fenPly')}
        ${decls(an, 'MATCH_VARIANTS', 'MATCH_MAX_PLIES', 'MATCH_HASH', 'MATCH_MAX_MS', 'match', 'matchRefusal', 'matchOutcome', 'matchMove', 'matchScore', 'matchPgn')}`, c);
    const R = (s) => vm.runInContext(s, c);
    const j = (x) => JSON.stringify(x);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    ok('G6: analysis: threeCheckCounts reads the X-FEN "checks left" field and the lichess "+given" tail, and strips either',
       j(R(`threeCheckCounts('${START.replace(' 0 1', '')} 2+3 0 1')`)) === j({left: {w: 2, b: 3}, fen: START})
       && j(R(`threeCheckCounts('${START} +1+0')`)) === j({left: {w: 2, b: 3}, fen: START})
       && j(R(`threeCheckCounts('${START}')`)) === j({left: {w: 3, b: 3}, fen: START}));
    const zh = R(`liftHoldings('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[QNpp] w KQkq - 0 1')`);
    const zhp = R(`liftHoldings('rnbQ~kbnr/ppppp1pp/8/8/8/8/PPPPPPPP/RNB1KBNR[] b KQkq - 0 1')`);
    ok('G6: analysis: liftHoldings lifts the crazyhouse pockets (white lower-cased) and the promoted "~" marks out of a FEN',
       j(zh) === j({holdings: {w: 'qn', b: 'pp'}, promoted: '', fen: START}) && zhp.promoted === 'd8' && zhp.fen === 'rnbQkbnr/ppppp1pp/8/8/8/8/PPPPPPPP/RNB1KBNR b KQkq - 0 1'
       && j(R(`liftHoldings('${START}')`).holdings) === j({w: '', b: ''}), [zh, zhp]);
    ok('G6: analysis: keyOf keeps an en-passant square only with a capturing pawn beside it, and drops the move counters',
       R(`keyOf('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')`) === 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -'
       && R(`keyOf('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3')`) === 'rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3'
       && R(`keyOf('rnbqkbnr/pppp1ppp/8/3Pp3/8/8/PPP1PPPP/RNBQKBNR w KQkq e6 0 3')`) === 'rnbqkbnr/pppp1ppp/8/3Pp3/8/8/PPP1PPPP/RNBQKBNR w KQkq e6'
       && R(`keyOf('8/8/8/8/8/8/8/K6k w')`) === '8/8/8/8/8/8/8/K6k w  -' && R(`keyOf('${START}')`) === START.replace(' 0 1', ''));
    const pbook = (keys, extra = 0) => { const b = new ArrayBuffer(16 * keys.length + extra), v = new DataView(b); keys.forEach((k, i) => { v.setUint32(i * 16, k[0]); v.setUint32(i * 16 + 4, k[1]); }); return b; };
    c.pb1 = pbook([[0, 1], [0, 1], [0, 2], [1, 2], [1, 2], [1, 2]]); c.pb2 = pbook([[5, 5]], 4); c.pb3 = new ArrayBuffer(10);
    ok('G6: analysis: polyglotPositions counts distinct 64-bit keys (both halves), ignoring a trailing partial entry',
       R('polyglotPositions(pb1)') === 3 && R('polyglotPositions(pb2)') === 1 && R('polyglotPositions(pb3)') === 0);
    const tb = (o) => R(`tbLabel(${j(o)})`).replace(/^Tablebase: /, '');
    ok('G6: analysis: tbLabel: DTM is plies (mate in ceil(n/2)), DTZ is said as DTZ, no count says no count',
       j([tb({category: 'win', dtm: 17}), tb({category: 'win', dtz: 5}), tb({category: 'win'}), tb({category: 'loss', dtm: -10}),
          tb({category: 'loss', dtz: -4}), tb({category: 'loss'})])
       === j(['mate in 9', 'winning, DTZ 5', 'winning', 'mated in 5', 'losing, DTZ 4', 'losing']));
    ok('G6: analysis: tbLabel: the 50-move categories, the syzygy ones, draw, and an unknown category is empty',
       j([tb({category: 'cursed-win', dtz: 101}), tb({category: 'cursed-win'}), tb({category: 'blessed-loss', dtz: -101}),
          tb({category: 'maybe-win'}), tb({category: 'maybe-loss'}), tb({category: 'syzygy-win', dtz: 3}), tb({category: 'syzygy-loss'}),
          tb({category: 'draw'}), tb({category: 'unknown'})])
       === j(['winning, DTZ 101 (50-move drawn)', 'winning (50-move drawn)', 'loss (50-move drawn)', 'winning, or drawn by the 50-move rule',
              'losing, or drawn by the 50-move rule', 'winning, DTZ 3', 'losing', 'draw', '']));
    ok('G6: analysis: fenPly mirrors maia2 plyOfFen; nearestMaia1Band picks the closest shipped band, ties down, junk to the lowest',
       R(`fenPly('${START}')`) === 0 && R(`fenPly('x b - - 0 5')`) === 9 && R('MAIA2_FIRST_PLY') === 10
       && j(['1500', 2050, 2600, 1000, 'x', 1949, 2051].map(b => R(`nearestMaia1Band(${j(b)})`))) === j(['1500', '1900', '2200', '1100', '1100', '1900', '2200']));
    const MATE = R('Core.MATE_CP');
    // ANALYSIS-VIS-3 (3.1.343): mates were "M3" here and "#3" in the engine rows; one notation now.
    // VIS-FORMATS-11: Black's mate is "#-2" and a level score "+0.00", as Game Review's scoreText writes them.
    ok('G6: analysis: fmtCp signs pawns to two places and writes mates as #<n> / #-<n>, as the engine rows do',
       j([null, 123, -50, 0, MATE - 3, -(MATE - 2)].map(v => R(`fmtCp(${v})`))) === j(['', '+1.23', '-0.50', '+0.00', '#3', '#-2']));
    ok('G6: analysis: uciOfMove: a drop is its SAN without check marks, a move is from+to+promotion',
       R(`uciOfMove({san: 'N@f3+'})`) === 'N@f3' && R(`uciOfMove({from: 'e7', to: 'e8', promotion: 'q', san: 'e8=Q+'})`) === 'e7e8q'
       && R(`uciOfMove({from: 'g1', to: 'f3', san: 'Nf3'})`) === 'g1f3');
    // Chess960: O-O from f1 also lands on g1, so by from+to it was the same move as Kg1 and followed that branch
    c.variant = 'fischerandom';
    vm.runInContext(`let nodeSeq = 0, treeNode = null, positions = [], cursor = 0;
        let playing = '';
        ${decls(an, 'mkNode', 'relinkLine', 'playUci', 'playMove', 'pgnText', 'fullFen', 'AN_VARIANTS', 'moveUci', 'sanOf', 'pvText', 'legalHere')}
        function renderMoves() {} function renderPockets() {} function armDrop() {} function go() {}
        // from \`fen\`, each move played from the start: what the start node's children are, and where the last one led
        function branches(fen, ...ucis) {
            const g = newChess(fen), root = mkNode(g.fen(), g.turn(), null, null, null);
            for (const u of ucis) { treeNode = root; relinkLine(); playUci(u); }
            return [root.children.map(n => n.san + ' ' + n.uci).join(), treeNode.san, treeNode.fen.split(' ')[0].split('/')[treeNode.turn === 'b' ? 7 : 0]];
        }`, c);
    const F1 = '1r3k1r/pppppppp/8/8/8/8/PPPPPPPP/1R3K1R w KQkq - 0 1', B1 = 'rk5r/pppppppp/8/8/8/8/PPPPPPPP/RK5R w KQkq - 0 1';
    const br = (fen, ...u) => j(R(`branches('${fen}', ${u.map(x => `'${x}'`).join()})`));
    ok('BUG-21 (3.1.347): Chess960 O-O after Kg1 from f1 is a second variation, and the other way round',
       br(F1, 'f1g1', 'f1h1') === j(['Kg1 f1g1,O-O f1h1', 'O-O', '1R3RK1']) && br(F1, 'f1h1', 'f1g1') === j(['O-O f1h1,Kg1 f1g1', 'Kg1', '1R4KR']),
       [br(F1, 'f1g1', 'f1h1'), br(F1, 'f1h1', 'f1g1')]);
    ok('BUG-21 (3.1.347): ...and O-O-O after Kc1 from b1, for White and for Black',
       br(B1, 'b1c1', 'b1a1') === j(['Kc1 b1c1,O-O-O b1a1', 'O-O-O', '2KR3R'])
       && br(B1.replace(' w ', ' b '), 'b8c8', 'b8a8') === j(['Kc8 b8c8,O-O-O b8a8', 'O-O-O', '2kr3r']),
       [br(B1, 'b1c1', 'b1a1'), br(B1.replace(' w ', ' b '), 'b8c8', 'b8a8')]);
    ok('...a king dropped on its castled square and one dropped on the rook are the same O-O, one branch',
       br(B1, 'b1g1', 'b1h1') === j(['O-O b1h1', 'O-O', 'R4RK1']), br(B1, 'b1g1', 'b1h1'));
    ok('...the engine\'s own king-takes-rook line reads O-O and is legal, and the line copies as PGN with it',
       R(`sanOf('${F1}', 'f1h1')`) === 'O-O' && R(`legalHere('${F1}', 'f1h1')`) === true && R(`pvText('${F1}', ['f1h1', 'f8b8', 'g1h1'], 4)`) === 'O-O-O Kh1'
       && R(`branches('${F1}', 'f1h1'); pgnText()`) === `[Variant "Chess960"]\n[SetUp "1"]\n[FEN "${F1}"]\n\n1. O-O`, R('pgnText()'));
    c.variant = 'chess';
    const E1 = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
    ok('...castling in standard chess stays e1g1 / e1c1 / e8g8 / e8c8',
       br(E1, 'e1g1', 'e1c1') === j(['O-O e1g1,O-O-O e1c1', 'O-O-O', '2KR3R'])
       && br(E1.replace(' w ', ' b '), 'e8g8', 'e8c8') === j(['O-O e8g8,O-O-O e8c8', 'O-O-O', '2kr3r']), [br(E1, 'e1g1', 'e1c1'), br(E1.replace(' w ', ' b '), 'e8g8', 'e8c8')]);
    vm.runInContext(decls(an, 'legalTargets', 'panelPromotes'), c);
    const asks = (fen, from, to) => R(`positions = [{fen: '${fen}'}]; cursor = 0; panelPromotes('${from}', '${to}')`);
    const W7 = '2n4k/P2P4/8/8/8/8/p7/1N5K w - - 0 1', B2 = W7.replace(' w ', ' b ');
    ok('BUG-25 (3.1.347): the promotion picker opens for a legal promotion only, not for a7 to an empty b8',
       j([asks(W7, 'a7', 'a8'), asks(W7, 'd7', 'c8'), asks(B2, 'a2', 'b1')]) === j(['w', 'w', 'b'])
       && j([asks(W7, 'a7', 'b8'), asks(W7, 'd7', 'e8'), asks(B2, 'a2', 'c1'), asks(B2, 'a7', 'a8'), asks(W7, 'h1', 'h2')]) === j([null, null, null, null, null]),
       [asks(W7, 'a7', 'a8'), asks(W7, 'a7', 'b8'), asks(B2, 'a2', 'c1')]);
    const dots = (fen, sq) => [...new Set(R(`positions = [{fen: '${fen}'}]; cursor = 0; legalTargets('${sq}')`))].sort().join();
    c.variant = 'fischerandom';
    const G1 = '1r4kr/pppppppp/8/8/8/8/PPPPPPPP/1R4KR w KQkq - 0 1';
    ok('Chess960: a king that can castle marks its rook, also from g1 where O-O leaves it on its own square',
       /\bh1\b/.test(dots(G1, 'g1')) && /\bb1\b/.test(dots(G1, 'g1')) && dots(F1, 'f1') === 'b1,c1,e1,g1,h1', [dots(G1, 'g1'), dots(F1, 'f1')]);
    ok('...a rook that may not castle is not marked, nor any rook in standard chess',
       dots(F1.replace('KQkq', '-'), 'f1') === 'e1,g1' && (c.variant = 'chess', dots(E1, 'e1')) === 'c1,d1,f1,g1', [dots(E1, 'e1')]);
    c.variant = 'crazyhouse';
    const ext = (parent, mv) => R(`nodeExtras(${j(parent)}, ${j(mv)})`);
    ok('G6: analysis: nodeExtras (crazyhouse): a capture pockets the piece, a captured promoted piece goes back as a pawn',
       j(ext({holdings: {w: '', b: 'n'}, promoted: 'd8'}, {color: 'w', from: 'e7', to: 'd8', captured: 'q', flags: 'c', san: 'Bxd8'})) === j({holdings: {w: 'p', b: 'n'}, promoted: ''})
       && j(ext({holdings: {w: 'q', b: ''}, promoted: ''}, {color: 'b', from: 'd8', to: 'd1', captured: 'q', flags: 'c', san: 'Qxd1'})) === j({holdings: {w: 'q', b: 'q'}, promoted: ''}));
    ok('G6: analysis: nodeExtras (crazyhouse): a drop spends one piece, a promotion and a promoted piece\'s move carry the mark',
       j(ext({holdings: {w: '', b: 'nn'}, promoted: ''}, {color: 'b', san: 'N@f3'})) === j({holdings: {w: '', b: 'n'}, promoted: ''})
       && j(ext({holdings: {w: 'p', b: ''}, promoted: ''}, {color: 'w', san: 'P@e4'})) === j({holdings: {w: '', b: ''}, promoted: ''})
       && ext({holdings: {w: '', b: ''}, promoted: 'd8'}, {color: 'w', from: 'a7', to: 'a8', promotion: 'q', flags: 'p', san: 'a8=Q'}).promoted === 'd8,a8'
       && ext({holdings: {w: '', b: ''}, promoted: 'd8,a8'}, {color: 'w', from: 'd8', to: 'd1', flags: 'n', san: 'Qd1'}).promoted === 'a8,d1');
    ok('G6: analysis: nodeExtras (crazyhouse): an en-passant capture looks for a promoted piece on the pawn\'s square, not on `to`',
       j(ext({holdings: {w: '', b: ''}, promoted: 'd5'}, {color: 'w', from: 'e5', to: 'd6', captured: 'p', flags: 'e', san: 'exd6'})) === j({holdings: {w: 'p', b: ''}, promoted: ''})
       && ext({holdings: {w: '', b: ''}, promoted: 'd6'}, {color: 'w', from: 'e5', to: 'd6', captured: 'p', flags: 'e', san: 'exd6'}).promoted === 'd6');
    c.variant = '3check';
    ok('G6: analysis: nodeExtras (three-check): the mover\'s count drops on + or #, never below 0, and a quiet move copies the counts',
       j(ext({checksLeft: {w: 3, b: 1}}, {color: 'b', san: 'Qh4+'})) === j({checksLeft: {w: 3, b: 0}})
       && j(ext({checksLeft: {w: 0, b: 1}}, {color: 'w', san: 'Qf7#'})) === j({checksLeft: {w: 0, b: 1}})
       && j(ext({checksLeft: {w: 2, b: 2}}, {color: 'w', san: 'e4'})) === j({checksLeft: {w: 2, b: 2}}) && j(ext({}, {color: 'w', san: 'Bb5+'})) === j({checksLeft: {w: 2, b: 3}}));
    ok('G6: analysis: engineFen adds the crazyhouse pockets (white upper-case) and the three-check "W+B" field Fairy reads',
       R(`variant = 'crazyhouse'; engineFen({fen: '${START}', holdings: {w: 'qn', b: 'p'}, promoted: ''})`) === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[QNp] w KQkq - 0 1'
       && R(`variant = '3check'; engineFen({fen: '${START}', checksLeft: {w: 1, b: 2}})`) === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 1+2 0 1'
       && R(`variant = 'chess'; engineFen({fen: '${START}', holdings: {w: 'q', b: ''}})`) === START);
    c.variant = 'chess';
    const ENG = [{id: 'a', kind: 'wasm'}, {id: 'n', kind: 'native'}];
    c.ENG = ENG;
    ok('G6: analysis: matchRefusal: both sides need an engine, only chess and 960 can end a game here, and 960 runs on WASM only',
       R(`matchRefusal('a', 'zz', 'chess', ENG)`) === 'Pick an engine for both sides.' && /^A match needs to know when a game is over/.test(R(`matchRefusal('a', 'a', 'crazyhouse', ENG)`))
       && /native hosts are set up for standard chess only/.test(R(`matchRefusal('a', 'n', 'fischerandom', ENG)`))
       && R(`matchRefusal('a', 'n', 'chess', ENG)`) === null && R(`matchRefusal('a', 'a', 'fischerandom', ENG)`) === null);
    const out = (fen, plies = 0) => j(R(`matchOutcome(new Chess('chess', ${j(fen)}), ${plies})`));
    ok('G6: analysis: matchOutcome: checkmate (scored for the side that gave it), stalemate, bare kings, the 50-move rule, the move cap',
       out('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3') === j({result: '0-1', reason: 'checkmate'})
       && out('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1') === j({result: '1/2-1/2', reason: 'stalemate'})
       && out('7k/8/8/8/8/8/8/K7 w - - 0 1') === j({result: '1/2-1/2', reason: 'insufficient material'})
       && out('7k/8/8/8/8/8/8/KQ6 w - - 100 80') === j({result: '1/2-1/2', reason: '50-move rule'})
       && out('7k/8/8/8/8/8/8/KQ6 w - - 0 1', 400) === j({result: '1/2-1/2', reason: 'move cap (200 moves)'}) && out(START, 399) === 'null');
    const mm = (fen, uci) => R(`(() => { const m = matchMove(new Chess('chess', ${j(fen)}), ${j(uci)}); return m ? m.san : null; })()`);
    ok('G6: analysis: matchMove plays a legal UCI move, reads king-takes-own-rook as castling, and refuses an illegal one',
       mm(START, 'e2e4') === 'e4' && mm('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1h1') === 'O-O' && mm('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1a1') === 'O-O-O'
       && mm('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', 'e8h8') === 'O-O' && mm('7k/P7/8/8/8/8/8/K7 w - - 0 1', 'a7a8n') === 'a8=N' && mm(START, 'e2e5') === null);
    const sc = R(`matchScore([{result: '1-0', white: 'A'}, {result: '0-1', white: 'A'}, {result: '1/2-1/2', white: 'B'}, {result: '1-0', white: 'B'}, {result: '*', white: 'A'}])`);
    ok('G6: analysis: matchScore scores from A\'s side: wins, losses and half points per draw, an unfinished game counts for nobody',
       j(sc) === j({a: 1.5, b: 2.5, w: 1, d: 1, l: 2}), sc);
    const g1 = {round: 1, white: 'A', startFen: START, sans: ['e4', 'e5', 'Nf3'], result: '*', reason: 'stopped'};
    const g2 = {round: 2, white: 'B', startFen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 7', sans: ['e5', 'Nf3'], result: '1-0', reason: ''};
    c.g1 = g1; c.g2 = g2;
    const pg1 = R(`matchPgn(g1, {A: 'X', B: 'Y "q"'}, 'Ev', 'chess', ${j(START)})`), pg2 = R(`matchPgn(g2, {A: 'X', B: 'Y'}, 'Ev', 'fischerandom', ${j(START)})`);
    ok('G6: analysis: matchPgn writes the seven tags (a standard game tagged Standard), quotes swapped for apostrophes, numbered moves and the reason as a closing comment',
       pg1 === '[Event "Ev"]\n[Site "Mephisto Analysis"]\n[Round "1"]\n[White "X"]\n[Black "Y \'q\'"]\n[Result "*"]\n[Variant "Standard"]\n\n1. e4 e5 2. Nf3 {stopped} *', pg1);
    ok('G6: analysis: matchPgn from a set-up Black-to-move position: Chess960 tag, SetUp/FEN tags and "7... e5"',
       pg2 === '[Event "Ev"]\n[Site "Mephisto Analysis"]\n[Round "2"]\n[White "Y"]\n[Black "X"]\n[Result "1-0"]\n[Variant "Chess960"]\n[SetUp "1"]\n'
            + '[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 7"]\n\n7... e5 8. Nf3 1-0', pg2);
    ok('G6: analysis: playDrop refuses an occupied square, a pawn on the back rank and a drop that leaves the king in check',
       R(`playDrop(new Chess('crazyhouse', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'), 'N@e2')`) === null
       && R(`playDrop(new Chess('crazyhouse', '4k3/8/8/8/8/8/8/4K3 w - - 0 1'), 'P@a8')`) === null
       && R(`playDrop(new Chess('crazyhouse', '4k3/8/8/8/8/8/8/4K2r w - - 0 1'), 'N@a1')`) === null
       && R(`playDrop(new Chess('crazyhouse', '4k3/8/8/8/8/8/8/4K2r w - - 0 1'), 'N@f1')?.san`) === 'N@f1');
}
// ---- BAND-CHART: the moves-by-rating chart keeps its text page-sized and its end labels honest ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {Core: {clamp: (v, a, b) => Math.min(b, Math.max(a, v))}, esc: (x) => String(x)};
    vm.runInNewContext(['tr', 'BAND_PX_PER_UNIT', 'bandGeo', 'BAND_GLYPH', 'bandSanWidth', 'bandX', 'BAND_LABEL_GAP', 'bandsChart'].map(n => declSrc(src, n)).join('\n')
        + ';this.bandGeo = bandGeo; this.bandsChart = bandsChart; this.GAP = BAND_LABEL_GAP;', c);
    // measured: a fixed 340-unit box in the 924 px column drew 8.5-unit text at 21 px
    ok('BAND-CHART: the box is ~1.5 px a unit, 340 the floor, 960 the cap',
       c.bandGeo(924).W === 616 && c.bandGeo(0).W === 340 && c.bandGeo(3000).W === 960 && c.bandGeo(924).X1 === 576);
    // Maia 1's bands: 1900 then 2200. Eight lines, the start position's shape: two clear leaders, six near 0%.
    const steps = ['1100', '1200', '1300', '1400', '1500', '1600', '1700', '1800', '1900', '2200'];
    const ends = [0.50, 0.33, 0.06, 0.04, 0.03, 0.02, 0.01, 0.005];
    const series = ends.map((e, i) => ({san: 'm' + i, colour: '#000', ys: steps.map(() => e)}));
    const geo = c.bandGeo(924), svg = c.bandsChart(steps, series, geo);
    const yOf = (p) => geo.Y1 - p * (geo.Y1 - geo.Y0);
    const lab = [...svg.matchAll(new RegExp(`<text x="${geo.X1 + 5}" y="([\\d.]+)"[^>]*>(m\\d)</text>`, 'g'))]
        .map(m => ({y: +m[1] - 3, i: +m[2].slice(1)}));
    const ys = lab.map(l => l.y).sort((a, b) => a - b);
    // at 11 units the rig still found the 9.5-unit glyph boxes touching
    ok('BAND-CHART: end labels never touch (a gap of at least BAND_LABEL_GAP, itself at least 12)',
       c.GAP >= 12 && ys.every((y, k) => k === 0 || y - ys[k - 1] >= c.GAP - 1e-9), ys);
    ok('BAND-CHART: each end label sits within one slot of ITS line end, inside the box',
       lab.length >= 3 && lab.every(l => Math.abs(l.y - Math.min(yOf(ends[l.i]), geo.H - 6)) <= c.GAP && l.y <= geo.H - 6), lab);
    ok('BAND-CHART: both leaders are labelled; a crowded 0% line can go unlabelled rather than mislabelled',
       lab.some(l => l.i === 0) && lab.some(l => l.i === 1) && lab.length < series.length, lab.map(l => l.i));
    // ties: (o + 12) - o falls a hair under 12 for some float o; a strict compare dropped the second label
    const tied = [0.4371, 0.4371, 0.4371].map((e, i) => ({san: 't' + i, colour: '#000', ys: steps.map(() => e)}));
    let dropped = 0;
    for (let k = 0; k < 200; k++) {
        const e = 0.1 + k * 0.0037, tsv = c.bandsChart(steps, tied.map(t => ({...t, ys: steps.map(() => e)})), geo);
        if ((tsv.match(new RegExp(`<text x="${geo.X1 + 5}"`, 'g')) || []).length !== 3) dropped++;
    }
    ok('BAND-CHART: three lines ending at the same height get three labels at every height', dropped === 0, dropped);
    const ticks = [...svg.matchAll(/text-anchor="(end|middle)">(\d{4})<\/text>/g)].map(m => [m[2], m[1]]);
    // 1900 is 300 points (on the axis, three slots) from 2200 since the axis is spaced by rating (SHOT-ANALYSIS-10)
    ok('BAND-CHART: no axis tick sits against the last, which ends at the plot edge',
       JSON.stringify(ticks) === JSON.stringify([['1100', 'middle'], ['1300', 'middle'], ['1500', 'middle'], ['1700', 'middle'], ['1900', 'middle'], ['2200', 'end']]), ticks);
    ok('BAND-CHART: the render and the hover share one geometry from the host width, redrawn on resize',
       /const geo = bandGeo\(host\.clientWidth, series\.map\(s => s\.san\)\);[^\n]*\n(?:\s*\/\/[^\n]*\n)?\s*const focused = [^\n]*\n\s*host\.innerHTML = bandsChart\(steps, series, geo\);\s*wireBandsHover\(host, steps, series, geo\);/.test(src)
       && /new ResizeObserver\(\(\) => \{\s*if \(lastBands && host\.querySelector\('\.an-band-svg'\) && bandGeo\(host\.clientWidth\)\.W !== host\.__bandW\) \{\s*drawBands\(host, lastBands\.steps, lastBands\.series\);/.test(src)
       && /drawBands\(host, steps, series\);\s*lastBands = \{pos, steps, series, kind\};/.test(src)
       && /function wireBandsHover\(host, steps, series, geo\) \{[\s\S]{0,300}const \{X0, X1, Y0, Y1\} = geo;/.test(src));
}
// ---- AN-BUDGET-FIT: the Analysis page's Budget row shrinks with the window instead of running past it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    // measured in the rig: fixed 150 + 360 + 165 ran 198px past an 800px window; now 360px at 1440, 80px at 760
    // (the floor was 100px until SHOT-ANALYSIS-6 gave the budget label's info icon its own line)
    ok('AN-BUDGET-FIT: the row has a 570px basis that may shrink; the slider gives way down to 80px; the readout is a fixed 36px',
       /\.an-budget-row \{ display: flex; align-items: center; gap: 12px; flex: 0 1 570px; min-width: 0;/.test(css)
       && /\.an-slider \{ flex: 1 1 360px; min-width: 80px; outline: none; \}/.test(css)
       && /\.an-unit \{[^}]*flex: 0 0 36px;/.test(css));
}
// ---- AN-BAND-COLOURS: every move's colour reads as text on its own theme's page (the green ramp was 1.2:1) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const js = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    const lum = (h) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const jsSet = (js.match(/const BAND_COLOURS = \[([^\]]*)\]/) || [, ''])[1].match(/#[0-9a-f]{6}/gi) || [];
    const set = (dark) => [...css.matchAll(new RegExp(`${dark ? 'html\\.dark ' : '(?<!html\\.dark )'}\\.an-s(\\d) \\{ --an-c: (#[0-9a-f]{6}); \\}`, 'gi'))]
        .reduce((o, m) => (o[m[1]] = m[2], o), []);
    const light = set(false), dark = set(true);
    ok('AN-BAND-COLOURS: eight colours in each theme', jsSet.length === 8 && light.filter(Boolean).length === 8 && dark.filter(Boolean).length === 8,
       [jsSet.length, light.length, dark.length]);
    ok('...the JS set (the export\'s fallback) IS the light CSS set', JSON.stringify(jsSet) === JSON.stringify(light), [jsSet, light]);
    const worstL = Math.min(...light.map(c => ratio(c, '#ffffff'))), worstD = Math.min(...dark.map(c => ratio(c, '#16171b')));
    ok('...every light colour is 4.5:1 or more on white', worstL >= 4.5, worstL.toFixed(2));
    ok('...every dark colour is 4.5:1 or more on the dark page', worstD >= 4.5, worstD.toFixed(2));
    ok('...no two light colours repeat', new Set(light).size === 8 && new Set(dark).size === 8);
    ok('...the hover dot takes the class, not an inline colour', /<i class="\$\{s\.cls\}"><\/i>/.test(js) && !/<i style="background:\$\{s\.colour\}">/.test(js));
    ok('...the axis title is 4.5:1 or more on white', ratio((js.match(/class="an-axis-t" fill="(#[0-9a-f]{6})"/i) || [, '#ffffff'])[1], '#ffffff') >= 4.5);
}
// ---- AN-MATE-DIST: an engine line's mate score names its distance ("#1"), not a bare "#" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess;', c);
    Object.assign(c, {cfg: () => 4, anVariant: () => 'chess', RANK_COLOURS: ['a', 'b', 'c', 'd', 'e'], RANK_COLOURS_B: ['a', 'b', 'c', 'd', 'e'],
        sanOf: () => 'x', pvText: () => '', lineRow: (i, col, san, pv, val) => `[${val}]`,
        Core: {MATE_CP: 100000, isMateScore: cp => Math.abs(cp) > 99000, clamp: (v, a, b) => Math.max(a, Math.min(b, v)), winPercent: () => 50}});
    vm.runInContext(declSrc(an, 'newChess') + '\n' + decls(an, 'legalHere', 'scoreText', 'engineRowsHtml'), c);
    const pos = {fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4'};
    const out = c.engineRowsHtml(pos, {lines: [{cp: 99999, pv: ['h5f7']}, {cp: -99997, pv: ['h5h4']}, {cp: -151, pv: ['h5e2']}, {cp: 44, pv: ['h5e5']}]});
    // SHOT-ANALYSIS-8 / VIS-FORMATS-11: Black's mate is "#-3" and White's edge "+0.44", as Game Review,
    // the panel and the large board write them (the rows were the one place with "-#3" and no "+")
    ok('AN-MATE-DIST: White mates in 1 reads #1, Black mates in 3 reads #-3, a cp line keeps its signed number',
       out === '[#1][#-3][-1.51][+0.44]', out);
}
// ---- SHOT-ANALYSIS-1: the board row turns two-column when ITS column is too narrow for three, not at a viewport width ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const html = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const base = css.match(/\.an-boardrow \{[^}]*grid-template-columns:\s*([^;]+);[^}]*gap:\s*(\d+)px/);
    const barW = +(css.match(/--an-bar-w:\s*(\d+)px/) || [, NaN])[1];
    // the three tracks' minimums plus two gaps: the narrowest the three-column row can be
    const mins = base ? base[1].replace('var(--an-bar-w)', barW + 'px').split(/\s+(?![^(]*\))/)
        .map(t => +((t.match(/^minmax\((\d+)px/) || t.match(/^(\d+)px$/) || [, NaN])[1])) : [];
    const need = mins.reduce((a, b) => a + b, 0) + 2 * (base ? +base[2] : NaN);
    const cq = css.match(/@container an-left \(width < (\d+)px\) \{([\s\S]*?)\n\}/);
    ok('SHOT-ANALYSIS-1: the board column is a named inline-size container, and the board row sits in it',
       /\.an-left \{[^}]*container:\s*an-left\s*\/\s*inline-size/.test(css)
       && /class="an-left">[\s\S]*class="an-boardrow"/.test(html), mins);
    ok('...the narrow layout starts exactly where three tracks no longer fit (618px)',
       !!cq && need === 618 && +cq[1] === need, { need, at: cq && +cq[1] });
    ok('...and it is the full narrow layout: two tracks, the move list and the nav row below the board',
       !!cq && /\.an-boardrow \{ grid-template-columns: var\(--an-bar-w\) 1fr; \}/.test(cq[2])
       && /\.an-movescell \{[^}]*grid-row: 3;[^}]*position: static;/.test(cq[2])
       && /\.an-boardrow \.an-nav \{ grid-column: 1 \/ -1; grid-row: 4; \}/.test(cq[2]));
}
// ---- SHOT-ANALYSIS-22: the board coordinates on Analysis and Game Review are AA on their own square (were 1.9:1) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lum = (h) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const lib = fs.readFileSync(ROOT + '/lib/chessboard/chessboard.min.css', 'utf8');
    const sq = (cls) => (lib.match(new RegExp(`\\.${cls}\\{background-color:(#[0-9a-f]{6})`, 'i')) || [, '#000000'])[1];
    const got = {};
    for (const [file, pre] of [['analysis/analysis.css', 'an-board'], ['review/review.css', 'rv-board']]) {
        const css = fs.readFileSync(ROOT + '/src/options/pages/' + file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        const col = (cls) => (css.match(new RegExp(`\\.${pre} \\.${cls} \\.notation-322f9 \\{ color: (#[0-9a-f]{6}); \\}`, 'i')) || [, null])[1];
        const base = (css.match(new RegExp(`\\.${pre} \\.notation-322f9 \\{([^}]*)\\}`)) || [, ''])[1];
        const light = col('white-1e1d7'), dark = col('black-3c85d');
        got[pre] = { light: light && +ratio(light, sq('white-1e1d7')).toFixed(2), dark: dark && +ratio(dark, sq('black-3c85d')).toFixed(2), base };
        ok(`SHOT-ANALYSIS-22: ${pre} coordinates are 4.5:1 or more on both square colours, at full opacity`,
           !!light && !!dark && ratio(light, sq('white-1e1d7')) >= 4.5 && ratio(dark, sq('black-3c85d')) >= 4.5 && !/opacity/.test(base), got[pre]);
    }
}
// ---- SHOT-ANALYSIS-16: the eval bar turns with the board, White filling from the top once flipped ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const a = aj.indexOf("$('an_flip')?.addEventListener('click', "), handler = aj.slice(a, aj.indexOf('});', a) + 3);
    // one visit's DOM: the page's HTML is injected again, without the class, each time the page is opened
    const visit = () => {
        const cls = new Set();
        const bar = {classList: {toggle: (k, on) => (on ? cls.add(k) : cls.delete(k))}};
        return {cls, an_evalfill: {parentElement: bar}, an_board: {dataset: {}, innerHTML: ''},
                an_flip: {listeners: {}, addEventListener(t, f) { this.listeners[t] = f; }}};
    };
    let els = visit(), rendered = 0, shown = null;
    const c = vm.createContext({$: id => els[id] || null, flipped: false, board: null, positions: [], cursor: 0, render() { rendered++; },
        renderPockets() {}, wireDropClicks() {}, playMove() {}, panelPromotes() {}, legalTargets() {}, MephistoConfig: {get: () => null},
        MephistoBoard: (host, o) => { shown = o.orientation; return {}; }});
    vm.runInContext(declSrc(aj, 'buildBoard') + '\n' + handler, c);
    els.an_flip.listeners.click();
    const once = [c.flipped, els.cls.has('an-bar-flip'), shown];
    els.an_flip.listeners.click();
    ok('SHOT-ANALYSIS-16: Flip marks the eval bar flipped, and a second Flip unmarks it',
       JSON.stringify(once) === '[true,true,"black"]' && c.flipped === false && !els.cls.has('an-bar-flip') && rendered === 2, { once, now: [c.flipped, [...els.cls]] });
    // `flipped` outlives the page: the board came back with Black at the bottom beside an unturned bar
    els.an_flip.listeners.click();
    els = visit();
    vm.runInContext('buildBoard()', c);
    ok('...a flipped board that is left and opened again comes back with its bar flipped too',
       shown === 'black' && els.cls.has('an-bar-flip'), {shown, bar: [...els.cls]});
    ok('...a flipped bar fills from the top and moves the number to the other end',
       /\.an-bar-flip \.an-bar-fill \{ bottom: auto; top: 0; \}/.test(css)
       && /\.an-bar-flip \.an-bar-num \{ bottom: auto; top: 4px; \}/.test(css)
       && /\.an-bar-flip \.an-bar-num\.an-num-top \{ top: auto; bottom: 4px; \}/.test(css));
}
// ---- SHOT-ANALYSIS-21: a line's rank digit is 4.5:1 or more on every rank fill (white was 2.9-4.4:1) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lum = (h) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const list = (name) => ((aj.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`)) || [, ''])[1].match(/#[0-9a-f]{6}/gi) || []);
    // every fill a row can get: both engines' ranks, the literal ones (human, book) and the CSS fallback
    const fills = [...new Set([...list('RANK_COLOURS'), ...list('RANK_COLOURS_B'),
        ...[...aj.matchAll(/lineRow\(i, '(#[0-9a-f]{6})'/gi)].map(m => m[1]),
        ...(css.match(/\.an-lrank \{[^}]*background: var\(--an-rank, (#[0-9a-f]{6})\)/) || []).slice(1)])];
    const hex = (h) => h && (h.length === 4 ? '#' + [...h.slice(1)].map(x => x + x).join('') : h);
    const text = hex((css.match(/\.an-lrank \{[^}]*?color: (#[0-9a-f]{6}|#[0-9a-f]{3});/i) || [, null])[1]);
    const worst = text ? Math.min(...fills.map(f => ratio(text, f))) : 0;
    ok('SHOT-ANALYSIS-21: the rank fills are found (both engines, human, book)', fills.length >= 9, fills);
    ok('...the rank digit is 4.5:1 or more on every one of them', !!text && worst >= 4.5, { text, worst: +worst.toFixed(2) });
}
// ---- SHOT-ANALYSIS-6: the budget label keeps its info icon on its own line at narrow windows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // the generic label rule lets every setup label wrap; the budget's must win it (same specificity, later)
    const generic = css.indexOf('.an-grid:not(.an-grid-load) > .an-f > span:first-child {');
    const m = css.match(/\.an-grid\.an-grid-budget > \.an-f > span:first-child \{([^}]*)\}/);
    ok('SHOT-ANALYSIS-6: the budget label neither shrinks nor wraps, so the (i) stays beside "Budget"',
       !!m && /flex-shrink: 0;/.test(m[1]) && /white-space: nowrap;/.test(m[1]) && generic >= 0 && css.indexOf(m[0]) > generic, m && m[1]);
    // every locale's label is one word, so nowrap never pushes a long phrase past the column
    const oneWord = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'))
        .map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['rv.budget'] || '').filter(t => /\s/.test(t.trim()));
    ok('...every locale\'s "Budget" is one word', oneWord.length === 0, oneWord);
}
// ---- SHOT-ANALYSIS-27: the match's Games field is a -/+ stepper like the setup numbers, locked with it mid-match ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    ok('SHOT-ANALYSIS-27: Games sits between a - and a + in a .set-step, as Multi Lines and Threads do',
       /<span class="set-step"><button type="button" class="set-step-btn" data-step="-1">&minus;<\/button><input id="an_match_games"[^>]*><button type="button" class="set-step-btn" data-step="1">\+<\/button><\/span>/.test(ah));
    ok('...the budget number is centred like the stepper fields', /\.an-match-budget > input \{[^}]*text-align: center;/.test(css));
    // syncMatchUi with a running match: the Games -/+ must lock with the field
    const mk = (id) => ({id, disabled: false, closest: () => null});
    const btns = [{disabled: false}, {disabled: false}];
    const els = {};
    for (const id of ['an_match_run', 'an_match_a', 'an_match_b', 'an_match_kind', 'an_match_value', 'an_match_from', 'an_match_games', 'an_match_stop']) els[id] = mk(id);
    els.an_match_games.closest = (sel) => sel === '.set-step' ? {querySelectorAll: (q) => q === '.set-step-btn' ? btns : []} : null;
    const c = vm.createContext({$: id => els[id] || null, match: {running: true}});
    vm.runInContext(declSrc(aj, 'syncMatchUi'), c);
    c.syncMatchUi();
    const during = btns.map(b => b.disabled);
    c.match = {running: false};
    c.syncMatchUi();
    ok('...a running match disables the Games -/+ with the field, and the end of the match re-enables them',
       during.every(Boolean) && els.an_match_games.disabled === false && btns.every(b => !b.disabled), {during, after: btns.map(b => b.disabled)});
}
// ---- ANALYSIS-RARE-1: filling the form from the store is not a pick: no engine is rebuilt by it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const n = {};
    const count = (k) => () => { n[k] = (n[k] || 0) + 1; };
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, on: {}, value: '', classList: {toggle() {}},
        addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); },
        fire(t) { for (const f of this.on[t] || []) f({target: this, isTrusted: false}); }});
    const said = [];
    const c = vm.createContext({
        $: el, CFG: {}, FAIRY_ENGINE: 'fairy-stockfish-14-nnue', positions: [], cursor: 0, flipped: false, pageGen: 0,
        document: {getElementById: el, querySelectorAll: () => [], addEventListener() {}},
        window: {addEventListener() {}}, location: {hash: '#analysis'},
        setTimeout: () => 0, requestAnimationFrame: () => 0,
        fillSelects() {}, wirePgnDrop() {}, watchBoardSize() {}, syncBandRow() {}, syncTimeUi() {},
        pasteFromClipboard() {}, onBookFile() {}, onKey() {}, refreshLimitWarnings() {}, renderBook() {},
        refuseFairyOnly: (k) => k === 'an_engine' ? 'Only Fairy plays it.' : '', swapNote: () => '', cfg: () => '', status: (t) => said.push(t),
        loadStart: count('loadStart'), reloadEngine: count('reloadEngine'), reloadEngine2: count('reloadEngine2'),
        reloadHuman: count('reloadHuman'), applyGame: count('applyGame'), onVariantChange: count('onVariantChange'),
        go: count('go'),
    });
    let err = null;
    try {
        // the base class as far as this matters: FormElement.setValue fires 'change' on a select or
        // checkbox and 'input' on an input or range, for every registered element
        vm.runInContext(`class SettingsPage {
                constructor() { this.formElements = []; }
                registerFormElement(name, d, type) { this.formElements.push({type, el: document.getElementById(name + '_' + type)}); }
                pullConfigValues() { for (const f of this.formElements) f.el.fire(f.type === 'select' || f.type === 'checkbox' ? 'change' : 'input'); }
            }
            ${aj.includes('const picked = ') ? decls(aj, 'pulling', 'picked') : ''}
            ${declSrc(aj, 'AnalysisPage')}
            var page = new AnalysisPage();`, c);
        vm.runInContext('page.init(); page.pullConfigValues();', c);
    } catch (e) { err = String(e.message || e); }
    const afterPull = {...n};
    ok('ANALYSIS-RARE-1: opening the page loads the start once and the pull rebuilds nothing (it restarted both engines over and over)',
       !err && afterPull.loadStart === 1 && !afterPull.reloadEngine && !afterPull.reloadEngine2 && !afterPull.reloadHuman
       && !afterPull.applyGame && !afterPull.onVariantChange && !afterPull.go, err || afterPull);
    // a stored pick the variant refuses is put right before the first search, and said after the pull
    // (MephistoI18n.apply() between init() and the pull would put the idle line back over it)
    ok('...a refused stored engine is said once, after the pull', !err && said.length === 1 && said[0] === 'Only Fairy plays it.', said);
    // after the pull, the same controls are the user's again
    if (!err) {
        for (const id of ['an_engine_select', 'an_wdl_checkbox', 'an_variant_select', 'an_game_select', 'an_engine2_select', 'an_human_select', 'an_limit_kind_select']) el(id).fire('change');
    }
    ok('...a pick after it still reloads: engine, WDL, variant, game, second engine, human model, budget kind',
       !err && n.reloadEngine === 2 && n.reloadEngine2 === 1 && n.onVariantChange === 1 && n.applyGame === 1 && n.reloadHuman === 1 && n.go === 1, n);
}
// ---- audit 3.1.343 VIS-I18N-4: the Analysis page's own words follow the chosen language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const lj = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    // a stub that marks every looked-up word, so an English literal shows up as unmarked
    const I18N = {t: (k) => `<<${k}>>`};
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, innerHTML: '', textContent: '', dataset: {}, options: [], value: ''});
    const c = vm.createContext({MephistoI18n: I18N, $: el, esc: String, cfg: (k) => (k === 'an_human' ? 'maia' : ''),
        ENGINES: [{id: 'sf', label: 'SF', kind: 'wasm'}], nativeHostAvailable: async () => true, humanLabel: (k) => k,
        bandSteps: () => [], anVariant: () => 'chess', newChess: () => ({isCheckmate: () => false, isStalemate: () => false})});
    let err = null;
    try {
        vm.runInContext(decls(aj, 'tr', 'AN_VARIANTS', 'variantName', 'fillEngineSelect', 'fillSelects', 'GAME_OVER_BY_RULES',
                              'HILL', 'ALL_SQUARES', 'variantEnd', 'gameOverAt', 'emptyColumnWord', 'setLineRows', 'numText', 'renderHumanLines'), c);
        vm.runInContext('fillSelects()', c);
    } catch (e) { err = String(e.message || e); }
    ok('VIS-I18N-4: the Variant select names come from the panel\'s translated keys',
       !err && /<<panel\.three_check>>/.test(els.an_variant_select.innerHTML) && !/Three-check|King of the Hill/.test(els.an_variant_select.innerHTML),
       err || els.an_variant_select?.innerHTML);
    ok('...the Second engine and Human model "Off" options are ui.off',
       !err && /<option value="">&?<<ui\.off>>|<option value=""><<ui\.off>>/.test(els.an_engine2_select.innerHTML)
       && /<<ui\.off>>/.test(els.an_human_select.innerHTML) && !/>Off</.test(els.an_engine2_select.innerHTML + els.an_human_select.innerHTML),
       [els.an_engine2_select?.innerHTML.slice(0, 60), els.an_human_select?.innerHTML]);
    ok('...an empty column says "thinking…" in the chosen language', !err && c.emptyColumnWord({fen: 'x'}, false) === '<<an.thinking>>');
    // the budget timers read the meta's state, never its words, which are translated now
    // the node count goes through the i18n layer's nodes() too (audit 3.1.343 VIS-FORMATS-10)
    const lc = vm.createContext({self: {MephistoI18n: {...I18N, nodes: (n) => `<<nodes ${n}>>`}}, document: {getElementById: el}});
    let lerr = null;
    try {
        vm.runInContext(declSrc(lj, 't') + '\n' + declSrc(lj, 'nodesText') + '\n' + declSrc(lj, 'esc') + '\nconst $ = (id) => document.getElementById(id); let lastLines = [], game = null;\n'
                        + declSrc(lj, 'notRunning') + '\n' + declSrc(lj, 'renderLines'), lc);
        vm.runInContext('renderLines({depth: 12, nodes: 91000})', lc);
    } catch (e) { lerr = String(e.message || e); }
    const searching = [els.an_lg_meta?.textContent, els.an_lg_meta?.dataset.state];
    if (!lerr) vm.runInContext('renderLines(null, notRunning())', lc);
    ok('VIS-I18N-4: the large board\'s meta is translated and carries its state for the budget timer',
       !lerr && searching[0] === '<<an.meta_depth>> · <<nodes 91000>>' && searching[1] === 'search'
       && els.an_lg_meta.textContent === '<<an.not_running>>' && els.an_lg_meta.dataset.state === '', lerr || [searching, els.an_lg_meta?.textContent]);
    ok('...and its budget stop tests that state, not /^depth /',
       !/\/\^depth \//.test(lj + aj) && /m\.dataset\.state === 'search'/.test(lj) && /m2\.dataset\.state === 'search'/.test(aj));
    ok('...the PGN box placeholder is translated', /id="an_pgn"[^>]*data-i18n-ph="an\.pgn_ph"/.test(ah));
    // every word the two scripts look up, in all 14 locales with the English placeholders
    const keys = [...new Set([...aj.matchAll(/\btr\('([\w.]+)'/g), ...lj.matchAll(/\bt\('([\w.]+)'/g), ...ah.matchAll(/data-i18n-ph="([\w.]+)"/g)].map(m => m[1]))];
    const locDir = ROOT + '/src/i18n/locales/';
    const en = JSON.parse(fs.readFileSync(locDir + 'en.json', 'utf8'));
    const ph = (s) => JSON.stringify((String(s).match(/\{\w+\}/g) || []).sort());
    const missing = [];
    // words that really are spelled as in English there: "Rating" is the chess term in these four,
    // "Position" is French
    const sameWord = new Set(['es.json:an.band', 'it.json:an.band', 'nl.json:an.band', 'pt.json:an.band', 'fr.json:an.export_h_position']);
    for (const f of fs.readdirSync(locDir).filter(f => f.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(locDir + f, 'utf8'));
        for (const k of keys) if (!j[k] || ph(j[k]) !== ph(en[k]) || (f !== 'en.json' && /^an\.(?!lg_|game_)/.test(k) && j[k] === en[k] && !sameWord.has(`${f}:${k}`))) missing.push(`${f}:${k}`);
    }
    ok(`VIS-I18N-4: all ${keys.length} looked-up Analysis words are in all 14 locales, translated, same placeholders`,
       keys.length >= 45 && !missing.length, missing.slice(0, 12));
}
// ---- audit 3.1.343 ANALYSIS-RARE-2: the init's delayed applyGame does not fire after the page was left ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const run = (leave) => {
        const n = {applyGame: 0}, timers = [];
        const el = (id) => ({id, value: '', classList: {toggle() {}}, addEventListener() {}});
        const c = vm.createContext({
            $: el, CFG: {}, FAIRY_ENGINE: 'fairy-stockfish-14-nnue', positions: [], cursor: 0, flipped: false,
            document: {getElementById: el, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}},
            window: {addEventListener() {}, removeEventListener() {}}, location: {hash: '#analysis'},
            setTimeout: (f) => { timers.push(f); return timers.length; }, requestAnimationFrame: () => 0,
            fillSelects() {}, wirePgnDrop() {}, watchBoardSize() {}, syncBandRow() {}, syncTimeUi() {},
            pasteFromClipboard() {}, onBookFile() {}, onKey() {}, refreshLimitWarnings() {}, renderBook() {},
            refuseFairyOnly: () => '', swapNote: () => '', cfg: () => '', status() {}, loadStart() {}, teardown() {},
            applyGame: () => { n.applyGame++; },
        });
        let err = null;
        try {
            vm.runInContext(`let pageGen = 0;
                class SettingsPage { registerFormElement() {} }
                ${decls(aj, 'pulling', 'picked')}
                ${declSrc(aj, 'AnalysisPage')}
                new AnalysisPage().init();`, c);
            if (leave) vm.runInContext('pageGen++', c);   // teardown() on a route change
            for (const f of timers) f();
        } catch (e) { err = String(e.message || e); }
        return err || n.applyGame;
    };
    ok('ANALYSIS-RARE-2: leaving within the 300 ms runs no applyGame (it started a hidden shogi/xiangqi search)', run(true) === 0, run(true));
    ok('...staying, the delayed applyGame still runs once', run(false) === 1, run(false));
}
// ---- audit 3.1.343 SHOT-ANALYSIS-17 / ANALYSIS-VIS-6: Space on a focused button presses the button ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const played = [];
    const c = vm.createContext({$: () => ({}), largeGame: () => false, cursor: 3, go() {}, topEngineUci: () => 'e2e4',
                                playUci: (u) => played.push(u)});
    vm.runInContext(declSrc(aj, 'onKey'), c);
    // a stand-in for Element.closest over a tag name
    const target = (tagName) => ({tagName, closest: (sel) => (sel.split(',').map(x => x.trim().toLowerCase()).includes(tagName.toLowerCase()) ? {} : null)});
    const press = (tagName) => { const ev = {key: ' ', code: 'Space', target: target(tagName), prevented: false, preventDefault() { this.prevented = true; }};
        c.onKey(ev); return ev.prevented; };
    const onButton = press('BUTTON'), onLink = press('A');
    ok('SHOT-ANALYSIS-17: Space on a focused button or link plays nothing and leaves the press to the control',
       played.length === 0 && !onButton && !onLink, [played, onButton, onLink]);
    const onBody = press('BODY');
    ok('...Space on the page itself still plays the engine\'s top move', played.join() === 'e2e4' && onBody, [played, onBody]);
}
// ---- audit 3.1.343 ANALYSIS-RARE-4: one native-host probe per engine for all four engine selects ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    // a select whose innerHTML becomes option objects, as the DOM's does
    const mkSel = (id) => {
        const s = {id, options: [], value: ''};
        Object.defineProperty(s, 'innerHTML', {set(h) { s.options = [...h.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map(m => ({value: m[1], text: m[2], disabled: false})); }});
        return s;
    };
    const els = {};
    const probes = [];
    const c = vm.createContext({esc: String, cfg: () => '', humanLabel: (k) => k, bandSteps: () => [],
        $: (id) => els[id] || (els[id] = mkSel(id)),
        ENGINES: [{id: 'sf-wasm', label: 'SF', kind: 'wasm'}, {id: 'sf-native', label: 'SF n', kind: 'native'},
                  {id: 'fairy-native', label: 'Fairy n', kind: 'native'}, {id: 'rodent-native', label: 'Rodent n', kind: 'native'}],
        // the first probe of each engine answers late and "absent" for Rodent, a later one would say "present"
        nativeHostAvailable: (id) => { probes.push(id); return Promise.resolve(!(id === 'rodent-native' && probes.filter(x => x === id).length === 1)); }});
    let err = null;
    try {
        vm.runInContext(decls(aj, 'tr', 'AN_VARIANTS', 'variantName', 'fillEngineSelect', 'fillSelects'), c);
        vm.runInContext('fillSelects()', c);
        for (let k = 0; k < 10; k++) await null;
    } catch (e) { err = String(e.message || e); }
    ok('ANALYSIS-RARE-4: one probe per native engine for the whole page, not one per select (12 host launches at once)',
       !err && probes.length === 3 && new Set(probes).size === 3, err || probes);
    const verdicts = ['an_engine_select', 'an_engine2_select', 'an_match_a', 'an_match_b']
        .map(id => (els[id]?.options || []).filter(o => o.disabled).map(o => o.value).join());
    ok('...and all four selects show the same verdict', !err && verdicts.every(v => v === 'rodent-native'), verdicts);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-RARE-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 SHOT-ANALYSIS-3 + ANALYSIS-VIS-11: the load, tablebase, book and match words are translated, and a failed load's line opens with a capital ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    // a stub that marks every looked-up word, so an English literal shows up as unmarked
    const MARK = {t: (k) => `<<${k}>>`};
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const els = {};
    c.box = {value: ''}; c.st = []; c.els = els; c.esc = String;
    let res = {};
    try {
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0, match = null, armedDrop = null;
            const anVariant = () => 'chess'; const $ = (id) => (id === 'an_pgn' ? box : els[id] || (els[id] = {id, innerHTML: '', querySelectorAll: () => [], classList: {toggle() {}}}));
            function status(t, k, id) { st.push([t, k || null, id || 'an_status']); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() {}
            function setCfg() {} function onVariantChange() {} const PGN_VARIANTS = {};
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess', 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras', 'tbLabel', 'lineRow', 'POCKET_GLYPHS', 'pocketHtml')}
            ${decls(aj, 'MATCH_MAX_PLIES', 'matchScore', 'matchPgn', 'MATCH_REASONS', 'matchReasonText', 'matchStatus', 'matchEvent', 'renderMatch')}`, c);
        const load = (text) => { c.st.length = 0; c.box.value = text; vm.runInContext('treeRoot = null; loadFromInput()', c); return c.st[0]; };
        c.MephistoI18n = MARK;
        res.marked = ['1. e4 e5 2. Nf3 Nc6 3. Bb5 a6', '1. e4', '[Event "x"]\n\n*', '8/8/8 w - - 0 1', '8/8/8/8/8/8/8/8 w - - 0 1', '1. e4 e5 2. Nf9']
            .map(t => load(t)?.[0]);
        res.tb = [{category: 'win', dtm: 9}, {category: 'maybe-loss'}, {category: 'syzygy-win', dtz: 3}, {category: 'draw'}]
            .map(tb => vm.runInContext(`tbLabel(${JSON.stringify(tb)})`, c));
        res.titles = vm.runInContext(`lineRow(0, '#000', 'e4', '', '+0.3', 50, 'e2e4') + pocketHtml('w', 'n', true) + pocketHtml('b', 'q', false)`, c);
        const g = (round, white, result, reason, extra = {}) => ({round, white, startFen: new c.Chess().fen(), sans: ['e4', 'e5'], result, reason, ...extra});
        vm.runInContext(`match = ${JSON.stringify({running: false, stopped: true, names: {A: 'SF', B: 'Fairy'}, variant: 'chess', budget: {kind: 'depth', value: 8},
            games: [g(1, 'A', '1/2-1/2', 'move cap (200 moves)'), g(2, 'B', '0-1', 'Fairy gave no legal move (e1e9)', {noMove: {engine: 'Fairy', uci: 'e1e9'}}),
                    g(3, 'A', '1-0', 'checkmate'), g(4, 'B', '*', 'stopped')]})}; match.standardFen = match.games[0].startFen; renderMatch();`, c);
        res.table = els.an_match_games_out?.innerHTML || '';
        res.score = c.st.find(x => x[2] === 'an_match_status')?.[0];
        res.pgn = vm.runInContext('matchPgn(match.games[0], match.names, matchEvent(match), match.variant, match.standardFen)', c);
        // with no locale (English defaults) a failed load still opens like the lines around it
        c.MephistoI18n = undefined;
        res.english = ['hello there', '8/8/8 w - - 0 1', '8/8/8/8/8/8/8/8 w - - 0 1', '8/8/8/8/8/8/8/PK4k1 w - - 0 1',
                       '4k3/8/8/8/8/8/8/4R1K1 w - - 0 1', '1. e4 e5 2. Nf9'].map(t => load(t));
    } catch (e) { res = {err: String(e.stack || e)}; }
    ok('SHOT-ANALYSIS-3: every load line is a looked-up word (loaded, one move, no game, not a FEN, no king, illegal move)',
       JSON.stringify(res.marked) === JSON.stringify(['<<an.loaded_moves>>', '<<an.loaded_one>>', '<<an.err_no_game>>', '<<an.err_not_fen>>',
                                                      '<<an.err_kings>>', '<<an.err_illegal_move>>']), res.err || res.marked);
    ok('SHOT-ANALYSIS-3: ...the tablebase line reuses the panel\'s translated verdicts, and the two it lacks have their own keys',
       JSON.stringify(res.tb) === JSON.stringify(['<<panel.tb.mate>>', '<<an.tb_maybe_loss>>', '<<panel.tb.win_dtz>>', '<<panel.tb.draw>>']), res.tb);
    ok('SHOT-ANALYSIS-3: ...the line rows\' and pockets\' hover titles are looked up',
       /title="<<an\.click_to_play>>"/.test(res.titles) && /title="<<an\.pocket_drop>>"/.test(res.titles) && /title="<<an\.pocket_theirs>>"/.test(res.titles)
       && !/Click to play|Held by|empty square/.test(res.titles), res.titles);
    ok('SHOT-ANALYSIS-3: ...the match table\'s headers, reasons, Load button and score line are looked up',
       !/>(White|Black|Result|Reason|Moves|Load)</.test(res.table) && /<<color\.white>>/.test(res.table) && /<<an\.match_result>>/.test(res.table)
       && /<<an\.mr_cap>>/.test(res.table) && /<<an\.mr_no_move>>/.test(res.table) && /<<an\.mr_checkmate>>/.test(res.table)
       && /<<an\.mr_stopped>>/.test(res.table) && /<<an\.load_btn>>/.test(res.table) && /<<an\.mr_stopped>>/.test(res.score || ''), res.table || res.err);
    ok('SHOT-ANALYSIS-3: ...while the PGN a game exports keeps its English reason',
       /\{move cap \(200 moves\)\} 1\/2-1\/2$/.test(res.pgn || ''), res.pgn);
    ok('ANALYSIS-VIS-11: a failed load\'s line opens with a capital letter, like "Position loaded."',
       Array.isArray(res.english) && res.english.every(x => x?.[1] === 'err' && /^[A-Z]/.test(x[0]))
       && /^The side not to move is in check/.test(res.english[4]?.[0]) && /^Illegal move in the PGN: Nf9$/.test(res.english[5]?.[0]), res.english);
    // the arrow buttons and the eval bar have hover titles too
    const titled = ['an_first', 'an_prev', 'an_next', 'an_last', 'an_lg_prev', 'an_lg_next'].map(id => new RegExp(`id="${id}"[^>]*data-i18n-title="(an\\.[\\w]+)"`).exec(ah)?.[1]);
    const evalTitle = /class="an-bar an-bar-eval"[^>]*data-i18n-title="(an\.[\w]+)"/.exec(ah)?.[1];
    const locDir = ROOT + '/src/i18n/locales/';
    const en = JSON.parse(fs.readFileSync(locDir + 'en.json', 'utf8'));
    const missing = [];
    for (const f of fs.readdirSync(locDir).filter(f => f.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(locDir + f, 'utf8'));
        for (const k of [...titled, evalTitle]) if (!k || !j[k] || (f !== 'en.json' && j[k] === en[k])) missing.push(`${f}:${k}`);
    }
    ok('SHOT-ANALYSIS-3: ...the move arrows and the eval bar carry data-i18n-title, translated in all 14 locales',
       titled.every(Boolean) && evalTitle && !missing.length, [titled, evalTitle, missing.slice(0, 8)]);
}
// ---- audit 3.1.343 SHOT-ANALYSIS-24: Start position and an empty Load bring the idle hint back, not a blank line ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    const st = {textContent: 'Loaded 12 moves.', className: 'an-status'};
    c.box = {value: ''}; c.st = st; c.went = [];
    let err = null;
    try {
        vm.runInContext(`let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => 'chess'; const $ = (id) => (id === 'an_pgn' ? box : id === 'an_status' ? st : null);
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go(i) { went.push(i); }
            ${decls(aj, 'tr', 'newChess', 'mkNode', 'status', 'loadStart', 'variantTag', 'loadFromInput')}`, c);
        vm.runInContext('loadStart()', c);
    } catch (e) { err = String(e.message || e); }
    const idle = /id="an_status"[^>]*data-i18n="an\.idle">([^<]+)</.exec(ah)?.[1];
    ok('SHOT-ANALYSIS-24: Start position puts the page\'s idle hint back on the status line',
       !err && idle && st.textContent === idle && st.className === 'an-status' && c.went.join() === '0', err || [st.textContent, idle]);
    st.textContent = 'Each side needs exactly one king.'; st.className = 'an-status an-err';
    if (!err) vm.runInContext('loadFromInput()', c);
    ok('...and so does Load with an empty box, clearing an old error', st.textContent === idle && st.className === 'an-status', [st.textContent, st.className]);
    // init() goes through loadStart too, so the first visit shows the same hint (MephistoI18n.apply re-sets it)
    ok('...the page opens through loadStart, so the first visit starts on the hint', /\n\s+loadStart\(\);\n\s+watchBoardSize\(\);/.test(aj));
}
// ---- audit 3.1.343 ANALYSIS-RARE-9: a [Variant]-tagged game that fails to load leaves the page's variant (and engine) alone ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    c.box = {value: ''}; c.st = []; c.conf = {an_variant: 'chess'}; c.switches = []; c.went = 0;
    let res = {};
    try {
        // onVariantChange is stood in by what it does here: the engine swap (recorded, with the tree it
        // would analyse) and re-entering loadFromInput under the new rules
        vm.runInContext(`const Core = self.MephistoReviewCore; let nodeSeq = 0, treeRoot = null, treeNode = null, cursor = 0;
            const anVariant = () => conf.an_variant; const $ = (id) => (id === 'an_pgn' ? box : null); function status(t, k) { st.push([t, k]); }
            const evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), bandCache = new Map();
            function relinkLine() {} function buildBoard() {} function renderMoves() {} function renderPockets() {} function go() { went++; }
            function setCfg(k, v) { conf[k] = v; } function onVariantChange() { switches.push([conf.an_variant, treeRoot]); loadFromInput(); }
            ${declSrc(aj, 'PGN_VARIANTS')}
            ${decls(aj, 'threeCheckCounts', 'liftHoldings', 'newChess', 'mkNode')}
            ${decls(aj, 'tr', 'variantName', 'engineLabel', 'setPick')}
            ${decls(aj, 'variantTag', 'loadFromInput', 'checkStartPos', 'uciOfMove', 'playDrop', 'nodeExtras')}`, c);
        const load = (text) => { c.st.length = 0; c.box.value = text; vm.runInContext('loadFromInput()', c); return vm.runInContext('treeRoot', c); };
        const std = load('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6');
        const went = c.went;
        const bad = load('[Variant "Atomic"]\n\n1. e4 e5 2. Nf3 Qz9 *');
        res.bad = {kept: bad === std, variant: c.conf.an_variant, switches: c.switches.length, said: c.st[c.st.length - 1], went: c.went - went};
        const badZh = load('[Variant "Crazyhouse"]\n\n1. e4 d5 2. exd5 Q@a1 *');
        res.badZh = {kept: badZh === std, variant: c.conf.an_variant, switches: c.switches.length, said: c.st[c.st.length - 1]};
        // a good tagged game still switches, once, and loads under its rules
        const good = load('[Variant "Atomic"]\n\n1. e4 d5 2. exd5 *');
        res.good = {variant: c.conf.an_variant, switches: c.switches.length, said: c.st[c.st.length - 1], plies: good?.children[0]?.children[0]?.children[0] ? 3 : 0,
                    fresh: good !== std};
    } catch (e) { res = {err: String(e.stack || e)}; }
    ok('ANALYSIS-RARE-9: an Atomic-tagged game with an illegal move keeps the standard game, the variant and the engine, and says why',
       res.bad?.kept === true && res.bad.variant === 'chess' && res.bad.switches === 0 && res.bad.went === 0
       && JSON.stringify(res.bad.said) === JSON.stringify(['Illegal move in the PGN: Qz9', 'err']), res.err || res.bad);
    ok('...a Crazyhouse-tagged game with an illegal drop as well',
       res.badZh?.kept === true && res.badZh.variant === 'chess' && res.badZh.switches === 0 && res.badZh.said?.[1] === 'err', res.badZh);
    ok('...while a tagged game that replays still switches the page once and loads under its rules',
       res.good?.variant === 'atomic' && res.good.switches === 1 && res.good.fresh && res.good.plies === 3
       && res.good.said?.[0] === 'Loaded 2 moves.' && res.good.said?.[1] !== 'err', res.good);
}
// ---- audit 3.1.343 ANALYSIS-RARE-5: Copy FEN / Copy PGN / Export lock while a match owns the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ids = ['an_copy_fen', 'an_copy_pgn', 'an_export'];
    const els = {};
    for (const id of ['an_match_run', 'an_match_stop', ...ids]) els[id] = {id, disabled: false, closest: () => null};
    const c = vm.createContext({$: id => els[id] || null, match: {running: true}});
    vm.runInContext(declSrc(aj, 'syncMatchUi'), c);
    c.syncMatchUi();
    const during = ids.map(id => els[id].disabled);
    c.match = {running: false};
    c.syncMatchUi();
    const after = ids.map(id => els[id].disabled);
    ok('ANALYSIS-RARE-5: a running match disables Copy FEN, Copy PGN and Export, and its end re-enables them',
       during.every(Boolean) && after.every(d => !d), {during, after});
    // exportPosition itself refuses mid-match, before it builds anything
    let touched = false;
    const c2 = vm.createContext({positions: [{fen: '8/8/8/8/8/8/8/K6k w - - 0 1'}], cursor: 0, match: {running: true},
        AN_EXPORT_CSS: [], AN_EXPORT_RESET: '', inlineText: async () => '', bandsFor: () => null, status() {},
        tr: (k, d) => d, document: {querySelector() { touched = true; return null; }, createElement() { touched = true; throw new Error('built'); }}});
    (async () => {
        vm.runInContext(declSrc(aj, 'exportPosition'), c2);
        await vm.runInContext('exportPosition(null)', c2);
        ok('...and exportPosition builds nothing while a match runs', !touched, touched);
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-RARE-5 exportPosition check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 ANALYSIS-VIS-12 / SHOT-ANALYSIS-25: the exported position drops the dead nav and the move list, and speaks the page's language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const removed = [];
    let html = '';
    const wrap = {innerHTML: '', querySelectorAll(sel) {
        if (sel === 'img[src]') return [];
        return sel.split(',').map(s => ({remove() { removed.push(s.trim()); }, removeAttribute() {}}));
    }};
    const c = vm.createContext({
        positions: [{fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'}], cursor: 0, match: null,
        AN_EXPORT_CSS: [], AN_EXPORT_RESET: '', inlineText: async () => '', status() {}, inlineImage: async () => null,
        bandsFor: () => ({steps: [1500], series: [{san: 'e5', ys: [0.4]}]}), cfg: () => 'maia3', humanLabel: () => 'Maia 3',
        pgnText: () => '1. e4', fullFen: (p) => p.fen,
        esc: (s) => String(s ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
        // a German page: every string comes back as its key, so English left in the file shows up
        MephistoI18n: {lang: 'de', t: (k) => `[${k}]`, num: (x, d) => Number(x).toFixed(d)},   // the table's percentages (VIS-FORMATS)
        $: (id) => id === 'an_bands_wrap' ? {outerHTML: '<div id="an_bands_wrap"></div>'} : null,
        document: {querySelector: () => ({outerHTML: '<div class="an-boardrow"></div>', classList: {contains: () => false}}),
                   createElement: (t) => t === 'div' ? wrap : {click() {}}},
        Blob: function (parts) { html = parts.join(''); }, URL: {createObjectURL: () => 'blob:x', revokeObjectURL() {}},
        setTimeout: () => 0,
    });
    vm.runInContext(`const tr = (key, dflt, vars) => MephistoI18n.t(key, dflt, vars);\n`
        + decls(aj, 'numText', 'exportBandTable', 'exportPosition'), c);
    {
        // numText: the page's language when MephistoI18n is loaded, plain toFixed when it is not (the logic tests)
        const n1 = vm.runInContext(decls(aj, 'numText') + '\nnumText(41.25, 1)', vm.createContext({}));
        const n2 = vm.runInContext(decls(aj, 'numText') + '\nnumText(41.25, 1)', vm.createContext({MephistoI18n: {num: (x, d) => x.toFixed(d).replace('.', ',')}}));
        ok('numText: without MephistoI18n a decimal is toFixed, with it the page\'s language', n1 === '41.3' && n2 === '41,3', [n1, n2]);
    }
    (async () => {
        await vm.runInContext('exportPosition(null)', c);
        ok('SHOT-ANALYSIS-25: the export drops the nav buttons and the move list, which do nothing in a file with no scripts',
           removed.includes('.an-nav') && removed.includes('.an-movescell'), removed);
        const english = ['>Position<', '>Moves<', 'How often each move', 'Human model:', 'Written by', '<th>Rating</th>', 'lang="en"']
            .filter(s => html.includes(s));
        ok('ANALYSIS-VIS-12: a German export has no English headings, table header or footer, and says lang="de"',
           html && english.length === 0 && html.includes('lang="de"') && html.includes('[an.export_h_bands]')
           && html.includes('[an.export_footer]') && html.includes('[an.lg_moves]'), english.length ? english : html.slice(0, 200));
        const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
        const missing = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).flatMap(f => {
            const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
            return ['an.export_h_position', 'an.export_h_bands', 'an.export_human_note', 'an.export_footer']
                .filter(k => !d[k] || (f !== 'en.json' && d[k] === en[k] && !(f === 'fr.json' && k === 'an.export_h_position'))).map(k => `${f}:${k}`);
        });
        // French "Position" is the same word as the English one
        ok('...every locale translates the four export strings', missing.length === 0, missing);
        ok('...and the note keeps its {model} slot in every locale', fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'))
            .every(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['an.export_human_note']?.includes('{model}')));
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-VIS-12 export check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 SHOT-ANALYSIS-15 / VIS-FORMATS-10: one translated node readout, scaled k/M/B, for the analysis metas and Settings ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const c = vm.createContext({});
    let got = {}, err = '';
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        const I = c.MephistoI18n;
        const counts = [950, 91000, 999960, 4210000, 245123000, 1e9];
        got.en = counts.map(n => I.nodes(n));
        I.setStrings('de', JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8')));
        got.de = counts.map(n => I.nodes(n));
    } catch (e) { err = String(e.stack || e); }
    ok('SHOT-ANALYSIS-15: a long search reads 245M nodes, not 245123k; 999,960 is 1.0M, never 1000k',
       !err && JSON.stringify(got.en) === JSON.stringify(['950 nodes', '91k nodes', '1.0M nodes', '4.2M nodes', '245M nodes', '1.0B nodes']), err || got.en);
    ok('VIS-FORMATS-10: in German the units, the word and the decimal mark are German',
       JSON.stringify(got.de) === JSON.stringify(['950 Knoten', '91 Tsd. Knoten', '1,0 Mio. Knoten', '4,2 Mio. Knoten', '245 Mio. Knoten', '1,0 Mrd. Knoten']), got.de);
    // every reader goes through it: the two analysis metas and the Settings Analysis Limit
    ok('...the analysis meta, the large board meta and the Settings readout all use it, none builds its own "k"',
       /nodesText\(res\.nodes\)/.test(aj) && !/nodes \/ 1000\)\.toFixed/.test(aj + gj) && /return MephistoI18n\.nodes\(v\);/.test(gj));
}
// ---- audit 3.1.343 ANALYSIS-VIS-15: a loaded book's size is grouped in the page's language ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const said = [];
    const c = vm.createContext({console, Intl, $: () => null, cfg: () => false, anVariant: () => 'chess', status: (t) => said.push(t),
        positions: [], cursor: 0, Core: {clamp: (x) => x, parsePgn: () => []}});
    vm.runInContext('var bookMoves = null; const lookupPolyglot = () => [];\n' + decls(an, 'tr', 'countText', 'onBookFile', 'keyOf', 'setLineRows', 'renderBook'), c);
    // 12,345 distinct (made-up but distinct) position keys
    const book = {};
    for (let i = 0; i < 12345; i++) book[`8/8/8/8/8/8/8/${i} w - - 0 1`] = ['e2e4'];
    await c.onBookFile({target: {files: [{name: 'big.json', text: async () => JSON.stringify(book)}], value: 'x'}});
    ok('ANALYSIS-VIS-15: a 12345-position book reads "12,345 positions" in English, not "12345"', /big\.json, 12,345 positions/.test(said[0] || ''), said[0]);
    c.MephistoI18n = {lang: 'de', t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => String(v[x]))};
    ok('ANALYSIS-VIS-15: ...and the grouping follows the page language, not the browser (German 12.345)',
       vm.runInContext('countText(12345)', c) === '12.345', vm.runInContext('countText(12345)', c));
})().catch(e => { fails++; console.log('FAIL ANALYSIS-VIS-15 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 ANALYSIS-VIS-18: Compare nets names the nets as the Human model select does ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const i = aj.indexOf('async function compareNets()'), j = aj.indexOf('function renderCmp(', i);
    const els = {an_cmp_out: {innerHTML: '', classList: {remove() {}}}, an_cmp_meta: {textContent: ''}, an_cmp: {disabled: false}};
    const c = vm.createContext({els, cols: null});
    // the select's labels: the real engines.js declarations, the same ones the Human model select calls
    vm.runInContext(`${decls(ej, 'HUMAN_LABELS', 'humanLabel')}
        let pageGen = 0; var positions = [{ply: 4, fen: 'f4', turn: 'w'}], cursor = 0; const $ = (id) => els[id];
        ${declSrc(aj, 'CMP_NETS')}
        const CFG = {an_band: '1500'}; const MAIA2_FIRST_PLY = 10;
        const anVariant = () => 'chess', cfg = () => '1500', nearestMaia1Band = (b) => b, ratingFor = (k, b) => b, fenPly = () => 4, engineOpts = () => ({});
        const makeEngine = () => ({start: async () => {}, dispose() {}, analyse: async () => ({lines: [{pv: ['e2e4'], prob: 0.5}]})});
        function renderCmp(pos, got) { cols = got; }
        ${decls(aj, 'tr')}
        ${aj.slice(i, j)}`, c);
    await vm.runInContext('compareNets()', c);
    const labels = (c.cols || []).map(x => x.label);
    ok('ANALYSIS-VIS-18: the Compare nets headers read Maia 1 / Maia 2 / Maia 3 like the select, never Maia-1',
       JSON.stringify(labels) === JSON.stringify(['Maia 1', 'Maia 2 (Maia 3 in the opening)', 'Maia 3', 'Elite Leela']), labels);
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'))
        .filter(f => /Maia-3/.test(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['an.cmp_maia3_opening'] || 'Maia-3'));
    ok('ANALYSIS-VIS-18: ...and every locale\'s opening suffix spells it Maia 3', bad.length === 0, bad);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-VIS-18 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 ANALYSIS-VIS-16: a Compare nets table never stands for a position it was not computed for ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(aj, head);
    const cls = new Set();
    const els = {an_cmp_out: {innerHTML: '', classList: {remove: (k) => cls.delete(k), toggle: (k, on) => (on ? cls.add(k) : cls.delete(k))}},
                 an_cmp_meta: {textContent: ''}, an_cmp: {disabled: false}};
    const c = vm.createContext({els, step: null});
    vm.runInContext(`let pageGen = 0, match = null, board = {position() {}}; var positions = [], cursor = 0; const $ = (id) => els[id] || null;
        const CMP_NETS = [{id: 'maia3', label: 'Maia 3'}]; const CFG = {an_band: '1500'}; const MAIA2_FIRST_PLY = 0;
        const anVariant = () => 'chess', cfg = () => '', nearestMaia1Band = (b) => b, ratingFor = (k, b) => b, fenPly = () => 9, engineOpts = () => ({});
        const makeEngine = () => ({start: async () => {}, dispose() {}, analyse: async () => { if (step) step(); return {lines: [{pv: ['e2e4'], prob: 0.5}]}; }});
        const esc = String, sanOf = (f, u) => u, largeGame = () => false, evalCache = new Map(), evalCache2 = new Map(), humanCache = new Map(), humanCacheKey = (f) => f;
        function buildBoard() {} function renderExtras() {} function renderEval() {} function renderEngineLines() {} function renderHumanLines() {}
        function renderArrows() {} function renderBook() {} function highlightMove() {}
        ${decls(aj, 'tr', 'numText')}
        ${fn('let cmpNode')}
        ${fn('async function compareNets()')}
        ${fn('function renderCmp(')}
        function renderRing() {}
        ${fn('function render()')}`, c);
    vm.runInContext(`positions = Array.from({length: 12}, (_, k) => ({ply: k, fen: 'f' + k, turn: 'w'})); cursor = 5;`, c);
    await vm.runInContext('compareNets()', c);
    const drawn = /an-cmp-table/.test(els.an_cmp_out.innerHTML);
    vm.runInContext('cursor = 8; render();', c);
    const away = cls.has('an-cmp-stale');
    vm.runInContext('cursor = 5; render();', c);
    const back = cls.has('an-cmp-stale');
    ok('ANALYSIS-VIS-16: a table drawn at ply 5 fades when the board steps to ply 8, and is live again back at ply 5',
       drawn && away && !back, {drawn, away, back});
    // the run at ply 8 is discarded because the user steps on during the load: the ply 5 table must not stay up under it
    vm.runInContext('cursor = 8; render();', c);
    c.step = () => vm.runInContext('cursor = 9;', c);
    const runP = vm.runInContext('compareNets()', c);
    const fadedDuringLoad = cls.has('an-cmp-stale');
    await runP;
    ok('ANALYSIS-VIS-16: ...a new run clears the fade with the old table', !fadedDuringLoad, [...cls]);
    ok('ANALYSIS-VIS-16: ...a run discarded because the board moved on leaves no older table under its meta',
       els.an_cmp_out.innerHTML === '' && /discarded/.test(els.an_cmp_meta.textContent), {out: els.an_cmp_out.innerHTML, meta: els.an_cmp_meta.textContent});
    vm.runInContext('render();', c);
    ok('ANALYSIS-VIS-16: ...and with no table, nothing is marked stale', !cls.has('an-cmp-stale'), [...cls]);
})().catch(e => { fails++; console.log('FAIL ANALYSIS-VIS-16 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 ANALYSIS-RARE-10: an armed pocket piece does not hijack a piece's click-click move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const fn = (head) => declOf(aj, head);
    // a 400px board, white at the bottom: square (file f, rank r) is at x = 25 + 50f, y = 25 + 50(8 - r)
    const listeners = {};
    const host = {querySelector: () => null, getBoundingClientRect: () => ({left: 0, top: 0, width: 400, height: 400}),
                  addEventListener: (type, f, capture) => { listeners[type] = {f, capture}; }};
    const at = (sq) => ({clientX: 25 + 50 * (sq.charCodeAt(0) - 97), clientY: 25 + 50 * (8 - Number(sq[1])), stopPropagation() {}});
    const played = [];
    const c = vm.createContext({host, played, occupied: new Set(['c1', 'e1', 'e8'])});
    vm.runInContext(`var flipped = false, positions = [{fen: 'zh'}], cursor = 0; const anVariant = () => 'crazyhouse';
        const newChess = () => ({get: (sq) => occupied.has(sq) ? {type: 'b'} : null});
        function playMove(from, to, promo, drop) { played.push(drop ? drop + '@' + to : from + to); return true; }
        function renderPockets() {}
        ${fn('let armedDrop')}
        ${fn('function armDrop(')}
        ${fn('function wireDropClicks(')}
        wireDropClicks(host);`, c);
    const press = (sq) => { listeners.pointerdown?.f(at(sq)); listeners.click?.f(at(sq)); };
    // arm the pocket knight, change your mind: click the c1 bishop, then its target g5
    vm.runInContext('armedDrop = null; armDrop("n")', c);   // armDrop toggles: start disarmed
    press('c1'); press('g5');
    ok('ANALYSIS-RARE-10: knight armed, then the bishop clicked and g5 clicked: no knight is dropped on g5',
       !c.played.includes('n@g5') && vm.runInContext('armedDrop', c) === null, {played: c.played, armed: vm.runInContext('armedDrop', c)});
    // a drag from the bishop ends with a click on the empty target: also no drop
    c.played.length = 0;
    vm.runInContext('armedDrop = null; armDrop("n")', c);   // armDrop toggles: start disarmed
    listeners.pointerdown?.f(at('c1')); listeners.click?.f(at('f4'));
    ok('ANALYSIS-RARE-10: ...a drag off a piece that ends on an empty square drops nothing either', c.played.length === 0, c.played);
    // control: armed, a click straight on an empty square still drops
    c.played.length = 0;
    vm.runInContext('armedDrop = null; armDrop("n")', c);   // armDrop toggles: start disarmed
    press('f3');
    ok('ANALYSIS-RARE-10: ...an armed knight clicked straight onto an empty square still drops (N@f3)',
       JSON.stringify(c.played) === '["n@f3"]', c.played);
    ok('ANALYSIS-RARE-10: ...both listeners run in the capture phase, ahead of the board\'s own', listeners.pointerdown?.capture === true && listeners.click?.capture === true);
}
// ---- a pocket piece dropped by a click is not picked up again by that same click (the real board and handler) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(x) { this.children.push(x); return x; }, addEventListener(t, f) { this.on[t] = f; }, remove() {}});
    const host = el('div'); host.clientWidth = 400;
    host.querySelector = () => null; host.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 400});
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    Object.defineProperty(host, 'firstChild', {get() { return host.children[0]; }});
    const c = vm.createContext({console, Math, host, requestAnimationFrame() {}, window: {addEventListener() {}, removeEventListener() {}},
        document: {createElement: el, body: el('body')}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8'), c);
    vm.runInContext(`let nodeSeq = 0, treeNode = null, positions = [], cursor = 0, match = null, flipped = false, board = null;
        const anVariant = () => 'crazyhouse'; function renderMoves() {} function renderPockets() {}
        let playing = '';
        ${decls(aj, 'newChess', 'mkNode', 'relinkLine', 'uciOfMove', 'playDrop', 'nodeExtras', 'playMove', 'legalTargets', 'armedDrop', 'armDrop', 'wireDropClicks')}
        function go() { board.position(positions[cursor].fen); }
        wireDropClicks(host);
        board = self.MephistoBoard(host, {position: 'start', onMove: playMove, legalTargets});
        treeNode = mkNode(newChess().fen(), 'w', null, null, null, {holdings: {w: 'n', b: ''}}); relinkLine(); go();`, c);
    // a click as the browser runs it: the target is fixed at the press, the host's capture listener comes first
    const click = (sq) => {
        const f = 'abcdefgh'.indexOf(sq[0]), row = 8 - +sq[1], target = host.children[0].children[row].children[f];
        let stopped = false;
        const ev = {clientX: 25 + 50 * f, clientY: 25 + 50 * row, stopPropagation() { stopped = true; }};
        host.on.click(ev);
        if (!stopped) target.on.click(ev);
    };
    vm.runInContext(`armDrop('n')`, c);
    click('f3');
    const line = () => vm.runInContext(`positions.map(n => n.san).filter(Boolean).join(' ')`, c);
    const dropped = line();
    click('e7'); click('e5');
    ok('after N@f3 the next two clicks play Black\'s e5 (the first one only let go of the dropped knight)',
       dropped === 'N@f3' && line() === 'N@f3 e5', [dropped, line()]);
}
// ---- SHOT-ANALYSIS-14: mid-match the columns, the rating chart and the WDL line stop describing the analysis position ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const cls = new Set();
    const els = {'an-board': {classList: {toggle: (k, on) => (on ? cls.add(k) : cls.delete(k))}}};
    const el = (id) => (els[id] = els[id] || {id, innerHTML: '', textContent: '', value: '', dataset: {}});
    const STALE = '<div class="an-lrow" data-uci="e2e4">e4</div>';
    for (const id of ['an_engine_lines', 'an_engine2_lines', 'an_human_lines']) el(id).innerHTML = STALE;
    el('an_engine_meta').textContent = 'depth 22 · done'; el('an_engine2_meta').textContent = 'depth 18 · done';
    el('an_wdl_line').innerHTML = '<span>White 40.0%</span>';
    el('an_match_games').value = '1';
    let seen = null, after = null;
    const c = vm.createContext({console, Promise, String, Math, Error, location: {hash: '#analysis'},
        $: (id) => els[id] || null, esc: String, anVariant: () => 'chess', matchRefusal: () => '', ENGINES: [],
        AN_DEPTH_MAX: 40, MATCH_MAX_MS: 60000, MATCH_HASH: 16, Core: {clamp: (v, a, b) => Math.max(a, Math.min(b, v))},
        Chess: class { fen() { return 'START'; } }, positions: [{fen: 'ANALYSIS'}], cursor: 0, board: null,
        engineLabel: (x) => x, syncMatchUi() {}, renderMatch() {}, matchStatus() {}, status() {}, stopSearch: () => Promise.resolve(),
        makeEngine: () => ({start: async () => {}, send() {}, isready: async () => {}, dispose() {}}),
        snap: () => ({lines: ['an_engine_lines', 'an_engine2_lines', 'an_human_lines'].map(id => els[id].innerHTML),
                      meta: els.an_engine_meta.textContent + '|' + els.an_engine2_meta.textContent, wdl: els.an_wdl_line.innerHTML, matching: cls.has('an-matching')}),
        go() { after = c.snap(); }});
    let calls = 0;
    c.matchOutcome = () => (calls++ === 0 ? null : (seen = c.snap(), {result: '1/2-1/2', reason: 'stopped'}));
    vm.runInContext('let match = null, analyseChain = Promise.resolve();\n' + decls(aj, 'tr', 'setMeta')
        + (aj.includes('function matchColumns(') ? declSrc(aj, 'matchColumns') + '\n' : '') + 'function renderRing() {}\n' + declSrc(aj, 'newChess') + '\n' + declSrc(aj, 'runMatch'), c);
    await vm.runInContext('runMatch()', c);
    ok('SHOT-ANALYSIS-14: mid-match every line column says the match is running, no stale playable row',
       !!seen && seen.lines.every(h => /engine match running/.test(h) && !/data-uci/.test(h)), seen);
    ok('SHOT-ANALYSIS-14: ...the old "depth 22 · done" metas and the WDL line are cleared', !!seen && seen.meta === '|' && seen.wdl === '', seen);
    ok('SHOT-ANALYSIS-14: ...the board section carries .an-matching while it plays, and drops it before go(cursor) redraws',
       !!seen && seen.matching && !!after && !after.matching, {seen, after});
    ok('SHOT-ANALYSIS-14: ...and .an-matching hides the rating chart, the book moves and the opening/tablebase names',
       /\.an-matching #an_bands_wrap, \.an-matching #an_book_wrap, \.an-matching \.an-extras \{ display: none !important; \}/.test(css));
})().catch(e => { fails++; console.log('FAIL SHOT-ANALYSIS-14 checks threw: ' + (e && e.stack || e)); });
// ---- ANALYSIS-RARE-12: a finished variant game fills the eval bar for its winner instead of a blank 50/50 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console, variant: 'chess'}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess;', c);
    const els = {an_evalfill: {style: {}}, an_evallabel: {textContent: '', classList: {toggle() {}}}};
    Object.assign(c, {$: id => els[id] || null, esc: String, cfg: () => 0, anVariant: () => c.variant,
        Core: {MATE_CP: 100000, isMateScore: cp => Math.abs(cp) > 90000, clamp: (v, a, b) => Math.max(a, Math.min(b, v))}});
    vm.runInContext(decls(an, 'tr', 'newChess', 'playDrop', 'legalHere')
        + decls(an, 'numText', 'GAME_OVER_BY_RULES', 'HILL', 'ALL_SQUARES', 'variantEnd', 'gameOverAt', 'evalBarText', 'renderEval'), c);
    // the engine's answer at a finished position: a done search with no line (its pv-less mate 0 is dropped)
    const bar = (variant, fen, turn, extra = {}) => {
        c.variant = variant; els.an_evalfill.style.height = ''; els.an_evallabel.textContent = '';
        c.renderEval({fen, turn, ...extra}, {lines: [], done: true});
        return [els.an_evalfill.style.height, els.an_evallabel.textContent];
    };
    const filled = (r, h) => r[0] === h && r[1] !== '';
    const koth = bar('kingofthehill', 'rnbq1bnr/pppppppp/8/8/4k3/8/PPPPPPPP/RNBQKBNR w KQ - 0 5', 'w');
    ok('ANALYSIS-RARE-12: King of the Hill, Black\'s king on e4: the bar fills to Black, with a number', filled(koth, '0%'), koth);
    const atomic = bar('atomic', 'rnbqkbnr/pppp1ppp/8/8/8/8/PPPP1PPP/RNBQ1BNR w kq - 0 4', 'w');
    ok('ANALYSIS-RARE-12: ...Atomic, White\'s king exploded: the same', filled(atomic, '0%'), atomic);
    const third = bar('3check', 'rnbqkbnr/ppp2ppp/8/1B1pp3/4P3/8/PPPP1PPP/RNBQK1NR b KQkq - 1 3', 'b', {checksLeft: {w: 0, b: 3}});
    ok('ANALYSIS-RARE-12: ...Three-check, White\'s third check (not a mate): the bar fills to White', filled(third, '100%'), third);
    const rkB = bar('racingkings', '6k1/8/8/8/8/8/K7/8 w - - 0 20', 'w');
    const rkW = bar('racingkings', 'K7/8/8/8/8/6k1/8/8 b - - 0 20', 'b');
    const rkOpen = bar('racingkings', 'K7/6k1/8/8/8/8/8/8 b - - 0 20', 'b');
    const rkDraw = bar('racingkings', 'K5k1/8/8/8/8/8/8/8 w - - 0 21', 'w');
    ok('ANALYSIS-RARE-12: ...Racing Kings: Black home first wins, White home with Black unable to follow wins',
       filled(rkB, '0%') && filled(rkW, '100%'), {rkB, rkW});
    ok('ANALYSIS-RARE-12: ...while Black can still follow it is not over, and both home is a scored draw',
       rkOpen[0] === '50%' && rkOpen[1] === '' && rkDraw[0] === '50%' && rkDraw[1] !== '', {rkOpen, rkDraw});
    const fool = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
    const zhMate = bar('crazyhouse', fool, 'w', {holdings: {w: '', b: ''}});
    const zhBlock = bar('crazyhouse', fool, 'w', {holdings: {w: 'n', b: ''}});
    ok('ANALYSIS-RARE-12: ...Crazyhouse mate with an empty pocket fills to Black; a knight in hand blocks on g3, so not over',
       filled(zhMate, '0%') && zhBlock[0] === '50%' && zhBlock[1] === '', {zhMate, zhBlock});
    const anti = bar('antichess', '8/8/8/8/8/8/8/7q w - - 0 1', 'w');
    const horde = bar('horde', 'rnbqkbnr/pppppppp/8/8/8/8/8/8 w kq - 0 1', 'w');
    ok('ANALYSIS-RARE-12: ...Antichess out of pieces wins, Horde wiped out loses', filled(anti, '100%') && filled(horde, '0%'), {anti, horde});
    const live = bar('kingofthehill', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'b');
    ok('ANALYSIS-RARE-12: ...a running King of the Hill game is not over', live[0] === '50%' && live[1] === '', live);
}
// ---- SHOT-ANALYSIS-7 / VIS-FORMATS-6 / ANALYSIS-VIS-3: the eval bar never reads "-0.0" or "M0", and writes mates as the rows do ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess;', c);
    const top = new Set();
    const els = {an_evalfill: {style: {}}, an_evallabel: {textContent: '', classList: {toggle: (k, on) => (on ? top.add(k) : top.delete(k))}}};
    Object.assign(c, {$: id => els[id] || null, esc: String, cfg: () => 0, anVariant: () => 'chess',
        Core: {MATE_CP: 100000, isMateScore: cp => Math.abs(cp) > 90000, clamp: (v, a, b) => Math.max(a, Math.min(b, v))}});
    vm.runInContext(decls(an, 'tr', 'newChess', 'playDrop', 'legalHere')
        + decls(an, 'GAME_OVER_BY_RULES', 'HILL', 'ALL_SQUARES', 'variantEnd', 'kingCanExplode', 'gameOverAt')
        + (an.includes('function evalBarText(') ? declSrc(an, 'evalBarText') + '\n' : '') + declSrc(an, 'renderEval'), c);
    const START = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', turn: 'w'};
    const bar = (cp, pos = START) => {
        c.renderEval(pos, cp === undefined ? {lines: [], done: true} : {lines: [{cp, pv: ['e2e4']}]});
        return [els.an_evallabel.textContent, top.has('an-num-top')];
    };
    const small = [-1, -3, -4, -5].map(cp => bar(cp));
    ok('SHOT-ANALYSIS-7 / VIS-FORMATS-6: -0.01..-0.05 read "0.0" at the bottom, never "-0.0" on Black\'s side',
       small.every(([t, onTop]) => t === '0.0' && !onTop), small);
    const real = [bar(-6), bar(44), bar(-123)];
    ok('...a real score keeps its sign and side: -0.1 on top, 0.4 and -1.2 as before',
       JSON.stringify(real) === JSON.stringify([['-0.1', true], ['0.4', false], ['-1.2', true]]), real);
    const mates = [bar(100000 - 3), bar(-(100000 - 2))];
    ok('ANALYSIS-VIS-3: a mate on the bar is "#3" / "#-2", as the engine rows write it, not "M3"',
       JSON.stringify(mates) === JSON.stringify([['#3', false], ['#-2', true]]), mates);
    const fool = bar(undefined, {fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', turn: 'w'});
    ok('ANALYSIS-VIS-3: ...and a checkmate already on the board reads its result (0-1), not "-M0"', fool[0] === '0-1', fool);
    // Atomic: chess.js lists no capture beside the enemy king, which answers any check
    c.anVariant = () => 'atomic';
    const atomic = (fen) => c.gameOverAt({fen, turn: fen.split(' ')[1]});
    ok('Atomic: a mate and a stalemate are said', atomic('R6k/6pp/8/8/8/8/8/4K3 b - - 0 1')?.word === 'Checkmate' && atomic('7k/5Q2/8/8/8/8/8/4K3 b - - 0 1')?.cp === 0,
       [atomic('R6k/6pp/8/8/8/8/8/4K3 b - - 0 1'), atomic('7k/5Q2/8/8/8/8/8/4K3 b - - 0 1')]);
    // the rook on f3 takes f2 and White's king is gone; with the pawn on e2 it cannot reach it; the king itself may not take
    ok('...a mate that a capture beside the other king answers is none', atomic('R5rk/5Npp/8/8/8/8/5P2/4Kr2 b - - 0 1') === null
       && atomic('R6k/5Npp/8/8/8/8/3P4/2K5 b - - 0 1')?.word === 'Checkmate', [atomic('R5rk/5Npp/8/8/8/8/5P2/4Kr2 b - - 0 1'), atomic('R6k/5Npp/8/8/8/8/3P4/2K5 b - - 0 1')]);
}
// ---- SHOT-ANALYSIS-8 / VIS-FORMATS-11: the analysis rows, the match and the large board write a score as Game Review does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const lb = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8');
    const MATE = 100000;
    const Core = {MATE_CP: MATE, isMateScore: cp => Math.abs(cp) > 90000};
    const run = (src) => { const c = {Core}; vm.createContext(c); vm.runInContext(src, c); return c; };
    const A = run(decls(an, 'scoreText', 'fmtCp')), R = run(declSrc(rv, 'scoreText'));
    const cps = [44, -44, 0, -1, 123, -151, MATE - 3, -(MATE - 3), MATE - 1];
    const a = cps.map(cp => A.scoreText(cp)), r = cps.map(cp => R.scoreText(cp));
    ok('VIS-FORMATS-11: the analysis rows write every score exactly as Game Review\'s scoreText ("+0.44", "#-3")',
       JSON.stringify(a) === JSON.stringify(r) && a[0] === '+0.44' && a[7] === '#-3', {a, r});
    ok('VIS-FORMATS-11: ...and the engine match status (fmtCp) the same way', cps.every((cp, i) => A.fmtCp(cp) === a[i]), cps.map(cp => A.fmtCp(cp)));
    // the large board's row value, run from its source: the mate distance comes from l.mate there
    const expr = lb.match(/const val = (Core\.isMateScore\(l\.cp\)[\s\S]*?);\n/)?.[1];
    const L = expr && run(`function val(l) { return ${expr}; }`);
    const lg = L ? [{cp: 44}, {cp: -151}, {cp: 0}, {cp: MATE - 3, mate: 3}, {cp: -(MATE - 3), mate: -3}].map(l => L.val(l)) : null;
    ok('VIS-FORMATS-11: ...and the shogi/xiangqi rows too ("+0.44", "-1.51", "+0.00", "#3", "#-3")',
       JSON.stringify(lg) === JSON.stringify(['+0.44', '-1.51', '+0.00', '#3', '#-3']), lg);
}
// ---- SHOT-ANALYSIS-18 / ANALYSIS-VIS-7: every line and move cell is a keyboard button, and a redraw keeps its focus ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    const doc = {activeElement: null};
    class El {
        constructor(data) { this.dataset = data; this.ls = {}; }
        addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); }
        focus() { doc.activeElement = this; }
        key(k) { let prevented = false; for (const f of this.ls.keydown || []) f({key: k, preventDefault() { prevented = true; }}); return prevented; }
    }
    // a host whose innerHTML turns each data-uci / data-node into a fresh element, as the browser does
    const host = (attr) => ({
        kids: [],
        set innerHTML(h) { this.html = h; if (this.kids.includes(doc.activeElement)) doc.activeElement = null;
            this.kids = [...h.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map(m => new El({[attr === 'data-uci' ? 'uci' : 'node']: m[1]})); },
        get innerHTML() { return this.html; },
        querySelectorAll() { return this.kids; },
        querySelector(sel) { const id = sel.match(/"(\d+)"/)?.[1]; return this.kids.find(k => k.dataset.node === id) || null; },
        contains(e) { return this.kids.includes(e); },
    });
    const played = [], went = [];
    const c = {document: doc, esc: String, tr: (k, d, v) => d.replace('{move}', v?.move ?? ''), playUci: (u) => played.push(u)};
    vm.createContext(c);
    vm.runInContext(decls(an, 'lineRow', 'wireLineClicks', 'setLineRows'), c);
    const row = c.lineRow(1, '#000', 'Nf3', '', '+0.44', 50, 'g1f3');
    ok('SHOT-ANALYSIS-18: an engine, human or book line is a focusable button', /role="button"/.test(row) && /tabindex="0"/.test(row), row);
    const lines = host('data-uci');
    c.setLineRows(lines, ['e2e4', 'g1f3', 'd2d4'].map((u, i) => c.lineRow(i, '#000', u, '', '', 50, u)).join(''));
    const enter = lines.kids[1].key('Enter'), space = lines.kids[2].key(' '), other = lines.kids[0].key('a');
    ok('SHOT-ANALYSIS-18: Enter or Space on line 2 or 3 plays it (and does not scroll); other keys do nothing',
       JSON.stringify(played) === JSON.stringify(['g1f3', 'd2d4']) && enter && space && !other, {played, enter, space, other});
    lines.kids[1].focus();
    c.setLineRows(lines, ['c2c4', 'b1c3', 'e2e4'].map((u, i) => c.lineRow(i, '#000', u, '', '', 50, u)).join(''));
    ok('SHOT-ANALYSIS-18: a search redraw keeps the focus on line 2, not dropped to the page', doc.activeElement === lines.kids[1], doc.activeElement?.dataset);
    c.setLineRows(lines, c.lineRow(0, '#000', 'e4', '', '', 50, 'e2e4'));
    ok('SHOT-ANALYSIS-18: ...and on the last line when the redraw has fewer', doc.activeElement === lines.kids[0], doc.activeElement?.dataset);

    // the move list: mainline and variation cells, through the real renderMoves
    const core = {console: {log() {}}, URLSearchParams}; core.self = core; vm.createContext(core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), core);
    const root = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', parent: null, children: []};
    let n = root, id = 0;
    for (const san of ['e4', 'e5', 'Nf3']) { const k = {san, id: ++id, parent: n, children: []}; n.children.push(k); n = k; }
    root.children[0].children.push({san: 'c5', id: 99, parent: root.children[0], children: []});
    const moves = host('data-node');
    const m = {Core: core.MephistoReviewCore, treeRoot: root, nodeIndex: new Map(), $: () => moves, esc: s => s, document: doc};
    m.goNode = (node) => { went.push(node?.san); vm.runInContext('renderMoves()', m); };
    vm.createContext(m);
    vm.runInContext(decls(an, 'CELL_KEYS', 'moveNumberOf', 'varLineHtml', 'renderMoves') + 'renderMoves();', m);
    const cells = (moves.innerHTML.match(/<span class="an-mcell[^>]*data-node[^>]*>/g) || []);
    ok('SHOT-ANALYSIS-18: every move and variation cell is a focusable button',
       cells.length === 4 && cells.every(t => /role="button"/.test(t) && /tabindex="0"/.test(t)), cells);
    const alt = moves.kids.find(k => k.dataset.node === '99');
    alt.focus();
    const pressed = alt.key('Enter');
    ok('SHOT-ANALYSIS-18: Enter on a variation cell jumps there, and the redrawn list keeps the focus on that cell',
       went.join() === 'c5' && pressed && doc.activeElement?.dataset.node === '99' && moves.kids.includes(doc.activeElement), {went, focus: doc.activeElement?.dataset});
    ok('ANALYSIS-VIS-7: a placeholder row or "play a move" cell gets no pointer and no hover',
       /\.an-lrow:not\(\[data-uci\]\):not\(\[data-move\]\)\s*\{\s*cursor:\s*default/.test(css)
       && /\.an-lrow:not\(\[data-uci\]\):not\(\[data-move\]\):hover\s*\{\s*background:\s*none/.test(css)
       && /\.an-mcell:not\(\[data-node\]\)\s*\{\s*cursor:\s*default/.test(css) && /\.an-mcell:not\(\[data-node\]\):hover\s*\{\s*background:\s*none/.test(css));
    ok('SHOT-ANALYSIS-18: a focused line or move cell shows a focus ring', /\.an-lrow:focus-visible,\s*\n?\s*\.an-mcell:focus-visible\s*\{[^}]*outline:\s*2px/.test(css));
}
// ---- SHOT-ANALYSIS-18 / ANALYSIS-VIS-7 (review): the shogi/xiangqi line rows are keyboard buttons too ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/pages/analysis/large-board.js', 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '');
    // renderLines alone, against a host whose innerHTML turns each data-move into a fresh element, as the browser does
    const doc = {activeElement: null};
    const mk = (move) => ({dataset: {move}, focus() { doc.activeElement = this; }});
    const host = {kids: [],
        set innerHTML(h) { this.html = h; if (this.kids.includes(doc.activeElement)) doc.activeElement = null;
            this.kids = [...h.matchAll(/data-move="([^"]*)"/g)].map(m => mk(m[1])); },
        get innerHTML() { return this.html; },
        querySelectorAll() { return this.kids; }, contains(e) { return this.kids.includes(e); }};
    const r = {document: doc, $: (id) => (id === 'an_lg_lines' ? host : null), lastLines: [], game: null, t: (k, d) => d,
               esc: String, self: {MephistoReviewCore: {isMateScore: () => false}}};
    vm.createContext(r);
    vm.runInContext(declSrc(src, 'renderLines') + ';this.set = (l) => { lastLines = l; };', r);
    const line = (m) => ({pv: [m], cp: 20});
    r.set(['h3e3', 'b3e3', 'g4g5'].map(line)); r.renderLines({depth: 9});
    ok('SHOT-ANALYSIS-18 (review): a large-board line row is a focusable button',
       /<div class="an-lrow[^"]*" data-move="b3e3" role="button" tabindex="0">/.test(host.innerHTML), host.innerHTML.slice(0, 120));
    host.kids[1].focus();
    r.set(['c4c5', 'b3e3', 'h3e3'].map(line)); r.renderLines({depth: 10});
    ok('SHOT-ANALYSIS-18 (review): ...and a search redraw keeps the focus on line 2', doc.activeElement === host.kids[1], doc.activeElement?.dataset);
    // Enter or Space through the REAL wiring, against a stub Fairy whose perft lists the rows' moves
    const X0 = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
    const els = {};
    const el = (id) => els[id] || (els[id] = {id, h: {}, value: '', textContent: '', innerHTML: '', className: '', dataset: {},
        classList: {toggle() {}}, setAttribute() {}, addEventListener(t, f) { (this.h[t] = this.h[t] || []).push(f); },
        fire(t, ev) { for (const f of this.h[t] || []) f(ev || {}); }});
    const queue = [];
    class Eng {
        constructor() { this.listeners = []; }
        async start() {}
        dispose() {}
        emit(lines) { for (const l of lines) for (const f of this.listeners.slice()) f({kind: 'line', line: l}); }
        once(pred) { return new Promise((res) => { const f = (m) => { if (pred(m)) { this.listeners.splice(this.listeners.indexOf(f), 1); res(m); } }; this.listeners.push(f); }); }
        send(c) {
            if (c === 'd') queue.push(() => this.emit(['Fen: ' + X0, 'Checkers: ']));
            if (c === 'go perft 1') queue.push(() => this.emit(['h3e3: 1', 'b3e3: 1', 'Nodes searched: 2']));
        }
        startInfinite() { return {stop: async () => {}}; }
    }
    const ctx = vm.createContext({document: {getElementById: el, activeElement: null}, window: {confirm: () => false}, setTimeout, clearTimeout, console});
    ctx.self = ctx;
    ctx.MephistoEngines = {WasmEngine: Eng};
    ctx.MephistoReviewCore = {isMateScore: () => false};
    const tick = () => new Promise(res => setTimeout(res, 0));
    const settle = async () => { for (let idle = 0, i = 0; idle < 5 && i < 500; i++) { await tick(); if (queue.length) { queue.shift()(); idle = 0; } else idle++; } };
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), ctx);
        vm.runInContext(src + '\n;this.L = {showLargeGame};', ctx);
        ctx.L.showLargeGame('xiangqi', () => ({multipv: 2, threads: 1, hash: 16, depth: 0, secs: 0})); await settle();
        const press = (key, move) => { let prevented = false;
            el('an_lg_lines').fire('keydown', {key, preventDefault() { prevented = true; },
                target: {closest: (s) => (s === '[data-move]' ? {dataset: {move}} : null)}}); return prevented; };
        const other = press('a', 'b3e3');
        const before = el('an_lg_moves').innerHTML;
        const enter = press('Enter', 'b3e3'); await settle();
        const played = el('an_lg_moves').innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        ok('SHOT-ANALYSIS-18 (review): Enter on a large-board line plays it (and does not scroll); other keys do nothing',
           !other && before === '' && enter && /b3e3/.test(played), {other, before, enter, played});
    } catch (e) { fails++; console.log('FAIL SHOT-ANALYSIS-18 (review): the large-board harness threw ' + (e && e.stack || e)); }
})();
// ---- SHOT-ANALYSIS-18 (review): the "Moves by rating" readout is reachable from the keyboard ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    const node = () => ({ls: {}, style: {}, attrs: {}, innerHTML: '', classList: {on: false, add() { this.on = true; }, remove() { this.on = false; }},
        addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); },
        fire(t, ev) { for (const f of this.ls[t] || []) f(ev); }, setAttribute(k, v) { this.attrs[k] = v; }});
    const svg = node(), tip = node(), hit = node(), cursor = node(), line = node();
    svg.viewBox = {baseVal: {width: 400, height: 200}};
    svg.getBoundingClientRect = () => ({left: 0, width: 400});
    cursor.querySelector = () => line;
    const host = {querySelector: (s) => ({'.an-band-svg': svg, '.an-band-tip': tip, '.an-hit': hit, '.an-band-cursor': cursor})[s]};
    const c = {Core: {clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))}, esc: String};
    vm.createContext(c);
    vm.runInContext(decls(an, 'numText', 'bandX', 'wireBandsHover'), c);
    const steps = [1100, 1500, 1900];
    c.wireBandsHover(host, steps, [{cls: 'a', san: 'e4', ys: [0.1, 0.2, 0.3]}], {X0: 0, X1: 400, Y0: 0, Y1: 200});
    const key = (k) => { const e = {key: k, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }};
        svg.fire('keydown', e); return e; };
    const band = () => tip.innerHTML.match(/<h6>(\d+)<\/h6>/)?.[1];
    svg.fire('focus', {});
    const onFocus = [tip.classList.on, band()];
    const right = key('ArrowRight'), atRight = band();
    key('End'); const atEnd = band();
    key('ArrowRight'); const pastEnd = band();
    key('Home'); const atHome = band();
    const other = key('a');
    ok('SHOT-ANALYSIS-18 (review): Tab onto the chart shows the readout at the first band; the arrows, Home and End step it (clamped)',
       onFocus[0] && onFocus[1] === '1100' && atRight === '1500' && atEnd === '1900' && pastEnd === '1900' && atHome === '1100' && /20\.0%|10\.0%/.test(tip.innerHTML),
       {onFocus, atRight, atEnd, pastEnd, atHome});
    ok('SHOT-ANALYSIS-18 (review): ...the chart keeps its arrow presses from stepping the game, and lets other keys through',
       right.prevented && right.stopped && !other.prevented && !other.stopped, {right, other});
    svg.fire('blur', {});
    ok('SHOT-ANALYSIS-18 (review): ...and leaving it hides the readout', !tip.classList.on && cursor.style.display === 'none');
    const chart = an.match(/return `<svg class="an-band-svg"[^>]*>/)?.[0] || '';
    ok('SHOT-ANALYSIS-18 (review): the chart is a Tab stop with a focus ring, its readout is announced, and the export drops the Tab stop',
       /tabindex="0"/.test(chart) && /<div class="an-band-tip" aria-live="polite">/.test(an)
       && /\.an-band-svg:focus-visible\s*\{[^}]*outline:\s*2px/.test(css)
       && /querySelectorAll\('\.an-band-svg'\)\.forEach\(el => el\.removeAttribute\('tabindex'\)\)/.test(an), chart);
}
// ---- SHOT-ANALYSIS-28 / ANALYSIS-VIS-1: an engine line's bar is the MOVER's win chance, so line 1 is the longest ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess; var Core = self.MephistoClassify;', c);
    Object.assign(c, {esc: String, cfg: () => 4, anVariant: () => 'chess', sanOf: (f, u) => u, pvText: () => '', emptyColumnWord: () => ''});
    vm.runInContext(decls(an, 'tr', 'newChess') + decls(an, 'RANK_COLOURS', 'lineRow', 'legalHere', 'scoreText', 'engineRowsHtml', 'RANK_COLOURS_B'), c);
    const bars = (pos, lines) => [...c.engineRowsHtml(pos, {lines}, false).matchAll(/<i style="width:([\d.]+)%"><\/i>/g)].map(m => +m[1]);
    // after 1.e4, Black's lines best first: White-relative cp RISES down the list
    const afterE4 = {fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', turn: 'b'};
    const b = bars(afterE4, [{cp: 20, pv: ['c7c5']}, {cp: 35, pv: ['e7e5']}, {cp: 60, pv: ['g8f6']}, {cp: 120, pv: ['a7a5']}]);
    ok('SHOT-ANALYSIS-28: with Black to move the bars shrink down the list (line 1 longest) and sit under 50%',
       b.length === 4 && b[0] > b[1] && b[1] > b[2] && b[2] > b[3] && b[0] < 50, b);
    const start = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', turn: 'w'};
    const w = bars(start, [{cp: 40, pv: ['e2e4']}, {cp: 30, pv: ['d2d4']}, {cp: -10, pv: ['a2a3']}]);
    ok('SHOT-ANALYSIS-28: ...and with White to move they still shrink down the list',
       w.length === 3 && w[0] > w[1] && w[1] > w[2] && w[0] > 50, w);
    const m = bars(afterE4, [{cp: -(100000 - 3), pv: ['e7e5']}]);   // a Black mate in 3, White-relative
    ok('SHOT-ANALYSIS-28: a mate for Black fills Black\'s bar', m[0] === 100, m);
}
// ---- ANALYSIS-VIS-19: with a second engine on, column 1 names its engine as column 2 does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const store = {an_engine: 'stockfish-18-nnue', an_engine2: ''};
    const els = {an_engine_title: {textContent: 'Engine moves'}, an_engine2_title: {textContent: ''}, an_engine_lines: {}, an_engine2_lines: {}};
    const c = vm.createContext({$: id => els[id] || null, cfg: k => store[k], anVariant: () => 'chess', setLineRows() {}, engineRowsHtml: () => '',
        ENGINES: [{id: 'stockfish-18-nnue', label: 'Stockfish 18 NNUE (WASM)'}, {id: 'stockfish-11-hce', label: 'Stockfish 11 HCE (WASM)'}]});
    vm.runInContext(decls(an, 'tr', 'engineLabel', 'engineFor', 'renderEngineLines'), c);
    const pos = {fen: '', turn: 'w'};
    c.renderEngineLines(pos, null);
    const off = els.an_engine_title.textContent;
    store.an_engine2 = 'stockfish-11-hce';
    c.renderEngineLines(pos, null); c.renderEngineLines(pos, null, true);
    const on = [els.an_engine_title.textContent, els.an_engine2_title.textContent];
    store.an_engine2 = '';
    c.renderEngineLines(pos, null);
    ok('ANALYSIS-VIS-19: one engine keeps "Engine moves"; with two, each column is titled with its engine; turning the second off restores it',
       off === 'Engine moves' && on[0] === 'Stockfish 18 NNUE (WASM)' && on[1] === 'Stockfish 11 HCE (WASM)' && els.an_engine_title.textContent === 'Engine moves', {off, on});
    ok('ANALYSIS-VIS-19: the column-1 title carries no data-i18n, so the page\'s i18n pass after init() cannot write "Engine moves" back over the engine name',
       /<span id="an_engine_title">Engine moves<\/span>/.test(html) && !/data-i18n="an\.engine_moves"/.test(html));
}
// ---- ANALYSIS-VIS-9: the crazyhouse "no pieces in hand" line goes through the page's language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const host = () => ({innerHTML: '', classList: {toggle() {}}, querySelectorAll: () => []});
    const els = {an_pocket_top: host(), an_pocket_bottom: host()};
    const c = vm.createContext({$: id => els[id] || null, anVariant: () => 'crazyhouse', esc: String, flipped: false, armedDrop: null,
        positions: [{fen: '', turn: 'w', holdings: {w: '', b: ''}}], cursor: 0, pocketHtml: () => '', armDrop() {},
        MephistoI18n: {t: (k, d) => de[k] ?? d}});
    vm.runInContext(decls(an, 'tr', 'renderPockets'), c);
    c.renderPockets();
    ok('ANALYSIS-VIS-9: an empty crazyhouse pocket reads in the page\'s language, not hard-coded English',
       de['an.pocket_empty'] && els.an_pocket_top.innerHTML.includes(de['an.pocket_empty']) && !/no pieces in hand/.test(els.an_pocket_bottom.innerHTML),
       [els.an_pocket_top.innerHTML]);
}
// ---- SHOT-ANALYSIS-9: the human arrow lies under the engine arrows, and an arrow on another's line is moved aside ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var Chess = self.Chess || Chess;', c);
    const svg = {innerHTML: '', style: {}};
    Object.assign(c, {$: id => (id === 'an_arrows' ? svg : null), cfg: () => 4, anVariant: () => 'chess', flipped: false,
        Core: {clamp: (v, a, b) => Math.max(a, Math.min(b, v))}});
    vm.runInContext(decls(an, 'newChess', 'RANK_COLOURS', 'legalHere', 'renderArrows', 'ARROW_SHIFT', 'arrowShifts', 'rankBadge', 'arrow'), c);
    const start = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', turn: 'w'};
    const lines = ['e2e4', 'd2d4', 'g1f3', 'e2e3'].map(u => ({pv: [u]}));
    c.renderArrows(start, {lines}, [{uci: 'e2e4', prob: 0.65}]);
    const groups = svg.innerHTML.split('<g ').slice(1);
    const shaft = (g) => { const m = /<line x1="([-\d.]+)" y1="([-\d.]+)" x2="([-\d.]+)" y2="([-\d.]+)" stroke="([^"]+)" stroke-width="([\d.]+)"/.exec(g); return m && {x1: +m[1], x2: +m[3], colour: m[5], w: +m[6]}; };
    const s = groups.map(shaft);
    ok('SHOT-ANALYSIS-9: the human arrow is painted FIRST (under engine line 1), wider when it is the same move, and on the same line',
       s.length === 5 && s[0].colour === '#a8657f' && s[0].w > s[1].w && s[1].colour === '#3fa45b' && s[0].x1 === s[1].x1 && s[0].x2 === s[1].x2, s);
    ok('SHOT-ANALYSIS-9: e2-e3 (line 4) is moved off the e2-e4 shaft (line 1) and keeps its own badge',
       Math.abs(s[4].x1 - s[1].x1) >= 0.19 && /<text[^>]*>4<\/text>/.test(groups[4]), [s[1], s[4]]);
    const sh = c.arrowShifts(['a1a3', 'a1a5', 'a1a7', 'b1c3', 'a1e1', 'P@e4', 'd4d6', 'd4d2']);
    ok('SHOT-ANALYSIS-9: shifts alternate sides for each further arrow on one line; other lines, opposite directions and drops stay put',
       JSON.stringify(sh) === JSON.stringify([0, 0.2, -0.2, 0, 0, 0, 0, 0]), sh);
}
// ---- SHOT-ANALYSIS-10 / ANALYSIS-VIS-13: the moves-by-rating x-axis is spaced by rating, not by band index ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {Core: {clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))}, esc: String};
    vm.createContext(c);
    vm.runInContext(decls(an, 'tr', 'numText', 'BAND_PX_PER_UNIT', 'bandGeo', 'BAND_GLYPH', 'bandSanWidth', 'bandX', 'BAND_LABEL_GAP', 'bandsChart', 'wireBandsHover'), c);
    const steps = ['1100', '1200', '1300', '1400', '1500', '1600', '1700', '1800', '1900', '2200'];
    const geo = c.bandGeo(924);
    const ys = steps.map((b, i) => 0.1 + i * 0.05);
    const svg = c.bandsChart(steps, [{san: 'e4', cls: 'an-ser an-s0', colour: '#000', ys}], geo);
    const pts = (svg.match(/<polyline points="([^"]+)"/)?.[1] || '').trim().split(/\s+/).map(p => +p.split(',')[0]);
    const per100 = (geo.X1 - geo.X0) / 11;
    ok('SHOT-ANALYSIS-10: Maia 1\'s 1900 to 2200 step is three times as wide as a 100-point step, and 2200 ends at the plot edge',
       pts.length === 10 && Math.abs((pts[9] - pts[8]) - 3 * (pts[1] - pts[0])) < 1e-6 && Math.abs((pts[1] - pts[0]) - per100) < 1e-6
       && Math.abs(pts[0] - geo.X0) < 1e-6 && Math.abs(pts[9] - geo.X1) < 1e-6, pts);
    const even = c.bandX(['600', '700', '800', '900'], 0, 300);
    ok('SHOT-ANALYSIS-10: evenly spaced ratings (Maia 2/3) keep even spacing; non-numeric steps fall back to it',
       [0, 1, 2, 3].every(i => Math.abs(even(i) - i * 100) < 1e-9) && c.bandX(['a', 'b', 'c'], 0, 200)(1) === 100);
    // the hover picks the NEAREST band by its drawn x, not by an even slot width
    const node = () => ({ls: {}, style: {}, innerHTML: '', classList: {add() {}, remove() {}},
        addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); }, fire(t, ev) { for (const f of this.ls[t] || []) f(ev); }, setAttribute() {}});
    const s = node(), tip = node(), hit = node(), cursor = node(), line = node();
    s.viewBox = {baseVal: {width: geo.W, height: geo.H}};
    s.getBoundingClientRect = () => ({left: 0, width: geo.W});
    cursor.querySelector = () => line;
    const host = {querySelector: (q) => ({'.an-band-svg': s, '.an-band-tip': tip, '.an-hit': hit, '.an-band-cursor': cursor})[q]};
    c.wireBandsHover(host, steps, [{cls: 'a', san: 'e4', ys}], geo);
    const at = (x) => { hit.fire('mousemove', {clientX: x}); return tip.innerHTML.match(/<h6>(\d+)<\/h6>/)?.[1]; };
    const got = [at(pts[8] + 10), at(pts[9] - 10), at(pts[8] + (pts[9] - pts[8]) * 0.4), at(pts[3])];
    ok('SHOT-ANALYSIS-10: the hover readout names the band nearest the pointer on the rating-spaced axis',
       JSON.stringify(got) === JSON.stringify(['1900', '2200', '1900', '1400']), got);
}
// ---- SHOT-ANALYSIS-11 / ANALYSIS-VIS-14: the chart key steps by each SAN's width, and a long end label is not clipped ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = {Core: {clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v))}, esc: String};
    vm.createContext(c);
    vm.runInContext(decls(an, 'tr', 'BAND_PX_PER_UNIT', 'bandGeo', 'BAND_GLYPH', 'bandSanWidth', 'bandX', 'BAND_LABEL_GAP', 'bandsChart'), c);
    // widths measured in the rig's Chrome (system-ui, 9.5-unit semibold): the estimate must not come in under them
    const measured = {e4: 12.29, Nf3: 17.59, 'Bxf7+': 28.28, 'O-O-O': 32.1, Nbxd7: 30.52, 'exd8=Q': 37.51, 'Raxd1+': 34.91, 'Nbxd7+': 36.92, 'exd8=Q+': 43.9, 'Qxh7#': 30.65};
    ok('SHOT-ANALYSIS-11: the SAN width estimate is at or above every width measured in Chrome',
       Object.entries(measured).every(([s, w]) => c.bandSanWidth(s) >= w), Object.fromEntries(Object.keys(measured).map(s => [s, c.bandSanWidth(s)])));
    const steps = ['1100', '1500', '1900', '2200'];
    measured['exd8=N'] = 37.51 - 7.57 + 7.36;                                    // Q swapped for N
    const sets = [['e4', 'O-O-O', 'Nbxd7', 'exd8=Q', 'Raxd1+', 'Nbxd7+', 'Nf3', 'exd8=Q+'],
                  ['exd8=Q+', 'Raxd1+', 'O-O-O', 'Nbxd7+', 'Bxf7+', 'Nbxd7', 'exd8=N', 'Qxh7#']];
    for (const hw of [924, 0]) for (const sans of sets) {
        const series = sans.map((san, i) => ({san, cls: 'an-ser an-s' + i, colour: '#000', ys: steps.map(() => 0.9 - i * 0.11)}));
        const geo = c.bandGeo(hw, sans), svg = c.bandsChart(steps, series, geo);
        const key = [...svg.matchAll(new RegExp(`<text x="([-\\d.]+)" y="${geo.Y0 - 9}" font-size="([\\d.]+)"[^>]*>([^<]+)</text>`, 'g'))]
            .map(m => ({end: +m[1], fs: +m[2], san: m[3]}));
        const boxes = key.map(k => [k.end - measured[k.san] * k.fs / 9.5, k.end]);
        const apart = boxes.every((b, i) => i === 0 || b[0] - boxes[i - 1][1] >= 2);
        ok(`SHOT-ANALYSIS-11: at ${geo.W} units the key labels (measured widths) keep a gap and stay inside the box (${sans[0]}...)`,
           key.length === 8 && apart && boxes[0][0] >= 0 && boxes[7][1] <= geo.W && key.every(k => k.fs >= 7), {boxes, fs: key[0]?.fs});
        if (sans !== sets[0]) continue;
        const endLabels = [...svg.matchAll(new RegExp(`<text x="${geo.X1 + 5}" y="[\\d.]+"[^>]*>([^<]+)</text>`, 'g'))].map(m => m[1]);
        ok(`SHOT-ANALYSIS-11: at ${geo.W} units a labelled 'exd8=Q+' ends inside the box`,
           endLabels.includes('exd8=Q+') && geo.X1 + 5 + measured['exd8=Q+'] <= geo.W, {X1: geo.X1, W: geo.W, endLabels});
    }
    const short = c.bandsChart(steps, [{san: 'e4', ys: [1, 1, 1, 1]}, {san: 'Nf3', ys: [0, 0, 0, 0.1]}], c.bandGeo(924, ['e4', 'Nf3']));
    const shortKey = [...short.matchAll(/<text x="([-\d.]+)" y="17"[^>]*>([^<]+)<\/text>/g)].map(m => [m[2], +m[1]]);
    ok('SHOT-ANALYSIS-11: short SANs keep the 40-unit right margin and the 30-unit key step',
       c.bandGeo(924, ['e4', 'd4', 'Nf3']).X1 === 576 && c.bandGeo(924).X1 === 576
       && JSON.stringify(shortKey) === JSON.stringify([['e4', 546], ['Nf3', 576]]), shortKey);
}
// ---- audit 3.1.343 ANALYSIS-RARE-7: a ratings sweep whose net cannot load clears the old chart, no unhandled rejection ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const els = {an_bands_wrap: {style: {}}, an_bands: {innerHTML: '<svg>OLD CHART</svg>'}, an_bands_meta: {textContent: '600-2600'}};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [{fen: 'new', turn: 'w'}], bandCache: new Map(),
        lastBands: {pos: {fen: 'old'}}, prefetching: null, human: null, BAND_MULTIPV: 12, $: (id) => els[id] || null,
        cfg: (k) => (k === 'an_human' ? 'maia3' : 1500), anVariant: () => 'chess', largeGame: () => false,
        tr: (k, d) => d, bandSteps: () => [600, 700], bandKey: (f, k) => f + '|' + k, takesRating: () => true,
        ensureHuman: () => Promise.reject(new Error('maia3 weights missing')),
        makeEngine: () => ({start: () => Promise.reject(new Error('maia3 weights missing')), dispose() {}})});
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands', 'renderBands'), c);
    vm.runInContext('renderBands(positions[0])', c).then(() => {
        ok('ANALYSIS-RARE-7: a sweep whose net cannot load clears the previous position\'s chart and says not running',
           els.an_bands.innerHTML === '' && els.an_bands_meta.textContent === 'not running' && c.lastBands === null,
           [els.an_bands.innerHTML, els.an_bands_meta.textContent]);
    }, (e) => { fails++; console.log('FAIL ANALYSIS-RARE-7: renderBands rejected (unhandled at its callers): ' + (e && e.message || e)); });
}
// ---- audit 3.1.343 ANALYSIS-RARE-8: a Maia 1 band whose analyse fails still disposes its own net ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const made = [];
    const c = vm.createContext({Promise, Math, bandRun: 1, bandCache: new Map(), bandKey: (f, k) => f + k, cfg: () => 1500,
        bandSteps: () => [1100, 1200, 1300], takesRating: () => false, BAND_MULTIPV: 12, human: null,
        makeEngine: (kind, opts, id) => {
            const e = {id, disposed: 0, start: async () => {}, dispose() { this.disposed++; },
                       analyse: async () => { if (id.endsWith('1200')) throw new Error('silent 180 s'); return {lines: [{pv: ['e2e4'], prob: 1}]}; }};
            made.push(e); return e;
        }});
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands'), c);
    vm.runInContext('sweepBands({fen: "x", turn: "w"}, "maia", bandRun, null)', c).then(r => {
        ok('ANALYSIS-RARE-8: every Maia 1 band net is disposed, the one whose analyse failed too',
           made.length === 3 && made.every(e => e.disposed === 1) && r && r[1200].length === 0 && r[1300].length === 1,
           made.map(e => [e.id, e.disposed]));
    }).catch(e => { fails++; console.log('FAIL ANALYSIS-RARE-8 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 ANALYSIS-RARE-11: stepping onto the prefetched ply carries on with its sweep, not from band 1 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const pending = [], timers = [], meta = {textContent: ''};
    const els = {an_bands_wrap: {style: {}}, an_bands: {innerHTML: ''}, an_bands_meta: meta};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [{fen: 'p0', turn: 'w'}, {fen: 'p1', turn: 'b'}],
        bandCache: new Map(), lastBands: null, BAND_MULTIPV: 12, BAND_SHOW_MAX: 8, drawn: 0, $: (id) => els[id] || null,
        cfg: (k) => (k === 'an_human' ? 'maia3' : 1500), anVariant: () => 'chess', largeGame: () => false, tr: (k, d) => d,
        bandSteps: () => [600, 700, 800], bandKey: (f, k) => f + '|' + k, takesRating: () => true,
        bandSeries: () => [], drawBands: () => { c.drawn++; },
        setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {}});
    c.human = {passes: 0, send() {}, analyse() { c.human.passes++; return new Promise(r => pending.push(r)); }};
    c.ensureHuman = async () => c.human;
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands', 'prefetchTimer', 'prefetching', 'schedulePrefetch', 'renderBands'), c);
    (async () => {
        const settle = async () => { for (let i = 0; i < 30; i++) await null; };
        vm.runInContext('schedulePrefetch()', c);
        timers.shift()();                               // the 500 ms prefetch timer fires on p0: p1 starts sweeping
        await settle();
        const before = c.human.passes;                  // band 1 of p1 in flight
        c.cursor = 1;
        const shown = vm.runInContext('renderBands(positions[1])', c);
        await settle();
        const progress = meta.textContent;
        while (pending.length) { pending.shift()({lines: [{pv: ['e7e5'], prob: 1}]}); await settle(); }
        await shown;
        ok('ANALYSIS-RARE-11: the step onto the prefetched ply adopts its sweep (3 passes for 3 bands, drawn once)',
           before === 1 && c.human.passes === 3 && c.drawn === 1 && c.bandCache.has('p1|maia3'), [before, c.human.passes, c.drawn]);
        ok('...and the header picks up the prefetch\'s progress at once', progress === '1/3', progress);
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-RARE-11 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 ANALYSIS-VIS-4: the previous position's ratings chart is dimmed while the new sweep runs ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    const cls = new Set(), meta = {textContent: '600-2600'}, pending = [];
    const els = {an_bands_wrap: {style: {}}, an_bands: {innerHTML: '<svg>OLD</svg>', classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k)}},
                 an_bands_meta: meta};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [{fen: 'p0', turn: 'w'}], bandCache: new Map(), lastBands: null,
        prefetching: null, BAND_SHOW_MAX: 8, drawn: [], $: (id) => els[id] || null, cfg: (k) => (k === 'an_human' ? 'maia3' : 1500),
        anVariant: () => 'chess', largeGame: () => false, tr: (k, d) => d, bandSteps: () => [600, 700, 800], bandKey: (f, k) => f + '|' + k,
        bandSeries: () => [], schedulePrefetch() {}, queueSweep: (fn) => fn(),
        sweepBands: (pos, kind, run, onStep) => new Promise(r => pending.push(() => { c.bandCache.set(pos.fen + '|' + kind, {}); r({}); }))});
    c.drawBands = () => c.drawn.push(cls.has('an-bands-busy'));
    vm.runInContext(decls(an, 'renderBands'), c);
    (async () => {
        const shown = vm.runInContext('renderBands(positions[0])', c);
        await null;
        const during = [cls.has('an-bands-busy'), meta.textContent];
        pending.shift()(); await shown;
        ok('ANALYSIS-VIS-4: a cache miss marks the old chart busy at once and resets the counter',
           during[0] === true && during[1] === '0/3', during);
        ok('...and the new chart is drawn un-dimmed', JSON.stringify(c.drawn) === '[false]' && !cls.has('an-bands-busy'), c.drawn);
        await vm.runInContext('renderBands(positions[0])', c);
        ok('...a cached position never dims', JSON.stringify(c.drawn) === '[false,false]', c.drawn);
        ok('...and the busy chart is faded with its readout off',
           /\.an-bands-busy \.an-band-svg \{ opacity: \.3;/.test(css) && /\.an-bands-busy \.an-band-tip \{ visibility: hidden; \}/.test(css));
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-VIS-4 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 ANALYSIS-VIS-4 follow-up: a sweep that ends with no result un-dims and clears the chart ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const cls = new Set(['x']), meta = {textContent: '600-2600'};
    const els = {an_bands_wrap: {style: {}}, an_bands_meta: meta,
                 an_bands: {innerHTML: '<svg>OLD</svg>', classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k)}}};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [{fen: 'p0', turn: 'w'}], bandCache: new Map(),
        lastBands: {pos: {fen: 'old'}}, prefetching: null, BAND_MULTIPV: 12, BAND_SHOW_MAX: 8, $: (id) => els[id] || null,
        cfg: (k) => (k === 'an_human' ? 'maia3' : 1500), anVariant: () => 'chess', largeGame: () => false, tr: (k, d) => d,
        bandSteps: () => [600, 700, 800], bandKey: (f, k) => f + '|' + k, takesRating: () => true,
        bandSeries: () => [], drawBands() {}, schedulePrefetch() {}});
    // the borrowed human net is disposed (and not replaced) after the first band: the sweep ends with null
    c.human = {send() {}, analyse: async () => { c.human = null; return {lines: [{pv: ['e2e4'], prob: 1}]}; }};
    const h = c.human;
    c.ensureHuman = async () => h;
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands', 'renderBands'), c);
    vm.runInContext('renderBands(positions[0])', c).then(() => {
        ok('ANALYSIS-VIS-4: a sweep that ends with no result does not leave the old chart dimmed, readout off',
           !cls.has('an-bands-busy') && els.an_bands.innerHTML === '' && meta.textContent === 'not running' && c.lastBands === null,
           [[...cls], els.an_bands.innerHTML, meta.textContent]);
    }, (e) => { fails++; console.log('FAIL ANALYSIS-VIS-4 no-result check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 ANALYSIS-RARE-11 follow-up: an adopted prefetch whose net cannot load reports it, once ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const timers = [], fail = [], meta = {textContent: ''}, cls = new Set();
    const els = {an_bands_wrap: {style: {}}, an_bands_meta: meta,
                 an_bands: {innerHTML: '<svg>OLD</svg>', classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k)}}};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [{fen: 'p0', turn: 'w'}, {fen: 'p1', turn: 'b'}],
        bandCache: new Map(), lastBands: {pos: {fen: 'p0'}}, BAND_MULTIPV: 12, BAND_SHOW_MAX: 8, human: null, built: 0,
        $: (id) => els[id] || null, cfg: (k) => (k === 'an_human' ? 'maia3' : 1500), anVariant: () => 'chess', largeGame: () => false,
        tr: (k, d) => d, bandSteps: () => [600, 700, 800], bandKey: (f, k) => f + '|' + k, takesRating: () => true,
        bandSeries: () => [], drawBands() {}, ensureHuman: () => Promise.reject(new Error('maia3 weights missing')),
        setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {}});
    // the first load hangs until the test fails it; a second one (no adoption) fails at once, so nothing waits forever
    c.makeEngine = () => ++c.built === 1 ? {start: () => new Promise((res, rej) => fail.push(rej)), dispose() {}}
                                           : {start: () => Promise.reject(new Error('maia3 weights missing')), dispose() {}};
    vm.runInContext(decls(an, 'bandChain', 'queueSweep', 'sweepBands', 'prefetchTimer', 'prefetching', 'schedulePrefetch', 'renderBands'), c);
    (async () => {
        const settle = async () => { for (let i = 0; i < 30; i++) await null; };
        vm.runInContext('schedulePrefetch()', c);
        timers.shift()();                               // the prefetch of p1 starts loading its own net
        await settle();
        c.cursor = 1;
        const shown = vm.runInContext('renderBands(positions[1])', c);
        await settle();
        fail.shift()(new Error('maia3 weights missing'));
        await shown; await settle();
        ok('ANALYSIS-RARE-11: an adopted prefetch whose net cannot load clears the chart and says not running',
           els.an_bands.innerHTML === '' && meta.textContent === 'not running' && !cls.has('an-bands-busy') && c.lastBands === null,
           [els.an_bands.innerHTML, meta.textContent, [...cls]]);
        ok('...without a second load for the same position', c.built === 1 && fail.length === 0, [c.built, fail.length]);
    })().catch(e => { fails++; console.log('FAIL ANALYSIS-RARE-11 failed-prefetch check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 SHOT-ANALYSIS-23: a position with no human move (mate, stalemate, every band failed) says so, no bare grid ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const meta = {textContent: ''}, cls = new Set();
    const els = {an_bands_wrap: {style: {}}, an_bands_meta: meta,
                 an_bands: {innerHTML: '<svg>OLD</svg>', clientWidth: 600, classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k)}}};
    const pos = {fen: 'mated', turn: 'w'};
    const c = vm.createContext({Promise, Math, bandRun: 0, cursor: 0, positions: [pos], bandCache: new Map([['mated|maia3', {600: [], 700: []}]]),
        lastBands: null, prefetching: null, BAND_SHOW_MAX: 8, $: (id) => els[id] || null, esc: (s) => String(s),
        cfg: (k) => (k === 'an_human' ? 'maia3' : 1500), anVariant: () => 'chess', largeGame: () => false, tr: (k, d) => d,
        bandSteps: () => [600, 700], bandKey: (f, k) => f + '|' + k, bandSeries: () => [], schedulePrefetch() {},
        bandGeo: () => { throw new Error('an empty chart was laid out'); }});
    vm.runInContext(decls(an, 'drawBands', 'renderBands', 'bandsFor'), c);
    vm.runInContext('renderBands(positions[0])', c).then(() => {
        ok('SHOT-ANALYSIS-23: no move to chart shows a one-line note, not the empty grid and its rating range',
           els.an_bands.innerHTML === '<div class="an-note">No human moves to show here.</div>' && meta.textContent === '',
           [els.an_bands.innerHTML, meta.textContent]);
        ok('...and the export leaves the empty chart out', vm.runInContext('bandsFor(positions[0])', c) === null);
    }, (e) => { fails++; console.log('FAIL SHOT-ANALYSIS-23 check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.343 VIS-CSS-26: the empty move list's "play a move" is a muted full-row hint, not a monospace move cell ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8');
    const core = {console: {log() {}}, URLSearchParams};
    core.self = core;
    vm.createContext(core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), core);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), core);
    const el = {innerHTML: '', querySelectorAll: () => [], querySelector: () => null};
    const root = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', parent: null, children: [], id: 0};
    const m = vm.createContext({Core: core.MephistoReviewCore, treeRoot: root, nodeIndex: new Map(), $: () => el, esc: s => s, tr: (k, d) => d});
    vm.runInContext(decls(an, 'CELL_KEYS', 'moveNumberOf', 'varLineHtml', 'renderMoves') + 'renderMoves();', m);
    const rule = /\.an-mempty span \{([^}]*)\}/.exec(css)?.[1] || '';
    ok('VIS-CSS-26: the start position\'s move list holds one hint row and no move cell',
       el.innerHTML === '<div class="an-mrow an-mempty"><span>play a move</span></div>', el.innerHTML);
    ok('...spanning the whole row in the muted page font (no monospace)',
       /grid-column:\s*1 \/ -1/.test(rule) && /color:\s*var\(--mp-dim\)/.test(rule) && !/font-family/.test(rule), rule);
}
// ---- audit 3.1.343 SHOT-ANALYSIS-2 / ANALYSIS-VIS-5: highlighting the move scrolls the move list only, never the page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    // the list sits at page y 900-1300 (1px border); the page itself is scrolled to Setup
    const list = {scrollTop: 200, clientTop: 1, clientHeight: 398, getBoundingClientRect: () => ({top: 900, bottom: 1300})};
    let pageScrolls = 0, cellTop = 0;
    const cls = new Set();
    const cell = {classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k)}, closest: (q) => (q === '.an-moves' ? list : null),
                  getBoundingClientRect: () => ({top: cellTop, bottom: cellTop + 26}), scrollIntoView: () => { pageScrolls++; }};
    const c = vm.createContext({treeNode: {id: 7}, document: {querySelectorAll: () => [], querySelector: (q) => (q.includes('"7"') ? cell : null)}});
    vm.runInContext(decls(an, 'highlightMove', 'scrollListTo'), c);
    const at = (y) => { cellTop = y; list.scrollTop = 200; vm.runInContext('highlightMove()', c); return list.scrollTop; };
    const below = at(1350), above = at(850), inside = at(1000);
    ok('SHOT-ANALYSIS-2 / ANALYSIS-VIS-5: a cell below or above the list scrolls the list just enough, the page not at all',
       below === 277 && above === 149 && inside === 200 && pageScrolls === 0 && cls.has('an-sel'), {below, above, inside, pageScrolls});
}
// ---- audit 3.1.343 ANALYSIS-RARE-6: a standard match game carries [Variant "Standard"], so Load after a variant switch replays it as standard ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(decls(an, 'PGN_VARIANTS', 'matchPgn'), c);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    c.g = {round: 1, white: 'A', startFen: START, sans: ['e4', 'd5', 'exd5'], result: '*', reason: 'stopped'};
    // the tag loadFromInput reads, mapped the way it maps it
    const rules = (v) => vm.runInContext(`(() => { const t = /\\[Variant\\s+"([^"]+)"\\]/.exec(matchPgn(g, {A: 'X', B: 'Y'}, 'Ev', ${JSON.stringify(v)}, ${JSON.stringify(START)}))?.[1];
                                                  return t ? PGN_VARIANTS[t.trim().toLowerCase()] : null; })()`, c);
    const std = rules('chess'), c960 = rules('fischerandom');
    ok('ANALYSIS-RARE-6: a standard match game is tagged so Load switches the page back to standard; a Chess960 one to Chess960',
       std === 'chess' && c960 === 'fischerandom', {std, c960});
}
// ---- audit 3.1.343 ANALYSIS-VIS-17: mid-match the analysis game's move list greys out and takes no clicks ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /\.an-matching \.an-moves \{([^}]*)\}/.exec(css)?.[1] || '';
    ok('ANALYSIS-VIS-17: .an-matching dims the move list and turns its clicks off (goNode refuses them mid-match)',
       /opacity:\s*\.45/.test(rule) && /pointer-events:\s*none/.test(rule), rule);
}

// ==== ANALYSIS: THE MAIA-2 OPENING LABEL USES THE SAME BOARD FLOOR AS offscreen/maia2.js ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8').replace(/^export /gm, '');
    const c = vm.createContext({});
    vm.runInContext(declSrc(an, 'fenPly'), c);
    vm.runInContext(['plyOfFen', 'START_ROWS', 'expandRow', 'changedStartSquares', 'openingPly'].map(n => declSrc(m2, n)).join('\n'), c);
    const fens = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'x b - - 0 5', 'x w - - 1 6',
        'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2Q1RK1 w - - 0 1', 'rnbqkbnr/pppppppp/8/8/8/5NP1/PPPPPPBP/RNBQ1RK1 b kq - 0 1',
        'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R b KQkq - 0 1', '8/8/8/8/8/8/8/K6k w - - 0 1'];
    const got = fens.map(f => [vm.runInContext(`fenPly(${JSON.stringify(f)})`, c), vm.runInContext(`openingPly(${JSON.stringify(f)})`, c)]);
    ok('ANALYSIS: fenPly agrees with maia2 openingPly, so a set-up middlegame is not labelled "Maia-3 in the opening"',
       got.every(([a, b]) => a === b) && got[3][0] >= 10, got);
}
// ---- audit 3.1.343 REVIEW1-VIS-14 follow-up: the analysis eval bar writes a mate as its engine lines do ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    try {
        const c = {console}; c.self = c; vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext('var Chess = self.Chess || Chess;', c);
        const els = {an_evalfill: {style: {}}, an_evallabel: {textContent: '', classList: {toggle() {}}}};
        Object.assign(c, {$: id => els[id] || null, cfg: () => 4, anVariant: () => 'chess', RANK_COLOURS: ['a', 'b', 'c', 'd', 'e'], RANK_COLOURS_B: ['a', 'b', 'c', 'd', 'e'],
            sanOf: () => 'x', pvText: () => '', lineRow: (i, col, san, pv, val) => val,
            Core: {MATE_CP: 100000, isMateScore: cp => Math.abs(cp) > 99000, clamp: (v, a, b) => Math.max(a, Math.min(b, v)), winPercent: () => 50}});
        vm.runInContext(declSrc(an, 'newChess') + '\n' + decls(an, 'GAME_OVER_BY_RULES', 'gameOverAt', 'legalHere', 'scoreText', 'evalBarText', 'engineRowsHtml', 'renderEval'), c);
        const pos = {fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', turn: 'w'};
        const got = [99997, -99997, -151].map(cp => {
            const ev = {lines: [{cp, pv: ['h5f7']}]};
            c.renderEval(pos, ev);
            return [els.an_evallabel.textContent, c.engineRowsHtml(pos, ev)];
        });
        // Black's mate is "#-3", the house form since VIS-FORMATS-11 (Game Review's scoreText)
        ok('REVIEW1-VIS-14: the analysis bar reads #3 / #-3 exactly as the engine line beside it, a cp eval keeps its number',
           JSON.stringify(got) === JSON.stringify([['#3', '#3'], ['#-3', '#-3'], ['-1.5', '-1.51']]), got);
    } catch (e) { fails++; console.log('FAIL REVIEW1-VIS-14 analysis bar threw: ' + (e && e.stack || e)); }
}
