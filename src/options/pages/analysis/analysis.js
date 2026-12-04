// The Analysis page. The floating panel is built for a live game -- small, out of the way, one
// engine at a time. Studying wants the opposite: a big board you can PLAY on, the moves beside it,
// and both answers at once -- what a human of a chosen rating would play, next to what the engine
// wants. That contrast is the point of the page, which is why the human model is a permanent second
// column rather than a toggle.
//
// Everything expensive is shared rather than rebuilt: the engine drivers come from
// src/options/util/engines.js (the same ones Game Review uses), the arithmetic from review-core.js,
// and the board from panel-board.js.
import {define} from "../../framework/require.js";
import {SettingsPage} from "../../util/SettingsPage.js";
// polyglot.js is a classic script now (the service worker importScripts it for the panel book)
const {bufferLookup: lookupPolyglot} = self.MephistoPolyglot;
import {wirePgnDrop} from "../../util/dragdrop.js";
import {refreshLimitWarnings} from "../../util/limits.js";
import {showLargeGame, hideLargeGame} from "./large-board.js";

const Core = self.MephistoReviewCore;
const {ENGINES, MAIA_BANDS, makeEngine, nativeHostAvailable,
       takesRating, ratingSteps, ratingFor, humanLabel} = self.MephistoEngines;

const $ = (id) => document.getElementById(id);

// Its own settings: an analysis runs on different numbers from live play, and sharing one set would
// silently make the other wrong.
const CFG = {
    an_game: 'chess',     // chess | shogi | xiangqi -- the last two live in large-board.js
    an_variant: 'chess',
    an_engine2: '',       // off: the second column is a choice, not a default
    an_engine: 'stockfish-18-nnue',
    an_human: 'maia',
    an_band: '1500',
    an_lines: 4,
    an_threads: 1,
    an_hash: 128,
    an_wdl: true,
    an_book: true,
    an_limit_kind: 'time',// time | depth -- which slider the budget row shows and spends
    an_time: 61,          // AN_INFINITE: the page's old behaviour is still the default
    an_depth: 22,         // plies, when an_limit_kind is 'depth'; its own key so switching
                          // kinds never reinterprets one unit as the other (the rv_limit lesson)
};

// The search-time slider: 1..60 seconds, and one notch past 60 that means `go infinite`.
const AN_INFINITE = 61;
// The depth slider's ceiling. 40 plies is already a very long sit on the WASM builds; past it the
// honest control is the Time slider's no-limit notch.
const AN_DEPTH_MAX = 40;

function cfg(key) {
    const raw = MephistoConfig.get(key);
    if (raw == null || raw === '') return CFG[key];
    try {
        const v = JSON.parse(raw);
        return (v === null || v === undefined) ? CFG[key] : v;
    } catch (e) { return CFG[key]; }
}
function setCfg(key, value) { MephistoConfig.set(key, JSON.stringify(value)); }

// ---- state --------------------------------------------------------------------------------------

let board = null, flipped = false;
// THE LINE IS A VIEW OF A TREE. `positions` is still the flat array everything below reads --
// the path from the start through the current node and on down its first children -- and `cursor`
// is still an index into it. What changed is what a move DOES: it used to truncate the array, so
// the branch you stepped out of was gone; it now adds (or follows) a child, and renderMoves shows
// every branch. Keeping the flat view is what let the rest of the page not care.
let positions = [];      // the current line: [{fen, turn, san, uci, ...node}], index 0 = the start
let cursor = 0;
let treeRoot = null;     // the start node; every node is {fen, turn, san, uci, parent, children[]}
let treeNode = null;     // the node on screen == positions[cursor]
let nodeSeq = 0;         // ids for the move-list markup

// Which rules the board plays by. Everything that builds a Chess() goes through newChess so the one
// variant reaches all of it -- `variant: 'chess'` used to be hardcoded in three places and implied
// in nine more, which is why the page could not open the Crazyhouse or 960 game the panel just
// played. Human model / bands / tablebase / opening names stay standard-chess only and hide
// elsewhere when this is not 'chess'.
const AN_VARIANTS = [
    ['chess', 'Standard'], ['fischerandom', 'Chess960'], ['crazyhouse', 'Crazyhouse'],
    ['3check', 'Three-check'], ['kingofthehill', 'King of the Hill'], ['antichess', 'Antichess'],
    ['atomic', 'Atomic'], ['horde', 'Horde'], ['racingkings', 'Racing Kings'],
];
// the variants only Fairy-Stockfish can analyse; chess + 960 run on any mainline SF (UCI_Chess960)
const FAIRY_ONLY = ['crazyhouse', '3check', 'kingofthehill', 'antichess', 'atomic', 'horde', 'racingkings'];
const FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
function anVariant() { return String(cfg('an_variant') || 'chess'); }
// Three-check counters in a FEN, in either spelling Fairy reads: "3+3" after the en-passant square is
// the checks each side still NEEDS (X-FEN), "+0+0" at the end is the checks each side has GIVEN
// (lichess). Returns what is left to give and the FEN without the counter, which chess.js can read.
function threeCheckCounts(fen) {
    let m = /^(\S+ \S+ \S+ \S+) ([0-3])\+([0-3])(?=\s|$)/.exec(fen);
    if (m) return {left: {w: +m[2], b: +m[3]}, fen: fen.replace(` ${m[2]}+${m[3]}`, '')};
    m = /\s\+([0-3])\+([0-3])\s*$/.exec(fen);
    if (m) return {left: {w: 3 - m[1], b: 3 - m[2]}, fen: fen.slice(0, m.index)};
    return {left: {w: 3, b: 3}, fen};
}
// A crazyhouse FEN carries its pockets in brackets after the placement; the local rules engine keeps
// no pockets (load() reads the bracket letters as off-board junk), so they are lifted out here and
// tracked on the node instead. Both the FEN box and a PGN's [FEN] tag go through it: Copy PGN writes
// the bracketed FEN, and a reader that skipped the lift reloaded the line with empty pockets
// (audit 3.1.329 ANALYSIS-1).
// The promoted-piece mark "~" after a piece letter (Q~, the Fairy/lichess crazyhouse spelling) is
// lifted the same way, into the node's promoted squares: chess.js read the "~" as a placement
// character and shifted the rest of the rank, and the FEN box did not even recognise such a FEN
// as one (X1-2). Core.liftPromoted is shared with Game Review (audit 3.1.330 REVIEWB-1).
function liftHoldings(fen) {
    const lifted = Core.liftPromoted(fen);
    const promoted = lifted.promoted.join(',');
    fen = lifted.fen;
    const held = /\[([a-zA-Z]*)\]/.exec(fen);
    if (!held) return {holdings: {w: '', b: ''}, promoted, fen};
    return {holdings: {w: (held[1].match(/[A-Z]/g) || []).join('').toLowerCase(),
                       b: (held[1].match(/[a-z]/g) || []).join('')},
            promoted, fen: fen.replace(/\[[a-zA-Z]*\]/, '')};
}
function newChess(fen) { return fen === undefined ? new Chess(anVariant()) : new Chess(anVariant(), fen); }

// crazyhouse only: what each side holds, tracked HERE because this chess.js plays drops but keeps
// no pockets of its own (verified: fen() never carries holdings and any drop is accepted). Captures
// add to the capturer's pocket -- a captured PROMOTED piece goes back as a pawn, which is why the
// promoted squares ride along -- and a drop spends one.
// `??` for the promoted list, not `||`: capturing the last promoted piece leaves it '', and with
// `||` the child took the parent's list back, so that square stayed marked and the next piece
// captured on it was pocketed as a pawn (X1-6).
function mkNode(fen, turn, san, uci, parent, extra = {}) {
    return {fen, turn, san, uci, parent, children: [], id: ++nodeSeq,
            holdings: extra.holdings || (parent ? parent.holdings : {w: '', b: ''}),
            promoted: extra.promoted ?? (parent ? parent.promoted : ''),
            checksLeft: extra.checksLeft || (parent ? parent.checksLeft : {w: 3, b: 3})};
}

// the flat view: back through the parents, forward down the FIRST children
function relinkLine() {
    const back = [];
    for (let n = treeNode; n; n = n.parent) back.push(n);
    back.reverse();
    let tip = treeNode;
    const fwd = [];
    while (tip.children[0]) { tip = tip.children[0]; fwd.push(tip); }
    positions = back.concat(fwd);
    cursor = back.length - 1;
}

// The position AS THE ENGINE MUST SEE IT. chess.js's fen() is placement-only truth: crazyhouse
// pockets and three-check counts live on the node, and Fairy reads both from the FEN -- holdings in
// brackets after the placement, checks left as a W+B field after the en-passant square (both verified
// against the shipped Fairy build; a W+B field with no leading plus). Every other variant passes through untouched.
function engineFen(pos) {
    const v = anVariant();
    if (v === 'crazyhouse') {
        const parts = pos.fen.split(' ');
        // Promoted pieces carry their "~" mark (Q~), the spelling Fairy writes after a promotion
        // and reads back. Without it Fairy took a promoted queen for a real one and pocketed it as
        // a queen when captured, not as the pawn it was (measured on Fairy-Stockfish 14.0.1; X1-7).
        // Core.markPromoted is shared with Game Review (audit 3.1.330 REVIEWB-1).
        const marks = (pos.promoted || '').split(',').filter(Boolean);
        if (marks.length) parts[0] = Core.markPromoted(parts[0], marks);
        const held = (pos.holdings?.w || '').toUpperCase() + (pos.holdings?.b || '').toLowerCase();
        parts[0] = `${parts[0]}[${held}]`;
        return parts.join(' ');
    }
    if (v === '3check') {
        const parts = pos.fen.split(' ');
        const c = pos.checksLeft || {w: 3, b: 3};
        // "W+B" checks still needed; a leading "+" here made Fairy shift the move counters onto the
        // check field (start position = mate in 6; v3.1.321 audit F3)
        parts.splice(4, 0, `${c.w}+${c.b}`);
        return parts.join(' ');
    }
    return pos.fen;
}
let engine = null;       // the analysis engine
let human = null;        // the human model, started and stopped INDEPENDENTLY of the engine
let humanKey = null;     // which model+band is loaded, so a switch only reloads that one
let liveSearch = null;
let evalCache = new Map();
let humanCache = new Map();
let bandCache = new Map();
let bookMoves = null;    // {name, entries: Map(positionKey -> [{uci, weight}])} or {name, polyglot: ArrayBuffer}
let boardResizeObs = null;
let searchTimer = null;  // the budget's stopwatch; null whenever the budget is the infinite notch
let lastBands = null;    // the chart as last drawn, so the export can describe what is on screen
let openingBook = null;  // keyOf(fen) -> name, lazily fetched from the review's bundled table
let tbCache = new Map(); // fen -> tablebase answer (or null for "asked, nothing"), so a revisit is free

// ---- page ---------------------------------------------------------------------------------------

class AnalysisPage extends SettingsPage {
    init() {
        fillSelects();
        this.registerFormElement('an_engine', 'Engine:', 'select', CFG.an_engine);
        this.registerFormElement('an_human', 'Human model:', 'select', CFG.an_human);
        this.registerFormElement('an_band', 'Rating:', 'select', CFG.an_band);
        this.registerFormElement('an_lines', 'Lines:', 'input', CFG.an_lines);
        this.registerFormElement('an_threads', 'Threads:', 'input', CFG.an_threads);
        this.registerFormElement('an_hash', 'Hash:', 'input', CFG.an_hash);
        this.registerFormElement('an_wdl', 'Win / draw / loss:', 'checkbox', CFG.an_wdl);
        this.registerFormElement('an_book', 'Opening book:', 'checkbox', CFG.an_book);
        this.registerFormElement('an_time', 'Search time:', 'range', CFG.an_time);
        this.registerFormElement('an_limit_kind', 'Budget kind:', 'select', CFG.an_limit_kind);
        this.registerFormElement('an_depth', 'Search depth:', 'range', CFG.an_depth);

        // THE TWO ENGINES ARE INDEPENDENT (user report 2026-08-15): switching the human model used
        // to drop the whole rig, which threw away the analysis you were looking at and started it
        // again from depth 1. Only the model that changed is reloaded now.
        $('an_human_select')?.addEventListener('change', () => { syncBandRow(); reloadHuman(); });
        $('an_band_select')?.addEventListener('change', () => reloadHuman());
        $('an_engine_select')?.addEventListener('change', () => {
            const refused = refuseFairyOnly('an_engine', FAIRY_ENGINE);
            reloadEngine();
            if (refused) { status(refused); return; }
            // Picking a native engine on a Chess960 board swaps it to the WASM build just as a variant
            // change does, but only that door said so: the select read the native engine while the
            // first column, whose header names no engine, ran the WASM one (audit 3.1.330 ANALYSISA-4).
            const note = swapNote(cfg('an_engine'));
            if (note) status(note);
        });
        this.registerFormElement('an_game', 'Game:', 'select', CFG.an_game);
        $('an_game_select')?.addEventListener('change', () => applyGame());
        this.registerFormElement('an_variant', 'Variant:', 'select', CFG.an_variant);
        this.registerFormElement('an_engine2', 'Second engine:', 'select', CFG.an_engine2);
        $('an_variant_select')?.addEventListener('change', () => onVariantChange());
        $('an_engine2_select')?.addEventListener('change', () => {
            const refused = refuseFairyOnly('an_engine2', '');
            reloadEngine2();
            if (refused) status(refused);
        });
        // Both engines are built from the same engineOpts(), so both rebuild: the Second engine kept
        // its old MultiPV, threads and hash for the rest of the visit (audit 3.1.333 ANALYSIS-1).
        for (const id of ['an_lines_input', 'an_threads_input', 'an_hash_input'])
            $(id)?.addEventListener('change', () => { reloadEngine2(false); reloadEngine(); });
        // The -/+ boxes beside those three. SettingsPage.initSteppers does this for the settings
        // pages, but this page is not one of them -- same behaviour, wired here.
        for (const btn of document.querySelectorAll('.an-grid .set-step-btn')) {
            btn.addEventListener('click', () => {
                const input = btn.parentElement.querySelector('input[type=number]');
                if (!input) return;
                const step = +input.step || 1;
                let val = (+input.value || 0) + (+btn.dataset.step) * step;
                if (input.min !== '') val = Math.max(+input.min, val);
                if (input.max !== '') val = Math.min(+input.max, val);
                input.value = val;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
            });
        }
        // a number the machine cannot honour gets one amber sentence, live as it is typed
        const anWarn = () => refreshLimitWarnings($('an_limits_warn'), $('an_threads_input')?.value, $('an_hash_input')?.value);
        $('an_threads_input')?.addEventListener('input', anWarn);
        $('an_hash_input')?.addEventListener('input', anWarn);
        setTimeout(anWarn, 300);   // once the stored values have been pulled into the form
        $('an_wdl_checkbox')?.addEventListener('change', () => reloadEngine());
        $('an_book_checkbox')?.addEventListener('change', () => renderBook());
        // The budget needs no engine reload -- it is spent by THIS page (time) or by the go command
        // (depth), never as a setoption. Dragging only re-reads the number; letting go restarts the
        // search on the new budget. The kind select swaps which slider is visible.
        $('an_time_range')?.addEventListener('input', () => syncTimeUi());
        $('an_time_range')?.addEventListener('change', () => { syncTimeUi(); go(cursor); });
        $('an_depth_range')?.addEventListener('input', () => syncTimeUi());
        $('an_depth_range')?.addEventListener('change', () => { syncTimeUi(); go(cursor); });
        $('an_limit_kind_select')?.addEventListener('change', () => { syncTimeUi(); go(cursor); });

        $('an_load')?.addEventListener('click', () => loadFromInput());
        // drop a .pgn anywhere on the page; one shared helper with Game Review (util/dragdrop.js)
        wirePgnDrop(document.getElementById('an-form'), $('an_pgn'), (text) => {
            $('an_pgn').value = text;
            loadFromInput();
        });
        $('an_start')?.addEventListener('click', () => { $('an_pgn').value = ''; loadStart(); });
        $('an_paste')?.addEventListener('click', pasteFromClipboard);
        $('an_book_btn')?.addEventListener('click', () => $('an_book_file')?.click());
        $('an_cmp')?.addEventListener('click', () => compareNets().catch(e => status(String(e.message || e), 'err')));
        $('an_book_file')?.addEventListener('change', onBookFile);
        $('an_first')?.addEventListener('click', () => go(0));
        $('an_prev')?.addEventListener('click', () => go(cursor - 1));
        $('an_next')?.addEventListener('click', () => go(cursor + 1));
        $('an_last')?.addEventListener('click', () => go(positions.length - 1));
        // renderPockets too: it is the only thing that reads `flipped` for the strips, and render() does not
        // call it, so each pocket sat on the wrong side until the next move (audit 3.1.335 ANALYSIS-2)
        $('an_flip')?.addEventListener('click', () => { flipped = !flipped; buildBoard(); render(); renderPockets(); });
        $('an_copy_fen')?.addEventListener('click', () => copyOut(fullFen(positions[cursor]), 'FEN'));
        $('an_copy_pgn')?.addEventListener('click', () => copyOut(pgnText(), 'PGN'));
        $('an_export')?.addEventListener('click', (e) => exportPosition(e.currentTarget));
        $('an_match_run')?.addEventListener('click', () => runMatch());
        $('an_match_stop')?.addEventListener('click', () => stopMatch());
        $('an_match_copy')?.addEventListener('click', () => copyOut($('an_match_pgn')?.value || '', 'PGN'));
        // a unit switch moves the number too: 8 plies means nothing as 8 milliseconds. The bounds
        // follow the unit and are runMatch's own clamps, so the stepper never offers a depth of 50
        // that would be played at 40.
        $('an_match_kind')?.addEventListener('change', (e) => {
            const v = $('an_match_value');
            if (!v) return;
            const depth = e.target.value === 'depth';
            v.min = depth ? '1' : '10';
            v.max = String(depth ? AN_DEPTH_MAX : MATCH_MAX_MS);
            v.value = depth ? '8' : '500';
        });
        document.addEventListener('keydown', onKey);
        // The page loader has no onLeave hook, so the route is the teardown signal: the moment the
        // hash is not ours, stop searching and free both engines.
        const onRoute = () => {
            if (location.hash.startsWith('#analysis')) return;
            teardown();
            document.removeEventListener('keydown', onKey);
            window.removeEventListener('hashchange', onRoute);
        };
        window.addEventListener('hashchange', onRoute);
        syncBandRow();
        syncTimeUi();
        loadStart();
        watchBoardSize();
        requestAnimationFrame(() => { buildBoard(); render(); });
        // after the stored values are in the form (the same wait anWarn uses above)
        setTimeout(() => applyGame(true), 300);
    }
}

// SHOGI AND XIANGQI ARE NOT CHESS VARIANTS HERE. chess.js cannot hold a 9x9 or 9x10 board, so they
// do not go through newChess/the tree/the match at all: large-board.js draws its own board and asks
// the large Fairy build for everything rules-related. Switching to one stands the whole chess side
// down (searches, engines, human model); switching back rebuilds it the way an engine change does.
function largeGame() { const g = String(cfg('an_game') || 'chess'); return g === 'chess' ? '' : g; }
function largeOpts() {
    const depth = String(cfg('an_limit_kind')) === 'depth'
        ? Math.max(1, Math.min(AN_DEPTH_MAX, +cfg('an_depth') || CFG.an_depth)) : 0;
    const secs = +cfg('an_time');
    return {...engineOpts(), depth, secs: secs >= AN_INFINITE ? 0 : secs};
}
function applyGame(initial) {
    const g = largeGame();
    $('an-form')?.classList.toggle('an-large-on', !!g);
    if (g) {
        stopMatch();
        // through the analysis queue, like reloadEngine: a search still starting must finish
        // starting before its engine goes, or it lands on a disposed one
        analyseChain = analyseChain.then(async () => {
            await stopSearch();
            if (engine) { try { engine.dispose?.(); } catch (e) { /* */ } engine = null; }
            if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
            if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        }, () => {});
        // A human build already loading runs on humanChain, not analyseChain: the dispose above found
        // `human` still null and the net was assigned afterwards (ANALYSIS-6). Queued behind it, this
        // one sees what it landed.
        humanChain = humanChain.then(() => {
            if (largeGame() && human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        }, () => {});
        bandRun++;   // see reloadHuman
        showLargeGame(g, largeOpts);
    } else if (!initial) {
        hideLargeGame();
        requestAnimationFrame(() => { buildBoard(); render(); });
        // the human model rebuilds itself on the first position it is asked about (ensureHuman)
        reloadEngine2();
        reloadEngine();
    }
}

function onKey(e) {
    if (!$('an_board') || /input|textarea|select/i.test(e.target?.tagName || '')) return;
    // the chess board is only HIDDEN under shogi/xiangqi, so the keys stepped and played moves into
    // a line nobody could see (audit 3.1.328 ANALYSIS-7)
    if (largeGame()) return;
    if (e.key === 'ArrowLeft') { go(cursor - 1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { go(cursor + 1); e.preventDefault(); }
    // Space plays the engine's first choice. Read off the rendered row rather than the last
    // evaluation object: the rows are already filtered to moves that are legal HERE, so a stale
    // line arriving from the previous position cannot be played by accident. Default is prevented
    // only when there was a move to play, so space still scrolls while the engine is thinking.
    else if (e.key === ' ' || e.code === 'Space') {
        const uci = topEngineUci();
        if (uci) { playUci(uci); e.preventDefault(); }
    }
}

function topEngineUci() {
    return $('an_engine_lines')?.querySelector('.an-lrow[data-uci]')?.dataset.uci || '';
}

// Every engine as an option, after `head`; a native one whose host is not installed is greyed out.
function fillEngineSelect(sel, head = '') {
    sel.innerHTML = head + ENGINES.map(e => `<option value="${e.id}">${e.label}</option>`).join('');
    for (const e of ENGINES.filter(x => x.kind === 'native')) {
        nativeHostAvailable(e.id).then(ok => {
            const opt = [...sel.options].find(o => o.value === e.id);
            if (opt && !ok) { opt.disabled = true; opt.text = `${e.label} (not installed)`; }
        });
    }
}

function fillSelects() {
    const es = $('an_engine_select');
    if (es && !es.options.length) fillEngineSelect(es);
    const vs = $('an_variant_select');
    if (vs && !vs.options.length) {
        vs.innerHTML = AN_VARIANTS.map(([id, label]) => `<option value="${id}">${label}</option>`).join('');
    }
    const e2 = $('an_engine2_select');
    if (e2 && !e2.options.length) fillEngineSelect(e2, '<option value="">Off</option>');
    // the match offers exactly what the analysis can run
    for (const [id, dflt] of [['an_match_a', cfg('an_engine')], ['an_match_b', 'stockfish-11-hce']]) {
        const ms = $(id);
        if (!ms || ms.options.length) continue;
        fillEngineSelect(ms);
        ms.value = ENGINES.some(e => e.id === dflt) ? dflt : ENGINES[0].id;
    }
    const hs = $('an_human_select');
    if (hs && !hs.options.length) {
        hs.innerHTML = '<option value="maia">Maia 1</option>'
                     + '<option value="maia2">Maia 2</option>'
                     + '<option value="maia3">Maia 3</option>'
                     + '<option value="">Off</option>';
    }
    const bs = $('an_band_select');
    if (bs && !bs.options.length) bs.innerHTML = bandChoices().map(b => `<option value="${b}">${b}</option>`).join('');
}

// Maia 3 is one net with a rating dial, so it offers the whole range in 100s; Maia 1 offers the
// bands it actually ships as nets.
function bandChoices() {
    return takesRating(cfg('an_human')) ? ratingSteps(cfg('an_human')) : MAIA_BANDS.slice();
}

// The readout is JUST THE NUMBER, at the row's right edge -- the same shape as every other slider
// row in the extension (user call 2026-08-25; the sentence readout and a value bubble both went).
// The infinite notch reads as the one number that says it honestly. One readout, two sliders --
// only the active kind's slider is visible, so the row cannot show a number the search is not using.
function syncTimeUi() {
    const kind = String(cfg('an_limit_kind') || 'time');
    const t = $('an_time_range'), d = $('an_depth_range'), out = $('an_time_unit');
    t?.classList.toggle('hidden', kind === 'depth');
    d?.classList.toggle('hidden', kind !== 'depth');
    if (kind === 'depth') {
        if (!d) return;
        const plies = Math.max(1, Math.min(AN_DEPTH_MAX, +d.value || CFG.an_depth));
        if (out) out.textContent = String(plies);
        d.style.setProperty('--fill', `${((plies - 1) / (AN_DEPTH_MAX - 1)) * 100}%`);
        return;
    }
    if (!t) return;
    const secs = Math.max(1, Math.min(AN_INFINITE, +t.value || AN_INFINITE));
    if (out) out.textContent = secs >= AN_INFINITE ? '∞' : `${secs}s`;
    t.style.setProperty('--fill', `${((secs - 1) / (AN_INFINITE - 1)) * 100}%`);
}

function syncBandRow() {
    const row = $('an_band_row'), bs = $('an_band_select');
    if (!row || !bs) return;
    // the Maia nets are standard chess only -- in a variant the whole human column stands down
    row.style.display = (cfg('an_human') && anVariant() === 'chess') ? '' : 'none';
    const want = bandChoices();
    if ([...bs.options].map(o => o.value).join() !== want.join()) {
        const keep = bs.value;
        bs.innerHTML = want.map(b => `<option value="${b}">${b}</option>`).join('');
        bs.value = want.includes(keep) ? keep : '1500';
        setCfg('an_band', bs.value);
    }
}

// ---- loading ------------------------------------------------------------------------------------

function status(text, kind) {
    const el = $('an_status');
    if (!el) return;
    el.textContent = text;
    el.className = 'an-status' + (kind ? ` an-${kind}` : '');
}

function loadStart() {
    const c = newChess();
    treeRoot = mkNode(c.fen(), c.turn(), null, null, null,
                      {holdings: {w: '', b: ''}, promoted: '', checksLeft: {w: 3, b: 3}});
    treeNode = treeRoot;
    relinkLine();
    evalCache.clear(); evalCache2.clear(); humanCache.clear(); bandCache.clear();
    buildBoard();
    renderMoves();
    renderPockets();
    status('');
    go(0);
}

// lichess/PGN variant names -> this chess.js's ids. Unknown names load as standard with a note,
// which is what the page did for every variant before this existed.
const PGN_VARIANTS = {
    'standard': 'chess', 'chess960': 'fischerandom', 'fischerandom': 'fischerandom',
    'fischerrandom': 'fischerandom', 'crazyhouse': 'crazyhouse', 'three-check': '3check',
    'threecheck': '3check', 'three check': '3check', 'king of the hill': 'kingofthehill',
    'kingofthehill': 'kingofthehill', 'antichess': 'antichess', 'giveaway': 'antichess',
    'atomic': 'atomic', 'horde': 'horde', 'racing kings': 'racingkings', 'racingkings': 'racingkings',
    // the panel's own Copy PGN writes its config ids; "chess" and "3check" were missing, so its
    // Three-check games loaded as standard and its standard games under whatever variant the board
    // was on (audit 3.1.330 ANALYSISA-1). lichess's custom-start games are standard rules too.
    'chess': 'chess', '3check': '3check', 'from position': 'chess',
};

function setVariant(v) {
    if (anVariant() === v) return;
    setCfg('an_variant', v);
    const sel = $('an_variant_select');
    if (sel) sel.value = v;
    onVariantChange(true);
}

// A variant change is a rules change: every cached answer is about a different game now. The engine
// is reloaded (it needs the new UCI_Variant / UCI_Chess960), and an engine that cannot play the
// variant is switched to the one that can rather than silently analysing the wrong game -- Fairy
// answers an unknown variant by staying on the previous one, which is the failure mode the offscreen
// loader exists to catch.
function onVariantChange(quiet) {
    let v = anVariant();
    // The notes are written AFTER loadFromInput: every one of its branches sets its own status line
    // synchronously ("Position loaded.", "Loaded N moves.", or '' for the start position), so a note
    // set before it never painted and the engine swap was silent (audit 3.1.329 ANALYSIS-3).
    const notes = [];
    const name = (id) => (AN_VARIANTS.find(x => x[0] === id) || [id, id])[1];
    // A GAME IN THE BOX TAGGED WITH ITS OWN VARIANT DECIDES THE RULES: loadFromInput below switches
    // straight back to it. Settled here, before the engine swaps: a pick it overrode swapped the
    // engine for rules that never took effect (Fairy kept on a Standard game, the user's engine gone)
    // and its notes named them ("only it plays crazyhouse" over a standard board) (audit 3.1.330
    // ANALYSISA-3, REGRESS-1). Same lookup as loadFromInput: an unknown tag loads as standard.
    const tag = /\[Variant\s+"([^"]+)"\]/.exec($('an_pgn')?.value || '')?.[1];
    const forced = tag ? (PGN_VARIANTS[tag.trim().toLowerCase()] || 'chess') : null;
    if (forced && forced !== v) {
        notes.push(`The game in the box is tagged [Variant "${tag}"], so it is analysed as ${name(forced)}; clear the box to analyse ${name(v)}.`);
        v = forced;
        setCfg('an_variant', v);
        const sel = $('an_variant_select');
        if (sel) sel.value = v;
    }
    if (FAIRY_ONLY.includes(v)) {
        if (cfg('an_engine') !== FAIRY_ENGINE) {
            setCfg('an_engine', FAIRY_ENGINE);
            const es = $('an_engine_select');
            if (es) es.value = FAIRY_ENGINE;
            // the label, not the config id ('3check' -> 'Three-check'), as the notes beside this one do (audit 3.1.333 ANALYSIS-7)
            if (!quiet) notes.push(`Engine switched to Fairy-Stockfish: only it plays ${name(v)}.`);
        }
        if (cfg('an_engine2') && cfg('an_engine2') !== FAIRY_ENGINE) {
            setCfg('an_engine2', '');
            const e2 = $('an_engine2_select');
            if (e2) e2.value = '';
        }
    }
    // The Chess960 swap note is given even on a quiet change: the Engine select keeps showing the
    // native engine while the column runs the WASM build, so this line is the only sign of the swap.
    // A pasted PGN with [Variant "Chess960"] comes through here quietly and swapped silently.
    for (const k of ['an_engine', 'an_engine2']) {
        const note = swapNote(cfg(k));
        if (note) notes.push(note);
    }
    syncBandRow();
    if (v !== 'chess' && human) reloadHuman();   // frees the net the variant cannot use (ANALYSIS-4)
    reloadEngine2();
    reloadEngine();   // clears the eval caches and re-analyses via go(cursor)
    loadFromInput();  // reload whatever is in the box under the new rules (empty box = start position)
    if (notes.length) {
        // the load's own line (and its error colour) is kept after the notes, not replaced
        const el = $('an_status');
        const kind = / an-(\w+)$/.exec(el?.className || '')?.[1];
        status([...notes, el?.textContent || ''].filter(Boolean).join(' '), kind);
    }
}

// The Engine and Second-engine selects apply the rule onVariantChange applies: under a Fairy-only
// variant a mainline Stockfish gets no UCI_Variant (offscreen sets it for the Fairy builds only) and
// reads the pocket / check-counter FEN as standard chess, or dies on it (audit 3.1.332 ANALYSIS-1).
// A refused pick is put back to `fallback` (Fairy for the first engine, none for the second) and the
// note is returned; '' when the pick stands.
function refuseFairyOnly(key, fallback) {
    const v = anVariant(), id = cfg(key);
    if (!id || id === FAIRY_ENGINE || !FAIRY_ONLY.includes(v)) return '';
    setCfg(key, fallback);
    const sel = $(key + '_select');
    if (sel) sel.value = fallback;
    // "(WASM)": the native Fairy host is refused here too, and the note named it as the only engine
    // that plays the variant (audit 3.1.333 ANALYSIS-3)
    return MephistoI18n.t('an.fairy_only_pick', 'Only Fairy-Stockfish (WASM) plays {variant}; {engine} was not loaded.',
        {variant: (AN_VARIANTS.find(x => x[0] === v) || [v, v])[1], engine: ENGINES.find(e => e.id === id)?.label || id});
}

// The line for an engine engineFor() swaps on this board, '' for one it runs as picked. Given on a
// variant change and on an Engine pick alike (audit 3.1.330 ANALYSISA-4).
function swapNote(id) {
    const use = engineFor(id);
    return use === id ? '' : `${ENGINES.find(e => e.id === id)?.label || id} cannot castle in Chess960; using ${ENGINES.find(e => e.id === use)?.label || use} here.`;
}

// One box takes either: a FEN is placement data followed by a side to move, anything else is a game.
function loadFromInput() {
    const text = ($('an_pgn')?.value || '').trim();
    if (!text) return loadStart();
    // An unknown tag's warning is put IN FRONT of the load's own line: written on its own it was
    // overwritten by "Loaded N moves." in this same call, so nothing said the tag was not understood
    // (audit 3.1.330 ANALYSISA-1).
    let warn = '';
    const say = (t, kind) => status(warn ? `${warn} ${t}`.trim() : t, warn ? 'err' : kind);
    try {
        // a [Variant] tag decides the rules BEFORE anything is replayed -- a Crazyhouse game read
        // under standard rules dies on its first drop, which is exactly the game this page could
        // not open before
        const tagged = /\[Variant\s+"([^"]+)"\]/.exec(text);
        if (tagged) {
            const known = PGN_VARIANTS[tagged[1].trim().toLowerCase()];
            // an unknown tag (the panel's Duck, Seirawan, ...) is loaded as standard for real: it
            // fell through to the board's current variant, a Crazyhouse board replaying a standard
            // game with pockets filling (audit 3.1.330 ANALYSISA-1)
            const v = known || 'chess';
            if (v !== anVariant()) {
                setCfg('an_variant', v);
                const sel = $('an_variant_select');
                if (sel) sel.value = v;
                onVariantChange(true);
                return;    // onVariantChange re-enters loadFromInput under the new rules
            }
            if (!known) warn = `Variant "${tagged[1]}" is not one this board can play -- loading as standard.`;
        }
        if (/^[rnbqkpRNBQKP1-8/~]+(\[[a-zA-Z]*\])?\s+[wb]\s/.test(text)) {
            let {holdings, promoted, fen: fenText} = liftHoldings(text);
            const parts = fenText.split(/\s+/);
            // chess.js does NOT reliably throw on junk, so the shape is checked before it is handed over
            if ((parts[0] || '').split('/').length !== 8 || parts.length < 4) {
                throw new Error('that does not look like a FEN');
            }
            let checksLeft = {w: 3, b: 3};
            if (anVariant() === '3check') ({left: checksLeft, fen: fenText} = threeCheckCounts(fenText));
            const c = newChess(fenText);
            checkStartPos(c, parts[0]);
            treeRoot = mkNode(c.fen(), c.turn(), null, null, null,
                              {holdings, promoted, checksLeft});
            treeNode = treeRoot;
            say('Position loaded.');
        } else {
            const game = Core.parsePgn(text)[0];
            if (!game) throw new Error('no game found in that text');
            let start = game.startFen || undefined, checksLeft = {w: 3, b: 3}, holdings = {w: '', b: ''}, promoted = '';
            if (start) ({holdings, promoted, fen: start} = liftHoldings(start));
            if (start && anVariant() === '3check') ({left: checksLeft, fen: start} = threeCheckCounts(start));
            const c = newChess(start);
            // a [FEN] start is the same pasted position the FEN branch checks, and went to the engine
            // unchecked (audit 3.1.331 ANALYSIS-1)
            if (start) checkStartPos(c, start.split(/\s+/)[0]);
            // Built in a local and adopted only once every move replayed: assigned up front, a failed
            // load left treeRoot on the partial game while the board and `positions` kept the old one,
            // and the next move-list redraw showed the wreck (audit 3.1.330 follow-up L40).
            const root = mkNode(c.fen(), c.turn(), null, null, null,
                                {holdings, promoted, checksLeft});
            let at = root;
            for (const rec of game.moves) {
                const san = typeof rec === 'string' ? rec : rec.san;
                // chess.js THROWS on an illegal SAN ("Invalid move: X") rather than returning null, so
                // the page's own line never showed (follow-up L41); either way it is this message
                let mv = null;
                try { mv = san.includes('@') ? playDrop(c, san) : c.move(san); } catch (e) { /* illegal here */ }
                if (!mv) throw new Error(`illegal move in the PGN: ${san}`);
                const child = mkNode(c.fen(), c.turn(), mv.san, uciOfMove(mv), at, nodeExtras(at, mv));
                at.children.push(child);
                at = child;
            }
            treeRoot = root;
            treeNode = treeRoot;
            // the parser is lenient by design, so say what it understood rather than loading a
            // half-copied game silently
            let n = 0;
            for (let x = treeRoot; x.children[0]; x = x.children[0]) n++;
            // n counts plies (half-moves); the page counts moves as Math.ceil(plies / 2) elsewhere (audit 3.1.333 ANALYSIS-5)
            const moves = Math.ceil(n / 2);
            say(n === 0 ? 'No moves were understood in that text.'
                 : n < 3 ? `Only ${moves} move${moves === 1 ? '' : 's'} understood -- check the text.`
                 : `Loaded ${moves} moves.`, n === 0 ? 'err' : undefined);
        }
    } catch (e) {
        return say(String(e.message || e), 'err');
    }
    relinkLine();
    evalCache.clear(); evalCache2.clear(); humanCache.clear(); bandCache.clear();
    buildBoard();
    renderMoves();
    renderPockets();
    go(cursor);
}

// A pasted start position has to be one a game can reach. An impossible one was accepted with
// "Position loaded." and handed to the engine, which either sat on "thinking…" (an empty board) or
// can be wedged by it (more than 32 pieces). The side NOT to move standing in check is the same
// kind: Stockfish rejects it and its process exits, the wasm build crashes out of bounds, and the
// column then read "thinking…" for every later position too -- the guard popup.js has for a
// scraped board (audit 3.1.331 ANALYSIS-1). Antichess kings are not royal and atomic kings that
// touch may stand "attacked", so those two skip the en-prise test. `placement` is the board field
// with any pockets and promoted marks already lifted.
function checkStartPos(c, placement) {
    const v = anVariant();
    if (['chess', 'fischerandom'].includes(v)) {
        const n = (re) => (placement.match(re) || []).length;
        const ranks = placement.split('/');
        if (n(/K/g) !== 1 || n(/k/g) !== 1) throw new Error('each side needs exactly one king');
        if (n(/[PNBRQK]/g) > 16 || n(/[pnbrqk]/g) > 16 || n(/P/g) > 8 || n(/p/g) > 8) throw new Error('too many pieces for a chess position');
        if (/[Pp]/.test(ranks[0] + ranks[7])) throw new Error('a pawn cannot stand on the first or last rank');
    }
    if (v !== 'antichess' && v !== 'atomic' && c._isKingAttacked(c.turn() === 'w' ? 'b' : 'w')) {
        throw new Error(MephistoI18n.t('an.err_king_en_prise',
            'the side not to move is in check, so this position cannot happen -- check whose turn it is'));
    }
}

// a drop's identity is its SAN ('P@e5'); a normal move's is from+to+promotion
function uciOfMove(mv) {
    return mv.san?.includes('@') ? mv.san.replace(/[+#]$/, '')
         : mv.from + mv.to + (mv.promotion || '');
}

// A crazyhouse drop played by the rules. This chess.js plays ANY drop: onto an occupied square (the
// king's included), a pawn onto the first or last rank, and a drop that leaves the mover's own king
// in check. Such a drop was played and sent to Fairy, which then offered the king capture as its
// best move (audit 3.1.331 ANALYSIS-2). Returns the move, or null when the drop is not legal -- the
// board `c` is spent then, every caller discards it.
function playDrop(c, san) {
    const sq = /@([a-h][1-8])/.exec(san)?.[1];
    const side = c.turn();
    if (!sq || c.get(sq)) return null;
    if ((san[0] === '@' || san[0].toLowerCase() === 'p') && /[18]$/.test(sq)) return null;
    const mv = c.move(san);
    return mv && !c._isKingAttacked(side) ? mv : null;
}

// The node state a move carries forward: crazyhouse pockets + promoted squares, three-check counts.
// Cheap for every other variant -- the parent's values ride along untouched.
function nodeExtras(parent, mv) {
    const v = anVariant();
    const out = {};
    if (v === 'crazyhouse') {
        let {w, b} = parent.holdings || {w: '', b: ''};
        let promoted = parent.promoted || '';
        const squares = promoted ? promoted.split(',').filter(Boolean) : [];
        const drop = mv.san?.includes('@');
        if (drop) {
            const type = mv.san[1] === '@' ? mv.san[0].toLowerCase() : 'p';
            if (mv.color === 'w') w = w.replace(type, '');
            else b = b.replace(type, '');
        } else {
            if (mv.captured) {
                // a captured PROMOTED piece goes back to the pocket as the pawn it once was
                const capSq = mv.flags?.includes?.('e') || (mv.flags & 8)   // ep: the pawn is not on `to`
                    ? mv.to[0] + (mv.color === 'w' ? '5' : '4') : mv.to;
                const wasPromoted = squares.includes(capSq);
                const type = wasPromoted ? 'p' : mv.captured;
                if (mv.color === 'w') w += type; else b += type;
                if (wasPromoted) squares.splice(squares.indexOf(capSq), 1);
            }
            // the promoted mark travels with its piece, and a promotion creates one
            const fromIdx = squares.indexOf(mv.from);
            if (fromIdx >= 0) { squares.splice(fromIdx, 1); squares.push(mv.to); }
            if (mv.promotion) squares.push(mv.to);
        }
        out.holdings = {w, b};
        out.promoted = squares.join(',');
    }
    if (v === '3check') {
        const c = {...(parent.checksLeft || {w: 3, b: 3})};
        if (/[+#]$/.test(mv.san || '')) {
            // the MOVER gave the check: their remaining count goes down
            if (mv.color === 'w') c.w = Math.max(0, c.w - 1); else c.b = Math.max(0, c.b - 1);
        }
        out.checksLeft = c;
    }
    return out;
}

// The line as it stands, ready to paste somewhere else. A line that did not start from the initial
// position carries the FEN tags, or it is not the same game when it is read back.
// THE FULL FEN EVERYWHERE IT LEAVES THE PAGE. chess.js fen() carries no crazyhouse pockets and no
// three-check counts; only engineFen() adds them, so Copy FEN, the export and this [FEN] tag all
// described a different position (audit 3.1.328 ANALYSIS-3).
function fullFen(pos) { return pos ? engineFen(pos) : ''; }

function pgnText() {
    const start = positions[0]?.fen;
    const body = [];
    for (let i = 1; i < positions.length; i++) {
        // numbered from the start FEN (Core.plyMove): a line from a Black-to-move position is 1... e5
        const {num, white} = Core.plyMove(start, i - 1);
        if (white) body.push(`${num}.`);
        else if (i === 1) body.push(`${num}...`);
        body.push(positions[i].san || '');
    }
    const varTag = anVariant() !== 'chess'
        ? `[Variant "${(AN_VARIANTS.find(v => v[0] === anVariant()) || ['', ''])[1]}"]\n` : '';
    const startFull = fullFen(positions[0]);
    const initialFull = fullFen({fen: newChess().fen(), holdings: {w: '', b: ''}, checksLeft: {w: 3, b: 3}});
    const tags = (start && startFull !== initialFull)
        ? `${varTag}[SetUp "1"]\n[FEN "${startFull}"]\n\n` : (varTag ? varTag + '\n' : '');
    return (tags + body.join(' ')).trim();
}

async function copyOut(text, what) {
    if (!text) return status(`There is no ${what} to copy yet.`, 'err');
    try {
        await navigator.clipboard.writeText(text);
        status(`${what} copied.`);
    } catch (e) { status(`Could not copy the ${what}: ${e.message || e}`, 'err'); }
}

// ---- export ---------------------------------------------------------------------------------
// THE POSITION, NOT A PICTURE OF IT. A screenshot of the chart is the thing people actually send,
// and it cannot be read back: no FEN, no PGN, no numbers. This writes one self-contained file --
// the board as it stands, the line that got here, the chart, and the table behind the chart --
// with the stylesheets inlined and the pieces embedded, the same shape the review page exports in.
// No scripts, nothing to fetch, opens anywhere.

const AN_EXPORT_CSS = ['/src/options/options.css', '/src/options/pages/analysis/analysis.css',
                       '/lib/chessboard/chessboard.min.css'];

const AN_EXPORT_RESET = `
  html, body { margin: 0; padding: 0; }
  body { padding: 28px 22px 40px; }
  header, main, footer { padding-left: 0 !important; }
  main > .container { width: 100%; max-width: 1100px; margin: 0 auto; }
  .an-board-wrap { width: max-content; aspect-ratio: auto; }
  .an-board { width: auto; height: auto; }
  .an-export-grid { display: grid; grid-template-columns: max-content 1fr; gap: 28px; align-items: start; }
  @media (max-width: 820px) { .an-export-grid { grid-template-columns: 1fr; } }
  .an-export-fen { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
                   word-break: break-all; color: var(--mp-dim); }
  .an-export-t { border-collapse: collapse; font-size: 12.5px; margin-top: 10px; }
  .an-export-t th, .an-export-t td { border: 1px solid var(--mp-line); padding: 3px 8px; text-align: right;
                                     font-variant-numeric: tabular-nums; }
  .an-export-t th:first-child, .an-export-t td:first-child { text-align: left;
                                     font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .an-band-tip { display: none; }
`;

async function inlineText(path) {
    try {
        const r = await fetch(chrome.runtime.getURL(path.replace(/^\//, '')));
        return r.ok ? await r.text() : '';
    } catch (e) { return ''; }
}

async function inlineImage(url) {
    try {
        const r = await fetch(url);
        if (!r.ok) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(bin)}`;
    } catch (e) { return null; }
}

// The chart's numbers as a table: a reader with the picture can see the shape, and a reader with
// this can check it, quote it, or paste it somewhere else.
function exportBandTable(bands) {
    if (!bands?.series?.length) return '';
    const {steps, series} = bands;
    const head = `<tr><th>Rating</th>${series.map(s => `<th>${esc(s.san)}</th>`).join('')}</tr>`;
    const rows = steps.map((b, i) =>
        `<tr><td>${esc(b)}</td>${series.map(s => `<td>${(s.ys[i] * 100).toFixed(1)}%</td>`).join('')}</tr>`).join('');
    return `<table class="an-export-t">${head}${rows}</table>`;
}

// The chart only describes this position if it was swept for it, by the model now chosen. Otherwise
// a step before the sweep ended, or the model switched off, exported the previous position's numbers
// under this FEN.
function bandsFor(pos) {
    return lastBands?.pos?.fen === pos.fen && lastBands.kind === cfg('an_human') ? lastBands : null;
}

async function exportPosition(btn) {
    const pos = positions[cursor];
    if (!pos) return;
    const label = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Building…'; }
    try {
        const css = (await Promise.all(AN_EXPORT_CSS.map(inlineText))).join('\n') + AN_EXPORT_RESET;
        const bands = bandsFor(pos);
        const wrap = document.createElement('div');
        wrap.innerHTML = `<div class="an-export-grid">`
            // the pockets are part of a crazyhouse position, so they go into the picture too
            + `<div>${[$('an_pocket_top'), document.querySelector('.an-boardrow'), $('an_pocket_bottom')]
                .filter(el => el && !el.classList.contains('hidden')).map(el => el.outerHTML).join('')}</div>`
            + `<div>${bands ? $('an_bands_wrap')?.outerHTML || '' : ''}</div></div>`;
        wrap.querySelectorAll('.an-hit, .an-band-cursor, .tooltipped .info-tooltip').forEach(el => el.remove());

        // the pieces are extension URLs, which mean nothing outside this browser
        const seen = new Map();
        for (const img of [...wrap.querySelectorAll('img[src]')]) {
            if (!seen.has(img.src)) seen.set(img.src, await inlineImage(img.src));
            const data = seen.get(img.src);
            if (data) img.src = data; else img.remove();
        }

        const human = cfg('an_human') ? humanLabel(cfg('an_human')) : 'off';
        const pgn = pgnText();
        const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Position - ${esc(pos.fen.split(' ')[0].slice(0, 24))}</title>
<style>${css}</style>
</head><body><main><div class="container">
<h3 class="set-h">Position</h3>
${wrap.innerHTML}
<h3 class="set-h">FEN</h3>
<p class="an-export-fen">${esc(fullFen(pos))}</p>
${pgn ? `<h3 class="set-h">Moves</h3><p class="an-export-fen">${esc(pgn)}</p>` : ''}
${bands ? `<h3 class="set-h">How often each move is played, by rating</h3>
<p class="an-status">Human model: ${esc(human)}. Each figure is that move's share of ALL legal moves at
 that rating, so a row summing to under 100% is the rest of the moves, not a rounding error.</p>
${exportBandTable(bands)}` : ''}
<p class="an-status">Written by the Mephisto Chess Extension. Everything in this file was computed on the
 machine that wrote it; nothing was uploaded.</p>
</div></main></body></html>`;

        const url = URL.createObjectURL(new Blob([html], {type: 'text/html'}));
        const a = document.createElement('a');
        a.href = url;
        a.download = `position-${pos.fen.split(' ')[0].replace(/\W+/g, '').slice(0, 24)}.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        status('Position exported.');
    } catch (e) {
        status('Could not build the export: ' + (e.message || e), 'err');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = label; }
    }
}

async function pasteFromClipboard() {
    try {
        const text = (await navigator.clipboard.readText() || '').trim();
        if (!text) return status('The clipboard is empty.', 'err');
        $('an_pgn').value = text;
        loadFromInput();
    } catch (e) { status('Could not read the clipboard: ' + (e.message || e), 'err'); }
}

// ---- the engines --------------------------------------------------------------------------------

function engineOpts() {
    return {
        variant: anVariant(),
        // both transports stream through startInfinite now; these are only the analyse() fallback
        limitKind: 'depth',
        limitValue: 22,
        multipv: Math.max(1, +cfg('an_lines')),
        threads: Math.max(1, +cfg('an_threads')),
        hash: Math.max(16, +cfg('an_hash')),
    };
}

// ONE ENGINE, EVEN WHEN TWO CALLERS ASK AT ONCE (user report 2026-08-15: "it breaks and cannot
// search after a single move, sometimes"). The check-then-await here was re-entrant: loading the
// first engine takes seconds, and a move played inside that window ran the whole function a second
// time, so TWO engines were built. Whichever finished last became `engine`; the other one was left
// searching with nothing pointing at it -- unstoppable, undisposable, and still feeding the old
// position's lines into the live callback, which is why the page showed a depth but never a move.
// Serialising the builder is the whole fix: the second caller waits and gets the first one's engine.
// CHESS960 RUNS ON WASM. The native hosts build a non-960 python-chess board, which drops every
// castling right that is not a corner rook with the king on e1/e8, so a native engine analysed the
// same placement with castling gone, and said nothing (audit 3.1.328 ANALYSIS-4; the match already
// refuses the pair). The WASM build of the same engine plays 960 through UCI_Chess960. Resolved per
// build, not saved: back on standard chess the stored pick is used again.
const NATIVE_960_WASM = {'sf19-native': 'stockfish-19-nnue', 'sf18-native': 'stockfish-18-nnue',
                         'sf11-native': 'stockfish-11-hce', 'fairy-native': 'fairy-stockfish-14-nnue'};
function engineFor(id) {
    if (!id || anVariant() !== 'fischerandom' || ENGINES.find(e => e.id === id)?.kind !== 'native') return id;
    return NATIVE_960_WASM[id] || 'stockfish-19-nnue';
}

let engineChain = Promise.resolve();
function ensureEngine() {
    engineChain = engineChain.then(buildEngine, buildEngine);
    return engineChain;
}
async function buildEngine() {
    if (engine) return engine;
    const gen = pageGen;
    const e = makeEngine(engineFor(cfg('an_engine')), engineOpts(), 'analysis');
    await e.start();
    if (leftDuringLoad(gen, e)) return null;
    if (cfg('an_wdl')) e.send?.('setoption name UCI_ShowWDL value true');
    engine = e;
    return engine;
}

// THE SECOND ENGINE, side by side. The page contrasted an engine with a human model; contrasting
// two ENGINES answers a different question -- does the 15MB net see what the 112MB one sees --
// which is the thing to settle before trusting the small one in a game. Same serialisation
// discipline as the first engine and for the same measured reasons; its own client id, its own
// cache, its own column, and the SAME budget -- one slider, both searches.
let engine2 = null;
let liveSearch2 = null;
let evalCache2 = new Map();
let engine2Chain = Promise.resolve();
function ensureEngine2() {
    engine2Chain = engine2Chain.then(buildEngine2, buildEngine2);
    return engine2Chain;
}
async function buildEngine2() {
    if (!cfg('an_engine2')) return null;
    if (engine2) return engine2;
    const gen = pageGen;
    const e = makeEngine(engineFor(cfg('an_engine2')), engineOpts(), 'analysis-b');
    await e.start();
    if (leftDuringLoad(gen, e)) return null;
    if (cfg('an_wdl')) e.send?.('setoption name UCI_ShowWDL value true');
    engine2 = e;
    return engine2;
}
function reloadEngine2(rerun = true) {
    evalCache2.clear();
    analyseChain = analyseChain.then(async () => {
        await stopSearch();
        if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
    }, () => {});
    const col = $('an_engine2_col');
    if (col) col.classList.toggle('hidden', !cfg('an_engine2'));
    if (rerun) go(cursor);
}

// Same shape, same reason: humanFor() is called without being awaited, so two of them overlap freely.
// THE GENERATION OF THE ASK, not of the build. buildHuman read pageGen when its turn came, so a
// build queued before the page was left ran under the new generation, passed leftDuringLoad, and a
// Maia net loaded and stayed loaded behind Settings (audit 3.1.328 ANALYSIS-8).
let humanChain = Promise.resolve();
function ensureHuman(gen = pageGen) {
    humanChain = humanChain.then(() => buildHuman(gen), () => buildHuman(gen));
    return humanChain;
}
async function buildHuman(askedGen = pageGen) {
    if (askedGen !== pageGen) return null;
    const kind = cfg('an_human');
    if (!kind) return null;
    const band = String(cfg('an_band') || CFG.an_band);
    const key = `${kind}|${band}`;
    if (human && humanKey === key) return human;
    if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; }
    const gen = pageGen;
    const h = makeEngine(kind, {...engineOpts(), multipv: 5, maiaLevel: band}, 'analysis-human');
    await h.start();
    if (leftDuringLoad(gen, h)) return null;
    // Switched to a chess variant while it loaded: onVariantChange found no net to free yet, and
    // humanFor never asks for one under a variant, so it stayed loaded for the visit, unused (audit
    // 3.1.337 ANALYSIS-4; the same leak as 3.1.332 ANALYSIS-4 through the load race). Back on chess,
    // humanFor builds it again.
    if (anVariant() !== 'chess') { try { h.dispose?.(); } catch (e) { /* */ } return null; }
    human = h;
    humanKey = key;
    return human;
}

// Reload ONLY the analysis engine; the human model and its answers survive. The stop and the dispose
// go through the SAME queue as the searches: dropping an engine out of band could land between an
// analysis stopping the old search and starting the new one, which is the same wedge from the other
// side. (This runs more often than it looks: populating the form dispatches a change event per
// control, and four of those controls reload the engine.)
function reloadEngine() {
    evalCache.clear();
    analyseChain = analyseChain.then(async () => {
        await stopSearch();
        if (engine) { try { engine.dispose?.(); } catch (e) { /* */ } engine = null; }
    }, () => {});
    go(cursor);
}

// Reload ONLY the human model; the engine keeps thinking about the position it is on.
async function reloadHuman() {
    bandRun++;   // a sweep in flight is for the model being replaced (ANALYSIS-1)
    syncBandRow();
    humanCache.clear();
    bandCache.clear();
    // NO HUMAN NET UNDER SHOGI OR XIANGQI. Populating the form fires this (the human selects' change)
    // before applyGame stands the chess side down, so opening the page with one saved loaded the net
    // and ran a ratings sweep on the hidden chess board (audit 3.1.329 ANALYSIS-6). Switching back
    // to chess rebuilds it on the first position asked about.
    if (largeGame()) return;
    // NOR UNDER A CHESS VARIANT: the nets know standard chess only and humanFor answers null there, so
    // a saved Crazyhouse + Maia 3 loaded the 92MB net on every page open and kept it for the visit,
    // unused (audit 3.1.332 ANALYSIS-4). A loaded one is freed; back on chess, humanFor rebuilds it.
    if (anVariant() !== 'chess') {
        if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        if (positions[cursor]) renderHumanLines(positions[cursor], null);
        return;
    }
    // MAIA 3 IS ONE NET WITH A DIAL: a band change retunes the LIVE engine (SelfElo/OppoElo, the
    // same pair the sweep sends) instead of disposing it and reloading 92MB -- which is what the
    // panel has done since v3.1.280, and what this page did not. The rebuild was also the hang:
    // dial -> dispose -> everything queued behind the old engine waited forever.
    const dialKind = cfg('an_human');
    if (human && takesRating(dialKind) && String(humanKey || '').startsWith(`${dialKind}|`)) {
        const band = ratingFor(dialKind, cfg('an_band') || CFG.an_band);
        human.send(`setoption name SelfElo value ${band}`);
        human.send(`setoption name OppoElo value ${band}`);
        humanKey = `${dialKind}|${band}`;
        const pos = positions[cursor];
        if (!pos) return;
        renderHumanLines(pos, null);
        try {
            await humanFor(pos);
            // STEPPED AWAY MEANWHILE: analyseNow has drawn the new position and queued its sweep, and
            // renderBands(pos) here would bump bandRun, cancel that sweep and leave the old chart up
            // under the new board (audit 3.1.337 ANALYSIS-1).
            if (positions[cursor]?.fen !== pos.fen) return;
            render();
            renderBands(pos);
        } catch (e) { humanUnavailable(pos, e); }
        return;
    }
    if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
    const pos = positions[cursor];
    if (!pos) return;
    renderHumanLines(pos, null);
    try {
        const h = await ensureHuman();
        if (positions[cursor]?.fen !== pos.fen) return;   // stepped away during the load (ANALYSIS-1 above)
        if (!h) {
            renderHumanLines(pos, null);
            // Turned Off: the old model's rating chart and its pink arrow stayed up until the next
            // position, since only renderBands hides the chart and only renderArrows clears the arrow
            // (audit 3.1.331 ANALYSIS-3). Not when the page was left mid-load (kind still set): that
            // renderBands would start a sweep for a page nobody is on.
            if (!cfg('an_human')) { renderArrows(pos, evalCache.get(pos.fen), null); renderBands(pos); }
            return;
        }
        await humanFor(pos);
        if (positions[cursor]?.fen !== pos.fen) return;
        render();
        renderBands(pos);
    } catch (e) { humanUnavailable(pos, e); }
}

// teardown() bumps this. An engine whose start() was still loading when the page was left used to be
// assigned afterwards, past the dispose, and the queued analyseNow then ran `go infinite` on it
// behind a page nobody was looking at. A build that finishes in a later generation is disposed on
// arrival and hands back null.
let pageGen = 0;
function leftDuringLoad(gen, e) {
    if (gen === pageGen) return false;
    try { e.dispose?.(); } catch (err) { /* */ }
    return true;
}

function teardown() {
    pageGen++;
    bandRun++;   // ends a running sweep at its next band and every queued one before it builds (ANALYSIS-1/-8)
    if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null; }   // ANALYSIS-8
    hideLargeGame();
    stopMatch();
    stopSearch();
    if (engine) { try { engine.dispose?.(); } catch (e) { /* */ } engine = null; }
    if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
    if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
    boardResizeObs?.disconnect();
    boardResizeObs = null;
}

// Returns a promise: the next search must not start until this one has really finished, or its
// trailing info lines are read as the new position's (see startInfinite).
function stopSearch() {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    const live = [liveSearch, liveSearch2].filter(Boolean);
    liveSearch = liveSearch2 = null;
    const stops = [];
    for (const s of live) { try { stops.push(Promise.resolve(s.stop())); } catch (e) { /* */ } }
    return stops.length ? Promise.all(stops) : Promise.resolve();
}

// ---- stepping and analysing ---------------------------------------------------------------------

function go(ply) {
    if (!positions.length || match?.running) return;   // the match owns the board while it plays
    treeNode = positions[Core.clamp(ply, 0, positions.length - 1)];
    relinkLine();          // stepping BACK re-roots the forward tail on the mainline children
    render();
    renderPockets();
    analyseCurrent();
}

// jump to any node in the tree (a variation cell in the move list)
function goNode(n) {
    if (!n || match?.running) return;
    treeNode = n;
    relinkLine();
    render();
    renderMoves();         // the highlighted line may have changed shape
    renderPockets();
    analyseCurrent();
}

// ONE ANALYSIS AT A TIME. This is the whole of the "it cannot search after a move, sometimes" bug
// (user report 2026-08-15), and it is not about engines: it is about SEARCHES on one engine.
// analyseCurrent awaits before it starts anything, so two calls could both get past `await
// stopSearch()` -- the second sees liveSearch still null, because the first has not assigned it yet
// -- and both then call startInfinite on the same engine. The engine is already searching, so it
// IGNORES the second `position fen` (UCI: you must stop first), keeps thinking about the old
// position, and streams those lines into the new callback. Every one of them is illegal on the board
// in front of you, so the column filters them all out and says "thinking..." while the depth counter
// climbs happily -- 24, 27, 29, never restarting from 1, which is what gave it away.
// Serialising them means the second call really does stop the first search before starting its own.
let analyseChain = Promise.resolve();
function analyseCurrent() {
    // Queued under the page visit that asked for it. teardown only stops a build already in flight,
    // so a call still in this queue read the NEW pageGen and started `go infinite` behind Settings,
    // where the page keep-alive stopped the orphan guard from ever ending it.
    const gen = pageGen;
    const run = () => analyseNow(gen);
    analyseChain = analyseChain.then(run, run);
    return analyseChain;
}

async function analyseNow(gen) {
    if (gen !== pageGen) return;         // the page was left while this waited its turn
    if (match?.running) return;          // the match's engines are the only searches while it plays
    if (largeGame()) return;             // the chess board is hidden; large-board.js owns the engine
    const at = cursor;
    const pos = positions[at];
    if (!pos) return;
    const meta = $('an_engine_meta');
    if (meta) meta.textContent = 'thinking…';
    await stopSearch();                 // the previous search must be finished, not merely told to stop
    if (gen !== pageGen) return;
    let e;
    try { e = await ensureEngine(); } catch (err) {
        // The reason goes to the status line, and the column must stop claiming a search: an engine
        // that never started (a native host that is not installed) left "thinking…" up for good
        // while the status line already said why (3.1.321 audit F1).
        if (meta) meta.textContent = 'not running';
        const lines = $('an_engine_lines');
        if (lines) lines.innerHTML = '<div class="an-lrow"><span></span><span class="an-lval">not running</span><span></span></div>';
        return status(String(err.message || err), 'err');
    }
    if (!e) return;                      // the page was left while it loaded; it has been disposed
    // The POSITION, not just the index: playing a move truncates the line, so the same cursor value
    // can mean a different board a moment later and an index check would let the old search's lines
    // through as if they described this one.
    if (cursor !== at || positions[at]?.fen !== pos.fen) return;
    const secs = +cfg('an_time');
    // Depth mode caps the go command itself; the engine stops on its own and the meta line says so.
    // `res.depth` in the meta is read off the engine's info lines, so what the row reports is what
    // was actually searched, not what the slider claims.
    const wantDepth = String(cfg('an_limit_kind')) === 'depth'
        ? Math.max(1, Math.min(AN_DEPTH_MAX, +cfg('an_depth') || CFG.an_depth)) : 0;
    const meta1 = (res) => `depth ${res.depth}${res.nodes ? ` · ${(res.nodes / 1000).toFixed(0)}k` : ''}${res.done ? ' · done' : ''}`;
    // a column whose engine failed stops claiming a search (col: 'engine' | 'engine2')
    const notRunning = (col) => {
        const m = $(`an_${col}_meta`), l = $(`an_${col}_lines`);
        if (m) m.textContent = 'not running';
        if (l) l.innerHTML = '<div class="an-lrow"><span></span><span class="an-lval">not running</span><span></span></div>';
    };
    // the engine sees the node's FULL state -- crazyhouse pockets, three-check counts -- while the
    // page keeps keying its caches by the plain fen the board renders
    const search = e.startInfinite(engineFen(pos), pos.turn, (res) => {
        if (cursor !== at || positions[at]?.fen !== pos.fen) return;
        evalCache.set(pos.fen, res);
        renderEval(pos, res);
        renderEngineLines(pos, res);
        renderArrows(pos, res, humanCache.get(humanCacheKey(pos.fen)));
        const m = $('an_engine_meta');
        if (m) m.textContent = meta1(res);
    }, {depth: wantDepth, onError: (err) => {
        // a native search that failed (host error, crash, host gone) says so as a failed start does,
        // instead of leaving "thinking…" up with no reason (audit 3.1.331 ENGINES-2)
        if (cursor !== at || positions[at]?.fen !== pos.fen) return;
        notRunning('engine');
        status(String(err.message || err), 'err');
    }});
    liveSearch = search;
    if (cfg('an_engine2')) {
        try {
            const e2 = await ensureEngine2();
            if (e2 && cursor === at && positions[at]?.fen === pos.fen) {
                // the header still showed the previous position's depth (audit 3.1.333 ANALYSIS-2)
                const m2 = $('an_engine2_meta');
                if (m2) m2.textContent = 'thinking…';
                liveSearch2 = e2.startInfinite(engineFen(pos), pos.turn, (res) => {
                    if (cursor !== at || positions[at]?.fen !== pos.fen) return;
                    evalCache2.set(pos.fen, res);
                    renderEngine2Lines(pos, res);
                    const m2 = $('an_engine2_meta');
                    if (m2) m2.textContent = meta1(res);
                }, {depth: wantDepth, onError: (err) => {
                    if (cursor !== at || positions[at]?.fen !== pos.fen) return;
                    notRunning('engine2');
                    status(`Second engine unavailable (${err.message || err})`, 'err');
                }});
            }
        } catch (err) {
            // a second engine that never started stops claiming a search, as the first one does
            // (3.1.321 F1; audit 3.1.333 ANALYSIS-2)
            notRunning('engine2');
            status(`Second engine unavailable (${err.message || err})`, 'err');
        }
        // The page was left while the second engine loaded: it came back null (disposed) or threw, and
        // humanFor below would then build a Maia net under the NEW generation, which every guard in
        // buildHuman passes, so it stayed loaded behind Settings (audit 3.1.335 ANALYSIS-1).
        if (gen !== pageGen) return;
    }
    // THE BUDGET IS A CHOICE (user call 2026-08-15). The last notch means the search runs until the
    // position changes, the way an analysis board always did; every other notch stops it after that
    // many seconds. `stop` rather than `go movetime` on purpose: it is the one search path, so the
    // streaming and the drain-before-the-next-position both stay exactly as they are. In depth mode
    // the go command carries the whole budget and no timer runs.
    if (!wantDepth && secs < AN_INFINITE) {
        searchTimer = setTimeout(() => {
            searchTimer = null;
            if (liveSearch !== search) return;
            // THROUGH THE QUEUE, like every other planned stop. stopSearch nulls liveSearch at once but
            // the WASM search drains only at its bestmove; a step landing in that window found nothing
            // live, started on the still-busy engine and read the old search's bestmove as its own
            // done, so its own stop() never sent `stop` (audit 3.1.337 ANALYSIS-2).
            const stop = () => (liveSearch === search ? stopSearch().then(() => true) : false);
            analyseChain = analyseChain.then(stop, stop);
            analyseChain.then((stopped) => {
                if (!stopped || cursor !== at || positions[at]?.fen !== pos.fen) return;
                const m = $('an_engine_meta');
                if (m && !/done/.test(m.textContent)) m.textContent += ` · done (${secs}s)`;
                // stop() sets stopped=true, so the second engine's own done frame never arrives; mark its row here (audit 3.1.333 ANALYSIS-8)
                const m2 = $('an_engine2_meta');
                if (m2 && /^depth /.test(m2.textContent) && !/done/.test(m2.textContent)) m2.textContent += ` · done (${secs}s)`;
            }, () => {});
        }, secs * 1000);
    }
    humanFor(pos).then(() => { if (cursor === at) render(); })
        .catch((err) => { if (gen === pageGen && cursor === at) humanUnavailable(pos, err); });
    renderBands(pos);
    renderBook();
}

function humanCacheKey(fen) { return `${fen}|${cfg('an_human')}|${cfg('an_band')}`; }

async function humanFor(pos) {
    if (anVariant() !== 'chess') return null;   // the nets know one game
    // Nor under Shogi or Xiangqi. A reloadHuman already past its own largeGame() check when the game
    // switched resumed with the landed net and came here; the ensureHuman below then queued a build
    // behind applyGame's dispose, and a fresh net loaded on the hidden chess board (audit 3.1.330
    // ANALYSISA-2). renderBands has the same guard for the sweep that came next.
    if (largeGame()) return null;
    const key = humanCacheKey(pos.fen);
    if (humanCache.has(key)) return humanCache.get(key);
    const kind = cfg('an_human');
    // The sweep has already priced every move here at every band -- its answer for the selected band
    // IS this column, so a position the chart has visited never costs a second forward pass. The
    // sweep keeps twelve lines; this column keeps its usual five.
    const swept = bandCache.get(bandKey(pos.fen, kind))?.[cfg('an_band')];
    if (swept?.length) {
        const out = swept.slice(0, 5);
        humanCache.set(key, out);
        return out;
    }
    const h = await ensureHuman();
    if (!h) return null;
    // With Maia 3 the sweep runs on THIS engine, so the call goes through the same queue the sweeps
    // use -- an analyse landing mid-sweep would answer at whatever rating the dial was passing. The
    // queue also means a sweep may finish first and leave the answer in its cache; take it and skip
    // the pass. Maia 1 keeps its own per-band engines, and skips the queue rather than waiting
    // behind a sweep it cannot collide with.
    let res;
    try {
        res = takesRating(kind)
            ? await queueSweep(() => {
                  const again = bandCache.get(bandKey(pos.fen, kind))?.[cfg('an_band')];
                  if (again?.length) return {cached: again};
                  // disposed while this waited its turn: asking it would hold the queue for 180 s
                  return h === human ? h.analyse(pos.fen, pos.turn) : null;
              })
            : await h.analyse(pos.fen, pos.turn);
    } catch (err) {
        // A NET REPLACED ON PURPOSE (a band or model change) rejects its pending pass with 'engine
        // disposed'. That is not a failure: the red "Human model unavailable" line stayed up after the
        // new net had filled the column (audit 3.1.337 ANALYSIS-3). Its replacement answers instead.
        if (h !== human) return null;
        throw err;
    }
    if (!res) return null;
    if (res.cached) {
        const out = res.cached.slice(0, 5);
        humanCache.set(key, out);
        return out;
    }
    // THE NET'S OWN PROBABILITY, not a guess from the rank. This column used to derive its
    // percentages from the move ORDER with a fixed decay, so it printed 60.0 / 24.4 / 9.9 for every
    // position and every rating -- numbers that looked like output and carried no information. Maia
    // emits the real softmax over the legal moves now (`maiaprob`); the decay survives only as a
    // fallback for an older adapter that does not send it.
    const raw = (res.lines || []).filter(l => l.pv?.[0]);
    // A real probability is NOT renormalised over the few lines shown: it is the net's chance of
    // playing that move out of EVERY legal move, so the visible ones summing to 95% is the truth
    // and scaling them to 100% would be a different, wrong claim. Only the fallback is normalised.
    const real = raw.every(l => l.prob != null);
    const w = raw.map((l, i) => real ? l.prob : Math.max(0.0001, Math.exp(-i * 0.9)));
    const total = real ? 1 : (w.reduce((a, b) => a + b, 0) || 1);
    const out = raw.map((l, i) => ({uci: l.pv[0], prob: w[i] / total}));
    humanCache.set(key, out);
    return out;
}

// ---- COMPARE NETS: the same position through every human model we ship ---------------------------
// The human column answers "what would a player of this rating play". Four different nets answer
// that question differently, and the disagreements are the interesting part: Maia-1 is a net per
// band, Maia-2 knows the MATCHUP, Maia-3 is one net across the whole range, and Elite Leela is a
// strong-human net that is not a Maia at all. Side by side, one position, their own probabilities.
//
// A BUTTON, never automatic: it loads up to four nets (a couple of hundred megabytes) and each one
// pays a forward pass. Nobody wants that on every position they step through.
const CMP_NETS = [
    {id: 'maia', label: 'Maia-1'},
    {id: 'maia2', label: 'Maia-2'},
    {id: 'maia3', label: 'Maia-3'},
    {id: 'elite-leela', label: 'Elite Leela'},
];

// Mirrors MAIA2_FIRST_PLY / plyOfFen in offscreen/maia2.js, which cannot be imported here without
// pulling in onnxruntime; the suite pins the two to each other.
const MAIA2_FIRST_PLY = 10;
function fenPly(fen) {
    const [, stm, , , , full] = String(fen).split(' ');
    return 2 * (Math.max(1, parseInt(full, 10) || 1) - 1) + (stm === 'b' ? 1 : 0);
}

// The Maia-1 band closest to a rating (ties go down); a rating that is already a band is itself.
function nearestMaia1Band(rating) {
    const r = Number(rating);
    if (!Number.isFinite(r)) return MAIA_BANDS[0];
    return MAIA_BANDS.reduce((best, b) => Math.abs(b - r) < Math.abs(best - r) ? b : best, MAIA_BANDS[0]);
}

async function compareNets() {
    const pos = positions[cursor], atPly = cursor;
    // Left mid-run, the loop went on loading Maia-3 and Elite Leela behind Settings: teardown cannot
    // reach a net held in a local (audit 3.1.337 ANALYSIS-5). It stops at the next await instead.
    const gen = pageGen;
    const out = $('an_cmp_out'), meta = $('an_cmp_meta'), btn = $('an_cmp');
    if (!pos || !out) return;
    if (anVariant() !== 'chess') { out.innerHTML = '<div class="an-note">The human nets know standard chess only.</div>'; return; }
    btn.disabled = true;
    const band = String(cfg('an_band') || CFG.an_band);
    const cols = [];
    try {
        for (const net of CMP_NETS) {
            if (gen !== pageGen) return;
            meta.textContent = `loading ${net.label}...`;
            // MAIA-1 HAS ONLY ITS BANDS. The rating comes from a dial that reaches 2600, and a band
            // with no net behind it came back as a raw "maia-2600.onnx is not in this build" in the
            // Maia-1 column (3.1.321 audit F15). That column plays the nearest band it has and says so.
            // Maia-2 buckets: 600 or 2600 would answer as "<1100" or ">=2000" while the header read as
            // a precise rating, so it gets the rating it can tell apart, and says so (audit 3.1.333 ANALYSIS-6)
            const netBand = net.id === 'maia' ? nearestMaia1Band(band)
                : net.id === 'maia2' ? ratingFor('maia2', band) : band;
            // Maia-2 hands its first plies to Maia-3 (offscreen/maia2.js), so there the two columns
            // are one net's answer twice; the header says so rather than implying an agreement.
            const label = netBand !== band ? `${net.label} (${netBand})`
                : (net.id === 'maia2' && fenPly(pos.fen) < MAIA2_FIRST_PLY) ? `${net.label} (Maia-3 in the opening)` : net.label;
            // Its own client id per net, or the offscreen host would treat the second init as a
            // replacement for the first and both readers would see the survivor (see WasmEngine).
            const h = makeEngine(net.id, {...engineOpts(), multipv: 5, maiaLevel: netBand,
                                          elos: [netBand, netBand]}, `analysis-cmp-${net.id}`);
            try {
                await h.start();
                if (gen !== pageGen) return;   // the finally below disposes it
                const res = await h.analyse(pos.fen, pos.turn);
                if (gen !== pageGen) return;
                const raw = (res.lines || []).filter(l => l.pv?.[0]);
                cols.push({label, moves: raw.map(l => ({uci: l.pv[0], prob: l.prob}))});
            } catch (e) {
                // One missing net must not cost the other three: an install that never took the
                // full archive may not have its weights, and that is worth saying rather than
                // failing the whole table.
                cols.push({label, error: String(e.message || e)});
            } finally {
                try { h.dispose?.(); } catch (e) { /* */ }
            }
        }
    } finally {
        btn.disabled = false;
    }
    // The four nets are hundreds of megabytes and tens of seconds; `btn.disabled` blocks re-entry
    // here but nothing stops the user stepping through the game meanwhile. The table would then be
    // filled in for the position they LEFT -- internally consistent (same `pos` for the search and
    // for sanOf), so it looks right and says nothing. The ply is stamped either way, so a stale
    // table is self-identifying even if this guard is ever lost. Compared with the board's position,
    // not with positions[atPly]: stepping along the same line keeps that node in place, so the old
    // test passed and the ply-5 table was drawn under a ply-10 board (audit 3.1.332 ANALYSIS-2).
    if (positions[cursor] !== pos) {
        meta.textContent = `discarded - the board moved on (was ply ${atPly}, at ${band})`;
        return;
    }
    meta.textContent = `at ${band}, ply ${atPly}`;
    renderCmp(pos, cols);
}

function renderCmp(pos, cols) {
    const out = $('an_cmp_out');
    // Rows are MOVES, columns are nets: the question is "who plays what", and a column per net makes
    // a disagreement visible as a gap in a row rather than something you have to hold in your head.
    const moves = [];
    for (const c of cols) for (const m of (c.moves || [])) if (!moves.includes(m.uci)) moves.push(m.uci);
    if (!moves.length) {
        out.innerHTML = `<div class="an-note">${cols.map(c => `${esc(c.label)}: ${esc(c.error || 'no answer')}`).join('<br>')}</div>`;
        return;
    }
    const pct = (c, uci) => {
        const m = (c.moves || []).find(x => x.uci === uci);
        return m && m.prob != null ? `${(m.prob * 100).toFixed(1)}%` : '-';
    };
    const head = `<tr><th></th>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr>`;
    const body = moves.map(uci =>
        `<tr><td>${esc(sanOf(pos.fen, uci) || uci)}</td>${cols.map(c => `<td class="n">${pct(c, uci)}</td>`).join('')}</tr>`).join('');
    out.innerHTML = `<table class="an-cmp-table">${head}${body}</table>`
        + (cols.some(c => c.error) ? `<div class="an-note">${cols.filter(c => c.error)
            .map(c => `${esc(c.label)}: ${esc(c.error)}`).join('<br>')}</div>` : '');
}

// ---- playing on the board -----------------------------------------------------------------------

// A move played on the board (click or drag) used to TRUNCATE the line -- right for "what if",
// wrong for studying, because the branch you stepped out of was gone. It BRANCHES now: a move that
// already exists as a child is followed, anything else becomes a new variation, and the move list
// shows every branch with a way back in. `drop` is a crazyhouse pocket piece ('P'..'Q', ours),
// played by SAN because that is the only drop syntax this chess.js accepts.
// An engine line's first move. Crazyhouse lines can open with a drop, N@f3, which slices into no
// squares at all, so its row did nothing when clicked.
function playUci(uci) {
    const drop = /^([pnbrq])@([a-h][1-8])/i.exec(uci);
    return drop ? playMove(null, drop[2], null, drop[1]) : playMove(uci.slice(0, 2), uci.slice(2, 4), uci[4]);
}

function playMove(from, to, promotion, drop) {
    const pos = positions[cursor];
    if (!pos || match?.running) return false;
    let mv, fenAfter, turnAfter;
    try {
        const c = newChess(pos.fen);
        if (drop) {
            // the page keeps the pockets (chess.js accepts ANY drop), so the pocket is the gate,
            // and playDrop holds the square and the king to the rules
            const type = drop.toLowerCase();
            const side = pos.turn;
            if (!(pos.holdings?.[side] || '').includes(type)) return false;
            mv = playDrop(c, `${type === 'p' ? 'P' : type.toUpperCase()}@${to}`);
        } else {
            mv = c.move({from, to, promotion: promotion || 'q'});
        }
        if (!mv) return false;
        fenAfter = c.fen(); turnAfter = c.turn();
    } catch (e) { return false; }
    const uci = uciOfMove(mv);
    const existing = treeNode.children.find(ch => ch.uci === uci);
    if (existing) {
        treeNode = existing;                       // walking back INTO a branch follows it
    } else {
        const child = mkNode(fenAfter, turnAfter, mv.san, uci, treeNode, nodeExtras(treeNode, mv));
        treeNode.children.push(child);             // children[0] stays the mainline
        treeNode = child;
    }
    relinkLine();
    renderMoves();
    renderPockets();
    armDrop(null);
    go(cursor);
    return true;
}

function panelPromotes(from, to) {
    try {
        const c = newChess(positions[cursor].fen);
        const piece = c.get(from);
        if (!piece || piece.type !== 'p') return null;
        return (piece.color === 'w' && to[1] === '8') || (piece.color === 'b' && to[1] === '1') ? piece.color : null;
    } catch (e) { return null; }
}

function legalTargets(from) {
    try {
        return newChess(positions[cursor].fen).moves({square: from, verbose: true}).map(m => m.to);
    } catch (e) { return []; }
}

// ---- crazyhouse pockets ---------------------------------------------------------------------------
// The pockets are the page's own state (see mkNode): two strips beside the board, the opponent's
// above and ours below, following the flip. Clicking a held piece ARMS it; the next click on an
// empty board square drops it there (playDrop validates the square -- no pawns on the back ranks --
// and the own king, and the page has already validated the pocket). Clicking the armed piece again,
// or pressing Escape, disarms.
let armedDrop = null;   // 'p'|'n'|'b'|'r'|'q' from the side to move's pocket, or null

function armDrop(type) {
    armedDrop = armedDrop === type ? null : type;
    renderPockets();
}

const POCKET_GLYPHS = {w: {p: '\u2659', n: '\u2658', b: '\u2657', r: '\u2656', q: '\u2655'},
                       b: {p: '\u265F', n: '\u265E', b: '\u265D', r: '\u265C', q: '\u265B'}};

function pocketHtml(side, holdings, canArm) {
    const counts = {};
    for (const ch of holdings || '') counts[ch] = (counts[ch] || 0) + 1;
    return ['q', 'r', 'b', 'n', 'p'].filter(k => counts[k]).map(k =>
        `<span class="an-pk ${canArm && armedDrop === k ? 'an-pk-armed' : ''}" ${canArm ? `data-drop="${k}"` : ''}
              title="${canArm ? `Click, then click an empty square to drop` : `Held by the opponent`}">
            ${POCKET_GLYPHS[side][k]}${counts[k] > 1 ? `<i>${counts[k]}</i>` : ''}</span>`).join('');
}

function renderPockets() {
    const top = $('an_pocket_top'), bottom = $('an_pocket_bottom');
    if (!top || !bottom) return;
    const zh = anVariant() === 'crazyhouse';
    top.classList.toggle('hidden', !zh);
    bottom.classList.toggle('hidden', !zh);
    if (!zh) { armedDrop = null; return; }
    const pos = positions[cursor];
    if (!pos) return;
    const bottomSide = flipped ? 'b' : 'w';
    const topSide = flipped ? 'w' : 'b';
    // arming is only offered on the side TO MOVE -- a drop out of turn is not a legal ask
    // wrapped in an-pk-row: the pocket is a two-column grid (bar gutter + board), so the pieces
    // themselves sit in the second column and line up with the a-file
    const row = (html) => `<div class="an-pk-row">${html || '<span class="an-pk-none">no pieces in hand</span>'}</div>`;
    top.innerHTML = row(pocketHtml(topSide, pos.holdings?.[topSide], pos.turn === topSide));
    bottom.innerHTML = row(pocketHtml(bottomSide, pos.holdings?.[bottomSide], pos.turn === bottomSide));
    for (const host of [top, bottom]) {
        host.querySelectorAll('[data-drop]').forEach(el =>
            el.addEventListener('click', () => armDrop(el.dataset.drop)));
    }
}

// an armed drop lands wherever the next board click does; the board's own move handling is not
// involved (there is no `from` square), so the square is read off the click's geometry
function wireDropClicks(host) {
    host.addEventListener('click', (e) => {
        if (!armedDrop || anVariant() !== 'crazyhouse') return;
        const inner = host.querySelector('.board-b72b1') || host;
        const r = inner.getBoundingClientRect();
        if (!r.width) return;
        const fx = Math.floor(((e.clientX - r.left) / r.width) * 8);
        const fy = Math.floor(((e.clientY - r.top) / r.height) * 8);
        if (fx < 0 || fx > 7 || fy < 0 || fy > 7) return;
        const file = flipped ? 7 - fx : fx;
        const rank = flipped ? fy + 1 : 8 - fy;
        const sq = String.fromCharCode(97 + file) + rank;
        // an occupied square cannot take a drop -- fall through to normal click handling instead
        try { if (newChess(positions[cursor].fen).get(sq)) return; } catch (err) { return; }
        playMove(null, sq, null, armedDrop);
    }, true);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && armedDrop) armDrop(armedDrop); });

// ---- rendering ----------------------------------------------------------------------------------

function watchBoardSize() {
    if (boardResizeObs || typeof ResizeObserver === 'undefined') return;
    const wrap = document.querySelector('.an-board-wrap');
    if (!wrap) return;
    let last = Math.round(wrap.getBoundingClientRect().width);
    boardResizeObs = new ResizeObserver(() => {
        const w = Math.round(wrap.getBoundingClientRect().width);
        if (!w || Math.abs(w - last) < 3) return;
        last = w;
        buildBoard();
        render();
    });
    boardResizeObs.observe(wrap);
}

// The renderer sizes itself from its host at build time, so it is rebuilt rather than resized.
function buildBoard() {
    const host = $('an_board');
    if (!host) return;
    host.innerHTML = '';
    let set = 'wikipedia', ext = 'svg';
    try {
        const raw = MephistoConfig.get('pieces');
        if (raw) [set, ext] = String(JSON.parse(raw) || 'wikipedia.svg').split('.');
    } catch (e) { /* defaults */ }
    if (!host.dataset.dropWired) { wireDropClicks(host); host.dataset.dropWired = '1'; }
    board = MephistoBoard(host, {
        position: positions[cursor]?.fen || 'start',
        pieceTheme: `/res/chesspieces/${set}/{piece}.${ext}`,
        showNotation: true,
        orientation: flipped ? 'black' : 'white',
        onMove: playMove,               // the board is PLAYABLE
        needsPromotion: panelPromotes,
        legalTargets,
    });
}

function render() {
    // NOT UNDER SHOGI OR XIANGQI. Late callers (reloadHuman after humanFor answered null, the human
    // column's .then in analyseNow) redrew the hidden chess board and sent its opening and tablebase
    // lookups (audit 3.1.330 follow-up L5). applyGame redraws it on the way back to chess.
    if (largeGame()) return;
    // THE MATCH OWNS THE BOARD, as go/playMove/analyseNow already know. Flip, a board resize and a
    // human-band change still land here mid-match, and drew the analysis position with its eval and
    // numbered arrows; the next match move put the pieces back but the arrows stayed until the match
    // ended (audit 3.1.335 ANALYSIS-3). Only the match's own position is redrawn.
    if (match?.running) {
        if (!board) buildBoard();
        if (match.fen) board?.position(match.fen);
        return;
    }
    const pos = positions[cursor];
    if (!pos) return;
    if (!board) buildBoard();
    board?.position(pos.fen);
    renderExtras(pos);
    const ev = evalCache.get(pos.fen);
    const hum = humanCache.get(humanCacheKey(pos.fen));
    renderEval(pos, ev);
    renderEngineLines(pos, ev);
    const col2 = $('an_engine2_col');
    if (col2) col2.classList.toggle('hidden', !cfg('an_engine2'));
    // the two engines belong beside each other, not wrapped onto separate rows (see .an-cols-3)
    col2?.parentElement?.classList.toggle('an-cols-3', !!cfg('an_engine2'));
    if (cfg('an_engine2')) renderEngine2Lines(pos, evalCache2.get(pos.fen));
    renderHumanLines(pos, hum);
    renderArrows(pos, ev, hum);
    renderBook();
    highlightMove();
}

// A FINISHED POSITION SAYS SO. Stockfish answers mate or stalemate with a pv-less `info depth 0`
// and `bestmove (none)`, Maia with the bestmove alone, so every column got "no lines" and read it as
// "still searching": "thinking…" for ever under "depth 0 · done", and a level bar for the mated
// side (audit 3.1.328 ANALYSIS-2). The rules decide mate and stalemate here; a search that finished
// with nothing to say (a variant's own ending, which this chess.js does not know) says "game over".
// ONLY WHERE "NO MOVES" MEANS MATE OR DRAW. chess.js tests "no legal moves, in check or not", which
// is the standard rule: an Antichess side with no pieces left, or Horde's White with none, has no
// king and no moves and read "Stalemate" with a 0.0 bar although that side had won or lost; Atomic
// and Racing Kings end on other conditions, Crazyhouse can answer a check with a drop chess.js does
// not generate, and King of the Hill can be over by the hill (audit 3.1.329 ANALYSIS-2). Three-check
// keeps the standard meaning (a third check is a win the engine reports itself).
const GAME_OVER_BY_RULES = ['chess', 'fischerandom', '3check'];
function gameOverAt(pos) {
    if (!GAME_OVER_BY_RULES.includes(anVariant())) return null;
    try {
        const c = newChess(pos.fen);
        if (c.isCheckmate()) return {word: 'Checkmate', cp: pos.turn === 'w' ? -Core.MATE_CP : Core.MATE_CP};
        if (c.isStalemate()) return {word: 'Stalemate', cp: 0};
    } catch (e) { /* an unreadable fen is not a finished game */ }
    return null;
}
function emptyColumnWord(pos, done) { return gameOverAt(pos)?.word || (done ? 'game over' : 'thinking…'); }

function renderEval(pos, ev) {
    const top = (ev?.lines || []).find(l => legalHere(pos.fen, l.pv?.[0]));
    const cp = top ? top.cp : gameOverAt(pos)?.cp;
    const fill = $('an_evalfill'), label = $('an_evallabel');
    const mated = cp != null && Core.isMateScore(cp);
    // A mate fills the bar OUTRIGHT. The 2..98 clamp exists so a huge but finite eval still shows a
    // sliver of the losing side; a mate is not huge-but-finite, and leaving 2% for the mated player
    // reads as "still something there".
    const pct = cp == null ? 50 : mated ? (cp > 0 ? 100 : 0)
        : Core.clamp(50 + 50 * Math.tanh(cp / 400), 2, 98);
    if (fill) fill.style.height = `${pct}%`;
    if (label) {
        label.textContent = cp == null ? '' : (mated ? (cp > 0 ? 'M' : '-M') + (Core.MATE_CP - Math.abs(cp)) : (cp / 100).toFixed(1));
        // the number rides the filled side of the bar so it is always readable
        label.classList.toggle('an-num-top', pct < 50);
    }
    const wdlEl = $('an_wdl_line');
    if (wdlEl) {
        const wdl = top?.wdl;
        if (!cfg('an_wdl') || !wdl) wdlEl.innerHTML = '';
        else {
            // permille and side-to-move relative -> shown white-first, which is how it is read. Three
            // bare percentages in a row read as one number soup, so each one is named and coloured
            // the way the board is: white wins, draw, black wins.
            const [w, d, l] = pos.turn === 'w' ? wdl : [wdl[2], wdl[1], wdl[0]];
            wdlEl.innerHTML =
                `<span class="an-wdl-seg an-wdl-w">White ${(w / 10).toFixed(1)}%</span>`
              + `<span class="an-wdl-seg an-wdl-d">Draw ${(d / 10).toFixed(1)}%</span>`
              + `<span class="an-wdl-seg an-wdl-b">Black ${(l / 10).toFixed(1)}%</span>`;
        }
    }
}

const RANK_COLOURS = ['#3fa45b', '#5c8bb0', '#a88865', '#8f8f8f', '#7f8b95'];

function lineRow(i, colour, move, pv, value, barPct, uci) {
    return `<div class="an-lrow ${i === 0 ? 'an-top' : ''}" style="--an-rank:${colour}" data-uci="${esc(uci)}" title="Click to play ${esc(move)}">
        <span class="an-lrank">${i + 1}</span>
        <span class="an-lmove">${esc(move)}${pv ? ` <span class="an-lpv">${esc(pv)}</span>` : ''}</span>
        <span class="an-lval">${esc(value)}</span>
        <span class="an-lbar"><i style="width:${barPct}%"></i></span>
    </div>`;
}

// clicking a line plays it, which is the fastest way to walk a variation
function wireLineClicks(host) {
    host?.querySelectorAll('.an-lrow[data-uci]').forEach(row => {
        const uci = row.dataset.uci;
        if (!uci) return;
        row.addEventListener('click', () => playUci(uci));
    });
}

// A line whose first move is not legal HERE belongs to another position: the engine keeps emitting
// for a moment after it is told to stop, and on a long search that tail can outlive the switch. The
// await in analyseCurrent closes most of the window; this closes it completely, because a move that
// cannot be played in the position on screen must never be shown as a recommendation.
function legalHere(fen, uci) {
    if (!uci) return false;
    try {
        if (uci.includes('@')) return !!playDrop(newChess(fen), uci.replace(/[+#]$/, ''));   // a drop line from Fairy
        return !!newChess(fen).move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
    } catch (e) { return false; }
}

// One engine column's rows; `second` picks the second engine's palette.
function engineRowsHtml(pos, ev, second) {
    const lines = (ev?.lines || []).filter(l => legalHere(pos.fen, l.pv?.[0]))
        .slice(0, Math.max(1, +cfg('an_lines')));
    return lines.length ? lines.map((l, i) => {
        // White's perspective, always. l.cp is ALREADY white-relative -- engines.js stores
        // Core.toWhiteCp() when it parses the info line -- so multiplying by the side to move here
        // flipped it back and every eval on the page changed sign on black's turn while the bar
        // under the board, which never flipped, disagreed with it.
        const cp = l.cp;
        const val = Core.isMateScore(cp) ? (cp > 0 ? '#' : '-#') : (cp / 100).toFixed(2);
        const pct = Core.clamp(Core.winPercent(cp), 2, 100);
        return lineRow(i, (second ? RANK_COLOURS_B : RANK_COLOURS)[Math.min(i, 4)], sanOf(pos.fen, l.pv?.[0]),
                       pvText(pos.fen, l.pv, 4), val, pct, l.pv?.[0] || '');
    }).join('') : `<div class="an-lrow"><span></span><span class="an-lval">${emptyColumnWord(pos, ev?.done)}</span><span></span></div>`;
}

function renderEngineLines(pos, ev) {
    const host = $('an_engine_lines');
    if (!host) return;
    host.innerHTML = engineRowsHtml(pos, ev, false);
    wireLineClicks(host);
}

// the second engine's column: same rows, its own palette, so the two reads sit side by side
const RANK_COLOURS_B = ['#c98a2d', '#b0925c', '#a88865', '#8f8f8f', '#7f8b95'];

function renderEngine2Lines(pos, ev) {
    const host = $('an_engine2_lines');
    if (!host) return;
    const title = $('an_engine2_title');
    if (title) {
        const id = engineFor(cfg('an_engine2'));
        title.textContent = ENGINES.find(x => x.id === id)?.label || 'Second engine';
    }
    host.innerHTML = engineRowsHtml(pos, ev, true);
    wireLineClicks(host);
}

function renderHumanLines(pos, hum) {
    const host = $('an_human_lines');
    if (!host) return;
    const title = $('an_human_title');
    const kind = anVariant() === 'chess' ? cfg('an_human') : '';
    if (title) title.textContent = kind ? `Human ${cfg('an_band')}`
        : (cfg('an_human') && anVariant() !== 'chess' ? 'Human model (standard chess only)' : 'Human model off');
    host.innerHTML = (hum && hum.length) ? hum.map((h, i) =>
        lineRow(i, '#a8657f', sanOf(pos.fen, h.uci), '', `${(h.prob * 100).toFixed(1)}%`,
                Core.clamp(h.prob * 100, 2, 100), h.uci)).join('')
        : `<div class="an-lrow"><span></span><span class="an-lval">${kind ? emptyColumnWord(pos, !!hum) : 'off'}</span><span></span></div>`;
    wireLineClicks(host);
}

// A model that failed to load says so, as the engine columns do (3.1.321 F1). The error used to be
// swallowed, or only reach the status line, and the column claimed "thinking…" on every position
// while no human search ran (audit 3.1.335 ANALYSIS-4).
function humanUnavailable(pos, err) {
    status(`Human model unavailable (${err?.message || err})`, 'err');
    if (positions[cursor]?.fen !== pos.fen) return;
    const host = $('an_human_lines');
    if (host) host.innerHTML = '<div class="an-lrow"><span></span><span class="an-lval">not running</span><span></span></div>';
}

function renderArrows(pos, ev, hum) {
    const svg = $('an_arrows');
    if (!svg) return;
    const inner = $('an_board')?.querySelector('.board-b72b1');
    if (inner && inner.clientWidth) {
        // Measured against the WRAPPER, not via offsetTop. offsetTop resolves against the nearest
        // POSITIONED ancestor, and on a return visit the page's stylesheet has not been applied yet
        // -- .an-board-wrap is still `static`, so the offset came back in document coordinates
        // (7847px) and the overlay parked itself two screens below the board. That stale box also
        // set the document height, which is the "long empty page with a floating arrow" bug.
        const wb = svg.parentElement.getBoundingClientRect(), ib = inner.getBoundingClientRect();
        svg.style.left = `${ib.left - wb.left + 2}px`;
        svg.style.top = `${ib.top - wb.top + 2}px`;
        svg.style.width = `${inner.clientWidth}px`;
        svg.style.height = `${inner.clientHeight}px`;
    }
    const out = [];
    (ev?.lines || []).filter(l => legalHere(pos.fen, l.pv?.[0]))
        .slice(0, Math.max(1, +cfg('an_lines'))).forEach((l, i) => {
        if (!l.pv?.[0]) return;
        out.push(arrow(l.pv[0], RANK_COLOURS[Math.min(i, 4)], Math.max(0.08, 0.15 - i * 0.02),
                       Math.max(0.35, 0.85 - i * 0.15), i + 1));
    });
    if (hum?.[0]) out.push(arrow(hum[0].uci, '#a8657f', 0.12, 0.8, null));
    svg.innerHTML = out.filter(Boolean).join('');
}

function rankBadge(px, py, colour, rank) {
    return `<circle cx="${px}" cy="${py}" r="0.19" fill="${colour}" stroke="#00000055" stroke-width="0.02"/>`
        + `<text x="${px}" y="${py + 0.072}" font-size="0.24" font-weight="700" text-anchor="middle" `
        + `fill="#fff" font-family="system-ui,sans-serif">${rank}</text>`;
}

function arrow(uci, colour, width, opacity, rank) {
    const sq = (t) => {
        const f = t.charCodeAt(0) - 97, r = +t[1];
        return flipped ? {x: 7.5 - f, y: r - 0.5} : {x: f + 0.5, y: 8.5 - r};
    };
    // A drop has no from-square to draw from, so it is a ring on the target.
    const drop = /^[pnbrq]@([a-h][1-8])/i.exec(uci || '');
    if (drop) {
        const c = sq(drop[1]);
        return `<g opacity="${opacity}"><circle cx="${c.x}" cy="${c.y}" r="0.36" fill="none" stroke="${colour}" `
            + `stroke-width="${width}"/>${rank ? rankBadge(Core.clamp(c.x + 0.3, 0.2, 7.8), Core.clamp(c.y - 0.3, 0.2, 7.8), colour, rank) : ''}</g>`;
    }
    const m = /^([a-h][1-8])([a-h][1-8])/.exec(uci || '');
    if (!m) return '';
    const a = sq(m[1]), b = sq(m[2]);
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const head = 0.30;
    const ex = b.x - ux * 0.10, ey = b.y - uy * 0.10;
    const sx = a.x + ux * 0.24, sy = a.y + uy * 0.24;
    const bx = ex - ux * head, by = ey - uy * head;
    const nx = -uy, ny = ux;
    const wing = head * 0.62;
    const pts = [`${ex},${ey}`, `${bx + nx * wing},${by + ny * wing}`, `${bx - nx * wing},${by - ny * wing}`].join(' ');
    let tag = '';
    if (rank) {
        // THE NUMBER SITS AT THE HEAD (user report 2026-08-15): at the start it lands under the
        // piece that is about to move and cannot be read. Beside the tip it is on empty board.
        const px = Core.clamp(b.x + ux * 0.16 - uy * 0.24, 0.2, 7.8);
        const py = Core.clamp(b.y + uy * 0.16 + ux * 0.24, 0.2, 7.8);
        tag = rankBadge(px, py, colour, rank);
    }
    return `<g opacity="${opacity}" stroke-linejoin="round">`
        + `<line x1="${sx}" y1="${sy}" x2="${bx}" y2="${by}" stroke="${colour}" stroke-width="${width}" stroke-linecap="round"/>`
        + `<polygon points="${pts}" fill="${colour}"/>${tag}</g>`;
}

// ---- moves by rating ----------------------------------------------------------------------------
// ONE chart, not a row per move (user report 2026-08-15: "i cant tell what is what"). Every move is
// a line in the same axes, so they can actually be compared; each line is NAMED at its own right-hand
// end in its own colour, the y axis is labelled as what it is (how often the move is played), and the
// number that used to sit at the right -- the band a move peaks in -- moved into the legend, where it
// cannot be misread as a second rating.
let bandRun = 0;

// One green per move, darkest first, so the ranking is legible before a single label is read.
const BAND_COLOURS = ['#358a4d', '#4aa563', '#63b478', '#7cc28d', '#95d0a3', '#aeddb9', '#c6e8ce', '#dcf1e0'];
const BAND_GEO = {X0: 46, X1: 300, Y0: 26, Y1: 152, W: 340, H: 178};

function bandSeries(pos, steps, acc, moves) {
    return moves.map((uci, mi) => {
        const ys = steps.map(b => ((acc[b] || []).find(x => x.uci === uci)?.prob || 0));
        return {uci, san: sanOf(pos.fen, uci), colour: BAND_COLOURS[mi % BAND_COLOURS.length], ys,
                peak: ys.indexOf(Math.max(...ys)), top: Math.max(...ys)};
    }).filter(s => s.top > 0);
}

function bandsChart(steps, series) {
    const {X0, X1, Y0, Y1, W, H} = BAND_GEO;
    const xOf = (i) => X0 + (i / Math.max(1, steps.length - 1)) * (X1 - X0);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    // two lines ending at the same height would print their names on top of each other
    const labels = series.map((s, i) => ({i, y: yOf(s.ys[s.ys.length - 1])})).sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) {
        if (labels[i].y - labels[i - 1].y < 9) labels[i].y = labels[i - 1].y + 9;
    }
    const labelY = new Map(labels.map(l => [l.i, l.y]));

    const rows = [0, 0.25, 0.5, 0.75, 1].map(p =>
        `<line x1="${X0}" y1="${yOf(p)}" x2="${X1}" y2="${yOf(p)}" stroke="currentColor" stroke-opacity=".14"
               stroke-width="1" stroke-dasharray="3 3"/>`
      + `<text x="${X0 - 6}" y="${yOf(p) + 3}" font-size="8.5" text-anchor="end" fill="currentColor"
              fill-opacity=".55">${p * 100}%</text>`).join('');

    // at most six band labels, whatever the model's step count is (10 for Maia 1, 21 for Maia 3)
    const every = Math.max(1, Math.round((steps.length - 1) / 5));
    const cols = steps.map((b, i) => (i % every === 0 || i === steps.length - 1) ? i : -1).filter(i => i >= 0)
        .map(i => `<line x1="${xOf(i)}" y1="${Y0}" x2="${xOf(i)}" y2="${Y1}" stroke="currentColor"
                         stroke-opacity=".10" stroke-width="1" stroke-dasharray="3 3"/>`
                + `<text x="${xOf(i)}" y="${Y1 + 13}" font-size="8.5" text-anchor="middle" fill="currentColor"
                        fill-opacity=".55">${steps[i]}</text>`).join('');

    // the leader's area, as a haze rather than a block: it says which move owns the chart without
    // hiding the lines underneath it
    const lead = series[0];
    const area = lead
        ? `<path d="M ${xOf(0)},${Y1} ` + lead.ys.map((p, i) => `L ${xOf(i)},${yOf(p)}`).join(' ')
          + ` L ${xOf(lead.ys.length - 1)},${Y1} Z" fill="url(#anBandFade)"/>`
        : '';

    const lines = series.map((s, i) =>
        `<polyline points="${s.ys.map((p, xi) => `${xOf(xi)},${yOf(p)}`).join(' ')}" fill="none"
                   stroke="${s.colour}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"
                   vector-effect="non-scaling-stroke"/>`
      + s.ys.map((p, xi) => `<circle cx="${xOf(xi)}" cy="${yOf(p)}" r="1.9" fill="${s.colour}"/>`).join('')
      + `<text x="${X1 + 5}" y="${labelY.get(i) + 3}" font-size="9.5" font-weight="600"
              fill="${s.colour}">${esc(s.san)}</text>`).join('');

    // the key sits above the plot, in reading order, so the colours are known before the lines are
    const key = series.map((s, i) =>
        `<text x="${X1 - (series.length - 1 - i) * 30}" y="${Y0 - 9}" font-size="9.5" font-weight="600"
               text-anchor="end" fill="${s.colour}">${esc(s.san)}</text>`).join('');

    return `<svg class="an-band-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img"
                 aria-label="How likely a human of each rating is to play each move">
        <defs><linearGradient id="anBandFade" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${lead ? lead.colour : '#4aa563'}" stop-opacity=".22"/>
            <stop offset="100%" stop-color="${lead ? lead.colour : '#4aa563'}" stop-opacity="0"/>
        </linearGradient></defs>
        <text x="13" y="${(Y0 + Y1) / 2}" font-size="9.5" font-weight="600" fill="#e08a7a" text-anchor="middle"
              transform="rotate(-90 13 ${(Y0 + Y1) / 2})">Maia probability</text>
        ${rows}${cols}${key}${area}${lines}
        <g class="an-band-cursor" style="display:none">
            <line y1="${Y0}" y2="${Y1}" stroke="currentColor" stroke-opacity=".45" stroke-width="1"/>
        </g>
        <rect class="an-hit" x="${X0}" y="${Y0}" width="${X1 - X0}" height="${Y1 - Y0}"/>
    </svg><div class="an-band-tip"></div>`;
}

// The readout follows the pointer: which band it is over, and what every move is worth there. Done
// after the markup is written rather than inline, because it needs the real pixel box of the SVG.
function wireBandsHover(host, steps, series) {
    const svg = host.querySelector('.an-band-svg'), tip = host.querySelector('.an-band-tip');
    const hit = host.querySelector('.an-hit'), cursor = host.querySelector('.an-band-cursor');
    if (!svg || !tip || !hit) return;
    const {X0, X1, Y0, Y1} = BAND_GEO;
    const xOf = (i) => X0 + (i / Math.max(1, steps.length - 1)) * (X1 - X0);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    const move = (ev) => {
        const box = svg.getBoundingClientRect();
        const scale = box.width / svg.viewBox.baseVal.width;
        const ux = (ev.clientX - box.left) / scale;                       // pointer in SVG units
        const i = Core.clamp(Math.round((ux - X0) / ((X1 - X0) / Math.max(1, steps.length - 1))),
                             0, steps.length - 1);
        cursor.style.display = '';
        cursor.querySelector('line').setAttribute('x1', xOf(i));
        cursor.querySelector('line').setAttribute('x2', xOf(i));
        // the colour is a DOT, not the text: the pale end of the palette is legible as a 2px line on
        // the plot and unreadable as 10px type on the readout's own background
        tip.innerHTML = `<h6>${esc(steps[i])}</h6>` + series.map(s =>
            `<div><span><i style="background:${s.colour}"></i>${esc(s.san)}</span>`
          + `<b>${(s.ys[i] * 100).toFixed(1)}%</b></div>`).join('');
        tip.classList.add('on');
        // kept inside the chart: past the middle it flips to the other side of the cursor
        const px = (xOf(i) - X0) / (X1 - X0);
        tip.style.left = px > 0.55 ? '' : `${(xOf(i) / svg.viewBox.baseVal.width) * 100}%`;
        tip.style.right = px > 0.55 ? `${100 - (xOf(i) / svg.viewBox.baseVal.width) * 100}%` : '';
        tip.style.top = `${(yOf(1) / svg.viewBox.baseVal.height) * 100}%`;
    };
    hit.addEventListener('mousemove', move);
    hit.addEventListener('mouseleave', () => { tip.classList.remove('on'); cursor.style.display = 'none'; });
}

function bandSteps(kind) {
    return takesRating(kind) ? ratingSteps(kind) : MAIA_BANDS.slice();
}

// EVERYTHING ABOVE 1%, not a fixed count. The clamp at five was OURS, not the model's -- Maia has
// already priced every legal move in the one forward pass, so asking for the top twelve costs
// nothing over asking for five, and the chart then shows every move a human actually plays here.
// Twelve in, eight drawn: no real position has more than a handful above 1%, and eight is where the
// palette and the label spacing stop being readable.
const BAND_MULTIPV = 12;
const BAND_SHOW_MAX = 8;
function bandKey(fen, kind) { return `${fen}|${kind}`; }

// ONE SWEEP AT A TIME, whoever asked for it. The visible sweep and the one running ahead of the
// cursor use the same engines, so overlapping them would mean two Maia 3 nets in memory and two
// searches interleaved on one adapter -- the same shape as the bug that wedged the analyses.
let bandChain = Promise.resolve();
function queueSweep(fn) { bandChain = bandChain.then(fn, fn); return bandChain; }

// Fill the cache for one position. `onStep` is how the visible sweep shows progress; a sweep running
// ahead of the cursor passes nothing and is silent. Any sweep is abandoned the moment a newer one is
// asked for, which is what `bandRun` is: stepping through a game must not queue up twenty stale ones.
async function sweepBands(pos, kind, run, onStep) {
    const steps = bandSteps(kind);
    const acc = {};
    let shared = null;
    let borrowed = false;
    if (run !== bandRun) return null;   // superseded (or the page left) while queued: build nothing
    try {
        if (takesRating(kind)) {   // one net, swept across its rating dial
            // The human column's engine IS this net. Loading a second copy for the sweep is
            // what made the first sweep after picking Maia 3 a long wait, so borrow the one already
            // running instead: every caller of it is serialised through queueSweep, so the dial can
            // be turned without a search in flight.
            shared = await ensureHuman().catch(() => null);
            if (shared) {
                borrowed = true;
                shared.send(`setoption name MultiPV value ${BAND_MULTIPV}`);
            } else {
                // null is ALSO what ensureHuman hands back when the page was left (or the model
                // replaced) during the wait; read as "no shared net", that built a private 92 MB copy
                // behind the next page and loaded it before the loop's check threw it away
                // (audit 3.1.329 ANALYSIS-5)
                if (run !== bandRun) return null;
                shared = makeEngine(kind, {variant: 'chess', multipv: BAND_MULTIPV, maiaLevel: steps[0],
                                              limitKind: 'depth', limitValue: 1, threads: 1, hash: 16}, 'analysis-band');
                await shared.start();
            }
        }
        for (let i = 0; i < steps.length; i++) {
            // A BORROWED NET THAT WAS DISPOSED ENDS THE SWEEP. dispose() rejects only the waits that
            // exist at that moment, so the next band's analyse() on the dead engine waited out the
            // whole 180 s backstop, band after band, with every later human column and chart
            // queued behind it in bandChain (audit 3.1.328 ANALYSIS-1).
            if (run !== bandRun || (borrowed && shared !== human)) return null;
            onStep?.(i + 1, steps.length);
            const band = steps[i];
            try {
                let e = shared;
                if (!e) {
                    e = makeEngine('maia', {variant: 'chess', multipv: BAND_MULTIPV, maiaLevel: band,
                                            limitKind: 'depth', limitValue: 1, threads: 1, hash: 16},
                                   `analysis-band-${band}`);
                    await e.start();
                } else {
                    // MAIA 2 AND 3 TAKE SelfElo/OppoElo, NOT UCI_Elo (see src/offscreen/maia3.js).
                    // setoption ignores a name it does not know, so the whole sweep silently ran
                    // at the Elo the engine was built with: 21 identical inputs, 21 identical
                    // answers, and a chart of perfectly flat lines. Both ends are set, because
                    // the model is conditioned on who is playing AND who they are playing.
                    e.send(`setoption name SelfElo value ${band}`);
                    e.send(`setoption name OppoElo value ${band}`);
                }
                const r = await e.analyse(pos.fen, pos.turn);
                const ls = (r.lines || []).filter(l => l.pv?.[0]).slice(0, BAND_MULTIPV);
                // The net's own probability per move (see humanFor). Deriving it from the rank
                // instead is what made every band identical: the order rarely changes across a
                // few hundred rating points, so a decay over the order drew flat lines and said
                // the same thing at 600 as at 2600. The fallback keeps an older adapter working.
                const real = ls.every(l => l.prob != null);
                const w = ls.map((l, idx) => real ? l.prob : Math.exp(-idx * 0.9));
                const sum = real ? 1 : (w.reduce((a, b) => a + b, 0) || 1);
                acc[band] = ls.map((l, idx) => ({uci: l.pv[0], prob: w[idx] / sum}));
                if (!shared) e.dispose?.();
            } catch (err) { acc[band] = []; }
        }
    } finally {
        if (borrowed) {
            // hand it back the way the human column runs it: five lines at the selected rating
            shared.send('setoption name MultiPV value 5');
            shared.send(`setoption name SelfElo value ${cfg('an_band')}`);
            shared.send(`setoption name OppoElo value ${cfg('an_band')}`);
        } else { shared?.dispose?.(); }
    }
    if (run !== bandRun) return null;
    bandCache.set(bandKey(pos.fen, kind), acc);
    return acc;
}

// SWEEP THE NEXT PLY WHILE YOU ARE LOOKING AT THIS ONE. Walking a game used to re-sweep from scratch
// at every step -- twenty-one forward passes per move with Maia 3 -- because the work only ever
// started when the position was already on screen. The cache is keyed by position, so a ply swept
// ahead of time is on screen instantly when you reach it. Only ONE ply ahead: that is the step a
// reader is about to take, and anything more is work for a position they may never look at.
let prefetchTimer = null;
function schedulePrefetch() {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
        prefetchTimer = null;
        const kind = cfg('an_human');
        const next = positions[cursor + 1];
        // a prefetch armed on the chess board must not sweep it once shogi/xiangqi hides it (ANALYSIS-6)
        if (!kind || !next || largeGame()) return;
        if (bandCache.has(bandKey(next.fen, kind))) return;
        const run = bandRun;                       // a newer visible sweep supersedes this one
        queueSweep(() => sweepBands(next, kind, run, null).catch(() => null));
    }, 500);
}

async function renderBands(pos) {
    // the same late caller then swept every band of the hidden board (audit 3.1.330 ANALYSISA-2)
    if (largeGame()) return;
    const wrap = $('an_bands_wrap'), host = $('an_bands'), meta = $('an_bands_meta');
    if (!wrap || !host) return;
    const kind = cfg('an_human');
    if (!kind || anVariant() !== 'chess') { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    const steps = bandSteps(kind);
    const key = bandKey(pos.fen, kind);
    const run = ++bandRun;
    if (!bandCache.has(key)) {
        const got = await queueSweep(() => sweepBands(pos, kind, run, (i, n) => {
            if (meta && cursor >= 0 && positions[cursor]?.fen === pos.fen) meta.textContent = `${i}/${n}`;
        }));
        if (!got || run !== bandRun || positions[cursor]?.fen !== pos.fen) return;
    }
    if (meta) meta.textContent = `${steps[0]}-${steps[steps.length - 1]}`;
    const acc = bandCache.get(key) || {};
    const totals = new Map();
    for (const b of steps) for (const x of (acc[b] || [])) totals.set(x.uci, (totals.get(x.uci) || 0) + x.prob);
    // every move that clears 1% at ANY band, best first; the cap is legibility, not the model
    const moves = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
    const series = bandSeries(pos, steps, acc, moves).filter(sr => sr.top >= 0.01).slice(0, BAND_SHOW_MAX);
    host.innerHTML = bandsChart(steps, series);
    wireBandsHover(host, steps, series);
    lastBands = {pos, steps, series, kind};           // what an export would have to describe
    schedulePrefetch();                               // ...and get the next ply ready meanwhile
}

// ---- what the position IS: its opening name, and the tablebase's verdict ------------------------
// Both are facts the extension already knows how to establish -- the review names openings from its
// bundled table (3,810 lines, keyed by POSITION so transpositions come out right), and the panel
// asks the lichess tablebase through the worker once seven or fewer men are left. This page just
// asks the same questions for the position on its board.

const TB_MAX_MEN = 7;   // the largest Syzygy set lichess serves

async function loadOpeningBook() {
    if (openingBook) return openingBook;
    try {
        const r = await fetch(chrome.runtime.getURL('src/options/pages/review/openings.json'));
        // Keyed through keyOf on both sides: the table carries this chess.js's en-passant square
        // after every double step, while a FEN pasted from lichess, python-chess or Stockfish has '-',
        // so the loaded position itself (1.e4, 1.e4 c5) had no name (audit 3.1.332 ANALYSIS-3). No
        // two of the 3,810 keys fold onto one.
        const table = r.ok ? await r.json() : {};
        openingBook = new Map(Object.entries(table).map(([k, name]) => [keyOf(k), name]));
    } catch (e) { openingBook = new Map(); }
    return openingBook;
}

function pieceCount(fen) {
    return (String(fen).split(' ')[0].match(/[a-zA-Z]/g) || []).length;
}

// Async on purpose, guarded by position: the book is a fetch and the tablebase is a network round
// trip, and by the time either answers the board may show a different position. An answer for a
// position no longer on screen is dropped, never drawn.
async function renderExtras(pos) {
    const opEl = $('an_opening'), tbEl = $('an_tb');
    if (!opEl && !tbEl) return;

    if (anVariant() !== 'chess') {
        // the opening table and the lichess tablebase both describe standard chess and nothing else
        if (opEl) opEl.textContent = '';
        if (tbEl) tbEl.textContent = '';
        return;
    }
    if (opEl) {
        const book = await loadOpeningBook();
        if (positions[cursor]?.fen !== pos.fen) return;
        // the deepest named position on the way HERE, so stepping back through the moves walks back
        // through the names too
        let name = null;
        for (let i = 0; i <= cursor && i < positions.length; i++) {
            const hit = book.get(keyOf(positions[i].fen));
            if (hit) name = hit;
        }
        opEl.textContent = name || '';
    }

    if (tbEl) {
        if (pieceCount(pos.fen) > TB_MAX_MEN) { tbEl.textContent = ''; return; }
        if (!tbCache.has(pos.fen)) {
            // the line still holds the PREVIOUS position's verdict and move; for the round trip (up
            // to the worker's 4 s abort, on every revisit of a failing position) it read as this
            // one's (audit 3.1.329 ANALYSIS-4)
            tbEl.textContent = '';
            const res = await new Promise(resolve => {
                try {
                    chrome.runtime.sendMessage({tablebaseLookup: {fen: pos.fen, variant: 'chess'}}, (r) => {
                        resolve(chrome.runtime.lastError || !r || r.error ? null : r);
                    });
                } catch (e) { resolve(null); }
            });
            // NEVER CACHE A FAILURE, as the worker does not: offline, a lichess cooldown or a timeout
            // used to blank this position's verdict until the options tab was reloaded (audit 3.1.328
            // ANALYSIS-6). The next visit asks again.
            if (res) tbCache.set(pos.fen, res);
        }
        if (positions[cursor]?.fen !== pos.fen) return;
        const tb = tbCache.get(pos.fen);
        if (!tb || !tb.category) { tbEl.textContent = ''; return; }
        const best = tb.moves?.[0]?.uci;
        const san = best ? sanOf(pos.fen, best) : '';
        // A chosen local folder Chrome no longer lets the worker read answered online in silence here,
        // while the panel says so (audit 3.1.330 CONTEXT-3, follow-up L33): the same note, same string.
        const allow = tb.localNeedsAllow
            ? ' ' + MephistoI18n.t('panel.tb.local_allow', '(online: the local folder needs Re-allow in Settings)') : '';
        const words = tbWords(tb);
        tbEl.textContent = words ? `Tablebase: ${words}${san && tb.category !== 'draw' ? ` - ${san}` : ''}${allow}` : '';
    }
}

// The panel's reading (popup.js tablebase_label), side-to-move relative as lichess reports it. dtm
// is a mate distance in PLIES, so a mate in 9 read "win in 17" here; dtz only counts plies to a
// capture or pawn move, which is no distance to a win; and no count at all is not a count of zero.
function tbWords(tb) {
    const c = tb.category;
    const hasDtm = tb.dtm != null, hasDtz = tb.dtz != null;
    const n = Math.abs((hasDtm ? tb.dtm : tb.dtz) ?? 0);
    const m = Math.ceil(n / 2);
    if (c === 'win') return hasDtm ? `mate in ${m}` : hasDtz ? `winning, DTZ ${n}` : 'winning';
    if (c === 'loss') return hasDtm ? `mated in ${m}` : hasDtz ? `losing, DTZ ${n}` : 'losing';
    if (c === 'cursed-win') return hasDtz ? `winning, DTZ ${n} (50-move drawn)` : 'winning (50-move drawn)';
    if (c === 'blessed-loss') return 'loss (50-move drawn)';
    // lichess's other categories in words, not their raw tokens; 'unknown' says nothing at all
    // (audit 3.1.333 ANALYSIS-9)
    if (c === 'maybe-win') return 'winning, or drawn by the 50-move rule';
    if (c === 'maybe-loss') return 'losing, or drawn by the 50-move rule';
    if (c === 'syzygy-win') return hasDtz ? `winning, DTZ ${n}` : 'winning';
    if (c === 'syzygy-loss') return hasDtz ? `losing, DTZ ${n}` : 'losing';
    if (c === 'draw') return 'draw';
    return '';
}

// ---- opening book -------------------------------------------------------------------------------
// A book here is a position -> moves table. JSON and PGN are read directly. A Polyglot .bin is
// kept as its raw bytes and answered by binary search on its Zobrist keys (see below).

async function onBookFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    try {
        if (/\.bin$/i.test(file.name)) {
            // A Polyglot book keys positions by its own Zobrist hash (lib/polyglot-random.js), so
            // this branch is not a text format at all. The bytes are KEPT AS THEY ARE: the entries
            // are sorted by key, so bufferLookup answers a position by binary search, as the panel's
            // book does. Expanding them into a Map cost ~150 bytes of heap per 16-byte entry and hung
            // or crashed this tab on a big book (audit 3.1.330 ANALYSISB-3).
            const buffer = await file.arrayBuffer();
            const count = polyglotPositions(buffer);
            if (!count) throw new Error('that .bin has no readable entries');
            bookMoves = {name: file.name, polyglot: buffer};
            status(`Book loaded: ${file.name}, ${count} positions.`);
            renderBook();
            return;
        }
        const text = await file.text();
        const entries = new Map();
        if (/\.json$/i.test(file.name)) {
            // {fen: ["e2e4", ...]} or {fen: [{uci, weight}]}
            for (const [fen, moves] of Object.entries(JSON.parse(text))) {
                entries.set(keyOf(fen), (Array.isArray(moves) ? moves : []).map(m =>
                    typeof m === 'string' ? {uci: m, weight: 1} : {uci: m.uci, weight: +m.weight || 1}));
            }
        } else {
            // a PGN book: every game walked, every position counted
            for (const game of Core.parsePgn(text)) {
                const c = new Chess('chess', game.startFen || undefined);   // books are standard chess
                for (const rec of game.moves) {
                    const san = typeof rec === 'string' ? rec : rec.san;
                    const k = keyOf(c.fen());
                    // chess.js THROWS on a null or illegal move, so `if (!mv)` alone never ran and
                    // one bad game rejected the whole book. It ends that game and no other.
                    let mv = null;
                    try { mv = c.move(san); } catch (e) { /* the game ends here */ }
                    if (!mv) break;
                    const uci = mv.from + mv.to + (mv.promotion || '');
                    const list = entries.get(k) || [];
                    const hit = list.find(x => x.uci === uci);
                    if (hit) hit.weight++; else list.push({uci, weight: 1});
                    entries.set(k, list);
                }
            }
        }
        bookMoves = {name: file.name, entries};
        status(`Book loaded: ${file.name}, ${entries.size} positions.`);
        renderBook();
    } catch (err) {
        status('Could not read that book: ' + (err.message || err), 'err');
    }
}

// A book position's key: placement, turn, castling and the en-passant square ONLY when a pawn of
// the side to move stands beside it (the polyglotKey rule). This chess.js writes the square after
// every double step, lichess, python-chess and Stockfish write '-' unless a capture is possible, so
// a JSON book from any of them missed every position after 1.e4, 1.d4, 1...c5 (audit 3.1.330
// ANALYSISB-4). Board and book keys both pass through here, so they agree whichever wrote them.
function keyOf(fen) {
    const [placement = '', turn = '', castling = '', ep = '-'] = String(fen).trim().split(/\s+/);
    let keep = '-';
    if (/^[a-h][36]$/.test(ep)) {
        const rows = placement.split('/');                 // rows[0] is rank 8
        const at = (f, r) => {
            let i = 0;
            for (const ch of rows[8 - r] || '') {
                if (ch >= '1' && ch <= '8') { i += +ch; continue; }
                if (i === f) return ch;
                i++;
            }
            return '';
        };
        const f = ep.charCodeAt(0) - 97, r = turn === 'w' ? +ep[1] - 1 : +ep[1] + 1, pawn = turn === 'w' ? 'P' : 'p';
        if (at(f - 1, r) === pawn || at(f + 1, r) === pawn) keep = ep;
    }
    return [placement, turn, castling, keep].join(' ');
}

// Distinct positions in a sorted Polyglot buffer: one pass comparing each 64-bit key as two 32-bit
// halves, so counting allocates nothing (no BigInt, no Map) whatever the book's size.
function polyglotPositions(buffer) {
    const view = new DataView(buffer), end = Math.floor(buffer.byteLength / 16) * 16;
    let count = 0, hi = -1, lo = -1;
    for (let o = 0; o < end; o += 16) {
        const h = view.getUint32(o), l = view.getUint32(o + 4);
        if (h !== hi || l !== lo) { count++; hi = h; lo = l; }
    }
    return count;
}

function renderBook() {
    const wrap = $('an_book_wrap'), host = $('an_book_lines'), meta = $('an_book_meta');
    if (!wrap || !host) return;
    const pos = positions[cursor];
    // A book is standard-chess theory (Polyglot keys and the PGN reader are standard chess), and a
    // variant's opening shares placement, turn and castling with it, so its moves showed as "Book
    // moves" under Crazyhouse or Atomic. Standard only, like renderExtras and the panel's own book
    // (audit 3.1.330 ANALYSISB-5); Chess960 is out too, its castling is not the book's.
    const on = !!(cfg('an_book') && bookMoves && pos && anVariant() === 'chess');
    wrap.classList.toggle('hidden', !on);
    if (!on) return;
    // a .bin is keyed by the format's own hash; a PGN/JSON book is keyed by the position text
    const raw = bookMoves.polyglot ? lookupPolyglot(bookMoves.polyglot, pos.fen)
                                   : (bookMoves.entries?.get(keyOf(pos.fen)) || []);
    const list = raw.slice().sort((a, b) => b.weight - a.weight).slice(0, 5);
    if (meta) meta.textContent = bookMoves.name;
    // a share of the whole book entry, not of the five rows shown (audit 3.1.333 ANALYSIS-4)
    const total = raw.reduce((a, b) => a + b.weight, 0) || 1;
    host.innerHTML = list.length ? list.map((m, i) =>
        lineRow(i, '#7d8a91', sanOf(pos.fen, m.uci), '', `${Math.round(m.weight / total * 100)}%`,
                Core.clamp(m.weight / total * 100, 2, 100), m.uci)).join('')
        : '<div class="an-lrow"><span></span><span class="an-lval">out of book</span><span></span></div>';
    wireLineClicks(host);
}

// ---- move list ----------------------------------------------------------------------------------

// The move list is the TREE now. The mainline renders as the familiar numbered rows; wherever a
// node has more than one child, the alternatives render underneath as indented, parenthesised lines
// (each recursively carrying its own sub-variations). Every cell knows its node, so clicking any
// move -- mainline or buried three variations deep -- walks the board back into that line.
const nodeIndex = new Map();   // id -> node, rebuilt per render (the tree is tiny)

function moveNumberOf(node) {
    // the ply is the DEPTH, not an array index: variations share their depth with the mainline
    let ply = 0;
    for (let n = node; n.parent; n = n.parent) ply++;
    // numbered from the start FEN (Core.plyMove), like pgnText: a set-up position can be move 30
    return Core.plyMove(treeRoot.fen, ply - 1);
}

function varLineHtml(node) {
    // one variation: this node onward, down FIRST children, with sub-variations nested
    const parts = [];
    let n = node;
    let first = true;
    while (n) {
        const {num, white} = moveNumberOf(n);
        const prefix = white ? `${num}. ` : (first ? `${num}... ` : '');
        parts.push(`<span class="an-mcell an-vcell" data-node="${n.id}">${prefix}${esc(n.san || '')}</span>`);
        for (const alt of n.children.slice(1)) parts.push(`<span class="an-var">(${varLineHtml(alt)})</span>`);
        n = n.children[0];
        first = false;
    }
    return parts.join(' ');
}

function renderMoves() {
    const el = $('an_moves');
    if (!el) return;
    nodeIndex.clear();
    (function index(n) { nodeIndex.set(n.id, n); n.children.forEach(index); })(treeRoot);
    // the mainline of the tree (first children all the way), rendered in numbered pairs; a node
    // with siblings drops its variation block after the row the branching move appears in
    const main = [];
    for (let n = treeRoot.children[0]; n; n = n.children[0]) main.push(n);
    const rows = [];
    // A Black-to-move start opens with an empty White cell. Paired from the first move, Black's
    // reply sat in White's column as move 1 and disagreed with Copy PGN.
    const blackFirst = !Core.plyMove(treeRoot.fen, 0).white;
    const cells = blackFirst ? [null, ...main] : main;
    for (let i = 0; i < cells.length; i += 2) {
        const w = cells[i], b = cells[i + 1];
        const {num} = Core.plyMove(treeRoot.fen, i - (blackFirst ? 1 : 0));
        rows.push(`<div class="an-mrow"><span class="an-mnum">${num}</span>`
            + `<span class="an-mcell" ${w ? `data-node="${w.id}"` : ''}>${w ? esc(w.san || '') : '...'}</span>`
            + `<span class="an-mcell" ${b ? `data-node="${b.id}"` : ''}>${esc(b?.san || '')}</span></div>`);
        for (const branchOwner of [w, b]) {
            // siblings of a MAINLINE move: the variations you could have played instead
            if (!branchOwner?.parent || branchOwner.parent.children[0] !== branchOwner) continue;
            for (const alt of branchOwner.parent.children.slice(1)) {
                rows.push(`<div class="an-mrow an-vrow"><span class="an-mnum"></span>`
                    + `<span class="an-vline">(${varLineHtml(alt)})</span></div>`);
            }
        }
    }
    el.innerHTML = rows.join('')
        || '<div class="an-mrow"><span class="an-mnum"></span><span class="an-mcell">play a move</span><span></span></div>';
    el.querySelectorAll('[data-node]').forEach(c =>
        c.addEventListener('click', (e) => { e.stopPropagation(); goNode(nodeIndex.get(+c.dataset.node)); }));
}

function highlightMove() {
    document.querySelectorAll('.an-mcell.an-sel').forEach(e => e.classList.remove('an-sel'));
    const sel = document.querySelector(`.an-mcell[data-node="${treeNode?.id}"]`);
    if (sel) { sel.classList.add('an-sel'); sel.scrollIntoView({block: 'nearest'}); }
}

// ---- ENGINE VS ENGINE ---------------------------------------------------------------------------
// Two engines play each other on this board, colours alternating, and the page keeps the score. The
// page's own analysis stands down for the length of it (go/playMove/analyseNow all check `match`):
// the match owns the board, and a second search on the same machine would be a third engine
// competing for the cores the two players were promised.
//
// SAME ENGINE AGAINST ITSELF. The offscreen host keys an engine on its CLIENT ID (engines.js, "ONE ID
// PER ENGINE") and builds a fresh WASM instance per init, so the two sides get two ids and are two
// separate engines with separate hash tables, even when both are the same build. The native hosts
// are different: the service worker runs ONE process per host name for every port that asks, so a
// native engine against itself would be one process, one hash table, playing both sides. Refused.
//
// Standard chess and Chess960 only. chess.js's game-over methods know nothing of a variant's own
// ending (the hill, the third check, an exploded king), so a match in a variant would play on past
// the result and report the wrong one.
const MATCH_VARIANTS = ['chess', 'fischerandom'];
// A game still going after 200 moves is adjudicated a draw rather than left to run all night.
const MATCH_MAX_PLIES = 400;
const MATCH_HASH = 32;       // MB per side: two engines, and a depth/ms budget that never fills more
// The cap keeps a match bounded in time: a per-move budget is never longer than this, however
// the form is set. (The offscreen lease no longer cuts a longer move: engines ping every 15 s.)
const MATCH_MAX_MS = 60000;
let match = null;            // {running, stopped, engines, games, names, budget, fen} -- the last match stays for its table; fen is what render() redraws mid-match

function matchRefusal(a, b, variant, engines) {
    const kind = (id) => engines.find(e => e.id === id)?.kind;
    if (!kind(a) || !kind(b)) return 'Pick an engine for both sides.';
    if (!MATCH_VARIANTS.includes(variant))
        return 'A match needs to know when a game is over, and this page can only tell that for standard chess and Chess960.';
    if (a === b && kind(a) === 'native')
        return 'A native engine cannot play itself: both sides would be one process sharing one hash table. Pick the WASM build for one side.';
    if (variant === 'fischerandom' && (kind(a) === 'native' || kind(b) === 'native'))
        return 'The native hosts are set up for standard chess only; use WASM engines for Chess960.';
    return null;
}

// How the game stands after `plies` moves, or null while it is still on. Checkmate first: a mate
// delivered on the hundredth quiet ply is a mate, not a fifty-move draw.
function matchOutcome(c, plies) {
    if (c.isCheckmate()) return {result: c.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate'};
    if (c.isStalemate()) return {result: '1/2-1/2', reason: 'stalemate'};
    if (c.isInsufficientMaterial()) return {result: '1/2-1/2', reason: 'insufficient material'};
    if (c.isThreefoldRepetition()) return {result: '1/2-1/2', reason: 'threefold repetition'};
    if (+(c.fen().split(' ')[4] || 0) >= 100) return {result: '1/2-1/2', reason: '50-move rule'};
    if (plies >= MATCH_MAX_PLIES) return {result: '1/2-1/2', reason: `move cap (${MATCH_MAX_PLIES / 2} moves)`};
    return null;
}

// An engine's UCI move played through the legal list, so nothing chess.js would reject is played.
// Chess960 engines castle as KING TAKES OWN ROOK (e1h1); chess.js keeps the king's destination
// (e1g1), so that one shape is translated by which side the rook stands on.
function matchMove(c, uci) {
    const from = uci.slice(0, 2), to = uci.slice(2, 4), promo = uci[4] || '';
    const legal = c.moves({verbose: true});
    let m = legal.find(x => x.from === from && x.to === to && (x.promotion || '') === promo);
    if (!m) {
        const p = c.get(from), r = c.get(to);
        if (p?.type === 'k' && r?.type === 'r' && r.color === p.color) {
            const flag = to[0] > from[0] ? 'k' : 'q';
            m = legal.find(x => x.from === from && x.flags.includes(flag));
        }
    }
    return m ? c.move(m.san) : null;
}

// From engine A's side: a point for a win, half for a draw; an unfinished game counts for nobody.
function matchScore(games) {
    const s = {a: 0, b: 0, w: 0, d: 0, l: 0};
    for (const g of games) {
        if (g.result === '1/2-1/2') { s.a += 0.5; s.b += 0.5; s.d++; continue; }
        if (g.result !== '1-0' && g.result !== '0-1') continue;
        const aWon = (g.result === '1-0') === (g.white === 'A');
        if (aWon) { s.a++; s.w++; } else { s.b++; s.l++; }
    }
    return s;
}

// One game as PGN. The reason rides as a closing comment, the way match tools write it, because the
// Termination tag has a fixed vocabulary that says "normal" for all of mate, stalemate and repetition.
function matchPgn(g, names, event, variant, standardFen) {
    const tags = [['Event', event], ['Site', 'Mephisto Analysis'], ['Round', String(g.round)],
                  ['White', names[g.white]], ['Black', names[g.white === 'A' ? 'B' : 'A']], ['Result', g.result]];
    if (variant === 'fischerandom') tags.push(['Variant', 'Chess960']);
    if (g.startFen !== standardFen) tags.push(['SetUp', '1'], ['FEN', g.startFen]);
    const [, side, , , , full] = g.startFen.split(' ');
    let num = +full || 1, white = side !== 'b';
    const body = [];
    g.sans.forEach((san, i) => {
        if (white) body.push(`${num}.`);
        else if (i === 0) body.push(`${num}...`);
        body.push(san);
        if (!white) num++;
        white = !white;
    });
    if (g.reason) body.push(`{${g.reason}}`);
    body.push(g.result);
    return tags.map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n') + '\n\n' + body.join(' ');
}

function matchStatus(text, kind) {
    const el = $('an_match_status');
    if (el) { el.textContent = text; el.className = 'an-status' + (kind ? ` an-${kind}` : ''); }
}

function syncMatchUi() {
    const running = !!match?.running;
    for (const id of ['an_match_run', 'an_match_a', 'an_match_b', 'an_match_kind', 'an_match_value',
                      'an_match_from', 'an_match_games']) {
        const el = $(id);
        if (el) el.disabled = running;
    }
    const stop = $('an_match_stop');
    if (stop) stop.disabled = !running;
}

function matchEvent(m) {
    return `Mephisto engine match, ${m.budget.kind === 'depth' ? `depth ${m.budget.value}` : `${m.budget.value} ms`} per move`;
}

function renderMatch() {
    const out = $('an_match_games_out'), ta = $('an_match_pgn');
    if (!out || !match) return;
    const {names, games} = match;
    const s = matchScore(games);
    const rows = games.map((g, i) => `<tr><td>${g.round}</td><td>${esc(names[g.white])}</td>`
        + `<td>${esc(names[g.white === 'A' ? 'B' : 'A'])}</td><td>${esc(g.result)}</td>`
        + `<td>${esc(g.reason || (match.running && i === games.length - 1 ? 'playing' : ''))}</td>`
        + `<td>${Math.ceil(g.sans.length / 2)}</td>`
        + `<td>${match.running ? '' : `<button class="set-btn" type="button" data-game="${i}">Load</button>`}</td></tr>`).join('');
    out.innerHTML = `<table class="an-match-t"><tr><th>#</th><th>White</th><th>Black</th><th>Result</th>`
        + `<th>Reason</th><th>Moves</th><th></th></tr>${rows}</table>`;
    // Load puts the game on the analysis board as an ordinary PGN, so it can be stepped through
    out.querySelectorAll('[data-game]').forEach(btn => btn.addEventListener('click', () => {
        const g = games[+btn.dataset.game];
        if (!g || !$('an_pgn')) return;
        $('an_pgn').value = matchPgn(g, names, matchEvent(match), match.variant, match.standardFen);
        loadFromInput();
        $('an-board')?.scrollIntoView({block: 'start'});
    }));
    const pgns = games.filter(g => g.sans.length)
        .map(g => matchPgn(g, names, matchEvent(match), match.variant, match.standardFen));
    if (ta) { ta.value = pgns.join('\n\n'); ta.classList.toggle('hidden', !pgns.length); }
    const scored = s.w + s.d + s.l;
    if (!match.running) {
        matchStatus(`${names.A} ${s.a} - ${s.b} ${names.B}` + (scored ? `  (A: +${s.w} =${s.d} -${s.l})` : '')
            + (match.stopped ? ' - stopped' : '') + (match.error ? ` - ${match.error}` : ''),
            match.error ? 'err' : undefined);
    }
}

function fmtCp(cp) {
    if (cp == null) return '';
    return Core.isMateScore(cp) ? `${cp > 0 ? '' : '-'}M${Core.MATE_CP - Math.abs(cp)}`
        : `${cp > 0 ? '+' : ''}${(cp / 100).toFixed(2)}`;
}

async function runMatch() {
    if (match?.running) return;
    const a = $('an_match_a')?.value, b = $('an_match_b')?.value;
    const variant = anVariant();
    const why = matchRefusal(a, b, variant, ENGINES);
    if (why) return matchStatus(why, 'err');
    const kind = $('an_match_kind')?.value === 'time' ? 'time' : 'depth';
    const raw = Math.floor(+$('an_match_value')?.value || 0);
    const value = kind === 'depth' ? Core.clamp(raw || 8, 1, AN_DEPTH_MAX) : Core.clamp(raw || 500, 10, MATCH_MAX_MS);
    // a typed number gets past min/max: show the budget that is actually played
    const valueField = $('an_match_value');
    if (valueField) valueField.value = String(value);
    const n = Core.clamp(Math.floor(+$('an_match_games')?.value || 1), 1, 100);
    // the rules are captured once: a variant switched mid-match must not change the games still to come
    const rules = (fen) => fen === undefined ? new Chess(variant) : new Chess(variant, fen);
    const standardFen = rules().fen();
    const startFen = $('an_match_from')?.value === 'current' ? (positions[cursor]?.fen || standardFen) : standardFen;
    if (matchOutcome(rules(startFen), 0)) return matchStatus('That position is already over; there is no game to play from it.', 'err');
    const label = (id) => ENGINES.find(e => e.id === id)?.label || id;
    // the same engine on both sides still needs two names, or the table cannot say who won
    const names = a === b ? {A: `${label(a)} (A)`, B: `${label(b)} (B)`} : {A: label(a), B: label(b)};
    match = {running: true, stopped: false, engines: [], games: [], names, variant, standardFen,
             budget: {kind, value}, error: null};
    syncMatchUi();
    // the page's own search stops FIRST, through its own queue, and stays stopped (analyseNow checks)
    analyseChain = analyseChain.then(stopSearch, stopSearch);
    await analyseChain;
    const arrows = $('an_arrows');
    if (arrows) arrows.innerHTML = '';
    const opts = {variant, limitKind: kind, limitValue: value, multipv: 1, threads: 1, hash: MATCH_HASH};
    try {
        matchStatus(`Loading ${names.A} and ${names.B}...`);
        const ea = makeEngine(a, opts, 'analysis-match-a');
        const eb = makeEngine(b, opts, 'analysis-match-b');
        match.engines = [ea, eb];
        await Promise.all([ea.start(), eb.start()]);
        for (let i = 0; i < n && !match.stopped; i++) {
            const aWhite = i % 2 === 0;
            const g = {round: i + 1, white: aWhite ? 'A' : 'B', startFen, sans: [], result: '*', reason: ''};
            match.games.push(g);
            const side = {w: aWhite ? ea : eb, b: aWhite ? eb : ea};
            const who = {w: aWhite ? names.A : names.B, b: aWhite ? names.B : names.A};
            // a new game is a new game to the engines too: no hash carried over from the last one
            for (const e of [ea, eb]) { e.send?.('ucinewgame'); await e.isready?.(); }
            const c = rules(startFen);
            match.fen = startFen;
            board?.position(startFen);
            renderMatch();
            while (!match.stopped) {
                const end = matchOutcome(c, g.sans.length);
                if (end) { Object.assign(g, end); break; }
                const turn = c.turn(), fenBefore = c.fen();
                const res = await side[turn].analyse(fenBefore, turn);
                if (match.stopped) break;
                const uci = res?.lines?.[0]?.pv?.[0];
                const mv = uci ? matchMove(c, uci) : null;
                if (!mv) {
                    // a move that is not legal here loses, the rule every match tool plays by
                    g.result = turn === 'w' ? '0-1' : '1-0';
                    g.reason = `${who[turn]} gave no legal move (${uci || 'none'})`;
                    break;
                }
                g.sans.push(mv.san);
                match.fen = c.fen();
                board?.position(match.fen);
                renderEval({fen: fenBefore, turn}, res);
                const cp = res.lines[0].cp;
                const line = `Game ${i + 1}/${n} - move ${Math.ceil(g.sans.length / 2)}: ${who[turn]} played ${mv.san}`
                    + (cp != null ? ` (${fmtCp(cp)})` : '');
                matchStatus(line);
                status(line);
            }
            if (match.stopped && g.result === '*') g.reason = 'stopped';
        }
    } catch (e) {
        if (!match.stopped) match.error = String(e.message || e);
    } finally {
        for (const e of match.engines) { try { e.dispose?.(); } catch (err) { /* */ } }
        match.running = false;
        syncMatchUi();
        renderMatch();
        // A native host is ONE process per engine name, shared with this page's own analysis: the
        // match configured it for one thread and one line, so the page's engine is rebuilt to put
        // its own settings back. WASM engines had their own instances and need nothing.
        // ...unless the page has been left: teardown() already freed its engines, and resuming here
        // would build a fresh one behind a page nobody is looking at
        if (location.hash.startsWith('#analysis')) {
            const nat = [a, b].filter(id => ENGINES.find(e => e.id === id)?.kind === 'native');
            if (nat.includes(cfg('an_engine'))) reloadEngine(); else go(cursor);
            if (nat.includes(cfg('an_engine2'))) reloadEngine2();
        }
    }
}

function stopMatch() {
    if (!match?.running) return;
    match.stopped = true;
    // stopSearch makes the running analyse() return on its bestmove; the loop then sees `stopped`
    for (const e of match.engines) { try { e.stopSearch?.(); } catch (err) { /* */ } }
    matchStatus('Stopping...');
}

// ---- helpers ------------------------------------------------------------------------------------

// a drop (Fairy's 'N@f3+') is played by its SAN, anything else as from+to+promotion
function moveUci(c, uci) {
    return uci.includes('@') ? c.move(uci.replace(/[+#]$/, ''))
                             : c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
}

function sanOf(fen, uci) {
    if (!uci) return '';
    try {
        return moveUci(newChess(fen), uci)?.san || uci;
    } catch (e) { return uci; }
}

function pvText(fen, pv, n) {
    try {
        const c = newChess(fen);
        const out = [];
        for (const uci of (pv || []).slice(0, n)) {
            const mv = moveUci(c, uci);
            if (!mv) break;
            out.push(mv.san);
        }
        return out.slice(1).join(' ');
    } catch (e) { return ''; }
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
        ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

define({
    title: 'Analysis',
    page: new AnalysisPage(),
});
