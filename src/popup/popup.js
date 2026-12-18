// CLASSIC script, loaded as the toolbar popup page and as a content script (in-page panel). Not a module
// (content scripts can't be; a dynamic import leaks the extension id). The IIFE keeps its globals private.
(function () {

// the tab this panel serves; every message is scoped to it, so a background tab's panel can't drive another
let MY_TAB_ID = parseInt(new URLSearchParams(location.search).get('tab'), 10) || null;
let engine_init_promise = null; // boot fires engine init without blocking the panel (see boot)
// initPanel reruns in the same realm on each reopen: keep the poll to clear it, add listeners only once
let fen_poll_timer = null, page_listeners_on = false, config_watch_on = false;
// the fallback poll's period; positions arrive event-driven and this only heals a missed push
const FEN_POLL_MS = 1000;
let PANEL_BOOTED = false; // listeners stay inert until THIS tab's panel is opened

// Only the top-level toolbar popup renders at full 568x672: tag it to shrink (CSP blocks an inline script).
if (location.protocol === 'chrome-extension:' && window.top === window.self) {
    document.documentElement.classList.add('toolbar-popup'); // real toolbar popup only, never the host page
}

// In-page (content script) there is no chrome.tabs and content-script.js is called directly; the toolbar popup uses tabs messaging.
const IS_CONTENT_SCRIPT = (location.protocol !== 'chrome-extension:');
let PANEL_MSG_HANDLER = null; // content-script -> panel, invoked directly when in-page
// The panel's DOM root: `document` in the toolbar popup, the closed shadow root in-page.
let PANEL_ROOT = document;
const BOARD_THEMES = ['brown','red','orange','tan','green','sky','blue','purple','grey','wood','marble','newspaper','_8-bit'];
let PANEL_ASSETS = null; // {pieces:{wP:dataURI,...}} when the panel is in-page
let PANEL_TIP_HOST = document.body || document.documentElement;

let engine;
let board;
let fen_cache;
let config;

// Module state (incl. the offscreen engine) survives panel close, so a reopen skips the net reload.
let engine_ready = false;
let last_init_engine = null;
let last_init_variant = null;
let last_init_maia = null; // Maia rating at last init; a change loads a different net (part of net identity)
let last_init_fp = null; // fingerprint of the engine-affecting config at last init; unchanged => skip setup

let turn_override = null;      // header king switch: 'w'|'b' forced side to move, or null (auto). Transient.
let turn_detected_prev = null; // last RAW detected side; when it changes, the override auto-clears.
let turn_detected_board = null; // ...and the board placement it came with: a real move clears it too

// Swap side-to-move and drop the now-invalid en-passant square (manual turn override).
function flip_fen_turn(fen) {
    const p = fen.split(' ');
    p[1] = (p[1] === 'w') ? 'b' : 'w';
    if (p.length > 3) p[3] = '-';
    return p.join(' ');
}

let is_calculating = false;
// i18n(key, english, vars): the English at the call site keeps the source readable and never renders blank.
const i18n = (key, dflt, vars) => {
        // Never throws: a missing i18n.js must not take down initPanel or the response path.
    try { return MephistoI18n.t(key, dflt, vars); } catch (e) {
        return vars ? String(dflt).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) : dflt;
    }
};
// 'w'/'b' -> the side's name in the loaded language; readout builders call it so a language change renames it.
const color_name = (c) => c === 'w' ? i18n('color.white', 'White') : i18n('color.black', 'Black');
// "White to play, best move is e4": one whole sentence per side, because a colour word slotted into a
// template reads wrong where it inflects ("Tocca a Il Bianco" in Italian, "Ruch Białe" in Polish).
const to_play_best = (c, move) => c === 'w'
    ? i18n('panel.msg.white_to_play_best', 'White to play, best move is {move}', {move})
    : i18n('panel.msg.black_to_play_best', 'Black to play, best move is {move}', {move});
// "White mates in 3": `mate` is White-relative and signed, so the readout names the mating side and
// prints the count unsigned (it read "Checkmate in -3" whenever Black mated). 0: the side to move is mated.
const mate_text = (mate) => mate === 0 ? i18n('panel.msg.checkmate', 'Checkmate!')
    : mate > 0 ? i18n('panel.msg.white_mates_in', 'White mates in {n}', {n: mate})
    : i18n('panel.msg.black_mates_in', 'Black mates in {n}', {n: Math.abs(mate)});
// Centipawns -> signed pawns with two decimals (+0.30, -1.20, 0.00), one format for the eval row, the alt
// lines and the arrow labels: the row printed a bare cp / 100 ("Score: 0.3", "Score: 1") beside "0.30".
const pawns_text = (cp) => { const p = cp / 100; return (p > 0 ? '+' : '') + p.toFixed(2); };
// A one-pass net (Maia, Elite Leela) sends its value head as cp = 400 * log10(win / (1 - win)) (offscreen
// maia*.js), and Maia-2's is a rating-conditioned expected score: shown as pawns it read "+2.24" with a 70%
// bar at the start position. This undoes the transform: White's expected score, 0..1.
const one_pass_expected = (cp) => 1 / (1 + Math.pow(10, -cp / 400));
// ...as the whole percent the row and the site bar print, held to 1..99 so the 28px bar never needs "100%"
// and both always show the same number (the nets clamp win to 0.0001..0.9999, which rounds to 0 / 100)
const one_pass_pct = (cp) => Math.min(99, Math.max(1, Math.round(one_pass_expected(cp) * 100)));
// A readout cached as a builder (see update_best_move) is formatted on each paint, so it follows the language.
const readout_text = (x) => typeof x === 'function' ? x() : x;

// a decimal in the UI language's separator (de '45,3%'); evals keep the point, see MephistoI18n.num
const fmt_num = (x, digits) => { try { return MephistoI18n.num(x, digits); } catch (e) { return Number(x).toFixed(digits); } };

// Error codes (registry: MephistoI18n.ERRORS; table: README "Error codes"), shown as "MPH-U02: <message>".
const err_line = (code, vars) => { try { return MephistoI18n.errText(code, vars); } catch (e) { return String(code); } };
const err_code_line = (err) => {
    try {
        const line = MephistoI18n.errMsg(err);
        return /^MPH-[A-Z]\d{2}: /.test(line) ? line : null;
    } catch (e) { return null; }
};
const err_fail = (code, vars, detail) => {
    try { return MephistoI18n.fail(code, vars, detail); } catch (e) { return new Error(`${code}: ${detail || ''}`); }
};

// Background-play tracing from the PANEL side, to the worker console: the panel half of content-script's bgLog.
function bgTrace(...args) {
    try {
        // Verbose Logging overrides the visible-tab gate, as in bgLog.
        if (!config?.verbose_log
            && document.visibilityState === 'visible' && document.hasFocus()) return;
        chrome.runtime.sendMessage({bgTrace: {from: 'panel', args: args.map((v) => {
            if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) return v;
            try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
        })}}, () => void chrome.runtime.lastError);
    } catch (e) { /* extension context gone */ }
}

// The panel can't fetch extension URLs (isolated world, no web_accessible_resources): the worker sends the strings.
// A table already loaded is not asked for again, and a load in flight is shared: the content script starts
// it beside the asset fetch (preload_language) and initPanel picks up the same one.
let loaded_lang = null;
let lang_loading = null;   // {lang, p}
function load_language(lang) {
    if (lang === loaded_lang && MephistoI18n.lang === lang) return Promise.resolve();
    if (lang_loading?.lang === lang) return lang_loading.p;
    const p = new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({i18nStrings: {lang}}, (res) => {
                if (!chrome.runtime.lastError && res && !res.error) {
                    MephistoI18n.setFallback(res.en || res.strings);
                    MephistoI18n.setStrings(lang, res.strings || res.en);
                    loaded_lang = lang;
                }
                resolve();
            });
        } catch (e) {
            resolve(); // extension context gone -- English, which is what the markup already says
        }
    }).finally(() => { if (lang_loading?.p === p) lang_loading = null; });
    lang_loading = {lang, p};
    return p;
}

// The saved language's table, fetched while the content script still waits for the panel's assets, so
// the panel is translated before its first paint instead of one worker round-trip after it.
function preload_language() {
    return MephistoConfig.init().then(() => {
        let lang = null;
        try { lang = JSON.parse(MephistoConfig.get('language')); } catch (e) { /* unset */ }
        lang = lang || MephistoI18n.DEFAULT_LANG;
        if (lang !== MephistoI18n.lang) return load_language(lang);
    }).catch(() => { /* the panel's own load in initPanel still runs */ });
}

// popup.html says lang="en" and in-page the panel inherits the SITE's lang, so neither follows the
// panel's language: text-transform uppercased Turkish "Değerlendirme" with English rules (no dotted İ),
// and screen readers and the Han glyph choice for zh/ja go by lang too. In-page the status line has been
// moved out of the panel body into the title bar, so it is labelled on its own.
function set_panel_lang() {
    const lang = MephistoI18n.lang;
    if (PANEL_ROOT === document) { document.documentElement.lang = lang; return; }
    for (const el of [panel_body(), PANEL_ROOT.getElementById('game-detection')]) if (el) el.lang = lang;
}

// Re-translate in place; every markup string carries its key.
function apply_language() {
    MephistoI18n.apply(PANEL_ROOT);
    sync_elo_slider();        // its label is written in code, in the language now loaded
    try { self.MephistoContent?.labelBar?.(); } catch (e) { /* toolbar bubble: no title bar */ }
    annotate_hotkey_labels(); // the "(A)" suffixes are appended to label text -- redo them after
    repaint_turn_switch();    // these two are written in code, so they follow the language only when repainted
    update_snap_follow_button();
    repaint_setup_fen_msg();
    paint_idle_detection();
    paint_relay_status();     // the toolbar popup's dead-relay line is usually painted before the locale lands
    show_maia2_oppo_source();
    paint_memory_label();
    // apply() overwrote #chess_line_1 with the hint: repaint the cached move. Readout and score are cached as
    // builders, so both come back in the language just loaded (the first engine answer often beats the locale).
    update_best_move_suffix();
    update_evaluation(last_eval_string);
    bot_row_signature = null; // the bot dropdown's labels are written in code: rebuild them
    sync_bot_row();
    const engine_sel = PANEL_ROOT.getElementById('qs_engine');
    if (engine_sel) show_selected_name(engine_sel);   // the options were just translated, the title was not
    set_panel_lang();
}

let pending_stops = 0; // bestmoves still owed by searches we abandoned -- drop that many (see abandon_search)
// search_state() is in the diagnostics: it tells "nothing asked", "engine silent" and "frames dropped for an owed stop" apart.
let last_info_at = 0;   // when an engine frame last reached us (0 = never this session)
let stop_charged_at = 0; // when the oldest outstanding stop was charged (see STOP_FLUSH_MS)
// A `stop` with no running search never yields a bestmove, so its debt froze the panel for good (measured:
// owed=1 after an Autoplay toggle). Late bestmoves are safe: every player re-checks its position.
const STOP_FLUSH_MS = 1500;
let last_go = '';       // the search actually issued -- `go infinite` never ends on its own
function search_state() {
    const heard = last_info_at ? `${Date.now() - last_info_at}ms ago` : 'NEVER';
    return `${search_active ? 'active' : 'idle'} owed=${pending_stops} last-frame=${heard} go=${last_go || 'none'}`;
}
// pending_stops only guards WASM: remote analyses carry a generation, and older answers are dropped.
let remote_gen = 0;
// Ceiling on how long an abandoned native search (nothing stops it at the host) can block the live one.
const NATIVE_MAX_RT = 8000;
// Chrome cuts the worker's fetch at 30 s; 25 s leaves room to overshoot. The worker relay times out at 28 s (MPH-E09).
const REMOTE_HTTP_MAX_RT = 25000;
// Position a native analyse is out for: the host can't cancel, so one request per position.
let native_inflight = null;
// Has a native host answered this session? A never-run installer looks like a selected engine (health check).
let native_alive = false;
// One-pass gos not yet answered: without it, a fast A, B, C sequence took B's answer as C's (ENG-7).
let one_pass_owed = 0;
let search_active = false; // a go awaits its bestmove (is_calculating flips on the first info line)
let last_pos = {startFen: null, moves: ''}; // the position's own start + UCI move list, for Copy PGN
let premove_tracker = {fen: '', lines: {}}; // per-multipv reply stability while the opponent thinks
let search_threads_set = null; // last Threads value pushed to the engine; opponent-turn search is capped unless Pondering
let search_multipv_set = null; // last MultiPV pushed to the WASM engine, so an unchanged width is not re-sent
let search_maia2_elos_set = null; // last 'self/oppo' Elo pair pushed to Maia-2 (see maia2_turn_elos); null = re-send
let remote_multipv_set = null; // last MultiPV pushed to a NATIVE host (it stores options; a native analyse also carries it)
let remote_elo_refused = false; // the HTTP Remote Engine's engine took no Elo cap (no UCI_Elo, e.g. Lc0); see note_remote_elo
let premove_lines = 2; // top-N lines premove tracks/certifies; widened to the ponder width while pondering (see ponder_line_count)
let prog = 0;
let last_eval = {fen: '', activeLines: 0, lines: []};
let detected_prefix = null; // which site the last scrape came from ('li'/'cc'/'bt'/'tt')
let last_clocks = null;   // {mine, theirs, increment, at} scraped off the page (Clock Mode)
let last_our_eval = null; // our-perspective cp after our previous move (humanize criticality)
let opp_clock_mark = null; // opponent's clock when their turn started...
let opp_turn_at = 0;        // ...and the wall-clock time it started, for when the increment is unknown
let our_turn_at = 0;        // when OUR turn began on this screen: Session Stats measures a move from here
let clicker_warmed = false; // the click path has been warmed for this panel (see on_new_pos)
let opp_spend = null;      // ...so their spend on their LAST move = mark - now (Clock Mode mirroring)
let prev_ply_count = 0;    // plies in the last-seen position; a drop back to the start = a NEW GAME

// Nets that answer in one forward pass: no depth, Threads or pondering.
const ONE_PASS_ENGINES = ['maia', 'maia2', 'maia3', 'elite-leela'];
const is_one_pass = (eng) => ONE_PASS_ENGINES.includes(eng === undefined ? config.engine : eng);
// Maia's nets are standard-chess only, so Chess960 is off for them.
const NO_CHESS960_ENGINES = [...ONE_PASS_ENGINES];
// Must match UPDATE_REPO in background-script.js; the ladder asserts they agree.
const UPDATE_REPO_SLUG = 'IchNukeDichWeg/Mephisto';
// No UCI_Elo: the cap field is hidden. Maia's strength is its net, Tetrarch speaks 4PC, cloud engines take FEN+depth only.
const NO_ELO_ENGINES = [...ONE_PASS_ENGINES, 'tetrarch-native', 'cloud-chessapi', 'cloud-stockfish-online'];
// The net that actually answered (blank until the engine says so), shown beside the engine asked for.
let engine_net_seen = '';
// The engine as the Engine dropdown names it ("SF 19 Small WASM"), or its stored key when no option matches.
function engine_label() {
    const sel = PANEL_ROOT?.getElementById?.('qs_engine');
    return [...(sel?.options || [])].find(o => o.value === config.engine)?.textContent?.trim() || config.engine;
}
// The dropdown's name, not the storage key ('stockfish-19-small-nnue'): the key disagreed with the select right
// above and pushed the net past the ellipsis. The key and the full net stay in the hover title.
function update_engine_id() {
    const el = PANEL_ROOT?.getElementById?.('qs_engine_id');
    if (!el) return;
    const net = engine_net_seen ? ` - ${engine_net_seen}` : '';
    el.textContent = engine_label() + net;
    el.title = `${engine_label()} (${config.engine})${net}`;
}

// Native-messaging engines; port name == engine value (see NATIVE_HOSTS).
const NATIVE_ENGINES = ['sf-native', 'fairy-native', 'rodent-native', 'tetrarch-native'];
// Rodent IV `Personality` styles; '---' = engine default. Keep in step with RODENT in general.js (the ladder pins it).
const RODENT_ENGINES = ['rodent-native'];
// Cloud Stockfish over HTTPS: the position LEAVES this machine. Remote path; the worker fetches (CLOUD_PROVIDERS).
const CLOUD_ENGINES = ['cloud-chessapi', 'cloud-stockfish-online'];
// 14x14 4PC: chess.js can't represent it, so Tetrarch drives the bypass lane on chess.com 4PC pages only.
const FOURPC_ENGINES = ['tetrarch-native'];
// Leaving 4PC with no remembered engine: bundled and standard chess.
const FOURPC_FALLBACK_ENGINE = 'stockfish-18-nnue';
// native engines that ARE full Fairy-Stockfish -> offer the whole variant list, like the WASM Fairy
const FAIRY_ENGINES = ['fairy-stockfish-14-nnue', 'fairy-native'];

// Variants chess.js can replay. `new Chess(<unknown>)` silently gives the standard start, so the others
// (Duck, Minihouse, Seirawan, Chaturanga) would be analysed wrong; set_detection_status says so.
const CHESSJS_VARIANTS = ['chess', 'fischerandom', 'crazyhouse', 'kingofthehill', '3check',
                          'antichess', 'atomic', 'horde', 'racingkings'];

// UCI_Elo [min, max] from each engine's source (Stockfish ignores out-of-range values).
const ELO_RANGE = {
    'stockfish-19-nnue': [1320, 3190],
    'stockfish-19-small-nnue': [1320, 3190],
    'stockfish-18-nnue': [1320, 3190],
    'stockfish-11-hce': [1350, 2850],
    'fairy-stockfish-14-nnue': [500, 2850],
    'sf-dev-native': [1320, 3190],
    'sf18-native': [1320, 3190],
    'sf11-native': [1350, 2850],
    'fairy-native': [500, 2850],
    // Rodent: 2800 = unweakened; LimitStrength starts ON, so turning the cap off must be SENT.
    'rodent-native': [800, 2800],
    'remote': [1320, 3190], // unknown engine; assume the modern SF range
};
// Above every ceiling, so it reads as full strength (both slider ends, 0 and this, mean no cap).
const FULL_STRENGTH_ELO = 3200;
// Stops: 0 (Off), the range in 50-Elo steps incl. the max, then the "3200+" stop.
function elo_stops(engine) {
    const [min, max] = ELO_RANGE[engine] || [1320, 3190];
    const stops = [0];
    for (let e = min; e < max; e += 50) stops.push(e);
    stops.push(max, FULL_STRENGTH_ELO);
    return stops;
}

let turn = ''; // 'w' | 'b'

// Background keep-alive: Chrome throttles and freezes hidden tabs, but a tab playing audio is exempt, so
// Autoplay runs an inaudible tone. Audio needs a gesture, so it starts from clicks and visibility changes.
let keep_alive_ctx = null;
// Sticky activation: after one interaction, non-gesture callers (options-page changes) may create audio.
let user_has_gestured = false;
// PANEL_BOOTED: the page listeners outlive a closed panel and must not re-arm the tone.
function keep_alive_wanted() {
    return !!(PANEL_BOOTED && config.autoplay && config.background_play);
}

// allowCreate only from a real gesture, else Chrome warns; other callers only resume.
function keep_alive(active, allowCreate = false) {
    try {
        if (active) {
            if (!keep_alive_ctx) {
                if (!allowCreate && !user_has_gestured) return;
                keep_alive_ctx = new (window.AudioContext || window.webkitAudioContext)();
                const osc = keep_alive_ctx.createOscillator();
                const gain = keep_alive_ctx.createGain();
                gain.gain.value = 0.001; // ~-60 dB: inaudible, but nonzero so the tab counts as "audible"
                osc.connect(gain).connect(keep_alive_ctx.destination);
                osc.start();
            }
            if (keep_alive_ctx.state !== 'running') keep_alive_ctx.resume().catch(() => {});
        } else if (keep_alive_ctx?.state === 'running') {
            keep_alive_ctx.suspend().catch(() => {});
        }
    } catch (e) { /* Web Audio unavailable -> background throttling stays; no worse than before */ }
}

// A select or slider picked with the mouse kept focus, so the next keys were its keys: an arrow, Home/End or
// Page key meant for the game moved the Maia rating or the Memory slider, and an unbound letter jumped a select
// by typeahead (an Engine change reloads the panel). After a pointer pick the focus is dropped; a keyboard pick
// keeps it, so a keyboard user can go on through the options. Not :focus-visible: Chrome matches it on a
// mouse-clicked select (measured in the rig), so it cannot tell the two apart.
let pick_by_pointer = false;   // the last input in the panel was a pointer press, not a key
function blur_after_pointer_pick(e) {
    const t = e.target;
    if (!pick_by_pointer || !t || !(t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type === 'range'))) return;
    t.blur();
}
// A button (and the turn switch, a focusable div) clicked with the mouse kept focus too, so the next Space or
// Enter clicked it again: a stepper stepped once more, Re-detect dropped a held position, Review Game opened a
// second tab, the turn switch flipped the side back (seen in the rig). A checkbox ticked through its label kept
// it as well, and Space toggled it again (Autoplay). Dropped the same way; after the control's own handler ran,
// so a button that moves focus on purpose (Set up a position to the FEN box) keeps that.
function blur_after_pointer_click(e) {
    const t = pick_by_pointer && e.target?.closest?.('button, [role="button"], input[type="checkbox"]');
    if (t) t.blur();
}
// the in-page root survives a panel reopen, so the listeners go on once per root
const pick_blur_roots = new WeakSet();
function wire_pick_blur(root) {
    if (pick_blur_roots.has(root)) return;
    pick_blur_roots.add(root);
    root.addEventListener('pointerdown', () => { pick_by_pointer = true; }, true);
    root.addEventListener('keydown', () => { pick_by_pointer = false; }, true);
    root.addEventListener('change', blur_after_pointer_pick);
    root.addEventListener('click', blur_after_pointer_click);
}

async function initPanel(root, tabId) {
    // root = the closed shadow root in-page; unset in the toolbar popup.
    if (root) { PANEL_ROOT = root; PANEL_TIP_HOST = root; }
    else { PANEL_TIP_HOST = document.body || document.documentElement; }
    if (tabId != null) { MY_TAB_ID = tabId; ENGINE_CLIENT = String(tabId); } // no ?tab= when in-page
    else if (!IS_CONTENT_SCRIPT && MY_TAB_ID == null) {
        // Toolbar popup: bind to the active tab before listeners go on, else the cross-tab guard fails open.
        // ENGINE_CLIENT stays 'toolbar' (the worker routes numeric clients to the tab).
        try {
            const [t] = await chrome.tabs.query({active: true, currentWindow: true});
            if (t?.id != null) MY_TAB_ID = t.id;
        } catch (e) { /* no tab (a devtools-opened popup page): keep the active-tab fallbacks */ }
        // Overlays are drawn in the TAB and this popup closes on the move click: the disconnect clears them.
        if (MY_TAB_ID) {
            try {
                chrome.tabs.connect(MY_TAB_ID, {name: 'mephisto-toolbar-popup'})
                    .onDisconnect.addListener(() => void chrome.runtime.lastError);  // no content script there
            } catch (e) { /* tab gone */ }
        }
    }
    // Set before PANEL_MSG_HANDLER exists: isBooted() hands us messages directly, and one landing in between is dropped.
    PANEL_BOOTED = true;
    // popup.js survives a panel reopen, so reset the 4PC lane: a stale fourpc_last deduped the first scrape,
    // fourpc_busy left set queued every position forever, and board4pc held the old, detached #board.
    fourpc_last = ''; fourpc_busy = false; fourpc_pending = null; board4pc = null;
    // A variant switch holds searches until the reload it asked for, and this reopen IS that reload.
    variant_switch_pending = false;
    // The reopened markup shows the hint; a language change must not repaint the old panel's move into it.
    last_best_move_line = null;
    last_eval_string = null;   // same for the evaluation row: a mode change must not paint the old panel's score
    await MephistoConfig.init(); // load config from chrome.storage.local into the sync cache first
    const computeTime = JSON.parse(MephistoConfig.get('compute_time'));
    const analysisLimitMode = (() => { try { return JSON.parse(MephistoConfig.get('analysis_limit_mode')); }
                                       catch (e) { return null; } })();
    // engines dropped in this version: migrate stale selections to the default
    const REMOVED_ENGINES = ['stockfish-6', 'stockfish-16-nnue-40', 'stockfish-16-nnue-7', 'lc0', 'stockfish-17-nnue-79'];
    let storedEngine = JSON.parse(MephistoConfig.get('engine'));
    // a non-string (a hand-edited import) would reach every engine-id comparison as-is
    if (typeof storedEngine !== 'string' || REMOVED_ENGINES.includes(storedEngine)) storedEngine = null;
    config = {
        engine: MephistoConfig.liveEngine(storedEngine) || 'stockfish-19-nnue',
        // 4PC mode override: 'auto' reads chess.com's mode chip; the mode changes the rules, so a wrong read needs a manual fix.
        fourpc_mode: JSON.parse(MephistoConfig.get('fourpc_mode')) || 'auto',
        elo: JSON.parse(MephistoConfig.get('elo')) || 0, // strength cap; 0 = full strength (no UCI_LimitStrength)
        tablebase_show: JSON.parse(MephistoConfig.get('tablebase_show')) || 'both', // both | tablebase | engine (display only)
        refute: JSON.parse(MephistoConfig.get('refute')) || false,   // draw the punishing line after a bad move
        game_log: JSON.parse(MephistoConfig.get('game_log')) || false, // write evals into the copied PGN
        second_opinion: JSON.parse(MephistoConfig.get('second_opinion')) || false, // a human net beside the engine
        human_error: JSON.parse(MephistoConfig.get('human_error')) || false, // one plausible human error, shown and never played
        opp_prep: JSON.parse(MephistoConfig.get('opp_prep')) || false, // their own recent games, long games only
        player_book: JSON.parse(MephistoConfig.get('player_book')) || false,
        player_book_user: JSON.parse(MephistoConfig.get('player_book_user') || '""'),
        // wins only, on by default: a book of every game holds the openings they lost with
        player_book_wins: (JSON.parse(MephistoConfig.get('player_book_wins')) !== false),
        rodent_personality: JSON.parse(MephistoConfig.get('rodent_personality')) || '---', // '---' = Rodent's own default
        maia_level: JSON.parse(MephistoConfig.get('maia_level')) || '1500', // which Maia net (rating band) when engine=maia
        maia3_elo: JSON.parse(MephistoConfig.get('maia3_elo')) || 1500, // Maia-3 target Elo (600-2600, live input, not a reload)
        // Maia-2 takes both players' ratings; ours is the one Play-like rating (maia3_elo).
        maia2_self_elo: JSON.parse(MephistoConfig.get('maia3_elo')) || 1500,
        compute_time: (computeTime != null) ? clamp_compute_time(computeTime) : 300,
        // Time or depth, both kept as separate keys: a depth is reproducible on any machine, a ms budget is not.
        search_mode: (JSON.parse(MephistoConfig.get('search_mode')) === 'depth') ? 'depth' : 'time',
        grind_delay: Math.max(0, Math.min(600, JSON.parse(MephistoConfig.get('grind_delay') ?? '5') ?? 5)),
        move_notation: (JSON.parse(MephistoConfig.get('move_notation')) === 'uci') ? 'uci' : 'san',
        // drawn unconditionally before it became a setting, so ON by default
        arrow_rank: (JSON.parse(MephistoConfig.get('arrow_rank')) !== false),
        user_arrow_replies: Math.max(0, Math.min(5, JSON.parse(MephistoConfig.get('user_arrow_replies')) || 0)),
        arrow_eval_side: arrow_eval_side_of(JSON.parse(MephistoConfig.get('arrow_eval_side'))),
        // plies of a FORCED continuation drawn ahead; past 5 the arrows stop being readable
        forced_lines: Math.max(0, Math.min(5, JSON.parse(MephistoConfig.get('forced_lines')) || 0)),
        // the whole PV, grey and numbered (a revisable suggestion, not certainty); past 50 plies it is just ink
        pv_walk_limit: Math.max(1, Math.min(50, JSON.parse(MephistoConfig.get('pv_walk_limit')) || 5)),
        arrow_palette: (() => {
            try {
                const v = JSON.parse(MephistoConfig.get('arrow_palette') || '"default"');
                return (MephistoConfig.ARROW_PALETTES || []).includes(v) ? v : 'default';
            } catch (e) { return 'default'; }
        })(),
        // user arrow colours: raw '#rrggbb', validated at use (user_color) so a bad value falls back
        ...Object.fromEntries(ARROW_COLOR_KEYS.map(k => {
            let v = ''; try { v = JSON.parse(MephistoConfig.get(k)) || ''; } catch (e) { /* junk -> default */ }
            return [k, v];
        })),
        // forced premove chain depth (1 = single premoves); certification depth is PREMOVE_CERT_DEPTH
        premove_plies: Math.max(1, Math.min(5, JSON.parse(MephistoConfig.get('premove_plies')) || 2)),
        // percentage 1..100; values <= 1 are the old 0..1 fraction (exactly 1 stays full opacity), see read_arrow_opacity
        arrow_opacity: read_arrow_opacity(),
        live_classify_which: (() => {
            try {
                const v = JSON.parse(MephistoConfig.get('live_classify_which'));
                return Array.isArray(v) ? v : null;
            } catch (e) { return null; }
        })(),
        threads: JSON.parse(MephistoConfig.get('threads')) || MephistoConfig.defaultThreads(),
        think_time: JSON.parse(MephistoConfig.get('think_time')) ?? 0,
        move_time: JSON.parse(MephistoConfig.get('move_time')) ?? 400, // ms of cursor travel to the target square (M2)
        mirror_ratio: JSON.parse(MephistoConfig.get('mirror_ratio')) || 90, // % of the opponent's spend
        time_trouble_at: JSON.parse(MephistoConfig.get('time_trouble_at')) || 30, // seconds
        computer_evaluation: JSON.parse(MephistoConfig.get('computer_evaluation')) ?? true,
        bot_trick_delay: JSON.parse(MephistoConfig.get('bot_trick_delay')) ?? 500,
        autoplay: JSON.parse(MephistoConfig.get('autoplay')) ?? false,
        // budget of the open-ended search (Autoplay off / Help / Manual / ponder); 61 = infinite
        analysis_limit_mode: ANALYSIS_LIMIT_MODES.includes(analysisLimitMode) ? analysisLimitMode : 'time',
        analysis_limit: JSON.parse(MephistoConfig.get('analysis_limit')) ?? 61,
        explorer_db: JSON.parse(MephistoConfig.get('explorer_db') || '"masters"'),
        playstyle: (() => {
            try {
                const v = JSON.parse(MephistoConfig.get('playstyle') || '"balanced"');
                return PLAYSTYLE_STYLES.includes(v) ? v : 'balanced';
            } catch (e) { return 'balanced'; }
        })(),
        theme: MephistoConfig.theme(),
        // The stored value, or this default when it is unset, falsy or of another type. Import checks only
        // that a value is JSON, so a hand-edited "pieces": 1 reached `config.pieces.split` below as a number
        // and threw, leaving the panel dead on every site. A numeric string still counts as its number.
        ...Object.fromEntries(Object.entries({
            variant: 'chess', maia2_oppo_elo: 1500, compute_depth: 16, multiple_lines: 1, memory: 512,
            auto_resign_cp: 900, safety_net_mode: 'quiet', safety_net_drop: 10, bot_trick_game: 'auto',
            bot_trick_pgn: '', threat_human_elo: 1500, language: 'en', pieces: 'wikipedia.svg', board: 'brown',
        }).map(([k, d]) => {
            const v = JSON.parse(MephistoConfig.get(k));
            if (typeof d === 'number') return [k, Number(v) || d];
            return [k, (v && typeof v === 'string') ? v : d];
        })),
        // Switches, off unless stored on. The content script only sees keys listed here; an unlisted setting
        // silently does nothing.
        ...Object.fromEntries([
            'grind_mode', 'accept_rematch', 'arrow_labels',
            // Evals on Your Arrows (see USER ARROWS): off by default, it is a second engine
            'user_arrow_evals',
            'pv_walk', 'live_stats', 'live_classify', 'material_balance', 'square_heatmap',
            // the verdict badge on the SITE's board, independent of the panel board's toggle
            'class_on_board',
            'streamer_alert', 'humanize', 'clock_mode', 'puzzle_auto_next', 'drag_moves',
            // diagnostics: forces the worker trace on even while the tab is focused
            'verbose_log',
            'mirror_mode', 'human_times', 'session_stats', 'auto_resign', 'auto_draw', 'complexity_clock', 'time_trouble',
            // Manual Mode: search until the play-move hotkey; overrides clock pacing, never auto-fires
            'manual_mode',
            // flags opponent inaccuracies/mistakes/blunders (Lichess win%), only at trustworthy depth
            'opp_alert',
            'threat_analysis',
            // the HUMAN's likely reply beside the engine's (Maia, standard chess only)
            'threat_human',
            'safety_net', 'bot_tricks', 'simon_says_mode', 'premove',
            // Pondering: full-thread search on the opponent's turn; off, that search is capped to 1 thread
            'ponder',
            'tablebase',
            'refute',           // draw the punishing line after a bad move
            'game_log',         // write evals into the copied PGN
            'second_opinion',   // a human net beside the engine
            'human_error',      // one plausible human error, shown and never played
            'opp_prep',         // their own recent games, long games only
            'player_book', 'move_reason', 'eval_history',
            // blur the opponent's name and avatar, for screenshots and screen sharing
            'hide_opponent',
            // `explorer` draws the overlay, `book_play` plays a book move: independent, the overlay never changes play
            'explorer', 'book_play',
            'puzzle_mode',
            // listed so try_puzzle_capture sees them (the panel builds its config from named keys)
            'puzzle_capture', 'puzzle_capture_cdp',
            'help_mode', 'eval_bar', 'python_autoplay_backend', 'coordinates', 'compact',
            // play our turn's move through the page (lichess game socket, chess.com board API), not two clicks
            'direct_moves',
            // off: only move while the game tab is focused and visible
            'background_play',
        ].map(k => [k, JSON.parse(MephistoConfig.get(k)) || false])),
    };
    // Here, not at boot: the config hand-off lands after boot, and nothing else would ask for it.
    ensure_classifier();
    // a variant saved under another engine must not reach a standard-only engine's host
    if (NO_CHESS960_ENGINES.includes(config.engine) && config.variant !== 'chess') {
        config.variant = 'chess';
        MephistoConfig.set('variant', JSON.stringify('chess'));
    }
    apply_theme();   // Light / Dark / System (set in Appearance)
    watch_system_theme();
    // The markup is English. A table already in memory (preloaded, or from an earlier open) goes on now,
    // before the first worker wait below lets the browser paint: the full pass follows further down.
    if (config.language && config.language !== MephistoI18n.DEFAULT_LANG && config.language === MephistoI18n.lang) {
        MephistoI18n.apply(PANEL_ROOT);
    }
    apply_compact();
    // Keep-alive tone, gated on Background Play: without it moves defer anyway, and Chrome marks audible tabs.
    const on_gesture = () => { user_has_gestured = true; keep_alive(keep_alive_wanted(), true); };
    if (!page_listeners_on) {
        page_listeners_on = true;
        document.addEventListener('pointerdown', on_gesture, true); // gesture: may create
        document.addEventListener('keydown', on_gesture, true);     // ...and so is a hotkey
        document.addEventListener('visibilitychange', () => {
            keep_alive(keep_alive_wanted());
            // request_explorer skips the lookup in a hidden tab: ask on return, or the box stayed on '…'
            if (!document.hidden && PANEL_BOOTED && explorer_wanted) request_explorer(explorer_wanted);
        });
    }
    push_config();
    session_restore();   // today's totals, now that the config store is loaded
    init_quick_settings();
    maybe_autodetect_variant(); // variant game page -> auto-apply the variant (+ Fairy) once

    const boardEl = PANEL_ROOT.getElementById('board');
    // clear any stale theme first: an unknown value left the squares unthemed
    boardEl.classList.remove(...BOARD_THEMES);
    boardEl.classList.add(BOARD_THEMES.includes(config.board) ? config.board : 'brown');
    const [pieceSet, ext] = config.pieces.split('.');
    // In-page, pieces MUST be data: URIs: an extension URL in Resource Timing identifies the extension.
    if (PANEL_ROOT !== document) {
        try {
            const r = await chrome.runtime.sendMessage({getPieces: true, pieceSet, pieceExt: ext});
            if (r?.pieces) PANEL_ASSETS = {pieces: r.pieces};
        } catch (e) { /* fall back to the path below */ }
    }
    board = MephistoBoard('board', {
        root: PANEL_ROOT, // in-page the board element is inside the shadow root, not `document`
        position: 'start',
        pieceMap: PANEL_ASSETS?.pieces || null,               // in-page: inlined data: URIs
        // In-page a relative path resolves against the SITE (same leak), so a piece missing from the map draws nothing.
        pieceTheme: PANEL_ROOT !== document ? '' : `/res/chesspieces/${pieceSet}/{piece}.${ext}`,
        showNotation: config.coordinates,
        onMove: play_on_panel_board, // click or drag a piece to play it and keep analysing
        needsPromotion: panel_move_promotes, // ask which piece before a promoting move
        legalTargets: panel_legal_targets,   // dots on where the picked-up piece may actually go
        onRender: panel_board_rendered,      // material readout + square heatmap, per position
    });

    fen_cache = new LRU(100);

    // Engine init does not block the panel: a cold load takes ~10 s and the offscreen host queues uci meanwhile.
    engine_init_promise = initialize_engine(true);
    engine_init_promise.catch(e => console.warn('Mephisto: engine init failed', e));

    PANEL_MSG_HANDLER = function (response, sender) {
        // inert unless this tab's panel is open
        if (!PANEL_BOOTED) return;
        // ignore other tabs' broadcasts (background messages have no sender.tab)
        if (MY_TAB_ID && sender.tab && sender.tab.id !== MY_TAB_ID) return;
        // the content script could not play a move: say why in the panel, held MOVE_DROPPED_HOLD_MS. A
        // "board moved on" drop re-pushes the new position within 30-500 ms, and its on_new_pos clear
        // hid the line before it could be read while the readout under it jumped down and back up.
        if (response.moveDropped) {
            const why = move_dropped_text(response.moveDropped);
            set_idle_reason(why);
            if (why) idle_hold_until = Math.max(idle_hold_until, Date.now() + MOVE_DROPPED_HOLD_MS);
            return;
        }
        if (response.gameActionFailed) { resign_gave_up(response.reason); return; }
        // the arrows drawn on the site's board changed (see USER ARROWS)
        if (Array.isArray(response.userArrows)) {
            user_arrows = response.userArrows.filter(a => /^[a-h][1-8][a-h][1-8]$/.test(a));
            refresh_user_arrows();
            return;
        }
        // Opponent is streaming: said once in the idle line; what to DO about it is left to the user.
        if (response.streamerNotice) {
            set_idle_reason(i18n('panel.msg.opp_streaming', '{user} is streaming this game right now',
                {user: response.username || '?'}));
            return;
        }
        if (response.fenresponse) { // reply received -> the poll interval may fire the next request
            fen_request_inflight = false;
            sync_puzzle_mode_to_page(response.puzzlePage);
            sync_fourpc_engine_to_page(response.fourPCPage);
            clearTimeout(fen_request_timer);
            if (response.clocks) last_clocks = {...response.clocks, at: Date.now()}; // for Clock Mode budgeting
            // A clock-less page must not keep the last game's clock (it ran down to 0 under it); one clock-less
            // push can be a misread, so drop it only once stale.
            else if (last_clocks && Date.now() - last_clocks.at > 3000) last_clocks = null;
            // Maia-2: the page's rating wins over the box, not stored (see set_maia2_oppo)
            if (config.engine === 'maia2' && response.oppRating > 0) set_maia2_oppo(response.oppRating, false);
            else maia2_oppo_page_gone();
            // the longest clock seen is the base-time proxy Opponent Prep gates on (robust to joining late)
            if (last_clocks?.mine != null) game_max_clock_s = Math.max(game_max_clock_s, last_clocks.mine);
            if (response.opponent) maybe_opponent_prep(response.opponent);
        }
        if (response.fenresponse && response.dom && response.dom !== 'no') {
            // a manually set position owns the panel; the next poll would overwrite it
            if (setup_fen) return;
            // 4PC payload is a FEN4: route it out before the chess.js parse
            if (typeof response.dom === 'string' && response.dom.startsWith('4PC:')) {
                // a resume re-pushes the SAME position, which fourpc_last would dedupe
                if (response.resume && config.autoplay) fourpc_last = '';
                on_new_pos_4pc(response.dom.slice(4));
                return;
            }
            if (board.orientation() !== response.orient) { board.orientation(response.orient); redraw_after_flip(); }
            page_side = (response.mine === 'white' || response.mine === 'black') ? response.mine : null;
            // The parse writes `turn`; every return below that does not adopt the position must restore it.
            const turn_before = turn;
            let parsed;
            try {
                parsed = parse_position_from_response(response.dom);
            } catch (e) {
                turn = turn_before;
                console.warn('Mephisto: skipping unparseable scrape:', e.message);
                return; // transient scrape garbage - the next fallback poll (FEN_POLL_MS) retries
            }
            // Kept local until on_new_pos: stamped early, a return below would leave it for another position's search.
            const push_key = `${response.orient}|${response.dom}`;
            let {fen, startFen, moves} = parsed;
            // An empty FEN is not a position: adopted, it wipes the board and every later scrape dedupes on it.
            if (!fen || !String(fen).trim()) {
                bgTrace('scrape parsed to an empty position -- keeping the last one', {
                    head: String(response.dom || '').slice(0, 60),
                    startFen: startFen || null, moves: moves ? String(moves).slice(0, 40) : null});
                turn = turn_before;
                return;
            }
            cross_check_position(fen); // warns only; never gates the move
            if (!is_legal_position(fen)) {
                // a corrupt/transient scrape (mid-animation, wrong turn guess) can yield an
                // illegal position; feeding one to the wasm engine crashes it (OOB). Skip it.
                console.warn('Mephisto: skipping illegal scraped position:', fen);
                // ...AND SAY WHY, or the panel reports "Game detected" and analyses nothing, for
                // ever. The commonest cause is a VARIANT board while the panel is set to standard
                // chess (Horde starts with 36 white pawns and no white king).
                set_idle_reason(illegal_scrape_reason(fen));
                turn = turn_before;
                return;
            }
            if (response.displayOnly) {
                // mid-move mirror: show only; the full push after the move drives analysis/autoplay
                board.position(fen);
                turn = turn_before;
                return;
            }
            // Manual turn override (header king switch): sticky while the position stays, cleared when
            // the detected side OR the board changes; an illegal flip is refused, a forced side drops the
            // move chain. The board too: a detection wrong before and after a move (a chess.com setup read
            // White, then White again after Black's reply) kept the forced Black through the real move.
            const rawTurn = fen.split(' ')[1], rawBoard = fen.split(' ')[0];
            if (rawTurn !== turn_detected_prev || rawBoard !== turn_detected_board) {
                turn_override = null; turn_detected_prev = rawTurn; turn_detected_board = rawBoard;
            }
            if (turn_override && turn_override !== rawTurn) {
                const flipped = flip_fen_turn(fen);
                if (is_legal_position(flipped)) { fen = flipped; startFen = flipped; moves = ''; turn = turn_override; }
                else turn_override = null;
            }
            update_turn_badge(fen);
            // resume = focus regained with a move held: same position, so skip the dedupe; last_eval.fen stays so a
            // certified premove can fire. The last move was never clicked, so Puzzle Mode may send it again.
            if (response.resume) puzzle_last_sent = {key: null, at: 0};
            if (last_eval.fen !== fen || (response.resume && config.autoplay)) {
                // Clock Mode mirroring: on OUR turn their spend = mark - clock + increment; on THEIRS mark their clock.
                // Only when the position changed: a resume would measure a spend of zero.
                const ourColor = (our_side() === 'white') ? 'w' : 'b';
                if (last_eval.fen === fen) {
                    // same position again: the measured spend stands
                } else if (turn === ourColor) {
                    opp_spend = (opp_clock_mark != null && last_clocks?.theirs != null)
                        ? Math.max(0, opp_clock_mark - last_clocks.theirs + (last_clocks.increment || 0))
                        : null;
                    // unknown increment: the clock can't say what they spent, wall-clock time can
                    if (last_clocks?.increment == null && opp_turn_at) opp_spend = (Date.now() - opp_turn_at) / 1000;
                    opp_turn_at = 0;
                    our_turn_at = Date.now();
                    // THEIR CLOCK IS FROZEN on our turn: mark it here, a scrape on their turn is unreliable
                    if (last_clocks?.theirs != null) opp_clock_mark = last_clocks.theirs;
                } else {
                    opp_turn_at = Date.now();
                    if (opp_clock_mark == null && last_clocks?.theirs != null) opp_clock_mark = last_clocks.theirs;
                }
                // check BEFORE on_new_pos: the tracker belongs to the position we were analysing
                const instant = premove_instant_reply(fen, moves);
                incoming_push_key = push_key;   // promoted to analysed_push_key once on_new_pos accepts it
                on_new_pos(fen, startFen, moves);
                if (instant) {
                    // play a certified reply only if it moves OUR piece and is legal now
                    if (premove_reply_playable(fen, instant)) {
                        console.log('Premove: certified instant reply', instant);
                        instant_reply_fen = fen;
                        request_automove(instant);
                    } else {
                        console.warn('Mephisto: discarding premove reply not playable in this position:', instant);
                    }
                }
            }
        } else if (response.pullConfig) {
            push_config();
        } else if (response.warm) {
            // attach the debugger before the move measures squares (CDP only; python moves the real mouse)
            if (response.backend) return;
            // In-page the sender is empty: the worker falls back to its own sender.tab. docId keys a refusal per page.
            return chrome.runtime.sendMessage({cdpWarm: true, tabId: sender?.tab?.id, docId: sender?.documentId})
                .then(r => { if (r?.error) console.warn('CDP warm failed:', r.error); })
                .catch(() => {});
        } else if (response.click) {
            // click the GAME tab (sender), not the active one; returned so the in-page caller can await the cursor travel
            return dispatch_click_event(response.x, response.y, sender?.tab?.id, response.travelMs, response.sentAt,
                                        response.backend, response.through);
        } else if (response.hover) {
            // THINK DRIFT cursor movement (CDP only); nobody awaits it, the next click stops it
            if (response.backend) return;
            return resolve_click_tab(sender?.tab?.id)
                .then(id => id && chrome.runtime.sendMessage({cdpHover: true, tabId: id, legs: response.legs, rect: response.rect}))
                .catch(() => {});
        } else if (response.drag) {
            // press-carry-release: chess.com's variants board only accepts a capture as a drag
            return dispatch_drag_event(response.x1, response.y1, response.x2, response.y2,
                                       sender?.tab?.id, response.travelMs, response.backend, response.through);
        }
    };
    // Only the toolbar popup needs this listener (in-page, content-script.js calls the handler directly).
    // sendResponse + `return true` for the awaited click Promise: older Chrome ignores a returned Promise.
    if (!IS_CONTENT_SCRIPT) chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        const r = PANEL_MSG_HANDLER(msg, sender);
        if (!r || typeof r.then !== 'function') return;
        r.then(v => sendResponse(v), e => sendResponse({error: String(e?.message || e)}));
        return true;
    });

    // FALLBACK poll only: the content-script pushes positions event-driven (MutationObserver);
    // this slow poll just heals a missed push (e.g. a mutation the observer filter skipped).
    request_fen();
    clearInterval(fen_poll_timer);
    fen_poll_timer = setInterval(function () {
        request_fen();
        sync_bot_row(); // chess.com is an SPA: re-decide the bot row on navigation
        // Chrome can suspend the AudioContext in a hidden tab without a visibilitychange: re-assert (resume-only)
        keep_alive(keep_alive_wanted());
    }, FEN_POLL_MS);

    // Update check: the worker caches 12h; silent unless a newer release exists.
    check_for_update();
    watch_config_changes();
    // a reload (Engine/Variant/Elo) rebuilds this script: bring back a set position
    restore_setup_state();

    PANEL_ROOT.getElementById('analyze').addEventListener('click', () => {
        const variantNameMap = {
            'chess': 'standard',
            'fischerandom': 'chess960',
            'crazyhouse': 'crazyhouse',
            'kingofthehill': 'kingOfTheHill',
            '3check': 'threeCheck',
            'antichess': 'antichess',
            'atomic': 'atomic',
            'horde': 'horde',
            'racingkings': 'racingKings',
        }
        const variant = variantNameMap[config.variant] || 'standard';
        // The whole FEN with spaces as '_' and raw '/', the form lichess parses (not encodeURIComponent).
        const url = `https://lichess.org/analysis/${variant}/${last_eval.fen.replace(/ /g, '_')}`;
        // the background opens it: window.open from a content script is swallowed by the site
        chrome.runtime.sendMessage({openUrl: url});
    });
    PANEL_ROOT.getElementById('copyfen')?.addEventListener('click', () => copy_to_button('copyfen', last_eval.fen));
    PANEL_ROOT.getElementById('qs_copyanalysis')?.addEventListener('click',
        () => copy_to_button('qs_copyanalysis', analysis_text()));
    // Re-analyse the position on screen without re-scraping (an answer gone stale under a setting change).
    PANEL_ROOT.getElementById('qs_reanalyse')?.addEventListener('click', () => {
        const at = setup_fen || last_eval.fen;
        if (!at) return;
        abandon_search();
        const startFen = setup_fen ? at : (last_pos.startFen || at);
        const moves = setup_fen ? '' : (last_pos.moves || '');
        last_eval.fen = '';
        tablebase_data = null;     // ask again rather than re-showing an answer we are re-deriving
        on_new_pos(at, startFen, moves);
    });
    PANEL_ROOT.getElementById('copypgn')?.addEventListener('click', () => copy_to_button('copypgn', current_pgn()));
    PANEL_ROOT.getElementById('qs_review')?.addEventListener('click', review_game);
    PANEL_ROOT.getElementById('config').addEventListener('click', () => {
        chrome.runtime.sendMessage({openOptions: true});
    });
    // Re-detect: an SPA can swap games without a reload; rescan and restart the analysis.
    PANEL_ROOT.getElementById('recheck')?.addEventListener('click', () => {
        // back to the live game: clear the set position directly (clear_setup_fen clicks this button)
        snap_gen++;   // and a screen read still in flight must not re-seed it
        setup_fen = null;
        snap_crop = null;
        snap_follow_stop();
        stash_setup_state();
        panel_line_reset('');   // or a key or strip click later jumps back into the old line
        explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;
        const setupRow = PANEL_ROOT.getElementById('setup-fen-row');
        if (setupRow) setupRow.style.display = 'none';
        last_eval.fen = '';   // treat whatever comes back as a brand-new position
        prev_ply_count = 0;   // treat it as a fresh game...
        opp_spend = opp_clock_mark = last_our_eval = null; opp_turn_at = 0; // ...and clear stale clock/mirror/humanize pacing
        abandon_search(); // the stopped search still flushes a bestmove for the discarded position
        fen_request_inflight = false; // don't let an in-flight poll's 500ms guard swallow the re-query
        push_config();        // resets the content-script's push dedupe + triggers an immediate push
        request_fen();        // and poll right now as well -- fires immediately now the guard is clear
    });
    PANEL_ROOT.getElementById('selftest')?.addEventListener('click', run_self_test);
    PANEL_ROOT.getElementById('setupfen')?.addEventListener('click', toggle_setup_fen);
    PANEL_ROOT.getElementById('snapfen')?.addEventListener('click', () => snap_position());
    // click a move in the panel line to walk back to it; playing from there overwrites the rest
    PANEL_ROOT.getElementById('panel-line')?.addEventListener('click', (e) => {
        const idx = e.target?.dataset?.idx;
        if (idx === undefined) return;
        panel_line_goto(parseInt(idx, 10));
    });
    PANEL_ROOT.getElementById('snap_follow')?.addEventListener('click', snap_follow_toggle);
    // Flip the read position: the board reader assumes White at the bottom.
    PANEL_ROOT.getElementById('setup_fen_flip')?.addEventListener('click', () => {
        const box = PANEL_ROOT.getElementById('setup_fen_input');
        const current = (box?.value || setup_fen || '').trim();
        if (!current) return;
        // The recogniser maps the image's top-left to a8, so both the data and the view turn round.
        setup_view = (setup_view === 'black') ? 'white' : 'black';
        snap_flipped = !snap_flipped;   // and every FOLLOWED read from here on is rotated to match
        if (box) box.value = rotate_fen_180(current);
        apply_setup_fen(true);   // the same board turned round: a follow keeps going
    });
    PANEL_ROOT.getElementById('setup_fen_input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); apply_setup_fen(); }
        if (e.key === 'Escape') { e.preventDefault(); clear_setup_fen(); }
    });
    wire_pick_blur(PANEL_ROOT);

    // tooltips replace Materialize's (which can't run in a shadow root)
    annotate_hotkey_labels(); // show each toggle's shortcut next to it, e.g. "Autoplay (A)"
    init_tooltips(PANEL_ROOT, PANEL_TIP_HOST);
    set_panel_lang(); // English panels never reach apply_language, and in-page they would read as the site's language
    // The locale table is normally in memory by now (preload_language); otherwise it loads after the panel
    // is painted (worker round-trip). Hotkey suffixes are snapshots, so they
    // are redone; a tip reads its text on hover, so the second init_tooltips only binds rows added since.
    // Also when the table in memory is another language (after Restore Defaults).
    const wantLang = config.language || MephistoI18n.DEFAULT_LANG;
    if (wantLang !== MephistoI18n.DEFAULT_LANG || MephistoI18n.lang !== MephistoI18n.DEFAULT_LANG) {
        load_language(wantLang).then(() => {
            apply_language();
            init_tooltips(PANEL_ROOT, PANEL_TIP_HOST);
        });
    }

    // The first push can beat the handler and be dropped with its dedupe key recorded. Now
    // wired, force one clean re-fetch (not while a restored set position holds: scrapes are dropped then).
    if (!setup_fen) last_eval.fen = '';
    fen_request_inflight = false;
    push_config();  // resets the content-script's push dedupe + triggers an immediate push
    request_fen();
    // Not awaited: the probe waits up to 1 s on a host that may not exist.
    refresh_engine_health();
    hide_unavailable_natives();
}

// A native select cuts its shown text hard, with no ellipsis: in the 170px quick-settings column
// "Maia (plays like a rating)" shows as "Maia (plays like a ratin". The title carries the full name.
// The descriptors in brackets are translated and the locale arrives after boot, so apply_language redoes it.
function show_selected_name(sel) {
    sel.title = sel.options[sel.selectedIndex]?.textContent?.trim() || '';
}

// Hide native engines whose messaging host doesn't answer (the selected one stays; its badge flags it).
async function hide_unavailable_natives() {
    const sel = PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return;
    // A cold worker can miss the 1 s probe after an extension reload: retry a failure once.
    const probe = async (eng) => {
        if (await native_host_available(eng)) return true;   // port name == engine value here
        await new Promise(r => setTimeout(r, 1000));
        return native_host_available(eng);
    };
    await Promise.all(NATIVE_ENGINES.map(async (eng) => {
        const opt = [...sel.options].find(o => o.value === eng);
        if (!opt) return;
        const ok = await probe(eng);
        opt.hidden = !ok && eng !== config.engine;
        if (!ok) console.log(`Mephisto: native host for ${eng} did not answer twice -- hiding it`);
    }));
}
// The toolbar popup boots here; in-page, content-script.js calls initPanel(shadowRoot, tabId).
if (!IS_CONTENT_SCRIPT) document.addEventListener('DOMContentLoaded', () => initPanel());

// lightweight hover tooltip for `.tooltipped[data-tooltip]` elements (Materialize replacement)
// One tip per host and one listener pair per element: initPanel calls this again after the locale
// loads, and a second pair drew two stacked tips on every hover in a translated panel. The listeners
// go through the host record, so a tip made again (the old one left the page) serves every row.
const tip_of_host = new WeakMap();   // appendTo -> {tip, show, hide}
const tip_bound = new WeakSet();     // .tooltipped elements already listening
// Keyboard users get the tips too (WCAG 1.4.13): a control focused by a key shows its row's tip, focus
// leaving hides it, and Escape hides a tip without moving the pointer or the focus.
const tip_focus_roots = new WeakSet();   // panel roots already listening for focus
let tip_showing = null;                  // the host record whose tip is up
let tip_esc_wired = false;
// the tip a focused control stands for: its own, else its row's label (a label[for] is a sibling, not a parent)
function tip_anchor(t) {
    return t?.closest?.('.tooltipped') || t?.closest?.('.qs-row')?.querySelector('.tooltipped') || null;
}
function init_tooltips(queryRoot, appendTo) {
    let host = tip_of_host.get(appendTo);
    if (!host) tip_of_host.set(appendTo, host = {});
    // on the page document in the capture phase: a hovered tip leaves focus on the page, and the in-page
    // panel's root is new on every open, so this goes on once per frame. Not preventDefault: the page keeps Esc.
    if (!tip_esc_wired) {
        tip_esc_wired = true;
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') tip_showing?.hide(); }, true);
    }
    if (!host.tip?.isConnected) {
        const tip = document.createElement('div');
        tip.className = 'mephisto-tip';
        // wraps and reads left to right: in the toolbar popup the tip sits on <body>, which is nowrap and centred,
        // and a long tip ran off its box as one line
        tip.style.cssText = 'position:fixed;z-index:2147483647;max-width:240px;padding:6px 9px;white-space:normal;text-align:left;'
            + 'background:#323232;color:#fff;font:12px/1.4 Roboto,Arial,sans-serif;border-radius:4px;'
            + 'pointer-events:none;opacity:0;transition:opacity .12s;display:none;box-shadow:0 2px 8px rgba(0,0,0,.4);'
        // in the toolbar popup the tip sits in <body>, whose nowrap/centre would make it one clipped line
        + 'white-space:normal;text-align:left';
        appendTo.appendChild(tip);
        let hideTimer = null;
        host.tip = tip;
        // reads data-tooltip on every hover, so a language change needs no re-bind
        host.show = (el) => {
            const text = el.getAttribute('data-tooltip');
            if (!text) return;
            clearTimeout(hideTimer);
            tip.textContent = text;
            tip.style.display = 'block';
        // The toolbar popup zooms the page to 0.7. The rect and innerWidth/Height below are on-screen px,
        // but a zoomed tip scales its left/top a second time (it landed at 0.7x, over its own label) and
        // drew its 12px text at 8.4px. Undoing the inherited zoom on the tip makes its px the screen's.
        // Read after display:block: an element that is not rendered reports a zoom of 1.
        tip.style.zoom = '';
        const z = tip.currentCSSZoom || 1;
        if (z !== 1) tip.style.zoom = String(1 / z);
            const r = el.getBoundingClientRect();
            // below by default, nudged left to stay on screen
            const left = Math.min(Math.max(4, r.left), (window.innerWidth || 1200) - 250);
            tip.style.left = left + 'px';
            // flipped above when it would run off the bottom (45 of 91 tips were cut in a 560px window)
            const h = tip.offsetHeight, vh = window.innerHeight || 800;
            const below = r.bottom + 6;
            tip.style.top = ((below + h > vh - 4 && r.top - 6 - h >= 4) ? r.top - 6 - h : Math.max(4, Math.min(below, vh - 4 - h))) + 'px';
            tip_showing = host;
            requestAnimationFrame(() => { tip.style.opacity = '1'; });
        };
        host.hide = () => { tip.style.opacity = '0'; hideTimer = setTimeout(() => { tip.style.display = 'none'; }, 150); };
    }
    // Only focus that a key moved: a mouse click focuses a button or select too, and its tip is the hover's.
    // pick_by_pointer is kept by wire_pick_blur, which initPanel runs first on the same root.
    if (!tip_focus_roots.has(queryRoot)) {
        tip_focus_roots.add(queryRoot);
        queryRoot.addEventListener('focusin', (e) => {
            const el = tip_anchor(e.target);
            if (el && !pick_by_pointer) host.show(el);
        });
        // a hovered row keeps its tip; the next focusin, if any, moves it
        queryRoot.addEventListener('focusout', (e) => { if (!tip_anchor(e.target)?.matches?.(':hover')) host.hide(); });
    }
    queryRoot.querySelectorAll('.tooltipped').forEach(el => {
        if (tip_bound.has(el)) return;
        tip_bound.add(el);
        el.addEventListener('mouseenter', () => host.show(el));
        el.addEventListener('mouseleave', () => host.hide());
    });
}

// Step a number input by its own `step`, clamped to its min/max; `change` makes it save like a typed value.
function step_number_input(input, dir) {
    const step = Number(input.step) || 1;
    const min = (input.min === '' || input.min == null) ? -Infinity : Number(input.min);
    const max = (input.max === '' || input.max == null) ? Infinity : Number(input.max);
    const now = Number(input.value);
    const next = (Number.isFinite(now) ? now : 0) + step * dir;
    input.value = String(Math.min(max, Math.max(min, next)));
    input.dispatchEvent(new Event('change', {bubbles: true}));
    return input.value;
}

// A range, and a closed select on Windows/Linux, fires 'change' on every arrow key. The Elo, Engine and
// Variant changes rebuild the panel, which takes the focus away: the next arrow went to the site (lichess
// steps its move list), and each Engine step cold-loaded another engine. A pointer pick, Enter/Space or a
// change made in code applies at once; arrow or type-ahead steps apply once the keys rest
// SETTLE_KEY_MS, or when the control loses focus.
const SETTLE_KEY_MS = 1000;
function on_settled_change(el, apply) {
    let stepping = false, timer = null;
    const run = () => { clearTimeout(timer); timer = null; stepping = false; apply(); };
    el.addEventListener('pointerdown', () => { stepping = false; });
    el.addEventListener('keydown', (e) => {
        stepping = !['Enter', ' ', 'Tab', 'Escape'].includes(e.key);
        if (!stepping && timer) run();
    });
    el.addEventListener('change', () => {
        if (!stepping) return run();
        clearTimeout(timer);
        timer = setTimeout(run, SETTLE_KEY_MS);
    });
    el.addEventListener('blur', () => { if (timer) run(); else stepping = false; });
}

function init_quick_settings() {
    const save = (key, value) => MephistoConfig.set(key, JSON.stringify(value));
    // re-analyse under a changed setting; a held position gets no page scrape, so search it again here
    const reanalyse = () => { abandon_search(); if (setup_fen) search_same_position(); else last_eval.fen = ''; };
    // Tab strip: pure show/hide; every control is bound by id. The open tab is kept in config key panel_tab,
    // like the fold below: an Elo, Variant or Maia-opponent change rebuilds the panel from the markup, which
    // opened on Play, away from the Engine control just used. The ARIA tabs pattern: only the selected
    // tab is a Tab stop and the arrow keys (Home/End) move between tabs, so Tab goes on into the panel.
    const tabs = [...PANEL_ROOT.querySelectorAll('.qs-tab')];
    const show_tab = (tab) => {
        for (const t of tabs) {
            const on = t === tab;
            t.setAttribute('aria-selected', String(on));
            t.tabIndex = on ? 0 : -1;
            PANEL_ROOT.getElementById(t.dataset.panel)?.classList.toggle('qs-on', on);
        }
    };
    let saved_tab = null;
    try { saved_tab = JSON.parse(MephistoConfig.get('panel_tab') ?? 'null'); } catch (e) { /* the markup's Play */ }
    const start_tab = tabs.find(t => t.dataset.panel === saved_tab);
    if (start_tab) show_tab(start_tab);
    for (const tab of tabs) {
        tab.addEventListener('click', () => {
            show_tab(tab);
            save('panel_tab', tab.dataset.panel);
        });
        tab.addEventListener('keydown', (e) => {
            const i = tabs.indexOf(tab), n = tabs.length;
            const to = {ArrowLeft: (i - 1 + n) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1}[e.key];
            if (to == null) return;
            e.preventDefault();
            e.stopPropagation();   // the arrows can be the walk-the-line hotkeys: the tab strip has them here
            tabs[to].focus();
            tabs[to].click();
        });
    }
    // MORE folds the set-once rows; one state in config key panel_more (localStorage would be the SITE's in-page).
    const more_btns = [...PANEL_ROOT.querySelectorAll('.qs-more-btn')];
    const show_more = (open) => {
        for (const b of more_btns) {
            b.setAttribute('aria-expanded', String(open));
            const body = PANEL_ROOT.getElementById(b.getAttribute('aria-controls'));
            if (body) body.hidden = !open;
        }
    };
    let more_open = false;
    try { more_open = JSON.parse(MephistoConfig.get('panel_more') ?? 'false') === true; } catch (e) { /* closed is the default */ }
    show_more(more_open);
    for (const b of more_btns) {
        b.addEventListener('click', () => {
            more_open = b.getAttribute('aria-expanded') !== 'true';
            show_more(more_open);
            save('panel_more', more_open);
        });
    }
    // Threads is a count of real cores: cap the stepper at this machine's (the markup's 24 is the engine cap).
    const threadsInput = PANEL_ROOT.getElementById('qs_threads');
    if (threadsInput) {
        threadsInput.max = String(Math.max(1, Math.min(24, navigator.hardwareConcurrency || 8)));
    }
    // -/+ steppers: the button names its input and its direction; the amount comes from the input.
    for (const btn of PANEL_ROOT.querySelectorAll('.qs-step')) {
        btn.addEventListener('click', () => {
            const input = PANEL_ROOT.getElementById(btn.dataset.for);
            if (input) step_number_input(input, Number(btn.dataset.d));
        });
    }
    // toggles apply live
    for (const [id, key] of [['qs_autoplay', 'autoplay'], ['qs_premove', 'premove'],
                             ['qs_puzzle', 'puzzle_mode'], ['qs_help', 'help_mode'],
                             ['qs_evalbar', 'eval_bar'], ['qs_evalhist', 'eval_history'],
                             ['qs_livestats', 'live_stats'],
                             ['qs_tablebase', 'tablebase'],
                             ['qs_humanize', 'humanize'],
                             ['qs_clock', 'clock_mode'], ['qs_mirror', 'mirror_mode'],
                             ['qs_manual', 'manual_mode'],
                             ['qs_explorer', 'explorer'], ['qs_book', 'book_play']]) {
        const elem = PANEL_ROOT.getElementById(id);
        if (!elem) continue; // stale cached popup.html mid-update; don't let one missing control kill the popup
        elem.checked = config[key];
        elem.addEventListener('change', () => {
            config[key] = elem.checked;
            save(key, elem.checked);
            // one move owner (move_owners_off): switch the others off before the code below reads them
            for (const o of move_owners_off(key, elem.checked, config)) {
                config[o] = false;
                save(o, false);
                const box = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[o] || '');
                if (box) box.checked = false;
                if (o === 'help_mode') request_clear_hint();
            }
            keep_alive(keep_alive_wanted(), true); // a user gesture: may (re)start the tone
            if (key === 'help_mode' && !elem.checked) request_clear_hint();
            if (key === 'help_mode' || key === 'manual_mode' || key === 'autoplay') mark_autoplay_overridden();
            // 4PC skips an unchanged position (fourpc_last): toggles that change its outcome must invalidate it
            if (key === 'autoplay' || key === 'help_mode' || key === 'manual_mode') fourpc_last = '';
            // one overlay message carries the bar, graph and strip: redraw it from the last reading
            if (key === 'eval_bar' || key === 'eval_history' || key === 'live_stats') redraw_eval_overlay();
            // Puzzle Mode stops the lookups: the last answer kept the box on '…' for good
            if (key === 'puzzle_mode') { explorer_data = null; explorer_error = null; explorer_error_kind = null; }
            if (key === 'explorer' || key === 'book_play' || key === 'puzzle_mode') {
                // look this position up now; the out-of-book latch is per game, so clear it too
                explorer_out_of_book = false; explorer_empty_streak = 0;
                render_explorer();
                if (last_eval.fen) request_explorer(last_eval.fen);
                own_book = null;   // re-ask under the new setting; absence re-latches by itself
                if (last_eval.fen) request_own_book(last_eval.fen);
            }
            if (key === 'tablebase') {
                tablebase_data = null; // a stale answer must not survive a toggle
                if (last_eval.fen) request_tablebase(last_eval.fen);
                update_tb_show_row();
            }
            if (key === 'humanize') {
                // humanize needs MultiPV headroom: re-apply the line count and search again
                search_again_at_new_width();
            }
            if (['help_mode', 'autoplay', 'clock_mode', 'mirror_mode', 'manual_mode'].includes(key)) {
                // Autoplay ON during an already-running `go infinite` on our turn: `stop` and keep its (deeper)
                // bestmove instead of discarding it. WASM only (a native analyse is time-bounded), our turn
                // only, and only when no other mode forces the infinite search.
                const our = (our_side() === 'white') ? 'w' : 'b';
                const harvest = key === 'autoplay' && elem.checked && search_active && !is_remote()
                    && !config.help_mode && !config.manual_mode
                    && last_eval.fen && last_eval.fen.split(' ')[1] === our;
                if (harvest) {
                    // not abandon_search() (the discard path); last_eval.fen stays so the push doesn't re-analyse
                    send_engine_uci('stop');
                    push_config();
                    return;
                }
                // the go mode / budget depends on these
                reanalyse();
            }
            push_config();
        });
    }
    // Header turn switch (king glyph): shows the analysed side to move, flips it like the on-board badge.
    const turnSwitchEl = PANEL_ROOT.getElementById('qs_turn_switch');
    if (turnSwitchEl) {
        const flip = () => self.MephistoPanel.flipTurn();
        turnSwitchEl.addEventListener('click', flip);
        turnSwitchEl.addEventListener('keydown', (e) => { // role=button: space/enter toggles
            if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flip(); }
        });
    }
    const moveEl = PANEL_ROOT.getElementById('qs_move');
    if (moveEl) {
        moveEl.value = config.move_time;
        moveEl.addEventListener('change', () => {
            config.move_time = Math.max(0, parseInt(moveEl.value) || 0);
            save('move_time', config.move_time);
            push_config();
        });
    }
    // One stepper, two settings: the mode picks compute_time or compute_depth; the other keeps its value.
    const searchModeEl = PANEL_ROOT.getElementById('qs_search_mode');
    const searchBoxEl = PANEL_ROOT.getElementById('qs_search');
    if (searchBoxEl) {
        apply_search_mode_ui();
        searchBoxEl.addEventListener('change', () => {
            const b = SEARCH_BOUNDS[config.search_mode];
            const value = Math.min(b.max, Math.max(b.min, parseInt(searchBoxEl.value) || b.min));
            searchBoxEl.value = value;          // show the clamp rather than silently disagreeing
            config[b.key] = value;
            save(b.key, value);
            push_config();
        });
    }
    if (searchModeEl) {
        searchModeEl.addEventListener('change', () => {
            config.search_mode = (searchModeEl.value === 'depth') ? 'depth' : 'time';
            save('search_mode', config.search_mode);
            apply_search_mode_ui();
            push_config();
        });
    }
    // Live settings (a rebuild would discard a captured position). Threads/Hash are queued for the next
    // `go` (flush_engine_options); line count applies at once.
    for (const [id, key, parse] of [
        ['qs_threads', 'threads', v => parseInt(v) || MephistoConfig.defaultThreads()],
        ['qs_memory', 'memory', v => parseInt(v) || 512],
        ['qs_lines', 'multiple_lines', v => parseInt(v) || 1],
    ]) {
        const elem = PANEL_ROOT.getElementById(id);
        if (!elem) continue;
        elem.value = config[key];
        elem.addEventListener('change', () => {
            const value = parse(elem.value);
            config[key] = value;
            save(key, value);
            if (key === 'threads') queue_engine_option('Threads', value);
            if (key === 'memory') queue_engine_option('Hash', value); // flush_engine_options clamps for WASM
            if (key === 'multiple_lines') search_again_at_new_width();
            if (is_remote() && (key === 'threads' || key === 'memory')) {
                // a native host stops the search to apply them; on_remote_result re-searches (ENG-4)
                request_remote_configure({Threads: config.threads, Hash: config.memory}).catch(() => {});
            }
                // queued options go out at the next `go`, and `go infinite` has none: restart on the same position
            if (!is_remote() && (key === 'threads' || key === 'memory')) {
                abandon_search();
                search_same_position();
            }
            push_config();
        });
    }
    // engine settings that genuinely need a full re-init; reload the panel, it re-reads storage
    for (const [id, key, parse] of [
        ['qs_engine', 'engine', v => v],
        ['qs_variant', 'variant', v => v],
    ]) {
        const elem = PANEL_ROOT.getElementById(id);
        if (!elem) continue;
        elem.value = config[key];
        if (key === 'engine') show_selected_name(elem);
        on_settled_change(elem, () => {
            if (key === 'engine') show_selected_name(elem);
            // a hand-picked variant also moves to a Fairy engine when needed, as Detect does
            if (key === 'variant') return apply_detected_variant(parse(elem.value));
            // only Fairy plays fairy variants; mainline Stockfish keeps Chess960 (UCI_Chess960), standard-only engines drop it
            if (key === 'engine') {
                const eng = parse(elem.value);
                // ...and so are Maia-2 and Elite Leela (NO_CHESS960_ENGINES): left out here, Chess960 stayed
                // selected under them with the Variant row hidden and no way to change it
                if (eng === 'maia' || eng === 'maia3' || NO_CHESS960_ENGINES.includes(eng)) save('variant', 'chess');
                else if (!FAIRY_ENGINES.includes(eng) && !['chess', 'fischerandom'].includes(config.variant)) save('variant', 'chess');
            }
            // Picking Tetrarch by hand remembers the engine it replaced, so leaving 4PC goes back to it
            // (not the fallback). Kept across the reload in-page, in storage for the toolbar popup.
            if (key === 'engine') fourpc_follow_load();
            if (key === 'engine' && FOURPC_ENGINES.includes(parse(elem.value))
                    && !FOURPC_ENGINES.includes(config.engine) && !fourpc_prev_engine) {
                fourpc_prev_engine = config.engine;
                fourpc_follow_save();
            }
            if (key === 'engine') stop_current_engine(); // free the old process first
            save(key, parse(elem.value));
            if (key === 'engine') {
                // stockfish.online only takes a depth; the rule lives in the config layer, shared with options
                config.search_mode = MephistoConfig.applyEngineBudgetRule(parse(elem.value));
                apply_search_mode_ui();
            }
            panel_reload();
        });
    }
    // One Maia entry, one rating: "Play like" is Maia-3's live rating; "Use opponent's rating" switches to
    // Maia-2 (a reload). Neither uses UCI_Elo; both are standard chess only.
    const isMaia = config.engine === 'maia';
    const isMaiaEntry = config.engine === 'maia3' || config.engine === 'maia2';
    const maia3Row = PANEL_ROOT.getElementById('qs_maia3_row');
    if (maia3Row) {
        maia3Row.style.display = isMaiaEntry ? '' : 'none';
        const sl = PANEL_ROOT.getElementById('qs_maia3_elo');
        const lbl = PANEL_ROOT.getElementById('qs_maia3_val');
        if (sl && lbl) {
            sl.value = String(config.maia3_elo);
            lbl.textContent = config.maia3_elo;
            sl.addEventListener('input', () => { lbl.textContent = sl.value; });
            sl.addEventListener('change', () => {
                const v = parseInt(sl.value) || 1500;
                config.maia3_elo = v;
                config.maia2_self_elo = v;
                save('maia3_elo', v);
                send_engine_uci(`setoption name SelfElo value ${v}`);
                // Maia-3 plays both sides at this rating; Maia-2's opponent has its own
                if (config.engine !== 'maia2') send_engine_uci(`setoption name OppoElo value ${v}`);
                search_maia2_elos_set = null;   // the next search re-sends Maia-2's pair (MAIA-1)
                reanalyse();
                push_config();
            });
        }
    }
    // "Opponent's rating": Same as mine is Maia-3, Theirs switches to Maia-2 (a reload)
    const maiaOppRow = PANEL_ROOT.getElementById('qs_maia_opp_row');
    const maiaOpp = PANEL_ROOT.getElementById('qs_maia_opp');
    if (maiaOppRow) maiaOppRow.style.display = isMaiaEntry ? '' : 'none';
    if (maiaOpp) {
        for (const b of maiaOpp.querySelectorAll('button[data-v]')) {
            b.setAttribute('aria-pressed', String((b.dataset.v === '1') === (config.engine === 'maia2')));
            b.addEventListener('click', () => {
                const want = b.dataset.v === '1' ? 'maia2' : 'maia3';
                if (want === config.engine) return;
                stop_current_engine();   // free the old net before the other loads
                save('engine', want);
                panel_reload();
            });
        }
    }
    // Maia-2's opponent: the page's rating when scraped, else this box
    const maia2Oppo = PANEL_ROOT.getElementById('qs_maia2_oppo_row');
    if (maia2Oppo) {
        maia2Oppo.style.display = (config.engine === 'maia2') ? '' : 'none';
        const box = PANEL_ROOT.getElementById('qs_maia2_oppo');
        if (box) {
            box.value = String(config.maia2_oppo_elo);
            box.addEventListener('change', () => set_maia2_oppo(parseInt(box.value) || 1500));
        }
        show_maia2_oppo_source();
    }
    // Panel opacity and docking: per SITE, kept in the content script's per-site geometry record.
    const opRow = PANEL_ROOT.getElementById('qs_opacity_row');
    const dockRow = PANEL_ROOT.getElementById('qs_dock_row');
    if (opRow && dockRow) {
        // only the in-page panel has a wrapper to fade or dock
        const style = IS_CONTENT_SCRIPT ? read_panel_style() : null;
        opRow.style.display = dockRow.style.display = style ? '' : 'none';
        const op = PANEL_ROOT.getElementById('qs_opacity');
        const dk = PANEL_ROOT.getElementById('qs_dock');
        if (style && op && dk) {
            wire_opacity_slider(op, PANEL_ROOT.getElementById('qs_opacity_val'), style.opacity);
            dk.value = style.dock || 'free';
            dk.addEventListener('change', () => send_panel_style({dock: dk.value}));
        }
    }
    // Who owns the board when engine and tablebase both answer: display only, nothing re-searched.
    const tbSel = PANEL_ROOT.getElementById('qs_tb_show');
    if (tbSel) {
        tbSel.value = tb_show();
        update_tb_show_row();
        tbSel.addEventListener('change', () => {
            const v = TB_SHOW_MODES.includes(tbSel.value) ? tbSel.value : 'both';
            config.tablebase_show = v;
            save('tablebase_show', v);
            draw_moves();
            update_evaluation(last_eval_string);
            push_config();
        });
    }
    // Playstyle sits in the panel because it decides the move played; no reload needed.
    const styleSel = PANEL_ROOT.getElementById('qs_playstyle');
    if (styleSel) {
        styleSel.value = config.playstyle || 'balanced';
        update_playstyle_row();
        styleSel.addEventListener('change', () => {
            const v = PLAYSTYLE_STYLES.includes(styleSel.value) ? styleSel.value : 'balanced';
            const width = effective_multipv();
            config.playstyle = v;
            save('playstyle', v);
            push_config();
            // balanced <-> a style moves the search between one line and two
            if (effective_multipv() !== width) search_again_at_new_width();
        });
    }
    // The Elo cap works on every real chess engine; NO_ELO_ENGINES lack the UCI option.
    const eloRow = PANEL_ROOT.getElementById('qs_elo_row');
    if (eloRow) eloRow.style.display = (isMaia || isMaiaEntry || NO_ELO_ENGINES.includes(config.engine)) ? 'none' : '';
    // Variant: full list for Fairy, Standard + Chess960 for UCI_Chess960 engines, hidden for standard-only ones.
    const variantRow = PANEL_ROOT.getElementById('qs_variant_row');
    if (variantRow) {
        // Tetrarch too: its 4PC Mode row takes this row's place
        if (isMaia || NO_CHESS960_ENGINES.includes(config.engine) || FOURPC_ENGINES.includes(config.engine)) {
            variantRow.style.display = 'none';
        } else {
            const fairy = FAIRY_ENGINES.includes(config.engine);
            variantRow.style.display = '';
            PANEL_ROOT.querySelectorAll('#qs_variant option').forEach(o => {
                o.hidden = !fairy && !['chess', 'fischerandom'].includes(o.value);
            });
        }
    }
    // 4PC mode override in the Variant row's place: pushed per search, so re-analyse (clear fourpc_last), no re-init.
    const modeRow = PANEL_ROOT.getElementById('qs_fourpc_mode_row');
    if (modeRow) modeRow.style.display = FOURPC_ENGINES.includes(config.engine) ? '' : 'none';
    const modeSel = PANEL_ROOT.getElementById('qs_fourpc_mode');
    if (modeSel) {
        modeSel.value = config.fourpc_mode || 'auto';
        modeSel.addEventListener('change', () => {
            config.fourpc_mode = modeSel.value;
            save('fourpc_mode', modeSel.value);
            fourpc_last = '';
            push_config();
        });
    }
    // Bot game row: only on chess.com's Play Computer page, re-decided by sync_bot_row() on the poll (SPA).
    const botSel = PANEL_ROOT.getElementById('qs_bot_game');
    if (botSel) botSel.addEventListener('change', () => {
        config.bot_trick_game = botSel.value;
        MephistoConfig.set('bot_trick_game', JSON.stringify(botSel.value));
        bot_select_title(botSel);
    });
    PANEL_ROOT.getElementById('qs_bot_play')?.addEventListener('click', () => run_bot_trick('mate'));
    PANEL_ROOT.getElementById('qs_bot_draw')?.addEventListener('click', () => run_bot_trick('draw'));
    const detectBtn = PANEL_ROOT.getElementById('qs_variant_detect');
    if (detectBtn) {
        detectBtn.addEventListener('click', () => detect_variant_clicked(detectBtn));
    }
    // Elo slider: index-mapped onto the engine's UCI_Elo stops (0 = Off); a change reloads to re-init.
    const eloSlider = PANEL_ROOT.getElementById('qs_elo');
    if (eloSlider && PANEL_ROOT.getElementById('qs_elo_val')) {
        sync_elo_slider();
        eloSlider.addEventListener('input', paint_elo_slider);
        // saved on every step (it only takes effect at the reload); the reload waits for the keys to settle
        eloSlider.addEventListener('change', () => save('elo', elo_stops(config.engine)[+eloSlider.value]));
        on_settled_change(eloSlider, panel_reload);
    }
    // Memory is the last value slider: its label follows the drag (Threads/Lines steppers show it in the field)
    const memSlider = PANEL_ROOT.getElementById('qs_memory');
    if (memSlider) {
        paint_memory_label();
        memSlider.addEventListener('input', paint_memory_label);
    }
    // Runs last, after the Elo and Maia sliders got their real ranges.
    for (const r of PANEL_ROOT.querySelectorAll('input[type=range]')) {
        paint_range(r);
        r.addEventListener('input', () => paint_range(r));
    }
}

// The WASM engine lives in the offscreen document (cross-origin isolated); `offscreen_engine` is the
// `.uci(line)` proxy, and output comes back over chrome.runtime.
let ENGINE_CLIENT = (MY_TAB_ID != null) ? String(MY_TAB_ID) : 'toolbar'; // one engine per panel
const WASM_ENGINES = ['stockfish-19-nnue', 'stockfish-19-small-nnue', 'stockfish-18-nnue',
                      'fairy-stockfish-14-nnue', 'stockfish-11-hce', 'maia', 'maia2', 'maia3', 'elite-leela'];
const offscreen_engine = {
    uci: (line) => { try { chrome.runtime.sendMessage({toOffscreen: true, clientId: ENGINE_CLIENT, cmd: 'uci', line}); } catch (e) { /* SW/offscreen gone */ } },
};
// engine output -> handlers, filtered to THIS panel's engine
chrome.runtime.onMessage.addListener((msg) => {
    if (!PANEL_BOOTED || !msg || !msg.fromOffscreen) return;
    if (msg.kind === 'vision') return;   // a screen read's model download, shown by snap_position
    // a failed :m2 load never answers its queued gos: start over with a fresh client
    if (msg.clientId === maia2_client()) { if (msg.kind === 'line') maia2_on_line(msg.line); else if (msg.kind === 'error') maia2_dispose(); return; }
    if (msg.clientId === bench_client()) { bench_sink?.(msg); return; }   // engine-recommendation bench
    if (msg.clientId !== ENGINE_CLIENT) return;
    // A stop charged during a load is still paid once the net is in, after `readyok`: the load, its
    // 'ready' and `readyok` restart the flush clock so STOP_FLUSH_MS doesn't write the debt off early.
    if (pending_stops > 0 && ((engine_loading_since && Date.now() - engine_loading_since < ENGINE_LOAD_GRACE_MS)
                              || (msg.kind === 'line' && msg.line === 'readyok'))) stop_charged_at = Date.now();
    if (msg.kind === 'ready') { engine_loading_since = 0; last_info_at = Date.now(); return; }
    if (msg.kind === 'line') on_engine_response(msg.line);
    else if (msg.kind === 'error') on_engine_error(msg.error);
});
// Maia second inference: Maia's line is only a PREDICTION of the opponent's move, so the same net is asked,
// on an isolated :m2 client (never touching last_eval or the tracker), what we'd answer; that becomes
// line.reply. Safety is unchanged: maybe_premove_forced_reply still requires premove_is_safe.
let maia2 = null; // {level, doneFen, pending: {fen, line, timer}} -- lazily created per panel

// Renew this panel's lease on the offscreen engine while the panel is open: the host can't see a vanished
// panel, and with Autoplay's short searches it would drop the engine after five quiet minutes otherwise.
setInterval(() => {
    if (!PANEL_BOOTED) return;
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: ENGINE_CLIENT, cmd: 'ping'}); }
    catch (e) { /* SW/offscreen gone: let the lease expire */ }
}, 15000);

function maia2_client() { return ENGINE_CLIENT + ':m2'; }

function maia2_dispose() {
    if (maia2?.pending) clearTimeout(maia2.pending.timer);
    maia2 = null;
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: maia2_client(), cmd: 'dispose'}); } catch (e) { /* gone */ }
}

// Fire the second inference for a reply-less Maia line, at most once per position (from the parser).
function maia2_kick(line) {
    // one-pass nets only: a searching engine's line already has the reply (inverted, this killed Maia premoves)
    if (!is_one_pass()) return;
    if (!config.premove || !config.autoplay || premove_tracker.premoved) return;
    if (config.help_mode || config.puzzle_mode || config.simon_says_mode) return;
    if (config.variant && config.variant !== 'chess') return;
    const fen = premove_tracker.fen;
    if (!fen || !line || !line.pred || line.reply) return;
    // What the :m2 client is rebuilt for; Maia-2's strength is its two ratings, not a band.
    const level = (config.engine === 'maia3') ? config.maia3_elo
        : (config.engine === 'maia2') ? `${config.maia2_self_elo}/${config.maia2_oppo_elo}` : config.maia_level;
    if (maia2 && maia2.level !== level) maia2_dispose(); // band switched -> the old client runs a stale net
    if (maia2 && maia2.doneFen === fen) return;          // one inference per position
    let fen2;
    try {
        const c = new Chess(config.variant, fen);
        c.move({from: line.pred.slice(0, 2), to: line.pred.slice(2, 4), promotion: line.pred[4]});
        fen2 = c.fen();
    } catch (e) { return; } // prediction not legal by chess.js -> nothing to ask
    if (!maia2) {
        maia2 = {level};
        // no ensureOffscreen: the MAIN engine is Maia right now, so the document exists
        try { chrome.runtime.sendMessage({toOffscreen: true, clientId: maia2_client(), cmd: 'init',
                                          engine: config.engine, variant: config.variant, maiaLevel: level,
                                          elos: [config.maia2_self_elo, config.maia2_oppo_elo]}); } catch (e) { maia2 = null; return; }
    }
    if (maia2.pending) clearTimeout(maia2.pending.timer);
    maia2.doneFen = fen;
    // The timer only frees the slot (the fen check decides staleness); 12 s covers the :m2 net load, 5 s lost the
    // first premove. Numbered: answers come back in order but carry no position.
    maia2.sent = (maia2.sent || 0) + 1;
    maia2.pending = {fen, line, seq: maia2.sent, timer: setTimeout(() => { if (maia2) maia2.pending = null; }, 12000)};
    try {
        chrome.runtime.sendMessage({toOffscreen: true, clientId: maia2_client(), cmd: 'uci', line: `position fen ${fen2}`});
        chrome.runtime.sendMessage({toOffscreen: true, clientId: maia2_client(), cmd: 'uci', line: 'go'});
    } catch (e) { maia2.pending = null; maia2.sent--; }
}

function maia2_on_line(text) {
    if (!maia2 || !/^bestmove /.test(text || '')) return;   // the second client's info lines are noise here
    maia2.answered = (maia2.answered || 0) + 1;              // counted even late: it pairs answers to kicks
    const p = maia2.pending;
    if (!p || maia2.answered !== p.seq) return;              // timed out, or the answer to an older kick
    clearTimeout(p.timer);
    maia2.pending = null;
    const m = /^bestmove ([a-h][1-8][a-h][1-8][qrbn]?)$/.exec(text);
    if (!m) return;
    if (premove_tracker.fen !== p.fen || premove_tracker.premoved) return;
    p.line.reply = m[1];
    p.line.maia2 = true;                  // premove_certified's acceptance path
    p.line.pvFull = [p.line.pred, m[1]];
    maybe_premove_forced_reply(p.line);
}


// Create/replace this panel's offscreen engine and load its net; the setoption lines that follow are queued in order.
async function ensure_offscreen_engine(engineName) {
    try { await chrome.runtime.sendMessage({ensureOffscreen: true}); } catch (e) { /* SW spinning up */ }
    // not awaited: the host queues uci sent while it loads, so a slow load doesn't stall the panel
    engine_loading_since = Date.now();
    chrome.runtime.sendMessage({toOffscreen: true, clientId: ENGINE_CLIENT, cmd: 'init',
                                engine: engineName, variant: config.variant,
                                maiaLevel: engineName === 'maia3' ? config.maia3_elo : config.maia_level,
                                elos: [config.maia2_self_elo, config.maia2_oppo_elo]});
}

let wasm_engine_loading = false;   // initialize_engine is awaiting the WASM engine's load
let wasm_search_held = false;      // on_new_pos skipped a search meanwhile; initialize_engine drives it

async function initialize_engine(reuseWarm = false) {
    pending_stops = 0; // a crashed/replaced engine never flushes what it owed; don't eat the new engine's first result
    one_pass_owed = 0;
    // options queued for the previous engine are not this one's (a native-time Hash could reach a WASM heap)
    pending_engine_options = {};
    search_active = false;
    // Unchanged fingerprint: a reopen skips setup entirely (no net reload, no Hash realloc, no `ucinewgame`
    // that would clear a multi-GB hash), so the first fen is searched at once on a warm hash.
    const fp = [config.engine, config.variant, config.memory, config.threads,
                effective_multipv(), config.elo, !!config.premove, config.maia_level,
                config.rodent_personality].join('|');
    if (reuseWarm && engine_ready && fp === last_init_fp) {
        if (WASM_ENGINES.includes(config.engine)) engine = offscreen_engine;
        console.log('Engine warm - reused as-is (no reconfigure)');
        update_engine_id();   // a reopened in-page panel is fresh markup ("-"), and no net line comes again
        return;
    }
    // The net stays loaded only when its identity (engine + variant + Maia band) is unchanged.
    const warm = reuseWarm && engine_ready && config.engine === last_init_engine
        && config.variant === last_init_variant && config.maia_level === last_init_maia;
    if (WASM_ENGINES.includes(config.engine)) {
        engine = offscreen_engine;
        if (!warm) {   // else keep the already-loaded engine
            wasm_engine_loading = true;
            try { await ensure_offscreen_engine(config.engine); }
            catch (e) { wasm_search_held = false; throw e; }
            finally { wasm_engine_loading = false; }
        }
    }

    if (is_remote()) {
        request_remote_configure(remote_engine_options()).then(note_remote_elo).catch(on_remote_error);
        remote_multipv_set = effective_multipv(); // baseline just configured; don't re-push it
    } else {
        // Stop before the preamble: boot doesn't await init, so a `go infinite` can sit ahead of these lines
        // in the host's ordered queue, and `ucinewgame`/setoption under it wedged the command thread FOREVER
        // (measured: zero readyok all session). The flushed bestmove is charged by abandon_search.
        const search_was_live = search_active;
        abandon_search();
        // the WASM heap is capped: clamp Hash to 512 MB (native engines get the full value)
        send_engine_uci(`setoption name Hash value ${Math.min(config.memory, 512)}`);
        send_engine_uci(`setoption name Threads value ${config.threads}`);
        search_threads_set = config.threads; // baseline; on_new_pos re-pushes only when the per-turn target differs
        remote_multipv_set = null;           // WASM path: no host to have configured
        send_engine_uci(`setoption name MultiPV value ${effective_multipv()}`);
        search_multipv_set = effective_multipv();   // baseline for the same reason as Threads
        search_maia2_elos_set = null;               // a fresh net holds the init pair; on_new_pos sets the turn's
        // WDL under the score (SF 18/19; SF11/Fairy ignore the line)
        send_engine_uci('setoption name UCI_ShowWDL value true');
        // Chess960: mainline Stockfish must be told (Fairy gets it from its UCI_Variant)
        if (config.variant === 'fischerandom' && config.engine !== 'fairy-stockfish-14-nnue') {
            send_engine_uci('setoption name UCI_Chess960 value true');
        }
        if (!NO_ELO_ENGINES.includes(config.engine)) {
            // 0 (Off) or above the engine's max (the "3200+" stop) = full strength
            const eloMax = (ELO_RANGE[config.engine] || [1320, 3190])[1];
            if (config.elo > 0 && config.elo <= eloMax) {
                send_engine_uci('setoption name UCI_LimitStrength value true');
                send_engine_uci(`setoption name UCI_Elo value ${engine_elo()}`);
            } else {
                send_engine_uci('setoption name UCI_LimitStrength value false');
            }
        }
        send_engine_uci('ucinewgame');
        send_engine_uci('isready');
        // Re-drive the search stopped above, or one held during the load, behind the preamble: the scrape
        // path dedupes on last_eval.fen, so nothing else would.
        const held = wasm_search_held;
        wasm_search_held = false;
        if ((search_was_live || held) && last_eval.fen) {
            on_new_pos(last_eval.fen, last_pos.startFen || last_eval.fen, last_pos.moves || '');
        }
    }
    engine_ready = true;
    if (last_init_engine !== config.engine) engine_net_seen = '';
    // every time, not only on an engine switch: a reload with the net kept rebuilt the row as "-"
    update_engine_id();
    last_init_engine = config.engine;
    last_init_variant = config.variant;
    last_init_maia = config.maia_level;
    last_init_fp = fp;
    console.log('Engine ready!', engine);
}

function send_engine_uci(message) {
    if (message.startsWith('go ')) last_go = message;
    try {
        if (engine instanceof Worker) {
            engine.postMessage(message);
        } else if (engine && 'uci' in engine) {
            engine.uci(message);
        }
    } catch (e) {
        on_engine_error(`${e}`);
    }
}

// Engine options that can only be set between searches (UCI forbids setoption mid-search; Threads/Hash
// rebuild state): flushed right before the next `go`.
let pending_engine_options = {};

function queue_engine_option(name, value) {
    pending_engine_options[name] = value;
}

// called from on_new_pos after abandon_search() and before the `go`
function flush_engine_options() {
    const opts = pending_engine_options;
    pending_engine_options = {};
    for (const name in opts) {
        if (is_remote()) continue; // the native path sends these through request_remote_configure
        // clamp here, against the engine that receives it (a WASM heap can't take the 4 GB the slider allows)
        const value = (name === 'Hash') ? Math.min(opts[name], 512) : opts[name];
        send_engine_uci(`setoption name ${name} value ${value}`);
        if (name === 'Threads') search_threads_set = value; // keep the per-turn tracker honest
        if (name === 'MultiPV') search_multipv_set = value;
    }
    return opts;
}

// The Elo actually sent: the stored cap clamped into the engine's range (Settings accepts 100..3190 for all).
function engine_elo() {
    const stops = elo_stops(config.engine);
    const lo = stops[1], hi = stops[stops.length - 2];
    const n = Number(config.elo);
    return (Number.isFinite(lo) && Number.isFinite(hi) && Number.isFinite(n)) ? Math.max(lo, Math.min(hi, Math.round(n))) : config.elo;
}

// The fill up to the thumb (`--fill`) is per value, which CSS can't compute. Setting `.value` in code
// fires no 'input' event, so every code path that moves a thumb repaints it here too.
function paint_range(r) {
    const min = Number(r.min) || 0, max = Number(r.max);
    const span = (max - min) || 1;
    r.style.setProperty('--fill', ((Number(r.value) - min) / span * 100) + '%');
}

// From config.elo; a function because an Elo set on the settings page reaches the open panel live.
function sync_elo_slider() {
    const eloSlider = PANEL_ROOT.getElementById('qs_elo');
    if (!eloSlider) return;
    const stops = elo_stops(config.engine);
    // above this engine's ceiling is full strength, as configure treats it
    const hi = stops[stops.length - 2];
    const idxOf = (elo) => { // nearest stop to the stored Elo
        if (!(elo > 0)) return 0;                              // Off (far left)
        if (elo >= FULL_STRENGTH_ELO || elo > hi) return stops.length - 1; // 3200+ (far right)
        let best = 1, bestD = Infinity;
        stops.forEach((e, i) => { // nearest real stop; skip the full-strength sentinel
            if (i && e < FULL_STRENGTH_ELO && Math.abs(e - elo) < bestD) { bestD = Math.abs(e - elo); best = i; }
        });
        return best;
    };
    eloSlider.max = String(stops.length - 1);
    eloSlider.value = String(idxOf(config.elo));
    paint_range(eloSlider);
    paint_elo_slider();
    // a typed cap need not sit on a stop: the label shows the number in force
    const eloLabel = PANEL_ROOT.getElementById('qs_elo_val');
    if (eloLabel && config.elo > 0 && config.elo <= hi) {
        eloLabel.textContent = (config.engine === 'remote' && remote_elo_refused)
            ? i18n('panel.elo_not_applied', 'Full strength - this engine has no Elo setting') : engine_elo();
    }
}
// The Remote Engine reports options its engine refused (e.g. Lc0 has no UCI_Elo); an older remote-engine.py sends none.
function note_remote_elo(reply) {
    if (config.engine !== 'remote' || !Array.isArray(reply?.refused_options)) return;
    const cap = config.elo > 0 && config.elo <= (ELO_RANGE[config.engine] || [1320, 3190])[1];
    remote_elo_refused = cap && reply.refused_options.some(k => k === 'UCI_Elo' || k === 'UCI_LimitStrength');
    sync_elo_slider();
}
// "512 MB" with the unit in the UI language (ru "512 МБ", fr "512 Mo"), as the Memory tooltip writes it.
// Code-written like the Elo label, so apply_language repaints it.
function paint_memory_label() {
    const memSlider = PANEL_ROOT.getElementById('qs_memory'), memLabel = PANEL_ROOT.getElementById('qs_memory_val');
    if (memSlider && memLabel) memLabel.textContent = i18n('unit.mb', '{n} MB', {n: memSlider.value});
}
function paint_elo_slider() {
    const eloSlider = PANEL_ROOT.getElementById('qs_elo'), eloLabel = PANEL_ROOT.getElementById('qs_elo_val');
    if (!eloSlider || !eloLabel) return;
    const stops = elo_stops(config.engine);
    const v = stops[+eloSlider.value];
    // the right-hand full-strength stop shows the engine's OWN ceiling (SF 19/18 3190,
    // SF 11 / Fairy 2850), not the internal 3200 sentinel -- stops[len-2] is that max.
    // TRANSLATED HERE, not by a data-i18n on the span: MephistoI18n.apply would rewrite the number
    // this writes. apply_language repaints it.
    eloLabel.textContent = v === 0 ? i18n('panel.off_full_strength', 'Off / Full strength')
        : v >= FULL_STRENGTH_ELO ? `${stops[stops.length - 2]}+ / ${i18n('panel.full_strength', 'Full strength')}` : v;
}

// Abandon the search in flight: `stop` flushes ONE bestmove for the old position, which must be dropped.
// Counted, not a flag: A->B->C before bestmove(A) owes TWO. Only a search in flight is charged (the
// engine ignores a stop with no `go`, and counting it would eat the next real bestmove).
function abandon_search() {
    if (search_active) { pending_stops++; stop_charged_at = Date.now(); }
    search_active = false;
    remote_gen++; // a remote/native request in flight is now for a position we've left
    // and free its in-flight slot, which nothing else would on the analysis rail (both settle paths re-check posKey)
    native_inflight = null;
    send_engine_uci('stop');
}

// Claim the current generation for a remote/native analysis; the returned wrapper runs a callback only if
// it is still current (a host request can't be cancelled, and its answer must not play into a newer position).
function remote_result_gate() {
    const gen = ++remote_gen;
    return (fn) => (v) => {
        if (gen !== remote_gen) {
            console.log('Mephisto: dropping a superseded remote result (the position moved on)');
            return;
        }
        fn(v);
    };
}

function search_same_position() {
    last_eval.fen = '';
    fen_request_inflight = false;
    if (setup_fen) on_new_pos(setup_fen, setup_fen, ''); else request_fen();
}

// The local engine's FINAL move decision, guarded. A throw anywhere in it (a humanize pick, a guard
// reading a missing line) escaped to the message listener and left our turn unplayed for good: the panel
// dedupes the unchanged position. It is said, and the position searched once more a second later, unless
// a move already went out before the throw (a re-search would play a second one). Once per position until
// a decision passes. (The remote path needs none of this: its throw reaches on_remote_error.)
let decision_retry_fen = null;
let net_retry_fen = null;     // a one-pass net's failed pass, asked again once until a pass answers (on_engine_best_move)
const NET_RETRY_MS = 2000;
function decide_move(best, threat) {
    const sent = request_automove.asks;
    try {
        on_engine_best_move(best, threat, true);
        decision_retry_fen = null;
    } catch (e) {
        console.error('Mephisto: the move decision failed:', e);
        bgTrace('move decision threw', {e: String(e?.stack || e).slice(0, 300)});
        if (request_automove.asks !== sent) return;   // the move went out: no error line over it, no retry
        toggle_calculating(false);
        update_best_move(err_line('MPH-E05', {detail: String(e?.message || e).slice(0, 120)}));
        const fen = last_eval.fen;
        if (!fen || decision_retry_fen === fen) return;
        decision_retry_fen = fen;
        setTimeout(() => { if (PANEL_BOOTED && last_eval.fen === fen) search_same_position(); }, 1000);
    }
}

// A new line count must reach the search on screen: a host configure only cuts a RUNNING search, so the
// old-width answer is dropped and the position searched again. remote-engine.py reads MultiPV only from
// its stored options, so there the search waits for the configure.
function search_again_at_new_width() {
    abandon_search();
    if (!is_remote()) { queue_engine_option('MultiPV', effective_multipv()); search_same_position(); return; }
    const fen = last_eval.fen;
    const again = () => { if (PANEL_BOOTED && last_eval.fen === fen) search_same_position(); };
    remote_multipv_set = effective_multipv();
    const configured = request_remote_configure({MultiPV: remote_multipv_set}).catch(() => { remote_multipv_set = null; });
    if (config.engine === 'remote') configured.then(again); else again();
}

// One host process per engine: another tab's analyse or a configure stops our search with a `superseded`
// frame, which is not an answer. Retry after a random wait (so two tabs don't collide in step) and say so
// if it keeps happening. Tabs still share one engine's MultiPV, Threads and Hash.
const SUPERSEDED_TRIES = 5;
let superseded_tries = 0;

// A remote, native or cloud search that failed or never answered is ASKED AGAIN while the same position
// stays. The panel's same-position dedupe swallows every later push of it, so on our turn nothing else
// could: one cloud 429, host crash or lost answer used to leave Autoplay sitting until the flag fell.
// Backoff per position, so a rate limit or a missing host is not hammered.
const REMOTE_RETRY_MS = [2000, 5000, 15000, 30000];
let remote_retry = {fen: null, n: 0, timer: null};
function retry_search_later(why) {
    const fen = last_eval.fen;
    if (!fen) return;
    if (remote_retry.fen !== fen) remote_retry = {fen, n: 0, timer: null};
    clearTimeout(remote_retry.timer);
    const wait = REMOTE_RETRY_MS[Math.min(remote_retry.n++, REMOTE_RETRY_MS.length - 1)];
    bgTrace('remote search: asking again', {why, wait, n: remote_retry.n});
    remote_retry.timer = setTimeout(() => {
        remote_retry.timer = null;
        // PANEL_BOOTED: a closed panel (suspend clears it) asks nothing
        if (PANEL_BOOTED && last_eval.fen === fen && is_remote()) search_same_position();
    }, wait);
}

function on_remote_result(res) {
    // a search that changed the server's options lists the refused ones too
    if (Array.isArray(res?.refused_options)) note_remote_elo(res);
    if (!res?.superseded) {
        // an answer cancels a retry still waiting (a late native answer, a search that outlived its error)
        superseded_tries = 0; remote_retry.n = 0; clearTimeout(remote_retry.timer); remote_retry.timer = null;
        return on_engine_response(res);
    }
    if (++superseded_tries > SUPERSEDED_TRIES) {
        // NOT reset: each slow retry is then ONE ask, not a fresh burst of six that stops the other tab's
        // search every time (two tabs on one host fought forever). A real answer resets it.
        superseded_tries = SUPERSEDED_TRIES;
        set_idle_reason(config.engine === 'remote'
            ? i18n('panel.msg.remote_busy', 'Another tab or client is using this Remote Engine server. Close it, or pick another engine here.')
            : i18n('panel.msg.native_busy', 'Another tab or page is using this native engine. Close it, or pick another engine here.'));
        // Asked again slowly, for when the other tab goes quiet, and only when Autoplay waits on the answer:
        // an idle analysis tab asking every 30 s would cut into the playing tab's think each time.
        if (config.autoplay) retry_search_later('superseded');
        return;
    }
    const fen = last_eval.fen;
    setTimeout(() => { if (PANEL_BOOTED && last_eval.fen === fen) search_same_position(); }, 300 + Math.random() * 700);
}

// The restart budget is for a build that traps REPEATEDLY (three crashes in quick succession), not a
// lifetime allowance: note_engine_healthy clears it after a healthy run.
const ENGINE_HEALTHY_MS = 5 * 60 * 1000;
let engine_restarts = 0;
let engine_restarting = false;
let last_engine_crash_at = 0;

// called whenever a search completes normally
function note_engine_healthy() {
    if (!engine_restarts || engine_restarting) return;
    if (Date.now() - last_engine_crash_at < ENGINE_HEALTHY_MS) return;
    console.log(`Mephisto: engine healthy for ${Math.round(ENGINE_HEALTHY_MS / 60000)} min -- restart budget reset`);
    engine_restarts = 0;
}

function on_engine_error(message) {
    console.error(message);
    if (engine_restarting) return;
    // A crash (restartable, the regex below) or a failed LOAD: say either. A coded message shows its
    // registry line; anything else 120 characters of detail.
    update_best_move(err_code_line(String(message)) || err_line('MPH-E05', {detail: String(message).slice(0, 120)}));
    if (!/RuntimeError|Aborted|worker sent an error/.test(String(message))) {
        engine_ready = false; // a failed load is not a warm engine
        toggle_calculating(false); // nothing is coming
        return;
    }
    if (engine_restarts >= 3) {
        update_best_move(err_line('MPH-E04'));
        return;
    }
    engine_restarts++;
    last_engine_crash_at = Date.now();
    engine_restarting = true;
    engine = null; // send_engine_uci is a no-op meanwhile
    engine_ready = false; // a reopen mid-restart must fully re-init
    update_best_move(i18n('panel.msg.engine_restarting', 'Engine crashed - restarting (attempt {n}/3)', {n: engine_restarts}));
    initialize_engine()
        .then(() => {
            last_eval = {fen: '', activeLines: 0, lines: []}; // force re-analysis on next fen poll
            if (setup_fen) on_new_pos(setup_fen, setup_fen, ''); // a held position has no poll (ENG-5)
        })
        .catch((e) => console.error('Engine restart failed:', e))
        .finally(() => engine_restarting = false);
}

// ONE REPLAY PER POSITION, NOT PER ENGINE LINE: these chess.js helpers are pure in (variant, fen, moves) but
// were called on every info line. Measured on a real MultiPV-3 depth 1-20 stream: 20.2 -> 9.2 ms per search.
const chess_memo = new LRU(512);
function chess_memoized(key, compute) {
    const hit = chess_memo.get(key);
    if (hit !== undefined) return hit;
    const v = compute();
    chess_memo.set(key, v);
    return v;
}

// Is this move possible in the held position? chess.js THROWS on an illegal move. Unparseable counts as
// legal: this catches a stale engine, it is not a second rules check.
function move_possible_here(fen, uci) {
    if (!fen || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci || '')) return true;
    return chess_memoized(`pos|${config.variant}|${fen}|${uci}`, () => {
        try {
            const c = new Chess(config.variant, fen);
            return !!c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        } catch (e) { return !String(e).includes('Invalid move'); }
    });
}

let last_resync_at = 0;
const RESYNC_MIN_GAP_MS = 1500;   // one recovery per position change, not a storm
let resync_later = null;

// The engine is answering about a position we have left (a move from the opponent king's square while the
// numbers keep updating). It can't be repaired from here: stop and re-read the page.
function engine_out_of_sync(best) {
    // a held position (pasted FEN, screen reader) being a move behind is normal: the next read supersedes it
    if (setup_fen) return;
    // A second stale answer inside the gap was dropped, and if the re-sync's own answer was the stale one
    // the turn sat unplayed for good. It waits out the gap instead (one pending, checked again on firing).
    const wait = RESYNC_MIN_GAP_MS - (Date.now() - last_resync_at);
    if (wait > 0) {
        if (resync_later == null) {
            const fen = last_eval.fen, asks = request_automove.asks;
            resync_later = setTimeout(() => {
                resync_later = null;
                // not when a search runs, nor when a move went out meanwhile (a re-search would play another)
                if (PANEL_BOOTED && last_eval.fen === fen && !search_active && request_automove.asks === asks) engine_out_of_sync(best);
            }, wait);
        }
        return;
    }
    last_resync_at = Date.now();
    console.warn(`Mephisto: engine answered ${best}, impossible in ${last_eval.fen} -- re-syncing`);
    set_idle_reason(i18n('panel.msg.resyncing',
        'The engine answered for a different position - re-reading the board.'));
    abandon_search();
    search_same_position();
}

// variant_result's reason codes, with the English text i18n falls back to (panel.msg.variant_reason.<code>).
// Codes, not text: an English reason after a translated "{side} gewinnt" read half German, half English.
const VARIANT_REASONS = {
    white_king_destroyed: 'white king destroyed', black_king_destroyed: 'black king destroyed',
    both_kings_eighth_rank: 'both kings reached the eighth rank', king_eighth_rank: 'king reached the eighth rank',
    king_centre: 'king reached the centre', horde_gone: 'the horde is gone', all_pieces_given_away: 'all pieces given away',
    no_moves_left: 'no moves left', three_checks: 'three checks delivered',
};
// A finished variant game: chess.js knows only standard checkmate, so each variant's own win condition is
// read off the board (an atomic king gone, antichess pieces/moves gone, racing kings on rank 8, a king on
// the hill, the horde gone, three checks). Returns {winner: 'w'|'b'|null (draw), reason} or null, where
// reason is a VARIANT_REASONS key: the caller words it in the language loaded at paint time.
function variant_result(fen, variant, startFen = null, moves = '') {
    try {
        if (!fen || !variant || variant === 'chess' || variant === 'fischerandom') return null;
        const board = new Chess(variant, fen);
        // chess.js loads something else on junk (maybe kingless): trust only an unchanged placement
        if (board.fen().split(' ')[0] !== fen.split(' ')[0]) return null;
        const rows = board.board();
        const kingSq = (color) => {
            for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
                const p = rows[r][f];
                if (p && p.type === 'k' && p.color === color) return {file: f, rank: 7 - r};
            }
            return null;
        };
        const wk = kingSq('w'), bk = kingSq('b');
        if (variant === 'atomic') {
            if (!bk) return {winner: 'w', reason: 'black_king_destroyed'};
            if (!wk) return {winner: 'b', reason: 'white_king_destroyed'};
        }
        if (variant === 'racingkings') {
            // both kings on rank 8 is a draw; White first with Black to move: Black may still follow
            const w8 = wk && wk.rank === 7, b8 = bk && bk.rank === 7;
            if (w8 && b8) return {winner: null, reason: 'both_kings_eighth_rank'};
            if (w8) {
                const follow = board.turn() === 'b'
                    && board.moves({verbose: true}).some(m => m.piece === 'k' && m.to[1] === '8');
                return follow ? null : {winner: 'w', reason: 'king_eighth_rank'};
            }
            if (b8) return {winner: 'b', reason: 'king_eighth_rank'};
        }
        if (variant === 'kingofthehill') {
            const hill = (k) => k && k.rank >= 3 && k.rank <= 4 && k.file >= 3 && k.file <= 4;
            if (hill(wk)) return {winner: 'w', reason: 'king_centre'};
            if (hill(bk)) return {winner: 'b', reason: 'king_centre'};
        }
        if (variant === 'horde') {
            // ANY white piece: horde pawns promote
            if (!rows.flat().some(p => p && p.color === 'w')) return {winner: 'b', reason: 'horde_gone'};
        }
        if (variant === 'antichess') {
            const left = (color) => rows.flat().some(p => p && p.color === color);
            if (!left('w')) return {winner: 'w', reason: 'all_pieces_given_away'};
            if (!left('b')) return {winner: 'b', reason: 'all_pieces_given_away'};
            if (board.moves().length === 0) return {winner: fen.split(' ')[1], reason: 'no_moves_left'};
        }
        if (variant === '3check') {
            // the counter in the FEN's extra field, e.g. "+2+1" (white's, then black's)
            const m = /\s\+(\d)\+(\d)\s*$/.exec(fen);
            if (m) {
                if (+m[1] >= 3) return {winner: 'w', reason: 'three_checks'};
                if (+m[2] >= 3) return {winner: 'b', reason: 'three_checks'};
            }
            // no panel FEN carries one, so count checks over the move list, only if the replay lands on THIS
            // placement (from a set-up start it can only under-count)
            if (startFen && moves) {
                const c = new Chess(variant, startFen), given = {w: 0, b: 0};
                for (const u of String(moves).trim().split(/\s+/)) {
                    const mv = c.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4]});
                    if (!mv) return null;
                    if (c.inCheck()) given[mv.color]++;
                }
                if (c.fen().split(' ')[0] !== fen.split(' ')[0]) return null;
                if (given.w >= 3) return {winner: 'w', reason: 'three_checks'};
                if (given.b >= 3) return {winner: 'b', reason: 'three_checks'};
            }
        }
        return null;
    } catch (e) {
        return null;   // a position chess.js cannot read is not a verdict
    }
}

function on_engine_best_move(best, threat, isTerminal=false) {
    if (is_remote()) last_eval.activeLines = last_eval.lines.length;
    // the search is over: what was held back as shallow is now the final word
    if (isTerminal) flush_held_eval();

    console.log('EVALUATION:', JSON.parse(JSON.stringify(last_eval)));
    const piece_name_map = {
        P: i18n('piece.pawn', 'Pawn'), R: i18n('piece.rook', 'Rook'), N: i18n('piece.knight', 'Knight'),
        B: i18n('piece.bishop', 'Bishop'), Q: i18n('piece.queen', 'Queen'), K: i18n('piece.king', 'King'),
    };
    // side codes, not labels: the game-over lines are builders that name them in the language loaded at
    // paint time (a language change re-runs them, see update_best_move)
    const tp = turn, nx = (turn === 'w') ? 'b' : 'w';
    const toplay_side = (turn === 'w') ? 'white' : 'black';
    // a won variant ends the analysis (the engine knows no exploded king or third check)
    const vres = variant_result(last_eval.fen, config.variant, last_pos.startFen, last_pos.moves);
    if (vres) {
        const {winner, reason} = vres;
        update_evaluation(() => i18n('panel.msg.variant_over', 'Game over'));
        update_best_move(() => (winner ? i18n('panel.msg.wins', '{side} wins', {side: color_name(winner)}) : i18n('panel.msg.draw', 'Draw'))
            + ` - ${i18n(`panel.msg.variant_reason.${reason}`, VARIANT_REASONS[reason] || reason)}`);
        clear_next_move_eta();
        toggle_calculating(false);
        return;
    }
    if (isTerminal && best && best !== '(none)') net_retry_fen = null;   // a pass that answered: a later failure gets its retry
    if (!best || best === '(none)') { // game over (or crashed search) - there is no move to draw or play
        const pvLine = last_eval.lines[0] || {};
        // The board knows whether it is mate; the engine may send `bestmove (none)` with no `score mate`.
        let mated = 'mate' in pvLine;
        try {
            const end = new Chess(config.variant, last_eval.fen);
            if (typeof end.isCheckmate === 'function') mated = end.isCheckmate();
            // net adapters also answer (none) for a failed pass; one-pass only (else it's an unmodelled variant end)
            if (is_one_pass() && !mated && end.moves().length) {
                update_best_move(i18n('panel.msg.net_failed', 'The net could not answer this position. Diagnostics has the cause.'));
                toggle_calculating(false);
                // Nothing asked again, and the dedupe kept the turn unplayed: a failed pass (a model still
                // loading, a dropped message) is asked once more per position. A pass that fails again stays failed.
                const fen = last_eval.fen;
                if (isTerminal && fen && net_retry_fen !== fen) {
                    net_retry_fen = fen;
                    setTimeout(() => { if (PANEL_BOOTED && last_eval.fen === fen) search_same_position(); }, NET_RETRY_MS);
                }
                return;
            }
        } catch (e) { /* a variant position chess.js cannot read: the engine's word stands */ }
        const antichess = config.variant === 'antichess';
        if (mated) {
            update_evaluation(() => i18n('panel.msg.checkmate', 'Checkmate!'));
            update_best_move(() => i18n('panel.msg.wins', '{side} wins', {side: color_name(antichess ? tp : nx)}));
        } else {
            update_evaluation(() => i18n('panel.msg.stalemate', 'Stalemate!'));
            update_best_move(() => antichess ? i18n('panel.msg.wins', '{side} wins', {side: color_name(tp)})
                                             : i18n('panel.msg.draw', 'Draw'));
        }
        clear_next_move_eta(); // game over: no move coming, drop any countdown started at search time
        toggle_calculating(false);
        return;
    } else if (!move_possible_here(last_eval.fen, best)) {
        // not our position any more: draw nothing, play nothing, and get back in step
        engine_out_of_sync(best);
        return;
    }
    // The tablebase pick will BE the played move, so readout, bestmove, premove and safety net use it.
    {
        const tb_show = tablebase_pick(last_eval.fen);
        if (tb_show && move_possible_here(last_eval.fen, tb_show)) best = tb_show;
    }
    if (config.simon_says_mode) {
        if (toplay_side === our_side()) {
            const startPiece = board.position()[best.substring(0, 2)];
            if (startPiece) update_best_move(piece_name_map[startPiece.substring(1)]);
        } else {
            update_best_move('');
        }
    } else {
        // Pondering the opponent's turn: say so, or it looks like a stalled search (Maia can't ponder)
        const pondering = config.ponder && toplay_side !== our_side() && !is_one_pass();
        const fen = last_eval.fen, move = best, side = turn;
        update_best_move(() => `${pondering ? i18n('panel.msg.pondering', 'Pondering - ') : ''}` + to_play_best(side, esc_html(notate(fen, move))));
    }

    if (toplay_side === our_side()) {
        last_eval.bestmove = best;
        last_eval.threat = threat;
        last_eval.humanReply = null;    // belongs to the previous best move until re-asked
        // the net's own Maia read is per POSITION, not per best move -- keep it while the fen holds
        if (last_eval.humanSelf && last_eval.humanSelf.fen !== last_eval.fen) last_eval.humanSelf = null;
        request_threat_human(last_eval.fen, best);
        request_second_opinion(last_eval.fen, best);
        request_safety_net_human(last_eval.fen);
        if (config.simon_says_mode) {
            const startPiece = board.position()[best.substring(0, 2)];
            // stale best move: the opponent moved mid-evaluation and this is their move
            if (startPiece == null) return;
            const l0 = last_eval.lines[0];
            if (l0 != null) {
                const score = 'mate' in l0 ? `#${l0.mate}` : l0.score / 100.0;
                request_console_log(`${piece_name_map[startPiece.substring(1)]} ==> ${score}`);
            }
            if (config.threat_analysis) {
                clear_annotations();
                draw_threat();
                draw_human_reply();
            }
            draw_safety_net();   // its own toggle -- the net is not a threat feature
        }
        // Manual Mode plays on YOUR keypress and nothing else. Its search is `go infinite` and so
        // emits no bestmove -- except on a one-pass net, which answers a `go` regardless of the
        // limit. So the contract is stated here, as every other move-path guard lists the mode.
        if (isTerminal) {
            bgTrace('bestmove', {best, autoplay: config.autoplay, help: config.help_mode,
                manual: config.manual_mode, hand_brain: config.simon_says_mode});
        }
        // Every reason autoplay can decline, said out loud in the PAGE console. This is the last
        // silent branch in the move path: a terminal bestmove arrives, the gate refuses, and nothing
        // is printed anywhere -- which is indistinguishable from the engine never answering.
        if (isTerminal && config.autoplay && !config.help_mode && !config.manual_mode && !config.simon_says_mode
                && !premove_reply_playable(last_eval.fen, best)) {
            const f = String(last_eval.fen || '');
            // A DROP (Q@b5) refused here (not a crazyhouse game to the panel, or not legal on its
            // board): say so, rather than show it as the best move and sit there while the clock runs.
            // Our turn only: on theirs the best move is THEIR drop. Not "cannot place pieces from the
            // pocket": the content script does place them on lichess (panel.msg.drop_lichess_only).
            if (/^[PNBRQ]@/i.test(best) && f.split(' ')[1] === (our_side() === 'white' ? 'w' : 'b')) {
                set_idle_reason(i18n('panel.msg.drop_by_hand', 'The best move is a drop ({move}) that Autoplay cannot play in this position: play it yourself.', {move: best}));
            }
            console.warn('Mephisto: NOT autoplaying', best, '-- premove_reply_playable said no.',
                {fen: f, sideToMove: f.split(' ')[1], ourSide: our_side(),
                 pieceOnFrom: (() => { try { return new Chess(config.variant, f).get(best.slice(0, 2)); }
                                       catch (e) { return 'unreadable'; } })()});
        }
        if (isTerminal && config.autoplay && (config.help_mode || config.manual_mode || config.simon_says_mode)) {
            console.warn('Mephisto: NOT autoplaying', best,
                config.help_mode ? '-- Help Mode is on' : config.manual_mode ? '-- Manual Mode is on'
                : '-- Hand & Brain is on');
        }
        if (isTerminal && config.autoplay && instant_reply_fen && instant_reply_fen === last_eval.fen) {
            console.log('Mephisto: this position was answered by the instant premove reply -- not playing', best);
        } else if (!config.help_mode && !config.manual_mode && !config.simon_says_mode && config.autoplay && isTerminal) {
            // Hand & Brain (simon_says_mode) never autoplays: the user plays the move. Only a move of OUR
            // piece that is legal now is played. Auto resign/draw come first; only a resignation drops the move.
            const ending = maybe_end_game();
            if (ending === 'resign') {
                console.log('Mephisto: not playing a move into a game we have resigned');
            } else if (premove_reply_playable(last_eval.fen, best)) {
                // Move priority: Puzzle DB > Tablebase > Book > Humanize > engine. Each only replaces WHICH
                // move; timing stays with Clock/Mirror/Humanize. A puzzle has one right answer, so book and
                // playstyle (contempt included) are off there (PLAY-4).
                // a pick that is not ours/legal here is dropped, and said so
                const playable = (move, what) => {
                    const ok = premove_reply_playable(last_eval.fen, move);
                    if (!ok) console.warn(`Mephisto: ignoring a ${what} move that is not ours/legal here:`, move);
                    return ok;
                };
                const book = config.puzzle_mode ? null : book_pick(last_eval.fen);
                // book_ok, not book: each log names the pick actually played
                const book_ok = !!book && playable(book, 'book');
                // the tablebase outranks everything: at <=7 men the position is SOLVED
                const tb = tablebase_pick(last_eval.fen);
                // no puzzle-database branch: maybe_play_puzzle_move plays a known position before any search
                const tb_ok = !!tb && playable(tb, 'tablebase');
                // a style is a preference between moves the engine called equal, so it sits under the two facts
                const styled = config.puzzle_mode ? best : playstyle_pick(best);
                const style_ok = styled !== best && playable(styled, 'playstyle');
                // contempt sits above the styles: it decides how the GAME ends
                const fought = config.puzzle_mode ? best : contempt_pick(best);
                const fight_ok = fought !== best && playable(fought, 'contempt');
                const played = tb_ok ? tb
                    : book_ok ? book
                    : fight_ok ? fought
                    : style_ok ? styled : best;
                if (fight_ok && !tb_ok && !book_ok) console.log(`Fighter (${CONTEMPT_CP}cp): playing ${fought} over ${best}, which draws on the spot`);
                if (style_ok && !fight_ok && !tb_ok && !book_ok) console.log(`Playstyle (${config.playstyle}): playing ${styled} over ${best}`);
                if (tb_ok && tb !== best) console.log(`Tablebase: playing ${tb} over ${best} (solved position)`);
                if (!tb_ok && book_ok && played !== best) console.log(`Book: playing ${played} over ${best} (weighted random)`);
                if ((config.humanize || clock_aware()) && !config.puzzle_mode) {
                    // Book and tablebase are facts and win the move (explicitly: `best` already holds the tb move);
                    // humanize keeps the clock and is TOLD of the override, so a rolled error is owed, not played.
                    // Contempt and playstyle only replace the engine's own move.
                    hz_turn_begin();   // a re-search of this turn picks from the state the first pick found (PLAYB-2)
                    const pick = humanize_pick(best, !!(tb_ok || book_ok));
                    if (tb_ok || book_ok) pick.move = played;
                    else if (pick.move === best && played !== best) pick.move = played;
                    if (pick.move !== best) console.log(`Humanize: playing ${pick.move} over ${best}`);
                    hz_note_played(pick.move);
                    // the search already spent most of the think (on_new_pos sized it): wait out only the residual
                    const residual = Math.max(0, Math.round(pick.think - (Date.now() - search_start)));
                    // re-anchor the countdown to the authoritative total so the move fires at zero
                    set_move_countdown(search_start + pick.think, pick.source, pick.category);
                    request_automove(pick.move, residual);
                } else {
                    request_automove(played); // in help mode draw_moves() mirrors the arrows instead
                }
            } else {
                console.warn('Mephisto: not autoplaying a move that is not ours/legal here:', best);
            }
        }
    }

    render_move_reason(best); // renders nothing when the toggle is off

    if (!config.simon_says_mode) {
        draw_moves();
        if (config.threat_analysis) {
            draw_threat();
            draw_human_reply();
        }
        draw_safety_net();
    }

    note_engine_healthy(); // a finished search is the only evidence the engine is well
    toggle_calculating(false);
}

// Paint the panel's bar at white-share frac, from the bottom player's side (as lichess does), reclaiming
// the colours a 4PC game may have painted inline.
function set_eval_bar_fill(bar, frac) {
    if (bar.style.background) {
        bar.style.background = '';
        const wrap = PANEL_ROOT.getElementById('eval-bar');
        if (wrap) wrap.style.background = '';
    }
    const flipped = board.orientation() === 'black';
    Object.assign(bar.style, {top: flipped ? '0' : 'auto', bottom: flipped ? 'auto' : '0', height: `${frac * 100}%`});
}

// A bar for a position no engine evaluated (a database-answered puzzle). Not record_eval_history:
// 0.5 here means "not measured", not a measured equality, so the site bar carries no number: a "0.0"
// there claimed a level position while the panel said "No evaluation".
function draw_eval_bar_unevaluated() {
    const bar = PANEL_ROOT.getElementById('eval-bar-white');
    if (bar) set_eval_bar_fill(bar, 0.5);
    eval_overlay_last = {frac: 0.5, text: '', winningWhite: true, phases: false};
    send_eval_overlay();
}

// The reading the site's bar, graph and Live Stats last showed. A toggle of any of the three clears that one
// overlay message, and nothing redrew it until the next engine line, which never comes once a search has
// ended (a timed search, the opponent to move): the redraw sends it again with the new switches.
let eval_overlay_last = null;   // {frac, text, winningWhite, phases: draw the graph's phase bands}
function send_eval_overlay() {
    const r = eval_overlay_last;
    // the graph and Live Stats ride this message too, so it is not gated on the bar's own toggle
    if (!r || !(config.eval_bar || config.eval_history || config.live_stats)) return;
    request_draw_eval_bar({frac: r.frac, text: r.text, winningWhite: r.winningWhite, bar: !!config.eval_bar,
                           history: config.eval_history ? eval_history : null,
                           stats: config.live_stats ? live_stats(eval_history) : null,
                           phases: (r.phases && config.eval_history)
                               ? game_phases(premove_tracker.startFen, premove_tracker.moves) : null});
}
// after a toggle of the bar, the graph or Live Stats: drop the overlay, then draw what is still on
function redraw_eval_overlay() {
    request_clear_eval_bar();
    if (!board4pc) send_eval_overlay();   // a 4PC game draws no site overlay; the reading is the 8x8 one
}

// A new position is not an evaluation yet: depth 1 is a static eval, and painting it made the bar snap to
// 0.0 and back on every move. The bar (and the history strip) holds the last settled reading until the
// new search reaches this depth; nothing is averaged. 6, not 8: every searching engine reaches it even
// at 10 ms. One-pass nets are exempt (their depth 1 IS the answer).
const EVAL_MIN_DEPTH = 6;
let eval_bar_fen = '';        // the position the bar is currently showing
let held_eval_line = null;    // the newest reading withheld for being too shallow

// Draw what was withheld: a search that ENDED below the floor is all this position will get.
function flush_held_eval() {
    const line = held_eval_line;
    held_eval_line = null;
    if (line) update_eval_bar(line, true);
}

// The site bar's number: the score magnitude in pawns, or "M3". The bar is 28 px wide and "100.0" in its
// bold 12 px is ~30 px, cut at both edges, so 100 pawns and up (a tablebase win is 20000 cp less the ply)
// drops the decimal: "200" is ~20 px. Mate 0 (native hosts send it for a mated position, flushed on
// bestmove) is the mate itself, "#" as in ua_label, not "M0".
function eval_bar_text(line) {
    if ('mate' in line) return line.mate === 0 ? '#' : `M${Math.abs(line.mate)}`;
    const pawns = Math.abs(line.score) / 100;
    return (pawns >= 99.95) ? String(Math.round(pawns)) : pawns.toFixed(1);
}

function update_eval_bar(line, force = false) {
    const bar = PANEL_ROOT.getElementById('eval-bar-white');
    if (!bar || !line) return;
    const depth = Number.isFinite(line.depth) ? line.depth : 0;
    const one_pass = is_one_pass();
    if (!force && depth < EVAL_MIN_DEPTH && !one_pass
        && eval_bar_fen && eval_bar_fen !== last_eval.fen) {
        held_eval_line = line;   // the position moved on and this reading is too shallow to show
        return;
    }
    let frac; // white's share of the bar; scores/mates are white-relative here
    if ('mate' in line) {
        // mate 0 = the side to move IS checkmated, so the sign carries no direction
        frac = (line.mate === 0) ? ((turn === 'w') ? 0 : 1) : ((line.mate > 0) ? 1 : 0);
    } else {
        // a one-pass net's number is already an expected score: the bar shows it as is
        const winning_chance = one_pass ? 2 * one_pass_expected(line.score) - 1
            : 2 / (1 + Math.exp(-0.00368 * line.score)) - 1; // lichess curve, cp -> [-1,1]
        frac = Math.max(0.03, Math.min(0.97, 0.5 + winning_chance / 2));
    }
    set_eval_bar_fill(bar, frac); // the TEXT eval stays white-relative
    // one history entry per position (a re-analysis overwrites, the panel re-evaluates constantly)
    record_eval_history(frac);

    // mirror the bar onto the site board (score inside, on the winning side's end); a one-pass net's as the
    // leading side's expected score
    const text = one_pass && !('mate' in line)
        ? `${Math.max(one_pass_pct(line.score), 100 - one_pass_pct(line.score))}%` : eval_bar_text(line);
    eval_overlay_last = {frac, text, winningWhite: frac >= 0.5, phases: true};
    send_eval_overlay();
    eval_bar_fen = last_eval.fen;   // what the bar now shows, so the next position knows to hold
    held_eval_line = null;
}

// Below this much search nodes/elapsed divides by a 0-1 ms integer; nothing reaches 30M nps either.
const NPS_MIN_MS = 50;
const NPS_MAX = 30_000_000;
// Is this nps a real speed? Elapsed is nodes/nps because the info `time` unit differs by path (WASM: int
// ms; python-chess hosts: float s), and gating on it hid nps on every native engine.
function nps_is_trustworthy(line) {
    if (!Number.isFinite(line.nps) || line.nps <= 0 || line.nps > NPS_MAX) return false;
    if (!Number.isFinite(line.nodes) || line.nodes <= 0) return true; // can't derive: the cap stands alone
    return (line.nodes / line.nps) * 1000 >= NPS_MIN_MS;
}

// grouped Swiss-style, the one grouping in the panel (never toLocaleString: it gave 1,234,567 next to
// 1'019'100 NPS): 1019100 -> "1'019'100"
function group_digits(n) {
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

// 1019100 -> "1'019'100 NPS"
function format_nps(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    return group_digits(n) + ' NPS';
}

function on_engine_evaluation(info) {
    const l0 = info.lines[0];
    if (!l0) return;
    update_eval_bar(l0);

    // the first instants of a search report impossible speeds (843'779 nodes "in 1ms"): keep the last good value
    const npsEl = PANEL_ROOT.getElementById('nps');
    if (npsEl && nps_is_trustworthy(l0)) {
        npsEl.textContent = format_nps(l0.nps);
        // calibration samples: same filter, plus depth >= 12 so the machine is measured at speed
        if (Number.isFinite(l0.depth) && l0.depth >= 12) {
            // not a search capped below the user's Threads (the opponent's turn under Autoplay): at 2 of 5
            // threads it measured a slower machine and offered a Search Time up to 2.5x too long
            if (is_remote() || search_threads_set === config.threads) record_nps_sample(l0.nps, info);
            record_advice_nps(l0.nps);
        }
    }
    const {mate, score, depth} = l0;
    // a one-pass net has no depth (it always says 1) and no pawn score: its number is an expected score
    const pct = is_one_pass() ? one_pass_pct(score) : null;
    update_evaluation(('mate' in l0) ? () => mate_text(mate)
        : (pct !== null) ? () => i18n('panel.msg.expected_score', 'Expected score for White: {pct}%', {pct})
        : () => i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}', {score: pawns_text(score), depth}));
    render_wdl(l0);
    render_alt_lines();

    // this position's eval for the opponent-mistake alert
    if (Number.isFinite(l0.depth)) {
        const cpWhite = ('mate' in l0) ? (l0.mate > 0 ? 100000 : -100000) : l0.score; // score is white-relative
        last_pos_eval = {fen: last_eval.fen, cpWhite, depth: l0.depth, sideToMove: turn};
        opp_alert_maybe_fire();
    }
}

// WDL from UCI_ShowWDL ([white, draw, black] permille), your colour first; hidden for engines without it.
function render_wdl(line) {
    const el = PANEL_ROOT.getElementById('wdl');
    if (!el) return;
    const wdl = line?.wdl;
    if (!Array.isArray(wdl) || wdl.length !== 3) { el.textContent = ''; el.style.display = 'none'; return; }
    el.style.display = '';
    const w = `${i18n('color.white', 'White')} ${fmt_num(wdl[0] / 10, 1)}%`;
    const d = `${i18n('panel.msg.draw', 'Draw')} ${fmt_num(wdl[1] / 10, 1)}%`;
    // derive the third in integer permille so the row always sums to 100: the float form
    // 100 - 99.9 - 0.1 is -5.7e-15, which toFixed prints as "-0.0" (wdl 999 1 0, 997 3 0)
    const b = `${i18n('color.black', 'Black')} ${fmt_num(Math.max(0, 1000 - wdl[0] - wdl[1]) / 10, 1)}%`;
    el.textContent = (board.orientation() === 'black') ? `${b} | ${d} | ${w}` : `${w} | ${d} | ${b}`;
}

// Material balance + square heatmap: facts about the placement, painted from the panel board's onRender
// (per shown position, not per engine frame), so they always describe the position on screen.
const MATERIAL_VALUE = {q: 9, r: 5, b: 3, n: 3, p: 1};   // the textbook scale, kings uncounted

// diff = White minus Black in pawns; white/black name what each side has extra ("B" vs "N+P")
function material_balance(pieces) {
    const n = {w: {q: 0, r: 0, b: 0, n: 0, p: 0}, b: {q: 0, r: 0, b: 0, n: 0, p: 0}};
    for (const p of pieces) {
        const side = n[p[0]], t = String(p[1] || '').toLowerCase();
        if (side && t in side) side[t]++;
    }
    let diff = 0;
    const extra = {w: [], b: []};
    for (const t of ['q', 'r', 'b', 'n', 'p']) {
        const d = n.w[t] - n.b[t];
        diff += d * MATERIAL_VALUE[t];
        if (d) extra[d > 0 ? 'w' : 'b'].push((Math.abs(d) > 1 ? Math.abs(d) : '') + t.toUpperCase());
    }
    return {diff, white: extra.w.join('+'), black: extra.b.join('+')};
}

// "Material +2 (B+P vs N)", White-relative; one line, #material clips rather than wraps
function material_label(pieces) {
    const m = material_balance(pieces);
    const diff = m.diff > 0 ? `+${m.diff}` : m.diff < 0 ? String(m.diff) : '=';
    const detail = (m.white && m.black)
        ? i18n('panel.material_vs', '{white} vs {black}', {white: m.white, black: m.black})
        : (m.white || m.black);
    return i18n('panel.material', 'Material {diff}', {diff}) + (detail ? ` (${detail})` : '');
}

// White attackers minus Black attackers per square, as chess.js counts them; placement only.
function square_control(pos) {
    const chess = new Chess();
    chess.clear();
    for (const [sq, p] of Object.entries(pos)) chess.put({type: p[1].toLowerCase(), color: p[0]}, sq);
    const out = {};
    for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++) {
        const sq = f + r;
        const d = chess.attackers(sq, 'w').length - chess.attackers(sq, 'b').length;
        if (d) out[sq] = d;
    }
    return out;
}

// a lead of HEAT_CAP is full strength (darker would hide the piece); blue = White, red = Black
const HEAT_CAP = 3, HEAT_ALPHA_STEP = 0.15;
function heat_tint(d) {
    if (!d) return null;
    const a = (HEAT_ALPHA_STEP * Math.min(HEAT_CAP, Math.abs(d))).toFixed(2);
    return d > 0 ? `rgba(33, 150, 243, ${a})` : `rgba(229, 57, 53, ${a})`;
}

// memoized on the board's `pos` object, replaced only when the position changes
let heat_memo = {pos: null, map: null};
function panel_board_rendered(pos, boardEl) {
    const mat = PANEL_ROOT.getElementById('material');
    if (mat) {
        mat.hidden = !config.material_balance;
        if (config.material_balance) mat.textContent = material_label(Object.values(pos));
    }
    if (!config.square_heatmap) return;
    if (heat_memo.pos !== pos) {
        let map = null;
        try { map = square_control(pos); } catch (e) { /* a placement chess.js refuses: no tint */ }
        heat_memo = {pos, map};
    }
    if (!heat_memo.map) return;
    // a background-image on the square: under the piece and the arrow overlays, clicks untouched
    for (const s of boardEl.querySelectorAll('.square-55d63')) {
        const sq = [...s.classList].map(c => c.match(/^square-([a-h][1-8])$/)).find(Boolean)?.[1];
        const tint = sq && heat_tint(heat_memo.map[sq]);
        if (tint) s.style.backgroundImage = `linear-gradient(${tint}, ${tint})`;
    }
}

// One colour per engine line (blue, green, amber, orange, purple), on both boards and as the alt-lines legend.
const LINE_COLORS = ['#0a5bd3', '#0f9d58', '#e0a400', '#e8710a', '#9333ea'];
// The forced chain has its own ramps (LINE_COLORS would mean "an alternative you could pick"), one per
// side and darkening with depth: magenta ours, teal theirs, hues used nowhere else (user call 2026-08-14).
const FORCED_COLORS_OURS   = ['#d81b8c', '#c01578', '#a81064'];
const FORCED_COLORS_THEIRS = ['#00a693', '#00907f', '#007a6b'];
// the whole-PV walk is grey for both sides: it is a revisable line, never certainty
const PV_WALK_COLOR = '#8f8f8f';

// User arrow colours (Appearance): '#rrggbb' per family, junk falls back to the default; the forced
// ramps derive their shades from the base.
const ARROW_COLOR_KEYS = ['arrow_color_line1', 'arrow_color_line2', 'arrow_color_line3',
    'arrow_color_line4', 'arrow_color_line5', 'arrow_color_forced_ours',
    'arrow_color_forced_theirs', 'arrow_color_pv_walk', 'arrow_color_threat', 'arrow_color_book',
    'arrow_color_human_reply', 'arrow_color_safety_net', 'arrow_color_tb', 'arrow_color_refute',
    'arrow_color_human_error'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
// The palette (Appearance) decides which colours count: Default = shipped, Colour-blind = config-store's
// table, Custom = the stored keys (kept under every palette, ignored only here).
function palette_color(key) {
    const p = config?.arrow_palette;
    if (p === 'colorblind') return MephistoConfig.ARROW_COLORBLIND?.[key] || '';
    return p === 'custom' ? (config[key] || '') : '';
}
function user_color(key, dflt) { const v = palette_color(key); return HEX_COLOR_RE.test(v) ? v : dflt; }
function shade_hex(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    const d = (c) => Math.max(0, Math.round(c * (1 - f)));
    return '#' + [d((n >> 16) & 255), d((n >> 8) & 255), d(n & 255)].map(c => c.toString(16).padStart(2, '0')).join('');
}
function forced_ramp(ours) {
    const base = palette_color(ours ? 'arrow_color_forced_ours' : 'arrow_color_forced_theirs');
    if (!HEX_COLOR_RE.test(base)) return ours ? FORCED_COLORS_OURS : FORCED_COLORS_THEIRS;
    return [base, shade_hex(base, 0.14), shade_hex(base, 0.28)];
}

function line_color(i) { const idx = Math.min(i, LINE_COLORS.length - 1); return user_color('arrow_color_line' + (idx + 1), LINE_COLORS[idx]); }

// Black or white, whichever reads better on an arrow-coloured badge or pill. White on every fill read
// 2.2:1 on line 3 (#e0a400), 3.1:1 on line 4, 3.2:1 on the PV walk grey and 3.5:1 on line 2; black reads
// 6.0 to 9.5:1 on those, and lines 1 and 5 keep white (6.1:1 and 5.4:1). A colour that is not '#rrggbb' keeps white.
function arrow_badge_ink(fill) {
    if (!/^#[0-9a-fA-F]{6}$/.test(fill)) return '#fff';
    return contrast_hex(fill, '#000000') > contrast_hex(fill, '#ffffff') ? '#000' : '#fff';
}

// Budgeted by depth rather than the clock? (Open-ended searches are neither.)
function searching_by_depth() {
    return config.search_mode === 'depth' && config.compute_depth > 0;
}

// How long an open-ended search (Autoplay off, Help/Manual, ponder) runs: position 61 is infinite in every
// mode. The mode is the unit; nodes are log-spaced (1M..1B). KEEP IN STEP WITH general.js's copy (the
// options page can't share a file with this content script); the ladder asserts they agree.
const ANALYSIS_LIMIT_MAX = 61;                 // the position that means "no limit"
const ANALYSIS_LIMIT_MODES = ['time', 'depth', 'nodes'];
function analysis_limit_value(mode, pos) {
    // only missing/non-numeric is No Limit; a stored 0 clamps to 1 like the slider thumb
    const n = pos == null || pos === '' ? NaN : Number(pos);
    const p = Math.max(1, Math.min(ANALYSIS_LIMIT_MAX, Math.round(Number.isNaN(n) ? ANALYSIS_LIMIT_MAX : n)));
    if (p >= ANALYSIS_LIMIT_MAX) return null;  // infinite
    if (mode === 'depth') return p;                       // plies, 1-60
    if (mode === 'nodes') {                               // 1e6 .. 1e9, log-spaced over 1-60
        return Math.round(1e6 * Math.pow(1000, (p - 1) / 59));
    }
    return p * 1000;                                      // time: 1-60 seconds, in ms
}

// The `go` arguments for an analysis search, or null when it is unlimited (`go infinite`).
function analysis_go_args() {
    const v = analysis_limit_value(config.analysis_limit_mode, config.analysis_limit);
    if (v == null) return null;
    if (config.analysis_limit_mode === 'depth') return `depth ${v}`;
    if (config.analysis_limit_mode === 'nodes') return `nodes ${v}`;
    return `movetime ${v}`;
}

// the shared stepper's range and step per mode (25 is a nudge in ms, nonsense in plies)
const SEARCH_BOUNDS = {
    time:  {key: 'compute_time',  min: 50, max: 30000, step: 25},
    depth: {key: 'compute_depth', min: 1,  max: 60,    step: 1},
};

function apply_search_mode_ui() {
    const sel = PANEL_ROOT.getElementById('qs_search_mode');
    const box = PANEL_ROOT.getElementById('qs_search');
    if (!box) return;
    const b = SEARCH_BOUNDS[config.search_mode] || SEARCH_BOUNDS.time;
    if (sel) sel.value = config.search_mode;
    box.min = b.min; box.max = b.max; box.step = b.step;
    box.value = config[b.key];
}

// pv is a space-joined string from WASM engines, a list from the native hosts (python-chess)
function pv_moves(pv) {
    return Array.isArray(pv) ? pv.map(String) : (pv || '').split(' ');
}

// for innerHTML: notate() and san_preview() pass unparseable engine text through verbatim
const esc_html = (s) => String(s ?? '').replace(/[&<>"']/g,
    (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);

// One move in the configured notation (everything human-readable goes through here or san_preview).
// SAN needs the from-position, so no fen or a parse failure gives UCI, never an empty string.
function notate(fen, uci) {
    if (!uci || typeof uci !== 'string') return uci || '';
    if (config.move_notation === 'uci' || !fen) return uci;
    return chess_memoized(`not|${config.variant}|${fen}|${uci}`, () => {   // see move_possible_here
        try {
            const mv = new Chess(config.variant, fen)
                .move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            return mv?.san || uci;
        } catch (e) {
            return uci;
        }
    });
}

// first few moves of a UCI pv, in the configured notation, for the alternative-lines panel
function san_preview(fen, pv, plies = 6) {
    const ucis = pv_moves(pv).slice(0, plies);
    if (config.move_notation === 'uci') return ucis.join(' ');
    return chess_memoized(`san|${config.variant}|${fen}|${ucis.join(' ')}`, () => {   // see move_possible_here
        try {
            const chess = new Chess(config.variant, fen);
            return ucis.map(u => chess.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4]}).san).join(' ');
        } catch (e) {
            return ucis.join(' '); // variant/parse hiccup -> raw UCI is still useful
        }
    });
}

// The one-line status when there are no book rows, in the panel's language. The background's raw error
// ('TypeError: Failed to fetch', 'lichess cooling down', the 401 hint) is English and stays in the console.
function explorer_note() {
    if (!explorer_error) return i18n('panel.explorer_out_of_book', 'Out of book');
    if (explorer_error_kind === 'token') return i18n('panel.explorer_needs_token', 'Explorer needs a Lichess API token');
    const why = explorer_error_kind === 'rate' ? i18n('panel.explorer_why_rate', 'Lichess rate limit')
        : explorer_error_kind === 'timeout' ? i18n('panel.explorer_why_timeout', 'timed out')
        : explorer_error_kind === 'offline' ? i18n('panel.explorer_why_offline', 'no connection')
        : /^HTTP \d+/.exec(explorer_error)?.[0] || '';   // a status code reads the same in every language
    return why ? i18n('panel.explorer_unavailable_why', 'Explorer unavailable ({reason})', {reason: why})
        : i18n('panel.explorer_unavailable', 'Explorer unavailable');
}

// The explorer overlay: opening name and most-played replies with W/D/L; it never decides anything.
function render_explorer() {
    const panel = PANEL_ROOT.getElementById('book-lines');
    if (!panel) return;
    const show = config.explorer && (explorer_data?.moves?.length || explorer_error || explorer_out_of_book);
    panel.style.display = show ? '' : 'none';
    // grow/shrink the fixed-size panel box to match: a status alone is one row, not the 6-row book block
    apply_explorer(!show ? false : explorer_data?.moves?.length ? 'book' : 'note');
    panel.onclick = null;
    if (!show) { panel.innerHTML = ''; return; }
    if (!explorer_data?.moves?.length) { // say WHY there is no book data
        // one nowrap row: the title carries a line cut short, and the token line opens Settings, where the
        // fix is (the old 401 hint named the path in ~1000px of text the 368px box cut at "API tok")
        const note = esc_html(explorer_note());
        if (explorer_error_kind === 'token') {
            const path = [i18n('nav.settings', 'Settings'), i18n('set.sec.beyond_the_engine', 'Beyond the engine'),
                i18n('set.lichess_token', 'Lichess API token')].join(' > ');
            panel.innerHTML = `<div class="bk-opening bk-note bk-link" title="${note}: ${esc_html(path)}">${note}</div>`;
            panel.onclick = () => chrome.runtime.sendMessage({openOptions: true});
        } else panel.innerHTML = `<div class="bk-opening bk-note" title="${note}">${note}</div>`;
        return;
    }
    // another position's rows: keep the box size, show nothing (and no arrows) until this answer lands
    if (explorer_wanted != null && explorer_data.fen !== explorer_wanted) {
        panel.innerHTML = '<div class="bk-opening">&hellip;</div>';
        return;
    }
    // the explorer's JSON is escaped and its counts forced to numbers: this panel sits in the site's page
    const rows = [];
    if (explorer_data.opening?.name) {
        const eco = explorer_data.opening.eco ? `${esc_html(explorer_data.opening.eco)} ` : '';
        const name = `${eco}${esc_html(explorer_data.opening.name)}`;   // a long name is cut with an ellipsis: hover reads it
        rows.push(`<div class="bk-opening" title="${name}">${name}</div>`);
    }
    const moves = [];
    for (const m of explorer_data.moves.slice(0, 5)) {
        const w = Number(m.white) || 0, d = Number(m.draws) || 0, b = Number(m.black) || 0, n = w + d + b;
        if (!n) continue;
        // the running total is rounded, not each share: 1/1/1 games read 33/33/33%, a sum of 99. This
        // way the three sum to 100, each within 1 of its true share, and a share with no games stays 0.
        const upToW = Math.round(100 * w / n), upToD = Math.round(100 * (w + d) / n);
        // the configured notation, as the lines above (the explorer sends both; castling uci is the king's step)
        const mv = (config.move_notation === 'uci' && m.uci) ? m.uci : m.san;
        moves.push(`<div class="bk-line"><b>${esc_html(mv)}</b> ` +
            `<span class="bk-pct">${upToW}/${upToD - upToW}/${100 - upToD}%</span> ` +
            `<span class="bk-pct">(${group_digits(n)})</span></div>`);
    }
    // W/D/L is White's side, as the database reports it: without this header a Black player read the
    // first number as their own score. The empty cell is the move column's width, so it sits over the %.
    if (moves.length) rows.push(`<div class="bk-head"><span class="bk-san"></span> ` +
        `${esc_html(i18n('panel.col_book', 'White / Draw / Black (games)'))}</div>`);
    panel.innerHTML = rows.concat(moves).join('');
    draw_book_moves();
}

// The panel is a fixed-size box the content script scales: the overlay needs it enlarged (see setPanelBook).
// mode: false, 'book' (heading + 5 moves) or 'note' (the one-line Out of book / unavailable status, which
// held the whole 132px book block open, about 105px of it empty, for the rest of every game).
function apply_explorer(mode) {
    const body = panel_body();
    body?.classList.toggle('mephisto-book', mode === 'book');
    body?.classList.toggle('mephisto-book-note', mode === 'note');
    self.MephistoContent?.setPanelBook?.(mode || false);
}

// one row per engine line under the board when Multi Lines > 1
function render_alt_lines() {
    const panel = PANEL_ROOT.getElementById('alt-lines');
    if (!panel) return;
    if (config.multiple_lines <= 1) {
        panel.style.display = 'none';
        return;
    }
    panel.style.display = '';
    const rows = [];
    for (let i = 0; i < config.multiple_lines; i++) {
        const line = last_eval.lines?.[i];
        if (!line || !line.pv) continue;
        // Maia puts one eval on every line, so show its move probability instead (`maiaprob`, 1/10000
        // of ALL legal moves, so the lines can sum to under 100).
        const evalTxt = (line.maiaprob != null) ? `${fmt_num(line.maiaprob / 100, 1)}%`
            : ('mate' in line) ? `#${line.mate}` : pawns_text(line.score);
        // the line's arrow colour as a chip before the eval (--line); the digits stay in the text colour,
        // as the arrow colours as text were 2.2:1 (amber on white) to 3.5:1, under WCAG's 4.5:1. Then the
        // move itself, then six dimmed plies of continuation
        const sans = san_preview(last_eval.fen, line.pv, 7).split(' ').filter(Boolean);
        const head = sans[0] || '';
        const cont = sans.slice(1).join(' ');
        rows.push(`<div class="alt-line"><span class="alt-eval" style="--line:${line_color(i)}">${evalTxt}</span> ` +
            `<span class="alt-moves">${esc_html(head)}</span>` +
            (cont ? ` <span class="alt-cont">${esc_html(cont)}</span>` : '') + `</div>`);
    }
    // say whether the column is an eval or a probability
    const human = (last_eval.lines || []).some(l => l && l.maiaprob != null);
    const head = rows.length
        ? `<div class="alt-head">${human ? i18n('panel.col_prob', 'Probability') : i18n('panel.col_eval', 'Eval')}</div>`
        : '';
    panel.innerHTML = head + rows.join('');
}

// Fairy ignores an unknown UCI_Variant and answers standard chess: say so in the status line. The
// consequence comes first: the floating panel's title bar ellipsizes the line (277 px, about 50 characters,
// at a 1280 px window).
function note_unsupported_variant(name) {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (el) {
        el.classList.add('unsupported');
        show_detection(el, i18n('panel.msg.variant_unsupported', 'Analysed as standard chess: this engine has no {name}', {name: variant_label(name)}));
    }
}

// The dropdown's own label for a variant id (the engine reports the raw UCI id, "kingofthehill"), rather
// than a second name map to keep in sync.
function variant_label(v) {
    const opt = [...(PANEL_ROOT.getElementById('qs_variant')?.options || [])].find(o => o.value === v);
    return opt ? opt.innerText : v;
}

// The status line, with the full text as its tooltip: in the floating panel's title bar it is one
// ellipsized line, and nothing else could show the cut-off end.
function show_detection(el, text) {
    el.innerText = text;
    el.title = text;
}

// First-use net downloads (model-fetch.js) report `info string mephisto-download <file> <got> <total>`;
// without this a 98 MB download reads as a stuck loading bar.
function download_progress_text(message) {
    const m = /^info string mephisto-download (\S+) (\d+) (\d+)$/.exec(typeof message === 'string' ? message : '');
    if (!m) return null;
    const got = Number(m[2]), total = Number(m[3]);
    return i18n('panel.msg.downloading_net', 'Downloading {file}: {pct}% of {mb} MB (first use only)',
        {file: m[1], pct: total ? Math.floor(100 * got / total) : 0, mb: fmt_num(total / 1e6, 1)});
}

// Paint once per frame, not per line (a mate-in-one sends 245 lines in 50 ms). Lines are still parsed
// in order on arrival; only drawing waits, and a bestmove flushes it first.
const LINE_PAINT_MS = 16;
let line_paint_timer = null, line_paint_fen = null;
function schedule_line_paint() {
    line_paint_fen = last_eval.fen;
    if (line_paint_timer == null) line_paint_timer = setTimeout(flush_line_paint, LINE_PAINT_MS);
}
function flush_line_paint() {
    if (line_paint_timer == null) return;
    clearTimeout(line_paint_timer);
    line_paint_timer = null;
    // the position moved on while this waited
    if (line_paint_fen !== last_eval.fen) return;
    paint_lines();
}
// The painting half of the `info depth` handler (see schedule_line_paint).
function paint_lines() {
    const first = last_eval.lines?.[0];
    if (first?.pv) {
        // this depth's best move from depth 1 on, as on_native_info does
        const arr = first.pv.split(' ');
        on_engine_best_move(arr[0], arr[1]);
        on_engine_evaluation(last_eval);
    }
    if ((last_eval.lines || []).some((l, i) => i > 0 && l)) {
        render_alt_lines(); // alternative lines land after the pv-1 reset
        refresh_human_error(false);   // display only; before draw_moves so a new pick is drawn in this pass
        // redraw the arrows: line 1 cleared the line array, so only one arrow would show
        if (!config.simon_says_mode) draw_moves();
        // the safety net's verdict too: the other lines did not exist yet in the pv-1 branch
        if (config.safety_net) { draw_safety_net(); update_best_move_suffix(); }
    }
}

// The HTTP Remote Engine and the native engines share one request/response shape and the remote branch.
function on_engine_response(message) {
    console.log('on_engine_response', message);
    if (typeof message === 'string' && message.startsWith('info string mephisto-unsupported-variant')) {
        return note_unsupported_variant(message.split(' ').pop());
    }
    // A starting engine answers stops late (a cold 98.5 MB download): writing them off took the zero-node
    // `bestmove a2a3` as the answer (1.a3 on 3 of 3 fresh profiles). Every `info string` restarts the clock.
    if (pending_stops > 0 && typeof message === 'string' && message.startsWith('info string')) stop_charged_at = Date.now();
    const download = download_progress_text(message);
    if (download) {
        last_info_at = Date.now();   // a download is not a silent engine (revive_if_engine_silent)
        return update_best_move(download);
    }
    if (is_remote()) {
        last_eval = Object.assign(last_eval, message);
        on_engine_evaluation(last_eval);
        on_engine_best_move(last_eval.bestmove, last_eval.threat, true);
        refresh_human_error(true);   // after the move decision, so display work can never delay a move
        return;
    }

    if (pending_stops > 0) {
        // Output of an abandoned search: one bestmove settles one owed stop. search_active stays set (the
        // new `go` is usually out already); only a one-pass engine, which may emit nothing for a failed pass,
        // clears it, or its off-by-one would eat every later bestmove.
        if (message.startsWith('bestmove')) {
            pending_stops--;
            if (is_one_pass() && --one_pass_owed <= 0) { one_pass_owed = 0; search_active = false; }
            return;
        }
        // the flush is not coming (see STOP_FLUSH_MS)
        if (Date.now() - stop_charged_at > STOP_FLUSH_MS) {
            console.warn(`Mephisto: ${pending_stops} stop(s) never flushed - resuming engine output`);
            pending_stops = 0;
            one_pass_owed = 0;
        } else {
            return;
        }
    }

    last_info_at = Date.now();   // the panel is HEARING the engine (see search_state for why)
    // which net actually answered: engines announce it on load, the offscreen host on fetch
    if (message.startsWith('info string')) {
        const net = /\b((?:nn-[0-9a-f]+|[\w.-]+)\.(?:nnue|onnx))\b/.exec(message);
        if (net) { engine_net_seen = net[1]; update_engine_id(); }
    }
    revive_attempts = 0;         // whatever revived it worked
    if (message.includes('lowerbound') || message.includes('upperbound') || message.includes('currmove')) {
        return;
    } else if (message.startsWith('bestmove')) {
        search_active = false;
        one_pass_owed = 0;
        const [, best, , threat] = message.split(' ');
        flush_line_paint();   // the move decision sees every line painted
        decide_move(best, threat);
        refresh_human_error(true);   // after the move decision, so display work can never delay a move
        // an engine-advice bench deferred by a running search runs now (POPUP4-4)
        if (advice_nps && advice_nps.length >= ENGINE_ADVICE_SAMPLES) {
            setTimeout(() => { if (!search_active) maybe_advise_engine(); }, 0);
        }
    } else if (message.startsWith('info depth')) {
        const lineInfo = {};
        const tokens = message.split(' ').slice(1);
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token === 'score') {
                lineInfo.rawScore = `${tokens[i + 1]} ${tokens[i + 2]}`;
                i += 2;
            } else if (token === 'wdl') {
                // permille from the side to move; normalized to [white, draw, black]
                const w = parseInt(tokens[i + 1]), d = parseInt(tokens[i + 2]), l = parseInt(tokens[i + 3]);
                lineInfo.wdl = (turn === 'w') ? [w, d, l] : [l, d, w];
                i += 3;
            } else if (token === 'pv') {
                lineInfo.move = tokens[i + 1];
                lineInfo[token] = tokens.slice(i + 1).join(' ');
                break;
            } else {
                const num = parseInt(tokens[i + 1]);
                lineInfo[token] = isNaN(num) ? tokens[i + 1] : num;
                i++;
            }
        }

        // A frame with no line (depth 0 at a finished position, an empty MultiPV placeholder) is not a line.
        if (!lineInfo.pv || !lineInfo.rawScore) return;
        const scoreNumber = Number(lineInfo.rawScore.substring(lineInfo.rawScore.indexOf(' ') + 1));
        const scoreType = lineInfo.rawScore.includes('cp') ? 'score' : 'mate';
        lineInfo[scoreType] = (turn === 'w' ? 1 : -1) * scoreNumber;

        const pvIdx = (lineInfo.multipv - 1) || 0;
        // premove: track each line's reply stability across the certification depths
        if (config.premove && lineInfo.pv && pvIdx < premove_lines && Number.isInteger(lineInfo.depth)) {
            const [pred, reply] = lineInfo.pv.split(' ');
            const line = premove_tracker.lines[pvIdx] || (premove_tracker.lines[pvIdx] = {});
            line.pvFull = pv_moves(lineInfo.pv);   // for the deep premove chain
            if (lineInfo.depth === premove_cert_prev()) line.dPrev = `${pred} ${reply}`;
            if (lineInfo.depth === premove_cert_last()) line.dLast = `${pred} ${reply}`;
            Object.assign(line, {latest: `${pred} ${reply}`, pred, reply, depth: lineInfo.depth});
            if (pvIdx === 0) maybe_premove_forced_reply(line);
            if (pvIdx === 0) maia2_kick(line); // Maia lines have no reply; ask the net for ours
        }
        // every line's shallow-depth score, for Humanize's hidden errors
        if (lineInfo.depth === HZ_SHALLOW_DEPTH && last_eval.shallow && lineInfo.move) last_eval.shallow.set(lineInfo.move, line_cp_ours(lineInfo));
        last_eval.activeLines = Math.max(last_eval.activeLines, lineInfo.multipv);
        if (pvIdx === 0) last_eval.lines = new Array(config.multiple_lines);
        last_eval.lines[pvIdx] = lineInfo;
        schedule_line_paint();
    }

    if (is_calculating) {
        prog++;
        PANEL_ROOT.getElementById('progBar')?.setAttribute('value', `${Math.round(100 * (1 - Math.exp(-prog / 30)))}`);
    }
}

// A second opinion where the page publishes one: scraping bugs give a wrong but LEGAL position (missing ep
// square, castling rights, a torn read) that only an independent source exposes. Read straight from the
// page DOM, best-effort, warn-only. Placement only: counters and side-to-move legitimately differ.
const FEN_PLACEMENT_RE = /((?:[pnbrqkPNBRQK1-8]{1,8}\/){7}[pnbrqkPNBRQK1-8]{1,8})/;
let last_crosscheck_warn = 0;

function page_published_placement() {
    try {
        // lichess keeps the live FEN in a copyable input, some pages in a data attribute; any placement will do
        const el = document.querySelector('input.copyable[value*="/"], input[name="fen"], [data-fen]');
        const m = FEN_PLACEMENT_RE.exec(el?.value || el?.getAttribute?.('data-fen') || '');
        return m ? m[1] : null;
    } catch (e) {
        return null;
    }
}

function cross_check_position(fen) {
    try {
        const ours = (fen || '').split(' ')[0];
        // ours must look like a placement, or the warning would report garbage (is_legal_position catches that)
        if (!ours || !FEN_PLACEMENT_RE.test(ours)) return;
        const theirs = page_published_placement();
        if (!theirs || theirs === ours) return;
        if (Date.now() - last_crosscheck_warn < 5000) return; // one complaint per position, not per poll
        last_crosscheck_warn = Date.now();
        console.warn('Mephisto: the position we reconstructed disagrees with the one the page publishes.\n' +
            `  ours: ${ours}\n  page: ${theirs}\n` +
            '  The page is more likely right -- re-detect, or report this with both strings.');
    } catch (e) { /* a diagnostic must never break the move path */ }
}

// WHY a scraped position was refused: piece counts that break STANDARD chess usually mean an untold variant;
// anything else is usually a half-rendered read that fixes itself.
function illegal_scrape_reason(fen) {
    const placement = String(fen).split(' ')[0];
    const count = (re) => (placement.match(re) || []).length;
    const variantish = (!config.variant || config.variant === 'chess')
        && (count(/P/g) > 8 || count(/p/g) > 8 || count(/K/g) !== 1 || count(/k/g) !== 1);
    // the control names come from their own keys, so the hint matches the labels the user sees
    return variantish
        ? i18n('panel.msg.illegal_variant', 'That position is not legal in standard chess - if this is a variant game, set {variant} in the {tab} tab (or press ↻ beside it).',
            {variant: i18n('panel.variant', 'Variant'), tab: i18n('panel.tab_engine', 'Engine')})
        : i18n('panel.msg.illegal_position', 'The position read off the board was not legal, so it was not analysed. A half-drawn board usually fixes itself on the next move.');
}

// The content script's reason for a move it did not play ({key, text, vars}, see dropMove), in the
// panel's language: it has no locale of its own. A plain string is shown as it is.
function move_dropped_text(reason) {
    if (typeof reason === 'string') return reason;
    if (!reason || !reason.key) return '';
    const vars = Object.assign({}, reason.vars);
    const piece = {p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king'}[String(vars.piece || '').toLowerCase()];
    if (piece) vars.piece = i18n('piece.' + piece, piece[0].toUpperCase() + piece.slice(1));
    return i18n(reason.key, reason.text || '', vars);
}

function is_legal_position(fen) {
    let chess;
    try {
        chess = new Chess(config.variant, fen);
    } catch (e) {
        return false;
    }
    // Piece counts, standard chess and Chess960 (same material; Horde has 36 pawns): the WASM Stockfish rejects
    // >32 pieces and its input stays wedged for the life of the offscreen document.
    if (!config.variant || config.variant === 'chess' || config.variant === 'fischerandom') {
        const placement = fen.split(' ')[0];
        const count = (re) => (placement.match(re) || []).length;
        if (count(/[PNBRQK]/g) > 16 || count(/[pnbrqk]/g) > 16) return false;
        if (count(/P/g) > 8 || count(/p/g) > 8) return false;
        if (count(/K/g) !== 1 || count(/k/g) !== 1) return false;
    }
    // strict legality for standard/960 only; other variants have their own rules (no king in antichess/horde)
    if (config.variant === 'chess' || config.variant === 'fischerandom') {
        if (chess._kings.w === -1 || chess._kings.b === -1) {
            return false; // a missing king crashes the wasm engine (OOB)
        }
        const opponent = (chess.turn() === 'w') ? 'b' : 'w';
        if (chess._isKingAttacked(opponent)) {
            return false; // side-not-to-move in check => its king is capturable (engine OOB)
        }
        const ranks = fen.split(' ')[0].split('/');
        if (/[pP]/.test(ranks[0]) || /[pP]/.test(ranks[7])) {
            return false; // pawns cannot stand on the back ranks
        }
    }
    // A castling right with no king or rook behind it is a corrupt FEN: the WASM Stockfish never answers it.
    // Standard chess only (in 960 the rook is not on a corner).
    if (config.variant === 'chess') {
        const CASTLE_HOME = {K: ['e1', 'h1', 'w'], Q: ['e1', 'a1', 'w'],
                             k: ['e8', 'h8', 'b'], q: ['e8', 'a8', 'b']};
        for (const right of (fen.split(' ')[2] || '-')) {
            if (right === '-') continue;
            const home = CASTLE_HOME[right];
            if (!home) return false; // not a castling character
            const [kingSq, rookSq, color] = home;
            const king = chess.get(kingSq), rook = chess.get(rookSq);
            if (!king || king.type !== 'k' || king.color !== color) return false;
            if (!rook || rook.type !== 'r' || rook.color !== color) return false;
        }
    }
    return true;
}

// Premove certification window. While the opponent thinks we certify a reply to their PREDICTED move;
// it fires only if the new position is exactly the predicted one. A pair is trusted once identical at
// depth N-1, N and the latest depth. N = 14 was measured (pairs stable at 6-10 still flipped by 14);
// it used to be a dial, and lowering it only armed premoves the engine went on to abandon.
const PREMOVE_CERT_DEPTH = 14;
function premove_cert_last() { return PREMOVE_CERT_DEPTH; }
function premove_cert_prev() { return premove_cert_last() - 1; }

// shared by both `info depth` parsers (WASM and native) so the gates cannot drift
function premove_certified(line) {
    if (!line) return false;
    // a line with no reply never certifies (Maia's one-move pv; consumers assume line.reply is playable)
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(line.reply ?? '')) return false;
    // Maia second inference: no depth window to stabilize; all safety is premove_is_safe's
    if (line.maia2) return true;
    // The opponent's ONLY legal move is a rules fact, so the pair needn't be stable, but our reply is a
    // judgement and must reach the first checkpoint. Not in Crazyhouse (chess.js lists no drops).
    if (line.pred && premove_tracker.fen && config.variant !== 'crazyhouse') {
        try {
            const c = new Chess(config.variant, premove_tracker.fen);
            const legal = c.moves({verbose: true});
            if (legal.length === 1) {
                const only = `${legal[0].from}${legal[0].to}${legal[0].promotion || ''}`;
                if (only === line.pred) return line.depth >= premove_cert_prev();
            }
        } catch (e) { /* unparseable variant: the depth window decides */ }
    }
    return line.depth >= premove_cert_last()
        && !!line.dPrev && line.dPrev === line.dLast && line.dPrev === line.latest;
}

// Final gate before any premove reply is clicked: it must move OUR piece, and on our turn be legal now
// (a stale chain once clicked the opponent's move and got stuck).
function premove_reply_playable(fen, uci) {
    // Crazyhouse drop (N@d5): own turn only, empty square, no pawn on rank 1/8 (this chess.js allows both);
    // the content script checks the pocket.
    if (/^[PNBRQ]@[a-h][1-8]$/.test(uci ?? '')) {
        if (config.variant !== 'crazyhouse') return false;
        try {
            const our = (our_side() === 'white') ? 'w' : 'b';
            const to = uci.slice(2, 4), chess = new Chess(config.variant, fen);
            if (fen.split(' ')[1] !== our || chess.get(to)) return false;
            if (uci[0] === 'P' && /[18]$/.test(to)) return false;
            return !!chess.move(uci);
        } catch (e) { return false; }
    }
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci ?? '')) return false;
    try {
        const chess = new Chess(config.variant, fen);
        const our = (our_side() === 'white') ? 'w' : 'b';
        const piece = chess.get(uci.slice(0, 2));
        if (!piece || piece.color !== our) return false;
        if (fen.split(' ')[1] === our) {                 // our turn: legal now
            chess.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        }
        return true;
    } catch (e) {
        return false;
    }
}

// A physical premove is SAFE when the reply can't be legal after any opponent move but the predicted one
// (forced, or bound to it): the site cancels an illegal premove, so it can't fire in a wrong position.
function premove_is_safe(fen, pred, reply) {
    const [from, to, promotion] = [reply.slice(0, 2), reply.slice(2, 4), reply[4]];
    // never in Crazyhouse: this chess.js lists no drops, so a blocking drop was never tried
    if (config.variant === 'crazyhouse') return false;
    // the reply must be legal in the position it was meant for (one for another position passed as "bound")
    try {
        const meant = new Chess(config.variant, fen);
        meant.move({from: pred.slice(0, 2), to: pred.slice(2, 4), promotion: pred[4]});
        meant.move({from, to, promotion});
    } catch (e) {
        return false;
    }
    let others;
    try {
        others = new Chess(config.variant, fen).moves({verbose: true});
    } catch (e) {
        return false;
    }
    for (const move of others) {
        if (`${move.from}${move.to}${move.promotion || ''}` === pred) continue;
        try {
            const after = new Chess(config.variant, fen);
            after.move({from: move.from, to: move.to, promotion: move.promotion});
            after.move({from, to, promotion});
            return false; // also legal after another opponent move
        } catch (e) {
            // illegal after this move: the site would cancel the premove
        }
    }
    return true;
}

// With Humanize on, a premove fires only where a human's would: a true recapture on the predicted capture's
// square, or a forced reply. Anything else waits for the humanized think. Unverifiable: hold.
function premove_human_reflex(fen, pred, reply) {
    try {
        const c = new Chess(config.variant, fen);
        const predMove = c.moves({verbose: true}).find(m => `${m.from}${m.to}${m.promotion || ''}` === pred);
        if (!predMove) return false;
        if (predMove.captured && reply.slice(2, 4) === pred.slice(2, 4)) return true;
        c.move({from: pred.slice(0, 2), to: pred.slice(2, 4), promotion: pred[4]});
        // forced: one legal reply (not countable in Crazyhouse, no drops listed)
        return config.variant !== 'crazyhouse' && c.moves().length === 1;
    } catch (e) {
        return false;
    }
}

// Don't wait for the opponent when waiting can't help: queue the certified reply as a real site
// premove whenever premove_is_safe says it can't misfire.
function maybe_premove_forced_reply(line) {
    if (premove_tracker.premoved || !config.autoplay) return;
    const underpromotion = (m) => /^[a-h][1-8][a-h][1-8][rbn]$/.test(m ?? '');
    // taketaketake premoves are on (its board has its own premove system); if the queen blunder recurs, gate on 'tt'
    if (config.help_mode || config.puzzle_mode || config.simon_says_mode || config.manual_mode) return;
    if (!premove_certified(line)) return;   // which also proves line.reply is a move
    // Never an UNDERPROMOTION as a premove: lichess queens every premove by default ("Promote to Queen
    // automatically: When premoving") and opens no picker. It is played on our turn, through the picker.
    if (underpromotion(line.reply)) return;
    const mover = (premove_tracker.fen.split(' ')[1] === 'w') ? 'white' : 'black';
    if (mover === our_side()) return; // only on the opponent's move
    if (premove_tracker.safe === undefined) {
        // cached per position (certification pins one (pred, reply) pair)
        premove_tracker.safe = premove_is_safe(premove_tracker.fen, line.pred, line.reply);
    }
    if (!premove_tracker.safe) return;
    // the book or tablebase plays the position after the prediction, not this reply (PLAYA-2)
    try {
        const after = new Chess(config.variant, premove_tracker.fen);
        after.move({from: line.pred.slice(0, 2), to: line.pred.slice(2, 4), promotion: line.pred[4]});
        if (premove_yields_to_book(after.fen())) return;
    } catch (e) { return; }
    if (config.humanize && !premove_human_reflex(premove_tracker.fen, line.pred, line.reply)) return;
    premove_tracker.premoved = true;
    // Deep premove: chess.com only (lichess replaces a queued premove). Same certainty rule as the forced
    // lines; Premove Plies caps how many of ours queue.
    const deepOk = detected_prefix === 'cc' && (!config.variant || config.variant === 'chess');
    const chain = (deepOk && config.premove_plies >= 2)
        ? forced_premove_moves(premove_tracker.fen,
                               line.pvFull || [line.pred, line.reply], config.premove_plies)
        : [];
    // a later underpromotion in the chain ends it, for the same reason as above
    const promo = chain.findIndex(underpromotion);
    if (promo >= 0) chain.length = promo;
    // the chain must start with the certified reply, or the pv and tracker disagree
    if (chain.length > 1 && chain[0] === line.reply) {
        console.log(`Premove: forced ${chain.length}-deep chain -- queueing`, chain.join(' '));
        request_double_premove(chain);
    } else {
        console.log('Premove: reply cannot misfire (forced/bound to predicted move) -- premoving', line.reply);
        request_automove(line.reply);
    }
}

// The whole forced chain: walk the engine's line while the opponent has exactly ONE legal move (a rules
// fact, never a judgement the search can revise). Our plies come from the line; their first real choice
// ends it, so everything drawn is certain given our own choices (user call 2026-08-14).
let forced_chain_key = null, forced_chain_memo = [];
let pv_walk_key = null, pv_walk_memo = [];

// Memoized: the same line arrives many times as the search deepens (320 ms of a 45 s game).
// usFirst: is the side to move OURS? On the opponent's turn ply 0 is their predicted move.
function forced_chain(fen, pv, maxPlies, usFirst = true) {
    return chess_memoized(`fc|${config.variant}|${fen}|${Array.isArray(pv) ? pv.join(' ') : pv}|${maxPlies}|${usFirst ? 1 : 0}`,
                          () => forced_chain_now(fen, pv, maxPlies, usFirst));
}

function forced_chain_now(fen, pv, maxPlies, usFirst = true) {
    const out = [];
    if (!Number.isFinite(maxPlies) || maxPlies <= 0) return out;
    // standard chess only: chess.js lists no drops, so "one legal move" would be a gap, not a rule (960 is fine)
    if (config.variant && config.variant !== 'chess') return out;
    try {
        const c = new Chess(config.variant, fen);
        const line = pv_moves(pv).filter(Boolean);
        for (let i = 0; i < maxPlies; i++) {
            const legal = c.moves({verbose: true});
            if (!legal.length) break;
            const ours = ((i % 2) === 0) === usFirst;
            let uci;
            if (legal.length === 1) {
                const m = legal[0];
                uci = `${m.from}${m.to}${m.promotion || ''}`;     // forced
            } else if (ours && i < line.length) {
                uci = line[i];                                    // our choice: the engine's
            } else {
                break;   // their choice ends the chain
            }
            // chess.js throws on an illegal move; plies already walked stay valid
            let rec = null;
            try { rec = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]}); } catch (e) { /* pv/board disagree */ }
            if (!rec) break;
            out.push({uci, forced: legal.length === 1, ply: i, ours});
        }
    } catch (e) {
        return out;
    }
    return out;
}

// Our premove-able moves while the opponent stays forced (fen: THEIR side to move), up to maxOurs. Their
// plies must be their only move AND match the pv, or the whole chain is distrusted.
function forced_premove_moves(fen, pv, maxOurs) {
    const ours = [];
    if (!Number.isFinite(maxOurs) || maxOurs <= 0) return ours;
    try {
        const c = new Chess(config.variant, fen);
        const line = pv_moves(pv).filter(Boolean);
        for (let i = 0; ; i++) {
            const legal = c.moves({verbose: true});
            const theirs = (i % 2) === 0;
            let uci;
            if (theirs) {
                if (legal.length !== 1) break;                     // their real choice ends certainty
                const m = legal[0];
                uci = `${m.from}${m.to}${m.promotion || ''}`;
                if (line[i] && line[i] !== uci) break;             // pv is for a different branch
            } else if (i < line.length) {
                uci = line[i];                                     // our choice: the engine's move
            } else if (legal.length === 1) {
                const m = legal[0];
                uci = `${m.from}${m.to}${m.promotion || ''}`;      // no pv left but ours is forced too
            } else {
                break;
            }
            if (!c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]})) break;
            if (!theirs) { ours.push(uci); if (ours.length >= maxOurs) break; }
        }
    } catch (e) {
        return ours;
    }
    return ours;
}

// The whole pv walk (drawn grey: every ply a suggestion), replayed by chess.js so a garbled pv never
// draws from an empty square; stops at the first ply that does not parse.
function pv_walk_moves(fen, pv, maxPlies) {
    const out = [];
    if (!Number.isFinite(maxPlies) || maxPlies <= 0) return out;
    const moves = pv_moves(pv);
    try {
        const c = new Chess(config.variant, fen);
        for (let i = 0; i < moves.length && i < maxPlies; i++) {
            const uci = moves[i];
            if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) break;
            c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]}); // throws where the line breaks
            out.push({uci, ply: i});
        }
    } catch (e) { /* first illegal ply ends the walk */ }
    return out;
}

// The book and the tablebase outrank a premove (Tablebase > Book > engine), but their answers for the
// position after the prediction can't be in yet: hold while either might answer `fen` (the position we
// would reply in), and the normal search plays it through them.
function premove_yields_to_book(fen) {
    if (!fen) return false;
    if (tablebase_enabled() && piece_count(fen) <= tablebase_max_men()) return true;
    if (config.puzzle_mode) return false;
    if (player_book_at(fen)) return true;
    if (!config.book_play || (config.variant && config.variant !== 'chess')) return false;
    if (!own_book_absent && own_book?.moves?.length) return true;
    return explorer_enabled() && !explorer_out_of_book;
}

function premove_instant_reply(new_fen, new_moves) {
    if (!config.premove || !config.autoplay) return null;
    if (config.help_mode || config.puzzle_mode || config.simon_says_mode || config.manual_mode) return null;
    if (premove_yields_to_book(new_fen)) return null;
    if (premove_tracker.premoved) return null; // already queued as a site premove
    if (!premove_tracker.fen || premove_tracker.fen !== last_eval.fen) return null;
    const mover = (new_fen.split(' ')[1] === 'w') ? 'white' : 'black';
    if (mover !== our_side()) return null;
    let certified = 0;
    for (let idx = 0; idx < premove_lines; idx++) {
        const line = premove_tracker.lines[idx];
        if (!premove_certified(line)) continue;   // which also proves line.reply is a move
        certified++;
        // match the exact MOVE (fen reconstruction proved fragile); Humanize holds non-reflex replies
        const held = config.humanize && !premove_human_reflex(premove_tracker.fen, line.pred, line.reply);
        if (premove_tracker.moves && new_moves
                && new_moves === `${premove_tracker.moves} ${line.pred}`) {
            return held ? null : line.reply;
        }
        try { // no move list: apply the prediction and compare positions
            const chess = new Chess(config.variant, premove_tracker.fen);
            chess.move({from: line.pred.slice(0, 2), to: line.pred.slice(2, 4), promotion: line.pred[4]});
            if (chess.fen() === new_fen) {
                return held ? null : line.reply;
            }
        } catch (e) { /* prediction not applicable here */ }
    }
    if (certified) { // diagnostic: a certified reply the opponent's move missed
        console.log('Premove(WASM): no match for certified line(s)',
            {tracked: premove_tracker.moves, got: new_moves});
    }
    return null;
}

// Pondering: the opponent won't mirror the engine's #1, so ponder the top 5 replies (warms the TT and
// lets Premove certify any of them; the native path pushes the same MultiPV). Narrower when forcing:
// 1-2 legal moves, or a likely recapture of the piece we just moved.
function ponder_line_count(fen, lastUci) {
    try {
        const legal = new Chess(config.variant, fen).moves({verbose: true});
        // not in Crazyhouse: no drops listed, so a king step out of check would read as forced
        if (legal.length <= 2 && config.variant !== 'crazyhouse') return Math.max(1, legal.length);
        const ourDest = /^[a-h][1-8][a-h][1-8]/.test(lastUci || '') ? lastUci.slice(2, 4) : null;
        if (ourDest && legal.some(m => m.to === ourDest && m.captured)) return 2;
        return 5;
    } catch (e) {
        return 5;
    }
}

// Opening explorer (lichess human data): an overlay (`explorer`) and a weighted-random book move
// (`book_play`), separate so a read-out never changes play. Never on the critical path: fired on
// arrival, never awaited; an answer not in by the engine's move is skipped for that move.
const BOOK_MIN_GAMES = 20;   // drop 3-game oddities -- the move must be statistically real
const BOOK_MAX_LOSS = 40;    // cp: the engine's veto on a book move this far below its best
let explorer_wanted = null;  // the position the explorer was last asked about (request_explorer)
let explorer_data = null;    // {fen, moves:[...], opening} for the position we last looked up
let explorer_out_of_book = false; // latched per game after three empty answers in a row
let explorer_error = null;   // last lookup failure, shown in the overlay instead of drawing nothing
let explorer_error_kind = null;   // the background's class of it (token, rate, timeout, offline, http): explorer_note
const INITIAL_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
let setup_fen = null;        // a manually set position: while held, page scrapes are IGNORED
let snap_crop = null;        // the screen rect the last capture came from, for re-scanning it
// Bumped by every screen read and every cancel: a read landing after a cancel (~0.5 s, longer on first
// use) re-seeded the held position. snap_follow_tick has its own guard.
let snap_gen = 0;

// A panel reload rebuilds the panel: carry a held position across it, and ONLY across it. One global storage
// key, adopted on every boot, leaked a held position into every other tab's panel (where it blocked the live
// game) and any tab's close wiped it for the rest. In-page, popup.js survives the rebuild (one copy per tab),
// so the position waits in setup_carry; the toolbar popup's location.reload starts a new document, so
// panel_reload parks it in storage under its tab, and the reloaded popup reads it once.
const SETUP_STASH_KEY = 'setup_fen_stash';
const SETUP_STASH_MAX_AGE_MS = 10000;   // a reload that never booted (popup closed mid-reload) must not leave it behind
let setup_carry = null;
// In-page a rebuild ends in suspend, which (as the real close) clears the carry: panel_reload sets this
// one-shot so that suspend keeps it.
let panel_rebuild_pending = false;

function stash_setup_state() {
    setup_carry = setup_fen ? {fen: setup_fen, crop: snap_crop, view: setup_view, flipped: snap_flipped} : null;
}

// Toolbar popup, right before location.reload: resolves once the write is in, as storage answers in order.
function park_setup_state() {
    stash_setup_state();
    if (!setup_carry) return Promise.resolve();
    try {
        MephistoConfig.set(SETUP_STASH_KEY, JSON.stringify({...setup_carry, tab: MY_TAB_ID, at: Date.now()}));
        return chrome.storage.local.get(SETUP_STASH_KEY);
    } catch (e) { return Promise.resolve(); }   // storage unavailable: the reload loses it
}

function restore_setup_state() {
    try {
        let raw = setup_carry;
        setup_carry = null;
        if (!IS_CONTENT_SCRIPT) {
            const parked = JSON.parse(MephistoConfig.get(SETUP_STASH_KEY) || 'null');
            if (parked) MephistoConfig.remove(SETUP_STASH_KEY);   // read once
            if (parked && parked.tab === MY_TAB_ID && Date.now() - parked.at < SETUP_STASH_MAX_AGE_MS) raw = parked;
        }
        if (!raw?.fen || !is_legal_position(raw.fen)) return false;
        setup_fen = raw.fen;
        snap_crop = raw.crop || null;
        setup_view = (raw.view === 'white' || raw.view === 'black') ? raw.view : null;
        snap_flipped = !!raw.flipped;
        show_setup_fen(setup_fen);
        setup_fen_msg(() => i18n('panel.fen.restored', 'Restored the position you had set - Re-detect to follow the page again'));
        update_snap_follow_button();
        try {
            turn = setup_fen.split(' ')[1] || 'w';
            board.orientation(setup_view || (turn === 'w' ? 'white' : 'black'));
            board.position(setup_fen);
            update_turn_badge(setup_fen);
        } catch (e) { /* board not ready yet */ }
        on_new_pos(setup_fen, setup_fen, '');
        return true;
    } catch (e) {
        return false;
    }
}
let explorer_empty_streak = 0; // consecutive empty lookups; 3 = out of book

// Syzygy tablebase: at <=7 men the position is SOLVED and the hit beats any search. Probed over the
// network by the service worker (the tables are hundreds of GB). Opt-in: it tells a third party the
// position. Never on the critical path: never awaited, a late answer is skipped for that move.
const TABLEBASE_MAX_MEN = 7;   // the largest Syzygy set lichess serves (standard chess)
// atomic/antichess stop at 6: a 7-man probe answered 'unknown' and moves[0] was played as solved
const TABLEBASE_VARIANT_MEN = {chess: 7, atomic: 6, antichess: 6};
function tablebase_max_men() { return TABLEBASE_VARIANT_MEN[config?.variant || 'chess'] ?? TABLEBASE_MAX_MEN; }
let tablebase_data = null;     // {fen, category, dtz, dtm, moves:[...]} for the last position probed
let tablebase_wanted = null;   // the position last asked about

// lichess serves standard, atomic and antichess only. Not Chess960: a 960 position can carry castling
// rights Syzygy does not model.
const TABLEBASE_VARIANTS = ['chess', 'atomic', 'antichess'];

function tablebase_enabled() {
    return config.tablebase && TABLEBASE_VARIANTS.includes(config.variant || 'chess');
}

// men on the board, straight off the FEN placement field
function piece_count(fen) {
    return (fen.split(' ')[0].match(/[prnbqkPRNBQK]/g) || []).length;
}

// Fire-and-forget. Never awaited by the move path (see the note above).
function request_tablebase(fen) {
    // Only the answer for the position asked about last (answers race: a cache hit vs a 4 s probe).
    // Set before any return, so going back to an answered position drops the stray one too.
    tablebase_wanted = fen;
    if (!tablebase_enabled()) return;
    // a hidden tab makes no third-party requests, unless Background Play is playing the game
    if (document.hidden && !config.background_play) return;
    if (piece_count(fen) > tablebase_max_men()) return;
    if (tablebase_data?.fen === fen) return;
    chrome.runtime.sendMessage({tablebaseLookup: {fen, variant: config.variant || 'chess'}}, (res) => {
        if (chrome.runtime.lastError || !res || res.error || !res.moves?.length) return;
        // 'unknown': no table for it, its moves are unranked (POPUP2-1)
        if (res.category === 'unknown') return;
        if (fen !== tablebase_wanted) return;
        tablebase_data = {fen, ...res};
        console.log(`Tablebase: ${res.category} (dtz ${res.dtz}, dtm ${res.dtm}) -> ${res.moves[0].uci}`);
        // The engine answered first: rewrite the readout and redraw with the tablebase move (a move
        // already played stays played; this repairs the announcement).
        const pick = tablebase_pick(fen);
        if (pick && last_eval.fen === fen && last_eval.bestmove && last_eval.bestmove !== pick
            && move_possible_here(fen, pick)) {
            last_eval.bestmove = pick;
            const side = turn;
            update_best_move(() => to_play_best(side, notate(fen, pick)));
            render_move_reason(pick);
            draw_moves();
            return;
        }
        update_best_move_suffix();
    });
}

// 50 is the panel stepper's floor: `go movetime 0` has no time stop in Stockfish, and Autoplay stalled.
function clamp_compute_time(ms) { return Math.max(50, +ms || 0); }

// The solved move for THIS position, or null: moves[0] (lichess sorts best-first); nothing to weigh.
function tablebase_pick(fen) {
    if (!tablebase_enabled()) return null;
    if (tablebase_data?.fen !== fen) return null;
    // A WDL-only local set has no distance: forcing its moves can shuffle a win into a 50-move draw, so
    // the engine plays unless the root is drawn or a mate is on the board.
    const moves = tablebase_data.moves || [];
    const top = moves[0];
    if (tablebase_data.source === 'local' && moves.some(m => m.dtz == null && m.dtm == null)
        && !top?.checkmate && tablebase_data.category !== 'draw') return null;
    const best = top?.uci;
    return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(best ?? '') ? best : null;
}

// WHICH OF THE TWO ANSWERS GETS THE SCREEN at <=7 pieces: drawn together they were unreadable (the
// tablebase move wore line 1's blue, 2026-08-30). Display only: the tablebase still decides the move.
const TB_SHOW_MODES = ['both', 'tablebase', 'engine'];
// amber: no engine line, book, threat or PV-walk colour, so it never reads as an engine-ranked line
const TB_COLOR = '#f59e0b';
function tb_show() {
    return TB_SHOW_MODES.includes(config.tablebase_show) ? config.tablebase_show : 'both';
}
function tb_show_tb() { return tb_show() !== 'engine'; }
// the engine keeps the screen unless the tablebase owns it AND answered (else >7 men shows nothing)
function tb_show_engine(fen) { return tb_show() !== 'tablebase' || !tablebase_pick(fen ?? last_eval.fen); }

// The verdict label (the readout names the move), always from YOUR side: from the side to move it
// swung winning/losing every ply. Only the sentence changes, not the move.
const TB_FLIP = {win: 'loss', loss: 'win', 'cursed-win': 'blessed-loss', 'blessed-loss': 'cursed-win'};

function tablebase_category_for_us(category, fen) {
    const turn = String(fen || '').split(' ')[1];
    if (!turn || !category) return category;
    const theirMove = ((turn === 'w') ? 'white' : 'black') !== our_side();
    return theirMove ? (TB_FLIP[category] || category) : category;
}

function tablebase_label() {
    if (!tablebase_data || tablebase_data.fen !== last_eval.fen) return '';
    const c = tablebase_category_for_us(tablebase_data.category, tablebase_data.fen);
    // dtm = mate distance in plies (Gaviota, <=5 men) shown as mate in moves; dtz only counts plies to a
    // zeroing move. No distance at all is shown as no number ("DTZ 0" read as a zeroing move due now).
    const hasDtm = tablebase_data.dtm != null;
    const hasDtz = tablebase_data.dtz != null;
    const n = Math.abs((hasDtm ? tablebase_data.dtm : tablebase_data.dtz) ?? 0);
    const m = Math.ceil(n / 2);
    // the source: "(local)" = the user's files, nothing left this machine
    const s = tablebase_data.source === 'local' ? ' ' + i18n('panel.tb.local', '(local)')
        : tablebase_data.localNeedsAllow ? ' ' + i18n('panel.tb.local_allow', '(online: the local folder needs Re-allow in Settings)') : '';
    if (c === 'win') return (hasDtm ? i18n('panel.tb.mate', 'Tablebase: mate in {m}', {m})
                           : hasDtz ? i18n('panel.tb.win_dtz', 'Tablebase: winning, DTZ {n}', {n})
                                    : i18n('panel.tb.win', 'Tablebase: winning')) + s;
    if (c === 'loss') return (hasDtm ? i18n('panel.tb.mated', 'Tablebase: mated in {m}', {m})
                            : hasDtz ? i18n('panel.tb.loss_dtz', 'Tablebase: losing, DTZ {n}', {n})
                                     : i18n('panel.tb.loss', 'Tablebase: losing')) + s;
    if (c === 'draw') return i18n('panel.tb.draw', 'Tablebase: draw') + s;
    if (c === 'cursed-win') return (hasDtz ? i18n('panel.tb.cursed', 'Tablebase: winning, DTZ {n} (50-move drawn)', {n})
                                           : i18n('panel.tb.cursed_nodtz', 'Tablebase: winning (50-move drawn)')) + s;
    if (c === 'blessed-loss') return i18n('panel.tb.blessed', 'Tablebase: loss (50-move drawn)') + s;
    return '';
}

// --- Lichess puzzle database: opt-in by importing it. The puzzle's INTENDED move, not the engine's best,
// scores. Read through the worker (an isolated world's indexedDB is the SITE's). A hit is expanded once
// into every our-turn position of the line; leaving the line just misses and the engine plays.
let puzzle_solutions = null;   // Map(placement+stm -> our uci) for the line we last matched
let puzzle_asked = null;       // the position the last request was for (don't re-ask on every poll)

const PUZZLE_DB_SITES = ['li', 'cc'];   // sites a puzzle database can be imported for
function puzzle_db_enabled() {
    // only where a database can exist (BlitzTactics and TakeTakeTake have none; each miss is a disk read),
    // and standard chess only (the key is a bare placement)
    if (!PUZZLE_DB_SITES.includes(detected_prefix)) return false;
    return config.puzzle_mode && (!config.variant || config.variant === 'chess');
}

function puzzle_key(fen) {
    const parts = String(fen).split(' ');
    return `${parts[0]} ${parts[1] || 'w'}`;
}

// Walk the solution from the position it was stored against, recording OUR move for each our-turn
// position. Ours = the solver's side to move, not loop parity: a post-setup capture leads with THEIR
// move, and parity stalled lichess puzzles one move in. Parity remains only as the fallback.
function puzzle_expand(fen, solution) {
    const map = new Map();
    let ourSide = null;
    try { const s = our_side(); ourSide = s === 'white' ? 'w' : s === 'black' ? 'b' : null; } catch (e) { /* board not ready */ }
    try {
        const chess = new Chess(config.variant, fen);
        const moves = solution.split(' ').filter(Boolean);
        for (let i = 0; i < moves.length; i++) {
            // EVERY position goes in (theirs map to null), so membership answers "is this the puzzle in hand"
            // from the line, not from a side-to-move scrape that one bad poll could get wrong.
            const stm = chess.fen().split(' ')[1];
            const ours = ourSide ? (stm === ourSide) : (i % 2 === 0);
            map.set(puzzle_key(chess.fen()), ours ? moves[i] : null);
            const m = moves[i];
            if (!chess.move({from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) break;
        }
        // and the position the line ends on (where the board sits until the next puzzle loads)
        map.set(puzzle_key(chess.fen()), null);
    } catch (e) {
        return map; // what replayed; the rest just misses
    }
    return map;
}

// --- Puzzle Storm / Racer ship their puzzle set with the page, but re-fetching the URL returns a
// DIFFERENT RUN (the board matched none of 137 fetched puzzles), so that was reverted. The page's own
// copy exists only at load time; the document_start capture below reads that.

// --- solutions read off the page: a document_start probe captures the payload the page was already given
// (opt-in `puzzle_capture`). Checked before the database: no round trip, and it is the answer the page
// scores. Keyed by the board position after a legality replay, so another run's capture only misses.
function puzzle_capture_enabled() {
    return config.puzzle_capture && puzzle_db_enabled();   // the database's own gate: mode, site and variant
}

// The toolbar popup asks the tab (self.puzzleCaptureFor is undefined there). A hit is cached for its
// position and the solution path re-entered; a miss is not cached (the page's fetch can land later).
let puzzle_capture_remote = null;   // {key, hit} -- toolbar popup only
function ask_tab_puzzle_capture(fen) {
    const key = puzzle_key(fen);
    const ask = tabId => chrome.tabs.sendMessage(tabId, {puzzleCaptureFor: fen}, hit => {
        if (chrome.runtime.lastError || !hit?.line) return;
        puzzle_capture_remote = {key, hit};
        const w = puzzle_deferred;
        if (w && puzzle_key(w.fen) === key) { on_new_pos(w.fen, w.startFen, w.moves); return; }
        if (last_eval.fen && puzzle_key(last_eval.fen) === key) request_puzzle_solution(last_eval.fen);
    });
    if (MY_TAB_ID) return ask(MY_TAB_ID);
    chrome.tabs.query({active: true, currentWindow: true}, tabs => tabs[0]?.id && ask(tabs[0].id));
}

function try_puzzle_capture(fen) {
    if (!puzzle_capture_enabled()) return false;
    let hit = null;
    if (!IS_CONTENT_SCRIPT) {
        if (puzzle_capture_remote?.key === puzzle_key(fen)) hit = puzzle_capture_remote.hit;
        else { try { ask_tab_puzzle_capture(fen); } catch (e) { /* tab gone */ } return false; }
    }
    else try { hit = self.puzzleCaptureFor?.(fen) || null; } catch (e) { return false; }
    if (!hit?.line) return false;
    const map = puzzle_expand(fen, hit.line);
    // a line that does not fit the board gives no move for it: no answer
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(map.get(puzzle_key(fen)) ?? '')) return false;
    puzzle_solutions = map;
    // the publisher's rating rides with the captured line, shown like a database one
    puzzle_rating = (typeof hit.rating === 'number' && hit.rating > 0) ? hit.rating : null;
    puzzle_from_page = true;
    puzzle_answered = puzzle_key(fen);
    puzzle_deferred = null;
    clearTimeout(puzzle_defer_timer);
    console.log(`Puzzle: solution read from the page -- ${hit.line}`
              + (puzzle_rating ? ` (rated ${puzzle_rating})` : ''));
    update_best_move_suffix();
    return true;
}

// Fire-and-forget, exactly like the tablebase probe: the move path never awaits it.
function request_puzzle_solution(fen) {
    const show_and_play = (at = fen) => {
        if (last_eval.fen === at) {
            const pick = puzzle_pick(at);
            if (pick) show_puzzle_answer(pick);
            draw_moves();
        }
        maybe_play_puzzle_move(at);
    };
    // the page's own answer costs nothing and needs no wait, so it goes first
    if (try_puzzle_capture(fen)) { show_and_play(); return; }
    if (!puzzle_db_enabled()) return;
    if (puzzle_solutions?.has(puzzle_key(fen))) return; // covered by the line in hand
    if (puzzle_asked === puzzle_key(fen)) return;       // asked once already
    puzzle_asked = puzzle_key(fen);
    chrome.runtime.sendMessage({puzzleLookup: {fen, site: detected_prefix}}, (res) => {
        // answered either way, so no speculative search can play into a puzzle the database knows
        puzzle_answered = puzzle_key(fen);
        if (chrome.runtime.lastError || !res || res.error || !res.solution) {
            release_deferred_search(fen);
            return;
        }
        // A late answer (a cold worker) can land after the board moved on: it only counts if the position on
        // the board now, deferred or searched, is this one or further down its line. Played anyway, it
        // aborted the current search and showed the old position's move.
        const w = puzzle_deferred;
        const here = w ? w.fen : last_eval.fen;
        const line = puzzle_expand(fen, res.solution);
        if (puzzle_key(here) !== puzzle_key(fen) && !line.has(puzzle_key(here))) return;
        // a hit ends the wait too, but only for a position the line covers (or its watchdog re-enters on_new_pos)
        const ours = !!w;
        if (ours) { puzzle_deferred = null; clearTimeout(puzzle_defer_timer); }
        puzzle_solutions = line;
        puzzle_rating = res.rating ?? null;
        puzzle_from_page = false;
        console.log(`Puzzle DB: solution known -- ${res.solution}` +
                    (puzzle_rating ? ` (rated ${puzzle_rating})` : ''));
        // a panel closed while the lookup was out keeps the answer for a reopen, but shows and plays nothing
        if (!PANEL_BOOTED) return;
        update_best_move_suffix();
        // A deferred position isn't in last_eval yet, so re-enter on_new_pos (as a miss does) to record,
        // draw and play it; otherwise on_new_pos already ran and found nothing: show and play it here.
        if (ours) { on_new_pos(w.fen, w.startFen, w.moves); return; }
        show_and_play(here);
    });
}

// The position we have a definitive database answer for (hit or miss), and the search waiting on it:
// an engine move into a position the database knew fails the puzzle.
let puzzle_answered = null;
let puzzle_deferred = null;   // {fen, startFen, moves} -- re-entered once the answer lands
let puzzle_defer_timer = null;
// generous (one message, one indexed read): a worker that never answers costs a slower move, not none
const PUZZLE_LOOKUP_WAIT_MS = 1500;

function release_deferred_search(fen) {
    const w = puzzle_deferred;
    // a closed panel starts no search (a native or cloud engine would run for nobody)
    if (!PANEL_BOOTED || !w || puzzle_key(w.fen) !== puzzle_key(fen)) return;
    puzzle_deferred = null;
    clearTimeout(puzzle_defer_timer);
    console.log('Puzzle DB: no entry for this position -- searching normally');
    on_new_pos(w.fen, w.startFen, w.moves);
}

// In the held solution line? Also true for THEIR positions and the final one, where puzzle_pick is null.
function puzzle_in_line(fen) {
    return !!(puzzle_db_enabled() && puzzle_solutions?.has(puzzle_key(fen)));
}

// Our move in THIS position per the database, or null.
function puzzle_pick(fen) {
    if (!puzzle_db_enabled()) return null;
    const uci = puzzle_solutions?.get(puzzle_key(fen));
    return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci ?? '') ? uci : null;
}

// Play the known move NOW, without the engine: the whole solution is known, and hanging it off the
// bestmove handler made it depend on a search terminating. Readiness is split from the action because
// on_new_pos decides on a search first. Same safety as engine moves: ours and legal here.
function puzzle_move_ready(fen) {
    if (!config.autoplay || config.help_mode || config.manual_mode || config.simon_says_mode) return null;
    const uci = puzzle_pick(fen);
    if (!uci) return null;
    if (!premove_reply_playable(fen, uci)) {
        console.warn('Mephisto: ignoring a puzzle move that is not ours/legal here:', uci);
        return null;
    }
    return uci;
}

// Called at the end of on_new_pos and from the lookup callback. No latch: a failed move is re-pushed,
// and the content script's `moving` guard drops a double click. A beat before the click, database moves
// only: with no search in front, the click raced the opponent's reply animating and tripped the mismatch
// guard. Fixed (was a setting; 300 was the only value shipped).
const PUZZLE_MOVE_DELAY_MS = 300;
function puzzle_move_delay_ms() { return PUZZLE_MOVE_DELAY_MS; }
// superseded, not stacked: on_new_pos can run twice for the same board (a resume)
let puzzle_move_timer = null;
// Re-checked when the pause ends: the panel can close, or Autoplay/Help/Manual change, inside it.
// A refused move was never sent, so it must not stay on record as "already moved".
function puzzle_send_still_wanted() {
    return PANEL_BOOTED && config.autoplay && !config.help_mode && !config.manual_mode;
}
let puzzle_rating = null;       // the publisher's rating, when given
let puzzle_from_page = false;   // solution from the page capture, not the imported DB

// WHICH SCRAPE THIS PANEL IS WORKING FROM: incoming = the push being handled, analysed = the one accepted.
// They differ when a push is rejected (a puzzle misread). The key is the content script's own
// (`orientation|scrape`), sent with every move so boardStillMatchesAnalysis can refuse a move computed for
// another board (the previous puzzle's answer was played into the next one three times).
let incoming_push_key = null;
let analysed_push_key = null;

// A watchdog: a puzzle move is one UNVERIFIED click, and the last_eval.fen dedupe swallows every re-push,
// so one failed click stopped play for good. Bounded by TIME, not attempts (three retries in 4 s all hit
// "a previous move is still in progress"). No engine fallback: the failure is the click, not the move.
const PUZZLE_MOVE_RETRY_MS = 1500;
const PUZZLE_MOVE_WINDOW_MS = 9000;
// Past the window it tries again this often, for as long as the same position stays on the board. It
// used to give up for good: a click lost while Chrome painted nothing (display asleep, window covered,
// so the cursor path is never acknowledged and the click expires) stalled a puzzle for 27 minutes.
const PUZZLE_MOVE_SLOW_RETRY_MS = 15000;
let puzzle_retry_timer = null;
let puzzle_retry = {key: null, until: 0, warned: false};

function maybe_play_puzzle_move(fen, opts = {}) {
    const uci = puzzle_move_ready(fen);
    if (!uci) return false;
    console.log(`Puzzle DB: playing ${uci} (known solution, no search)`);
    abandon_search(); // no search output may arrive behind ours
    show_puzzle_answer(uci);
    clearTimeout(puzzle_move_timer);
    puzzle_move_timer = setTimeout(() => {
        puzzle_move_timer = null;   // fired: suspend must not count it as pending
        // skip only if the BOARD moved on (placement + side to move: inferred FEN fields change on re-scrape,
        // and a cosmetic change left the position with no move and no search)
        if (puzzle_key(last_eval.fen) !== puzzle_key(fen)) {
            console.log('Puzzle DB: position moved on during the pre-move pause -- not sending');
            return;
        }
        // the whole readiness test again (Puzzle Mode off or Simon Says on during the pause)
        if (!puzzle_send_still_wanted() || puzzle_move_ready(fen) !== uci) return;
        request_automove(uci, null, false, {paused: true, retry: opts.retry});
        watch_puzzle_move(fen, uci);
    }, puzzle_move_delay_ms());
    return true;
}

// Did the move we just sent land? Same position still there = send it again.
function watch_puzzle_move(fen, uci) {
    const key = puzzle_key(fen);
    // a new position opens a fresh window
    if (puzzle_retry.key !== key) puzzle_retry = {key, until: Date.now() + PUZZLE_MOVE_WINDOW_MS, warned: false};
    clearTimeout(puzzle_retry_timer);
    puzzle_retry_timer = setTimeout(() => {
        if (puzzle_key(last_eval.fen) !== key) return; // the move landed
        if (Date.now() > puzzle_retry.until) {
            if (!puzzle_retry.warned) {   // once per position, not every 15 s
                puzzle_retry.warned = true;
                console.warn(`Mephisto: puzzle move ${uci} did not land within ` +
                    `${PUZZLE_MOVE_WINDOW_MS}ms -- trying again every ${PUZZLE_MOVE_SLOW_RETRY_MS / 1000}s while this position stays`);
            }
            bgTrace('puzzle move slow retry', {uci});
            puzzle_retry_timer = setTimeout(() => {
                if (puzzle_key(last_eval.fen) !== key) return;
                puzzle_retry.until = Date.now() + PUZZLE_MOVE_WINDOW_MS;   // a fresh fast window
                maybe_play_puzzle_move(last_eval.fen, {retry: true});
            }, PUZZLE_MOVE_SLOW_RETRY_MS);
            return;
        }
        bgTrace('puzzle move re-issued', {uci, msLeft: puzzle_retry.until - Date.now()});
        maybe_play_puzzle_move(last_eval.fen, {retry: true});
    }, PUZZLE_MOVE_RETRY_MS);
}

// appended to the move readout, so a database move is never silently substituted
function puzzle_label() {
    if (!puzzle_pick(last_eval.fen)) return '';
    return (puzzle_from_page ? i18n('panel.puzzle_page_label', 'Page solution')
                            : i18n('panel.puzzle_db_label', 'Puzzle database'))
        + (puzzle_rating ? ` (${i18n('panel.msg.puzzle_rating', 'Rating {r}', {r: puzzle_rating})})` : '');
}

function explorer_enabled() {
    return (config.explorer || config.book_play)
        && (!config.variant || config.variant === 'chess') // standard chess only
        && !config.puzzle_mode;
}

// The user's own Polyglot book, in the extension's IndexedDB, answered per position by the worker.
// `moves: null` = no book loaded, latched (one message per session). Empty is not latched (local,
// deterministic, and a game can transpose back into the book).
let own_book = null;          // {fen, moves: [{uci, weight}]} for the last position answered
let own_book_wanted = null;   // the position last asked about
let own_book_absent = false;  // no book loaded (until one is imported)
// An import reaches no storage event: the worker relays bookChanged, so drop the latch and ask again.
chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.bookChanged) return;
    own_book_absent = false; own_book = null;
    if (PANEL_BOOTED && last_eval?.fen) request_own_book(last_eval.fen);
});

// Fire-and-forget, exactly like request_explorer: the move path never waits for it.
function request_own_book(fen) {
    own_book_wanted = fen;   // a late answer for the previous position must not replace this one's
    if (!config.book_play || own_book_absent) return;
    if (config.variant && config.variant !== 'chess') return;   // Polyglot keys standard chess
    if (config.puzzle_mode) return;
    if (own_book?.fen === fen) return;
    chrome.runtime.sendMessage({bookLookup: {fen}}, (res) => {
        if (chrome.runtime.lastError || !res || res.error) return;   // retry next move
        if (res.moves === null) { own_book_absent = true; return; }
        if (fen !== own_book_wanted) return;
        own_book = {fen, moves: res.moves || []};
    });
}

// Fire-and-forget. Never awaited by the move path (see the note above).
function request_explorer(fen) {
    // The box shows the position on the board or nothing: set before any return and redrawn on change
    // (render_explorer checks the fen), or the previous rows stood in as this position's.
    const moved = explorer_wanted !== fen;
    explorer_wanted = fen;
    if (moved && config.explorer) render_explorer();
    if (!explorer_enabled() || explorer_out_of_book) return;
    // silent in a hidden tab unless Background Play, as the tablebase probe
    if (document.hidden && !config.background_play) return;
    if (explorer_data?.fen === fen) return;
    chrome.runtime.sendMessage({explorerLookup: {fen, db: config.explorer_db || 'masters'}}, (res) => {
        // only the answer for the position asked about last (a late A was drawn under B's board)
        if (fen !== explorer_wanted) return;
        // a failed lookup must say so: nothing drawn looks like a broken feature
        if (chrome.runtime.lastError || !res || res.error) {
            explorer_error = res?.error || chrome.runtime.lastError?.message || 'no response';
            explorer_error_kind = res?.kind || null;
            explorer_data = null;
            console.warn('Mephisto: explorer lookup failed -', explorer_error);
            render_explorer();
            return;
        }
        explorer_error = null; explorer_error_kind = null;
        if (!res.moves?.length) {
            // one empty answer is a lookup problem ("out of book" at move 1 is impossible); three is an exit
            explorer_empty_streak++;
            console.warn(`Mephisto: explorer returned no moves for ${fen} (${explorer_empty_streak}/3)`);
            if (explorer_empty_streak >= 3) explorer_out_of_book = true;
            explorer_data = null;
            render_explorer();
            return;
        }
        explorer_empty_streak = 0;
        // castling as the engine writes it (e1g1, not king-takes-rook e1h1), or the veto never found
        // O-O in the line scores and its arrow pointed at the rook; keyed on the san
        const castle = {e1h1: 'e1g1', e1a1: 'e1c1', e8h8: 'e8g8', e8a8: 'e8c8'};
        const moves = res.moves.map(m => (/^O-O/.test(m?.san || '') && castle[m.uci]) ? {...m, uci: castle[m.uci]} : m);
        explorer_data = {fen, moves, opening: res.opening || null};
        render_explorer();
    });
}

// Weighted-random pick: >= BOOK_MIN_GAMES games, and within BOOK_MAX_LOSS cp of the engine's best
// (from the MultiPV lines already running). null = the engine's move stands.
function book_pick(fen) {
    if (!config.book_play && !config.player_book) return null;
    // The user's own book outranks online statistics: prep, played as given (no filters, weighted by
    // its own weights; an all-zero book plays uniform). The rail's legality check still applies.
    if (own_book && own_book.fen === fen && own_book.moves.length) {
        const pool = own_book.moves.filter(m => m.weight > 0);
        const total = pool.reduce((s, m) => s + m.weight, 0);
        if (pool.length && total > 0) {
            let roll = Math.random() * total;
            for (const m of pool) { if ((roll -= m.weight) <= 0) return m.uci; }
            return pool[pool.length - 1].uci;
        }
        return own_book.moves[Math.floor(Math.random() * own_book.moves.length)].uci;
    }
    // the Player Book: under an imported .bin, over the online statistics, with its own toggle
    const mine = player_book_pick(fen);
    if (mine) return mine;
    if (!config.book_play) return null;          // the rest is the explorer book's
    if (!explorer_data || explorer_data.fen !== fen) return null;
    const evals = engine_line_scores();          // uci -> cp, from the current MultiPV lines
    const best = Math.max(...Object.values(evals), -Infinity);
    const pool = [];
    for (const m of explorer_data.moves) {
        const games = (m.white || 0) + (m.draws || 0) + (m.black || 0);
        if (games < BOOK_MIN_GAMES) continue;
        const cp = evals[m.uci];
        if (cp === undefined) continue;                             // the engine never looked at it
        if (Number.isFinite(best) && best - cp > BOOK_MAX_LOSS) continue; // engine veto
        pool.push({uci: m.uci, games});
    }
    if (!pool.length) return null;
    let roll = Math.random() * pool.reduce((s, m) => s + m.games, 0);
    for (const m of pool) { if ((roll -= m.games) <= 0) return m.uci; }
    return pool[pool.length - 1].uci;
}

// cp per first PV move, from OUR side (line scores are white-relative; as Black the veto kept blunders),
// mates as a large cp.
function engine_line_scores() {
    const out = {};
    for (const line of last_eval.lines || []) {
        if (!line?.pv) continue;
        const uci = pv_moves(line.pv)[0];
        if (!uci) continue;
        const cp = line_cp_ours(line);
        if (typeof cp === 'number') out[uci] = cp;
    }
    return out;
}

// --- Set up a position by FEN / play on the panel board: a held `setup_fen` stops page-following,
// which would otherwise overwrite it on the next poll.
// Does this move promote? The mover's colour (for the picker) or null; asked before the move.
function panel_move_promotes(from, to) {
    const base = setup_fen || last_eval.fen;
    if (!base) return null;
    try {
        const c = new Chess(config.variant, base);
        const m = c.moves({verbose: true}).find(x => x.from === from && x.to === to && x.promotion);
        return m ? m.color : null;
    } catch (e) {
        return null; // can't tell: no picker, the move path auto-queens
    }
}

// --- Panel move history: a single walkable line (not a tree); a different move at an earlier point
// overwrites the rest, which answers "let me take that back and try the other move".
let panel_line = [];      // [{san, uci, fen}] -- fen is the position AFTER that move
let panel_line_base = ''; // the position the line started from
let panel_line_idx = -1;  // -1 = at the base position

function panel_line_reset(base) {
    panel_line = [];
    panel_line_base = base || '';
    panel_line_idx = -1;
    render_panel_line();
}

// append a move, truncating anything after the current point
function panel_line_push(san, uci, fen) {
    if (panel_line_idx < panel_line.length - 1) panel_line.length = panel_line_idx + 1; // overwrite
    panel_line.push({san, uci, fen});
    panel_line_idx = panel_line.length - 1;
    render_panel_line();
}

// open the set-position row with this FEN in its box
function show_setup_fen(fen) {
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (row) row.style.display = '';
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = fen;
}

// jump to a point in the line; -1 is the base
function panel_line_goto(idx) {
    if (idx < -1 || idx >= panel_line.length) return;
    const fen = (idx === -1) ? panel_line_base : panel_line[idx].fen;
    if (!fen) return;
    panel_line_idx = idx;
    setup_fen = fen;
    // The panel takes over from Follow Screen (a running follow re-adopted the paused screen); snap_crop is
    // kept so Follow can be switched back on. Stashed, or a rebuild restored the line's tip.
    snap_follow_stop();
    stash_setup_state();
    show_setup_fen(fen);
    setup_fen_msg(i18n('panel.fen.walking_line', 'Walking the panel line - play a move to continue from here, Re-detect to follow the page'));
    last_eval.fen = ''; prev_ply_count = 0;
    explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;   // walking back can be in book again
    abandon_search();
    try {
        turn = fen.split(' ')[1] || 'w';
        board.position(fen);
        update_turn_badge(fen);
    } catch (e) { /* board not ready */ }
    render_panel_line();
    on_new_pos(fen, fen, '');
}

// Arrow keys walk the line. Forward at the tip plays the engine's best move for the position you are
// on, then re-searches there, so repeated presses follow the PV.
function pv_walk_back() {
    if (panel_line_idx < 0) return false;   // at the base: the site gets the key
    panel_line_goto(panel_line_idx - 1);
    return true;
}

function pv_walk_forward() {
    if (panel_line_idx < panel_line.length - 1) { panel_line_goto(panel_line_idx + 1); return true; }
    const at = (panel_line_idx === -1) ? (panel_line_base || last_eval.fen)
                                       : panel_line[panel_line_idx].fen;
    // only a line for the position we are on (pressing faster than the engine answers does nothing)
    if (!at || last_eval.fen !== at) return false;
    const uci = pv_moves(last_eval.lines?.[0]?.pv)[0] || last_eval.lines?.[0]?.move;
    if (!uci) return false;
    try {
        const chess = new Chess(config.variant, at);
        if (!chess.move(uci)) return false;
        // a walk from the page's own position has no base yet: where it began IS the base
        if (panel_line_idx === -1 && !panel_line_base) panel_line_base = at;
        panel_line_push(chess.history().slice(-1)[0], uci, chess.fen());
        panel_line_goto(panel_line.length - 1);
        return true;
    } catch (e) { return false; }
}

function render_panel_line() {
    const el = PANEL_ROOT.getElementById('panel-line');
    if (!el) return;
    if (!panel_line.length) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    // buttons, so Tab and Enter reach a move as a click does; a strip that had focus keeps it on the new current move
    const refocus = !!PANEL_ROOT.activeElement && el.contains(PANEL_ROOT.activeElement);
    const parts = [`<button type="button" class="pl-move${panel_line_idx === -1 ? ' pl-current' : ''}" data-idx="-1">${i18n('panel.line_start', 'Start')}</button>`];
    // numbered from the base's side to move and move number, as current_pgn
    const bf = String(panel_line_base || '').split(' ');
    const black0 = bf[1] === 'b', move0 = Math.max(1, parseInt(bf[5], 10) || 1);
    panel_line.forEach((m, i) => {
        const ply = i + (black0 ? 1 : 0), n = move0 + Math.floor(ply / 2);
        const num = ply % 2 === 0 ? `${n}.` : (i === 0 ? `${n}...` : '');
        const mv = (config.move_notation === 'uci' && m.uci) ? m.uci : m.san;   // the configured notation, as notate()
        parts.push(`<button type="button" class="pl-move${i === panel_line_idx ? ' pl-current' : ''}" data-idx="${i}">${num}${mv}</button>`);
    });
    el.innerHTML = parts.join(' ');
    // scroll the strip itself: scrollIntoView also scrolled the panel body sideways
    const cur = el.querySelector('.pl-current');
    if (cur && refocus) cur.focus({preventScroll: true});
    if (cur) {
        const target = cur.offsetLeft - (el.clientWidth / 2) + (cur.offsetWidth / 2);
        el.scrollLeft = Math.max(0, target);
    }
}

// Legal targets for the board's move dots (the board knows no rules); [] on anything unexpected.
function panel_legal_targets(square) {
    try {
        const base = setup_fen || last_eval.fen;
        if (!base) return [];
        return new Chess(config.variant, base)
            .moves({square, verbose: true})
            .map(m => m.to);
    } catch (e) {
        return [];
    }
}

function play_on_panel_board(from, to, promotion) {
    const base = setup_fen || last_eval.fen;
    if (!base) return false;
    let next, san;
    try {
        const c = new Chess(config.variant, base);
        // `promotion` from the board's picker; queen otherwise
        const mv = c.move({from, to, promotion: promotion || 'q'});
        if (!mv) return false;
        next = c.fen();
        san = mv.san;
    } catch (e) {
        return false; // illegal (or unparseable variant): keep the position
    }
    // record it in the line BEFORE setup_fen moves on: the base is where we were
    if (!panel_line.length && !panel_line_base) panel_line_base = base;
    panel_line_push(san, `${from}${to}${promotion || ''}`, next);
    setup_fen = next;
    // Playing on the panel board ends Follow Screen (it read the paused screen back with the wrong side
    // to move); snap_crop is kept so Follow can resume. The row shows the "not following" message and FEN.
    snap_follow_stop();
    stash_setup_state();
    show_setup_fen(next);
    setup_fen_msg(i18n('panel.fen.panel_board', 'Playing on the panel board - Re-detect to follow the page again'));
    last_eval.fen = ''; prev_ply_count = 0;
    opp_spend = opp_clock_mark = last_our_eval = null; opp_turn_at = 0;
    explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;
    abandon_search();
    turn = next.split(' ')[1];
    // the header switch is refreshed only on the scrape path
    update_turn_badge(next);
    on_new_pos(next, next, '');
    return true;
}

// Rotate a position 180 degrees (a1 <-> h8, colours untouched): the board reader maps the image's
// top-left to a8 always, so a Black-side board reads upside down and usually still LEGAL.
// setup_view: which way up a held position is drawn (null = from the side to move), remembered so a
// watched board doesn't flip every ply.
let setup_view = null;
// Follow Screen reads every tick as top-left = a8: this makes a Flip stick by rotating every read
// (rotating setup_fen alone was undone by the next read).
let snap_flipped = false;

// The colour the panel ANSWERS FOR, not the drawn orientation: a held position answers for the side
// to move; a live game for the page's word (`page_side`), else orientation. Racing Kings is why: lichess
// never turns that board, so as Black Mephisto waited for a turn that never came (5 of 5).
let page_side = null;
function our_side() {
    if (setup_fen) return (turn === 'w') ? 'white' : 'black';
    return page_side || board.orientation();
}

// Bot-game tricks, panel half; the library is src/scripts/bot-games.js (shared with the settings page).
const BOT_GAMES = (typeof self !== 'undefined' && self.MephistoBotGames) || [];

// PGN -> SAN moves. The bundled chess.js has no PGN support, and an ordinary export carries tags,
// clock comments, variations, NAGs and glyphs: strip everything that is not a move.
function pgn_san_tokens(pgn) {
    let t = String(pgn || '').replace(/\r/g, '\n');
    t = t.replace(/^\s*%.*$/gm, ' ');            // escape lines
    t = t.replace(/^\s*\[[^\]\n]*\]\s*$/gm, ' ');// header tags
    // braces and ';' comments in one pass: whichever opens first wins (a ';' inside {} is text)
    t = t.replace(/\{[^}]*\}|;[^\n]*/g, ' ');
    // variations nest: strip innermost pairs, bounded (an unbalanced '(' would spin)
    for (let i = 0; i < 64 && /\([^()]*\)/.test(t); i++) t = t.replace(/\([^()]*\)/g, ' ');
    t = t.replace(/[()]/g, ' ');
    t = t.replace(/\$\d+/g, ' ');                // NAGs
    // results before castling is normalised ("1-0"/"0-1" must not read as castles)
    t = t.replace(/\b(?:1-0|0-1|1\/2-1\/2|½-½)\b|\*/g, ' ');
    t = t.replace(/\d+\s*\.(?:\.\.)?/g, ' ');    // move numbers
    t = t.replace(/\be\.p\.?/gi, ' ');
    return t.split(/\s+/)
        .map(tok => tok
            .replace(/[!?]+$/, '')               // annotation glyphs
            .replace(/^0-0-0/, 'O-O-O')          // castling written with zeroes
            .replace(/^0-0/, 'O-O'))
        // keep full from-squares ("Qh4e1") and '='-less promotions ("e8Q"): chess.js plays both (POPUP2-4)
        .filter(tok => /^(?:[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x?[a-h]?[1-8](?:=?[QRBN])?|O-O(?:-O)?)[+#]?$/.test(tok));
}

function bot_result(winner) {
    return winner === 'white' ? '1-0' : winner === 'black' ? '0-1' : '\u00bd-\u00bd';
}

// A pasted game, replayed from the start: every move must be legal. Returns the reason on failure
// ("nothing happened" is the failure people report).
function bot_pgn_line(pgn) {
    const text = String(pgn || '').trim();
    if (!text) return {error: i18n('panel.bot.pgn_empty', 'Paste a game into Settings first.')};
    const moves = pgn_san_tokens(text);
    if (!moves.length) return {error: i18n('panel.bot.pgn_unreadable', 'No moves found in that PGN.')};
    const check = new Chess();
    // chess.js's canonical SAN for the page's game.move() ("e8=Q", "Qhe1")
    const played = [];
    for (const san of moves) {
        let m = null;
        try { m = check.move(san); } catch (e) { /* illegal: refused below */ }
        if (!m) return {error: i18n('panel.bot.pgn_illegal', 'Illegal move in that PGN: {m}.', {m: san})};
        played.push(m.san);
    }
    // A game that does not end itself (resignation, agreement) is played out and ended with a draw claim,
    // as the built-in classical game is; the bot never gets a turn.
    const mated = check.isCheckmate();
    const ends = check.isGameOver();
    return {id: 'pgn', name: i18n('panel.bot.pgn_name', 'Your pasted game'),
            // a draw belongs to neither colour, so it plays from either side
            winner: mated ? (check.turn() === 'w' ? 'black' : 'white') : null,
            endWith: ends ? null : 'draw', moves: played};
}

function bot_game_choices() {
    const out = BOT_GAMES.slice();
    const custom = bot_pgn_line(config.bot_trick_pgn);
    if (!custom.error) out.push(custom);
    return out;
}

// Auto picks a line that WINS FOR US (a wrong-colour answer from the page retries with its colour).
function bot_pick(id, side) {
    const all = bot_game_choices();
    if (id && id !== 'auto') return all.find(g => g.id === id) || null;
    // a drawn line wins nothing, so Auto skips it (an explicit pick still plays it)
    const fits = all.filter(g => g.winner === side);
    const pool = fits.length ? fits : all;
    // random among the fits, so a run of bots doesn't leave the same four-move mate in every archive
    return pool[Math.floor(Math.random() * pool.length)] || null;
}

// The toolbar popup's location is its extension page: read the bound tab's address instead (refreshed by
// sync_bot_row). The worker's page check stays the trust boundary.
let bot_tab_url = '';
function on_computer_play_page() {
    try {
        const at = IS_CONTENT_SCRIPT ? location : new URL(bot_tab_url);
        return /(^|\.)chess\.com$/.test(at.hostname)
            && /^\/play\/computer(\/|$)/.test(at.pathname);
    } catch (e) { return false; }
}

// The longest labels are clipped in the narrow select: the tooltip carries the whole one.
function bot_select_title(sel) {
    sel.title = sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
}

// Fill the dropdown and show or hide the row; rebuilds only when the list or selection changed
// (apply_language clears the signature: the labels are written in code, in the language then loaded).
let bot_row_signature = null;
function sync_bot_row() {
    const row = PANEL_ROOT.getElementById('qs_bot_row');
    if (!row) return;
    if (!IS_CONTENT_SCRIPT && MY_TAB_ID) {
        try {
            chrome.tabs.get(MY_TAB_ID, (t) => {
                void chrome.runtime.lastError;              // tab closed: no address, no row
                const url = t?.url || '';
                if (url !== bot_tab_url) { bot_tab_url = url; sync_bot_row(); }
            });
        } catch (e) { /* no tabs API here: the row stays hidden */ }
    }
    const show = on_computer_play_page() && String(config.bot_tricks) === 'true';
    row.hidden = !show;
    if (!show) return;
    const sel = PANEL_ROOT.getElementById('qs_bot_game');
    if (!sel) return;
    const games = bot_game_choices();
    const want = config.bot_trick_game || 'auto';
    const sig = want + '|' + games.map(g => g.id + ':' + g.moves.length).join(',');
    if (sig === bot_row_signature) return;
    bot_row_signature = sig;
    sel.innerHTML = '';
    // an empty list means the library script was never injected (updated without a reload): say so
    sel.appendChild(new Option(games.length
        ? i18n('panel.bot.auto', 'Auto (fits your colour)')
        : i18n('panel.bot.no_library', 'No games loaded - reload the extension'), 'auto'));
    for (const g of games) {
        // the move count says how long it takes; the result, because a drawn line doesn't win
        const n = Math.ceil(g.moves.length / 2);
        const name = self.MephistoBotGameLabel ? self.MephistoBotGameLabel(g, i18n) : g.name;
        sel.appendChild(new Option(i18n('panel.bot.opt', '{name} - {n} moves ({res})', {name, n, res: bot_result(g.winner)}), g.id));
    }
    sel.value = games.some(g => g.id === want) ? want : 'auto';
    bot_select_title(sel);
    const play = PANEL_ROOT.getElementById('qs_bot_play');
    if (play) play.disabled = !games.length;   // Draw needs no game
}

// One press. `retried` = the colour the page reported, for one re-pick of a mismatched Auto pick.
function run_bot_trick(what, retried) {
    const row = PANEL_ROOT.getElementById('qs_bot_row');
    const btn = PANEL_ROOT.getElementById(what === 'draw' ? 'qs_bot_draw' : 'qs_bot_play');
    const send = (req) => {
        if (btn) btn.disabled = true;
        resolve_click_tab().then(tabId => chrome.runtime.sendMessage({botExploit: req, tabId}, (r) => {
            if (btn) btn.disabled = false;
            if (!chrome.runtime.lastError && r && !r.ok && r.why === 'wrong-colour' && r.side && !retried
                && (config.bot_trick_game || 'auto') === 'auto') {
                run_bot_trick(what, r.side);
                return;
            }
            set_idle_reason(bot_trick_message(what, r));
        }));
    };
    if (what === 'draw') { send({what: 'draw'}); return; }

    const game = bot_pick(config.bot_trick_game || 'auto', retried || our_side());
    if (!game) {
        // only a chosen PGN that stopped parsing gets here: say which
        const custom = bot_pgn_line(config.bot_trick_pgn);
        set_idle_reason(custom.error || i18n('panel.bot.no_game', 'No game to play - choose one first.'));
        return;
    }
    if (row) row.dataset.playing = game.id;
    send({what: 'mate', moves: game.moves, winner: game.winner, endWith: game.endWith || null,
          delay: Math.max(0, Math.min(5000, Number.isFinite(Number(config.bot_trick_delay)) ? Number(config.bot_trick_delay) : 500))});
}

// Every failure is named; the default covers chess.com changing the board object, with the raw reason.
function bot_trick_message(what, r) {
    if (chrome.runtime.lastError || !r) return i18n('panel.bot.gone', 'Could not reach the page.');
    if (r.ok) {
        if (r.did === 'draw') return i18n('panel.bot.drawn', 'The bot accepted a draw it was never offered.');
        return r.seconds > 3
            ? i18n('panel.bot.playing_long', 'Playing {n} moves - about {s}s.', {n: Math.ceil(r.moves / 2), s: r.seconds})
            : i18n('panel.bot.playing', 'Playing {n} moves.', {n: Math.ceil(r.moves / 2)});
    }
    switch (r.why) {
        case 'not-computer-page':
            return i18n('panel.bot.wrong_page', 'Bot tricks only work on the Play Computer page.');
        case 'not-enabled':
            return i18n('panel.bot.off', 'Turn Bot Tricks on in Settings first.');
        case 'no-board':
            return i18n('panel.bot.no_board', 'No bot game on this page yet - start one.');
        case 'not-move-1':
            return i18n('panel.bot.not_start', 'Only from the starting position - start a new bot game.');
        case 'wrong-colour':
            // two whole sentences: colour words slotted into a template read badly in inflecting languages
            return r.side === 'white'
                ? i18n('panel.bot.wrong_colour_white', 'That game is a win for Black, and you are playing White.')
                : i18n('panel.bot.wrong_colour_black', 'That game is a win for White, and you are playing Black.');
        case 'no-side':
            return i18n('panel.bot.no_side', 'Could not tell which colour you are playing.');
        default:
            return i18n('panel.bot.refused', 'The page refused it ({why}) - chess.com may have closed this.',
                {why: String(r.why || '?')});
    }
}

function rotate_fen_180(fen) {
    try {
        const parts = fen.split(' ');
        const squares = [];
        for (const ch of parts[0]) {
            if (ch === '/') continue;
            if (/\d/.test(ch)) squares.push(...Array(Number(ch)).fill(''));
            else squares.push(ch);
        }
        if (squares.length !== 64) return fen;
        squares.reverse();
        const rows = [];
        for (let r = 0; r < 8; r++) {
            let row = '', gap = 0;
            for (let f = 0; f < 8; f++) {
                const sq = squares[r * 8 + f];
                if (sq) { if (gap) { row += gap; gap = 0; } row += sq; }
                else gap++;
            }
            if (gap) row += gap;
            rows.push(row);
        }
        parts[0] = rows.join('/');
        parts[3] = '-'; // ep and castling name squares the pieces have left
        parts[2] = '-';
        return parts.join(' ');
    } catch (e) {
        return fen;
    }
}

// the same half-turn for one square: a1 <-> h8, c6 <-> f3
function rotate_square_180(square) {
    if (!/^[a-h][1-8]$/.test(square || '')) return square;
    return String.fromCharCode(201 - square.charCodeAt(0)) + (9 - Number(square[1]));
}

// --- Follow the screen: re-read the capture's rectangle so a board playing on screen (video, stream,
// another app) stays in step; an unchanged read does nothing. Paced only by Chrome's captureVisibleTab
// quota (~2 calls/s; more fails rather than waits): CPU is bounded by the thread budget (ort-env.js).
const SNAP_QUOTA_MS = 500;
let snap_follow_timer = null;
let snap_follow_busy = false;
// Each start owns one chain. A stop then start inside one read used to leave the old chain awake: its
// await returned to a non-null timer (the new chain's) and rescheduled itself, two chains reading back to back.
let snap_follow_gen = 0;

function snap_following() {
    return snap_follow_timer !== null;
}

function snap_follow_stop() {
    if (snap_follow_timer !== null) clearTimeout(snap_follow_timer);
    snap_follow_timer = null;
    snap_unexplained = 0;   // a count from this session must not shorten the next one's re-seed
    snap_fails = 0;         // nor its failed reads the next one's stop
    update_snap_follow_button();
}

function snap_follow_start() {
    if (snap_following() || !snap_crop) return;
    snap_unexplained = 0;
    snap_fails = 0;
    // chained, not setInterval: a fixed 250 ms clock hit the quota and dropped ticks, running behind a video
    const gen = ++snap_follow_gen;
    const loop = async () => {
        if (snap_follow_timer === null || gen !== snap_follow_gen) return;
        const t0 = Date.now();
        await snap_follow_tick();
        if (snap_follow_timer === null || gen !== snap_follow_gen) return;
        // straight back in, no faster than the quota, measured from the start of the last read
        snap_follow_timer = setTimeout(loop, Math.max(0, SNAP_QUOTA_MS - (Date.now() - t0)));
    };
    snap_follow_timer = setTimeout(loop, 0);
    update_snap_follow_button();
    setup_fen_msg(i18n('panel.fen.following', 'Following the screen'));
}

function snap_follow_toggle() {
    if (snap_following()) { snap_follow_stop(); setup_fen_msg(i18n('panel.fen.stopped_following', 'Stopped following')); }
    else snap_follow_start();
}

// Which single legal move turns `prevFen` into the read placement? Returns the full fen after it (turn,
// ep, castling, counters derived), or null: no legal move = a mid-animation frame or a misread, skipped
// (the next read is ~500 ms away). Trying both sides lets the White-to-move seed of a capture correct itself.
function follow_infer_ply(prevFen, placement) {
    if (!prevFen) return null;
    const from_side = (fen) => {
        try {
            const chess = new Chess(config.variant, fen);
            const hits = [];
            for (const san of chess.moves()) {
                chess.move(san);
                if (chess.fen().split(' ')[0] === placement) hits.push(chess.fen());
                chess.undo();
                if (hits.length > 1) return null; // ambiguous
            }
            return (hits.length === 1) ? hits[0] : null;
        } catch (e) { return null; }
    };
    const hit = from_side(prevFen) || from_side(flip_fen_turn(prevFen));
    if (hit) return hit;
    // a read is seeded without castling rights, so retry with the rights the home squares allow
    const with_rights = apply_castling_rights(prevFen);
    return with_rights === prevFen ? null : (from_side(with_rights) || from_side(flip_fen_turn(with_rights)));
}

let snap_last_error = null;    // dedupe the read-failure warning
let snap_unexplained = 0;      // consecutive reads no single legal move explains
const SNAP_RESEED_AFTER = 4;   // ~2s at the 500ms quota cadence (8 was calibrated for a 250ms loop)
// Consecutive failed reads before following stops. One was enough, and a worker restart (MV3 ends an idle
// worker; the message then fails once) ended following for good mid-game.
const SNAP_FAILS_TO_STOP = 5;
let snap_fails = 0;

async function snap_follow_tick() {
    if (snap_follow_busy || !snap_crop) return;   // a slow read must not stack up behind itself
    if (document.hidden) return;                  // nothing of ours on screen to read
    snap_follow_busy = true;
    try {
        const res = await chrome.runtime.sendMessage({captureAndRecognize: {crop: snap_crop}, tabId: await resolve_click_tab()});
        // a cancel during the ~0.5 s read wins (it re-seeded over the live game the user chose)
        if (snap_follow_timer === null || !snap_crop || !setup_fen) return;
        if (res?.error) {
            // said once: Chrome's capture quota otherwise looks like a slow recogniser
            if (res.error !== snap_last_error) {
                snap_last_error = res.error;
                console.warn('Mephisto: screen read failed:', res.error);
            }
            return;
        }
        snap_last_error = null;
        snap_fails = 0;
        if (!res || !res.placement) return;
        // rotate the READ, so everything below works in the frame the panel holds
        let placement = res.placement;
        if (snap_flipped) {
            const rot = rotate_fen_180(`${placement} w - - 0 1`).split(' ')[0];
            if (rot) placement = rot;
        }
        const prev = (setup_fen || '').split(' ');
        if (setup_fen && placement === prev[0]) return; // unchanged: don't restart the search
        // Infer WHICH ply was played: confirms the read (one misread square would put the colour out of
        // phase for good) and derives turn, ep, castling and counters, correcting a wrong starting colour.
        let fen = follow_infer_ply(setup_fen, placement);
        if (fen) {
            snap_unexplained = 0;
        } else {
            // Nothing legal explains the read: usually a mid-animation frame, but a jump of several plies
            // would never be explained and following would stop dead. After a short run take it as read.
            if (++snap_unexplained < SNAP_RESEED_AFTER) return;
            snap_unexplained = 0;
            fen = `${placement} ${prev[1] || 'w'} - - 0 1`;
            if (!is_legal_position(fen)) fen = flip_fen_turn(fen);
            console.warn('Mephisto: could not explain the board as one move -- re-seeding from what is on screen');
            setup_fen_msg(i18n('panel.fen.reseeded', 'Re-seeded · check the side to move'));
        }
        if (!is_legal_position(fen)) return;
        setup_fen = fen;
        stash_setup_state();
        const input = PANEL_ROOT.getElementById('setup_fen_input');
        if (input) input.value = fen;
        last_eval.fen = '';
        try { turn = fen.split(' ')[1] || 'w'; board.position(fen); update_turn_badge(fen); } catch (e) { /* */ }
        on_new_pos(fen, fen, '');
    } catch (e) {
        // tab gone or recogniser down: stop rather than spin, after a short run (one may be a worker restart)
        if (++snap_fails < SNAP_FAILS_TO_STOP) return console.warn('Mephisto: screen read threw, trying again:', e);
        snap_fails = 0;
        snap_follow_stop();
        setup_fen_msg(err_line('MPH-V03'));
    } finally {
        snap_follow_busy = false;
    }
}

// shown only with a rectangle to re-scan; labelled here (a data-i18n relabelled "Stop following")
function update_snap_follow_button() {
    const btn = PANEL_ROOT.getElementById('snap_follow');
    if (!btn) return;
    btn.hidden = !snap_crop;
    const follow = i18n('panel.follow_screen', 'Follow screen'), stop = i18n('panel.stop_following', 'Stop following');
    btn.textContent = snap_following() ? stop : follow;
    btn.dataset.alt = snap_following() ? follow : stop;   // reserves the other label's width (popup.css #snap_follow::after)
    btn.classList.toggle('following', snap_following());
}

// The panel hides for a capture that must FIND the board (the detector picked the panel's own board;
// blanking it took a strip of the real board). Not for follow reads (known box; would flicker).
// fn gets `show` to bring it back once the frame is captured (before recognition / a model download).
// Nested calls (a double-click on Read Position) share ONE saved opacity and the last show restores it: each
// call saving its own let the second save the first's '0' and write it back last, an invisible panel.
const panel_hide = {depth: 0, before: ''};
async function with_panel_hidden(fn) {
    const wrap = PANEL_ROOT.getElementById && PANEL_ROOT.getElementById('mephisto-overlay');
    if (!wrap) return fn(null);                   // toolbar popup: not in the captured tab
    if (panel_hide.depth++ === 0) panel_hide.before = wrap.style.opacity;
    let shown = false;
    const show = () => {
        if (shown) return;
        shown = true;
        if (--panel_hide.depth === 0) wrap.style.opacity = panel_hide.before || '';
    };
    wrap.style.opacity = '0';
    // two frames: one for the style to apply, one for the compositor to have painted without it
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    try {
        return await fn(show);
    } finally {
        show();
    }
}

// A read square's piece as a figurine (outline White, filled Black). The bare FEN letter ('n') needed the
// reader to know that lowercase is Black and n a knight. FE0E keeps the pawn a text glyph, not an emoji.
const FIX_GLYPHS = {K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙', k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟\uFE0E'};
const fix_piece_name = (p) => p ? (FIX_GLYPHS[p] || p) : i18n('panel.fen.empty', 'empty');

// vision.js names a broken placement rule in one fixed English grammar ('two white kings', 'no black king',
// '9 white pawns', 'white pawn on the back rank', '17 black pieces'); sent as is it put English into every
// translated sentence. Turned into the UI language here; a rule this does not know is shown as sent.
const VISION_RULE_TEXT = {
    kings_w: ['panel.fen.rule_kings_w', '{n} white kings'], kings_b: ['panel.fen.rule_kings_b', '{n} black kings'],
    pawns_w: ['panel.fen.rule_pawns_w', '{n} white pawns'], pawns_b: ['panel.fen.rule_pawns_b', '{n} black pawns'],
    pieces_w: ['panel.fen.rule_pieces_w', '{n} white pieces'], pieces_b: ['panel.fen.rule_pieces_b', '{n} black pieces'],
    no_king_w: ['panel.fen.rule_no_king_w', 'no white king'], no_king_b: ['panel.fen.rule_no_king_b', 'no black king'],
    back_rank_w: ['panel.fen.rule_back_rank_w', 'a white pawn on the back rank'],
    back_rank_b: ['panel.fen.rule_back_rank_b', 'a black pawn on the back rank'],
};
function vision_rule_text(rule) {
    const m = /^(?:(two|\d+) (white|black) (kings|pawns|pieces)|no (white|black) king|(white|black) pawn on the back rank)$/.exec(String(rule));
    if (!m) return String(rule);
    const [id, n] = m[1] ? [`${m[3]}_${m[2][0]}`, m[1] === 'two' ? 2 : Number(m[1])]
        : m[4] ? [`no_king_${m[4][0]}`, 0] : [`back_rank_${m[5][0]}`, 0];
    const [key, en] = VISION_RULE_TEXT[id];
    return i18n(key, en, {n});
}

// The "least sure" squares as chips: a click swaps the square to the model's runner-up and re-analyses.
function render_unsure(low, unresolved, lead) {
    const el = PANEL_ROOT.getElementById('setup_fen_msg');
    if (!el) return;
    // a repaired square is always shown: its chip (runner-up = the original reading) is the undo
    const unsure = (low || []).filter(sq => sq.prob < 0.9 || sq.repaired);
    el.textContent = lead || i18n('panel.fen.read_lead', 'Read from screen - turn with the king switch, orientation with Flip board');
    // a rule the runners-up could not fix: the read genuinely breaks it, correct it with the chips
    if (unresolved?.length) {
        el.textContent += ` · ${i18n('panel.fen.could_not_fix', 'could not fix: {list}', {list: unresolved.map(vision_rule_text).join(', ')})}`;
    }
    if (!unsure.length) return;
    el.appendChild(document.createTextNode(` · ${i18n('panel.fen.least_sure', 'least sure:')} `));
    unsure.forEach((sq, i) => {
        if (i) el.appendChild(document.createTextNode(', '));
        const name = fix_piece_name;
        // a chip with a runner-up is a button (Tab and Enter reach it); a dead one is only a label
        const live = sq.alt != null && sq.alt !== sq.piece;
        const chip = document.createElement(live ? 'button' : 'span');
        if (live) chip.type = 'button';
        chip.className = 'mephisto-fix-chip';
        chip.textContent = `${sq.square} ${name(sq.piece)} ${Math.round(sq.prob * 100)}%`;
        if (sq.repaired) chip.textContent += ` ${i18n('panel.fen.rule_fix', '(rule fix)')}`;
        if (live) {
            chip.title = sq.repaired
                ? i18n('panel.fen.chip_put_back', 'Changed because the read broke a rule: {why}. Click to put back {piece}.', {why: vision_rule_text(sq.repaired), piece: name(sq.alt)})
                : i18n('panel.fen.chip_make', 'Click to make {square} {piece} ({pct}%)', {square: sq.square, piece: name(sq.alt), pct: Math.round((sq.altProb || 0) * 100)});
            chip.dataset.square = sq.square;
            chip.dataset.alt = sq.alt;
            chip.addEventListener('click', () => apply_square_fix(sq.square, sq.alt));
        } else {
            chip.classList.add('mephisto-fix-chip-dead');   // nothing to offer, still named
            chip.title = i18n('panel.fen.chip_dead', 'No other reading for this square');
        }
        el.appendChild(chip);
    });
}

// put one piece on one square of the read position and start again from there
function apply_square_fix(square, piece) {
    const fen = (PANEL_ROOT.getElementById('setup_fen_input')?.value || setup_fen || '').trim();
    if (!fen) return;
    let next = null;
    try {
        const c = new Chess(config.variant, fen);
        c.remove(square);
        if (piece) {
            const color = (piece === piece.toUpperCase()) ? 'w' : 'b';
            if (!c.put({type: piece.toLowerCase(), color}, square)) return;   // e.g. a second king
        }
        next = c.fen();
    } catch (e) {
        return;
    }
    if (!next || !is_legal_position(next)) {
        setup_fen_msg(i18n('panel.fen.fix_illegal', 'Making {square} {piece} would not be a legal position.', {square, piece: fix_piece_name(piece)}));
        return;
    }
    // Follow Screen still reads the misread square: no move explains the one-square difference, so it
    // re-seeded over the fix ~2 s later (SNAP_RESEED_AFTER). The fix ends following; snap_crop stays, the
    // board is still the one on screen. A read in flight must not land over it either.
    const was_following = snap_following();
    if (was_following) snap_follow_stop();
    snap_gen++;
    setup_fen = next;
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = next;
    stash_setup_state();
    panel_line_reset(next);
    abandon_search();
    setup_fen_msg(i18n('panel.fen.fix_done', '{square} is {piece} now.', {square, piece: fix_piece_name(piece)})
        + (was_following ? ` · ${i18n('panel.fen.stopped_following', 'Stopped following')}` : ''));
    on_new_pos(next, next, '');
}

async function snap_position(crop) {
    const gen = ++snap_gen;
    setup_fen_msg('');
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (row) row.style.display = '';
    setup_fen_msg(i18n('panel.fen.reading', 'Reading the board from the screen…'));
    let res;
    // the worker says when the frame is taken (a hidden panel comes back) and the offscreen host relays the
    // recogniser's download progress ('vision', under the asking tab's id)
    const token = `snap-${Date.now()}-${Math.random()}`;
    let tab_id = null, show = null;
    const on_snap_msg = (m) => {
        if (!m) return;
        if (m.snapCaptured === token) show?.();
        else if (m.fromOffscreen && m.kind === 'vision' && m.clientId === String(tab_id ?? ENGINE_CLIENT)) {
            const text = download_progress_text(m.line);
            if (text) setup_fen_msg(text);
        }
    };
    chrome.runtime.onMessage.addListener(on_snap_msg);
    try {
        tab_id = await resolve_click_tab();
        res = crop
            ? await chrome.runtime.sendMessage({captureAndRecognize: {crop}, tabId: tab_id})
            // no `notify` without a hidden panel (the toolbar popup's would go to the game tab); `fresh`
            // re-detects rather than reusing a cached box, which a moved board turned into the same wrong read
            : await with_panel_hidden(async (s) => { show = s; return chrome.runtime.sendMessage({captureAndRecognize: s ? {notify: token, fresh: true} : {fresh: true}, tabId: tab_id}); });
    } catch (e) {
        setup_fen_msg(err_line('MPH-V02', {detail: e}));
        return;
    } finally {
        chrome.runtime.onMessage.removeListener(on_snap_msg);
    }
    if (!PANEL_BOOTED || gen !== snap_gen) return;   // closed, back to the live game, or a newer read
    if (!res || res.error) {
        // no board found: offer the manual drag-select (the detector is the flakiest step)
        setup_fen_msg(res?.error === 'no board found' ? err_line('MPH-V01')
            : (err_code_line(String(res?.error)) || err_line('MPH-V04', {detail: res?.error})));
        request_drag_select();
        return;
    }
    // The recogniser reports placement only: assume White to move, no castling rights (both correctable).
    // It flags upsideDown when the board's coordinates, or failing that lopsided rules, say so.
    let placement = res.placement, auto_flipped = false;
    if (res.upsideDown) {
        placement = rotate_fen_180(`${placement} w - - 0 1`).split(' ')[0];
        auto_flipped = true;
    }
    const fen = `${placement} w - - 0 1`;
    if (!is_legal_position(fen)) {
        setup_fen_msg(i18n('panel.fen.illegal_read', 'Read a position that is not legal - try dragging a box around the board'));
        request_drag_select();
        return;
    }
    setup_fen = fen;
    snap_crop = res.box || crop || null; // WHERE it was read from
    stash_setup_state();
    update_snap_follow_button();
    panel_line_reset(fen);
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = fen;
    // The least-sure squares, each a one-click fix to the model's second choice (a misread is usually
    // still legal). The flip notice leads, so it never replaces the chips. Chips are named in the image
    // frame, so after an auto-flip they are rotated to the square they now stand on.
    const low = (res.low || []).map(sq => auto_flipped ? {...sq, square: rotate_square_180(sq.square)} : sq);
    render_unsure(low, res.unresolved || [], auto_flipped ? i18n('panel.fen.auto_flipped',
        'Read from screen - Black was at the bottom, so the board was turned round. Flip board undoes it.') : '');
    last_eval.fen = ''; prev_ply_count = 0;
    opp_spend = opp_clock_mark = last_our_eval = null; opp_turn_at = 0;
    explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;
    abandon_search();
    turn = 'w';
    setup_view = auto_flipped ? 'black' : null; // an auto-flip knows which way up it is
    snap_flipped = auto_flipped;                // and so does its follow loop
    board.orientation(auto_flipped ? 'black' : 'white');
    on_new_pos(fen, fen, '');
}

// drag-to-select overlay on the page; its rect goes through the recognise path with detection skipped
// The toolbar popup closes on the click that starts the drag, so its crop had nobody to go to: the
// veil took the drag and nothing happened. There it says where drag-select works instead.
function request_drag_select() {
    if (!IS_CONTENT_SCRIPT) {
        const el = PANEL_ROOT.getElementById('setup_fen_msg');
        const note = i18n('panel.fen.drag_floating_only',
            'Drag-select works only in the floating panel: this popup closes when you click the page.');
        // panel.fen.illegal_read ends with no full stop
        const was = (el?.textContent || '').trim();
        if (el) el.textContent = was ? `${was}${/[.!?。！？।…]$/.test(was) ? '' : '.'} ${note}` : note;
        return;
    }
    send_to_active_tab({dragSelect: true});
}

// The restore line is written on open, before the locale table arrives: it is passed as a builder, so
// apply_language can rewrite it in the language just loaded (the toolbar popup is a new realm every open).
let setup_fen_msg_builder = null;
function setup_fen_msg(text) {
    setup_fen_msg_builder = typeof text === 'function' ? text : null;
    const el = PANEL_ROOT.getElementById('setup_fen_msg');
    if (el) el.textContent = (setup_fen_msg_builder ? setup_fen_msg_builder() : text) || '';
}
function repaint_setup_fen_msg() {
    if (setup_fen_msg_builder) setup_fen_msg(setup_fen_msg_builder);
}

function toggle_setup_fen() {
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (!row) return;
    if (setup_fen || row.style.display !== 'none') return clear_setup_fen(); // second click: back to live
    row.style.display = '';
    setup_fen_msg('');
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) { input.value = last_eval.fen || ''; input.focus(); input.select(); }
}

function apply_setup_fen(keep_follow = false) {
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    const fen = (input?.value || '').trim();
    if (!fen) return clear_setup_fen();
    // validate first: an illegal position crashes the wasm engine
    let parsed = null;
    try { parsed = new Chess(config.variant, fen).fen(); } catch (e) { /* refused below */ }
    // chess.js silently loads the standard start for junk: the placement must round-trip
    if (!parsed || parsed.split(' ')[0] !== fen.split(/\s+/)[0]) {
        setup_fen_msg(i18n('panel.fen.not_valid', 'Not a valid FEN'));
        return;
    }
    if (!is_legal_position(parsed)) {
        setup_fen_msg(i18n('panel.fen.illegal', 'Illegal position'));
        return;
    }
    // A typed position ends Follow Screen (it re-seeded over the FEN 2 s later) and drops snap_crop (Help
    // arrows landed on the screen region). Kept: Flip (keep_follow), and an edit that keeps the placement.
    if (keep_follow !== true && parsed.split(' ')[0] !== (setup_fen || '').split(' ')[0]) {
        snap_follow_stop();
        snap_crop = null;
    }
    snap_gen++;   // a read in flight must not land over this position
    setup_fen = parsed;
    stash_setup_state();
    panel_line_reset(parsed);
    setup_fen_msg(i18n('panel.fen.set', 'Set - the panel is no longer following the page'));
    // a brand-new game: no stale pacing/premove/book state (the streak too, hidden from the new-game reset)
    last_eval.fen = ''; prev_ply_count = 0;
    opp_spend = opp_clock_mark = last_our_eval = null; opp_turn_at = 0;
    // the streak too: prev_ply_count = 0 above hides this from on_new_pos's new-game reset
    explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;
    abandon_search();
    turn = parsed.split(' ')[1];
    // the view is sticky once chosen (Flip); derived from the turn only when never set
    board.orientation(setup_view || (turn === 'w' ? 'white' : 'black'));
    on_new_pos(parsed, parsed, '');
}

function clear_setup_fen() {
    snap_gen++;           // a read in flight must not bring the held position back
    panel_line_reset('');
    setup_view = null;    // the page decides the orientation again
    snap_crop = null;
    snap_follow_stop();
    // drop the arrows drawn onto the region (Help Mode redraws its own)
    if (!config.help_mode) request_clear_hint();
    stash_setup_state(); // clears the stash
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (row) row.style.display = 'none';
    if (!setup_fen) return;         // only opened, never applied
    setup_fen = null;
    setup_fen_msg('');
    PANEL_ROOT.getElementById('recheck')?.click(); // same path as Re-detect
}

// A board EXACTLY ONE SQUARE away from a position in the held line, or the same board with the other
// side to move, is a misread: every move changes at least two squares and flips the side. chess.com
// puzzle pages are rebuilt from piece elements, and a mid-animation poll read a queen as a WHITE KNIGHT;
// searched, it drew an engine arrow over the solution. Ignored, unless it persists past the tolerance:
// then it is the real board (a wait that cannot end is not a safety measure).
const MISREAD_TOLERANCE_MS = 1000;
let misread_board = null;   // the placement we are currently ignoring, and since when
let misread_since = 0;

function puzzle_misread(fen) {
    if (!puzzle_db_enabled() || !puzzle_solutions?.size) return false;
    const board = expand_placement(fen);
    if (!board) return false;
    const stm = String(fen).split(' ')[1] || 'w';
    let bad = false;
    for (const key of puzzle_solutions.keys()) {
        const [placement, known_stm] = key.split(' ');
        const known = expand_placement(placement);
        if (!known) continue;
        let diff = 0;
        for (let i = 0; i < 64 && diff < 2; i++) if (board[i] !== known[i]) diff++;
        // same board, same side to move: this IS that position
        if (diff === 0 && stm === known_stm) { misread_board = null; return false; }
        if (diff === 1 || (diff === 0 && stm !== known_stm)) bad = true;
    }
    if (bad) {
        const seen = puzzle_key(fen);
        if (misread_board !== seen) { misread_board = seen; misread_since = Date.now(); }
        else if (Date.now() - misread_since > MISREAD_TOLERANCE_MS) {
            console.warn('Mephisto: a board that cannot be a real position has persisted -- ' +
                         'treating it as real');
            return false;
        }
        return true;
    }
    misread_board = null;
    return false;
}

// a placement as a flat 64-char board ('.' = empty), or null
function expand_placement(fen) {
    const rows = String(fen).split(' ')[0].split('/');
    if (rows.length !== 8) return null;
    let out = '';
    for (const row of rows) {
        for (const c of row) out += /[1-8]/.test(c) ? '.'.repeat(Number(c)) : c;
    }
    return out.length === 64 ? out : null;
}

// Everything the panel SHOWS for a database answer (playing it is Autoplay's business, elsewhere).
// last_puzzle_answer is for the diagnostics: with the content script's `lastAimed` it tells a wrong
// answer from a right one clicked onto the wrong squares.
let last_puzzle_answer = null;

function show_puzzle_answer(uci) {
    try {
        last_puzzle_answer = `${uci} from ${puzzle_from_page ? 'page' : 'database'}`
            + (puzzle_rating ? ` (rated ${puzzle_rating})` : '')
            + ` for ${puzzle_key(last_eval.fen || '')}`
            + (puzzle_solutions ? ` [${puzzle_solutions.size} plies mapped]` : '');
    } catch (e) { last_puzzle_answer = `${uci} (context unavailable)`; }
    toggle_calculating(false);
    const fen = last_eval.fen;   // builders (re-run on a language change) must not read a later position
    update_best_move(() => i18n('panel.msg.puzzle_solution', 'Puzzle solution: {move}', {move: notate(fen, uci)}));
    // nothing searched this position: say there is no score (the line above says where the move came from)
    update_evaluation(() => i18n('panel.msg.no_eval', 'No evaluation - the answer was known'));
    last_eval.lines = [];        // no stale line to redraw
    draw_eval_bar_unevaluated(); // no stale bar
    // No stale WDL or NPS either: only the engine's info handler writes them, and NPS deliberately sticks
    // through a search, so the last search's numbers read as this position's.
    render_wdl(null);
    const npsEl = PANEL_ROOT.getElementById('nps');
    if (npsEl) npsEl.textContent = '';
}

// The position a certified instant reply was sent for: its own search's bestmove must not play the
// move path again (double-counted stats, a stray countdown). Cleared on every new position.
let instant_reply_fen = null;
// The position whose move Session Stats has counted: a resume, a held click or a puzzle retry re-sends
// the same move. Kept across a resume of the same position, cleared by any other.
let session_counted_fen = null;

// A finished board says so at once. The engine's `bestmove (none)` says it too, but Puzzle Mode searches
// nothing on their turn, so the mating move left the previous ply's "Checkmate in 1" (or -1) standing.
// Plain chess rules only: a variant's end is variant_result's business. True when the board is finished.
function show_board_result(fen) {
    if (config.variant && config.variant !== 'chess' && config.variant !== 'fischerandom') return false;
    let end;
    try { end = new Chess(config.variant, fen); } catch (e) { return false; }
    const mated = end.isCheckmate();
    if (!mated && !end.isStalemate()) return false;
    toggle_calculating(false);   // nothing is coming: the bar would run forever where nothing searches
    // builders, so a language change renames the result (see update_best_move)
    if (mated) {
        const winner = end.turn() === 'w' ? 'b' : 'w';
        update_evaluation(() => i18n('panel.msg.checkmate', 'Checkmate!'));
        update_best_move(() => i18n('panel.msg.wins', '{side} wins', {side: color_name(winner)}));
    } else {
        update_evaluation(() => i18n('panel.msg.stalemate', 'Stalemate!'));
        update_best_move(() => i18n('panel.msg.draw', 'Draw'));
    }
    return true;
}

function on_new_pos(fen, startFen, moves) {
    instant_reply_fen = null;
    held_eval_line = null;   // a reading held for the previous position
    // this call's push key, in a LOCAL so nothing below can attach it to another position (null when no
    // push is behind it: a pasted FEN, the panel board, a re-detect)
    const pushKeyForThisPosition = incoming_push_key;
    incoming_push_key = null;
    // before the repaint and the annotation clear: a misread must leave the panel exactly as it was
    if (puzzle_misread(fen)) {
        bgTrace('puzzle misread -- ignoring this poll', {fen: String(fen).split(' ')[0]});
        // including `turn` and the header switch, which the scrape wrote from THIS read (a flipped side left
        // a bestmove unplayed); restore from the deferred position if one is pending, else last_eval
        const held = puzzle_deferred?.fen || last_eval.fen;
        const held_turn = String(held || '').split(' ')[1];
        if (held_turn === 'w' || held_turn === 'b') { turn = held_turn; update_turn_badge(held); }
        return;   // deliberately WITHOUT promoting incoming_push_key: we are still on the old position
    }
    // against the counted position, not last_eval: a re-analysing setting blanks last_eval.fen and the re-search counted the move twice
    if (fen !== session_counted_fen) session_counted_fen = null;
    // the key stays LOCAL until last_eval adopts it below: adopted earlier, an early return left the
    // old position with the new key and a pending move clicked a stale answer into a live board (e6g8)
    clear_idle_reason();
    // warm the click path now: the first debugger attach cost 588 ms vs a 150 ms median (31 moves)
    // WARM THE CLICK PATH ON THE FIRST POSITION, not at the first click. Attaching the debugger the
    // clicks go through cost 588 ms on the first move of a game against a 150 ms median afterwards
    // (measured over 31 moves): the page asked for it only once a move was already waiting. Autoplay
    // will need it within moments anyway, so ask now, while the engine is still searching.
    if (!clicker_warmed && config.autoplay && !config.help_mode && !config.manual_mode && !config.python_autoplay_backend) {
        clicker_warmed = true;
        try { chrome.runtime.sendMessage({cdpWarm: true}, () => void chrome.runtime.lastError); } catch (e) { /* worker asleep: the first click still warms it */ }
    }
    // the header's side-to-move switch follows EVERY position, including one typed into the FEN box
    update_turn_badge(fen);

    console.log("on_new_pos", fen, startFen, moves);
    // PAINT FIRST: the small board visibly lagged the page when painted after the work below.
    // The annotations belong to the position that just left, so they go with it.
    try {
        hide_4pc_board();   // a normal position means the 14x14 renderer must give the host back
        board.position(fen);
        clear_annotations();
        clear_book_annotations();
        if (config.class_on_board) send_to_active_tab({clearMoveClass: true});   // the badge grades the move that LANDED here
    } catch (e) { /* board not built yet (first push before init finished) -- the next push paints it */ }
    opp_alert_on_new_pos(fen);
    last_pos = {startFen: startFen || null, moves: moves || ''}; // Copy PGN reads this
    clear_next_move_eta();
    humanize_roll = null;
    if (config.help_mode) request_clear_hint(); // position changed; last hint is stale
    // ...and so is the engine set kept for the book re-send, or an early book answer re-sent the old arrows
    engine_hint_arrows = [];
    // where they just captured, which makes our next move a recapture (a move list has no capture flag)
    last_capture_square = last_capture_from(startFen || fen, moves || '');
    premove_tracker = {fen: fen, startFen: startFen || fen, moves: moves || '', lines: {}}; // certifications belong to exactly one position
    // NEW GAME without a page reload (SPA rematches): per-game pacing, book, resign and history state
    // must not carry over. A DROP in plies to <= 4 is a restart; a mid-game mis-scrape can't trip it.
    const ply_count = moves ? moves.trim().split(/\s+/).filter(Boolean).length : 0;
    if (ply_count < prev_ply_count && ply_count <= 4) {
        opp_spend = null; opp_clock_mark = null; last_our_eval = null; opp_turn_at = 0;
        explorer_out_of_book = false; explorer_data = null; explorer_empty_streak = 0;
        // a new opponent and a new clock: a 15+10 base time must not reach the bullet game after it
        game_max_clock_s = 0; opp_prep_for = ''; opp_prep_book = null; opp_prep_games = 0;
        resign_streak = draw_streak = 0; end_game_sent = ''; end_game_key = ''; end_game_last = null;
        resign_refused = false;
        session_note_game(eval_history, eval_history_game, eval_history_side);   // fold into the session totals first
        eval_history = []; eval_seen = []; ply_facts = [];   // the facts too: left behind, they graded the new game
    }
    // fire the book lookup NOW so the answer has the whole search to arrive; never awaited
    request_explorer(fen);
    request_own_book(fen);
    maybe_player_book();
    request_tablebase(fen);
    request_puzzle_solution(fen);
    bgTrace('on_new_pos', {turn, autoplay: config.autoplay, puzzle: config.puzzle_mode,
        known: !!puzzle_pick(fen), fen: fen.split(' ')[0].slice(0, 46)});
    prev_ply_count = ply_count;
    // Decided HERE so the engine branch can be skipped, but PLAYED at the end (request_automove reads last_eval).
    // puzzle_have: the DATABASE holds a move. puzzle_known: the toggles let us PLAY it. Everything but the
    // move itself wants puzzle_have; using puzzle_known with Help or Autoplay off skipped the solution arrow.
    const puzzle_have = !!puzzle_pick(fen);
    const puzzle_known = puzzle_move_ready(fen);
    toggle_calculating(true);
    // after the progress bar, which would cover "White wins"; a finished board has no puzzle answer to wait for
    const board_over = show_board_result(fen);
    // SIZE THE SEARCH TO THE PACE: a clock-aware mode's think time becomes a deeper search, never under
    // the configured time unless hurrying. Humanize alone keeps the default (criticality is post-search).
    const pace = paced_move_target_ms(fen);
    // also drives the ponder budget (remote/native) and the per-turn thread cap (WASM)
    const our_turn = ((turn === 'w') ? 'white' : 'black') === our_side();
    let movetime = config.compute_time, clock_cap = null;
    if (pace != null) {
        const filled = Math.round(pace.ms - MOVE_MARGIN);
        movetime = pace.lowClock
            ? Math.max(50, Math.min(filled, Math.round(pace.ms)))
            : Math.max(config.compute_time, filled);
        movetime = Math.max(50, movetime);
        // humanize_pick holds the paced think to the flag guard, but a move costs at least its search
        if (our_turn && config.autoplay && !config.puzzle_mode && !config.help_mode && !config.manual_mode) clock_cap = pace_search_cap_ms(fen);
    } else {
        // humanize without a clock mode: fill the estimated human think
        const hz = humanize_presearch_ms(fen);
        if (hz != null) movetime = Math.max(config.compute_time, Math.round(hz - MOVE_MARGIN));
        // only our own move is on the clock: the search on their turn feeds Premove and the eval bar
        if (hz != null && our_turn && !config.manual_mode) clock_cap = hz_clock_rail(Number.MAX_VALUE, fen, true);
    }
    if (clock_cap != null) movetime = hz_search_ms(movetime, fen, clock_cap);
    // DEPTH MODE ON THE CLOCK: `go depth N` has no time limit, so the cap rides along as its ceiling and the
    // depth stays (review 09.12.2026: at 60 s, move 30, a 2167 ms cap left depth 25 unbounded; and a capped
    // search that dropped the depth ran the whole cap: 5+0 at move 10, Depth 10 became 9.4 s)
    let depth_ceiling = (clock_cap != null && clock_cap < Number.MAX_VALUE)
        ? Math.max(HZ_LOW_CLOCK_SEARCH_MS, Math.round(clock_cap - MOVE_MARGIN)) : null;
    const clamp = (ms) => { movetime = Math.min(movetime, ms); if (depth_ceiling != null) depth_ceiling = Math.min(depth_ceiling, ms); };
    // our first move with Humanize or a clock mode: a short search
    if (config.autoplay && (config.humanize || clock_aware()) && our_turn
        && first_move(fen)) clamp(FIRST_MOVE_SEARCH_MS);
    // a forced move needs no thinking time
    try {
        if (new Chess(config.variant, fen).moves().length === 1) clamp(config.compute_time);
    } catch (e) { /* a variant chess.js can't parse */ }

    // in time trouble every move is that move; applied last so it wins over the pacing modes
    if (in_time_trouble()) movetime = Math.min(movetime, TIME_TROUBLE_SEARCH_MS);
    search_start = Date.now();
    // start the countdown NOW, so the full time counts down while the engine thinks (not in Manual Mode)
    if (config.autoplay && !config.help_mode && !config.puzzle_mode && !config.manual_mode && our_turn) {
        const est = estimated_move_total_ms(fen);
        if (est) {
            // pre-roll the humanize outcome so the countdown shows it from the start
            if (config.humanize) humanize_roll = roll_humanize_category(fen);
            set_move_countdown(search_start + est.ms, est.source, humanize_roll ? humanize_roll.category : null);
        }
    }
    // Humanize's Maia read for this move, while the engine searches
    if (our_turn && (config.autoplay || config.human_error)) request_humanize_maia(fen);
    // ponder width is engine-agnostic, so it is set above the engine branch
    const ponder_now = config.ponder && !our_turn;
    premove_lines = ponder_now ? ponder_line_count(fen, moves ? moves.trim().split(' ').pop() : null) : 2;
    const want_multipv = ponder_now ? premove_lines : effective_multipv();

    // WAIT FOR THE DATABASE BEFORE SEARCHING: an engine finishing first failed puzzles the database
    // could solve. Deferred, not skipped. A deferral belongs to ONE position; left armed, its watchdog
    // re-entered on_new_pos for the position the page had left.
    const deferred_here = !!puzzle_deferred && puzzle_key(puzzle_deferred.fen) === puzzle_key(fen);
    if (puzzle_deferred && !deferred_here) { puzzle_deferred = null; clearTimeout(puzzle_defer_timer); }
    if (variant_switch_pending) { abandon_search(); return; }   // wrong rules until the reload, see maybe_autodetect_variant
    // not for a position the held line owns: no answer would ever end that wait
    if (puzzle_db_enabled() && !puzzle_have && !board_over && puzzle_answered !== puzzle_key(fen) && !puzzle_in_line(fen)) {
        puzzle_deferred = {fen, startFen, moves};
        abandon_search();
        toggle_calculating(true);
        // a re-push keeps its watchdog; re-armed every 1 s poll, a 1.5 s wait never ran out
        if (!deferred_here) {
            clearTimeout(puzzle_defer_timer);
            puzzle_defer_timer = setTimeout(() => {
                console.warn('Mephisto: the puzzle database did not answer in time -- searching anyway');
                puzzle_answered = puzzle_key(fen);   // do not wait again for this position
                release_deferred_search(fen);
            }, PUZZLE_LOOKUP_WAIT_MS);
        }
        return;
    }
    if (puzzle_have) {
        // THE MOVE IS ALREADY DECIDED: nothing is searched (Help Mode shows the database answer too).
        // No "display only" search for the score: its unplayable latch swallowed the NEXT position's move.
        abandon_search();
    } else if (config.puzzle_mode && (!our_turn || puzzle_in_line(fen))) {
        // their turn, or inside the held line: nothing to decide, so nothing is searched
        abandon_search();
        if (puzzle_in_line(fen)) draw_eval_bar_unevaluated();
    } else if (is_remote()) {
        // pure analysis and pondering get a long budget that the next position cuts short
        const open_ended = config.help_mode || !config.autoplay || config.manual_mode
                           || (config.ponder && !our_turn);
        // MULTIPV NEEDS A SEARCH THAT ENDS: native hosts emit lines 2..k only just before bestmove, so on
        // the hour-long rail Multi Lines showed one row (verified: time=3600000 gave no multipv tag in 15 s).
        // An Analysis Limit replaces the rail; nodes/depth still travel with a time ceiling.
        const limit = open_ended ? analysis_limit_value(config.analysis_limit_mode, config.analysis_limit) : null;
        const limit_depth = (limit != null && config.analysis_limit_mode === 'depth') ? limit : null;
        const limit_nodes = (limit != null && config.analysis_limit_mode === 'nodes') ? limit : null;
        // the HTTP Remote Engine cannot stream, so it never rides the hour-long rail
        const http_remote = config.engine === 'remote';
        let rt = (open_ended && !http_remote && !(uses_native() && want_multipv > 1)) ? 3600000 : movetime;
        if (limit != null) rt = (config.analysis_limit_mode === 'time') ? limit : Math.max(rt, 60000);
        // A NATIVE SEARCH CANNOT BE CALLED BACK (UCI `stop` is a no-op there): an hour-long orphan kept
        // the host busy into the next game, so it is capped. A typed limit is honoured up to a minute.
        if (uses_native()) rt = Math.min(rt, limit != null ? 60000 : NATIVE_MAX_RT);
        // Chrome ends a service worker whose fetch response takes over 30 s
        if (http_remote) rt = Math.min(rt, REMOTE_HTTP_MAX_RT);
        const posKey = moves ? `${startFen}|${moves}` : fen;
        // DEPTH MODE: the depth is the budget and the time only the ceiling; else Depth 25 searched 300 ms
        const move_budget = !open_ended || http_remote || (uses_native() && want_multipv > 1);
        if (move_budget && limit == null && searching_by_depth() && !in_time_trouble() && !uses_cloud()) {
            rt = Math.min(depth_ceiling ?? Infinity, http_remote ? REMOTE_HTTP_MAX_RT : NATIVE_MAX_RT);
        }
        const send_analysis = () => {
            if (uses_native() && native_inflight === posKey) {
                console.log('Mephisto: already analysing this position -- not issuing a second search');
                return;
            }
            const fresh = remote_result_gate(); // drop this result if the position moves on first
            // cleared however the promise settles, so a later push for this position can still search
            const settle = () => { if (native_inflight === posKey) native_inflight = null; };
            if (uses_native()) {
                native_inflight = posKey;
                if (rt <= 60000) {
                    setTimeout(() => {
                        if (native_inflight !== posKey) return;
                        console.warn('Mephisto: the engine never answered this search -- releasing ' +
                                     'it and asking again');
                        native_inflight = null;
                        // the same position's pushes are deduped: nothing else would ask again
                        retry_search_later('no answer');
                    }, rt + 6000);
                }
            }
            const want_depth = limit_depth || (searching_by_depth() ? config.compute_depth : null);
            request_remote_analysis(moves ? startFen : fen, rt, moves || null, want_depth, limit_nodes)
                .then(fresh(on_remote_result)).catch(fresh(on_remote_error)).finally(settle);
        };
        // MultiPV rides on the analyse request; the configure is for older hosts. FIRE AND FORGET:
        // awaited, one configure that never settled left the panel with no search at all.
        if (want_multipv !== remote_multipv_set) {
            remote_multipv_set = want_multipv;
            // on failure, forget what we think the host has so the next position re-pushes it
            request_remote_configure({MultiPV: want_multipv}).catch(() => { remote_multipv_set = null; });
        }
        send_analysis();
    } else if (wasm_engine_loading) {
        // a search sent now only queues behind the load and comes back as a zero-node bestmove;
        // initialize_engine drives this position once the preamble is in
        wasm_search_held = true;
    } else {
        // discards the superseded search's flushed bestmove, which could be the opponent's
        abandon_search();
        // pending Threads/Hash go in the stop/go gap, BEFORE the per-turn cap so the cap has the last word
        flush_engine_options();
        // the opponent's turn is background work: capped unless Pondering (Maia has no Threads)
        if (!is_one_pass()) {
            // only the in-game wait on the opponent is capped. 2, not 1: Premove certifies from this
            // search and one thread often never reached depth N; never above the user's own count.
            const bg_wait = config.autoplay && !config.help_mode && !config.manual_mode
                && !our_turn && !config.ponder;
            const want_threads = bg_wait ? Math.min(2, config.threads) : config.threads;
            if (want_threads !== search_threads_set) {
                send_engine_uci(`setoption name Threads value ${want_threads}`);
                search_threads_set = want_threads;
            }
        }
        // Re-assert the line count: humanize_rates() is read per pick, so a Mistakes/Blunders slider must
        // widen the list NOW; Pondering widens it to their candidate replies. Only when it changed: in the
        // stop/go gap each command waits behind a `go infinite` still tearing down.
        if (want_multipv !== search_multipv_set) {
            send_engine_uci(`setoption name MultiPV value ${want_multipv}`);
            search_multipv_set = want_multipv;
        }
        // Maia-2's SelfElo is the rating of the side TO MOVE, so it swaps per turn (only when the pair changes)
        if (config.engine === 'maia2') {
            const [self_elo, oppo_elo] = maia2_turn_elos(our_turn);
            if (`${self_elo}/${oppo_elo}` !== search_maia2_elos_set) {
                send_engine_uci(`setoption name SelfElo value ${self_elo}`);
                send_engine_uci(`setoption name OppoElo value ${oppo_elo}`);
                search_maia2_elos_set = `${self_elo}/${oppo_elo}`;
            }
        }
        send_engine_uci(moves ? `position fen ${startFen} moves ${moves}` : `position fen ${fen}`);
        // Manual Mode and pondering are open-ended too; abandon_search cuts a ponder off when they move
        if (config.help_mode || !config.autoplay || config.manual_mode || (config.ponder && !our_turn)) {
            // no move is owed: search to the Analysis Limit, infinite unless set
            send_engine_uci(`go ${analysis_go_args() || 'infinite'}`);
        } else if (searching_by_depth() && !in_time_trouble()) {
            // `go depth` only: a movetime beside it is a race that makes the instrument unreproducible. Our
            // move on a readable clock is no instrument: there the clock cap is the ceiling.
            send_engine_uci(`go depth ${config.compute_depth}${depth_ceiling != null ? ` movetime ${depth_ceiling}` : ''}`);
        } else if (searching_by_depth()) {
            // ...except in time trouble: depth mode sends no movetime, so the cap needs this branch
            send_engine_uci(`go movetime ${in_time_trouble() ? Math.min(movetime, TIME_TROUBLE_SEARCH_MS) : movetime}`);
        } else {
            send_engine_uci(`go movetime ${movetime}`);
        }
        search_active = true;
        if (is_one_pass()) one_pass_owed++;
    }

    if (config.simon_says_mode && ((turn === 'w') ? 'white' : 'black') !== our_side()) {
        draw_moves();
        request_console_log('Best Move: ' + notate(last_eval.fen, last_eval.bestmove));
    }
    last_eval = {fen, activeLines: 0, lines: new Array(config.multiple_lines), shallow: new Map(),
        lastMove: moves ? moves.trim().split(' ').pop() : null}; // opp's last move (humanize recapture check)
    // set together with last_eval, and only here, so the move reference describes the position reasoned on
    analysed_push_key = pushKeyForThisPosition;
    refresh_user_arrows();   // drawn arrows are re-rated for the board they now sit on
    // no search ran for a known solution, so the arrow is drawn from here. Both pieces of state are
    // traced: a position the line has passed leaves `known` true and the Map entry empty.
    const pick = puzzle_pick(fen);
    bgTrace('puzzle arrow', {pick: pick || null, known: puzzle_known,
        haveSolutions: !!puzzle_solutions, entries: puzzle_solutions ? puzzle_solutions.size : 0,
        key: puzzle_key(fen)});
    // after last_eval moved: the readout's "Puzzle database (Rating N)" label reads puzzle_pick(last_eval.fen)
    if (pick) { show_puzzle_answer(pick); draw_moves(); }
    if (puzzle_known) maybe_play_puzzle_move(fen);
}

// THE PAGE'S OWN WORD, where it gave one (a lichess start FEN: From Position, the analysis board).
// apply_castling_rights only guesses from the board; the page states the rights, so this only NARROWS.
// Standard chess only (chess960 rights are file letters).
function apply_page_rights(fen, pageRights) {
    if (pageRights == null || (config.variant && config.variant !== 'chess')) return fen;
    try {
        const fields = fen.split(' ');
        const kept = [...(fields[2] === '-' ? '' : fields[2])].filter(c => pageRights.includes(c)).join('') || '-';
        if (kept === fields[2]) return fen;
        fields[2] = kept;
        const patched = fields.join(' ');
        new Chess(config.variant, patched);
        return patched;
    } catch (e) {
        return fen;
    }
}

// The page's move counters (`mc-`, see fenToPuzString): a piece string serialises as "0 1".
function apply_page_counters(fen, pageCounters) {
    if (!pageCounters) return fen;
    const [half, full] = pageCounters;
    const fields = fen.split(' ');
    if (fields.length !== 6 || !/^\d+$/.test(half) || !/^[1-9]\d*$/.test(full)) return fen;
    // an en-passant square means a pawn just moved, which zeroes the halfmove clock whatever was sent
    fields[4] = fields[3] !== '-' ? '0' : half; fields[5] = full;
    return fields.join(' ');
}

// Castling rights for a position rebuilt from PIECES ALONE (chess.com puzzles): clear()+put() leaves "-",
// so the engine evaluated a position without them. Inferred from king and rook on their home squares,
// a guess that is wrong only for pieces that moved and came back. Standard chess only.
function apply_castling_rights(fen) {
    if (config.variant && config.variant !== 'chess') return fen;
    try {
        const c = new Chess(config.variant, fen);
        const home = (sq, type, color) => {
            const p = c.get(sq);
            return !!p && p.type === type && p.color === color;
        };
        let rights = '';
        if (home('e1', 'k', 'w')) {
            if (home('h1', 'r', 'w')) rights += 'K';
            if (home('a1', 'r', 'w')) rights += 'Q';
        }
        if (home('e8', 'k', 'b')) {
            if (home('h8', 'r', 'b')) rights += 'k';
            if (home('a8', 'r', 'b')) rights += 'q';
        }
        // an empty inference CLEARS the field: the piece-only rebuild arms KQkq 960-style, and chess.js
        // then offered O-O from kings on d4/d6 that no rook backs
        rights = rights || '-';
        const fields = fen.split(' ');
        if (fields[2] === rights) return fen;
        fields[2] = rights;
        const patched = fields.join(' ');
        new Chess(config.variant, patched); // reject a patch this chess.js won't parse
        return patched;
    } catch (e) {
        return fen;
    }
}

// The en-passant square for a position rebuilt from PIECES ALONE (chess.com puzzles serialise "-"), from
// the page's last-move highlight. Declared only when the capture is really available, or the hash changes.
function apply_ep_square(fen, lastMove) {
    if (!/^[a-h][1-8][a-h][1-8]$/.test(lastMove ?? '')) return fen;
    try {
        const [from, to] = [lastMove.slice(0, 2), lastMove.slice(2, 4)];
        if (from[0] !== to[0]) return fen;                       // not a straight push
        const moved = new Chess(config.variant, fen).get(to);
        if (!moved || moved.type !== 'p') return fen;             // not a pawn that landed there
        const stm = fen.split(' ')[1];
        if (moved.color === stm) return fen;                      // the mover must be the OTHER side
        const [fromRank, toRank] = [Number(from[1]), Number(to[1])];
        const double = (moved.color === 'w' && fromRank === 2 && toRank === 4)
                    || (moved.color === 'b' && fromRank === 7 && toRank === 5);
        if (!double) return fen;
        // an enemy pawn must stand beside the pushed pawn
        const file = to.charCodeAt(0);
        const board = new Chess(config.variant, fen);
        const adjacent = [file - 1, file + 1]
            .filter(f => f >= 'a'.charCodeAt(0) && f <= 'h'.charCodeAt(0))
            .map(f => board.get(String.fromCharCode(f) + to[1]));
        if (!adjacent.some(p => p && p.type === 'p' && p.color === stm)) return fen;

        const fields = fen.split(' ');
        fields[3] = to[0] + ((moved.color === 'w') ? '3' : '6');
        const patched = fields.join(' ');
        new Chess(config.variant, patched); // reject a patch this chess.js won't parse
        return patched;
    } catch (e) {
        return fen;
    }
}

function parse_position_from_response(txt) {
    const siteNames = {li: 'Lichess.org', cc: 'Chess.com', bt: 'BlitzTactics.com', tt: 'TakeTakeTake'};

    function parse_position_from_moves(txt, startFen = null) {
        const directKey = (startFen) ? `${startFen}_${txt}` : txt;
        const directHit = fen_cache.get(directKey);
        if (directHit) { // reuse position
            turn = directHit.fen.charAt(directHit.fen.indexOf(' ') + 1);
            return directHit;
        }

        let record;
        const lastMoveRegex = /([\w-+=#]+[*]+)$/;
        const indirectHit = fen_cache.get(directKey.replace(lastMoveRegex, ''));
        if (indirectHit) { // append newest move
            const chess = new Chess(config.variant, indirectHit.fen);
            const moveReceipt = chess.move(txt.match(lastMoveRegex)[0].split('*****')[0]);
            turn = chess.turn();
            record = {fen: chess.fen(), startFen: indirectHit.startFen, moves: indirectHit.moves + ' ' + moveReceipt.lan}
        } else { // perform all moves
            const chess = new Chess(config.variant, startFen);
            const sans = txt.split('*****').slice(0, -1);
            let moves = '';
            for (const san of sans) moves += chess.move(san).lan + ' ';
            turn = chess.turn();
            record = {fen: chess.fen(), startFen: chess.startFen(), moves: moves.trim()};
        }

        fen_cache.set(directKey, record);
        return record;
    }

    // isStartPos: a game's move-0 position (chess960 / "From Position"), not a puzzle
    function parse_position_from_pieces(txt, isStartPos = false) {
        const directHit = fen_cache.get(txt);
        if (directHit) { // reuse position
            turn = directHit.fen.charAt(directHit.fen.indexOf(' ') + 1);
            return directHit;
        }

        const chess = new Chess(config.variant);
        chess.clear(); // clear the board so we can place our pieces
        // clear()+put() can never hold castling rights, so the replay died on its first O-O ("Invalid
        // move") for every "From Position" game. Arm the bits first so the placements register the
        // king/rook squares (chess960 too). Only for a start position: a puzzle's king has usually moved.
        if (isStartPos) {
            chess.setCastlingRights('w', {k: true, q: true});
            chess.setCastlingRights('b', {k: true, q: true});
        }
        const [playerTurn, ...tokens] = txt.split('*****').slice(0, -1);
        // `lm-<from><to>` is the page's last-move highlight, sent for the en-passant square
        let lastMove = null, pageRights = null, pageCounters = null;
        for (const token of tokens) {
            if (token.startsWith('lm-')) { lastMove = token.slice(3); continue; }
            if (token.startsWith('cr-')) { pageRights = token.slice(3); continue; }   // see fenToPuzString
            if (token.startsWith('mc-')) { pageCounters = token.slice(3).split('-'); continue; }   // ditto
            const attributes = token.split('-');
            chess.put({type: attributes[1], color: attributes[0]}, attributes[2]);
        }
        if (isStartPos) {
            // keep only the rights the board backs: an unbacked right is an illegal FEN, which crashes the wasm engine
            for (const color of ['w', 'b']) {
                const backed = chess._rooksInitial[color].reduce((flags, r) => flags | r.flag, 0);
                chess._castling[color] &= backed;
            }
        }
        chess.setTurn(playerTurn);
        turn = chess.turn();

        // a mid-animation scrape or wrong turn guess can yield a position where the side to move
        // could capture the king - searching such a position crashes the stockfish wasm (OOB)
        const opponent = (turn === 'w') ? 'b' : 'w';
        if (chess._isKingAttacked(opponent)) {
            throw Error('illegal position scraped (opponent king en prise)');
        }

        // the STANDARD initial array only occurs at move 0, so its rights are KQkq by fact. lichess has no
        // move list before the first move, and this path serialised "w - -" (no castling, no explorer match).
        if (!isStartPos && chess.fen().split(' ')[0] === INITIAL_PLACEMENT) {
            return parse_position_from_pieces(txt, true); // isStartPos=true -> cannot recurse again
        }

        // both patches restore what the piece scrape cannot carry; castling reads placement only
        const record =  {fen: apply_page_counters(apply_ep_square(apply_page_rights(apply_castling_rights(chess.fen()), pageRights), lastMove), pageCounters)};
        fen_cache.set(txt, record);
        return record;
    }

    const metaTag = txt.substring(3, 8);
    const prefix = metaTag.substring(0, 2);
    detected_prefix = prefix;
    set_detection_status(prefix === 'cb'
        ? i18n('panel.position_detected_on', 'Position detected on {site}', {site: 'ChessBase Tactics'})
        : siteNames[prefix] && i18n('panel.detected_on', 'Game detected on {site}', {site: siteNames[prefix]}));
    txt = txt.substring(11);

    if (metaTag.includes('var')) {
        if (txt.includes('&')) { // a custom start position is shipped along (chess960 / "From Position")
            const puzTxt = txt.substring(0, txt.indexOf('&'));
            const fenTxt = txt.substring(txt.indexOf('&') + 6);
            // `true` = move-0 position, so castling rights are inferred from the board
            return parse_position_from_moves(fenTxt, parse_position_from_pieces(puzTxt, true).fen);
        }
        return parse_position_from_moves(txt);
    } else if (metaTag.includes('puz')) { // chess.com & blitztactics.com puzzle pages
        return parse_position_from_pieces(txt);
    } else if (metaTag === 'cbfen' || metaTag === 'ccgeo') { // a complete FEN shipped as-is: ChessBase, and
        // the chess.com variants boards read geometrically (no move list to replay)
        turn = txt.split(' ')[1] || 'w';
        return {fen: txt};
    } else { // chess.com and lichess.org pages
        return parse_position_from_moves(txt);
    }
}

// The last engine line the evaluation row was given: a Tablebase Display change rebuilds the row from it.
// A string, or a builder that formats it in the loaded language (apply_language re-runs it).
let last_eval_string = null;

// Both readings on one line, each named (`Score: 2.31 at depth 24 / Tablebase: winning, DTZ 27`): an
// estimate and a result, side by side. With no tablebase answer the engine's number stands.
function update_evaluation(eval_src) {
    if (eval_src != null) last_eval_string = eval_src;
    const eval_string = readout_text(eval_src);
    if (eval_string != null && config.computer_evaluation) {
        const tb = tb_show_tb() ? tablebase_label() : '';
        const engine = tb_show_engine() ? eval_string : '';
        PANEL_ROOT.getElementById('evaluation').innerHTML =
            [engine, tb].filter(Boolean).join(' / ') || eval_string;
    }
}

// --- Why this move: names only motifs the position itself establishes (fork, promotion, a capture that
// wins material, mate); pins and skewers need judgement, and a confidently wrong reason is worse than none.
const REASON_PIECE_CP = {p: 100, n: 320, b: 330, r: 500, q: 900, k: 0};
const REASON_FORK_MIN = 320; // only a knight or better counts as a forked target

// The most valuable piece the side to move could take for free (a defended piece is a trade), or null.
// Cached per position: with Explain Moves on it was 344 ms of a 45 s game, a quarter of the page-thread work.
function biggest_hanging(fen, victimColor) {
    // boxed: the cache cannot hold a bare null
    return chess_memoized(`hang|${config.variant}|${fen}|${victimColor}`, () => ({v: biggest_hanging_now(fen, victimColor)})).v;
}

function biggest_hanging_now(fen, victimColor) {
    try {
        const c = new Chess(config.variant, fen);
        if (c.turn() === victimColor) c.setTurn(victimColor === 'w' ? 'b' : 'w');
        let best = null;
        for (const m of c.moves({verbose: true})) {
            if (!m.captured) continue;
            const cp = REASON_PIECE_CP[m.captured] || 0;
            if (cp < REASON_FORK_MIN) continue;
            const probe = new Chess(config.variant, c.fen());
            const rec = probe.move({from: m.from, to: m.to, promotion: m.promotion});
            if (!rec) continue;
            const defended = probe.moves({verbose: true}).some(r => r.to === m.to);
            if (defended && cp <= (REASON_PIECE_CP[m.piece] || 0)) continue;  // an even trade is not a threat
            const name = ({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})[m.captured];
            if (!best || cp > best.cp) best = {cp, name};
        }
        return best;
    } catch (e) {
        return null;
    }
}

// The tablebase's own reason, read straight off the probe's move list (categories are from the side
// to move AFTER each move, so 'loss' loses for THEM). Silent unless the probe scored this exact move.
function tablebase_reason(fen, uci) {
    if (!tablebase_data || tablebase_data.fen !== fen) return '';
    const moves = tablebase_data.moves || [];
    const me = moves.find(m => m.uci === uci);
    if (!me) return '';
    const root = tablebase_data.category;
    // under a real 'win' a child 'blessed-loss' throws the win away (50-move rule); under 'cursed-win' it is the win
    const wins = (m) => m.category === 'loss' || (root === 'cursed-win' && m.category === 'blessed-loss');
    const holds = (m) => m.category === 'draw';
    // a child's dtm/dtz is negative while THEY lose, so the largest is the fastest finish
    const fastest = (pool) => {
        const useDtm = pool.every(m => typeof m.dtm === 'number');
        const val = (m) => useDtm ? m.dtm : m.dtz;
        const top = Math.max(...pool.map(val));
        return {best: val(me) === top, useDtm};
    };
    if (root === 'win' || root === 'cursed-win') {
        if (!wins(me)) return '';
        const pool = moves.filter(wins);
        if (pool.length === 1) return 'only move that wins';
        const {best, useDtm} = fastest(pool);
        if (!best) return 'keeps the win';
        return useDtm ? 'fastest mate' : 'converts fastest';
    }
    if (root === 'draw') {
        if (!holds(me)) return '';
        return moves.filter(holds).length === 1 ? 'only move that draws' : 'holds the draw';
    }
    if (root === 'loss' || root === 'blessed-loss') {
        // everything loses: the reason is that this one loses SLOWEST
        const {best} = fastest(moves.filter(m => m.category === 'win' || m.category === 'cursed-win'));
        return best ? 'holds out longest' : '';
    }
    return '';
}

function move_reason(fen, uci) {
    if (!config.move_reason) return '';
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci ?? '')) return '';
    try {
        const before = new Chess(config.variant, fen);
        const from = uci.slice(0, 2), to = uci.slice(2, 4);
        const mover = before.get(from);
        if (!mover) return '';
        // Chess960 engines write castling as king-takes-own-rook (e1h1): our own piece on `to` is no capture
        // (it read "wins a rook" and skipped the saves/threatens checks)
        const target = before.get(to);
        const captured = target && target.color !== mover.color ? target : null;
        const rec = before.move({from, to, promotion: uci[4]});
        if (!rec) return '';

        const reasons = [];
        if (before.isCheckmate()) return 'checkmate';
        // a solved position answers "why this move" better than any tactic
        const tb_why = tablebase_reason(fen, uci);
        if (tb_why) reasons.push(tb_why);
        if (uci[4]) reasons.push(`promotes to ${({q: 'a queen', r: 'a rook', b: 'a bishop', n: 'a knight'})[uci[4]]}`);

        // a capture is only named when it WINS something
        if (captured) {
            const gain = REASON_PIECE_CP[captured.type] || 0;
            const defended = before.moves({verbose: true}).some(m => m.to === to);
            if (!defended) reasons.push(`wins a ${({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})[captured.type]}`);
            else if (gain - (REASON_PIECE_CP[mover.type] || 0) >= 100) reasons.push('wins material');
        }

        // fork: what OUR piece on `to` could take, with the turn flipped back
        const after = new Chess(config.variant, before.fen());
        after.setTurn(mover.color);
        let targets = 0;
        try {
            for (const m of after.moves({square: to, verbose: true})) {
                if (m.captured && (REASON_PIECE_CP[m.captured] || 0) >= REASON_FORK_MIN) targets++;
            }
        } catch (e) { /* flipping the turn made an illegal position */ }
        const givesCheck = before.isCheck();
        // "check, forking" read like a cut-off sentence
        if (targets >= 2) reasons.push('a fork');
        else if (givesCheck && targets >= 1) reasons.push('a fork with check');
        else if (givesCheck) reasons.push('check');

        // WHAT IT STOPS: the opponent's best capture from the position we came FROM, gone after this move.
        // Never off a CHECKING move: the capture is illegal this ply, so an unrelated rook check read "saves the queen".
        if (!captured && !givesCheck) {
            const threat = biggest_hanging(fen, mover.color);
            if (threat) {
                const still = biggest_hanging(before.fen(), mover.color);
                if (!still || still.cp < threat.cp) reasons.push(`saves the ${threat.name}`);
            }
        }

        // WHAT IT THREATENS: what WE can take next that we could not before
        if (!captured && targets < 2 && !givesCheck) {
            const now = biggest_hanging(before.fen(), mover.color === 'w' ? 'b' : 'w');
            const was = biggest_hanging(fen, mover.color === 'w' ? 'b' : 'w');
            if (now && (!was || now.cp > was.cp)) reasons.push(`threatens the ${now.name}`);
        }

        return reasons.join(', ');
    } catch (e) {
        return '';
    }
}

let move_reason_key = null, move_reason_memo = '';

// move_reason answers in English (the suite pins the phrases); translated here, where it is shown
const WHY_KEY = (() => {
    const k = {'checkmate': 'checkmate', 'only move that wins': 'only_wins', 'keeps the win': 'keeps_win',
        'fastest mate': 'fastest_mate', 'converts fastest': 'converts_fastest', 'only move that draws': 'only_draws',
        'holds the draw': 'holds_draw', 'holds out longest': 'holds_out', 'wins material': 'wins_material',
        'a fork': 'fork', 'a fork with check': 'fork_check', 'check': 'check'};
    for (const [l, n] of Object.entries({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})) {
        if (l !== 'p') k[`promotes to a ${n}`] = `promotes_${l}`;
        k[`wins a ${n}`] = `wins_${l}`; k[`saves the ${n}`] = `saves_${l}`; k[`threatens the ${n}`] = `threatens_${l}`;
    }
    return k;
})();
function why_text(text) {
    return text.split(', ').map(p => WHY_KEY[p] ? i18n(`panel.why.${WHY_KEY[p]}`, p) : p).join(', ');
}

function render_move_reason(uci) {
    const el = PANEL_ROOT.getElementById('move-reason');
    if (!el) return;
    // memoized: this runs on every info frame, and move_reason builds a probe board per capture
    const key = `${last_eval.fen}|${uci || ''}|${config.move_reason}`
        // the probe usually lands after the first render, so it is part of the key
        + `|${tablebase_data?.fen === last_eval.fen ? `${tablebase_data.moves?.[0]?.uci}:${tablebase_data.dtm ?? ''}` : ''}`;
    if (key !== move_reason_key) {
        move_reason_key = key;
        move_reason_memo = move_reason(last_eval.fen, uci);
    }
    const text = move_reason_memo;
    el.textContent = text ? i18n('panel.why', 'Why: {text}', {text: why_text(text)}) : '';
    el.hidden = !text;
}

// How much better the best move is than the second best, from the MultiPV lines on screen.
// Silent at Multi Lines 1: it never widens the search to find a gap. Silent for policy nets too (no per-line score).
const CONFIDENCE_ONLY_MOVE_CP = 150; // best is winning by this much more -> effectively forced
const CONFIDENCE_EQUAL_CP = 20;      // within this -> genuinely a choice

function move_confidence_label() {
    try {
        if (!last_eval.fen || config.simon_says_mode) return '';
        // a single legal move is "Only move" whatever the engine reports
        const legal = chess_memoized(`legal|${config.variant}|${last_eval.fen}`,   // see move_possible_here
            () => new Chess(config.variant, last_eval.fen).moves().length);
        if (legal === 1) return i18n('panel.conf.only_move', 'Only move');
        const a = last_eval.lines?.[0], b = last_eval.lines?.[1];
        if (!a || !b) return '';
        // Maia and Elite Leela (policy nets, `maiaprob`) put the one position eval on every line: the gap is
        // always 0 and read "Several equal" even at 70% vs 5%. Their lines table shows the probabilities.
        if (a.maiaprob != null || b.maiaprob != null) return '';
        // mate scores don't subtract meaningfully against centipawns
        if (a.mate != null || b.mate != null) {
            return (a.mate != null && b.mate == null) ? i18n('panel.conf.only_line_mates', 'Only line that mates') : '';
        }
        if (typeof a.score !== 'number' || typeof b.score !== 'number') return '';
        const gap = Math.abs(a.score - b.score);
        // two decimals in every label, like the score line: 1.49 read "+1.49 over #2" and 1.50 "Clearly best (+1.5)"
        if (gap >= CONFIDENCE_ONLY_MOVE_CP) return i18n('panel.conf.clearly_best', 'Clearly best (+{gap})', {gap: (gap / 100).toFixed(2)});
        if (gap <= CONFIDENCE_EQUAL_CP) return i18n('panel.conf.several_equal', 'Several equal');
        return i18n('panel.conf.over_second', '+{gap} over #2', {gap: (gap / 100).toFixed(2)});
    } catch (e) {
        return '';
    }
}

// The tablebase verdict and the confidence gap get their OWN line: appended to the move text, the
// nowrap 378px column clipped them mid-word. tablebase_label() sits on the evaluation line instead.
function readout_extras() {
    const extra = [puzzle_label(), move_confidence_label(), human_reply_label(),
                   second_opinion_label(), human_error_label(), opp_prep_label(), player_book_label(), safety_net_label(),
                   session_stats_label()].filter(Boolean).join(' · ');
    return extra ? `<span class="line1-extra">${extra}</span>` : '';
}

// line1: the readout HTML, or a builder of it; a builder is re-run on a language change (apply_language).
function update_best_move(line1) {
    if (line1 != null) {
        last_best_move_line = line1;
        PANEL_ROOT.getElementById('chess_line_1').innerHTML = readout_text(line1) + readout_extras();
    }
}

// --- Why nothing is happening: one sentence in the panel, since silence drew three "autoplay is
// broken" reports about refusals by design. The detail goes to the trace.
let idle_reason_text = '';
// a short hold for a requested answer: engine frames clear the line, and wiped the self-test result
// within a frame (measured 12.09.2026). A real reason still wins.
let idle_hold_until = 0;
const MOVE_DROPPED_HOLD_MS = 2500;   // long enough to read a one-line reason

function set_idle_reason(text) {
    if (!text && Date.now() < idle_hold_until) return;
    idle_reason_text = text || '';
    const el = PANEL_ROOT.getElementById('idle-reason');
    if (!el) return;
    el.textContent = idle_reason_text;
    el.hidden = !idle_reason_text;
}
const clear_idle_reason = () => set_idle_reason('');
let last_best_move_line = null; // the readout (or its builder) without the tablebase suffix, so it can be re-rendered

// the tablebase answer arrives after the readout is drawn, so re-render with the verdict appended
function update_best_move_suffix() {
    if (last_best_move_line == null) return;
    const el = PANEL_ROOT.getElementById('chess_line_1');
    if (el) el.innerHTML = readout_text(last_best_move_line) + readout_extras();
}

// navigator.clipboard needs a secure context and focus; the execCommand fallback covers the rest.
async function copy_text(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (e) { /* fall through */ }
    // in-page the fallback stays in the closed panel root: on the SITE's body a page MutationObserver
    // could read the text. With no panel root in-page there is nowhere private, so no fallback.
    const host = (PANEL_ROOT !== document) ? PANEL_ROOT
        : (IS_CONTENT_SCRIPT ? null : (document.body || document.documentElement));
    if (!host) return false;
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
        const prev = PANEL_ROOT.activeElement;   // the shadow root's, or the popup page's
        host.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        try { prev?.focus?.(); } catch (e) { /* gone */ }
        return ok;
    } catch (e) {
        return false;
    }
}

// Copy `text` and flash a receipt for 900 ms: ✓ / ✕ on the icon (Copy FEN, Copy PGN), or the words on a
// text button (Copy Analysis), which has no icon and showed nothing. Nothing to copy (no position, no
// moves yet) is a receipt too: the click did nothing visible before. The label is saved once per flash
// and one restore is pending per button: a second click inside the window saved the ✓ as the label and
// put it back after the first restore, for good.
const copy_receipt_timers = new Map();
async function copy_to_button(id, text) {
    const btn = PANEL_ROOT.getElementById(id);
    const ok = text ? await copy_text(text) : false;
    if (!btn) return;
    const icon = btn.querySelector('.mp-icon');
    const el = icon || btn;
    if (!copy_receipt_timers.has(id)) el.dataset.copyLabel = el.textContent;
    el.textContent = icon ? (ok ? '✓' : '✕')
        : !text ? i18n('panel.copy_nothing', 'Nothing')
        : ok ? i18n('panel.copied', 'Copied') : i18n('panel.copy_failed', 'Failed');
    clearTimeout(copy_receipt_timers.get(id));
    copy_receipt_timers.set(id, setTimeout(() => {
        copy_receipt_timers.delete(id);
        // a translated label is looked up again: the language may have changed during the flash
        el.textContent = el.dataset.i18n ? i18n(el.dataset.i18n, el.dataset.copyLabel) : el.dataset.copyLabel;
    }, 900));
}

// Everything the panel shows about this position as plain text (not markdown: it gets pasted anywhere)
function analysis_text() {
    const fen = last_eval.fen;
    if (!fen) return null;
    // In the panel's language, as the tablebase line below it already was (a German copy read "Score: 2.31
    // at depth 24" over "Endspieldatenbank: gewinnt"); FEN and SAN are the same in every language.
    const out = [`FEN: ${fen}`, i18n('panel.copy_engine', 'Engine: {name}', {name: engine_label()})];
    const top = last_eval.lines?.[0];
    // A one-pass net's lines carry `maiaprob`: its score is an expected score with no real depth, and each
    // line's number is the move's probability, as the panel row and the alt lines print them (the copy
    // said "Score: +2.24 at depth 1" beside a "78%" row)
    if (top && top.maiaprob != null && !('mate' in top && top.mate != null)) {
        out.push(i18n('panel.msg.expected_score', 'Expected score for White: {pct}%', {pct: one_pass_pct(top.score)}));
    } else if (top) {
        // #N / #-N like the rows and the PGN %eval: the score is White-relative, so "mate in -3" (Black
        // mates in 3) read as a negative distance
        const score = ('mate' in top && top.mate != null) ? `#${top.mate}` : pawns_text(top.score);
        out.push(i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}', {score, depth: top.depth ?? '?'}));
    }
    const tb = tablebase_label();
    if (tb) out.push(tb);
    for (let i = 0; i < (last_eval.activeLines || 0); i++) {
        const l = last_eval.lines?.[i];
        if (!l || !l.move) continue;
        const score = (l.maiaprob != null) ? `${fmt_num(l.maiaprob / 100, 1)}%`
            : ('mate' in l && l.mate != null) ? `#${l.mate}` : pawns_text(l.score);
        // the PV in the panel's Move Notation
        out.push(`${i + 1}. ${notate(fen, l.move)} (${score})${l.pv ? '  ' + pv_text(fen, l.pv) : ''}`);
    }
    return out.join('\n');
}

// A pv as SAN (or uci, following Move Notation), replayed once from the position it belongs to.
function pv_text(fen, pv) {
    const ucis = pv_moves(pv);
    if (!ucis.length) return '';
    if (config.move_notation !== 'san') return ucis.join(' ');
    try {
        const chess = new Chess(config.variant, fen);
        const san = [];
        for (const uci of ucis) {
            const m = chess.move(uci);
            if (!m) break;
            san.push(m.san);
        }
        return san.join(' ');
    } catch (e) { return ucis.join(' '); }
}

// One ply's `{[%eval ...] [%depth ...]}`, or '' when the ply was never evaluated (eval_seen decides:
// record_eval_history fills gaps with a copy so the graph stays a curve).
function game_log_comment(ply) {
    if (!eval_seen[ply]) return '';
    const f = ply_facts[ply];
    const line = f?.lines?.[0];
    if (!line) return '';
        // ALREADY WHITE-RELATIVE (the info parsers normalise once): a flip made 1.e4 read -0.30
    const white = (typeof line.mate === 'number' && !Number.isNaN(line.mate))
        ? `#${line.mate}`
        : (typeof line.score === 'number' ? (line.score / 100).toFixed(2) : null);
    if (white == null) return '';
    const depth = f.depth ? ` [%depth ${f.depth}]` : '';
    return `{[%eval ${white}]${depth}}`;
}

// Provenance tags: the standard `Annotator`, everything else namespaced `Mephisto` so no reader finds our
// meaning on a tag it knows. Not in the movetext: a comment before move 1 is mishandled by some readers.
function pgn_provenance_tags() {
    const engine = engine_label();
    const net = engine_net_seen ? ` net ${engine_net_seen}` : '';
    const budget = searching_by_depth() ? `depth ${config.compute_depth}` : `${config.compute_time}ms`;
    let version = '';
    try { version = chrome.runtime.getManifest().version; } catch (e) { /* no runtime here */ }
    const modes = ['autoplay', 'humanize', 'clock_mode', 'mirror_mode', 'premove', 'tablebase',
                   'book_play', 'player_book', 'complexity_clock', 'human_times']
        .filter(k => config[k]).concat(config.playstyle === 'fighter' ? ['fighter'] : []);
    const tags = [
        `[Annotator "Mephisto${version ? ' ' + version : ''}"]`,
        `[MephistoEngine "${engine}${net}"]`,
        `[MephistoSearch "${budget}, MultiPV ${config.multiple_lines}, threads ${config.threads}"]`,
    ];
    if (modes.length) tags.push(`[MephistoModes "${modes.join(' ')}"]`);
    return tags.map(t => t.replace(/[\r\n]+/g, ' '));
}

// The game so far, as PGN from history()'s SAN (chess.js has no pgn()). Null when there is nothing
// to copy or the variant is one chess.js can't replay (see CHESSJS_VARIANTS).
function current_pgn() {
    const {startFen, moves} = last_pos;
    if (!moves) return null;
    let san;
    try {
        const chess = new Chess(config.variant, startFen || undefined);
        for (const uci of moves.split(' ').filter(Boolean)) chess.move(uci);
        san = chess.history();
    } catch (e) { return null; }
    if (!san.length) return null;

    const tags = [`[Variant "${config.variant}"]`, ...pgn_provenance_tags()];
    // A non-standard start needs SetUp+FEN, or the PGN reads back as a different game.
    if (startFen) tags.push('[SetUp "1"]', `[FEN "${startFen}"]`);

    // Number from the start position: a From-Position game can begin at any move, black to play.
    const fields = (startFen || '').split(' ');
    let num = parseInt(fields[5]) || 1;
    let black = fields[1] === 'b';
    let body = '';
    for (let i = 0; i < san.length; i++) {
        if (!black) body += `${num}. `;
        else if (i === 0) body += `${num}... `; // black to move at the start needs the ellipsis once
        body += san[i] + ' ';
        // The panel's live eval after each measured ply, as `{[%eval 0.31] [%depth 22]}` (lichess and
        // chess.com read it). Filler plies get no comment.
        if (config.game_log) {
            const c = game_log_comment(i + 1);
            if (c) body += c + ' ';
        }
        if (black) num++;
        black = !black;
    }
    return `${tags.join('\n')}\n\n${body.trim()}`;
}

// Copy PGN's PGN into Game Review: the worker opens the tab, as the panel cannot open an extension
// page (see openOptions). A game Copy PGN refuses is refused here too.
function review_game() {
    const pgn = current_pgn();
    if (!pgn) {
        set_idle_reason(i18n('panel.review_nothing', 'No moves to review yet.'));
        idle_hold_until = Date.now() + 10000;   // or the next engine frame clears it at once
        return true;
    }
    chrome.runtime.sendMessage({openReview: pgn});
    return true;
}

// The element the panel's own classes live on: the panel body in-page, <body> in the toolbar popup.
function panel_body() {
    return (PANEL_ROOT === document) ? document.body : PANEL_ROOT.getElementById('mephisto-panel-body');
}

// Compact mode: status, move lines and score only. Its toggle is in the title bar, not among the
// contents it hides.
function toggle_compact() {
    config.compact = !config.compact;
    MephistoConfig.set('compact', config.compact);
    apply_compact();
}

// System follows prefers-color-scheme live; one listener per document reads config.theme each time.
function apply_theme() {
    panel_body()?.classList.toggle('mephisto-dark', MephistoConfig.themeIsDark(config.theme));
    // The toolbar popup's first paint reads this mirror (theme-early.js). Only MephistoConfig.set on an
    // extension page writes it, so a theme the worker stored (the install default) never reached it.
    // Never in-page: that localStorage is the SITE's.
    if (!IS_CONTENT_SCRIPT) { try { localStorage.setItem('theme', JSON.stringify(config.theme)); } catch (e) { /* this open only */ } }
}
let theme_mq = null;
function watch_system_theme() {
    if (theme_mq) return;
    try {
        theme_mq = matchMedia('(prefers-color-scheme: dark)');
        theme_mq.addEventListener('change', apply_theme);
    } catch (e) { /* no matchMedia: System reads as light */ }
}

function apply_compact() {
    panel_body()?.classList.toggle('mephisto-compact', !!config.compact);
    // The panel is a fixed-size box the content script scales, so it must resize it too (no-op in
    // the toolbar popup).
    self.MephistoContent?.setPanelCompact?.(!!config.compact);
}

// A missing native host fails silently. `ping` probes it without launching the engine; WASM engines
// are bundled and hide the dot.
async function refresh_engine_health() {
    const el = PANEL_ROOT.getElementById('engine-health');
    if (!el) return;
    if (!NATIVE_ENGINES.includes(config.engine)) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.className = 'probing';
    el.title = i18n('panel.native_host_probing', 'Checking the native host…');
    const want = config.engine; // a switch mid-probe must not let a stale result paint the new engine
    const frame = await native_host_probe(native_port_name());
    if (config.engine !== want) return;
    const ok = !!frame, old = ok && native_host_outdated(frame);
    if (old) bgTrace('native host out of date', {engine: want, protocol: frame.protocol ?? 'none', want: NATIVE_HOST_PROTOCOL});
    el.className = old ? 'old' : ok ? 'ok' : 'down';
    el.title = old ? i18n('panel.native_host_old', 'Native host out of date - {hint}, then reload the page.', {hint: native_update_hint()})
        : ok ? i18n('panel.native_host_ok', 'Native host is responding') : i18n('panel.native_host_down', 'Native host not responding - {hint}', {hint: native_setup_hint()});
}

// A variant chess.js can't replay says so, not a normal status over the wrong position.
function set_detection_status(text) {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    if (!CHESSJS_VARIANTS.includes(config.variant)) {
        show_detection(el, i18n('panel.msg.variant_no_analysis', '{name}: analysis not supported', {name: variant_label(config.variant)}));
        el.classList.add('unsupported');
        return;
    }
    el.classList.remove('unsupported');
    show_detection(el, text);
}

// Translated here, and only while the line still shows the idle text (English markup or the last
// translation): a data-i18n attribute overwrote live statuses on every language load.
const IDLE_DETECTION_EN = 'No Chess Game Detected';
function paint_idle_detection() {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    const shown = el.textContent.trim();
    if (shown !== IDLE_DETECTION_EN && shown !== el.dataset.idle) return;   // a live status: leave it
    el.textContent = el.title = el.dataset.idle = i18n('panel.no_chess_game_detected', IDLE_DETECTION_EN);
}

function panel_reload() {
    if (IS_CONTENT_SCRIPT) {
        // the stash may lag setup_fen (a turn flip, a move on the panel board): park the current one
        if (self.MephistoContent?.reopenPanel) { stash_setup_state(); panel_rebuild_pending = true; }
        self.MephistoContent?.reopenPanel?.(); return;
    }
    const reload = () => location.reload();
    park_setup_state().then(reload, reload);
}

// The toolbar popup's dead-relay detector (the in-page panel is orphaned with its content script,
// see stop_if_orphaned). Chrome names the cause, so report which:
//   "Receiving end does not exist"  -> no live content script: the extension was reloaded and the tab
//                                      was not, OR a page no extension may script (chrome://, the
//                                      new-tab page, the Web Store) -- the tab's URL tells them apart
//   "Cannot access contents of..."  -> no host permission for this site
let relay_failures = 0;
const RELAY_STATUS = {
    access: ['panel.no_site_access', 'No access to this site - check the extension\'s permissions'],
    cannot: ['panel.cannot_run_here', 'Mephisto cannot run on this page'],
    reload: ['panel.reload_the_page', 'Reload this page - the extension was updated'],
};
// Kept by key, not text: the third failure lands within milliseconds of the popup opening, before
// load_language's worker round-trip, so it was painted in English and stayed English (audit 3.1.343).
let relay_status = null;   // {msg: RELAY_STATUS entry, text: what the line showed when painted}
function note_relay_result(lastError) {
    // "message port closed" is a live content script's normal reply (it answers only detectVariant
    // and puzzleCaptureFor), so it proves a receiver exists.
    if (!lastError || /message port closed/i.test(String(lastError.message || lastError))) {
        relay_failures = 0; relay_status = null; return;
    }
    if (++relay_failures !== 3) return; // exactly 3 -> report once, don't repaint every poll
    const why = String(lastError.message || lastError);
    console.warn('Mephisto: the panel cannot reach this tab\'s content script:', why);
    if (/access|permission/i.test(why)) return paint_relay_status(RELAY_STATUS.access);
    relay_tab_url((url) => {
        if (relay_failures >= 3) paint_relay_status(relay_unscriptable(url) ? RELAY_STATUS.cannot : RELAY_STATUS.reload);
    });
}

// Chrome hides a tab's URL outside the host permissions (<all_urls> covers http, https and file), so an
// empty URL is a chrome://, new-tab or similar page. The Web Store refuses every extension's scripts.
function relay_unscriptable(url) {
    if (!/^(https?|file):/i.test(url || '')) return true;
    return /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/i.test(url);
}
function relay_tab_url(cb) {
    try {
        const got = (t) => { void chrome.runtime.lastError; cb(t?.url || t?.pendingUrl || ''); };
        if (MY_TAB_ID) chrome.tabs.get(MY_TAB_ID, got);
        else chrome.tabs.query({active: true, currentWindow: true}, (tabs) => got(tabs?.[0]));   // send_to_active_tab's fallback
    } catch (e) { cb(''); }   // extension context gone
}

// Paints a dead-relay status, or (no argument, from apply_language) repaints the one shown in the
// language now loaded -- only while the line still shows it, since a later status owns the line.
function paint_relay_status(msg) {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    if (!msg) {
        if (!relay_status || el.textContent.trim() !== relay_status.text) return;
        msg = relay_status.msg;
    }
    set_detection_status(i18n(msg[0], msg[1]));
    relay_status = {msg, text: el.textContent.trim()};
}

function send_to_active_tab(message) {
  // In-page panel: content-script.js is in this isolated world, so call it directly.
  if (IS_CONTENT_SCRIPT) {
      try { self.MephistoContent?.handle(message); } catch (e) { console.warn('Mephisto: panel->content failed', e); }
      return;
  }
  try { // chrome.* throws "Extension context invalidated" after an extension reload: harmless
    if (MY_TAB_ID) { // normal path: talk to OUR tab only, even when it's in the background
        chrome.tabs.sendMessage(MY_TAB_ID, message, () => note_relay_result(chrome.runtime.lastError));
        return;
    }
    // Only when initPanel could not resolve the toolbar popup's tab.
    chrome.tabs.query({active: true, currentWindow: true}, function (tabs) { // fallback: no tab id yet
        if (!tabs[0]?.id) return note_relay_result({message: 'no active tab'});
        chrome.tabs.sendMessage(tabs[0].id, message, () => note_relay_result(chrome.runtime.lastError));
    });
  } catch (e) { /* extension context invalidated -- ignore */ }
}

let fen_request_inflight = false;
let fen_request_timer = null;

function request_fen() {
    // One request at a time; the 500 ms timer clears the flag when no reply comes, so polling never
    // wedges. The content script answers 'no' while it performs a move.
    if (fen_request_inflight) return;
    fen_request_inflight = true;
    clearTimeout(fen_request_timer);
    fen_request_timer = setTimeout(() => { fen_request_inflight = false; }, 500);
    send_to_active_tab({queryfen: true});
}

// An empty square the piece cannot legally reach: clicking it clears a stale selection safely.
function safe_deselect_square(fen, move) {
    if (!/^[a-h][1-8][a-h][1-8]/.test(move ?? '')) return null;
    try {
        const chess = new Chess(config.variant, fen);
        const from = move.slice(0, 2), to = move.slice(2, 4);
        const dests = new Set(chess.moves({square: from, verbose: true}).map(m => m.to));
        for (const f of 'abcdefgh') {
            for (const r of '12345678') {
                const sq = f + r;
                if (sq === from || sq === to) continue;
                if (chess.get(sq)) continue;   // occupied
                if (dests.has(sq)) continue;   // a legal destination -> clicking it could move the piece
                return sq;
            }
        }
    } catch (e) { /* bad fen -> no deselect */ }
    return null;
}

// Humanize + Clock Mode: what to play, and how long to visibly think.

// How many lines the engine searches: Humanize picks from that list; the display honours
// config.multiple_lines. Mistake/blunder moves usually rank 6-12, so at MultiPV 3 those pools were
// always empty (97%-accuracy, 0-mistake games). A wide list costs depth: only when those bands are on.
const HUMANIZE_DEEP_MULTIPV = 20;
// A 6-line list reaches ~40-60cp below best in a typical middlegame; a band past this needs a wide list.
const HUMANIZE_SHALLOW_REACH_CP = 60;

// Modes that read the engine's second line (the Complexity Clock's top-two gap): at Multi Lines 1
// there is none, so the ENGINE is asked for two while the display still honours multiple_lines.
const MULTIPV_FLOOR_MODES = ['complexity_clock'];
// A playstyle chooses between lines too, so a non-Balanced style gets the same floor, but only where
// it can choose (playstyle_applies).
function style_needs_lines() {
    return !!config.playstyle && config.playstyle !== 'balanced' && playstyle_applies();
}

// Play Book Moves only scores explorer moves the engine listed, so at one line openings never
// varied. Four covers the usual spread of book replies; back to normal width once out of book.
const BOOK_MULTIPV = 4;

// Only while the explorer can answer (not Puzzle Mode, a variant, a hidden tab without Background
// Play, or after a failed lookup), or every search stayed at four lines for no book move.
function multipv_floor() {
    if (config.book_play && config.autoplay && !explorer_out_of_book && explorer_enabled() && !explorer_error
        && !(document.hidden && !config.background_play)) return BOOK_MULTIPV;
    return (MULTIPV_FLOOR_MODES.some(k => config[k]) || style_needs_lines()) ? 2 : 1;
}

// Suggest a Human Error needs the wide list too (an inaccuracy ranks ~6-12). Not while Autoplay
// plays: a wider list is a shallower search and could change the move played, for a feature that
// only draws.
function human_error_lines() {
    const we_play = config.autoplay && !config.help_mode && !config.manual_mode;
    return (config.human_error && !we_play) ? HUMANIZE_DEEP_MULTIPV : 1;
}

function effective_multipv() {
    const floor = Math.max(multipv_floor(), human_error_lines());
    if (!config.humanize) return Math.max(floor, parseInt(config.multiple_lines) || 1);
    // The list must reach the deepest band with a share: a third/fourth-line move ranks ~8-13 too,
    // and with 6 lines those rolls fell back to the top move (a 60%-non-top mix played at 96%).
    const deepest = humanize_max_loss(humanize_rates(), false);
    // Err Like Your Rating draws mistakes and blunders on every move
    const wantsDeep = deepest > HUMANIZE_SHALLOW_REACH_CP || humanize_flag('humanize_match', HZ_MATCH_DEFAULT);
    return Math.max(wantsDeep ? HUMANIZE_DEEP_MULTIPV : 6, parseInt(config.multiple_lines) || 1, floor);
}

// Best to worst. Each non-top category is a cp band from the previous threshold (top = 0) to its own;
// shared by the roll and the pick so they can't drift.
const HUMANIZE_ORDER = ['top', 'second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder'];
const HUMANIZE_LABEL = {
    top: 'top engine', second: 'second line', third: 'third line', fourth: 'fourth line',
    inaccuracy: 'inaccuracy', mistake: 'mistake', blunder: 'blunder',
};

function humanize_get(key, dflt) {
    try {
        const v = JSON.parse(MephistoConfig.get(key));
        return (v != null && isFinite(+v)) ? Math.max(0, +v) : dflt;
    } catch (e) { return dflt; }
}

// Read fresh on every pick: the settings page writes the store directly. Unset = the default.
function humanize_flag(key, dflt) {
    try {
        const v = JSON.parse(MephistoConfig.get(key));
        return (typeof v === 'boolean') ? v : dflt;
    } catch (e) { return dflt; }
}

// Humanize move mix in percent, normalized to 100, read fresh on every pick from the options page's store.
function humanize_rates() {
    const defaults = {humanize_top: 50, humanize_second: 40, humanize_third: 4, humanize_fourth: 0,
                      humanize_inaccuracy: 0, humanize_mistake: 5, humanize_blunder: 1};
    const r = Object.fromEntries(Object.entries(defaults)
        .map(([key, d]) => [key.replace('humanize_', ''), humanize_get(key, d)]));
    const sum = HUMANIZE_ORDER.reduce((a, k) => a + r[k], 0);
    if (sum > 0) for (const k in r) r[k] = r[k] * 100 / sum;
    return r;
}

// Each threshold is a band's upper bound. Defaults trace Lichess's WinPercent/Advice: from equal, 110cp
// is a 10% win drop, 230cp 20%, 377cp 30%. Clamped ascending so a hand-edited store can't invert a band.
function humanize_thresholds() {
    const defaults = {humanize_cp_second: 40, humanize_cp_third: 75, humanize_cp_fourth: 110,
                      humanize_cp_inaccuracy: 230, humanize_cp_mistake: 377, humanize_cp_blunder: 600};
    const t = Object.fromEntries(Object.entries(defaults)
        .map(([key, d]) => [key.replace('humanize_cp_', ''), humanize_get(key, d)]));
    let prev = 0;
    for (const k of HUMANIZE_ORDER.slice(1)) {
        t[k] = Math.max(prev + 1, t[k]);
        prev = t[k];
    }
    return t;
}

// (lo, hi] cp band per non-top category, from the ascending thresholds.
function humanize_band_bounds() {
    const t = humanize_thresholds();
    return {
        second: [0, t.second], third: [t.second, t.third], fourth: [t.third, t.fourth],
        inaccuracy: [t.fourth, t.inaccuracy], mistake: [t.inaccuracy, t.mistake],
        blunder: [t.mistake, t.blunder],
    };
}

// Which category a 0-100 roll lands in, given the % shares. Cumulative over HUMANIZE_ORDER.
function category_for_roll(r, rates) {
    let acc = 0;
    for (const cat of HUMANIZE_ORDER) { acc += rates[cat] || 0; if (r < acc) return cat; }
    return 'top';
}

// TARGET ACCURACY (humanize_target_acc, 0 = off): each move is chosen for the accuracy it will itself
// score (win% given away, the Lichess formula Live Stats and Game Review use), the one nearest what
// brings the running mean to the target over HORIZON moves. Re-weighting the band shares instead moved
// nothing in six games vs Lichess level 4 (off 96.5, target 75 -> 93.8).
// FLOOR: a lost game has no win% left to give, so a low target climbed back (target 60 vs SF 1500:
// 11 of 12 lost, 88.6). While alive (best > -600) no move goes below FLOOR_CP; target 75, 12 games
// vs SF 1500 / 2200: -100 -> 80.3, -250 -> 77.7 / 83.3, -400 -> 76.7 / 85.7 (2 lost), none -> 85.9
// (8 lost). -250 is the lowest with no losses.
// MEASURED (sim 24.09.2026, SF19 MultiPV 20 depth 12, 12 games per cell, vs SF 1500 | 2200 (sd)):
//   off 95.0 | 92.8   95 -> 95.4 (0.5) | 95.3 (0.6)   90 -> 90.0 (0.5) | 89.8 (0.4)
//   85 -> 86.3 (1.8) | 86.2 (1.5)   80 -> 83.5 (4.5) | 85.5 (2.7)   75 -> 75.5 (3.2) | 83.7 (4.6)
// Against strong play ~84 is as low as it goes. The band cap (humanize_max_loss) still holds; until
// MIN_MOVES are graded the reading is noise (book moves score 100%).
const HUMANIZE_TARGET_MIN = 50, HUMANIZE_TARGET_MAX = 99;
const HUMANIZE_TARGET_HORIZON = 10;      // close the gap to target over this many of our moves
const HUMANIZE_TARGET_TOL = 3;           // candidates this close (accuracy points) to the need are equals
const HUMANIZE_TARGET_FLOOR_CP = -250;   // never choose a move that leaves us worse than this
const HUMANIZE_TARGET_MIN_MOVES = 4;

function humanize_target() {
    // 0 is Off; any other value is clamped into range.
    const t = humanize_get('humanize_target_acc', 0);
    return (Number.isFinite(t) && t > 0) ? Math.max(HUMANIZE_TARGET_MIN, Math.min(HUMANIZE_TARGET_MAX, t)) : 0;
}

// The accuracy this move needs: after H moves at `a`, (n*acc + H*a) / (n + H) = target.
function humanize_target_need(run, target) {
    return Math.max(0, Math.min(100, target + (target - run.acc) * run.n / HUMANIZE_TARGET_HORIZON));
}

// Pure. cands [{move, cp}] (ours, best included), maxLoss cp -> the candidate whose own accuracy is
// nearest the need (random among near-equals), or null for the best move.
function humanize_target_pick(cands, bestCp, run, target, maxLoss, rnd = Math.random) {
    if (!target || !run || !Number.isFinite(run.acc)) return null;
    const need = humanize_target_need(run, target);
    const wpBest = win_percent(bestCp);
    const floor = bestCp <= -600 ? -Infinity : Math.min(bestCp, HUMANIZE_TARGET_FLOOR_CP);
    const scored = cands.filter(c => Number.isFinite(c.cp) && bestCp - c.cp <= maxLoss && c.cp >= floor)
        .map(c => ({c, gap: Math.abs(accuracy_from_drop(wpBest - win_percent(c.cp)) - need)}));
    if (!scored.length) return null;
    const nearest = Math.min(...scored.map(x => x.gap));
    const pool = scored.filter(x => x.gap <= nearest + HUMANIZE_TARGET_TOL);
    return pool[Math.floor(rnd() * pool.length)].c;
}

// The upper edge of the deepest band with a share; a decided game (|best| >= 600) never takes the
// blunder band, as in the mix.
function humanize_max_loss(rates, decided) {
    const t = humanize_thresholds();
    let max = 0;
    for (const cat of HUMANIZE_ORDER.slice(1)) {
        if (!((rates[cat] || 0) > 0) || (decided && cat === 'blunder')) continue;
        max = Math.max(max, t[cat]);
    }
    return max;
}

// The band a cp loss falls in, for the countdown's label.
function humanize_band_of(loss) {
    if (loss <= 0) return 'top';
    const b = humanize_band_bounds();
    return Object.keys(b).find(k => loss > b[k][0] && loss <= b[k][1]) || 'blunder';
}

// Our side's running accuracy {acc, n} in the game on the board, or null while too few moves are
// graded (book moves score 100%, so the first few say nothing).
function humanize_game_run() {
    try {
        const s = live_stats(eval_history)[our_side()];
        return (s && s.moves >= HUMANIZE_TARGET_MIN_MOVES && Number.isFinite(s.accuracy))
            ? {acc: s.accuracy, n: s.moves} : null;
    } catch (e) { return null; }
}

// Rolled at search start so the countdown shows the coming move from the beginning; humanize_pick
// reuses this roll (`humanize_roll.r`). {r: the 0-100 roll, category: the label to show}.
let humanize_roll = null;

function roll_humanize_category(fen) {
    try {
        if (new Chess(config.variant, fen).moves().length === 1) return {r: 0, category: 'instant response'};
    } catch (e) { /* variant fen chess.js can't parse -- fall through to the mix roll */ }
    const r = Math.random() * 100;
    // a steering target chooses the move from the search's lines, so there is no slice to show yet
    if (humanize_target() && humanize_game_run()) return {r, category: null};
    if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT)) return {r, category: null};   // drawn at pick time
    return {r, category: HUMANIZE_LABEL[category_for_roll(r, humanize_rates_now(fen))]};
}

// Our-view cp of a white-relative line; mates map to huge cp (closer mate = bigger).
function line_cp_ours(line) {
    const sign = (turn === 'w') ? 1 : -1;
    if ('mate' in line) {
        if (line.mate === 0) return -100000 * sign; // side to move IS mated
        return sign * Math.sign(line.mate) * (100000 - 1000 * Math.abs(line.mate));
    }
    return sign * line.score;
}

// Maia and Elite Leela (policy nets, `maiaprob`) put the one position eval on every line, so a cp gap
// between their lines is always 0 and measures nothing: the gap readers stand down for them.
function lines_share_one_eval(lines) {
    return (lines || []).some(l => l && l.maiaprob != null);
}

// Clock Mode budgets from our clock (T/30 + 0.6*increment); Mirror Time paces to the opponent's spend,
// falling back to the budget until it is measured. Both share the low-time rails.
function clock_aware() {
    return config.clock_mode || config.mirror_mode;
}

// Below 100 pulls ahead on the clock every move; above 100 spends more than the opponent. The 30%
// catch-up cut when behind applies at every ratio, so over 100 can never dig the hole deeper.
const MIRROR_RATIO_DEFAULT = 90;
function mirror_ratio() {
    const n = parseInt(config.mirror_ratio);
    return Number.isFinite(n) ? Math.max(50, Math.min(150, n)) / 100 : MIRROR_RATIO_DEFAULT / 100;
}

// TIME TROUBLE caps the search and drops the delay to its floor: in a scramble cursor travel loses
// games, not depth. Independent of Clock Mode and Mirror Time on purpose.
const TIME_TROUBLE_SEARCH_MS = 250;   // a depth-8-ish move on any machine
const TIME_TROUBLE_MOVE_MS = 200;     // a click's floor to look hand-made; a lower move time is kept
function time_trouble_at() {
    const n = parseInt(config.time_trouble_at);
    return Number.isFinite(n) ? Math.max(5, Math.min(120, n)) : 30;
}
function in_time_trouble() {
    if (!config.time_trouble || !last_clocks || last_clocks.mine == null) return false;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    return T <= time_trouble_at();
}

// HOW LONG A PERSON TAKES: move times are log-normal, not uniform. Sigma (log space) is MEASURED:
// 1.04 blitz (see HZ_THINK_SD), 1.09 rapid, 1.27 classical; the old 0.5 put the slow tenth at 1.6x
// the average where players put it at 2.4x.
// The setting is the MEAN, not the median: the draw is shifted down by exp(sigma^2/2), so median =
// 0.61 * target. The 6x clamp cuts 4.0% of the mean, which HUMAN_TIME_CLAMPED_MEAN puts back.
// Cursor travel stays uniform: a hand does not move log-normally.
const HUMAN_TIME_SIGMA = 1.04;
const HUMAN_TIME_MAX_K = 6;    // a person's p99 in blitz is ~6x the average
// E[min(x, 6)] for the mean-1 log-normal at sigma 1.04: recompute if either constant changes.
const HUMAN_TIME_CLAMPED_MEAN = 0.960;
// Midpoints of humanize's uniform bands, so this changes the shape of its think times, not the average.
const HUMAN_TIME_MEAN = {instant: 75, quick: 500, normal: 1300, long: 4250};

function lognormal_ms(mean, sigma = HUMAN_TIME_SIGMA) {
    if (!(mean > 0)) return 0;
    // Box-Muller; Math.random() can return 0 and log(0) is -Infinity.
    const u = Math.random() || Number.MIN_VALUE, v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    // exp(sigma*(z - sigma/2)) has mean 1; dividing by the clamped mean keeps it 1 after the clamp.
    const k = sigma === HUMAN_TIME_SIGMA ? HUMAN_TIME_CLAMPED_MEAN : 1;
    return Math.round(Math.min(Math.exp(sigma * (z - sigma / 2)), HUMAN_TIME_MAX_K) * mean / k);
}

// THE COMPLEXITY CLOCK: a person bangs out the obvious move and sits on the hard one. The gap between
// the engine's top two lines (free, the search made it) scales the think. Multiplicative and opt-in;
// the clock caps sit above it, and it never stretches a reflex like a recapture. A policy net's lines
// share one eval, so there is no gap to read: it stands down (1) there.
const COMPLEXITY_STEPS = [    // gap between the best two lines (cp) -> multiplier on the think
    {under: 15, k: 1.6},      // a real choice: two moves the engine itself cannot separate
    {under: 40, k: 1.3},
    {under: 100, k: 1.0},     // ordinary: the settings as configured
    {under: 250, k: 0.8},
];
const COMPLEXITY_OBVIOUS_K = 0.6;   // one move ahead by more than two and a half pawns: just play it

function complexity_k() {
    if (!config.complexity_clock) return 1;
    if (lines_share_one_eval(last_eval.lines)) return 1;   // a 0 gap there read every move as a hard one (1.6x)
    const cps = (last_eval.lines || []).filter(l => l && l.move)
        .map(l => line_cp_ours(l)).filter(cp => Number.isFinite(cp))
        .sort((a, b) => b - a);
    if (cps.length < 2) return 1;                  // one line is no measure of anything
    if (Math.abs(cps[0]) >= 90000) return 1;       // a mate is not a hard position, it is a found one
    const gap = cps[0] - cps[1];
    for (const step of COMPLEXITY_STEPS) if (gap < step.under) return step.k;
    return COMPLEXITY_OBVIOUS_K;
}

// Per-move budget (ms) from the scraped clock, or null when no clock-aware mode is on or no clock reads.
function clock_budget_ms() {
    return clock_aware() ? clock_move_budget_ms() : null;
}

// The same without the Clock Mode gate, for features that read the clock without changing what Clock
// Mode means. ~T/30 + 60% of the increment, never more than T/8.
function clock_move_budget_ms() {
    if (!last_clocks || last_clocks.mine == null) return null;
    const elapsed = (Date.now() - last_clocks.at) / 1000; // the scrape is a moment old
    const T = Math.max(1, last_clocks.mine - elapsed);
    const I = last_clocks.increment || 0;
    return Math.max(120, Math.min((T / 30 + 0.6 * I) * 1000, T * 1000 / 8));
}

// Clock pacing of the simulated human delay (think pause + cursor travel), always on: Clock Mode paces
// only the search, so a 10 s scramble still spent 400ms moving the mouse. With clock to spare (or no
// clock) the settings are used exactly; it only ever shortens, down to a floor.
const CLOCK_PACE_SHARE = 0.35;    // of the per-move budget, spent on looking human
const CLOCK_PACE_FLOOR_MS = 150;  // a move still has to travel and land

function clock_pace_timing(t) {
    if (in_time_trouble()) {
        // The floor caps, never raises: a Move Time already inside it is kept as set.
        const mt = Number(t.move_time) || 0, mv = Number(t.move_variance) || 0;
        return mt + mv <= TIME_TROUBLE_MOVE_MS
            ? {think_time: 0, think_variance: 0, move_time: mt, move_variance: mv}
            : {think_time: 0, think_variance: 0, move_time: TIME_TROUBLE_MOVE_MS, move_variance: 0};
    }
    const budget = clock_move_budget_ms();
    if (budget == null) return t;                  // no readable clock -> your settings, untouched
    // Mean rather than max: variance is symmetric, so the average move costs half of it.
    const want = t.think_time + t.think_variance / 2 + t.move_time + t.move_variance / 2;
    const cap = Math.max(CLOCK_PACE_FLOOR_MS, budget * CLOCK_PACE_SHARE);
    if (!(want > cap)) return t;                   // enough clock: leave everything alone
    const k = cap / want;
    return {
        think_time: Math.round(t.think_time * k),
        think_variance: Math.round(t.think_variance * k),
        // the pause gives way first; the move keeps the floor, which caps and never raises
        move_time: Math.min(t.move_time, Math.max(CLOCK_PACE_FLOOR_MS, Math.round(t.move_time * k))),
        move_variance: Math.round(t.move_variance * k),
    };
}

// ms reserved to click the move + engine stop/flush, so the search never eats the whole budget
const MOVE_MARGIN = 150;
let search_start = 0; // when the current autoplay search was issued (for the residual think below)

// The opening is reeled off: T/30 said 2 s in 1+0 on a move everybody knows, and Humanize added a
// 'long' think (over 5 s on move 1 of a bullet game). A scrape with no move list always says "move 1",
// so this only counts for a game known to start from the start array.
const OPENING_MOVES = 8;       // fullmoves; the reel-off Humanize already used for its 'quick' kind
const OPENING_PACE_MS = 750;   // top of the 'quick' band (250-750 ms)
function in_opening(fen) {
    if ((parseInt(String(fen).split(' ')[5]) || 999) >= OPENING_MOVES) return false;
    const start = premove_tracker.moves ? (premove_tracker.startFen || '') : fen;
    return String(start).split(' ')[0] === INITIAL_PLACEMENT;
}

// Move 1 is played, not thought about: it averaged 1.16 s as Black in 1+0 (4 live games). With
// Humanize or a clock mode on it searches FIRST_MOVE_SEARCH_MS with the reflex think and no deviation;
// the cursor travel stays as set.
const FIRST_MOVE_SEARCH_MS = 100;
const FIRST_MOVE_PACE_MS = FIRST_MOVE_SEARCH_MS + MOVE_MARGIN;
function first_move(fen) {
    return parseInt(String(fen).split(' ')[5]) === 1 && in_opening(fen);
}

// The intended total ms for this move from the clock-aware modes, before the search (Mirror = their
// spend x the ratio, Clock = T/30), to size the search so the engine thinks the whole time. null when
// no such mode is on or no clock reads; humanize_pick stays the authoritative think.
function paced_move_target_ms(fen = last_eval.fen) {
    if (!clock_aware() || !last_clocks || last_clocks.mine == null) return null;
    if (first_move(fen)) return {ms: FIRST_MOVE_PACE_MS, lowClock: false};
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000; // seconds remaining
    let ms;
    if (config.mirror_mode && opp_spend != null) {
        ms = opp_spend * 1000 * mirror_ratio();                   // mirror: their spend, x the ratio
        if (last_clocks.theirs != null && T < last_clocks.theirs) ms *= 0.7; // catch up when behind
    } else {
        ms = clock_budget_ms();
        if (ms == null) return null;
        if (in_opening(fen)) ms = Math.min(ms, OPENING_PACE_MS);
    }
    ms = Math.min(ms, T * 1000 / 8);   // never sink an eighth of the clock into one move
    if (T < 20) ms = Math.min(ms, 250);
    if (T < 8) ms = 0;
    return {ms, lowClock: T < 20};
}

// Search size (ms) for Humanize without a clock-aware mode. Its real long think needs the search, so
// estimate from phase and |last eval|; humanize_pick decides the think, any shortfall is waited out.
function humanize_presearch_ms(fen) {
    if (!config.humanize || clock_aware() || !config.autoplay
        || config.help_mode || config.puzzle_mode || in_time_trouble()) return null;
    if (first_move(fen)) return FIRST_MOVE_PACE_MS;                 // move 1: played, not thought about
    if (in_opening(fen)) return hz_clock_rail(500, fen);              // opening: reel it off
    const evalCp = (last_our_eval != null) ? Math.abs(last_our_eval) : 0;
    if (evalCp > 600) return hz_clock_rail(500, fen);                 // game decided: moves matter less
    if (evalCp < 150) return hz_clock_rail(2500, fen);                // balanced & tense: think
    return hz_clock_rail(1200, fen);                                  // ordinary middlegame
}

// The clock bounds Humanize with no pacing mode on: a 'long' think ran 2-6.5 s whatever was left and
// lost bullet games on time. Clock Mode's rails (under 20 s a quarter second, under 8 s nothing), then
// at most a share of what is left, then the flag guard below.
const HZ_CLOCK_SHARE_MAX = 1 / 15;   // chosen, not measured: 4 s of a minute, 1.3 s of 20 s
// A binding Math.min is a spike: at 15% of the clock 66.0% of blitz thinks landed on exactly 1800 ms
// (bullet 97.2%, 20,000 draws, test/think-oracle.mjs). The jitter only takes time off the cap.
const HZ_RAIL_JITTER = 0.25;
// exact: the cap itself, no jitter (hz_search_ms sizes the search, which must not draw its own)
function hz_rail_cap(ms, cap, exact) {
    if (ms <= cap) return ms;
    if (exact) return cap;
    return Math.round(cap * (1 - HZ_RAIL_JITTER * Math.random()));
}
// FLAG GUARD: keep enough clock for the rest of the game. Players lose on time a lot (chess.com
// October 2026, 51,949 games: 44.7% of 1+0, 22.3% of 3+0, 16.6% of 5+0 end on time) because they
// spend about T / (moves left) and keep no reserve. Stockfish's answer is a fixed overhead per move
// times the moves to go (timeman.cpp: moveOverhead x (2 + mtg)); this is the same with the moves to go
// MEASURED: own moves still to play, 90th percentile, by own moves made (0, 10, .. 80), over the
// 14,999 3+0 games that did not end on time (1+0 reads 2-7 lower: this is the safer row).
const HZ_MOVES_LEFT_P90 = [58, 49, 41, 36, 31, 27, 23, 22, 21];
// What one move costs at the floor (no think), MEASURED: live 30+0 vs the lichess AI, 08.12.2026, the
// page's WebSocket and panel timestamps, 73 moves under 20 s with no think: the 100 ms clock-capped
// search, ~175 ms of cursor travel (the paced 150 ms floor plus its variance) and 111 ms mean page and
// engine lag. At 300 the reserve was short by a fifth: test/flag-oracle.mjs, guard on, 30+0 flagged
// 4.7% of people-length games and 10.2% of 60-move ones; at 380, 3.3% and 0.1%.
const HZ_FLOOR_MS = 380;
// Of what is left over the reserve, the share one think may take, as a multiple of 1 / (moves left).
// Chosen on test/flag-oracle.mjs, which plays whole games against an instant opponent.
const HZ_GUARD_SHARE = 2;
function hz_moves_left(fullmove) {
    const i = Number.isFinite(fullmove) && fullmove > 0 ? Math.floor((fullmove - 1) / 10) : 0;
    return HZ_MOVES_LEFT_P90[Math.min(HZ_MOVES_LEFT_P90.length - 1, i)];
}
// Pure. The most one think may take (ms) with T seconds left, inc seconds back per move, at this
// fullmove: 0 once the clock is down to the reserve.
function hz_flag_guard_ms(T, inc, fullmove) {
    const m = hz_moves_left(fullmove);
    const spare = T * 1000 - m * Math.max(0, HZ_FLOOR_MS - (inc || 0) * 1000);
    return spare > 0 ? spare * HZ_GUARD_SHARE / m : 0;
}
function hz_flag_guard(ms, fen, exact) {
    if (!last_clocks || last_clocks.mine == null) return ms;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    // a live scrape's FEN says move 1; game_fullmove also counts the replayed board and the move list.
    // All of them under-count a game joined late, which only makes the reserve bigger.
    let fullmove = parseInt(String(fen || '').split(' ')[5]) || 0;
    try { fullmove = Math.max(fullmove, game_fullmove()); } catch (e) { /* no game record: the position's own number */ }
    return hz_rail_cap(ms, hz_flag_guard_ms(T, last_clocks.increment || 0, fullmove), exact);
}
// THE CLOCK CAPS THE SEARCH TOO. Humanize searched at least Search Time (300 ms) whatever was left, so
// with the think already at 0 a move still cost ~480 ms (live 30+0 vs the lichess AI, WebSocket
// timestamps, 08.12.2026: 57 own moves, client and server time agreed to 5 ms) and long games flagged.
// When the clock allows a think shorter than the search, the search shrinks to it, down to a floor.
// 50 ms, the floor Clock Mode's low-clock pace and Search Time already use. test/flag-oracle.mjs, guard
// on, 30+0 at people's game lengths: 100 ms flagged 3.3%, 50 ms 0.6% (15+0: 33.4% -> 24.6%). The
// strength lost in a scramble is not measured.
const HZ_LOW_CLOCK_SEARCH_MS = 50;
// Only ever shortens: a movetime under the floor stays as it is. cap: the exact think cap (Humanize's rails
// by default; Clock Mode and Mirror Time pass pace_search_cap_ms).
function hz_search_ms(movetime, fen, cap = hz_clock_rail(Number.MAX_VALUE, fen, true)) {
    if (cap >= movetime + MOVE_MARGIN) return movetime;
    return Math.max(Math.min(HZ_LOW_CLOCK_SEARCH_MS, movetime), Math.min(movetime, Math.round(cap - MOVE_MARGIN)));
}
// THE INCREMENT PAYS FOR A THINK. The rails above count only the clock, so in 60+1 Humanize moved in
// 250 ms under 20 s and with no think under 8 s, while every move gave a second back: instant moves a
// player with increment does not make. The rails and the guard never go below this share of
// (increment - HZ_FLOOR_MS); 0 turns it off, and a game with no increment is unchanged. Chosen on
// test/flag-oracle.mjs with 1+1-style rows added (15+1, 30+1, 60+1; 4,000 games each, people's lengths
// and 60-move games): under 20 s a move spent 0.75 s at 0, 0.84 at 0.5, 0.90 at 0.6, 0.96 at 0.7 and
// 1.01 at 0.8 of a 1 s increment, the think 195 -> 325 ms at 0.6. 0.6 keeps the clock rising ~0.1 s a
// move. With the clock bound below, no row flagged, also games STARTING at 3 s + 2 and 5 s + 5 (spend
// under 20 s 1.30 and 0.99 s a move). Clock Mode's own path is not in the oracle; live increment games
// are not measured.
const HZ_INC_THINK_SHARE = 0.6;
// T (s left) bounds it too: the increment is credited only AFTER the move, so 5+5 at 3 s left must not
// think 2.8 s. At most half of what the clock holds above two move floors (0 under 0.76 s, the old rail).
function hz_inc_think_ms(inc, T) {
    const paid = Math.max(0, (inc || 0) * 1000 - HZ_FLOOR_MS) * HZ_INC_THINK_SHARE;
    return Math.min(paid, Math.max(0, (T * 1000 - 2 * HZ_FLOOR_MS) / 2));
}
// Clock Mode and Mirror Time: the most humanize_pick lets their think take, exact (no jitter): the 20 s /
// 8 s rails (their pace holds them, but a depth ceiling is built from this alone), the flag guard and the
// increment floor, as humanize_pick applies them. Their search was sized from the pace alone (review 09.12.2026: 20.5 s at move 20 searched 533 ms
// against a 77 ms guard; a Mirror spend of 3 s searched 1740 ms), and a move costs at least its search.
function pace_search_cap_ms(fen) {
    if (!last_clocks || last_clocks.mine == null) return Number.MAX_VALUE;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    const railed = T < 8 ? 0 : T < 20 ? 250 : Number.MAX_VALUE;
    return Math.max(hz_inc_think_ms(last_clocks.increment, T), hz_flag_guard(railed, fen, true));
}
function hz_clock_rail(ms, fen, exact) {
    if (!last_clocks || last_clocks.mine == null) return ms;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    // a floor under the rails AND the flag guard: the guard spreads the clock over the moves left and
    // credits no increment beyond the per-move floor
    const paid = Math.min(ms, hz_inc_think_ms(last_clocks.increment, T));
    if (T < 8) return paid;
    const cap = T < 20 ? 250 : T * 1000 * HZ_CLOCK_SHARE_MAX;
    return Math.max(paid, hz_flag_guard(hz_rail_cap(ms, cap, exact), fen, exact));
}

// PLAYSTYLE: a character, not a strength. Picks between the lines the search already produced, only
// inside a small tolerance, so the character never costs a real move.
const PLAYSTYLE_MARGIN = 35;   // cp; a hair under the noise between near-equal lines at panel depths
// Maia and Elite Leela give every line the position's eval, so a cp tolerance admits every move and
// overrides the net's human ranking. There the tolerance is a share of the top move's probability
// (two thirds: a judgment, not a measurement).
const PLAYSTYLE_PROB_RATIO = 0.66;
// Disrespect's "already winning": +6 before the move, still +2 after it.
const PLAYSTYLE_WINNING_CP = 600, PLAYSTYLE_WINNING_AFTER_CP = 200;
const PLAYSTYLE_STYLES = ['balanced', 'attacking', 'quiet', 'greedy', 'space',
                          'sacrifice', 'safe', 'drawish', 'disrespect', 'ultra', 'fighter'];
const PLAYSTYLE_PIECE_VAL = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};

// Every style is one number read off the move; the picker takes the highest inside the tolerance.
// null when chess.js will not replay the move.
//   attacking  forcing: check > capture > quiet
//   quiet      the same, negated
//   greedy     the material it takes
//   space      how far it goes toward the opponent, pawns counted double
//   sacrifice  the material it offers (its value if attackable, less what it took); the engine
//              already called the line equal, so it is sound
//   safe       the same, negated
//   drawish    the line closest to 0.00
//   disrespect a second queen, a sacrifice while winning, a rim move in the opening, the king
//              strolling toward theirs once safe; rude, not bad
//   ultra      Attacking doubled, plus landing next to the enemy king and material offered
function style_score(fen, uci, style, cp, bestCp) {
    try {
        const c = new Chess(config.variant || 'chess', fen);
        const white = c.turn() === 'w';
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv) return null;                       // not legal here: no opinion
        const forcing = (c.isCheck() ? 2 : 0) + (mv.captured ? 1 : 0) + (mv.promotion ? 1 : 0);
        const them = white ? 'b' : 'w';
        // the piece's value if the opponent can take it, less what it captured; a defended piece is
        // still offered (the opponent decides)
        const offered = () => c.isAttacked(mv.to, them)
            ? (PLAYSTYLE_PIECE_VAL[mv.piece] || 0) - (PLAYSTYLE_PIECE_VAL[mv.captured] || 0) : 0;
        // king-moves from where the move lands to their king; null with no king of theirs on the board
        const their_king_dist = () => {
            const king = c.board().flat().findLast(sq => sq && sq.type === 'k' && sq.color === them)?.square;
            return king ? Math.max(Math.abs(king.charCodeAt(0) - mv.to.charCodeAt(0)),
                                   Math.abs(Number(king[1]) - Number(mv.to[1]))) : null;
        };
        if (style === 'sacrifice') return offered();
        if (style === 'safe') return -offered();
        if (style === 'drawish') return Number.isFinite(cp) ? -Math.abs(cp) : 0;
        if (style === 'attacking') return forcing;
        if (style === 'quiet') return -forcing;
        if (style === 'greedy') return (PLAYSTYLE_PIECE_VAL[mv.captured] || 0)
            + (mv.promotion ? PLAYSTYLE_PIECE_VAL[mv.promotion] || 0 : 0);
        if (style === 'disrespect') {
            const us = white ? 'w' : 'b';
            let score = 0;
            // a second queen when one is already there
            if (mv.promotion === 'q'
                && c.board().flat().filter(sq => sq && sq.type === 'q' && sq.color === us).length > 1) score += 5;
            const winning = Number.isFinite(bestCp) && bestCp >= PLAYSTYLE_WINNING_CP
                && Number.isFinite(cp) && cp >= PLAYSTYLE_WINNING_AFTER_CP;
            if (winning) score += Math.max(0, offered());
            const fullmove = Number(fen.split(' ')[5]) || 99;
            const file = mv.to[0], rim = (file === 'a' || file === 'h');
            if (fullmove <= 10 && ((mv.piece === 'n' && rim) || (mv.piece === 'p' && rim) || mv.piece === 'k')) {
                score += 2;
            }
            if (winning && mv.piece === 'k') {
                const dist = their_king_dist();
                if (dist != null) score += Math.max(0, 4 - dist);
            }
            return score;
        }
        if (style === 'ultra') {
            const dist = their_king_dist() ?? 8;
            return (c.isCheck() ? 4 : 0) + (mv.captured ? 2 : 0) + (mv.promotion ? 1 : 0)
                + Math.max(0, 3 - dist)          // landing in the king's neighbourhood
                + Math.max(0, offered());        // ...and paying for the privilege
        }
        if (style === 'space') {
            const rank = (sq) => Number(sq[1]);
            const forward = white ? rank(mv.to) - rank(mv.from) : rank(mv.from) - rank(mv.to);
            return forward * (mv.piece === 'p' ? 2 : 1);
        }
        return 0;
    } catch (e) { return null; }                    // a variant chess.js cannot replay: no opinion
}

// Where a style can choose: more than one scored line (not cloud/remote), not four-player, and moves
// chess.js replays. Elsewhere the row is hidden and every picker stands down, so they cannot disagree.
function playstyle_applies() {
    if (CLOUD_ENGINES.includes(config.engine) || config.engine === 'remote') return false;
    if (FOURPC_ENGINES.includes(config.engine)) return false;
    return config.variant === 'chess' || config.variant === 'fischerandom';
}

function update_playstyle_row() {
    const row = PANEL_ROOT.getElementById('qs_playstyle_row');
    if (row) row.style.display = playstyle_applies() ? '' : 'none';
}

// The style's pick among the search's own lines, or `best` when the style has nothing to say.
function playstyle_pick(best) {
    const style = config.playstyle;
    // Fighter's whole effect is contempt_pick's
    if (!style || style === 'balanced' || style === 'fighter') return best;
    if (!playstyle_applies()) return best;
    const fen = last_eval.fen;
    const lines = (last_eval.lines || []).filter(l => l && l.move);
    if (lines.length < 2) return best;
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = line_cp_ours(bestLine);
    if (!Number.isFinite(bestCp) || Math.abs(bestCp) >= 90000) return best;  // never toy with a mate
    let pick = best, pickScore = style_score(fen, best, style, bestCp, bestCp);
    if (pickScore === null) return best;
    const bestProb = bestLine.maiaprob;
    const human = Number.isFinite(bestProb);   // a policy net: rank by probability, not by score
    for (const l of lines) {
        if (l.move === best) continue;
        if (human) {
            if (!Number.isFinite(l.maiaprob) || l.maiaprob < bestProb * PLAYSTYLE_PROB_RATIO) continue;
        } else {
            const cp = line_cp_ours(l);
            if (!Number.isFinite(cp) || bestCp - cp > PLAYSTYLE_MARGIN) continue;  // outside the tolerance
            if (Math.abs(cp) >= 90000) continue;
        }
        const s = style_score(fen, l.move, style, line_cp_ours(l), bestCp);
        if (s === null) continue;
        if (s > pickScore) { pick = l.move; pickScore = s; }
    }
    return pick;
}

// FIGHTER: spends up to CONTEMPT_CP to avoid a move that ends the game as a draw, on the spot or down
// its own level line; otherwise the engine's move is untouched. The draw is chess.js's verdict on a
// board carrying the game's history (threefold, fifty-move, stalemate, material). Fixed, not a
// setting (owner call): the old dial's default, a third of a pawn.
const CONTEMPT_CP = 30;

// The game's board replayed from its start, so chess.js counts repetitions. null when the replay
// cannot be trusted, and then no move is called a draw.
function game_board() {
    try {
        const start = last_pos.startFen || last_eval.fen;
        if (!start || !last_eval.fen) return null;
        const board = new Chess(config.variant, start);
        for (const uci of String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean)) {
            if (!board.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]})) return null;
        }
        // it has to be THIS position: placement, side, castling and ep
        const key = (f) => String(f).split(' ').slice(0, 4).join(' ');
        return key(board.fen()) === key(last_eval.fen) ? board : null;
    } catch (e) {
        return null;
    }
}

// The commonest draw is a level line whose PV repeats a few moves later, so a line is followed as
// far as published, but only while the engine calls it level (a +3 line is not a draw it chooses).
const CONTEMPT_PV_PLIES = 8;     // half a dozen moves ahead: past that it is the opponent's choice
const CONTEMPT_LEVEL_CP = 15;    // "the engine is calling this a draw", in its own units

// The first UCI of each line that ends in a draw; empty when the board could not be replayed.
function drawing_moves(lines) {
    const out = new Set();
    const board = game_board();
    if (!board) return out;
    for (const line of (lines || [])) {
        const uci = line && line.move;
        if (!uci) continue;
        // pv_moves: a native host's pv is a list, and String() of it was one comma-joined token that never
        // matched the move, so only the move itself was checked for a draw
        const pv = pv_moves(line.pv).map(m => m.trim()).filter(Boolean);
        const walk = (pv[0] === uci) ? pv.slice(0, CONTEMPT_PV_PLIES) : [uci];
        const level = Math.abs(line_cp_ours(line)) <= CONTEMPT_LEVEL_CP;
        let played = 0, drew = false;
        for (const mv of walk) {
            try {
                if (!board.move({from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4]})) break;
            } catch (e) { break; }   // a move chess.js will not replay is no evidence of a draw
            played++;
            if (board.isDraw()) { drew = true; break; }
            if (!level) break;       // only a line the engine calls level is followed past its own move
        }
        for (let i = 0; i < played; i++) board.undo();
        if (drew) out.add(uci);
    }
    return out;
}

// A non-drawing move inside the margin when `best` draws; else `best` (also when every candidate
// draws: then the draw is the position).
function contempt_pick(best) {
    if (config.playstyle !== 'fighter' || !best || !playstyle_applies()) return best;
    const margin = CONTEMPT_CP;
    const lines = (last_eval.lines || []).filter(l => l && l.move);
    const bestLine = lines.find(l => l.move === best);
    const bestCp = bestLine ? line_cp_ours(bestLine) : null;
    if (!Number.isFinite(bestCp) || Math.abs(bestCp) >= 90000) return best; // a mate is not a draw
    const drawing = drawing_moves(lines);
    if (!drawing.has(best)) return best;                    // nothing to avoid: the usual case
    let pick = best, pickCp = -Infinity;
    for (const l of lines) {
        if (drawing.has(l.move)) continue;
        const cp = line_cp_ours(l);
        if (!Number.isFinite(cp) || cp <= -90000) continue; // never walk into a mate to dodge a draw
        if (bestCp - cp > margin) continue;                 // outside what Fighter is willing to pay
        if (cp > pickCp) { pick = l.move; pickCp = cp; }
    }
    return pick;
}

// ==== HUMANIZE GUARDS ====
// What a deviation does to the board: a 320cp loss fits the mistake band whether a quiet slip or the
// queen en prise (15.Qd2, a queen for a rook). These rules, on by default (humanize_guards), only
// remove deviations, except the long mate. Pure (Chess and the variant passed in) for the suite.
const HZ_PIECE = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};
const HZ_HANG_MIN = 3;          // a minor piece (Stage C: hung 1-2 is 20% of errors, hung 3+ is 10%)
// A person's blunder is usually a hung piece; refusing every hang gave 1.9% blunders vs players' 4.6%.
// A hang Maia-3 at the Play-like rating gives at least this probability passes (none without Maia).
// sim-human.mjs, 1500, 72 games: blunders 1.9% strict, 1.9% at 0.05, 2.5% at 0.02 and 0.01; at 0.01
// hung pawns are 62% of blunders vs players' 22%, at 0.02 52%.
const HZ_NATURAL_HANG = 0.02;
const HZ_WIN_CP = 300;          // +3.00, win% ~75: from here on a mistake gives a won game back
const HZ_WIN_KEEP = 0.6;        // a deviation keeps at least 60% of a winning eval (and +3.00)
const HZ_PUNISH_CP = 200;       // the opponent's last move handed us 2+ pawns
const HZ_PUNISH_BLATANT_CP = 500;
// The deviation rate kept right after the opponent erred. Not from the data, on purpose: people
// find a best-ish reply less often then (70% -> 55%), but the issue asked for a bot that punishes.
const HZ_PUNISH_KEEP = 0.2, HZ_PUNISH_BLATANT_KEEP = 0.05;
const HZ_LONG_MATE = 7;         // mate in 7+: the "7+" bucket of the Stage C mate table
// How often a long mate is traded for a line that still wins. Stage C: people keep a 7+ mate on
// 56-72% of moves but stay above 80% win on 97%; the owner asked for "sometimes".
const HZ_LONG_MATE_SKIP = 0.2;
const HZ_LONG_MATE_KEEP_CP = 1000;   // the replacement still wins by ten pawns, or is still mate

// Static exchange evaluation on `sq` for the side to move, cheapest attacker first; `c` is restored.
function hz_swap(c, sq) {
    const first = c.get(sq);
    if (!first) return 0;
    let onSquare = HZ_PIECE[first.type] || 0;
    const gains = [];
    for (let ply = 0; ply < 10; ply++) {
        const caps = c.moves({verbose: true}).filter(m => m.to === sq && m.captured);
        if (!caps.length) break;
        caps.sort((a, b) => (HZ_PIECE[a.piece] || 0) - (HZ_PIECE[b.piece] || 0));
        const m = caps[0];
        gains.push(onSquare);
        c.move({from: m.from, to: m.to, promotion: m.promotion});
        onSquare = HZ_PIECE[m.promotion || m.piece] || 0;
    }
    for (let i = 0; i < gains.length; i++) c.undo();
    let v = 0;
    for (let i = gains.length - 1; i >= 0; i--) v = Math.max(0, gains[i] - v);
    return v;
}

// What a move wins outright and the most the opponent can then win back off any one square:
// {gain, risk} in pawns, or null when chess.js cannot play it here.
function hz_exposure(Chess, variant, fen, uci) {
    try {
        const c = new Chess(variant || 'chess', fen);
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv) return null;
        const gain = (mv.captured ? HZ_PIECE[mv.captured] || 0 : 0)
            + (mv.promotion ? (HZ_PIECE[mv.promotion] || 0) - 1 : 0);
        let risk = 0;
        const squares = new Set(c.moves({verbose: true}).filter(m => m.captured).map(m => m.to));
        for (const sq of squares) risk = Math.max(risk, hz_swap(c, sq));
        return {gain, risk};
    } catch (e) { return null; }
}

// Material a move leaves for the taking, net of what it took: 0 for a safe move or a fair trade.
function hz_loss(x) { return x ? Math.max(0, x.risk - x.gain) : 0; }

// Does `cand` hang a minor piece or more that the engine's move does not? Relative to the best move,
// so a real sacrifice does not veto everything. Unknown is not a veto.
function hz_hangs(Chess, variant, fen, cand, bestExposure) {
    const x = hz_exposure(Chess, variant, fen, cand);
    if (!x) return false;
    return hz_loss(x) - hz_loss(bestExposure) >= HZ_HANG_MIN;
}

// The lowest eval a deviation may leave while winning, or -Infinity when we are not winning.
function hz_win_floor(bestCp) {
    return bestCp >= HZ_WIN_CP ? Math.max(HZ_WIN_CP, HZ_WIN_KEEP * bestCp) : -Infinity;
}

// The deviation rate kept: less right after the opponent handed us material the engine's move takes.
// swing = our eval now minus after our last move.
function hz_punish_keep(swing, bestTakes) {
    if (!bestTakes || !(swing >= HZ_PUNISH_CP)) return 1;
    return swing >= HZ_PUNISH_BLATANT_CP ? HZ_PUNISH_BLATANT_KEEP : HZ_PUNISH_KEEP;
}

// Mate in N for an our-view score from line_cp_ours, or null when it is not our mate.
function hz_mate_in(cp) {
    return cp >= 90000 ? Math.round((100000 - cp) / 1000) : null;
}

// SIMPLIFY WHEN WINNING: at +3..+10 where the engine's move is an even trade of a knight or more,
// 1400-1599 players traded 75% of the time, the match pick 57% (simplify_study.py: 1,722 lichess
// blitz positions vs 1,750 sim ones). Holding the engine's move on HZ_SIMPLIFY_HOLD of them gives
// 43% x 0.6 = the players' 25%. A held error is owed, so the error rate stays put.
const HZ_SIMPLIFY_HI = 1000;     // +10.00: past it the study did not look, and the game is decided
const HZ_SIMPLIFY_HOLD = 0.4;    // 0 turns it off

// Does `uci` trade off a knight or more, not losing on the exchange, with a recapture there? Unknown
// is false.
function hz_simplifies(Chess, variant, fen, uci) {
    try {
        const c = new Chess(variant || 'chess', fen);
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv || !mv.captured) return false;
        const v = HZ_PIECE[mv.captured] || 0;
        if (v < 3) return false;
        if (!c.moves({verbose: true}).some(m => m.to === mv.to && m.captured)) return false;
        return v - hz_swap(c, mv.to) >= 0;
    } catch (e) { return false; }
}

// r is a uniform roll in [0,1); trades() walks the exchange, so only inside the winning window.
function hz_simplify_hold(bestCp, trades, r) {
    return bestCp >= HZ_WIN_CP && bestCp <= HZ_SIMPLIFY_HI && r < HZ_SIMPLIFY_HOLD && trades();
}

// The opening is a repertoire, not a roll: before move 8 the other lines are full of moves nobody
// plays (3.Qc2, 3.h4). sim 1500, 60 games, moves 3-7: 32.1% of Humanize's opening moves had Maia-1500
// under 1% (players 3.4%); requiring HZ_OPENING_MAIA_MIN gives 1.0%, still deviating 67% (players 76%).
// No Maia read: the engine's move (5.3%). A skipped error is owed and comes back later.
const HZ_OPENING_MAIA_MIN = 0.05;
function hz_opening_ok(opening, probs, uci) {
    return !opening || (!!probs && (probs.get(uci) || 0) >= HZ_OPENING_MAIA_MIN);
}

// Human-Like Mistakes: a deviation is drawn by Maia-3's probability at the Play-like rating (uci ->
// p), never a move under 1%: the 300cp error becomes the attractive capture, not a rank-14 line.
const HZ_MAIA_MIN = 0.01;
// Pure. Whether a hanging move is one players of the rating make here (see HZ_NATURAL_HANG).
function hz_natural_hang(probs, move) {
    return !!probs && (probs.get(move) || 0) >= HZ_NATURAL_HANG;
}

// Pure. One of pool ({move}) drawn by its Maia probability; null when none reaches HZ_MAIA_MIN.
function hz_maia_weighted(pool, probs, rnd = Math.random) {
    const w = pool.map(l => { const p = probs.get(l.move) || 0; return p >= HZ_MAIA_MIN ? p : 0; });
    const sum = w.reduce((a, v) => a + v, 0);
    if (!(sum > 0)) return null;
    let x = rnd() * sum;
    for (let i = 0; i < pool.length; i++) { if (w[i] > 0 && (x -= w[i]) < 0) return pool[i]; }
    for (let i = pool.length - 1; i >= 0; i--) if (w[i] > 0) return pool[i];   // rounding at the top end
    return null;
}
// ==== END HUMANIZE GUARDS ====

// ==== HUMANIZE TIME CONTROL ====
// Errors by time control, clock and phase (Stage C: lichess 2025-10, 2.1M graded moves of 39,027
// games, closed/TOS accounts dropped; tools/humanize-study/tables.py). Opt-in (humanize_tc_scale): the
// shares stay an average blitz game, these scale the error shares, the top move absorbs the rest.
// Fitted multiplicatively; hold-out chi2/dof 2.5-7 vs 22-120 for the logistic fit it replaced.
// Rapid and classical err about as often as blitz (0.8-1.1x), bullet 1.0-1.9x, ultrabullet 1.3-2.7x.
// The clock is the big lever: under 5% of base 1.3-1.5x inaccuracies, 1.9-2.6x blunders; full 0.2-0.8x.
// level[band] = [ultrabullet, bullet, blitz, rapid, classical] relative to blitz at that band;
// clock[tc] = 8 bins of clock left / base (edges below); phase[tc] = [opening, middlegame, endgame].
const HZ_TC_TABLES = {
    inaccuracy: {
        level: {400:[1.474,0.99,1.0,1.002,0.99],600:[1.015,0.954,1.0,1.019,1.029],800:[1.203,0.971,1.0,1.021,1.107],1000:[1.314,1.029,1.0,0.975,1.075],1200:[1.363,1.059,1.0,0.976,1.041],1400:[1.354,1.099,1.0,0.962,0.982],1600:[1.375,1.112,1.0,0.937,0.88],1800:[1.462,1.229,1.0,0.959,0.834],2000:[1.539,1.295,1.0,0.906,0.99],2200:[1.676,1.383,1.0,0.879,0.99],2400:[1.864,1.39,1.0,0.957,0.99],2600:[1.86,1.48,1.0,0.957,0.99],2800:[1.474,1.585,1.0,0.957,0.99]},
        clock: {ultrabullet:[1.479,1.435,1.26,1.185,1.1,1.028,0.927,0.671],bullet:[1.455,1.411,1.322,1.177,1.099,1.057,0.92,0.473],blitz:[1.366,1.25,1.15,1.124,1.087,1.052,1.004,0.567],rapid:[1.312,1.145,1.119,1.086,1.083,1.052,1.017,0.683],classical:[1.307,1.424,1.087,1.058,1.1,1.089,1.026,0.847]},
        phase: {ultrabullet:[0.986,1.064,0.924],bullet:[0.907,1.148,0.889],blitz:[0.891,1.164,0.892],rapid:[0.92,1.149,0.883],classical:[0.947,1.13,0.862]},
    },
    mistake: {
        level: {400:[1.789,0.973,1.0,1.03,0.982],600:[0.962,0.917,1.0,1.042,1.052],800:[1.297,0.944,1.0,1.065,1.174],1000:[1.477,1.021,1.0,1.003,1.106],1200:[1.562,1.057,1.0,0.982,1.03],1400:[1.608,1.135,1.0,0.948,0.952],1600:[1.641,1.117,1.0,0.922,0.824],1800:[1.751,1.286,1.0,0.923,0.74],2000:[1.911,1.417,1.0,0.862,0.982],2200:[2.161,1.51,1.0,0.807,0.982],2400:[2.449,1.551,1.0,0.957,0.982],2600:[2.456,1.757,1.0,0.957,0.982],2800:[1.789,1.855,1.0,0.957,0.982]},
        clock: {ultrabullet:[1.662,1.598,1.409,1.249,1.134,1.028,0.865,0.571],bullet:[1.832,1.726,1.548,1.286,1.169,1.053,0.796,0.312],blitz:[1.624,1.386,1.279,1.197,1.138,1.077,0.94,0.427],rapid:[1.519,1.349,1.232,1.16,1.107,1.07,0.983,0.596],classical:[1.656,1.687,0.995,1.076,1.16,1.113,1.006,0.808]},
        phase: {ultrabullet:[0.942,1.088,0.97],bullet:[0.835,1.203,0.937],blitz:[0.798,1.209,0.961],rapid:[0.821,1.192,0.969],classical:[0.855,1.188,0.961]},
    },
    blunder: {
        level: {400:[2.512,0.893,1.0,1.056,0.969],600:[1.003,0.874,1.0,1.057,1.127],800:[1.476,0.909,1.0,1.086,1.205],1000:[1.869,1.006,1.0,1.028,1.184],1200:[2.133,1.036,1.0,1.006,1.022],1400:[2.289,1.182,1.0,0.95,0.891],1600:[2.321,1.183,1.0,0.93,0.77],1800:[2.437,1.395,1.0,0.881,0.645],2000:[2.72,1.581,1.0,0.797,0.969],2200:[3.23,1.678,1.0,0.714,0.969],2400:[3.398,1.723,1.0,0.956,0.969],2600:[4.007,2.292,1.0,0.956,0.969],2800:[2.512,2.358,1.0,0.956,0.969]},
        clock: {ultrabullet:[1.869,1.858,1.521,1.311,1.186,1.002,0.804,0.494],bullet:[2.573,2.298,1.891,1.494,1.205,0.99,0.601,0.179],blitz:[1.979,1.63,1.438,1.317,1.234,1.088,0.813,0.266],rapid:[1.957,1.565,1.366,1.27,1.144,1.077,0.921,0.526],classical:[2.174,2.004,1.172,1.052,1.168,1.131,0.976,0.77]},
        phase: {ultrabullet:[0.925,1.086,1.007],bullet:[0.841,1.238,0.981],blitz:[0.697,1.24,1.076],rapid:[0.702,1.231,1.088],classical:[0.719,1.266,1.11]},
    },
};
const HZ_TCS = ['ultrabullet', 'bullet', 'blitz', 'rapid', 'classical'];
const HZ_CLOCK_EDGES = [0.05, 0.10, 0.20, 0.35, 0.50, 0.75, 1.0];
const HZ_TC_MULT_MAX = 3;    // the level table reaches 4.0x (2600 ultrabullet blunders)

// lichess Speed: estimated duration base + 40 * increment (seconds), as the study classified.
function hz_tc_class(base, inc) {
    const est = base + 40 * (inc || 0);
    return est < 30 ? 'ultrabullet' : est < 180 ? 'bullet' : est < 480 ? 'blitz' : est < 1500 ? 'rapid' : 'classical';
}

function hz_clock_bin(frac) {
    for (let i = 0; i < HZ_CLOCK_EDGES.length; i++) if (frac < HZ_CLOCK_EDGES[i]) return i;
    return HZ_CLOCK_EDGES.length;
}

// 200-point bands as the study cut them: under 600 is one band (400), 2800 and up is one band.
function hz_band(elo) {
    const e = Number(elo) || 1500;
    return e < 600 ? 400 : e >= 2800 ? 2800 : Math.floor(e / 200) * 200;
}

// The multiplier on one class's share for this move; null inputs (no clock) count as no change.
function hz_tc_mult(cls, tc, clockFrac, phase, elo) {
    const t = HZ_TC_TABLES[cls];
    if (!t || !HZ_TCS.includes(tc)) return 1;
    const lv = (t.level[hz_band(elo)] || t.level[1400])[HZ_TCS.indexOf(tc)];
    const ck = Number.isFinite(clockFrac) ? t.clock[tc][hz_clock_bin(clockFrac)] : 1;
    const ph = {o: 0, m: 1, e: 2}[phase];
    const pf = ph === undefined ? 1 : t.phase[tc][ph];
    return Math.min(HZ_TC_MULT_MAX, lv * ck * pf);
}

// The mix with its error shares scaled; the top share takes the difference, renormalised to 100.
function hz_scale_rates(rates, mult) {
    const r = {...rates};
    let delta = 0;
    for (const cat of ['inaccuracy', 'mistake', 'blunder']) {
        const was = r[cat] || 0;
        r[cat] = was * (mult[cat] ?? 1);   // 0 is a real answer: no error of this class here
        delta += r[cat] - was;
    }
    r.top = Math.max(0, (r.top || 0) - delta);
    const sum = Object.values(r).reduce((a, v) => a + v, 0);
    if (sum > 0) for (const k in r) r[k] = r[k] * 100 / sum;
    return r;
}
// ==== END HUMANIZE TIME CONTROL ====

// ==== HUMANIZE MATCH ====
// On by default: the players' measured spread. config-store.js turns it off once for anyone who had
// tuned the shares. Target Accuracy, when set, comes first.
const HZ_MATCH_DEFAULT = true;
// Human-Like Mistakes on by default: 25.1% of Humanize's moves had Maia-1500 under 1% (players 3.0%);
// drawn by Maia it is 1.2% with the classes unchanged (sim, 1500, 40 games). Costs the 88 MB net and
// one Maia read per move; until it answers, the plain pick decides.
const HZ_MAIA_DEFAULT = true;
// ERR LIKE YOUR RATING: each move's quality is drawn from what players of the Play-like rating played,
// graded by win% given away as the Game Review grades (a 230-377cp "mistake" is a blunder there).
// Stage C, lichess blitz October 2025, per 200-point band (37-61k moves each): shares of moves giving
// away under 2, 2-5, 5-10 (inaccuracy), 10-20 (mistake) and 20+ (blunder) win%.
const HZ_HUMAN_DROP = {
    400: [0.5444, 0.1636, 0.1142, 0.0796, 0.0981], 600: [0.5708, 0.1584, 0.1101, 0.0779, 0.0827],
    800: [0.5939, 0.1566, 0.1077, 0.0721, 0.0696], 1000: [0.6026, 0.1609, 0.1065, 0.0719, 0.0581],
    1200: [0.6171, 0.1631, 0.1012, 0.0669, 0.0516], 1400: [0.6274, 0.1623, 0.1002, 0.0638, 0.0463],
    1600: [0.6344, 0.1602, 0.0976, 0.0634, 0.0444], 1800: [0.6662, 0.1524, 0.0896, 0.0558, 0.0360],
    2000: [0.6801, 0.1482, 0.0880, 0.0508, 0.0329], 2200: [0.7023, 0.1438, 0.0801, 0.0457, 0.0281],
    2400: [0.7214, 0.1388, 0.0751, 0.0407, 0.0239], 2600: [0.7359, 0.1335, 0.0723, 0.0376, 0.0207],
    2800: [0.7634, 0.1271, 0.0599, 0.0321, 0.0175],
};
const HZ_DROP_EDGES = [2, 5, 10, 20];   // win% lost: the Game Review's edges
const HZ_MATCH_LABEL = ['second line', 'third line', 'inaccuracy', 'mistake', 'blunder'];

// Pure. The five shares (sum 1) for a rating, interpolated between band centres (1400 = 1400-1599).
// mult scales P(>=5), P(>=10), P(>=20) as the clock tables are fitted.
function hz_match_shares(elo, mult = {}) {
    const bands = Object.keys(HZ_HUMAN_DROP).map(Number).sort((a, b) => a - b);
    const e = Math.max(bands[0] + 100, Math.min(bands[bands.length - 1] + 100, Number(elo) || 1500));
    let lo = bands[0];
    for (const b of bands) if (b + 100 <= e) lo = b;
    const hi = bands.find(b => b > lo) ?? lo;
    const t = hi === lo ? 0 : (e - lo - 100) / (hi - lo);
    const s = HZ_HUMAN_DROP[lo].map((v, i) => v + t * (HZ_HUMAN_DROP[hi][i] - v));
    let p1 = (s[2] + s[3] + s[4]) * (mult.inaccuracy ?? 1);
    let p2 = (s[3] + s[4]) * (mult.mistake ?? 1);
    let p3 = s[4] * (mult.blunder ?? 1);
    p1 = Math.min(0.95, p1); p2 = Math.min(p1, p2); p3 = Math.min(p2, p3);
    const g0 = s[0] / (s[0] + s[1]);
    return [(1 - p1) * g0, (1 - p1) * (1 - g0), p1 - p2, p2 - p3, p3];
}

// Pure. The class of a win% drop: 0 under 2, 1 under 5, 2 inaccuracy, 3 mistake, 4 blunder.
function hz_drop_class(drop) {
    let c = 0;
    while (c < HZ_DROP_EDGES.length && drop >= HZ_DROP_EDGES[c]) c++;
    return c;
}

// What kind of error: uniform picks made 42% of our 1500 blunders hung pawns (players 26%). Players'
// errors by kind, Stage C inside the guards' envelope (tools/humanize-study/type_table.py): per band,
// per class (inaccuracy, mistake, blunder), shares of [hung pawns, missed free material, quiet].
const HZ_TYPE_MIX = {
    400: [[0.232,0.093,0.675],[0.348,0.121,0.531],[0.505,0.143,0.352]],
    600: [[0.199,0.087,0.714],[0.308,0.134,0.558],[0.431,0.138,0.431]],
    800: [[0.189,0.079,0.732],[0.260,0.116,0.624],[0.399,0.129,0.472]],
    1000: [[0.171,0.078,0.751],[0.252,0.102,0.646],[0.351,0.108,0.541]],
    1200: [[0.168,0.074,0.757],[0.244,0.126,0.630],[0.341,0.110,0.549]],
    1400: [[0.145,0.072,0.783],[0.230,0.103,0.668],[0.300,0.134,0.566]],
    1600: [[0.146,0.068,0.786],[0.211,0.098,0.691],[0.291,0.123,0.586]],
    1800: [[0.146,0.070,0.784],[0.201,0.098,0.701],[0.264,0.104,0.632]],
    2000: [[0.140,0.068,0.792],[0.205,0.086,0.709],[0.259,0.103,0.638]],
    2200: [[0.146,0.085,0.769],[0.204,0.095,0.701],[0.266,0.118,0.616]],
    2400: [[0.148,0.085,0.767],[0.207,0.115,0.678],[0.274,0.131,0.595]],
    2600: [[0.162,0.079,0.759],[0.229,0.108,0.663],[0.268,0.129,0.603]],
    2800: [[0.162,0.092,0.746],[0.217,0.134,0.649],[0.252,0.148,0.600]],
};
const HZ_TYPES = ['hung', 'mfree', 'quiet'];

// The three shares for a rating band: [inaccuracy, mistake, blunder] rows of [hung, mfree, quiet].
function hz_type_mix(elo) {
    return HZ_TYPE_MIX[hz_band(elo)] || HZ_TYPE_MIX[1400];
}

// Labels moves like the study: 'hung' (the opponent then nets a pawn+ off one square), 'mfree' (passes
// up free material), else 'quiet' (also when chess.js cannot read it). Pure, cached per move.
function hz_type_classifier(Chess, variant, fen) {
    let free;
    const cache = new Map();
    const freeBefore = () => {
        if (free !== undefined) return free;
        free = 0;
        try {
            const c = new Chess(variant || 'chess', fen);
            const squares = new Set(c.moves({verbose: true}).filter(m => m.captured).map(m => m.to));
            for (const sq of squares) free = Math.max(free, hz_swap(c, sq));
        } catch (e) { free = 0; }
        return free;
    };
    return (uci) => {
        if (cache.has(uci)) return cache.get(uci);
        const x = hz_exposure(Chess, variant, fen, uci);
        let t = 'quiet';
        if (x && hz_loss(x) >= 1) t = 'hung';
        else if (x && freeBefore() - x.gain >= 1) t = 'mfree';
        cache.set(uci, t);
        return t;
    };
}

// HIDDEN ERRORS: a person's error often still looks fine at depth 2 (win% loss under 2). Players
// 23-39% / 12-27% / 4-21% of inaccuracies / mistakes / blunders (800-2400); Humanize at 1500 17.8 /
// 5.1 / 0.0%. So a hidden error is preferred inside the drawn kind: 18.3 / 8.8 / 4.7% at 1500.
// Refusing visible errors when none was hidden only lost errors (mistakes 5.4 -> 4.2%).
const HZ_SHALLOW_DEPTH = 2;

// Pure. Did the move look fine at the shallow depth (within the "good" edge of its best)? shallow =
// Map(uci -> our cp); null when there is none; a move it did not carry looked worse than all of it.
function hz_hidden_of(shallow, uci) {
    if (!shallow || shallow.size < 2) return null;
    const best = Math.max(...shallow.values());
    const v = shallow.get(uci);
    if (v === undefined) return false;
    return win_percent(best) - win_percent(v) < HZ_DROP_EDGES[0];
}

// Strict: a pool without the drawn kind plays none (the error is owed); otherwise a list whose only
// error is a hung pawn always played it.
const HZ_TYPE_STRICT = true;

// Pure. A kind drawn by the players' shares (strict: over all three; else among the pool's kinds),
// then a move of that kind uniformly.
function hz_type_pick(pool, row, typeOf, rnd = Math.random, strict = HZ_TYPE_STRICT, hiddenOf = null) {
    const groups = {hung: [], mfree: [], quiet: []};
    for (const x of pool) (groups[typeOf(x.move)] || groups.quiet).push(x);
    if (strict) {
        let x = rnd() * (row[0] + row[1] + row[2]), k = 'quiet';
        for (let i = 0; i < 3; i++) if ((x -= row[i]) < 0) { k = HZ_TYPES[i]; break; }
        let g = groups[k];
        if (g.length > 1 && hiddenOf) {
            const known = g.map(m => hiddenOf(m.move));
            if (!known.some(h => h === null)) {
                const hid = g.filter((m, i) => known[i]);
                if (hid.length) g = hid;
            }
        }
        return g.length ? g[Math.floor(rnd() * g.length)] : null;
    }
    const kinds = HZ_TYPES.filter(k => groups[k].length);
    const w = kinds.map(k => row[HZ_TYPES.indexOf(k)]);
    const sum = w.reduce((a, v) => a + v, 0);
    let k = kinds[kinds.length - 1];
    if (sum > 0) { let x = rnd() * sum; for (let i = 0; i < kinds.length; i++) if ((x -= w[i]) < 0) { k = kinds[i]; break; } }
    else k = kinds[Math.floor(rnd() * kinds.length)];
    const g = groups[k];
    return g[Math.floor(rnd() * g.length)];
}

// Pure. Roll a class (r in [0,1)) and pick from cands [{move, drop}] (best included). Maia-weighted
// with probs, else by kind with typeOf and mix. An empty class falls to the next milder one; class 0
// is the best move. -> {cand: the move to play or null for the best, rolled, played}
function hz_match_pick(cands, shares, r, rnd = Math.random, probs = null, typeOf = null, mix = null, hiddenOf = null) {
    let rolled = shares.length - 1, acc = 0;
    for (let i = 0; i < shares.length; i++) { acc += shares[i]; if (r < acc) { rolled = i; break; } }
    for (let c = rolled; c >= 0; c--) {
        const pool = cands.filter(x => hz_drop_class(x.drop) === c);
        if (!pool.length) continue;
        const cand = probs ? hz_maia_weighted(pool, probs, rnd)
            : (typeOf && mix && c >= 2) ? hz_type_pick(pool, mix[c - 2], typeOf, rnd, HZ_TYPE_STRICT, hiddenOf)
            : pool[Math.floor(rnd() * pool.length)];
        if (cand) return {cand, rolled, played: c};
    }
    return {cand: null, rolled, played: 0};
}

// Errors a position could not offer are owed: the shortfall per class this game is paid back where
// such a move exists, half of it per move, capped at HZ_DEBT_MAX x the class's share. Without it at
// 1500: 7.7 / 2.8 / 0.9% inaccuracies / mistakes / blunders vs the players' 10.0 / 6.4 / 4.6.
const HZ_DEBT_PAY = 0.5, HZ_DEBT_MAX = 4;

// Pure. The shares with the debt added to the error classes (the near-best classes give it up).
function hz_match_with_debt(shares, debt) {
    if (!debt) return shares;
    const s = shares.slice();
    let add = 0;
    for (let c = 2; c < 5; c++) {
        const extra = Math.min(HZ_DEBT_MAX * shares[c], Math.max(0, debt[c] || 0) * HZ_DEBT_PAY);
        s[c] += extra; add += extra;
    }
    const good = s[0] + s[1];
    if (good <= 0) return shares;
    // No cap on one move's total extra, on purpose (owner call 04.11.2026): the first moves out of
    // book come out near-certain errors, but capping costs calibration. sim-human 1500, 72 games,
    // inacc / mistakes / blunders: capped at 2x 7.30 / 2.36 / 0.56%, uncapped 10.38 / 4.47 / 1.09%.
    const k = Math.max(0, good - add) / good;
    s[0] *= k; s[1] *= k;
    return s;
}

// Pure. The debt after a move: each error class owes its share and is paid by playing that class.
function hz_match_settle(debt, shares, played) {
    const d = debt ? debt.slice() : [0, 0, 0, 0, 0];
    for (let c = 2; c < 5; c++) d[c] = Math.max(-1, d[c] + shares[c] - (played === c ? 1 : 0));
    return d;
}
// ==== END HUMANIZE MATCH ====

// ==== HUMAN ERROR ====
// SUGGEST A HUMAN ERROR (opt-in): one move a player of the Play-like rating could play here that gives
// something away, drawn in its own colour. DISPLAY ONLY: nothing here is read by Autoplay, Premove,
// the safety net or humanize_pick (a test pins that). Among the non-best lines that give away at least
// the inaccuracy edge, do not lose to a mate and do not hang a minor piece (unless natural):
//   (a) with Maia: drawn by probability among moves at least HZ_MAIA_MIN, else nothing;
//   (b) without: a hidden error first, then quiet, missed material, hung pawn; then the smallest loss.
// Picked once per position, the Maia draw seeded from it, so a repaint never swaps it.
const HZ_ERR_MIN_DROP = HZ_DROP_EDGES[1];
const HZ_ERR_MARK = ['', '', '?!', '?', '??'];            // by hz_drop_class, the Game Review's glyphs
const HZ_ERR_NAME = ['', '', 'inaccuracy', 'mistake', 'blunder'];
const HZ_ERR_KIND_RANK = {quiet: 0, mfree: 1, hung: 2};

// Pure. A small seeded generator (mulberry32) over a string, so one position always draws the same.
function hz_seeded(str) {
    let h = 1779033703 ^ String(str).length;
    for (let i = 0; i < str.length; i++) { h = Math.imul(h ^ str.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    let a = h >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Pure. cands [{move, drop, cp}]: the non-best lines (drop = win% given away; mate-losing cp <= -90000).
// -> the cand plus {cls, source: 'maia' | 'engine'}, or null.
function hz_human_error_pick(cands, opts = {}) {
    const {probs = null, typeOf = null, hiddenOf = null, hangsOf = null, rnd = Math.random} = opts;
    const pool = cands.filter(c => c && c.drop >= HZ_ERR_MIN_DROP && c.cp > -90000
        && !(hangsOf && !hz_natural_hang(probs, c.move) && hangsOf(c.move)));
    if (!pool.length) return null;
    let pick = null, source = 'engine';
    if (probs) {
        pick = hz_maia_weighted(pool, probs, rnd);
        source = 'maia';
    } else {
        const rank = (c) => [hiddenOf && hiddenOf(c.move) ? 0 : 1,
                             HZ_ERR_KIND_RANK[(typeOf && typeOf(c.move)) || 'quiet'] ?? 0, c.drop];
        pick = pool.slice().sort((a, b) => {
            const x = rank(a), y = rank(b);
            for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
            return 0;
        })[0];
    }
    return pick ? {...pick, cls: hz_drop_class(pick.drop), source} : null;
}
// ==== END HUMAN ERROR ====

// ==== HUMANIZE THINK ====
// THINK LIKE PEOPLE AT THIS TIME CONTROL: the mean think per move in percent of the estimated game
// length (base + 40 x increment: steady within a time control), by phase and HZ_CLOCK_EDGES bin.
// Stage C, lichess October 2025, non-forced moves; cells under 300 moves take the all-phase value.
// Ultrabullet uses bullet's: chess.com tenths (180 games, 10,589 moves) agree within 10-30% a cell,
// and its 250 ms rail binds anyway.
const HZ_THINK_MEAN = {
    bullet: {o: [0.67, 1.36, 1.95, 4.89, 5.24, 4.54, 2.28, 1.18], m: [1.06, 2.08, 2.77, 3.62, 3.70, 3.40, 2.62, 1.77],
             e: [0.61, 1.16, 1.58, 2.18, 2.42, 2.42, 1.97, 1.97]},
    blitz: {o: [0.52, 0.89, 1.36, 2.10, 4.09, 3.59, 1.71, 0.93], m: [0.86, 1.42, 2.08, 2.91, 3.28, 3.11, 2.39, 1.79],
            e: [0.48, 0.79, 1.14, 1.67, 1.89, 1.87, 1.56, 1.19]},
    rapid: {o: [0.36, 0.71, 1.23, 1.72, 2.01, 3.27, 1.32, 0.75], m: [0.72, 1.23, 1.96, 2.67, 2.94, 2.63, 1.81, 1.15],
            e: [0.32, 0.62, 1.03, 1.35, 1.45, 1.35, 1.04, 0.63]},
    classical: {o: [0.46, 0.86, 1.20, 1.54, 1.75, 3.20, 1.01, 0.58], m: [0.73, 1.42, 1.99, 2.35, 2.63, 2.28, 1.30, 0.79],
                e: [0.42, 0.76, 0.98, 1.21, 1.23, 1.05, 0.69, 0.52]},
};
// Log-sd of the positive spends. Lichess's 1-second clock narrows it; chess.com tenths (October 2026,
// 1,091 players, 1.35M bullet / 2.27M blitz moves) add 0.22 bullet, 0.10 blitz: 0.89 and 1.04.
// Ultrabullet at tenths: 0.59 (15 s games), 0.64 (10 s), nearly half its moves premoves (48%).
const HZ_THINK_SD = {ultrabullet: 0.6, bullet: 0.9, blitz: 1.04, rapid: 1.09, classical: 1.27};
// The kind moves the think inside the spread: 1.8 is how much longer people sat on moves they got
// wrong (blitz median). Kinds come out quick 8.6%, normal 66.3%, long 25.2% (sim, 1500, 3,196 moves),
// a mean factor of 1.163, divided back out.
const HZ_THINK_KIND = {quick: 0.55, normal: 1.0, long: 1.8};
const HZ_THINK_KIND_MEAN = 1.163;
// Cap on one draw, x its own mean. chess.com tenths: past 6x 0.39% of bullet moves, 0.88% blitz;
// this draw 0.38% / 0.69% (uncapped 0.51% / 1.01%).
const HZ_THINK_MAX_K = 6;

// People sit on the moves they get wrong: spend vs the table mean by the move's drop class (blitz:
// good 0.90x, blunder 1.41x). Humanize has picked its move, so the think follows its class.
const HZ_THINK_CLASS = {bullet: [1.00, 1.14, 1.24, 1.30, 1.37], blitz: [0.90, 1.14, 1.28, 1.39, 1.41],
                        rapid: [0.88, 1.14, 1.28, 1.37, 1.33], classical: [0.89, 1.15, 1.26, 1.30, 1.19]};

// RHYTHM: lag-1 correlation of a player's log spend (lichess). chess.com tenths read 0.222 / 0.223
// bullet / blitz; left as is: over a whole game players run 0.23 / 0.25 and this walks at 0.26 / 0.26.
const HZ_THINK_RHO = {bullet: 0.20, blitz: 0.17, rapid: 0.23, classical: 0.33};

// Pure. The next residual z: rho of the previous one plus fresh noise, still standard normal.
function hz_think_z(prev, tc, rnd = Math.random) {
    const u = rnd() || Number.MIN_VALUE, v = rnd();
    const e = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    const rho = prev == null ? 0 : (HZ_THINK_RHO[tc === 'ultrabullet' ? 'bullet' : tc] || 0);
    return rho * prev + Math.sqrt(1 - rho * rho) * e;
}

// Pure. The think in ms, or null for a time control the table lacks. est = base + 40 x increment (s);
// frac = clock left / base; cls = the drop class to play (null: uncoupled); z: null for a fresh draw.
function hz_think_ms(tc, phase, frac, est, kind, rnd = Math.random, cls = null, z = null) {
    const key = tc === 'ultrabullet' ? 'bullet' : tc;
    const t = HZ_THINK_MEAN[key];
    if (!t || !(est > 0)) return null;
    const row = t[phase] || t.m;
    const f = (HZ_THINK_KIND[kind] || 1) / HZ_THINK_KIND_MEAN * (cls == null ? 1 : HZ_THINK_CLASS[key][cls] || 1);
    const mean = est * 1000 * row[hz_clock_bin(Number.isFinite(frac) ? frac : 1)] / 100 * f;
    const lf = Object.values(HZ_THINK_KIND).map(Math.log);
    const mu = lf.reduce((a, v) => a + v, 0) / lf.length;
    const kindVar = lf.reduce((a, v) => a + (v - mu) ** 2, 0) / lf.length;
    const sd = HZ_THINK_SD[tc] || 1;
    const s = Math.sqrt(Math.max(0.04, sd * sd - kindVar));
    if (z == null) z = hz_think_z(null, tc, rnd);
    return Math.min(mean * Math.exp(s * (z - s / 2)), mean * HZ_THINK_MAX_K);
}

// The clock left caps one think: under 5% of the clock a blitz move takes a median 17% of what is
// left, p99 67%; at 5-20% p99 43-50%. A backstop that does not bind: every rail after it in
// humanize_pick cuts harder today; it keeps the think tied to the clock if a rail is loosened.
const HZ_THINK_LEFT_MAX = 0.5;

// Pure. The think in ms, capped by the seconds left on our clock (null left: no cap).
function hz_think_cap(ms, left) {
    return Number.isFinite(left) ? Math.min(ms, Math.max(0, left) * 1000 * HZ_THINK_LEFT_MAX) : ms;
}
// ==== END HUMANIZE THINK ====

// The class (from the page's time control, else the longest clock seen), the share left and the phase;
// null without a readable clock.
function humanize_tc_inputs(fen) {
    if (!last_clocks || last_clocks.mine == null) return null;
    const base = last_clocks.base > 0 ? last_clocks.base : game_max_clock_s;
    if (!(base > 0)) return null;
    const mine = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    // the top bin is an untouched clock; a reading a breath under the base still is
    let frac = Math.max(0, mine) / base;
    if (frac > 0.985) frac = Math.max(frac, 1);
    const inc = last_clocks.increment || 0;
    return {tc: hz_tc_class(base, inc), frac, phase: hz_phase_of(fen), est: base + 40 * inc, left: Math.max(0, mine)};
}

// The phase of the position the move is played from, as the study keyed it: the Divider markers
// over the game's own move list, or this position alone when there is no list.
function hz_phase_of(fen) {
    try {
        const moves = String(last_pos.moves || '').trim();
        if (moves) {
            const {mid, end} = game_phases(last_pos.startFen, moves);
            const ply = moves.split(/\s+/).length;
            return (end !== null && ply >= end) ? 'e' : (mid !== null && ply >= mid) ? 'm' : 'o';
        }
        const m = phase_metrics(new Chess(config.variant, fen));
        if (m.majorsMinors <= PHASE_ENDGAME_PIECES) return 'e';
        return (m.majorsMinors <= PHASE_MIDGAME_PIECES || m.backrankSparse
                || m.mixedness > PHASE_MIXEDNESS_THRESHOLD) ? 'm' : 'o';
    } catch (e) { return null; }
}

// The mix for this move, with Scale Errors to the Clock: scaled by the Play-like rating's row.
function humanize_rates_now(fen, log = false) {
    const rates = humanize_rates();
    if (!humanize_flag('humanize_tc_scale', false)) return rates;
    const x = humanize_tc_inputs(fen);
    if (!x) return rates;
    const mult = Object.fromEntries(['inaccuracy', 'mistake', 'blunder']
        .map(cls => [cls, hz_tc_mult(cls, x.tc, x.frac, x.phase, config.maia3_elo)]));
    if (log) console.log(`Humanize clock scale: ${x.tc}, ${Math.round(x.frac * 100)}% clock, phase ${x.phase}:`
        + ` inaccuracy x${mult.inaccuracy.toFixed(2)}, mistake x${mult.mistake.toFixed(2)}, blunder x${mult.blunder.toFixed(2)}`);
    return hz_scale_rates(rates, mult);
}

// One turn advances Humanize once: a turn can be searched several times (resume, re-analysis,
// revive), which measured the punish swing against itself and settled the debt twice. A repeat pick
// starts from the state the first found; the turn is position + ply count.
let hz_turn = null;   // {key, before}: the turn humanize_pick last ran for and the state it found
function hz_turn_begin() {
    const key = `${last_eval.fen}|${String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length}`;
    if (hz_turn?.key === key) ({last_our_eval, hz_match_state, hz_think_rhythm} = hz_turn.before);
    else hz_turn = {key, before: {last_our_eval, hz_match_state, hz_think_rhythm}};
}

// The punish swing is measured from the move we played, not the best line, or after our own mistake
// a hung knight read under the guard. A move outside the lines keeps the best's.
function hz_note_played(move) {
    const l = (last_eval.lines || []).find(x => x && x.move === move && x.pv);
    if (l) last_our_eval = line_cp_ours(l);
}

// overridden: a book or tablebase move will be played anyway; the roll still runs so the error is
// owed, and no label comes back for a move not played.
function humanize_pick(best, overridden = false) {
    const fen = last_eval.fen;
    const lines = (last_eval.lines || []).filter(l => l && l.move && l.pv);
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = bestLine ? line_cp_ours(bestLine) : 0;

    let category = 'top engine'; // which slice of the move mix the pick came from (for the countdown)
    // reflex moves first: the recapture or only legal move, instantly
    const lastOpp = last_eval.lastMove; // opponent's move that produced this position (lan)
    // only a true recapture: their move captured (halfmove 0) and we take back on that square; a piece
    // that merely moved in to attack is not a reflex. Any pawn move also zeroes the clock, so a pawn that
    // moved straight (it never captures) is ruled out: after 1.e4 d5, exd5 was an instant reflex.
    const halfmove = parseInt(String(fen).split(' ')[4]);   // NaN for an unreadable fen: no false reflex
    let forced = false, pawnPush = false;
    try {
        const board = new Chess(config.variant, fen);
        forced = board.moves().length === 1;
        // the piece now on their to-square is the one that moved; a straight promotion was a pawn too
        pawnPush = !!lastOpp && lastOpp[0] === lastOpp[2] && (!!lastOpp[4] || board.get(lastOpp.slice(2, 4))?.type === 'p');
    } catch (e) { /* variant fen chess.js can't parse */ }
    const recapture = lastOpp && halfmove === 0 && !pawnPush && best.slice(2, 4) === lastOpp.slice(2, 4);

    // WHAT to play (only Humanize deviates). The swing is read before last_our_eval moves on: the
    // punish guard and the think need it.
    const swing = (last_our_eval != null) ? bestCp - last_our_eval : 0;
    let move = best;
    const firstMove = !(recapture || forced) && first_move(fen);
    if (config.humanize && !recapture && !forced && !firstMove && lines.length >= 2 && bestLine) {
        const playable = (m) => premove_reply_playable(fen, m); // moves OUR piece + legal here
        const loss = (l) => bestCp - line_cp_ours(l);
        let rates = humanize_rates_now(fen, true); // the mix, scaled to the clock when that is on
        // Maia at the Play-like rating, asked at search start; null until it answers
        const probs = hz_maia_probs(fen);
        const opening = in_opening(fen);
        const alts = lines.filter(l => l !== bestLine && line_cp_ours(l) > -90000   // never move INTO mate
                                       && hz_opening_ok(opening, probs, l.move));  // nor off the repertoire
        const maiaWhich = !!probs && humanize_flag('humanize_maia', HZ_MAIA_DEFAULT);
        const guards = humanize_flag('humanize_guards', true);
        // the guards; lazy: the exchange walk only runs for moves a roll wants to play
        let bestX;
        const bestExposure = () => (bestX !== undefined) ? bestX : (bestX = hz_exposure(Chess, config.variant, fen, best));
        const hangs = (l) => !hz_natural_hang(probs, l.move) && hz_hangs(Chess, config.variant, fen, l.move, bestExposure());
        const winning = guards && bestCp >= HZ_WIN_CP && bestCp < 90000;
        const winFloor = guards ? hz_win_floor(bestCp) : -Infinity;
        const safe = (l) => !guards || (line_cp_ours(l) >= winFloor && !hangs(l));
        // after a gift the engine's move takes, a deviation must still take something
        const punishKeep = () => {
            const bx = guards && swing >= HZ_PUNISH_CP ? bestExposure() : null;
            return guards ? hz_punish_keep(swing, !!bx && bx.gain > 0 && bx.gain > bx.risk) : 1;
        };
        const takes = (l) => { const x = hz_exposure(Chess, config.variant, fen, l.move); return !!x && x.gain > x.risk; };
        const mate = hz_mate_in(bestCp);
        const simplifyHold = guards && hz_simplify_hold(bestCp, () => hz_simplifies(Chess, config.variant, fen, best), Math.random());
        if (simplifyHold) console.log(`Humanize: winning, and ${best} trades pieces off: kept`);
        // the roll made at search start, so the countdown matches what is played
        const r = (humanize_roll != null) ? humanize_roll.r : Math.random() * 100;
        // A policy net already plays at a rating and scores every line alike, so the target would
        // humanize twice and pick uniformly: it stands down there.
        const run = (humanize_target() && !ONE_PASS_ENGINES.includes(config.engine)) ? humanize_game_run() : null;
        let cand = null;
        if (mate !== null) {
            // Our own mate: a long one is sometimes traded for a line that still wins clearly (owner's
            // call), only when the roll would have left the engine's move anyway.
            if (guards && mate >= HZ_LONG_MATE && category_for_roll(r, rates) !== 'top'
                && Math.random() < HZ_LONG_MATE_SKIP) {
                const pool = alts.filter(l => line_cp_ours(l) >= HZ_LONG_MATE_KEEP_CP && !hangs(l));
                cand = pool[Math.floor(Math.random() * pool.length)] || null;
                if (cand) category = 'still winning';
            }
        } else if (run) {
            // TARGET ACCURACY (the roll is not used). The guards win over the target (owner's call): a
            // target that throws a won game is the unnatural pattern the issue reports.
            const decided = Math.abs(bestCp) >= 600;
            const maxLoss = winning ? Math.min(humanize_max_loss(rates, decided), humanize_thresholds().inaccuracy)
                                    : humanize_max_loss(rates, decided);
            const all = [bestLine, ...alts].map(l => ({move: l.move, cp: line_cp_ours(l), line: l}));
            const human = (c) => !maiaWhich || (probs.get(c.move) || 0) >= HZ_MAIA_MIN;   // B1
            const pick = humanize_target_pick(all.filter(c => c.line === bestLine || (safe(c.line) && human(c))),
                                              bestCp, run, humanize_target(), maxLoss);
            if (pick && pick.move !== best) {
                cand = pick;
                category = HUMANIZE_LABEL[humanize_band_of(bestCp - pick.cp)];
            } else if (guards) {
                // would the target have played something the guards took away?
                const free = humanize_target_pick(all, bestCp, run, humanize_target(),
                                                  humanize_max_loss(rates, decided));
                if (free && free.move !== best && !safe(free.line)) category = 'guard held';
            }
        } else if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT) && is_one_pass() && !maiaWhich) {
            // A policy net with no Maia probabilities has nothing to draw from: every line is drop 0,
            // so the pick would be uniform. Its own move is the humanized one.
            console.log(`Humanize match: ${config.engine} has no move probabilities here, played ${best}`);
        } else if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT)) {
            // ERR LIKE YOUR RATING: quality drawn from the Play-like rating's spread (scaled to the clock
            // when read); the guards still decide, nothing past the blunder threshold.
            const elo = config.maia3_elo;
            const x = humanize_tc_inputs(fen);
            const m = (cls) => (x ? hz_tc_mult(cls, x.tc, x.frac, x.phase, elo) : 1);
            const base = hz_match_shares(elo, {inaccuracy: m('inaccuracy'), mistake: m('mistake'), blunder: m('blunder')});
            const mark = hz_game_mark(fen);
            if (!hz_same_game(hz_match_state, mark, false)) hz_match_state = {debt: null, ...mark};   // a new game
            const shares = hz_match_with_debt(base, hz_match_state.debt);
            const keep = punishKeep();
            const wpBest = win_percent(bestCp);
            const dropOf = (l) => Math.max(0, wpBest - win_percent(line_cp_ours(l)));   // win% given up
            const cap = humanize_thresholds().blunder;
            // while winning no mistake or blunder: the 60% floor alone let an 11% win drop through
            const tooBig = (l) => winning && hz_drop_class(dropOf(l)) >= 3;
            const allowed = alts.filter(l => loss(l) <= cap && safe(l) && !tooBig(l) && (keep === 1 || takes(l)));
            const cands = [bestLine, ...allowed].map(l => ({move: l.move, drop: dropOf(l), line: l}));
            const typeOf = hz_type_classifier(Chess, config.variant, fen);
            const shallow = last_eval.shallow;
            const res = (!simplifyHold && Math.random() < keep) ? hz_match_pick(cands, shares, r / 100, Math.random, maiaWhich ? probs : null,
                                                               typeOf, hz_type_mix(elo), (u) => hz_hidden_of(shallow, u))
                                               : {cand: null, rolled: 0, played: 0};
            // a book or tablebase move is played: the rolled error stays owed
            if (overridden) { res.cand = null; res.played = 0; }
            hz_match_state = {debt: hz_match_settle(hz_match_state.debt, base, res.played), ...mark};
            if (res.cand && res.cand.move !== best) {
                cand = res.cand;
                category = HZ_MATCH_LABEL[res.played];
            } else if (guards && res.rolled > 1 && res.played < res.rolled && alts.some(l => !allowed.includes(l)
                       && hz_drop_class(dropOf(l)) === res.rolled)) {
                category = 'guard held';
            }
            console.log(`Humanize match ${elo}: rolled ${HZ_MATCH_LABEL[res.rolled]} (${(shares[res.rolled] * 100).toFixed(1)}%), `
                + (overridden ? 'a book or tablebase move is played, the error is owed'
                   : cand ? `played ${cand.move} at -${cand.drop.toFixed(1)}% win` : `played ${best}`));
        } else {
            // The mix: a random alternative in the rolled (lo, hi] cp band; nothing past the blunder
            // band (a hanging queen, not a human error).
            const bands = humanize_band_bounds();
            const cat = category_for_roll(r, rates);
            const keep = punishKeep();
            // no blunder in a decided game, no mistake or blunder while winning
            const barred = (cat === 'blunder' && Math.abs(bestCp) >= 600)
                || (winning && (cat === 'mistake' || cat === 'blunder'));
            if (cat !== 'top' && !barred && !simplifyHold && Math.random() < keep) {
                const pool = alts.filter(l => loss(l) > bands[cat][0] && loss(l) <= bands[cat][1]);
                const ok = pool.filter(l => safe(l) && (keep === 1 || takes(l)));
                const row = hz_type_mix(config.maia3_elo)[['inaccuracy', 'mistake', 'blunder'].indexOf(cat)];
                cand = maiaWhich ? hz_maia_weighted(ok, probs)
                     : (row && ok.length) ? hz_type_pick(ok, row, hz_type_classifier(Chess, config.variant, fen), Math.random, false)   // no debt here to repay a skipped error
                     : (ok[Math.floor(Math.random() * ok.length)] || null);
                if (maiaWhich && ok.length) console.log(`Humanize: Maia-weighted ${cat} from ${ok.length}: `
                    + (cand ? `${cand.move} (${((probs.get(cand.move) || 0) * 100).toFixed(1)}%)` : 'none at 1%+, best move kept'));
                if (cand) category = HUMANIZE_LABEL[cat];
                else if (pool.length && guards) category = 'guard held';
            } else if (cat !== 'top' && guards && (barred || keep < 1 || simplifyHold)) {
                category = 'guard held';
            }
        }
        if (overridden) { cand = null; category = 'top engine'; }   // the book/tablebase move is played instead
        if (cand && playable(cand.move)) move = cand.move;
        else if (category !== 'guard held') category = 'top engine'; // top slice / pool empty / not playable
        if (category === 'guard held') console.log(`Humanize: a guard kept ${best} (deviation would hang material, throw a win, skip a punish or a winning trade)`);
    }

    // HOW LONG to think
    const second = lines.find(l => l !== bestLine);
    // a policy net's gap is always 0 and made every level move a long think: NaN is neither close
    // nor obvious, so its kind falls through to 'normal' (a swing can still make it long)
    const gap = !second ? Infinity : lines_share_one_eval(lines) ? NaN : bestCp - line_cp_ours(second);
    last_our_eval = bestCp;   // until on_engine_best_move knows the move played (hz_note_played)

    let kind;
    const reelOff = !(recapture || forced) && in_opening(fen);
    if (recapture || forced || firstMove) kind = 'instant';
    else if (reelOff) kind = 'quick';                      // before 'long': the start position reads as tense
    else if (gap < 35 && Math.abs(bestCp) < 150) kind = 'long';   // tense: close choices, level game
    else if (swing < -120) kind = 'long';                          // something went wrong -- "sit up"
    else if (gap > 250) kind = 'quick';                            // obvious move
    else kind = 'normal';

    const r = Math.random();
    let think = {instant: r * 150, quick: 250 + r * 500,
                 normal: 600 + r * 1400, long: 2000 + r * 4500}[kind];
    if (config.human_times) think = lognormal_ms(HUMAN_TIME_MEAN[kind]);
    // Think Like People at This Time Control, less the cursor travel that follows: a person's clock
    // time includes moving the piece.
    if (kind !== 'instant' && humanize_flag('humanize_think_tc', false)) {
        const x = humanize_tc_inputs(fen);
        const played = lines.find(l => l.move === move);
        const cls = played ? hz_drop_class(Math.max(0, win_percent(bestCp) - win_percent(line_cp_ours(played)))) : 0;
        const mark = hz_game_mark(fen);
        const prev = hz_same_game(hz_think_rhythm, mark, true) ? hz_think_rhythm.z : null;   // a new game starts fresh
        const z = x ? hz_think_z(prev, x.tc) : null;
        if (x) hz_think_rhythm = {z, ...mark};
        const h = x ? hz_think_cap(hz_think_ms(x.tc, x.phase, x.frac, x.est, reelOff ? 'normal' : kind, Math.random, cls, z), x.left) : null;
        if (h != null) {
            let travel = 0;
            try { const tm = fresh_timing(); travel = (Number(tm.move_time) || 0) + (Number(tm.move_variance) || 0) / 2; } catch (e) { /* no timing */ }
            think = Math.max(0, h - travel);
            console.log(`Humanize think: ${x.tc}, phase ${x.phase}, ${Math.round(x.frac * 100)}% clock, ${reelOff ? 'opening' : kind}, ${['good', '2-5%', 'inaccuracy', 'mistake', 'blunder'][cls]} move: ${Math.round(h)} ms`);
        }
    }
    if (kind !== 'instant') think *= complexity_k();

    // Clock pacing: Mirror Time spends their last spend x the ratio (30% less when behind), else the
    // Clock Mode budget; reflexes stay instant. `source` names who decided, for the countdown.
    if (recapture || forced) category = 'instant response';
    let source = (kind === 'instant') ? 'Reflex' : 'Humanize';
    const budget = clock_budget_ms();
    if (budget != null) {
        const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
        if (config.mirror_mode && kind !== 'instant' && opp_spend != null) {
            think = opp_spend * 1000 * mirror_ratio(); // their spend x the ratio, in ms
            if (last_clocks.theirs != null && T < last_clocks.theirs) think *= 0.7;
            think = Math.min(think, T * 1000 / 8); // never sink an eighth of the clock into one move
            source = 'Mirror Time';
        } else {
            const cap = {instant: think, quick: budget * 0.35, normal: budget, long: budget * 2.5}[kind];
            think = Math.min(think, cap);
            // Mirror Time without an opponent spend yet is still Mirror Time's move
            if (kind !== 'instant') source = config.mirror_mode ? 'Mirror Time' : 'Clock Mode';
        }
        // the same rails, spike and increment floor as hz_clock_rail's; see it
        const paid = Math.min(think, hz_inc_think_ms(last_clocks.increment, T));
        if (T < 20) think = hz_rail_cap(think, 250);
        if (T < 8) think = 0;
        think = Math.max(paid, hz_flag_guard(think, fen));
    } else {
        think = hz_clock_rail(think, fen);   // no pacing mode on: the clock still bounds the think (PLAY-1)
    }
    // Time trouble outranks every pacing mode: this think is the move's own override, and without it
    // Humanize kept up to 6.5 s at 10 s left (~17 s with Human Move Times).
    if (in_time_trouble()) think = 0;
    return {move, think: Math.round(think), source, category: config.humanize ? category : null};
}

// The "Playing in X.Xs (Mirror Time)" countdown under the score
let eta_timer = null, eta_target = 0, eta_source = '', eta_category = null;
// The pacing source and humanize category stay English internally (guards and tests compare them) and are
// translated when painted: the countdown read "Spielt in 1.2 s (Clock Mode) · second line" (audit 3.1.343).
const ETA_LABEL_KEY = {
    'top engine': 'panel.eta.cat.top', 'second line': 'panel.eta.cat.second', 'third line': 'panel.eta.cat.third',
    'fourth line': 'panel.eta.cat.fourth', inaccuracy: 'panel.human_error.inaccuracy', mistake: 'panel.human_error.mistake',
    blunder: 'panel.human_error.blunder', 'instant response': 'panel.eta.cat.instant', 'still winning': 'panel.eta.cat.still_winning',
    'guard held': 'panel.eta.cat.guard_held',
    Humanize: 'panel.humanize', 'Clock Mode': 'panel.clock_mode', 'Mirror Time': 'panel.mirror_time', Reflex: 'panel.eta.reflex',
};
function eta_label(text) {
    return ETA_LABEL_KEY[text] ? i18n(ETA_LABEL_KEY[text], text) : text;
}
// Target-anchored so it spans the whole move: started when the search begins (on_new_pos) with the
// full intended time, updated when the move is picked to add the humanize slice.
function set_move_countdown(target, source, category = null) {
    // The move lands after the cursor travels: "Playing now" showed 0.4-1.1 s early (median 0.55 s),
    // so add the average travel.
    let travel = 0;
    try { const t = fresh_timing(); travel = (Number(t.move_time) || 0) + (Number(t.move_variance) || 0) / 2; } catch (e) { /* no timing: count to the click */ }
    eta_target = target + travel; eta_source = source; eta_category = category;
    clearInterval(eta_timer);
    const tick = () => {
        const el = PANEL_ROOT.getElementById('next-move');
        if (!el) { clearInterval(eta_timer); return; }
        const left = eta_target - Date.now();
        const suffix = eta_category ? ` · ${eta_label(eta_category)}` : ''; // humanize: which move it plays next
        const source = eta_label(eta_source);
        if (left <= 50) {
            el.textContent = i18n('panel.eta.now', 'Playing now ({source}){suffix}', {source, suffix});
            clearInterval(eta_timer);
            return;
        }
        // fmt_num per tick: "1,5" where the language writes a decimal comma, and the first countdown of a
        // session can start before the language has loaded
        el.textContent = i18n('panel.eta.in', 'Playing in {secs}s ({source}){suffix}',
            {secs: fmt_num(left / 1000, 1), source, suffix});
    };
    tick();
    eta_timer = setInterval(tick, 100);
}

function clear_next_move_eta() {
    clearInterval(eta_timer);
    eta_target = 0;
    const el = PANEL_ROOT.getElementById('next-move');
    if (el) el.textContent = '';
}

// Estimated total ms of this move + who paces it, before the search; null (no countdown) when nothing
// changes the base time.
function estimated_move_total_ms(fen) {
    const pace = paced_move_target_ms(fen);
    if (pace != null) {
        if (pace.ms <= 0) return null; // low clock -> effectively instant, nothing to count down
        return {ms: pace.ms, source: config.mirror_mode ? 'Mirror Time' : 'Clock Mode'};
    }
    const hz = humanize_presearch_ms(fen);
    return (hz != null) ? {ms: hz, source: 'Humanize'} : null;
}

// The square the last move captured on, or null; the list is just squares, so replay it.
function last_capture_from(startFen, movesStr) {
    const list = String(movesStr || '').trim().split(/\s+/).filter(Boolean);
    if (!list.length) return null;
    try {
        const c = new Chess(config.variant, startFen);
        let last = null;
        for (const uci of list) {
            last = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            if (!last) return null;                 // a list we cannot replay tells us nothing
        }
        return last?.captured ? last.to : null;
    } catch (e) {
        return null;
    }
}

// WHAT THE MOVE IS: a human is not evenly slow (instant recapture, slower with the queen or a mate in
// sight, quick near the flag). Multipliers on the visible think; pure, so the tests run them.
const SITUATION = {
    recapture:  0.25,   // taking back on the square they just took on: nobody thinks about this
    forced:     0.30,   // only one legal move: there is nothing to weigh
    mateSeen:   1.35,   // a mate on the board is checked twice before it is played
    queen:      1.25,   // the piece you least want to hang
    rook:       1.10,
    minor:      1.00,
    pawn:       0.90,
    king:       0.80,   // usually forced or obvious
};
// Clock pressure (seconds left -> multiplier).
const CLOCK_STEPS = [
    {under: 10, k: 0.15},
    {under: 30, k: 0.35},
    {under: 60, k: 0.60},
    {under: 120, k: 0.85},
];

// `info` is {fen, uci, mate, legalCount, lastCapture}; anything missing does not apply.
function situational_k(info) {
    if (!info || !info.uci) return 1;
    if (info.lastCapture && info.lastCapture === info.uci.slice(2, 4)) return SITUATION.recapture;
    if (info.legalCount === 1) return SITUATION.forced;
    const pieceK = {q: SITUATION.queen, r: SITUATION.rook, n: SITUATION.minor, b: SITUATION.minor, p: SITUATION.pawn,
                    k: SITUATION.king}[(info.piece || '').toLowerCase()] ?? 1;
    return (info.mate != null && Math.abs(info.mate) > 0 ? SITUATION.mateSeen : 1) * pieceK;
}

function clock_k(secondsLeft) {
    if (secondsLeft == null || !isFinite(secondsLeft)) return 1;
    for (const step of CLOCK_STEPS) if (secondsLeft < step.under) return step.k;
    return 1;
}

// Only the think is scaled: a hand does not speed up because the position is simple.
function situational_timing(t, info) {
    const k = situational_k(info) * clock_k(info?.secondsLeft) * complexity_k();
    if (k === 1) return t;
    return {
        ...t,
        think_time: Math.max(0, Math.round(t.think_time * k)),
        think_variance: Math.max(0, Math.round(t.think_variance * k)),
    };
}

function move_situation(fen, uci) {
    const out = {uci, secondsLeft: null, mate: null, legalCount: null, piece: '', lastCapture: null};
    try {
        if (last_clocks?.mine != null) {
            out.secondsLeft = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
        }
        const line = last_eval.lines?.[0];
        if (line?.mate != null) out.mate = line.mate;
        if (fen && uci) {
            const c = new Chess(config.variant, fen);
            out.legalCount = c.moves().length;
            const from = c.get(uci.slice(0, 2));
            if (from) out.piece = from.type;
        }
        out.lastCapture = last_capture_square;
    } catch (e) { /* an unparseable position tells us nothing */ }
    return out;
}

// The square the opponent last captured on (a recapture target); null when they took nothing.
let last_capture_square = null;

// The timing values, read fresh from storage (options page and quick settings write there) so slider
// edits apply to the next move; `!= null` keeps a legitimate 0.
function fresh_timing(situation) {
    const num = (key, fallback) => {
        const v = JSON.parse(MephistoConfig.get(key));
        return (v != null) ? v : fallback;
    };
    // Situation first, then the clock cap: the cap is a ceiling a visible mate must not exceed.
    // One number each (owner call, migrated by __variance_folded): the wait is between the time and
    // twice it; the *_variance fields stay as the shape the pacing and the content script draw from.
    const think = num('think_time', config.think_time), move = num('move_time', config.move_time);
    const t = {think_time: think, think_variance: think, move_time: move, move_variance: move};
    // Human Move Times: a log-normal of the same average, handed on as a fixed number (variance 0) so
    // the shape is decided in one place.
    if (config.human_times) {
        t.think_time = lognormal_ms(t.think_time + t.think_variance / 2);
        t.think_variance = 0;
    }
    return clock_pace_timing(situational_timing(t, situation));
}

// Self-test: Scrape (a position detected), Engine (analysis for it), Native (the host answers a ping,
// the usual "nothing happens" cause), shown for SELF_TEST_MS.
const SELF_TEST_MS = 6000;
// The status line from before the first of overlapping runs, and the one restore timer; a second
// click inside 6 s used to restore the first run's result for good. The idle line and its hold are
// saved too: the restore used to zero any hold, so a notice held before the run (the Infinity
// "Reload this page" pin) or raised during it was wiped for good.
let self_test_saved = null;   // {prev, wasUnsupported, reason, hold, line, ownHold, timer}

async function run_self_test() {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    if (!self_test_saved) self_test_saved = {prev: el.innerText, wasUnsupported: el.classList.contains('unsupported'),
        reason: idle_reason_text, hold: idle_hold_until, line: '', ownHold: 0, timer: 0};
    const saved = self_test_saved;
    el.classList.remove('unsupported');
    show_detection(el, i18n('panel.selftest.running', 'Self-test: running…'));
    const scrapeOK = !!last_eval.fen;
    const engineOK = !!last_eval.lines?.[0]?.pv;
    const mark = (b) => b ? '✓' : '✗';
    const checks = [`${i18n('panel.selftest.scrape', 'Scrape')} ${mark(scrapeOK)}`, `${i18n('panel.selftest.engine', 'Engine')} ${mark(engineOK)}`];
    let nativeOK = true;
    if (NATIVE_ENGINES.includes(config.engine)) {
        const frame = await native_host_probe(native_port_name());
        nativeOK = !!frame && !native_host_outdated(frame);   // an old host is not a pass
        const native = `${i18n('panel.selftest.native', 'Native')} ${mark(nativeOK)}`;
        checks.push(nativeOK ? native : frame ? `${native} (${i18n('panel.native_host_old_short', 'host out of date: {hint}', {hint: native_update_hint()})})`
            : `${native} (${native_setup_hint()})`);
    }
    // only the feature rows that apply here
    const feats = feature_rows(health_state()).filter(r => r.ok !== null);
    for (const r of feats) checks.push(`${r.key ? i18n(r.key, r.label) : r.label} ${mark(r.ok)}`);
    const allOK = scrapeOK && engineOK && nativeOK && feats.every(r => r.ok);
    const line = i18n('panel.selftest.result', 'Self-test: {checks}', {checks: checks.join(' · ')});
    show_detection(el, line);
    el.classList.toggle('unsupported', !allOK);
    // Also on the idle line: the detection line is repainted every engine frame, so in a live game the
    // result was never visible (sampling every 120ms never caught it).
    idle_hold_until = Date.now() + SELF_TEST_MS;
    saved.ownHold = idle_hold_until;
    saved.line = line;
    set_idle_reason(line);
    clearTimeout(saved.timer);
    saved.timer = setTimeout(() => {
        self_test_saved = null;
        // a line someone wrote since (the orphan pin, a newer status) is newer than ours: leave it
        if (el.textContent === saved.line) {
            show_detection(el, saved.prev);
            el.classList.toggle('unsupported', saved.wasUnsupported);
        }
        if (idle_hold_until !== saved.ownHold) return;   // another hold was raised during the run
        const hold = saved.reason && saved.hold > Date.now() ? saved.hold : 0;
        idle_hold_until = 0;
        set_idle_reason(saved.reason);
        idle_hold_until = hold;
    }, SELF_TEST_MS);
}

// Lichess's accuracy curve (AccuracyPercent.scala), the one Game Review uses, on the win% drop for the
// side that played; the +1 is lila's uncertainty bonus (review-core.js moveAccuracy).
function accuracy_from_drop(drop) {
    return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, drop)) - 3.1669 + 1));
}

// Where each fact lives, so the check and the diagnostics cannot drift.
function health_state() {
    const fen = last_eval?.fen || null;
    const men = fen ? piece_count(fen) : null;
    return {
        site: (typeof site !== 'undefined' && site) || null,
        board: !!last_eval?.fen,
        fen,
        config: !!config,
        engine: !!engine || uses_native() || is_remote(),
        engineName: config?.engine || null,
        usesNative: uses_native(),
        nativeUp: native_alive,
        lines: effective_multipv(),
        needsLines: [...MULTIPV_FLOOR_MODES.filter(k => config?.[k]), ...(config && style_needs_lines() ? ['playstyle'] : [])],
        playerBook: config?.player_book
            ? {who: parse_player_book_user(), loaded: !!player_book, games: player_book_games,
               raw: String(config.player_book_user || '').trim(),
               valid: PLAYER_BOOK_USER_RE.test(String(config.player_book_user || '').trim())} : null,
        tablebase: tablebase_enabled()
            ? {men, max: tablebase_max_men(), inRange: men != null && men <= tablebase_max_men(),
               answered: !!(tablebase_data && fen && tablebase_data.fen === fen)} : null,
    };
}

// A feature switched on with what it needs missing looks exactly like a working panel. `ok: null` =
// does not apply here. `key` translates the label on the Self-test line; label and detail stay English.
function feature_rows(st) {
    const rows = [];
    const row = (label, ok, detail, key) => rows.push({label, ok, detail, key});
    const needs = st.needsLines || [];
    row('Engine lines', needs.length ? (st.lines >= 2) : null,
        needs.length ? `${needs.join(' + ')} read the engine's second line; it is searching ${st.lines}`
                     : 'nothing switched on needs a second line', 'panel.selftest.lines');
    const pb = st.playerBook;
    row('Player book', pb ? !!pb.loaded : null,
        !pb ? 'switched off'
            : !pb.who ? (!pb.raw ? 'no player named -- put a username in Settings'
                         : !pb.valid ? `"${pb.raw}" is not a valid username`
                         : 'cannot tell which site -- write lichess:name or chesscom:name')
            : pb.loaded ? `${pb.games} of ${pb.who.name}'s games`
            : 'the archive has not answered yet', 'panel.selftest.player_book');
    const tb = st.tablebase;
    row('Tablebase', tb ? (tb.inRange ? !!tb.answered : null) : null,
        !tb ? 'switched off'
            : !tb.inRange ? `${tb.men ?? '?'} men on the board -- solved play starts at ${tb.max ?? TABLEBASE_MAX_MEN}`
            : tb.answered ? 'this position is solved'
            : 'no answer for this position yet', 'panel.selftest.tablebase');
    return rows;
}

// HEALTH CHECK for "it did nothing": rows, not a string, so it is testable without a panel. `ok: null`
// = not applicable (a native host is no fault on a WASM engine).
function health_rows(state) {
    const st = state || {};
    const rows = [];
    const row = (label, ok, detail) => rows.push({label, ok, detail});
    row('Site recognised', !!st.site, st.site || 'this page is not one of the supported sites');
    row('Board found', !!st.board, st.board ? '' : 'the page has no board the scraper recognises');
    row('Position read', !!st.fen, st.fen ? '' : 'nothing has been scraped yet');
    row('Settings received', !!st.config, st.config ? '' : 'the page script never got its settings');
    row('Engine loaded', !!st.engine, st.engineName || 'no engine has answered yet');
    row('Native host', st.usesNative ? !!st.nativeUp : null,
        st.usesNative ? (st.nativeUp ? st.engineName : 'the host is not answering -- ' + native_setup_hint())
                      : 'not needed for this engine');
    return rows.concat(feature_rows(st));
}

// `startFen` says who made ply 0 (Black in a set-up position or puzzle with Black to move). `seen` is
// eval_seen: a move is graded only when both its plies were measured, not filled (a panel opened at
// ply 30 read 16 phantom moves at 100%). null grades every pair.
function live_stats(history, startFen = eval_history_game, seen = eval_seen) {
    const firstBlack = String(startFen || '').split(' ')[1] === 'b';
    // counts carries the full scheme (brilliant .. blunder), the Game Review's words; the four coarse
    // keys stay for older readers
    const empty = () => ({moves: 0, accuracy: null, best: 0, inaccuracy: 0, mistake: 0, blunder: 0,
                          counts: {}});
    const out = {white: empty(), black: empty(), plies: 0};
    if (!Array.isArray(history) || history.length < 2) return out;
    const classes = classify_history();
    const acc = {white: [], black: []};
    for (let i = 0; i + 1 < history.length; i++) {
        const before = history[i], after = history[i + 1];
        if (typeof before !== 'number' || typeof after !== 'number') continue;
        if (seen && (seen[i] === false || seen[i + 1] === false)) continue;
        // ply i is played BY the side to move at ply i: white on even plies, unless Black moved first
        const side = ((i % 2 === 0) !== firstBlack) ? 'white' : 'black';
    // a drop is measured in the mover's own favour
        const drop = (side === 'white' ? 1 : -1) * (before - after) * 100;
        const s = out[side];
        s.moves++;
        acc[side].push(accuracy_from_drop(drop));
        const label = win_drop_label(drop);
        if (label) s[label]++; else s.best++;
        // the classifier's verdict, when it could form one
        const klass = classes[i];
        if (klass) s.counts[klass] = (s.counts[klass] || 0) + 1;
        out.plies = i + 1;
    }
    // Rounded, but 100 only for a mean of 100: accuracy_from_drop already scores a 0.22-point drop as
    // 100, so a game with one small slip (a mean of 99.5 to 99.99) read "100%" like a flawless one.
    for (const side of ['white', 'black']) {
        const a = acc[side];
        const mean = a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
        out[side].accuracy = mean === null ? null : mean >= 100 ? 100 : Math.min(99, Math.round(mean));
    }
    // The tab's strip names and colours these counts, but a toolbar popup loads the classifier into
    // its own page only, never the tab's content world: the strip there had no class list or colours,
    // left misses unnamed and called a side whose only error was a miss "clean". So they travel along.
    const C = globalThis.MephistoClassify;   // self's: classify-core.js sets it there
    if (C) { out.notable = C.CLASS_NOTABLE; out.colors = C.CLASS_COLOR; }
    return out;
}

function win_percent(cp) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
// PLAYING WITH A NET: the set of moves within a win% drop of the best, so "am I about to throw this
// away"; quiet mode says nothing until the set is a warning. Same win% ruler as the Game Review.
// The last complete verdict per position: pv 1 of each depth lands alone, and reading then flickered
// to "forced" once per depth. A genuinely forced position never gets a fuller verdict.
let net_last_full = null;   // {fen, set}

function safety_net_set() {
    if (!config.safety_net) return null;
    // Mate lines count (`mate`, not `score`): dropping them read "forced" exactly when one move holds.
    const lines = (last_eval.lines || []).filter(l => l && l.move
        && (typeof l.score === 'number' || typeof l.mate === 'number'));
    if (!lines.length) return null;
    if (lines.length < 2) {
        // The searched width counts, not only the shown one (activeLines = the widest multipv reported):
        // mid-iteration, hold the last full verdict for this position rather than flicker.
        if (Math.max(Number(config.multiple_lines) || 1, last_eval.activeLines || 1) > 1) {
            if (net_last_full && net_last_full.fen === last_eval.fen) return net_last_full.set;
            return {forced: true, moves: [lines[0].move], total: 1};
        }
        return {needMoreLines: true, moves: [], total: 0};
    }
    const wp = (l) => win_percent(line_cp_ours(l));
    const best = Math.max(...lines.map(wp));
    const drop = Math.max(1, Math.min(50, Number(config.safety_net_drop) || 10));
    const moves = lines.filter(l => best - wp(l) <= drop).map(l => l.move);
    const set = {moves, all: lines.map(l => l.move), total: lines.length, drop, bestWp: best, needMoreLines: false};
    net_last_full = {fen: last_eval.fen, set};
    return set;
}

// Below this best-win% quiet mode stops nagging: the game is already gone. Live mode still shows it.
const SAFETY_NET_FLOOR_WP = 20;

// Quiet mode speaks when Maia says your likely move leaves the set. Until Maia answers (a beat after
// the engine) it speaks once this few moves hold; it was a 1-5 setting, fixed at its default.
const SAFETY_NET_MAX = 3;
function safety_net_showing() {
    const set = safety_net_set();
    if (!set || set.needMoreLines) return set;
    if (set.forced) return null;                     // a recapture is not a decision
    // order the set by Maia's probability, engine order for the rest
    const human = (last_eval.humanSelf && last_eval.humanSelf.fen === last_eval.fen)
        ? last_eval.humanSelf.list : null;
    if (human) {
        const rank = new Map(human.map((h, i) => [h.uci, i]));
        set.moves = set.moves.slice().sort((a, b) =>
            (rank.has(a) ? rank.get(a) : 99) - (rank.has(b) ? rank.get(b) : 99));
        set.likely = human[0]?.uci || null;
    }
    if (config.safety_net_mode === 'live') return set;
    if (set.bestWp != null && set.bestWp < SAFETY_NET_FLOOR_WP) return null;   // unsavable
    if (set.likely) {
        if (set.moves.includes(set.likely)) return null;   // your likely move already holds
        // only a likely move the engine scored outside the set; one it never reached is unknown
        if (set.all.includes(set.likely)) { set.likelyThrows = true; return set; }
    }
    const critical = SAFETY_NET_MAX;
    // a set that is everything we looked at is not a warning: the engine simply saw no danger
    return (set.moves.length <= critical && set.moves.length < set.total) ? set : null;
}

// Label from a win% drop: chess.com's 20/10/5 bands, as the Game Review uses (they must agree).
function win_drop_label(drop) {
    if (drop >= 20) return 'blunder';
    if (drop >= 10) return 'mistake';
    if (drop >= 5) return 'inaccuracy';
    return null;
}

// Opponent-mistake alert, by win% drop, only when both positions reached a trustworthy depth (a
// shallow eval invents blunders).
const OPP_ALERT_MIN_DEPTH = 14;
let last_pos_eval = null; // {fen, cpWhite, depth, sideToMove} of the position currently on the board
// the verdicts worth interrupting for
const ALERT_CLASSES = ['blunder', 'miss', 'mistake', 'inaccuracy'];
let opp_alert_armed = null; // {beforeCpWhite, oppColor} set when the opponent just moved; cleared on fire

// On a new position (before last_eval resets): if the one we analysed was the opponent's turn and
// reached depth, its eval is the "before their move" value.
function opp_alert_on_new_pos(newFen) {
    if (!config.opp_alert || !last_pos_eval) { opp_alert_armed = null; return; }
    // A re-push of the same position (chess.com does it routinely) must not disarm, or the alert never
    // fired before the first deep eval.
    if (last_pos_eval.fen === newFen) return;
    opp_alert_armed = null;
    if (!config.opp_alert || !last_pos_eval || last_pos_eval.fen === newFen) return;
    if (last_pos_eval.depth < OPP_ALERT_MIN_DEPTH) return; // shallow "before" -> don't trust it
    const our = (our_side() === 'white') ? 'w' : 'b';
    if (last_pos_eval.sideToMove !== our) { // it was the OPPONENT to move -> they just made this move
        opp_alert_armed = {beforeCpWhite: last_pos_eval.cpWhite, oppColor: last_pos_eval.sideToMove,
                           beforeFen: last_pos_eval.fen};
    }
}

// UCI -> SAN in the position it was played from; falls back to the raw UCI if chess.js can't parse.
function uci_to_san(fen, uci) {
    if (!fen || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci ?? '')) return uci || '';
    try {
        return new Chess(config.variant, fen).move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]}).san;
    } catch (e) { return uci; }
}

// On each eval of the current position: fires once it is deep enough too.
function opp_alert_maybe_fire() {
    if (!config.opp_alert || !opp_alert_armed || !last_pos_eval) return;
    if (last_pos_eval.fen !== last_eval.fen || last_pos_eval.depth < OPP_ALERT_MIN_DEPTH) return;
    const sign = (opp_alert_armed.oppColor === 'w') ? 1 : -1; // opponent-relative eval
    const drop = win_percent(sign * opp_alert_armed.beforeCpWhite) - win_percent(sign * last_pos_eval.cpWhite);
    const uci = last_eval.lastMove || ''; // the opponent's move that produced this position
    const san = uci_to_san(opp_alert_armed.beforeFen, uci);
    // The classifier's verdict when it graded this ply (the strip and report say the same, and it knows
    // Miss); else the drop label.
    const graded = classify_history().at(-1);
    // a graded ply outside ALERT_CLASSES (Best, Forced, Good...) stays silent
    const label = graded ? (ALERT_CLASSES.includes(graded) ? graded : null) : win_drop_label(drop);
    opp_alert_armed = null; // fire at most once per opponent move
    // the drop only when it is what the label came from: the classifier reads another depth
    if (label) send_to_active_tab({oppAlert: true, label, drop: graded ? null : Math.round(drop), san, uci});
}

// Manual Mode: play the current best move on the play-move hotkey (the search is `go infinite`).
// Returns whether it consumed the key: true whenever Manual Mode is on, so Space scrolls otherwise.
function manual_play() {
    if (!config.manual_mode) return false; // not our concern -> let the key through (Space scrolls)
    // our turn only (last_eval.bestmove is set only then), and a legal move of ours
    const our = (our_side() === 'white') ? 'w' : 'b';
    if (last_eval.fen?.split(' ')[1] === our) {
        // the tablebase move first, as on_engine_best_move plays it (bestmove is never set under go infinite)
        const tb = tablebase_pick(last_eval.fen);
        const best = (tb && premove_reply_playable(last_eval.fen, tb)) ? tb
            : (last_eval.bestmove || last_eval.lines?.[0]?.move);
        if (best && premove_reply_playable(last_eval.fen, best)) {
            request_automove(best, null, true); // manual:true bypasses the content-script's autoplay gate
        }
    }
    return true; // Manual Mode is on: swallow the key even if there was nothing to play this instant
}

// One move owner: switching Autoplay, Help, Manual or Hand & Brain on from the panel switches the
// others off, matching the settings page's single "Moves" select. Pure: the keys to turn off.
function move_owners_off(key, on, cfg) {
    const OWNERS = ['autoplay', 'help_mode', 'manual_mode', 'simon_says_mode'];
    return (on && OWNERS.includes(key)) ? OWNERS.filter(o => o !== key && cfg[o]) : [];
}

// Hotkeys: the content script owns the keydown listener and calls do_hotkey. Toggles flip the
// quick-settings checkbox and fire its change event, reusing all its wiring.
const HOTKEY_TOGGLES = { // action -> the quick-settings checkbox it flips
    autoplay: 'qs_autoplay', premove: 'qs_premove', help_mode: 'qs_help', humanize: 'qs_humanize',
    clock_mode: 'qs_clock', mirror_mode: 'qs_mirror', manual_mode: 'qs_manual',
    eval_bar: 'qs_evalbar', eval_history: 'qs_evalhist', live_stats: 'qs_livestats',
    tablebase: 'qs_tablebase', puzzle_mode: 'qs_puzzle',
    explorer: 'qs_explorer', book_play: 'qs_book',
};
// "Alt+a" -> "Alt+A", " " -> "Space" in the panel's language (for the little "(A)" hint on each toggle)
function hotkey_pretty(k) {
    return MephistoConfig.hotkeyPretty(k, (key, d) => i18n(key, d));
}
// One style for every shortcut hint: quick-settings rows and the title bar's two buttons. The colour
// is set per place (popup.css .qs-hk, the bar's own below), not by opacity: opacity:0.5 on the
// label colour left the hints at 2.3:1 to 3.8:1, under the 4.5:1 small text needs. No margin either:
// an inline one beats the .qs-hk margin-left:auto that puts the row hints in one column at the right edge.
const HOTKEY_HINT_CSS = 'font-size:0.82em';

// A row hint that pushes its label onto a second line is hidden: Russian "Режим подсказки (H)" wrapped
// and made its row taller than its neighbours. The label is what the row is for, and the key is still
// on the shortcut sheet. A label that wraps without the hint keeps it, the hint is not the cause.
function fit_hotkey_hint(label) {
    const hk = label.querySelector('.qs-hk');
    const text = [...label.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    if (!hk || !text || !label.getClientRects().length) return; // a closed tab: no layout to measure yet
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = () => new Set([...range.getClientRects()].map(r => Math.round(r.top))).size;
    hk.hidden = false;
    if (lines() > 1) { hk.hidden = true; if (lines() > 1) hk.hidden = false; }
}
// Rows in a closed tab or the folded More have no size when the hints are made; the observer fits
// each one when it first gets a size.
let hotkey_hint_fit_obs = null;

// Shows the bound key on each toggle label, e.g. "Autoplay (A)", from the live bindings.
function annotate_hotkey_labels() {
    const keys = MephistoConfig.hotkeys();
    // the hint span inside `host`, made on first use
    const hint_in = (host, cls) => {
        let s = host.querySelector(`.${cls}`);
        if (!s) {
            s = document.createElement('span');
            s.className = cls;
            s.style.cssText = HOTKEY_HINT_CSS;
            host.appendChild(s);
        }
        return s;
    };
    for (const action in HOTKEY_TOGGLES) {
        const input = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[action]);
        const label = input?.closest('.qs-row')?.querySelector('.qs-label');
        if (!label) continue;
        if (!keys[action]) { label.querySelector('.qs-hk')?.remove(); continue; }
        // updated, not skipped if present: a rebound key must not advertise the old one
        hint_in(label, 'qs-hk').textContent = `(${hotkey_pretty(keys[action])})`;
        fit_hotkey_hint(label);
        if (typeof ResizeObserver === 'function')
            (hotkey_hint_fit_obs ||= new ResizeObserver(es => es.forEach(e => fit_hotkey_hint(e.target)))).observe(label);
    }
    // the title bar's two buttons: the content script's markup, in the same shadow root
    for (const [action, cls] of [['compact', 'mephisto-overlay-compact'],
                                 ['minimize', 'mephisto-overlay-min']]) {
        const el = PANEL_ROOT.querySelector?.(`.${cls}`);
        if (!el) continue;
        if (!keys[action]) {
            el.querySelector('.mephisto-bar-hk')?.remove();
            if (el.dataset.baseTitle !== undefined) el.title = el.dataset.baseTitle;
            continue;
        }
        const key = hotkey_pretty(keys[action]);
        const hk = hint_in(el, 'mephisto-bar-hk');
        // fixed: the two glyphs differ in size, so 0.82em gave 10.7px and 14.8px
        hk.style.fontSize = '10.5px';
        hk.style.marginLeft = '3px';
        // dimmer than the bar's #ddd, still 5.8:1 on its #2d2d2d (the bar is dark in both themes)
        hk.style.color = '#a8a8a8';
        hk.textContent = `(${key})`;
        // from the original title each time, or rebinds grow "(V) (V) (V)"
        if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title || '';
        el.title = el.dataset.baseTitle ? `${el.dataset.baseTitle} (${key})` : key;
    }
}

// The panic key: panel, eval bar and arrows gone in one call (removeOverlay suspends the search first),
// no setting changed. In the toolbar bubble the search stops and the bubble closes.
function panic() {
    try { send_engine_uci('stop'); } catch (e) { /* the engine is not up; nothing to stop */ }
    if (self.MephistoContent?.closePanel) {
        self.MephistoContent.closePanel();
    } else {
        try { self.MephistoPanel?.suspend?.(); } catch (e) { /* not booted */ }
        window.close();
    }
    return true;
}

// The shortcut cheat sheet, read when it opens (a rebound key must not be advertised). A cleared
// binding shows "-"; macros follow the actions. Pure: bindings + macros in, [label, key] rows out.
function shortcut_sheet_rows(keys, macros, labels) {
    const rows = [];
    for (const action in labels) rows.push([labels[action], hotkey_pretty(keys[action]) || '-']);
    // an action someone added to the defaults without a label still shows, under its id
    for (const action in keys) if (!(action in labels)) rows.push([action, hotkey_pretty(keys[action]) || '-']);
    for (const m of macros) {
        if (!m.steps.length) continue;
        rows.push([`${i18n('panel.shortcuts_macro', 'Macro')}: ${m.steps.map(s => labels[s] || s).join(' > ')}`,
                   hotkey_pretty(m.key) || '-']);
    }
    return rows;
}

let shortcut_sheet_esc = null; // the Esc listener while the sheet is open; removed with it
// While the sheet covers the panel, the controls under it are inert (Tab and Space reached them
// unseen) and focus sits on the sheet; closing gives both back.
let shortcut_sheet_inert = [];
let shortcut_sheet_prev = null;

function close_shortcut_sheet() {
    PANEL_ROOT.getElementById?.('mp-shortcuts')?.remove();
    if (shortcut_sheet_esc) document.removeEventListener('keydown', shortcut_sheet_esc, true);
    shortcut_sheet_esc = null;
    for (const e of shortcut_sheet_inert) e.inert = false;
    shortcut_sheet_inert = [];
    const prev = shortcut_sheet_prev;
    shortcut_sheet_prev = null;
    if (prev?.isConnected) prev.focus?.({preventScroll: true});
}

function toggle_shortcut_sheet() {
    if (PANEL_ROOT.getElementById?.('mp-shortcuts')) { close_shortcut_sheet(); return true; }
    const host = panel_body();
    if (!host) return false;
    const keys = MephistoConfig.hotkeys();
    const el = (tag, css, text = '') => {
        const e = document.createElement(tag);
        e.style.cssText = css;
        e.textContent = text;
        return e;
    };
    // Inline, every colour a theme variable with its light value as fallback (:root matches nothing in
    // a shadow root). Fixed inside the transformed panel box pins it to that box. z 1000: over the
    // arrow layers (50/51), under the tooltips.
    const sheet = el('div', 'position:fixed;inset:0;z-index:1000;overflow:auto;box-sizing:border-box;' +
        'padding:10px 14px;background:var(--mp-bg,#fff);color:var(--mp-text,#14171a);' +
        'font:12px/18px Roboto,sans-serif;text-align:left;white-space:normal;cursor:default');
    sheet.id = 'mp-shortcuts';
    const title = el('div', 'font-weight:bold;font-size:14px;line-height:22px;margin-bottom:4px',
        i18n('panel.shortcuts_title', 'Keyboard shortcuts'));
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', title.textContent);
    sheet.tabIndex = -1;
    const grid = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:0 18px');
    // translated per action; a custom toggle is listed under the setting it flips
    const labels = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS).map(([a, l]) => [a, i18n('hk.' + a, l)]));
    MephistoConfig.hotkeyCustom().forEach((c, i) => {
        if (c.setting) labels[MephistoConfig.HOTKEY_CUSTOM[i]] = i18n('panel.shortcuts_custom', 'Toggle {name}', {name: custom_hotkey_name(c)});
    });
    for (const [label, key] of shortcut_sheet_rows(keys, MephistoConfig.hotkeyMacros(), labels)) {
        const row = el('div', 'display:flex;gap:8px;border-bottom:1px solid var(--mp-hair,#f0f1f2)');
        row.append(el('span', 'flex:1 1 auto;min-width:0', label),
                   el('span', 'flex:none;font:11px/18px ui-monospace,Menlo,monospace;color:var(--mp-dim,#4a5058)', key));
        grid.appendChild(row);
    }
    const hint = el('div', 'margin-top:6px;color:var(--mp-dim,#4a5058)',
        i18n('panel.shortcuts_hint', '{key} or Esc closes this list. Rebind keys and build macros under Settings - Hotkeys.',
            // unbound (only reachable from a macro): a click closes it too
            {key: hotkey_pretty(keys.shortcuts) || i18n('panel.shortcuts_click', 'A click')}));
    sheet.append(title, grid, hint);
    sheet.addEventListener('click', close_shortcut_sheet);
    // the panel's own focus, else the page's (the key is usually pressed on the board)
    shortcut_sheet_prev = PANEL_ROOT.activeElement || document.activeElement || null;
    shortcut_sheet_inert = [...host.children].filter(c => !c.inert);
    for (const c of shortcut_sheet_inert) c.inert = true;
    host.appendChild(sheet);
    sheet.focus?.({preventScroll: true});
    // Esc is no binding, so the sheet listens itself while open; a panel torn down under it (panic, a
    // reload) leaves the listener, which then removes only itself. Not close_shortcut_sheet(): when the
    // first key afterwards is the shortcuts key, a new sheet opens earlier in the same keypress, and that
    // call removed the new sheet and its listener while this stale one stayed for good.
    const esc = (e) => {
        if (!sheet.isConnected) {
            document.removeEventListener('keydown', esc, true);
            if (shortcut_sheet_esc === esc) shortcut_sheet_esc = null;
            return;
        }
        if (e.key !== 'Escape') return;
        e.preventDefault(); e.stopPropagation();
        close_shortcut_sheet();
    };
    shortcut_sheet_esc = esc;
    document.addEventListener('keydown', esc, true);
    return true;
}

// true if handled: only then does the content script swallow the key (Space with Manual Mode off).
function do_hotkey(action) {
    if (action === 'panic') return panic();
    if (action === 'shortcuts') return toggle_shortcut_sheet();
    if (action === 'manual_play') return manual_play();
    if (action === 'copy_fen') { copy_to_button('copyfen', last_eval.fen); return true; }
    if (action === 'copy_pgn') { copy_to_button('copypgn', current_pgn()); return true; }
    if (action === 'review_game') return review_game();
    if (action === 'copy_diagnostics') {
        // the reason line is the confirmation: there is no button to flash a tick on
        copy_diagnostics((err) => set_idle_reason(err || i18n('panel.diagnostics_copied',
            'Diagnostics copied to the clipboard.')));
        return true;
    }
    if (action === 'redetect') { PANEL_ROOT.getElementById('recheck')?.click(); return true; }
    // walk the engine's line; unbound by default, so the sites keep their arrow keys
    if (action === 'pv_back' || action === 'pv_forward') {
        return action === 'pv_back' ? pv_walk_back() : pv_walk_forward();
    }
    // false wherever the row is not showing, so the key stays the site's
    if (action === 'bot_trick') {
        if (!on_computer_play_page() || String(config.bot_tricks) !== 'true') return false;
        run_bot_trick('mate');
        return true;
    }
    // the title bar: minimize is the content script's overlay chrome, so it is asked
    if (action === 'compact') { toggle_compact(); return true; }
    if (action === 'minimize') {
        try { return !!self.MephistoContent?.toggleMinimize?.(); }
        catch (e) { return false; }   // toolbar-popup mode has no overlay to minimize
    }
    if (MephistoConfig.HOTKEY_CUSTOM.includes(action)) return custom_hotkey(MephistoConfig.HOTKEY_CUSTOM.indexOf(action));
    const box = HOTKEY_TOGGLES[action] && PANEL_ROOT.getElementById(HOTKEY_TOGGLES[action]);
    if (!box) return false;
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
    return true;
}

// Custom toggles (Settings > Hotkeys): flip the setting through its quick-settings checkbox if it has
// one, else in storage; an open panel adopts LIVE_CONFIG_KEYS and humanize_* itself, the rest reopen
// the panel. Unassigned: false, the key stays the site's.
function custom_hotkey_live(setting) {
    return LIVE_CONFIG_KEYS.includes(setting) || setting.startsWith('humanize_');
}
// A custom toggle's setting name in the panel's language now: the label stored with it is in the
// language it was picked in. A slot with no key (picked before keys were stored) shows that label.
function custom_hotkey_name(c) {
    return c.key ? i18n(c.key, c.label) : c.label;
}
function custom_hotkey(i) {
    const c = MephistoConfig.hotkeyCustom()[i];
    if (!c || !c.setting) return false;
    const box = HOTKEY_TOGGLES[c.setting] && PANEL_ROOT.getElementById(HOTKEY_TOGGLES[c.setting]);
    let on;
    if (box) {
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
        on = box.checked;
    } else {
        let cur = c.def;
        try { const v = JSON.parse(MephistoConfig.get(c.setting)); if (typeof v === 'boolean') cur = v; } catch (e) { /* unset */ }
        on = !cur;
        MephistoConfig.set(c.setting, JSON.stringify(on));
        // Hand & Brain lands here: the other move owners go off through their toggles (move_owners_off)
        for (const o of move_owners_off(c.setting, on, config)) {
            const ob = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[o] || '');
            if (ob) { ob.checked = false; ob.dispatchEvent(new Event('change')); }
            else MephistoConfig.set(o, JSON.stringify(false));
        }
    }
    const state = on ? i18n('ui.on', 'On') : i18n('ui.off', 'Off');
    if (box || custom_hotkey_live(c.setting)) {
        set_idle_reason(i18n('panel.msg.custom_hotkey', '{name}: {state}', {name: custom_hotkey_name(c), state}));
    } else {
        set_idle_reason(i18n('panel.msg.custom_hotkey_reload', '{name}: {state} - reopening the panel to apply it', {name: custom_hotkey_name(c), state}));
        // long enough to read the line and for the write to land
        setTimeout(() => { if (PANEL_BOOTED) panel_reload(); }, 600);
    }
    console.log(`Mephisto: custom hotkey ${i + 1} -> ${c.setting} ${on}`);
    return true;
}

// Puzzle Mode follows the page (lichess/training, chess.com/puzzles), switched back off on leaving
// only if we switched it on: a manual choice is never overridden. The record is STORED: the panel is
// rebuilt on every load, tab switch and worker wake, and a variable lost it, latching Puzzle Mode on.
// 'auto_puzzle_mode': we switched it on. 'puzzle_follow_done': Puzzle Mode has been on during this
// visit to the puzzle pages, so off is your doing and stays off (every poll switched it back on).
// Stored, as the toolbar popup starts fresh; one record for all tabs.
function stored_flag(key) {
    return MephistoConfig.get(key) === 'true';
}
function set_stored_flag(key, on) {
    if (stored_flag(key) === !!on) return;   // no write per poll
    MephistoConfig.set(key, on ? 'true' : 'false');
}

// `onPuzzlePage` is the content script's isPuzzlePage(): one predicate decides both directions, with no
// list of the panel's own to drift.
function sync_puzzle_mode_to_page(onPuzzlePage) {
    if (onPuzzlePage == null) return;              // site the content-script does not classify
    // One setting, possibly two panels flapping it each second: only the visible tab gets a say.
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!onPuzzlePage) set_stored_flag('puzzle_follow_done', false);   // left the puzzle pages: the next one is followed
    if (onPuzzlePage === !!config.puzzle_mode) {   // already where it should be
        // on a puzzle page the stored flag alone tells our doing from yours: leave it
        if (!onPuzzlePage) set_stored_flag('auto_puzzle_mode', false);
        else set_stored_flag('puzzle_follow_done', true);
        return;
    }
    if (!onPuzzlePage && !stored_flag('auto_puzzle_mode')) return; // you turned it on yourself -- leave it alone
    if (onPuzzlePage && stored_flag('puzzle_follow_done')) return;  // you turned it off on this puzzle page -- leave it off
    const box = PANEL_ROOT.getElementById('qs_puzzle');
    if (!box) return;
    set_stored_flag('auto_puzzle_mode', onPuzzlePage);
    if (onPuzzlePage) set_stored_flag('puzzle_follow_done', true);
    // the checkbox's change event saves, pushes and re-renders, as the hotkeys do
    box.checked = onPuzzlePage;
    box.dispatchEvent(new Event('change'));
    console.log(`Puzzle Mode ${onPuzzlePage ? 'on' : 'off'} - following the page`);
}

// FOUR-PLAYER BYPASS LANE: 14x14, four seats, FEN4; chess.js cannot represent it, so no parse,
// legality check, premove, arrows, eval bar or panel board. Entered only for a 4PC payload AND a
// four-player engine. Scrape in, engine move out, two clicks.
let board4pc = null;           // the 14x14 renderer, non-null only while it OWNS the #board host
let fourpc_last = '';          // last FEN4 we analysed, to skip re-analysing an unchanged board
let fourpc_busy = false;       // one search at a time: Tetrarch is single-threaded and ignores `stop`
// Past its movetime, a 4PC search with no answer is given up (a hung engine). 40 s: a cold Tetrarch start
// can wait 30 s for uciok before the search even begins.
const FOURPC_GRACE_MS = 40000;
let fourpc_pending = null;     // newest position that arrived while a search was in flight

function is_fourpc_engine() {
    return FOURPC_ENGINES.includes(config.engine);
}

// `4PC:<ourSeat>:<fen4>`: the seat is tagged because a FEN4 names the side to move, not us.
// The four-player engine follows the page like Puzzle Mode. `fourpc_prev_engine` is what to go back to
// and "we switched". An engine change reloads the panel, so every path returns unless something must
// change.
let fourpc_prev_engine = null;
// Set when you pick another engine on a 4PC page, or the next poll switched back; leaving lifts it.
let fourpc_follow_off = false;
let fourpc_switch_pending = false;   // a deferred switch is queued; a second poll must not queue another
// The toolbar popup is a fresh page on every open and engine change, so there both live in storage.
// The in-page panel keeps them per tab in module state (shared, a hidden tab would lift the latch).
const FOURPC_FOLLOW_STORED = !IS_CONTENT_SCRIPT;
function fourpc_follow_load() {
    if (!FOURPC_FOLLOW_STORED) return;
    let s = null;
    try { s = JSON.parse(MephistoConfig.get('fourpc_follow')); } catch (e) { /* never stored */ }
    fourpc_prev_engine = s?.prev || null;
    fourpc_follow_off = !!s?.off;
}
function fourpc_follow_save() {
    if (!FOURPC_FOLLOW_STORED) return;
    const v = JSON.stringify({prev: fourpc_prev_engine, off: fourpc_follow_off});
    if (MephistoConfig.get('fourpc_follow') !== v) MephistoConfig.set('fourpc_follow', v);   // not a write per poll
}

function sync_fourpc_engine_to_page(onFourPCPage) {
    if (onFourPCPage == null || fourpc_switch_pending) return;   // unclassified site / switch already queued
    const sel = PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return;
    fourpc_follow_load();
    const isFourPC = is_fourpc_engine();
    if (onFourPCPage) {
        if (isFourPC) return;                         // already on a four-player engine
        if (fourpc_follow_off) return;                // you chose another engine here: leave it
        if (fourpc_prev_engine) {
            // you picked something else on a 4PC page: stop managing the engine
            fourpc_prev_engine = null;
            fourpc_follow_off = true;
            fourpc_follow_save();
            return;
        }
        fourpc_prev_engine = config.engine;            // remember what to restore
        fourpc_follow_save();
        sel.value = FOURPC_ENGINES[0];
        fourpc_switch_pending = true;
        setTimeout(() => { fourpc_switch_pending = false; sel.dispatchEvent(new Event('change')); }, 0);   // saves, pushes, reloads; deferred, see below
        console.log(`Engine -> ${FOURPC_ENGINES[0]} - following the page (was ${fourpc_prev_engine})`);
        return;
    }
    // Left the 4PC pages: Tetrarch plays nothing else, so switch away whoever chose it.
    fourpc_follow_off = false;   // the next 4PC page is followed again
    if (!isFourPC) { fourpc_prev_engine = null; fourpc_follow_save(); return; }  // already on something else
    // back to what you had, unless that was a 4PC engine too
    const back = (fourpc_prev_engine && !FOURPC_ENGINES.includes(fourpc_prev_engine))
        ? fourpc_prev_engine : FOURPC_FALLBACK_ENGINE;
    fourpc_prev_engine = null;
    fourpc_follow_save();
    sel.value = back;
    // Deferred out of the caller's stack: in-page, this can run inside initPanel, and the reload there
    // left it wiring buttons into an emptied root (a TypeError).
    fourpc_switch_pending = true;
    setTimeout(() => { fourpc_switch_pending = false; sel.dispatchEvent(new Event('change')); }, 0);
    console.log(`Engine -> ${back} - restored on leaving 4-player chess`);
}

// Not request_automove, which is two-player throughout (and in Puzzle Mode ships `pv: [move]`, which
// the content script routed to the 8x8 simulator). `fourpc: true`, checked first, routes it.
function request_automove_4pc(move) {
    send_to_active_tab({automove: true, fourpc: true, move, timing: fresh_timing(),
                        deselect: null, verify: false, manual: false});
}

// One arrow spec per engine line, best first; the single best move when the host sent no lines.
function fourpc_arrow_specs(lines, best) {
    const seen = new Set();
    const specs = (lines || [])
        .map(l => l && (l.move || (l.pv && l.pv[0])))
        .filter(mv => mv && !seen.has(mv) && seen.add(mv))
        .slice(0, Math.max(1, parseInt(config.multiple_lines) || 1))   // shown, not searched
        .map((mv, i) => ({move: mv, color: line_color(i), width: i === 0 ? 0.22 : 0.14}));
    return specs.length ? specs : (best ? [{move: best, color: line_color(0), width: 0.22}] : []);
}

// The list under the board, coloured as the arrows' legend, in coordinates (no SAN for 14x14). `flip`
// normalises the score to your team, as the readout does.
function render_alt_lines_4pc(lines, flip) {
    const panel = PANEL_ROOT.getElementById('alt-lines');
    if (!panel) return;
    const shown = Math.max(1, parseInt(config.multiple_lines) || 1);   // shown, not searched
    if (shown <= 1 || !lines || lines.length < 2) {
        panel.style.display = 'none';
        panel.innerHTML = '';
        return;
    }
    panel.style.display = '';
    const rows = [];
    for (let i = 0; i < Math.min(lines.length, shown); i++) {
        const line = lines[i];
        if (!line) continue;
        const moves = line.pv?.length ? line.pv : (line.move ? [line.move] : []);
        if (!moves.length) continue;
        const evalTxt = ('mate' in line) ? `#${flip * line.mate}`
                                         : pawns_text(flip * (line.score || 0));
        const head = moves[0];
        const cont = moves.slice(1, 7).join(' ');
        rows.push(`<div class="alt-line"><span class="alt-eval" style="--line:${line_color(i)}">${evalTxt}</span> ` +
            `<span class="alt-moves">${head}</span>` +
            (cont ? ` <span class="alt-cont">${cont}</span>` : '') + `</div>`);
    }
    // the same column header as the two-player list: the compact #alt-lines height (77 px) is the
    // header plus three rows, so without it the top 14 px of a fourth row showed
    const head = rows.length ? `<div class="alt-head">${i18n('panel.col_eval', 'Eval')}</div>` : '';
    panel.innerHTML = head + rows.join('');
}

// Tetrarch's signed mate count, already flipped to your team when `yourTeam` (Teams, your seat known),
// otherwise from the side to move: the sentence names that side and counts unsigned, as mate_text does
// (it read "Checkmate in -3" whenever your team was the one being mated).
function fourpc_mate_text(mate, yourTeam, seatName) {
    if (mate === 0) return i18n('panel.msg.checkmate', 'Checkmate!');
    const n = Math.abs(mate);
    if (yourTeam) return mate > 0 ? i18n('panel.msg.fourpc_team_mates_in', 'Your team mates in {n}', {n})
        : i18n('panel.msg.fourpc_team_mated_in', 'Your team is mated in {n}', {n});
    return mate > 0 ? i18n('panel.msg.fourpc_seat_mates_in', '{seat} mates in {n}', {seat: seatName, n})
        : i18n('panel.msg.fourpc_seat_mated_in', '{seat} is mated in {n}', {seat: seatName, n});
}
// The seat as a word for the translated status lines (an English name read "Red am Zug" in German).
function fourpc_seat_name(seat) {
    return ({R: i18n('panel.fourpc_seat_red', 'Red'), B: i18n('panel.fourpc_seat_blue', 'Blue'),
             Y: i18n('panel.fourpc_seat_yellow', 'Yellow'), G: i18n('panel.fourpc_seat_green', 'Green')})[seat] || seat;
}

// The 4PC eval bar: Team Red (R+Y) against Team Blue (B+G), your team from the bottom. The normal
// update_eval_bar reads two-player state; this takes a score already normalised to your team.
const FOURPC_TEAM_COLOR = ['#c33c3c', '#3f72c4'];   // team Red (R+Y), team Blue (B+G)
function update_eval_bar_4pc(line, flip, ourSeat) {
    const wrap = PANEL_ROOT.getElementById('eval-bar');
    const fill = PANEL_ROOT.getElementById('eval-bar-white');
    if (!wrap || !fill || !line) return;
    // a bare {move, pv} with no score would set `height: NaN%` and freeze the bar
    if (!('mate' in line) && !Number.isFinite(line.score)) return;
    const ourTeam = (ourSeat === 'R' || ourSeat === 'Y') ? 0 : 1;
    let frac;                                       // OUR team's share of the bar
    if ('mate' in line) {
        frac = (flip * line.mate >= 0) ? 1 : 0;
    } else {
        const wc = 2 / (1 + Math.exp(-0.00368 * flip * line.score)) - 1;  // same lichess curve
        frac = Math.max(0.03, Math.min(0.97, 0.5 + wc / 2));
    }
    wrap.style.background = FOURPC_TEAM_COLOR[1 - ourTeam];   // the other team fills the rest
    fill.style.background = FOURPC_TEAM_COLOR[ourTeam];
    fill.style.top = 'auto';                        // your team is ALWAYS the bottom of the bar
    fill.style.bottom = '0';
    fill.style.height = `${frac * 100}%`;
}

// The 8x8 and 14x14 renderers share #board: whoever renders last owns it.
function show_4pc_board(fen4, ourSeat) {
    try {
        // the White-vs-Black turn switch is wrong with four seats
        const ts = PANEL_ROOT.getElementById('qs_turn_switch');
        if (ts) ts.style.display = 'none';
        if (!board4pc) board4pc = MephistoBoard4PC('board', {root: PANEL_ROOT});
        const mat = PANEL_ROOT.getElementById('material');
        if (mat) mat.hidden = true;
        board4pc.orientation((ourSeat || 'r').toLowerCase());   // you are always at the bottom
        board4pc.position(fen4);
    } catch (e) { /* host not built yet; the next position paints it */ }
}

function hide_4pc_board() {
    if (!board4pc) return;
    board4pc = null;
    const ts = PANEL_ROOT.getElementById('qs_turn_switch');
    if (ts) ts.style.display = '';
    request_clear_hint();          // 4PC arrows must not survive onto an 8x8 board
    try { board.position(board.position()); } catch (e) { /* 8x8 board not built yet */ }
}

function fourpc_drain() {
    const next = fourpc_pending;
    fourpc_pending = null;
    if (next) on_new_pos_4pc(next);
}

function on_new_pos_4pc(payload) {
    clear_idle_reason();

    // `<seat>:<mode>:<fen4>`: the mode sets the promotion rank and whether Tetrarch can search it
    const i = payload.indexOf(':');
    const j = payload.indexOf(':', i + 1);
    const ourSeat = payload.slice(0, i);
    const mode = payload.slice(i + 1, j);
    const fen4 = payload.slice(j + 1);
    if (!fen4) return;
    // Paint first: the dedupe avoids re-searching, not redrawing (a panel rebuild repaints the host).
    // A position arriving mid-search is held and picked up after (Tetrarch ignores `stop`).
    show_4pc_board(fen4, ourSeat);
    if (fourpc_busy) { fourpc_pending = payload; return; }
    if (fen4 === fourpc_last) return;
    fourpc_last = fen4;
    const turn = fen4[0];
    const ours = (turn === ourSeat);
    const seatName = fourpc_seat_name(turn);
    // Score perspective: in Teams Tetrarch scores from the mover's team and the seat rotates, so the
    // sign flipped each ply; normalised to your team. FFA is not zero-sum (paranoid search, root
    // seat's own terms), so it is shown unflipped.
    const team = (seat) => (seat === 'R' || seat === 'Y') ? 0 : 1;
    const yourTeam = mode !== 'ffa' && ourSeat !== '?';
    const flip = (yourTeam && team(turn) !== team(ourSeat)) ? -1 : 1;
    set_detection_status(i18n('panel.fourpc_detected', '4-player chess - {seat} to move', {seat: seatName}));
    if (!is_fourpc_engine()) {
        update_best_move(i18n('panel.fourpc_needs_engine',
            'Select the Tetrarch engine to analyse 4-player chess'));
        return;
    }
    fourpc_busy = true;
    // Mode changes the rules (promotion rank 8 in FFA, 11 in Teams), so it goes first; Setup is not sent
    // (every position is a full FEN4). MultiPV is the lines SHOWN: effective_multipv() is the two-player
    // width, and Tetrarch splits the movetime over every line. The host skips unchanged values.
    request_remote_configure({Mode: mode || 'teams', MultiPV: Math.max(1, parseInt(config.multiple_lines) || 1)}).catch(() => {});
    // the readout, from a streamed frame or the final line: the score flipped to your team
    const show_eval = (x, depth) => {
        const {mate, score} = x;
        if ('mate' in x) update_evaluation(() => fourpc_mate_text(flip * mate, yourTeam, seatName));
        else if (Number.isFinite(score) && Number.isFinite(depth)) {
            update_evaluation(() => i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}',
                {score: pawns_text(flip * score), depth}));
        }
    };
    const show_best = (move) => update_best_move(() => i18n('panel.msg.fourpc_to_play', '{seat} to play, best move is {move}',
        {seat: seatName, move}));
    toggle_calculating(true);
    // A hung Tetrarch never answered, and fourpc_busy then queued every later position for good: past its
    // time plus FOURPC_GRACE_MS the search fails like any other (busy and the dedupe released, asked again).
    const fourpcTime = Math.max(200, config.compute_time || 1000);
    native_send('analyse', {fen4, time: fourpcTime}, (info) => {
        if (!info || fen4 !== fourpc_last) return;
        const npsEl = PANEL_ROOT.getElementById('nps');
        if (npsEl && Number.isFinite(info.nps) && info.nps > 0) npsEl.textContent = format_nps(info.nps);
        show_eval(info, info.depth);
        if (info.move) show_best(info.move);
    }, fourpcTime + FOURPC_GRACE_MS)
        .then((res) => {
            fourpc_busy = false;
            fourpc_drain();
            if (fen4 !== fourpc_last) return;          // the board moved on while we searched
            const best = res && res.bestmove;
            // `0000`: UCI's null move (game over), not a move to play
            if (!best || best === '(none)' || best === '0000') {
                update_best_move(i18n('panel.no_move', 'No move'));
                return;
            }
            const line = res.lines && res.lines[0];
            toggle_calculating(false);
            show_best(best);
            if (line) show_eval(line, line.depth ?? 0);
            // not gated on config.eval_bar (the page overlay's toggle), as in the normal path. In FFA the
            // score is the mover's own, so only our turn's search is our share: an opponent's +3.00 had
            // filled the bar in our colour on three plies of four.
            if (line && (mode !== 'ffa' || ours)) update_eval_bar_4pc(line, flip, ourSeat);
            // Arrows deduped on the move (lines can transpose), built once for the page board, the
            // panel board and the list.
            const arrows = fourpc_arrow_specs(res.lines, best);
            try { board4pc?.highlight(arrows); } catch (e) { /* board swapped away mid-search */ }
            render_alt_lines_4pc(res.lines, flip);
            if (config.help_mode) request_draw_hint(arrows);
            else request_clear_hint();
            if (ours && config.autoplay && !config.help_mode && !config.manual_mode) request_automove_4pc(best);
            else if (config.autoplay) {
                // Name the silent gate that skipped the move (ourSeat '?' = the seat was not read).
                request_console_log(`4PC autoplay skipped: yourSeat=${ourSeat} turnSeat=${turn} ` +
                    `yourTurn=${ours} helpMode=${!!config.help_mode} manualMode=${!!config.manual_mode}`);
            }
        })
        .catch((e) => {
            fourpc_busy = false;
            toggle_calculating(false);
            // Release the dedupe for the failed position, or on our turn it was never searched again;
            // the fen poll (>= 1 s) bounds the retry. Only if no newer position claimed it.
            if (fourpc_last === fen4) fourpc_last = '';
            fourpc_drain();
            // Tetrarch has nothing bundled behind it: "not found" means not installed, so say what
            // to do; anything else carries the host's own reason.
            update_best_move(native_host_missing(e)
                ? err_line('MPH-E07')
                : err_line('MPH-E05', {detail: native_error_detail(e)}));
            console.warn('Mephisto: 4PC analyse failed', e);
        });
}

// Does the failure mean the native host is not installed (or crashed: both answers are "run the installer")?
function native_host_missing(e) {
    return /not found|unavailable|port closed|no such file/i.test(String(e?.message || e || ''));
}

// A host error capped at 120 characters, keeping the end too: Tetrarch's reason is its last stderr line.
function native_error_detail(e) {
    // an MPH-E05 the panel raised itself already carries its (translated) detail: framing its message
    // again would print "Engine error - MPH-E05: Engine error - ..."
    if (e?.code === 'MPH-E05' && e.vars?.detail) return String(e.vars.detail);
    const why = String(e?.message || e || '').replace(/^Native engine: /, '');
    return why.length <= 120 ? why : `${why.slice(0, 54)} ... ${why.slice(-61)}`;
}

// PUZZLE MODE: never move twice into the same position. Until the scripted reply lands the board
// shows the position we moved from, and a second move there is a wrong answer. Only a board change
// proves the opponent moved; no time window. Two flags:
//   paused  -- this call already waited out the pre-move pause
//   checked -- this call already passed the guard; the delayed continuation must not re-run it
// `retry` is the one legitimate repeat (watch_puzzle_move: the first click may have missed).
let puzzle_last_sent = {key: null, at: 0};

function request_automove(move, think = null, manual = false, opts = {}) {
    // A held position (pasted FEN, panel-board move, walked line) is not the game, and the content
    // script would click its move onto the live board. Every move goes through here.
    if (setup_fen) {
        console.log('Mephisto: not sending', move, '-- the panel is on a held position, not the game');
        return;
    }
    request_automove.asks = (request_automove.asks || 0) + 1;   // decide_move: a move may already have gone out
    if (config.puzzle_mode && !manual) {
        if (!opts.checked) {
            const key = puzzle_key(last_eval.fen || '');
            if (key && key === puzzle_last_sent.key && !opts.retry) {
                console.log('Puzzle: already moved from this position -- waiting for the reply');
                return;
            }
            puzzle_last_sent = {key, at: Date.now()};
        }
        if (!opts.paused) {
            clearTimeout(puzzle_move_timer);
            const asked = puzzle_key(last_eval.fen || '');
            puzzle_move_timer = setTimeout(() => {
                puzzle_move_timer = null;   // fired: suspend must not take it for a pending move
                // the push key is read at fire time: a board that moved on would send the old answer under the new key
                if (puzzle_key(last_eval.fen || '') !== asked) {
                    console.log('Puzzle: the board moved on during the pause -- not sending', move);
                    // nothing was sent from `asked`: a record left behind made a board that came back
                    // there hit "already moved" and wait for a reply that never comes
                    if (puzzle_last_sent.key === asked) puzzle_last_sent = {key: null, at: 0};
                    return;
                }
                if (!puzzle_send_still_wanted()) {
                    if (puzzle_last_sent.key === asked) puzzle_last_sent = {key: null, at: 0};
                    return;
                }
                request_automove(move, think, manual, {...opts, paused: true, checked: true});
            }, puzzle_move_delay_ms());
            return;
        }
    }
    bgTrace('request_automove', {move, think, puzzle: config.puzzle_mode});
    // A real on-turn move is verified; a blind premove (opponent's turn) must not be. Decided from the
    // position's side to move, not the content script's fragile DOM highlights.
    const our = (our_side() === 'white') ? 'w' : 'b';
    const verify = (last_eval.fen?.split(' ')[1] === our);
    const deselect = safe_deselect_square(last_eval.fen, move);
    const timing = fresh_timing(move_situation(last_eval.fen, move));
    // Session stats count on-turn moves here, the one funnel, with the time really taken: the search
    // since our turn began plus the delay to come (a blind premove's think is no wait anybody had).
    const delay = (think != null) ? think : timing.think_time;
    const searched = our_turn_at ? Math.max(0, Date.now() - our_turn_at) : 0;
    // once per position: a re-send is not another move
    if (verify && session_counted_fen !== last_eval.fen) {
        session_counted_fen = last_eval.fen;
        session_note_move(Number.isFinite(delay) ? searched + delay : (searched || delay));
    }
    const message = (config.puzzle_mode)
        // Puzzle Mode: one searched move, as a one-element `pv` (the content script's puzzle shape).
        // `forPush` is the scrape it was computed from; the content script refuses a changed board.
        ? {automove: true, pv: [move], deselect, verify, timing, manual, forPush: analysed_push_key}
        : {automove: true, move, deselect, verify, think, timing, manual, forPush: analysed_push_key};
    send_to_active_tab(message);
}

// Two forced blind premoves in one message: the content script's `moving` guard drops a second automove
// that arrives while the first is still clicking.
function request_double_premove(moves) {
    send_to_active_tab({automove: true, premoves: moves, deselect: null, verify: false,
        timing: fresh_timing(), manual: false});
}

function request_console_log(message) {
    send_to_active_tab({consoleMessage: message});
}

function request_draw_hint(arrows, region) {
    send_to_active_tab({drawHint: true, arrows, region: region || null});
}

function request_clear_hint() {
    send_to_active_tab({clearHint: true});
}

// One white-share value per ply, indexed so re-analysis overwrites its own slot.
let eval_history = [];
let eval_history_game = null; // the startFen this history belongs to; a new game resets it
let eval_history_side = null; // the side we played while it was recorded, for the session fold

// Game phases, ported from scalachess Divider.scala so the dividers land where lichess puts them:
//   midgame = first position where  majorsAndMinors <= 10  OR  backrankSparse  OR  mixedness > 150
//   endgame = first position where  majorsAndMinors <= 6   (only once a midgame exists)
//   the midgame marker is dropped if it does not precede the endgame one
// `mixedness` sums over the 49 overlapping 2x2 regions (bitboard 0x0303 is 2x2, not 3x3).
const PHASE_MIXEDNESS_THRESHOLD = 150;
const PHASE_MIDGAME_PIECES = 10;
const PHASE_ENDGAME_PIECES = 6;

// score(y, white, black) verbatim from Divider.scala. y is the region's rank index, 1..7.
function phase_region_score(y, white, black) {
    switch (white) {
        case 0: switch (black) {
            case 1: return 1 + y;
            case 2: return y < 6 ? 2 + (6 - y) : 0;
            case 3: return y < 7 ? 3 + (7 - y) : 0;
            case 4: return y < 7 ? 3 + (7 - y) : 0;
            default: return 0;
        }
        case 1: switch (black) {
            case 0: return 1 + (8 - y);
            case 1: return 5 + Math.abs(4 - y);
            case 2: return 4 + (7 - y);
            case 3: return 5 + (7 - y);
            default: return 0;
        }
        case 2: switch (black) {
            case 0: return y > 2 ? 2 + (y - 2) : 0;
            case 1: return 4 + (y - 1);
            case 2: return 7;
            default: return 0;
        }
        case 3: switch (black) {
            case 0: return y > 1 ? 3 + (y - 1) : 0;
            case 1: return 5 + (y - 1);
            default: return 0;
        }
        case 4: return black === 0 ? (y > 1 ? 3 + (y - 1) : 0) : 0;
        default: return 0;
    }
}

const SQ_FILES = 'abcdefgh';

// one snapshot's three inputs, read off a chess.js position
function phase_metrics(c) {
    let majorsMinors = 0, whiteFirstRank = 0, blackLastRank = 0;
    const grid = []; // [file][rank] -> 'w' | 'b' | null, so the region scan is cheap
    for (let f = 0; f < 8; f++) {
        grid[f] = [];
        for (let r = 0; r < 8; r++) {
            const p = c.get(SQ_FILES[f] + (r + 1));
            grid[f][r] = p ? p.color : null;
            if (!p) continue;
            if (p.type !== 'k' && p.type !== 'p') majorsMinors++;
            if (r === 0 && p.color === 'w') whiteFirstRank++;
            if (r === 7 && p.color === 'b') blackLastRank++;
        }
    }
    let mixedness = 0;
    for (let ry = 0; ry <= 6; ry++) {
        for (let rx = 0; rx <= 6; rx++) {
            let w = 0, b = 0;
            for (let dx = 0; dx < 2; dx++) {
                for (let dy = 0; dy < 2; dy++) {
                    const col = grid[rx + dx][ry + dy];
                    if (col === 'w') w++; else if (col === 'b') b++;
                }
            }
            mixedness += phase_region_score(ry + 1, w, b);
        }
    }
    return {majorsMinors, backrankSparse: whiteFirstRank < 4 || blackLastRank < 4, mixedness};
}

let phase_cache = {key: null, value: {mid: null, end: null}};

// {mid, end} as ply indices into the eval history, either possibly null.
function game_phases(startFen, movesStr) {
    const key = `${startFen}|${movesStr}`;
    if (phase_cache.key === key) return phase_cache.value;
    const out = {mid: null, end: null};
    try {
        const c = new Chess(config.variant, startFen || undefined);
        const moves = (movesStr || '').trim().split(/\s+/).filter(Boolean);
        for (let i = 0; i <= moves.length; i++) {
            const m = moves[i - 1];   // none before the first position
            if (m) c.move({from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]});
            const {majorsMinors, backrankSparse, mixedness} = phase_metrics(c);
            if (out.mid === null
                && (majorsMinors <= PHASE_MIDGAME_PIECES || backrankSparse
                    || mixedness > PHASE_MIXEDNESS_THRESHOLD)) {
                out.mid = i;
            }
            if (out.mid !== null && out.end === null && majorsMinors <= PHASE_ENDGAME_PIECES) out.end = i;
        }
        if (out.mid !== null && out.end !== null && !(out.mid < out.end)) out.mid = null;
    } catch (e) {
        return {mid: null, end: null}; // variant fen chess.js can't replay
    }
    phase_cache = {key, value: out};
    return out;
}

function record_eval_history(frac) {
    // Recorded for every reader: the graph, Live Stats, session accuracy, the classifier's features and
    // the target accuracy all read this array; gating it on one toggle left the others broken.
    if ((!config.eval_history && !config.session_stats && !classifier_wanted()
         && !(config.humanize && humanize_target()))
        || typeof frac !== 'number') return;
    // premove_tracker holds the current startFen + move list (on_new_pos always sets it)
    const startFen = premove_tracker.startFen || '';
    if (eval_history_game !== startFen) { eval_history_game = startFen; eval_history = []; eval_seen = []; ply_facts = []; }
    const moves = premove_tracker.moves || '';
    const ply = moves ? moves.trim().split(/\s+/).filter(Boolean).length : 0;
    if (ply > 512) return;
    // Gaps are filled with a copy so the graph stays a curve; eval_seen marks real measurements, as
    // grading against a filler charged a queen win as a blunder.
    while (eval_history.length < ply) {
        eval_seen[eval_history.length] = false;
        eval_history.push(eval_history[eval_history.length - 1] ?? 0.5);
    }
    eval_history[ply] = frac;
    eval_seen[ply] = true;
    eval_history_side = our_side();
    if (eval_history.length > ply + 1) eval_history.length = ply + 1; // a takeback truncates
    if (eval_seen.length > ply + 1) eval_seen.length = ply + 1;
    // what the engine saw here, which makes the move leaving this position classifiable
    if (last_eval.fen && Array.isArray(last_eval.lines)) {
        const lines = last_eval.lines
            .filter(l => l && l.move && (typeof l.score === 'number' || typeof l.mate === 'number'))
            .map(l => ({move: l.move,
                        score: typeof l.score === 'number' ? l.score : (l.mate > 0 ? 100000 : -100000),
                        mate: typeof l.mate === 'number' ? l.mate : undefined}));
        // Keep the fullest snapshot: pv 1 lands alone each depth, and one line looks forced (a whole
        // game graded "Forced").
        const prev = ply_facts[ply];
        const fresh = !prev || prev.fen !== last_eval.fen;
        const fuller = fresh || lines.length >= prev.lines.length;
        const depth = Number(last_eval.lines?.[0]?.depth) || 0;
        // The first frame past the floor, kept: both positions of a pair get a reading at the same
        // shallow depth, so the engine changing its mind later is not charged to the mover.
        const ref = (!fresh && prev.ref) ? prev.ref
                  : (depth >= CLASSIFY_MIN_DEPTH ? {frac, depth} : null);
        // the tablebase verdict, which makes a proved conversion gradeable
        const tb = (tablebase_data && tablebase_data.fen === last_eval.fen) ? tablebase_data.category : null;
        if (lines.length && fuller) ply_facts[ply] = {fen: last_eval.fen, turn, lines, depth, ref, tb};
    }
    if (ply_facts.length > ply + 1) ply_facts.length = ply + 1;
}

// Every move graded by classify-core.js, the Game Review's classifier, from eval_history, ply_facts and
// a board replay (forced? material given up?). Book is always false: the opening table is not loaded.
let eval_seen = [];      // per ply: was this position actually evaluated, or is it filler?
let ply_facts = [];      // per ply: the position and the engine's lines AS PLAYED FROM
let last_logged_class = [];   // so the trace prints a verdict once, not once per frame
// 10 plies is the floor for a grade (the opponent alert waits for 14); 4 plies of slack lets a live game
// grade while refusing pairs where the engine changed its mind.
const CLASSIFY_MIN_DEPTH = 10, CLASSIFY_DEPTH_SLACK = 4;
let move_classes = [];   // per ply: the class of the move played there
let move_class_key = '';

// The classifier (about 11KB) is injected by the worker the first time something needs it.
let classifier_asked = false;
function classifier_wanted() {
    return !!(config.live_stats || config.live_classify || config.class_on_board || config.opp_alert
              || config.refute || config.game_log);
}
function ensure_classifier() {
    if (self.MephistoClassify || classifier_asked || !classifier_wanted()) return;
    classifier_asked = true;
    try {
        chrome.runtime.sendMessage({needClassifier: true}, (res) => {
            if (!res || !res.ok) classifier_asked = false;   // worker asleep or refused: retry later
        });
    } catch (e) { classifier_asked = false; }
}

// The tablebase verdicts as a scale. A child position is scored for the side to move there (the
// opponent), so it is negated to read it from the mover's side.
const TB_RESULT_VALUE = {win: 2, 'cursed-win': 1, draw: 0, 'blessed-loss': -1, loss: -2};
// Verdicts a proved result may overrule (`miss` too: classify() returns it first for a winning
// position, which a tablebase win nearly always is).
const TB_OVERRIDABLE = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

function tb_held_the_result(before, after) {
    if (!(before in TB_RESULT_VALUE) || !(after in TB_RESULT_VALUE)) return false;
    return -TB_RESULT_VALUE[after] >= TB_RESULT_VALUE[before];
}

function classify_history() {
    const C = self.MephistoClassify;
    if (!C) { ensure_classifier(); return []; }
    const startFen = premove_tracker.startFen || '';
    const moves = (premove_tracker.moves || '').trim().split(/\s+/).filter(Boolean);
    // The key counts what arrives on later frames and changes a grade: references, tablebase
    // verdicts (a probe takes up to 4 s) and mate flags.
    const key = `${startFen}|${moves.join(' ')}|${eval_history.length}|${ply_facts.length}`
        + `|${eval_seen.filter(Boolean).length}|${ply_facts.filter(f => f && f.ref).length}`
        + `|${ply_facts.map(f => (f?.tb || '') + (typeof f?.lines?.[0]?.mate === 'number' ? '#' : '')).join(',')}`;
    if (key === move_class_key) return move_classes;
    move_class_key = key;
    move_classes = [];
    try {
        const board = new Chess(config.variant || 'chess', startFen || undefined);
        // A ply's facts count only for the position they were taken in (placement + side to move):
        // a previous game's readings graded 1.d4 from 1.e4's numbers.
        const fens = [board.fen()];
        { const b = new Chess(config.variant || 'chess', startFen || undefined);
          for (const u of moves) { if (!b.move({from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4]})) break; fens.push(b.fen()); } }
        const factsAt = (ply) => {
            const f = ply_facts[ply];
            return f && fens[ply] && String(f.fen).split(' ', 2).join(' ') === fens[ply].split(' ', 2).join(' ') ? f : null;
        };
        let prev = null;   // the previous ply's chess.js move, for the recapture test Great needs
        for (let i = 0; i < moves.length; i++) {
            const uci = moves[i];
            const fen = board.fen();
            const white = board.turn() === 'w';   // not i % 2: a set-up position can start with Black
            // win% is stored white-relative; inputs are from the mover's side. The reference reading
            // where there is one, else the latest.
            const wpAt = (ply) => {
                const r = factsAt(ply)?.ref;
                const f = r ? r.frac : eval_history[ply];
                if (typeof f !== 'number' || (!r && eval_seen[ply] === false)) return null;
                return (white ? f : 1 - f) * 100;
            };
            const winBefore = wpAt(i), winAfter = wpAt(i + 1);
            // Two evals are comparable only at comparable depth, or the mover is charged for the
            // engine changing its mind (its own top move came back a blunder, 70.5 -> 29.5).
            // Ungraded beats wrongly graded. Reference depths first, else the final depths.
            const dBefore = factsAt(i)?.ref?.depth || factsAt(i)?.depth || 0;
            const dAfter = factsAt(i + 1)?.ref?.depth || factsAt(i + 1)?.depth || 0;
            // A forced mate is the same fact at any depth (a mate in one reaches depth 245 at once, and
            // 2.g4?? next to Qh4# went ungraded).
            const mateAt = (ply) => typeof factsAt(ply)?.lines?.[0]?.mate === 'number';
            const comparable = dBefore >= CLASSIFY_MIN_DEPTH && dAfter >= CLASSIFY_MIN_DEPTH
                && (Math.abs(dBefore - dAfter) <= CLASSIFY_DEPTH_SLACK || mateAt(i) || mateAt(i + 1));
            const facts = ply_facts[i];
            let rank = null, secondWin = null;
            if (facts && facts.fen === fen) {
                const sign = white ? 1 : -1;
                const at = facts.lines.findIndex(l => l.move === uci);
                rank = at >= 0 ? at + 1 : null;
                secondWin = facts.lines.length > 1 ? C.winPercent(facts.lines[1].score * sign) : null;
            }
            // Forced is a fact about the board: the panel's line array often holds one line
            // mid-iteration (a whole game graded Forced).
            const onlyMove = board.moves().length === 1;
            // the sacrifice replay is expensive: only where it could matter
            const sacrifice = (winBefore != null && winAfter != null && !onlyMove
                               && winAfter >= 50 && winBefore < 90 && Math.max(0, winBefore - winAfter) < 2)
                ? C.sacrificesMaterial(Chess, config.variant || 'chess', fen, uci) : false;
            move_classes[i] = (winBefore == null || winAfter == null || !comparable) ? null
                : C.classify({winBefore, winAfter, rank, onlyMove, isBook: false, secondWin, sacrifice,
                              isRecapture: !!(prev && prev.captured && prev.to === uci.slice(2, 4) && board.get(uci.slice(2, 4))),
                              // Tricky (classify-core.js, TRICKY): no human model here, so threats alone
                              threats: () => {
                                  const best = facts && facts.fen === fen ? facts.lines[0]?.move : null;
                                  return best ? {played: C.threatsOf(Chess, config.variant || 'chess', fen, uci),
                                                 best: C.threatsOf(Chess, config.variant || 'chess', fen, best)} : null;
                              }});
            // A move that holds the tablebase result is no mistake however the engine's number moved
            // (Rxg5+, the tablebase's first choice, graded a blunder). It only removes a negative
            // verdict.
            if (move_classes[i] && tb_held_the_result(factsAt(i)?.tb, factsAt(i + 1)?.tb)
                && TB_OVERRIDABLE.has(move_classes[i])) {
                // the FEN's own move number: list parity is wrong from a Black or mid-game start
                console.log(`Classify: ${fen.split(' ')[5]}${white ? '.' : '...'} ${uci} was `
                    + `${move_classes[i]} by the engine's number, but the tablebase says the result `
                    + `held (${ply_facts[i].tb} -> ${ply_facts[i + 1].tb}) -- grading it best`);
                move_classes[i] = 'best';
            }
            // one line per verdict, with the numbers behind it
            if (move_classes[i] && move_classes[i] !== last_logged_class[i]) {
                last_logged_class[i] = move_classes[i];
                console.log(`Classify: ${fen.split(' ')[5]}${white ? '.' : '...'} ${uci} = `
                    + `${move_classes[i]} (win% ${winBefore.toFixed(1)} -> ${winAfter.toFixed(1)}`
                    + `${rank ? `, rank ${rank}` : ''}${onlyMove ? ', forced' : ''}${sacrifice ? ', sacrifice' : ''})`);
            }
            const mv = board.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            if (!mv) break;   // the move list and the start position disagree: grade no further
            prev = mv;
        }
    } catch (e) {
        // a variant chess.js cannot replay: no classes this game
    }
    return move_classes;
}

// The panel's look and place live in the page, per site; a direct call in the shared isolated world.
function read_panel_style() {
    if (!IS_CONTENT_SCRIPT) return null;
    try { return self.MephistoContent?.handle({panelStyleRead: true}) || null; } catch (e) { return null; }
}
function send_panel_style(style) {
    send_to_active_tab({panelStyle: style});
}
// The number follows the drag ('input') like every other value slider; the panel itself fades on
// release ('change'), so one per-site save per gesture.
function wire_opacity_slider(op, label, opacity) {
    op.value = String(opacity ?? 100);
    const show = () => { if (label) label.textContent = op.value; };
    show();
    op.addEventListener('input', show);
    op.addEventListener('change', () => send_panel_style({opacity: parseInt(op.value) || 100}));
}
// A title-bar drag undocks the panel on its own; the select must follow.
function sync_panel_style_rows() {
    const style = read_panel_style();
    const dk = PANEL_ROOT.getElementById?.('qs_dock');
    if (style && dk) dk.value = style.dock || 'free';
}

function request_draw_eval_bar(data) {
    send_to_active_tab({drawEvalBar: true, ...data});
}

function request_clear_eval_bar() {
    send_to_active_tab({clearEvalBar: true});
}

// Driven by the parsed FEN's turn, the side the engine analyses, not the raw scrape.
function update_turn_badge(fen) {
    const t = (typeof fen === 'string') ? fen.split(' ')[1] : null;
    if (t === 'w' || t === 'b') set_turn_switch(t);
}

function set_turn_switch(turn) {
    const el = PANEL_ROOT.getElementById('qs_turn_switch');
    if (!el) return;
    const black = turn === 'b';
    el.classList.toggle('black', black);
    const thumb = el.querySelector('.turn-thumb');
    if (thumb) thumb.innerHTML = black ? '&#9818;' : '&#9812;'; // ♚ / ♔
    const side = PANEL_ROOT.getElementById('qs_turn_side');
    if (side) side.textContent = black ? i18n('panel.black_to_move', 'Black to move')
                                       : i18n('panel.white_to_move', 'White to move');
}
// Translated here, not by data-i18n: a language pass rewrote it to "White to move" with Black to move,
// and users flipped the analysis to the wrong side. The thumb's class holds the side shown.
function repaint_turn_switch() {
    const el = PANEL_ROOT.getElementById('qs_turn_switch');
    if (el) set_turn_switch(el.classList.contains('black') ? 'b' : 'w');
}

// ask the content script for the page's variant; cb(variant | null, href, stated)
function request_detect_variant(cb) {
    if (IS_CONTENT_SCRIPT) { // same realm -> ask content-script.js straight out
        try {
            const r = self.MephistoContent?.detectVariant();
            return cb(r?.variant || null, r?.href || null, !!r?.stated);
        } catch (e) { return cb(null, null); }
    }
    const ask = tabId => chrome.tabs.sendMessage(tabId, {detectVariant: true}, resp => {
        if (chrome.runtime.lastError) return cb(null, null);
        cb(resp?.variant || null, resp?.href || null, !!resp?.stated);
    });
    if (MY_TAB_ID) return ask(MY_TAB_ID);
    // no tab to ask still answers, or the Detect button stays disabled until the popup is reopened
    chrome.tabs.query({active: true, currentWindow: true}, tabs => (tabs?.[0]?.id ? ask(tabs[0].id) : cb(null, null)));
}

// Detect: a match applies the variant (+ Fairy) and reloads. No match says so in the status line: the
// 28px button's '?' alone told nothing. Held like the other one-off notices, or the next engine frame
// clears it at once.
function detect_variant_clicked(btn) {
    btn.disabled = true;
    request_detect_variant(v => {
        btn.disabled = false;
        if (v) return apply_detected_variant(v);
        btn.textContent = '?';
        setTimeout(() => { btn.textContent = '↻'; }, 1200);
        set_idle_reason(i18n('panel.msg.variant_not_detected', 'No variant found on this page - pick it from the list'));
        idle_hold_until = Date.now() + 10000;
    });
}

// Chess960 is not Fairy-only: mainline Stockfish plays it via UCI_Chess960.
function needs_fairy_engine(v) {
    return v && v !== 'chess' && v !== 'fischerandom';
}

function native_host_available(portName) {
    return native_host_probe(portName).then(Boolean);
}
// The installer copies each host out of the extension, so an update never updates a host. Every host
// reports `protocol` in its ping; below this (or none) it is out of date. Bump with HOST_PROTOCOL in
// every native-host/*-host.py (the suite pins that they agree). 2: a protocol-1 Tetrarch host desyncs.
const NATIVE_HOST_PROTOCOL = 2;
const native_host_outdated = (frame) => !(Number(frame && frame.protocol) >= NATIVE_HOST_PROTOCOL);
// The setup step for this OS (Windows has no script for the engine hosts). Never throws.
function native_setup_hint() {
    try { return MephistoI18n.nativeSetup(); } catch (e) { return 'run the native-host installer once (see the README)'; }
}
function native_update_hint() {
    try { return MephistoI18n.nativeUpdate(); } catch (e) { return 're-run the native-host installer'; }
}
// The ping's answer frame, or false when no host answered.
function native_host_probe(portName) {
    return new Promise(resolve => {
        let done = false, port;
        const finish = (ok) => { if (done) return; done = true; try { port.disconnect(); } catch (e) { /* */ } resolve(ok); };
        try { port = chrome.runtime.connect({name: portName}); } catch (e) { return resolve(false); }
        port.onMessage.addListener(frame => finish(!frame.fatal && frame)); // a non-fatal frame = the host answered
        port.onDisconnect.addListener(() => finish(false));
        try { port.postMessage({id: -1, cmd: 'ping'}); } catch (e) { return finish(false); }
        setTimeout(() => finish(false), 1000);
    });
}

// The native Fairy when its host answers, else the bundled WASM Fairy.
async function preferred_fairy_engine() {
    return (await native_host_available('fairy-native')) ? 'fairy-native' : 'fairy-stockfish-14-nnue';
}

// Set a detected variant AND switch to Fairy when it needs one, or it was analysed as standard chess.
async function apply_detected_variant(v) {
    MephistoConfig.set('variant', JSON.stringify(v));
    if (needs_fairy_engine(v) && !FAIRY_ENGINES.includes(config.engine)) {
        // remember the engine, so the next standard game gets it back
        MephistoConfig.set('variant_prev_engine', JSON.stringify(config.engine));
        MephistoConfig.set('engine', JSON.stringify(await preferred_fairy_engine()));
    } else if (!needs_fairy_engine(v) && FAIRY_ENGINES.includes(config.engine)) {
        let prev = null;
        try { prev = JSON.parse(MephistoConfig.get('variant_prev_engine')); } catch (e) { /* never set */ }
        if (prev) {
            MephistoConfig.set('engine', JSON.stringify(prev));
            MephistoConfig.set('variant_prev_engine', JSON.stringify(''));
        }
    }
    // Only an open panel is rebuilt: in-page the reload opens a closed panel (Panic brought it back).
    if (PANEL_BOOTED) panel_reload();
}

// Auto-applies the detected variant on a variant game page, once per URL, so a manual change sticks
// and there is no reload loop.
function maybe_autodetect_variant() {
    request_detect_variant((v, href, stated) => {
        if (!v || !href) return;
        // only where the page states its variant (chess.com /variants/ URLs, a lichess game header)
        if (!stated && !/\/variants\//.test(href)) return;
        if (config.variant === v && (!needs_fairy_engine(v) || FAIRY_ENGINES.includes(config.engine))) return;
        // In-page the guard is a Set (the isolated world shares the page's sessionStorage); the toolbar
        // popup reloads itself, so it uses its own sessionStorage.
        if (IS_CONTENT_SCRIPT) {
            if (autodetected_urls.has(href)) return;
            autodetected_urls.add(href);
        } else {
            const key = 'mephisto.autodetected:' + href;
            try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (e) { /* */ }
        }
        console.log('Mephisto: auto-detected variant', v, '-> applying (was', config.variant + '/' + config.engine + ')');
        // After start-up (rebuilding inside the async init tore the board out); a fixed 500 ms, as init
        // has no "done" signal. No search on the old rules meanwhile (an illegal check in Racing Kings).
        variant_switch_pending = true;
        abandon_search();
        // A switch that throws (no engine to pick) reloaded nothing, and the flag then held every search
        // for good: it is dropped and the position searched on the rules in force.
        setTimeout(() => apply_detected_variant(v).catch((e) => {
            console.warn('Mephisto: the variant switch failed:', e);
            variant_switch_pending = false;
            if (PANEL_BOOTED) search_same_position();
        }), 500);
    });
}
let variant_switch_pending = false;
const autodetected_urls = new Set();

// Options-page changes reaching a live panel: `config` is a snapshot pushed to the content script, so
// without this a changed setting (Background Play, Tablebase, Search Time) reached neither. Only
// settings safe mid-session; engine, variant, threads and memory take the reload path.
const LIVE_CONFIG_KEYS = [
    'language',
    'autoplay', 'premove', 'ponder', 'tablebase', 'background_play', 'hide_opponent',
    // content-script-only, read from the pushed snapshot
    'grind_mode', 'grind_delay', 'accept_rematch', 'streamer_alert', 'puzzle_capture', 'puzzle_capture_cdp',
    'python_autoplay_backend', 'direct_moves',
    'explorer', 'book_play', 'explorer_db', 'help_mode', 'humanize', 'clock_mode', 'mirror_mode',
    'manual_mode', 'eval_bar', 'eval_history', 'live_stats', 'puzzle_mode', 'simon_says_mode', 'threat_analysis',
    'threat_human', 'threat_human_elo',
    'safety_net', 'safety_net_mode', 'safety_net_drop',
    'bot_tricks', 'bot_trick_game', 'bot_trick_delay', 'bot_trick_pgn',
    'computer_evaluation', 'multiple_lines', 'compute_time', 'compute_depth', 'search_mode',
    'live_classify', 'class_on_board', 'live_classify_which', 'playstyle', 'tablebase_show',
    'complexity_clock', 'human_times',
    'player_book', 'player_book_user', 'player_book_wins',
    'auto_resign', 'auto_resign_cp', 'auto_draw', 'session_stats',
    'refute', 'second_opinion', 'human_error', 'opp_prep', 'game_log',
    'mirror_ratio', 'time_trouble', 'time_trouble_at',
    'maia2_self_elo', 'maia2_oppo_elo', 'maia3_elo', 'rodent_personality',
    'analysis_limit', 'analysis_limit_mode',
    'arrow_opacity', 'arrow_rank', 'arrow_labels', 'arrow_eval_side', 'user_arrow_evals', 'user_arrow_replies', 'move_notation', 'forced_lines', 'pv_walk', 'pv_walk_limit',
    'premove_plies', 'move_time', 'move_reason',
    'material_balance', 'square_heatmap',
    ...ARROW_COLOR_KEYS, 'arrow_palette',
    'think_time', 'elo', 'opp_alert', 'theme',
    'verbose_log', 'fourpc_mode', 'puzzle_auto_next',
    'drag_moves',
    // only the hints: the listener reads the bindings fresh on every keypress
    'hotkeys',
];

let resync_after_config_change = false;

// A silent engine was forever: pending_stops' deadline only runs when a frame arrives. A search with no
// frames for this long is gone.
const ENGINE_SILENT_MS = 4000;
const REVIVE_GAP_MS = 8000;    // never faster than this, so a revive cannot become a loop
let last_revive_at = 0;
let revive_attempts = 0;

// A converged `go infinite` search is silent too (a proved mate, a quiet position), and treating that as
// dead restarted and rebuilt the engine in a loop. So probe first: a live engine answers `isready` even
// mid-search, and any reply refreshes last_info_at.
let engine_probe_at = 0;
// A loading engine is not silent: last_info_at survives a closed panel, and a slow load read as dead,
// so the revive's `go`, `stop`, `go` played a near-zero-depth bestmove. Bounded, so a hung load rebuilds.
let engine_loading_since = 0;
const ENGINE_LOAD_GRACE_MS = 60000;   // chosen, not measured: well past a cold 98 MB net read
function revive_if_engine_silent() {
    if (!PANEL_BOOTED || !search_active) return;
    if (engine_loading_since && Date.now() - engine_loading_since < ENGINE_LOAD_GRACE_MS) return;
    // A first load that hangs has never sent a frame (last_info_at 0): its silence counts from the load's
    // start, or "a hung load rebuilds" never happened on a fresh panel and it said Searching for good.
    const heard = last_info_at || engine_loading_since;
    if (!heard || Date.now() - heard < ENGINE_SILENT_MS) return;
    if (Date.now() - last_revive_at < REVIVE_GAP_MS) return;
    // one probe per silence; a native host gets no isready (send_engine_uci is a no-op there)
    if (!is_remote() && Date.now() - engine_probe_at > ENGINE_SILENT_MS) {
        engine_probe_at = Date.now();
        send_engine_uci('isready');
        return;   // give it one tick to answer before declaring it dead
    }
    last_revive_at = Date.now();
    revive_attempts++;
    console.warn(`Mephisto: no engine frame for ${Date.now() - heard}ms during a search `
                 + `(attempt ${revive_attempts}) -- reviving`);
    set_idle_reason(i18n('panel.msg.engine_quiet', 'The engine went quiet - restarting the search.'));
    abandon_search();
    pending_stops = 0;      // AFTER abandon_search, which charges one: nothing will ever pay these
    last_eval.fen = '';
    // first ask the page again; still silent after that, rebuild the engine
    if (revive_attempts >= 2) {
        revive_attempts = 0;
        console.warn('Mephisto: still silent -- rebuilding the engine');
        try { initialize_engine(); } catch (e) { console.warn('Mephisto: engine rebuild failed', e); }
        // a held setup position is ours to re-drive: no scrape will (the host queues in order)
        if (setup_fen) on_new_pos(setup_fen, setup_fen, '');
        return;
    }
    fen_request_inflight = false;
    if (setup_fen) { on_new_pos(setup_fen, setup_fen, ''); return; }
    request_fen();
}
setInterval(revive_if_engine_silent, 2000);

// An extension reload orphans the in-page panel: every engine line, click and setting write then throws
// "Extension context invalidated". Close it as the X does and pin the reload line. (The toolbar popup
// is closed by the reload.)
function extension_context_lost() {
    if (!IS_CONTENT_SCRIPT) return false;
    try { return !chrome.runtime?.id; } catch (e) { return true; }
}
function stop_if_orphaned() {
    if (!PANEL_BOOTED || !extension_context_lost()) return;
    console.warn('Mephisto: the extension was reloaded or updated -- this panel is cut off until the page reloads');
    try { self.MephistoPanel.suspend(); } catch (e) { PANEL_BOOTED = false; }
    const why = i18n('panel.reload_the_page', 'Reload this page - the extension was updated');
    idle_hold_until = Infinity;   // set_idle_reason('') can no longer clear it
    set_idle_reason(why);
    set_detection_status(why);
}
setInterval(stop_if_orphaned, 2000);

// A removed key means "back to the default" (Restore Defaults, Import), which only the boot path knows.
// Removals arrive one event per key: one rebuild after the wait.
const RESET_RELOAD_MS = 200;
let reset_reload_timer = null;
function reload_after_reset() {
    clearTimeout(reset_reload_timer);
    reset_reload_timer = setTimeout(() => {
        reset_reload_timer = null;
        if (PANEL_BOOTED) panel_reload();
    }, RESET_RELOAD_MS);
}

function watch_config_changes() {
    if (config_watch_on) return;
    config_watch_on = true;
    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !PANEL_BOOTED) return;
            // the look is built once at open: rebuild for an Appearance change
            if (['pieces', 'board', 'coordinates', 'theme'].some(k => k in changes
                    && changes[k].newValue !== changes[k].oldValue)) {
                return panel_reload();
            }
            let touched = false;
            // the position is asked for again after the loop (see resync_after_config_change)
            const resync = () => { last_eval.fen = ''; resync_after_config_change = true; };
            for (const key of LIVE_CONFIG_KEYS) {
                if (!(key in changes)) continue;
                // Hotkeys: only the hints redraw. Before the parse: a reset removes the key and
                // JSON.parse(undefined) would throw.
                if (key === 'hotkeys') { annotate_hotkey_labels(); continue; }
                if (changes[key].newValue === undefined) { reload_after_reset(); continue; }
                let value;
                try { value = JSON.parse(changes[key].newValue); } catch (e) { continue; }
                if (value === undefined || value === config[key]) continue;
                config[key] = value;
                touched = true;
                // clamped as at boot
                if (key === 'forced_lines') config.forced_lines = Math.max(0, Math.min(5, parseInt(value) || 0));
                if (key === 'user_arrow_replies') config.user_arrow_replies = Math.max(0, Math.min(5, parseInt(value) || 0));
                if (key === 'arrow_eval_side') { config.arrow_eval_side = arrow_eval_side_of(value); draw_moves(); }
                if (key === 'user_arrow_evals' || key === 'user_arrow_replies' || key === 'arrow_eval_side') {
                    if (key === 'user_arrow_evals' && !value) ua_dispose();
                    ua_last_sent = ''; refresh_user_arrows();
                }
                if (key === 'compute_time') config.compute_time = clamp_compute_time(value);   // as at boot
                if (key === 'grind_delay') config.grind_delay = Math.max(0, Math.min(600, Number(value) || 0));   // as at boot
                if (key === 'pv_walk_limit') config.pv_walk_limit = Math.max(1, Math.min(50, parseInt(value) || 5));
                if (key === 'help_mode' && !value) request_clear_hint();
                if (key === 'class_on_board' && !value) send_to_active_tab({clearMoveClass: true});
                // one overlay message carries the bar, graph and strip: redraw it from the last reading
                if (key === 'eval_bar' || key === 'eval_history' || key === 'live_stats') redraw_eval_overlay();
                if (key === 'variant') update_playstyle_row();
                // the searched width, as the panel's own Lines stepper does
                if (key === 'multiple_lines' || key === 'humanize' || key === 'playstyle') search_again_at_new_width();
                // refute and game_log read the graded history too
                if (['live_stats', 'live_classify', 'class_on_board', 'opp_alert', 'refute', 'game_log']
                    .includes(key)) ensure_classifier();
                if (key === 'tablebase') { tablebase_data = null; update_tb_show_row(); }
                // look the position up now: on_new_pos's dedupe skips the re-pushed FEN
                if (key === 'tablebase' && last_eval.fen) request_tablebase(last_eval.fen);
                if (key === 'explorer_db') explorer_data = null;
                // Puzzle Mode stops the lookups: the last answer kept the box on '…' for good
                if (key === 'puzzle_mode') { explorer_data = null; explorer_error = null; explorer_error_kind = null; }
                if (key === 'explorer' || key === 'book_play' || key === 'explorer_db' || key === 'puzzle_mode') {
                    explorer_out_of_book = false; explorer_empty_streak = 0;   // the latch is per game
                    render_explorer();
                    own_book = null;
                    if (last_eval.fen) { request_explorer(last_eval.fen); request_own_book(last_eval.fen); }
                }
                // not while the 14x14 board owns the shared #board host: the 8x8 render painted the last
                // two-player position over it until the next 4-player move (it has neither overlay)
                if ((key === 'material_balance' || key === 'square_heatmap') && !board4pc) { try { board.resize(); } catch (e) { /* */ } }
                // display-only: repaint now; with Autoplay off there may be no next frame
                if (key === 'tablebase' || key === 'tablebase_show') { draw_moves(); update_evaluation(last_eval_string); }
                if (key === 'refute' || key === 'second_opinion' || key === 'human_error') {
                    draw_moves(); update_best_move(null);
                }
                // the book rows and the move strip redraw only on the next answer or move otherwise
                if (key === 'move_notation') { render_explorer(); render_panel_line(); }
                // a different player or filter is a different book
                if (key === 'player_book' || key === 'player_book_user' || key === 'player_book_wins') {
                    player_book = null; player_book_for = ''; player_book_games = 0;
                    maybe_player_book();
                    update_best_move(null);
                }
                // UCI_Elo was only sent at init. Stop first: a setoption under `go infinite` wedges
                // the WASM engine's command thread for good.
                if (key === 'elo') sync_elo_slider();
                if (key === 'elo' && !NO_ELO_ENGINES.includes(config.engine)) {
                    abandon_search();
                    const cap = config.elo > 0 && config.elo <= (ELO_RANGE[config.engine] || [1320, 3190])[1];
                    if (is_remote()) {
                        request_remote_configure(cap ? {UCI_LimitStrength: true, UCI_Elo: engine_elo()}
                                                     : {UCI_LimitStrength: false}).then(note_remote_elo).catch(() => {});
                    } else {
                        send_engine_uci(`setoption name UCI_LimitStrength value ${cap}`);
                        if (cap) send_engine_uci(`setoption name UCI_Elo value ${engine_elo()}`);
                    }
                    resync();
                }
                if (key === 'maia3_elo') {
                    config.maia2_self_elo = config.maia3_elo;
                    const sl = PANEL_ROOT.getElementById('qs_maia3_elo'), lbl = PANEL_ROOT.getElementById('qs_maia3_val');
                    if (sl) { sl.value = String(config.maia3_elo); paint_range(sl); }
                    if (lbl) lbl.textContent = config.maia3_elo;
                    if (config.engine === 'maia3' || config.engine === 'maia2') {
                        abandon_search();
                        send_engine_uci(`setoption name SelfElo value ${config.maia3_elo}`);
                        if (config.engine === 'maia3') send_engine_uci(`setoption name OppoElo value ${config.maia3_elo}`);
                        search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
                        resync();
                    }
                }
                if ((key === 'maia2_self_elo' || key === 'maia2_oppo_elo') && config.engine === 'maia2') {
                    abandon_search();
                    send_engine_uci(`setoption name ${key === 'maia2_self_elo' ? 'SelfElo' : 'OppoElo'} value ${config[key]}`);
                    search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
                    resync();
                }
                if (key === 'rodent_personality' && RODENT_ENGINES.includes(config.engine)) {
                    config.rodent_personality = value || '---';
                    request_remote_configure({'Personality': config.rodent_personality}).catch(() => {});
                    abandon_search();
                    resync();
                }
                // a reply at the old rating must not sit under the new label
                if (key === 'threat_human' || key === 'threat_human_elo') {
                    last_eval.humanReply = null;
                    threat_human_cache.clear();
                    human_inflight.clear();
                    if (config.threat_human && last_eval.fen && last_eval.bestmove) {
                        request_threat_human(last_eval.fen, last_eval.bestmove);
                    } else {
                        update_best_move_suffix();
                    }
                    if (key === 'threat_human_elo') second_opinion_rating_changed();
                }
                if (key === 'language') load_language(value).then(apply_language);
                // 4PC: the mode travels beside the FEN4, so the re-scraped board was skipped as unchanged
                if (key === 'fourpc_mode' || key === 'help_mode' || key === 'autoplay' || key === 'manual_mode') fourpc_last = '';
                // these change the go mode, budget or width: restart under the new setting
                if (['help_mode', 'autoplay', 'clock_mode', 'mirror_mode', 'manual_mode', 'human_error',
                     'analysis_limit', 'analysis_limit_mode'].includes(key)) {
                    abandon_search();
                    resync();
                }
            }
            if (!touched) return;
            sync_quick_settings();
            keep_alive(keep_alive_wanted(), false); // resume-only: no gesture here
            push_config();
            // The search was abandoned, so ask the page for its position now, as Re-detect does
            // (push_config alone does not always get a re-push; replaying the held one was stale).
            if (resync_after_config_change) {
                resync_after_config_change = false;
                fen_request_inflight = false;
                // a held position is the panel's to re-drive, as the silent-engine revive does
                if (setup_fen) on_new_pos(setup_fen, setup_fen, '');
                else request_fen();
            }
        });
    } catch (e) { /* no chrome.storage: options changes need a panel reload */ }
}

// The Tablebase Display row shows with the Tablebase feature.
function update_tb_show_row() {
    const row = PANEL_ROOT?.getElementById?.('qs_tb_show_row');
    if (row) row.style.display = config.tablebase ? '' : 'none';
}

// Mirror `config` onto the quick-settings switches after an options-page change.
function sync_quick_settings() {
    for (const key in HOTKEY_TOGGLES) {
        const box = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[key]);
        if (box && typeof config[key] === 'boolean' && box.checked !== config[key]) {
            box.checked = config[key];
        }
    }
    const moveTime = PANEL_ROOT.getElementById('qs_move');
    if (moveTime && String(moveTime.value) !== String(config.move_time)) moveTime.value = config.move_time;
    // a stale row let stepping Multi Lines jump more than one line or undo the change
    for (const [id, v] of [['qs_playstyle', config.playstyle || 'balanced'], ['qs_tb_show', tb_show()],
                           ['qs_fourpc_mode', config.fourpc_mode || 'auto'], ['qs_lines', config.multiple_lines],
                           ['qs_maia2_oppo', config.maia2_oppo_elo]]) {
        const el = PANEL_ROOT.getElementById(id);
        if (el && v != null && String(el.value) !== String(v)) el.value = v;
    }
    apply_search_mode_ui();
    mark_autoplay_overridden();
}

// Autoplay can be on and never play (Help or Manual Mode, on another tab): say so on its row.
function mark_autoplay_overridden() {
    const row = PANEL_ROOT.getElementById('qs_autoplay')?.closest('.qs-toggle');
    if (!row) return;
    const by = config.help_mode ? i18n('panel.help_mode', 'Help Mode') : config.manual_mode ? i18n('panel.manual_mode', 'Manual Mode') : null;
    row.classList.toggle('qs-overridden', !!(config.autoplay && by));
    // In the label's own custom tip: a native title on the row showed a second tooltip over that one.
    // The plain tip is kept (in this language) to come back when the override ends.
    const label = row.querySelector('.qs-label');
    if (!label) return;
    if (label.dataset.baseTip == null) label.dataset.baseTip = label.getAttribute('data-tooltip') || '';
    label.setAttribute('data-tooltip', by && config.autoplay
        ? i18n('panel.autoplay_overridden', 'Autoplay is on, but {mode} is on too, so you make the move yourself - turn {mode} off to autoplay', {mode: by})
        : i18n(label.dataset.i18nTip, label.dataset.baseTip));
}

// Maia-2's [SelfElo, OppoElo]: SelfElo is the mover's, so the opponent's turn swaps them.
function maia2_turn_elos(our_turn) {
    return our_turn ? [config.maia2_self_elo, config.maia2_oppo_elo]
                    : [config.maia2_oppo_elo, config.maia2_self_elo];
}

// Whether the opponent box shows the page's rating (true) or your own number, said under the box:
// the page's rating replaces the box's value while a game shows one, and a silent swap read as a bug.
let maia2_oppo_from_page = false;
// Three pushes in a row without a rating (game over, another page): your own number is back in the box.
let maia2_oppo_misses = 0;
function maia2_oppo_page_gone() {
    if (!maia2_oppo_from_page || ++maia2_oppo_misses < 3) return;
    maia2_oppo_misses = 0;
    set_maia2_oppo(JSON.parse(MephistoConfig.get('maia2_oppo_elo')) || 1500);
}
function show_maia2_oppo_source() {
    const el = PANEL_ROOT?.getElementById?.('qs_maia2_oppo_src');
    if (!el) return;
    el.textContent = maia2_oppo_from_page
        ? i18n('panel.maia_opp_from_page', 'Read from the page')
        : i18n('panel.maia_opp_fallback', 'Used if the page shows none');
}

// Only the box's value is stored: a stored page rating reached every other panel, and two Maia-2
// games rewrote each other's OppoElo forever.
function set_maia2_oppo(v, store = true) {
    v = Math.max(600, Math.min(2800, Math.round(v / 50) * 50));
    const box = PANEL_ROOT?.getElementById?.('qs_maia2_oppo');
    if (box) box.value = String(v);
    if (!store) maia2_oppo_misses = 0;
    if (maia2_oppo_from_page !== !store) { maia2_oppo_from_page = !store; show_maia2_oppo_source(); }
    if (v === config.maia2_oppo_elo) return;
    config.maia2_oppo_elo = v;
    if (store) MephistoConfig.set('maia2_oppo_elo', JSON.stringify(v));
    if (config.engine === 'maia2') {
        send_engine_uci(`setoption name OppoElo value ${v}`);
        search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
        abandon_search();
        last_eval.fen = '';
    }
    push_config();
}

function push_config() {
    send_to_active_tab({pushConfig: true, config: config});
}

let last_draw_trace = null; // per change, not per call (see draw_moves)

// REFUTE: what your bad move loses, drawn: the opponent's punishing line from the engine's own PV of
// the position after it. Only after your move graded inaccuracy or worse, while the opponent is to
// move.
const REFUTE_CLASSES = ['inaccuracy', 'mistake', 'miss', 'blunder'];
const REFUTE_COLOR = '#d1495b';   // darker than the threat arrow: "this already happened"
const REFUTE_PLIES = 4;           // plies of the punishing line drawn
function draw_refutation(hint_arrows, page_arrows) {
    if (!config.refute) return;
    const moves = (premove_tracker.moves || '').trim().split(/\s+/).filter(Boolean);
    if (!moves.length) return;
    // The move just played must be ours (the opponent's are the alert's), read off the position, not
    // list parity: a game can start with Black to move.
    if (!last_eval.fen) return;
    const mover = String(last_eval.fen).split(' ')[1] === 'b' ? 'white' : 'black';
    if (mover !== our_side()) return;
    const klass = classify_history()[moves.length - 1];
    if (!REFUTE_CLASSES.includes(klass)) return;
    const pv = last_eval.lines?.[0]?.pv;
    if (!pv) return;
    const steps = pv_walk_moves(last_eval.fen, pv, REFUTE_PLIES);
    const col = user_color('arrow_color_refute', REFUTE_COLOR);
    for (const step of steps) {
        draw_move(step.uci, col, PANEL_ROOT.getElementById('move-annotations'), 0.14, step.ply + 1, '', arrow_side(step.ply));
        if (page_arrows) hint_arrows.push({move: step.uci, width: 0.14, color: col, rank: step.ply + 1, label: ''});
    }
}

function draw_last_move_class() {
    if (!config.live_classify && !config.class_on_board) return;
    const moves = (premove_tracker.moves || '').trim().split(/\s+/).filter(Boolean);
    if (!moves.length) return;
    const uci = moves[moves.length - 1];
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return;   // drops and 4pc moves
    const klass = classify_history()[moves.length - 1];
    const C = self.MephistoClassify;
    if (!klass || !C) return;
    // the per-class filter: null means everything
    if (config.live_classify_which && !config.live_classify_which.includes(klass)) return;
    const sq = uci.slice(2, 4);
    // on the site's board too, sized by the content script
    if (config.class_on_board) {
        send_to_active_tab({drawMoveClass: true, square: sq, glyph: C.CLASS_GLYPH[klass] || '',
                            color: C.CLASS_COLOR[klass] || '#8b8987', klass});
    }
    const overlay = PANEL_ROOT.getElementById('move-annotations');
    if (!overlay || !config.live_classify) return;
    const fx = sq.charCodeAt(0) - 97 + 1, ry = parseInt(sq[1], 10);
    const flipped = board.orientation() !== 'white';
    const cx = 0.5 + ((flipped ? 9 - fx : fx) - 1);
    const cy = 8 - (0.5 + ((flipped ? 9 - ry : ry) - 1));
    // top-right of the square, like the review's badge. Offset + radius + half the stroke is exactly half
    // a square, so the badge stays inside it: at 0.34 + 0.26 it ran 0.12 past the viewBox on the h-file
    // and the 8th rank, and the inline SVG cut it flat there.
    // the class lets redraw_after_flip tell whether a badge was showing
    overlay.insertAdjacentHTML('beforeend', `
        <svg class='move-class-badge' style='position: absolute; z-index: 1; left: 0; top: 0; pointer-events: none;'
             width='344px' height='344px' viewBox='0, 0, 8, 8'>
            <circle cx='${cx + 0.26}' cy='${cy - 0.26}' r='0.22' fill='${C.CLASS_COLOR[klass] || '#8b8987'}'
                    stroke='#1b1b1b' stroke-width='0.04' />
            <text x='${cx + 0.26}' y='${cy - 0.26}' text-anchor='middle' dominant-baseline='central'
                  font-size='0.25' font-family='system-ui, sans-serif' font-weight='700'
                  fill='#111'>${C.CLASS_GLYPH[klass] || ''}</text>
        </svg>`);
}

function draw_moves() {
    // A known puzzle solution is the only arrow (a database hit skips the search), in Help Mode too.
    const solution = puzzle_pick(last_eval.fen);
    // Traced only when the answer changes: draw_moves runs every info frame, and tracing every call
    // put ~100 worker messages a second in front of every click (500ms clicks, 3s timeouts).
    const drawKey = `${solution || ''}|${!!last_eval.lines[0]}|${!!config.help_mode}|${last_eval.fen || ''}`;
    if (drawKey !== last_draw_trace) {
        last_draw_trace = drawKey;
        bgTrace('draw_moves', {solution: solution || null, haveLine0: !!last_eval.lines[0],
            help: !!config.help_mode, fen: String(last_eval.fen || '').split(' ')[0]});
    }
    if (solution) {
        clear_annotations();
        draw_move(solution, line_color(0), PANEL_ROOT.getElementById('move-annotations'), 0.25);
        if (config.help_mode) {
            engine_hint_arrows = [{move: solution, width: 0.25, color: line_color(0)}];
            push_hint_arrows();
        }
        return;
    }
    if (last_eval.lines[0] == null) return;

    // Every listed line gets an arrow (user call 14.09.2026; each row is colour-matched to one); width
    // carries the judgement, best thickest.
    function strokeFunc(line) {
        const MATE_SCORE = 20;
        const WINNING_THRESHOLD = 4;
        const MAX_STROKE = 0.225, MIN_STROKE = 0.075;
        const STROKE_SHIM = 0.0125;

        const sign = (turn === 'w') ? 1 : -1;
        const top_line = last_eval.lines[0];
        const top_score = sign * top_line.score / 100;
        const score = sign * line.score / 100;
        // A mate line carries only `mate` (white-relative), so its score is NaN and the sign says who
        // mates: a line walking into mate was drawn near-best width in a winning position.
        const top_mates = isNaN(top_score) && sign * top_line.mate > 0;
        if (top_line.move === line.move) return MAX_STROKE + 2 * STROKE_SHIM;
        if (top_mates || top_score >= WINNING_THRESHOLD) { // winning
            if (isNaN(score)) return sign * line.mate > 0 ? MAX_STROKE - STROKE_SHIM : MIN_STROKE; // our mate, or theirs
            if (score < WINNING_THRESHOLD) return MIN_STROKE; // throwing the win away
            const delta = (top_mates ? MATE_SCORE : top_score) - score;
            if (delta <= 0) return MAX_STROKE - 2 * STROKE_SHIM;
            return Math.min(MAX_STROKE, Math.max(MIN_STROKE, MAX_STROKE - 2 * STROKE_SHIM - delta / 150));
        }
        const delta = top_score - score;
        if (isNaN(delta) || delta >= WINNING_THRESHOLD) return MIN_STROKE; // too losing, mated, or being mated anyway
        const stroke = MAX_STROKE - delta / 15;
        return Math.min(MAX_STROKE, Math.max(MIN_STROKE, stroke))
    }

    clear_annotations();
    // Mirrored onto the site's board in Help Mode, or onto a read screen region. `under`: drawn there
    // before the engine lines, in push order, as this panel stacks them (walk, chain, tablebase pick).
    const hint_arrows = [];
    const page_arrows = config.help_mode || !!snap_region();
    // The forced continuation, drawn first so the live arrows sit on top. Memoized on its inputs: six
    // legal-move generations per info frame on the click thread is the cost that made 3s timeouts.
    let chain = [];
    if (config.forced_lines) {
        const pvKey = pv_moves(last_eval.lines[0]?.pv).slice(0, config.forced_lines + 1).join(' ');
        // our_side() can change for the same FEN (Flip board), so it is in the key
        const usFirst = String(last_eval.fen || '').split(' ')[1] !== (our_side() === 'white' ? 'b' : 'w');
        const key = `${last_eval.fen}|${pvKey}|${config.forced_lines}|${usFirst}`;
        if (key !== forced_chain_key) {
            forced_chain_key = key;
            forced_chain_memo = forced_chain(last_eval.fen, last_eval.lines[0]?.pv, config.forced_lines + 1, usFirst);
        }
        chain = forced_chain_memo;
    }
    // The whole PV (pv_walk): grey, thin, numbered, drawn first; plies the forced chain draws and ply 0
    // are skipped. Memoized like the chain.
    if (config.pv_walk && last_eval.lines[0]) {
        const limit = Math.max(1, Math.min(50, config.pv_walk_limit || 5));
        const wpv = pv_moves(last_eval.lines[0].pv).slice(0, limit).join(' ');
        const wkey = `${last_eval.fen}|${wpv}|${limit}`;
        if (wkey !== pv_walk_key) {
            pv_walk_key = wkey;
            pv_walk_memo = pv_walk_moves(last_eval.fen, last_eval.lines[0].pv, limit);
        }
        const skip = Math.max(1, chain.length);
        const wcol = user_color('arrow_color_pv_walk', PV_WALK_COLOR);
        for (const step of pv_walk_memo) {
            if (step.ply < skip) continue;
            draw_move(step.uci, wcol, PANEL_ROOT.getElementById('move-annotations'), 0.10, step.ply + 1, '', arrow_side(step.ply));
            if (config.help_mode) hint_arrows.push({move: step.uci, width: 0.10, color: wcol, rank: step.ply + 1, label: '', under: true});
        }
    }
    for (let i = chain.length - 1; i >= 1; i--) {   // ply 0 is the panel's own line arrow
        const step = chain[i];
        // Every ply is certain (ours we choose, theirs the rules do). Whose it is comes from the walk,
        // not parity; each side's ramp advances on its own moves.
        const ramp = forced_ramp(step.ours);
        const color = ramp[Math.min(Math.floor((step.ply - 1) / 2), ramp.length - 1)];
        draw_move(step.uci, color, PANEL_ROOT.getElementById('move-annotations'), 0.12, 0, '', arrow_side(step.ply));
        if (page_arrows) hint_arrows.push({move: step.uci, width: 0.12, color, rank: 0, label: '', under: true});
    }
    // Badge and label sit at the arrow's head, so arrows sharing a target (exd5 / Nxd5) overprinted
    // them: each later labelled arrow on a square takes the next slot (arrow_badge_svg staggers it).
    const slots = new Map();
    const take_slot = (move, rank, label) => {
        if (!(rank || label) || !move) return 0;   // a drop (N@f3) is labelled too: it shares f3 with Ng1f3
        const to = move.substring(2, 4), k = slots.get(to) || 0;
        slots.set(to, k + 1);
        return k;
    };
    // The tablebase pick, the move autoplay makes: widest, its own colour, labelled with the mate count
    // (or TB); an agreeing engine line is not drawn under it.
    const tb_pick = tablebase_pick(last_eval.fen);
    const tb_arrow = (tb_pick && tb_show_tb()) ? tb_pick : null;
    if (tb_arrow) {
        // dtm is the side to move's (negative: mated), signed into the Arrow Evals From view
        const tb_mate = tablebase_data?.dtm
            ? Math.sign(tablebase_data.dtm) * Math.ceil(Math.abs(tablebase_data.dtm) / 2) * (turn === 'b' ? -1 : 1) : 0;
        const tb_label = tb_mate ? `#${arrow_pov_sign(turn) * tb_mate}` : 'TB';
        const tb_col = user_color('arrow_color_tb', TB_COLOR);
        draw_move(tb_arrow, tb_col, PANEL_ROOT.getElementById('move-annotations'), 0.25, 0, tb_label, turn,
                  take_slot(tb_arrow, 0, tb_label));
        if (page_arrows) hint_arrows.push({move: tb_arrow, width: 0.25, color: tb_col, rank: 0, label: tb_label, under: true});
    }

    // As many arrows as you asked to see, not as the engine searched (Humanize put six on a board set to one).
    const line_arrows = [];   // best first: slots and the page's list; drawn last to first below
    const shown = Math.max(1, parseInt(config.multiple_lines) || 1);
    for (let i = 0; i < Math.min(last_eval.activeLines, shown); i++) {
        if (!tb_show_engine()) break;                  // 'Tablebase only'
        if (!last_eval.lines[i]) continue;
        // only when the tablebase arrow was drawn (not under 'Engine only')
        if (tb_arrow && last_eval.lines[i].move === tb_arrow) continue;

        const arrow_color = line_color(i);
        const stroke_width = strokeFunc(last_eval.lines[i]);
        const rank = config.arrow_rank ? (i + 1) : 0;
        const label = arrow_label(last_eval.lines[i]);
        line_arrows.push([last_eval.lines[i].move, arrow_color, stroke_width, rank, label,
                          take_slot(last_eval.lines[i].move, rank, label)]);
        if (page_arrows && stroke_width > 0 && last_eval.lines[i].move) {
            hint_arrows.push({move: last_eval.lines[i].move, width: stroke_width, color: arrow_color,
                              rank, label});
        }
    }
    // the human net's pick, when not the engine's, in the human reply's colour
    const so = config.second_opinion ? last_eval.secondOpinion : null;
    if (so?.uci && so.uci !== last_eval.lines?.[0]?.move) {
        const hcol = user_color('arrow_color_human_reply', '#a8657f');
        draw_move(so.uci, hcol, PANEL_ROOT.getElementById('move-annotations'), 0.16, 0, 'H', turn, take_slot(so.uci, 0, 'H'));
        if (page_arrows) hint_arrows.push({move: so.uci, width: 0.16, color: hcol, rank: 0, label: 'H'});
    }
    // the human error: its own colour and a ?! / ? / ?? so it never passes for a recommendation
    const he = human_error_shown();
    if (he) {
        const ecol = user_color('arrow_color_human_error', HUMAN_ERROR_COLOR);
        const emark = HZ_ERR_MARK[he.cls] || '?';
        draw_move(he.move, ecol, PANEL_ROOT.getElementById('move-annotations'), 0.16, 0, emark, turn, take_slot(he.move, 0, emark));
        if (page_arrows) hint_arrows.push({move: he.move, width: 0.16, color: ecol, rank: 0, label: emark});
    }
    // The engine lines last to first, so the best sits on top of the worse lines and of the H and
    // human-error marks (the 4-player board and the page arrows draw back to front the same way).
    for (const [move, color, width, rank, label, slot] of line_arrows.reverse()) {
        draw_move(move, color, PANEL_ROOT.getElementById('move-annotations'), width, rank, label, turn, slot);
    }
    draw_refutation(hint_arrows, page_arrows);
    draw_last_move_class();   // on top of the arrows: it grades a move already made

    if (page_arrows) {
        if (config.threat_analysis && last_eval.threat && last_eval.threat !== '(none)') {
            hint_arrows.push({move: last_eval.threat, width: 0.2, color: user_color('arrow_color_threat', '#bf0000')});
        }
        engine_hint_arrows = hint_arrows;
        push_hint_arrows();
    }
}

// Book arrows live in their own layer (draw_moves clears its own every depth); width = popularity.
// Colours clash with neither LINE_COLORS nor the threat red.
const BOOK_COLORS = ['#14b8a6', '#ec4899', '#22d3ee', '#a3e635', '#fb7185'];

let engine_hint_arrows = []; // the last set draw_moves built, re-sent with a late book lookup

// {move, width, color}: one builder for both boards, whenever a lookup ran for this position.
function book_arrow_specs(fen) {
    const at = fen || last_eval.fen;
    if (explorer_data?.fen !== at) return [];
    const top = explorer_data.moves.slice(0, 5);
    const most = Math.max(...top.map(m => (m.white || 0) + (m.draws || 0) + (m.black || 0)), 1);
    return top.map((m, i) => ({
        move: m.uci,
        width: 0.13 + 0.13 * (((m.white || 0) + (m.draws || 0) + (m.black || 0)) / most),
        color: user_color('arrow_color_book', BOOK_COLORS[Math.min(i, BOOK_COLORS.length - 1)]),
    }));
}

// request_draw_hint replaces the whole set, so engine and book arrows go in one call.
function push_hint_arrows() {
    const region = snap_region();
    // Help Mode owns the arrows on screen, the read screen region included (user call)
    if (!config.help_mode) return;
    request_draw_hint([...engine_hint_arrows, ...book_arrow_specs()], region);
}

// The board the screen reader follows, in captured image pixels (the content script divides by
// devicePixelRatio), or null for a real page board. `flipped` is the follow loop's own flag.
function snap_region() {
    if (!setup_fen || !snap_crop) return null;
    const {x, y, w, h} = snap_crop;
    if (![x, y, w, h].every(v => Number.isFinite(v) && v > 0)) return null;
    return {x, y, w, h, flipped: !!snap_flipped};
}

function clear_book_annotations() {
    const layer = PANEL_ROOT.getElementById('book-annotations');
    layer?.replaceChildren();
    return layer;
}

function draw_book_moves(fen) {
    push_hint_arrows();
    const layer = clear_book_annotations();
    if (!layer || !config.explorer) return;
    // the caller passes the position: during on_new_pos last_eval is still the previous one
    // (book_arrow_specs is empty for any other position)
    for (const a of book_arrow_specs(fen || last_eval.fen)) draw_move(a.move, a.color, layer, a.width);
}

// WHAT A HUMAN WOULD REPLY to our best move: Maia-3 (live 600-2600 rating dial) in the offscreen
// document, over the options pages' wire (one clientId per purpose). One pass per position, cached,
// asked only while Threat Analysis is on.
let threat_human_id = null;      // offscreen clientId, minted per panel boot
let threat_human_elo_loaded = null;
let threat_human_ready = null;   // the in-flight init, so two asks share one load
let threat_human_cache = new Map();   // fen-after-our-move -> {uci, prob}, valid for ONE rating
// A failed load is not retried for this long. Every engine frame on our turn asks again, and each new
// 'init' clears the offscreen backoff and starts a fresh model download: an offline or blocked fetch
// fails in milliseconds, so it looped once per frame (the ':ua' client's UA_RETRY_MS, same fix).
const HUMAN_RETRY_MS = 30000;
let threat_human_failed_at = 0;

function threat_human_elo() {
    return Math.max(600, Math.min(2600, Math.round(Number(config.threat_human_elo) || 1500)));
}

function ensure_threat_human() {
    if (!threat_human_ready && Date.now() - threat_human_failed_at < HUMAN_RETRY_MS) {
        return Promise.reject(new Error('maia load failed, retrying later'));
    }
    const elo = threat_human_elo();
    if (threat_human_ready && threat_human_elo_loaded === elo) return threat_human_ready;
    if (threat_human_ready && threat_human_elo_loaded !== null) {
        // the net is up -- retune it in place; the cached replies belong to the old rating
        threat_human_elo_loaded = elo;
        threat_human_cache.clear();
        safety_human_cache.clear();
        human_inflight.clear();
        for (const name of ['SelfElo', 'OppoElo']) {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci',
                                        line: `setoption name ${name} value ${elo}`});
        }
        return threat_human_ready;
    }
    threat_human_elo_loaded = elo;
    // tab-prefixed: the background relays fromOffscreen to the tab by parseInt(clientId)
    if (!threat_human_id) threat_human_id = ENGINE_CLIENT + ':hr';
    threat_human_ready = (async () => {
        await chrome.runtime.sendMessage({ensureOffscreen: true});
        const ready = new Promise((resolve, reject) => {
            // 60 s of silence, not 60 s in total: the model is a 92 MB download on first use
            const arm = () => setTimeout(() => { cleanup(); reject(new Error('maia load timed out')); }, 60000);
            let timer = arm();
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== threat_human_id) return;
                if (m.kind === 'line' && /mephisto-download/.test(m.line || '')) { clearTimeout(timer); timer = arm(); }
                if (m.kind === 'ready') { cleanup(); resolve(); }
                if (m.kind === 'error') { cleanup(); reject(new Error(m.error)); }
            };
            const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
            chrome.runtime.onMessage.addListener(onMsg);
        });
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'init',
                                    engine: 'maia3', maiaLevel: elo});
        await ready;
        // five lines: the safety net reads Maia's ordering off this client (the probabilities are a
        // softmax over all legal moves, so no number changes)
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci',
                                    line: 'setoption name MultiPV value 5'});
    })();
    // a failed load must not be handed back as the answer to every later ask
    const mine = threat_human_ready;
    mine.catch(() => {
        if (threat_human_ready !== mine) return;
        threat_human_ready = null;
        threat_human_elo_loaded = null;
        threat_human_failed_at = Date.now();
    });
    return threat_human_ready;
}

function dispose_threat_human() {
    if (!threat_human_id) return;
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'dispose'}); }
    catch (e) { /* the offscreen doc is already gone */ }
    threat_human_id = null;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
    threat_human_failed_at = 0;
    threat_human_cache.clear();
    safety_human_cache.clear();
    human_inflight.clear();
}

// An unanswered question means the client is gone (with a native engine ':hr' is often the offscreen
// document's only client, swept after 5 minutes): forget the init the ask ran on, not a newer one.
function threat_human_lost(ready) {
    if (threat_human_ready !== ready) return;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
}

// One question per position in flight: the cache fills only on an answer, and each multipv-1 info
// line asked again (a full forward pass on the engine's cores).
const human_inflight = new Map();   // 'reply|fen' / 'choices|fen' -> the answer's promise
function human_once(key, ask) {
    if (human_inflight.has(key)) return human_inflight.get(key);
    const p = ask().finally(() => { if (human_inflight.get(key) === p) human_inflight.delete(key); });
    human_inflight.set(key, p);
    return p;
}

async function threat_human_reply(fenAfter) {
    if (threat_human_cache.has(fenAfter)) return threat_human_cache.get(fenAfter);
    return human_once(`reply|${fenAfter}`, () => threat_human_ask(fenAfter));
}

// One client, one question at a time: Human Reply and the Safety Net each took the next bestmove,
// so the first answer resolved both.
let human_serial = Promise.resolve();
function human_in_turn(ask) {
    const p = human_serial.then(ask, ask);
    human_serial = p.catch(() => {});
    return p;
}

// One pass on the shared client: Maia's [{uci, prob}] indexed by multipv (0 = its top move), null on a timeout.
function human_list_pass(ready, fen) {
    return human_in_turn(() => new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); threat_human_lost(ready); resolve(null); }, 15000);
        const list = [];
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*multipv (\d+) .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) list[Number(info[1]) - 1] = {uci: info[3], prob: Number(info[2]) / 10000};
            if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(list); }
        };
        const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
        chrome.runtime.onMessage.addListener(onMsg);
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: `position fen ${fen}`});
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: 'go nodes 1'});
    }));
}

async function threat_human_ask(fenAfter) {
    const ready = ensure_threat_human();
    await ready;
    const answer = (await human_list_pass(ready, fenAfter))?.[0] || null;
    if (answer) threat_human_cache.set(fenAfter, answer);
    return answer;
}

// asked from the same branch that arms the threat arrow; drawn only if the position has not moved on
function request_threat_human(fen, best) {
    if (!config.threat_analysis || !config.threat_human) return;
    if (config.variant && config.variant !== 'chess') return;    // the nets know one game
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(best || '')) return;
    let fenAfter;
    try {
        const c = new Chess(config.variant, fen);
        if (!c.move({from: best.slice(0, 2), to: best.slice(2, 4), promotion: best[4]})) return;
        fenAfter = c.fen();
    } catch (e) { return; }
    threat_human_reply(fenAfter).then((r) => {
        if (!r) return;
        if (last_eval.fen !== fen || last_eval.bestmove !== best) return;
        last_eval.humanReply = r;
        if (config.threat_analysis) draw_human_reply();
        update_best_move_suffix();
    }).catch(() => {});
}

// ==== USER ARROWS ====
// EVALS ON YOUR ARROWS: the arrows you draw on the site's board get the eval after that move, from the
// Arrow Evals From side; with Replies on Your Arrows, the opponent's best answers to the newest one.
// Its own small-net Stockfish in the offscreen document (`<tab>:ua`, one thread): one search of the
// position after the move, MultiPV = replies; line 1's score is the arrow's eval.
const UA_ENGINE = 'stockfish-19-small-nnue';
const UA_MOVETIME_MS = 700;
const UA_TIMEOUT_MS = 8000;
let user_arrows = [];            // ['e2e4', ...] as drawn on the site's board, newest last
let ua_id = null, ua_ready = null;
const ua_cache = new Map();      // `${fenAfter}|${replies}` -> {white: {cp}|{mate}, replies: [{uci, white}]}
let ua_serial = Promise.resolve();
const ua_pending = new Set();   // keys queued and not answered yet: an arrow is asked about once
// A failed question shows UA_FAILED_LABEL for this long (an immediate re-ask looped on a failed load);
// a timeout also drops the client so the next question builds a new one.
const UA_RETRY_MS = 30000;
// a neutral "no eval": '?' next to your own arrow read as the chess mistake glyph (HZ_ERR_MARK)
const UA_FAILED_LABEL = '–';
const ua_failed = new Map();     // same key -> when it failed
let ua_last_sent = '';

// A drawn arrow -> its legal move and the position after, or null. A pawn to the last rank is the
// queen promotion.
function ua_move_after(fen, arrow, variant) {
    if (!/^[a-h][1-8][a-h][1-8]$/.test(arrow || '')) return null;
    try {
        const c = new Chess(variant, fen);
        const m = c.move({from: arrow.slice(0, 2), to: arrow.slice(2, 4), promotion: 'q'});
        if (!m) return null;
        return {uci: arrow + (m.promotion || ''), fenAfter: c.fen(), sideAfter: c.fen().split(' ')[1],
                mated: c.isCheckmate(), stalemate: c.isStalemate()};
    } catch (e) { return null; }
}

// Lines for the position after (scored for the opponent) -> White's view.
function ua_result(lines, sideAfter) {
    const sign = sideAfter === 'w' ? 1 : -1;
    const white = (l) => l.mate != null ? {mate: sign * l.mate} : {cp: sign * l.cp};
    const got = lines.filter(Boolean);
    if (!got.length) return null;
    return {white: white(got[0]), replies: got.map(l => ({uci: l.pv, white: white(l)}))};
}

// one UCI info line -> {k, cp|mate, pv} or null (bounds and lines without a pv do not count)
function ua_parse_info(line) {
    const m = /^info .*?\bmultipv (\d+) .*?\bscore (cp|mate) (-?\d+)\b(?! (?:lower|upper)bound).*?\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(line || '');
    if (!m) return null;
    return {k: Number(m[1]), [m[2]]: Number(m[3]), pv: m[4]};
}

// White's-view score -> +0.35, -1.20, #3, #-3: signed, as walking into a mate must differ from giving one.
function ua_label(white) {
    if (!white) return '';
    if (white.mate != null) return white.mate === 0 ? '#' : `#${white.mate}`;
    return pawns_text(white.cp);
}

function ua_engine() {
    if (ua_ready) return ua_ready;
    ua_id = ENGINE_CLIENT + ':ua';
    ua_ready = (async () => {
        await chrome.runtime.sendMessage({ensureOffscreen: true});
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { cleanup(); reject(new Error('arrow engine load timed out')); }, 60000);
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== ua_id) return;
                if (m.kind === 'ready') { cleanup(); resolve(); }
                if (m.kind === 'error') { cleanup(); reject(new Error(m.error)); }
            };
            const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
            chrome.runtime.onMessage.addListener(onMsg);
            chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'init', engine: UA_ENGINE, variant: 'chess'});
        });
        for (const l of ['setoption name Threads value 1', 'setoption name Hash value 16']) {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'uci', line: l});
        }
    })();
    const mine = ua_ready;
    mine.catch(() => { if (ua_ready === mine) ua_ready = null; });   // a failed load is not the answer
    return ua_ready;
}

function ua_dispose() {
    if (!ua_id) return;
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'dispose'}); } catch (e) { /* gone */ }
    ua_id = null; ua_ready = null;
}

// One question at a time; one nobody wants any more is skipped when its turn comes.
function ua_ask(after, replies, wanted) {
    const key = `${after.fenAfter}|${replies}`;
    if (ua_pending.has(key)) return ua_serial;
    ua_pending.add(key);
    const p = ua_serial.then(async () => {
        if (ua_cache.has(key) || !wanted()) return;
        try { await ua_engine(); } catch (e) { ua_failed.set(key, Date.now()); return; }
        const res = await new Promise((resolve) => {
            const lines = [];
            const send = (line) => chrome.runtime.sendMessage({toOffscreen: true, clientId: ua_id, cmd: 'uci', line});
            const timer = setTimeout(() => { cleanup(); send('stop'); resolve(null); }, UA_TIMEOUT_MS);
            const onMsg = (m) => {
                if (!m || !m.fromOffscreen || m.clientId !== ua_id || m.kind !== 'line') return;
                const info = ua_parse_info(m.line);
                if (info) lines[info.k - 1] = info;
                if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(ua_result(lines, after.sideAfter)); }
            };
            const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
            chrome.runtime.onMessage.addListener(onMsg);
            send(`setoption name MultiPV value ${Math.max(1, replies)}`);
            send(`position fen ${after.fenAfter}`);
            send(`go movetime ${UA_MOVETIME_MS}`);
        });
        if (res) {
            if (ua_cache.size >= 200) { ua_cache.clear(); ua_failed.clear(); }
            ua_cache.set(key, res);
            ua_failed.delete(key);
        } else {
            ua_failed.set(key, Date.now());
            ua_dispose();
        }
    });
    ua_serial = p.catch(() => {}).then(() => { ua_pending.delete(key); });
    return ua_serial;
}

// Draws what is known ("…" while pending) and asks for the rest, redrawing as answers land.
function refresh_user_arrows() {
    const on = !!config.user_arrow_evals && (!config.variant || config.variant === 'chess');
    const fen = last_eval.fen;
    if (!on || !fen || !user_arrows.length) {
        if (ua_last_sent !== '[]') { ua_last_sent = '[]'; send_to_active_tab({drawUserArrows: true, items: []}); }
        return;
    }
    const replies = Math.max(0, Math.min(5, parseInt(config.user_arrow_replies) || 0));
    const items = [];
    // replies only for the newest arrow: two arrows' replies land on the same squares
    const legal = user_arrows.map(arrow => [arrow, ua_move_after(fen, arrow, config.variant)]).filter(([, a]) => a);
    for (const [arrow, after] of legal) {
        const newest = arrow === legal[legal.length - 1][0];
        let label = '…', reply = [];
        if (after.mated) label = '#';
        else if (after.stalemate) label = '0.00';
        else {
            const hit = ua_cache.get(`${after.fenAfter}|${replies}`);
            if (hit) { label = ua_label(arrow_pov(hit.white, fen.split(' ')[1])); reply = replies && newest ? hit.replies.slice(0, replies).map(r => r.uci) : []; }
            else if (Date.now() - (ua_failed.get(`${after.fenAfter}|${replies}`) || 0) < UA_RETRY_MS) label = UA_FAILED_LABEL;
            else ua_ask(after, replies, () => last_eval.fen === fen && user_arrows.includes(arrow))
                .then(() => { if (last_eval.fen === fen) refresh_user_arrows(); }).catch(() => {});
        }
        items.push({move: arrow, label, replies: reply});
    }
    const key = JSON.stringify(items);
    if (key === ua_last_sent) return;
    ua_last_sent = key;
    send_to_active_tab({drawUserArrows: true, items});
}
// ==== END USER ARROWS ====

function draw_human_reply() {
    if (last_eval.humanReply?.uci) {
        draw_move(last_eval.humanReply.uci, user_color('arrow_color_human_reply', '#a8657f'),
                  PANEL_ROOT.getElementById('response-annotations'), undefined, 0, '', arrow_side(1));
    }
}

// What YOU are likely to play here: one pass on the current position, same client, its own cache of
// Maia's whole top list (quiet mode reads the top, the drawn set is sorted by it).
const safety_human_cache = new Map();   // fen -> [{uci, prob}] in Maia's own order
async function safety_human_choices(fen) {
    if (safety_human_cache.has(fen)) return safety_human_cache.get(fen);
    return human_once(`choices|${fen}`, () => safety_human_ask(fen));
}

async function safety_human_ask(fen) {
    const ready = ensure_threat_human();
    await ready;
    const answer = (await human_list_pass(ready, fen))?.filter(Boolean);
    if (answer?.length) safety_human_cache.set(fen, answer);
    return answer || [];
}

// Humanize's Maia read at the Play-like rating, on the same client in turn; its rating and width are set
// before the pass and put back after. Keyed by rating AND fen, or a rating change read the old rating.
const hz_maia_cache = new Map();   // `${elo}|${fen}` -> Map(uci -> p)
let hz_think_rhythm = null;         // the last residual think draw (hz_think_z)
let hz_match_state = null;          // Err Like Your Rating's owed errors this game
function hz_maia_probs(fen) { return hz_maia_cache.get(`${hz_maia_elo()}|${fen}`) || null; }
function request_humanize_maia(fen) {
    if (!config.humanize && !config.human_error) return;
    // never asks for the 88 MB download on the natural-hang rule's behalf
    if (!humanize_flag('humanize_maia', HZ_MAIA_DEFAULT)) return;
    if (config.variant && config.variant !== 'chess') return;    // the nets know one game
    const elo = hz_maia_elo();
    if (hz_maia_cache.has(`${elo}|${fen}`)) return;
    // Suggest a Human Error waits for this answer, so tell it the moment it lands
    human_once(`hz|${elo}|${fen}`, () => humanize_maia_ask(fen))
        .then(() => { if (last_eval.fen === fen) refresh_human_error(false); }).catch(() => {});
}
async function humanize_maia_ask(fen) {
    const ready = ensure_threat_human();
    await ready;
    const elo = hz_maia_elo();
    const answer = await human_in_turn(() => new Promise((resolve) => {
        const send = (line) => chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line});
        const probs = new Map();
        const done = (v) => {
            cleanup();
            const back = threat_human_elo_loaded ?? threat_human_elo();
            send(`setoption name SelfElo value ${back}`);
            send(`setoption name OppoElo value ${back}`);
            send('setoption name MultiPV value 5');
            resolve(v);
        };
        const timer = setTimeout(() => { done(null); threat_human_lost(ready); }, 15000);
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) probs.set(info[2], Number(info[1]) / 10000);
            if (/^bestmove\b/.test(m.line || '')) done(probs);
        };
        const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
        chrome.runtime.onMessage.addListener(onMsg);
        send(`setoption name SelfElo value ${elo}`);
        send(`setoption name OppoElo value ${elo}`);
        send('setoption name MultiPV value 256');   // every legal move: the softmax covers them anyway
        send(`position fen ${fen}`);
        send('go nodes 1');
    }));
    if (answer?.size) {
        if (hz_maia_cache.size >= 64) hz_maia_cache.clear();
        hz_maia_cache.set(`${elo}|${fen}`, answer);
    }
    return answer;
}
function hz_maia_elo() { return Math.max(600, Math.min(2600, Math.round(Number(config.maia3_elo) || 1500))); }

// asked whenever the net is watching our turn; redraws when the answer lands, because the verdict
// can change either way (a fired warning goes quiet, a quiet position fires)
function request_safety_net_human(fen) {
    if (!config.safety_net) return;
    if (config.variant && config.variant !== 'chess') return;    // the nets know one game
    if (!our_turn_now()) return;
    if (last_eval.humanSelf?.fen === fen) return;
    safety_human_choices(fen).then((list) => {
        if (!list.length) return;
        if (last_eval.fen !== fen) return;    // the moment has passed
        last_eval.humanSelf = {fen, list};
        draw_safety_net();
        update_best_move_suffix();
    }).catch(() => {});
}

// Our turn only, in its own colour and layer, so it never poses as the engine's best move: these are
// the moves that keep the result, not recommendations.
function draw_safety_net() {
    // Its own layer, cleared on every draw: Maia's verdict lands after the engine's and can quiet a
    // fired warning (or the reverse), and a shared layer could not drop stale arrows alone.
    const host = PANEL_ROOT.getElementById('net-annotations');
    if (!host) return;
    host.replaceChildren();   // see clear_annotations: an element-only loop leaks text nodes
    if (!our_turn_now()) return;
    const set = safety_net_showing();
    if (!set || set.needMoreLines || set.forced || !set.moves.length) return;
    const colour = user_color('arrow_color_safety_net', '#4c9f70');
    for (const uci of set.moves) draw_move(uci, colour, host, 0.14);
}

function safety_net_label() {
    if (!config.safety_net || !our_turn_now()) return '';
    const set = safety_net_showing();
    if (!set) return '';
    if (set.needMoreLines) return i18n('panel.msg.net_needs_lines', 'Safety net needs more than one line');
    if (set.forced || !set.moves.length) return '';
    // a warning that names your own likely move as the danger is actionable; a bare list is homework.
    // Whole-sentence keys, not a prefix glued to the plain ones: each language sets its own case and
    // punctuation (the glued form read 'drops it - Only one move holds').
    const vars = {likely: set.likelyThrows ? notate(last_eval.fen, set.likely) : ''};
    if (set.moves.length === 1) {
        vars.move = notate(last_eval.fen, set.moves[0]);
        return set.likelyThrows
            ? i18n('panel.msg.net_likely_throws_only', 'Your likely {likely} drops it. Only one move holds: {move}', vars)
            : i18n('panel.msg.net_only_one', 'Only one move holds: {move}', vars);
    }
    vars.n = set.moves.length;
    vars.moves = set.moves.map(u => notate(last_eval.fen, u)).join(', ');
    return set.likelyThrows
        ? i18n('panel.msg.net_likely_throws_holds', 'Your likely {likely} drops it. {n} moves hold: {moves}', vars)
        : i18n('panel.msg.net_holds', '{n} moves hold: {moves}', vars);
}

// "Ours" without Autoplay: the net is for when YOU are moving.
function our_turn_now() {
    try { return String(turn === 'w' ? 'white' : 'black') === our_side(); } catch (e) { return false; }
}

// OPPONENT PREP: what this opponent played here in their own recent public games (people repeat a
// repertoire). Longer games only: it costs a fetch and a replay of forty games and is useless in bullet.
// The gate is the longest clock seen this game, which survives joining late.
const OPP_PREP_MIN_CLOCK_S = 300;   // five minutes: rapid and up
const OPP_PREP_MAX_PLY = 24;        // prep is an opening question; past ply 24 they are on their own
let game_max_clock_s = 0;
let opp_prep_for = '';              // the opponent we already asked about
let opp_prep_book = null;           // 'placement turn' -> {uci: count} from THEIR games, their colour
let opp_prep_games = 0;           // never read: kept only for the game-reset line, which still assigns it
// A failed lookup waits before asking again: retrying on every push re-downloaded a failing archive each
// move and kept chess.com's 429 going. Short next to a rapid game. Shared with the Player Book.
const LOOKUP_RETRY_MS = 2 * 60 * 1000;
let opp_prep_failed = null;         // {who, at}: the last Opponent Prep lookup that failed
function lookup_cooling(failed, who) {
    return !!failed && failed.who === who && Date.now() - failed.at < LOOKUP_RETRY_MS;
}

function opp_prep_long_enough() { return game_max_clock_s >= OPP_PREP_MIN_CLOCK_S; }

function maybe_opponent_prep(name) {
    if (!config.opp_prep || !opp_prep_long_enough()) return;
    if (!/^[\w.-]{2,30}$/.test(name) || name === opp_prep_for) return;
    if (lookup_cooling(opp_prep_failed, name)) return;   // failed under LOOKUP_RETRY_MS ago
    opp_prep_for = name;
    opp_prep_book = null;
    const site = detected_prefix === 'li' ? 'lichess' : detected_prefix === 'cc' ? 'chesscom' : null;
    if (!site) return;
    chrome.runtime.sendMessage({oppPrepLookup: {site, username: name}}, (res) => {
        void chrome.runtime.lastError;
        // a failed lookup un-latches, or `name === opp_prep_for` refused every retry for the whole game
        if (!res || res.error || !Array.isArray(res.games)) {
            if (opp_prep_for === name) opp_prep_for = '';
            opp_prep_failed = {who: name, at: Date.now()};
            return;
        }
        if (opp_prep_failed?.who === name) opp_prep_failed = null;
        if (opp_prep_for !== name) return;              // a new opponent while we waited
        build_opp_prep_book(name, res.games);
        update_best_move(null);                          // the label can appear without a new search
    });
}

// Shared by Opponent Prep (what they play) and the Player Book (what WE play); `winsOnly` keeps a book
// of your own games from including every opening you lost with.
function build_moves_book(games, name, {maxPly, winsOnly}) {
    const book = new Map();
    let used = 0;
    const lower = String(name || '').toLowerCase();
    for (const g of games) {
        const theirColour = (String(g.white || '').toLowerCase() === lower) ? 'w'
                          : (String(g.black || '').toLowerCase() === lower) ? 'b' : null;
        if (!theirColour || !g.san) continue;
        // A game with no Result tag ('*', an archive that dropped it) is not a win anyone can prove.
        if (winsOnly && g.result !== (theirColour === 'w' ? '1-0' : '0-1')) continue;
        try {
            const chess = new Chess('chess');
            let ply = 0;
            for (const san of g.san.split(' ')) {
                if (ply >= maxPly) break;
                const before = chess.fen();
                const mv = chess.move(san);
                if (!mv) break;                          // an unreadable game stops, it does not throw
                if (before.split(' ')[1] === theirColour) {
                    const key = before.split(' ').slice(0, 2).join(' ');
                    const uci = mv.from + mv.to + (mv.promotion || '');
                    const at = book.get(key) || {};
                    at[uci] = (at[uci] || 0) + 1;
                    book.set(key, at);
                }
                ply++;
            }
            used++;
        } catch (e) { /* one unparseable game must not cost the other thirty-nine */ }
    }
    return {book, used};
}

function build_opp_prep_book(name, games) {
    opp_prep_book = build_moves_book(games, name, {maxPly: OPP_PREP_MAX_PLY, winsOnly: false}).book;
}

// The readout line. Only on THEIR turn: prep is about what they are about to do.
function opp_prep_label() {
    if (!config.opp_prep || !opp_prep_book || !last_eval.fen) return '';
    const [placement, turn] = last_eval.fen.split(' ');
    if (((turn === 'w') ? 'white' : 'black') === our_side()) return '';
    const at = opp_prep_book.get(`${placement} ${turn}`);
    if (!at) return '';
    const [uci, n] = Object.entries(at).sort((a, b) => b[1] - a[1])[0];
    return i18n('panel.msg.opp_prep', '{who} has played {move} here ({n}x)',
                {who: opp_prep_for, move: notate(last_eval.fen, uci), n});
}

// SESSION STATS: games, moves and real think time, to check the pacing settings against. Kept in
// chrome.storage.local with its local DAY so a reload does not reset it; a new day starts a new count.
const SESSION_KEY = 'session_totals';
// Every tab's panel counts into the same totals: each write re-reads the store first, and open games
// are a list keyed by game. Simplification: the re-read is not a lock, so two writes within the cache's
// propagation delay (milliseconds) can lose one; a real merge needs a counter per tab.
const SESSION_OPEN_MAX = 16;   // games in progress remembered by id; older ones are folded (still counted)

// The local day: toISOString() is UTC and would roll over at 01:00 or 02:00 here.
function session_day() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function session_fresh() {
    return {day: session_day(), games: 0, moves: 0, think_ms: 0, acc: [], open: []};
}

// The game a move belongs to: its page plus its start position (on lichess every game is its own page
// and panel). lichess appends /white or /black to the same game's URL, so that is dropped.
function session_game_id() {
    let page = '';
    try { page = location.host + location.pathname.replace(/\/(white|black)\/?$/, ''); } catch (e) { /* no page */ }
    return `${page}|${eval_history_game || ''}`;
}

function session_fold(g) {
    if (!g) return;
    session.games++;
    if (Number.isFinite(g.acc)) session.acc.push(g.acc);
}

let session = session_fresh();
let session_my_game = null;   // the game THIS panel last moved in: the one a ply-count drop ends

// Called once the config store is loaded: a read before that would start a second count for the day.
function session_restore() {
    try {
        const rec = JSON.parse(MephistoConfig.get(SESSION_KEY) || 'null');
        if (rec?.day === session_day() && Array.isArray(rec.acc)) {
            // `cur` is the one-slot shape written before the list (the game in progress, or null)
            const open = Array.isArray(rec.open) ? rec.open : (rec.cur ? [rec.cur] : []);
            session = {day: rec.day, games: rec.games | 0, moves: rec.moves | 0,
                       think_ms: rec.think_ms | 0, acc: rec.acc.filter(Number.isFinite),
                       open: open.filter(g => g && typeof g.id === 'string')
                                 .map(g => ({id: g.id, acc: Number.isFinite(g.acc) ? g.acc : null}))};
        }
    } catch (e) { /* unreadable totals are simply today's first move */ }
}

// Every counted event writes through here, so a panel open across midnight starts the new day.
function session_save() {
    if (session.day !== session_day()) session = session_fresh();
    try { MephistoConfig.set(SESSION_KEY, JSON.stringify(session)); } catch (e) { /* not worth a throw */ }
}

// `think_ms`: the pacing modes' explicit delay, else the configured think: what the move waited.
function session_note_move(think_ms) {
    if (!Number.isFinite(think_ms)) return;
    session_restore();   // what the other tabs have counted since (see SESSION_KEY)
    if (session.day !== session_day()) session = session_fresh();
    session.moves++;
    session.think_ms += Math.max(0, think_ms);
    // newest game last; past the cap the oldest are folded (still counted)
    const id = session_game_id();
    const was = session.open.find(g => g.id === id);
    const acc = session_live_accuracy();
    session.open = session.open.filter(g => g.id !== id);
    session.open.push({id, acc: Number.isFinite(acc) ? acc : (was?.acc ?? null)});
    while (session.open.length > SESSION_OPEN_MAX) session_fold(session.open.shift());
    session_my_game = id;
    session_save();
}

// A game ended (the ply count dropped back to the start): its accuracy is folded in once here. `side`
// is the side we played in THAT game: by now our_side() describes the new one (a rematch, a Grind hop).
function session_note_game(history, gameKey, side = our_side()) {
    session_restore();
    if (session.day !== session_day()) session = session_fresh();
    // Only a game that was open ends: stepping back through a finished game is a run of such drops,
    // and each counted the game again.
    const mine = session_game_id();
    if (!session.open.some(g => g.id === session_my_game || g.id === mine)) return;
    session.games++;
    try {
        const acc = live_stats(history, gameKey)[side]?.accuracy;
        if (Number.isFinite(acc)) session.acc.push(acc);
    } catch (e) { /* an ungradeable game still counts as a game */ }
    // only this panel's game (another tab's is still being played); the page id covers a reload mid-game
    session.open = session.open.filter(g => g.id !== session_my_game && g.id !== mine);
    session_save();
}

// The live game is averaged in too (not stored), or a session on one long game showed no accuracy;
// session_note_game folds it for real when it ends.
function session_live_accuracy() {
    try {
        // no "already folded" check: every normal game shares a start FEN; the history is cleared at the fold
        const acc = live_stats(eval_history)[our_side()]?.accuracy;
        return Number.isFinite(acc) ? acc : null;
    } catch (e) { return null; }
}

function session_stats_label() {
    if (!config.session_stats) return '';
    session_restore();   // the line shows every tab's moves, not only this one's
    // the restore only takes a record from today: a panel open across midnight kept yesterday's totals
    // on show until its first move of the new day
    if (session.day !== session_day()) session = session_fresh();
    if (!session.moves) return '';
    const avg = fmt_num(session.think_ms / session.moves / 1000, 1);
    // open games count, read live on this page and as last stored elsewhere; with none open, live alone
    const here = session_game_id();
    const live = session_live_accuracy();
    const openAcc = session.open.map(g => (g.id === here && live != null) ? live : g.acc);
    if (!session.open.length) openAcc.push(live);
    const all = session.acc.concat(openAcc.filter(Number.isFinite));
    const games = session.games + session.open.length;
    const acc = all.length ? Math.round(all.reduce((a, b) => a + b, 0) / all.length) : null;
    // two strings, not joined fragments: a language may want a different order
    return i18n('panel.msg.session', 'Session: games {games} · moves {moves} · {avg}s avg',
                {games, moves: session.moves, avg})
        + (acc != null ? i18n('panel.msg.session_acc', ' · {n}% accuracy', {n: acc}) : '');
}

// AUTO RESIGN / DRAW: off until asked for, each with a threshold the score must stay past for three of
// OUR turns (one deep line is not a verdict). The panel decides, the content script presses the button.
// Once per game per action: a declined draw is not re-offered every move.
const END_GAME_STREAK = 3;            // consecutive turns of ours past the line
const AUTO_DRAW_MIN_FULLMOVE = 20;    // nobody offers a draw on move six; that is just rude
let resign_refused = false;   // the page would not resign: play the game out, do not try again
let resign_streak = 0, draw_streak = 0, end_game_sent = '';
// The position the streaks last counted and its verdict: one turn can be searched several times, and
// one bad position searched three times resigned (measured: end_game_action(-950) x3 -> null, null, 'resign').
let end_game_key = '', end_game_last = null;

function auto_resign_cp() {
    const n = parseInt(config.auto_resign_cp);
    return Number.isFinite(n) ? Math.max(100, Math.min(3000, n)) : 900;
}

// Level enough for a draw offer: within a fifth of a pawn either way.
const AUTO_DRAW_CP = 20;
function auto_draw_cp() { return AUTO_DRAW_CP; }

// A proved result outranks a search: at seven men a fortress the search scores -900 is a DRAW. The proof
// is a veto, never a trigger (the three-turn streak means no single reading ends a game).
// `proved` is the category from our side (tablebase_category_for_us), or null off the tablebase.
const TB_NOT_LOST = new Set(['win', 'cursed-win', 'draw', 'blessed-loss']);

// Score, move number and proof in, an action or null out, streaks updated. Pure in config and its
// arguments, so the half that ends a game can be run, not reasoned about.
function end_game_action(cp, fullmove, proved) {
    if (!Number.isFinite(cp)) {                 // no score: no evidence, and the count starts again
        resign_streak = draw_streak = 0;
        return null;
    }
    // a mate score is a very negative number, already past any threshold
    if (config.auto_resign && cp <= -auto_resign_cp() && !TB_NOT_LOST.has(proved)) resign_streak++;
    else resign_streak = 0;
    if (config.auto_draw && Math.abs(cp) <= auto_draw_cp() && fullmove >= AUTO_DRAW_MIN_FULLMOVE
        && proved !== 'win') draw_streak++;
    else draw_streak = 0;
    if (resign_streak >= END_GAME_STREAK) return 'resign';
    if (draw_streak >= END_GAME_STREAK) return 'draw';
    return null;
}

// The move number, as the largest of three sources (none can over-count, all can under-count): the
// scraped FEN reads "0 1" on every live scrape (measured on lichess 04.09.2026); the replayed board is
// right only when the start position carried counters (lichess's arrives without them, so a game joined
// at move 40 replays as move 1: measured live 12.09.2026); the ply count is right when watched from move 1.
function game_fullmove() {
    let fromBoard = 0;
    try {
        const board = game_board();
        if (board) fromBoard = parseInt(String(board.fen()).split(' ')[5]) || 0;
    } catch (e) { /* a position the replay cannot reproduce simply does not vote */ }
    const fromFen = parseInt(String(last_eval.fen).split(' ')[5]) || 0;
    const plies = String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length;
    return Math.max(fromBoard, fromFen, Math.floor(plies / 2) + 1);
}

// Where Humanize's per-game state (the think rhythm, Err Like Your Rating's debt) was read: the move
// number and the board.
function hz_game_mark(fen) { return {fullmove: game_fullmove(), fen: String(fen || '')}; }
// Whether `mark` is still the game of `prev`; strict: a LATER turn of it. A scrape with no move list
// (pieces-only puzzles, chess.com's variants boards) reads move 1 on every move, so there the number
// could not tell the next move from a new game: the debt never reset and the rhythm never carried.
// With both at move 1 the board decides: our side to move again and at most 8 squares changed (two
// castlings; atomic's blasts clear up to 10 a ply) is this game.
function hz_same_game(prev, mark, strict) {
    if (!prev) return false;
    if (prev.fullmove > 1 || mark.fullmove > 1) return strict ? mark.fullmove > prev.fullmove : mark.fullmove >= prev.fullmove;
    const squares = (fen) => {
        const ranks = String(fen).split(' ')[0].replace(/\[.*$/, '').split('/').slice(0, 8);
        return ranks.length === 8 ? ranks.map(r => r.replace(/\d/g, d => '.'.repeat(+d))).join('') : null;
    };
    const a = squares(prev.fen || ''), b = squares(mark.fen);
    if (!a || !b || a.length !== b.length || String(prev.fen).split(' ')[1] !== String(mark.fen).split(' ')[1]) return false;
    let changed = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) changed++;
    if (!changed) return !strict;   // the same position: the same turn
    return changed <= (config.variant === 'atomic' ? 20 : 8);
}

function resign_gave_up(reason) {
    resign_refused = true;
    end_game_sent = ''; end_game_key = ''; end_game_last = null;
    set_idle_reason(reason === 'no-effect'
        ? i18n('panel.msg.resign_no_effect', 'Auto Resign pressed resign, but the game did not end (a confirm step may still be open), so the game goes on.')
        : i18n('panel.msg.resign_failed', 'Auto Resign could not find the resign button here, so the game goes on.'));
    idle_hold_until = Date.now() + 10000;
}

// Sends the click once; returns the action so the caller does not play a move into a resigned game.
function maybe_end_game() {
    if (!config.auto_resign && !config.auto_draw) return null;
    if (config.help_mode || config.manual_mode || config.puzzle_mode || resign_refused) return null;
    const line = (last_eval.lines || []).find(l => l && l.move);
    const cp = line ? line_cp_ours(line) : null;
    const proved = (tablebase_data && tablebase_data.fen === last_eval.fen)
        ? tablebase_category_for_us(tablebase_data.category, tablebase_data.fen) : null;
    const key = `${last_eval.fen}|${String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length}`;
    if (key === end_game_key) return end_game_last;   // the same turn, searched again: counted already
    end_game_key = key;
    const action = end_game_last = end_game_action(Number.isFinite(cp) ? cp : NaN, game_fullmove(), proved);
    if (!action) return null;
    if (action !== end_game_sent) {
        end_game_sent = action;
        console.log(`Mephisto: ${action === 'resign' ? 'resigning' : 'offering a draw'} -- the score has been past`
                    + ` the line for ${END_GAME_STREAK} of our moves`);
        send_to_active_tab({gameAction: action});
    }
    return action;
}

// THE PLAYER BOOK: plays the openings of a player YOU name (yourself, or one to borrow from), weighted by
// how often they played them. No engine veto: second-guessing a repertoire defeats choosing one. Past
// the horizon or off their games it returns nothing and the engine's move stands; nothing is awaited.
const PLAYER_BOOK_MAX_PLY = 24;   // the same opening horizon Opponent Prep uses
const PLAYER_BOOK_MIN = 2;        // played at least twice: once is an accident, not a repertoire
let player_book = null;           // 'placement turn' -> {uci: count}, that player's moves only
let player_book_for = '';         // site|user|filter we already asked about, so we ask once
let player_book_games = 0;
let player_book_failed = null;    // {who: key, at}: the last lookup that failed (see LOOKUP_RETRY_MS)

// "name", "lichess:name", "chesscom:name" -> {site, name}; a bare name means the site you are on. null if unusable.
const PLAYER_BOOK_USER_RE = /^(?:(lichess|chesscom|li|cc)\s*[:/]\s*)?([\w.-]{2,30})$/i;
function parse_player_book_user() {
    const m = PLAYER_BOOK_USER_RE.exec(String(config.player_book_user || '').trim());
    if (!m) return null;
    const tag = (m[1] || '').toLowerCase();
    const site = tag ? (tag[0] === 'l' ? 'lichess' : 'chesscom')
                     : (detected_prefix === 'li' ? 'lichess'
                        : detected_prefix === 'cc' ? 'chesscom' : null);
    return site ? {site, name: m[2]} : null;
}

// Once per player, not per page load: the built book is cached in chrome.storage.local under the fetch's
// key, so a reload or SPA navigation does not pull hundreds of games again.
const PLAYER_BOOK_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // a week: a repertoire change still lands
const PLAYER_BOOK_CACHE_KEY = 'player_book_cache';
const PLAYER_BOOK_CACHE_MAX = 400000;                 // chars of JSON; bigger is not worth the quota

function player_book_cache_read(key) {
    try {
        const rec = JSON.parse(MephistoConfig.get(PLAYER_BOOK_CACHE_KEY) || 'null');
        if (!rec || rec.key !== key || !rec.book) return null;
        if (!(Date.now() - rec.at < PLAYER_BOOK_TTL_MS)) return null;
        return {book: new Map(Object.entries(rec.book)), used: rec.used | 0};
    } catch (e) { return null; }   // an unreadable cache is simply a miss
}

function player_book_cache_write(key, built) {
    try {
        const rec = JSON.stringify({key, at: Date.now(), used: built.used,
                                    book: Object.fromEntries(built.book)});
        if (rec.length > PLAYER_BOOK_CACHE_MAX) return;
        MephistoConfig.set(PLAYER_BOOK_CACHE_KEY, rec);
    } catch (e) { /* a book that will not serialise is simply not cached */ }
}

// The key carries the wins-only flag: the same games make a different book.
function maybe_player_book() {
    if (!config.player_book) { player_book_for = ''; return; }
    const who = parse_player_book_user();
    if (!who) return;
    const key = `${who.site}|${who.name.toLowerCase()}|${config.player_book_wins ? 'wins' : 'all'}`;
    if (key === player_book_for) return;
    if (lookup_cooling(player_book_failed, key)) return;   // failed under LOOKUP_RETRY_MS ago
    player_book_for = key;
    player_book = null;
    player_book_games = 0;
    const cached = player_book_cache_read(key);
    if (cached) {
        player_book = cached.book;
        player_book_games = cached.used;
        console.log(`Player book: ${cached.book.size} positions from ${cached.used} of ${who.name}'s games (cached)`);
        update_best_move(null);
        return;
    }
    chrome.runtime.sendMessage({playerBookLookup: {site: who.site, username: who.name}}, (res) => {
        void chrome.runtime.lastError;
        // a failed lookup un-latches so the next position tries again
        if (!res || res.error || !Array.isArray(res.games)) {
            if (player_book_for === key) player_book_for = '';
            player_book_failed = {who: key, at: Date.now()};
            console.warn('Mephisto: player book lookup failed -', res?.error || 'no response');
            return;
        }
        if (player_book_failed?.who === key) player_book_failed = null;
        if (player_book_for !== key) return;          // the setting changed while we waited
        const built = build_moves_book(res.games, who.name,
                                       {maxPly: PLAYER_BOOK_MAX_PLY, winsOnly: !!config.player_book_wins});
        player_book = built.book;
        player_book_games = built.used;
        // "no public games" is not cached for a week: a new account's first games land on the next load
        if (res.games.length) player_book_cache_write(key, built);
        console.log(`Player book: ${built.book.size} positions from ${built.used} of ${who.name}'s games`
                    + (config.player_book_wins ? ' (wins only)' : ''));
        update_best_move(null);                       // the label can appear without a new search
    });
}

// What that player played here, as {uci: count}, or null. Only ever on OUR turn: the key carries the
// side to move, so a position where it is their move is simply not in our half of the book.
function player_book_at(fen) {
    if (!config.player_book || !player_book || !fen) return null;
    // standard chess only: Atomic, Three-check, KotH and Antichess share the start array, so their first
    // positions matched and Autoplay played those moves unvetoed
    if (config.variant && config.variant !== 'chess') return null;
    const [placement, turn] = String(fen).split(' ');
    if (((turn === 'w') ? 'white' : 'black') !== our_side()) return null;
    const at = player_book.get(`${placement} ${turn}`);
    if (!at) return null;
    const total = Object.values(at).reduce((sum, n) => sum + n, 0);
    return (total >= PLAYER_BOOK_MIN) ? at : null;
}

// Weighted random, as the explorer book; the rail's legality check still stands after this.
function player_book_pick(fen) {
    const at = player_book_at(fen);
    if (!at) return null;
    const entries = Object.entries(at);
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    let roll = Math.random() * total;
    for (const [uci, n] of entries) if ((roll -= n) <= 0) return uci;
    return entries[entries.length - 1][0];
}

function player_book_label() {
    const at = player_book_at(last_eval.fen);
    if (!at) return '';
    const [uci, n] = Object.entries(at).sort((a, b) => b[1] - a[1])[0];
    const who = parse_player_book_user();
    return i18n('panel.msg.player_book', 'Book: {who} plays {move} here ({n}x)',
                {who: who ? who.name : '?', move: notate(last_eval.fen, uci), n});
}

// SECOND OPINION: what a human of the chosen rating plays here; where it parts from the engine is where a
// human loses the game. One pass on the Human Reply net and cache, so with Human Reply on it is free.
const SECOND_OPINION_LOW = 0.10;   // the engine's move played under 10% of the time at this rating
function request_second_opinion(fen, best) {
    if (!config.second_opinion) return;
    if (config.variant && config.variant !== 'chess') return;   // the nets know one game
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(best || '')) return;
    // latched on last_eval: a rebuild re-pushes the same fen and drops the answer, which must ask again
    if (last_eval.secondOpinionAt === fen) return;
    last_eval.secondOpinionAt = fen;
    const elo = threat_human_elo();   // an answer asked at the old rating must not land under the new one
    safety_human_choices(fen).then((list) => {
        if (!list || !list.length || last_eval.fen !== fen || threat_human_elo() !== elo) return;
        // the whole answer is kept: the engine's move changes as the search deepens, so
        // second_opinion_disagrees() judges against the move on screen
        last_eval.secondOpinion = {uci: list[0].uci, prob: list[0].prob, list};
        update_best_move(null);
        draw_moves();
    }).catch(() => {});
}
// Shares the Human Reply rating: a change asks again. The choices cache is cleared here because it is read
// before ensure_threat_human retunes (and clears) it.
function second_opinion_rating_changed() {
    last_eval.secondOpinion = null;
    last_eval.secondOpinionAt = '';
    safety_human_cache.clear();
    if (last_eval.fen && last_eval.bestmove) request_second_opinion(last_eval.fen, last_eval.bestmove);
}

// "Disagrees": the net rates the engine's current move (lines[0], as the H arrow) as one this player
// would rarely find, not just a different top pick.
function second_opinion_disagrees(o) {
    const best = last_eval.lines?.[0]?.move || last_eval.bestmove;
    if (!o || !best || o.uci === best) return false;
    const forEngine = (o.list || []).find(m => m.uci === best);
    return (forEngine ? forEngine.prob : 0) < SECOND_OPINION_LOW;
}

// No article before {elo}: the dial runs 600-2600, and 800 and 1800 read 'An', not 'A'.
function second_opinion_label() {
    const o = config.second_opinion ? last_eval.secondOpinion : null;
    if (!o) return '';
    const vars = {elo: threat_human_elo(), move: notate(last_eval.fen, o.uci), pct: (o.prob * 100).toFixed(0)};
    return second_opinion_disagrees(o)
        ? i18n('panel.msg.second_opinion_off', '{elo}-rated players play {move} ({pct}%) - and almost never the engine\'s', vars)
        : i18n('panel.msg.second_opinion', '{elo}-rated players play {move} ({pct}%)', vars);
}

// Suggest a Human Error, panel half: computed once per position when settled (the first frame at this
// depth with all lines in, or the bestmove) so it does not change between frames. Depth 12 is a
// judgement, not a measurement: past early-iteration swings, shown within seconds on 20 lines.
const HUMAN_ERROR_MIN_DEPTH = 12;
const HUMAN_ERROR_COLOR = '#a0522d';   // sienna: in no LINE_COLORS, forced, book, threat or refutation family
// WCAG contrast of two '#rrggbb' colours
function contrast_hex(a, b) {
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [d, l] = [lum(a), lum(b)].sort((x, y) => x - y);
    return (l + 0.05) / (d + 0.05);
}
// `hex` mixed toward `toward` in 5% steps until it reads at 4.5:1 on `bg`. `alpha` is the opacity the
// text is drawn at (a parent's opacity blends it into `bg`, so it must be judged as seen).
function readable_hex(hex, bg, toward, alpha = 1) {
    const blend = (x, y, f) => '#' + [1, 3, 5].map(i => {
        const a = parseInt(x.slice(i, i + 2), 16), b = parseInt(y.slice(i, i + 2), 16);
        return Math.round(a + (b - a) * f).toString(16).padStart(2, '0');
    }).join('');
    const mix = (f) => blend(hex, toward, f);
    for (let k = 0; k < 20; k++) if (contrast_hex(blend(bg, mix(k / 20), alpha), bg) >= 4.5) return mix(k / 20);
    return toward;
}
const READOUT_EXTRA_OPACITY = 0.75;     // popup.css .line1-extra: KEEP IN STEP
let human_error_state = {fen: '', pick: null, done: false, basis: ''};

// A Maia option is on (Human-Like Mistakes by default), so its net is loaded; this option never asks for
// the 88 MB download itself and picks from the engine's lines without it.
function human_error_maia_expected() {
    return (!config.variant || config.variant === 'chess')
        && humanize_flag('humanize_maia', HZ_MAIA_DEFAULT);
}

// The shallow read for the hidden-error preference (depth-2 scores, HIDDEN ERRORS); null without one.
function human_error_hidden_of() {
    return last_eval.shallow ? (uci) => hz_hidden_of(last_eval.shallow, uci) : null;
}

function human_error_compute(fen, lines, probs) {
    const usable = lines.filter(l => l && l.move && l.pv);
    if (usable.length < 2) return null;
    const best = usable[0];
    const bestCp = line_cp_ours(best);
    if (bestCp <= -90000) return null;          // already mated: nothing to add
    const wpBest = win_percent(bestCp);
    const cands = usable.slice(1).map(l => {
        const cp = line_cp_ours(l);
        return {move: l.move, cp, drop: Math.max(0, wpBest - win_percent(cp)),
                // pawns only when neither side of the comparison is a mate
                cpLoss: (Math.abs(bestCp) < 90000 && Math.abs(cp) < 90000) ? bestCp - cp : null};
    });
    let bestX;
    const bestExposure = () => (bestX !== undefined) ? bestX : (bestX = hz_exposure(Chess, config.variant, fen, best.move));
    return hz_human_error_pick(cands, {
        probs,
        typeOf: hz_type_classifier(Chess, config.variant, fen),
        hiddenOf: human_error_hidden_of(),
        hangsOf: (uci) => hz_hangs(Chess, config.variant, fen, uci, bestExposure()),
        rnd: hz_seeded(fen),
    });
}

// terminal = the search ended (bestmove): decide now with what there is. Otherwise only once settled.
function refresh_human_error(terminal) {
    if (!config.human_error || ONE_PASS_ENGINES.includes(config.engine) || !our_turn_now()) return;
    const fen = last_eval.fen;
    if (!fen) return;
    if (human_error_state.fen !== fen) human_error_state = {fen, pick: null, done: false, basis: ''};
    const st = human_error_state;
    const probs = hz_maia_probs(fen);
    // an engine-only pick made before Maia answered is replaced once by the Maia one
    if (st.done && !(st.basis === 'engine' && probs)) return;
    const lines = (last_eval.lines || []).filter(l => l && l.move && l.pv);
    if (!terminal) {
        if (!(lines[0] && lines[0].depth >= HUMAN_ERROR_MIN_DEPTH)) return;
        if (lines.length < Math.min(effective_multipv(), last_eval.activeLines || 1)) return;   // depth still arriving
        if (human_error_maia_expected() && !probs) return;   // the bestmove settles it if Maia never answers
    }
    const before = st.pick ? st.pick.move : null;
    st.done = true;
    st.basis = probs ? 'maia' : 'engine';
    st.pick = human_error_compute(fen, lines, probs);
    if ((st.pick ? st.pick.move : null) !== before) { update_best_move(null); draw_moves(); }
}

function human_error_shown() {
    const st = human_error_state;
    return (config.human_error && st.pick && st.fen === last_eval.fen) ? st.pick : null;
}

function human_error_label() {
    const p = human_error_shown();
    if (!p) return '';
    const mark = HZ_ERR_MARK[p.cls] || '';
    const loss = p.cpLoss != null ? `-${(p.cpLoss / 100).toFixed(1)}` : `-${Math.round(p.drop)}%`;
    const name = HZ_ERR_NAME[p.cls];
    const text = i18n('panel.msg.human_error', 'Human error: {move} {loss} ({kind})',
        {move: notate(last_eval.fen, p.move) + mark, loss,
         kind: i18n('panel.human_error.' + name, name)});
    // The arrow's hue, shaded per theme: raw sienna under .line1-extra's opacity read
    // 2.3:1 on the dark panel and 3.1:1 on the light one, the colour-blind indigo 1.3:1 on dark.
    const c = user_color('arrow_color_human_error', HUMAN_ERROR_COLOR);
    return `<span class="human-error" style="--he-light:${readable_hex(c, '#f0f0f0', '#000000', READOUT_EXTRA_OPACITY)};`
        + `--he-dark:${readable_hex(c, '#16171b', '#ffffff', READOUT_EXTRA_OPACITY)}">${text}</span>`;
}

function human_reply_label() {
    if (!config.threat_analysis || !config.threat_human || !last_eval.humanReply) return '';
    const r = last_eval.humanReply;
    return i18n('panel.msg.human_reply', '{elo}-rated players likely reply {move} ({pct}%)',
                {elo: threat_human_elo(), move: notate_after_best(r.uci), pct: (r.prob * 100).toFixed(0)});
}

// the reply is a move in the position AFTER our best move, so its SAN must be built there
function notate_after_best(uci) {
    try {
        const c = new Chess(config.variant, last_eval.fen);
        c.move({from: last_eval.bestmove.slice(0, 2), to: last_eval.bestmove.slice(2, 4), promotion: last_eval.bestmove[4]});
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        return mv ? mv.san : uci;
    } catch (e) { return uci; }
}

function draw_threat() {
    if (last_eval.threat) {
        draw_move(last_eval.threat, user_color('arrow_color_threat', '#bf0000'), PANEL_ROOT.getElementById('response-annotations'),
                  undefined, 0, '', arrow_side(1));   // the opponent's reply to our best move
    }
}

// A flip re-renders only the squares. The arrow layers were drawn in screen coordinates for the old
// orientation (get_coord), and the bar and WDL read from the bottom player's side: with no engine frame
// coming (search done, a one-pass net) a site flip on the same position left them on mirrored squares.
function redraw_after_flip() {
    const bar = PANEL_ROOT.getElementById('eval-bar-white');
    if (bar?.style.height) set_eval_bar_fill(bar, parseFloat(bar.style.height) / 100);
    if (last_eval.lines?.[0]) render_wdl(last_eval.lines[0]);
    const overlay = PANEL_ROOT.getElementById('move-annotations');
    const had_badge = !!overlay?.querySelector('.move-class-badge');
    clear_annotations();
    if (!config.simon_says_mode) draw_moves();
    // The last-move class badge is painted only at the end of draw_moves. Simon Says skips draw_moves here (the
    // reveal that drew its badge read the old position's line), so a showing badge would be wiped for good.
    if (had_badge && !overlay.querySelector('.move-class-badge')) draw_last_move_class();
    if (config.threat_analysis) {
        draw_threat();
        draw_human_reply();
    }
    draw_safety_net();
    draw_book_moves();
}

// See the config note: values <= 1 are the pre-3.1.229 fraction, everything else is a percentage.
function read_arrow_opacity() {
    const raw = JSON.parse(MephistoConfig.get('arrow_opacity'));
    if (!Number.isFinite(raw) || raw <= 0) return 75;
    // < 1, not <= 1: the slider's stop 1 (1%) must not read as the old fraction 1.0, full strength
    return Math.max(1, Math.min(100, raw < 1 ? Math.round(raw * 100) : Math.round(raw)));
}

function arrow_alpha(base) {
    const pct = Number(config.arrow_opacity);
    const frac = (Number.isFinite(pct) ? pct : 75) / 100;
    // Arrow Opacity scaled against this overlay's baseline, so 75 leaves every arrow as it was; floored
    // so the slider's bottom end cannot render an invisible arrow
    return Math.max(0.05, Math.min(1, base * (frac / 0.75))).toFixed(3);
}

// Arrow Evals From: 'white', 'mine' (the side you play) or 'mover' (whoever plays the arrow). One switch
// for the engine's arrows and yours, so a +1.2 never means different sides on two arrows. The list is
// inline: the config is read at boot, above this line, while a const would be in its dead zone.
function arrow_eval_side_of(v) { return ['white', 'mine', 'mover'].includes(v) ? v : 'white'; }
function arrow_pov_sign(stm) {
    const side = config.arrow_eval_side;
    if (side === 'mine') return our_side() === 'black' ? -1 : 1;
    if (side === 'mover') return stm === 'b' ? -1 : 1;
    return 1;
}
// a White's-view {cp}|{mate} -> the same in the chosen view
function arrow_pov(white, stm) {
    if (!white) return white;
    const s = arrow_pov_sign(stm);
    return white.mate != null ? {mate: s * white.mate} : {cp: s * white.cp};
}

// An arrow's eval from the Arrow Evals From side; mate is #N (#3 for the side named, #-3 against it),
// as a mate is not a number of pawns.
function arrow_label(line) {
    // a human model's lines share one position eval, so its label is the move's probability, shown
    // under either numbering toggle; both off is a bare arrow
    if (line?.maiaprob != null) {
        if (!config.arrow_rank && !config.arrow_labels) return '';
        // maiaprob is in 1/10000: under 0.5% it rounded to '0%', which reads as 'never played'
        return line.maiaprob > 0 && line.maiaprob < 50 ? '<1%' : `${Math.round(line.maiaprob / 100)}%`;
    }
    if (!line || !config.arrow_labels) return '';
    // line.score / line.mate are already White-relative (on_engine_response flips once); no flip by `turn`
    // here, and no Math.abs: a mate for you and against you must differ
    const sign = arrow_pov_sign(turn);
    if (Number.isFinite(line.mate) && line.mate !== 0) return `#${sign * line.mate}`;
    if (!Number.isFinite(line.score)) return '';
    return pawns_text(sign * line.score);
}

// In the page a root-relative path resolves against the SITE (a request to chess.com or lichess for a
// file only we have), so arrows use the inlined data: URIs or no image; the toolbar popup is our own page.
function arrow_piece_src(id) {
    if (PANEL_ASSETS?.pieces?.[id]) return PANEL_ASSETS.pieces[id];
    if (IS_CONTENT_SCRIPT) return '';
    const [pieceSet, ext] = config.pieces.split('.');
    return `/res/chesspieces/${pieceSet}/${id}.${ext}`;
}

// The side making THAT move: `turn` is right only for even plies; the threat, the human reply and odd
// plies are the opponent's (a white queen on d1 for Black's d2d1q).
function arrow_side(ply = 0) {
    if (ply % 2 === 0 || !turn) return turn;
    return turn === 'w' ? 'b' : 'w';
}

function draw_move(move, color, overlay, stroke_width = 0.225, rank = 0, label = '', side = turn, slot = 0) {
    if (!move || move === '(none)') {
        overlay.lastElementChild?.remove();
        return; // hide overlay on win/loss
    }
    if (stroke_width === 0) return; // a caller asking for no arrow gets none; strokeFunc's floor is MIN_STROKE

    function get_coord(square) {
        const x = square[0].charCodeAt(0) - 'a'.charCodeAt(0) + 1;
        const y = parseInt(square[1]);
        return (board.orientation() === 'white') ? {x, y} : {x: 9 - x, y: 9 - y};
    }

    if (move.includes('@')) {
        const coord = get_coord(move.substring(2, 4));
        const x = 0.5 + (coord.x - 1);
        const y = 8 - (0.5 + (coord.y - 1));
        const imgX = 43 * (coord.x - 1);
        const imgY = 43 * (8 - coord.y);

        const MAX_STROKE = 0.25;
        stroke_width = 0.1 * stroke_width / MAX_STROKE;
        const stroke_diff = (MAX_STROKE - stroke_width) / 10;

        const pieceIdentifier = side + move[0];
        const piecePath = arrow_piece_src(pieceIdentifier);
        overlay.insertAdjacentHTML('beforeend', `
            ${piecePath ? `<img style='position: absolute; z-index: -1; left: ${imgX}px; top: ${imgY}px; opacity: 0.4;' width='43px'
                height='43px' src='${piecePath}' alt='${pieceIdentifier}'>` : ''}
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='344px' height='344px' viewBox='0, 0, 8, 8'>
                <circle cx='${x}' cy='${y}' r='${0.45 + stroke_diff}' fill='transparent' opacity='0.4' stroke='${color}' stroke-width='${stroke_width}' />
                ${arrow_badge_svg(x, y, color, rank, label, slot)}
            </svg>
        `);
    } else {
        const from = get_coord(move.substring(0, 2)), to = get_coord(move.substring(2, 4));
        const x0 = 0.5 + (from.x - 1);
        const y0 = 8 - (0.5 + (from.y - 1));
        const x1 = 0.5 + (to.x - 1);
        const y1 = 8 - (0.5 + (to.y - 1));

        const dx = x1 - x0;
        const dy = y1 - y0;
        const d = Math.sqrt(dx * dx + dy * dy);
        const ax0 = x0 + 0.1 * (dx / d);
        const ay0 = y0 + 0.1 * (dy / d);
        const ax1 = x1 - 0.4 * (dx / d);
        const ay1 = y1 - 0.4 * (dy / d);

        const marker_id = color.replace(/[ ,()]/g, '-');
        overlay.insertAdjacentHTML('beforeend', `
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='344px' height='344px' viewBox='0, 0, 8, 8'>
                <defs>
                    <marker id='arrow-${marker_id}' markerWidth='13' markerHeight='13' refX='1' refY='7' orient='auto'>
                        <path d='M1,5.75 L3,7 L1,8.25' fill='${color}' />
                    </marker>
                </defs>
                <line x1='${ax0}' y1='${ay0}' x2='${ax1}' y2='${ay1}' stroke='${color}' fill='${color}' opacity='${arrow_alpha(0.4)}'
                    stroke-width='${stroke_width}' marker-end='url(#arrow-${marker_id})'/>
                ${arrow_badge_svg(x1, y1, color, rank, label, slot, dy < 0)}
            </svg>
        `);

        if (move.length === 5) {
            const imgX = 43 * (to.x - 1);
            const imgY = 43 * (8 - to.y);
            const pieceIdentifier = side + move[4].toUpperCase();   // 'q' -> wQ, the file / asset name
            const piecePath = arrow_piece_src(pieceIdentifier);
            if (piecePath) overlay.insertAdjacentHTML('beforeend', `
                <img style='position: absolute; z-index: -1; left: ${imgX}px; top: ${imgY}px; opacity: 0.4;' width='43px'
                    height='43px' src='${piecePath}' alt='${pieceIdentifier}'>
            `);
        }
    }
}

// Rank badge and eval at the arrow's head, in board units (viewBox 0..8) so it scales with the board.
// The badge sits above the head and the label below it; `from_below` (the shaft climbs into the head
// square, every forward move of the side at the bottom) mirrors the two, because a label below was
// drawn on its own shaft: blue '70%' on the blue e2-e4 line. The label is a pill in the arrow colour
// with black or white text (arrow_badge_ink), as the badge is: arrow-coloured text with a thin outline
// read about 1.9:1 on a dark square.
// The pill is 0.28 tall at 0.36 from the centre, so a mirrored label and the one of the square next to
// it (or a badge and the label of the square above) only touch.
// `slot` k > 0 is the k-th labelled arrow on the same target: its badge moves sideways towards the
// board's centre and its label stacks on its side of the head (on the badge's side, past the badge,
// where that leaves the board).
function arrow_badge_svg(x1, y1, color, rank, label, slot = 0, from_below = false) {
    if (!rank && !label) return '';
    const parts = [];
    const side = from_below ? -1 : 1;   // +1: badge above the head, label below
    const PILL_H = 0.28, STEP = 0.3;   // a step taller than the pill, so stacked labels never touch
    const bx = x1 + (x1 < 4 ? 1 : -1) * 0.38 * slot;
    const by = y1 - side * 0.34;
    let ly = y1 + side * (0.36 + STEP * slot);
    if (slot && (ly - PILL_H / 2 < 0 || ly + PILL_H / 2 > 8)) ly = y1 - side * (0.66 + STEP * (slot - 1));
    ly = Math.min(8 - PILL_H / 2, Math.max(PILL_H / 2, ly));   // the edge rank's label stays on the board
    const ink = arrow_badge_ink(color);
    if (rank) {
        parts.push(`<circle cx='${bx}' cy='${by}' r='0.17' fill='${color}' opacity='0.92'/>` +
            `<text x='${bx}' y='${by}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.24' font-weight='700' fill='${ink}'>${rank}</text>`);
    }
    if (label) {
        const text = String(label);
        // escaped, not stripped: the label is interpolated into markup, and a Maia '<1%' must keep its '<'
        const safe = text.replace(/[<>&]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'})[c]);
        const w = 0.12 + 0.16 * text.length;   // ~0.6 em a character at 0.26 bold, plus a margin
        parts.push(`<rect x='${x1 - w / 2}' y='${ly - PILL_H / 2}' width='${w}' height='${PILL_H}' rx='${PILL_H / 2}'` +
            ` fill='${color}' opacity='0.92'/>` +
            `<text x='${x1}' y='${ly}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.26' font-weight='700' fill='${ink}'>${safe}</text>`);
    }
    return parts.join('');
}

// replaceChildren, not a remove-elements loop, which left template whitespace as text nodes: measured
// 4.9 ms of arrow drawing per search fresh, 584 ms after 500 searches; flat ~2 ms with this.
function clear_annotations() {
    PANEL_ROOT.getElementById('move-annotations').replaceChildren();
    PANEL_ROOT.getElementById('response-annotations').replaceChildren();
    PANEL_ROOT.getElementById('net-annotations')?.replaceChildren();
}

function toggle_calculating(on) {
    prog = 0;
    is_calculating = on;
    if (is_calculating) {
        // only the progress bar until depth 1 (a few ms): a "Calculating..." placeholder looked frozen,
        // and the previous position's text is stale
        update_best_move(`<progress id='progBar' value='2' max='100'>`);
    }
}

// Failure comes back as a value, not a rejection: the toolbar popup's runtime message cannot carry one.
// The notice is held because the next engine frame would clear it.
function backend_refused(e) {
    console.warn('Mephisto: python backend did not answer:', e);
    bgTrace('backend click refused', {e: String(e)});
    // a clicker that answered with an error is running, so its reason is shown; a 404 is a copy started
    // before /performDrag existed (an update replaces the file, not the running process)
    set_idle_reason(e && e.backendStatus === 404
        ? i18n('panel.msg.backend_old', 'The running mephisto-clicker.py is an older copy without drag support, so this move used normal clicks. Restart it from this version\'s src/scripts folder.')
        : e && e.backendStatus
        ? i18n('panel.msg.backend_error', 'mephisto-clicker.py answered with an error ({reason}), so moves are using normal clicks for now. Its window shows the details.',
               {reason: e.backendReason})
        : i18n('panel.msg.backend_down', 'Python Backend is not answering on localhost:8080, so moves are using normal clicks. Start mephisto-clicker.py, or switch the setting off.'));
    idle_hold_until = Date.now() + 10000;
    return {backendFailed: true};
}

// Chrome would not attach its debugger (another extension's frame, a policy): said and held, and answered
// as a refusal, or Autoplay re-played the move every few seconds.
function debugger_refused(err) {
    console.warn('Mephisto: Chrome refused the debugger click:', err);
    bgTrace('debugger click refused', {e: String(err)});
    set_idle_reason(err_line('MPH-E10', {detail: String(err).replace(/^Error: /, '').slice(0, 120)}));
    idle_hold_until = Date.now() + 10000;
    return {clickRefused: String(err)};
}

// `through`: the content script's token for a click under its panel; the worker hands it back at the press
async function dispatch_click_event(x, y, tabId, travelMs, sentAt, backend, through) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        // NaN/undefined coords (e.g. a crazyhouse drop move) serialize badly and the debugger rejects them
        console.warn(`Ignoring click with invalid coordinates: (${x}, ${y})`);
        return;
    }
    if (backend) {
        // the python clicker moves the real mouse itself
        try { await request_backend_click(x, y); return; } catch (e) { return backend_refused(e); }
    }
    return request_debugger_click(x, y, tabId, travelMs, sentAt, through);
}

async function dispatch_drag_event(x1, y1, x2, y2, tabId, travelMs, backend, through) {
    if (![x1, y1, x2, y2].every(Number.isFinite)) {
        console.warn(`Ignoring drag with invalid coordinates: (${x1}, ${y1}) -> (${x2}, ${y2})`);
        return;
    }
    // a real drag: the content script asks for one exactly where click-click does not play (mustDrag);
    // travelMs carries its drag floor
    if (backend) {
        try { await request_backend_drag(x1, y1, x2, y2, travelMs); return; }
        catch (e) { return backend_refused(e); }
    }
    const id = await resolve_click_tab(tabId);
    try {
        const r = await chrome.runtime.sendMessage({cdpDrag: true, tabId: id, x1, y1, x2, y2, travelMs, through});
        if (r?.refused) return debugger_refused(r.error);
        if (r?.error) console.warn('CDP drag failed:', r.error);
    } catch (e) {
        console.warn('CDP drag failed:', e);
    }
}

function resolve_click_tab(tabId) {
    // prefer the game tab (content-script sender); fall back to the active tab if unknown
    if (tabId) return Promise.resolve(tabId);
    if (MY_TAB_ID) return Promise.resolve(MY_TAB_ID);
    if (IS_CONTENT_SCRIPT) return Promise.resolve(null); // chrome.tabs doesn't exist here
    return new Promise(res => chrome.tabs.query({active: true, currentWindow: true}, t => res(t[0]?.id)));
}

async function request_debugger_click(x, y, tabId, travelMs, sentAt, through) {
    // The background owns chrome.debugger (not available to a content script); still a TRUSTED click. It
    // traces a cursor path over travelMs first, so awaiting it paces the move.
    const id = await resolve_click_tab(tabId);
    if (!id) { console.warn('[Mephisto/bg] click dropped: no tab id resolved'); return; }
    // A click MUST settle: the move sequence awaits it to clear the content script's `moving` guard, and a
    // lost round-trip wedged every move for 15 s. The move's own check decides whether it worked.
    // reached = content -> panel -> here.
    const reachedMs = Number.isFinite(sentAt) ? Math.max(0, Date.now() - sentAt) : null;
    const waitMs = click_timeout_ms(travelMs);
    const settled = await Promise.race([
        do_debugger_click(id, x, y, travelMs, through),
        new Promise((r) => setTimeout(() => r('timeout'), waitMs)),
    ]);
    if (settled === 'timeout') {
        bgTrace('click TIMED OUT', {x: Math.round(x), y: Math.round(y), ms: waitMs});
        console.warn('Mephisto: CDP click did not return in time -- continuing');
        return {reachedMs, timeout: true};
    }
    return {reachedMs, ...(settled || {})};
}

// Generous against a woken service worker, far below the stale-`moving` budget.
const CLICK_TIMEOUT_MS = 3000;
// The worker answers only after it has drawn the whole path (travelMs), so the wait starts after it, as
// the worker's own CDP_CLICK_GRACE_MS deadline does. A flat 3 s gave up on a long Move Time's click while
// it was still being drawn: the target click started at once, and two paths interleaved on one tab.
// Both clicks of a move together stay inside the content script's movingBudget (all travel + 15 s).
function click_timeout_ms(travelMs) {
    return CLICK_TIMEOUT_MS + Math.max(0, Number(travelMs) || 0);
}

async function do_debugger_click(id, x, y, travelMs, through) {
    if (document.hidden) console.log('[Mephisto/bg] CDP click ->', {tab: id, x: Math.round(x), y: Math.round(y)});
    try {
        // sentAt lets the worker measure the hop into itself -- see the note on hopWorstMs.
        const askedAt = Date.now();
        const r = await chrome.runtime.sendMessage({cdpClick: true, tabId: id, x, y, travelMs,
                                                    sentAt: askedAt, through});
        if (r?.refused) return {...debugger_refused(r.error), roundMs: Date.now() - askedAt};
        if (r?.error) console.warn('CDP click failed:', r.error);
        // roundMs - workerMs = the two message hops plus whatever kept THIS realm from resuming.
        return {roundMs: Date.now() - askedAt, workerMs: r?.workerMs, disp: r?.disp, dispMs: r?.dispMs};
    } catch (e) {
        console.warn('CDP click failed:', e);
    }
}


// A clicker that answers with an error (its origin guard's 403, a crash's 500) did not click either,
// so it counts as refused like one that is not running.
async function backend_clicked(res) {
    if (!res.ok) {
        // the clicker answers {"error": ...}; anything else (an old copy's HTML 500 page) is not shown
        let detail = '';
        try { detail = String(JSON.parse(await res.text())?.error || '').slice(0, 240); } catch (e) { /* not JSON */ }
        const err = new Error(`mephisto-clicker.py answered HTTP ${res.status}${detail ? ': ' + detail : ''}`);
        err.backendStatus = res.status;
        err.backendReason = `HTTP ${res.status}${detail ? ': ' + detail : ''}`;
        throw err;
    }
    return res;
}

async function request_backend_click(x, y) {
    return call_backend(`http://localhost:8080/performClick`, {x, y}).then(backend_clicked);
}

async function request_backend_drag(x0, y0, x1, y1, ms) {
    return call_backend('http://localhost:8080/performDrag', {x0, y0, x1, y1, ms: Number.isFinite(ms) ? ms : 0}).then(backend_clicked);
}

// MACHINE CALIBRATION: equal nodes travel between machines, equal milliseconds do not. The NPS seen in
// normal play gives the search time for a reference node count, OFFERED once per install, applied only on
// a click (never silently rewriting a setting).
const CALIBRATION_TARGET_NODES = 1_500_000; // ~ what 300ms buys on the reference machine
const CALIBRATION_SAMPLES = 8;              // searches to median before saying anything (one sample each)
const CALIBRATION_MIN_MS = 200, CALIBRATION_MAX_MS = 2000;
let nps_samples = [];
let nps_sample_search = null;               // the search (its last_eval) the newest sample came from

// `search`: the reading's last_eval. One search reports depth 12, 13, 14...: each frame replaces that
// search's sample, so the median is over 8 searches, not the first 8 frames of one or two.
function record_nps_sample(nps, search) {
    if (nps_samples === null) return;                 // already suggested (or dismissed) this install
    if (!Number.isFinite(nps) || nps <= 0) return;
    if (search && search === nps_sample_search && nps_samples.length) nps_samples[nps_samples.length - 1] = nps;
    else nps_samples.push(nps);
    nps_sample_search = search;
    if (nps_samples.length >= CALIBRATION_SAMPLES) maybe_suggest_calibration();
}

function suggested_compute_time(npsMedian) {
    const ms = Math.round((CALIBRATION_TARGET_NODES / npsMedian) * 1000);
    return Math.max(CALIBRATION_MIN_MS, Math.min(CALIBRATION_MAX_MS, Math.round(ms / 50) * 50));
}

function maybe_suggest_calibration() {
    const samples = nps_samples;
    nps_samples = null;                               // one offer per install, whatever happens next
    try {
        // only on a fresh install (onInstalled 'install'), or it turned up mid-game months later
        if (MephistoConfig.get('calibrate_pending') !== 'true') return;
        if (MephistoConfig.get('calibrated') === 'true') return; // already answered
        const sorted = [...samples].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const want = suggested_compute_time(median);
        // RAW strings, as the service worker writes them (every other key is JSON); `save` is local to
        // init_quick_settings, and calling it threw into the catch so this notice never showed
        MephistoConfig.set('calibrate_pending', 'false'); // spent: offered once, taken or not
        // a depth needs no calibrating; inlined, not searching_by_depth(): a helper out of scope would throw
        // into the catch and silently disable the notice
        if (config.search_mode === 'depth') return;
        if (Math.abs(want - config.compute_time) < Math.max(100, config.compute_time * 0.25)) return;
        const el = PANEL_ROOT.getElementById('calibrate-notice');
        if (!el) return;
        el.textContent = i18n('panel.calibrated', 'This machine measures {nps}M nps - ', {nps: fmt_num(median / 1e6, 1)}) +
            i18n('panel.calibrated_apply', 'Search Time {want} ms matches the reference strength (now {now} ms). Click to apply.',
                {want, now: config.compute_time});
        show_notice(el);
        el.onclick = (e) => {
            e.preventDefault();
            config.compute_time = want;
            MephistoConfig.set('compute_time', JSON.stringify(want)); // ordinary config key -> JSON
            MephistoConfig.set('calibrated', 'true');                 // raw flag, read as === 'true'
            const box = PANEL_ROOT.getElementById('qs_search');
            if (box) box.value = want;
            hide_notice(el);
            push_config();
            console.log(`Mephisto: search time calibrated to ${want}ms from ${(median / 1e6).toFixed(2)}M nps`);
        };
        el.onkeydown = notice_key;
    } catch (e) { /* a suggestion is a nicety -- never let it break the panel */ }
}

// ENGINE ADVICE: a two-core laptop on the 112MB net crawls. The speed is MEASURED (live nps against a
// fixed-depth bench on its own client); offered once per install, applied on a click. Two candidates
// only (a native Stockfish, else the small net): benching every net would load half a gigabyte.
const ENGINE_ADVICE_CORES = 4;        // above this the heavy net is fine; say nothing
const ENGINE_ADVICE_MARGIN = 1.5;     // measured speed-up worth interrupting someone for
const ENGINE_ADVICE_DEPTH = 12;       // the live samples' depth floor, so both numbers compare
const ENGINE_ADVICE_SAMPLES = 4;      // live readings before the current engine's speed is settled
const ENGINE_ADVICE_TIMEOUT = 30000;  // a bench that never finishes must not leave a client behind
const BIG_NET_WASM = ['stockfish-19-nnue', 'stockfish-18-nnue'];
// SF19's 1.2MB small net benches more nodes than the full build (SF18 Small's is 15MB).
const SMALL_NET_WASM = 'stockfish-19-small-nnue';
let advice_nps = [];                  // live nps readings for the engine in use (null once spent)

// Pure, so it can be run. `nativeSf`: a native Stockfish whose host answered the probe, or null.
function engine_advice({engine, cores, nativeSf, currentNps, candidateNps}) {
    if (!BIG_NET_WASM.includes(engine)) return null;   // only the heavy defaults are worth advising off
    // a native host is the same engine without the browser tax, and installed: no bench needed
    if (nativeSf) return {engine: nativeSf, why: 'native'};
    if (!(cores > 0) || cores > ENGINE_ADVICE_CORES) return null;
    if (!(currentNps > 0) || !(candidateNps > 0)) return null;
    // measured: the small net is not automatically faster
    if (candidateNps < currentNps * ENGINE_ADVICE_MARGIN) return null;
    return {engine: SMALL_NET_WASM, why: 'small', currentNps, candidateNps};
}

// The first native Stockfish still visible: hide_unavailable_natives() hid those whose host did not answer,
// so visible IS installed, on any build's lineup.
function installed_native_sf() {
    const sel = PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return null;
    const opt = [...sel.options].find(o => !o.hidden && /^sf/.test(o.value)
                                           && NATIVE_ENGINES.includes(o.value));
    return opt ? opt.value : null;
}

// One fixed-depth search on an isolated offscreen client: the nps at the target depth, or null on any
// failure.
let bench_sink = null;
const bench_client = () => ENGINE_CLIENT + ':bn';
function bench_engine(engine, depth) {
    return new Promise((resolve) => {
        let done = false, nps = 0, timer = null;
        const finish = (v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            bench_sink = null;
            try { chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'dispose'}); }
            catch (e) { /* the offscreen document is already gone */ }
            resolve(v);
        };
        bench_sink = (msg) => {
            if (msg.kind === 'error') return finish(null);
            if (msg.kind === 'ready') {
                send_bench_uci('position startpos');
                send_bench_uci(`go depth ${depth}`);
                return;
            }
            if (msg.kind !== 'line') return;
            const line = msg.line || '';
            const d = /\bdepth (\d+)/.exec(line), n = /\bnps (\d+)/.exec(line);
            if (d && n && Number(d[1]) >= depth) nps = Number(n[1]);
            if (/^bestmove\b/.test(line)) finish(nps || null);
        };
        timer = setTimeout(() => finish(null), ENGINE_ADVICE_TIMEOUT);
        try {
            chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'init',
                                        engine, variant: 'chess'});
        } catch (e) { finish(null); }
    });
}
function send_bench_uci(line) {
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: bench_client(), cmd: 'uci', line}); }
    catch (e) { /* offscreen gone; the timeout closes the bench */ }
}

function record_advice_nps(nps) {
    // full: a deferred bench (below) keeps its samples, and an open-ended search must not grow them
    if (advice_nps === null || advice_nps.length >= ENGINE_ADVICE_SAMPLES
        || !Number.isFinite(nps) || nps <= 0) return;
    advice_nps.push(nps);
    if (advice_nps.length >= ENGINE_ADVICE_SAMPLES) maybe_advise_engine();
}

async function maybe_advise_engine() {
    const samples = advice_nps;
    advice_nps = null;                                 // one look per panel, whatever happens next
    try {
        if (MephistoConfig.get('engine_advised') === 'true') return;  // raw flag, like `calibrated`
        const cores = navigator.hardwareConcurrency || 0;
        const nativeSf = installed_native_sf();
        // The cheap answer first: an installed native needs no bench at all.
        let advice = engine_advice({engine: config.engine, cores, nativeSf, currentNps: 0, candidateNps: 0});
        if (!advice) {
            if (!BIG_NET_WASM.includes(config.engine) || !(cores > 0) || cores > ENGINE_ADVICE_CORES) return;
            // The bench competes for these cores, so it waits for an idle panel. search_active, not
            // is_calculating (false from the depth-1 paint, so the bench ran beside every search). Retried
            // from the WASM bestmove branch; a `go infinite`-only panel is never benched: none beats biased.
            if (search_active) { advice_nps = samples; return; }   // put the samples back; try again later
            const sorted = [...samples].sort((a, b) => a - b);
            const currentNps = sorted[Math.floor(sorted.length / 2)];
            const candidateNps = await bench_engine(SMALL_NET_WASM, ENGINE_ADVICE_DEPTH);
            advice = engine_advice({engine: config.engine, cores, nativeSf, currentNps, candidateNps});
            if (advice) console.log(`Mephisto: ${config.engine} ${(currentNps / 1000).toFixed(0)}k nps here, `
                + `${SMALL_NET_WASM} ${(candidateNps / 1000).toFixed(0)}k at depth ${ENGINE_ADVICE_DEPTH}`);
        }
        MephistoConfig.set('engine_advised', 'true');   // spent: measured once, said or not
        if (!advice) return;
        show_engine_advice(advice);
    } catch (e) { /* advice is a nicety -- never let it break the panel */ }
}

function show_engine_advice(advice) {
    const el = PANEL_ROOT.getElementById('engine-notice');
    const sel = PANEL_ROOT.getElementById('qs_engine');
    if (!el || !sel) return;
    const nameOf = (id) => [...sel.options].find(o => o.value === id)?.textContent?.trim() || id;
    el.textContent = advice.why === 'native'
        ? i18n('panel.engine_advice_native',
            '{name} is installed and runs outside the browser, which is faster here. Click to switch.',
            {name: nameOf(advice.engine)})
        // the count stands after a label, not before a noun: '1 cores', Russian 'ядер' and Polish
        // 'rdzeni' (wrong for 1-4, the only counts this notice shows) need plural rules i18n() lacks
        : i18n('panel.engine_advice_small',
            'Cores here: {cores}. {from} measures {a}k nps, {to} measures {b}k. Click to switch.',
            {cores: navigator.hardwareConcurrency || 0, from: nameOf(config.engine), to: nameOf(advice.engine),
             a: Math.round(advice.currentNps / 1000), b: Math.round(advice.candidateNps / 1000)});
    show_notice(el);
    el.onclick = (e) => {
        e.preventDefault();
        hide_notice(el);
        // the dropdown's change handler owns everything a switch entails
        sel.value = advice.engine;
        sel.dispatchEvent(new Event('change'));
    };
    el.onkeydown = notice_key;
}

// The notices have no href, so Enter and Space click them, as for the other role=button controls.
function notice_key(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.currentTarget.click();
}

// ONE NOTICE AT A TIME. The three share one absolute slot, so two shown together painted one over the
// other as a garbled two-layer box: a fresh install on a slow machine gets the engine advice and the
// calibration offer a few frames apart. A later notice waits for the slot (its flag is already spent,
// so it is shown once the slot frees in this panel, not on a later one). #notice-close hides the shown
// notice without applying it; before it, an unwanted offer stayed over the readout all session.
const NOTICE_IDS = ['update-notice', 'calibrate-notice', 'engine-notice'];
let notice_queue = [];
function shown_notice(except) {
    return NOTICE_IDS.map((id) => PANEL_ROOT.getElementById(id)).find((n) => n && n !== except && !n.hidden) || null;
}
function show_notice(el) {
    if (shown_notice(el)) {
        if (!notice_queue.includes(el)) notice_queue.push(el);
        return;
    }
    el.hidden = false;
    sync_notice_close();
}
function hide_notice(el) {
    el.hidden = true;
    notice_queue = notice_queue.filter((n) => n !== el);
    const next = notice_queue.shift();
    if (next) show_notice(next);
    else sync_notice_close();
}
function sync_notice_close() {
    const btn = PANEL_ROOT.getElementById('notice-close');
    if (!btn) return;
    btn.hidden = !shown_notice(null);
    btn.onclick = (e) => {
        e.preventDefault();
        const el = shown_notice(null);
        if (el) hide_notice(el);
    };
}

function check_for_update() {
    const el = PANEL_ROOT.getElementById('update-notice');
    if (!el) return;
    // What changed outranks everything right after a self-update; shown once, and only for the version
    // actually running (a rollback's note is not news).
    try {
        chrome.storage.local.get('mephisto_whats_new', ({mephisto_whats_new: note}) => {
            if (chrome.runtime.lastError || !note ||
                note.version !== chrome.runtime.getManifest().version) return check_for_update_assets(el);
            chrome.storage.local.remove('mephisto_whats_new');
            // The headline is the first sentence of the release notes, which are English only: in another UI
            // language it would make a two-language sentence, so there it goes to the tooltip instead.
            let en_ui = true;
            try { en_ui = MephistoI18n.lang === MephistoI18n.DEFAULT_LANG; } catch (e) { /* no i18n layer: English */ }
            el.textContent = note.headline && en_ui
                ? i18n('panel.updated_to_with_note', 'Updated to v{v} - {note}',
                    {v: note.version, note: note.headline})
                : i18n('panel.updated_to', 'Updated to v{v}', {v: note.version});
            el.title = note.headline && !en_ui ? note.headline : '';
            show_notice(el);
            const url = `https://github.com/${UPDATE_REPO_SLUG}/releases/tag/v${note.version}`;
            el.href = url;
            el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({openUrl: url}); };
        });
    } catch (e) { /* extension context gone */ }
}

function check_for_update_assets(el) {
    // Missing engines outrank an available update: the build cannot run, and the fix is the FULL archive.
    try {
        chrome.runtime.sendMessage({assetsCheck: true}, (res) => {
            if (chrome.runtime.lastError || !res || res.ok) return check_for_update_version(el);
            el.textContent = i18n('panel.incomplete_install',
                'Engines missing - you have the update-only download. Get the full zip.');
            el.href = `https://github.com/${UPDATE_REPO_SLUG}/releases/latest`;
            show_notice(el);
            el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({openUrl: el.href}); };
        });
    } catch (e) { /* extension context gone */ }
}

function check_for_update_version(el) {
    try {
        chrome.runtime.sendMessage({updateCheck: true}, (res) => {
            // the version compare lives in the SW (isNewer) -- one implementation, not two
            if (chrome.runtime.lastError || !res || res.error || !res.latest || !res.newer) return;
            // already installed, not yet reloaded: getManifest() reports the running version, so `newer`
            // stays true; the installer records what it wrote
            chrome.storage.local.get('mephisto_installed_version', (got) => {
                if (!chrome.runtime.lastError && got?.mephisto_installed_version === res.latest) return;
                show_update_notice(el, res);
            });
        });
    } catch (e) { /* extension context gone -- nothing to notify about */ }
}

function show_update_notice(el, res) {
    el.textContent = i18n('panel.update_available', 'Update available - v{latest} (you have v{current})',
                          {latest: res.latest, current: res.current});
    show_notice(el);
    // the real destination on the anchor too, in case the handler below never runs
    const url = res.url || `https://github.com/${UPDATE_REPO_SLUG}/releases/latest`;
    el.href = url;
    // in-page, target="_blank" is unreliable: let the worker open it
    el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({openUrl: url}); };
    // The panel cannot install (no showDirectoryPicker or extension IndexedDB in the page), so a click hands
    // off to the worker. Self-update off -> the release page; on + ready -> install; on, not ready -> the
    // Updates section, to pick the missing folder or permission rather than do it by hand on GitHub.
    chrome.runtime.sendMessage({updateReady: true}, (ready) => {
        if (chrome.runtime.lastError) return;
        if (ready?.ok) {
            el.textContent = i18n('panel.update_install_now',
                'Update available - v{latest} (you have v{current}) - click to install',
                {latest: res.latest, current: res.current});
            el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({startUpdate: true}); };
        } else if (ready?.enabled) {
            el.textContent = i18n('panel.update_finish_setup',
                'Update available - v{latest} - finish setting up automatic updates',
                {latest: res.latest});
            el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({openUpdates: true}); };
        }
    });
}

// The route, not the game: a game path IS the game id, and the report is meant for a public issue. Known
// route words are kept; anything else becomes <id>.
const DIAG_ROUTE_WORDS = new Set(['game', 'games', 'live', 'daily', 'play', 'online', 'computer', 'analysis', 'puzzles',
    'puzzle', 'training', 'variants', 'practice', 'custom', 'storm', 'racer', 'streak', 'study', 'tv', 'editor',
    'setup', 'review', 'explorer', 'chess960', 'crazyhouse', '4-player', 'bots', 'friend', 'tournament', 'swiss']);
function diagnostics_path_shape(path) {
    return String(path || '').split('/').map(s => (!s || DIAG_ROUTE_WORDS.has(s.toLowerCase())) ? s : '<id>').join('/');
}

// The toolbar popup is not the page: `site` is undeclared, location.hostname is the per-install extension
// id and self.MephistoContent never exists. The tab answers those itself, or is reported as silent.
function diagnostics_page_context(cb) {
    const none = {site: 'toolbar popup', path: '', content: 'no page script (the tab did not answer)'};
    const ask = tabId => chrome.tabs.sendMessage(tabId, {diagContext: true}, r => {
        if (chrome.runtime.lastError || !r || typeof r.content !== 'string') return cb(none);
        cb({site: `${r.site || 'UNSET'} (toolbar popup)`, path: String(r.path || ''), content: r.content});
    });
    try {
        if (MY_TAB_ID) return ask(MY_TAB_ID);
        chrome.tabs.query({active: true, currentWindow: true}, tabs => tabs[0]?.id ? ask(tabs[0].id) : cb(none));
    } catch (e) { cb(none); }
}

// Everything about a failure in one paste: the worker adds the trace ring, assets, hosts and permissions.
// Not a toolbar button: that row fits exactly five on its 45px pitch; a sixth landed on the board.
function copy_diagnostics(onDone = () => {}, page = null) {
    if (!IS_CONTENT_SCRIPT && !page) return diagnostics_page_context(p => copy_diagnostics(onDone, p));
    const ctx = {
        site: page ? page.site : ((typeof site !== 'undefined' && site) || location.hostname),
        path: diagnostics_path_shape(page ? page.path : location.pathname),   // route words only: never an id
        engine: config.engine,
        detection: PANEL_ROOT.getElementById('game-detection')?.textContent || '',
        reason: idle_reason_text,
        search: search_state(),
        fen: last_eval.fen || '',
        // every toggle that changes what the panel does
        toggles: ['autoplay', 'premove', 'help_mode', 'manual_mode', 'humanize', 'puzzle_mode',
                  'puzzle_capture', 'puzzle_capture_cdp', 'clock_mode', 'mirror_mode', 'direct_moves',
                  'background_play', 'verbose_log', 'tablebase', 'refute', 'second_opinion',
                  'human_error', 'opp_prep', 'game_log', 'time_trouble',
                  'complexity_clock', 'human_times', 'player_book',
                  'auto_resign', 'auto_draw', 'session_stats']
            .filter(k => config[k]).concat(config.playstyle === 'fighter' ? ['fighter'] : []).join(' ') || 'none on',
        // or a dead content script and a page with no board give identical reports
        content: page ? page.content : (() => { try { return self.MephistoContent?.status?.() || 'no page script'; }
                          catch (e) { return 'status threw: ' + (e && e.message); } })(),
        // with `content`'s lastAimed, the two halves of a wrong move: agreeing but wrong on the board means
        // the answer was wrong; disagreeing means the coordinates were
        puzzleAnswer: last_puzzle_answer || 'none this session',
    };
    chrome.runtime.sendMessage({diagnostics: ctx}, (res) => {
        if (chrome.runtime.lastError || !res || res.error) {
            // the reason itself is Chrome's or the worker's own text, kept as it came: it is what a bug report needs
            return onDone(i18n('panel.diagnostics_unavailable', 'Mephisto diagnostics unavailable: {reason}',
                {reason: chrome.runtime.lastError?.message || res?.error || i18n('panel.diagnostics_no_answer', 'no answer')}));
        }
        copy_text(res.report).then(okd => onDone(okd ? '' : i18n('panel.clipboard_failed', 'Could not write to the clipboard.')));
    });
}

function is_remote() {
    // anything but an in-browser WASM engine: remote-engine.py, a native host or a cloud provider
    return config.engine === 'remote' || uses_native() || uses_cloud();
}

function uses_cloud() {
    return CLOUD_ENGINES.includes(config.engine);
}

// Native messaging over a Port to the background worker (connectNative from the in-page iframe is torn
// down by Chrome). The host streams 'info' frames to onInfo; the promise resolves on 'done'.
let native_bg_port = null;
let native_bg_port_name = null; // which engine that port was opened for
// Panel-local: the worker renumbers every request onto its own sequence and back, so two panels may both
// count from 1.
let native_seq = 0;
const native_pending = new Map(); // id -> {resolve, reject, onInfo}

function uses_native() {
    return NATIVE_ENGINES.includes(config.engine);
}
function native_port_name() {
    return config.engine; // sf-native / fairy-native == the host key in NATIVE_HOSTS
}

// On SELECTING another engine: dispose the WASM engine and close the native port (the background shuts
// the host down with its last port), so the engine you left stops.
function stop_current_engine() {
    try { abandon_search(); } catch (e) { /* */ }
    try {
        chrome.runtime.sendMessage({toOffscreen: true, clientId: ENGINE_CLIENT, cmd: 'dispose'});
    } catch (e) { /* SW/offscreen already gone */ }
    maia2_dispose(); // the second-inference client shares the main engine's lifetime
    if (native_bg_port) {
        try { native_bg_port.disconnect(); } catch (e) { /* */ }
        native_bg_port = null;
        native_bg_port_name = null;
    }
    engine_ready = false;
    last_init_fp = null; // never let a warm-reuse fingerprint match across an engine change
}

function native_bg() {
    // The port is per engine: a switch does not reload this script, and a cached port kept the old host
    // searching and took the new engine's requests.
    const want = native_port_name();
    if (native_bg_port && native_bg_port_name !== want) {
        try { native_bg_port.disconnect(); } catch (e) { /* already gone */ }
        native_bg_port = null;
        for (const pend of native_pending.values()) {
            pend.reject(err_fail('MPH-E05', {detail: i18n('panel.msg.engine_switched', 'the engine was switched')}, 'engine switched'));
        }
        native_pending.clear();
    }
    if (native_bg_port) return native_bg_port;
    native_bg_port_name = want;
    native_bg_port = chrome.runtime.connect({name: want});
    native_bg_port.onMessage.addListener(frame => {
        if (frame.fatal) {
            // `fatal`: the host could not start or went away (in practice: never installed)
            for (const p of native_pending.values()) p.reject(err_fail('MPH-E01', null, frame.fatal));
            native_pending.clear();
            return;
        }
        const p = native_pending.get(frame.id);
        if (!p) return;
        if (frame.error) { native_pending.delete(frame.id); p.reject(new Error(`Native engine: ${frame.error}`)); return; }
        if (frame.info) { if (p.onInfo) p.onInfo(frame.info); return; } // streamed per-depth update
        native_pending.delete(frame.id); // terminal frame (analyse 'done', or configure 'ok')
        p.resolve(frame);
    });
    native_bg_port.onDisconnect.addListener(() => {
        native_bg_port = null;
        // the log detail keeps "port closed" in the message: native_host_missing reads it
        const why = i18n('panel.msg.engine_port_closed', 'the connection to the engine closed. Reload the page');
        for (const p of native_pending.values()) p.reject(err_fail('MPH-E05', {detail: why}, 'Native engine background port closed'));
        native_pending.clear();
    });
    return native_bg_port;
}

// `timeoutMs`: a host that never answers rejects the call then (a late answer finds nothing to settle)
function native_send(cmd, data, onInfo, timeoutMs) {
    const id = ++native_seq;
    return new Promise((resolve, reject) => {
        native_pending.set(id, {resolve, reject, onInfo});
        if (timeoutMs) setTimeout(() => {
            if (!native_pending.has(id)) return;
            native_pending.delete(id);
            reject(new Error(`no answer from the engine in ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        try {
            native_bg().postMessage({id, cmd, ...data});
        } catch (e) {
            native_pending.delete(id);
            reject(e);
        }
    });
}

// A streamed per-depth native update: refreshes the display and feeds premove_tracker like the WASM
// `info depth` parser. Late frames from a superseded search are ignored.
function on_native_info(info, fen) {
    native_alive = true;                     // it spoke, whatever else happens to this frame
    if (premove_tracker.fen !== fen) return; // stale: position already moved on
    const pvIdx = (info.multipv || 1) - 1;
    // Premove certification for every native engine, as the WASM parser.
    // Bound by premove_lines (Pondering widens it, as for WASM). `!info.bound` drops aspiration re-search
    // pvs, which are unresolved: a late fail-low would re-assert an abandoned pair and fire a discarded
    // reply. The frame still reaches the display; only the pv is provisional.
    if (config.premove && info.pv && info.pv[0] != null
            && !info.bound && pvIdx < premove_lines && Number.isInteger(info.depth)) {
        const pred = String(info.pv[0]), reply = (info.pv[1] != null) ? String(info.pv[1]) : '';
        const line = premove_tracker.lines[pvIdx] || (premove_tracker.lines[pvIdx] = {});
        line.pvFull = pv_moves(info.pv);           // same field as the WASM parser -- shared consumer
        if (info.depth === premove_cert_prev()) line.dPrev = `${pred} ${reply}`;
        if (info.depth === premove_cert_last()) line.dLast = `${pred} ${reply}`;
        line.latest = `${pred} ${reply}`;
        line.pred = pred;
        line.reply = reply;
        line.depth = info.depth;
        if (pvIdx === 0) maybe_premove_forced_reply(line);
    }
    if (info.depth === HZ_SHALLOW_DEPTH && !info.bound && last_eval.shallow && info.pv && info.pv[0] != null)
        last_eval.shallow.set(String(info.pv[0]), line_cp_ours(info));   // as the WASM parser does
    last_eval.activeLines = Math.max(last_eval.activeLines, info.multipv || 1);
    last_eval.lines[pvIdx] = info;
    if (pvIdx > 0 && !config.simon_says_mode) {
        render_alt_lines();
        refresh_human_error(false);
        draw_moves(); // same as the WASM path: without this only line 1 ever gets an arrow
    }
    if (pvIdx === 0) {
        on_engine_evaluation(last_eval);
        if (info.pv && info.pv[0]) {
            on_engine_best_move(info.pv[0], info.pv[1], false); // live arrow, non-terminal
        } else if (is_calculating) {
            // a score with no pv (a dead-drawn or terminal position) left the progress bar up forever
            is_calculating = false;
            const depth = info.depth;
            update_best_move(() => Number.isInteger(depth)
        ? i18n('panel.msg.searching_depth', 'Searching (depth {depth})', {depth})
        : i18n('panel.msg.searching', 'Searching'));
        }
    }
}

// A cloud provider takes a position only, so the moves are replayed here. null if any move does not fit:
// an answer to the wrong position is worse than none.
function cloud_fen_after(startFen, moves) {
    const list = String(moves || '').trim().split(/\s+/).filter(Boolean);
    if (!list.length) return startFen;
    try {
        const c = new Chess(config.variant, startFen);
        for (const uci of list) {
            // not `rec`: the ladder bans a bare `const rec = c.move(` file-wide
            const applied = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            if (!applied) return null;
        }
        return c.fen();
    } catch (e) {
        return null;
    }
}

// The panel's settings as a remote engine takes them (the configure and every HTTP /analyse). Built from
// config each time, so a setter that pushes one key alone is never undone by a stale copy.
function remote_engine_options() {
    return {
        "Hash": config.memory,
        "Threads": config.threads,
        "MultiPV": effective_multipv(), // bumped for Humanize (needs alt-line headroom), like WASM
        "Premove": !!config.premove, // opt-in; engines without the option skip it
        // ALWAYS sent (hosts skip undeclared options): the host keeps the last configure, so leaving these
        // out on the way back to Standard kept it building Chess960 or Fairy boards
        "UCI_Chess960": config.variant === 'fischerandom',
        "UCI_Variant": config.variant || 'chess',
        // as the WASM branch: cap only inside the engine's range and SEND the cap's removal (Rodent IV
        // boots with UCI_LimitStrength on); engines with no Elo option get neither key
        ...(NO_ELO_ENGINES.includes(config.engine) ? {}
            : config.elo > 0 && config.elo <= (ELO_RANGE[config.engine] || [1320, 3190])[1]
                ? {"UCI_LimitStrength": true, "UCI_Elo": engine_elo()} : {"UCI_LimitStrength": false}),
        // Always sent for Rodent, '---' included: the host keeps the last configure it was given.
        ...(RODENT_ENGINES.includes(config.engine) ? {"Personality": config.rodent_personality} : {}),
    };
}

async function request_remote_configure(options) {
    if (uses_native()) return native_send('configure', {options});
    // a cloud provider has no options; posting to localhost:9090 would hit whatever is on that port
    if (uses_cloud()) return null;
    return call_backend('http://localhost:9090/configure', options).then(parse_backend_json);
}

// Variants python-chess has no board for: the native host answered "unsupported variant" and Autoplay
// stopped. The built-in Fairy-Stockfish plays all four. Value = the dropdown's label key.
const NATIVE_BOARDLESS_VARIANTS = {duck: 'panel.duck', minihouse: 'panel.minihouse',
                                   seirawan: 'panel.seirawan_s_chess', chaturanga: 'panel.chaturanga'};

async function request_remote_analysis(fen, time, moves = null, depth = null, nodes = null) {
    if (uses_native()) {
        // Said before the round-trip, in words a user can act on, not as the host's raw error.
        const boardless = config.engine === 'fairy-native' && NATIVE_BOARDLESS_VARIANTS[config.variant];
        if (boardless) throw Object.assign(err_fail('MPH-E08', {variant: i18n(boardless, config.variant)}, `no python-chess board for ${config.variant}`), {permanent: true});
        // guard frames by the real current fen (moves-mode passes startFen as `fen`)
        const posFen = premove_tracker.fen;
        // `time` travels with a depth: the host applies both as one Limit, and a native search cannot be
        // called back, so an unbounded depth is unstoppable (see NATIVE_MAX_RT). An older host ignores
        // `nodes` (searching to the time) and `multipv`, which stops a search running at the previous
        // width when the host's threads take the configure second.
        return native_send('analyse', {fen, time, moves, depth, nodes, multipv: remote_multipv_set ?? undefined},
            info => on_native_info(info, posFen));
    }
    if (uses_cloud()) {
        // Moves mode: a cloud provider takes ONE fen, so the moves are applied here, or every answer after
        // move 1 was for the starting position.
        const target = cloud_fen_after(fen, moves);
        if (!target) {
            throw Object.assign(err_fail('MPH-E05', {detail: i18n('panel.msg.cloud_no_position',
                'could not work out the current position for the cloud engine')}), {permanent: true});
        }
        // a finished position is answered here as a local engine does: chess-api.com returns INVALID_INPUT
        // for mate and stalemate, a red console error at the end of every game
        try { if (!new Chess(config.variant, target).moves().length) return {bestmove: '(none)', threat: '(none)', lines: []}; }
        catch (e) { /* a position chess.js cannot read: let the provider judge it */ }
        // Time where the provider has somewhere to put it (chess-api's maxThinkingTime), depth
        // otherwise; the worker clamps depth to each provider's own ceiling.
        const res = await chrome.runtime.sendMessage({cloudAnalyse: {
            engine: config.engine, fen: target, depth: depth || null,
            thinkMs: depth ? null : (time || null),
        }});
        if (!res) throw err_fail('MPH-E06', null, 'the cloud engine did not answer (is the extension still loaded?)');
        if (res.error) throw err_fail('MPH-E06', null, res.error);
        // a third party's text is not a move until it reads as UCI: it goes into the readout's innerHTML,
        // in the site's page. These providers play standard chess.
        const uci_ok = (m) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(String(m));
        if (!uci_ok(res.bestmove) || !(res.lines || []).every(l => pv_moves(l?.pv).every(uci_ok))) {
            throw err_fail('MPH-E06', null, 'the cloud engine answered with something that is not a move');
        }
        return res;
    }
    // `nodes`: read by remote-engine.py (nodes > depth > time). `multipv` as on the native lane. `options`:
    // the whole configure (MultiPV aside), or a server started after the panel played with no Elo cap and
    // built Chess960 as standard, whose first castle killed Stockfish. It applies only changed values.
    const {MultiPV, ...options} = remote_engine_options();
    return call_backend('http://localhost:9090/analyse', {
        fen,
        moves,
        time,
        depth,
        nodes,
        multipv: remote_multipv_set ?? undefined,
        options,
    }).then(parse_backend_json);
}

async function parse_backend_json(res) {
    const text = await res.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch (e) {
        // an unrelated server on the port answers with HTML ("<!doctype ...") - surface that instead of a SyntaxError
        throw err_fail('MPH-E03', null, `Remote engine at ${res.url} did not return JSON`);
    }
    // An error answer is not a result: with no bestmove the panel showed "Stalemate! / Draw" on a live
    // position. Thrown, on_remote_error prints the server's words, as the native lane does.
    if (!res.ok || (json && typeof json === 'object' && json.error)) {
        const why = json?.error ? String(json.error) : `HTTP ${res.status}`;
        throw err_fail('MPH-E05', {detail: `remote-engine.py: ${why}`.slice(0, 120)}, `HTTP ${res.status} from ${res.url}`);
    }
    return json;
}

function on_remote_error(err) {
    // "Failed to fetch" is all the browser says of a server that is not there
    const unreachable = err instanceof TypeError && !uses_native() && !uses_cloud();
    // not installed is not broken: the panel explains those states, so they warn; a real failure of an
    // engine that IS there stays an error
    const expected = unreachable || err?.code === 'MPH-E01' || /native host unavailable/.test(String(err?.message || ''));
    (expected ? console.warn : console.error)('Mephisto:', err?.message || err);
    // An uncoded failure (a native host's own error frame) still gets the translated frame, as the 4PC lane
    // does; only the host's words inside it stay as they came.
    update_best_move(unreachable ? err_line('MPH-E02')
        : (err_code_line(err) || err_line('MPH-E05', {detail: native_error_detail(err)})));
    toggle_calculating(false);
    // A failure that cannot pass on a second ask (no host installed, a variant the host has no board for,
    // a position the cloud cannot be given) is not retried: each retry re-runs the whole new-position path.
    if (!err?.permanent && err?.code !== 'MPH-E01') retry_search_later(err?.code || 'error');
}

// Through the worker, never a fetch from here: in the page the site's CORS stopped every call (see the
// worker's backendFetch). Shaped like a fetch Response: ok, status, url, text().
async function call_backend(url, data) {
    const r = await chrome.runtime.sendMessage({backendFetch: {url, data}});
    if (!r || r.unreachable) throw new TypeError(r?.error || 'Failed to fetch');
    // the worker gave up before Chrome's 30 s limit could end it with "message channel closed"
    if (r.timedOut) {
        throw err_fail('MPH-E09', {program: /:9090\//.test(url) ? 'remote-engine.py' : 'mephisto-clicker.py',
                                   seconds: Math.round((r.ms || 28000) / 1000)}, r.error);
    }
    if (r.error) throw new Error(r.error);
    return {ok: r.ok, status: r.status, url: r.url, text: async () => r.text};
}

// the content-script calls this to boot the panel inside its closed shadow root
self.MephistoPanel = {
    initPanel,
    preloadLanguage: () => preload_language(),
    isBooted: () => PANEL_BOOTED,
    // the drag-select overlay (content-script) hands back a crop in image pixels; re-run the
    // recognise path with board detection skipped
    snapWithCrop: (crop) => { snap_position(crop).catch(e => console.warn('Mephisto: snap failed', e)); },
    // the floating panel's title bar owns the compact toggle; the panel owns the state
    toggleCompact: () => toggle_compact(),
    // the content script undocked the panel itself (a title-bar drag): re-read the Dock select
    panelStyleChanged: () => { try { sync_panel_style_rows(); } catch (e) { /* panel not built */ } },
    // the content-script's keydown listener dispatches hotkey actions here; returns whether it was
    // handled, so the listener only swallows the key then (see do_hotkey / the keydown listener).
    hotkey: (action) => { try { return do_hotkey(action); } catch (e) { console.warn('Mephisto: hotkey failed', e); return false; } },
    // positions and clocks pushed straight in; returns the handler's value so a click can be awaited.
    // A throw here is invisible (the arrows wiped and never redrawn, every poll), so it is traced.
    onContentMessage: (msg) => {
        try {
            return PANEL_MSG_HANDLER && PANEL_MSG_HANDLER(msg, {});
        } catch (e) {
            console.warn('Mephisto: content->panel failed', e);
            bgTrace('PANEL THREW', {
                on: Object.keys(msg || {}).slice(0, 4).join(','),
                error: String(e && e.message || e),
                // the frame that actually threw, which is the whole point of surfacing this
                at: String(e && e.stack || '').split('\n').slice(1, 4).map(l => l.trim()).join(' | '),
            });
        }
    },
    // The panel closes (X, panel-style change, unload): CLOSED means the search stops, pushes are inert,
    // the engine shuts down and the held position is forgotten (user call: a closed panel costs nothing).
    // The stash still carries a position across a same-session REBUILD (Engine or Variant change).
    suspend: () => {
        clearInterval(fen_poll_timer); fen_poll_timer = null;
        try { keep_alive(false); } catch (e) { /* ignore */ }   // a closed panel moves nothing, so it must not keep the tab audible
        const rebuild = panel_rebuild_pending;   // a panel_reload, not a close
        panel_rebuild_pending = false;
        // a puzzle move in its pre-move pause dies with the panel; it was never sent, so its record goes too
        if (puzzle_move_timer) { clearTimeout(puzzle_move_timer); puzzle_move_timer = null; puzzle_last_sent = {key: null, at: 0}; }
        // ...and so does one already sent: a close calls off a move still in its think (closePanel), so
        // on reopen "already moved from this position" waited for a reply that never came. A rebuild
        // keeps it: there the sent move still plays.
        if (!rebuild) puzzle_last_sent = {key: null, at: 0};
        clearTimeout(puzzle_retry_timer);
        // a position waiting on the puzzle database: its watchdog re-entered on_new_pos on the closed panel
        clearTimeout(puzzle_defer_timer); puzzle_deferred = null;
        // A panel that never booted still has ENGINE_CLIENT 'toolbar', so tearing down here killed an open
        // toolbar popup's engine.
        if (!PANEL_BOOTED) return;
        try { abandon_search(); } catch (e) { /* ignore */ }
        try { dispose_threat_human(); } catch (e) { /* ignore */ }
        try { ua_dispose(); user_arrows = []; ua_last_sent = ''; } catch (e) { /* ignore */ }
        engine_hint_arrows = [];   // a reopen must not re-send the closed panel's engine arrows
        setup_fen = null; snap_crop = null; setup_view = null;
        snap_gen++;   // a screen read still in flight lands on a closed panel and is dropped
        try { snap_follow_stop(); } catch (e) { /* ignore */ }
        // setup_fen is null -> clears the carry; a rebuild keeps it for restore_setup_state
        if (!rebuild) { try { stash_setup_state(); } catch (e) { /* ignore */ } }
        try { stop_current_engine(); } catch (e) { /* ignore */ }
        // Drop any manual turn override so reopening auto-adjusts to the current position's real side.
        turn_override = null;
        turn_detected_prev = null;
        turn_detected_board = null;
        PANEL_BOOTED = false;
    },
    // King-switch tap: flip the side-to-move override, held per position across re-scrapes, cleared when a
    // real move changes the side or on close.
    flipTurn: () => {
        // A held position (capture, pasted FEN, panel move) skips the scrape path that applies the
        // override, so flip it directly, or a captured board could never move the black pieces.
        if (setup_fen) {
            const flipped = flip_fen_turn(setup_fen);
            if (!is_legal_position(flipped)) return; // handing the move over would be illegal
            setup_fen = flipped;
            const input = PANEL_ROOT.getElementById('setup_fen_input');
            if (input) input.value = flipped;
            turn = flipped.split(' ')[1];
            set_turn_switch(turn);
            try { abandon_search(); } catch (e) { /* */ }
            last_eval.fen = '';
            on_new_pos(flipped, flipped, '');
            return;
        }
        // A pending override is the side on screen: the flip empties last_eval.fen until the re-scrape lands,
        // so a second tap in that window read '' as White and could not undo a first tap made on White.
        const cur = turn_override || (last_eval.fen?.split(' ')[1] === 'b' ? 'b' : 'w');
        turn_override = (cur === 'w') ? 'b' : 'w';
        set_turn_switch(turn_override); // instant feedback; the re-analysis repaints it from the FEN
        try { abandon_search(); } catch (e) { /* */ }
        last_eval.fen = '';
        push_config();
    },
};
})();
