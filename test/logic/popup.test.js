// Logic checks: the panel (src/popup).
// Run alone with: node test/logic/popup.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc} = require('./harness');
// The humanize guard, time-control and match helpers in popup.js, by name: several vm checks below run them.
const HZ_GUARD_NAMES = ['HZ_PIECE', 'HZ_HANG_MIN', 'HZ_NATURAL_HANG', 'HZ_WIN_CP', 'HZ_WIN_KEEP', 'HZ_PUNISH_CP', 'HZ_PUNISH_BLATANT_CP', 'HZ_PUNISH_KEEP',
    'HZ_LONG_MATE', 'HZ_LONG_MATE_SKIP', 'HZ_LONG_MATE_KEEP_CP', 'hz_swap', 'hz_exposure', 'hz_loss', 'hz_hangs', 'hz_win_floor', 'hz_punish_keep', 'hz_mate_in',
    'HZ_SIMPLIFY_HI', 'HZ_SIMPLIFY_HOLD', 'hz_simplifies', 'hz_simplify_hold', 'HZ_OPENING_MAIA_MIN', 'hz_opening_ok', 'HZ_MAIA_MIN', 'hz_natural_hang', 'hz_maia_weighted'];
const HZ_TC_NAMES = ['HZ_TC_TABLES', 'HZ_TCS', 'HZ_CLOCK_EDGES', 'HZ_TC_MULT_MAX', 'hz_tc_class', 'hz_clock_bin', 'hz_band', 'hz_tc_mult', 'hz_scale_rates'];
const HZ_MATCH_NAMES = ['HZ_MATCH_DEFAULT', 'HZ_MAIA_DEFAULT', 'HZ_HUMAN_DROP', 'HZ_DROP_EDGES', 'HZ_MATCH_LABEL', 'hz_match_shares', 'hz_drop_class', 'HZ_TYPE_MIX',
    'HZ_TYPES', 'hz_type_mix', 'hz_type_classifier', 'HZ_SHALLOW_DEPTH', 'hz_hidden_of', 'HZ_TYPE_STRICT', 'hz_type_pick', 'hz_match_pick', 'HZ_DEBT_PAY',
    'hz_match_with_debt', 'hz_match_settle'];
const declsOf = (s, names) => names.map(n => declSrc(s, n)).join('\n');
// the declared name in a head such as 'async function foo(x) {', for declSrc
const headName = (h) => h.match(/(?:function\*?\s+|(?:const|let|var|class)\s+)(\w+)/)[1];

const ctx = {console};
ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), ctx);

const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');

vm.runInContext('var config = {variant: "chess"};', ctx);

// slice 2: the premove certification gate (constants + premove_certified)
vm.runInContext(['PREMOVE_CERT_DEPTH', 'premove_cert_last', 'premove_cert_prev', 'premove_certified'].map(n => declSrc(src, n)).join('\n'), ctx);
// top-level `const` lives in the context's lexical scope, not on the global object -- read it by
// evaluating the name rather than off `ctx` (function declarations DO land on ctx)
const premove_certified = ctx.premove_certified;
// The window is fixed (PREMOVE_CERT_DEPTH = 14) -- give the sliced context the config and tracker
// state premove_certified reads, then evaluate the accessors it derives from it.
vm.runInContext("var config = {variant: 'chess'}; var premove_tracker = {fen: '', lines: {}};", ctx);
const PREMOVE_DEPTH_PREV = vm.runInContext('premove_cert_prev()', ctx);
const PREMOVE_DEPTH_LAST = vm.runInContext('premove_cert_last()', ctx);
function gate(name, line, expect) {
    const got = premove_certified(line);
    const ok = got === expect;
    if (!ok) fails++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (got ${got}, want ${expect})`);
}
const PAIR = 'e7e5 g1f3', OTHER = 'e7e5 b1c3';
// Runs the REAL premove_certified / apply_ep_square (popup.js) and resumeIfDeferred
// (content-script.js), extracted by source slice rather than retyped, against the REAL lib/chess.js.
// Node, no browser.
//
// Puzzle Mode's pv-prefix tests are gone with the feature: it no longer auto-plays a line, it plays
// one searched move at a time, so there is no prefix logic left to pin.

// ---- premove certification gate ---------------------------------------------------------------
console.log('\npremove_certified:');

if (PREMOVE_DEPTH_PREV === 13 && PREMOVE_DEPTH_LAST === 14) {
    console.log('ok   checkpoints default to depth 13 / 14');
} else {
    fails++;
    console.log(`FAIL checkpoints default to ${PREMOVE_DEPTH_PREV} / ${PREMOVE_DEPTH_LAST}, want 13 / 14`);
}
// the window is FIXED at 14 (Premove Confidence left the settings): a stale stored dial is ignored
{
    const at = (n) => { vm.runInContext(`config.premove_confidence = ${JSON.stringify(n)};`, ctx); const v = vm.runInContext('premove_cert_last()', ctx); vm.runInContext('delete config.premove_confidence;', ctx); return v; };
    const fixed = at(10) === 14 && at(22) === 14 && at(5) === 14 && at('x') === 14;
    if (fixed) console.log('ok   SIMP-RM: the certification depth is fixed at 14, a stored premove_confidence is ignored');
    else { fails++; console.log('FAIL SIMP-RM: certification depth follows a stale setting (10->' + at(10) + ' 5->' + at(5) + ')'); }
}
// a PREDICTION that is the opponent's ONLY legal move is certified by the RULES, stable or not, but
// our reply on top of it still has to come from a real search
{
    vm.runInContext(`premove_tracker.fen = '7k/8/8/8/8/8/6q1/7K w - - 0 1';`, ctx);   // Kxg2 forced
    // A MAIA-SHAPED LINE -- depth 1, a pred and NO reply -- must never certify: every consumer
    // assumes line.reply is playable, and the rules bypass would otherwise certify it whenever
    // the opponent happens to be forced. Found by executing exactly this shape (2026-08-14).
    const maiaShaped = premove_certified({pred: 'h1g2', depth: 1, pv: ['h1g2']});
    if (!maiaShaped) console.log('ok   a reply-less (Maia-shaped) line never certifies');
    else { fails++; console.log('FAIL a reply-less (Maia-shaped) line CERTIFIED'); }
    const forcedOk = premove_certified({pred: 'h1g2', reply: 'g2f2', depth: PREMOVE_DEPTH_PREV});
    const forcedShallow = [1, 2, PREMOVE_DEPTH_PREV - 1].some(depth => premove_certified({pred: 'h1g2', reply: 'g2f2', depth}));
    const wrongPred = premove_certified({pred: 'h1h2', reply: 'g2f2', depth: PREMOVE_DEPTH_PREV});
    vm.runInContext(`premove_tracker.fen = '';`, ctx);
    if (forcedOk && !forcedShallow && !wrongPred) console.log('ok   a rules-forced prediction certifies at the first checkpoint, not below it; a different prediction does not');
    else { fails++; console.log(`FAIL rules certification (forced=${forcedOk}, shallow=${forcedShallow}, wrong=${wrongPred})`); }
}

// MAIA SECOND INFERENCE: a line whose reply came from asking the net again certifies at depth 1
// (there is no depth window at one node) -- but only WITH a reply. The flag alone must never


// maia2_on_line, executed: the live answer sets reply/flag/pvFull and hands the line to the
// premove rail; a stale answer (the game moved on) is dropped; info-line noise from the second
// client must not consume the pending slot before bestmove arrives.
{
    const s = src.indexOf('function maia2_on_line');
    const e = src.indexOf('\n}', s) + 2;
    if (s < 0) { fails++; console.log('FAIL could not slice maia2_on_line'); }
    else {
        const mctx = vm.createContext({clearTimeout: () => {}, calls: []});
        vm.runInContext(src.slice(s, e), mctx);
        vm.runInContext(`
            var premove_tracker = {fen: 'FEN_A', premoved: false};
            var maybe_premove_forced_reply = (l) => calls.push(l);
            var maia2 = {pending: {fen: 'FEN_A', line: {pred: 'e7e5'}, timer: 0, seq: 1}};
            maia2_on_line('info depth 1 multipv 1 score cp 12 pv g1f3'); // noise first
            maia2_on_line('bestmove g1f3');
        `, mctx);
        const line = mctx.calls[0];
        const okLive = mctx.calls.length === 1 && line && line.reply === 'g1f3'
            && line.maia2 === true && JSON.stringify(line.pvFull) === '["e7e5","g1f3"]';
        if (okLive) console.log('ok   maia2_on_line: bestmove sets reply+flag+pvFull and premoves (info noise ignored)');
        else { fails++; console.log('FAIL maia2_on_line live path: ' + JSON.stringify(mctx.calls)); }
        vm.runInContext(`
            calls.length = 0;
            premove_tracker = {fen: 'FEN_NEW', premoved: false};
            maia2 = {pending: {fen: 'FEN_OLD', line: {pred: 'e7e5'}, timer: 0, seq: 1}};
            maia2_on_line('bestmove g1f3');
        `, mctx);
        if (mctx.calls.length === 0) console.log('ok   maia2_on_line: a stale answer (position moved on) is dropped');
        else { fails++; console.log('FAIL maia2_on_line played a stale answer'); }
        vm.runInContext(`
            calls.length = 0;
            premove_tracker = {fen: 'FEN_A', premoved: false};
            maia2 = {pending: {fen: 'FEN_A', line: {pred: 'e7e5'}, timer: 0, seq: 1}};
            maia2_on_line('bestmove (none)');
        `, mctx);
        const freed = vm.runInContext('maia2.pending === null && calls.length === 0', mctx);
        if (freed) console.log('ok   maia2_on_line: "(none)" (mate/stalemate after pred) frees the slot, plays nothing');
        else { fails++; console.log('FAIL maia2_on_line "(none)" handling'); }
    }
}

// ---- pv_walk_moves: the whole-line walker, executed against real chess.js ------------------
// Sliced with pv_moves (its input normalizer) into a context that has Chess. The contract: every
// returned ply is legal in sequence from the given fen; the walk stops at the first ply chess.js
// rejects; the limit caps the count; junk input returns [].
{
    const ws = src.indexOf('function pv_walk_moves');
    const we = src.indexOf('\n}', ws) + 2;
    const ps = src.indexOf('function pv_moves');
    const pe = src.indexOf('\n}', ps) + 2;
    if (ws < 0 || ps < 0) { fails++; console.log('FAIL could not slice pv_walk_moves/pv_moves'); }
    else {
        const wobj = {};
        wobj.self = wobj; // chess.js exports onto `self`, same shim the main ctx uses
        const wctx = vm.createContext(wobj);
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), wctx);
        vm.runInContext("var config = {variant: 'chess'};", wctx);
        vm.runInContext(src.slice(ps, pe) + '\n' + src.slice(ws, we), wctx);
        const walk = (fen, pv, n) => vm.runInContext(
            `JSON.stringify(pv_walk_moves(${JSON.stringify(fen)}, ${JSON.stringify(pv)}, ${n}))`, wctx);
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        eq('pv_walk: a clean line comes back whole, plies numbered from 0',
            JSON.parse(walk(START, 'e2e4 e7e5 g1f3 b8c6', 10)),
            [{uci: 'e2e4', ply: 0}, {uci: 'e7e5', ply: 1}, {uci: 'g1f3', ply: 2}, {uci: 'b8c6', ply: 3}]);
        eq('pv_walk: the limit caps the walk',
            JSON.parse(walk(START, 'e2e4 e7e5 g1f3 b8c6', 2)),
            [{uci: 'e2e4', ply: 0}, {uci: 'e7e5', ply: 1}]);
        eq('pv_walk: an illegal ply ends the walk THERE, keeping what was legal',
            JSON.parse(walk(START, 'e2e4 e7e5 f3g5', 10)),   // f3g5: nothing on f3 yet
            [{uci: 'e2e4', ply: 0}, {uci: 'e7e5', ply: 1}]);
        eq('pv_walk: a garbled token ends the walk without throwing',
            JSON.parse(walk(START, 'e2e4 0000 e7e5', 10)), [{uci: 'e2e4', ply: 0}]);
        eq('pv_walk: zero/negative/absent limits return nothing', JSON.parse(walk(START, 'e2e4', 0)), []);
        eq('pv_walk: an unparseable fen returns nothing rather than throwing',
            JSON.parse(walk('not a fen', 'e2e4', 5)), []);
        // a promotion ply must survive the replay (chess.js needs the promotion field)
        eq('pv_walk: a promotion ply replays',
            JSON.parse(walk('8/P6k/8/8/8/8/7K/8 w - - 0 1', 'a7a8q', 5)), [{uci: 'a7a8q', ply: 0}]);
    }
}

// colour pins: the forced ramps and the walk grey must stay unique against the engine line
// colours -- the user call this encodes is "forced lines must not read as engine lines"
{
    const lc = /const LINE_COLORS = \[([^\]]+)\]/.exec(src);
    const fo = /const FORCED_COLORS_OURS\s*=\s*\[([^\]]+)\]/.exec(src);
    const ft = /const FORCED_COLORS_THEIRS\s*=\s*\[([^\]]+)\]/.exec(src);
    const pw = /const PV_WALK_COLOR = '([^']+)'/.exec(src);
    if (!lc || !fo || !ft || !pw) { fails++; console.log('FAIL colour constants missing'); }
    else {
        const parse = (s) => s.match(/#[0-9a-f]{6}/gi).map(x => x.toLowerCase());
        const line = new Set(parse(lc[1]));
        const all = [...parse(fo[1]), ...parse(ft[1]), pw[1].toLowerCase()];
        const clash = all.filter(c => line.has(c));
        if (!clash.length) console.log('ok   forced ramps + walk grey share no hex with LINE_COLORS');
        else { fails++; console.log('FAIL colour clash with LINE_COLORS: ' + clash.join(' ')); }
    }
}

// ---- premove_is_safe, executed: the misfire gate, including the EN PASSANT geometry ----------
// The ep premove is the purest "bound to the prediction" case: exd6 exists ONLY in the position
// where d7d5 just happened. Chess.js's ep handling is what premove_is_safe leans on, so run it.
{
    const ss = src.indexOf('function premove_is_safe');
    const se = src.indexOf('\n}', ss) + 2;
    if (ss < 0) { fails++; console.log('FAIL could not slice premove_is_safe'); }
    else {
        const sctx = vm.createContext({});
        sctx.self = sctx;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), sctx);
        vm.runInContext("var config = {variant: 'chess'};", sctx);
        vm.runInContext(src.slice(ss, se), sctx);
        const safe = (fen, pred, reply) => vm.runInContext(
            `premove_is_safe(${JSON.stringify(fen)}, ${JSON.stringify(pred)}, ${JSON.stringify(reply)})`, sctx);
        // black is in check, d7d5 is the only legal move, and exd6 exists only via en passant
        const okEp = safe('k7/p2p4/8/4P3/8/8/7K/1R5B b - - 0 1', 'd7d5', 'e5d6') === true;
        if (okEp) console.log('ok   premove_is_safe: the en-passant reply to a forced double-step is safe');
        else { fails++; console.log('FAIL ep premove_is_safe'); }
        // same shape WITHOUT the check: d7d6 also enables exd6, so the premove could fire there too
        const okLoose = safe('4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 1', 'd7d5', 'e5d6') === false;
        if (okLoose) console.log('ok   premove_is_safe: exd6 also legal after d6 -> NOT safe (could fire elsewhere)');
        else { fails++; console.log('FAIL loose premove_is_safe returned true'); }
    }
}

// ---- the tablebase: whose side, and what is proved ------------------------------------------------
{
    console.log('\ntablebase:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext('var our = "white"; function our_side() { return our; }\n'
        + (declsOf(pj, ['TB_FLIP', 'tablebase_category_for_us']) + '\n'), c);
    const seen = (cat, turn, side) => { c.our = side; return c.tablebase_category_for_us(cat, `8/8/8/8/8/8/8/8 ${turn} - - 0 1`); };
    eq('our move: the verdict is already ours', seen('win', 'w', 'white'), 'win');
    eq('THEIR move: the same position still reads as ours', seen('loss', 'b', 'white'), 'win');
    eq('...and a position we are losing says so on their move too', seen('win', 'b', 'white'), 'loss');
    eq('...playing black, the same rule', seen('loss', 'w', 'black'), 'win');
    eq('a draw is a draw from either side', seen('draw', 'b', 'white'), 'draw');
    eq('the 50-move pair flips together', seen('blessed-loss', 'b', 'white'), 'cursed-win');
    eq('...and back the other way', seen('cursed-win', 'b', 'white'), 'blessed-loss');
    eq('an unknown verdict is passed through, not invented', seen('nonsense', 'b', 'white'), 'nonsense');

    const c2 = {console};
    c2.self = c2;
    vm.createContext(c2);
    vm.runInContext((declsOf(pj, ['TB_RESULT_VALUE', 'TB_OVERRIDABLE', 'tb_held_the_result']) + '\n'), c2);
    const held = (a, b) => c2.tb_held_the_result(a, b);
    ok('a win that stays a win held the result -- the Rxg5+ case', held('win', 'loss') === true);
    ok('a win given away for a draw did not', held('win', 'draw') === false);
    ok('...nor a win turned into a loss', held('win', 'win') === false);
    ok('a draw held is held', held('draw', 'draw') === true);
    ok('a draw given away is not', held('draw', 'win') === false);
    ok('a lost position cannot get worse', held('loss', 'win') === true);
    ok('...and with no tablebase answer, nothing is judged by one',
        held(null, 'loss') === false && held('win', undefined) === false);
    ok('the override only ever removes a bad grade',
        /const TB_OVERRIDABLE = new Set\(\['inaccuracy', 'mistake', 'miss', 'blunder'\]\)/.test(pj));
    ok('...and the ply carries the verdict its position had', /ref, tb\};/.test(pj));
}

// ---- what analysed the game, in the copied PGN ----------------------------------------------------
{
    console.log('\npgn provenance:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext('var config = {engine: "stockfish-19-nnue", compute_time: 800, compute_depth: 16,\n'
        + '  multiple_lines: 2, threads: 1, search_mode: "time", autoplay: true, humanize: true};\n'
        + 'var engine_net_seen = "nn-1a298aa575a0.nnue";\n'
        + 'var PANEL_ROOT = {getElementById: () => ({options: [{value: "stockfish-19-nnue", textContent: "SF 19 WASM"}]})};\n'
        + 'var chrome = {runtime: {getManifest: () => ({version: "9.9.9"})}};\n'
        + 'function searching_by_depth() { return config.search_mode === "depth"; }\n'
        + (declsOf(pj, ['engine_label', 'pgn_provenance_tags']) + '\n'), c);
    const tags = c.pgn_provenance_tags();
    console.log('   ' + tags.join('\n   '));
    ok('the annotator is named, with the version', tags.some(t => t === '[Annotator "Mephisto 9.9.9"]'), tags[0]);
    ok('...the engine, with the net that answered',
        tags.some(t => /^\[MephistoEngine "SF 19 WASM net nn-1a298aa575a0\.nnue"\]$/.test(t)));
    ok('...and the search it ran', tags.some(t => /^\[MephistoSearch "800ms, MultiPV 2, threads 1"\]$/.test(t)));
    ok('...and which modes were on', tags.some(t => /^\[MephistoModes "autoplay humanize"\]$/.test(t)));
    ok('a depth budget is written as a depth', (() => {
        c.config.search_mode = 'depth';
        return c.pgn_provenance_tags().some(t => /"depth 16, MultiPV 2/.test(t));
    })());
    ok('every tag is one line -- a newline in a tag is a broken PGN',
        c.pgn_provenance_tags().every(t => !/[\r\n]/.test(t)));
    ok('NOTHING is written into a standard tag a reader already has a meaning for',
        c.pgn_provenance_tags().every(t => /^\[(Annotator|Mephisto\w+) "/.test(t)));
}

// ---- Fighter's contempt: refusing a draw, and only when there IS one -------------------------------
{
    console.log('\ncontempt (the Fighter playstyle):');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    // contempt_pick stands down where playstyle_applies() hides the row (POPUP3-5), so the real one rides along
    vm.runInContext('var config = {variant: "chess"}; var last_eval = {}; var last_pos = {};\n'
        + 'var CLOUD_ENGINES = ["cloud-chessapi"], FOURPC_ENGINES = ["tetrarch-native"];\n'
        + 'function line_cp_ours(l) { return l.cp; }\n' + (declSrc(pj, 'playstyle_applies') + '\n')
        + pj.slice(pj.indexOf('const CONTEMPT_CP'), pj.indexOf('function humanize_pick(best')), c);
    const setup = (cfg, fen, moves, lines, startFen) => {
        c.config = {variant: 'chess', ...cfg};
        c.last_eval = {fen, lines};
        c.last_pos = {startFen: startFen || null, moves: moves || ''};
    };
    const stale = '7k/8/6K1/8/8/8/5Q2/8 w - - 0 1';          // Qf7 stalemates; Qb8 mates
    const lines = [{move: 'f2f7', cp: 0}, {move: 'f2b8', cp: -20}];
    setup({playstyle: 'balanced'}, stale, '', lines, stale);
    eq('Balanced, the engine keeps its move', c.contempt_pick('f2f7'), 'f2f7');
    setup({playstyle: 'attacking'}, stale, '', lines, stale);
    eq('...and so does every other style but Fighter', c.contempt_pick('f2f7'), 'f2f7');
    setup({playstyle: 'fighter'}, stale, '', lines, stale);
    eq('Fighter, the stalemate is passed over', c.contempt_pick('f2f7'), 'f2b8');
    setup({playstyle: 'fighter'}, stale, '', [{move: 'f2f7', cp: 0}, {move: 'f2b8', cp: -31}], stale);
    eq('...but never past 30 centipawns', c.contempt_pick('f2f7'), 'f2f7');
    setup({playstyle: 'fighter'}, stale, '', [{move: 'f2f7', cp: 0}, {move: 'f2b8', cp: -30}], stale);
    eq('...and 30 itself is paid', c.contempt_pick('f2f7'), 'f2b8');
    ok('the margin is a fixed 30, not a setting', c.CONTEMPT_CP === undefined ? /\nconst CONTEMPT_CP = 30;\n/.test(pj) : c.CONTEMPT_CP === 30);
    const shuffle = 'g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1';
    const rep = (() => { const b = new c.Chess('chess'); for (const u of shuffle.split(' ')) b.move({from: u.slice(0,2), to: u.slice(2,4)}); return b.fen(); })();
    setup({playstyle: 'fighter'}, rep, shuffle, [{move: 'f6g8', cp: 0}, {move: 'b8c6', cp: -25}], new c.Chess('chess').fen());
    eq('a threefold is a draw the score never showed', c.contempt_pick('f6g8'), 'b8c6');
    setup({playstyle: 'fighter'}, rep, '', [{move: 'f6g8', cp: 0}, {move: 'b8c6', cp: -25}], rep);
    eq('...and without the history it is just a move', c.contempt_pick('f6g8'), 'f6g8');
    const open = (() => { const b = new c.Chess('chess'); b.move({from:'e2',to:'e4'}); b.move({from:'e7',to:'e5'}); return b.fen(); })();
    setup({playstyle: 'fighter'}, open, 'e2e4 e7e5', [{move: 'g1f3', cp: 30}, {move: 'b1c3', cp: 20}]);
    eq('an ordinary position is untouched', c.contempt_pick('g1f3'), 'g1f3');
    setup({playstyle: 'fighter'}, stale, '', [{move: 'f2f7', cp: 0}, {move: 'f2b8', cp: -99999}], stale);
    eq('and it never walks into a mate to dodge a draw', c.contempt_pick('f2f7'), 'f2f7');
    // A DRAW THREE PLIES OUT. The one-ply check saw stalemates and the third repetition and missed
    // the commonest one: a level line whose own PV walks back into the same position. Five plies of
    // shuffling leaves the position twice-seen with black to move, and the engine's line repeats it.
    const five = 'g1f3 g8f6 f3g1 f6g8 g1f3';
    const mid = (() => { const b = new c.Chess('chess'); for (const u of five.split(' ')) b.move({from: u.slice(0,2), to: u.slice(2,4)}); return b.fen(); })();
    const repPv = [{move: 'g8f6', cp: 0, pv: 'g8f6 f3g1 f6g8'}, {move: 'b8c6', cp: -25}];
    setup({playstyle: 'fighter'}, mid, five, repPv, new c.Chess('chess').fen());
    eq('a repetition down the line is a draw too', c.contempt_pick('g8f6'), 'b8c6');
    const wonPv = [{move: 'g8f6', cp: 200, pv: 'g8f6 f3g1 f6g8'}, {move: 'b8c6', cp: 190}];
    setup({playstyle: 'fighter'}, mid, five, wonPv, new c.Chess('chess').fen());
    eq('...but only a line the engine itself calls level', c.contempt_pick('g8f6'), 'g8f6');
    const wrongPv = [{move: 'g8f6', cp: 0, pv: 'b8c6 f3g1 f6g8'}, {move: 'b8c6', cp: -25}];
    setup({playstyle: 'fighter'}, mid, five, wrongPv, new c.Chess('chess').fen());
    eq('...and a pv describing another move is not this move\'s draw', c.contempt_pick('g8f6'), 'g8f6');
    ok('the played move consults it above the playstyle',
        /const fought = config\.puzzle_mode \? best : contempt_pick\(best\);/.test(pj)
        && pj.indexOf(': fight_ok ? fought') < pj.indexOf(': style_ok ? styled : best;'));
}

// ---- the two pacing features ---------------------------------------------------------------------
{
    console.log('\npacing:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext('var config = {}; var last_eval = {};\nfunction line_cp_ours(l) { return l.cp; }\n'
        + (declsOf(pj, ['COMPLEXITY_STEPS', 'COMPLEXITY_OBVIOUS_K', 'complexity_k']) + '\n'), c);
    const k = (cfg, lines) => { c.config = cfg; c.last_eval = {lines}; return c.complexity_k(); };
    const two = (a, b) => [{move: 'a2a3', cp: a}, {move: 'b2b3', cp: b}];
    eq('off, the settings are used exactly as they are', k({}, two(10, 10)), 1);
    eq('one line is no measure of complexity', k({complexity_clock: true}, two(10, 10).slice(0, 1)), 1);
    eq('two moves it cannot separate: sit on it', k({complexity_clock: true}, two(20, 10)), 1.6);
    eq('an ordinary gap changes nothing', k({complexity_clock: true}, two(100, 20)), 1);
    eq('an obvious move is quickest', k({complexity_clock: true}, two(900, 20)), 0.6);
    eq('a mate is a found position, not a hard one', k({complexity_clock: true}, two(99999, 10)), 1);

    // THE FEATURES THAT READ THE SECOND LINE. Both of them were silent at Multi Lines 1 -- which is
    // the default -- because there was no second line to read. The floor is on the ENGINE's line
    // count; what the panel LISTS is still config.multiple_lines.
    const m = {console, Math, Number, parseInt};
    m.self = m;
    vm.createContext(m);
    vm.runInContext('var config = {};\nfunction humanize_rates() { return {}; }\n'
        + 'function humanize_thresholds() { return {}; }\nvar flags = {};\nfunction humanize_flag(k, d) { return k in flags ? flags[k] : d; }\n'
        + 'function playstyle_applies() { return config.variant === "chess"; }\n'   // a style lifts the floor only where it applies (POPUP3-5)
        + pj.match(/const HZ_MATCH_DEFAULT = (true|false);/)[0].replace('const', 'var') + '\n'
        + (declsOf(pj, ['HUMANIZE_DEEP_MULTIPV', 'HUMANIZE_SHALLOW_REACH_CP', 'MULTIPV_FLOOR_MODES', 'style_needs_lines', 'BOOK_MULTIPV', 'multipv_floor', 'human_error_lines', 'HUMANIZE_ORDER', 'humanize_max_loss', 'effective_multipv']) + '\n'), m);
    const mpv = (cfg) => { m.config = cfg; return m.effective_multipv(); };
    eq('nothing switched on: the slider is the line count', mpv({multiple_lines: 1}), 1);
    eq('Fighter cannot choose without a second line', mpv({multiple_lines: 1, playstyle: 'fighter', variant: 'chess'}), 2);
    eq('nor can the complexity clock measure a gap', mpv({multiple_lines: 1, complexity_clock: true}), 2);
    eq('...and a slider set higher still wins', mpv({multiple_lines: 5, playstyle: 'fighter', variant: 'chess'}), 5);
    eq('Err Like Your Rating draws mistakes on every move, so Humanize, where it is on by default, asks for the wide list', mpv({multiple_lines: 1, humanize: true}), 20);
    m.flags = {humanize_match: false};
    eq('...and with it off, humanize keeps its own deeper list', mpv({multiple_lines: 1, humanize: true, playstyle: 'fighter', variant: 'chess'}), 6);
    m.flags = {};
    eq('Suggest a Human Error asks for the wide list on its own, so an inaccuracy has a rank to sit at', mpv({multiple_lines: 1, human_error: true}), 20);
    m.flags = {humanize_match: false};
    eq('...but not while Autoplay plays through Humanize: that search stays what it was without the option', mpv({multiple_lines: 1, humanize: true, autoplay: true, human_error: true}), mpv({multiple_lines: 1, humanize: true, autoplay: true}));
    eq('...and with Autoplay off, Humanize on, it does widen', mpv({multiple_lines: 1, humanize: true, autoplay: false, human_error: true}), 20);
    m.flags = {};
    // ...and NONE of that reaches the board: the arrows and the list follow the slider, so raising
    // the engine's line count for a feature cannot quietly put five more arrows on a board set to one.
    // The placeholder the engine sends for a second line it has not found yet ("multipv 2 ... pv" with
    // nothing after), and the depth-0 frame it sends in a position that is already over, both used to
    // reach pv.split and throw. Raising the line count made the first one common.
    ok('a frame carrying no line is dropped rather than parsed',
       /if \(!lineInfo\.pv \|\| !lineInfo\.rawScore\) return;/.test(pj));
    ok('what is drawn is what you asked to see, not what was searched',
       /const shown = Math\.max\(1, parseInt\(config\.multiple_lines\) \|\| 1\);\n\s*for \(let i = 0; i < Math\.min\(last_eval\.activeLines, shown\); i\+\+\)/.test(pj));
    ok('...on the 14x14 board too', !/effective_multipv\(\)\)\n?\s*\.map\(\(mv, i\)/.test(pj)
       && /\.slice\(0, Math\.max\(1, parseInt\(config\.multiple_lines\) \|\| 1\)\)/.test(pj));

    // seeded: the measured spread makes a 20,000-draw mean wobble ~0.8%, too close to the 2% band for Math.random
    let seed = 12345;
    const M = Object.create(Math);
    M.random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const h = {console, Math: M, Number};
    h.self = h;
    vm.createContext(h);
    vm.runInContext((declsOf(pj, ['HUMAN_TIME_SIGMA', 'HUMAN_TIME_MAX_K', 'HUMAN_TIME_CLAMPED_MEAN', 'HUMAN_TIME_MEAN', 'lognormal_ms']) + '\n'), h);
    // THE MEAN IS THE CONTRACT, not the median: the setting says how long a move takes ON AVERAGE,
    // and feeding it in as the median made every move ~13% slower than the slider said (a log-normal's
    // mean is exp(sigma^2/2) above its median). 20,000 draws, so the 1% band is well outside the noise.
    const N = 20000, WANT = 1000;
    const draws = Array.from({length: N}, () => h.lognormal_ms(WANT)).sort((a, b) => a - b);
    const median = draws[N >> 1], mean = draws.reduce((a, b) => a + b, 0) / N;
    ok(`the MEAN is the number the settings asked for (${Math.round(mean)}ms of ${WANT})`, Math.abs(mean - WANT) < WANT * 0.02);
    ok(`...and the typical move is quicker than it, which is what a right tail IS (median ${median}ms, 0.61 of it at a person's spread)`,
       median < mean * 0.7 && median > WANT * 0.55, median);
    ok('...nothing is negative and nothing is instant', draws[0] > 0);
    ok('...the tail is long but not infinite (6x the average, after the clamp correction)', draws[N - 1] <= WANT * 6 / 0.960 + 1);
    ok('...and the spread is the measured one: the slow tenth at about 2.3x the average (players: 2.4x in blitz)',
       draws[Math.floor(N * 0.9)] > WANT * 2.0 && draws[Math.floor(N * 0.9)] < WANT * 2.4, draws[Math.floor(N * 0.9)]);
    eq('an average of zero is zero, not NaN', h.lognormal_ms(0), 0);
    ok('humanize uses the same averages as the bands it replaces',
        /instant: 75, quick: 500, normal: 1300, long: 4250/.test(pj));
    ok('...and the configured path spends its variance rather than re-flattening the draw',
        /t\.think_time = lognormal_ms\(t\.think_time \+ t\.think_variance \/ 2\);\s*\n\s*t\.think_variance = 0;/.test(pj));
}

// ---- ending a game that is over -------------------------------------------------------------------
{
    console.log('\nauto resign / auto draw:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    // game_fullmove now asks the replayed board, so the replay comes along -- it lives in the
    // Fighter's contempt block, which is where the board is built.
    vm.runInContext('var config = {variant: "chess"}; var last_eval = {}; var last_pos = {};\n'
        + 'function line_cp_ours(l) { return l.cp; }\nfunction send_to_active_tab() {}\n'
        + pj.slice(pj.indexOf('const CONTEMPT_CP'), pj.indexOf('function humanize_pick(best'))
        + pj.slice(pj.indexOf('const END_GAME_STREAK'), pj.indexOf('const PLAYER_BOOK_MAX_PLY')), c);
    const run = (cfg, scores, fullmove = 40, proved = null) => {
        c.config = cfg;
        vm.runInContext('resign_streak = draw_streak = 0;', c);
        return scores.map((cp) => c.end_game_action(cp, fullmove, proved));
    };
    eq('off, a lost game is just a lost game', run({}, [-1200, -1200, -1200]), [null, null, null]);
    eq('on, it takes three turns of the same verdict', run({auto_resign: true}, [-1200, -1200, -1200, -1200]),
        [null, null, 'resign', 'resign']);
    eq('...and one good reading starts the count again',
        run({auto_resign: true}, [-1200, -1200, -100, -1200, -1200]), [null, null, null, null, null]);
    eq('...a bad position is not a lost one', run({auto_resign: true, auto_resign_cp: 900}, [-800, -800, -800]), [null, null, null]);
    eq('a dead level game is offered a draw', run({auto_draw: true}, [5, -5, 10]), [null, null, 'draw']);
    eq('...but never in the opening', run({auto_draw: true}, [5, -5, 10], 6), [null, null, null]);
    eq('being lost outranks being level', run({auto_resign: true, auto_draw: true}, [-1200, -1200, -1200]),
        [null, null, 'resign']);
    // A PROVED RESULT VETOES BOTH ACTIONS. The engine scores a fortress -900 and the tablebase knows
    // it is drawn; resigning that is the worst thing this feature can do.
    eq('a proved draw is never resigned', run({auto_resign: true}, [-1200, -1200, -1200, -1200], 40, 'draw'),
        [null, null, null, null]);
    eq('...nor is one the fifty-move rule saves', run({auto_resign: true}, [-1200, -1200, -1200], 40, 'blessed-loss'),
        [null, null, null]);
    eq('a proved loss still is', run({auto_resign: true}, [-1200, -1200, -1200], 40, 'loss'),
        [null, null, 'resign']);
    eq('and no draw is offered in a position we are proved to win',
        run({auto_draw: true}, [5, -5, 10], 40, 'win'), [null, null, null]);
    eq('an unsolved position is decided by the score, as before',
        run({auto_resign: true}, [-1200, -1200, -1200], 40, null), [null, null, 'resign']);

    // THE MOVE NUMBER, from whichever of the three sources knows most. None can over-count, so the
    // largest wins. NOTE what the second case does and does not prove: the replayed board only knows
    // the move number when the START position carried counters. On lichess it does not -- the content
    // script hands the panel a placement-and-turn string -- so there the ply count is what answers,
    // which is why all three are consulted rather than just the board.
    const fullmoveOf = (startFen, moves, fen) => {
        c.last_pos = {startFen, moves};
        c.last_eval = {fen};
        return c.game_fullmove();
    };
    const startPos = new c.Chess('chess').fen();
    const afterE4 = (() => { const b = new c.Chess('chess'); for (const u of ['e2e4','e7e5','g1f3']) b.move({from: u.slice(0,2), to: u.slice(2,4)}); return b.fen(); })();
    eq('the replayed board says what move it is', fullmoveOf(startPos, 'e2e4 e7e5 g1f3', afterE4.replace(/\d+ \d+$/, '0 1')), 2);
    const setup30 = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 30';
    const after30 = (() => { const b = new c.Chess('chess', setup30); b.move({from: 'e1', to: 'g1'}); return b.fen(); })();
    eq('...including a game joined from a set-up position', fullmoveOf(setup30, 'e1g1', after30.replace(/\d+ \d+$/, '0 1')), 30);
    eq('a position it cannot replay falls back to the ply count', fullmoveOf(null, 'e2e4 e7e5 g1f3', '8/8/8/8/8/8/8/8 b - - 0 1'), 2);
    // The live case the board CANNOT answer: a start position stripped to placement and turn. The
    // ply count has to carry it, and taking the board's answer alone reported move 2 in a game that
    // was really at move 41 (measured on lichess 2026-09-12).
    const stripped = new c.Chess('chess', setup30.split(' ').slice(0, 4).join(' ') + ' 0 1').fen();
    eq('...and a start position with its counters stripped still counts the plies',
       fullmoveOf(stripped, 'e1g1 e8g8', new c.Chess('chess', stripped).fen().replace(/\d+ \d+$/, '0 1')), 2);
    eq('a set-up FEN that DOES carry the number is not thrown away',
       fullmoveOf(null, '', 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 30'), 30);
    ok('a resignation takes the move away; a draw is offered alongside it',
        /const ending = maybe_end_game\(\);\s*\n\s*if \(ending === 'resign'\)/.test(pj) && !/if \(ending === 'draw'\)/.test(pj));
    ok('the page half presses the site control and then confirms it',
        /function doGameAction\(kind\)/.test(cs) && /pressControl\(yes\)/.test(cs));
    ok('...falling back to the element itself, because our own panel covers the site controls',
        /if \(!document\.contains\(el\)\) return;/.test(cs));
}

// ---- the player book and the session line ---------------------------------------------------------
{
    console.log('\nplayer book / session:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var config = {}; var last_eval = {fen: ""}; var detected_prefix = "li";\n'
        + 'var Math_random = 0; Math.random = () => Math_random;\n'
        + 'function our_side() { return "white"; }\nfunction notate(fen, uci) { return uci; }\n'
        + 'function update_best_move() {}\nvar FETCHES = 0;\n'
        + 'var chrome = {runtime: {sendMessage() { FETCHES++; }, lastError: null}};\n'
        + 'var STORE = {};\n'
        + 'var MephistoConfig = {get: (k) => (k in STORE) ? STORE[k] : null, set: (k, v) => { STORE[k] = v; }};\n'
        + pj.slice(pj.indexOf('const OPP_PREP_MIN_CLOCK_S'), pj.indexOf('const SECOND_OPINION_LOW')), c);
    const who = (v, prefix) => { c.config = {player_book_user: v}; c.detected_prefix = prefix; return c.parse_player_book_user(); };
    eq('a bare name means the site you are on', who('magnus', 'li'), {site: 'lichess', name: 'magnus'});
    eq('a prefix says which archive', who('chesscom:hikaru', 'li'), {site: 'chesscom', name: 'hikaru'});
    eq('an empty box is not a player', who('', 'li'), null);
    const games = [
        {white: 'me', black: 'x', result: '1-0', san: 'e4 c5 Nf3 d6'},
        {white: 'me', black: 'y', result: '0-1', san: 'd4 d5 c4 e6'},
        {white: 'z', black: 'me', result: '0-1', san: 'e4 c5 Nf3 Nc6'},
    ];
    const START = new c.Chess('chess').fen().split(' ').slice(0, 2).join(' ');
    const all = c.build_moves_book(games, 'me', {maxPly: 24, winsOnly: false});
    const wins = c.build_moves_book(games, 'me', {maxPly: 24, winsOnly: true});
    eq('every game the player is in is used', all.used, 3);
    eq('...and the book holds THEIR moves, not the opponent\'s', all.book.get(START), {e2e4: 1, d2d4: 1});
    eq('wins only drops the game they lost', wins.used, 2);
    eq('...so the opening they lost with is gone', wins.book.get(START), {e2e4: 1});
    const setBook = (obj) => vm.runInContext(`player_book = new Map(Object.entries(${JSON.stringify(obj)}));`, c);
    c.config = {player_book: true, player_book_user: 'me'};
    setBook({[START]: {e2e4: 3, d2d4: 1}});
    const fen = new c.Chess('chess').fen();
    const pick = (r) => { c.Math_random = r; return c.player_book_pick(fen); };
    eq('the move they played most is the likely one', pick(0.1), 'e2e4');
    eq('...but the rarer one is reachable', pick(0.9), 'd2d4');
    setBook({[START]: {e2e4: 1}});
    eq('a move played once is an accident, not a repertoire', pick(0.1), null);

    // THE ARCHIVE IS PULLED ONCE, NOT ONCE PER RELOAD. "One fetch per session" meant a fresh download
    // on every navigation of a single-page site, for a repertoire that had not moved.
    const built = {book: new Map([[START, {e2e4: 3}]]), used: 7};
    c.player_book_cache_write('lichess|me|all', built);
    const back = c.player_book_cache_read('lichess|me|all');
    ok('a built book is written down', !!back && back.used === 7 && back.book.get(START).e2e4 === 3);
    eq('...under its own key, so another player is a miss', c.player_book_cache_read('lichess|you|all'), null);
    vm.runInContext(`STORE.player_book_cache = JSON.stringify({key: 'lichess|me|all', at: Date.now() - PLAYER_BOOK_TTL_MS - 1, used: 7, book: {}});`, c);
    eq('...and a week-old book is fetched again', c.player_book_cache_read('lichess|me|all'), null);
    c.player_book_cache_write('big', {book: new Map([['x', {y: 'z'.repeat(500000)}]]), used: 1});
    eq('a book too big for the quota is simply not cached', c.player_book_cache_read('big'), null);
    c.player_book_cache_write('lichess|me|all', built);
    vm.runInContext('player_book = null; player_book_for = ""; player_book_games = 0; FETCHES = 0;', c);
    c.config = {player_book: true, player_book_user: 'me', player_book_wins: false};
    c.maybe_player_book();
    ok('a cached book loads with no request at all',
       vm.runInContext('FETCHES', c) === 0 && vm.runInContext('player_book_games', c) === 7);
    vm.runInContext('STORE = {}; player_book = null; player_book_for = ""; FETCHES = 0;', c);
    c.maybe_player_book();
    ok('...and an empty cache still asks', vm.runInContext('FETCHES', c) === 1);
    // NEITHER NEW KEY IS A SETTING. The settings export keeps every JSON string in the store, and a
    // file meant to be pasted into an issue must not carry a username, somebody's whole repertoire,
    // or this machine's running totals.
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const exportsDrop = (k) => new RegExp(`const MACHINE_KEYS = \\[[^\\]]*'${k}'`).test(sp) && /for \(const k of MACHINE_KEYS\) delete all\[k\];/.test(sp);
    ok('the cached book is not exported with the settings', exportsDrop('player_book_cache'));
    ok('...nor are the session totals', exportsDrop('session_totals'));

    const s2 = {console, Date, JSON, Number, Array, Math};
    s2.self = s2;
    vm.createContext(s2);
    vm.runInContext('var config = {session_stats: true};\nfunction our_side() { return "white"; }\n'
        + 'var STATS = {white: {accuracy: 90}, black: {accuracy: 10}};\n'
        + 'function live_stats(h) { return (h && h.length) ? STATS : {white: {accuracy: null}, black: {accuracy: null}}; }\n'
        + 'var STORE = {};\n'
        + 'var MephistoConfig = {get: (k) => (k in STORE) ? STORE[k] : null, set: (k, v) => { STORE[k] = v; }};\n'
        + 'var eval_history = [0.5, 0.5]; var eval_history_game = "game-1";\n'
        + pj.slice(pj.indexOf('const SESSION_KEY'), pj.indexOf('const END_GAME_STREAK')), s2);
    vm.runInContext('session = session_fresh();', s2);
    eq('nothing has happened, so nothing is said', s2.session_stats_label(), '');
    s2.session_note_move(1000); s2.session_note_move(3000);
    // the game being played counts as a game (it used to read "0 games" until the panel saw the next one start)
    ok('the average is over the MOVES, and the game in progress is counted', /games 1 · moves 2 · 2\.0s avg/.test(s2.session_stats_label()));
    // THE GAME IN FRONT OF YOU. Accuracy used to need a FINISHED game, so a session spent on one long
    // game showed moves and seconds and no accuracy at all.
    ok('...and the unfinished game already carries its accuracy',
       /games 1 · moves 2 · 2\.0s avg · 90% accuracy/.test(s2.session_stats_label()));
    s2.session_note_game([0.5, 0.5], 'game-1');
    ok('a finished game brings its accuracy', /games 1 · moves 2 · 2\.0s avg · 90% accuracy/.test(s2.session_stats_label()));
    // on_new_pos clears the history right after the fold (a new game from the SAME start FEN is
    // the normal case), so the finished game is counted once and the live reading starts empty
    vm.runInContext('eval_history = [];', s2);
    ok('...counted once, not twice: the history is cleared at the fold',
       vm.runInContext('session.acc.length', s2) === 1 && s2.session_live_accuracy() === null);
    vm.runInContext('eval_history = [0.5, 0.5]; STATS.white.accuracy = 50;', s2);   // same start FEN, "game-1"
    ok('...and the next game from the same start averages in alongside it',
       /games 1 · moves 2 · 2\.0s avg · 70% accuracy/.test(s2.session_stats_label()));
    s2.session_note_move(undefined);
    ok('...and a delay nobody measured is not counted as zero', /3 moves/.test(s2.session_stats_label()) === false);
    // A RELOAD USED TO ZERO IT. It is written under today's date and read back on the next load.
    const stored = JSON.parse(vm.runInContext('STORE.session_totals', s2));
    ok('the totals are written down, with the day they belong to',
       stored.moves === 2 && stored.games === 1 && stored.acc.length === 1 && !!stored.day);
    // the line re-reads the store, so a fresh panel shows them at once, and every tab shows every tab's moves (audit 3.1.335 POPUP4-5)
    vm.runInContext('session = session_fresh();', s2);
    ok('...so a fresh panel reads them back for its line', /games 1 · moves 2 · 2\.0s avg/.test(s2.session_stats_label()), s2.session_stats_label());
    vm.runInContext('session_restore();', s2);
    ok('...and reading them back restores the count', /games 1 · moves 2 · 2\.0s avg/.test(s2.session_stats_label()));
    vm.runInContext('STORE.session_totals = JSON.stringify({day: "1999-1-1", games: 9, moves: 9, think_ms: 9, acc: [9]}); session = session_fresh(); session_restore();', s2);
    eq('...but yesterday\'s totals are not today\'s', s2.session_stats_label(), '');
    // LICHESS: every game is its own page and its own panel, so no ply-count drop is ever seen. The game is
    // remembered with the totals and folded when a move comes from a different one.
    vm.runInContext('session = session_fresh(); eval_history = [0.5, 0.5]; STATS.white.accuracy = 80; var location = {host: "lichess.org", pathname: "/AbCd1234/white"};', s2);
    s2.session_note_move(1000); s2.session_note_move(1000);
    vm.runInContext('location = {host: "lichess.org", pathname: "/AbCd1234"};', s2);
    s2.session_note_move(1000);
    ok('a lichess game is one game across its /white and /black addresses', /games 1 · moves 3/.test(s2.session_stats_label()), s2.session_stats_label());
    vm.runInContext('location = {host: "lichess.org", pathname: "/ZzYy9876"}; eval_history = [0.5, 0.5]; STATS.white.accuracy = 60;', s2);
    s2.session_note_move(1000);
    // both stay in the open list (a tab playing elsewhere is not a finished game: audit 3.1.335 POPUP4-5), each with its own accuracy
    ok('...a move in the next game\'s page keeps the last one with its accuracy, and both are counted',
       vm.runInContext('session.open.length', s2) === 2 && /games 2 · moves 4 · 1\.0s avg · 70% accuracy/.test(s2.session_stats_label()), s2.session_stats_label());
    vm.runInContext('session_restore(); location = {host: "lichess.org", pathname: "/analysis"}; eval_history = [];', s2);
    ok('...and the game in progress survives a reload and is read back from the store on another page',
       /games 2 · moves 4 · 1\.0s avg · 70% accuracy/.test(s2.session_stats_label()), s2.session_stats_label());
    ok('only on-turn moves are counted, so a blind premove cannot drag the average',
        /if \(verify && session_counted_fen !== last_eval\.fen\) \{\s*session_counted_fen = last_eval\.fen;\s*session_note_move\(/.test(pj));
    ok('...and switching Session Stats on records the history its accuracy needs',
        /!config\.eval_history && !config\.session_stats && !classifier_wanted\(\)/.test(pj));
}

// ---- the self-test names the features that are quietly doing nothing ------------------------------
{
    console.log('\nself-test rows:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext('var TABLEBASE_MAX_MEN = 7;\n'
        + pj.slice(pj.indexOf('function feature_rows('),
                   pj.indexOf('function live_stats(')), c);
    const of = (st) => Object.fromEntries(c.feature_rows(st).map(r => [r.label, r.ok]));
    eq('nothing switched on is nothing to report',
       of({lines: 1, needsLines: [], playerBook: null, tablebase: null}),
       {'Engine lines': null, 'Player book': null, 'Tablebase': null});
    eq('a style on one line is the failure it used to be silently',
       of({lines: 1, needsLines: ['playstyle'], playerBook: null, tablebase: null})['Engine lines'], false);
    eq('...and two lines answers it', of({lines: 2, needsLines: ['playstyle'], playerBook: null, tablebase: null})['Engine lines'], true);
    eq('a book that never loaded is a fault, not a silence',
       of({lines: 1, needsLines: [], playerBook: {who: {name: 'me'}, loaded: false, games: 0}, tablebase: null})['Player book'], false);
    eq('...and a loaded one passes',
       of({lines: 1, needsLines: [], playerBook: {who: {name: 'me'}, loaded: true, games: 12}, tablebase: null})['Player book'], true);
    eq('a tablebase with too many men on the board is not a fault',
       of({lines: 1, needsLines: [], playerBook: null, tablebase: {men: 20, inRange: false, answered: false}})['Tablebase'], null);
    eq('...but one in range that has not answered is',
       of({lines: 1, needsLines: [], playerBook: null, tablebase: {men: 5, inRange: true, answered: false}})['Tablebase'], false);
    const detail = c.feature_rows({lines: 1, needsLines: ['complexity_clock', 'playstyle'], playerBook: null, tablebase: null})[0].detail;
    ok('the row says WHICH feature is waiting on a line it has not got', /complexity_clock \+ playstyle/.test(detail), detail);
    ok('the diagnostics button reports them too', /return rows\.concat\(feature_rows\(st\)\);/.test(pj));
    ok('...and so does the one-tap self-test', /const feats = feature_rows\(health_state\(\)\)\.filter\(r => r\.ok !== null\);/.test(pj));
    // ...where it can still be read. The detection line is repainted on every engine frame, so the
    // result used to be correct and invisible during a live game.
    ok('the self-test result also lands where the panel does not paint over it',
       /show_detection\(el, line\);[\s\S]{0,600}?set_idle_reason\(line\);/.test(pj));
    // ...and stays there. During a live game the panel clears the idle line on every engine frame,
    // so without the hold the result was wiped within a frame of being written.
    ok('...and a clear cannot wipe it while the hold is up',
       /if \(!text && Date\.now\(\) < idle_hold_until\) return;/.test(pj)
       && /idle_hold_until = Date\.now\(\) \+ SELF_TEST_MS;/.test(pj));
}

// ---- a refused position says why it was refused ----------------------------------------------------
{
    console.log('\nillegal scrape:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ctx = {console};
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext('var config = {variant: "chess"};\n'
        + declSrc(pj, 'illegal_scrape_reason'), ctx);
    // Horde: 36 white pawns and no white king. Legal there, illegal by standard rules, and the panel
    // is deliberately NOT auto-switched into a variant on lichess -- so it refused the board and said
    // nothing, showing "Game detected" over a dead readout for ever (found sweeping the variants).
    const HORDE = 'rnbqkbnr/pppppppp/8/1PP2PP1/PPPPPPPP/PPPPPPPP/PPPPPPPP/PPPPPPPP w kq - 0 1';
    ok('a variant board is named as a variant board', /variant game/.test(ctx.illegal_scrape_reason(HORDE)));
    ok('...and points at the control that fixes it', /Variant in the Engine tab/.test(ctx.illegal_scrape_reason(HORDE)));
    // a torn read of a standard board is a different cause and wants a different sentence
    const TORN = '8/8/8/8/8/8/8/K6k w - - 0 1';
    ok('a plain unreadable position is not blamed on the variant',
       !/variant game/.test(ctx.illegal_scrape_reason(TORN)) && /fixes itself/.test(ctx.illegal_scrape_reason(TORN)));
    ctx.config = {variant: 'horde'};
    ok('...and with the variant already set, the variant is not the suggestion',
       !/variant game/.test(ctx.illegal_scrape_reason(HORDE)));
    ok('the skip actually shows it', /set_idle_reason\(illegal_scrape_reason\(fen\)\);/.test(pj));
}

// ---- Time Trouble caps a budget the engine is actually given ----------------------------------------
{
    console.log('\ntime trouble:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The cap is applied to `movetime`. In Depth search mode the engine is sent `go depth N` and no
    // movetime at all, so the cap landed on a number that branch never used: the feature promised
    // "your clock is nearly gone, move fast" and did nothing whenever the budget was set by depth.
    ok('depth mode gives way to the clock when the clock is nearly gone',
       /} else if \(searching_by_depth\(\) && !in_time_trouble\(\)\) \{/.test(pj));
    ok('...and that branch sends a movetime, which is the thing the cap applies to',
       pj.includes('send_engine_uci(`go movetime ${in_time_trouble() ? Math.min(movetime, TIME_TROUBLE_SEARCH_MS) : movetime}`)'));
    // DEPTH-CEILING (09.12.2026): our move on a readable clock carries the clock cap as a ceiling; with no
    // cap (analysis, no clock, their turn) the depth still goes ALONE
    ok('...and the plain depth search sends depth alone unless the clock cap gives it a ceiling',
       pj.includes('send_engine_uci(`go depth ${config.compute_depth}${depth_ceiling != null ? ` movetime ${depth_ceiling}` : \'\'}`)')
       && /let depth_ceiling = \(clock_cap != null && clock_cap < Number\.MAX_VALUE\)\s*\? Math\.max\(HZ_LOW_CLOCK_SEARCH_MS, Math\.round\(clock_cap - MOVE_MARGIN\)\) : null;/.test(pj));
}

// ---- the Maia reply fetch runs on the engines it was written for ------------------------------------
{
    console.log('\nmaia premove:');
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // maia2_kick asks the human net for OUR reply to its predicted move, because a one-pass net's pv
    // is one move long and carries no reply. Everything in it assumes the main engine is that net.
    // The guard said `if (is_one_pass()) return`, so it bailed on exactly those engines and Premove
    // was dead on all of them. Measured 2026-09-12 over a 24-move Maia-3 game: zero premove lines
    // before, sixteen after.
    const body = (declsOf(pj, ['maia2_kick']) + '\n');
    ok('it runs only FOR a one-pass net, not only against one', /if \(!is_one_pass\(\)\) return;/.test(body), body.slice(0, 80));
    ok('...and it is still the first thing the function asks',
       body.indexOf('is_one_pass()') < body.indexOf('config.premove'));
    // the reason it can skip ensureOffscreen at all -- if this comment goes, the guard above matters
    ok('it still relies on the main engine being that net',
       /the MAIN engine is Maia right now/.test(body));
}

// ---- every engine is listed beside its own native twin ---------------------------------------------
{
    console.log('\nengine order:');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // WASM first, its native twin directly under it (user call 2026-09-12). The three lists used to
    // disagree: the panel and the settings page led with the native build, engines.js grouped all
    // the WASM ones and then all the native ones.
    //
    // BUILD-AWARE, because the two trees do not ship the same natives: one has a native per Stockfish
    // version, the other has a single generic one. So the rule is stated as a SHAPE -- a native sits
    // immediately after a WASM build -- rather than as a fixed table of pairs. A twin is a native of
    // an engine that also ships as WASM; the specials further down the list are not twins of
    // anything and are matched by family rather than by name, so this file names no engine a build
    // might keep to itself.
    const isWasm = (id) => /^(stockfish|fairy-stockfish)-/.test(id);
    const isTwin = (id) => id.endsWith('-native') && /^(sf|stockfish|fairy)/.test(id);
    const slice = (src, from, re) => [...src.slice(src.indexOf(from), src.indexOf('</select>', src.indexOf(from))).matchAll(re)].map(m => m[1]);
    const lists = {
        panel: slice(ph, '<select id="qs_engine"', /<option value="([^"]+)"/g),
        settings: slice(gh, 'id="engine_select"', /<option value="([^"]+)"/g),
        engines: [...ej.slice(ej.indexOf('const ENGINES = ['), ej.indexOf('\n];', ej.indexOf('const ENGINES = ['))).matchAll(/\{id: '([^']+)'/g)].map(m => m[1]),
    };
    for (const [where, ids] of Object.entries(lists)) {
        ok(`${where}: the big net leads`, ids[0] === 'stockfish-19-nnue', ids[0]);
        const twins = ids.filter(isTwin);
        ok(`${where}: it lists ${twins.length} native twin(s)`, twins.length >= 1, twins);
        for (const t of twins) {
            const at = ids.indexOf(t);
            ok(`${where}: ${t} follows a WASM build`, at > 0 && isWasm(ids[at - 1]),
               ids.slice(Math.max(0, at - 1), at + 1));
        }
    }
}

// ---- a row with a button is a row on ONE line ------------------------------------------------------
{
    console.log('\none-line rows:');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The rule used to be tied to ONE button's id, so the three rows added after it wrapped into two
    // cramped lines exactly as that one had. A class cannot be outgrown the same way.
    ok('the one-line layout is a class, not one button\'s id',
       /#quick-settings \.qs-row\.qs-oneline \{/.test(css) && !/\.qs-row:has\(#qs_copydiag\) \{/.test(css));
    ok('...and the pill belongs to every button in such a row',
       /#quick-settings \.qs-oneline > button \{/.test(css) && !/#quick-settings #qs_copydiag \{/.test(css));
    ok('...in dark mode too', /body\.mephisto-dark #quick-settings \.qs-oneline > button \{/.test(css));
    ok('the value shrinks rather than the label, and shows it was cut',
       /#quick-settings \.qs-value \{[^}]*text-overflow: ellipsis;/.test(css)
       && /#quick-settings \.qs-value \{[^}]*min-width: 0;/.test(css));
    // THE REGRESSION GUARD: any row whose control is a bare button or a bare value must carry the
    // class, or it wraps. A row that gets one added later fails here rather than in a screenshot.
    const rows = html.split('<div class="qs-row').slice(1)
        .map(r => '<div class="qs-row' + r.slice(0, r.indexOf('</div>')));
    const wrappers = rows.filter(r => /<button/.test(r) || /class="qs-value"/.test(r))
        .filter(r => !/<select|<input/.test(r))              // a select row lays itself out
        .filter(r => !/qs-bot-actions/.test(r))              // the bot row stacks on purpose
        .filter(r => !/qs-seg/.test(r));                     // a two-way choice stacks under its label on purpose
    ok(`every bare-button / bare-value row is marked (${wrappers.length} of them)`,
       wrappers.length >= 3 && wrappers.every(r => r.includes('qs-oneline')),
       wrappers.filter(r => !r.includes('qs-oneline')).map(r => r.slice(0, 80)));
}

// ---- the notice strip does not sit on the answer ----------------------------------------------------
{
    console.log('\nnotice overlap:');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    for (const notice of ['#update-notice', '#calibrate-notice', '#engine-notice']) {
        ok(`${notice} yields to the set-up row`, css.includes(`${notice}:has(~ #setup-fen-row:not([style*="display: none"]))`));
        for (const block of ['#alt-lines', '#book-lines']) {
            ok(`${block} makes room while ${notice} is showing`, css.includes(`${notice}:not([hidden]) ~ ${block}`));
        }
    }
    ok('...and no notice paints a see-through strip over what is under it',
        !/rgba\(11, 114, 133, 0\.10\)/.test(css) && ['#update-notice', '#calibrate-notice', '#engine-notice'].every(n =>
            [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(m => m[1].split(',').map(s => s.trim()).includes(n) && /background: #e7f4f7/.test(m[2]))));
    ok('the room made is less than the list takes on its own (measured at 56px)',
        /#engine-notice:not\(\[hidden\]\) ~ #alt-lines \{ max-height: 56px; \}/.test(css)
        && /#alt-lines \{[^}]*max-height: 122px;/.test(css));
}


// ---- strokeFunc, executed: EVERY listed line gets an arrow ------------------------------------
// The panel colour-matches each eval row to its own arrow, so a row the board omits points at
// nothing. A line far behind the best used to return 0 and vanish (reported 2026-09-14: three rows
// listed, two arrows drawn). It must now come back at MIN_STROKE -- thin, but drawn.
{
    console.log('\nstroke widths:');
    const ok = (name, cond, extra) => { if (cond) console.log('ok   ' + name);
        else { fails++; console.log('FAIL ' + name + (extra ? ' -- ' + extra : '')); } };
    const ss = src.indexOf('    function strokeFunc(line) {');
    const se = src.indexOf('\n    }', src.indexOf('return Math.min(MAX_STROKE, Math.max(MIN_STROKE, stroke))', ss)) + 6;
    if (ss < 0 || se < 6) { fails++; console.log('FAIL could not slice strokeFunc'); }
    else {
        const fctx = vm.createContext({});
        // strokeFunc closes over `turn` and `last_eval`; line 0 is the best move it compares against.
        const width = (turn, lines, i) => {
            vm.runInContext(`var turn = ${JSON.stringify(turn)}; var last_eval = {lines: ${JSON.stringify(lines)}};`, fctx);
            vm.runInContext(src.slice(ss, se), fctx);
            return vm.runInContext(`strokeFunc(last_eval.lines[${i}])`, fctx);
        };
        // The reported position: best +2.10, then +0.94, then -7.32 (a 9.42 drop -- the old cutoff was 4).
        const reported = [{move: 'f3f1', score: 210}, {move: 'd3f1', score: 94}, {move: 'g1f2', score: -732}];
        const best = width('w', reported, 0), mid = width('w', reported, 1), lost = width('w', reported, 2);
        ok('the best move is the thickest arrow', best > mid, `best ${best} vs ${mid}`);
        ok('a close second is thinner than the best', mid < best && mid > 0, `${mid}`);
        ok('a line 9.42 behind is still DRAWN (was 0 -- the reported bug)', lost > 0, `${lost}`);
        ok('...and is the thinnest of the three', lost < mid, `${lost} vs ${mid}`);
        // and from black's side, where the sign flips
        const blk = [{move: 'a1a2', score: -210}, {move: 'b1b2', score: 732}];
        ok('black: a line 9.42 behind is drawn too', width('b', blk, 1) > 0);
        // a move that gets us mated (score NaN) took the same vanishing path
        const mated = [{move: 'a1a2', score: 210}, {move: 'b1b2', score: NaN, mate: -1}];
        ok('a line that gets us mated is drawn, not dropped', width('w', mated, 1) > 0);
    }
}

// ==== AGENT PANEL CHECKS (material imbalance, square heatmap, Humanize target accuracy) ====
{
    console.log('\nmaterial balance / square heatmap / target accuracy:');
    const ok = (name, cond, extra) => { if (cond) console.log('ok   ' + name);
        else { fails++; console.log('FAIL ' + name + (extra ? ' -- ' + extra : '')); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the board's own {e4: 'wP'} map, built from a FEN the way panel-board.js fenToObj does
    const posOf = (fen) => {
        const o = {};
        fen.split(' ')[0].split('/').forEach((row, r) => {
            let f = 0;
            for (const ch of row) {
                if (/\d/.test(ch)) f += +ch;
                else { o['abcdefgh'[f] + (8 - r)] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase(); f++; }
            }
        });
        return o;
    };

    // ---- A + B: the pure half, executed against the real chess.js
    const ms = psrc.indexOf('const MATERIAL_VALUE');
    const me = psrc.indexOf('let heat_memo');
    const hs = psrc.indexOf('function panel_board_rendered(');
    const he = psrc.indexOf('\n}\n', hs) + 3;
    if (ms < 0 || me < ms || hs < 0 || he < 3) { fails++; console.log('FAIL could not slice the material/heatmap block'); }
    else {
        const mctx = vm.createContext({console});
        mctx.self = mctx;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), mctx);
        vm.runInContext(psrc.slice(ms, me), mctx);
        const label = (fen) => vm.runInContext(`material_label(${JSON.stringify(Object.values(posOf(fen)))})`, mctx);
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        ok('material: the start position is level', label(START) === 'Material =', label(START));
        ok('material: B+P against N reads +1 with both sides named',
           label('4k3/8/8/3n4/8/8/3P4/2B1K3 w - - 0 1') === 'Material +1 (B+P vs N)',
           label('4k3/8/8/3n4/8/8/3P4/2B1K3 w - - 0 1'));
        ok('material: the exchange is +2 (R vs B)',
           label('2b1k3/8/8/8/8/8/8/R3K3 w - - 0 1') === 'Material +2 (R vs B)');
        ok('material: Black a queen up is -9, one-sided detail',
           label('3qk3/8/8/8/8/8/8/4K3 w - - 0 1') === 'Material -9 (Q)');
        ok('material: equal points, different pieces still says which',
           label('2n1k3/8/8/8/8/8/8/2B1K3 w - - 0 1') === 'Material = (B vs N)');
        ok('material: multiples are counted, not repeated',
           label('4k3/8/8/8/8/8/PP6/4K3 w - - 0 1') === 'Material +2 (2P)');

        const ctl = (fen) => vm.runInContext(`square_control(${JSON.stringify(posOf(fen))})`, mctx);
        const s = ctl(START);
        ok('heatmap: start position, e3 is White x2 and e6 Black x2', s.e3 === 2 && s.e6 === -2, JSON.stringify({e3: s.e3, e6: s.e6}));
        ok('heatmap: start position, e4/e5 are nobody\'s', !('e4' in s) && !('e5' in s));
        const r = ctl('4k3/8/8/8/8/8/8/R3K3 w - - 0 1');
        ok('heatmap: rook + king both count on d1, a king alone on d8',
           r.d1 === 2 && r.d8 === -1 && r.a8 === 1, JSON.stringify({d1: r.d1, d8: r.d8, a8: r.a8}));
        // e5 is hit by the d4 pawn and the f3 knight, and defended by the d6 pawn and c6 knight
        const c = ctl('4k3/8/2np4/8/3P4/5N2/8/4K3 w - - 0 1');
        ok('heatmap: an evenly contested square stays untinted', !('e5' in c), JSON.stringify(c.e5));
        const tint = (d) => vm.runInContext(`heat_tint(${d})`, mctx);
        ok('heatmap tint: none at 0, capped at 3, colour by side',
           tint(0) === null && tint(5) === tint(3) && tint(1) !== tint(3) && tint(2) !== tint(-2));

        // panel_board_rendered: fake DOM, and a counting square_control -- the memo is the claim
        // that a re-render of the SAME position (a click picking up a piece) costs no chess.js
        vm.runInContext(psrc.slice(me, he), mctx);
        vm.runInContext(`var calls = 0; const real_sc = square_control;
            square_control = (p) => { calls++; return real_sc(p); };
            var mat = {hidden: true, textContent: ''};
            var PANEL_ROOT = {getElementById: (id) => id === 'material' ? mat : null};
            var config = {material_balance: false, square_heatmap: false};
            function fakeBoard() {
                const sq = [];
                for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++)
                    sq.push({classList: ['square-55d63', 'white-1e1d7', 'square-' + f + r], style: {}, id: f + r});
                return {sq, querySelectorAll: () => sq};
            }`, mctx);
        const run = (code) => vm.runInContext(code, mctx);
        run(`var p1 = ${JSON.stringify(posOf(START))}; var b = fakeBoard(); panel_board_rendered(p1, b);`);
        ok('both off: row hidden, no tint, no chess.js',
           run('mat.hidden') === true && run('b.sq.every(s => !s.style.backgroundImage)') && run('calls') === 0);
        run(`config.material_balance = true; config.square_heatmap = true; b = fakeBoard(); panel_board_rendered(p1, b);`);
        ok('material on: row shown with the label', run('mat.hidden') === false && run('mat.textContent') === 'Material =');
        ok('heatmap on: e3 tinted, e4 left alone',
           /linear-gradient/.test(run(`b.sq.find(s => s.id === 'e3').style.backgroundImage`))
           && !run(`b.sq.find(s => s.id === 'e4').style.backgroundImage`));
        run(`b = fakeBoard(); panel_board_rendered(p1, b); b = fakeBoard(); panel_board_rendered(p1, b);`);
        ok('same position re-rendered: tint re-applied, square_control NOT re-run',
           run('calls') === 1 && /linear-gradient/.test(run(`b.sq.find(s => s.id === 'e3').style.backgroundImage`)),
           'calls ' + run('calls'));
        run(`panel_board_rendered(${JSON.stringify(posOf('4k3/8/8/8/8/8/8/R3K3 w - - 0 1'))}, fakeBoard());`);
        ok('a new position recomputes once', run('calls') === 2);
    }

    // ---- wiring: painted from the board's render hook, never from the per-frame path
    const dm = psrc.indexOf('function draw_moves()');
    const dmEnd = psrc.indexOf('\n}\n', dm);
    ok('draw_moves (every engine frame) never touches the heatmap or the material line',
       dm > 0 && !/panel_board_rendered|square_control|material_label/.test(psrc.slice(dm, dmEnd)));
    ok('the panel board is built with onRender: panel_board_rendered',
       /MephistoBoard\('board', \{[\s\S]*?onRender: panel_board_rendered[\s\S]*?\}\);/.test(psrc));
    const pb = fs.readFileSync(ROOT + '/src/scripts/panel-board.js', 'utf8');
    ok('panel-board.js calls onRender after the board is in the DOM (8x8 renderer)',
       /host\.appendChild\(board\);\s*\n\s*if \(onRender\) \{ try \{ onRender\(pos, board\)/.test(pb));
    ok('both toggles are live config keys and re-render the board on change',
       /'material_balance', 'square_heatmap',/.test(psrc)
       && /key === 'material_balance' \|\| key === 'square_heatmap'\) \{ try \{ board\.resize\(\)/.test(psrc));
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    ok('#material is one clipped line and costs no height while hidden',
       /#material \{[^}]*height: 20px;[^}]*white-space: nowrap;/.test(css)
       && /#material\[hidden\], body\.mephisto-compact #material \{ display: none; \}/.test(css)
       && /<div id="material" hidden><\/div>/.test(fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8')));

    // ---- C: the controller, executed
    const hzBlock = ['HUMANIZE_ORDER', 'HUMANIZE_LABEL', 'humanize_get', 'humanize_flag', 'humanize_rates', 'humanize_thresholds', 'humanize_band_bounds', 'category_for_roll',
        'HUMANIZE_TARGET_MIN', 'HUMANIZE_TARGET_HORIZON', 'HUMANIZE_TARGET_TOL', 'HUMANIZE_TARGET_FLOOR_CP', 'HUMANIZE_TARGET_MIN_MOVES', 'humanize_target', 'humanize_target_need',
        'humanize_target_pick', 'humanize_max_loss', 'humanize_band_of'].map(n => declSrc(psrc, n)).join('\n');
    const fnSrc = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    if (!fnSrc('win_percent') || !fnSrc('accuracy_from_drop')) {
        fails++; console.log('FAIL could not slice the humanize target block');
    } else {
        const hctx = vm.createContext({console});
        vm.runInContext('var store = {}; var MephistoConfig = {get: (k) => store[k]};', hctx);
        vm.runInContext(fnSrc('win_percent') + fnSrc('accuracy_from_drop') + hzBlock, hctx);
        const H = (code) => vm.runInContext(code, hctx);
        const set = (k, v) => H(`store[${JSON.stringify(k)}] = ${JSON.stringify(JSON.stringify(v))}`);
        const target = (v) => { set('humanize_target_acc', v); return H('humanize_target()'); };
        ok('target: 0 and junk are off, 50 and 99 are kept, 49 and 100 clamp into range (POPUP3-6)',
           target(0) === 0 && target('x') === 0 && target(49) === 50 && target(100) === 99
           && target(50) === 50 && target(99) === 99);
        const need = (acc, n, t) => H(`humanize_target_need({acc: ${acc}, n: ${n}}, ${t})`);
        ok('need: on target asks for the target; above it asks for less, more so the longer the game',
           need(85, 10, 85) === 85 && need(95, 10, 85) === 75 && need(95, 20, 85) === 65 && need(75, 10, 85) === 95);
        ok('need: clamped to 0..100', need(100, 40, 60) === 0 && need(50, 40, 99) === 100);
        // an equal position: best 0, then 30 / 100 / 200 / 350 / 550 cp worse
        const C = [0, -30, -100, -200, -350, -550].map((cp, i) => ({move: 'm' + i, cp}));
        const accOf = (cp, best = 0) => H(`accuracy_from_drop(win_percent(${best}) - win_percent(${cp}))`);
        const pick = (run, t, maxLoss = 600, cands = C, best = 0) =>
            H(`humanize_target_pick(${JSON.stringify(cands)}, ${best}, ${JSON.stringify(run)}, ${t}, ${maxLoss}, () => 0)`);
        ok('pick: no target or no reading -> null (the mix decides)',
           pick({acc: 95, n: 10}, 0) === null && pick(null, 85) === null);
        const p75 = pick({acc: 75, n: 10}, 75);
        const nearest = C.reduce((a, c) => Math.abs(accOf(c.cp) - 75) < Math.abs(accOf(a.cp) - 75) ? c : a);
        ok(`pick: plays the move whose OWN accuracy is nearest the need (75 -> ${p75?.move}, ${accOf(p75?.cp).toFixed(0)}%)`,
           p75 && Math.abs(accOf(p75.cp) - accOf(nearest.cp)) <= 3);
        ok('pick: well under target it plays the best move', pick({acc: 70, n: 20}, 90).cp === 0);
        ok('pick: never past the band cap -- a need of 0 with a 120cp cap takes the 100cp move',
           pick({acc: 100, n: 40}, 60, 120).cp === -100);
        ok('pick: never below the floor while the game is alive -- the 350/550 moves are out',
           pick({acc: 100, n: 40}, 50).cp >= H('HUMANIZE_TARGET_FLOOR_CP'));
        const lost = [-700, -800, -1000, -1300].map((cp, i) => ({move: 'l' + i, cp}));
        ok('pick: in a lost game (best <= -600) the floor lifts, the cap still holds',
           pick({acc: 100, n: 40}, 50, 377, lost, -700).cp === -1000);
        ok('max loss: the deepest band with a share; a decided game drops the blunder band; a band at 0 is out',
           H('humanize_max_loss(humanize_rates(), false)') === 600 && H('humanize_max_loss(humanize_rates(), true)') === 377
           && (set('humanize_mistake', 0), set('humanize_blunder', 0), H('humanize_max_loss(humanize_rates(), false)')) === 75
           && (set('humanize_second', 0), set('humanize_third', 0), H('humanize_max_loss(humanize_rates(), false)')) === 0);
        ok('band of a loss: 0 -> top, 20 -> second, 300 -> mistake, 900 -> blunder',
           H('humanize_band_of(0)') === 'top' && H('humanize_band_of(20)') === 'second'
           && H('humanize_band_of(300)') === 'mistake' && H('humanize_band_of(900)') === 'blunder');
    }
    ok('with a target reading the pick aims by accuracy; without one the roll uses the raw sliders',
       /humanize_target_pick\(all\.filter\(c => c\.line === bestLine \|\| \(safe\(c\.line\) && human\(c\)\)\),\s*bestCp, run, humanize_target\(\), maxLoss\)/.test(psrc)
       && /category_for_roll\(r, humanize_rates_now\(fen\)\)/.test(psrc)
       && /const rates = humanize_rates\(\);\s*if \(!humanize_flag\('humanize_tc_scale', false\)\) return rates;/.test(psrc) && !/humanize_mix|humanize_steer/.test(psrc));
    ok('the eval history records while a target is set (the controller reads it)',
       /!\(config\.humanize && humanize_target\(\)\)\)/.test(psrc));

    // ---- settings rows + every new key in all 14 locales
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('settings: three rows, registered, default off',
       /id="material_balance_checkbox"/.test(gh) && /id="square_heatmap_checkbox"/.test(gh)
       && /id="humanize_target_acc_input"/.test(gh)
       && /registerFormElement\('material_balance', [^)]*'checkbox', false\)/.test(gj)
       && /registerFormElement\('square_heatmap', [^)]*'checkbox', false\)/.test(gj)
       && /registerFormElement\('humanize_target_acc', [^)]*'input', 0\)/.test(gj));
    const KEYS = ['panel.material', 'panel.material_vs', 'set.material_balance', 'set.tip.material_balance',
                  'set.square_heatmap', 'set.tip.square_heatmap', 'set.humanize_target_acc', 'set.tip.humanize_target_acc'];
    const locDir = ROOT + '/src/i18n/locales/';
    const missing = [];
    for (const f of fs.readdirSync(locDir).filter(f => f.endsWith('.json'))) {
        let o = {};
        try { o = JSON.parse(fs.readFileSync(locDir + f, 'utf8')); } catch (e) { missing.push(f + ': unparseable'); continue; }
        for (const k of KEYS) if (typeof o[k] !== 'string' || !o[k]) missing.push(f + ':' + k);
    }
    ok(`i18n: the ${KEYS.length} new keys are in all 14 locales`,
       fs.readdirSync(locDir).filter(f => f.endsWith('.json')).length === 14 && !missing.length, missing.join(', '));
}
// ==== END AGENT PANEL CHECKS ====

// ==== AGENT HOTKEY CHECKS (shortcut cheat sheet, hotkey macros) ====
// The REAL config-store.js (whole file, stubbed chrome.storage), the REAL content-script keydown
// listener and hotkeyString (sliced), and the REAL cheat-sheet functions and do_hotkey (sliced) run
// against a small fake DOM. Nothing here is retyped from the source.
{
    console.log('\nhotkeys: cheat sheet + macros:');
    const ok = (name, cond, extra) => { if (cond) console.log('ok   ' + name);
        else { fails++; console.log('FAIL ' + name + (extra ? ' -- ' + extra : '')); } };
    const hctx = {console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({}), set() {}, remove() {}},
                           onChanged: {addListener() {}}}}};
    hctx.self = hctx;
    vm.createContext(hctx);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), hctx);
    const C = hctx.MephistoConfig;
    const reset = () => { C.remove('hotkeys'); C.remove('hotkey_macros'); };

    // --- config-store: defaults, labels, canonical key strings
    ok('the cheat sheet action defaults to ?', C.HOTKEY_DEFAULTS.shortcuts === '?');
    const unlabeled = Object.keys(C.HOTKEY_DEFAULTS).filter(a => !C.HOTKEY_LABELS[a]);
    ok('every default action has a label (settings rows + cheat sheet)', !unlabeled.length, unlabeled.join(','));
    const ks = (o) => C.hotkeyString({ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...o});
    ok('? typed with Shift is stored and compared as "?"', ks({key: '?', shiftKey: true}) === '?', ks({key: '?', shiftKey: true}));
    ok('Shift still counts for letters', ks({key: 'A', shiftKey: true}) === 'Shift+a');
    ok('Shift still counts for Space', ks({key: ' ', shiftKey: true}) === 'Shift+ ');
    ok('Ctrl+Shift+? keeps Ctrl, drops the implied Shift', ks({key: '?', ctrlKey: true, shiftKey: true}) === 'Ctrl+?');
    reset();
    C.set('hotkeys', JSON.stringify({shortcuts: 'Shift+?', autoplay: 'Shift+a'}));
    ok('a saved "Shift+?" binding is read back canonical', C.hotkeys().shortcuts === '?' && C.hotkeys().autoplay === 'Shift+a');

    // --- config-store: macro sanitizing + clash owner
    reset();
    C.set('hotkey_macros', JSON.stringify([
        {key: 'Shift+!', steps: ['autoplay', 'macro:0', 'bogus', 'humanize', 'premove', 'premove', 'premove',
                                 'premove', 'premove', 'premove', 'premove']},
        null, {key: 'j'}, 'junk']));
    const ms = C.hotkeyMacros();
    ok('malformed macros are dropped on read', ms.length === 1, JSON.stringify(ms));
    ok('a macro step must be a real action (no macro inside a macro)',
        ms[0] && !ms[0].steps.includes('macro:0') && !ms[0].steps.includes('bogus'), JSON.stringify(ms[0]));
    ok('a macro holds at most 8 steps', ms[0] && ms[0].steps.length === 8, ms[0] && ms[0].steps.length);
    ok('a macro key is canonical too', ms[0] && ms[0].key === '!');
    C.set('hotkey_macros', 'not json');
    ok('corrupt macro storage reads as no macros', C.hotkeyMacros().length === 0);
    reset();
    C.set('hotkey_macros', JSON.stringify([{key: 'j', steps: ['autoplay']}]));
    ok('owner of a bound action key is that action', C.hotkeyOwner('a') === 'autoplay');
    ok('owner of a macro key is that macro', C.hotkeyOwner('j') === 'macro:0');
    ok('a macro re-pressing its own key is not a clash', C.hotkeyOwner('j', 0) === null);
    ok('a free key has no owner', C.hotkeyOwner('Alt+j') === null);

    // --- config-store: custom toggles (Custom 1/2 flip one on/off setting each)
    ok('the two custom toggles exist, unbound, and an empty key has no owner',
       C.HOTKEY_CUSTOM.length === 2 && C.HOTKEY_CUSTOM.every(a => C.HOTKEY_DEFAULTS[a] === '') && C.hotkeyOwner('') === null);
    C.remove('hotkey_custom');
    ok('no saved custom toggles read as two unassigned slots', JSON.stringify(C.hotkeyCustom().map(c => c.setting)) === '["",""]');
    C.set('hotkey_custom', JSON.stringify([{setting: 'background_play', label: 'Background Play', def: false},
                                           {setting: 'hotkeys', label: 'x'}, {setting: 'extra'}]));
    const cu = C.hotkeyCustom();
    ok('custom toggles are sanitized on read: a real setting kept, the hotkey stores themselves refused, extras dropped',
       cu.length === 2 && cu[0].setting === 'background_play' && cu[0].label === 'Background Play' && cu[0].def === false
       && cu[1].setting === '', JSON.stringify(cu));
    C.set('hotkey_custom', JSON.stringify([{setting: 'Bad Key!'}, {setting: 'humanize_guards', def: true}]));
    ok('...a malformed setting id is refused, a default of true is kept', C.hotkeyCustom()[0].setting === ''
       && C.hotkeyCustom()[1].def === true && C.hotkeyCustom()[1].label === 'humanize_guards');
    C.set('hotkey_custom', 'not json');
    ok('corrupt custom-toggle storage reads as unassigned', C.hotkeyCustom().every(c => c.setting === ''));
    C.remove('hotkey_custom');

    // --- the panel's custom_hotkey, executed against stubs
    {
        const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
        const fnSrc = (name) => declSrc(psrc, name) + '\n';
        const st = {}, said = [], reloads = [];
        const box = {checked: false, fired: 0, dispatchEvent() { this.fired++; }};
        const pc = vm.createContext({console: {log() {}}, Event: function () {}, said, reloads, st,
            MephistoConfig: {get: (k) => st[k] ?? null, set: (k, v) => { st[k] = v; }, hotkeyCustom: () => pc.slots},
            HOTKEY_TOGGLES: {autoplay: 'qs_autoplay'}, LIVE_CONFIG_KEYS: ['autoplay', 'background_play'],
            PANEL_ROOT: {getElementById: (id) => id === 'qs_autoplay' ? box : null},
            i18n: (k, d, v) => v ? d.replace('{name}', v.name).replace('{state}', v.state) : d,
            set_idle_reason: (t) => said.push(t), panel_reload: () => reloads.push(1), setTimeout: (f) => f(),
            PANEL_BOOTED: true, config: {}});   // the delayed reopen only rebuilds a panel still open (POPUP3-3)
        vm.runInContext(fnSrc('custom_hotkey_live') + fnSrc('custom_hotkey') + fnSrc('move_owners_off'), pc);
        const run = (slots, i) => { pc.slots = slots; return vm.runInContext(`custom_hotkey(${i})`, pc); };
        ok('custom hotkey: an unassigned slot does nothing and leaves the key to the site', run([{setting: ''}], 0) === false);
        ok('...a setting with a quick-settings checkbox flips that checkbox through its change event',
           run([{setting: 'autoplay', label: 'Autoplay', def: false}], 0) === true && box.checked === true && box.fired === 1
           && !('autoplay' in st) && /Autoplay: On/.test(said.at(-1)));
        ok('...a live setting never saved flips from its default and is written, no reopen',
           run([{setting: 'background_play', label: 'Background Play', def: false}], 0) === true
           && st.background_play === 'true' && reloads.length === 0);
        ok('...a humanize_* flag defaulting on goes off on the first press (read fresh, no reopen)',
           run([{setting: 'humanize_guards', label: 'Guards', def: true}], 0) === true && st.humanize_guards === 'false' && reloads.length === 0);
        st.background_play = 'true';
        ok('...a saved value wins over the default', run([{setting: 'background_play', label: 'B', def: false}], 0) === true
           && st.background_play === 'false');
        ok('...a setting the panel only reads at open is written AND the panel reopens to apply it',
           run([{setting: 'coordinates', label: 'Coordinates', def: false}], 0) === true && st.coordinates === 'true'
           && reloads.length === 1 && /reopening/.test(said.at(-1)));
        // SIMP-MOVES: Hand & Brain has no quick toggle; on through a custom key it turns Autoplay off
        // through Autoplay's own checkbox, and Help Mode (no checkbox in this stub) in storage
        pc.config = {autoplay: true, help_mode: true}; box.checked = true; const fired0 = box.fired;
        ok('SIMP-MOVES: ...Hand & Brain on through a custom key turns the other move owners off (Autoplay through its checkbox)',
           run([{setting: 'simon_says_mode', label: 'Hand & Brain', def: false}], 0) === true && st.simon_says_mode === 'true'
           && box.checked === false && box.fired === fired0 + 1 && st.help_mode === 'false', {st, box: box.checked});
        ok('...wired: do_hotkey routes Custom 1/2 here, and the cheat sheet names the setting',
           /if \(MephistoConfig\.HOTKEY_CUSTOM\.includes\(action\)\) return custom_hotkey\(MephistoConfig\.HOTKEY_CUSTOM\.indexOf\(action\)\);/.test(psrc)
           && /labels\[MephistoConfig\.HOTKEY_CUSTOM\[i\]\] = i18n\('panel\.shortcuts_custom'/.test(psrc));
    }

    // --- content-script listener: macros through the same MephistoPanel.hotkey as single keys
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ls = cs.indexOf("document.addEventListener('keydown', (e) => {\n    if (!self.MephistoPanel?.isBooted?.()) return;");
    const le = cs.indexOf('\n}, true);', ls) + 10;
    if (ls < 0 || le < 10) { fails++; console.log('FAIL could not slice the content-script hotkey listener'); }
    else {
        let handler = null, calls = [], booted = true;
        hctx.document = {addEventListener: (t, f) => { if (t === 'keydown') handler = f; }};
        hctx.overlayHost = null; hctx.overlayRoot = null;
        hctx.MephistoPanel = {isBooted: () => booted, hotkey: (a) => {
            calls.push(a); if (a === 'panic') booted = false; return a !== 'manual_play'; }};
        vm.runInContext((declSrc(cs, 'isTextEntry') + '\n'), hctx);   // the listener's typing test (audit 3.1.330 CLICKB-1)
        vm.runInContext(cs.slice(ls, le), hctx);
        const press = (o) => {
            calls = []; booted = true;
            const e = {key: 'q', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
                target: {tagName: 'DIV'}, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...o};
            handler(e);
            return e;
        };
        reset();
        C.set('hotkey_macros', JSON.stringify([
            {key: 'q', steps: ['autoplay', 'humanize']},
            {key: 'j', steps: ['autoplay', 'panic', 'humanize']},
            {key: 'Alt+m', steps: ['manual_play']}]));
        let e = press({key: 'q'});
        ok('a macro key runs its steps in order', JSON.stringify(calls) === '["autoplay","humanize"]', JSON.stringify(calls));
        ok('...and the key is swallowed', e.prevented);
        press({key: 'j'});
        ok('a macro stops once a step takes the panel away (panic)', JSON.stringify(calls) === '["autoplay","panic"]', JSON.stringify(calls));
        e = press({key: 'm', altKey: true});
        ok('a macro whose steps all did nothing leaves the key to the site', calls.length === 1 && !e.prevented);
        press({key: 'q', target: {tagName: 'INPUT'}});
        ok('a macro key typed into a field does nothing', calls.length === 0);
        e = press({key: '?', shiftKey: true});
        ok('Shift+? on the page opens the cheat sheet action', JSON.stringify(calls) === '["shortcuts"]' && e.prevented, JSON.stringify(calls));
    }

    // --- popup.js: cheat sheet rows (live bindings) + the sheet itself + do_hotkey routing
    const pS = src.indexOf('function hotkey_pretty(k) {');
    const rS = src.indexOf('function shortcut_sheet_rows(');
    const dS = src.indexOf('function do_hotkey(action) {');
    if (pS < 0 || rS < 0 || dS < 0) { fails++; console.log('FAIL could not slice the cheat sheet'); }
    else {
        const byId = (n, id) => n.id === id ? n : n.children.reduce((f, c) => f || byId(c, id), null);
        let body;
        const mk = () => ({children: [], style: {}, parent: null, id: '',
            append(...c) { c.forEach(x => this.appendChild(x)); },
            appendChild(c) { c.parent = this; this.children.push(c); },
            addEventListener() {}, remove() { if (this.parent) { this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; } },
            get isConnected() { let p = this; while (p.parent) p = p.parent; return p === body; }});
        body = mk();
        const docL = new Set();
        hctx.document = {createElement: mk, addEventListener: (t, f) => docL.add(f), removeEventListener: (t, f) => docL.delete(f)};
        hctx.PANEL_ROOT = {getElementById: (id) => byId(body, id)};
        hctx.panel_body = () => body;
        vm.runInContext((declSrc(src, 'hotkey_pretty') + '\n'), hctx);
        vm.runInContext(src.slice(rS, dS), hctx);
        reset();
        C.set('hotkeys', JSON.stringify({autoplay: 'Alt+q', humanize: ''}));
        C.set('hotkey_macros', JSON.stringify([{key: 'j', steps: ['autoplay', 'humanize']}]));
        const rows = vm.runInContext('shortcut_sheet_rows(MephistoConfig.hotkeys(), MephistoConfig.hotkeyMacros(), MephistoConfig.HOTKEY_LABELS)', hctx);
        const row = (l) => rows.find(r => r[0] === l);
        ok('the sheet shows a REBOUND key, read live', row('Toggle Autoplay')?.[1] === 'Alt+Q', JSON.stringify(row('Toggle Autoplay')));
        ok('a cleared key shows as "-", the row stays', row('Toggle Humanize')?.[1] === '-');
        ok('the sheet lists its own key', row('Show shortcuts')?.[1] === '?');
        ok('every action has a row, plus one per macro', rows.length === Object.keys(C.HOTKEY_LABELS).length + 1, rows.length);
        ok('a macro row names its steps and key',
            rows.some(r => r[0] === 'Macro: Toggle Autoplay > Toggle Humanize' && r[1] === 'J'), JSON.stringify(rows.slice(-1)));
        const extra = vm.runInContext('shortcut_sheet_rows({zz_new: "k"}, [], {})', hctx);
        ok('an action with no label still shows under its id', extra[0]?.[0] === 'zz_new' && extra[0]?.[1] === 'K');

        const open = () => !!byId(body, 'mp-shortcuts');
        ok('the key opens the sheet', vm.runInContext('toggle_shortcut_sheet()', hctx) === true && open() && docL.size === 1);
        const sheet = byId(body, 'mp-shortcuts');
        ok('the sheet uses theme colours with light fallbacks (readable in both themes)',
            /background:var\(--mp-bg,#fff\)/.test(sheet.style.cssText) && /color:var\(--mp-text,#14171a\)/.test(sheet.style.cssText));
        const esc = [...docL][0];
        const ev = (key) => ({key, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}});
        const other = ev('a'); esc(other);
        ok('another key leaves it open and is not swallowed', open() && !other.prevented);
        const e1 = ev('Escape'); esc(e1);
        ok('Esc closes it, is swallowed, and its listener goes', !open() && e1.prevented && docL.size === 0);
        vm.runInContext('toggle_shortcut_sheet()', hctx);
        vm.runInContext('toggle_shortcut_sheet()', hctx);
        ok('the same key closes it again', !open() && docL.size === 0);
        vm.runInContext('toggle_shortcut_sheet()', hctx);
        byId(body, 'mp-shortcuts').remove(); // the panel torn down under it (panic)
        const stale = ev('Escape'); [...docL][0](stale);
        ok('a sheet removed with the panel lets its listener go without eating Esc', docL.size === 0 && !stale.prevented);

        // do_hotkey itself routes the action (sliced; everything else it could call is a stub)
        vm.runInContext('var panic = () => "panic"; var manual_play = () => "mp"; var HOTKEY_TOGGLES = {};', hctx);
        vm.runInContext((declSrc(src, 'do_hotkey') + '\n'), hctx);
        vm.runInContext('toggle_shortcut_sheet = () => "sheet";', hctx);
        ok('do_hotkey("shortcuts") opens the cheat sheet', vm.runInContext('do_hotkey("shortcuts")', hctx) === 'sheet');
    }

    // --- settings page: the macro UI exists, carries a tooltip, and every new string is in all 14 locales
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('Hotkeys section has the macro list, add button, message line and a tooltip',
        ['id="hotkey_macros"', 'id="hotkey_macro_add_btn"', 'id="hotkey_macro_msg"', 'data-i18n-tip="set.tip.hotkey_macros"'].every(s => gh.includes(s)));
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('Show shortcuts is a row in the Hotkeys settings list', /const ORDER = \[[^\]]*'shortcuts'/.test(gj));
    const NEW_KEYS = ['set.hotkey_macros', 'set.tip.hotkey_macros', 'set.add_macro', 'set.note.hotkey_macros', 'set.macro_n',
        'set.macro_add_step', 'set.macro_remove_step', 'set.macro_remove', 'set.macro_key_clash', 'set.macro_reset_cleared',
        'panel.shortcuts_title', 'panel.shortcuts_hint', 'panel.shortcuts_macro', 'panel.shortcuts_click'];
    const locDir = ROOT + '/src/i18n/locales/';
    const locs = fs.readdirSync(locDir).filter(f => f.endsWith('.json'));
    const en = JSON.parse(fs.readFileSync(locDir + 'en.json', 'utf8'));
    const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
    const bad = [];
    for (const f of locs) {
        const o = JSON.parse(fs.readFileSync(locDir + f, 'utf8'));
        for (const k of NEW_KEYS) if (!o[k] || ph(o[k]) !== ph(en[k])) bad.push(f + ':' + k);
    }
    ok(`hotkey strings present with matching placeholders in all ${locs.length} locales`, locs.length === 14 && !bad.length, bad.join(' '));
    reset();
}

{
    // Games that start with Black to move, or from a later move number: the move list put Black's
    // first move in the White column, labels / the illegal-move error / the PGN writers all counted
    // from "1." with White, and gameText wrote a `"` in a tag value raw. Everything numbers through
    // Core.plyMove now, the export's own logic; the REAL functions run here.
    console.log('\nmove numbering from a Black-to-move start:');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const cut = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error('slice ' + a); return src.slice(i, j); };
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const el = {innerHTML: '', dataset: {bound: '1'}};
    c.el = el;
    vm.runInContext('const Core = self.MephistoReviewCore; const RV_FAIRY_ONLY = []; let report = null;'
        + 'const $ = () => el; function moveCell(m) { return m ? `[${m.san}]` : "[]"; }\n'
        + cut(rj, 'function buildPositions', '// Seconds spent') + cut(rj, 'function moveLabel', '// chess.com\'s coach grade')
        + cut(rj, 'function gameText', '// The budget is a -/+ BOX'), c);
    const FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 30';
    const pgn = `[White "A \\"Q\\" B"]\n[Black "C\\\\D"]\n[SetUp "1"]\n[FEN "${FEN}"]\n\n30... e5 31. Nf3 Nc6 *`;
    c.pgn = pgn;
    const r = vm.runInContext(`(() => { const g = Core.parsePgn(pgn)[0]; const b = buildPositions(g);
        report = {positions: b.positions, moves: b.moves}; renderMoves();
        return {labels: b.moves.map(moveLabel), rows: el.innerHTML, text: gameText(g), tags: g.tags}; })()`, c);
    eq('Core.plyMove: start position, a Black-to-move start, and the move after it',
       [c.MephistoReviewCore.plyMove('', 0), c.MephistoReviewCore.plyMove(FEN, 0), c.MephistoReviewCore.plyMove(FEN, 1)],
       [{num: 1, white: true}, {num: 30, white: false}, {num: 31, white: true}]);
    eq('move labels follow the start FEN', r.labels, ['30... e5', '31. Nf3', '31... Nc6']);
    const okRows = /^<div class="rv-mrow"><div class="rv-mnum">30<\/div>\[\]\[e5\]<\/div><div class="rv-mrow"><div class="rv-mnum">31<\/div>\[Nf3\]\[Nc6\]<\/div>$/.test(r.rows);
    if (!okRows) fails++;
    console.log(`${okRows ? 'ok  ' : 'FAIL'} the move list opens with an empty White cell on row 30 (got ${r.rows})`);
    const back = c.MephistoReviewCore.parsePgn(r.text)[0];
    const okText = /\n30\.\.\. e5 31\. Nf3 Nc6 \*/.test(r.text) && r.text.includes('[White "A \\"Q\\" B"]')
        && back.tags.White === 'A "Q" B' && back.tags.Black === 'C\\D' && back.moves.map(m => m.san).join(' ') === 'e5 Nf3 Nc6';
    if (!okText) fails++;
    console.log(`${okText ? 'ok  ' : 'FAIL'} gameText numbers from the FEN, escapes quotes and backslashes, and round-trips`);
    let err = '';
    try { vm.runInContext(`buildPositions(Core.parsePgn(${JSON.stringify(`[SetUp "1"]\n[FEN "${FEN}"]\n\n30... Ke7 *`)})[0])`, c); }
    catch (e) { err = String(e.message); }
    const okErr = /^Move 30\.\.\. Ke7 is not legal/.test(err);
    if (!okErr) fails++;
    console.log(`${okErr ? 'ok  ' : 'FAIL'} the illegal-move error names the real move number (got ${err.slice(0, 30)})`);
    // the analysis page's copy-PGN
    const a = vm.createContext({Core: c.MephistoReviewCore, anVariant: () => 'chess', AN_VARIANTS: [], fullFen: (p) => (p ? p.fen : ''),
        newChess: () => ({fen: () => 'startpos'}),
        positions: [{fen: FEN}, {san: 'e5'}, {san: 'Nf3'}, {san: 'Nc6'}]});
    vm.runInContext(cut(aj, 'function pgnText', 'async function copyOut'), a);
    eq('analysis pgnText numbers a Black-to-move line from the FEN', vm.runInContext('pgnText()', a).split('\n\n')[1], '30... e5 31. Nf3 Nc6');
}
// ==== END AGENT ANALYSIS CHECKS ====

// ==== AGENT ENGINE CHECKS (Rodent IV) ====
{
    console.log('\nrodent iv:');
    const rd = (p) => fs.readFileSync(ROOT + p, 'utf8');
    const pj = rd('/src/popup/popup.js'), ph = rd('/src/popup/popup.html');
    const gh = rd('/src/options/pages/settings/general/general.html');
    const gj = rd('/src/options/pages/settings/general/general.js');
    const bg = rd('/src/scripts/background-script.js'), ej = rd('/src/options/util/engines.js');
    // The installer is install.sh in the local build and install-native.sh in the public repo (the one
    // deliberate difference between the two READMEs) -- read whichever this checkout has.
    const inst = rd(fs.existsSync(ROOT + '/native-host/install.sh') ? '/native-host/install.sh' : '/native-host/install-native.sh');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const lineOf = (src, re) => (src.match(re) || [''])[0];

    // every list a native engine has to be in, or it is offered and cannot start (or the reverse)
    ok('the panel offers it', /<option value="rodent-native">/.test(ph));
    ok('the settings page offers it', /<option value="rodent-native">/.test(gh));
    ok('the review/analysis list has it as a native', /\{id: 'rodent-native', [^}]*kind: 'native'\}/.test(ej));
    ok('the panel routes it over native messaging',
       /'rodent-native'/.test(lineOf(pj, /const NATIVE_ENGINES = \[[^\]]*\]/)));
    // host names allow no hyphens: the worker's app id and the installer's derived one must meet
    ok('the worker knows its host', /'rodent-native': \{app: 'com\.rodent_native\.host'/.test(bg));
    ok('the installer registers it, personalities/ copied beside the binary',
       // either installer's spelling: the 4th spec field (home dir) is the rodent-iv folder; the public one adds a 5th (its binary flag)
       /"rodent-native\|[^\n]*\|\|[^\n]*(engines\/rodent-iv|\$RODENT_DIR)(\|[^"|\n]*)?"/.test(inst)
           && /engines\/rodent-iv/.test(inst));

    // the two copies of "which engines have a Personality" agree
    const list = (src, re) => { const m = src.match(re); return m ? JSON.parse(m[1].replace(/'/g, '"')) : null; };
    const pr = list(pj, /const RODENT_ENGINES = (\[[^\]]*\])/), gr = list(gj, /const RODENT = (\[[^\]]*\])/);
    ok('panel and settings agree on which engines take a Personality',
       JSON.stringify(pr) === JSON.stringify(gr) && pr && pr.includes('rodent-native'), [pr, gr]);
    ok('the row starts hidden and is toggled on that list',
       /class="set-row section hidden" id="rodent_personality_section"/.test(gh)
       && /hideRow\('rodent_personality_section', !RODENT\.includes\(engine_select\.getValue\(\)\)\)/.test(gj));
    ok('the setting defaults to the engine\'s own default',
       /registerFormElement\('rodent_personality', [^)]*'select', '---'\)/.test(gj)
       && /rodent_personality: JSON\.parse\(MephistoConfig\.get\('rodent_personality'\)\) \|\| '---'/.test(pj));
    ok('a change on the settings page reaches an open panel',
       /'rodent_personality',/.test(pj) && /key === 'rodent_personality' && RODENT_ENGINES\.includes/.test(pj));

    // THE REAL configure object, executed: the Personality always travels for Rodent (the host keeps
    // the last value it was given), never for anything else, and the Elo cap stays in each engine's
    // own range with its removal SENT -- Rodent boots with UCI_LimitStrength on.
    const cut = (from, to) => { const a = pj.indexOf(from); const b = pj.indexOf(to, a); return a < 0 || b < 0 ? '' : pj.slice(a, b + to.length); };
    const eloSpread = cut('...(NO_ELO_ENGINES.includes(config.engine) ? {}', '{"UCI_LimitStrength": false}),');
    const persSpread = cut('...(RODENT_ENGINES.includes(config.engine) ? {"Personality"', ': {}),');
    const defs = [cut('const ONE_PASS_ENGINES', ';'), cut('const NO_ELO_ENGINES', ';'),
                  cut('const RODENT_ENGINES', ';'), cut('const ELO_RANGE = {', '\n};')].join('\n');
    ok('the configure spreads and their tables slice out', eloSpread && persSpread && defs.split('\n').length > 4);
    const cc = vm.createContext({});
    // the cap goes through engine_elo() (the stored value inside the engine's own range), which reads the global config
    const pjFn = (name) => declSrc(pj, name) + '\n';
    vm.runInContext(defs + '\nconst FULL_STRENGTH_ELO = 3200;\n' + pjFn('elo_stops') + pjFn('engine_elo')
        + '\nvar config; var build = (c) => { config = c; return ({' + eloSpread + '\n' + persSpread + '\n}); };', cc);
    const opts = (c) => JSON.parse(JSON.stringify(cc.build(c)));
    const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), got);
    eq('rodent, default: the engine default personality and no cap',
       opts({engine: 'rodent-native', elo: 0, rodent_personality: '---'}),
       {UCI_LimitStrength: false, Personality: '---'});
    eq('rodent, Tal at 1500',
       opts({engine: 'rodent-native', elo: 1500, rodent_personality: 'Tal'}),
       {UCI_LimitStrength: true, UCI_Elo: 1500, Personality: 'Tal'});
    eq('rodent, 3000 is past its 2800 ceiling: uncapped, not a refused UCI_Elo',
       opts({engine: 'rodent-native', elo: 3000, rodent_personality: '---'}),
       {UCI_LimitStrength: false, Personality: '---'});
    eq('a Stockfish native never gets a Personality',
       opts({engine: 'sf18-native', elo: 0, rodent_personality: 'Tal'}), {UCI_LimitStrength: false});
    eq('an engine with no Elo option gets neither key', opts({engine: 'tetrarch-native', elo: 1500}), {});

    // the dropdown's values are what the ENGINE lists: basic.ini's first set, keeping only aliases
    // whose file exists (uci_options.cpp does exactly that). Only checkable where the build is staged.
    const pdir = ROOT + '/native-host/engines/rodent-iv/personalities';
    const opts2 = [...gh.slice(gh.indexOf('id="rodent_personality_select"'), gh.indexOf('</select>', gh.indexOf('id="rodent_personality_select"')))
        .matchAll(/<option[^>]*value="([^"]+)"/g)].map(m => m[1]);
    if (fs.existsSync(pdir + '/basic.ini')) {
        const ini = fs.readFileSync(pdir + '/basic.ini', 'utf8').split(/\r?\n/);
        const first = ini.findIndex(l => l.startsWith('PERSONALITY_SET='));
        const next = ini.findIndex((l, i) => i > first && l.startsWith('PERSONALITY_SET='));
        const engine = ini.slice(first + 1, next < 0 ? undefined : next)
            .filter(l => /^[^#;'/\s][^=]*=/.test(l))
            .filter(l => fs.existsSync(pdir + '/' + l.split('=')[1].trim()))
            .map(l => l.split('=')[0]);
        eq('the dropdown lists exactly the engine\'s personalities', opts2, ['---', ...engine]);
    } else {
        console.log('skip the dropdown vs basic.ini check (Rodent not built here: native-host/build-rodent.sh)');
    }

    for (const f of fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
        ok(`${f}: the Personality row is translated`,
           ['set.rodent_personality', 'set.rodent_personality_default', 'set.tip.rodent_personality'].every(k => j[k]));
    }
}
// ==== END AGENT INFRA CHECKS ====

// ==== FIX CHECKS (3.1.318) ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ra = psrc.slice(psrc.indexOf('function request_automove('), psrc.indexOf('function request_automove(') + 1200);
    ok('a held position never sends a move to the page: request_automove returns on setup_fen before anything else',
       /\{\s*(\/\/[^\n]*\n\s*)*if \(setup_fen\) \{[^}]*return;\s*\}\s*if \(config\.puzzle_mode/.test(ra));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('arrow layers: no innerHTML += (re-parses the layer) and no element-only clear loop (leaks text nodes)',
       !/\.innerHTML \+= /.test(psrc) && !/while \(\w+\??\.childElementCount\) \w+\.lastElementChild\.remove\(\)/.test(psrc)
       && /function clear_annotations\(\) \{\s*PANEL_ROOT\.getElementById\('move-annotations'\)\.replaceChildren\(\)/.test(psrc));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const hp = psrc.slice(psrc.indexOf('function humanize_pick('), psrc.indexOf('\n}\n', psrc.indexOf('function humanize_pick(')));
    ok('Time Trouble zeroes Humanize\'s think (the override the page uses first), after every pacing rail',
       /if \(in_time_trouble\(\)\) think = 0;\s*return \{move, think: Math\.round\(think\)/.test(hp)
       && /function humanize_presearch_ms\(fen\) \{[\s\S]{0,200}in_time_trouble\(\)\) return null;/.test(psrc));
}
{
    // Auto Resign counts TURNS: the same position searched three times is one turn, not three.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(psrc, n) + '\n';
    const src_END_GAME_STREAK = declsOf(psrc, ['END_GAME_STREAK', 'AUTO_DRAW_MIN_FULLMOVE', 'resign_refused', 'resign_streak', 'end_game_key']) + '\n';
    const c = vm.createContext({console: {log() {}}, send_to_active_tab() {}, line_cp_ours: () => -950, game_fullmove: () => 30,
        tablebase_data: null, tablebase_category_for_us: () => null, TB_NOT_LOST: new Set()});
    vm.runInContext('var config = {auto_resign: true, auto_resign_cp: 900}; var last_eval = {}; var last_pos = {};'
        + src_END_GAME_STREAK.replace(/\blet (resign_streak|end_game_key)/g, 'var $1') + fnS('auto_resign_cp') + fnS('auto_draw_cp') + fnS('TB_NOT_LOST') + fnS('end_game_action') + fnS('maybe_end_game'), c);
    const at = (fen, moves) => { c.last_eval = {fen, lines: [{move: 'e2e4'}]}; c.last_pos = {moves}; return vm.runInContext('maybe_end_game()', c); };
    const same = [at('X w', 'e2e4 e7e5'), at('X w', 'e2e4 e7e5'), at('X w', 'e2e4 e7e5')];
    const turns = [at('Y w', 'a b c d'), at('Z w', 'a b c d e f')];
    ok('one position searched three times is one turn; the third DIFFERENT turn resigns', same.every(v => v === null) && turns[0] === null && turns[1] === 'resign', {same, turns});
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const w = psrc.slice(psrc.indexOf('function watch_config_changes()'), psrc.indexOf('function watch_config_changes()') + 12000);
    const br = (k) => { const i = w.indexOf(`if (key === '${k}'`); return i < 0 ? '' : w.slice(i, w.indexOf('resync();', i)); };
    const elo = br('elo'), m2 = w.slice(w.indexOf("if ((key === 'maia2_self_elo'"), w.indexOf("if ((key === 'maia2_self_elo'") + 600);
    { const c = vm.createContext({PANEL_BOOTED: true, reloads: 0, pending: [], clearTimeout: () => { c.pending.length = 0; }, setTimeout: (f) => c.pending.push(f), panel_reload: () => c.reloads++});
      vm.runInContext((declsOf(psrc, ['RESET_RELOAD_MS', 'reset_reload_timer', 'reload_after_reset']) + '\n'), c);
      const burst = (n) => { c.reloads = 0; for (let i = 0; i < n; i++) vm.runInContext('reload_after_reset()', c); c.pending.splice(0).forEach(f => f()); return c.reloads; };
      const one = burst(40); c.PANEL_BOOTED = false; const shut = burst(1);
      ok('Restore Defaults reaches an open panel: a removed live key rebuilds it, once for a burst, never a closed one',
         one === 1 && shut === 0 && w.indexOf('reload_after_reset(); continue;') > 0 && w.indexOf('reload_after_reset(); continue;') < w.indexOf('JSON.parse(changes[key].newValue)')); }
    ok('an Elo change from the settings page reaches the open engine, stop sent BEFORE any setoption',
       elo && elo.indexOf('abandon_search()') >= 0 && elo.indexOf('abandon_search()') < elo.indexOf('setoption name UCI_LimitStrength')
       && /request_remote_configure\(cap/.test(elo)
       && m2.indexOf('abandon_search()') >= 0 && m2.indexOf('abandon_search()') < m2.indexOf('setoption name'));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const r = (declsOf(psrc, ['request_puzzle_solution']) + '\n');
    ok('a puzzle-database hit for a deferred position re-enters on_new_pos, and never clears a newer deferral',
       // POPUP2-RARE-2 (3.1.343): a deferral outside the answer's line returns before anything is cleared
       /const here = w \? w\.fen : last_eval\.fen;[\s\S]*?if \(puzzle_key\(here\) !== puzzle_key\(fen\) && !line\.has\(puzzle_key\(here\)\)\) return;[\s\S]*?const ours = !!w;\s*if \(ours\) \{ puzzle_deferred = null;/.test(r)
       && /if \(ours\) \{ on_new_pos\(w\.fen, w\.startFen, w\.moves\); return; \}/.test(r)
       && !/\n\s*puzzle_deferred = null;\n\s*clearTimeout\(puzzle_defer_timer\);\n\s*puzzle_solutions/.test(r));
}
{
    // the Safety Net with mate lines: +0.5 on line 1, every other line gets us mated
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(psrc, n) + '\n';
    const c = vm.createContext({});
    vm.runInContext('var config = {safety_net: true, multiple_lines: 3, safety_net_drop: 10}; var turn = "w"; var net_last_full = null; var last_eval = {};'
        + fnS('win_percent') + fnS('line_cp_ours') + fnS('safety_net_set'), c);
    c.last_eval = {fen: 'F', lines: [{move: 'a1a2', score: 50}, {move: 'b1b2', mate: -3}, {move: 'c1c2', mate: -2}]};
    const set = vm.runInContext('safety_net_set()', c);
    ok('Safety Net: mated-in-N lines are counted, so one holding move among three is a real verdict, not "forced"',
       set && !set.forced && set.total === 3 && set.moves.join() === 'a1a2', set);
    c.last_eval = {fen: 'G', lines: [{move: 'd1d8', mate: 2}, {move: 'e1e2', score: 300}]};
    const win = vm.runInContext('safety_net_set()', c);
    ok('Safety Net: our own mating move is in the "holds" set', win && win.moves.includes('d1d8'), win);
}
{
    // a game whose first move is Black's: the blunder belongs to Black
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(psrc, n) + '\n';
    const c = vm.createContext({classify_history: () => []});
    // eval_seen: live_stats skips plies marked filler (POPUP3-1); an empty array marks none
    vm.runInContext('var eval_history_game = null, eval_seen = [];' + fnS('accuracy_from_drop') + fnS('win_drop_label') + fnS('live_stats'), c);
    const blackFirst = vm.runInContext('live_stats([0.5, 0.9], "8/8/8/8/8/8/8/K1k5 b - - 0 1")', c);
    const whiteFirst = vm.runInContext('live_stats([0.5, 0.1], "startpos-ish w")', c);
    ok('live stats: Black moving first owns ply 0 (its blunder is Black\'s, White has no moves)',
       blackFirst.black.moves === 1 && blackFirst.black.blunder === 1 && blackFirst.white.moves === 0 && blackFirst.black.accuracy < 50, blackFirst.black);
    ok('live stats: a normal game is unchanged (White owns ply 0)', whiteFirst.white.moves === 1 && whiteFirst.white.blunder === 1, whiteFirst.white);
    ok('classify_history reads the mover from the board, not the ply parity', /const white = board\.turn\(\) === 'w';/.test(psrc));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('session: the finished game is folded and its history cleared, and the live game always counts (no start-FEN "folded" check)',
       /session_note_game\(eval_history, eval_history_game, eval_history_side\);[\s\S]{0,400}eval_history = \[\];/.test(psrc) && !/session\.folded/.test(psrc));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('four-player autoplay respects Manual Mode', /if \(ours && config\.autoplay && !config\.help_mode && !config\.manual_mode\) request_automove_4pc\(best\);/.test(psrc));
}
{
    // the chess.js cache: same answers, one board per distinct input, a cached FALSE is still a hit
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8') + ';self.LRU = LRU;', c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var config = {variant: "chess", move_notation: "san"}; var REAL = Chess; var BUILT = 0; Chess = function (v, f) { BUILT++; return new REAL(v, f); };'
        + ['chess_memo', 'chess_memoized', 'move_possible_here'].map(n => declSrc(psrc, n)).join('\n'), c);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const a = [c.move_possible_here(START, 'e2e4'), c.move_possible_here(START, 'e2e5'), c.move_possible_here(START, 'e2e4'), c.move_possible_here(START, 'e2e5')];
    ok('chess cache: same answers (true, false), and a repeat of either builds no new board',
       a.join() === 'true,false,true,false' && vm.runInContext('BUILT', c) === 2, {a, built: vm.runInContext('BUILT', c)});
    vm.runInContext('config.variant = "atomic"', c);
    c.move_possible_here(START, 'e2e4');
    ok('...and the variant is part of the key (a new variant is a new board)', vm.runInContext('BUILT', c) === 3);
}
(async () => {
    // one Maia question per position in flight: ten frames asking the same thing send it once
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_human_inflight = declsOf(psrc, ['human_inflight', 'human_once', 'threat_human_reply', 'human_serial', 'human_in_turn']) + '\n';
    const c = vm.createContext({});
    vm.runInContext('var threat_human_cache = new Map(); var ASKED = 0; var release;'
        + 'function threat_human_ask(f) { ASKED++; return new Promise(r => { release = () => r({uci: "e7e5", prob: 0.5}); }); }'
        + src_human_inflight, c);
    const ps = Array.from({length: 10}, () => c.threat_human_reply('F'));
    vm.runInContext('release()', c);
    const answers = await Promise.all(ps);
    ok('ten engine frames asking Maia about one position send ONE question and all get its answer',
       vm.runInContext('ASKED', c) === 1 && answers.every(x => x && x.uci === 'e7e5') && vm.runInContext('human_inflight.size', c) === 0,
       {asked: vm.runInContext('ASKED', c)});
})().catch(e => { fails++; console.log('FAIL human in-flight check threw: ' + (e && e.stack || e)); });
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = declSrc(psrc, 'arrow_piece_src') + '\n';
    const run = (inPage, assets) => { const c = vm.createContext({}); vm.runInContext(`var IS_CONTENT_SCRIPT = ${inPage}; var PANEL_ASSETS = ${JSON.stringify(assets)}; var config = {pieces: 'neo.png'};` + fn, c); return vm.runInContext('arrow_piece_src("wQ")', c); };
    const got = [run(true, {pieces: {wQ: 'data:image/png;base64,AA'}}), run(true, null), run(false, null)];
    ok('arrow piece images: in the page an inlined data URI or nothing, never a path the site would serve; the popup page keeps its path',
       got[0] === 'data:image/png;base64,AA' && got[1] === '' && got[2] === '/res/chesspieces/neo/wQ.png', got);
    ok('...and no drop/promotion arrow builds a /res/ path itself any more', !/const piecePath = `\/res\/chesspieces/.test(psrc));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('a settings change on a held position re-drives that position instead of asking the page (which ignores it)',
       /if \(resync_after_config_change\) \{[\s\S]{0,700}if \(setup_fen\) on_new_pos\(setup_fen, setup_fen, ''\);\s*else request_fen\(\);/.test(psrc));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    ok('set-up row: Flip board / Follow screen share the FEN box line, the message goes under them (no engine line hidden for it)',
       /#setup-fen-row \{\s*display: flex;/.test(css) && /#setup_fen_flip, #snap_follow \{\s*order: 1;/.test(css)
       && /#setup_fen_msg \{ order: 2; flex-basis: 100%; \}/.test(css) && !/#alt-lines:has\(~ #setup-fen-row/.test(css));
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('an Elo change from the settings page moves the panel\'s own slider too', /if \(key === 'elo'\) sync_elo_slider\(\);/.test(psrc) && /function sync_elo_slider\(\) \{/.test(psrc));
}
{
    // issue 1: move 1 took over 5 s in 1+0 (Clock Mode budget + Humanize calling the start position tense)
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnSrc = (name) => declSrc(psrc, name) + '\n';
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const c = vm.createContext({Date, Math});
    vm.runInContext(`var config = {clock_mode: true, mirror_mode: true}, opp_spend = null, premove_tracker = {moves: '', startFen: ''},
        last_eval = {fen: ''}, last_clocks = {mine: 60, theirs: 50, increment: 0, at: Date.now()};   // theirs lower: no catch-up cut
        const INITIAL_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', OPENING_MOVES = 8, OPENING_PACE_MS = 750;
        const MOVE_MARGIN = 150, FIRST_MOVE_SEARCH_MS = 100, FIRST_MOVE_PACE_MS = FIRST_MOVE_SEARCH_MS + MOVE_MARGIN;
        function mirror_ratio() { return 0.9; }
        ${['clock_aware', 'clock_budget_ms', 'clock_move_budget_ms', 'in_opening', 'first_move', 'paced_move_target_ms'].map(fnSrc).join('\n')}`, c);
    const run = (js) => vm.runInContext(js, c);
    const move1 = run(`paced_move_target_ms(${JSON.stringify(START)}).ms`);
    const AFTER_E4E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const move2 = run(`premove_tracker.moves = 'e2e4 e7e5'; premove_tracker.startFen = ${JSON.stringify(START)}; paced_move_target_ms(${JSON.stringify(AFTER_E4E5)}).ms`);
    const black1 = run(`premove_tracker.moves = 'e2e4'; premove_tracker.startFen = ${JSON.stringify(START)}; first_move('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1')`);
    run(`premove_tracker.moves = ''; premove_tracker.startFen = ''`);
    const mid = run(`premove_tracker.moves = 'e2e4 e7e5'; premove_tracker.startFen = ${JSON.stringify(START)}; paced_move_target_ms('r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 4 12').ms`);
    const noList = run(`premove_tracker.moves = ''; in_opening('r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w - - 0 1')`);
    const fromPos = run(`premove_tracker.moves = 'e1e2'; premove_tracker.startFen = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1'; in_opening('8/8/8/4k3/8/8/4K3/8 b - - 1 1')`);
    ok('the first moves of a From Position endgame are not an opening', fromPos === false);
    const mirrored = run(`opp_spend = 3; premove_tracker.moves = 'e2e4 e7e5'; premove_tracker.startFen = ${JSON.stringify(START)}; paced_move_target_ms(${JSON.stringify(AFTER_E4E5)}).ms`);
    const mirrored1 = run(`premove_tracker.moves = ''; paced_move_target_ms(${JSON.stringify(START)}).ms`);
    ok('1+0: move 1 is paced at FIRST_MOVE_PACE_MS, moves 2-7 at the opening pace, not the 2 s clock budget; move 12 still gets the budget',
       move1 === 250 && move2 === 750 && mid > 1900, {move1, move2, mid});
    ok('first_move: White\'s and Black\'s move 1 of a game from the start array, nothing else', black1 === true
       && run(`first_move(${JSON.stringify(START)})`) === true && run(`first_move('8/8/8/4k3/8/8/4P3/4K3 w - - 0 1')`) === false);
    ok('...and Mirror Time does not stretch move 1 to the opponent\'s spend', mirrored1 === 250, mirrored1);
    ok('a scrape with no move list is not "the opening" just because its FEN says move 1', noList === false);
    ok('a measured opponent spend still decides the pace in the opening after move 1 (Mirror Time)', mirrored === 2700, mirrored);
    ok('move 1 with Humanize or a clock mode: a FIRST_MOVE_SEARCH_MS search on our turn, no Humanize deviation, the reflex think',
       /const our_turn = \(\(turn === 'w'\) \? 'white' : 'black'\) === our_side\(\);/.test(psrc)
       && /if \(config\.autoplay && \(config\.humanize \|\| clock_aware\(\)\) && our_turn\s*&& first_move\(fen\)\) clamp\(FIRST_MOVE_SEARCH_MS\);/.test(psrc)
       && /const clamp = \(ms\) => \{ movetime = Math\.min\(movetime, ms\); if \(depth_ceiling != null\) depth_ceiling = Math\.min\(depth_ceiling, ms\); \};/.test(psrc)
       && /const firstMove = !\(recapture \|\| forced\) && first_move\(fen\);\s*if \(config\.humanize && !recapture && !forced && !firstMove && /.test(psrc)
       && /if \(recapture \|\| forced \|\| firstMove\) kind = 'instant';/.test(psrc)
       && /if \(first_move\(fen\)\) return FIRST_MOVE_PACE_MS;/.test(psrc));
    ok('Humanize reels the opening off before it can call the start position tense',
       /const reelOff = !\(recapture \|\| forced\) && in_opening\(fen\);\s*if \(recapture \|\| forced \|\| firstMove\) kind = 'instant';\s*else if \(reelOff\) kind = 'quick';[\s\S]{0,400}kind = 'long'/.test(psrc));
    ok('Mirror Time marks the opponent clock on our turn too, so it does not need a scrape during theirs',
       /if \(turn === ourColor\) \{[\s\S]{0,1800}if \(last_clocks\?\.theirs != null\) opp_clock_mark = last_clocks\.theirs;\s*\} else \{\s*opp_turn_at = Date\.now\(\);\s*if \(opp_clock_mark == null/.test(psrc));
    {
        // the bookkeeping block itself, executed: a second pass over the same position keeps the spend
        const i = psrc.indexOf("const ourColor = (our_side() === 'white') ? 'w' : 'b';\n                if (last_eval.fen === fen)");
        const blk = psrc.slice(i, psrc.indexOf('// check BEFORE on_new_pos', i));
        const c2 = vm.createContext({});
        vm.runInContext(`var opp_spend = null, opp_clock_mark = 60, opp_turn_at = 0, last_clocks = {theirs: 50, increment: 0}, last_eval = {fen: 'A'}, turn = 'w';
            function our_side() { return 'white'; } function pass(fen) { ${blk} }`, c2);
        // increment unknown ("3 + 2" bot game): their 1.2 s think reads as 0 on the clock; the wall clock says 1.2
        const c4 = vm.createContext({Date: {now: () => c4.t}}); c4.t = 1000;
        vm.runInContext(`var opp_spend = null, opp_clock_mark = null, opp_turn_at = 0, last_clocks = {theirs: 180, increment: null}, last_eval = {fen: 'A'}, turn = 'b';
            function our_side() { return 'white'; } function pass(fen) { ${blk} }`, c4);
        vm.runInContext(`pass('B')`, c4);                                   // their turn starts
        c4.t = 2200; const wall = vm.runInContext(`turn = 'w'; last_clocks.theirs = 180.8; pass('C'); opp_spend`, c4);
        const known = vm.runInContext(`turn = 'b'; pass('D'); turn = 'w'; last_clocks = {theirs: 179.6, increment: 2}; pass('E'); opp_spend`, c4);
        ok('Mirror Time with an unknown increment measures their think on the wall clock (1.2 s, not 0); a known increment still uses the clock',
           Math.abs(wall - 1.2) < 1e-9 && Math.abs(known - 3.2) < 1e-9, {wall, known});
        const first = vm.runInContext(`pass('B'); opp_spend`, c2);
        const again = vm.runInContext(`last_eval.fen = 'B'; pass('B'); opp_spend`, c2);
        ok('Mirror Time: a resume of the same position keeps the measured spend (10 s stays 10 s, not 0)', first === 10 && again === 10, {first, again});
    }
    {
        // a cold engine: start-up chatter restarts the flush clock, so the owed stops still eat their zero-node bestmoves
        const i = psrc.indexOf('function on_engine_response(message) {');
        const head = psrc.slice(i, psrc.indexOf('last_info_at = Date.now();   // the panel is HEARING', i));
        const c3 = vm.createContext({console: {log() {}, warn() {}}, Date});
        vm.runInContext(`var pending_stops = 2, stop_charged_at = Date.now() - 5000, search_active = true, last_info_at = 0, passed = [];
            const STOP_FLUSH_MS = 1500; function is_remote() { return false; } function is_one_pass() { return false; } function note_unsupported_variant() {}
            function download_progress_text() { return null; } function update_best_move() {}
            ${head} passed.push(message); }`, c3);
        const got = vm.runInContext(`for (const m of ['info string nn.nnue downloaded', 'info depth 1 nodes 0', 'bestmove a2a3', 'info depth 1 nodes 0', 'bestmove a2a3', 'info depth 1 nodes 20', 'bestmove e2e4']) on_engine_response(m); passed`, c3);
        ok('a cold engine: the two zero-node bestmoves owed to abandoned searches are dropped, the real one gets through',
           JSON.stringify(got) === JSON.stringify(['info depth 1 nodes 20', 'bestmove e2e4']), got);
    }
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('Manual Mode: neither premove path plays a move without the keypress',
       (psrc.match(/config\.help_mode \|\| config\.puzzle_mode \|\| config\.simon_says_mode \|\| config\.manual_mode\) return/g) || []).length === 2); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('Puzzle Mode: a resume (the move was never clicked) clears the sent-move record so it can be sent again',
       /if \(response\.resume\) puzzle_last_sent = \{key: null, at: 0\};\s*if \(last_eval\.fen !== fen/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the hidden-tab return comes before anything, the POPUP4-1 latch clear included: a hidden game tab must not lift it
    ok('Puzzle Mode follows the page only from the visible tab', /if \(typeof document !== 'undefined' && document\.hidden\) return;\s*if \(!onPuzzlePage\) set_stored_flag\('puzzle_follow_done', false\);[^\n]*\n\s*if \(onPuzzlePage === !!config\.puzzle_mode\)/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS = ['), psrc.indexOf('];', psrc.indexOf('const LIVE_CONFIG_KEYS = [')));
    const missing = ['grind_mode', 'grind_delay', 'accept_rematch', 'streamer_alert', 'puzzle_capture', 'puzzle_capture_cdp'].filter(k => !live.includes(`'${k}'`));
    ok('Grind Mode, its delay, Accept Rematch, the streaming notice and page-solution capture reach an open panel from the Settings page', missing.length === 0, missing);
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const rm = cs.slice(cs.indexOf('// --- ACCEPT A REMATCH'), cs.indexOf('setInterval(rematchTick, GRIND_POLL_MS);'));
    ok('Accept Rematch: only the opponent\'s glowing offer on lichess, only with the setting AND Autoplay on, re-checked after the pause',
       /const REMATCH_SITES = \{lichess: \(\) => document\.querySelector\('\.follow-up button\.rematch\.glowing'\)\};/.test(rm)
       && (rm.match(/!config\.accept_rematch \|\| !config\.autoplay/g) || []).length === 2
       && /const btn = rematchOffer\(\);\s*if \(!btn\) return;/.test(rm)
       && !/chesscom/.test(rm.slice(rm.indexOf('const REMATCH_SITES'))));
    ok('...the fallback click fires only while the offer still glows (a second click on an accepted rematch would be an offer of ours)',
       /if \(document\.contains\(btn\) && btn\.classList\.contains\('glowing'\)\) try \{ btn\.click\(\); \}/.test(rm));
    ok('...and Grind Mode stands down for an offered rematch', /if \(config\.accept_rematch && rematchOffer\(\)\) \{ grindSeenFollowUp = false; return; \}[^\n]*\n\s*const btn = grindNewGameButton\(\);/.test(cs)
       && /grindCancel\('the opponent offered a rematch'\);/.test(rm));
    ok('...off by default in the panel and on the Settings page',
       /\.\.\.Object\.fromEntries\(\[[^\]]*'accept_rematch'[^\]]*\]\.map\(k => \[k, JSON\.parse\(MephistoConfig\.get\(k\)\) \|\| false\]\)\)/.test(psrc)
       && /registerFormElement\('accept_rematch', 'Accept Rematch:', 'checkbox', false\)/.test(fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8'))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const msrc = fs.readFileSync(ROOT + '/src/offscreen/maia.js', 'utf8');
    ok('Maia / Leela: a game that starts from a position gets its history filled with that position (lc0 fen fill), a normal game does not',
       /if \(fens\[0\]\.split\(' '\)\[0\] !== START\) while \(fens\.length < 8\) \{ fens\.unshift\(fens\[0\]\); reps\.unshift\(false\); \}\s*history = fens\.map\(\(f, i\) => \(\{\.\.\.parseFen\(f\), rep: reps\[i\]\}\)\)\.reverse\(\);/.test(msrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const i = psrc.indexOf('if (response.clocks) last_clocks = {...response.clocks, at: Date.now()};');
    const two = psrc.slice(i, psrc.indexOf('last_clocks = null;', i) + 19);
    const c = vm.createContext({Date: {now: () => c.t}}); c.t = 0;
    vm.runInContext(`var last_clocks = null; function push(response) { ${two} }`, c);
    const seq = (js) => vm.runInContext(js, c);
    seq('push({clocks: {mine: 60}})'); c.t = 1000; seq('push({})'); const brief = seq('!!last_clocks'); c.t = 5000; seq('push({})'); const gone = seq('last_clocks');
    ok('a clock that is gone stops pacing the next game: one clock-less push keeps it, a stale one drops it', brief === true && gone === null, {brief, gone}); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok('the worker remembers which tabs have the panel open, and the page asks at boot and reopens it',
       /if \(msg\.panelState\) \{/.test(bsrc) && /if \(msg\.panelWasOpen\) \{/.test(bsrc)
       && /sendMessage\(\{panelWasOpen: true\}, \(r\) => \{\s*if \(chrome\.runtime\.lastError \|\| !r\?\.open \|\| overlayEl\(PANEL_OVERLAY_ID\)\) return;\s*toggleOverlay\(\);/.test(csrc));
    { // A CLOSED PANEL PRESSES NOTHING. The real ticks with every setting on: only the panel differs.
      const cut = (from, to) => csrc.slice(csrc.indexOf(from), csrc.indexOf(to));
      const c = vm.createContext({self: {MephistoPanel: {isBooted: () => c.panel}}, console: {debug() {}}, document: {contains: () => true}, bgLogAlways() {}, tabActive: () => true,
          chrome: {runtime: {sendMessage: () => c.pressed.push('rematch')}}, setTimeout: (f) => c.timers.push(f), clearTimeout() {},
          // Next is pressed with a trusted click since 3.1.330 PAGEA-4; either way it counts once
          puzzleNextDelayMs: () => 0, puzzleNextButton: () => ({click: () => c.pressed.push('next'), getAttribute: () => '', getBoundingClientRect: () => ({left: 0, top: 0, width: 1, height: 1})}),
          simulateClickSquare: () => { c.pressed.push('next'); return Promise.resolve(); },
          grindNewGameButton: () => ({textContent: 'New'}), grindClick: () => c.pressed.push('grind'), grindCancel() {},
          rematchOffer: () => ({getBoundingClientRect: () => ({left: 0, top: 0, width: 1, height: 1}), classList: {contains: () => false}}),
          clickLandsOn: () => true,   // the offer is on top at its centre: CONTENT2-4 sends the trusted click only then
          GRIND_SITES: {lichess: {box: () => ({})}}});
      vm.runInContext(`var site = 'lichess', config, grindSeenFollowUp, puzzleNextClicked, puzzleNextTimer, grindTimer, rematchTimer, REMATCH_PAUSE_MS = [0, 0], REMATCH_VERIFY_MS = 0, REMATCH_REARM_MS = 0;`
          + cut('function panelRunning() {', 'function schedulePush() {') + cut('function grindTick() {', 'setInterval(grindTick') + cut('function rematchTick() {', 'setInterval(rematchTick'), c);
      const pressedWith = (atStart, atFire) => {
          c.panel = atStart; c.pressed = []; c.timers = [];
          vm.runInContext(`grindSeenFollowUp = false; puzzleNextClicked = puzzleNextTimer = grindTimer = rematchTimer = null;
              config = {grind_mode: true, accept_rematch: false, autoplay: true, grind_delay: 0, puzzle_mode: true, puzzle_auto_next: true};
              maybeAdvancePuzzle(); grindTick(); config.accept_rematch = true; rematchTick(); config.accept_rematch = false;`, c);
          c.panel = atFire;
          const [puzzle, grind, rematch] = c.timers.splice(0);
          puzzle?.(); grind?.();
          vm.runInContext('config.accept_rematch = true;', c);   // on for Grind Mode it would stand aside for the offer
          rematch?.();
          return c.pressed.sort().join();
      };
      ok('with the panel open, Puzzle Next, Grind Mode and Accept Rematch press their buttons', pressedWith(true, true) === 'grind,next,rematch', pressedWith(true, true));
      ok('with the panel closed they press nothing', pressedWith(false, false) === '', pressedWith(false, false));
      ok('a panel closed during the wait calls the press off', pressedWith(true, false) === '', pressedWith(true, false)); }
    ok('closing the panel (toolbar, panic key or popup mode) is recorded, so it stays closed', (csrc.match(/notePanelState\('closed'\)/g) || []).length === 1
       && /function closePanel\(\) \{\s*removeOverlay\(\);\s*notePanelState\('closed'\);/.test(csrc)
       && /if \(overlayEl\(PANEL_OVERLAY_ID\)\) return closePanel\(\);/.test(csrc)
       && /response\.closeOverlay\) return void closePanel\(\);/.test(csrc) && /closePanel: \(\) => closePanel\(\),/.test(csrc));
    ok('the X in the title bar takes the same path: the count above passed while it only removed the panel',
       /querySelector\('\.mephisto-overlay-close'\)\.addEventListener\('click', \(\) => self\.MephistoContent\.closePanel\(\)\);/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ocss = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('options pages: the pinned sidebar keeps its 210px inset at narrow widths', !/@media \(max-width: 992px\) \{\s*header, main, footer \{ padding-left: 0; \}/.test(ocss) && /header, main, footer \{ padding-left: 210px; \}/.test(ocss)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const i = psrc.indexOf("let mated = 'mate' in pvLine;"), blk = psrc.slice(i, psrc.indexOf('if (mated) {', i));
    const c = vm.createContext({}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    const run = (fen, pvLine) => { c.fen = fen; c.pvLine = pvLine; return vm.runInContext(`(() => { const config = {variant: 'chess'}, last_eval = {fen}; ${blk} return mated; })()`, c); };
    ok('a checkmate is a checkmate even when the engine sent no mate score; a stalemate is still a stalemate',
       run('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3', {}) === true && run('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', {}) === false); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({console}); c.self = c; c.window = c; c.globalThis = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const sans = (pgn) => { const g = c.MephistoReviewCore.parsePgn(pgn); const one = Array.isArray(g) ? g[0] : (g.games ? g.games[0] : g); return one.moves.map(m => m.san).join(' '); };
    const z = sans('1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. 0-0 Nf6 5. d3 0-0-0 *');
    const d = sans('[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1. ... e5 2. Nf3 1-0');
    ok('PGN reader: castling written with zeros and "1. ... e5" both load', z === 'e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 O-O-O' && d === 'e5 Nf3', {z, d}); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('Bot Move Delay keeps a value of 0 instead of falling back to the default',
       ['bot_trick_delay'].every(k => new RegExp(k + ": JSON\\.parse\\(MephistoConfig\\.get\\('" + k + "'\\)\\) \\?\\? ").test(psrc))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const themes = eval(psrc.match(/const BOARD_THEMES = (\[[^\]]*\]);/)[1]);
    const at = ah.indexOf('value="brown"'), sel = ah.slice(ah.lastIndexOf('<select', at), ah.indexOf('</select>', at));
    const offered = [...sel.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
    ok('every board theme the Appearance page offers is one the panel applies', offered.length > 5 && offered.every(v => themes.includes(v)), offered.filter(v => !themes.includes(v))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = fs.readFileSync(ROOT + '/src/options/util/FormElement.js', 'utf8').replace('export class', 'class');
    const el = {type: 'number', min: '100', max: '3190', step: '10', value: '', addEventListener() {}, dispatchEvent() {}};
    const c = vm.createContext({console, Event: class {}, document: {getElementById: () => el}});
    vm.runInContext(src + '; var fe = new FormElement("elo", "", "input", 1500);', c);
    const read = (v) => { el.value = v; return vm.runInContext('fe.getValue()', c); };
    ok('a typed number is read inside its field\'s min/max; empty reads as the default; a decimal step keeps decimals',
       read('4190') === '3190' && read('5') === '100' && read('') === '1500' && read('abc') === '1500' && read('1500.6') === '1501' && (el.step = '0.1', read('150.25') === '150.25'),
       [read('4190'), read('5'), read(''), read('1500.6')]); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const i = g.indexOf('    onResetConfigValues() {'), fn = g.slice(i, g.indexOf('\n    }\n', i));
    const missing = ['humanize_top', 'humanize_blunder', 'humanize_cp_second', 'humanize_cp_blunder', 'live_classify_which', 'hotkeys', 'hotkey_macros', 'ui_mode'].filter(k => !fn.includes(`'${k}'`));
    ok('Restore Defaults on General also clears what the page draws by hand: the Humanize mix and thresholds, chips, hotkeys, macros, Panel Style', i > 0 && missing.length === 0, missing); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('Panel Style: the styled dropdown is rebuilt once the stored value has arrived', /sel\.value = ui_mode \|\| 'floating';[\s\S]{0,260}M\.FormSelect\.init\(sel\)/.test(g)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const run = async (file, have) => { const removed = [], set = {}, alerts = [];
        const c = vm.createContext({console, alert: (m) => alerts.push(m), chrome: {storage: {local: {get: async () => have}}},
            MephistoConfig: {set: (k, v) => { set[k] = v; }, remove: (k) => removed.push(k)}});
        c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);   // the registry the refusals are worded from
        vm.runInContext(src + '; class P extends SettingsPage { init() {} pullConfigValues() {} }; var page = new P();', c);
        c.file = {text: async () => JSON.stringify(file)}; await vm.runInContext('page.onImportConfigValues(file)', c);
        return {removed: removed.sort(), set: Object.keys(set).sort(), alerts: alerts.length, text: alerts[0]}; };
    (async () => {
        const a = await run({elo: '1800'}, {elo: '2000', help_mode: 'true', lichess_token: '"t"', session_totals: '{}', timings: [1, 2]});
        const b = await run({elo: 'abc'}, {help_mode: 'true'});
        ok('Import restores: a setting the file does not name goes back to default, records and the token stay; a value that is not JSON refuses the whole file',
           JSON.stringify({...a, text: 0}) === JSON.stringify({removed: ['help_mode'], set: ['elo'], alerts: 1, text: 0}) && b.set.length === 0 && b.removed.length === 0 && b.alerts === 1, {a, b});
        ok('...and the refusal is the coded one, naming the setting (MPH-S03)', /^MPH-S03: .*"elo"/.test(b.text), b.text);
    })(); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // Lines moved into search_again_at_new_width, which re-searches on every engine (audit 3.1.330 ENGINEA-3)
    ok('changing Lines, Threads or Memory in the panel restarts the search so it applies now, stop first',
       /if \(!is_remote\(\) && \(key === 'threads' \|\| key === 'memory'\)\) \{\s*abandon_search\(\);\s*search_same_position\(\);/.test(psrc)
       && /function search_again_at_new_width\(\) \{\s*abandon_search\(\);\s*if \(!is_remote\(\)\) \{ queue_engine_option\('MultiPV', effective_multipv\(\)\); search_same_position\(\); return; \}/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const pf = (name) => declSrc(psrc, name) + '\n';
    const c = vm.createContext({});
    vm.runInContext(`var config = {engine: 'stockfish-19-nnue', elo: 0}; const FULL_STRENGTH_ELO = 3200, ELO_RANGE = {'stockfish-19-nnue': [1320, 3190], 'old': [1350, 2850]}; ${pf('elo_stops')} ${pf('engine_elo')}`, c);
    const at = (engine, elo) => vm.runInContext(`config.engine = '${engine}'; config.elo = ${elo}; engine_elo()`, c);
    ok('the Elo sent to the engine is the stored cap inside that engine\'s own range: 1500 stays 1500, 100 becomes the floor, 3000 on a 2850 engine becomes 2850',
       at('stockfish-19-nnue', 1500) === 1500 && at('stockfish-19-nnue', 100) === 1320 && at('old', 3000) === 2850, [at('stockfish-19-nnue', 1500), at('stockfish-19-nnue', 100), at('old', 3000)]);
    ok('...and it is what every UCI_Elo send uses', !/UCI_Elo(": | value \$\{|: )config\.elo/.test(psrc) && (psrc.match(/engine_elo\(\)/g) || []).length >= 5); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('panel tooltips flip above the control, or are clamped, instead of running off the bottom', /const below = r\.bottom \+ 6;\s*tip\.style\.top = \(\(below \+ h > vh - 4 && r\.top - 6 - h >= 4\) \? r\.top - 6 - h/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const a = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    // the checks live in checkStartPos, shared by the FEN box and a PGN's [FEN] start (audit 3.1.331 ANALYSIS-1)
    const blk = declSrc(a, 'checkStartPos') + '\n';
    const cx = vm.createContext({}); cx.self = cx;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), cx);
    vm.runInContext(`const anVariant = () => 'chess'; const MephistoI18n = {t: (k, d) => d}; ${blk}`, cx);
    const why = (fen) => { try { vm.runInContext(`checkStartPos(new Chess('chess', ${JSON.stringify(fen)}), ${JSON.stringify(fen.split(' ')[0])})`, cx); return ''; } catch (e) { return e.message; } };
    ok('Analysis: an impossible standard position is refused with a reason, a normal one loads',
       why('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === '' && /king/.test(why('8/8/8/8/8/8/8/8 w - - 0 1'))
       && /pawn/.test(why('P3k3/8/8/8/8/8/8/4K3 w - - 0 1')) && /too many/.test(why('qqqqkqqq/qqqqqqqq/qq6/8/8/8/8/4K3 w - - 0 1'))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('a hotkey that already belongs to another action or macro is refused, and leaving the page ends a capture',
       /if \(owner && owner !== capturing\) \{\s*say\(/.test(g) && /addEventListener\?\.\('hashchange', \(\) => \{ capturing = null; \}\);/.test(g)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('Help Mode arrows are redrawn when the board moves, resizes or flips', /const key = JSON\.stringify\(\[arrows, region \|\| null, where\]\);/.test(csrc) && /where = \[Math\.round\(r\.left\), Math\.round\(r\.top\), Math\.round\(r\.width\), getOrientation\(\)\];/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ocss = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8'), pcss = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    ok('keyboard focus is drawn on the options pages and the panel controls that had none',
       /main input:focus-visible,[\s\S]{0,200}outline: 2px solid var\(--mp-on\) !important;/.test(ocss) && /#quick-settings \.qs-tab:focus-visible,/.test(pcss)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('an Appearance change (pieces, board, coordinates, theme) rebuilds an open panel', /if \(\['pieces', 'board', 'coordinates', 'theme'\]\.some\(k => k in changes[\s\S]{0,90}\{\s*return panel_reload\(\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const r = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    ok('Game Review: starting a run takes the previous game\'s report off the screen', /async function onRun\(all = false\) \{[\s\S]{0,1500}?\['rv-report', 'rv-indicators',[^\]]*\]\) \$\(id\)\?\.classList\.add\('hidden'\);[\s\S]{0,1000}?if \(is4pcGame/.test(r)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const fn = declSrc(psrc, 'on_remote_error') + '\n';
    // the real registry and the panel's real err_* helpers, so the line shown is the coded one
    const helpers = ['err_line', 'err_code_line', 'err_fail'].map(n => declSrc(psrc, n)).join('\n');
    const run = (err, native) => { const c = vm.createContext({console: {error() {}, warn() {}}, TypeError, String, Object, Error, RegExp}); c.self = c; c.err = err;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(`var shown; function update_best_move(t) { shown = t; } function toggle_calculating() {} function uses_native() { return ${native}; } function uses_cloud() { return false; } function i18n(k, d) { return d; } ${helpers} ${fn}; on_remote_error(err)`, c); return c.shown; };
    ok('a Remote Engine that is not running says so, coded; any other error is shown as it is',
       /^MPH-E02: .*localhost:9090/.test(run(new TypeError('Failed to fetch'), false)) && run(new Error('boom'), false) === 'boom' && run(new TypeError('x'), true) === 'x'); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const lum = (h) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    const bad = [];
    for (const f of ['/src/popup/popup.css', '/src/options/options.css']) { const css = fs.readFileSync(ROOT + f, 'utf8');
        const mutes = [...css.matchAll(/--mp-mute:\s*(#[0-9a-f]{6})/g)].map(m => m[1]);
        // the first two are the theme roots; a later one is a local override on another background (QS-MUTE checks those)
        if (mutes.length < 2 || ratio(mutes[0], '#ffffff') < 4.5 || ratio(mutes[1], '#16171b') < 4.5) bad.push(f + ' ' + mutes.join(',')); }
    ok('the muted text colour meets 4.5:1 on its background in both themes, in the panel and on the options pages', bad.length === 0, bad); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const rh = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8'), rc = fs.readFileSync(ROOT + '/src/options/pages/review/review.css', 'utf8');
    ok('Game Review: the study URL field is styled like its neighbours and "Review with" is as wide as its text',
       /id="rv_li_study" class="rv-input rv-study-url browser-default"/.test(rh) && /#rv_mode \{ width: 290px; max-width: none; \}/.test(rc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('the two title-bar hotkey hints are one size', /s\.style\.cssText = HOTKEY_HINT_CSS;/.test(psrc) && /const hk = hint_in\(el, 'mephisto-bar-hk'\);[\s\S]{0,260}hk\.style\.fontSize = '10\.5px';/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales/', bad = [];
    for (const f of fs.readdirSync(dir)) { const j = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        for (const k of ['set.pieces', 'set.board', 'set.coordinates', 'set.theme']) if (/[:：]\s*$/.test(j[k] || '')) bad.push(f + ' ' + k); }
    ok('Appearance labels carry no trailing colon in any language, like every other label', bad.length === 0, bad); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ocss = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('Settings: the Local Tablebases label keeps its width and its controls wrap', /\.set-row:has\(#tb_choose\) > \.set-lbl \{ flex: 1 0 170px; \}/.test(ocss)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const i = psrc.indexOf('function set_move_countdown('), head = psrc.slice(i, psrc.indexOf('clearInterval(eta_timer);', i));
    const c = vm.createContext({});
    vm.runInContext(`var eta_target, eta_source, eta_category; function fresh_timing() { return {move_time: 400, move_variance: 400}; } ${head} }`, c);
    vm.runInContext('set_move_countdown(10000, "Clock Mode")', c);
    ok('the move countdown runs to when the move lands: the click time plus the average cursor travel (400 + 400/2 ms)', c.eta_target === 10600, c.eta_target); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const c = vm.createContext({console}); c.self = c; c.window = c; c.globalThis = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c); vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const res = (pgn) => { const g = c.MephistoReviewCore.parsePgn(pgn); return (Array.isArray(g) ? g[0] : g).result; };
    ok('a PGN with no tags keeps the result written after its moves; a Result tag still wins', res('1. e4 e5 2. Nf3 1-0') === '1-0' && res('[Result "0-1"]\n\n1. e4 e5 1-0') === '0-1' && res('1. e4 e5') === '*',
       [res('1. e4 e5 2. Nf3 1-0'), res('1. e4 e5')]); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('a standard-only engine never keeps a variant: at boot, and when it is selected',
       /if \(NO_CHESS960_ENGINES\.includes\(config\.engine\) && config\.variant !== 'chess'\) \{\s*config\.variant = 'chess';/.test(psrc)
       && (/NO_CHESS960_ENGINES\.includes\(eng\)\) save\('variant', 'chess'\);/.test(psrc) || /const keeps960 = !FAIRY_ENGINES\.includes\(eng\) && !NO_CHESS960_ENGINES\.includes\(eng\);/.test(psrc))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const osrc = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    ok('an open panel keeps its engine lease between moves',
       /setInterval\(\(\) => \{\s*if \(!PANEL_BOOTED\) return;\s*try \{ chrome\.runtime\.sendMessage\(\{toOffscreen: true, clientId: ENGINE_CLIENT, cmd: 'ping'\}\)/.test(psrc));
    // lines queued while the engine loads are the panel's own stops and gos: an init must NOT drop them,
    // or the bestmoves the panel is waiting to discard never come and it discards the real one instead
    ok('...and a client init keeps the lines queued for it', !/sticky\[clientId\] = \{\};[\s\S]{0,420}delete pending\[clientId\];\s*initEngine\(clientId/.test(osrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('the header turn switch follows every position, including one from the FEN box', /update_turn_badge\(fen\);\s*console\.log\("on_new_pos", fen, startFen, moves\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('a click on the panel title bar is not a drag: it neither moves nor undocks the panel', /if \(!dragMoved\) return;\s*\/\/ dragging a docked panel undocks it/.test(csrc) && /dragMoved = true;\s*wrap\.style\.left/.test(csrc));
    ok('a page restored from the back/forward cache rebuilds its panel', /addEventListener\('pageshow', \(e\) => \{\s*if \(!e\.persisted \|\| !overlayEl\(PANEL_OVERLAY_ID\)\) return;\s*removeOverlay\(\);\s*toggleOverlay\(\);/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('Maia-2 premove: the second client is initialised with the two ratings and rebuilt when either changes',
       /maiaLevel: level,\s*elos: \[config\.maia2_self_elo, config\.maia2_oppo_elo\]\}\); \} catch \(e\) \{ maia2 = null; return; \}/.test(psrc)
       && /\(config\.engine === 'maia2'\) \? `\$\{config\.maia2_self_elo\}\/\$\{config\.maia2_oppo_elo\}` : config\.maia_level/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // Human Reply and the Safety Net on their one shared client, executed: each gets the answer to ITS position
    const cut = (from, to) => { const a = psrc.indexOf(from); return psrc.slice(a, psrc.indexOf(to, a)); };
    const code = cut('let human_serial = Promise.resolve();', '// asked from the same branch that arms the threat arrow') + cut('async function safety_human_ask(fen) {', '// asked whenever the net is watching our turn');
    const c = vm.createContext({setTimeout, clearTimeout, Promise, Number});
    vm.runInContext(`var listeners = [], lastPos = '', threat_human_id = 'hr', threat_human_cache = new Map(), safety_human_cache = new Map();
        async function ensure_threat_human() {}
        const moveFor = {A: 'a2a3', B: 'b2b3'};
        const chrome = {runtime: {onMessage: {addListener: (f) => listeners.push(f), removeListener: (f) => { listeners = listeners.filter(x => x !== f); }},
            sendMessage: (m) => { if (m.line.startsWith('position fen ')) lastPos = m.line.slice(13);
                else { const pos = lastPos; setTimeout(() => { for (const l of [\`info depth 1 multipv 1 score cp 0 maiaprob 5000 pv \${moveFor[pos]}\`, \`bestmove \${moveFor[pos]}\`]) for (const f of [...listeners]) f({fromOffscreen: true, clientId: 'hr', kind: 'line', line: l}); }, 5); } }}};
        ${code}`, c);
    vm.runInContext('var got; Promise.all([threat_human_ask("A"), safety_human_ask("B")]).then(r => { got = r; })', c);
    // polled, not read once at 120 ms: the replies ride 5 ms timers that only start once the rest of the
    // suite's synchronous code is done, so a fixed wait failed whenever that took longer (a loaded box).
    // The 10 s deadline starts at the first poll for the same reason: from here it also spent the rest
    // of the shard's synchronous run, which took over 10 s at load 38 on 18 cores.
    let t0 = null;
    const check = () => { const g = c.got; if (t0 === null) t0 = Date.now();
        if (!g && Date.now() - t0 < 10000) { setTimeout(check, 20); return; }
        ok('Human Reply and the Safety Net each get the answer to their own position on the shared client',
           !!g && g[0] && g[0].uci === 'a2a3' && g[1].length === 1 && g[1][0].uci === 'b2b3', g); };
    setTimeout(check, 120); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const src = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const i = src.indexOf('    once(pred, timeoutMs, alive = null) {'), fn = src.slice(i, src.indexOf('\n    }\n', i) + 6).replace('    once(', 'function once(');
    let now = 0; const timers = []; const c = vm.createContext({Number, Promise, Math, Error,
        setTimeout: (f, ms) => { const t = {f, at: now + ms, on: true}; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.on = false; }});
    vm.runInContext(`var self = {waiters: new Set(), listeners: []}; ${fn}; var out = 'pending';
        once.call(self, m => m.kind === 'ready', 120000, m => /mephisto-download/.test(m.line || '')).then(() => { out = 'ready'; }, (e) => { out = e.message; });`, c);
    const tick = (to) => { now = to; for (const t of timers) if (t.on && t.at <= now) { t.on = false; t.f(); } };
    const say = (m) => { for (const f of c.self.listeners.slice()) f(m); };
    tick(100000); say({kind: 'line', line: 'info string mephisto-download nn.nnue 1 2'}); tick(200000); say({kind: 'line', line: 'info string mephisto-download nn.nnue 2 2'}); tick(250000); say({kind: 'ready'});
    setTimeout(() => ok('an options-page engine load times out on 120 s of silence, not 120 s of downloading', c.out === 'ready', c.out), 20);
    ok('a failed Human Reply load is forgotten so the next ask retries, and its timeout is reset by download progress',
       /mine\.catch\(\(\) => \{ if \(threat_human_ready === mine\) \{ threat_human_ready = null; threat_human_elo_loaded = null; \} \}\);/.test(psrc)
       && /mephisto-download\/\.test\(m\.line \|\| ''\)\) \{ clearTimeout\(timer\); timer = arm\(\); \}/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const u = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    ok('Install finishes an interrupted update from its staged copy instead of starting over (which replaced the good backup)',
       /const marker = staged && await readFileAt\(staged, STAGED_MARKER\);\s*if \(marker && !\(await stagingStale\(dir, staged, marker\)\)\) return finishStaged\(onStatus\);\s*if \(marker\) await removeEntry\(dir, STAGING\);\s*const installed = await verifyFolder\(dir\);/.test(u)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('Settings: the Engine dropdown is an ordinary row under an ordinary heading, in the wide column',
       /<h3 data-i18n="panel\.engine" class="set-h">Engine<\/h3>/.test(gh) && /<div class="set-ctl">\s*<select name="engine" id="engine_select">/.test(gh) && /<div class="col s12 m9 xl9">/.test(gh)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('the click path is warmed on the first position of a panel with Autoplay on, once', /if \(!clicker_warmed && config\.autoplay && !config\.help_mode && !config\.manual_mode && !config\.python_autoplay_backend\) \{\s*clicker_warmed = true;\s*try \{ chrome\.runtime\.sendMessage\(\{cdpWarm: true\}/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ocss = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('the styled dropdowns on Settings show their arrow (in front of the filled box, and click-through)', /\.set-ctl \.select-wrapper \.caret \{ fill: var\(--mp-mute\); right: 8px; z-index: 1; pointer-events: none; \}/.test(ocss)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const ocss = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('Analysis number fields use the same monospace figures as the other stepper fields', /\.an-f input\[type=number\] \{ font-family: ui-monospace, Menlo, monospace !important; \}/.test(ocss)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales/', bad = [];
    const same = {'set.multiple_lines': 'panel.multi_lines', 'an.lines': 'panel.multi_lines', 'rv.lines': 'panel.multi_lines',
        'set.opening_explorer': 'panel.explorer', 'set.play_book_moves': 'panel.book_moves', 'set.endgame_tablebase': 'panel.tablebase'};
    for (const f of fs.readdirSync(dir)) { const j = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        for (const k in same) if (j[k] !== j[same[k]]) bad.push(f + ' ' + k);
        for (const k of ['an.hash']) if (j[k] !== j['panel.memory'] + ' (MB)') bad.push(f + ' ' + k); }
    ok('the same setting has the same name in the panel, on Settings, on Analysis and in Game Review, in every language', bad.length === 0, bad.slice(0, 6)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the two cached helpers, executed against the real chess.js: same answers as uncached, and computed once
    const fn = (name) => declSrc(psrc, name) + '\n';
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8') + ';' + fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(`var config = {variant: 'chess'}, made = 0; const RealChess = Chess; Chess = function (...a) { made++; return new RealChess(...a); };
        const REASON_PIECE_CP = {p: 100, n: 320, b: 330, r: 500, q: 900, k: 0}, REASON_FORK_MIN = 320; const chess_memo = new LRU(512);
        ${fn('chess_memoized')} ${fn('pv_moves')} ${fn('biggest_hanging')} ${fn('biggest_hanging_now')} ${fn('forced_chain')} ${fn('forced_chain_now')}`, c);
    const cases = [['r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3', 'b'], ['rnb1kbnr/pppp1ppp/8/4p1q1/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', 'b'], ['8/8/8/4k3/8/8/4P3/4K3 w - - 0 1', 'w']];
    const same = cases.every(([fen, col]) => JSON.stringify(vm.runInContext(`biggest_hanging(${JSON.stringify(fen)}, '${col}')`, c)) === JSON.stringify(vm.runInContext(`biggest_hanging_now(${JSON.stringify(fen)}, '${col}')`, c)));
    const fcFen = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', pv = 'a1a8 g8h7';
    const sameFc = JSON.stringify(vm.runInContext(`forced_chain(${JSON.stringify(fcFen)}, '${pv}', 3)`, c)) === JSON.stringify(vm.runInContext(`forced_chain_now(${JSON.stringify(fcFen)}, '${pv}', 3)`, c));
    const cost = vm.runInContext(`made = 0; for (let i = 0; i < 50; i++) { biggest_hanging(${JSON.stringify(cases[0][0])}, 'b'); biggest_hanging(${JSON.stringify(cases[2][0])}, 'w'); forced_chain(${JSON.stringify(fcFen)}, '${pv}', 3); } made`, c);
    ok('the hanging-piece and forced-line helpers give the same answers cached as uncached, and 150 repeat calls build no board at all', same && sameFc && cost === 0, {same, sameFc, cost}); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the once-per-frame painter, executed on a fake clock: a burst paints once, a bestmove flushes first, a new position drops the stale paint
    const code = ['LINE_PAINT_MS', 'line_paint_timer', 'schedule_line_paint', 'flush_line_paint'].map(n => declSrc(psrc, n)).join('\n');
    const timers = []; const c = vm.createContext({setTimeout: (f) => { const t = {f, on: true}; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.on = false; }});
    vm.runInContext(`var last_eval = {fen: 'A', lines: []}, paints = 0; function paint_lines() { paints++; } ${code}`, c);
    const fire = () => { for (const t of timers.splice(0)) if (t.on) { t.on = false; t.f(); } };
    const run = (js) => vm.runInContext(js, c);
    run('for (let i = 0; i < 245; i++) schedule_line_paint()'); const during = run('paints'); fire(); const burst = run('paints');
    run('schedule_line_paint(); flush_line_paint()'); const flushed = run('paints'); fire(); const noDouble = run('paints');
    run('schedule_line_paint(); last_eval.fen = "B"'); fire(); const stale = run('paints');
    ok('245 engine lines in one frame paint once; a bestmove paints what is pending first and only once; a paint for a position that is gone is dropped',
       during === 0 && burst === 1 && flushed === 2 && noDouble === 2 && stale === 2, {during, burst, flushed, noDouble, stale});
    ok('...and the bestmove branch flushes before deciding the move', /flush_line_paint\(\);[^\n]*\n\s*on_engine_best_move\(best, threat, true\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const man = JSON.parse(fs.readFileSync(ROOT + '/manifest.json', 'utf8'));
    const pages = ['about/about.html', 'getting-started/getting-started.html'].map(p => fs.readFileSync(ROOT + '/src/options/pages/' + p, 'utf8')).join('');
    ok('the extension\'s own links (toolbar menu, About, Getting Started) open this repository, not the one it was forked from',
       man.homepage_url === 'https://github.com/IchNukeDichWeg/Mephisto' && !/github\.com\/AlexPetrusca/.test(pages)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // Racing Kings as Black: lichess keeps that board White-side up, so our colour comes from the player's own (bottom) clock
    const a = csrc.indexOf('const CC_GAME_PATH ='), pc = csrc.slice(a, csrc.indexOf('function getOrientation()', a));
    const read = (site, cls) => { const c = vm.createContext({site, location: {pathname: '/analysis'}, isChesscomVariants: () => false, getMoveRecords: () => [], document: {querySelector: (q) => q === '.rclock-bottom' && cls ? {classList: {contains: (x) => cls.split(' ').includes(x)}} : null}}); vm.runInContext(pc, c); return vm.runInContext('playerColor()', c); };
    ok('the player colour is read off lichess\'s bottom clock, and is null off lichess or without a clock',
       read('lichess', 'rclock rclock-bottom rclock-black') === 'black' && read('lichess', 'rclock rclock-bottom rclock-white') === 'white' && read('lichess', null) === null && read('chesscom', 'rclock-black') === null);
    const b = psrc.indexOf('let page_side = null;'), os = psrc.slice(b, psrc.indexOf('\n}\n', b) + 3);
    const c = vm.createContext({}); vm.runInContext(`var setup_fen = null, turn = 'w', board = {orientation: () => 'white'}; ${os}`, c);
    const side = (ps, sf) => vm.runInContext(`page_side = ${JSON.stringify(ps)}; setup_fen = ${JSON.stringify(sf)}; our_side()`, c);
    ok('our_side() takes the page\'s colour over a board that is never turned round, falls back to the orientation, and a held position still answers for the side to move',
       side('black', null) === 'black' && side(null, null) === 'white' && side('black', 'x') === 'white');
    ok('...and every scrape the panel reads carries it', (csrc.match(/sendToPanel\(\{ dom: res, orient[^\n]*mine: playerColor\(\)/g) || []).length === 3 && /page_side = \(response\.mine === 'white'/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // a blunder into a mate in one is graded even though the engine reached the mate at depth 245 in one frame
    const fnSrc = (declSrc(psrc, 'classify_history') + '\n');
    const c = vm.createContext({console: {log() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8') + ';' + fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(`var config = {variant: 'chess'}, premove_tracker = {startFen: '', moves: 'f2f3 e7e5 g2g4'}, move_class_key = '', move_classes = [], last_logged_class = [];
        const CLASSIFY_MIN_DEPTH = 10, CLASSIFY_DEPTH_SLACK = 4, TB_OVERRIDABLE = new Set(); function tb_held_the_result() { return false; } function ensure_classifier() {}
        var eval_seen = [true, true, true, true], eval_history = [0.52, 0.42, 0.44, 0.0];
        // each ply's facts carry the position they were taken in: classify_history ignores facts from another position (audit 3.1.335 POPUP4-1)
        const FB = new Chess(), FENS = [FB.fen()]; for (const u of ['f2f3', 'e7e5', 'g2g4']) { FB.move({from: u.slice(0, 2), to: u.slice(2, 4)}); FENS.push(FB.fen()); }
        var ply_facts = [{fen: FENS[0], lines: [{move: 'e2e4', score: 30}], depth: 25, ref: {frac: 0.52, depth: 25}},
                         {fen: FENS[1], lines: [{move: 'e7e5', score: -70}], depth: 25, ref: {frac: 0.42, depth: 25}},
                         {fen: FENS[2], lines: [{move: 'b1c3', score: -60}], depth: 26, ref: {frac: 0.44, depth: 26}},
                         {fen: FENS[3], lines: [{move: 'd8h4', score: -100000, mate: -1}], depth: 245, ref: {frac: 0.0, depth: 245}}];
        ${fnSrc}`, c);
    const cls = vm.runInContext('classify_history()', c);
    ok('2.g4?? into Qh4# is graded a blunder although the mate came in at depth 245 against 26 the ply before', cls[2] === 'blunder', cls);
    vm.runInContext("move_class_key = ''; ply_facts[3] = {fen: FENS[3], lines: [{move: 'd8h4', score: -900}], depth: 245, ref: {frac: 0.0, depth: 245}};", c);
    ok('...while two ordinary readings that far apart in depth stay ungraded, as before', vm.runInContext('classify_history()', c)[2] === null); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // a set-up start keeps the PAGE's castling rights instead of every right the board could back (F7)
    const d0 = csrc.indexOf('const DEFAULT_POSITION ='), dEnd = csrc.indexOf(';', d0) + 1, f0 = csrc.indexOf('function fenToPuzString(fen)');
    const cc = vm.createContext({}); vm.runInContext(csrc.slice(d0, dEnd) + '\n' + (declSrc(csrc, 'fenToPuzString') + '\n'), cc);
    const puz = (fen) => vm.runInContext(`fenToPuzString(${JSON.stringify(fen)})`, cc);
    ok('the page\'s castling field rides along with a set-up start, and the standard start keeps its plain form',
       puz('4k3/8/8/8/8/8/8/R3K3 w - - 0 1').endsWith('cr--*****') && puz('r3k3/8/8/8/8/8/8/R3K3 w Qq - 0 1').endsWith('cr-Qq*****')
       && puz('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === vm.runInContext('DEFAULT_POSITION', cc));
    const c = vm.createContext({console}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    const src_apply_page_rights = declsOf(psrc, ['apply_page_rights', 'apply_page_counters', 'apply_castling_rights']) + '\n';
    vm.runInContext("var config = {variant: 'chess'};" + src_apply_page_rights, c);
    const pr = (fen, rights) => vm.runInContext(`apply_page_rights(apply_castling_rights(${JSON.stringify(fen)}), ${JSON.stringify(rights)})`, c);
    ok('...and the panel narrows the board\'s guess to it: "R3K3 w - -" stays without Q, "Qq" keeps only what the page lists, no token keeps the guess',
       pr('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', '-').split(' ')[2] === '-' && pr('r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1', 'Qq').split(' ')[2] === 'Qq'
       && pr('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', null).split(' ')[2] === 'Q', [pr('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', '-'), pr('r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1', 'Qq')]);
    ok('...the piece parse reads the cr- token', /if \(token\.startsWith\('cr-'\)\) \{ pageRights = token\.slice\(3\); continue; \}/.test(psrc) && /apply_page_rights\(apply_castling_rights\(chess\.fen\(\)\), pageRights\)/.test(psrc));
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // a tablebase answer with no distance is not "DTZ 0" (F8)
    const src_TB_FLIP = declsOf(psrc, ['TB_FLIP', 'tablebase_category_for_us', 'tablebase_label']) + '\n';
    const tc = vm.createContext({}); vm.runInContext(`var tablebase_data = null, last_eval = {fen: 'F w - - 0 1'}; function our_side() { return 'white'; } function i18n(k, d, v) { return String(d).replace(/\\{(\\w+)\\}/g, (m, x) => v && x in v ? v[x] : m); } ${src_TB_FLIP}`, tc);
    const lab = (o) => vm.runInContext(`tablebase_data = Object.assign({fen: 'F w - - 0 1'}, ${JSON.stringify(o)}); tablebase_label()`, tc);
    ok('a tablebase answer with no distance reads "winning" / "losing", never "DTZ 0"; a real DTZ still shows',
       lab({category: 'win', dtz: null, dtm: null}) === 'Tablebase: winning' && lab({category: 'loss', dtz: null}) === 'Tablebase: losing'
       && lab({category: 'win', dtz: 13}) === 'Tablebase: winning, DTZ 13' && lab({category: 'cursed-win', dtz: null}) === 'Tablebase: winning (50-move drawn)',
       [lab({category: 'win', dtz: null}), lab({category: 'cursed-win', dtz: null})]);
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    ok('...in all 14 languages', fs.readdirSync(ROOT + '/src/i18n/locales').every(f => { const d = loc(f.replace('.json', '')); return ['panel.tb.win', 'panel.tb.loss', 'panel.tb.cursed_nodtz'].every(k => typeof d[k] === 'string' && !/DTZ|\{n\}/.test(d[k])); })); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('Session Stats times a move from the start of our turn, plus the delay still to come, not the configured think alone',
       /our_turn_at = Date\.now\(\);\s*\/\/ THEIR CLOCK IS FROZEN/.test(psrc) && /const searched = our_turn_at \? Math\.max\(0, Date\.now\(\) - our_turn_at\) : 0;[\s\S]{0,400}?session_note_move\(Number\.isFinite\(delay\) \? searched \+ delay : \(searched \|\| delay\)\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // PV walk: two steps forward from the page's own position, then back twice, must land on the position it started from
    const a = psrc.indexOf('let panel_line = [];'), code = psrc.slice(a, psrc.indexOf('\n}\n', psrc.indexOf('function pv_walk_forward()')) + 3);
    const c = vm.createContext({console}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    const START = 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 8';
    vm.runInContext(`var config = {variant: 'chess'}, setup_fen = null, turn = 'w', prev_ply_count = 0, shown = [];
        var last_eval = {fen: ${JSON.stringify(START)}, lines: [{pv: 'd4c5'}]};
        var PANEL_ROOT = {getElementById: () => null}; var board = {position() {}};
        function i18n(k, d) { return d; } function setup_fen_msg() {} function abandon_search() {} function update_turn_badge() {} function render_panel_line() {}
        function stash_setup_state() {} function snap_follow_stop() {}
        function pv_moves(pv) { return String(pv || '').split(' ').filter(Boolean); }
        function on_new_pos(fen) { shown.push(fen); last_eval = {fen, lines: [{pv: fen.includes(' b ') ? 'e7c5' : 'b2b4'}]}; }
        ${code}`, c);
    const r = vm.runInContext(`pv_walk_forward(); pv_walk_forward(); const b1 = pv_walk_back(); const b2 = pv_walk_back(); const b3 = pv_walk_back();
        JSON.stringify({b1, b2, b3, at: setup_fen, idx: panel_line_idx})`, c);
    const got = JSON.parse(r);
    ok('the PV walk steps back to the position it started from on the page, and a further step back is left to the site',
       got.b1 && got.b2 && got.b3 === false && got.idx === -1 && got.at === START, got); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // a set-up position keeps the page's move counters (F4)
    const d0 = csrc.indexOf('const DEFAULT_POSITION ='), dEnd = csrc.indexOf(';', d0) + 1, f0 = csrc.indexOf('function fenToPuzString(fen)');
    const cc = vm.createContext({}); vm.runInContext(csrc.slice(d0, dEnd) + '\n' + (declSrc(csrc, 'fenToPuzString') + '\n'), cc);
    const puz = (fen) => vm.runInContext(`fenToPuzString(${JSON.stringify(fen)})`, cc);
    ok('the page\'s move counters ride along with a set-up start; "0 1" and the standard start add nothing',
       puz('r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2PBPN2/PP1N1PPP/R1BQ1RK1 w - - 0 8').endsWith('mc-0-8*****')
       && !puz('4k3/8/8/8/8/8/8/R3K3 w - - 0 1').includes('mc-') && !puz('4k3/8/8/8/8/8/8/R3K3 w -').includes('mc-')
       && puz('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') === vm.runInContext('DEFAULT_POSITION', cc));
    const apply_page_counters_src = declSrc(psrc, 'apply_page_counters') + '\n';
    const c = vm.createContext({}); vm.runInContext(apply_page_counters_src, c);
    const pc = (fen, mc) => vm.runInContext(`apply_page_counters(${JSON.stringify(fen)}, ${JSON.stringify(mc)})`, c);
    ok('...and the panel writes them back: "0 8" restored, ep square forces halfmove 0, no token or junk leaves the FEN alone',
       pc('8/8/8/4k3/8/8/8/4K2R w - - 0 1', ['12', '40']) === '8/8/8/4k3/8/8/8/4K2R w - - 12 40'
       && pc('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', ['5', '30']) === '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 30'
       && pc('8/8/8/4k3/8/8/8/4K2R w - - 0 1', null) === '8/8/8/4k3/8/8/8/4K2R w - - 0 1' && pc('8/8/8/4k3/8/8/8/4K2R w - - 0 1', ['x', '0']) === '8/8/8/4k3/8/8/8/4K2R w - - 0 1');
    ok('...the piece parse reads the mc- token last, after the ep square', /if \(token\.startsWith\('mc-'\)\) \{ pageCounters = token\.slice\(3\)\.split\('-'\); continue; \}/.test(psrc)
       && /apply_page_counters\(apply_ep_square\(apply_page_rights\(apply_castling_rights\(chess\.fen\(\)\), pageRights\), lastMove\), pageCounters\)/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the 4PC engine follow switches OUTSIDE the caller's stack, once (F6)
    const src_fourpc_prev_engine = declsOf(psrc, ['fourpc_prev_engine', 'fourpc_follow_off', 'fourpc_switch_pending', 'FOURPC_FOLLOW_STORED', 'fourpc_follow_load', 'fourpc_follow_save', 'sync_fourpc_engine_to_page']) + '\n';
    const timers = [], c = vm.createContext({console: {log() {}}, Event: class {}, setTimeout: (f) => timers.push(f)});
    vm.runInContext(`var IS_CONTENT_SCRIPT = true, FOURPC_ENGINES = ['tetrarch-native'], FOURPC_FALLBACK_ENGINE = 'stockfish-18-nnue', config = {engine: 'tetrarch-native'}, fired = 0;
        function is_fourpc_engine() { return FOURPC_ENGINES.includes(config.engine); }
        var sel = {value: 'tetrarch-native', dispatchEvent() { fired++; config.engine = sel.value; }};
        var PANEL_ROOT = {getElementById: () => sel}; ${src_fourpc_prev_engine}`, c);
    vm.runInContext('sync_fourpc_engine_to_page(false); sync_fourpc_engine_to_page(false);', c);
    const sync = vm.runInContext('fired', c), queued = timers.length; timers.forEach(f => f());
    ok('leaving 4-player chess switches the engine after the caller returns, and two polls queue one switch',
       sync === 0 && queued === 1 && vm.runInContext('fired', c) === 1 && vm.runInContext('config.engine', c) === 'stockfish-18-nnue', {sync, queued, fired: vm.runInContext('fired', c)}); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // a finished position is never sent to a cloud engine (F5: chess-api.com errors on it)
    const a = psrc.indexOf('    if (uses_cloud()) {', psrc.indexOf('async function request_remote_analysis(')), seg = psrc.slice(a, psrc.indexOf('cloudAnalyse', a));
    ok('the cloud path answers a position with no legal move itself, as bestmove (none), before asking the provider',
       /if \(!new Chess\(config\.variant, target\)\.moves\(\)\.length\) return \{bestmove: '\(none\)', threat: '\(none\)', lines: \[\]\};/.test(seg)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // an engine that is not installed / not started is a warning, a real failure stays an error (F5)
    const on_remote_error_src = declSrc(psrc, 'on_remote_error') + '\n';
    const log = [], c = vm.createContext({TypeError, String, console: {warn: (...x) => log.push('warn ' + x.join(' ')), error: (...x) => log.push('error ' + x.join(' '))}});
    vm.runInContext(`var native = false; function uses_native() { return native; } function uses_cloud() { return false; }
        function i18n(k, d) { return d; } function err_line(code) { return code; } function err_code_line() { return null; }
        function update_best_move() {} function toggle_calculating() {} ${on_remote_error_src}`, c);
    vm.runInContext(`on_remote_error(new TypeError('Failed to fetch')); native = true;
        on_remote_error(new Error('Stockfish 19 (native) native host unavailable (Specified native messaging host not found.)'));
        on_remote_error(new Error('Native engine: engine process died'));
        on_remote_error(Object.assign(new Error('MPH-E01: x'), {code: 'MPH-E01'}));`, c);
    ok('a Remote Engine nobody started and an uninstalled native host (also when it arrives as MPH-E01) log warnings; a native engine that died logs an error',
       log.length === 4 && log[0].startsWith('warn') && log[1].startsWith('warn') && log[2].startsWith('error') && log[3].startsWith('warn'), log); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // nothing is searched on the old rules while a detected variant waits for its reload, and the reopen clears the hold
    const init = psrc.slice(psrc.indexOf('async function initPanel('), psrc.indexOf('await MephistoConfig.init();'));
    const onp = psrc.slice(psrc.indexOf('function on_new_pos('), psrc.indexOf('if (puzzle_db_enabled() && !puzzle_have', psrc.indexOf('function on_new_pos(')));
    ok('a detected variant holds the search until the panel reopens on the right engine, and the reopen releases it',
       /variant_switch_pending = true;\s*abandon_search\(\);\s*setTimeout\(\(\) => apply_detected_variant\(v\), 500\);/.test(psrc)
       && /if \(variant_switch_pending\) \{ abandon_search\(\); return; \}/.test(onp) && /variant_switch_pending = false;/.test(init)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // no search is sent into a WASM engine that is still loading; initialize_engine drives it after the preamble
    const init = psrc.slice(psrc.indexOf('async function initialize_engine('), psrc.indexOf('engine_ready = true;', psrc.indexOf('async function initialize_engine(')));
    ok('a position that arrives while the WASM engine loads is held, not searched, and the init drives it after ucinewgame/isready',
       /\} else if \(wasm_engine_loading\) \{[\s\S]{0,600}?wasm_search_held = true;\s*\} else \{/.test(psrc)
       && /wasm_engine_loading = true;\s*try \{ await ensure_offscreen_engine\(config\.engine\); \}\s*catch \(e\) \{ wasm_search_held = false; throw e; \}\s*finally \{ wasm_engine_loading = false; \}/.test(init)
       && /send_engine_uci\('isready'\);[\s\S]*const held = wasm_search_held;\s*wasm_search_held = false;\s*if \(\(search_was_live \|\| held\) && last_eval\.fen\)/.test(init)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // crazyhouse drops: the panel passes a legal drop on our turn, the page carries it from the pocket
    const premove_reply_playable_src = declSrc(psrc, 'premove_reply_playable') + '\n';
    const c = vm.createContext({console}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(`var config = {variant: 'crazyhouse'}, side = 'white'; function our_side() { return side; } ${premove_reply_playable_src}`, c);
    const pl = (fen, uci, variant = 'crazyhouse', side = 'white') => vm.runInContext(`config.variant = ${JSON.stringify(variant)}; side = ${JSON.stringify(side)}; premove_reply_playable(${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, c);
    const W = 'rnbqkb1r/ppppppp1/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 3', B = W.replace(' w ', ' b ');
    const got = [pl(W, 'N@d5'), pl(B, 'N@d4', 'crazyhouse', 'black'), pl(W, 'N@e2'), pl(W, 'P@h8'), pl(W, 'P@d1'), pl(B, 'N@d5'), pl(W, 'N@d5', 'chess')];
    ok('a drop is playable on our turn onto an empty square; never onto a piece, a pawn to the back rank, a premove, or outside crazyhouse',
       JSON.stringify(got) === JSON.stringify([true, true, false, false, false, false, false]), got);
    const src_DROP_RE = declsOf(csrc, ['DROP_RE', 'POCKET_ROLE', 'pocketPieceBounds']) + '\n';
    const run = (sitename, nb) => { const cc = vm.createContext({site: sitename, document: {querySelector: (sel) =>
            sel === '.pocket-bottom piece[data-role="knight"]' ? {dataset: {nb: String(nb)}, getBoundingClientRect: () => ({x: 5, y: 5, width: 40, height: 40})} : null}});
        vm.runInContext(src_DROP_RE, cc); return !!vm.runInContext("pocketPieceBounds('N')", cc); };
    ok('...the page finds the piece in its own pocket on lichess, and not when the pocket holds none or on another site',
       run('lichess', 1) && !run('lichess', 0) && !run('chesscom', 1));
    ok('...and the move path drags from the pocket with the drag floor, keeps Fitts out of it, and lets a verified drop through',
       /const pocket = pocketPieceBounds\(move\[0\]\);[\s\S]{0,700}const dragMs = Math\.max\(approachMs \+ travelMs, DRAG_MIN_MS\);\s*await simulateDragSquares\(pocket, getBoundsFromCoords\(move\.substring\(2, 4\)\)/.test(csrc)
       && /getMoveTime\(\) \* \(isDrop \? 1 : fittsScale/.test(csrc) && /if \(!DROP_RE\.test\(move \?\? ''\) && !UCI_RE\.test\(move \?\? ''\)\) \{\s*return simulateMove\(move, deselect\);/.test(csrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('picking the 4-player engine by hand remembers the engine it replaced, so the switch back restores it',
       /if \(key === 'engine'\) fourpc_follow_load\(\);\s*if \(key === 'engine' && FOURPC_ENGINES\.includes\(parse\(elem\.value\)\)\s*&& !FOURPC_ENGINES\.includes\(config\.engine\) && !fourpc_prev_engine\) \{\s*fourpc_prev_engine = config\.engine;\s*fourpc_follow_save\(\);\s*\}\s*if \(key === 'engine'\) stop_current_engine\(\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the Humanize guards: run the real block against the real chess.js
    const hzGuards = declsOf(psrc, HZ_GUARD_NAMES);
    const g = vm.createContext({}); g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), g);
    vm.runInContext(hzGuards, g);
    const X = (fen, uci) => vm.runInContext(`hz_exposure(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`, g);
    const H = (fen, cand, best) => vm.runInContext(`hz_hangs(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(cand)}, hz_exposure(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(best)}))`, g);
    const qd = '4k3/8/8/2p5/8/8/8/3QK3 w - - 0 1';
    ok('a queen moved onto a pawn-guarded square is vetoed, the safe queen move is not',
       H(qd, 'd1d4', 'd1a4') === true && H(qd, 'd1a4', 'd1a4') === false, X(qd, 'd1d4'));
    const qxp = '4k3/8/4p3/3p4/8/8/8/3QK3 w - - 0 1';
    ok('a queen that grabs a defended pawn is vetoed (wins 1, loses 9)', H(qxp, 'd1d5', 'd1d2') === true, X(qxp, 'd1d5'));
    const trade = '4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1';
    ok('a fair knight trade is not a hang', H(trade, 'c3d5', 'c3e4') === false, X(trade, 'c3d5'));
    const pawn = '4k3/8/8/8/2b5/8/3P4/4K3 w - - 0 1';
    ok('leaving a pawn en prise is allowed (the error people make all the time)', H(pawn, 'e1f1', 'd2d3') === false, X(pawn, 'e1f1'));
    ok('a piece the engine move also leaves hanging is not held against the alternative',
       H('3rk3/8/8/8/3N4/8/8/4K2R w - - 0 1', 'h1g1', 'h1h2') === false
       && H('3rk3/8/8/8/3N4/8/8/4K2R w - - 0 1', 'h1g1', 'd4f5') === true);
    ok('the defended-twice square: a rook taking a pawn guarded by a knight hangs the exchange (net 4)',
       H('4k3/2n5/8/3p4/8/8/8/3RK3 w - - 0 1', 'd1d5', 'e1e2') === true, X('4k3/2n5/8/3p4/8/8/8/3RK3 w - - 0 1', 'd1d5'));
    const v = (e) => vm.runInContext(e, g);
    ok('natural hangs: a hang Maia gives at least HZ_NATURAL_HANG passes, a rarer one or no Maia read stays vetoed',
       v("hz_natural_hang(new Map([['d1d4', HZ_NATURAL_HANG]]), 'd1d4')") === true
       && v("hz_natural_hang(new Map([['d1d4', HZ_NATURAL_HANG / 2]]), 'd1d4')") === false
       && v("hz_natural_hang(new Map([['d1a4', 0.9]]), 'd1d4')") === false && v("hz_natural_hang(null, 'd1d4')") === false);
    ok('...wired into the hang guard, with the Maia read the Maia options already ask for (no download of its own)',
       /const hangs = \(l\) => !hz_natural_hang\(probs, l\.move\) && hz_hangs\(/.test(psrc)
       && /if \(!humanize_flag\('humanize_maia', HZ_MAIA_DEFAULT\)\) return;/.test(psrc));
    ok('winning floor: none below +3.00, +3.00 at +3.00, 60% of a +15 eval',
       v('hz_win_floor(299)') === -Infinity && v('hz_win_floor(300)') === 300 && v('hz_win_floor(1500)') === 900);
    ok('punish: full rate normally, a fifth after a 2-pawn gift the engine takes, a twentieth after a blatant one',
       v('hz_punish_keep(150, true)') === 1 && v('hz_punish_keep(250, true)') === 0.2
       && v('hz_punish_keep(600, true)') === 0.05 && v('hz_punish_keep(600, false)') === 1);
    ok('mate in N from an our-view score, null for an ordinary eval',
       v('hz_mate_in(97000)') === 3 && v('hz_mate_in(500)') === null && v('hz_mate_in(-97000)') === null);
    const T = (fen, uci) => v(`hz_simplifies(Chess, 'chess', ${JSON.stringify(fen)}, ${JSON.stringify(uci)})`);
    ok('simplify: an even knight trade the opponent can take back trades pieces off',
       T('4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1', 'c3d5') === true);
    ok('...a free knight (nothing takes back), a pawn capture, a queen into a pawn guard, a quiet or illegal move do not',
       T('4k3/8/8/3n4/8/2N5/8/4K3 w - - 0 1', 'c3d5') === false && T('4k3/8/4p3/3p4/8/2N5/8/4K3 w - - 0 1', 'c3d5') === false
       && T('4k3/8/4p3/3n4/8/8/8/3QK3 w - - 0 1', 'd1d5') === false && T('4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1', 'c3b5') === false
       && T('4k3/8/4p3/3n4/8/2N5/8/4K3 w - - 0 1', 'c3c8') === false);
    ok('simplify hold: winning by +3 to +10, the best trades and the roll is under HZ_SIMPLIFY_HOLD, nowhere else',
       v('hz_simplify_hold(500, () => true, 0.1)') === true && v('hz_simplify_hold(500, () => true, HZ_SIMPLIFY_HOLD)') === false
       && v('hz_simplify_hold(500, () => false, 0.1)') === false && v('hz_simplify_hold(299, () => true, 0.1)') === false
       && v('hz_simplify_hold(1001, () => true, 0.1)') === false);
    ok('...the exchange walk is never run outside the window or past the roll',
       v("hz_simplify_hold(250, () => { throw new Error('walked'); }, 0.1)") === false
       && v("hz_simplify_hold(500, () => { throw new Error('walked'); }, 0.9)") === false);
    ok('...wired: guards only, it stops the match pick and the slider pick from deviating',
       /const simplifyHold = guards && hz_simplify_hold\(bestCp, \(\) => hz_simplifies\(Chess, config\.variant, fen, best\), Math\.random\(\)\);/.test(psrc)
       && /const res = \(!simplifyHold && Math\.random\(\) < keep\) \? hz_match_pick\(/.test(psrc)
       && /if \(cat !== 'top' && !barred && !simplifyHold && Math\.random\(\) < keep\) \{/.test(psrc));
    { const hb = psrc.indexOf("humanize_flag('humanize_match', HZ_MATCH_DEFAULT) && is_one_pass() && !maiaWhich"), mb = psrc.indexOf("} else if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT)) {", hb);
      ok('...a policy net with no Maia probabilities plays its own move, ahead of the pick that would be uniform over its list',
         hb > 0 && mb > hb && !/\bcand = /.test(psrc.slice(hb, mb)) && /is_one_pass = \(eng\) => ONE_PASS_ENGINES\.includes/.test(psrc)); }
    // wiring: both modes go through the guards, the target stands down for a policy-net engine
    ok('...the mix pool and the target candidates both pass safe(), the long mate needs a still-winning non-hanging line, and Maia/Leela skip the target',
       /const ok = pool\.filter\(l => safe\(l\) && \(keep === 1 \|\| takes\(l\)\)\);/.test(psrc)
       && /humanize_target_pick\(all\.filter\(c => c\.line === bestLine \|\| \(safe\(c\.line\) && human\(c\)\)\),/.test(psrc)
       && /alts\.filter\(l => line_cp_ours\(l\) >= HZ_LONG_MATE_KEEP_CP && !hangs\(l\)\)/.test(psrc)
       && /humanize_target\(\) && !ONE_PASS_ENGINES\.includes\(config\.engine\)\) \? humanize_game_run\(\)/.test(psrc)
       && /const guards = humanize_flag\('humanize_guards', true\);/.test(psrc)); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // Scale Errors to the Clock: the shipped Stage C tables and the scaling, run as they are
    const hzTc = declsOf(psrc, HZ_TC_NAMES);
    const t = vm.createContext({}); vm.runInContext(hzTc, t);
    const v = (e) => vm.runInContext(e, t);
    ok('TC class from base + 40 x increment, as the study keyed it: 15+0 ultra, 60+0 bullet, 180+2 blitz, 600+0 rapid, 1800+0 classical',
       v("[hz_tc_class(15,0), hz_tc_class(60,0), hz_tc_class(180,2), hz_tc_class(600,0), hz_tc_class(1800,0)].join()") === 'ultrabullet,bullet,blitz,rapid,classical');
    ok('clock bins on the study edges: 3% -> 0, 7% -> 1, 99% -> 6, full -> 7, over full (increment) -> 7',
       v("[hz_clock_bin(0.03), hz_clock_bin(0.07), hz_clock_bin(0.99), hz_clock_bin(1), hz_clock_bin(1.2)].join()") === '0,1,6,7,7');
    ok('rating bands: 500 -> 400, 1499 -> 1400, 1500 -> 1400, 2950 -> 2800', v("[hz_band(500), hz_band(1499), hz_band(1500), hz_band(2950)].join()") === '400,1400,1400,2800');
    ok('blitz with no clock or phase is the reference (x1); every table has 13 bands x 5 TCs, 5 x 8 clock bins, 5 x 3 phases',
       v("hz_tc_mult('mistake', 'blitz', NaN, null, 1500)") === 1
       && v("['inaccuracy','mistake','blunder'].every(k => Object.keys(HZ_TC_TABLES[k].level).length === 13 && Object.values(HZ_TC_TABLES[k].level).every(r => r.length === 5) && HZ_TCS.every(tc => HZ_TC_TABLES[k].clock[tc].length === 8 && HZ_TC_TABLES[k].phase[tc].length === 3))"));
    ok('the measured shape: blunders under 5% of the clock outnumber a full clock\'s, bullet over blitz at 2000, middlegame over opening',
       v("hz_tc_mult('blunder', 'blitz', 0.02, null, 1500)") > 1.5 && v("hz_tc_mult('blunder', 'blitz', 1, null, 1500)") < 0.5
       && v("hz_tc_mult('mistake', 'bullet', NaN, null, 2000)") > 1.3 && v("hz_tc_mult('inaccuracy', 'rapid', NaN, 'm', 1500)") > v("hz_tc_mult('inaccuracy', 'rapid', NaN, 'o', 1500)"));
    ok('never past the 3x cap', v("hz_tc_mult('blunder', 'ultrabullet', 0.01, 'm', 2400)") === 3);
    const r = JSON.parse(v("JSON.stringify(hz_scale_rates({top: 50, second: 40, third: 4, fourth: 0, inaccuracy: 0, mistake: 5, blunder: 1}, {inaccuracy: 2, mistake: 2, blunder: 3}))"));
    ok('scaling moves the error shares and takes the difference from the top move; the near-best lines and the total stay',
       Math.abs(r.mistake - 10) < 1e-9 && Math.abs(r.blunder - 3) < 1e-9 && Math.abs(r.top - 43) < 1e-9 && r.second === 40
       && Math.abs(Object.values(r).reduce((x, y) => x + y, 0) - 100) < 1e-9, r);
    // the page side: the base time from the time-control text
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const tcBaseSeconds_src = declSrc(csrc, 'tcBaseSeconds') + '\n';
    const cc = vm.createContext({}); vm.runInContext(tcBaseSeconds_src, cc);
    ok('base time read from lichess and chess.com time-control text: 5+3, ½+0, 1½+1, 3 | 2, 10 min, 30 sec, nothing',
       vm.runInContext("[tcBaseSeconds('5+3 • Rated • Blitz'), tcBaseSeconds('½+0'), tcBaseSeconds('1½+1'), tcBaseSeconds('3 | 2'), tcBaseSeconds('10 min'), tcBaseSeconds('30 sec'), tcBaseSeconds('')].join()", cc) === '300,30,90,180,600,30,'
       && /increment: inc \? parseInt\(inc\[1\]\) : null, base: tcBaseSeconds\(tcText\)/.test(csrc));
    ok('...and the panel falls back to the longest clock this game showed, and scales the mix only with the switch on',
       /const base = last_clocks\.base > 0 \? last_clocks\.base : game_max_clock_s;/.test(psrc)
       && /let rates = humanize_rates_now\(fen, true\); \/\/ the mix, scaled to the clock when that is on/.test(psrc));
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('Scale Errors to the Clock: a settings row, registered OFF by default, label and tip in all 14 locales',
       /id="humanize_tc_scale_checkbox"/.test(gh) && /registerFormElement\('humanize_tc_scale', 'Scale Errors to the Clock:', 'checkbox', false\)/.test(gj)
       && locs.every(l => l['set.humanize_tc_scale'] && l['set.tip.humanize_tc_scale'])); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // Stage B: Maia picks the deviation (B1) and where errors land (B2) -- the real guards block
    const hzGuards = declsOf(psrc, HZ_GUARD_NAMES);
    const g = vm.createContext({}); vm.runInContext(hzGuards, g);
    const v = (e) => vm.runInContext(e, g);
    v("var P = new Map([['a2a3', 0.60], ['b2b3', 0.30], ['c2c3', 0.005], ['d2d3', 0.095]]);");
    const draws = v("(() => { const pool = [{move:'b2b3'},{move:'c2c3'},{move:'d2d3'}]; const n = {b2b3:0, c2c3:0, d2d3:0}; for (let i = 0; i < 4000; i++) n[hz_maia_weighted(pool, P, () => (i + 0.5) / 4000).move]++; return n; })()");
    ok('B1: a deviation is drawn by Maia probability (b3 30 : d3 9.5) and a move under 1% never',
       draws.c2c3 === 0 && Math.abs(draws.b2b3 / (draws.b2b3 + draws.d2d3) - 0.30 / 0.395) < 0.01, draws);
    ok('B1: no candidate at 1% or more -> no pick (the best move stays)',
       v("hz_maia_weighted([{move:'c2c3'},{move:'h2h3'}], P, () => 0.5)") === null);
    ok('...wired: Maia asked at search start on our turn, its rating and list width set per ask and put back, the pick weighted only with the switch on',
       /if \(our_turn && \(config\.autoplay \|\| config\.human_error\)\) request_humanize_maia\(fen\);/.test(psrc)
       && /send\('setoption name MultiPV value 256'\);/.test(psrc) && /send\('setoption name MultiPV value 5'\);/.test(psrc)
       && /const maiaWhich = !!probs && humanize_flag\('humanize_maia', HZ_MAIA_DEFAULT\);/.test(psrc)
       && /cand = maiaWhich \? hz_maia_weighted\(ok, probs\)/.test(psrc));
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('Human-Like Mistakes ON by default: settings row, label and tip in all 14 locales',
       /id="humanize_maia_checkbox"/.test(gh) && /registerFormElement\('humanize_maia', '[^']+:', 'checkbox', true\)/.test(gj)
           && locs.every(l => l['set.humanize_maia'] && l['set.tip.humanize_maia'])
       && /const HZ_MAIA_DEFAULT = true;/.test(psrc) && !/humanize_flag\('humanize_maia', false\)/.test(psrc));
    // SIMP-WHERE: Mistakes Where People Make Them (B2) was never calibrated against measured error
    // rates; the owner removed it. No row, no registration, no reader, no locale strings, and the
    // Err Like Your Rating shares are the clock multipliers alone. The one place the id may still
    // appear is config-store's RETIRED_SETTINGS, which keeps a custom hotkey slot off it (audit 3.1.335 CONFIG-1).
    const srcAll = ['src/popup/popup.js', 'src/scripts/config-store.js', 'src/scripts/content-script.js', 'src/options/pages/review/review.js'].map(f => fs.readFileSync(ROOT + '/' + f, 'utf8')).join('\n')
        .replace(/RETIRED_SETTINGS: \[[^\]]*\]/, '') + gh + gj;
    ok('SIMP-WHERE: Mistakes Where People Make Them is gone: no row, no setting, no hazard code, no strings',
       !/humanize_maia_where|hz_where_|hz_p_err|HZ_WHERE_|whereK/.test(srcAll) && locs.every(l => !('set.humanize_maia_where' in l) && !('set.tip.humanize_maia_where' in l))
       && /const m = \(cls\) => \(x \? hz_tc_mult\(cls, x\.tc, x\.frac, x\.phase, elo\) : 1\);/.test(psrc));
    // the Human Error tip named the removed setting too: in the settings markup and in every locale
    const gone = {en: 'Where People Make Them', de: 'Fehler, wo Menschen', es: 'donde la gente', fr: 'là où on', hi: 'जहाँ लोग करते', it: 'dove la gente', ja: '人がミスする場面', ko: '사람이 실수하는 곳',
                  nl: 'waar mensen ze maken', pl: 'tam, gdzie ludzie', pt: 'onde as pessoas', ru: 'там, где их делают', tr: 'hata yaptığı yerde', zh: '在人会失误的地方'};
    const names = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => f.slice(0, -5));
    ok('SIMP-WHERE: the Suggest a Human Error tip no longer names Mistakes Where People Make Them, in the markup or in any of the 14 locales',
       !/Where People Make Them/.test(gh) && names.length === 14 && names.every(n => gone[n] && !JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + n + '.json', 'utf8'))['set.tip.human_error'].includes(gone[n])), names); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // Err Like Your Rating: the real HUMANIZE MATCH block (it calls hz_maia_weighted from the guards block)
    const sl = (a, b) => psrc.slice(psrc.indexOf(a), psrc.indexOf(b));
    const g = vm.createContext({});
    vm.runInContext(sl('// ==== HUMANIZE GUARDS ====', '// ==== END HUMANIZE GUARDS ====') + sl('// ==== HUMANIZE MATCH ====', '// ==== END HUMANIZE MATCH ===='), g);
    const v = (e) => JSON.parse(vm.runInContext(`JSON.stringify(${e})`, g));
    const s15 = v('hz_match_shares(1500)'), s16 = v('hz_match_shares(1600)'), h = v('HZ_HUMAN_DROP');
    const near = (a, b, t = 1e-9) => Math.abs(a - b) < t;
    ok('match shares: 1500 is the 1400-1599 band as measured, 1600 halfway to the next band, every set sums to 1',
       s15.every((x, i) => near(x, h[1400][i])) && s16.every((x, i) => near(x, (h[1400][i] + h[1600][i]) / 2))
       && [s15, s16, v('hz_match_shares(300)'), v('hz_match_shares(3200)')].every(a => near(a.reduce((x, y) => x + y, 0), 1)), {s15, s16});
    const b2 = v('hz_match_shares(1500, {blunder: 2})');
    ok('...multipliers act on the cumulative rates the tables are fitted on: doubling P(blunder) leaves P(mistake or worse) and the good moves alone',
       near(b2[4], 2 * h[1400][4]) && near(b2[3] + b2[4], h[1400][3] + h[1400][4]) && near(b2[0], h[1400][0]) && near(b2[2], h[1400][2]), b2);
    ok('drop classes on the Game Review edges: 1.99 good, 2 / 5 / 10 / 20 open the next class',
       v('[1.99, 2, 4.99, 5, 9.99, 10, 19.99, 20, 60].map(hz_drop_class)').join() === '0,1,1,2,2,3,3,4,4');
    v("(globalThis.C = [{move:'a', drop:0}, {move:'b', drop:3}, {move:'c', drop:7}, {move:'d', drop:30}], 0)");
    const sh = '[0.2, 0.2, 0.2, 0.2, 0.2]';
    ok('match pick: the roll picks the class, an empty class (no mistake in the list) falls to the next milder one',
       v(`hz_match_pick(C, ${sh}, 0.9, () => 0).cand.move`) === 'd' && v(`hz_match_pick(C, ${sh}, 0.5, () => 0).cand.move`) === 'c'
       && v(`hz_match_pick(C, ${sh}, 0.7, () => 0)`).played === 2 && v(`hz_match_pick(C, ${sh}, 0.7, () => 0)`).rolled === 3
       && v(`hz_match_pick(C, ${sh}, 0.1, () => 0).cand.move`) === 'a');
    { // what kind of error: the real guards + match + time-control blocks on the real chess.js
        const tg = vm.createContext({}); tg.self = tg;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), tg);
        vm.runInContext(sl('// ==== HUMANIZE GUARDS ====', '// ==== END HUMANIZE GUARDS ====') + sl('// ==== HUMANIZE MATCH ====', '// ==== END HUMANIZE MATCH ====')
            + sl('// ==== HUMANIZE TIME CONTROL ====', '// ==== END HUMANIZE TIME CONTROL ===='), tg);
        const tv = (e) => JSON.parse(vm.runInContext(`JSON.stringify(${e})`, tg));
        const fen = '4k3/8/8/3p4/8/2b5/3P4/R3K3 w - - 0 1';   // d2xc3 wins a loose bishop
        const ty = (u) => tv(`hz_type_classifier(Chess, 'chess', ${JSON.stringify(fen)})(${JSON.stringify(u)})`);
        ok('error kind: taking the free bishop is quiet, a rook move that leaves it is missed free material',
           ty('d2c3') === 'quiet' && ty('a1a7') === 'mfree', {d2c3: ty('d2c3'), a1a7: ty('a1a7')});
        const hp = '4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 1';   // Bb4 hits d2, Ke1 guards it
        ok('...a king move that still guards the attacked pawn is quiet, one that walks away from it hangs it',
           tv(`hz_type_classifier(Chess, 'chess', ${JSON.stringify(hp)})('e1e2')`) === 'quiet'
           && tv(`hz_type_classifier(Chess, 'chess', ${JSON.stringify('4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 1')})('e1f1')`) === 'hung');
        const pool = "[{move:'h'},{move:'m'},{move:'q'},{move:'q2'}]", T = "(u) => ({h: 'hung', m: 'mfree', q: 'quiet', q2: 'quiet'})[u]";
        const draws = tv(`(() => { let a = 5; const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; }; const n = {hung: 0, mfree: 0, quiet: 0}; const t = ${T}; for (let i = 0; i < 20000; i++) n[t(hz_type_pick(${pool}, [0.3, 0.1, 0.6], t, rnd).move)]++; return n; })()`);
        ok('type pick: the kind is drawn by the players\' shares, not by how many moves of it the list has',
           Math.abs(draws.hung / 20000 - 0.3) < 0.015 && Math.abs(draws.mfree / 20000 - 0.1) < 0.01 && Math.abs(draws.quiet / 20000 - 0.6) < 0.015, draws);
        ok('...strict (the default): a pool without the drawn kind plays nothing; not strict, it plays the kind it has; the band table covers every rating as rows of three shares summing to 1',
           tv('HZ_TYPE_STRICT') === true
           && tv(`hz_type_pick([{move:'h'}], [0.3, 0.1, 0.6], ${T}, () => 0.99)`) === null
           && tv(`hz_type_pick([{move:'h'}], [0.3, 0.1, 0.6], ${T}, () => 0.1).move`) === 'h'
           && tv(`hz_type_pick([{move:'h'}], [0.3, 0.1, 0.6], ${T}, () => 0.99, false).move`) === 'h'
           && Object.values(tv('HZ_TYPE_MIX')).every(b => b.length === 3 && b.every(r => Math.abs(r[0] + r[1] + r[2] - 1) < 0.002))
           && tv('hz_type_mix(1500)')[2][2] === tv('HZ_TYPE_MIX')[1400][2][2] && tv('hz_type_mix(3000)')[0][0] === tv('HZ_TYPE_MIX')[2800][0][0]);
        ok('...hz_match_pick picks errors by kind when given a classifier and the mix; a class with none of the drawn kind falls to the next milder one (and is owed)',
           tv(`hz_match_pick([{move:'a', drop:0}, {move:'h', drop:7}, {move:'q', drop:7}], [0, 0, 1, 0, 0], 0.5, () => 0.5, null, ${T}, [[0.0, 0, 1], [0, 0, 1], [0, 0, 1]]).cand.move`) === 'q'
           && tv(`hz_match_pick([{move:'a', drop:0}, {move:'h', drop:7}, {move:'q', drop:7}], [0, 0, 1, 0, 0], 0.5, () => 0.5, null, ${T}, [[1, 0, 0], [0, 0, 1], [0, 0, 1]]).cand.move`) === 'h'
           && tv(`hz_match_pick([{move:'a', drop:0}, {move:'b', drop:3}, {move:'h', drop:7}], [0, 0, 1, 0, 0], 0.5, () => 0.5, null, ${T}, [[0, 0, 1], [0, 0, 1], [0, 0, 1]])`).played === 1);
        // hidden errors: the real blocks need win_percent from outside them
        vm.runInContext((declSrc(psrc, 'win_percent') + '\n'), tg);
        const sh = "new Map([['a', 50], ['b', 30], ['c', -200]])";
        ok('hidden: a move within 2% win of the shallow best looked fine, one far below did not, one the shallow list lacks did not, no shallow read is unknown',
           tv(`hz_hidden_of(${sh}, 'b')`) === true && tv(`hz_hidden_of(${sh}, 'c')`) === false && tv(`hz_hidden_of(${sh}, 'z')`) === false
           && tv(`hz_hidden_of(new Map(), 'b')`) === null && tv(`hz_hidden_of(null, 'b')`) === null);
        const HO = "(u) => ({q: true, q2: false})[u] ?? false";
        ok('...inside the drawn kind a hidden error is preferred whenever there is one; no shallow read leaves the kind as it was',
           tv(`hz_type_pick([{move:'q'},{move:'q2'}], [0, 0, 1], (u) => 'quiet', () => 0.9, true, ${HO}).move`) === 'q'
           && tv(`hz_type_pick([{move:'q2'},{move:'q3'}], [0, 0, 1], (u) => 'quiet', () => 0.9, true, ${HO}).move`) === 'q3'
           && tv(`hz_type_pick([{move:'q'},{move:'q2'}], [0, 0, 1], (u) => 'quiet', () => 0.9, true, (u) => null).move`) === 'q2');
        ok('...both search paths record the depth-2 scores, and a new position starts an empty map',
           tv('HZ_SHALLOW_DEPTH') === 2
           && /if \(lineInfo\.depth === HZ_SHALLOW_DEPTH && last_eval\.shallow && lineInfo\.move\) last_eval\.shallow\.set\(lineInfo\.move, line_cp_ours\(lineInfo\)\);/.test(psrc)
           && /if \(info\.depth === HZ_SHALLOW_DEPTH && !info\.bound && last_eval\.shallow && info\.pv && info\.pv\[0\] != null\)/.test(psrc)
           && /last_eval = \{fen, activeLines: 0, lines: new Array\(config\.multiple_lines\), shallow: new Map\(\),/.test(psrc));
        ok('...wired: the match branch (strict, it owes) and the slider mix (not strict, it has no debt) both pick errors by kind, Maia\'s pick still wins when it is on',
           /hz_match_pick\(cands, shares, r \/ 100, Math\.random, maiaWhich \? probs : null,\s+typeOf, hz_type_mix\(elo\), \(u\) => hz_hidden_of\(shallow, u\)\)/.test(psrc)
           && /: \(row && ok\.length\) \? hz_type_pick\(ok, row, hz_type_classifier\(Chess, config\.variant, fen\), Math\.random, false\)/.test(psrc));
    }
    const d1 = v(`hz_match_settle(null, ${sh}, 2)`), d2 = v(`hz_match_settle(hz_match_settle(null, ${sh}, 0), ${sh}, 0)`);
    ok('debt: a played inaccuracy pays its class, unplayed errors accumulate their shares',
       near(d1[2], -0.8) && near(d1[3], 0.2) && near(d2[4], 0.4) && d1[0] === 0, {d1, d2});
    // (one class over its 4x cap, one under it)
    const w = v(`hz_match_with_debt([0.6, 0.2, 0.1, 0.06, 0.04], [0, 0, 0, 0.06, 10])`);
    ok('...owed errors raise their class (half the debt, at most 4x its share) and come out of the good moves',
       near(w[3], 0.06 + 0.06) === false && near(w[3], 0.06 + 0.03) && near(w[4], 0.04 + 0.16) && near(w[2], 0.1)
       && near(w.reduce((a, b) => a + b, 0), 1) && w[0] / w[1] - 3 < 1e-9, w);
    // Think Like People at This Time Control: the real HUMANIZE THINK block (+ the clock bins)
    const t = vm.createContext({});
    vm.runInContext(sl('const HZ_TCS', '// The multiplier on one class') + sl('// ==== HUMANIZE THINK ====', '// ==== END HUMANIZE THINK ===='), t);
    // seeded, and small enough not to hold up the timer-driven checks around it
    const mean = vm.runInContext("(() => { let a = 7; const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; }; let s = 0; const N = 6000; for (let i = 0; i < N; i++) s += hz_think_ms('blitz', 'm', 0.6, 180, 'normal', rnd); return s / N; })()", t);
    ok('think: a normal blitz middlegame move at 60% clock (the 50-75% bin) averages the measured 3.11% of the game (5.6 s of 3+0) over the kind mix, within 6%',
       Math.abs(mean * 1.163 / 5598 - 1) < 0.06, Math.round(mean));
    ok('...speeds up on a low clock, slows on a tense position, and has no table for an unknown time control',
       vm.runInContext("hz_think_ms('blitz', 'm', 0.03, 180, 'normal', () => 0.5) < hz_think_ms('blitz', 'm', 0.6, 180, 'normal', () => 0.5) / 3", t)
       && vm.runInContext("hz_think_ms('blitz', 'm', 0.6, 180, 'long', () => 0.5) > hz_think_ms('blitz', 'm', 0.6, 180, 'normal', () => 0.5) * 1.7", t)
       && vm.runInContext("hz_think_ms('correspondence', 'm', 0.6, 180, 'normal') === null", t));
    const th = (c) => vm.runInContext(`hz_think_ms('blitz', 'm', 0.6, 180, 'normal', () => 0.5, ${c})`, t);
    ok('...follows the move it is about to play: a blunder sits 1.41x, a good move 0.90x, an uncoupled call neither, ultrabullet reads bullet',
       Math.abs(th(4) / th('null') - 1.41) < 1e-9 && Math.abs(th(0) / th('null') - 0.90) < 1e-9
       && Math.abs(vm.runInContext("hz_think_ms('ultrabullet', 'm', 0.6, 30, 'normal', () => 0.5, 4) / hz_think_ms('ultrabullet', 'm', 0.6, 30, 'normal', () => 0.5)", t) - 1.37) < 1e-9);
    const chain = vm.runInContext("(() => { let a = 11; const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; }; const zs = []; let z = null; for (let i = 0; i < 20000; i++) zs.push(z = hz_think_z(z, 'blitz', rnd)); const m = zs.reduce((x, y) => x + y, 0) / zs.length; let v = 0, c = 0; for (let i = 0; i < zs.length; i++) { v += (zs[i] - m) ** 2; if (i) c += (zs[i] - m) * (zs[i - 1] - m); } return {r: c / v, v: v / zs.length}; })()", t);
    ok('rhythm: a blitz chain of thinks keeps the measured 0.17 of the last draw and stays standard normal; a fresh game starts with no memory',
       Math.abs(chain.r - 0.17) < 0.03 && Math.abs(chain.v - 1) < 0.05
       && vm.runInContext("hz_think_z(null, 'blitz', () => 0.5) === hz_think_z(null, 'classical', () => 0.5)", t), chain);
    ok('...wired: one residual per move, carried while the fullmove count climbs',
       /const prev = hz_think_rhythm && fullmove > hz_think_rhythm\.fullmove \? hz_think_rhythm\.z : null;/.test(psrc)
       && /hz_think_ms\(x\.tc, x\.phase, x\.frac, x\.est, reelOff \? 'normal' : kind, Math\.random, cls, z\)/.test(psrc));
    ok('...wired with the drop class of the move humanize_pick settled on',
       /const cls = played \? hz_drop_class\(Math\.max\(0, win_percent\(bestCp\) - win_percent\(line_cp_ours\(played\)\)\)\) : 0;/.test(psrc)
       && /hz_think_ms\(x\.tc, x\.phase, x\.frac, x\.est, reelOff \? 'normal' : kind, Math\.random, cls, z\)/.test(psrc));
    ok('...wired: the match branch sits ahead of the slider mix, owes and pays errors per game, and asks for the wide list; the think replaces the draw only with a clock read',
       /\} else if \(humanize_flag\('humanize_match', HZ_MATCH_DEFAULT\)\) \{/.test(psrc)
       && /hz_match_state = \{debt: hz_match_settle\(hz_match_state\.debt, base, res\.played\), fullmove\};/.test(psrc)
       && /humanize_flag\('humanize_match', HZ_MATCH_DEFAULT\);\n/.test(psrc.slice(psrc.indexOf('const wantsDeep')))
       && /if \(kind !== 'instant' && humanize_flag\('humanize_think_tc', false\)\) \{/.test(psrc)
       && /return \{tc: hz_tc_class\(base, inc\), frac, phase: hz_phase_of\(fen\), est: base \+ 40 \* inc, left: Math\.max\(0, mine\)\};/.test(psrc));
    ok('...a think never takes more than half the clock left (players\' p99 above 5% of the clock), and the panel caps the drawn think with it',
       vm.runInContext('hz_think_cap(2894, 3.6)', t) === 1800 && vm.runInContext('hz_think_cap(900, 3.6)', t) === 900
       && vm.runInContext('hz_think_cap(900, -2)', t) === 0 && vm.runInContext('hz_think_cap(900, undefined)', t) === 900
       && /const h = x \? hz_think_cap\(hz_think_ms\(x\.tc, x\.phase, x\.frac, x\.est, reelOff \? 'normal' : kind, Math\.random, cls, z\), x\.left\) : null;/.test(psrc));
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    // Err Like Your Rating is the Error Model select's "Like your rating" now (SIMP-MODEL): its switch
    // stays registered under its key as the hidden input, named for the custom-hotkey picker
    ok('Err Like Your Rating ON by default (page and panel agree), Think Like Your Time Control OFF: settings controls, labels and tips in all 14 locales',
       [['humanize_match', true], ['humanize_think_tc', false]].every(([k, d]) => new RegExp(`id="${k}_checkbox"`).test(gh)
           && new RegExp(`registerFormElement\\('${k}', '[^']+:', 'checkbox', ${d}\\)`).test(gj)
           && locs.every(l => l['set.' + k] && (k === 'humanize_match' ? l['set.tip.humanize_model'] : l['set.tip.' + k])))
       && /const HZ_MATCH_DEFAULT = true;/.test(psrc) && (psrc.match(/humanize_flag\('humanize_match', /g) || []).length === (psrc.match(/humanize_flag\('humanize_match', HZ_MATCH_DEFAULT\)/g) || []).length);
    ok('...the mix table only shows under Custom mix, so its "not played while matching" note and that switch\'s own tip are gone',
       !/humanize_match_mix_note|initMatchNote/.test(gh + gj) && locs.every(l => !('set.note.humanize_match_mix' in l) && !('set.tip.humanize_match' in l))); }
// ---- PLAY-3: a puzzle answer does not survive its pause into a new board ----------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const request_automove_src = declSrc(psrc, 'request_automove') + '\n';
    const c = vm.createContext({console: {log() {}}, sent: [], timers: [], setTimeout: (f) => { c.timers.push(f); return 1; }, clearTimeout() {}});
    // the fire-time re-check (POPUP3-1) reads PANEL_BOOTED and Autoplay, so the context has the panel up and Autoplay on
    const w = psrc.indexOf('function puzzle_send_still_wanted('), wj = w < 0 ? w : psrc.indexOf('\n}\n', w) + 3;
    vm.runInContext(`var PANEL_BOOTED = true, setup_fen = null, config = {puzzle_mode: true, autoplay: true}, last_eval = {fen: 'A b'}, puzzle_last_sent = {}, puzzle_move_timer = null, analysed_push_key = 'k', our_turn_at = 0, session_counted_fen = null;
        const puzzle_key = (f) => f; const puzzle_move_delay_ms = () => 300; const bgTrace = () => {}; const our_side = () => 'black';
        const safe_deselect_square = () => null; const fresh_timing = () => ({think_time: 0}); const move_situation = () => ''; const session_note_move = () => {};
        const send_to_active_tab = (m) => sent.push(m);` + (w < 0 ? '' : psrc.slice(w, wj)) + request_automove_src, c);
    vm.runInContext(`request_automove('e7e5')`, c); c.timers.shift()();
    ok('the board unchanged: the answer goes after its pause', c.sent.length === 1 && c.sent[0].pv[0] === 'e7e5', c.sent);
    vm.runInContext(`last_eval.fen = 'C b'; request_automove('d7d5'); last_eval.fen = 'D b'`, c); c.timers.shift()();
    ok('the board moved on during the pause: nothing is sent', c.sent.length === 1, c.sent);
}
// ---- PLAY-4: Puzzle Mode plays the engine's move -------------------------------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('book, playstyle and contempt all stand down in Puzzle Mode',
       /const book = config\.puzzle_mode \? null : book_pick\(last_eval\.fen\);/.test(psrc)
       && /const styled = config\.puzzle_mode \? best : playstyle_pick\(best\);/.test(psrc)
       && /const fought = config\.puzzle_mode \? best : contempt_pick\(best\);/.test(psrc));
}
// ---- PLAY-5: Play Book Moves has moves to choose from ----------------------------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_MULTIPV_FLOOR_MODES = declsOf(psrc, ['MULTIPV_FLOOR_MODES', 'style_needs_lines', 'BOOK_MULTIPV', 'multipv_floor']) + '\n';
    const explorer_enabled_src = declSrc(psrc, 'explorer_enabled') + '\n';
    const c = vm.createContext({});
    vm.runInContext(`var config = {}, explorer_out_of_book = false, explorer_error = null, document = {hidden: false};` + explorer_enabled_src + src_MULTIPV_FLOOR_MODES, c);
    const f = (cfg, out) => vm.runInContext(`config = ${JSON.stringify(cfg)}; explorer_out_of_book = ${out}; multipv_floor()`, c);
    ok('in book with Autoplay: wide enough for a choice', f({book_play: true, autoplay: true}, false) === 4);
    ok('...normal width once out of book, or with it off', f({book_play: true, autoplay: true}, true) === 1 && f({autoplay: true}, false) === 1);
    ok('...and no wider without Autoplay, which is what plays it', f({book_play: true}, false) === 1);
}
// ---- PLAY-6: Suggest a Human Error never widens a search we play from ------------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(`const HUMANIZE_DEEP_MULTIPV = 20; var config = {};` + (declSrc(psrc, 'human_error_lines') + '\n'), c);
    const f = (cfg) => vm.runInContext(`config = ${JSON.stringify(cfg)}; human_error_lines()`, c);
    ok('plain Autoplay keeps its search', f({human_error: true, autoplay: true}) === 1);
    ok('Help Mode and Manual Mode draw only, so they get the wide list', f({human_error: true, autoplay: true, help_mode: true}) === 20 && f({human_error: true, autoplay: true, manual_mode: true}) === 20);
    ok('no Autoplay gets it too', f({human_error: true}) === 20);
}
// ---- PLAY-8: a hazard of zero stays zero ------------------------------------------------------
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext((declSrc(psrc, 'hz_scale_rates') + '\n'), c);
    const r = vm.runInContext(`hz_scale_rates({top: 80, inaccuracy: 10, mistake: 6, blunder: 4}, {inaccuracy: 0, mistake: 1, blunder: 0})`, c);
    ok('a where-multiplier of 0 removes the class instead of keeping the full rate', r.inaccuracy === 0 && r.blunder === 0 && r.mistake > 0, r);
    ok('hz_match_shares treats 0 the same way', /\(mult\.inaccuracy \?\? 1\)[\s\S]{0,80}\(mult\.mistake \?\? 1\)[\s\S]{0,60}\(mult\.blunder \?\? 1\)/.test(psrc));
}
// ---- ENG-5: a crash on a held position analyses it again ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('the crash path re-drives a held position', /force re-analysis on next fen poll[\s\S]{0,120}if \(setup_fen\) on_new_pos\(setup_fen, setup_fen, ''\);/.test(psrc));
}
// ---- ENG-7: a one-pass answer cannot be taken for the next position ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = psrc.indexOf('function on_engine_response(message) {');
    const head = psrc.slice(i, psrc.indexOf('last_info_at = Date.now();   // the panel is HEARING', i));
    const c = vm.createContext({console: {log() {}, warn() {}}});
    vm.runInContext(`var pending_stops = 0, stop_charged_at = 0, search_active = false, last_info_at = 0, one_pass_owed = 0, passed = [];
        const STOP_FLUSH_MS = 1500; function is_remote() { return false; } function is_one_pass() { return true; }
        function note_unsupported_variant() {} function download_progress_text() { return null; } function update_best_move() {}
        ${head} passed.push(message); }
        function abandon() { if (search_active) { pending_stops++; stop_charged_at = Date.now(); } search_active = false; }
        function go() { search_active = true; one_pass_owed++; }`, c);
    const got = vm.runInContext(`go(); abandon(); go();        // A, then B
        on_engine_response('bestmove aaaa');                    // A's pays B's stop while B is in flight
        const live = search_active;
        abandon(); go();                                        // C charges a stop for B
        on_engine_response('bestmove bbbb');                    // B's is eaten
        on_engine_response('bestmove cccc');                    // C's is the answer
        ({live, passed})`, c);
    ok('B stays live after A pays for it, so C charges a stop and B\'s answer is dropped',
       got.live === true && JSON.stringify(got.passed) === '["bestmove cccc"]', got);
}
// ---- ENG-9: a failed net pass is not a draw ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('a one-pass (none) with legal moves left says the net failed, before any game-over text',
       /if \(is_one_pass\(\) && !mated && end\.moves\(\)\.length\) \{\s*(\/\/[^\n]*\s*)*update_best_move\(i18n\('panel\.msg\.net_failed'/.test(psrc)
       && psrc.indexOf("'panel.msg.net_failed'") < psrc.indexOf("'panel.msg.stalemate'"));
}
// ---- ENG-3 / ENG-4: a superseded native frame is not an answer ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ssp = ['search_same_position', 'search_again_at_new_width', 'SUPERSEDED_TRIES', 'superseded_tries', 'on_remote_result'].map(n => declSrc(psrc, n)).join('\n');
    const c = vm.createContext({timers: [], setTimeout: (f) => { c.timers.push(f); }, answers: [], idle: [], Math});
    vm.runInContext(`var last_eval = {fen: 'P'}, fen_request_inflight = true, setup_fen = null, PANEL_BOOTED = true, asked = 0, config = {engine: 'stockfish-native'};
        function on_new_pos() {} function request_fen() { asked++; last_eval.fen = 'P'; }
        function on_engine_response(r) { answers.push(r); } function set_idle_reason(t) { idle.push(t); }\n` + ssp, c);
    vm.runInContext(`on_remote_result({bestmove: 'e2e4'})`, c);
    ok('an ordinary answer goes through', c.answers.length === 1);
    vm.runInContext(`on_remote_result({bestmove: 'a2a3', superseded: true})`, c);
    ok('a superseded frame is not an answer', c.answers.length === 1);
    c.timers.shift()();
    ok('...the position is searched again', c.asked === 1 && vm.runInContext('fen_request_inflight', c) === false, c.asked);
    vm.runInContext(`on_remote_result({superseded: true}); last_eval.fen = 'Q';`, c); c.timers.shift()();
    ok('...unless the position moved on', c.asked === 1, c.asked);
    vm.runInContext(`last_eval.fen = 'P'; for (let i = 0; i < 4; i++) on_remote_result({superseded: true});`, c);
    ok('after five in a row it stops and says why', c.idle.length === 1 && /native engine/.test(c.idle[0]) && c.timers.length === 3, c.idle);
    const e = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('Review asks again rather than scoring a short frame', /for \(let tries = 0; frame\.superseded && tries < 5; tries\+\+\)/.test(e));
}
// ---- SYS-4: arrow evals recover from a dead engine ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ua_ask_src = declSrc(psrc, 'ua_ask') + '\n';
    const c = vm.createContext({setTimeout, clearTimeout});
    vm.runInContext(`const UA_TIMEOUT_MS = 1, UA_MOVETIME_MS = 1; var ua_id = 'x', ua_ready = 1, ua_serial = Promise.resolve(), disposed = 0, fail = null;
        const ua_pending = new Set(), ua_cache = new Map(), ua_failed = new Map();
        const ua_engine = async () => { if (fail) throw fail; }; const ua_dispose = () => { disposed++; ua_id = null; ua_ready = null; };
        const ua_parse_info = () => null, ua_result = () => ({});
        const chrome = {runtime: {sendMessage() {}, onMessage: {addListener() {}, removeListener() {}}}};` + ua_ask_src, c);
    (async () => {
        await vm.runInContext(`ua_ask({fenAfter: 'P'}, 0, () => true)`, c);
        ok('a question that timed out is marked and the client dropped, so the next one rebuilds it',
           vm.runInContext(`ua_failed.has('P|0') && disposed === 1 && ua_ready === null`, c));
        await vm.runInContext(`fail = new Error('no net'); ua_ask({fenAfter: 'Q'}, 0, () => true)`, c);
        ok('a failed load is marked rather than swallowed', vm.runInContext(`ua_failed.has('Q|0')`, c));
    })();
    ok('a recent failure shows ? and does not ask again', /< UA_RETRY_MS\) label = '\?';\s*else ua_ask\(/.test(psrc));
}
// ---- SYS-6: a new position or Re-detect ends the old panel line ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('Re-detect and a set FEN both reset the line',
       /stash_setup_state\(\);\s*panel_line_reset\(''\);/.test(psrc)
       && /setup_fen = parsed;\s*stash_setup_state\(\);\s*panel_line_reset\(parsed\);/.test(psrc));
}
// ---- SYS-9: the out-of-book latch ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const n = (psrc.match(/explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;/g) || []).length;
    ok('Re-detect and walking the line clear it too', n >= 5 && /panel\.fen\.walking_line[\s\S]{0,200}explorer_out_of_book = false;/.test(psrc), n);
}
// ---- SYS-8: holds out longest ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(`var tablebase_data = {fen: 'F', category: 'loss', moves: [{uci: 'a', category: 'win', dtm: 9}, {uci: 'b', category: 'win', dtm: 3}]};` + (declSrc(psrc, 'tablebase_reason') + '\n'), c);
    ok('the move that loses slowest gets the reason, the quick loss does not',
       vm.runInContext(`tablebase_reason('F', 'a')`, c) === 'holds out longest' && vm.runInContext(`tablebase_reason('F', 'b')`, c) === '');
}
// ---- SYS-13: the Analysis Board link keeps the side to move ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('whole FEN, and a variant missing from the map falls back', /analysis\/\$\{variant\}\/\$\{last_eval\.fen\.replace\(\/ \/g, '_'\)\}/.test(psrc) && /variantNameMap\[config\.variant\] \|\| 'standard'/.test(psrc));
}
// ---- SYS-14: the auto-flip notice keeps the fix chips ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('the notice is passed in, and nothing overwrites the chips afterwards',
       /render_unsure\(low, res\.unresolved \|\| \[\], auto_flipped \? i18n\('panel\.fen\.auto_flipped'/.test(psrc)
       && !/if \(auto_flipped\) setup_fen_msg/.test(psrc) && /el\.textContent = lead \|\|/.test(psrc));
}
// ---- OPT-10: Search Time has a floor everywhere ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const a = psrc.indexOf('function clamp_compute_time(');
    const clamp = vm.runInNewContext('(' + psrc.slice(a, psrc.indexOf('\n', a)) + ')');
    ok('0, nonsense and low values land on the floor; a real value is untouched',
       clamp(0) === 50 && clamp('x') === 50 && clamp(10) === 50 && clamp(300) === 300);
    ok('boot and the live path both clamp, and the field starts at 50',
       /compute_time: \(computeTime != null\) \? clamp_compute_time\(computeTime\) : 300/.test(psrc)
       && /if \(key === 'compute_time'\) config\.compute_time = clamp_compute_time\(value\);/.test(psrc)
       && /id="compute_time_input" type="number" min="50"/.test(html));
}
// ---- OPT-15: a language change reaches an open panel ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('language is live, and the listener reloads the strings',
       /const LIVE_CONFIG_KEYS = \[\s*'language',/.test(psrc) && /if \(key === 'language'\) load_language\(value\)\.then\(apply_language\);/.test(psrc));
}
// ---- SIMP-PUZZLEDELAY: the two puzzle delays are fixed at 300 ms and no longer settings ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8'), gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const c = vm.createContext({MephistoConfig: {get: () => '1500'}, config: {puzzle_delay: 1500, puzzle_next_delay: 1500}});
    vm.runInContext(psrc.slice(psrc.indexOf('const PUZZLE_MOVE_DELAY_MS'), psrc.indexOf('\n', psrc.indexOf('function puzzle_move_delay_ms()'))) + '\n'
        + csrc.slice(csrc.indexOf('const PUZZLE_NEXT_DELAY_MS'), csrc.indexOf('\n', csrc.indexOf('function puzzleNextDelayMs()'))), c);
    ok('SIMP-PUZZLEDELAY: both delays read 300 whatever an old saved value says', vm.runInContext('[puzzle_move_delay_ms(), puzzleNextDelayMs()].join()', c) === '300,300');
    ok('SIMP-PUZZLEDELAY: no row, binding or live key is left for either', !/puzzle_delay|puzzle_next_delay/.test(gh + gj + psrc + csrc));
}
// ---- SIMP-DIAG: the panel has no Copy Diagnostics row; the hotkey and the settings button still copy the report ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8'), pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), pc = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8'), gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('SIMP-DIAG: no qs_copydiag row, wiring, rule or tip is left in the panel', !/qs_copydiag|panel\.tip\.copy_diagnostics/.test(ph + pj + pc)
       && fs.readdirSync(ROOT + '/src/i18n/locales').every(f => !('panel.tip.copy_diagnostics' in JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')))));
    ok('SIMP-DIAG: the hotkey still copies the report from the panel (copy_diagnostics) and its row stays rebindable',
       /if \(action === 'copy_diagnostics'\) \{[\s\S]*?copy_diagnostics\(/.test(pj) && /copy_diagnostics: 'd'/.test(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8')));
    ok('SIMP-DIAG: the settings page keeps its Copy Diagnostics button, bound, outside the Advanced block', /id="copy_diag_btn"/.test(gh) && /getElementById\('copy_diag_btn'\)/.test(gj)
       && gh.indexOf('id="copy_diag_btn"') < gh.indexOf('<div class="set-adv-body" id="diagnostics_adv"'));
}
// ---- SIMP-MORE: the panel's set-once rows fold behind a More button; the fold persists and the hotkeys still reach the rows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8'), pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), pc = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const body = (id) => { const a = ph.indexOf(`<div class="qs-more" id="${id}" hidden>`); return a < 0 ? '' : ph.slice(a, ph.indexOf('\n</div>\n', a)); };
    const ids = (s) => [...s.matchAll(/<(?:input|select|span|button)[^>]*\bid="(qs_[a-z0-9_]+)"/g)].map(m => m[1]);
    const play = body('qs_more_play_body'), eng = body('qs_more_engine_body');
    const folded = {play: ['qs_premove', 'qs_manual', 'qs_clock', 'qs_mirror', 'qs_move', 'qs_evalhist', 'qs_livestats'],
        eng: ['qs_threads', 'qs_lines', 'qs_memory', 'qs_search_mode', 'qs_search', 'qs_explorer', 'qs_book', 'qs_tablebase', 'qs_tb_show', 'qs_playstyle', 'qs_opacity', 'qs_dock']};
    ok('SIMP-MORE: the Play tab folds Premove, Manual, Clock, Mirror, Move Time, Eval History and Live Stats', folded.play.every(i => ids(play).includes(i)) && play.includes('id="qs_move"'), ids(play));
    ok('SIMP-MORE: the Engine tab folds Threads, Lines, Memory, Search, Explorer, Book, Tablebase (+ display), Playstyle, Opacity and Dock', folded.eng.every(i => ids(eng).includes(i)), ids(eng));
    const stay = ['qs_autoplay', 'qs_engine', 'qs_humanize', 'qs_help', 'qs_evalbar', 'qs_puzzle', 'qs_elo', 'qs_variant', 'qs_copyanalysis', 'qs_reanalyse'];
    ok('SIMP-MORE: Autoplay, Engine, Humanize, Help, Eval Bar, Puzzle, the strength and variant rows and Copy/Run stay out of the fold, and every control id is still present once',
       stay.every(i => !ids(play + eng).includes(i) && (ph.match(new RegExp(`id="${i}"`, 'g')) || []).length === 1)
       && [...folded.play, ...folded.eng].every(i => (ph.match(new RegExp(`id="${i}"`, 'g')) || []).length === 1));
    ok('SIMP-MORE: two buttons, closed in the markup, each naming its body; the fold is a hidden div with no display of its own',
       /<button id="qs_more_play" class="qs-more-btn" type="button" aria-expanded="false" aria-controls="qs_more_play_body">/.test(ph)
       && /<button id="qs_more_engine" class="qs-more-btn" type="button" aria-expanded="false" aria-controls="qs_more_engine_body">/.test(ph) && !/\.qs-more\s*\{/.test(pc));
    // the wiring, run: one state for both buttons, read from and written to panel_more
    const a = pj.indexOf('    const more_btns = ['), wiring = a < 0 ? '' : pj.slice(a, pj.indexOf('    // Threads is a count of real cores', a));
    const mk = (id, ctl) => ({id, ctl, attrs: {'aria-expanded': 'false', 'aria-controls': ctl}, ev: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; }, addEventListener(t, f) { this.ev[t] = f; }});
    const run = (stored) => {
        const b1 = mk('qs_more_play', 'qs_more_play_body'), b2 = mk('qs_more_engine', 'qs_more_engine_body');
        const bodies = {qs_more_play_body: {hidden: true}, qs_more_engine_body: {hidden: true}}, saved = [];
        const c = vm.createContext({PANEL_ROOT: {querySelectorAll: () => [b1, b2], getElementById: (i) => bodies[i]}, MephistoConfig: {get: () => stored}, save: (k, v) => saved.push([k, v])});
        vm.runInContext('(function () {' + wiring + '})()', c);
        const snap = () => [b1.attrs['aria-expanded'], b2.attrs['aria-expanded'], bodies.qs_more_play_body.hidden, bodies.qs_more_engine_body.hidden].join();
        const out = [snap()]; b1.ev.click(); out.push(snap()); b2.ev.click(); out.push(snap());
        return {out, saved: JSON.stringify(saved)};
    };
    const r0 = run(undefined), r1 = run('true'), r2 = run('garbage{');
    ok('SIMP-MORE: closed by default; a click on either button opens both and saves panel_more; the next click closes both',
       JSON.stringify(r0) === JSON.stringify({out: ['false,false,true,true', 'true,true,false,false', 'false,false,true,true'], saved: '[["panel_more",true],["panel_more",false]]'}), r0);
    ok('SIMP-MORE: a saved open fold comes back open; an unreadable value reads as closed', r1.out[0] === 'true,true,false,false' && r2.out[0] === 'false,false,true,true', [r1.out[0], r2.out[0]]);
    const hk = pj.slice(pj.indexOf('function do_hotkey('), pj.indexOf('\n}\n', pj.indexOf('function do_hotkey(')));
    ok('SIMP-MORE: a hotkey reaches a folded row through its checkbox by id, with no visibility test', /box\.checked = !box\.checked;\s*box\.dispatchEvent\(new Event\('change'\)\);/.test(hk) && !/offsetParent|getClientRects|\.hidden/.test(hk));
    ok('SIMP-MORE: the label is in all 14 locales', fs.readdirSync(ROOT + '/src/i18n/locales').every(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['panel.more']));
}
// ---- audit 3.1.328 CLICK-1: local backends go through the worker, not a content-script fetch ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const call_backend_src = declSrc(psrc, 'call_backend') + '\n';
    const c = vm.createContext({sent: [], answer: null, TypeError, Error});
    vm.runInContext(`var chrome = {runtime: {sendMessage: async m => { sent.push(m); return answer; }}};` + call_backend_src, c);
    const w = bsrc.indexOf('if (msg.backendFetch)'), we = bsrc.indexOf('return true;\n  }', w) + 16;
    const wc = vm.createContext({fetched: [], fetch: async (u, i) => { wc.fetched.push([u, i]); return {ok: true, status: 200, url: u, text: async () => '{"bestmove":"e2e4"}'}; }, AbortSignal, TypeError, String, JSON});
    vm.runInContext(`function handle(msg) { return new Promise(res => { const sendResponse = res; const r = (() => { ${bsrc.slice(w, we)} })(); }); }`, wc);
    (async () => {
        c.answer = {ok: true, status: 200, url: 'http://localhost:9090/analyse', text: '{"x":1}'};
        const r = await vm.runInContext(`call_backend('http://localhost:9090/analyse', {fen: 'f'})`, c);
        ok('panel: a backend call is a worker message, not a fetch from the page', c.sent.length === 1 && c.sent[0].backendFetch?.url === 'http://localhost:9090/analyse' && !/\bfetch\(/.test(call_backend_src), c.sent);
        ok('panel: the answer reads like a Response (ok, status, url, text())', r.ok === true && r.status === 200 && (await r.text()) === '{"x":1}', r);
        c.answer = {error: 'Failed to fetch', unreachable: true};
        let t; try { await vm.runInContext(`call_backend('http://localhost:8080/performClick', {})`, c); } catch (e) { t = e; }
        ok('panel: nothing answering is still a TypeError (MPH-E02 and the click fallback key on it)', t instanceof TypeError, String(t));
        const good = await vm.runInContext(`handle({backendFetch: {url: 'http://localhost:8080/performMove', data: {x0: 1}}})`, wc);
        ok('worker: a known endpoint is fetched with a JSON body and answered with ok/status/text', good.ok === true && good.text === '{"bestmove":"e2e4"}' && wc.fetched[0][1].body === '{"x0":1}', good);
        const bad = await vm.runInContext(`handle({backendFetch: {url: 'http://localhost:22/x', data: {}}})`, wc);
        ok('worker: any other url is refused without a fetch', /not a backend endpoint/.test(bad.error) && wc.fetched.length === 1, bad);
    })().catch(e => { fails++; console.log('FAIL backend relay checks threw: ' + (e && e.stack || e)); });
    const s = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('content: the backend (real OS mouse) is only used while the tab is active', /const useBackend = \(\) => [^\n]*tabActive\(\)/.test(s));
}
// ---- audit 3.1.328 PLAY-1: Humanize respects the clock with no pacing mode on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_HZ_CLOCK_SHARE_MAX = declsOf(s, ['HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS',
        'HZ_GUARD_SHARE', 'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms', 'hz_clock_rail']) + '\n';
    const c = vm.createContext({Date, Math, last_clocks: null, parseInt, String, Number});
    vm.runInContext(src_HZ_CLOCK_SHARE_MAX, c);
    // fullmove 81: the flag guard keeps 21 x 380 ms in reserve and allows 4.95 s a minute, above every
    // rail below, so these see the rails alone
    const LATE = '8/8/8/8/8/8/8/8 w - - 0 81';
    const at = (mine, fen = LATE) => { c.last_clocks = {mine, at: Date.now()}; return vm.runInContext(`hz_clock_rail(6500, ${JSON.stringify(fen)})`, c); };
    c.last_clocks = null;
    ok('no clock read: the think is untouched', vm.runInContext('hz_clock_rail(6500)', c) === 6500);
    // The rails now jitter DOWNWARD off the cap, because a hard Math.min made every think the cap
    // caught come out as the same millisecond: measured on test/think-oracle.mjs, 66% of blitz
    // thinks at 15% of the clock landed on exactly 1800 ms. So these check a BAND, and that the
    // band never reaches above the old cap -- a rail that could round up would put PLAY-1 back.
    const many = (mine, n = 400) => Array.from({length: n}, () => at(mine));
    const minute = many(60), fifteen = many(15);
    ok('a minute left: at most 4 s, and never more', Math.max(...minute) <= 4000, Math.max(...minute));
    ok('...and not always exactly 4 s, which is what made it a spike',
       new Set(minute.map(Math.round)).size > 50 && Math.min(...minute) >= 4000 * (1 - 0.25) - 1,
       [new Set(minute.map(Math.round)).size, Math.min(...minute)]);
    ok('15 s left: a quarter second at most, spread below it; 5 s left: nothing',
       Math.max(...fifteen) <= 250 && new Set(fifteen).size > 20 && at(5) === 0,
       [Math.max(...fifteen), new Set(fifteen).size, at(5)]);
    // the cap must not touch a think that was never going to hit it
    c.last_clocks = {mine: 600, at: Date.now()};
    ok('a think already under the cap is passed through untouched, not shortened',
       vm.runInContext('hz_clock_rail(6500)', c) === 6500);
    ok('humanize_pick rails the think when no pacing mode is on, and the presearch is railed too',
       /\} else \{\s*think = hz_clock_rail\(think, fen\);/.test(s) && /if \(evalCp < 150\) return hz_clock_rail\(2500, fen\);/.test(s));
    // THE FLAG GUARD: a reserve of (moves left, p90) x HZ_FLOOR_MS, and a think of at most 2 / (moves left)
    // of what is over it. The guard is a ceiling: the rails above still hold where they cut harder.
    const g = (T, inc, fm) => vm.runInContext(`hz_flag_guard_ms(${T}, ${inc}, ${fm})`, c);
    ok('flag guard: under the reserve nothing is thought (10 s at move 25 against 41 x 380 ms)', g(10, 0, 25) === 0, g(10, 0, 25));
    ok('...a minute at move 1 allows 2 x (60000 - 58 x 380) / 58 = 1309 ms', Math.round(g(60, 0, 1)) === 1309, g(60, 0, 1));
    ok('...an increment that covers the floor leaves no reserve (10 s + 1 s at move 25: 2 x 10000 / 41)', Math.round(g(10, 1, 25)) === 488, g(10, 1, 25));
    ok('...a position with no move number takes the most moves left (58); a long game the last row (21)',
       vm.runInContext('hz_moves_left(NaN)', c) === 58 && vm.runInContext('hz_moves_left(200)', c) === 21);
    const early = Array.from({length: 200}, () => at(60, '8/8/8/8/8/8/8/8 w - - 0 1'));
    ok('...hz_clock_rail applies it: a minute at move 1 is held to 1309 ms, under the 4 s rail', Math.max(...early) <= 1309 && Math.min(...early) >= 1309 * 0.75 - 1,
       [Math.min(...early), Math.max(...early)]);
    ok('...and so does the pacing-mode branch of humanize_pick', /if \(T < 8\) think = 0;\s*think = Math\.max\(paid, hz_flag_guard\(think, fen\)\);/.test(s));   // the increment floor (HZ-INC) sits under it
    ok('...every hz_clock_rail call passes the position (one without it falls back to move 1\'s reserve)',
       (s.match(/hz_clock_rail\([^)]*\)/g) || []).filter(c => !/^hz_clock_rail\(ms, fen, exact\)$/.test(c)).every(c => /, fen(, true)?\)$/.test(c))
       && (s.match(/hz_clock_rail\([^)]*, fen\)/g) || []).length >= 5);
    ok('...and the move number is the best the panel has: the FEN\'s, else game_fullmove (move list, replayed board)',
       /fullmove = Math\.max\(fullmove, game_fullmove\(\)\)/.test(declsOf(s, ['hz_flag_guard'])));
}
// ---- audit 3.1.328 PLAY-2: the book width lifts wherever the explorer cannot answer ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_MULTIPV_FLOOR_MODES = declsOf(psrc, ['MULTIPV_FLOOR_MODES', 'style_needs_lines', 'BOOK_MULTIPV', 'multipv_floor']) + '\n';
    const explorer_enabled_src = declSrc(psrc, 'explorer_enabled') + '\n';
    const c = vm.createContext({});
    vm.runInContext(`var config = {}, explorer_out_of_book = false, explorer_error = null, document = {hidden: false};` + explorer_enabled_src + src_MULTIPV_FLOOR_MODES, c);
    const f = (cfg, extra = '') => vm.runInContext(`config = ${JSON.stringify(cfg)}; explorer_error = null; document.hidden = false; ${extra}; multipv_floor()`, c);
    const base = {book_play: true, autoplay: true};
    ok('Puzzle Mode and variants: normal width', f({...base, puzzle_mode: true}) === 1 && f({...base, variant: 'crazyhouse'}) === 1);
    ok('a failed lookup: normal width', f(base, `explorer_error = 'HTTP 429'`) === 1);
    ok('a hidden tab without Background Play: normal width; with it, still the book width',
       f(base, 'document.hidden = true') === 1 && f({...base, background_play: true}, 'document.hidden = true') === 4);
}
// ---- audit 3.1.328 PLAY-3: a style or contempt pick never replaces Humanize's error ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('Humanize: only book and tablebase override its pick; style and contempt only replace the engine move',
       /if \(tb_ok \|\| book_ok\) pick\.move = played;\s*else if \(pick\.move === best && played !== best\) pick\.move = played;/.test(s)
       && !/if \(tb_ok \|\| played !== best\) pick\.move = played;/.test(s));
}
// ---- audit 3.1.328 PLAY-4: a position answered by an instant premove reply is not played again ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sent = s.indexOf('instant_reply_fen = fen;'), req = s.indexOf('request_automove(instant);');
    ok('the instant reply records its position before sending', sent > 0 && sent < req && req - sent < 80);
    ok('on_new_pos clears it, and the search path skips that position',
       /function on_new_pos\(fen, startFen, moves\) \{\s*instant_reply_fen = null;/.test(s)
       && /if \(isTerminal && config\.autoplay && instant_reply_fen && instant_reply_fen === last_eval\.fen\) \{/.test(s));
}
// ---- audit 3.1.328 PLAY-5: a finished game is scored for the side we played in it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const session_note_game_src = declSrc(s, 'session_note_game') + '\n';
    // the game is open (moved in from this page): only an open game is folded (audit 3.1.337 POPUP5-2)
    const c = vm.createContext({session: {day: 1, games: 0, acc: [], open: [{id: 'g', acc: null}]}, session_day: () => 1, session_fresh: () => ({}), session_save() {},
        session_restore() {}, session_game_id: () => 'g', session_my_game: null,
        our_side: () => 'black', live_stats: () => ({white: {accuracy: 91}, black: {accuracy: 40}})});
    vm.runInContext(session_note_game_src, c);
    vm.runInContext(`session_note_game([0.5], 'g', 'white')`, c);
    ok('the side the game was played with decides whose accuracy is folded', c.session.acc[0] === 91, c.session.acc);
    ok('the side is recorded as evals land', /eval_seen\[ply\] = true;\s*eval_history_side = our_side\(\);/.test(s));
}
// ---- audit 3.1.328 ENGINE-1: a loading engine is not revived, and init drops the old load's queue ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const o = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8');
    const src_engine_loading_since = declsOf(s, ['engine_loading_since', 'ENGINE_LOAD_GRACE_MS', 'revive_if_engine_silent']) + '\n';
    const c = vm.createContext({Date, console: {warn() {}}, PANEL_BOOTED: true, search_active: true, last_info_at: Date.now() - 10000,
        last_revive_at: 0, engine_probe_at: 0, revive_attempts: 0, is_remote: () => false, probes: 0, send_engine_uci: () => c.probes++,
        ENGINE_SILENT_MS: 4000, REVIVE_GAP_MS: 8000, set_idle_reason() {}, i18n: (k, d) => d, abandon_search() {}, pending_stops: 0,
        last_eval: {}, initialize_engine() {}, setup_fen: null, on_new_pos() {}, fen_request_inflight: false, request_fen() {}});
    vm.runInContext(src_engine_loading_since + ';this.setLoading = v => { engine_loading_since = v; };', c);
    c.setLoading(Date.now() - 5000);
    vm.runInContext('revive_if_engine_silent()', c);
    ok('a silent engine still loading is left alone', c.probes === 0 && c.revive_attempts === 0);
    c.setLoading(Date.now() - 61000);
    vm.runInContext('revive_if_engine_silent()', c);
    ok('...until the load grace runs out', c.probes === 1);
    ok('ready ends the load and restarts the silence clock', /if \(msg\.kind === 'ready'\) \{ engine_loading_since = 0; last_info_at = Date\.now\(\); return; \}/.test(s));
    ok('offscreen: init drops lines queued for the load it replaces', /if \(cmd === 'init'\) \{[\s\S]{0,400}delete pending\[clientId\];[\s\S]{0,80}startEngine/.test(o));
}
// ---- audit 3.1.328 ENGINE-4: a Maia premove answer is paired with the kick that asked it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const maia2_on_line_src = declSrc(s, 'maia2_on_line') + '\n';
    const fired = [];
    const c = vm.createContext({clearTimeout() {}, premove_tracker: {fen: 'F2', premoved: false}, maybe_premove_forced_reply: l => fired.push(l.reply),
        maia2: {sent: 2, answered: 0, pending: {fen: 'F2', seq: 2, line: {pred: 'e7e5'}, timer: 1}}});
    vm.runInContext(maia2_on_line_src, c);
    vm.runInContext(`maia2_on_line('bestmove a2a3')`, c);
    ok('the answer to the older kick is not taken for the newest question', fired.length === 0 && c.maia2.pending);
    vm.runInContext(`maia2_on_line('bestmove g1f3')`, c);
    ok('the newest answer is', fired.join() === 'g1f3' && !c.maia2.pending, fired);
}
// ---- audit 3.1.328 ENGINE-5: a push that is not adopted leaves `turn` as it was ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = s.indexOf('const turn_before = turn;'), b = s.indexOf('// Manual turn override (header king switch)', a);
    const block = s.slice(a, b);
    ok('unparseable, empty, illegal and display-only pushes all restore turn', (block.match(/turn = turn_before;/g) || []).length === 4);
}
// ---- audit 3.1.328 SYS-1: diagnostics carry the route, never a game id or a username ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_DIAG_ROUTE_WORDS = declsOf(s, ['DIAG_ROUTE_WORDS', 'diagnostics_path_shape']) + '\n';
    const c = vm.createContext({}); vm.runInContext(src_DIAG_ROUTE_WORDS, c);
    const f = p => vm.runInContext(`diagnostics_path_shape(${JSON.stringify(p)})`, c);
    ok('chess.com and lichess game ids become <id>; route words stay',
       f('/game/live/123456789') === '/game/live/<id>' && f('/AbCdEfGh1234') === '/<id>' && f('/analysis') === '/analysis' && f('/variants/chess960/game/42') === '/variants/chess960/game/<id>',
       [f('/game/live/123456789'), f('/AbCdEfGh1234')]);
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    ok('the streaming trace line names nobody', /bgLog\('opponent is streaming'\);/.test(cs));
}
// ---- audit 3.1.328 PAGE-1: variant auto-detect leaves nothing in the site's sessionStorage ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const src_maybe_autodetect_variant = declsOf(src, ['maybe_autodetect_variant']) + '\n';
    const run = (inPage) => {
        const store = new Map(), applied = [];
        const c = vm.createContext({IS_CONTENT_SCRIPT: inPage, autodetected_urls: new Set(), config: {variant: 'chess', engine: 'stockfish'},
            needs_fairy_engine: () => false, FAIRY_ENGINES: [], console: {log() {}}, abandon_search() {}, variant_switch_pending: false,
            setTimeout: (f) => f(), apply_detected_variant: (v) => applied.push(v),
            sessionStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)},
            request_detect_variant: (cb) => cb('crazyhouse', 'https://lichess.org/abc', true)});
        vm.runInContext(src_maybe_autodetect_variant, c);
        vm.runInContext('maybe_autodetect_variant(); maybe_autodetect_variant();', c);
        return {store, applied};
    };
    const page = run(true), pop = run(false);
    ok('in-page: applied once per URL with nothing written to the site sessionStorage', page.applied.length === 1 && page.store.size === 0, [page.applied, [...page.store.keys()]]);
    ok('toolbar popup: still guarded once per URL by its own sessionStorage', pop.applied.length === 1 && pop.store.size === 1, [pop.applied, [...pop.store.keys()]]);
}
// ---- audit 3.1.328 PAGE-4: Read Solutions From The Page answers in the toolbar popup ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const pcr = ['puzzle_capture_remote', 'ask_tab_puzzle_capture', 'try_puzzle_capture'].map(n => declSrc(src, n)).join('\n');
    const FEN = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
    const mk = (answer) => {
        const c = vm.createContext({IS_CONTENT_SCRIPT: false, MY_TAB_ID: 7, puzzle_capture_enabled: () => true, puzzle_key: f => f.split(' ').slice(0, 4).join(' '),
            puzzle_expand: (f, line) => new Map([[f.split(' ').slice(0, 4).join(' '), line.split(' ')[0]]]),
            puzzle_deferred: null, puzzle_defer_timer: 0, clearTimeout() {}, console: {log() {}}, update_best_move_suffix() {},
            last_eval: {fen: FEN}, asked: [], reentered: [], puzzle_solutions: null, puzzle_rating: null, puzzle_from_page: false, puzzle_answered: null,
            chrome: {runtime: {lastError: null}, tabs: {sendMessage: (id, m, cb) => { c.asked.push([id, m.puzzleCaptureFor]); cb(answer); }}}});
        vm.runInContext(pcr + '; function request_puzzle_solution(f) { reentered.push(f); return try_puzzle_capture(f); }', c);
        return c;
    };
    const hit = mk({line: 'a1a8', rating: 1500});
    const first = vm.runInContext(`try_puzzle_capture(${JSON.stringify(FEN)})`, hit);
    ok('popup mode asks the tab for the capture, and the answer re-enters and takes the page solution',
       first === false && hit.asked.length === 1 && hit.asked[0][0] === 7 && hit.reentered.length === 1
       && hit.puzzle_from_page === true && hit.puzzle_rating === 1500, [first, hit.asked, hit.reentered.length, hit.puzzle_from_page]);
    const miss = mk(null);
    vm.runInContext(`try_puzzle_capture(${JSON.stringify(FEN)})`, miss);
    ok('a miss is not cached and does not re-enter', miss.reentered.length === 0 && vm.runInContext('puzzle_capture_remote', miss) === null && !miss.puzzle_from_page);
}
// ---- audit 3.1.328 ANALYSIS-9: a late explorer answer for an earlier position is dropped ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const request_explorer_src = declSrc(src, 'request_explorer') + '\n';
    const pending = [];
    const c = vm.createContext({explorer_enabled: () => true, explorer_out_of_book: false, document: {hidden: false}, config: {}, console: {warn() {}},
        explorer_wanted: null, explorer_data: null, explorer_error: null, explorer_empty_streak: 0, renders: 0, render_explorer: () => { c.renders++; },
        chrome: {runtime: {lastError: null, sendMessage: (m, cb) => pending.push([m.explorerLookup.fen, cb])}}});
    vm.runInContext(request_explorer_src, c);
    c.request_explorer('A'); c.request_explorer('B');
    pending[1][1]({moves: [{uci: 'e7e5'}]});           // B answers first (a worker cache hit)
    pending[0][1]({moves: [{uci: 'd2d4'}]});           // ...then A's slow network answer
    ok('the overlay keeps B\'s moves when A answers late', c.explorer_data?.fen === 'B' && c.explorer_data.moves[0].uci === 'e7e5' && c.renders === 1, c.explorer_data);
    c.request_explorer('C');
    pending[0][1]({moves: []});                        // a late EMPTY answer for A
    ok('a late empty answer does not count toward the out-of-book latch', c.explorer_empty_streak === 0, c.explorer_empty_streak);
}
// ---- audit 3.1.328 OPT-3: a Settings-page change shows in the open panel's own rows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sync_quick_settings_src = declSrc(src, 'sync_quick_settings') + '\n';
    const els = {};
    for (const id of ['qs_playstyle', 'qs_tb_show', 'qs_fourpc_mode', 'qs_lines', 'qs_maia2_oppo']) els[id] = {value: 'old'};
    const c = vm.createContext({HOTKEY_TOGGLES: {}, PANEL_ROOT: {getElementById: id => els[id] || null}, String,
        config: {playstyle: 'aggressive', fourpc_mode: 'ffa', multiple_lines: 4, maia2_oppo_elo: 1800},
        tb_show: () => 'engine', apply_search_mode_ui() {}, mark_autoplay_overridden() {}});
    vm.runInContext(sync_quick_settings_src, c);
    c.sync_quick_settings();
    const got = ['qs_playstyle', 'qs_tb_show', 'qs_fourpc_mode', 'qs_lines', 'qs_maia2_oppo'].map(id => String(els[id].value));
    ok('all five rows follow config', got.join() === 'aggressive,engine,ffa,4,1800', got);
}
// ---- audit 3.1.328 OPT-4, superseded: the Playstyle row no longer follows Multi Lines ----
// A chosen style raises the search to two lines itself (style_needs_lines), so the row shows at the
// default of one line and the Lines stepper has nothing to show or hide.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = src.indexOf("['qs_lines', 'multiple_lines', v => parseInt(v) || 1],"), b = src.indexOf('if (is_remote() && (', a);
    ok('the qs_lines change handler re-searches at the new width and leaves the Playstyle row alone',
       /if \(key === 'multiple_lines'\) search_again_at_new_width\(\);/.test(src.slice(a, b)) && !/update_playstyle_row/.test(src.slice(a, b)));
}
// ---- audit 3.1.328 OPT-5: the Tablebase Display row follows the Tablebase toggle ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const update_tb_show_row_src = declSrc(src, 'update_tb_show_row') + '\n';
    const row = {style: {display: 'none'}};
    const c = vm.createContext({PANEL_ROOT: {getElementById: () => row}, config: {tablebase: true}});
    vm.runInContext(update_tb_show_row_src, c);
    c.update_tb_show_row(); const on = row.style.display;
    c.config.tablebase = false; c.update_tb_show_row();
    ok('the row shows with Tablebase on and hides with it off', on === '' && row.style.display === 'none', [on, row.style.display]);
    ok('the panel toggle and the storage listener both update it',
       /request_tablebase\(last_eval\.fen\);\s*update_tb_show_row\(\);/.test(src) && /if \(key === 'tablebase'\) \{ tablebase_data = null; update_tb_show_row\(\); \}/.test(src));
}
// ---- audit 3.1.328 OPT-6: the Elo label keeps the cap in a translated panel ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const paint_elo_slider_src = declSrc(src, 'paint_elo_slider') + '\n';
    const label = {textContent: ''}, slider = {value: '0'};
    const de = {'panel.off_full_strength': 'Aus / Volle Stärke', 'panel.full_strength': 'Volle Stärke'};
    const c = vm.createContext({PANEL_ROOT: {getElementById: id => (id === 'qs_elo' ? slider : label)}, config: {engine: 'sf'}, elo_stops: () => [0, 1500, 3190, 3200], FULL_STRENGTH_ELO: 3200,
        i18n: (k, d) => de[k] || d});
    vm.runInContext(paint_elo_slider_src, c);
    c.paint_elo_slider(); const off = label.textContent;
    slider.value = '3'; c.paint_elo_slider(); const full = label.textContent;
    slider.value = '1'; c.paint_elo_slider();
    ok('the label is translated in code: Off, the engine max, and a cap shows its number',
       off === 'Aus / Volle Stärke' && full === '3190+ / Volle Stärke' && String(label.textContent) === '1500', [off, full, label.textContent]);
    ok('the span carries no data-i18n for apply() to overwrite, and a language apply repaints it',
       /<span id="qs_elo_val">/.test(html) && /MephistoI18n\.apply\(PANEL_ROOT\);\s*sync_elo_slider\(\);/.test(src));
}
// ---- audit 3.1.328 OPT-7: a rebuilt English panel drops a translated table still in memory ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const m = /const wantLang = config\.language \|\| MephistoI18n\.DEFAULT_LANG;\s*if \((.*)\) \{\s*load_language\(wantLang\)/.exec(src);
    const cond = (language, lang) => vm.runInNewContext(`const wantLang = config.language || MephistoI18n.DEFAULT_LANG; ${m[1]}`,
        {config: {language}, MephistoI18n: {DEFAULT_LANG: 'en', lang}});
    ok('English config with a German table in memory reloads English; English over English does nothing; German loads',
       !!m && cond(undefined, 'de') === true && cond(undefined, 'en') === false && cond('de', 'en') === true, m && m[1]);
}
// ---- audit 3.1.328 OPT-8: clearing a hotkey removes its hint from the panel ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const annotate_hotkey_labels_src = declSrc(src, 'annotate_hotkey_labels') + '\n';
    const removed = [];
    const hk = {remove: () => removed.push('row')}, barHk = {remove: () => removed.push('bar')};
    const label = {querySelector: (s) => (s === '.qs-hk' ? hk : null)};
    const input = {closest: () => ({querySelector: () => label})};
    const btn = {dataset: {baseTitle: 'Minimise'}, title: 'Minimise (M)', querySelector: (s) => (s === '.mephisto-bar-hk' ? barHk : null)};
    const c = vm.createContext({MephistoConfig: {hotkeys: () => ({autoplay: '', compact: '', minimize: ''})}, HOTKEY_TOGGLES: {autoplay: 'qs_autoplay'},
        PANEL_ROOT: {getElementById: () => input, querySelector: (s) => (s === '.mephisto-overlay-min' ? btn : null)}, hotkey_pretty: k => k});
    vm.runInContext(annotate_hotkey_labels_src, c);
    c.annotate_hotkey_labels();
    ok('the row hint and the title-bar hint go, and the button title loses its key', removed.join() === 'row,bar' && btn.title === 'Minimise', [removed, btn.title]);
}
// ---- NATIVE-3: the native analyse carries its MultiPV ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('NATIVE-3: a native analyse sends the width its configure pushes',
       /native_send\('analyse', \{fen, time, moves, depth, nodes, multipv: remote_multipv_set \?\? undefined\}/.test(src));
    const host = fs.readFileSync(ROOT + '/native-host/uci-native-host.py', 'utf8');
    const ana = host.slice(host.indexOf('def do_analyse'), host.indexOf('def do_configure'));
    const conf = host.slice(host.indexOf('def do_configure'), host.indexOf('def do_configure') + 1500);
    ok('NATIVE-3: the host stores the request width under request_lock, where it numbers the search',
       /request_id = request_counter[\s\S]{0,700}?engine_options\['MultiPV'\] = data\['multipv'\][\s\S]{0,80}?# BEFORE the engine lock/.test(ana));
    ok('NATIVE-3: a configure marks only the search it stops, and an unchanged one stops nothing',
       !/request_counter \+= 1/.test(conf) && /configure_cut = stale/.test(conf)
       && /with request_lock:[\s\S]{0,200}?if all\(k in engine_options and engine_options\[k\] == v/.test(conf)
       && /configure_cut is analysis/.test(ana));
}
// ---- NATIVE-11: native Fairy refuses the four python-chess-less variants with its own line ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const helpers = ['err_line', 'err_code_line', 'err_fail'].map(n => declSrc(src, n)).join('\n');
    const a = src.indexOf('const NATIVE_BOARDLESS_VARIANTS');
    const fn = src.slice(a, src.indexOf('\n    if (uses_cloud()) {', a));
    const c = vm.createContext({console, sent: []});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    c.MephistoI18n.setFallback(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8')));
    vm.runInContext(`var remote_multipv_set = null; var config = {engine: 'fairy-native', variant: 'duck'}, premove_tracker = {fen: ''}, turn = 'w', board = null;
        const i18n = (k, d) => MephistoI18n.t(k, d);
        function uses_native() { return true; } function our_side() { return 'white'; } function on_native_info() {}
        function native_send(cmd, data) { sent.push([cmd, data]); return Promise.resolve({ok: true}); }
        ${helpers}
        ${fn}
    }`, c);
    const run = async (variant) => {
        c.sent.length = 0;
        vm.runInContext(`config.variant = ${JSON.stringify(variant)}`, c);
        try { await vm.runInContext(`request_remote_analysis('8/8/8/8/8/8/8/8 w - - 0 1', 500)`, c); return null; }
        catch (e) { return e; }
    };
    (async () => {
        const duck = await run('duck'), sei = await run('seirawan');
        const line = vm.runInContext('err_code_line', c)(duck);
        ok('NATIVE-11: Duck on the native Fairy throws MPH-E08 before any request, naming the variant',
           duck && duck.code === 'MPH-E08' && c.sent.length === 0 && /^MPH-E08: The native Fairy-Stockfish cannot analyse Duck:/.test(line), [duck && duck.message, line]);
        ok('...Seirawan the same, by its dropdown label', sei && sei.code === 'MPH-E08' && /Seirawan/.test(sei.message), sei && sei.message);
        const atomic = await run('atomic');
        ok('...a variant python-chess has still goes to the host', atomic === null && c.sent.length === 1 && c.sent[0][0] === 'analyse', [atomic && atomic.message, c.sent.length]);
        vm.runInContext(`config.engine = 'sf-native'`, c);
        const sfDuck = await run('duck');
        ok('...and only the Fairy host is refused here', sfDuck === null && c.sent.length === 1, sfDuck && sfDuck.message);
        const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
        ok('...the line is translated: err.E08 is in en.json with the {variant} slot', /\{variant\}/.test(en['err.E08'] || ''));
    })();
}
// ---- audit 3.1.329 PLAY-1: a book or tablebase move leaves Err Like Your Rating's rolled error owed ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(s, n) + '\n';
    const c = vm.createContext({console: {log() {}, warn() {}}, Math, Date, Map, String, parseInt, Number, Infinity});
    // humanize_pick, real, with Err Like Your Rating's real debt arithmetic; the roll is stubbed to a
    // mistake (class 3) on the second line, which is what Humanize would have played
    vm.runInContext(`var config = {humanize: true, variant: 'chess', maia3_elo: 1500, engine: 'stockfish'};
        var turn = 'w', last_our_eval = null, humanize_roll = {r: 50}, hz_match_state = null, hz_think_rhythm = null;
        var last_eval = {fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 12', lastMove: 'e7e6',
            lines: [{move: 'g1f3', pv: 'g1f3', score: 30}, {move: 'a2a3', pv: 'a2a3', score: -150}]};
        const HZ_WIN_CP = 300, HZ_PUNISH_CP = 200, HZ_MATCH_DEFAULT = true, ONE_PASS_ENGINES = [], HUMAN_TIME_MEAN = {};
        ${declSrc(s, 'HZ_MATCH_LABEL')}
        ${declSrc(s, 'HZ_DEBT_PAY')}
        ${fnS('hz_match_with_debt')}${fnS('hz_match_settle')}
        function line_cp_ours(l) { return l.score; } function win_percent(cp) { return 50 + cp / 10; }
        function Chess() { return {moves: () => ['a', 'b']}; }
        function first_move() { return false; } function in_opening() { return false; } function hz_opening_ok() { return true; }
        function premove_reply_playable() { return true; } function humanize_rates_now() { return {}; } function hz_maia_probs() { return null; }
        function humanize_flag(k, d) { return d; } function humanize_thresholds() { return {blunder: 1000, inaccuracy: 50, fourth: 20}; }
        function hz_natural_hang() { return true; } function hz_hangs() { return false; } function hz_exposure() { return null; }
        function hz_win_floor() { return -Infinity; } function hz_mate_in() { return null; } function hz_simplify_hold() { return false; }
        function humanize_target() { return null; } function humanize_game_run() { return null; } function is_one_pass() { return false; }
        function humanize_tc_inputs() { return null; } function hz_match_shares() { return [0.5, 0.2, 0.15, 0.1, 0.05]; }
        function hz_punish_keep() { return 1; } function hz_type_classifier() { return null; } function hz_type_mix() { return null; }
        function hz_hidden_of() { return false; } function hz_drop_class() { return 3; } function complexity_k() { return 1; }
        function clock_budget_ms() { return null; } function hz_clock_rail(t) { return t; } function in_time_trouble() { return false; }
        function hz_match_pick(cands) { return {cand: cands[1], rolled: 3, played: 3}; }
        ${fnS('humanize_pick')}`, c);
    const run = (decided) => { vm.runInContext('hz_match_state = null', c); const p = vm.runInContext(`humanize_pick('g1f3', ${decided})`, c); return {p, debt: vm.runInContext('hz_match_state.debt', c)}; };
    const free = run(false), book = run(true);
    ok('PLAY-1 control: with no book move the rolled mistake is played and paid', free.p.move === 'a2a3' && free.p.category === 'mistake' && free.debt[3] < 0, [free.p.move, free.p.category, free.debt]);
    ok('PLAY-1: when a book or tablebase move will be played, the mistake is owed (debt up), not booked as played',
       Math.abs(book.debt[3] - 0.1) < 1e-9 && book.debt[2] > 0 && book.debt[4] > 0, book.debt);
    ok('...no deviation and no error label for that move', book.p.move === 'g1f3' && book.p.category === 'top engine', [book.p.move, book.p.category]);
    ok('...wired: on_engine_best_move tells humanize_pick when book or tablebase wins',
       /const pick = humanize_pick\(best, !!\(tb_ok \|\| book_ok\)\);\s*if \(tb_ok \|\| book_ok\) pick\.move = played;/.test(s));
}
// ---- audit 3.1.329 PLAY-3: a re-sent move is counted once in Session Stats ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const request_automove_src = declSrc(s, 'request_automove') + '\n';
    const clr = s.indexOf('if (fen !== session_counted_fen) session_counted_fen = null;');   // keyed on itself since audit 3.1.330 PLAYB-2
    const c = vm.createContext({console: {log() {}}, Date, Number, Math, counted: [], sent: []});
    vm.runInContext(`var setup_fen = null, config = {}, last_eval = {fen: 'P w'}, analysed_push_key = 'k', our_turn_at = 0, session_counted_fen = null;
        const bgTrace = () => {}; const our_side = () => 'white'; const safe_deselect_square = () => null;
        const fresh_timing = () => ({think_time: 500}); const move_situation = () => '';
        const session_note_move = (ms) => counted.push(ms); const send_to_active_tab = (m) => sent.push(m);
        function new_pos(fen) { ${clr > 0 ? s.slice(clr, s.indexOf('\n', clr)) : ''}
            last_eval = {fen}; }
        ${request_automove_src}`, c);
    vm.runInContext(`request_automove('e2e4'); new_pos('P w'); request_automove('e2e4', 800); request_automove('e2e4')`, c);
    ok('PLAY-3: the same position\'s move sent three times (a resume, a re-push) is sent each time but counted once',
       c.sent.length === 3 && c.counted.length === 1 && c.counted[0] === 500, {sent: c.sent.length, counted: c.counted});
    vm.runInContext(`new_pos('Q b'); new_pos('R w'); request_automove('g1f3')`, c);
    ok('...the next position of ours counts again', c.counted.length === 2, c.counted);
    vm.runInContext(`new_pos('S b'); new_pos('P w'); request_automove('e2e4')`, c);
    ok('...and a position repeated after others (a new game from the same start) counts again', c.counted.length === 3, c.counted);
    ok('...wired: on_new_pos clears the key only for a different position, after the misread return',
       clr > s.indexOf("return;   // deliberately WITHOUT promoting incoming_push_key") && clr > s.indexOf('function on_new_pos(')
       && clr < s.indexOf('last_eval = {fen, activeLines: 0'));
}
// ---- audit 3.1.329 OPT-1: a Settings-page Four-player Mode / Help Mode / Autoplay change re-analyses the 4PC board ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({JSON, console: {log() {}, warn() {}}, listener: null, pushed: 0, asked: 0,
        chrome: {storage: {onChanged: {addListener(f) { c.listener = f; }}}}});
    vm.runInContext(`var config_watch_on = false, PANEL_BOOTED = true, resync_after_config_change = false, fen_request_inflight = false, setup_fen = null;
        var config = {fourpc_mode: 'auto', help_mode: false, autoplay: true, manual_mode: false, clock_mode: false}, last_eval = {fen: 'X'}, fourpc_last = 'FEN4';
        const LIVE_CONFIG_KEYS = ['fourpc_mode', 'help_mode', 'autoplay', 'manual_mode', 'clock_mode'];
        function panel_reload() {} function reload_after_reset() {} function request_clear_hint() {} function abandon_search() {}
        function sync_quick_settings() {} function keep_alive() {} function keep_alive_wanted() { return false; }
        function push_config() { pushed++; } function request_fen() { asked++; } function on_new_pos() {}
        ${(declSrc(s, 'watch_config_changes') + '\n')}
        watch_config_changes();`, c);
    const change = (key, v) => {
        vm.runInContext(`fourpc_last = 'FEN4'`, c);
        c.listener({[key]: {newValue: JSON.stringify(v), oldValue: JSON.stringify(vm.runInContext(`config.${key}`, c))}}, 'local');
        return vm.runInContext('fourpc_last', c);
    };
    const got = {mode: change('fourpc_mode', 'ffa'), help: change('help_mode', true), auto: change('autoplay', false)};
    ok('OPT-1: Four-player Mode, Help Mode and Autoplay changed on the Settings page clear the 4PC dedupe, so the board on screen is analysed again',
       got.mode === '' && got.help === '' && got.auto === '' && c.pushed === 3, {got, pushed: c.pushed});
    ok('...an unrelated live key leaves it alone', change('clock_mode', true) === 'FEN4');
}
// ---- audit 3.1.329 ENGINE-2: a stop charged during a load is not written off at readyok ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = psrc.indexOf('function on_engine_response(message) {');
    const head = psrc.slice(i, psrc.indexOf('last_info_at = Date.now();   // the panel is HEARING', i));
    const a = psrc.indexOf('chrome.runtime.onMessage.addListener((msg) => {\n    if (!PANEL_BOOTED || !msg || !msg.fromOffscreen) return;');
    const lsn = psrc.slice(a, psrc.indexOf('\n});\n', a) + 4);
    const run = (frames, opts) => {
        let now = 0;
        const c = vm.createContext({console: {log() {}, warn() {}}, Date: {now: () => now}, setNow: (t) => { now = t; }});
        vm.runInContext(`var pending_stops = 0, stop_charged_at = 0, search_active = false, last_info_at = 0, one_pass_owed = 0, passed = [];
            var engine_loading_since = 0, listener = null; const ENGINE_LOAD_GRACE_MS = 60000;
            const STOP_FLUSH_MS = 1500, PANEL_BOOTED = true, ENGINE_CLIENT = '7';
            function maia2_client() { return '7:m2'; } function bench_client() { return '7:bn'; }
            function is_remote() { return false; } function is_one_pass() { return ${!!opts.onePass}; } function note_unsupported_variant() {}
            function download_progress_text() { return null; } function update_best_move() {} function on_engine_error() {}
            const chrome = {runtime: {onMessage: {addListener: (f) => { listener = f; }}}};
            ${head} passed.push(message); }
            ${lsn}
            function abandon() { if (search_active) { pending_stops++; stop_charged_at = Date.now(); } search_active = false; }
            function go() { search_active = true; if (is_one_pass()) one_pass_owed++; }`, c);
        vm.runInContext(opts.load ? 'engine_loading_since = Date.now(); go();' : 'go();', c);   // (load starts,) go A
        c.setNow(200); vm.runInContext('abandon(); go();', c);                            // re-search: stop + go A2 queued
        for (const [t, f] of frames) { c.setNow(t); vm.runInContext('listener', c)(Object.assign({fromOffscreen: true, clientId: '7'}, f)); }
        return vm.runInContext('passed', c);
    };
    const L = (line) => ({kind: 'line', line});
    // a Maia adapter answers isready inside the flush, so readyok reaches the panel before 'ready'
    const sync = run([[3000, L('readyok')], [3001, {kind: 'ready'}], [3010, L('info depth 1 score cp 0 nodes 1 pv a2a3')],
                      [3011, L('bestmove a2a3')], [3200, L('info depth 1 score cp 30 nodes 1 pv e2e4')], [3201, L('bestmove e2e4')]],
                     {load: true, onePass: true});
    ok('ENGINE-2: readyok 2.8 s after a stop charged mid-load does not write the stop off; the stopped bestmove is eaten',
       JSON.stringify(sync) === JSON.stringify(['info depth 1 score cp 30 nodes 1 pv e2e4', 'bestmove e2e4']), sync);
    // a WASM Stockfish: 'ready' first, readyok only after a slow ucinewgame (hash clear)
    const slow = run([[3000, {kind: 'ready'}], [5000, L('readyok')], [5010, L('info depth 1 nodes 0')],
                      [5011, L('bestmove a2a3')], [5400, L('info depth 9 nodes 90000')], [5401, L('bestmove e2e4')]], {load: true});
    ok('...and a readyok that comes 2 s after ready does not either',
       JSON.stringify(slow) === JSON.stringify(['info depth 9 nodes 90000', 'bestmove e2e4']), slow);
    // no load: a stop that will never be flushed is still written off on time
    const dead = run([[2000, L('info depth 3 nodes 900')], [2001, L('bestmove d2d4')]], {load: false});
    ok('...while a stop owed with no load running is still written off after STOP_FLUSH_MS',
       JSON.stringify(dead) === JSON.stringify(['info depth 3 nodes 900', 'bestmove d2d4']), dead);
}
// ---- audit 3.1.329 ENGINE-3: a page-read Maia-2 opponent rating stays in its own panel ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('function set_maia2_oppo('), b = psrc.indexOf('\n}\n', a) + 3;
    // Two panels sharing one config store. The other panel's live-config listener adopts a stored
    // maia2_oppo_elo, abandons and re-asks its page, whose push carries ITS opponent's rating.
    const store = {}, writes = [], panels = [];
    const mkPanel = (name, pageRating) => {
        const p = {name, pageRating, abandons: 0, sent: []};
        p.c = vm.createContext({config: {engine: 'maia2', maia2_oppo_elo: 1500}, PANEL_ROOT: null, last_eval: {fen: 'x'},
            MephistoConfig: {set: (k, v) => { if (store[k] === v) return; store[k] = v; writes.push([name, v]); queue.push([name, k, v]); }},
            send_engine_uci: (l) => p.sent.push(l), abandon_search: () => { p.abandons++; }, push_config() {},
            maia2_oppo_from_page: false, show_maia2_oppo_source() {}});
        vm.runInContext(psrc.slice(a, b), p.c);
        p.pagePush = () => vm.runInContext(`set_maia2_oppo(${pageRating}, false)`, p.c);
        panels.push(p); return p;
    };
    const queue = [];
    const A = mkPanel('A', 1600), B = mkPanel('B', 2000);
    A.pagePush(); B.pagePush();
    for (let i = 0; queue.length && i < 50; i++) {
        const [from, k, v] = queue.shift();
        for (const p of panels) if (p.name !== from) {
            vm.runInContext(`config.${k} = ${JSON.parse(v)}`, p.c); p.abandons++; p.pagePush();   // adopt, abandon, re-ask the page
        }
    }
    ok('ENGINE-3: two Maia-2 panels with different page ratings write nothing to the shared store and stop re-searching',
       writes.length === 0 && queue.length === 0 && A.abandons === 1 && B.abandons === 1, {writes: writes.length, A: A.abandons, B: B.abandons});
    ok('...each panel keeps its own opponent\'s rating and tells its net',
       vm.runInContext('config.maia2_oppo_elo', A.c) === 1600 && vm.runInContext('config.maia2_oppo_elo', B.c) === 2000
       && A.sent.join() === 'setoption name OppoElo value 1600' && B.sent.join() === 'setoption name OppoElo value 2000', [A.sent, B.sent]);
    vm.runInContext('set_maia2_oppo(1750)', A.c);   // typed into the box
    ok('...a rating typed into the box is still stored', store.maia2_oppo_elo === '1750', store);
    ok('...the page path passes store=false and the box path stores',
       /response\.oppRating > 0\) set_maia2_oppo\(response\.oppRating, false\);/.test(psrc)
       && /box\.addEventListener\('change', \(\) => set_maia2_oppo\(parseInt\(box\.value\) \|\| 1500\)\);/.test(psrc));
}
// ---- audit 3.1.329 PAGE-6: the clipboard fallback never writes into the site's DOM ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const copy_text_src = declSrc(src, 'copy_text') + '\n';
    const run = async (inPage, panelOpen) => {
        const site = [], shadow = [];
        const mkHost = (log) => ({activeElement: null, appendChild: (n) => { log.push(n.value); n.remove = () => {}; }});
        const document = {createElement: () => ({style: {}, focus() {}, select() {}}), execCommand: () => true, activeElement: null};
        document.body = mkHost(site);
        const c = vm.createContext({document, navigator: {clipboard: {writeText: async () => { throw new Error('denied'); }}},
            IS_CONTENT_SCRIPT: inPage});
        c.PANEL_ROOT = panelOpen ? mkHost(shadow) : document;
        vm.runInContext(copy_text_src, c);
        const okd = await c.copy_text('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
        return {okd, site, shadow};
    };
    (async () => {
        const inPage = await run(true, true), noRoot = await run(true, false), popup = await run(false, false);
        ok('PAGE-6: in-page the fallback textarea goes into the panel root, never the site body',
           inPage.okd === true && inPage.site.length === 0 && inPage.shadow.length === 1, inPage);
        ok('PAGE-6: in-page with no panel root the fallback is skipped', noRoot.okd === false && noRoot.site.length === 0, noRoot);
        ok('PAGE-6: the toolbar popup still falls back on its own document', popup.okd === true && popup.site.length === 1, popup);
    })();
}
// ---- audit 3.1.329 NATIVE-1 (= CLICK-1 = SYS-2): the HTTP Remote Engine never gets the hour-long rail, and nodes reach it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the real budget lines of on_new_pos's remote branch, from the Analysis Limit read to the cap
    const a = psrc.indexOf('        const limit = open_ended ? analysis_limit_value('), b = psrc.indexOf('        const posKey = ', a);
    const src_ANALYSIS_LIMIT_MAX = declsOf(psrc, ['ANALYSIS_LIMIT_MAX', 'ANALYSIS_LIMIT_MODES', 'analysis_limit_value']) + '\n';
    const nm = (psrc.match(/const (NATIVE_MAX_RT|REMOTE_HTTP_MAX_RT) = \d+;/g) || []).join(' ');   // the caps the lines below read
    const c = vm.createContext({});
    vm.runInContext(`var config = {}; const NATIVE_ENGINES = ['sf18-native', 'rodent-native'];
        function uses_native() { return NATIVE_ENGINES.includes(config.engine); }
        ${nm} ${src_ANALYSIS_LIMIT_MAX}
        function budget(open_ended, movetime, want_multipv) { ${psrc.slice(a, b)} return {rt, limit_nodes, limit_depth}; }`, c);
    const run = (cfg, open_ended, movetime = 300, mpv = 1) => {
        c.config = Object.assign({analysis_limit_mode: 'time', analysis_limit: 61}, cfg);
        vm.runInContext('config = this.config', c);
        return vm.runInContext(`budget(${open_ended}, ${movetime}, ${mpv})`, c);
    };
    ok('HTTP remote, Autoplay off / Help / Manual (open-ended), no limit: searches the move budget, not 3600000',
       run({engine: 'remote'}, true).rt === 300, run({engine: 'remote'}, true));
    ok('...with an Analysis Limit in time, that limit', run({engine: 'remote', analysis_limit: 10}, true, 300).rt === 10000);
    const n = run({engine: 'remote', analysis_limit_mode: 'nodes', analysis_limit: 1}, true);
    ok('...with an Analysis Limit in nodes, the nodes are worked out for the request', n.limit_nodes === 1000000, n);
    ok('a native host on the same rail keeps its streamed, capped budget (NATIVE_MAX_RT)',
       run({engine: 'sf18-native'}, true).rt === vm.runInContext('NATIVE_MAX_RT', c));
    ok('the HTTP remote with Autoplay on our turn is unchanged: the move budget', run({engine: 'remote'}, false, 1200).rt === 1200);
    // the HTTP request itself carries `nodes` (remote-engine.py reads it: nodes > depth > time)
    const request_remote_analysis_src = declSrc(psrc, 'request_remote_analysis') + '\n';
    const rc = vm.createContext({posted: []});
    vm.runInContext(`var config = {engine: 'remote'}; var remote_multipv_set = null;
        function uses_native() { return false; } function uses_cloud() { return false; }
        async function call_backend(url, data) { posted.push([url, data]); return {}; }
        function parse_backend_json(x) { return x; } function remote_engine_options() { return {}; }
        ${request_remote_analysis_src}`, rc);
    (async () => {
        await vm.runInContext(`request_remote_analysis('startfen', 25000, 'e2e4', null, 2000000)`, rc);
        const [url, body] = rc.posted[0] || [];
        ok('NATIVE-1: the Remote Engine /analyse request sends the Analysis Limit nodes',
           url === 'http://localhost:9090/analyse' && body.nodes === 2000000 && body.time === 25000 && body.moves === 'e2e4', body);
    })().catch(e => { fails++; console.log('FAIL NATIVE-1 request check threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.329 ENGINE-1 (= CLICK-2): no Remote Engine fetch outlives Chrome's 30 s worker fetch limit ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    // 1. the budget: the real lines of on_new_pos's remote branch
    const a = psrc.indexOf('        const limit = open_ended ? analysis_limit_value('), b = psrc.indexOf('        const posKey = ', a);
    const src_ANALYSIS_LIMIT_MAX = declsOf(psrc, ['ANALYSIS_LIMIT_MAX', 'ANALYSIS_LIMIT_MODES', 'analysis_limit_value']) + '\n';
    const consts = (psrc.match(/const (NATIVE_MAX_RT|REMOTE_HTTP_MAX_RT) = \d+;/g) || []).join(' ');
    const c = vm.createContext({});
    vm.runInContext(`var config = {}; const NATIVE_ENGINES = ['sf18-native'];
        function uses_native() { return NATIVE_ENGINES.includes(config.engine); }
        ${consts} ${src_ANALYSIS_LIMIT_MAX}
        function budget(open_ended, movetime, want_multipv) { ${psrc.slice(a, b)} return rt; }`, c);
    const rt = (cfg, open_ended, movetime = 300) => {
        c.config = Object.assign({analysis_limit_mode: 'time', analysis_limit: 61}, cfg);
        return vm.runInContext(`budget(${open_ended}, ${movetime}, 1)`, c);
    };
    const all = [rt({engine: 'remote', analysis_limit: 60}, true), rt({engine: 'remote', analysis_limit: 31}, true),
                 rt({engine: 'remote', analysis_limit_mode: 'nodes', analysis_limit: 30}, true),
                 rt({engine: 'remote', analysis_limit_mode: 'depth', analysis_limit: 40}, true),
                 rt({engine: 'remote'}, false, 45000), rt({engine: 'remote'}, true, 45000)];
    ok('HTTP remote: every request is asked for at most 25 s (time limit 60/31 s, nodes, depth, a 45 s paced think)',
       all.every(v => v === 25000), all);
    ok('...a short one is left alone', rt({engine: 'remote', analysis_limit: 10}, true) === 10000 && rt({engine: 'remote'}, false, 1200) === 1200);
    ok('...and a native host (which streams, over a Port) keeps its own minute for a typed limit',
       rt({engine: 'sf18-native', analysis_limit: 60}, true) === 60000);
    // 2. the worker relay times out on a server that holds the request, before Chrome would end the worker
    const w = bsrc.indexOf('if (msg.backendFetch)'), we = bsrc.indexOf('return true;\n  }', w) + 16;
    const body = bsrc.slice(w, we).replace(/const BACKEND_TIMEOUT_MS = \d+;/, 'const BACKEND_TIMEOUT_MS = 300;');
    const http = require('http');
    const held = [];
    const server = http.createServer((req, res) => { held.push(res); }).listen(0, '127.0.0.1');
    const panel = vm.createContext({sent: [], answer: null, TypeError, Error, console});
    panel.self = panel;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), panel);
    panel.MephistoI18n.setFallback(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8')));
    const e1 = psrc.indexOf('const err_line = '), e2 = psrc.indexOf('\n};\n', psrc.indexOf('const err_fail = ', e1)) + 4;
    const call_backend_src = declSrc(psrc, 'call_backend') + '\n';
    vm.runInContext(`var chrome = {runtime: {sendMessage: async m => { sent.push(m); return answer; }}};` + psrc.slice(e1, e2) + call_backend_src, panel);
    server.on('listening', () => (async () => {
        const port = server.address().port;
        // the relay only takes its four URLs: point the 9090 /analyse entry at the held server
        const wb = body.replace("'http://localhost:9090/analyse'", `'http://127.0.0.1:${port}/analyse'`);
        const wc = vm.createContext({fetch, AbortSignal, TypeError, String, JSON});
        vm.runInContext(`function handle(msg) { return new Promise(res => { const sendResponse = res; (() => { ${wb} })(); }); }`, wc);
        const t0 = Date.now();
        let noAnswer;
        const r = await Promise.race([
            vm.runInContext(`handle({backendFetch: {url: 'http://127.0.0.1:${port}/analyse', data: {fen: 'f', time: 25000}}})`, wc),
            new Promise(res => { noAnswer = setTimeout(() => res('no answer after 3 s'), 3000); })]);
        clearTimeout(noAnswer);
        ok('worker: a backend that holds the request is answered with timedOut, not left open', r && r.timedOut === true && r.unreachable === false && Date.now() - t0 < 2500, r);
        // 3. the panel turns that into a coded, translated line instead of Chrome's raw text
        panel.answer = r && typeof r === 'object' ? r : {timedOut: true, ms: 28000, error: 'x'};
        let err; try { await vm.runInContext(`call_backend('http://localhost:9090/analyse', {})`, panel); } catch (e) { err = e; }
        const line = err && vm.runInContext('err_code_line', panel)(err);
        ok('panel: a timed-out relay is MPH-E09 naming remote-engine.py',
           err && err.code === 'MPH-E09' && /^MPH-E09: remote-engine\.py did not answer within \d+ seconds/.test(line || ''), [err && err.message, line]);
    })().catch(e => { fails++; console.log('FAIL ENGINE-1 relay checks threw: ' + (e && e.stack || e)); })
        .finally(() => { held.forEach(res => res.destroy()); server.close(); server.closeAllConnections?.(); }));
}
// ---- NATIVE-7 (audit 3.1.329): the Fairy net fetch skips exactly the variants the panel refuses natively ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const decl = src.slice(src.indexOf('const NATIVE_BOARDLESS_VARIANTS'), src.indexOf('};', src.indexOf('const NATIVE_BOARDLESS_VARIANTS')) + 1);
    const panel = Object.keys(vm.runInNewContext('(' + decl.slice(decl.indexOf('{')) + ')')).sort();
    // the fetcher asks python-chess, as the host does; run it when this machine can (python3 + chess)
    const py = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('f', sys.argv[1]); f = importlib.util.module_from_spec(spec); spec.loader.exec_module(f)
if f.chess is None: print('NOCHESS'); sys.exit(0)
m = json.load(open(sys.argv[2]))
print(json.dumps(sorted(n.split('-', 1)[0] for n, e in m['files'].items() if e['dir'] == f.FAIRY_DIR and not f.native_usable(n)), separators=(',', ':')))`;
    const r = require('child_process').spawnSync('python3', ['-I', '-B', '-c', py, ROOT + '/native-host/fetch-fairy-nets.py', ROOT + '/src/offscreen/engine-assets.json'], {encoding: 'utf8'});
    const out = (r.stdout || '').trim();
    if (r.error || out === 'NOCHESS') console.log('ok   NATIVE-7: skipped (no python3 with python-chess here)');
    else ok('NATIVE-7: the nets the fetcher skips are exactly the variants the panel refuses for the native Fairy (MPH-E08)',
            r.status === 0 && out === JSON.stringify(panel), [out, panel, (r.stderr || '').slice(-200)]);
    ok('...and the four are not empty (a renamed declaration would make this check vacuous)', panel.length === 4, panel);
}
// ---- X1-5: a Manual Mode change (panel switch or Settings page) clears the 4PC dedupe, so the held position is played ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the gate this depends on: Manual Mode holds the 4PC automove
    ok('X1-5: the 4PC automove is gated on Manual Mode', /if \(ours && config\.autoplay && !config\.help_mode && !config\.manual_mode\) request_automove_4pc\(best\);/.test(s));
    const c = vm.createContext({JSON, console: {log() {}, warn() {}}, listener: null,
        chrome: {storage: {onChanged: {addListener(f) { c.listener = f; }}}}});
    vm.runInContext(`var config_watch_on = false, PANEL_BOOTED = true, resync_after_config_change = false, fen_request_inflight = false, setup_fen = null;
        var config = {manual_mode: true}, last_eval = {fen: 'X'}, fourpc_last = 'FEN4';
        const LIVE_CONFIG_KEYS = ['manual_mode'];
        function panel_reload() {} function reload_after_reset() {} function request_clear_hint() {} function abandon_search() {}
        function sync_quick_settings() {} function keep_alive() {} function keep_alive_wanted() { return false; }
        function push_config() {} function request_fen() {} function on_new_pos() {}
        ${(declSrc(s, 'watch_config_changes') + '\n')}
        watch_config_changes();`, c);
    c.listener({manual_mode: {newValue: 'false', oldValue: 'true'}}, 'local');
    ok('X1-5: Manual Mode switched off on the Settings page clears the 4PC dedupe', vm.runInContext('fourpc_last', c) === '', vm.runInContext('fourpc_last', c));
    // the panel's own switch: the same key list in the quick-settings change handler
    ok('...and the panel\'s Manual Mode switch does too',
       /if \(key === 'autoplay' \|\| key === 'help_mode' \|\| key === 'manual_mode'\) fourpc_last = '';/.test(s));
}
// ---- audit 3.1.330 SCRAPEB-1: a set-up start's en-passant square reaches the panel ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'); const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // the REAL fenToPuzString (content script) feeding the REAL parse_position_from_response (panel)
    const d0 = csrc.indexOf('const DEFAULT_POSITION ='), dEnd = csrc.indexOf(';', d0) + 1, f0 = csrc.indexOf('function fenToPuzString(fen)');
    const cc = vm.createContext({}); vm.runInContext(csrc.slice(d0, dEnd) + '\n' + (declSrc(csrc, 'fenToPuzString') + '\n'), cc);
    const puz = (fen) => vm.runInContext(`fenToPuzString(${JSON.stringify(fen)})`, cc);
    const c = vm.createContext({console}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/lru.min.js', 'utf8'), c);
    const a = psrc.indexOf('function apply_page_rights('), p0 = psrc.indexOf('function parse_position_from_response(');
    const i0 = psrc.indexOf('const INITIAL_PLACEMENT =');
    vm.runInContext(`var config = {variant: 'chess'}, fen_cache = new LRU(100), turn = 'w', detected_prefix = null;
        function i18n(k, d) { return d; } function set_detection_status() {}
        ${psrc.slice(i0, psrc.indexOf('\n', i0))}
        ${psrc.slice(a, psrc.indexOf('\n}\n', p0) + 3)}`, c);
    const parse = (start, sans) => { try { return vm.runInContext(`parse_position_from_response(${JSON.stringify('***livar***' + start + '&*****' + sans)}).fen`, c); } catch (e) { return 'threw ' + e.message; } };
    const EP = 'rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3';
    ok('SCRAPEB-1: a start with an ep square (White to move) reaches the panel with it', parse(puz(EP), '?') === EP, parse(puz(EP), '?'));
    ok('SCRAPEB-1: ...and the ep capture played from it replays instead of failing every scrape',
       parse(puz(EP), 'exf6*****') === 'rnbqkbnr/ppp1p1pp/5P2/3p4/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 3', parse(puz(EP), 'exf6*****'));
    const EPB = 'rnbqkbnr/pppp1ppp/8/8/3Pp3/8/PPP1PPPP/RNBQKBNR b KQkq d3 0 2';
    ok('SCRAPEB-1: Black to move with a rank-3 ep square too', parse(puz(EPB), '?') === EPB && /^rnbqkbnr\/pppp1ppp\/8\/8\/8\/3p4\//.test(parse(puz(EPB), 'exd3*****')), parse(puz(EPB), 'exd3*****'));
    ok('SCRAPEB-1: no ep field, or one that contradicts the turn, adds no lm- token',
       !puz('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3').includes('lm-')
       && !puz('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f3 0 3').includes('lm-'));
}
// ---- audit 3.1.330 PLAYA-1: no blind premove in Crazyhouse, where chess.js lists no drops ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (a, b) => { const i = psrc.indexOf(a), j = psrc.indexOf(b, i); return i < 0 || j < 0 ? '' : psrc.slice(i, j); };
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext("var config = {variant: 'crazyhouse'}; var premove_tracker = {fen: ''};"
        + cut('// Premove certification window.', 'function premove_reply_playable')
        + cut('function premove_is_safe', '\n// Don\'t wait for the opponent'), c);
    const run = (variant, expr) => vm.runInContext(`config.variant = ${JSON.stringify(variant)}; ${expr}`, c);
    // black is in check from a8 with one king step on the board, but a knight in hand could block on b8-g8
    const zh = 'R6k/6p1/8/8/8/8/8/K7[n] b - - 0 1', std = 'R6k/6p1/8/8/8/8/8/K7 b - - 0 1';
    ok('PLAYA-1: the check a drop could block is not "forced" for premove_is_safe in Crazyhouse',
       run('crazyhouse', `premove_is_safe(${JSON.stringify(zh)}, 'h8h7', 'a8a7')`) === false);
    ok('...the same board in standard chess still is', run('chess', `premove_is_safe(${JSON.stringify(std)}, 'h8h7', 'a8a7')`) === true);
    const line = JSON.stringify({pred: 'h8h7', reply: 'a8a7', depth: 13});
    ok('PLAYA-1: the only-legal-move bypass does not certify a shallow pair in Crazyhouse',
       run('crazyhouse', `premove_tracker.fen = ${JSON.stringify(zh)}; premove_certified(${line})`) === false);
    ok('...and still does in standard chess', run('chess', `premove_tracker.fen = ${JSON.stringify(std)}; premove_certified(${line})`) === true);
    // Qxb2+ (a capture) leaves Kxb2 as a true recapture; Qb2+ (no capture) leaves it as the lone board move
    const hr = (variant, fen) => run(variant, `premove_human_reflex(${JSON.stringify(fen)}, 'c2b2', 'a1b2')`);
    ok('PLAYA-1: a lone board reply is not a "forced" human reflex in Crazyhouse',
       hr('crazyhouse', '7k/8/8/8/8/8/2q5/K7 b - - 0 1') === false, hr('crazyhouse', '7k/8/8/8/8/8/2q5/K7 b - - 0 1'));
    ok('...it still is in standard chess', hr('chess', '7k/8/8/8/8/8/2q5/K7 b - - 0 1') === true);
    ok('...and a true recapture still is in Crazyhouse', hr('crazyhouse', '7k/8/8/8/8/8/1Pq5/K7 b - - 0 1') === true);
}
// ---- audit 3.1.330 PLAYA-2: a premove reply yields to the tablebase and the books ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({console: {log() {}, warn() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(`var config, premove_tracker, last_eval, premove_lines = 1, explorer_out_of_book = false, own_book = null,
        own_book_absent = false, player_book = null, detected_prefix = 'lc', sent = [];
        const PLAYER_BOOK_MIN = 2, TABLEBASE_MAX_MEN = 7, TABLEBASE_VARIANTS = ['chess', 'atomic', 'antichess'];
        var tablebase_max_men = () => TABLEBASE_MAX_MEN;
        var our_side = () => 'white', premove_certified = () => true, premove_is_safe = () => true,
            premove_human_reflex = () => true, request_automove = (m) => sent.push(m), request_double_premove = () => {},
            forced_premove_moves = () => [];`
        + ['premove_yields_to_book', 'premove_instant_reply', 'maybe_premove_forced_reply', 'tablebase_enabled',
           'piece_count', 'explorer_enabled', 'player_book_at'].map(fn).join('\n'), c);
    // white to reply after black's predicted Kg7: six men on the board
    const before = '6k1/8/8/8/8/8/5PPP/6K1 b - - 0 1', pred = 'g8g7', reply = 'h2h4';
    const set = (cfg, extra = '') => vm.runInContext(`config = Object.assign({premove: true, autoplay: true, variant: 'chess'}, ${JSON.stringify(cfg)});
        premove_tracker = {fen: ${JSON.stringify(before)}, moves: 'a b', lines: [{pred: '${pred}', reply: '${reply}'}], premoved: false};
        last_eval = {fen: ${JSON.stringify(before)}}; explorer_out_of_book = false; own_book = null; own_book_absent = false;
        player_book = null; sent = []; ${extra}`, c);
    const after = vm.runInContext(`(() => { const x = new Chess('chess', ${JSON.stringify(before)}); x.move('Kg7'); return x.fen(); })()`, c);
    const instant = () => vm.runInContext(`premove_instant_reply(${JSON.stringify(after)}, 'a b ${pred}')`, c);
    const queued = () => vm.runInContext(`maybe_premove_forced_reply(premove_tracker.lines[0]); sent.slice()`, c);
    set({tablebase: false});
    ok('PLAYA-2: with no book and no tablebase the certified reply still plays at once', instant() === reply, instant());
    set({tablebase: false});
    ok('...and is still queued as a site premove', JSON.stringify(queued()) === JSON.stringify([reply]), queued());
    set({tablebase: true});
    ok('PLAYA-2: Tablebase on at 7 men or fewer: no instant reply', instant() === null, instant());
    set({tablebase: true});
    ok('...and no site premove', queued().length === 0, queued());
    set({book_play: true});
    ok('PLAYA-2: the explorer book still in book holds the reply', instant() === null, instant());
    set({book_play: true}, 'explorer_out_of_book = true');
    ok('...and lets it through once the explorer latched out of book', instant() === reply, instant());
    set({book_play: true}, `explorer_out_of_book = true; own_book = {fen: 'x', moves: [{uci: 'e2e4', weight: 1}]}`);
    ok('PLAYA-2: an imported book that answered with moves holds the reply', instant() === null, instant());
    set({player_book: true}, `explorer_out_of_book = true; player_book = new Map([[${JSON.stringify(after.split(' ').slice(0, 2).join(' '))}, {h2h3: 3}]])`);
    ok('PLAYA-2: a Player Book hit for the position after the prediction holds the reply', instant() === null && queued().length === 0);
}
// ---- audit 3.1.330 PLAYA-5: explorer castling is stored as the engine writes it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    let answer = null;
    const c = vm.createContext({explorer_enabled: () => true, explorer_out_of_book: false, document: {hidden: false}, console: {warn() {}},
        config: {book_play: true}, explorer_wanted: null, explorer_data: null, explorer_error: null, explorer_empty_streak: 0,
        render_explorer: () => {}, own_book: null, BOOK_MIN_GAMES: 20, BOOK_MAX_LOSS: 40, player_book_pick: () => null, Math,
        chrome: {runtime: {lastError: null, sendMessage: (m, cb) => cb(answer)}}});
    vm.runInContext(fn('request_explorer') + fn('book_pick'), c);
    // the engine's own lines (as engine_line_scores reports them): O-O is its best move
    c.engine_line_scores = () => ({e1g1: 30, d2d3: 20});
    answer = {moves: [{uci: 'e1h1', san: 'O-O', white: 500, draws: 300, black: 200},
                      {uci: 'd2d3', san: 'd3', white: 50, draws: 30, black: 20},
                      {uci: 'h2h1', san: 'Rh1', white: 30, draws: 0, black: 0}]};
    c.request_explorer('R');
    const ucis = (c.explorer_data?.moves || []).map(m => m.uci);
    ok('PLAYA-5: an explorer O-O sent as e1h1 is stored as e1g1', ucis[0] === 'e1g1', ucis);
    ok('...a non-castling move into the corner keeps its uci', ucis[2] === 'h2h1', ucis);
    const seen = new Set();
    for (let i = 0; i < 200; i++) seen.add(vm.runInContext("book_pick('R')", c));
    ok('PLAYA-5: castling now passes the engine veto and can be the book move', seen.has('e1g1'), [...seen]);
    answer = {moves: [{uci: 'e8g8', san: 'O-O', white: 50, draws: 0, black: 0}]};
    c.request_explorer('S');
    ok('...an explorer that already sends e8g8 is left alone', c.explorer_data?.moves?.[0]?.uci === 'e8g8', c.explorer_data);
}
// ---- audit 3.1.330 PLAYA-6: Manual Mode's key plays the tablebase move on a WASM engine too ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const fen = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1';
    const c = vm.createContext({config: {manual_mode: true}, our_side: () => 'white', premove_reply_playable: () => true,
        tablebase_data: null, tablebase_enabled: () => true, sent: [], last_eval: null});
    c.request_automove = (m) => c.sent.push(m);
    vm.runInContext(fn('manual_play') + fn('tablebase_pick'), c);
    // a WASM Manual Mode search is `go infinite`: lines, no bestmove
    const press = (tb) => {
        c.sent = []; c.last_eval = {fen, lines: [{move: 'e1d2'}]};
        c.tablebase_data = tb ? {fen, moves: [{uci: tb}]} : null;
        c.manual_play(); return c.sent[0];
    };
    ok('PLAYA-6: with a tablebase answer the play-move key plays the tablebase move', press('e1f2') === 'e1f2', press('e1f2'));
    ok('...and without one it still plays the engine\'s top line', press(null) === 'e1d2', press(null));
}
// ---- one declaration per top-level function -------------------------------------------------------
// A port once left request_explorer in popup.js TWICE: the second, older copy won (a later function
// declaration replaces the earlier one), so the 3.1.328 ANALYSIS-9 stale-answer guard in the first
// copy never ran, and a fix patched into the dead copy passed review while the suite went red.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const files = ['src/popup/popup.js', 'src/scripts/content-script.js', 'src/scripts/background-script.js',
        'src/offscreen/offscreen.js', 'src/options/pages/analysis/analysis.js', 'src/options/pages/review/review.js'];
    for (const f of files) {
        const names = (fs.readFileSync(require('path').join(ROOT, f), 'utf8').match(/^(?:async )?function [A-Za-z0-9_$]+/gm) || [])
            .map(d => d.replace(/^(?:async )?function /, ''));
        const dup = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
        ok(`${f}: no top-level function is declared twice`, dup.length === 0, dup);
    }
}
// ---- audit 3.1.330 SWALLOW-4: a failed Opponent Prep / Streamer Alert lookup does not latch the opponent ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    // a clock the test moves, so the checks hold with the 2-minute failure cooldown (SWALLOW-4b) in place
    let T = 1e12;
    const later = () => { T += 3 * 60 * 1000; };
    const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    // Opponent Prep: the real maybe_opponent_prep, the worker answering from `answers` in order
    const prep = vm.createContext({Date: {now: () => T}, config: {opp_prep: true}, detected_prefix: 'li', answers: [], asked: 0, built: [],
        chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => { prep.asked++; cb(prep.answers.shift()); }}},
        build_opp_prep_book: (n) => prep.built.push(n), update_best_move: () => {}});
    try {
        vm.runInContext(cut(psrc, 'const OPP_PREP_MIN_CLOCK_S', 'function opp_prep_long_enough()')
            + cut(psrc, 'function opp_prep_long_enough()', 'function build_moves_book(') + ';game_max_clock_s = 900;', prep);
    } catch (e) { console.log('opp prep slice threw: ' + e.message); }
    const ask = (n) => vm.runInContext(`maybe_opponent_prep(${JSON.stringify(n)})`, prep);
    prep.answers = [{error: 'lichess cooling down'}, {games: [{white: 'Bob'}]}, {games: []}];
    try {
        ask('Bob');
        later();
        ask('Bob');
        ok('SWALLOW-4: Opponent Prep asks again after an error answer, and builds the book from the retry',
           prep.asked === 2 && prep.built.length === 1, {asked: prep.asked, built: prep.built});
        ask('Bob');
        ok('SWALLOW-4: ...and once answered, the same opponent is not asked again', prep.asked === 2, prep.asked);
        prep.answers = [undefined];
        ask('Eve');
        prep.answers = [{games: []}];
        later();
        ask('Eve');
        ok('SWALLOW-4: a worker that never answered (no response) un-latches too', prep.asked === 4, prep.asked);
    } catch (e) { ok('SWALLOW-4: opp prep ran', false, e.message); }
    // Streamer Alert: the real maybeCheckStreamer in the content script
    const st = vm.createContext({Date: {now: () => T}, config: {streamer_alert: true}, site: 'lichess', who: 'Bob', answers: [], asked: 0, notices: [],
        opponentUsername: () => st.who, bgLog: () => {}, sendToPanel: (m) => st.notices.push(m),
        chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => {
            st.asked++; const a = st.answers.shift(); if (a === 'throw') throw new Error('Extension context invalidated'); cb(a); }}}});
    try {
        vm.runInContext(cut(csrc, 'let streamerAsked = null;', 'let hideOppMatched'), st);
    } catch (e) { console.log('streamer slice threw: ' + e.message); }
    const chk = () => vm.runInContext('maybeCheckStreamer()', st);
    st.answers = [{error: 'lichess answered 429'}, {live: true, channel: 'c'}];
    try {
        chk(); later(); chk();
        ok('SWALLOW-4: the Streamer Alert asks again after an error answer and shows the notice from the retry',
           st.asked === 2 && st.notices.length === 1, {asked: st.asked, notices: st.notices.length});
        st.answers = [{live: false}];
        st.who = 'Eve'; chk(); chk();
        ok('SWALLOW-4: "not live" is an answer: the same opponent is not asked again', st.asked === 3, st.asked);
        st.answers = ['throw', {live: false}];
        st.who = 'Max'; chk(); later(); chk();
        ok('SWALLOW-4: a send that throws un-latches too', st.asked === 5, st.asked);
    } catch (e) { ok('SWALLOW-4: streamer check ran', false, e.message); }
}
// ---- audit 3.1.330 SWALLOW-3/4 (4b): a failed archive or streamer lookup waits two minutes before asking again ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    let T = 1e12;
    const MIN = 60 * 1000;
    // the panel: Opponent Prep and the Player Book, a worker that answers from `answers` in order
    const p = vm.createContext({Date: {now: () => T}, console: {log() {}, warn() {}}, JSON, Object, Map,
        config: {opp_prep: true, player_book: true, player_book_user: 'lichess:Bob', player_book_wins: false},
        detected_prefix: 'li', answers: [], asked: [], MephistoConfig: {get: () => null, set() {}},
        chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => { p.asked.push(Object.keys(m)[0]); cb(p.answers.shift()); }}},
        build_opp_prep_book() {}, build_moves_book: () => ({book: new Map(), used: 1}), update_best_move() {}});
    try {
        vm.runInContext(cut(psrc, 'const OPP_PREP_MIN_CLOCK_S', 'function opp_prep_long_enough()')
            + cut(psrc, 'function opp_prep_long_enough()', 'function build_moves_book(')
            + cut(psrc, 'const PLAYER_BOOK_MAX_PLY', '// What that player played here') + ';game_max_clock_s = 900;', p);
    } catch (e) { console.log('SWALLOW-4b panel slice threw: ' + e.message); }
    const n = (k) => p.asked.filter(x => x === k).length;
    try {
        const prep = (who) => vm.runInContext(`maybe_opponent_prep(${JSON.stringify(who)})`, p);
        p.answers = [{error: 'chess.com archive unavailable'}];
        prep('Bob');
        prep('Bob'); T += MIN; prep('Bob');
        ok('SWALLOW-4b: after a failed Opponent Prep lookup, the next pushes within two minutes do not ask again',
           n('oppPrepLookup') === 1, n('oppPrepLookup'));
        p.answers = [{games: []}];
        prep('Eve');
        ok('SWALLOW-4b: ...another opponent is not held by Bob\'s cooldown', n('oppPrepLookup') === 2, n('oppPrepLookup'));
        p.answers = [{games: [{white: 'Bob'}]}];
        T += 1.5 * MIN; prep('Bob');
        ok('SWALLOW-4b: ...and after two minutes Bob is asked once more', n('oppPrepLookup') === 3, n('oppPrepLookup'));
        prep('Bob');
        ok('SWALLOW-4b: ...an answer latches as before', n('oppPrepLookup') === 3, n('oppPrepLookup'));

        const book = () => vm.runInContext('maybe_player_book()', p);
        p.answers = [{error: 'chess.com archive unavailable'}];
        book(); book(); T += MIN; book();
        ok('SWALLOW-4b: a failed Player Book lookup is not repeated on every position for two minutes',
           n('playerBookLookup') === 1, n('playerBookLookup'));
        p.answers = [{games: [{white: 'Bob'}]}];
        T += 1.5 * MIN; book(); book();
        ok('SWALLOW-4b: ...then asks once more, and an answer latches', n('playerBookLookup') === 2, n('playerBookLookup'));
    } catch (e) { ok('SWALLOW-4b: panel lookups ran', false, e.message); }

    // the content script: the Streamer Alert
    const st = vm.createContext({Date: {now: () => T}, config: {streamer_alert: true}, site: 'lichess', who: 'Bob', answers: [], asked: 0,
        opponentUsername: () => st.who, bgLog() {}, sendToPanel() {},
        chrome: {runtime: {lastError: undefined, sendMessage: (m, cb) => { st.asked++; cb(st.answers.shift()); }}}});
    try { vm.runInContext(cut(csrc, 'let streamerAsked = null;', 'let hideOppMatched'), st); } catch (e) { console.log('SWALLOW-4b streamer slice threw: ' + e.message); }
    try {
        const chk = () => vm.runInContext('maybeCheckStreamer()', st);
        st.answers = [{error: 'lichess answered 429'}];
        chk(); chk(); T += MIN; chk();
        ok('SWALLOW-4b: a failed streamer lookup is not repeated on every config push for two minutes', st.asked === 1, st.asked);
        st.answers = [{live: false}];
        T += 1.5 * MIN; chk(); chk();
        ok('SWALLOW-4b: ...then asks once more, and "not live" latches', st.asked === 2, st.asked);
    } catch (e) { ok('SWALLOW-4b: streamer check ran', false, e.message); }
}
// ---- audit 3.1.330 CLICKA-1: a 4PC `resume` push of the same position re-issues the held move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const ri = s.indexOf("if (typeof response.dom === 'string' && response.dom.startsWith('4PC:')) {");
    const route = s.slice(ri, s.indexOf('\n            }\n', ri) + 15);
    const fn = (declSrc(s, 'on_new_pos_4pc') + '\n');
    const drain = (declSrc(s, 'fourpc_drain') + '\n');
    const c = vm.createContext({console: {log() {}, warn() {}}, Promise, Number, Math, sent: []});
    vm.runInContext(`var config = {autoplay: true, help_mode: false, manual_mode: false, compute_time: 300, multiple_lines: 1};
        var fourpc_last = '', fourpc_busy = false, fourpc_pending = null, board4pc = null;
        const FOURPC_SEAT_NAME = {R: 'Red', B: 'Blue', Y: 'Yellow', G: 'Green'};
        const PANEL_ROOT = {getElementById() { return null; }};
        function clear_idle_reason() {} function show_4pc_board() {} function set_detection_status() {}
        function is_fourpc_engine() { return true; } function update_best_move() {} function update_evaluation() {}
        function request_remote_configure() { return Promise.resolve(); } function effective_multipv() { return 1; }
        function toggle_calculating() {} function format_nps() { return ''; } function fourpc_arrow_specs() { return []; }
        function render_alt_lines_4pc() {} function update_eval_bar_4pc() {} function request_draw_hint() {}
        function request_clear_hint() {} function request_console_log() {} function err_line() { return ''; }
        function native_host_missing() { return false; }
        function native_send() { return Promise.resolve({bestmove: 'd2d4', lines: []}); }
        function request_automove_4pc(m) { sent.push(m); }
        ${drain}
        ${fn}
        function route(response) { (() => { ${route} })(); }`, c);
    const push = {dom: '4PC:R:teams:R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-x', fenresponse: true};
    (async () => {
        const tick = () => new Promise(r => setTimeout(r, 0));
        vm.runInContext('route', c)(push); await tick(); await tick();
        ok('CLICKA-1: the first 4PC push of our turn is played', c.sent.length === 1, c.sent);
        vm.runInContext('route', c)(push); await tick(); await tick();
        ok('CLICKA-1: a plain repeat of the same position is still deduped', c.sent.length === 1, c.sent);
        vm.runInContext('route', c)(Object.assign({resume: true}, push)); await tick(); await tick();
        ok('CLICKA-1: a resume of the same position (move held for a hidden tab) searches and re-issues the move', c.sent.length === 2, c.sent);
        vm.runInContext('config.autoplay = false', c);
        vm.runInContext('route', c)(Object.assign({resume: true}, push)); await tick(); await tick();
        ok('CLICKA-1: with Autoplay off a resume does not bypass the dedupe', c.sent.length === 2, c.sent);
    })();
}
// ---- audit 3.1.330 ENGINEB-3: Read Position brings the panel back once the frame is taken, and shows the model download ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head, end) => { const a = s.indexOf(head), b = s.indexOf(end, a); return a < 0 || b < 0 ? '' : s.slice(a, b); };
    const code = fn('async function with_panel_hidden(', '\n}\n') + '\n}\n'
        + fn('function download_progress_text(', '\n}\n') + '\n}\n'
        + fn('async function snap_position(', '\n    // The recogniser reports placement only') + '\n}\n';
    const wrap = {style: {opacity: '0.9'}}, msgs = [], listeners = new Set(), seen = {};
    const c = vm.createContext({console, Promise, Date, Math, String, setImmediate, ENGINE_CLIENT: '7', PANEL_BOOTED: true, snap_gen: 0,
        PANEL_ROOT: {getElementById: (id) => id === 'mephisto-overlay' ? wrap : id === 'setup-fen-row' ? {style: {}} : null},
        requestAnimationFrame: (f) => setImmediate(f),
        setup_fen_msg: (t) => msgs.push(t), i18n: (k, d, v) => d.replace(/\{(\w+)\}/g, (_, x) => v[x]),
        err_line: (code) => code, err_code_line: () => null, request_drag_select() {}, resolve_click_tab: async () => 7,
        chrome: {runtime: {onMessage: {addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f)}},
            sendMessage: null}});
    c.chrome.runtime.sendMessage = async (m) => {
        seen.hiddenAtSend = wrap.style.opacity;
        const say = (x) => { for (const f of [...listeners]) f(x); };
        say({snapCaptured: m.captureAndRecognize.notify});           // the worker: the frame is taken
        seen.afterCapture = wrap.style.opacity;
        say({fromOffscreen: true, clientId: '7', kind: 'vision', line: 'info string mephisto-download position.onnx 31000000 62000000'});
        say({fromOffscreen: true, clientId: '8', kind: 'vision', line: 'info string mephisto-download bbox.onnx 1 2'});   // another tab's read
        await new Promise(r => setImmediate(r));
        seen.duringRead = wrap.style.opacity;
        return {error: 'no board found'};
    };
    vm.runInContext(code, c);
    await vm.runInContext('snap_position()', c);
    ok('ENGINEB-3: the panel is hidden for the capture', seen.hiddenAtSend === '0', seen);
    ok('...and back as soon as the worker says the frame is taken, while the read goes on', seen.afterCapture === '0.9' && seen.duringRead === '0.9', seen);
    ok('...the recogniser\'s download progress is shown in the read line, only for this tab\'s read',
       msgs.includes('Downloading position.onnx: 50% of 62.0 MB (first use only)') && !msgs.some(t => /bbox/.test(t)), msgs);
    ok('...and the read\'s listener is gone afterwards', listeners.size === 0, listeners.size);
    ok('...the engine listener ignores a screen read\'s progress', /if \(!PANEL_BOOTED \|\| !msg \|\| !msg\.fromOffscreen\) return;\n\s*if \(msg\.kind === 'vision'\) return;/.test(s));
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok('...the worker tells the asking tab right after captureVisibleTab, before the recognise',
       /captureVisibleTab\([\s\S]{0,600}chrome\.tabs\.sendMessage\(tab\.id, \{snapCaptured: notify\}[\s\S]{0,200}await ensureOffscreen\(\);[\s\S]{0,600}recognizeBoard/.test(bg));
    // the offscreen host relays the recogniser's notes under the asking tab's id, as kind 'vision'
    const src = fs.readFileSync(ROOT + '/src/offscreen/offscreen.js', 'utf8').replace(/import\(/g, '__imp(');
    let listener; const out = [];
    const oc = {console: {log() {}}, Date, setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, window: {close() {}},
        __imp: async () => ({recognize: async (a, onNote) => { onNote?.('mephisto-download bbox.onnx 5 10'); return {placement: '8/8/8/8/8/8/8/8'}; }}),
        chrome: {runtime: {sendMessage: (m) => out.push(m), onMessage: {addListener: (f) => listener = f}}}};
    vm.createContext(oc); vm.runInContext(src, oc);
    await new Promise(r => listener({recognizeBoard: {dataUri: 'x', clientId: '7'}}, {}, r));
    ok('...and the offscreen host relays the recogniser\'s progress to the asking tab as kind vision',
       out.some(m => m.fromOffscreen && m.clientId === '7' && m.kind === 'vision' && m.line === 'info string mephisto-download bbox.onnx 5 10'), out);
})().catch(e => { fails++; console.log('FAIL ENGINEB-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 STUBS-3: the toolbar popup's orphan detector calls a healthy tab dead ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = s.indexOf('let relay_failures = 0;'), b = s.indexOf('function send_to_active_tab', a);
    const c = vm.createContext({console: {warn() {}, log() {}}, shown: []});
    let res;
    try {
        vm.runInContext('function set_detection_status(t) { shown.push(t); }\n' + s.slice(a, b)
            + ';this.note = note_relay_result; this.count = () => relay_failures;', c);
        // what Chrome hands every tabs.sendMessage callback when the content script answers nothing
        const closed = {message: 'The message port closed before a response was received.'};
        for (let i = 0; i < 6; i++) c.note(closed);
        const healthy = c.shown.length;
        // a dead relay: three in a row report once
        const dead = {message: 'Could not establish connection. Receiving end does not exist.'};
        c.note(dead); c.note(dead); c.note(dead);
        const afterDead = c.shown.slice();
        // an ordinary reply resets the count, so a later orphaning is reported again
        c.note(closed);
        const reset = c.count();
        c.note(dead); c.note(dead); c.note(dead);
        res = {healthy, afterDead, reset, again: c.shown.length};
    } catch (e) { res = {err: String(e.message || e)}; }
    ok('STUBS-3: a live content script that answers nothing ("message port closed") is never reported as dead',
       res?.healthy === 0, res);
    ok('STUBS-3: three "Receiving end does not exist" in a row still say to reload the page',
       res?.afterDead?.length === 1 && /Reload this page/.test(res.afterDead[0]), res);
    ok('STUBS-3: an ordinary reply resets the count, so the detector fires again on a later orphaning',
       res?.reset === 0 && res?.again === 2, res);
}
// ---- audit 3.1.330 CONTEXT-2 = STUBS-2: the toolbar popup adopts every other tab's scrape pushes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    // the head of the real initPanel, up to where it marks itself booted, and the real cross-tab guard
    const head = cut('async function initPanel(root, tabId) {', '    PANEL_BOOTED = true;');
    const guard = cut('if (MY_TAB_ID && sender.tab && sender.tab.id', '\n');
    const boot = async (isCs, tabId) => {
        const c = vm.createContext({IS_CONTENT_SCRIPT: isCs, document: {body: {}},
            chrome: {tabs: {query: async () => [{id: 42}]}}});
        vm.runInContext(`var MY_TAB_ID = null, ENGINE_CLIENT = 'toolbar', PANEL_ROOT = null, PANEL_TIP_HOST = null;
            ${head} }
            this.accepts = (sender) => { ${guard}; return true; };`, c);
        await vm.runInContext(`initPanel(${isCs ? '{}' : 'undefined'}, ${tabId === undefined ? 'undefined' : tabId})`, c);
        return {tab: vm.runInContext('MY_TAB_ID', c), client: vm.runInContext('ENGINE_CLIENT', c),
                own: c.accepts({tab: {id: 42}}) === true, other: c.accepts({tab: {id: 9}}) === true, worker: c.accepts({}) === true};
    };
    (async () => {
        let res;
        try { res = {popup: await boot(false), inpage: await boot(true, 7)}; }
        catch (e) { res = {err: String(e.message || e)}; }
        ok('CONTEXT-2: the toolbar popup binds to its active tab at boot, engine client stays "toolbar"',
           res?.popup?.tab === 42 && res.popup.client === 'toolbar', res);
        ok('CONTEXT-2: ...so a push from another tab is ignored, its own tab and the worker still pass',
           res?.popup?.other === false && res.popup.own === true && res.popup.worker === true, res);
        ok('CONTEXT-2: the in-page panel still takes the tab id it is handed, with its own engine client',
           res?.inpage?.tab === 7 && res.inpage.client === '7', res);
    })();
}
// ---- audit 3.1.330 STUBS-1 (hardening): the toolbar popup answers an awaited click through sendResponse ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = s.indexOf('if (!IS_CONTENT_SCRIPT) chrome.runtime.onMessage.addListener(');
    const b = s.indexOf('// FALLBACK poll only', a);
    const c = vm.createContext({IS_CONTENT_SCRIPT: false, listeners: [],
        chrome: {runtime: {onMessage: {addListener: f => c.listeners.push(f)}}}});
    (async () => {
        let res;
        try {
            vm.runInContext(`var PANEL_MSG_HANDLER = (m) => m.click ? Promise.resolve({reachedMs: 5})
                : m.bad ? Promise.reject(new Error('boom')) : undefined;
                ${s.slice(a, b)}`, c);
            const L = c.listeners[0];
            // what a build without Promise support does: only sendResponse after `return true` reaches the sender
            const send = (msg) => new Promise(done => {
                let answered = false;
                const kept = L(msg, {tab: {id: 1}}, v => { answered = true; done({kept: true, v}); });
                if (kept && typeof kept.then === 'function') kept.catch(() => {});   // the old listener's own rejection
                if (kept !== true) setTimeout(() => answered || done({kept: false}), 20);
            });
            res = {n: c.listeners.length, click: await send({click: true}), bad: await send({bad: true}),
                   push: await send({fenresponse: true})};
        } catch (e) { res = {err: String(e.message || e)}; }
        ok('STUBS-1: a click answered by Promise is kept open and the result goes back through sendResponse',
           res?.n === 1 && res.click?.kept === true && res.click.v?.reachedMs === 5, res);
        ok('STUBS-1: a failing dispatch still answers, with the error', res?.bad?.kept === true && res.bad.v?.error === 'boom', res);
        ok('STUBS-1: a push that answers nothing does not hold the channel open', res?.push?.kept === false, res);
    })();
}
// ---- audit 3.1.330 STUBS-4 = SWALLOW-5: an in-page panel orphaned by an extension reload says so and stops ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = s.indexOf('function extension_context_lost()'), b = s.indexOf('setInterval(stop_if_orphaned', a);
    const run = (isCs, runtime) => {
        const c = vm.createContext({IS_CONTENT_SCRIPT: isCs, chrome: {runtime}, console: {warn() {}}, suspended: 0, idle: '', status: ''});
        c.self = c;
        try {
            vm.runInContext(`var PANEL_BOOTED = true, idle_hold_until = 0;
                function set_idle_reason(t) { if (!t && Date.now() < idle_hold_until) return; idle = t; }
                function set_detection_status(t) { status = t; }
                self.MephistoPanel = {suspend() { suspended++; PANEL_BOOTED = false; }};
                ${a < 0 || b < 0 ? 'function stop_if_orphaned() {}' : s.slice(a, b)}`, c);
            vm.runInContext('stop_if_orphaned(); stop_if_orphaned(); set_idle_reason("");', c);
            return {suspended: c.suspended, idle: c.idle, status: c.status, booted: vm.runInContext('PANEL_BOOTED', c)};
        } catch (e) { return {err: String(e.message || e)}; }
    };
    const dead = run(true, {});                     // an orphaned content script: chrome.runtime.id is gone
    ok('STUBS-4: an in-page panel cut off by an extension reload closes once and says to reload the page',
       dead.suspended === 1 && dead.booted === false && /Reload this page/.test(dead.idle) && /Reload this page/.test(dead.status), dead);
    const live = run(true, {id: 'x'});
    ok('STUBS-4: a live content script is left alone', live.suspended === 0 && live.booted === true && live.idle === '', live);
    const popup = run(false, {});
    ok('STUBS-4: the toolbar popup page is not judged by this check', popup.suspended === 0 && popup.booted === true, popup);
}
// ---- audit 3.1.330 CONTEXT-4 + SYSA-2: toolbar-popup diagnostics read the tab, not the popup page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const cut = (t, from, to) => { const a = t.indexOf(from), b = t.indexOf(to, a); return (a < 0 || b < 0) ? '' : t.slice(a, b); };
    const ID = 'abcdefghijklmnopabcdefghijklmnop';
    // the real copy_diagnostics in the toolbar popup page; `answer` is what the tab's content script sends back
    const popupCtx = (answer) => new Promise(done => {
        const c = vm.createContext({IS_CONTENT_SCRIPT: false, MY_TAB_ID: 5, location: {hostname: ID, pathname: '/src/popup/popup.html'},
            config: {engine: 'x'}, PANEL_ROOT: {getElementById: () => null}, idle_reason_text: '', search_state: () => '',
            last_eval: {fen: ''}, last_puzzle_answer: '', copy_text: async () => true,
            chrome: {runtime: {lastError: null, sendMessage: (m) => done(m.diagnostics)},
                     tabs: {sendMessage: (id, m, cb) => setTimeout(() => {
                         if (answer) cb(m.diagContext ? answer : undefined);
                         else { c.chrome.runtime.lastError = {message: 'Receiving end does not exist.'}; cb(); c.chrome.runtime.lastError = null; }
                     }, 0)}}});
        try { vm.runInContext(cut(s, 'const DIAG_ROUTE_WORDS', 'function is_remote()') + ';copy_diagnostics(() => {});', c); }
        catch (e) { done({err: String(e.message || e)}); }
        setTimeout(() => done({err: 'no report sent'}), 200);
    });
    // the real content-script branch, answering for a lichess game page
    const csAnswer = () => {
        const branch = cut(cs, 'if (response.diagContext) {', '\n    if (response.queryfen)');
        let got = null;
        try {
            const c = vm.createContext({site: 'lichess', location: {pathname: '/abcdEFGH1234'}});
            c.self = c; c.MephistoContent = {status: () => 'config=yes  site=lichess'};
            vm.runInContext(`this.h = (response, sendResponse) => { ${branch} };`, c);
            c.h({diagContext: true}, r => { got = r; });
        } catch (e) { got = {err: String(e.message || e)}; }
        return got;
    };
    // the real buildDiagnostics, with the id in a header field
    const bgReport = async () => {
        const c = vm.createContext({chrome: {runtime: {id: ID, getManifest: () => ({version: '1', name: 'M'})},
                permissions: {getAll: async () => ({origins: []})}, storage: {local: {get: async () => ({})}}},
            navigator: {userAgent: 'Chrome/152.0', platform: 'Mac'}, nativePorts: {}, traceRing: [],
            checkBundledAssets: async () => ({ok: true}), offscreenStat: async () => 'ok', workerLoadLine: () => ''});
        vm.runInContext(declSrc(bg, 'storedJson') + '\n' + cut(bg, 'async function buildDiagnostics', 'let bundledAssets = null;'), c);
        return (await c.buildDiagnostics({site: ID, path: '/x', content: `chrome-extension://${ID}/a.js`})).report;
    };
    (async () => {
        let res;
        try {
            const tab = csAnswer();
            res = {tab, live: await popupCtx(tab), dead: await popupCtx(null)};
            const rep = await bgReport();
            res.bgLeak = rep.includes(ID);
        } catch (e) { res = {err: String(e.message || e)}; }
        ok('SYSA-2: the content script answers the popup with its site, path and status',
           res?.tab?.site === 'lichess' && res.tab.path === '/abcdEFGH1234' && /config=yes/.test(res.tab.content), res?.tab);
        ok('SYSA-2: a toolbar-popup report names the tab\'s site and route, never the extension id or the popup file',
           res?.live?.site === 'lichess (toolbar popup)' && res.live.path === '/<id>' && !JSON.stringify(res.live).includes(ID), res?.live);
        ok('CONTEXT-4: ...and carries the live tab\'s content status instead of "no page script"',
           /config=yes/.test(res?.live?.content || ''), res?.live);
        ok('CONTEXT-4: a tab that cannot answer says so, still without the id',
           res?.dead?.site === 'toolbar popup' && /did not answer/.test(res.dead.content) && !JSON.stringify(res.dead).includes(ID), res?.dead);
        ok('SYSA-2: the worker strips the extension id from every field of the report', res?.bgLeak === false, res);
    })();
}
// ---- audit 3.1.330 CLICKB-2 = PAGEA-2: the toolbar popup's board drawings go when the popup closes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const cut = (t, from, to) => { const a = t.indexOf(from), b = t.indexOf(to, a); return (a < 0 || b < 0) ? '' : t.slice(a, b); };
    // popup side: the real initPanel head opens the port to the tab it bound to
    const popup = async (isCs, tabId) => {
        const c = vm.createContext({IS_CONTENT_SCRIPT: isCs, document: {body: {}}, connected: [],
            chrome: {runtime: {}, tabs: {query: async () => [{id: 42}],
                connect: (id, o) => { c.connected.push([id, o.name]); return {onDisconnect: {addListener() {}}}; }}}});
        vm.runInContext(`var MY_TAB_ID = null, ENGINE_CLIENT = 'toolbar', PANEL_ROOT = null, PANEL_TIP_HOST = null;
            ${cut(s, 'async function initPanel(root, tabId) {', '    PANEL_BOOTED = true;')} }`, c);
        await vm.runInContext(`initPanel(${isCs ? '{}' : 'undefined'}, ${tabId === undefined ? 'undefined' : tabId})`, c);
        return c.connected;
    };
    // content side: the real onConnect listener, with the board overlays it must clear
    const tab = (panelOpen, name) => {
        const c = vm.createContext({calls: [], listeners: [], panelOpen, PANEL_OVERLAY_ID: 'p', clearInterval() {}, clearTimeout() {},
            chrome: {runtime: {lastError: null, onConnect: {addListener: f => c.listeners.push(f)}}}});
        vm.runInContext(`var userArrowTimer = 1, positionObserver = {disconnect() { calls.push('observer'); }}, pushDebounce = null;
            var dragVeil = null, overlayHost = null, overlayRoot = null;   // L13: the disconnect also drops the host
            function overlayEl(id) { return panelOpen ? {} : null; }
            function dropPendingOverlay(k) { calls.push('drop ' + k); }
            function clearEvalBar() { calls.push('bar'); } function clearHintArrow() { calls.push('hint'); }
            function clearMoveClass() { calls.push('badge'); } function overlayFollow(k, v) { calls.push('follow ' + k); }
            function drawUserArrows(items) { calls.push('arrows ' + items.length); }
            function removeOverlay() { calls.push('removeOverlay'); }
            ${cut(cs, 'function clearPageDraws() {', '\nfunction removeOverlay')}
            ${cut(cs, "chrome.runtime.onConnect.addListener((port) => {\n    if (port.name !== 'mephisto-toolbar-popup')", '\n// Page unload')}`, c);
        let gone = null;
        const port = {name, onDisconnect: {addListener: f => { gone = f; }}};
        c.listeners.forEach(f => f(port));
        if (gone) gone();
        return {calls: c.calls, observer: vm.runInContext('positionObserver', c)};
    };
    (async () => {
        let res;
        try {
            res = {popup: await popup(false), inpage: await popup(true, 7),
                   closed: tab(false, 'mephisto-toolbar-popup'), panel: tab(true, 'mephisto-toolbar-popup'), other: tab(false, 'native')};
        } catch (e) { res = {err: String(e.message || e)}; }
        ok('CLICKB-2: the toolbar popup holds a port to its tab; the in-page panel opens none',
           JSON.stringify(res?.popup) === '[[42,"mephisto-toolbar-popup"]]' && res.inpage?.length === 0, res);
        const k = res?.closed?.calls || [];
        ok('CLICKB-2: when the popup goes, the tab clears its arrows, eval bar, badge and user-arrow labels and stops scraping',
           ['hint', 'bar', 'badge', 'arrows 0', 'follow hint', 'follow bar', 'follow moveClass', 'observer'].every(x => k.includes(x))
           && res.closed.observer === null && !k.includes('removeOverlay'), res?.closed);
        ok('CLICKB-2: an open floating panel keeps its drawings, and other ports do nothing',
           res?.panel?.calls?.length === 0 && res?.other?.calls?.length === 0, res);
    })();
}
// ---- audit 3.1.330 ENGINEA-1: depth mode on a native host or the Remote Engine searches to the depth, not the Search Time ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the real lines of on_new_pos's remote branch, from the Analysis Limit read to the request
    const a = psrc.indexOf('        const limit = open_ended ? analysis_limit_value('), b = psrc.indexOf('        const send_analysis = ', a);
    const src_ANALYSIS_LIMIT_MAX = declsOf(psrc, ['ANALYSIS_LIMIT_MAX', 'ANALYSIS_LIMIT_MODES', 'analysis_limit_value']) + '\n';
    const consts = (psrc.match(/const (NATIVE_MAX_RT|REMOTE_HTTP_MAX_RT) = \d+;/g) || []).join(' ');
    const c = vm.createContext({});
    vm.runInContext(`var config = {}, tt = false, depth_ceiling = null; const NATIVE_ENGINES = ['sf18-native'], CLOUD_ENGINES = ['cloud-chessapi'];
        function uses_native() { return NATIVE_ENGINES.includes(config.engine); }
        function uses_cloud() { return CLOUD_ENGINES.includes(config.engine); }
        function searching_by_depth() { return config.search_mode === 'depth' && config.compute_depth > 0; }
        function in_time_trouble() { return tt; }
        ${consts} ${src_ANALYSIS_LIMIT_MAX}
        function budget(open_ended, movetime, want_multipv, startFen, moves, fen) { ${psrc.slice(a, b)} return rt; }`, c);
    const rt = (cfg, open_ended, {movetime = 300, mpv = 1, trouble = false, ceiling = null} = {}) => {
        c.config = Object.assign({analysis_limit_mode: 'time', analysis_limit: 61, search_mode: 'depth', compute_depth: 25, compute_time: 300}, cfg);
        vm.runInContext(`config = this.config; tt = ${trouble}; depth_ceiling = ${ceiling};`, c);
        try { return vm.runInContext(`budget(${open_ended}, ${movetime}, ${mpv}, 's', '', 'f')`, c); } catch (e) { return 'threw ' + e.message; }
    };
    const NMAX = vm.runInContext('NATIVE_MAX_RT', c), HMAX = vm.runInContext('REMOTE_HTTP_MAX_RT', c);
    ok('ENGINEA-1: Depth mode, Autoplay on, native host: the time sent is the native ceiling, not the 300 ms Search Time',
       rt({engine: 'sf18-native'}, false) === NMAX, rt({engine: 'sf18-native'}, false));
    ok('...the HTTP Remote Engine: its 25 s ceiling', rt({engine: 'remote'}, false) === HMAX, rt({engine: 'remote'}, false));
    ok('...the bounded analysis lanes too (HTTP remote open-ended, native at Lines > 1)',
       rt({engine: 'remote'}, true) === HMAX && rt({engine: 'sf18-native'}, true, {mpv: 3}) === NMAX);
    ok('...in time trouble the clock cut still wins, as in the WASM lane', rt({engine: 'sf18-native'}, false, {movetime: 250, trouble: true}) === 250);
    ok('...and so does a clock cap: a Humanize search the low clock shrank (HZ-SEARCH-CAP) gets its ceiling', rt({engine: 'sf18-native'}, false, {movetime: 100, ceiling: 100}) === 100);
    ok('...Time mode is unchanged: the move budget', rt({engine: 'sf18-native', search_mode: 'time'}, false, {movetime: 1200}) === 1200
       && rt({engine: 'remote', search_mode: 'time'}, false) === 300);
    ok('...an Analysis Limit still decides an open-ended search', rt({engine: 'remote', analysis_limit: 10}, true) === 10000);
    ok('...a cloud engine (which takes the depth instead of a time) keeps its value', rt({engine: 'cloud-chessapi'}, false) === 300);
    ok('DEPTH-CEILING: our move on a readable clock: the clock cap is the native and HTTP ceiling, never above their own',
       rt({engine: 'sf18-native'}, false, {ceiling: 2017}) === 2017 && rt({engine: 'remote'}, false, {ceiling: 2017}) === 2017
       && rt({engine: 'remote'}, false, {ceiling: 40000}) === HMAX, [rt({engine: 'sf18-native'}, false, {ceiling: 2017}), rt({engine: 'remote'}, false, {ceiling: 40000})]);
    ok('...a capped search keeps its depth on the remote ask: the cap is the ceiling, the depth still ends it early (a dropped depth ran the whole cap)',
       psrc.includes('const want_depth = limit_depth || (searching_by_depth() ? config.compute_depth : null);') && !/clock_capped/.test(psrc));
}
// ---- audit 3.1.330 ENGINEA-2: an error answer from remote-engine.py is shown, not taken for a finished game ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => { try { return declSrc(psrc, headName(head)) + '\n'; } catch (e) { return ''; } };
    const e1 = psrc.indexOf('const err_line = '), e2 = psrc.indexOf('\n};\n', psrc.indexOf('const err_fail = ', e1)) + 4;
    const c = vm.createContext({console: {log() {}, warn() {}, error() {}}, shown: [], answer: null});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    c.MephistoI18n.setFallback(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8')));
    vm.runInContext(`var config = {engine: 'remote'}; var remote_multipv_set = null; var chrome = {runtime: {sendMessage: async () => answer}};
        function uses_native() { return false; } function uses_cloud() { return false; }
        function update_best_move(t) { shown.push(t); } function toggle_calculating() {} function remote_engine_options() { return {}; }
        ${psrc.slice(e1, e2)} ${fn('async function call_backend(')} ${fn('async function parse_backend_json(')}
        ${fn('async function request_remote_analysis(')} ${fn('function on_remote_error(')}`, c);
    const ask = async (status, body) => {
        c.answer = {ok: status >= 200 && status < 300, status, url: 'http://localhost:9090/analyse', text: JSON.stringify(body)};
        c.shown.length = 0;
        try { return {res: await vm.runInContext(`request_remote_analysis('8/8/8/8/8/8/8/8 w - - 0 1', 300)`, c)}; }
        catch (err) { vm.runInContext('on_remote_error', c)(err); return {err, line: c.shown[0]}; }
    };
    (async () => {
        const dead = await ask(503, {error: 'the engine process stopped - restart this script'});
        ok('ENGINEA-2: a 503 {error} from remote-engine.py is thrown as MPH-E05, not returned as a result',
           dead.err && dead.err.code === 'MPH-E05', dead.res || (dead.err && dead.err.message));
        ok('...and the panel shows the server\'s own words', /^MPH-E05: .*remote-engine\.py: the engine process stopped/.test(dead.line || ''), dead.line);
        const bad = await ask(400, {error: 'invalid position: no board for duck'});
        ok('...a 400 invalid position the same', bad.err && /invalid position/.test(bad.line || ''), bad.line);
        const bare = await ask(500, {});
        ok('...a failed status with no error key still throws, naming the status', bare.err && /HTTP 500/.test(bare.line || ''), bare.line);
        const good = await ask(200, {bestmove: 'e2e4', lines: []});
        ok('...a normal answer is returned as before', good.res && good.res.bestmove === 'e2e4', good);
    })().catch(e => { fails++; console.log('FAIL ENGINEA-2 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 ENGINEA-3 / OPT-2: a new Multi Lines (or Humanize) width re-searches the position on screen ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = psrc.indexOf('function search_again_at_new_width('), fn = i < 0 ? '' : (declSrc(psrc, 'search_again_at_new_width') + '\n');
    const c = vm.createContext({log: []});
    vm.runInContext(`var config = {engine: 'sf18-native'}, PANEL_BOOTED = true, last_eval = {fen: 'P'}, remote_multipv_set = 1, release = null;
        const NATIVE_ENGINES = ['sf18-native'], CLOUD_ENGINES = ['cloud-chessapi'];
        function uses_native() { return NATIVE_ENGINES.includes(config.engine); } function uses_cloud() { return CLOUD_ENGINES.includes(config.engine); }
        function is_remote() { return config.engine === 'remote' || uses_native() || uses_cloud(); }
        function effective_multipv() { return 5; }
        function abandon_search() { log.push('abandon'); }
        function search_same_position() { log.push('search'); }
        function queue_engine_option(n, v) { log.push('queue ' + n + ' ' + v); }
        function request_remote_configure(o) { log.push('configure ' + JSON.stringify(o)); return new Promise(r => { release = r; }); }
        ${fn}`, c);
    const run = (engine) => { c.log.length = 0; vm.runInContext(`config.engine = '${engine}'; last_eval.fen = 'P'; search_again_at_new_width()`, c); return c.log.slice(); };
    (async () => {
        let l = '';
        try { l = run('sf18-native').join(','); } catch (e) { l = 'threw ' + e.message; }
        ok('ENGINEA-3: a native engine drops the old answer, configures the width and searches the same position again',
           l === 'abandon,configure {"MultiPV":5},search' && vm.runInContext('remote_multipv_set', c) === 5, l);
        try { l = run('remote').join(','); } catch (e) { l = 'threw ' + e.message; }
        ok('...the HTTP Remote Engine configures first and does not search before the configure lands', l === 'abandon,configure {"MultiPV":5}', l);
        vm.runInContext('release({})', c); await new Promise(r => setTimeout(r, 0));
        ok('...and searches once it has', c.log.join(',') === 'abandon,configure {"MultiPV":5},search', c.log);
        try { run('remote'); } catch (e) { /* reported above */ }
        vm.runInContext(`last_eval.fen = 'Q'; release({})`, c); await new Promise(r => setTimeout(r, 0));
        ok('...but not if the position moved on meanwhile (that position is already searched at the new width)', !c.log.includes('search'), c.log);
        try { l = run('sf19').join(','); } catch (e) { l = 'threw ' + e.message; }
        ok('...a WASM engine queues MultiPV and searches again, as the stepper always did', l === 'abandon,queue MultiPV 5,search', l);
        // the wiring: the panel stepper (any engine) and the Settings-page listener (multiple_lines and humanize)
        const st = psrc.slice(psrc.indexOf("['qs_lines', 'multiple_lines'"), psrc.indexOf('// engine settings that genuinely need a full re-init'));
        ok('...the panel Lines stepper calls it on every engine', /if \(key === 'multiple_lines'\) search_again_at_new_width\(\);/.test(st), null);
        const ls = (declsOf(psrc, ['watch_config_changes']) + '\n');
        ok('OPT-2: a Settings-page Multi Lines, Humanize or Playstyle change calls it in the open panel',
           /if \(key === 'multiple_lines' \|\| key === 'humanize' \|\| key === 'playstyle'\) search_again_at_new_width\(\);/.test(ls), null);
    })().catch(e => { fails++; console.log('FAIL ENGINEA-3 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 ENGINEA-5: a stop charged during Maia-2's lazy opening-net load is still paid ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = psrc.indexOf('function on_engine_response(message) {');
    const head = psrc.slice(i, psrc.indexOf('last_info_at = Date.now();   // the panel is HEARING', i));
    // the real maia2.js, its imports replaced by stubs and the Maia-3 import by a load the test releases
    const m2 = fs.readFileSync(ROOT + '/src/offscreen/maia2.js', 'utf8')
        .replace(/^import [^\n]*\n/gm, '').replace(/^export /gm, '')
        .replace("import('/src/offscreen/maia3.js')", 'load3()');
    let now = 0;
    const c = vm.createContext({console: {log() {}, warn() {}}, Date: {now: () => now}, TextDecoder, Uint8Array, BigInt64Array, Float64Array, BigInt, Math, Promise});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(`var pending_stops = 0, stop_charged_at = 0, search_active = false, last_info_at = 0, one_pass_owed = 0, passed = [];
        const STOP_FLUSH_MS = 1500; function is_remote() { return false; } function is_one_pass() { return true; }
        function note_unsupported_variant() {} function download_progress_text() { return null; } function update_best_move() {}
        ${head} passed.push(message); }
        function abandon() { if (search_active) { pending_stops++; stop_charged_at = Date.now(); } search_active = false; }
        function go() { search_active = true; one_pass_owed++; }
        async function fetchModel(dir, file) { return file.endsWith('.json') ? new TextEncoderLite().encode('{"moves":[],"elo_dict":{}}') : new ArrayBuffer(4); }
        function TextEncoderLite() { this.encode = (s) => Uint8Array.from(s, ch => ch.charCodeAt(0)); }
        async function readyEnv() {}
        const ort = {InferenceSession: {create: async () => ({run: async () => ({})})}, Tensor: function () {}};
        // the opening net: answers each go for the position it was given, through the callback it was built with
        let release3 = null;
        function load3() { return new Promise(r => { release3 = r; }).then(() => ({createMaia3Engine: (listen) => {
            let pos = '';
            return {uci(l) { if (l.startsWith('position fen ')) pos = l.slice(13);
                             if (l === 'go') { const mv = pos.split(' ')[1] === 'w' ? 'e2e4' : 'e7e5';
                                               listen('info depth 1 multipv 1 score cp 10 pv ' + mv); listen('bestmove ' + mv); } },
                    terminate() {}};
        }})); }
        ${m2}`, c);
    (async () => {
        const eng = await vm.runInContext('createMaia2Engine(on_engine_response, 1500, 1500)', c);
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const AFTER = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
        now = 0; vm.runInContext('go()', c); eng.uci(`position fen ${START}`); eng.uci('go');            // go A: starts the cached net's load
        await new Promise(r => setTimeout(r, 0));
        now = 200; vm.runInContext('abandon(); go()', c); eng.uci(`position fen ${AFTER}`); eng.uci('go'); // the opponent moved: stop A, go B
        now = 3000; vm.runInContext('release3()', c);                                                     // the load ends 2.8 s after the stop
        for (let k = 0; k < 20; k++) await new Promise(r => setTimeout(r, 0));
        const got = vm.runInContext('passed', c);
        ok('ENGINEA-5: a stop charged during the opening-net load is paid by the stopped go; only the new position\'s line and move pass',
           JSON.stringify(got) === JSON.stringify(['info depth 1 multipv 1 score cp 10 pv e7e5', 'bestmove e7e5']), got);
    })().catch(e => { fails++; console.log('FAIL ENGINEA-5 checks threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.330 OPT-1: no Elo cap is offered for the cloud engines, which cannot apply one ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const gsrc = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return a < 0 || b < 0 ? '' : s.slice(a, b + to.length); };
    const c = vm.createContext({});
    vm.runInContext([cut(psrc, 'const ONE_PASS_ENGINES', ';'), cut(psrc, 'const NO_ELO_ENGINES', ';'), cut(psrc, 'const CLOUD_ENGINES', ';'),
                     cut(gsrc, 'const ONE_PASS = ', ';'), cut(gsrc, 'const NO_ELO = ', ';'),
                     'this.r = {panel: NO_ELO_ENGINES, cloud: CLOUD_ENGINES, settings: NO_ELO};'].join('\n'), c);
    const r = c.r || {};
    ok('OPT-1: every cloud engine is in the panel\'s NO_ELO_ENGINES, so its Elo row hides and no cap is claimed',
       (r.cloud || []).length === 2 && r.cloud.every(e => r.panel.includes(e)), r);
    ok('...and in the Settings page\'s NO_ELO, which stays a subset of the panel list', r.cloud.every(e => r.settings.includes(e))
       && r.settings.every(e => r.panel.includes(e)), r.settings);
}
// ---- audit 3.1.330 OPT-3: Tablebase, Opening Explorer or Play Book Moves turned on in Settings looks up the position on screen ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const keys = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS'), psrc.indexOf('\n];\n', psrc.indexOf('const LIVE_CONFIG_KEYS')) + 4);
    const wfn = declSrc(psrc, 'watch_config_changes') + '\n';
    // the real storage listener, driven with one Settings-page change at a time
    const c = vm.createContext({console: {log() {}, warn() {}}, asked: []});
    vm.runInContext(`var config = {tablebase: false, explorer: false, book_play: false}, PANEL_BOOTED = true, config_watch_on = false, listener = null;
        var last_eval = {fen: 'F'}, tablebase_data = {x: 1}, own_book = {x: 1}, explorer_out_of_book = true, explorer_empty_streak = 3;
        var resync_after_config_change = false, setup_fen = null, fen_request_inflight = false;
        const ARROW_COLOR_KEYS = []; const chrome = {storage: {onChanged: {addListener: (f) => { listener = f; }}}};
        function request_tablebase(f) { asked.push('tablebase ' + f); } function request_explorer(f) { asked.push('explorer ' + f); }
        function request_own_book(f) { asked.push('own_book ' + f); } function render_explorer() {}
        function update_tb_show_row() {} function draw_moves() {} function update_best_move() {}
        var last_eval_string = null; function update_evaluation() {}   // a tablebase change repaints the eval row (audit 3.1.337 POPUP1-4)
        function sync_quick_settings() {} function keep_alive() {} function keep_alive_wanted() {} function push_config() {}
        function request_fen() {} function on_new_pos() {}
        ${keys} ${wfn} watch_config_changes();`, c);
    const flip = (key, value) => {
        c.asked.length = 0;
        try { vm.runInContext('listener', c)({[key]: {newValue: JSON.stringify(value), oldValue: JSON.stringify(!value)}}, 'local'); }
        catch (e) { return ['threw ' + e.message]; }
        return c.asked.slice();
    };
    const tb = flip('tablebase', true);
    ok('OPT-3: Tablebase switched on from Settings asks the tablebase about the position on screen', tb.join() === 'tablebase F', tb);
    const ex = flip('explorer', true);
    ok('...Opening Explorer asks the explorer and the own book, and clears the out-of-book latch',
       ex.join() === 'explorer F,own_book F' && vm.runInContext('explorer_out_of_book === false && own_book === null', c), ex);
    const bk = flip('book_play', true);
    ok('...Play Book Moves the same', bk.join() === 'explorer F,own_book F', bk);
    vm.runInContext(`last_eval.fen = ''`, c);
    const none = flip('tablebase', false).concat(flip('explorer', false));
    ok('...with no position on screen yet nothing is asked', none.length === 0, none);
}
// ---- audit 3.1.330 NATIVEA-2 / SWALLOW-8: a clicker that answers with an error is not "not running" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const c = vm.createContext({console: {warn: () => {}}, Date, JSON, String, Error, TypeError, idle_hold_until: 0, shown: '',
        bgTrace: () => {}, set_idle_reason: (t) => { c.shown = t; },
        i18n: (k, d, v) => v ? String(d).replace(/\{(\w+)\}/g, (m, n) => (n in v ? v[n] : m)) : d});
    vm.runInContext(cut('function backend_refused(', 'async function dispatch_click_event(')
        + cut('async function backend_clicked(', 'async function request_backend_click('), c);
    const res = (status, body) => ({ok: status < 300, status, text: async () => body});
    const refusal = async (r) => { try { await c.backend_clicked(r); return null; } catch (e) { return e; } };
    (async () => {
        const e500 = await refusal(res(500, '{"error": "TypeError: unsupported operand type(s)"}'));
        const out = e500 && c.backend_refused(e500);
        ok('NATIVEA-2: an error answer is still a refusal (CDP takes the move)', !!(out && out.backendFailed), out);
        ok('NATIVEA-2: ...and the panel shows the clicker\'s own reason, not "Start mephisto-clicker.py"',
           /answered with an error \(HTTP 500: TypeError: unsupported operand/.test(c.shown) && !/Start mephisto-clicker/.test(c.shown), c.shown);
        const eHtml = await refusal(res(500, '<!doctype html><title>500 Internal Server Error</title>'));
        c.backend_refused(eHtml);
        ok('NATIVEA-2: an old clicker\'s HTML error page shows the status only', /\(HTTP 500\)/.test(c.shown), c.shown);
        c.backend_refused(new TypeError('Failed to fetch'));
        ok('NATIVEA-2: nothing answering still says to start the script', /not answering on localhost:8080/.test(c.shown), c.shown);
        ok('NATIVEA-2: a 200 is not a refusal', (await refusal(res(200, 'OK'))) === null);
        const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
        ok('NATIVEA-2: the error line is translated with its {reason}', /\{reason\}/.test(en['panel.msg.backend_error'] || ''));
        const py = fs.readFileSync(ROOT + '/src/scripts/mephisto-clicker.py', 'utf8');
        ok('NATIVEA-2: the clicker\'s timing and port flags parse as ints',
           ['--port', '--drag-time', '--drag-var'].every(f => new RegExp(`'${f}'[^\\n]*type=int`).test(py)));
    })();
}
// ---- audit 3.1.330 CLICKA-3: a drag on the Python backend is one drag, not two clicks ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const c = vm.createContext({console: {warn: () => {}}, Date, JSON, String, Error, TypeError, Number, idle_hold_until: 0, shown: '', calls: [], status: 200,
        bgTrace: () => {}, set_idle_reason: (t) => { c.shown = t; },
        i18n: (k, d, v) => v ? String(d).replace(/\{(\w+)\}/g, (m, n) => (n in v ? v[n] : m)) : d,
        call_backend: async (url, data) => { c.calls.push([url.replace('http://localhost:8080', ''), data]); return {ok: c.status < 300, status: c.status, text: async () => ''}; }});
    vm.runInContext(cut('function backend_refused(', 'async function dispatch_click_event(')
        + cut('async function dispatch_drag_event(', 'function resolve_click_tab(')
        + cut('async function backend_clicked(', 'const CALIBRATION_TARGET_NODES'), c);
    (async () => {
        const r = await c.dispatch_drag_event(10, 20, 30, 40, 7, 250, true);
        ok('CLICKA-3: the backend gets ONE /performDrag with both points and the drag floor',
           JSON.stringify(c.calls) === JSON.stringify([['/performDrag', {x0: 10, y0: 20, x1: 30, y1: 40, ms: 250}]]) && r === undefined, c.calls);
        c.calls = []; c.status = 404;
        const old = await c.dispatch_drag_event(10, 20, 30, 40, 7, 250, true);
        ok('CLICKA-3: a running clicker without /performDrag (404) is a refusal, so the move is played by CDP',
           !!(old && old.backendFailed) && c.calls.length === 1, {old, calls: c.calls});
        ok('CLICKA-3: ...and the panel says to restart the older copy', /older copy without drag support/.test(c.shown), c.shown);
        const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
        ok('CLICKA-3: that line is translated', !!en['panel.msg.backend_old']);
    })().catch(e => { fails++; console.log('FAIL CLICKA-3 checks threw: ' + (e && e.stack || e)); });
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok('CLICKA-3: the worker relays /performDrag', /BACKEND_URLS = \[[^\]]*'http:\/\/localhost:8080\/performDrag'/.test(b));
    const py = fs.readFileSync(ROOT + '/src/scripts/mephisto-clicker.py', 'utf8');
    ok('CLICKA-3: the clicker has the /performDrag route, a held-button drag', /@app\.route\('\/performDrag'/.test(py) && /pyautogui\.dragTo\(/.test(py));
}
// ---- audit 3.1.330 CLICKB-3: an early book answer does not bring back the last position's engine arrows ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnSrc = (head) => declSrc(psrc, headName(head)) + '\n';
    const onpA = psrc.indexOf('function on_new_pos(');
    const clr = psrc.indexOf('if (config.help_mode) request_clear_hint(); // position changed', onpA);
    const sixty = psrc.indexOf('const ply_count', clr);   // the clear and its neighbours, up to the new-game reset
    const sent = [];
    const c = vm.createContext({config: {help_mode: true}, explorer_data: null, last_eval: {fen: 'A'},
        engine_hint_arrows: [], snap_region: () => null, user_color: (k, d) => d,
        request_draw_hint: (a) => sent.push(a.map(x => x.move)), request_clear_hint: () => sent.push('clear'),
        last_capture_from: () => null, clear_next_move_eta() {}, humanize_roll: null, premove_tracker: null,
        startFen: null, fen: 'B', moves: ''});
    vm.runInContext(`const BOOK_COLORS = ['#14b8a6'];` + fnSrc('function book_arrow_specs(fen) {') + fnSrc('function push_hint_arrows() {'), c);
    // position A: the engine's first line drew e2e4 for the site board
    vm.runInContext(`engine_hint_arrows = [{move: 'e2e4', width: 0.25, color: '#000'}];`, c);
    // the move lands: position B. on_new_pos's clear (real source), then the book answer for B beats the engine
    vm.runInContext(psrc.slice(clr, sixty), c);
    vm.runInContext(`last_eval = {fen: 'B'}; explorer_data = {fen: 'B', moves: [{uci: 'g8f6', white: 5, draws: 1, black: 2}]}; push_hint_arrows();`, c);
    const last = sent[sent.length - 1];
    ok('CLICKB-3: the book answer for the new position sends only its own arrows, not the old engine set',
       sent[0] === 'clear' && JSON.stringify(last) === '["g8f6"]', sent);
    const sus = psrc.slice(psrc.indexOf('    suspend: () => {'), psrc.indexOf('PANEL_BOOTED = false;', psrc.indexOf('    suspend: () => {')));
    ok('CLICKB-3: closing the panel drops the kept engine set too', /engine_hint_arrows = \[\];/.test(sus));
}
// ---- audit 3.1.330 PAGEA-6: the in-page board never falls back to a site-relative piece path ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('pieceTheme: ', psrc.indexOf('board = MephistoBoard(\'board\', {'));
    const expr = /^pieceTheme: (.*?),\s*(\/\/.*)?$/m.exec(psrc.slice(a))[1];
    const doc = {};
    const theme = (inPage) => vm.runInNewContext(expr, {PANEL_ROOT: inPage ? {} : doc, document: doc, pieceSet: 'cburnett', ext: 'svg'});
    ok('PAGEA-6: in-page the board gets no piece path to fall back to', theme(true) === '', theme(true));
    ok('PAGEA-6: ...the toolbar popup keeps its own extension path', theme(false) === '/res/chesspieces/cburnett/{piece}.svg', theme(false));
    // the worker side, real buildPieces: one failed fetch must not reject the whole map
    const bsrc = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const c = vm.createContext({MIME: {svg: 'image/svg+xml'}, PIECES: ['wK', 'wQ', 'bK'],
        dataUri: async (path) => { if (path.includes('/wQ.')) throw new TypeError('Failed to fetch'); return 'data:' + path; }});
    vm.runInContext((declSrc(bsrc, 'buildPieces') + '\n'), c);
    (async () => {
        let got;
        try { got = await vm.runInContext("buildPieces('cburnett', 'svg')", c); } catch (e) { got = 'rejected: ' + e.message; }
        ok('PAGEA-6: one piece that fails to load costs that piece, not the whole map',
           got && typeof got === 'object' && got.wK && got.bK && !('wQ' in got), got);
    })();
}
// ---- audit 3.1.330 PLAYB-1, cap dropped after v3.1.331: owed errors are paid at the full per-class rate, with no cap on one move's total
// (the cap cost the 1500 calibration 10.38/4.47/1.09 -> 7.30/2.36/0.56%; owner call: calibration first) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext(declsOf(s, HZ_MATCH_NAMES), c);
    const v = (e) => JSON.parse(vm.runInContext(`JSON.stringify(${e})`, c));
    // 8 book moves at 1500: each one is settled as owed (played 0), as on_engine_best_move does since PLAY-1
    const base = v('hz_match_shares(1500)');
    const owed = v(`(() => { let d = null; for (let i = 0; i < 8; i++) d = hz_match_settle(d, hz_match_shares(1500), 0); return d; })()`);
    const after = v(`hz_match_with_debt(hz_match_shares(1500), ${JSON.stringify(owed)})`);
    const err = (x) => x[2] + x[3] + x[4], good = (x) => x[0] + x[1];
    ok('PLAYB-1: the book moves still leave every error class owed (PLAY-1 kept)', owed[2] > 0.7 && owed[3] > 0.4 && owed[4] > 0.3, owed);
    // the v3.1.331 cap held errors to double the rating's rate here (good > 0.5); without it each class
    // gets its full 4x extra and the good moves give it all up
    ok('no cap: the first move out of an 8-move book pays each class its full extra (min of 4x its share and half its debt)',
       [2, 3, 4].every(i => Math.abs(after[i] - (base[i] + Math.min(4 * base[i], owed[i] / 2))) < 1e-9)
       && err(after) > 2 * err(base) && good(after) < 0.5, {base, after});
    const small = v(`hz_match_with_debt(hz_match_shares(1500), [0, 0, 0, 0.2, 0])`);
    ok('...a small debt is paid as before (half of it added to its class)', Math.abs(small[3] - (base[3] + 0.1)) < 1e-9, small);
    // a time scramble whose error shares already exceed the good ones: the debt may take all the good moves
    const scr = v(`hz_match_with_debt([0.2, 0.1, 0.3, 0.2, 0.2], [0, 0, 5, 5, 5])`);
    ok('...where the errors already outweigh the good moves, the debt may take all of them', good(scr) < 1e-9, scr);
}
// ---- audit 3.1.330 PLAYB-2: a turn searched twice advances Humanize's per-move state once, and Session Stats counts it once ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => { try { return declSrc(s, n) + '\n'; } catch (e) { return ''; } };
    const has = s.includes('function hz_turn_begin(');
    const c = vm.createContext({console: {log() {}, warn() {}}, Math, Date, Map, String, parseInt, Number, Infinity});
    // the real humanize_pick with the real debt arithmetic, the roll stubbed to a mistake on the second line
    vm.runInContext(`var config = {humanize: true, variant: 'chess', maia3_elo: 1500, engine: 'stockfish'};
        var turn = 'w', last_our_eval = null, humanize_roll = {r: 50}, hz_match_state = null, hz_think_rhythm = null;
        var last_pos = {moves: 'e2e4 e7e5 g1f3 b8c6 f1c4 d7d6 b1c3 c8g4 h2h3 g4h5 f3e5 h5d1'};
        var last_eval = {fen: 'r2qkbnr/ppp2ppp/2np4/4N3/2B1P3/2N4P/PPPP1PP1/R1BbK2R w KQkq - 0 7', lastMove: 'h5d1',
            lines: [{move: 'c4f7', pv: 'c4f7', score: 30}, {move: 'c3d1', pv: 'c3d1', score: -150}]};
        const HZ_WIN_CP = 300, HZ_PUNISH_CP = 200, HZ_MATCH_DEFAULT = true, ONE_PASS_ENGINES = [], HUMAN_TIME_MEAN = {};
        ${declSrc(s, 'HZ_MATCH_LABEL')}
        ${declSrc(s, 'HZ_DEBT_PAY')}
        ${fnS('hz_match_with_debt')}${fnS('hz_match_settle')}
        function line_cp_ours(l) { return l.score; } function win_percent(cp) { return 50 + cp / 10; }
        function Chess() { return {moves: () => ['a', 'b']}; }
        function first_move() { return false; } function in_opening() { return false; } function hz_opening_ok() { return true; }
        function premove_reply_playable() { return true; } function humanize_rates_now() { return {}; } function hz_maia_probs() { return null; }
        function humanize_flag(k, d) { return d; } function humanize_thresholds() { return {blunder: 1000, inaccuracy: 50, fourth: 20}; }
        function hz_natural_hang() { return true; } function hz_hangs() { return false; } function hz_exposure() { return null; }
        function hz_win_floor() { return -Infinity; } function hz_mate_in() { return null; } function hz_simplify_hold() { return false; }
        function humanize_target() { return null; } function humanize_game_run() { return null; } function is_one_pass() { return false; }
        function humanize_tc_inputs() { return null; } function hz_match_shares() { return [0.5, 0.2, 0.15, 0.1, 0.05]; }
        function hz_type_classifier() { return null; } function hz_type_mix() { return null; }
        function hz_hidden_of() { return false; } function hz_drop_class() { return 3; } function complexity_k() { return 1; }
        function clock_budget_ms() { return null; } function hz_clock_rail(t) { return t; } function in_time_trouble() { return false; }
        function hz_match_pick(cands) { return {cand: cands[1], rolled: 3, played: 3}; }
        var swings = []; function hz_punish_keep(swing) { swings.push(swing); return 1; }
        ${has ? declSrc(s, 'hz_turn') + '\n' + fnS('hz_turn_begin') : 'function hz_turn_begin() {}'}
        ${fnS('humanize_pick')}`, c);
    // the opponent just hung their queen: we were at -300 after our move, the best line now reads +30
    vm.runInContext(`last_our_eval = -300; hz_turn_begin(); humanize_pick('c4f7')`, c);
    const once = vm.runInContext('JSON.stringify(hz_match_state.debt)', c);
    // a resume re-push of the same turn: searched and picked again
    vm.runInContext(`hz_turn_begin(); humanize_pick('c4f7')`, c);
    const twice = vm.runInContext('JSON.stringify(hz_match_state.debt)', c), swings = vm.runInContext('swings', c);
    ok('PLAYB-2: a re-search of the same turn measures the punish swing from the eval after our last move again (was ~0 on the second pass)',
       has && swings.length === 2 && swings[0] === 330 && swings[1] === 330, swings);
    ok('...and Err Like Your Rating\'s debt is settled once for the turn, not twice', has && once === twice, {once, twice});
    // the next turn of ours moves the state on as before
    vm.runInContext(`last_pos = {moves: last_pos.moves + ' c4f7 e8e7'}; last_eval = {...last_eval, fen: 'next w - - 0 8'}; hz_turn_begin(); humanize_pick('c4f7')`, c);
    ok('...a new turn starts from what the last pick left (the swing is measured from it, the debt moves on)',
       vm.runInContext('swings[2]', c) !== 330 && vm.runInContext('JSON.stringify(hz_match_state.debt)', c) !== once, [vm.runInContext('swings', c), vm.runInContext('hz_match_state.debt', c)]);
    ok('...wired: on_engine_best_move opens the turn right before humanize_pick',
       /hz_turn_begin\(\);[^\n]*\n\s*const pick = humanize_pick\(best, /.test(s));
    // Session Stats: a setting that re-analyses blanks last_eval.fen while our move waits; the same position comes back
    const request_automove_src = declSrc(s, 'request_automove') + '\n';
    const clrAt = s.indexOf('session_counted_fen = null;', s.indexOf('function on_new_pos('));
    const clr = s.slice(s.lastIndexOf('\n', clrAt) + 1, s.indexOf('\n', clrAt));
    const d = vm.createContext({console: {log() {}}, Date, Number, Math, counted: [], sent: []});
    vm.runInContext(`var setup_fen = null, config = {}, last_eval = {fen: 'P w'}, analysed_push_key = 'k', our_turn_at = 0, session_counted_fen = null;
        const bgTrace = () => {}; const our_side = () => 'white'; const safe_deselect_square = () => null;
        const fresh_timing = () => ({think_time: 500}); const move_situation = () => '';
        const session_note_move = (ms) => counted.push(ms); const send_to_active_tab = (m) => sent.push(m);
        function new_pos(fen) { ${clr}
            last_eval = {fen}; }
        ${request_automove_src}`, d);
    vm.runInContext(`request_automove('e2e4'); last_eval.fen = ''; new_pos('P w'); request_automove('e2e4')`, d);
    ok('PLAYB-2: a move re-sent after a setting blanked last_eval is counted once in Session Stats', d.sent.length === 2 && d.counted.length === 1, {sent: d.sent.length, counted: d.counted});
    vm.runInContext(`new_pos('Q b'); new_pos('P w'); request_automove('e2e4')`, d);
    ok('...a repetition after another position still counts', d.counted.length === 2, d.counted);
}
// ---- audit 3.1.330 PLAYB-3: the punish swing is measured from the eval of the move we played, not the best line's ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => { try { return declSrc(s, n) + '\n'; } catch (e) { return ''; } };
    const has = s.includes('function hz_note_played(');
    const c = vm.createContext({console: {log() {}, warn() {}}, Math, Date, Map, String, parseInt, Number, Infinity});
    // the real humanize_pick with the real debt arithmetic, the roll stubbed to a mistake on the second line
    vm.runInContext(`var config = {humanize: true, variant: 'chess', maia3_elo: 1500, engine: 'stockfish'};
        var turn = 'w', last_our_eval = null, humanize_roll = {r: 50}, hz_match_state = null, hz_think_rhythm = null;
        var last_pos = {moves: 'e2e4 e7e5 g1f3 b8c6 f1c4 d7d6 b1c3 c8g4 h2h3 g4h5 f3e5 h5d1'};
        var last_eval = {fen: 'r2qkbnr/ppp2ppp/2np4/4N3/2B1P3/2N4P/PPPP1PP1/R1BbK2R w KQkq - 0 7', lastMove: 'h5d1',
            lines: [{move: 'c4f7', pv: 'c4f7', score: 30}, {move: 'c3d1', pv: 'c3d1', score: -150}]};
        const HZ_WIN_CP = 300, HZ_PUNISH_CP = 200, HZ_MATCH_DEFAULT = true, ONE_PASS_ENGINES = [], HUMAN_TIME_MEAN = {};
        ${declSrc(s, 'HZ_MATCH_LABEL')}
        ${declSrc(s, 'HZ_DEBT_PAY')}
        ${fnS('hz_match_with_debt')}${fnS('hz_match_settle')}
        function line_cp_ours(l) { return l.score; } function win_percent(cp) { return 50 + cp / 10; }
        function Chess() { return {moves: () => ['a', 'b']}; }
        function first_move() { return false; } function in_opening() { return false; } function hz_opening_ok() { return true; }
        function premove_reply_playable() { return true; } function humanize_rates_now() { return {}; } function hz_maia_probs() { return null; }
        function humanize_flag(k, d) { return d; } function humanize_thresholds() { return {blunder: 1000, inaccuracy: 50, fourth: 20}; }
        function hz_natural_hang() { return true; } function hz_hangs() { return false; } function hz_exposure() { return null; }
        function hz_win_floor() { return -Infinity; } function hz_mate_in() { return null; } function hz_simplify_hold() { return false; }
        function humanize_target() { return null; } function humanize_game_run() { return null; } function is_one_pass() { return false; }
        function humanize_tc_inputs() { return null; } function hz_match_shares() { return [0.5, 0.2, 0.15, 0.1, 0.05]; }
        function hz_type_classifier() { return null; } function hz_type_mix() { return null; }
        function hz_hidden_of() { return false; } function hz_drop_class() { return 3; } function complexity_k() { return 1; }
        function clock_budget_ms() { return null; } function hz_clock_rail(t) { return t; } function in_time_trouble() { return false; }
        function hz_match_pick(cands) { return {cand: cands[1], rolled: 3, played: 3}; }
        var swings = []; function hz_punish_keep(swing) { swings.push(swing); return 1; }
        ${has ? fnS('hz_note_played') : 'function hz_note_played() {}'}
        ${fnS('humanize_pick')}`, c);
    // our move: Humanize plays the rolled mistake c3d1 (-150) over c4f7 (+30)
    vm.runInContext(`last_our_eval = 0; var p = humanize_pick('c4f7'); hz_note_played(p.move)`, c);
    const played = vm.runInContext('p.move', c), after = vm.runInContext('last_our_eval', c);
    // their reply hangs a knight: the best line now reads +150 for us, 300 cp better than after our move
    vm.runInContext(`last_eval = {...last_eval, fen: 'next w - - 0 8', lines: [{move: 'a1a2', pv: 'a1a2', score: 150}, {move: 'b1b2', pv: 'b1b2', score: 0}]}; humanize_pick('a1a2')`, c);
    const swings = vm.runInContext('swings', c);
    ok('PLAYB-3: after our own 180 cp deviation, an opponent handing 300 cp back reads as a 300 swing (punished), not 120',
       has && played === 'c3d1' && after === -150 && swings[1] === 300, {played, after, swings});
    // a book or tablebase move that replaced Humanize's pick: its own line, and a move outside the list keeps the best's
    vm.runInContext(`last_eval = {...last_eval, lines: [{move: 'a1a2', pv: 'a1a2', score: 150}, {move: 'b1b2', pv: 'b1b2', score: 40}]}; last_our_eval = 150; hz_note_played('b1b2')`, c);
    const b = vm.runInContext('last_our_eval', c);
    vm.runInContext(`last_our_eval = 150; hz_note_played('h7h8')`, c);
    ok('...an override\'s own line is used, an unlisted move leaves the best line\'s eval', has && b === 40 && vm.runInContext('last_our_eval', c) === 150, [b, vm.runInContext('last_our_eval', c)]);
    ok('...wired: on_engine_best_move notes the move it hands to request_automove, after book, tablebase and style have had their say',
       /if \(pick\.move !== best\) console\.log\(`Humanize: playing \$\{pick\.move\} over \$\{best\}`\);\s*hz_note_played\(pick\.move\);/.test(s));
}
// ---- audit 3.1.330 PLAYA-3: the Player Book plays only in standard chess, and is built only from standard games ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = {console: {log() {}, warn() {}}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var config = {}; var last_eval = {fen: ""}; var detected_prefix = "li";\n'
        + 'function our_side() { return "white"; }\nfunction notate(fen, uci) { return uci; }\nfunction update_best_move() {}\n'
        + 'var chrome = {runtime: {sendMessage() {}, lastError: null}};\nvar MephistoConfig = {get: () => null, set() {}};\n'
        + pj.slice(pj.indexOf('const OPP_PREP_MIN_CLOCK_S'), pj.indexOf('const SECOND_OPINION_LOW')), c);
    const fen = new c.Chess('chess').fen();
    const START = fen.split(' ').slice(0, 2).join(' ');
    vm.runInContext(`player_book = new Map(Object.entries(${JSON.stringify({[START]: {e2e4: 3}})}));`, c);
    const at = (variant) => { c.config = {player_book: true, player_book_user: 'me', variant}; return c.player_book_pick(fen); };
    ok('PLAYA-3: the Player Book plays its move in standard chess', at('chess') === 'e2e4' && at(undefined) === 'e2e4', [at('chess'), at(undefined)]);
    ok('...and nothing in Atomic, Three-check, King of the Hill, Antichess or Chess960, whose first positions share the key',
       ['atomic', '3check', 'kingofthehill', 'antichess', 'fischerandom'].every(v => at(v) === null));

    // the worker side: which archive games reach the book
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ctx = vm.createContext({});
    vm.runInContext((declSrc(bg, 'splitPgnGames') + '\n'), ctx);
    const pgn = (tags, moves) => tags.map(([k, v]) => `[${k} "${v}"]`).join('\n') + `\n\n${moves} 1-0`;
    const blob = [
        pgn([['White', 'std'], ['Black', 'x'], ['Variant', 'Standard'], ['Result', '1-0']], '1. e4 e5'),
        pgn([['White', 'cc'], ['Black', 'x'], ['Result', '1-0']], '1. d4 d5'),
        pgn([['White', 'c960'], ['Black', 'x'], ['Variant', 'Chess960'], ['SetUp', '1'], ['FEN', 'bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w KQkq - 0 1'], ['Result', '1-0']], '1. g3 g6'),
        pgn([['White', 'odds'], ['Black', 'x'], ['SetUp', '1'], ['FEN', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN1 w Qkq - 0 1'], ['Result', '1-0']], '1. e4 e5'),
        pgn([['White', 'fp'], ['Black', 'x'], ['Variant', 'From Position'], ['Result', '1-0']], '1. Nf3 Nf6'),
        pgn([['White', 'atom'], ['Black', 'x'], ['Variant', 'Atomic'], ['Result', '1-0']], '1. Nf3 d5'),
    ].join('\n\n');
    const kept = vm.runInContext(`splitPgnGames(${JSON.stringify(blob)})`, ctx).map(g => g.white);
    ok('PLAYA-3: the archive split keeps standard games (tagged Standard or untagged) and drops Chess960, odds, From Position and variant games',
       kept.join() === 'std,cc', kept);
    const a = bg.indexOf('async function fetchArchivePgn('), b = bg.indexOf('async function oppPrepLookup(', a);
    const files = {'arch': {archives: ['m1']}, 'm1': {games: [{pgn: 'g1', rules: 'chess'}, {pgn: 'g2', rules: 'threecheck'}, {pgn: 'g3', rules: 'kingofthehill'}, {pgn: 'g4'}, {pgn: 'g5', rules: 'chess960'}]}};
    const fx = vm.createContext({
        archiveFetch: async (u) => { const k = u.includes('/games/archives') ? 'arch' : u; return {ok: true, json: async () => files[k]}; },
        lichess_blocked: () => false, lichess_note_response: () => {}, encodeURIComponent, Promise, Error, Math,
    });
    vm.runInContext(bg.slice(a, b), fx);
    vm.runInContext(`fetchArchivePgn('chesscom', 'x', 40).then(t => { out = t.split('\\n\\n'); })`, fx);
    setTimeout(() => ok('...and a chess.com month keeps only games whose rules are chess', (fx.out || []).join() === 'g1,g4', fx.out), 0);
}
// ---- audit 3.1.330 ANALYSISB-6 = SWALLOW-7: a book imported in Settings reaches a panel that had found none ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const cut = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const F = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    let book = null, asked = 0;
    const listeners = [];
    const c = vm.createContext({console, config: {book_play: true, variant: 'chess'}, PANEL_BOOTED: true, last_eval: {fen: F},
        chrome: {runtime: {lastError: null, onMessage: {addListener: (f) => listeners.push(f)},
            sendMessage: (msg, cb) => { if (msg.bookLookup) { asked++; cb({moves: book}); } }}}});
    try { vm.runInContext(cut(pj, 'let own_book = null;', '// Fire-and-forget. Never awaited by the move path (see the note above).\nfunction request_explorer'), c); }
    catch (e) { console.log('slice threw: ' + e.message); }
    c.request_own_book(F);
    c.request_own_book(F);
    ok('ANALYSISB-6: with no book loaded the panel asks once and latches', asked === 1 && vm.runInContext('own_book_absent', c) === true, asked);
    // the user imports a .bin on the Settings page; the worker relays bookChanged
    book = [{uci: 'e2e4', weight: 5}];
    listeners.forEach(f => { try { f({bookChanged: true}); } catch (e) { /* */ } });
    ok('ANALYSISB-6: the relayed bookChanged makes the open panel ask again at once and take the new book',
       asked === 2 && vm.runInContext('own_book && own_book.fen === last_eval.fen && own_book.moves[0].uci', c) === 'e2e4',
       {asked, own_book: vm.runInContext('own_book', c)});
    const before = asked;
    listeners.forEach(f => { try { f({fromOffscreen: true, kind: 'line', line: 'x'}); } catch (e) { /* */ } });
    ok('ANALYSISB-6: other messages do not touch the book state', asked === before);
    ok('ANALYSISB-6: the worker relays the Settings page\'s bookChanged to every tab',
       /if \(msg\.bookChanged\) \{[\s\S]{0,200}chrome\.tabs\.query\(\{\}[\s\S]{0,120}chrome\.tabs\.sendMessage\(t\.id, \{bookChanged: true\}/.test(bg));
}
// ---- audit 3.1.330 ANALYSISB-7: the panel's explorer box never shows the previous position's book moves ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = pj.indexOf(from), b = pj.indexOf(to, a); return (a < 0 || b < 0) ? '' : pj.slice(a, b); };
    const box = {innerHTML: '', style: {display: 'none'}};
    let pending = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, config: {explorer: true}, document: {hidden: false},
        PANEL_ROOT: {getElementById: (id) => id === 'book-lines' ? box : null},
        apply_explorer: () => {}, draw_book_moves: () => {}, explorer_enabled: () => true,
        chrome: {runtime: {lastError: null, sendMessage: (msg, cb) => { if (msg.explorerLookup) pending.push({fen: msg.explorerLookup.fen, cb}); }}}});
    try {
        vm.runInContext('var explorer_wanted = null, explorer_data = null, explorer_out_of_book = false, explorer_error = null, explorer_empty_streak = 0;\n'
            + cut('const esc_html = ', '\n\n') + '\n'   // render_explorer escapes the explorer's text (audit 3.1.335 POPUP1-2)
            + declSrc(pj, 'group_digits') + '\n'          // and groups its counts (audit 3.1.343 VIS-I18N-7)
            + cut('function render_explorer()', '// The panel is a fixed-size box')
            + cut('// Fire-and-forget. Never awaited by the move path (see the note above).\nfunction request_explorer', '// Weighted-random pick'), c);
    } catch (e) { console.log('slice threw: ' + e.message); }
    const A = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const B = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const C = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const answer = (san) => { const p = pending.shift(); p?.cb({moves: [{san, white: 5, draws: 3, black: 2}], opening: {eco: 'A00', name: 'Line ' + san}}); };
    const run = (f) => { try { f(); } catch (e) { box.innerHTML = 'threw ' + e.message; } };
    run(() => { c.request_explorer(A); answer('e4'); });
    ok('ANALYSISB-7: the answer for the position shows its rows', /<b>e4<\/b>/.test(box.innerHTML) && box.style.display === '', box.innerHTML);
    run(() => c.request_explorer(B));
    ok('ANALYSISB-7: while the next position\'s lookup is out, the previous rows and opening name are gone',
       !/e4|Line/.test(box.innerHTML), box.innerHTML);
    ok('ANALYSISB-7: ...and the box keeps its place rather than collapsing on every move', box.style.display === '', box.style.display);
    run(() => answer('e5'));
    ok('ANALYSISB-7: the new answer shows the new rows', /<b>e5<\/b>/.test(box.innerHTML), box.innerHTML);
    c.document.hidden = true;
    run(() => c.request_explorer(C));
    ok('ANALYSISB-7: a position that sends no lookup (hidden tab) does not keep showing the previous rows',
       pending.length === 0 && !/e5|Line/.test(box.innerHTML), box.innerHTML);
    c.document.hidden = false;
    run(() => c.request_explorer(B));
    ok('ANALYSISB-7: back on the answered position its rows return without a new lookup', pending.length === 0 && /<b>e5<\/b>/.test(box.innerHTML), box.innerHTML);
}
// ---- audit 3.1.330 BOUNDARY-2: an installed native host older than the panel's protocol is shown as out of date ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const want = +((psrc.match(/const NATIVE_HOST_PROTOCOL = (\d+);/) || [])[1]);
    ok('BOUNDARY-2: the panel declares the host protocol it expects', want >= 1, want);
    // every host the installer copies reports the same number in its ping
    const hosts = fs.readdirSync(ROOT + '/native-host').filter(f => /-host\.py$/.test(f));
    const off = hosts.filter(f => {
        const s = fs.readFileSync(ROOT + '/native-host/' + f, 'utf8');
        return +((s.match(/^HOST_PROTOCOL = (\d+)$/m) || [])[1]) !== want || !/'ok': True, 'protocol': HOST_PROTOCOL\}/.test(s);
    });
    ok('BOUNDARY-2: every native-host/*-host.py reports HOST_PROTOCOL in its ping, equal to the panel\'s', hosts.length >= 2 && off.length === 0, off);
    // the real probe + health dot, against a fake port answering a given ping frame
    const a = psrc.indexOf('function native_host_available('), b = psrc.indexOf('\n}\n', psrc.indexOf('function native_host_probe(')) + 3;
    const refresh_engine_health_src = declSrc(psrc, 'refresh_engine_health') + '\n';
    const dot = async (reply) => {
        const el = {style: {}, className: '', title: ''}, traced = [];
        const c = vm.createContext({Promise, Number, Boolean, setTimeout, console,
            PANEL_ROOT: {getElementById: () => el}, NATIVE_ENGINES: ['sf19-native'], config: {engine: 'sf19-native'},
            native_port_name: () => 'sf19-native', i18n: (k, d, v) => v ? d.replace(/\{(\w+)\}/g, (m, x) => (x in v ? v[x] : m)) : d, bgTrace: (...x) => traced.push(x),
            chrome: {runtime: {connect: () => { const l = {}; return {
                onMessage: {addListener: (f) => { l.msg = f; }}, onDisconnect: {addListener: (f) => { l.dis = f; }},
                postMessage: () => setTimeout(() => reply ? l.msg(reply) : l.dis()), disconnect() {}}; }}}});
        vm.runInContext(psrc.slice(a, b) + refresh_engine_health_src, c);
        await vm.runInContext('refresh_engine_health()', c);
        return {cls: el.className, title: el.title, traced: traced.length};
    };
    const cur = await dot({id: -1, ok: true, protocol: want}), old = await dot({id: -1, ok: true}), lower = await dot({id: -1, ok: true, protocol: want - 1});
    const none = await dot(null), fatal = await dot({fatal: 'gone'});
    ok('BOUNDARY-2: a host that reports the expected protocol is green', cur.cls === 'ok', cur);
    ok('BOUNDARY-2: a host from before the field (ping answers {ok:true}) is amber with "re-run the installer", and traced',
       old.cls === 'old' && /re-run the native-host installer/.test(old.title) && old.traced === 1, old);
    ok('BOUNDARY-2: ...and so is one reporting a lower protocol', lower.cls === 'old', lower);
    ok('BOUNDARY-2: no host is still red', none.cls === 'down' && fatal.cls === 'down', [none, fatal]);
    ok('BOUNDARY-2: the self-test does not pass an out-of-date host', /nativeOK = !!frame && !native_host_outdated\(frame\);/.test(psrc));
    ok('BOUNDARY-2: the amber dot has its colour', /#engine-health\.old \{ background: #[0-9a-f]{6}; \}/.test(fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8')));
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + l + '.json', 'utf8'));
    const langs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => f.slice(0, -5));
    ok('BOUNDARY-2: both new strings exist in all 14 locales', langs.length === 14 && langs.every(l => loc(l)['panel.native_host_old'] && loc(l)['panel.native_host_old_short']));
    ok('BOUNDARY-2: the README tells updaters to re-run the native installer', /After \*\*updating\*\* Mephisto, re-run the install command/.test(fs.readFileSync(ROOT + '/README.md', 'utf8')));
})().catch(e => { fails++; console.log('FAIL BOUNDARY-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L24: a classifier or chess.com review that lands on another options page ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    // the real click handler, by its registration statement; `away()` drops the Review DOM mid-run
    const handler = (head) => { const a = rj.indexOf(head); return a < 0 ? '' : rj.slice(a, rj.indexOf('\n        });\n', a) + 12); };
    const fn = (head) => declSrc(rj, headName(head)) + '\n';
    const el = () => ({value: '', textContent: '', disabled: false, classList: {add() {}, remove() {}, toggle() {}},
                       scrollIntoView() {}, addEventListener(ev, f) { this.click = f; }});
    const run = async (src, ids, extra) => {
        let els = Object.fromEntries(ids.map(id => [id, el()]));
        if (els.rv_ccr_strength) els.rv_ccr_strength.value = 'Standard';
        const away = () => { els = {}; };
        const c = vm.createContext({console: {warn() {}}, JSON, Math, String, $: (id) => els[id] || null,
            running: false, cancel: false, report: null, batchReports: null, renderBatch() {}, progress() {}, ...extra(away)});
        vm.runInContext(src, c);
        let thrown = null;
        try { await els[ids[0]].click(); } catch (e) { thrown = String(e); }
        return {c, thrown};
    };

    // chess.com's classifier: the run ends while another options page is open
    const said = [];
    const ee = await run(handler("$('rv_ee_run')?.addEventListener('click', async () => {"),
        ['rv_ee_run', 'rv_run', 'rv_stop'], (away) => ({
            games: [{tags: {}}], eeSay: (t, bad) => said.push([t, !!bad]), eeCached: async () => ({}), eeSync() {},
            selectedGame: () => ({tags: {}}), eeTier: () => ({movetime: 1000, build: 'x', label: 'Card'}),
            sfCached: async () => ({}), buildPositions: () => ({positions: [], moves: []}),
            sfSearch: async () => away(), EE_MULTIPV: 2, EE_DEPTH: 10,
            cfg: () => false, lookupOpening: async () => ({}), assemble: () => ({}), sfNiceName: () => 'SF',
            SF16_BUILD: 'y', eeRun: async () => ({}), eeCommands: () => [], eeElo: () => null, applyEeVerdict() {},
            gameText: () => '', renderReport() {}, eeEngineLabel: () => '', eeInstalled: 1, disposeRig() {}, settleStopNote() {}}));
    ok('L24: a classifier run that ends on another options page keeps its success, not a TypeError',
       !ee.thrown && said.length > 0 && /^Classified by/.test(said[said.length - 1][0]) && !said.some(s => s[1]), said);

    // chess.com Game Review online: the answer lands while another options page is open
    const ccr = await run(handler("$('rv_ccr_run')?.addEventListener('click', async () => {") + fn('function renderCcrReport(')
                          + (declsOf(rj, ['awayStatus', 'statusLine', 'ccrPaneAway', 'ccrPane']) + '\n'),
        ['rv_ccr_run', 'rv_game_select', 'rv_ccr_out', 'rv_ccr_status', 'rv_ccr_strength', 'rv_ccr_copy',
         'rv_ccr_save', 'rv_ccr_ticket', 'rv_pgn', 'rv-report', 'rv_export', 'rv_fit'], (away) => ({
            games: [{}], gameText: () => '1. e4 e5 *', ccrConsent: async () => true, buildCcrGame: () => ({}),
            chrome: {runtime: {sendMessage: async () => { away(); return {decoded: {review: {moves: [{}]}}}; }}},
            buildCcrReport: () => ({ccr: true, ccrStrength: null, moves: []}), renderCcrReview: () => '',
            ccrJson: '', ccrLastError: '', ccrLastDetail: '', MephistoI18n: {errText: (k) => k}, CCR_TIER_SENT: 'Standard',
            renderHeader() {}, renderCards() {}, renderGraph() {}, renderMoves() {}, ensureBoard() {}, showPly() {}}));
    ok('L24: a chess.com review answered on another options page does not throw', !ccr.thrown, ccr.thrown);
    const tier = vm.runInContext('report && report.ccrStrength', ccr.c);
    ok('L24: ...and keeps its strength tier for the revisit\'s header', tier === 'Standard', tier);
})();
// ---- L12 (audit 3.1.330 follow-up): a chess tab whose panel never booted does not dispose the toolbar popup's engine ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const slice = (a, b) => { const s = src.indexOf(a); const e = src.indexOf(b, s); return s < 0 || e < 0 ? '' : src.slice(s, e); };
    const sus = slice('    suspend: () => {', '\n    // King-switch tap');
    const stop = slice('function stop_current_engine() {', '\nfunction native_bg() {');
    const m2 = slice('function maia2_client() {', '\n// Fire the second inference');
    if (!sus || !stop || !m2) { fails++; console.log('FAIL L12: could not slice suspend / stop_current_engine / maia2_dispose'); }
    else {
        const sent = [];
        const c = vm.createContext({chrome: {runtime: {sendMessage: (m) => sent.push(m.clientId + ' ' + m.cmd)}}, clearInterval() {}, clearTimeout() {}});
        vm.runInContext(`var PANEL_BOOTED = false, ENGINE_CLIENT = 'toolbar', fen_poll_timer = null, maia2 = null, native_bg_port = null,
            native_bg_port_name = null, engine_ready = false, last_init_fp = null, engine_hint_arrows = [], user_arrows = [], ua_last_sent = '',
            setup_fen = null, snap_crop = null, setup_view = null, turn_override = null, turn_detected_prev = null, turn_detected_board = null, panel_rebuild_pending = false,
            puzzle_move_timer = null, puzzle_retry_timer = null, snap_gen = 0;
            function abandon_search() {} function dispose_threat_human() {} function ua_dispose() {} function snap_follow_stop() {} function stash_setup_state() {}
            ${stop}\n${m2}\nvar P = {${sus}};`, c);
        vm.runInContext('P.suspend()', c);
        ok('L12: suspend() in a never-booted copy (ENGINE_CLIENT still "toolbar") sends nothing to the offscreen host', sent.length === 0, sent);
        vm.runInContext("PANEL_BOOTED = true; ENGINE_CLIENT = '42'; P.suspend()", c);
        ok('...while a booted panel still disposes its own client and its :m2 on close',
           sent.includes('42 dispose') && sent.includes('42:m2 dispose') && !sent.some(s => /^toolbar/.test(s)), sent);
    }
}
// ---- L10 (audit 3.1.330 follow-up): the toolbar popup's Read Position asks for no snapCaptured notice ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head, end) => { const a = s.indexOf(head), b = s.indexOf(end, a); return a < 0 || b < 0 ? '' : s.slice(a, b); };
    const code = fn('async function with_panel_hidden(', '\n}\n') + '\n}\n'
        + fn('function download_progress_text(', '\n}\n') + '\n}\n'
        + fn('async function snap_position(', '\n    // The recogniser reports placement only') + '\n}\n';
    const read = async (inPage) => {
        const wrap = {style: {opacity: '1'}}, sent = [];
        const c = vm.createContext({console, Promise, Date, Math, String, setImmediate, ENGINE_CLIENT: 'toolbar', PANEL_BOOTED: true, snap_gen: 0,
            PANEL_ROOT: {getElementById: (id) => id === 'mephisto-overlay' ? (inPage ? wrap : null) : id === 'setup-fen-row' ? {style: {}} : null},
            requestAnimationFrame: (f) => setImmediate(f), setup_fen_msg() {}, err_line: (code) => code, err_code_line: () => null,
            request_drag_select() {}, resolve_click_tab: async () => 7,
            chrome: {runtime: {onMessage: {addListener() {}, removeListener() {}}, sendMessage: async (m) => { sent.push(m); return {error: 'no board found'}; }}}});
        vm.runInContext(code, c);
        await vm.runInContext('snap_position()', c);
        return sent[0]?.captureAndRecognize;
    };
    const tb = await read(false), ip = await read(true);
    ok('L10: the toolbar popup\'s read sends no notify token, so the worker messages no tab about the capture', tb && !('notify' in tb), tb);
    ok('...while the in-page panel, which hides for the capture, still asks for one', ip && typeof ip.notify === 'string', ip);
})().catch(e => { fails++; console.log('FAIL L10 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L35: a Tetrarch error shows the host's reason in the panel, not a bare "Engine error" ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); return (a < 0 || b < 0) ? '' : s.slice(a, b); };
    const c = vm.createContext({String});
    vm.runInContext(cut('function native_host_missing(', '\nlet puzzle_last_sent'), c);
    const detail = c.native_error_detail || (() => '');
    // the real host's analyse answer over a stand-in uci.py that dies at start (as BOUNDARY-3's check, analyse not configure)
    const run = `import json, os, shutil, struct, subprocess, sys, tempfile
d = tempfile.mkdtemp(); repo = os.path.join(d, 'Tetrarch'); os.mkdir(repo)
open(os.path.join(repo, 'uci.py'), 'w').write('import numpy_missing_in_this_python\\n')
shutil.copy(sys.argv[1], os.path.join(d, 'tetrarch-host.py')); open(os.path.join(d, 'tetrarch-path'), 'w').write(repo + '\\n')
env = dict(os.environ); env.pop('TETRARCH_DIR', None)
p = subprocess.Popen([sys.executable, '-I', os.path.join(d, 'tetrarch-host.py')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
b = json.dumps({'id': 1, 'cmd': 'analyse', 'fen4': 'x', 'time': 200}).encode(); p.stdin.write(struct.pack('<I', len(b)) + b); p.stdin.flush()
h = p.stdout.read(4); r = json.loads(p.stdout.read(struct.unpack('<I', h)[0])) if len(h) == 4 else None
p.stdin.close(); p.wait(10); shutil.rmtree(d, ignore_errors=True)
print(json.dumps(r))`;
    const r = await new Promise(res => require('child_process').execFile('python3', ['-I', '-B', '-c', run, ROOT + '/native-host/tetrarch-host.py'],
        {encoding: 'utf8', timeout: 300000}, (e, stdout, stderr) => res({e, stdout, stderr})));
    let frame = null; try { frame = JSON.parse(r.stdout); } catch (e) { /* no python3 */ }
    if (!frame) console.log('ok   L35: host half skipped (no python3 here)');
    else {
        // what native_bg makes of an error frame
        const err = new Error(`Native engine: ${frame.error}`), d = detail(err);
        ok('L35: a Tetrarch that dies at start is not read as "not installed"', typeof frame.error === 'string' && !c.native_host_missing(err), frame);
        ok('L35: ...and the panel line keeps the host\'s reason, capped', d.length <= 120 && /^Tetrarch did not start under /.test(d)
           && /No module named 'numpy_missing_in_this_python'/.test(d), d);
    }
    const long = 'Native engine: Tetrarch did not start under /usr/bin/python3: Traceback (most recent call last): | File "uci.py", line 1 | ' + 'x'.repeat(200) + ' | ImportError: numpy too old';
    ok('L35: a long reason keeps its start and its last line within 120 characters', detail(long).length <= 120
       && /^Tetrarch did not start/.test(detail(long)) && /ImportError: numpy too old$/.test(detail(long)), detail(long));
    ok('L35: a short reason is shown whole', detail(new Error('engine switched')) === 'engine switched');
    ok('L35: the 4PC failure shows MPH-E05 with that detail, not a bare "Engine error"',
       /: err_line\('MPH-E05', \{detail: native_error_detail\(e\)\}\)\);/.test(cut('function on_new_pos_4pc(', '\nfunction native_host_missing('))
       && !/i18n\('panel\.engine_error', 'Engine error'\)/.test(cut('function on_new_pos_4pc(', '\nfunction native_host_missing(')));
})();
// ---- audit 3.1.330 follow-up L51: the self-test's "host out of date" names the per-OS update step, not an installer Windows lacks ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    // the self-test's text, built as the panel builds it: i18n.js loaded as Windows, the panel's own helper
    const c = vm.createContext({TypeError, Error, Object, String, RegExp, navigator: {platform: 'Win32'}}); c.self = c;
    let line = null;
    try {
        vm.runInContext(isrc, c); c.MephistoI18n.setFallback(locs.en);
        const native_update_hint_src = declSrc(psrc, 'native_update_hint') + '\n';
        vm.runInContext(native_update_hint_src, c);
        const call = (/i18n\('panel\.native_host_old_short', ('[^']*'), (\{[^}]*\})\)/.exec(psrc) || []);
        line = vm.runInContext(`MephistoI18n.t('panel.native_host_old_short', ${call[1]}, ${call[2]})`, c);
    } catch (e) { line = 'threw ' + e.message; }
    ok('L51: on Windows the self-test says to update the host with the README\'s Windows steps', line === 'host out of date: ' + locs.en['native.update_win'], line);
    ok('L51: ...which fits both the copied engine hosts and Tetrarch\'s installer (no "copy the host files")', !/copy the host files/.test(locs.en['native.update_win']));
    const bad = Object.entries(locs).filter(([, l]) => !/\{hint\}/.test(l['panel.native_host_old_short'] || '')).map(([k]) => k);
    ok('L51: every locale\'s short "out of date" text takes the step as {hint}', bad.length === 0, bad);
}
// ---- audit 3.1.330 follow-up L55: the amber dot's "out of date" tooltip gives the per-OS update step (right for Tetrarch too) ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    // the real probe + dot (as BOUNDARY-2 runs them) with i18n.js loaded as Windows, a host reporting no protocol
    const a = psrc.indexOf('function native_host_available('), b = psrc.indexOf('\n}\n', psrc.indexOf('function native_host_probe(')) + 3;
    const refresh_engine_health_src = declSrc(psrc, 'refresh_engine_health') + '\n';
    const el = {style: {}, className: '', title: ''};
    const c = vm.createContext({Promise, Number, Boolean, setTimeout, console, TypeError, Error, Object, String, RegExp, navigator: {platform: 'Win32'},
        PANEL_ROOT: {getElementById: () => el}, NATIVE_ENGINES: ['tetrarch-native'], config: {engine: 'tetrarch-native'},
        native_port_name: () => 'tetrarch-native', bgTrace: () => {},
        chrome: {runtime: {connect: () => { const l = {}; return {
            onMessage: {addListener: (f) => { l.msg = f; }}, onDisconnect: {addListener: (f) => { l.dis = f; }},
            postMessage: () => setTimeout(() => l.msg({id: -1, ok: true})), disconnect() {}}; }}}});
    c.self = c;
    try {
        vm.runInContext(isrc, c); c.MephistoI18n.setFallback(locs.en);
        c.i18n = (k, d, v) => c.MephistoI18n.t(k, d, v);
        vm.runInContext(psrc.slice(a, b) + refresh_engine_health_src, c);
        await vm.runInContext('refresh_engine_health()', c);
    } catch (e) { el.title = 'threw ' + e.message; }
    ok('L55: on Windows the out-of-date tooltip gives the README\'s Windows update step, not "copy the host files" (Tetrarch re-runs its installer)',
       el.className === 'old' && el.title === locs.en['panel.native_host_old'].replace('{hint}', locs.en['native.update_win']) && !/copy the host files/.test(el.title), el);
    const bad = Object.entries(locs).filter(([, l]) => !/\{hint\}/.test(l['panel.native_host_old'] || '')).map(([k]) => k);
    ok('L55: ...every locale\'s tooltip takes the step as {hint}', bad.length === 0, bad);
    ok('L55: the README\'s after-updating note no longer says to copy the host files on Windows',
       /After \*\*updating\*\* Mephisto, re-run the install command as well \(on Windows, redo its Windows steps\)/.test(fs.readFileSync(ROOT + '/README.md', 'utf8')));
})();
// ---- audit 3.1.330 follow-up L3: the ponder width is not narrowed by a board-move count in Crazyhouse ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext('var config = {};' + (declSrc(psrc, 'ponder_line_count') + '\n'), c);
    const w = (variant, fen) => vm.runInContext(`config.variant = ${JSON.stringify(variant)}; ponder_line_count(${JSON.stringify(fen)}, null)`, c);
    // black in check from a8: one king step on the board, but the knight in hand can block on b8-g8
    const zh = 'R6k/6p1/8/8/8/8/8/K7[n] b - - 0 1', std = 'R6k/6p1/8/8/8/8/8/K7 b - - 0 1';
    ok('L3: one board move with drops in hand keeps the full ponder width in Crazyhouse', w('crazyhouse', zh) === 5, w('crazyhouse', zh));
    ok('...a real forced move in standard chess still narrows it to 1', w('chess', std) === 1, w('chess', std));
}
// ---- audit 3.1.331 POPUP1-1: autoplay plays the engine move with the panel in a non-English language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const on_engine_best_move_src = declSrc(psrc, 'on_engine_best_move') + '\n';
    const dir = ROOT + '/src/i18n/locales';
    const run = (lang, side, ponder) => {
        const played = [], shown = [];
        const c = vm.createContext({console: {log() {}, warn() {}}, played, shown, JSON, Date, Math}); c.self = c; c.window = c;
        vm.runInContext(isrc, c);
        c.L = JSON.parse(fs.readFileSync(dir + '/' + lang + '.json', 'utf8')); c.EN = JSON.parse(fs.readFileSync(dir + '/en.json', 'utf8'));
        vm.runInContext(`MephistoI18n.setFallback(EN); MephistoI18n.setStrings(${JSON.stringify(lang)}, L);
            var i18n = (k, d, v) => MephistoI18n.t(k, d, v);
            var config = {variant: 'chess', autoplay: true, help_mode: false, manual_mode: false, simon_says_mode: false,
                          puzzle_mode: false, humanize: false, ponder: ${!!ponder}, threat_analysis: false};
            var turn = 'w', last_eval = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', lines: [{score: 20, depth: 20}]};
            var last_pos = {startFen: null, moves: ''};
            var instant_reply_fen = null, search_start = Date.now();
            var is_remote=()=>false, flush_held_eval=()=>{}, variant_result=()=>null, move_possible_here=()=>true,
              tablebase_pick=()=>null, update_evaluation=()=>{}, update_best_move=(t)=>shown.push(typeof t === 'function' ? t() : t), notate=(f,m)=>m,
              our_side=()=>${JSON.stringify(side)}, request_threat_human=()=>{}, request_second_opinion=()=>{}, request_safety_net_human=()=>{},
              bgTrace=()=>{}, premove_reply_playable=()=>true, maybe_end_game=()=>null, book_pick=()=>null,
              playstyle_pick=m=>m, contempt_pick=m=>m, CONTEMPT_CP=30, clock_aware=()=>false,
              request_automove=(m)=>played.push(m), render_move_reason=()=>{}, draw_moves=()=>{}, draw_threat=()=>{},
              draw_human_reply=()=>{}, draw_safety_net=()=>{}, note_engine_healthy=()=>{}, toggle_calculating=()=>{},
              is_one_pass=()=>false, clear_next_move_eta=()=>{}, set_idle_reason=()=>{};`
            + psrc.slice(psrc.indexOf('const esc_html = '), psrc.indexOf('\n\n', psrc.indexOf('const esc_html = '))) + '\n'   // the readout escapes the move (audit 3.1.335 POPUP1-1)
            + declSrc(psrc, 'color_name') + '\n' + declSrc(psrc, 'to_play_best') + '\n' + on_engine_best_move_src, c);
        try { vm.runInContext(`on_engine_best_move('e2e4', null, true)`, c); } catch (err) { return {err: err.message}; }
        return {best: vm.runInContext('last_eval.bestmove || null', c), played, shown};
    };
    const langs = fs.readdirSync(dir).map(f => f.slice(0, -5));
    const bad = langs.filter(l => { const r = run(l, 'white'); return r.best !== 'e2e4' || r.played.join() !== 'e2e4'; });
    ok('POPUP1-1: our turn, white to move: the engine move is recorded and autoplayed in every one of the ' + langs.length + ' languages', langs.length === 14 && bad.length === 0, bad.map(l => [l, run(l, 'white')]));
    const pond = JSON.parse(fs.readFileSync(dir + '/de.json', 'utf8'))['panel.msg.pondering'];
    const de = run('de', 'black', true), de2 = run('de', 'white', true);
    ok('POPUP1-1: ...their turn in German: nothing is played and the readout says Pondering', de.best === null && de.played.length === 0 && !!pond && (de.shown[0] || '').startsWith(pond), de);
    ok('POPUP1-1: ...our turn in German with ponder on: no Pondering prefix on our own move', !!(de2.shown || [])[0] && !de2.shown[0].startsWith(pond), de2);
}
// ---- audit 3.1.331 POPUP1-2: a set position survives an Engine/Variant change and is searched afterwards ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (a, b) => { const s = psrc.indexOf(a), e = psrc.indexOf(b, s); if (s < 0 || e < 0) throw new Error('slice ' + a); return psrc.slice(s, e); };
    const SETUP = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1', FLIP = '8/8/8/4k3/8/8/4P3/4K3 b - - 0 1';
    // (a) in-page: the REAL stash, panel_reload and suspend; reopenPanel starts with removeOverlay -> suspend
    const store = {};
    const c = vm.createContext({console: {log() {}, warn() {}}, store, clearInterval, clearTimeout, JSON});
    c.self = c;
    try {
        const susp = sl('    suspend: () => {', '    // King-switch tap').replace(/^    suspend: /, 'var suspend = ').replace(/},\s*$/, '};');
        vm.runInContext(`var MephistoConfig = {set: (k, v) => { store[k] = v; }, get: (k) => store[k]};
            var setup_fen = null, snap_crop = null, setup_view = null, snap_flipped = false, PANEL_BOOTED = true, fen_poll_timer = null,
                puzzle_move_timer = null, puzzle_retry_timer = null, puzzle_last_sent = {key: null, at: 0}, snap_gen = 0;
            var user_arrows = [], ua_last_sent = '', engine_hint_arrows = [], turn_override = null, turn_detected_prev = null, turn_detected_board = null;
            var abandon_search = () => {}, dispose_threat_human = () => {}, ua_dispose = () => {}, snap_follow_stop = () => {}, stop_current_engine = () => {};
            var IS_CONTENT_SCRIPT = true, location = {reload() {}};
            self.MephistoContent = {reopenPanel: () => { suspend(); PANEL_BOOTED = true; }};`
            + sl('const SETUP_STASH_KEY', 'let explorer_empty_streak') + sl('function panel_reload() {', '\n}\n') + '\n}\n' + susp, c);
        // in-page the position rides in setup_carry (POPUP1-RARE-1, 3.1.343: no shared storage key)
        const fen = () => vm.runInContext('setup_carry && setup_carry.fen', c) || null;
        vm.runInContext(`setup_fen = ${JSON.stringify(SETUP)}; stash_setup_state(); setup_fen = ${JSON.stringify(FLIP)}; panel_reload();`, c);
        ok('POPUP1-2: an in-page Engine/Variant rebuild keeps the stash through suspend, with the position as it is now (turn flipped)', fen() === FLIP && !('setup_fen_stash' in store), store);
        vm.runInContext('suspend()', c);
        ok('POPUP1-2: ...a real close afterwards still clears it', fen() === null, store);
    } catch (e) { ok('POPUP1-2: in-page harness ran', false, e.message); }
    // (b) init order: REAL initialize_engine (not awaited, as initPanel does), restore's on_new_pos while the
    // engine loads, then initPanel's REAL re-fetch statement. The held search must still be driven.
    const uci = [], calls = [];
    const d = vm.createContext({console: {log() {}, warn() {}}, uci, calls, Worker: class {}, Promise, JSON, Date, Math, setTimeout});
    d.chrome = {runtime: {sendMessage: (m) => { if (m.cmd === 'uci') uci.push(m.line); return Promise.resolve(); }}};
    try {
        const refetch = sl('    // wired, force one clean re-fetch', '    fen_request_inflight = false;');
        vm.runInContext(`var config = {engine: 'stockfish-18-nnue', variant: 'chess', memory: 64, threads: 1, elo: 0, premove: false, maia_level: '1500', skill_level: 40, rodent_personality: '---', maia3_elo: 1500, maia2_self_elo: 1500, maia2_oppo_elo: 1500};
            var engine, engine_ready = false, last_init_engine = null, last_init_variant = null, last_init_maia = null, last_init_fp = null;
            var pending_stops = 0, one_pass_owed = 0, pending_engine_options = {}, search_active = false, stop_charged_at = 0, remote_gen = 0, native_inflight = null;
            var search_threads_set = null, search_multipv_set = null, remote_multipv_set = null, engine_loading_since = 0, last_go = '', engine_net_seen = '';
            var last_eval = {fen: ''}, last_pos = {startFen: null, moves: ''}, setup_fen = null;
            var offscreen_engine = {uci: (l) => uci.push(l)}; var ENGINE_CLIENT = 'toolbar';
            var NO_ELO_ENGINES = [], ELO_RANGE = {}, SKILL_ENGINES = [], RODENT_ENGINES = [];
            var is_remote = () => false, effective_multipv = () => 1, engine_elo = () => 0, update_engine_id = () => {}, on_engine_error = (e) => { throw new Error(e); };`
            + sl('const WASM_ENGINES =', 'const offscreen_engine =') + sl('async function ensure_offscreen_engine', 'function send_engine_uci(')
            + sl('function send_engine_uci(', '// Engine options that can only be set') + sl('function abandon_search()', '// Claim the current generation') + `
            // on_new_pos reduced to its held branch and its last_eval assignment
            function on_new_pos(fen) {
                calls.push(fen);
                if (wasm_engine_loading) wasm_search_held = true;
                else { abandon_search(); send_engine_uci('position fen ' + fen); send_engine_uci('go infinite'); search_active = true; }
                last_eval = {fen, lines: []};
            }
            var run = async () => {
                const p = initialize_engine(true);
                setup_fen = ${JSON.stringify(SETUP)}; on_new_pos(setup_fen);   // restore_setup_state
                ${refetch}
                await p;
                return {go: uci.filter(l => l.startsWith('go')).length, fen: last_eval.fen};
            };`, d);
        const r = await vm.runInContext('run()', d);
        ok('POPUP1-2: a position restored while the engine loads is searched once it is ready, and last_eval keeps its FEN', r.go === 1 && r.fen === SETUP, r);
    } catch (e) { ok('POPUP1-2: init-order harness ran', false, e.message); }
})();
// ---- audit 3.1.331 POPUP1-3: a late tablebase / own-book answer for the previous position does not replace the current one ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (a, b) => { const s = psrc.indexOf(a), e = psrc.indexOf(b, s); if (s < 0 || e < 0) throw new Error('slice ' + a); return psrc.slice(s, e); };
    const pending = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, document: {hidden: false}, pending, JSON});
    c.chrome = {runtime: {lastError: null, sendMessage: (m, cb) => { if (cb) pending.push({m, cb}); }, onMessage: {addListener() {}}}};
    try {
        vm.runInContext(`var config = {tablebase: true, variant: 'chess', book_play: true, puzzle_mode: false}, PANEL_BOOTED = true, last_eval = {fen: ''};
            var update_best_move_suffix = () => {}, move_possible_here = () => true;`
            + sl('const TABLEBASE_MAX_MEN = 7;', '// 50 is the panel stepper') + sl('function tablebase_pick(fen)', '\n}\n') + '\n}\n'
            + sl('let own_book = null;', '// Fire-and-forget, exactly like request_explorer') + sl('function request_own_book(fen)', '\n}\n') + '\n}\n' + `
            var A = '8/8/8/4k3/8/8/4P3/4K3 b - - 0 1', B = '8/8/8/3k4/8/8/4P3/4K3 w - - 1 2';
            var ans = (p) => p.m.tablebaseLookup ? {category: 'win', dtz: 1, moves: [{uci: p.m.tablebaseLookup.fen === A ? 'd5d4' : 'e2e4'}]}
                                                 : {moves: [{uci: p.m.bookLookup.fen === A ? 'd5d4' : 'e2e4', weight: 1}]};`, c);
        const run = (code) => vm.runInContext(code, c);
        // A asked, then B; the worker answers B first and A late
        run(`request_tablebase(A); request_own_book(A); last_eval.fen = B; request_tablebase(B); request_own_book(B);`);
        for (const i of [2, 3, 0, 1]) pending[i].cb(run('ans')(pending[i]));
        let r = run(`({tb: tablebase_pick(B), tbFen: tablebase_data && tablebase_data.fen === B, book: own_book && own_book.fen === B && own_book.moves[0].uci})`);
        ok('POPUP1-3: A\'s late tablebase answer does not replace B\'s: tablebase_pick(B) still gives B\'s move', r.tb === 'e2e4' && r.tbFen, r);
        ok('POPUP1-3: ...and the same for the own (Polyglot) book', r.book === 'e2e4', r);
        // B answered; A asked (in flight); back to B, which the dedupe does not re-send; A lands last
        pending.length = 0;
        run(`tablebase_data = {fen: B, category: 'win', dtz: 1, moves: [{uci: 'e2e4'}]}; own_book = {fen: B, moves: [{uci: 'e2e4', weight: 1}]};
             request_tablebase(A); request_own_book(A); request_tablebase(B); request_own_book(B);`);
        for (const p of pending) p.cb(run('ans')(p));
        r = run(`({tb: tablebase_pick(B), book: own_book && own_book.fen === B})`);
        ok('POPUP1-3: ...going back to an answered position: the stray answer for the one in between is dropped', pending.length === 2 && r.tb === 'e2e4' && r.book === true, [pending.length, r]);
        // an answer for the position still wanted is stored as before
        pending.length = 0;
        run(`tablebase_data = null; own_book = null; request_tablebase(A); request_own_book(A);`);
        for (const p of pending) p.cb(run('ans')(p));
        r = run(`({tb: tablebase_pick(A), book: own_book && own_book.fen === A})`);
        ok('POPUP1-3: ...the answer for the position asked about last is still kept', r.tb === 'd5d4' && r.book === true, r);
    } catch (e) { ok('POPUP1-3: harness ran', false, e.message); }
}
// ---- audit 3.1.331 POPUP1-4: Three-check is recognised as won on the third check, counted over the move list ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const shown = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, shown, JSON}); c.self = c;
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(`var config = {variant: '3check', autoplay: true, ponder: false, simon_says_mode: false};
            var turn = 'b', last_eval = {fen: '', lines: [{score: 0, depth: 20}]}, last_pos = {startFen: null, moves: ''};
            var is_remote = () => false, flush_held_eval = () => {}, update_evaluation = (t) => shown.push('eval:' + (typeof t === 'function' ? t() : t)), update_best_move = (t) => shown.push(typeof t === 'function' ? t() : t),
                clear_next_move_eta = () => {}, toggle_calculating = () => {}, is_one_pass = () => false, move_possible_here = () => false, engine_out_of_sync = () => shown.push('sync');`
            + fn('color_name') + fn('to_play_best') + fn('VARIANT_REASONS') + fn('variant_result') + fn('on_engine_best_move'), c);
        // a real chess.js 3check game: white checks whenever it can, black never does, until white has given three
        const game = vm.runInContext(`(() => {
            const g = new Chess('3check'); let checks = 0; const ucis = [];
            for (let ply = 0; ply < 200 && checks < 3; ply++) {
                const ms = g.moves({verbose: true}); if (!ms.length) break;
                let pick = ms[0];
                if (g.turn() === 'w') { const chk = ms.find(m => m.san.includes('+')); if (chk) pick = chk; }
                else pick = ms.find(m => !m.san.includes('+')) || ms[0];
                g.move({from: pick.from, to: pick.to, promotion: pick.promotion}); ucis.push(pick.from + pick.to + (pick.promotion || ''));
                if (g.turn() === 'b' && g.inCheck()) checks++;
            }
            return {fen: g.fen(), moves: ucis.join(' '), checks};
        })()`, c);
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const vr = (fen, start, moves) => vm.runInContext(`variant_result(${JSON.stringify(fen)}, '3check', ${JSON.stringify(start)}, ${JSON.stringify(moves)})`, c);
        const won = vr(game.fen, START, game.moves);
        ok('POPUP1-4: the third check given in a replayed 3check game is a white win', game.checks === 3 && won && won.winner === 'w' && won.reason === 'three_checks', [game.checks, won]);
        const two = game.moves.split(' '), cut = two.slice(0, -1).join(' ');
        const before = vm.runInContext(`(() => { const g = new Chess('3check'); for (const u of ${JSON.stringify(cut)}.split(' ')) g.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4]}); return g.fen(); })()`, c);
        ok('POPUP1-4: ...two checks is no verdict yet', vr(before, START, cut) === null, vr(before, START, cut));
        ok('POPUP1-4: ...a move list that does not end on this placement is no verdict', vr(before, START, game.moves) === null, vr(before, START, game.moves));
        ok('POPUP1-4: ...nor is a FEN with no move list (counter unknown)', vr(game.fen, null, '') === null);
        // the caller: on_engine_best_move hands variant_result the position's start + moves, and announces the win
        vm.runInContext(`last_eval.fen = ${JSON.stringify(game.fen)}; last_pos = {startFen: ${JSON.stringify(START)}, moves: ${JSON.stringify(game.moves)}};
            on_engine_best_move('(none)', null, true)`, c);
        ok('POPUP1-4: on_engine_best_move announces "White wins - three checks delivered", not a draw', shown.some(t => t === 'White wins - three checks delivered') && !shown.some(t => /Draw|Stalemate/.test(t)), shown);
    } catch (e) { ok('POPUP1-4: harness ran', false, e.message); }
}
// ---- audit 3.1.331 POPUP2-1 / VISION-1: after Read Position auto-turns a Black-side board, the unsure chips name the turned squares ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({console, Promise, String, Number, Math, Date}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    // 1.e4 e5 2.Nf3 imaged from Black's side: in the image the white knight on f3 sits at c6
    const real = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R';
    let chips = null, err = null;
    try {
        vm.runInContext(`var config = {variant: 'chess'}, setup_fen = '', snap_crop = null, last_eval = {}, prev_ply_count, opp_spend, opp_clock_mark,
            last_our_eval, opp_turn_at, explorer_out_of_book, explorer_data, explorer_empty_streak, turn, setup_view, snap_flipped;
            var PANEL_BOOTED = true, snap_gen = 0;
            var ENGINE_CLIENT = 'x', PANEL_ROOT = {getElementById: () => null}, board = {orientation() {}}, chips = null;
            var setup_fen_msg = () => {}, request_drag_select = () => {}, stash_setup_state = () => {}, update_snap_follow_button = () => {},
                panel_line_reset = () => {}, abandon_search = () => {}, on_new_pos = () => {}, is_legal_position = () => true,
                resolve_click_tab = async () => 1, err_line = (k) => k, err_code_line = () => '', download_progress_text = () => '',
                render_unsure = (low) => { chips = low; };
            ` + fn('rotate_fen_180') + fn('rotate_square_180') + fn('snap_position'), c);
        const image = vm.runInContext(`rotate_fen_180(${JSON.stringify(real + ' w - - 0 1')}).split(' ')[0]`, c);
        c.chrome = {runtime: {onMessage: {addListener() {}, removeListener() {}},
            sendMessage: async () => ({placement: image, upsideDown: true, unresolved: [],
                low: [{square: 'c6', piece: 'N', prob: 0.55, alt: 'B', altProb: 0.3}]})}};
        await vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
        chips = vm.runInContext('chips', c);
    } catch (e) { err = e.message; }
    const fen = err ? null : vm.runInContext('setup_fen', c);
    ok('POPUP2-1: the auto-turned read puts the knight back on f3', fen === real + ' w - - 0 1', err || fen);
    const at = fen && chips && chips[0] ? vm.runInContext(`new Chess('chess', ${JSON.stringify(fen)}).get(${JSON.stringify(chips[0].square)})`, c) : null;
    ok('POPUP2-1: ...and its unsure chip names f3, the square the knight stands on now (not c6, the image square)',
       chips && chips[0] && chips[0].square === 'f3' && at && at.type === 'n' && at.color === 'w', err || [chips, at]);
    ok('POPUP2-1: ...keeping the runner-up the click applies', chips && chips[0] && chips[0].alt === 'B' && chips[0].prob === 0.55, chips);
})().catch(e => { fails++; console.log('FAIL POPUP2-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 POPUP2-2: Follow Screen explains a castle from a screen-read seed, so the side to move passes on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext("var config = {variant: 'chess'};" + ['flip_fen_turn', 'apply_castling_rights', 'follow_infer_ply'].map(fn).join('\n'), c);
    const infer = (prev, placement) => vm.runInContext(`follow_infer_ply(${JSON.stringify(prev)}, ${JSON.stringify(placement)})`, c);
    // a screen read is seeded "w - - 0 1"; White then castles short, then Black castles long
    const seed = 'r3k1nr/pppq1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w - - 0 1';
    const oo = infer(seed, 'r3k1nr/pppq1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1');
    ok('POPUP2-2: White castling is explained from a rights-less seed, with Black to move after it', !!oo && oo.split(' ')[1] === 'b', oo);
    const ooo = oo && infer(oo, '2kr2nr/pppq1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1');
    ok('POPUP2-2: ...and Black\'s long castle after it too, with White to move', !!ooo && ooo.split(' ')[1] === 'w', ooo);
    // nothing gets invented: a placement no move explains stays unexplained, and a plain move still needs no rights
    ok('POPUP2-2: a jump of two plies is still unexplained', infer(seed, 'r3k1nr/pppq1ppp/2n5/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQ1RK1') === null);
    const nc3 = infer(seed, 'r3k1nr/pppq1ppp/2n5/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R');
    ok('POPUP2-2: ...and an ordinary move is explained as before', !!nc3 && /^\S+ b - - /.test(nc3), nc3);
}
// ---- audit 3.1.331 POPUP2-3: the Bot Tricks row shows in the toolbar popup, judged by the bound tab's address ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const botUrl = ['bot_tab_url', 'on_computer_play_page'].map(n => declSrc(psrc, n)).join('\n') + '\n';
    const sync_bot_row_src = declSrc(psrc, 'sync_bot_row') + '\n';
    const run = (content, tabUrl, page) => {
        const row = {hidden: true};
        const c = vm.createContext({URL, String,
            location: new URL(page), IS_CONTENT_SCRIPT: content, MY_TAB_ID: 7, config: {bot_tricks: 'true'},
            PANEL_ROOT: {getElementById: (id) => id === 'qs_bot_row' ? row : null},
            chrome: {runtime: {}, tabs: {get: (id, cb) => cb(id === 7 ? {id, url: tabUrl} : undefined)}}});
        try { vm.runInContext(botUrl + sync_bot_row_src + '\nsync_bot_row();', c); } catch (e) { return 'threw ' + e.message; }
        return row.hidden;
    };
    const popup = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/popup/popup.html';
    ok('POPUP2-3: the toolbar popup on a chess.com bot game shows the row', run(false, 'https://www.chess.com/play/computer', popup) === false,
       run(false, 'https://www.chess.com/play/computer', popup));
    ok('POPUP2-3: ...and hides it when its tab is any other page', run(false, 'https://www.chess.com/play/online', popup) === true);
    ok('POPUP2-3: the in-page panel still decides from the page it runs in', run(true, '', 'https://www.chess.com/play/computer') === false
       && run(true, 'https://www.chess.com/play/computer', 'https://lichess.org/') === true);
}
// ---- audit 3.1.331 POPUP2-4: a pasted bot-trick PGN keeps its moves past a ';' in a brace comment, a full from-square and an '='-less promotion ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(['pgn_san_tokens', 'bot_pgn_line'].map(fn).join('\n'), c);
    const toks = (p) => vm.runInContext(`pgn_san_tokens(${JSON.stringify(p)})`, c);
    const line = (p) => vm.runInContext(`bot_pgn_line(${JSON.stringify(p)})`, c);
    const mate = '1. e4 e5 2. Qh5 { a comment; with semicolon } Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';
    ok('POPUP2-4: a ";" inside a brace comment is text, the moves after it survive', JSON.stringify(toks(mate)) === '["e4","e5","Qh5","Nc6","Bc4","Nf6","Qxf7#"]', toks(mate));
    const l = line(mate);
    ok('POPUP2-4: ...so the pasted mate is a won line, not a 2-move draw', l.moves && l.moves.length === 7 && l.winner === 'white' && l.endWith === null, l);
    ok('POPUP2-4: a ";" comment still runs to the end of its line, a "{" in it included', JSON.stringify(toks('1. e4 ; note {\ne5 2. Nf3 }')) === '["e4","e5","Nf3"]', toks('1. e4 ; note {\ne5 2. Nf3 }'));
    ok('POPUP2-4: a full from-square and an "="-less promotion are kept as moves', JSON.stringify(toks('50. Qh4e1 Kb2 51. e8Q Ka1 52. Qh4xe1')) === '["Qh4e1","Kb2","e8Q","Ka1","Qh4xe1"]',
       toks('50. Qh4e1 Kb2 51. e8Q Ka1 52. Qh4xe1'));
    const promo = line('1. e4 d5 2. exd5 c6 3. dxc6 Qd7 4. cxb7 Kd8 5. bxa8Q');
    ok('POPUP2-4: ...and the line handed to the page is canonical SAN ("bxa8=Q" for "bxa8Q")', !promo.error && promo.moves[8] === 'bxa8=Q', promo);
    ok('POPUP2-4: ...and the result marker and castles are still told apart', JSON.stringify(toks('1. e4 e5 2. O-O 0-0-0 1-0')) === '["e4","e5","O-O","O-O-O"]', toks('1. e4 e5 2. O-O 0-0-0 1-0'));
}
// ---- audit 3.1.331 POPUP2-5: Time Trouble caps the simulated move time at its floor and never raises a faster one ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({Date, Number, Math});
    vm.runInContext(`var config = {time_trouble: true, time_trouble_at: 30}, last_clocks = {mine: 12, at: Date.now()};
        const TIME_TROUBLE_MOVE_MS = 200; function clock_move_budget_ms() { return null; }`
        + ['time_trouble_at', 'in_time_trouble', 'clock_pace_timing'].map(fn).join('\n'), c);
    const pace = (t) => vm.runInContext(`clock_pace_timing(${JSON.stringify(t)})`, c);
    ok('POPUP2-5: the slice is in time trouble with 12 s left at a 30 s threshold', vm.runInContext('in_time_trouble()', c) === true);
    const fast = pace({think_time: 800, think_variance: 400, move_time: 40, move_variance: 20});
    ok('POPUP2-5: a 40 ms (+20) move time is kept in a scramble, not raised to 200 ms; the think pause still goes',
       JSON.stringify(fast) === '{"think_time":0,"think_variance":0,"move_time":40,"move_variance":20}', fast);
    const slow = pace({think_time: 800, think_variance: 400, move_time: 400, move_variance: 400});
    ok('POPUP2-5: ...a slower one still collapses to the 200 ms floor', JSON.stringify(slow) === '{"think_time":0,"think_variance":0,"move_time":200,"move_variance":0}', slow);
    const edge = pace({think_time: 0, think_variance: 0, move_time: 150, move_variance: 100});
    ok('POPUP2-5: ...as does one whose variance can carry it past the floor', edge.move_time === 200 && edge.move_variance === 0, edge);
}
// ---- PACE-FLOOR: Pace to Clock only ever shortens; its 150 ms travel floor never raises a faster Move Time ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const consts = psrc.match(/^const CLOCK_PACE_SHARE = [^\n]*\n^const CLOCK_PACE_FLOOR_MS = [^\n]*$/m)?.[0] || '';
    const c = vm.createContext({Number, Math});
    // a 1000 ms budget: the human-looking part may spend 350 ms of it
    vm.runInContext(`var config = {}; function in_time_trouble() { return false; } function clock_move_budget_ms() { return 1000; }\n${consts}\n` + fn('clock_pace_timing'), c);
    const pace = (t) => vm.runInContext(`clock_pace_timing(${JSON.stringify(t)})`, c);
    const fast = pace({think_time: 2000, think_variance: 0, move_time: 100, move_variance: 0});
    ok('PACE-FLOOR: a long think is cut and a 100 ms Move Time stays 100 ms (not raised to the 150 ms floor)',
       fast.think_time < 2000 && fast.move_time === 100, fast);
    const slow = pace({think_time: 2000, think_variance: 0, move_time: 400, move_variance: 400});
    ok('PACE-FLOOR: ...a slower Move Time is still scaled down, never under the floor',
       slow.move_time >= 150 && slow.move_time < 400 && slow.move_variance < 400, slow);
    const roomy = pace({think_time: 100, think_variance: 0, move_time: 100, move_variance: 50});
    ok('PACE-FLOOR: ...and with enough clock nothing changes', JSON.stringify(roomy) === '{"think_time":100,"think_variance":0,"move_time":100,"move_variance":50}', roomy);
    const rnd = [];
    for (let i = 0; i < 300; i++) {
        const t = {think_time: (i * 37) % 3000, think_variance: (i * 53) % 2000, move_time: (i * 29) % 900, move_variance: (i * 71) % 900};
        const o = pace(t);
        if (!(o.think_time <= t.think_time && o.think_variance <= t.think_variance && o.move_time <= t.move_time && o.move_variance <= t.move_variance)) rnd.push([t, o]);
    }
    ok('PACE-FLOOR: over 300 settings no part of the delay ever grows', rnd.length === 0, rnd.slice(0, 2));
}
// ---- audit 3.1.331 POPUP2-6: walking the panel line stashes the walked-to position, so a panel rebuild restores it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const store = {};
    const c = vm.createContext({JSON, MephistoConfig: {get: (k) => store[k], set: (k, v) => { store[k] = v; }}});
    const base = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const f1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const f2 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    let err = null;
    try {
        vm.runInContext(`const SETUP_STASH_KEY = 'setup_stash'; var setup_carry = null, IS_CONTENT_SCRIPT = true;
            var setup_fen = ${JSON.stringify(f2)}, snap_crop = null, setup_view = null, snap_flipped = false, turn = 'w', last_eval = {}, prev_ply_count,
                explorer_out_of_book, explorer_data, explorer_empty_streak, panel_line_idx = 1, shown = null;
            var panel_line_base = ${JSON.stringify(base)}, panel_line = [{fen: ${JSON.stringify(f1)}}, {fen: ${JSON.stringify(f2)}}];
            var PANEL_ROOT = {getElementById: () => null}, board = {position() {}, orientation() {}};
            var setup_fen_msg = () => {}, abandon_search = () => {}, update_turn_badge = () => {}, render_panel_line = () => {},
                update_snap_follow_button = () => {}, is_legal_position = () => true, on_new_pos = (f) => { shown = f; }, snap_follow_stop = () => {};`
            + ['stash_setup_state', 'restore_setup_state', 'panel_line_goto', 'show_setup_fen'].map(fn).join('\n'), c);
        vm.runInContext('stash_setup_state(); panel_line_goto(0); setup_fen = null; shown = null; restore_setup_state();', c);
    } catch (e) { err = e.message; }
    const back = err ? err : vm.runInContext('[setup_fen, shown]', c);
    ok('POPUP2-6: a rebuild after walking back one move restores the walked-to position, not the line\'s tip',
       !err && back[0] === f1 && back[1] === f1, back);
    if (!err) vm.runInContext('panel_line_goto(-1); setup_fen = null; restore_setup_state();', c);
    ok('POPUP2-6: ...and walking to the line\'s start stashes that too', !err && vm.runInContext('setup_fen', c) === base, err || vm.runInContext('setup_fen', c));
}
// ---- audit 3.1.331 POPUP3-1: a puzzle move waiting out its pre-move pause is not played after Close/Panic or a toggle change ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const sl = (from, to) => { const a = psrc.indexOf(from); return psrc.slice(a, psrc.indexOf(to, a)); };
    const run = async (path, act, after) => {
        const sent = [];
        const c = vm.createContext({console: {log() {}, warn() {}}, setTimeout, clearTimeout, clearInterval, Date,
            config: {puzzle_mode: true, autoplay: true}, last_eval: {fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1'},
            setup_fen: null, puzzle_last_sent: {key: null, at: 0}, puzzle_move_timer: null, puzzle_retry_timer: null,
            puzzle_retry: {key: null, until: 0}, PUZZLE_MOVE_RETRY_MS: 1500, PUZZLE_MOVE_WINDOW_MS: 9000,
            puzzle_key: (f) => String(f).split(' ').slice(0, 2).join(' '), puzzle_move_delay_ms: () => 40,
            puzzle_move_ready: () => 'a1a8', show_puzzle_answer() {},
            bgTrace() {}, our_side: () => 'white', safe_deselect_square: () => null, fresh_timing: () => ({think_time: 0}),
            move_situation: () => null, our_turn_at: 0, session_counted_fen: null, session_note_move() {}, analysed_push_key: 'k',
            send_to_active_tab: (m) => sent.push(m), search_active: false, pending_stops: 0, stop_charged_at: 0, remote_gen: 0,
            native_inflight: null, send_engine_uci() {}, PANEL_BOOTED: true, snap_gen: 0, fen_poll_timer: null,
            dispose_threat_human() {}, ua_dispose() {}, user_arrows: [], ua_last_sent: '', engine_hint_arrows: [],
            snap_crop: null, setup_view: null, snap_follow_stop() {}, stash_setup_state() {}, stop_current_engine() {},
            turn_override: null, turn_detected_prev: null, turn_detected_board: null, panel_rebuild_pending: false});
        vm.runInContext(fn('puzzle_send_still_wanted') + sl('function request_automove(', 'function request_double_premove(')
            + fn('abandon_search') + fn('maybe_play_puzzle_move') + fn('watch_puzzle_move')
            + 'var Panel = {' + sl('    suspend: () => {', '    // King-switch tap') + '};', c);
        vm.runInContext(path === 'db' ? "maybe_play_puzzle_move(last_eval.fen)" : "request_automove('a1a8')", c);
        await new Promise(r => setTimeout(r, 10));
        if (act) vm.runInContext(act, c);
        await new Promise(r => setTimeout(r, 100));
        if (after) {   // the user turns back (reopens, switches the toggle back): the same position asks again
            vm.runInContext(after, c);
            vm.runInContext(path === 'db' ? "maybe_play_puzzle_move(last_eval.fen)" : "request_automove('a1a8')", c);
            await new Promise(r => setTimeout(r, 100));
        }
        vm.runInContext('Panel.suspend()', c); // stop the DB path's retry watchdog either way
        return sent.filter(m => m.automove).length;
    };
    try {
        ok('POPUP3-1: control: an engine puzzle move with nothing changed is sent after the pause', await run('engine', null) === 1);
        ok('POPUP3-1: closing the panel (or Panic) inside the pause: the engine move is not played', await run('engine', 'Panel.suspend()') === 0);
        ok('POPUP3-1: ...nor the puzzle-database move', await run('db', 'Panel.suspend()') === 0);
        ok('POPUP3-1: Autoplay switched off inside the pause: not played', await run('engine', 'config.autoplay = false') === 0);
        ok('POPUP3-1: Help Mode switched on inside the pause: not played', await run('engine', 'config.help_mode = true') === 0);
        ok('POPUP3-1: Manual Mode switched on inside the pause: the database move is not played', await run('db', 'config.manual_mode = true') === 0);
        // the refused move was never sent, so the same position is not then refused as "already moved from"
        ok('POPUP3-1: closed in the pause and reopened on the same position: that position\'s move is played once',
           await run('engine', 'Panel.suspend()', 'PANEL_BOOTED = true') === 1);
        ok('POPUP3-1: Help Mode on in the pause and off again: the same position\'s move is played once',
           await run('engine', 'config.help_mode = true', 'config.help_mode = false') === 1);
        ok('POPUP3-1: ...and the database path likewise after a reopen', await run('db', 'Panel.suspend()', 'PANEL_BOOTED = true') === 1);
    } catch (e) { fails++; console.log('FAIL POPUP3-1 checks threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.331 POPUP3-2: Refute Bad Moves judges whose move it was from the position, so a Black-to-move start works ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (declsOf(psrc, ['draw_refutation']) + '\n');
    // the real classify_history is stubbed to grade the last ply a blunder; the PV walk returns one step
    const drawn = (startFen, moves, ourSide, fen) => {
        const out = [];
        const c = vm.createContext({config: {refute: true}, REFUTE_CLASSES: ['inaccuracy', 'mistake', 'miss', 'blunder'], REFUTE_PLIES: 4,
            REFUTE_COLOR: '#d1495b', premove_tracker: {startFen, moves}, our_side: () => ourSide,
            classify_history: () => { const r = []; r[moves.split(' ').length - 1] = 'blunder'; return r; },
            last_eval: {fen, lines: [{pv: 'x'}]}, pv_walk_moves: () => [{uci: 'h1h8', ply: 0}], user_color: (k, d) => d,
            draw_move: (uci) => out.push(uci), arrow_side: () => 'w', PANEL_ROOT: {getElementById: () => null}});
        vm.runInContext(fn + '; draw_refutation([], false);', c);
        return out.length;
    };
    const bStart = '8/8/8/8/8/k7/8/K6R b - - 0 1', after = '8/8/8/8/8/1k6/8/K6R w - - 1 2';
    ok('POPUP3-2: a game from a Black-to-move start, we are Black and blundered: the refutation is drawn', drawn(bStart, 'a3b3', 'black', after) === 1);
    ok('POPUP3-2: ...the same game played as White, the OPPONENT blundered: our reply is not drawn as a refutation', drawn(bStart, 'a3b3', 'white', after) === 0);
    const std = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const f3 = 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1';
    ok('POPUP3-2: control: the standard start, White blundered on ply 1, we are White: drawn', drawn(std, 'f2f3', 'white', f3) === 1);
    ok('POPUP3-2: control: ...and not drawn for Black', drawn(std, 'f2f3', 'black', f3) === 0);
}
// ---- audit 3.1.331 POPUP3-3: a panel closed while a variant auto-detect or a custom-hotkey reopen is pending stays closed ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (from, to) => { const a = psrc.indexOf(from); return psrc.slice(a, psrc.indexOf(to, a)); };
    const fnSrc = (name) => declSrc(psrc, name) + '\n';
    // the variant path: the real detect -> 500 ms -> apply (await the Fairy probe) -> reload, panel_reload in-page
    const variant = async (closeIt) => {
        const st = {}, reopened = [];
        const c = vm.createContext({console: {log() {}}, setTimeout, JSON, IS_CONTENT_SCRIPT: true,
            config: {variant: 'chess', engine: 'stockfish-19-nnue'}, FAIRY_ENGINES: ['fairy-stockfish-14-nnue', 'fairy-native'],
            MephistoConfig: {set: (k, v) => { st[k] = v; }, get: () => null}, native_host_available: async () => false,
            request_detect_variant: (cb) => cb('crazyhouse', 'https://www.chess.com/variants/crazyhouse/game/1', true),
            abandon_search() {}, stash_setup_state() {}, panel_rebuild_pending: false,   // panel_reload's POPUP1-2 stash
            PANEL_BOOTED: true, self: {MephistoContent: {reopenPanel: () => reopened.push(1)}}});
        vm.runInContext(sl('function needs_fairy_engine(', 'function native_host_available(')
            + sl('async function preferred_fairy_engine()', 'const LIVE_CONFIG_KEYS') + fnSrc('panel_reload'), c);
        vm.runInContext('maybe_autodetect_variant()', c);
        await new Promise(r => setTimeout(r, 100));
        if (closeIt) c.PANEL_BOOTED = false;   // X / Panic: MephistoPanel.suspend
        await new Promise(r => setTimeout(r, 600));
        return {reopened: reopened.length, saved: st.variant === '"crazyhouse"' && st.engine === '"fairy-stockfish-14-nnue"'};
    };
    try {
        const open = await variant(false), closed = await variant(true);
        ok('POPUP3-3: control: an open panel on a variants page is rebuilt onto the detected variant', open.reopened === 1 && open.saved, open);
        ok('POPUP3-3: closed within the pending window: the panel is not reopened by itself', closed.reopened === 0, closed);
        ok('POPUP3-3: ...and the variant and its engine are still saved for the next open', closed.saved, closed);
        // the custom-hotkey path: a reload-only setting reopens the panel 600 ms later
        const timers = [], reloads = [], st = {};
        const pc = vm.createContext({console: {log() {}}, st, MephistoConfig: {get: (k) => st[k] ?? null, set: (k, v) => { st[k] = v; },
            hotkeyCustom: () => [{setting: 'coordinates', label: 'Coordinates', def: false}]}, HOTKEY_TOGGLES: {}, LIVE_CONFIG_KEYS: [],
            PANEL_ROOT: {getElementById: () => null}, i18n: (k, d) => d, set_idle_reason() {}, panel_reload: () => reloads.push(1),
            setTimeout: (f) => timers.push(f), PANEL_BOOTED: true, config: {}});
        vm.runInContext(fnSrc('custom_hotkey_live') + fnSrc('custom_hotkey') + fnSrc('move_owners_off'), pc);
        vm.runInContext('custom_hotkey(0)', pc); timers.shift()();
        ok('POPUP3-3: control: a reload-only custom hotkey reopens an open panel', reloads.length === 1 && st.coordinates === 'true');
        vm.runInContext('custom_hotkey(0)', pc); pc.PANEL_BOOTED = false; timers.shift()();
        ok('POPUP3-3: ...closed within its 600 ms: not reopened, the setting still written', reloads.length === 1 && st.coordinates === 'false');
    } catch (e) { fails++; console.log('FAIL POPUP3-3 checks threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.331 POPUP3-4: an engine picked by hand on a 4-player page is not switched back to Tetrarch on the next poll ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('let fourpc_prev_engine = null;'), b = psrc.indexOf('function request_automove_4pc(');
    const changes = [];
    const sel = {value: 'stockfish-19-nnue', dispatchEvent: () => { changes.push(sel.value); c.config.engine = sel.value; }};
    const c = vm.createContext({Event: function () {}, console: {log() {}}, setTimeout: (f) => f(), config: {engine: 'stockfish-19-nnue'},
        IS_CONTENT_SCRIPT: true, FOURPC_ENGINES: ['tetrarch-native'], FOURPC_FALLBACK_ENGINE: 'stockfish-18', PANEL_ROOT: {getElementById: () => sel}});
    c.is_fourpc_engine = () => c.FOURPC_ENGINES.includes(c.config.engine);
    vm.runInContext(psrc.slice(a, b), c);
    const poll = (on) => { vm.runInContext(`sync_fourpc_engine_to_page(${on})`, c); return c.config.engine; };
    ok('POPUP3-4: control: a 4-player page switches the panel onto Tetrarch', poll(true) === 'tetrarch-native');
    c.config.engine = sel.value = 'stockfish-19-nnue';   // the user picks Stockfish while still on the 4PC page
    const picks = [poll(true), poll(true), poll(true)];
    ok('POPUP3-4: ...an engine picked by hand on that page stays picked over the next polls', picks.every(e => e === 'stockfish-19-nnue'), picks);
    ok('POPUP3-4: ...with no switch back dispatched', JSON.stringify(changes) === '["tetrarch-native"]', changes);
    ok('POPUP3-4: leaving the 4PC pages with that engine leaves it alone', poll(false) === 'stockfish-19-nnue');
    ok('POPUP3-4: ...and the next 4PC page is followed again', poll(true) === 'tetrarch-native');
    ok('POPUP3-4: ...and leaving it restores the engine you had', poll(false) === 'stockfish-19-nnue', c.config.engine);
}
// ---- audit 3.1.331 REVIEWCORE-5: every move-accuracy copy carries lichess's +1 and agrees with the Settings readout ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const body = (src, name) => { try { return declSrc(src, name) + '\n'; } catch (e) { return ''; } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const gsrc = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    vm.runInContext(body(psrc, 'accuracy_from_drop') + body(gsrc, 'moveQuality'), c);
    // the 4-player report's own copy, as the expression it evaluates per move
    const q = fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8');
    const m4 = /=>\s*(Math\.max\(0, Math\.min\(100, 103\.1668 [^\n]*\))\);\s*$/m.exec(q);   // the line ends ")));": the last ")" closes the map
    const fpc = (before, after) => vm.runInContext(`(m => ${m4 ? m4[1] : 'NaN'})({winBefore: ${before}, winAfter: ${after}})`, c);
    // Settings' readout is driven by a cp loss from equal; take its own win-drop and score it everywhere
    const rows = [30, 110, 230, 600].map(cp => {
        const g = c.moveQuality(cp);
        return [g.acc, c.MephistoReviewCore.moveAccuracy(50, 50 - g.drop), c.accuracy_from_drop(g.drop), fpc(50, 50 - g.drop)];
    });
    ok('REVIEWCORE-5: Game Review, the panel, the 4-player report and the Settings readout score the same drop the same',
       rows.every(r => r.every(x => Math.abs(x - r[0]) < 1e-9)), rows);
    const d10 = c.MephistoReviewCore.moveAccuracy(50, 40);
    ok('REVIEWCORE-5: ...a 10% win drop scores lichess\'s 64.6, not 63.6', Math.abs(d10 - 64.58) < 0.01, d10);
    ok('REVIEWCORE-5: ...a tiny drop is still capped at 100 and no drop is 100',
       c.MephistoReviewCore.moveAccuracy(50, 49.99) === 100 && c.MephistoReviewCore.moveAccuracy(50, 50) === 100 && c.accuracy_from_drop(0) === 100,
       [c.MephistoReviewCore.moveAccuracy(50, 49.99), c.accuracy_from_drop(0)]);
}
// ---- audit 3.1.332 POPUP1-1: a mode toggle or the Maia-3 rating on a HELD position searches it again ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const iqs = declSrc(psrc, 'init_quick_settings');
    // runs the REAL init_quick_settings; every name it does not find here is a recording no-op
    const drive = (ids, engine, held, act) => {
        const calls = [], els = {};
        const el = (id) => els[id] ||= {id, checked: false, value: '', style: {}, dataset: {}, listeners: {}, options: [],
            addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, setAttribute() {}, classList: {toggle() {}}};
        const FEN = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1';
        const st = {PANEL_ROOT: {getElementById: (id) => ids.includes(id) ? el(id) : null, querySelectorAll: () => []},
            config: {help_mode: false, autoplay: false, clock_mode: false, mirror_mode: false, manual_mode: false, engine, maia3_elo: 1500},
            setup_fen: held ? FEN : null, last_eval: {fen: FEN}, search_active: true, MephistoConfig: {set() {}}, navigator: {hardwareConcurrency: 8},
            search_same_position() { calls.push('search_same_position'); st.last_eval.fen = ''; }};
        const known = new Set(Object.keys(st));
        const S = new Proxy(st, {has: (t, k) => !(k in globalThis) || known.has(k),
            get: (t, k) => { if (k in t) return t[k]; if (k === Symbol.unscopables) return undefined;
                return (...a) => { calls.push(k); if (k === 'our_side') return 'white'; if (k === 'is_remote') return false; }; },
            set: (t, k, v) => { t[k] = v; return true; }});
        // the toggles call move_owners_off (SIMP-MOVES), a top-level function outside the slice: the real one
        const mo = (declSrc(psrc, 'move_owners_off') + '\n');
        try { new Function('S', `with (S) { ${mo}\n${iqs}; init_quick_settings(); }`)(S); } catch (err) { return {err: err.message}; }
        calls.length = 0; act(el);
        return {calls, fen: st.last_eval.fen};
    };
    const flip = (id) => (el) => { el(id).checked = true; el(id).listeners.change.forEach(f => f()); };
    const got = {};
    for (const id of ['qs_help', 'qs_clock', 'qs_mirror', 'qs_manual']) got[id] = drive([id], 'stockfish-18-nnue', true, flip(id));
    got.maia3 = drive(['qs_maia3_row', 'qs_maia3_elo', 'qs_maia3_val'], 'maia3', true, (el) => { el('qs_maia3_elo').value = '1700'; el('qs_maia3_elo').listeners.change.forEach(f => f()); });
    ok('POPUP1-1: Help, Clock, Mirror, Manual and the Maia-3 rating each search a held position again',
       Object.values(got).every(r => r.calls && r.calls.includes('abandon_search') && r.calls.includes('search_same_position')
           && r.calls.indexOf('abandon_search') < r.calls.indexOf('search_same_position')), got);
    const free = drive(['qs_help'], 'stockfish-18-nnue', false, flip('qs_help'));
    ok('POPUP1-1: ...with no held position the page scrape re-drives it, as before (fen cleared, no extra request)',
       free.calls && !free.calls.includes('search_same_position') && free.fen === '' && free.calls.includes('push_config'), free);
}
// ---- audit 3.1.332 TETRARCHHOST-1: a host left behind by the 3.1.332 host changes is reported out of date ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const want = +((psrc.match(/const NATIVE_HOST_PROTOCOL = (\d+);/) || [])[1]);
    const outdated = vm.runInNewContext(psrc.match(/const native_host_outdated = [^\n]+/)[0] + '; native_host_outdated', {NATIVE_HOST_PROTOCOL: want, Number});
    // 3.1.331 hosts answered protocol 1; 3.1.332 changed the Tetrarch host contract (abandoned-search discard,
    // one ordered worker, `search failed` as an error frame review-4pc.js relies on), so 1 must now be stale
    ok('TETRARCHHOST-1: the panel expects host protocol 2 or later', want >= 2, want);
    ok('TETRARCHHOST-1: a 3.1.331 host (ping protocol 1) is out of date', outdated({id: 1, ok: true, protocol: 1}) === true);
    ok('TETRARCHHOST-1: a host at the current protocol is not', outdated({id: 1, ok: true, protocol: want}) === false);
    const tet = fs.readFileSync(ROOT + '/native-host/tetrarch-host.py', 'utf8');
    ok('TETRARCHHOST-1: tetrarch-host.py reports the panel\'s protocol', +((tet.match(/^HOST_PROTOCOL = (\d+)$/m) || [])[1]) === want);
}
// ---- audit 3.1.332 POPUP1-2: a known puzzle move armed in the pause is not sent once Puzzle Mode is off or Simon Says on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (a, b) => { const s = psrc.indexOf(a), e = psrc.indexOf(b, s + 1); if (s < 0 || e < 0) throw new Error('POPUP1-2 slice ' + a); return psrc.slice(s, e); };
    // runs the REAL maybe_play_puzzle_move and request_automove; the pause timer is fired by hand
    const run = (flip) => {
        const timers = [];
        const c = vm.createContext({console: {log() {}, warn() {}}, Date, setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout() {}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(`var PANEL_BOOTED = true, detected_prefix = 'li', last_eval = {fen: ''}, puzzle_solutions = null, sent = [], setup_fen = null,
            analysed_push_key = 'k', our_turn_at = 0, session_counted_fen = null;
            var config = {variant: 'chess', autoplay: true, puzzle_mode: true, help_mode: false, manual_mode: false, simon_says_mode: false};
            var MephistoConfig = {get: k => k === 'puzzle_delay' ? '300' : null}; function our_side() { return 'white'; } function abandon_search() {}
            function show_puzzle_answer() {} function watch_puzzle_move() {} function bgTrace() {} function safe_deselect_square() { return null; }
            function fresh_timing() { return {}; } function move_situation() {} function session_note_move() {} function send_to_active_tab(m) { sent.push(m); }`, c);
        for (const [a, b] of [['const PUZZLE_DB_SITES', '// Walk the solution'], ['function puzzle_expand', '// --- Puzzle Storm'],
            ['function premove_reply_playable', '// A physical premove is SAFE'], ['function puzzle_pick', '// Called at the end of on_new_pos'],
            ['const PUZZLE_MOVE_DELAY_MS', '// WHICH SCRAPE THIS PANEL'], ['const PUZZLE_MOVE_RETRY_MS', '// Did the move we just sent'],
            ['let puzzle_last_sent', 'function request_double_premove(']]) vm.runInContext(cut(a, b), c);
        const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 2 3';
        vm.runInContext(`last_eval.fen = ${JSON.stringify(fen)}; puzzle_solutions = puzzle_expand(last_eval.fen, 'f3f7');`, c);
        const armed = vm.runInContext('maybe_play_puzzle_move(last_eval.fen)', c);
        vm.runInContext(flip, c);
        timers.splice(0).forEach(f => f());
        return {armed, sent: vm.runInContext('sent.map(m => m.move || (m.pv || [])[0])', c)};
    };
    let r;
    try { r = {none: run('0'), puzzle_off: run('config.puzzle_mode = false'), simon: run('config.simon_says_mode = true'), autoplay_off: run('config.autoplay = false')}; }
    catch (e) { r = {err: e.message}; }
    ok('POPUP1-2: the armed move is sent when nothing changed in the pause',
       r.none && r.none.armed === true && JSON.stringify(r.none.sent) === '["f3f7"]', r);
    ok('POPUP1-2: ...and not sent once Puzzle Mode is switched off, Simon Says on, or Autoplay off during the pause',
       r.puzzle_off && [r.puzzle_off, r.simon, r.autoplay_off].every(x => x.armed === true && x.sent.length === 0), r);
}
// ---- Hand & Brain never autoplays: the bestmove autoplay gate lists simon_says_mode ----
{
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const gate = psrc.match(/\} else if \(([^\n]*config\.autoplay && isTerminal)\) \{/);
    if (gate && /!config\.simon_says_mode/.test(gate[1]) && /!config\.help_mode/.test(gate[1]) && /!config\.manual_mode/.test(gate[1]))
        console.log('ok   HANDBRAIN-1: the bestmove autoplay gate refuses while Hand & Brain is on');
    else { fails++; console.log('FAIL HANDBRAIN-1: the bestmove autoplay gate does not list simon_says_mode', gate && gate[1]); }
}
// ---- SIMP-RM: settings removed from the page; the dead ones are gone everywhere ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const all = ['/src/popup/popup.js', '/src/options/pages/settings/general/general.js', '/src/options/pages/settings/general/general.html',
                 '/src/scripts/config-store.js', '/src/scripts/content-script.js'].map(f => fs.readFileSync(ROOT + f, 'utf8')).join('\n');
    // config-store's RETIRED_SETTINGS may name it: that list keeps a custom hotkey slot off it (audit 3.1.335 CONFIG-1)
    ok('SIMP-RM: Board Animation (read by nothing) has no row, no registration and no config entry',
       !/board_animation/.test(all.replace(/RETIRED_SETTINGS: \[[^\]]*\]/, '')));
    // hard-wired to their defaults: no row, no registration, no config read; the readers use a constant
    for (const [k, c] of [['fen_refresh', 'FEN_POLL_MS = 1000'], ['premove_confidence', 'PREMOVE_CERT_DEPTH = 14'],
                          ['refute_plies', 'REFUTE_PLIES = 4'], ['auto_draw_cp', 'AUTO_DRAW_CP = 20']]) {
        const left = all.split('\n').filter(l => new RegExp(`['"]${k}['"]|config\\.${k}\\b|${k}_(input|row)`).test(l));
        ok(`SIMP-RM: ${k} is no setting any more, its reader uses ${c}`, left.length === 0 && all.includes('const ' + c), left);
    }
}
// ---- SIMP-PACE2: Pace to Clock is always on; its switch, panel toggle, hotkey and strings are gone ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const consts = psrc.match(/^const CLOCK_PACE_SHARE = [^\n]*\n^const CLOCK_PACE_FLOOR_MS = [^\n]*$/m)?.[0] || '';
    const run = (budget) => {
        const c = vm.createContext({Number, Math});
        vm.runInContext(`var config = {}; function in_time_trouble() { return false; } function clock_move_budget_ms() { return ${budget}; }\n${consts}\n` + fn('clock_pace_timing'), c);
        return vm.runInContext(`clock_pace_timing({think_time: 0, think_variance: 0, move_time: 400, move_variance: 400})`, c);
    };
    const short = run(1000), roomy = run(3000), none = run('null');
    ok('SIMP-PACE2: with no switch set, the default 400 +400 ms travel is cut on a 1 s budget and left alone with clock to spare or no clock',
       short.move_time < 400 && short.move_time >= 150 && JSON.stringify(roomy) === JSON.stringify(none)
       && JSON.stringify(none) === '{"think_time":0,"think_variance":0,"move_time":400,"move_variance":400}', {short, roomy, none});
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    // RETIRED_SETTINGS may name it: that list keeps a custom hotkey slot off it (audit 3.1.335 CONFIG-1)
    const strip = (s) => s.replace(/RETIRED_SETTINGS: \[[^\]]*\]/, '').replace(/clock_pace_timing|CLOCK_PACE_\w+|__clock_pace_retired/g, '');
    const csLive = cs.slice(0, cs.indexOf('// PACE TO CLOCK IS ALWAYS ON'));
    ok('SIMP-PACE2: no clock_pace switch is read, registered, toggled or bound anywhere; the panel row and the three strings are gone',
       !/clock_pace|qs_clockpace|pace_to_clock/.test(strip(psrc).replace(/It was the Pace to Clock switch \(`clock_pace`, off by default\);/, '') + ph + gh + gj + csrc + strip(csLive))
       && locs.every(l => !('panel.pace_to_clock' in l) && !('panel.tip.pace_to_clock' in l) && !('hk.clock_pace' in l)));
    const boot = async (stored) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        return {hk: c.MephistoConfig.get('hotkeys') ?? null, owner: c.MephistoConfig.hotkeyOwner('k'), custom: c.MephistoConfig.get('hotkey_custom') ?? null, marked: c.MephistoConfig.get('__clock_pace_retired')};
    };
    Promise.all([boot({}), boot({hotkeys: JSON.stringify({autoplay: 'a', clock_pace: 'k'}), hotkey_custom: JSON.stringify([{setting: 'clock_pace', label: 'Pace to Clock'}, {setting: 'refute', label: 'Refute'}])}),
                 boot({hotkeys: JSON.stringify({clock_pace: 'k'}), __clock_pace_retired: '1'})]).then(([fresh, saved, done]) => {
        ok('SIMP-PACE2: a saved Pace to Clock binding is dropped (k is free again), a custom toggle on it is unassigned, once',
           fresh.marked === '1' && fresh.owner === null && JSON.parse(saved.hk).autoplay === 'a' && !('clock_pace' in JSON.parse(saved.hk)) && saved.owner === null
           && JSON.parse(saved.custom).map(x => x.setting).join() === ',refute' && done.owner === 'clock_pace', {fresh, saved, done});
    });
}
// ---- SIMP-VAR: the two Variance settings are folded into their times, keeping the average ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const timing = (stored, human) => {
        const c = vm.createContext({JSON, Math, Number});
        c.MephistoConfig = {get: (k) => (k in stored ? stored[k] : null)};
        vm.runInContext(`var config = {think_time: 0, move_time: 400, human_times: ${!!human}}; function lognormal_ms(m) { return 'ln' + m; }
            function situational_timing(t) { return t; } function clock_pace_timing(t) { return t; }\n` + fn('fresh_timing'), c);
        return vm.runInContext('fresh_timing()', c);
    };
    const a = timing({}), b = timing({think_time: '600', move_time: '200', think_variance: '9999', move_variance: '9999'}), h = timing({think_time: '600'}, true);
    ok('SIMP-VAR: the timing draws up to the time itself on top (variance = time), whatever a stale variance key says',
       JSON.stringify(a) === '{"think_time":0,"think_variance":0,"move_time":400,"move_variance":400}'
       && JSON.stringify(b) === '{"think_time":600,"think_variance":600,"move_time":200,"move_variance":200}', [a, b]);
    ok('SIMP-VAR: ...and Human Move Times draws its log-normal around the same 1.5x average', h.think_time === 'ln900' && h.think_variance === 0, h);
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored) => {
        const writes = [], removed = [];
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set(o) { writes.push(o); }, remove(k) { removed.push(k); }},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        const g = (k) => c.MephistoConfig.get(k) ?? null;
        return {tt: g('think_time'), tv: g('think_variance'), mt: g('move_time'), mv: g('move_variance'), flag: g('__variance_folded'),
                together: writes.some(w => w.__variance_folded === '1' && (!('think_time' in w) || 'think_time' in stored || 'think_variance' in stored)), removed: removed.sort().join()};
    };
    Promise.all([boot({}), boot({think_time: '1000'}), boot({think_time: '600', think_variance: '600', move_time: '300', move_variance: '0'}),
                 boot({move_variance: '200'}), boot({think_time: '1000', __variance_folded: '1'}), boot({think_time: '"bad', move_time: '400', move_variance: '400'})])
        .then(([fresh, think, both, mvOnly, done, bad]) => {
        ok('SIMP-VAR: once on load, each pair becomes one time with the same average ((time + variance/2) / 1.5), defaults for what is absent',
           fresh.flag === '1' && fresh.tt === null && fresh.mt === null
           && think.tt === '667' && think.mt === null
           && both.tt === '600' && both.mt === '200' && both.tv === null && both.mv === null && both.removed === 'move_variance,think_variance'
           && mvOnly.mt === '333' && mvOnly.tt === null, {fresh, think, both, mvOnly});
        ok('SIMP-VAR: ...not twice (the flag goes in the same write as the times), and a corrupt time falls back to its default',
           done.tt === '1000' && both.together && bad.tt === '0' && bad.mt === '400' && bad.flag === '1', {done, both, bad});
    });
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS'), psrc.indexOf('];', psrc.indexOf('const LIVE_CONFIG_KEYS')));
    ok('SIMP-VAR: no variance setting is read, registered or shown: not in the panel config, its live keys, the quick row or the settings page',
       !/MephistoConfig\.get\('(think|move)_variance'\)|num\('(think|move)_variance'/.test(psrc) && !/(think|move)_variance/.test(live)
       && !/qs_move_var/.test(psrc + ph) && !/(think|move)_variance/.test(gh + gj)
       && /<span data-i18n="panel\.move_time_ms" data-i18n-tip="panel\.tip\.move_time"/.test(ph));
    ok('SIMP-VAR: the content script draws up to the time itself when a config carries no variance',
       (csrc.match(/config\??\.think_variance \?\? config\??\.think_time/g) || []).length === 3 && (csrc.match(/config\??\.move_variance \?\? config\??\.move_time/g) || []).length === 3);
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-VAR: the panel label and tip in all 14 locales; the four variance strings and the old panel pair are gone',
       locs.length === 14 && locs.every(l => l['panel.move_time_ms'] && l['panel.tip.move_time']
           && ['panel.move_time_var_ms', 'panel.tip.move_time_var', 'set.simulated_think_time_variance_ms', 'set.simulated_move_time_variance_ms',
               'set.tip.mephisto_will_wait_a_random', 'set.tip.mephisto_will_take_a_random'].every(k => !(k in l))));
}
// ---- audit 3.1.332 POPUP2-1: a panel-board move, a line-strip walk or a typed FEN ends Follow Screen ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => declSrc(psrc, name) + '\n';
    const c = vm.createContext({console, i18n: (k, d) => d});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    const followed = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    let err = null;
    try {
        vm.runInContext(`var config = {variant: 'chess'}, setup_fen = null, last_eval = {fen: ''}, panel_line = [], panel_line_base = '', panel_line_idx = -1,
                snap_follow_timer = null, snap_crop = {x: 1}, setup_view = null, turn = 'w', prev_ply_count = 0, msg = '', snap_gen = 0;
            var PANEL_ROOT = {getElementById: () => null}, board = {position() {}, orientation() {}};
            var setup_fen_msg = (m) => { msg = m; }, abandon_search = () => {}, update_turn_badge = () => {}, render_panel_line = () => {},
                update_snap_follow_button = () => {}, is_legal_position = () => true, on_new_pos = () => {}, stash_setup_state = () => {},
                clear_setup_fen = () => {}, clearTimeout = () => {};
            function panel_line_push(san, uci, fen) { panel_line.push({san, uci, fen}); panel_line_idx = panel_line.length - 1; }
            function panel_line_reset(base) { panel_line = []; panel_line_base = base; panel_line_idx = -1; }
            var follow = (fen) => { setup_fen = fen; snap_follow_timer = 7; snap_crop = {x: 1}; };`
            + ['snap_following', 'snap_follow_stop', 'play_on_panel_board', 'panel_line_goto', 'apply_setup_fen', 'show_setup_fen'].map(fn).join('\n'), c);
    } catch (e) { err = e.message; }
    const run = (code) => { if (err) return err; try { return vm.runInContext(code, c); } catch (e) { return 'threw: ' + e.message; } };
    ok('POPUP2-1: a move played on the panel board while following stops the follow (it read the paused screen back over it)',
       !err && run(`follow(${JSON.stringify(followed)}); [play_on_panel_board('b8', 'c6'), snap_following(), !!snap_crop]`).join() === 'true,false,true',
       run(`[setup_fen, snap_following(), !!snap_crop]`));
    ok('POPUP2-1: walking the panel line while following stops the follow too',
       !err && run(`snap_follow_timer = 7; panel_line_goto(-1); [setup_fen === ${JSON.stringify(followed)}, snap_following()]`).join() === 'true,false',
       run(`[setup_fen, snap_following()]`));
    const box = {value: ''};
    if (!err) c.PANEL_ROOT = {getElementById: (id) => id === 'setup_fen_input' ? box : null};
    box.value = '8/5k2/8/8/8/2K5/6Q1/8 w - - 0 1';
    ok('POPUP2-1: a typed FEN while following stops the follow and drops the screen region',
       !err && run(`follow(${JSON.stringify(followed)}); apply_setup_fen(); [setup_fen.split(' ')[0], snap_following(), !!snap_crop]`).join() === '8/5k2/8/8/8/2K5/6Q1/8,false,false',
       run(`[setup_fen, snap_following(), !!snap_crop]`));
    box.value = followed.replace(' b ', ' w ');
    ok('POPUP2-1: ...but fixing the side to move of the followed board keeps following',
       !err && run(`follow(${JSON.stringify(followed)}); apply_setup_fen(); [setup_fen.split(' ')[1], snap_following()]`).join() === 'w,true',
       run(`[setup_fen, snap_following()]`));
    box.value = '8/8/8/8/8/2K5/6Q1/5k2 w - - 0 1';
    ok('POPUP2-1: ...and so does the Flip button (apply_setup_fen(true))',
       !err && run(`follow(${JSON.stringify(followed)}); apply_setup_fen(true); snap_following() && !!snap_crop`) === true,
       run(`[setup_fen, snap_following(), !!snap_crop]`));
}
// ---- audit 3.1.332 POPUP2-2: a follow read in flight when following ends is dropped, and the re-seed count starts over ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => declSrc(psrc, name) + '\n';
    const a = psrc.indexOf('let snap_last_error = null;'), b = psrc.indexOf('\n}\n', psrc.indexOf('async function snap_follow_tick()')) + 3;
    const screen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R';
    const held = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    const c = vm.createContext({console: {log: console.log, warn() {}}, i18n: (k, d) => d, setTimeout: () => 99, clearTimeout: () => {}});
    let err = null;
    try {
        vm.runInContext(`var setup_fen = null, snap_crop = null, snap_follow_timer = null, snap_follow_busy = false, snap_flipped = false, turn = 'w',
                last_eval = {fen: ''}, shown = [], msg = '', during = () => {};
            var document = {hidden: false}, PANEL_ROOT = {getElementById: () => null}, board = {position() {}};
            var chrome = {runtime: {sendMessage: async () => { during(); return {placement: ${JSON.stringify(screen)}}; }}};
            var resolve_click_tab = async () => 1, follow_infer_ply = () => null, is_legal_position = () => true, flip_fen_turn = (f) => f,
                rotate_fen_180 = (f) => f, stash_setup_state = () => {}, update_turn_badge = () => {}, update_snap_follow_button = () => {},
                on_new_pos = (f) => { shown.push(f); }, setup_fen_msg = (m) => { msg = m; }, err_line = (x) => x;`
            + ['snap_following', 'snap_follow_stop', 'snap_follow_start'].map(fn).join('\n') + '\n' + psrc.slice(a, b), c);
    } catch (e) { err = e.message; }
    const run = async (code) => { if (err) return err; try { return await vm.runInContext(code, c); } catch (e) { return 'threw: ' + e.message; } };
    const arm = `setup_fen = ${JSON.stringify(held)}; snap_crop = {x: 1}; snap_follow_timer = 7; shown = []; msg = ''; snap_unexplained = 3;`;
    // Re-detect lands while the read is in flight: the read that comes back must not re-seed the held position
    let got = await run(`(async () => { ${arm} during = () => { setup_fen = null; snap_crop = null; snap_follow_stop(); };
        await snap_follow_tick(); return [setup_fen, shown.length, msg]; })()`);
    ok('POPUP2-2: a read in flight when Re-detect is pressed does not re-seed a held position over the live game',
       Array.isArray(got) && got[0] === null && got[1] === 0 && got[2] === '', got);
    got = await run(`(async () => { ${arm} during = () => { snap_follow_stop(); };
        await snap_follow_tick(); return [setup_fen === ${JSON.stringify(held)}, shown.length]; })()`);
    ok('POPUP2-2: ...nor one in flight when Stop following is pressed', Array.isArray(got) && got[0] === true && got[1] === 0, got);
    got = await run(`(async () => { ${arm} during = () => {}; await snap_follow_tick(); const live = shown.length;
        snap_unexplained = 2; snap_follow_stop(); const afterStop = snap_unexplained;
        snap_unexplained = 2; snap_follow_timer = null; snap_crop = {x: 1}; snap_follow_start(); return [live, afterStop, snap_unexplained]; })()`);
    ok('POPUP2-2: a live follow still re-seeds on the 4th unexplained read, and stop and start reset the count',
       Array.isArray(got) && got.join() === '1,0,0', got);
})().catch(e => { fails++; console.log('FAIL POPUP2-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.332 POPUP2-3: under a real win, a reply the 50-move rule saves (blessed-loss) is not a winning move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext('var tablebase_data = null;' + (declSrc(psrc, 'tablebase_reason') + '\n'), c);
    const why = (data, uci) => { c.tablebase_data = Object.assign({fen: 'F'}, data); return vm.runInContext(`tablebase_reason('F', ${JSON.stringify(uci)})`, c); };
    const win = {category: 'win', moves: [{uci: 'a1a2', category: 'loss', dtz: -15}, {uci: 'b1b2', category: 'blessed-loss', dtz: -120}]};
    ok('POPUP2-3: the one move that wins inside the 50-move rule is "only move that wins"', why(win, 'a1a2') === 'only move that wins', why(win, 'a1a2'));
    ok('POPUP2-3: ...and the move that only wins past it gets no "keeps the win"', why(win, 'b1b2') === '', why(win, 'b1b2'));
    const cursed = {category: 'cursed-win', moves: [{uci: 'a1a2', category: 'blessed-loss', dtz: -101}, {uci: 'b1b2', category: 'blessed-loss', dtz: -130}]};
    ok('POPUP2-3: under a cursed win the blessed-loss replies still form the pool (fastest one named)',
       why(cursed, 'a1a2') === 'converts fastest' && why(cursed, 'b1b2') === 'keeps the win', [why(cursed, 'a1a2'), why(cursed, 'b1b2')]);
}
// ---- audit 3.1.332 POPUP3-1: a failed 4PC analyse releases the dedupe, so the same board is searched again ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (declSrc(s, 'on_new_pos_4pc') + '\n');
    const drain = (declSrc(s, 'fourpc_drain') + '\n');
    const c = vm.createContext({console: {log() {}, warn() {}}, Promise, Number, Math, String, sent: [], calc: [], searches: 0});
    vm.runInContext(`var config = {autoplay: true, help_mode: false, manual_mode: false, compute_time: 300, multiple_lines: 1};
        var fourpc_last = '', fourpc_busy = false, fourpc_pending = null, board4pc = null;
        const FOURPC_SEAT_NAME = {R: 'Red', B: 'Blue', Y: 'Yellow', G: 'Green'};
        const PANEL_ROOT = {getElementById() { return null; }};
        function clear_idle_reason() {} function show_4pc_board() {} function set_detection_status() {}
        function is_fourpc_engine() { return true; } function update_best_move() {} function update_evaluation() {}
        function request_remote_configure() { return Promise.resolve(); } function effective_multipv() { return 1; }
        function toggle_calculating(v) { calc.push(v); } function format_nps() { return ''; } function fourpc_arrow_specs() { return []; }
        function render_alt_lines_4pc() {} function update_eval_bar_4pc() {} function request_draw_hint() {}
        function request_clear_hint() {} function request_console_log() {} function err_line(c) { return c; }
        function native_host_missing() { return false; } function native_error_detail(e) { return String(e && e.message); }
        function native_send() { searches++; return searches === 1 ? Promise.reject(new Error('Tetrarch: bestmove timeout'))
            : Promise.resolve({bestmove: 'd2d4', lines: []}); }
        function request_automove_4pc(m) { sent.push(m); }
        ${drain}
        ${fn}`, c);
    const P = 'R:teams:R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-x';
    (async () => {
        try {
            const tick = () => new Promise(r => setTimeout(r, 0));
            const push = async () => { vm.runInContext('on_new_pos_4pc', c)(P); for (let i = 0; i < 4; i++) await tick(); };
            await push();
            ok('POPUP3-1: the first analyse of our turn fails and plays nothing', c.searches === 1 && c.sent.length === 0, [c.searches, c.sent]);
            ok('POPUP3-1: ...the failure releases the dedupe and turns the calculating indicator off',
               vm.runInContext('fourpc_last', c) === '' && c.calc[c.calc.length - 1] === false, [vm.runInContext('fourpc_last', c), c.calc]);
            await push();
            ok('POPUP3-1: the next poll of the same board searches again and Autoplay moves', c.searches === 2 && c.sent.length === 1, [c.searches, c.sent]);
            await push();
            ok('POPUP3-1: after a successful search the same board is still deduped', c.searches === 2 && c.sent.length === 1, [c.searches, c.sent]);
        } catch (e) { ok('POPUP3-1: harness ran', false, e.message); }
    })();
}
// ---- audit 3.1.332 POPUP3-2: the opponent alert stays silent when the classifier grades the move outside the alert classes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from) => declSrc(s, headName(from)) + '\n';
    const run = (graded) => {
        const c = vm.createContext({Math, sent: [], graded});
        vm.runInContext(`var config = {opp_alert: true, variant: 'chess'};
            const OPP_ALERT_MIN_DEPTH = 14; const ALERT_CLASSES = ['blunder', 'miss', 'mistake', 'inaccuracy'];
            var last_eval = {fen: 'F2', lastMove: 'g8g5'};
            var last_pos_eval = {fen: 'F2', cpWhite: -100, depth: 20, sideToMove: 'w'};
            var opp_alert_armed = {beforeCpWhite: -900, oppColor: 'b', beforeFen: 'F1'};
            function win_percent(cp) { return 50 + 50 * (2 / (1 + Math.exp(-0.00368206 * cp)) - 1); }
            function uci_to_san(f, u) { return u; }
            function classify_history() { return graded ? ['best', graded] : []; }
            function send_to_active_tab(m) { sent.push(m); }
            ${cut('function win_drop_label(drop) {')}
            ${cut('function opp_alert_maybe_fire() {')}
            opp_alert_maybe_fire();`, c);
        return c.sent.map(m => m.label);
    };
    try {
        ok('POPUP3-2: control: an ungraded ply with a 37-point drop still toasts the drop label', JSON.stringify(run(null)) === '["blunder"]', run(null));
        ok('POPUP3-2: control: a ply graded Miss toasts Miss', JSON.stringify(run('miss')) === '["miss"]', run('miss'));
        for (const g of ['best', 'forced', 'good', 'great'])
            ok(`POPUP3-2: a ply the classifier grades ${g} is not toasted as a blunder from the raw drop`, run(g).length === 0, run(g));
    } catch (e) { ok('POPUP3-2: harness ran', false, e.message); }
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // OFFSCREEN-1: the host threw ':hr' away (abandon sweep + idle close); a timed-out ask must make the
    // next one re-run ensureOffscreen + init, for all three askers on the shared client
    const cut = (from, to) => { const a = psrc.indexOf(from); return psrc.slice(a, psrc.indexOf(to, a)); };
    const code = cut('let threat_human_id = null;', '// asked from the same branch that arms the threat arrow')
        + cut('async function safety_human_ask(fen) {', 'const hz_maia_cache') + cut('async function humanize_maia_ask(fen) {', '// asked whenever the net is watching our turn');
    const timers = []; const sent = []; let listeners = [];
    const c = vm.createContext({Promise, Number, Math, Error, Map, sent,
        setTimeout: (f, ms) => { const t = {f, ms, on: true}; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.on = false; },
        chrome: {runtime: {onMessage: {addListener: (f) => listeners.push(f), removeListener: (f) => { listeners = listeners.filter(x => x !== f); }},
            sendMessage: async (m) => { sent.push(m);   // the host answers the init and nothing else: the client is gone
                if (m.cmd === 'init') Promise.resolve().then(() => { for (const f of [...listeners]) f({fromOffscreen: true, clientId: m.clientId, kind: 'ready'}); }); }}}});
    vm.runInContext(`var config = {threat_human_elo: 1500, maia3_elo: 1500}, ENGINE_CLIENT = '7', safety_human_cache = new Map();
        ${code}`, c);
    const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
    const fire15 = () => { for (const t of timers) if (t.on && t.ms === 15000) { t.on = false; t.f(); } };
    const inits = () => sent.filter(m => m.cmd === 'init').length;
    (async () => {
        try {
            const res = [];
            for (const ask of ['threat_human_ask', 'safety_human_ask', 'humanize_maia_ask']) {
                const before = inits();
                const p = c[ask]('8/8/8/8/8/8/8/K6k w - - 0 1');
                await flush(); fire15(); await p; await flush();
                const q = c[ask]('8/8/8/8/8/8/8/K6k b - - 0 1');
                await flush(); fire15(); await q; await flush();
                res.push([ask, inits() - before]);
            }
            ok('OFFSCREEN-1: after a timed-out ask, each of Human Reply, the Safety Net and Humanize\'s Maia read re-inits the lost :hr client',
               res.every(([, n]) => n === 2) && sent.filter(m => m.ensureOffscreen).length === 6, res);
        } catch (e) { ok('OFFSCREEN-1: ran', false, e.message); }
    })(); }
// ---- audit 3.1.332 MAIA-1: Maia-2's SelfElo is the rating of the side to move, so the opponent's turn swaps the pair ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnSrc = (head) => { try { return declSrc(psrc, headName(head)) + '\n'; } catch (e) { return ''; } };
    const a = psrc.indexOf('        if (want_multipv !== search_multipv_set) {');
    const block = psrc.slice(a, psrc.indexOf('        send_engine_uci(moves ? `position fen', a));   // the per-search setoption gap, real source
    const sent = [];
    const c = vm.createContext({config: {engine: 'maia2', maia2_self_elo: 1500, maia2_oppo_elo: 1900},
        search_multipv_set: 1, search_maia2_elos_set: null, want_multipv: 1, our_turn: true,
        send_engine_uci: (l) => sent.push(l), MephistoConfig: {set() {}}, PANEL_ROOT: null,
        push_config() {}, abandon_search() {}, last_eval: {fen: 'x'}, maia2_oppo_from_page: false, show_maia2_oppo_source() {}});
    vm.runInContext(fnSrc('function maia2_turn_elos(our_turn) {') + fnSrc('function set_maia2_oppo(v, store = true) {'), c);
    const run = (ours) => { sent.length = 0; c.our_turn = ours; vm.runInContext(block, c); return sent.filter(l => /Elo/.test(l)); };
    const opp = run(false);
    ok('MAIA-1: on the opponent\'s turn Maia-2 is asked as the opponent (SelfElo 1900) against the user (OppoElo 1500)',
       JSON.stringify(opp) === JSON.stringify(['setoption name SelfElo value 1900', 'setoption name OppoElo value 1500']), opp);
    const again = run(false);
    ok('MAIA-1: ...an unchanged pair is not re-sent on the next opponent-turn search', again.length === 0, again);
    const ours = run(true);
    ok('MAIA-1: on our turn the pair goes back to SelfElo = the user\'s rating',
       JSON.stringify(ours) === JSON.stringify(['setoption name SelfElo value 1500', 'setoption name OppoElo value 1900']), ours);
    // a new opponent rating sends only OppoElo itself; the next search must re-send the turn's full pair
    c.our_turn = false; sent.length = 0;
    try { vm.runInContext('set_maia2_oppo(2000)', c); } catch (e) { sent.push('threw ' + e.message); }
    const after = run(false);
    ok('MAIA-1: after the opponent rating changes, the next opponent-turn search re-sends the swapped pair',
       JSON.stringify(after) === JSON.stringify(['setoption name SelfElo value 2000', 'setoption name OppoElo value 1500']), after);
    c.config.engine = 'maia3';
    ok('MAIA-1: other engines get no Elo setoption from the search gap', run(false).length === 0);
}
// ---- audit 3.1.333 POPUP4-1: Python Autoplay Backend changed on Settings reaches an open panel ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS = ['), psrc.indexOf('\n];\n', psrc.indexOf('const LIVE_CONFIG_KEYS = [')));
    ok('POPUP4-1 (3.1.333): python_autoplay_backend is a live config key, so a Settings change is pushed to the content script', live.includes("'python_autoplay_backend'")); }
// ---- audit 3.1.333 POPUP2-1: tablebase asks only inside each variant's tables and drops 'unknown' answers ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({});
    vm.runInContext('var config = {};\n' + (declsOf(psrc, ['TABLEBASE_MAX_MEN', 'TABLEBASE_VARIANT_MEN', 'tablebase_max_men']) + '\n'), c);
    const men = (v) => { c.config = {variant: v}; return vm.runInContext('tablebase_max_men()', c); };
    ok('POPUP2-1 (3.1.333): 7 men for standard chess, 6 for atomic and antichess', men('chess') === 7 && men(undefined) === 7 && men('atomic') === 6 && men('antichess') === 6,
       [men('chess'), men('atomic'), men('antichess')]);
    const req = (declsOf(psrc, ['request_tablebase']) + '\n');
    ok('POPUP2-1 (3.1.333): request_tablebase uses the per-variant limit and drops an answer whose category is unknown',
       /piece_count\(fen\) > tablebase_max_men\(\)/.test(req) && /if \(res\.category === 'unknown'\) return;/.test(req));
    ok('POPUP2-1 (3.1.333): premove holding uses the same limit', /tablebase_enabled\(\) && piece_count\(fen\) <= tablebase_max_men\(\)/.test(psrc)); }
// ---- audit 3.1.333 POPUP1-2/POPUP1-3: horde and racing kings game-over rules ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const c = vm.createContext({console: {log() {}, warn() {}}, JSON}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fn('variant_result'), c);
    const vr = (fen, v) => vm.runInContext(`variant_result(${JSON.stringify(fen)}, ${JSON.stringify(v)})`, c);
    ok('POPUP1-2 (3.1.333): a horde down to a promoted queen is still alive', vr('4k3/8/8/8/8/8/8/Q7 b - - 0 40', 'horde') === null, vr('4k3/8/8/8/8/8/8/Q7 b - - 0 40', 'horde'));
    const gone = vr('4k3/8/8/8/8/8/8/8 w - - 0 40', 'horde');
    ok('POPUP1-2 (3.1.333): ...and a horde with nothing left has lost', !!gone && gone.winner === 'b', gone);
    const both = vr('K6k/8/8/8/8/8/8/8 w - - 0 30', 'racingkings');
    ok('POPUP1-3 (3.1.333): both kings on the eighth rank is a draw', !!both && both.winner === null, both);
    ok('POPUP1-3 (3.1.333): White on the eighth with Black able to follow in is not decided yet', vr('K7/7k/8/8/8/8/8/8 b - - 0 30', 'racingkings') === null, vr('K7/7k/8/8/8/8/8/8 b - - 0 30', 'racingkings'));
    const wwin = vr('K7/8/8/8/8/8/8/7k b - - 0 30', 'racingkings');
    ok('POPUP1-3 (3.1.333): ...and when Black cannot follow, White has won', !!wwin && wwin.winner === 'w', wwin);
    const bwin = vr('7k/8/8/8/8/8/8/K7 w - - 0 30', 'racingkings');
    ok('POPUP1-3 (3.1.333): Black on the eighth rank (White not there) is a Black win', !!bwin && bwin.winner === 'b', bwin); }
// ---- audit 3.1.333 POPUP3-4: Err Like Your Rating bars mistake-class drops while winning, as the mix does ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = pj.indexOf('const cap = humanize_thresholds().blunder;');
    const seg = pj.slice(i, i + 800);
    ok('POPUP3-4 (3.1.333): tooBig bars drop class >= 3 while winning', /const tooBig = \(l\) => winning && hz_drop_class\(dropOf\(l\)\) >= 3;/.test(seg)
       && /const dropOf = \(l\) => Math\.max\(0, wpBest - win_percent\(line_cp_ours\(l\)\)\);/.test(pj));
    ok('POPUP3-4 (3.1.333): the match pool filters on tooBig', /alts\.filter\(l => loss\(l\) <= cap && safe\(l\) && !tooBig\(l\)/.test(seg)); }
// ---- audit 3.1.333 POPUP3-7: the Player book row names why no player could be used ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = {console}; c.self = c; vm.createContext(c);
    vm.runInContext('var TABLEBASE_MAX_MEN = 7;\n'
        + (declsOf(pj, ['feature_rows', 'health_rows']) + '\n'), c);
    const d = (pb) => c.feature_rows({lines: 1, needsLines: [], playerBook: pb, tablebase: null}).find(r => r.label === 'Player book').detail;
    ok('POPUP3-7 (3.1.333): empty box says no player named', /no player named/.test(d({who: null, raw: '', valid: false})));
    ok('POPUP3-7 (3.1.333): a bad name says it is not valid', /"a b" is not a valid username/.test(d({who: null, raw: 'a b', valid: false})));
    ok('POPUP3-7 (3.1.333): a bare name off lichess/chess.com asks for the site', /cannot tell which site/.test(d({who: null, raw: 'magnus', valid: true})));
    const re = new Function(pj.match(/const PLAYER_BOOK_USER_RE = (\/.*\/i);/)[0] + ' return PLAYER_BOOK_USER_RE;')();
    ok('POPUP3-7 (3.1.333): the shared regex keeps lichess:name and refuses a space', re.test('lichess:abc') && !re.test('a b')); }
// ---- audit 3.1.333 POPUP2-6: the Why line and the read-position strings go through i18n ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const a = pj.indexOf('const WHY_KEY = (() => {'), b = pj.indexOf('\n}\n', pj.indexOf('function why_text(text)')) + 3;
    const c = vm.createContext({}); vm.runInContext('var i18n = (k, d) => `T(${k})`;\n' + pj.slice(a, b) + '\nvar KEYS = Object.values(WHY_KEY), WK = WHY_KEY;', c);
    ok('POPUP2-6 (3.1.333): each phrase of the Why line is looked up on its own',
       c.why_text('a fork, wins a queen, holds out longest') === 'T(panel.why.fork), T(panel.why.wins_q), T(panel.why.holds_out)', c.why_text('a fork, wins a queen, holds out longest'));
    ok('POPUP2-6 (3.1.333): a phrase with no key is kept, not dropped', c.why_text('something new') === 'something new');
    const missing = c.KEYS.map(k => 'panel.why.' + k).filter(k => !(k in en));
    ok('POPUP2-6 (3.1.333): every Why phrase has an en.json key', missing.length === 0, missing);
    const enOf = Object.fromEntries(Object.entries(c.WK).map(([p, k]) => [p, en['panel.why.' + k]]));
    ok('POPUP2-6 (3.1.333): en.json says what move_reason says', Object.entries(enOf).every(([p, v]) => p === v), enOf);
    ok('POPUP2-6 (3.1.333): no English left in the read-position chips',
       !/lead \|\| 'Read from screen|` · could not fix: \$\{|createTextNode\(' · least sure: '\)|\+= ' \(rule fix\)'|`Making \$\{square\}|`\$\{square\} is \$\{piece|`Why: \$\{text\}`/.test(pj)); }
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Specificity per Selectors 4: :is/:not/:has take their most specific argument, :where counts 0.
    const spec = (sel) => {
        let a = 0, b = 0, c = 0, i = 0;
        const arg = () => { let d = 1, s = ++i; while (d) { i++; if (sel[i] === '(') d++; else if (sel[i] === ')') d--; } const t = sel.slice(s, i); i++; return t; };
        const max = (list) => list.split(',').map(spec).reduce((m, x) => (x[0] - m[0] || x[1] - m[1] || x[2] - m[2]) > 0 ? x : m, [0, 0, 0]);
        while (i < sel.length) {
            const ch = sel[i];
            if (ch === '#') { a++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '.') { b++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '[') { b++; while (sel[i] !== ']') i++; i++; }
            else if (ch === ':' && sel[i + 1] === ':') { c++; i += 2; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === ':') { i++; let n = ''; while (/[\w-]/.test(sel[i] || '')) n += sel[i++];
                if (sel[i] === '(') { const t = arg(); if (/^(is|not|has|matches)$/.test(n)) { const m = max(t); a += m[0]; b += m[1]; c += m[2]; } else if (n !== 'where') b++; }
                else b++; }
            else if (/[a-zA-Z]/.test(ch)) { c++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else i++;
        }
        return [a, b, c];
    };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const rs = rules(css);
    const green = rs.find(r => r.sels.includes('#quick-settings .qs-row.qs-toggle:has(.qs-cb:checked)') && /background: var\(--mp-on-soft\)/.test(r.body));
    const hollow = rs.find(r => r.sels.some(s => /\.qs-row\.qs-toggle\.qs-overridden/.test(s) && !/\s\.qs-(cb|label)/.test(s)) && /background: var\(--mp-bg\)/.test(r.body));
    ok('CSS-1 (3.1.335): both rules are found', !!green && !!hollow);
    if (!green || !hollow) return;
    const hs = hollow.sels.find(s => /qs-overridden/.test(s)), gs = spec(green.sels[0]), os = spec(hs);
    const cmp = os[0] - gs[0] || os[1] - gs[1] || os[2] - gs[2] || (hollow.at > green.at ? 1 : -1);
    ok('CSS-1 (3.1.335): the overridden Autoplay row\'s hollow background outranks the checked row\'s green fill', cmp > 0, { overridden: os, checked: gs });
    const hover = rs.find(r => r.sels.includes('#quick-settings .qs-row.qs-toggle:hover'));
    const hv = spec(hover.sels[0]);
    ok('CSS-1 (3.1.335): ...and hovering does not repaint it either', (os[0] - hv[0] || os[1] - hv[1] || os[2] - hv[2] || 1) > 0, { overridden: os, hover: hv });
    ok('CSS-1 (3.1.335): the spec helper agrees with the hunter\'s arithmetic', JSON.stringify(gs) === '[1,4,0]' && JSON.stringify(spec('#quick-settings .qs-row.qs-toggle.qs-overridden')) === '[1,3,0]');
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Specificity per Selectors 4: :is/:not/:has take their most specific argument, :where counts 0.
    const spec = (sel) => {
        let a = 0, b = 0, c = 0, i = 0;
        const arg = () => { let d = 1, s = ++i; while (d) { i++; if (sel[i] === '(') d++; else if (sel[i] === ')') d--; } const t = sel.slice(s, i); i++; return t; };
        const max = (list) => list.split(',').map(spec).reduce((m, x) => (x[0] - m[0] || x[1] - m[1] || x[2] - m[2]) > 0 ? x : m, [0, 0, 0]);
        while (i < sel.length) {
            const ch = sel[i];
            if (ch === '#') { a++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '.') { b++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '[') { b++; while (sel[i] !== ']') i++; i++; }
            else if (ch === ':' && sel[i + 1] === ':') { c++; i += 2; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === ':') { i++; let n = ''; while (/[\w-]/.test(sel[i] || '')) n += sel[i++];
                if (sel[i] === '(') { const t = arg(); if (/^(is|not|has|matches)$/.test(n)) { const m = max(t); a += m[0]; b += m[1]; c += m[2]; } else if (n !== 'where') b++; }
                else b++; }
            else if (/[a-zA-Z]/.test(ch)) { c++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else i++;
        }
        return [a, b, c];
    };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const rs = rules(css);
    const gt = (x, y, later) => (x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (later ? 1 : -1)) > 0;
    const inline = rs.find(r => /background-image: linear-gradient/.test(r.body) && r.sels.some(s => /select[.\w-]*\.qs-inline-select$/.test(s)));
    ok('CSS-2 (3.1.335): the inline select rule (with its caret) is found', !!inline);
    if (!inline) return;
    const isel = inline.sels.find(s => /qs-inline-select$/.test(s)), is = spec(isel);
    // #qs_search_mode carries browser-default too; every browser-default select rule must lose to the
    // inline rule or not match it at all
    const boxy = rs.filter(r => r !== inline && r.sels.some(s => /select\.browser-default/.test(s) && !/(:hover|::|option)/.test(s)));
    ok('CSS-2 (3.1.335): the browser-default select rules are found (light, dark, dark focus)', boxy.length >= 3, boxy.length);
    for (const r of boxy) {
        const s = r.sels.find(x => /select\.browser-default/.test(x));
        const excluded = /:not\(\.qs-inline-select\)/.test(s);
        ok(`CSS-2 (3.1.335): "${s}" does not restyle the inline search-budget select`, excluded || gt(is, spec(s), inline.at > r.at), { inline: is, other: spec(s) });
    }
    const pl = rs.find(r => r.sels.includes('#quick-settings select.browser-default'));
    ok('CSS-2 (3.1.335): other selects keep the full-width box', !!pl && !/:not/.test(pl.sels.join()) && /width: 100%/.test(pl.body));
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The premise: Human Move Times rewrites only the think time in fresh_timing; the move time
    // passes through. Slice the real function and run it both ways.
    const pop = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = pop.indexOf('function fresh_timing(situation) {');
    const b = pop.indexOf('\n}\n', a) + 3;
    const store = {think_time: '1000', move_time: '400'};
    const run = (human) => {
        const ctx = {MephistoConfig: {get: k => store[k] ?? 'null'},
                     config: {think_time: 0, move_time: 0, human_times: human},
                     lognormal_ms: m => Math.round(m * 1.03), situational_timing: t => t, clock_pace_timing: t => t};
        vm.createContext(ctx);
        vm.runInContext(pop.slice(a, b) + '\nthis.out = fresh_timing({});', ctx);
        return ctx.out;
    };
    const off = run(false), on = run(true);
    ok('GENERALHTML-1 (3.1.335): Human Move Times leaves move_time/move_variance as set',
       on.move_time === off.move_time && on.move_variance === off.move_variance && on.move_time === 400, {off, on});

    // So the Simulated Move Time tooltip must not say Human Move Times replaces it, in the HTML
    // fallback or in any locale; Time Trouble Mode (which does replace it) stays named.
    const html = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const m = html.match(/data-i18n-tip="set\.tip\.mephisto_will_always_take_at"[^>]*data-tooltip="([^"]*)"/);
    const fallback = m ? m[1].replace(/\s+/g, ' ') : '';
    ok('GENERALHTML-1 (3.1.335): HTML fallback no longer names Human Move Times',
       !!m && !/Human Move Times/.test(fallback) && /Time Trouble Mode/.test(fallback), fallback);
    const dir = ROOT + '/src/i18n/locales';
    const bad = [];
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const d = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'));
        const tip = d['set.tip.mephisto_will_always_take_at'] || '';
        if (!tip || tip.includes(d['set.human_times']) || !tip.includes(d['set.time_trouble'])) bad.push(f);
    }
    ok('GENERALHTML-1 (3.1.335): no locale says Human Move Times replaces the move time', bad.length === 0, bad);
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The Variance settings were folded into Think Time / Move Time (fresh_timing sets
    // think_variance = think_time), so the page has no Variance control left to point at.
    const pop = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('GENERALHTML-2 (3.1.335): fresh_timing ties the variance to the time itself',
       /think_variance:\s*think,/.test(pop) && /move_variance:\s*move\b/.test(pop));
    const html = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('GENERALHTML-2 (3.1.335): the options page has no Variance control',
       !/id="[a-z_]*variance[a-z_]*"/i.test(html));
    const m = html.match(/data-i18n-tip="set\.tip\.human_times"[^>]*data-tooltip="([^"]*)"/);
    const fallback = m ? m[1].replace(/\s+/g, ' ') : '';
    ok('GENERALHTML-2 (3.1.335): Human Move Times HTML fallback no longer names a Variance value',
       !!m && !/Variance/i.test(fallback) && /Think Time/.test(fallback), fallback);
    // The word each locale used for the removed Variance setting in this tooltip.
    const word = {en: 'Variance', de: 'Varianz', es: 'Varianza', fr: 'Variance', hi: 'विचरण', it: 'Varianza',
                  ja: 'ばらつき', ko: '편차', nl: 'Variantie', pl: 'Wariancja', pt: 'Variância', ru: 'разброс',
                  tr: 'Sapma', zh: '波动'};
    const dir = ROOT + '/src/i18n/locales';
    const bad = [];
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const lang = f.slice(0, -5);
        const tip = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))['set.tip.human_times'] || '';
        if (!tip || !word[lang] || tip.includes(word[lang])) bad.push(lang);
    }
    ok('GENERALHTML-2 (3.1.335): no locale Human Move Times tooltip names a Variance value', bad.length === 0, bad);
})();
// A cloud provider's move string is third-party text: it must never reach innerHTML as markup.
// Runs the REAL render_alt_lines, the REAL readout line of on_engine_best_move and the REAL cloud
// branch of the remote request against a hostile reply.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => {   // a top-level function, from its header to the first column-0 close
        const s = src.indexOf(head);
        if (s < 0) throw new Error('POPUP1-1 test: no ' + head);
        return src.slice(s, src.indexOf('\n}\n', s) + 3);
    };
    const escAt = src.indexOf('const esc_html = ');
    const esc = escAt < 0 ? '' : src.slice(escAt, src.indexOf(');\n', escAt) + 3);
    const BAD = '<img/src=x/onerror=alert(1)>';

    // 1. the alternative-lines panel
    {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext({
            config: {multiple_lines: 2, move_notation: 'san', variant: 'chess'},
            PANEL_ROOT: {getElementById: () => panel},
            line_color: () => '#fff',
            chess_memoized: (k, f) => f(),
            Chess: class { constructor() {} move() { throw new Error('Invalid move'); } },
            last_eval: {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
                lines: [{pv: ['e2e4', 'e7e5'], score: 20}, {pv: [BAD, 'e7e5'], score: 10}]},
        });
        vm.runInContext(esc + declSrc(src, 'pawns_text') + '\n' + fn('function pv_moves(pv) {') + fn('function san_preview(fen, pv, plies = 6) {')
            + fn('function render_alt_lines() {') + 'render_alt_lines();', c);
        ok('POPUP1-1 (3.1.335): alt-lines panel carries no engine markup', !panel.innerHTML.includes('<img'), panel.innerHTML);
        ok('POPUP1-1 (3.1.335): alt-lines panel still shows the move as text', panel.innerHTML.includes('&lt;img'), panel.innerHTML);
    }

    // 2. the readout line ("White to play, best move is ...")
    {
        const at = src.indexOf("to_play_best(side, esc_html(");
        const s = src.lastIndexOf('update_best_move(', at);
        const line = src.slice(s, src.indexOf(';\n', at) + 1);
        let shown = null;
        const c = vm.createContext({
            update_best_move: (h) => { shown = typeof h === 'function' ? h() : h; }, notate: (fen, u) => u,   // notate's fallback: the raw string
            pondering: false, to_play_best: (c, m) => 'White to play, best move is ' + m, side: 'w', move: BAD, fen: 'x',
        });
        vm.runInContext(esc + line, c);
        ok('POPUP1-1 (3.1.335): readout carries no engine markup', typeof shown === 'string' && !shown.includes('<img'), shown);
    }

    // 3. the cloud reply is rejected at the door when a move is not UCI
    {
        const at = src.indexOf('    if (uses_cloud()) {\n        // Moves mode:');
        if (at < 0) throw new Error('POPUP1-1 test: no cloud branch');
        const body = src.slice(at, src.indexOf('\n    }\n', at) + 7);
        let reply = null;
        const c = vm.createContext({
            uses_cloud: () => true, cloud_fen_after: (f) => f, config: {engine: 'cloud-chessapi', variant: 'chess'},
            Chess: class { moves() { return ['e4']; } },
            chrome: {runtime: {sendMessage: async () => reply}},
            err_fail: (code, v, d) => Object.assign(new Error(`${code}: ${d}`), {code}),
        });
        vm.runInContext(fn('function pv_moves(pv) {') + `async function cloud(fen, moves, depth, time) {\n${body}\n return 'fell-through'; }`, c);
        const run = async (r) => { reply = r; try { return await c.cloud('f', [], 12, null); } catch (e) { return e; } };
        const env = (pv) => ({bestmove: pv[0], threat: pv[1] || '(none)', lines: [{move: pv[0], pv, depth: 12, multipv: 1, score: 5}]});
        return (async () => {
            const bad = await run(env([BAD]));
            ok('POPUP1-1 (3.1.335): cloud bestmove that is not UCI is an E06 error', bad instanceof Error && bad.code === 'MPH-E06', String(bad && bad.message || bad));
            const badPv = await run(env(['e2e4', '<svg onload=x>']));
            ok('POPUP1-1 (3.1.335): cloud pv entry that is not UCI is an E06 error', badPv instanceof Error && badPv.code === 'MPH-E06', String(badPv && badPv.message || badPv));
            const good = await run(env(['e2e4', 'e7e5', 'g1f3', 'e7e8q']));
            ok('POPUP1-1 (3.1.335): a UCI cloud answer still passes through', good && good.bestmove === 'e2e4', String(good && good.message || good));
        })();
    }
})();
// The opening explorer's JSON is drawn into a panel inside the site's page: its opening name, ECO
// and SAN must land as text. Runs the REAL render_explorer.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => {
        const s = src.indexOf(head);
        if (s < 0) throw new Error('POPUP1-2 test: no ' + head);
        return src.slice(s, src.indexOf('\n}\n', s) + 3);
    };
    const escAt = src.indexOf('const esc_html = ');
    const esc = escAt < 0 ? '' : src.slice(escAt, src.indexOf(');\n', escAt) + 3);
    const run = (data, error) => {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true},
            explorer_data: data, explorer_error: error, explorer_error_kind: null, explorer_out_of_book: false, explorer_wanted: null,
            apply_explorer: () => {}, draw_book_moves: () => {},
        });
        vm.runInContext(esc + declSrc(src, 'group_digits') + '\n' + declSrc(src, 'explorer_note') + '\n' + fn('function render_explorer() {') + 'render_explorer();', c);
        return panel.innerHTML;
    };
    const html = run({fen: 'f', opening: {eco: '<b>C20', name: '<img src=x onerror=alert(1)>'},
        moves: [{san: '<svg onload=alert(2)>', white: 5, draws: 3, black: 2}, {san: 'Nf3', white: 1, draws: 1, black: 1}]}, null);
    ok('POPUP1-2 (3.1.335): opening name is text, not markup', !html.includes('<img') && html.includes('&lt;img src=x'), html);
    ok('POPUP1-2 (3.1.335): ECO is text, not markup', !html.includes('<b>C20') && html.includes('&lt;b&gt;C20'), html);
    ok('POPUP1-2 (3.1.335): move SAN is text, not markup', !html.includes('<svg') && html.includes('<b>&lt;svg onload=alert(2)&gt;</b>'), html);
    ok('POPUP1-2 (3.1.335): an ordinary SAN still renders unchanged', html.includes('<b>Nf3</b>'), html);
    // 3.1.343 VIS-I18N-7: the raw error no longer reaches the panel at all (it is English; the console has it)
    const err = run(null, '<img src=y>');
    ok('POPUP1-2 (3.1.335): explorer error is text, not markup', !err.includes('<img') && !err.includes('img src') && err.includes('Explorer unavailable'), err);
})();
// A stored Elo above the selected engine's ceiling runs UNCAPPED (every configure caps only at
// elo <= max); the panel slider and label must say full strength, not the ceiling as a cap.
// Runs the REAL ELO_RANGE, elo_stops, engine_elo, sync_elo_slider and paint_elo_slider.
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a); if (a < 0 || b < 0) throw new Error('POPUP1-3 test: no ' + from); return s.slice(a, b); };
    const label = {textContent: ''}, slider = {value: '0', max: '1', style: {setProperty() {}}};
    const c = vm.createContext({PANEL_ROOT: {getElementById: (id) => id === 'qs_elo_val' ? label : id === 'qs_elo' ? slider : null},
        config: {}});
    vm.runInContext(cut('const ELO_RANGE = {', 'let turn = ') + cut('function engine_elo() {', 'function abandon_search() {')
        + ';var remote_elo_refused = false;', c);
    // the cap condition initialize_engine uses, sliced rather than retyped
    const capSrc = cut('const eloMax = (ELO_RANGE[config.engine]', ') {\n                send_engine_uci(\'setoption name UCI_LimitStrength value true\')')
        .replace(/\n\s*if \(/, '\n(');
    const capped = (engine, elo) => vm.runInContext(`config.engine = ${JSON.stringify(engine)}; config.elo = ${elo}; { ${capSrc}) }`, c);
    const show = (engine, elo) => {
        vm.runInContext(`config.engine = ${JSON.stringify(engine)}; config.elo = ${elo}; sync_elo_slider();`, c);
        return {idx: +slider.value, max: +slider.max, label: String(label.textContent)};
    };
    const sf11 = show('stockfish-11-hce', 3000);
    ok('POPUP1-3 (3.1.335): 3000 on SF 11 (max 2850) puts the slider on the full-strength stop', sf11.idx === sf11.max, sf11);
    ok('POPUP1-3 (3.1.335): ...and the label says full strength, not a 2850 cap', /Full strength/.test(sf11.label) && sf11.label !== '2850', sf11);
    ok('POPUP1-3 (3.1.335): ...which is what the engine is told (no cap at 3000 on SF 11, a cap at 2850)', capped('stockfish-11-hce', 3000) === false && capped('stockfish-11-hce', 2850) === true);
    const rod = show('rodent-native', 2900);
    ok('POPUP1-3 (3.1.335): 2900 on Rodent (max 2800) shows full strength too', rod.idx === rod.max && /Full strength/.test(rod.label), rod);
    const atMax = show('stockfish-11-hce', 2850);
    ok('POPUP1-3 (3.1.335): exactly the ceiling is still a cap at that stop', atMax.idx === atMax.max - 1 && atMax.label === '2850', atMax);
    const mid = show('stockfish-19-nnue', 1500);
    ok('POPUP1-3 (3.1.335): an in-range cap still shows its number', mid.idx > 0 && mid.idx < mid.max - 1 && mid.label === '1500', mid);
    const sf19 = show('stockfish-19-nnue', 3000);
    ok('POPUP1-3 (3.1.335): 3000 on SF 19 (max 3190) stays a 3000 cap', sf19.idx < sf19.max && sf19.label === '3000', sf19);
})();
// ---- audit 3.1.335 POPUP2-1: an opponent-turn position inside the held line is not deferred ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('anchor ' + from); return src.slice(a, b); };
    // the REAL on_new_pos, request_puzzle_solution, release_deferred_search, puzzle_in_line, puzzle_pick, puzzle_key
    const code = [
        cut('function puzzle_db_enabled() {', '// Walk the solution from the position'),
        cut('function request_puzzle_solution(fen) {', '// The position we have a definitive database answer'),
        cut('function release_deferred_search(fen) {', '// Play the known move NOW'),
        cut('function on_new_pos(fen, startFen, moves) {', '\n// THE PAGE\'S OWN WORD'),
    ].join('\n');
    // P0 ours (e2e4), T theirs (in the line, null), O1 ours (g1f3)
    const P0 = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const T  = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const O1 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const key = f => f.split(' ').slice(0, 2).join(' ');
    const run = (script) => {
        let now = 0, seq = 0; const timers = new Map();
        const log = {warn: [], board: [], asked: []};
        const stub = function () { return undefined; };
        const base = {
            console: {log() {}, warn: (m) => log.warn.push(m), error() {}},
            Math, Date: {now: () => now}, JSON, Map, Set, Array, String, Number, Object, RegExp, Error, Promise,
            setTimeout: (f, ms) => { const id = ++seq; timers.set(id, {at: now + ms, f}); return id; },
            clearTimeout: (id) => { timers.delete(id); },
            config: {puzzle_mode: true, help_mode: true, autoplay: false, variant: 'chess', multiple_lines: 1, compute_time: 300},
            detected_prefix: 'li', PUZZLE_DB_SITES: ['li'], PUZZLE_LOOKUP_WAIT_MS: 1500,
            puzzle_solutions: new Map([[key(P0), 'e2e4'], [key(T), null], [key(O1), 'g1f3'], ['end b', null]]),
            puzzle_answered: null, puzzle_deferred: null, puzzle_defer_timer: null, puzzle_asked: null,
            puzzle_rating: null, puzzle_from_page: false, variant_switch_pending: false,
            last_eval: {fen: null}, incoming_push_key: null, session_counted_fen: null, prev_ply_count: 0,
            clicker_warmed: true, turn: 'w', premove_lines: 2,
            board: {position: (f) => log.board.push(f)},
            chrome: {runtime: {lastError: null, sendMessage: (m) => { if (m && m.puzzleLookup) log.asked.push(m.puzzleLookup.fen); }}},
            try_puzzle_capture: () => false, puzzle_misread: () => false, puzzle_move_ready: () => null,
            our_side: () => 'white', Chess: function () { return {}; },
        };
        const ctx = vm.createContext(new Proxy(base, {
            has: () => true,
            get: (t, k) => (k in t) ? t[k] : (typeof k === 'string' ? stub : undefined),
        }));
        vm.runInContext(code, ctx);
        const push = (fen) => { base.turn = fen.split(' ')[1]; vm.runInContext(`on_new_pos(${JSON.stringify(fen)}, null, '')`, ctx); };
        const advance = (to) => {
            for (;;) {
                const due = [...timers.entries()].filter(([, t]) => t.at <= to).sort((x, y) => x[1].at - y[1].at)[0];
                if (!due) break;
                timers.delete(due[0]); now = due[1].at; due[1].f();
            }
            now = to;
        };
        script(push, advance);
        return {log, last: vm.runInContext('last_eval.fen', ctx), deferred: vm.runInContext('puzzle_deferred', ctx)};
    };
    // Help Mode: P0, their move lands at 700, our next position at 1500, nothing else until 4000
    const a = run((push, advance) => { push(P0); advance(700); push(T); advance(1500); push(O1); advance(4000); });
    ok('POPUP2-1 (3.1.335): the in-line opponent position is adopted at once, no false DB timeout',
       a.log.warn.length === 0 && a.log.asked.length === 0, a.log);
    ok('POPUP2-1 (3.1.335): the panel stays on the new position -- no stale re-entry repaints the old one',
       a.last === O1 && a.log.board[a.log.board.length - 1] === O1 && a.log.board.length === 3 && a.deferred === null,
       {last: a.last, board: a.log.board});
    // their position stays on the board and is re-pushed by the 1 s poll: last_eval must follow it
    const b = run((push, advance) => { push(P0); advance(700); push(T); advance(1700); push(T); advance(2700); push(T); advance(3000); });
    ok('POPUP2-1 (3.1.335): a lingering opponent position in the line reaches last_eval', b.last === T, {last: b.last});
    // a genuine wait (position NOT in the line) is dropped when the board moves on, and a re-push keeps its watchdog
    const c = run((push, advance) => { push(P0); advance(100); push('8/8/8/8/8/8/8/K1k5 w - - 0 1'); advance(600); push(O1); advance(4000); });
    ok('POPUP2-1 (3.1.335): a deferral is dropped once the board moves on -- its watchdog never re-enters',
       c.log.warn.length === 0 && c.last === O1 && c.deferred === null, {warn: c.log.warn, last: c.last});
    const X = '8/8/8/8/8/8/8/K1k5 w - - 0 1';
    const d = run((push, advance) => { push(X); advance(1000); push(X); advance(2000); push(X); advance(2600); });
    ok('POPUP2-1 (3.1.335): a re-push of the waiting position keeps the 1.5 s watchdog instead of re-arming it',
       d.log.warn.length === 1 && d.last === X, {warn: d.log.warn.length, last: d.last});
}
{
    // POPUP3-1: the plies record_eval_history only FILLED (eval_seen false) are not moves. A panel
    // opened at ply 30 must not report 16 moves at 100% per side, nor steer Target Accuracy on them.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(psrc, n) + '\n';
    const c = vm.createContext({classify_history: () => [], our_side: () => 'white',
        classifier_wanted: () => false, humanize_target: () => 0,
        config: {eval_history: true}, last_eval: {}, tablebase_data: null,
        premove_tracker: {startFen: '', moves: ''}});
    vm.runInContext('var eval_history_game = "", eval_history = [], eval_seen = [], ply_facts = [], eval_history_side = null;'
        + 'const HUMANIZE_TARGET_MIN_MOVES = 4;'
        + fnS('accuracy_from_drop') + fnS('win_drop_label') + fnS('live_stats')
        + fnS('record_eval_history') + fnS('humanize_game_run'), c);
    // the panel opens at ply 30 and measures plies 30, 31, 32 (each move about even)
    const mv = (n) => Array.from({length: n}, () => 'e2e4').join(' ');
    for (const [ply, frac] of [[30, 0.55], [31, 0.54], [32, 0.55]]) {
        c.premove_tracker.moves = mv(ply);
        vm.runInContext(`record_eval_history(${frac})`, c);
    }
    const st = vm.runInContext('live_stats(eval_history)', c);
    const shape = vm.runInContext('({len: eval_history.length, seen: eval_seen.filter(Boolean).length})', c);
    ok('POPUP3-1 (3.1.335): the slice records 33 plies with only 3 measured', shape.len === 33 && shape.seen === 3, shape);
    ok('POPUP3-1 (3.1.335): only the measured pairs are moves (one each side), not 16 filler moves at 100%',
       st.white.moves === 1 && st.black.moves === 1, {w: st.white.moves, b: st.black.moves});
    ok('POPUP3-1 (3.1.335): the first reading is not graded against the 0.5 filler (no invented inaccuracy)',
       st.black.inaccuracy === 0 && st.black.mistake === 0 && st.black.blunder === 0
       && st.white.inaccuracy === 0 && st.white.mistake === 0 && st.white.blunder === 0, st);
    ok('POPUP3-1 (3.1.335): Target Accuracy has no run to steer on yet (below the move floor)',
       vm.runInContext('humanize_game_run()', c) === null, vm.runInContext('humanize_game_run()', c));
    // a fully measured game grades every pair, as before
    c.premove_tracker.startFen = 'x';
    for (let ply = 0; ply <= 4; ply++) { c.premove_tracker.moves = mv(ply); vm.runInContext(`record_eval_history(${ply === 3 ? 0.1 : 0.5})`, c); }
    const full = vm.runInContext('live_stats(eval_history)', c);
    ok('POPUP3-1 (3.1.335): a fully measured history still counts every move (and the blunder)',
       full.white.moves === 2 && full.black.moves === 2 && full.black.blunder === 1, full);
    // a history passed with no seen array (the session fold of an old game) is graded as before
    const plain = vm.runInContext('live_stats([0.5, 0.5, 0.1], "", null)', c);
    ok('POPUP3-1 (3.1.335): a history with no seen array grades every pair', plain.white.moves === 1 && plain.black.moves === 1, plain);
}
{
    // POPUP3-3: the 4PC lane searches only the lines it shows. effective_multipv() is the TWO-PLAYER
    // width (20 for Humanize, 2 for a style); nothing in the 4PC lane reads lines past Multi Lines.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf("set_detection_status(i18n('panel.fourpc_detected'");
    const b = psrc.indexOf("native_send('analyse', {fen4", a);
    const body = psrc.slice(a, b);
    const call = body.match(/request_remote_configure\(\{Mode: mode \|\| 'teams', MultiPV: [^}]*\}\)/);
    ok('POPUP3-3 (3.1.335): the 4PC lane configures Mode and MultiPV before its search', !!call);
    if (call) {
        const sent = (multiple_lines) => {
            let got = null;
            const c = vm.createContext({config: {engine: 'tetrarch-native', humanize: true, multiple_lines}, mode: 'teams',
                effective_multipv: () => 20, parseInt, Math,
                request_remote_configure: (o) => { got = o; return Promise.resolve(); }});
            vm.runInContext(call[0], c);
            return got && got.MultiPV;
        };
        ok('POPUP3-3 (3.1.335): Humanize on, Multi Lines 1: Tetrarch is asked for 1 line, not 20', sent(1) === 1, sent(1));
        ok('POPUP3-3 (3.1.335): Multi Lines 3 still searches the 3 lines it shows', sent(3) === 3, sent(3));
        ok('POPUP3-3 (3.1.335): a missing setting searches one line', sent(undefined) === 1, sent(undefined));
    }
}
{
    // POPUP3-4: at Multi Lines 1 the engine can still search several lines (Humanize, a playstyle,
    // Suggest a Human Error). A read taken while only pv 1 of a new depth has landed must hold the
    // last full verdict for this position, not flicker to "needs more than one line".
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnS = (n) => declSrc(psrc, n) + '\n';
    const c = vm.createContext({config: {safety_net: true, multiple_lines: 1}, last_eval: {}, turn: 'w', Math, Number});
    vm.runInContext('var net_last_full = null;' + fnS('win_percent') + fnS('line_cp_ours') + fnS('safety_net_set'), c);
    // depth N: both searched lines landed -> a full verdict
    c.last_eval = {fen: 'F', activeLines: 2, lines: [{move: 'e2e4', score: 30}, {move: 'd2d4', score: 25}]};
    const full = vm.runInContext('safety_net_set()', c);
    ok('POPUP3-4 (3.1.335): two searched lines give a full verdict at Multi Lines 1', full && full.total === 2 && !full.needMoreLines, full);
    // depth N+1: the engine rebuilt the array with pv 1 alone
    c.last_eval = {fen: 'F', activeLines: 2, lines: [{move: 'e2e4', score: 31}]};
    const mid = vm.runInContext('safety_net_set()', c);
    ok('POPUP3-4 (3.1.335): pv 1 of a new depth alone holds that verdict instead of "needs more than one line"',
       mid && !mid.needMoreLines && mid.total === 2 && mid.moves.join() === full.moves.join(), mid);
    // an engine that really searches one line still asks for more, as before
    c.net_last_full = null;
    c.last_eval = {fen: 'G', activeLines: 1, lines: [{move: 'e2e4', score: 31}]};
    const one = vm.runInContext('safety_net_set()', c);
    ok('POPUP3-4 (3.1.335): a one-line search at Multi Lines 1 still reads "needs more than one line"', one && one.needMoreLines === true, one);
    // and a cached verdict from another position is never reused
    c.last_eval = {fen: 'H', activeLines: 2, lines: [{move: 'e2e4', score: 31}]};
    c.net_last_full = {fen: 'F', set: full};
    const other = vm.runInContext('safety_net_set()', c);
    ok('POPUP3-4 (3.1.335): a verdict for another position is not held', other && other !== full && other.total === 1, other);
}
{
    // POPUP3-5: where playstyle_applies() hides the Playstyle row (a chess.js variant, a cloud, remote
    // or 4PC engine) a stored style has no effect: Fighter does not swap moves, and no style raises
    // the search to two lines.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => declSrc(psrc, name) + '\n';
    const src_MULTIPV_FLOOR_MODES = declsOf(psrc, ['MULTIPV_FLOOR_MODES', 'style_needs_lines', 'BOOK_MULTIPV', 'multipv_floor']) + '\n';
    const c = vm.createContext({});
    vm.runInContext(`var config = {}, explorer_out_of_book = false, explorer_error = null, document = {hidden: false}, last_eval = {};
        var CLOUD_ENGINES = ['cloud-chessapi'], FOURPC_ENGINES = ['tetrarch-native'];
        const CONTEMPT_CP = 30;
        function explorer_enabled() { return false; }
        function line_cp_ours(l) { return l.cp; }
        function drawing_moves(lines) { return new Set(['f6g8']); }   // the top move repeats; e7e5 does not
        ` + src_MULTIPV_FLOOR_MODES + fn('playstyle_applies') + fn('contempt_pick'), c);
    const f = (cfg, expr) => vm.runInContext(`config = ${JSON.stringify(cfg)}; ${expr}`, c);
    c.last_eval = {lines: [{move: 'f6g8', cp: 0}, {move: 'e7e5', cp: -10}]};
    const pick = (cfg) => f(cfg, "contempt_pick('f6g8')");
    ok('POPUP3-5 (3.1.335): Fighter still refuses the draw in standard chess', pick({engine: 'sf18', variant: 'chess', playstyle: 'fighter'}) === 'e7e5',
       pick({engine: 'sf18', variant: 'chess', playstyle: 'fighter'}));
    const hidden = ['kingofthehill', '3check', 'atomic'].map(v => pick({engine: 'sf18', variant: v, playstyle: 'fighter'}));
    ok('POPUP3-5 (3.1.335): in a chess.js variant, where the row is hidden, Fighter keeps the engine\'s move', hidden.every(m => m === 'f6g8'), hidden);
    ok('POPUP3-5 (3.1.335): ...and on a cloud engine too', pick({engine: 'cloud-chessapi', variant: 'chess', playstyle: 'fighter'}) === 'f6g8');
    const floors = [f({engine: 'sf18', variant: 'chess', playstyle: 'attacking'}, 'multipv_floor()'),
                    f({engine: 'sf18', variant: 'kingofthehill', playstyle: 'attacking'}, 'multipv_floor()'),
                    f({engine: 'sf18', variant: 'atomic', playstyle: 'fighter'}, 'multipv_floor()'),
                    f({engine: 'tetrarch-native', variant: 'chess', playstyle: 'fighter'}, 'multipv_floor()'),
                    f({engine: 'sf18', variant: 'kingofthehill', playstyle: 'attacking', complexity_clock: true}, 'multipv_floor()')];
    ok('POPUP3-5 (3.1.335): a style raises the floor to two lines only where it applies (the Complexity Clock still does everywhere)',
       floors.join() === '2,1,1,1,2', floors);
}
(() => {
    // POPUP3-6: two Self-test clicks inside the 6 s window must put back the ORIGINAL status line,
    // not the first run's result (which then stayed for good with no game to repaint it).
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('const SELF_TEST_MS'), b = psrc.indexOf('\n}\n', psrc.indexOf('async function run_self_test(')) + 3;
    const setIdle = (declSrc(psrc, 'set_idle_reason') + '\n') + (declSrc(psrc, 'show_detection') + '\n');
    const run = async (secondAt, native) => {
        let now = 0, timers = [], tid = 0;
        const cls = new Set();
        const el = {innerText: 'No Chess Game Detected', classList: {contains: (k) => cls.has(k), remove: (k) => cls.delete(k),
            toggle: (k, on) => { if (on) cls.add(k); else cls.delete(k); }}};
        const idle = {textContent: '', hidden: true};
        let resolveProbe = [];
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: (id) => id === 'game-detection' ? el : id === 'idle-reason' ? idle : null},
            last_eval: {}, config: {engine: native ? 'stockfish-native' : 'sf18'}, NATIVE_ENGINES: ['stockfish-native'],
            native_host_probe: () => new Promise(r => resolveProbe.push(r)), native_port_name: () => 'p',
            native_host_outdated: () => false, native_setup_hint: () => 'h', native_update_hint: () => 'h',
            feature_rows: () => [], health_state: () => ({}), i18n: (k, d) => d,
            Date: {now: () => now},
            setTimeout: (f, ms) => { timers.push({at: now + ms, f, id: ++tid}); return tid; },
            clearTimeout: (id) => { timers = timers.filter(t => t.id !== id); }});
        vm.runInContext('let idle_hold_until = 0, idle_reason_text = "";' + setIdle + psrc.slice(a, b), c);
        const advance = (to) => {
            for (;;) {
                timers.sort((x, y) => x.at - y.at);
                const t = timers[0];
                if (!t || t.at > to) break;
                timers.shift(); now = t.at; t.f();
            }
            now = to;
        };
        const flush = () => new Promise(r => setImmediate(r));
        const p1 = c.run_self_test();
        advance(secondAt);
        const p2 = c.run_self_test();
        if (native) { resolveProbe.forEach(r => r({})); resolveProbe = []; }
        await p1; await p2; await flush();
        advance(20000);
        return {text: el.innerText, red: cls.has('unsupported'), idle: idle.textContent, pending: timers.length};
    };
    return Promise.all([run(300, false), run(0, true)]).then(([twice, during]) => {
        ok('POPUP3-6 (3.1.335): two clicks 300 ms apart: the original line comes back, not the first result',
           twice.text === 'No Chess Game Detected' && !twice.red, twice);
        ok('POPUP3-6 (3.1.335): ...and the idle line is cleared once both have stood', twice.idle === '' && twice.pending === 0, twice);
        ok('POPUP3-6 (3.1.335): a click while a native probe is still running does not restore "Self-test: running..."',
           during.text === 'No Chess Game Detected' && !during.red, during);
    }).catch(e => { fails++; console.log('FAIL POPUP3-6 (3.1.335) threw: ' + (e && e.stack || e)); });
})();
// ---- POPUP4-1: a game opened mid-way is never graded from the previous game's evals ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const libPath = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const history_src = declsOf(psrc, ['record_eval_history', 'eval_seen', 'ply_facts', 'last_logged_class', 'CLASSIFY_MIN_DEPTH', 'move_classes', 'move_class_key',
        'classifier_asked', 'classifier_wanted', 'ensure_classifier', 'TB_RESULT_VALUE', 'TB_OVERRIDABLE', 'tb_held_the_result', 'classify_history']) + '\n';
    const c = vm.createContext({console: {log() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(libPath, 'utf8') + ';' + fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(`var config = {variant: 'chess', live_classify: true}, premove_tracker = {startFen: '', moves: ''},
        last_eval = {fen: '', lines: []}, turn = 'w', tablebase_data = null;
        var eval_history = [], eval_history_game = null, eval_history_side = null;
        function our_side() { return 'white'; }
        ${history_src}
        // play a game, recording every ply at depth 12 with the given white-share
        function play(uci, fracs, from) {
            const bd = new Chess(); const U = uci.split(' ');
            for (let i = 0; i <= U.length; i++) {
                if (i >= from) {
                    premove_tracker = {startFen: '', moves: U.slice(0, i).join(' ')};
                    last_eval = {fen: bd.fen(), lines: [{move: U[i] || 'a2a3', score: 0, depth: 12}]};
                    turn = bd.turn(); record_eval_history(fracs[i]);
                }
                if (i < U.length) bd.move({from: U[i].slice(0, 2), to: U[i].slice(2, 4)});
            }
        }`, c);
    // game A, winning for White from ply 4 on, watched to ply 10
    vm.runInContext(`play('e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5 d7d5 e4d5 f6d5', [0.5,0.5,0.5,0.5,0.95,0.95,0.95,0.95,0.95,0.95,0.95], 0)`, c);
    const gradedA = vm.runInContext('classify_history()', c);
    ok('POPUP4-1 (3.1.335): the first game itself is graded (control)', gradedA.filter(Boolean).length >= 5, gradedA);
    // game B, same start, first seen at ply 5 (only ply 5 evaluated)
    vm.runInContext(`play('d2d4 d7d5 c2c4 e7e6 b1c3', [0,0,0,0,0,0.55], 5)`, c);
    const gradedB = vm.runInContext('classify_history()', c);
    ok('POPUP4-1 (3.1.335): no move of game B is graded from game A\'s readings (B was only evaluated at ply 5)',
       gradedB.length === 5 && gradedB.every(x => x == null), gradedB);
    // B then keeps going: plies 5..7 evaluated for real, so its own moves after ply 5 grade again
    vm.runInContext(`play('d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5', [0,0,0,0,0,0.55,0.55,0.55], 6)`, c);
    const gradedB2 = vm.runInContext('classify_history()', c);
    ok('POPUP4-1 (3.1.335): ...while B\'s own consecutive readings still grade (6...Nf6, 7.Bg5)',
       gradedB2[4] == null && typeof gradedB2[5] === 'string' && typeof gradedB2[6] === 'string', gradedB2);
    // the two reset sites drop the per-ply facts together with the history
    ok('POPUP4-1 (3.1.335): a start-position change clears eval_seen and ply_facts with the history',
       /eval_history_game = startFen; eval_history = \[\]; eval_seen = \[\]; ply_facts = \[\];/.test(psrc));
    const ng = psrc.slice(psrc.indexOf('session_note_game(eval_history, eval_history_game, eval_history_side);'));
    ok('POPUP4-1 (3.1.335): the new-game branch clears eval_seen and ply_facts with the history',
       /^[^]*?eval_history = \[\]; eval_seen = \[\]; ply_facts = \[\];/.test(ng.slice(0, 600)));
}
// ---- POPUP4-2: a tablebase verdict that lands after the reference reading still regrades the move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const libPath = fs.existsSync(ROOT + '/lib/chess.js') ? ROOT + '/lib/chess.js' : ROOT + '/../tree/lib/chess.js';
    const history_src = declsOf(psrc, ['record_eval_history', 'eval_seen', 'ply_facts', 'last_logged_class', 'CLASSIFY_MIN_DEPTH', 'move_classes', 'move_class_key',
        'classifier_asked', 'classifier_wanted', 'ensure_classifier', 'TB_RESULT_VALUE', 'TB_OVERRIDABLE', 'tb_held_the_result', 'classify_history']) + '\n';
    const c = vm.createContext({console: {log() {}}}); c.self = c;
    vm.runInContext(fs.readFileSync(libPath, 'utf8') + ';' + fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(`var config = {variant: 'chess', live_classify: true}, premove_tracker = {startFen: '', moves: ''},
        last_eval = {fen: '', lines: []}, turn = 'w', tablebase_data = null;
        var eval_history = [], eval_history_game = null, eval_history_side = null;
        function our_side() { return 'white'; }
        ${history_src}
        const F0 = '8/8/8/8/8/2k5/8/K6Q w - - 0 1', BD = new Chess('chess', F0); BD.move({from: 'h1', to: 'h8'}); const F1 = BD.fen();
        function rec(moves, fen, frac, mv) {
            premove_tracker = {startFen: F0, moves}; turn = fen.split(' ')[1];
            last_eval = {fen, lines: [{move: mv, score: 0, depth: 12}]}; record_eval_history(frac);
        }
        tablebase_data = {fen: F0, category: 'win'};
        rec('', F0, 0.95, 'h1h8');
        tablebase_data = null;
        rec('h1h8', F1, 0.2, 'c3d4');   // the reference reading lands before the tablebase answer`, c);
    const before = vm.runInContext('classify_history()[0]', c);
    ok('POPUP4-2 (3.1.335): without a tablebase answer the engine\'s number grades the move (control)',
       ['blunder', 'miss', 'mistake'].includes(before), before);
    vm.runInContext(`tablebase_data = {fen: F1, category: 'loss'}; rec('h1h8', F1, 0.2, 'c3d4'); rec('h1h8', F1, 0.2, 'c3d4');`, c);
    const after = vm.runInContext('classify_history()[0]', c);
    ok('POPUP4-2 (3.1.335): the late tablebase verdict (win held) regrades the move on screen as best',
       after === 'best', after);
    // a mate first seen on a later frame of the same position also invalidates the memo
    const k1 = vm.runInContext(`classify_history(); move_class_key`, c);
    vm.runInContext(`premove_tracker = {startFen: F0, moves: 'h1h8'}; last_eval = {fen: F1, lines: [{move: 'c3d4', mate: -5, depth: 30}]}; record_eval_history(0.0); classify_history();`, c);
    ok('POPUP4-2 (3.1.335): a mate reaching the last ply\'s first line changes the memo key', vm.runInContext('move_class_key', c) !== k1);
}
// ---- POPUP4-3: Second Opinion's "almost never the engine's" is judged against the engine's current move ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('const SECOND_OPINION_LOW'), b = psrc.indexOf('const HUMAN_ERROR_MIN_DEPTH');
    const c = vm.createContext({});
    vm.runInContext(`var config = {second_opinion: true, variant: 'chess'}, last_eval = {fen: 'F', lines: []};
        function safety_human_choices() { return Promise.resolve([{uci: 'g1f3', prob: 0.45}, {uci: 'e2e4', prob: 0.30}]); }
        function update_best_move() {} function draw_moves() {} function notate(f, u) { return u; } function threat_human_elo() { return 1500; }
        ${psrc.slice(a, b)}`, c);
    return (async () => {
        // the ask latches on the depth-1 best (a2a3); the search then settles on g1f3, the net's own pick
        vm.runInContext(`last_eval.lines = [{move: 'a2a3'}]; last_eval.bestmove = 'a2a3'; request_second_opinion('F', 'a2a3');
            last_eval.lines = [{move: 'g1f3'}]; last_eval.bestmove = 'g1f3'; request_second_opinion('F', 'g1f3');`, c);
        await new Promise(r => setTimeout(r, 20));
        const settled = vm.runInContext('second_opinion_label()', c);
        ok('POPUP4-3 (3.1.335): once the engine settles on the net\'s own pick, no "almost never the engine\'s"',
           settled === 'A 1500 plays g1f3 (45%)', settled);
        // the reverse: the engine moves to a move the net rarely plays, after the ask
        vm.runInContext(`last_eval.lines = [{move: 'h2h4'}]; last_eval.bestmove = 'h2h4';`, c);
        const off = vm.runInContext('second_opinion_label()', c);
        ok('POPUP4-3 (3.1.335): ...and an engine move the net rarely plays gets the warning although it came after the ask',
           /almost never the engine's/.test(off), off);
        // control: a near-equal second choice is not a disagreement
        vm.runInContext(`last_eval.lines = [{move: 'e2e4'}]; last_eval.bestmove = 'e2e4';`, c);
        const near = vm.runInContext('second_opinion_label()', c);
        ok('POPUP4-3 (3.1.335): an engine move the net plays 30% of the time is no disagreement', near === 'A 1500 plays g1f3 (45%)', near);
    })().catch(e => { fails++; console.log('FAIL POPUP4-3 threw ' + e.message); });
})();
// ---- POPUP4-4: the engine-advice bench never runs beside a live search ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const advice_src = declsOf(psrc, ['record_advice_nps', 'maybe_advise_engine']) + '\n';
    const c = vm.createContext({console: {log() {}}, navigator: {hardwareConcurrency: 4}});
    vm.runInContext(`var config = {engine: 'stockfish-19-nnue'}, advice_nps = [], benched = 0, shown = null, stored = {};
        // the live state mid-search: is_calculating already flipped false by the depth-1 paint, the go still unanswered
        var is_calculating = false, search_active = true;
        const ENGINE_ADVICE_SAMPLES = 4, ENGINE_ADVICE_CORES = 4, ENGINE_ADVICE_DEPTH = 12;
        const BIG_NET_WASM = ['stockfish-19-nnue', 'stockfish-18-nnue'], SMALL_NET_WASM = 'stockfish-19-small-nnue';
        var MephistoConfig = {get: (k) => stored[k], set: (k, v) => { stored[k] = v; }};
        function installed_native_sf() { return null; }
        function engine_advice({engine, currentNps, candidateNps}) { return candidateNps && candidateNps > currentNps * 1.5 ? {engine: SMALL_NET_WASM, currentNps, candidateNps} : null; }
        function bench_engine() { benched++; return Promise.resolve(900000); }
        function show_engine_advice(x) { shown = x; }
        ${advice_src}`, c);
    return (async () => {
        for (let i = 0; i < 6; i++) vm.runInContext('record_advice_nps(400000)', c);
        await new Promise(r => setTimeout(r, 5));
        ok('POPUP4-4 (3.1.335): no bench while a search is in progress (search_active), whatever is_calculating says',
           vm.runInContext('benched', c) === 0 && vm.runInContext('stored.engine_advised', c) === undefined,
           [vm.runInContext('benched', c), vm.runInContext('stored.engine_advised', c)]);
        ok('POPUP4-4 (3.1.335): ...the samples are kept, and do not grow while the search runs on',
           vm.runInContext('Array.isArray(advice_nps) && advice_nps.length', c) === 4, vm.runInContext('advice_nps', c));
        // the bestmove that ends the search: the panel is idle, the retry runs the bench
        vm.runInContext('search_active = false; maybe_advise_engine();', c);
        await new Promise(r => setTimeout(r, 5));
        ok('POPUP4-4 (3.1.335): once idle the bench runs once and the advice is shown',
           vm.runInContext('benched', c) === 1 && vm.runInContext('shown && shown.candidateNps', c) === 900000);
        // the WASM bestmove branch is where that retry comes from
        const bm = psrc.slice(psrc.indexOf("} else if (message.startsWith('bestmove')) {\n        search_active = false;"));
        ok('POPUP4-4 (3.1.335): the bestmove branch retries a deferred bench once the panel is idle',
           /refresh_human_error\(true\);[^]{0,900}?maybe_advise_engine\(\)/.test(bm.slice(0, 1400)));
    })().catch(e => { fails++; console.log('FAIL POPUP4-4 threw ' + e.message); });
})();
// ---- POPUP4-5: session totals add up across panels open at once ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const block = pj.slice(pj.indexOf('const SESSION_KEY'), pj.indexOf('const END_GAME_STREAK'));
    const STORE = {};   // one chrome.storage.local, kept live in every panel's cache
    const panel = (path, acc) => {
        const c = {console, Date, JSON, Number, Array, Math, STORE};
        c.self = c; vm.createContext(c);
        vm.runInContext('var config = {session_stats: true};\nfunction our_side() { return "white"; }\n'
            + `var STATS = {white: {accuracy: ${acc}}, black: {accuracy: 10}};\n`
            + 'function live_stats(h) { return (h && h.length) ? STATS : {white: {accuracy: null}, black: {accuracy: null}}; }\n'
            + 'var MephistoConfig = {get: (k) => (k in STORE) ? STORE[k] : null, set: (k, v) => { STORE[k] = v; }};\n'
            + `var eval_history = [0.5, 0.5]; var eval_history_game = "start"; var location = {host: "lichess.org", pathname: "${path}"};\n`
            + block + '\nsession_restore();', c);
        return c;
    };
    const day = vm.runInContext('session_day()', panel('/x', 0));
    STORE.session_totals = JSON.stringify({day, games: 0, moves: 10, think_ms: 10000, acc: [], cur: null});
    const A = panel('/GameAaaa', 80), B = panel('/GameBbbb', 60);   // both boot on today's 10 moves
    for (let i = 0; i < 5; i++) { A.session_note_move(1000); B.session_note_move(1000); }
    const st = JSON.parse(STORE.session_totals);
    ok('POPUP4-5 (3.1.335): two panels playing at once add up (10 + 5 + 5 moves stored)', st.moves === 20, st.moves);
    ok('POPUP4-5 (3.1.335): ...and neither tab folds the other\'s game on every move (two games, not ten)',
       /games 2 · moves 20/.test(A.session_stats_label()), A.session_stats_label());
    // a panel booted early and left alone does not wipe what the others did since
    const C = panel('/GameCccc', 70);
    for (let i = 0; i < 3; i++) A.session_note_move(1000);
    C.session_note_move(1000);
    ok('POPUP4-5 (3.1.335): a panel restored long ago writes on top of the moves made since, not over them',
       JSON.parse(STORE.session_totals).moves === 24, JSON.parse(STORE.session_totals).moves);
    ok('POPUP4-5 (3.1.335): ...and each game in progress keeps its own accuracy in the average',
       /games 3 · moves 24 · 1\.0s avg · 70% accuracy/.test(C.session_stats_label()), C.session_stats_label());
    // a game ending in one tab is counted once, and drops only that tab's game
    B.session_note_game([0.5, 0.5], 'start');
    ok('POPUP4-5 (3.1.335): a finished game in one tab leaves the other tabs\' games open',
       /games 3 · moves 24/.test(A.session_stats_label()) && JSON.parse(STORE.session_totals).games === 1,
       [A.session_stats_label(), STORE.session_totals]);
}
// ---- audit 3.1.335 POPUPHTML-1: a language change keeps the best-move readout instead of the 'not detected' hint ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const fn = (head) => { try { return declSrc(src, headName(head)) + '\n'; } catch (e) { return ''; } };
    const code = ['function apply_language() {', 'function update_best_move(line1) {', 'function update_best_move_suffix() {'].map(fn).join('\n')
        + declSrc(src, 'readout_text') + '\n';
    const mk = () => {
        // the markup as shipped: #chess_line_1 carries data-i18n-html="panel.not_detected_hint"
        const line = {dataset: {i18nHtml: 'panel.not_detected_hint'}, innerHTML: en['panel.not_detected_hint']};
        const root = {getElementById: (id) => id === 'chess_line_1' ? line : null,
                      querySelectorAll: (s) => s === '[data-i18n-html]' ? [line] : []};
        const c = vm.createContext({navigator: {platform: 'MacIntel'}, PANEL_ROOT: root, readout_extras: () => '',
            sync_elo_slider() {}, annotate_hotkey_labels() {}, repaint_turn_switch() {}, update_snap_follow_button() {}, set_turn_switch() {}, repaint_setup_fen_msg() {},
            paint_idle_detection() {}, show_maia2_oppo_source() {}, update_evaluation() {}, last_eval_string: null});   // the status line has its own check (audit 3.1.337 POPUPHTML-1)
        c.self = c;
        vm.runInContext(isrc, c);
        c.MephistoI18n.setFallback(en); c.MephistoI18n.setStrings('de', de);
        vm.runInContext('let last_best_move_line = null;\n' + code, c);
        return {c, line};
    };
    const shown = 'Best move: <b>Nf3</b> +0.45 d24';
    {
        const {c, line} = mk();
        c.update_best_move(shown);
        c.apply_language();
        ok('POPUPHTML-1 (3.1.335): a language change after a finished search keeps the move and score in the readout',
           line.innerHTML === shown, line.innerHTML);
    }
    {
        const {c, line} = mk();
        c.apply_language();
        ok('POPUPHTML-1 (3.1.335): ...and before any move the hint is still translated',
           line.innerHTML === de['panel.not_detected_hint'], line.innerHTML);
    }
    // a reopened panel has fresh markup showing the hint; the module (a content script) survives the
    // reopen, so the readout cache must be dropped there or a language change paints the OLD panel's move
    const ip = fn('async function initPanel(root, tabId) {');
    ok('POPUPHTML-1 (3.1.335): ...a reopened panel forgets the previous panel\'s readout before it can be repainted',
       /\blast_best_move_line = null;/.test(ip.slice(0, ip.indexOf('await MephistoConfig.init();'))));
}
// ---- audit 3.1.335 POPUPHTML-2: a translation pass leaves the turn caption and the follow button on the live state ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const fn = (head) => { try { return declSrc(src, headName(head)) + '\n'; } catch (e) { return ''; } };
    const code = ['function apply_language() {', 'function set_turn_switch(turn) {', 'function repaint_turn_switch() {',
                  'function update_snap_follow_button() {'].map(fn).join('\n');
    // the post-locale-load block of initPanel, run as-is
    const t0 = src.indexOf('load_language(wantLang).then(() => {'), t1 = src.indexOf('\n        });', t0);
    const thenBody = t0 < 0 || t1 < 0 ? '' : src.slice(src.indexOf('{', t0) + 1, t1);
    // each element's data-i18n as the markup ships it (null = code owns the text)
    const key = (id) => { const tag = (html.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`)) || [''])[0]; return (/\bdata-i18n="([^"]+)"/.exec(tag) || [])[1] || null; };
    const mk = () => {
        const textNode = (t) => ({nodeType: 3, textContent: t});
        const el = (id, text) => {
            const n = {id, dataset: key(id) ? {i18n: key(id)} : {}, childNodes: [textNode(text)], firstElementChild: null, hidden: false,
                       classList: {s: new Set(), toggle(c, on) { on ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); }}};
            Object.defineProperty(n, 'textContent', {get() { return n.childNodes.map(x => x.textContent).join(''); }, set(v) { n.childNodes = [textNode(v)]; }});
            return n;
        };
        const side = el('qs_turn_side', 'White to move'), follow = el('snap_follow', 'Follow screen');
        const sw = el('qs_turn_switch', ''); sw.querySelector = () => ({innerHTML: ''});
        const byId = {qs_turn_side: side, snap_follow: follow, qs_turn_switch: sw};
        const root = {getElementById: (id) => byId[id] || null,
                      querySelectorAll: (s) => s === '[data-i18n]' ? [side, follow].filter(n => n.dataset.i18n) : []};
        const c = vm.createContext({navigator: {platform: 'MacIntel'}, PANEL_ROOT: root, PANEL_TIP_HOST: root,
            sync_elo_slider() {}, annotate_hotkey_labels() {}, update_best_move_suffix() {}, update_best_move() {}, init_tooltips() {}, update_evaluation() {}, last_eval_string: null,
            paint_idle_detection() {}, show_maia2_oppo_source() {},   // the status line has its own check (audit 3.1.337 POPUPHTML-1)
            repaint_setup_fen_msg() {}, snap_crop: {x: 1}, snap_following: () => true});
        c.self = c;
        vm.runInContext(isrc, c);
        c.i18n = (k, d) => c.MephistoI18n.t(k, d);
        vm.runInContext(code + '\nfunction __then() {' + thenBody + '\n}', c);
        return {c, side, follow};
    };
    const load = (c) => { c.MephistoI18n.setFallback(en); c.MephistoI18n.setStrings('de', de); };
    {   // language change while a held position has Black to move, and the screen is being followed
        const {c, side, follow} = mk(); load(c);
        c.set_turn_switch('b'); c.update_snap_follow_button();
        c.apply_language();
        ok('POPUPHTML-2 (3.1.335): a language change keeps "Black to move" on the turn caption',
           side.textContent === de['panel.black_to_move'], side.textContent);
        ok('POPUPHTML-2 (3.1.335): ...and "Stop following" on the follow button while following',
           follow.textContent === de['panel.stop_following'], follow.textContent);
    }
    {   // a rebuilt panel: restore_setup_state paints in English, the German table lands afterwards
        const {c, side, follow} = mk();
        c.set_turn_switch('b'); c.update_snap_follow_button();
        load(c);
        ok('POPUPHTML-2 (3.1.335): the post-load pass of initPanel exists', thenBody.includes('apply_language();'));
        c.__then();
        ok('POPUPHTML-2 (3.1.335): ...and it shows Black to move in the loaded language, not White',
           side.textContent === de['panel.black_to_move'], side.textContent);
        ok('POPUPHTML-2 (3.1.335): ...and the follow button reads Stop following in it',
           follow.textContent === de['panel.stop_following'], follow.textContent);
    }
    {   // White to move still translates
        const {c, side} = mk();
        c.set_turn_switch('w'); load(c); c.__then();
        ok('POPUPHTML-2 (3.1.335): White to move is translated by the same pass', side.textContent === de['panel.white_to_move'], side.textContent);
    }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const cj = fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8');
    const fnOf = (src, head) => declSrc(src, headName(head)) + '\n';
    const els = {rv_move_detail: {innerHTML: ''}, rv_lines: {innerHTML: ''}};
    const c = vm.createContext({String, Math, parseInt, $: (id) => els[id] || null});
    vm.runInContext(fnOf(cj, 'function plyMove(fen, i) {') + 'const Core = {plyMove};'
        + 'const esc = (s) => String(s); const tr = (k, d) => d; const shownLabel = (k) => k; const scoreText = String;'
        + 'const pvToSan = () => []; const uciToSan = (f, u) => u; const drawArrows = () => {}; const renderEvalBar = () => {};'
        + 'var report = null, retry = null;'
        + fnOf(rj, 'function moveLabel(m) {') + fnOf(rj, 'function renderRetry() {'), c);
    const label = (fen, m) => {
        vm.runInContext('report = ' + JSON.stringify({opts: {multipv: 1}, positions: [{fen, lines: []}, {fen, lines: []}]}) + ';'
            + 'retry = ' + JSON.stringify({ply: m.ply, fen, m, attempt: {san: 'Nc3', uci: 'b1c3', pending: true}}) + '; renderRetry();', c);
        return (/<b>([^<]*)<\/b>/.exec(els.rv_move_detail.innerHTML) || [])[1];
    };
    const at30 = label('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 2 30', {ply: 0, color: 'w', san: 'Nf3', uci: 'g1f3'});
    ok('REVIEW1-3 (3.1.335): a game set up at move 30 numbers the attempt 30., as the prompt does', at30 === '30. Nc3', at30);
    const bFirst = label('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', {ply: 1, color: 'w', san: 'd4', uci: 'd2d4'});
    ok('REVIEW1-3 (3.1.335): in a Black-first game White\'s reply is move 2', bFirst === '2. Nc3', bFirst);
    const std = label('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', {ply: 3, color: 'b', san: 'Nf6', uci: 'g8f6'});
    ok('REVIEW1-3 (3.1.335): a game from the start still reads 2... on ply 3', std === '2... Nc3', std);
})();
// ---- THINK DRIFT: the cursor drifts on a long think as the recorded hand did, and the next click starts where it stopped ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const plan = ['THINK_DRIFT', 'DRIFT_MIN_THINK_MS', 'DRIFT_SQ_MED', 'DRIFT_SPEED_SQ_S', 'DRIFT_REST_MS', 'DRIFT_LEG_MS', 'planThinkDrift'].map(n => declSrc(cs, n)).join('\n') + '\n';
    const mk = (src) => new Function(src + 'return planThinkDrift;')();
    const planThinkDrift = mk(plan), planOff = mk(plan.replace('const THINK_DRIFT = true;', 'const THINK_DRIFT = false;'));
    let s = 12345;
    const rnd = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    let short = 0;
    for (let i = 0; i < 2000; i++) if (planThinkDrift(100 + i % 590, rnd)) short++;
    ok('THINK DRIFT: a think under 700 ms never drifts (the hand: 1 of 61)', short === 0, short);
    const plans = [];
    for (let i = 0; i < 20000; i++) plans.push(planThinkDrift(2500, rnd));
    const on = plans.filter(Boolean);
    const share = on.length / plans.length;
    const lens = on.map(p => p.legs.reduce((a, l) => a + Math.hypot(l.dx, l.dy), 0)).sort((a, b) => a - b);
    const med = lens[lens.length >> 1];
    ok('THINK DRIFT: a long think drifts about two times in three (the hand: 8 of 12 at 700 ms+)', Math.abs(share - 0.67) < 0.015, share);
    ok('THINK DRIFT: the path\'s median is ~2.27 squares (136 px on the recording\'s 60 px squares)', Math.abs(med - 2.27) < 0.08, med);
    const fits = on.every(p => p.startMs >= 300 && p.startMs + p.legs.reduce((a, l) => a + l.ms, 0) <= 2500 - 300 + p.legs.length
                               && p.legs.every(l => l.ms <= 601) && p.legs.length >= 1);
    ok('THINK DRIFT: every run sits between the two 300 ms rests, in legs of at most 600 ms', fits);
    let tight = 0;
    for (let i = 0; i < 2000; i++) { const p = planThinkDrift(760, rnd); if (p && (p.startMs < 300 || p.startMs + p.legs.reduce((a, l) => a + l.ms, 0) > 460 + p.legs.length)) tight++; }
    ok('THINK DRIFT: on a think just over the threshold the run shrinks to fit, never runs into the approach', tight === 0, tight);
    let offAny = 0;
    for (let i = 0; i < 500; i++) if (planOff(3000, rnd)) offAny++;
    ok('THINK DRIFT: THINK_DRIFT false draws no drift at all', offAny === 0, offAny);
    ok('THINK DRIFT: only a think the panel drew arms it, and a think that ends early cancels it',
       /const cancelDrift = think != null \? armThinkDrift\(ms, boardBounds\)/.test(cs)
       && (cs.match(/return cancelDrift\(\);/g) || []).length === 2);
    ok('THINK DRIFT: never on the python backend or in a hidden tab, and only with Humanize on',
       /if \(!config\.humanize \|\| useBackend\(\) \|\| document\.hidden/.test(cs));
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    ok('THINK DRIFT: the panel relays a hover to the worker, CDP only',
       /\} else if \(response\.hover\) \{\s*(\/\/[^\n]*\n\s*)*if \(response\.backend\) return;/.test(pj) && /cdpHover: true, tabId: id/.test(pj));

    // the real worker path against a fake debugger, as BACKGROUND2-1 runs it
    const b = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const region = b.slice(b.indexOf('const attached = new Set();'), b.indexOf('chrome.debugger.onDetach?.addListener'))
        .replace('CDP_MOVE_ACK_MS = 1000', 'CDP_MOVE_ACK_MS = 60')
        .replace('CDP_CLICK_GRACE_MS = 3000', 'CDP_CLICK_GRACE_MS = 60000')
        .replace('ATTACH_SETTLE_MS = 450', 'ATTACH_SETTLE_MS = 0');
    ok('THINK DRIFT: a click and a drag stop a running drift before they read the cursor',
       /await stopHover\(tabId\);   \/\/ a think-time drift ends/.test(region) && /await stopHover\(tabId\);   \/\/ as in cdpClick/.test(region));
    ok('THINK DRIFT: the worker harness can see where each path starts', region.includes('async function cdpMove(target, fromX, fromY, x, y, travelMs, held = false, expired = () => false) {'));
    const quiet = (f, ms) => { const t = setTimeout(f, ms); t.unref && t.unref(); return t; };
    const sent = [];
    const chromeStub = {runtime: {lastError: null}, debugger: {
        attach: (t, v, cb) => cb(),
        sendCommand: (t, m, p, cb) => { sent.push({type: p.type, x: p.x, y: p.y, at: Date.now()}); setTimeout(cb, 0); }}};
    // every path's start point, and how many events were out when it was planned
    const MOVE_HEAD = 'async function cdpMove(target, fromX, fromY, x, y, travelMs, held = false, expired = () => false) {';
    const paths = [];
    const api = new Function('chrome', 'setTimeout', 'clearTimeout', 'paths', 'sentSoFar',
        'let cdpPending = 0, cdpHung = 0, cdpCalls = 0, cdpTotalMs = 0, cdpWorstMs = 0;'
        + 'const CDP_HUNG_MS = 1e9;' + region.replace(MOVE_HEAD, MOVE_HEAD + ' paths.push({fromX, fromY, x, y, at: sentSoFar()});')
        + 'return {cdpClick, cdpHover, lastPos};')(chromeStub, quiet, clearTimeout, paths, () => sent.length);
    const keep = setInterval(() => {}, 1000);
    const rect = {x: 300, y: 300, w: 400, h: 400};
    try {
        ok('THINK DRIFT: no drift on a tab with no click yet (no known cursor, no attach of its own)',
           await api.cdpHover(9, [{dx: 50, dy: 0, ms: 100}], rect) === false && sent.length === 0, sent.length);
        await api.cdpClick(9, 400, 600, 200);
        sent.length = 0;
        const done = await api.cdpHover(9, [{dx: 100, dy: 0, ms: 200}, {dx: 0, dy: -5000, ms: 200}], rect);
        const mv = sent.filter(e => e.type === 'mouseMoved'), last = mv[mv.length - 1];
        ok('THINK DRIFT: a drift draws its legs as hovers, no button', done === true && mv.length >= 4 && sent.every(e => e.type === 'mouseMoved'), sent.length);
        ok('THINK DRIFT: ...kept inside the board: a leg aimed far off ends on the board\'s edge',
           last && Math.hypot(last.x - 500, last.y - 300) < 4, last);
        const end = api.lastPos.get(9);
        ok('THINK DRIFT: ...and the cursor is remembered where the drift left it', end && Math.hypot(end.x - last.x, end.y - last.y) < 0.01, end);
        // a click that arrives mid-drift: the drift stops, the click starts from where it stopped and presses
        sent.length = 0;
        const hov = api.cdpHover(9, [{dx: -150, dy: 150, ms: 1500}], rect);
        await new Promise(r => setTimeout(r, 500));
        await api.cdpClick(9, 650, 650, 200);
        const stopped = await hov;
        const press = sent.findIndex(e => e.type === 'mousePressed');
        // The click's path must start where the drift's last hover put the cursor. Read off the path's
        // own start point, not the gap between two sent events: the old gap check (< 40 px from the
        // last hover before the click) flaked under load, where the worker prices a step by its
        // measured round trip and a 200 ms path shrinks to ~3 steps whose first point lands 60-110 px
        // out, and it PASSED with the cursor read before the drift stopped (the drift's one late hover
        // sits next to the last one). This check fails that planted bug at every load tried.
        const clickPath = paths.find(q => q.x === 650 && q.y === 650);
        const lastHover = clickPath && sent.slice(0, clickPath.at).filter(e => e.type === 'mouseMoved').pop();
        ok('THINK DRIFT: a click mid-drift stops the drift (it reports stopped) and still presses and releases',
           stopped === false && press >= 0 && sent.filter(e => e.type === 'mouseReleased').length === 1, {stopped, press});
        ok('THINK DRIFT: ...and its path begins where the drift stopped, not where the last click was',
           clickPath && lastHover && Math.hypot(clickPath.fromX - lastHover.x, clickPath.fromY - lastHover.y) < 0.01
           && Math.hypot(lastHover.x - 500, lastHover.y - 300) > 5, {clickPath, lastHover});
        ok('THINK DRIFT: ...with no drift hover sent after the press', sent.slice(press).every(e => e.type !== 'mouseMoved'));
    } catch (e) { fails++; console.log('FAIL THINK DRIFT: the worker harness threw ' + (e && e.stack || e)); }
    finally { clearInterval(keep); }
})();
// ---- ULTRABULLET SPREAD: its own measured log-sd (0.6), no longer bullet's 0.9 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (a, b) => { const i = psrc.indexOf(a); return psrc.slice(i, psrc.indexOf(b, i)); };
    const t = vm.createContext({});
    vm.runInContext(sl('const HZ_TCS', '// The multiplier on one class') + sl('// ==== HUMANIZE THINK ====', '// ==== END HUMANIZE THINK ===='), t);
    // the residual spread of one cell, seeded: ultrabullet and bullet at the same inputs (a full clock, middlegame, normal kind)
    const spread = (tc, est) => vm.runInContext(`(() => { let a = 11; const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; };
        const L = []; for (let i = 0; i < 6000; i++) L.push(Math.log(hz_think_ms('${tc}', 'm', 0.6, ${est}, 'normal', rnd)));
        const m = L.reduce((x, y) => x + y, 0) / L.length; return Math.sqrt(L.reduce((x, y) => x + (y - m) ** 2, 0) / L.length); })()`, t);
    const ub = spread('ultrabullet', 15), bu = spread('bullet', 60);
    // the kind factors' own log variance (0.234) is taken out of the total, so a 0.6 total leaves ~0.36 in the residual, 0.9 leaves ~0.76
    ok('ULTRABULLET SPREAD: a cell\'s draw spreads ~0.36 in log space (total 0.6 less the kind factors), bullet\'s ~0.76',
       Math.abs(ub - 0.355) < 0.03 && Math.abs(bu - 0.759) < 0.04, {ub, bu});
    ok('ULTRABULLET SPREAD: ...set to the measured 0.6 while its mean table still borrows bullet\'s',
       /const HZ_THINK_SD = \{ultrabullet: 0\.6, bullet: 0\.9, blitz: 1\.04,/.test(psrc) && /const key = tc === 'ultrabullet' \? 'bullet' : tc;/.test(psrc));
}
// ---- audit 3.1.337 POPUP1-1: closing the panel silences the keep-alive tone, and page clicks do not re-arm it ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => { try { return declSrc(src, headName(head)) + '\n'; } catch (e) { return ''; } };
    const g0 = src.indexOf('const on_gesture = () =>'), gesture = g0 < 0 ? '' : src.slice(g0, src.indexOf('\n', g0));
    const s0 = src.indexOf('    suspend: () => {'), s1 = src.indexOf('\n    },\n', s0);
    const suspendBody = s0 < 0 || s1 < 0 ? '' : src.slice(src.indexOf('{', s0) + 1, s1);
    ok('POPUP1-1 (3.1.337): the keep-alive code, the gesture handler and suspend() are all found',
        fn('function keep_alive_wanted() {') && fn('function keep_alive(') && gesture && suspendBody);
    const mk = () => {
        const made = [];
        class FakeCtx {
            constructor() { this.state = 'running'; made.push(this); }
            createOscillator() { return {connect: (x) => x, start() {}}; }
            createGain() { return {gain: {value: 0}, connect: (x) => x}; }
            get destination() { return {}; }
            resume() { this.state = 'running'; return Promise.resolve(); }
            suspend() { this.state = 'suspended'; return Promise.resolve(); }
        }
        const c = vm.createContext({window: {AudioContext: FakeCtx}, clearInterval() {}, clearTimeout() {}, setTimeout() {}});
        vm.runInContext(`var PANEL_BOOTED = true, config = {autoplay: true, background_play: true}, keep_alive_ctx = null,
            user_has_gestured = false, fen_poll_timer = null, panel_rebuild_pending = false, puzzle_move_timer = null,
            puzzle_retry_timer = null, puzzle_last_sent = null, user_arrows = [], ua_last_sent = '', engine_hint_arrows = [],
            setup_fen = null, snap_crop = null, setup_view = null, turn_override = null, turn_detected_prev = null, turn_detected_board = null, snap_gen = 0;
            ${fn('function keep_alive_wanted() {')}
            ${fn('function keep_alive(')}
            ${gesture.replace('const on_gesture', 'var on_gesture')}
            function suspend() {${suspendBody}\n}`, c);
        return {c, made};
    };
    {   // clicked while open (tone running), then closed with X, then clicked on the board again
        const {c, made} = mk();
        c.on_gesture();
        ok('POPUP1-1 (3.1.337): with Autoplay + Background Play on, a click in the open panel starts the tone',
            made.length === 1 && made[0].state === 'running', made.map(x => x.state));
        c.suspend();
        ok('POPUP1-1 (3.1.337): ...closing the panel suspends it, so the tab stops counting as audible',
            made[0].state === 'suspended', made[0].state);
        c.on_gesture();
        vm.runInContext('keep_alive(keep_alive_wanted());', c);   // the visibilitychange listener's call
        ok('POPUP1-1 (3.1.337): ...and a later click, key or tab switch on the page does not resume it',
            made.length === 1 && made[0].state === 'suspended', made.map(x => x.state));
    }
    {   // opened and closed without a click, then the board is clicked
        const {c, made} = mk();
        c.suspend();
        c.on_gesture();
        ok('POPUP1-1 (3.1.337): a click after a panel closed untouched creates no tone',
            made.length === 0, made.length);
        vm.runInContext('PANEL_BOOTED = true;', c);
        c.on_gesture();
        ok('POPUP1-1 (3.1.337): ...and a reopened panel still arms it on the next click',
            made.length === 1 && made[0].state === 'running', made.map(x => x.state));
    }
})();
// ---- audit 3.1.337 POPUP1-2: a push that is not adopted leaves no key for the next push-less on_new_pos ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // the real push handler, from the turn save to the end of its adopt block
    const a = src.indexOf('const turn_before = turn;'), b = src.indexOf('\n        } else if (response.pullConfig) {', a);
    const body = a < 0 || b < 0 ? '' : src.slice(a, b);
    // the real consume at the top of on_new_pos
    const n0 = src.indexOf('const pushKeyForThisPosition = incoming_push_key;'), n1 = src.indexOf('incoming_push_key = null;', n0);
    ok('POPUP1-2 (3.1.337): the push handler and on_new_pos\'s key consume are found', body && n0 > 0 && n1 > n0 && n1 - n0 < 80);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const AFTER = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const c = vm.createContext({console: {log() {}, warn() {}}, Date});
    vm.runInContext(`var turn = 'w', incoming_push_key = null, adopted = [], parsed_fen = {},
        config = {autoplay: true}, last_eval = {fen: ${JSON.stringify(START)}}, puzzle_last_sent = null,
        turn_override = null, turn_detected_prev = 'w', turn_detected_board = null, opp_spend = null, opp_clock_mark = null, last_clocks = null,
        opp_turn_at = 0, our_turn_at = 0, instant_reply_fen = null;
        var board = {position() {}};
        function parse_position_from_response(dom) { return {fen: parsed_fen[dom], startFen: null, moves: ''}; }
        function bgTrace() {} function cross_check_position() {} function set_idle_reason() {} function illegal_scrape_reason() { return ''; }
        function is_legal_position(f) { return f !== 'ILLEGAL'; } function flip_fen_turn(f) { return f; } function update_turn_badge() {}
        function our_side() { return 'white'; } function premove_instant_reply() { return null; }
        function on_new_pos(fen) { const pushKeyForThisPosition = incoming_push_key; incoming_push_key = null;
            adopted.push([fen, pushKeyForThisPosition]); last_eval = {fen}; }
        function handle(response) {${body}\n}
        parsed_fen = {S: ${JSON.stringify(START)}, A: ${JSON.stringify(AFTER)}, E: '', I: 'ILLEGAL'};`, c);
    const reanalyse = (fen) => { vm.runInContext(`on_new_pos(${JSON.stringify(fen)})`, c); return c.adopted[c.adopted.length - 1][1]; };
    // our move in flight: the mirror push for the position after it, then a Re-analyse of the one before
    vm.runInContext(`handle({orient: 'white', dom: 'A', displayOnly: true})`, c);
    ok('POPUP1-2 (3.1.337): a Re-analyse after a display-only push does not take that push\'s key',
        reanalyse(START) === null, c.adopted);
    vm.runInContext(`handle({orient: 'white', dom: 'I'})`, c);
    ok('POPUP1-2 (3.1.337): ...nor after an illegal scrape', reanalyse(START) === null, c.adopted);
    vm.runInContext(`handle({orient: 'white', dom: 'E'})`, c);
    ok('POPUP1-2 (3.1.337): ...nor after an empty one', reanalyse(START) === null, c.adopted);
    vm.runInContext(`handle({orient: 'white', dom: 'S'})`, c);   // the same position again: deduped
    ok('POPUP1-2 (3.1.337): ...nor after a same-position push that was deduped', reanalyse(START) === null, c.adopted);
    const before = c.adopted.length;
    vm.runInContext(`handle({orient: 'white', dom: 'A'})`, c);
    const last = c.adopted[c.adopted.length - 1];
    ok('POPUP1-2 (3.1.337): a full push that is adopted still hands on_new_pos its own key',
        c.adopted.length === before + 1 && last[0] === AFTER && last[1] === 'white|A', last);
})();
// ---- audit 3.1.337 POPUP1-3: the boot-time language load keeps a readout painted before it ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const fn = (head) => { try { return declSrc(src, headName(head)) + '\n'; } catch (e) { return ''; } };
    // the post-locale-load block of initPanel, run as-is
    const t0 = src.indexOf('load_language(wantLang).then(() => {'), t1 = src.indexOf('\n        });', t0);
    const thenBody = t0 < 0 || t1 < 0 ? '' : src.slice(src.indexOf('{', t0) + 1, t1);
    const hintKey = (/id="chess_line_1"[^>]*data-i18n-html="([^"]+)"/.exec(html) || [])[1];
    ok('POPUP1-3 (3.1.337): the boot pass, update_best_move_suffix and the readout\'s hint key are found',
        thenBody && fn('function update_best_move_suffix() {') && hintKey === 'panel.not_detected_hint', hintKey);
    const mk = (painted) => {
        const line = {dataset: {i18nHtml: hintKey}, innerHTML: 'If your chess game is not detected<br>try reloading the page'};
        const root = {getElementById: (id) => id === 'chess_line_1' ? line : null,
                      querySelectorAll: (s) => s === '[data-i18n-html]' ? [line] : []};
        const c = vm.createContext({PANEL_ROOT: root, PANEL_TIP_HOST: root, last_best_move_line: painted,
            sync_elo_slider() {}, annotate_hotkey_labels() {}, repaint_turn_switch() {}, update_snap_follow_button() {}, repaint_setup_fen_msg() {},
            paint_idle_detection() {}, show_maia2_oppo_source() {}, init_tooltips() {}, readout_extras: () => '', update_evaluation() {}, last_eval_string: null,
            readout_text: (x) => typeof x === 'function' ? x() : x});
        c.self = c;
        vm.runInContext(isrc, c);
        c.MephistoI18n.setFallback(en); c.MephistoI18n.setStrings('de', de);
        vm.runInContext(fn('function apply_language() {') + '\n' + fn('function update_best_move_suffix() {') + '\nfunction __then() {' + thenBody + '\n}', c);
        if (painted != null) line.innerHTML = painted;   // the readout painted before the locale reply
        vm.runInContext('__then()', c);
        return line.innerHTML;
    };
    const MOVE = 'Weiß am Zug, bester Zug ist <b>e2e4</b>';
    const got = mk(MOVE);
    ok('POPUP1-3 (3.1.337): a German locale landing after a finished search keeps its readout, not the "not detected" hint',
        got === MOVE, got);
    const idle = mk(null);
    ok('POPUP1-3 (3.1.337): ...and with nothing painted the hint is still shown, translated',
        idle === de['panel.not_detected_hint'], idle);
})();
// ---- audit 3.1.337 POPUP1-4: changing Tablebase Display repaints the evaluation row at once ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => { const a = src.indexOf(head); return a < 0 ? '' : src.slice(a, src.indexOf('\n}\n', a) + 3); };
    const line = (head) => { const a = src.indexOf(head); return a < 0 ? '' : src.slice(a, src.indexOf('\n', a)); };
    // the panel's select handler, from its lookup to the next control
    const q0 = src.indexOf("const tbSel = PANEL_ROOT.getElementById('qs_tb_show');"), q1 = src.indexOf("const styleSel = PANEL_ROOT.getElementById('qs_playstyle');", q0);
    const quick = q0 < 0 || q1 < 0 ? '' : src.slice(q0, q1);
    // the settings-page path's repaint for the same keys
    const watch = line("if (key === 'tablebase' || key === 'tablebase_show') {");
    const code = [line('const TB_SHOW_MODES ='), fn('function tb_show() {'), line('function tb_show_tb()'), line('function tb_show_engine('),
                  fn('function update_evaluation('), line('const readout_text =')].join('\n');
    ok('POPUP1-4 (3.1.337): the select handler, the settings repaint and update_evaluation are found', quick && watch && fn('function update_evaluation('));
    const mk = () => {
        const evalEl = {innerHTML: ''}, saved = {};
        let onChange = null;
        const sel = {value: 'both', addEventListener: (t, f) => { onChange = f; }};
        const root = {getElementById: (id) => id === 'evaluation' ? evalEl : id === 'qs_tb_show' ? sel : null};
        const c = vm.createContext({PANEL_ROOT: root, saved});
        // a finished search on a 6-man position the tablebase answered
        vm.runInContext(`var config = {computer_evaluation: true, tablebase_show: 'both'}, last_eval = {fen: 'K'};
            var last_eval_string = null;
            function tablebase_label() { return 'Tablebase: winning'; } function tablebase_pick() { return 'a1a2'; }
            function save(k, v) { saved[k] = v; } function draw_moves() {} function update_best_move() {} function push_config() {}
            function update_tb_show_row() {}
            ${code}
            function wire() {${quick}\n}
            function settings_change(key) {${watch}\n}`, c);
        vm.runInContext("update_evaluation('Score: 2.31 at depth 24'); wire();", c);
        return {c, evalEl, sel, fire: () => onChange()};
    };
    {
        const {evalEl, sel, fire} = mk();
        const before = evalEl.innerHTML;
        sel.value = 'engine'; fire();
        ok('POPUP1-4 (3.1.337): after the search ended, Engine only drops the tablebase verdict from the row',
            before === 'Score: 2.31 at depth 24 / Tablebase: winning' && evalEl.innerHTML === 'Score: 2.31 at depth 24', [before, evalEl.innerHTML]);
        sel.value = 'tablebase'; fire();
        ok('POPUP1-4 (3.1.337): ...and Tablebase only shows just the verdict', evalEl.innerHTML === 'Tablebase: winning', evalEl.innerHTML);
    }
    {
        const {c, evalEl} = mk();
        vm.runInContext("config.tablebase_show = 'engine'; settings_change('tablebase_show');", c);
        ok('POPUP1-4 (3.1.337): the same change made on the settings page repaints the row too',
            evalEl.innerHTML === 'Score: 2.31 at depth 24', evalEl.innerHTML);
    }
    const ip = fn('async function initPanel(');
    ok('POPUP1-4 (3.1.337): a reopened panel forgets the previous panel\'s evaluation line before it can be repainted',
        /\blast_eval_string = null;/.test(ip.slice(0, ip.indexOf('await MephistoConfig.init();'))));
})();
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } }; const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    // Forced Lines on the OPPONENT's turn, run against the real chess.js: ply 0 is theirs, so it must be forced
    const fn = (name) => declSrc(psrc, name) + '\n';
    const lib = (f) => { try { return fs.readFileSync(ROOT + '/lib/' + f, 'utf8'); } catch (e) { return fs.readFileSync(ROOT + '/../tree/lib/' + f, 'utf8'); } };
    const c = vm.createContext({console}); c.self = c;
    vm.runInContext(lib('lru.min.js') + ';' + lib('chess.js'), c);
    vm.runInContext(`var config = {variant: 'chess'}; const chess_memo = new LRU(512);
        ${fn('chess_memoized')} ${fn('pv_moves')} ${fn('forced_chain')} ${fn('forced_chain_now')}`, c);
    // Black (the opponent) to move: Ra1+ leaves White (us) exactly one reply, Kh2; then Black has a free choice.
    const opp = vm.runInContext(`forced_chain(${JSON.stringify('r5k1/5ppp/8/8/8/7P/6P1/7K b - - 0 1')}, 'a8a1 h1h2 g8f8', 3, false)`, c);
    ok('POPUP2-1 (3.1.337): on the opponent\'s turn their unforced engine move does not start a forced chain', Array.isArray(opp) && opp.length === 0, opp);
    const f3 = '7k/8/5Q2/8/8/8/8/K6R b - - 0 1'; // Rh1+ : Kg8 is the only move (g7 covered by Qf6, h7 on the h-file)
    const legal3 = vm.runInContext(`new Chess('chess', ${JSON.stringify(f3)}).moves()`, c);
    const steps = vm.runInContext(`forced_chain(${JSON.stringify(f3)}, 'h8g8 f6f7 g8h8', 3, false)`, c);
    ok('POPUP2-1 (3.1.337): their forced ply is marked theirs and our reply after it is marked ours, so the board picks the right colour ramp',
       legal3.length === 1 && steps.length >= 2 && steps[0].ours === false && steps[0].forced === true && steps[1].ours === true && steps[1].uci === 'f6f7', {legal3, steps});
    // Our turn: Ra8+ leaves Black only Kh7.
    const mine = vm.runInContext(`forced_chain('7k/6p1/7p/8/8/8/5PPP/R5K1 w - - 0 1', 'a1a8 h8h7 g1f1', 3)`, c);
    ok('POPUP2-1 (3.1.337): on our own turn the chain is unchanged (ply 0 ours from the pv, their forced reply theirs)',
       mine.length >= 2 && mine[0].ours === true && mine[1].ours === false && mine[1].forced === true, mine);
    // draw_moves: the side comes from the FEN vs our_side(), and the colour ramp from the step, not from ply parity
    const d = psrc.indexOf('if (config.forced_lines) {'), dm = psrc.slice(d, psrc.indexOf('const tb_pick = tablebase_pick(last_eval.fen);', d));
    ok('POPUP2-1 (3.1.337): draw_moves passes whose turn it is into the chain and colours each ply by step.ours',
       /const usFirst = String\(last_eval\.fen \|\| ''\)\.split\(' '\)\[1\] !== \(our_side\(\) === 'white' \? 'b' : 'w'\);/.test(dm)
       && /forced_chain\(last_eval\.fen, last_eval\.lines\[0\]\?\.pv, config\.forced_lines \+ 1, usFirst\)/.test(dm)
       && /\|\$\{usFirst\}`/.test(dm) && /forced_ramp\(step\.ours\)/.test(dm) && !/step\.ply % 2/.test(dm)); }
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the explorer's game counts are numbers by the time they reach innerHTML. Runs the REAL render_explorer.
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (head) => declSrc(src, headName(head)) + '\n';
    const escAt = src.indexOf('const esc_html = ');
    const esc = src.slice(escAt, src.indexOf(');\n', escAt) + 3);
    const run = (data) => {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true},
            explorer_data: data, explorer_error: null, explorer_out_of_book: false, explorer_wanted: null,
            apply_explorer: () => {}, draw_book_moves: () => {},
        });
        vm.runInContext(esc + fn('function group_digits(n) {') + fn('function render_explorer() {') + 'render_explorer();', c);
        return panel.innerHTML;
    };
    const html = run({fen: 'f', moves: [{san: 'e4', white: '<img src=x onerror=alert(1)>', draws: 1, black: 1},
        {san: 'd4', white: ['<svg onload=alert(2)>'], draws: 2, black: 2}, {san: 'c4', white: '6', draws: 3, black: 1}]});
    ok('POPUP2-2 (3.1.337): a string game count never reaches the panel as markup', !html.includes('<img') && !html.includes('<svg') && !html.includes('onerror'), html);
    ok('POPUP2-2 (3.1.337): non-numeric counts are dropped as zero and the row still adds up', html.includes('<b>e4</b> <span class="bk-pct">0/50/50%</span> <span class="bk-pct">(2)</span>'), html);
    ok('POPUP2-2 (3.1.337): a numeric string count is read as its number, not concatenated', html.includes('<b>c4</b> <span class="bk-pct">60/30/10%</span> <span class="bk-pct">(10)</span>'), html);
    const plain = run({fen: 'f', moves: [{san: 'Nf3', white: 1200, draws: 500, black: 300}]});
    // 3.1.343 VIS-I18N-7: grouped like the NPS readout (1'019'100), never the browser locale's toLocaleString
    ok('POPUP2-2 (3.1.337): ordinary integer counts render unchanged', plain.includes('<b>Nf3</b> <span class="bk-pct">60/25/15%</span> <span class="bk-pct">(2\'000)</span>'), plain);
})();
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // A screen read that lands after it was cancelled must not bring the held position back. Runs the REAL
    // snap_position, suspend, clear_setup_fen and Re-detect handler; the read is a promise the test resolves.
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (a, b) => { const s = psrc.indexOf(a), e = psrc.indexOf(b, s); if (s < 0 || e < 0) throw new Error('slice ' + a); return psrc.slice(s, e); };
    const fn = (name) => declSrc(psrc, name) + '\n';
    const P1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR', P2 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR';
    const make = () => {
        const reads = [], stash = [], pos = [];
        const c = vm.createContext({console: {log() {}, warn() {}}, Promise, String, Math, Date, clearInterval() {}, clearTimeout() {}});
        c.self = c; c.reads = reads; c.stash = stash; c.pos = pos;
        const susp = sl('    suspend: () => {', '    // King-switch tap').replace(/^    suspend: /, 'var suspend = ').replace(/},\s*$/, '};');
        const recheck = sl("PANEL_ROOT.getElementById('recheck')?.addEventListener('click', () => {", "\n    PANEL_ROOT.getElementById('selftest')")
            .replace("PANEL_ROOT.getElementById('recheck')?.addEventListener('click', ", 'var recheck = (').replace(/\);\s*$/, ');');
        vm.runInContext(`var config = {variant: 'chess', help_mode: false}, setup_fen = null, snap_crop = null, setup_view = null, snap_flipped = false,
                PANEL_BOOTED = true, snap_gen = 0, fen_poll_timer = null, puzzle_move_timer = null, puzzle_retry_timer = null,
                puzzle_last_sent = {key: null, at: 0}, panel_rebuild_pending = false, user_arrows = [], ua_last_sent = '', engine_hint_arrows = [],
                turn_override = null, turn_detected_prev = null, turn_detected_board = null, last_eval = {}, prev_ply_count = 0, opp_spend, opp_clock_mark, last_our_eval,
                opp_turn_at, explorer_out_of_book, explorer_data, explorer_empty_streak, turn, fen_request_inflight = false;
            var ENGINE_CLIENT = 'x', PANEL_ROOT = {getElementById: () => null}, board = {orientation() {}};
            var setup_fen_msg = () => {}, request_drag_select = () => {}, stash_setup_state = () => { stash.push(setup_fen); },
                update_snap_follow_button = () => {}, panel_line_reset = () => {}, abandon_search = () => {}, is_legal_position = () => true,
                on_new_pos = (f) => { pos.push(f); }, resolve_click_tab = async () => 1, err_line = (k) => k, err_code_line = () => '',
                download_progress_text = () => '', render_unsure = () => {}, rotate_fen_180 = (f) => f, rotate_square_180 = (s) => s,
                dispose_threat_human = () => {}, ua_dispose = () => {}, snap_follow_stop = () => {}, stop_current_engine = () => {},
                request_clear_hint = () => {}, push_config = () => {}, request_fen = () => {};
            var chrome = {runtime: {onMessage: {addListener() {}, removeListener() {}},
                sendMessage: () => new Promise(r => reads.push(r))}};
            ` + fn('snap_position') + fn('clear_setup_fen') + susp + '\n' + recheck, c);
        return c;
    };
    const turns = async (n = 5) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
    const land = async (c, i, placement) => { c.reads[i]({placement, box: {x: 0, y: 0, w: 8, h: 8}}); await turns(); };
    // (a) closing the panel during the read
    let c = make();
    let p = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    vm.runInContext('suspend()', c);
    await land(c, 0, P1); await p;
    ok('POPUP2-3 (3.1.337): a read that lands after the panel closed does not set the held position',
       vm.runInContext('setup_fen', c) === null && c.pos.length === 0, [vm.runInContext('setup_fen', c), c.pos]);
    ok('POPUP2-3 (3.1.337): ...and does not write it back into the stash the next open restores from',
       c.stash.every(f => f === null), c.stash);
    // (b) Re-detect during the read
    c = make();
    p = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    vm.runInContext('recheck()', c);
    await land(c, 0, P1); await p;
    ok('POPUP2-3 (3.1.337): Re-detect pressed during a read stays on the live game',
       vm.runInContext('setup_fen', c) === null && c.pos.length === 0 && c.stash.every(f => f === null), [vm.runInContext('setup_fen', c), c.pos, c.stash]);
    // (c) closing the read row (back to the live game) before anything was set
    c = make();
    p = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    vm.runInContext('clear_setup_fen()', c);
    await land(c, 0, P1); await p;
    ok('POPUP2-3 (3.1.337): leaving the read for the live game before it lands keeps the live game',
       vm.runInContext('setup_fen', c) === null && c.pos.length === 0, [vm.runInContext('setup_fen', c), c.pos]);
    // (d) two reads: the newer one wins even when the older one lands last
    c = make();
    const p1 = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    const p2 = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    await land(c, 1, P2); await land(c, 0, P1); await Promise.all([p1, p2]);
    ok('POPUP2-3 (3.1.337): an older read landing after a newer one does not replace it',
       vm.runInContext('setup_fen', c) === P2 + ' w - - 0 1' && c.pos.length === 1, [vm.runInContext('setup_fen', c), c.pos]);
    // (e) an ordinary read still lands
    c = make();
    p = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    await land(c, 0, P1); await p;
    ok('POPUP2-3 (3.1.337): an uncancelled read still sets and stashes the position',
       vm.runInContext('setup_fen', c) === P1 + ' w - - 0 1' && c.pos.length === 1 && c.stash[c.stash.length - 1] === P1 + ' w - - 0 1', [vm.runInContext('setup_fen', c), c.pos, c.stash]);
    // (f) follow-up FU-6: a FEN typed (Enter) while a read is in flight wins over the read landing later
    c = make();
    {
        const lib = (f) => { try { return fs.readFileSync(ROOT + '/lib/' + f, 'utf8'); } catch (e) { return fs.readFileSync(ROOT + '/../tree/lib/' + f, 'utf8'); } };
        vm.runInContext(lib('chess.js'), c);
        vm.runInContext(fn('apply_setup_fen'), c);
    }
    p = vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c);
    await turns();
    vm.runInContext(`var typed = {value: '${P2} b KQkq - 0 2'}; PANEL_ROOT = {getElementById: (id) => id === 'setup_fen_input' ? typed : null}; apply_setup_fen()`, c);
    await land(c, 0, P1); await p;
    ok('FU-6 (3.1.337): a FEN typed while a screen read is in flight is not overwritten when the read lands',
       vm.runInContext('setup_fen', c) === P2 + ' b KQkq - 0 2' && c.pos.length === 1, [vm.runInContext('setup_fen', c), c.pos]);
})().catch(e => { fails++; console.log('FAIL POPUP2-3 checks threw: ' + (e && e.stack || e)); });
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // A typed FEN after a game that left book: the REAL apply_setup_fen, then the REAL request_explorer
    // getting one empty answer for it. One empty answer must not latch Out of book.
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => declSrc(psrc, name) + '\n';
    const lib = (f) => { try { return fs.readFileSync(ROOT + '/lib/' + f, 'utf8'); } catch (e) { return fs.readFileSync(ROOT + '/../tree/lib/' + f, 'utf8'); } };
    const FEN = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
    const c = vm.createContext({console: {log() {}, warn() {}}});
    c.self = c;
    vm.runInContext(lib('chess.js'), c);
    vm.runInContext(`var config = {variant: 'chess', explorer: true}, setup_fen = null, snap_crop = null, setup_view = null,
            last_eval = {}, prev_ply_count = 40, opp_spend, opp_clock_mark, last_our_eval, opp_turn_at, turn,
            explorer_out_of_book = true, explorer_data = null, explorer_empty_streak = 3, explorer_wanted = 'old', explorer_error = null, snap_gen = 0;
        var input = {value: ${JSON.stringify(FEN)}}, PANEL_ROOT = {getElementById: (id) => id === 'setup_fen_input' ? input : null};
        var board = {orientation() {}}, document = {hidden: false};
        var setup_fen_msg = () => {}, is_legal_position = () => true, snap_follow_stop = () => {}, stash_setup_state = () => {},
            panel_line_reset = () => {}, abandon_search = () => {}, clear_setup_fen = () => {}, render_explorer = () => {},
            explorer_enabled = () => true, on_new_pos = (f) => request_explorer(f);
        var chrome = {runtime: {lastError: null, sendMessage: (m, cb) => cb({moves: []})}};
        ` + fn('apply_setup_fen') + fn('request_explorer'), c);
    vm.runInContext('apply_setup_fen()', c);
    const st = vm.runInContext('({latched: explorer_out_of_book, streak: explorer_empty_streak, fen: setup_fen})', c);
    ok('POPUP2-4 (3.1.337): a typed FEN after a game that left book does not latch Out of book on its first empty answer',
       st.fen === FEN && st.latched === false && st.streak === 1, st); }
// ---- audit 3.1.337 POPUP3-1: a puzzle misread puts `turn` and the header switch back ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('anchor ' + from); return src.slice(a, b); };
    // the REAL on_new_pos, puzzle_misread, expand_placement and the puzzle helpers
    const code = [
        cut('function puzzle_db_enabled() {', '// Walk the solution from the position'),
        cut('function request_puzzle_solution(fen) {', '// The position we have a definitive database answer'),
        cut('function release_deferred_search(fen) {', '// Play the known move NOW'),
        cut('const MISREAD_TOLERANCE_MS', '// Everything the panel SHOWS for a database answer'),
        cut('function on_new_pos(fen, startFen, moves) {', '\n// THE PAGE\'S OWN WORD'),
    ].join('\n');
    const key = f => f.split(' ').slice(0, 2).join(' ');
    // P: the line's position, White (us) to move. Q: an unrelated position the panel holds.
    const P = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const P_flipped = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1';
    const Q = '8/8/8/8/8/8/8/K1k5 w - - 0 1';
    const D = '8/8/8/8/8/8/8/K1k4r w - - 0 1';
    const Qb = '8/8/8/8/8/8/8/K1k5 b - - 0 1';
    const run = (held, deferred) => {
        const badge = [], board = [];
        const stub = function () { return undefined; };
        const base = {
            console: {log() {}, warn() {}, error() {}},
            Math, Date: {now: () => 0}, JSON, Map, Set, Array, String, Number, Object, RegExp, Error, Promise,
            setTimeout: () => 1, clearTimeout: () => {},
            config: {puzzle_mode: true, help_mode: false, autoplay: true, variant: 'chess', multiple_lines: 1, compute_time: 300},
            detected_prefix: 'li', PUZZLE_DB_SITES: ['li'], PUZZLE_LOOKUP_WAIT_MS: 1500,
            puzzle_solutions: new Map([[key(P), 'e2e4']]),
            puzzle_answered: null, puzzle_deferred: deferred, puzzle_defer_timer: null, puzzle_asked: null,
            puzzle_rating: null, puzzle_from_page: false, variant_switch_pending: false,
            last_eval: {fen: held}, incoming_push_key: 'k', session_counted_fen: null, prev_ply_count: 0,
            clicker_warmed: true, turn: 'w',
            board: {position: (f) => board.push(f)},
            update_turn_badge: (f) => badge.push(f),
            chrome: {runtime: {lastError: null, sendMessage: () => {}}},
            try_puzzle_capture: () => false, puzzle_move_ready: () => null,
            our_side: () => 'white', Chess: function () { return {}; },
        };
        const ctx = vm.createContext(new Proxy(base, {
            has: () => true,
            get: (t, k) => (k in t) ? t[k] : (typeof k === 'string' ? stub : undefined),
        }));
        vm.runInContext(code, ctx);
        // the scrape path: the parse writes `turn` from the read, then hands the read to on_new_pos
        base.turn = 'b';
        vm.runInContext(`on_new_pos(${JSON.stringify(P_flipped)}, null, '')`, ctx);
        return {turn: base.turn, badge, board, last: vm.runInContext('last_eval.fen', ctx)};
    };
    const a = run(Q, null);
    ok('POPUP3-1 (3.1.337): the misread is still ignored (panel stays on the held position)',
       a.last === Q && a.board.length === 0, a);
    ok('POPUP3-1 (3.1.337): a misread with the side flipped leaves `turn` on the held position\'s side',
       a.turn === 'w', a.turn);
    ok('POPUP3-1 (3.1.337): ...and the header switch repainted back to it',
       a.badge.length > 0 && a.badge[a.badge.length - 1] === Q, a.badge);
    // a deferred lookup is newer than last_eval: its side wins (last_eval says Black, the deferral White)
    const b = run(Qb, {fen: D, startFen: D, moves: ''});
    ok('POPUP3-1 (3.1.337): with a deferral pending, `turn` follows the deferred position',
       b.turn === 'w' && b.badge[b.badge.length - 1] === D, b);
    // nothing held at all: nothing truer to restore, and nothing invented
    const c = run('', null);
    ok('POPUP3-1 (3.1.337): with no held position the read side is left alone', c.turn === 'b' && c.badge.length === 0, c);
    // the four ENGINE-5 restores in the scrape handler are untouched
    const s1 = src.indexOf('const turn_before = turn;'), s2 = src.indexOf('// Manual turn override (header king switch)', s1);
    ok('POPUP3-1 (3.1.337): the scrape handler still restores turn on its own four rejects',
       (src.slice(s1, s2).match(/turn = turn_before;/g) || []).length === 4);
}
// ---- audit 3.1.337 POPUP4-1: Puzzle Mode switched off by hand on a puzzle page stays off ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
        const a = psrc.indexOf('function stored_flag(key)');
        const b = psrc.indexOf('\n}\n', psrc.indexOf('function sync_puzzle_mode_to_page(')) + 3;
        const store = {};   // chrome.storage, shared across panel reloads
        // one panel = one fresh module context (a toolbar-popup reload re-runs the module)
        const panel = () => {
            const c = vm.createContext({console: {log() {}}, Event: function (t) { this.type = t; }, document: {hidden: false},
                MephistoConfig: {get: (k) => (k in store ? store[k] : null), set: (k, v) => { store[k] = String(v); }}});
            c.config = {puzzle_mode: store.puzzle_mode === 'true'};
            const box = {checked: c.config.puzzle_mode, dispatchEvent: () => { c.config.puzzle_mode = box.checked; store.puzzle_mode = String(box.checked); }};
            c.PANEL_ROOT = {getElementById: (id) => (id === 'qs_puzzle' ? box : null)};
            vm.runInContext(psrc.slice(a, b), c);
            return {poll: (on) => { vm.runInContext(`sync_puzzle_mode_to_page(${on})`, c); return c.config.puzzle_mode; },
                    untick: () => { box.checked = false; box.dispatchEvent(); }, tick: () => { box.checked = true; box.dispatchEvent(); }};
        };
        let p = panel();
        ok('POPUP4-1 (3.1.337): control: arriving at a puzzle page switches Puzzle Mode on', p.poll(true) === true);
        p.untick();
        const polls = [p.poll(true), p.poll(true), p.poll(true)];
        ok('POPUP4-1 (3.1.337): ...switched off by hand there, it stays off over the next polls', polls.every(v => v === false), polls);
        p = panel();   // toolbar popup reopened / panel rebuilt on the same puzzle page
        ok('POPUP4-1 (3.1.337): ...and still stays off after the panel is rebuilt', p.poll(true) === false && p.poll(true) === false);
        ok('POPUP4-1 (3.1.337): leaving the puzzle pages leaves it off and forgets the auto switch', p.poll(false) === false && store.auto_puzzle_mode !== 'true', store);
        ok('POPUP4-1 (3.1.337): ...and the next puzzle page is followed again', p.poll(true) === true);
        ok('POPUP4-1 (3.1.337): ...and leaving that one switches it back off', p.poll(false) === false);
        // switched on by hand on a puzzle page, then off by hand: also respected
        p = panel(); p.poll(false); p.tick(); p.poll(true); p.untick();
        ok('POPUP4-1 (3.1.337): turned on and then off by hand on a puzzle page, it stays off', p.poll(true) === false && p.poll(true) === false);
        // turned on by hand off-page is still left on when leaving (manual choice), unchanged
        p = panel(); p.poll(false); p.tick();
        ok('POPUP4-1 (3.1.337): control: turned on by hand off the puzzle pages, it is left on', p.poll(false) === true);
    } catch (e) { fails++; console.log('FAIL POPUP4-1 checks threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.337 POPUP4-2: the half-the-clock think cap is a backstop the later rails always undercut ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
        const cut = (from, fn) => { const i = psrc.indexOf(from); if (i < 0) throw new Error('anchor moved: ' + from); return psrc.slice(i, psrc.indexOf('\n}\n', psrc.indexOf(fn, i)) + 3); };
        const c = vm.createContext({Date: {now: () => 1e6}});
        vm.runInContext('Math.random = () => 0; var last_clocks = null;\n'
            + cut('const HZ_CLOCK_SHARE_MAX', 'function hz_clock_rail') + cut('const HZ_THINK_LEFT_MAX', 'function hz_think_cap')
            + cut('function clock_move_budget_ms()', 'function clock_move_budget_ms()'), c);
        // every clock from 0 to an hour, and increments up to 60 s for Clock Mode's budget
        const bad = [];
        for (let T = 0; T <= 3600; T += (T < 30 ? 0.25 : 5)) {
            vm.runInContext(`last_clocks = {mine: ${T}, at: 1e6, increment: 0}`, c);
            const capped = vm.runInContext(`hz_clock_rail(hz_think_cap(1e9, ${T}))`, c), bare = vm.runInContext('hz_clock_rail(1e9)', c);
            if (capped !== bare) bad.push({rail: T, capped, bare});
            if (T >= 8) for (const inc of [0, 2, 10, 60]) {
                vm.runInContext(`last_clocks.increment = ${inc}`, c);
                const clockCap = 2.5 * vm.runInContext('clock_move_budget_ms()', c), half = vm.runInContext(`hz_think_cap(1e9, ${T})`, c);
                if (!(clockCap <= half && T * 1000 / 8 <= half)) bad.push({pacing: T, inc, clockCap, half});
            }
        }
        ok('POPUP4-2 (3.1.337): at every clock the no-pacing rail, Clock Mode\'s 2.5 x budget and Mirror\'s T/8 all cut below half the clock left', bad.length === 0, bad.slice(0, 3));
        const note = psrc.slice(psrc.indexOf('// The clock left caps one think'), psrc.indexOf('const HZ_THINK_LEFT_MAX'));
        ok('POPUP4-2 (3.1.337): ...and the comment on HZ_THINK_LEFT_MAX says it is a backstop that does not bind',
           /backstop that does not bind/i.test(note));
        const oracle = fs.readFileSync(ROOT + '/test/think-oracle.mjs', 'utf8').slice(0, 600);
        ok('POPUP4-2 (3.1.337): ...and the think oracle\'s header no longer lists it as a stage that shapes the think', /a cap at half the clock left \(a backstop/.test(oracle));
    } catch (e) { fails++; console.log('FAIL POPUP4-2 checks threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.337 POPUP4-3: the toolbar popup keeps the 4-player engine follow across its reloads ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    try {
        const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
        const a = psrc.indexOf('let fourpc_prev_engine = null;'), b = psrc.indexOf('function request_automove_4pc(');
        if (a < 0 || b < 0) throw new Error('anchor moved');
        const store = {engine: JSON.stringify('stockfish-19-nnue')};   // chrome.storage, outlives the page
        // one popup page = one fresh module (an engine change reloads it, closing it drops it)
        const page = (inPage) => {
            const c = vm.createContext({Event: function () {}, console: {log() {}}, setTimeout: (f) => f(),
                IS_CONTENT_SCRIPT: inPage, FOURPC_ENGINES: ['tetrarch-native'], FOURPC_FALLBACK_ENGINE: 'stockfish-18',
                MephistoConfig: {get: (k) => (k in store ? store[k] : null), set: (k, v) => { store[k] = String(v); }}});
            c.config = {engine: JSON.parse(store.engine)};
            const sel = {value: c.config.engine, dispatchEvent: () => { store.engine = JSON.stringify(sel.value); c.config.engine = sel.value; c.reloaded = true; }};
            c.PANEL_ROOT = {getElementById: () => sel};
            c.is_fourpc_engine = () => c.FOURPC_ENGINES.includes(c.config.engine);
            vm.runInContext(psrc.slice(a, b), c);
            return {c, poll: (on) => { vm.runInContext(`sync_fourpc_engine_to_page(${on})`, c); return c.config.engine; }};
        };
        let p = page(false);
        ok('POPUP4-3 (3.1.337): control: a 4-player page switches the popup onto Tetrarch', p.poll(true) === 'tetrarch-native' && p.c.reloaded);
        store.engine = JSON.stringify('stockfish-19-nnue');   // the user picks Stockfish there; the popup reloads
        p = page(false);
        const picks = [p.poll(true), p.poll(true)];
        p = page(false);   // closed and reopened on the same 4PC page
        picks.push(p.poll(true));
        ok('POPUP4-3 (3.1.337): ...an engine picked by hand on that page stays picked across the popup\'s reloads', picks.every(e => e === 'stockfish-19-nnue') && !p.c.reloaded, picks);
        ok('POPUP4-3 (3.1.337): leaving the 4PC pages with that engine leaves it alone', p.poll(false) === 'stockfish-19-nnue');
        ok('POPUP4-3 (3.1.337): ...the next 4PC page is followed again', p.poll(true) === 'tetrarch-native');
        p = page(false);   // the engine change reloaded the popup
        ok('POPUP4-3 (3.1.337): ...and leaving it in a fresh popup restores the engine you had, not the fallback', p.poll(false) === 'stockfish-19-nnue', p.c.config.engine);
        // the in-page panel keeps the latch per tab: a hidden game tab's poll must not lift the 4PC tab's
        const before = JSON.stringify(Object.keys(store).sort());
        const q = page(true); q.poll(true); q.c.config.engine = 'stockfish-19-nnue'; q.poll(true); q.poll(false);
        ok('POPUP4-3 (3.1.337): the in-page panel keeps the follow in its own module state, nothing shared in storage',
           JSON.stringify(Object.keys(store).filter(k => k !== 'engine').sort()) === JSON.stringify(JSON.parse(before).filter(k => k !== 'engine')), Object.keys(store));
        // picking Tetrarch BY HAND in the popup remembers what it replaced, also across the reload
        const h = psrc.indexOf("if (key === 'engine') fourpc_follow_load();");
        if (h < 0) throw new Error('engine handler: the follow is not loaded before the hand-pick record');
        const hsrc = psrc.slice(h, psrc.indexOf("if (key === 'engine') stop_current_engine();", h));
        store.engine = JSON.stringify('stockfish-19-nnue'); delete store.fourpc_follow;
        p = page(false);
        vm.runInContext(`var key = 'engine', elem = {value: '"tetrarch-native"'}; function parse(v) { return JSON.parse(v); }\n${hsrc}`, p.c);
        store.engine = JSON.stringify('tetrarch-native');   // saved, popup reloads, on a 2-player page
        p = page(false);
        ok('POPUP4-3 (3.1.337): Tetrarch picked by hand in the popup goes back to the engine it replaced on a 2-player page', p.poll(false) === 'stockfish-19-nnue', p.c.config.engine);
    } catch (e) { fails++; console.log('FAIL POPUP4-3 checks threw: ' + (e && e.stack || e)); }
})();
// ---- POPUP5-1: Second Opinion is asked again after a same-position reset and after a Human Reply rating change ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('const SECOND_OPINION_LOW'), b = psrc.indexOf('const HUMAN_ERROR_MIN_DEPTH');
    const ha = psrc.indexOf("if (key === 'threat_human' || key === 'threat_human_elo') {");
    const hb = psrc.indexOf("if (key === 'language')", ha);
    ok('POPUP5-1 (3.1.337): anchors found', a > 0 && b > a && ha > 0 && hb > ha);
    const c = vm.createContext({});
    // the stub net answers by the rating it is asked at, and keeps a per-fen cache like the real one
    vm.runInContext(`var config = {second_opinion: true, variant: 'chess', threat_human: false, threat_human_elo: 1500}, last_eval = {fen: 'F', lines: []};
        var safety_human_cache = new Map(), threat_human_cache = new Map(), human_inflight = new Map(), asks = 0;
        function threat_human_elo() { return config.threat_human_elo; }
        function safety_human_choices(fen) {
            if (safety_human_cache.has(fen)) return Promise.resolve(safety_human_cache.get(fen));
            asks++;
            const list = config.threat_human_elo === 1500 ? [{uci: 'g1f3', prob: 0.45}] : [{uci: 'e2e4', prob: 0.62}];
            safety_human_cache.set(fen, list);
            return Promise.resolve(list);
        }
        function request_threat_human() {} function update_best_move_suffix() {}
        function update_best_move() {} function draw_moves() {} function notate(f, u) { return u; }
        ${psrc.slice(a, b)}
        function settings_changed(key) { ${psrc.slice(ha, hb)} }`, c);
    const turn = () => new Promise(r => setImmediate(r));
    return (async () => {
        vm.runInContext(`last_eval.lines = [{move: 'g1f3'}]; last_eval.bestmove = 'g1f3'; request_second_opinion('F', 'g1f3');`, c);
        await turn();
        const first = vm.runInContext('second_opinion_label()', c);
        ok('POPUP5-1 (3.1.337): the first ask lands', first === 'A 1500 plays g1f3 (45%)', first);
        // a settings change re-pushes the SAME fen: on_new_pos rebuilds last_eval, the search asks again
        vm.runInContext(`last_eval = {fen: 'F', lines: [{move: 'g1f3'}], bestmove: 'g1f3'}; request_second_opinion('F', 'g1f3');`, c);
        await turn();
        const again = vm.runInContext('second_opinion_label()', c);
        ok('POPUP5-1 (3.1.337): a same-position re-push gets its Second Opinion back', again === 'A 1500 plays g1f3 (45%)', again);
        // still once per position while last_eval holds
        const before = vm.runInContext('asks', c);
        vm.runInContext(`safety_human_cache.clear(); request_second_opinion('F', 'g1f3');`, c);
        await turn();
        ok('POPUP5-1 (3.1.337): ...and it still latches within one position', vm.runInContext('asks', c) === before, vm.runInContext('asks', c) - before);
        // the Human Reply rating changes: the label must not show the new rating beside the old net's numbers
        vm.runInContext(`config.threat_human_elo = 2200; settings_changed('threat_human_elo');`, c);
        const mid = vm.runInContext('second_opinion_label()', c);
        ok('POPUP5-1 (3.1.337): a rating change drops the old answer at once', mid === '' || /^A 2200 plays e2e4 \(62%\)/.test(mid), mid);
        await turn();
        const after = vm.runInContext('second_opinion_label()', c);
        ok('POPUP5-1 (3.1.337): ...and asks again at the new rating', /^A 2200 plays e2e4 \(62%\)/.test(after), after);
        // an answer asked at the old rating that lands after the change is dropped
        vm.runInContext(`last_eval = {fen: 'G', lines: [{move: 'g1f3'}], bestmove: 'g1f3'}; config.threat_human_elo = 1500; safety_human_cache.clear();
            request_second_opinion('G', 'g1f3'); config.threat_human_elo = 2200;`, c);
        await turn();
        const late = vm.runInContext('last_eval.secondOpinion', c);
        ok('POPUP5-1 (3.1.337): an answer from the old rating that lands late is not shown under the new one', !late, late);
    })().catch(e => { fails++; console.log('FAIL POPUP5-1 threw ' + e.message); });
})();
// ---- POPUP5-2: a ply-count drop folds a game only when one was open, so reviewing a game counts nothing ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = s.indexOf('function session_note_game('), j = s.indexOf('\n}\n', i) + 3;
    ok('POPUP5-2 (3.1.337): anchor found', i > 0 && j > i);
    const c = vm.createContext({session: {day: 1, games: 0, acc: [], open: [{id: 'page|start', acc: 80}, {id: 'other|start', acc: 60}]},
        session_day: () => 1, session_fresh: () => ({}), saves: 0, session_save() { this.saves++; },
        session_restore() {}, session_game_id: () => 'page|start', session_my_game: 'page|start',
        our_side: () => 'white', live_stats: () => ({white: {accuracy: 91}, black: {accuracy: 40}})});
    vm.runInContext(s.slice(i, j), c);
    // the game this panel played ends: counted once, with its accuracy, and only it leaves the open list
    vm.runInContext(`session_note_game([0.5], 'start', 'white')`, c);
    ok('POPUP5-2 (3.1.337): the game that was open is folded', c.session.games === 1 && c.session.acc.length === 1, [c.session.games, c.session.acc]);
    ok('POPUP5-2 (3.1.337): ...and another tab\'s game stays open', c.session.open.length === 1 && c.session.open[0].id === 'other|start', c.session.open);
    // stepping back through the finished game: four more drops (5->4, 4->3, 3->2, 2->1)
    for (let k = 0; k < 4; k++) vm.runInContext(`session_note_game([0.5], 'start', 'white')`, c);
    ok('POPUP5-2 (3.1.337): reviewing the finished game adds no phantom games', c.session.games === 1, c.session.games);
    ok('POPUP5-2 (3.1.337): ...and no extra accuracy samples', c.session.acc.length === 1, c.session.acc);
}
// ---- POPUP5-3: Humanize's Maia distribution is cached per Play-like rating, not per position alone ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = psrc.indexOf('const hz_maia_cache = new Map();');
    const b = psrc.indexOf('// asked whenever the net is watching our turn', a);
    ok('POPUP5-3 (3.1.337): anchors found', a > 0 && b > a);
    const c = vm.createContext({});
    // the stub net answers with the rating it was set to: its top move is 'e2e4' at 800, 'd2d4' otherwise
    vm.runInContext(`var config = {humanize: true, human_error: false, variant: 'chess', maia3_elo: 1500}, last_eval = {fen: ''};
        var threat_human_id = 'x:hr', threat_human_elo_loaded = 1500, passes = 0, net_elo = 1500, listeners = [];
        function threat_human_elo() { return 1500; } function humanize_flag() { return true; } var HZ_MAIA_DEFAULT = true;
        function ensure_threat_human() { return Promise.resolve(); } function threat_human_lost() {}
        function refresh_human_error() {}
        function setTimeout() { return 0; } function clearTimeout() {}   // the 15 s give-up timer never fires here
        const inflight = new Map();
        function human_once(key, ask) { if (inflight.has(key)) return inflight.get(key); const p = ask().finally(() => inflight.delete(key)); inflight.set(key, p); return p; }
        function human_in_turn(f) { return f(); }
        var chrome = {runtime: {
            onMessage: {addListener: (f) => listeners.push(f), removeListener: (f) => { listeners = listeners.filter(g => g !== f); }},
            sendMessage: (m) => {
                const sel = /SelfElo value (\\d+)/.exec(m.line || ''); if (sel) net_elo = Number(sel[1]);
                if (m.line === 'go nodes 1') {
                    passes++;
                    const top = net_elo === 800 ? 'e2e4' : 'd2d4';
                    Promise.resolve().then(() => {
                        for (const f of listeners.slice()) f({fromOffscreen: true, clientId: 'x:hr', kind: 'line', line: 'info multipv 1 maiaprob 7000 pv ' + top});
                        for (const f of listeners.slice()) f({fromOffscreen: true, clientId: 'x:hr', kind: 'line', line: 'bestmove ' + top});
                    });
                }
            }}};
        ${psrc.slice(a, b)}`, c);
    const settle = async () => { for (let k = 0; k < 20; k++) await new Promise(r => setImmediate(r)); };
    const top = () => { const m = vm.runInContext(`hz_maia_probs('F')`, c); return m ? [...m.keys()][0] : null; };
    return (async () => {
        vm.runInContext(`request_humanize_maia('F')`, c);
        await settle();
        ok('POPUP5-3 (3.1.337): the 1500 distribution is cached', top() === 'd2d4', top());
        // the Play-like rating drops to 800 for the next game
        vm.runInContext(`config.maia3_elo = 800;`, c);
        ok('POPUP5-3 (3.1.337): the 1500 answer is not read under the 800 rating', top() !== 'd2d4', top());
        vm.runInContext(`request_humanize_maia('F')`, c);
        await settle();
        ok('POPUP5-3 (3.1.337): the position is asked again at 800', top() === 'e2e4' && vm.runInContext('passes', c) === 2, [top(), vm.runInContext('passes', c)]);
        // back to 1500: the old answer is still good, no new pass
        vm.runInContext(`config.maia3_elo = 1500; request_humanize_maia('F')`, c);
        await settle();
        ok('POPUP5-3 (3.1.337): ...and a rating already asked at is served from the cache', top() === 'd2d4' && vm.runInContext('passes', c) === 2, [top(), vm.runInContext('passes', c)]);
    })().catch(e => { fails++; console.log('FAIL POPUP5-3 threw ' + e.message); });
})();
// ---- POPUP5-4: a promotion or drop arrow shows the piece of the side making that move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const cut = (from, to) => { const a = psrc.indexOf(from); return a < 0 ? '' : psrc.slice(a, psrc.indexOf(to, a)); };
    const dm = psrc.indexOf('function draw_move(');
    const lead = psrc.indexOf('\n}\n', psrc.indexOf('function arrow_piece_src(')) + 3;   // what sits between arrow_piece_src and draw_move rides along
    const code = psrc.slice(lead, psrc.indexOf('function arrow_badge_svg(', dm))
        + cut('function draw_human_reply() {', '\n}\n') + '\n}\n' + cut('function draw_threat() {', '\n}\n') + '\n}\n';
    ok('POPUP5-4 (3.1.337): anchors found', dm > 0 && /function draw_threat/.test(code) && /function draw_human_reply/.test(code));
    const c = vm.createContext({console: {log() {}}});
    vm.runInContext(`var turn = 'w', last_eval = {}, html = [];
        var board = {orientation: () => 'white'};
        function arrow_piece_src(id) { return '/p/' + id + '.svg'; } function arrow_alpha(a) { return a; } function arrow_badge_svg() { return ''; }
        function user_color(k, d) { return d; }
        const layer = {insertAdjacentHTML: (w, h) => html.push(h), lastElementChild: null};
        var PANEL_ROOT = {getElementById: () => layer};
        ${code}`, c);
    const alt = () => { const m = /alt='(\w+)'/.exec(vm.runInContext('html.join("")', c)); return m ? m[1] : null; };
    vm.runInContext(`html = []; last_eval = {threat: 'd2d1q'}; draw_threat();`, c);
    ok('POPUP5-4 (3.1.337): White to move, Black\'s threatened d2d1q shows a black queen', alt() === 'bQ', alt());
    vm.runInContext(`html = []; last_eval = {humanReply: {uci: 'N@f3'}}; draw_human_reply();`, c);
    ok('POPUP5-4 (3.1.337): the human reply\'s crazyhouse drop shows the opponent\'s knight', alt() === 'bN', alt());
    vm.runInContext(`html = []; draw_move('e7e8q', '#000', layer);`, c);
    ok('POPUP5-4 (3.1.337): our own promotion still shows our queen', alt() === 'wQ', alt());
    vm.runInContext(`turn = 'b'; html = []; last_eval = {threat: 'e7e8n'}; draw_threat();`, c);
    ok('POPUP5-4 (3.1.337): ...and with Black to move White\'s promotion shows a white piece', alt() === 'wN', alt());
    // the walked lines (refutation, PV walk, forced chain) number plies from the analysed position:
    // each passes the mover of its own ply
    const calls = psrc.match(/draw_move\(step\.uci,[^\n]*\);/g) || [];
    ok('POPUP5-4 (3.1.337): every walked-line arrow passes its ply\'s mover', calls.length === 3 && calls.every(s => /arrow_side\(step\.ply\)\);$/.test(s)), calls);
}
// ---- GENERALJS-1: emptying Target Accuracy mid-edit neither hides its row nor saves target 0 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const fsrc = fs.readFileSync(ROOT + '/src/options/util/FormElement.js', 'utf8').replace('export class', 'class');
    const cut = (src, a, b) => { const i = src.indexOf(a); return i < 0 ? '' : src.slice(i, src.indexOf(b, i) + b.length); };
    const bind = cut(gj, '    bindViewSelect(viewId, elems, read, write, onShow) {', '\n    }\n');
    const reg = cut(sp, '    serializeValue(formElement) {', '\n    }\n') + ',\n' + cut(sp, '    registerFormElement(name, description, type, defaultValue) {', '\n    }\n');
    const wiring = cut(gj, '        let last_target = 90;', '\n            });\n');
    const mk = (props) => { const ls = {}; return Object.assign({min: '', max: '', step: '', value: '',
        addEventListener(t, f) { (ls[t] = ls[t] || []).push(f); }, dispatchEvent(ev) { (ls[ev.type] || []).forEach(f => f(ev)); }}, props); };
    const run = () => {
        const stored = [], hidden = {};
        const els = {
            humanize_target_acc_input: mk({type: 'number', min: '0', max: '99', step: '1', value: '90'}),
            humanize_match_checkbox: mk({type: 'checkbox', checked: true}),
            humanize_model_view: mk({value: '', parentElement: null, selectedOptions: []}),
        };
        const document = {activeElement: null, getElementById: (id) => els[id] || {classList: {toggle: (c, on) => { hidden[id] = on; }}}};
        const c = vm.createContext({document, console, Number, String, JSON, Math,
            Event: class { constructor(t) { this.type = t; } },
            MephistoConfig: {set: (k, v) => stored.push([k, v])}});
        vm.runInContext(`${fsrc}\nvar page = {populating: false, formElements: [], ${reg}, ${bind}};
            (function () { const humanize_target = this.registerFormElement('humanize_target_acc', 'T:', 'input', 0);
              const humanize_match = this.registerFormElement('humanize_match', 'M:', 'checkbox', true);
              ${wiring} }).call(page);`, c);
        const t = els.humanize_target_acc_input;
        const type = (v) => { t.value = v; t.dispatchEvent({type: 'input'}); };
        const snap = () => ({sel: els.humanize_model_view.value, rowHidden: hidden.humanize_target_row, last: stored.filter(s => s[0] === 'humanize_target_acc').map(s => s[1])});
        return {t, type, snap, document, stored};
    };
    if (!bind || !reg.includes('registerFormElement') || !wiring) ok('GENERALJS-1 (3.1.337): anchors found', false);
    else {
        const r = run();
        const s0 = r.snap();
        r.document.activeElement = r.t;
        r.type('9'); r.type('');
        const s1 = r.snap();
        r.type('8'); r.type('85');
        const s2 = r.snap();
        ok('GENERALJS-1 (3.1.337): Backspacing Target Accuracy to empty keeps the Error Model on Target and its row shown',
           s0.sel === 'target' && s0.rowHidden === false && s1.sel === 'target' && s1.rowHidden === false, {s0, s1});
        ok('GENERALJS-1 (3.1.337): ...and saves no target of 0 mid-edit; the typed 85 is what is stored',
           !s1.last.includes('0') && s2.last[s2.last.length - 1] === '85' && !s2.last.includes('0') && s2.sel === 'target' && s2.rowHidden === false, {s1, s2});
        // leaving the field empty commits it: FormElement's change writes the default 0 back
        r.type('');
        r.t.dispatchEvent({type: 'change'});
        const s3 = r.snap();
        ok('GENERALJS-1 (3.1.337): ...an empty field that is left commits 0 = off: stored, and the select moves to Like your rating',
           r.t.value === '0' && s3.last[s3.last.length - 1] === '0' && s3.sel === 'rating' && s3.rowHidden === true, s3);
        // a number field nobody is typing in still saves its default when emptied (a programmatic write)
        const q = run(); q.type('');
        ok('GENERALJS-1 (3.1.337): ...an unfocused emptied field still saves its default as before', q.snap().last.includes('0'), q.snap());
    }
}
(() => {
    // An X-FEN three-check start ("W+B" checks left after the en-passant square) shifts the halfmove
    // clock and fullmove number one field right. plyMove read the halfmove clock as the move number,
    // so the exported PGN numbered from 4 where the page numbered from 20.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cj = fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8');
    const fnOf = (src, head) => declSrc(src, headName(head)) + '\n';
    const c = vm.createContext({String, Math, parseInt, Object, Number});
    vm.runInContext('const NAG_FOR_CLASS = {}; const pgnEval = () => null;'
        + fnOf(cj, 'function pgnClock(sec) {') + fnOf(cj, 'function plyMove(fen, i) {')
        + fnOf(cj, 'function pgnTag(k, v) {') + fnOf(cj, 'function annotatedPgn(game) {'), c);
    const X = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 2+3 4 20';
    const L = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 4 20 +1+0';
    const P = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 4 20';
    const got = (f) => vm.runInContext(`[plyMove(${JSON.stringify(f)}, 0), plyMove(${JSON.stringify(f)}, 1)]`, c);
    const want = JSON.stringify([{num: 20, white: false}, {num: 21, white: true}]);
    ok('REVIEWCORE-1 (3.1.337): plyMove numbers an X-FEN three-check start from its fullmove field',
       JSON.stringify(got(X)) === want, got(X));
    ok('REVIEWCORE-1 (3.1.337): the lichess "+W+B" form and a plain FEN still number from move 20',
       JSON.stringify(got(L)) === want && JSON.stringify(got(P)) === want, [got(L), got(P)]);
    ok('REVIEWCORE-1 (3.1.337): a bare FEN without counters still starts at move 1',
       JSON.stringify(vm.runInContext('plyMove("8/8/8/8/8/8/8/K6k w - -", 0)', c)) === JSON.stringify({num: 1, white: true}));
    const pgn = vm.runInContext(`annotatedPgn({tags: {FEN: ${JSON.stringify(X)}}, startFen: ${JSON.stringify(X)},
        moves: [{san: 'e5'}, {san: 'Nf3'}, {san: 'Nc6'}]})`, c);
    ok('REVIEWCORE-1 (3.1.337): the exported PGN of an X-FEN three-check game opens with 20...',
       /\n20\.\.\. e5 21\. Nf3 Nc6 \*\n$/.test(pgn), pgn);
})();
// ---- REMOTE-1 (audit 3.1.337): remote-engine.py's startup NOTE names every option the panel overwrites, Premove included ----
// (the real remote_engine_options() from popup.js gives the keys; the real PANEL_SETS + panel_owned() from remote-engine.py judge them)
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pyRun = (args, opts) => new Promise(res => require('child_process').execFile('python3', args,
        Object.assign({encoding: 'utf8', timeout: 60000}, opts),
        (e, stdout, stderr) => res({error: e && e.code === 'ENOENT' ? e : null, status: e ? e.code : 0, stdout, stderr})));
    const popup = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const start = popup.indexOf('function remote_engine_options() {');
    const end = popup.indexOf('\n}\n', start) + 3;
    const keys = new Set();
    // the Remote engine is neither a Skill nor a Rodent engine, so those keys never ride along; both Elo states are walked
    for (const elo of [0, 1800]) {
        const ctx = {config: {memory: 64, threads: 2, premove: false, variant: 'chess', engine: 'remote', elo},
            effective_multipv: () => 3, NO_ELO_ENGINES: [], ELO_RANGE: {}, engine_elo: () => elo, SKILL_ENGINES: [], RODENT_ENGINES: []};
        vm.createContext(ctx);
        vm.runInContext(popup.slice(start, end) + '\nthis.out = remote_engine_options();', ctx);
        Object.keys(ctx.out).forEach(k => keys.add(k));
    }
    ok('REMOTE-1 (3.1.337): the panel always sends Premove to the remote engine', keys.has('Premove'), [...keys]);
    const py = `import ast, json, sys
tree = ast.parse(open(sys.argv[1], encoding='utf-8-sig').read())
body = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name == 'panel_owned')
        or (isinstance(n, ast.Assign) and any(getattr(t, 'id', None) == 'PANEL_SETS' for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=body, type_ignores=[]), sys.argv[1], 'exec'), ns)
print(json.dumps(ns['panel_owned'](json.loads(sys.argv[2]))))`;
    const cli = [...keys].map(k => k + ':1').concat(['SyzygyPath:C:\\syzygy', 'premove:true']);
    const r = await pyRun(['-I', '-B', '-c', py, ROOT + '/src/scripts/remote-engine.py', JSON.stringify(cli)]);
    if (r.error) console.log('ok   REMOTE-1 (3.1.337): skipped (no python3 here)');
    else {
        let res = null; try { res = JSON.parse(r.stdout); } catch (e) { res = [(r.stderr || '').slice(-300)]; }
        const missing = [...keys].filter(k => !(res || []).includes(k));
        ok('REMOTE-1 (3.1.337): every key remote_engine_options() sends is named in the startup NOTE (Premove included)', missing.length === 0, {missing, res});
        ok('REMOTE-1 (3.1.337): ...matched case-insensitively as typed, and an engine-only option like SyzygyPath is not',
           Array.isArray(res) && res.includes('premove') && !res.includes('SyzygyPath'), res);
    }
    const src = fs.readFileSync(ROOT + '/src/scripts/remote-engine.py', 'utf8');
    const header = src.slice(0, src.indexOf('\nimport '));
    ok('REMOTE-1 (3.1.337): the file header names Premove as one the extension sets itself', /Premove/.test(header), header.slice(-400));
})();
(() => {
    // POPUPHTML-1: a language load must not write "No Chess Game Detected" over a live status line,
    // and the idle line must still follow the language. Runs the real i18n.js apply() against the
    // real #game-detection markup, and the real apply_language() / set_detection_status().
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const tag = (html.match(/<div[^>]*id="game-detection"[^>]*>/) || [''])[0];
    const markupKey = (tag.match(/data-i18n="([^"]+)"/) || [])[1];
    const fnOf = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const idleA = psrc.indexOf('const IDLE_DETECTION_EN');
    const idleSrc = idleA < 0 ? 'function paint_idle_detection() {}' : psrc.slice(idleA, psrc.indexOf('\n}\n', idleA) + 3);
    // A minimal DOM: one element whose data-i18n comes from the real markup, a single text node
    // (what an innerText write leaves behind).
    const mk = () => {
        const text = {nodeType: 3, textContent: 'No Chess Game Detected'};
        const cls = new Set();
        const el = {dataset: markupKey ? {i18n: markupKey} : {}, firstElementChild: null,
            classList: {add: (k) => cls.add(k), remove: (k) => cls.delete(k), contains: (k) => cls.has(k)},
            get childNodes() { return [text]; },
            get textContent() { return text.textContent; }, set textContent(v) { text.textContent = String(v); },
            get innerText() { return text.textContent; }, set innerText(v) { text.textContent = String(v); }};
        return el;
    };
    const run = (lang, steps) => {
        const el = mk();
        const root = {getElementById: (id) => id === 'game-detection' ? el : null,
            querySelectorAll: (sel) => (sel === '[data-i18n]' && el.dataset.i18n) ? [el] : []};
        const c = vm.createContext({});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        c.MephistoI18n.setFallback(en);
        c.MephistoI18n.setStrings(lang, lang === 'de' ? de : en);
        Object.assign(c, {PANEL_ROOT: root, config: {variant: 'chess'}, CHESSJS_VARIANTS: ['chess']});
        vm.runInContext(`const i18n = (k, d, v) => MephistoI18n.t(k, d, v);
            function sync_elo_slider() {} function annotate_hotkey_labels() {} function repaint_turn_switch() {}
            function update_snap_follow_button() {} function update_best_move_suffix() {} function show_maia2_oppo_source() {}
            function repaint_setup_fen_msg() {} function update_evaluation() {} var last_eval_string = null;
            ${idleSrc}${fnOf('apply_language')}${fnOf('set_detection_status')}${fnOf('show_detection')}${fnOf('variant_label')}`, c);
        steps(c);
        return el.textContent;
    };
    const live = 'Game detected on lichess.org';
    const afterSwitch = run('de', (c) => { c.set_detection_status(live); c.apply_language(); });
    ok('POPUPHTML-1 (3.1.337): a language change keeps a live status line instead of writing "No Chess Game Detected" over it',
       afterSwitch === live, afterSwitch);
    const afterEn = run('en', (c) => { c.set_detection_status(live); c.apply_language(); });
    ok('POPUPHTML-1 (3.1.337): the same holds when the loaded language is English', afterEn === live, afterEn);
    const idle = run('de', (c) => { c.apply_language(); });
    ok('POPUPHTML-1 (3.1.337): an idle status line still follows the language', idle === de['panel.no_chess_game_detected'], idle);
    const twice = run('en', (c) => { c.MephistoI18n.setStrings('de', de); c.apply_language(); c.MephistoI18n.setStrings('en', en); c.apply_language(); });
    ok('POPUPHTML-1 (3.1.337): an idle line translated once follows a second language change back', twice === 'No Chess Game Detected', twice);
})();
(() => {
    // POPUPHTML-2: the calibrate and engine "Tap to apply" notices live in the game page, where
    // href="#" is the game's own URL, so a middle-click or "Open link in new tab" opened the game a
    // second time and applied nothing. They carry no href now; Enter and Space still apply them.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    for (const id of ['calibrate-notice', 'engine-notice', 'update-notice']) {
        const tag = (html.match(new RegExp(`<a[^>]*id="${id}"[^>]*>`)) || [''])[0];
        ok(`POPUPHTML-2 (3.1.337): #${id} has no href for a middle-click to open`, tag && !/\shref=/.test(tag), tag);
    }
    for (const id of ['calibrate-notice', 'engine-notice']) {
        const tag = (html.match(new RegExp(`<a[^>]*id="${id}"[^>]*>`)) || [''])[0];
        ok(`POPUPHTML-2 (3.1.337): #${id} stays a focusable button (role="button" tabindex="0")`,
           /\srole="button"/.test(tag) && /\stabindex="0"/.test(tag), tag);
    }
    const fnOf = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return ''; } };
    const mkEl = () => { const el = {hidden: true, textContent: '', click() { el.onclick && el.onclick({preventDefault() {}}); }}; return el; };
    const key = (el, k) => { let prevented = false; el.onkeydown && el.onkeydown({key: k, currentTarget: el, preventDefault() { prevented = true; }}); return prevented; };

    // engine notice: Enter / Space drive the dropdown's change, other keys do nothing
    {
        const el = mkEl(), changes = [];
        const sel = {value: 'sf18', options: [{value: 'sf18', textContent: 'Stockfish 18'}, {value: 'sf18-lite', textContent: 'Stockfish 18 Lite'}],
            dispatchEvent: (ev) => changes.push(sel.value)};
        const c = vm.createContext({PANEL_ROOT: {getElementById: (id) => id === 'engine-notice' ? el : id === 'qs_engine' ? sel : null},
            config: {engine: 'sf18'}, navigator: {hardwareConcurrency: 2}, Event: class { constructor(t) { this.type = t; } }});
        vm.runInContext(fnOf('show_engine_advice') + fnOf('notice_key'), c);
        c.show_engine_advice({engine: 'sf18-lite', why: 'small', currentNps: 300000, candidateNps: 900000});
        const tabbed = key(el, 'Tab');
        ok('POPUPHTML-2 (3.1.337): Tab on the engine notice is left alone', !tabbed && changes.length === 0 && !el.hidden, {tabbed, changes});
        const entered = key(el, 'Enter');
        ok('POPUPHTML-2 (3.1.337): Enter on the engine notice switches the engine', entered && changes.join() === 'sf18-lite' && el.hidden, {entered, changes, hidden: el.hidden});
    }
    // calibrate notice: Space applies the measured search time
    {
        const el = mkEl(), sets = {};
        const box = {value: 1000};
        const flags = {calibrate_pending: 'true'};
        const c = vm.createContext({PANEL_ROOT: {getElementById: (id) => id === 'calibrate-notice' ? el : id === 'qs_search' ? box : null},
            config: {compute_time: 1000, search_mode: 'time'},
            MephistoConfig: {get: (k) => flags[k], set: (k, v) => { sets[k] = v; }},
            push_config: () => {}, console: {log() {}}});
        const a = psrc.indexOf('const CALIBRATION_SAMPLES');
        const consts = psrc.slice(psrc.lastIndexOf('\n', psrc.indexOf('CALIBRATION_TARGET_NODES =')) + 1, psrc.indexOf('\n', psrc.indexOf('CALIBRATION_TARGET_NODES =')) + 1);
        vm.runInContext(consts + psrc.slice(a, psrc.indexOf('\n}\n', psrc.indexOf('function maybe_suggest_calibration(')) + 3) + fnOf('notice_key'), c);
        for (let i = 0; i < 8; i++) c.record_nps_sample(20e6, {});   // fast machine, 8 searches: a much shorter search time
        const shown = !el.hidden;
        const spaced = key(el, ' ');
        ok('POPUPHTML-2 (3.1.337): Space on the calibrate notice applies the measured search time',
           shown && spaced && el.hidden && sets.calibrated === 'true' && sets.compute_time !== undefined && box.value !== 1000,
           {shown, spaced, hidden: el.hidden, sets, box: box.value});
    }
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Specificity per Selectors 4 (same helper as the 3.1.335 CSS checks).
    const spec = (sel) => {
        let a = 0, b = 0, c = 0, i = 0;
        const arg = () => { let d = 1, s = ++i; while (d) { i++; if (sel[i] === '(') d++; else if (sel[i] === ')') d--; } const t = sel.slice(s, i); i++; return t; };
        const max = (list) => list.split(',').map(spec).reduce((m, x) => (x[0] - m[0] || x[1] - m[1] || x[2] - m[2]) > 0 ? x : m, [0, 0, 0]);
        while (i < sel.length) {
            const ch = sel[i];
            if (ch === '#') { a++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '.') { b++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '[') { b++; while (sel[i] !== ']') i++; i++; }
            else if (ch === ':' && sel[i + 1] === ':') { c++; i += 2; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === ':') { i++; let n = ''; while (/[\w-]/.test(sel[i] || '')) n += sel[i++];
                if (sel[i] === '(') { const t = arg(); if (/^(is|not|has|matches)$/.test(n)) { const m = max(t); a += m[0]; b += m[1]; c += m[2]; } else if (n !== 'where') b++; }
                else b++; }
            else if (/[a-zA-Z]/.test(ch)) { c++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else i++;
        }
        return [a, b, c];
    };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const gt = (x, y, later) => (x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (later ? 1 : -1)) > 0;
    const rs = rules(fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8'));
    // Materialize loads after popup.css and sets .btn-flat { color: #343434 } on the element, so each
    // button needs its own colour rule that outranks (0,1,0); an inherited body colour does not count.
    const btnFlat = spec('.btn-flat');
    for (const id of ['#setup_fen_flip', '#snap_follow']) {
        const r = rs.find(x => x.sels.includes(id) && /(^|;|\s)color:\s*var\(--mp-(dim|text)\)/.test(x.body));
        ok(`CSS-1 (3.1.337): ${id} has a theme-token colour that beats Materialize's .btn-flat #343434`, !!r && gt(spec(id), btnFlat, true), r && r.body.trim());
    }
    const plain = rs.find(x => x.sels.includes('#snap_follow') && /color:/.test(x.body));
    const fol = rs.find(x => x.sels.includes('#snap_follow.following'));
    const dfol = rs.find(x => x.sels.includes('body.mephisto-dark #snap_follow.following'));
    ok('CSS-1 (3.1.337): the following state still outranks the plain colour (light and dark)',
       !!plain && !!fol && !!dfol && gt(spec('#snap_follow.following'), spec('#snap_follow'), fol.at > plain.at)
       && gt(spec('body.mephisto-dark #snap_follow.following'), spec('#snap_follow'), dfol.at > plain.at));
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const rs = rules(css);
    // every arrow overlay popup.html stacks over the board's box
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const layers = [...new Set([...html.matchAll(/id="([\w-]+-annotations)"/g)].map(m => '#' + m[1]))];
    ok('CSS-2 (3.1.337): the board arrow layers are found', layers.length >= 4 && layers.includes('#book-annotations'), layers);
    const hide = rs.find(r => r.sels.includes('body.mephisto-compact #board') && /display:\s*none\s*!important/.test(r.body));
    ok('CSS-2 (3.1.337): the compact hide list is found', !!hide);
    if (!hide) return;
    const missing = layers.filter(l => !hide.sels.includes('body.mephisto-compact ' + l));
    ok('CSS-2 (3.1.337): compact hides every arrow layer, Explorer book arrows included', missing.length === 0, missing);
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Specificity per Selectors 4 (same helper as the 3.1.335 CSS checks).
    const spec = (sel) => {
        let a = 0, b = 0, c = 0, i = 0;
        const arg = () => { let d = 1, s = ++i; while (d) { i++; if (sel[i] === '(') d++; else if (sel[i] === ')') d--; } const t = sel.slice(s, i); i++; return t; };
        const max = (list) => list.split(',').map(spec).reduce((m, x) => (x[0] - m[0] || x[1] - m[1] || x[2] - m[2]) > 0 ? x : m, [0, 0, 0]);
        while (i < sel.length) {
            const ch = sel[i];
            if (ch === '#') { a++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '.') { b++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === '[') { b++; while (sel[i] !== ']') i++; i++; }
            else if (ch === ':' && sel[i + 1] === ':') { c++; i += 2; while (/[\w-]/.test(sel[i] || '')) i++; }
            else if (ch === ':') { i++; let n = ''; while (/[\w-]/.test(sel[i] || '')) n += sel[i++];
                if (sel[i] === '(') { const t = arg(); if (/^(is|not|has|matches)$/.test(n)) { const m = max(t); a += m[0]; b += m[1]; c += m[2]; } else if (n !== 'where') b++; }
                else b++; }
            else if (/[a-zA-Z]/.test(ch)) { c++; while (/[\w-]/.test(sel[i] || '')) i++; }
            else i++;
        }
        return [a, b, c];
    };
    const rules = (css) => { css = css.replace(/\/\*[\s\S]*?\*\//g, ''); const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
        while ((m = re.exec(css))) out.push({ sels: m[1].trim().replace(/^@[^{]*$/, '').split(',').map(s => s.trim()), body: m[2], at: m.index }); return out; };
    const gt = (x, y, later) => (x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (later ? 1 : -1)) > 0;
    const rs = rules(fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8'));
    const ring = rs.find(r => r.sels.includes('#quick-settings input[type="range"]:focus-visible') && /outline:\s*1px solid/.test(r.body));
    ok('CSS-3 (3.1.337): the slider focus ring rule is found', !!ring);
    if (!ring) return;
    const rsp = spec('#quick-settings input[type="range"]:focus-visible');
    // The sliders are input.browser-default[type=range]; in dark mode body carries .mephisto-dark.
    // A focus rule that matches them (no :not([type=range])) and removes the outline must not outrank the ring.
    const killers = [];
    for (const r of rs) {
        if (r === ring || !/outline:\s*(none|0)\b/.test(r.body)) continue;
        for (const s of r.sels) {
            if (!/#quick-settings/.test(s) || !/:focus/.test(s) || !/\binput\b/.test(s)) continue;
            if (/:not\(\[type=["']?range["']?\]\)/.test(s) || /type=["']?(number|text)/.test(s)) continue;
            if (gt(spec(s), rsp, r.at > ring.at)) killers.push(s);
        }
    }
    ok('CSS-3 (3.1.337): no focus rule matching the sliders removes their ring (dark mode included)', killers.length === 0, killers);
    const dark = rs.find(r => r.sels.some(s => /^body\.mephisto-dark #quick-settings input\.browser-default.*:focus$/.test(s)));
    ok('CSS-3 (3.1.337): number fields still get the accent border on focus in dark mode',
       !!dark && /border-color:\s*var\(--mp-on\)/.test(dark.body), dark && dark.sels);
})();
// G1 harness: slices the REAL top-level functions/declarations of popup.js by name into a fresh
// context with the real chess.js, so every check below runs the shipped code, not a retyped copy.
const G1 = (() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const chessSrc = fs.readFileSync(ROOT + '/lib/chess.js', 'utf8');
    const fn = (name) => {
        const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(src);
        if (!m) throw new Error('G1: no function ' + name);
        const line = src.slice(m.index, src.indexOf('\n', m.index) + 1);
        const depth = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
        if (depth === 0 && line.includes('{')) return line;   // a one-line function
        return src.slice(m.index, src.indexOf('\n}\n', m.index) + 3);
    };
    const decl = (name) => {
        const m = new RegExp(`^(?:const|let) ${name}\\b`, 'm').exec(src);
        if (!m) throw new Error('G1: no declaration ' + name);
        const firstLine = src.slice(m.index, src.indexOf('\n', m.index));
        if (/\(\(\) => \{$/.test(firstLine)) return src.slice(m.index, src.indexOf('\n})();\n', m.index) + 6);
        const end = /;[ \t]*(?:\/\/[^\n]*)?\n/g;
        end.lastIndex = m.index;
        const e = end.exec(src);
        return src.slice(m.index, e.index + 1) + '\n';
    };
    // parts: 'name' = a function, '=NAME' = a top-level const/let; pre = stubs run first
    const make = (parts, pre = '', globals = {}) => {
        const c = vm.createContext({console: {log() {}, warn() {}, error() {}}, ...globals});
        c.self = c;
        vm.runInContext(chessSrc, c);
        vm.runInContext(pre + '\n' + parts.map(p => p.startsWith('=') ? decl(p.slice(1)) : fn(p)).join('\n'), c);
        return c;
    };
    const run = (c, code) => vm.runInContext(code, c);
    return {ok, fn, decl, make, run};
})();

// ---- G1: FEN helpers: flip_fen_turn, rotate_fen_180, rotate_square_180, expand_placement, puzzle_key, piece_count ----
{
    const {ok, make, run} = G1;
    const c = make(['flip_fen_turn', 'rotate_fen_180', 'rotate_square_180', 'expand_placement', 'puzzle_key', 'piece_count']);
    ok('G1: flip_fen_turn hands the move to the other side and drops the ep square',
        run(c, `flip_fen_turn('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2')`)
            === 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2');
    ok('G1: flip_fen_turn on a placement+turn-only FEN flips the turn and adds nothing',
        run(c, `flip_fen_turn('8/8/8/8/8/8/8/K6k b')`) === '8/8/8/8/8/8/8/K6k w');
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq e3 0 1';
    ok('G1: rotate_fen_180 turns the board round and clears castling + ep',
        run(c, `rotate_fen_180(${JSON.stringify(start)})`) === 'RNBKQBNR/PPPPPPPP/8/8/8/8/pppppppp/rnbkqbnr w - - 0 1',
        run(c, `rotate_fen_180(${JSON.stringify(start)})`));
    ok('G1: rotate_fen_180 twice is the original placement',
        run(c, `rotate_fen_180(rotate_fen_180('r3k2r/8/2n5/8/8/5N2/8/R3K2R b KQkq - 3 9'))`).split(' ')[0] === 'r3k2r/8/2n5/8/8/5N2/8/R3K2R');
    ok('G1: rotate_fen_180 hands back a placement that is not 64 squares unchanged',
        run(c, `rotate_fen_180('8/8/8 w - - 0 1')`) === '8/8/8 w - - 0 1');
    ok('G1: rotate_fen_180 never throws on junk', run(c, `rotate_fen_180(null)`) === null);
    ok('G1: rotate_square_180 maps a1<->h8 and c6<->f3',
        run(c, `[rotate_square_180('a1'), rotate_square_180('h8'), rotate_square_180('c6'), rotate_square_180('f3')].join()`) === 'h8,a1,f3,c6');
    ok('G1: rotate_square_180 leaves a non-square as it is',
        run(c, `[rotate_square_180('z9'), rotate_square_180(''), rotate_square_180(null)].map(String).join()`) === 'z9,,null');
    ok('G1: expand_placement is 64 chars with dots for empties',
        run(c, `expand_placement('8/8/8/8/8/8/8/K6k w - - 0 1')`) === '.'.repeat(56) + 'K......k');
    ok('G1: expand_placement refuses 7 ranks and an overfull rank',
        run(c, `[expand_placement('8/8/8/8/8/8/8'), expand_placement('9/8/8/8/8/8/8/8')].map(String).join()`) === 'null,null');
    ok('G1: puzzle_key is placement + side to move, defaulting to w',
        run(c, `[puzzle_key('8/8/8/8/8/8/8/K6k b - - 3 40'), puzzle_key('8/8/8/8/8/8/8/K6k')].join('|')`) === '8/8/8/8/8/8/8/K6k b|8/8/8/8/8/8/8/K6k w');
    ok('G1: piece_count counts both colours, kings included',
        run(c, `[piece_count(${JSON.stringify(start)}), piece_count('8/8/8/8/8/8/8/K6k w - - 0 1')].join()`) === '32,2');
}

// ---- G1: strength dials: elo_stops, engine_elo, clamp_compute_time ----
{
    const {ok, make, run} = G1;
    const c = make(['=ELO_RANGE', '=FULL_STRENGTH_ELO', 'elo_stops', 'engine_elo', 'clamp_compute_time'],
        `var config = {engine: 'stockfish-18-nnue', elo: 0};`);
    const sf = run(c, `elo_stops('stockfish-18-nnue')`);
    ok('G1: elo_stops starts at Off, walks 50s from the floor, keeps the true max, ends at 3200',
        sf[0] === 0 && sf[1] === 1320 && sf[2] === 1370 && sf[sf.length - 2] === 3190 && sf[sf.length - 1] === 3200 && sf.length === 41, sf.length);
    const unk = run(c, `elo_stops('no-such-engine')`);
    ok('G1: elo_stops of an unknown engine is the modern Stockfish range', unk[1] === 1320 && unk[unk.length - 2] === 3190);
    const rd = run(c, `elo_stops('rodent-native')`);
    ok('G1: elo_stops for Rodent ends 2750, 2800, 3200', rd.slice(-3).join() === '2750,2800,3200');
    ok('G1: engine_elo brings a cap below the floor up to it and rounds',
        run(c, `config.elo = 100; const a = engine_elo(); config.elo = 1500.6; const b = engine_elo(); config.elo = 9999; const d = engine_elo(); [a, b, d].join()`) === '1320,1501,3190');
    ok('G1: engine_elo uses the selected engine\'s own range (SF 11 floor 1350, ceiling 2850)',
        run(c, `config.engine = 'stockfish-11-hce'; config.elo = 1000; const x = engine_elo(); config.elo = 3000; const y = engine_elo(); config.engine = 'stockfish-18-nnue'; [x, y].join()`) === '1350,2850');
    ok('G1: engine_elo hands back a non-numeric cap unchanged',
        run(c, `config.elo = 'abc'; const r = engine_elo(); config.elo = 0; r`) === 'abc');
    ok('G1: clamp_compute_time floors at 50 and reads junk as the floor',
        run(c, `[clamp_compute_time(0), clamp_compute_time(49), clamp_compute_time('300'), clamp_compute_time('x'), clamp_compute_time(-9)].join()`) === '50,50,300,50,50');
}

// ---- G1: step_number_input steps by the input's own step inside its own bounds ----
{
    const {ok, make} = G1;
    const events = [];
    const c = make(['step_number_input'], '', {Event: class { constructor(t, o) { this.type = t; this.bubbles = o?.bubbles; } }});
    const input = (value, step, min, max) => ({value, step, min, max, dispatchEvent(e) { events.push(e.type + ':' + e.bubbles); }});
    const a = input('5', '2', '0', '10');
    ok('G1: step_number_input adds one step and fires a bubbling change', c.step_number_input(a, 1) === '7' && events.join() === 'change:true', events);
    ok('G1: step_number_input clamps at max', c.step_number_input(input('9', '2', '0', '10'), 1) === '10');
    ok('G1: step_number_input clamps at min going down', c.step_number_input(input('1', '2', '0', '10'), -1) === '0');
    ok('G1: step_number_input with no step/min/max steps by 1, unbounded',
        c.step_number_input(input('-3', '', '', ''), -1) === '-4' && c.step_number_input(input('7', undefined, null, undefined), 1) === '8');
    ok('G1: step_number_input reads a junk value as 0', c.step_number_input(input('abc', '5', '', '100'), 1) === '5');
}

// ---- G1: nps_is_trustworthy / format_nps (and group_digits, which it shares with the explorer counts) ----
{
    const {ok, make, run} = G1;
    const c = make(['=NPS_MIN_MS', '=NPS_MAX', 'nps_is_trustworthy', 'group_digits', 'format_nps']);
    ok('G1: nps is trusted once nodes/nps reaches 50 ms', run(c, `nps_is_trustworthy({nps: 1000000, nodes: 50000})`) === true);
    ok('G1: nps below 50 ms of search is the divide-by-zero artifact', run(c, `nps_is_trustworthy({nps: 843779000, nodes: 843779})`) === false);
    ok('G1: nps over 30M is refused even with no node count', run(c, `nps_is_trustworthy({nps: 30000001})`) === false);
    ok('G1: nps with no node count stands on the cap alone', run(c, `nps_is_trustworthy({nps: 2500000})`) === true);
    ok('G1: zero, negative and missing nps are never trusted',
        run(c, `[nps_is_trustworthy({nps: 0, nodes: 5}), nps_is_trustworthy({nps: -1}), nps_is_trustworthy({})].join()`) === 'false,false,false');
    ok('G1: format_nps groups Swiss-style', run(c, `format_nps(1019100)`) === "1'019'100 NPS");
    ok('G1: format_nps rounds and is blank for nothing',
        run(c, `[format_nps(999.6), format_nps(0), format_nps(NaN), format_nps(-5)].join('|')`) === "1'000 NPS|||");
}

// ---- G1: material_balance / material_label / heat_tint ----
{
    const {ok, make, run} = G1;
    const c = make(['=MATERIAL_VALUE', 'material_balance', 'material_label', '=HEAT_CAP', 'heat_tint']);
    ok('G1: material_balance: White a bishop and pawn for a knight is +1, named per side',
        JSON.stringify(run(c, `material_balance(['wK', 'bK', 'wB', 'wP', 'bN'])`)) === '{"diff":1,"white":"B+P","black":"N"}');
    ok('G1: material_balance counts multiples and ignores kings and junk',
        JSON.stringify(run(c, `material_balance(['wK', 'bK', 'bP', 'bP', 'bP', 'xQ', 'w', 'bZ'])`)) === '{"diff":-3,"white":"","black":"3P"}');
    ok('G1: material_label: even material with different pieces says both sides',
        run(c, `material_label(['wB', 'bN'])`) === 'Material = (B vs N)');
    ok('G1: material_label: one-sided extra has no "vs"', run(c, `material_label(['wQ'])`) === 'Material +9 (Q)');
    ok('G1: material_label: identical material is a bare "="', run(c, `material_label(['wK', 'bK'])`) === 'Material =');
    ok('G1: heat_tint: blue for White, red for Black, capped at 3',
        run(c, `[heat_tint(1), heat_tint(-2), heat_tint(7), heat_tint(0)].map(String).join('|')`)
            === 'rgba(33, 150, 243, 0.15)|rgba(229, 57, 53, 0.30)|rgba(33, 150, 243, 0.45)|null');
}

// ---- G1: arrow colours: palette_color, user_color, shade_hex, forced_ramp, line_color ----
{
    const {ok, make, run} = G1;
    const c = make(['=LINE_COLORS', '=FORCED_COLORS_OURS', '=FORCED_COLORS_THEIRS', '=HEX_COLOR_RE',
                    'palette_color', 'user_color', 'shade_hex', 'forced_ramp', 'line_color'],
        `var config = {arrow_palette: 'default', arrow_color_line1: '#123456', arrow_color_forced_ours: '#ff0000', arrow_color_line5: 'junk'};
         var MephistoConfig = {ARROW_COLORBLIND: {arrow_color_line1: '#abcdef'}};`);
    ok('G1: the default palette ignores stored custom colours', run(c, `line_color(0)`) === '#0a5bd3');
    ok('G1: line_color past the fifth line keeps the fifth colour', run(c, `line_color(9)`) === '#9333ea');
    ok('G1: the custom palette uses a stored valid colour',
        run(c, `config.arrow_palette = 'custom'; const r = line_color(0); r`) === '#123456');
    ok('G1: the custom palette falls back on a junk colour', run(c, `line_color(4)`) === '#9333ea');
    ok('G1: the colour-blind palette reads its own table, not the stored keys',
        run(c, `config.arrow_palette = 'colorblind'; const r2 = [line_color(0), line_color(1)].join(); r2`) === '#abcdef,#0f9d58');
    ok('G1: palette_color with no config at all is empty', run(c, `const sv = config; config = null; const r3 = palette_color('arrow_color_line1'); config = sv; r3`) === '');
    ok('G1: shade_hex darkens each channel by the fraction', run(c, `shade_hex('#ff8040', 0.5)`) === '#804020');
    ok('G1: forced_ramp: shipped ramps by default',
        run(c, `config.arrow_palette = 'default'; forced_ramp(true).join() + '|' + forced_ramp(false).join()`)
            === '#d81b8c,#c01578,#a81064|#00a693,#00907f,#007a6b');
    ok('G1: forced_ramp: a custom base darkens 14% and 28%',
        run(c, `config.arrow_palette = 'custom'; forced_ramp(true).join()`) === '#ff0000,#db0000,#b80000');
}

// ---- G1: analysis_limit_value / analysis_go_args / searching_by_depth ----
{
    const {ok, make, run} = G1;
    const c = make(['=ANALYSIS_LIMIT_MAX', 'analysis_limit_value', 'analysis_go_args', 'searching_by_depth'],
        `var config = {analysis_limit_mode: 'time', analysis_limit: 61, search_mode: 'time', compute_depth: 16};`);
    ok('G1: position 61 (and junk) is no limit in every mode',
        run(c, `[analysis_limit_value('time', 61), analysis_limit_value('depth', 99), analysis_limit_value('nodes', 'x')].map(String).join()`) === 'null,null,null');
    ok('G1: time is whole seconds in ms, depth is plies, clamped at 1; 0 clamps to 1 like the slider',
        run(c, `[analysis_limit_value('time', 5), analysis_limit_value('depth', -3), analysis_limit_value('time', 1.4), String(analysis_limit_value('depth', 0))].join()`) === '5000,1,1000,1');
    ok('LIMIT-ZERO: only a missing or non-numeric position is no limit; a stored 0 is position 1 in every mode',
        run(c, `[analysis_limit_value('time', 0), analysis_limit_value('depth', '0'), analysis_limit_value('nodes', 0), analysis_limit_value('time', null), analysis_limit_value('time', undefined), analysis_limit_value('time', ''), analysis_limit_value('time', -Infinity), analysis_limit_value('time', Infinity)].map(String).join()`) === '1000,1,1000000,null,null,null,1000,null');
    ok('G1: nodes are log-spaced 1M..1B',
        run(c, `[analysis_limit_value('nodes', 1), analysis_limit_value('nodes', 60), analysis_limit_value('nodes', 30)].join()`) === '1000000,1000000000,' + Math.round(1e6 * Math.pow(1000, 29 / 59)));
    ok('G1: analysis_go_args: infinite is null, else the unit of the mode',
        run(c, `const out = [String(analysis_go_args())]; config.analysis_limit = 10; out.push(analysis_go_args());
               config.analysis_limit_mode = 'depth'; out.push(analysis_go_args()); config.analysis_limit_mode = 'nodes'; config.analysis_limit = 1; out.push(analysis_go_args()); out.join('|')`)
            === 'null|movetime 10000|depth 10|nodes 1000000');
    ok('G1: searching_by_depth needs depth mode AND a positive depth',
        run(c, `const sd = [searching_by_depth()]; config.search_mode = 'depth'; sd.push(searching_by_depth()); config.compute_depth = 0; sd.push(searching_by_depth()); sd.join()`) === 'false,true,false');
}

// ---- G1: pv_moves / esc_html / download_progress_text ----
{
    const {ok, make, run} = G1;
    const c = make(['pv_moves', '=esc_html', 'download_progress_text']);
    ok('G1: pv_moves splits a WASM string and stringifies a native list',
        JSON.stringify(run(c, `[pv_moves('e2e4 e7e5'), pv_moves(['g1f3', 5]), pv_moves(null), pv_moves('')]`)) === '[["e2e4","e7e5"],["g1f3","5"],[""],[""]]');
    ok('G1: esc_html escapes the five markup characters and blanks null',
        run(c, `esc_html('<a href="x">&\\'</a>') + '|' + esc_html(null) + '|' + esc_html(0)`) === '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;||0');
    ok('G1: download_progress_text reads the host line as percent and MB',
        run(c, `download_progress_text('info string mephisto-download nn-abc.nnue 49250000 98500000')`) === 'Downloading nn-abc.nnue: 50% of 98.5 MB (first use only)');
    ok('G1: download_progress_text with a zero total says 0%',
        run(c, `download_progress_text('info string mephisto-download f.onnx 5 0')`) === 'Downloading f.onnx: 0% of 0.0 MB (first use only)');
    ok('G1: download_progress_text is null for anything else',
        run(c, `[download_progress_text('info depth 3'), download_progress_text({}), download_progress_text('info string mephisto-download x 1')].map(String).join()`) === 'null,null,null');
}

// ---- G1: illegal_scrape_reason / is_legal_position ----
{
    const {ok, make, run} = G1;
    const c = make(['illegal_scrape_reason', 'is_legal_position'], `var config = {variant: 'chess'};`);
    ok('G1: a horde-shaped board in standard chess is called a variant',
        run(c, `illegal_scrape_reason('rnbqkbnr/pppppppp/8/1PP2PP1/PPPPPPPP/PPPPPPPP/PPPPPPPP/PPPPPPPP w kq - 0 1')`).startsWith('That position is not legal in standard chess'));
    ok('G1: an ordinary bad read is called a half-drawn board',
        run(c, `illegal_scrape_reason('8/8/8/8/8/8/P7/K6k w - - 0 1')`).startsWith('The position read off the board was not legal'));
    ok('G1: with a variant set, a no-king board is not blamed on the variant',
        run(c, `config.variant = 'antichess'; const r = illegal_scrape_reason('8/8/8/8/8/8/8/8 w - - 0 1'); config.variant = 'chess'; r`).startsWith('The position read off'));
    ok('G1: is_legal_position accepts the start position', run(c, `is_legal_position('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')`) === true);
    ok('G1: is_legal_position refuses the side not to move in check',
        run(c, `is_legal_position('4k3/8/8/8/8/8/8/4KR2 w - - 0 1')`) === true
        && run(c, `is_legal_position('4k3/4R3/8/8/8/8/8/4K3 w - - 0 1')`) === false);
    ok('G1: is_legal_position refuses a pawn on the back rank and nine pawns',
        run(c, `[is_legal_position('P3k3/8/8/8/8/8/8/4K3 w - - 0 1'), is_legal_position('4k3/8/8/8/P7/PPPPPPPP/8/4K3 w - - 0 1')].join()`) === 'false,false');
    ok('G1: is_legal_position refuses a castling right with no rook behind it',
        run(c, `[is_legal_position('4k3/8/8/8/8/8/8/4K2R w K - 0 1'), is_legal_position('4k3/8/8/8/8/8/8/4K3 w K - 0 1'), is_legal_position('4k3/8/8/8/8/8/8/4K2R w X - 0 1')].join()`) === 'true,false,false');
    ok('G1: is_legal_position refuses two white kings in standard chess',
        run(c, `is_legal_position('4k3/8/8/8/8/8/8/K3K3 w - - 0 1')`) === false);
}

// ---- G1: variant_result reads a finished variant game off the board ----
{
    const {ok, make, run} = G1;
    const c = make(['variant_result']);
    const vr = (fen, v, sf, mv) => JSON.stringify(run(c, `variant_result(${JSON.stringify(fen)}, ${JSON.stringify(v)}, ${JSON.stringify(sf ?? null)}, ${JSON.stringify(mv ?? '')})`));
    ok('G1: variant_result is null for standard chess and chess960', vr('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'chess') === 'null' && vr('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'fischerandom') === 'null');
    ok('G1: kingofthehill: a king on d4 has won', vr('4k3/8/8/8/3K4/8/8/8 b - - 0 1', 'kingofthehill') === '{"winner":"w","reason":"king_centre"}', vr('4k3/8/8/8/3K4/8/8/8 b - - 0 1', 'kingofthehill'));
    ok('G1: kingofthehill: a king on c4 has not', vr('4k3/8/8/8/2K5/8/8/8 b - - 0 1', 'kingofthehill') === 'null');
    ok('G1: 3check: the FEN counter field decides', vr('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1 +3+0', '3check') === '{"winner":"w","reason":"three_checks"}');
    ok('G1: a junk position is not a verdict', vr('not a fen', 'atomic') === 'null');
}

// ---- G1: tablebase helpers: tb_show*, tablebase_pick, tablebase_category_for_us, tablebase_label ----
{
    const {ok, make, run} = G1;
    const c = make(['=TB_SHOW_MODES', 'tb_show', 'tb_show_tb', 'tb_show_engine', '=TABLEBASE_VARIANTS', 'tablebase_enabled',
                    'tablebase_pick', '=TB_FLIP', 'tablebase_category_for_us', 'tablebase_label'],
        `var config = {tablebase: true, variant: 'chess', tablebase_show: 'junk'}; var side = 'white'; var our_side = () => side;
         var last_eval = {fen: 'F w'}; var tablebase_data = null;`);
    ok('G1: tb_show reads an unknown mode as both', run(c, `tb_show()`) === 'both');
    ok('G1: tablebase_pick is null with nothing probed and with the toggle off',
        run(c, `const p0 = String(tablebase_pick('F w')); tablebase_data = {fen: 'F w', category: 'win', moves: [{uci: 'a7a8q'}]}; config.tablebase = false; const p1 = String(tablebase_pick('F w')); config.tablebase = true; p0 + ',' + p1`) === 'null,null');
    ok('G1: tablebase_pick is moves[0] when it is a move', run(c, `tablebase_pick('F w')`) === 'a7a8q');
    ok('G1: tablebase_pick: a WDL-only local answer outside a draw defers to the engine',
        run(c, `tablebase_data = {fen: 'F w', category: 'win', source: 'local', moves: [{uci: 'a7a8q'}, {uci: 'h1h2', dtz: 3}]}; String(tablebase_pick('F w'))`) === 'null');
    ok('G1: tablebase_pick: ...unless the top move mates, or the root is a draw',
        run(c, `tablebase_data.moves[0].checkmate = true; const m1 = tablebase_pick('F w'); delete tablebase_data.moves[0].checkmate; tablebase_data.category = 'draw'; [m1, tablebase_pick('F w')].join()`) === 'a7a8q,a7a8q');
    ok('G1: tb_show_engine: Tablebase-only hides the engine only where the tablebase answered',
        run(c, `config.tablebase_show = 'tablebase'; const e1 = tb_show_engine('F w'); const e2 = tb_show_engine('G w'); const t1 = tb_show_tb(); config.tablebase_show = 'engine'; [e1, e2, t1, tb_show_tb(), tb_show_engine('F w')].join()`) === 'false,true,true,false,true');
    ok('G1: tablebase_category_for_us flips the verdict on their move only',
        run(c, `[tablebase_category_for_us('win', 'x w'), tablebase_category_for_us('win', 'x b'), tablebase_category_for_us('cursed-win', 'x b'), tablebase_category_for_us('draw', 'x b'), tablebase_category_for_us('win', '')].join()`) === 'win,loss,blessed-loss,draw,win');
    ok('G1: tablebase_label counts mate in moves from a ply distance',
        run(c, `tablebase_data = {fen: 'F w', category: 'win', dtm: 25, dtz: 1, moves: []}; tablebase_label()`) === 'Tablebase: mate in 13');
    ok('G1: tablebase_label: no distance at all says the verdict bare, with the source',
        run(c, `tablebase_data = {fen: 'F w', category: 'loss', source: 'local', moves: []}; tablebase_label()`) === 'Tablebase: losing (local)');
    ok('G1: tablebase_label: DTZ only, from their side, flips to winning',
        run(c, `side = 'black'; tablebase_data = {fen: 'F w', category: 'loss', dtz: -7, moves: []}; const l = tablebase_label(); side = 'white'; l`) === 'Tablebase: winning, DTZ 7');
    ok('G1: tablebase_label is empty for another position',
        run(c, `last_eval.fen = 'G w'; const l2 = tablebase_label(); last_eval.fen = 'F w'; l2`) === '');
}

// ---- G1: tablebase_reason / why_text ----
{
    const {ok, make, run} = G1;
    const c = make(['tablebase_reason', '=WHY_KEY', 'why_text'], `var tablebase_data = null;`);
    const set = (root, moves) => run(c, `tablebase_data = {fen: 'P', category: ${JSON.stringify(root)}, moves: ${JSON.stringify(moves)}};`);
    set('win', [{uci: 'a', category: 'loss', dtm: -5}, {uci: 'b', category: 'loss', dtm: -9}, {uci: 'c', category: 'draw'}]);
    ok('G1: tablebase_reason: the quickest mate of several wins',
        run(c, `[tablebase_reason('P', 'a'), tablebase_reason('P', 'b'), tablebase_reason('P', 'c'), tablebase_reason('Q', 'a')].join('|')`) === 'fastest mate|keeps the win||');
    set('win', [{uci: 'a', category: 'loss', dtz: -5}, {uci: 'b', category: 'draw'}]);
    ok('G1: tablebase_reason: the only winning move', run(c, `tablebase_reason('P', 'a')`) === 'only move that wins');
    set('cursed-win', [{uci: 'a', category: 'blessed-loss', dtz: -2}, {uci: 'b', category: 'blessed-loss', dtz: -8}]);
    ok('G1: tablebase_reason: under a cursed win the blessed-loss children are the wins, by DTZ',
        run(c, `tablebase_reason('P', 'a') + '|' + tablebase_reason('P', 'b')`) === 'converts fastest|keeps the win');
    set('draw', [{uci: 'a', category: 'draw'}, {uci: 'b', category: 'win'}]);
    ok('G1: tablebase_reason: the only drawing move', run(c, `tablebase_reason('P', 'a') + '|' + tablebase_reason('P', 'b')`) === 'only move that draws|');
    set('loss', [{uci: 'a', category: 'win', dtz: -3}, {uci: 'b', category: 'win', dtz: -20}]);
    ok('G1: tablebase_reason: in a lost position the slowest loss holds out longest',
        run(c, `tablebase_reason('P', 'a') + '|' + tablebase_reason('P', 'b')`) === 'holds out longest|');
    ok('G1: why_text maps every known phrase to its key and keeps an unknown one',
        run(c, `why_text('wins a knight, a fork with check, saves the queen, promotes to a rook, something new')`)
            === 'wins a knight, a fork with check, saves the queen, promotes to a rook, something new');
    ok('G1: WHY_KEY covers pieces but not "promotes to a pawn"',
        run(c, `[WHY_KEY['wins a pawn'], WHY_KEY['threatens the queen'], WHY_KEY['promotes to a knight'], String(WHY_KEY['promotes to a pawn'])].join()`) === 'wins_p,threatens_q,promotes_n,undefined');
}

// ---- G1: the position patches: apply_castling_rights, apply_page_rights, apply_page_counters, apply_ep_square ----
{
    const {ok, make, run} = G1;
    const c = make(['apply_page_rights', 'apply_page_counters', 'apply_castling_rights', 'apply_ep_square'], `var config = {variant: 'chess'};`);
    const r = (code) => run(c, code);
    ok('G1: apply_castling_rights grants only rights the home squares back',
        r(`apply_castling_rights('r3k3/8/8/8/8/8/8/4K2R w - - 0 1')`) === 'r3k3/8/8/8/8/8/8/4K2R w Kq - 0 1');
    ok('G1: apply_castling_rights clears rights nothing backs',
        r(`apply_castling_rights('8/8/3k4/8/3K4/8/8/8 w KQkq - 0 1')`) === '8/8/3k4/8/3K4/8/8/8 w - - 0 1');
    ok('G1: apply_castling_rights is a no-op in a variant',
        r(`config.variant = 'atomic'; const x = apply_castling_rights('r3k3/8/8/8/8/8/8/4K2R w - - 0 1'); config.variant = 'chess'; x`) === 'r3k3/8/8/8/8/8/8/4K2R w - - 0 1');
    ok('G1: apply_page_rights only narrows to what the page lists',
        r(`[apply_page_rights('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'Kq'), apply_page_rights('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', ''), apply_page_rights('r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1', 'KQkq'), apply_page_rights('x', null)].join('|')`)
            === 'r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 1|r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1|r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1|x');
    ok('G1: apply_page_counters writes the page counters, zeroing the halfmove clock after a double push',
        r(`[apply_page_counters('8/8/8/8/8/8/8/K6k w - - 0 1', ['7', '33']), apply_page_counters('8/8/8/8/8/8/8/K6k b - e3 0 1', ['7', '33'])].join('|')`)
            === '8/8/8/8/8/8/8/K6k w - - 7 33|8/8/8/8/8/8/8/K6k b - e3 0 33');
    ok('G1: apply_page_counters refuses a move number 0, junk and a short FEN',
        r(`[apply_page_counters('8/8/8/8/8/8/8/K6k w - - 0 1', ['1', '0']), apply_page_counters('8/8/8/8/8/8/8/K6k w - - 0 1', ['a', '2']), apply_page_counters('8/8/8/8/8/8/8/K6k w', ['1', '2']), apply_page_counters('z', null)].join('|')`)
            === '8/8/8/8/8/8/8/K6k w - - 0 1|8/8/8/8/8/8/8/K6k w - - 0 1|8/8/8/8/8/8/8/K6k w|z');
    ok('G1: apply_ep_square records e3 only with a black pawn beside the pushed pawn',
        r(`apply_ep_square('4k3/8/8/8/3pP3/8/8/4K3 b - - 0 1', 'e2e4')`) === '4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1'
        && r(`apply_ep_square('4k3/8/8/8/4P3/8/8/4K3 b - - 0 1', 'e2e4')`) === '4k3/8/8/8/4P3/8/8/4K3 b - - 0 1');
    ok('G1: apply_ep_square ignores a single push, a capture, a non-pawn and junk',
        [r(`apply_ep_square('4k3/8/8/8/3p4/4P3/8/4K3 b - - 0 1', 'e2e3')`), r(`apply_ep_square('4k3/8/8/8/3pP3/8/8/4K3 b - - 0 1', 'd2e4')`),
         r(`apply_ep_square('4k3/8/8/8/3pN3/8/8/4K3 b - - 0 1', 'e2e4')`), r(`apply_ep_square('4k3/8/8/8/3pP3/8/8/4K3 b - - 0 1', null)`)]
            .every(x => / - - 0 1$/.test(x)));
}

// ---- G1: PGN parsing for bot tricks: pgn_san_tokens, bot_result, bot_pgn_line, bot_pick, bot_trick_message ----
{
    const {ok, make, run} = G1;
    const c = make(['pgn_san_tokens', 'bot_result', 'bot_pgn_line', 'bot_game_choices', 'bot_pick', 'bot_trick_message'],
        `var BOT_GAMES = [{id: 'm4', winner: 'white', moves: ['e4']}, {id: 'b2', winner: 'black', moves: ['f3']}, {id: 'd1', winner: null, moves: ['Nf3']}];
         var config = {bot_trick_pgn: ''}; var chrome = {runtime: {lastError: null}};`,
        {Math: Object.assign(Object.create(Math), {random: () => 0})});
    ok('G1: pgn_san_tokens strips tags, comments, variations, NAGs, numbers, results and glyphs',
        run(c, `pgn_san_tokens('[Event "x"]\\n1. e4 {[%clk 0:03:00]} e5?! (1... c5 (1... e6)) 2. Nf3 $1 Nc6 ; rest\\n3. 0-0 1-0').join(' ')`) === 'e4 e5 Nf3 Nc6 O-O');
    ok('G1: pgn_san_tokens keeps a ; inside braces as text, and e.p. / promotion without =',
        run(c, `pgn_san_tokens('1. e4 {a; b} d5 2. exd6 e.p. Kf7 3. e8Q').join(' ')`) === 'e4 d5 exd6 Kf7 e8Q');
    ok('G1: pgn_san_tokens survives an unbalanced bracket', run(c, `pgn_san_tokens('1. e4 ( e5 2. Nf3').join(' ')`) === 'e4 e5 Nf3');
    ok('G1: bot_result', run(c, `[bot_result('white'), bot_result('black'), bot_result(null)].join()`) === '1-0,0-1,½-½');
    ok('G1: bot_pgn_line: empty, unreadable and illegal each say why',
        run(c, `[bot_pgn_line('').error, bot_pgn_line('hello').error, bot_pgn_line('1. e4 e5 2. Ke3').error].join('|')`)
            === 'Paste a game into Settings first.|No moves found in that PGN.|Illegal move in that PGN: Ke3.');
    const mate = run(c, `bot_pgn_line('1. f3 e5 2. g4 Qh4#')`);
    ok('G1: bot_pgn_line: a mate is a win for the mating side and needs no draw claim',
        mate.winner === 'black' && mate.endWith === null && mate.moves.join(' ') === 'f3 e5 g4 Qh4#' && mate.id === 'pgn');
    const open = run(c, `bot_pgn_line('1. e4 e5')`);
    ok('G1: bot_pgn_line: an unfinished game is drawn by claim, winner null', open.winner === null && open.endWith === 'draw');
    ok('G1: bot_pick: a named game, a missing one, and Auto choosing a win for the side',
        run(c, `[bot_pick('d1', 'white')?.id, String(bot_pick('zz', 'white')), bot_pick('auto', 'black').id, bot_pick(null, 'white').id].join()`) === 'd1,null,b2,m4');
    ok('G1: bot_pick: Auto with no fitting win takes from everything',
        run(c, `BOT_GAMES = [{id: 'd1', winner: null, moves: []}]; bot_pick('auto', 'white').id`) === 'd1');
    ok('G1: bot_game_choices appends a valid pasted game only',
        run(c, `config.bot_trick_pgn = '1. e4'; const n1 = bot_game_choices().length; config.bot_trick_pgn = '1. Ke2 Ke7 2. Ke9'; [n1, bot_game_choices().length].join()`) === '2,1');
    ok('G1: bot_trick_message: success, long success, draw and each refusal',
        run(c, `[bot_trick_message('mate', {ok: true, moves: 7, seconds: 2}), bot_trick_message('mate', {ok: true, moves: 8, seconds: 9}),
                 bot_trick_message('draw', {ok: true, did: 'draw'}), bot_trick_message('mate', {ok: false, why: 'wrong-colour', side: 'white'}),
                 bot_trick_message('mate', {ok: false, why: 'odd'}), bot_trick_message('mate', null)].join('|')`)
            === 'Playing 4 moves.|Playing 4 moves - about 9s.|The bot accepted a draw it was never offered.|That game is a win for black, and you are playing white.|The page refused it (odd) - chess.com may have closed this.|Could not reach the page.');
}

// ---- G1: follow_infer_ply works out which ply turned the held board into the read ----
{
    const {ok, make, run} = G1;
    const c = make(['flip_fen_turn', 'apply_castling_rights', 'follow_infer_ply'], `var config = {variant: 'chess'};`);
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    ok('G1: follow_infer_ply finds 1.e4 and returns the full FEN after it',
        run(c, `follow_infer_ply(${JSON.stringify(start)}, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR')`) === 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1');
    ok('G1: follow_infer_ply adopts Black to move when only a Black ply explains the read',
        run(c, `follow_infer_ply(${JSON.stringify(start)}, 'rnbqkbnr/pppp1ppp/8/4p3/8/8/PPPPPPPP/RNBQKBNR')`) === 'rnbqkbnr/pppp1ppp/8/4p3/8/8/PPPPPPPP/RNBQKBNR w KQkq e6 0 2');
    ok('G1: follow_infer_ply is null when no single move explains it, and with no held position',
        run(c, `[String(follow_infer_ply(${JSON.stringify(start)}, '8/8/8/8/8/8/8/8')), String(follow_infer_ply(null, 'x'))].join()`) === 'null,null');
    ok('G1: follow_infer_ply retries with home-square castling rights to explain a castle',
        run(c, `follow_infer_ply('4k3/8/8/8/8/8/8/4K2R w - - 0 1', '4k3/8/8/8/8/8/8/5RK1')`) === '4k3/8/8/8/8/8/8/5RK1 b - - 1 1');
}

// ---- G1: the panel line (panel_line_push truncation) and render numbering ----
{
    const {ok, make, run} = G1;
    const el = {hidden: true, textContent: '', innerHTML: '', clientWidth: 100, querySelector: () => null};
    const c = make(['=panel_line', '=panel_line_base', '=panel_line_idx', 'panel_line_reset', 'panel_line_push', 'render_panel_line'],
        `var PANEL_ROOT = {getElementById: () => el}, config = {};`, {el});
    run(c, `panel_line_reset('8/8/8/8/8/8/8/K6k b - - 0 12'); panel_line_push('Kg2', 'h1g2', 'A'); panel_line_push('Kb2', 'a1b2', 'B'); panel_line_push('Kg3', 'g2g3', 'C');`);
    ok('G1: render_panel_line numbers from the base side and move number', el.innerHTML.includes('12...Kg2') && el.innerHTML.includes('13.Kb2') && !el.hidden, el.innerHTML);
    run(c, `panel_line_idx = 0; panel_line_push('Kh2', 'g2h2', 'D');`);
    ok('G1: panel_line_push from a walked-back point overwrites the rest',
        run(c, `panel_line.map(m => m.uci).join() + '|' + panel_line_idx`) === 'h1g2,g2h2|1');
    run(c, `panel_line_reset('');`);
    ok('G1: panel_line_reset empties and hides the strip', el.hidden === true && el.textContent === '' && run(c, `panel_line.length + ',' + panel_line_idx`) === '0,-1');
}

// ---- G1: engine plumbing: remote_result_gate, search_state, flush_engine_options ----
{
    const {ok, make, run} = G1;
    const sent = [];
    const c = make(['=remote_gen', 'remote_result_gate', 'search_state', '=pending_engine_options', 'queue_engine_option', 'flush_engine_options'],
        `var search_active = false, pending_stops = 0, last_info_at = 0, last_go = ''; var remote = false; var is_remote = () => remote;
         var send_engine_uci = (m) => sent.push(m); var search_threads_set = null, search_multipv_set = null;`, {sent});
    ok('G1: remote_result_gate runs a callback only while its generation is current',
        run(c, `const out = []; const g1 = remote_result_gate(); g1(v => out.push('a' + v))(1); const g2 = remote_result_gate(); g1(v => out.push('b' + v))(2); g2(v => out.push('c' + v))(3); out.join()`) === 'a1,c3');
    ok('G1: search_state with nothing heard', run(c, `search_state()`) === 'idle owed=0 last-frame=NEVER go=none');
    ok('G1: search_state while a search runs', run(c, `search_active = true; pending_stops = 2; last_go = 'go infinite'; last_info_at = Date.now(); search_state()`).startsWith('active owed=2 last-frame=') && run(c, `search_state()`).endsWith('ms ago go=go infinite'));
    run(c, `queue_engine_option('Hash', 4096); queue_engine_option('Threads', 6); queue_engine_option('MultiPV', 3); queue_engine_option('Threads', 4);`);
    const flushed = run(c, `flush_engine_options()`);
    ok('G1: flush_engine_options sends the last queued value of each, Hash clamped to 512 for WASM',
        sent.join('|') === 'setoption name Hash value 512|setoption name Threads value 4|setoption name MultiPV value 3' && flushed.Hash === 4096, sent);
    ok('G1: flush_engine_options records Threads and MultiPV and empties the queue',
        run(c, `[search_threads_set, search_multipv_set, Object.keys(pending_engine_options).length].join()`) === '4,3,0');
    sent.length = 0;
    run(c, `remote = true; queue_engine_option('Threads', 2); flush_engine_options();`);
    ok('G1: flush_engine_options sends nothing on a native/remote engine, and still drains the queue',
        sent.length === 0 && run(c, `Object.keys(pending_engine_options).length`) === 0);
}

// ---- G1: move_confidence_label reads the gap between line 1 and line 2 ----
{
    const {ok, make, run} = G1;
    const c = make(['=CONFIDENCE_ONLY_MOVE_CP', '=CONFIDENCE_EQUAL_CP', 'move_confidence_label'],
        `var config = {variant: 'chess'}; var last_eval = {fen: '', lines: []}; var chess_memoized = (k, f) => f();`);
    const at = (fen, a, b) => run(c, `last_eval = {fen: ${JSON.stringify(fen)}, lines: [${JSON.stringify(a)}, ${JSON.stringify(b)}].filter(Boolean)}; move_confidence_label()`);
    const S = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    ok('G1: one legal move is "Only move" whatever the lines say', at('7k/8/8/8/8/8/6q1/7K w - - 0 1', null, null) === 'Only move');
    ok('G1: a 150cp gap is clearly best', at(S, {score: 200}, {score: 50}) === 'Clearly best (+1.5)');
    ok('G1: a 20cp gap is several equal', at(S, {score: 20}, {score: 0}) === 'Several equal');
    ok('G1: in between is the gap over #2', at(S, {score: 100}, {score: 40}) === '+0.60 over #2');
    ok('G1: a mate over a score is the only line that mates; one line says nothing',
        at(S, {mate: 3}, {score: 900}) === 'Only line that mates' && at(S, {mate: 3}, {mate: 5}) === '' && at(S, {score: 10}, null) === '');
    ok('G1: no position, and Hand & Brain, say nothing',
        at('', {score: 1}, {score: 0}) === '' && run(c, `config.simon_says_mode = true; last_eval = {fen: ${JSON.stringify(S)}, lines: [{score: 300}, {score: 0}]}; const r = move_confidence_label(); config.simon_says_mode = false; r`) === '');
}

// ---- G1: premove_reply_playable guards every certified reply ----
{
    const {ok, make, run} = G1;
    const c = make(['premove_reply_playable'], `var config = {variant: 'chess'}; var side = 'white'; var our_side = () => side;`);
    const S = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const pl = (fen, u) => run(c, `premove_reply_playable(${JSON.stringify(fen)}, ${JSON.stringify(u)})`);
    ok('G1: our legal move on our turn is playable', pl(S, 'e2e4') === true);
    ok('G1: an illegal move of our piece on our turn is not', pl(S, 'e2e5') === false);
    ok('G1: the opponent\'s piece and an empty square are never ours', pl(S, 'e7e5') === false && pl(S, 'e4e5') === false);
    ok('G1: on their turn our piece passes without a legality test (it is a premove)',
        pl('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'd2d5') === true);
    ok('G1: a drop outside Crazyhouse and junk are refused', pl(S, 'N@e4') === false && pl(S, 'xx') === false && pl(S, null) === false);
}

// ---- G1: maybe_premove_forced_reply never premoves a line whose reply is not a move ----
{
    const {ok, make, run} = G1;
    const c = make(['premove_cert_last', 'premove_cert_prev', '=PREMOVE_CERT_DEPTH', 'premove_certified', 'maybe_premove_forced_reply'],
        `var config = {variant: 'chess', autoplay: true, premove_plies: 1}; var premove_tracker = {fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', lines: {}};
         var our_side = () => 'white'; var calls = []; var request_automove = (m) => calls.push(m); var request_double_premove = (m) => calls.push(m.join(' '));
         var premove_is_safe = () => true; var premove_yields_to_book = () => false; var premove_human_reflex = () => true; var forced_premove_moves = () => []; var detected_prefix = 'li';`);
    run(c, `maybe_premove_forced_reply({pred: 'e7e5', reply: 'zz', depth: 20, dPrev: 'e7e5 zz', dLast: 'e7e5 zz', latest: 'e7e5 zz'});`);
    ok('G1: a certified-looking line with a junk reply does not premove', run(c, `calls.length + ',' + String(premove_tracker.premoved)`) === '0,undefined');
    run(c, `maybe_premove_forced_reply({pred: 'e7e5', reply: 'g1f3', depth: 20, dPrev: 'e7e5 g1f3', dLast: 'e7e5 g1f3', latest: 'e7e5 g1f3'});`);
    ok('G1: a certified line with a real reply premoves once', run(c, `calls.join() + ',' + premove_tracker.premoved`) === 'g1f3,true');
}

// ---- G1: engine_line_scores keys each line's first move to our cp ----
{
    const {ok, make, run} = G1;
    const c = make(['pv_moves', 'engine_line_scores'],
        `var last_eval = {lines: [{pv: 'e2e4 e7e5', score: 30}, null, {pv: ['d2d4'], score: -10}, {pv: '', score: 5}, {pv: 'g1f3', score: 'x'}]};
         var line_cp_ours = (l) => typeof l.score === 'number' ? -l.score : null;`);
    ok('G1: engine_line_scores skips empty lines and non-numeric scores, and uses line_cp_ours',
        JSON.stringify(run(c, `engine_line_scores()`)) === '{"e2e4":-30,"d2d4":10}');
}

// ---- G1: book_pick: own book weighting, player book, explorer filters ----
{
    const {ok, make, run} = G1;
    let roll = 0;
    const c = make(['=BOOK_MIN_GAMES', '=BOOK_MAX_LOSS', 'book_pick'],
        `var config = {book_play: true, player_book: false}; var own_book = null; var explorer_data = null; var mine = null;
         var player_book_pick = () => mine; var engine_line_scores = () => evals; var evals = {};`,
        {Math: Object.assign(Object.create(Math), {random: () => roll})});
    run(c, `own_book = {fen: 'F', moves: [{uci: 'a', weight: 1}, {uci: 'b', weight: 3}, {uci: 'z', weight: 0}]};`);
    roll = 0.2;
    const lo = run(c, `book_pick('F')`);
    roll = 0.9;
    ok('G1: book_pick: the own book is weighted by its own weights, zero weights never drawn', lo === 'a' && run(c, `book_pick('F')`) === 'b', lo);
    run(c, `own_book = {fen: 'F', moves: [{uci: 'a', weight: 0}, {uci: 'b', weight: 0}]};`);
    ok('G1: book_pick: an all-zero own book plays uniformly rather than nothing', run(c, `book_pick('F')`) === 'b');
    run(c, `own_book = null; mine = 'p1';`);
    ok('G1: book_pick: the player book comes before the explorer', run(c, `book_pick('F')`) === 'p1');
    run(c, `mine = null; config.book_play = false;`);
    ok('G1: book_pick: explorer off -> null', String(run(c, `book_pick('F')`)) === 'null');
    run(c, `config.book_play = true; explorer_data = {fen: 'F', moves: [
        {uci: 'rare', white: 5, draws: 0, black: 0}, {uci: 'bad', white: 50, draws: 0, black: 0},
        {uci: 'good', white: 30, draws: 0, black: 0}, {uci: 'unseen', white: 99, draws: 0, black: 0}]};
        evals = {rare: 100, bad: 40, good: 90};`);
    roll = 0.99;
    ok('G1: book_pick: under 20 games, past the 40cp veto and unseen by the engine are all dropped', run(c, `book_pick('F')`) === 'good');
    ok('G1: book_pick: another position\'s explorer data is not used', String(run(c, `book_pick('G')`)) === 'null');
}

// ---- G1: render_wdl shows Win/Draw/Loss from the board's side and hides without one ----
{
    const {ok, make, run} = G1;
    const el = {textContent: 'x', style: {display: ''}};
    const c = make(['render_wdl'], `var orient = 'white'; var board = {orientation: () => orient}; var PANEL_ROOT = {getElementById: () => el};`, {el});
    run(c, `render_wdl({wdl: [600, 300, 100]})`);
    ok('G1: render_wdl from White lists White first, black share derived', el.textContent === 'White 60.0% | Draw 30.0% | Black 10.0%' && el.style.display === '', el.textContent);
    run(c, `orient = 'black'; render_wdl({wdl: [125, 250, 625]})`);
    ok('G1: render_wdl from Black lists Black first', el.textContent === 'Black 62.5% | Draw 25.0% | White 12.5%', el.textContent);
    run(c, `render_wdl(null)`);
    ok('G1: render_wdl with no line hides the row', el.textContent === '' && el.style.display === 'none');
    el.textContent = 'x'; el.style.display = '';
    run(c, `render_wdl({wdl: [1, 2]})`);
    ok('G1: render_wdl with a malformed wdl hides the row', el.textContent === '' && el.style.display === 'none');
}

// ---- G1: panel_move_promotes / panel_legal_targets answer against the held position ----
{
    const {ok, make, run} = G1;
    const c = make(['panel_move_promotes', 'panel_legal_targets'], `var config = {variant: 'chess'}; var setup_fen = null; var last_eval = {fen: '4k3/P7/8/8/8/8/8/4K3 w - - 0 1'};`);
    ok('G1: panel_move_promotes names the mover\'s colour for a promotion only',
        run(c, `[panel_move_promotes('a7', 'a8'), String(panel_move_promotes('e1', 'e2'))].join()`) === 'w,null');
    ok('G1: panel_legal_targets lists where the piece may go, [] for an empty square',
        run(c, `panel_legal_targets('e1').sort().join() + '|' + panel_legal_targets('d4').length`) === 'd1,d2,e2,f1,f2|0');
    ok('G1: a held setup FEN wins over last_eval, and no position at all is null/[]',
        run(c, `setup_fen = '4k3/8/8/8/8/8/p7/4K3 b - - 0 1'; const a = panel_move_promotes('a2', 'a1'); setup_fen = null; last_eval.fen = ''; [a, String(panel_move_promotes('a7', 'a8')), panel_legal_targets('e1').length].join()`) === 'b,null,0');
}

// ---- G1: on_engine_response parses an info line into last_eval (white-relative score, wdl, pv) ----
{
    const {ok, make, run} = G1;
    const c = make(['on_engine_response'],
        `var turn = 'b'; var config = {premove: false, multiple_lines: 2}; var last_eval = {fen: 'F', activeLines: 0, lines: [], shallow: null};
         var pending_stops = 0, stop_charged_at = 0, last_info_at = 0, revive_attempts = 3, is_calculating = false, prog = 0, search_active = true, one_pass_owed = 1;
         var download_progress_text = () => null; var is_remote = () => false; var painted = 0; var schedule_line_paint = () => painted++;
         var engine_net_seen = ''; var update_engine_id = () => {}; var HZ_SHALLOW_DEPTH = 99; var premove_lines = 2; var best = [];
         var flush_line_paint = () => {}; var on_engine_best_move = (b, t, term) => best.push([b, t, term]); var refresh_human_error = () => {};
         var advice_nps = null; var note_unsupported_variant = () => {};`);
    run(c, `on_engine_response('info depth 12 seldepth 18 multipv 1 score cp 35 wdl 400 500 100 nodes 1000 nps 50000 pv e7e5 g1f3 b8c6')`);
    const l0 = run(c, `last_eval.lines[0]`);
    ok('G1: on_engine_response: Black to move, cp 35 is stored White-relative as -35',
        l0.score === -35 && l0.depth === 12 && l0.multipv === 1 && l0.move === 'e7e5' && l0.pv === 'e7e5 g1f3 b8c6' && l0.rawScore === 'cp 35', l0);
    ok('G1: on_engine_response: wdl is normalised to [white, draw, black]', JSON.stringify(l0.wdl) === '[100,500,400]');
    ok('G1: on_engine_response: a parsed line schedules one paint and resets the revive count',
        run(c, `painted + ',' + revive_attempts + ',' + last_eval.activeLines + ',' + last_eval.lines.length`) === '1,0,1,2');
    run(c, `on_engine_response('info depth 1 multipv 2 score cp 0 nodes 1 pv')`);
    ok('G1: on_engine_response: a placeholder frame with no pv is not a line', run(c, `painted + ',' + String(last_eval.lines[1])`) === '1,undefined');
    run(c, `on_engine_response('info depth 9 currmove e2e4 currmovenumber 1')`);
    ok('G1: on_engine_response: currmove frames are ignored', run(c, `painted`) === 1);
    run(c, `on_engine_response('bestmove e7e5 ponder g1f3')`);
    ok('G1: on_engine_response: bestmove hands best and ponder on as terminal, and ends the search',
        JSON.stringify(run(c, `best`)) === '[["e7e5","g1f3",true]]' && run(c, `search_active + ',' + one_pass_owed`) === 'false,0');
    run(c, `on_engine_response('info string NNUE evaluation using nn-1c0000000000.nnue enabled')`);
    ok('G1: on_engine_response: the net named in an info string is recorded', run(c, `engine_net_seen`) === 'nn-1c0000000000.nnue');
}

{
    // Characterization checks for the second half of popup.js (copy_text to the end): each one runs
    // the real function, sliced out of the source, against real inputs, so the refactor of that half
    // has to keep every answer below.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const fnSrc = (name) => {
        const s = src.indexOf(`function ${name}(`);
        if (s < 0) throw new Error('G2: could not slice ' + name);
        return src.slice(s, src.indexOf('\n}', s) + 2);
    };
    const between = (a, b) => {
        const s = src.indexOf(a), e = src.indexOf(b, s);
        if (s < 0 || e < 0) throw new Error(`G2: could not slice ${a} .. ${b}`);
        return src.slice(s, e);
    };
    const chessSrc = fs.readFileSync(ROOT + '/lib/chess.js', 'utf8');
    // a fresh context with chess.js, the given globals and the given source pieces
    const mk = (globals, pieces) => {
        const c = Object.assign({console: {log() {}, warn() {}}}, globals);
        c.self = c;
        vm.createContext(c);
        vm.runInContext(chessSrc, c);
        for (const p of pieces) vm.runInContext(p, c);
        return c;
    };
    const run = (c, code) => vm.runInContext(code, c);
    const store = (obj) => ({get: (k) => (k in obj ? obj[k] : null), set: (k, v) => { obj[k] = v; }});

    // ---- clock pressure and what the move is -------------------------------------------------------
    {
        const c = mk({}, ['var complexity_k = () => 1;',
            between('const SITUATION = {', 'function move_situation(')]);
        ok('G2: clock_k: an unreadable clock does not scale the think',
            [null, undefined, NaN, Infinity].every(v => c.clock_k(v) === 1));
        const steps = [[-5, 0.15], [9.99, 0.15], [10, 0.35], [29.9, 0.35], [30, 0.6], [59.9, 0.6], [60, 0.85], [119.9, 0.85], [120, 1], [900, 1]];
        const got = steps.map(([s]) => c.clock_k(s));
        ok('G2: clock_k: each step applies below its edge and not at it', JSON.stringify(got) === JSON.stringify(steps.map(x => x[1])), got);
        ok('G2: situational_k: no info, or no move, is 1', c.situational_k(null) === 1 && c.situational_k({}) === 1 && c.situational_k({uci: ''}) === 1);
        ok('G2: situational_k: a recapture outranks a forced move',
            c.situational_k({uci: 'e4d5', lastCapture: 'd5', legalCount: 1, piece: 'q', mate: 2}) === 0.25);
        ok('G2: situational_k: a forced move is 0.30 whatever the piece', c.situational_k({uci: 'e1e2', legalCount: 1, piece: 'q'}) === 0.30);
        const pk = ['q', 'Q', 'r', 'n', 'b', 'p', 'k', '', 'x'].map(piece => c.situational_k({uci: 'a1a2', piece}));
        ok('G2: situational_k: per-piece factors, case-insensitive, unknown is 1',
            JSON.stringify(pk) === JSON.stringify([1.25, 1.25, 1.10, 1.00, 1.00, 0.90, 0.80, 1, 1]), pk);
        const mates = [c.situational_k({uci: 'a1a2', mate: 3, piece: 'q'}), c.situational_k({uci: 'a1a2', mate: 0, piece: 'q'}),
                       c.situational_k({uci: 'a1a2', mate: -2})];
        ok('G2: situational_k: a seen mate (either sign, not 0) multiplies the piece factor',
            mates[0] === 1.35 * 1.25 && mates[1] === 1.25 && mates[2] === 1.35, mates);
        const t = {think_time: 1000, think_variance: 500, move_time: 300, move_variance: 100};
        ok('G2: situational_timing: k of exactly 1 hands back the same object', c.situational_timing(t, {uci: 'a1a2', piece: 'n'}) === t);
        ok('G2: situational_timing: no situation at all is k = 1 too', c.situational_timing(t, null) === t && c.situational_timing(t) === t);
        const scaled = c.situational_timing(t, {uci: 'e4d5', lastCapture: 'd5', secondsLeft: 5});
        ok('G2: situational_timing: scales and rounds the think only (0.25 x 0.15)',
            JSON.stringify(scaled) === JSON.stringify({think_time: 38, think_variance: 19, move_time: 300, move_variance: 100}), scaled);
    }

    // ---- the Humanize move mix --------------------------------------------------------------------
    {
        const st = {};
        const c = mk({MephistoConfig: store(st)}, [between('const HUMANIZE_ORDER', 'const HUMANIZE_TARGET_MIN'),
            fnSrc('humanize_max_loss'), fnSrc('humanize_band_of')]);
        const get = (raw, d = 7) => { if (raw === undefined) delete st.k; else st.k = raw; return c.humanize_get('k', d); };
        const g = [get(undefined), get('"12"'), get('-5'), get('abc'), get('null'), get('"x"'), get('true'), get('2.5')];
        ok('G2: humanize_get: unset/invalid -> default, negatives -> 0, numeric strings and true read as numbers',
            JSON.stringify(g) === JSON.stringify([7, 12, 0, 7, 7, 7, 1, 2.5]), g);
        const flag = (raw) => { if (raw === undefined) delete st.f; else st.f = raw; return c.humanize_flag('f', 'D'); };
        const f = [flag('true'), flag('false'), flag('1'), flag(undefined), flag('{')];
        ok('G2: humanize_flag: only a stored boolean counts', JSON.stringify(f) === JSON.stringify([true, false, 'D', 'D', 'D']), f);
        delete st.f; delete st.k;
        const d = c.humanize_rates();
        ok('G2: humanize_rates: the defaults, as percentages',
            JSON.stringify(d) === JSON.stringify({top: 50, second: 40, third: 4, fourth: 0, inaccuracy: 0, mistake: 5, blunder: 1}), d);
        for (const k of ['second', 'third', 'fourth', 'inaccuracy', 'mistake']) st['humanize_' + k] = '0';
        st.humanize_top = '3'; st.humanize_blunder = '1';
        const r2 = c.humanize_rates();
        ok('G2: humanize_rates: a hand-edited store is renormalised to 100', r2.top === 75 && r2.blunder === 25 && r2.second === 0, r2);
        st.humanize_top = '0'; st.humanize_blunder = '0';
        const r0 = c.humanize_rates();
        ok('G2: humanize_rates: all zero stays zero (no division by zero)', Object.values(r0).every(v => v === 0), r0);
        for (const k of Object.keys(st)) delete st[k];
        ok('G2: humanize_thresholds: the defaults trace the lichess bands',
            JSON.stringify(c.humanize_thresholds()) === JSON.stringify({second: 40, third: 75, fourth: 110, inaccuracy: 230, mistake: 377, blunder: 600}));
        st.humanize_cp_third = '10';
        const t1 = c.humanize_thresholds();
        ok('G2: humanize_thresholds: a misordered band is lifted to one above the band before', t1.third === 41 && t1.fourth === 110, t1);
        for (const k of ['second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder']) st['humanize_cp_' + k] = '0';
        ok('G2: humanize_thresholds: all zero becomes strictly ascending 1..6',
            JSON.stringify(Object.values(c.humanize_thresholds())) === JSON.stringify([1, 2, 3, 4, 5, 6]));
        for (const k of Object.keys(st)) delete st[k];
        ok('G2: humanize_band_bounds: each band runs from the previous threshold to its own',
            JSON.stringify(c.humanize_band_bounds()) === JSON.stringify({second: [0, 40], third: [40, 75], fourth: [75, 110],
                inaccuracy: [110, 230], mistake: [230, 377], blunder: [377, 600]}));
        const rolls = [0, 49.999, 50, 89.999, 90, 93.999, 94, 98.999, 99, 99.999, 100].map(r => c.category_for_roll(r, d));
        ok('G2: category_for_roll: cumulative slices, zero shares skipped, past 100 is top',
            JSON.stringify(rolls) === JSON.stringify(['top', 'top', 'second', 'second', 'third', 'third', 'mistake', 'mistake', 'blunder', 'blunder', 'top']), rolls);
        const ml = [c.humanize_max_loss(d, false), c.humanize_max_loss(d, true), c.humanize_max_loss({second: 10}, false),
                    c.humanize_max_loss({}, false), c.humanize_max_loss({blunder: 5}, true)];
        ok('G2: humanize_max_loss: deepest band with a share; a decided game drops the blunder band',
            JSON.stringify(ml) === JSON.stringify([600, 377, 40, 0, 0]), ml);
        const bo = [0, -5, 1, 40, 40.5, 230, 600, 601].map(l => c.humanize_band_of(l));
        ok('G2: humanize_band_of: (lo, hi] bands, past the last one is still a blunder',
            JSON.stringify(bo) === JSON.stringify(['top', 'top', 'second', 'second', 'third', 'inaccuracy', 'blunder', 'blunder']), bo);
    }

    // ---- static exchange and exposure (the Humanize guards) ---------------------------------------
    {
        const c = mk({}, [between('const HZ_PIECE', '// SIMPLIFY WHEN WINNING')]);
        const swap = (fen, sq) => run(c, `(() => { const b = new Chess('chess', ${JSON.stringify(fen)}); const v = hz_swap(b, '${sq}'); return [v, b.fen()]; })()`);
        const loose = '4k3/8/8/3p4/4N3/8/8/4K3 b - - 0 1';
        const a = swap(loose, 'e4');
        ok('G2: hz_swap: an undefended knight nets the side to move 3, and the board is left as found', a[0] === 3 && a[1] === loose, a);
        ok('G2: hz_swap: a defended knight taken by a pawn nets 2', swap('4k3/8/8/3p4/4N3/5P2/8/4K3 b - - 0 1', 'e4')[0] === 2);
        ok('G2: hz_swap: a queen does not take a defended pawn (the walk stops when going on costs)',
            swap('4k3/8/2p5/3p4/8/8/8/3QK3 w - - 0 1', 'd5')[0] === 0);
        ok('G2: hz_swap: an empty square, or one nobody can take on, is 0',
            swap(loose, 'a1')[0] === 0 && swap(loose, 'e1')[0] === 0);
        ok('G2: hz_loss: nothing, a fair trade and a hang', c.hz_loss(null) === 0 && c.hz_loss({gain: 3, risk: 1}) === 0 && c.hz_loss({gain: 1, risk: 3}) === 2);
        const ex = [c.hz_exposure(c.Chess, 'chess', loose, 'd5e4'), c.hz_exposure(c.Chess, 'chess', '8/P6k/8/8/8/8/8/4K3 w - - 0 1', 'a7a8q'),
                    c.hz_exposure(c.Chess, 'chess', loose, 'e1e3')];
        ok('G2: hz_exposure: a capture, a promotion (net of the pawn) and an illegal move',
            JSON.stringify(ex) === JSON.stringify([{gain: 3, risk: 0}, {gain: 8, risk: 0}, null]), ex);
        const qfen = '4k3/8/8/8/3p4/8/8/2Q1K3 w - - 0 1';
        const bestX = c.hz_exposure(c.Chess, 'chess', qfen, 'c1c2');
        const hangs = ['c1c2', 'c1e3', 'c1c3', 'c1h6', 'h1h8'].map(m => c.hz_hangs(c.Chess, 'chess', qfen, m, bestX));
        ok('G2: hz_hangs: a queen put where a pawn takes it hangs; safe squares do not; an illegal move is no veto',
            JSON.stringify(hangs) === JSON.stringify([false, true, true, false, false]), hangs);
    }

    // ---- asking the page which variant it is -------------------------------------------------------
    {
        let answer;
        const c = mk({IS_CONTENT_SCRIPT: true, MephistoContent: {detectVariant: () => { if (answer === 'throw') throw new Error('x'); return answer; }}},
            [fnSrc('request_detect_variant')]);
        const ask = (a) => { answer = a; let got; c.request_detect_variant((...args) => { got = args; }); return got; };
        const dv = [ask(undefined), ask({variant: 'chess960', href: 'H', stated: 1}), ask({variant: '', stated: 0}), ask('throw')];
        ok('G2: request_detect_variant: in-page it reads the content script directly; missing fields are null/false, a throw is (null, null)',
            JSON.stringify(dv) === JSON.stringify([[null, null, false], ['chess960', 'H', true], [null, null, false], [null, null]]), dv);
    }

    // ---- small pure helpers -----------------------------------------------------------------------
    {
        const now = 1_000_000;
        const c = mk({Date: {now: () => now}}, [between('const LOOKUP_RETRY_MS', 'function opp_prep_long_enough'),
            between('const CALIBRATION_TARGET_NODES', 'let nps_samples'), fnSrc('suggested_compute_time')]);
        const lc = [c.lookup_cooling(null, 'a'), c.lookup_cooling({who: 'b', at: now}, 'a'), c.lookup_cooling({who: 'a', at: now - 1000}, 'a'),
                    c.lookup_cooling({who: 'a', at: now - 120000}, 'a'), c.lookup_cooling({who: 'a', at: now - 119999}, 'a')];
        ok('G2: lookup_cooling: only the same name, failed under two minutes ago',
            JSON.stringify(lc) === JSON.stringify([false, false, true, false, true]), lc);
        const ct = [1.5e6, 2e6, 1.3e6, 1e7, 1e5, 3e6].map(n => c.suggested_compute_time(n));
        ok('G2: suggested_compute_time: 1.5M nodes in 50 ms steps, clamped to 200..2000',
            JSON.stringify(ct) === JSON.stringify([1000, 750, 1150, 200, 2000, 500]), ct);
    }
    {
        const st = {};
        const c = mk({MephistoConfig: store(st), config: {}}, [fnSrc('read_arrow_opacity'), fnSrc('arrow_alpha')]);
        const op = [undefined, '0.5', '1', '0.004', '150', '-3', '42.6', '0', '"x"'].map(v => { if (v === undefined) delete st.arrow_opacity; else st.arrow_opacity = v; return c.read_arrow_opacity(); });
        ok('G2: read_arrow_opacity: unset/zero/negative -> 75, an old fraction is a percent, clamped 1..100',
            JSON.stringify(op) === JSON.stringify([75, 50, 1, 1, 100, 75, 43, 75, 75]), op);
        const al = [75, 100, 0, undefined, 'x', 300].map(p => { c.config.arrow_opacity = p; return c.arrow_alpha(0.4); });
        ok('G2: arrow_alpha: 75 keeps the baseline, floored at 0.05 and capped at 1, three decimals',
            JSON.stringify(al) === JSON.stringify(['0.400', '0.533', '0.050', '0.400', '0.400', '1.000']), al);
    }
    {
        const c = mk({last_eval: {}}, [between('const SECOND_OPINION_LOW', 'function request_second_opinion'), fnSrc('second_opinion_disagrees')]);
        c.last_eval.lines = [{move: 'e2e4'}];
        const sd = [c.second_opinion_disagrees(null), c.second_opinion_disagrees({uci: 'e2e4', list: []}),
                    c.second_opinion_disagrees({uci: 'd2d4', list: [{uci: 'd2d4', prob: 0.6}, {uci: 'e2e4', prob: 0.1}]}),
                    c.second_opinion_disagrees({uci: 'd2d4', list: [{uci: 'd2d4', prob: 0.9}, {uci: 'e2e4', prob: 0.0999}]}),
                    c.second_opinion_disagrees({uci: 'd2d4', list: [{uci: 'd2d4', prob: 0.9}]})];
        ok('G2: second_opinion_disagrees: only when the engine move is under a tenth (or absent) for the net',
            JSON.stringify(sd) === JSON.stringify([false, false, false, true, true]), sd);
        c.last_eval.lines = []; c.last_eval.bestmove = 'd2d4';
        ok('G2: second_opinion_disagrees: falls back to bestmove with no line on screen',
            c.second_opinion_disagrees({uci: 'd2d4', list: []}) === false);
    }

    // ---- game phases (lichess's Divider) ---------------------------------------------------------
    {
        const c = mk({config: {variant: 'chess'}}, [between('const PHASE_MIXEDNESS_THRESHOLD', 'function record_eval_history')]);
        const rs = [[1, 0, 1], [6, 0, 2], [5, 0, 2], [4, 1, 1], [3, 2, 2], [2, 3, 0], [1, 3, 0], [2, 4, 0], [2, 4, 1], [1, 5, 0], [7, 0, 4]]
            .map(a => c.phase_region_score(...a));
        ok('G2: phase_region_score: spot values of the Divider table', JSON.stringify(rs) === JSON.stringify([2, 0, 3, 5, 7, 4, 0, 4, 0, 0, 0]), rs);
        const pm = run(c, 'phase_metrics(new Chess("chess"))');
        ok('G2: phase_metrics: the start position', JSON.stringify(pm) === JSON.stringify({majorsMinors: 14, backrankSparse: false, mixedness: 0}), pm);
        const g = 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 d2d3 f8c5 e1g1 e8g8 c1g5 h7h6 g5f6 d8f6 b1c3 d7d6 c3d5 f6d8 d1d2 c8g4';
        const pm2 = run(c, `(() => { const b = new Chess('chess'); for (const m of '${g}'.split(' ')) b.move({from: m.slice(0, 2), to: m.slice(2, 4)}); return phase_metrics(b); })()`);
        ok('G2: phase_metrics: after castling both sides, a sparse back rank and some mixing',
            JSON.stringify(pm2) === JSON.stringify({majorsMinors: 12, backrankSparse: true, mixedness: 133}), pm2);
        const gp = [c.game_phases('', ''), c.game_phases('', g), c.game_phases('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', ''), c.game_phases('', 'e2e4 zz')];
        ok('G2: game_phases: none at the start, a middlegame at ply 19, a midgame marker not before the endgame is dropped, junk gives none',
            JSON.stringify(gp) === JSON.stringify([{mid: null, end: null}, {mid: 19, end: null}, {mid: null, end: 0}, {mid: null, end: null}]), gp);
        ok('G2: game_phases: the same game asked twice is the cached object', c.game_phases('', g) === c.game_phases('', g));
    }

    // ---- notation and the board ------------------------------------------------------------------
    {
        const c = mk({config: {variant: 'chess', move_notation: 'san'}}, [fnSrc('pv_moves'), fnSrc('pv_text'), fnSrc('uci_to_san'),
            fnSrc('safe_deselect_square'), fnSrc('last_capture_from')]);
        const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const pv = [c.pv_text(start, 'e2e4 e7e5 g1f3'), c.pv_text(start, ['e2e4', 'e2e4', 'g1f3']), c.pv_text(start, ''),
                    c.pv_text('garbage', 'e2e4 e7e5'), c.pv_text(start, ['e2e4', 'e7e5'])];
        ok('G2: pv_text: SAN replay; a move chess.js rejects, or a fen it cannot load, falls back to the uci line',
            JSON.stringify(pv) === JSON.stringify(['e4 e5 Nf3', 'e2e4 e2e4 g1f3', '', 'e2e4 e7e5', 'e4 e5']), pv);
        c.config.move_notation = 'uci';
        ok('G2: pv_text: uci notation passes the moves through', c.pv_text(start, 'e2e4 e7e5') === 'e2e4 e7e5');
        c.config.move_notation = 'san';
        const us = [c.uci_to_san(start, 'e2e4'), c.uci_to_san(start, 'e2e5'), c.uci_to_san(null, 'e2e4'), c.uci_to_san(start, 'xx'),
                    c.uci_to_san(start, undefined), c.uci_to_san('8/P6k/8/8/8/8/8/4K3 w - - 0 1', 'a7a8q')];
        ok('G2: uci_to_san: SAN when legal, the uci (or "") otherwise',
            JSON.stringify(us) === JSON.stringify(['e4', 'e2e5', 'e2e4', 'xx', '', 'a8=Q']), us);
        const sd = [c.safe_deselect_square(start, 'e2e4'), c.safe_deselect_square(start, 'xx'), c.safe_deselect_square('bad', 'e2e4'),
                    c.safe_deselect_square(start, 'g1f3'), c.safe_deselect_square(start, undefined)];
        ok('G2: safe_deselect_square: the first empty square the piece cannot reach, null when unsure',
            JSON.stringify(sd) === JSON.stringify(['a3', null, null, 'a3', null]), sd);
        const lcf = [c.last_capture_from(start, 'e2e4 d7d5 e4d5'), c.last_capture_from(start, 'e2e4 d7d5'), c.last_capture_from(start, ''),
                     c.last_capture_from(start, 'e2e4 e2e4'), c.last_capture_from(start, '  e2e4  d7d5  e4d5 ')];
        ok('G2: last_capture_from: the square the last move took on, null when it took nothing or the list does not replay',
            JSON.stringify(lcf) === JSON.stringify(['d5', null, null, null, 'd5']), lcf);
    }

    // ---- what goes into a copied PGN and analysis -------------------------------------------------
    {
        const c = mk({eval_seen: [], ply_facts: []}, [fnSrc('game_log_comment')]);
        c.eval_seen[1] = true; c.ply_facts[1] = {lines: [{score: 31}], depth: 22};
        c.eval_seen[2] = true; c.ply_facts[2] = {lines: [{mate: -3, score: 5}]};
        c.eval_seen[3] = false; c.ply_facts[3] = {lines: [{score: 10}], depth: 9};
        c.eval_seen[4] = true; c.ply_facts[4] = {lines: [{mate: NaN}], depth: 9};
        c.eval_seen[5] = true; c.ply_facts[5] = {lines: []};
        const lg = [1, 2, 3, 4, 5, 6].map(p => c.game_log_comment(p));
        ok('G2: game_log_comment: eval and depth when measured, mate over score, nothing for a filler or an unscored ply',
            JSON.stringify(lg) === JSON.stringify(['{[%eval 0.31] [%depth 22]}', '{[%eval #-3]}', '', '', '', '']), lg);
    }
    {
        const c = mk({config: {engine: 'stockfish-19-nnue', move_notation: 'uci', variant: 'chess'},
                      last_eval: {}, tablebase_label: () => '', notate: (f, m) => 'N:' + m}, [declSrc(src, 'pawns_text'), fnSrc('pv_moves'), fnSrc('pv_text'), fnSrc('analysis_text')]);
        ok('G2: analysis_text: nothing without a position', c.analysis_text() === null);
        c.last_eval.fen = 'F';
        c.last_eval.activeLines = 3;
        c.last_eval.lines = [{move: 'e2e4', score: 31, depth: 20, pv: 'e2e4 e7e5'}, {move: 'd2d4', mate: -2, score: 0}, null];
        const at = c.analysis_text();
        ok('G2: analysis_text: FEN, engine, score at depth, then one numbered row per line',
            at === 'FEN: F\nEngine: stockfish-19-nnue\nScore: +0.31 at depth 20\n1. N:e2e4 (+0.31)  e2e4 e7e5\n2. N:d2d4 (#-2)', at);
        c.last_eval.lines = [{move: 'e2e4', mate: 4}];
        c.last_eval.activeLines = 1;
        c.tablebase_label = () => 'TB: win';
        const at2 = c.analysis_text();
        ok('G2: analysis_text: a mate score, a missing depth and the tablebase line',
            at2 === 'FEN: F\nEngine: stockfish-19-nnue\nScore: mate in 4 at depth ?\nTB: win\n1. N:e2e4 (#4)', at2);
    }

    // ---- seeded draws, panel text helpers ---------------------------------------------------------
    {
        const c = mk({}, [fnSrc('hz_seeded')]);
        const a = c.hz_seeded('pos'), b = c.hz_seeded('pos'), d = c.hz_seeded('other');
        const xs = [a(), a(), a()], ys = [b(), b(), b()], zs = [d(), d(), d()];
        ok('G2: hz_seeded: one string always draws the same sequence, another a different one, all in [0,1)',
            JSON.stringify(xs) === JSON.stringify(ys) && JSON.stringify(xs) !== JSON.stringify(zs)
            && xs.concat(zs).every(v => v >= 0 && v < 1), xs);
    }
    {
        const c = mk({native_setup_hint: () => 'HINT', TABLEBASE_MAX_MEN: 7}, [fnSrc('feature_rows'), fnSrc('health_rows')]);
        const rows = c.health_rows(undefined);
        ok('G2: health_rows: an empty state reports every row, the native host as not applicable',
            JSON.stringify(rows.map(r => [r.label, r.ok])) === JSON.stringify([['Site recognised', false], ['Board found', false],
                ['Position read', false], ['Settings received', false], ['Engine loaded', false], ['Native host', null],
                ['Engine lines', null], ['Player book', null], ['Tablebase', null]]), rows);
        const r2 = c.health_rows({site: 'lichess', board: true, fen: 'F', config: true, engine: true, engineName: 'sf', usesNative: true, nativeUp: false});
        ok('G2: health_rows: a native engine whose host is down names the setup step',
            r2[0].detail === 'lichess' && r2[4].detail === 'sf' && r2[5].ok === false && r2[5].detail === 'the host is not answering -- HINT', r2);
    }
    {
        const c = mk({config: {}, paced_move_target_ms: () => null, humanize_presearch_ms: () => null}, [fnSrc('estimated_move_total_ms')]);
        const e1 = c.estimated_move_total_ms('F');
        c.humanize_presearch_ms = () => 500;
        const e2 = c.estimated_move_total_ms('F');
        c.paced_move_target_ms = () => ({ms: 0});
        const e3 = c.estimated_move_total_ms('F');
        c.paced_move_target_ms = () => ({ms: 800});
        const e4 = c.estimated_move_total_ms('F');
        c.config.mirror_mode = true;
        const e5 = c.estimated_move_total_ms('F');
        ok('G2: estimated_move_total_ms: nothing, Humanize, an instant low clock, Clock Mode, Mirror Time',
            JSON.stringify([e1, e2, e3, e4, e5]) === JSON.stringify([null, {ms: 500, source: 'Humanize'}, null,
                {ms: 800, source: 'Clock Mode'}, {ms: 800, source: 'Mirror Time'}]), [e1, e2, e3, e4, e5]);
    }
    {
        const c = mk({explorer_data: null, last_eval: {fen: 'F'}, user_color: (k, d) => d}, [between('const BOOK_COLORS', 'let engine_hint_arrows'),
            fnSrc('book_arrow_specs')]);
        ok('G2: book_arrow_specs: nothing for another position', JSON.stringify(c.book_arrow_specs()) === '[]');
        c.explorer_data = {fen: 'F', moves: [{uci: 'e2e4', white: 50, draws: 30, black: 20}, {uci: 'd2d4', white: 10, black: 15},
            {uci: 'c2c4'}, {uci: 'g1f3', white: 1}, {uci: 'b2b3', white: 1}, {uci: 'g2g3', white: 1}]};
        const sp = c.book_arrow_specs();
        ok('G2: book_arrow_specs: top five, width by popularity, one colour each',
            JSON.stringify(sp) === JSON.stringify([{move: 'e2e4', width: 0.26, color: '#14b8a6'}, {move: 'd2d4', width: 0.13 + 0.13 * 0.25, color: '#ec4899'},
                {move: 'c2c4', width: 0.13, color: '#22d3ee'}, {move: 'g1f3', width: 0.13 + 0.13 * 0.01, color: '#a3e635'},
                {move: 'b2b3', width: 0.13 + 0.13 * 0.01, color: '#fb7185'}]), sp);
        ok('G2: book_arrow_specs: an explicit fen wins over the one on screen', c.book_arrow_specs('G').length === 0);
    }

    // ---- arrows drawn on the panel board -----------------------------------------------------------
    {
        const out = [];
        const overlay = {insertAdjacentHTML: (w, h) => out.push(h), lastElementChild: {remove: () => out.push('REMOVED')}};
        const c = mk({config: {arrow_opacity: 75}, board: {orientation: () => 'white'}, turn: 'w', PANEL_ASSETS: null, IS_CONTENT_SCRIPT: true},
            [fnSrc('arrow_alpha'), fnSrc('arrow_piece_src'), fnSrc('arrow_badge_svg'), fnSrc('draw_move')]);
        c.draw_move('e2e4', 'rgb(1, 2, 3)', overlay, 0.2, 1, '+0.3');
        const h = out.join('');
        ok('G2: draw_move: a straight arrow is shortened at both ends in board units',
            /x1='4\.5' y1='6\.4' x2='4\.5' y2='4\.9'/.test(h) && h.includes("marker id='arrow-rgb-1--2--3-'") && h.includes("stroke-width='0.2'"), h);
        ok('G2: draw_move: rank and label ride at the head', h.includes(">1</text>") && h.includes(">+0.3</text>"));
        out.length = 0;
        c.draw_move('g1f3', '#fff', overlay);
        const h2 = out.join('');
        ok('G2: draw_move: a diagonal arrow keeps its unit-vector geometry',
            h2.includes("x1='6.455278640450004' y1='7.410557280900008' x2='5.678885438199983' y2='5.857770876399966'"), h2);
        out.length = 0;
        c.board.orientation = () => 'black';
        c.draw_move('e2e4', '#fff', overlay);
        ok('G2: draw_move: a flipped board mirrors the squares', /x1='3\.5' y1='1\.6' x2='3\.5' y2='3\.1'/.test(out.join('')), out.join(''));
        out.length = 0;
        c.draw_move('(none)', '#fff', overlay);
        c.draw_move('e2e4', '#fff', overlay, 0);
        ok('G2: draw_move: "(none)" removes the last arrow, a zero width draws nothing', JSON.stringify(out) === '["REMOVED"]', out);
    }

    // ---- messages the panel sends ------------------------------------------------------------------
    {
        const calls = [];
        const c = mk({call_backend: (url, data) => { calls.push([url, data]); return Promise.resolve('R'); }, backend_clicked: (r) => r,
                      send_to_active_tab: (m) => calls.push(m)},
            [fnSrc('request_backend_click'), fnSrc('request_backend_drag'), fnSrc('request_draw_hint'),
             fnSrc('request_clear_hint'), fnSrc('request_console_log'), fnSrc('request_double_premove').replace('fresh_timing()', "'T'")]);
        c.request_backend_click(1, 2); c.request_backend_drag(1, 2, 3, 4, 250); c.request_backend_drag(1, 2, 3, 4, NaN);
        c.request_draw_hint(['a']); c.request_draw_hint(['b'], {x: 1}); c.request_clear_hint(); c.request_console_log('hi');
        c.request_double_premove(['e2e4', 'e7e5']);
        ok('G2: backend and hint requests keep their exact payloads', JSON.stringify(calls) === JSON.stringify([
            ['http://localhost:8080/performClick', {x: 1, y: 2}],
            ['http://localhost:8080/performDrag', {x0: 1, y0: 2, x1: 3, y1: 4, ms: 250}],
            ['http://localhost:8080/performDrag', {x0: 1, y0: 2, x1: 3, y1: 4, ms: 0}],
            {drawHint: true, arrows: ['a'], region: null}, {drawHint: true, arrows: ['b'], region: {x: 1}},
            {clearHint: true}, {consoleMessage: 'hi'},
            {automove: true, premoves: ['e2e4', 'e7e5'], deselect: null, verify: false, timing: 'T', manual: false}]), calls);
    }
    {
        const sent = [], counted = [];
        const c = mk({setup_fen: null, config: {puzzle_mode: false}, last_eval: {fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'},
                      our_side: () => 'black', safe_deselect_square: () => 'a3', move_situation: () => ({}), fresh_timing: () => ({think_time: 400}),
                      our_turn_at: 0, session_counted_fen: null, session_note_move: (ms) => counted.push(ms), analysed_push_key: 'K',
                      bgTrace: () => {}, send_to_active_tab: (m) => sent.push(m), puzzle_key: () => '', puzzle_last_sent: {}},
            [fnSrc('request_automove').replace(/^function request_automove/, 'function request_automove_')]);
        c.request_automove_('e7e5', 900, false);
        c.request_automove_('e7e5', null, true);
        ok('G2: request_automove: an on-turn move ships move/think/timing/forPush and is counted once',
            JSON.stringify(sent) === JSON.stringify([
                {automove: true, move: 'e7e5', deselect: 'a3', verify: true, think: 900, timing: {think_time: 400}, manual: false, forPush: 'K'},
                {automove: true, move: 'e7e5', deselect: 'a3', verify: true, think: null, timing: {think_time: 400}, manual: true, forPush: 'K'}])
            && JSON.stringify(counted) === '[900]', [sent, counted]);
        sent.length = 0;
        c.config.puzzle_mode = true;
        c.request_automove_('e7e5', 900, true);
        ok('G2: request_automove: Puzzle Mode ships the move as a one-move pv without think',
            JSON.stringify(sent) === JSON.stringify([{automove: true, pv: ['e7e5'], deselect: 'a3', verify: true, timing: {think_time: 400}, manual: true, forPush: 'K'}]), sent);
        sent.length = 0;
        c.setup_fen = 'X';
        c.request_automove_('e7e5', 900, true);
        ok('G2: request_automove: nothing is sent while the panel holds a position', sent.length === 0);
    }

    // ---- quick settings mirror and the update notice ----------------------------------------------
    {
        const els = {qs_move: {value: '300'}};
        const c = mk({PANEL_ROOT: {getElementById: (id) => els[id] || null}, HOTKEY_TOGGLES: {}, config: {move_time: 300},
                      tb_show: () => 'both', skill_label: (v) => 'L' + v, apply_search_mode_ui: () => {}, mark_autoplay_overridden: () => {}},
            [fnSrc('sync_quick_settings')]);
        c.sync_quick_settings();
        const same = els.qs_move.value;
        c.config.move_time = 450;
        c.sync_quick_settings();
        const moved = els.qs_move.value;
        delete c.config.move_time;
        c.sync_quick_settings();
        ok('G2: sync_quick_settings: Move Time follows config, an equal value is left alone, an unset one is written through',
            same === '300' && moved === 450 && els.qs_move.value === undefined, [same, moved, els.qs_move.value]);
    }
    {
        const sent = [];
        let ready = null, lastError = null;
        const chrome = {runtime: {sendMessage: (m, cb) => { sent.push(m); if (cb) cb(ready); }, get lastError() { return lastError; }}};
        const c = mk({chrome, UPDATE_REPO_SLUG: 'o/r'}, [fnSrc('show_update_notice')]);
        const mkEl = () => ({hidden: true, textContent: '', href: ''});
        const res = {latest: '9.9', current: '9.8'};
        const el1 = mkEl();
        c.show_update_notice(el1, res);
        let prevented = 0;
        el1.onclick({preventDefault: () => prevented++});
        ok('G2: show_update_notice: not set up -> the release page, opened by the worker',
            el1.textContent === 'Update available - v9.9 (you have v9.8)' && !el1.hidden && el1.href === 'https://github.com/o/r/releases/latest'
            && prevented === 1 && JSON.stringify(sent.slice(-1)) === JSON.stringify([{openUrl: 'https://github.com/o/r/releases/latest'}]), [el1, sent]);
        ready = {ok: true};
        const el2 = mkEl();
        c.show_update_notice(el2, {...res, url: 'U'});
        el2.onclick({preventDefault() {}});
        ok('G2: show_update_notice: ready -> one click installs; an explicit url is kept on the anchor',
            el2.textContent === 'Update available - v9.9 (you have v9.8) - click to install' && el2.href === 'U'
            && JSON.stringify(sent.slice(-1)) === JSON.stringify([{startUpdate: true}]), [el2, sent.slice(-1)]);
        ready = {enabled: true};
        const el3 = mkEl();
        c.show_update_notice(el3, res);
        el3.onclick({preventDefault() {}});
        ok('G2: show_update_notice: enabled but not ready -> the Updates section',
            el3.textContent === 'Update available - v9.9 - finish setting up automatic updates'
            && JSON.stringify(sent.slice(-1)) === JSON.stringify([{openUpdates: true}]), [el3, sent.slice(-1)]);
        lastError = {message: 'gone'}; ready = {ok: true};
        const el4 = mkEl();
        c.show_update_notice(el4, res);
        ok('G2: show_update_notice: a dead worker leaves the plain notice', el4.textContent === 'Update available - v9.9 (you have v9.8)');
    }

    // ---- styles ------------------------------------------------------------------------------------
    {
        const c = mk({config: {variant: 'chess'}}, [between('const PLAYSTYLE_MARGIN', 'function style_score'), fnSrc('style_score')]);
        const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const styles = ['attacking', 'quiet', 'greedy', 'space', 'sacrifice', 'safe', 'ultra', 'disrespect', 'balanced'];
        const s1 = styles.map(s => c.style_score(start, 'e2e4', s, 0, 0));
        ok('G2: style_score: e2e4 from the start for every style',
            JSON.stringify(s1) === JSON.stringify([0, 0, 0, 4, 0, 0, 0, 0, 0]), s1);
        ok('G2: style_score: an illegal move has no opinion', c.style_score(start, 'e2e5', 'attacking', 0, 0) === null);
        ok('G2: style_score: drawish reads the engine number, 0 without one',
            c.style_score(start, 'e2e4', 'drawish', 30, 0) === -30 && c.style_score(start, 'e2e4', 'drawish', NaN, 0) === 0);
        const q2 = c.style_score('4k3/P7/8/8/8/8/8/Q3K3 w - - 0 1', 'a7a8q', 'disrespect', 0, 0);
        const q1 = c.style_score('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8q', 'disrespect', 0, 0);
        ok('G2: style_score: Disrespect scores a second queen (+5) on top of a rim pawn (+2)', q2 === 7 && q1 === 2, [q2, q1]);
        const kw = c.style_score('8/8/4k3/8/8/8/3K4/8 w - - 0 50', 'd2d3', 'disrespect', 700, 900);
        ok('G2: style_score: Disrespect walks the king toward theirs only once winning', kw === 1, kw);
        const cap = c.style_score('4k3/8/8/3p4/4N3/8/8/4K3 w - - 0 1', 'e4d6', 'ultra', 0, 0);
        const gr = c.style_score('4k3/8/8/3q4/4N3/8/8/4K3 w - - 0 1', 'e4f6', 'attacking', 0, 0);
        ok('G2: style_score: Ultra scores a knight check two squares from the king as 4 + 1; Attacking calls the check forcing',
            cap === 4 + 1 && gr === 2, [cap, gr]);
    }

    // ---- the mix scaled to the clock ---------------------------------------------------------------
    {
        const logs = [];
        const c = mk({console: {log: (s) => logs.push(s)}, config: {maia3_elo: 1500},
                      humanize_rates: () => ({top: 100}), humanize_flag: () => true,
                      humanize_tc_inputs: () => ({tc: 'blitz', frac: 0.5, phase: 'm'}),
                      hz_tc_mult: (cls, tc, frac, phase, elo) => ({inaccuracy: 2, mistake: 3, blunder: 4})[cls] + (elo === 1500 && tc === 'blitz' ? 0 : 100),
                      hz_scale_rates: (r, m) => ({r, m})}, [fnSrc('humanize_rates_now')]);
        const got = c.humanize_rates_now('F', true);
        ok('G2: humanize_rates_now: the three error classes are scaled in order, and one log line says by how much',
            JSON.stringify(got) === JSON.stringify({r: {top: 100}, m: {inaccuracy: 2, mistake: 3, blunder: 4}})
            && logs.length === 1 && logs[0] === 'Humanize clock scale: blitz, 50% clock, phase m: inaccuracy x2.00, mistake x3.00, blunder x4.00', [got, logs]);
        c.humanize_flag = () => false;
        ok('G2: humanize_rates_now: off, the sliders as set', JSON.stringify(c.humanize_rates_now('F')) === '{"top":100}');
        c.humanize_flag = () => true; c.humanize_tc_inputs = () => null;
        ok('G2: humanize_rates_now: no clock read, the sliders as set', JSON.stringify(c.humanize_rates_now('F')) === '{"top":100}' && logs.length === 1);
    }
}

// G4: review-4pc.js internals (score reading, mover resolution, seat lookup, error text).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const q = fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8');
    const fnSrc = (src, name) => '\n' + declSrc(src, name) + '\n';
    const c = vm.createContext({console});
    c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext((declsOf(q, ['SEATS', 'SEAT_NAME', 'TEAM_OF', 'TEAM_NAME']) + '\n')
        + ['lineCp', 'moverOf', 'seatOfMove', 'errorText', 'toTeamCp', 'scoreText'].map(n => fnSrc(q, n)).join('\n')
        + '\nthis.T = {lineCp, moverOf, seatOfMove, errorText, toTeamCp, scoreText};', c);
    const T = c.T;
    eq('G4: 4PC lineCp prefers score, then cp, then a mate encoded by distance',
        [T.lineCp({score: 5, cp: 9}, 100000), T.lineCp({cp: 9}, 100000), T.lineCp({mate: 2}, 100000), T.lineCp({mate: -3}, 100000), T.lineCp({mate: 0}, 100000), T.lineCp({}, 100000)],
        [5, 9, 99998, -99997, 100000, null]);
    eq('G4: 4PC toTeamCp flips Blue and Green to Red/Yellow\'s terms and refuses a non-number',
        [T.toTeamCp(50, 'R'), T.toTeamCp(50, 'B'), T.toTeamCp(50, 'Y'), T.toTeamCp(50, 'G'), T.toTeamCp('50', 'R'), T.toTeamCp(null, 'R')], [50, -50, 50, -50, null, null]);
    eq('G4: 4PC scoreText prints pawns or #N', [T.scoreText(123), T.scoreText(99997), T.scoreText(-99995), T.scoreText(null), T.scoreText(0)], ['1.23', '#3', '#-5', null, '0.00']);
    eq('G4: 4PC errorText names the move a bad PGN4 broke at', [T.errorText({error: 'bad'}), T.errorText({error: 'bad', ply: 4})],
        ['bad', "bad (move 5, counting every player's move from the start)"]);
    const fen4 = 'R-0,0,0,0-1,1,1,1-1,1,1,1-0,0,0,0-0-' + ['14', '14', '14', '14', '14', '14', '14', '14', '14', '14', '14', '3,rP,10', '3,bK,dyQ,9', '14'].join('/');
    eq('G4: 4PC seatOfMove finds the live piece on the from-square, null for dead material or nothing',
        [T.seatOfMove(fen4, 'd3d4'), T.seatOfMove(fen4, 'd2e2'), T.seatOfMove(fen4, 'e2e3'), T.seatOfMove(fen4, 'a1a2'), T.seatOfMove(fen4, 'z9'), T.seatOfMove(null, 'd3d4'), T.seatOfMove(fen4, null)],
        ['R', 'B', null, null, null, null, null]);
    const f = {turn: 'R', fen4, alive: [true, true, true, true]};
    eq('G4: 4PC moverOf skips a stuck seat, keeps the leaving seat on a terminator, and reads the last FFA frame from the best move',
        [T.moverOf(f, {move: 'x', alive: [false, true, true, true]}, false), T.moverOf(f, {move: 'x', alive: [true, true, true, true]}, false),
         T.moverOf(f, {move: null, token: 'R', alive: [false, true, true, true]}, false), T.moverOf(f, {move: null, token: '#', alive: [false, true, true, true]}, true),
         T.moverOf(f, {move: null, token: '#', alive: [false, true, true, true]}, false), T.moverOf(f, null, true, 'd3d4'), T.moverOf(f, null, true, 'd2e2'),
         T.moverOf({...f, alive: [true, false, true, true]}, null, true, 'd2e2'), T.moverOf(f, null, false), T.moverOf({turn: 'X'}, {move: 'a', alive: [true, true, true, true]}, false),
         T.moverOf(f, {move: 'x', alive: [false, false, false, false]}, false)],
        ['B', 'R', 'R', 'B', 'R', 'R', 'B', 'R', 'R', 'X', 'R']);
}


// ==== SUGGEST A HUMAN ERROR ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const sl = (a, b) => psrc.slice(psrc.indexOf(a), psrc.indexOf(b));
    const blocks = sl('// ==== HUMANIZE GUARDS ====', '// ==== END HUMANIZE GUARDS ====') + sl('// ==== HUMANIZE MATCH ====', '// ==== END HUMANIZE MATCH ====')
        + sl('// ==== HUMAN ERROR ====', '// ==== END HUMAN ERROR ====');
    // ---- the chooser, pure
    const g = vm.createContext({}); g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), g);
    vm.runInContext(blocks, g);
    const v = (e) => JSON.parse(vm.runInContext(`JSON.stringify(${e})`, g));
    vm.runInContext(`var C = [{move:'a', drop:6, cp:-60}, {move:'b', drop:8, cp:-80}, {move:'c', drop:12, cp:-120}, {move:'d', drop:3, cp:-30}, {move:'e', drop:90, cp:-99900}];
        var P = new Map([['a', 0.004], ['b', 0.3], ['c', 0.1], ['d', 0.9], ['e', 0.5]]);`, g);
    ok('a Maia-weighted error: only moves Maia gives 1%+, drawn by their probability (0.75 / 0.25 here), never the sub-edge d, the sub-1% a or the mate-losing e',
       v('hz_human_error_pick(C, {probs: P, rnd: () => 0}).move') === 'b' && v('hz_human_error_pick(C, {probs: P, rnd: () => 0.99}).move') === 'c'
       && v('hz_human_error_pick(C, {probs: P, rnd: () => 0}).source') === 'maia');
    const draws = v(`(() => { const r = hz_seeded('x'); const n = {}; for (let i = 0; i < 4000; i++) { const m = hz_human_error_pick(C, {probs: P, rnd: r}).move; n[m] = (n[m] || 0) + 1; } return n; })()`);
    ok('...over 4000 seeded draws only b and c come up, b three times as often', Object.keys(draws).sort().join() === 'b,c' && Math.abs(draws.b / 4000 - 0.75) < 0.03, draws);
    ok('...a position where Maia gives every candidate under 1% shows nothing',
       v(`hz_human_error_pick([{move:'a', drop:6, cp:-60}, {move:'x', drop:9, cp:-90}], {probs: new Map([['a', 0.002]])})`) === null);
    ok('...a Maia-natural hang (2%+) is allowed through, a hang Maia does not back is refused',
       v(`hz_human_error_pick([{move:'h', drop:9, cp:-90}], {probs: new Map([['h', 0.05]]), hangsOf: () => true, rnd: () => 0}).move`) === 'h'
       && v(`hz_human_error_pick([{move:'h', drop:9, cp:-90}], {probs: new Map([['h', 0.015]]), hangsOf: () => true, rnd: () => 0})`) === null);
    const kind = "(u) => ({a: 'quiet', b: 'hung', c: 'quiet', d: 'quiet'})[u]";
    ok('without Maia a quiet error beats a hung pawn even when the pawn gives away less; the smallest loss decides inside a kind',
       v(`hz_human_error_pick([{move:'b', drop:5.5, cp:-55}, {move:'c', drop:12, cp:-120}, {move:'a', drop:6, cp:-60}], {typeOf: ${kind}}).move`) === 'a'
       && v(`hz_human_error_pick([{move:'b', drop:5.5, cp:-55}, {move:'c', drop:12, cp:-120}], {typeOf: ${kind}}).move`) === 'c'
       && v(`hz_human_error_pick([{move:'b', drop:5.5, cp:-55}], {typeOf: ${kind}}).source`) === 'engine');
    ok('...a hidden error (looks fine at the shallow depth) comes before a quiet one, and the shallow read is optional',
       v(`hz_human_error_pick([{move:'a', drop:6, cp:-60}, {move:'c', drop:12, cp:-120}], {typeOf: ${kind}, hiddenOf: (u) => u === 'c'}).move`) === 'c'
       && v(`hz_human_error_pick([{move:'a', drop:6, cp:-60}, {move:'c', drop:12, cp:-120}], {typeOf: ${kind}, hiddenOf: null}).move`) === 'a');
    ok('nothing when no line gives away 5% win (4.99 is not an inaccuracy, 5 is), and never a line that loses to mate, with or without Maia',
       v(`hz_human_error_pick([{move:'a', drop:4.99, cp:-50}, {move:'d', drop:0, cp:0}])`) === null
       && v(`hz_human_error_pick([{move:'a', drop:5, cp:-50}]).cls`) === 2
       && v(`hz_human_error_pick([C[4]])`) === null && v(`hz_human_error_pick([C[4]], {probs: P})`) === null && v('hz_human_error_pick([])') === null);
    ok('...a hung minor piece is refused without Maia backing (the guards\' rule); the class and its glyph follow the win% given away',
       v(`hz_human_error_pick([{move:'h', drop:9, cp:-90}], {hangsOf: () => true})`) === null
       && v('[6, 12, 25].map(d => HZ_ERR_MARK[hz_human_error_pick([{move:"a", drop:d, cp:-60}]).cls]).join()') === '?!,?,??'
       && v('HZ_ERR_NAME.slice(2).join()') === 'inaccuracy,mistake,blunder');
    ok('the Maia draw is seeded from the position: the same position always draws the same, another may not',
       v(`(() => { const a = hz_seeded('p1'), b = hz_seeded('p1'), c = hz_seeded('p2'); return [a(), a(), a()].join() === [b(), b(), b()].join() && a() !== c(); })()`));
    { // the real classifier on the real chess.js: a king step that still guards the pawn is quiet, one that walks away hangs it
        const fen = '4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 1';
        ok('...with the real hz_type_classifier: the quiet king move is suggested over the hung pawn',
           v(`hz_human_error_pick([{move:'e1f1', drop:5.5, cp:-55}, {move:'e1e2', drop:6, cp:-60}], {typeOf: hz_type_classifier(Chess, 'chess', ${JSON.stringify(fen)})}).move`) === 'e1e2');
    }
    // ---- the panel half: once per position, waits for the search and for Maia, display only
    const FEN = '4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 1';
    const ec = vm.createContext({}); ec.self = ec;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), ec);
    const fnSrc = (name) => declSrc(psrc, name) + '\n';
    vm.runInContext(`var config = {human_error: true, variant: 'chess', engine: 'sf'}; var turn = 'w'; var last_eval = {fen: '', lines: [], activeLines: 0};
        var ONE_PASS_ENGINES = ['maia']; function our_turn_now() { return true; } var maia = null; function hz_maia_probs() { return maia; }
        var flags = {humanize_maia: false}; function humanize_flag(k, d) { return k in flags ? flags[k] : d; } function effective_multipv() { return 20; }
        var updates = 0, draws = 0; function update_best_move() { updates++; } function draw_moves() { draws++; }
        function user_color(k, d) { return d; } function notate(f, u) { return u; }`, ec);
    vm.runInContext(fnSrc('win_percent') + fnSrc('line_cp_ours') + blocks
        + (declsOf(psrc, ['HUMAN_ERROR_MIN_DEPTH', 'HUMAN_ERROR_COLOR', 'human_error_state', 'human_error_maia_expected', 'human_error_hidden_of', 'human_error_compute', 'refresh_human_error', 'human_error_shown', 'human_error_label']) + '\n'), ec);
    const e = (x) => vm.runInContext(x, ec);
    const mk = (fen, depth, scores) => e(`last_eval = {fen: ${JSON.stringify(fen)}, activeLines: ${scores.length}, lines: ${JSON.stringify(['d2d4', 'e1e2', 'e1f1'].slice(0, scores.length).map((m, i) => ({move: m, pv: m, score: scores[i], depth})))}}`);
    mk(FEN, 8, [20, -60, -90]); e('refresh_human_error(false)');
    ok('a search still at depth 8 shows nothing and decides nothing', e('human_error_state.done') === false && e('human_error_shown()') === null);
    mk(FEN, 14, [20, -60]); e('last_eval.activeLines = 3'); e('refresh_human_error(false)');
    ok('...a depth-14 frame with fewer lines than the search is delivering does not decide on a partial list', e('human_error_state.done') === false);
    mk(FEN, 14, [20, -60, -90]); e('refresh_human_error(false)');
    ok('...the first complete depth-12+ frame decides: the quiet king move, repainted once',
       e('human_error_shown().move') === 'e1e2' && e('updates') === 1 && e('draws') === 1);
    ok('...labelled as an error with its cost: "Human error: e1e2?! -0.8 (inaccuracy)"',
       /Human error: e1e2\?! -0\.8 \(inaccuracy\)/.test(e('human_error_label()')) && /color:#a0522d/.test(e('human_error_label()')));
    mk(FEN, 20, [20, 10, -60]); e('refresh_human_error(false)'); e('refresh_human_error(true)');
    ok('...and it stays: later frames and the bestmove of the same position do not swap it or repaint', e('human_error_shown().move') === 'e1e2' && e('updates') === 1);
    e('config.human_error = false');
    ok('...switched off it is gone from the label and the board', e('human_error_shown()') === null && e('human_error_label()') === '');
    e('config.human_error = true; last_eval.fen = "4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 2"; flags.humanize_maia = true');
    mk('4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 2', 16, [20, -60, -90]); e('refresh_human_error(false)');
    ok('with a Maia option on, a settled search waits for the net rather than locking an engine-only pick', e('human_error_state.done') === false);
    e('refresh_human_error(true)');
    ok('...the bestmove decides with what there is (engine only)', e('human_error_state.basis') === 'engine' && e('human_error_shown().move') === 'e1e2');
    e("maia = new Map([['e1f1', 0.2], ['e1e2', 0.004]])"); e('refresh_human_error(false)');
    ok('...and when Maia answers late the pick is replaced once by the Maia one, then kept',
       e('human_error_state.basis') === 'maia' && e('human_error_shown().move') === 'e1f1' && e('human_error_shown().source') === 'maia');
    e('refresh_human_error(false)'); e('refresh_human_error(true)');
    ok('...kept', e('human_error_shown().move') === 'e1f1');
    e('maia = null; flags = {humanize_maia: false}; function hz_hidden_of(sh, u) { return sh.get(u) === true; }');
    mk('4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 3', 16, [20, -60, -90]); e("last_eval.shallow = new Map([['e1f1', true]])"); e('refresh_human_error(false)');
    ok('where the build has the shallow read, a hidden error is preferred without Maia', e('human_error_shown().move') === 'e1f1');
    mk('4k3/8/8/8/1b6/8/3P4/4K3 w - - 0 4', 16, [20, 15]); e('refresh_human_error(false)');
    ok('a position whose alternatives lose nothing shows nothing', e('human_error_state.done') === true && e('human_error_shown()') === null);

    // ---- wiring
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS = ['), psrc.indexOf('];', psrc.indexOf('const LIVE_CONFIG_KEYS = [')));
    ok('Suggest a Human Error is OFF by default (page and panel), has its settings row, and applies live to an open panel',
       /registerFormElement\('human_error', '[^']+:', 'checkbox', false\)/.test(gj) && /id="human_error_checkbox"/.test(gh)
       && /data-i18n-tip="set\.tip\.human_error"/.test(gh) && /data-i18n="set\.human_error"/.test(gh)
       && /\.\.\.Object\.fromEntries\(\[[^\]]*'human_error'[^\]]*\]\.map\(k => \[k, JSON\.parse\(MephistoConfig\.get\(k\)\) \|\| false\]\)\)/.test(psrc) && /'human_error'/.test(live));
    ok('...its arrow colour is a real family: in ARROW_COLOR_KEYS, with a picker and a default on the Appearance page',
       /ARROW_COLOR_KEYS = \[[^\]]*'arrow_color_human_error'/.test(psrc) && /id="arrow_color_human_error_picker"/.test(ah)
       && /\['arrow_color_human_error', '#a0522d'\]/.test(aj) && /HUMAN_ERROR_COLOR = '#a0522d'/.test(psrc));
    const keys = ['set.human_error', 'set.tip.human_error', 'panel.msg.human_error', 'panel.human_error.inaccuracy', 'panel.human_error.mistake',
                  'panel.human_error.blunder', 'set.arrow_color_human_error', 'set.tip.arrow_color_human_error'];
    const dir = ROOT + '/src/i18n/locales/', files = fs.readdirSync(dir);
    const loc = Object.fromEntries(files.map(f => [f.replace('.json', ''), JSON.parse(fs.readFileSync(dir + f, 'utf8'))]));
    const ph = (x) => (String(x).match(/\{\w+\}/g) || []).sort().join();
    const bad = [];
    for (const [l, d] of Object.entries(loc)) for (const k of keys) {
        if (typeof d[k] !== 'string' || !d[k].trim()) bad.push(`${l}:${k} missing`);
        else if (l !== 'en' && d[k] === loc.en[k] && !/^panel\.human_error\.blunder$/.test(k) || ph(d[k]) !== ph(loc.en[k])) bad.push(`${l}:${k}`);
    }
    ok(`...${keys.length} strings in all ${files.length} locales, translated, placeholders identical to English`, files.length === 14 && !bad.length, bad.join(' '));
    const bodyOf = (name) => { try { return declSrc(psrc, name) + '\n'; } catch (e) { return null; } };
    const DISPLAY = /human_error|HZ_ERR_|hz_human_error|hz_seeded/;
    const readers = ['on_engine_best_move', 'humanize_pick', 'request_automove', 'maybe_premove_forced_reply', 'premove_certified', 'premove_reply_playable',
                     'premove_instant_reply', 'playstyle_pick', 'contempt_pick', 'draw_safety_net', 'humanize_target_pick'];
    ok('DISPLAY ONLY: the move paths (autoplay decision, humanize pick, premove, playstyle, contempt, safety net) never mention the suggestion',
       readers.every(n => bodyOf(n) !== null && !DISPLAY.test(bodyOf(n))), readers.filter(n => bodyOf(n) === null || DISPLAY.test(bodyOf(n))));
    const users = new Set();
    for (const m of psrc.matchAll(/human_error_(?:state|shown|compute|label|hidden_of)|refresh_human_error|hz_human_error_pick/g)) {
        const at = psrc.lastIndexOf('\nfunction ', m.index);
        const top = psrc.lastIndexOf('\n}\n', m.index);
        if (at > top) users.add(/function ([\w$]+)/.exec(psrc.slice(at + 1, at + 80))[1]);
        else users.add('<top level>');
    }
    const USERS = '<top level>,draw_moves,human_error_compute,human_error_hidden_of,human_error_label,human_error_shown,hz_human_error_pick,on_engine_response,on_native_info,paint_lines,readout_extras,refresh_human_error,request_humanize_maia';
    ok('...the only code that touches it is the chooser, its panel half (and its state), the repaint hooks, the arrow and the label',
       [...users].sort().join() === USERS, [...users].sort().join());
    ok('...the bestmove hooks run AFTER the move decision, never before it',
       /on_engine_best_move\(last_eval\.bestmove, last_eval\.threat, true\);\n\s*refresh_human_error\(true\);/.test(psrc)
       && /on_engine_best_move\(best, threat, true\);\n\s*refresh_human_error\(true\);/.test(psrc));
    const rq = bodyOf('request_humanize_maia');
    ok('...and it never fetches the Maia net by itself: the request still needs a Maia option already on',
       rq.indexOf("if (!humanize_flag('humanize_maia', HZ_MAIA_DEFAULT)) return;") > 0
       && rq.indexOf("if (!humanize_flag('humanize_maia', HZ_MAIA_DEFAULT)") < rq.indexOf('human_once('));
}
// ==== END PANEL CLICK-THROUGH ONLY UNDER THE PANEL ====

// ==== EVALS ON YOUR ARROWS ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnOf = (src, name) => declSrc(src, name) + '\n';
    const cc = vm.createContext({});
    vm.runInContext("const USER_ARROW_BRUSHES = new Set(['green', 'red', 'blue', 'yellow']);" + fnOf(csrc, 'parseCgHash'), cc);
    const h = (x) => vm.runInContext(`parseCgHash(${JSON.stringify(x)})`, cc);
    ok('a lichess user arrow (cgHash "696,696,1,e2,e4,green") reads as e2e4, in every user brush',
       h('696,696,1,e2,e4,green') === 'e2e4' && h('696,696,0,g8,f6,red') === 'g8f6' && h('696,696,1,a7,a8,yellow') === 'a7a8' && h('696,696,1,h1,h8,blue') === 'h1h8');
    ok('...a circle, the site\'s own pale shapes and junk are not arrows',
       h('696,696,1,e4,green') === null && h('696,696,1,e2,e4,paleBlue') === null && h('') === null && h(null) === null);

    const ec = vm.createContext({}); ec.self = ec;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), ec);
    vm.runInContext(['pawns_text', 'ua_move_after', 'ua_result', 'ua_parse_info', 'ua_label'].map(n => fnOf(psrc, n)).join(''), ec);
    const e = (x) => vm.runInContext(x, ec);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const a = e(`ua_move_after(${JSON.stringify(START)}, 'e2e4', 'chess')`);
    ok('a drawn legal move gives the position after it, Black to move',
       a && a.uci === 'e2e4' && a.sideAfter === 'b' && /^rnbqkbnr\/pppppppp\/8\/8\/4P3\/8\/PPPP1PPP\/RNBQKBNR b KQkq/.test(a.fenAfter) && !a.mated && !a.stalemate, a);
    ok('...an arrow that is not a legal move here (an idea, the other side\'s piece, junk) is nothing',
       e(`ua_move_after(${JSON.stringify(START)}, 'e2e5', 'chess')`) === null && e(`ua_move_after(${JSON.stringify(START)}, 'e7e5', 'chess')`) === null
       && e(`ua_move_after(${JSON.stringify(START)}, 'x', 'chess')`) === null);
    const promo = e(`ua_move_after('8/4P3/8/8/8/8/k7/4K3 w - - 0 1', 'e7e8', 'chess')`);
    ok('...a pawn drawn to its last rank is the queen promotion', promo && promo.uci === 'e7e8q', promo);
    const mate = e(`ua_move_after('6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1', 'a1a8', 'chess')`);
    ok('...a mating arrow says so without a search', mate && mate.mated === true, mate);

    ok('info lines parse: multipv, cp or mate, the first pv move; bounds and pv-less lines do not count',
       JSON.stringify(e(`ua_parse_info('info depth 12 seldepth 18 multipv 2 score cp -35 nodes 9 nps 9 pv e7e5 g1f3')`)) === '{"k":2,"cp":-35,"pv":"e7e5"}'
       && JSON.stringify(e(`ua_parse_info('info depth 9 multipv 1 score mate -2 nodes 9 pv d8h4')`)) === '{"k":1,"mate":-2,"pv":"d8h4"}'
       && e(`ua_parse_info('info depth 12 multipv 1 score cp 40 lowerbound nodes 9 pv e7e5')`) === null
       && e(`ua_parse_info('info depth 12 multipv 1 score cp 40 nodes 9')`) === null && e(`ua_parse_info('bestmove e7e5')`) === null);
    const r = e(`ua_result([{k: 1, cp: -35, pv: 'e7e5'}, {k: 2, mate: 3, pv: 'd8h4'}], 'b')`);
    ok('the search is from the OPPONENT\'s side; the result is White\'s view, line 1 is the arrow\'s eval and the lines are the replies',
       JSON.stringify(r) === '{"white":{"cp":35},"replies":[{"uci":"e7e5","white":{"cp":35}},{"uci":"d8h4","white":{"mate":-3}}]}', r);
    ok('...with White to move after the arrow the sign stays, and no lines is no result',
       e(`ua_result([{k: 1, cp: 120, pv: 'e2e4'}], 'w').white.cp`) === 120 && e(`ua_result([], 'w')`) === null);
    ok('labels: +0.35, -1.20, 0.00, #3 (White mates), #-3 (Black mates), # (mate on the board)',
       ['{cp: 35}', '{cp: -120}', '{cp: 0}', '{mate: 3}', '{mate: -3}', '{mate: 0}'].map(x => e(`ua_label(${x})`)).join() === '+0.35,-1.20,0.00,#3,#-3,#');

    // ---- wiring
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS = ['), psrc.indexOf('];', psrc.indexOf('const LIVE_CONFIG_KEYS = [')));
    ok('OFF by default (page and panel), replies 0, both rows on the page, both live in an open panel',
       /registerFormElement\('user_arrow_evals', '[^']+:', 'checkbox', false\)/.test(gj) && /registerFormElement\('user_arrow_replies', '[^']+:', 'input', 0\)/.test(gj)
       && /id="user_arrow_evals_checkbox"/.test(gh) && /id="user_arrow_replies_input"/.test(gh)
       && /\.\.\.Object\.fromEntries\(\[[^\]]*'user_arrow_evals'[^\]]*\]\.map\(k => \[k, JSON\.parse\(MephistoConfig\.get\(k\)\) \|\| false\]\)\)/.test(psrc)
       && /'user_arrow_evals'/.test(live) && /'user_arrow_replies'/.test(live));
    ok('...its own engine client (<tab>:ua, never the main search) is freed with the tab and with the panel',
       /ua_id = ENGINE_CLIENT \+ ':ua'/.test(psrc) && /for \(const sub of \[[^\]]*':ua'[^\]]*\]\) \{\s*chrome\.runtime\.sendMessage\(\{toOffscreen: true, clientId: String\(tabId\) \+ sub, cmd: 'dispose'\}/.test(bg) && /ua_dispose\(\); user_arrows = \[\];/.test(psrc));
    const MOVE_PATHS = ['on_engine_best_move', 'humanize_pick', 'request_automove', 'premove_certified', 'premove_reply_playable'];
    ok('DISPLAY ONLY: no move path reads the arrows or their evals',
       MOVE_PATHS.every(n => psrc.indexOf(`function ${n}(`) >= 0 && !/user_arrow|ua_/.test(fnOf(psrc, n))));
    ok('...the board only reads the user brushes and polls only while the setting is on',
       /const on = !!config\?\.user_arrow_evals && \(site === 'lichess' \|\| site === 'chesscom'\);/.test(csrc));
    const keys = ['set.user_arrow_evals', 'set.tip.user_arrow_evals', 'set.user_arrow_replies', 'set.tip.user_arrow_replies'];
    const dir = ROOT + '/src/i18n/locales/', files = fs.readdirSync(dir);
    const loc = Object.fromEntries(files.map(f => [f.replace('.json', ''), JSON.parse(fs.readFileSync(dir + f, 'utf8'))]));
    const bad = [];
    for (const [l, d] of Object.entries(loc)) for (const k of keys) {
        if (typeof d[k] !== 'string' || !d[k].trim()) bad.push(`${l}:${k} missing`);
        else if (l !== 'en' && d[k] === loc.en[k]) bad.push(`${l}:${k}`);
    }
    ok(`...${keys.length} strings in all ${files.length} locales, translated`, files.length === 14 && !bad.length, bad.join(' '));
}
// ==== END EVALS ON YOUR ARROWS ====

// ==== EVALS ON ARROWS ARE WHITE'S VIEW (OR THE SIDE YOU PICK) ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnOf = (name) => declSrc(psrc, name) + '\n';
    const fn = ['pawns_text', 'arrow_eval_side_of', 'arrow_pov_sign', 'arrow_pov', 'arrow_label'].map(fnOf).join('');
    const c = vm.createContext({});
    vm.runInContext(`var config = {arrow_labels: true, arrow_eval_side: 'white'}, turn = 'w', side = 'white'; function our_side() { return side; }` + fn, c);
    const lbl = (t, line) => vm.runInContext(`turn = ${JSON.stringify(t)}; arrow_label(${JSON.stringify(line)})`, c);
    // the stored score is White-relative: +35 is White better whoever is to move
    ok('a stored +0.35 (White better) reads +0.35 with White AND with Black to move, like the panel score',
       lbl('w', {score: 35}) === '+0.35' && lbl('b', {score: 35}) === '+0.35' && lbl('b', {score: -120}) === '-1.20', [lbl('w', {score: 35}), lbl('b', {score: 35})]);
    ok('...mates keep their sign: #3 White mates, #-3 Black mates, on either side\'s turn',
       lbl('w', {mate: 3}) === '#3' && lbl('b', {mate: -3}) === '#-3' && lbl('b', {mate: 3}) === '#3', [lbl('b', {mate: -3}), lbl('b', {mate: 3})]);
    ok('...the score really is stored White-relative (the one flip at parse time this label relies on)',
       /lineInfo\[scoreType\] = \(turn === 'w' \? 1 : -1\) \* scoreNumber;/.test(psrc));

    // ---- Arrow Evals From: white | mine | mover, one switch for the engine's arrows and yours
    const at = (mode, t, me, line) => vm.runInContext(`config.arrow_eval_side = ${JSON.stringify(mode)}; turn = ${JSON.stringify(t)}; side = ${JSON.stringify(me)}; arrow_label(${JSON.stringify(line)})`, c);
    const g = [at('mine', 'w', 'black', {score: 35}), at('mine', 'b', 'black', {score: 35}), at('mine', 'w', 'white', {score: 35}),
               at('mover', 'b', 'white', {score: 35}), at('mover', 'w', 'white', {score: 35}), at('mine', 'b', 'black', {mate: -2}), at('mover', 'b', 'white', {mate: 4})];
    ok('Your side: White +0.35 reads -0.35 for a Black player on either turn, +0.35 for a White one; a mate for you reads #2',
       g[0] === '-0.35' && g[1] === '-0.35' && g[2] === '+0.35' && g[5] === '#2', g);
    ok('...Side to move: + is good for whoever plays the arrow (Black to move: White +0.35 reads -0.35, a White mate reads #-4)',
       g[3] === '-0.35' && g[4] === '+0.35' && g[6] === '#-4', g);
    ok('...an unknown or missing value is White, the panel convention',
       vm.runInContext(`[arrow_eval_side_of('mine'), arrow_eval_side_of('mover'), arrow_eval_side_of('x'), arrow_eval_side_of(null)].join()`, c) === 'mine,mover,white,white');
    ok('...the drawn arrows go through the same switch: {cp}/{mate} flipped, White kept',
       vm.runInContext(`config.arrow_eval_side = 'mover'; JSON.stringify([arrow_pov({cp: 40}, 'b'), arrow_pov({mate: 3}, 'b'), arrow_pov({cp: 40}, 'w')])`, c) === '[{"cp":-40},{"mate":-3},{"cp":40}]');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const live = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS = ['), psrc.indexOf('];', psrc.indexOf('const LIVE_CONFIG_KEYS = [')));
    ok('...wired: White by default (page and panel), its select with the three values, live in an open panel, and the drawn-arrow label uses it',
       /registerFormElement\('arrow_eval_side', '[^']+:', 'select', 'white'\)/.test(gj)
       && /<select name="arrow_eval_side" id="arrow_eval_side_select">[\s\S]*?value="white"[\s\S]*?value="mine"[\s\S]*?value="mover"[\s\S]*?<\/select>/.test(gh)
       && /arrow_eval_side: arrow_eval_side_of\(JSON\.parse\(MephistoConfig\.get\('arrow_eval_side'\)\)\),/.test(psrc) && /'arrow_eval_side'/.test(live)
       && /label = ua_label\(arrow_pov\(hit\.white, fen\.split\(' '\)\[1\]\)\)/.test(psrc));
    const keys = ['set.arrow_eval_side', 'set.tip.arrow_eval_side', 'set.arrow_eval_side.white', 'set.arrow_eval_side.mine', 'set.arrow_eval_side.mover'];
    const dir = ROOT + '/src/i18n/locales/', files = fs.readdirSync(dir);
    const bad = [];
    const en = JSON.parse(fs.readFileSync(dir + 'en.json', 'utf8'));
    for (const f of files) { const d = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        for (const k of keys) if (typeof d[k] !== 'string' || !d[k].trim() || (f !== 'en.json' && d[k] === en[k])) bad.push(`${f}:${k}`); }
    ok(`...${keys.length} strings in all ${files.length} locales, translated`, files.length === 14 && !bad.length, bad.join(' '));
}
// ==== END MAIA-2 SCORE IS FROM THE SIDE TO MOVE ====

// ==== OPENING REPERTOIRE ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const g = vm.createContext({}); g.self = g;
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), g);
    vm.runInContext(declsOf(psrc, HZ_GUARD_NAMES), g);
    const v = (e) => vm.runInContext(e, g);
    ok('opening: a deviation needs Maia at HZ_OPENING_MAIA_MIN or more; without a Maia read none passes; after the opening anything does',
       v("hz_opening_ok(true, new Map([['g1f3', HZ_OPENING_MAIA_MIN]]), 'g1f3')") === true
       && v("hz_opening_ok(true, new Map([['a2a4', HZ_OPENING_MAIA_MIN / 10]]), 'a2a4')") === false
       && v("hz_opening_ok(true, new Map([['g1f3', 0.4]]), 'a2a4')") === false
       && v("hz_opening_ok(true, null, 'g1f3')") === false
       && v("hz_opening_ok(false, null, 'a2a4')") === true && v('HZ_OPENING_MAIA_MIN') === 0.05);
    ok('...applied to every deviation path: the alternatives list itself is filtered, with the opening read from in_opening',
       /const probs = hz_maia_probs\(fen\);\s*const opening = in_opening\(fen\);\s*const alts = lines\.filter\(l => l !== bestLine && line_cp_ours\(l\) > -90000[^\n]*\n\s*&& hz_opening_ok\(opening, probs, l\.move\)\);/.test(psrc)
       && (psrc.match(/const alts = /g) || []).length === 1);
}
// ==== END OPENING REPERTOIRE ====

// ==== STALE BESTMOVE KEEPS THE NEW SEARCH LIVE ====
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const i = psrc.indexOf('function on_engine_response(message) {');
    const head = psrc.slice(i, psrc.indexOf('last_info_at = Date.now();   // the panel is HEARING', i));
    const run = (onePass) => {
        const c = vm.createContext({console: {log() {}, warn() {}}, Date});
        vm.runInContext(`var pending_stops = 0, stop_charged_at = 0, search_active = false, last_info_at = 0, one_pass_owed = 0, passed = [];
            const STOP_FLUSH_MS = 1500; function is_remote() { return false; } function is_one_pass() { return ${onePass}; }
            function note_unsupported_variant() {} function download_progress_text() { return null; } function update_best_move() {}
            ${head} passed.push(message); }
            function abandon() { if (search_active) { pending_stops++; stop_charged_at = Date.now(); } search_active = false; }
            function go() { search_active = true; }`, c);
        // P1 searching; P2 arrives (abandon + go); P1's bestmove lands after P2's go; P3 arrives the same way
        return vm.runInContext(`go(); abandon(); go(); on_engine_response('bestmove e2e4'); const live = search_active;
            abandon(); go(); on_engine_response('info depth 9 pv e7e5'); on_engine_response('bestmove e7e5');
            on_engine_response('info depth 3 pv g1f3'); on_engine_response('bestmove g1f3'); ({live, passed, owed: pending_stops})`, c);
    };
    const sf = run(false), maia = run(true);
    ok('a searching engine: the abandoned search\'s bestmove leaves the new one live, so the NEXT position drops its output too',
       sf.live === true && JSON.stringify(sf.passed) === JSON.stringify(['info depth 3 pv g1f3', 'bestmove g1f3']) && sf.owed === 0, sf);
    ok('...a one-pass engine (which can answer nothing) still clears the flag, as before', maia.live === false, maia);
}
// ---- SIMP-STYLE: a chosen Playstyle raises the search to two lines, so its row shows at Multi Lines 1 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const fn = (name) => declSrc(psrc, name) + '\n';
    const src_MULTIPV_FLOOR_MODES = declsOf(psrc, ['MULTIPV_FLOOR_MODES', 'style_needs_lines', 'BOOK_MULTIPV', 'multipv_floor']) + '\n';
    const c = vm.createContext({});
    vm.runInContext(`var config = {}, explorer_out_of_book = false, explorer_error = null, document = {hidden: false};
        var CLOUD_ENGINES = ['cloud-chessapi'], FOURPC_ENGINES = ['tetrarch-native'];
        function explorer_enabled() { return false; }` + src_MULTIPV_FLOOR_MODES + fn('playstyle_applies'), c);
    const f = (cfg, expr) => vm.runInContext(`config = ${JSON.stringify(cfg)}; ${expr}`, c);
    // in standard chess on a local engine, where a style applies (POPUP3-5: elsewhere it stands down)
    const floors = ['balanced', undefined, 'attacking', 'drawish'].map(p => f({playstyle: p, engine: 'sf18', variant: 'chess'}, 'multipv_floor()'));
    ok('SIMP-STYLE: Balanced (or nothing stored) keeps one line; any other style asks the engine for two', floors.join() === '1,1,2,2', floors);
    const ap = [f({engine: 'sf18', variant: 'chess', multiple_lines: 1}, 'playstyle_applies()'), f({engine: 'sf18', variant: 'fischerandom', multiple_lines: 1}, 'playstyle_applies()'),
                f({engine: 'cloud-chessapi', variant: 'chess'}, 'playstyle_applies()'), f({engine: 'remote', variant: 'chess'}, 'playstyle_applies()'),
                f({engine: 'tetrarch-native', variant: 'chess'}, 'playstyle_applies()'), f({engine: 'sf18', variant: 'atomic'}, 'playstyle_applies()')];
    ok('SIMP-STYLE: the row applies at Multi Lines 1; a cloud, remote or four-player engine and a Fairy variant still hide it', ap.join() === 'true,true,false,false,false,false', ap);
    ok('SIMP-STYLE: the health check names the style when it is what needs the second line',
       /needsLines: \[\.\.\.MULTIPV_FLOOR_MODES\.filter\(k => config\?\.\[k\]\), \.\.\.\(config && style_needs_lines\(\) \? \['playstyle'\] : \[\]\)\],/.test(psrc));
    const sh = psrc.slice(psrc.indexOf("const styleSel = PANEL_ROOT.getElementById('qs_playstyle');"), psrc.indexOf('\n    }\n', psrc.indexOf("const styleSel = PANEL_ROOT.getElementById('qs_playstyle');")));
    ok('SIMP-STYLE: the panel select re-searches when the style moves the width; the settings mirror no longer reads Multi Lines',
       /const width = effective_multipv\(\);[\s\S]*?if \(effective_multipv\(\) !== width\) search_again_at_new_width\(\);/.test(sh)
       && !/multipv_range\.registerChangeListener\(sync_playstyle_row\)/.test(gj) && !/multipv_range\.getValue\(\)\) \|\| 1\) >= 2/.test(gj));
}
// ---- REVIEW-GREAT: the panel's classify_history passes the recapture flag, so taking back is never Great ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fnSrc = (declSrc(psrc, 'classify_history') + '\n');
    const run = (moves, last) => {
        const c = vm.createContext({console: {log() {}}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8') + ';' + fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        // every position level (win 50%), the engine's second line at -3 for the mover on the last ply
        vm.runInContext(`var config = {variant: 'chess'}, premove_tracker = {startFen: '', moves: ${JSON.stringify(moves)}}, move_class_key = '', move_classes = [], last_logged_class = [];
            const CLASSIFY_MIN_DEPTH = 10, CLASSIFY_DEPTH_SLACK = 4, TB_OVERRIDABLE = new Set(); function tb_held_the_result() { return false; } function ensure_classifier() {}
            const U = premove_tracker.moves.split(' '), b = new Chess(), fens = [b.fen()];
            for (const u of U) { b.move({from: u.slice(0, 2), to: u.slice(2, 4)}); fens.push(b.fen()); }
            var eval_seen = fens.map(() => true), eval_history = fens.map(() => 0.5);
            var ply_facts = fens.map((fen, i) => ({fen, depth: 20, ref: {frac: 0.5, depth: 20},
                lines: i === U.length - 1 ? [{move: ${JSON.stringify(last)}, score: 0}, {move: 'a7a6', score: (i % 2 ? 300 : -300)}] : [{move: U[i] || 'a2a3', score: 0}]}));
            ${fnSrc}`, c);
        return vm.runInContext('classify_history()', c);
    };
    const recap = run('e2e4 d7d5 e4d5 d8d5', 'd8d5');
    const quiet = run('e2e4 d7d5 b1c3 g8f6', 'g8f6');
    ok('REVIEW-GREAT: the panel grades Qxd5 (taking the pawn back) Best, while the same numbers on a quiet only-move read Great',
       recap[3] === 'best' && quiet[3] === 'great', [recap[3], quiet[3]]);
}
// ---- REVIEW-RETRY: replay a Mistake, Miss or Blunder from the position before it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const fn = (head) => declSrc(rj, headName(head)) + '\n';
    const c = {console};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-core.js', 'utf8'), c);
    const C = c.MephistoReviewCore;
    // gradeAttempt: white to move, lines white-relative
    const L = [{cp: 200, pv: ['g1f3']}, {cp: 50, pv: ['e2e4']}, {cp: -300, pv: ['d2d4']}];
    const g1 = C.gradeAttempt({lines: L, color: 'w', uci: 'g1f3'}), g3 = C.gradeAttempt({lines: L, color: 'w', uci: 'd2d4'});
    const gOff = C.gradeAttempt({lines: L, color: 'w', uci: 'h2h3', afterCp: 200}), gNone = C.gradeAttempt({lines: L, color: 'w', uci: 'h2h3'});
    ok('REVIEW-RETRY: an attempt among the stored lines is graded off its own line, on the game\'s classifier',
       g1.rank === 1 && g1.lost === 0 && ['best', 'great'].includes(g1.klass) && g3.rank === 3 && g3.cp === -300
       && g3.klass === C.classify({winBefore: C.winPercent(200), winAfter: C.winPercent(-300), rank: 3, onlyMove: false, isBook: false, secondWin: C.winPercent(50), sacrifice: false, isRecapture: false})
       && g1.best === 'g1f3', [g1, g3]);
    ok('REVIEW-RETRY: any other attempt is graded off the eval after it, and is not gradable without one',
       gOff.rank === null && gOff.klass === 'best' && gNone === null && C.gradeAttempt({lines: [], color: 'w', uci: 'g1f3'}) === null, [gOff, gNone]);
    const gb = C.gradeAttempt({lines: [{cp: -200, pv: ['e7e5']}, {cp: 100, pv: ['a7a6']}], color: 'b', uci: 'a7a6'});
    ok('REVIEW-RETRY: Black\'s attempt is judged from Black\'s side', gb.winBefore > 50 && gb.winAfter < 50 && gb.lost > 0 && gb.rank === 2, gb);
    ok('REVIEW-RETRY: the moves worth a Retry are Mistake, Miss and Blunder', JSON.stringify(C.RETRY_CLASSES) === JSON.stringify(['mistake', 'blunder', 'miss']));

    // the page flow, with the real chess.js and stubbed rendering. 4.Qxe5+?? from the Scholar's-mate
    // setup (Qxf7# was on), stored lines without the mate so the rules have to find it.
    const fen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const els = {};
    c.els = els;
    const engines = [];
    c.engines = engines;
    vm.runInContext('const Core = self.MephistoReviewCore; let report = null, cursor = 0, board = {position(f) { board.at = f; }}; let built = [];'
        + 'const $ = (id) => (els[id] = els[id] || {innerHTML: "", addEventListener() {}});'
        + 'const esc = (s) => String(s); const tr = (k, d) => d; const shownLabel = (k) => k; const moveLabel = (m) => m.san;'
        + 'const uciToSan = (f, u) => u; const pvToSan = (f, pv) => pv; const scoreText = (cp) => String(cp);'
        + 'let arrows = null, bar = null; const drawArrows = (p, pl) => { arrows = [p, pl]; }; const renderEvalBar = (p) => { bar = p; };'
        + 'const setGraphCursor = () => {}; const syncMistakeNav = () => {}; const ensureBoard = (pl) => { built.push(!!pl); };'
        + 'const reportVariant = () => report?.opts?.variant || "chess"; const LIMIT_INFINITE = 1e9;'
        + 'const document = {querySelectorAll: () => [], querySelector: () => null};'
        + 'const makeEngine = (id, opts, client) => { const e = {id, opts, client, disposed: false, start: async () => {}, '
        + '  analyse: async (f, t) => { e.asked = [f, t]; return {lines: [{cp: 120, pv: []}]}; }, dispose() { e.disposed = true; }}; engines.push(e); return e; };'
        + 'let retry = null; let retryEngine = null; let retrySeq = 0;'
        + ['canRetry(', 'retryBoard(', 'retryTargets(', 'retryPromotes(', 'startRetry(', 'endRetry(', 'retryAgain(', 'tryMove(', 'retryMove(', 'renderRetry(']
            .map(h => fn('function ' + h)).join('\n'), c);
    const MATE = C.MATE_CP;
    c.report = {opts: {variant: 'chess', multipv: 2, limitKind: 'depth', limitValue: 12, threads: 2, hash: 64}, engineId: 'stockfish-18-nnue',
        moves: [], positions: []};
    for (let i = 0; i < 6; i++) { c.report.moves.push({ply: i, color: i % 2 ? 'b' : 'w', klass: 'best', san: 'm' + i, uci: 'a1a1'}); c.report.positions.push({fen, lines: [{cp: 0, pv: ['a1a1']}]}); }
    c.report.moves.push({ply: 6, color: 'w', klass: 'blunder', san: 'Qxe5+', uci: 'h5e5', winAfter: 12, captured: 'p', to: 'e5'});
    c.report.positions.push({fen, lines: [{cp: 300, pv: ['d2d3']}, {cp: 150, pv: ['b1c3']}]});
    c.report.positions.push({fen: 'x', lines: [{cp: -400, pv: []}]});
    const run = (src) => vm.runInContext(src, c);
    run('report = this.report; startRetry(6)');
    ok('REVIEW-RETRY: Retry sets the board to the position before the move, playable, with nothing revealed',
       run('retry.ply') === 6 && run('cursor') === 6 && run('board.at') === fen && run('built[built.length - 1]') === true
       && run('arrows[0].lines.length') === 0 && run('arrows[1]') === null && els.rv_lines.innerHTML === '' && /Find a better move than <b>Qxe5\+/.test(els.rv_move_detail.innerHTML));
    ok('REVIEW-RETRY: only legal moves of the side to move; a promotion is asked only for a legal one',
       run('retryMove("h5", "h8")') === false && run('retryTargets("e1").length') === 3 && run('retryTargets("e8").length') === 0 && run('retryPromotes("h2", "h1")') === null);
    run('retryMove("b1", "c3")');
    ok('REVIEW-RETRY: a stored line grades at once, then the lines and the best-move arrow show',
       run('retry.attempt.grade.rank') === 2 && run('retry.attempt.grade.cp') === 150 && !run('retry.attempt.pending') && engines.length === 0
       && /b1c3/.test(els.rv_lines.innerHTML) && run('arrows[0].lines[0].pv[0]') === 'd2d3' && run('arrows[1].uci') === 'b1c3'
       && run('retryMove("d2", "d3")') === false && run('retryTargets("d2").length') === 0, run('retry.attempt'));
    run('retryAgain(); retryMove("h5", "e5")');
    ok('REVIEW-RETRY: the game\'s own move is graded off the game\'s next position', run('retry.attempt.grade.cp') === -400 && /the move from the game/.test(els.rv_move_detail.innerHTML));
    run('retryAgain(); retryMove("h5", "f7")');
    ok('REVIEW-RETRY: a mate the lines did not hold is scored by the rules, no search', run('retry.attempt.grade.cp') === MATE && run('retry.attempt.grade.klass') === 'best' && engines.length === 0);
    run('retryAgain(); retryMove("g1", "f3")');
    const pend = run('retry.attempt.pending') && /checking it/.test(els.rv_move_detail.innerHTML) && els.rv_lines.innerHTML === '';
    new Promise(r => setTimeout(r, 0)).then(() => {
        ok('REVIEW-RETRY: any other move gets one search of the position after it, on the review\'s engine and budget',
           pend && engines.length === 1 && engines[0].client === 'review-retry' && engines[0].id === 'stockfish-18-nnue'
           && engines[0].opts.limitKind === 'depth' && engines[0].opts.limitValue === 12 && engines[0].opts.multipv === 1
           && engines[0].asked[1] === 'b' && run('retry.attempt.grade.cp') === 120 && run('retry.attempt.grade.rank') === null, engines.map(e => [e.opts, e.asked]));
        run('endRetry()');
        ok('REVIEW-RETRY: leaving Retry disposes its engine and rebuilds the plain board', engines[0].disposed && run('retry') === null && run('built[built.length - 1]') === false);
        c.report.ccr = true;
        ok('REVIEW-RETRY: no Retry on a chess.com review, a variant, or a move better than a Mistake',
           !run('canRetry(report.moves[6])') && (c.report.ccr = false, c.report.opts.variant = 'atomic', !run('canRetry(report.moves[6])'))
           && (c.report.opts.variant = 'chess', !run('canRetry(report.moves[5])')) && run('canRetry(report.moves[6])'));
        ok('REVIEW-RETRY: any step through the game, Escape, a new run and closing the tab all leave it',
           /function showPly\(ply\) \{\n    endRetry\(\);/.test(rj) && /e\.key === 'Escape' && retry\) \{ showPly\(retry\.ply \+ 1\)/.test(rj)
           && /addEventListener\('click', \(\) => \{ if \(games\.length\) endRetry\(false\); onRun\(\); \}\)/.test(rj) && /\{ if \(games\.length\) endRetry\(false\); onRun\(true\); \}/.test(rj) && /function stopOnUnload\(\) \{\n    cancel = true;\n    endRetry\(false\);/.test(rj)
           && /playable \? \{onMove: retryMove, needsPromotion: retryPromotes, legalTargets: retryTargets\}/.test(rj));
        ok('REVIEW-RETRY: the move detail and the key-moment chips carry the Retry button',
           /canRetry\(played\)[\s\S]{0,300}id="rv_retry"/.test(rj) && /\$\('rv_retry'\)\?\.addEventListener\('click', \(\) => startRetry\(played\.ply\)\)/.test(rj)
           && /class="rv-key-retry/.test(rj) && /\.rv-key-retry'\)\.forEach\(btn => btn\.addEventListener\('click', \(\) => startRetry\(\+btn\.dataset\.ply\)\)\)/.test(rj));
    });
}
// ---- DRAWMOVE-1: drawing an arrow logs nothing to the page console and writes well-formed SVG ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const dm = psrc.indexOf('function draw_move(');
    const lead = psrc.indexOf('\n}\n', psrc.indexOf('function arrow_piece_src(')) + 3;
    const code = psrc.slice(lead, psrc.indexOf('function arrow_badge_svg(', dm));
    const logged = [];
    const c = vm.createContext({console: {log: (...a) => logged.push(a.join(' '))}});
    vm.runInContext(`var turn = 'w', last_eval = {}, html = [];
        var board = {orientation: () => 'white'};
        function arrow_piece_src(id) { return '/p/' + id + '.svg'; } function arrow_alpha(a) { return a; } function arrow_badge_svg() { return ''; }
        function user_color(k, d) { return d; }
        const layer = {insertAdjacentHTML: (w, h) => html.push(h), lastElementChild: null};
        var PANEL_ROOT = {getElementById: () => layer};
        ${code}`, c);
    vm.runInContext(`html = []; draw_move('N@f3', 'rgb(1, 2, 3)', layer); draw_move('e2e4', 'rgb(1, 2, 3)', layer);`, c);
    const svg = vm.runInContext('html.join("")', c);
    ok('DRAWMOVE-1: anchors found, and both a drop and a move draw', dm > 0 && /<circle/.test(svg) && /<line/.test(svg), svg.slice(0, 200));
    ok('DRAWMOVE-1: a drop arrow prints nothing to the page console', logged.length === 0, logged);
    // every attribute is quoted: an unquoted fill=rgb(1, 2, 3)' splits into junk attributes
    const tags = svg.match(/<[a-z]+\b[^>]*>/g) || [];
    const unquoted = tags.filter(t => /\s[\w-]+=(?!['"])/.test(t));
    ok('DRAWMOVE-1: every attribute of the arrow markup is quoted', unquoted.length === 0, unquoted);
}
// ---- LIMIT-ZERO: the panel's config read keeps a stored 0 (`|| 61` turned it into No Limit before analysis_limit_value saw it) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const line = (src.match(/^\s*analysis_limit: .*$/m) || [''])[0].trim();
    ok('LIMIT-ZERO: the panel config defaults analysis_limit with ?? (a stored 0 stays 0), not ||', line === "analysis_limit: JSON.parse(MephistoConfig.get('analysis_limit')) ?? 61,", line);
}
// ---- ONELINE-FIT: a button row's label gives way instead of pushing the button out of the column ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    // measured in the rig, 14 languages: at 0 0 auto "Проанализировать заново" pushed Run 69px past the column
    ok('ONELINE-FIT: beside a button the label wraps at its spaces and the row wraps on the longest word',
       /#quick-settings \.qs-row\.qs-oneline:has\(> button\) \{ flex-wrap: wrap; row-gap: 4px; \}/.test(css)
       && /#quick-settings \.qs-row\.qs-oneline:has\(> button\) > \.qs-label \{ flex: 1 1 0; min-width: min-content; \}/.test(css)
       && /#quick-settings \.qs-row\.qs-oneline:has\(> button\) > button \{ margin-left: auto; \}/.test(css));
    ok('ONELINE-FIT: rows without a button keep the fixed label (their value is what gives way)',
       /#quick-settings \.qs-row\.qs-oneline > \.qs-label \{ margin-bottom: 0; flex: 0 0 auto; \}/.test(css));
}
// ---- HZ-SEARCH-CAP: at a low clock Humanize's search shrinks to what the clock allows, down to 50 ms ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const src = declsOf(s, ['MOVE_MARGIN', 'HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS',
            'HZ_GUARD_SHARE', 'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms', 'hz_clock_rail',
            'HZ_LOW_CLOCK_SEARCH_MS', 'hz_search_ms']) + '\n';
        // no jitter: Math.random pinned to 0, so the rail is its cap
        const c = vm.createContext({Date, Math: Object.assign(Object.create(Math), {random: () => 0}), last_clocks: null, parseInt, String, Number});
        vm.runInContext(src, c);
        const FIRST = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        const run = (mine, ms, fen = FIRST) => {
            c.last_clocks = mine == null ? null : {mine, at: Date.now()};
            return vm.runInContext(`[hz_search_ms(${ms}, ${JSON.stringify(fen)}), hz_clock_rail(Number.MAX_VALUE, ${JSON.stringify(fen)})]`, c);
        };
        ok('HZ-SEARCH-CAP: no clock read, the search is untouched', run(null, 300)[0] === 300 && run(null, 1200)[0] === 1200);
        ok('...a full minute at move 1 leaves Search Time alone', run(60, 300)[0] === 300);
        ok('...under 8 s (no think left) the search is the 50 ms floor', run(5, 300)[0] === 50 && run(5, 1200)[0] === 50);
        // 8-20 s: the think rail is 250 ms, so 250 - MOVE_MARGIN leaves the floor
        ok('...at 12 s the search is the floor', run(12, 300)[0] === 50);
        const seen = [];
        let formula = true, mono = true, prev = 0;
        for (let T = 20; T <= 60; T += 0.5) {
            const [got, cap] = run(T, 300);
            const want = cap >= 300 + 150 ? 300 : Math.max(50, Math.min(300, Math.round(cap - 150)));
            if (got !== want) formula = false;
            if (got < prev) mono = false;
            prev = got; seen.push(got);
        }
        ok('...between 20 s and 60 s it is the clock\'s cap less the 150 ms margin, held to 50-300 ms', formula);
        ok('...it never shrinks as the clock grows, and some clock gives a search between the floor and Search Time',
           mono && seen.some(v => v > 50 && v < 300), seen);
        // the think's rails jitter; the search must not draw its own: the same clock gives the same search.
        // 20.5 s at move 81: the 1/15 rail is 1367 ms, and a 25% jitter would take it under 1050 + 150
        const draws = [0, 0.5, 0.999].map(r => { c.Math.random = () => r; return [run(24, 300)[0], run(20.5, 1050, '8/8/8/8/8/8/8/8 w - - 0 81')[0]]; });
        c.Math.random = () => 0;
        ok('...the cap is exact: no jitter reaches the search', draws.every(d => d[0] === draws[0][0] && d[1] === draws[0][1]), draws);
        ok('...a search already under the floor is never raised', run(5, 30)[0] === 30 && run(12, 40)[0] === 40);
    } catch (e) { fails++; console.log('FAIL HZ-SEARCH-CAP threw: ' + (e && e.message || e)); }
    ok('...on_new_pos caps the Humanize search on OUR turn only (theirs feeds Premove and the bar), and depth mode gives way',
       /if \(hz != null && our_turn && !config\.manual_mode\) clock_cap = hz_clock_rail\(Number\.MAX_VALUE, fen, true\);/.test(s)
       && /if \(clock_cap != null\) movetime = hz_search_ms\(movetime, fen, clock_cap\);/.test(s)
       && s.indexOf('const our_turn = ') < s.indexOf('if (hz != null && our_turn && !config.manual_mode)'));
    ok('PACE-GUARD: Clock Mode and Mirror Time cap their search on OUR autoplay move too (not in Puzzle, Help or Manual Mode)',
       /if \(our_turn && config\.autoplay && !config\.puzzle_mode && !config\.help_mode && !config\.manual_mode\) clock_cap = pace_search_cap_ms\(fen\);/.test(s)
       && s.indexOf('clock_cap = pace_search_cap_ms(fen)') < s.indexOf('} else {\n        // humanize without a clock mode'));
    try {
        const src = declsOf(s, ['MOVE_MARGIN', 'HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS',
            'HZ_GUARD_SHARE', 'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms', 'pace_search_cap_ms',
            'hz_clock_rail', 'HZ_LOW_CLOCK_SEARCH_MS', 'hz_search_ms']) + '\n';
        const c = vm.createContext({Date, Math: Object.assign(Object.create(Math), {random: () => 0.9}), last_clocks: null, parseInt, String, Number,
            game_fullmove: () => 0});
        vm.runInContext(src, c);
        const at = (n) => `8/8/8/8/8/8/8/8 w - - 0 ${n}`;
        const cap = (mine, n, increment = 0) => { c.last_clocks = mine == null ? null : {mine, at: Date.now(), increment}; return vm.runInContext(`pace_search_cap_ms(${JSON.stringify(at(n))})`, c); };
        const guard = (T, n, inc = 0) => vm.runInContext(`hz_flag_guard_ms(${T}, ${inc}, ${n})`, c);
        ok('PACE-GUARD: no clock read, no cap', cap(null, 20) === Number.MAX_VALUE);
        const g = cap(20.5, 20);
        ok('...20.5 s at move 20: the exact flag guard (no jitter), so T/30\'s 533 ms search becomes the 50 ms floor',
           Math.abs(g - guard(20.5, 20)) < 2 && g < 100 && vm.runInContext(`hz_search_ms(533, ${JSON.stringify(at(20))}, ${g})`, c) === 50, g);
        ok('...60 s at move 10: the guard allows ~1.3 s, so a 1850 ms search shrinks to it less the margin',
           (() => { const k = cap(60, 10); return Math.abs(vm.runInContext(`hz_search_ms(1850, ${JSON.stringify(at(10))}, ${k})`, c) - Math.round(k - 150)) <= 1 && k > 1200 && k < 1400; })(), cap(60, 10));
        ok('...an increment floor holds it up the way humanize_pick does (15 s + 2 at move 40)',
           cap(15, 40, 2) >= vm.runInContext('hz_inc_think_ms(2, 15)', c) - 1 && cap(15, 40, 2) > guard(15, 40, 2), [cap(15, 40, 2), guard(15, 40, 2)]);
        ok('...a roomy clock leaves the paced search alone', vm.runInContext(`hz_search_ms(850, ${JSON.stringify(at(5))}, ${cap(300, 5)})`, c) === 850);
    } catch (e) { fails++; console.log('FAIL PACE-GUARD threw: ' + (e && e.message || e)); }
}
// ---- ROW-FOCUS: the panel's bottom button row shows a keyboard focus ring ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    // Materialize's button:focus sets outline none and the row sets box-shadow none: Tab showed nothing
    const m = css.match(/((?:#[a-z]+:focus-visible,\s*)+#[a-z]+:focus-visible)\s*\{\s*outline: 1px solid var\(--mp-on\);\s*outline-offset: 2px;\s*\}/g) || [];
    const ids = m.flatMap(r => (r.match(/#([a-z]+):focus-visible/g) || []).map(x => x.slice(1, -14)));
    const row = ['config', 'recheck', 'selftest', 'setupfen', 'snapfen', 'analyze', 'copyfen', 'copypgn'];
    ok('ROW-FOCUS: every button of the bottom row has the 1px accent focus ring', row.every(id => ids.includes(id)), ids);
}
// ---- BOARD-RESULT: a mated or stalemated board says so at once (Puzzle Mode searches nothing on their turn) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const o = {console: {log() {}, warn() {}, error() {}}, ev: [], bm: []};
        o.self = o;
        const c = vm.createContext(o);
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        c.MephistoI18n.setFallback(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8')));
        vm.runInContext(`var Chess = self.Chess; var config = {variant: 'chess'};
            function i18n(k, d, v) { return MephistoI18n.t(k, d, v); }
            var calc = true; function toggle_calculating(on) { calc = on; }
            function update_evaluation(t) { ev.push(typeof t === 'function' ? t() : t); } function update_best_move(t) { bm.push(typeof t === 'function' ? t() : t); }
            ${declSrc(s, 'color_name')}
            ${declSrc(s, 'show_board_result')}`, c);
        const run = (fen, variant = 'chess') => { c.ev.length = 0; c.bm.length = 0; c.config.variant = variant; c.calc = true;
            const over = vm.runInContext(`show_board_result(${JSON.stringify(fen)})`, c); return [c.ev[0], c.bm[0], over, c.calc]; };
        const MATED_W = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';   // fool's mate
        const MATED_B = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4'; // scholar's mate
        const STALE = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
        let r = run(MATED_W);
        ok('BOARD-RESULT: White mated reads Checkmate! / Black wins', r[0] === 'Checkmate!' && r[1] === 'Black wins', r);
        ok('...returns true and stops the progress bar (nothing searches in Puzzle Mode)', r[2] === true && r[3] === false, r);
        r = run(MATED_B);
        ok('...Black mated reads White wins', r[0] === 'Checkmate!' && r[1] === 'White wins', r);
        r = run(STALE);
        ok('...a stalemate reads Stalemate! / Draw', r[0] === 'Stalemate!' && r[1] === 'Draw', r);
        r = run('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
        ok('...a live position leaves the panel alone', r[0] === undefined && r[1] === undefined && r[2] === false && r[3] === true, r);
        r = run(STALE, 'antichess');
        ok('...a variant is left to variant_result', r[0] === undefined, r);
        r = run(MATED_W, 'fischerandom');
        ok('...Chess960 counts as plain chess', r[0] === 'Checkmate!', r);
        const onp = declSrc(s, 'on_new_pos');
        ok('...on_new_pos calls it AFTER the progress bar starts (which overwrote "Black wins")',
           /toggle_calculating\(true\);[^]{0,200}const board_over = show_board_result\(fen\);/.test(onp));
        ok('...and a finished board skips the puzzle-database wait', /puzzle_db_enabled\(\) && !puzzle_have && !board_over/.test(onp));
    } catch (e) { fails++; console.log('FAIL BOARD-RESULT checks threw: ' + (e && e.stack || e)); }
}
// ---- QS-MUTE: the muted grey reads as text on the quick-settings sidebar, not only on white (was 4.22:1) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const lum = (h) => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const block = (sel) => { const i = css.indexOf(sel + ' {'); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    const pick = (b, prop) => (b.match(new RegExp(`${prop}:\\s*(#[0-9a-f]{6})`, 'i')) || [])[1];
    const L = block('#quick-settings'), D = block('body.mephisto-dark #quick-settings');
    const lr = ratio(pick(L, '--mp-mute') || '#ffffff', pick(L, 'background') || '#ffffff');
    const dr = ratio(pick(D, '--mp-mute') || '#000000', pick(D, 'background') || '#000000');
    ok('QS-MUTE: light sidebar grey is 4.5:1 or more on its own background', lr >= 4.5, lr.toFixed(2));
    ok('...and the dark sidebar keeps a 4.5:1 grey (the light override sits on the same element)', dr >= 4.5, dr.toFixed(2));
}
// ---- HZ-INC: the increment pays for a think; under 20 s Humanize no longer moves instantly in 60+1 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const src = declsOf(s, ['HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS',
            'HZ_GUARD_SHARE', 'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_INC_THINK_SHARE', 'hz_inc_think_ms', 'hz_clock_rail']) + '\n';
        // a pinned clock: two calls a millisecond apart read different time left, and the guard is continuous
        const NOW = Date.now(), FixedDate = {now: () => NOW};
        const mk = (share) => { const c = vm.createContext({Date: FixedDate, Math, last_clocks: null, parseInt, String, Number});
            vm.runInContext(share == null ? src : src.replace(/const HZ_INC_THINK_SHARE = [^;]+;/, `const HZ_INC_THINK_SHARE = ${share};`), c); return c; };
        const c = mk(), off = mk(0);
        const LATE = '8/8/8/8/8/8/8/8 w - - 0 81';
        const rail = (ctx, mine, inc, ms = 6500) => { ctx.last_clocks = {mine, increment: inc, at: NOW};
            return vm.runInContext(`hz_clock_rail(${ms}, ${JSON.stringify(LATE)}, true)`, ctx); };
        const paid1 = (1000 - vm.runInContext('HZ_FLOOR_MS', c)) * vm.runInContext('HZ_INC_THINK_SHARE', c);
        ok('HZ-INC: no increment is unchanged (5 s left: no think; 10 s: the 250 ms rail or less)',
           rail(c, 5, 0) === 0 && rail(c, 10, 0) <= 250 && rail(c, 10, 0) === rail(off, 10, 0), [rail(c, 5, 0), rail(c, 10, 0)]);
        ok('...with 1 s back per move, 5 s left still thinks the paid share of (inc - floor)', rail(c, 5, 1) === paid1 && paid1 > 300, [rail(c, 5, 1), paid1]);
        ok('...and 10 s left is not cut below it by the 250 ms rail or the flag guard', rail(c, 10, 1) >= paid1, rail(c, 10, 1));
        ok('...2 s back pays more', rail(c, 5, 2) > rail(c, 5, 1), [rail(c, 5, 2), rail(c, 5, 1)]);
        ok('...a shorter think is never lengthened', rail(c, 5, 1, 100) === 100, rail(c, 5, 1, 100));
        ok('...the share stays under the increment after the floor (the clock must rise)', paid1 < 1000 - vm.runInContext('HZ_FLOOR_MS', c), paid1);
        ok('...HZ_INC_THINK_SHARE = 0 is the old rail', rail(off, 5, 1) === 0 && rail(off, 10, 1) <= 250, [rail(off, 5, 1), rail(off, 10, 1)]);
        // the increment is credited AFTER the move: the clock left bounds the paid think (review of this change)
        ok('...5 s back at 3 s left thinks at most half of what is above two floors, not 2.8 s',
           rail(c, 3, 5) === (3000 - 2 * vm.runInContext('HZ_FLOOR_MS', c)) / 2, rail(c, 3, 5));
        ok('...under two floors left (0.5 s) the increment pays nothing, as before', rail(c, 0.5, 1) === 0 && rail(c, 0.5, 10) === 0, [rail(c, 0.5, 1), rail(c, 0.5, 10)]);
        ok('...Clock Mode\'s own rails take the same floor', /const paid = Math\.min\(think, hz_inc_think_ms\(last_clocks\.increment, T\)\);[^]{0,120}if \(T < 8\) think = 0;\s*think = Math\.max\(paid, hz_flag_guard\(think, fen\)\);/.test(s));
    } catch (e) { fails++; console.log('FAIL HZ-INC checks threw: ' + (e && e.stack || e)); }
}
// ---- PS-SHORT: the panel's Playstyle select shows Balanced without "(engine's pick)", which overflowed it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const gen = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const dir = ROOT + '/src/i18n/locales/';
    const bad = [];
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(dir + f, 'utf8')), v = j['panel.style_balanced'];
        // the 135 px select holds ~13 Latin letters at 13 px (measured: nl "Gebalanceerd" 80 px, ru's long word 124)
        if (!v || /[(（]/.test(v) || [...v].length > 13) bad.push(f + ' ' + v);
    }
    ok('PS-SHORT: every locale has a short panel.style_balanced (no bracket, at most 13 characters)', bad.length === 0, bad);
    ok('...the panel uses it and the options page keeps the full label',
       /<option data-i18n="panel\.style_balanced" value="balanced">/.test(html) && /<option data-i18n="set\.style_balanced" value="balanced">/.test(gen));
}
// ---- TURN-OVERRIDE-MOVE: the king switch's forced side holds on the same board and clears on a real move ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const a = s.indexOf("const rawTurn = fen.split(' ')[1], rawBoard"), b = s.indexOf('update_turn_badge(fen);', a);
    if (a < 0 || b < 0) { fails++; console.log('FAIL TURN-OVERRIDE-MOVE: cannot find the override block in the scrape handler'); }
    else {
        const c = vm.createContext({turn_override: null, turn_detected_prev: null, turn_detected_board: null, turn: 'w',
            flip_fen_turn: f => { const p = f.split(' '); p[1] = p[1] === 'w' ? 'b' : 'w'; return p.join(' '); },
            is_legal_position: () => true});
        vm.runInContext('function scrape(fen) { let startFen = fen, moves = "x"; ' + s.slice(a, b) + ' return fen.split(" ")[1]; }', c);
        const SETUP = 'r3k2r/pp3ppp/2n1bn2/3pp3/3P4/2N1PN2/PP3PPP/R1BQ1RK1 w kq - 0 1';         // read White, really Black
        const AFTER = 'r3k2r/p4ppp/2n1bn2/1p1pp3/3P4/2N1PN2/PP3PPP/R1BQ1RK1 w kq - 0 2';         // after Black's b5, White
        c.scrape(SETUP); c.turn_override = 'b';                                                   // the king switch
        ok('TURN-OVERRIDE-MOVE: the forced Black holds while the board stays', c.scrape(SETUP) === 'b' && c.scrape(SETUP) === 'b');
        ok('...and clears on a real move even when the detected side reads the same (White before and after)',
           c.scrape(AFTER) === 'w' && c.turn_override === null, [c.turn_override]);
    }
}
// ---- DEPTH-GO: our move on the clock in Depth mode keeps the depth and takes the clock cap as its ceiling ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        // the REAL sizing block and the REAL WASM go selection of on_new_pos
        const a = s.indexOf('    const pace = paced_move_target_ms(fen);'), b = s.indexOf('    search_start = Date.now();', a);
        const g1 = s.indexOf('        if (config.help_mode || !config.autoplay || config.manual_mode || (config.ponder && !our_turn)) {', b);
        const g2 = s.indexOf('        search_active = true;', g1);
        const src = declsOf(s, ['MOVE_MARGIN', 'FIRST_MOVE_SEARCH_MS', 'FIRST_MOVE_PACE_MS', 'OPENING_MOVES', 'OPENING_PACE_MS', 'in_opening', 'first_move',
            'paced_move_target_ms', 'humanize_presearch_ms', 'HZ_CLOCK_SHARE_MAX', 'HZ_RAIL_JITTER', 'hz_rail_cap', 'HZ_MOVES_LEFT_P90', 'HZ_FLOOR_MS',
            'HZ_GUARD_SHARE', 'hz_moves_left', 'hz_flag_guard_ms', 'hz_flag_guard', 'HZ_LOW_CLOCK_SEARCH_MS', 'hz_search_ms', 'HZ_INC_THINK_SHARE',
            'hz_inc_think_ms', 'pace_search_cap_ms', 'hz_clock_rail', 'clock_aware', 'clock_budget_ms', 'clock_move_budget_ms', 'MIRROR_RATIO_DEFAULT',
            'mirror_ratio', 'TIME_TROUBLE_SEARCH_MS', 'searching_by_depth']) + '\n'
            + `function in_time_trouble() { return !!config.tt; }
               function size(fen, ours) { const turn = 'w'; const our_side = () => ours ? 'white' : 'black'; const sent = [];
                   const send_engine_uci = (c) => sent.push(c);
                   ${s.slice(a, b)}
                   ${s.slice(g1, g2)}
                   return {movetime, depth_ceiling, go: sent.pop()}; }`;
        const c = vm.createContext({Date, Math: Object.assign(Object.create(Math), {random: () => 0.5}), parseInt, String, Number,
            Chess: function () { return {moves: () => ['a', 'b']}; }, last_clocks: null, config: {}, opp_spend: null, last_our_eval: null,
            premove_tracker: {moves: ''}, INITIAL_PLACEMENT: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', game_fullmove: () => 0, last_eval: {fen: ''},
            show_board_result: () => false, toggle_calculating() {}, analysis_go_args: () => '', console: {log() {}}});
        vm.runInContext(src, c);
        const at = (n) => `r1bqkb1r/pppp1ppp/2n2n2/4p3/4P3/2N2N2/PPPP1PPP/R1BQKB1R w KQkq - 4 ${n}`;
        const size = (cfg, mine, n, ours = true) => {
            c.config = Object.assign({compute_time: 300, compute_depth: 10, search_mode: 'depth', autoplay: true, clock_mode: true}, cfg);
            c.last_clocks = mine == null ? null : {mine, at: Date.now(), increment: 0};
            return vm.runInContext(`size(${JSON.stringify(at(n))}, ${ours})`, c);
        };
        const r1 = size({}, 300, 10), r2 = size({}, 60, 12);
        ok('DEPTH-GO: Clock Mode, 5+0 at move 10: the depth stays, the guard cap is only its ceiling (it ran the whole 9.4 s cap as a time search)',
           /^go depth 10 movetime \d+$/.test(r1.go) && /^go depth 10 movetime \d+$/.test(r2.go), [r1.go, r2.go]);
        const r3 = size({clock_mode: false, humanize: true}, 60, 12);
        ok('...Humanize alone too', /^go depth 10 movetime \d+$/.test(r3.go), r3.go);
        ok('...the opponent\'s turn and a game with no clock: depth alone, as before',
           size({}, 60, 12, false).go === 'go depth 10' && size({}, null, 12).go === 'go depth 10', [size({}, 60, 12, false).go, size({}, null, 12).go]);
        ok('...Time mode still searches the capped movetime', /^go movetime \d+$/.test(size({search_mode: 'time'}, 60, 12).go), size({search_mode: 'time'}, 60, 12).go);
        ok('...time trouble still wins with a short time search', size({tt: true}, 60, 12).go === 'go movetime 250', size({tt: true}, 60, 12).go);
        c.Chess = function () { return {moves: () => ['a']}; };
        const forced = size({}, 600, 12);
        c.Chess = function () { return {moves: () => ['a', 'b']}; };
        ok('...a forced move clamps the depth ceiling to Search Time too', forced.go === 'go depth 10 movetime 300', forced.go);
        const railed = ['clock_mode', 'mirror_mode'].map(m => size({clock_mode: false, [m]: true, compute_depth: 20}, 19, 75).go);
        ok('...under 20 s the Clock Mode and Mirror Time depth ceiling keeps the 250 ms rail, less the margin (it was 817 ms at 19 s)',
           railed.every(g => g === 'go depth 20 movetime 100'), railed);
        const r8 = size({compute_depth: 20}, 7, 75);
        ok('...under 8 s it is the floor', r8.go === 'go depth 20 movetime 50', r8.go);
        const man = size({clock_mode: false, humanize: true, manual_mode: true}, 60, 12);
        ok('...Manual Mode with Humanize is not capped (no move is owed)', man.depth_ceiling === null, man);
        ok('...Help Mode (a stale stored config with Autoplay) is not capped', size({help_mode: true}, 60, 12).go === 'go infinite' && size({help_mode: true}, 60, 12).depth_ceiling === null,
           size({help_mode: true}, 60, 12));
    } catch (e) { fails++; console.log('FAIL DEPTH-GO threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-LIVE-5 / POPUP3-VIS-1: a locale landing after the engine's answer re-formats the readout and the score ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales';
    const en = JSON.parse(fs.readFileSync(dir + '/en.json', 'utf8')), de = JSON.parse(fs.readFileSync(dir + '/de.json', 'utf8'));
    try {
        const el = {chess_line_1: {innerHTML: ''}, evaluation: {innerHTML: ''}};
        const root = {getElementById: (id) => el[id] || null, querySelectorAll: () => []};
        const c = vm.createContext({console: {log() {}, warn() {}}, JSON, Date, Math, PANEL_ROOT: root}); c.self = c; c.window = c;
        vm.runInContext(isrc, c);
        c.EN = en;
        // the real readout path: on_engine_evaluation and on_engine_best_move paint through the real cache and apply_language
        vm.runInContext(`MephistoI18n.setFallback(EN);
            var i18n = (k, d, v) => MephistoI18n.t(k, d, v);
            var config = {variant: 'chess', autoplay: false, help_mode: true, simon_says_mode: false, ponder: false, computer_evaluation: true};
            var turn = 'w', last_eval = {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', lines: [{score: 224, depth: 1}]};
            var last_pos = {startFen: null, moves: ''}, last_pos_eval = null, instant_reply_fen = null, search_start = Date.now();
            var is_remote=()=>false, flush_held_eval=()=>{}, variant_result=()=>null, move_possible_here=()=>true,
              tablebase_pick=()=>null, notate=(f,m)=>m, our_side=()=>'black', request_threat_human=()=>{}, request_second_opinion=()=>{},
              request_safety_net_human=()=>{}, bgTrace=()=>{}, premove_reply_playable=()=>true, maybe_end_game=()=>null, book_pick=()=>null,
              playstyle_pick=m=>m, contempt_pick=m=>m, CONTEMPT_CP=30, clock_aware=()=>false, request_automove=()=>{},
              render_move_reason=()=>{}, draw_moves=()=>{}, draw_threat=()=>{}, draw_human_reply=()=>{}, draw_safety_net=()=>{},
              note_engine_healthy=()=>{}, toggle_calculating=()=>{}, is_one_pass=()=>true, clear_next_move_eta=()=>{}, set_idle_reason=()=>{},
              update_eval_bar=()=>{}, nps_is_trustworthy=()=>false, render_wdl=()=>{}, render_alt_lines=()=>{}, opp_alert_maybe_fire=()=>{},
              tb_show_tb=()=>false, tb_show_engine=()=>true, tablebase_label=()=>'', readout_extras=()=>'',
              sync_elo_slider=()=>{}, annotate_hotkey_labels=()=>{}, repaint_turn_switch=()=>{}, update_snap_follow_button=()=>{},
              paint_idle_detection=()=>{}, show_maia2_oppo_source=()=>{}, repaint_setup_fen_msg=()=>{};
            let last_best_move_line = null, last_eval_string = null;`
            + psrc.slice(psrc.indexOf('const esc_html = '), psrc.indexOf('\n\n', psrc.indexOf('const esc_html = '))) + '\n'
            + ['color_name', 'to_play_best', 'readout_text', 'update_best_move', 'update_best_move_suffix', 'update_evaluation', 'apply_language',
               'pawns_text', 'one_pass_expected', 'one_pass_pct', 'on_engine_evaluation', 'on_engine_best_move'].map(n => declSrc(psrc, n)).join('\n'), c);
        // a one-pass engine (Maia) answers once, in English, before the German table arrives
        vm.runInContext(`on_engine_evaluation(last_eval); on_engine_best_move('e2e4', null, true);`, c);
        const enLine = el.chess_line_1.innerHTML, enEval = el.evaluation.innerHTML;
        c.DE = de;
        vm.runInContext(`MephistoI18n.setStrings('de', DE); apply_language();`, c);
        const want = de['panel.msg.white_to_play_best'].replace('{move}', 'e2e4');
        // 224 cp from a one-pass net is White's expected score 78% (POPUP1-VIS-9), not "Score: +2.24 at depth 1"
        const wantEval = de['panel.msg.expected_score'].replace('{pct}', '78');
        ok('SHOT-LIVE-5: the readout painted in English before the locale loaded is re-formatted in German by the language pass',
           enLine.startsWith('White to play') && el.chess_line_1.innerHTML === want, [enLine, el.chess_line_1.innerHTML]);
        ok('SHOT-LIVE-5: ...and so is the Score line', enEval.startsWith('Expected score for White: 78%') && el.evaluation.innerHTML === wantEval, [enEval, el.evaluation.innerHTML]);
        // a later engine frame for another position still wins over the rebuilt one
        vm.runInContext(`last_eval = {fen: 'x', lines: [{score: -50, depth: 9}]}; on_engine_evaluation(last_eval);`, c);
        ok('SHOT-LIVE-5: ...a new frame replaces it, in the loaded language', el.evaluation.innerHTML === de['panel.msg.expected_score'].replace('{pct}', '43'), el.evaluation.innerHTML);
    } catch (e) { fails++; console.log('FAIL SHOT-LIVE-5 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-PANEL-16 / POPUP1-VIS-12: the Loaded row names the engine as the Engine dropdown does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    try {
        // the shipped dropdown's options, read from the markup
        const sh = html.slice(html.indexOf('<select id="qs_engine"'), html.indexOf('</select>', html.indexOf('<select id="qs_engine"')));
        const options = [...sh.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)].map(m => ({value: m[1], textContent: m[2]}));
        const idEl = {textContent: '', title: ''};
        const root = {getElementById: (id) => id === 'qs_engine' ? {options} : id === 'qs_engine_id' ? idEl : null};
        const c = vm.createContext({PANEL_ROOT: root, config: {engine: 'stockfish-19-small-nnue'}});
        vm.runInContext('var engine_net_seen = "";\n' + declSrc(psrc, 'engine_label') + '\n' + declSrc(psrc, 'update_engine_id'), c);
        c.update_engine_id();
        ok('SHOT-PANEL-16: the Loaded row shows the dropdown\'s name, not the storage key', idEl.textContent === 'SF 19 Small WASM', idEl.textContent);
        vm.runInContext('engine_net_seen = "nn-37f18f62d772.nnue"; config.engine = "maia2"; update_engine_id();', c);
        ok('SHOT-PANEL-16: ...with the reported net after it', idEl.textContent === 'Maia (rating vs opponent) - nn-37f18f62d772.nnue', idEl.textContent);
        ok('SHOT-PANEL-16: ...and the key and the full net in the hover title', idEl.title === 'Maia (rating vs opponent) (maia2) - nn-37f18f62d772.nnue', idEl.title);
        vm.runInContext('engine_net_seen = ""; config.engine = "gone-engine"; update_engine_id();', c);
        ok('SHOT-PANEL-16: ...an engine with no option still shows its key', idEl.textContent === 'gone-engine', idEl.textContent);
    } catch (e) { fails++; console.log('FAIL SHOT-PANEL-16 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-A11Y-2: a select or slider picked with the mouse gives the keys back to the page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const ls = {};
        const root = {addEventListener: (type, f) => { (ls[type] = ls[type] || []).push(f); }};
        const fire = (type, target) => (ls[type] || []).forEach(f => f({type, target}));
        const el = (tagName, type) => ({tagName, type, focused: true, blur() { this.focused = false; }});
        const c = vm.createContext({WeakSet});
        vm.runInContext(['pick_by_pointer', 'blur_after_pointer_pick', 'blur_after_pointer_click', 'pick_blur_roots', 'wire_pick_blur'].map(n => declSrc(psrc, n)).join('\n'), c);
        c.wire_pick_blur(root); c.wire_pick_blur(root);   // a panel reopen reuses the in-page root
        ok('VIS-A11Y-2: the listeners go on once per root', (ls.change || []).length === 1 && (ls.pointerdown || []).length === 1, Object.keys(ls).map(k => [k, ls[k].length]));
        const pick = (by, target) => { fire(by === 'mouse' ? 'pointerdown' : 'keydown', target); fire('change', target); return target.focused; };
        ok('VIS-A11Y-2: a select picked with the mouse loses focus, so an arrow or letter cannot move it', pick('mouse', el('SELECT')) === false);
        ok('VIS-A11Y-2: ...so does a slider dragged with the mouse', pick('mouse', el('INPUT', 'range')) === false);
        ok('VIS-A11Y-2: ...a select or slider stepped with the keyboard keeps it', pick('key', el('SELECT')) === true && pick('key', el('INPUT', 'range')) === true);
        ok('VIS-A11Y-2: ...a text field or checkbox is left alone', pick('mouse', el('INPUT', 'text')) === true && pick('mouse', el('INPUT', 'checkbox')) === true);
        const ip = declSrc(psrc, 'initPanel');
        ok('VIS-A11Y-2: initPanel wires the panel root', /\bwire_pick_blur\(PANEL_ROOT\);/.test(ip));
    } catch (e) { fails++; console.log('FAIL VIS-A11Y-2 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-LIVE-5 (review): the game-over and puzzle lines follow a language change too ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const dir = ROOT + '/src/i18n/locales';
    const en = JSON.parse(fs.readFileSync(dir + '/en.json', 'utf8')), de = JSON.parse(fs.readFileSync(dir + '/de.json', 'utf8'));
    try {
        const el = {chess_line_1: {innerHTML: ''}, evaluation: {innerHTML: ''}, nps: {textContent: ''}};
        const root = {getElementById: (id) => el[id] || null};
        const c = vm.createContext({console: {log() {}, warn() {}}, JSON, PANEL_ROOT: root, EN: en, DE: de}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(isrc, c);
        vm.runInContext(`MephistoI18n.setFallback(EN);
            var Chess = self.Chess, i18n = (k, d, v) => MephistoI18n.t(k, d, v);
            var config = {variant: 'chess', computer_evaluation: true}, turn = 'w', last_eval = {fen: '', lines: []}, last_pos = {startFen: null, moves: ''};
            var vres = null, is_remote=()=>false, flush_held_eval=()=>{}, variant_result=()=>vres, clear_next_move_eta=()=>{}, toggle_calculating=()=>{},
              is_one_pass=()=>false, tb_show_tb=()=>false, tb_show_engine=()=>true, tablebase_label=()=>'', readout_extras=()=>'',
              notate=(f,m)=>m, puzzle_key=(f)=>f, draw_eval_bar_unevaluated=()=>{}, render_wdl=()=>{};
            var puzzle_from_page = false, puzzle_rating = null, puzzle_solutions = null;
            let last_best_move_line = null, last_eval_string = null;
            const esc_html = (s) => String(s);\n`
            + ['color_name', 'to_play_best', 'readout_text', 'update_best_move', 'update_best_move_suffix', 'update_evaluation', 'last_puzzle_answer',
               'show_puzzle_answer', 'show_board_result', 'VARIANT_REASONS', 'on_engine_best_move'].map(n => declSrc(psrc, n)).join('\n'), c);
        // paint in English, load German, then the two repaints apply_language makes (SHOT-LIVE-5 pins that it makes them)
        const relang = (paint) => {
            vm.runInContext(`MephistoI18n.setStrings('en', EN); ${paint};`, c);
            const before = [el.chess_line_1.innerHTML, el.evaluation.innerHTML];
            vm.runInContext(`MephistoI18n.setStrings('de', DE); update_best_move_suffix(); update_evaluation(last_eval_string);`, c);
            return [before, [el.chess_line_1.innerHTML, el.evaluation.innerHTML]];
        };
        const wins = (side) => de['panel.msg.wins'].replace('{side}', de[side]);
        let r = relang(`show_board_result('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3')`);   // fool's mate
        ok('SHOT-LIVE-5: a mate shown by show_board_result before the locale loaded is renamed in German',
           r[0][0] === 'Black wins' && r[1][0] === wins('color.black') && r[1][1] === de['panel.msg.checkmate'], r);
        r = relang(`last_eval = {fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', lines: []}; turn = 'b'; on_engine_best_move('(none)', null, true)`);
        ok('SHOT-LIVE-5: ...so is a stalemate from the engine\'s bestmove (none)',
           r[0][0] === 'Draw' && r[1][0] === de['panel.msg.draw'] && r[1][1] === de['panel.msg.stalemate'], r);
        r = relang(`vres = {winner: 'w', reason: 'three_checks'}; on_engine_best_move('(none)', null, true); vres = null`);
        ok('SHOT-LIVE-5: ...and a won variant, its reason too (VIS-I18N-12)',
           r[0][0] === 'White wins - three checks delivered' && r[1][0] === wins('color.white') + ' - ' + de['panel.msg.variant_reason.three_checks']
           && r[1][1] === de['panel.msg.variant_over'], r);
        r = relang(`last_eval = {fen: 'P', lines: []}; show_puzzle_answer('e2e4'); last_eval = {fen: 'later', lines: []}`);
        ok('SHOT-LIVE-5: ...and a puzzle answer, still naming the move it was shown for',
           r[0][0] === 'Puzzle solution: e2e4' && r[1][0] === de['panel.msg.puzzle_solution'].replace('{move}', 'e2e4')
           && r[1][1] === de['panel.msg.no_eval'], r);
    } catch (e) { fails++; console.log('FAIL SHOT-LIVE-5 (review) threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-RARE-6: a wrong-typed imported setting falls back to its default, not a dead panel ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const ip = declSrc(psrc, 'initPanel');
        // the real default-backed block of the config literal, run on a stubbed store
        const from = ip.indexOf('...Object.fromEntries(Object.entries({');
        const block = ip.slice(from, ip.indexOf('\n        })),', from) + '\n        })),'.length);
        const read = (stored) => {
            const c = vm.createContext({JSON, Number, Object, STORE: stored});
            return vm.runInContext(`var MephistoConfig = {get: (k) => (k in STORE) ? STORE[k] : null}; ({${block}})`, c);
        };
        let cfg = read({pieces: '1', board: 'true', language: '5', multiple_lines: '"oops"', variant: '{}'});
        ok('POPUP1-RARE-6: a numeric "pieces" from an import falls back to the default set',
           cfg.pieces === 'wikipedia.svg' && typeof cfg.pieces.split === 'function', cfg.pieces);
        ok('POPUP1-RARE-6: ...and so does every other wrong-typed key',
           cfg.board === 'brown' && cfg.language === 'en' && cfg.multiple_lines === 1 && cfg.variant === 'chess', cfg);
        cfg = read({pieces: '"neo.png"', language: '"de"', multiple_lines: '3', memory: '"1024"', bot_trick_pgn: '""'});
        ok('POPUP1-RARE-6: ...a right-typed value is kept, and a numeric string counts as its number',
           cfg.pieces === 'neo.png' && cfg.language === 'de' && cfg.multiple_lines === 3 && cfg.memory === 1024 && cfg.bot_trick_pgn === '', cfg);
        ok('POPUP1-RARE-6: ...a non-string stored engine falls back to the default engine',
           /if \(typeof storedEngine !== 'string' \|\| REMOVED_ENGINES\.includes\(storedEngine\)\) storedEngine = null;/.test(ip));
    } catch (e) { fails++; console.log('FAIL POPUP1-RARE-6 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-PANELBOARD-1: a site flip on an unchanged position redraws the panel's overlays ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const ip = declSrc(psrc, 'initPanel');
        ok('VIS-PANELBOARD-1: the scrape handler redraws the overlays when it turns the board',
           /if \(board\.orientation\(\) !== response\.orient\) \{ board\.orientation\(response\.orient\); redraw_after_flip\(\); \}/.test(ip));
        const bar = {style: {height: '80%', top: 'auto', bottom: '0', background: ''}};
        const calls = [];
        const c = vm.createContext({parseFloat, Object, CALLS: calls,
            PANEL_ROOT: {getElementById: (id) => id === 'eval-bar-white' ? bar : null}});
        vm.runInContext(`var orient = 'black', board = {orientation: () => orient};
            var config = {simon_says_mode: false, threat_analysis: true};
            var last_eval = {fen: 'x', lines: [{score: 50, wdl: [500, 300, 200]}]};
            var render_wdl = (l) => CALLS.push('wdl:' + !!l), clear_annotations = () => CALLS.push('clear'),
                draw_moves = () => CALLS.push('moves'), draw_threat = () => CALLS.push('threat'),
                draw_human_reply = () => CALLS.push('human'), draw_safety_net = () => CALLS.push('net'),
                draw_book_moves = () => CALLS.push('book');\n`
            + declSrc(psrc, 'set_eval_bar_fill') + '\n' + declSrc(psrc, 'redraw_after_flip'), c);
        c.redraw_after_flip();
        ok('VIS-PANELBOARD-1: ...the arrows are cleared, then every layer is drawn again in the new orientation',
           calls.join(',') === 'wdl:true,clear,moves,threat,human,net,book', calls);
        ok('VIS-PANELBOARD-1: ...and the eval bar keeps its fill but grows from the new bottom side',
           bar.style.height === '80%' && bar.style.top === '0' && bar.style.bottom === 'auto', bar.style);
        calls.length = 0;
        vm.runInContext(`config.simon_says_mode = true; config.threat_analysis = false; last_eval.lines = [];`, c);
        c.redraw_after_flip();
        ok('VIS-PANELBOARD-1: ...Simon Says still hides the engine arrows, and no line leaves the WDL alone',
           calls.join(',') === 'clear,net,book', calls);
    } catch (e) { fails++; console.log('FAIL VIS-PANELBOARD-1 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-PANEL-21: the second init_tooltips (after the locale loads) does not stack a second tip ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const mkEl = () => ({ls: {}, addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); }});
        const rows = [mkEl(), mkEl()];
        const root = {querySelectorAll: (s) => s === '.tooltipped' ? rows : []};
        const host = {kids: [], appendChild(n) { this.kids.push(n); n.isConnected = true; return n; }};
        const doc = {createElement: () => ({style: {}, isConnected: false}), addEventListener() {}};
        root.addEventListener = () => {};
        const c = vm.createContext({document: doc, WeakMap, WeakSet});
        const names = ['tip_of_host', 'tip_bound', 'tip_focus_roots', 'tip_showing', 'tip_esc_wired', 'pick_by_pointer'].filter(n => { try { declSrc(psrc, n); return true; } catch (e) { return false; } });
        vm.runInContext(names.map(n => declSrc(psrc, n)).join('\n') + '\n' + declSrc(psrc, 'init_tooltips'), c);
        c.init_tooltips(root, host);
        c.init_tooltips(root, host);   // initPanel's second call, after load_language
        ok('SHOT-PANEL-21: a second init on the same panel adds no second tip', host.kids.length === 1, host.kids.length);
        ok('SHOT-PANEL-21: ...and no second listener pair on a row', rows.every(r => (r.ls.mouseenter || []).length === 1 && (r.ls.mouseleave || []).length === 1),
           rows.map(r => (r.ls.mouseenter || []).length));
        rows.push(mkEl());
        c.init_tooltips(root, host);
        ok('SHOT-PANEL-21: ...a row added since still gets its tip', (rows[2].ls.mouseenter || []).length === 1 && host.kids.length === 1);
        host.kids[0].isConnected = false;   // a panel rebuilt over the same host dropped the old tip
        c.init_tooltips(root, host);
        ok('SHOT-PANEL-21: ...and a tip that left the page is made again', host.kids.length === 2 && host.kids[1].isConnected === true, host.kids.length);
        // a hover on a row bound before the remake shows the NEW tip
        const tipEl = host.kids[1]; tipEl.offsetHeight = 20;
        Object.assign(c, {window: {innerWidth: 1200, innerHeight: 800}, requestAnimationFrame: (f) => f(), clearTimeout() {}});
        rows[0].getAttribute = () => 'Autoplay'; rows[0].getBoundingClientRect = () => ({left: 10, top: 10, bottom: 30});
        rows[0].ls.mouseenter[0]();
        ok('SHOT-PANEL-21: ...and rows bound before it show their text in the new tip', tipEl.textContent === 'Autoplay' && tipEl.style.display === 'block', tipEl.textContent);
    } catch (e) { fails++; console.log('FAIL SHOT-PANEL-21 threw: ' + (e && e.stack || e)); }
}
// ---- review of VIS-PANELBOARD-1: a flip keeps the last-move class badge that draw_moves will not repaint ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        ok('VIS-PANELBOARD-1: the class badge carries the marker redraw_after_flip looks for',
           /<svg class='move-class-badge'/.test(declSrc(psrc, 'draw_last_move_class')));
        // a stand-in overlay: children are tags, querySelector finds '.move-class-badge'
        const overlay = {kids: [], querySelector(sel) { return sel === '.move-class-badge' && this.kids.includes('badge') ? {} : null; }};
        const calls = [];
        const c = vm.createContext({parseFloat, Object, CALLS: calls, OVERLAY: overlay,
            PANEL_ROOT: {getElementById: (id) => id === 'move-annotations' ? overlay : null}});
        vm.runInContext(`var board = {orientation: () => 'black'};
            var config = {simon_says_mode: true, threat_analysis: false};
            var last_eval = {fen: 'x', lines: []};
            var set_eval_bar_fill = () => {}, render_wdl = () => {},
                clear_annotations = () => { CALLS.push('clear'); OVERLAY.kids = []; },
                draw_last_move_class = () => { CALLS.push('badge'); OVERLAY.kids.push('badge'); },
                draw_moves = () => { CALLS.push('moves'); OVERLAY.kids.push('arrow'); draw_last_move_class(); },
                draw_threat = () => {}, draw_human_reply = () => {}, draw_safety_net = () => {}, draw_book_moves = () => {};\n`
            + declSrc(psrc, 'redraw_after_flip'), c);
        overlay.kids = ['badge'];
        c.redraw_after_flip();
        ok('VIS-PANELBOARD-1: ...Simon Says repaints a badge that was showing, in the new orientation',
           calls.join(',') === 'clear,badge' && overlay.kids.join() === 'badge', {calls, kids: overlay.kids});
        calls.length = 0; overlay.kids = [];
        c.redraw_after_flip();
        ok('VIS-PANELBOARD-1: ...and adds none when no badge was showing',
           calls.join(',') === 'clear' && overlay.kids.length === 0, {calls, kids: overlay.kids});
        calls.length = 0; overlay.kids = ['arrow', 'badge'];
        vm.runInContext('config.simon_says_mode = false;', c);
        c.redraw_after_flip();
        ok('VIS-PANELBOARD-1: ...and draws it once when draw_moves already repainted it',
           calls.join(',') === 'clear,moves,badge' && overlay.kids.join() === 'arrow,badge', {calls, kids: overlay.kids});
    } catch (e) { fails++; console.log('FAIL VIS-PANELBOARD-1 badge threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-A11Y-10 / POPUP1-VIS-18: a key-moved focus shows the row's tip, and Escape hides a tip ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const mkEl = (o) => Object.assign({ls: {}, addEventListener(t, f) { (this.ls[t] = this.ls[t] || []).push(f); }}, o);
        const fire = (el, t, e) => (el.ls[t] || []).forEach(f => f(e || {}));
        let hovered = false;
        const lab = mkEl({closest: (s) => s === '.tooltipped' ? lab : null, getAttribute: () => 'Threads tip',
            getBoundingClientRect: () => ({left: 10, top: 10, bottom: 30}), matches: (s) => s === ':hover' && hovered});
        const row = {querySelector: (s) => s === '.tooltipped' ? lab : null};
        const cb = {closest: (s) => s === '.qs-row' ? row : null};   // a control beside its label, not inside it
        const lone = {closest: () => null};                          // the FEN box: no row, no tip
        const mkRoot = () => mkEl({querySelectorAll: (s) => s === '.tooltipped' ? [lab] : []});
        const root = mkRoot();
        const host = {kids: [], appendChild(n) { this.kids.push(n); n.isConnected = true; return n; }};
        const doc = mkEl({createElement: () => ({style: {}, isConnected: false, offsetHeight: 20})});
        const c = vm.createContext({document: doc, WeakMap, WeakSet, window: {innerWidth: 1200, innerHeight: 800},
            requestAnimationFrame: (f) => f(), setTimeout: (f) => { f(); return 1; }, clearTimeout() {}});
        const names = ['tip_of_host', 'tip_bound', 'tip_focus_roots', 'tip_showing', 'tip_esc_wired', 'pick_by_pointer', 'tip_anchor', 'init_tooltips'];
        vm.runInContext(names.map(n => declSrc(psrc, n)).join('\n'), c);
        c.init_tooltips(root, host);
        const tip = host.kids[0];
        const shown = () => tip.style.display === 'block' && tip.style.opacity === '1';
        fire(root, 'focusin', {target: cb});
        ok('VIS-A11Y-10: Tab onto a control shows its row label\'s tip', shown() && tip.textContent === 'Threads tip', [tip.style.display, tip.textContent]);
        fire(root, 'focusout', {target: cb});
        ok('VIS-A11Y-10: ...and focus leaving hides it', tip.style.display === 'none' && tip.style.opacity === '0', tip.style.display);
        vm.runInContext('pick_by_pointer = true', c);
        fire(root, 'focusin', {target: cb});
        ok('VIS-A11Y-10: a mouse click that focuses the control shows no tip', !shown(), tip.style.display);
        vm.runInContext('pick_by_pointer = false', c);
        fire(root, 'focusin', {target: lone});
        ok('VIS-A11Y-10: a control outside any tipped row shows nothing', !shown(), tip.style.display);
        hovered = true; fire(lab, 'mouseenter');
        fire(root, 'focusout', {target: cb});
        ok('VIS-A11Y-10: focus leaving a hovered row keeps the hover\'s tip', shown(), tip.style.display);
        fire(doc, 'keydown', {key: 'a'});
        ok('VIS-A11Y-10: another key leaves the tip up', shown());
        fire(doc, 'keydown', {key: 'Escape'});
        ok('VIS-A11Y-10: Escape on the page hides a hovered tip', tip.style.display === 'none', tip.style.display);
        const root2 = mkRoot();
        c.init_tooltips(root2, host);
        c.init_tooltips(root2, host);
        ok('VIS-A11Y-10: one Escape listener for every panel open', (doc.ls.keydown || []).length === 1, (doc.ls.keydown || []).length);
        ok('VIS-A11Y-10: ...and one focus pair per root', (root2.ls.focusin || []).length === 1 && (root2.ls.focusout || []).length === 1);
        ok('VIS-A11Y-10: the Escape listener runs in the capture phase on the document',
           /document\.addEventListener\('keydown',[^\n]*Escape[^\n]*,\s*true\)/.test(declSrc(psrc, 'init_tooltips')));
    } catch (e) { fails++; console.log('FAIL VIS-A11Y-10 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP2-VIS-11: the FEN row keeps its layout when Follow / Stop is pressed, in any language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    try {
        const btn = {hidden: true, textContent: '', dataset: {}, classList: {s: new Set(), toggle(c, on) { on ? this.s.add(c) : this.s.delete(c); }}};
        let following = false;
        const L = {'panel.follow_screen': 'Bildschirm verfolgen', 'panel.stop_following': 'Nicht mehr verfolgen'};
        const c = vm.createContext({PANEL_ROOT: {getElementById: (id) => id === 'snap_follow' ? btn : null}, snap_crop: {x: 1},
            snap_following: () => following, i18n: (k, d) => L[k] || d});
        vm.runInContext(declSrc(psrc, 'update_snap_follow_button'), c);
        c.update_snap_follow_button();
        ok('POPUP2-VIS-11: idle, the button reads Follow and holds Stop as the width reserve',
           btn.textContent === L['panel.follow_screen'] && btn.dataset.alt === L['panel.stop_following'] && !btn.hidden, [btn.textContent, btn.dataset.alt]);
        following = true; c.update_snap_follow_button();
        ok('POPUP2-VIS-11: ...and following, the other way round',
           btn.textContent === L['panel.stop_following'] && btn.dataset.alt === L['panel.follow_screen'], [btn.textContent, btn.dataset.alt]);
        const rule = (sel) => { const m = new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(css); return m ? m[1] : ''; };
        const after = rule('#snap_follow::after');
        ok('POPUP2-VIS-11: the reserve is drawn as a zero-height, invisible line', /content:\s*attr\(data-alt\)/.test(after) && /height:\s*0/.test(after) && /visibility:\s*hidden/.test(after), after);
        const btns = rule('#setup_fen_flip, #snap_follow');
        ok('POPUP2-VIS-11: the two buttons drop Materialize\'s uppercase 14px', /text-transform:\s*none/.test(btns) && /font-size:\s*12px/.test(btns), btns);
        ok('POPUP2-VIS-11: the following state is colour only, not a wider bold label', !/font-weight/.test(rule('#snap_follow.following')));
        ok('POPUP2-VIS-11: the FEN box keeps a usable minimum width', /min-width:\s*120px/.test(rule('#setup_fen_input')), rule('#setup_fen_input'));
    } catch (e) { fails++; console.log('FAIL POPUP2-VIS-11 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-18: icon-only panel buttons and the +/- steppers carry a translated accessible name ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const LANGS = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'];
    const loc = Object.fromEntries(LANGS.map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]));
    try {
        const tagOf = (re) => (html.match(re) || [''])[0];
        const used = new Set();
        for (const id of ['setupfen', 'snapfen', 'selftest']) {
            const tag = tagOf(new RegExp(`<button[^>]*\\bid="${id}"[^>]*>`));
            const key = (/\bdata-i18n-aria="([^"]+)"/.exec(tag) || [])[1], en = (/\baria-label="([^"]+)"/.exec(tag) || [])[1];
            ok(`POPUP1-VIS-18: #${id} (an SVG only) has an English aria-label matching its key`, !!key && en === loc.en[key], [key, en]);
            if (key) used.add(key);
        }
        const steps = html.match(/<button class="qs-step"[^>]*>/g) || [];
        const bad = steps.filter(t => { const d = (/data-d="(-?1)"/.exec(t) || [])[1]; const key = (/data-i18n-aria="([^"]+)"/.exec(t) || [])[1];
            if (key) used.add(key);
            return key !== (d === '-1' ? 'panel.aria.decrease' : 'panel.aria.increase') || (/aria-label="([^"]+)"/.exec(t) || [])[1] !== loc.en[key]; });
        ok('POPUP1-VIS-18: every stepper names its direction through a locale key', steps.length >= 10 && bad.length === 0, bad);
        const missing = [...used].flatMap(k => LANGS.filter(l => !loc[l][k] || (l !== 'en' && loc[l][k] === loc.en[k])).map(l => `${l}:${k}`));
        ok('POPUP1-VIS-18: ...and each name is translated in all 14 locales', used.size === 5 && missing.length === 0, missing);
        // apply() writes data-i18n-aria into aria-label, as it does -tip and -title
        const c = vm.createContext({navigator: {platform: 'MacIntel'}}); c.self = c; vm.runInContext(isrc, c);
        const I = c.MephistoI18n;
        I.setFallback(loc.en); I.setStrings('de', loc.de);
        const node = {dataset: {i18nAria: 'panel.aria.self_test'}, attrs: {'aria-label': 'Self-test'}, setAttribute(k, v) { this.attrs[k] = v; }};
        I.apply({querySelectorAll: (s) => s === '[data-i18n-aria]' ? [node] : []});
        ok('POPUP1-VIS-18: apply() translates aria-label from data-i18n-aria', node.attrs['aria-label'] === loc.de['panel.aria.self_test'], node.attrs);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-18 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-A11Y-3: a button, the turn switch or a checkbox clicked with the mouse gives Space / Enter back ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const ls = {};
        const root = {addEventListener: (type, f) => { (ls[type] = ls[type] || []).push(f); }};
        const fire = (type, target) => (ls[type] || []).forEach(f => f({type, target}));
        // closest() as the DOM answers it for the selector the code asks: the element itself when it matches
        const el = (tag, attrs = {}) => { const n = {tag, attrs, focused: true, blur() { this.focused = false; },
            closest(sel) { const self = sel.split(',').map(s => s.trim()).some(s => s === tag || (s === '[role="button"]' && attrs.role === 'button')
                || (s === 'input[type="checkbox"]' && tag === 'input' && attrs.type === 'checkbox'));
                return self ? n : (n.parent ? n.parent.closest(sel) : null); }}; return n; };
        const c = vm.createContext({WeakSet});
        vm.runInContext(['pick_by_pointer', 'blur_after_pointer_pick', 'blur_after_pointer_click', 'pick_blur_roots', 'wire_pick_blur'].map(n => declSrc(psrc, n)).join('\n'), c);
        c.wire_pick_blur(root); c.wire_pick_blur(root);
        ok('VIS-A11Y-3: one click listener per root', (ls.click || []).length === 1, (ls.click || []).length);
        const click = (by, target, clickTarget = target) => { fire(by === 'mouse' ? 'pointerdown' : 'keydown', target); fire('click', clickTarget); return target.focused; };
        ok('VIS-A11Y-3: a button clicked with the mouse loses focus, so Space / Enter cannot click it again', click('mouse', el('button')) === false);
        const btn = el('button'), icon = el('svg'); icon.parent = btn;
        ok('VIS-A11Y-3: ...also when the press lands on its icon', click('mouse', btn, icon) === false);
        ok('VIS-A11Y-3: ...so does the turn switch (a div with role=button)', click('mouse', el('div', {role: 'button'})) === false);
        ok('VIS-A11Y-3: ...and a checkbox ticked with the mouse, which Space toggled again', click('mouse', el('input', {type: 'checkbox'})) === false);
        ok('VIS-A11Y-3: ...a button pressed with Space / Enter keeps focus for the keyboard user', click('key', el('button')) === true && click('key', el('div', {role: 'button'})) === true);
        ok('VIS-A11Y-3: ...a text field or a plain label is left alone', click('mouse', el('input', {type: 'text'})) === true && click('mouse', el('label')) === true);
    } catch (e) { fails++; console.log('FAIL VIS-A11Y-3 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-OVERLAYS-14: toggling the site bar, graph or Live Stats redraws them from the last reading ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const sent = [];
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => ({style: {}})}, config: {eval_bar: true, eval_history: false, live_stats: false},
            last_eval: {fen: 'F1'}, turn: 'w', eval_history: [0.6], premove_tracker: {startFen: 'S', moves: ['e4']}, board4pc: null,
            is_one_pass: () => false, set_eval_bar_fill() {}, record_eval_history() {},
            live_stats: () => ({n: 1}), game_phases: () => ['opening'],
            request_draw_eval_bar: (d) => sent.push({draw: d}), request_clear_eval_bar: () => sent.push('clear')});
        vm.runInContext(['EVAL_MIN_DEPTH', 'eval_bar_fen', 'held_eval_line', 'eval_overlay_last', 'send_eval_overlay', 'redraw_eval_overlay',
            'update_eval_bar', 'draw_eval_bar_unevaluated'].map(n => declSrc(psrc, n)).join('\n'), c);
        c.update_eval_bar({score: 150, depth: 20});
        ok('VIS-OVERLAYS-14: an engine line draws the bar as before', sent.length === 1 && sent[0].draw.text === '1.5' && sent[0].draw.bar === true && sent[0].draw.history === null, sent);
        sent.length = 0;
        c.config.eval_history = true; c.redraw_eval_overlay();   // the search has ended: no engine line follows
        const d = sent[1]?.draw;
        ok('VIS-OVERLAYS-14: switching the graph on clears, then redraws the last reading with the graph', sent[0] === 'clear' && d && d.text === '1.5'
           && d.frac === sent[1].draw.frac && d.bar === true && d.history === c.eval_history && Array.isArray(d.phases), sent);
        sent.length = 0;
        c.config.eval_bar = false; c.redraw_eval_overlay();
        ok('VIS-OVERLAYS-14: switching the bar off keeps the graph on the board (it used to wipe both)', sent[0] === 'clear' && sent[1]?.draw.bar === false && sent[1]?.draw.history === c.eval_history, sent);
        sent.length = 0;
        c.config.eval_history = false; c.config.live_stats = true; c.redraw_eval_overlay();
        ok('VIS-OVERLAYS-14: Live Stats alone redraws with its stats', sent[1]?.draw.stats?.n === 1 && sent[1]?.draw.history === null, sent);
        sent.length = 0;
        c.config.live_stats = false; c.redraw_eval_overlay();
        ok('VIS-OVERLAYS-14: all three off only clears', sent.length === 1 && sent[0] === 'clear', sent);
        sent.length = 0;
        c.config.eval_history = true; c.draw_eval_bar_unevaluated(); sent.length = 0; c.redraw_eval_overlay();
        ok('VIS-OVERLAYS-14: an unevaluated position redraws with no number and no phase bands, as it was drawn', sent[1]?.draw.text === '' && sent[1]?.draw.phases === null, sent);
        sent.length = 0;
        vm.runInContext('board4pc = {}', c); c.redraw_eval_overlay();
        ok('VIS-OVERLAYS-14: a 4PC game gets no 8x8 overlay back', sent.length === 1 && sent[0] === 'clear', sent);
        // both toggle paths (the panel's switches and a change made in Settings) use the redraw, for all three keys
        const both = (psrc.match(/if \(key === 'eval_bar' \|\| key === 'eval_history' \|\| key === 'live_stats'\) redraw_eval_overlay\(\);/g) || []).length;
        ok('VIS-OVERLAYS-14: the panel switches and the settings path both redraw', both === 2, both);
    } catch (e) { fails++; console.log('FAIL VIS-OVERLAYS-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-17: the Panel Opacity slider shows its value, like every other slider ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    try {
        const sent = [];
        const c = vm.createContext({send_panel_style: (s) => sent.push(s)});
        vm.runInContext(declSrc(psrc, 'wire_opacity_slider'), c);
        const ls = {};
        const op = {value: '', addEventListener: (t, f) => { (ls[t] = ls[t] || []).push(f); }};
        const label = {textContent: '100'};
        c.wire_opacity_slider(op, label, 60);
        ok('POPUP1-VIS-17: the stored opacity is shown on open', op.value === '60' && label.textContent === '60', [op.value, label.textContent]);
        op.value = '85'; (ls.input || []).forEach(f => f());
        ok('POPUP1-VIS-17: ...and follows the drag without saving', label.textContent === '85' && sent.length === 0, [label.textContent, sent]);
        (ls.change || []).forEach(f => f());
        ok('POPUP1-VIS-17: ...the release saves it once', sent.length === 1 && sent[0].opacity === 85, sent);
        const row = (html.match(/<div class="qs-row" id="qs_opacity_row">[\s\S]*?<\/div>/) || [''])[0];
        ok('POPUP1-VIS-17: the label has a value span outside its data-i18n text (apply() would wipe it)',
           /<span data-i18n="panel\.opacity">[^<]*<\/span> \(<span id="qs_opacity_val">/.test(row), row);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-17 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-RARE-5: the "Restored the position" line, written before the locale loads, follows it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    try {
        const msg = {textContent: ''};
        const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
        const c = vm.createContext({navigator: {platform: 'MacIntel'}, JSON,
            PANEL_ROOT: {getElementById: (id) => id === 'setup_fen_msg' ? msg : null, querySelectorAll: () => []},
            MephistoConfig: {get: () => JSON.stringify({fen, view: 'white'})}, SETUP_STASH_KEY: 'k', is_legal_position: () => true,
            show_setup_fen() {}, update_snap_follow_button() {}, update_turn_badge() {}, board: {orientation() {}, position() {}},
            sync_elo_slider() {}, annotate_hotkey_labels() {}, repaint_turn_switch() {}, paint_idle_detection() {}, show_maia2_oppo_source() {},
            update_best_move_suffix() {}, update_evaluation() {}, last_eval_string: null});
        c.self = c;
        vm.runInContext(isrc, c);
        c.i18n = (k, d, v) => c.MephistoI18n.t(k, d, v);
        vm.runInContext(['setup_fen_msg_builder', 'setup_fen_msg', 'repaint_setup_fen_msg', 'apply_language'].map(n => declSrc(psrc, n)).join('\n')
            // the held position arrives as the in-page carry (POPUP2: one carry per tab, no global stash)
            + '\nvar setup_fen = null, snap_crop = null, setup_view = null, snap_flipped = false, turn = "w", IS_CONTENT_SCRIPT = true;\n'
            + `var setup_carry = {fen: '${fen}', view: 'white'};\n` + declSrc(psrc, 'restore_setup_state'), c);
        c.restore_setup_state();
        ok('POPUP1-RARE-5: on open (no table yet) the restore line is the English default', msg.textContent === en['panel.fen.restored'], msg.textContent);
        c.MephistoI18n.setFallback(en); c.MephistoI18n.setStrings('de', de);
        c.apply_language();
        ok('POPUP1-RARE-5: ...and turns German when the table lands', msg.textContent === de['panel.fen.restored'] && de['panel.fen.restored'] !== en['panel.fen.restored'], msg.textContent);
        c.setup_fen_msg('Not a valid FEN'); c.apply_language();
        ok('POPUP1-RARE-5: a plain message written later is left as it is', msg.textContent === 'Not a valid FEN', msg.textContent);
    } catch (e) { fails++; console.log('FAIL POPUP1-RARE-5 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-16: a failed variant Detect says so, and the button always comes back ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const LANGS = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'zh'];
    const loc = Object.fromEntries(LANGS.map(l => [l, JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'))]));
    try {
        const mk = (answer, tabs) => {
            const st = {reason: null, applied: null, timers: []};
            const c = vm.createContext({IS_CONTENT_SCRIPT: false, MY_TAB_ID: null, Date,
                chrome: {runtime: {}, tabs: {query: (q, f) => f(tabs), sendMessage: (id, m, f) => f(answer)}},
                setTimeout: (f) => st.timers.push(f), set_idle_reason: (t) => { st.reason = t; }, apply_detected_variant: (v) => { st.applied = v; },
                i18n: (k, d) => loc.de[k] || d});
            vm.runInContext('var idle_hold_until = 0;\n' + ['request_detect_variant', 'detect_variant_clicked'].map(n => declSrc(psrc, n)).join('\n'), c);
            const btn = {disabled: false, textContent: '↻'};
            c.detect_variant_clicked(btn);
            return {c, st, btn};
        };
        {
            const {c, st, btn} = mk({variant: null, href: 'https://lichess.org/'}, [{id: 7}]);
            ok('POPUP1-VIS-16: no variant found: the status line says so, translated', st.reason === loc.de['panel.msg.variant_not_detected'] && !btn.disabled, [st.reason, btn.disabled]);
            ok('POPUP1-VIS-16: ...held, so the next engine frame does not wipe it at once', vm.runInContext('idle_hold_until', c) > Date.now() + 5000);
            st.timers.forEach(f => f());
            ok('POPUP1-VIS-16: ...and the button glyph comes back', btn.textContent === '↻', btn.textContent);
        }
        {
            const {st, btn} = mk({variant: 'atomic', href: 'https://lichess.org/x'}, [{id: 7}]);
            ok('POPUP1-VIS-16: a found variant is applied with no notice', st.applied === 'atomic' && st.reason === null && !btn.disabled, st);
        }
        {
            const {st, btn} = mk(null, []);
            ok('POPUP1-VIS-16: no active tab to ask: the button is enabled again (it stayed disabled)', !btn.disabled && st.reason === loc.de['panel.msg.variant_not_detected'], [btn.disabled, st.reason]);
        }
        const missing = LANGS.filter(l => !loc[l]['panel.msg.variant_not_detected'] || (l !== 'en' && loc[l]['panel.msg.variant_not_detected'] === loc.en['panel.msg.variant_not_detected']));
        ok('POPUP1-VIS-16: the notice is translated in all 14 locales', missing.length === 0, missing);
        ok('POPUP1-VIS-16: a waiting Detect button looks disabled', /#quick-settings #qs_variant_detect:disabled,[\s\S]*?\{\s*opacity:\s*\.55/.test(css));
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-16 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-4: the open tab survives a panel rebuild (Elo, Variant, Maia opponent) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const a = pj.indexOf('    // Tab strip:'), wiring = a < 0 ? '' : pj.slice(a, pj.indexOf('    // MORE folds', a));
        const store = {};
        // one panel build: the markup opens on Play; returns the tabs, the panels and the saves
        const build = () => {
            const tab = (panel, sel) => ({dataset: {panel}, attrs: {'aria-selected': String(sel)}, ev: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { this.ev[t] = f; }});
            const cls = (on) => ({s: new Set(on ? ['qs-on'] : []), toggle(c, v) { v ? this.s.add(c) : this.s.delete(c); }});
            const tabs = [tab('qsp_play', true), tab('qsp_engine', false)];
            const panels = {qsp_play: {classList: cls(true)}, qsp_engine: {classList: cls(false)}};
            const c = vm.createContext({PANEL_ROOT: {querySelectorAll: () => tabs, getElementById: (i) => panels[i]},
                MephistoConfig: {get: (k) => store[k]}, save: (k, v) => { store[k] = JSON.stringify(v); }, JSON});
            vm.runInContext('(function () {' + wiring + '})()', c);
            const open = () => tabs.filter(t => t.attrs['aria-selected'] === 'true').map(t => t.dataset.panel).join()
                + '|' + Object.keys(panels).filter(k => panels[k].classList.s.has('qs-on')).join();
            return {tabs, open};
        };
        const first = build();
        ok('POPUP1-VIS-4: nothing saved: the panel opens on Play', first.open() === 'qsp_play|qsp_play', first.open());
        first.tabs[1].ev.click();
        ok('POPUP1-VIS-4: a click on Engine shows it and saves panel_tab', first.open() === 'qsp_engine|qsp_engine' && store.panel_tab === '"qsp_engine"', [first.open(), store]);
        const again = build();   // panel_reload after an Elo change
        ok('POPUP1-VIS-4: the rebuilt panel opens on Engine, where the control was', again.open() === 'qsp_engine|qsp_engine', again.open());
        store.panel_tab = 'garbage{';
        ok('POPUP1-VIS-4: an unreadable value keeps the markup\'s Play', build().open() === 'qsp_play|qsp_play');
        store.panel_tab = '"qsp_gone"';
        ok('POPUP1-VIS-4: a tab that no longer exists keeps Play', build().open() === 'qsp_play|qsp_play');
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-4 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-RARE-4: arrow keys on the Elo slider or the Engine/Variant select rebuild the panel once, not per step ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        let timers = [], now = 0;
        const c = vm.createContext({
            setTimeout: (f, ms) => { const t = {f, at: now + ms, live: true}; timers.push(t); return t; },
            clearTimeout: (t) => { if (t) t.live = false; }});
        vm.runInContext(['SETTLE_KEY_MS', 'on_settled_change'].map(n => declSrc(pj, n)).join('\n'), c);
        const wait = (ms) => { now += ms; for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.f(); } };
        const mk = () => {
            const ev = {}, el = {addEventListener: (t, f) => { (ev[t] = ev[t] || []).push(f); }};
            const fire = (t, e = {}) => (ev[t] || []).forEach(f => f(e));
            let applied = 0;
            c.on_settled_change(el, () => applied++);
            return {fire, n: () => applied};
        };
        timers = []; now = 0;
        {
            const {fire, n} = mk();
            fire('pointerdown'); fire('change');
            ok('RARE-4: a mouse release applies at once (as before)', n() === 1, n());
        }
        {
            const {fire, n} = mk();
            fire('keydown', {key: 'ArrowRight'}); fire('change'); wait(300);
            fire('keydown', {key: 'ArrowRight'}); fire('change'); wait(300);
            ok('RARE-4: two arrow steps in a row: no rebuild while the keys move', n() === 0, n());
            wait(1000);
            ok('RARE-4: ...one rebuild once the keys rest', n() === 1, n());
            wait(5000);
            ok('RARE-4: ...and only one', n() === 1, n());
        }
        {
            const {fire, n} = mk();
            fire('keydown', {key: 'ArrowDown'}); fire('change'); fire('blur');
            ok('RARE-4: leaving the control applies a pending step at once', n() === 1, n());
            wait(5000);
            ok('RARE-4: ...and the timer does not apply it again', n() === 1, n());
        }
        {
            const {fire, n} = mk();
            fire('keydown', {key: 'ArrowDown'}); fire('change'); fire('keydown', {key: 'Enter'});
            ok('RARE-4: Enter applies a pending step at once', n() === 1, n());
            fire('keydown', {key: 'Enter'}); fire('change');
            ok('RARE-4: a pick committed with Enter (an open select list) applies at once', n() === 2, n());
        }
        {
            const {fire, n} = mk();
            fire('change');
            ok('RARE-4: a change made in code (the 4PC engine switch) applies at once', n() === 1, n());
        }
        const elo = pj.slice(pj.indexOf("const eloSlider = PANEL_ROOT.getElementById('qs_elo');"), pj.indexOf('// Memory is the last value slider'));
        ok('RARE-4: the Elo slider saves each step and settles its reload', /addEventListener\('change', \(\) => save\('elo'/.test(elo) && /on_settled_change\(eloSlider, panel_reload\)/.test(elo) && !/panel_reload\(\); \}\);/.test(elo), elo);
        const sel = pj.slice(pj.indexOf("['qs_engine', 'engine', v => v],"), pj.indexOf('// One Maia entry, one rating'));
        ok('RARE-4: the Engine and Variant selects apply through the same settle', /on_settled_change\(elem, \(\) => \{/.test(sel) && !/elem\.addEventListener\('change'/.test(sel));
    } catch (e) { fails++; console.log('FAIL RARE-4 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-3: a slider moved in code (a Settings-page change) repaints its green fill ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const range = (id, min, max, value) => { const props = {}; return {id, min: String(min), max: String(max), value: String(value),
            style: {setProperty: (k, v) => { props[k] = v; }}, props}; };
        const els = {qs_elo: range('qs_elo', 0, 1, 0), qs_maia3_elo: range('qs_maia3_elo', 600, 2600, 1500), qs_maia3_val: {textContent: ''}};
        const c = vm.createContext({PANEL_ROOT: {getElementById: (i) => els[i] || null}, FULL_STRENGTH_ELO: 3200,
            elo_stops: () => [0, 1320, 1500, 2000, 2500, 3190, 3200], paint_elo_slider: () => {}, String, Number, Math, Infinity,
            config: {engine: 'stockfish', elo: 2000, maia3_elo: 2100}, remote_elo_refused: false});
        vm.runInContext(['paint_range', 'sync_elo_slider'].map(n => declSrc(pj, n)).join('\n'), c);
        c.sync_elo_slider();
        ok('POPUP1-VIS-3: an Elo set on the settings page moves the fill with the thumb (stop 3 of 6 = 50%)',
            els.qs_elo.value === '3' && els.qs_elo.props['--fill'] === '50%', [els.qs_elo.value, els.qs_elo.props]);
        const a = pj.indexOf("if (key === 'maia3_elo') {"), b = pj.indexOf("if (config.engine === 'maia3' || config.engine === 'maia2')", a);
        const branch = pj.slice(pj.indexOf("const sl = PANEL_ROOT.getElementById('qs_maia3_elo')", a), b);
        vm.runInContext(branch, c);
        ok('POPUP1-VIS-3: a Play-like rating set on the settings page moves the fill with the thumb (2100 of 600-2600 = 75%)',
            els.qs_maia3_elo.value === '2100' && els.qs_maia3_elo.props['--fill'] === '75%', [els.qs_maia3_elo.value, els.qs_maia3_elo.props]);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-3 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-5: a reopened in-page panel shows the loaded engine and net, not "-" ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        let row;
        const fresh = () => { row = {textContent: '-', title: ''}; };   // the markup a reopen rebuilds
        const sel = {options: [{value: 'remote', textContent: 'Remote Engine'}]};
        const c = vm.createContext({console: {log() {}, warn() {}}, Promise, JSON,
            PANEL_ROOT: {getElementById: (id) => id === 'qs_engine_id' ? row : id === 'qs_engine' ? sel : null}});
        vm.runInContext(`var config = {engine: 'remote', variant: 'chess', memory: 64, threads: 1, elo: 0, premove: false, maia_level: '1500', rodent_personality: '---'};
            var engine, engine_ready = false, last_init_engine = null, last_init_variant = null, last_init_maia = null, last_init_fp = null;
            var one_pass_owed = 0, pending_engine_options = {}, search_active = false, remote_multipv_set = null, engine_net_seen = '';
            var WASM_ENGINES = [], offscreen_engine = {};
            var is_remote = () => true, effective_multipv = () => 1, remote_engine_options = () => ({}),
                request_remote_configure = () => Promise.resolve({}), note_remote_elo = () => {}, on_remote_error = () => {};
            ${['engine_label', 'update_engine_id', 'initialize_engine'].map(n => declSrc(pj, n)).join('\n')}`, c);
        fresh();
        await vm.runInContext('initialize_engine(true)', c);
        vm.runInContext("engine_net_seen = 'lc0-t3.onnx'; update_engine_id();", c);   // the net line, once per load
        ok('POPUP1-VIS-5: the first open shows the engine and its net', row.textContent === 'Remote Engine - lc0-t3.onnx', row.textContent);
        fresh();
        await vm.runInContext('initialize_engine(true)', c);   // warm reopen: same fingerprint
        ok('POPUP1-VIS-5: a warm reopen fills the rebuilt row from what is known', row.textContent === 'Remote Engine - lc0-t3.onnx', row.textContent);
        fresh();
        vm.runInContext('config.elo = 1800;', c);
        await vm.runInContext('initialize_engine(true)', c);   // same engine, new fingerprint: the net stays loaded
        ok('POPUP1-VIS-5: a reload that keeps the engine fills the rebuilt row too', row.textContent === 'Remote Engine - lc0-t3.onnx', row.textContent);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-5 threw: ' + (e && e.stack || e)); }
})();
// ---- audit 3.1.343 POPUP1-VIS-13: both ends of the Elo slider say "full strength" the same way, in every language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const slider = {value: '0'}, label = {textContent: ''};
        const ends = (dict) => {
            const c = vm.createContext({PANEL_ROOT: {getElementById: id => (id === 'qs_elo' ? slider : label)}, config: {engine: 'sf'},
                elo_stops: () => [0, 1500, 3190, 3200], FULL_STRENGTH_ELO: 3200, i18n: (k, d) => (k in dict ? dict[k] : d)});
            vm.runInContext(declSrc(pj, 'paint_elo_slider'), c);
            slider.value = '0'; c.paint_elo_slider(); const left = label.textContent;
            slider.value = '3'; c.paint_elo_slider(); const right = label.textContent;
            return {left, right};
        };
        const bad = [];
        for (const f of fs.readdirSync(ROOT + '/src/i18n/locales').filter(n => n.endsWith('.json'))) {
            const dict = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'));
            const {left, right} = ends(dict);
            const tail = right.replace(/^3190\+ \/ /, '');
            if (!(typeof dict['panel.full_strength'] === 'string' && left.endsWith(tail) && tail === dict['panel.full_strength'])) bad.push([f, left, right]);
        }
        ok('POPUP1-VIS-13: in every locale the right end is translated and reads exactly like the left end\'s "full strength"', bad.length === 0, bad);
        const en = ends(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8')));
        ok('POPUP1-VIS-13: English: "Off / Full strength" and "3190+ / Full strength"', en.left === 'Off / Full strength' && en.right === '3190+ / Full strength', en);
        const fb = ends({});
        ok('POPUP1-VIS-13: the code fallbacks match too', fb.left === 'Off / Full strength' && fb.right === '3190+ / Full strength', fb);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-13 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-I18N-12 / POPUP1-VIS-6: a variant's game-over reason is translated like the verdict before it ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const body = declSrc(pj, 'variant_result');
        const codes = [...new Set([...body.matchAll(/reason: '([^']*)'/g)].map(m => m[1]))];
        const c = vm.createContext({}); vm.runInContext(declSrc(pj, 'VARIANT_REASONS') + '; this.R = VARIANT_REASONS;', c);
        ok('VIS-I18N-12: variant_result returns codes, each with an English fallback', codes.length >= 9 && codes.every(k => /^\w+$/.test(k) && typeof c.R[k] === 'string'), [codes, c.R]);
        const dir = ROOT + '/src/i18n/locales', en = JSON.parse(fs.readFileSync(dir + '/en.json', 'utf8'));
        const bad = [];
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
            const d = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'));
            for (const k of codes) {
                const v = d['panel.msg.variant_reason.' + k];
                if (typeof v !== 'string' || !v || (f !== 'en.json' && v === en['panel.msg.variant_reason.' + k])) bad.push(f + ':' + k);
            }
        }
        ok('VIS-I18N-12: every reason has a key in all 14 locales, translated outside English', bad.length === 0, bad);
        ok('VIS-I18N-12: the English keys match the fallbacks', codes.every(k => en['panel.msg.variant_reason.' + k] === c.R[k]));
        const best = declSrc(pj, 'on_engine_best_move');
        ok('VIS-I18N-12: on_engine_best_move words the reason through i18n inside the repaint builder',
            /\$\{i18n\(`panel\.msg\.variant_reason\.\$\{reason\}`, VARIANT_REASONS\[reason\]/.test(best) && !/` - \$\{reason\}`/.test(best));
    } catch (e) { fails++; console.log('FAIL VIS-I18N-12 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP2-VIS-14: the "White to play, best move is" readout is one whole sentence per side ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const pj = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), dir = ROOT + '/src/i18n/locales';
    try {
        const said = (lang, c) => {
            const d = JSON.parse(fs.readFileSync(dir + '/' + lang + '.json', 'utf8'));
            const cx = vm.createContext({i18n: (k, dflt, v) => (d[k] ?? dflt).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? v[n] : m))});
            vm.runInContext(declSrc(pj, 'color_name') + '\n' + declSrc(pj, 'to_play_best') + '\nthis.out = to_play_best(' + JSON.stringify(c) + ", 'e4');", cx);
            return cx.out;
        };
        ok('POPUP2-VIS-14: Italian reads "Tocca al Bianco", not "Tocca a Il Bianco"', said('it', 'w') === 'Tocca al Bianco, la mossa migliore è e4', said('it', 'w'));
        ok('POPUP2-VIS-14: Polish takes the genitive, "Ruch czarnych"', said('pl', 'b') === 'Ruch czarnych, najlepszy ruch to e4', said('pl', 'b'));
        ok('POPUP2-VIS-14: Portuguese has no capitalised article mid-sentence', said('pt', 'w') === 'Jogam as brancas, o melhor lance é e4', said('pt', 'w'));
        ok('POPUP2-VIS-14: English unchanged', said('en', 'w') === 'White to play, best move is e4' && said('en', 'b') === 'Black to play, best move is e4');
        const bad = [];
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
            const lang = f.slice(0, -5), w = said(lang, 'w'), b = said(lang, 'b');
            if (w === b || /\{/.test(w + b) || !w.includes('e4') || !b.includes('e4')) bad.push([lang, w, b]);
        }
        ok('POPUP2-VIS-14: every locale has both sentences, filled in and different', bad.length === 0, bad);
        ok('POPUP2-VIS-14: no readout slots a colour word into a to-play template any more',
            !/panel\.msg\.to_play_best/.test(pj) && (pj.match(/to_play_best\(side, /g) || []).length === 2, (pj.match(/to_play_best\(side, /g) || []).length);
    } catch (e) { fails++; console.log('FAIL POPUP2-VIS-14 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-8: a database-answered puzzle position puts no "0.0" on the site bar ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const sent = [], fills = [];
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => ({style: {}})}, config: {eval_bar: true, eval_history: false, live_stats: false},
            eval_history: [], premove_tracker: {startFen: 'S', moves: []}, set_eval_bar_fill: (b, f) => fills.push(f),
            live_stats: () => null, game_phases: () => null, request_draw_eval_bar: (d) => sent.push(d)});
        vm.runInContext(['eval_overlay_last', 'send_eval_overlay', 'draw_eval_bar_unevaluated'].map(n => declSrc(psrc, n)).join('\n'), c);
        c.draw_eval_bar_unevaluated();
        ok('POPUP1-VIS-8: the site bar is drawn half-filled with an empty label, not a "0.0" equality score',
           sent.length === 1 && sent[0].bar === true && sent[0].frac === 0.5 && sent[0].text === '' && fills[0] === 0.5, sent);
        // the content script prints `text ?? ''`, so the empty label is a blank number, not "undefined"
        const cs = declSrc(fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8'), 'drawEvalBar');
        ok('POPUP1-VIS-8: ...and the site bar prints the label as given', /num\.textContent = text \?\? '';/.test(cs));
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-8 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP5-RARE-2: machine calibration medians 8 full-thread searches, not 8 frames ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => ({textContent: ''})}, config: {threads: 5}, remote: false, offered: 0, search_threads_set: 5,
            update_eval_bar() {}, nps_is_trustworthy: () => true, format_nps: String, record_advice_nps() {}, update_evaluation() {},
            i18n: (k, d) => d, render_wdl() {}, render_alt_lines() {}, opp_alert_maybe_fire() {}, last_pos_eval: null, last_eval: {fen: 'F'}, turn: 'w',
            is_one_pass: () => false});
        vm.runInContext(`function is_remote() { return remote; }
            ${['CALIBRATION_SAMPLES', 'nps_samples', 'nps_sample_search', 'record_nps_sample', 'on_engine_evaluation'].map(n => declSrc(psrc, n)).join('\n')}
            function maybe_suggest_calibration() { offered++; this.median = [...nps_samples].sort((a, b) => a - b)[4]; nps_samples = null; }
            this.count = () => nps_samples ? nps_samples.length : -1;
            this.reset = () => { nps_samples = []; nps_sample_search = null; };`, c);
        // one search reports depth 12..20, the way a full-thread search on our turn does
        const search = (nps, threads) => {
            vm.runInContext(`search_threads_set = ${threads}`, c);
            const ev = {fen: 'F', lines: [null]};
            for (let d = 12; d <= 20; d++) { ev.lines[0] = {depth: d, score: 10, nps: nps + d}; c.on_engine_evaluation(ev); }
        };
        search(2e6, 5); search(2e6, 5);
        ok('POPUP5-RARE-2: two searches of 9 deep frames each are two samples, and no offer yet', c.count() === 2 && c.offered === 0, [c.count(), c.offered]);
        c.reset();
        for (let i = 0; i < 6; i++) search(8e5, 2);
        ok('POPUP5-RARE-2: a search capped at 2 of the 5 Threads (the opponent\'s turn) adds no sample', c.count() === 0, c.count());
        for (let i = 0; i < 8; i++) { search(8e5, 2); search(2e6, 5); }
        ok('POPUP5-RARE-2: alternating capped and full searches, the offer comes after 8 full ones and reads the full speed',
           c.offered === 1 && c.median >= 2e6, [c.offered, c.median]);
        // a native engine has no per-turn cap: its searches count whatever the WASM tracker holds
        c.offered = 0; c.reset(); vm.runInContext('remote = true', c);
        for (let i = 0; i < 8; i++) search(3e6, null);
        ok('POPUP5-RARE-2: a native engine\'s searches are sampled', c.offered === 1 && c.median >= 3e6, [c.offered, c.median]);
    } catch (e) { fails++; console.log('FAIL POPUP5-RARE-2 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-LIVE-8: a forced mate names the mating side and counts unsigned, never "Checkmate in -3" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), dir = ROOT + '/src/i18n/locales';
    try {
        const shown = [];
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: () => null}, config: {threads: 1}, update_eval_bar() {}, render_wdl() {}, render_alt_lines() {},
            update_evaluation: (t) => shown.push(t), opp_alert_maybe_fire() {}, last_pos_eval: null, last_eval: {fen: 'F'}, turn: 'b', dict: {},
            is_one_pass: () => false});
        vm.runInContext(`function i18n(k, d, v) { return (dict[k] ?? d).replace(/\\{(\\w+)\\}/g, (m, n) => (v && n in v ? v[n] : m)); }
            ${['mate_text', 'pawns_text', 'on_engine_evaluation'].map(n => declSrc(psrc, n)).join('\n')}`, c);
        // the WASM parser stores mate White-relative: Black to move with "score mate 3" is mate -3
        const paint = (mate) => { shown.length = 0; c.on_engine_evaluation({lines: [{depth: 20, mate}]}); return shown[0] && shown[0](); };
        ok('SHOT-LIVE-8: Black mating reads "Black mates in 3"', paint(-3) === 'Black mates in 3', paint(-3));
        ok('SHOT-LIVE-8: ...White mating reads "White mates in 2"', paint(2) === 'White mates in 2', paint(2));
        ok('SHOT-LIVE-8: ...mate 0 (the side to move is mated) reads "Checkmate!", not "mates in 0"', paint(0) === 'Checkmate!' && paint(-0) === 'Checkmate!', [paint(0), paint(-0)]);
        const bad = [];
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
            c.dict = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'));
            const w = paint(5), b = paint(-5);
            if (w === b || !w.includes('5') || !b.includes('5') || /-5|\{/.test(w + b)) bad.push([f, w, b]);
        }
        ok('SHOT-LIVE-8: every locale names the side in its own sentence, count unsigned', bad.length === 0, bad);
        c.dict = JSON.parse(fs.readFileSync(dir + '/de.json', 'utf8'));
        ok('SHOT-LIVE-8: German reads "Matt in 4 für Schwarz"', paint(-4) === 'Matt in 4 für Schwarz', paint(-4));
    } catch (e) { fails++; console.log('FAIL SHOT-LIVE-8 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 SHOT-PANEL-7 / POPUP1-RARE-3: the Score row, the alt lines and the arrow labels print one score format ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const shown = [], panel = {style: {}, innerHTML: ''};
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: (id) => id === 'alt-lines' ? panel : null}, config: {threads: 1, multiple_lines: 1, arrow_labels: true, arrow_eval_side: 'white'},
            update_eval_bar() {}, render_wdl() {}, update_evaluation: (t) => shown.push(t), opp_alert_maybe_fire() {},
            last_pos_eval: null, last_eval: {fen: 'F'}, turn: 'w', line_color: () => '#fff', san_preview: (f, pv) => pv.join(' '), esc_html: String,
            our_side: () => 'white', is_one_pass: () => false});
        vm.runInContext(`function i18n(k, d, v) { return d.replace(/\\{(\\w+)\\}/g, (m, n) => (v && n in v ? v[n] : m)); }
            ${['mate_text', 'pawns_text', 'render_alt_lines', 'on_engine_evaluation', 'arrow_eval_side_of', 'arrow_pov_sign', 'arrow_pov', 'arrow_label', 'ua_label']
                .map(n => declSrc(psrc, n)).join('\n')}`, c);
        const row = (score) => { shown.length = 0; c.on_engine_evaluation({lines: [{depth: 20, score}]}); return shown[0] && shown[0](); };
        const alt = (score) => { c.config.multiple_lines = 2; c.last_eval = {fen: 'F', lines: [{pv: ['e2e4'], score}]}; c.render_alt_lines(); c.config.multiple_lines = 1;
            return (/class="alt-eval"[^>]*>([^<]*)</.exec(panel.innerHTML) || [])[1]; };
        const want = {30: '+0.30', 100: '+1.00', '-5': '-0.05', 0: '0.00', '-250': '-2.50'};
        const bad = [];
        for (const [cp, txt] of Object.entries(want)) {
            const got = [row(+cp), alt(+cp), c.arrow_label({score: +cp}), c.ua_label({cp: +cp})];
            if (got[0] !== `Score: ${txt} at depth 20` || got.slice(1).some(g => g !== txt)) bad.push([cp, got]);
        }
        ok('SHOT-PANEL-7: the Score row prints signed pawns with two decimals ("+0.30", "+1.00"), as the alt lines and arrows do', bad.length === 0, bad);
    } catch (e) { fails++; console.log('FAIL SHOT-PANEL-7 threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 VIS-FORMATS-1 / VIS-I18N-15: the 4-player mate readout names the side and counts unsigned ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), dir = ROOT + '/src/i18n/locales';
    try {
        const c = vm.createContext({console: {log() {}, warn() {}}, Promise, Number, Math, shown: [], frame: null, dict: {}});
        vm.runInContext(`var config = {autoplay: false, compute_time: 300, multiple_lines: 1};
            var fourpc_last = '', fourpc_busy = false, fourpc_pending = null, board4pc = null;
            const PANEL_ROOT = {getElementById() { return null; }};
            function i18n(k, d, v) { return (dict[k] ?? d).replace(/\\{(\\w+)\\}/g, (m, n) => (v && n in v ? v[n] : m)); }
            function clear_idle_reason() {} function show_4pc_board() {} function set_detection_status() {} function fourpc_drain() {}
            function is_fourpc_engine() { return true; } function update_best_move() {} function update_evaluation(t) { shown.push(t); }
            function request_remote_configure() { return Promise.resolve(); } function toggle_calculating() {} function format_nps() { return ''; }
            function pawns_text(cp) { return String(cp); }
            function native_send(cmd, args, onInfo) { onInfo(frame); return new Promise(() => {}); }
            ${['FOURPC_SEAT_NAME', 'fourpc_mate_text', 'on_new_pos_4pc'].map(n => declSrc(psrc, n)).join('\n')}`, c);
        // Tetrarch's mate is from the mover's team; `turn` is the FEN4's first letter
        const paint = (seat, mode, turn, mate) => {
            c.shown.length = 0; c.frame = {mate, depth: 9}; vm.runInContext(`fourpc_last = ''; fourpc_busy = false;`, c);
            c.on_new_pos_4pc(`${seat}:${mode}:${turn}-0,0,0,0-1,1,1,1-x`);
            return c.shown[0] && c.shown[0]();
        };
        ok('VIS-FORMATS-1: Teams, the other team mating yours reads "Your team is mated in 3", not "Checkmate in -3"',
           paint('R', 'teams', 'B', 3) === 'Your team is mated in 3', paint('R', 'teams', 'B', 3));
        ok('VIS-FORMATS-1: ...your team mating reads "Your team mates in 2"', paint('R', 'teams', 'Y', 2) === 'Your team mates in 2', paint('R', 'teams', 'Y', 2));
        ok('VIS-FORMATS-1: ...FFA names the side to move: "Blue is mated in 4"', paint('R', 'ffa', 'B', -4) === 'Blue is mated in 4', paint('R', 'ffa', 'B', -4));
        ok('VIS-FORMATS-1: ...an unread seat names the side to move: "Yellow mates in 5"', paint('?', 'teams', 'Y', 5) === 'Yellow mates in 5', paint('?', 'teams', 'Y', 5));
        const bad = [];
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
            c.dict = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'));
            const t = [paint('R', 'teams', 'Y', 5), paint('R', 'teams', 'B', 5), paint('R', 'ffa', 'G', 5), paint('R', 'ffa', 'G', -5)];
            if (new Set(t).size !== 4 || t.some(x => !x.includes('5') || /-5|\{/.test(x)) || !t[2].includes('Green')) bad.push([f, t]);
        }
        ok('VIS-FORMATS-1: every locale has four distinct sentences, count unsigned, seat named', bad.length === 0, bad);
    } catch (e) { fails++; console.log('FAIL VIS-FORMATS-1 threw: ' + (e && e.stack || e)); }
}
// ---- review of SHOT-PANEL-7: the copied analysis prints scores as the panel does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const c = vm.createContext({console: {log() {}, warn() {}}, Math, Number});
        vm.runInContext(`var config = {engine: 'e', move_notation: 'uci', variant: 'chess'};
            var last_eval = {fen: 'F', activeLines: 3, lines: [{move: 'e2e4', score: 30, depth: 20}, {move: 'd2d4', score: -5}, {move: 'c2c4', score: 0}]};
            function tablebase_label() { return ''; } function notate(f, m) { return m; }
            ${['pawns_text', 'pv_moves', 'pv_text', 'analysis_text'].map(n => declSrc(psrc, n)).join('\n')}`, c);
        const at = vm.runInContext('analysis_text()', c);
        ok('SHOT-PANEL-7: the copied analysis signs its scores like the panel: "+0.30", "-0.05", "0.00"',
           at === 'FEN: F\nEngine: e\nScore: +0.30 at depth 20\n1. e2e4 (+0.30)\n2. d2d4 (-0.05)\n3. c2c4 (0.00)', at);
    } catch (e) { fails++; console.log('FAIL SHOT-PANEL-7 analysis_text threw: ' + (e && e.stack || e)); }
}
// ---- audit 3.1.343 POPUP1-VIS-9 / POPUP1-VIS-10: a one-pass net reads as an expected score, with no "depth 1" ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8'), dir = ROOT + '/src/i18n/locales';
    try {
        const shown = [], fills = [];
        const c = vm.createContext({
            PANEL_ROOT: {getElementById: (id) => id === 'eval-bar-white' ? {style: {}} : null}, config: {threads: 1}, render_wdl() {}, render_alt_lines() {},
            update_evaluation: (t) => shown.push(t), opp_alert_maybe_fire() {}, last_pos_eval: null, last_eval: {fen: 'F'}, turn: 'w', Math,
            set_eval_bar_fill: (bar, frac) => fills.push(frac), record_eval_history() {}, one: true});
        vm.runInContext(`function i18n(k, d, v) { return d.replace(/\\{(\\w+)\\}/g, (m, n) => (v && n in v ? v[n] : m)); }
            function is_one_pass() { return one; }
            var eval_bar_fen = null, held_eval_line = null, eval_overlay_last = null; function send_eval_overlay() {}
            ${['EVAL_MIN_DEPTH', 'mate_text', 'pawns_text', 'one_pass_expected', 'one_pass_pct', 'update_eval_bar', 'on_engine_evaluation'].map(n => declSrc(psrc, n)).join('\n')}`, c);
        const paint = (score, depth, onePass) => {
            shown.length = 0; fills.length = 0; c.one = onePass;
            c.on_engine_evaluation({lines: [{depth, score}]});
            const o = vm.runInContext('eval_overlay_last', c);
            return {row: shown[0] && shown[0](), bar: o.text, white: o.winningWhite, frac: fills[0]};
        };
        // Maia-2 at the start position: 224 cp is the net's 78% expected score for White, not "+2.24"
        const m = paint(224, 1, true);
        ok('POPUP1-VIS-9: a one-pass net\'s 224 cp reads "Expected score for White: 78%", not "Score: +2.24"', m.row === 'Expected score for White: 78%', m.row);
        ok('POPUP1-VIS-10: ...with no "at depth 1"', !/depth/i.test(m.row), m.row);
        ok('POPUP1-VIS-9: ...the bar fills to the expected score (78%), not the lichess curve\'s 70%, and says "78%"',
           Math.abs(m.frac - 0.784) < 0.002 && m.bar === '78%' && m.white === true, m);
        const b = paint(-224, 1, true);
        ok('POPUP1-VIS-9: ...Black ahead: the row reads 22% for White, the bar 78% on Black\'s end', b.row === 'Expected score for White: 22%' && b.bar === '78%' && b.white === false, b);
        const top = paint(1600, 1, true), bottom = paint(-1600, 1, true);
        ok('POPUP1-VIS-9: ...a clamped 0.9999 win says "99%" in the row and on the bar, never a "100%" that overflows the 28px bar',
           top.row === 'Expected score for White: 99%' && top.bar === '99%' && bottom.row === 'Expected score for White: 1%' && bottom.bar === '99%', [top, bottom]);
        const s = paint(224, 20, false);
        ok('POPUP1-VIS-9: ...a searching engine still reads "Score: +2.24 at depth 20" and "2.2" on the bar',
           s.row === 'Score: +2.24 at depth 20' && s.bar === '2.2' && Math.abs(s.frac - 0.695) < 0.002, s);
        const en = JSON.parse(fs.readFileSync(dir + '/en.json', 'utf8'))['panel.msg.expected_score'];
        const bad = fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))['panel.msg.expected_score']])
            .filter(([f, t]) => typeof t !== 'string' || !t.includes('{pct}') || (f !== 'en.json' && t === en));
        ok('POPUP1-VIS-9: every locale translates the expected-score row and keeps {pct}', bad.length === 0, bad);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-9 threw: ' + (e && e.stack || e)); }
}
// ---- review of POPUP1-VIS-9: the copied analysis reads a one-pass net as the panel does ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const psrc = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    try {
        const c = vm.createContext({console: {log() {}, warn() {}}, Math, Number});
        vm.runInContext(`var config = {engine: 'maia2', move_notation: 'uci', variant: 'chess'};
            var last_eval = {fen: 'F', activeLines: 2, lines: [{move: 'e2e4', score: 224, depth: 1, maiaprob: 4123}, {move: 'd2d4', score: 224, depth: 1, maiaprob: 2950}]};
            function tablebase_label() { return ''; } function notate(f, m) { return m; }
            ${['pawns_text', 'one_pass_expected', 'one_pass_pct', 'pv_moves', 'pv_text', 'analysis_text'].map(n => declSrc(psrc, n)).join('\n')}`, c);
        const at = vm.runInContext('analysis_text()', c);
        ok('POPUP1-VIS-9 review: a one-pass net copies as "Expected score for White: 78%" with move probabilities, no pawns or "depth 1"',
           at === 'FEN: F\nEngine: maia2\nExpected score for White: 78%\n1. e2e4 (41.2%)\n2. d2d4 (29.5%)', at);
    } catch (e) { fails++; console.log('FAIL POPUP1-VIS-9 review analysis_text threw: ' + (e && e.stack || e)); }
}
// ---- SHOT-PANEL-6 / VIS-CSS-23 / VIS-FORMATS-5 / POPUP1-VIS-7 / POPUP1-RARE-2: a won position never reads "Black -0.0%" ----
{
    const {ok, make, run} = G1;
    const el = {textContent: '', style: {display: ''}};
    const c = make(['render_wdl'], `var orient = 'white'; var board = {orientation: () => orient}; var PANEL_ROOT = {getElementById: () => el};`, {el});
    const rows = [[999, 1, 0], [997, 3, 0], [998, 2, 0], [1000, 0, 0]].map(w => { run(c, `render_wdl({wdl: ${JSON.stringify(w)}})`); return el.textContent; });
    ok('SHOT-PANEL-6: wdl 999/1/0 and 997/3/0 read "Black 0.0%", never "-0.0%"',
       rows[0] === 'White 99.9% | Draw 0.1% | Black 0.0%' && rows[1] === 'White 99.7% | Draw 0.3% | Black 0.0%' && rows.every(r => !r.includes('-')), rows);
    run(c, `orient = 'black'; render_wdl({wdl: [999, 1, 0]})`);
    ok('SHOT-PANEL-6: ...also as the first item with the board flipped', el.textContent === 'Black 0.0% | Draw 0.1% | White 99.9%', el.textContent);
}

// Audit 3.1.343 POPUP2-VIS-4: Out of book (or an unavailable explorer) is one line, so it grows the panel
// by one row, not the 132px book block that stood ~105px empty for the rest of every game. Runs the REAL
// render_explorer and apply_explorer.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const run = (state) => {
        const panel = {style: {}, innerHTML: ''}, cls = new Set(), sent = [];
        const c = vm.createContext(Object.assign({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true},
            explorer_data: null, explorer_error: null, explorer_error_kind: null, explorer_out_of_book: false, explorer_wanted: null, draw_book_moves: () => {},
            panel_body: () => ({classList: {toggle: (k, on) => { if (on) cls.add(k); else cls.delete(k); }}}),
            MephistoContent: {setPanelBook: (m) => sent.push(m)},
        }, state));
        c.self = c;
        vm.runInContext(esc + ['group_digits', 'explorer_note', 'apply_explorer', 'render_explorer'].map(n => declSrc(s, n)).join('\n') + '\nrender_explorer();', c);
        return {cls: [...cls].sort().join(' '), sent: sent[sent.length - 1]};
    };
    const book = run({explorer_data: {fen: 'f', moves: [{san: 'e4', white: 5, draws: 3, black: 2}]}});
    ok('POPUP2-VIS-4 (3.1.343): book moves still grow the full book block', book.cls === 'mephisto-book' && book.sent === 'book', book);
    const oob = run({explorer_out_of_book: true});
    ok('POPUP2-VIS-4 (3.1.343): Out of book grows one row, not the book block', oob.cls === 'mephisto-book-note' && oob.sent === 'note', oob);
    const err = run({explorer_error: 'HTTP 500'});
    ok('POPUP2-VIS-4 (3.1.343): an unavailable explorer grows one row too', err.cls === 'mephisto-book-note' && err.sent === 'note', err);
    const off = run({config: {explorer: false}, explorer_out_of_book: true});
    ok('POPUP2-VIS-4 (3.1.343): Explorer off grows nothing', off.cls === '' && off.sent === false, off);
}

// Audit 3.1.343 VIS-I18N-7 / POPUP2-VIS-2: the explorer's status line is translated and never the
// background's raw English error, and its game counts are grouped like the NPS readout, not by the
// browser locale. Runs the REAL group_digits, explorer_note and render_explorer under a key-echo i18n.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const run = (state) => {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext(Object.assign({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true}, explorer_data: null, explorer_error: null, explorer_error_kind: null,
            explorer_out_of_book: false, explorer_wanted: null, draw_book_moves: () => {}, apply_explorer: () => {},
            // the key, and the vars it was given: a missing i18n() call shows up as bare English
            i18n: (k, d, v) => `[${k}${v ? ' ' + Object.values(v).join(',') : ''}]`,
        }, state));
        try {
            vm.runInContext(esc + ['group_digits', 'explorer_note', 'render_explorer'].map(n => declSrc(s, n)).join('\n') + '\nrender_explorer();', c);
        } catch (e) { return 'threw ' + e.message; }
        return panel.innerHTML.replace(/<[^>]+>/g, '');
    };
    const oob = run({explorer_out_of_book: true});
    ok('VIS-I18N-7 (3.1.343): Out of book is a translated key', oob === '[panel.explorer_out_of_book]', oob);
    const tok = run({explorer_error: 'Lichess needs an API token for the opening explorer - Settings > Beyond the engine > Lichess API token', explorer_error_kind: 'token'});
    ok('POPUP2-VIS-2 (3.1.343): a 401 says it needs a token, translated, without the English hint', tok === '[panel.explorer_needs_token]', tok);
    const why = (kind, err) => run({explorer_error: err, explorer_error_kind: kind});
    const tmo = why('timeout', 'AbortError: signal is aborted without reason'), off = why('offline', 'TypeError: Failed to fetch'),
        rate = why('rate', 'lichess cooling down'), http = why('http', 'HTTP 500'), other = why(null, 'no response');
    ok('POPUP2-VIS-2 (3.1.343): timeout, offline and rate limit show a translated reason, never the exception text',
       tmo === '[panel.explorer_unavailable_why [panel.explorer_why_timeout]]' && off === '[panel.explorer_unavailable_why [panel.explorer_why_offline]]'
       && rate === '[panel.explorer_unavailable_why [panel.explorer_why_rate]]', [tmo, off, rate]);
    ok('POPUP2-VIS-2 (3.1.343): an HTTP status keeps its code; an unclassified error shows no English detail',
       http === '[panel.explorer_unavailable_why HTTP 500]' && other === '[panel.explorer_unavailable]', [http, other]);
    const rows = run({explorer_data: {fen: 'f', moves: [{san: 'e4', white: 1234567, draws: 0, black: 0}, {san: 'd4', white: 999, draws: 1, black: 0}]}});
    ok('VIS-I18N-7 (3.1.343): game counts are grouped like the NPS readout (1\'234\'567), not by the browser locale',
       rows.includes("(1'234'567)") && rows.includes("(1'000)") && !/toLocaleString/.test(declSrc(s, 'render_explorer')), rows);
    const keys = ['panel.explorer_out_of_book', 'panel.explorer_unavailable', 'panel.explorer_unavailable_why', 'panel.explorer_why_rate',
        'panel.explorer_why_timeout', 'panel.explorer_why_offline', 'panel.explorer_needs_token'];
    const dir = ROOT + '/src/i18n/locales/';
    const gaps = fs.readdirSync(dir).filter(f => f.endsWith('.json')).flatMap(f => {
        const d = JSON.parse(fs.readFileSync(dir + f, 'utf8')), en = JSON.parse(fs.readFileSync(dir + 'en.json', 'utf8'));
        return keys.filter(k => !d[k] || (f !== 'en.json' && d[k] === en[k]) || (k.endsWith('_why') && !d[k].includes('{reason}'))).map(k => f + ' ' + k);
    });
    ok('VIS-I18N-7 (3.1.343): the explorer status keys are in all 14 locales, translated', gaps.length === 0 && fs.readdirSync(dir).filter(f => f.endsWith('.json')).length === 14, gaps);
}

// Audit 3.1.343 POPUP2-VIS-1: a long opening name or status in the nowrap 368px book box is cut with an
// ellipsis (not a hidden horizontal scroller whose classic scrollbar clipped the 5th move), the full text
// is in a title, and the token line opens Settings. Runs the REAL render_explorer; reads popup.css.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const run = (state) => {
        const panel = {style: {}, innerHTML: '', onclick: 'stale'}, sent = [];
        const c = vm.createContext(Object.assign({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true}, explorer_data: null, explorer_error: null, explorer_error_kind: null,
            explorer_out_of_book: false, explorer_wanted: null, draw_book_moves: () => {}, apply_explorer: () => {},
            chrome: {runtime: {sendMessage: (m) => sent.push(m)}},
        }, state));
        try {
            vm.runInContext(esc + ['group_digits', 'explorer_note', 'render_explorer'].map(n => declSrc(s, n)).join('\n') + '\nrender_explorer();', c);
        } catch (e) { return {html: 'threw ' + e.message, sent}; }
        return {html: panel.innerHTML, click: panel.onclick, sent};
    };
    const rule = (sel) => (css.match(new RegExp('(?:^|\\n)' + sel.replace(/[.#]/g, '\\$&') + '\\s*\\{([^}]*)\\}')) || [])[1] || '';   // the rule whose selector list is exactly sel
    ok('POPUP2-VIS-1 (3.1.343): #book-lines hides x overflow, and its rows end in an ellipsis',
       /overflow-x:\s*hidden/.test(rule('#book-lines')) && /text-overflow:\s*ellipsis/.test(rule('#book-lines .bk-opening, #book-lines .bk-line'))
       && /overflow:\s*hidden/.test(rule('#book-lines .bk-opening, #book-lines .bk-line')), [rule('#book-lines'), rule('#book-lines .bk-opening, #book-lines .bk-line')]);
    const long = run({explorer_data: {fen: 'f', opening: {eco: 'B90', name: 'Sicilian Defense: Najdorf Variation, English "Attack"'}, moves: [{san: 'e5', white: 2, draws: 1, black: 1}]}});
    ok('POPUP2-VIS-1 (3.1.343): the opening row carries its full name, escaped, as a title',
       long.html.includes('<div class="bk-opening" title="B90 Sicilian Defense: Najdorf Variation, English &quot;Attack&quot;">'), long.html);
    const tok = run({explorer_error: 'Lichess needs an API token', explorer_error_kind: 'token'});
    if (typeof tok.click === 'function') tok.click();
    ok('POPUP2-VIS-1 (3.1.343): the token line names the Settings path in its title and a click opens Settings',
       /class="bk-opening bk-note bk-link" title="Explorer needs a Lichess API token: Settings &gt; Beyond the engine &gt; Lichess API token"/.test(tok.html)
       && tok.sent.length === 1 && tok.sent[0].openOptions === true, tok);
    const oob = run({explorer_out_of_book: true});
    ok('POPUP2-VIS-1 (3.1.343): other status lines are titled and not clickable (a stale handler is cleared)',
       oob.html === '<div class="bk-opening bk-note" title="Out of book">Out of book</div>' && oob.click === null, oob);
}

// Audit 3.1.343 POPUP2-RARE-8: the unsupported-variant notes and both refused-scrape reasons go through
// i18n, with the Variant and Engine names from their own keys. Runs the REAL note_unsupported_variant,
// illegal_scrape_reason and set_detection_status under a key-echo i18n.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const el = {innerText: '', classList: {add() {}, remove() {}}};
    const c = vm.createContext({config: {variant: 'chess'}, CHESSJS_VARIANTS: ['chess'], i18n: (k, d, v) => `[${k}${v ? ' ' + Object.values(v).join(',') : ''}]`,
        PANEL_ROOT: {getElementById: (id) => id === 'qs_variant' ? {options: [{value: 'janggi', innerText: 'Janggi'}]} : el}});
    let r = {};
    try {
        vm.runInContext(['note_unsupported_variant', 'variant_label', 'show_detection', 'illegal_scrape_reason', 'set_detection_status'].map(n => declSrc(s, n)).join('\n'), c);
        c.note_unsupported_variant('Grand'); r.note = el.innerText;
        r.variant = c.illegal_scrape_reason('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQ1BNR w kq - 0 1');
        r.bad = c.illegal_scrape_reason('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
        c.config.variant = 'janggi'; c.set_detection_status('x'); r.det = el.innerText;
    } catch (e) { r.threw = e.message; }
    ok('POPUP2-RARE-8 (3.1.343): the unsupported-variant line is a translated key with the name filled in', r.note === '[panel.msg.variant_unsupported Grand]', r);
    ok('POPUP2-RARE-8 (3.1.343): the refused-scrape reasons are translated, naming the Variant control and Engine tab by their keys',
       r.variant === '[panel.msg.illegal_variant [panel.variant],[panel.tab_engine]]' && r.bad === '[panel.msg.illegal_position]', r);
    ok('POPUP2-RARE-8 (3.1.343): "analysis not supported" is translated too', r.det === '[panel.msg.variant_no_analysis Janggi]', r);
    const keys = ['panel.msg.variant_unsupported', 'panel.msg.variant_no_analysis', 'panel.msg.illegal_variant', 'panel.msg.illegal_position'];
    const dir = ROOT + '/src/i18n/locales/', en = JSON.parse(fs.readFileSync(dir + 'en.json', 'utf8'));
    const gaps = fs.readdirSync(dir).filter(f => f.endsWith('.json')).flatMap(f => {
        const d = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        return keys.filter(k => !d[k] || (f !== 'en.json' && d[k] === en[k])
            || (en[k].match(/\{\w+\}/g) || []).some(p => !d[k].includes(p))).map(k => f + ' ' + k);
    });
    ok('POPUP2-RARE-8 (3.1.343): the four keys are in all 14 locales, translated, with every placeholder', gaps.length === 0, gaps);
}

// Review of POPUP2-VIS-2: the background's cooldown after a 503 says 'HTTP 503 (lichess cooling down)'; the
// panel shows the status code alone, not the English tail and not a bare "Explorer unavailable".
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const note = (err, kind) => {
        const c = vm.createContext({explorer_error: err, explorer_error_kind: kind, i18n: (k, d, v) => `[${k}${v ? ' ' + Object.values(v).join(',') : ''}]`});
        try { vm.runInContext(declSrc(s, 'explorer_note'), c); return c.explorer_note(); } catch (e) { return 'threw ' + e.message; }
    };
    const parked = note('HTTP 503 (lichess cooling down)', 'http'), plain = note('HTTP 503', 'http');
    ok('review POPUP2-VIS-2: a 503 cooldown shows HTTP 503 without the English tail',
       parked === '[panel.explorer_unavailable_why HTTP 503]' && plain === '[panel.explorer_unavailable_why HTTP 503]', [parked, plain]);
}

// Audit 3.1.343 POPUP2-VIS-5: the book rows say whose score W/D/L is (White's: a Black player read the first
// number as theirs), the move and W/D/L cells have fixed widths so the columns line up, and the box uses the
// alt lines' 13.5px type, not 17px. Runs the REAL render_explorer under a key-echo i18n; reads popup.css.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const run = (state) => {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext(Object.assign({
            PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true}, explorer_data: null, explorer_error: null, explorer_error_kind: null,
            explorer_out_of_book: false, explorer_wanted: null, draw_book_moves: () => {}, apply_explorer: () => {},
            i18n: (k) => `[${k}]`,
        }, state));
        try {
            vm.runInContext(esc + ['group_digits', 'explorer_note', 'render_explorer'].map(n => declSrc(s, n)).join('\n') + '\nrender_explorer();', c);
        } catch (e) { return 'threw ' + e.message; }
        return panel.innerHTML;
    };
    const html = run({explorer_data: {fen: 'f', opening: {eco: 'C50', name: 'Italian Game'}, moves: [{san: 'Nf3', white: 5, draws: 3, black: 2}, {san: 'O-O-O', white: 1, draws: 1, black: 1}]}});
    const head = html.indexOf('<div class="bk-head">'), name = html.indexOf('Italian Game'), first = html.indexOf('<div class="bk-line">');
    ok('POPUP2-VIS-5 (3.1.343): a translated W/D/L header sits between the opening name and the first move, over the % column',
       head > name && head < first && html.includes('<div class="bk-head"><span class="bk-san"></span> [panel.col_book]</div>'), html);
    const bare = run({explorer_data: {fen: 'f', opening: {eco: 'A00', name: 'Start'}, moves: [{san: 'e4', white: 0, draws: 0, black: 0}]}});
    ok('POPUP2-VIS-5 (3.1.343): no header without a move row under it', !bare.includes('bk-head'), bare);
    const rule = (sel) => (css.match(new RegExp('(?:^|\\n)' + sel.replace(/[.#>()+*]/g, '\\$&').replace(/ /g, '\\s*') + '\\s*\\{([^}]*)\\}')) || [])[1] || '';
    const cell = rule('#book-lines .bk-line > b, #book-lines .bk-san'), wdl = rule('#book-lines .bk-line > .bk-pct:first-of-type');
    ok('POPUP2-VIS-5 (3.1.343): the move cell (and the header spacer) and the W/D/L cell are fixed-width inline blocks',
       /display:\s*inline-block/.test(cell) && /min-width:\s*52px/.test(cell) && /display:\s*inline-block/.test(wdl) && /min-width:\s*\d+px/.test(wdl), [cell, wdl]);
    const font = (rule('#book-lines').match(/font:\s*([^;]+);/) || [])[1], alt = ((css.match(/\n#alt-lines \{\s*font:\s*([^;]+?)\s*!important;/) || [])[1]);
    ok('POPUP2-VIS-5 (3.1.343): the book box uses the alt lines\' type (13.5px/21px), not 17px', font && alt && font === alt, [font, alt]);
    ok('POPUP2-VIS-5 (3.1.343): the box fits name + 14px header + 5 moves, and the header yields when a notice shrinks it to 42px',
       /max-height:\s*140px/.test(rule('#book-lines')) && /#engine-notice:not\(\[hidden\]\) ~ #book-lines \.bk-head \{ display: none; \}/.test(css), rule('#book-lines'));
    const dir = ROOT + '/src/i18n/locales/', en = JSON.parse(fs.readFileSync(dir + 'en.json', 'utf8'));
    const gaps = fs.readdirSync(dir).filter(f => f.endsWith('.json')).flatMap(f => {
        const d = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        return (!d['panel.col_book'] || (f !== 'en.json' && d['panel.col_book'] === en['panel.col_book'])) ? [f] : [];
    });
    ok('POPUP2-VIS-5 (3.1.343): panel.col_book is in all 14 locales, translated', gaps.length === 0, gaps);
}

// Audit 3.1.343 SHOT-LIVE-19 / POPUP2-VIS-8: in the floating panel the status line is one ellipsized line in
// the title bar, so the unsupported-variant warning lost its "standard chess" half. The line now carries its
// full text as a tooltip on every write, the consequence comes first, and the engine's raw UCI id
// ("kingofthehill") is shown as the dropdown's label. Runs the REAL writers under a key-echo i18n.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const el = {innerText: '', title: '', textContent: '', dataset: {}, classList: {add() {}, remove() {}}};
    const c = vm.createContext({config: {variant: 'chess'}, CHESSJS_VARIANTS: ['chess'], i18n: (k, d, v) => `[${k}${v ? ' ' + Object.values(v).join(',') : ''}]`,
        PANEL_ROOT: {getElementById: (id) => id === 'qs_variant' ? {options: [{value: 'kingofthehill', innerText: 'King of the Hill'}, {value: 'duck', innerText: 'Duck'}]} : el}});
    const r = {};
    try {
        vm.runInContext('const IDLE_DETECTION_EN = "No Chess Game Detected";\n'
            + ['note_unsupported_variant', 'variant_label', 'show_detection', 'set_detection_status', 'paint_idle_detection'].map(n => declSrc(s, n)).join('\n'), c);
        c.note_unsupported_variant('kingofthehill'); r.note = [el.innerText, el.title];
        c.set_detection_status('Game detected on lichess.org'); r.live = [el.innerText, el.title];
        c.config.variant = 'duck'; c.set_detection_status('x'); r.duck = [el.innerText, el.title];
        el.textContent = 'No Chess Game Detected'; el.title = 'stale'; c.paint_idle_detection(); r.idle = [el.textContent, el.title];
    } catch (e) { r.threw = e.message; }
    ok('SHOT-LIVE-19 (3.1.343): the unsupported-variant note names the variant by its dropdown label and carries the full text as a tooltip',
       r.note && r.note[0] === '[panel.msg.variant_unsupported King of the Hill]' && r.note[1] === r.note[0], r);
    ok('SHOT-LIVE-19 (3.1.343): a later status replaces the tooltip too, so it never shows a stale warning',
       r.live && r.live[1] === 'Game detected on lichess.org' && r.duck && r.duck[1] === '[panel.msg.variant_no_analysis Duck]', r);
    ok('SHOT-LIVE-19 (3.1.343): the idle line drops a stale tooltip', r.idle && r.idle[1] === r.idle[0] && r.idle[0] === '[panel.no_chess_game_detected]', r);
    const dir = ROOT + '/src/i18n/locales/';
    const late = fs.readdirSync(dir).filter(f => f.endsWith('.json')).filter(f => {
        const t = JSON.parse(fs.readFileSync(dir + f, 'utf8'))['panel.msg.variant_unsupported'] || '';
        return !t.includes('{name}') || t.indexOf('{name}') < 12;
    });
    ok('SHOT-LIVE-19 (3.1.343): every locale says the analysis is standard chess before naming the variant, so the ellipsis cuts the name, not the warning',
       late.length === 0, late);
}

// Audit 3.1.343 POPUP2-VIS-7: the alt lines' evals were drawn in the arrow colours, 2.2:1 (amber on white) to
// 3.5:1, under WCAG's 4.5:1 for 13.5px text. The colour is now a chip before the eval (--line) and the digits
// keep the text colour. Runs the REAL render_alt_lines and render_alt_lines_4pc; reads popup.css.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const panel = {style: {}, innerHTML: ''};
    const c = vm.createContext({
        config: {multiple_lines: 2, move_notation: 'uci', variant: 'chess'}, PANEL_ROOT: {getElementById: () => panel},
        line_color: (i) => ['#0a5bd3', '#e0a400'][i], chess_memoized: (k, f) => f(), i18n: (k, d) => d,
        Chess: class { constructor() {} move() { throw new Error('Invalid move'); } },
        last_eval: {fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', lines: [{pv: ['e2e4'], score: 20}, {pv: ['d2d4'], score: 10}]},
    });
    const r = {};
    try {
        const pawnsAt = s.indexOf('const pawns_text = ');   // the signed eval format the lines now share (POPUP1)
        vm.runInContext(esc + s.slice(pawnsAt, s.indexOf('\n', pawnsAt) + 1)
            + ['pv_moves', 'san_preview', 'render_alt_lines', 'render_alt_lines_4pc'].map(n => declSrc(s, n)).join('\n'), c);
        c.render_alt_lines(); r.std = panel.innerHTML;
        c.render_alt_lines_4pc([{move: 'e2e4', score: 30}, {move: 'd2d4', score: 10}], 1); r.fourpc = panel.innerHTML;
    } catch (e) { r.threw = e.message; }
    const chips = (h) => (h || '').match(/<span class="alt-eval" style="--line:#[0-9a-f]{6}">/g) || [];
    ok('POPUP2-VIS-7 (3.1.343): each eval carries its arrow colour as --line, never as the digits\' colour',
       chips(r.std).length === 2 && r.std.includes('--line:#e0a400') && !/alt-eval" style="color:/.test(r.std), r);
    ok('POPUP2-VIS-7 (3.1.343): the four-player list does the same', chips(r.fourpc).length === 2 && !/alt-eval" style="color:/.test(r.fourpc), r);
    const before = (css.match(/\n#alt-lines \.alt-eval::before \{([^}]*)\}/) || [])[1] || '';
    ok('POPUP2-VIS-7 (3.1.343): popup.css draws --line as a chip before the eval, and the eval keeps the text colour',
       /background:\s*var\(--line/.test(before) && /content:\s*''/.test(before)
       && /\n#alt-lines \.alt-eval \{[^}]*color:\s*var\(--mp-text\)/.test(css) && /body\.mephisto-dark #alt-lines \.alt-eval \{ color: #fff; \}/.test(css), before);
}

// Audit 3.1.343 POPUP2-RARE-9: the piece-count guard (>16 a side, >8 pawns, one king each) ran for standard
// chess only, so a torn Chess960 read with extra material reached the WASM engine and wedged it. Runs the REAL
// is_legal_position against the REAL lib/chess.js with config.variant = 'fischerandom'.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const c = vm.createContext({console, config: {variant: 'fischerandom'}});
    c.self = c;
    const r = {};
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        vm.runInContext(declSrc(s, 'is_legal_position'), c);
        r.start = c.is_legal_position('bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w GEge - 0 1');
        r.ninePawns = c.is_legal_position('bqnbrkrn/pppppppp/8/8/P7/8/PPPPPPPP/BQNBRKRN w - - 0 1');
        r.seventeen = c.is_legal_position('bqnbrkrn/pppppppp/8/8/8/N7/PPPPPPPP/BQNBRKRN w - - 0 1');
        r.twoKings = c.is_legal_position('bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQKBRKRN w - - 0 1');
    } catch (e) { r.threw = e.message; }
    ok('POPUP2-RARE-9 (3.1.343): a Chess960 start position still passes', r.start === true, r);
    ok('POPUP2-RARE-9 (3.1.343): Chess960 refuses nine pawns, seventeen pieces and two kings a side',
       r.ninePawns === false && r.seventeen === false && r.twoKings === false, r);
}

// Audit 3.1.343 POPUP1-RARE-1: a held position was stashed under ONE storage key that every panel adopted on
// boot, so tab A's held position took over tab B's fresh panel (and blocked its live game), and any tab's close
// wiped the stash for the rest. Now in-page the position rides in memory across a rebuild only, and the toolbar
// popup parks it in storage under its tab right before its reload, read once. Runs the REAL stash, park,
// restore and panel_reload.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const fn = (name) => { try { return declSrc(s, name) + '\n'; } catch (e) { return ''; } };
    const A = '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1', B = '8/8/8/4k3/8/8/3P4/4K3 b - - 0 1';
    const boot = (inPage, tab, store) => {
        const c = vm.createContext({JSON, Date, Promise, store, reloads: []});
        c.MephistoConfig = {get: (k) => store[k] ?? null, set: (k, v) => { store[k] = v; }, remove: (k) => { delete store[k]; }};
        c.chrome = {storage: {local: {get: async () => ({})}}};
        vm.runInContext(`var IS_CONTENT_SCRIPT = ${inPage}, MY_TAB_ID = ${tab}, setup_carry = null, setup_fen = null, snap_crop = null, setup_view = null,
                snap_flipped = false, turn = 'w', panel_rebuild_pending = false, shown = null;
            var board = {position() {}, orientation() {}}, location = {reload: () => reloads.push(1)}, self = {};
            var is_legal_position = () => true, show_setup_fen = () => {}, setup_fen_msg = () => {}, update_snap_follow_button = () => {},
                update_turn_badge = () => {}, i18n = (k, d) => d, on_new_pos = (f) => { shown = f; };
            const SETUP_STASH_KEY = 'setup_fen_stash', SETUP_STASH_MAX_AGE_MS = 10000;`
            + ['stash_setup_state', 'park_setup_state', 'restore_setup_state', 'panel_reload'].map(fn).join(''), c);
        return c;
    };
    const r = {};
    try {
        // in-page: tab 1 holds A; tab 2 boots fresh, with an old-format global stash and a toolbar park for tab 1 in storage
        const store = {setup_fen_stash: JSON.stringify({fen: A})};
        const t1 = boot(true, 1, store);
        vm.runInContext(`setup_fen = ${JSON.stringify(A)}; stash_setup_state();`, t1);
        const t2 = boot(true, 2, store);
        r.otherTab = [vm.runInContext('restore_setup_state()', t2), vm.runInContext('setup_fen', t2)];
        // tab 2 holds B, then closes (suspend's stash with setup_fen null): tab 1's held position is untouched
        vm.runInContext(`setup_fen = ${JSON.stringify(B)}; stash_setup_state(); setup_fen = null; stash_setup_state();`, t2);
        r.closeKeeps = vm.runInContext('setup_carry && setup_carry.fen', t1);
        // tab 1 rebuilds (suspend kept the carry, setup_fen cleared): its own position comes back
        vm.runInContext('setup_fen = null; restore_setup_state();', t1);
        r.rebuild = vm.runInContext('setup_fen', t1);
        // and a later fresh open of tab 1 after a real close restores nothing
        vm.runInContext('setup_fen = null; stash_setup_state(); setup_fen = null;', t1);
        r.fresh = [vm.runInContext('restore_setup_state()', t1), vm.runInContext('setup_fen', t1)];
        // toolbar popup: a hold without a reload writes nothing; a reload parks it for this tab only, read once
        const tstore = {};
        const p1 = boot(false, 7, tstore);
        vm.runInContext(`setup_fen = ${JSON.stringify(A)}; stash_setup_state();`, p1);
        r.holdWrites = Object.keys(tstore);
        vm.runInContext('panel_reload()', p1);
        await new Promise(res => setTimeout(res, 0));
        r.reloaded = vm.runInContext('reloads.length', p1);
        const other = boot(false, 8, Object.assign({}, tstore));
        r.toolbarOtherTab = vm.runInContext('restore_setup_state()', other);
        const p2 = boot(false, 7, tstore);
        r.toolbarSame = [vm.runInContext('restore_setup_state()', p2), vm.runInContext('setup_fen', p2), 'setup_fen_stash' in tstore];
        const stale = boot(false, 7, {setup_fen_stash: JSON.stringify({fen: A, tab: 7, at: Date.now() - 60000})});
        r.stale = vm.runInContext('restore_setup_state()', stale);
        const old = boot(false, 7, {setup_fen_stash: JSON.stringify({fen: A})});
        r.oldFormat = vm.runInContext('restore_setup_state()', old);
    } catch (e) { r.threw = e.message; }
    ok('POPUP1-RARE-1 (3.1.343): a fresh panel in another tab does not adopt a held position from tab 1 or a stored stash',
       r.otherTab && r.otherTab[0] === false && r.otherTab[1] === null, r);
    ok('POPUP1-RARE-1 (3.1.343): closing tab 2\'s panel leaves tab 1\'s held position alone, and tab 1\'s rebuild restores it',
       r.closeKeeps === A && r.rebuild === A, r);
    ok('POPUP1-RARE-1 (3.1.343): after a real close, a fresh open restores nothing', r.fresh && r.fresh[0] === false && r.fresh[1] === null, r);
    ok('POPUP1-RARE-1 (3.1.343): the toolbar popup writes storage only on its reload, and reloads after the write',
       Array.isArray(r.holdWrites) && r.holdWrites.length === 0 && r.reloaded === 1, r);
    ok('POPUP1-RARE-1 (3.1.343): the parked position comes back in the same tab\'s reloaded popup only, once',
       r.toolbarOtherTab === false && r.toolbarSame && r.toolbarSame[0] === true && r.toolbarSame[1] === A && r.toolbarSame[2] === false, r);
    ok('POPUP1-RARE-1 (3.1.343): a stale park and the old untagged global stash are ignored', r.stale === false && r.oldFormat === false, r);
})();

// Audit 3.1.343 POPUP2-RARE-2: a puzzle-DB answer that lands late (a cold worker) for a position the board has
// left was still shown and played: it aborted the current position's search and wrote the old answer. It now
// counts only when the position on the board (deferred or searched) is that one or further down its line.
// Runs the REAL request_puzzle_solution, puzzle_expand and puzzle_key against the REAL lib/chess.js.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const A = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const A2 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';   // A after e2e4 e7e5: ours, in the line
    const B = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';                                 // the next puzzle, not in A's line
    const run = (current) => {
        const c = vm.createContext({console: {log() {}, warn() {}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/lib/chess.js', 'utf8'), c);
        const r = {played: [], shown: [], reentered: []};
        let answer = null;
        c.r = r;
        c.chrome = {runtime: {lastError: null, sendMessage: (m, cb) => { answer = cb; }}};
        vm.runInContext(`var config = {variant: 'chess', puzzle_mode: true}, detected_prefix = 'li', PUZZLE_DB_SITES = ['li'];
            var puzzle_solutions = null, puzzle_rating = null, puzzle_from_page = false, puzzle_asked = null, puzzle_answered = null,
                puzzle_deferred = null, puzzle_defer_timer = null, last_eval = {fen: ${JSON.stringify(A)}};
            var our_side = () => 'white', try_puzzle_capture = () => false, update_best_move_suffix = () => {}, draw_moves = () => {},
                release_deferred_search = () => {}, show_puzzle_answer = (u) => r.shown.push(u),
                maybe_play_puzzle_move = (f) => r.played.push(f), on_new_pos = (f) => r.reentered.push(f);`
            + ['puzzle_db_enabled', 'puzzle_key', 'puzzle_expand', 'puzzle_pick', 'request_puzzle_solution'].map(n => declSrc(s, n)).join('\n'), c);
        vm.runInContext(`request_puzzle_solution(${JSON.stringify(A)})`, c);
        current(c);   // the board moves on before the answer lands
        answer({solution: 'e2e4 e7e5 g1f3'});
        r.line = vm.runInContext('puzzle_solutions ? puzzle_solutions.size : 0', c);
        return r;
    };
    const stale = run((c) => { c.last_eval.fen = B; });
    ok('POPUP2-RARE-2 (3.1.343): an answer for a position the board left (B searched since) is neither played nor shown, and keeps no line',
       stale.played.length === 0 && stale.shown.length === 0 && stale.line === 0, stale);
    const deferred = run((c) => { vm.runInContext(`puzzle_deferred = {fen: ${JSON.stringify(B)}, startFen: null, moves: ''}`, c); });
    ok('POPUP2-RARE-2 (3.1.343): ...nor does it re-enter for a deferred position outside its line',
       deferred.played.length === 0 && deferred.reentered.length === 0 && deferred.line === 0, deferred);
    const same = run(() => {});
    ok('POPUP2-RARE-2 (3.1.343): control: still on that position, its move is shown and played',
       same.played[0] === A && same.shown[0] === 'e2e4' && same.line > 0, same);
    const down = run((c) => { c.last_eval.fen = A2; });
    ok('POPUP2-RARE-2 (3.1.343): moved on inside the line, the position now on the board is the one played',
       down.played.length === 1 && down.played[0] === A2 && down.shown[0] === 'g1f3', down);
}

// Audit 3.1.343 POPUP2-RARE-4: request_explorer skips the lookup in a hidden tab (no Background Play), so a
// move made while the tab was away left the box on '…' with no book rows until the next move; Puzzle Mode
// switched on mid-game kept the old answer and the box on '…' for good. The tab's return now asks for the
// position on screen, and a Puzzle Mode change drops the old answer. Runs the REAL request_explorer,
// render_explorer and visibilitychange listener, and the REAL storage listener for the Settings path.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const visAt = s.indexOf("document.addEventListener('visibilitychange', ");
    // the listener argument: from '() =>' to the parenthesis that closes addEventListener(
    const visFn = (() => {
        if (visAt < 0) return '() => {}';
        let i = s.indexOf('(', visAt), depth = 0;
        for (let j = i; j < s.length; j++) {
            if (s[j] === '(') depth++;
            else if (s[j] === ')' && --depth === 0) return s.slice(s.indexOf('() =>', visAt), j);
        }
        return '() => {}';
    })();
    const A = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', B = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    const panel = {style: {}, innerHTML: ''}, asked = [];
    const c = vm.createContext({console: {log() {}, warn() {}}, panel, asked, document: {hidden: false}, PANEL_ROOT: {getElementById: () => panel},
        i18n: (k, d) => d, draw_book_moves: () => {}, apply_explorer: () => {}, keep_alive: () => {}, keep_alive_wanted: () => false});
    c.chrome = {runtime: {lastError: null, sendMessage: (m, cb) => { asked.push(m.explorerLookup.fen);
        cb({moves: [{san: m.explorerLookup.fen === A ? 'e4' : 'e5', uci: 'e7e5', white: 5, draws: 3, black: 2}]}); }}};
    const r = {};
    try {
        vm.runInContext(`var config = {explorer: true, variant: 'chess', puzzle_mode: false, background_play: false}, PANEL_BOOTED = true;
            var explorer_data = null, explorer_error = null, explorer_error_kind = null, explorer_out_of_book = false, explorer_wanted = null, explorer_empty_streak = 0;
            ${esc}` + ['group_digits', 'explorer_note', 'explorer_enabled', 'render_explorer', 'request_explorer'].map(n => declSrc(s, n)).join('\n')
            + `\nvar on_visibility = ${visFn};`, c);
        vm.runInContext(`request_explorer(${JSON.stringify(A)})`, c);
        r.shownA = panel.innerHTML.includes('e4');
        c.document.hidden = true;
        vm.runInContext(`request_explorer(${JSON.stringify(B)})`, c);   // the opponent moves while the tab is away
        r.hidden = [panel.innerHTML.includes('&hellip;'), asked.slice()];
        c.document.hidden = false;
        vm.runInContext('on_visibility()', c);
        r.back = [panel.innerHTML.includes('e5') && !panel.innerHTML.includes('&hellip;'), asked.slice()];
    } catch (e) { r.threw = e.message; }
    ok('POPUP2-RARE-4 (3.1.343): control: a hidden tab skips the lookup and the box waits on \'…\'',
       r.shownA === true && r.hidden && r.hidden[0] === true && r.hidden[1].length === 1, r);
    ok('POPUP2-RARE-4 (3.1.343): the tab\'s return asks for the position on screen and draws its rows',
       r.back && r.back[0] === true && r.back[1].join() === [A, B].join(), r);
    // Settings path: Puzzle Mode switched on drops the last answer (and its error), so the box empties
    const psrc = s;
    const keys = psrc.slice(psrc.indexOf('const LIVE_CONFIG_KEYS'), psrc.indexOf('\n];\n', psrc.indexOf('const LIVE_CONFIG_KEYS')) + 4);
    const d = vm.createContext({console: {log() {}, warn() {}}});
    let st = null;
    try {
        vm.runInContext(`var config = {puzzle_mode: false, explorer: true}, PANEL_BOOTED = true, config_watch_on = false, listener = null;
            var last_eval = {fen: 'F'}, own_book = null, explorer_out_of_book = false, explorer_empty_streak = 0, tablebase_data = null;
            var explorer_data = {fen: 'E', moves: [{san: 'e4'}]}, explorer_error = 'HTTP 500', explorer_error_kind = 'http';
            var resync_after_config_change = false, setup_fen = null, fen_request_inflight = false, last_eval_string = null;
            const ARROW_COLOR_KEYS = []; const chrome = {storage: {onChanged: {addListener: (f) => { listener = f; }}}};
            function request_tablebase() {} function request_explorer() {} function request_own_book() {} function render_explorer() {}
            function update_tb_show_row() {} function draw_moves() {} function update_best_move() {} function update_evaluation() {}
            function sync_quick_settings() {} function keep_alive() {} function keep_alive_wanted() {} function push_config() {}
            function request_fen() {} function on_new_pos() {}
            ${keys} ${declSrc(psrc, 'watch_config_changes')}
            watch_config_changes();`, d);
        vm.runInContext('listener', d)({puzzle_mode: {newValue: 'true', oldValue: 'false'}}, 'local');
        st = vm.runInContext('[explorer_data, explorer_error]', d);
    } catch (e) { st = 'threw ' + e.message; }
    ok('POPUP2-RARE-4 (3.1.343): Puzzle Mode switched on in Settings drops the stale explorer answer', Array.isArray(st) && st[0] === null && st[1] === null, st);
    // the panel's own toggle runs the same reset before its explorer branch
    const iqs = declSrc(psrc, 'init_quick_settings');
    ok('POPUP2-RARE-4 (3.1.343): the panel\'s Puzzle Mode toggle drops it too and re-runs the explorer branch',
       /if \(key === 'puzzle_mode'\) \{ explorer_data = null; explorer_error = null; explorer_error_kind = null; \}\s*if \(key === 'explorer' \|\| key === 'book_play' \|\| key === 'puzzle_mode'\) \{/.test(iqs));
}

// Audit 3.1.343 POPUP2-VIS-6: with Move notation = UCI the readout and the lines said g1f3 while the book rows
// and the panel's move strip below them still said Nf3. Both now follow the setting, and a notation change
// redraws them. Runs the REAL render_explorer, render_panel_line and storage listener.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/popup/popup.js', 'utf8');
    const escAt = s.indexOf('const esc_html = ');
    const esc = s.slice(escAt, s.indexOf(');\n', escAt) + 3);
    const book = (notation) => {
        const panel = {style: {}, innerHTML: ''};
        const c = vm.createContext({PANEL_ROOT: {getElementById: () => panel}, config: {explorer: true, move_notation: notation},
            explorer_data: {fen: 'f', opening: null, moves: [{san: 'Nf3', uci: 'g1f3', white: 5, draws: 3, black: 2}, {san: 'O-O', uci: 'e1g1', white: 1, draws: 1, black: 1}]},
            explorer_error: null, explorer_error_kind: null, explorer_out_of_book: false, explorer_wanted: 'f',
            draw_book_moves: () => {}, apply_explorer: () => {}, i18n: (k, d) => d});
        try { vm.runInContext(esc + ['group_digits', 'explorer_note', 'render_explorer'].map(n => declSrc(s, n)).join('\n') + '\nrender_explorer();', c); }
        catch (e) { return 'threw ' + e.message; }
        return (panel.innerHTML.match(/<b>([^<]*)<\/b>/g) || []).join(' ');
    };
    const strip = (notation) => {
        const el = {hidden: true, innerHTML: '', textContent: '', clientWidth: 300, scrollLeft: 0, querySelector: () => null};
        const c = vm.createContext({PANEL_ROOT: {getElementById: () => el}, config: {move_notation: notation}, i18n: (k, d) => d,
            panel_line: [{san: 'e4', uci: 'e2e4'}, {san: 'e5', uci: 'e7e5'}, {san: 'Nf3', uci: 'g1f3'}], panel_line_idx: 2,
            panel_line_base: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'});
        try { vm.runInContext(declSrc(s, 'render_panel_line') + '\nrender_panel_line();', c); } catch (e) { return 'threw ' + e.message; }
        return el.innerHTML.replace(/<[^>]+>/g, '');
    };
    ok('POPUP2-VIS-6 (3.1.343): with UCI notation the book rows show g1f3 and e1g1', book('uci') === '<b>g1f3</b> <b>e1g1</b>', book('uci'));
    ok('POPUP2-VIS-6 (3.1.343): ...and SAN still shows Nf3 and O-O', book('san') === '<b>Nf3</b> <b>O-O</b>', book('san'));
    ok('POPUP2-VIS-6 (3.1.343): the panel move strip follows the setting too', strip('uci') === 'start 1.e2e4 e7e5 2.g1f3' && strip('san') === 'start 1.e4 e5 2.Nf3',
       [strip('uci'), strip('san')]);
    // a notation change from Settings redraws both at once
    const keys = s.slice(s.indexOf('const LIVE_CONFIG_KEYS'), s.indexOf('\n];\n', s.indexOf('const LIVE_CONFIG_KEYS')) + 4);
    const d = vm.createContext({console: {log() {}, warn() {}}, drawn: []});
    let got;
    try {
        vm.runInContext(`var config = {move_notation: 'san'}, PANEL_BOOTED = true, config_watch_on = false, listener = null;
            var last_eval = {fen: 'F'}, resync_after_config_change = false, setup_fen = null, fen_request_inflight = false, last_eval_string = null;
            const ARROW_COLOR_KEYS = []; const chrome = {storage: {onChanged: {addListener: (f) => { listener = f; }}}};
            function render_explorer() { drawn.push('book'); } function render_panel_line() { drawn.push('strip'); }
            function draw_moves() {} function update_best_move() {} function update_evaluation() {}
            function sync_quick_settings() {} function keep_alive() {} function keep_alive_wanted() {} function push_config() {}
            function request_fen() {} function on_new_pos() {}
            ${keys} ${declSrc(s, 'watch_config_changes')}
            watch_config_changes();`, d);
        vm.runInContext('listener', d)({move_notation: {newValue: '"uci"', oldValue: '"san"'}}, 'local');
        got = d.drawn.slice();
    } catch (e) { got = 'threw ' + e.message; }
    ok('POPUP2-VIS-6 (3.1.343): a notation change in Settings redraws the book rows and the strip', Array.isArray(got) && got.includes('book') && got.includes('strip'), got);
}
