// Logic checks: the content scripts (content-script.js, panel-board.js, bot-games.js).
// Run alone with: node test/logic/content-script.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, panelSource} = require('./harness');

// From-Position start capture (content-script): the page's initialFen -- or, on vs-AI pages that
// ship no round JSON, the variant-link editor href (turn included!) -- must win over the piece
// scrape at move 0, because pieces cannot carry the TURN. A black-to-move custom start captured
// as white-to-move failed the en-prise validator on every scrape (found + fixed 2026-08-14).
{
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pins = [
        ['editor-href FEN source exists', /\/editor\\\?fen=\(\[\^"&#\]\+\)/],
        ['underscores map back to spaces before validation', /replace\(\/_\/g, ' '\)/],
        ['move-0 capture prefers the embedded FEN over the piece scrape', /const atStart = readInitialFenFromPage\(\);/],
    ];
    for (const [name, re] of pins) {
        if (re.test(cs)) console.log('ok   ' + name);
        else { fails++; console.log('FAIL ' + name); }
    }
}

// A lichess board that starts with BLACK to move (content-script). Two halves, both real source:
// the tree renders `<index>4</index><move class="empty">...</move>` for White's skipped half-move,
// and the analysis URL is the only place the turn is written down. Before this, the placeholder was
// scraped as a move with an empty SAN -- the panel replayed "" ("Invalid move: ") and said the game
// was not detected on EVERY black-to-move analysis position, a case the suite did not cover.
// Verified live 2026-09-17: "Black to play, best move is Nf6" on
// /analysis/fromPosition/r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R_b_KQ_-_4_4.
{
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const slice = (name) => '\n' + declSrc(cs, name);
    const lctx = {console};
    vm.createContext(lctx);
    vm.runInContext(slice('hasSanText') + slice('lichessUrlFen'), lctx);
    const hasSanText = lctx.hasSanText;
    const urlFen = (href) => {
        const u = new URL(href);
        lctx.location = {pathname: u.pathname, search: u.search};
        lctx.URLSearchParams = URLSearchParams;
        return vm.runInContext('lichessUrlFen()', lctx);
    };

    eq('hasSanText: lichess empty-move placeholder is not a move', hasSanText({textContent: '...'}), false);
    eq('hasSanText: move-number index is not a move', hasSanText({textContent: '4'}), false);
    eq('hasSanText: a SAN is a move', hasSanText({textContent: 'Nf6'}), true);
    eq('hasSanText: castling is a move', hasSanText({textContent: 'O-O-O+'}), true);
    eq('hasSanText: the game-result line is not a move',
       hasSanText({textContent: '0-1 White resigned \u2022 Black is victorious'}), false);

    const FEN = 'r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R';
    eq('lichessUrlFen: analysis path states the turn',
       urlFen(`https://lichess.org/analysis/fromPosition/${FEN}_b_KQ_-_4_4`),
       `${FEN} b KQ - 4 4`);
    eq('lichessUrlFen: ?fen= query too',
       urlFen(`https://lichess.org/analysis?fen=${FEN}_w_KQ_-_4_4`), `${FEN} w KQ - 4 4`);
    eq('lichessUrlFen: a plain analysis board has no FEN', urlFen('https://lichess.org/analysis'), null);
    eq('lichessUrlFen: a real game URL has no FEN', urlFen('https://lichess.org/abcd1234/black'), null);

    // and the analysis move list actually goes through the filter (the call site, not just the helper)
    if (/querySelectorAll\('\.tview2 move'\)\)\.filter\(hasSanText\)/.test(cs))
        console.log('ok   the .tview2 analysis move list is SAN-filtered');
    else { fails++; console.log('FAIL the .tview2 analysis move list is not SAN-filtered'); }
}

// ---- a game at move zero is White to play, on every site --------------------------------------------
{
    console.log('\nopening turn:');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const fn = declSrc(cs, 'turnFromContext');
    // With no move list and no last-move highlight -- a game at its STARTING position -- the turn was
    // read off the board ORIENTATION, which is a PUZZLE rule: a puzzle is a set-up position drawn
    // from the solver's side, a game at move 0 is not. lichess was fixed for this once; chess.com was
    // left behind, and its Play Computer page ships no move list at all, so that branch decides the
    // opening turn there. Symptom, reported 2026-09-12: "it thought black has to play but white
    // starts and we are white -- it evaluated for black and never moved".
    ok('lichess says White at the start', /if \(site === 'lichess'\) return 'w';/.test(fn));
    ok('...and so does chess.com, outside a puzzle',
       /if \(site === 'chesscom' && !isPuzzlePage\(\)\) return chesscomSetupTurn\(\) \|\| chesscomUrlFenTurn\(\) \|\| 'w';/.test(fn));   // White, unless the page's ?fen= or its Set Up Position says otherwise (CC-SETUP)
    ok('...and neither consults the orientation to decide it',
       fn.indexOf("site === 'chesscom' && !isPuzzlePage()") < fn.lastIndexOf('getOrientation()'));
    ok('a puzzle still reads its own orientation', /getOrientation\(\) === 'black'\) \? 'w' : 'b'/.test(fn));
}

// ---- a board with no last move is still a board -----------------------------------------------------
{
    console.log('\nturn reader:');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // getLastMoveHighlights was made defensive -- it returns [] for "no last move readable" instead
    // of throwing -- and getTurn was still only listening for the throw. `[][1]` is undefined, which
    // sailed past a catch that could no longer fire and into `toSquare.style`. On lichess that is
    // every board with no `.last-move` on it: THE START OF A GAME. Measured 2026-09-12 on a fresh
    // game at move 0 -- without the guard "No Chess Game Detected" and 12 scrape failures, with it
    // detected and none. It is why playing as black worked (White had moved) and white did not.
    ok('an empty highlight read is handled, not just a thrown one',
       /if \(!toSquare\) return turnFromContext\(\);/.test(cs));
    ok('...and the guard comes BEFORE anything reads the square',
       cs.indexOf('if (!toSquare) return turnFromContext();')
         < cs.indexOf('const hlPiece = chesscomHighlightScope().querySelector(`.piece.${toSquare.classList[1]}`)'));
    ok('the reader it protects still says [] rather than throwing',
       /if \(!toSquare \|\| !fromSquare\) return \[\];/.test(cs));
}

// ---- a failed scrape names the line, not the extension id ------------------------------------------
{
    console.log('\nscrape failure label:');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = declSrc(cs, 'scrapeFailLabel');
    const label = new Function(src + '; return scrapeFailLabel;')();
    // A MADE-UP ID ON PURPOSE. This file is in a public repo; the real unpacked id is a fingerprint
    // and is exactly what the code under test exists to strip, so it must not be the fixture.
    const err = {
        message: "Cannot read properties of undefined (reading 'textContent')",
        stack: "TypeError: Cannot read properties of undefined (reading 'textContent')\n"
             + "    at getMoveRecords (chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/scripts/content-script.js:3721:44)\n"
             + "    at scrapePositionFen (chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/scripts/content-script.js:2001:17)",
    };
    const out = label(err);
    // The old rule spent its whole budget on the origin: "... (rea @ at chrome-extension://<32 chars>".
    ok('the property being read survives the truncation', /reading 'textContent'/.test(out), out);
    ok('...and so do the function, the file and the line',
       /getMoveRecords/.test(out) && /content-script\.js:3721:44/.test(out), out);
    // This dump exists to be pasted into an issue. The id is a fingerprint and must not ride along.
    ok('the extension id is not in a report written to be pasted', !/[a-p]{32}/.test(out), out);
    ok('an error with no stack still reports its message', /^boom/.test(label({message: 'boom'})), label({message: 'boom'}));
    ok('the catch uses it', /lastScrapeFail = scrapeFailLabel\(e\);/.test(cs));
}
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'boardShowsBlack') + '\n';
    const c = vm.createContext({});
    vm.runInContext(fnText, c);
    // a fake chess.com board: pieces with square-FR classes at a screen y
    const board = (flipped, pieces) => ({classList: {contains: (k) => k === 'flipped' && flipped},
        querySelectorAll: () => pieces.map(([sq, top]) => ({className: `piece wp square-${sq}`, getBoundingClientRect: () => ({top})}))});
    const f = (b) => vm.runInContext('boardShowsBlack', c)(b);
    ok('coordinates hidden: White at the bottom reads white, Black at the bottom reads black, the flip class wins, one rank is unknown',
       f(board(false, [['52', 600], ['57', 100]])) === false && f(board(false, [['52', 100], ['57', 600]])) === true
       && f(board(true, [])) === true && f(board(false, [['11', 700], ['81', 700]])) === false && f(null) === false);
    ok('lichess without coordinates falls back to the board wrapper orientation-black class',
       /: !!getBoard\(\)\?\.querySelector\?\.\('\.cg-wrap'\)\?\.classList\.contains\('orientation-black'\)/.test(csrc));
}
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'figurineSan') + '\n';
    const c = vm.createContext({}); vm.runInContext(fnText, c);
    const f = (a, b) => vm.runInContext('figurineSan', c)(a, b);
    const got = [f('N', 'f3'), f('Q', 'e8='), f('Q', 'e8=+'), f('N', 'exd8=#'), f('B', 'xe5+')];
    ok('figurine notation: the piece goes in front, except a promotion where it follows the "="',
       got.join(' ') === 'Nf3 e8=Q e8=Q+ exd8=N# Bxe5+', got);
}
{
    // the Python backend at 125% zoom: a CSS point scales by Chrome's zoom before the screen offset
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['BACKEND_RETRY_MS', 'backendDownUntil', 'useBackend', 'backendRefused', 'BACKEND_PHYSICAL_PX', 'backendOrigin', 'toClickXY'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const c = vm.createContext({window: {screenX: 100, screenY: 50, outerHeight: 1000, innerHeight: 720},
        config: {python_autoplay_backend: true}, page_zoom: 1.25, refreshPageZoom() {}, tabActive: () => true});
    vm.runInContext('var page_zoom = 1.25;' + span, c);
    const got = vm.runInContext('toClickXY(400, 200)', c);
    // toolbar = 1000 - 720 * 1.25 = 100 screen px; x = 100 + 400*1.25, y = 50 + 100 + 200*1.25
    ok('Python backend: CSS coordinates scale by the page zoom before the window offset', got[0] === 600 && got[1] === 400, got);
    c.config.python_autoplay_backend = false;
    const cdp = vm.runInContext('toClickXY(400, 200)', c);
    ok('...and the CDP path stays in CSS pixels', cdp[0] === 400 && cdp[1] === 200, cdp);
}
{
    // audit 3.1.319: chess.com positions with no last-move highlight
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnSrc = (name) => declSrc(csrc, name) + '\n';
    const at = (href) => { const u = new URL(href); const c = vm.createContext({URLSearchParams, location: {search: u.search, pathname: u.pathname}, site: 'chesscom'});
        vm.runInContext(fnSrc('chesscomUrlFenTurn') + fnSrc('isPuzzlePage'), c); return [vm.runInContext('chesscomUrlFenTurn()', c), vm.runInContext('isPuzzlePage()', c)]; };
    const b = at('https://www.chess.com/analysis?fen=r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R%20b%20KQkq%20-%203%203&tab=analysis');
    const none = at('https://www.chess.com/play/computer'), daily = at('https://www.chess.com/daily'), dg = at('https://www.chess.com/game/daily/123');
    ok('chess.com ?fen= with Black to move reads b; no fen reads null; /daily is a puzzle page and a daily GAME is not',
       b[0] === 'b' && none[0] === null && daily[1] === true && dg[1] === false && none[1] === false, {b, none, daily, dg});
    ok('the Daily Puzzle takes the side to move from the orientation, before the rated-puzzle rule',
       /\/\^\\\/daily\(-chess-puzzle\)\?\(\\\/\|\$\)\/\.test\(location\.pathname\)\) \{\s*return \(getOrientation\(\) === 'black'\) \? 'b' : 'w';/.test(csrc));
}
{
    // audit 3.1.319: lichess analysis tree with a sideline (real markup: <move p="..."> with two path characters per ply)
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnSrc = (name) => declSrc(csrc, name) + '\n';
    const run = (active, pathname = '/analysis') => {
        const mk = (san, p) => ({textContent: san, p, getAttribute: () => p});
        const nodes = [mk('e4', '/?'), mk('e5', '/?WG'), mk('1...c5', '/?UE'), mk('Nf3', '/?WG)8')];
        const tree = {querySelectorAll: () => nodes, querySelector: () => nodes.find(n => n.p === active) || null};
        const c = vm.createContext({document: {querySelector: () => tree}, location: {pathname}, site: 'lichess'});
        vm.runInContext(fnSrc('isPuzzlePage') + fnSrc('hasSanText') + fnSrc('lichessTreePath'), c);
        const r = vm.runInContext('lichessTreePath()', c); return r && r.map(n => n.textContent).join(' ');
    };
    ok('lichess analysis: the moves scraped are the path to the active node (mainline, sideline, root), never document order',
       run('/?WG)8') === 'e4 e5 Nf3' && run('/?UE') === 'e4 1...c5' && run(null) === '' && run(null, '/training/123') === null,
       [run('/?WG)8'), run('/?UE'), run(null), run(null, '/training/123')]);
    ok('...and a sideline move is read from its <san>, not with its "1..." number', /const san = move\.querySelector\?\.\('san'\);/.test(csrc));
}
{
    // audit 3.1.319: lichess variants ran as standard chess; the Variant select left Stockfish loaded
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8'), psrc = panelSource();
    const cfn = (name) => declSrc(csrc, name) + '\n';
    const pfn = (name) => declSrc(psrc, name) + '\n';
    const page = (metaHref, otherHref) => { const link = (h) => h ? {getAttribute: () => h} : null;
        const meta = metaHref === undefined ? null : {querySelector: () => link(metaHref)};
        const c = vm.createContext({site: 'lichess', location: {pathname: '/abc'}, document: {querySelector: (q) => q === '.game__meta' ? meta : link(otherHref)}});
        vm.runInContext(cfn('detectLichessVariant') + cfn('variantIsStated'), c);
        return [vm.runInContext('detectLichessVariant()', c), vm.runInContext('variantIsStated()', c)]; };
    ok('a lichess game header states its variant: Atomic, From Position and a plain standard game; a lobby link is only a guess',
       JSON.stringify([page('/variant/atomic'), page('/variant/fromPosition'), page(null), page(undefined, '/variant/horde')])
       === JSON.stringify([['atomic', true], ['chess', true], ['chess', true], ['horde', false]]),
       [page('/variant/atomic'), page('/variant/fromPosition'), page(null), page(undefined, '/variant/horde')]);
    // apply_detected_variant, executed: to a variant and back restores the engine that was loaded
    const c = vm.createContext({});
    vm.runInContext(`var store = {}, reloads = 0, config = {engine: 'stockfish-19-nnue'}, PANEL_BOOTED = true;   // only an open panel is rebuilt (POPUP3-3)
        const FAIRY_ENGINES = ['fairy-stockfish-14-nnue', 'fairy-native'];
        const MephistoConfig = {set: (k, v) => { store[k] = v; if (k === 'engine') config.engine = JSON.parse(v); }, get: (k) => store[k] ?? null, applyEngineBudgetRule() {}};
        function panel_reload() { reloads++; } async function preferred_fairy_engine() { return 'fairy-stockfish-14-nnue'; }
        ${['TRAPDOOR_ENGINES', 'FOURPC_ENGINES', 'FOURPC_FALLBACK_ENGINE', 'needs_fairy_engine', 'engine_plays_variant', 'variant_prev_engine', 'stored_engine', 'remember_variant_engine', 'apply_detected_variant'].map(pfn).join('')}`, c);
    vm.runInContext(`var out = []; (async () => { await apply_detected_variant('atomic'); out.push(config.engine); await apply_detected_variant('chess'); out.push(config.engine, JSON.parse(store.variant)); })()`, c);
    setTimeout(() => { const out = vm.runInContext('out', c);
        ok('choosing a variant loads the variant engine, and going back to standard chess restores the engine that was loaded',
           JSON.stringify(out) === JSON.stringify(['fairy-stockfish-14-nnue', 'stockfish-19-nnue', 'chess']), out); }, 20);
    // the same switch from a depth-only cloud engine, on the real config store: its forced Depth goes with it
    (async () => {
        const kept = {__cfg_migrated: '1', engine: '"cloud-stockfish-online"', search_mode: '"time"'};
        const w = {console, location: {protocol: 'chrome-extension:'}, navigator: {}, localStorage: {getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null},
            chrome: {storage: {local: {get: async () => ({...kept}), set: async () => {}, remove: async () => {}}, onChanged: {addListener() {}}}}};
        w.self = w; vm.createContext(w);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), w);
        await w.MephistoConfig.init();
        const C = w.MephistoConfig, now = () => [JSON.parse(C.get('engine')), JSON.parse(C.get('search_mode'))].join(' ');
        C.applyEngineBudgetRule('cloud-stockfish-online');   // as picking it in the menu does
        const seen = [now()];
        vm.runInContext(`var config = {}, PANEL_BOOTED = false; const FAIRY_ENGINES = ['fairy-stockfish-14-nnue', 'fairy-native'];
            async function preferred_fairy_engine() { return 'fairy-stockfish-14-nnue'; }
            ${['TRAPDOOR_ENGINES', 'FOURPC_ENGINES', 'FOURPC_FALLBACK_ENGINE', 'needs_fairy_engine', 'engine_plays_variant', 'variant_prev_engine', 'stored_engine', 'remember_variant_engine', 'apply_detected_variant'].map(pfn).join('')}`, w);
        for (const v of ['atomic', 'chess']) {
            w.config.engine = JSON.parse(C.get('engine'));   // the panel reads its settings again on every rebuild
            await w.apply_detected_variant(v); seen.push(now());
        }
        ok('leaving the depth-only cloud engine for a variant page puts Search Time back, and returning to it sets Depth again',
           JSON.stringify(seen) === JSON.stringify(['cloud-stockfish-online depth', 'fairy-stockfish-14-nnue time', 'cloud-stockfish-online depth']), seen);
    })().catch(e => ok('the variant budget check ran', false, String(e && e.stack || e)));
    ok('the Variant select goes through the same path as Detect', /on_settled_change\(elem, \(\) => \{ .*apply_detected_variant\(elem\.value\); \}\);/.test(psrc));
    ok('a drop the page cannot play is said on screen, not only in the console (on our turn: CONTENT3-VIS-1)', /if \(\/\^\[PNBRQ\]@\/i\.test\(best\) && .*\) \{\s*set_idle_reason\(/.test(psrc));
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // ChessBase: squares start nMarginW inside the model's origin, the board ignores click-click, and a Puzzle Mode move (a one-move line) must not need a board ELEMENT
    const probe = fs.readFileSync(ROOT + '/src/scripts/cb-probe.js', 'utf8');
    const geoSrc = declSrc(probe, 'curGeometry');
    const c = vm.createContext({window: {V35s: {gameKernel: {boardWin: {x0: 34, y0: 94, nMarginW: 20, nSqPix: 82, blackIsBottom: false, singleClickDisabled: true},
        boardArea: {cbcanvas: {canvas: {width: 777, getBoundingClientRect: () => ({left: 1, top: 65, width: 777})}}}}}}});
    vm.runInContext(geoSrc, c);
    const g = vm.runInContext('curGeometry()', c);
    ok('the ChessBase board rectangle starts at the first square (origin + frame), and says the board takes drags only (measured live: x0 34, y0 94, frame 20)',
       g && g.x === 55 && g.y === 179 && g.size === 656 && g.dragOnly === true, g);
    ok('...a ChessBase move is dragged, and Puzzle Mode aims through the board geometry rather than a board element',
       /const mustDrag = \(site === 'chessbase' && !!cbGeometry\(\)\?\.dragOnly\)/.test(csrc)
       && /function simulatePvMoves\(pv, sessionGen = undefined\) \{[\s\S]{0,600}?if \(!clickableBoardBounds\(\)\)/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // Auto-Next on lichess Training: Continue after the end, View the solution after a wrong move, nothing mid-puzzle or on Storm
    const span = ['LICHESS_TRAINING_RE', 'shown', 'lichessTrainingButton'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const btn = (id) => ({id, disabled: false, offsetWidth: 10, offsetHeight: 10});
    const run = (path, state) => { const c = vm.createContext({site: 'lichess', location: {pathname: path}, document: {
            querySelector: (sel) => state === 'after' && sel === '.puzzle__feedback.after button.continue' ? btn('continue') : null,
            querySelectorAll: (sel) => state === 'fail' && sel === '.puzzle__feedback.fail .view_solution button' ? [btn('hint'), btn('solution')] : []}});
        vm.runInContext(span, c); return vm.runInContext('lichessTrainingButton()', c)?.id ?? null; };
    const got = [run('/training', 'after'), run('/training/mix', 'fail'), run('/training/aBc12', 'play'), run('/storm', 'after'), run('/training/', 'after')];
    ok('lichess Training: Continue once a puzzle is over, View the solution after a wrong move, nothing mid-puzzle, never on Storm',
       JSON.stringify(got) === JSON.stringify(['continue', 'solution', null, null, 'continue']), got);
    ok('...and puzzleNextButton routes lichess there', /if \(site === 'lichess'\) return lichessTrainingButton\(\);/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // Auto-Next on ChessBase Tactics Solve: Next Position (command id 2) once #tpiPosmsg is PosFinished, never on Sprint
    const sh = declSrc(csrc, 'shown') + '\n';
    const span = ['CHESSBASE_SOLVE_RE', 'chessbaseSolveButton'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const next = {id: '2', disabled: false, offsetWidth: 80, offsetHeight: 30};
    const run = (path, finished) => { const c = vm.createContext({site: 'chessbase', location: {pathname: path}, document: {
            querySelector: (sel) => sel === '#tpiPosmsg.PosFinished' ? (finished ? {} : null) : sel === '.ribbonBtnTextR[id="2"]' ? next : null}});
        vm.runInContext(sh + span, c); return vm.runInContext('chessbaseSolveButton()', c)?.id ?? null; };
    const got = [run('/en/Solve', true), run('/de/Solve/', true), run('/en/Solve', false), run('/en/Sprint', true)];
    ok('ChessBase Solve: Next Position once the status box is PosFinished, nothing mid-position, never on Sprint',
       JSON.stringify(got) === JSON.stringify(['2', '2', null, null]), got);
    ok('...and the same button is re-armed when the end state goes away (ChessBase keeps one button for every position)',
       /if \(site === 'chessbase'\) return chessbaseSolveButton\(\);/.test(csrc) && /if \(puzzleNextClicked && \(!document\.contains\(puzzleNextClicked\) \|\| site === 'chessbase'\)\) puzzleNextClicked = null;/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // every board overlay sits below the panel; only the screen-select veil is above it
    const z = Number(csrc.match(/const BOARD_OVERLAY_Z = (\d+);/)[1]), panelZ = Number(csrc.match(/wrap\.style\.cssText = 'position: fixed; z-index: (\d+);/)[1]);
    const stray = csrc.split('\n').filter(l => /pointer-events: none/.test(l) && /z-index: 214748364\d/.test(l));
    ok('board overlays (arrows, eval bar, history, stats, badge, banner, your arrows\' evals) are drawn below the panel, none at a fixed top z-index',
       z < panelZ && stray.length === 0 && (csrc.match(/z-index: \$\{BOARD_OVERLAY_Z\}; pointer-events: none/g) || []).length === 3
       && (csrc.match(/boardSvg\((HINT|USER_ARROW|MOVECLASS)_OVERLAY_ID, bounds\)/g) || []).length === 3
       && (csrc.match(/overlayBox\((EVALBAR|EVALHIST|LIVESTATS)_OVERLAY_ID,/g) || []).length === 3, {z, panelZ, stray}); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // a promotion choice is clicked only once it is on screen (BlitzTactics mounts its picker at 0x0)
    const fnText = declSrc(csrc, 'simulatePromotionClicks') + '\n';
    const clicks = [], c = vm.createContext({site: 'blitztactics', PROMO_MIN_MS: 0, console: {warn() {}}});
    let polls = 0;
    c.getPromotionSelection = () => ({getBoundingClientRect: () => (++polls < 4 ? {x: 0, y: 0, width: 0, height: 0} : {x: 575, y: 57, width: 80, height: 80})});
    // A fake clock that moves only when the loop waits: the poll continues in a microtask that runs after the
    // rest of this synchronous suite, which took over the loop's 1.5 s deadline at a load average of 25 and
    // left it 2 polls and no click with the code unchanged.
    let now = 0; c.Date = {now: () => now};
    c.promiseTimeout = (ms) => { now += ms; return Promise.resolve(); }; c.simulateClickSquare = (r) => { clicks.push(r); return Promise.resolve(); };
    vm.runInContext(fnText, c);
    vm.runInContext("simulatePromotionClicks('q', 0)", c).then(() => {
        ok('the promotion click waits for a picker with a size and never clicks a 0x0 one',
           clicks.length === 1 && clicks[0].width === 80 && polls >= 4, {clicks, polls}); });
    ok('...and BlitzTactics reads its pieces from the promotion modal, without throwing when there is none',
       /promotions = document\.querySelector\('\.piece-promotion-modal \.pieces'\)\?\.children;/.test(csrc)); }
// ---- issue 2: a backend that does not answer moves play to the debugger clicker --------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const psrc = panelSource();
    const span = ['BACKEND_RETRY_MS', 'backendDownUntil', 'useBackend', 'backendRefused', 'BACKEND_PHYSICAL_PX', 'backendOrigin', 'toClickXY'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const c = vm.createContext({console: {log() {}, warn() {}}, config: {python_autoplay_backend: true}, page_zoom: 1,
        window: {outerHeight: 900, innerHeight: 800, screenX: 10, screenY: 20}, refreshPageZoom() {}, tabActive: () => true});
    vm.runInContext(span + `; var now = Date.now; Date.now = () => now() + (globalThis.skew || 0);`, c);
    const xy = () => vm.runInContext('toClickXY(100, 50)', c);
    ok('backend up: screen pixels', JSON.stringify(xy()) === '[110,170]', xy());
    vm.runInContext(`try { backendRefused({backendFailed: true}); } catch (e) { globalThis.threw = true; }`, c);
    ok('a refused click rejects, so the move goes through the normal recovery', c.threw === true);
    ok('...and the retry aims in viewport pixels for the debugger', JSON.stringify(xy()) === '[100,50]', xy());
    vm.runInContext('skew = BACKEND_RETRY_MS + 1', c);
    ok('...and the backend is asked again after the window', vm.runInContext('useBackend()', c) === true);
    const pspan = ['backend_refused', 'debugger_refused', 'dispatch_click_event', 'dispatch_drag_event'].map(n => declSrc(psrc, n)).join('\n') + '\n';
    const pc = vm.createContext({console: {log() {}, warn() {}}, Date, Number, bgTrace() {}, idle: []});
    vm.runInContext(`let idle_hold_until = 0; function set_idle_reason(t) { idle.push(t); }
        ${declSrc(psrc, 'IDLE_HOLD_MS')}
        ${declSrc(psrc, 'hold_idle_reason')}
        async function request_backend_click() { throw new TypeError('Failed to fetch'); }
        async function request_debugger_click() { return {viaDebugger: true}; }
        async function resolve_click_tab() { return 1; }
        var chrome = {runtime: {sendMessage: async () => ({})}};` + pspan, pc);
    (async () => {
        const r1 = await vm.runInContext('dispatch_click_event(1, 2, 3, 0, 0, true)', pc);
        const r2 = await vm.runInContext('dispatch_click_event(1, 2, 3, 0, 0, false)', pc);
        const r3 = await vm.runInContext('dispatch_drag_event(1, 2, 3, 4, 3, 0, true)', pc);
        ok('panel: a refused click answers backendFailed and says why', r1?.backendFailed === true && /localhost:8080/.test(pc.idle[0]), r1);
        ok('panel: the debugger path is unchanged', r2?.viaDebugger === true, r2);
        ok('panel: a refused drag answers the same way', r3?.backendFailed === true, r3);
    })();
}
// ---- ENG-2 / PAGE-11: a closed panel costs nothing, a reopen adds nothing ----------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const psrc = panelSource();
    const fnText = ['watch_config_changes', 'mark_config_resync', 'on_config_storage_changed', 'apply_live_config_key', 'apply_engine_strength_key'].map(n => declSrc(psrc, n)).join('\n') + '\n';
    const c = vm.createContext({n: 0, chrome: {storage: {onChanged: {addListener() { c.n++; }}}}});
    vm.runInContext('var config_watch_on = false;' + fnText + 'watch_config_changes(); watch_config_changes();', c);
    ok('the config listener goes on once however often the panel opens', c.n === 1, c.n);
    ok('the fallback poll is cleared before a new one starts, and on close',
       /clearInterval\(fen_poll_timer\);\s*fen_poll_timer = setInterval\(/.test(psrc)
       && /suspend: \(\) => \{\s*clearInterval\(fen_poll_timer\); fen_poll_timer = null;/.test(psrc));
    ok('the page listeners go on once', /if \(!page_listeners_on\) \{\s*page_listeners_on = true;/.test(psrc));
    ok('closing the panel disconnects the board observer and drops a queued scrape',
       /function removeOverlay\(\) \{[\s\S]*?clearPageDraws\(\);\s*\}/.test(csrc)
       && /function clearPageDraws\(\) \{[\s\S]*?positionObserver\?\.disconnect\(\); positionObserver = null;\s*clearTimeout\(pushDebounce\); pushDebounce = null;\s*\}/.test(csrc));
}
// ---- PAGE-5: Autoplay off and the focus hold are asked again after the think -------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'moveHeldBack') + '\n';
    const c = vm.createContext({});
    vm.runInContext('var site = \'lichess\', config = {autoplay: true, background_play: false}, pendingManual = false, active = true; const tabActive = () => active;' + fnText, c);
    const held = (o) => vm.runInContext(`config.autoplay = ${o.ap}; config.background_play = ${!!o.bg}; pendingManual = ${!!o.manual}; active = ${o.active !== false}; moveHeldBack()`, c);
    ok('a move still wanted plays', held({ap: true}) === null);
    ok('Autoplay switched off during the think stops it', held({ap: false}) === 'autoplay');
    ok('...but not a move asked for by hand', held({ap: false, manual: true}) === null);
    ok('tabbing away holds it, unless Background Play is on', held({ap: true, active: false}) === 'hidden' && held({ap: true, active: false, bg: true}) === null);
    ok('the click guard asks, after the board check', /boardStillMatchesAnalysis\(pendingForPush\)\) \{\s*dropMove\(\{key: 'panel\.msg\.board_moved_on'[\s\S]{0,700}const held = moveHeldBack\(\);/.test(csrc));
}
// ---- PAGE-16: a move that clicked nothing has nothing to verify ------------------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'simulateMoveVerified') + '\n' + declSrc(csrc, 'repushAsResume') + '\n';
    const c = vm.createContext({console: {warn() {}}, setTimeout});
    vm.runInContext(`var DROP_RE = /@/, UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/, polls = 0, clicks = 0, lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false, config = {}, answer;
        function getMoveRecords() { return []; } function isPuzzlePage() { return false; } async function promiseTimeout() { polls++; } function schedulePush() {} function leftSelected() { return null; }
        async function simulateMove() { clicks++; return answer; } function reportQueenedUnderpromotion() {}` + fnText, c);
    (async () => {
        await vm.runInContext(`answer = false; simulateMoveVerified('e2e4', null, true)`, c);
        ok('a dropped or superseded move is not polled or retried, and the panel\'s re-push is left alone',
           c.polls === 0 && c.clicks === 1 && c.lastPushKey === 'k', [c.polls, c.clicks]);
    })();
    ok('a dropped move skips the promotion picker, and a superseded session cannot click a newer one\'s',
       /if \(await performSimulatedMoveClicks\(total \* 0\.20, total \* 0\.55, total\) === false\) return false;\s*if \(superseded\(\)\) return false;/.test(csrc)
       && /function simulateMove\(move, deselect[\s\S]{0,2000}?const superseded = \(\) => sessionGen !== undefined && sessionGen !== moveGen;/.test(csrc));
}
// ---- PAGE-18: antichess promotes to a king --------------------------------------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const re = vm.runInNewContext(csrc.match(/const UCI_RE = (.+);/)[1]);
    ok('a king promotion is a move, a seven-letter one is not', re.test('e7e8k') && re.test('e7e8q') && re.test('e2e4') && !re.test('e7e8x'));
    ok('every 8x8 move check shares the one pattern', !/\[a-h\]\[1-8\]\[a-h\]\[1-8\]\[qrbn\]/.test(csrc));
    ok('lichess finds the king as its fifth choice', /'q': 0, 'n': 1, 'r': 2, 'b': 3, 'k': 4/.test(csrc));
}
// ---- PAGE-8: promotion by piece -----------------------------------------------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = declSrc(csrc, 'getPromotionSelection') + '\n';
    const pieces = ['wr', 'wn', 'wq', 'wb'].map(k => ({k, classList: {contains: (x) => x === k}}));
    const c = vm.createContext({pieces, site: 'chesscom', isChesscomVariants: () => false, is4PC: () => false,
        document: {querySelectorAll: () => pieces, querySelector: () => null}});
    vm.runInContext(span.replace(/\n\s*\/\/[^\n]*/g, ''), c);
    ok('chess.com: the queen is found by her class in any picker order', vm.runInContext("getPromotionSelection('q')", c)?.k === 'wq', vm.runInContext("getPromotionSelection('q')", c)?.k);
    ok('chess.com variants: the piece comes from the sorted list, not the picker\'s raw children', /const r = found\.kids\[idx\];/.test(csrc) && !/found\.el\.children\[idx\]/.test(csrc));
}
// ---- PAGE-17: a half-click's selection ---------------------------------------------------------
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['halfClicked', 'fromClickInFlight', 'leftSelected', 'HISTORY_HOLD_MS', 'chesscomViewingHistory'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const d = vm.createContext({site: 'lichess', sel: {}, document: {querySelector: () => d.sel}});
    vm.runInContext(span.replace('let halfClicked', 'var halfClicked'), d);
    const left = (half, mv) => { d.halfClicked = half; return vm.runInContext(`leftSelected('${mv}')`, d); };
    ok('a half-click on the real move\'s from-square earns a lead click', left('e2', 'e2e4') === 'e2');
    ok('...once', vm.runInContext("leftSelected('e2e4')", d) === null);
    ok('...another from-square does not', left('e2', 'd2d4') === null);
    d.sel = null; ok('...nor a board with nothing selected', left('e2', 'e2e4') === null);
    d.sel = {}; d.site = 'chesscom'; ok('...nor a site that does not show it', left('e2', 'e2e4') === null);
}
// ---- PLAY-7: a resign the page refused does not freeze the game ------------------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const psrc = panelSource();
    const span = ['RESIGN_CHECK_MS', 'CONFIRM_POLL_MS', 'repushAsResume', 'resignFailed', 'doGameAction'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const run = (button, gone, confirmStays, where = 'lichess') => {
        const later = [];
        const c = vm.createContext({sent: [], pushes: 0, later, setTimeout: (f) => { later.push(f); }, Date, console: {}});
        let presses = 0;
        c.rule = () => (presses && gone) ? null : button;
        c.conf = () => (presses && confirmStays) ? {} : null;
        vm.runInContext(`var site = ${JSON.stringify(where)}, endActionAt = 0, lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false; const END_ACTION_GAP_MS = 0;
            const END_ACTION_SITES = {${where}: {resign: () => rule(), draw: () => rule(), confirm: () => conf()}};
            function sendToPanel(m) { sent.push(m); } function schedulePush() { pushes++; } function bgLogAlways() {}
            function pressControl(b, landed) { globalThis.pressed = true; if (landed) landed(); }` + span, c);
        vm.runInContext(`doGameAction('resign')`, c);
        presses = 1; later.forEach(f => f());
        return {sent: c.sent.length, pushes: c.pushes, resume: c.resumePush};
    };
    ok('no resign control: the panel is told and the position is pushed again', JSON.stringify(run(null)) === '{"sent":1,"pushes":1,"resume":true}', run(null));
    ok('a button that stays after the press counts as refused', run({}, false).sent === 1);
    ok('a button that went away is a finished game, nothing to report', run({}, true).sent === 0);
    ok('RESIGN-CONFIRM-1: a button swapped for a confirm that is still open counts as refused (lichess hid the button and the game sat)',
       JSON.stringify(run({}, true, true)) === '{"sent":1,"pushes":1,"resume":true}', run({}, true, true));
    ok('RESIGN-CONFIRM-1: ...on lichess only: a chess.com "confirm" is any modal\'s primary button, open after a real resign too',
       run({}, true, true, 'chesscom').sent === 0);
    const a = psrc.indexOf('let resign_refused = false;');
    ok('the panel stops trying and clears what withheld the move', /function resign_gave_up\(reason\) \{\s*resign_refused = true;\s*end_game_sent = ''; end_game_key = ''; end_game_last = null;/.test(psrc)
       && /config\.puzzle_mode \|\| resign_refused\) return null;/.test(psrc) && a > 0);
    // the reset lives in end-game.js; a new game in on_new_pos must still call it
    ok('...for this game only', /end_game_last = null;\s*resign_refused = false;/.test(declSrc(psrc, 'reset_end_game'))
       && /\breset_end_game\(\);/.test(declSrc(psrc, 'reset_for_new_game')));
    ok('a press that did not end the game is told apart from a missing button (CONTENT3-3)', /resignFailed\('no-effect'\)/.test(csrc)
       && /resign_gave_up\(response\.reason\)/.test(psrc) && /reason === 'no-effect'\s*\? i18n\('panel\.msg\.resign_no_effect'/.test(psrc));
}
// ---- PAGE-4/SYS-1: the probe rendezvous listens only where a probe can exist ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = src.indexOf('function onProbeAnnounce(e)');
    const body = src.slice(a, src.indexOf('const puzzleCaptures = new Map();'));
    const run = (hostname, stored, detail) => {
        const added = [], fired = [];
        const document = {addEventListener: (n, f) => added.push([n, f]), dispatchEvent: (ev) => fired.push(ev.type)};
        const chrome = {storage: {local: {get: (k, cb) => cb(stored)}}};
        vm.runInNewContext(`let ttState, ttSid = null, cbState, cbSid = null, puzSid = null; ${body}`,
            // on a puzzle route: lichess and chess.com listen on those only (3.1.330 PAGEB-1)
            {document, chrome, location: {hostname, pathname: /lichess/.test(hostname) ? '/training' : '/puzzles'}, config: null, CustomEvent: class { constructor(t) { this.type = t; } }, acceptPuzzleCaptures() {}, schedulePush() {}});
        const rdv = added.find(x => x[0] === 'm9');
        if (rdv) for (const s of ['a', 'b']) rdv[1]({detail: JSON.stringify({t: 'puz', s})});
        return {listens: !!rdv, fired, added: added.length};
    };
    ok('an ordinary site does not listen at all', !run('example.com', {}).listens);
    ok('lichess and chess.com with the setting off do not listen', !run('lichess.org', {puzzle_capture: 'false'}).listens && !run('www.chess.com', {}).listens);
    const on = run('lichess.org', {puzzle_capture: 'true'});
    ok('with it on, the first channel is taken and a second is ignored', on.listens && on.fired.join() === 'ar' && on.added === 2, on);
    ok('the probe sites still listen', run('taketaketake.com', {}).listens && run('tactics.chessbase.com', {}).listens);
}
// ---- PAGE-9: a minimized panel stays hidden and restores at its Opacity ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = ['applyPanelStyle', 'restoreOverlay'].map(n => declSrc(src, n)).join('\n');
    const wrap = {style: {opacity: '0'}, querySelector: () => null, getBoundingClientRect: () => ({width: 300})};
    let badge = {remove() { badge = null; }};
    const c = {panelOpacity: 60, panelDock: 'free', window: {innerWidth: 1000}, PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b',
        overlayEl: (id) => id === 'p' ? wrap : badge};
    vm.runInNewContext(body + ';this.apply = applyPanelStyle; this.restore = restoreOverlay;', c);
    c.apply();
    ok('a resize while minimized leaves it at 0', wrap.style.opacity === '0', wrap.style.opacity);
    c.restore(wrap, badge);
    ok('restoring lands on the Opacity setting', wrap.style.opacity === '0.6', wrap.style.opacity);
}
// ---- PAGE-14: the 4PC en passant field survives a re-scrape ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = src.indexOf('const boardKey = Object.keys(board)');
    const body = src.slice(a, src.indexOf('\n', a) + 1)
        + src.slice(src.indexOf('if (boardKey !== fourPCPrevKey)', a), src.indexOf('const ep = fourPCEp;', a));
    const calls = [];
    const c = {fourPCPrev: null, fourPCPrevKey: null, fourPCEp: null, board: null, Object,
        fourPCEnPassant: (b, p) => { calls.push(p); return p ? 'e4' : null; }};
    const step = (b) => { c.board = b; vm.runInNewContext('{' + body + '}', c); return c.fourPCEp; };
    step({a1: {seat: 'R', type: 'P'}});
    ok('the push is read once', step({a2: {seat: 'R', type: 'P'}}) === 'e4' && calls.length === 2, calls.length);
    ok('a second scrape of the same board keeps it, in any key order',
       step({a2: {seat: 'R', type: 'P'}}) === 'e4' && calls.length === 2, calls.length);
    ok('resetting a page clears both', /fourPCPrev = fourPCPrevKey = fourPCEp = [\w =]*null;/.test(src));
}
// ---- PAGE-15: a click during a panel drag cannot leave the body click-through ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('a saved none never comes back', /s\.frame\.style\.pointerEvents = s\.framePE === 'none' \? 'auto' : s\.framePE \|\| ''/.test(src));
}
// ---- PAGE-20: the resize grip keeps a grown panel's height ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('the wrapper follows the frame', /const frameH = parseFloat\(frame\.style\.height\) \|\| panelH\(\);/.test(src)
       && /wrap\.style\.height = `\$\{Math\.round\(24 \+ frameH \* scale\)\}px`/.test(src));
}
// ---- PAGE-6: a lichess custom start survives the URL changing ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = src.indexOf('let analysisStartKey = null;');
    const c = {site: 'lichess', location: {pathname: '/abcd1234/white', search: '', href: 'https://lichess.org/abcd1234/white#3'}};
    vm.runInNewContext(src.slice(a, src.indexOf('function readStartPos(url)')) + ';this.key = startPosKey;', c);
    const k1 = c.key(); c.location.href = 'https://lichess.org/abcd1234/white#12';
    ok('stepping a game moves the hash, not the key', c.key() === k1, k1);
    c.location.pathname = '/analysis/standard/8_w_-_-'; const k2 = c.key();
    c.location.pathname = '/analysis/standard/8_b_-_-';
    ok('an analysis board keeps the key it started with', c.key() === k2, k2);
    c.site = 'chesscom';
    ok('other sites: no key on a page that does not name one game (audit 3.1.329 X2-2)', c.key() === null, c.key());
    c.location.pathname = '/game/live/123456'; c.location.href = 'https://www.chess.com/game/live/123456';
    ok('...and the href on one that does', c.key() === c.location.href, c.key());
    ok('no reader or writer is left on the href', !/StartPos\(location\.href|startPosCache\?\.get\?\.\(location\.href/.test(src));
}
// ---- PAGE-19: no light-DOM node carries the product name ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('neither id is left', !src.includes('mephisto-hide-opp') && !src.includes('mephisto-drag-select'));
    ok('the veil lives in the closed root', /veil\.appendChild\(box\); veil\.appendChild\(hint\);\s*getOverlayRoot\(\)\.appendChild\(veil\);/.test(src));
}
// ---- SYS-12: nothing of ours stays in the site's storage ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = ['SITE_KEYS', 'SITE_LEGACY', 'siteValues', 'loadSiteValues', 'saveSiteValue'].map(n => declSrc(src, n)).join('\n') + '\n';
    const world = (ls, stored) => {
        const writes = {}, removed = [];
        const c = {location: {hostname: 'lichess.org'}, Object, JSON, console,
            localStorage: {getItem: k => k in ls ? ls[k] : null, removeItem: k => { removed.push(k); delete ls[k]; }},
            chrome: {storage: {local: {get: async () => stored, set: async (o) => { Object.assign(writes, o); }}}}};
        vm.runInNewContext(body + ';this.load = loadSiteValues; this.save = saveSiteValue;', c);
        return {c, writes, removed, ls};
    };
    (async () => {
        let w = world({'ui.pnl.box': '{"width":400}', 'ui.sp.cache': '[1]'}, {});
        let v = await w.c.load();
        ok('old values move out of the page and into the extension',
           v.box.width === 400 && Array.isArray(v.cache) && Object.keys(w.ls).length === 0
           && w.writes['site.box.lichess.org'].width === 400, w);
        w = world({'ui.pnl.box': 'not json'}, {'site.cache.lichess.org': [2]});
        v = await w.c.load();
        ok('junk is dropped from the page, and a stored value is kept', v.box === null && v.cache[0] === 2 && !('ui.pnl.box' in w.ls), v);
        w.c.save('box', {width: 500});
        ok('a save reaches both the live copy and storage', w.c.load && (await w.c.load()).box.width === 500 && w.writes['site.box.lichess.org'].width === 500);
    })().catch(e => ok('site values ran', false, String(e)));
    ok('no localStorage read or write is left outside the move', src.split('localStorage.').length === 3, src.split('localStorage.').length);
    ok('the panel waits for them before reading its box',
       /await loadSiteValues\(\);\s*(\/\/[^\n]*\s*)?if \(myOpen !== overlayOpenGen/.test(src) && /const box = siteValues\?\.box;/.test(src));
    ok('so does the start hunt', /async function determineStartPosition\(\) \{\s*await loadSiteValues\(\);/.test(src));
}
// ---- PAGE-12: a site with no move list verifies by the board ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = declSrc(src, 'simulateMoveVerified') + '\n' + declSrc(src, 'repushAsResume');
    const run = async (boards, records = () => undefined, puzzle = false) => {
        let clicks = 0, i = 0;
        const c = {UCI_RE: /^[a-h][1-8][a-h][1-8]/, DROP_RE: /^[A-Z]@/, leftSelected: () => false, console: {warn() {}}, config: {},
            isPuzzlePage: () => puzzle, getMoveContainer: () => undefined,
            getMoveRecords: records, tryScrapePosition: () => boards[Math.min(i, boards.length - 1)],
            simulateMove: async () => { clicks++; i++; return true; }, promiseTimeout: () => new Promise(r => setTimeout(r, 1)), reportQueenedUnderpromotion() {}, noteMissedMove() {},
            lastPushKey: 1, lastDisplayKey: 1, resumePush: false, schedulePush() { c.pushed = true; }, Date, setTimeout};
        await vm.runInNewContext(body + ';simulateMoveVerified("e2e4", false, true, null)', c);
        return {clicks, pushed: !!c.pushed};
    };
    run(['A', 'B']).then(r => ok('the board changing is success, on the first attempt', r.clicks === 1 && !r.pushed, r));
    // chess.com puzzles and lichess Storm/Racer: the list is EMPTY, not missing (an empty NodeList / [])
    run(['A', 'B'], () => [], true).then(r => ok('PAGE-12: a puzzle page with an empty move list verifies by the board too (no false retry)',
        r.clicks === 1 && !r.pushed, r));
    run(['A', 'B'], () => [], false).then(r => ok('PAGE-12: ...but an empty list in a game (move 0) still counts moves',
        r.clicks === 3, r));
    ok('every list site still counts', /noList \? now !== 'no' && now !== before : now > before/.test(src));
}
// ---- PAGE-13: flipping the board does not swap our side ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = ['CC_GAME_PATH', 'sidePin', 'bottomColor', 'playerColor', 'boardFlippedFromSide'].map(n => declSrc(src, n)).join('\n') + '\n';
    const lichess = (start) => {
        const st = {bottom: start, plies: 10, path: '/abcd1234/white'};
        const c = {site: 'lichess', location: {get pathname() { return st.path; }}, isChesscomVariants: () => false, getOrientation: () => st.bottom,
            getMoveRecords: () => Array(st.plies), document: {querySelector: () => ({classList: {contains: k => k === 'rclock-' + st.bottom}})}};
        vm.runInNewContext(body + ';this.side = playerColor; this.flipped = boardFlippedFromSide;', c);
        return {st, c};
    };
    const {st, c} = lichess('white');
    ok('the first reading sticks', c.side() === 'white' && !c.flipped());
    st.bottom = 'black';
    ok('a mid-game flip keeps the side, and says the board is flipped', c.side() === 'white' && c.flipped());
    st.path = '/efgh5678/black';
    ok('a new game path reads again', c.side() === 'black' && !c.flipped());
    st.bottom = 'white'; st.plies = 0;
    ok('so does a list back at the start, on the same path', c.side() === 'white');
    c.site = 'chesscom'; st.path = '/analysis';
    ok('a chess.com analysis board stays on the orientation, as before', c.side() === null);
    ok('clocks and the opponent lookups follow it',
       /if \(boardFlippedFromSide\(\)\) \[mineTxt, theirsTxt\] = \[theirsTxt, mineTxt\];/.test(src)
       && (src.match(/document\.querySelector\(oppBox\(sel\)\)/g) || []).length === 2);
}
// ---- PAGE-10: board overlays follow the board with the engine idle ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = ['overlayPlaced', 'overlayFollowTimer', 'boardPlace', 'overlayFollow'].map(n => declSrc(src, n)).join('\n') + '\n';
    let rect = {left: 10, top: 10, width: 400, height: 400}, tick = null, cleared = 0;
    const log = [];
    const c = {window: {scrollX: 0, scrollY: 0}, Math, clickableBoardBounds: () => rect, getOrientation: () => 'white',
        setInterval: (f) => { tick = f; return 1; }, clearInterval: () => { cleared++; tick = null; },
        drawHintArrows: (a, r) => log.push('hint:' + a), drawEvalBar: () => log.push('bar'), drawMoveClass: () => log.push('class'),
        hideUnderSitePopovers: () => {}};
    vm.runInNewContext(body + ';this.follow = overlayFollow;', c);
    c.follow('hint', {arrows: 'A'}); c.follow('bar', {frac: 1});
    tick();
    ok('an unchanged board redraws nothing', log.length === 0, log);
    rect = {...rect, left: 60}; tick();
    ok('a moved board redraws what is on it', log.join() === 'hint:A,bar', log);
    tick();
    ok('...once', log.length === 2, log);
    c.follow('hint', null); c.follow('bar', null);
    ok('with nothing drawn, the timer stops', cleared === 1 && tick === null, cleared);
    ok('the badge key carries the place, and closing the panel forgets all three',
       /`\$\{sq\}\|\$\{msg\.glyph\}\|\$\{msg\.color\}\|\$\{boardPlace\(\)\}`/.test(src)
       && /for \(const kind of \['hint', 'bar', 'moveClass'\]\) overlayFollow\(kind, null\);/.test(src));
}
// ---- PAGE-7: a move waits while a live chess.com board shows history ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = declSrc(src, 'chesscomViewingHistory') + '\n';
    const run = (path, selIn, nodes = 5) => {
        const list = Array.from({length: nodes}, (_, i) => ({i, contains: (x) => x === 'sel' + i}));
        return vm.runInNewContext(body + ';chesscomViewingHistory()', {site: 'chesscom', isChesscomVariants: () => false,
            CC_GAME_PATH: /^\/(game|play)(\/|$)/, location: {pathname: path}, getMoveRecords: () => list, getSelectedMoveRecord: () => selIn === null ? null : 'sel' + selIn});
    };
    ok('the live move selected: not history', run('/game/live/1', 4) === false);
    ok('stepped back: history', run('/game/live/1', 2) === true);
    ok('no selection yet, or not a game page: not history', run('/game/live/1', null) === false && run('/analysis', 2) === false);
    ok('the wait is bounded and comes before the clicks',
       /await waitOutThink\(plannedThinkMs\(think\)\);\s*await waitOutHistoryView\(\);/.test(src) && /Date\.now\(\) \+ HISTORY_HOLD_MS/.test(src));
}
// ---- audit 3.1.328 CLICK-4: a refused move resolves false so the verify chain stops ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = s.indexOf('function simulateMove(move, deselect'), b = s.indexOf('const orientation = getOrientation();', a);
    const body = s.slice(a, b);
    ok('simulateMove: the invalid-move, drop, taketaketake underpromotion (refuseUnplayable) and no-board refusals all resolve false', (body.match(/return Promise\.resolve\(false\);/g) || []).length === 2 && /if \(refuseUnplayable\(move, isDrop\)\) return Promise\.resolve\(false\);/.test(body)
       && (declSrc(s, 'refuseUnplayable').match(/return true;/g) || []).length === 3 && !/return Promise\.resolve\(\);/.test(body));
}
// ---- the click geometry: a square's rectangle reads back as the same square, both ways round ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({Math, String, DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h}); }});
    vm.runInContext(['squareIndex8', 'squareRect', 'squareUnder', 'FITTS_REF_ID', 'fittsScale'].map(n => declSrc(s, n)).join('\n')
        + '\nthis.rect = squareRect; this.under = squareUnder; this.fitts = fittsScale;', c);
    const board = {x: 100, y: 50, width: 800};
    const squares = [...'abcdefgh'].flatMap(f => [1, 2, 3, 4, 5, 6, 7, 8].map(r => f + r));
    const bad = ['white', 'black'].flatMap(o => squares.filter(sq => c.under(board, o, c.rect(board, o, sq)) !== sq).map(sq => o + ' ' + sq));
    ok('CLICK-GEOM: every square\'s click rectangle reads back as that square, from White and from Black', bad.length === 0, bad.slice(0, 5));
    const e4 = c.rect(board, 'white', 'e4'), e4b = c.rect(board, 'black', 'e4');
    ok('CLICK-GEOM: e4 is the fifth file and fourth rank from White, mirrored from Black',
       e4.x === 500 && e4.y === 450 && e4.width === 100 && e4b.x === 400 && e4b.y === 350, [e4, e4b]);
    ok('CLICK-GEOM: a point off the board reads OFF-BOARD', c.under(board, 'white', {x: 50, y: 60, width: 10, height: 10}) === 'OFF-BOARD');
    ok('CLICK-GEOM: Fitts scales a three-square move to 1, clamps a one-square move at 0.6 and a corner-to-corner one at 1.6',
       c.fitts(board, 'white', 'e2', 'e5') === 1 && c.fitts(board, 'white', 'e2', 'e3') === 0.6 && c.fitts(board, 'white', 'a1', 'h8') === 1.6 && c.fitts(null, 'white', 'e2', 'e4') === 1,
       [c.fitts(board, 'white', 'e2', 'e5'), c.fitts(board, 'white', 'e2', 'e3'), c.fitts(board, 'white', 'a1', 'h8')]);
}
// ---- audit 3.1.328 CLICK-3: the 4PC lane obeys Autoplay off and a hidden tab after its think ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = s.indexOf('const click = async (sq, travel, to = null) => {'), b = s.indexOf('simulateClickSquare(r, 0.8, travel)', a);
    const body = s.slice(a, b);
    ok('4PC click: asks moveHeldBack before clicking and defers a hidden tab', /const held = moveHeldBack\(\);/.test(body) && /deferredWhileHidden = true/.test(body));
}
// ---- audit 3.1.328 CLICK-2: the half-click is recorded when the from-click lands ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = s.indexOf("await simulateClickSquare(getBoundsFromCoords(move.substring(0, 2)), 0.8, pathA);"), b = s.indexOf('const dueEnd = (approachMs + travelMs)', a);
    const body = s.slice(a, b);
    const set = body.indexOf('halfClicked = move.substring(0, 2);'), wait = body.indexOf('await promiseTimeout(dueSecond)');
    ok('click pair: halfClicked is set before the between-clicks wait and cleared after the to-click', set > 0 && set < wait && /halfClicked = null;\s*\/\/ both clicks landed/.test(body));
}
// ---- audit 3.1.328 CLICK-5: overlays follow the ChessBase canvas board too ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(s, 'boardPlace') + '\n';
    const c = vm.createContext({window: {scrollX: 0, scrollY: 0}, Math, getOrientation: () => 'white',
        clickableBoardBounds: () => ({left: 10, top: 20, width: 400, height: 400}), getBoard: () => undefined});
    vm.runInContext(fnText, c);
    ok('boardPlace measures through clickableBoardBounds (ChessBase has no board element)', vm.runInContext('boardPlace()', c) === '10,20,400,400white', vm.runInContext('boardPlace()', c));
    ok('the hint key measures the same way', /const r = region \? null : clickableBoardBounds\(\);/.test(s));
}
// ---- audit 3.1.328 SCRAPE-2: a chess.com game with Autoplay on is scraped to the latest move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(s, 'scrapePositionFen') + '\n';
    const node = (san, sel) => { const m = {innerText: san, lastElementChild: null, classList: {contains: () => false}}; return {m, w: {lastElementChild: m}}; };
    const n = ['e4', 'e5', 'Nf3'].map(x => node(x));
    const c = vm.createContext({site: 'chesscom', config: {autoplay: true, simon_says_mode: false}, location: {pathname: '/game/123'},
        CC_GAME_PATH: /^\/(game|play)(\/|$)/, isChesscomVariants: () => false, chesscomGameOver: () => false, getSelectedMoveRecord: () => n[0].m, getMoveRecords: () => n.map(x => x.w), figurineSan: (a, b) => b});
    vm.runInContext(fnText, c);
    ok('chess.com game, Autoplay on, stepped back: the scrape reads to the latest move', vm.runInContext('scrapePositionFen()', c) === 'e4*****e5*****Nf3*****', vm.runInContext('scrapePositionFen()', c));
    c.config.autoplay = false;
    ok('...with Autoplay off it still follows the viewed move (history review)', vm.runInContext('scrapePositionFen()', c) === 'e4*****');
    c.config.autoplay = true; c.location.pathname = '/analysis';
    ok('...and on an analysis page too', vm.runInContext('scrapePositionFen()', c) === 'e4*****');
}
// ---- audit 3.1.328 SCRAPE-3: a lichess castle with a number, glyph or eval keeps its place ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(s, 'hasSanText') + '\n';
    const c = vm.createContext({}); vm.runInContext(fnText, c);
    const mv = (text, san) => ({textContent: text, querySelector: q => q === 'san' && san ? {textContent: san} : null});
    const f = el => vm.runInContext('hasSanText', c)(el);
    ok('castle with inline number, glyph or eval counts as a move', f(mv('12.O-O', 'O-O')) && f(mv('O-O?!', 'O-O')) && f(mv('O-O-O+0.4', 'O-O-O')));
    ok('a plain castle, a normal move and a result line are judged as before', f(mv('O-O')) && f(mv('Nf3')) && !f(mv('1-0')));
}
// ---- audit 3.1.328 SCRAPE-4: a lichess pieces-only scrape ships the last move for the ep right ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = declSrc(s, 'scrapePositionPuz') + '\n';
    const sq = (f, r) => ({style: {transform: `translate(${(f - 1) * 50}px, ${(8 - r) * 50}px)`}});
    const pc = (c, t, f, r) => ({classList: Object.assign([c, t], {contains: () => false}), style: sq(f, r).style});
    let hl = [sq(4, 7), sq(4, 5)];
    const ctx = vm.createContext({site: 'lichess', isAnimating: () => false, animationStalled: () => false,
        getBoard: () => ({getBoundingClientRect: () => ({width: 400})}), getOrientation: () => 'white', getTurn: () => 'w',
        getPieces: () => [pc('white', 'king', 5, 1), pc('black', 'king', 5, 8), pc('black', 'pawn', 4, 5), pc('white', 'pawn', 5, 5)],
        getLastMoveHighlights: () => hl, document: {querySelector: () => null}, Math, Number, String});
    vm.runInContext(span, ctx);
    const r1 = vm.runInContext('scrapePositionPuz()', ctx);
    ok('lichess Storm/Racer: d7-d5 just played ships lm-d7d5', /lm-d7d5\*{5}$/.test(r1), r1);
    hl = [sq(4, 5), sq(4, 4)];
    const r2 = vm.runInContext('scrapePositionPuz()', ctx);
    ok('...and a highlight whose destination is empty ships no last move', !/lm-/.test(r2), r2);
}
// ---- audit 3.1.328 PAGE-2: keys typed into a panel input do not reach the site ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ovl = ['getOverlayRoot', 'isTextEntry'].map(n => declSrc(cs, n)).join('\n');
    const handlers = {};
    const root = {activeElement: null, addEventListener: (t, f) => { (handlers[t] ||= []).push(f); }};
    const c = vm.createContext({overlayRoot: null, overlayHost: null,
        document: {createElement: () => ({isConnected: true, attachShadow: () => root}), body: {appendChild() {}}}});
    vm.runInContext(ovl + '\n; getOverlayRoot();', c);
    const fire = (type, focused) => { root.activeElement = focused; let stopped = false; for (const f of handlers[type] || []) f({stopPropagation: () => { stopped = true; }}); return stopped; };
    ok('keydown/keyup/keypress in the FEN box stop at the panel root',
       ['keydown', 'keyup', 'keypress'].every(t => fire(t, {tagName: 'INPUT'})) && fire('keydown', {tagName: 'TEXTAREA'}));
    ok('a focused panel button, or nothing focused, lets the key through to the site',
       !fire('keydown', {tagName: 'BUTTON'}) && !fire('keydown', null));
}
// ---- audit 3.1.328 PAGE-6: the m9 rendezvous takes only the host's own probe type ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = cs.indexOf('let ttState = null, ttSid = null;'), b = cs.indexOf('const puzzleCaptures = new Map();', a);
    const run = (host) => {
        const listening = [], sent = [];
        // a puzzle route: on lichess the puz type is taken only where its listener went on (DIRECT-3)
        const c = vm.createContext({location: {hostname: host, pathname: '/training'}, JSON, puzSid: null, config: null, schedulePush() {}, acceptPuzzleCaptures() {},
            CustomEvent: function (n) { this.type = n; }, chrome: {storage: {local: {get: (k, cb) => cb({puzzle_capture: 'true'})}}},
            document: {addEventListener: (n) => listening.push(n), dispatchEvent: (e) => sent.push(e.type)}});
        vm.runInContext(cs.slice(a, b), c);
        for (const t of ['puz', 'tt', 'cb']) vm.runInContext(`onProbeAnnounce({detail: JSON.stringify({t: '${t}', s: 'x${t}'})})`, c);
        return {listening, sent};
    };
    const tt = run('taketaketake.com'), cb = run('tactics.chessbase.com'), li = run('lichess.org');
    ok('TakeTakeTake wires only tt, and answers no puz replay', tt.listening.includes('xtts') && !tt.listening.some(n => /^x(puz|cb)/.test(n)) && tt.sent.length === 0, tt);
    ok('ChessBase wires only cb', cb.listening.includes('xcbs') && !cb.listening.some(n => /^x(puz|tt)/.test(n)) && cb.sent.length === 0, cb);
    ok('lichess on a puzzle route with Puzzle Capture still takes puz and replays on it, and nothing else', li.listening.includes('xpuzp') && li.sent.includes('xpuzr') && !li.listening.some(n => /^x(tt|cb)/.test(n)), li);
}
// ---- audit 3.1.329 CLICK-3: a 4PC move held back is held before the from-click only ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(s, 'SQ4') + '\n' + declSrc(s, 'simulateMove4PC') + '\n';
    const c = vm.createContext({console: {warn() {}}, Math, RegExp, Promise, clicks: [], asks: [],
        window: {innerHeight: 800}, DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h, left: x, top: y}); }});
    vm.runInContext(`var config = {think_time: 0, think_variance: 0, move_time: 0, move_variance: 0}, moveGen = 1, deferredWhileHidden = false, heldAt = [];
        function dropMove() {} function bgLogAlways() {} async function warmClicker() {} function promiseTimeout() { return Promise.resolve(); }
        function fourPCGeometry() { return {size: 10}; } function fourPCSquareXY(sq) { return {x: sq.charCodeAt(0), y: parseInt(sq.slice(1))}; }
        var FOURPC_LAND_MS = 60, fourPCLandMiss = {};
        function fourPCBoard() { return clicks.length > 1 ? {} : {d2: 1}; }   // the piece has left after both clicks
        async function promote4PC() {}
        async function simulateClickSquare(r) { clicks.push(r.x); }
        function moveHeldBack() { asks.push(clicks.length); return heldAt.includes(clicks.length) ? 'hidden' : null; }
        ${fnText}`, c);
    (async () => {
        // the tab goes hidden after the from-click: the pair is finished, nothing is deferred
        vm.runInContext('heldAt = [1]', c);
        await vm.runInContext(`simulateMove4PC('d2d4', 0, 1)`, c);
        ok('CLICK-3: hidden between the clicks, the 4PC move still completes both clicks and is not deferred (no half-played move)',
           c.clicks.length === 2 && vm.runInContext('deferredWhileHidden', c) === false && c.asks.join() === '0', {clicks: c.clicks, asks: c.asks});
        // hidden before the from-click: nothing is clicked, and the move is deferred for the return
        c.clicks.length = 0; c.asks.length = 0;
        vm.runInContext('heldAt = [0]', c);
        await vm.runInContext(`simulateMove4PC('d2d4', 0, 1)`, c);
        ok('...hidden after the think, before the from-click: no click, deferred for resumeIfDeferred',
           c.clicks.length === 0 && vm.runInContext('deferredWhileHidden', c) === true, {clicks: c.clicks});
    })().catch(e => { fails++; console.log('FAIL CLICK-3 check threw: ' + (e && e.stack || e)); });
}
// ---- FOURPC-LAND-1: a 4PC move that did not land is pushed again (the panel dedupes the unchanged FEN4) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const run = async (lands, times = 1, move = 'd2d4', picked = true) => {
        const c = vm.createContext({console: {warn() {}}, Math, RegExp, Promise, JSON, Date, setTimeout, repushes: 0,
            window: {innerHeight: 800}, DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h, left: x, top: y}); }});
        vm.runInContext(`var config = {think_time: 0, think_variance: 0, move_time: 0, move_variance: 0}, moveGen = 1, deferredWhileHidden = false, board = {d2: {seat: 'r', type: 'P'}};
            var FOURPC_LAND_MS = 60, FOURPC_LAND_RETRIES = 2, fourPCLandMiss = {key: null, n: 0}, lastPushKey = 'k';   // scaled down from 2 s
            function dropMove() {} function bgLogAlways() {} async function warmClicker() {} function promiseTimeout(ms) { return new Promise(r => setTimeout(r, 1)); }
            function fourPCGeometry() { return {size: 10}; } function fourPCSquareXY(sq) { return {x: sq.charCodeAt(0), y: parseInt(sq.slice(1))}; }
            function fourPCBoard() { return board; } async function promote4PC() { return ${picked} ? undefined : false; } function moveHeldBack() { return null; }
            function repushAsResume() { repushes++; }
            var nclick = 0; async function simulateClickSquare() { if (++nclick === 2 && ${lands}) board = {d4: board.d2}; }   // the to-click lands it
            ${declSrc(s, 'SQ4')}
            ${declSrc(s, 'simulateMove4PC')}`, c);
        for (let i = 0; i < times; i++) { vm.runInContext('nclick = 0; board = {d2: {seat: "r", type: "P"}}', c); await vm.runInContext(`simulateMove4PC('${move}', 0, 1)`, c); }
        return c.repushes;
    };
    ok('FOURPC-LAND-1: a 4PC move whose piece left its square is done (no re-push)', await run(true) === 0);
    ok('FOURPC-LAND-1: a 4PC click that was lost is pushed again as a resume (the turn sat for good)', await run(false) === 1);
    ok('FOURPC-LAND-1: ...at most twice for one move on one board (a refused move is not clicked for good)', await run(false, 5) === 2);
    ok('FOURPC-LAND-1: a promotion whose picker was not found is left to you (no click over your pick)', await run(false, 1, 'd2d4q', false) === 0);
})().catch(e => { fails++; console.log('FAIL FOURPC-LAND-1 threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.329 SCRAPE-2: only a real Chess960 start is captured off lichess (replaces the 3.1.328 SCRAPE-1 block) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const i = s.indexOf('let seen960Start = null;'), j = s.indexOf('function readStartPos(url) {');
    const c = vm.createContext({Date, written: [], board: null, startPosKey: () => 'k', isChesscomVariants: () => false,
        writeStartPos: (k, v) => c.written.push([k, v.position]), scrapePositionPuz: () => { if (c.board === 'throw') throw new Error('x'); return c.board; }});
    try { vm.runInContext(declSrc(s, 'DEFAULT_POSITION') + s.slice(i, j) + ';this.seen = () => seen960Start;', c); } catch (e) { console.log('slice threw: ' + e.message); }
    // a chess.com scrape: h-file first, any turn, maybe a last-move token. `moves` edits the board.
    const scrape = (back, moves = {}, turn = 'b', extra = '') => {
        const b = {};
        for (let f = 0; f < 8; f++) {
            const F = 'abcdefgh'[f];
            b[F + '1'] = back[f]; b[F + '2'] = 'P'; b[F + '7'] = 'p'; b[F + '8'] = back[f].toLowerCase();
        }
        for (const [sq, pc] of Object.entries(moves)) { if (pc) b[sq] = pc; else delete b[sq]; }
        let out = turn + '*****';
        for (const sq of Object.keys(b).sort((x, y) => y[0].localeCompare(x[0]) || y[1] - x[1])) {
            const pc = b[sq];
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${sq}*****`;
        }
        return out + extra;
    };
    const cap = (str) => { c.board = str; try { vm.runInContext('capture960Start()', c); } catch (e) { return 'threw ' + e.message; } return null; };
    const seen = () => { try { return c.seen(); } catch (e) { return 'threw'; } };
    const DP = vm.runInContext('DEFAULT_POSITION', c);
    cap(scrape('NRKBBQRN'));
    const first = seen();
    ok('960 at move 0: the board is kept, in DEFAULT_POSITION\'s order with White to move, written once',
       typeof first === 'string' && first.startsWith('w*****b-n-a8*****b-r-b8*****') && /w-n-h1\*\*\*\*\*$/.test(first) && c.written.length === 1, [first, c.written.length]);
    cap(scrape('NRKBBQRN'));
    ok('...the same start again is not rewritten', c.written.length === 1, c.written.length);
    cap(scrape('NRKBBQRN', {e7: null, e5: 'p'}, 'w'));
    ok('Black premoved e5 before White moved (list still empty): not a start, the capture is kept', seen() === first && c.written.length === 1, seen());
    cap(scrape('NRKBBQRN', {e2: null, e4: 'P'}, 'b', 'lm-e2e4*****'));
    ok('White\'s first move painted before the list has it: not a start', seen() === first && c.written.length === 1, seen());
    cap(scrape('NRKBBQRN', {h1: null, g3: 'N'}));
    ok('a knight out from the back rank: not a start', seen() === first);
    cap('throw');
    ok('a torn read keeps what was captured', seen() === first);
    cap(scrape('BNBRKNRQ'));   // bishops on a1 and c1: the same colour
    ok('bishops on one colour: not a 960 start', seen() === first);
    cap(scrape('KRNBBNRQ'));
    ok('king outside the rooks: not a 960 start', seen() === first);
    cap(scrape('RNBQKBNR'));
    ok('position 518 scraped h-file first is filed as exactly DEFAULT_POSITION, replacing the older start',
       seen() === DP && c.written.length === 2 && c.written[1][1] === DP, [seen(), c.written.length]);
    ok('the var scrape only uses a stored start off lichess when it is a 960 start',
       /\(\(site === 'lichess'\) \? stored : chess960Start\(puzBoard\(stored\)\)\)\s*\|\| \(site !== 'lichess' && seen960Start\) \|\| DEFAULT_POSITION/.test(s));
}
// ---- audit 3.1.329 SCRAPE-1: a /variants/chess960 start is read off the variants board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const fn = (name) => declSrc(s, name) + '\n';
    const SQ = 50;
    let pieces = [];
    const sprite = (hex) => `url("data:image/svg+xml;base64,${Buffer.from(`<svg><path fill="${hex}"/></svg>`).toString('base64')}")`;
    const c = vm.createContext({Date, Math, String, parseFloat, written: [],
        atob: (x) => Buffer.from(x, 'base64').toString('binary'),
        getComputedStyle: (p) => ({backgroundImage: sprite(p.light ? '#f8f8f8' : '#202020')}),
        getBoard: () => ({getBoundingClientRect: () => ({width: 8 * SQ, height: 8 * SQ})}),
        isChesscomVariants: () => true, getMoveRecords: () => [], location: {pathname: '/variants/chess960/game/1'}, startPosKey: () => 'k', writeStartPos: (k, v) => c.written.push([k, v.position]),
        scrapePositionPuz: () => { throw new Error('the main-site reader was used'); },
        document: {querySelector: () => null, querySelectorAll: (sel) => sel === 'svg' ? [] : pieces.filter(p => !(/:not\(\[data-dead\]\)/.test(sel) && p.attrs['data-dead'] !== undefined))}});
    try {
        vm.runInContext(declSrc(s, 'DEFAULT_POSITION') + declSrc(s, 'CC_VARIANTS_COLORS') + fn('variants960Board')
            + ['getChesscomVariantsOrientation', 'variantsSide', 'variantsMen', 'variantsSideFromList', 'variantsSideByHeight', 'variantsPliesShown', 'labelGeometry', 'spriteLightness'].map(fn).join('') + cut('let seen960Start = null;', 'function readStartPos(url) {')
            + ';this.seen = () => seen960Start;', c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    // a variants 960 start: pieces positioned only by transform, per-game colour codes, plus a captured
    // piece and a bank piece that must be ignored
    const lay = (back, {black = false, codes = ['5', '6'], frac = 0} = {}) => {
        pieces = [];
        const put = (f, r, pc) => {
            const col = black ? 7 - f : f, row = black ? r - 1 : 8 - r;
            const w = pc === pc.toUpperCase();
            const attrs = {'data-piece': pc.toUpperCase(), 'data-color': w ? codes[0] : codes[1], style: `transform: translate(${col * SQ + frac}px, ${row * SQ}px);`};
            pieces.push({attrs, light: w, getAttribute: (n) => attrs[n]});
        };
        for (let f = 0; f < 8; f++) { put(f, 1, back[f]); put(f, 2, 'P'); put(f, 7, 'p'); put(f, 8, back[f].toLowerCase()); }
        const dead = {'data-piece': 'Q', 'data-color': codes[0], 'data-dead': '', style: `transform: translate(${3 * SQ}px, ${4 * SQ}px);`};
        const bank = {'data-piece': 'N', 'data-color': codes[1], style: `transform: translate(${-2 * SQ}px, ${3 * SQ}px);`};
        pieces.push({attrs: dead, getAttribute: (n) => dead[n]}, {attrs: bank, getAttribute: (n) => bank[n]});
    };
    const cap = () => { try { vm.runInContext('capture960Start()', c); } catch (e) { return e.message; } return null; };
    const seen = () => { try { return c.seen(); } catch (e) { return 'threw'; } };
    lay('NRKBBQRN', {frac: 17});
    cap();
    ok('pieces still sliding in: nothing captured, the next scrape retries', seen() === null, seen());
    lay('NRKBBQRN');
    const err = cap();
    const one = seen();
    ok('variants 960, White at the bottom (codes 5/6): the start is read off the transforms, not the main-site reader',
       err === null && typeof one === 'string' && one.startsWith('w*****b-n-a8*****b-r-b8*****b-k-c8*****') && one.includes('w-k-c1*****') && c.written.length === 1, [err, one]);
    lay('BQNRKRNB', {black: true, codes: ['7', '9']});
    cap();
    const two = seen();
    ok('...Black at the bottom with per-game colour codes: same files and ranks, colours by half',
       typeof two === 'string' && two.startsWith('w*****b-b-a8*****b-q-b8*****b-n-c8*****b-r-d8*****b-k-e8') && two.includes('w-b-h1*****') && c.written.length === 2, two);
    lay('NRKBBQRN');
    pieces = pieces.filter(p => !(p.attrs.style.includes(`${4 * SQ}px, ${6 * SQ}px`)));   // e2 gone
    pieces.push({attrs: {'data-piece': 'P', 'data-color': '5', style: `transform: translate(${4 * SQ}px, ${4 * SQ}px);`}, getAttribute(n) { return this.attrs[n]; }});
    cap();
    ok('...a board already a move in (e4) is not a start: the last capture stays', seen() === two && c.written.length === 2, seen());
}
// ---- audit 3.1.329 SCRAPE-3: a FINISHED chess.com game follows the viewed move even with Autoplay on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['RESULT_IN_TEXT', 'chesscomGameOver', 'scrapePositionFen'].map(n => declSrc(s, n)).join('\n') + '\n';
    const node = (san) => { const m = {innerText: san, lastElementChild: null, classList: {contains: () => false}}; return {m, w: {lastElementChild: m}}; };
    const n = ['e4', 'e5', 'Nf3'].map(x => node(x));
    let modal = false, listText = '';
    const c = vm.createContext({site: 'chesscom', config: {autoplay: true, simon_says_mode: false}, location: {pathname: '/game/live/123'},
        CC_GAME_PATH: /^\/(game|play)(\/|$)/, isChesscomVariants: () => false, getSelectedMoveRecord: () => n[0].m, getMoveRecords: () => n.map(x => x.w), figurineSan: (a, b) => b,
        document: {querySelector: (sel) => (modal && /game-over-modal/.test(sel)) ? {} : null}, knownMoveContainer: () => ({textContent: listText})});
    try { vm.runInContext(span, c); } catch (e) { console.log('slice threw: ' + e.message); }
    const run = () => { try { return vm.runInContext('scrapePositionFen()', c); } catch (e) { return 'threw ' + e.message; } };
    listText = ' 1. e4 e5 2. Nf3 ';
    ok('live game, Autoplay on, stepped back: still read to the latest move', run() === 'e4*****e5*****Nf3*****', run());
    listText = ' 1. e4 e5 2. Nf3 1-0 ';
    ok('finished game (a result in the move list), Autoplay on: follows the viewed move', run() === 'e4*****', run());
    listText = ' 1. e4 e5 2. Nf3 ½-½ ';
    ok('...a draw result too', run() === 'e4*****', run());
    listText = ' 1. e4 e5 2. Nf3 '; modal = true;
    ok('...and while the game-over modal is up', run() === 'e4*****', run());
    modal = false; listText = ' 1. e4 d5 2. exd5 Qxd5 3. Nc3 Qa5 4. d4 c6 5. Nf3 Bf5 10. O-O-O ';
    ok('ordinary SANs and move numbers never read as a result', run() === 'e4*****e5*****Nf3*****', run());
    const fx = fs.readFileSync(ROOT + '/test/fixtures/chesscom-game.html', 'utf8');
    const live = fx.slice(fx.indexOf('<wc-simple-move-list'), fx.indexOf('</wc-simple-move-list>')).replace(/<[^>]*>/g, ' ');
    let rx = null; try { rx = vm.runInContext('RESULT_IN_TEXT', c); } catch (e) { /* old code: no such check */ }
    ok('the fixture\'s game in progress reads as live', !!rx && !rx.test(live));
}
// ---- audit 3.1.329 PAGE-3: the scrape-storm trace line carries the route shape, never the game id ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ps = panelSource();
    const fnText = declSrc(cs, 'scrapeStorming') + '\n';
    const pspan = ['DIAG_ROUTE_WORDS', 'diagnostics_path_shape'].map(n => declSrc(ps, n)).join('\n') + '\n';
    const logged = [];
    const c = vm.createContext({Date, location: {pathname: '/game/live/123456789'}, site: 'chesscom',
        bgLogAlways: (...a) => logged.push(a), scrapeThrottledUntil: 0, scrapeTimes: [],
        SCRAPE_BURST_MAX: 2, SCRAPE_COOLDOWN_MS: 1000});
    vm.runInContext(pspan.replace(/^const /, 'var ') + fnText, c);
    for (let k = 0; k < 4; k++) vm.runInContext('scrapeStorming()', c);
    const line = JSON.stringify(logged);
    ok('PAGE-3: a scrape storm on a game page logs the route shape, not the game id',
       logged.length === 1 && logged[0][1].path === '/game/live/<id>' && !/123456789/.test(line), logged);
}
// ---- audit 3.1.329 PAGE-5: paste, input and composition events from a panel input stop at the panel root ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ovl = ['getOverlayRoot', 'isTextEntry'].map(n => declSrc(cs, n)).join('\n');
    const handlers = {};
    const root = {activeElement: null, addEventListener: (t, f) => { (handlers[t] ||= []).push(f); }};
    const c = vm.createContext({overlayRoot: null, overlayHost: null,
        document: {createElement: () => ({isConnected: true, attachShadow: () => root}), body: {appendChild() {}}}});
    vm.runInContext(ovl + '\n; getOverlayRoot();', c);
    const fire = (type, focused) => { root.activeElement = focused; let stopped = false; for (const f of handlers[type] || []) f({stopPropagation: () => { stopped = true; }}); return stopped; };
    const types = ['beforeinput', 'input', 'paste', 'cut', 'copy', 'compositionstart', 'compositionupdate', 'compositionend'];
    const leaked = types.filter(t => !fire(t, {tagName: 'INPUT'}));
    ok('PAGE-5: text, clipboard and composition events from a focused panel input stop at the root', leaked.length === 0, leaked);
    ok('PAGE-5: ...and pass when nothing editable in the panel has focus', types.every(t => !fire(t, {tagName: 'BUTTON'}) && !fire(t, null)));
}
// ---- audit 3.1.329 X2-2: off lichess a Chess960 start is filed only under a page that names one game ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    const back = 'NRKBBQRN';
    let board = 'b*****';   // a chess.com scrape of a 960 start, h-file first
    for (const F of 'hgfedcba') for (const r of [8, 7, 2, 1]) {
        const pc = r === 8 ? back['abcdefgh'.indexOf(F)].toLowerCase() : r === 7 ? 'p' : r === 2 ? 'P' : back['abcdefgh'.indexOf(F)];
        board += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${F}${r}*****`;
    }
    let saved = [];   // the site's stored cache, shared by every document
    // one document of the page at `path`: what the 960 var scrape would start from
    const doc = (path, capture) => {
        const c = vm.createContext({Date, site: 'chesscom', location: {pathname: path, search: '', href: 'https://www.chess.com' + path},
            siteValues: {cache: saved}, saveSiteValue: (k, v) => { saved = v; }, isChesscomVariants: () => false, scrapePositionPuz: () => board});
        try {
            vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
                + ';startPosCache = loadStartPosCache();', c);
            if (capture) vm.runInContext('capture960Start()', c);
            return vm.runInContext('chess960Start(puzBoard(readStartPos(startPosKey())?.position)) || seen960Start || null', c);
        } catch (e) { return 'threw ' + e.message; }
    };
    const start = doc('/play/online', true);
    ok('X2-2: at move 0 on a page hosting many games the start is used in this document', typeof start === 'string' && start.startsWith('w*****b-n-a8'), start);
    ok('X2-2: ...but a later document there (the next game, joined after move 0) does not inherit it', doc('/play/online', false) === null, doc('/play/online', false));
    saved = [{key: 'https://www.chess.com/play/online', value: {position: start, timestamp: 1}}];
    ok('X2-2: ...nor a start an older version filed under that href', doc('/play/online', false) === null);
    saved = [];
    doc('/game/live/123456', true);
    ok('X2-2: a game page files its start and a reload of THAT game reads it back', doc('/game/live/123456', false) === start);
    ok('X2-2: ...another game page does not', doc('/game/live/987654', false) === null);
    ok('X2-2: variants game pages name one game too', doc('/variants/chess960/game/4567', true) === start && doc('/variants/chess960/game/4567', false) === start
       && doc('/variants/chess960', false) === null);
}
// ---- audit 3.1.329 X2-3: the in-document Chess960 capture is dropped when the page moves to another game ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    // the real var-scrape 960 branch, run as one scrape
    const branch = cut("if (config.variant === 'fischerandom') {", "\n        let moves = getMoveRecords();");
    const board = (back) => {
        let out = 'b*****';
        for (const F of 'hgfedcba') for (const r of [8, 7, 2, 1]) {
            const k = back['abcdefgh'.indexOf(F)];
            const pc = r === 8 ? k.toLowerCase() : r === 7 ? 'p' : r === 2 ? 'P' : k;
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${F}${r}*****`;
        }
        return out;
    };
    const c = vm.createContext({Date, site: 'chesscom', config: {variant: 'fischerandom'}, location: {pathname: '/', search: '', href: ''},
        siteValues: {cache: []}, saveSiteValue: () => {}, isChesscomVariants: () => false, moves: [], cur: '',
        getMoveRecords: () => c.moves, scrapePositionPuz: () => c.cur});
    try {
        vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
            + ';startPosCache = loadStartPosCache();\nthis.scrape = () => { let res; ' + branch + ' return res; };', c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    const go = (path, moves, back) => {
        c.location.pathname = path; c.location.href = 'https://www.chess.com' + path;
        c.moves = moves ? ['m'] : []; if (back) c.cur = board(back);
        try { return c.scrape().split('&*****')[0]; } catch (e) { return 'threw ' + e.message; }
    };
    const DP = vm.runInContext('DEFAULT_POSITION', c);
    const A = go('/play/online', false, 'NRKBBQRN');
    ok('X2-3: a lobby capture at move 0 is the start', A.startsWith('w*****b-n-a8*****b-r-b8*****b-k-c8'), A);
    ok('X2-3: ...and survives the URL becoming the game page once the game begins', go('/game/live/111', true) === A);
    ok('X2-3: another game page joined mid-game does not inherit it (no start known: the standard array)', go('/game/live/222', true) === DP, go('/game/live/222', true));
    ok('X2-3: a game page that saw its own move 0 uses its own start', go('/game/live/333', false, 'BQNRKRNB') !== A && go('/game/live/333', true).startsWith('w*****b-b-a8*****b-q-b8'));
    go('/game/live/333/', true);
    ok('X2-3: a trailing slash is the same game', go('/game/live/333', true).startsWith('w*****b-b-a8*****b-q-b8'));
    ok('X2-3: leaving the game for the lobby drops it: a lobby game joined mid-game is not given it', go('/play/online', true) === DP);
    ok('X2-3: back on a game page that filed its start, that start is read again', go('/game/live/333', true).startsWith('w*****b-b-a8*****b-q-b8'));
}
// ---- audit 3.1.329 X3-1: a page naming no game drops the Chess960 capture when the move list empties ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    // the real var-scrape 960 branch, run as one scrape
    const branch = cut("if (config.variant === 'fischerandom') {", "\n        let moves = getMoveRecords();");
    // a chess.com scrape (h-file first) of the start `back`, with an optional [from, to] already moved
    const board = (back, mv) => {
        let out = 'b*****';
        for (const F of 'hgfedcba') for (const r of [8, 7, 2, 1]) {
            const k = back['abcdefgh'.indexOf(F)];
            const pc = r === 8 ? k.toLowerCase() : r === 7 ? 'p' : r === 2 ? 'P' : k;
            const sq = (mv && mv[0] === F + r) ? mv[1] : F + r;
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${sq}*****`;
        }
        return out;
    };
    const c = vm.createContext({Date, site: 'chesscom', config: {variant: 'fischerandom'}, location: {pathname: '/', search: '', href: ''},
        siteValues: {cache: []}, saveSiteValue: () => {}, isChesscomVariants: () => false, moves: [], cur: '',
        getMoveRecords: () => c.moves, scrapePositionPuz: () => c.cur});
    try {
        vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
            + ';startPosCache = loadStartPosCache();\nthis.scrape = () => { let res; ' + branch + ' return res; };', c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    const go = (plies, cur) => {
        c.location.pathname = '/play/computer'; c.location.href = 'https://www.chess.com/play/computer';
        c.moves = Array(plies).fill('m'); if (cur) c.cur = cur;
        try { return c.scrape().split('&*****')[0]; } catch (e) { return 'threw ' + e.message; }
    };
    const DP = vm.runInContext('DEFAULT_POSITION', c);
    const A = go(0, board('NRKBBQRN'));
    ok('X3-1: game 1 on Play Computer: its move-0 board is the start', A.startsWith('w*****b-n-a8*****b-r-b8*****b-k-c8'), A);
    ok('X3-1: ...and stays it through the game', go(1, board('NRKBBQRN', ['e2', 'e4'])) === A && go(30) === A);
    ok('X3-1: a takeback is the same game: the start is kept', go(29) === A && go(27) === A);
    ok('X3-1: game 2 with a premove on its move-0 board: the list emptied, so game 1\'s start is not used',
       go(0, board('BQNRKRNB', ['d2', 'd4'])) === DP, go(0));
    ok('X3-1: ...nor later in game 2', go(1) === DP && go(6) === DP, go(6));
    go(9);
    ok('X3-1: game 3 whose list lags the board (empty while move 1 is on it) gets no borrowed start either',
       go(0, board('RKRNNQBB', ['f2', 'f3'])) === DP && go(2) === DP, go(2));
    ok('X3-1: game 4 seen at move 0 uses its own start, as before', go(0, board('QRKRBBNN')).startsWith('w*****b-q-a8*****b-r-b8')
       && go(4).startsWith('w*****b-q-a8*****b-r-b8'));
    ok('X3-1: a takeback to move 0 re-reads the same start', go(0, board('QRKRBBNN')).startsWith('w*****b-q-a8') && go(1).startsWith('w*****b-q-a8'));
}
// ---- audit 3.1.329 X3-2: a lobby Chess960 capture is filed under the game page the URL becomes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    // the real var-scrape 960 branch, run as one scrape
    const branch = cut("if (config.variant === 'fischerandom') {", "\n        let moves = getMoveRecords();");
    const board = (back) => {
        let out = 'b*****';
        for (const F of 'hgfedcba') for (const r of [8, 7, 2, 1]) {
            const k = back['abcdefgh'.indexOf(F)];
            const pc = r === 8 ? k.toLowerCase() : r === 7 ? 'p' : r === 2 ? 'P' : k;
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${F}${r}*****`;
        }
        return out;
    };
    let saved = [];   // the site's stored cache, shared by every document
    // a new document (a page load); doc.go(path, plies, board) is one scrape in it
    const doc = () => {
        const c = vm.createContext({Date, site: 'chesscom', config: {variant: 'fischerandom'}, location: {pathname: '/', search: '', href: ''},
            siteValues: {cache: saved}, saveSiteValue: (k, v) => { saved = v; }, isChesscomVariants: () => false, moves: [], cur: '',
            getMoveRecords: () => c.moves, scrapePositionPuz: () => c.cur});
        try {
            vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
                + ';startPosCache = loadStartPosCache();\nthis.scrape = () => { let res; ' + branch + ' return res; };', c);
        } catch (e) { console.log('slice threw: ' + e.message); }
        c.go = (path, plies, back) => {
            c.location.pathname = path; c.location.href = 'https://www.chess.com' + path;
            c.moves = Array(plies).fill('m'); if (back) c.cur = board(back);
            try { return c.scrape().split('&*****')[0]; } catch (e) { return 'threw ' + e.message; }
        };
        return c;
    };
    const d1 = doc();
    const DP = vm.runInContext('DEFAULT_POSITION', d1);
    const A = d1.go('/play/online', 0, 'NRKBBQRN');
    ok('X3-2: a lobby capture at move 0 is the start', A.startsWith('w*****b-n-a8*****b-r-b8*****b-k-c8'), A);
    ok('X3-2: ...and is used once the URL becomes the game page', d1.go('/game/live/123', 1) === A);
    ok('X3-2: a reload of that game reads the lobby capture back', doc().go('/game/live/123', 7) === A, doc().go('/game/live/123', 7));
    ok('X3-2: ...under that game only', doc().go('/game/live/124', 7) === DP);
    // a game page that already holds its own start keeps it
    const d2 = doc();
    const B = d2.go('/game/live/777', 0, 'BQNRKRNB');
    const d3 = doc();
    d3.go('/play/online', 0, 'NRKBBQRN');
    d3.go('/game/live/777', 3);
    ok('X3-2: a start already filed under the game page is not overwritten', doc().go('/game/live/777', 5) === B && B !== A, doc().go('/game/live/777', 5));
    // nothing held: nothing filed
    const d4 = doc();
    d4.go('/play/online', 12, 'NRKBBQRN');
    d4.go('/game/live/555', 13);
    ok('X3-2: a lobby with no capture files nothing', doc().go('/game/live/555', 13) === DP);
    // game page -> game page is not this case (X2-3 drops the capture there)
    const d5 = doc();
    d5.go('/game/live/601', 0, 'RKRNNQBB');
    d5.go('/game/live/602', 4);
    ok('X3-2: one game page to another files nothing', doc().go('/game/live/602', 4) === DP);
    // the lobby's last game ended and the next one opens its game page with its move 0 missed
    const d6 = doc();
    d6.go('/play/online', 0, 'QRKRBBNN');
    d6.go('/play/online', 40);
    d6.cur = board('NRKBBQRN').replace('w-p-e2', 'w-p-e4');   // a premove on the new game's move-0 board
    d6.go('/game/live/701', 0);
    ok('X3-2: a list that emptied with the URL change is a new game: the old game\'s start is not filed under it',
       doc().go('/game/live/701', 2) === DP, doc().go('/game/live/701', 2));
}
// ---- audit 3.1.330 SCRAPEB-2: move 0 of a lichess From Position game ships the page's stated start ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({Date, site: 'lichess', location: {pathname: '/abcd1234', search: '', href: ''}, siteValues: {cache: []}, saveSiteValue: () => {}});
    vm.runInContext(fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8') + ';\n' + declSrc(csrc, 'DEFAULT_POSITION')
        + declSrc(csrc, 'fenToPuzString') + '\n' + csrc.slice(csrc.indexOf('function loadStartPosCache()'), csrc.indexOf('\n}\n', csrc.indexOf('function writeStartPos(')) + 3) + ';startPosCache = loadStartPosCache();', c);
    const START = '4k3/8/8/8/8/8/4P3/R3K3 b Q - 3 40';
    const start = vm.runInContext(`fenToPuzString(${JSON.stringify(START)})`, c);
    // the piece scrape of that board: turn guessed 'w', pieces in DOM order, no rights or counters
    const scraped = 'w*****w-r-a1*****w-p-e2*****w-k-e1*****b-k-e8*****';
    const on = (s) => { try { return vm.runInContext(`statedStartOnBoard(${JSON.stringify(s)})`, c); } catch (e) { return 'threw ' + e.message; } };
    vm.runInContext(`writeStartPos(startPosKey(), {position: ${JSON.stringify(start)}, timestamp: 1, stated: true})`, c);
    ok('SCRAPEB-2: at move 0 the page-stated start (Black to move, its rights and counters) replaces the piece scrape',
       on(scraped) === start && start.startsWith('b*****') && start.includes('cr-Q*****') && start.includes('mc-3-40*****'), on(scraped));
    ok('SCRAPEB-2: once a piece has moved the piece scrape stands', on('w*****w-r-a1*****w-p-e4*****w-k-e1*****b-k-e8*****') === null
       && on('w*****w-r-a1*****w-p-e2*****w-k-e1*****') === null && on(null) === null);
    vm.runInContext(`writeStartPos(startPosKey(), {position: ${JSON.stringify(start)}, timestamp: 1})`, c);
    ok('SCRAPEB-2: a start filed from a piece scrape (a Storm board, an older entry) is never used', on(scraped) === null);
    // what the scrape then ships is checked by running it, in page-moves.test.js (READ)
    ok('SCRAPEB-2: the page-read starts are marked stated',
       /\{position: fromPage, timestamp: Date\.now\(\), stated: true\}/.test(csrc) && /\{position: atStart, timestamp: Date\.now\(\), stated: true\}/.test(csrc));
}
// ---- audit 3.1.330 SCRAPEB-3: ChessBase Tactics is a puzzle page, so Puzzle Mode (and Auto-Next) stays on there ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'isPuzzlePage') + '\n';
    const isPuz = (site, pathname) => { const x = vm.createContext({site, location: {pathname}}); vm.runInContext(fnText, x); return vm.runInContext('isPuzzlePage()', x); };
    ok('SCRAPEB-3: tactics.chessbase.com is a puzzle page, like BlitzTactics', isPuz('chessbase', '/') === true && isPuz('blitztactics', '/') === true, isPuz('chessbase', '/'));
    ok('SCRAPEB-3: game pages still are not', isPuz('lichess', '/abcd1234') === false && isPuz('chesscom', '/game/live/1') === false && isPuz('taketaketake', '/') === false);
}
// ---- audit 3.1.330 SCRAPEB-4: a BlitzTactics pieces-only scrape ships the last move for the ep right too ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = declSrc(s, 'scrapePositionPuz') + '\n';
    const sq = (f, r) => ({style: {transform: `translate(${(f - 1) * 50}px, ${(8 - r) * 50}px)`}});
    const pc = (c, t, f, r) => ({classList: Object.assign([c, t], {contains: () => false}), style: sq(f, r).style});
    let hl = [sq(4, 7), sq(4, 5)], orient = 'white';
    const ctx = vm.createContext({site: 'blitztactics', isAnimating: () => false, animationStalled: () => false,
        getBoard: () => ({getBoundingClientRect: () => ({width: 400})}), getOrientation: () => orient, getTurn: () => 'w',
        getPieces: () => [pc('white', 'king', 5, 1), pc('black', 'king', 5, 8), pc('black', 'pawn', 4, 5), pc('white', 'pawn', 5, 5)],
        getLastMoveHighlights: () => hl, document: {querySelector: () => null}, Math, Number, String});
    vm.runInContext(span, ctx);
    const r1 = vm.runInContext('scrapePositionPuz()', ctx);
    ok('SCRAPEB-4: BlitzTactics, d7-d5 just played (.move-from/.move-to) ships lm-d7d5', /lm-d7d5\*{5}$/.test(r1), r1);
    hl = [sq(4, 5), sq(4, 4)];
    const r2 = vm.runInContext('scrapePositionPuz()', ctx);
    ok('SCRAPEB-4: ...a highlight whose destination is empty ships none', !/lm-/.test(r2), r2);
    // drawn from Black's side the same screen squares name the mirrored board squares (pieces too)
    orient = 'black'; hl = [sq(4, 7), sq(4, 5)];
    const r3 = vm.runInContext('scrapePositionPuz()', ctx);
    ok('SCRAPEB-4: ...and on a board drawn from Black\'s side the squares follow the orientation', /lm-e2e4\*{5}$/.test(r3) && /b-p-e4/.test(r3), r3);
}
// ---- audit 3.1.330 SCRAPEA-1: Autoplay never clicks onto a FINISHED chess.com game's board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['RESULT_IN_TEXT', 'chesscomGameOver', 'ccGameEnded', 'moveHeldBack'].map(n => declSrc(s, n)).join('\n') + '\n';
    let modal = false;
    const c = vm.createContext({site: 'chesscom', location: {pathname: '/game/live/123'}, CC_GAME_PATH: /^\/(game|play)(\/|$)/,
        isChesscomVariants: () => false, tabActive: () => true, listText: ' 1. e4 e5 2. Nf3 ',
        document: {querySelector: (sel) => (modal && /game-over-modal/.test(sel)) ? {} : null}});
    c.knownMoveContainer = () => ({textContent: c.listText});
    try {
        vm.runInContext('var config = {autoplay: true, background_play: false}, pendingManual = false;'
            + span, c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    const held = (manual = false) => { try { return vm.runInContext(`pendingManual = ${manual}; moveHeldBack()`, c); } catch (e) { return 'threw ' + e.message; } };
    ok('SCRAPEA-1: a live chess.com game with Autoplay on still plays', held() === null, held());
    c.listText = ' 1. e4 e5 2. Nf3 1-0 ';
    ok('SCRAPEA-1: a result in the move list holds the Autoplay click', held() === 'over', held());
    c.listText = ' 1. e4 e5 2. Nf3 '; modal = true;
    ok('SCRAPEA-1: ...and so does the game-over modal', held() === 'over', held());
    ok('SCRAPEA-1: a move asked for by hand still goes', held(true) === null, held(true));
    c.location.pathname = '/analysis/game/live/123';
    ok('SCRAPEA-1: only a /game or /play page is gated', held() === null, held());
    c.location.pathname = '/game/live/123'; c.isChesscomVariants = () => true;
    ok('SCRAPEA-1: ...not the variants boards, whose modal sits in the page from the start', held() === null, held());
    // chess.com's variants panel once the game is no longer live: replay controls, final standings
    const ended = {}; c.document.querySelector = sel => Object.keys(ended).some(k => sel.includes(`"${k}"`)) || /game-over-modal/.test(sel) ? {} : null;
    const variants = (path, ...shown) => { for (const k in ended) delete ended[k]; for (const k of shown) ended[k] = 1; c.location.pathname = path; return held(); };
    ok('RESIGN-1: a variants game that ended (a resignation too) holds the Autoplay click, by either sign',
       variants('/variants/trap-door/game/12345', 'moves-controls-row') === 'over' && variants('/variants/4-player-chess/game/12345', 'gameover-standings') === 'over');
    ok('RESIGN-1: ...a live one plays on, a move asked for by hand still goes', variants('/variants/trap-door/game/12345') === null
       && (variants('/variants/trap-door/game/12345', 'moves-controls-row'), held(true)) === null);
    ok('RESIGN-1: ...and the analysis board, which always shows the controls, is not a finished game', variants('/variants/trap-door/analysis', 'moves-controls-row') === null);
    c.location.pathname = '/game/live/123';
    c.isChesscomVariants = () => false; c.site = 'lichess';
    ok('SCRAPEA-1: ...nor another site', held() === null, held());
    ok('SCRAPEA-1: the not-clicked trace names a finished game', /held === 'over' \? 'the game is over'/.test(s));
}
// ---- audit 3.1.330 SCRAPEA-2: one empty read of the move list mid-game keeps the Chess960 start ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    const branch = cut("if (config.variant === 'fischerandom') {", "\n        let moves = getMoveRecords();");
    // a chess.com scrape (h-file first) of the start `back`, edited by {square: piece | null}
    const board = (back, edits = {}) => {
        const b = {};
        for (let f = 0; f < 8; f++) {
            const F = 'abcdefgh'[f];
            b[F + '1'] = back[f]; b[F + '2'] = 'P'; b[F + '7'] = 'p'; b[F + '8'] = back[f].toLowerCase();
        }
        for (const [sq, pc] of Object.entries(edits)) { if (pc) b[sq] = pc; else delete b[sq]; }
        let out = 'b*****';
        for (const sq of Object.keys(b).sort((x, y) => y[0].localeCompare(x[0]) || y[1] - x[1])) {
            const pc = b[sq];
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${sq}*****`;
        }
        return out;
    };
    let saved = [];
    const doc = () => {
        const c = vm.createContext({Date, site: 'chesscom', config: {variant: 'fischerandom'}, location: {pathname: '/', search: '', href: ''},
            siteValues: {cache: saved}, saveSiteValue: (k, v) => { saved = v; }, isChesscomVariants: () => false, moves: [], cur: '',
            getMoveRecords: () => c.moves, scrapePositionPuz: () => { if (c.cur === 'throw') throw new Error('torn'); return c.cur; }});
        try {
            vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
                + ';startPosCache = loadStartPosCache();\nthis.scrape = () => { let res; ' + branch + ' return res; };', c);
        } catch (e) { console.log('slice threw: ' + e.message); }
        c.go = (path, plies, cur) => {
            c.location.pathname = path; c.location.href = 'https://www.chess.com' + path;
            c.moves = Array(plies).fill('m'); if (cur !== undefined) c.cur = cur;
            try { return c.scrape().split('&*****')[0]; } catch (e) { return 'threw ' + e.message; }
        };
        return c;
    };
    const d = doc();
    const DP = vm.runInContext('DEFAULT_POSITION', d);
    const A = d.go('/play/computer', 0, board('NRKBBQRN'));
    ok('SCRAPEA-2: Play Computer, move 0: the start is captured', A.startsWith('w*****b-n-a8*****b-r-b8*****b-k-c8'), A);
    const mid = board('NRKBBQRN', {e2: null, d7: null, e4: null, d5: null, d4: 'P', f3: 'N', g1: null});   // pieces traded
    d.go('/play/computer', 14, mid);
    ok('SCRAPEA-2: a mid-game empty read (pieces traded) keeps the start', d.go('/play/computer', 0) === A, d.go('/play/computer', 0));
    ok('SCRAPEA-2: ...and the game goes on from it once the list is back', d.go('/play/computer', 15) === A, d.go('/play/computer', 15));
    const early = board('NRKBBQRN', {e2: null, e4: 'P', e7: null, e5: 'p'});   // 1.e4 e5, nothing traded
    d.go('/play/computer', 2, early);
    ok('SCRAPEA-2: an empty read two plies in (32 pieces, the same start) keeps it too',
       d.go('/play/computer', 0) === A && d.go('/play/computer', 3) === A, d.go('/play/computer', 3));
    d.go('/play/computer', 4, mid);
    ok('SCRAPEA-2: an unreadable board on the emptied list still drops it, as before', d.go('/play/computer', 0, 'throw') === DP && d.go('/play/computer', 5, mid) === DP);
    // X3-1 still holds: a new game with a premove on its move-0 board drops the old start
    const e = doc();
    const B = e.go('/play/computer', 0, board('QRKRBBNN'));
    e.go('/play/computer', 20, mid);
    ok('SCRAPEA-2: a new game\'s start with a premove on it still drops the old one',
       B !== DP && e.go('/play/computer', 0, board('NRKBBQRN', {d2: null, d4: 'P'})) === DP && e.go('/play/computer', 3) === DP);
    // lobby -> game page with the list re-mounting empty on that first scrape (X3-2's filing)
    const f = doc();
    const C = f.go('/play/online', 0, board('RKRNNQBB'));
    f.go('/play/online', 1, board('RKRNNQBB', {f2: null, f4: 'P'}));
    ok('SCRAPEA-2: the list re-mounting empty on the URL change keeps the lobby start', f.go('/game/live/9001', 0) === C, f.go('/game/live/9001', 0));
    ok('SCRAPEA-2: ...and files it, so a reload of the game reads it back', doc().go('/game/live/9001', 6) === C, doc().go('/game/live/9001', 6));
}
// ---- audit 3.1.330 SCRAPEA-3: a new game's start seen under the previous game's URL does not overwrite that game's ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    const branch = cut("if (config.variant === 'fischerandom') {", "\n        let moves = getMoveRecords();");
    const board = (back, edits = {}) => {
        const b = {};
        for (let f = 0; f < 8; f++) {
            const F = 'abcdefgh'[f];
            b[F + '1'] = back[f]; b[F + '2'] = 'P'; b[F + '7'] = 'p'; b[F + '8'] = back[f].toLowerCase();
        }
        for (const [sq, pc] of Object.entries(edits)) { if (pc) b[sq] = pc; else delete b[sq]; }
        let out = 'b*****';
        for (const sq of Object.keys(b).sort((x, y) => y[0].localeCompare(x[0]) || y[1] - x[1])) {
            const pc = b[sq];
            out += `${pc === pc.toUpperCase() ? 'w' : 'b'}-${pc.toLowerCase()}-${sq}*****`;
        }
        return out;
    };
    let saved = [];
    const doc = () => {
        const c = vm.createContext({Date, site: 'chesscom', config: {variant: 'fischerandom'}, location: {pathname: '/', search: '', href: ''},
            siteValues: {cache: saved}, saveSiteValue: (k, v) => { saved = v; }, isChesscomVariants: () => false, moves: [], cur: '',
            getMoveRecords: () => c.moves, scrapePositionPuz: () => c.cur});
        try {
            vm.runInContext(lru + ';\n' + declSrc(s, 'DEFAULT_POSITION') + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3)
                + ';startPosCache = loadStartPosCache();\nthis.scrape = () => { let res; ' + branch + ' return res; };', c);
        } catch (e) { console.log('slice threw: ' + e.message); }
        c.go = (path, plies, cur) => {
            c.location.pathname = path; c.location.href = 'https://www.chess.com' + path;
            c.moves = Array(plies).fill('m'); if (cur !== undefined) c.cur = cur;
            try { return c.scrape().split('&*****')[0]; } catch (e) { return 'threw ' + e.message; }
        };
        return c;
    };
    const mid = (back) => board(back, {e2: null, d7: null, d4: 'P', g1: null, f3: 'N'});
    const d = doc();
    const A = d.go('/game/live/111', 0, board('NRKBBQRN'));
    d.go('/game/live/111', 30, mid('NRKBBQRN'));
    const B = d.go('/game/live/111', 0, board('QRKRBBNN'));
    ok('SCRAPEA-3: game B\'s move 0 seen while the URL still names game A: B\'s start is used live',
       B.startsWith('w*****b-q-a8*****b-r-b8') && B !== A, B);
    ok('SCRAPEA-3: ...and B\'s first moves under the old URL still replay from it', d.go('/game/live/111', 1, board('QRKRBBNN', {e2: null, e4: 'P'})) === B);
    ok('SCRAPEA-3: game A\'s filed start is not overwritten: a reload of A reads A', doc().go('/game/live/111', 30) === A, doc().go('/game/live/111', 30));
    d.go('/game/live/222', 2);
    ok('SCRAPEA-3: back on game A\'s page in the same document, its filed start is read again', d.go('/game/live/111', 30, mid('NRKBBQRN')) === A, d.go('/game/live/111', 30));
    // a document opened on A mid-game (nothing captured here, A filed): the same holds
    const e = doc();
    e.go('/game/live/111', 25, mid('NRKBBQRN'));
    const B2 = e.go('/game/live/111', 0, board('QRKRBBNN', {d7: null, d5: 'p'}));   // B's array with a premove: no capture
    ok('SCRAPEA-3: opened mid-game on A, B\'s premoved array under A\'s URL does not fall back to A\'s start', B2 !== A, B2);
    ok('SCRAPEA-3: ...and A stays filed', doc().go('/game/live/111', 30) === A);
    // the same game read empty once (a takeback to move 0) keeps using its filed start
    const f = doc();
    f.go('/game/live/111', 4, board('NRKBBQRN', {e2: null, e4: 'P'}));
    ok('SCRAPEA-3: a takeback to move 0 on A\'s own page is still A', f.go('/game/live/111', 0, board('NRKBBQRN')) === A && f.go('/game/live/111', 1) === A);
}
// ---- audit 3.1.330 CLICKA-5: a premove from-click still in flight when the real move arrives earns the lead click ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const half = ['halfClicked', 'fromClickInFlight', 'leftSelected', 'HISTORY_HOLD_MS', 'chesscomViewingHistory'].map(n => declSrc(s, n)).join('\n') + '\n';
    const c = vm.createContext({console: {log() {}, warn() {}}, setTimeout, Promise, Date, Math, clicks: [], sel: null,
        DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h}); }});
    vm.runInContext(`var site = 'lichess', moveGen = 0, pendingForPush = null, lastAimed = null, slowFrom = 0;
        var config = {think_time: 0, think_variance: 0, move_time: 0, move_variance: 0, drag_moves: false};
        var document = {querySelector: () => sel};
        const DROP_RE = /^[A-Z]@/, UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/, DRAG_MIN_MS = 250, POCKET_ROLE = {};
        function promiseTimeout(ms) { return new Promise(r => setTimeout(r, ms)); }
        function thinkWait(ms) { return promiseTimeout(ms).then(() => false); }
        function armThinkDrift() { return () => {}; }   // THINK DRIFT: no cursor here
        function warmClicker() { return Promise.resolve(); }
        function clickableBoardBounds() { return {x: 0, y: 0, width: 800, height: 800}; }
        function getOrientation() { return 'white'; }
        function is4PC() { return false; } function boardStillMatchesAnalysis() { return true; }
        function moveHeldBack() { return null; } function chesscomViewingHistory() { return false; }
        function isChesscomVariants() { return false; } function cbGeometry() { return null; }
        function cursorPathFor() { return 0; } function dropMove() {} function reportQueenedUnderpromotion() {}
        // a square name back from the click's rectangle (white at the bottom, 100 px squares)
        function sqOf(r) { return String.fromCharCode(97 + Math.floor(r.x / 100)) + (8 - Math.floor(r.y / 100)); }
        async function simulateClickSquare(r) {
            const sq = sqOf(r), first = slowFrom && clicks.length === 0;
            clicks.push(sq);
            if (first) await promiseTimeout(slowFrom);   // the premove's from-click round trip, still pending
            if (sq === 'e2') sel = sel ? null : {};      // lichess: a click on the piece toggles its selection
        }
        ${half.replace('let halfClicked', 'var halfClicked').replace('let fromClickInFlight', 'var fromClickInFlight')}
        ${declSrc(s, 'squareIndex8') + '\n'}
        ${['refuseUnplayable', 'squareRect', 'squareUnder', 'FITTS_REF_ID', 'fittsScale', 'plannedThinkMs', 'plannedMoveMs', 'simulateMove'].map(n => declSrc(s, n)).join('\n') + '\n'}
        ${declSrc(s, 'repushAsResume') + '\n'}
        function noteMissedMove() {}
        ${declSrc(s, 'simulateMoveVerified')}`, c);
    (async () => {
        // the blind premove e2e4 (session 1) is superseded during its 120 ms from-click by the real e2e4 (session 2)
        vm.runInContext('slowFrom = 120; moveGen = 1', c);
        const premove = vm.runInContext(`simulateMoveVerified('e2e4', null, false, 0, 2, null, 1)`, c);
        while (!c.clicks.length) await new Promise(r => setTimeout(r, 1));   // the from-click is in flight
        vm.runInContext('moveGen = 2', c);
        const real = vm.runInContext(`simulateMoveVerified('e2e4', null, false, 0, 2, null, 2)`, c);
        await Promise.all([premove, real]);
        ok('CLICKA-5: the real move waits for the in-flight premove from-click, then clicks the selected piece off before its own pair',
           JSON.stringify(c.clicks) === JSON.stringify(['e2', 'e2', 'e2', 'e4']), c.clicks);
        ok('CLICKA-5: the half-click record is consumed, not left set for a later move', vm.runInContext('halfClicked', c) === null
           && vm.runInContext("typeof fromClickInFlight === 'undefined' ? null : fromClickInFlight", c) === null, vm.runInContext('halfClicked', c));
        // no premove in flight: a plain first attempt takes no lead click
        vm.runInContext('slowFrom = 0; clicks.length = 0; sel = null; moveGen = 3', c);
        await vm.runInContext(`simulateMoveVerified('e2e4', null, false, 0, 2, null, 3)`, c);
        ok('CLICKA-5: with nothing half-clicked the move is a bare from->to', JSON.stringify(c.clicks) === JSON.stringify(['e2', 'e4']), c.clicks);
    })();
}
// ---- audit 3.1.330 PAGEB-1 / PAGEA-3: the m9 rendezvous is not answered on lichess/chess.com game pages ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = cs.indexOf('let ttState = null, ttSid = null;'), b = cs.indexOf('const puzzleCaptures = new Map();', a);
    // a page script's own announce, the install check: does anything answer on the name it chose?
    const answers = (url) => {
        const u = new URL(url), listening = [], sent = [];
        const c = vm.createContext({location: {hostname: u.hostname, pathname: u.pathname}, JSON, puzSid: null, config: null,
            schedulePush() {}, acceptPuzzleCaptures() {}, CustomEvent: function (n) { this.type = n; },
            chrome: {storage: {local: {get: (k, cb) => cb({puzzle_capture: 'true'})}}},
            document: {addEventListener: (n, f) => listening.push([n, f]), dispatchEvent: (e) => sent.push(e.type)}});
        vm.runInContext(cs.slice(a, b), c);
        for (const [n, f] of listening.slice()) if (n === 'm9') f({detail: JSON.stringify({t: 'puz', s: 'zz'})});
        return sent.includes('zzr');
    };
    const fnText = declSrc(cs, 'isPuzzlePage') + '\n';
    const isPuz = (url) => { const u = new URL(url); const c = vm.createContext({site: /lichess/.test(u.host) ? 'lichess' : 'chesscom', location: {pathname: u.pathname}}); vm.runInContext(fnText, c); return vm.runInContext('isPuzzlePage()', c); };
    const games = ['https://lichess.org/abcdEFGH', 'https://lichess.org/', 'https://lichess.org/tv', 'https://lichess.org/analysis',
        'https://www.chess.com/game/live/123456789', 'https://www.chess.com/game/daily/123', 'https://www.chess.com/play/online'];
    const puzzles = ['https://lichess.org/training', 'https://lichess.org/training/mateIn2', 'https://lichess.org/storm', 'https://lichess.org/racer/abcd',
        'https://lichess.org/streak', 'https://www.chess.com/puzzles/rated', 'https://www.chess.com/puzzles/rush', 'https://chess.com/puzzles',
        'https://www.chess.com/lessons/practice/foo', 'https://www.chess.com/daily-chess-puzzle', 'https://www.chess.com/daily'];
    const answered = games.filter(answers);
    ok('PAGEB-1: with Read Solutions on, no lichess or chess.com game page answers a page\'s own puz announce', answered.length === 0, answered);
    const missed = puzzles.filter(u => !answers(u));
    ok('PAGEB-1: every puzzle route still takes the probe\'s announce', missed.length === 0, missed);
    const disagree = [...games, ...puzzles].filter(u => answers(u) !== isPuz(u));
    ok('PAGEB-1: the load-time route gate agrees with isPuzzlePage()', disagree.length === 0, disagree);
}
// ---- audit 3.1.330 PAGEA-4: Puzzle Auto-Next presses Next with a trusted click, never element.click() ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = ['PUZZLE_NEXT_REARM_MS', 'PUZZLE_NEXT_REPRESSES', 'puzzleNextLatched', 'maybeAdvancePuzzle'].map(n => declSrc(cs, n)).join('\n') + '\n';
    let clock = 1e6;
    const run = (refuse) => {
        const rect = {x: 100, y: 200, left: 100, top: 200, width: 80, height: 30};
        const btn = {untrusted: 0, click() { this.untrusted++; }, getBoundingClientRect: () => rect, getAttribute: () => 'Next'};
        const trusted = [];
        const c = vm.createContext({Promise, document: {contains: () => true}, site: 'chesscom',
            config: {puzzle_auto_next: true, puzzle_mode: true, autoplay: true}, puzzleNextClicked: null, puzzleNextTimer: null, puzzleNextClickedAt: 0, puzzleNextRepressed: 0,
            panelRunning: () => true, puzzleNextButton: () => btn, puzzleNextDelayMs: () => 0, bgLogAlways() {}, heldWhileAway: () => false,
            Date: {now: () => clock}, later: [],
            setTimeout: (f, ms) => { if (ms > 1000) c.later.push(f); else f(); return 0; },
            simulateClickSquare: (r, range, travel) => { trusted.push([r, range, travel]); return refuse ? Promise.reject(new Error('backend click refused')) : Promise.resolve({}); }});
        vm.runInContext(fnText.replace(/^let /gm, 'var '), c);
        vm.runInContext('maybeAdvancePuzzle()', c);
        return {c, btn, trusted, rect};
    };
    const a = run(false);
    await new Promise(r => setImmediate(r));
    ok('PAGEA-4: the Next button gets one trusted click inside its own box and no element.click()',
       a.btn.untrusted === 0 && a.trusted.length === 1 && a.trusted[0][0] === a.rect && a.trusted[0][1] <= 0.8, {untrusted: a.btn.untrusted, trusted: a.trusted.length});
    ok('PAGEA-4: ...and that button is not pressed twice', (vm.runInContext('maybeAdvancePuzzle()', a.c), a.trusted.length === 1 && a.btn.untrusted === 0));
    clock += 7000; a.c.later.shift()();   // the click was lost: the same button still there 7 s later
    ok('AUTONEXT-REARM-1: a Next click that did not take is pressed again once the re-arm time is up (the run sat for good)',
       a.trusted.length === 2 && a.btn.untrusted === 0, a.trusted.length);
    vm.runInContext('maybeAdvancePuzzle()', a.c);
    ok('AUTONEXT-REARM-1: ...and not a third time inside the next window', a.trusted.length === 2, a.trusted.length);
    for (let i = 0; i < 4; i++) { clock += 7000; vm.runInContext('maybeAdvancePuzzle()', a.c); }
    ok('AUTONEXT-REARM-1: ...and at most twice more in all (a click that took before a slow load must not skip on and on)',
       a.trusted.length === 3, a.trusted.length);
    const b = run(true);
    await new Promise(r => setImmediate(r));
    ok('PAGEA-4: a refused backend click is not answered with element.click(); the button is re-armed for the next push',
       b.btn.untrusted === 0 && vm.runInContext('puzzleNextClicked', b.c) === null, {untrusted: b.btn.untrusted});
})().catch(e => { fails++; console.log('FAIL PAGEA-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 BOUNDARY-4: Python-clicker coordinates are physical pixels on Windows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['BACKEND_RETRY_MS', 'backendDownUntil', 'useBackend', 'backendRefused', 'BACKEND_PHYSICAL_PX', 'backendOrigin', 'toClickXY'].map(n => declSrc(s, n)).join('\n') + '\n';
    // screenX 200, chrome bar 80 DIP above a 900-DIP viewport; the point is 100,50 CSS px into the page
    const at = (platform, dpr, zoom, uaPlatform) => {
        const c = vm.createContext({Date, config: {python_autoplay_backend: true}, tabActive: () => true, refreshPageZoom: () => {},
            page_zoom: zoom, navigator: {platform, userAgentData: uaPlatform ? {platform: uaPlatform} : undefined},
            window: {screenX: 200, screenY: 40, outerHeight: 80 + 900 * zoom, innerHeight: 900, devicePixelRatio: dpr}});
        try { vm.runInContext(span + ';this.f = toClickXY;', c); return c.f(100, 50).map(v => Math.round(v * 1000) / 1000); }
        catch (e) { return 'threw ' + e.message; }
    };
    ok('BOUNDARY-4: Windows at 150% scaling clicks in physical pixels', JSON.stringify(at('Win32', 1.5, 1)) === '[450,255]', at('Win32', 1.5, 1));
    ok('BOUNDARY-4: ...with the page zoomed to 125% too (devicePixelRatio 1.875)', JSON.stringify(at('Win32', 1.875, 1.25)) === '[487.5,273.75]', at('Win32', 1.875, 1.25));
    ok('BOUNDARY-4: ...found through userAgentData as well', JSON.stringify(at('', 1.25, 1, 'Windows')) === '[375,212.5]', at('', 1.25, 1, 'Windows'));
    ok('BOUNDARY-4: Windows at 100% is unchanged', JSON.stringify(at('Win32', 1, 1)) === '[300,170]', at('Win32', 1, 1));
    ok('BOUNDARY-4: a Retina Mac stays in points (both sides use them)', JSON.stringify(at('MacIntel', 2, 1)) === '[300,170]', at('MacIntel', 2, 1));
}
// ---- audit 3.1.330 CLICKB-1: a clicked panel checkbox or select does not kill the hotkeys ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the root stop: real getOverlayRoot (and the typing test beside it) against a fake closed root
    const ovl = ['getOverlayRoot', 'isTextEntry'].map(n => declSrc(cs, n)).join('\n');
    const handlers = {};
    const root = {activeElement: null, addEventListener: (t, f) => { (handlers[t] ||= []).push(f); }};
    const c = vm.createContext({overlayRoot: null, overlayHost: null,
        document: {createElement: () => ({isConnected: true, attachShadow: () => root}), body: {appendChild() {}}}});
    vm.runInContext(ovl + '\n; getOverlayRoot();', c);
    const fire = (type, focused) => { root.activeElement = focused; let stopped = false; for (const f of handlers[type] || []) f({stopPropagation: () => { stopped = true; }}); return stopped; };
    const checkbox = {tagName: 'INPUT', type: 'checkbox'}, select = {tagName: 'SELECT'}, range = {tagName: 'INPUT', type: 'range'};
    ok('CLICKB-1: keys pass the root while a panel checkbox, select or slider has focus',
       [checkbox, select, range].every(f => !fire('keydown', f) && !fire('keyup', f)));
    ok('CLICKB-1: ...and still stop in a text, number or search box, a textarea or contenteditable',
       [{tagName: 'INPUT', type: 'text'}, {tagName: 'INPUT', type: 'number'}, {tagName: 'INPUT', type: 'search'},
        {tagName: 'TEXTAREA'}, {tagName: 'DIV', isContentEditable: true}].every(f => fire('keydown', f)));
    ok('CLICKB-1: the input event a checkbox or select fires still stays in the panel',
       fire('input', checkbox) && fire('input', select));
    // the hotkey listener itself, real source
    // from the held-key set the listener shares with its keyup partner
    const ls = cs.lastIndexOf('const hotkeyHeld = new Set();', cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;"));
    const le = cs.indexOf('\n}, true);', ls) + 10;
    let handler = null, calls = [];
    const host = {tagName: 'DIV'}, hroot = {activeElement: null};
    const h = vm.createContext({overlayHost: host, overlayRoot: hroot,
        MephistoConfig: {hotkeyString: (e) => e.key, hotkeyTyped: (e) => e.key, hotkeys: () => ({eval_bar: 'e', panic: 'x'}), hotkeyMacros: () => []},
        MephistoPanel: {isBooted: () => true, hotkey: (x) => { calls.push(x); return true; }},
        document: {addEventListener: (t, f) => { if (t === 'keydown') handler = f; }}});
    h.self = h;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + (cs.slice(ls, le).includes('const hotkeyHeld') ? '' : 'var hotkeyHeld = new Set();\n') + cs.slice(ls, le), h);   // the held-key set sits above the listener
    const press = (key, target, focused) => { calls = []; hroot.activeElement = focused || null;
        handler({key, target, preventDefault() {}, stopPropagation() {}}); return calls.join(','); };
    ok('CLICKB-1: e fires after a click on a Quick Settings checkbox (focus held inside the panel)', press('e', host, checkbox) === 'eval_bar');
    ok('CLICKB-1: Panic fires with a panel select focused', press('x', host, select) === 'panic');
    ok('CLICKB-1: typing in the panel FEN box still fires nothing', press('e', host, {tagName: 'INPUT', type: 'text'}) === '');
    ok('CLICKB-1: a page checkbox does not block the hotkeys, a page text field does',
       press('e', checkbox) === 'eval_bar' && press('e', {tagName: 'INPUT', type: 'email'}) === '' && press('e', {tagName: 'TEXTAREA'}) === '');
}
// ---- audit 3.1.330 PAGEA-5: typing in the panel is stopped before the page's capture listeners ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    const entry = man.content_scripts.find(x => (x.js || []).includes('src/scripts/key-guard.js'));
    ok('PAGEA-5: key-guard.js runs at document_start in the isolated world on every page the panel can open on',
       !!entry && entry.run_at === 'document_start' && !entry.world && entry.matches.includes('<all_urls>')
       && !entry.all_frames, entry);
    // key-guard.js, real file: window CAPTURE listeners for every type the root stops, all calling the hook
    const reg = [];
    const g = vm.createContext({window: {addEventListener: (t, f, cap) => reg.push([t, f, cap])}});
    g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/key-guard.js', 'utf8'), g);
    const rootTypes = ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'cut', 'copy',
                       'compositionstart', 'compositionupdate', 'compositionend'];
    ok('PAGEA-5: every key, text, clipboard and composition type is guarded on window in the capture phase',
       rootTypes.every(t => reg.some(r => r[0] === t && r[2] === true)), reg.map(r => r[0]));
    let hooked = 0; g.MephistoPanelTextGuard = () => { hooked++; };
    reg.forEach(r => r[1]({}));
    ok('PAGEA-5: ...each one hands the event to the content script, and does nothing before it loads',
       hooked === reg.length && (() => { delete g.MephistoPanelTextGuard; try { reg[0][1]({}); return true; } catch (_) { return false; } })());
    // the hook, real source (typing test + guard)
    const gs = cs.indexOf('const PANEL_EVENT_FIELDS');
    const ge = cs.indexOf('\n};\n', gs) + 4;
    const host = {tagName: 'DIV'}, root = {activeElement: null};
    const c = vm.createContext({overlayHost: host, overlayRoot: root});
    c.self = c;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + cs.slice(gs, ge), c);
    function FakeEvent(type, init) { Object.assign(this, init); this.type = type; this.defaultPrevented = false; }
    FakeEvent.prototype.preventDefault = function () { this.defaultPrevented = true; };
    const send = (o, focused, onCopy) => {
        const got = [];
        root.activeElement = focused ? {...focused, dispatchEvent: (ev) => { got.push(ev); onCopy && onCopy(ev); }} : null;
        const e = new FakeEvent(o.type || 'keydown', {isTrusted: true, target: host, bubbles: true, cancelable: true,
            composed: true, key: 'Enter', ctrlKey: false, ...o});
        e.constructor = FakeEvent; e.stopped = false; e.stopImmediatePropagation = () => { e.stopped = true; };
        c.MephistoPanelTextGuard(e);
        return {e, got};
    };
    const fen = {tagName: 'INPUT', type: 'text'};
    let r = send({}, fen);
    ok('PAGEA-5: a key typed into the panel FEN box is stopped at window, before any page capture listener', r.e.stopped);
    ok('PAGEA-5: ...and the FEN box still gets it, as a copy that cannot leave the panel',
       r.got.length === 1 && r.got[0].key === 'Enter' && r.got[0].composed === false && r.got[0].bubbles === true, r.got);
    r = send({}, fen, (ev) => ev.preventDefault());
    ok('PAGEA-5: the panel cancelling the copy (Enter applies the FEN) cancels the original', r.e.defaultPrevented);
    r = send({type: 'paste', clipboardData: {text: '8/8/8/8/8/8/8/K6k w - - 0 1'}}, {tagName: 'TEXTAREA'});
    ok('PAGEA-5: a paste into a panel field is stopped and handed back with its clipboard data',
       r.e.stopped && r.got[0]?.clipboardData?.text?.startsWith('8/8'));
    r = send({type: 'input', data: 'k', inputType: 'insertText'}, {tagName: 'INPUT', type: 'number'});
    ok('PAGEA-5: input events carry e.data to the panel only', r.e.stopped && r.got[0]?.data === 'k' && r.got[0]?.inputType === 'insertText');
    ok('PAGEA-5: keys with a panel checkbox or button focused go on to the page untouched (CLICKB-1)',
       [{tagName: 'INPUT', type: 'checkbox'}, {tagName: 'BUTTON'}, null].every(f => { const x = send({}, f); return !x.e.stopped && !x.got.length; }));
    ok('PAGEA-5: an event the page dispatched itself at the host is never handed to the panel',
       (() => { const x = send({isTrusted: false}, fen); return !x.e.stopped && !x.got.length; })());
    ok('PAGEA-5: a key whose target is not the panel host is none of our business',
       (() => { const x = send({target: {tagName: 'INPUT'}}, fen); return !x.e.stopped && !x.got.length; })());
}
// ---- audit 3.1.330 CLICKB-4: a panel docked Right does not sit under the page's scrollbar ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const body = declSrc(src, 'applyPanelStyle') + '\n';
    const run = (dock) => {
        const wrap = {style: {opacity: '1', left: '12px', right: 'auto'}, querySelector: () => null,
                      getBoundingClientRect: () => ({width: 300, left: 12})};
        // innerWidth 1000 includes a 17 px classic scrollbar: the visible viewport is 983 px wide
        const c = {panelOpacity: 100, panelDock: dock, window: {innerWidth: 1000}, PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b',
            document: {documentElement: {clientWidth: 983}}, overlayEl: (id) => id === 'p' ? wrap : null};
        vm.runInNewContext(body + ';applyPanelStyle();', c);
        return wrap.style;
    };
    const r = run('right');
    ok('CLICKB-4: Dock Right pins the panel with right: 0, so its edge is the viewport\'s, not the scrollbar\'s',
       r.right === '0px' && r.left === 'auto', r);
    const l = run('left'), f = run('free');
    ok('CLICKB-4: Dock Left and free placement are unchanged',
       l.left === '0px' && l.right === 'auto' && f.left === '12px' && f.right === 'auto', [l, f]);
}
// ---- L13 (audit 3.1.330 follow-up): a closed toolbar popup takes the overlay host div out of the site's body too ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const s = csrc.indexOf('chrome.runtime.onConnect.addListener((port) => {\n    if (port.name !== \'mephisto-toolbar-popup\') return;');
    const e = csrc.indexOf('\n});\n', s) + 5;
    if (s < 0) { fails++; console.log('FAIL L13: could not slice the toolbar-popup port listener'); }
    else {
        const run = (veil, panelOpen) => {
            let onConn, onDisc; const host = {removed: 0, remove() { this.removed++; }};
            const c = vm.createContext({chrome: {runtime: {lastError: null, onConnect: {addListener: (f) => onConn = f}}}, clearInterval() {}, clearTimeout() {}});
            c.host = host;
            vm.runInContext(`var overlayHost = host, overlayRoot = {}, dragVeil = ${veil ? '{}' : 'null'}, userArrowTimer = null, positionObserver = null, pushDebounce = null;
                var PANEL_OVERLAY_ID = 'p'; function overlayEl(id) { return ${panelOpen ? '{}' : 'null'}; }
                function dropPendingOverlay() {} function clearEvalBar() {} function clearHintArrow() {} function clearMoveClass() {}
                function overlayFollow() {} function drawUserArrows() {}
                ${declSrc(csrc, 'clearPageDraws')}
                ${csrc.slice(s, e)}`, c);
            onConn({name: 'mephisto-toolbar-popup', onDisconnect: {addListener: (f) => onDisc = f}});
            onDisc();
            return {removed: host.removed, host: vm.runInContext('overlayHost === null && overlayRoot === null', c)};
        };
        const a = run(false, false), b = run(true, false), d = run(false, true);
        ok('L13: the popup\'s disconnect removes the host div and forgets it, so the next draw builds a fresh one', a.removed === 1 && a.host, a);
        ok('...but keeps it while a screen-select veil is up, and leaves an open floating panel\'s host alone',
           b.removed === 0 && !b.host && d.removed === 0 && !d.host, [b, d]);
    }
}
// ---- L1 (audit 3.1.330 follow-up): Storm and Racer boards are never filed as a custom start ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = '\n' + declSrc(cs, 'onPositionLoad') + '\n';
    const filed = [];
    const ctx = {console: {log() {}}, site: 'lichess', DEFAULT_POSITION: 'w*****std*****', location: {pathname: '/'},
        getMoveRecords: () => [], readInitialFenFromPage: () => null, readStartPos: () => null,
        scrapePositionPuz: () => 'w*****w-k-e1*****b-k-e8*****', startPosKey: () => ctx.location.pathname,
        writeStartPos: (k, v) => filed.push(k), setTimeout() {}};
    vm.createContext(ctx);
    vm.runInContext(span, ctx);
    for (const p of ['/storm', '/racer/AbCd1234']) { ctx.location.pathname = p; ctx.onPositionLoad(); }
    ok('L1: a Storm or Racer board is not filed as a From-Position start', filed.length === 0, filed);
    ctx.location.pathname = '/abcd1234';
    ctx.onPositionLoad();
    ok('...while a lichess game at move 0 on a set-up board still is', JSON.stringify(filed) === '["/abcd1234"]', filed);
}
// ---- L15 (audit 3.1.330 follow-up): a game control gets ONE click, even when it stays mounted behind its confirm ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = '\n' + declSrc(cs, 'clickLandsOn') + '\n' + declSrc(cs, 'pressControl') + '\nfunction useBackend() { return false; }\n' + declSrc(cs, 'trustedPress') + '\n';
    // the control never leaves the document (a chess.com button behind its modal); `top` is what sits at its centre
    const run = (top, answer) => {
        const c = vm.createContext({cdp: 0, clicks: 0, END_ACTION_VERIFY_MS: 400, setTimeout: (f) => f(), console: {}});
        const el = {getBoundingClientRect: () => ({left: 10, top: 10, width: 40, height: 20}), click: () => { c.clicks++; }, contains: (n) => n === el || n === 'icon'};
        c.el = el;
        c.document = {contains: () => true, elementFromPoint: () => top === 'el' ? el : top};
        c.chrome = {runtime: {lastError: undefined, sendMessage: (m, cb) => { c.cdp++; cb && cb(answer); }}};
        vm.runInContext(span, c);
        vm.runInContext('pressControl(el)', c);
        return {cdp: c.cdp, clicks: c.clicks};
    };
    ok('L15: a control on top that stays mounted gets the trusted click only, no untrusted second click',
       JSON.stringify(run('el', {ok: true})) === '{"cdp":1,"clicks":0}', run('el', {ok: true}));
    ok('...a hit on the control\'s own icon counts as the control', JSON.stringify(run('icon', {ok: true})) === '{"cdp":1,"clicks":0}', run('icon', {ok: true}));
    ok('...a trusted click the worker could not make falls back to one direct click',
       JSON.stringify(run('el', {error: 'refused', refused: true})) === '{"cdp":1,"clicks":1}', run('el', {error: 'x'}));
    ok('...and a control covered by our panel gets one direct click, no coordinate click into the panel',
       JSON.stringify(run({panel: true}, {ok: true})) === '{"cdp":0,"clicks":1}', run({panel: true}, {ok: true}));
}
// ---- L20 (audit 3.1.330 follow-up): dragging a piece the in-page map lacks shows no broken-image ghost ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    // just enough DOM for render() and the drag: elements record attributes, children and listeners
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const imgs = [];
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener: (t, f) => { win[t] = f; }, removeEventListener() {}},
        document: {createElement: (t) => { const e = el(t); if (t === 'img') imgs.push(e); return e; }, body: el('body')}});
    c.self = c;
    vm.runInContext(pb, c);
    // in-page: no theme, and a map that lacks the white queen
    c.MephistoBoard(host, {position: '4k3/8/8/8/8/8/8/3QK3', pieceTheme: '', pieceMap: {wK: 'data:k', bK: 'data:k'}, onMove: () => true});
    const d1 = host.children[0].children[7].children[3];   // rank 1, d-file, white at the bottom
    ok('L20: the board draws nothing for the queen the map lacks', d1.children.filter(x => x.tag === 'img').length === 0);
    d1.on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
    win.pointermove({clientX: 40, clientY: 40});
    const ghost = imgs[imgs.length - 1];
    ok('...and the drag ghost of that queen carries alt="" so the browser draws no broken-image glyph',
       ghost && ghost.src === '' && ghost.alt === '', ghost && {src: ghost.src, alt: ghost.alt});
}
// ---- audit 3.1.331 CONTENT1-1: an automove's timing does not leak into the in-page panel's own config ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = declSrc(cs, 'handleExtensionMessage'), helpers = ['answerPositionPoll', 'playAutomove', 'adoptPanelConfig', 'setPanelStyle'].map(n => declSrc(cs, n)).join('\n');
    // the real handler, every free name it reaches resolved through one scope: explicit state below,
    // any other non-global name a no-op that returns a settled promise (the click simulators chain .catch/.finally)
    const vars = {moving: false, movingSince: 0, movingSpeculative: false, config: null, location: {pathname: '/game/1', href: ''},
        document: {visibilityState: 'visible', hasFocus: () => true}, console: {log() {}, warn() {}},
        tabActive: () => true, boardStillMatchesAnalysis: () => true, beginMoving: () => 1, is4PCGame: () => false,
        openPickerFor: () => null};   // no promotion picker left open
    const scope = new Proxy(vars, {has: (t, k) => (k in t) || !(k in globalThis),
        get: (t, k) => (k in t) ? t[k] : (k === Symbol.unscopables ? undefined : () => Promise.resolve()),
        set: (t, k, v) => { t[k] = v; return true; }});
    let handle = null;
    try { handle = new Function('scope', 'with (scope) { ' + helpers + '\nreturn (' + src + '); }')(scope); } catch (e) { console.log('     ' + e.message); }
    const panel = {autoplay: true, background_play: true, move_time: 400, move_variance: 400, think_time: 0, think_variance: 0};
    try {
        handle({pushConfig: true, config: panel}, null, () => {});   // send_to_active_tab in-page: same object, same realm
        handle({automove: true, move: 'e2e4', verify: true, timing: {think_time: 0, think_variance: 0, move_time: 200, move_variance: 0}}, null, () => {});
    } catch (e) { panel.threw = e.message; }
    ok('CONTENT1-1: a time-trouble move\'s timing (200/0) leaves the panel\'s own Move Time / Variance at 400/400',
       panel.move_time === 400 && panel.move_variance === 400 && !panel.threw, panel);
    ok('CONTENT1-1: ...and the content script still clicks that move with the timing it was sent',
       vars.config && vars.config !== panel && vars.config.move_time === 200 && vars.config.move_variance === 0, vars.config);
}
// ---- audit 3.1.331 CONTENT1-2: Streamer Alert asks again on a new position, not only on a config push ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fn = (name) => declSrc(cs, name);
    // the real pushPosition + maybeCheckStreamer; free names resolve through one scope (globals natively)
    let now = 1e12, fen = 'start', topName = 'Opponent', answer = {live: false}, asks = [];
    const vars = {config: {streamer_alert: true}, moving: false, lastPushKey: null, lastDisplayKey: null, resumePush: false,
        noScrapeRetries: 0, scrapeCount: 0, scrapeMs: 0, site: 'chesscom', streamerAsked: null, streamerFailed: null,
        STREAMER_RETRY_MS: 2 * 60 * 1000, Date: {now: () => now}, performance: {now: () => 0},
        scrapeStorming: () => false, tryScrapePosition: () => fen, getOrientation: () => 'white', playerColor: () => 'white',
        scrapeClocks: () => null, sendToPanel: () => {}, bgLog: () => {}, opponentUsername: () => topName, opponentRating: () => null,
        chrome: {runtime: {lastError: null, sendMessage: (m, cb) => { asks.push(m.streamerLookup.username); cb(answer); }}}};
    const scope = new Proxy(vars, {has: (t, k) => (k in t) || !(k in globalThis),
        get: (t, k) => (k in t) ? t[k] : (k === Symbol.unscopables ? undefined : () => {}),
        set: (t, k, v) => { t[k] = v; return true; }});
    let got = [];
    try {
        const [push, check] = new Function('scope', 'with (scope) { return [(' + fn('pushPosition') + '), (' + fn('maybeCheckStreamer') + ')]; }')(scope);
        vars.maybeCheckStreamer = check;
        check();                                    // the panel's config push, in the lobby
        topName = 'hikaru'; fen = 'game2 move1';    // a game starts in the same document: no config push
        push();
        got.push(asks.slice());
        asks = []; answer = {error: 'chess.com answered 429'}; topName = 'magnus'; fen = 'game3 move1';
        push();                                     // the lookup fails...
        answer = {live: false}; now += 3 * 60 * 1000; fen = 'game3 move2';
        push();                                     // ...and three minutes later the next position asks again
        got.push(asks.slice());
        asks = []; fen = 'game3 move3'; push();     // an answered opponent is not asked again
        got.push(asks.slice());
    } catch (e) { got = ['threw ' + e.message]; }
    ok('CONTENT1-2: the opponent of a game that starts after the config push is looked up on its first position',
       JSON.stringify(got[0]) === '["Opponent","hikaru"]', got[0]);
    ok('CONTENT1-2: ...a failed lookup is retried by a later position once the two minutes are up',
       JSON.stringify(got[1]) === '["magnus","magnus"]', got[1]);
    ok('CONTENT1-2: ...and an opponent already answered is not asked again per position', JSON.stringify(got[2]) === '[]', got[2]);
}
// ---- audit 3.1.331 CONTENT1-3: the Live Stats strip names mistakes and inaccuracies before the classifier has graded anything ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats');
    const box = {style: {}, innerHTML: ''};
    const strip = (cls, white, black) => {
        const c = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
            window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
            document: {createElement: () => box}});
        c.self = cls ? {MephistoClassify: {CLASS_NOTABLE: ['blunder', 'miss', 'mistake', 'inaccuracy', 'brilliant', 'great']}} : {};
        // live_stats()'s shape: the coarse counters always filled, the classifier's counts {} while nothing is graded
        const side = (o) => Object.assign({moves: 10, accuracy: 71, best: 7, inaccuracy: 0, mistake: 0, blunder: 0, counts: {}}, o);
        try { vm.runInContext(src, c); c.drawLiveStats({plies: 20, white: side(white), black: side(black)}, {left: 0, top: 0, width: 400, height: 400}); }
        catch (e) { return 'threw ' + e.message; }
        return box.innerHTML.replace(/<[^>]+>/g, '');
    };
    const a = strip(false, {mistake: 2, inaccuracy: 1}, {inaccuracy: 3});
    ok('CONTENT1-3: no classifier yet, 2 mistakes + 1 inaccuracy / 3 inaccuracies are named, not "0 blunders"',
       /^White 71% · 2 mistakes · 1 inaccuracyBlack 71% · 3 inaccurac/.test(a) && !/blunder/.test(a), a);
    const b = strip(true, {blunder: 1, mistake: 1}, {});
    ok('CONTENT1-3: ...classifier loaded but nothing graded: worst first, and a side with no errors reads "clean"',
       b === 'White 71% · 1 blunder · 1 mistakeBlack 71% · clean', b);
    const g = strip(true, {mistake: 2}, {}), named = (() => { const w = {mistake: 2, counts: {blunder: 1}}; return strip(true, w, {counts: {good: 3}}); })();
    ok('CONTENT1-3: ...graded counts still win when present (a graded-clean side stays "clean")',
       named === 'White 71% · 1 blunderBlack 71% · clean' && /2 mistakes/.test(g), [named, g]);
}
// ---- audit 3.1.331 CONTENT2-1: a 4PC pawn CAPTURE writes no en-passant field (was 'NaN:<sq>', which Tetrarch refuses) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['FOURPC_SEATS', 'FOURPC_FILES', 'FOURPC_BACK', 'fourPCPrev', 'fourPCPrevKey', 'fourPCTurn', 'fourPCLastMover', 'fourPCCastleMem', 'fourPCPrevPath', 'fourPCResetIfNavigated', 'fourPCSeen', 'fourPCFail', 'is4PC', 'is4PCGame', 'fourPCTurnFrom', 'labelGeometry', 'fourPCGeometry', 'fourPCBoard', 'fourPCSquare', 'fourPCCastling', 'fourPCDiff', 'fourPCEnPassant'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const c = vm.createContext({console, Set, Math, parseInt, JSON, location: {pathname: '/variants/4-player-chess/game/1'}, site: 'chesscom'});
    vm.runInContext('var lastScrapeFail;' + span, c);
    const ep = (board, prev) => vm.runInContext(`fourPCEnPassant(${JSON.stringify(board)}, ${JSON.stringify(prev)})`, c);
    const P = (seat) => ({seat, type: 'P'});
    const red = ep({f3: P('R'), h1: {seat: 'R', type: 'K'}}, {e2: P('R'), f3: {seat: 'B', type: 'N'}, h1: {seat: 'R', type: 'K'}});
    ok('CONTENT2-1: Red pawn e2xf3 leaves every en-passant field empty', JSON.stringify(red) === '["","","",""]', red);
    const blue = ep({c6: P('B')}, {b5: P('B'), c6: {seat: 'Y', type: 'B'}});
    ok('CONTENT2-1: ...so does a Blue pawn capture b5xc6', JSON.stringify(blue) === '["","","",""]', blue);
    ok('CONTENT2-1: a Red double push still writes e3:e4', JSON.stringify(ep({e4: P('R')}, {e2: P('R')})) === '["e3:e4","","",""]', ep({e4: P('R')}, {e2: P('R')}));
    ok('CONTENT2-1: a Blue double push along the rank still writes c7:d7', JSON.stringify(ep({d7: P('B')}, {b7: P('B')})) === '["","c7:d7","",""]', ep({d7: P('B')}, {b7: P('B')}));
}
// ---- audit 3.1.331 CONTENT2-2: 4PC castling rights never come back once the king has moved, even between home squares 7 and 8 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['FOURPC_SEATS', 'FOURPC_FILES', 'FOURPC_BACK', 'fourPCPrev', 'fourPCPrevKey', 'fourPCTurn', 'fourPCLastMover', 'fourPCCastleMem', 'fourPCPrevPath', 'fourPCResetIfNavigated', 'fourPCSeen', 'fourPCFail', 'is4PC', 'is4PCGame', 'fourPCTurnFrom', 'labelGeometry', 'fourPCGeometry', 'fourPCBoard', 'fourPCSquare', 'fourPCCastling'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const loc = {pathname: '/variants/4-player-chess/game/1'};
    const c = vm.createContext({console, Set, Math, parseInt, JSON, Object, location: loc, site: 'chesscom'});
    vm.runInContext('var lastScrapeFail;' + span, c);
    const castle = (board) => JSON.stringify(vm.runInContext(`fourPCCastling(${JSON.stringify(board)})`, c));
    const sq = (i) => vm.runInContext(`fourPCSquare('R', ${i})`, c);
    // classic Red back row: R d1, K h1 (index 8), R k1; the knight, bishop and queen between them gone
    const home = {[sq(4)]: {seat: 'R', type: 'R'}, [sq(8)]: {seat: 'R', type: 'K'}, [sq(11)]: {seat: 'R', type: 'R'}};
    const moved = {[sq(4)]: {seat: 'R', type: 'R'}, [sq(7)]: {seat: 'R', type: 'K'}, [sq(11)]: {seat: 'R', type: 'R'}};
    vm.runInContext('fourPCResetIfNavigated()', c);
    ok('CONTENT2-2: Red king on its home h1 with both rooks keeps both rights', castle(home) === '{"short":[1,0,0,0],"long":[1,0,0,0]}', castle(home));
    ok('CONTENT2-2: ...after Kh1-g1 (index 8 -> 7) Red may castle neither way', castle(moved) === '{"short":[0,0,0,0],"long":[0,0,0,0]}', castle(moved));
    ok('CONTENT2-2: ...and walking back to h1 does not restore them', castle(home) === '{"short":[0,0,0,0],"long":[0,0,0,0]}', castle(home));
    loc.pathname = '/variants/4-player-chess/game/2'; vm.runInContext('fourPCResetIfNavigated()', c);
    ok('CONTENT2-2: a new game (path change) derives the rights afresh', castle(home) === '{"short":[1,0,0,0],"long":[1,0,0,0]}', castle(home));
    const noRook = {[sq(8)]: {seat: 'R', type: 'K'}, [sq(11)]: {seat: 'R', type: 'R'}};
    ok('CONTENT2-2: a rook that left loses its side', castle(noRook) === '{"short":[1,0,0,0],"long":[0,0,0,0]}', castle(noRook));
    ok('CONTENT2-2: ...and coming back does not restore it', castle(home) === '{"short":[1,0,0,0],"long":[0,0,0,0]}', castle(home));
    ok('CONTENT2-2: scrapePosition4PC starts the rights afresh on an empty move table, before deriving them',
       /if \(lastFilled < 0\) fourPCCastleMem = null;\s*\n\s*const \{short, long\} = fourPCCastling\(board\);/.test(csrc));
}
// ---- audit 3.1.331 CONTENT2-3: an Auto Resign within 5 s of an Auto Draw offer is still pressed ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
        const span = ['RESIGN_CHECK_MS', 'CONFIRM_POLL_MS', 'repushAsResume', 'resignFailed', 'doGameAction'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const run = (seq) => {
        const c = vm.createContext({pressed: [], sent: [], clock: {t: 1e6}, setTimeout: () => {}});
        c.Date = {now: () => c.clock.t};
        vm.runInContext(`var site = 'x', lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false;
            const END_ACTION_SITES = {x: {resign: () => 'resign', draw: () => 'draw', confirm: () => null}};
            function sendToPanel(m) { sent.push(m); } function schedulePush() {} function bgLogAlways() {}
            function pressControl(b) { pressed.push(b); }` + ['END_ACTION_GAP_MS', 'endActionAt'].map(n => declSrc(csrc, n)).join('\n') + '\n' + span, c);
        for (const [at, kind] of seq) { c.clock.t = 1e6 + at; vm.runInContext(`doGameAction(${JSON.stringify(kind)})`, c); }
        return c.pressed.join(',');
    };
    ok('CONTENT2-3: draw at 0 s, resign at 3 s: both are pressed', run([[0, 'draw'], [3000, 'resign']]) === 'draw,resign', run([[0, 'draw'], [3000, 'resign']]));
    ok('CONTENT2-3: ...a second resign inside 5 s is still one press', run([[0, 'resign'], [2000, 'resign']]) === 'resign', run([[0, 'resign'], [2000, 'resign']]));
    ok('CONTENT2-3: ...a draw inside 5 s of a resign waits (its confirm may be open)', run([[0, 'resign'], [2000, 'draw']]) === 'resign', run([[0, 'resign'], [2000, 'draw']]));
    ok('CONTENT2-3: ...and a second draw inside 5 s is one press', run([[0, 'draw'], [1000, 'draw'], [6000, 'draw']]) === 'draw,draw', run([[0, 'draw'], [1000, 'draw'], [6000, 'draw']]));
}
// ---- audit 3.1.331 PUZPROBE-1: a SAN solution beside a FEN (chess.com Daily Puzzle) is read, not dropped as unread ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const i = cs.indexOf('const puzzleCaptures = new Map();'), j = cs.indexOf('\n});\n', cs.indexOf('self.puzzleCaptureDebug')) + 5;
    // the probe, in its own world, turns a payload into the `found` array the content side receives
    const probe = (payload) => {
        const ls = {}, ev = [];
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => [],
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        const w = vm.createContext({document: doc, JSON, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, XMLHttpRequest: function () {}});
        w.window = w; w.addEventListener = () => {}; w.XMLHttpRequest.prototype = {open() {}};
        vm.runInContext(pz, w);
        const sid = JSON.parse(ev[0].detail).s, n = ev.length;
        doc.dispatchEvent({type: sid + 'c', detail: JSON.stringify(payload)});
        return ev.slice(n).filter(e => e.type === sid + 'p').flatMap(e => JSON.parse(e.detail).found);
    };
    const run = (payload) => {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext('var config = null;\n' + cs.slice(i, j).replace(/^let puzSid = null;$/m, 'var puzSid = null;'), c);
        c.acceptPuzzleCaptures(probe(payload));
        return c;
    };
    const fen = '6k1/5pp1/7p/8/8/8/5PPP/R2R2K1 w - - 0 1';
    const a = run({puzzle: {id: 'daily-125', initialFen: fen, tcnMoveList: 'Rd8+ Kh7 Raa8'}});
    const got = a.puzzleCaptureFor(fen), dbg = a.puzzleCaptureDebug();
    ok('PUZPROBE-1: a daily SAN line beside its fen is stored as UCI for that position',
       got && got.line === 'd1d8 g8h7 a1a8' && got.id === 'daily-125' && dbg.unread === 0 && dbg.rejected === 0, {got, dbg});
    // 'Rd8#' is four characters that are ALSO valid TCN; that reading is illegal here, the SAN one is kept
    const b = run({puzzle: {id: 'daily-124', initialFen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', tcnMoveList: 'Rd8#'}});
    ok('PUZPROBE-1: a one-move SAN mate that also parses as TCN still reads as its SAN',
       (b.puzzleCaptureFor('6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1') || {}).line === 'd1d8', b.puzzleCaptureDebug());
    // a SAN line that is not legal from that fen stores nothing (counted rejected, never guessed)
    const c = run({puzzle: {id: 'daily-9', initialFen: fen, tcnMoveList: 'Qd8+ Kh7'}});
    ok('PUZPROBE-1: SAN that does not replay from the fen stores nothing', c.puzzleCaptureDebug().size === 0 && !c.puzzleCaptureFor(fen),
       c.puzzleCaptureDebug());
    // the rated TCN path is unchanged: e2e4 e7e5 in TCN is "mC0K"
    const d = run({puzzle: {id: 7, fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', tcnMoveList: 'mC0K'}});
    ok('PUZPROBE-1: a TCN solution still decodes as before',
       (d.puzzleCaptureFor('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') || {}).line === 'e2e4 e7e5', d.puzzleCaptureDebug());
}
// ---- puzzle capture helpers: the start positions offered, the legal pairing, and the lichess ply cut ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const i = cs.indexOf('const puzzleCaptures = new Map();'), j = cs.indexOf('\n});\n', cs.indexOf('self.puzzleCaptureDebug')) + 5;
    const c = vm.createContext({console: {log() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var config = null;\n' + cs.slice(i, j).replace(/^let puzSid = null;$/m, 'var puzSid = null;'), c);
    const fen = '6k1/5pp1/7p/8/8/8/5PPP/R2R2K1 w - - 0 1';
    // the first reading is not legal from the position, the second is: the legal one wins
    const fit = c.puzzleFirstFit([fen], ['e2e4', 'd1d8 g8h7']), none = c.puzzleFirstFit([fen], ['e2e4']);
    ok('PUZ-HELPERS: the first reading that replays legally is kept, an illegal one never is',
       fit.start === fen && fit.moves.join(' ') === 'd1d8 g8h7' && none.start === null && none.moves === null, {fit, none});
    // a short FEN is padded; a game's moves give the position after the full list, then after ply and ply+1
    const short = c.puzzleStartCandidates({fen: '6k1/8/8/8/8/8/8/6K1 b'});
    const game = c.puzzleStartCandidates({pgn: 'e4 e5 Nf3', ply: 1}).map(f => f.split(' ').slice(0, 2).join(' '));
    ok('PUZ-HELPERS: a short FEN is padded, and a game offers the full list, ply and ply+1 in that order',
       short.length === 1 && short[0] === '6k1/8/8/8/8/8/8/6K1 b - - 0 1'
       && JSON.stringify(game) === JSON.stringify(['rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b', 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w']), {short, game});
    // a solution that only fits after the payload's ply (not after the full list) is still stored, under that position
    c.acceptPuzzleCaptures([{pgn: 'e4 e5 Nf3', ply: 1, line: 'e7e5 g1f3', id: 'p1'}]);
    const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    ok('PUZ-HELPERS: a lichess line that replays only from the ply cut is stored for that position',
       (c.puzzleCaptureFor(afterE4) || {}).line === 'e7e5 g1f3' && c.puzzleCaptureDebug().rejected === 0, c.puzzleCaptureDebug());
    // Storm and chess.com rated: the payload's position is the one BEFORE the opponent's setup move, so the
    // rest of the line belongs to the position after it, which is the one the board shows
    c.acceptPuzzleCaptures([{fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 b - - 0 1', line: 'h7h6 d1d8 g8h7', id: 's1'}]);
    ok('PUZ-HELPERS: after the setup move the rest of the line is stored for the position on the board',
       (c.puzzleCaptureFor('6k1/5pp1/7p/8/8/8/5PPP/3R2K1 w - - 0 2') || {}).line === 'd1d8 g8h7'
       && (c.puzzleCaptureFor('6k1/5ppp/8/8/8/8/5PPP/3R2K1 b - - 0 1') || {}).line === 'h7h6 d1d8 g8h7', c.puzzleCaptureDebug());
}
// ---- audit 3.1.331 PUZPROBE-2: a fetch-caught puzzle body is scanned once and filed under 'fetch' ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const body = JSON.stringify({puzzles: [{id: 'ZZTEST', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 2 3', line: 'f3f7'}]});
    const run = async (pageReads) => {
        const ls = {}, ev = [], parsed = {n: 0};
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => [],
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        // a stand-in Response whose prototype the probe patches inside its own world, never the host's
        class Resp { constructor(b) { this.b = b; this.headers = {get: () => 'application/json'}; }
            clone() { return new Resp(this.b); } text() { return Promise.resolve(this.b); } json() { return Promise.resolve(JSON.parse(this.b)); } }
        const w = vm.createContext({document: doc, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            JSON: {stringify: JSON.stringify, parse: (t, r) => { if (String(t).includes('ZZTEST')) parsed.n++; return JSON.parse(t, r); }},
            MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, XMLHttpRequest: function () {},
            Response: Resp, fetch: async () => new Resp(body)});
        w.window = w; w.addEventListener = () => {}; w.XMLHttpRequest.prototype = {open() {}};
        vm.runInContext(pz, w);
        const sid = JSON.parse(ev[0].detail).s;
        const r = await w.fetch('/api/puzzle');
        if (pageReads) await r.json();
        for (let k = 0; k < 20; k++) await new Promise(res => setImmediate(res));
        const wheres = ev.filter(e => e.type === sid + 'p').flatMap(e => JSON.parse(e.detail).found.map(f => f.where));
        return {wheres, parsed: parsed.n};
    };
    const a = await run(false);
    ok('PUZPROBE-2: a fetched body the page never reads is parsed once and filed under fetch',
       JSON.stringify(a.wheres) === '["fetch"]' && a.parsed === 1, a);
    const b = await run(true);
    ok('PUZPROBE-2: ...and a body the page reads with res.json() is still emitted once', b.wheres.length === 1 && b.parsed === 1, b);
})().catch(e => { fails++; console.log('FAIL PUZPROBE-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 GAP-12: puz-probe.js wraps the page's own fetch, Response, WebSocket and XHR: the page notices nothing, and each source is read ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const data = {puzzles: [{id: 'ZZ', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 2 3', line: 'f3f7'}]}, body = JSON.stringify(data);
    const boot = () => {
        const ls = {}, ev = [], scripts = [], seen = {};
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => scripts,
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        // Node's REAL Response, whose body can be read only once, behind a prototype of its own for the probe to patch
        class Resp extends Response {}
        for (const k of ['json', 'text']) Resp.prototype[k] = function () { return Response.prototype[k].call(this); };
        Resp.prototype.clone = function () { return Object.setPrototypeOf(Response.prototype.clone.call(this), Resp.prototype); };
        class WS { constructor(url) { this.url = url; this.ls = []; } addEventListener(t, f) { if (t === 'message') this.ls.push(f); } }
        Object.assign(WS, {CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3});
        class XHR { addEventListener(t, f) { if (t === 'load') this.load = f; } open(...a) { this.opened = a; return 'opened'; } }
        const w = vm.createContext({document: doc, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            MutationObserver: class { constructor(f) { seen.nodes = f; } observe() {} }, setInterval: () => 0, clearInterval() {},
            XMLHttpRequest: XHR, WebSocket: WS, Response: Resp,
            fetch: async (...a) => { seen.fetched = a; return new Resp(body, {headers: {'content-type': 'application/json'}}); }});
        w.window = w; w.addEventListener = () => {};
        vm.runInContext(pz, w);
        const sid = JSON.parse(ev[0].detail).s;
        const where = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
            return ev.filter(e => e.type === sid + 'p').flatMap(e => JSON.parse(e.detail).found.map(f => f.where)).join(); };
        return {w, Resp, WS, scripts, seen, where, fire: (t) => doc.dispatchEvent({type: t})};
    };
    const reads = async (f) => { try { return JSON.stringify(await f()); } catch (e) { return 'threw ' + e.message; } };
    let p = boot(), got = await reads(async () => (await p.w.fetch('/x', {method: 'POST'})).json());
    ok('GAP-12: the page still reads its own fetch answer, and its arguments arrive', got === body && JSON.stringify(p.seen.fetched) === '["/x",{"method":"POST"}]', [got, p.seen.fetched]);
    p = boot(); got = await reads(() => new p.Resp(body).json());
    ok('GAP-12: res.json() hands the page its data, and a body the probe did not fetch is read there', got === body && await p.where() === 'res.json', got);
    p = boot(); got = await reads(() => new p.Resp(body).text());
    ok('GAP-12: ...and res.text() too', got === JSON.stringify(body) && await p.where() === 'res.text', got);
    p = boot(); got = await reads(() => new p.Resp('not json').json());
    ok('GAP-12: ...and an answer that is not JSON fails for the page as it always did', /^threw .*JSON/.test(got), got);
    p = boot(); const ws = new p.w.WebSocket('wss://x');
    ws.ls.forEach(f => { f({data: new ArrayBuffer(4)}); f({data: body}); });
    ok('GAP-12: a text frame of a socket is read, and the page gets its own socket', await p.where() === 'ws' && ws instanceof p.WS && ws instanceof p.w.WebSocket && ws.url === 'wss://x', await p.where());
    ok('GAP-12: ...with WebSocket.OPEN and the other states still there',
       ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].map(k => p.w.WebSocket[k]).join() === '0,1,2,3', p.w.WebSocket.OPEN);
    class PageSocket extends p.w.WebSocket { hello() { return 'hi'; } }
    ok('GAP-12: ...and a page\'s own subclass of WebSocket keeps its methods', await reads(() => new PageSocket('wss://y').hello()) === '"hi"');
    for (const [what, x] of [['text', {responseText: body}], ['json', {responseType: 'json', response: data}]]) {
        p = boot(); const q = new p.w.XMLHttpRequest(), ret = q.open('GET', '/x');
        Object.assign(q, x); q.load?.call(q);
        ok(`GAP-12: an XHR with a ${what} body is read, and open() works as before`, await p.where() === 'xhr' && ret === 'opened' && q.opened.join() === 'GET,/x', [await p.where(), ret]);
    }
    p = boot(); let peeked = false;
    p.seen.nodes([{addedNodes: [{tagName: 'SCRIPT', type: 'text/javascript', get textContent() { peeked = true; return ''; }}, {tagName: 'SCRIPT', type: 'application/json', textContent: body}]}]);
    ok('GAP-12: a JSON script of the page is read as it is added, a program is left alone', await p.where() === 'page' && !peeked, [await p.where(), peeked]);
    p = boot(); p.scripts.push({tagName: 'SCRIPT', type: 'application/json', textContent: body}); p.fire('DOMContentLoaded');
    ok('GAP-12: ...and one that got its text later is read when the page is ready', await p.where() === 'page', await p.where());
})().catch(e => { fails++; console.log('FAIL GAP-12 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 PANELBOARD-1: a new position on the panel board drops the old selection and its dots ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener() {}, removeEventListener() {}},
        document: {createElement: el, body: el('body')}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    const b = c.MephistoBoard(host, {position: 'start', onMove: (f, t) => { log.push(f + t); return true; },
        legalTargets: (sq) => sq === 'e2' ? ['e3', 'e4'] : []});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const shown = () => { const sel = [], dots = [];
        for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++) { const s = sq(f + r);
            if (s.style.boxShadow) sel.push(f + r);
            if (s.children.some(x => x.tag === 'div')) dots.push(f + r); }
        return {sel, dots: dots.sort()}; };
    sq('e2').on.click();
    ok('PANELBOARD-1: clicking e2 selects it and dots e3 and e4', JSON.stringify(shown()) === '{"sel":["e2"],"dots":["e3","e4"]}', shown());
    b.position(b.position());
    ok('...a same-position re-render keeps the selection', JSON.stringify(shown()) === '{"sel":["e2"],"dots":["e3","e4"]}', shown());
    b.position('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2');
    ok('PANELBOARD-1: a new position drops the highlight and the dots worked out for the old one',
       JSON.stringify(shown()) === '{"sel":[],"dots":[]}', shown());
    sq('e3').on.click();
    ok('...and a click on a stale dot plays no move from the now-empty e2', log.length === 0, log);
}
// ---- audit 3.1.331 PANELBOARD-2: a drag after a click leaves no legal-move dots behind ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    let under = null;   // the square the pointer is released over (null = off the board)
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener: (t, f) => { win[t] = f; }, removeEventListener() {}},
        document: {createElement: el, body: el('body'),
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    let accept = false; const log = [];
    const b = c.MephistoBoard(host, {position: 'start', onMove: (f, t) => { log.push(f + t); return accept; },
        legalTargets: (sq) => sq === 'e2' ? ['e3', 'e4'] : []});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const shown = () => { const sel = [], dots = [];
        for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++) { const s = sq(f + r);
            if (s.style.boxShadow) sel.push(f + r);
            if (s.children.some(x => x.tag === 'div')) dots.push(f + r); }
        return {sel, dots: dots.sort()}; };
    const drag = (from, to) => { under = to; sq(from).on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
        win.pointermove({clientX: 60, clientY: 60}); win.pointerup({clientX: 60, clientY: 60}); };
    sq('e2').on.click();
    ok('PANELBOARD-2: clicking e2 dots e3 and e4', JSON.stringify(shown()) === '{"sel":["e2"],"dots":["e3","e4"]}', shown());
    drag('g1', null);
    ok('PANELBOARD-2: a drag cancelled off the board leaves no dots from the earlier click', JSON.stringify(shown()) === '{"sel":[],"dots":[]}', shown());
    sq('e2').on.click();
    drag('g1', 'f3');
    ok('PANELBOARD-2: a rejected drag leaves no dots either', log.join() === 'g1f3' && JSON.stringify(shown()) === '{"sel":[],"dots":[]}', [log, shown()]);
    sq('e2').on.click(); accept = true;
    drag('e2', 'e4');
    b.position(b.position());   // the caller's re-render; a same placement keeps a live selection (PANELBOARD-1)
    sq('e3').on.click();
    ok('...and after an accepted drag and a re-render, no dots, and a click where one was plays nothing',
       log.join() === 'g1f3,e2e4' && JSON.stringify(shown()) === '{"sel":[],"dots":[]}', [log, shown()]);
}
// ---- audit 3.1.331 PANELBOARD-3: a promotion onMove rejects drops the highlight and dots, as any rejected move does ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    Object.defineProperty(host, 'firstChild', {get() { return host.children[0]; }});
    // the picker hangs off the destination square: find it by its square-<alg> class
    host.querySelector = (sel) => { const want = sel.slice(1); for (const row of host.children[0].children)
        for (const s of row.children || []) if ((s.className || '').split(' ').includes(want)) return s; return null; };
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener() {}, removeEventListener() {}},
        document: {createElement: el, body: el('body')}});
    c.self = c;
    vm.runInContext(pb, c);
    let accept = false; const log = [];
    // a page that asks for any white pawn move to the last rank, legal or not
    c.MephistoBoard(host, {position: '7k/4P3/8/8/8/8/8/4K3 w - - 0 1',
        onMove: (f, t, p) => { log.push(f + t + (p || '')); return accept; },
        needsPromotion: (f, t) => f === 'e7' && t[1] === '8' ? 'w' : null,
        legalTargets: (sq) => sq === 'e7' ? ['e8'] : []});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const shown = () => { const sel = [], dots = [];
        for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++) { const s = sq(f + r);
            if (s.style.boxShadow) sel.push(f + r);
            if (s.children.some(x => x.tag === 'div')) dots.push(f + r); }
        return {sel, dots: dots.sort()}; };
    const pick = (t) => { const menu = host.children[0].children.find(x => x.tag === 'div' && x.children.some(y => y.textContent));
        menu.children.find(x => x.textContent === t).on.click({stopPropagation() {}}); };
    sq('e7').on.click();
    ok('PANELBOARD-3: clicking e7 selects it and dots e8', JSON.stringify(shown()) === '{"sel":["e7"],"dots":["e8"]}', shown());
    sq('d8').on.click();
    pick('N');
    ok('PANELBOARD-3: an illegal promotion onMove rejects after the pick drops the highlight and the dot',
       log.join() === 'e7d8n' && JSON.stringify(shown()) === '{"sel":[],"dots":[]}', [log, shown()]);
    sq('e7').on.click();
    sq('e8').on.click();
    pick('Q');
    ok('...a promotion rejected while a match runs does the same', log.join() === 'e7d8n,e7e8q' && JSON.stringify(shown()) === '{"sel":[],"dots":[]}', [log, shown()]);
}
// ---- audit 3.1.335 BOTGAMES-1: every bot line is replayed through chess.js and must END THE GAME ----
// bot-games.js says this rule "is pinned in the suite by replaying each line"; until this block it was not.
// A bad entry fails silently at runtime: the page's game.move() refuses a wrong SAN without throwing, the
// replay stops, and the bot then plays for real -- or a wrong winner lets the line run from the wrong side
// and the mate goes to the bot. So the library is held to it here, line by line.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/bot-games.js', 'utf8'), c);
    // what is wrong with one entry, [] when nothing is
    vm.runInContext(`var vetLine = (g) => {
        const bad = [];
        if (!g || typeof g.id !== 'string' || !g.id || typeof g.name !== 'string' || !g.name) bad.push('no id/name');
        if (!(g.winner === 'white' || g.winner === 'black' || g.winner === null)) bad.push('winner ' + g.winner);
        const moves = Array.isArray(g.moves) ? g.moves : [];
        if (!moves.length) bad.push('no moves');
        const x = new Chess();
        for (let i = 0; i < moves.length; i++) {
            if (x.isGameOver()) { bad.push('over before ply ' + (i + 1)); break; }
            let m = null;
            try { m = x.move(moves[i]); } catch (e) { m = null; }
            if (!m) { bad.push('illegal ply ' + (i + 1) + ' ' + moves[i]); break; }
            // the page is handed the SAN as written, so it must be chess.js's own spelling of the move
            if (m.san !== moves[i]) bad.push('ply ' + (i + 1) + ' ' + moves[i] + ' is ' + m.san);
        }
        if (bad.length) return bad;
        if (g.winner) {
            if (!x.isCheckmate()) bad.push('winner ' + g.winner + ' but no mate');
            else if (x.turn() !== (g.winner === 'white' ? 'b' : 'w')) bad.push('mated side is ' + (x.turn() === 'w' ? 'white' : 'black'));
        } else if (x.isCheckmate()) bad.push('no winner recorded but it ends in mate');
        // no winner: a draw the board itself declares, or one the panel claims (endWith 'draw')
        else if (!x.isGameOver() && g.endWith !== 'draw') bad.push('ends unfinished without endWith draw');
        return bad;
    };`, c);
    const games = vm.runInContext('self.MephistoBotGames', c);
    const vet = (g) => vm.runInContext('vetLine', c)(g);
    ok('BOTGAMES-1 (3.1.335): the library is there and not empty', Array.isArray(games) && games.length >= 18, games && games.length);
    const ids = games.map(g => g.id);
    ok('BOTGAMES-1 (3.1.335): every id is unique', new Set(ids).size === ids.length, ids);
    const broken = games.map(g => [g.id, vet(g)]).filter(([, b]) => b.length);
    ok('BOTGAMES-1 (3.1.335): every line is legal, in chess.js SAN, and ends the game the way its entry says', broken.length === 0, broken);
    ok('BOTGAMES-1 (3.1.335): the lines that win end in mate by the recorded winner',
       games.filter(g => g.winner).length >= 17 && games.filter(g => g.winner).every(g => !vet(g).length));
    // the checker itself has teeth: each kind of bad entry the header warns about is caught
    const sch = games.find(g => g.id === 'scholars'), g9 = games.find(g => g.id === 'cc_classic9');
    const mut = {
        'a line one ply short of mate': {...sch, moves: sch.moves.slice(0, -1)},
        'the winner set to the wrong colour': {...sch, winner: 'black'},
        'a SAN typo': {...sch, moves: [...sch.moves.slice(0, -1), 'Qf7']},
        'a non-canonical SAN': {...sch, moves: ['e2e4', ...sch.moves.slice(1)]},
        'moves after the mate': {...sch, moves: [...sch.moves, 'Kxf7']},
        'the drawn G9 without its endWith draw': (() => { const { endWith, ...rest } = g9; return rest; })(),
    };
    for (const [what, g] of Object.entries(mut))
        ok(`BOTGAMES-1 (3.1.335): the pin catches ${what}`, vet(g).length > 0, vet(g));
}
// ---- audit 3.1.331 CBPROBE-1: the ChessBase late re-measure asks the probe, so a scroll during the think moves the drag with the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const probe = fs.readFileSync(ROOT + '/src/scripts/cb-probe.js', 'utf8');
    // the real probe and the real content-script side over a synchronous fake event bus
    const listeners = {};
    const document = {
        addEventListener: (n, f) => (listeners[n] = listeners[n] || []).push(f),
        dispatchEvent: (e) => { (listeners[e.type] || []).forEach(f => f(e)); return true; },
    };
    class CustomEvent { constructor(type, o) { this.type = type; this.detail = o && o.detail; } }
    let scroll = 0;
    const canvas = {width: 740, getBoundingClientRect: () => ({left: 100, top: 200 - scroll, width: 740, height: 740})};
    const gameKernel = {game: {addOnCurPosChangedListener() {}}, getCurPos: () => ({toFEN: () => '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1'}),
        boardWin: {x0: 34, y0: 94, nMarginW: 20, nSqPix: 82, blackIsBottom: false, singleClickDisabled: true}, boardArea: {cbcanvas: {canvas}}};
    const c = vm.createContext({document, CustomEvent, window: {V35s: {gameKernel}}, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0,
        DOMRect: class { constructor(x, y, w, h) { Object.assign(this, {x, y, width: w, height: h, left: x, top: y}); } },
        config: null, schedulePush() {}, site: 'chessbase', getBoard: () => null});
    vm.runInContext(`let ttState = null, ttSid = null, puzSid = null, cbState = null, cbSid = null; const PROBE_TYPES = ['cb'];`
        + ['onProbeAnnounce', 'cbQuery', 'cbFen', 'cbGeometry', 'clickableBoardBounds'].map(n => declSrc(csrc, n) + '\n').join('\n')
        + `document.addEventListener('m9', onProbeAnnounce);`, c);
    vm.runInContext(probe, c);
    vm.runInContext('cbQuery()', c);   // the scrape the move was computed from
    const before = vm.runInContext('clickableBoardBounds()', c);
    ok('CBPROBE-1: the board rectangle at arrival is the live one', before && before.y === 314, before && before.y);
    scroll = 300;   // the user scrolls during the think: no DOM change, so no push re-scrapes
    const late = vm.runInContext('clickableBoardBounds()', c);   // what refreshBoardGeometry reads
    ok('CBPROBE-1: the late re-measure follows a 300 px scroll (board top 14, not the cached 314)', late && late.y === 14 && late.x === 154, late && [late.x, late.y]);
}
// ---- audit 3.1.332 CONTENT1-1 / PUZPROBE-1: a Daily Puzzle SAN capture with a result or move-number token still decodes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pz = declSrc(cs, 'puzzleSanToUci');
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    try { vm.runInContext(pz, c); } catch (e) { ok('CONTENT1-1: puzzleSanToUci slice loads', false, e.message); }
    const fen = '6k1/5pp1/7p/8/8/8/5PPP/R2R2K1 w - - 0 1', want = 'd1d8 g8h7 a1b1';
    const run = (t) => { try { return c.puzzleSanToUci(fen, t); } catch (e) { return 'threw ' + e.message; } };
    ok('CONTENT1-1: a plain SAN line still decodes', run('Rd8+ Kh7 Rb1') === want, run('Rd8+ Kh7 Rb1'));
    ok('CONTENT1-1: a trailing result token (1-0, *, 1/2-1/2) is dropped, not a reason to reject the line',
       run('Rd8+ Kh7 Rb1 1-0') === want && run('Rd8+ Kh7 Rb1 *') === want && run('Rd8+ Kh7 Rb1 1/2-1/2') === want,
       [run('Rd8+ Kh7 Rb1 1-0'), run('Rd8+ Kh7 Rb1 *'), run('Rd8+ Kh7 Rb1 1/2-1/2')]);
    ok('CONTENT1-1: move-number tokens (1. / 1...) are dropped', run('1. Rd8+ Kh7 2. Rb1') === want && run('1. Rd8+ 1... Kh7 2. Rb1 1-0') === want,
       [run('1. Rd8+ Kh7 2. Rb1'), run('1. Rd8+ 1... Kh7 2. Rb1 1-0')]);
    ok('CONTENT1-1: a line with a parenthesised variation is still refused', run('Rd8+ Kh7 (Kh8) Rb1') === null, run('Rd8+ Kh7 (Kh8) Rb1'));
    ok('CONTENT1-1: a line that is only a result is null, not an empty answer', run('1-0') === null, run('1-0'));
}
// ---- audit 3.1.332 CONTENT1-2: a move sent with think=null budgets the configured think, so the watchdog never drops the guard mid-think ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const mv = ['movingWatchdog', 'movingSince', 'movingBudget', 'movingSpeculative', 'moveGen', 'beginMoving', 'endMoving'].map(n => declSrc(cs, n)).join('\n');
    let T = 0, timers = [], pushes = 0;
    const c = vm.createContext({console, Number, Date: {now: () => T},
        setTimeout: (f, ms) => { timers.push({at: T + ms, f}); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; },
        schedulePush: () => { pushes++; }});
    try { vm.runInContext('var moving = false; var config;\n' + mv + '\nthis.st = () => ({moving, movingBudget});', c); }
    catch (e) { ok('CONTENT1-2: beginMoving slice loads', false, e.message); }
    const runTo = (t) => { T = t; for (const x of timers) if (x.f && x.at <= t) { const f = x.f; x.f = null; f(); } };
    try {
        // plain Simulated Think Time of 20 s: the panel sends think=null, the timing rides in config
        c.config = {think_time: 20000, think_variance: 0, move_time: 400, move_variance: 400};
        c.beginMoving(null, false);
        runTo(15001);
        ok('CONTENT1-2: a 20 s configured think with think=null keeps the guard past 15 s', c.st().moving === true && pushes === 0, [c.st(), pushes]);
        runTo(20000 + 1280 + 14999);
        ok('CONTENT1-2: ...through the think, the clicks at the Fitts ceiling and the 15 s grace', c.st().moving === true, c.st());
        runTo(20000 + 1280 + 15001);
        ok('CONTENT1-2: ...and the watchdog still frees a move that never resolves after that', c.st().moving === false && pushes === 1, [c.st(), pushes]);
        // the variance is part of the largest think the draw can give
        T = 0; timers = []; pushes = 0;
        c.config = {think_time: 10000, think_variance: 8000, move_time: 0, move_variance: 0};
        c.beginMoving(undefined, false);
        ok('CONTENT1-2: think_time + think_variance is budgeted (undefined think too)', c.st().movingBudget === 33000, c.st());
        // an explicit per-move think (humanize) still wins over the configured one
        c.beginMoving(3000, false);
        ok('CONTENT1-2: an explicit think is budgeted as sent, not the configured one', c.st().movingBudget === 18000, c.st());
        c.config = undefined;
        c.beginMoving(null, false);
        ok('CONTENT1-2: no config yet still arms the plain 15 s grace', c.st().movingBudget === 15000, c.st());
    } catch (e) { ok('CONTENT1-2: beginMoving ran', false, e.message); }
}
// ---- audit 3.1.332 CONTENT2-1: a 4PC en-passant square lasts until the PUSHER moves again, not one ply ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['FOURPC_SEATS', 'FOURPC_FILES', 'FOURPC_BACK', 'fourPCPrev', 'fourPCPrevKey', 'fourPCTurn', 'fourPCLastMover', 'fourPCCastleMem', 'fourPCPrevPath', 'fourPCResetIfNavigated', 'fourPCSeen', 'fourPCFail', 'is4PC', 'is4PCGame', 'fourPCTurnFrom', 'labelGeometry', 'fourPCGeometry', 'fourPCBoard', 'fourPCSquare', 'fourPCCastling', 'fourPCDiff', 'fourPCEnPassant'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const c = vm.createContext({console, Set, Math, parseInt, JSON, Array, location: {pathname: '/variants/4-player-chess/game/1'}, site: 'chesscom'});
    vm.runInContext('var lastScrapeFail;' + span, c);
    const P = (seat) => ({seat, type: 'P'});
    // the same bookkeeping scrapePosition4PC does: each board change feeds the previous field back in
    let prev = null, field = null;
    const ply = (board) => { field = vm.runInContext(`fourPCEnPassant(${JSON.stringify(board)}, ${JSON.stringify(prev)}, ${JSON.stringify(field)})`, c); prev = board; return JSON.stringify(field); };
    const b0 = {g2: P('R'), h4: P('G'), c5: P('B'), e13: P('Y')};
    ply(b0);
    const b1 = {g4: P('R'), h4: P('G'), c5: P('B'), e13: P('Y')};
    ok('CONTENT2-1: Red g2-g4 writes g3:g4', ply(b1) === '["g3:g4","","",""]', field);
    const b2 = {g4: P('R'), h4: P('G'), d5: P('B'), e13: P('Y')};
    ok('CONTENT2-1: ...it survives Blue\'s move', ply(b2) === '["g3:g4","","",""]', field);
    const b3 = {g4: P('R'), h4: P('G'), d5: P('B'), e12: P('Y')};
    ok('CONTENT2-1: ...and Yellow\'s, so Green to move still sees h4xg3 e.p.', ply(b3) === '["g3:g4","","",""]', field);
    const b4 = {g4: P('R'), h5: P('G'), d5: P('B'), e12: P('Y')};
    ok('CONTENT2-1: ...Green moving does not clear it', ply(b4) === '["g3:g4","","",""]', field);
    const b5 = {g5: P('R'), h5: P('G'), d5: P('B'), e12: P('Y')};
    ok('CONTENT2-1: Red moving again clears its own entry', ply(b5) === '["","","",""]', field);
    // a Blue double push, then Yellow's pawn captures that Blue pawn: the entry goes with the pawn
    prev = {b7: P('B'), c8: P('Y')}; field = ['', '', '', ''];
    ok('CONTENT2-1: a Blue push along the rank writes c7:d7', ply({d7: P('B'), c8: P('Y')}) === '["","c7:d7","",""]', field);
    ok('CONTENT2-1: ...and is dropped once that pawn is taken', ply({d7: P('Y')}) === '["","","",""]', field);
    // a multi-ply jump (missed scrapes) cannot say who moved in between: it starts empty
    prev = b0; field = ['g3:g4', '', '', ''];
    ok('CONTENT2-1: a multi-ply diff carries nothing', ply({g4: P('R'), h5: P('G'), d5: P('B'), e12: P('Y')}) === '["","","",""]', field);
    ok('CONTENT2-1: scrapePosition4PC feeds the previous field back in', /fourPCEp = fourPCEnPassant\(board, fourPCPrev, fourPCEp\);/.test(csrc));
}
// ---- audit 3.1.332 CONTENT2-2: a 4PC re-scrape while the move table lags keeps the turn the board diff gave ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fourPC = ['FOURPC_SEATS', 'FOURPC_FILES', 'FOURPC_BACK', 'fourPCPrev', 'fourPCPrevKey', 'fourPCTurn', 'fourPCLastMover', 'fourPCCastleMem', 'fourPCPrevPath', 'fourPCResetIfNavigated', 'fourPCSeen', 'fourPCFail', 'is4PC', 'is4PCGame', 'fourPCTurnFrom', 'labelGeometry', 'fourPCGeometry', 'fourPCBoard', 'fourPCSquare', 'fourPCCastling', 'fourPCDiff', 'fourPCEnPassant', 'fourPCModeCache', 'fourPCMode', 'fourPCModeDetect', 'fourPCModeLast', 'fourPCModeLog', 'scrapePosition4PC', 'fourPCSquareXY', 'fourPCOurSeat'].map(n => declSrc(csrc, n)).join('\n');
    // a fake chess.com 4PC DOM: coordinate labels, translated .piece nodes, the four-column move table
    const SZ = 50, files = 'abcdefghijklmn', seatIdx = {R: 0, B: 1, Y: 2, G: 3};
    let pieces = {}, cells = [];
    const labels = [];
    for (let r = 1; r <= 14; r++) labels.push({textContent: String(r), getAttribute: k => ({x: '0.1', y: String(14 - r + 0.5)})[k]});
    for (let i = 0; i < 14; i++) labels.push({textContent: files[i], getAttribute: k => ({x: String(i + 0.5), y: '13.9'})[k]});
    const svg = {getAttribute: () => 'Coordinates', querySelectorAll: () => labels, parentElement: null};
    const document = {
        body: {innerText: ''},
        querySelector: (s) => s === '.TheBoard-squares' ? {getBoundingClientRect: () => ({width: 14 * SZ, left: 0, top: 0})}
                           : s === '.game-details-type' ? {innerText: '2 | 10 Teams'} : null,
        querySelectorAll: (s) => {
            if (s === 'svg') return [svg];
            if (s === '.moves-table-cell.moves-move') return cells.map(t => ({textContent: t}));
            if (s === '.piece') return Object.entries(pieces).map(([sq, [seat, type]]) => {
                const col = files.indexOf(sq[0]), row = 14 - parseInt(sq.slice(1));
                return {hasAttribute: () => false,
                        getAttribute: k => ({style: `transform: translate(${col * SZ}px, ${row * SZ}px)`, 'data-piece': type, 'data-color': String(seatIdx[seat])})[k]};
            });
            return [];
        },
    };
    const c = vm.createContext({console, Set, Map, Math, parseInt, parseFloat, JSON, Object, Array, String, Number, RegExp,
        document, location: {pathname: '/variants/4-player-chess/game/123', search: ''}, site: 'chesscom', config: {},
        bgLogAlways: () => {}, getComputedStyle: () => ({transform: 'none'})});
    let turns = null;
    try {
        vm.runInContext('var lastScrapeFail;' + fourPC, c);
        const turn = () => { const f = vm.runInContext('scrapePosition4PC()', c); return f ? f.split(':')[3].split('-')[0] : f; };
        pieces = {h1: ['R', 'K'], e2: ['R', 'P'], a8: ['B', 'K'], b5: ['B', 'P'], g14: ['Y', 'K'], e13: ['Y', 'P'], n7: ['G', 'K'], m6: ['G', 'P']};
        cells = ['e4', 'b6', 'e12'];   // Red, Blue, Yellow played: Green to move
        turns = [turn()];
        delete pieces.m6; pieces.l6 = ['G', 'P'];   // Green m6-l6 repaints; the table has not caught up
        turns.push(turn(), turn());                  // the first scrape of the new board, then a second one
        cells.push('l6');                           // the table catches up
        turns.push(turn());
        delete pieces.e2; pieces.e4 = ['R', 'P'];   // Red e2-e4, table lagging again
        turns.push(turn(), turn());
    } catch (e) { turns = String(e && e.message || e); }
    ok('CONTENT2-2: the harness scraped all six positions', Array.isArray(turns) && turns.every(Boolean), turns);
    ok('CONTENT2-2: Green to move, then Red after Green\'s move while the table lags', Array.isArray(turns) && turns[0] === 'G' && turns[1] === 'R', turns);
    ok('CONTENT2-2: ...a second scrape of that board still says Red, not Green again', Array.isArray(turns) && turns[2] === 'R', turns);
    ok('CONTENT2-2: ...and it stays Red once the table catches up', Array.isArray(turns) && turns[3] === 'R', turns);
    ok('CONTENT2-2: Red\'s own move then gives Blue on both scrapes of the lagging table', Array.isArray(turns) && turns[4] === 'B' && turns[5] === 'B', turns);
}
// ---- audit 3.1.332 CONTENT2-3: lichess's "1.5+1" is a 90 s base, not 5 minutes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnText = declSrc(csrc, 'tcBaseSeconds') + '\n';
    const cc = vm.createContext({}); vm.runInContext(fnText, cc);
    const got = vm.runInContext("[tcBaseSeconds('1.5+1 • Casual • Bullet'), tcBaseSeconds('1.5+0'), tcBaseSeconds('\\n 1.5+1\\n • Rated • Bullet')].join()", cc);
    ok('CONTENT2-3: lichess 1.5+1 / 1.5+0 read as a 90 s base', got === '90,90,90', got);
    const old = vm.runInContext("[tcBaseSeconds('5+3 • Rated • Blitz'), tcBaseSeconds('½+0'), tcBaseSeconds('1½+1'), tcBaseSeconds('¾+0'), tcBaseSeconds('3 | 2'), tcBaseSeconds('10 min'), tcBaseSeconds('30 sec'), tcBaseSeconds('')].join()", cc);
    ok('CONTENT2-3: ...and every other spelling reads as before', old === '300,30,90,45,180,600,30,', old);
}
// ---- audit 3.1.332 CONTENT2-4: Grind Mode and Accept Rematch send no trusted click into our panel when it covers the button ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const panel = {id: 'panel', contains: () => false};
    const mkBtn = () => { const b = {clicks: 0, click() { b.clicks++; }, getBoundingClientRect: () => ({left: 100, top: 200, width: 40, height: 20}),
        contains: (n) => n === b, classList: {contains: () => true}, offsetParent: {}, disabled: false}; return b; };
    const run = (covered, which) => {
        const btn = mkBtn(), sent = [], timers = [];
        const c = vm.createContext({console, Math, site: 'lichess', bgLogAlways() {}, grindCancel() {},
            document: {elementFromPoint: (x, y) => (x === 120 && y === 210) ? (covered ? panel : btn) : null, contains: () => true},
            chrome: {runtime: {sendMessage: (m) => sent.push(m), lastError: null}},
            setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout() {},
            GRIND_SITES: {lichess: {box: () => ({})}}, panelRunning: () => true, heldWhileAway: () => false,
            config: {accept_rematch: true, autoplay: true}, rematchOffer: () => btn, REMATCH_PAUSE_MS: [0, 0], REMATCH_VERIFY_MS: 0, REMATCH_REARM_MS: 0});
        vm.runInContext('var rematchTimer = null; const GRIND_VERIFY_MS = 0; function useBackend() { return false; }' + ['clickLandsOn', 'trustedPress', 'grindClick', 'rematchTick'].map(n => declSrc(csrc, n)).join('\n') + '\n', c);
        if (which === 'grind') vm.runInContext('grindClick', c)(btn);
        else { vm.runInContext('rematchTick()', c); timers.shift()(); }
        const cdp = sent.filter(m => m.cdpClick).length;
        while (timers.length) timers.shift()();   // the verify fallbacks
        return {cdp, clicks: btn.clicks};
    };
    let r;
    r = run(true, 'grind');
    ok('CONTENT2-4: Grind Mode under the panel sends no coordinate click and clicks the button itself once', r.cdp === 0 && r.clicks === 1, r);
    r = run(false, 'grind');
    ok('CONTENT2-4: ...an uncovered button still gets the trusted click', r.cdp === 1, r);
    r = run(true, 'rematch');
    ok('CONTENT2-4: Accept Rematch under the panel sends no coordinate click and clicks the offer itself once', r.cdp === 0 && r.clicks === 1, r);
    r = run(false, 'rematch');
    ok('CONTENT2-4: ...an uncovered offer still gets the trusted click', r.cdp === 1, r);
}
// ---- audit 3.1.332 PUZPROBE-2: the socket wrapper keeps a page subclass of WebSocket intact ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const ls = {}, ev = [];
    const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => [],
        dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
    const w = vm.createContext({document: doc, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; }, JSON,
        MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, XMLHttpRequest: function () {},
        WebSocket: class { constructor(u) { this.url = u; this.h = []; } addEventListener(t, f) { this.h.push([t, f]); } }});
    w.window = w; w.addEventListener = () => {}; w.XMLHttpRequest.prototype = {open() {}};
    vm.runInContext(pz, w);
    const r = vm.runInContext(`
        class Sock extends WebSocket { constructor(u) { super(u); this.tag = 'x'; } ping() { return 'pong'; } }
        const s = new Sock('wss://a'), p = new WebSocket('wss://b');
        ({sub: s instanceof Sock, ping: typeof s.ping === 'function' && s.ping(), tag: s.tag, url: s.url,
          subTapped: s.h.some(x => x[0] === 'message'), plainTapped: p.h.some(x => x[0] === 'message'),
          plainIs: p instanceof WebSocket, open: WebSocket.OPEN})`, w);
    ok('PUZPROBE-2: a page subclass of WebSocket keeps its prototype and methods under the probe',
       r.sub && r.ping === 'pong' && r.tag === 'x' && r.url === 'wss://a', r);
    ok('PUZPROBE-2: ...and both the subclass and a plain socket are still tapped for message frames',
       r.subTapped && r.plainTapped && r.plainIs, r);
}
// ---- audit 3.1.332 PANELBOARD-1: a touch drag the browser cancels (pointercancel) disarms the drag and drops its ghost ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    const body = el('body');
    let under = 'e5';
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener: (t, f) => { (win[t] = win[t] || []).push(f); }, removeEventListener: (t, f) => { win[t] = (win[t] || []).filter(x => x !== f); }},
        document: {createElement: el, body,
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    c.MephistoBoard(host, {position: 'start', onMove: (f, t) => { log.push(f + t); return true; }});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const fire = (t, e) => { for (const f of [...(win[t] || [])]) f(e); };
    ok('PANELBOARD-1: a square holding a piece takes touch drags itself (touch-action:none), an empty one still pans the page',
       sq('e2').style.touchAction === 'none' && sq('e4').style.touchAction !== 'none', [sq('e2').style.touchAction, sq('e4').style.touchAction]);
    sq('e2').on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
    fire('pointermove', {clientX: 10, clientY: 30});
    const ghost = body.children.find(x => x.tag === 'img');
    fire('pointercancel', {clientX: 10, clientY: 30});
    ok('PANELBOARD-1: pointercancel removes the drag ghost and every window listener',
       ghost && ghost.gone && !(win.pointermove || []).length && !(win.pointerup || []).length && !(win.pointercancel || []).length,
       [!!ghost, ghost && ghost.gone, Object.keys(win).map(k => k + ':' + win[k].length)]);
    fire('pointerup', {clientX: 10, clientY: 60});
    ok('...and a later tap elsewhere plays no move from the old square', log.length === 0, log);
}
// ---- audit 3.1.332 PANELBOARD-2: a click on a capture target that jitters past the drag threshold still plays the capture ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    let under = null;
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener: (t, f) => { win[t] = f; }, removeEventListener: (t, f) => { if (win[t] === f) delete win[t]; }},
        document: {createElement: el, body: el('body'),
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    c.MephistoBoard(host, {position: '4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1', onMove: (f, t) => { log.push(f + t); return true; },
        legalTargets: (sq) => sq === 'e4' ? ['e5', 'd5'] : []});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    // a press that wanders 6px but is released on the square it started on
    const jitter = (alg) => { under = alg; sq(alg).on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
        win.pointermove({clientX: 16, clientY: 12}); win.pointerup({clientX: 16, clientY: 12}); };
    sq('e4').on.click();
    jitter('d5');
    ok('PANELBOARD-2: with e4 selected, a 6px-jittery click on the enemy pawn on d5 plays e4d5', log.join() === 'e4d5', log);
    log.length = 0;
    jitter('e4');
    ok('...a jittery press on a piece with nothing selected plays nothing', log.length === 0, log);
    // a real click is always preceded by its own press, which clears the swallow a dragged release
    // arms (audit 3.1.335 PANELBOARD-1); a bare click here would be eaten and leave e4 unselected
    sq('e4').on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
    win.pointerup({clientX: 10, clientY: 10});
    sq('e4').on.click();
    ok('...a plain click after a jittery press still picks the pawn up', !!sq('e4').style.boxShadow, sq('e4').style.boxShadow);
    jitter('e4');
    ok('...and a jittery click on the selected piece itself plays nothing', log.length === 0, log);
}
// ---- audit 3.1.335 BOTGAMES-1: the suite really replays every bot line, as bot-games.js says ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const header = fs.readFileSync(ROOT + '/src/scripts/bot-games.js', 'utf8');
    ok('BOTGAMES-1 (3.1.335): bot-games.js still points at the suite pin',
       header.includes('pinned in the suite by replaying each line through chess.js'));
    const suite = suiteSource(__filename);
    const at = suite.indexOf('// ---- audit 3.1.335 BOTGAMES-1: every bot line is replayed through chess.js');
    ok('BOTGAMES-1 (3.1.335): test_popup_logic.js has a block that replays every MephistoBotGames line', at >= 0);
    if (at >= 0) {
        const end = suite.indexOf('\n// ---- audit', at + 10);
        const block = suite.slice(at, end < 0 ? undefined : end + 1);
        const before = fails;
        new Function('fs', 'vm', 'ROOT', 'bump', `let fails = 0; ${block}; bump(fails);`)(
            fs, {createContext: vm.createContext, runInContext: vm.runInContext},
            ROOT, (n) => { fails += n; });
        ok('BOTGAMES-1 (3.1.335): the pin it holds passes on the current library', fails === before);
    }
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const psrc = panelSource();
    // the real drag-end listener, run on a right-docked panel dragged to the middle of the screen
    const a = csrc.indexOf("window.addEventListener('mouseup', () => {\n        // Only a real drag-end");
    const b = csrc.indexOf('}, {signal});', a);
    const body = a < 0 || b < 0 ? '' : csrc.slice(csrc.indexOf('{', a) + 1, b);
    let pushed = 0, saved = 0;
    const c = {dragging: true, dragMoved: true, panelDock: 'right', frame: {style: {}},
               wrap: {getBoundingClientRect: () => ({left: 700, right: 1154})}, saveOverlayBox: () => { saved++; }, overlayEl: () => null, RESTORE_BADGE_ID: "b",
               window: {innerWidth: 1500}, document: {documentElement: {clientWidth: 1500}}, applyPanelStyle() {},
               self: {MephistoPanel: {panelStyleChanged: () => { pushed++; }}}};
    vm.createContext(c);
    try { vm.runInContext('(() => {' + body + '})()', c); } catch (e) { console.log('  threw ' + e.message); }
    ok('CONTENT1-1 (3.1.335): a drag that undocks the panel stores it as free', c.panelDock === 'free' && saved === 1, c.panelDock);
    ok('CONTENT1-1 (3.1.335): ...and tells the panel, so its Dock select stops saying Right', pushed === 1, pushed);
    // a drag of an already-free panel has nothing to tell
    pushed = 0; Object.assign(c, {dragging: true, dragMoved: true, panelDock: 'free'});
    try { vm.runInContext('(() => {' + body + '})()', c); } catch (e) { /* */ }
    ok('CONTENT1-1 (3.1.335): a free panel dragged again does not re-sync the select', pushed === 0, pushed);
    // the panel side: the hook is exported and re-reads the dock into #qs_dock
    ok('CONTENT1-1 (3.1.335): MephistoPanel exports panelStyleChanged', /self\.MephistoPanel = \{[\s\S]*?panelStyleChanged: \(\) =>/.test(psrc));
    const s2 = psrc.indexOf('function sync_panel_style_rows()');
    const e2 = s2 < 0 ? -1 : psrc.indexOf('\n}\n', s2);
    const dk = {value: 'right'};
    const pc = {IS_CONTENT_SCRIPT: true, self: {MephistoContent: {handle: (m) => m.panelStyleRead ? {opacity: 80, dock: 'free'} : null}},
                PANEL_ROOT: {getElementById: (id) => id === 'qs_dock' ? dk : null}};
    vm.createContext(pc);
    try {
        vm.runInContext(declSrc(psrc, 'read_panel_style') + '\n' + (s2 < 0 ? '' : psrc.slice(s2, e2 + 3)) + ';sync_panel_style_rows();', pc);
    } catch (e) { console.log('  threw ' + e.message); }
    ok('CONTENT1-1 (3.1.335): the sync sets the Dock select to the content script\'s value', dk.value === 'free', dk.value);
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the real blur selector + applyHideOpponent, and the real pushPosition, with the page stubbed
    const D = (n) => declSrc(csrc, n) + '\n';
    const code = D('HIDE_OPP_SELECTORS') + D('oppBox') + 'let hideOppMatched = null;\n' + ['hideOppStyle', 'hideOppSelector', 'applyHideOpponent', 'pushPosition'].map(D).join('')
        + '\n;globalThis.apply = applyHideOpponent; globalThis.push = pushPosition; globalThis.styleText = () => hideOppStyle && hideOppStyle.textContent;';
    let flipped = false, orient = 'white', sent = 0;
    const head = {appendChild: (el) => { el.isConnected = true; }};
    const c = {site: 'chesscom', boardFlippedFromSide: () => flipped, playerColor: () => 'white', getOrientation: () => orient,
               document: {head, documentElement: head, createElement: () => ({textContent: '', isConnected: false, remove() {}}), querySelectorAll: () => [1]},
               bgLog: () => {}, console: {warn: () => {}, log: () => {}}, performance: {now: () => 0},
               config: {hide_opponent: true, engine: 'sf'}, scrapeStorming: () => false, tryScrapePosition: () => 'fen' + orient,
               scrapeCount: 0, scrapeMs: 0, noScrapeRetries: 0, lastPushKey: null, moving: false, resumePush: false,
               sendToPanel: () => { sent++; }, scrapeClocks: () => null, opponentUsername: () => null, opponentRating: () => null,
               maybeCheckStreamer: () => {}};
    vm.createContext(c);
    let built = true;
    try { vm.runInContext(code, c); } catch (e) { built = false; console.log('  threw ' + e.message); }
    if (built) {
        c.apply(true);
        ok('CONTENT1-2 (3.1.335): Hide Opponent blurs the top box on an unflipped board', /player-top/.test(c.styleText()) && !/player-bottom/.test(c.styleText()));
        flipped = true; orient = 'black';
        c.push();
        ok('CONTENT1-2 (3.1.335): ...the position push after a flip is still delivered', sent === 1, sent);
        ok('CONTENT1-2 (3.1.335): ...and moves the blur to the bottom box, where the opponent now is',
           /board-layout-player-bottom/.test(c.styleText()) && !/board-layout-player-top/.test(c.styleText()), c.styleText());
        flipped = false; orient = 'white';
        c.push();
        ok('CONTENT1-2 (3.1.335): flipping back moves it back to the top box', /board-layout-player-top/.test(c.styleText()) && !/player-bottom/.test(c.styleText()));
        c.apply(false); flipped = true; orient = 'black';
        c.push();
        ok('CONTENT1-2 (3.1.335): with Hide Opponent off a push adds no blur', c.styleText() === null, c.styleText());
    } else ok('CONTENT1-2 (3.1.335): slice built', false);
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the real onProbeAnnounce wires the tt/cb update listeners; fire them with the panel open and closed
    const code = 'let ttState = null, ttSid = null, cbState = null, cbSid = null, puzSid = null;\n'
        + declSrc(csrc, 'onProbeAnnounce') + '\n;globalThis.announce = onProbeAnnounce;';
    const listeners = {};
    let pushes = 0;
    const c = {PROBE_TYPES: ['tt', 'cb'], config: {engine: 'sf'}, positionObserver: {},
               schedulePush: () => { pushes++; }, acceptPuzzleCaptures: () => {},
               document: {addEventListener: (n, f) => { (listeners[n] = listeners[n] || []).push(f); }, dispatchEvent: () => {}},
               CustomEvent: function () {}};
    vm.createContext(c);
    let built = true;
    try { vm.runInContext(code, c); } catch (e) { built = false; console.log('  threw ' + e.message); }
    const fire = (n) => (listeners[n] || []).forEach(f => f({detail: '{"fen":"x"}'}));
    if (built) {
        for (const [t, sid] of [['tt', 'T1'], ['cb', 'C1']]) {
            c.announce({detail: JSON.stringify({t, s: sid})});
            c.positionObserver = {}; pushes = 0;
            fire(sid + 'u');
            ok(`CONTENT1-3 (3.1.335): an open panel scrapes on a ${t} probe update`, pushes === 1, pushes);
            // removeOverlay / the toolbar-popup disconnect: observer stopped, config kept
            c.positionObserver = null; pushes = 0;
            fire(sid + 'u');
            ok(`CONTENT1-3 (3.1.335): ...a closed panel does not on a ${t} update (no scrape, no worker wake per move)`, pushes === 0, pushes);
        }
    } else ok('CONTENT1-3 (3.1.335): slice built', false);
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the real getOverlayRoot + startDragSelect, on a tiny fake DOM
    const code = 'let overlayHost = null, overlayRoot = null, dragVeil = null, endDragSelect = null, moveGen = 0;\n'
        + 'function endMoving() {} function notePanelState() {} function applyHideOpponent() {} function removeOverlay() { closeWhileVeil(); }\n'
        + ['uiText', 'getOverlayRoot', 'startDragSelect', 'closePanel'].map(n => declSrc(csrc, n) + '\n').join('')
        + ';globalThis.start = startDragSelect; globalThis.close = closePanel; globalThis.st = () => ({host: overlayHost, root: overlayRoot, veil: dragVeil});'
        + 'globalThis.closeWhileVeil = () => { if (!dragVeil) { overlayHost?.remove(); overlayHost = null; overlayRoot = null; } };';
    class El {
        constructor(tag) { this.tagName = tag; this.children = []; this.parent = null; this.style = {cssText: ''}; this.id = ''; this.ls = {}; }
        appendChild(c) { c.parent = this; this.children.push(c); return c; }
        remove() { if (this.parent) { this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; } }
        get isConnected() { let p = this; while (p.parent) p = p.parent; return p === body; }
        addEventListener(t, f) { this.ls[t] = f; }
        attachShadow() { const r = new El('#root'); r.parent = this; this.shadow = r; return r; }
        querySelector(sel) { const walk = (n) => { for (const c of n.children) { if (sel === '[id]' && c.id) return c; const x = walk(c); if (x) return x; } return null; }; return walk(this); }
    }
    const body = new El('BODY');
    const docLs = {};
    const c = {document: {body, createElement: (t) => new El(t.toUpperCase()), addEventListener: (t, f) => { docLs[t] = f; }, removeEventListener: (t, f) => { if (docLs[t] === f) c.unheard = t; }},
               window: {devicePixelRatio: 1}, self: {}, console: {warn: () => {}}, isTextEntry: () => false};
    vm.createContext(c);
    let built = true;
    try { vm.runInContext(code, c); } catch (e) { built = false; console.log('  threw ' + e.message); }
    if (built) {
        // toolbar-popup mode: the veil goes up, the popup closes (host kept for the veil), Esc ends it
        c.start(); c.closeWhileVeil();
        ok('CONTENT1-4 (3.1.335): the host stays while the veil is up', body.children.length === 1 && !!c.st().veil);
        docLs.keydown({key: 'Escape', preventDefault() {}});
        ok('CONTENT1-4 (3.1.335): ...and the veil\'s own tear-down then removes the empty host', body.children.length === 0 && c.st().host === null && c.st().root === null, body.children.length);
        // audit 3.1.347 BUG-19: the panic key and the X take the veil with them (it stayed and took every click)
        c.start(); c.unheard = null; c.close();
        ok('BUG-19 (3.1.347): closing the panel with "Drag a box" up removes the veil, its host and its Esc listener',
           body.children.length === 0 && !c.st().veil && c.st().host === null && c.unheard === 'keydown', [body.children.length, !!c.st().veil, c.unheard]);
        c.start();
        ok('BUG-19 (3.1.347): ...and "Drag a box" works again after it', body.children.length === 1 && !!c.st().veil);
        docLs.keydown({key: 'Escape', preventDefault() {}});
        // an overlay still in the root (the open panel) keeps the host when the veil ends
        c.start();
        const panel = new El('DIV'); panel.id = 'mephisto-overlay'; c.st().root.appendChild(panel);
        docLs.keydown({key: 'Escape', preventDefault() {}});
        ok('CONTENT1-4 (3.1.335): a veil ended with the panel open leaves the host and the panel alone', body.children.length === 1 && c.st().root && c.st().root.children.includes(panel));
    } else ok('CONTENT1-4 (3.1.335): slice built', false);
}
// ---- audit 3.1.335 CONTENT2-1: Drag Pieces is gated on the Move Time setting, not the clock-paced move_time ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const half = ['halfClicked', 'fromClickInFlight', 'leftSelected', 'HISTORY_HOLD_MS', 'chesscomViewingHistory'].map(n => declSrc(s, n)).join('\n') + '\n';
    // the real pushConfig handling, and the real line that applies one move's timing
    // the branch hands the message to adoptPanelConfig: the real function, called the same way
    const pushBody = /\} else if \(response\.pushConfig\) \{\n\s*adoptPanelConfig\(response\);\n\s*\} else if/.test(s)
        ? declSrc(s, 'adoptPanelConfig') + '\nadoptPanelConfig(response);' : 'throw new Error("pushConfig branch changed");';
    const timingLine = (s.match(/^\s*moveTiming = response\.timing \|\| null;\n\s*if \(moveTiming\) Object\.assign\(config, moveTiming\);$/m) || [''])[0];
    const c = vm.createContext({console: {log() {}, warn() {}}, setTimeout, Promise, Date, Math, inputs: [], dragMs: [],
        DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h}); }});
    vm.runInContext(`var site = 'lichess', moveGen = 0, pendingForPush = null, lastAimed = null, lastPushKey = null, lastDisplayKey = null;
        var config = null, moving = false, moveTiming = null, deferredWhileHidden = false, resumePush = false;
        var document = {querySelector: () => null};
        const DROP_RE = /^[A-Z]@/, UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/, DRAG_MIN_MS = 250, POCKET_ROLE = {};
        function applyHideOpponent() {} function syncUserArrowWatch() {} function maybeCheckStreamer() {}
        function startPositionObserver() {} function schedulePush() {}
        function promiseTimeout(ms) { return new Promise(r => setTimeout(r, Math.min(ms, 5))); }
        function thinkWait(ms) { return Promise.resolve(false); }
        function armThinkDrift() { return () => {}; }   // THINK DRIFT: no cursor here
        function warmClicker() { return Promise.resolve(); }
        function clickableBoardBounds() { return {x: 0, y: 0, width: 800, height: 800}; }
        function getOrientation() { return 'white'; }
        function is4PC() { return false; } function boardStillMatchesAnalysis() { return true; }
        function moveHeldBack() { return null; } function chesscomViewingHistory() { return false; }
        function isChesscomVariants() { return false; } function cbGeometry() { return null; }
        function cursorPathFor() { return 0; } function dropMove() {} function bgLog() {}
        async function simulateClickSquare() { inputs.push('click'); }
        async function simulateDragSquares(f, t, r, ms) { inputs.push('drag'); dragMs.push(ms); }
        function onPushConfig(response) { ${pushBody} }
        function onTiming(response) { ${timingLine} }
        ${half.replace('let halfClicked', 'var halfClicked').replace('let fromClickInFlight', 'var fromClickInFlight')}
        ${declSrc(s, 'repushAsResume') + '\n'}
        ${declSrc(s, 'squareIndex8') + '\n'}
        ${['refuseUnplayable', 'squareRect', 'squareUnder', 'FITTS_REF_ID', 'fittsScale', 'plannedThinkMs', 'plannedMoveMs', 'simulateMove'].map(n => declSrc(s, n)).join('\n') + '\n'}`, c);
    const play = async (setting, paced) => {
        c.inputs.length = 0;
        vm.runInContext('onPushConfig', c)({pushConfig: true, config: {drag_moves: true, think_time: 0, think_variance: 0, move_time: setting, move_variance: setting}});
        vm.runInContext('onTiming', c)({timing: {think_time: 0, think_variance: 0, move_time: paced, move_variance: 0}});
        await vm.runInContext(`simulateMove('e2e4', false, 0)`, c);
        return c.inputs.join(',');
    };
    (async () => {
        ok('CONTENT2-1 (3.1.335): the slices were found', !!timingLine && !pushBody.startsWith('throw'), [!!timingLine, pushBody.slice(0, 40)]);
        const plenty = await play(300, 300), budget = await play(300, 233), trouble = await play(300, 200), low = await play(200, 200);
        ok('CONTENT2-1 (3.1.335): Move Time 300 with Drag Pieces on drags with clock to spare', plenty === 'drag', plenty);
        ok('CONTENT2-1 (3.1.335): ...and still drags when the clock paces this move to 233 ms', budget === 'drag', budget);
        ok('CONTENT2-1 (3.1.335): ...and in time trouble (paced to 200 ms)', trouble === 'drag', trouble);
        ok('CONTENT2-1 (3.1.335): a drag the clock paced short is floored to 250 ms, never snapped', c.dragMs.length === 3 && c.dragMs.every(ms => ms >= 250), c.dragMs);
        ok('CONTENT2-1 (3.1.335): a Move Time setting under 250 ms still falls back to two clicks', low === 'click,click', low);
    })();
}
// ---- audit 3.1.335 CONTENT2-2: with Background Play off, Grind, Accept Rematch and Auto-Next hold their clicks while the tab is away ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const timers = [];
    const c = vm.createContext({console: {log() {}, warn() {}, debug() {}}, Math, Number,
        setTimeout: (f, ms) => { timers.push(f); return timers.length; }, clearTimeout: (id) => { timers[id - 1] = null; },
        clicks: [], hidden: true, listeners: {}});
    const run = () => { const fs_ = timers.splice(0); fs_.forEach(f => f && f()); };
    vm.runInContext(`var site = 'lichess', grindTimer = null, grindSeenFollowUp = false, rematchTimer = null;
        var puzzleNextClicked = null, puzzleNextTimer = null, puzzleNextClickedAt = 0, puzzleNextRepressed = 0;
        var config = {grind_mode: true, autoplay: true, accept_rematch: true, puzzle_mode: true, puzzle_auto_next: true, grind_delay: 0, background_play: false};
        var self = {MephistoPanel: {isBooted: () => true}};
        var btnEl = {getAttribute: () => '', getBoundingClientRect: () => ({left: 0, top: 0, width: 10, height: 10}), classList: {contains: () => false}};
        var document = {get visibilityState() { return hidden ? 'hidden' : 'visible'; }, hasFocus: () => !hidden, contains: () => true,
                        addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); }};
        var window = {addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); }};
        var chrome = {runtime: {sendMessage(m, cb) { clicks.push('rematch'); cb && cb(); }, lastError: null}};
        const GRIND_SITES = {lichess: {box: () => ({})}};
        const REMATCH_PAUSE_MS = [0, 0], REMATCH_VERIFY_MS = 0, REMATCH_REARM_MS = 0;
        function setInterval() {}
        function rematchOffer() { return btnEl; } function grindNewGameButton() { return btnEl; }
        function grindClick() { clicks.push('grind'); } function clickLandsOn() { return true; }
        function useBackend() { return false; }
        ${declSrc(s, 'trustedPress') + '\n'}
        function puzzleNextButton() { return btnEl; } function puzzleNextDelayMs() { return 0; }
        function simulateClickSquare() { clicks.push('next'); return Promise.resolve(); }
        function bgLogAlways() {}
        ${declSrc(s, 'tabActive') + '\n'}
        ${declSrc(s, 'grindCancel') + '\n'}
        ${declSrc(s, 'panelRunning') + '\n'}
        ${declSrc(s, 'heldWhileAway') + '\n'}
        function grindRearmLater() {} function grindCountGame() {} function grindLimited() { return false; } var grindWasOff = false;
            ${declSrc(s, 'grindTick') + '\n'}
        ${declSrc(s, 'rematchTick') + '\n'}
        ${['PUZZLE_NEXT_REARM_MS', 'PUZZLE_NEXT_REPRESSES', 'puzzleNextLatched', 'maybeAdvancePuzzle'].map(n => declSrc(s, n)).join('\n') + '\n'}
        ${(s.match(/^const advanceOnReturn[^\n]*\n(?:document|window)\.addEventListener[^\n]*\n(?:document|window)\.addEventListener[^\n]*\n/m) || [''])[0]}`, c);
    const tick = () => { vm.runInContext('grindTick(); rematchTick(); maybeAdvancePuzzle()', c); run(); run(); };
    // the countdowns start while the tab is in front, and the user tabs away before they fire
    c.hidden = false; vm.runInContext('config.accept_rematch = false; grindTick(); maybeAdvancePuzzle()', c);
    c.hidden = true; run();
    ok('CONTENT2-2 (3.1.335): a Grind / Auto-Next countdown that comes due after you tab away clicks nothing', c.clicks.length === 0, c.clicks.slice());
    // a game or puzzle that ends while the tab is already away
    vm.runInContext('config.accept_rematch = true', c);
    tick(); tick();
    ok('CONTENT2-2 (3.1.335): ...and one that ends while away clicks nothing either (Grind, Rematch, Auto-Next)', c.clicks.length === 0, c.clicks.slice());
    // back in front: the next poll presses, and Auto-Next is re-armed by the return itself (the end screen makes no mutation)
    c.hidden = false;
    vm.runInContext('config.accept_rematch = false', c);
    (c.listeners.focus || []).forEach(f => f()); run();
    ok('CONTENT2-2 (3.1.335): coming back presses Auto-Next without waiting for a DOM mutation', c.clicks.includes('next'), c.clicks.slice());
    vm.runInContext('grindTick()', c); run();
    ok('CONTENT2-2 (3.1.335): ...and the next Grind poll starts the countdown and presses', c.clicks.includes('grind'), c.clicks.slice());
    vm.runInContext('config.accept_rematch = true; rematchTick()', c); run();
    ok('CONTENT2-2 (3.1.335): ...and Accept Rematch takes the offer', c.clicks.includes('rematch'), c.clicks.slice());
    // Background Play on: away does not hold anything
    c.clicks.length = 0; c.hidden = true;
    vm.runInContext("config.background_play = true; config.accept_rematch = false; grindSeenFollowUp = false; puzzleNextClicked = null", c);
    vm.runInContext('grindTick(); maybeAdvancePuzzle()', c); run(); run();
    ok('CONTENT2-2 (3.1.335): with Background Play on, a hidden tab still grinds and advances', c.clicks.includes('grind') && c.clicks.includes('next'), c.clicks.slice());
}
// ---- audit 3.1.335 CONTENT2-3: a mutation folded into a scrape-retry chain still reaches Auto-Next ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // fake clock: timers run in due order
    let now = 0; const q = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, performance: {now: () => now},
        setTimeout: (f, ms) => { q.push({at: now + ms, f}); return q.length; }, seen: [], buttonUp: false, scrapes: []});
    const advanceTo = (t) => { for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > t) break; q.shift(); now = n.at; n.f(); } now = t; };
    vm.runInContext(`var config = {}, pushDebounce = null, lastPushKey = 'white|FEN', lastDisplayKey = null, lastScrapeFail = '', moving = false;
        const MEPHISTO_BUILD = 'x', NO_SCRAPE_RETRY_MS = 40, NO_SCRAPE_MAX_RETRIES = 10, NO_SCRAPE_STALL_PAD_MS = 10, ANIM_STALL_MS = 700;
        let noScrapeRetries = 0, scrapeCount = 0, scrapeMs = 0, animStallSince = 0;
        function scrapeStorming() { return false; } function bgLog() {} function getOrientation() { return 'white'; }
        function tryScrapePosition() { return scrapes.length ? scrapes.shift() : 'FEN'; }
        function maybeAdvancePuzzle() { seen.push(buttonUp); }
        ${declSrc(s, 'schedulePush') + '\n'}
        ${declSrc(s, 'pushPosition') + '\n'}`, c);
    // our last move animates: three scrapes say 'no', then the board settles
    c.scrapes.push('no', 'no', 'no');
    vm.runInContext('schedulePush()', c);
    advanceTo(50);                                 // first push ran and started the retry chain
    c.buttonUp = true;                             // the site swaps in the Next button mid-chain...
    vm.runInContext('schedulePush()', c);          // ...and its mutation is folded into the chain
    advanceTo(1000);
    ok('CONTENT2-3 (3.1.335): the slices were found', /function pushPosition\(\)/.test(s) && /function schedulePush\(\)/.test(s));
    ok('CONTENT2-3 (3.1.335): a Next button that appears during a scrape-retry chain is looked for before the chain ends',
       c.seen.includes(true), c.seen);
    ok('CONTENT2-3 (3.1.335): ...and the chain still stops once the scrape succeeds', q.length === 0 && c.scrapes.length === 0, q.length);
}
// ---- audit 3.1.335 PANELBOARD-1: the click after a wobbled capture-promotion does not select the enemy piece and wipe the picker ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '', parent: null,
        appendChild(c) { c.parent = this; this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; },
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { for (const k of host.children) k.parent = null; host.children = []; }});
    Object.defineProperty(host, 'firstChild', {get() { return host.children[0] || null; }});
    const find = (n, cls) => { if ((' ' + (n.className || '') + ' ').includes(' ' + cls + ' ')) return n;
        for (const k of n.children || []) { const r = find(k, cls); if (r) return r; } return null; };
    host.querySelector = (q) => find(host, q.slice(1));
    const win = {};
    let under = null;
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener: (t, f) => { win[t] = f; }, removeEventListener: (t, f) => { if (win[t] === f) delete win[t]; }},
        document: {createElement: el, body: el('body'),
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    // white pawn e7, black rook d8: e7xd8 promotes
    c.MephistoBoard(host, {position: '3r3k/4P3/8/8/8/8/8/4K3 w - - 0 1', onMove: (f, t, p) => { log.push(f + t + (p || '')); return true; },
        needsPromotion: (f, t) => (f === 'e7' && t[1] === '8') ? 'w' : null, legalTargets: (s) => s === 'e7' ? ['e8', 'd8'] : []});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const menu = () => host.children[0] && host.children[0].children.find(x => /z-index:60/.test(x.style.cssText || ''));
    sq('e7').on.click();
    // press on the rook, wobble 6px, release on the rook; the browser then clicks that same element
    under = 'd8';
    const d8 = sq('d8');
    d8.on.pointerdown({button: 0, clientX: 10, clientY: 10, preventDefault() {}});
    win.pointermove({clientX: 16, clientY: 12}); win.pointerup({clientX: 16, clientY: 12});
    ok('PANELBOARD-1 (3.1.335): a wobbled click on the rook with e7 picked up opens the promotion picker', !!menu(), !!menu());
    d8.on.click();
    ok('PANELBOARD-1 (3.1.335): ...the click that follows the release leaves the picker open', !!menu(), !!menu());
    ok('PANELBOARD-1 (3.1.335): ...and does not pick up the enemy rook', !sq('d8').style.boxShadow, sq('d8').style.boxShadow);
    const q = menu() && menu().children.find(x => x.textContent === 'Q');
    if (q) q.on.click({stopPropagation() {}});
    ok('PANELBOARD-1 (3.1.335): ...choosing the queen plays e7d8q', log.join() === 'e7d8q', log);
    // the next ordinary click (pointerdown that does not travel, then click) still works
    sq('e1').on.pointerdown({button: 0, clientX: 50, clientY: 50, preventDefault() {}});
    win.pointerup({clientX: 50, clientY: 50});
    sq('e1').on.click();
    ok('PANELBOARD-1 (3.1.335): ...and the next plain click still picks a piece up', !!sq('e1').style.boxShadow, sq('e1').style.boxShadow);
}
// ---- audit 3.1.335 PANELBOARD-2: a repaint with the same placement (position, resize, orientation) keeps an open promotion picker ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '', parent: null,
        appendChild(c) { c.parent = this; this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; },
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { for (const k of host.children) k.parent = null; host.children = []; }});
    Object.defineProperty(host, 'firstChild', {get() { return host.children[0] || null; }});
    const find = (n, cls) => { if ((' ' + (n.className || '') + ' ').includes(' ' + cls + ' ')) return n;
        for (const k of n.children || []) { const r = find(k, cls); if (r) return r; } return null; };
    host.querySelector = (q) => find(host, q.slice(1));
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener() {}, removeEventListener() {}},
        document: {createElement: el, body: el('body'), elementFromPoint: () => null}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    const FEN = '7k/4P3/8/8/8/8/8/4K3 w - - 0 1';
    const b = c.MephistoBoard(host, {position: FEN, onMove: (f, t, p) => { log.push(f + t + (p || '')); return true; },
        needsPromotion: (f, t) => (f === 'e7' && t[1] === '8') ? 'w' : null, legalTargets: (s) => s === 'e7' ? ['e8'] : []});
    const sq = (alg) => find(host, 'square-' + alg);
    const kids = () => (host.children[0] ? host.children[0].children : []);
    const menu = () => kids().find(x => /z-index:60/.test(x.style.cssText || ''));
    const veil = () => kids().find(x => /z-index:59/.test(x.style.cssText || ''));
    const pick = (t) => { const cell = menu() && menu().children.find(x => x.textContent === t); if (cell) cell.on.click({stopPropagation() {}}); };
    sq('e7').on.click(); sq('e8').on.click();
    ok('PANELBOARD-2 (3.1.335): clicking e7 then e8 opens the promotion picker', !!menu(), !!menu());
    b.position(FEN);
    ok('PANELBOARD-2 (3.1.335): ...a position() with the same FEN keeps it open', !!menu() && !!veil(), [!!menu(), !!veil()]);
    b.resize();
    ok('PANELBOARD-2 (3.1.335): ...so does resize()', !!menu() && !!veil(), [!!menu(), !!veil()]);
    b.orientation('black');
    ok('PANELBOARD-2 (3.1.335): ...and an orientation flip', !!menu() && !!veil(), [!!menu(), !!veil()]);
    ok('PANELBOARD-2 (3.1.335): ...with exactly one picker on the board, not a stack', kids().filter(x => /z-index:(59|60)/.test(x.style.cssText || '')).length === 2,
       kids().length);
    pick('N');
    ok('PANELBOARD-2 (3.1.335): ...and choosing from the redrawn picker still plays the move', log.join() === 'e7e8n', log);
    b.resize();
    ok('PANELBOARD-2 (3.1.335): ...after which a repaint draws no picker', !menu(), !!menu());
    // cancelled: the veil closes it for good
    log.length = 0; b.orientation('white');
    sq('e7').on.click(); sq('e8').on.click(); b.resize();
    const v = veil(); if (v) v.on.click({stopPropagation() {}}); b.resize();
    ok('PANELBOARD-2 (3.1.335): a picker cancelled after a repaint stays closed and plays nothing', !menu() && log.length === 0, [!!menu(), log]);
    // a NEW placement drops the half-made move with the selection, as it drops the dots
    sq('e7').on.click(); sq('e8').on.click();
    b.position('7k/4P3/8/8/8/8/8/3K4 b - - 0 1');
    ok('PANELBOARD-2 (3.1.335): a different placement closes the picker and plays nothing', !menu() && log.length === 0, [!!menu(), log]);
    b.resize();
    ok('PANELBOARD-2 (3.1.335): ...and it does not come back on the next repaint', !menu(), !!menu());
}
// ---- audit 3.1.337 CONTENT1-1: eval bar, graph, Live Stats and the opponent toast draw on ChessBase ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const mkEl = () => {
        const kids = [];
        const el = {style: {}, id: '', className: '', textContent: '', innerHTML: '', kids,
            append: (...k) => kids.push(...k), remove: () => { delete placed[el.id]; },
            querySelector: (sel) => kids.find(k => '.' + k.className === sel) || null};
        return el;
    };
    let placed = {};
    const calls = {clear: 0, hist: 0, stats: 0};
    // ChessBase: no board element, only the canvas geometry through clickableBoardBounds
    const c = vm.createContext({site: 'chessbase', window: {scrollX: 0, scrollY: 100}, Math, Number,
        getBoard: () => undefined, getOrientation: () => 'white',
        clickableBoardBounds: () => ({left: 200, top: 50, width: 480, height: 480}),
        clearEvalBar: () => { calls.clear++; }, drawEvalHistory: () => { calls.hist++; }, drawLiveStats: () => { calls.stats++; },
        overlayEl: (id) => placed[id] || null,
        getOverlayRoot: () => ({appendChild: (el) => { placed[el.id] = el; }}),
        document: {createElement: mkEl}, requestAnimationFrame: () => {}, setTimeout: () => 0, clearTimeout: () => {},
        EVALBAR_OVERLAY_ID: 'bar', OPP_ALERT_ID: 'opp', BOARD_OVERLAY_Z: 9, oppAlertTimer: null,
        OPP_ALERT_STYLE: {blunder: {key: 'panel.opp_alert.blunder', text: 'Opponent Blunder', bg: '#c0392b'}}, self: {}});
    vm.runInContext(declSrc(s, 'overlayBox') + '\n' + declSrc(s, 'drawEvalBar') + '\n' + declSrc(s, 'uiText') + '\n' + declSrc(s, 'showOppAlert') + '\n', c);
    vm.runInContext("drawEvalBar({frac: 0.6, text: '0.4', winningWhite: true, history: [1], stats: {}})", c);
    const bar = placed.bar;
    ok('CONTENT1-1 (3.1.337): drawEvalBar on ChessBase draws the bar instead of clearing it',
        !!bar && calls.clear === 0, {bar: !!bar, clear: calls.clear});
    ok('CONTENT1-1 (3.1.337): the bar sits left of the canvas board in document coordinates',
        !!bar && bar.style.left === '164px' && bar.style.top === '150px' && bar.style.height === '480px', bar && bar.style);
    ok('CONTENT1-1 (3.1.337): the eval graph and Live Stats are drawn from the same frame',
        calls.hist === 1 && calls.stats === 1, calls);
    vm.runInContext("showOppAlert('blunder', 12, 'Nf6', 'g8f6')", c);
    ok('CONTENT1-1 (3.1.337): the opponent-mistake toast is placed over the ChessBase board',
        !!placed.opp && placed.opp.style.cssText.includes('left: 440px') && placed.opp.style.cssText.includes('top: 60px'),
        placed.opp && placed.opp.style.cssText);
    // no board at all still clears (and the toast still bails)
    c.clickableBoardBounds = () => null; placed = {}; calls.clear = 0;
    vm.runInContext("drawEvalBar({frac: 0.6, text: '0.4', winningWhite: true})", c);
    vm.runInContext("showOppAlert('blunder', 12, 'Nf6', 'g8f6')", c);
    ok('CONTENT1-1 (3.1.337): no board still clears the bar and drops the toast',
        calls.clear === 1 && !placed.bar && !placed.opp, {clear: calls.clear, keys: Object.keys(placed)});
}
// ---- audit 3.1.337 CONTENT2-1: the 400-entry puzzle-capture cap evicts the least recently captured, so a re-served puzzle survives ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const libChess = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const i = cs.indexOf('const puzzleCaptures = new Map();'), j = cs.indexOf('\n});\n', cs.indexOf('self.puzzleCaptureDebug')) + 5;
    const c = vm.createContext({console: {log() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(libChess, 'utf8'), c);
    vm.runInContext('var config = null;\n' + cs.slice(i, j).replace(/^let puzSid = null;$/m, 'var puzSid = null;'), c);
    // 450 distinct legal positions, each with a one-move solution, so each payload stores exactly one key
    const items = vm.runInContext(`(() => {
        const seen = new Set(), out = [];
        const root = new Chess('chess');
        for (const a of root.moves({verbose: true})) {
            const c1 = new Chess('chess', root.fen()); c1.move(a);
            for (const b of c1.moves({verbose: true})) {
                const c2 = new Chess('chess', c1.fen()); c2.move(b);
                for (const d of c2.moves({verbose: true})) {
                    const c3 = new Chess('chess', c2.fen()); c3.move(d);
                    const k = puzzleCaptureKey(c3.fen());
                    if (seen.has(k)) continue;
                    const r = c3.moves({verbose: true})[0];
                    if (!r) continue;
                    seen.add(k);
                    out.push({fen: c3.fen(), line: r.from + r.to + (r.promotion || '')});
                    if (out.length >= 450) return out;
                }
            }
        }
        return out;
    })()`, c);
    // run 1: 300 puzzles; run 2 re-serves the first 50 of them and brings 150 new ones (450 distinct > 400)
    c.acceptPuzzleCaptures(items.slice(0, 300));
    const run2 = items.slice(0, 50).concat(items.slice(300, 450));
    c.acceptPuzzleCaptures(run2);
    const hit = (it) => !!c.puzzleCaptureFor(it.fen);
    const run2Hits = run2.filter(hit).length;
    const staleHits = items.slice(50, 100).filter(hit).length;
    ok('CONTENT2-1 (3.1.337): the fixture is 450 distinct positions and the map is capped at 400', items.length === 450 && c.puzzleCaptureDebug().size === 400,
       [items.length, c.puzzleCaptureDebug().size]);
    ok('CONTENT2-1 (3.1.337): every puzzle of the current run is still captured after the cap (re-served ones included)', run2Hits === 200, run2Hits);
    ok('CONTENT2-1 (3.1.337): the 50 evicted are run 1 puzzles that run 2 did not re-serve', staleHits === 0, staleHits);
}
// ---- CONTENT3-1: a think drift squeezed into a short think keeps its drawn speed, not its length ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const plan = ['THINK_DRIFT', 'DRIFT_MIN_THINK_MS', 'DRIFT_SQ_MED', 'DRIFT_SPEED_SQ_S', 'DRIFT_REST_MS', 'DRIFT_LEG_MS', 'planThinkDrift'].map(n => declSrc(cs, n)).join('\n') + '\n';
    const planThinkDrift = new Function(plan + 'return planThinkDrift;')();
    let s = 4242;
    const rnd = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    // speed of each run in squares per second; the drawn speed is lognormal around 3 sq/s, log-sd 0.35,
    // so 3 sd up is ~8.6 sq/s. A run squeezed by a short think must stay inside that.
    const speeds = (thinkMs) => {
        const out = [];
        for (let i = 0; i < 3000; i++) {
            const p = planThinkDrift(thinkMs, rnd);
            if (!p) continue;
            const len = p.legs.reduce((a, l) => a + Math.hypot(l.dx, l.dy), 0);
            const ms = p.legs.reduce((a, l) => a + l.ms, 0);
            out.push(len / ms * 1000);
        }
        return out.sort((a, b) => a - b);
    };
    for (const t of [760, 900, 1200]) {
        const sp = speeds(t);
        const med = sp[sp.length >> 1], top = sp[Math.floor(sp.length * 0.99)];
        ok(`CONTENT3-1 (3.1.337): a ${t} ms think drifts at the drawn speed (median near 3 sq/s)`, sp.length > 0 && med > 2.4 && med < 3.6, med);
        ok(`CONTENT3-1 (3.1.337): ...and no squeezed run flicks past 9 sq/s at ${t} ms`, top < 9, top);
    }
    // a long think is untouched: the path still has its ~2.27 square median
    const lens = [];
    for (let i = 0; i < 6000; i++) { const p = planThinkDrift(2500, rnd); if (p) lens.push(p.legs.reduce((a, l) => a + Math.hypot(l.dx, l.dy), 0)); }
    lens.sort((a, b) => a - b);
    ok('CONTENT3-1 (3.1.337): a long think keeps the ~2.27 square median path', Math.abs(lens[lens.length >> 1] - 2.27) < 0.1, lens[lens.length >> 1]);
})();
// ---- CONTENT3-2: the resign/draw confirm is looked for after the first press lands, not once at 900 ms ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const press = '\n' + declSrc(cs, 'clickLandsOn') + '\n' + declSrc(cs, 'pressControl') + '\nfunction useBackend() { return false; }\n' + declSrc(cs, 'trustedPress') + '\n';
    const span = ['RESIGN_CHECK_MS', 'CONFIRM_POLL_MS', 'repushAsResume', 'resignFailed', 'doGameAction'].map(n => declSrc(cs, n)).join('\n') + '\n';
    // workerMs: how long the worker takes to land a trusted click (1.4-1.6 s measured under load)
    const run = (kind, workerMs) => {
        const q = []; let now = 0;
        const at = (ms, f) => q.push({t: now + ms, f});
        const st = {resignShown: true, confirmShown: false, over: false, confirmPresses: 0, firstPresses: 0};
        const mkEl = (name) => ({name, getBoundingClientRect: () => ({left: 0, top: 0, width: 10, height: 10}), click() {}, contains: (n) => n === this});
        const btn = mkEl(kind), yes = mkEl('yes');
        const c = vm.createContext({sent: [], console: {}, setTimeout: (f, ms) => at(ms || 0, f)});
        c.Date = {now: () => 1e6 + now};
        c.document = {contains: () => true, elementFromPoint: () => c.__target};
        c.chrome = {runtime: {lastError: undefined, sendMessage: (m, cb) => {
            const target = c.__target;
            at(workerMs, () => {
                if (target === btn) { st.firstPresses++; if (!st.over) { st.confirmShown = true; at(3000, () => { st.confirmShown = false; }); } }
                if (target === yes && st.confirmShown) { st.confirmPresses++; st.confirmShown = false; st.over = true; st.resignShown = false; }
                cb({ok: true});
            });
        }}};
        c.__btn = btn; c.__yes = yes;
        vm.runInContext(`var site = 'x', lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false; const END_ACTION_GAP_MS = 0;
            const endActionAt = {resign: 0, draw: 0};
            function sendToPanel(m) { sent.push(m); } function schedulePush() {} function bgLogAlways() {}` + press + span, c);
        c.END_ACTION_SITES = {x: {
            resign: () => (st.resignShown && !st.confirmShown) ? (c.__target = btn) : null,
            draw: () => (c.__target = btn),
            confirm: () => st.confirmShown ? (c.__target = yes) : null,
        }};
        vm.runInContext(`END_ACTION_SITES = globalThis.END_ACTION_SITES;`, c);
        vm.runInContext(`doGameAction(${JSON.stringify(kind)})`, c);
        for (let n = 0; n < 500 && q.length; n++) {
            q.sort((a, b) => a.t - b.t);
            const e = q.shift(); now = e.t; e.f();
        }
        return {first: st.firstPresses, confirm: st.confirmPresses, failed: c.sent.length};
    };
    const fast = run('resign', 50), slow = run('resign', 1400), slowDraw = run('draw', 1600);
    ok('CONTENT3-2 (3.1.337): a fast worker: the resign is pressed and confirmed once', fast.first === 1 && fast.confirm === 1 && fast.failed === 0, fast);
    ok('CONTENT3-2 (3.1.337): a worker that lands the press at 1.4 s still confirms the resign', slow.first === 1 && slow.confirm === 1, slow);
    ok('CONTENT3-2 (3.1.337): ...and that confirmed resign is not reported as refused', slow.failed === 0, slow);
    ok('CONTENT3-2 (3.1.337): a draw offer landing at 1.6 s is still confirmed, once', slowDraw.first === 1 && slowDraw.confirm === 1, slowDraw);
})();
// ---- CONTENT3-3: a crazyhouse drop is carried from the pocket lichess lets you use, not always the bottom one ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['DROP_RE', 'POCKET_ROLE', 'pocketPieceBounds'].map(n => declSrc(cs, n)).join('\n') + '\n';
    // A two-pocket lichess page as crazyView draws it: `div.pocket.pocket-<top|bottom>`, `usable` on the
    // one you may drag from, one `piece[data-role][data-nb]` per role. A tiny selector matcher for
    // "<pocket classes>" and "<pocket classes> piece[data-role=\"x\"]".
    const page = (pockets) => ({querySelector: (sel) => {
        const parts = sel.trim().split(/\s+/);
        const cls = parts[0].split('.').filter(Boolean);
        const pocket = pockets.find(p => cls.every(c => p.cls.includes(c)));
        if (!pocket) return null;
        if (parts.length === 1) return pocket;
        const role = (parts[1].match(/data-role="(\w+)"/) || [])[1];
        const pc = pocket.pieces[role];
        return pc ? {dataset: {nb: String(pc)}, getBoundingClientRect: () => ({x: 0, y: pocket.y, width: 40, height: 40})} : null;
    }});
    const run = (pockets) => {
        const c = vm.createContext({site: 'lichess', document: page(pockets)});
        vm.runInContext(span, c);
        const r = vm.runInContext("pocketPieceBounds('N')", c);
        return r ? r.y : null;
    };
    const TOP = 10, BOTTOM = 900;
    // flipped game: your pocket is drawn on top and is the usable one; the opponent's sits at the bottom
    ok('CONTENT3-3 (3.1.337): a flipped board drags from your own (top, usable) pocket, not the opponent\'s at the bottom',
       run([{cls: ['pocket', 'pocket-top', 'usable'], y: TOP, pieces: {knight: 1}}, {cls: ['pocket', 'pocket-bottom'], y: BOTTOM, pieces: {knight: 2}}]) === TOP);
    ok('CONTENT3-3 (3.1.337): ...and finds no piece when your pocket is empty, even if the opponent\'s holds one',
       run([{cls: ['pocket', 'pocket-top', 'usable'], y: TOP, pieces: {knight: 0}}, {cls: ['pocket', 'pocket-bottom'], y: BOTTOM, pieces: {knight: 1}}]) === null);
    ok('CONTENT3-3 (3.1.337): an unflipped board still drags from the bottom pocket',
       run([{cls: ['pocket', 'pocket-top'], y: TOP, pieces: {knight: 1}}, {cls: ['pocket', 'pocket-bottom', 'usable'], y: BOTTOM, pieces: {knight: 1}}]) === BOTTOM);
    ok('CONTENT3-3 (3.1.337): a page with no usable mark falls back to the bottom pocket, as before',
       run([{cls: ['pocket', 'pocket-top'], y: TOP, pieces: {knight: 1}}, {cls: ['pocket', 'pocket-bottom'], y: BOTTOM, pieces: {knight: 1}}]) === BOTTOM);
})();
// ---- CONTENT3-4: a lichess analyse tree at its root reads as the start on study, broadcast and game-analysis pages too ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fnSrc = (name) => declSrc(cs, name) + '\n';
    // the tree from the 3.1.319 check: 1.e4 e5 2.Nf3 with the sideline 1...c5, and no active node (the root)
    const run = (pathname) => {
        const mk = (san, p) => ({textContent: san, p, getAttribute: () => p});
        const nodes = [mk('e4', '/?'), mk('e5', '/?WG'), mk('1...c5', '/?UE'), mk('Nf3', '/?WG)8')];
        const tree = {querySelectorAll: () => nodes, querySelector: () => null};
        const c = vm.createContext({document: {querySelector: () => tree}, location: {pathname}, site: 'lichess'});
        vm.runInContext(fnSrc('isPuzzlePage') + fnSrc('hasSanText') + fnSrc('lichessTreePath'), c);
        const r = vm.runInContext('lichessTreePath()', c); return r && r.map(n => n.textContent).join(' ');
    };
    const got = ['/study/abcd1234/efgh5678', '/broadcast/some-event/round-1/AbCdEfGh', '/analysis', '/analysis/standard'].map(run);
    ok('CONTENT3-4 (3.1.337): at the root a study, a broadcast and /analysis read the start position',
       got.every(r => r === ''), got);
    // A finished game's page shows its LAST move with no node marked active (the harness's lichess game
    // fixture): [] there read every finished game as its start position, so it scrapes as before.
    const game = ['/AbCdEfGh/white', '/AbCdEfGh'].map(run);
    ok('CONTENT3-4 (3.1.337): ...a finished game\'s page with no active node still hands the scrape back (null)', game.every(r => r === null), game);
    const puz = ['/training/12345', '/training', '/streak'].map(run);
    ok('CONTENT3-4 (3.1.337): ...while a puzzle page still hands the scrape back (null)', puz.every(r => r === null), puz);
})();
// ---- CONTENT3-5: Grind Mode re-arms after deferring to a rematch offer that then goes away ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const mk = () => {
        const timers = [];
        const c = vm.createContext({console: {log() {}, warn() {}, debug() {}}, Math, Number, offer: true, clicks: [],
            setTimeout: (f, ms) => { timers.push(f); return timers.length; }, clearTimeout: (id) => { timers[id - 1] = null; }});
        vm.runInContext(`var site = 'lichess', grindTimer = null, grindSeenFollowUp = false, rematchTimer = null;
            var config = {grind_mode: true, autoplay: true, accept_rematch: true, grind_delay: 5, background_play: true};
            var self = {MephistoPanel: {isBooted: () => true}};
            var btnEl = {getAttribute: () => '', getBoundingClientRect: () => ({left: 0, top: 0, width: 10, height: 10}), classList: {contains: () => offer}};
            var document = {visibilityState: 'visible', hasFocus: () => true, contains: () => true};
            var chrome = {runtime: {sendMessage(m, cb) { clicks.push('rematch'); cb && cb(); }, lastError: null}};
            const GRIND_SITES = {lichess: {box: () => ({})}};
            const REMATCH_PAUSE_MS = [1200, 2800], REMATCH_VERIFY_MS = 1500, REMATCH_REARM_MS = 6000;
            function rematchOffer() { return offer ? btnEl : null; } function grindNewGameButton() { return btnEl; }
            function grindClick() { clicks.push('grind'); } function clickLandsOn() { return true; }
            function useBackend() { return false; }
            ${declSrc(s, 'trustedPress') + '\n'}
        function useBackend() { return false; }
        ${declSrc(s, 'trustedPress') + '\n'}
            function bgLogAlways() {}
            ${declSrc(s, 'tabActive') + '\n'}
            ${declSrc(s, 'grindCancel') + '\n'}
            ${declSrc(s, 'panelRunning') + '\n'}
            ${declSrc(s, 'heldWhileAway') + '\n'}
            function grindRearmLater() {} function grindCountGame() {} function grindLimited() { return false; } var grindWasOff = false;
            ${declSrc(s, 'grindTick') + '\n'}
            ${declSrc(s, 'rematchTick') + '\n'}`, c);
        return {c, timers, fire: (i) => { const f = timers[i]; timers[i] = null; f && f(); }};
    };
    {
        const {c, timers, fire} = mk();
        vm.runInContext('grindTick()', c);                 // the game ended: the grind countdown starts (timer 0)
        vm.runInContext('rematchTick()', c);               // the opponent offers: rematch arms its pause (timer 1)
        fire(0);                                           // grind comes due inside rematch's pause and defers to the offer
        c.offer = false;                                   // ...and the opponent withdraws before rematch's timer fires
        fire(1);                                           // rematch finds nothing to accept
        vm.runInContext('grindTick(); rematchTick()', c);  // the next poll, the finished game still on screen
        for (let i = 2; i < timers.length; i++) fire(i);
        ok('CONTENT3-5 (3.1.337): a rematch offer withdrawn after grind deferred to it: the next poll grinds on', c.clicks.includes('grind'), c.clicks.slice());
    }
    {
        const {c, timers, fire} = mk();
        vm.runInContext('grindTick(); rematchTick()', c);
        fire(0);                                           // grind defers, the offer still stands
        vm.runInContext('grindTick()', c);                 // the re-armed countdown (timer 2)
        fire(1);                                           // rematch accepts: it cancels grind
        for (let i = 2; i < timers.length; i++) fire(i);
        ok('CONTENT3-5 (3.1.337): ...an offer that stands is accepted and grind clicks nothing',
           c.clicks.includes('rematch') && !c.clicks.includes('grind'), c.clicks.slice());
    }
    {   // follow-up FU-3: rematch fires first, cancels the pending grind countdown, and the offer is gone
        // by the time it clicks (withdrawn); the finished game stays up
        const {c, timers, fire} = mk();
        vm.runInContext('grindTick(); rematchTick()', c);  // grind countdown (timer 0), rematch pause (timer 1)
        fire(1);                                           // rematch: cancels grind, clicks, arms its check (timer 2)
        c.offer = false;
        fire(2);                                           // the check: no rematch started (arms the re-arm, timer 3)
        vm.runInContext('grindTick()', c);                 // a poll right after the press: the accept may still be loading
        ok('FU-3 (3.1.337): grind does not re-arm in the moments after the accept press', vm.runInContext('grindTimer', c) === null, vm.runInContext('grindTimer', c));
        fire(3);                                           // REMATCH_REARM_MS later, still on the finished game
        vm.runInContext('grindTick()', c);                 // the next poll
        for (let i = 4; i < timers.length; i++) fire(i);
        ok('FU-3 (3.1.337): a rematch that cancelled grind and then did not start lets grind count down again',
           c.clicks.includes('grind'), c.clicks.slice());
    }
})();
// ---- audit 3.1.337 PUZPROBE-1: a lichess user id shaped like a move is not taken as the puzzle's solution ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    // the baseline copy carries no lib/, so chess.js falls back to the working tree's
    const libPath = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT.replace(/\/snap$/, '/tree') + '/lib/chess.js';
    const i = cs.indexOf('const puzzleCaptures = new Map();'), j = cs.indexOf('\n});\n', cs.indexOf('self.puzzleCaptureDebug')) + 5;
    // the real probe, in its own world, turns a payload into the `found` array the content side receives
    const probe = (payload) => {
        const ls = {}, ev = [];
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => [],
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        const w = vm.createContext({document: doc, JSON, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, XMLHttpRequest: function () {}});
        w.window = w; w.addEventListener = () => {}; w.XMLHttpRequest.prototype = {open() {}};
        vm.runInContext(pz, w);
        const sid = JSON.parse(ev[0].detail).s, n = ev.length;
        doc.dispatchEvent({type: sid + 'c', detail: JSON.stringify(payload)});
        return ev.slice(n).filter(e => e.type === sid + 'p').flatMap(e => JSON.parse(e.detail).found);
    };
    const accept = (found) => {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(libPath, 'utf8'), c);
        vm.runInContext('var config = null;\n' + cs.slice(i, j).replace(/^let puzSid = null;$/m, 'var puzSid = null;'), c);
        c.acceptPuzzleCaptures(found);
        return c;
    };
    // lichess /training shape: game moves + puzzle.solution, no fen, and the logged-in user AFTER the puzzle.
    // After this pgn White is to move with the e-pawn unmoved, so a user id of 'e2e4' is a legal one-move "line".
    const pgn = 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 Nf3 O-O';
    const payload = {
        game: {id: 'abcd1234', pgn, players: [{userId: 'p1', rating: 2015, color: 'white'}, {userId: 'p2', rating: 1990, color: 'black'}]},
        puzzle: {id: 'K69di', rating: 1321, plays: 4000, solution: ['c4d5', 'e6d5'], themes: ['short'], initialPly: 10},
        user: {id: 'e2e4', rating: 1700}
    };
    const found = probe(payload);
    const lines = found.map(f => f.line);
    ok('PUZPROBE-1 (3.1.337): only the solution array becomes a line; the user id e2e4 does not',
       JSON.stringify(lines) === '["c4d5 e6d5"]', lines);
    {   // follow-up FU-4: a string of two or more moves under any key is still a line (an empty `solution`
        // gets the payload past the probe's cheap pre-filter, which only knows solution-like key names)
        const pv = probe({game: payload.game, puzzle: {id: 'K69dj', rating: 1400, solution: [], pv: 'c4d5 e6d5', initialPly: 10}});
        ok('FU-4 (3.1.337): a two-move string under a key like `pv` is still read as a line',
           pv.map(f => f.line).includes('c4d5 e6d5'), pv.map(f => f.line));
    }
    ok('PUZPROBE-1 (3.1.337): the record carries the puzzle\'s rating, not the logged-in user\'s',
       found.length === 1 && found[0].rating === 1321, found.map(f => f.rating));
    const c = accept(found);
    const start = (() => { const g = new c.Chess('chess'); for (const m of pgn.split(' ')) g.move(m); return g.fen(); })();
    const got = c.puzzleCaptureFor(start);
    ok('PUZPROBE-1 (3.1.337): the stored answer for the puzzle position is the real solution',
       got && got.line === 'c4d5 e6d5' && got.rating === 1321, got);
    // a solution shipped as one STRING under a solution-like key is still read, and a string id under a key
    // that is not one is not, even when the id sits in the same object as the pgn
    const f2 = probe({game: {pgn, id: 'g1f3'}, puzzle: {solution: 'c4d5 e6d5', rating: 1500}});
    ok('PUZPROBE-1 (3.1.337): a string solution under a solution key is still a line; a string id beside it is not',
       JSON.stringify(f2.map(f => f.line)) === '["c4d5 e6d5"]' && f2[0].rating === 1500, f2);
}
// ---- audit 3.1.337 PANELBOARD-1: a second finger cannot take over a running drag; only the pointer that pressed moves or drops it ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    const body = el('body');
    let under = null;
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener: (t, f) => { (win[t] = win[t] || []).push(f); }, removeEventListener: (t, f) => { win[t] = (win[t] || []).filter(x => x !== f); }},
        document: {createElement: el, body,
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    c.MephistoBoard(host, {position: 'start', onMove: (f, t) => { log.push(f + t); return true; }});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];   // white at the bottom
    const fire = (t, e) => { for (const f of [...(win[t] || [])]) f(e); };
    const down = (alg, id, x, y) => sq(alg).on.pointerdown({button: 0, pointerId: id, clientX: x, clientY: y, preventDefault() {}});
    const n = (t) => (win[t] || []).length;
    // finger 1 on the g1 knight, finger 2 rests on the f1 bishop a square away
    down('g1', 1, 300, 380);
    down('f1', 2, 250, 380);
    ok('PANELBOARD-1 (3.1.337): a second finger pressing a piece mid-drag adds no second set of window listeners',
       n('pointermove') === 1 && n('pointerup') === 1 && n('pointercancel') === 1, [n('pointermove'), n('pointerup'), n('pointercancel')]);
    fire('pointermove', {pointerId: 2, clientX: 250, clientY: 300});
    ok('PANELBOARD-1 (3.1.337): the other finger moving draws no ghost', !body.children.some(x => x.tag === 'img'), body.children.length);
    fire('pointermove', {pointerId: 1, clientX: 270, clientY: 300});
    under = 'f3';
    fire('pointerup', {pointerId: 2, clientX: 250, clientY: 300});
    ok('PANELBOARD-1 (3.1.337): the other finger lifting plays nothing and leaves the drag armed', log.length === 0 && n('pointerup') === 1, [log, n('pointerup')]);
    fire('pointerup', {pointerId: 1, clientX: 270, clientY: 300});
    ok('PANELBOARD-1 (3.1.337): lifting the dragging finger over f3 plays the knight it dragged, g1f3 (was f1f3)', log.join() === 'g1f3', log);
    ok('PANELBOARD-1 (3.1.337): ...and the drag is fully unhooked afterwards', !n('pointermove') && !n('pointerup') && !n('pointercancel'),
       [n('pointermove'), n('pointerup'), n('pointercancel')]);
    // a pointercancel from another finger does not abort the running drag
    log.length = 0;
    down('b1', 5, 75, 380);
    fire('pointermove', {pointerId: 5, clientX: 125, clientY: 300});
    fire('pointercancel', {pointerId: 6, clientX: 0, clientY: 0});
    under = 'c3';
    fire('pointerup', {pointerId: 5, clientX: 125, clientY: 300});
    ok('PANELBOARD-1 (3.1.337): another finger\'s pointercancel leaves the drag alone, b1c3 still plays', log.join() === 'b1c3', log);
    // the same pointer pressing again (its release was lost) restarts cleanly instead of being locked out
    log.length = 0;
    down('d2', 1, 175, 330);
    fire('pointermove', {pointerId: 1, clientX: 175, clientY: 250});
    const ghost1 = body.children.filter(x => x.tag === 'img' && !x.gone)[0];
    down('e2', 1, 225, 330);
    ok('PANELBOARD-1 (3.1.337): the same pointer pressing again drops the stale drag and its ghost, one listener set left',
       ghost1 && ghost1.gone && n('pointerup') === 1, [!!ghost1, ghost1 && ghost1.gone, n('pointerup')]);
    fire('pointermove', {pointerId: 1, clientX: 225, clientY: 250});
    under = 'e4';
    fire('pointerup', {pointerId: 1, clientX: 225, clientY: 250});
    ok('PANELBOARD-1 (3.1.337): ...and its new drag plays e2e4', log.join() === 'e2e4', log);
}
// ---- audit 3.1.337 STORES-1: Blink's legacy textInput from a panel field is stopped like the other text events ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // key-guard.js, real file: a window CAPTURE listener for textInput that calls the hook
    const reg = [];
    const g = vm.createContext({window: {addEventListener: (t, f, cap) => reg.push([t, f, cap])}});
    g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/key-guard.js', 'utf8'), g);
    const ti = reg.find(r => r[0] === 'textInput');
    let hooked = 0; g.MephistoPanelTextGuard = () => { hooked++; };
    if (ti) ti[1]({});
    ok('STORES-1 (3.1.337): key-guard.js guards textInput on window in the capture phase and hands it to the hook',
       !!ti && ti[2] === true && hooked === 1, reg.map(r => r[0]));
    // the root's bubble-phase stop, real source
    const ovl = ['getOverlayRoot', 'isTextEntry'].map(n => declSrc(cs, n)).join('\n');
    const handlers = {};
    const root = {activeElement: null, addEventListener: (t, f) => { (handlers[t] ||= []).push(f); }};
    const c = vm.createContext({overlayRoot: null, overlayHost: null,
        document: {createElement: () => ({isConnected: true, attachShadow: () => root}), body: {appendChild() {}}}});
    vm.runInContext(ovl + '\n; getOverlayRoot();', c);
    const fire = (focused) => { root.activeElement = focused; let stopped = false; for (const f of handlers.textInput || []) f({stopPropagation: () => { stopped = true; }}); return stopped; };
    ok('STORES-1 (3.1.337): a textInput from a focused panel field stops at the root',
       fire({tagName: 'INPUT'}) && fire({tagName: 'TEXTAREA'}), Object.keys(handlers));
    ok('STORES-1 (3.1.337): ...and passes when nothing editable in the panel has focus', !fire({tagName: 'BUTTON'}) && !fire(null));
    // the hook, real source: TextEvent has no constructor, so the copy throws; the original must still be stopped
    const gs = cs.indexOf('const PANEL_EVENT_FIELDS');
    const ge = cs.indexOf('\n};\n', gs) + 4;
    const host = {tagName: 'DIV'}, sroot = {activeElement: null};
    const h = vm.createContext({overlayHost: host, overlayRoot: sroot});
    h.self = h;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + cs.slice(gs, ge), h);
    const got = [];
    sroot.activeElement = {tagName: 'INPUT', type: 'text', dispatchEvent: (ev) => got.push(ev)};
    function TextEvent() { throw new TypeError('Illegal constructor'); }
    const e = {type: 'textInput', isTrusted: true, target: host, bubbles: true, cancelable: true, composed: true,
        data: 'rnbqkbnr', constructor: TextEvent, stopped: false, defaultPrevented: false,
        stopImmediatePropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; }};
    let threw = false;
    try { h.MephistoPanelTextGuard(e); } catch (_) { threw = true; }
    ok('STORES-1 (3.1.337): the guard stops a trusted textInput from the host before the page, keeps its insertion, and does not throw',
       !threw && e.stopped && !e.defaultPrevented && got.length === 0, {threw, stopped: e.stopped, got: got.length});
}
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // The real move into the title bar: which slot class it lands in and which inline props it gets.
    const slotCls = (cs.match(/bar\.querySelector\('\.([\w-]+)'\)/) || [])[1];
    const mv = cs.match(/barStatus\.style\.cssText = ([\s\S]*?);\n/);
    const inline = mv ? vm.runInNewContext(mv[1]) : '';
    ok('CSS-4 (3.1.337): the title-bar move is found (slot class and inline style)', !!slotCls && /color:/.test(inline), { slotCls, inline });
    if (!slotCls) return;
    // The moved node keeps its class (popup.js adds .unsupported) but lives outside #mephisto-panel-body,
    // so only a rule reaching it through the slot, marked !important, can beat the inline colour.
    let rehomed = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8').replace(/\bbody\.mephisto-/g, '#mephisto-panel-body.mephisto-').replace(/html,\s*body/g, '#mephisto-panel-body');
    const rs = rules(rehomed);
    const hits = rs.filter(r => r.sels.some(s => /#game-detection\.unsupported$/.test(s) && !/mephisto-panel-body/.test(s)
        && (!/^[.#]/.test(s.split(/\s+/)[0]) || s.split(/\s+/)[0] === '.' + slotCls || s.split(/\s+/).length === 1)));
    const colourImp = hits.find(r => /(^|;|\s)color:\s*#[0-9a-f]{3,6}\s*!important/i.test(r.body));
    ok('CSS-4 (3.1.337): in the floating panel the unsupported warning has an !important colour that beats the inline grey', !!colourImp, hits.map(r => r.body.trim()));
    const scoped = hits.find(r => r === colourImp && r.sels.some(s => s.startsWith('.' + slotCls + ' ')));
    ok('CSS-4 (3.1.337): that override is scoped to the title-bar slot, so the toolbar popup keeps its own colours', !!scoped);
    if (/font:/.test(inline)) ok('CSS-4 (3.1.337): the weight survives the inline font shorthand', !!colourImp && /font-weight:\s*\d+\s*!important/.test(colourImp.body));
    // the bar background is fixed dark in both themes: the red must be the light one that reads on it
    const lum = (h) => { const n = h.length === 4 ? h.slice(1).split('').map(x => parseInt(x + x, 16)) : [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
        const l = n.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
    const barBg = (cs.match(/bar\.style\.cssText = 'height: 24px; background: (#[0-9a-f]{3,6})/i) || [])[1];
    const red = colourImp && (colourImp.body.match(/color:\s*(#[0-9a-f]{3,6})/i) || [])[1];
    const cr = barBg && red ? (Math.max(lum(barBg), lum(red)) + 0.05) / (Math.min(lum(barBg), lum(red)) + 0.05) : 0;
    ok('CSS-4 (3.1.337): the warning red reads on the title bar (>= 4.5:1)', cr >= 4.5, { barBg, red, cr: +cr.toFixed(2) });
})();
// ---- audit 3.1.337 follow-up FU-1: after a lost touch release, the next (primary) touch still works ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const win = {};
    const body = el('body');
    let under = null;
    const c = vm.createContext({Math, requestAnimationFrame() {},
        window: {addEventListener: (t, f) => { (win[t] = win[t] || []).push(f); }, removeEventListener: (t, f) => { win[t] = (win[t] || []).filter(x => x !== f); }},
        document: {createElement: el, body,
                   elementFromPoint: () => under && {closest: () => ({classList: ['square-55d63', 'square-' + under]})}}});
    c.self = c;
    vm.runInContext(pb, c);
    const log = [];
    c.MephistoBoard(host, {position: 'start', onMove: (f, t) => { log.push(f + t); return true; }});
    const sq = (alg) => host.children[0].children[8 - +alg[1]].children['abcdefgh'.indexOf(alg[0])];
    const fire = (t, e) => { for (const f of [...(win[t] || [])]) f(e); };
    const down = (alg, id, x, y, isPrimary) => sq(alg).on.pointerdown({button: 0, pointerId: id, isPrimary, clientX: x, clientY: y, preventDefault() {}});
    const n = (t) => (win[t] || []).length;
    // touch 7 drags the d2 pawn, and its release never arrives (window blur, the browser ate it)
    down('d2', 7, 175, 330, true);
    fire('pointermove', {pointerId: 7, clientX: 175, clientY: 250});
    // a second finger during a live drag is not primary: still ignored
    down('f1', 9, 250, 380, false);
    ok('FU-1 (3.1.337): a non-primary second finger mid-drag still adds no second listener set', n('pointerup') === 1, n('pointerup'));
    // the next touch is a new contact with a new id, and primary
    down('e2', 8, 225, 330, true);
    ok('FU-1 (3.1.337): the next primary touch drops the stale drag (was: ignored, board dead until reopened)', n('pointerup') === 1, n('pointerup'));
    fire('pointermove', {pointerId: 8, clientX: 225, clientY: 250});
    under = 'e4';
    fire('pointerup', {pointerId: 8, clientX: 225, clientY: 250});
    ok('FU-1 (3.1.337): ...and its own drag plays e2e4', log.join() === 'e2e4', log);
}
// G3: bot-games.js, the data itself: unique ids, a winner or a claimed draw on every entry
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/bot-games.js', 'utf8'), c);
    const L = c.MephistoBotGames;
    ok('G3: bot games have unique ids and names', new Set(L.map(g => g.id)).size === L.length && new Set(L.map(g => g.name)).size === L.length);
    ok('G3: every bot game names a winning colour, or no winner with endWith draw',
       L.every(g => (g.winner === 'white' || g.winner === 'black') ? !g.endWith : (g.winner === null && g.endWith === 'draw')),
       L.filter(g => !(g.winner === 'white' || g.winner === 'black' || g.endWith === 'draw')).map(g => g.id));
    ok('G3: every bot game is a non-empty list of SAN strings', L.every(g => Array.isArray(g.moves) && g.moves.length > 0 && g.moves.every(m => typeof m === 'string' && m.length >= 2)));
}
// G3: panel-board.js, the pure parts: fenToObj, fen4ToObj, the 4PC corners and seat rotations
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(['FILES', 'START', 'fenToObj'].map(n => declSrc(pb, n)).join('\n') + '\n', c);
    vm.runInContext(['F4', 'SEAT_FILL', 'GLYPH', 'isCorner', 'VIEW', 'fen4ToObj'].map(n => declSrc(pb, n)).join('\n') + '\n', c);
    const start = vm.runInContext("fenToObj('start')", c);
    ok('G3: fenToObj(start) maps 32 pieces with the kings on e1/e8',
       Object.keys(start).length === 32 && start.e1 === 'wK' && start.e8 === 'bK' && start.a7 === 'bP' && start.h1 === 'wR');
    const obj = {e4: 'wP'};
    ok('G3: fenToObj passes an object through, maps null to {}, and reads only the placement field',
       vm.runInContext('(o) => fenToObj(o)', c)(obj) === obj && JSON.stringify(vm.runInContext('fenToObj(null)', c)) === '{}'
       && JSON.stringify(vm.runInContext("fenToObj('8/8/8/8/4P3/8/8/k6K b - - 0 1')", c)) === JSON.stringify({e4: 'wP', a1: 'bK', h1: 'wK'}));
    const f4 = vm.runInContext("fen4ToObj(\"R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-{'enPassant':('','','','')}-3,yR,10/14/3,rP,rK,9/\" + Array(11).fill('14').join('/'))", c);
    ok('G3: fen4ToObj reads the board after the LAST dash, rank 14 first, with runs of empties',
       JSON.stringify(f4) === JSON.stringify({d14: {seat: 'y', type: 'R'}, d12: {seat: 'r', type: 'P'}, e12: {seat: 'r', type: 'K'}}), f4);
    ok('G3: fen4ToObj of nothing is empty', JSON.stringify(vm.runInContext("fen4ToObj('')", c)) === '{}' && JSON.stringify(vm.runInContext('fen4ToObj(null)', c)) === '{}');
    const corner = vm.runInContext('isCorner', c);
    ok('G3: the 3x3 cut corners are the only dead cells of the 14x14 board',
       corner(0, 0) && corner(2, 2) && corner(13, 13) && corner(11, 1) && !corner(0, 3) && !corner(3, 0) && !corner(7, 7) && !corner(10, 13));
    const V = vm.runInContext('VIEW', c);
    ok('G3: each seat\'s view puts its own back rank at the bottom (Red rank 1, Yellow 14, Blue file a, Green file n)',
       JSON.stringify(V.r(13, 5)) === '[5,0]' && JSON.stringify(V.y(13, 5)) === '[8,13]'
       && JSON.stringify(V.b(5, 13)) === '[8,0]' && JSON.stringify(V.g(5, 13)) === '[5,13]');
}
// G3: panel-board.js MephistoBoard4PC: the arrows follow highlight(), and position() only resets on a change
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, children: [], attrs: {}, className: '',
        appendChild(k) { this.children.push(k); return k; }, setAttribute(k, v) { this.attrs[k] = v; }});
    const host = el('div'); host.clientWidth = 280;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {},
        document: {createElement: el, createElementNS: (ns, t) => el(t)}});
    c.self = c;
    vm.runInContext(pb, c);
    const b = c.MephistoBoard4PC(host, {});
    const svgOf = () => host.children[0].children.find(k => k.tag === 'svg');
    const glyphs = () => host.children[0].children.flatMap(r => r.children || []).flatMap(s => s.children || []).filter(g => g.textContent);
    b.position('R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-' + Array(13).fill('14').join('/') + '/3,rK,10');
    ok('G3: 4PC position() draws one glyph per piece (a Red king on d1)', glyphs().length === 1 && glyphs()[0].textContent === '♚', glyphs().length);
    b.highlight(['d1d2', {move: 'k14k13', color: '#f00', width: 0.3}, 'a1a2', 'junk']);
    const svg = svgOf();
    ok('G3: 4PC highlight() draws a line and a head per arrow on a real square, skipping corners and junk',
       !!svg && svg.children.length === 4 && svg.children.filter(k => k.tag === 'line').length === 2, svg && svg.children.length);
    ok('G3: 4PC arrows keep their own colour, and the default teal otherwise',
       !!svg && svg.children.some(k => k.attrs.stroke === '#f00') && svg.children.some(k => k.attrs.stroke === '#14b8a6'));
    const same = 'R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-' + Array(13).fill('14').join('/') + '/3,rK,10';
    b.position(same);
    ok('G3: 4PC position() with the same FEN4 keeps the arrows', !!svgOf());
    b.position(same.replace('3,rK,10', '4,rK,9'));
    ok('G3: 4PC position() with a new FEN4 drops them', !svgOf());
    b.highlight('d1d2'); b.highlight(null);
    ok('G3: 4PC highlight(null) clears the arrows', !svgOf());
}
// G3: panel-board.js MephistoBoard: API getters, orientation flip and notation
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    const el = (tag) => ({tag, style: {}, classList: [], children: [], on: {}, className: '',
        appendChild(k) { this.children.push(k); return k; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; }});
    const host = el('div'); host.clientWidth = 400;
    Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
    const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener() {}, removeEventListener() {}},
        document: {createElement: el, body: el('body')}});
    c.self = c;
    vm.runInContext(pb, c);
    const renders = [];
    const b = c.MephistoBoard(host, {position: '4k3/8/8/8/8/8/8/4K3 w - - 0 1', showNotation: true, pieceTheme: 'img/{piece}.png',
        onRender: (pos) => renders.push(pos)});
    const p1 = b.position();
    p1.e4 = 'wQ';
    ok('G3: position() returns a copy the caller cannot use to edit the board', !('e4' in b.position()) && b.position().e1 === 'wK');
    ok('G3: orientation() defaults to white and flips the first row to rank 1',
       b.orientation() === 'white' && /square-a8/.test(host.children[0].children[0].children[0].className));
    b.orientation('black');
    ok('G3: ...and black puts h1 top-left', b.orientation() === 'black' && /square-h1/.test(host.children[0].children[0].children[0].className));
    const labels = host.children[0].children.flatMap(r => r.children).flatMap(s => s.children).filter(n => /notation-322f9/.test(n.className)).map(n => String(n.textContent));
    ok('G3: showNotation labels 8 ranks on the first file and 8 files on the last rank', labels.length === 16 && labels.includes('h') && labels.includes('1'), labels.length);
    ok('G3: a piece image uses the theme path with {piece} filled in',
       host.children[0].children.flatMap(r => r.children).flatMap(s => s.children).some(n => n.className === 'piece-417db' && n.src === 'img/wK.png'));
    const before = renders.length;
    b.position('4k3/8/8/8/8/8/8/4K3 b - - 3 9');
    ok('G3: an identical placement re-renders with the same pos object (memo hit)', renders.length === before + 1 && renders[renders.length - 1] === renders[before - 1]);
    b.position('start');
    ok('G3: a new placement hands onRender a new pos object', renders[renders.length - 1] !== renders[before] && Object.keys(renders[renders.length - 1]).length === 32);
}
// G3: puz-probe.js shape extraction, end to end through the probe's own ingest channel
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pz = fs.readFileSync(ROOT + '/src/scripts/puz-probe.js', 'utf8');
    const boot = () => {
        const ls = {}, ev = [];
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelectorAll: () => [],
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        const w = vm.createContext({document: doc, JSON, CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
            MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, XMLHttpRequest: function () {}});
        w.window = w; w.addEventListener = () => {}; w.XMLHttpRequest.prototype = {open() {}};
        vm.runInContext(pz, w);
        const sid = JSON.parse(ev[0].detail).s;
        const feed = (payload) => {
            const n = ev.length;
            doc.dispatchEvent({type: sid + 'c', detail: typeof payload === 'string' ? payload : JSON.stringify(payload)});
            return ev.slice(n).filter(e => e.type === sid + 'p').flatMap(e => JSON.parse(e.detail).found);
        };
        return {sid, ev, doc, feed};
    };
    const FEN = 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 2 3';
    const p = boot();
    ok('G3: puz-probe announces once at load on m9 with its own type and a random id',
       p.ev[0].type === 'm9' && JSON.parse(p.ev[0].detail).t === 'puz' && /^m[a-z0-9]{1,8}$/.test(p.sid), p.ev[0].detail);
    const arr = p.feed({puzzle: {id: 'A1', fen: FEN, solution: ['f3f7', 'e8e7'], rating: 1500}});
    ok('G3: an array of UCI moves beside a fen is a line, with the sibling id and rating and the source',
       arr.length === 1 && arr[0].line === 'f3f7 e8e7' && arr[0].id === 'A1' && arr[0].rating === 1500 && arr[0].where === 'cdp', arr);
    const twice = boot();
    twice.feed({p: {fen: FEN, line: 'f3f7'}});
    ok('G3: the same payload twice is reported once', twice.feed({p: {fen: FEN, line: 'f3f7'}}).length === 0);
    const str = boot().feed({data: {fen: FEN, moves: ' f3f7   e8e7 '}});
    ok('G3: a space-separated UCI string is a line, trimmed and single-spaced', str.length === 1 && str[0].line === 'f3f7 e8e7', str);
    const objs = boot().feed({p: {fen: '8/P7/8/8/8/8/8/k6K w - - 0 1', sol: [{move: {from: 'SQUARE_A7', to: 'SQUARE_A8', promotionPieceType: 'PROMOTION_PIECE_TYPE_QUEEN'}}]}});
    ok('G3: move objects one level down, with enum squares and a promotion key, are offered as alts',
       objs.length === 1 && objs[0].line === null && Array.isArray(objs[0].alts) && objs[0].alts.includes('a7a8q'), objs);
    const idx = boot().feed({p: {fen: FEN, line2: [{from: 12, to: 28}]}});
    ok('G3: square indices are offered from both corners (0 = a1 and 0 = a8)',
       idx.length === 1 && JSON.stringify(idx[0].alts) === JSON.stringify(['e2e4', 'e7e5']), idx[0] && idx[0].alts);
    const raw = boot().feed({p: {fen: FEN, tcnMoveList: 'mC0K'}});
    ok('G3: an unreadable solution under a solution-like key travels whole as raw',
       raw.length === 1 && raw[0].raw && raw[0].raw.key === 'tcnMoveList' && raw[0].raw.value === 'mC0K' && !raw[0].line, raw);
    const boosted = boot().feed({puzzle: {fen: FEN, solution: ['f3f7']},
        puzzleStats: {ratings: [{rating: 200, ratingType: 'STANDARD_RATING'}, {rating: 447, ratingType: 'SHADOW_RATING_BOOSTED_1600'}]}});
    ok('G3: a capture with no rating of its own takes the payload\'s boosted rating over the standard one', boosted[0] && boosted[0].rating === 447, boosted);
    const ambiguous = boot().feed({puzzle: {fen: FEN, solution: ['f3f7']}, a: {rating: 1200}, b: {rating: 1300}});
    ok('G3: several different untyped ratings attach none', ambiguous[0] && ambiguous[0].rating === null, ambiguous);
    const lone = boot().feed({puzzle: {fen: FEN, solution: ['f3f7']}, a: {rating: 1234}});
    ok('G3: one lone payload rating is borrowed', lone[0] && lone[0].rating === 1234, lone);
    const pgn = boot().feed({game: {pgn: 'e4 e5 Nf3 Nc6', players: [{rating: 2015}]}, puzzle: {solution: ['f1c4', 'g8f6'], rating: 1321, initialPly: 3}});
    ok('G3: no fen at all pairs the game\'s SAN with the solution, the line-sibling rating first',
       pgn.length === 1 && pgn[0].pgn === 'e4 e5 Nf3 Nc6' && pgn[0].line === 'f1c4 g8f6' && pgn[0].rating === 1321 && pgn[0].ply === 3, pgn);
    const name = boot().feed({game: {pgn: 'e4 e5 Nf3 Nc6'}, user: {id: 'e2e4', name: 'e2e4'}});
    ok('G3: a one-move UCI string under a non-solution key (a username) is not a line', name.length === 0, name);
    ok('G3: text under 40 characters, or not JSON, is never parsed', boot().feed('{"fen":"8/8/8/8/8/8/8/8 w"}').length === 0 && boot().feed('x'.repeat(50)).length === 0);
    const q = boot();
    q.feed({p: {fen: FEN, line: 'f3f7'}});
    const n = q.ev.length;
    q.doc.dispatchEvent({type: q.sid + 'r'});
    const replay = q.ev.slice(n).filter(e => e.type === q.sid + 'p');
    ok('G3: the replay channel re-sends the whole buffer', replay.length === 1 && JSON.parse(replay[0].detail).found[0].line === 'f3f7');
}
// G3: content-script.js pure helpers, sliced from the real source
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fn = (name) => declSrc(cs, name) + '\n';
    const stmt = (head) => { const a = cs.indexOf(head); if (a < 0) throw new Error('G3: no ' + head); return cs.slice(a, cs.indexOf(';\n', a) + 2); };
    const c = vm.createContext({console, Chess: undefined});
    vm.runInContext(['bgSafe', 'arrowAlpha', 'parseCgHash', 'parseClockText', 'tcBaseSeconds', 'figurineSan', 'variantsTurnFrom',
        'variantsPlacement', 'chesscomSquareOf', 'puzBoard', 'chess960Start', 'puzzleCaptureKey', 'puzzleTcnToUci',
        'fourPCTurnFrom', 'scrapeFailLabel', 'fenToPuzString', 'isTextEntry', 'fourPCDiff'].map(fn).join('\n')
        + stmt('const squareIndex8 =') + stmt('const USER_ARROW_BRUSHES =') + stmt('const PUZ_TCN_ALPHABET =')
        + stmt('const FOURPC_SEATS =') + declSrc(cs, 'DEFAULT_POSITION') + '\n'
        + '\nvar config = null;', c);
    const R = (code) => vm.runInContext(code, c);
    const cyc = {}; cyc.self = cyc;
    ok('G3: bgSafe passes primitives, clones plain objects and stringifies what JSON cannot carry',
       R('bgSafe')('x') === 'x' && R('bgSafe')(3) === 3 && R('bgSafe')(null) === null && R('bgSafe')(undefined) === 'undefined'
       && JSON.stringify(R('bgSafe')({a: [1]})) === '{"a":[1]}' && R('bgSafe')(cyc) === '[object Object]');
    const alpha = (v) => { c.config = v === 'none' ? null : {arrow_opacity: v}; return R('arrowAlpha()'); };
    ok('G3: arrowAlpha: unset/NaN/negative is 75%, a fraction under 1 is a share, 1+ a percent, clamped 5%..100%',
       alpha('none') === '0.750' && alpha(NaN) === '0.750' && alpha(-3) === '0.750' && alpha(0.5) === '0.500'
       && alpha(50) === '0.500' && alpha(1) === '0.050' && alpha(200) === '1.000' && alpha('40') === '0.400',
       ['none', NaN, -3, 0.5, 50, 1, 200, '40'].map(alpha));
    ok('G3: squareIndex8 counts from the top-left, mirrored when flipped',
       JSON.stringify(R("[squareIndex8('a8', false), squareIndex8('h1', false), squareIndex8('h1', true), squareIndex8('a8', true)]")) === '[[0,0],[7,7],[0,0],[7,7]]');
    ok('G3: parseCgHash reads user arrows only (user brushes, two squares)',
       R("parseCgHash('696,696,1,e2,e4,green')") === 'e2e4' && R("parseCgHash('696,696,1,e2,e4,paleBlue')") === null
       && R("parseCgHash('696,696,1,e2,green')") === null && R('parseCgHash(null)') === null);
    ok('G3: parseClockText reads h:mm:ss, m:ss, decimals with . or , and bare seconds',
       R("parseClockText('1:23:45')") === 5025 && R("parseClockText('2:41')") === 161 && R("parseClockText(' 0:45.3 ')") === 45.3
       && R("parseClockText('45,3')") === 45.3 && R("parseClockText('abc')") === null && R("parseClockText('')") === null && R('parseClockText(undefined)') === null);
    ok('G3: tcBaseSeconds reads lichess, chess.com and fraction bases',
       JSON.stringify(R("['5+3', '½+0', '1½+1', '1.5+1', '3 | 2', '10 min', '30 sec', '', 'Rated'].map(tcBaseSeconds)"))
       === JSON.stringify([300, 30, 90, 90, 180, 600, 30, null, null]), R("['5+3', '½+0', '1½+1', '1.5+1', '3 | 2', '10 min', '30 sec', '', 'Rated'].map(tcBaseSeconds)"));
    ok('G3: figurineSan prefixes the piece, or fills it in after = on a promotion',
       R("figurineSan('N', 'e5')") === 'Ne5' && R("figurineSan('Q', 'e8=')") === 'e8=Q' && R("figurineSan(null, 'e4')") === 'e4');
    ok('G3: variantsTurnFrom: White before any move, else the other side of the last mover\'s seat',
       R("variantsTurnFrom([], 0)") === 'w' && R("variantsTurnFrom([{seat: 0}], 1)") === 'b' && R("variantsTurnFrom([{seat: 0}, {seat: 2}], 2)") === 'w'
       && R("variantsTurnFrom([{seat: 0}, {seat: 2}], 1)") === 'b');
    ok('G3: variantsPlacement writes runs of empties and pieces rank 8 first',
       R("variantsPlacement({e1: 'K', e8: 'k', a2: 'P'})") === '4k3/8/8/8/8/8/P7/4K3' && R('variantsPlacement({})') === '8/8/8/8/8/8/8/8');
    ok('G3: chesscomSquareOf turns square-54 into e4, anything else into null',
       R("chesscomSquareOf({className: 'piece wp square-54'})") === 'e4' && R("chesscomSquareOf({className: 'highlight square-18'})") === 'a8'
       && R("chesscomSquareOf({className: 'piece'})") === null && R('chesscomSquareOf(null)') === null);
    ok('G3: puzBoard reads pieces and drops tokens, and two pieces on one square are not a board',
       JSON.stringify(R("puzBoard('w*****w-k-e1*****b-k-e8*****lm-e2e4*****')")) === '{"e1":"K","e8":"k"}'
       && R("puzBoard('w*****w-k-e1*****b-q-e1*****')") === null && R('puzBoard(null)') === null);
    ok('G3: chess960Start of the standard array is DEFAULT_POSITION', R('chess960Start(puzBoard(DEFAULT_POSITION)) === DEFAULT_POSITION'));
    ok('G3: chess960Start refuses same-coloured bishops, a king outside its rooks and a missing pawn',
       R("chess960Start(puzBoard(DEFAULT_POSITION.replace('w-b-c1', 'w-b-X').replace('w-n-b1', 'w-b-b1').replace('w-b-X', 'w-n-c1').replace('b-b-c8', 'b-b-Y').replace('b-n-b8', 'b-b-b8').replace('b-b-Y', 'b-n-c8')))") === null
       && R("chess960Start(puzBoard(DEFAULT_POSITION.replace('w-k-e1', 'w-k-X').replace('w-r-h1', 'w-k-h1').replace('w-k-X', 'w-r-e1').replace('b-k-e8', 'b-k-X').replace('b-r-h8', 'b-k-h8').replace('b-k-X', 'b-r-e8')))") === null
       && R("chess960Start(puzBoard(DEFAULT_POSITION.replace('w-p-a2*****', '')))") === null);
    ok('G3: puzzleCaptureKey keeps placement and side, defaulting to white',
       R("puzzleCaptureKey('8/8/8/8/8/8/8/k6K b - - 0 1')") === '8/8/8/8/8/8/8/k6K b' && R("puzzleCaptureKey('8/8/8/8/8/8/8/k6K')") === '8/8/8/8/8/8/8/k6K w'
       && R("puzzleCaptureKey('  8/8/8/8/8/8/8/k6K   x ')") === '8/8/8/8/8/8/8/k6K w');
    ok('G3: puzzleTcnToUci decodes two characters per move and refuses odd or foreign input',
       R("puzzleTcnToUci('mC')") === 'e2e4' && R("puzzleTcnToUci('mC0K')") === 'e2e4 e7e5' && R("puzzleTcnToUci('m')") === null
       && R("puzzleTcnToUci('')") === null && R("puzzleTcnToUci('m ')") === null && R('puzzleTcnToUci(5)') === null, R("puzzleTcnToUci('mC0K')"));
    ok('G3: puzzleTcnToUci reads promotions: straight to a queen, capturing left to a knight, and Black\'s downward',
       R("puzzleTcnToUci('2~')") === 'g7g8q' && R("puzzleTcnToUci('2(')") === 'g7f8n' && R("puzzleTcnToUci('o~')") === 'g2g1q',
       R("['2~', '2(', 'o~'].map(puzzleTcnToUci)"));
    const alive = (dead) => (s) => !dead.includes(s);
    ok('G3: fourPCTurnFrom: Red opens, the table\'s last column names the mover, the diff wins, dead seats are skipped',
       c.fourPCTurnFrom(-1, null, alive([])) === 'R' && c.fourPCTurnFrom(-1, null, alive(['R'])) === 'B'
       && c.fourPCTurnFrom(0, null, alive([])) === 'B' && c.fourPCTurnFrom(6, null, alive([])) === 'G'
       && c.fourPCTurnFrom(0, 'Y', alive([])) === 'G' && c.fourPCTurnFrom(0, null, alive(['B'])) === 'Y'
       && c.fourPCTurnFrom(3, null, alive(['R', 'B', 'Y', 'G'])) === 'R');
    const d = c.fourPCDiff({e2: {seat: 'R', type: 'P'}, e4: {seat: 'R', type: 'P'}}, {e2: {seat: 'R', type: 'P'}, e3: {seat: 'R', type: 'P'}});
    ok('G3: fourPCDiff names a single quiet ply with its origin', d && d.from === 'e3' && d.to === 'e4' && d.cleanPly && d.moved.seat === 'R', d);
    ok('G3: fourPCDiff gives null with no previous board or no vacated square',
       c.fourPCDiff({a1: {seat: 'R', type: 'K'}}, null) === null && c.fourPCDiff({a1: {seat: 'R', type: 'K'}, b1: {seat: 'B', type: 'P'}}, {a1: {seat: 'R', type: 'K'}}) === null);
    const e = new Error('boom');
    e.stack = 'Error: boom\n    at scrape (chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/scripts/content-script.js:10:5)';
    ok('G3: scrapeFailLabel keeps the message and the frame, minus the extension id',
       c.scrapeFailLabel(e) === 'boom @ scrape (src/scripts/content-script.js:10:5)' && c.scrapeFailLabel(null) === 'null' && c.scrapeFailLabel({}) === 'undefined', c.scrapeFailLabel(e));
    ok('G3: fenToPuzString of the standard start is DEFAULT_POSITION exactly',
       R("fenToPuzString('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === DEFAULT_POSITION"));
    ok('G3: fenToPuzString carries castling, the ep square and non-default counters as tokens',
       R("fenToPuzString('4k3/8/8/3pP3/8/8/8/R3K3 w Q d6 4 30')") === 'w*****b-k-e8*****b-p-d5*****w-p-e5*****w-r-a1*****w-k-e1*****cr-Q*****lm-d7d5*****mc-4-30*****',
       R("fenToPuzString('4k3/8/8/3pP3/8/8/8/R3K3 w Q d6 4 30')"));
    ok('G3: fenToPuzString refuses a placement that is not eight full ranks',
       R("fenToPuzString('8/8/8 w - - 0 1')") === null && R("fenToPuzString('9/8/8/8/8/8/8/8 w - - 0 1')") === null);
    ok('G3: isTextEntry: text-like inputs, textareas and contenteditable only',
       c.isTextEntry({tagName: 'INPUT'}) && c.isTextEntry({tagName: 'INPUT', type: 'Search'}) && c.isTextEntry({tagName: 'TEXTAREA'})
       && c.isTextEntry({tagName: 'DIV', isContentEditable: true}) && !c.isTextEntry({tagName: 'INPUT', type: 'checkbox'})
       && !c.isTextEntry({tagName: 'SELECT'}) && !c.isTextEntry(null));
}
// G3: content-script.js variant detection and puzzle routes, against a stubbed location
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fn = (name) => declSrc(cs, name) + '\n';
    const at = (site, pathname, meta) => {
        const c = vm.createContext({site, location: {pathname, search: ''},
            document: {querySelector: (s) => s === '.game__meta' ? meta : (s === 'a[href*="/variant/"]' && meta ? meta.link : null)}});
        if (meta) meta.querySelector = (s) => meta.link;
        vm.runInContext(['isChesscomVariants', 'detectVariant', 'detectLichessVariant', 'variantIsStated', 'detectChesscomVariant',
            'isPuzzlePage', 'is4PC', 'is4PCGame'].map(fn).join('\n'), c);
        return c;
    };
    ok('G3: chess.com variants slugs map to engine keys, a dashed spelling of a dashless key also reads, unknown is null',
       at('chesscom', '/variants/3-check/game/1').detectVariant() === '3check' && at('chesscom', '/variants/chess-960/game/1').detectVariant() === 'fischerandom'
       && at('chesscom', '/variants/kingofthehill/game/1').detectVariant() === 'kingofthehill'
       && at('chesscom', '/variants/giveaway/game/1').detectVariant() === 'antichess' && at('chesscom', '/variants/setup-chess/game/1').detectVariant() === 'chess'
       && at('chesscom', '/variants/nonsense/game/1').detectVariant() === null && at('chesscom', '/play/online').detectVariant() === null);
    ok('SLUG-DASH: a dashless spelling of a dashed slug finds its variant too',
       ['3check', 'kingofthehill', 'racingkings', 'schess', 'setupchess'].map(x => at('chesscom', '/variants/' + x + '/game/1').detectVariant()).join() === '3check,kingofthehill,racingkings,seirawan,chess');
    ok('SLUG-DASH: ...and a slug that names an Object.prototype member is no variant',
       ['constructor', 'toString', '__proto__'].map(x => at('chesscom', '/variants/' + x + '/game/1').detectVariant()).every(v => v === null));
    const link = (href) => ({link: {getAttribute: () => href}});
    ok('G3: lichess reads the variant link in the game header; a header without one is standard; no header is unknown',
       at('lichess', '/abc', link('/variant/threeCheck')).detectVariant() === '3check' && at('lichess', '/abc', link('/variant/chess960')).detectVariant() === 'fischerandom'
       && at('lichess', '/abc', {link: null}).detectVariant() === 'chess' && at('lichess', '/abc', null).detectVariant() === null
       && at('blitztactics', '/').detectVariant() === null);
    ok('G3: variantIsStated: a lichess game header or a chess.com variants url',
       at('lichess', '/abc', {link: null}).variantIsStated() === true && at('lichess', '/abc', null).variantIsStated() === false
       && at('chesscom', '/variants/duck/game/1').variantIsStated() === true && at('chesscom', '/play').variantIsStated() === false);
    ok('G3: isPuzzlePage per site',
       at('lichess', '/storm').isPuzzlePage() && at('lichess', '/training/fork').isPuzzlePage() && !at('lichess', '/tv').isPuzzlePage()
       && at('chesscom', '/puzzles/rated').isPuzzlePage() && at('chesscom', '/daily').isPuzzlePage() && !at('chesscom', '/game/daily/1').isPuzzlePage()
       && at('blitztactics', '/anything').isPuzzlePage() && at('chessbase', '/en/solve').isPuzzlePage() && !at(undefined, '/').isPuzzlePage());
    ok('G3: is4PC reads any 4-player url, is4PCGame only a game or the analysis board',
       at('chesscom', '/variants/4-player-chess').is4PC() && !at('chesscom', '/variants/4-player-chess').is4PCGame()
       && at('chesscom', '/variants/4-player-chess/game/123').is4PCGame() && at('chesscom', '/variants/4-player-chess/analysis').is4PCGame()
       && !at('lichess', '/variants/4-player-chess/game/1').is4PC());
}
// G3: content-script.js planThinkDrift with a scripted random source
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const drift = ['THINK_DRIFT', 'DRIFT_MIN_THINK_MS', 'DRIFT_SQ_MED', 'DRIFT_SPEED_SQ_S', 'DRIFT_REST_MS', 'DRIFT_LEG_MS', 'planThinkDrift'].map(n => declSrc(cs, n)).join('\n');
    const c = vm.createContext({Math});
    vm.runInContext(drift.replace(/^const /gm, 'var '), c);
    const seq = (vals) => { let i = 0; return () => vals[i++ % vals.length]; };
    ok('G3: no drift under 700 ms, or when the draw misses DRIFT_P',
       c.planThinkDrift(699, seq([0])) === null && c.planThinkDrift(5000, seq([0.67])) === null && c.planThinkDrift(NaN, seq([0])) === null);
    const plan = c.planThinkDrift(3000, seq([0.1, 0.5, 0.5, 0.5, 0.5, 0.3, 0.2, 0.9, 0.4]));
    ok('G3: a drift starts after the rest gap, inside the think, in at least two legs of equal time',
       plan && plan.startMs >= 300 && plan.legs.length >= 2 && plan.legs.every(l => l.ms === plan.legs[0].ms)
       && plan.startMs + plan.legs.reduce((s, l) => s + l.ms, 0) <= 3000 - 300 + 1, plan);
}
// ==== END SUGGEST A HUMAN ERROR ====

// ==== THINK WAKES ON A MOVED BOARD ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['wakeThink', 'thinkWait'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const c = vm.createContext({setTimeout, clearTimeout});
    vm.runInContext(span.replace('let wakeThink', 'var wakeThink'), c);
    const woken = vm.runInContext('thinkWait(5000)', c);
    vm.runInContext('wakeThink()', c);
    // "at once" is a race against a 1 s timer, not a wall-clock bound: timers only run after the rest of
    // the shard's synchronous code, which can take over 1 s on a loaded machine, and then fire in order
    const soon = Promise.race([woken, new Promise(r => setTimeout(() => r('late'), 1000))]);
    Promise.all([soon, vm.runInContext('thinkWait(5)', c)]).then(([w, run]) => {
        ok('the think wait ends at once when woken (true) and runs out by itself otherwise (false)',
           w === true && run === false && vm.runInContext('wakeThink', c) === null, {w, run});
    });
    ok('...a push during a move wakes the think, and the woken think re-asks the click guard and sleeps on when the board still matches',
       /if \(moving\) \{\s*if \(wakeThink\) wakeThink\(\);/.test(csrc)
       && /while \(await thinkWait\(until - Date\.now\(\)\)\) \{\s*if \(superseded\(\)\) return(?: cancelDrift\(\))?;[^\n]*\n\s*if \(!is4PC\(\) && pendingForPush && !boardStillMatchesAnalysis\(pendingForPush\)\) return(?: cancelDrift\(\))?;/.test(csrc)
       && /async function performSimulatedMoveSequence\(\) \{\s*await waitOutThink\(plannedThinkMs\(think\)\);/.test(csrc));
}
// ==== END THINK WAKES ON A MOVED BOARD ====

// ==== PANEL CLICK-THROUGH ONLY UNDER THE PANEL ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['panelCoversPoint', 'badgeThroughDepth', 'badgeClickThrough', 'clickThroughDepth', 'panelClickThrough', 'pressThroughArms', 'pressThroughSeq', 'withPanelClickThrough'].map(n => declSrc(csrc, n)).join('\n') + '\n';
    const el = () => ({style: {pointerEvents: ''}, querySelector() { return this.frame; },
                       getBoundingClientRect: () => ({left: 1000, right: 1400, top: 0, bottom: 500})});
    const run = (body) => {
        const c = vm.createContext({PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b', config: {python_autoplay_backend: false}, badge: null});
        vm.runInContext('var useBackend = () => config.python_autoplay_backend; var keepPanelInView = () => {};' + span.replace('let clickThroughDepth', 'var clickThroughDepth'), c);
        c.wrap = el(); c.wrap.frame = {style: {pointerEvents: ''}};
        c.overlayEl = (id) => id === 'p' ? c.wrap : (id === 'b' ? c.badge : null);
        return vm.runInContext(body, c);
    };
    // a click far from the panel never touches it; one under it does, for exactly the click
    run(`const seen = []; withPanelClickThrough(() => seen.push(wrap.style.pointerEvents), [[200, 300]]);
         withPanelClickThrough(() => seen.push(wrap.style.pointerEvents, wrap.frame.style.pointerEvents), [[1200, 300]])
             .then(() => { seen.push(wrap.style.pointerEvents, wrap.frame.style.pointerEvents); return seen.join(','); })`)
        .then(v => ok('a click the panel does not cover leaves it clickable; one under it goes click-through only while in flight', v === ',none,none,,', v));
    // two clicks in flight together, finishing in order: the panel must end clickable
    ok('...two overlapping clicks restore the panel once both are done (no click-through left behind)',
       run(`let r1, r2; const p1 = withPanelClickThrough(() => new Promise(r => r1 = r), [[1200, 50]]);
            const p2 = withPanelClickThrough(() => new Promise(r => r2 = r), [[1300, 60]]);
            r1(); p1.then(() => { const mid = wrap.style.pointerEvents; r2();
                return p2.then(() => [mid, wrap.style.pointerEvents, wrap.frame.style.pointerEvents].join(',')); })`)
           .then(v => ok('...overlap result', v === 'none,,', v)));
    ok('...the python backend (screen pixels) keeps the blanket click-through',
       run(`config.python_autoplay_backend = true; let got; withPanelClickThrough(() => got = wrap.style.pointerEvents, [[5, 5]]); got`) === 'none');
    run(`let r; const pr = withPanelClickThrough(() => new Promise(x => r = x), [[1200, 50]]); badge = {}; r(); pr.then(() => wrap.style.pointerEvents)`)
        .then(v => ok('...a panel minimised mid-click stays click-through', v === 'none', v));
    ok('...the autoplay click passes its own point',
       /return withPanelClickThrough\(\(through\) => dispatchSimulateClickInner\(x, y, travelMs, through\), \[\[x, y\]\],/.test(csrc));
    ok('...and an autoplay drag passes both its squares',
       /return withPanelClickThrough\(\(through\) => dispatchSimulateDragInner\(x1, y1, x2, y2, travelMs, through\), \[\[x1, y1\], \[x2, y2\]\],/.test(csrc));
}
{
    // 07.12.2026: lichess renamed the wide layout's move list (r7lv > dv2x > aux8). With no known selector the
    // structural fallback needs 6 moves, so plies 1-5 had no list: Autoplay's 1.e4 read as not registered, the
    // scrape lost the side to move, and 15 s games flagged after one move, 4 of 4. Markup below is the live one.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = (tag, cls = '', text = '', kids = []) => {
        const e = {tagName: tag.toUpperCase(), textContent: text || kids.map(k => k.textContent).join(''), children: kids, parentElement: null,
                   classList: {contains: (c) => cls.split(' ').includes(c)},
                   querySelector: (sel) => sel === 'button' ? (function find(n) { for (const k of n.children) { if (k.tagName === 'BUTTON') return k; const f = find(k); if (f) return f; } return null; })(e) : null};
        for (const k of kids) k.parentElement = e;
        return e;
    };
    const page = (moves, {extra = null, list: hasList = true, appCls = 'round__app variant-standard'} = {}) => {
        const btn = el('button', 'fbt repeatable');
        const bar = el('maxn', '', '', [el('div', 'noop'), btn, el('button', 'fbt board-menu-toggle-btn')]);
        const list = el('dv2x', '', '', moves.length ? [el('ukxz', '', '1'), ...moves.map(m => el('aux8', '', m))] : []);
        const box = el('r7lv', '', '', [bar, ...(hasList ? [list] : []), ...(extra ? [extra] : [])]);
        const app = el('div', appCls, '', [el('div', 'round__app__board main-board'), box, el('div', 'rclock rclock-bottom')]);
        return {btn, list, app};
    };
    const load = (pg) => {
        const c = vm.createContext({document: {querySelector: (sel) => sel === '.round__app button.fbt[data-ply]' ? pg?.btn || null : null}});
        vm.runInContext(declSrc(csrc, 'hasSanText') + '\n' + declSrc(csrc, 'getLichessMovesApp') + '\n' + declSrc(csrc, 'lichessMoveBoxList'), c);
        return vm.runInContext('getLichessMovesApp()', c);
    };
    const one = page(['e4']), none = page([]);
    const got = load(one);
    ok('lichess wide layout: the move list is found from move 1, by the box buttons, not the tag names',
       got === one.list && Array.from(got.children).filter(c => /[a-h][1-8]/.test(c.textContent)).length === 1, got && got.tagName);
    ok('...an empty list at move 0 is still the list, so a move made then counts as landed', load(none) === none.list);
    ok('...a page without the move box has no list (no guess)', load(null) === null);
    const status = () => el('div', 'status', '', [el('span', '', 'Sicilian Defense')]);
    const withExtra = page(['e4', 'c5'], {extra: status()});
    ok('...a move-less sibling beside the list is never taken for it', load(withExtra) === withExtra.list);
    ok('...a box with no list but another move-less child claims nothing, so the 6-move fallback still runs',
       load(page([], {list: false, extra: status()})) === null && load(page([], {list: true, extra: status()})) === null);
    ok('...buttons outside a .round__app child box are not the move box', load(page(['e4'], {appCls: 'main-wrap'})) === null);
}
// TITLE BAR LEVEL (3.1.342): every run in the floating panel's bar sat within 0.7 px of the bar's centre
// once measured live (rig titlebar.mjs, 08.12.2026); before it the status was 2.5 px high and the
// (I) hint 2.5 px low. The status must shed popup.css's #game-detection box, the buttons centre their hint.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const status = (cs.match(/barStatus\.style\.cssText = ([\s\S]*?);\n/) || [])[1] || '';
    ok('title bar: the moved status line resets the margin, height and line height popup.css gives #game-detection',
       /#game-detection \{[^}]*margin-top: 4px/.test(css) && /margin: 0/.test(status) && /height: auto/.test(status) && /11px\/16px/.test(status), status);
    ok('title bar: compact, minimize and close are inline flex boxes centring their glyph and hotkey hint',
       /const BAR_BTN = 'display: inline-flex; align-items: center;/.test(cs)
       && ['mephisto-overlay-compact', 'mephisto-overlay-min', 'mephisto-overlay-close'].every(c => new RegExp(`class="${c}"[^\\n]*\\n?[^\\n]*BAR_BTN`).test(cs)));
}
// ---- GRIP-FIT: the resize grip never drags the panel's bottom (and itself) out of the window ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // measured in the rig: uncapped, a 940px panel stood 1095px tall in a 950px window; capped, the grip stops at y 940
    // the width math moved into gripResizeW (VIS-PANELFRAME-6): the same caps, run rather than pinned
    const g = vm.createContext({POPUP_W: 568, window: {innerWidth: 1580}, panelViewH: () => 950});
    vm.runInContext(declSrc(cs, 'gripResizeW'), g);
    g.at = {fromX: 1000, fromY: 500, startW: 454, top: 100, right: null};
    const fitW = Math.floor((950 - 100 - 24) / 646 * 568);   // 726: where the bottom meets the window
    ok('GRIP-FIT: the width is also capped where the aspect-locked height meets the window bottom, 340 still the floor',
       vm.runInContext('gripResizeW(at, 1600, 500, 646)', g) === fitW && vm.runInContext('gripResizeW(at, 100, 500, 646)', g) === 340
       && /const w = gripResizeW\(resizeAt, e\.clientX, e\.clientY, frameH\);/.test(cs)
       && /wrap\.style\.height = `\$\{Math\.round\(24 \+ frameH \* scale\)\}px`;/.test(cs), vm.runInContext('gripResizeW(at, 1600, 500, 646)', g));
}
// ---- PANEL-IN-VIEW: the panel's bottom (and the resize grip) is kept inside the window ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = {window: {innerHeight: 950}, document: {documentElement: {clientHeight: 950}}};
    vm.runInNewContext(declSrc(cs, 'panelViewH') + '\n' + declSrc(cs, 'keepPanelInView') + '\nthis.keep = keepPanelInView;', c);
    const run = (top, height, pe = 'auto', vh = 950, client = vh) => {
        c.window.innerHeight = vh; c.document.documentElement.clientHeight = client;
        const wrap = {style: {top: `${top}px`}, getBoundingClientRect: () => ({top, height, bottom: top + height})};
        c.keep(wrap, {style: {pointerEvents: pe}});
        return wrap.style.top;
    };
    // the rig's case: a restored 775px panel (905 tall) at top 85 put the grip at y 980 of 950
    ok('PANEL-IN-VIEW: a panel past the bottom moves up, its size untouched', run(85, 905) === '45px', run(85, 905));
    ok('PANEL-IN-VIEW: a panel that fits stays put', run(20, 905) === '20px');
    ok('PANEL-IN-VIEW: a panel taller than the window goes to the top', run(100, 1200) === '0px');
    ok('PANEL-IN-VIEW: never during a drag, a grip resize or while minimized', run(85, 905, 'none') === '85px');
    ok('PANEL-IN-VIEW: a classic horizontal scrollbar is not window', run(30, 905, 'auto', 950, 935) === '30px');
    ok('PANEL-IN-VIEW: the bar drag stops at the bottom too, and the click-through restore re-checks',
       /const maxTop = Math\.max\(0, panelViewH\(\) - wrap\.getBoundingClientRect\(\)\.height\);\s*wrap\.style\.top = `\$\{Math\.min\(Math\.max\(0, startTop \+ e\.clientY - dragFromY\), maxTop\)\}px`;/.test(cs)
       && /if \(s\.frame\) keepPanelInView\(s\.wrap, s\.frame\);/.test(cs));
    ok('PANEL-IN-VIEW: runs once the real height is set, and on a window resize; readOverlayBox stays as it was',
       /wrap\.style\.height = `\$\{Math\.round\(24 \+ h \* scale\)\}px`;\s*keepPanelInView\(wrap, frame\);/.test(cs)
       && /const frame = wrap\.querySelector\('\.mephisto-panel-box'\);\s*if \(frame\) keepPanelInView\(wrap, frame\);/.test(cs)
       && /const top = Math\.min\(Math\.max\(box\.top, 0\), window\.innerHeight - 40\);\s*return \{left, top, width\};/.test(cs));
}
// ---- BADGE-SPOT: the minimized panel's restore badge keeps off the site's account menu and the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    try {
        const c = vm.createContext({window: {innerWidth: 1500, innerHeight: 950}, bb: null});
        vm.runInContext(declSrc(cs, 'RESTORE_BADGE_SIZE') + '\n' + declSrc(cs, 'restoreBadgeSpot') + '\nfunction clickableBoardBounds() { return bb; }', c);
        const spot = (bb) => { c.bb = bb; return vm.runInContext('restoreBadgeSpot()', c); };
        // rig 08.12.2026: at top 4 / right 4 the badge covered lichess's Preferences button
        ok('BADGE-SPOT: no board in the way, bottom-right', spot(null) === 'right: 12px; bottom: 12px;', spot(null));
        ok('BADGE-SPOT: a board reaching the bottom-right corner sends it bottom-left',
           spot({left: 700, right: 1500, top: 100, bottom: 950}) === 'left: 12px; bottom: 12px;');
        ok('BADGE-SPOT: a board across the whole bottom falls back to the top-right corner',
           spot({left: 0, right: 1500, top: 300, bottom: 950}) === 'top: 4px; right: 4px;');
        ok('BADGE-SPOT: a board in the middle leaves bottom-right', spot({left: 300, right: 1000, top: 60, bottom: 760}) === 'right: 12px; bottom: 12px;');
    } catch (e) { fails++; console.log('FAIL BADGE-SPOT threw: ' + (e && e.message || e)); }
    ok('BADGE-SPOT: minimizeOverlay places the badge there', /badge\.style\.cssText = `position: fixed; \$\{restoreBadgeSpot\(\)\} z-index/.test(cs));
}
// ---- CC-SETUP: a chess.com /analysis position set up for Black is Black to move (it was analysed for White) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    try {
        let now = 1e6, sent = 0, answer = null;
        const c = vm.createContext({Date: {now: () => now}, String, URL, location: {pathname: '/analysis'},
            chrome: {runtime: {lastError: undefined, sendMessage: (msg, cb) => { sent++; if (msg.ccStartFen) cb(answer); }}}});
        vm.runInContext(declSrc(cs, 'CC_SETUP_POLL_MS') + '\nvar cc_setup_turn = null, cc_setup_at = 0, cc_setup_asked = 0, cc_setup_path = \'\', cc_setup_seq = 0;\n' + declSrc(cs, 'ccSetupOnNavigate') + '\n' + declSrc(cs, 'chesscomSetupTurn'), c);
        const turn = () => vm.runInContext('chesscomSetupTurn()', c);
        answer = {fen: 'r3k2r/pp3ppp/2n1bn2/3pp3/3P4/2N1PN2/PP3PPP/R1BQ1RK1 b kq - 0 1'};
        ok('CC-SETUP: the page board\'s FEN header says Black, so the setup turn is Black', turn() === 'b', turn());
        answer = {fen: null}; now += 100;
        ok('...cached: no new ask inside the poll interval', turn() === 'b' && sent === 1, [turn(), sent]);
        now += 2000;
        ok('...a later read with no FEN header (a normal game) clears it', (turn(), turn()) === null && sent === 2, sent);
        answer = {error: 'not an analysis tab'}; vm.runInContext("cc_setup_turn = 'b'", c); now += 2000;
        ok('...an error answer keeps the last reading', turn() === 'b', turn());
        c.location.pathname = '/game/live/123';
        ok('...never asked outside /analysis, and the reading is forgotten there', turn() === null && sent === 3 && vm.runInContext('cc_setup_turn', c) === null, sent);
        c.location.pathname = '/analysis'; answer = {fen: null};
        ok('...so a hop back to /analysis asks again at once instead of reusing a stale Black', turn() === null && sent === 4, sent);
        answer = {fen: '8/8/8/8/8/8/4k3/4K3 b - - 0 1'}; now += 2000; turn();
        let held = null;
        c.chrome.runtime.sendMessage = (msg, cb) => { sent++; held = cb; };
        c.location.pathname = '/analysis/game/live/9';
        ok('...a hop to another /analysis board forgets the old Black at once', vm.runInContext('cc_setup_turn', c) === 'b' && turn() === null && sent === 6, sent);
        held({fen: null}); now += 2000; turn(); const askedFor = held;
        c.location.pathname = '/analysis/game/live/10'; turn();
        askedFor({fen: '8/8/8/8/8/8/4k3/4K3 b - - 0 1'});
        ok('...a reply for the board we left does not land on the new one', turn() === null, vm.runInContext('cc_setup_turn', c));
        held({fen: null}); now += 2000; turn();
        const s0 = sent, hung = held; now += 2000; turn();
        ok('...an ask that never answers blocks new asks only until CC_SETUP_ASK_MS', sent === s0 && (now += 5000, turn(), sent === s0 + 1), [s0, sent]);
        const s1 = sent;
        hung({fen: '8/8/8/8/8/8/4k3/4K3 b - - 0 1'});
        ok('...and the timed-out ask, answering late, does not reopen the asks', (now += 1600, turn(), sent === s1), [s1, sent]);
        ok('...nor does its late answer count', turn() === null, vm.runInContext('cc_setup_turn', c));
        held({fen: '8/8/8/8/8/8/4k3/4K3 b - - 0 1'}); now += 2000; turn(); const fromA = held;
        const nav = (url) => vm.runInContext('ccSetupOnNavigate', c)({destination: {url: 'https://www.chess.com' + url}});
        nav('/play/computer'); c.location.pathname = '/play/computer';
        nav('/analysis/game/live/10'); c.location.pathname = '/analysis/game/live/10';
        ok('...a hop away and back with no read on the page between forgets the old Black (navigate hook)', turn() === null, vm.runInContext('cc_setup_turn', c));
        fromA({fen: '8/8/8/8/8/8/4k3/4K3 b - - 0 1'});
        ok('...and the reply asked before that hop is dropped although the path is the same again', turn() === null, vm.runInContext('cc_setup_turn', c));
        held({fen: null}); const s2 = sent; nav('/analysis/game/live/10?tab=review'); now += 100;
        ok('...a navigate that keeps the path (a query change) keeps the reading and asks nothing new', (turn(), sent === s2), [s2, sent]);
    } catch (e) { fails++; console.log('FAIL CC-SETUP checks threw: ' + (e && e.stack || e)); }
    const fn = declSrc(cs, 'turnFromContext');
    ok('...the move-list parity starts from it too, ahead of the URL ?fen= (the page may have been set up since)', /firstTurn = chesscomSetupTurn\(\) \|\| chesscomUrlFenTurn\(\) \|\| 'w';/.test(fn));
    ok('...the navigate hook is registered', /self\.navigation\?\.addEventListener\('navigate', ccSetupOnNavigate\)/.test(cs));
    ok('...the worker reads the header on chess.com /analysis tabs only, in the MAIN world',
       /if \(msg\.ccStartFen\) \{[^]{0,200}chess\\\.com\\\/analysis\(/.test(bg) && /msg\.ccStartFen[^]{0,700}world: 'MAIN'[^]{0,250}getHeaders\?\.\(\)\?\.FEN/.test(bg));
}

// Issue 3: chess.com's coordinate options, as its board renders them (shared.eager bundle, read
// 15.12.2026): Inside draws `coordinate-light`/`-dark` rank then file labels, the first light one the
// top rank ('1' flipped, '8' not); "Each square" labels every square ('h1' first when flipped, 'a8'
// not); Outside draws `coordinate-grey` only. An exact '1' test read every Each-square board as White.
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const each = (flipped) => {
        const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ranks = ['1', '2', '3', '4', '5', '6', '7', '8'];
        const r = flipped ? [...files].reverse() : files, i = flipped ? ranks : [...ranks].reverse();
        return i.flatMap((rk, t) => r.map((f, c) => ({cls: (t + c) % 2 === 0 ? 'coordinate-light' : 'coordinate-dark', text: f + rk})));
    };
    const inside = (flipped) => (flipped ? ['1', '2', '3', '4', '5', '6', '7', '8'] : ['8', '7', '6', '5', '4', '3', '2', '1'])
        .map((t, k) => ({cls: k % 2 === 0 ? 'coordinate-light' : 'coordinate-dark', text: t}));
    const outside = (flipped) => inside(flipped).map(x => ({...x, cls: 'coordinate-grey'}));
    const run = (labels, flipped) => {
        const els = labels.map(l => ({textContent: l.text, innerHTML: l.text, cls: l.cls}));
        const c = vm.createContext({site: 'chesscom', is4PC: () => false, isChesscomVariants: () => false,
            getBoard: () => ({flipped}), boardShowsBlack: (b) => !!b?.flipped,
            document: {querySelector: (sel) => els.find(e => '.' + e.cls === sel) || null}});
        vm.runInContext(declSrc(s, 'getOrientation'), c);
        return vm.runInContext('getOrientation()', c);
    };
    for (const [name, mk] of [['Inside', inside], ['Each square', each], ['Outside', outside], ['None', () => []]]) {
        ok(`ISSUE-3: chess.com ${name} coordinates read a Black board as Black`, run(mk(true), true) === 'black', run(mk(true), true));
        ok(`ISSUE-3: chess.com ${name} coordinates read a White board as White`, run(mk(false), false) === 'white', run(mk(false), false));
    }
}

// Audit 3.1.343 POPUP2-VIS-4: the explorer's one-line status grows the panel by BOOK_NOTE_H, the book by
// BOOK_H, and popup.css sizes the body to the same totals. Runs the REAL panelH and setPanelBook.
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const c = vm.createContext({resizePanelBox: () => {}});
    vm.runInContext(['COMPACT_H', 'panelCompact', 'BOOK_H', 'BOOK_NOTE_H', 'panelBook', 'panelH', 'POPUP_H', 'setPanelBook'].map(n => declSrc(s, n)).join('\n')
        + '\nvar H = (m) => { setPanelBook(m); return panelH(); };', c);
    const h = (m) => vm.runInContext(`H(${JSON.stringify(m)})`, c);
    const P = vm.runInContext('POPUP_H', c), B = vm.runInContext('BOOK_H', c), N = vm.runInContext('BOOK_NOTE_H', c);
    ok('POPUP2-VIS-4 (3.1.343): the one-line status adds one row (27px), not the 132px book block', h('note') === P + N && N === 27 && h('book') === P + B, [h('note'), h('book')]);
    ok('POPUP2-VIS-4 (3.1.343): a bare true is still the book block, false nothing', h(true) === P + B && h(false) === P, [h(true), h(false)]);
    const cssH = (sel) => Number((css.match(new RegExp(sel.replace(/[.:()]/g, '\\$&') + '\\s*\\{\\s*(?:min-)?height:\\s*(\\d+)px')) || [])[1]);
    ok('POPUP2-VIS-4 (3.1.343): popup.css body heights match POPUP_H + BOOK_H and + BOOK_NOTE_H',
       cssH('body.mephisto-book:not(.mephisto-compact)') === P + B && cssH('body.mephisto-book-note:not(.mephisto-compact)') === P + N,
       [cssH('body.mephisto-book:not(.mephisto-compact)'), cssH('body.mephisto-book-note:not(.mephisto-compact)')]);
    } catch (e) { fails++; console.log('FAIL POPUP2-VIS-4 (3.1.343) threw: ' + (e && e.message || e)); }
}

// Audit 3.1.343 POPUP2-VIS-5: the book box gained a 14px W/D/L header, so BOOK_H is its 6px top margin plus
// popup.css #book-lines max-height (name + header + 5 moves), or the panel cuts the 5th move.
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const B = vm.runInContext(declSrc(s, 'BOOK_H') + '\nBOOK_H', vm.createContext({}));
    const max = Number((css.match(/\n#book-lines \{[^}]*?max-height:\s*(\d+)px/) || [])[1]);
    ok('POPUP2-VIS-5 (3.1.343): BOOK_H = 6px margin + #book-lines max-height = 6 + 21 + 14 + 5 x 21', B === 6 + max && max === 21 + 14 + 5 * 21, [B, max]);
    } catch (e) { fails++; console.log('FAIL POPUP2-VIS-5 (3.1.343) threw: ' + (e && e.message || e)); }
}
// ---- audit 3.1.343 VIS-PANELBOARD-8: the page overlay's rank digit was white on every badge ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const p = panelSource();
    const c = vm.createContext({});
    vm.runInContext(`${declSrc(s, 'hintBadgeInk')}\n${['LINE_COLORS', 'PV_WALK_COLOR', 'contrast_hex', 'arrow_badge_ink'].map(n => declSrc(p, n)).join('\n')}`, c);
    const cols = vm.runInContext('[...LINE_COLORS, PV_WALK_COLOR]', c);
    const got = cols.map(col => vm.runInContext(`hintBadgeInk('${col}')`, c));
    const want = cols.map(col => vm.runInContext(`arrow_badge_ink('${col}')`, c));
    ok('VIS-PANELBOARD-8: the page overlay picks the same digit colour as the panel board', JSON.stringify(got) === JSON.stringify(want), {got, want});
    ok('VIS-PANELBOARD-8: ...dark on amber and green, white on blue', got[2] === '#000' && got[1] === '#000' && got[0] === '#fff', got);
    const hint = declSrc(s, 'hintItemSvg');
    ok('VIS-PANELBOARD-8: ...and drawHintArrows draws the digit in it (hintItemSvg)',
       /ink = hintBadgeInk\(color\)/.test(hint) && /font-weight="700" fill="\$\{ink\}"[\s\S]{0,80}\$\{arrow\.rank\}/.test(hint));
}
// ---- audit 3.1.343 VIS-PANELBOARD-4 / SHOT-LIVE-12 / VIS-CSS-24: the page overlay drew a label on its own shaft ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({out: null});
    // a 400 px board, White at the bottom: a1 is (25, 375), h8 (375, 25)
    vm.runInContext(`${declSrc(s, 'UCI_RE')}
        ${declSrc(s, 'DROP_RE')}
        ${declSrc(s, 'HINT_LABEL_Y')} var hintLabelRows = {}, userArrowItems = [];
        let lastHintKey = null, fourPCHintLogKey = null; const HINT_OVERLAY_ID = 'h';
        function is4PC() { return false; } function clickableBoardBounds() { return null; } function getOrientation() { return 'white'; }
        function overlayEl() { return null; } function clearHintArrow() {} function bgLogAlways() {} function arrowAlpha() { return 0.6; }
        function boardGeometry() { return {bounds: {left: 0, top: 0, width: 400, height: 400}, square: 50,
            squareCenter: (q) => [(q.charCodeAt(0) - 97) * 50 + 25, (8 - Number(q[1])) * 50 + 25]}; }
        function boardSvg() { return {set innerHTML(v) { out = v; }}; } function getOverlayRoot() { return {appendChild() {}}; }
        ${declSrc(s, 'hintBadgeInk')}
        ${['SQ4', 'hintArrowItems', 'stackHintMarks', 'hintItemSvg', 'drawHintArrows'].map(n => declSrc(s, n)).join('\n')}`, c);
    const draw = (move, label) => { vm.runInContext(`lastHintKey = null; drawHintArrows([{move: '${move}', width: 0.25, color: '#0a5bd3', rank: 1, label: '${label}'}])`, c); return c.out; };
    const ty = (h, txt) => Number(new RegExp(`<text[^>]*y="([-\\d.]+)"[^>]*>${txt.replace(/[+.]/g, '\\$&')}<`).exec(h)?.[1]);
    const up = draw('e2e4', '70%');
    // e4's centre is y 225; the e2-e4 shaft fills the column below it
    ok('VIS-PANELBOARD-4: on the page, e2-e4 puts "70%" above the head, clear of its shaft, and the badge below',
       ty(up, '70%') < 225 - 50 * 0.25 && ty(up, '1') > 225, up);
    ok('VIS-PANELBOARD-4: ...as a pill in the arrow colour with readable text',
       /<rect[^>]*fill="#0a5bd3"[^>]*\/><text[^>]*fill="#fff"[^>]*>70%</.test(up), up);
    const down = draw('e7e5', '+0.2');
    ok('VIS-PANELBOARD-4: ...and e7-e5 keeps the label below and the badge above', ty(down, '+0.2') > 175 && ty(down, '1') < 175, down);
}

// SHOT-LIVE-11: compact was a fixed 280px box, and with no engine lines both columns ended about 150px
// above its button row (rig: left column 91px, pinned quick settings 134px). It now fits the taller
// column, the absolute notice and button row included, between a 150px floor and the 280px ceiling,
// and it only grows while compact stays on, so a per-move line count cannot bounce the button row.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
        const S = 0.8, TOP = 100;   // the panel's scale, and the body's top on screen
        const el = (id, {end = 0, h = 20, pos = 'static', bottom = 'auto', hidden = false} = {}) =>
            ({id, hidden, pos, bottom, offsetHeight: h, getBoundingClientRect: () => ({bottom: TOP + end * S})});
        const make = ({left = 91, notice = 0, pinned = 134} = {}) => {
            const kids = {
                config: el('config', {h: 28, pos: 'absolute', bottom: '5px'}),
                calibrate: el('calibrate-notice', {h: notice || 30, pos: 'absolute', bottom: '58px', hidden: !notice}),
                qs: el('quick-settings', {h: 280, pos: 'absolute'}),
                board: el('board-area', {h: 0, end: 0}),
                moves: el('moves', {end: 40}),
                evaluation: el('evaluation', {end: left}),
                wdl: el('wdl', {end: 0, h: 0}),
            };
            const pin = el('pinned', {end: pinned, h: 120});
            const body = {scrollTop: 0, children: Object.values(kids), getBoundingClientRect: () => ({top: TOP}),
                querySelector: (s) => s === '#config' ? kids.config : s === '#calibrate-notice' ? kids.calibrate
                    : s === '#quick-settings .qs-pinned' ? pin : null};
            return {offsetHeight: 280, getBoundingClientRect: () => ({height: 280 * S}),
                    querySelector: (s) => s === '#mephisto-panel-body' ? body : null, style: {}};
        };
        const c = vm.createContext({getComputedStyle: (e) => ({position: e.pos, bottom: e.bottom}), POPUP_W: 568,
            keepPanelInView: () => {}, panelContentH: () => 0, panelH: () => 280, PANEL_OVERLAY_ID: 'x', window: {innerHeight: 1000, innerWidth: 1600},
            document: {documentElement: {clientHeight: 1000}}});   // panelViewH: the width-to-fit rule (CONTENT1-RARE-1)
        vm.runInContext(['COMPACT_H', 'COMPACT_MIN_H', 'compactContentH', 'compactFitH', 'panelCompact', 'panelTargetH', 'resizePanelBox', 'panelViewH', 'setPanelCompact']
            .map(n => declSrc(cs, n)).join('\n') + '\nthis.fitH = () => compactFitH;', c);
        const fit = (o) => c.compactContentH(make(o));
        ok('SHOT-LIVE-11: no lines, no notice: the floor (150), not the fixed 280', fit({}) === 150, fit({}));
        ok('...a notice above the button row is room the box keeps (91 + 6 + 30 + 58)', fit({notice: 30}) === 185, fit({notice: 30}));
        ok('...three lines fit their column (171 + 6 + 28 + 5)', fit({left: 171}) === 210, fit({left: 171}));
        ok('...the pinned quick settings set the height when they are the taller column', fit({left: 60, pinned: 170}) === 178, fit({left: 60, pinned: 170}));
        ok('...and 280 stays the ceiling', fit({left: 400}) === 280, fit({left: 400}));
        let frame = make({left: 171});
        const wrap = {offsetWidth: 568 * S, style: {}, querySelector: () => frame};
        c.overlayEl = () => wrap;
        c.setPanelCompact(true);
        ok('...the box takes the fitted height', frame.style.height === '210px', frame.style.height);
        frame = make({left: 60});
        c.resizePanelBox();
        ok('...and keeps it when the next move shows fewer lines (grow-only while compact is on)', frame.style.height === '210px', frame.style.height);
        c.setPanelCompact(false); c.setPanelCompact(true);
        ok('...until compact is switched again', frame.style.height === '150px', frame.style.height);
        ok('...the content watcher wants the fitted height in compact, not panelH()\'s 280 (one helper, panelTargetH, since CONTENT1-RARE-11)',
           /panelTargetH\(wrap, f\)/.test(declSrc(cs, 'watchPanelContent'))
           && /if \(panelCompact\) return Math\.max\(compactFitH, compactContentH\(frame\)\)/.test(declSrc(cs, 'panelTargetH')));
    } catch (e) { fails++; console.log('FAIL SHOT-LIVE-11 threw: ' + (e && e.stack || e)); }
}

{
    // SHOT-LIVE-18: the title bar's compact / minimize / close controls and the restore badge were spans and
    // a div with click handlers only: Tab never reached them, so a keyboard user could close, minimize or
    // restore the panel only by hotkey. They are buttons to the keyboard and to screen readers now.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
        const c = vm.createContext({});
        vm.runInContext(declSrc(cs, 'keyboardPressable'), c);
        const mkEl = () => {
            const el = {attrs: {}, tabIndex: -1, clicks: 0, handlers: {},
                setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { this.handlers[t] = f; }, click() { this.clicks++; }};
            return el;
        };
        const press = (el, key) => { const e = {key, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }};
                                     el.handlers.keydown?.(e); return e; };
        const el = mkEl(); c.keyboardPressable(el);
        ok('SHOT-LIVE-18: a pressable control is a button with a tab stop', el.attrs.role === 'button' && el.tabIndex === 0, [el.attrs, el.tabIndex]);
        const enter = press(el, 'Enter'), space = press(el, ' ');
        ok('...Enter and Space press it, and the key does not reach the site (Space would scroll it)',
           el.clicks === 2 && enter.prevented && enter.stopped && space.prevented && space.stopped, [el.clicks, enter, space]);
        const other = press(el, 'a');
        ok('...any other key passes through untouched (the hotkeys still work there)', el.clicks === 2 && !other.prevented && !other.stopped, other);
        const tog = declSrc(cs, 'toggleOverlay');
        ok('...applied to all three title-bar controls', /querySelectorAll\('\.mephisto-overlay-compact, \.mephisto-overlay-min, \.mephisto-overlay-close'\)\)\s*keyboardPressable\(el\)/.test(tog));
        ok('...and to the restore badge', /keyboardPressable\(badge\)/.test(declSrc(cs, 'minimizeOverlay')));
    } catch (e) { fails++; console.log('FAIL SHOT-LIVE-18 threw: ' + (e && e.stack || e)); }
}

{
    // VIS-PANELBOARD-6: the drag ghost was sized from host.clientWidth / 8, which ignores the in-page frame's
    // transform: scale(), so at the default 0.8 scale a 43 px piece followed the pointer over 34 px squares.
    // In the toolbar popup the inherited zoom 0.7 also scaled the ghost's left/top, so it trailed the pointer.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
        const run = (zoom) => {
            const made = [];
            const el = (tag) => { const e = {tag, style: {}, classList: [], children: [], on: {}, className: '', currentCSSZoom: zoom,
                appendChild(c) { this.children.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; }, remove() { this.gone = true; },
                get offsetWidth() { return parseFloat(this.style.width) || 0; }}; made.push(e); return e; };
            const host = el('div'); host.clientWidth = 344;   // layout width; on screen it is 344 * 0.8
            Object.defineProperty(host, 'innerHTML', {set() { host.children = []; }});
            const win = {};
            const c = vm.createContext({Math, requestAnimationFrame() {}, window: {addEventListener: (t, f) => { win[t] = f; }, removeEventListener() {}},
                document: {createElement: el, body: el('body'), elementFromPoint: () => null}});
            c.self = c;
            vm.runInContext(pb, c);
            c.MephistoBoard(host, {position: 'start', onMove: () => true});
            const e2 = host.children[0].children[6].children[4];
            const onScreen = 344 * 0.8 / 8;   // the pressed square's rect: 34.4 px
            e2.on.pointerdown({button: 0, clientX: 100, clientY: 100, pointerId: 1, isPrimary: true, preventDefault() {},
                currentTarget: {getBoundingClientRect: () => ({width: onScreen})}});
            win.pointermove({clientX: 140, clientY: 60, pointerId: 1});
            const ghost = made.find(e => e.tag === 'img' && /position:fixed/.test(e.style.cssText || ''));
            const out = ghost && {w: ghost.style.width, zoom: ghost.style.zoom, left: ghost.style.left, top: ghost.style.top};
            win.pointerup({clientX: 140, clientY: 60, pointerId: 1});
            return out;
        };
        const inPage = run(1);
        ok('VIS-PANELBOARD-6: in-page the ghost is the pressed square\'s on-screen size, not the unscaled layout size',
           inPage && inPage.w === '34.4px' && !inPage.zoom, inPage);
        ok('...and centred on the pointer', inPage && inPage.left === (140 - 34.4 / 2) + 'px' && inPage.top === (60 - 34.4 / 2) + 'px', inPage);
        const popup = run(0.7);
        ok('...in the zoomed toolbar popup the ghost undoes the inherited zoom, so its px are the screen\'s',
           popup && Math.abs(parseFloat(popup.zoom) - 1 / 0.7) < 1e-9 && popup.w === '34.4px', popup);
    } catch (e) { fails++; console.log('FAIL VIS-PANELBOARD-6 threw: ' + (e && e.stack || e)); }
}

// ==== STORES-RARE-1: hotkeys fire by physical key while a non-Latin layout is active ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the REAL config-store.js and the REAL keydown listener
    const c = {console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({}), set() {}, remove() {}}, onChanged: {addListener() {}}}}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
    const C = c.MephistoConfig;
    const ls = cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;");
    const le = cs.indexOf('\n}, true);', ls) + 10;
    let handler = null, calls = [];
    Object.assign(c, {overlayHost: {}, overlayRoot: {activeElement: null}, MephistoPanel: {isBooted: () => true, hotkey: (x) => { calls.push(x); return true; }},
        document: {addEventListener: (t, f) => { if (t === 'keydown') handler = f; }}});
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + (cs.slice(ls, le).includes('const hotkeyHeld') ? '' : 'var hotkeyHeld = new Set();\n') + cs.slice(ls, le), c);   // the held-key set sits above the listener
    const press = (key, code, extra = {}) => { calls = [];
        handler({key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, target: {tagName: 'BODY'}, preventDefault() {}, stopPropagation() {}, ...extra});
        return calls.join(','); };
    ok('STORES-RARE-1: on ЙЦУКЕН the A key (\'ф\') toggles Autoplay', press('ф', 'KeyA') === 'autoplay', press('ф', 'KeyA'));
    ok('STORES-RARE-1: ...and the X key (\'ч\') is Panic', press('ч', 'KeyX') === 'panic', press('ч', 'KeyX'));
    ok('STORES-RARE-1: ...as is a Greek layout\'s E key (\'ε\') the Eval Bar', press('ε', 'KeyE') === 'eval_bar', press('ε', 'KeyE'));
    ok('STORES-RARE-1: a Latin layout still goes by the letter: QWERTZ Z (code KeyY) is Puzzle Mode, not Eval History',
       press('z', 'KeyY') === 'puzzle_mode', press('z', 'KeyY'));
    ok('STORES-RARE-1: the recorder stores the layout-free letter, Shift kept',
       C.hotkeyString({key: 'Ф', code: 'KeyA', shiftKey: true}) === 'Shift+a', C.hotkeyString({key: 'Ф', code: 'KeyA', shiftKey: true}));
    ok('STORES-RARE-1: a Latin non-ASCII letter (German ä, code Quote) is kept as typed',
       C.hotkeyString({key: 'ä', code: 'Quote'}) === 'ä');
    C.set('hotkeys', JSON.stringify({autoplay: 'ф'}));
    ok('STORES-RARE-1: a binding recorded as \'ф\' before the fix still fires', press('ф', 'KeyA') === 'autoplay', press('ф', 'KeyA'));
}
// ---- TRICKY-STRIP: the Live Stats strip names Tricky moves from the real classifier tables, in its colour, unpluralised ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const box = {style: {}, innerHTML: ''};
    const c = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
        window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
        document: {createElement: () => box}});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats'), c);
    const side = (counts) => ({moves: 10, accuracy: 80, best: 8, inaccuracy: 0, mistake: 0, blunder: 0, counts});
    c.drawLiveStats({plies: 20, white: side({tricky: 2, good: 5}), black: side({tricky: 1, blunder: 1})}, {left: 0, top: 0, width: 400, height: 400});
    const text = box.innerHTML.replace(/<[^>]+>/g, '');
    ok('TRICKY-STRIP: "2 tricky" (no "trickys"), after the errors, in the strip\'s lighter #9585f6 (VIS-OVERLAYS-11: #7a66f4 was 3.71:1)',
       text === 'White 80% · 2 trickyBlack 80% · 1 blunder · 1 tricky' && /color:#9585f6">2 tricky</.test(box.innerHTML), text);
}

// ---- audit 3.1.343 CONTENT1-RARE-15: two tabs on one site keep each other's custom starts ----
// Each tab writes its whole start list back from a copy loaded once; a copy from before the other
// tab's start dropped that start (a chess.com 960 game then replayed from the standard start).
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const lru = fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8');
    const from = s.indexOf('function mergeStoredStarts(');
    const merge = from < 0 ? '' : s.slice(from, s.indexOf('/* extension context not ready */ }', from) + 36);
    const body = lru + ';\nlet startPosCache;\n' + ['SITE_KEYS', 'SITE_LEGACY', 'siteValues', 'loadSiteValues', 'saveSiteValue', 'DEFAULT_POSITION'].map(n => declSrc(s, n)).join('\n')
        + '\n' + merge + '\n' + s.slice(s.indexOf('function loadStartPosCache()'), s.indexOf('\n}\n', s.indexOf('function writeStartPos(')) + 3);
    const KEY = 'site.cache.www.chess.com';
    let store = {}, queue = [], writes = 0;
    const listeners = [];
    const storage = {local: {get: async (keys) => Object.fromEntries([].concat(keys).filter(k => k in store).map(k => [k, JSON.parse(JSON.stringify(store[k]))])),
        set: async (o) => { writes++; for (const k in o) { store[k] = JSON.parse(JSON.stringify(o[k])); queue.push({[k]: {newValue: JSON.parse(JSON.stringify(o[k]))}}); } }},
        onChanged: {addListener: (f) => listeners.push(f)}};
    const deliver = () => { let n = 0; while (queue.length && n < 100) { const ch = queue.shift(); listeners.forEach(f => f(ch, 'local')); n++; } return n; };
    const tab = async (path) => {
        const c = vm.createContext({Date, JSON, Object, Number, String, Set, Map, console, site: 'chesscom',
            location: {hostname: 'www.chess.com', pathname: path, search: '', href: 'https://www.chess.com' + path},
            localStorage: {getItem: () => null, removeItem() {}}, chrome: {storage}, isChesscomVariants: () => false});
        vm.runInContext(body, c);
        await vm.runInContext('loadSiteValues()', c);
        vm.runInContext('startPosCache = loadStartPosCache()', c);
        return {file: (k, ts) => vm.runInContext(`writeStartPos(${JSON.stringify(k)}, {position: 'P-${k}', timestamp: ${ts}})`, c),
                read: (k) => vm.runInContext(`readStartPos(${JSON.stringify(k)})?.position`, c)};
    };
    (async () => {
        const a = await tab('/game/live/1'), b = await tab('/game/live/2');
        a.file('/game/live/1', 100); await 0; deliver();
        b.file('/game/live/2', 200); await 0; deliver();
        const keys = () => (store[KEY] || []).map(e => e.key).sort().join();
        ok('CONTENT1-RARE-15: a tab whose copy predates the other tab\'s start keeps it on its own write',
           keys() === '/game/live/1,/game/live/2', store[KEY]);
        // both write before either hears the other: the merge writes the lost start back
        a.file('/game/live/3', 300); b.file('/game/live/4', 400); await 0;
        const rounds = deliver();
        await 0; deliver(); await 0; deliver();
        ok('CONTENT1-RARE-15: two writes at the same moment both survive, and the tabs stop writing',
           keys() === '/game/live/1,/game/live/2,/game/live/3,/game/live/4' && queue.length === 0 && rounds < 20, {stored: store[KEY], rounds});
        const c = await tab('/game/live/1');
        ok('CONTENT1-RARE-15: a reload of the first tab still finds its start', c.read('/game/live/1') === 'P-/game/live/1' && a.read('/game/live/4') === 'P-/game/live/4');
        for (let i = 0; i < 12; i++) { a.file('/g/' + i, 1000 + i); await 0; deliver(); }
        ok('CONTENT1-RARE-15: the list still keeps only the 10 newest', (store[KEY] || []).length === 10 && !keys().includes('/game/live/1'), store[KEY]);
    })().catch(e => ok('CONTENT1-RARE-15 ran', false, String(e && e.stack || e)));
}

// ---- audit 3.1.343 CONTENT1-RARE-6: the default letter hotkeys work on a non-Latin keyboard layout ----
// A Cyrillic layout types 'ф' on the A key: no Latin binding ever equalled it, so Autoplay and Panic
// did nothing while that layout was on. Real config-store.js and the real listener.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const area = {};
    const sc = vm.createContext({console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({...area}), set: (o) => { Object.assign(area, o); }, remove: (k) => { delete area[k]; }},
                           onChanged: {addListener() {}}}}});
    sc.self = sc; sc.globalThis = sc;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), sc);
    const C = sc.MephistoConfig;
    await C.ready;
    // from the held-key set the listener shares with its keyup partner
    const ls = cs.lastIndexOf('const hotkeyHeld = new Set();', cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;"));
    const le = cs.indexOf('\n}, true);', ls) + 10;
    let handler = null, calls = [];
    const h = vm.createContext({overlayHost: {tagName: 'DIV'}, overlayRoot: {activeElement: null}, MephistoConfig: C,
        MephistoPanel: {isBooted: () => true, hotkey: (x) => { calls.push(x); return true; }},
        document: {addEventListener: (t, f) => { if (t === 'keydown') handler = f; }}});
    h.self = h;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + (cs.slice(ls, le).includes('const hotkeyHeld') ? '' : 'var hotkeyHeld = new Set();\n') + cs.slice(ls, le), h);   // the held-key set sits above the listener
    const press = (key, code, mods = {}) => { calls = []; let swallowed = false;
        handler({key, code, target: {tagName: 'BODY'}, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods,
                 preventDefault() { swallowed = true; }, stopPropagation() {}});
        return calls.join(',') + (swallowed ? '!' : ''); };
    const got = [press('ф', 'KeyA'), press('ч', 'KeyX'), press('α', 'KeyA'), press('ש', 'KeyA'), press('Ф', 'KeyA', {shiftKey: true})];
    ok('CONTENT1-RARE-6: Cyrillic, Greek and Hebrew layouts fire the Latin-letter defaults (A Autoplay, X Panic) and swallow the key',
       got.join(' ') === 'autoplay! panic! autoplay! autoplay! ', got);
    ok('CONTENT1-RARE-6: a Latin layout is unchanged (AZERTY\'s a on the Q key is a, a digit row letter is not mapped)',
       press('a', 'KeyQ') === 'autoplay!' && press('q', 'KeyA') === '' && press('é', 'Digit2') === '' && press('ı', 'KeyI') === '');
    C.set('hotkeys', JSON.stringify({panic: 'ф'}));
    ok('CONTENT1-RARE-6: a key bound while the Cyrillic layout was on still wins over the Latin letter',
       press('ф', 'KeyA') === 'panic!', press('ф', 'KeyA'));
})().catch(e => { fails++; console.log('FAIL CONTENT1-RARE-6 checks threw: ' + (e && e.stack || e)); });

// ---- audit 3.1.343 CONTENT1-RARE-12: a config push during a move keeps that move's paced timing ----
// The automove writes its clock-paced timing into config; a push landing mid-move replaced config with
// the raw settings, so the clicks still to come used the full Move Time. Real pushConfig branch.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the branch hands the message to adoptPanelConfig: the real function, called the same way
    const pushBody = /\} else if \(response\.pushConfig\) \{\n\s*adoptPanelConfig\(response\);\n\s*\} else if/.test(s)
        ? declSrc(s, 'adoptPanelConfig') + '\nadoptPanelConfig(response);' : 'throw new Error("pushConfig branch changed");';
    const timing = (s.match(/^\s*moveTiming = response\.timing \|\| null;\n\s*if \(moveTiming\) Object\.assign\(config, moveTiming\);$/m) || [''])[0];
    const c = vm.createContext({});
    vm.runInContext(`var config = null, moving = false, moveTiming = null, lastPushKey = null, lastDisplayKey = null, deferredWhileHidden = false, resumePush = false;
        function applyHideOpponent() {} function syncUserArrowWatch() {} function maybeCheckStreamer() {}
        function startPositionObserver() {} function schedulePush() {}
        function push(cfg) { const response = {pushConfig: true, config: cfg}; ${pushBody} }
        function automove(t) { const response = {automove: true, timing: t}; ${timing} moving = true; }`, c);
    const RAW = {move_time: 1000, move_variance: 1000, think_time: 3000, think_variance: 3000};
    vm.runInContext('push', c)({...RAW});
    vm.runInContext('automove', c)({move_time: 150, move_variance: 0, think_time: 400, think_variance: 0});
    vm.runInContext('push', c)({...RAW, autoplay: true});   // a quick setting flipped mid-move
    const mid = JSON.parse(JSON.stringify(vm.runInContext('config', c)));
    ok('CONTENT1-RARE-12: a push mid-move keeps the move\'s paced timing and still takes the new setting',
       !!timing && mid.move_time === 150 && mid.move_variance === 0 && mid.think_time === 400 && mid.autoplay === true, mid);
    ok('CONTENT1-RARE-12: ...and the Move Time setting (the drag gate) is still the raw one', mid.move_time_setting === 1000, mid);
    vm.runInContext('moving = false', c);
    vm.runInContext('push', c)({...RAW});
    ok('CONTENT1-RARE-12: a push between moves takes the settings as they are', vm.runInContext('config.move_time', c) === 1000);
}

// ---- audit 3.1.343 CONTENT1-RARE-4: a held hotkey acts once, not once per auto-repeat ----
// Each auto-repeat keydown ran the action again, so a held Autoplay key ended in a coin-flip state.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const kd = cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;");
    const ls = cs.lastIndexOf('const hotkeyHeld = new Set();', kd), le = cs.indexOf('\n}, true);', kd) + 10;
    const on = {}, calls = [];
    const h = vm.createContext({overlayHost: {tagName: 'DIV'}, overlayRoot: {activeElement: null},
        MephistoConfig: {hotkeyString: (e) => e.key, hotkeyTyped: (e) => e.key, hotkeys: () => ({autoplay: 'a', manual_play: ' '}), hotkeyMacros: () => []},
        // Space acts only in Manual Mode, which is off here: the panel declines it
        MephistoPanel: {isBooted: () => true, hotkey: (x) => { calls.push(x); return x !== 'manual_play'; }},
        document: {addEventListener: (t, f) => { on[t] = f; }}});
    h.self = h;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + (ls > 0 ? cs.slice(ls, le) : cs.slice(kd, le)), h);
    const ev = (type, key, code, repeat) => { let swallowed = false;
        on[type]({key, code, repeat, target: {tagName: 'BODY'}, preventDefault() { swallowed = true; }, stopPropagation() {}}); return swallowed; };
    const hold = (key, code, n) => { const s = [ev('keydown', key, code, false)]; for (let i = 0; i < n; i++) s.push(ev('keydown', key, code, true)); ev('keyup', key, code, false); return s; };
    calls.length = 0;
    const a = hold('a', 'KeyA', 15);
    ok('CONTENT1-RARE-4: holding A through 15 auto-repeats toggles Autoplay once', calls.join() === 'autoplay', calls);
    ok('CONTENT1-RARE-4: ...and every repeat stays swallowed like the first press', a.every(Boolean), a);
    calls.length = 0;
    const sp = hold(' ', 'Space', 5);
    ok('CONTENT1-RARE-4: a held Space the panel declined stays the page\'s (repeats not swallowed, not re-asked)',
       calls.join() === 'manual_play' && sp.every(x => !x), {calls, sp});
    calls.length = 0;
    hold('a', 'KeyA', 0); hold('a', 'KeyA', 0);
    ok('CONTENT1-RARE-4: two separate taps still act twice', calls.join() === 'autoplay,autoplay', calls);
}

// ---- audit 3.1.343 CONTENT1-RARE-5: typing in a page's shadow-DOM text box runs no hotkeys ----
// A keydown from inside a page's open shadow root reaches the document retargeted to the host, so the
// box read as no text field: 'a' toggled Autoplay and 'x' panicked instead of typing.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const kd = cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;");
    const ls = cs.lastIndexOf('const hotkeyHeld = new Set();', kd), le = cs.indexOf('\n}, true);', kd) + 10;
    let handler = null, calls = [];
    const host = {tagName: 'DIV'}, hroot = {activeElement: null};
    const h = vm.createContext({overlayHost: host, overlayRoot: hroot,
        MephistoConfig: {hotkeyString: (e) => e.key, hotkeyTyped: (e) => e.key, hotkeys: () => ({autoplay: 'a', panic: 'x'}), hotkeyMacros: () => []},
        MephistoPanel: {isBooted: () => true, hotkey: (x) => { calls.push(x); return true; }},
        document: {addEventListener: (t, f) => { if (t === 'keydown') handler = f; }}});
    h.self = h;
    vm.runInContext(declSrc(cs, 'isTextEntry') + '\n' + (cs.slice(ls, le).includes('const hotkeyHeld') ? '' : 'var hotkeyHeld = new Set();\n') + cs.slice(ls, le), h);   // the held-key set sits above the listener
    const press = (key, target, path, focused) => { calls = []; hroot.activeElement = focused || null;
        handler({key, target, composedPath: () => path, preventDefault() {}, stopPropagation() {}}); return calls.join(','); };
    const wc = {tagName: 'FACEPLATE-SEARCH-INPUT'}, inner = {tagName: 'INPUT', type: 'search'};
    ok('CONTENT1-RARE-5: a letter typed in a web component\'s search box runs no hotkey',
       press('a', wc, [inner, {}, wc]) === '' && press('x', wc, [{tagName: 'DIV', isContentEditable: true}, wc]) === '');
    ok('CONTENT1-RARE-5: a key on the page itself, or on a web component that is no text box, still runs it',
       press('a', {tagName: 'BODY'}, [{tagName: 'BODY'}]) === 'autoplay' && press('x', wc, [{tagName: 'BUTTON'}, wc]) === 'panic');
    ok('CONTENT1-RARE-5: our closed panel root still shows its host first: a focused checkbox fires, the FEN box does not',
       press('a', host, [host], {tagName: 'INPUT', type: 'checkbox'}) === 'autoplay' && press('a', host, [host], {tagName: 'INPUT', type: 'text'}) === '');
}

// ---- audit 3.1.343 VIS-A11Y-1: a panel toggle clicked with the mouse lets go of focus ----
// Chrome kept focus on the clicked checkbox, so a later Space (let through while Manual Mode is off)
// flipped it: Autoplay went off mid-game. Rig 17.12.2026: Space after a click flipped Humanize.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ovl = ['getOverlayRoot', 'isTextEntry'].map(n => declSrc(cs, n)).join('\n');
    const handlers = {};
    const root = {activeElement: null, addEventListener: (t, f) => { (handlers[t] ||= []).push(f); }};
    const c = vm.createContext({overlayRoot: null, overlayHost: null,
        document: {createElement: () => ({isConnected: true, attachShadow: () => root}), body: {appendChild() {}}}});
    vm.runInContext(ovl + '\n; getOverlayRoot();', c);
    // true when the focused element was blurred by the event
    const fire = (type, el, keyboard = false) => {
        let blurred = false;
        root.activeElement = {...el, matches: (s) => s === ':focus-visible' && keyboard, blur: () => { blurred = true; }};
        for (const f of handlers[type] || []) f({type});
        return blurred;
    };
    const cb = {tagName: 'INPUT', type: 'checkbox'}, btn = {tagName: 'BUTTON'}, range = {tagName: 'INPUT', type: 'range'}, sel = {tagName: 'SELECT'};
    ok('VIS-A11Y-1: a mouse-clicked checkbox, button or slider is blurred, so Space cannot flip it later',
       fire('click', cb) && fire('click', btn) && fire('click', range) && fire('change', cb));
    ok('VIS-A11Y-1: a keyboard user\'s focus (:focus-visible) stays put',
       !fire('click', cb, true) && !fire('change', sel, true));
    ok('VIS-A11Y-1: a select keeps focus on its opening click and lets go once a choice is made',
       !fire('click', sel) && fire('change', sel));
    ok('VIS-A11Y-1: a text box keeps its caret', !fire('click', {tagName: 'INPUT', type: 'text'}) && !fire('click', {tagName: 'TEXTAREA'}));
}

// ---- audit 3.1.343 CONTENT1-VIS-10 + CONTENT1-RARE-9: a free panel stays in a narrower window, and Right to Free lets go of the edge ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({panelOpacity: 100, panelDock: 'free', window: {innerWidth: 1024}, PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b',
        document: {documentElement: {clientWidth: 1024}}, keepPanelInView() {}, saved: 0, saveOverlayBox() { c.saved++; }, wrap: null,
        overlayEl: (id) => id === 'p' ? c.wrap : null});
    vm.runInContext(declSrc(cs, 'applyPanelStyle'), c);
    const mk = (left, width, {right = 'auto', pe = 'auto'} = {}) => {
        const wrap = {style: {opacity: '1', left: `${left}px`, right},
            querySelector: () => ({style: {pointerEvents: pe}}),
            getBoundingClientRect: () => ({left: right === '0px' ? c.window.innerWidth - width : parseFloat(wrap.style.left), width,
                right: (right === '0px' ? c.window.innerWidth - width : parseFloat(wrap.style.left)) + width})};
        return wrap;
    };
    const apply = (w) => { c.wrap = w; vm.runInContext('applyPanelStyle()', c); return w.style.left; };
    ok('CONTENT1-VIS-10: a panel dragged to x 1200 comes back inside a 1024 px window, its size kept',
       apply(mk(1200, 454)) === '570px', apply(mk(1200, 454)));
    ok('CONTENT1-VIS-10: one wider than the window stops at the left edge', apply(mk(300, 1100)) === '0px');
    ok('CONTENT1-VIS-10: a panel that fits, one mid-drag or minimized, and a right-anchored one are left alone',
       apply(mk(100, 454)) === '100px' && apply(mk(1200, 454, {pe: 'none'})) === '1200px' && apply(mk(0, 454, {right: '0px'})) === '0px');
    // the panelStyle branch of the message handler: it hands the style to setPanelStyle, real source
    const branch = /\} else if \(response\.panelStyle\) \{\n\s*setPanelStyle\(response\.panelStyle\);\n\s*\} else if/.test(cs)
        ? declSrc(cs, 'setPanelStyle') + '\nsetPanelStyle(response.panelStyle);' : 'throw new Error("panelStyle branch changed");';
    const dock = (from, to) => {
        c.panelDock = from;
        const w = mk(0, 454, {right: '0px'});
        c.wrap = w; c.response = {panelStyle: {dock: to}};
        vm.runInContext('{' + branch + '}', c);
        return w.style;
    };
    const f = dock('right', 'free');
    ok('CONTENT1-RARE-9: Right to Free pins the panel by its current left, so a window resize no longer drags it along',
       f.left === '570px' && f.right === 'auto', f);
    const fresh = dock('free', 'free');
    ok('CONTENT1-RARE-9: a free panel that was free already (the fresh-install top-right spot) keeps following the edge',
       fresh.right === '0px', fresh);
    ok('CONTENT1-RARE-9: Dock Right still pins right', dock('free', 'right').right === '0px');
}

// ---- audit 3.1.343 CONTENT1-RARE-1: a panel saved in a taller window is cut to fit a shorter one ----
// Shot live_1024x700: a 681 px panel stood 799 px tall in a 700 px window, its last rows and the
// resize grip below the fold.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({POPUP_W: 568, POPUP_H: 646, COMPACT_H: 280, BOOK_H: 132, panelCompact: false, panelBook: false,
        PANEL_OVERLAY_ID: 'p', window: {innerWidth: 1024, innerHeight: 700}, document: {documentElement: {clientHeight: 700}},
        keepPanelInView() {}, wrap: null, overlayEl: (id) => id === 'p' ? c.wrap : null,
        compactFitH: 0, compactContentH: () => 280});   // compact sizes by its content since SHOT-LIVE-11
    vm.runInContext(['panelH', 'panelContentH', 'panelTargetH', 'resizePanelBox', 'panelViewH'].map(n => declSrc(cs, n)).join('\n'), c);
    const run = (width, {vh = 700, iw = 1024, content = 600, pe = 'auto', compact = false} = {}) => {
        c.window.innerHeight = vh; c.document.documentElement.clientHeight = vh; c.window.innerWidth = iw; c.panelCompact = compact;
        const frame = {style: {pointerEvents: pe, transform: `scale(${width / 568})`}, querySelector: () => ({scrollHeight: content})};
        const wrap = {style: {width: `${width}px`}, get offsetWidth() { return parseFloat(this.style.width); }, querySelector: () => frame};
        c.wrap = wrap;
        vm.runInContext('resizePanelBox()', c);
        return {w: parseFloat(wrap.style.width), h: parseFloat(wrap.style.height), t: frame.style.transform};
    };
    const r = run(681);
    ok('CONTENT1-RARE-1: the 681 px panel in a 700 px window is cut until its bottom is inside, scale to match',
       r.w === 594 && r.h <= 700 && r.t === `scale(${594 / 568})`, r);
    ok('CONTENT1-RARE-1: a panel that fits keeps its width', run(454).w === 454 && run(681, {vh: 950}).w === 681);
    ok('CONTENT1-RARE-1: 340 stays the floor in a very short window, and 95% of the width the cap',
       run(681, {vh: 300}).w === 340 && run(900, {vh: 1400, iw: 800}).w === 760);
    ok('CONTENT1-RARE-1: compact fits as it is; never during a drag, a grip resize or a minimize',
       run(681, {compact: true}).w === 681 && run(681, {pe: 'none'}).w === 681);
    ok('CONTENT1-RARE-1: a window resize refits the size before the spot',
       /window\.addEventListener\('resize', \(\) => \{ resizePanelBox\(\); applyPanelStyle\(\); \}, \{signal\}\);/.test(cs));
}

// ---- audit 3.1.343 VIS-OVERLAYS-10: the board layers step aside for a site popover over the board ----
// Rig shots: the hint arrow and the move-class badge painted over lichess's promotion picker and its
// WATCH menu (both open over the a- and b-files).
{
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const rect = (left, top, w, h) => ({left, top, right: left + w, bottom: top + h, width: w, height: h});
    const layer = (z, r) => ({style: {zIndex: String(z), visibility: ''}, getBoundingClientRect: () => r});
    const c = vm.createContext({BOARD_OVERLAY_Z: 2147483645, pops: {}, overlayRoot: null,
        document: {querySelectorAll: (sel) => Object.entries(c.pops).filter(([k]) => sel.split(', ').includes(k))
            .map(([, r]) => ({getBoundingClientRect: () => r}))}});
    vm.runInContext(['SITE_POPOVER_SEL', 'hideUnderSitePopovers'].map(n => declSrc(cs, n)).join('\n'), c);
    const board = layer(2147483645, rect(385, 65, 736, 736)), bar = layer(2147483645, rect(349, 65, 28, 736));
    const panel = layer(2147483646, rect(400, 100, 454, 600));
    c.overlayRoot = {children: [board, bar, panel]};
    const run = (pops) => { c.pops = pops; vm.runInContext('hideUnderSitePopovers()', c); return [board, bar, panel].map(l => l.style.visibility); };
    ok('VIS-OVERLAYS-10: lichess\'s promotion picker hides the board layers it overlaps, not the bar beside it or the panel',
       same(run({'#promotion-choice': rect(385, 65, 92, 368)}), ['hidden', '', '']), run({'#promotion-choice': rect(385, 65, 92, 368)}));
    ok('VIS-OVERLAYS-10: chess.com\'s game-over modal and picker, and a hovered lichess menu, do too',
       same(run({'[class*="game-over-modal"]': rect(500, 200, 300, 400)}), ['hidden', '', '']) &&
       same(run({'.promotion-piece': rect(400, 70, 80, 80)}), ['hidden', '', '']) &&
       same(run({'#topnav section:hover > div': rect(437, 53, 140, 179)}), ['hidden', '', '']));
    ok('VIS-OVERLAYS-10: the layers come back once it closes, and a menu that misses the board leaves them',
       same(run({}), ['', '', '']) && same(run({'#topnav section:hover > div': rect(100, 53, 140, 219)}), ['', '', '']));
    ok('VIS-OVERLAYS-10: a closed (zero-size) picker element hides nothing', same(run({'#promotion-choice': rect(0, 0, 0, 0)}), ['', '', '']));
    ok('VIS-OVERLAYS-10: every draw and both 400ms follow timers run the check',
       (cs.match(/hideUnderSitePopovers\(\);/g) || []).length === 3 && /overlayPlaced\[kind\] = payload;\n\s*hideUnderSitePopovers\(\);/.test(cs));
}

// ---- audit 3.1.343 VIS-OVERLAYS-16: a drag-select crop goes only to a BOOTED in-page panel ----
// popup.js is a content script too, so MephistoPanel exists in toolbar-popup mode, unbooted: the crop
// was captured, recognised and dropped without a word.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    class El {
        constructor() { this.children = []; this.parent = null; this.style = {cssText: ''}; this.ls = {}; }
        appendChild(c) { c.parent = this; this.children.push(c); return c; }
        remove() { if (this.parent) { this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; } }
        addEventListener(t, f) { this.ls[t] = f; }
        querySelector() { return null; }
    }
    const root = new El();
    const c = vm.createContext({document: {createElement: () => new El(), addEventListener() {}, removeEventListener() {}},
        window: {devicePixelRatio: 1}, self: {}, warns: [], getOverlayRoot: () => root});
    c.console = {warn: (m) => c.warns.push(m)};
    vm.runInContext('let overlayHost = null, overlayRoot = null, dragVeil = null;\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'startDragSelect'), c);
    const drag = (booted) => {
        const crops = [];
        c.warns.length = 0;
        c.self.MephistoPanel = {isBooted: () => booted, snapWithCrop: (cr) => crops.push(cr)};
        vm.runInContext('startDragSelect()', c);
        const veil = root.children[root.children.length - 1];
        veil.ls.mousedown({clientX: 100, clientY: 100, preventDefault() {}});
        veil.ls.mouseup({clientX: 300, clientY: 300});
        return {crops: crops.length, warned: c.warns.length};
    };
    const off = drag(false), on = drag(true);
    ok('VIS-OVERLAYS-16: an unbooted panel copy (toolbar-popup mode) gets no crop, and the console says why',
       off.crops === 0 && off.warned === 1, off);
    ok('VIS-OVERLAYS-16: ...the booted floating panel still gets it', on.crops === 1 && on.warned === 0, on);
}

// ---- audit 3.1.343 CONTENT1-RARE-3 / VIS-OVERLAYS-15: closing the panel or Panic takes the Hide Opponent blur off the page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const head = {kids: [], appendChild(n) { n.isConnected = true; n.remove = () => { n.isConnected = false; head.kids = head.kids.filter(k => k !== n); }; head.kids.push(n); }};
    const c = vm.createContext({site: 'chesscom', console: {warn() {}}, notes: [],
        document: {head, createElement: () => ({textContent: ''}), querySelectorAll: () => [1]}});
    vm.runInContext(`let hideOppMatched = null, hideOppStyle = null;
        const HIDE_OPP_SELECTORS = '.player-top .user-username-component';
        function oppBox(s) { return s; } function bgLog() {} function removeOverlay() {}
        let moveGen = 0; function endMoving() {}
        function notePanelState(s) { notes.push(s); }
        let endDragSelect = null;
        ${['hideOppSelector', 'applyHideOpponent', 'closePanel'].map(n => declSrc(cs, n)).join('\n')}`, c);
    vm.runInContext('applyHideOpponent(true)', c);
    const before = head.kids.length;
    vm.runInContext('closePanel()', c);
    ok('CONTENT1-RARE-3: the X and Panic (closePanel) remove the blur <style> from the page',
       before === 1 && head.kids.length === 0 && vm.runInContext('hideOppStyle', c) === null && c.notes[0] === 'closed', [before, head.kids.length]);
    ok('CONTENT1-RARE-3: ...but a rebuild (reopenPanel -> removeOverlay) does not flash the name',
       !/applyHideOpponent/.test(declSrc(cs, 'removeOverlay')));
}

// ---- audit 3.1.343 CONTENT2-RARE-1: Panic or the X during the think calls off the move ----
// suspend() stops the panel's search, not the content script's session: after the think the clicks ran
// on a page with no panel left.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const half = ['halfClicked', 'fromClickInFlight', 'leftSelected', 'HISTORY_HOLD_MS', 'chesscomViewingHistory'].map(n => declSrc(s, n)).join('\n') + '\n';
    const c = vm.createContext({console: {log() {}, warn() {}}, setTimeout, clearTimeout, Promise, Date, Math, inputs: [], closeInThink: false,
        DOMRect: function (x, y, w, h) { Object.assign(this, {x, y, width: w, height: h}); }});
    vm.runInContext(`var site = 'lichess', moveGen = 0, pendingForPush = null, lastAimed = null, movingWatchdog = null;
        var config = {think_time: 0, think_variance: 0, move_time: 50, move_variance: 0, autoplay: true}, moving = false;
        var movingSince = 0, movingBudget = 0, movingSpeculative = false, overlayOpenGen = 0, overlayListeners = null;
        var self = {MephistoPanel: {suspend() {}}}, suspended = 0;
        var document = {querySelector: () => null};
        const DROP_RE = /^[A-Z]@/, UCI_RE = /^[a-h][1-8][a-h][1-8][qrbnk]?$/, DRAG_MIN_MS = 250, POCKET_ROLE = {};
        const PANEL_OVERLAY_ID = 'p', RESTORE_BADGE_ID = 'r';
        function overlayEl() { return null; } function clearPageDraws() {} function schedulePush() {}
        function promiseTimeout(ms) { return new Promise(r => setTimeout(r, Math.min(ms, 5))); }
        function notePanelState() {} function applyHideOpponent() {}
        // Panic or the X ('close') or an engine-change rebuild ('rebuild') lands inside the think
        function thinkWait(ms) {
            if (closeInThink === 'close') closePanel(); else if (closeInThink === 'rebuild') removeOverlay();
            return Promise.resolve(false);
        }
        function armThinkDrift() { return () => {}; }
        function warmClicker() { return Promise.resolve(); }
        function clickableBoardBounds() { return {x: 0, y: 0, width: 800, height: 800}; }
        function getOrientation() { return 'white'; }
        function is4PC() { return false; } function boardStillMatchesAnalysis() { return true; }
        function moveHeldBack() { return null; }
        function isChesscomVariants() { return false; } function cbGeometry() { return null; }
        function cursorPathFor() { return 0; } function dropMove() {} function bgLog() {} function repushAsResume() {}
        async function simulateClickSquare() { inputs.push('click'); }
        async function simulateDragSquares() { inputs.push('drag'); }
        ${half.replace('let halfClicked', 'var halfClicked').replace('let fromClickInFlight', 'var fromClickInFlight')}
        let endDragSelect = null;
        ${['beginMoving', 'endMoving', 'removeOverlay', 'closePanel', 'squareIndex8', 'refuseUnplayable', 'squareRect', 'squareUnder', 'FITTS_REF_ID', 'fittsScale', 'plannedThinkMs', 'plannedMoveMs', 'simulateMove'].map(n => declSrc(s, n)).join('\n')}`, c);
    const play = async (close) => {
        c.inputs.length = 0; c.closeInThink = close;
        const gen = vm.runInContext('beginMoving(0)', c);
        await vm.runInContext(`simulateMove('e2e4', false, 0, ${gen})`, c);
        return {clicks: c.inputs.join(','), moving: vm.runInContext('moving', c)};
    };
    (async () => {
        const open = await play(false), closed = await play('close'), rebuilt = await play('rebuild');
        ok('CONTENT2-RARE-1: with the panel open the move is clicked', open.clicks === 'click,click', open);
        ok('CONTENT2-RARE-1: a close or Panic inside the think clicks nothing, and the moving latch is released',
           closed.clicks === '' && closed.moving === false, closed);
        // reopenPanel and the bfcache pageshow call removeOverlay alone: the new panel does not resend a
        // Puzzle Mode move it already sent, so calling this one off there left the puzzle stuck
        ok('CONTENT2-RARE-1: ...but a rebuild (engine change, bfcache restore) still plays the move',
           rebuilt.clicks === 'click,click', rebuilt);
    })();
}

// ---- audit 3.1.343 VIS-OVERLAYS-16: a drag too small for a board keeps the veil up; a click still cancels ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    class El {
        constructor() { this.children = []; this.parent = null; this.style = {cssText: ''}; this.ls = {}; }
        appendChild(c) { c.parent = this; this.children.push(c); return c; }
        remove() { if (this.parent) { this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; } }
        addEventListener(t, f) { this.ls[t] = f; }
        querySelector() { return null; }
    }
    const root = new El();
    const crops = [];
    const c = vm.createContext({document: {createElement: () => new El(), addEventListener() {}, removeEventListener() {}},
        window: {devicePixelRatio: 1}, self: {MephistoPanel: {isBooted: () => true, snapWithCrop: (cr) => crops.push(cr)}},
        console: {warn() {}}, getOverlayRoot: () => root});
    vm.runInContext('let overlayHost = null, overlayRoot = null, dragVeil = null;\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'startDragSelect'), c);
    vm.runInContext('startDragSelect()', c);
    const veil = root.children[0];
    const drag = (dx, dy) => { veil.ls.mousedown({clientX: 100, clientY: 100, preventDefault() {}}); veil.ls.mouseup({clientX: 100 + dx, clientY: 100 + dy}); };
    drag(30, 30);
    const kept = root.children.length === 1 && vm.runInContext('dragVeil !== null', c) && crops.length === 0;
    ok('VIS-OVERLAYS-16: a 30 px drag keeps the veil and its hint up, and sends no crop', kept, root.children.length);
    drag(200, 200);
    ok('VIS-OVERLAYS-16: ...the next, board-sized drag on the same veil is read', crops.length === 1 && root.children.length === 0, crops.length);
    vm.runInContext('startDragSelect()', c);
    const veil2 = root.children[0];
    veil2.ls.mousedown({clientX: 100, clientY: 100, preventDefault() {}}); veil2.ls.mouseup({clientX: 102, clientY: 101});
    ok('VIS-OVERLAYS-16: a click (2 px of travel) still cancels the veil', root.children.length === 0 && crops.length === 1, root.children.length);
}

// ---- audit 3.1.343 CONTENT1-VIS-17: the panel waits (capped) for its locale table, asked for beside the assets ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const STOP = new Error('built');
    const run = async (langMs) => {
        const log = [];
        class El { constructor() { this.style = {}; this.isConnected = true; } remove() {} appendChild() {} }
        const c = vm.createContext({console: {warn() {}}, Date, setTimeout, clearTimeout, Promise, Error,
            document: {createElement: () => new El()}, MephistoConfig: {get: () => 'null'},
            self: {MephistoPanel: {preloadPieces: () => { log.push('pieces asked'); return new Promise(() => {}); },
                preloadLanguage: () => { log.push('lang asked');
                return langMs == null ? new Promise(() => {}) : new Promise(r => setTimeout(() => { log.push('lang in'); r(); }, langMs)); }}},
            chrome: {runtime: {sendMessage: (m) => { if (m.getPanelAssets) { log.push(Number.isFinite(m.getPanelAssets.askedAt) ? 'assets asked' : 'assets asked, no time'); return Promise.resolve({html: '<div></div>'}); } }}},
            overlayEl: () => null, notePanelState() {}, getOverlayRoot: () => new El(), bgLogAlways() {}, loadSiteValues: async () => {},
            defaultPanelTop: () => 4, readOverlayBox: () => { log.push('build'); throw STOP; }});
        vm.runInContext('const PANEL_OVERLAY_ID = "p"; const LANG_WAIT_MS = 40; let overlayOpenGen = 0;\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'toggleOverlay'), c);
        try { await vm.runInContext('toggleOverlay()', c); } catch (e) { if (e !== STOP) throw e; }
        return log.join(',');
    };
    (async () => {
        const slow = await run(15), hung = await run(null);
        ok('CONTENT1-VIS-17: the locale and the pieces are asked for before the assets, and the panel is built once the locale is in',
           slow === 'lang asked,pieces asked,assets asked,lang in,build', slow);
        ok('CONTENT1-VIS-17: a locale that never answers costs the cap, never the panel', hung === 'lang asked,pieces asked,assets asked,build', hung);
    })().catch(e => { fails++; console.log('FAIL CONTENT1-VIS-17 checks threw: ' + (e && e.stack || e)); });
}

// ---- audit 3.1.343 CONTENT1-RARE-11: the content watcher wants the height resizePanelBox sets ----
// Content taller than the ceiling: the watcher's own max(panelH, content) never matched the capped
// height, so every mutation burst ran the resize again (~7 a second while engine lines stream).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({POPUP_W: 568, POPUP_H: 646, COMPACT_H: 280, BOOK_H: 132, panelCompact: false, panelBook: false,
        PANEL_OVERLAY_ID: 'p', window: {innerWidth: 1024, innerHeight: 700}, resizes: 0, timer: null, obsCb: null,
        setTimeout: (f) => { c.timer = f; return 1; }, wrap: null, overlayEl: (id) => id === 'p' ? c.wrap : null,
        compactFitH: 0, compactContentH: () => 280});   // compact fits its content (SHOT-LIVE-11)
    c.MutationObserver = class { constructor(cb) { c.obsCb = cb; } observe() {} };
    vm.runInContext('let panelGrowTimer = null; function resizePanelBox() { resizes++; }\n'
        + ['panelH', 'panelContentH', 'panelTargetH', 'watchPanelContent'].map(n => declSrc(cs, n)).join('\n'), c);
    const tick = (frameH, content, {scale = 0.8, compact = false} = {}) => {
        c.panelCompact = compact; c.resizes = 0;
        const body = {dataset: {}, scrollHeight: content};
        const frame = {style: {height: `${frameH}px`}, querySelector: () => body};
        c.wrap = {offsetWidth: 568 * scale, querySelector: () => frame};
        vm.runInContext('watchPanelContent(wrap.querySelector())', c);
        c.obsCb(); c.timer();
        return c.resizes;
    };
    // scale 0.8 in a 700 px window: ceiling floor((700 - 60) / 0.8) = 800; content 1000 is capped there
    ok('CONTENT1-RARE-11: content taller than the ceiling, the box already at the cap: no resize', tick(800, 1000) === 0, tick(800, 1000));
    ok('CONTENT1-RARE-11: a real change still resizes (taller content, shorter content)',
       tick(700, 1000) === 1 && tick(800, 700) === 1);
    ok('CONTENT1-RARE-11: content that fits, and compact, settle as before',
       tick(700, 700) === 0 && tick(646, 500) === 0 && tick(280, 1000, {compact: true}) === 0);
}

// ---- audit 3.1.343 VIS-PANELFRAME-7 / CONTENT1-VIS-4: an autoplay click under the restore badge goes through it ----
// The badge's corner is picked once, at minimize; a scroll, a resize or a grown board put a square
// under it, and the trusted click restored the panel instead of playing the move.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['panelCoversPoint', 'badgeThroughDepth', 'badgeClickThrough', 'clickThroughDepth', 'panelClickThrough', 'pressThroughArms', 'pressThroughSeq', 'withPanelClickThrough', 'keepPanelInView']
        .map(n => declSrc(cs, n)).join('\n');
    const run = (body) => {
        const c = vm.createContext({PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b', backend: false, Promise,
            panelViewH: () => 900, useBackend: () => c.backend});
        vm.runInContext(span, c);
        // minimized: the wrap is already click-through; the badge sits bottom-right of a 1280x900 window
        c.wrap = {style: {pointerEvents: 'none'}, frame: {style: {pointerEvents: 'none'}}, querySelector() { return this.frame; },
            getBoundingClientRect: () => ({left: 800, right: 1254, top: 0, bottom: 541})};
        c.badge = {style: {pointerEvents: ''}, getBoundingClientRect: () => ({left: 1230, right: 1268, top: 850, bottom: 888})};
        c.overlayEl = (id) => id === 'p' ? c.wrap : (id === 'b' ? c.badge : null);
        return vm.runInContext(body, c);
    };
    Promise.all([
        run(`const seen = []; withPanelClickThrough(() => { seen.push(badge.style.pointerEvents); return Promise.resolve(); }, [[1240, 860]])
             .then(() => seen.concat(badge.style.pointerEvents).join(','))`),
        run(`let got; withPanelClickThrough(() => { got = badge.style.pointerEvents; }, [[500, 500]]); got`),
        run(`backend = true; let got; withPanelClickThrough(() => { got = badge.style.pointerEvents; }, [[5, 5]]); got`),
        run(`let r1, r2; const p1 = withPanelClickThrough(() => new Promise(r => r1 = r), [[1240, 860]]);
             const p2 = withPanelClickThrough(() => new Promise(r => r2 = r), [[1250, 870]]);
             r1(); p1.then(() => { const mid = badge.style.pointerEvents; r2(); return p2.then(() => mid + ',' + badge.style.pointerEvents); })`),
        run(`let threw = false; try { withPanelClickThrough(() => { throw new Error('x'); }, [[1240, 860]]); } catch (e) { threw = true; }
             threw + ',' + badge.style.pointerEvents`),
        run(`let r; const pr = withPanelClickThrough(() => new Promise(x => r = x), [[1240, 860]]);
             const old = badge; badge = {style: {pointerEvents: 'none'}}; r(); pr.then(() => old.style.pointerEvents + '|' + badge.style.pointerEvents)`),
    ]).then(([under, away, py, overlap, thrown, swapped]) => {
        ok('VIS-PANELFRAME-7: a click on a square under the badge goes through it, and the badge is clickable again after',
           under === 'none,', under);
        ok('VIS-PANELFRAME-7: a click elsewhere leaves the badge clickable; the python backend (screen pixels) always goes through',
           away === '' && py === 'none', [away, py]);
        ok('VIS-PANELFRAME-7: two clicks in flight hand the badge back only when both are done', overlap === 'none,', overlap);
        ok('VIS-PANELFRAME-7: a click that throws still hands the badge back', thrown === 'true,', thrown);
        ok('VIS-PANELFRAME-7: a badge made anew mid-click (restore, minimize) is the one handed back', swapped === 'none|', swapped);
    }).catch(e => { fails++; console.log('FAIL VIS-PANELFRAME-7 checks threw: ' + (e && e.stack || e)); });
}

// ---- audit 3.1.343 VIS-A11Y-4: a minimized panel is off the keyboard too ----
// Opacity 0 alone left a keyboard-focused toggle focused under the minimize hotkey, and Tab from the
// page walked into the hidden controls (rig, lichess analysis: focus stayed on Autoplay).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = () => ({style: {}, children: [], appendChild(k) { this.children.push(k); }, addEventListener() {}, remove() {}, setAttribute() {}});
    const c = vm.createContext({RESTORE_BADGE_ID: 'b', RESTORE_BADGE_SIZE: 38, RESTORE_BADGE_INSET: 12, root: el(),
        restoreBadgeSpot: () => 'right: 12px; bottom: 12px;', applyPanelStyle() {}, blurred: 0, badge: null,
        keyboardPressable() {},   // the badge's button role (an earlier lane); not what this checks
        badgeLabel: () => 'Restore Mephisto',
        document: {createElement: () => { c.badge = el(); return c.badge; }}});
    c.getOverlayRoot = () => c.root;
    c.overlayEl = (id) => id === 'b' ? c.badge : null;
    const frame = {style: {pointerEvents: 'auto'}};
    const inside = {blur() { c.blurred++; }}, outside = {blur() { c.blurred += 100; }};
    c.wrap = {style: {}, inert: false, querySelector: () => frame, contains: (n) => n === inside};
    vm.runInContext('let overlayRoot = {activeElement: null};\n' + ['minimizeOverlay', 'restoreOverlay'].map(n => declSrc(cs, n)).join('\n'), c);
    vm.runInContext('overlayRoot.activeElement = inFocus', Object.assign(c, {inFocus: inside}));
    vm.runInContext('minimizeOverlay(wrap)', c);
    ok('VIS-A11Y-4: minimize makes the panel inert and drops the focus a panel control held',
       c.wrap.inert === true && c.blurred === 1, {inert: c.wrap.inert, blurred: c.blurred});
    vm.runInContext('restoreOverlay(wrap, badge)', c);
    ok('VIS-A11Y-4: restore gives the keyboard back', c.wrap.inert === false && c.wrap.style.pointerEvents === 'auto');
    c.blurred = 0;
    vm.runInContext('overlayRoot.activeElement = inFocus; minimizeOverlay(wrap)', Object.assign(c, {inFocus: outside}));
    ok('VIS-A11Y-4: focus elsewhere in the closed root (not the panel) is left alone', c.blurred === 0 && c.wrap.inert === true, c.blurred);
}

// ---- audit 3.1.343 VIS-OVERLAYS-18 / VIS-A11Y-9: the restore badge and the title-bar controls ----
// The badge said "autoplay is still running" and Minimize "autoplay keeps running" with Autoplay off,
// in English only; badge and bar controls were a div and spans with click handlers, so Tab never
// reached them and a screen reader read the glyphs.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = (tag) => ({tag, style: {}, attrs: {}, dataset: {}, on: {}, addEventListener(t, f) { this.on[t] = f; },
        setAttribute(k, v) { this.attrs[k] = String(v); }, remove() {}});
    const c = vm.createContext({RESTORE_BADGE_ID: 'mephisto-restore-badge', PANEL_OVERLAY_ID: 'mephisto-overlay',
        restoreBadgeSpot: () => 'right: 12px; bottom: 12px;', applyPanelStyle() {}, badge: null, config: {autoplay: false},
        document: {createElement: (tag) => { c.badge = el(tag); return c.badge; }}});
    c.self = c;
    c.getOverlayRoot = () => ({appendChild() {}});
    c.overlayEl = () => null;
    vm.runInContext('let overlayRoot = {activeElement: null};\n' +
        ['uiText', 'badgeLabel', 'BAR_LABELS', 'labelPanelBar', 'BAR_FOCUS_CSS', 'keyboardPressable', 'minimizeOverlay'].map(n => declSrc(cs, n)).join('\n'), c);
    c.wrap = {style: {}, querySelector: () => null, contains: () => false};
    vm.runInContext('minimizeOverlay(wrap)', c);
    const b = c.badge;
    ok('VIS-OVERLAYS-18: the badge is a button, named for a screen reader', b.tag === 'button' && b.type === 'button'
       && b.attrs['aria-label'] === 'Restore Mephisto' && b.title === 'Restore Mephisto', {tag: b.tag, type: b.type, label: b.attrs['aria-label'], title: b.title});
    c.config.autoplay = true;
    b.on.pointerenter();
    ok('VIS-OVERLAYS-18: autoplay is mentioned only while it is on, re-read on hover', /autoplay is still running/.test(b.title)
       && b.attrs['aria-label'] === b.title, b.title);
    c.config.autoplay = false;
    b.on.focus();
    ok('VIS-OVERLAYS-18: ...and on keyboard focus', b.title === 'Restore Mephisto', b.title);
    c.MephistoI18n = {t: (k, d) => ({'panel.badge.restore': 'Mephisto wiederherstellen', 'panel.bar.close': 'Schließen'})[k] ?? d};
    b.on.focus();
    ok('VIS-OVERLAYS-18: the badge text is translated', b.title === 'Mephisto wiederherstellen', b.title);
    // the bar: three buttons, labelled by labelPanelBar
    const btns = {};
    const scope = {querySelector: (sel) => (btns[sel] = btns[sel] || el('button'))};
    vm.runInContext('labelPanelBar(scope)', Object.assign(c, {scope}));
    const min = btns['.mephisto-overlay-min'], close = btns['.mephisto-overlay-close'], cmp = btns['.mephisto-overlay-compact'];
    ok('VIS-OVERLAYS-18: Minimize makes no autoplay claim and is named, with the base the hotkey hint appends to',
       min.attrs['aria-label'] === 'Minimize (the panel keeps running)' && min.title === min.dataset.baseTitle && !/autoplay/i.test(min.title), min.attrs);
    ok('VIS-A11Y-9: Close and Compact are named (translated where the table has the key)',
       close.attrs['aria-label'] === 'Schließen' && /^Compact/.test(cmp.attrs['aria-label']), [close.attrs, cmp.attrs]);
    ok('VIS-A11Y-9: the three title-bar controls are buttons, labelled when built',
       ['mephisto-overlay-compact', 'mephisto-overlay-min', 'mephisto-overlay-close'].every(k => cs.includes(`'<button type="button" class="${k}" '`))
       && !/<span class="mephisto-overlay-(compact|min|close)"/.test(cs) && /labelPanelBar\(bar\);/.test(cs));
    ok('VIS-A11Y-9: the bar buttons and the badge show a keyboard focus ring',
       /:focus-visible/.test(c.BAR_FOCUS_CSS ?? vm.runInContext('BAR_FOCUS_CSS', c)) && /style\.textContent = assets\.css \+ BAR_FOCUS_CSS;/.test(cs));
    const pop = panelSource();
    ok('VIS-OVERLAYS-18: a language switch relabels the bar before the hotkey hints are appended',
       /MephistoContent\?\.labelBar\?\.\(\);[^\n]*\n\s*annotate_hotkey_labels\(\);/.test(declSrc(pop, 'apply_language')));
}

// ---- audit 3.1.343 VIS-PANELFRAME-13 / CONTENT1-VIS-12: a failed open can be dismissed in place ----
// The placeholder stays up with the failure text on purpose, but had no close control: only the
// toolbar icon or a reload removed it (hotkeys are dead until the panel boots).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = (tag) => ({tag, style: {}, attrs: {}, kids: [], on: {}, textContent: '', addEventListener(t, f) { this.on[t] = f; },
        setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(k) { this.kids.push(k); }});
    const c = vm.createContext({closed: 0, document: {createElement: el}});
    c.self = c;
    c.closePanel = () => { c.closed++; };
    vm.runInContext(['uiText', 'placeholderFailed'].map(n => declSrc(cs, n)).join('\n'), c);
    const ph = el('div');
    c.ph = ph;
    vm.runInContext("placeholderFailed(ph, 'Mephisto could not start: timed out after 20s.')", c);
    const x = ph.kids[0];
    ok('VIS-PANELFRAME-13: the failure placeholder keeps its text and gains a named close button',
       ph.textContent.startsWith('Mephisto could not start') && x?.tag === 'button' && x.type === 'button'
       && x.attrs['aria-label'] === 'Close' && x.title === 'Close', {text: ph.textContent, x: x && {tag: x.tag, attrs: x.attrs}});
    x?.on?.click?.();
    ok('VIS-PANELFRAME-13: the button closes the panel the way the icon does (closePanel)', c.closed === 1, c.closed);
    const tog = declSrc(cs, 'toggleOverlay');
    ok('CONTENT1-VIS-12: both failure paths (no answer, bad assets) put the close button up',
       (tog.match(/placeholderFailed\(placeholder, /g) || []).length === 2 && !/placeholder\.textContent = 'Mephisto could not/.test(tog));
}

// ---- audit 3.1.343 VIS-PANELFRAME-12: a fresh panel opens below the site's top bar ----
// At top 4 px the title bar sat on lichess's sign-in, Preferences and account menu (header#top, 0-60 px).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const hdr = (top, bottom, width) => ({getBoundingClientRect: () => ({top, bottom, height: bottom - top, width})});
    const c = vm.createContext({window: {innerWidth: 1580}, heads: []});
    c.document = {querySelectorAll: () => c.heads};
    vm.runInContext(declSrc(cs, 'defaultPanelTop'), c);
    const at = (heads) => { c.heads = heads; return vm.runInContext('defaultPanelTop()', c); };
    ok('VIS-PANELFRAME-12: under lichess\'s 60 px header the panel starts at 64 px', at([hdr(0, 60, 1580)]) === 64, at([hdr(0, 60, 1580)]));
    ok('VIS-PANELFRAME-12: no top bar (chess.com desktop, a hidden 0 px one) keeps 4 px', at([]) === 4 && at([hdr(0, 0, 0)]) === 4);
    ok('VIS-PANELFRAME-12: an article header, a tall hero or one further down is not the menu row',
       at([hdr(0, 50, 400)]) === 4 && at([hdr(0, 400, 1580)]) === 4 && at([hdr(300, 360, 1580)]) === 4);
    const tog = declSrc(cs, 'toggleOverlay');
    ok('VIS-PANELFRAME-12: the placeholder and the fresh-install panel both use it',
       (tog.match(/top: \$\{defaultPanelTop\(\)\}px; right: 0;/g) || []).length === 2 && !/'top: 4px; right: 0/.test(tog));
}

// ---- audit 3.1.343 VIS-PANELFRAME-9 / VIS-I18N-13 / CONTENT1-VIS-7: the frame's own texts follow the language ----
// The opening placeholder, the slow-worker and failure texts, the resize grip and the drag-select hint
// were English literals in every language, beside a panel already translated.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const tr = (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? String(v[n]) : m));
    const el = (tag) => ({tag, style: {}, attrs: {}, dataset: {}, kids: [], on: {}, textContent: '', isConnected: true,
        addEventListener(t, f) { this.on[t] = f; }, setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(k) { this.kids.push(k); }, remove() { this.isConnected = false; }});
    const root = {kids: [], appendChild(k) { this.kids.push(k); }};
    const c = vm.createContext({PANEL_OVERLAY_ID: 'mephisto-overlay', LANG_WAIT_MS: 1, Date, Promise, Error, JSON, String,
        setTimeout: (f, ms) => (ms === 2500 ? (c.slowFn = f, 1) : setTimeout(f, ms)), clearTimeout() {},
        document: {createElement: el}, MephistoI18n: {t: tr}, MephistoConfig: {get: () => null},
        chrome: {runtime: {sendMessage: () => Promise.reject(new Error('timed out after 20s'))}}});
    c.self = c;
    Object.assign(c, {overlayEl: () => null, notePanelState() {}, closePanel() {}, getOverlayRoot: () => root,
        defaultPanelTop: () => 4, bgLogAlways() {}, loadSiteValues: async () => {}});
    vm.runInContext('let overlayOpenGen = 0;\n' +
        ['uiText', 'placeholderFailed', 'toggleOverlay'].map(n => declSrc(cs, n)).join('\n'), c);
    (async () => {
        const run = vm.runInContext('toggleOverlay()', c);
        const ph = root.kids[0];
        ok('VIS-PANELFRAME-9: the opening placeholder is in the panel language',
           ph?.textContent === de['panel.boot.starting'] && /^Mephisto - /.test(ph.textContent), ph?.textContent);
        c.slowFn?.();
        ok('VIS-PANELFRAME-9: so is the slow-worker text', ph?.textContent === de['panel.boot.slow'], ph?.textContent);
        await run;
        ok('VIS-PANELFRAME-9: the start failure is translated with the reason filled in',
           ph?.textContent === tr('panel.boot.failed_start', '', {why: 'timed out after 20s'}) && /timed out after 20s/.test(ph.textContent)
           && !/could not start/.test(ph.textContent), ph?.textContent);
        // the bad-assets path
        root.kids = [];
        c.chrome.runtime.sendMessage = async () => ({error: 'no html'});
        await vm.runInContext('toggleOverlay()', c);
        ok('CONTENT1-VIS-7: the load failure is translated, with and without a reason',
           root.kids[0]?.textContent === tr('panel.boot.failed_load_why', '', {why: 'no html'}), root.kids[0]?.textContent);
        root.kids = [];
        c.chrome.runtime.sendMessage = async () => ({});
        await vm.runInContext('toggleOverlay()', c);
        ok('CONTENT1-VIS-7: ...and the plain load failure', root.kids[0]?.textContent === de['panel.boot.failed_load'], root.kids[0]?.textContent);
    })().catch(e => { fails++; console.log('FAIL VIS-PANELFRAME-9: toggleOverlay threw  (got ' + JSON.stringify(String(e)) + ')'); });
    // no table at all: the English default still gets its reason, never a raw "{why}"
    const c2 = vm.createContext({});
    c2.self = c2;
    vm.runInContext(declSrc(cs, 'uiText'), c2);
    const raw = vm.runInContext("uiText('panel.boot.failed_start', 'could not start: {why}.', {why: 'boom'})", c2);
    ok('VIS-PANELFRAME-9: the English fallback fills the reason in', raw === 'could not start: boom.', raw);
    // the grip, relabelled with the bar on a language switch
    const c3 = vm.createContext({PANEL_OVERLAY_ID: 'mephisto-overlay', MephistoI18n: {t: tr}});
    c3.self = c3;
    c3.overlayEl = () => null;
    vm.runInContext(['uiText', 'BAR_LABELS', 'labelPanelBar'].map(n => declSrc(cs, n)).join('\n'), c3);
    const parts = {};
    c3.scope = {querySelector: (sel) => (parts[sel] = parts[sel] || el('div'))};
    vm.runInContext('labelPanelBar(scope)', c3);
    ok('VIS-I18N-13: the resize grip is named in the panel language', parts['.mephisto-overlay-grip']?.title === de['panel.grip.resize'],
       parts['.mephisto-overlay-grip']?.title);
    ok('VIS-I18N-13: the built grip carries the class labelPanelBar finds, and its text at build time',
       /grip\.className = 'mephisto-overlay-grip';\s*grip\.title = uiText\('panel\.grip\.resize'/.test(declSrc(cs, 'makeResizeGrip')));
    ok('VIS-PANELFRAME-9: the drag-select hint is looked up, not an English literal',
       /hint\.textContent = uiText\('panel\.drag_hint', /.test(declSrc(cs, 'startDragSelect')));
    // every locale has every key, with the reason slot kept
    const keys = ['panel.grip.resize', 'panel.boot.starting', 'panel.boot.slow', 'panel.boot.failed_start',
        'panel.boot.failed_load', 'panel.boot.failed_load_why', 'panel.drag_hint'];
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const bad = [];
    for (const f of fs.readdirSync(ROOT + '/src/i18n/locales')) {
        const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
        for (const k of keys) {
            if (typeof d[k] !== 'string' || (f !== 'en.json' && d[k] === en[k] && k !== 'panel.grip.resize')
                || (/\{why\}/.test(en[k]) !== /\{why\}/.test(d[k]))) bad.push(f + ':' + k);
        }
    }
    ok('VIS-PANELFRAME-9: all 14 locales carry the frame texts, translated, with {why} kept', bad.length === 0, bad);
}

// ---- audit 3.1.343 CONTENT1-VIS-18: the title-bar buttons and the badge answer a hover ----
// They gave no hover feedback: a plain :hover rule loses to the buttons' inline background:none, so
// the tint must be !important (rig: the Minimize hover background went from transparent to the tint).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({RESTORE_BADGE_ID: 'mephisto-restore-badge'});
    vm.runInContext(declSrc(cs, 'BAR_FOCUS_CSS') + '\nglobalThis.css = BAR_FOCUS_CSS;', c);
    const rules = [...c.css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(m => ({sel: m[1].trim(), body: m[2]}));
    const hovered = (sel) => rules.find(r => r.sel.split(',').map(x => x.trim()).includes(sel) && /background:[^;]*!important/.test(r.body));
    ok('CONTENT1-VIS-18: each bar button has a hover tint that beats its inline background',
       ['.mephisto-overlay-compact:hover', '.mephisto-overlay-min:hover', '.mephisto-overlay-close:hover'].every(hovered), rules.map(r => r.sel));
    ok('CONTENT1-VIS-18: so does the restore badge', !!hovered('#mephisto-restore-badge:hover'), rules.map(r => r.sel));
}

// ---- audit 3.1.343 VIS-OVERLAYS-17 / VIS-PANELFRAME-8 / CONTENT1-VIS-9: the cut title-bar status has a tooltip ----
// The bar fits about 45 characters at the default width, so "X is not a variant this engine has - the
// analysis below is standard chess" lost its second half to the ellipsis, with no way to read it.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const obs = [];
    const c = vm.createContext({MutationObserver: class { constructor(f) { this.f = f; obs.push(this); } observe(el, o) { this.el = el; this.o = o; } }});
    vm.runInContext(declSrc(cs, 'mirrorStatusTitle'), c);
    const el = {textContent: ' No Chess Game Detected ', title: ''};
    c.el = el;
    vm.runInContext('mirrorStatusTitle(el)', c);
    ok('VIS-PANELFRAME-8: the status starts with its text as the tooltip', el.title === 'No Chess Game Detected', el.title);
    const long = 'Racing Kings is not a variant this engine has - the analysis below is standard chess';
    el.textContent = long;
    obs.forEach(o => o.f());
    ok('VIS-OVERLAYS-17: a new status (innerText replaces the text node) updates the tooltip',
       el.title === long && obs.length === 1 && obs[0].el === el && obs[0].o.childList && obs[0].o.characterData && obs[0].o.subtree, el.title);
    ok('CONTENT1-VIS-9: the status moved into the title bar is the one mirrored',
       /barSlot\.appendChild\(barStatus\);\s*mirrorStatusTitle\(barStatus\);/.test(declSrc(cs, 'movePanelStatusIntoBar')));
}

// ---- audit 3.1.343 VIS-PANELFRAME-3: a compact panel parked low does not jump up on a page load ----
// popup.js applies Compact only after its own config await, so the first resizePanelBox sized the box at
// the full 646 px, keepPanelInView moved it up to fit, and nothing moved it back once it shrank to 280.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const STOP = new Error('built');
    const run = async (stored, before) => {
        class El { constructor() { this.style = {}; this.isConnected = true; } remove() {} appendChild() {} }
        let seen = null, cacheIn = false;
        const c = vm.createContext({console: {warn() {}}, Date, setTimeout, clearTimeout, Promise, Error, JSON,
            document: {createElement: () => new El()},
            // the cache fills a tick after the assets: the panel must wait for it, not read it empty
            MephistoConfig: {ready: new Promise(r => setTimeout(() => { cacheIn = true; r(); }, 5)),
                             get: (k) => (k === 'compact' && cacheIn ? stored : null)},
            self: {MephistoPanel: {}},
            chrome: {runtime: {sendMessage: (m) => m.getPanelAssets ? Promise.resolve({html: '<div></div>'}) : undefined}},
            overlayEl: () => null, notePanelState() {}, getOverlayRoot: () => new El(), bgLogAlways() {}, loadSiteValues: async () => {},
            defaultPanelTop: () => 4});
        vm.runInContext(`const PANEL_OVERLAY_ID = "p"; const LANG_WAIT_MS = 1; let overlayOpenGen = 0; let panelCompact = ${before};\n` +
            'function readOverlayBox() { globalThis.seen = panelCompact; throw globalThis.STOP; }\n' +
            declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'toggleOverlay'), c);
        c.STOP = STOP;
        try { await vm.runInContext('toggleOverlay()', c); } catch (e) { if (e !== STOP) throw e; }
        seen = c.seen;
        return seen;
    };
    (async () => {
        const on = await run('true', false), off = await run('false', true), unset = await run(null, true);
        ok('VIS-PANELFRAME-3: a stored Compact is in force before the box is built and first sized', on === true, on);
        ok('VIS-PANELFRAME-3: ...and an Off (or unset) one too, over a value left from an earlier open', off === false && unset === false, [off, unset]);
        const tog = declSrc(cs, 'toggleOverlay');
        ok('VIS-PANELFRAME-3: the compact read comes before the first resizePanelBox',
           tog.indexOf("MephistoConfig.get('compact')") > 0 && tog.indexOf("MephistoConfig.get('compact')") < tog.indexOf('resizePanelBox()'));
    })().catch(e => { fails++; console.log('FAIL VIS-PANELFRAME-3 checks threw: ' + (e && e.stack || e)); });
}

// ---- the panel frame's builders, run on a fake DOM: the title bar, the status line moved into it, the grip ----
// toggleOverlay's own runs stop before the build, so these are the only runs of that code.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const {fakePage} = require('../fake-page');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const P = fakePage('');
    const c = vm.createContext({document: P.doc, self: {}, MutationObserver: function () { return {observe() {}}; }, String});
    vm.runInContext(['BAR_LABELS', 'uiText', 'labelPanelBar', 'mirrorStatusTitle', 'buildPanelBar', 'movePanelStatusIntoBar', 'makeResizeGrip']
        .map(n => declSrc(cs, n)).join('\n') + '\nthis.build = buildPanelBar; this.move = movePanelStatusIntoBar; this.grip = makeResizeGrip;', c);
    const bar = c.build();
    const btns = ['mephisto-overlay-compact', 'mephisto-overlay-min', 'mephisto-overlay-close'].map(k => bar.querySelector('.' + k));
    ok('OVERLAY-BUILD: the bar holds the slot and the three buttons, each labelled for a screen reader',
       !!bar.querySelector('.mephisto-bar-slot') && btns.every(b => b && b.tag === 'button' && b.getAttribute('aria-label') && b.title), btns.map(b => b && b.title));
    const body = P.doc.createElement('div');
    body.innerHTML = '<div id="game-detection">Live game</div><span id="engine-health"></span>';
    c.move(bar, body);
    const slot = bar.querySelector('.mephisto-bar-slot');
    const health = slot.querySelector('#engine-health');
    ok('OVERLAY-BUILD: the status line and the health dot move into the bar slot, and the body is marked as their host',
       !!slot.querySelector('#game-detection') && !!health && !body.querySelector('#game-detection') && body.classes.has('mephisto-bar-host'));
    ok('...the dot is set property by property (7 px, static), never with an inline background',
       !!health && health.style.width === '7px' && health.style.position === 'static' && !('background' in health.style), health && health.style);
    const lone = P.doc.createElement('div');
    c.move(bar, lone);
    ok('...and a panel without them leaves the body unmarked', !lone.classes.has('mephisto-bar-host'));
    const grip = c.grip();
    ok('OVERLAY-BUILD: the grip is the corner handle with its translated title', grip.className === 'mephisto-overlay-grip' && grip.title === 'Resize' && /nwse-resize/.test(grip.style.cssText));
}

// ---- audit 3.1.343 VIS-PANELFRAME-6: the grip can enlarge a panel on the window's right edge ----
// The width followed the mouse's x only, so a grip on the right edge (Dock Right, the fresh-install
// spot) in a maximized window could only shrink the panel: the mouse cannot go further right.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const g = vm.createContext({POPUP_W: 568, window: {innerWidth: 1500}, panelViewH: () => 950});
    vm.runInContext(declSrc(cs, 'gripResizeW'), g);
    // a 454 px panel at right 1500 (the window edge), top 64, frame 646 tall: the grip sits at x 1500
    g.at = {fromX: 1495, fromY: 565, startW: 454, top: 64, right: 1500};
    const down = vm.runInContext('gripResizeW(at, 1495, 665, 646)', g);
    ok('VIS-PANELFRAME-6: on the right edge, 100 px down grows the panel so its bottom follows the mouse',
       down === 454 + Math.round(100 * 568 / 646), down);
    ok('VIS-PANELFRAME-6: ...100 px up shrinks it, and sideways alone does nothing',
       vm.runInContext('gripResizeW(at, 1495, 465, 646)', g) === 454 - Math.round(100 * 568 / 646)
       && vm.runInContext('gripResizeW(at, 1300, 565, 646)', g) === 454);
    g.at.right = null;
    ok('VIS-PANELFRAME-6: a panel away from the edge still follows the mouse across',
       vm.runInContext('gripResizeW(at, 1395, 565, 646)', g) === 354 && vm.runInContext('gripResizeW(at, 1495, 665, 646)', g) === 454);
    const tog = declSrc(cs, 'toggleOverlay');
    ok('VIS-PANELFRAME-6: a docked-right panel or one touching the right edge keeps that edge while it grows',
       /right: panelDock === 'right' \|\| rect\.right >= vw - 1 \? rect\.right : null\}/.test(tog)
       && /if \(resizeAt\.right !== null\) wrap\.style\.left = `\$\{Math\.round\(resizeAt\.right - w\)\}px`;/.test(tog));
}

// ---- audit 3.1.343: a rig for the panel's title-bar drag and grip resize ----
// The listener section of toggleOverlay, run as it is on stub elements: the wrap's rect comes from
// its inline left/top/width (or right: 0px), events go to the bar, the grip or the window.
function panelDragRig(opts = {}) {
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const tog = declSrc(cs, 'toggleOverlay');
    const a = tog.indexOf('    // corner-drag resize');
    const b = tog.indexOf('    applyPanelStyle();\n    // the size first');
    if (a < 0 || b < a) throw new Error('panelDragRig: the drag and resize listeners moved');
    const vw = opts.vw ?? 1500, vh = opts.vh ?? 950;
    const winL = {};
    class El {
        constructor(cls, parent) { this.className = cls; this.parent = parent || null; this.style = {}; this.on = {}; }
        addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); }
        get classList() { return {contains: (k) => this.className.split(' ').includes(k)}; }
        closest(sel) {
            const ks = sel.split(',').map(s => s.trim().replace(/^\./, ''));
            for (let n = this; n; n = n.parent) if (ks.some(k => n.classList.contains(k))) return n;
            return null;
        }
    }
    const wrap = new El('wrap');
    wrap.style = {left: `${opts.left ?? 400}px`, top: `${opts.top ?? 100}px`, width: `${opts.width ?? 454}px`, height: '540px'};
    if (opts.dock === 'right') Object.assign(wrap.style, {left: 'auto', right: '0px'});
    if (opts.dock === 'left') wrap.style.left = '0px';
    wrap.getBoundingClientRect = () => {
        const w = parseFloat(wrap.style.width), h = parseFloat(wrap.style.height);
        const left = wrap.style.right === '0px' ? vw - w : parseFloat(wrap.style.left);
        const top = parseFloat(wrap.style.top);
        return {left, top, width: w, height: h, right: left + w, bottom: top + h};
    };
    const bar = new El('bar', wrap), frame = new El('mephisto-panel-box', wrap), grip = new El('mephisto-overlay-grip', wrap);
    frame.style = {height: '646px'};
    const btn = {};
    for (const k of ['compact', 'min', 'close']) btn[k] = new El('mephisto-overlay-' + k, bar);
    btn.glyph = new El('mephisto-bar-glyph', btn.compact);
    btn.hint = new El('mephisto-bar-hk', btn.min);
    btn.slot = new El('mephisto-bar-slot', bar);
    const state = {saved: 0, badge: false, styled: 0, styleChanged: 0};
    const c = {
        console, POPUP_W: 568, RESTORE_BADGE_ID: 'badge', panelDock: opts.dock || 'free',
        wrap, frame, grip, bar, signal: {},
        window: {innerWidth: vw, innerHeight: vh, addEventListener: (t, f) => { (winL[t] = winL[t] || []).push(f); }},
        document: {documentElement: {clientWidth: vw, clientHeight: vh}},
        panelViewH: () => vh, panelH: () => 646,
        overlayEl: (id) => (id === 'badge' && state.badge ? {} : null),
        saveOverlayBox: () => { state.saved++; },
        applyPanelStyle: () => { state.styled++; },
        self: {MephistoPanel: {panelStyleChanged: () => { state.styleChanged++; }}},
    };
    vm.createContext(c);
    vm.runInContext(declSrc(cs, 'gripResizeW') + '\n' + declSrc(cs, 'panelPress') +
        '\n(() => { let scale = 0.8;\n' + tog.slice(a, b) + '\n})();', c);
    const ev = (x, y, extra) => Object.assign({clientX: x, clientY: y, button: 0, ctrlKey: false,
        preventDefault() {}, stopPropagation() {}}, extra);
    let at = [0, 0];
    return {
        c, wrap, frame, bar, grip, btn, state,
        rect: () => wrap.getBoundingClientRect(),
        // a press on target (a bar child bubbles to the bar's listener; the grip has its own)
        down(target, x, y, extra) {
            at = [x, y];
            const e = ev(x, y, Object.assign({target}, extra));
            for (const f of (target === grip ? grip.on : bar.on).mousedown || []) f(e);
        },
        move(x, y) { at = [x, y]; for (const f of winL.mousemove || []) f(ev(x, y)); },
        up() { for (const f of winL.mouseup || []) f(ev(at[0], at[1])); },
    };
}

// ---- audit 3.1.343 VIS-PANELFRAME-5: a right-click or Ctrl+click on the bar or grip starts nothing ----
// On macOS the context menu opens on mousedown and takes the mouseup, so a drag begun by it never
// ended: the panel followed the bare mouse and its content could not be clicked.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    for (const [how, extra] of [['right-click', {button: 2}], ['Ctrl+click', {ctrlKey: true}]]) {
        const r = panelDragRig({left: 400, top: 100});
        r.down(r.btn.slot, 500, 110, extra);
        r.move(700, 300);
        ok(`VIS-PANELFRAME-5: a ${how} on the title bar does not start a drag`,
           r.rect().left === 400 && r.rect().top === 100 && r.frame.style.pointerEvents !== 'none', [r.rect().left, r.frame.style.pointerEvents]);
        const g = panelDragRig({left: 400, top: 100, width: 454});
        g.down(g.grip, 850, 630, extra);
        g.move(950, 700);
        ok(`VIS-PANELFRAME-5: a ${how} on the grip does not start a resize`,
           g.rect().width === 454 && g.frame.style.pointerEvents !== 'none', [g.rect().width, g.frame.style.pointerEvents]);
    }
    const r = panelDragRig({left: 400, top: 100});
    r.down(r.btn.slot, 500, 110);
    r.move(600, 210);
    r.up();
    ok('VIS-PANELFRAME-5: a left-button drag still moves the panel', r.rect().left === 500 && r.rect().top === 200 && r.state.saved === 1,
       [r.rect().left, r.rect().top, r.state.saved]);
}

// ---- audit 3.1.343 VIS-PANELFRAME-4: a press on a bar button, glyph or hint included, is no drag ----
// The drag moved the panel under the cursor, so the mouseup and the click landed on the button it
// started on: dragging from the compact glyph toggled Compact, from the shortcut hint minimized.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    for (const k of ['compact', 'glyph', 'min', 'hint', 'close']) {
        const r = panelDragRig({left: 400, top: 100});
        r.down(r.btn[k], 800, 110);
        r.move(700, 300);
        r.up();
        ok(`VIS-PANELFRAME-4: a press on the bar's ${k} does not drag the panel`,
           r.rect().left === 400 && r.rect().top === 100 && r.state.saved === 0, [r.rect().left, r.rect().top]);
    }
    const r = panelDragRig({left: 400, top: 100});
    r.down(r.bar, 300 + 400, 110);
    r.move(600, 300);
    ok('VIS-PANELFRAME-4: the bar itself still drags', r.rect().left === 300 && r.rect().top === 290, [r.rect().left, r.rect().top]);
}

// ---- audit 3.1.343 VIS-PANELFRAME-2: a drag keeps the panel inside the window across ----
// Chrome keeps sending mousemove past the window's edge while the button is held: only the top was
// clamped, so a drag out to either side dropped the whole panel, title bar included, out of sight.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    let r = panelDragRig({left: 400, top: 100, width: 454, vw: 1500});
    r.down(r.btn.slot, 820, 110);
    r.move(-300, 110);
    r.up();
    ok('VIS-PANELFRAME-2: dragged past the left edge, the panel stops at 0', r.rect().left === 0, r.rect().left);
    r = panelDragRig({left: 400, top: 100, width: 454, vw: 1500});
    r.down(r.btn.slot, 500, 110);
    r.move(2600, 110);
    r.up();
    ok('VIS-PANELFRAME-2: dragged past the right edge, its right edge stops at the window\'s', r.rect().right === 1500, r.rect().right);
    r = panelDragRig({left: 400, top: 100, width: 454, vw: 1500});
    r.down(r.btn.slot, 500, 110);
    r.move(700, 110);
    ok('VIS-PANELFRAME-2: a drag inside the window still follows the mouse', r.rect().left === 600, r.rect().left);
}

// ---- audit 3.1.343 CONTENT1-RARE-10: a drag or grip resize ended after a minimize keeps it inert ----
// The minimize hotkey works with the mouse button held. The mouseup then wrote pointer-events auto on
// the frame, and the invisible panel took clicks meant for the board under it until a restore.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    for (const [what, start] of [['drag', (r) => r.down(r.btn.slot, 500, 110)], ['grip resize', (r) => r.down(r.grip, 850, 630)]]) {
        const r = panelDragRig({left: 400, top: 100});
        start(r);
        r.move(560, 200);
        // what minimizeOverlay does to the frame, and its badge
        r.frame.style.pointerEvents = 'none';
        r.state.badge = true;
        r.up();
        ok(`CONTENT1-RARE-10: a ${what} the minimize hotkey interrupted leaves the hidden frame click-through`,
           r.frame.style.pointerEvents === 'none', r.frame.style.pointerEvents);
        const n = panelDragRig({left: 400, top: 100});
        start(n);
        n.move(560, 200);
        n.up();
        ok(`CONTENT1-RARE-10: ...and an ordinary ${what} still makes the panel clickable again`,
           n.frame.style.pointerEvents === 'auto', n.frame.style.pointerEvents);
    }
}

// ---- audit 3.1.343 CONTENT1-VIS-11: a docked panel moved only up or down stays docked ----
// The drag end undocked when the panel's left was not 0, which a right-docked panel never has: every
// vertical move of one set Dock to Free, and it stopped following the window's right edge.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    for (const dock of ['right', 'left']) {
        const r = panelDragRig({dock, top: 100, width: 454, vw: 1500});
        const x = dock === 'right' ? 1200 : 200;
        r.down(r.btn.slot, x, 110);
        r.move(x, 400);
        r.up();
        ok(`CONTENT1-VIS-11: a ${dock}-docked panel moved straight down stays docked ${dock}`,
           r.c.panelDock === dock && r.state.styleChanged === 0 && r.rect().top === 390, [r.c.panelDock, r.rect().top]);
        ok(`CONTENT1-VIS-11: ...and is put back on its edge before the box is saved`, r.state.styled === 1 && r.state.saved === 1,
           [r.state.styled, r.state.saved]);
        const m = panelDragRig({dock, top: 100, width: 454, vw: 1500});
        m.down(m.btn.slot, 700, 110);
        m.move(dock === 'right' ? 400 : 1000, 110);
        m.up();
        ok(`CONTENT1-VIS-11: a ${dock}-docked panel dragged off its edge still undocks`,
           m.c.panelDock === 'free' && m.state.styleChanged === 1, [m.c.panelDock, m.state.styleChanged]);
    }
}

// ---- audit 3.1.343 CONTENT1-RARE-13: the board overlays draw past the board's edge ----
// The move-class badge reaches ~0.06 square past its square, the arrow labels and rank circles past the
// edge ranks. The SVG layer kept the UA's overflow: hidden and cut them flat on the outer files and ranks.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({BOARD_OVERLAY_Z: 5, window: {scrollX: 0, scrollY: 0},
        document: {createElementNS: () => ({style: {}, setAttribute() {}})}});
    vm.runInContext(declSrc(csrc, 'boardSvg'), c);
    const css = vm.runInContext("boardSvg('x', {left: 10, top: 20, width: 600, height: 600})", c).style.cssText;
    ok('CONTENT1-RARE-13: the board overlay SVG lets its badge and labels draw past the board',
       /overflow: visible/.test(css) && /pointer-events: none/.test(css), css);
}

// ---- audit 3.1.343 VIS-OVERLAYS-9: Help Mode shows a drop and the promotion piece on the site's board ----
// The arrows were filtered with UCI_RE alone, so a crazyhouse drop (N@d5) as the best line drew nothing,
// and an under-promotion (e7e8n) drew a bare arrow that read as a pawn push the user then queened.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const drawn = [];
    const c = vm.createContext({JSON, Math, Set, RegExp, String, UCI_RE: /^[a-h][1-8][a-h][1-8][qrbnk]?$/,
        HINT_OVERLAY_ID: 'hint', lastHintKey: null, fourPCHintLogKey: null,
        is4PC: () => false, clickableBoardBounds: () => null, getOrientation: () => 'white', overlayEl: () => null,
        clearHintArrow() {}, bgLogAlways() {}, arrowAlpha: () => 0.8,
        boardGeometry: () => ({bounds: {left: 0, top: 0, width: 800, height: 800}, square: 100,
            squareCenter: (sq) => [(sq.charCodeAt(0) - 97 + 0.5) * 100, (8 - +sq[1] + 0.5) * 100]}),
        boardSvg: () => ({}), getOverlayRoot: () => ({appendChild: (svg) => drawn.push(svg.innerHTML)})});
    vm.runInContext(['DROP_RE', 'HINT_LABEL_Y', 'hintLabelRows', 'hintBadgeInk', 'SQ4', 'hintArrowItems', 'stackHintMarks', 'hintItemSvg', 'drawHintArrows'].map(n => declSrc(csrc, n)).join('\n') + '\nvar userArrowItems = [];', c);
    const draw = (arrows) => { drawn.length = 0; c.lastHintKey = null; c.drawHintArrows(arrows, null); return drawn[0] || ''; };
    let svg = draw([{move: 'N@d5', width: 0.2, color: '#15781b', rank: 1, label: '+1.20'}]);
    ok('VIS-OVERLAYS-9: a crazyhouse drop is drawn as a ring on its square with the piece letter',
       /<circle cx="350" cy="350" r="40" fill="none" stroke="#15781b"/.test(svg) && />N<\/text>/.test(svg)
       && />1<\/text>/.test(svg) && />\+1\.20<\/text>/.test(svg), svg);
    svg = draw([{move: 'e7e8n', width: 0.2, color: '#15781b', rank: 1, label: ''}]);
    ok('VIS-OVERLAYS-9: an under-promotion names its piece at the arrow head',
       /<line /.test(svg) && />=N<\/text>/.test(svg), svg);
    svg = draw([{move: 'e2e4', width: 0.2, color: '#15781b', rank: 1, label: ''}]);
    ok('VIS-OVERLAYS-9: a plain move draws no piece letter', /<line /.test(svg) && !/>=?[PNBRQK]<\/text>/.test(svg), svg);
}

// ---- audit 3.1.343 VIS-OVERLAYS-8: the site board stacks the arrows as the panel does ----
// drawHintArrows reversed the whole list to put line 1 on top, but the PV walk, forced line and
// tablebase pick come BEFORE the engine lines, so they landed on top and covered line 1's rank disc.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const drawn = [];
    const c = vm.createContext({JSON, Math, Set, RegExp, String, UCI_RE: /^[a-h][1-8][a-h][1-8][qrbnk]?$/,
        HINT_OVERLAY_ID: 'hint', lastHintKey: null, fourPCHintLogKey: null,
        is4PC: () => false, clickableBoardBounds: () => null, getOrientation: () => 'white', overlayEl: () => null,
        clearHintArrow() {}, bgLogAlways() {}, arrowAlpha: () => 0.8,
        boardGeometry: () => ({bounds: {left: 0, top: 0, width: 800, height: 800}, square: 100,
            squareCenter: (sq) => [(sq.charCodeAt(0) - 97 + 0.5) * 100, (8 - +sq[1] + 0.5) * 100]}),
        boardSvg: () => ({}), getOverlayRoot: () => ({appendChild: (svg) => drawn.push(svg.innerHTML)})});
    vm.runInContext(['DROP_RE', 'HINT_LABEL_Y', 'hintLabelRows', 'hintBadgeInk', 'SQ4', 'hintArrowItems', 'stackHintMarks', 'hintItemSvg', 'drawHintArrows'].map(n => declSrc(csrc, n)).join('\n') + '\nvar userArrowItems = [];', c);
    // the order draw_moves pushes them in: walk plies, a forced ply, the tablebase pick, lines 1-2, an extra
    c.drawHintArrows([
        {move: 'd7d5', width: 0.1, color: '#walk1', rank: 2, label: '', under: true},
        {move: 'c1g5', width: 0.1, color: '#walk2', rank: 3, label: '', under: true},
        {move: 'f1b5', width: 0.12, color: '#chain', rank: 0, label: '', under: true},
        {move: 'g1f3', width: 0.25, color: '#tb', rank: 0, label: 'TB', under: true},
        {move: 'e2e4', width: 0.2, color: '#line1', rank: 1, label: '+0.30'},
        {move: 'd2d4', width: 0.2, color: '#line2', rank: 2, label: '+0.20'},
        {move: 'c2c4', width: 0.16, color: '#human', rank: 0, label: 'H'},
    ], null);
    const svg = drawn[0] || '';
    const seq = [...svg.matchAll(/<line [^>]*stroke="(#\w+)"/g)].map(m => m[1]);
    ok('VIS-OVERLAYS-8: walk, forced line and tablebase arrows go down first in push order, line 1 last',
       JSON.stringify(seq) === JSON.stringify(['#walk1', '#walk2', '#chain', '#tb', '#human', '#line2', '#line1']), seq);
    ok('VIS-OVERLAYS-8: ...so line 1\'s rank disc is drawn after the walk\'s numbered discs',
       svg.lastIndexOf('fill="#line1" opacity="0.92"') > svg.lastIndexOf('fill="#walk2" opacity="0.92"'), seq);
}

// ---- audit 3.1.343 VIS-OVERLAYS-7: arrows ending on one square share its marks instead of overprinting ----
// Every hint arrow put its rank disc and label at one fixed spot of its target square, so Nxe5 and dxe5
// hid each other's number and smeared their evals together, and a user arrow's eval (Evals on Your
// Arrows) on the hinted square sat 0.06 square from the hint label.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const drawn = {};
    const c = vm.createContext({JSON, Math, Set, RegExp, String, Array, UCI_RE: /^[a-h][1-8][a-h][1-8][qrbnk]?$/,
        HINT_OVERLAY_ID: 'hint', USER_ARROW_OVERLAY_ID: 'user', lastHintKey: null, fourPCHintLogKey: null, userArrowDrawKey: null,
        is4PC: () => false, clickableBoardBounds: () => null, getOrientation: () => 'white', overlayEl: () => null,
        clearHintArrow() {}, bgLogAlways() {}, arrowAlpha: () => 0.8,
        boardGeometry: () => ({bounds: {left: 0, top: 0, width: 800, height: 800}, square: 100,
            squareCenter: (sq) => [(sq.charCodeAt(0) - 97 + 0.5) * 100, (8 - +sq[1] + 0.5) * 100]}),
        boardSvg: (id) => ({id}), getOverlayRoot: () => ({appendChild: (svg) => { drawn[svg.id] = svg.innerHTML; }})});
    vm.runInContext(['DROP_RE', 'HINT_LABEL_Y', 'hintLabelRows', 'hintBadgeInk', 'SQ4', 'hintArrowItems', 'stackHintMarks', 'hintItemSvg', 'drawHintArrows', 'drawUserArrows'].map(n => declSrc(csrc, n)).join('\n') +
        '\nvar userArrowItems = [];', c);
    const texts = (svg) => [...svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)].map(m => [m[3], +m[1], +m[2]]);
    // e5 is at (450, 350): Nxe5 is line 1, dxe5 line 2. Both shafts climb into e5, so the discs go
    // below the head and the labels above it (the mirrored side: a label below sat on its own shaft).
    c.drawHintArrows([{move: 'f3e5', width: 0.2, color: '#a', rank: 1, label: '+1.20'},
                      {move: 'd4e5', width: 0.2, color: '#b', rank: 2, label: '-0.35'}], null);
    const t = texts(drawn.hint || '');
    const at = (s) => t.find(x => x[0] === s) || [s, NaN, NaN];
    ok('VIS-OVERLAYS-7: two rank discs on one square sit side by side, line 1 on the left',
       at('1')[1] < at('2')[1] && Math.abs(at('2')[1] - at('1')[1]) >= 34 && at('1')[2] === at('2')[2] && at('1')[2] === 384, t);
    ok('VIS-OVERLAYS-7: ...and their evals take one row each, line 1 nearest the arrow head',
       at('+1.20')[2] === 314 && at('-0.35')[2] === 284 && at('+1.20')[1] === 450 && at('-0.35')[1] === 450, t);
    c.drawUserArrows([{move: 'f3e5', label: '+1.1'}, {move: 'g1f3', label: '+0.2'}]);
    let u = texts(drawn.user || '');
    ok('VIS-OVERLAYS-7: a user arrow\'s eval on the hinted square goes under the hint discs; elsewhere it keeps its spot',
       u.find(x => x[0] === '+1.1')?.[2] === 416 && u.find(x => x[0] === '+0.2')?.[2] === 586, u);
    c.drawHintArrows([{move: 'f3e4', width: 0.2, color: '#a', rank: 1, label: '+1.20'}], null);
    u = texts(drawn.user || '');
    ok('VIS-OVERLAYS-7: a new hint set moves the user label at once, without the 400 ms poll',
       u.find(x => x[0] === '+1.1')?.[2] === 386, u);
    // a shaft from above (e7e5): disc above, label rows below, and a user label under those rows
    c.drawHintArrows([{move: 'e7e5', width: 0.2, color: '#a', rank: 1, label: '+0.5'}, {move: 'd6e5', width: 0.2, color: '#b', rank: 2, label: '+0.1'}], null);
    const t2 = texts(drawn.hint || ''), at2 = (s) => t2.find(x => x[0] === s) || [s, NaN, NaN];
    c.drawUserArrows([{move: 'f3e5', label: '+1.1'}]);
    u = texts(drawn.user || '');
    ok('VIS-OVERLAYS-7: from above, the discs sit over the head and the labels stack below it, the user label under them',
       at2('1')[2] === 316 && at2('+0.5')[2] === 386 && at2('+0.1')[2] === 416 && u.find(x => x[0] === '+1.1')?.[2] === 446, [t2, u]);
    // e1 sits on the bottom edge (centre y 750 of 800): row 0 fits at 786, row 1 folds back in, not onto 786
    c.drawHintArrows([{move: 'e2e1', width: 0.2, color: '#a', rank: 1, label: '+0.5'}, {move: 'd2e1', width: 0.2, color: '#b', rank: 2, label: '+0.1'}], null);
    const t3 = texts(drawn.hint || ''), at3 = (s) => t3.find(x => x[0] === s) || [s, NaN, NaN];
    ok('VIS-OVERLAYS-7: on an edge square the second label row folds back inward instead of overprinting the first',
       at3('+0.5')[2] === 786 && at3('+0.1')[2] === 756, t3);
}

// ---- audit 3.1.343 CONTENT1-VIS-5: the opponent-mistake toast follows the panel's language ----
// OPP_ALERT_STYLE held the English class words and the title was built as "Opponent <word>", so every
// toast was English over a translated panel.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    let placed = null;
    const mk = (table) => vm.createContext({window: {}, Number, JSON, String,
        self: {MephistoI18n: {t: (k, d, v) => String(table[k] ?? d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? String(v[n]) : m))}},
        clickableBoardBounds: () => ({left: 0, top: 0, width: 400, height: 400}),
        overlayEl: () => null, getOverlayRoot: () => ({appendChild: (el) => { placed = el; }}),
        document: {createElement: () => ({style: {}, innerHTML: '', remove() {}})},
        requestAnimationFrame: () => {}, setTimeout: () => 0, clearTimeout: () => {},
        OPP_ALERT_ID: 'opp', BOARD_OVERLAY_Z: 9, oppAlertTimer: null});
    const run = (table, label) => {
        const c = mk(table);
        placed = null;
        vm.runInContext(declSrc(cs, 'OPP_ALERT_STYLE') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'showOppAlert') + '\n'
            + `showOppAlert(${JSON.stringify(label)}, 14, 'Nf6', 'g8f6')`, c);
        return placed ? placed.innerHTML : '';
    };
    for (const k of ['inaccuracy', 'mistake', 'miss', 'blunder']) {
        const html = run(de, k);
        ok(`CONTENT1-VIS-5 (3.1.343): the ${k} toast title is German in German`,
           !!de['panel.opp_alert.' + k] && html.includes(de['panel.opp_alert.' + k]) && !/Opponent/.test(html), html);
    }
    const enHtml = run(en, 'miss');
    ok('CONTENT1-VIS-5 (3.1.343): English keeps "Opponent Miss" and the drop',
       enHtml.includes('\u26a0 Opponent Miss (\u221214%)'), enHtml);
    ok('CONTENT1-VIS-5 (3.1.343): with no string table loaded the English title still shows',
       run({}, 'blunder').includes('Opponent Blunder'), run({}, 'blunder'));
}

// ---- audit 3.1.343 CONTENT1-RARE-14: Live Stats and the eval graph's phase labels follow the panel's language ----
// The strip's side names, "clean" and the English plural rule, and the graph's Opening / Middlegame /
// Endgame were English literals beside a translated panel.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const i18n = (table) => table ? {MephistoI18n: {t: (k, d, v) => String(table[k] ?? d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? String(v[n]) : m))}} : {};
    const NOTABLE = ['blunder', 'miss', 'mistake', 'inaccuracy', 'brilliant', 'great'];
    const strip = (table, white, black) => {
        const box = {style: {}, innerHTML: ''};
        const c = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
            window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
            document: {createElement: () => box}});
        c.self = Object.assign(i18n(table), {MephistoClassify: {CLASS_NOTABLE: NOTABLE}});
        const side = (o) => Object.assign({moves: 10, accuracy: 71, best: 7, inaccuracy: 0, mistake: 0, blunder: 0, counts: {}}, o);
        vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats'), c);
        c.drawLiveStats({plies: 20, white: side(white), black: side(black)}, {left: 0, top: 0, width: 400, height: 400});
        return box.innerHTML.replace(/<[^>]+>/g, '');
    };
    const de = loc('de'), ru = loc('ru'), en = loc('en');
    const w = {counts: {blunder: 2, miss: 1, inaccuracy: 3}}, b = {counts: {good: 4}};
    ok('CONTENT1-RARE-14 (3.1.343): the Live Stats strip is German in German',
       strip(de, w, b) === 'Weiß 71% · 2 grobe Fehler · 1 verpasste Chance · 3 UngenauigkeitenSchwarz 71% · fehlerfrei', strip(de, w, b));
    ok('CONTENT1-RARE-14 (3.1.343): ...Russian takes its own word order for a plural count',
       strip(ru, w, b) === 'Белые 71% · грубые ошибки: 2 · 1 упущенный шанс · неточности: 3Чёрные 71% · без ошибок', strip(ru, w, b));
    const engl = 'White 71% · 2 blunders · 1 miss · 3 inaccuraciesBlack 71% · clean';
    ok('CONTENT1-RARE-14 (3.1.343): ...English reads as before, with the table and without one',
       strip(en, w, b) === engl && strip(null, w, b) === engl, [strip(en, w, b), strip(null, w, b)]);
    ok('CONTENT1-RARE-14 (3.1.343): every Live Stats class has both count forms in every language',
       ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'].every(l => { const t = loc(l);
           return NOTABLE.every(k => /\{n\}/.test(t[`panel.live.${k}_one`] || '') && /\{n\}/.test(t[`panel.live.${k}_many`] || '')); }));
    // the eval graph's phase labels
    const graph = (table) => {
        const box = {style: {}, innerHTML: ''};
        const c = vm.createContext({EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1, Math, Number,
            window: {scrollX: 0, scrollY: 0}, overlayEl: () => box, getOverlayRoot: () => ({appendChild() {}}),
            document: {createElement: () => box}, self: i18n(table)});
        vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawEvalHistory'), c);
        c.drawEvalHistory(Array.from({length: 60}, () => 0.5), {left: 0, top: 0, width: 400, height: 400}, false, {mid: 20, end: 40});
        return (box.innerHTML.match(/<text[^>]*>([^<]*)<\/text>/g) || []).map(t => t.replace(/<[^>]+>/g, ''));
    };
    ok('CONTENT1-RARE-14 (3.1.343): the eval graph names the phases in German',
       JSON.stringify(graph(de)) === '["Eröffnung","Mittelspiel","Endspiel"]', graph(de));
    ok('CONTENT1-RARE-14 (3.1.343): ...and in English without a table',
       JSON.stringify(graph(null)) === '["Opening","Middlegame","Endgame"]', graph(null));
}

// ---- audit 3.1.343 VIS-OVERLAYS-11 / CONTENT1-VIS-14: the board overlays' text meets WCAG AA ----
// White on the amber Mistake toast was 2.8:1; the Live Stats blunder / great words were ~3.5:1 under a
// .85 opacity; the eval graph's 10px phase labels were 4.3:1. Each is measured here from the real
// render with the real classifier colours, so a later colour change is caught too.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const rgb = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
    const lum = (c) => { const l = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        const [r, g, b] = typeof c === 'string' ? rgb(c) : c; return 0.2126 * l(r) + 0.7152 * l(g) + 0.0722 * l(b); };
    const blend = (fg, bg, a) => rgb(fg).map((v, i) => v * a + rgb(bg)[i] * (1 - a));
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    // the toast: title and the 0.92-opacity move line against its own background
    let placed = null;
    for (const k of ['inaccuracy', 'mistake', 'miss', 'blunder']) {
        const c = vm.createContext({window: {}, Number, JSON, String, self: {},
            clickableBoardBounds: () => ({left: 0, top: 0, width: 400, height: 400}),
            overlayEl: () => null, getOverlayRoot: () => ({appendChild: (el) => { placed = el; }}),
            document: {createElement: () => ({style: {}, innerHTML: '', remove() {}})},
            requestAnimationFrame: () => {}, setTimeout: () => 0, clearTimeout: () => {},
            OPP_ALERT_ID: 'opp', BOARD_OVERLAY_Z: 9, oppAlertTimer: null});
        placed = null;
        vm.runInContext(declSrc(cs, 'OPP_ALERT_STYLE') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'showOppAlert') + '\n'
            + `showOppAlert(${JSON.stringify(k)}, 14, 'Nf6', 'g8f6')`, c);
        const css = placed ? placed.style.cssText : '';
        const bg = (css.match(/background: (#[0-9a-f]{6})/i) || [])[1], fg = (css.match(/[^-]color: (#[0-9a-f]{6}|#fff)\b/i) || [])[1];
        const fg6 = fg === '#fff' ? '#ffffff' : fg;
        const title = bg && fg6 ? ratio(fg6, bg) : 0, move = bg && fg6 ? ratio(blend(fg6, bg, 0.92), bg) : 0;
        ok(`VIS-OVERLAYS-11 (3.1.343): the ${k} toast text is >= 4.5:1 (title and move line)`,
           title >= 4.5 && move >= 4.5 && /opacity:0\.92/.test(placed.innerHTML), [bg, fg, +title.toFixed(2), +move.toFixed(2)]);
    }
    // the Live Stats strip: every notable class word against the strip, with any opacity on the way
    const C = vm.createContext({});
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), C);
    const MC = vm.runInContext('MephistoClassify', C);
    const box = {style: {}, innerHTML: ''};
    const sc = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
        window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
        document: {createElement: () => box}, self: {MephistoClassify: MC}});
    vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats'), sc);
    const counts = Object.fromEntries(MC.CLASS_NOTABLE.map(k => [k, 1]));
    const side = (o) => Object.assign({moves: 10, accuracy: 71, best: 7, inaccuracy: 0, mistake: 0, blunder: 0}, o);
    // three named per side, so 7 classes (Tricky since lane 11) take two draws: three each, then the rest
    const notable = MC.CLASS_NOTABLE;
    const pick = (ks) => Object.fromEntries(ks.map(k => [k, counts[k]]));
    const colours = [];
    for (const [w, b] of [[notable.slice(0, 3), notable.slice(3, 6)], [notable.slice(6), []]]) {
        box.innerHTML = '';
        sc.drawLiveStats({plies: 20, white: side({counts: pick(w)}), black: side({counts: pick(b)})},
                         {left: 0, top: 0, width: 400, height: 400});
        colours.push(...[...box.innerHTML.matchAll(/color:(#[0-9a-f]{6})">([^<]+)</gi)].map(m => [m[2], m[1]]));
    }
    const stripBg = (box.style.cssText || '').match(/background: (#[0-9a-f]{6})/i)?.[1] || '#262421';
    const opac = box.innerHTML.match(/opacity:\s*([\d.]+)/);
    const a = opac ? Number(opac[1]) : 1;
    const worst = colours.map(([w, col]) => [w, +ratio(blend(col, stripBg, a), stripBg).toFixed(2)]).filter(([, r]) => r < 4.5);
    ok('VIS-OVERLAYS-11 (3.1.343): every Live Stats class word is >= 4.5:1 on the strip',
       colours.length === notable.length && worst.length === 0, {n: colours.length, worst});
    // the eval graph's phase labels against the graph's background
    const gbox = {style: {}, innerHTML: ''};
    const gc = vm.createContext({EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1, Math, Number,
        window: {scrollX: 0, scrollY: 0}, overlayEl: () => gbox, getOverlayRoot: () => ({appendChild() {}}),
        document: {createElement: () => gbox}, self: {}});
    vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawEvalHistory'), gc);
    gc.drawEvalHistory(Array.from({length: 60}, () => 0.5), {left: 0, top: 0, width: 400, height: 400}, false, {mid: 20, end: 40});
    const gBg = (gbox.style.cssText || '').match(/background: (#[0-9a-f]{6})/i)?.[1] || '#262421';
    const fills = [...gbox.innerHTML.matchAll(/<text[^>]*fill="(#[0-9a-f]{6})"/gi)].map(m => m[1]);
    ok('VIS-OVERLAYS-11 (3.1.343): the eval graph phase labels are >= 4.5:1',
       fills.length === 3 && fills.every(f => ratio(f, gBg) >= 4.5), fills.map(f => +ratio(f, gBg).toFixed(2)));
}
// ---- audit 3.1.343 SHOT-LIVE-2: the site eval bar never starts off the page when the board hugs the left edge ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const mkEl = () => {
        const kids = [];
        return {style: {}, id: '', className: '', textContent: '', kids, append: (...k) => kids.push(...k),
            querySelector: (sel) => kids.find(k => '.' + k.className === sel) || null};
    };
    let placed = {}, bounds = null;
    const c = vm.createContext({window: {scrollX: 0, scrollY: 0}, Math,
        getOrientation: () => 'white', clickableBoardBounds: () => bounds,
        clearEvalBar: () => {}, drawEvalHistory: () => {}, drawLiveStats: () => {},
        overlayEl: (id) => placed[id] || null, getOverlayRoot: () => ({appendChild: (el) => { placed[el.id] = el; }}),
        document: {createElement: mkEl, documentElement: {clientWidth: 1024}},
        EVALBAR_OVERLAY_ID: 'bar', BOARD_OVERLAY_Z: 9});
    vm.runInContext(declSrc(s, 'overlayBox') + '\n' + declSrc(s, 'drawEvalBar'), c);
    const leftAt = (b, sx = 0, vw = 1024) => {
        bounds = b; c.window.scrollX = sx; c.document.documentElement.clientWidth = vw;
        vm.runInContext("drawEvalBar({frac: 0.6, text: '0.3', winningWhite: true})", c);
        return parseFloat(placed.bar.style.left);
    };
    // lichess at 1024x768: board 11..598 (measured live), right column from 613
    const got = [leftAt({left: 100, top: 60, width: 500, height: 500}), leftAt({left: 11, top: 60, width: 587, height: 587}),
                 leftAt({left: 11, top: 60, width: 587, height: 587}, 20), leftAt({left: 11, top: 60, width: 587, height: 587}, 40), leftAt({left: 4, top: 0, width: 1016, height: 1016})];
    ok('SHOT-LIVE-2 (3.1.343): room on the left keeps the bar there; a flush-left board gets it on its right; no room anywhere clamps to 0',
       JSON.stringify(got) === JSON.stringify([64, 600, 620, 15, 0]), got);
    ok('SHOT-LIVE-2 (3.1.343): the bar is never placed at a negative page x', got.every(x => x >= 0), got);
}
// ---- audit 3.1.343 VIS-OVERLAYS-5: a toolbar popup's Live Stats strip names and colours a miss ----
// The toolbar popup loads the classifier into its own page only, so the tab's content world had no class
// list: the strip named only blunder/mistake/inaccuracy, all grey, and a side whose only error was a
// miss read "clean". The panel now sends the list and colours with the counts.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const C = vm.createContext({});
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), C);
    const MC = vm.runInContext('MephistoClassify', C);
    const box = {style: {}, innerHTML: ''};
    const c = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
        window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
        document: {createElement: () => box}, self: {}});   // no MephistoClassify: the tab of a toolbar popup
    vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats'), c);
    const side = (o) => Object.assign({moves: 10, accuracy: 71, best: 9, inaccuracy: 0, mistake: 0, blunder: 0, counts: {}}, o);
    c.drawLiveStats({plies: 20, notable: MC.CLASS_NOTABLE, colors: MC.CLASS_COLOR,
                     white: side({counts: {best: 9, miss: 1}}), black: side({counts: {best: 8, brilliant: 2}})},
                    {left: 0, top: 0, width: 400, height: 400});
    const text = box.innerHTML.replace(/<[^>]+>/g, '');
    ok('VIS-OVERLAYS-5 (3.1.343): with no classifier in the tab, a lone miss is named, not "clean"',
       /White 71% · 1 miss/.test(text) && !/White[^B]*clean/.test(text), text);
    ok('VIS-OVERLAYS-5 (3.1.343): ...a brilliant is named too, each in the classifier colour the panel sent',
       box.innerHTML.includes(`color:${MC.CLASS_COLOR.miss}">1 miss`) && box.innerHTML.includes(`color:${MC.CLASS_COLOR.brilliant}">2 brilliant`), box.innerHTML);
}
// ---- audit 3.1.343 VIS-OVERLAYS-4 / CONTENT1-VIS-6: Live Stats plurals and a side with no graded move ----
// English read "2 brilliants" and "2 greats" (adjectives pluralised), and a side with no move yet read
// "Black - · clean", a verdict on nothing.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const i18n = (table) => table ? {MephistoI18n: {t: (k, d, v) => String(table[k] ?? d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? String(v[n]) : m))}} : {};
    const strip = (table, white, black) => {
        const box = {style: {}, innerHTML: ''};
        const c = vm.createContext({LIVESTATS_OVERLAY_ID: 'x', EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1,
            window: {scrollX: 0, scrollY: 0}, overlayEl: (id) => id === 'x' ? box : null, getOverlayRoot: () => ({appendChild() {}}),
            document: {createElement: () => box}});
        c.self = Object.assign(i18n(table), {MephistoClassify: {CLASS_NOTABLE: ['blunder', 'miss', 'mistake', 'inaccuracy', 'brilliant', 'great']}});
        const side = (o) => Object.assign({moves: 10, accuracy: 71, best: 7, inaccuracy: 0, mistake: 0, blunder: 0, counts: {}}, o);
        vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawLiveStats'), c);
        c.drawLiveStats({plies: 1, white: side(white), black: side(black)}, {left: 0, top: 0, width: 400, height: 400});
        return box.innerHTML.replace(/<[^>]+>/g, '');
    };
    const w = {counts: {brilliant: 2, great: 1}}, none = {moves: 0, accuracy: null, best: 0};
    const want = 'White 71% · 2 brilliant moves · 1 great moveBlack –';
    ok('VIS-OVERLAYS-4 (3.1.343): English says "2 brilliant moves" and "1 great move", with the table and without one',
       strip(en, w, none) === want && strip(null, w, none) === want, [strip(en, w, none), strip(null, w, none)]);
    ok('CONTENT1-VIS-6 (3.1.343): a side with no graded move shows a dash, not " - · clean"',
       !/clean|·\s*$/.test(strip(en, w, none).split('Black')[1]), strip(en, w, none));
    ok('VIS-OVERLAYS-4 (3.1.343): no English Live Stats string pluralises brilliant or great with a bare "s"',
       !Object.entries(en).some(([k, v]) => k.startsWith('panel.live.') && /\b(brilliants|greats)\b/.test(v)));
}
// ---- audit 3.1.343 SHOT-LIVE-3 / VIS-OVERLAYS-1: the eval graph and Live Stats strip keep off the site's UI under the board ----
// Both sat at board bottom + 8 at BOARD_OVERLAY_Z: lichess's one-column layout (500x900) lost its bottom
// clock and resign/draw row under the graph, chess.com its bottom player bar. The band is now hit-tested
// and moved below any site element in it that is shorter than the board.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // lichess at 500x900, measured live: board 0..500 x 113..613, then clock row, controls, the game-meta box
    const host = {id: 'host'};
    const run = (site) => {
        const placed = {};
        const mkEl = () => { const el = {style: {}, innerHTML: '', offsetHeight: 0, append() {}, querySelector: () => ({style: {}})}; return el; };
        const page = {top: 0, bottom: 2000, height: 2000};
        const c = vm.createContext({Math, Number, Date, Array, JSON, String, Object,
            window: {scrollX: 0, scrollY: 0, innerWidth: 500, innerHeight: 900},
            clickableBoardBounds: () => ({left: 0, top: 113, width: 500, height: 500}), getOrientation: () => 'white',
            overlayEl: (id) => placed[id] || null, getOverlayRoot: () => ({appendChild: (el) => { placed[el.id] = el; }}),
            clearEvalBar: () => {}, overlayHost: host,
            document: {createElement: mkEl, documentElement: {clientWidth: 500}, body: {},
                elementFromPoint: (x, y) => { const hit = site.find(e => e.top <= y && y < e.bottom); return hit ? (hit.el || {getBoundingClientRect: () => hit}) : {getBoundingClientRect: () => page}; }},
            EVALBAR_OVERLAY_ID: 'bar', EVALHIST_OVERLAY_ID: 'hist', LIVESTATS_OVERLAY_ID: 'stats', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1, self: {}});
        try {
            vm.runInContext('var underBoardCache = null;\n' + ['overlayBox', 'uiText', 'underBoardTop', 'drawEvalBar', 'drawEvalHistory', 'drawLiveStats'].map(n => declSrc(cs, n)).join('\n'), c);
            const stats = {plies: 4, white: {moves: 2, accuracy: 90, best: 2, counts: {}}, black: {moves: 2, accuracy: 80, best: 2, counts: {}}};
            c.drawEvalBar({frac: 0.5, text: '0.0', winningWhite: true, history: [0.5, 0.5, 0.5, 0.5, 0.5], stats});
        } catch (e) { return {err: e.message}; }
        return {graph: placed.hist?.style.top, strip: placed.stats?.style.top};
    };
    const lichess = [{top: 621, bottom: 668, height: 47}, {top: 668, bottom: 705, height: 37}, {top: 760, bottom: 830, height: 70}];
    const got = run(lichess);
    ok('SHOT-LIVE-3 (3.1.343): under lichess\'s clock, controls and meta box, the graph starts below the last of them',
       got.graph === '838px' && got.strip === '938px', got);
    const free = run([]);
    ok('VIS-OVERLAYS-1 (3.1.343): with nothing of the site under the board, the graph keeps its place 8 px under it',
       free.graph === '621px' && free.strip === '721px', free);
    // the in-page panel docked there is ours, and a page-tall layout container is not site UI to avoid
    const ours = run([{top: 621, bottom: 900, height: 279, el: host}, {top: 0, bottom: 2000, height: 2000}]);
    ok('VIS-OVERLAYS-1 (3.1.343): the panel\'s own host and layout containers taller than the board do not move it',
       ours.graph === '621px', ours);
}

// ---- audit 3.1.343 CONTENT1-VIS-16: the eval graph keeps a late divider's label inside and draws no edge sliver ----
// The orange current-ply line sat at x = W (the history ends at the current ply), half clipped by the
// box; a divider in the last few px had its rotated label (glyphs ~8 px right of x + 3) cut off.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const box = {style: {}, innerHTML: ''};
    const c = vm.createContext({EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1, Math, Number,
        window: {scrollX: 0, scrollY: 0}, overlayEl: () => box, getOverlayRoot: () => ({appendChild() {}}),
        document: {createElement: () => box}, self: {}});
    vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawEvalHistory'), c);
    // 41 plies over 400 px: the endgame began at ply 39, 10 px from the right edge
    c.drawEvalHistory(Array.from({length: 41}, () => 0.6), {left: 0, top: 0, width: 400, height: 400}, false, {mid: 10, end: 39});
    const xs = [...box.innerHTML.matchAll(/<text x="([\d.]+)"/g)].map(m => +m[1]);
    ok('CONTENT1-VIS-16 (3.1.343): a divider near the right edge keeps its label inside the box',
       xs.length === 3 && xs.every(x => x + 9 <= 400), xs);
    const edge = [...box.innerHTML.matchAll(/<line x1="([\d.]+)"[^>]*x2="([\d.]+)"/g)].filter(m => +m[1] >= 399.5);
    ok('CONTENT1-VIS-16 (3.1.343): no half-clipped current-ply line on the right edge',
       edge.length === 0, edge.map(m => m[0]));
}

// ---- audit 3.1.343 VIS-OVERLAYS-12: the eval graph names the phase a from-position game started in ----
// game_phases gives ply 0 to a start already past the opening ({mid: 0} or {mid: null, end: 0}); the
// graph skipped the ply-0 divider and still wrote "Opening" at x 0, so a middlegame puzzle or an
// endgame study read as an opening.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const labels = (phases) => {
        const box = {style: {}, innerHTML: ''};
        const c = vm.createContext({EVALHIST_OVERLAY_ID: 'y', EVALHIST_H: 96, BOARD_OVERLAY_Z: 1, Math, Number,
            window: {scrollX: 0, scrollY: 0}, overlayEl: () => box, getOverlayRoot: () => ({appendChild() {}}),
            document: {createElement: () => box}, self: {}});
        vm.runInContext(declSrc(cs, 'overlayBox') + '\n' + declSrc(cs, 'uiText') + '\n' + declSrc(cs, 'drawEvalHistory'), c);
        c.drawEvalHistory(Array.from({length: 30}, () => 0.5), {left: 0, top: 0, width: 400, height: 400}, false, phases);
        return (box.innerHTML.match(/<text[^>]*>([^<]*)<\/text>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join(',');
    };
    ok('VIS-OVERLAYS-12 (3.1.343): a middlegame start is labelled Middlegame, then its Endgame divider',
       labels({mid: 0, end: 12}) === 'Middlegame,Endgame', labels({mid: 0, end: 12}));
    ok('VIS-OVERLAYS-12 (3.1.343): an endgame start is labelled Endgame',
       labels({mid: null, end: 0}) === 'Endgame', labels({mid: null, end: 0}));
    ok('VIS-OVERLAYS-12 (3.1.343): a game from the opening reads as before',
       labels({mid: 8, end: 20}) === 'Opening,Middlegame,Endgame' && labels(null) === 'Opening', [labels({mid: 8, end: 20}), labels(null)]);
}

// ---- audit 3.1.343 CONTENT2-RARE-3: the 4PC reader honours data-dead and never reads a colourless piece as Red ----
// fourPCBoard skipped only data-invisible: a data-dead king kept its seat alive (turn and FEN4 dead field
// wrong), a dead piece later in DOM order overwrote the live occupant, and `+null === 0` made a node with
// no data-color a Red piece. Dead pieces still block in FFA, so they stay on the board.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fourPC = ['FOURPC_SEATS', 'FOURPC_FILES', 'FOURPC_BACK', 'fourPCPrev', 'fourPCPrevKey', 'fourPCTurn', 'fourPCLastMover', 'fourPCCastleMem', 'fourPCPrevPath', 'fourPCResetIfNavigated', 'fourPCSeen', 'fourPCFail', 'is4PC', 'is4PCGame', 'fourPCTurnFrom', 'labelGeometry', 'fourPCGeometry', 'fourPCBoard', 'fourPCSquare', 'fourPCCastling', 'fourPCDiff', 'fourPCEnPassant', 'fourPCModeCache', 'fourPCMode', 'fourPCModeDetect', 'fourPCModeLast', 'fourPCModeLog', 'scrapePosition4PC', 'fourPCSquareXY', 'fourPCOurSeat'].map(n => declSrc(csrc, n)).join('\n');
    const SZ = 50, files = 'abcdefghijklmn', seatIdx = {R: 0, B: 1, Y: 2, G: 3};
    let pieces = [], cells = [];
    const labels = [];
    for (let r = 1; r <= 14; r++) labels.push({textContent: String(r), getAttribute: k => ({x: '0.1', y: String(14 - r + 0.5)})[k]});
    for (let i = 0; i < 14; i++) labels.push({textContent: files[i], getAttribute: k => ({x: String(i + 0.5), y: '13.9'})[k]});
    const svg = {getAttribute: () => 'Coordinates', querySelectorAll: () => labels, parentElement: null};
    const document = {
        body: {innerText: ''},
        querySelector: (s) => s === '.TheBoard-squares' ? {getBoundingClientRect: () => ({width: 14 * SZ, left: 0, top: 0})}
                           : s === '.game-details-type' ? {innerText: '1 | 5 FFA'} : null,
        querySelectorAll: (s) => {
            if (s === 'svg') return [svg];
            if (s === '.moves-table-cell.moves-move') return cells.map(t => ({textContent: t}));
            if (s === '.piece') return pieces.map(([sq, seat, type, flag]) => {
                const col = files.indexOf(sq[0]), row = 14 - parseInt(sq.slice(1));
                const attrs = {style: `transform: translate(${col * SZ}px, ${row * SZ}px)`, 'data-piece': type,
                               'data-color': seat ? String(seatIdx[seat]) : null};
                return {hasAttribute: k => k === 'data-dead' && flag === 'dead', getAttribute: k => attrs[k] ?? null};
            });
            return [];
        },
    };
    const c = vm.createContext({console, Set, Map, Math, parseInt, parseFloat, JSON, Object, Array, String, Number, RegExp,
        document, location: {pathname: '/variants/4-player-chess/game/777', search: ''}, site: 'chesscom', config: {},
        bgLogAlways: () => {}, getComputedStyle: () => ({transform: 'none'})});
    let got = null;
    try {
        vm.runInContext('var lastScrapeFail;' + fourPC, c);
        const scrape = () => { const f = vm.runInContext('scrapePosition4PC()', c); const r = f.split(':')[3].split('-'); return {turn: r[0], dead: r[1], ranks: r[r.length - 1]}; };
        // Blue eliminated: its king and pawn are data-dead; Red has just moved
        pieces = [['h1', 'R', 'K'], ['e4', 'R', 'P'], ['a8', 'B', 'K', 'dead'], ['b5', 'B', 'P', 'dead'],
                  ['g14', 'Y', 'K'], ['e13', 'Y', 'P'], ['n7', 'G', 'K'], ['m6', 'G', 'P'],
                  ['c3', null, 'P'],                       // a colourless node
                  ['e13', 'B', 'Q', 'dead']];              // a dead piece after the live Yellow pawn on e13
        cells = ['e4'];
        got = scrape();
    } catch (e) { got = String(e && e.message || e); }
    ok('CONTENT2-RARE-3 (3.1.343): a seat whose king is data-dead is out: the turn skips it and FEN4 marks it dead',
       got && got.turn === 'Y' && got.dead === '0,1,0,0', got);
    const r3 = got && got.ranks ? got.ranks.split('/')[11] : '', r13 = got && got.ranks ? got.ranks.split('/')[1] : '', r8 = got && got.ranks ? got.ranks.split('/')[6] : '';
    ok('CONTENT2-RARE-3 (3.1.343): a piece with no data-color is skipped, not read as Red',
       r3 === '14', r3);
    ok('CONTENT2-RARE-3 (3.1.343): a dead piece never replaces a live occupant, and dead pieces still occupy their squares',
       /yP/.test(r13) && !/bQ/.test(r13) && /bK/.test(r8), [r13, r8]);
}
// ---- audit 3.1.343 CONTENT2-RARE-2: the scrape-retry chain reaches a stuck animation, and a spent budget is renewed ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // fake clock: timers run in due order; no 1 s fallback poll exists here, so only the chain can read
    let now = 1000; const q = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, performance: {now: () => now}, Date: {now: () => now},
        setTimeout: (f, ms) => { q.push({at: now + ms, f}); return q.length; }, mode: 'stuck', reads: [], scrapes: []});
    const advanceTo = (t) => { for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > t) break; q.shift(); now = n.at; n.f(); } now = t; };
    vm.runInContext(`var config = {}, pushDebounce = null, lastPushKey = 'white|FEN', lastDisplayKey = null, lastScrapeFail = '', moving = false;
        const MEPHISTO_BUILD = 'x';
        let scrapeCount = 0, scrapeMs = 0;
        ${declSrc(s, 'ANIM_STALL_MS')}
        ${declSrc(s, 'animStallSince')}
        ${declSrc(s, 'animationStalled') + '\n'}
        ${declSrc(s, 'NO_SCRAPE_RETRY_MS')}
        ${declSrc(s, 'NO_SCRAPE_MAX_RETRIES')}
        ${declSrc(s, 'NO_SCRAPE_STALL_PAD_MS')}
        ${declSrc(s, 'noScrapeRetries')}
        function scrapeStorming() { return false; } function bgLog() {} function getOrientation() { return 'white'; }
        function maybeAdvancePuzzle() {}
        // 'stuck': a piece never leaves .anim, so only the stall rule lets a read through (as scrapePosition)
        function tryScrapePosition() {
            if (mode === 'stuck') { if (!animationStalled()) return 'no'; animStallSince = 0; reads.push(Date.now()); return 'FEN'; }
            const r = scrapes.length ? scrapes.shift() : 'FEN'; if (r !== 'no') reads.push(Date.now()); return r;
        }
        ${declSrc(s, 'schedulePush') + '\n'}
        ${declSrc(s, 'pushPosition') + '\n'}`, c);
    vm.runInContext('schedulePush()', c);
    advanceTo(1000 + 1500);
    const firstNo = 1000 + 30;
    ok('CONTENT2-RARE-2 (3.1.343): a stuck animation is read by the retry chain just past the 700 ms stall threshold',
       c.reads.length === 1 && c.reads[0] - firstNo > 700 && c.reads[0] - firstNo <= 760, c.reads.map(t => t - firstNo));
    ok('CONTENT2-RARE-2 (3.1.343): ...and the chain then stops', q.length === 0, q.length);
    // a streak that spends the whole budget (no board during an SPA navigation)...
    c.mode = 'list'; c.reads.length = 0;
    for (let i = 0; i < 20; i++) c.scrapes.push('no');
    vm.runInContext('schedulePush()', c);
    advanceTo(now + 2000);
    c.scrapes.length = 0;
    // ...then the next move animates once: its mutation burst must get a fast retry, not wait for the poll
    c.scrapes.push('no');
    const t0 = now;
    vm.runInContext('schedulePush()', c);
    advanceTo(now + 500);
    ok('CONTENT2-RARE-2 (3.1.343): a new mutation burst after a spent retry streak still gets a fast retry',
       c.reads.length === 1 && c.reads[0] - t0 <= 30 + 40 + 5, c.reads.map(t => t - t0));
}
// ---- audit 3.1.343 CONTENT3-RARE-2: chess.com right-click marks and a second board do not stand in for the last move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cls = (...c) => Object.assign([...c], {contains: (x) => c.includes(x)});
    // opacity as measured live: marks 0.8, the last move 0.5
    const hl = (sq, color) => ({className: `highlight square-${sq}`, classList: cls('highlight', `square-${sq}`),
        style: {backgroundColor: color, opacity: color === 'rgb(255, 255, 51)' ? '0.5' : '0.8'}, sq});
    const pc = (sq, code) => ({className: `piece ${code} square-${sq}`, classList: cls('piece', code, `square-${sq}`)});
    const node = (hls, pieces) => ({
        querySelectorAll: (q) => q === '.highlight' ? hls : [],
        querySelector: (q) => { const m = /^\.piece\.(square-\d\d)$/.exec(q); return m ? pieces.find(p => p.classList.contains(m[1])) || null : null; }});
    // the order chess.com produced live (17.12.2026, /analysis after 1.e4, then marks on d7 and h5)
    const RED = 'rgb(235, 97, 80)', YEL = 'rgb(255, 255, 51)';
    const boardHls = [hl(47, RED), hl(54, YEL), hl(52, YEL), hl(85, RED)];
    const boardPieces = [pc(54, 'wp'), pc(47, 'bp')];
    const board = node(boardHls, boardPieces);
    // a second board earlier in the document: its own last move, and a black piece on e4
    const other = [hl(57, YEL), hl(54, YEL)];
    const doc = node([...other, ...boardHls], [pc(54, 'bn'), ...boardPieces]);
    const c = vm.createContext({site: 'chesscom', document: doc, location: {pathname: '/game/1'}, Array, Set, String});
    vm.runInContext(`function getBoard() { return board; } function isChesscomVariants() { return false; }
        function getOrientation() { return 'white'; } function turnFromContext() { return 'ctx'; }
        ${declSrc(s, 'CHESSCOM_MARK_COLORS')}
        ${declSrc(s, 'CHESSCOM_MARK_OPACITY')}
        ${declSrc(s, 'isChesscomMark')}
        ${declSrc(s, 'chesscomHighlightScope') + '\n'}
        ${declSrc(s, 'getLastMoveHighlights') + '\n'}`, c);
    c.board = board;
    const pair = () => vm.runInContext('getLastMoveHighlights()', c).map(h => h.sq);
    ok('CONTENT3-RARE-2 (3.1.343): right-click marks before the last-move pair are skipped: the pair is e2-e4',
       JSON.stringify(pair()) === '[52,54]', pair());
    // getTurn's chess.com branch, with the same page
    const gt = declSrc(s, 'getTurn');
    const body = gt.slice(gt.indexOf("if (site === 'chesscom') {\n        const hlPiece"));
    const branch = body.slice(0, body.indexOf('} else if'));
    const turn = vm.runInContext(`(() => { const toSquare = getLastMoveHighlights()[1]; let turn; ${branch} } return turn; })()`, c);
    ok('CONTENT3-RARE-2 (3.1.343): the side to move comes from the piece on THIS board\'s e4 (White moved, Black to play)',
       branch.length > 0 && turn === 'b', turn);
}
// ---- audit 3.1.343 CONTENT3-RARE-3: Grind / Accept Rematch time their fallback click from the trusted click's landing ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // fake clock; the worker answers `workerMs` after the send, and a trusted click that works ends the
    // finished-game state (grind: the box goes; rematch: the offer stops glowing) when it lands
    const run = (which, workerMs, works) => {
        let now = 0; const q = [];
        const advanceTo = (t) => { for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > t) break; q.shift(); now = n.at; n.f(); } now = t; };
        const st = {finished: true, untrusted: 0, trusted: 0};
        const btn = {click() { st.untrusted++; st.finished = false; }, getBoundingClientRect: () => ({left: 0, top: 0, width: 40, height: 20}),
            classList: {contains: (k) => k === 'glowing' && st.finished}, offsetParent: {}, disabled: false};
        const c = vm.createContext({Math, site: 'lichess', bgLogAlways() {}, grindCancel() {},
            document: {contains: () => true},
            chrome: {runtime: {lastError: null, sendMessage: (m, cb) => {
                q.push({at: now + workerMs, f: () => { st.trusted++; if (works) st.finished = false; cb && cb({ok: true}); }}); }}},
            setTimeout: (f, ms) => { q.push({at: now + (ms || 0), f}); return q.length; }, clearTimeout() {},
            GRIND_SITES: {lichess: {box: () => st.finished ? {} : null}}, panelRunning: () => true, heldWhileAway: () => false,
            config: {accept_rematch: true, autoplay: true}, rematchOffer: () => st.finished ? btn : null, clickLandsOn: () => true});
        vm.runInContext(`var rematchTimer = null, grindSeenFollowUp = true;
            ${declSrc(s, 'GRIND_VERIFY_MS')}
            const REMATCH_PAUSE_MS = [0, 0], REMATCH_REARM_MS = 6000;
            ${declSrc(s, 'REMATCH_VERIFY_MS')}
            function useBackend() { return false; }
            ${declSrc(s, 'trustedPress') + '\n'}
            ${declSrc(s, 'grindClick') + '\n'}
            ${declSrc(s, 'rematchTick') + '\n'}`, c);
        if (which === 'grind') vm.runInContext('grindClick', c)(btn); else vm.runInContext('rematchTick()', c);
        advanceTo(10000);
        return st;
    };
    let r = run('grind', 1500, true);
    ok('CONTENT3-RARE-3 (3.1.343): Grind Mode with a worker 1.5 s slow presses New Game once (the trusted click), no untrusted second press',
       r.trusted === 1 && r.untrusted === 0, r);
    r = run('grind', 100, false);
    ok('CONTENT3-RARE-3 (3.1.343): ...and a trusted click that did nothing still falls back to the button', r.untrusted === 1, r);
    r = run('rematch', 2000, true);
    ok('CONTENT3-RARE-3 (3.1.343): Accept Rematch with a worker 2 s slow accepts once, no untrusted second press',
       r.trusted === 1 && r.untrusted === 0, r);
    r = run('rematch', 100, false);
    ok('CONTENT3-RARE-3 (3.1.343): ...and a trusted click that did nothing still falls back to the offer', r.untrusted === 1, r);
}
// ---- review of CONTENT3-RARE-2: a mark needs the mark opacity too, so a theme whose last move is a mark colour keeps it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cls = (...c) => Object.assign([...c], {contains: (x) => c.includes(x)});
    const hl = (sq, color, opacity) => ({className: `highlight square-${sq}`, classList: cls('highlight', `square-${sq}`), style: {backgroundColor: color, opacity}, sq});
    const pc = (sq, code) => ({className: `piece ${code} square-${sq}`, classList: cls('piece', code, `square-${sq}`)});
    const ORANGE = 'rgb(255, 170, 0)', RED = 'rgb(235, 97, 80)';
    // a theme-asset board whose last-move colour is the Ctrl-mark orange (move highlights render at 0.5),
    // with a real red mark on d7 first
    const hls = [hl(47, RED, '0.8'), hl(52, ORANGE, '0.5'), hl(54, ORANGE, '0.5')];
    const board = {querySelectorAll: (q) => q === '.highlight' ? hls : [],
        querySelector: (q) => { const m = /^\.piece\.(square-\d\d)$/.exec(q); return m ? [pc(54, 'wp'), pc(47, 'bp')].find(p => p.classList.contains(m[1])) || null : null; }};
    const c = vm.createContext({site: 'chesscom', document: board, location: {pathname: '/game/1'}, Array, Set, String});
    vm.runInContext(`function getBoard() { return board; } function isChesscomVariants() { return false; }
        ${declSrc(s, 'CHESSCOM_MARK_COLORS')}
        ${declSrc(s, 'CHESSCOM_MARK_OPACITY')}
        ${declSrc(s, 'isChesscomMark')}
        ${declSrc(s, 'chesscomHighlightScope') + '\n'}
        ${declSrc(s, 'getLastMoveHighlights') + '\n'}`, c);
    c.board = board;
    const pair = vm.runInContext('getLastMoveHighlights()', c).map(h => h.sq);
    ok('CONTENT3-RARE-2 review (3.1.343): a last move drawn in a mark colour at 0.5 is still the pair (e2-e4); only the 0.8 mark is skipped',
       JSON.stringify(pair) === '[52,54]', pair);
}
// ---- CONTENT3-RARE-7 (3.1.343): chess.com Auto Draw never takes a Withdraw button or a "drawer" for the draw control ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const btn = (id, cls, label) => ({id, tagName: 'BUTTON', offsetParent: {}, disabled: false, textContent: label,
        getAttribute: (a) => a === 'class' ? cls : a === 'aria-label' ? label : null, querySelectorAll: () => []});
    const box = (cls, kids) => ({tagName: 'DIV', getAttribute: (a) => a === 'class' ? cls : null, querySelectorAll: () => kids});
    // what a querySelectorAll over the page returns: substring class selectors as the browser reads them
    const pick = (nodes) => {
        const all = nodes.flatMap((n) => [n, ...(n.tagName === 'DIV' ? n.querySelectorAll('button') : [])]);
        const doc = {querySelectorAll: (q) => {
            if (q === 'button') return all.filter((n) => n.tagName === 'BUTTON');
            const frag = (/\[class\*="([^"]+)"\]/.exec(q) || [])[1];
            return all.filter((n) => (n.getAttribute('class') || '').includes(frag));
        }};
        const c = vm.createContext({document: doc});
        vm.runInContext(`${declSrc(s, 'usableControl')}\n${declSrc(s, 'ccGameControl')}\n${declSrc(s, 'END_ACTION_SITES')}`, c);
        return vm.runInContext('END_ACTION_SITES.chesscom.draw()', c)?.id ?? null;
    };
    const withdraw = btn('withdraw', 'cc-button-component tournament-withdraw-button', 'Withdraw');
    const drawer = box('sidebar-drawer', [btn('drawer-close', 'cc-button-component', 'Close')]);
    const offer = btn('offer', 'cc-button-component cc-button-secondary', 'Offer Draw');
    const classed = btn('classed', 'draw-button-component', '');
    ok('CONTENT3-RARE-7 (3.1.343): a tournament Withdraw button before the draw control is not taken by class or label',
       pick([withdraw, offer]) === 'offer', pick([withdraw, offer]));
    ok('...nor a button inside a "drawer" panel', pick([drawer, offer]) === 'offer', pick([drawer, offer]));
    ok('...and with no draw control on the page, nothing is pressed', pick([withdraw, drawer]) === null, pick([withdraw, drawer]));
    ok('...while a whole "draw" class word still finds the control first', pick([withdraw, offer, classed]) === 'classed',
       pick([withdraw, offer, classed]));
}
// ---- CONTENT3-RARE-8 (3.1.343): the chess.com confirm poll never presses the game-over modal's button ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // `modal`: which modal is open; its primary button answers the confirm selector
    const confirm = (modal) => {
        const doc = {querySelector: (q) => !modal ? null
            : /game-over-modal/.test(q) && !/cc-button-primary/.test(q) ? (modal === 'game-over' ? {} : null)
            : /cc-button-primary/.test(q) ? {id: modal} : null};
        const c = vm.createContext({document: doc, knownMoveContainer: () => ({textContent: '1. e4 e5'})});
        vm.runInContext(`${declSrc(s, 'usableControl')}\n${declSrc(s, 'ccGameControl')}\n${declSrc(s, 'RESULT_IN_TEXT')}
            ${declSrc(s, 'chesscomGameOver')}\n${declSrc(s, 'CC_PRIMARY')}\n${declSrc(s, 'END_ACTION_SITES')}`, c);
        return vm.runInContext('END_ACTION_SITES.chesscom.confirm()', c)?.id ?? null;
    };
    ok('CONTENT3-RARE-8 (3.1.343): a draw accepted at once brings the game-over modal, and its primary button is not pressed',
       confirm('game-over') === null, confirm('game-over'));
    ok('...while the draw or resign confirm of a live game is still found', confirm('confirm') === 'confirm', confirm('confirm'));
}
// ---- CONTENT3-RARE-4 (3.1.343): with the Python backend on, game-end presses go the backend's way, never a raw debugger click ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['clickLandsOn', 'trustedPress', 'pressControl', 'grindClick', 'BACKEND_RETRY_MS', 'backendDownUntil', 'backendRefused']
        .map(n => declSrc(cs, n)).join('\n') + '\n';
    // answer: what the panel returns for the backend click (undefined = done; {backendFailed} = nobody on localhost:8080)
    const run = async (which, backend, answer) => {
        const st = {cdp: 0, panel: [], clicks: 0, landed: 0};
        const el = {getBoundingClientRect: () => ({left: 100, top: 200, width: 40, height: 20}), click: () => { st.clicks++; }, contains: (n) => n === el};
        const c = vm.createContext({el, Date, Promise, setTimeout: (f) => f(), GRIND_VERIFY_MS: 0, site: 'lichess',
            GRIND_SITES: {lichess: {box: () => st.clicks ? null : {}}},
            document: {contains: () => true, elementFromPoint: () => el},
            chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => { if (m.cdpClick) st.cdp++; cb && cb({ok: true}); }}},
            useBackend: () => backend, toClickXY: (x, y) => [x * 2 + 1, y * 2 + 2],
            sendToPanel: (m) => { st.panel.push(m); return Promise.resolve(answer); }});
        vm.runInContext(span, c);
        if (which === 'press') vm.runInContext('pressControl(el, () => { landed++; })', Object.assign(c, {landed: 0}));
        else vm.runInContext('grindClick(el)', c);
        for (let i = 0; i < 5; i++) await Promise.resolve();
        st.landed = c.landed;
        return st;
    };
    (async () => {
        let r = await run('press', true, undefined);
        ok('CONTENT3-RARE-4 (3.1.343): Auto Resign with the Python backend sends the press to the backend at screen coordinates, no debugger click',
           r.cdp === 0 && r.panel.length === 1 && r.panel[0].click && r.panel[0].backend === true && r.panel[0].x === 241 && r.panel[0].y === 422
           && r.clicks === 0 && r.landed === 1, r);
        r = await run('press', true, {backendFailed: true});
        ok('...a backend that does not answer falls back to one direct click', r.cdp === 0 && r.clicks === 1 && r.landed === 1, r);
        r = await run('grind', true, undefined);
        ok('...Grind Mode\'s New Game goes the same way', r.cdp === 0 && r.panel.length === 1 && r.panel[0].backend === true, r);
        r = await run('press', false, undefined);
        ok('...and without the backend the press is still the debugger\'s trusted click', r.cdp === 1 && r.panel.length === 0 && r.clicks === 0, r);
    })();
}
// ---- CONTENT3-RARE-6 (3.1.343): a page-board answer asked for drill A that lands after the hop to drill B is dropped ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const code = s.slice(s.indexOf('let cc_practice_memo;'), s.indexOf('function onPositionLoad('));
    const A = '8/8/8/8/8/8/4k3/4K2R w K - 0 1', B = '8/8/8/8/8/8/4k3/R3K3 w Q - 0 1';
    const run = (hopBeforeReply) => {
        let onNav = null; const asks = [];
        const c = vm.createContext({URL, URLSearchParams, console: {log() {}},
            self: {navigation: {addEventListener: (t, f) => { onNav = f; }}},
            location: {pathname: '/practice/custom', search: ''},
            performance: {getEntriesByType: () => [{name: 'https://www.chess.com/practice/custom'}]},
            FEN_RE: /^\S+ [wb] \S+ \S+ \d+ \d+$/, Chess: function () {}, fenToPuzString: (f) => 'puz:' + f,
            chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => asks.push(cb)}}});
        vm.runInContext(code, c);
        vm.runInContext('ccPracticeCustomStart()', c);          // drill A: no fen anywhere, so the page board is asked
        if (hopBeforeReply) onNav({navigationType: 'push', destination: {url: 'https://www.chess.com/practice/custom'}});
        asks[0]({fen: A});                                      // the worker read drill A's board
        const first = vm.runInContext('ccPracticeCustomStart()', c);
        if (asks[1]) asks[1]({fen: B});                         // drill B's own ask, when one went out
        return {first, then: vm.runInContext('ccPracticeCustomStart()', c), asks: asks.length};
    };
    const hop = run(true), still = run(false);
    ok('CONTENT3-RARE-6 (3.1.343): drill A\'s board answer landing after the hop to drill B is not B\'s start; B asks for its own',
       hop.first === null && hop.then === 'puz:' + B && hop.asks === 2, hop);
    ok('...while an answer for the same drill is still taken', still.first === 'puz:' + A && still.asks === 1, still);
}
// ---- CONTENT3-RARE-5 (3.1.343): Python backend clicks aim from the measured page origin, not a guess about the window ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const listeners = s.slice(s.indexOf('let backendOrigin = null;'), s.indexOf('function toClickXY('));
    const span = ['BACKEND_RETRY_MS', 'backendDownUntil', 'useBackend', 'BACKEND_PHYSICAL_PX'].map(n => declSrc(s, n)).join('\n')
        + '\n' + listeners + '\n' + declSrc(s, 'toClickXY') + '\n';
    // the page's true top-left on screen is (ox, oy) past the window corner (100, 50); outer 1000 tall, inner `ih` CSS px
    const at = ({ox, oy, ih, zoom = 1, move = true, trusted = true, resize = false}) => {
        const on = {};
        const window = {screenX: 100, screenY: 50, outerHeight: 1000, innerHeight: ih, addEventListener: (t, f) => { (on[t] = on[t] || []).push(f); }};
        const c = vm.createContext({Date, window, config: {python_autoplay_backend: true}, tabActive: () => true, refreshPageZoom() {}, navigator: {platform: 'MacIntel'}});
        vm.runInContext(`var page_zoom = ${zoom};` + span, c);
        // a real mouse at page point (300, 200)
        if (move) on.mousemove.forEach(f => f({isTrusted: trusted, clientX: 300, clientY: 200, screenX: 100 + ox + 300 * zoom, screenY: 50 + oy + 200 * zoom}));
        if (resize) on.resize.forEach(f => f());
        return vm.runInContext('toClickXY(400, 200)', c).map(v => Math.round(v * 100) / 100);
    };
    // DevTools docked at the bottom: a 100-px bar above a 500-px page, 400 px of DevTools below it
    const dt = at({ox: 0, oy: 100, ih: 500});
    ok('CONTENT3-RARE-5 (3.1.343): DevTools docked at the bottom no longer pushes a backend click down by its height',
       JSON.stringify(dt) === '[500,350]', dt);
    const sp = at({ox: 320, oy: 100, ih: 900});
    ok('...a side panel on the left moves the click right by its width', JSON.stringify(sp) === '[820,350]', sp);
    const z = at({ox: 320, oy: 100, ih: 720, zoom: 1.25});
    ok('...also at 125% zoom', JSON.stringify(z) === '[920,400]', z);
    const guess = [at({ox: 0, oy: 100, ih: 900, move: false}), at({ox: 0, oy: 100, ih: 500, trusted: false}), at({ox: 0, oy: 100, ih: 500, resize: true})];
    ok('...before any real mouse event, for a scripted one, and after a resize the old guess stands (all chrome above the page)',
       JSON.stringify(guess) === '[[500,350],[500,750],[500,750]]', guess);
}
// ---- CONTENT3-VIS-4 (3.1.343): an autoplay click makes the panel click-through only for its press, not its whole reach ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['BACKEND_THROUGH_MS', 'panelCoversPoint', 'badgeThroughDepth', 'badgeClickThrough', 'clickThroughDepth', 'panelClickThrough',
        'pressThroughArms', 'pressThroughSeq', 'withPanelClickThrough', 'dispatchSimulateClick', 'dispatchSimulateDrag'].map(n => declSrc(s, n)).join('\n');
    const handler = s.slice(s.indexOf('    if (response.panelThrough) {'), s.indexOf('    if (response.diagContext) {'));
    const timers = [];
    const c = vm.createContext({PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b', backend: false, Promise, sent: [],
        setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; }});
    vm.runInContext(span.replace('let clickThroughDepth', 'var clickThroughDepth') + `
        var useBackend = () => backend, keepPanelInView = () => {}, badge = null;
        var wrap = {style: {pointerEvents: ''}, frame: {style: {pointerEvents: ''}}, querySelector() { return this.frame; },
                    getBoundingClientRect: () => ({left: 1000, right: 1400, top: 0, bottom: 500})};
        var overlayEl = (id) => id === 'p' ? wrap : (id === 'b' ? badge : null);
        var answers = [];
        var worker = new Map();   // the panel/worker side: token -> settle
        var dispatchSimulateClickInner = (x, y, ms, through) => { sent.push({x, through}); return new Promise(r => worker.set(through ?? 'none', r)); };
        var dispatchSimulateDragInner = (x1, y1, x2, y2, ms, through) => { sent.push({x1, through}); return new Promise(r => worker.set(through ?? 'none', r)); };
        function message(response, sender, sendResponse) { ${handler} }
        function pe() { return wrap.style.pointerEvents + '/' + wrap.frame.style.pointerEvents; }`, c);
    const run = (code) => vm.runInContext(code, c);
    (async () => {
        // the reach: the panel stays clickable while the cursor travels; the worker's call before the press arms it
        const p = run(`var cl = dispatchSimulateClick(1200, 300, 600); var tok = sent[sent.length - 1].through; cl`);
        const during = run('pe()');
        run('message({panelThrough: tok}, null, (a) => answers.push(a))');
        const pressed = run('pe()');
        run("worker.get(tok ?? 'none')()"); await p;
        const after = run('pe()');
        // a late or repeated arm after the click settled must not leave the panel dead
        run('message({panelThrough: tok}, null, (a) => answers.push(a))');
        const late = run('pe() + "|" + JSON.stringify(answers)');
        ok('CONTENT3-VIS-4 (3.1.343): an autoplay click under the panel leaves it clickable during the reach and goes through only from the press',
           typeof run('tok') === 'number' && during === '/' && pressed === 'none/none' && after === '/', [during, pressed, after]);
        ok('...an arm that comes after the click settled is a no-op and says so', late === '/|[{"armed":true},{"armed":false}]', late);
        // a drag arms the same way (press-carry-release under the panel)
        const d = run(`var dr = dispatchSimulateDrag(1200, 300, 1300, 400, 600); var dtok = sent[sent.length - 1].through; dr`);
        const dDuring = run('pe()');
        run('message({panelThrough: dtok}, null, () => {})');
        const dPressed = run('pe()');
        run("worker.get(dtok ?? 'none')()"); await d;
        ok('...a drag too', dDuring === '/' && dPressed === 'none/none' && run('pe()') === '/', [dDuring, dPressed, run('pe()')]);
        // a click away from the panel sends no token and never touches it
        run('dispatchSimulateClick(200, 300, 600)');
        ok('...a click the panel does not cover carries no token', run('sent[sent.length - 1].through') === null && run('pe()') === '/');
        // the python backend goes through at once (screen pixels), but a stalled clicker no longer holds it past the cap
        run('backend = true');
        const b = run(`var bc = dispatchSimulateClick(5, 5, 0); bc`);
        const bNow = run('pe()'), cap = timers[timers.length - 1];
        cap.f();
        const bCapped = run('pe()');
        run(`worker.get('none')()`); await b;
        ok('...the python backend goes through for the call, but only until BACKEND_THROUGH_MS, not the 28 s fetch timeout',
           bNow === 'none/none' && cap.ms === run('BACKEND_THROUGH_MS') && cap.ms < 28000 && bCapped === '/' && run('pe()') === '/',
           [bNow, cap.ms, bCapped]);
    })().catch(e => { fails++; console.log('FAIL CONTENT3-VIS-4 checks threw: ' + e); });
}
// ---- CONTENT3-VIS-3 (3.1.343): the think-time drift stays off a panel floating over the board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const span = ['DRIFT_PANEL_GAP_PX', 'driftRect', 'armThinkDrift'].map(n => declSrc(s, n)).join('\n');
    // a 640-px board at (40, 60); one square is 80 px
    const board = {x: 40, y: 60, width: 640, height: 640};
    const drift = (panel, badge = null) => {
        const sent = [];
        const c = vm.createContext({config: {humanize: true}, document: {hidden: false}, Promise, sent,
            PANEL_OVERLAY_ID: 'p', RESTORE_BADGE_ID: 'b',
            useBackend: () => false, planThinkDrift: () => ({startMs: 10, legs: [{dx: 1, dy: 0, ms: 300}]}),
            setTimeout: (f) => { f(); return 1; }, clearTimeout: () => {},
            sendToPanel: (m) => { sent.push(m.rect); },
            overlayEl: (id) => { const r = id === 'p' ? panel : badge; return r && {getBoundingClientRect: () => r}; }});
        vm.runInContext(span, c);
        vm.runInContext('armThinkDrift(2000, ' + JSON.stringify(board) + ')', c);
        return sent;
    };
    const hits = (r, p) => r.x < p.right && r.x + r.w > p.left && r.y < p.bottom && r.y + r.h > p.top;
    const none = drift(null);
    ok('CONTENT3-VIS-3 (3.1.343): with no panel over the board the drift keeps the whole board, half a square in',
       JSON.stringify(none) === JSON.stringify([{x: 80, y: 100, w: 560, h: 560}]), none);
    // the floating panel over the board's right-hand files (e-h), as in a 1024-px window
    const right = {left: 300, right: 760, top: 120, bottom: 660, width: 460, height: 540};
    const r1 = drift(right);
    ok('...a panel over the right-hand files keeps the drift on the left of it, never under it',
       r1.length === 1 && !hits(r1[0], right) && r1[0].x === 80 && r1[0].w > 0, r1);
    const below = {left: 0, right: 800, top: 0, bottom: 400, width: 800, height: 400};
    const r2 = drift(below);
    ok('...a panel across the top half sends it below the panel', r2.length === 1 && !hits(r2[0], below) && r2[0].y > 400, r2);
    const all = {left: 0, right: 800, top: 0, bottom: 690, width: 800, height: 690};
    ok('...a panel over nearly the whole board leaves too little room: no drift at all', drift(all).length === 0, drift(all));
    // minimised: the panel is invisible and click-through, only the badge counts
    const badge = {left: 600, right: 640, top: 600, bottom: 640, width: 40, height: 40};
    const r3 = drift(right, badge);
    ok('...when minimised the restore badge is avoided instead of the hidden panel', r3.length === 1 && !hits(r3[0], badge) && r3[0].w * r3[0].h > 4 * 6400, r3);
}
// ---- CONTENT3-RARE-1 (3.1.343): an underpromotion is never silently played as a queen ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // taketaketake: no DOM picker and it queens, so the move is handed back, not clicked
    const refused = (where, move) => {
        const c = vm.createContext({console: {warn() {}}, Promise, said: [], reached: 0});
        vm.runInContext(`var site = '${where}', moveGen = 0;
            const DROP_RE = /^[PNBRQ]@[a-h][1-8]$/, UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
            function dropMove(r) { said.push(r.key + ':' + (r.vars && r.vars.piece)); }
            function clickableBoardBounds() { reached++; return null; } function noBoardRepush() {}
            ${['refuseUnplayable', 'squareRect', 'squareUnder', 'FITTS_REF_ID', 'fittsScale', 'plannedThinkMs', 'plannedMoveMs', 'simulateMove'].map(n => declSrc(s, n)).join('\n')}`, c);
        return vm.runInContext(`simulateMove('${move}', false)`, c).then(v => ({v, said: c.said, reached: c.reached}));
    };
    // a site that queened by itself: the promotion square read back after the move landed
    const readBack = (where, move, piece) => {
        const c = vm.createContext({Promise, Date, said: []});
        vm.runInContext(`var site = '${where}';
            function isChesscomVariants() { return false; }
            function promiseTimeout() { return Promise.resolve(); }
            function scrapePositionPuz() { return 'w*****w-k-e1*****b-k-a8*****${piece ? piece + '-' + move.slice(2, 4) + '*****' : ''}'; }
            function dropMove(r) { said.push(r.key + ':' + r.vars.piece); }
            ${declSrc(s, 'puzBoard')}
            ${declSrc(s, 'reportQueenedUnderpromotion')}`, c);
        return vm.runInContext(`reportQueenedUnderpromotion('${move}')`, c).then(() => c.said.join(','));
    };
    Promise.all([refused('taketaketake', 'e7e8n'), refused('taketaketake', 'e7e8q'), refused('lichess', 'e7e8n'),
                 readBack('lichess', 'e7e8n', 'w-q'), readBack('chesscom', 'd2d1r', 'b-q'), readBack('lichess', 'e7e8n', 'w-n'),
                 readBack('lichess', 'e7e8q', 'w-q'), readBack('blitztactics', 'e7e8n', 'w-q')])
        .then(([tt, ttQ, li, queened, blackQueened, knight, queenAsked, otherSite]) => {
            ok('CONTENT3-RARE-1 (3.1.343): taketaketake hands an underpromotion back to the user instead of playing a queen',
               tt.v === false && tt.said.join() === 'panel.msg.promo_by_hand:n' && tt.reached === 0, tt);
            ok('...a queen promotion there, and an underpromotion on lichess, go on to be played',
               ttQ.said.length === 0 && ttQ.reached === 1 && li.said.length === 0 && li.reached === 1, [ttQ, li]);
            ok('...a site that made a queen of e7e8n (or of ...d1=R for Black) is said in the panel',
               queened === 'panel.msg.promo_auto_queened:n' && blackQueened === 'panel.msg.promo_auto_queened:r', [queened, blackQueened]);
            ok('...nothing is said when the knight landed, for a queen that was asked for, or on a site without the check',
               knight === '' && queenAsked === '' && otherSite === '', [knight, queenAsked, otherSite]);
        }).catch(e => { fails++; console.log('FAIL CONTENT3-RARE-1 checks threw: ' + e); });
    ok('...the read-back runs once the move has landed', /if \(landed\(\)\) \{ reportQueenedUnderpromotion\(move\); return; \}/.test(s));
}
// ---- chess.com hashed button classes (18.12.2026): Auto-Next found no Next Puzzle button ----
// chess.com's buttons now carry a build hash (cc-button-primary_08ae8e4); `button.cc-button-primary` matched
// nothing. Runs the REAL puzzleNextButton and confirm selectors through a matcher for the two selector forms
// they use (.class and [class*="..."], with or without a tag and an ancestor).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = (tag, cls, label, inBox = 'controls') => ({tagName: tag.toUpperCase(), className: cls, label, inBox, disabled: false, offsetWidth: 80, offsetHeight: 40});
    // one simple selector part: [ancestor ]tag?(.class | [class*="x"])
    const matchOne = (part, e) => {
        const m = /^(?:(\S+) )?([a-z]*)(?:\.([\w-]+)|\[class\*="([^"]+)"\])$/.exec(part.trim());
        if (!m) throw new Error('selector form not covered: ' + part);
        const [, anc, tag, cls, sub] = m;
        if (anc && !(anc.includes('modal') ? e.inBox === 'modal' : anc.includes('popover') ? e.inBox === 'popover' : false)) return false;
        if (tag && e.tagName !== tag.toUpperCase()) return false;
        return cls ? e.className.split(/\s+/).includes(cls) : e.className.includes(sub);
    };
    const run = (els, expr, path = '/puzzles/rated') => {
        const box = {querySelector: (q) => els.find(e => e.inBox === 'controls' && q.split(',').some(p => matchOne(p, e))) || null};
        const doc = {querySelector: (q) => q === '.primary-control-buttons-component' ? box
            : els.find(e => q.split(',').some(p => matchOne(p, e))) || null};
        const c = vm.createContext({document: doc, site: 'chesscom', location: {pathname: path}, chesscomGameOver: () => false});
        vm.runInContext(`${declSrc(s, 'PUZZLE_NEXT_PATHS')}\n${declSrc(s, 'PUZZLE_NEXT_SEL')}\n${declSrc(s, 'CC_PRIMARY')}\n${declSrc(s, 'shown')}
            ${declSrc(s, 'puzzleNextButton')}\n${declSrc(s, 'usableControl')}\n${declSrc(s, 'ccGameControl')}\n${declSrc(s, 'END_ACTION_SITES')}`, c);
        return vm.runInContext(expr, c)?.label ?? null;
    };
    const hashed = [el('button', 'cc-button-component_08ae8e4 cc-button-secondary_08ae8e4 cc-button-large_08ae8e4 primary-control-buttons-fourth', 'Retry'),
                    el('button', 'cc-button-component_08ae8e4 cc-button-primary_08ae8e4 cc-button-large_08ae8e4 primary-control-buttons-half', 'Next Puzzle')];
    const plain = [el('button', 'cc-button-component cc-button-secondary', 'Retry'), el('button', 'cc-button-component cc-button-primary', 'Next Puzzle')];
    ok('CC-HASHED-1: Auto-Next finds Next Puzzle with the hashed class (cc-button-primary_08ae8e4)', run(hashed, 'puzzleNextButton()') === 'Next Puzzle', run(hashed, 'puzzleNextButton()'));
    ok('...still finds it with the plain class', run(plain, 'puzzleNextButton()') === 'Next Puzzle', run(plain, 'puzzleNextButton()'));
    ok('...and never takes the hashed secondary (Retry)', run([hashed[0]], 'puzzleNextButton()') === null, run([hashed[0]], 'puzzleNextButton()'));
    const modal = (cls) => [el('button', cls, 'Yes', 'modal')];
    ok('CC-HASHED-1: the resign/draw confirm finds a modal\'s hashed primary button',
       run(modal('cc-button-component_08ae8e4 cc-button-primary_08ae8e4'), 'END_ACTION_SITES.chesscom.confirm()') === 'Yes');
    ok('...and the plain one', run(modal('cc-button-component cc-button-primary'), 'END_ACTION_SITES.chesscom.confirm()') === 'Yes');
    ok('...but not a hashed secondary', run(modal('cc-button-component_08ae8e4 cc-button-secondary_08ae8e4'), 'END_ACTION_SITES.chesscom.confirm()') === null);
}
// ---- DIRECT-1: mv-probe.js plays a move through the page: the lichess game socket, chess.com's board API ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const mv = fs.readFileSync(ROOT + '/src/scripts/mv-probe.js', 'utf8');
    const boot = (hostname, board = null) => {
        const ls = {}, ev = [];
        const doc = {addEventListener: (t, f) => (ls[t] = ls[t] || []).push(f), querySelector: () => board,
            dispatchEvent: (e) => { ev.push(e); for (const f of ls[e.type] || []) f(e); return true; }};
        const sent = [];
        function WebSocket(url) { this.url = url; this.readyState = 1; this.ls = []; }
        WebSocket.prototype.send = function (d) { sent.push([this.url, d]); };
        WebSocket.prototype.addEventListener = function (t, f) { if (t === 'message') this.ls.push(f); };
        const w = vm.createContext({document: doc, JSON, Date, WebSocket, location: {hostname},
            CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; }, setInterval: () => 0, clearInterval() {}});
        w.window = w; w.addEventListener = () => {};
        vm.runInContext(mv, w);
        const sid = JSON.parse(ev[0].detail).s;
        const ask = (id, u) => { const n = ev.length; doc.dispatchEvent({type: sid + 'm', detail: JSON.stringify({id, u})});
            return ev.slice(n).filter(e => e.type === sid + 'd').map(e => JSON.parse(e.detail)); };
        const answers = () => ev.filter(e => e.type === sid + 'd').map(e => JSON.parse(e.detail));
        return {w, sid, ev, sent, ask, answers, WebSocket};
    };
    const li = boot('lichess.org');
    ok('DIRECT-1: the probe announces on m9 as type mv with a random id', li.ev[0].type === 'm9'
       && JSON.parse(li.ev[0].detail).t === 'mv' && /^m[a-z0-9]{1,8}$/.test(li.sid), li.ev[0].detail);
    ok('DIRECT-1: before the game socket is known, a request is refused at once so the clicks play it',
       JSON.stringify(li.ask(1, 'e2e4')) === JSON.stringify([{id: 1, ok: false, why: 'no-socket'}]), li.answers());
    const lobby = new li.WebSocket('wss://socket1.lichess.org/socket/v5'); lobby.send('null');
    ok('DIRECT-1: a socket that is not a game\'s (/socket/) is never adopted', li.ask(2, 'e2e4')[0].why === 'no-socket');
    const game = new li.WebSocket('wss://socket1.lichess.org/play/abcdefghijkl/v6');
    game.send('null');   // the page's own ping hands the socket over
    li.sent.length = 0;
    ok('DIRECT-1: a request on the adopted game socket is the bare move frame, no answer until the echo',
       li.ask(3, 'e2e4').length === 0 && li.sent.length === 1 && li.sent[0][1] === '{"t":"move","d":{"u":"e2e4"}}', li.sent);
    game.ls[0]({data: '{"t":"move","v":5,"d":{"uci":"e7e5","ply":2}}'});
    ok('DIRECT-1: the opponent\'s move is not our echo', !li.answers().some(a => a.id === 3));
    game.ls[0]({data: '{"t":"move","v":4,"d":{"uci":"e2e4","ply":1}}'});
    const a3 = li.answers().find(a => a.id === 3);
    ok('DIRECT-1: the server\'s echo from the same square confirms it', a3 && a3.ok === true, li.answers());
    li.ask(4, 'e1g1'); game.ls[0]({data: '{"t":"move","d":{"uci":"e1h1","ply":9}}'});
    li.ask(5, 'b7b8q'); game.ls[0]({data: '{"t":"move","d":{"uci":"b7b8","ply":11}}'});
    ok('DIRECT-1: a king-takes-rook castling echo and a promotion echo without its piece both confirm',
       li.answers().filter(a => (a.id === 4 || a.id === 5) && a.ok).length === 2, li.answers());
    game.ls[0]({data: 'p'});
    ok('DIRECT-1: a ping frame is ignored without a throw', true);
    li.ask(7, 'g1f3');   // sent, echo not back yet
    ok('DIRECT-1: a different move while one waits for its echo is refused as pending, and not sent',
       JSON.stringify(li.ask(8, 'b1c3')) === JSON.stringify([{id: 8, ok: false, why: 'pending'}])
       && !li.sent.some(x => x[1].includes('b1c3')), li.sent);
    li.ask(9, 'g1f3');
    ok('DIRECT-1: the same move again is sent (a retry of the one in flight)', li.sent.filter(x => x[1].includes('g1f3')).length === 2, li.sent);
    game.ls[0]({data: '{"t":"move","d":{"uci":"g1f3","ply":13}}'});
    // the wrapped send serves every socket of the page: each frame must leave on the socket it was sent on
    li.sent.length = 0; lobby.send('a'); game.send('b');
    ok('DIRECT-1: the page\'s other sockets still send their own frames, before and after a game is adopted',
       JSON.stringify(li.sent) === JSON.stringify([[lobby.url, 'a'], [game.url, 'b']])
       && (() => { const early = boot('lichess.org'); try { new early.WebSocket('wss://socket1.lichess.org/socket/v5').send('x'); } catch (e) { return false; } return early.sent.length === 1; })(), li.sent);
    game.readyState = 3; li.sent.length = 0;
    ok('DIRECT-1: a closed game socket gets no move, the clicks play it',
       JSON.stringify(li.ask(10, 'd2d4')) === JSON.stringify([{id: 10, ok: false, why: 'no-socket'}]) && li.sent.length === 0, li.sent);
    game.readyState = 1;
    ok('DIRECT-1: a malformed request (not a move) is not sent', li.ask(6, 'e2e9').length === 0 && !li.sent.some(x => x[1].includes('e2e9')), li.sent);
    // chess.com: the board's own game.move
    let fen = 'start', calls = [];
    const g = {getFEN: () => fen, move: (o) => { calls.push(o); if (o.from === 'e2') fen = 'after'; }};
    const cc = boot('www.chess.com', {game: g});
    ok('DIRECT-1: chess.com does not wrap the socket send', cc.WebSocket.prototype.send.toString().includes('sent.push'));
    ok('DIRECT-1: chess.com plays through game.move as a user move and confirms by the FEN',
       cc.ask(1, 'e2e4')[0].ok === true && calls[0].from === 'e2' && calls[0].to === 'e4' && calls[0].userGenerated === true
       && calls[0].animate === false && !('promotion' in calls[0]), calls);
    ok('DIRECT-1: a promotion carries its piece', (cc.ask(2, 'a7a8n'), calls[1].promotion === 'n'), calls[1]);
    ok('DIRECT-1: a move the board refuses (FEN unchanged) answers ok:false', cc.ask(3, 'a2a3')[0].ok === false);
    ok('DIRECT-1: no board answers no-api', boot('www.chess.com', null).ask(1, 'e2e4')[0].why === 'no-api');
}
// ---- DIRECT-2: the content script's side: the request, its timeout, and who may use it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const sent = [];
    const c = vm.createContext({JSON, Promise, setTimeout, clearTimeout, sent, location: {pathname: '/abcdefgh'},
        CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
        document: {dispatchEvent: (e) => { sent.push(e); return true; }}});
    vm.runInContext(`var site = 'lichess', config = {direct_moves: true}, mvSid = 'mq';
        ${declSrc(s, 'UCI_RE')}
        function bgLog() {} function isChesscomVariants() { return false; }
        ${['directMoveWaits', 'directMoveId', 'DIRECT_MOVE_WAIT_MS', 'CC_DIRECT_ROUTES', 'directMoveWanted', 'directMove'].map(n => declSrc(s, n).replace(/^(let|const) /, 'var ')).join('\n')}`, c);
    const want = (m) => vm.runInContext(`directMoveWanted(${JSON.stringify(m)})`, c);
    ok('DIRECT-2: a plain move and a promotion are wanted on lichess', want('e2e4') && want('a7a8q'));
    ok('DIRECT-2: a drop and an antichess king promotion are not (the probe would not take them)', !want('P@e4') && !want('a7a8k'));
    vm.runInContext(`config.direct_moves = false`, c);
    ok('DIRECT-2: off, nothing is wanted', !want('e2e4'));
    vm.runInContext(`config.direct_moves = true; mvSid = null`, c);
    ok('DIRECT-2: no probe announced, nothing is wanted', !want('e2e4'));
    vm.runInContext(`mvSid = 'mq'; site = 'chesscom'`, c);
    const ccAt = (path) => { c.location.pathname = path; return want('e2e4'); };
    ok('DIRECT-2: chess.com: against the computer and on puzzle pages', ccAt('/play/computer') && ccAt('/puzzles/rated') && ccAt('/daily-chess-puzzle'));
    ok('DIRECT-2: chess.com: never in a live or daily game, where a direct move is untested',
       !ccAt('/game/live/123456') && !ccAt('/play/online') && !ccAt('/game/daily/99') && !ccAt('/game/123456'));
    c.location.pathname = '/play/computer';
    vm.runInContext(`isChesscomVariants = () => true`, c);
    ok('DIRECT-2: chess.com\'s variants boards are left to the clicks', !want('e2e4'));
    vm.runInContext(`site = 'chessbase'; isChesscomVariants = () => false`, c);
    ok('DIRECT-2: other sites are left to the clicks', !want('e2e4'));
    vm.runInContext(`site = 'lichess'`, c);
    (async () => {
        const p = vm.runInContext(`directMove('e2e4')`, c);
        const req = JSON.parse(sent[0].detail);
        ok('DIRECT-2: the request goes on the probe\'s channel with an id and the move', sent[0].type === 'mqm' && req.u === 'e2e4' && req.id > 0, sent[0]);
        // as the probe's answer listener does: forget the request, then settle it
        const answer = (id, r) => vm.runInContext(`(() => { const f = directMoveWaits.get(${id}); directMoveWaits.delete(${id}); f(${JSON.stringify(r)}); })()`, c);
        answer(req.id, {id: req.id, ok: true, ms: 21});
        ok('DIRECT-2: a confirmed answer resolves true', (await p) === true);
        const q = vm.runInContext(`directMove('e2e4')`, c);
        const id2 = JSON.parse(sent[1].detail).id;
        answer(id2, {id: id2, ok: false, why: 'no-socket'});
        ok('DIRECT-2: a refusal resolves null, so the caller clicks', (await q) === null);
        const pq = vm.runInContext(`directMove('e2e4')`, c);
        const id3 = JSON.parse(sent[2].detail).id;
        answer(id3, {id: id3, ok: false, why: 'pending'});
        ok('DIRECT-2: pending resolves false: nothing is played, the awaited echo brings the next position', (await pq) === false);
        vm.runInContext(`DIRECT_MOVE_WAIT_MS = 30`, c);   // a var here: no answer at all
        const t0 = Date.now(), r = await vm.runInContext(`directMove('e2e4')`, c);
        ok('DIRECT-2: no answer in time resolves null and forgets the request', r === null && Date.now() - t0 < 1000
           && vm.runInContext('directMoveWaits.size', c) === 0, r);
    })();
    ok('DIRECT-2: only the verified (own-turn) path asks for a direct move, on its FIRST attempt only (a retry clicks)',
       /const firstAttempt = before === null;[\s\S]{0,2000}?if \(await simulateMove\(move, ds, think, sessionGen, firstAttempt\) === false\) return;/.test(s)
       && (s.match(/simulateMove\(move, ds, think, sessionGen, /g) || []).length === 1
       && (s.match(/simulateMove\([^)]*\b(true|firstAttempt)\)/g) || []).length === 1);
    ok('DIRECT-2: a pending answer plays nothing (no clicks)', /if \(played === false\) \{[\s\S]{0,900}?return false;/.test(s)
       && !/if \(played === false\) \{[\s\S]{0,900}?performSimulatedMoveClicks[\s\S]{0,50}?return false;/.test(s));
    // the echo it waits for never coming left the turn sitting: asked again once the probe would send
    const probe = fs.readFileSync(ROOT + '/src/scripts/mv-probe.js', 'utf8');
    const pendingMs = +(/const PENDING_MS = (\d+);/.exec(probe) || [])[1], retryMs = +(/const DIRECT_PENDING_RETRY_MS = (\d+);/.exec(s) || [])[1];
    ok('DIRECT-PENDING-1: a pending move is asked for again after the probe\'s own wait, only on the same board and session',
       retryMs > pendingMs && pendingMs > 0
       && /if \(played === false\) \{[\s\S]{0,700}?setTimeout\(\(\) => \{\s*if \(moveGen === gen && !moving && boardStillMatchesAnalysis\(forPush\)\) repushAsResume\(\);\s*\}, DIRECT_PENDING_RETRY_MS\);/.test(s),
       [pendingMs, retryMs]);
    ok('DIRECT-2: the direct move runs the same last checks as the clicks before anything reaches the page',
       /if \(direct && directMoveWanted\(move\)\) \{\s*if \(!stillPlayable\(\)\) return false;\s*const played = await directMove\(move\);/.test(s));
}
// ---- DIRECT-3: Direct Moves on, a game page still answers nothing on m9 (no install check) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = cs.indexOf('let ttState = null, ttSid = null;'), b = cs.indexOf('const puzzleCaptures = new Map();', a);
    const run = (url, stored) => {
        const u = new URL(url), listening = [], sent = [];
        const c = vm.createContext({location: {hostname: u.hostname, pathname: u.pathname}, JSON, puzSid: null, mvSid: null,
            config: null, schedulePush() {}, acceptPuzzleCaptures() {}, CustomEvent: function (n) { this.type = n; },
            directMoveWaits: new Map(),
            chrome: {storage: {local: {get: (k, cb) => cb({[k]: stored[k]})}}},
            // the DOM drops a second identical (type, listener) pair
            document: {addEventListener: (n, f) => { if (!listening.some(([n2, f2]) => n2 === n && f2 === f)) listening.push([n, f]); },
                       dispatchEvent: (e) => sent.push(e.type)}});
        vm.runInContext(cs.slice(a, b), c);
        const m9 = listening.filter(([n]) => n === 'm9');
        for (const [, f] of m9) { f({detail: JSON.stringify({t: 'puz', s: 'zz'})}); f({detail: JSON.stringify({t: 'mv', s: 'yy'})}); }
        return {m9: m9.length, replied: sent.includes('zzr'), mv: vm.runInContext('mvSid', c),
                mvListen: listening.some(([n]) => n === 'yyd')};
    };
    const g = run('https://lichess.org/abcdefgh', {direct_moves: 'true'});
    ok('DIRECT-3: on a lichess game page with Direct Moves on, m9 is listened to for mv only: a puz announce gets no reply',
       g.m9 === 1 && !g.replied && g.mv === 'yy' && g.mvListen, g);
    const off = run('https://lichess.org/abcdefgh', {});
    ok('DIRECT-3: Direct Moves off: nothing listens on a game page', off.m9 === 0 && off.mv === null, off);
    const pz = run('https://www.chess.com/puzzles/rated', {direct_moves: 'true', puzzle_capture: 'true'});
    ok('DIRECT-3: a puzzle page with both on takes both probes, one listener', pz.m9 === 1 && pz.replied && pz.mv === 'yy', pz);
}
// ---- PICKER-1: a promotion picker left open by a lost piece click is answered with the piece only ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // analysed: white pawns on b7, a7 and c7 (a7 and c7 can both capture onto b8)
    const FP = 'white|w*****w-p-b7*****w-p-a7*****w-p-c7*****w-k-c6*****b-k-f5';
    // chess.com pieces as the site draws them ("piece wp square-28"), from the same scrape string
    const puzPieces = (str) => str.split('*****').slice(1).map(t => t.split('-')).map(([col, pc, sq]) => {
        const cls = ['piece', col + pc, `square-${sq.charCodeAt(0) - 96}${sq[1]}`];
        return {classList: {contains: (x) => cls.includes(x)}};
    });
    const c = vm.createContext({rect: null, orient: 'white', site: 'chesscom', lastPushKey: null, puzPieces,
        scraped: 'w*****w-p-b8*****w-p-a7*****w-p-c7*****w-k-c6*****b-k-f5'});   // b7 pawn sits on b8 under the picker
    vm.runInContext(`${declSrc(s, 'squareIndex8')}
        ${declSrc(s, 'UCI_RE')}
        ${declSrc(s, 'puzBoard')}
        ${declSrc(s, 'squareOccupied')}
        function tryScrapePosition() { return scraped; }
        function getPieces() { return puzPieces(scraped); }
        function isChesscomVariants() { return false; }
        function getPromotionSelection() { return rect ? {getBoundingClientRect: () => rect} : undefined; }
        function clickableBoardBounds() { return {x: 0, y: 0, width: 800, height: 800}; }
        function getOrientation() { return orient; }
        ${declSrc(s, 'openPickerFor')}`, c);
    const at = (x, w = 100) => ({x, y: 0, width: w, height: w});
    const got = (m, fp = FP) => !!vm.runInContext(`openPickerFor(${JSON.stringify(m)}, ${JSON.stringify(fp)})`, c);
    c.rect = at(100);   // over the b-file, white at the bottom
    ok('PICKER-1: an open picker over the promotion\'s file is found', got('b7b8q'));
    ok('PICKER-1: not for a move that is no promotion', !got('b7b8') && !got('e2e4'));
    ok('PICKER-1: not for a picker over another file (another pawn\'s promotion)', !got('d7d8q'));
    ok('PICKER-1: not when the move\'s pawn is still on its from-square (a picker another pawn left on the same target: axb8 vs cxb8)',
       !got('a7b8q') && !got('c7b8q'));
    ok('PICKER-1: not without an analysed position to compare with', !got('b7b8q', null));
    c.site = 'lichess';
    ok('PICKER-1: lichess reads the from-square from the scrape', got('b7b8q') && !got('c7b8q'));
    c.scraped = 'no';
    ok('PICKER-1: an unreadable board is not taken as an empty from-square', !got('b7b8q'));
    c.scraped = 'w*****w-p-b8*****w-p-a7*****w-p-c7*****w-k-c6*****b-k-f5'; c.site = 'chesscom';
    c.orient = 'black';
    ok('PICKER-1: the file is read through the orientation (b-file is the 7th column for Black)', !got('b7b8q') && (c.rect = at(600), got('b7b8q')));
    c.rect = at(100, 0);
    ok('PICKER-1: a picker in the DOM but not on screen (closed) is not open', !got('b7b8q'));
    c.site = 'taketaketake'; c.rect = at(600);
    ok('PICKER-1: no DOM picker on taketaketake', !got('b7b8q'));
    ok('PICKER-1: the automove handler checks for the open picker BEFORE the board-match drop, and plays the piece only',
       /if \(!response\.fourpc && !response\.pv && !response\.premoves && openPickerFor\(response\.move, response\.forPush\)\) \{[\s\S]{0,400}?simulatePromotionClicks\(response\.move\[4\]\)[\s\S]{0,900}?\.finally\(\(\) => endMoving\(gen\)\);\s*return;\s*\}\s*if \(!response\.fourpc && !boardStillMatchesAnalysis/.test(s));
    const branch = s.slice(s.indexOf("alog('PROMOTION: the picker is still open"), s.indexOf("if (!response.fourpc && !boardStillMatchesAnalysis"));
    ok('PICKER-1: a refused click is re-pushed only slowly, any other failure at once',
       /if \(!e\?\.clickRefused\) repushAsResume\(\); else repushAfterRefusal\(\);/.test(branch));
    ok('PICKER-1: a picker still open after the click asks again (a resume, past the popup\'s dedupe)',
       /PICKER_RECHECK_MS[\s\S]{0,200}?if \(openPickerFor\(response\.move, response\.forPush\)\) repushAsResume\(\);/.test(branch));
}
// ---- COVER-1: the diagnostic names a site dialog that covers the board (clicks land on it, not the board) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const el = (tag, cls, text, parent = null) => ({tagName: tag.toUpperCase(), className: cls, innerText: text, parent,
        getAttribute: (a) => a === 'class' ? cls : null,
        closest(sel) {
            const m = (e) => (/dialog/.test(sel) && e.tagName === 'DIALOG') || (/\*="modal"/.test(sel) && /modal/.test(e.className));
            for (let e = this; e; e = e.parent) if (m(e)) return e;
            return null;
        }});
    const board = {getBoundingClientRect: () => ({x: 100, y: 0, width: 800, height: 800}), contains: (e) => e?.inBoard === true};
    const c = vm.createContext({board, overlayHost: {host: 1}, hit: null, asked: null,
        document: {elementFromPoint: (x, y) => { c.asked = [x, y]; return c.hit; }}});
    vm.runInContext(`function getBoard() { return board; }\n${declSrc(s, 'boardCover')}`, c);
    const cover = () => vm.runInContext('boardCover()', c);
    c.hit = {inBoard: true, tagName: 'DIV', className: 'piece wp square-28'};
    ok('COVER-1: a piece (inside the board) is not a cover', cover() === null);
    ok('COVER-1: the middle of the board is probed', JSON.stringify(c.asked) === '[500,400]', c.asked);
    c.hit = c.overlayHost;
    ok('COVER-1: our own panel/overlay is not a cover', cover() === null);
    const dlg = el('dialog', 'cc-modal-component modal-trial-component', 'Sign up to keep   solving puzzles! 500K+ puzzles');
    c.hit = el('div', 'modal-trial-title', 'Sign up', dlg);
    ok('COVER-1: a site dialog is named by the dialog, with its text', cover() === 'dialog.cc-modal-component "Sign up to keep solving puzzles! 500K+ puzzles"', cover());
    c.hit = el('div', 'modal-x-body', 'Upgrade', el('div', 'modal-x', 'Upgrade to keep going'));
    ok('COVER-1: with no dialog element, the nearest *modal* box is named', cover() === 'div.modal-x-body "Upgrade"', cover());
    const svg = {tagName: 'svg', className: {baseVal: 'coords'}, getAttribute: () => 'coords', textContent: '', closest: () => null};
    c.hit = svg;
    ok('COVER-1: an SVG cover gets its class attribute, not "[object ...]" or "undefined"', cover() === 'svg.coords ""', cover());
    const layers = {contains: (e) => e === c.sibling};
    c.sibling = {tagName: 'DIV', className: 'piece', closest: () => null};
    board.closest = (sel) => sel === '.TheBoard-layers' ? layers : null;
    c.hit = c.sibling;
    ok('COVER-1: chess.com variants: a piece in a sibling layer of the squares is not a cover', cover() === null, cover());
    delete board.closest;
    ok('COVER-1: the status line carries it as boardCovered=', /boardCovered=\$\{c\}/.test(s) && /const c = boardCover\(\)/.test(s));
}
// ---- PUZZLE-VERIFY-1: Puzzle Mode's one move on our turn is verified (retries, then a resume re-push) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = declSrc(cs, 'handleExtensionMessage'), helpers = ['answerPositionPoll', 'playAutomove', 'adoptPanelConfig', 'setPanelStyle'].map(n => declSrc(cs, n)).join('\n');
    const route = (msg) => {
        const calls = [];
        const vars = {moving: false, movingSince: 0, movingSpeculative: false, config: {autoplay: true, background_play: true},
            location: {pathname: '/training', href: ''}, document: {visibilityState: 'visible', hasFocus: () => true},
            console: {log() {}, warn() {}}, tabActive: () => true, boardStillMatchesAnalysis: () => true, beginMoving: () => 1,
            is4PCGame: () => false, openPickerFor: () => null,
            simulateMoveVerified: (...a) => { calls.push(['verified', a[0], a[2]]); return Promise.resolve(); },
            simulatePvMoves: (pv) => { calls.push(['pv', pv.join(' ')]); return Promise.resolve(); }};
        const scope = new Proxy(vars, {has: (t, k) => (k in t) || !(k in globalThis),
            get: (t, k) => (k in t) ? t[k] : (k === Symbol.unscopables ? undefined : () => Promise.resolve()),
            set: (t, k, v) => { t[k] = v; return true; }});
        const handle = new Function('scope', 'with (scope) { ' + helpers + '\nreturn (' + src + '); }')(scope);
        handle({automove: true, ...msg}, null, () => {});
        return calls;
    };
    ok('PUZZLE-VERIFY-1: a one-move pv on our turn goes through the verified path',
       JSON.stringify(route({pv: ['e2e4'], verify: true})) === '[["verified","e2e4",true]]', route({pv: ['e2e4'], verify: true}));
    ok('PUZZLE-VERIFY-1: a real line (several plies) keeps the line player', JSON.stringify(route({pv: ['e2e4', 'e7e5', 'g1f3'], verify: true})) === '[["pv","e2e4 e7e5 g1f3"]]');
    ok('PUZZLE-VERIFY-1: an unverified one-move pv (a blind premove) is not retried', JSON.stringify(route({pv: ['e2e4'], verify: false})) === '[["pv","e2e4"]]');
}
// ---- REFUSED-RETRY-1: a click Chrome refused is asked again slowly on the same board, not given up ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const timers = [];
    const c = vm.createContext({setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, clearTimeout() {}, Math, pushes: 0, console: {warn() {}}});
    vm.runInContext(`var lastPushKey = 'white|A', lastDisplayKey = 'white|A', resumePush = false, moving = false;
        function schedulePush() { pushes++; lastPushKey = 'white|A'; }
        ${['repushAsResume', 'REFUSED_RETRY_MS', 'REFUSED_RETRY_MAX', 'refusedRetry', 'repushAfterRefusal'].map(n => declSrc(src, n)).join('\n')}`, c);
    vm.runInContext('repushAfterRefusal()', c);
    timers.shift().f();
    ok('REFUSED-RETRY-1: a refused click is asked again on the same board (it used to end the move for good)', c.pushes === 1, c.pushes);
    vm.runInContext('repushAfterRefusal()', c);
    const second = timers.shift();
    vm.runInContext('repushAfterRefusal()', c);
    ok('REFUSED-RETRY-1: ...slowly, with a growing wait (10 s, 30 s, then 60 s)', second.ms === 30000 && timers[0].ms === 60000, [second.ms, timers[0]?.ms]);
    vm.runInContext(`lastPushKey = 'white|B'`, c); timers.shift().f();
    ok('REFUSED-RETRY-1: a board that moved on is not re-pushed by the stale retry', c.pushes === 1, c.pushes);
    timers.length = 0; vm.runInContext(`lastPushKey = 'white|C'`, c);
    for (let i = 0; i < 15; i++) vm.runInContext('repushAfterRefusal()', c);
    ok('REFUSED-RETRY-1: at most ten slow retries on one board (a policy that never lifts is not searched for good)', timers.length === 10, timers.length);
    timers.length = 0; vm.runInContext(`lastPushKey = null; repushAfterRefusal(); lastPushKey = 'white|D'`, c);
    const p0 = c.pushes; timers.shift().f();
    ok('REFUSED-RETRY-1: a key read as null still asks (it used to drop the retry silently)', c.pushes === p0 + 1, c.pushes - p0);
    ok('REFUSED-RETRY-1: the automove failure path uses it', /if \(e\?\.clickRefused\) \{ repushAfterRefusal\(\); return; \}/.test(src));
})().catch(e => { fails++; console.log('FAIL REFUSED-RETRY-1 threw: ' + (e && e.stack || e)); });
// ---- GRIND-REARM-1: a Grind press that did not start a game is tried again while the end box stays ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const timers = [];
    const c = vm.createContext({setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, console: {debug() {}}});
    vm.runInContext(`var site = 'lichess', grindTimer = null, grindSeenFollowUp = true, box = {};
        const GRIND_SITES = {lichess: {box: () => box}};
        ${['GRIND_REARM_MS', 'GRIND_REARMS', 'grindRearm', 'grindRearmLater'].map(n => declSrc(src, n)).join('\n')}`, c);
    vm.runInContext('grindRearmLater()', c);
    timers.shift().f();
    ok('GRIND-REARM-1: the same end box still up after the attempt re-arms Grind (it sat on a finished game for good)',
       vm.runInContext('grindSeenFollowUp', c) === false);
    vm.runInContext('grindSeenFollowUp = true; grindRearmLater(); grindRearmLater(); grindRearmLater()', c);
    ok('GRIND-REARM-1: ...at most twice per box', timers.length === 1, timers.length);
    vm.runInContext('grindSeenFollowUp = true; box = {}', c); timers.shift().f();
    ok('GRIND-REARM-1: a different box (a new game ended) is not re-armed by the old timer', vm.runInContext('grindSeenFollowUp', c) === true);
    ok('GRIND-REARM-1: the countdown arms it before it clicks, found button or not',
       /const btn = grindNewGameButton\(\);\s*grindRearmLater\(\);\s*if \(!btn\) return/.test(src));
}
// ---- BGPLAY-RELEASE-1: switching Background Play on releases a move held while the tab was away ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = declSrc(cs, 'handleExtensionMessage'), helpers = ['answerPositionPoll', 'playAutomove', 'adoptPanelConfig', 'setPanelStyle'].map(n => declSrc(cs, n)).join('\n');
    const run = (deferred, bg) => {
        const vars = {moving: false, moveTiming: null, deferredWhileHidden: deferred, resumePush: false, lastPushKey: 'k', lastDisplayKey: 'k',
            config: null, pushes: 0, schedulePush() { vars.pushes++; }, console: {log() {}, warn() {}}};
        const scope = new Proxy(vars, {has: (t, k) => (k in t) || !(k in globalThis),
            get: (t, k) => (k in t) ? t[k] : (k === Symbol.unscopables ? undefined : () => undefined),
            set: (t, k, v) => { t[k] = v; return true; }});
        new Function('scope', 'with (scope) { ' + helpers + '\nreturn (' + src + '); }')(scope)({pushConfig: true, config: {background_play: bg, move_time: 100}}, null, () => {});
        return {deferred: vars.deferredWhileHidden, resume: vars.resumePush, pushes: vars.pushes};
    };
    const on = run(true, true), off = run(true, false), none = run(false, true);
    ok('BGPLAY-RELEASE-1: a held move is pushed again as a resume when Background Play is switched on (it sat until you came back)',
       on.deferred === false && on.resume === true && on.pushes === 1, on);
    ok('BGPLAY-RELEASE-1: ...still held with Background Play off, and no resume without a held move',
       off.deferred === true && off.resume === false && none.resume === false, {off, none});
}
// ---- NO-BOARD-1: a move dropped for want of a board is asked for again a moment later ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const timers = [];
    const c = vm.createContext({setTimeout: (f, ms) => { timers.push({f, ms}); }, pushes: 0});
    vm.runInContext(`var moving = false, lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false;
        function schedulePush() { pushes++; }
        ${['repushAsResume', 'NO_BOARD_RETRY_MS', 'noBoardRetry', 'noBoardRepush'].map(n => declSrc(src, n)).join('\n')}`, c);
    vm.runInContext('noBoardRepush()', c); (timers.shift() || {f() {}}).f();
    ok('NO-BOARD-1: the position is pushed again as a resume (the dropped move sat behind the panel\'s dedupe)',
       c.pushes === 1 && vm.runInContext('resumePush', c) === true, c.pushes);
    timers.length = 0;
    for (let i = 0; i < 6; i++) vm.runInContext(`lastPushKey = 'k2'; noBoardRepush()`, c);   // a fresh board
    ok('NO-BOARD-1: ...three times at most on one board, waiting longer each time (a model-read site with no clickable board looped every second)',
       timers.length === 3 && timers.map(t => t.ms).join() === '1000,3000,10000', timers.map(t => t.ms));
    ok('NO-BOARD-1: both no-board drops call it',
       /console\.warn\('Mephisto: no board to click on'\);\s*noBoardRepush\(\);/.test(src)
       && /bgLog\('DROPPED: no board to click on', \{site\}\);\s*noBoardRepush\(\);/.test(src));
}
// ---- PUZ-ORIGIN-1: a chess.com highlight that stays on an occupied origin stops refusing the scrape ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pc = (code, sq) => ({classList: ['piece', code, 'square-' + sq]});
    const hl = (sq) => ({className: 'highlight square-' + sq});
    let hls = [hl('52'), hl('54')], pawn = '52';   // e2 -> e4, but a pawn still on e2
    const clock = {t: 1e6};
    const ctx = vm.createContext({site: 'chesscom', isAnimating: () => false, animationStalled: () => false, getTurn: () => 'w',
        getPieces: () => [pc('wk', '51'), pc('bk', '58'), pc('wp', pawn)], getLastMoveHighlights: () => hls, String, Error, Date: {now: () => clock.t}});
    vm.runInContext(['lastPuzPlacement', 'lastPuzHighlight', 'puzTearKey', 'puzTearCount', 'PUZ_TEAR_RETRIES',
        'puzOriginKey', 'puzOriginSince', 'PUZ_ORIGIN_STALE_MS', 'chesscomSquareOf', 'scrapePositionPuz'].map(n => declSrc(s, n)).join('\n'), ctx);
    const tries = (n, stepMs = 0) => { const out = []; for (let i = 0; i < n; i++) { clock.t += stepMs; try { out.push(vm.runInContext('scrapePositionPuz()', ctx)); } catch (e) { out.push(/mid-update/.test(e.message) ? 'torn' : 'threw: ' + e.message); } } return out; };
    const first = tries(40);   // a burst (the underpromotion check reads every 60 ms): reads alone accept nothing
    ok('PUZ-ORIGIN-1: a piece still on the highlighted origin is a torn read, however many reads come at once', first.every(r => r === 'torn'), first.slice(-1));
    const later = tries(10, 500);
    const at = later.findIndex(r => r !== 'torn');
    ok('PUZ-ORIGIN-1: ...but one that persists 3 s is taken as pieces only, with no last move (it refused every scrape for good)',
       at === 5 && !/lm-/.test(later[at]) && later.slice(at).every(r => r === later[at]), [at, later[at]]);
    hls = [hl('52'), hl('53')]; pawn = '53';   // a real new move e2 -> e3: read as before
    const fresh = tries(1)[0];
    ok('PUZ-ORIGIN-1: a consistent highlight still ships its last move', /lm-e2e3\*{5}$/.test(fresh), fresh);
}
// ---- OVER-RECHECK-1: a move held as "game over" is asked for again once the page no longer reads as over ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const timers = [];
    const c = vm.createContext({setTimeout: (f, ms) => { timers.push({f, ms}); return timers.length; }, clearTimeout() {}, pushes: 0, over: true});
    vm.runInContext(`var moving = false, lastPushKey = 'k', lastDisplayKey = 'k', resumePush = false;
        function schedulePush() { pushes++; lastPushKey = 'pushed'; } function chesscomGameOver() { return over; } function isChesscomVariants() { return false; }
        ${['ccGameEnded', 'repushAsResume', 'OVER_RECHECK_MS', 'OVER_RECHECKS', 'overRecheckTimer', 'recheckOverLater'].map(n => declSrc(src, n)).join('\n')}`, c);
    vm.runInContext('recheckOverLater()', c);
    for (let i = 0; i < 3; i++) timers.shift().f();
    ok('OVER-RECHECK-1: while the game reads as over nothing is pushed, and it keeps looking', c.pushes === 0 && timers.length === 1, [c.pushes, timers.length]);
    c.over = false; timers.shift().f();
    ok('OVER-RECHECK-1: once it no longer reads as over the position goes out as a resume (the dropped move sat behind the dedupe)',
       c.pushes === 1 && vm.runInContext('resumePush', c) === true && timers.length === 0, [c.pushes, timers.length]);
    c.over = true; c.pushes = 0; timers.length = 0;
    vm.runInContext('recheckOverLater()', c);
    let n = 0; while (timers.length && n < 50) { timers.shift().f(); n++; }
    ok('OVER-RECHECK-1: a game that stays over is looked at a bounded number of times', n === vm.runInContext('OVER_RECHECKS', c) && c.pushes === 0, n);
    timers.length = 0; vm.runInContext(`lastPushKey = 'k'; recheckOverLater(); lastPushKey = 'next game'`, c); c.over = false; timers.shift().f();
    ok('OVER-RECHECK-1: ...and a position pushed the normal way meanwhile (a new game) owes nothing', c.pushes === 0, c.pushes);
    ok('OVER-RECHECK-1: the after-think "over" drop starts it',
       /if \(held === 'hidden'\) deferredWhileHidden = true;[^\n]*\n\s*if \(held === 'over'\) \{ sayGameOver\(\); recheckOverLater\(\); \}/.test(src));
}
// ---- the 8x8 variants boards without their coordinate labels: which side is at the bottom, and the squares ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lib = {}; lib.self = lib; vm.createContext(lib); vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), lib);
    const Chess = vm.runInContext('Chess', lib), S = 90, pageWorld = require('../fake-world').fakeWorld(fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8'));
    const rect = (x, y, w) => ({left: x, top: y, width: w, height: w, right: x + w, bottom: y + w});
    const mk = () => {
        const w = {sans: [], fen: new Chess().fen(), black: false, labels: false, at: null, slide: 0};
        const node = (attrs, text = '') => ({textContent: text, getAttribute: n => attrs[n] ?? null, hasAttribute: n => n in attrs, getBoundingClientRect: () => rect(0, 0, 8 * S)});
        const men = () => { const out = []; w.fen.split(' ')[0].split('/').forEach((rank, y) => { let x = 0; for (const ch of rank) { if (/\d/.test(ch)) { x += +ch; continue; }
            const [X, Y] = w.black ? [7 - x, 7 - y] : [x, y]; x++; out.push(node({'data-piece': ch.toUpperCase(), 'data-color': ch < 'a' ? '5' : '6', style: `transform: translate(${X * S + w.slide}px, ${Y * S}px)`})); } }); return out; };
        const coords = {getAttribute: () => 'Coordinates-component', parentElement: node({}), querySelectorAll: () => !w.labels ? [] : [...'12345678'].flatMap((_, i) => [node({x: '0.02', y: String(i + .2)}, String(w.black ? i + 1 : 8 - i)), node({x: String(i + .85), y: '7.95'}, 'abcdefgh'[w.black ? 7 - i : i])])};
        const st = {site: 'chesscom', location: {pathname: '/variants/king-of-the-hill/game/1'}, Chess, getBoard: () => node({}), getMoveRecords: () => w.sans.map(s => ({textContent: s})),
            document: {querySelector: q => q === '.moves-atMoveOfTotal' && w.at != null ? {textContent: `${w.at}/${w.sans.length}`} : null, querySelectorAll: q => q === 'svg' ? [coords] : men()}};
        return Object.assign(w, pageWorld.world(['CC_VARIANTS_COLORS', 'FOURPC_FILES', 'detectChesscomVariant', 'labelGeometry', 'variantsGeometry', 'variantsPliesShown', 'variantsReplayMemo', 'variantsReplay', 'variantsSide', 'getChesscomVariantsOrientation', 'variantsMen', 'variantsSideFromList', 'variantsSideByHeight'], st));
    };
    const play = (w, sans, plies = sans.length) => { const c = new Chess('kingofthehill'); sans.slice(0, plies).forEach(m => c.move(m)); return Object.assign(w, {sans, fen: c.fen()}); };
    const side = (w) => [false, true].map(b => { w.black = b; return w.getChesscomVariantsOrientation(); }), BOTH = ['white', 'black'];
    ok('variants board: the side at the bottom, from the first move on, without labels', String(side(mk())) === String(BOTH) && String(side(play(mk(), ['e4', 'e5', 'Nf3']))) === String(BOTH));
    // White's king and pawn end up in Black's camp, Black's king and bishop in White's: their heights say the opposite
    const CROSSED = 'b4 e5 f4 exf4 Nc3 Ke7 Kf2 Ke6 h4 Qxh4+ Rxh4 Kf5 Rxf4+ Kxf4 Nf3 Kf5 Kg3 Bxb4 Kh4 Bxc3 Kh5 Bxa1 d4 Ke4 Qd2 a6 Qh6 Nxh6 Bd2 Ng8 a3 c6 d5 b5 dxc6 Nxc6 Bc1 Bb7 c3 Bxc3 Nd2+ Ke3 a4 Kf2 axb5 Kg1 bxc6 dxc6 Nf3+ Kxf1 g3 Kxe2 Nd2 Ke1 Kg5 Bxd2+ Bxd2+ Kd1 Kg4 a5 Kg5 Kxd2 g4 Kd1 Kh5 Ke1 g5 Rb8 Kh4 Bc8 Kh5 Bb7 Kh4 Nh6 Kh5 Rhc8 gxh6 g5 Kxg5 Kd1 Kf6 Ba6 Kg7 Kc2 Kxf7 Be2'.split(' ');
    const far = play(mk(), CROSSED); far.black = true;
    ok('...the heights alone read a crossed endgame upside down (the control)', far.variantsSideByHeight() === 'white');
    ok('...the move list reads it right, both ways round', String(side(far)) === String(BOTH), side(far));
    const step = play(mk(), CROSSED, CROSSED.length - 2); step.at = CROSSED.length - 2; ok('...also when an analysis board shows an earlier move', String(side(step)) === String(BOTH));
    const shown = Object.assign(play(mk(), CROSSED), {labels: true, sans: ['Zz9']}); ok('...and where the page shows its labels, they decide', String(side(shown)) === String(BOTH), side(shown));
    {
        const w = mk(), seen = [], see = () => seen.push(w.getChesscomVariantsOrientation()); see();
        w.sans = ['Zz9']; w.fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w'; see();        // a list chess.js cannot replay
        w.slide = 30; w.black = true; see(); w.slide = 0; see();                                        // a flip read half-way
        w.black = false; w.fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b'; see();          // a flip and a move between two readings
        w.fen = '8/8/3K4/6p1/8/6P1/3k4/8 b'; see();
        ok('...a list that does not replay keeps the last side, turned by most of the pieces, never from a board in motion', String(seen) === 'white,white,white,black,white,white', seen);
    }
    const g = play(mk(), ['e4']), a = g.variantsGeometry(); g.black = true; const b = g.variantsGeometry();
    ok('...and the squares follow from it', a?.fileAt[0] + a?.rankAt[0] === 'a8' && a.fileAt[7] + a.rankAt[7] === 'h1' && a.size === S && b?.fileAt[0] + b?.rankAt[0] === 'h1', [a, b]);

    // chess.com mirrors the 2x2 promotion picker near the bottom edge: rook and knight on top
    const picker = (pos, named = true, inOptions = false) => {
        const kids = Object.entries(pos).map(([p, [x, y]]) => ({getAttribute: n => (named && n === 'data-piece' ? p : null), querySelector: () => null, getBoundingClientRect: () => ({...rect(x * S, y * S, S), p})}));
        const f = pageWorld.world(['FOURPC_PROMO_ORDER', 'findTheBoardPromoPicker', 'getPromotionSelection'], {document: {querySelector: q => inOptions && kids.find(k => q === `.TheBoard-options [data-piece="${k.getAttribute('data-piece')}"]`) || null, querySelectorAll: () => [{children: kids, getBoundingClientRect: () => rect(0, 0, 2 * S)}]}, site: 'chesscom', isChesscomVariants: () => true, variantsGeometry: () => ({size: S, rect: rect(0, 0, 8 * S)})});
        return [...'qbrn'].map(p => f.getPromotionSelection(p)?.getBoundingClientRect().p ?? '-').join(''); };
    const UP = {Q: [0, 0], R: [0, 1], B: [1, 0], N: [1, 1]}, LOW = {Q: [0, 1], R: [0, 0], B: [1, 1], N: [1, 0]}, picks = [picker(UP), picker(LOW), picker(UP, false)];
    ok('PROMO: a piece is picked by its name in the mirrored picker too, and by its place where it has none', String(picks) === 'QBRN,QBRN,QBRN', picks);
    ok('...also in a picker of two, which Trap Door shows when only those can move on', picker({Q: [0, 0], R: [0, 1]}, true, true) === 'Q-R-' && picker(LOW, true, true) === 'QBRN');
    ok('...every made-up page names real functions', pageWorld.typos().length === 0, pageWorld.typos());
}
// ---- IDEA-17: Grind Mode stops by itself: games in a run, games a day, nobody at the computer ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const store = {};                                       // one browser: every page shares it
    const clock = {now: new Date(2026, 11, 20, 12, 0).getTime()};
    const page = (config, {site = 'lichess', path = '/abcd1234', idle = 'active', offer = false} = {}) => {
        const st = {timers: [], clicks: [], held: [], logs: [], asked: [], over: true, idle, offer};
        const c = vm.createContext({console: {debug() {}}, Math, Number, Promise, JSON, location: {pathname: path}, st, site,
            Date: class extends Date { constructor(...a) { super(...(a.length ? a : [clock.now])); } static now() { return clock.now; } },
            setTimeout: (f) => st.timers.push(f), clearTimeout: (id) => { st.timers[id - 1] = null; },
            chrome: {storage: {local: {get: async (k) => (k in store ? {[k]: JSON.parse(store[k])} : {}), set: async (o) => { for (const k in o) store[k] = JSON.stringify(o[k]); }}},
                     runtime: {sendMessage: async (m) => { st.asked.push(m); return {state: st.idle}; }}},
            panelRunning: () => true, heldWhileAway: () => false, rematchOffer: () => (st.offer ? st.btn : null), bgLogAlways: (m, d) => st.logs.push(d?.why),
            grindNewGameButton: () => ({textContent: 'New'}), grindClick: () => st.clicks.push('grind'), grindRearmLater() {}, clickLandsOn: () => true,
            trustedPress: () => st.clicks.push('rematch'), sendToPanel: (m) => { if (m.grindHeld) st.held.push(m.grindHeld); }});
        st.btn = {getBoundingClientRect: () => ({left: 0, top: 0, width: 9, height: 9})};
        vm.runInContext(`var grindTimer = null, grindSeenFollowUp = false, rematchTimer = null, REMATCH_PAUSE_MS = [0, 0];
            var config = ${JSON.stringify({grind_mode: true, autoplay: true, grind_delay: 0, grind_max_games: 0, grind_max_day: 0, grind_idle_min: 0, ...config})};
            const GRIND_SITES = {lichess: {box: () => (st.over ? {} : null)}, chesscom: {box: () => (st.over ? {} : null)}};
            ${['GRIND_GAMES_KEY', 'GRIND_RUN_GAP_MS', 'GRIND_HELD_MS', 'grindWasOff', 'grindCounted', 'grindLiveSince', 'grindSawLive', 'grindRunHeld', 'grindHeldWhy', 'grindCounting', 'grindLimited', 'grindGames', 'grindCountGame',
                'grindHeldBy', 'grindSayHeld', 'grindCancel', 'grindTick', 'rematchTick'].map(n => declSrc(src, n)).join('\n')}`, c);
        const settle = () => new Promise(r => setImmediate(r));
        // one poll, then everything it put on the clock (a held run's re-arm included)
        const poll = async (what = 'grindTick') => { vm.runInContext(what + '()', c); await settle(); for (const f of st.timers.splice(0)) if (f) { f(); await settle(); } for (const f of st.timers.splice(0)) if (f) { f(); await settle(); } };
        return {st, c, poll};
    };
    const games = () => JSON.parse(store.grind_games || 'null');
    // games one after another, each on a page of its own (lichess loads one per game)
    const run = async (n, config, first, opts = {}) => {
        const started = [];
        for (let i = 0; i < n; i++) { const p = page(config, {...opts, path: '/' + first + String(i).padStart(4, '0')}); await p.poll(); started.push(p.st.clicks.length); clock.now += 600000; }
        return started.join('');
    };
    (async () => {
        ok('IDEA-17: no limit set: every finished game starts the next one, and nothing is asked of the worker', await run(4, {}, 'aaaa') === '1111');
        ok('IDEA-17: ...they still count for the day, not for a run', games().today === 4 && games().run === 0, games());
        ok('IDEA-17: Stop After 3 starts two more games after the first and holds after the third', await run(3, {grind_max_games: 3}, 'bbbb') === '110', games());
        const p = page({grind_max_games: 3}, {path: '/bbbb0002'});
        await p.poll(); await p.poll(); await p.poll();
        ok('IDEA-17: a reload of the held game, and the re-checks on it, count nothing and start nothing',
           p.st.clicks.length === 0 && games().run === 3 && games().today === 7, [p.st.clicks, games()]);
        ok('IDEA-17: the panel is told which limit, each look; the log once', p.st.held.length === 3 && p.st.held[0].why === 'run' && p.st.held[0].n === 3 && p.st.logs.length === 1, [p.st.held, p.st.logs]);
        // a game another tab was still playing when the run filled up belongs to it; one that began later is yours
        const late = page({grind_max_games: 3}, {path: '/bbbb0009'}); vm.runInContext(`grindLiveSince = ${games().full - 1}`, late.c);
        await late.poll(); await p.poll(); await late.poll();
        ok('IDEA-17: a second tab whose game ends after the run is full is held too, and neither releases the other', late.st.clicks.length + p.st.clicks.length === 0 && games().run === 4 && late.st.held.length === 2, [late.st, games()]);
        clock.now += 60000;
        const other = page({grind_max_games: 3}, {path: '/cccc0000'});
        await other.poll(); await p.poll(); await late.poll();
        ok('IDEA-17: a game you started yourself begins a new run, there only: the held tabs stay held',
           other.st.clicks.length === 1 && games().run === 1 && games().today === 9 && late.st.clicks.length + p.st.clicks.length === 0, [other.st.clicks, p.st.clicks, games()]);
        await page({grind_max_games: 3}, {path: '/aaaa0002'}).poll();
        ok('IDEA-17: an older finished game opened again is not counted again', games().run === 1 && games().today === 9, games());
        await run(2, {grind_max_games: 9}, 'kkkk');
        ok('IDEA-17: a limit lowered under the count holds at once instead of beginning a new run', await run(1, {grind_max_games: 2}, 'llll') === '0' && games().run === 4, games());
        await run(1, {grind_max_games: 9}, 'mmmm');
        ok('IDEA-17: ...and raised again the same run goes on', games().run === 5, games());
        await run(1, {grind_max_games: 5}, 'nnnn');
        const raised = page({grind_max_games: 1}, {path: '/nnnn0000'});
        await raised.poll(); const before = raised.st.clicks.length; vm.runInContext('config.grind_max_games = 9', raised.c); await raised.poll();
        ok('IDEA-17: a limit raised while it holds lets the next game start', before === 0 && raised.st.clicks.length === 1, [before, raised.st.clicks]);
        await run(1, {grind_max_games: 2}, 'dddd');
        const off = page({grind_max_games: 2, grind_mode: false}, {path: '/dddd0000'});
        await off.poll(); vm.runInContext('config.grind_mode = true', off.c); await off.poll();
        ok('IDEA-17: Grind Mode off and on again begins a new run on the finished game, without counting it twice', off.st.clicks.length === 1 && games().run === 0 && games().today === 15, games());
        await run(1, {grind_max_games: 5}, 'eeee'); clock.now += 7 * 3600000;
        await run(1, {grind_max_games: 5}, 'ffff');
        ok('IDEA-17: a break of more than six hours begins a new run', games().run === 1, games());
        clock.now = new Date(2026, 11, 21, 23, 0).getTime();
        ok('IDEA-17: Games a Day starts at 0 on a new day and holds at the limit', await run(2, {grind_max_day: 2}, 'gggg') === '10', games());
        const d = page({grind_max_day: 2}, {path: '/gggg0001'}); await d.poll();
        clock.now = new Date(2026, 11, 22, 0, 5).getTime(); await d.poll();
        ok('IDEA-17: ...and the held run goes on after midnight', d.st.held.map(h => h.why).join() === 'day' && d.st.clicks.length === 1, [d.st.held, d.st.clicks]);
        const cc = page({grind_max_games: 2}, {site: 'chesscom', path: '/play/computer'}), was = games().today;
        await cc.poll(); const loaded = games().today; cc.st.over = false; await cc.poll(); cc.st.over = true; clock.now += 7 * 3600000; await cc.poll(); cc.st.over = false; await cc.poll(); cc.st.over = true; await cc.poll(); await cc.poll();
        ok('IDEA-17: a page with no game id counts a game it saw running, by the end box coming and going, and a reload not', loaded === was && cc.st.clicks.length === 2 && cc.st.held.filter(h => h.why).length === 2 && games().run === 2, [loaded, was, cc.st.clicks, cc.st.held, games()]);
        const a = page({grind_idle_min: 10}, {idle: 'idle', path: '/hhhh0000'});
        await a.poll(); a.st.idle = 'locked'; await a.poll(); const waited = a.st.clicks.length; a.st.idle = 'active'; await a.poll();
        ok('IDEA-17: nobody at the computer, or a locked screen, holds the next game; it goes on when you are back',
           waited === 0 && a.st.held.map(h => h.why).join() === 'away,away' && a.st.clicks.length === 1 && a.st.asked[0].idleSeconds === 600, [waited, a.st]);
        // called off while the worker is being asked: the late answer starts nothing
        const slow = page({grind_idle_min: 10}, {path: '/oooo0000'}); let answer;
        slow.c.chrome.runtime.sendMessage = () => new Promise(r => { answer = r; });
        await slow.poll(); vm.runInContext("grindCancel('the opponent offered a rematch')", slow.c); answer({state: 'active'}); await new Promise(r => setImmediate(r));
        ok('IDEA-17: a countdown called off while the limits are read starts nothing', slow.st.clicks.length === 0 && typeof answer === 'function', slow.st.clicks);
        const dead = page({grind_idle_min: 10}, {path: '/pppp0000'}); dead.c.chrome.runtime.sendMessage = async () => { throw new Error('no worker'); };
        await dead.poll();
        ok('IDEA-17: a limit that cannot be read holds', dead.st.clicks.length === 0 && dead.st.held.length === 1, dead.st);
        // the count is written before the limit is read, however slow the storage is
        const lag = page({grind_max_games: 1}, {path: '/qqqq0000'}), set = lag.c.chrome.storage.local.set; let write;
        clock.now += 7 * 3600000; lag.c.chrome.storage.local.set = (o) => new Promise(r => { write = () => set(o).then(r); });
        await lag.poll(); const early = lag.st.clicks.length; write(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        ok('IDEA-17: the limit is read after this game is counted', early === 0 && lag.st.clicks.length === 0 && lag.st.held.length === 1, lag.st);
        lag.st.over = false; await lag.poll();
        ok('IDEA-17: a game running again takes the message back', lag.st.held.length === 2 && !lag.st.held[1].why, lag.st.held);
        const r = page({grind_max_games: 1, accept_rematch: true}, {offer: true, path: '/iiii0000'});
        await r.poll(); await r.poll('rematchTick');
        ok('IDEA-17: a limit holds a rematch too', r.st.clicks.length === 0 && r.st.held.length === 1, r.st);
        const r2 = page({grind_max_games: 1, grind_mode: false, accept_rematch: true}, {offer: true, path: '/jjjj0000'});
        await r2.poll('rematchTick');
        ok('IDEA-17: ...only with Grind Mode on: Accept Rematch alone has no limit', r2.st.clicks.join() === 'rematch', r2.st);
    })().catch(e => { fails++; console.log('FAIL IDEA-17: ' + e.stack); });
}
