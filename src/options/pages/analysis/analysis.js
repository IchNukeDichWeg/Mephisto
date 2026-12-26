// The Analysis page: a big board you can PLAY on, with what a human of a chosen rating would play
// beside what the engine wants. That contrast is the point, so the human model is a permanent column.
// Shared, not rebuilt: engine drivers (util/engines.js), arithmetic (review-core.js), board (panel-board.js).
import {define} from "../../framework/require.js";
import {SettingsPage} from "../../util/SettingsPage.js";
const {bufferLookup: lookupPolyglot} = self.MephistoPolyglot;
import {wirePgnDrop} from "../../util/dragdrop.js";
import {refreshLimitWarnings} from "../../util/limits.js";
import {showLargeGame, hideLargeGame, esc, nodesText} from "./large-board.js";

const Core = self.MephistoReviewCore;
const {ENGINES, MAIA_BANDS, makeEngine, retune, nativeHostAvailable,
       takesRating, ratingSteps, ratingFor, humanLabel} = self.MephistoEngines;

const $ = (id) => document.getElementById(id);
// the English default is also what the logic tests read: they run the page's code without MephistoI18n
const tr = (key, dflt, vars) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.t(key, dflt, vars)
    : String(dflt).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)));
// A count grouped in the page's language: a Polyglot book holds millions of positions, and
// "2345678 positions" cannot be read at a glance. Never the browser's own locale.
const countText = (n) => {
    const lang = typeof MephistoI18n !== 'undefined' && MephistoI18n.lang || 'en';
    try { return new Intl.NumberFormat(lang, {maximumFractionDigits: 0}).format(n); } catch (e) { return String(n); }
};
// A decimal in the page's language (41,2 in German), with the same no-MephistoI18n fallback as tr()
const numText = (x, digits) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.num(x, digits) : Number(x).toFixed(digits));

// its own settings: an analysis runs on different numbers from live play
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
    an_time: 61,          // AN_INFINITE
    an_depth: 22,         // plies; its own key so a kind switch never reads seconds as plies
};

// The search-time slider: 1..60 seconds, and one notch past 60 that means `go infinite`.
const AN_INFINITE = 61;
// the depth slider's ceiling: 40 plies is already a very long sit on the WASM builds
const AN_DEPTH_MAX = 40;

function cfg(key) {
    const raw = MephistoConfig.get(key);
    if (raw == null || raw === '') return CFG[key];
    try { return JSON.parse(raw) ?? CFG[key]; } catch (e) { return CFG[key]; }
}
function setCfg(key, value) { MephistoConfig.set(key, JSON.stringify(value)); }

let board = null, flipped = false;
// THE LINE IS A VIEW OF A TREE: `positions` is the path from the start through the current node and
// on down its first children, and `cursor` an index into it. A move adds (or follows) a child.
let positions = [];      // the current line: [{fen, turn, san, uci, ...node}], index 0 = the start
let cursor = 0;
let treeRoot = null;     // the start node; every node is {fen, turn, san, uci, parent, children[]}
let treeNode = null;     // the node on screen == positions[cursor]
// 'w' or 'b' while the user plays that side against the engine, '' for analysis. Never stored: a page
// that opened in the middle of a game nobody remembers would look like a page without an engine.
let playing = '';
let nodeSeq = 0;         // ids for the move-list markup

// Which rules the board plays by; every Chess() is built through newChess so the variant reaches all
// of it. Human model, bands, tablebase and opening names are standard chess only. The English name is
// also the PGN [Variant] tag, so it stays here; the panel's key gives the name a user reads.
const AN_VARIANTS = [
    ['chess', 'Standard', 'panel.standard'], ['fischerandom', 'Chess960', 'panel.chess960'],
    ['crazyhouse', 'Crazyhouse', 'panel.crazyhouse'], ['3check', 'Three-check', 'panel.three_check'],
    ['kingofthehill', 'King of the Hill', 'panel.king_of_the_hill'], ['antichess', 'Antichess', 'panel.antichess'],
    ['atomic', 'Atomic', 'panel.atomic'], ['horde', 'Horde', 'panel.horde'], ['racingkings', 'Racing Kings', 'panel.racing_kings'],
    ['trapdoor', 'Trap Door', 'an.trap_door'],
];
// the variants only Fairy-Stockfish can analyse; chess + 960 run on any mainline SF (UCI_Chess960)
const FAIRY_ONLY = ['crazyhouse', '3check', 'kingofthehill', 'antichess', 'atomic', 'horde', 'racingkings'];
const FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
// Trap Door Chess has rules of its own (lib/trapdoor.js) and an engine of its own, which plays nothing else
const TRAPDOOR_ENGINE = 'trapdoor-native';
function anVariant() { return String(cfg('an_variant') || 'chess'); }
const variantName = (id) => {
    const v = AN_VARIANTS.find(x => x[0] === id);
    return !v ? id : v[2] ? tr(v[2], v[1]) : v[1];
};
const engineLabel = (id) => ENGINES.find(e => e.id === id)?.label || id;
// a setting and its `<key>_select` moved together
function setPick(key, value) {
    setCfg(key, value);
    const sel = $(`${key}_select`);
    if (sel) sel.value = value;
}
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
// chess.js keeps no crazyhouse pockets and misreads the "~" promoted mark (Q~), so both are lifted
// out of a FEN here and tracked on the node. The FEN box and a PGN's [FEN] tag both come through.
function liftHoldings(fen, v) {
    const lifted = Core.liftPromoted(v === 'crazyhouse' ? Core.bracketPocket(fen) : fen);
    const promoted = lifted.promoted.join(',');
    fen = lifted.fen;
    const held = /\[([a-zA-Z]*)\]/.exec(fen);
    if (!held) return {holdings: {w: '', b: ''}, promoted, fen};
    return {holdings: {w: (held[1].match(/[A-Z]/g) || []).join('').toLowerCase(),
                       b: (held[1].match(/[a-z]/g) || []).join('')},
            promoted, fen: fen.replace(/\[[a-zA-Z]*\]/, '')};
}
function newChess(fen, v = anVariant()) {
    return fen === undefined ? new Chess(v) : new Chess(v, fen);
}

// crazyhouse only: pockets and promoted squares live on the node (a captured PROMOTED piece is
// pocketed as a pawn). `??` for promoted: '' after capturing the last one is a value.
function mkNode(fen, turn, san, uci, parent, extra = {}) {
    return {fen, turn, san, uci, parent, children: [], id: ++nodeSeq,
            holdings: extra.holdings || (parent ? parent.holdings : {w: '', b: ''}),
            promoted: extra.promoted ?? (parent ? parent.promoted : ''),
            checksLeft: extra.checksLeft || (parent ? parent.checksLeft : {w: 3, b: 3})};
}

// the flat view: back through the parents, forward down the FIRST children
function relinkLine() {
    const back = [];
    for (let n = treeNode; n; n = n.parent) back.unshift(n);
    let tip = treeNode;
    const fwd = [];
    while (tip.children[0]) { tip = tip.children[0]; fwd.push(tip); }
    positions = back.concat(fwd);
    cursor = back.length - 1;
}

// The position AS THE ENGINE MUST SEE IT: Fairy reads holdings in brackets after the placement and
// checks left as a W+B field after the en-passant square (both verified on the shipped build).
function engineFen(pos) {
    const v = anVariant();
    if (v === 'crazyhouse') {
        const parts = pos.fen.split(' ');
        // without the "~" mark Fairy pockets a captured promoted queen as a queen (measured, 14.0.1)
        const marks = (pos.promoted || '').split(',').filter(Boolean);
        if (marks.length) parts[0] = Core.markPromoted(parts[0], marks);
        const held = (pos.holdings?.w || '').toUpperCase() + (pos.holdings?.b || '').toLowerCase();
        parts[0] = `${parts[0]}[${held}]`;
        return parts.join(' ');
    }
    if (v === '3check') {
        const parts = pos.fen.split(' ');
        const c = pos.checksLeft || {w: 3, b: 3};
        // no leading "+": Fairy then shifts the move counters onto the check field (start = mate in 6)
        parts.splice(4, 0, `${c.w}+${c.b}`);
        return parts.join(' ');
    }
    return pos.fen;
}
let engine = null;       // the analysis engine
let human = null;        // the human model, started and stopped INDEPENDENTLY of the engine
let humanKey = null;     // which model+band is loaded
let liveSearch = null;
let evalCache = new Map();   // engineFen(pos) -> result: pockets and check counts are not in the plain fen
let humanCache = new Map();
let bandCache = new Map();
let bookMoves = null;    // {name, entries: Map(positionKey -> [{uci, weight}])} or {name, polyglot: ArrayBuffer}
let boardResizeObs = null;
let searchTimer = null;  // the budget's stopwatch; null whenever the budget is the infinite notch
let lastBands = null;    // the chart as last drawn, so the export can describe what is on screen
let tbCache = new Map(); // fen -> tablebase answer
let tbAsked = new Map(); // fen -> the lookup under way, which a second draw of the position joins
// true while SettingsPage fills the form from the store (see pullConfigValues below)
let pulling = false;
// a listener for a USER's pick: the pull's synthetic events do not count as one
const picked = (fn) => (e) => { if (!pulling) fn(e); };

class AnalysisPage extends SettingsPage {
    // cfg() reads the STORE, not the form, so loadStart() in init() already analyses with the stored
    // values. The pull fires a 'change' on every select and checkbox, and the listeners took each one
    // for a pick: each engine was disposed and rebuilt again and again before the search that stays
    // (10 searches started per column on one visit, headless with a second engine set; 1 now).
    pullConfigValues() {
        pulling = true;
        try { super.pullConfigValues(); } finally { pulling = false; }
        // init()'s notes, said now: MephistoI18n.apply() after init() puts the idle line back over them
        if (this.notes?.length) status(this.notes.join(' '));
        this.notes = null;
    }

    init() {
        fillSelects();
        for (const [key, label, type] of [
            ['an_engine', 'Engine:', 'select'], ['an_human', 'Human model:', 'select'], ['an_band', 'Rating:', 'select'],
            ['an_lines', 'Lines:', 'input'], ['an_threads', 'Threads:', 'input'], ['an_hash', 'Hash:', 'input'],
            ['an_wdl', 'Win / draw / loss:', 'checkbox'], ['an_book', 'Opening book:', 'checkbox'],
            ['an_time', 'Search time:', 'range'], ['an_limit_kind', 'Budget kind:', 'select'],
            ['an_depth', 'Search depth:', 'range'], ['an_game', 'Game:', 'select'], ['an_variant', 'Variant:', 'select'],
            ['an_engine2', 'Second engine:', 'select'],
        ]) this.registerFormElement(key, label, type, CFG[key]);

        // THE TWO ENGINES ARE INDEPENDENT: a human-model switch must not restart the analysis
        $('an_human_select')?.addEventListener('change', picked(() => { syncBandRow(); reloadHuman(); }));
        $('an_band_select')?.addEventListener('change', picked(() => reloadHuman()));
        $('an_engine_select')?.addEventListener('change', picked(() => {
            const refused = refuseFairyOnly('an_engine', FAIRY_ENGINE);
            reloadEngine();
            if (refused) { status(refused); return; }
            const note = swapNote(cfg('an_engine'));
            if (note) status(note);
        }));
        $('an_game_select')?.addEventListener('change', picked(() => applyGame()));
        $('an_variant_select')?.addEventListener('change', picked(() => onVariantChange()));
        $('an_play_select')?.addEventListener('change', (e) => setPlaying(e.target.value));
        $('an_engine2_select')?.addEventListener('change', picked(() => {
            const refused = refuseFairyOnly('an_engine2', '');
            reloadEngine2();
            if (refused) status(refused);
        }));
        for (const id of ['an_lines_input', 'an_threads_input', 'an_hash_input'])
            $(id)?.addEventListener('change', () => retuneEngines());
        // the -/+ boxes: SettingsPage.initSteppers' behaviour, for a page that is not a settings page
        for (const btn of document.querySelectorAll('.an-grid .set-step-btn')) {
            btn.addEventListener('click', () => {
                const input = btn.parentElement.querySelector('input[type=number]');
                if (!input) return;
                const step = +input.step || 1;
                let val = (+input.value || 0) + (+btn.dataset.step) * step;
                if (input.min !== '') val = Math.max(+input.min, val);
                if (input.max !== '') val = Math.min(+input.max, val);
                if (val === +input.value) return;
                input.value = val;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
            });
        }
        // a number the machine cannot honour gets one amber sentence, live as it is typed
        const anWarn = () => refreshLimitWarnings($('an_limits_warn'), $('an_threads_input')?.value, $('an_hash_input')?.value);
        for (const id of ['an_threads_input', 'an_hash_input']) $(id)?.addEventListener('input', anWarn);
        setTimeout(anWarn, 300);   // once the stored values have been pulled into the form
        $('an_wdl_checkbox')?.addEventListener('change', picked(() => (cfg('an_wdl') ? retuneEngines() : render())));
        $('an_book_checkbox')?.addEventListener('change', () => renderBook());
        // the budget needs no engine reload (it is never a setoption); letting go restarts the search
        for (const id of ['an_time_range', 'an_depth_range']) $(id)?.addEventListener('input', () => syncTimeUi());
        for (const id of ['an_time_range', 'an_depth_range', 'an_limit_kind_select'])
            $(id)?.addEventListener('change', picked(() => { syncTimeUi(); go(cursor); }));

        $('an_load')?.addEventListener('click', () => loadFromInput());
        wirePgnDrop(document.getElementById('an-form'), $('an_pgn'), (text) => {
            if (match?.running) return;   // Setup is locked then (syncMatchUi), and a dropped file is a Load
            $('an_pgn').value = text;
            loadFromInput();
        });
        $('an_start')?.addEventListener('click', () => { $('an_pgn').value = ''; loadStart(); });
        $('an_paste')?.addEventListener('click', pasteFromClipboard);
        $('an_book_btn')?.addEventListener('click', () => $('an_book_file')?.click());
        $('an_cmp')?.addEventListener('click', () => compareNets().catch(e => status(String(e.message || e), 'err')));
        $('an_book_file')?.addEventListener('change', onBookFile);
        $('an_first')?.addEventListener('click', () => step(0));
        $('an_prev')?.addEventListener('click', () => step(cursor - 1));
        $('an_next')?.addEventListener('click', () => step(cursor + 1));
        $('an_last')?.addEventListener('click', () => step(positions.length - 1));
        // renderPockets too: render() does not draw the pocket strips
        $('an_flip')?.addEventListener('click', () => { flipped = !flipped; buildBoard(); render(); renderPockets(); });
        $('an_copy_fen')?.addEventListener('click', () => copyOut(fullFen(positions[cursor]), 'FEN'));
        $('an_copy_pgn')?.addEventListener('click', () => copyOut(pgnText(), 'PGN'));
        $('an_export')?.addEventListener('click', (e) => exportPosition(e.currentTarget));
        $('an_match_run')?.addEventListener('click', () => runMatch());
        $('an_match_stop')?.addEventListener('click', () => stopMatch());
        $('an_match_copy')?.addEventListener('click', () => copyOut($('an_match_pgn')?.value || '', 'PGN'));
        // a unit switch moves the number and runMatch's own bounds with it: 8 plies is not 8 ms
        $('an_match_kind')?.addEventListener('change', (e) => {
            const v = $('an_match_value');
            if (!v) return;
            const depth = e.target.value === 'depth';
            v.min = depth ? '1' : '10';
            v.max = String(depth ? AN_DEPTH_MAX : MATCH_MAX_MS);
            v.value = depth ? '8' : '500';
        });
        document.addEventListener('keydown', onKey, {signal: this.visit});
        this.visit.addEventListener('abort', teardown);
        syncBandRow();
        syncTimeUi();
        // what the pull's events used to settle, settled once before the first search: a Fairy-only
        // variant stored beside a mainline engine (an imported profile) is put right as a pick would
        // be, and the Chess960 swap notes are shown
        this.notes = [refuseFairyOnly('an_engine', FAIRY_ENGINE), refuseFairyOnly('an_engine2', ''),
                      ...['an_engine', 'an_engine2'].map(k => swapNote(cfg(k)))].filter(Boolean);
        loadStart();
        watchBoardSize();
        requestAnimationFrame(() => { buildBoard(); render(); });
        // after the stored values are in the form (the same wait anWarn uses above), and only on THIS
        // visit: fired after a quick leave, a stored shogi/xiangqi started a hidden `go infinite` that
        // nothing stopped, behind Settings
        const gen = pageGen;
        setTimeout(() => { if (gen === pageGen) applyGame(true); }, 300);
    }
}

// SHOGI AND XIANGQI ARE NOT CHESS VARIANTS HERE: large-board.js has its own board and engine.
// Switching to one stands the whole chess side down; switching back rebuilds it.
function largeGame() { const g = String(cfg('an_game') || 'chess'); return g === 'chess' ? '' : g; }
function largeOpts() {
    const depth = String(cfg('an_limit_kind')) === 'depth'
        ? Math.max(1, Math.min(AN_DEPTH_MAX, +cfg('an_depth') || CFG.an_depth)) : 0;
    const secs = +cfg('an_time');
    const {threads, hash} = engineOpts();
    // its own number of lines: engineOpts() has one while the chess board is set to play, which this board cannot
    return {multipv: Math.max(1, +cfg('an_lines')), threads, hash, depth, secs: secs >= AN_INFINITE ? 0 : secs};
}
function applyGame(initial) {
    const g = largeGame();
    $('an-form')?.classList.toggle('an-large-on', !!g);
    if (g) {
        stopMatch();
        // through the analysis queue, like reloadEngine, or a starting search lands on a disposed engine
        analyseChain = analyseChain.then(async () => {
            await stopSearch();
            if (engine) { try { engine.dispose?.(); } catch (e) { /* */ } engine = null; }
            if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
            if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        }, () => {});
        // ...and behind a human build already loading on humanChain
        humanChain = humanChain.then(() => {
            if (largeGame() && human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        }, () => {});
        bandRun++;   // see reloadHuman
        showLargeGame(g, largeOpts);
    } else if (!initial) {
        hideLargeGame();
        requestAnimationFrame(() => { buildBoard(); render(); });
        reloadEngine2();   // the human model rebuilds on the first position asked about
        reloadEngine();
    }
}

function onKey(e) {
    if (!$('an_board') || /input|textarea|select/i.test(e.target?.tagName || '')) return;
    if (largeGame()) return;   // the chess board is only HIDDEN under shogi/xiangqi
    // Alt/Cmd+arrow is the browser's Back/Forward: stepping the board and preventDefault blocked it (as in Review)
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.key === 'ArrowLeft') { step(cursor - 1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { step(cursor + 1); e.preventDefault(); }
    // Space plays the engine's first choice, read off the rendered row (legal HERE); with no move to
    // play, space still scrolls. On a focused button or link Space is that control's own press: Chrome
    // keeps focus on a clicked button, so Flip then Space played a move and swallowed the press.
    else if (e.key === ' ' || e.code === 'Space') {
        if (e.target?.closest?.('button, a, [role="button"]')) return;
        const uci = topEngineUci();
        if (uci) { playUci(uci); e.preventDefault(); }
    }
}

function topEngineUci() {
    if (playing) return '';   // the hidden rows are the position before
    return $('an_engine_lines')?.querySelector('.an-lrow[data-uci]')?.dataset.uci || '';
}

// Every engine as an option, after `head`; a native one whose host is not installed is greyed out.
// `probes` (id -> promise) is shared by the selects of one fill: every probe opens its own port, and
// the worker starts a host process per options-page port, so four selects each probing every native
// engine launched four of each at once, and a slow start marked a select's engine "(not installed)".
function fillEngineSelect(sel, head = '', probes = new Map()) {
    sel.innerHTML = head + ENGINES.map(e => `<option value="${e.id}">${e.label}</option>`).join('');
    for (const e of ENGINES.filter(x => x.kind === 'native')) {
        if (!probes.has(e.id)) probes.set(e.id, nativeHostAvailable(e.id));
        probes.get(e.id).then(ok => {
            const opt = [...sel.options].find(o => o.value === e.id);
            // null = no answer in time, not "not installed" (engines.js NATIVE_PROBE_MS)
            if (opt && ok === false) { opt.disabled = true; opt.text = tr('an.not_installed', '{engine} (not installed)', {engine: e.label}); }
        });
    }
}

function fillSelects() {
    const probes = new Map();   // one host probe per native engine for the whole page (fillEngineSelect)
    const es = $('an_engine_select');
    if (es && !es.options.length) fillEngineSelect(es, '', probes);
    const vs = $('an_variant_select');
    if (vs && !vs.options.length) {
        vs.innerHTML = AN_VARIANTS.map(([id]) => `<option value="${id}">${esc(variantName(id))}</option>`).join('');
    }
    const e2 = $('an_engine2_select');
    if (e2 && !e2.options.length) fillEngineSelect(e2, `<option value="">${esc(tr('ui.off', 'Off'))}</option>`, probes);
    // the match offers exactly what the analysis can run
    for (const [id, dflt] of [['an_match_a', cfg('an_engine')], ['an_match_b', 'stockfish-11-hce']]) {
        const ms = $(id);
        if (!ms || ms.options.length) continue;
        fillEngineSelect(ms, '', probes);
        ms.value = ENGINES.some(e => e.id === dflt) ? dflt : ENGINES[0].id;
    }
    const hs = $('an_human_select');
    if (hs && !hs.options.length) {
        hs.innerHTML = ['maia', 'maia2', 'maia3'].map(k => `<option value="${k}">${humanLabel(k)}</option>`).join('')
                     + `<option value="">${esc(tr('ui.off', 'Off'))}</option>`;
    }
    const bs = $('an_band_select');
    if (bs && !bs.options.length) bs.innerHTML = bandSteps(cfg('an_human')).map(b => `<option value="${b}">${b}</option>`).join('');
}

// The readout is JUST THE NUMBER, as on every slider row; only the active kind's slider is visible.
function syncTimeUi() {
    const kind = String(cfg('an_limit_kind') || 'time');
    const t = $('an_time_range'), d = $('an_depth_range'), out = $('an_time_unit');
    t?.classList.toggle('hidden', kind === 'depth');
    d?.classList.toggle('hidden', kind !== 'depth');
    const depth = kind === 'depth', el = depth ? d : t, max = depth ? AN_DEPTH_MAX : AN_INFINITE;
    if (!el) return;
    const v = Math.max(1, Math.min(max, +el.value || (depth ? CFG.an_depth : AN_INFINITE)));
    if (out) out.textContent = depth ? String(v) : v >= AN_INFINITE ? '∞' : `${v}s`;
    el.style.setProperty('--fill', `${((v - 1) / (max - 1)) * 100}%`);
}

function syncBandRow() {
    const row = $('an_band_row'), bs = $('an_band_select');
    if (!row || !bs) return;
    // the Maia nets are standard chess only -- in a variant the whole human column stands down
    row.style.display = (cfg('an_human') && anVariant() === 'chess') ? '' : 'none';
    const want = bandSteps(cfg('an_human'));
    if ([...bs.options].map(o => o.value).join() !== want.join()) {
        const keep = bs.value;
        bs.innerHTML = want.map(b => `<option value="${b}">${b}</option>`).join('');
        bs.value = want.includes(keep) ? keep : '1500';
        setCfg('an_band', bs.value);
    }
}

function status(text, kind, id = 'an_status') {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'an-status' + (kind ? ` an-${kind}` : '');
}

function loadStart() {
    const c = newChess();
    treeRoot = mkNode(c.fen(), c.turn(), null, null, null);   // a root's pockets and check counts start empty and full
    treeNode = treeRoot;
    relinkLine();
    evalCache.clear(); evalCache2.clear(); humanCache.clear(); bandCache.clear();
    buildBoard();
    renderMoves();
    renderPockets();
    // the page's opening hint, not a blank line: Start position and an empty Load come back here too
    status(tr('an.idle', 'Set up a position, or just start playing on the board.'));
    go(0);
}

// lichess/PGN variant names -> this chess.js's ids. Unknown names load as standard with a note.
const PGN_VARIANTS = {
    'standard': 'chess', 'chess960': 'fischerandom', 'fischerandom': 'fischerandom',
    'fischerrandom': 'fischerandom', 'crazyhouse': 'crazyhouse', 'three-check': '3check',
    'threecheck': '3check', 'three check': '3check', 'king of the hill': 'kingofthehill',
    'kingofthehill': 'kingofthehill', 'antichess': 'antichess', 'giveaway': 'antichess',
    'atomic': 'atomic', 'horde': 'horde', 'racing kings': 'racingkings', 'racingkings': 'racingkings',
    // the panel's own Copy PGN writes its config ids; lichess's custom-start games are standard
    'chess': 'chess', '3check': '3check', 'from position': 'chess',
    'trap door': 'trapdoor', 'trapdoor': 'trapdoor', 'trap door chess': 'trapdoor',
};

// The [Variant] tag of the game that LOADS, the first in the text: searched for in the whole text, a tag on
// a later game of the same file switched the first one to the wrong rules.
const variantTag = (text) => (/\[\s*Variant\s/.test(text) ? Core.firstGame(text)?.tags.Variant?.trim() : '') || '';

// A variant change is a rules change: the engine is reloaded (UCI_Variant / UCI_Chess960), and one
// that cannot play the variant is switched to one that can -- Fairy answers an unknown variant by
// staying on the previous one.
function onVariantChange(quiet) {
    let v = anVariant();
    // the notes are written AFTER loadFromInput, whose every branch sets its own status line
    const notes = [];
    // A GAME IN THE BOX TAGGED WITH ITS OWN VARIANT DECIDES THE RULES (loadFromInput switches straight
    // back to it), so it is settled before the engine swaps. An unknown tag loads as standard.
    const tag = variantTag($('an_pgn')?.value || '');
    const forced = tag ? (PGN_VARIANTS[tag.toLowerCase()] || 'chess') : null;
    if (forced && forced !== v) {
        notes.push(tr('an.tag_forces_variant', 'The game in the box is tagged [Variant "{tag}"], so it is analysed as {variant}; clear the box to analyse {picked}.',
                      {tag, variant: variantName(forced), picked: variantName(v)}));
        v = forced;
        setPick('an_variant', v);
    }
    if (FAIRY_ONLY.includes(v)) {
        if (cfg('an_engine') !== FAIRY_ENGINE) {
            setPick('an_engine', FAIRY_ENGINE);
            if (!quiet) notes.push(tr('an.switched_to_fairy', 'Engine switched to Fairy-Stockfish: only it plays {variant}.', {variant: variantName(v)}));
        }
        if (cfg('an_engine2') && cfg('an_engine2') !== FAIRY_ENGINE) setPick('an_engine2', '');
    } else {
        // Trap Door and its engine come and go together
        const td = v === 'trapdoor', wrong = (id) => !!id && (id === TRAPDOOR_ENGINE) !== td;
        if (wrong(cfg('an_engine'))) {
            setPick('an_engine', td ? TRAPDOOR_ENGINE : CFG.an_engine);
            if (!quiet) notes.push(tr('an.switched_engine', 'Engine switched to {engine} for {variant}.', {engine: engineLabel(cfg('an_engine')), variant: variantName(v)}));
        }
        if (wrong(cfg('an_engine2'))) setPick('an_engine2', '');
    }
    // the Chess960 swap note even on a quiet change: the Engine select still shows the native engine
    for (const k of ['an_engine', 'an_engine2']) {
        const note = swapNote(cfg(k));
        if (note) notes.push(note);
    }
    syncBandRow();
    if (v !== 'chess' && human) reloadHuman();   // frees the net the variant cannot use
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

// An engine select under a Fairy-only variant: a mainline Stockfish gets no UCI_Variant and reads
// the pocket / check-counter FEN as standard chess, or dies on it. A refused pick is put back to
// `fallback` and the note returned; '' when the pick stands.
function refuseFairyOnly(key, fallback) {
    const v = anVariant(), id = cfg(key);
    if (id && (id === TRAPDOOR_ENGINE) !== (v === 'trapdoor')) {
        setPick(key, !fallback ? '' : v === 'trapdoor' ? TRAPDOOR_ENGINE : FAIRY_ONLY.includes(v) ? fallback : CFG.an_engine);
        return tr('an.trapdoor_pick', 'Trap Door Chess and its engine go together: {engine} does not play {variant}.',
            {variant: variantName(v), engine: engineLabel(id)});
    }
    if (!id || id === FAIRY_ENGINE || !FAIRY_ONLY.includes(v)) return '';
    setPick(key, fallback);
    // "(WASM)": the native Fairy host is refused here too
    return MephistoI18n.t('an.fairy_only_pick', 'Only Fairy-Stockfish (WASM) plays {variant}; {engine} was not loaded.',
        {variant: variantName(v), engine: engineLabel(id)});
}

// The line for an engine engineFor() swaps on this board, '' for one it runs as picked.
function swapNote(id) {
    const use = engineFor(id);
    return use === id ? '' : tr('an.swap_960', '{engine} cannot castle in Chess960; using {use} here.',
                                {engine: engineLabel(id), use: engineLabel(use)});
}

// One box takes either: a FEN is placement data followed by a side to move, anything else is a game.
function loadFromInput() {
    const text = ($('an_pgn')?.value || '').trim();
    if (!text) return loadStart();
    // an unknown tag's warning goes IN FRONT of the load's own line, which would overwrite it
    let warn = '';
    const say = (t, kind) => status(warn ? `${warn} ${t}`.trim() : t, warn ? 'err' : kind);
    // The box replayed under rules `v`: the start node and the load's own line, or a throw. Nothing on
    // the page changes here, so a failed load leaves the old tree whole.
    const read = (v) => {
        if (/^[rnbqkpRNBQKP1-8/~]+(\[[a-zA-Z]*\])?\s+[wb]\s/.test(text)) {
            let {holdings, promoted, fen: fenText} = liftHoldings(text, v);
            const parts = fenText.split(/\s+/);
            // chess.js does NOT reliably throw on junk
            if ((parts[0] || '').split('/').length !== 8 || parts.length < 4) {
                throw new Error(tr('an.err_not_fen', 'That does not look like a FEN.'));
            }
            let checksLeft = {w: 3, b: 3};
            if (v === '3check') ({left: checksLeft, fen: fenText} = threeCheckCounts(fenText));
            const c = newChess(fenText, v);
            checkStartPos(c, parts[0], v);
            return {root: mkNode(c.fen(), c.turn(), null, null, null, {holdings, promoted, checksLeft}),
                    line: [tr('an.loaded_position', 'Position loaded.')]};
        }
        const game = Core.firstGame(text);
        if (!game) throw new Error(tr('an.err_no_game', 'No game found in that text.'));
        let start = game.startFen || undefined, checksLeft = {w: 3, b: 3}, holdings = {w: '', b: ''}, promoted = '';
        if (start) ({holdings, promoted, fen: start} = liftHoldings(start, v));
        if (start && v === '3check') ({left: checksLeft, fen: start} = threeCheckCounts(start));
        const c = newChess(start, v);
        if (start) checkStartPos(c, start.split(/\s+/)[0], v);
        const root = mkNode(c.fen(), c.turn(), null, null, null,
                            {holdings, promoted, checksLeft});
        let at = root;
        for (const rec of game.moves) {
            const san = typeof rec === 'string' ? rec : rec.san;
            // chess.js THROWS on an illegal SAN rather than returning null
            let mv = null;
            try { mv = san.includes('@') ? playDrop(c, san) : c.move(san); } catch (e) { /* illegal here */ }
            if (!mv) throw new Error(tr('an.err_illegal_move', 'Illegal move in the PGN: {san}', {san}));
            if (mv.half) continue;   // Trap Door: `c7=Q` is played by the queen's move after it
            const child = mkNode(c.fen(), c.turn(), mv.san, uciOfMove(mv), at, nodeExtras(at, mv, v));
            at.children.push(child);
            at = child;
        }
        // the parser is lenient by design, so say what it understood; one or two plies are one move
        let n = 0;   // plies
        for (let x = root; x.children[0]; x = x.children[0]) n++;
        return {root, line: [n === 0 ? tr('an.loaded_none', 'No moves were understood in that text.')
                             : n < 3 ? tr('an.loaded_one', 'Only 1 move understood -- check the text.')
                             : tr('an.loaded_moves', 'Loaded {n} moves.', {n: Math.ceil(n / 2)}), n === 0 ? 'err' : undefined]};
    };
    let loaded;
    try {
        // a [Variant] tag decides the rules BEFORE anything is replayed
        const tag = variantTag(text);
        if (tag) {
            const known = PGN_VARIANTS[tag.toLowerCase()];
            // an unknown tag (the panel's Duck, Seirawan, ...) loads as standard, not the board's variant
            const v = known || 'chess';
            if (!known) warn = tr('an.variant_unknown', 'Variant "{tag}" is not one this board can play -- loading as standard.',
                                  {tag});
            if (v !== anVariant()) {
                // replayed under the tag's rules FIRST: switching first swapped the engine and analysed
                // the OLD game under the new rules, and a game that then failed to load left it so
                read(v);
                setPick('an_variant', v);
                onVariantChange(true);
                return;    // onVariantChange re-enters loadFromInput under the new rules
            }
        }
        loaded = read(anVariant());
    } catch (e) {
        return say(String(e.message || e), 'err');
    }
    treeRoot = loaded.root;
    treeNode = treeRoot;
    say(...loaded.line);
    relinkLine();
    evalCache.clear(); evalCache2.clear(); humanCache.clear(); bandCache.clear();
    buildBoard();
    renderMoves();
    renderPockets();
    go(cursor);
}

// A pasted start position has to be one a game can reach: an impossible one wedges the engine, and
// with the side NOT to move in check Stockfish exits and the wasm build crashes out of bounds (the
// guard popup.js has for a scraped board). Antichess and atomic kings may stand "attacked".
// `placement` is the board field with pockets and promoted marks already lifted; `v` the rules.
function checkStartPos(c, placement, v = anVariant()) {
    if (['chess', 'fischerandom'].includes(v)) {
        const n = (re) => (placement.match(re) || []).length;
        const ranks = placement.split('/');
        if (n(/K/g) !== 1 || n(/k/g) !== 1) throw new Error(tr('an.err_kings', 'Each side needs exactly one king.'));
        if (n(/[PNBRQK]/g) > 16 || n(/[pnbrqk]/g) > 16 || n(/P/g) > 8 || n(/p/g) > 8) {
            throw new Error(tr('an.err_too_many', 'Too many pieces for a chess position.'));
        }
        if (/[Pp]/.test(ranks[0] + ranks[7])) throw new Error(tr('an.err_pawn_rank', 'A pawn cannot stand on the first or last rank.'));
    }
    if (v !== 'antichess' && v !== 'atomic' && !c.fallen?.() && c._isKingAttacked(c.turn() === 'w' ? 'b' : 'w')) {
        // the large board says this key after "Not a Xiangqi FEN:", so it is lower-case; here it opens the line
        const why = tr('an.err_king_en_prise', 'the side not to move is in check, so this position cannot happen -- check whose turn it is');
        throw new Error(why.charAt(0).toUpperCase() + why.slice(1));
    }
}

// a drop's identity is its SAN ('P@e5'); a normal move's is from+to+promotion. A castle takes chess.js's
// `lan`: king takes rook in Chess960 (f1h1), or O-O from f1 was the same move as Kg1 and followed its branch;
// e1g1 everywhere else.
function uciOfMove(mv) {
    return mv.san?.includes('@') ? mv.san.replace(/[+#]$/, '')
         : /[kq]/.test(mv.flags || '') ? mv.lan
         : mv.from + mv.to + (mv.promotion || '');
}

// A crazyhouse drop played by the rules: this chess.js plays ANY drop (occupied square, pawn on the
// back rank, own king left in check). Returns the move, or null -- `c` is spent then.
function playDrop(c, san) {
    const sq = /@([a-h][1-8])/.exec(san)?.[1];
    const side = c.turn();
    if (!sq || c.get(sq)) return null;
    if ((san[0] === '@' || san[0].toLowerCase() === 'p') && /[18]$/.test(sq)) return null;
    const mv = c.move(san);
    return mv && !c._isKingAttacked(side) ? mv : null;
}

// The node state a move carries forward under rules `v`: crazyhouse pockets + promoted squares,
// three-check counts.
function nodeExtras(parent, mv, v = anVariant()) {
    const out = {};
    if (v === 'crazyhouse') {
        let {w, b} = parent.holdings || {w: '', b: ''};
        const squares = (parent.promoted || '').split(',').filter(Boolean);
        const drop = mv.san?.includes('@');
        if (drop) {
            const type = mv.san[1] === '@' ? mv.san[0].toLowerCase() : 'p';
            if (mv.color === 'w') w = w.replace(type, '');
            else b = b.replace(type, '');
        } else {
            if (mv.captured) {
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
            if (mv.color === 'w') c.w = Math.max(0, c.w - 1); else c.b = Math.max(0, c.b - 1);
        }
        out.checksLeft = c;
    }
    return out;
}

// The line as it stands, ready to paste somewhere else; a set-up start carries its FEN tags.
// THE FULL FEN EVERYWHERE IT LEAVES THE PAGE: chess.js fen() has no pockets or check counts.
function fullFen(pos) { return pos ? engineFen(pos) : ''; }

function pgnText() {
    const start = positions[0]?.fen;
    const body = [];
    for (let i = 1; i < positions.length; i++) {
        const {num, white} = Core.plyMove(start, i - 1);
        if (white) body.push(`${num}.`);
        else if (i === 1) body.push(`${num}...`);
        body.push(positions[i].san || '');
    }
    // an unknown stored variant writes an empty tag, not its raw id
    const varTag = anVariant() !== 'chess' ? `[Variant "${AN_VARIANTS.find(v => v[0] === anVariant())?.[1] ?? ''}"]\n` : '';
    const startFull = fullFen(positions[0]);
    const initialFull = fullFen({fen: newChess().fen(), holdings: {w: '', b: ''}, checksLeft: {w: 3, b: 3}});
    const tags = (start && startFull !== initialFull)
        ? `${varTag}[SetUp "1"]\n[FEN "${startFull}"]\n\n` : (varTag ? varTag + '\n' : '');
    return (tags + body.join(' ')).trim();
}

async function copyOut(text, what) {
    if (!text) return status(tr('an.copy_none', 'There is no {what} to copy yet.', {what}), 'err');
    try {
        await navigator.clipboard.writeText(text);
        status(tr('an.copy_done', '{what} copied.', {what}));
    } catch (e) { status(tr('an.copy_failed', 'Could not copy the {what}: {err}', {what, err: e.message || e}), 'err'); }
}

// THE POSITION, NOT A PICTURE OF IT: one self-contained file (board, line, chart and the table
// behind it), stylesheets inlined and pieces embedded, as the review page exports. No scripts.
const AN_EXPORT_CSS = ['/src/options/options.css', '/src/options/pages/analysis/analysis.css',
                       '/lib/chessboard/chessboard.min.css'];

const AN_EXPORT_RESET = `
  html, body { margin: 0; padding: 0; }
  body { padding: 28px 22px 40px; }
  header, main, footer { padding-left: 0 !important; }
  main > .container { width: 100%; max-width: 1100px; margin: 0 auto; }
  .an-boardrow { --an-board-cap: max-content; }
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
        const bin = Array.from(new Uint8Array(await r.arrayBuffer()), b => String.fromCharCode(b)).join('');
        return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(bin)}`;
    } catch (e) { return null; }
}

// the chart's numbers as a table
function exportBandTable(bands) {
    if (!bands?.series?.length) return '';
    const {steps, series} = bands;
    const head = `<tr><th>${esc(tr('an.band', 'Rating'))}</th>${series.map(s => `<th>${esc(s.san)}</th>`).join('')}</tr>`;
    const rows = steps.map((b, i) =>
        `<tr><td>${esc(b)}</td>${series.map(s => `<td>${numText(s.ys[i] * 100, 1)}%</td>`).join('')}</tr>`).join('');
    return `<table class="an-export-t">${head}${rows}</table>`;
}

// the chart only if it was swept for this position, by the model now chosen
function bandsFor(pos) {
    // a variant's start position has standard chess's FEN: its export carried the human model's chess numbers
    if (anVariant() !== 'chess') return null;
    // an empty chart (a finished position) exports no heading over a table with no columns
    return lastBands?.pos?.fen === pos.fen && lastBands.kind === cfg('an_human') && lastBands.series?.length !== 0 ? lastBands : null;
}

async function exportPosition(btn) {
    const pos = positions[cursor];
    if (!pos || match?.running) return;   // the board shows the match, not pos (syncMatchUi)
    const label = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = tr('an.export_building', 'Building…'); }
    try {
        const css = (await Promise.all(AN_EXPORT_CSS.map(inlineText))).join('\n') + AN_EXPORT_RESET;
        const bands = bandsFor(pos);
        const wrap = document.createElement('div');
        wrap.innerHTML = `<div class="an-export-grid">`
            + `<div>${[$('an_pocket_top'), document.querySelector('.an-boardrow'), $('an_pocket_bottom')]
                .filter(el => el && !el.classList.contains('hidden')).map(el => el.outerHTML).join('')}</div>`
            + `<div>${bands ? $('an_bands_wrap')?.outerHTML || '' : ''}</div></div>`;
        // the nav buttons are dead in a file with no scripts, and the move list repeats the Moves section
        wrap.querySelectorAll('.an-hit, .an-band-cursor, .tooltipped .info-tooltip, .an-nav, .an-movescell')
            .forEach(el => el.remove());
        // the chart's readout needs this page's script: in the file it would be a dead Tab stop
        wrap.querySelectorAll('.an-band-svg').forEach(el => el.removeAttribute('tabindex'));

        // the pieces are extension URLs, which mean nothing outside this browser
        const seen = new Map();
        for (const img of [...wrap.querySelectorAll('img[src]')]) {
            if (!seen.has(img.src)) seen.set(img.src, await inlineImage(img.src));
            const data = seen.get(img.src);
            if (data) img.src = data; else img.remove();
        }

        const human = cfg('an_human') ? humanLabel(cfg('an_human')) : 'off';
        const pgn = pgnText();
        // the file speaks the page's language: the copied chart header is already translated
        const lang = typeof MephistoI18n !== 'undefined' && MephistoI18n.lang || 'en';
        const posH = tr('an.export_h_position', 'Position');
        const html = `<!doctype html>
<html lang="${esc(lang)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(posH)} - ${esc(pos.fen.split(' ')[0].slice(0, 24))}</title>
<style>${css}</style>
</head><body><main><div class="container">
<h3 class="set-h">${esc(posH)}</h3>
${wrap.innerHTML}
<h3 class="set-h">FEN</h3>
<p class="an-export-fen">${esc(fullFen(pos))}</p>
${pgn ? `<h3 class="set-h">${esc(tr('an.lg_moves', 'Moves'))}</h3><p class="an-export-fen">${esc(pgn)}</p>` : ''}
${bands ? `<h3 class="set-h">${esc(tr('an.export_h_bands', 'How often each move is played, by rating'))}</h3>
<p class="an-status">${esc(tr('an.export_human_note', 'Human model: {model}. Each figure is that move\'s share of ALL legal moves at that rating, so a row summing to under 100% is the rest of the moves, not a rounding error.', {model: human}))}</p>
${exportBandTable(bands)}` : ''}
<p class="an-status">${esc(tr('an.export_footer', 'Written by the Mephisto Chess Extension. Everything in this file was computed on the machine that wrote it; nothing was uploaded.'))}</p>
</div></main></body></html>`;

        const url = URL.createObjectURL(new Blob([html], {type: 'text/html'}));
        const a = document.createElement('a');
        a.href = url;
        a.download = `position-${pos.fen.split(' ')[0].replace(/\W+/g, '').slice(0, 24)}.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        status(tr('an.export_done', 'Position exported.'));
    } catch (e) {
        status(tr('an.export_failed', 'Could not build the export: {err}', {err: e.message || e}), 'err');
    } finally {
        // a match started while this built keeps the button locked (syncMatchUi)
        if (btn) { btn.disabled = !!match?.running; btn.textContent = label; }
    }
}

async function pasteFromClipboard() {
    try {
        const text = (await navigator.clipboard.readText() || '').trim();
        if (!text) return status(tr('an.clip_empty', 'The clipboard is empty.'), 'err');
        $('an_pgn').value = text;
        loadFromInput();
    } catch (e) { status(tr('an.clip_failed', 'Could not read the clipboard: {err}', {err: e.message || e}), 'err'); }
}

function engineOpts() {
    return {
        variant: anVariant(),
        // both transports stream through startInfinite; these are only the analyse() fallback
        limitKind: 'depth',
        limitValue: 22,
        multipv: playing ? 1 : Math.max(1, +cfg('an_lines')),   // more lines cost an opponent strength
        threads: Math.max(1, +cfg('an_threads')),
        hash: Math.max(16, +cfg('an_hash')),
        wdl: cfg('an_wdl') || undefined,   // never sent as false: an engine that has it on just has it hidden
    };
}

// CHESS960 RUNS ON WASM: the native hosts build a non-960 python-chess board that drops 960
// castling rights. Resolved per build, not saved: back on standard chess the stored pick returns.
const NATIVE_960_WASM = {'fairy-native': 'fairy-stockfish-14-nnue'};   // every other one: Stockfish 19
function engineFor(id) {
    if (!id || anVariant() !== 'fischerandom' || ENGINES.find(e => e.id === id)?.kind !== 'native') return id;
    return NATIVE_960_WASM[id] || 'stockfish-19-nnue';
}

// ONE ENGINE, EVEN WHEN TWO CALLERS ASK AT ONCE: a move during the seconds-long load built a second,
// orphaned engine that kept feeding the old position's lines. The builder is serialised.
let engineChain = Promise.resolve();
function ensureEngine() {
    engineChain = engineChain.then(buildEngine, buildEngine);
    return engineChain;
}
async function startEngine(id, clientId) {
    const gen = pageGen;
    const e = makeEngine(engineFor(id), engineOpts(), clientId);
    await e.start();
    return leftDuringLoad(gen, e) ? null : e;
}
// The numbers of engineOpts() for the engines that are up: their nets (112 MB for Stockfish 18) stay loaded. In
// the queue, because an option may only go out between two searches.
function retuneEngines() {
    const tune = async () => {
        await stopSearch();
        evalCache.clear(); evalCache2.clear();
        const want = engineOpts();
        if (engine && !await retune(engine, want)) { engine.dispose(); engine = null; }
        // a game against the engine frees the second one; the first analysis after it builds it again
        if (engine2 && (playing || !await retune(engine2, want))) { engine2.dispose(); engine2 = null; }
    };
    analyseChain = analyseChain.then(tune, tune);
    go(cursor);
}
// A CRASHED WASM ENGINE IS REBUILT: the offscreen host keeps the dead instance, so reusing it left the
// column "not running" on every later move until the page was reloaded.
function dropCrashed(e) {
    if (!e?.crashed) return e;
    try { e.dispose?.(); } catch (err) { /* the offscreen document is already gone */ }
    return null;
}
async function buildEngine() {
    engine = dropCrashed(engine);
    return engine || (engine = await startEngine(cfg('an_engine'), 'analysis'));
}

// THE SECOND ENGINE, side by side (does the 15MB net see what the 112MB one sees?): serialised like
// the first, with its own client id, cache and column, and the SAME budget.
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
    engine2 = dropCrashed(engine2);
    return engine2 || (engine2 = await startEngine(cfg('an_engine2'), 'analysis-b'));
}
function reloadEngine2() {
    evalCache2.clear();
    analyseChain = analyseChain.then(async () => {
        await stopSearch();
        if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
    }, () => {});
    const col = $('an_engine2_col');
    if (col) col.classList.toggle('hidden', !cfg('an_engine2'));
    go(cursor);
}

// Serialised too (humanFor() is not awaited). THE GENERATION OF THE ASK, not of the build, or a build
// queued before the page was left loads a Maia net behind Settings.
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
    if (human && humanKey === key && !human.crashed) return human;   // a crashed net is rebuilt
    if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; }
    const gen = pageGen;
    // the rating chart asks this same net (sweepBands), so it answers in the chart's lines: they cost it nothing
    const h = makeEngine(kind, {...engineOpts(), multipv: BAND_MULTIPV, maiaLevel: band}, 'analysis-human');
    await h.start();
    if (leftDuringLoad(gen, h)) return null;
    // switched to a chess variant while it loaded: nothing would ever use or free it
    if (anVariant() !== 'chess') { try { h.dispose?.(); } catch (e) { /* */ } return null; }
    human = h;
    humanKey = key;
    return human;
}

// Reload ONLY the analysis engine. The stop and dispose go through the SAME queue as the searches,
// or they could land between a search's stop and the next start.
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
    bandRun++;   // a sweep in flight is for the model being replaced
    syncBandRow();
    humanCache.clear();
    bandCache.clear();
    // NO HUMAN NET UNDER SHOGI OR XIANGQI (the form fires this before applyGame), NOR UNDER A CHESS
    // VARIANT (the nets know standard chess only); back on chess, humanFor rebuilds it.
    if (largeGame()) return;
    if (anVariant() !== 'chess') {
        if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
        if (positions[cursor]) renderHumanLines(positions[cursor], null);
        return;
    }
    // MAIA 3 IS ONE NET WITH A DIAL: a band change retunes the LIVE engine (SelfElo/OppoElo) instead
    // of reloading 92MB, as the panel does
    const dialKind = cfg('an_human');
    const dial = human && takesRating(dialKind) && String(humanKey || '').startsWith(`${dialKind}|`);
    if (dial) {
        const band = ratingFor(dialKind, cfg('an_band') || CFG.an_band);
        human.send(`setoption name SelfElo value ${band}`);
        human.send(`setoption name OppoElo value ${band}`);
        humanKey = `${dialKind}|${band}`;
    } else if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
    const pos = positions[cursor];
    if (!pos) return;
    renderHumanLines(pos, null);
    try {
        if (!dial) {
            const h = await ensureHuman();
            if (positions[cursor]?.fen !== pos.fen) return;   // stepped away during the load
            if (!h) {
                renderHumanLines(pos, null);
                // turned Off: clear its chart and arrow (not when the page was left mid-load)
                if (!cfg('an_human')) { renderArrows(pos, evalCache.get(engineFen(pos)), null); renderBands(pos); }
                return;
            }
        }
        await humanFor(pos);
        // stepped away: renderBands(pos) would cancel the new position's sweep
        if (positions[cursor]?.fen !== pos.fen) return;
        render();
        renderBands(pos);
    } catch (e) { humanUnavailable(pos, e); }
}

// teardown() bumps this: a build that finishes in a later generation is disposed on arrival and
// hands back null, instead of searching behind a page nobody is on.
let pageGen = 0;
function leftDuringLoad(gen, e) {
    if (gen === pageGen) return false;
    try { e.dispose?.(); } catch (err) { /* */ }
    return true;
}

function teardown() {
    pageGen++;
    bandRun++;   // ends a running sweep at its next band and every queued one before it builds
    if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null; }
    hideLargeGame();
    stopMatch();
    stopSearch();
    if (engine) { try { engine.dispose?.(); } catch (e) { /* */ } engine = null; }
    if (engine2) { try { engine2.dispose?.(); } catch (e) { /* */ } engine2 = null; }
    if (human) { try { human.dispose?.(); } catch (e) { /* */ } human = null; humanKey = null; }
    boardResizeObs?.disconnect();
    boardResizeObs = null;
    playing = '';
}

// Returns a promise: the next search must not start until this one has really finished, or its
// trailing info lines are read as the new position's.
function stopSearch() {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    const live = [liveSearch, liveSearch2].filter(Boolean);
    liveSearch = liveSearch2 = null;
    const stops = [];
    for (const s of live) { try { stops.push(Promise.resolve(s.stop())); } catch (e) { /* */ } }
    return stops.length ? Promise.all(stops) : Promise.resolve();
}

function go(ply) {
    if (!positions.length || match?.running) return;   // the match owns the board while it plays
    treeNode = positions[Core.clamp(ply, 0, positions.length - 1)];
    relinkLine();          // stepping BACK re-roots the forward tail on the mainline children
    render();
    renderPockets();
    analyseCurrent();
}

// The buttons and arrow keys: past either end nothing moves, and the running search goes on. go(cursor) is
// the "analyse this again" of the reloads.
function step(ply) {
    const to = Core.clamp(ply, 0, positions.length - 1);
    if (to !== cursor) go(to);
}

// jump to any node in the tree (a variation cell in the move list)
function goNode(n) {
    if (!n || n === treeNode || match?.running) return;
    treeNode = n;
    relinkLine();
    render();              // no renderMoves(): the list shows the tree, not where in it we stand, and a new list lost the highlight
    renderPockets();
    analyseCurrent();
}

// ONE ANALYSIS AT A TIME: two overlapping calls both got past `await stopSearch()` and started on one
// engine, which ignores a `position fen` while searching and streamed the old position's lines into
// the new column ("thinking..." while the depth kept climbing).
// ONLY THE NEWEST CALL RUNS: it reads the position when its turn comes, so ten quick steps queued ten searches
// of the last position, and a variant change searched its new position on the engine about to be replaced.
let analyseChain = Promise.resolve(), analyseSeq = 0;
function analyseCurrent() {
    // queued under the page visit that asked for it, or it starts `go infinite` behind Settings
    const gen = pageGen, my = ++analyseSeq;
    const run = () => (my === analyseSeq ? analyseNow(gen) : undefined);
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
    if (playing && !engineToMove(pos)) return stopSearch();
    setMeta($('an_engine_meta'), tr('an.thinking', 'thinking…'));
    // a column whose engine failed stops claiming a search (col: 'engine' | 'engine2')
    const notRunning = (col) => {
        const m = $(`an_${col}_meta`), l = $(`an_${col}_lines`);
        setMeta(m, tr('an.not_running', 'not running'));
        if (l) l.innerHTML = `<div class="an-lrow"><span></span><span class="an-lval">${esc(tr('an.not_running', 'not running'))}</span><span></span></div>`;
    };
    await stopSearch();                 // the previous search must be finished, not merely told to stop
    if (gen !== pageGen) return;
    let e;
    try { e = await ensureEngine(); } catch (err) {
        // the column stops claiming a search; the status line says why
        notRunning('engine');
        return status(String(err.message || err), 'err');
    }
    if (!e) return;                      // the page was left while it loaded; it has been disposed
    // the POSITION, not just the index: the same cursor can mean a different board a moment later
    if (cursor !== at || positions[at]?.fen !== pos.fen) return;
    if (playing) return engineReplies(e, pos);
    const secs = +cfg('an_time');
    // depth mode caps the go command itself; the meta reports the depth actually searched
    const wantDepth = String(cfg('an_limit_kind')) === 'depth'
        ? Math.max(1, Math.min(AN_DEPTH_MAX, +cfg('an_depth') || CFG.an_depth)) : 0;
    const meta1 = (res) => tr('an.meta_depth', 'depth {depth}', {depth: res.depth})
        + `${res.nodes ? ` · ${nodesText(res.nodes)}` : ''}${res.done ? ` · ${tr('an.meta_done', 'done')}` : ''}`;
    // One column's search, on the node's FULL state. A native search that failed says so, as a failed start does.
    // BACK ON A POSITION SEEN BEFORE its deeper lines stay up until this search has passed them, and a depth
    // that was reached is not searched again.
    const startColumn = (eng, col, cache, draw, failed) => {
        const fen = engineFen(pos), old = cache.get(fen);
        const show = (res) => {
            cache.set(fen, res);
            draw(res);
            setMeta($(`an_${col}_meta`), meta1(res), res.done ? 'done' : 'search');
        };
        if (wantDepth && old?.done && old.depth >= wantDepth) { show(old); return null; }
        return eng.startInfinite(fen, pos.turn, (res) => {
            if (cursor !== at || positions[at]?.fen !== pos.fen) return;
            show(old?.depth > res.depth ? {...old, done: res.done} : res);
        }, {depth: wantDepth, onError: (err) => {
            if (cursor !== at || positions[at]?.fen !== pos.fen) return;
            notRunning(col);
            status(failed(err), 'err');
        }});
    };
    const search = startColumn(e, 'engine', evalCache, (res) => {
        renderEval(pos, res);
        renderEngineLines(pos, res);
        renderArrows(pos, res, humanCache.get(humanCacheKey(pos.fen)));
    }, (err) => String(err.message || err));
    liveSearch = search;
    if (cfg('an_engine2')) {
        try {
            const e2 = await ensureEngine2();
            if (e2 && cursor === at && positions[at]?.fen === pos.fen) {
                setMeta($('an_engine2_meta'), tr('an.thinking', 'thinking…'));
                liveSearch2 = startColumn(e2, 'engine2', evalCache2, (res) => renderEngineLines(pos, res, true),
                                          (err) => engine2Unavailable(err));
            }
        } catch (err) {
            notRunning('engine2');
            status(engine2Unavailable(err), 'err');
        }
        // left while it loaded: humanFor below would build a Maia net under the NEW generation
        if (gen !== pageGen) return;
    }
    // THE TIME BUDGET: the last notch runs until the position changes; any other is a timed `stop`
    // rather than `go movetime`, so there is one search path. Depth mode runs no timer.
    if (!wantDepth && secs < AN_INFINITE) {
        searchTimer = setTimeout(() => {
            searchTimer = null;
            if (liveSearch !== search) return;
            // THROUGH THE QUEUE: the WASM search drains only at its bestmove, and a step landing in that
            // window would start on the still-busy engine
            const stop = () => (liveSearch === search ? stopSearch().then(() => true) : false);
            analyseChain = analyseChain.then(stop, stop);
            analyseChain.then((stopped) => {
                if (!stopped || cursor !== at || positions[at]?.fen !== pos.fen) return;
                const done = ` · ${tr('an.meta_done_secs', 'done ({secs}s)', {secs})}`;
                const m = $('an_engine_meta');
                if (m && m.dataset.state !== 'done') setMeta(m, m.textContent + done, 'done');
                // stop() swallows the second engine's own done frame; mark its row here
                const m2 = $('an_engine2_meta');
                if (m2 && m2.dataset.state === 'search') setMeta(m2, m2.textContent + done, 'done');
            }, () => {});
        }, secs * 1000);
    }
    humanFor(pos).then(() => { if (cursor === at) render(); })
        .catch((err) => { if (gen === pageGen && cursor === at) humanUnavailable(pos, err); });
    renderBands(pos);
    renderBook();
}

// PLAYING AGAINST THE ENGINE: it searches on its own turn only and its best move is played on the board,
// so nothing here gives the user a hint (the columns, the bar and the arrows are hidden, `an-playing`).
// Stepping back and moving there starts a new variation, which is how a move is taken back.
function setPlaying(side) {
    playing = side === 'w' || side === 'b' ? side : '';
    if ($('an_play_select')) $('an_play_select').value = playing;
    $('an-board')?.classList.toggle('an-playing', !!playing);
    if (playing) { flipped = playing === 'b'; buildBoard(); }
    else status(tr('an.idle', 'Set up a position, or just start playing on the board.'));
    if (playing) {
        // the rating chart and the second engine (retuneEngines) are hidden for the game, and work for nobody
        bandRun++;
        clearTimeout(prefetchTimer);
    }
    retuneEngines();   // one line while playing, and go(cursor) lets the engine move if it is its turn
}

// How the game on the board has ended by here, or null: the line is replayed, because a repetition is
// not in the position. Other variants say what the position itself shows, then count the same position by
// everything it consists of (pockets and checks are not in the FEN). Crazyhouse has no 50-move rule.
function playedOutcome(pos) {
    if (MATCH_VARIANTS.includes(anVariant())) {
        const c = newChess(positions[0].fen);
        for (const p of positions.slice(1, positions.indexOf(pos) + 1)) c.move(p.san);
        return matchOutcome(c, 0);
    }
    const over = gameOverAt(pos);
    if (over) return {result: over.cp === 0 ? '1/2-1/2' : over.cp > 0 ? '1-0' : '0-1', reason: over.word};
    const same = (p) => JSON.stringify([p.fen.split(' ').slice(0, 4), p.holdings, p.promoted, p.checksLeft]);
    if (positions.slice(0, positions.indexOf(pos) + 1).filter(p => same(p) === same(pos)).length > 2) return {result: '1/2-1/2', reason: 'threefold repetition'};
    if (anVariant() !== 'crazyhouse' && +pos.fen.split(' ')[4] >= 100) return {result: '1/2-1/2', reason: '50-move rule'};
    return null;
}

// False when the user is to move, the game is over, or an answer is already on the board (stepping through).
function engineToMove(pos) {
    const end = playedOutcome(pos);
    if (end) status(`${end.result}  ${matchReasonText(end)}`);
    else if (pos.turn === playing) status(tr('an.play_yours', 'Your move.'));
    else if (pos.children.length) status(tr('an.play_stepping', 'Go to one of your own moves to play on from there.'));
    else return true;
    return false;
}

const PLAY_DEFAULT_S = 2;   // per move, when the search time is the infinite notch
function engineReplies(e, pos) {
    status(tr('an.play_thinking', '{engine} is thinking…', {engine: engineLabel(engineFor(cfg('an_engine')))}));
    const depth = String(cfg('an_limit_kind')) === 'depth', secs = +cfg('an_time');
    e.opts.limitKind = depth ? 'depth' : 'time';
    e.opts.limitValue = depth ? Math.max(1, Math.min(AN_DEPTH_MAX, +cfg('an_depth') || CFG.an_depth))
        : 1000 * (secs > 0 && secs < AN_INFINITE ? secs : PLAY_DEFAULT_S);
    let stopped = false;
    const run = e.analyse(engineFen(pos), pos.turn);
    const search = {stop: () => { stopped = true; e.stopSearch(); return run.then(() => {}, () => {}); }};
    liveSearch = search;
    run.then((res) => {
        if (stopped) return;
        liveSearch = null;
        const uci = (res.lines || []).map(l => l.pv?.[0]).find(u => legalHere(pos.fen, u));
        if (!playing || positions[cursor] !== pos) return;
        if (uci) playUci(uci, true);
        else status(tr('an.play_no_move', '{engine} gave no move.', {engine: engineLabel(engineFor(cfg('an_engine')))}), 'err');
    }, (err) => { if (!stopped && positions[cursor] === pos) status(String(err.message || err), 'err'); });
}

// A column's meta line. `state` ('search' | 'done' | '') is what the budget timer reads: the words
// are translated, so matching "depth" or "done" in them no longer can.
function setMeta(el, text, state = '') {
    if (!el) return;
    el.textContent = text;
    el.dataset.state = state;
}
const engine2Unavailable = (err) => tr('an.engine2_unavailable', 'Second engine unavailable ({err})', {err: err?.message || err});

function humanCacheKey(fen) { return `${fen}|${cfg('an_human')}|${cfg('an_band')}`; }

async function humanFor(pos) {
    if (anVariant() !== 'chess' || largeGame()) return null;   // the nets know one game
    const key = humanCacheKey(pos.fen);
    if (humanCache.has(key)) return humanCache.get(key);
    const keep = (out) => { humanCache.set(key, out); return out; };
    const kind = cfg('an_human');
    // the sweep's answer for the selected band IS this column: no second forward pass
    const swept = bandCache.get(bandKey(pos.fen, kind))?.[cfg('an_band')];
    if (swept?.length) return keep(swept.slice(0, 5));
    const h = await ensureHuman();
    if (!h) return null;
    // A dial net's sweep runs on THIS engine, so its call goes through the sweep queue (mid-sweep it
    // would answer at whatever rating the dial was passing). Maia 1 has its own per-band engines.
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
        // a net replaced on purpose rejects its pending pass; its replacement answers instead
        if (h !== human) return null;
        throw err;
    }
    if (!res) return null;
    if (res.cached) return keep(res.cached.slice(0, 5));
    // THE NET'S OWN PROBABILITY (`maiaprob`), never renormalised over the lines shown: it is a share
    // of EVERY legal move. A rank decay, normalised, is the fallback for an older adapter.
    const raw = (res.lines || []).filter(l => l.pv?.[0]).slice(0, 5);
    const real = raw.every(l => l.prob != null);
    const w = raw.map((l, i) => real ? l.prob : Math.max(0.0001, Math.exp(-i * 0.9)));
    const total = real ? 1 : (w.reduce((a, b) => a + b, 0) || 1);
    return keep(raw.map((l, i) => ({uci: l.pv[0], prob: w[i] / total})));
}

// COMPARE NETS: the same position through every human model we ship, side by side. A BUTTON, never
// automatic: up to four nets, a couple of hundred megabytes.
// labels from engines.js, so the headers name the nets as the Human model select above does
const CMP_NETS = ['maia', 'maia2', 'maia3', 'elite-leela'].map(id => ({id, label: humanLabel(id)}));

// Mirrors MAIA2_FIRST_PLY / openingPly in offscreen/maia2.js, which cannot be imported here without
// pulling in onnxruntime; the suite pins the two to each other. The board check is there because a
// set-up FEN's '0 1' counter would otherwise read a middlegame as the opening (see maia2.js).
const MAIA2_FIRST_PLY = 10;
function fenPly(fen) {
    const [placement, stm, , , , full] = String(fen).split(' ');
    const counted = 2 * (Math.max(1, parseInt(full, 10) || 1) - 1) + (stm === 'b' ? 1 : 0);
    const rows = String(placement).split('/'), start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'.split('/');
    if (rows.length !== 8) return counted;
    const expand = (r) => r.replace(/\d/g, (d) => '.'.repeat(Number(d)));
    let changed = 0;
    for (const r of [0, 1, 6, 7]) for (let f = 0; f < 8; f++) if (expand(rows[r])[f] !== expand(start[r])[f]) changed++;
    return counted >= Math.ceil(changed / 2) ? counted : changed;
}

// The Maia-1 band closest to a rating (ties go down); a rating that is already a band is itself, and
// junk (NaN, no distance is smaller) is the lowest band.
function nearestMaia1Band(rating) {
    const r = Number(rating);
    return MAIA_BANDS.reduce((best, b) => Math.abs(b - r) < Math.abs(best - r) ? b : best, MAIA_BANDS[0]);
}

// The node the Compare nets table was computed for. The table stays up while the user steps (a run
// takes tens of seconds) but greys out on any other position, and the meta names its ply.
let cmpNode = null;

async function compareNets() {
    const pos = positions[cursor], atPly = cursor;
    const gen = pageGen;
    const out = $('an_cmp_out'), meta = $('an_cmp_meta'), btn = $('an_cmp');
    if (!pos || !out) return;
    // the old table goes at once: left up, a run discarded because the board moved on kept it on screen
    // under the new meta, with no ply of its own
    cmpNode = null;
    out.innerHTML = '';
    out.classList.remove('an-cmp-stale');
    if (anVariant() !== 'chess') { out.innerHTML = `<div class="an-note">${esc(tr('an.cmp_std_only', 'The human nets know standard chess only.'))}</div>`; return; }
    btn.disabled = true;
    const band = String(cfg('an_band') || CFG.an_band);
    const cols = [];
    try {
        for (const net of CMP_NETS) {
            if (gen !== pageGen) return;
            meta.textContent = tr('an.cmp_loading', 'loading {net}…', {net: net.label});
            // Maia-1 plays its nearest band and Maia-2 the rating it can tell apart, and the header says so
            const netBand = net.id === 'maia' ? nearestMaia1Band(band)
                : net.id === 'maia2' ? ratingFor('maia2', band) : band;
            // Maia-2 hands its first plies to Maia-3 (offscreen/maia2.js)
            const label = netBand !== band ? `${net.label} (${netBand})`
                : (net.id === 'maia2' && fenPly(pos.fen) < MAIA2_FIRST_PLY) ? tr('an.cmp_maia3_opening', '{net} (Maia 3 in the opening)', {net: net.label}) : net.label;
            // its own client id per net, or the second init replaces the first (see WasmEngine)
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
                // one missing net must not cost the other three
                cols.push({label, error: String(e.message || e)});
            } finally {
                try { h.dispose?.(); } catch (e) { /* */ }
            }
        }
    } finally {
        btn.disabled = false;
    }
    // the user may have stepped on meanwhile; compared by node, as the same line keeps positions[atPly]
    if (positions[cursor] !== pos) {
        meta.textContent = tr('an.cmp_discarded', 'discarded: the board moved on (was ply {ply}, at {band})', {ply: atPly, band});
        return;
    }
    meta.textContent = tr('an.cmp_at', 'at {band}, ply {ply}', {band, ply: atPly});
    renderCmp(pos, cols);
}

function renderCmp(pos, cols) {
    const out = $('an_cmp_out');
    cmpNode = pos;
    out.classList.remove('an-cmp-stale');
    // rows are MOVES, columns are nets: a disagreement shows as a gap in a row
    const moves = [];
    for (const c of cols) for (const m of (c.moves || [])) if (!moves.includes(m.uci)) moves.push(m.uci);
    if (!moves.length) {
        out.innerHTML = `<div class="an-note">${cols.map(c => `${esc(c.label)}: ${esc(c.error || tr('an.cmp_no_answer', 'no answer'))}`).join('<br>')}</div>`;
        return;
    }
    const pct = (c, uci) => {
        const m = (c.moves || []).find(x => x.uci === uci);
        return m && m.prob != null ? `${numText(m.prob * 100, 1)}%` : '-';
    };
    const head = `<tr><th></th>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}</tr>`;
    const body = moves.map(uci =>
        `<tr><td>${esc(sanOf(pos.fen, uci) || uci)}</td>${cols.map(c => `<td class="n">${pct(c, uci)}</td>`).join('')}</tr>`).join('');
    out.innerHTML = `<table class="an-cmp-table">${head}${body}</table>`
        + (cols.some(c => c.error) ? `<div class="an-note">${cols.filter(c => c.error)
            .map(c => `${esc(c.label)}: ${esc(c.error)}`).join('<br>')}</div>` : '');
}

// An engine line's first move, which in crazyhouse can be a drop (N@f3).
function playUci(uci, byEngine) {
    const drop = /^([pnbrq])@([a-h][1-8])/i.exec(uci);
    return drop ? playMove(null, drop[2], null, drop[1], byEngine) : playMove(uci.slice(0, 2), uci.slice(2, 4), uci[4], null, byEngine);
}

// A move on the board BRANCHES: an existing child is followed, anything else becomes a new
// variation. `drop` is a crazyhouse pocket piece, played by SAN (this chess.js's only drop syntax).
// `byEngine`: true for the engine's own move; in a game against it nobody else moves its side.
function playMove(from, to, promotion, drop, byEngine) {
    const pos = positions[cursor];
    if (!pos || match?.running) return false;
    if (playing && byEngine !== true && pos.turn !== playing) return false;
    let mv, fenAfter, turnAfter;
    try {
        const c = newChess(pos.fen);
        if (drop) {
            // the pocket is the gate; playDrop holds the square and the king to the rules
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
        // The board asks before it tries the move: a7 to an empty b8 opened the picker for a move that cannot be.
        // The rules say which move promotes: in Trap Door the last rank is the seventh once the ring is gone.
        return c.moves({square: from, verbose: true}).find(m => m.to === to && m.piece === 'p' && m.promotion)?.color ?? null;
    } catch (e) { return null; }
}

function legalTargets(from) {
    try {
        // a Chess960 castle is shown on its rook too (its `lan`): from g1 the king castles onto its own square
        // and from f1 onto the square of Kg1, so without the rook nothing on the board said O-O was there
        return newChess(positions[cursor].fen).moves({square: from, verbose: true})
            .flatMap(m => /[kq]/.test(m.flags) && m.lan.slice(2) !== m.to ? [m.to, m.lan.slice(2)] : m.to);
    } catch (e) { return []; }
}

// Crazyhouse pockets: two strips that follow the flip. Clicking a held piece ARMS it, the next click
// on an empty square drops it; clicking it again, pressing a piece on the board or Escape disarms.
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
              title="${esc(canArm ? tr('an.pocket_drop', 'Click, then click an empty square to drop') : tr('an.pocket_theirs', 'Held by the opponent'))}">
            ${POCKET_GLYPHS[side][k]}${counts[k] > 1 ? `<i>${counts[k]}</i>` : ''}</span>`).join('');
}

function renderPockets() {
    const top = $('an_pocket_top'), bottom = $('an_pocket_bottom');
    if (!top || !bottom) return;
    const zh = anVariant() === 'crazyhouse';
    for (const el of [top, bottom]) el.classList.toggle('hidden', !zh);
    if (!zh) { armedDrop = null; return; }
    const pos = positions[cursor];
    if (!pos) return;
    // arming only on the side TO MOVE; an-pk-row puts the pieces in the grid's board column
    const row = (html) => `<div class="an-pk-row">${html || `<span class="an-pk-none">${esc(tr('an.pocket_empty', 'no pieces in hand'))}</span>`}</div>`;
    for (const [host, side] of [[top, flipped ? 'w' : 'b'], [bottom, flipped ? 'b' : 'w']]) {
        host.innerHTML = row(pocketHtml(side, pos.holdings?.[side], pos.turn === side));
        host.querySelectorAll('[data-drop]').forEach(el => el.addEventListener('click', () => armDrop(el.dataset.drop)));
    }
}

// an armed drop lands on the next board click; with no `from` square, it is read off the geometry
function wireDropClicks(host) {
    // the square under the pointer, and whether a piece stands on it (null off the board)
    const hit = (e) => {
        const inner = host.querySelector('.board-b72b1') || host;
        const r = inner.getBoundingClientRect();
        if (!r.width) return null;
        const fx = Math.floor(((e.clientX - r.left) / r.width) * 8);
        const fy = Math.floor(((e.clientY - r.top) / r.height) * 8);
        if (fx < 0 || fx > 7 || fy < 0 || fy > 7) return null;
        const file = flipped ? 7 - fx : fx;
        const rank = flipped ? fy + 1 : 8 - fy;
        const sq = String.fromCharCode(97 + file) + rank;
        try { return {sq, occupied: !!newChess(positions[cursor].fen).get(sq)}; } catch (err) { return null; }
    };
    // pressing on a piece (to select it or drag it) means the user changed their mind: the armed piece
    // stayed armed, and the piece's own target click (or the click a drag ends with) dropped it there
    host.addEventListener('pointerdown', (e) => {
        if (!armedDrop || anVariant() !== 'crazyhouse') return;
        if (hit(e)?.occupied) armDrop(null);
    }, true);
    host.addEventListener('click', (e) => {
        if (!armedDrop || anVariant() !== 'crazyhouse') return;
        const at = hit(e);
        // an occupied square falls through to normal click handling
        if (!at || at.occupied) return;
        // a drop that was played ends this click: the board's own handler would pick up the piece just dropped,
        // and the next click, on the opponent's piece, was spent on letting it go
        if (playMove(null, at.sq, null, armedDrop)) e.stopPropagation();
    }, true);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && armedDrop) armDrop(armedDrop); });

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
    // The eval bar turns with the board HERE: `flipped` outlives a page change and the page's HTML does not,
    // and mid-match render() returns before the bar.
    $('an_evalfill')?.parentElement?.classList.toggle('an-bar-flip', flipped);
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

// Trap Door: the ring that will fall is tinted, and dark once it has; the line above the board counts down.
function renderRing(fen) {
    const ring = $('an_ring'), line = $('an_trap');
    if (!ring && !line) return;
    let c = null;
    if (anVariant() === 'trapdoor') { try { c = newChess(fen); } catch (e) { /* no countdown for an unreadable fen */ } }
    ring?.classList.toggle('hidden', !c);
    ring?.classList.toggle('an-ring-gone', !!c?.dropped);
    if (line) {
        line.textContent = !c ? '' : c.dropped ? tr('an.trap_gone', 'The outer ring has dropped.')
            : tr('an.trap_countdown', 'The outer ring drops after Black\'s move 12. Moves left: White {w}, Black {b}.',
                 {w: Math.floor(c.countdown / 2), b: Math.ceil(c.countdown / 2)});
    }
}

function render() {
    // not under shogi/xiangqi (late callers would redraw the hidden board); mid-match only the
    // match's own position is drawn
    if (largeGame()) return;
    if (match?.running) {
        if (!board) buildBoard();
        if (match.fen) { board?.position(match.fen); renderRing(match.fen); }
        return;
    }
    const pos = positions[cursor];
    if (!pos) return;
    if (!board) buildBoard();
    board?.position(pos.fen);
    renderRing(pos.fen);
    renderExtras(pos);
    const key = engineFen(pos), ev = evalCache.get(key);
    const hum = humanCache.get(humanCacheKey(pos.fen));
    renderEval(pos, ev);
    renderEngineLines(pos, ev);
    const col2 = $('an_engine2_col');
    if (col2) col2.classList.toggle('hidden', !cfg('an_engine2'));
    col2?.parentElement?.classList.toggle('an-cols-3', !!cfg('an_engine2'));
    if (cfg('an_engine2')) renderEngineLines(pos, evalCache2.get(key), true);
    renderHumanLines(pos, hum);
    renderArrows(pos, ev, hum);
    renderBook();
    $('an_cmp_out')?.classList.toggle('an-cmp-stale', !!cmpNode && cmpNode !== pos);
    highlightMove();
}

// A FINISHED POSITION SAYS SO. An engine answers mate or stalemate with no lines (its pv-less
// `score mate 0` never reaches a line), so the rules decide. chess.js's mate and stalemate count ONLY
// WHERE "NO MOVES" MEANS MATE OR DRAW (crazyhouse once no drop helps either); each variant's own end,
// which chess.js does not know, comes first. Atomic asks kingCanExplode() too: chess.js leaves out the
// capture beside the enemy king that answers any check. Any other finished search is "game over".
const GAME_OVER_BY_RULES = ['chess', 'fischerandom', '3check', 'kingofthehill', 'racingkings', 'horde', 'crazyhouse', 'trapdoor'];
const HILL = ['d4', 'd5', 'e4', 'e5'];
const ALL_SQUARES = [...'abcdefgh'].flatMap(f => [1, 2, 3, 4, 5, 6, 7, 8].map(r => f + r));
// A variant's own end: 1 the side to move has won, -1 lost, 0 drawn, null not over by that rule.
function variantEnd(c, pos, v) {
    const t = pos.turn, them = t === 'w' ? 'b' : 'w';
    const men = () => c.board().flat().filter(Boolean);
    const king = (color) => men().find(m => m.type === 'k' && m.color === color)?.square;
    if (v === 'trapdoor') return {'': null, both: 0, [t]: -1, [them]: 1}[c.fallen()];
    if (v === 'kingofthehill') return HILL.includes(king(them)) ? -1 : null;
    if (v === '3check') return pos.checksLeft?.[them] === 0 ? -1 : null;
    if (v === 'atomic') return king(t) ? null : -1;
    if (v === 'horde') return men().some(m => m.color === 'w') ? null : (t === 'w' ? -1 : 1);
    if (v === 'antichess') return c.moves().length ? null : 1;      // no moves, or no men, WINS
    if (v === 'racingkings') {
        // Black, moving second, may still draw by reaching the eighth rank right after White
        const w8 = king('w')?.[1] === '8', b8 = king('b')?.[1] === '8';
        if (b8) return w8 ? 0 : (t === 'b' ? 1 : -1);
        if (!w8) return null;
        if (t === 'w') return 1;
        return c.moves({verbose: true}).some(m => m.piece === 'k' && m.to[1] === '8') ? null : -1;
    }
    return null;
}
// Atomic: can `side` blow up the other king now, by taking a man beside it? Its own king may not take, nor
// stand in the blast.
function kingCanExplode(c, side) {
    const them = side === 'w' ? 'b' : 'w', men = c.board().flat().filter(Boolean);
    const king = (color) => men.find(m => m.type === 'k' && m.color === color)?.square;
    const beside = (a, b) => !!a && !!b && Math.abs(a.charCodeAt(0) - b.charCodeAt(0)) < 2 && Math.abs(a[1] - b[1]) < 2;
    return men.some(m => m.color === them && m.type !== 'k' && beside(m.square, king(them)) && !beside(m.square, king(side))
        && c.isAttacked(m.square, side));
}
function gameOverAt(pos) {
    const v = anVariant();
    if (!GAME_OVER_BY_RULES.includes(v) && v !== 'atomic' && v !== 'antichess') return null;
    try {
        const c = newChess(pos.fen);
        const r = variantEnd(c, pos, v);
        if (r != null) {
            const cp = r === 0 ? 0 : (r > 0) === (pos.turn === 'w') ? Core.MATE_CP : -Core.MATE_CP;
            return {word: tr('an.game_over', 'game over'), cp};
        }
        if (!GAME_OVER_BY_RULES.includes(v) && (v !== 'atomic' || kingCanExplode(c, pos.turn))) return null;
        // a crazyhouse "mate" or "stalemate" that a drop answers is neither
        const held = v === 'crazyhouse' ? [...new Set(pos.holdings?.[pos.turn] || '')] : [];
        const noDrop = () => !held.some(p => ALL_SQUARES.some(sq => playDrop(newChess(pos.fen), `${p.toUpperCase()}@${sq}`)));
        if (c.isCheckmate() && noDrop()) return {word: tr('an.checkmate', 'Checkmate'), cp: pos.turn === 'w' ? -Core.MATE_CP : Core.MATE_CP};
        if (c.isStalemate() && noDrop()) return {word: tr('an.stalemate', 'Stalemate'), cp: 0};
    } catch (e) { /* an unreadable fen is not a finished game */ }
    return null;
}
function emptyColumnWord(pos, done) {
    return gameOverAt(pos)?.word || (done ? tr('an.game_over', 'game over') : tr('an.thinking', 'thinking…'));
}

// One score format for the engine rows and the match, as Game Review's scoreText and the panel's
// lines write it (PGN's [%eval] convention): signed pawns to two places, a mate as "#3" / "#-3".
function scoreText(cp) {
    if (Core.isMateScore(cp)) return `${cp > 0 ? '#' : '#-'}${Core.MATE_CP - Math.abs(cp)}`;
    return `${cp >= 0 ? '+' : ''}${(cp / 100).toFixed(2)}`;
}

// The bar's number, written as Game Review writes its own: one decimal, no sign, and -0.01..-0.05
// is "0.0", never "-0.0". A mate is "#3" / "#-3" as in the rows; a mate already on the board is the result.
function evalBarText(cp) {
    if (Core.isMateScore(cp)) {
        const n = Core.MATE_CP - Math.abs(cp);
        return n === 0 ? (cp > 0 ? '1-0' : '0-1') : `${cp > 0 ? '#' : '#-'}${n}`;
    }
    const v = Math.round(cp / 10) / 10;
    return (v === 0 ? 0 : v).toFixed(1);
}

function renderEval(pos, ev) {
    const top = (ev?.lines || []).find(l => legalHere(pos.fen, l.pv?.[0]));
    const cp = top ? top.cp : gameOverAt(pos)?.cp;
    const fill = $('an_evalfill'), label = $('an_evallabel');
    const mated = cp != null && Core.isMateScore(cp);
    // a mate fills the bar OUTRIGHT; the 2..98 clamp leaves a finite eval's losing side a sliver
    const pct = cp == null ? 50 : mated ? (cp > 0 ? 100 : 0)
        : Core.clamp(50 + 50 * Math.tanh(cp / 400), 2, 98);
    if (fill) fill.style.height = `${pct}%`;
    if (label) {
        const text = cp == null ? '' : evalBarText(cp);
        label.textContent = text;
        // a score that rounds to 0.0 reads at the bottom like any level one, not on Black's side
        label.classList.toggle('an-num-top', pct < 50 && text !== '0.0');
    }
    const wdlEl = $('an_wdl_line');
    if (wdlEl) {
        const wdl = top?.wdl;
        if (!cfg('an_wdl') || !wdl) wdlEl.innerHTML = '';
        else {
            // permille, side-to-move relative -> white-first, each number named
            const [w, d, l] = pos.turn === 'w' ? wdl : [wdl[2], wdl[1], wdl[0]];
            wdlEl.innerHTML = [['w', tr('color.white', 'White'), w], ['d', tr('panel.msg.draw', 'Draw'), d], ['b', tr('color.black', 'Black'), l]]
                .map(([k, name, v]) => `<span class="an-wdl-seg an-wdl-${k}">${esc(name)} ${numText(v / 10, 1)}%</span>`).join('');
        }
    }
}

const RANK_COLOURS = ['#3fa45b', '#5c8bb0', '#a88865', '#8f8f8f', '#7f8b95'];

function lineRow(i, colour, move, pv, value, barPct, uci) {
    return `<div class="an-lrow ${i === 0 ? 'an-top' : ''}" style="--an-rank:${colour}" data-uci="${esc(uci)}" role="button" tabindex="0" title="${esc(tr('an.click_to_play', 'Click to play {move}', {move}))}">
        <span class="an-lrank">${i + 1}</span>
        <span class="an-lmove">${esc(move)}${pv ? ` <span class="an-lpv">${esc(pv)}</span>` : ''}</span>
        <span class="an-lval">${esc(value)}</span>
        <span class="an-lbar"><i style="width:${barPct}%"></i></span>
    </div>`;
}

// clicking a line plays it, which is the fastest way to walk a variation; Enter or Space on a
// focused line does the same, so lines 2+ and the human and book rows are reachable without a mouse
function wireLineClicks(host) {
    host?.querySelectorAll('.an-lrow[data-uci]').forEach(row => {
        const uci = row.dataset.uci;
        if (!uci) return;
        row.addEventListener('click', () => playUci(uci));
        row.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            playUci(uci);
        });
    });
}

// A search redraws its rows several times a second: the focused row's PLACE (line 2 stays line 2)
// gets the focus back, or every update dropped a keyboard user to the top of the page.
function setLineRows(host, html) {
    const active = globalThis.document?.activeElement;
    const at = active && host.contains?.(active) ? [...host.querySelectorAll('.an-lrow[data-uci]')].indexOf(active) : -1;
    host.innerHTML = html;
    wireLineClicks(host);
    if (at >= 0) {
        const rows = host.querySelectorAll('.an-lrow[data-uci]');
        rows[Math.min(at, rows.length - 1)]?.focus();
    }
}

// A line whose first move is not legal HERE belongs to another position (a stopped search's tail),
// and must never be shown as a recommendation.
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
        // White's perspective: l.cp is ALREADY white-relative (engines.js)
        const cp = l.cp;
        // a mate names its distance ("#3"): a bare "#" said only that one was there
        const val = scoreText(cp);
        // the BAR is the mover's win chance: the rows are ranked best-first for the side to move, so a
        // White-relative bar shrank toward line 1 whenever Black was to move
        const pct = Core.clamp(Core.winPercent(pos.turn === 'b' ? -cp : cp), 2, 100);
        return lineRow(i, (second ? RANK_COLOURS_B : RANK_COLOURS)[Math.min(i, 4)], sanOf(pos.fen, l.pv?.[0]),
                       pvText(pos.fen, l.pv, 4), val, pct, l.pv?.[0] || '');
    }).join('') : `<div class="an-lrow"><span></span><span class="an-lval">${esc(emptyColumnWord(pos, ev?.done))}</span><span></span></div>`;
}

// `second`: the second engine's column, titled with the engine that runs. Next to it the first column
// names its engine too: a generic "Engine moves" beside "Stockfish 11 HCE (WASM)" left the reader to
// scroll up to the Engine select to learn what column 1 runs.
function renderEngineLines(pos, ev, second = false) {
    const host = $(second ? 'an_engine2_lines' : 'an_engine_lines');
    if (!host) return;
    const title = $(second ? 'an_engine2_title' : 'an_engine_title');
    if (title) title.textContent = second ? ENGINES.find(x => x.id === engineFor(cfg('an_engine2')))?.label || tr('an.engine2', 'Second engine')
        : cfg('an_engine2') ? engineLabel(engineFor(cfg('an_engine'))) : tr('an.engine_moves', 'Engine moves');
    setLineRows(host, engineRowsHtml(pos, ev, second));
}

// the second engine's column: same rows, its own palette
const RANK_COLOURS_B = ['#c98a2d', '#b0925c', '#a88865', '#8f8f8f', '#7f8b95'];

function renderHumanLines(pos, hum) {
    const host = $('an_human_lines');
    if (!host) return;
    const title = $('an_human_title');
    const kind = anVariant() === 'chess' ? cfg('an_human') : '';
    if (title) title.textContent = kind ? tr('an.human_at', 'Human {band}', {band: cfg('an_band')})
        : (cfg('an_human') && anVariant() !== 'chess' ? tr('an.human_std_only', 'Human model (standard chess only)')
            : tr('an.human_off', 'Human model off'));
    setLineRows(host, (hum && hum.length) ? hum.map((h, i) =>
        lineRow(i, '#a8657f', sanOf(pos.fen, h.uci), '', `${numText(h.prob * 100, 1)}%`,
                Core.clamp(h.prob * 100, 2, 100), h.uci)).join('')
        : `<div class="an-lrow"><span></span><span class="an-lval">${esc(kind ? emptyColumnWord(pos, !!hum) : tr('an.col_off', 'off'))}</span><span></span></div>`);
}

// a model that failed to load says so, as the engine columns do
function humanUnavailable(pos, err) {
    status(tr('an.human_unavailable', 'Human model unavailable ({err})', {err: err?.message || err}), 'err');
    if (positions[cursor]?.fen !== pos.fen) return;
    const host = $('an_human_lines');
    if (host) host.innerHTML = `<div class="an-lrow"><span></span><span class="an-lval">${esc(tr('an.not_running', 'not running'))}</span><span></span></div>`;
}

function renderArrows(pos, ev, hum) {
    const svg = $('an_arrows');
    if (!svg) return;
    const inner = $('an_board')?.querySelector('.board-b72b1');
    if (inner && inner.clientWidth) {
        // against the WRAPPER, not offsetTop: on a return visit the stylesheet is not applied yet and
        // offsetTop came back in document coordinates (7847px)
        const wb = svg.parentElement.getBoundingClientRect(), ib = inner.getBoundingClientRect();
        svg.style.left = `${ib.left - wb.left + 2}px`;
        svg.style.top = `${ib.top - wb.top + 2}px`;
        svg.style.width = `${inner.clientWidth}px`;
        svg.style.height = `${inner.clientHeight}px`;
    }
    const ucis = (ev?.lines || []).filter(l => legalHere(pos.fen, l.pv?.[0]))
        .slice(0, Math.max(1, +cfg('an_lines'))).map(l => l.pv[0]);
    // the human arrow goes UNDER the engine arrows: painted last it turned engine line 1 mauve under a
    // green "1" whenever both picked the same move. On an engine line's move it is drawn wider, so it
    // shows as a mauve edge round that arrow instead of vanishing under it.
    const humUci = hum?.[0]?.uci;
    const shifts = arrowShifts(humUci ? [...ucis, humUci] : ucis);
    const same = ucis.indexOf(humUci);
    const out = humUci ? [arrow(humUci, '#a8657f', same >= 0 ? 0.25 : 0.12, 0.8, null, shifts[same >= 0 ? same : ucis.length])] : [];
    ucis.forEach((uci, i) => out.push(arrow(uci, RANK_COLOURS[Math.min(i, 4)],
        Math.max(0.08, 0.15 - i * 0.02), Math.max(0.35, 0.85 - i * 0.15), i + 1, shifts[i])));
    svg.innerHTML = out.filter(Boolean).join('');
}

// An arrow on the SAME line as an earlier one (same from-square, same direction: e2-e3 under e2-e4, a rook
// along its file) lay inside it, so only its badge showed, floating on the other arrow's shaft. Each such
// arrow is moved sideways by ARROW_SHIFT squares, alternating sides; the same move twice is not shifted.
const ARROW_SHIFT = 0.2;
function arrowShifts(ucis) {
    const vec = (u) => {
        const m = /^([a-h])([1-8])([a-h])([1-8])/.exec(u || '');
        return m && {from: m[1] + m[2], dx: m[3].charCodeAt(0) - m[1].charCodeAt(0), dy: +m[4] - +m[2]};
    };
    const vs = ucis.map(vec);
    return vs.map((v, i) => {
        if (!v) return 0;
        const k = vs.slice(0, i).filter((w, j) => w && ucis[j] !== ucis[i] && w.from === v.from
            && w.dx * v.dy === w.dy * v.dx && w.dx * v.dx + w.dy * v.dy > 0).length;
        return k ? (k % 2 ? 1 : -1) * ARROW_SHIFT * Math.ceil(k / 2) : 0;
    });
}

// Solid beside its faded arrow, with a black digit: white, and faded with it, the digit was 1.6:1 on line 4.
function rankBadge(px, py, colour, rank) {
    return `<circle cx="${px}" cy="${py}" r="0.19" fill="${colour}" stroke="#fff" stroke-width="0.03"/>`
        + `<text x="${px}" y="${py + 0.072}" font-size="0.24" font-weight="700" text-anchor="middle" `
        + `fill="#000" font-family="system-ui,sans-serif">${rank}</text>`;
}

// `shift`: squares to move the whole arrow sideways (arrowShifts)
function arrow(uci, colour, width, opacity, rank, shift = 0) {
    const sq = (t) => {
        const f = t.charCodeAt(0) - 97, r = +t[1];
        return flipped ? {x: 7.5 - f, y: r - 0.5} : {x: f + 0.5, y: 8.5 - r};
    };
    // a drop is a ring on the target
    const drop = /^[pnbrq]@([a-h][1-8])/i.exec(uci || '');
    if (drop) {
        const c = sq(drop[1]);
        return `<g opacity="${opacity}"><circle cx="${c.x}" cy="${c.y}" r="0.36" fill="none" stroke="${colour}" `
            + `stroke-width="${width}"/></g>${rank ? rankBadge(Core.clamp(c.x + 0.3, 0.2, 7.8), Core.clamp(c.y - 0.3, 0.2, 7.8), colour, rank) : ''}`;
    }
    const m = /^([a-h][1-8])([a-h][1-8])/.exec(uci || '');
    if (!m) return '';
    const a = sq(m[1]), b = sq(m[2]);
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    for (const p of [a, b]) { p.x -= uy * shift; p.y += ux * shift; }
    const head = 0.30;
    const ex = b.x - ux * 0.10, ey = b.y - uy * 0.10;
    const sx = a.x + ux * 0.24, sy = a.y + uy * 0.24;
    const bx = ex - ux * head, by = ey - uy * head;
    const nx = -uy, ny = ux;
    const wing = head * 0.62;
    const pts = [`${ex},${ey}`, `${bx + nx * wing},${by + ny * wing}`, `${bx - nx * wing},${by - ny * wing}`].join(' ');
    let tag = '';
    if (rank) {
        // THE NUMBER SITS AT THE HEAD: at the start it lands under the moving piece
        const px = Core.clamp(b.x + ux * 0.16 - uy * 0.24, 0.2, 7.8);
        const py = Core.clamp(b.y + uy * 0.16 + ux * 0.24, 0.2, 7.8);
        tag = rankBadge(px, py, colour, rank);
    }
    return `<g opacity="${opacity}" stroke-linejoin="round">`
        + `<line x1="${sx}" y1="${sy}" x2="${bx}" y2="${by}" stroke="${colour}" stroke-width="${width}" stroke-linecap="round"/>`
        + `<polygon points="${pts}" fill="${colour}"/></g>${tag}`;
}

// ---- moves by rating: ONE chart, every move a named line in the same axes
let bandRun = 0;

// One HUE per move, the best in the brand green. The old ramp was eight greens: its pale end was 1.2-1.8:1
// on the light page, and two neighbours could not be told apart. These are the light theme's (each 4.8:1
// or more on white, also the export's fallback); analysis.css swaps in the dark theme's set by class an-sN.
const BAND_COLOURS = ['#2f7d41', '#1f6fb5', '#b35900', '#7b4fb0', '#b8333a', '#0f7a7a', '#6b4f1a', '#b03a7d'];
// The width follows the column at about 1.5 px a unit: a fixed 340-unit box stretched to an 830 px
// column drew its 8.5-unit text at 21 px. 340 is the floor (a narrow column scales it down as before).
const BAND_PX_PER_UNIT = 1.5;
// `sans`: the moves drawn. The right margin holds the end labels (at X1 + 5): 40 units clipped a long SAN
// ('exd8=Q+' is 43.9 units), so it grows to fit the widest one, up to 70.
function bandGeo(hostWidth, sans = []) {
    const W = Core.clamp(Math.round((hostWidth || 0) / BAND_PX_PER_UNIT), 340, 960);
    const right = Core.clamp(Math.ceil(Math.max(0, ...sans.map(bandSanWidth)) + 9), 40, 70);
    return {X0: 46, X1: W - right, Y0: 26, Y1: 152, W, H: 178};
}
// A SAN's width at the chart's 9.5-unit semibold, from its length: measured in Chrome (system-ui) a glyph
// is 3.9 (f) to 7.6 (O, Q) units, and 0.72 em a glyph came out at or above every SAN tried
// ('Nbxd7' 30.5 -> 34.2, 'exd8=Q' 37.5 -> 41.0). An estimate, so the chart's string needs no DOM.
const BAND_GLYPH = 9.5 * 0.72;
function bandSanWidth(san) { return String(san || '').length * BAND_GLYPH; }
// x BY RATING, not by index: Maia 1's bands are 1100..1900 in 100s and then 2200, and index spacing drew
// that 300-point jump as wide as one 100-point step (a slope three times too steep). Steps that are not
// all numbers fall back to even spacing.
function bandX(steps, X0, X1) {
    const v = steps.map(Number), lo = v[0], hi = v[v.length - 1];
    const even = !(hi > lo) || v.some(x => !Number.isFinite(x));
    return (i) => X0 + (even ? i / Math.max(1, steps.length - 1) : (v[i] - lo) / (hi - lo)) * (X1 - X0);
}
// end labels: 12 units apart (at 11 the 9.5-unit glyph boxes still touched), never past the box's bottom
const BAND_LABEL_GAP = 12;

function bandSeries(pos, steps, acc, moves) {
    return moves.map((uci, mi) => {
        const ys = steps.map(b => ((acc[b] || []).find(x => x.uci === uci)?.prob || 0));
        const k = mi % BAND_COLOURS.length;
        return {uci, san: sanOf(pos.fen, uci), colour: BAND_COLOURS[k], cls: `an-ser an-s${k}`, ys,
                peak: ys.indexOf(Math.max(...ys)), top: Math.max(...ys)};
    }).filter(s => s.top > 0);
}

function bandsChart(steps, series, geo) {
    const {X0, X1, Y0, Y1, W, H} = geo;
    const xOf = bandX(steps, X0, X1);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    // END LABELS, best move first, each within one slot of its own line's end. A label with no free slot
    // there is left off: a stack pushed clear of the pile named the wrong line (Nf3 sat at d4's end).
    // Every move is still named in the key above and in the hover readout.
    const labelY = new Map();
    series.forEach((s, i) => {
        const want = Core.clamp(yOf(s.ys[s.ys.length - 1]), Y0, H - 6);
        const free = (y) => y >= Y0 && y <= H - 6
            && [...labelY.values()].every(o => Math.abs(o - y) >= BAND_LABEL_GAP - 1e-6);
        // the 1e-6: (o + 12) - o comes out a hair under 12 for ~5% of float o, which dropped tied labels
        const near = [want, ...[...labelY.values()].flatMap(o => [o + BAND_LABEL_GAP, o - BAND_LABEL_GAP])]
            .filter(y => Math.abs(y - want) <= BAND_LABEL_GAP + 1e-6 && free(y))
            .sort((p, q) => Math.abs(p - want) - Math.abs(q - want));
        if (near.length) labelY.set(i, near[0]);
    });

    const rows = [0, 0.25, 0.5, 0.75, 1].map(p =>
        `<line x1="${X0}" y1="${yOf(p)}" x2="${X1}" y2="${yOf(p)}" stroke="currentColor" stroke-opacity=".14"
               stroke-width="1" stroke-dasharray="3 3"/>`
      + `<text x="${X0 - 6}" y="${yOf(p) + 3}" font-size="8.5" text-anchor="end" fill="currentColor"
              fill-opacity=".55">${p * 100}%</text>`).join('');

    // at most six band labels, whatever the model's step count is (10 for Maia 1, 21 for Maia 3)
    const every = Math.max(1, Math.round((steps.length - 1) / 5));
    // a tick closer than one interval (measured on the axis) to the last is dropped, so it never sits
    // against the end-anchored last label. Maia 1's 1900 is 300 points from 2200 and keeps its tick.
    const last = steps.length - 1;
    const gap = xOf(every) - xOf(0) - 1e-6;
    const cols = steps.map((b, i) => (i === last || (i % every === 0 && xOf(last) - xOf(i) >= gap)) ? i : -1).filter(i => i >= 0)
        .map(i => `<line x1="${xOf(i)}" y1="${Y0}" x2="${xOf(i)}" y2="${Y1}" stroke="currentColor"
                         stroke-opacity=".10" stroke-width="1" stroke-dasharray="3 3"/>`
                // the last one ends AT the plot's edge: centred, it ran into the end labels
                + `<text x="${xOf(i)}" y="${Y1 + 13}" font-size="8.5" fill="currentColor" fill-opacity=".55"
                        text-anchor="${i === last ? 'end' : 'middle'}">${steps[i]}</text>`).join('');

    // the leader's area, as a haze that does not hide the lines
    const lead = series[0];
    const area = lead
        ? `<path d="M ${xOf(0)},${Y1} ` + lead.ys.map((p, i) => `L ${xOf(i)},${yOf(p)}`).join(' ')
          + ` L ${xOf(lead.ys.length - 1)},${Y1} Z" fill="url(#anBandFade)"/>`
        : '';

    const lines = series.map((s, i) =>
        `<polyline points="${s.ys.map((p, xi) => `${xOf(xi)},${yOf(p)}`).join(' ')}" fill="none"
                   class="${s.cls}" stroke="${s.colour}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"
                   vector-effect="non-scaling-stroke"/>`
      + s.ys.map((p, xi) => `<circle cx="${xOf(xi)}" cy="${yOf(p)}" r="1.9" class="${s.cls}" fill="${s.colour}"/>`).join('')
      + (labelY.has(i) ? `<text x="${X1 + 5}" y="${labelY.get(i) + 3}" font-size="9.5" font-weight="600"
              class="${s.cls}" fill="${s.colour}">${esc(s.san)}</text>` : '')).join('');

    // the key sits above the plot, in reading order, ending at X1. A fixed 30-unit step ran 'O-O-O' (32.1)
    // and 'Nbxd7' (30.5) into their left neighbour: each label now steps by its own width plus a gap, 30
    // at least. A key that would run off the left edge moves right, into the margin above the end labels.
    // Eight long SANs (about 300 units) do not fit a 340-unit chart at all: only then the key's text
    // shrinks to fit the box's width.
    const ws = series.map(s => bandSanWidth(s.san));
    const tight = ws.reduce((a, w) => a + w + 6, -6);
    const fit = tight > W - 8 ? (W - 8 - 6 * (series.length - 1)) / (tight - 6 * (series.length - 1)) : 1;
    const ends = [];
    for (let i = series.length - 1, e = X1; i >= 0; i--) {
        ends[i] = e;
        e -= fit < 1 ? ws[i] * fit + 6 : Math.max(30, ws[i] + 6);
    }
    const start = series.length ? ends[0] - ws[0] * fit : 4;
    const nudge = Core.clamp(4 - start, 0, Math.max(0, W - 4 - X1));
    const key = series.map((s, i) =>
        `<text x="${ends[i] + nudge}" y="${Y0 - 9}" font-size="${+(9.5 * fit).toFixed(2)}" font-weight="600"
               text-anchor="end" class="${s.cls}" fill="${s.colour}">${esc(s.san)}</text>`).join('');

    return `<svg class="an-band-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" tabindex="0"
                 aria-label="${esc(tr('an.chart_aria', 'How likely a human of each rating is to play each move'))}">
        <defs><linearGradient id="anBandFade" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" class="${lead ? lead.cls : 'an-ser an-s0'}" stop-color="${lead ? lead.colour : BAND_COLOURS[0]}" stop-opacity=".22"/>
            <stop offset="100%" class="${lead ? lead.cls : 'an-ser an-s0'}" stop-color="${lead ? lead.colour : BAND_COLOURS[0]}" stop-opacity="0"/>
        </linearGradient></defs>
        <text x="13" y="${(Y0 + Y1) / 2}" font-size="9.5" font-weight="600" class="an-axis-t" fill="#a84a3a" text-anchor="middle"
              transform="rotate(-90 13 ${(Y0 + Y1) / 2})">${esc(tr('an.axis_prob', 'Maia probability'))}</text>
        ${rows}${cols}${key}${area}${lines}
        <g class="an-band-cursor" style="display:none">
            <line y1="${Y0}" y2="${Y1}" stroke="currentColor" stroke-opacity=".45" stroke-width="1"/>
        </g>
        <rect class="an-hit" x="${X0}" y="${Y0}" width="${X1 - X0}" height="${Y1 - Y0}"/>
    </svg><div class="an-band-tip" aria-live="polite"></div>`;
}

// The readout follows the pointer: the band under it and every move's worth there. The keyboard gets
// the same readout: Tab onto the chart, then the arrows (Home, End) step the rating.
function wireBandsHover(host, steps, series, geo) {
    const svg = host.querySelector('.an-band-svg'), tip = host.querySelector('.an-band-tip');
    const hit = host.querySelector('.an-hit'), cursor = host.querySelector('.an-band-cursor');
    if (!svg || !tip || !hit) return;
    const {X0, X1, Y0, Y1} = geo;
    const xOf = bandX(steps, X0, X1);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    const last = steps.length - 1;
    const show = (i) => {
        host.__bandAt = i;                                                // where the arrow keys step from
        cursor.style.display = '';
        cursor.querySelector('line').setAttribute('x1', xOf(i));
        cursor.querySelector('line').setAttribute('x2', xOf(i));
        // the colour is a DOT: the palette's pale end is unreadable as text
        tip.innerHTML = `<h6>${esc(steps[i])}</h6>` + series.map(s =>
            `<div><span><i class="${s.cls}"></i>${esc(s.san)}</span>`
          + `<b>${numText(s.ys[i] * 100, 1)}%</b></div>`).join('');
        tip.classList.add('on');
        // kept inside the chart: past the middle it flips to the other side of the cursor
        const px = (xOf(i) - X0) / (X1 - X0);
        tip.style.left = px > 0.55 ? '' : `${(xOf(i) / svg.viewBox.baseVal.width) * 100}%`;
        tip.style.right = px > 0.55 ? `${100 - (xOf(i) / svg.viewBox.baseVal.width) * 100}%` : '';
        tip.style.top = `${(yOf(1) / svg.viewBox.baseVal.height) * 100}%`;
    };
    const hide = () => { tip.classList.remove('on'); cursor.style.display = 'none'; };
    hit.addEventListener('mousemove', (ev) => {
        const box = svg.getBoundingClientRect();
        const scale = box.width / svg.viewBox.baseVal.width;
        const ux = (ev.clientX - box.left) / scale;                       // pointer in SVG units
        // the nearest band: the bands are spaced by rating, so not every slot is the same width
        let near = 0;
        for (let i = 1; i <= last; i++) if (Math.abs(xOf(i) - ux) < Math.abs(xOf(near) - ux)) near = i;
        show(near);
    });
    hit.addEventListener('mouseleave', hide);
    svg.addEventListener('focus', () => show(Core.clamp(host.__bandAt ?? 0, 0, last)));
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (e) => {
        const from = Core.clamp(host.__bandAt ?? 0, 0, last);
        const to = {ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last}[e.key];
        if (to === undefined) return;
        // stopped here: the page's own arrow keys step through the game, and must not while the chart has focus
        e.preventDefault();
        e.stopPropagation();
        show(Core.clamp(to, 0, last));
    });
}

function bandSteps(kind) {
    return takesRating(kind) ? ratingSteps(kind) : MAIA_BANDS.slice();
}

// EVERYTHING ABOVE 1%: twelve lines cost nothing over five in one forward pass. Eight drawn: past
// that the palette and the labels stop being readable.
const BAND_MULTIPV = 12;
const BAND_SHOW_MAX = 8;
function bandKey(fen, kind) { return `${fen}|${kind}`; }

// ONE SWEEP AT A TIME: the visible sweep and the prefetch share engines.
let bandChain = Promise.resolve();
function queueSweep(fn) { bandChain = bandChain.then(fn, fn); return bandChain; }

// Fill the cache for one position; `onStep` shows progress. A sweep is abandoned once a newer one is
// asked for (`bandRun`), so stepping through a game queues no stale ones.
async function sweepBands(pos, kind, run, onStep) {
    const steps = bandSteps(kind);
    const opts = (level) => ({variant: 'chess', multipv: BAND_MULTIPV, maiaLevel: level,
                              limitKind: 'depth', limitValue: 1, threads: 1, hash: 16});
    const acc = {};
    let shared = null;
    let borrowed = false;
    if (run !== bandRun) return null;   // superseded (or the page left) while queued: build nothing
    try {
        if (takesRating(kind)) {   // one net, swept across its rating dial
            // borrow the human column's net (every caller goes through queueSweep) rather than load a copy
            shared = await ensureHuman().catch(() => null);
            if (shared) {
                borrowed = true;
            } else {
                // null also means the page was left or the model replaced during the wait
                if (run !== bandRun) return null;
                shared = makeEngine(kind, opts(steps[0]), 'analysis-band');
                await shared.start();
            }
        }
        for (let i = 0; i < steps.length; i++) {
            // A BORROWED NET THAT WAS DISPOSED ENDS THE SWEEP, or each band waits out the 180 s backstop
            if (run !== bandRun || (borrowed && shared !== human)) return null;
            onStep?.(i + 1, steps.length);
            const band = steps[i];
            // Maia 1 is one net per band, and the human column has this one loaded
            const lent = !shared && human && humanKey === `${kind}|${band}` ? human : null;
            let e = shared || lent;
            try {
                if (!e) {
                    e = makeEngine('maia', opts(band), `analysis-band-${band}`);
                    await e.start();
                } else if (shared) {
                    // MAIA 2 AND 3 TAKE SelfElo/OppoElo, NOT UCI_Elo (offscreen/maia3.js), both ends
                    e.send(`setoption name SelfElo value ${band}`);
                    e.send(`setoption name OppoElo value ${band}`);
                }
                const r = await e.analyse(pos.fen, pos.turn);
                const ls = (r.lines || []).filter(l => l.pv?.[0]).slice(0, BAND_MULTIPV);
                // the net's own probability per move (see humanFor)
                const real = ls.every(l => l.prob != null);
                const w = ls.map((l, idx) => real ? l.prob : Math.exp(-idx * 0.9));
                const sum = real ? 1 : (w.reduce((a, b) => a + b, 0) || 1);
                acc[band] = ls.map((l, idx) => ({uci: l.pv[0], prob: w[idx] / sum}));
            } catch (err) {
                if (lent && lent !== human) return null;   // replaced while it answered: another chart is coming
                acc[band] = [];
            }
            // A MAIA 1 BAND'S OWN NET GOES ON EVERY PATH: dropped after a failed analyse (the 180 s
            // backstop), its keepAlive ping and lease port held the net loaded until the tab closed
            finally { if (e !== shared && e !== lent) e?.dispose?.(); }
        }
    } finally {
        if (borrowed) {
            // hand it back as the human column runs it: at the selected rating
            shared.send(`setoption name SelfElo value ${cfg('an_band')}`);
            shared.send(`setoption name OppoElo value ${cfg('an_band')}`);
        } else { shared?.dispose?.(); }
    }
    if (run !== bandRun) return null;
    bandCache.set(bandKey(pos.fen, kind), acc);
    return acc;
}

// SWEEP THE NEXT PLY WHILE YOU ARE LOOKING AT THIS ONE (21 forward passes per step with Maia 3).
// Only ONE ply ahead: anything more is work for a position nobody may look at.
// STEPPING ONTO THE PREFETCHED PLY ADOPTS ITS SWEEP (`prefetching`): renderBands bumped bandRun, which
// threw the prefetch away mid-sweep and started that same position again from band 1.
let prefetchTimer = null;
let prefetching = null;   // {key, run, done, at, onStep, err}: the prefetch sweep queued or running
function schedulePrefetch() {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
        prefetchTimer = null;
        const kind = cfg('an_human');
        const next = positions[cursor + 1];
        if (!kind || !next || largeGame()) return;
        if (bandCache.has(bandKey(next.fen, kind))) return;
        const run = bandRun;                       // a newer visible sweep supersedes this one
        const job = {key: bandKey(next.fen, kind), run, at: null, onStep: null, err: null};
        // the progress goes to whoever adopts the sweep; a failure is kept for it to report
        job.done = queueSweep(() => sweepBands(next, kind, run, (i, n) => { job.at = [i, n]; job.onStep?.(i, n); })
            .catch((err) => { job.err = err; return null; }));
        prefetching = job;
        job.done.then(() => { if (prefetching === job) prefetching = null; });
    }, 500);
}

// Draws at the host's width. A resize redraws the chart on screen (lastBands): scaled instead, a
// window widened after the draw brought the oversized text back.
function drawBands(host, steps, series) {
    // NO LINE TO DRAW (mate, stalemate, or every band's analyse failed): the bare grid with its axes and
    // rating range read as a chart still loading, beside a human column that already said Checkmate
    if (!series.length) {
        host.innerHTML = `<div class="an-note">${esc(tr('an.bands_none', 'No human moves to show here.'))}</div>`;
        return;
    }
    const geo = bandGeo(host.clientWidth, series.map(s => s.san));
    // a redraw replaces the focused chart: the keyboard keeps its place on it (show() reads __bandAt)
    const focused = host.contains?.(globalThis.document?.activeElement);
    host.innerHTML = bandsChart(steps, series, geo);
    wireBandsHover(host, steps, series, geo);
    if (focused) host.querySelector('.an-band-svg')?.focus();
    host.__bandW = geo.W;
    if (!host.__bandRO && typeof ResizeObserver === 'function') {
        host.__bandRO = new ResizeObserver(() => {
            if (lastBands && host.querySelector('.an-band-svg') && bandGeo(host.clientWidth).W !== host.__bandW) {
                drawBands(host, lastBands.steps, lastBands.series);
            }
        });
        host.__bandRO.observe(host);
    }
}

async function renderBands(pos) {
    if (largeGame()) return;
    const wrap = $('an_bands_wrap'), host = $('an_bands'), meta = $('an_bands_meta');
    if (!wrap || !host) return;
    const kind = cfg('an_human');
    if (!kind || anVariant() !== 'chess') { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    const steps = bandSteps(kind);
    const key = bandKey(pos.fen, kind);
    // the prefetch of this very position, not superseded since: it carries on as this sweep
    const pre = prefetching?.key === key && prefetching.run === bandRun && !bandCache.has(key) ? prefetching : null;
    const run = pre ? bandRun : ++bandRun;
    if (!bandCache.has(key)) {
        // THE CHART ON SCREEN IS THE LAST POSITION'S until this sweep lands (21 passes with Maia 3): left
        // as it was, it named moves that may be illegal here, readout live, beside a column saying thinking
        host.classList?.add('an-bands-busy');
        if (meta && !pre?.at) meta.textContent = `0/${steps.length}`;
        let got = null;
        try {
            const onStep = (i, n) => {
                if (meta && cursor >= 0 && positions[cursor]?.fen === pos.fen) meta.textContent = `${i}/${n}`;
            };
            if (pre) {
                pre.onStep = onStep;
                if (pre.at) onStep(...pre.at);
                got = await pre.done;
                if (pre.err) throw pre.err;
            } else got = await queueSweep(() => sweepBands(pos, kind, run, onStep));
        } catch (err) {
            // A NET THAT CANNOT LOAD: the callers do not await this, so the rejection went unhandled,
            // and the previous position's chart (hover readout and all) stayed under the new board
            got = null;
        }
        // superseded: the newer renderBands owns the chart and its busy mark
        if (run !== bandRun || positions[cursor]?.fen !== pos.fen) return;
        if (!got) {
            // NO RESULT, NOT SUPERSEDED (the load failed, or the borrowed human net was disposed mid-sweep):
            // the chart would stay dimmed with its readout off, and it is the last position's anyway
            host.classList?.remove('an-bands-busy');
            host.innerHTML = '';
            lastBands = null;
            if (meta) meta.textContent = tr('an.not_running', 'not running');
            return;
        }
    }
    const acc = bandCache.get(key) || {};
    const totals = new Map();
    for (const b of steps) for (const x of (acc[b] || [])) totals.set(x.uci, (totals.get(x.uci) || 0) + x.prob);
    // every move that clears 1% at ANY band, best first
    const moves = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
    const series = bandSeries(pos, steps, acc, moves).filter(sr => sr.top >= 0.01).slice(0, BAND_SHOW_MAX);
    if (meta) meta.textContent = series.length ? `${steps[0]}-${steps[steps.length - 1]}` : '';
    host.classList?.remove('an-bands-busy');
    drawBands(host, steps, series);
    lastBands = {pos, steps, series, kind};           // what an export would have to describe
    schedulePrefetch();                               // ...and get the next ply ready meanwhile
}

// What the position IS: its opening name (the review's table, keyed by POSITION so transpositions
// come out right) and the lichess tablebase's verdict, as the panel asks it.
const TB_MAX_MEN = 7;   // the largest Syzygy set lichess serves

function pieceCount(fen) {
    return (String(fen).split(' ')[0].match(/[a-zA-Z]/g) || []).length;
}

// Guarded by position: an answer for a position no longer on screen is dropped, never drawn.
async function renderExtras(pos) {
    const opEl = $('an_opening'), tbEl = $('an_tb');
    if (!opEl && !tbEl) return;

    if (anVariant() !== 'chess') {
        if (opEl) opEl.textContent = '';
        if (tbEl) tbEl.textContent = '';
        return;
    }
    if (opEl) {
        const book = await Core.openingBook();
        if (positions[cursor]?.fen !== pos.fen) return;
        // the deepest named position on the way HERE
        let name = null;
        for (let i = 0; i <= cursor && i < positions.length; i++) {
            const hit = book.get(Core.keyOf(positions[i].fen));
            if (hit) name = hit;
        }
        opEl.textContent = name || '';
    }

    if (tbEl) {
        if (pieceCount(pos.fen) > TB_MAX_MEN) { tbEl.textContent = ''; return; }
        if (!tbCache.has(pos.fen)) {
            // the previous position's verdict must not read as this one's during the round trip
            tbEl.textContent = '';
            if (!tbAsked.has(pos.fen)) tbAsked.set(pos.fen, new Promise(resolve => {
                try {
                    chrome.runtime.sendMessage({tablebaseLookup: {fen: pos.fen, variant: 'chess'}}, (r) => {
                        resolve(chrome.runtime.lastError || !r || r.error ? null : r);
                    });
                } catch (e) { resolve(null); }
            }));
            const res = await tbAsked.get(pos.fen);
            tbAsked.delete(pos.fen);
            // NEVER CACHE A FAILURE (offline, a cooldown, a timeout): the next visit asks again
            if (res) tbCache.set(pos.fen, res);
        }
        if (positions[cursor]?.fen !== pos.fen) return;
        const tb = tbCache.get(pos.fen);
        if (!tb || !tb.category) { tbEl.textContent = ''; return; }
        const best = tb.moves?.[0]?.uci;
        const san = best ? sanOf(pos.fen, best) : '';
        // the panel's note for a local folder Chrome no longer lets the worker read
        const allow = tb.localNeedsAllow
            ? ' ' + MephistoI18n.t('panel.tb.local_allow', '(online: the local folder needs Re-allow in Settings)') : '';
        const label = tbLabel(tb);
        tbEl.textContent = label ? `${label}${san && tb.category !== 'draw' ? ` - ${san}` : ''}${allow}` : '';
    }
}

// The panel's reading and its words (popup.js tablebase_label). dtm is in PLIES; dtz is no distance to
// a win; no count at all is not a count of zero.
function tbLabel(tb) {
    const c = tb.category;
    const hasDtm = tb.dtm != null, hasDtz = tb.dtz != null;
    const n = Math.abs((hasDtm ? tb.dtm : tb.dtz) ?? 0);
    const m = Math.ceil(n / 2);
    const win = () => hasDtz ? tr('panel.tb.win_dtz', 'Tablebase: winning, DTZ {n}', {n}) : tr('panel.tb.win', 'Tablebase: winning');
    const loss = () => hasDtz ? tr('panel.tb.loss_dtz', 'Tablebase: losing, DTZ {n}', {n}) : tr('panel.tb.loss', 'Tablebase: losing');
    if (c === 'win') return hasDtm ? tr('panel.tb.mate', 'Tablebase: mate in {m}', {m}) : win();
    if (c === 'loss') return hasDtm ? tr('panel.tb.mated', 'Tablebase: mated in {m}', {m}) : loss();
    if (c === 'cursed-win') return hasDtz ? tr('panel.tb.cursed', 'Tablebase: winning, DTZ {n} (50-move drawn)', {n})
                                          : tr('panel.tb.cursed_nodtz', 'Tablebase: winning (50-move drawn)');
    if (c === 'blessed-loss') return tr('panel.tb.blessed', 'Tablebase: loss (50-move drawn)');
    if (c === 'maybe-win') return tr('an.tb_maybe_win', 'Tablebase: winning, or drawn by the 50-move rule');
    if (c === 'maybe-loss') return tr('an.tb_maybe_loss', 'Tablebase: losing, or drawn by the 50-move rule');
    if (c === 'syzygy-win') return win();
    if (c === 'syzygy-loss') return loss();
    if (c === 'draw') return tr('panel.tb.draw', 'Tablebase: draw');
    return '';
}

// An opening book: a position -> moves table read from JSON or PGN, or a Polyglot .bin kept as bytes.
async function onBookFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    try {
        if (/\.bin$/i.test(file.name)) {
            // KEPT AS BYTES, answered by binary search: a Map cost ~150 bytes of heap per 16-byte entry
            // and hung or crashed this tab on a big book
            const buffer = await file.arrayBuffer();
            const count = polyglotPositions(buffer);
            if (!count) throw new Error(tr('an.book_no_entries', 'that .bin has no readable entries'));
            bookMoves = {name: file.name, polyglot: buffer};
            status(tr('an.book_loaded', 'Book loaded: {name}, {count} positions.', {name: file.name, count: countText(count)}));
            renderBook();
            return;
        }
        const text = await file.text();
        const entries = new Map();
        const add = (k, uci, weight) => {
            const list = entries.get(k) || [];
            const hit = list.find(x => x.uci === uci);
            if (hit) hit.weight += weight; else list.push({uci, weight});
            entries.set(k, list);
        };
        let skipped = 0;
        if (/\.json$/i.test(file.name)) {
            // {fen: ["e2e4", ...]} or {fen: [{uci, weight}]}
            for (const [fen, moves] of Object.entries(JSON.parse(text))) {
                // full FENs that differ in their move counters only are one position: the last one replaced the others
                for (const m of Array.isArray(moves) ? moves : []) {
                    if (typeof m === 'string') add(Core.keyOf(fen), m, 1); else add(Core.keyOf(fen), m.uci, +m.weight || 1);
                }
            }
        } else {
            // a PGN book: every game walked, every position counted
            for (const game of Core.parsePgn(text)) {
                // books are standard chess: an Antichess game's moves were offered as chess theory
                const variant = game.tags.Variant ? PGN_VARIANTS[game.tags.Variant.trim().toLowerCase()] : 'chess';
                // chess.js throws on some broken [FEN] tags: that skips the game, not the book
                let c = null, read = 0;
                try { if (variant === 'chess') c = new Chess('chess', game.startFen || undefined); } catch (e) { /* skipped */ }
                for (const rec of c ? game.moves : []) {
                    const san = typeof rec === 'string' ? rec : rec.san;
                    const k = Core.keyOf(c.fen());
                    // chess.js THROWS on an illegal move: it ends that game, not the book
                    let mv = null;
                    try { mv = c.move(san); } catch (e) { /* the game ends here */ }
                    if (!mv) break;
                    add(k, mv.from + mv.to + (mv.promotion || ''), 1);
                    read++;
                }
                if (!read) skipped++;
            }
            if (!entries.size) throw new Error(tr('an.book_no_games', 'it has no readable standard chess game, and a book here is for standard chess only'));
        }
        bookMoves = {name: file.name, entries};
        status(tr('an.book_loaded', 'Book loaded: {name}, {count} positions.', {name: file.name, count: countText(entries.size)})
            + (skipped ? ' ' + tr('an.book_skipped', 'Games skipped (another variant, or not readable): {n}.', {n: countText(skipped)}) : ''));
        renderBook();
    } catch (err) {
        status(tr('an.book_failed', 'Could not read that book: {err}', {err: err.message || err}), 'err');
    }
}

// Distinct positions in a sorted Polyglot buffer, allocating nothing (no BigInt, no Map).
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
    // a book is standard-chess theory (Chess960 castling included)
    const on = !!(cfg('an_book') && bookMoves && pos && anVariant() === 'chess');
    wrap.classList.toggle('hidden', !on);
    if (!on) return;
    const raw = bookMoves.polyglot ? lookupPolyglot(bookMoves.polyglot, pos.fen)
                                   : (bookMoves.entries?.get(Core.keyOf(pos.fen)) || []);
    const list = raw.slice().sort((a, b) => b.weight - a.weight).slice(0, 5);
    if (meta) meta.textContent = bookMoves.name;
    // a share of the whole book entry, not of the five rows shown
    const total = raw.reduce((a, b) => a + b.weight, 0) || 1;
    setLineRows(host, list.length ? list.map((m, i) =>
        lineRow(i, '#7d8a91', sanOf(pos.fen, m.uci), '', `${Math.round(m.weight / total * 100)}%`,
                Core.clamp(m.weight / total * 100, 2, 100), m.uci)).join('')
        : `<div class="an-lrow"><span></span><span class="an-lval">${esc(tr('an.out_of_book', 'out of book'))}</span><span></span></div>`);
}

// ---- move list ----------------------------------------------------------------------------------

// The move list is the TREE: the mainline as numbered rows, alternatives under them as indented,
// parenthesised lines. Every cell knows its node, so a click walks the board into that line.
const nodeIndex = new Map();   // id -> node, rebuilt per render (the tree is tiny)

function moveNumberOf(node) {
    let ply = 0;   // the DEPTH, not an array index
    for (let n = node; n.parent; n = n.parent) ply++;
    return Core.plyMove(treeRoot.fen, ply - 1);
}

// a move cell is a button for the keyboard: Tab reaches any mainline or variation move, Enter or Space jumps there
const CELL_KEYS = 'role="button" tabindex="0"';

function varLineHtml(node) {
    // one variation: this node onward, down FIRST children, with sub-variations nested
    const parts = [];
    let n = node;
    let first = true;
    while (n) {
        const {num, white} = moveNumberOf(n);
        const prefix = white ? `${num}. ` : (first ? `${num}... ` : '');
        parts.push(`<span class="an-mcell an-vcell" data-node="${n.id}" ${CELL_KEYS}>${prefix}${esc(n.san || '')}</span>`);
        for (const alt of n.children.slice(1)) parts.push(`<span class="an-var">(${varLineHtml(alt)})</span>`);
        n = n.children[0];
        first = false;
    }
    return parts.join(' ');
}

function renderMoves() {
    const el = $('an_moves');
    if (!el) return;
    const active = globalThis.document?.activeElement;
    const focused = active && el.contains?.(active) ? active.dataset?.node : null;
    nodeIndex.clear();
    (function index(n) { nodeIndex.set(n.id, n); n.children.forEach(index); })(treeRoot);
    // the mainline in numbered pairs, each branching move's variations after its row
    const main = [];
    for (let n = treeRoot.children[0]; n; n = n.children[0]) main.push(n);
    const rows = [];
    // a Black-to-move start opens with an empty White cell
    const blackFirst = !Core.plyMove(treeRoot.fen, 0).white;
    const cells = blackFirst ? [null, ...main] : main;
    for (let i = 0; i < cells.length; i += 2) {
        const w = cells[i], b = cells[i + 1];
        const {num} = Core.plyMove(treeRoot.fen, i - (blackFirst ? 1 : 0));
        rows.push(`<div class="an-mrow"><span class="an-mnum">${num}</span>`
            + `<span class="an-mcell" ${w ? `data-node="${w.id}" ${CELL_KEYS}` : ''}>${w ? esc(w.san || '') : '...'}</span>`
            + `<span class="an-mcell" ${b ? `data-node="${b.id}" ${CELL_KEYS}` : ''}>${esc(b?.san || '')}</span></div>`);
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
        // a hint across the whole row, not a move cell: in the cell's monospace it read as a move token
        || `<div class="an-mrow an-mempty"><span>${esc(tr('an.play_a_move', 'play a move'))}</span></div>`;
    el.querySelectorAll('[data-node]').forEach(c => {
        c.addEventListener('click', (e) => { e.stopPropagation(); goNode(nodeIndex.get(+c.dataset.node)); });
        c.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            goNode(nodeIndex.get(+c.dataset.node));
        });
    });
    // the engine's reply in a game against it redraws this list: a focused cell keeps the focus
    if (focused != null) el.querySelector(`[data-node="${focused}"]`)?.focus();
}

function highlightMove() {
    document.querySelectorAll('.an-mcell.an-sel').forEach(e => e.classList.remove('an-sel'));
    const sel = document.querySelector(`.an-mcell[data-node="${treeNode?.id}"]`);
    if (sel) { sel.classList.add('an-sel'); scrollListTo(sel); }
}

// ONLY THE LIST SCROLLS. render() calls highlightMove on a settings change and when the human column
// lands seconds later; scrollIntoView also scrolled the page, which yanked a reader of Setup or the
// chart back to the move list and slid the control they were pressing out from under the pointer.
function scrollListTo(cell) {
    const list = cell.closest?.('.an-moves');
    if (!list) return;
    const box = list.getBoundingClientRect(), c = cell.getBoundingClientRect();
    const top = box.top + list.clientTop, bottom = top + list.clientHeight;
    if (c.top < top) list.scrollTop -= top - c.top;
    else if (c.bottom > bottom) list.scrollTop += c.bottom - bottom;
}

// ENGINE VS ENGINE on this board, colours alternating. The page's own analysis stands down meanwhile
// (go/playMove/analyseNow check `match`): it would compete for the players' cores. Each side has its
// own client id or port, so the same engine against itself is two engines with two hash tables.
// Standard chess, Chess960 and Trap Door only: chess.js knows no other variant's own ending.
const MATCH_VARIANTS = ['chess', 'fischerandom', 'trapdoor'];
// a game still going after 200 moves is adjudicated a draw
const MATCH_MAX_PLIES = 400;
const MATCH_HASH = 32;       // MB per side: two engines, and a depth/ms budget that never fills more
// the per-move budget's cap, however the form is set
const MATCH_MAX_MS = 60000;
let match = null;            // {running, stopped, engines, games, names, budget, fen} -- the last match stays for its table; fen is what render() redraws mid-match

function matchRefusal(a, b, variant, engines) {
    const kind = (id) => engines.find(e => e.id === id)?.kind;
    if (!kind(a) || !kind(b)) return tr('an.match_pick', 'Pick an engine for both sides.');
    if (!MATCH_VARIANTS.includes(variant)) {
        return tr('an.match_variant', 'A match needs to know when a game is over, and this page can only tell that for standard chess, Chess960 and Trap Door.');
    }
    const only = (id) => engines.find(e => e.id === id)?.only;
    if ([a, b].some(id => variant === 'trapdoor' ? only(id) !== variant : only(id)))
        return tr('an.match_trapdoor', 'A Trap Door match needs the Trap Door engine on both sides, and that engine plays nothing else.');
    if (variant === 'fischerandom' && (kind(a) === 'native' || kind(b) === 'native'))
        return tr('an.match_960_native', 'The native hosts are set up for standard chess only; use WASM engines for Chess960.');
    return null;
}

// How the game stands after `plies` moves, or null. Checkmate first: a mate on the hundredth quiet
// ply is not a fifty-move draw.
function matchOutcome(c, plies) {
    // Trap Door: a king that fell decides first, before the mate it may have given
    const fell = c.fallen?.();
    if (fell) return {result: fell === 'both' ? '1/2-1/2' : fell === 'w' ? '0-1' : '1-0', reason: fell === 'both' ? 'both kings fell' : c.kingTaken() ? 'the king was captured' : 'the king fell'};
    if (c.isCheckmate()) return {result: c.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate'};
    if (c.isStalemate()) return {result: '1/2-1/2', reason: 'stalemate'};
    if (c.isInsufficientMaterial()) return {result: '1/2-1/2', reason: 'insufficient material'};
    if (c.isThreefoldRepetition()) return {result: '1/2-1/2', reason: 'threefold repetition'};
    if (+(c.fen().split(' ')[4] || 0) >= 100) return {result: '1/2-1/2', reason: '50-move rule'};
    if (plies >= MATCH_MAX_PLIES) return {result: '1/2-1/2', reason: `move cap (${MATCH_MAX_PLIES / 2} moves)`};
    return null;
}

// An engine's UCI move played through the legal list. Chess960 engines castle as KING TAKES OWN ROOK
// (e1h1), translated by which side the rook stands on.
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

// One game as PGN; the reason rides as a closing comment (Termination would say "normal" for all).
function matchPgn(g, names, event, variant, standardFen) {
    const tags = [['Event', event], ['Site', 'Mephisto Analysis'], ['Round', String(g.round)],
                  ['White', names[g.white]], ['Black', names[g.white === 'A' ? 'B' : 'A']], ['Result', g.result]];
    // ALWAYS tagged: an untagged game loads under whatever variant the page shows by then, so a
    // standard game Loaded after a switch to atomic or antichess failed as an illegal move
    tags.push(['Variant', {fischerandom: 'Chess960', trapdoor: 'Trap Door'}[variant] || 'Standard']);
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

// How a game ended, in the page's language. The PGN keeps the English reason, as it keeps its tags.
const MATCH_REASONS = {
    'checkmate': ['an.mr_checkmate', 'checkmate'], 'stalemate': ['an.mr_stalemate', 'stalemate'],
    'insufficient material': ['an.mr_material', 'insufficient material'],
    'threefold repetition': ['an.mr_threefold', 'threefold repetition'], '50-move rule': ['an.mr_fifty', '50-move rule'],
    'stopped': ['an.mr_stopped', 'stopped'],
    'the king fell': ['an.mr_king_fell', 'the king fell'], 'both kings fell': ['an.mr_kings_fell', 'both kings fell'],
    'the king was captured': ['an.mr_king_captured', 'the king was captured'],
};
function matchReasonText(g) {
    if (g.noMove) return tr('an.mr_no_move', '{engine} gave no legal move ({uci})', g.noMove);
    if (g.reason === `move cap (${MATCH_MAX_PLIES / 2} moves)`) return tr('an.mr_cap', 'move cap ({n} moves)', {n: MATCH_MAX_PLIES / 2});
    const k = MATCH_REASONS[g.reason];
    return k ? tr(k[0], k[1]) : g.reason;
}

const matchStatus = (text, kind) => status(text, kind, 'an_match_status');

function syncMatchUi() {
    const running = !!match?.running;
    for (const id of ['an_match_run', 'an_match_a', 'an_match_b', 'an_match_kind', 'an_match_value',
                      'an_match_from', 'an_match_games']) {
        const el = $(id);
        if (el) el.disabled = running;
        // a stepper's -/+ lock with its field, or they would change the Games count under a running match
        for (const btn of el?.closest('.set-step')?.querySelectorAll('.set-step-btn') || []) btn.disabled = running;
    }
    // Copy FEN, Copy PGN and Export read the analysis line, while the board shows the match: a
    // file or clipboard taken mid-match would describe a position that is not on screen
    for (const id of ['an_copy_fen', 'an_copy_pgn', 'an_export']) {
        const el = $(id);
        if (el) el.disabled = running;
    }
    // and Setup, with Compare nets: each works on the analysis position, so its arrows, loaded game or
    // variant would land on the match's board, and a net it loads takes the players' cores
    for (const el of document.querySelectorAll('#an-setup .an-grid, #an_cmp')) el.toggleAttribute('inert', running);
    const stop = $('an_match_stop');
    if (stop) stop.disabled = !running;
    // a match shows what its engines say; a game against the engine goes on after it
    $('an-board')?.classList.toggle('an-playing', !!playing && !running);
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
        + `<td>${esc(g.reason ? matchReasonText(g) : match.running && i === games.length - 1 ? tr('an.match_playing', 'playing') : '')}</td>`
        + `<td>${Math.ceil(g.sans.length / 2)}</td>`
        + `<td>${match.running ? '' : `<button class="set-btn" type="button" data-game="${i}">${esc(tr('an.load_btn', 'Load'))}</button>`}</td></tr>`).join('');
    const th = (key, dflt) => `<th>${esc(tr(key, dflt))}</th>`;
    out.innerHTML = `<table class="an-match-t"><tr><th>#</th>${th('color.white', 'White')}${th('color.black', 'Black')}`
        + `${th('an.match_result', 'Result')}${th('an.match_reason', 'Reason')}${th('an.lg_moves', 'Moves')}<th></th></tr>${rows}</table>`;
    // Load puts the game on the analysis board as an ordinary PGN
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
            + (match.stopped ? ` - ${tr('an.mr_stopped', 'stopped')}` : '') + (match.error ? ` - ${match.error}` : ''),
            match.error ? 'err' : undefined);
    }
}

function fmtCp(cp) {
    // the engine rows' format, so a match result and a line read alike
    return cp == null ? '' : scoreText(cp);
}

// MID-MATCH THE COLUMNS STEP ASIDE: they describe the analysis position, which the board no longer
// shows, and their rows looked playable while playMove refuses. The class hides the rating chart, the
// book and the opening name, late async draws included; go(cursor) after the match redraws them all.
function matchColumns(on) {
    $('an-board')?.classList.toggle('an-matching', on);
    if (!on) return;
    const row = `<div class="an-lrow"><span></span><span class="an-lval">${esc(tr('an.match_running', 'engine match running'))}</span><span></span></div>`;
    for (const id of ['an_engine_lines', 'an_engine2_lines', 'an_human_lines']) {
        const el = $(id);
        if (el) el.innerHTML = row;
    }
    setMeta($('an_engine_meta'), '');
    setMeta($('an_engine2_meta'), '');
    // the match's own renderEval refills it with the match engine's numbers, when it reports any
    const wdl = $('an_wdl_line');
    if (wdl) wdl.innerHTML = '';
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
    // a typed number gets past min/max: show the budget actually played
    const valueField = $('an_match_value');
    if (valueField) valueField.value = String(value);
    const n = Core.clamp(Math.floor(+$('an_match_games')?.value || 1), 1, 100);
    // the rules are captured once: a variant switched mid-match must not change the games still to come
    const rules = (fen) => newChess(fen, variant);
    const standardFen = rules().fen();
    const startFen = $('an_match_from')?.value === 'current' ? (positions[cursor]?.fen || standardFen) : standardFen;
    if (matchOutcome(rules(startFen), 0)) {
        return matchStatus(tr('an.match_over', 'That position is already over; there is no game to play from it.'), 'err');
    }
    // the same engine on both sides still needs two names
    const names = a === b ? {A: `${engineLabel(a)} (A)`, B: `${engineLabel(b)} (B)`} : {A: engineLabel(a), B: engineLabel(b)};
    match = {running: true, stopped: false, engines: [], games: [], names, variant, standardFen,
             budget: {kind, value}, error: null};
    syncMatchUi();
    // the page's own search stops FIRST, through its queue, and stays stopped
    analyseChain = analyseChain.then(stopSearch, stopSearch);
    await analyseChain;
    const arrows = $('an_arrows');
    if (arrows) arrows.innerHTML = '';
    matchColumns(true);
    const opts = {variant, limitKind: kind, limitValue: value, multipv: 1, threads: 1, hash: MATCH_HASH};
    try {
        matchStatus(tr('an.match_loading', 'Loading {a} and {b}...', {a: names.A, b: names.B}));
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
            for (const e of [ea, eb]) { e.send?.('ucinewgame'); await e.isready?.(); }
            const c = rules(startFen);
            match.fen = startFen;
            board?.position(startFen);
            renderRing(startFen);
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
                    g.noMove = {engine: who[turn], uci: uci || '-'};
                    break;
                }
                g.sans.push(mv.san);
                match.fen = c.fen();
                board?.position(match.fen);
                renderRing(match.fen);
                renderEval({fen: fenBefore, turn}, res);
                const cp = res.lines[0].cp;
                const line = tr('an.match_move', 'Game {game}/{games} - move {move}: {engine} played {san}',
                                {game: i + 1, games: n, move: Math.ceil(g.sans.length / 2), engine: who[turn], san: mv.san})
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
        matchColumns(false);
        syncMatchUi();
        renderMatch();
        // the page's own analysis resumes, unless the page was left (teardown freed its engines)
        if (location.hash.startsWith('#analysis')) go(cursor);
    }
}

function stopMatch() {
    if (!match?.running) return;
    match.stopped = true;
    // stopSearch makes the running analyse() return on its bestmove; the loop then sees `stopped`
    for (const e of match.engines) { try { e.stopSearch?.(); } catch (err) { /* */ } }
    matchStatus(tr('an.match_stopping', 'Stopping...'));
}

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

define({
    title: 'Analysis',
    page: new AnalysisPage(),
});
