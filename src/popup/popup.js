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
function load_language(lang) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({i18nStrings: {lang}}, (res) => {
                if (!chrome.runtime.lastError && res && !res.error) {
                    MephistoI18n.setFallback(res.en || res.strings);
                    MephistoI18n.setStrings(lang, res.strings || res.en);
                }
                resolve();
            });
        } catch (e) {
            resolve(); // extension context gone -- English, which is what the markup already says
        }
    });
}

// Re-translate in place; every markup string carries its key.
function apply_language() {
    MephistoI18n.apply(PANEL_ROOT);
    sync_elo_slider();        // its label is written in code, in the language now loaded
    annotate_hotkey_labels(); // the "(A)" suffixes are appended to label text -- redo them after
    repaint_turn_switch();    // these two are written in code, so they follow the language only when repainted
    update_snap_follow_button();
    paint_idle_detection();
    // apply() overwrote #chess_line_1 with the hint: repaint the cached move.
    update_best_move_suffix();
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
function update_engine_id() {
    const el = PANEL_ROOT?.getElementById?.('qs_engine_id');
    if (!el) return;
    el.textContent = engine_net_seen ? `${config.engine} - ${engine_net_seen}` : config.engine;
    el.title = el.textContent;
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
    const thinkTime = JSON.parse(MephistoConfig.get('think_time'));
    const moveTime = JSON.parse(MephistoConfig.get('move_time'));
    const analysisLimitMode = (() => { try { return JSON.parse(MephistoConfig.get('analysis_limit_mode')); }
                                       catch (e) { return null; } })();
    const autoplay = JSON.parse(MephistoConfig.get('autoplay'));
    const computerEval = JSON.parse(MephistoConfig.get('computer_evaluation'));
    // engines dropped in this version: migrate stale selections to the default
    const REMOVED_ENGINES = ['stockfish-6', 'stockfish-16-nnue-40', 'stockfish-16-nnue-7', 'lc0', 'stockfish-17-nnue-79'];
    let storedEngine = JSON.parse(MephistoConfig.get('engine'));
    if (REMOVED_ENGINES.includes(storedEngine)) storedEngine = null;
    config = {
        engine: MephistoConfig.liveEngine(storedEngine) || 'stockfish-19-nnue',
        variant: JSON.parse(MephistoConfig.get('variant')) || 'chess',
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
        maia2_oppo_elo: JSON.parse(MephistoConfig.get('maia2_oppo_elo')) || 1500,
        compute_time: (computeTime != null) ? clamp_compute_time(computeTime) : 300,
        // Time or depth, both kept as separate keys: a depth is reproducible on any machine, a ms budget is not.
        search_mode: (JSON.parse(MephistoConfig.get('search_mode')) === 'depth') ? 'depth' : 'time',
        // The content script only sees keys listed here; an unlisted setting silently does nothing.
        grind_mode: JSON.parse(MephistoConfig.get('grind_mode')) || false,
        grind_delay: Math.max(0, Math.min(600, JSON.parse(MephistoConfig.get('grind_delay') ?? '5') ?? 5)),
        accept_rematch: JSON.parse(MephistoConfig.get('accept_rematch')) || false,
        move_notation: (JSON.parse(MephistoConfig.get('move_notation')) === 'uci') ? 'uci' : 'san',
        arrow_labels: JSON.parse(MephistoConfig.get('arrow_labels')) || false,
        // drawn unconditionally before it became a setting, so ON by default
        arrow_rank: (JSON.parse(MephistoConfig.get('arrow_rank')) !== false),
        // Evals on Your Arrows (see USER ARROWS): off by default, it is a second engine
        user_arrow_evals: JSON.parse(MephistoConfig.get('user_arrow_evals')) || false,
        user_arrow_replies: Math.max(0, Math.min(5, JSON.parse(MephistoConfig.get('user_arrow_replies')) || 0)),
        arrow_eval_side: arrow_eval_side_of(JSON.parse(MephistoConfig.get('arrow_eval_side'))),
        // plies of a FORCED continuation drawn ahead; past 5 the arrows stop being readable
        forced_lines: Math.max(0, Math.min(5, JSON.parse(MephistoConfig.get('forced_lines')) || 0)),
        // the whole PV, grey and numbered (a revisable suggestion, not certainty); past 50 plies it is just ink
        pv_walk: JSON.parse(MephistoConfig.get('pv_walk')) || false,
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
        live_stats: JSON.parse(MephistoConfig.get('live_stats')) || false,
        live_classify: JSON.parse(MephistoConfig.get('live_classify')) || false,
        material_balance: JSON.parse(MephistoConfig.get('material_balance')) || false,
        square_heatmap: JSON.parse(MephistoConfig.get('square_heatmap')) || false,
        // the verdict badge on the SITE's board, independent of the panel board's toggle
        class_on_board: JSON.parse(MephistoConfig.get('class_on_board')) || false,
        streamer_alert: JSON.parse(MephistoConfig.get('streamer_alert')) || false,
        live_classify_which: (() => {
            try {
                const v = JSON.parse(MephistoConfig.get('live_classify_which'));
                return Array.isArray(v) ? v : null;
            } catch (e) { return null; }
        })(),
        compute_depth: JSON.parse(MephistoConfig.get('compute_depth')) || 16,
        multiple_lines: JSON.parse(MephistoConfig.get('multiple_lines')) || 1,
        threads: JSON.parse(MephistoConfig.get('threads')) || MephistoConfig.defaultThreads(),
        memory: JSON.parse(MephistoConfig.get('memory')) || 512,
        think_time: (thinkTime != null) ? thinkTime : 0,
        move_time: (moveTime != null) ? moveTime : 400, // ms of cursor travel to the target square (M2)
        humanize: JSON.parse(MephistoConfig.get('humanize')) || false,
        clock_mode: JSON.parse(MephistoConfig.get('clock_mode')) || false,
        puzzle_auto_next: JSON.parse(MephistoConfig.get('puzzle_auto_next')) || false,
        drag_moves: JSON.parse(MephistoConfig.get('drag_moves')) || false,
        // diagnostics: forces the worker trace on even while the tab is focused
        verbose_log: JSON.parse(MephistoConfig.get('verbose_log')) || false,
        mirror_mode: JSON.parse(MephistoConfig.get('mirror_mode')) || false,
        mirror_ratio: JSON.parse(MephistoConfig.get('mirror_ratio')) || 90, // % of the opponent's spend
        human_times: JSON.parse(MephistoConfig.get('human_times')) || false,
        session_stats: JSON.parse(MephistoConfig.get('session_stats')) || false,
        auto_resign: JSON.parse(MephistoConfig.get('auto_resign')) || false,
        auto_resign_cp: JSON.parse(MephistoConfig.get('auto_resign_cp')) || 900,
        auto_draw: JSON.parse(MephistoConfig.get('auto_draw')) || false,
        complexity_clock: JSON.parse(MephistoConfig.get('complexity_clock')) || false,
        time_trouble: JSON.parse(MephistoConfig.get('time_trouble')) || false,
        time_trouble_at: JSON.parse(MephistoConfig.get('time_trouble_at')) || 30, // seconds
        // Manual Mode: search until the play-move hotkey; overrides clock pacing, never auto-fires
        manual_mode: JSON.parse(MephistoConfig.get('manual_mode')) || false,
        // flags opponent inaccuracies/mistakes/blunders (Lichess win%), only at trustworthy depth
        opp_alert: JSON.parse(MephistoConfig.get('opp_alert')) || false,
        computer_evaluation: (computerEval != null) ? computerEval : true,
        threat_analysis: JSON.parse(MephistoConfig.get('threat_analysis')) || false,
        // the HUMAN's likely reply beside the engine's (Maia, standard chess only)
        threat_human: JSON.parse(MephistoConfig.get('threat_human')) || false,
        safety_net: JSON.parse(MephistoConfig.get('safety_net')) || false,
        safety_net_mode: JSON.parse(MephistoConfig.get('safety_net_mode')) || 'quiet',
        safety_net_drop: JSON.parse(MephistoConfig.get('safety_net_drop')) || 10,
        bot_tricks: JSON.parse(MephistoConfig.get('bot_tricks')) || false,
        bot_trick_game: JSON.parse(MephistoConfig.get('bot_trick_game')) || 'auto',
        bot_trick_delay: JSON.parse(MephistoConfig.get('bot_trick_delay')) ?? 500,
        bot_trick_pgn: JSON.parse(MephistoConfig.get('bot_trick_pgn')) || '',
        threat_human_elo: JSON.parse(MephistoConfig.get('threat_human_elo')) || 1500,
        simon_says_mode: JSON.parse(MephistoConfig.get('simon_says_mode')) || false,
        autoplay: (autoplay != null) ? autoplay : false,
        premove: JSON.parse(MephistoConfig.get('premove')) || false,
        // Pondering: full-thread search on the opponent's turn; off, that search is capped to 1 thread
        ponder: JSON.parse(MephistoConfig.get('ponder')) || false,
        // budget of the open-ended search (Autoplay off / Help / Manual / ponder); 61 = infinite
        analysis_limit_mode: ANALYSIS_LIMIT_MODES.includes(analysisLimitMode) ? analysisLimitMode : 'time',
        analysis_limit: JSON.parse(MephistoConfig.get('analysis_limit')) ?? 61,
        tablebase: JSON.parse(MephistoConfig.get('tablebase')) || false,
        move_reason: JSON.parse(MephistoConfig.get('move_reason')) || false,
        eval_history: JSON.parse(MephistoConfig.get('eval_history')) || false,
        // blur the opponent's name and avatar, for screenshots and screen sharing
        hide_opponent: JSON.parse(MephistoConfig.get('hide_opponent')) || false,
        // `explorer` draws the overlay, `book_play` plays a book move: independent, the overlay never changes play
        explorer: JSON.parse(MephistoConfig.get('explorer')) || false,
        book_play: JSON.parse(MephistoConfig.get('book_play')) || false,
        explorer_db: JSON.parse(MephistoConfig.get('explorer_db') || '"masters"'),
        playstyle: (() => {
            try {
                const v = JSON.parse(MephistoConfig.get('playstyle') || '"balanced"');
                return PLAYSTYLE_STYLES.includes(v) ? v : 'balanced';
            } catch (e) { return 'balanced'; }
        })(),
        puzzle_mode: JSON.parse(MephistoConfig.get('puzzle_mode')) || false,
        // listed so try_puzzle_capture sees them (the panel builds its config from named keys)
        puzzle_capture: JSON.parse(MephistoConfig.get('puzzle_capture')) || false,
        puzzle_capture_cdp: JSON.parse(MephistoConfig.get('puzzle_capture_cdp')) || false,
        language: JSON.parse(MephistoConfig.get('language')) || 'en',
        help_mode: JSON.parse(MephistoConfig.get('help_mode')) || false,
        eval_bar: JSON.parse(MephistoConfig.get('eval_bar')) || false,
        python_autoplay_backend: JSON.parse(MephistoConfig.get('python_autoplay_backend')) || false,
        // off: only move while the game tab is focused and visible
        background_play: JSON.parse(MephistoConfig.get('background_play')) || false,
    };
    // Here, not at boot: the config hand-off lands after boot, and nothing else would ask for it.
    ensure_classifier();
    // a variant saved under another engine must not reach a standard-only engine's host
    if (NO_CHESS960_ENGINES.includes(config.engine) && config.variant !== 'chess') {
        config.variant = 'chess';
        MephistoConfig.set('variant', JSON.stringify('chess'));
    }
    Object.assign(config, {
        pieces: JSON.parse(MephistoConfig.get('pieces')) || 'wikipedia.svg',
        board: JSON.parse(MephistoConfig.get('board')) || 'brown',
        coordinates: JSON.parse(MephistoConfig.get('coordinates')) || false,
        theme: MephistoConfig.theme(),
        compact: JSON.parse(MephistoConfig.get('compact')) || false,
    });
    apply_theme();   // Light / Dark / System (set in Appearance)
    watch_system_theme();
    apply_compact();
    // Keep-alive tone, gated on Background Play: without it moves defer anyway, and Chrome marks audible tabs.
    const on_gesture = () => { user_has_gestured = true; keep_alive(keep_alive_wanted(), true); };
    if (!page_listeners_on) {
        page_listeners_on = true;
        document.addEventListener('pointerdown', on_gesture, true); // gesture: may create
        document.addEventListener('keydown', on_gesture, true);     // ...and so is a hotkey
        document.addEventListener('visibilitychange', () => keep_alive(keep_alive_wanted()));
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
        // the content script could not play a move: say why in the panel
        if (response.moveDropped) { set_idle_reason(response.moveDropped); return; }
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
            if (board.orientation() !== response.orient) board.orientation(response.orient);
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
                // English, like every other string on this line (see health_rows).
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
            // the detected side changes; an illegal flip is refused, a forced side drops the move chain.
            const rawTurn = fen.split(' ')[1];
            if (rawTurn !== turn_detected_prev) { turn_override = null; turn_detected_prev = rawTurn; }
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
                                        response.backend);
        } else if (response.hover) {
            // THINK DRIFT cursor movement (CDP only); nobody awaits it, the next click stops it
            if (response.backend) return;
            return resolve_click_tab(sender?.tab?.id)
                .then(id => id && chrome.runtime.sendMessage({cdpHover: true, tabId: id, legs: response.legs, rect: response.rect}))
                .catch(() => {});
        } else if (response.drag) {
            // press-carry-release: chess.com's variants board only accepts a capture as a drag
            return dispatch_drag_event(response.x1, response.y1, response.x2, response.y2,
                                       sender?.tab?.id, response.travelMs, response.backend);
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
        const flipped = rotate_fen_180(current);
        if (box) box.value = flipped;
        apply_setup_fen(true);   // the same board turned round: a follow keeps going
    });
    PANEL_ROOT.getElementById('setup_fen_input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); apply_setup_fen(); }
        if (e.key === 'Escape') { e.preventDefault(); clear_setup_fen(); }
    });

    // tooltips replace Materialize's (which can't run in a shadow root)
    annotate_hotkey_labels(); // show each toggle's shortcut next to it, e.g. "Autoplay (A)"
    init_tooltips(PANEL_ROOT, PANEL_TIP_HOST);
    // The locale loads after the panel is painted (worker round-trip). Hotkey suffixes and tooltip text are
    // snapshots, so both are redone. Also when the table in memory is another language (after Restore Defaults).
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
function init_tooltips(queryRoot, appendTo) {
    const tip = document.createElement('div');
    tip.className = 'mephisto-tip';
    tip.style.cssText = 'position:fixed;z-index:2147483647;max-width:240px;padding:6px 9px;'
        + 'background:#323232;color:#fff;font:12px/1.4 Roboto,Arial,sans-serif;border-radius:4px;'
        + 'pointer-events:none;opacity:0;transition:opacity .12s;display:none;box-shadow:0 2px 8px rgba(0,0,0,.4)';
    appendTo.appendChild(tip);
    let hideTimer = null;
    const show = (el) => {
        const text = el.getAttribute('data-tooltip');
        if (!text) return;
        clearTimeout(hideTimer);
        tip.textContent = text;
        tip.style.display = 'block';
        const r = el.getBoundingClientRect();
        // below by default, nudged left to stay on screen
        const left = Math.min(Math.max(4, r.left), (window.innerWidth || 1200) - 250);
        tip.style.left = left + 'px';
        // flipped above when it would run off the bottom (45 of 91 tips were cut in a 560px window)
        const h = tip.offsetHeight, vh = window.innerHeight || 800;
        const below = r.bottom + 6;
        tip.style.top = ((below + h > vh - 4 && r.top - 6 - h >= 4) ? r.top - 6 - h : Math.max(4, Math.min(below, vh - 4 - h))) + 'px';
        requestAnimationFrame(() => { tip.style.opacity = '1'; });
    };
    const hide = () => { tip.style.opacity = '0'; hideTimer = setTimeout(() => { tip.style.display = 'none'; }, 150); };
    queryRoot.querySelectorAll('.tooltipped').forEach(el => {
        el.addEventListener('mouseenter', () => show(el));
        el.addEventListener('mouseleave', hide);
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

function init_quick_settings() {
    const save = (key, value) => MephistoConfig.set(key, JSON.stringify(value));
    // re-analyse under a changed setting; a held position gets no page scrape, so search it again here
    const reanalyse = () => { abandon_search(); if (setup_fen) search_same_position(); else last_eval.fen = ''; };
    // Tab strip: pure show/hide; every control is bound by id.
    const tabs = [...PANEL_ROOT.querySelectorAll('.qs-tab')];
    for (const tab of tabs) {
        tab.addEventListener('click', () => {
            for (const t of tabs) {
                const on = t === tab;
                t.setAttribute('aria-selected', String(on));
                PANEL_ROOT.getElementById(t.dataset.panel)?.classList.toggle('qs-on', on);
            }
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
            if (key === 'eval_bar' && !elem.checked) request_clear_eval_bar();
            // the strip is drawn by drawEvalBar: clear it and the next eval redraws
            if (key === 'eval_history') request_clear_eval_bar();
            if (key === 'explorer' || key === 'book_play') {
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
    for (const [id, key] of [['qs_move', 'move_time']]) {
        const elem = PANEL_ROOT.getElementById(id);
        if (!elem) continue;
        elem.value = config[key];
        elem.addEventListener('change', () => {
            const value = Math.max(0, parseInt(elem.value) || 0);
            config[key] = value;
            save(key, value);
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
        elem.addEventListener('change', () => {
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
    const maiaOppRow = PANEL_ROOT.getElementById('qs_maia_opp_row');
    const maiaOpp = PANEL_ROOT.getElementById('qs_maia_opp');
    if (maiaOppRow) maiaOppRow.style.display = isMaiaEntry ? '' : 'none';
    if (maiaOpp) {
        maiaOpp.checked = config.engine === 'maia2';
        maiaOpp.addEventListener('change', () => {
            const want = maiaOpp.checked ? 'maia2' : 'maia3';
            if (want === config.engine) return;
            stop_current_engine();   // free the old net before the other loads
            save('engine', want);
            panel_reload();
        });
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
            op.value = String(style.opacity ?? 100);
            dk.value = style.dock || 'free';
            op.addEventListener('change', () => send_panel_style({opacity: parseInt(op.value) || 100}));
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
    });
    const botPlay = PANEL_ROOT.getElementById('qs_bot_play');
    if (botPlay) botPlay.addEventListener('click', () => run_bot_trick('mate'));
    const botDraw = PANEL_ROOT.getElementById('qs_bot_draw');
    if (botDraw) botDraw.addEventListener('click', () => run_bot_trick('draw'));
    const detectBtn = PANEL_ROOT.getElementById('qs_variant_detect');
    if (detectBtn) {
        detectBtn.addEventListener('click', () => {
            detectBtn.disabled = true;
            request_detect_variant(v => {
                detectBtn.disabled = false;
                if (v) apply_detected_variant(v);                        // detected -> apply (+ Fairy) & reload
                else { detectBtn.textContent = '?'; setTimeout(() => { detectBtn.textContent = '↻'; }, 1200); }
            });
        });
    }
    // Elo slider: index-mapped onto the engine's UCI_Elo stops (0 = Off); a change reloads to re-init.
    const eloSlider = PANEL_ROOT.getElementById('qs_elo');
    if (eloSlider && PANEL_ROOT.getElementById('qs_elo_val')) {
        sync_elo_slider();
        eloSlider.addEventListener('input', paint_elo_slider);
        eloSlider.addEventListener('change', () => { save('elo', elo_stops(config.engine)[+eloSlider.value]); panel_reload(); });
    }
    // Memory is the last value slider: its label follows the drag (Threads/Lines steppers show it in the field)
    for (const id of ['qs_memory']) {
        const slider = PANEL_ROOT.getElementById(id);
        const label = PANEL_ROOT.getElementById(`${id}_val`);
        if (!slider || !label) continue;
        label.textContent = slider.value;
        slider.addEventListener('input', () => { label.textContent = slider.value; });
    }
    // The fill up to the thumb (`--fill`) is per value, which CSS can't compute. Runs last, after the
    // Elo and Maia sliders got their real ranges.
    const paint_range = (r) => {
        const min = Number(r.min) || 0, max = Number(r.max);
        const span = (max - min) || 1;
        r.style.setProperty('--fill', ((Number(r.value) - min) / span * 100) + '%');
    };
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
    if (last_init_engine !== config.engine) { engine_net_seen = ''; update_engine_id(); }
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
function paint_elo_slider() {
    const eloSlider = PANEL_ROOT.getElementById('qs_elo'), eloLabel = PANEL_ROOT.getElementById('qs_elo_val');
    if (!eloSlider || !eloLabel) return;
    const stops = elo_stops(config.engine);
    const v = stops[+eloSlider.value];
    // the right-hand full-strength stop shows the engine's OWN ceiling (SF 19/18 3190,
    // SF 11 / Fairy 2850), not the internal 3200 sentinel -- stops[len-2] is that max.
    // TRANSLATED HERE, not by a data-i18n on the span: MephistoI18n.apply would rewrite the number
    // this writes. apply_language repaints it.
    eloLabel.textContent = v === 0 ? i18n('panel.off_full_strength', 'Off / Full Strength')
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
function on_remote_result(res) {
    // a search that changed the server's options lists the refused ones too
    if (Array.isArray(res?.refused_options)) note_remote_elo(res);
    if (!res?.superseded) { superseded_tries = 0; return on_engine_response(res); }
    if (++superseded_tries > SUPERSEDED_TRIES) {
        superseded_tries = 0;
        set_idle_reason(config.engine === 'remote'
            ? i18n('panel.msg.remote_busy', 'Another tab or client is using this Remote Engine server. Close it, or pick another engine here.')
            : i18n('panel.msg.native_busy', 'Another tab or page is using this native engine. Close it, or pick another engine here.'));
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

// The engine is answering about a position we have left (a move from the opponent king's square while the
// numbers keep updating). It can't be repaired from here: stop and re-read the page.
function engine_out_of_sync(best) {
    // a held position (pasted FEN, screen reader) being a move behind is normal: the next read supersedes it
    if (setup_fen) return;
    if (Date.now() - last_resync_at < RESYNC_MIN_GAP_MS) return;
    last_resync_at = Date.now();
    console.warn(`Mephisto: engine answered ${best}, impossible in ${last_eval.fen} -- re-syncing`);
    set_idle_reason(i18n('panel.msg.resyncing',
        'The engine answered for a different position - re-reading the board.'));
    abandon_search();
    search_same_position();
}

// A finished variant game: chess.js knows only standard checkmate, so each variant's own win condition is
// read off the board (an atomic king gone, antichess pieces/moves gone, racing kings on rank 8, a king on
// the hill, the horde gone, three checks). Returns {winner: 'w'|'b'|null (draw), reason} or null.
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
            if (!bk) return {winner: 'w', reason: 'black king destroyed'};
            if (!wk) return {winner: 'b', reason: 'white king destroyed'};
        }
        if (variant === 'racingkings') {
            // both kings on rank 8 is a draw; White first with Black to move: Black may still follow
            const w8 = wk && wk.rank === 7, b8 = bk && bk.rank === 7;
            if (w8 && b8) return {winner: null, reason: 'both kings reached the eighth rank'};
            if (w8) {
                const follow = board.turn() === 'b'
                    && board.moves({verbose: true}).some(m => m.piece === 'k' && m.to[1] === '8');
                return follow ? null : {winner: 'w', reason: 'king reached the eighth rank'};
            }
            if (b8) return {winner: 'b', reason: 'king reached the eighth rank'};
        }
        if (variant === 'kingofthehill') {
            const hill = (k) => k && k.rank >= 3 && k.rank <= 4 && k.file >= 3 && k.file <= 4;
            if (hill(wk)) return {winner: 'w', reason: 'king reached the centre'};
            if (hill(bk)) return {winner: 'b', reason: 'king reached the centre'};
        }
        if (variant === 'horde') {
            // ANY white piece: horde pawns promote
            const hordeLeft = rows.flat().some(p => p && p.color === 'w');
            if (!hordeLeft) return {winner: 'b', reason: 'the horde is gone'};
        }
        if (variant === 'antichess') {
            const left = (color) => rows.flat().some(p => p && p.color === color);
            if (!left('w')) return {winner: 'w', reason: 'all pieces given away'};
            if (!left('b')) return {winner: 'b', reason: 'all pieces given away'};
            if (board.moves().length === 0) {
                const stm = fen.split(' ')[1];
                return {winner: stm, reason: 'no moves left'};
            }
        }
        if (variant === '3check') {
            // the counter in the FEN's extra field, e.g. "+2+1" (white's, then black's)
            const m = /\s\+(\d)\+(\d)\s*$/.exec(fen);
            if (m) {
                if (+m[1] >= 3) return {winner: 'w', reason: 'three checks delivered'};
                if (+m[2] >= 3) return {winner: 'b', reason: 'three checks delivered'};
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
                if (given.w >= 3) return {winner: 'w', reason: 'three checks delivered'};
                if (given.b >= 3) return {winner: 'b', reason: 'three checks delivered'};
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
    const white = i18n('color.white', 'White'), black = i18n('color.black', 'Black');
    const toplay = (turn === 'w') ? white : black;
    const next = (turn === 'w') ? black : white;
    // toplay/next are translated labels; side tests use this ('Weiß' !== 'white')
    const toplay_side = (turn === 'w') ? 'white' : 'black';
    // a won variant ends the analysis (the engine knows no exploded king or third check)
    const vres = variant_result(last_eval.fen, config.variant, last_pos.startFen, last_pos.moves);
    if (vres) {
        const side = vres.winner === 'w' ? white : black;
        update_evaluation(i18n('panel.msg.variant_over', 'Game over'));
        update_best_move((vres.winner ? i18n('panel.msg.wins', '{side} Wins', {side}) : i18n('panel.msg.draw', 'Draw'))
            + ` - ${vres.reason}`);
        clear_next_move_eta();
        toggle_calculating(false);
        return;
    }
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
                return;
            }
        } catch (e) { /* a variant position chess.js cannot read: the engine's word stands */ }
        const antichess = config.variant === 'antichess';
        if (mated) {
            update_evaluation(i18n('panel.msg.checkmate', 'Checkmate!'));
            update_best_move(i18n('panel.msg.wins', '{side} Wins', {side: antichess ? toplay : next}));
        } else {
            update_evaluation(i18n('panel.msg.stalemate', 'Stalemate!'));
            update_best_move(antichess ? i18n('panel.msg.wins', '{side} Wins', {side: toplay})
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
            const startSquare = best.substring(0, 2);
            const startPiece = board.position()[startSquare];
            const startPieceType = (startPiece) ? startPiece.substring(1) : null;
            if (startPieceType) {
                update_best_move(piece_name_map[startPieceType]);
            }
        } else {
            update_best_move('');
        }
    } else {
        // Pondering the opponent's turn: say so, or it looks like a stalled search (Maia can't ponder)
        const pondering = config.ponder && toplay_side !== our_side() && !is_one_pass();
        update_best_move(`${pondering ? i18n('panel.msg.pondering', 'Pondering - ') : ''}` + i18n('panel.msg.to_play_best', '{side} to play, best move is {move}', {side: toplay, move: esc_html(notate(last_eval.fen, best))}));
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
            const startSquare = best.substring(0, 2);
            if (board.position()[startSquare] == null) {
                // stale best move: the opponent moved mid-evaluation and this is their move
                return;
            }
            const startPiece = board.position()[startSquare].substring(1);
            const l0 = last_eval.lines[0];
            if (l0 != null) {
                request_console_log(`${piece_name_map[startPiece]} ==> ${'mate' in l0 ? `#${l0.mate}` : l0.score / 100.0}`);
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
            // A DROP (Q@b5) is a move the page side cannot make: it clicks from a square to a square.
            // Say so, rather than show the drop as the best move and sit there while the clock runs.
            if (/^[PNBRQ]@/i.test(best)) {
                set_idle_reason(i18n('panel.msg.drop_by_hand', 'The best move is a drop ({move}). Autoplay cannot place pieces from the pocket: play it yourself.', {move: best}));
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
                const book = config.puzzle_mode ? null : book_pick(last_eval.fen);
                if (book && !premove_reply_playable(last_eval.fen, book)) {
                    console.warn('Mephisto: ignoring a book move that is not ours/legal here:', book);
                }
                // the tablebase outranks everything: at <=7 men the position is SOLVED
                const tb = tablebase_pick(last_eval.fen);
                if (tb && !premove_reply_playable(last_eval.fen, tb)) {
                    console.warn('Mephisto: ignoring a tablebase move that is not ours/legal here:', tb);
                }
                // no puzzle-database branch: maybe_play_puzzle_move plays a known position before any search
                const tb_ok = tb && premove_reply_playable(last_eval.fen, tb);
                // a style is a preference between moves the engine called equal, so it sits under the two facts
                const styled = config.puzzle_mode ? best : playstyle_pick(best);
                if (styled !== best && !premove_reply_playable(last_eval.fen, styled)) {
                    console.warn('Mephisto: ignoring a playstyle move that is not ours/legal here:', styled);
                }
                const style_ok = styled !== best && premove_reply_playable(last_eval.fen, styled);
                // contempt sits above the styles: it decides how the GAME ends
                const fought = config.puzzle_mode ? best : contempt_pick(best);
                const fight_ok = fought !== best && premove_reply_playable(last_eval.fen, fought);
                if (fought !== best && !fight_ok) {
                    console.warn('Mephisto: ignoring a contempt move that is not ours/legal here:', fought);
                }
                // book_ok, not book: each log names the pick actually played
                const book_ok = !!book && premove_reply_playable(last_eval.fen, book);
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
                    const elapsed = Date.now() - search_start;
                    const residual = Math.max(0, Math.round(pick.think - elapsed));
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
    bar.style.top = flipped ? '0' : 'auto';
    bar.style.bottom = flipped ? 'auto' : '0';
    bar.style.height = `${frac * 100}%`;
}

// A bar for a position no engine evaluated (a database-answered puzzle). Not record_eval_history:
// 0.5 here means "not measured", not a measured equality.
function draw_eval_bar_unevaluated() {
    const bar = PANEL_ROOT.getElementById('eval-bar-white');
    if (bar) set_eval_bar_fill(bar, 0.5);
    // the graph and Live Stats ride this message too, so it is not gated on the bar's own toggle
    if (config.eval_bar || config.eval_history || config.live_stats) {
        request_draw_eval_bar({frac: 0.5, text: '0.0', winningWhite: true, bar: !!config.eval_bar,
                               history: config.eval_history ? eval_history : null,
                               stats: config.live_stats ? live_stats(eval_history) : null,
                               phases: null});
    }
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

function update_eval_bar(line, force = false) {
    const bar = PANEL_ROOT.getElementById('eval-bar-white');
    if (!bar || !line) return;
    const depth = Number.isFinite(line.depth) ? line.depth : 0;
    if (!force && depth < EVAL_MIN_DEPTH && !is_one_pass()
        && eval_bar_fen && eval_bar_fen !== last_eval.fen) {
        held_eval_line = line;   // the position moved on and this reading is too shallow to show
        return;
    }
    let frac; // white's share of the bar; scores/mates are white-relative here
    if ('mate' in line) {
        // mate 0 = the side to move IS checkmated, so the sign carries no direction
        frac = (line.mate === 0) ? ((turn === 'w') ? 0 : 1) : ((line.mate > 0) ? 1 : 0);
    } else {
        const winning_chance = 2 / (1 + Math.exp(-0.00368 * line.score)) - 1; // lichess curve, cp -> [-1,1]
        frac = Math.max(0.03, Math.min(0.97, 0.5 + winning_chance / 2));
    }
    set_eval_bar_fill(bar, frac); // the TEXT eval stays white-relative
    // one history entry per position (a re-analysis overwrites, the panel re-evaluates constantly)
    record_eval_history(frac);

    // mirror the bar onto the site board (score inside, on the winning side's end)
    if (config.eval_bar || config.eval_history || config.live_stats) {
        const text = ('mate' in line) ? `M${Math.abs(line.mate)}` : (Math.abs(line.score) / 100).toFixed(1);
        request_draw_eval_bar({frac, text, winningWhite: frac >= 0.5, bar: !!config.eval_bar,
                               history: config.eval_history ? eval_history : null,
                               stats: config.live_stats ? live_stats(eval_history) : null,
                               phases: config.eval_history
                                   ? game_phases(premove_tracker.startFen, premove_tracker.moves) : null});
    }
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

// grouped Swiss-style: 1019100 -> "1'019'100 NPS"
function format_nps(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'") + ' NPS';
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
        if (Number.isFinite(l0.depth) && l0.depth >= 12) { record_nps_sample(l0.nps); record_advice_nps(l0.nps); }
    }
    if ('mate' in l0) {
        update_evaluation(i18n('panel.msg.mate_in', 'Checkmate in {n}', {n: l0.mate}));
    } else {
        update_evaluation(i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}',
            {score: l0.score / 100.0, depth: l0.depth}));
    }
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
    const whitePct = (wdl[0] / 10).toFixed(1);
    const drawPct = (wdl[1] / 10).toFixed(1);
    const blackPct = (100 - wdl[0] / 10 - wdl[1] / 10).toFixed(1); // derive third -> always sums to 100
    const w = `${i18n('color.white', 'White')} ${whitePct}%`, d = `${i18n('panel.msg.draw', 'Draw')} ${drawPct}%`,
        b = `${i18n('color.black', 'Black')} ${blackPct}%`;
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

// The explorer overlay: opening name and most-played replies with W/D/L; it never decides anything.
function render_explorer() {
    const panel = PANEL_ROOT.getElementById('book-lines');
    if (!panel) return;
    const show = config.explorer && (explorer_data?.moves?.length || explorer_error || explorer_out_of_book);
    panel.style.display = show ? '' : 'none';
    apply_explorer(!!show); // grow/shrink the fixed-size panel box to match
    if (!show) { panel.innerHTML = ''; return; }
    if (!explorer_data?.moves?.length) { // say WHY there is no book data
        panel.innerHTML = `<div class="bk-opening">${explorer_error
            ? `Explorer unavailable (${esc_html(explorer_error)})` : 'Out of book'}</div>`;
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
        rows.push(`<div class="bk-opening">${eco}${esc_html(explorer_data.opening.name)}</div>`);
    }
    for (const m of explorer_data.moves.slice(0, 5)) {
        const w = Number(m.white) || 0, d = Number(m.draws) || 0, b = Number(m.black) || 0, n = w + d + b;
        if (!n) continue;
        const pct = v => Math.round(100 * v / n);
        // W/D/L is White's side, as the database reports it
        rows.push(`<div class="bk-line"><b>${esc_html(m.san)}</b> ` +
            `<span class="bk-pct">${pct(w)}/${pct(d)}/${pct(b)}%</span> ` +
            `<span class="bk-pct">(${n.toLocaleString()})</span></div>`);
    }
    panel.innerHTML = rows.join('');
    draw_book_moves();
}

// The panel is a fixed-size box the content script scales: the overlay needs it enlarged (see setPanelBook).
function apply_explorer(show) {
    panel_body()?.classList.toggle('mephisto-book', !!show);
    self.MephistoContent?.setPanelBook?.(!!show);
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
        const evalTxt = (line.maiaprob != null) ? `${(line.maiaprob / 100).toFixed(1)}%`
            : ('mate' in line) ? `#${line.mate}` : (line.score / 100).toFixed(2);
        // eval coloured as the line's arrow (inline beats the dark-mode rule); the move itself, then
        // six dimmed plies of continuation
        const sans = san_preview(last_eval.fen, line.pv, 7).split(' ').filter(Boolean);
        const head = sans[0] || '';
        const cont = sans.slice(1).join(' ');
        rows.push(`<div class="alt-line"><span class="alt-eval" style="color:${line_color(i)}">${evalTxt}</span> ` +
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

// Fairy ignores an unknown UCI_Variant and answers standard chess: say so in the status line.
let unsupported_variant = null;
function note_unsupported_variant(name) {
    unsupported_variant = name;
    const el = PANEL_ROOT.getElementById('game-detection');
    if (el) {
        el.classList.add('unsupported');
        el.innerText = `${name} is not a variant this engine has - the analysis below is standard chess`;
    }
}

// First-use net downloads (model-fetch.js) report `info string mephisto-download <file> <got> <total>`;
// without this a 98 MB download reads as a stuck loading bar.
function download_progress_text(message) {
    const m = /^info string mephisto-download (\S+) (\d+) (\d+)$/.exec(typeof message === 'string' ? message : '');
    if (!m) return null;
    const got = Number(m[2]), total = Number(m[3]);
    return i18n('panel.msg.downloading_net', 'Downloading {file}: {pct}% of {mb} MB (first use only)',
        {file: m[1], pct: total ? Math.floor(100 * got / total) : 0, mb: (total / 1e6).toFixed(1)});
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
        on_engine_best_move(best, threat, true);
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
            line.latest = `${pred} ${reply}`;
            line.pred = pred;
            line.reply = reply;
            line.depth = lineInfo.depth;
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
        const progMapping = 100 * (1 - Math.exp(-prog / 30));
        PANEL_ROOT.getElementById('progBar')?.setAttribute('value', `${Math.round(progMapping)}`);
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
        const raw = el?.value || el?.getAttribute?.('data-fen') || '';
        const m = FEN_PLACEMENT_RE.exec(raw);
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
    return variantish
        ? 'That position is not legal in standard chess - if this is a variant game, set Variant in the Engine tab (or press Detect beside it).'
        : 'The position read off the board was not legal, so it was not analysed. A half-drawn board usually fixes itself on the next move.';
}

function is_legal_position(fen) {
    let chess;
    try {
        chess = new Chess(config.variant, fen);
    } catch (e) {
        return false;
    }
    // Piece counts, standard chess only (Horde has 36 pawns): the WASM Stockfish rejects >32 pieces and its
    // input stays wedged for the life of the offscreen document.
    if (!config.variant || config.variant === 'chess') {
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
    // taketaketake premoves are on (its board has its own premove system); if the queen blunder recurs, gate on 'tt'
    if (config.help_mode || config.puzzle_mode || config.simon_says_mode || config.manual_mode) return;
    if (!premove_certified(line)) return;
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(line.reply ?? '')) return;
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
        if (!premove_certified(line)) continue;
        if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(line.reply ?? '')) continue;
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
const INITIAL_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
let setup_fen = null;        // a manually set position: while held, page scrapes are IGNORED
let snap_crop = null;        // the screen rect the last capture came from, for re-scanning it
// Bumped by every screen read and every cancel: a read landing after a cancel (~0.5 s, longer on first
// use) re-seeded the held position. snap_follow_tick has its own guard.
let snap_gen = 0;

// A panel reload rebuilds this script: park a held position in storage across it.
const SETUP_STASH_KEY = 'setup_fen_stash';
// In-page a rebuild ends in suspend, which (as the real close) clears the stash: panel_reload sets this
// one-shot so that suspend keeps it.
let panel_rebuild_pending = false;

function stash_setup_state() {
    try {
        MephistoConfig.set(SETUP_STASH_KEY, JSON.stringify(setup_fen
            ? {fen: setup_fen, crop: snap_crop, view: setup_view, flipped: snap_flipped} : null));
    } catch (e) { /* storage unavailable: the reload loses it */ }
}

function restore_setup_state() {
    try {
        const raw = JSON.parse(MephistoConfig.get(SETUP_STASH_KEY) || 'null');
        if (!raw?.fen || !is_legal_position(raw.fen)) return false;
        setup_fen = raw.fen;
        snap_crop = raw.crop || null;
        setup_view = (raw.view === 'white' || raw.view === 'black') ? raw.view : null;
        snap_flipped = !!raw.flipped;
        const row = PANEL_ROOT.getElementById('setup-fen-row');
        if (row) row.style.display = '';
        const input = PANEL_ROOT.getElementById('setup_fen_input');
        if (input) input.value = setup_fen;
        setup_fen_msg(i18n('panel.fen.restored', 'Restored the position you had set - Re-detect to follow the page again'));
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
            const side = (turn === 'w') ? i18n('color.white', 'White') : i18n('color.black', 'Black');
            update_best_move(i18n('panel.msg.to_play_best', '{side} to play, best move is {move}',
                {side, move: notate(fen, pick)}));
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
    return config.puzzle_mode && config.puzzle_capture
        && PUZZLE_DB_SITES.includes(detected_prefix)
        && (!config.variant || config.variant === 'chess');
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
    const show_and_play = () => {
        if (last_eval.fen === fen) {
            const pick = puzzle_pick(fen);
            if (pick) show_puzzle_answer(pick);
            draw_moves();
        }
        maybe_play_puzzle_move(fen);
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
        // a hit ends the wait too, but only for THIS position (or its watchdog re-enters on_new_pos)
        const w = puzzle_deferred;
        const ours = w && puzzle_key(w.fen) === puzzle_key(fen);
        if (ours) { puzzle_deferred = null; clearTimeout(puzzle_defer_timer); }
        puzzle_solutions = puzzle_expand(fen, res.solution);
        puzzle_rating = res.rating ?? null;
        puzzle_from_page = false;
        console.log(`Puzzle DB: solution known -- ${res.solution}` +
                    (puzzle_rating ? ` (rated ${puzzle_rating})` : ''));
        update_best_move_suffix();
        // A deferred position isn't in last_eval yet, so re-enter on_new_pos (as a miss does) to record,
        // draw and play it; otherwise on_new_pos already ran and found nothing: show and play it here.
        if (ours) { on_new_pos(w.fen, w.startFen, w.moves); return; }
        show_and_play();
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
    if (!w || puzzle_key(w.fen) !== puzzle_key(fen)) return;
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
let puzzle_retry_timer = null;
let puzzle_retry = {key: null, until: 0};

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
    if (puzzle_retry.key !== key) puzzle_retry = {key, until: Date.now() + PUZZLE_MOVE_WINDOW_MS};
    clearTimeout(puzzle_retry_timer);
    puzzle_retry_timer = setTimeout(() => {
        if (puzzle_key(last_eval.fen) !== key) return; // the move landed
        if (Date.now() > puzzle_retry.until) {
            console.warn(`Mephisto: puzzle move ${uci} did not land within ` +
                `${PUZZLE_MOVE_WINDOW_MS}ms -- giving up on this position (Re-detect to retry)`);
            bgTrace('puzzle move gave up', {uci});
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
            explorer_data = null;
            console.warn('Mephisto: explorer lookup failed -', explorer_error);
            render_explorer();
            return;
        }
        explorer_error = null;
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
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = fen;
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (row) row.style.display = '';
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
    const parts = [`<span class="pl-move${panel_line_idx === -1 ? ' pl-current' : ''}" data-idx="-1">${i18n('panel.line_start', 'start')}</span>`];
    // numbered from the base's side to move and move number, as current_pgn
    const bf = String(panel_line_base || '').split(' ');
    const black0 = bf[1] === 'b', move0 = Math.max(1, parseInt(bf[5], 10) || 1);
    panel_line.forEach((m, i) => {
        const ply = i + (black0 ? 1 : 0), n = move0 + Math.floor(ply / 2);
        const num = ply % 2 === 0 ? `${n}.` : (i === 0 ? `${n}...` : '');
        parts.push(`<span class="pl-move${i === panel_line_idx ? ' pl-current' : ''}" data-idx="${i}">${num}${m.san}</span>`);
    });
    el.innerHTML = parts.join(' ');
    // scroll the strip itself: scrollIntoView also scrolled the panel body sideways
    const cur = el.querySelector('.pl-current');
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
    const row = PANEL_ROOT.getElementById('setup-fen-row');
    if (row) row.style.display = '';
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = next;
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

// Fill the dropdown and show or hide the row; rebuilds only when the list or selection changed.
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
    const auto = document.createElement('option');
    auto.value = 'auto';
    // an empty list means the library script was never injected (updated without a reload): say so
    auto.textContent = games.length
        ? i18n('panel.bot.auto', 'Auto (fits your colour)')
        : i18n('panel.bot.no_library', 'No games loaded - reload the extension');
    sel.appendChild(auto);
    for (const g of games) {
        const o = document.createElement('option');
        o.value = g.id;
        // the move count says how long it takes; the result, because a drawn line doesn't win
        const n = Math.ceil(g.moves.length / 2);
        o.textContent = i18n('panel.bot.opt', '{name} - {n} ({res})',
            {name: g.name, n, res: bot_result(g.winner)});
        sel.appendChild(o);
    }
    sel.value = games.some(g => g.id === want) ? want : 'auto';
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

    const want = config.bot_trick_game || 'auto';
    const game = bot_pick(want, retried || our_side());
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
                ? i18n('panel.bot.wrong_colour_white', 'That game is a win for black, and you are playing white.')
                : i18n('panel.bot.wrong_colour_black', 'That game is a win for white, and you are playing black.');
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

function snap_following() {
    return snap_follow_timer !== null;
}

function snap_follow_stop() {
    if (snap_follow_timer !== null) clearTimeout(snap_follow_timer);
    snap_follow_timer = null;
    snap_unexplained = 0;   // a count from this session must not shorten the next one's re-seed
    update_snap_follow_button();
}

function snap_follow_start() {
    if (snap_following() || !snap_crop) return;
    snap_unexplained = 0;
    // chained, not setInterval: a fixed 250 ms clock hit the quota and dropped ticks, running behind a video
    const loop = async () => {
        if (snap_follow_timer === null) return;
        const t0 = Date.now();
        await snap_follow_tick();
        if (snap_follow_timer === null) return;
        // straight back in, no faster than the quota, measured from the start of the last read
        const since = Date.now() - t0;
        snap_follow_timer = setTimeout(loop, Math.max(0, SNAP_QUOTA_MS - since));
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
        // tab gone or recogniser down: stop rather than spin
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
    btn.textContent = snap_following() ? i18n('panel.stop_following', 'Stop following') : i18n('panel.follow_screen', 'Follow screen');
    btn.classList.toggle('following', snap_following());
}

// The panel hides for a capture that must FIND the board (the detector picked the panel's own board;
// blanking it took a strip of the real board). Not for follow reads (known box; would flicker).
// fn gets `show` to bring it back once the frame is captured (before recognition / a model download).
async function with_panel_hidden(fn) {
    const wrap = PANEL_ROOT.getElementById && PANEL_ROOT.getElementById('mephisto-overlay');
    if (!wrap) return fn(null);                   // toolbar popup: not in the captured tab
    const before = wrap.style.opacity;
    let shown = false;
    const show = () => { if (!shown) { shown = true; wrap.style.opacity = before || ''; } };
    wrap.style.opacity = '0';
    // two frames: one for the style to apply, one for the compositor to have painted without it
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    try {
        return await fn(show);
    } finally {
        show();
    }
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
        el.textContent += ` · ${i18n('panel.fen.could_not_fix', 'could not fix: {list}', {list: unresolved.join(', ')})}`;
    }
    if (!unsure.length) return;
    el.appendChild(document.createTextNode(` · ${i18n('panel.fen.least_sure', 'least sure:')} `));
    unsure.forEach((sq, i) => {
        if (i) el.appendChild(document.createTextNode(', '));
        const name = (p) => p || i18n('panel.fen.empty', 'empty');
        const chip = document.createElement('span');
        chip.className = 'mephisto-fix-chip';
        chip.textContent = `${sq.square} ${name(sq.piece)} ${Math.round(sq.prob * 100)}%`;
        if (sq.repaired) chip.textContent += ` ${i18n('panel.fen.rule_fix', '(rule fix)')}`;
        if (sq.alt != null && sq.alt !== sq.piece) {
            chip.title = sq.repaired
                ? i18n('panel.fen.chip_put_back', 'Changed because the read had {why}. Click to put back {piece}.', {why: sq.repaired, piece: name(sq.alt)})
                : i18n('panel.fen.chip_make', 'Click to make {square} {piece} ({pct}%)', {square: sq.square, piece: name(sq.alt), pct: Math.round((sq.altProb || 0) * 100)});
            chip.dataset.square = sq.square;
            chip.dataset.alt = sq.alt;
            chip.addEventListener('click', () => apply_square_fix(sq.square, sq.alt));
        } else {
            chip.classList.add('mephisto-fix-chip-dead');   // nothing to offer, still named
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
        setup_fen_msg(i18n('panel.fen.fix_illegal', 'Making {square} {piece} would not be a legal position.', {square, piece: piece || i18n('panel.fen.empty', 'empty')}));
        return;
    }
    setup_fen = next;
    const input = PANEL_ROOT.getElementById('setup_fen_input');
    if (input) input.value = next;
    stash_setup_state();
    panel_line_reset(next);
    abandon_search();
    setup_fen_msg(i18n('panel.fen.fix_done', '{square} is {piece} now.', {square, piece: piece || i18n('panel.fen.empty', 'empty')}));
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
function request_drag_select() {
    send_to_active_tab({dragSelect: true});
}

function setup_fen_msg(text) {
    const el = PANEL_ROOT.getElementById('setup_fen_msg');
    if (el) el.textContent = text || '';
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
    let parsed;
    try {
        parsed = new Chess(config.variant, fen).fen();
    } catch (e) {
        setup_fen_msg(i18n('panel.fen.not_valid', 'Not a valid FEN'));
        return;
    }
    // chess.js silently loads the standard start for junk: the placement must round-trip
    if (parsed.split(' ')[0] !== fen.split(/\s+/)[0]) {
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
    update_best_move(i18n('panel.msg.puzzle_solution', 'Puzzle solution: {move}', {move: notate(last_eval.fen, uci)}));
    // nothing searched this position: say there is no score (the line above says where the move came from)
    update_evaluation(i18n('panel.msg.no_eval', 'No evaluation - the answer was known'));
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
    // SIZE THE SEARCH TO THE PACE: a clock-aware mode's think time becomes a deeper search, never under
    // the configured time unless hurrying. Humanize alone keeps the default (criticality is post-search).
    const pace = paced_move_target_ms(fen);
    let movetime = config.compute_time;
    if (pace != null) {
        const filled = Math.round(pace.ms - MOVE_MARGIN);
        movetime = pace.lowClock
            ? Math.max(50, Math.min(filled, Math.round(pace.ms)))
            : Math.max(config.compute_time, filled);
        movetime = Math.max(50, movetime);
    } else {
        // humanize without a clock mode: fill the estimated human think
        const hz = humanize_presearch_ms(fen);
        if (hz != null) movetime = Math.max(config.compute_time, Math.round(hz - MOVE_MARGIN));
    }
    // also drives the ponder budget (remote/native) and the per-turn thread cap (WASM)
    const our_turn = ((turn === 'w') ? 'white' : 'black') === our_side();
    // our first move with Humanize or a clock mode: a short search
    if (config.autoplay && (config.humanize || clock_aware()) && our_turn
        && first_move(fen)) movetime = Math.min(movetime, FIRST_MOVE_SEARCH_MS);
    // a forced move needs no thinking time
    try {
        if (new Chess(config.variant, fen).moves().length === 1) movetime = Math.min(movetime, config.compute_time);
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
    if (puzzle_db_enabled() && !puzzle_have && puzzle_answered !== puzzle_key(fen) && !puzzle_in_line(fen)) {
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
            rt = http_remote ? REMOTE_HTTP_MAX_RT : NATIVE_MAX_RT;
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
                                     'it so the next position push can retry');
                        native_inflight = null;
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
        if (moves) {
            send_engine_uci(`position fen ${startFen} moves ${moves}`);
        } else {
            send_engine_uci(`position fen ${fen}`);
        }
        // Manual Mode and pondering are open-ended too; abandon_search cuts a ponder off when they move
        if (config.help_mode || !config.autoplay || config.manual_mode || (config.ponder && !our_turn)) {
            // no move is owed: search to the Analysis Limit, infinite unless set
            send_engine_uci(`go ${analysis_go_args() || 'infinite'}`);
        } else if (searching_by_depth() && !in_time_trouble()) {
            // `go depth` only: a movetime beside it is a race that makes the instrument unreproducible
            send_engine_uci(`go depth ${config.compute_depth}`);
        } else if (searching_by_depth()) {
            // ...except in time trouble: depth mode sends no movetime, so the clock cap needs this branch
            send_engine_uci(`go movetime ${Math.min(movetime, TIME_TROUBLE_SEARCH_MS)}`);
        } else {
            send_engine_uci(`go movetime ${movetime}`);
        }
        search_active = true;
        if (is_one_pass()) one_pass_owed++;
    }

    if (config.simon_says_mode) {
        if (((turn === 'w') ? 'white' : 'black') !== our_side()) {
            draw_moves();
            request_console_log('Best Move: ' + notate(last_eval.fen, last_eval.bestmove));
        }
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
    const prefixMap = {
        li: i18n('panel.detected_on', 'Game detected on {site}', {site: 'Lichess.org'}),
        cc: i18n('panel.detected_on', 'Game detected on {site}', {site: 'Chess.com'}),
        bt: i18n('panel.detected_on', 'Game detected on {site}', {site: 'BlitzTactics.com'}),
        tt: i18n('panel.detected_on', 'Game detected on {site}', {site: 'TakeTakeTake'}),
        cb: i18n('panel.position_detected_on', 'Position detected on {site}', {site: 'ChessBase Tactics'}),
    };

    function parse_position_from_moves(txt, startFen = null) {
        const directKey = (startFen) ? `${startFen}_${txt}` : txt;
        const directHit = fen_cache.get(directKey);
        if (directHit) { // reuse position
            turn = directHit.fen.charAt(directHit.fen.indexOf(' ') + 1);
            return directHit;
        }

        let record;
        const lastMoveRegex = /([\w-+=#]+[*]+)$/;
        const indirectKey = directKey.replace(lastMoveRegex, '');
        const indirectHit = fen_cache.get(indirectKey);
        if (indirectHit) { // append newest move
            const chess = new Chess(config.variant, indirectHit.fen);
            const moveReceipt = chess.move(txt.match(lastMoveRegex)[0].split('*****')[0]);
            turn = chess.turn();
            record = {fen: chess.fen(), startFen: indirectHit.startFen, moves: indirectHit.moves + ' ' + moveReceipt.lan}
        } else { // perform all moves
            const chess = new Chess(config.variant, startFen);
            const sans = txt.split('*****').slice(0, -1);
            let moves = '';
            for (const san of sans) {
                const moveReceipt = chess.move(san);
                moves += moveReceipt.lan + ' ';
            }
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
    set_detection_status(prefixMap[prefix]);
    txt = txt.substring(11);

    if (metaTag.includes('var')) {
        if (txt.includes('&')) { // a custom start position is shipped along (chess960 / "From Position")
            const puzTxt = txt.substring(0, txt.indexOf('&'));
            const fenTxt = txt.substring(txt.indexOf('&') + 6);
            // `true` = move-0 position, so castling rights are inferred from the board
            const startFen = parse_position_from_pieces(puzTxt, true).fen;
            return parse_position_from_moves(fenTxt, startFen);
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
let last_eval_string = null;

// Both readings on one line, each named (`Score: 2.31 at depth 24 / Tablebase: winning, DTZ 27`): an
// estimate and a result, side by side. With no tablebase answer the engine's number stands.
function update_evaluation(eval_string) {
    if (eval_string != null) last_eval_string = eval_string;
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
        const pool = moves.filter(holds);
        return pool.length === 1 ? 'only move that draws' : 'holds the draw';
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
        const captured = before.get(to);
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
// Silent at Multi Lines 1: it never widens the search to find a gap.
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
        // mate scores don't subtract meaningfully against centipawns
        if (a.mate != null || b.mate != null) {
            return (a.mate != null && b.mate == null) ? i18n('panel.conf.only_line_mates', 'Only line that mates') : '';
        }
        if (typeof a.score !== 'number' || typeof b.score !== 'number') return '';
        const gap = Math.abs(a.score - b.score);
        if (gap >= CONFIDENCE_ONLY_MOVE_CP) return i18n('panel.conf.clearly_best', 'Clearly best (+{gap})', {gap: (gap / 100).toFixed(1)});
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

function update_best_move(line1) {
    if (line1 != null) {
        last_best_move_line = line1;
        PANEL_ROOT.getElementById('chess_line_1').innerHTML = line1 + readout_extras();
    }
}

// --- Why nothing is happening: one sentence in the panel, since silence drew three "autoplay is
// broken" reports about refusals by design. The detail goes to the trace.
let idle_reason_text = '';
// a short hold for a requested answer: engine frames clear the line, and wiped the self-test result
// within a frame (measured 12.09.2026). A real reason still wins.
let idle_hold_until = 0;

function set_idle_reason(text) {
    if (!text && Date.now() < idle_hold_until) return;
    idle_reason_text = text || '';
    const el = PANEL_ROOT.getElementById('idle-reason');
    if (!el) return;
    el.textContent = idle_reason_text;
    el.hidden = !idle_reason_text;
}
const clear_idle_reason = () => set_idle_reason('');
let last_best_move_line = null; // the readout without the tablebase suffix, so it can be re-rendered

// the tablebase answer arrives after the readout is drawn, so re-render with the verdict appended
function update_best_move_suffix() {
    if (last_best_move_line == null) return;
    const el = PANEL_ROOT.getElementById('chess_line_1');
    if (el) el.innerHTML = last_best_move_line + readout_extras();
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

// Copy `text`, flashing the button's icon as the receipt (Copy FEN, Copy PGN)
async function copy_to_button(id, text) {
    if (!text) return;
    const icon = PANEL_ROOT.getElementById(id)?.querySelector('.mp-icon');
    const ok = await copy_text(text);
    if (!icon) return;
    const prev_icon = icon.textContent;
    icon.textContent = ok ? '✓' : '✕';
    setTimeout(() => { icon.textContent = prev_icon; }, 900);
}

// Everything the panel shows about this position as plain text (not markdown: it gets pasted anywhere)
function analysis_text() {
    const fen = last_eval.fen;
    if (!fen) return null;
    const out = [`FEN: ${fen}`, `Engine: ${config.engine}`];
    const top = last_eval.lines?.[0];
    if (top) {
        const score = ('mate' in top && top.mate != null) ? `mate in ${top.mate}` : `${(top.score / 100).toFixed(2)}`;
        out.push(`Score: ${score} at depth ${top.depth ?? '?'}`);
    }
    const tb = tablebase_label();
    if (tb) out.push(tb);
    for (let i = 0; i < (last_eval.activeLines || 0); i++) {
        const l = last_eval.lines?.[i];
        if (!l || !l.move) continue;
        const score = ('mate' in l && l.mate != null) ? `#${l.mate}` : (l.score / 100).toFixed(2);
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
    const sel = PANEL_ROOT?.getElementById?.('qs_engine');
    const engine = [...(sel?.options || [])].find(o => o.value === config.engine)?.textContent?.trim()
                   || config.engine;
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

// The game so far, as PGN. chess.js has no pgn() of its own, so build it from history()'s SAN --
// the same replay the analysis already does. Returns null when there's nothing to copy, or when the
// variant is one chess.js can't replay (see CHESSJS_VARIANTS), rather than emitting a wrong game.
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
    // A non-standard start (chess960, "From Position") MUST ship as SetUp+FEN tags -- without them
    // the PGN reads back from move 1 of the standard position, i.e. a different game entirely.
    if (startFen) tags.push('[SetUp "1"]', `[FEN "${startFen}"]`);

    // Number from the START position rather than from "1." with white: a From-Position game can
    // begin at any move number, and with black to play -- which PGN writes as `12... Nf6`.
    const fields = (startFen || '').split(' ');
    let num = parseInt(fields[5]) || 1;
    let black = fields[1] === 'b';
    let body = '';
    for (let i = 0; i < san.length; i++) {
        if (!black) body += `${num}. `;
        else if (i === 0) body += `${num}... `; // black to move at the start needs the ellipsis once
        body += san[i] + ' ';
        // THE PANEL'S OWN READING OF EVERY PLY, in the comment format lichess and chess.com both
        // already write and read: `{[%eval 0.31] [%depth 22]}`. It is the panel's live evaluation
        // of the position AFTER the move, at whatever depth it actually reached in the game -- not
        // a re-analysis, which is what Game Review is for. Only plies that were really measured get
        // a comment; a filler value copied forward to keep the graph a curve is not a measurement.
        if (config.game_log) {
            const c = game_log_comment(i + 1);
            if (c) body += c + ' ';
        }
        if (black) num++;
        black = !black;
    }
    return `${tags.join('\n')}\n\n${body.trim()}`;
}

// THE GAME SO FAR, INTO GAME REVIEW. The worker parks the PGN and opens Review in a new tab, which
// picks it up and starts the run: the panel cannot open an extension page itself (see openOptions).
// The same PGN Copy PGN writes, so a game Copy PGN refuses (no moves, a variant chess.js cannot
// replay) is refused here too, with a line saying so rather than an empty Review page.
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

// Compact mode: collapse to just the status + move lines + score, hiding the board, the eval bar,
// quick-settings and the extras. The toggle lives in the floating panel's TITLE BAR (window chrome,
// next to minimize) -- the button row along the bottom is full, and a control that hides the panel's
// contents shouldn't live among the contents it hides.
function toggle_compact() {
    config.compact = !config.compact;
    MephistoConfig.set('compact', config.compact);
    apply_compact();
}

// THE PANEL'S THEME. Dark and Light are fixed; System follows prefers-color-scheme and changes
// with it while the panel is open, without a rebuild. One listener per document: it reads
// config.theme each time, so a panel rebuilt under another theme needs no second one.
function apply_theme() {
    panel_body()?.classList.toggle('mephisto-dark', MephistoConfig.themeIsDark(config.theme));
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
    // Hiding elements can't shrink the panel on its own: it's a FIXED-size box that the content
    // script scales, so the box and its wrapper have to be resized too. No-op in the toolbar popup,
    // where Chrome sizes the bubble around the content.
    self.MephistoContent?.setPanelCompact?.(!!config.compact);
}

// Native engines are a separate process that may simply not be installed, and the failure is
// otherwise silent (the panel just never evaluates). Probe the host -- `ping` answers WITHOUT
// launching the engine -- and show a dot. WASM engines are bundled, so the dot is hidden for them.
async function refresh_engine_health() {
    const el = PANEL_ROOT.getElementById('engine-health');
    if (!el) return;
    if (!NATIVE_ENGINES.includes(config.engine)) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.className = 'probing';
    el.title = 'Checking the native host…';
    const want = config.engine; // a switch mid-probe must not let a stale result paint the new engine
    const frame = await native_host_probe(native_port_name());
    if (config.engine !== want) return;
    const ok = !!frame, old = ok && native_host_outdated(frame);   // BOUNDARY-2
    if (old) bgTrace('native host out of date', {engine: want, protocol: frame.protocol ?? 'none', want: NATIVE_HOST_PROTOCOL});
    el.className = old ? 'old' : ok ? 'ok' : 'down';
    // the update step per OS: "copy the host files again" was wrong for Tetrarch on Windows, whose
    // installer is re-run
    el.title = old ? i18n('panel.native_host_old', 'Native host out of date - {hint}, then reload the page.', {hint: native_update_hint()})
        : ok ? 'Native host is responding' : i18n('panel.native_host_down', 'Native host not responding - {hint}', {hint: native_setup_hint()});
}

// The status line under the buttons. A variant chess.js can't replay would otherwise sit there
// showing a normal "Game detected on ..." while analysing the wrong position -- say so instead.
function set_detection_status(text) {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    if (!CHESSJS_VARIANTS.includes(config.variant)) {
        // reuse the dropdown's own label rather than keeping a second name map in sync
        const opt = [...(PANEL_ROOT.getElementById('qs_variant')?.options || [])]
            .find(o => o.value === config.variant);
        el.innerText = `${opt ? opt.innerText : config.variant}: analysis not supported`;
        el.classList.add('unsupported');
        return;
    }
    el.classList.remove('unsupported');
    el.innerText = text;
}

// #game-detection carried data-i18n, so every language load put "No Chess Game Detected" over a live
// status, and in a 4-player game or on a held position nothing repainted it until the next ply.
// The idle text is now translated here, and only while the line still
// shows it: the English markup text, or the translation this painted last (a panel rebuilt in the
// same context starts from English markup again).
const IDLE_DETECTION_EN = 'No Chess Game Detected';
function paint_idle_detection() {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    const shown = el.textContent.trim();
    if (shown !== IDLE_DETECTION_EN && shown !== el.dataset.idle) return;   // a live status: leave it
    el.textContent = el.dataset.idle = i18n('panel.no_chess_game_detected', IDLE_DETECTION_EN);
}

function panel_reload() {
    if (IS_CONTENT_SCRIPT) {
        // the stash may lag setup_fen (a turn flip, a move on the panel board): park the current one
        if (self.MephistoContent?.reopenPanel) { stash_setup_state(); panel_rebuild_pending = true; }
        self.MephistoContent?.reopenPanel?.(); return;
    }
    location.reload();
}

// "Receiving end does not exist" means the tab has no live content-script. The overwhelmingly common
// cause is a RELOADED EXTENSION with the game tab still open: reloading orphans every content script
// already injected, and the orphan cannot be messaged again. The popup then polls into the void and
// sits on "No Chess Game Detected" forever -- which reads as a broken scraper rather than a page that
// needs reloading. This counter is the toolbar popup's detector; the floating panel IS the content
// script and is orphaned WITH it, which stop_if_orphaned catches.
//
// The error was deliberately swallowed (it is expected on non-chess tabs), so this counts instead:
// a couple of consecutive failures is a dead relay, one is just a tab that isn't ready.
// Chrome names the cause, and the two causes need different fixes -- so report WHICH, rather than
// one message that is right half the time:
//   "Receiving end does not exist"  -> no live content-script (extension reloaded, tab not reloaded)
//   "Cannot access contents of..."  -> no host permission for this site (a manifest matter, and the
//                                      reason the toolbar popup can fail where the floating panel
//                                      cannot: the panel talks to content-script.js in its own
//                                      isolated world and never touches chrome.tabs at all)
let relay_failures = 0;
function note_relay_result(lastError) {
    // "The message port closed before a response was received" is the NORMAL answer of a live
    // content script: it calls sendResponse only for detectVariant and puzzleCaptureFor, so every
    // queryfen / pushConfig / drawHint callback carries it. Counting it called a healthy tab dead
    // within three messages and, since nothing ever reset the count, left the real orphan detector
    // spent after boot. It proves a receiver exists: treat it as success.
    if (!lastError || /message port closed/i.test(String(lastError.message || lastError))) {
        relay_failures = 0; return;
    }
    if (++relay_failures !== 3) return; // exactly 3 -> report once, don't repaint every poll
    const why = String(lastError.message || lastError);
    console.warn('Mephisto: the panel cannot reach this tab\'s content script:', why);
    set_detection_status(/access|permission/i.test(why)
        ? i18n('panel.no_site_access', 'No access to this site - check the extension\'s permissions')
        : i18n('panel.reload_the_page', 'Reload this page - the extension was updated'));
}

function send_to_active_tab(message) {
  // In-page panel: content-script.js is in THIS isolated world -- call it directly. chrome.tabs is
  // undefined here, and runtime.sendMessage would go to the extension, never to a sibling content script.
  if (IS_CONTENT_SCRIPT) {
      try { self.MephistoContent?.handle(message); } catch (e) { console.warn('Mephisto: panel->content failed', e); }
      return;
  }
  try { // chrome.* throws "Extension context invalidated" if the extension was reloaded while this
        // popup page is still live -- harmless (a reload re-injects a fresh one)
    // read lastError so "Receiving end does not exist" (no content-script on tab) stays unlogged
    if (MY_TAB_ID) { // normal path: talk to OUR tab only, even when it's in the background
        chrome.tabs.sendMessage(MY_TAB_ID, message, () => note_relay_result(chrome.runtime.lastError));
        return;
    }
    // The TOOLBAR POPUP lands here only if initPanel could not resolve its tab (it has no ?tab=;
    // CONTEXT-2 binds MY_TAB_ID to the active tab at boot). Both paths report: the first version of
    // note_relay_result never fired because the toolbar popup always took this one.
    chrome.tabs.query({active: true, currentWindow: true}, function (tabs) { // fallback: no tab id yet
        if (!tabs[0]?.id) return note_relay_result({message: 'no active tab'});
        chrome.tabs.sendMessage(tabs[0].id, message, () => note_relay_result(chrome.runtime.lastError));
    });
  } catch (e) { /* extension context invalidated -- ignore */ }
}

let fen_request_inflight = false;
let fen_request_timer = null;

function request_fen() {
    // don't pile up overlapping fen requests when the scrape round-trip is slower than the fallback
    // poll (at least 1 s) or the event-driven callers. Self-heals: the 500ms timer clears the flag
    // when no reply ever comes (no or orphaned content script, sendMessage error), so polling can
    // never wedge. The content script answers 'no' while it performs a move.
    if (fen_request_inflight) return;
    fen_request_inflight = true;
    clearTimeout(fen_request_timer);
    fen_request_timer = setTimeout(() => { fen_request_inflight = false; }, 500);
    send_to_active_tab({queryfen: true});
}

// An empty square that the moving piece CANNOT legally reach -- clicking it first clears any
// stale board selection (e.g. a piece left selected by a failed click) without risking an
// accidental move (a random empty square might be a legal destination and would move the piece).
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

// -------------------------------------------------------------------------------------------
// Humanize + Clock Mode: decide WHAT to play (occasionally a non-best line, capped loss) and
// HOW LONG to visibly "think" (instant recaptures/forced moves, long thinks on critical
// positions, everything scaled to the clock when Clock Mode reads one off the page).

// How many lines the ENGINE searches. Humanize picks its move out of that list, so the list has to
// actually contain the move it wants; the DISPLAY still honours config.multiple_lines.
//
// The mistake/blunder bands (by default 230-377cp / 377-600cp worse, see humanize_thresholds) can only be filled by
// moves the engine ranks LOW. Its top 3 all sit within ~40cp of each other, so at MultiPV 3 those
// pools were always empty and every mistake/blunder roll silently fell back to the best move --
// which is exactly why the mix produced 97%-accuracy, 0-mistake games. Moves that bad usually start
// around rank 6-12 in a middlegame, so ask for a deep list when those bands are switched on.
//
// Only when they're switched on: a wide MultiPV makes the engine search every one of those root
// moves properly, which costs real depth. Nobody who leaves mistakes/blunders at 0 should pay it.
const HUMANIZE_DEEP_MULTIPV = 20;
// Roughly how far down the cp ladder a short (6-line) list reaches in a typical middlegame: its 6th
// move is usually only ~40-60cp worse than best. Any band that extends past this needs a wide list.
const HUMANIZE_SHALLOW_REACH_CP = 60;

// TWO FEATURES READ THE ENGINE'S SECOND LINE, and at Multi Lines 1 -- the default -- there is no
// second line, so both silently did nothing for anyone who had not also raised the slider. A style
// (Fighter's contempt among them) needs an alternative to the move it would replace; the Complexity
// Clock measures the gap between the top two. Humanize already raises the search's line count for its own needs (below) and the DISPLAY
// still honours config.multiple_lines, so this is the same trick in the same place: what the ENGINE
// is asked for, not what the panel lists.
const MULTIPV_FLOOR_MODES = ['complexity_clock'];
// A PLAYSTYLE CHOOSES BETWEEN LINES too, so a style other than Balanced gets the same floor. The row
// used to hide at Multi Lines 1, the default, which kept every style out of sight for most people.
// Only where the style can choose (playstyle_applies): a style stored for normal games used to keep
// a variant's search at two lines, with the row hidden and nothing reading the second line (audit
// 3.1.335 POPUP3-5).
function style_needs_lines() {
    return !!config.playstyle && config.playstyle !== 'balanced' && playstyle_applies();
}

// Play Book Moves scores explorer moves from the engine's own lines and skips any it did not list, so
// at the default of one line the pool held the engine's move and openings never varied (PLAY-5). Four
// covers the usual spread of book replies. The search is back to its normal width once out of book.
const BOOK_MULTIPV = 4;

// Only while the explorer can actually answer: in Puzzle Mode, a variant, a hidden tab without
// Background Play, or after a failed lookup it is never asked (or never answers), the out-of-book
// latch is never reached, and every search stayed at four lines for no book move (audit 3.1.328
// PLAY-2). A failed lookup clears on the next one that answers.
function multipv_floor() {
    if (config.book_play && config.autoplay && !explorer_out_of_book && explorer_enabled() && !explorer_error
        && !(document.hidden && !config.background_play)) return BOOK_MULTIPV;
    return (MULTIPV_FLOOR_MODES.some(k => config[k]) || style_needs_lines()) ? 2 : 1;
}

// SUGGEST A HUMAN ERROR needs the same wide list Humanize's error bands do: an inaccuracy (5% win,
// about half a pawn level) sits around rank 6-12, so a short list has none to offer and the option
// would show nothing. EXCEPT while Autoplay plays, with or without Humanize: that search must stay
// exactly what it was before this option existed, because a wider list is a shallower search and
// could change the move played, for a feature that only draws. There the suggestion uses the lines
// the search already has.
function human_error_lines() {
    const we_play = config.autoplay && !config.help_mode && !config.manual_mode;
    return (config.human_error && !we_play) ? HUMANIZE_DEEP_MULTIPV : 1;
}

function effective_multipv() {
    const floor = Math.max(multipv_floor(), human_error_lines());
    if (!config.humanize) return Math.max(floor, parseInt(config.multiple_lines) || 1);
    const rates = humanize_rates();
    const t = humanize_thresholds();
    // Every non-top band picks its move from the engine's LINE LIST, so the list must reach as deep
    // as the worst band you've given a share. This used to trigger the wide search only for
    // inaccuracy/mistake/blunder -- but a "third/fourth line" move sits just as far down the list
    // (rank ~8-13), so with a 6-line list those rolls found an empty pool and silently fell back to
    // the TOP move. That's why a 60%-non-top mix still played like a 96%-accuracy engine: the deeper
    // bands never had candidates. Go wide whenever the deepest band with a share reaches past what a
    // short list covers -- which correctly keeps a pure top+near-best mix on the cheap 6-line search.
    let deepest = 0;
    for (const cat of ['second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder'])
        if ((rates[cat] || 0) > 0) deepest = Math.max(deepest, t[cat]);
    // Err Like Your Rating draws mistakes and blunders on every move, so it always needs the wide list
    const wantsDeep = deepest > HUMANIZE_SHALLOW_REACH_CP || humanize_flag('humanize_match', HZ_MATCH_DEFAULT);
    return Math.max(wantsDeep ? HUMANIZE_DEEP_MULTIPV : 6, parseInt(config.multiple_lines) || 1, floor);
}

// Ordered worst-to... no: BEST-to-worst. The roll walks these as cumulative % slices; each non-top
// category is a centipawn BAND whose upper bound is its own threshold and lower bound is the
// previous category's threshold (top = 0). Shared by the roll and the pick so they can't drift.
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

// A Humanize on/off switch read fresh on every pick, like the shares: the settings page writes the
// store directly, so an edit applies to the very next move. Unset = the default.
function humanize_flag(key, dflt) {
    try {
        const v = JSON.parse(MephistoConfig.get(key));
        return (typeof v === 'boolean') ? v : dflt;
    } catch (e) { return dflt; }
}

// Humanize move mix in PERCENT (the seven HUMANIZE_ORDER categories, normalized to sum 100). Tuned
// by the sliders in the options page and read fresh on EVERY pick -- the options page and this popup
// share the extension's storage, so edits apply to the very next move, no reload. fourth/inaccuracy
// default to 0 so adding them didn't change any existing user's behaviour.
function humanize_rates() {
    const r = {
        top: humanize_get('humanize_top', 50),
        second: humanize_get('humanize_second', 40),
        third: humanize_get('humanize_third', 4),
        fourth: humanize_get('humanize_fourth', 0),
        inaccuracy: humanize_get('humanize_inaccuracy', 0),
        mistake: humanize_get('humanize_mistake', 5),
        blunder: humanize_get('humanize_blunder', 1),
    };
    const sum = HUMANIZE_ORDER.reduce((a, k) => a + r[k], 0);
    if (sum > 0) for (const k in r) r[k] = r[k] * 100 / sum;
    return r;
}

// Per-category centipawn thresholds -- each is a band's UPPER bound; the lower bound is the previous
// category's. Defaults trace Lichess's own move-quality boundaries (WinPercent.scala / Advice.scala):
// from an equal position a 110cp loss is a 10% win-chance drop (Inaccuracy), 230cp a 20% drop
// (Mistake), 377cp a 30% drop (Blunder). Clamped strictly ascending so a hand-edited/again-misordered
// store can't invert a band.
function humanize_thresholds() {
    const t = {
        second: humanize_get('humanize_cp_second', 40),
        third: humanize_get('humanize_cp_third', 75),
        fourth: humanize_get('humanize_cp_fourth', 110),
        inaccuracy: humanize_get('humanize_cp_inaccuracy', 230),
        mistake: humanize_get('humanize_cp_mistake', 377),
        blunder: humanize_get('humanize_cp_blunder', 600),
    };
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

// ---- TARGET ACCURACY (humanize_target_acc, 0 = off) ---------------------------------------------
// Aims the game's accuracy at a number by choosing each move for the accuracy it will ITSELF score:
// the win% it gives away against the best line, through the same Lichess formula Live Stats and the
// Game Review grade with. The need for this move is what brings the running mean to the target over
// HORIZON moves; the candidate nearest that need is played (a random one among near-equals).
//
// WHY NOT THE MIX. 3.1.316 re-weighted the band shares instead, and in six real games against
// Lichess level 4 it moved nothing (off 96.5, target 75 -> 93.8). Shares are odds on a centipawn
// band, not on accuracy: most of the shifted weight went to "second line" moves that cost ~0, and a
// 300cp mistake in a +8 position is a 1-point accuracy loss. Scoring the candidates directly removes
// both problems.
//
// THE FLOOR. Accuracy is win% given away, and a lost position has none left to give: once a low
// target had thrown the game, every later move graded ~100 and the result climbed back (target 60
// vs SF 1500: 11 of 12 lost, accuracy 88.6). So while the game is alive (best > -600) no move may
// leave us below FLOOR_CP; in a lost game the floor lifts and only the band cap holds. Screened vs
// SF 1500 / 2200, target 75, 12 games each: floor -100 -> 80.3, -250 -> 77.7 / 83.3, -400 -> 76.7 /
// 85.7 (2 lost), none -> 85.9 (8 lost). -250 is the lowest with no losses against either.
//
// MEASURED (sim, 2026-09-24): our side through these functions, native SF19 for the lines (MultiPV
// 20, depth 12) and the opponent (UCI_LimitStrength), 12 games per cell, graded by the Game Review's
// own accuracyFor. Target -> result vs SF 1500 | vs SF 2200 (sd), 1 loss in 144 games:
//   off 95.0 | 92.8   95 -> 95.4 (0.5) | 95.3 (0.6)   90 -> 90.0 (0.5) | 89.8 (0.4)
//   85 -> 86.3 (1.8) | 86.2 (1.5)   80 -> 83.5 (4.5) | 85.5 (2.7)   75 -> 75.5 (3.2) | 83.7 (4.6)
// 85 and up lands within ~1 point. Below that the floor decides: a target needs win% to give away,
// and only an opponent's mistakes hand it back, so against strong play ~84 is as low as it goes.
//
// The sliders still set the limits: no move past the upper edge of the deepest band with a share
// (humanize_max_loss), no blunder band in a decided game, and recaptures, forced moves and our own
// mates are decided in humanize_pick before any of this. Until MIN_MOVES of ours are graded the
// reading is noise (book moves score 100%), so the mix plays as usual.
const HUMANIZE_TARGET_MIN = 50, HUMANIZE_TARGET_MAX = 99;
const HUMANIZE_TARGET_HORIZON = 10;      // close the gap to target over this many of our moves
const HUMANIZE_TARGET_TOL = 3;           // candidates this close (accuracy points) to the need are equals
const HUMANIZE_TARGET_FLOOR_CP = -250;   // never choose a move that leaves us worse than this
const HUMANIZE_TARGET_MIN_MOVES = 4;

function humanize_target() {
    // 0 is Off; any other value the input takes is clamped into range, as every other number is.
    // 1-49 silently meant Off.
    const t = humanize_get('humanize_target_acc', 0);
    return (Number.isFinite(t) && t > 0) ? Math.max(HUMANIZE_TARGET_MIN, Math.min(HUMANIZE_TARGET_MAX, t)) : 0;
}

// The accuracy THIS move should score so the running mean reaches the target over HORIZON moves:
// after H moves at `a`, (n*acc + H*a) / (n + H) = target.
function humanize_target_need(run, target) {
    return Math.max(0, Math.min(100, target + (target - run.acc) * run.n / HUMANIZE_TARGET_HORIZON));
}

// Pure. cands [{move, cp}] (our view, the best included), bestCp, run {acc, n}, target, maxLoss (cp,
// from the bands you allowed) -> the candidate to play, or null (play the best move). Each
// candidate is scored by the accuracy it would itself be graded -- the win% it gives away, the
// Lichess formula Live Stats and the Game Review use -- and the one nearest the need is played; a
// random one among several equally near, so the same position does not always get the same move.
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

// The worst move the target may choose, in cp lost: the upper edge of the deepest band you gave a
// share, so a band at 0 is never played. A decided game (|best| >= 600) never takes the blunder
// band, the same rule the mix follows.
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

// Pre-rolled humanize outcome for the current move, decided at SEARCH START so the countdown can
// show which move is coming from the very beginning (not just the last instant). The random slice
// roll doesn't need the search -- only whether the chosen line is actually PLAYABLE does, which
// humanize_pick checks later using this same roll (`humanize_roll.r`), so what's shown matches what
// gets played, with a rare late correction (a recapture, or a rolled slice that turns out too weak
// and falls back to the top move). {r: the 0-100 roll, category: the label to show}.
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

// our-perspective centipawns for a line whose score/mate are stored white-relative;
// mates map to huge cp so comparisons Just Work (closer mate = bigger)
function line_cp_ours(line) {
    const sign = (turn === 'w') ? 1 : -1;
    if ('mate' in line) {
        if (line.mate === 0) return -100000 * sign; // side to move IS mated
        return sign * Math.sign(line.mate) * (100000 - 1000 * Math.abs(line.mate));
    }
    return sign * line.score;
}

// Clock Mode and Mirror Time are both "clock-aware": either one reads the scraped clock and
// paces to it. They differ in HOW: Clock Mode budgets from OUR clock (T/30 + 0.6*increment),
// Mirror Time paces to the OPPONENT's spend (x0.9). Mirror falls back to the budget when their
// spend hasn't been measured yet, and both share the same low-time safety rails.
function clock_aware() {
    return config.clock_mode || config.mirror_mode;
}

// MIRROR TIME IS A RATIO NOW, not a hardcoded 90%. Mirroring at 90% still loses the clock race
// whenever the opponent's own spend is the thing running you low -- you are always paying nine
// tenths of a number you did not choose. The setting lets that go either way: below 100 pulls ahead
// on the clock a little every move (what it always did), above 100 deliberately spends more than
// they do, for a longer game where the extra think is worth more than the seconds.
// The catch-up rule below it is NOT optional and applies at every ratio: when you are actually
// behind on the clock the target is cut by 30% regardless, so a ratio over 100 can never dig the
// hole deeper.
const MIRROR_RATIO_DEFAULT = 90;
function mirror_ratio() {
    const n = parseInt(config.mirror_ratio);
    return Number.isFinite(n) ? Math.max(50, Math.min(150, n)) / 100 : MIRROR_RATIO_DEFAULT / 100;
}

// TIME TROUBLE: one switch that changes how the whole move is spent, rather than four sliders you
// would have to move by hand as the clock runs down. Below the threshold the search is capped and
// the simulated human delay collapses to its floor -- in a scramble the thing that loses games is
// the 400ms of cursor travel, not the depth. Independent of Clock Mode and Mirror Time on purpose:
// it answers "am I about to flag", which is true whether or not you asked for clock-aware pacing.
const TIME_TROUBLE_SEARCH_MS = 250;   // a depth-8-ish move on any machine, and it is not the search
                                      // that is costing you here
const TIME_TROUBLE_MOVE_MS = 200;     // the floor a click still needs to look like a hand made it;
                                      // a move time set below it is kept, never raised
function time_trouble_at() {
    const n = parseInt(config.time_trouble_at);
    return Number.isFinite(n) ? Math.max(5, Math.min(120, n)) : 30;
}
function in_time_trouble() {
    if (!config.time_trouble || !last_clocks || last_clocks.mine == null) return false;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    return T <= time_trouble_at();
}

// ---- HOW LONG A PERSON ACTUALLY TAKES ----------------------------------------------------------
// Every think time here is drawn UNIFORMLY: base + random * variance, which is flat between two
// edges and stops dead at both. Real move times are not flat. They pile up just under a short,
// typical value and trail away to the right -- most moves come quickly, a few take several times
// the median, and none takes less than nothing. That shape is a log-normal, and it is the shape a
// histogram of move times is read as human by.
//
// One switch, sampling the same AVERAGE the settings already describe, so the numbers you set still
// mean what they meant. Sigma is the spread in log space, MEASURED: players' move times spread 1.04 in
// blitz (lichess's 0.94, read through a 1-second clock, plus what chess.com's tenth-second clocks show
// that clock loses; see HZ_THINK_SD), 1.09 in rapid and 1.27 in classical. It was 0.5 here, a guess
// that put the slow tenth of moves at 1.6x the average where players put it at 2.4x (blitz) -- half a
// person's spread. 1.04 puts it at 2.3x.
//
// THE MEAN IS THE TARGET, NOT THE MEDIAN. A log-normal's mean sits exp(sigma^2/2) ABOVE its median
// -- 1.133x at sigma 0.5 -- so feeding the setting straight in as the median made every move take
// ~13% longer on average than the slider said, for everyone who switched this on (a 3s think really
// spent 3.4s). The draw is shifted down by that factor, which makes the MEAN the number you set and
// the typical move quicker than it: mean E[x] = target, median = 0.61 * target. The 6x clamp
// below cuts the tail's 4.0% of the mean, which HUMAN_TIME_CLAMPED_MEAN puts back.
//
// The CURSOR TRAVEL is deliberately left alone: a hand does not move across the board log-normally,
// and its floor exists for a different reason (a click that lands too fast stops looking like one).
const HUMAN_TIME_SIGMA = 1.04;
const HUMAN_TIME_MAX_K = 6;    // the tail is long, not infinite -- a person's p99 in blitz is ~6x the average
// E[min(x, 6)] for the mean-1 log-normal at sigma 1.04, closed form: recompute with either constant.
const HUMAN_TIME_CLAMPED_MEAN = 0.960;
// The midpoints of humanize's own uniform bands, so switching this on changes the SHAPE of its
// think times without changing what they average.
const HUMAN_TIME_MEAN = {instant: 75, quick: 500, normal: 1300, long: 4250};

// `mean` is the average the caller wants back, not the median -- see the note above.
function lognormal_ms(mean, sigma = HUMAN_TIME_SIGMA) {
    if (!(mean > 0)) return 0;
    // Box-Muller: two uniforms in, one standard normal out. Math.random() can return exactly 0 and
    // log(0) is -Infinity, so the first draw is nudged off that edge.
    const u = Math.random() || Number.MIN_VALUE, v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    // exp(sigma*(z - sigma/2)) has mean exactly 1: the shift is what keeps the average honest, and
    // dividing by the clamped mean keeps it honest after the clamp.
    const k = sigma === HUMAN_TIME_SIGMA ? HUMAN_TIME_CLAMPED_MEAN : 1;
    return Math.round(Math.min(Math.exp(sigma * (z - sigma / 2)), HUMAN_TIME_MAX_K) * mean / k);
}

// ---- THE COMPLEXITY CLOCK ----------------------------------------------------------------------
// A fixed think time spends the same seconds on a position with one move as on a position with five.
// A person does the opposite: they bang out the obvious move and sit on the hard one. This reads how
// far apart the engine's own top two lines are -- the one complexity measure that is free, because
// the search has already produced it -- and stretches or shrinks the THINK by that.
//
// Multiplicative and opt-in, so it composes with everything rather than replacing anything: with
// Humanize on it scales humanize's think, with it off it scales the configured one, and the clock
// caps still sit above it, so it can never spend time the clock does not have. It never stretches a
// reflex: a recapture is instant because it is a recapture, not because the position is easy.
const COMPLEXITY_STEPS = [    // gap between the best two lines (cp) -> multiplier on the think
    {under: 15, k: 1.6},      // a real choice: two moves the engine itself cannot separate
    {under: 40, k: 1.3},
    {under: 100, k: 1.0},     // ordinary: the settings as configured
    {under: 250, k: 0.8},
];
const COMPLEXITY_OBVIOUS_K = 0.6;   // one move ahead by more than two and a half pawns: just play it

function complexity_k() {
    if (!config.complexity_clock) return 1;
    const cps = (last_eval.lines || []).filter(l => l && l.move)
        .map(l => line_cp_ours(l)).filter(cp => Number.isFinite(cp))
        .sort((a, b) => b - a);
    if (cps.length < 2) return 1;                  // one line is no measure of anything
    if (Math.abs(cps[0]) >= 90000) return 1;       // a mate is not a hard position, it is a found one
    const gap = cps[0] - cps[1];
    for (const step of COMPLEXITY_STEPS) if (gap < step.under) return step.k;
    return COMPLEXITY_OBVIOUS_K;
}

// per-move time budget in ms from the scraped clock, or null when no clock-aware mode is on
// (or the clock is unreadable). ~T/30 + 60% of the increment, never more than T/8.
function clock_budget_ms() {
    if (!clock_aware()) return null;
    return clock_move_budget_ms();
}

// The same arithmetic WITHOUT the Clock Mode gate. Split out so a second feature can read the clock
// without switching Clock Mode on -- turning that toggle on has always meant "pace the SEARCH to the
// clock", and quietly making it mean something else as well would change what it does for everyone
// already using it.
function clock_move_budget_ms() {
    if (!last_clocks || last_clocks.mine == null) return null;
    const elapsed = (Date.now() - last_clocks.at) / 1000; // the scrape is a moment old
    const T = Math.max(1, last_clocks.mine - elapsed);
    const I = last_clocks.increment || 0;
    return Math.max(120, Math.min((T / 30 + 0.6 * I) * 1000, T * 1000 / 8));
}

// --- Clock-paced move timing (always on since the settings simplification) ----------------------
// Clock Mode paces the SEARCH. Nothing ever paced the SIMULATED HUMAN DELAY -- the think pause and
// the cursor travel -- so in a 10-second scramble the extension still spent a fixed 400ms moving the
// mouse, which is exactly when you cannot afford it.
//
// This scales those, and only those. It was the Pace to Clock switch (`clock_pace`, off by default);
// it is always on now, because it can only help: with clock to spare (or no readable clock) your
// settings are used EXACTLY as configured, it never makes any part of a move slower, only shorter,
// and never below a floor where the click stops looking like a hand moved it.
const CLOCK_PACE_SHARE = 0.35;    // of the per-move budget, spent on looking human
const CLOCK_PACE_FLOOR_MS = 150;  // a move still has to travel and land

function clock_pace_timing(t) {
    // Time trouble collapses the human-looking part to its floor before anything else gets a say:
    // the think pause and the cursor travel are what a scramble actually costs, and the pacing below
    // only helps in proportion.
    if (in_time_trouble()) {
        // A floor caps, it never raises: a Simulated Move Time already inside it (0-200 ms is allowed)
        // is kept as set, or the scramble made every move slower exactly when the clock was lowest.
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
        // the move itself keeps the floor; the pause before it is what gives way first. The floor
        // caps, it never raises: a Move Time already under it stays as set, or a long think made a
        // 100 ms cursor travel slower exactly when the clock was short (as in time trouble above).
        move_time: Math.min(t.move_time, Math.max(CLOCK_PACE_FLOOR_MS, Math.round(t.move_time * k))),
        move_variance: Math.round(t.move_variance * k),
    };
}

// time reserved (ms) to actually click the move + engine stop/flush overhead, so the SEARCH never
// eats the whole budget and leave nothing to play it in
const MOVE_MARGIN = 150;
let search_start = 0; // when the current autoplay search was issued (for the residual think below)

// THE OPENING IS REELED OFF, NOT THOUGHT ABOUT. Move 1 has the whole clock in hand, so a budget of
// T/30 said "spend 2 s" in 1+0 and 10 s in 5+0 on a move everybody knows, and Humanize called the
// start position tense (level, top lines close) and sat its 'long' think on top: over 5 s on move 1
// of a bullet game (issue 1). A scrape with no move list always says "move 1", so the move number
// only counts when the game is known to have started from the start array.
const OPENING_MOVES = 8;       // fullmoves; the reel-off Humanize already used for its 'quick' kind
const OPENING_PACE_MS = 750;   // top of the 'quick' band (250-750 ms)
function in_opening(fen) {
    let fullmove = 999;
    try { fullmove = parseInt(fen.split(' ')[5]) || 999; } catch (e) { /* variant fen */ }
    if (fullmove >= OPENING_MOVES) return false;
    // ...and only for a game that STARTED from the start array: the first moves of a "From Position"
    // endgame are not an opening.
    const start = premove_tracker.moves ? (premove_tracker.startFen || '') : fen;
    return String(start).split(' ')[0] === INITIAL_PLACEMENT;
}

// MOVE 1 IS PLAYED, NOT THOUGHT ABOUT (issue 1: "a 0.1 second move, or at least a sub second move").
// Nobody thinks about their first move and no first move in the engine's list loses, yet with the
// opening pace above it still searched the configured time and took the 'quick' think: 1.16 s on
// average as Black in 1+0 (4 live games, Humanize + Clock Mode + Mirror Time). With Humanize or a
// clock mode on, our first move now searches FIRST_MOVE_SEARCH_MS, plays the engine's move with the
// reflex think, and Humanize does not deviate on it (a person's first move is their repertoire, not
// a roll). The cursor travel (Move Time) is left as you set it, as on every other move.
const FIRST_MOVE_SEARCH_MS = 100;
const FIRST_MOVE_PACE_MS = FIRST_MOVE_SEARCH_MS + MOVE_MARGIN;
function first_move(fen) {
    let fullmove = 0;
    try { fullmove = parseInt(fen.split(' ')[5]) || 0; } catch (e) { /* variant fen */ }
    return fullmove === 1 && in_opening(fen);
}

// The intended TOTAL time (ms) for the current move from the clock-aware modes, computed WITHOUT
// the search results (Mirror = opponent's spend x0.9, Clock = the T/30 budget). Used to SIZE the
// search in on_new_pos so the engine thinks the whole time instead of finding a shallow move fast
// and then idling. null when no clock-aware mode is active or the clock is unreadable. This is an
// estimate that omits humanize's kind-based caps (which need the results) -- humanize_pick stays
// the authoritative think, and on_engine_best_move only waits out whatever the search didn't cover.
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

// Pre-search estimate (ms) of humanize's think for THIS move, for humanize WITHOUT a clock-aware
// mode (which would otherwise size the search itself). Humanize's real "long think" keys off the
// position's criticality, only known after the search -- so here we estimate it from the signals
// available BEFORE it: game phase and how balanced the game is (|last eval|). A tense, level game
// gets a deep search; an opening or a decided game gets a quick one. It's just a search size --
// humanize_pick still decides the actual think from the results, and any shortfall is waited out.
function humanize_presearch_ms(fen) {
    if (!config.humanize || clock_aware() || !config.autoplay
        || config.help_mode || config.puzzle_mode || in_time_trouble()) return null;
    if (first_move(fen)) return FIRST_MOVE_PACE_MS;                 // move 1: played, not thought about
    if (in_opening(fen)) return hz_clock_rail(500);                 // opening: reel it off
    const evalCp = (last_our_eval != null) ? Math.abs(last_our_eval) : 0;
    if (evalCp > 600) return hz_clock_rail(500);                   // game decided: moves matter less
    if (evalCp < 150) return hz_clock_rail(2500);                  // balanced & tense: think
    return hz_clock_rail(1200);                                    // ordinary middlegame
}

// THE CLOCK BOUNDS HUMANIZE WITH NO PACING MODE ON. Clock Mode, Mirror Time and Time Trouble are all
// opt-in, and without them neither the search nor the think looked at the clock: a level position
// searched 2.5 s and a 'long' think ran 2-6.5 s (about 26 s with Human Move Times) whatever was left,
// which lost bullet games on time. The rails are Clock Mode's own (under 20 s
// a quarter second, under 8 s nothing); above them one move takes at most a share of what is left.
const HZ_CLOCK_SHARE_MAX = 1 / 15;   // chosen, not measured: 4 s of a minute, 1.3 s of 20 s
// A RAIL THAT BINDS IS A SPIKE. Every one of these is a hard Math.min, so every think the cap
// catches came out as the SAME millisecond value, and the cap catches a lot of perfectly ordinary
// moves. Measured on test/think-oracle.mjs, 20,000 draws a cell:
//
//   blitz at 15% of the clock       66.0% landed on exactly 1800 ms
//   rapid at 15% of the clock       56.0% landed on exactly 6000 ms
//   classical at 15% of the clock   47.9% landed on exactly 18000 ms
//   bullet at 15% of the clock      97.2% landed on exactly 250 ms
//
// A move-time histogram with two thirds of its mass on one value is not a person, whatever the
// rest of the distribution does. The jitter only ever takes time OFF the cap, never adds it: the
// rails exist so a scramble does not lose on time, and a jitter that could
// round upward would put that back. A think already under the cap is not touched at all, so this
// shortens nothing that was not about to be clamped anyway.
const HZ_RAIL_JITTER = 0.25;
function hz_rail_cap(ms, cap) {
    if (ms <= cap) return ms;
    return Math.round(cap * (1 - HZ_RAIL_JITTER * Math.random()));
}
function hz_clock_rail(ms) {
    if (!last_clocks || last_clocks.mine == null) return ms;
    const T = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    if (T < 8) return 0;
    if (T < 20) return hz_rail_cap(ms, 250);
    return hz_rail_cap(ms, T * 1000 * HZ_CLOCK_SHARE_MAX);
}

// {move, think}: which move to actually play, and how long to sit on it first
// ---- PLAYSTYLE: a character, not a strength -----------------------------------------------------
// The lineup covered "strong" and "human-like" and nothing in between, and every engine here plays
// the same way: the top line, every time. This picks between the lines the search ALREADY produced,
// by how forcing each move is -- checks, captures and promotions on one end, quiet moves on the
// other -- and only ever inside a small tolerance, so the character never costs a real move.
//
// It is deliberately not an evaluation: the engine has already said what these moves are worth, and
// second-guessing that is how a style becomes a weakness. All this decides is WHICH of two moves
// the engine considers equal gets played.
const PLAYSTYLE_MARGIN = 35;   // centipawns a style may spend; a hair under the noise between two
                               // near-equal lines at panel depths, so nothing measurable is given up
// A HUMAN NET PRICES ITS MOVES IN PROBABILITY, NOT CENTIPAWNS. Maia and Elite Leela report the same
// position eval on every line -- the score is the position's, the ranking is the policy's -- so a
// centipawn tolerance admits EVERY candidate there and the style would quietly override the net's
// own human ranking, which is the one thing those engines are for. On those lines the tolerance is
// the move's share of the top move's probability instead. Two thirds is a judgment, not a
// measurement: enough to choose between moves a person might really play, not enough to reach the
// tail of the distribution.
const PLAYSTYLE_PROB_RATIO = 0.66;
// WHAT "ALREADY WINNING" MEANS to the Disrespect style: the position has to be worth +6 BEFORE the
// move, and the move it picks has to still be worth +2 AFTER it. The second number is belt and
// braces -- the 35cp tolerance already keeps every candidate within a third of a pawn of the best,
// so a +6 position cannot produce a +2 candidate -- but it is the rule the style is supposed to obey
// and it costs nothing to say so, rather than leaving it as something the tolerance happens to imply.
const PLAYSTYLE_WINNING_CP = 600, PLAYSTYLE_WINNING_AFTER_CP = 200;
const PLAYSTYLE_STYLES = ['balanced', 'attacking', 'quiet', 'greedy', 'space',
                          'sacrifice', 'safe', 'drawish', 'disrespect', 'ultra', 'fighter'];
const PLAYSTYLE_PIECE_VAL = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};

// EVERY STYLE IS ONE NUMBER, read off the move and the position it lands in, and the picker simply
// takes the highest inside the tolerance. Nothing here is an evaluation -- the engine has already
// said what these moves are worth, and all a style decides is which of the ones it called equal
// gets played. Returns null when chess.js will not replay the move, which is no opinion at all.
//
//   attacking  forcing: a check is worth more than a capture, a capture more than a quiet move
//   quiet      the same number, negated -- the calm move among equals
//   greedy     the material it takes, so a hanging rook beats a hanging pawn (checks are not the point)
//   space      how far it goes toward the opponent, pawns counted double -- the move that gains ground
//   sacrifice  the material it OFFERS: what the piece is worth if the opponent may take it, less what
//              it just took. Sound by construction -- the engine already called this line equal, so a
//              sacrifice it likes is one that works, not a blunder wearing a bow.
//   safe       the same number negated: nothing left where it can be taken
//   drawish    the line closest to 0.00 among the ones inside the tolerance. (Its opposite is not a
//              style: taking the sharpest line IS Balanced.)
//   disrespect the rude one, and the only style that reads the CLOCK of the game as well as the move:
//              a second queen when one is already on the board, a sacrifice made while the engine
//              says you are already winning, an opening move on the rim (a knight to the edge, a
//              rook's pawn, a king walk), and the king strolling toward theirs once it is safe.
//              It is rude, not bad: the tolerance still holds, so every one of these is a move the
//              engine called equal to the best, and "winning" means +6 before the move and +2
//              after it. Nothing here throws the game away, which is the point -- a troll who
//              resigns is not funny.
//   ultra      Attacking taken to its end: a check counts double what it does there, a capture
//              double, and on top of that the move earns for landing NEXT TO THE ENEMY KING and for
//              any material it offers on the way in. Same tolerance as everything else, so it is a
//              player who throws pieces at the king only when the engine says that still holds.
function style_score(fen, uci, style, cp, bestCp) {
    try {
        const c = new Chess(config.variant || 'chess', fen);
        const white = c.turn() === 'w';
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv) return null;                       // not legal here: no opinion
        const forcing = (c.isCheck() ? 2 : 0) + (mv.captured ? 1 : 0) + (mv.promotion ? 1 : 0);
        const them = white ? 'b' : 'w';
        // what we are offering: the piece's value if the opponent can take it where it now
        // stands, less whatever it just captured. A defended piece is still offered -- the
        // opponent gets to decide -- which is what makes this a style and not an evaluation.
        const offered = () => c.isAttacked(mv.to, them)
            ? (PLAYSTYLE_PIECE_VAL[mv.piece] || 0) - (PLAYSTYLE_PIECE_VAL[mv.captured] || 0) : 0;
        // king-moves from where the move lands to their king; null with no king of theirs on the board
        const their_king_dist = () => {
            let king = null;
            for (const row of c.board()) {
                for (const sq of row) if (sq && sq.type === 'k' && sq.color === them) king = sq.square;
            }
            return king ? Math.max(Math.abs(king.charCodeAt(0) - mv.to.charCodeAt(0)),
                                   Math.abs(Number(king[1]) - Number(mv.to[1]))) : null;
        };
        if (style === 'sacrifice' || style === 'safe') {
            const exposed = offered();
            return style === 'sacrifice' ? exposed : -exposed;
        }
        // The engine's own number for this line, so "closest to equality" is its opinion, not ours.
        if (style === 'drawish') return Number.isFinite(cp) ? -Math.abs(cp) : 0;
        if (style === 'attacking') return forcing;
        if (style === 'quiet') return -forcing;
        if (style === 'greedy') {
            return (PLAYSTYLE_PIECE_VAL[mv.captured] || 0)
                + (mv.promotion ? PLAYSTYLE_PIECE_VAL[mv.promotion] || 0 : 0);
        }
        if (style === 'disrespect') {
            const us = white ? 'w' : 'b';
            let score = 0;
            // A SECOND QUEEN when one is already there. (The promotion itself is not the joke --
            // having two of them is.)
            if (mv.promotion === 'q') {
                let queens = 0;
                for (const row of c.board()) {
                    for (const sq of row) if (sq && sq.type === 'q' && sq.color === us) queens++;
                }
                if (queens > 1) score += 5;
            }
            const winning = Number.isFinite(bestCp) && bestCp >= PLAYSTYLE_WINNING_CP
                && Number.isFinite(cp) && cp >= PLAYSTYLE_WINNING_AFTER_CP;
            // giving material away while ALREADY winning: the engine still has to call it equal
            if (winning) score += Math.max(0, offered());
            const fullmove = Number(fen.split(' ')[5]) || 99;
            const file = mv.to[0], rim = (file === 'a' || file === 'h');
            // an opening played on the rim: a knight to the edge, a rook's pawn, or a king walk
            if (fullmove <= 10 && ((mv.piece === 'n' && rim) || (mv.piece === 'p' && rim) || mv.piece === 'k')) {
                score += 2;
            }
            // ...and once it is safely won, the king goes for a stroll toward theirs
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

// WHERE A STYLE CAN ACTUALLY CHOOSE. Offering a control that cannot do anything is worse than not
// offering it: the engine has to report more than one scored line, and the moves have to be ones
// chess.js can replay. A cloud or remote engine answers with a single line; four-player chess runs
// its own path entirely; a Fairy variant is a position the scorer will not replay, so it would have
// no opinion. In all three the row is hidden and the pickers (playstyle_pick, Fighter's
// contempt_pick, the two-line floor in style_needs_lines) stand down, so the control and the
// behaviour cannot disagree. Multi Lines is no condition: a chosen style raises the search to two
// lines itself (style_needs_lines).
function playstyle_applies() {
    if (CLOUD_ENGINES.includes(config.engine) || config.engine === 'remote') return false;
    if (FOURPC_ENGINES.includes(config.engine)) return false;
    return config.variant === 'chess' || config.variant === 'fischerandom';
}

// The row follows the same answer, live: the variant can change without a reload.
function update_playstyle_row() {
    const row = PANEL_ROOT.getElementById('qs_playstyle_row');
    if (row) row.style.display = playstyle_applies() ? '' : 'none';
}

// The style's pick among the search's own lines, or `best` when the style has nothing to say.
function playstyle_pick(best) {
    const style = config.playstyle;
    // Fighter has no preference between equal moves: its whole effect is contempt_pick's
    if (!style || style === 'balanced' || style === 'fighter') return best;
    if (!playstyle_applies()) return best;   // the row is hidden here too -- see playstyle_applies
    const fen = last_eval.fen;
    const lines = (last_eval.lines || []).filter(l => l && l.move);
    if (lines.length < 2) return best;
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = line_cp_ours(bestLine);
    if (!Number.isFinite(bestCp) || Math.abs(bestCp) >= 90000) return best;  // never toy with a mate
    // Each style's number already points the right way, so the pick is always the highest.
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

// ---- FIGHTER: contempt for a game you have to WIN -----------------------------------------------
// The engine is perfectly happy with a draw. When you are not -- the last round of a tournament, a
// match you are behind in -- the repetition it offers at 0.00 is half a point gone. The Fighter
// playstyle spends up to CONTEMPT_CP centipawns to avoid a move that ENDS THE GAME as a draw, on the
// spot or down its own level line. When the top move is not one of those it returns the engine's
// move untouched, so in an ordinary game Fighter changes nothing at all.
//
// "Ends the game" is a fact here, not an estimate: the candidate is replayed on a board carrying the
// game's own history, so a threefold, a fifty-move, a stalemate and insufficient material are all
// chess.js's own verdict rather than a guess from the score. A repetition the engine merely SEES
// further down is caught too, but only down a line it scores level and only CONTEMPT_PV_PLIES deep
// (drawing_moves below): past that the PV is a prediction about the opponent.
// Fixed, not a setting (owner call): the old Play For The Win dial defaulted to 30, a third of a
// pawn, enough to take a real game over a repetition and not enough to spoil the position for it.
const CONTEMPT_CP = 30;

// The game's own board, replayed from its start so chess.js has counted the repetitions -- which is
// the only way a threefold is knowable at all. null when the replay cannot be trusted (no move list,
// a variant chess.js will not play, a mis-scrape), and a null board simply means no move is called a
// draw: contempt then returns the engine's own pick, which is the right way to be unsure.
function game_board() {
    try {
        const start = last_pos.startFen || last_eval.fen;
        if (!start || !last_eval.fen) return null;
        const board = new Chess(config.variant, start);
        for (const uci of String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean)) {
            if (!board.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]})) return null;
        }
        // It has to be THIS position, not merely a legal one: placement, side, castling and ep.
        const key = (f) => String(f).split(' ').slice(0, 4).join(' ');
        return key(board.fen()) === key(last_eval.fen) ? board : null;
    } catch (e) {
        return null;
    }
}

// A DRAW IS RARELY ONE MOVE AWAY. Checking only the move itself saw stalemates and the third
// repetition, and missed the commonest draw an engine actually steers into: a level line whose own
// PV repeats two or three moves later. Those came back scored 0.00 with contempt watching and
// nothing to object to, because the repetition had not happened yet.
//
// So a line is followed as far as the engine published it, but ONLY while the engine calls the
// position dead level -- a line it scores +3 is not a draw it is choosing, and following that one
// would let a won position hand its move to contempt. A line with no PV, or one the engine scores
// away from zero, gets exactly the one-ply check it always got.
const CONTEMPT_PV_PLIES = 8;     // half a dozen moves ahead: past that it is the opponent's choice
const CONTEMPT_LEVEL_CP = 15;    // "the engine is calling this a draw", in its own units

// Which of these lines ends the game in a draw, as a Set of their first UCI. Empty whenever the
// board could not be replayed, so an unknown position never loses a move to contempt.
function drawing_moves(lines) {
    const out = new Set();
    const board = game_board();
    if (!board) return out;
    for (const line of (lines || [])) {
        const uci = line && line.move;
        if (!uci) continue;
        const pv = String(line.pv || '').trim().split(/\s+/).filter(Boolean);
        // the PV has to actually start with this move, or it is describing something else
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

// The move to play instead of `best` when `best` draws -- on the spot, or down its own level line --
// and something inside the margin does not. `best` back unchanged unless Fighter is the style, when the top move is not a draw, or when every
// candidate within the tolerance draws as well -- in which case the draw is the position, not a
// choice anyone is making.
function contempt_pick(best) {
    // playstyle_applies: Fighter's row is hidden in a chess.js variant, and it still swapped moves
    // there, so the control and the behaviour disagreed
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
// The mix and the target decide HOW OFTEN to leave the engine's move; nothing looked at WHAT the
// alternative did to the board. A 320cp loss fits the mistake band whether it is a quiet slip or the
// queen left en prise, so the uniform pick played 15.Qd2, a queen for a rook (3.1.319 audit), and in
// a +15 position Target Accuracy kept choosing the biggest giveaway because win% is saturated there.
// These rules sit on top of both modes, ON by default (humanize_guards), and can only REMOVE a
// deviation, never add one -- with one exception the owner asked for, the long mate below.
// Everything in this block is pure (Chess and the variant are passed in) so the suite runs it as is.
const HZ_PIECE = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};
const HZ_HANG_MIN = 3;          // a minor piece: hanging one is the error a person rarely makes
                                // twice, a pawn is the error they make all the time (Stage C: hung
                                // 1-2 is 20% of all errors, hung 3+ is 10%)
// NATURAL HANGS. A person's blunder is usually a hung piece, so a guard that refuses every hang
// also refuses most human blunders (Err Like Your Rating measured 1.9% blunders against the
// players' 4.6%, 3.4% with the guards off). What issue 1 objected to is the UNNATURAL hang, the
// queen dropped for nothing in a quiet position. When Maia-3 at the Play-like rating gives the move
// at least this probability, players of that rating really do play it there, and the guard lets it
// through. Without a Maia read (no Maia option on) the guard stays as strict as before. Measured
// with sim-human.mjs, Err Like Your Rating at 1500, 72 games each, blunders per move: 1.9% strict,
// 1.9% at 0.05, 2.5% at 0.02, 2.5% at 0.01. Of the guard's vetoes Maia gives half under 0.1%; at
// 0.01 hung pawns grow to 62% of the blunders against the players' 22%, at 0.02 to 52%.
const HZ_NATURAL_HANG = 0.02;
const HZ_WIN_CP = 300;          // +3.00, win% ~75: from here on a mistake gives a won game back
const HZ_WIN_KEEP = 0.6;        // a deviation keeps at least 60% of a winning eval (and +3.00)
const HZ_PUNISH_CP = 200;       // the opponent's last move handed us 2+ pawns
const HZ_PUNISH_BLATANT_CP = 500;
// How much of the usual deviation rate survives right after the opponent erred. NOT FROM THE DATA,
// on purpose: Stage C (lichess 2025-10, 1600 blitz) shows people find a best-ish reply LESS often
// after an opponent's big error (70% -> 55% at a 20%+ win swing), because those positions are sharp.
// The issue asked for a bot that punishes, so this guard is deliberately stricter than a human.
const HZ_PUNISH_KEEP = 0.2, HZ_PUNISH_BLATANT_KEEP = 0.05;
const HZ_LONG_MATE = 7;         // mate in 7+: the "7+" bucket of the Stage C mate table
// Given a roll that would have left the engine's move anyway, how often a long mate is traded for
// a line that still wins. Stage C: people keep a forced mate of 7+ on only 56-72% of moves, but stay
// above 80% win on 97%; the owner asked for "sometimes", so a fraction of the non-top share.
const HZ_LONG_MATE_SKIP = 0.2;
const HZ_LONG_MATE_KEEP_CP = 1000;   // the replacement still wins by ten pawns, or is still mate

// What the side to move nets by starting the exchange on `sq`, cheapest attacker first, stopping
// whenever going on would cost them: a static exchange evaluation. `c` is left as it was found.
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

// Does `cand` hang a minor piece or more that the engine's own move does not? Measured against the
// best move so a position where something is already lost (or a real sacrifice the engine plays)
// does not veto every alternative. Unknown either way is not a veto.
function hz_hangs(Chess, variant, fen, cand, bestExposure) {
    const x = hz_exposure(Chess, variant, fen, cand);
    if (!x) return false;
    return hz_loss(x) - hz_loss(bestExposure) >= HZ_HANG_MIN;
}

// The lowest eval a deviation may leave while winning, or -Infinity when we are not winning.
function hz_win_floor(bestCp) {
    return bestCp >= HZ_WIN_CP ? Math.max(HZ_WIN_CP, HZ_WIN_KEEP * bestCp) : -Infinity;
}

// How much of the deviation rate survives this move: 1 normally, less right after the opponent
// handed us material that the engine's move takes. swing = our eval now minus after our last move.
function hz_punish_keep(swing, bestTakes) {
    if (!bestTakes || !(swing >= HZ_PUNISH_CP)) return 1;
    return swing >= HZ_PUNISH_BLATANT_CP ? HZ_PUNISH_BLATANT_KEEP : HZ_PUNISH_KEEP;
}

// Mate in N for an our-view score from line_cp_ours, or null when it is not our mate.
function hz_mate_in(cp) {
    return cp >= 90000 ? Math.round((100000 - cp) / 1000) : null;
}

// SIMPLIFY WHEN WINNING. Ahead by +3 to +10, people take the trade: where the engine's own move is
// an even exchange of a knight or more, players at 1400-1599 played a trade 75% of the time and the
// match pick only 57% -- its errors there are the quiet moves that keep the pieces on. Measured with
// tools/humanize-study/simplify_study.py: 1,722 players' positions (lichess blitz October 2025, strict
// accounts) against 1,750 from sim-human.mjs at 1500; a trade was on the board in 20.6% / 16.6% of
// them, and the engine's best was a trade in 47% of those for both. So in that spot the engine's
// move is held on HZ_SIMPLIFY_HOLD of the moves: 43% deviations x 0.6 is the players' 25%. A held
// error is owed like any other the position could not offer, so the game's error rate stays put.
const HZ_SIMPLIFY_HI = 1000;     // +10.00: past it the study did not look, and the game is decided
const HZ_SIMPLIFY_HOLD = 0.4;    // 0 turns it off

// Does `uci` trade pieces off: a capture of a knight or more that does not lose material on the
// exchange (static exchange 0 or better) and that the opponent can take back. Unknown is false.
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

// Hold the engine's move for the simplify rule? r is a uniform roll in [0,1); trades() is only asked
// inside the winning window, since it walks the exchange.
function hz_simplify_hold(bestCp, trades, r) {
    return bestCp >= HZ_WIN_CP && bestCp <= HZ_SIMPLIFY_HI && r < HZ_SIMPLIFY_HOLD && trades();
}

// THE OPENING IS A REPERTOIRE, NOT A ROLL. Before move 8 the engine's other lines are full of moves
// that cost a few centipawns and that nobody plays (3.Qc2, 3.h4, 3.a4, 3...Rb8), and an error roll
// picked from them like from any list. Measured (sim, 1500, 60 games, our moves 3-7): 32.1% of the
// opening moves Humanize played were moves Maia-1500 gives under 1%, where 1500 players play such a
// move 3.4% of the time (Maia's own mass, same positions). A deviation there now has to be a move
// players of the Play-like rating actually play: Maia at least HZ_OPENING_MAIA_MIN (1.0% under 1%,
// still deviating 67% of the time; players 76%). Without a Maia read (the Maia options switched off, or
// the net has not answered yet) there is no way to tell a main line
// from a4, and the engine's move is played instead (5.3% under 1%, the engine's own move being that
// rare). A skipped error is owed like any other (hz_match_settle) and comes back after the opening.
const HZ_OPENING_MAIA_MIN = 0.05;
function hz_opening_ok(opening, probs, uci) {
    return !opening || (!!probs && (probs.get(uci) || 0) >= HZ_OPENING_MAIA_MIN);
}

// MAIA-GUIDED CHOICE (redesign Stage B, 3.1.322). probs = Maia-3's move probabilities at the
// Play-like rating for this position, a Map uci -> p over every legal move.
// B1, Human-Like Mistakes: a deviation is drawn in proportion to how often a player of that rating
// plays it (alpha 1, the population's own rate), and a move Maia gives under 1% is never chosen
// however well its cp fits -- the 300cp error becomes the attractive capture that loses to an
// intermezzo, not a random rank-14 line.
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
// ERRORS BY TIME CONTROL, CLOCK AND PHASE, from the Stage C study (lichess 2025-10, 2.1M graded
// moves of 39,027 games with every closed or TOS-marked account dropped, reweighted to the
// unanalysed mix; tools/humanize-study/tables.py). Opt-in (humanize_tc_scale): the user's shares
// stay the rate of an average BLITZ game at the Play-like rating, and these scale the inaccuracy,
// mistake and blunder shares move by move around it; the top move absorbs the difference.
// Fitted multiplicatively per class over rating x TC, TC x clock, TC x phase and TC x win% margins
// (the win% factor de-confounds the others and is not shipped -- the guards own winning positions).
// Hold-out (2025-09) chi2/dof 2.5-7 against 22-120 for the logistic fit it replaces.
// What the data says, which is not the heuristic it replaces: at the SAME rating, rapid and
// classical err about as often per move as blitz (0.8-1.1x); bullet 1.0-1.9x and ultrabullet
// 1.3-2.7x, rising with rating (blunder rows reach 2.3x for bullet and 4.0x for ultrabullet at 2600).
// The CLOCK is the big lever: under 5% of the base, 1.3-1.5x the
// inaccuracies and 1.9-2.6x the blunders; at a full clock (the first moves) 0.2-0.8x. Phase:
// the middlegame 1.1-1.25x, the opening 0.7-0.95x.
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
const HZ_TC_MULT_MAX = 3;    // the level table reaches 4.0x (2600 ultrabullet blunders); the product is capped at 3x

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

// The multiplier on one class's share for this move. null inputs (no clock read) count as the
// blitz average for that dimension, i.e. no change from it.
function hz_tc_mult(cls, tc, clockFrac, phase, elo) {
    const t = HZ_TC_TABLES[cls];
    if (!t || !HZ_TCS.includes(tc)) return 1;
    const lv = (t.level[hz_band(elo)] || t.level[1400])[HZ_TCS.indexOf(tc)];
    const ck = Number.isFinite(clockFrac) ? t.clock[tc][hz_clock_bin(clockFrac)] : 1;
    const ph = {o: 0, m: 1, e: 2}[phase];
    const pf = ph === undefined ? 1 : t.phase[tc][ph];
    return Math.min(HZ_TC_MULT_MAX, lv * ck * pf);
}

// The mix with its error shares scaled for this move; the top share takes up the difference and
// the result is renormalised to 100, like humanize_rates. Shares for the near-best lines stay.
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
// ON BY DEFAULT since 3.1.323: the players' measured spread is what Humanize should play unless asked
// otherwise. It replaces the move-mix shares, so whoever had tuned them keeps them: config-store.js
// sets their humanize_match off once. Target Accuracy, when set, still comes first.
const HZ_MATCH_DEFAULT = true;
// HUMAN-LIKE MISTAKES ON BY DEFAULT since 3.1.325. The rate of errors matched the players but the
// errors themselves did not: 25.1% of the moves Humanize played were moves Maia-1500 gives under 1%
// (...Kh7, ...Kf8, ...Rg8: a pointless king or rook move that loses a bit), where 1500 players play
// such a move 3.0% of the time. Drawn by Maia's probability it is 1.2%, with the error classes where
// they were (sim, 1500, 40 games, 10.7 / 4.6 / 1.9%). The price is the 88 MB net, fetched the first
// time Humanize plays, and one Maia read per move of ours; until it answers, the plain pick decides.
const HZ_MAIA_DEFAULT = true;
// ERR LIKE YOUR RATING. Instead of the sliders, each move's quality is drawn from what players of
// the Play-like rating actually played, graded the way the Game Review grades: by the win% the move
// gives away, in the lichess bands. The sliders' centipawn bands do not line up with that grading --
// at level material a 230-377cp "mistake" gives away 20-34% and the Game Review calls it a blunder.
// Stage C, lichess blitz October 2025, closed and banned accounts removed, non-forced moves, per
// 200-point band (the band's own players, 37-61k moves each): the share of moves giving away under
// 2, 2-5, 5-10 (inaccuracy), 10-20 (mistake) and 20 or more (blunder) win%.
const HZ_HUMAN_DROP = {
    400: [0.5444, 0.1636, 0.1142, 0.0796, 0.0981], 600: [0.5708, 0.1584, 0.1101, 0.0779, 0.0827],
    800: [0.5939, 0.1566, 0.1077, 0.0721, 0.0696], 1000: [0.6026, 0.1609, 0.1065, 0.0719, 0.0581],
    1200: [0.6171, 0.1631, 0.1012, 0.0669, 0.0516], 1400: [0.6274, 0.1623, 0.1002, 0.0638, 0.0463],
    1600: [0.6344, 0.1602, 0.0976, 0.0634, 0.0444], 1800: [0.6662, 0.1524, 0.0896, 0.0558, 0.0360],
    2000: [0.6801, 0.1482, 0.0880, 0.0508, 0.0329], 2200: [0.7023, 0.1438, 0.0801, 0.0457, 0.0281],
    2400: [0.7214, 0.1388, 0.0751, 0.0407, 0.0239], 2600: [0.7359, 0.1335, 0.0723, 0.0376, 0.0207],
    2800: [0.7634, 0.1271, 0.0599, 0.0321, 0.0175],
};
const HZ_DROP_EDGES = [2, 5, 10, 20];   // win% lost: the Game Review's good / inaccuracy / mistake / blunder edges
const HZ_MATCH_LABEL = ['second line', 'third line', 'inaccuracy', 'mistake', 'blunder'];

// Pure. The five shares (summing to 1) for a rating, interpolated between band centres (a band is
// 200 points wide, so 1400 means 1400-1599 and sits at 1500). mult scales the error classes the
// way the clock tables are fitted: inaccuracy on P(>=5), mistake on P(>=10), blunder on P(>=20).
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

// WHAT KIND OF ERROR. Inside one class the pick was uniform, and a list's cheapest way to lose 5-20%
// is often a pawn left en prise: at 1500 our blunders were 42% hung pawns against the players' 26%,
// quiet errors 40% against 45%, and the inaccuracies 28% hung pawns against 14% (sim_types.py
// --envelope). Players' errors by kind, Stage C (lichess blitz October 2025, strict accounts), inside
// the guards' envelope (no mate, at most 600cp, not from +3) and without the hung minor pieces the
// hang guard refuses: per band, per class (inaccuracy, mistake, blunder), the shares of
// [hung pawns, missed free material, quiet] (tools/humanize-study/type_table.py). Quiet takes the
// study's 'tactic' label too: a motif in the reply, which the pick cannot see.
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

// A classifier for the moves of one position, labelled like the study (extract.py error_type):
// 'hung' when the opponent can then win a pawn or more off one square net of what the move took,
// 'mfree' when the move passes up free material that was there to take, else 'quiet'. A move
// chess.js cannot read counts as quiet. Pure (Chess and the variant are passed in), cached per move.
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

// HIDDEN ERRORS. A person's error is often one that still looks fine a move or two deep -- the
// punishment needs a real search to find -- while the engine's list hands Humanize mostly errors any
// short look sees. Measured with tools/humanize-study/hidden_study.py, the share of errors whose win%
// loss against the best move is under 2 at depth 2 (lichess blitz October 2025, strict accounts,
// inside the guards' envelope): players 23-39% of inaccuracies, 12-27% of mistakes and 4-21% of
// blunders from 800 to 2400, rising with rating (1400: 28.3 / 15.7 / 9.9%); Humanize at 1500
// 17.8 / 5.1 / 0.0%. The list carries a hidden error less often than people make one, so inside the
// drawn kind a hidden error is simply preferred whenever there is one: 18.3 / 8.8 / 4.7% at 1500,
// still under the players' share at every rating but the lowest. A draw that refused to play a visible
// error when no hidden one was there only lost errors (mistakes 5.4 -> 4.2%, hidden share unmoved).
const HZ_SHALLOW_DEPTH = 2;

// Pure. Whether a move still looked fine at the shallow depth: its win% there within the Game Review's
// "good" edge of that depth's best. shallow = Map(uci -> our-view cp) from the depth-HZ_SHALLOW_DEPTH
// frame; null when there is none (a remote engine that sends only its last frame), and a move the
// shallow list did not carry looked worse than all of it.
function hz_hidden_of(shallow, uci) {
    if (!shallow || shallow.size < 2) return null;
    const best = Math.max(...shallow.values());
    const v = shallow.get(uci);
    if (v === undefined) return false;
    return win_percent(best) - win_percent(v) < HZ_DROP_EDGES[0];
}

// STRICT: the kind is drawn from the players' whole mix, and a pool without a move of that kind
// plays none -- the class counts as empty, a milder move is played and the error is owed. Without it
// a list whose only error is a hung pawn always played the hung pawn.
const HZ_TYPE_STRICT = true;

// Pure. One of pool ({move}) for error class row [hung, mfree, quiet]: the kind is drawn by the
// players' shares (strict: over all three kinds, null when the pool has none of the drawn kind;
// otherwise among the kinds this pool has), then a move of that kind uniformly.
function hz_type_pick(pool, row, typeOf, rnd = Math.random, strict = HZ_TYPE_STRICT, hiddenOf = null) {
    const groups = {hung: [], mfree: [], quiet: []};
    for (const x of pool) (groups[typeOf(x.move)] || groups.quiet).push(x);
    if (strict) {
        let x = rnd() * (row[0] + row[1] + row[2]), k = 'quiet';
        for (let i = 0; i < 3; i++) if ((x -= row[i]) < 0) { k = HZ_TYPES[i]; break; }
        let g = groups[k];
        // ...then a hidden one when the kind has one (HIDDEN ERRORS above)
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

// Pure. Roll a class from the shares (r in [0,1)) and pick a candidate in it. cands = [{move, drop}]
// the guards already allowed, best move included (drop 0). With Maia probabilities the pick is
// Maia-weighted and a class whose moves Maia gives under 1% counts as empty. Without them, an error
// class is picked by kind when typeOf and the rating's type mix are given (hz_type_pick). An empty
// class falls to the next milder one -- a list without a move that bad cannot play one -- and class 0
// falls back to the best move. -> {cand: the move to play or null for the best, rolled, played}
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

// THE ERRORS A POSITION COULD NOT OFFER ARE OWED. A roll for a mistake in a position whose list has
// no mistake in it (or only ones the guards refuse) plays something milder, so the game comes out
// cleaner than the rating. The shortfall per error class (expected minus played, this game) is
// carried and paid back where a move of that class exists: half of it is added to the class's
// share each move, capped at HZ_DEBT_MAX times the class's own share. Measured without it at 1500:
// 7.7 / 2.8 / 0.9% inaccuracies / mistakes / blunders against the players' 10.0 / 6.4 / 4.6.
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
    // NO CAP ON ONE MOVE'S TOTAL EXTRA, ON PURPOSE. A book or tablebase move owes its rolled error,
    // so after 8 book moves every class sits at its 4x cap and the first moves
    // out of book are near-certain errors (audit 3.1.330 PLAYB-1; debt sim, every class on offer:
    // 100/73/54% errors on moves 9-11 at 1500). v3.1.331 capped the extra at double the rating's error
    // rate; in real play errors are scarce, the debt sits high and that cap bound on every owed move.
    // sim-human 1500, 72 games, inaccuracies / mistakes / blunders: capped 7.30 / 2.36 / 0.56%,
    // uncapped 10.38 / 4.47 / 1.09%, extra at most half the good moves 7.96 / 3.24 / 0.99%; players
    // 10.0 / 6.4 / 4.6. Owner call 2026-11-04: calibration beats the post-book burst, so no cap.
    const k = Math.max(0, good - add) / good;
    s[0] *= k; s[1] *= k;
    return s;
}

// Pure. The debt after a move: each error class owes its share and is paid by playing that class.
// Only the classes that could not be played are carried; a game without debt starts at null.
function hz_match_settle(debt, shares, played) {
    const d = debt ? debt.slice() : [0, 0, 0, 0, 0];
    for (let c = 2; c < 5; c++) d[c] = Math.max(-1, d[c] + shares[c] - (played === c ? 1 : 0));
    return d;
}
// ==== END HUMANIZE MATCH ====

// ==== HUMAN ERROR ====
// SUGGEST A HUMAN ERROR (human_error, opt-in): for a guide user, one move a player of the Play-like
// rating could realistically play here that gives something away, labelled as an error and drawn in
// its own colour. DISPLAY ONLY, by construction: nothing in this block or its callers is read by
// Autoplay, Premove, the safety net or humanize_pick, and a test pins that.
//
// THE CHOICE, among the engine's non-best lines:
//   keep those that give away at least the inaccuracy edge (5% win, the Game Review's own) and do not
//   lose to a mate (that is a lost game, not the ordinary slip this is meant to show); drop a move
//   that hangs a minor piece or more unless Maia gives it HZ_NATURAL_HANG, the same rule the
//   Humanize guards apply for the same reason.
//   (a) With Maia's probabilities for this position: only moves Maia gives at least HZ_MAIA_MIN, one
//       drawn in proportion to its probability, so the error is the one people at that rating make.
//       Nothing reaches the floor: nothing is shown ("sometimes").
//   (b) Without them: a "hidden" error first (still looks fine at a shallow search depth, so a natural
//       miss and not a blunder anyone sees; used when the build has the shallow read), then by kind:
//       quiet, then missed free material, then a hung pawn last, since a pawn left en prise is the
//       cheapest way for a 20-line list to lose 5% and players' errors are mostly quiet ones
//       (HZ_TYPE_MIX); then the smallest loss.
// It is picked once per position (the caller keeps it), and the Maia draw is seeded from the
// position, so a repaint can never swap the suggestion.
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

// Pure. cands = [{move, drop, cp}]: every engine line but the best, drop = win% given away against
// the best line, cp = our-view eval (mate-losing lines are <= -90000). opts: probs (Map uci -> p),
// typeOf / hiddenOf / hangsOf (uci -> kind / bool / bool), rnd. -> the chosen cand plus
// {cls, source: 'maia' | 'engine'}, or null when no line is a plausible error.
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
// THINK LIKE PEOPLE AT THIS TIME CONTROL. How long a person sits on a move, as a share of the game's
// estimated length (base + 40 x increment, lichess's own yardstick: per move it is steady within a
// time control, 1.9-2.1% in blitz with or without increment, where a share of the base alone runs
// 1.9% without and 3.0% with). Stage C, lichess October 2025, strict sample, non-forced moves, the
// MEAN per move in percent, by game phase and by the clock-left bins of the clock tables
// (HZ_CLOCK_EDGES: under 5, 10, 20, 35, 50, 75, 100% left, then a full clock). People slow down in
// the middlegame and speed up hard as the clock runs out: at 1-5% left a blitz move takes a quarter
// of what it takes at half the clock. Cells under 300 moves (the opening on a low clock) take the
// all-phase value. Ultrabullet uses bullet's: lichess's 1-second clock cannot read it, and chess.com's
// tenths (15-second games, October 2026, 180 games, 10,589 moves) agree with bullet's shares within
// 10-30% a cell (full clock, middlegame 2.64% against 2.62%), under a 250 ms rail that binds every
// ultrabullet think above it anyway (hz_clock_rail: the whole game sits under 20 s). Ten-second games
// spend 25-35% more of theirs, the hand's fixed cost weighing more, so the class has no single table.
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
// The spread: log-sd of the positive spends, same data, read through lichess's 1-second clock, which
// narrows it: every move under a second reads 0 and drops out, and the rest are rounded to whole
// seconds. Chess.com's clocks carry tenths (tools/humanize-study/chesscom_think.py, October 2026,
// 1,091 players, 1.35M bullet and 2.27M blitz moves), and the same games read both ways give the
// size of that effect: bullet 0.585 at whole seconds against 0.801 at tenths with premoves (the
// 0.1 s spike) left out, blitz 0.891 against 0.994. Added to lichess's own whole-second values (0.67
// bullet, 0.94 blitz) that is 0.89 and 1.04. Bullet's 0.9, a guess between the 1-second reading and
// blitz, is confirmed; blitz was 0.94. Rapid and classical spends run tens of seconds, where a
// 1-second clock loses little, and chess.com was not crawled for them.
// A person's p90 is about 2.4x their mean move in blitz; the old Human Move Times spread (0.5) gave 1.6x.
// Ultrabullet's own, measured the same way at tenths: 0.59 in 15-second games, 0.64 in 10-second
// ones (97,000 moves), where it borrowed bullet's 0.9. Nearly half its moves are premoves (48%).
const HZ_THINK_SD = {ultrabullet: 0.6, bullet: 0.9, blitz: 1.04, rapid: 1.09, classical: 1.27};
// Humanize's own read of the position moves the think inside that spread, not on top of it: an
// obvious move shorter, a tense one longer. 1.8 is how much longer people sat on the moves they got
// wrong (blitz median, errors against the rest), standing in for "a hard position"; the residual
// spread is cut so the total stays the measured one. Over a game the kinds come out quick 8.6%,
// normal 66.3%, long 25.2% (sim-human.mjs at 1500, 3,196 moves), a mean factor of 1.163, which is
// divided back out so the game's average move stays the measured one.
const HZ_THINK_KIND = {quick: 0.55, normal: 1.0, long: 1.8};
const HZ_THINK_KIND_MEAN = 1.163;
// The cap on one draw, as a multiple of its own (kind-scaled) mean, so a long think can still pass 6x
// the table's. Measured against chess.com's tenths (October 2026, a spend against its cell's mean):
// past 6x 0.39% of bullet moves and 0.88% of blitz, past 8x 0.13% and 0.34%; this draw, middlegame
// at 60% of the clock, 200,000 per class: 0.38% / 0.69% and 0.14% / 0.32%. The tail is the players'.
// Uncapped it would run 0.51% / 1.01% past 6x. The clock caps sit above this anyway.
const HZ_THINK_MAX_K = 6;

// THE MOVES PEOPLE GET WRONG ARE THE ONES THEY SAT ON. Each move's spend against the table mean for
// its time control, phase and clock (1 = an average move), by the win% the move gave away in the
// Game Review classes: under 2, 2-5, inaccuracy, mistake, blunder. Same data. In blitz a good move
// takes 0.90x and a blunder 1.41x, and the blunder rate climbs from 2.5% on moves made in under a
// quarter of the average to 8.6% on 4x+: people err where they struggle, not at random. Humanize has
// picked its move before it thinks, so the think follows the class of the move it is about to play.
// The class factor's own log spread (about 0.02 of blitz's 0.88 variance) is left inside the total.
const HZ_THINK_CLASS = {bullet: [1.00, 1.14, 1.24, 1.30, 1.37], blitz: [0.90, 1.14, 1.28, 1.39, 1.41],
                        rapid: [0.88, 1.14, 1.28, 1.37, 1.33], classical: [0.89, 1.15, 1.26, 1.30, 1.19]};

// RHYTHM. A person's thinks run in streaks, a fast stretch, then a slow one: the lag-1 correlation
// of one player's log spend (table-normalised, consecutive non-forced moves) is 0.20 bullet, 0.17
// blitz, 0.23 rapid, 0.33 classical. The residual draw carries that much of the last move's.
// Chess.com's tenths (October 2026) read 0.197 / 0.178 at whole seconds, lichess's own figures, and
// 0.222 / 0.223 at tenths with premoves out, so the 1-second clock damps it a little. Left as it is:
// over a whole game (no table normalising, as test/think-oracle.mjs's walking clock reads it) players
// run 0.23 bullet / 0.25 blitz, and this draw already walks at 0.26 / 0.26. Ultrabullet borrows
// bullet's 0.20; chess.com measures 0.17 in 15-second games and 0.21 in 10-second ones.
const HZ_THINK_RHO = {bullet: 0.20, blitz: 0.17, rapid: 0.23, classical: 0.33};

// Pure. The next residual z: rho of the previous one plus fresh noise, still standard normal.
function hz_think_z(prev, tc, rnd = Math.random) {
    const u = rnd() || Number.MIN_VALUE, v = rnd();
    const e = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    const rho = prev == null ? 0 : (HZ_THINK_RHO[tc === 'ultrabullet' ? 'bullet' : tc] || 0);
    return rho * prev + Math.sqrt(1 - rho * rho) * e;
}

// Pure. The think for one move in ms, or null when the time control is not one the table has.
// est = base + 40 x increment in seconds; frac = clock left / base; kind from humanize_pick
// ('normal' for the opening reel-off, which the phase table already makes quick); cls = the drop
// class of the move about to be played (hz_drop_class), null to leave the think uncoupled; z = the
// residual draw (hz_think_z), null for a fresh one.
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

// THE CLOCK LEFT CAPS ONE THINK. Each move's spend against the clock left before it, same data: with
// under 5% of the clock a blitz move takes a median 17% of what is left, p90 50%, p99 67%; at 5-20%
// the p99 is 43-50% (rapid alike). People do burn their clock, but nothing tied the draw to it, and
// a live 3+0 game drew 2.9 s with 3.6 s left. Half of the clock left is the players' p99 above 5% of
// the clock and their p90 below it.
//
// A BACKSTOP THAT DOES NOT BIND TODAY. Every path after it in humanize_pick cuts harder at every clock:
// hz_clock_rail with no pacing mode (nothing under 8 s, 250 ms under 20 s, a fifteenth above), Clock
// Mode at most 2.5 x a budget of at most T/8, Mirror Time at T/8. So the played think never sees this
// cap, and the study's tail above a fifteenth of the clock is cut on purpose by the PLAY-1 rail. The
// 2.9 s above is the draw, which the log line still prints; the rail played nothing there. It stays so
// the think remains tied to the clock if a rail is ever loosened (audit 3.1.337 POPUP4-2).
const HZ_THINK_LEFT_MAX = 0.5;

// Pure. The think in ms, capped by the seconds left on our clock (null left: no cap).
function hz_think_cap(ms, left) {
    return Number.isFinite(left) ? Math.min(ms, Math.max(0, left) * 1000 * HZ_THINK_LEFT_MAX) : ms;
}
// ==== END HUMANIZE THINK ====

// The time-control inputs for this move: the class from the page's own time control when it gave
// one (else the longest clock this game has shown, which is the base on move one), how much of it
// is left, and the Divider phase. null without a readable clock -- then nothing is scaled.
function humanize_tc_inputs(fen) {
    if (!last_clocks || last_clocks.mine == null) return null;
    const base = last_clocks.base > 0 ? last_clocks.base : game_max_clock_s;
    if (!(base > 0)) return null;
    const mine = last_clocks.mine - (Date.now() - last_clocks.at) / 1000;
    // The study's top bin is an UNTOUCHED clock (the first moves): a reading a breath under the
    // base because it ticked while the panel looked is still that clock.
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

// The mix for THIS move: the sliders as set, or with Scale Errors to the Clock on, their error
// shares scaled for the time control, the clock left and the phase (HUMANIZE TIME CONTROL above).
// The rating that picks the table row is the Play-like rating.
function humanize_rates_now(fen, log = false) {
    const rates = humanize_rates();
    if (!humanize_flag('humanize_tc_scale', false)) return rates;
    const x = humanize_tc_inputs(fen);
    if (!x) return rates;
    const elo = config.maia3_elo;
    const mult = Object.fromEntries(['inaccuracy', 'mistake', 'blunder']
        .map(cls => [cls, hz_tc_mult(cls, x.tc, x.frac, x.phase, elo)]));
    // one line per move when it is on: the only way to see what the tables did to a given move
    if (log) console.log(`Humanize clock scale: ${x.tc}, ${Math.round(x.frac * 100)}% clock, phase ${x.phase}:`
        + ` inaccuracy x${mult.inaccuracy.toFixed(2)}, mistake x${mult.mistake.toFixed(2)}, blunder x${mult.blunder.toFixed(2)}`);
    return hz_scale_rates(rates, mult);
}

// ONE TURN ADVANCES HUMANIZE ONCE. humanize_pick moves the punish guard's eval, Err Like Your Rating's
// debt and the think rhythm on as it picks, and one turn can be searched several
// times (a resume re-push after a hidden tab or a refused click, a setting that re-analyses, the
// silent-engine revive). The second pass measured the punish swing against its own eval (about 0, so
// a hung piece went unpunished) and settled the debt twice. A pick of the
// same turn now starts from the state the first one found; the turn is the position plus the ply
// count, as Auto Resign keys it, so a repetition later is a new turn.
let hz_turn = null;   // {key, before}: the turn humanize_pick last ran for and the state it found
function hz_turn_begin() {
    const key = `${last_eval.fen}|${String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length}`;
    if (hz_turn?.key === key) ({last_our_eval, hz_match_state, hz_think_rhythm} = hz_turn.before);
    else hz_turn = {key, before: {last_our_eval, hz_match_state, hz_think_rhythm}};
}

// THE PUNISH SWING IS MEASURED FROM THE MOVE WE PLAYED. last_our_eval was the best line's eval even when
// Humanize, the book or a style played another move, so after our own 150 cp mistake an opponent who
// hung a knight read as +150, under the punish guard's 200, and every deviation over 120 cp made the
// next move a 'long' think. A move outside the listed lines keeps the best's.
function hz_note_played(move) {
    const l = (last_eval.lines || []).find(x => x && x.move === move && x.pv);
    if (l) last_our_eval = line_cp_ours(l);
}

// overridden: a book or tablebase move will be played whatever this picks (on_engine_best_move). The
// roll still runs, so Err Like Your Rating books its error as owed, not as paid, and no deviation
// or error label comes back for a move that is not the one played.
function humanize_pick(best, overridden = false) {
    const fen = last_eval.fen;
    const lines = (last_eval.lines || []).filter(l => l && l.move && l.pv);
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = bestLine ? line_cp_ours(bestLine) : 0;

    let category = 'top engine'; // which slice of the move mix the pick came from (for the countdown)
    // reflex moves first: a human ALWAYS bangs out the recapture / the only legal move --
    // instantly, and without ever "choosing" an alternative
    const lastOpp = last_eval.lastMove; // opponent's move that produced this position (lan)
    // True recapture only: the opponent's move must have been a CAPTURE (which zeroes the FEN
    // halfmove clock) AND we take back on that same square. Instantly snapping off a piece that
    // merely moved in to attack (e.g. a knight hitting our queen) is NOT a reflex for a human --
    // treating it as one made the instant replies look illegitimate. (A pawn push also zeroes the
    // clock, but taking a just-pushed pawn on its square is still a fair reflex; those are rare.)
    let halfmove = 1;
    try { halfmove = parseInt(fen.split(' ')[4]); } catch (e) { /* variant fen: leave >0, no false reflex */ }
    const recapture = lastOpp && halfmove === 0 && best.slice(2, 4) === lastOpp.slice(2, 4);
    let forced = false;
    try {
        const chess = new Chess(config.variant, fen);
        forced = chess.moves().length === 1;
    } catch (e) { /* variant fen chess.js can't parse -- classification just loses two signals */ }

    // ---- WHAT to play: mostly the best move; sometimes a close second; rarely a real mistake.
    // (only Humanize deviates -- with Clock Mode alone this function only shapes the timing)
    // What the opponent's last move did to our eval, read BEFORE last_our_eval moves on below: the
    // punish guard needs it, and so does the think time.
    const swing = (last_our_eval != null) ? bestCp - last_our_eval : 0;
    let move = best;
    const firstMove = !(recapture || forced) && first_move(fen);
    if (config.humanize && !recapture && !forced && !firstMove && lines.length >= 2 && bestLine) {
        const playable = (m) => premove_reply_playable(fen, m); // moves OUR piece + legal here
        const loss = (l) => bestCp - line_cp_ours(l);
        let rates = humanize_rates_now(fen, true); // the mix, scaled to the clock when that is on
        // Maia's read of this position at the Play-like rating, asked at search start; null when it
        // has not answered yet (first-use download, a slow pass) -- then the plain mix decides.
        const probs = hz_maia_probs(fen);
        const opening = in_opening(fen);
        const alts = lines.filter(l => l !== bestLine && line_cp_ours(l) > -90000   // never move INTO mate
                                       && hz_opening_ok(opening, probs, l.move));  // nor off the repertoire
        const maiaWhich = !!probs && humanize_flag('humanize_maia', HZ_MAIA_DEFAULT);
        const guards = humanize_flag('humanize_guards', true);
        // THE GUARDS (see HUMANIZE GUARDS above). Lazy: the exchange walk only runs for the moves a
        // roll actually wants to play.
        let bestX;
        const bestExposure = () => (bestX !== undefined) ? bestX : (bestX = hz_exposure(Chess, config.variant, fen, best));
        const hangs = (l) => !hz_natural_hang(probs, l.move) && hz_hangs(Chess, config.variant, fen, l.move, bestExposure());
        const winning = guards && bestCp >= HZ_WIN_CP && bestCp < 90000;
        const winFloor = guards ? hz_win_floor(bestCp) : -Infinity;
        const safe = (l) => !guards || (line_cp_ours(l) >= winFloor && !hangs(l));
        // the engine's move takes material the opponent just gave away: usually take it, and a
        // deviation must still take something (a smaller gain, not a pass)
        const punishKeep = () => {
            const bx = guards && swing >= HZ_PUNISH_CP ? bestExposure() : null;
            return guards ? hz_punish_keep(swing, !!bx && bx.gain > 0 && bx.gain > bx.risk) : 1;
        };
        const takes = (l) => { const x = hz_exposure(Chess, config.variant, fen, l.move); return !!x && x.gain > x.risk; };
        const mate = hz_mate_in(bestCp);
        const simplifyHold = guards && hz_simplify_hold(bestCp, () => hz_simplifies(Chess, config.variant, fen, best), Math.random());
        if (simplifyHold) console.log(`Humanize: winning, and ${best} trades pieces off: kept`);
        // reuse the roll made at search start (so the countdown's shown move matches what's played)
        const r = (humanize_roll != null) ? humanize_roll.r : Math.random() * 100;
        // A policy net as the main engine already plays at a rating and prints one score for every
        // line, so steering it by accuracy humanizes twice and picks uniformly over its list (the
        // redesign's 1.3 finding). The target stands down there; the rating sets the strength.
        const run = (humanize_target() && !ONE_PASS_ENGINES.includes(config.engine)) ? humanize_game_run() : null;
        let cand = null;
        if (mate !== null) {
            // Our own mate. Short ones are always played. A LONG one is sometimes traded for a line
            // that still wins clearly -- the owner's call on the issue's "rarely miss a mate in 24" --
            // and only when the roll would have left the engine's move anyway, so a 100% top mix
            // never does it. Never for a line that hangs material.
            if (guards && mate >= HZ_LONG_MATE && category_for_roll(r, rates) !== 'top'
                && Math.random() < HZ_LONG_MATE_SKIP) {
                const pool = alts.filter(l => line_cp_ours(l) >= HZ_LONG_MATE_KEEP_CP && !hangs(l));
                cand = pool[Math.floor(Math.random() * pool.length)] || null;
                if (cand) category = 'still winning';
            }
        } else if (run) {
            // TARGET ACCURACY: the move whose own accuracy lands the game on target, from every line
            // inside the bands you allowed (humanize_target_pick). The roll is not used. The guards
            // win over the target (owner's call): a target that throws a won game is the exact
            // unnatural pattern the issue reports, so the target is best effort around them.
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
                // would the target have played something the guards took away? Arithmetic only.
                const free = humanize_target_pick(all, bestCp, run, humanize_target(),
                                                  humanize_max_loss(rates, decided));
                if (free && free.move !== best && !safe(free.line)) category = 'guard held';
            }
        } else if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT) && is_one_pass() && !maiaWhich) {
            // A POLICY NET WITH NO MAIA PROBABILITIES HAS NOTHING TO DRAW FROM. It prints one score
            // for every line, so every move is drop 0 in class 0, and without probabilities to weigh
            // them the pick below is uniform over up to 20 legal moves, the same finding that stands
            // the target down above. That happens with Human-Like Mistakes off, during the first
            // download, or when the net answers before the Maia read lands. Its own move is the
            // humanized one here: the net already plays at a rating.
            console.log(`Humanize match: ${config.engine} has no move probabilities here, played ${best}`);
        } else if (humanize_flag('humanize_match', HZ_MATCH_DEFAULT)) {
            // ERR LIKE YOUR RATING (HUMANIZE MATCH above): this move's quality is drawn from the
            // Play-like rating's own spread, scaled to the time control, clock and phase when a
            // clock is read. The guards still decide what is
            // allowed, and nothing past the blunder threshold is played, as in the mix.
            const elo = config.maia3_elo;
            const x = humanize_tc_inputs(fen);
            const m = (cls) => (x ? hz_tc_mult(cls, x.tc, x.frac, x.phase, elo) : 1);
            const base = hz_match_shares(elo, {inaccuracy: m('inaccuracy'), mistake: m('mistake'), blunder: m('blunder')});
            const fullmove = parseInt(String(fen).split(' ')[5]) || 0;
            if (!hz_match_state || !(fullmove >= hz_match_state.fullmove)) hz_match_state = {debt: null, fullmove};   // a new game
            const shares = hz_match_with_debt(base, hz_match_state.debt);
            const keep = punishKeep();
            const wpBest = win_percent(bestCp);
            const dropOf = (l) => Math.max(0, wpBest - win_percent(line_cp_ours(l)));   // win% given up
            const cap = humanize_thresholds().blunder;
            // While winning no mistake or blunder, as the mix bars them: the 60% floor in safe() alone
            // still let a drop of about 11% win through, a Game Review mistake.
            const tooBig = (l) => winning && hz_drop_class(dropOf(l)) >= 3;
            const allowed = alts.filter(l => loss(l) <= cap && safe(l) && !tooBig(l) && (keep === 1 || takes(l)));
            const cands = [bestLine, ...allowed].map(l => ({move: l.move, drop: dropOf(l), line: l}));
            const typeOf = hz_type_classifier(Chess, config.variant, fen);
            const shallow = last_eval.shallow;
            const res = (!simplifyHold && Math.random() < keep) ? hz_match_pick(cands, shares, r / 100, Math.random, maiaWhich ? probs : null,
                                                               typeOf, hz_type_mix(elo), (u) => hz_hidden_of(shallow, u))
                                               : {cand: null, rolled: 0, played: 0};
            // a book or tablebase move wins this move: the rolled error is not played, so it stays owed
            if (overridden) { res.cand = null; res.played = 0; }
            hz_match_state = {debt: hz_match_settle(hz_match_state.debt, base, res.played), fullmove};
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
            // Each non-top category is a (lo, hi] centipawn band whose edges the user sets in the options
            // page (the Threshold cp column of the move-mix table); pick a random alternative whose loss falls in the rolled
            // band. A move worse than the top of the blunder band is never played -- that's a hanging
            // queen, not a human error -- so an out-of-band roll falls back to the best move.
            const bands = humanize_band_bounds();
            const cat = category_for_roll(r, rates);
            const keep = punishKeep();
            // blunders never in an already-decided game (we're the ones winning/losing big), and
            // while winning neither mistakes nor blunders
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

    // ---- HOW LONG to think: classify the position, then sample a duration.
    const second = lines.find(l => l !== bestLine);
    const gap = second ? bestCp - line_cp_ours(second) : Infinity;
    last_our_eval = bestCp;   // until on_engine_best_move knows the move played (hz_note_played)

    let kind;
    const reelOff = !(recapture || forced) && in_opening(fen);
    if (recapture || forced || firstMove) kind = 'instant';
    else if (reelOff) kind = 'quick';                      // opening reel-off -- BEFORE 'long':
                                                                   // the start position is level with close
                                                                   // choices, i.e. "tense" by the next line
    else if (gap < 35 && Math.abs(bestCp) < 150) kind = 'long';   // tense: close choices, level game
    else if (swing < -120) kind = 'long';                          // something went wrong -- "sit up"
    else if (gap > 250) kind = 'quick';                            // obvious move
    else kind = 'normal';

    const r = Math.random();
    let think = {instant: r * 150, quick: 250 + r * 500,
                 normal: 600 + r * 1400, long: 2000 + r * 4500}[kind];
    // The complexity clock, when it is on: humanize already sits longer on a TENSE position (the
    // 'long' kind), and this scales what it sits by how far apart the top lines actually are. Never
    // on a reflex -- an instant move is instant because it is forced, not because it is easy.
    // Human Move Times: the same average, drawn from the shape real move times have.
    if (config.human_times) think = lognormal_ms(HUMAN_TIME_MEAN[kind]);
    // Think Like People at This Time Control: with a clock read, the measured spend for this time
    // control, phase and clock left (HUMANIZE THINK), less the cursor travel that follows it --
    // a person's clock time includes moving the piece.
    if (kind !== 'instant' && humanize_flag('humanize_think_tc', false)) {
        const x = humanize_tc_inputs(fen);
        const played = lines.find(l => l.move === move);
        const cls = played ? hz_drop_class(Math.max(0, win_percent(bestCp) - win_percent(line_cp_ours(played)))) : 0;
        const fullmove = parseInt(String(fen).split(' ')[5]) || 0;
        const prev = hz_think_rhythm && fullmove > hz_think_rhythm.fullmove ? hz_think_rhythm.z : null;   // a new game starts fresh
        const z = x ? hz_think_z(prev, x.tc) : null;
        if (x) hz_think_rhythm = {z, fullmove};
        const h = x ? hz_think_cap(hz_think_ms(x.tc, x.phase, x.frac, x.est, reelOff ? 'normal' : kind, Math.random, cls, z), x.left) : null;
        if (h != null) {
            let travel = 0;
            try { const tm = fresh_timing(); travel = (Number(tm.move_time) || 0) + (Number(tm.move_variance) || 0) / 2; } catch (e) { /* no timing */ }
            think = Math.max(0, h - travel);
            console.log(`Humanize think: ${x.tc}, phase ${x.phase}, ${Math.round(x.frac * 100)}% clock, ${reelOff ? 'opening' : kind}, ${['good', '2-5%', 'inaccuracy', 'mistake', 'blunder'][cls]} move: ${Math.round(h)} ms`);
        }
    }
    if (kind !== 'instant') think *= complexity_k();


    // ---- clock pacing (only when a clock-aware toggle is on and a clock was read).
    // Mirror Time (its own toggle): spend what the opponent spent on their last move times Mirror Ratio (default 90%),
    // so our clock tracks theirs while slowly pulling ahead (plus 30% extra haste whenever we're
    // actually behind on time). Falls back to Clock Mode's T/30 + 0.6*increment budget when their
    // spend hasn't been measured (first move, unreadable clock) -- and Clock Mode alone uses that
    // budget always. Reflex moves stay instant regardless, and both paths share the safety rails.
    // `source` = who decided the timing (priority: reflex > mirror > clock > humanize), for the
    // "Playing in ..." countdown under the score.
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
            // Mirror Time with no opponent spend yet falls back to this budget; it is still Mirror
            // Time's move, not Clock Mode's
            if (kind !== 'instant') source = config.mirror_mode ? 'Mirror Time' : 'Clock Mode';
        }
        if (T < 20) think = hz_rail_cap(think, 250);   // the same spike as hz_clock_rail's; see it
        if (T < 8) think = 0;
    } else {
        think = hz_clock_rail(think);   // no pacing mode on: the clock still bounds the think (PLAY-1)
    }
    // TIME TROUBLE outranks every pacing mode, as it does in clock_pace_timing. This think is sent as
    // the move's own override, which the page uses FIRST -- so without this line Humanize kept its
    // full think in a scramble whenever Clock Mode and Mirror Time were off (measured: up to 6.5 s at
    // 10 s left, ~17 s with Human Move Times).
    if (in_time_trouble()) think = 0;
    return {move, think: Math.round(think), source, category: config.humanize ? category : null};
}

// "Playing in X.Xs (Mirror Time)" countdown under the score -- shown whenever a pacing mode
// (mirror/clock/humanize) decided a think delay for the move that is about to be played
let eta_timer = null, eta_target = 0, eta_source = '', eta_category = null;

// The "Playing in X.Xs" countdown is TARGET-anchored so it can span the whole move: it's started
// when the SEARCH begins (on_new_pos) with the full intended time -- so it counts the entire pace
// down while the engine thinks, not just the ~150ms tail left after the search fills the time --
// and updated when the move is picked (on_engine_best_move) to add which humanize slice is coming.
function set_move_countdown(target, source, category = null) {
    // THE MOVE LANDS AFTER THE CURSOR HAS TRAVELLED, and the countdown stopped at the click being
    // SENT: "Playing now" showed 0.4-1.1 s before the piece moved (median 0.55 s), which is the
    // simulated move time it left out. Add what that will cost on average.
    let travel = 0;
    try { const t = fresh_timing(); travel = (Number(t.move_time) || 0) + (Number(t.move_variance) || 0) / 2; } catch (e) { /* no timing: count to the click */ }
    eta_target = target + travel; eta_source = source; eta_category = category;
    clearInterval(eta_timer);
    const tick = () => {
        const el = PANEL_ROOT.getElementById('next-move');
        if (!el) { clearInterval(eta_timer); return; }
        const left = eta_target - Date.now();
        const suffix = eta_category ? ` · ${eta_category}` : ''; // humanize: which move it plays next
        if (left <= 50) {
            el.textContent = i18n('panel.eta.now', 'Playing now ({source}){suffix}', {source: eta_source, suffix});
            clearInterval(eta_timer);
            return;
        }
        el.textContent = i18n('panel.eta.in', 'Playing in {secs}s ({source}){suffix}',
        {secs: (left / 1000).toFixed(1), source: eta_source, suffix});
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

// Estimated TOTAL time (ms) this move will take + who's pacing it -- known before the search from
// the clock (Mirror/Clock) or the humanize criticality estimate. null when nothing changes the
// base time (plain autoplay), so no countdown is shown then.
function estimated_move_total_ms(fen) {
    const pace = paced_move_target_ms(fen);
    if (pace != null) {
        if (pace.ms <= 0) return null; // low clock -> effectively instant, nothing to count down
        return {ms: pace.ms, source: config.mirror_mode ? 'Mirror Time' : 'Clock Mode'};
    }
    const hz = humanize_presearch_ms(fen);
    if (hz != null) return {ms: hz, source: 'Humanize'};
    return null;
}

// The square the last move captured on, or null if it took nothing. Replays the move list on a
// chess.js board because that is the only place the answer exists -- the list is just squares.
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

// ---- WHAT THE MOVE IS, not just how many have been played -----------------------------------
// Pacing used to be one distribution for every move, which is the tell: a human is not evenly slow.
// They are instant on a recapture, slower with the queen than with the king, slower again when they
// can see a mate, and they stop deliberating at all when the flag is near. These are multipliers on
// the THINK part -- the pause before the move -- because that is the part a watcher can see.
//
// All of it is a pure function of the position, the move and the clock, which is what lets it be
// executed in the tests against real positions rather than argued about.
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
// Clock pressure. Nobody spends twelve seconds on move forty with thirty left on the clock.
const CLOCK_STEPS = [
    {under: 10, k: 0.15},
    {under: 30, k: 0.35},
    {under: 60, k: 0.60},
    {under: 120, k: 0.85},
];

// `info` is {fen, uci, mate, legalCount, lastCapture}. Anything missing simply does not apply, so a
// caller that knows nothing still gets the user's own settings back unchanged.
function situational_k(info) {
    if (!info || !info.uci) return 1;
    let k = 1;
    const to = info.uci.slice(2, 4);
    // A RECAPTURE: they captured on a square, and this move captures back on that same square.
    if (info.lastCapture && info.lastCapture === to) return SITUATION.recapture;
    if (info.legalCount === 1) return SITUATION.forced;
    if (info.mate != null && Math.abs(info.mate) > 0) k *= SITUATION.mateSeen;
    const piece = (info.piece || '').toLowerCase();
    if (piece === 'q') k *= SITUATION.queen;
    else if (piece === 'r') k *= SITUATION.rook;
    else if (piece === 'n' || piece === 'b') k *= SITUATION.minor;
    else if (piece === 'p') k *= SITUATION.pawn;
    else if (piece === 'k') k *= SITUATION.king;
    return k;
}

function clock_k(secondsLeft) {
    if (secondsLeft == null || !isFinite(secondsLeft)) return 1;
    for (const step of CLOCK_STEPS) if (secondsLeft < step.under) return step.k;
    return 1;
}

// The think part is scaled; the MOVE part (the click itself) is left alone -- a human's hand does
// not speed up because the position is simple, and the existing floor exists for the same reason.
function situational_timing(t, info) {
    const k = situational_k(info) * clock_k(info?.secondsLeft) * complexity_k();
    if (k === 1) return t;
    return {
        ...t,
        think_time: Math.max(0, Math.round(t.think_time * k)),
        think_variance: Math.max(0, Math.round(t.think_variance * k)),
    };
}

// What the panel knows about the move it is about to play, in the shape situational_timing wants.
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
    } catch (e) { /* an unparseable position tells us nothing, which is fine */ }
    return out;
}

// The square the OPPONENT last captured on, which is what makes the next move a recapture. Set from
// the move list as positions arrive; null when their last move took nothing.
let last_capture_square = null;

// The four think/move timing values, read fresh from localStorage (options page + quick settings
// both write here). Falls back to the loaded config value when a key is unset. JSON.parse(null)
// is null, so `!= null` keeps a legitimate 0.
function fresh_timing(situation) {
    const num = (key, fallback) => {
        const v = JSON.parse(MephistoConfig.get(key));
        return (v != null) ? v : fallback;
    };
    // Read fresh from storage, THEN paced to the clock if that is switched on -- so editing the
    // sliders mid-game still applies to the very next move, and the pacing works from what you
    // actually set rather than from a snapshot.
    // Situation first (what the move IS), then the clock cap (what the clock allows). In that
    // order, because the cap is a ceiling: scaling a move up for a visible mate must not be able to
    // spend time the clock does not have.
    // ONE NUMBER EACH. The random extra on top of a time is up to the time itself, so a move waits
    // between Think Time and twice it (mean 1.5x) and travels between Move Time and twice it. The two
    // Variance settings were folded in by an owner call: the migration in config-store.js
    // (__variance_folded) rewrote the base so the mean stayed. The timing still carries the
    // *_variance fields, as the shape the pacing below and the content script draw from.
    const think = num('think_time', config.think_time), move = num('move_time', config.move_time);
    const t = {think_time: think, think_variance: think, move_time: move, move_variance: move};
    // Human Move Times replaces the flat draw with a log-normal one of the same average, and hands
    // on a FIXED number (variance 0): the shape is decided here, in one place, rather than half here
    // and half in the content script's own `think_time + random * variance`.
    if (config.human_times) {
        t.think_time = lognormal_ms(t.think_time + t.think_variance / 2);
        t.think_variance = 0;
    }
    return clock_pace_timing(situational_timing(t, situation));
}

// ---- Self-test: a one-tap health check shown in the status line for a few seconds. Scrape = a
// position is currently detected; Engine = it has produced analysis for it; Native = for a native
// engine, the host actually answered a ping (the real active check -- a missing host is the usual
// "nothing happens" cause). Restores the status line after ~6s.
const SELF_TEST_MS = 6000;   // how long the result stands, on both lines it is written to
// The status line from BEFORE the first of overlapping runs, and the one restore timer. Each run
// used to save the line as it found it, so a second click inside the 6 s saved the first run's
// result (or "running..." during a native probe) and put that back for good once no game was there
// to repaint it.
let self_test_saved = null;   // {prev, wasUnsupported, timer}

async function run_self_test() {
    const el = PANEL_ROOT.getElementById('game-detection');
    if (!el) return;
    if (!self_test_saved) self_test_saved = {prev: el.innerText, wasUnsupported: el.classList.contains('unsupported'), timer: 0};
    const saved = self_test_saved;
    el.classList.remove('unsupported');
    el.innerText = 'Self-test: running…';
    const scrapeOK = !!last_eval.fen;
    const engineOK = !!last_eval.lines?.[0]?.pv;
    let nativePart = '', nativeOK = true;
    if (NATIVE_ENGINES.includes(config.engine)) {
        const frame = await native_host_probe(native_port_name());
        nativeOK = !!frame && !native_host_outdated(frame);   // BOUNDARY-2: an old host is not a pass
        nativePart = nativeOK ? ' · Native ✓' : frame ? ` · Native ✗ (${i18n('panel.native_host_old_short', 'host out of date: {hint}', {hint: native_update_hint()})})`
            : ` · Native ✗ (${native_setup_hint()})`;
    }
    const mark = (b) => b ? '✓' : '✗';
    // The feature rows, but only the ones that apply here -- a self-test that lists three switched-off
    // features every time is a self-test nobody reads to the end of.
    const feats = feature_rows(health_state()).filter(r => r.ok !== null);
    const featPart = feats.map(r => ` · ${r.label} ${mark(r.ok)}`).join('');
    const allOK = scrapeOK && engineOK && nativeOK && feats.every(r => r.ok);
    const line = `Self-test - Scrape ${mark(scrapeOK)} · Engine ${mark(engineOK)}${nativePart}${featPart}`;
    el.innerText = line;
    el.classList.toggle('unsupported', !allOK);
    // ...AND WHERE IT WILL STILL BE IN A SECOND. The detection line is re-rendered on every engine
    // frame, so during a live game this result was painted over before anyone could read it -- the
    // answer was correct and invisible (measured 2026-09-12: sampling the element every 120ms never
    // caught it once). The idle line is the panel's own place for "here is why", it is what the
    // Diagnostics button already writes to, and nothing else overwrites it.
    idle_hold_until = Date.now() + SELF_TEST_MS;
    set_idle_reason(line);
    // the newest result gets its full 6 s; an earlier run's timer would cut it short
    clearTimeout(saved.timer);
    saved.timer = setTimeout(() => {
        self_test_saved = null;
        el.innerText = saved.prev;
        el.classList.toggle('unsupported', saved.wasUnsupported);
        idle_hold_until = 0;
        set_idle_reason('');
    }, SELF_TEST_MS);
}

// ---- Lichess win% + accuracy (win-percent model, PR #11148 + AccuracyPercent.scala). cp is
// white/side-relative centipawns. Used by the opponent-mistake alert and mirrored in the options
// page's threshold readout, so both label a move exactly as a Lichess game review would.
// LIVE STATS, derived entirely from the eval history rather than from new bookkeeping. The history
// is one white-win fraction per ply, so every move's cost is the change across it -- and the panel
// and Game Review already agree that a win% drop is what makes a move good or bad. Nothing here is
// measured a second way, which is the only reason the strip can agree with the review afterwards.
//
// Lichess's accuracy curve, the same one Game Review uses. A move is scored on the drop it caused
// FOR THE SIDE THAT PLAYED IT; the other side's turn is not their responsibility. The +1 is lila's
// uncertainty bonus, as in review-core.js moveAccuracy.
function accuracy_from_drop(drop) {
    return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, drop)) - 3.1669 + 1));
}

// One place that knows where each fact lives, so the check and the diagnostics cannot drift.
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
        // ...and the three features that can be switched on, working, and producing nothing:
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

// THE WAYS THE PANEL CAN BE WORKING AND STILL DOING NOTHING. health_rows' own rows answer "did
// anything answer at all"; these answer the quieter question -- a feature switched on, with everything it
// needs missing. A book that never loaded, a tablebase that has not been asked, an engine searching
// one line for two features that read the second: each of those looks exactly like a panel that is
// fine. `ok: null` is "does not apply here", so nothing is reported broken for being switched off.
function feature_rows(st) {
    const rows = [];
    const row = (label, ok, detail) => rows.push({label, ok, detail});
    const needs = st.needsLines || [];
    row('Engine lines', needs.length ? (st.lines >= 2) : null,
        needs.length ? `${needs.join(' + ')} read the engine's second line; it is searching ${st.lines}`
                     : 'nothing switched on needs a second line');
    const pb = st.playerBook;
    row('Player book', pb ? !!pb.loaded : null,
        !pb ? 'switched off'
            // three reasons for no player, each with its own remedy
            : !pb.who ? (!pb.raw ? 'no player named -- put a username in Settings'
                         : !pb.valid ? `"${pb.raw}" is not a valid username`
                         : 'cannot tell which site -- write lichess:name or chesscom:name')
            : pb.loaded ? `${pb.games} of ${pb.who.name}'s games`
            : 'the archive has not answered yet');
    const tb = st.tablebase;
    row('Tablebase', tb ? (tb.inRange ? !!tb.answered : null) : null,
        !tb ? 'switched off'
            : !tb.inRange ? `${tb.men ?? '?'} men on the board -- solved play starts at ${tb.max ?? TABLEBASE_MAX_MEN}`
            : tb.answered ? 'this position is solved'
            : 'no answer for this position yet');
    return rows;
}

// HEALTH CHECK. "It did nothing" is the commonest report and the hardest to act on, and every fact
// needed to answer it is already gathered for the diagnostics -- it was simply never shown until
// somebody asked. Deliberately NOT tied to a first run: something that stops working on day two
// hundred deserves the same answer as something that never started.
//
// Returns rows rather than a rendered string so the caller decides how to show them, and so this is
// testable without a panel. `ok: null` means "not applicable here" -- a native host is not a fault
// on a WASM engine, and reporting it as one would send people chasing the wrong thing.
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

// `startFen` says who made ply 0. It is White only in a game from the start position: a set-up
// position or a puzzle with Black to move made every move land on the wrong side (measured: Black
// blunders 0.5 -> 0.9 and BOTH sides read 100% with no blunders), and Target Accuracy steered on it.
// `seen` is eval_seen for that history: a ply record_eval_history only FILLED is not a measurement,
// so a move is graded only when the plies on both sides of it were read. Counting fillers, a panel
// opened at ply 30 read 16 moves at 100% per side, and Target Accuracy threw moves to pull that
// phantom mean down to its target. No array (null) grades every pair.
function live_stats(history, startFen = eval_history_game, seen = eval_seen) {
    const firstBlack = String(startFen || '').split(' ')[1] === 'b';
    // counts carries the FULL published scheme (brilliant .. blunder), so the strip says the same
    // words the Game Review will afterwards; the four coarse keys stay for anything still reading
    // them, and are now derived from the classifier rather than from a second set of bands.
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
        // a drop is always measured in the mover's own favour, so both sides read the same way
        const drop = (side === 'white' ? 1 : -1) * (before - after) * 100;
        const s = out[side];
        s.moves++;
        acc[side].push(accuracy_from_drop(drop));
        const label = win_drop_label(drop);
        if (label) s[label]++; else s.best++;
        // the classifier's own verdict, when it could form one (it needs the engine's lines for
        // that ply); a ply it could not judge simply is not counted rather than counted wrongly
        const klass = classes[i];
        if (klass) s.counts[klass] = (s.counts[klass] || 0) + 1;
        out.plies = i + 1;
    }
    for (const side of ['white', 'black']) {
        const a = acc[side];
        out[side].accuracy = a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
    }
    return out;
}

function win_percent(cp) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
// --- PLAYING WITH A NET -----------------------------------------------------------------------
// Not "here is the best move". The question this answers is the one you actually have when the
// moves are yours: am I about to throw this away, and what still holds if I am? So it reports a
// SET -- every candidate whose win% is within a drop of the best one -- and in its quiet mode it
// says nothing at all until that set is small enough to be a warning.
//
// The ruler is the win% the panel already judges moves by (win_percent + the published bands), so a
// move this calls safe and a move the Game Review later calls a mistake cannot disagree.
//
// It can only ever see the lines the engine was asked for: with Multiple Lines at 1 there is no
// set to report, and it says so rather than implying the one line is the only safe move.
// The last COMPLETE verdict, per position. The line array is rebuilt at the top of every depth
// iteration (pv 1 lands alone, pv 2..N a beat later), so any read taken at that instant sees one
// line and would flicker to "forced"/silence once per depth -- which is exactly how the whole
// feature managed to render nothing while four lines sat on screen. A position that is GENUINELY
// forced never produces a fuller verdict, so reusing the cache cannot hide a real forced move.
let net_last_full = null;   // {fen, set}

function safety_net_set() {
    if (!config.safety_net) return null;
    // MATE LINES COUNT. They carry `mate`, not `score`, and filtering on `score` dropped them: with
    // line 1 at +0.5 and every other line getting us mated, the set shrank to one line and read as
    // "forced" (or held a stale verdict) exactly when only one move holds -- and our own mating move
    // was never in the "holds" set either.
    const lines = (last_eval.lines || []).filter(l => l && l.move
        && (typeof l.score === 'number' || typeof l.mate === 'number'));
    if (!lines.length) return null;
    if (lines.length < 2) {
        // The width the engine SEARCHES, not only the one shown: at Multi Lines 1 Humanize, a
        // playstyle or Suggest a Human Error still widen it, and pv 1 of each new depth landing
        // alone flashed "needs more than one line" there. activeLines is
        // the widest multipv this position has reported, so a one-line engine still asks for more.
        if (Math.max(Number(config.multiple_lines) || 1, last_eval.activeLines || 1) > 1) {
            // mid-iteration: the rest of this depth's lines land in a moment -- hold the last full
            // verdict for THIS position rather than flickering. No fuller verdict ever arriving is
            // what a truly forced move looks like, and that stays silent.
            if (net_last_full && net_last_full.fen === last_eval.fen) return net_last_full.set;
            return {forced: true, moves: [lines[0].move], total: 1};
        }
        return {needMoreLines: true, moves: [], total: 0};
    }
    // scores are white-relative and the side to move is the one choosing: line_cp_ours flips for
    // black and maps a mate to a huge score (closer = bigger), which win_percent takes to 100 / 0
    const wp = (l) => win_percent(line_cp_ours(l));
    const best = Math.max(...lines.map(wp));
    const drop = Math.max(1, Math.min(50, Number(config.safety_net_drop) || 10));
    const moves = lines.filter(l => best - wp(l) <= drop).map(l => l.move);
    const set = {moves, all: lines.map(l => l.move), total: lines.length, drop, bestWp: best, needMoreLines: false};
    net_last_full = {fen: last_eval.fen, set};   // the verdict the mid-iteration reads hold on to
    return set;
}

// Below this best-win%, quiet mode stops nagging: the game is not being thrown away, it is
// already gone, and "only one move holds" over a lost position is noise. Live mode still shows
// the set -- asking to always see it is asking to always see it.
const SAFETY_NET_FLOOR_WP = 20;

// When quiet mode speaks. The question is not "is the set small" but "are YOU about to leave it":
// while Maia says your likely move already holds, there is nothing to say, however sharp the
// position -- and when it says you are about to step off, the set is the warning. Maia's answer
// arrives a beat after the engine's (one forward pass, cached per position); until it lands, the
// set-size rule stands in, so the net never goes silent for want of a second engine.
// Quiet mode's fallback while Maia has not answered: speak once this few moves still hold. It was a
// setting (1-5), but it only covers the moment before Maia's read lands, so it is fixed at its default.
const SAFETY_NET_MAX = 3;
function safety_net_showing() {
    const set = safety_net_set();
    if (!set || set.needMoreLines) return set;
    if (set.forced) return null;                     // a recapture is not a decision
    // order the set the way a HUMAN meets it: Maia's probability, engine order for the rest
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
        // fire only on a move the engine actually SCORED outside the set -- a likely move the
        // list never reached is unknown, not condemned, and falls through to the size rule
        if (set.all.includes(set.likely)) { set.likelyThrows = true; return set; }
    }
    const critical = SAFETY_NET_MAX;
    // a set that is everything we looked at is not a warning: the engine simply saw no danger
    return (set.moves.length <= critical && set.moves.length < set.total) ? set : null;
}

// Judgement label from a win% DROP (before - after). 20/10/5, the published chess.com bands the
// Game Review uses -- the panel and the review MUST agree, or the same move gets two verdicts
// depending on which screen you read it on.
function win_drop_label(drop) {
    if (drop >= 20) return 'blunder';
    if (drop >= 10) return 'mistake';
    if (drop >= 5) return 'inaccuracy';
    return null;
}

// ---- Opponent-mistake alert. Flag when the opponent plays an inaccuracy/mistake/blunder, judged by
// the same Lichess win% method. Only when BOTH the position they moved from and the one they moved to
// were searched to a trustworthy depth -- a shallow eval swings wildly and would invent blunders.
const OPP_ALERT_MIN_DEPTH = 14;
let last_pos_eval = null; // {fen, cpWhite, depth, sideToMove} of the position currently on the board
// which verdicts are worth interrupting for: the opponent giving something away, not the ordinary
// run of good moves (a classifier that also names 'best' would fire on almost every move)
const ALERT_CLASSES = ['blunder', 'miss', 'mistake', 'inaccuracy'];
let opp_alert_armed = null; // {beforeCpWhite, oppColor} set when the opponent just moved; cleared on fire

// Called when a NEW position arrives (on_new_pos), BEFORE last_eval is reset. If the position we were
// just analysing was the opponent's turn and reached depth, its eval is the "before their move" value.
function opp_alert_on_new_pos(newFen) {
    if (!config.opp_alert || !last_pos_eval) { opp_alert_armed = null; return; }
    // A RE-PUSH of the unchanged position must not disarm. chess.com re-reports the same position
    // routinely, and the disarm used to run before this check -- so the pending alert was cleared
    // in the gap between the opponent's move and the first deep-enough eval, every time, and the
    // toast never fired there at all. Found live in the audit sweep with a hung queen on the board.
    if (last_pos_eval.fen === newFen) return;
    opp_alert_armed = null;
    if (!config.opp_alert || !last_pos_eval || last_pos_eval.fen === newFen) return;
    if (last_pos_eval.depth < OPP_ALERT_MIN_DEPTH) return; // shallow "before" -> don't trust it
    const our = (our_side() === 'white') ? 'w' : 'b';
    if (last_pos_eval.sideToMove !== our) { // it was the OPPONENT to move -> they just made this move
        // keep the "before" fen too, so we can render their move in SAN at fire time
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

// Called when the CURRENT position's eval updates (on_engine_evaluation). Fires once the new position
// is also deep enough, comparing the opponent's win% before vs after their move.
function opp_alert_maybe_fire() {
    if (!config.opp_alert || !opp_alert_armed || !last_pos_eval) return;
    if (last_pos_eval.fen !== last_eval.fen || last_pos_eval.depth < OPP_ALERT_MIN_DEPTH) return;
    const sign = (opp_alert_armed.oppColor === 'w') ? 1 : -1; // opponent-relative eval
    const drop = win_percent(sign * opp_alert_armed.beforeCpWhite) - win_percent(sign * last_pos_eval.cpWhite);
    const uci = last_eval.lastMove || ''; // the opponent's move that produced this position
    const san = uci_to_san(opp_alert_armed.beforeFen, uci);
    // THE SAME VERDICT THE STRIP AND THE REPORT GIVE. The alert used to derive its own label from
    // the drop, which meant a move could be announced as a Mistake and counted as a Miss two
    // inches away. When the classifier has graded this ply, that verdict wins -- it also knows
    // Miss (a win let go), which a drop alone cannot tell from an ordinary mistake. Where it has
    // nothing to say (no history recorded), the old drop label still fires.
    const classes = classify_history();
    const graded = classes.length ? classes[classes.length - 1] : null;
    // A graded ply outside ALERT_CLASSES (Best, Forced, Good...) stays SILENT: falling back to the
    // drop there toasted a tablebase conversion the strip calls Best, or a forced move, as a
    // blunder from the alert's own latest-depth numbers.
    const label = graded ? (ALERT_CLASSES.includes(graded) ? graded : null) : win_drop_label(drop);
    opp_alert_armed = null; // fire at most once per opponent move
    // The drop is shown only when it is what the label came from: a classifier verdict is read at
    // its own reference depth, and this drop at another, so a Mistake arrived with "(−0%)" or
    // "(−-3%)".
    if (label) send_to_active_tab({oppAlert: true, label, drop: graded ? null : Math.round(drop), san, uci});
}

// ---- Manual Mode: play the engine's current best move on YOUR keypress (the play-move hotkey).
// The search runs `go infinite` in Manual Mode, so it never fires on its own; this is the trigger.
// Returns whether it CONSUMED the key: true whenever Manual Mode is on (so the play-move key -- e.g.
// Space -- is swallowed during a game), false otherwise (so Space still scrolls the page when Manual
// Mode is off). Actually plays only on our turn with a legal, ours move.
function manual_play() {
    if (!config.manual_mode) return false; // not our concern -> let the key through (Space scrolls)
    // only on OUR turn, and only a move that's actually ours + legal right now (same guard autoplay
    // uses). last_eval.bestmove is set only on our turn, so a stale opponent-turn value can't leak.
    const our = (our_side() === 'white') ? 'w' : 'b';
    if (last_eval.fen?.split(' ')[1] === our) {
        // THE TABLEBASE MOVE FIRST, as on_engine_best_move plays it. A WASM search here is
        // `go infinite`, so bestmove (where the tablebase pick is substituted) is never set and the
        // key played the engine's top line under the amber arrow.
        const tb = tablebase_pick(last_eval.fen);
        const best = (tb && premove_reply_playable(last_eval.fen, tb)) ? tb
            : (last_eval.bestmove || last_eval.lines?.[0]?.move);
        if (best && premove_reply_playable(last_eval.fen, best)) {
            request_automove(best, null, true); // manual:true bypasses the content-script's autoplay gate
        }
    }
    return true; // Manual Mode is on: swallow the key even if there was nothing to play this instant
}

// ONE MOVE OWNER. Autoplay, Help Mode, Manual Mode and Hand & Brain each decide who makes the move,
// and the settings page shows them as one "Moves" select. Switching one ON from the panel -- its
// toggle, its hotkey (which flips the toggle) or a custom toggle -- switches the others off, so the
// panel never builds a combination the select cannot show (Help with Manual was the one real one;
// the owner let it go). Switching one off leaves the rest alone. Pure: the keys to turn off when
// `key` goes to `on`, given the current config.
function move_owners_off(key, on, cfg) {
    const OWNERS = ['autoplay', 'help_mode', 'manual_mode', 'simon_says_mode'];
    return (on && OWNERS.includes(key)) ? OWNERS.filter(o => o !== key && cfg[o]) : [];
}

// ---- Hotkeys. The content script owns the keydown listener (keys land on the game page) and calls
// this with an action name; here we perform it. Toggles flip the quick-settings checkbox and fire
// its change event, so they reuse ALL the existing wiring (config write, push, engine re-init).
const HOTKEY_TOGGLES = { // action -> the quick-settings checkbox it flips
    autoplay: 'qs_autoplay', premove: 'qs_premove', help_mode: 'qs_help', humanize: 'qs_humanize',
    clock_mode: 'qs_clock', mirror_mode: 'qs_mirror', manual_mode: 'qs_manual',
    eval_bar: 'qs_evalbar', eval_history: 'qs_evalhist', live_stats: 'qs_livestats',
    tablebase: 'qs_tablebase', puzzle_mode: 'qs_puzzle',
    explorer: 'qs_explorer', book_play: 'qs_book',
};
// "Alt+a" -> "Alt+A", " " -> "Space" (for the little "(A)" hint on each toggle)
function hotkey_pretty(k) {
    if (!k) return '';
    return k.split('+').map(p => p === ' ' ? 'Space' : (p.length === 1 ? p.toUpperCase() : p)).join('+');
}
// One style for every shortcut hint, wherever it appears: the quick-settings rows and the title
// bar's two buttons read the same because they mean the same thing. The title-bar hint was smaller
// and raised (`vertical-align:super`), which made it look like a footnote marker rather than a key.
const HOTKEY_HINT_CSS = 'opacity:0.5;font-size:0.82em;margin-left:3px';

// Append the bound key to each quick-settings toggle label, e.g. "Autoplay (A)", so the shortcut is
// visible where you use it. Reads the live bindings; run once after the toggles are wired.
function annotate_hotkey_labels() {
    const keys = MephistoConfig.hotkeys();
    for (const action in HOTKEY_TOGGLES) {
        const input = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[action]);
        const label = input?.closest('.qs-row')?.querySelector('.qs-label');
        if (!label) continue;
        // A CLEARED BINDING TAKES ITS HINT WITH IT. The empty-binding `continue` used to come first,
        // so a key removed in the hotkey editor kept its "(A)" on the row.
        if (!keys[action]) { label.querySelector('.qs-hk')?.remove(); continue; }
        // UPDATED, not skipped-if-present. Skipping meant a key rebound on the settings page kept
        // advertising the old one until the panel was rebuilt -- a label that lies about a shortcut
        // is worse than no label.
        let s = label.querySelector('.qs-hk');
        if (!s) {
            s = document.createElement('span');
            s.className = 'qs-hk';
            s.style.cssText = HOTKEY_HINT_CSS;
            label.appendChild(s);
        }
        s.textContent = `(${hotkey_pretty(keys[action])})`;
    }
    // ...and the title bar's own two buttons. They are the content script's markup, but they sit in
    // the same shadow root, so they are reachable from here -- and doing it here means they follow
    // the same bindings, the same rebinds and the same language pass as every other shortcut hint.
    for (const [action, cls] of [['compact', 'mephisto-overlay-compact'],
                                 ['minimize', 'mephisto-overlay-min']]) {
        const el = PANEL_ROOT.querySelector?.(`.${cls}`);
        if (!el) continue;
        if (!keys[action]) {   // ...and on the title bar, back to the plain tooltip
            el.querySelector('.mephisto-bar-hk')?.remove();
            if (el.dataset.baseTitle !== undefined) el.title = el.dataset.baseTitle;
            continue;
        }
        const key = hotkey_pretty(keys[action]);
        let hk = el.querySelector('.mephisto-bar-hk');
        if (!hk) {
            hk = document.createElement('span');
            hk.className = 'mephisto-bar-hk';
            hk.style.cssText = HOTKEY_HINT_CSS;
            // a fixed size here: the two title-bar glyphs are different sizes, so the shared
            // 0.82em came out as 10.7px on one hint and 14.8px on the other
            hk.style.fontSize = '10.5px';
            el.appendChild(hk);
        }
        hk.textContent = `(${key})`;
        // the tooltip gains the key too, from the ORIGINAL text each time -- appending to the live
        // title would grow "(V) (V) (V)" across rebinds
        if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title || '';
        el.title = el.dataset.baseTitle ? `${el.dataset.baseTitle} (${key})` : key;
    }
}

// THE PANIC KEY: everything away, NOW. Screen first -- the panel, the eval bar and every arrow go
// in one call (removeOverlay suspends the search before tearing anything down, so nothing keeps
// burning cores) -- and no SETTING changes, so reopening from the toolbar brings everything back
// exactly as configured. In the toolbar bubble there is no overlay to remove; the search is stopped
// and the bubble closes, which is the same promise kept in that context.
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

// ---- THE SHORTCUT CHEAT SHEET. Every action with the key it has RIGHT NOW, read at the moment it
// opens -- a sheet built once would keep advertising a key rebound since, and a list that lies about
// shortcuts is worse than none. A cleared binding shows as "-" rather than vanishing, so the row you
// are looking for is still there to tell you it has no key. Macros are listed after the actions.
// Pure (bindings + macros in, [label, key] rows out) so the suite can run it without a DOM.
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

function close_shortcut_sheet() {
    PANEL_ROOT.getElementById?.('mp-shortcuts')?.remove();
    if (shortcut_sheet_esc) document.removeEventListener('keydown', shortcut_sheet_esc, true);
    shortcut_sheet_esc = null;
}

function toggle_shortcut_sheet() {
    if (PANEL_ROOT.getElementById?.('mp-shortcuts')) { close_shortcut_sheet(); return true; }
    const host = panel_body();
    if (!host) return false;
    const keys = MephistoConfig.hotkeys();
    const sheet = document.createElement('div');
    sheet.id = 'mp-shortcuts';
    // Inline, and every colour a theme variable WITH its light value as the fallback: in the in-page
    // panel the light palette sits on :root, which matches nothing inside a shadow root, while dark
    // mode's copy is rehomed onto the panel body and inherited from there. Fixed inside the scaled
    // (transformed) panel box pins it to that box, not the page, and it ignores the body's scroll.
    // z 1000: over the board's arrow layers (50/51), under the panel's tooltips.
    sheet.style.cssText = 'position:fixed;inset:0;z-index:1000;overflow:auto;box-sizing:border-box;' +
        'padding:10px 14px;background:var(--mp-bg,#fff);color:var(--mp-text,#14171a);' +
        'font:12px/18px Roboto,sans-serif;text-align:left;white-space:normal;cursor:default';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;font-size:14px;line-height:22px;margin-bottom:4px';
    title.textContent = i18n('panel.shortcuts_title', 'Keyboard shortcuts');
    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:0 18px';
    // a custom toggle is listed under the setting it flips, not as "Custom 1"
    // translated per action, as the Hotkeys settings page does
    const labels = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS).map(([a, l]) => [a, i18n('hk.' + a, l)]));
    MephistoConfig.hotkeyCustom().forEach((c, i) => {
        if (c.setting) labels[MephistoConfig.HOTKEY_CUSTOM[i]] = i18n('panel.shortcuts_custom', 'Toggle {name}', {name: c.label});
    });
    for (const [label, key] of shortcut_sheet_rows(keys, MephistoConfig.hotkeyMacros(), labels)) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;border-bottom:1px solid var(--mp-hair,#f0f1f2)';
        const l = document.createElement('span');
        l.style.cssText = 'flex:1 1 auto;min-width:0';
        l.textContent = label;
        const k = document.createElement('span');
        k.style.cssText = 'flex:none;font:11px/18px ui-monospace,Menlo,monospace;color:var(--mp-dim,#4a5058)';
        k.textContent = key;
        row.append(l, k);
        grid.appendChild(row);
    }
    const hint = document.createElement('div');
    hint.style.cssText = 'margin-top:6px;color:var(--mp-dim,#4a5058)';
    hint.textContent = i18n('panel.shortcuts_hint', '{key} or Esc closes this list. Rebind keys and build macros under Settings - Hotkeys.',
        // unbound (reachable only from a macro): a click closes it too, and says something true
        {key: hotkey_pretty(keys.shortcuts) || i18n('panel.shortcuts_click', 'A click')});
    sheet.append(title, grid, hint);
    sheet.addEventListener('click', close_shortcut_sheet);
    host.appendChild(sheet);
    // Esc is not a binding, so the content script's listener never sees it as one -- the sheet
    // listens for it itself, only while open. A panel torn down under an open sheet (panic) leaves
    // the listener behind; the isConnected check lets that one step aside and remove itself.
    shortcut_sheet_esc = (e) => {
        if (!sheet.isConnected) { close_shortcut_sheet(); return; }
        if (e.key !== 'Escape') return;
        e.preventDefault(); e.stopPropagation();
        close_shortcut_sheet();
    };
    document.addEventListener('keydown', shortcut_sheet_esc, true);
    return true;
}

// Returns true if it handled the action (the content-script listener only swallows the key then, so
// an inert binding -- e.g. Space while Manual Mode is off -- doesn't block the page's own use of it).
function do_hotkey(action) {
    if (action === 'panic') return panic();
    if (action === 'shortcuts') return toggle_shortcut_sheet();
    if (action === 'manual_play') return manual_play();
    if (action === 'copy_fen') { copy_to_button('copyfen', last_eval.fen); return true; }
    if (action === 'copy_pgn') { copy_to_button('copypgn', current_pgn()); return true; }
    if (action === 'review_game') return review_game();
    if (action === 'copy_diagnostics') {
        // The reason line doubles as the confirmation: there is no button left to flash a tick on,
        // and a hotkey that appears to do nothing is worse than no hotkey.
        copy_diagnostics((err) => set_idle_reason(err || i18n('panel.diagnostics_copied',
            'Diagnostics copied to the clipboard.')));
        return true;
    }
    if (action === 'redetect') { PANEL_ROOT.getElementById('recheck')?.click(); return true; }
    // WALK THE ENGINE'S LINE. Both keys are unbound by default (config-store.js HOTKEY_DEFAULTS), so
    // the site keeps its own arrow-key move navigation (lichess and chess.com both use them) until
    // you bind them; no switch gates them any more.
    if (action === 'pv_back' || action === 'pv_forward') {
        return action === 'pv_back' ? pv_walk_back() : pv_walk_forward();
    }
    // Bot Tricks. Returns FALSE anywhere the row is not showing, so the key stays the site's own on
    // every other page rather than being swallowed by a feature that is switched off -- the same
    // contract Manual Mode's Space has.
    if (action === 'bot_trick') {
        if (!on_computer_play_page() || String(config.bot_tricks) !== 'true') return false;
        run_bot_trick('mate');
        return true;
    }
    // The two title-bar buttons. Compact is the panel's own state; minimize is the overlay's chrome
    // and lives in the content script, so it is asked rather than done here (same as panic).

    // The two title-bar buttons. Compact is the panel's own state; minimize is the overlay's chrome
    // and lives in the content script, so it is asked rather than done here (same as panic).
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

// CUSTOM TOGGLES (Settings > Hotkeys, Custom 1 and 2): flip the on/off setting the key was given.
// A setting with a quick-settings checkbox goes through that checkbox, the same path as its own key.
// Any other is written to storage, which an open panel adopts on its own for the LIVE_CONFIG_KEYS
// and for the humanize_* flags (read fresh on every pick); for the rest -- the ones only read when
// the panel opens -- the panel is reopened so the change is real, not just saved. Unassigned: the
// key does nothing and stays the site's (false).
function custom_hotkey_live(setting) {
    return LIVE_CONFIG_KEYS.includes(setting) || setting.startsWith('humanize_');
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
        // Hand & Brain has no panel toggle, so it lands here: the other move owners go off through
        // their own toggles, as a press of their keys would (move_owners_off)
        for (const o of move_owners_off(c.setting, on, config)) {
            const ob = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[o] || '');
            if (ob) { ob.checked = false; ob.dispatchEvent(new Event('change')); }
            else MephistoConfig.set(o, JSON.stringify(false));
        }
    }
    const state = on ? i18n('ui.on', 'On') : i18n('ui.off', 'Off');
    if (box || custom_hotkey_live(c.setting)) {
        set_idle_reason(i18n('panel.msg.custom_hotkey', '{name}: {state}', {name: c.label, state}));
    } else {
        set_idle_reason(i18n('panel.msg.custom_hotkey_reload', '{name}: {state} - reopening the panel to apply it', {name: c.label, state}));
        // long enough to read the line, and for the write to land; a panel closed meanwhile stays
        // closed, since in-page the reload reopens it
        setTimeout(() => { if (PANEL_BOOTED) panel_reload(); }, 600);
    }
    console.log(`Mephisto: custom hotkey ${i + 1} -> ${c.setting} ${on}`);
    return true;
}

// Follow the page in and out of Puzzle Mode, the way the variant detector follows a variants page
// onto Fairy-Stockfish. Arriving at lichess/training or chess.com/puzzles switches it on; leaving
// switches it back off.
//
// The off half matters more than the on half. Puzzle Mode changes how the panel plays quite a lot --
// one move at a time, the opponent's turn not analysed, Premove disabled -- so leaving it latched on
// when you go back to a real game would be a worse bug than never having offered this. It is only
// undone if WE were the one who turned it on: a manual choice is never overridden.
// Did THIS extension switch Puzzle Mode on for a puzzle page? STORED, not a variable.
//
// It was a variable, and that made the off half quietly stop working. The panel is rebuilt far more
// often than it looks -- every page load, every tab switch, every time the service worker is woken --
// and each new panel starts with the flag false while `puzzle_mode` comes back true from storage.
// The two then agree ("already where it should be"), so nothing records that the switch was ours,
// and leaving the site hits the "you turned it on yourself" guard and leaves Puzzle Mode latched on
// in a real game. Reloading once on a puzzle page was enough to lose it for the rest of the session.
function auto_puzzle_flag() {
    return MephistoConfig.get('auto_puzzle_mode') === 'true';
}
function set_auto_puzzle_flag(on) {
    if (auto_puzzle_flag() === !!on) return;   // a write per poll otherwise, forever, in every game
    MephistoConfig.set('auto_puzzle_mode', on ? 'true' : 'false');
}
// Has Puzzle Mode already been on during THIS visit to the puzzle pages? Then it being off there now
// is your doing, and the follow leaves it off until you leave those pages. Without this record every
// poll (about once a second) switched it straight back on, so it could not be kept off on a puzzle
// page at all. Stored for the same reason as the flag above: the toolbar
// popup starts a fresh module on every open. One record for every tab, so looking at a game tab and
// back counts as arriving again.
function puzzle_follow_done() {
    return MephistoConfig.get('puzzle_follow_done') === 'true';
}
function set_puzzle_follow_done(on) {
    if (puzzle_follow_done() === !!on) return;
    MephistoConfig.set('puzzle_follow_done', on ? 'true' : 'false');
}

// `onPuzzlePage` is the content-script's `isPuzzlePage()` and nothing else -- ONE predicate decides
// both directions, so Puzzle Mode can only be switched off outside exactly the URLs that switch it
// on. The panel deliberately holds no list of its own to drift from that one.
function sync_puzzle_mode_to_page(onPuzzlePage) {
    if (onPuzzlePage == null) return;              // site the content-script does not classify
    // ONE SETTING, POSSIBLY TWO PANELS. With a puzzle tab and a game tab both open, each panel kept
    // switching the shared setting to suit its own page, about once a second, for ever. Only the
    // tab you are looking at gets a say. (Seen in the 3.1.319 audit as Puzzle Mode "flapping"; the
    // two-tab cause is inferred, it did not reproduce with one tab.)
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!onPuzzlePage) set_puzzle_follow_done(false);   // left the puzzle pages: the next one is followed
    if (onPuzzlePage === !!config.puzzle_mode) {   // already where it should be
        // On a puzzle page with it already on, this is either our own doing carried across a reload
        // or your manual choice -- and the stored flag is the only thing that can still tell them
        // apart, so it is left exactly as it is.
        if (!onPuzzlePage) set_auto_puzzle_flag(false);
        else set_puzzle_follow_done(true);
        return;
    }
    if (!onPuzzlePage && !auto_puzzle_flag()) return; // you turned it on yourself -- leave it alone
    if (onPuzzlePage && puzzle_follow_done()) return;  // you turned it off on this puzzle page -- leave it off
    const box = PANEL_ROOT.getElementById('qs_puzzle');
    if (!box) return;
    set_auto_puzzle_flag(onPuzzlePage);
    if (onPuzzlePage) set_puzzle_follow_done(true);
    // Flip the checkbox and fire its change event rather than writing config directly: that is the
    // one path that also saves, pushes to the content-script and re-renders, and it is what the
    // hotkeys use for the same reason.
    box.checked = onPuzzlePage;
    box.dispatchEvent(new Event('change'));
    console.log(`Puzzle Mode ${onPuzzlePage ? 'on' : 'off'} - following the page`);
}

// ==================================================================================================
// FOUR-PLAYER BYPASS LANE
//
// 4PC is 14x14 with four seats and a FEN4 position. chess.js cannot represent ANY of that, so this
// lane deliberately skips the whole normal pipeline: no chess.js parse, no legality check, no
// premove, no arrows, no eval bar, no panel board. Scrape in, engine move out, two clicks.
//
// It is entered only when BOTH hold -- the scrape came back as a 4PC payload AND the selected engine
// is a four-player one -- so nothing about the ordinary path changes shape when this file is loaded.
// ==================================================================================================
let board4pc = null;           // the 14x14 renderer, non-null only while it OWNS the #board host
let fourpc_last = '';          // last FEN4 we analysed, to skip re-analysing an unchanged board
let fourpc_busy = false;       // one search at a time: Tetrarch is single-threaded and ignores `stop`
let fourpc_pending = null;     // newest position that arrived while a search was in flight

function is_fourpc_engine() {
    return FOURPC_ENGINES.includes(config.engine);
}

// `4PC:<ourSeat>:<fen4>` -- the content script tags the payload with the seat we are sitting in,
// because "our turn" cannot be derived from a FEN4 alone (it names the side to move, not us).
// The four-player engine follows the page, the way Puzzle Mode does: 4PC needs Tetrarch and Tetrarch
// is useless anywhere else, so selecting it by hand on every game (and remembering to put it back)
// is a chore the page can do for us.
//
// `fourpc_prev_engine` holds what to go back to AND doubles as "we are the ones who switched" -- so a
// deliberate choice is never overridden, matching the Puzzle Mode follow. Changing engine reloads the
// panel, which is why every path here returns unless something actually has to change: a switch that
// re-fires on each poll would reload the panel once a second.
let fourpc_prev_engine = null;
// ...but clearing it is not a record of having stopped: with it null the next poll read "nobody has
// switched yet" and switched straight back to Tetrarch, so a pick never stuck on a 4PC page (audit
// 3.1.331 POPUP3-4). This latch is that record, and only leaving the 4PC pages lifts it.
let fourpc_follow_off = false;
let fourpc_switch_pending = false;   // a deferred switch is queued; a second poll must not queue another
// THE TOOLBAR POPUP FORGETS. It is a fresh page on every open and reloads itself on every engine
// change, so both values above were lost at once: a pick on a 4PC page was switched straight back
// to Tetrarch on the next poll, and leaving went to the fallback instead of your engine (audit
// 3.1.337 POPUP4-3). There they live in storage. The in-page panel keeps them in module state, which
// survives its reopenPanel and stays per tab: shared, a hidden game tab's poll would lift the latch
// of the 4PC tab you are looking at.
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
            // We switched, and you have since picked something else WHILE STILL on a 4PC page. That
            // is a deliberate choice, so stop managing the engine rather than switching back on the
            // next poll and fighting you once a second. (Puzzle Mode's follow keeps the same kind of
            // record, puzzle_follow_done.)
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
    // LEFT THE 4PC PAGES. Unlike Puzzle Mode this is not a preference to respect: Tetrarch plays
    // 14x14 four-player chess and nothing else, so leaving it selected on a normal game is simply a
    // broken panel. Switch away whether we chose it or you did.
    fourpc_follow_off = false;   // the next 4PC page is followed again
    if (!isFourPC) { fourpc_prev_engine = null; fourpc_follow_save(); return; }  // already on something else
    // back to what you had, unless that was also a 4PC engine (or there was nothing to remember)
    const back = (fourpc_prev_engine && !FOURPC_ENGINES.includes(fourpc_prev_engine))
        ? fourpc_prev_engine : FOURPC_FALLBACK_ENGINE;
    fourpc_prev_engine = null;
    fourpc_follow_save();
    sel.value = back;
    // OUT OF THE CALLER'S STACK. In the in-page panel the content script answers initPanel's first
    // request_fen() synchronously, so this used to run INSIDE initPanel: the change reloads the panel
    // there and then, and initPanel carried on wiring buttons into an emptied root -- a TypeError on
    // every Tetrarch-on-a-2-player-page open (3.1.321 audit F6). Both switches defer for that reason.
    fourpc_switch_pending = true;
    setTimeout(() => { fourpc_switch_pending = false; sel.dispatchEvent(new Event('change')); }, 0);
    console.log(`Engine -> ${back} - restored on leaving 4-player chess`);
}

// 4PC does NOT go through request_automove. That function is two-player to its bones: it asks
// our_side() for white/black, computes `verify` from last_eval.fen (which this lane never sets), runs
// safe_deselect_square through chess.js -- and, the one that actually bit, it ships the move as
// `pv: [move]` whenever Puzzle Mode is on, because the content-script's puzzle branch takes that
// shape. The content script tests `response.pv` BEFORE the 4PC branch, so a 4PC move arrived at the
// 8x8 simulator and was refused by its [a-h][1-8] regex. Nothing clicked, and Puzzle Mode being on is
// not a state anyone would think to mention.
//
// An explicit `fourpc: true` flag, checked first, makes the routing independent of any other setting.
function request_automove_4pc(move) {
    send_to_active_tab({automove: true, fourpc: true, move, timing: fresh_timing(),
                        deselect: null, verify: false, manual: false});
}

// One arrow spec per engine line, best first, in the 8x8 board's palette. Falls back to the single
// best move when the host returned no line array at all (MultiPV 1, or an older host).
function fourpc_arrow_specs(lines, best) {
    const seen = new Set();
    const specs = (lines || [])
        .map(l => l && (l.move || (l.pv && l.pv[0])))
        .filter(mv => mv && !seen.has(mv) && seen.add(mv))
        .slice(0, Math.max(1, parseInt(config.multiple_lines) || 1))   // shown, not searched -- see draw_moves
        .map((mv, i) => ({move: mv, color: line_color(i), width: i === 0 ? 0.22 : 0.14}));
    return specs.length ? specs : (best ? [{move: best, color: line_color(0), width: 0.22}] : []);
}

// The list under the board, coloured to match the arrows so it reads as their legend -- the same
// thing render_alt_lines does for 8x8. Separate because there is no chess.js for a 14x14 board and
// therefore no SAN: four-player moves are shown as the coordinates the rest of this lane uses.
// `flip` normalises the score to YOUR team, exactly as the readout does, so a line does not read
// +3 and -3 on alternate plies.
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
                                         : (flip * (line.score || 0) / 100).toFixed(2);
        const head = moves[0];
        const cont = moves.slice(1, 7).join(' ');
        rows.push(`<div class="alt-line"><span class="alt-eval" style="color:${line_color(i)}">${evalTxt}</span> ` +
            `<span class="alt-moves">${head}</span>` +
            (cont ? ` <span class="alt-cont">${cont}</span>` : '') + `</div>`);
    }
    panel.innerHTML = rows.join('');
}

// The eval bar in 4PC. Two teams, not two colours: R+Y against B+G (RULES.md 2), so the bar is Team
// Red against Team Blue and YOUR team always grows from the bottom -- the same "bottom belongs to
// you" convention the two-player bar uses for board orientation.
//
// The normal update_eval_bar cannot be reused: it reads `turn` and board.orientation(), both of which
// are two-player state this lane never sets, and its share is white-relative. This takes the score
// already normalised to your team, so positive is always your side.
const FOURPC_SEAT_NAME = {R: 'Red', B: 'Blue', Y: 'Yellow', G: 'Green'};
const FOURPC_TEAM_COLOR = ['#c33c3c', '#3f72c4'];   // team Red (R+Y), team Blue (B+G)
function update_eval_bar_4pc(line, flip, ourSeat) {
    const wrap = PANEL_ROOT.getElementById('eval-bar');
    const fill = PANEL_ROOT.getElementById('eval-bar-white');
    if (!wrap || !fill || !line) return;
    // The host falls back to a bare {move, pv} when a search returns no `info` line at all. Without
    // this, `score` is undefined, the exp() below is NaN, and `height: NaN%` silently freezes the bar
    // wherever it happened to be -- which reads as "the eval bar does not move".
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

// The 8x8 and 14x14 renderers share the single #board host, so swapping is just "whoever renders
// last owns it". Both are synchronous and cheap, so there is nothing to tear down.
function show_4pc_board(fen4, ourSeat) {
    try {
        // The header switch is White-vs-Black. With four seats it is not merely useless but
        // actively wrong -- the panel says "Red to move" directly under a control reading
        // "White to move". Hidden the same way the Elo and Variant rows hide themselves.
        const ts = PANEL_ROOT.getElementById('qs_turn_switch');
        if (ts) ts.style.display = 'none';
        if (!board4pc) board4pc = MephistoBoard4PC('board', {root: PANEL_ROOT});
        // the 8x8 material line would describe the last two-player board, not this one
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
    clear_idle_reason();   // as above -- the board moved, so the last reason is stale

    // `<seat>:<mode>:<fen4>` -- the mode decides the promotion rank AND whether Tetrarch can search
    // this game at all, so it travels with the position rather than being assumed.
    const i = payload.indexOf(':');
    const j = payload.indexOf(':', i + 1);
    const ourSeat = payload.slice(0, i);
    const mode = payload.slice(i + 1, j);
    const fen4 = payload.slice(j + 1);
    if (!fen4) return;
    // A position arriving mid-search used to be DROPPED, and `fourpc_last` had already been set to
    // the in-flight one -- so once the board settled on a position we skipped, nothing re-triggered
    // it and the panel sat there until the page was reloaded. Hold the newest instead and pick it up
    // when the current search returns. (Tetrarch is single-threaded and ignores `stop`, so the search
    // in flight genuinely cannot be cancelled -- queueing is the only correct answer.)
    // PAINT FIRST, ahead of both early returns. The dedupe below exists to avoid re-SEARCHING an
    // unchanged position, not to avoid redrawing it -- and anything that repaints the shared host
    // behind our back (a panel rebuild on the engine auto-switch, most obviously) leaves the 8x8
    // board showing with no way back, because the position it would need to react to is already the
    // one in `fourpc_last`. Rendering is synchronous and cheap; there is no reason to gate it.
    show_4pc_board(fen4, ourSeat);
    if (fourpc_busy) { fourpc_pending = payload; return; }
    if (fen4 === fourpc_last) return;
    fourpc_last = fen4;
    const turn = fen4[0];
    const ours = (turn === ourSeat);
    const seatName = FOURPC_SEAT_NAME[turn] || turn;
    // SCORE PERSPECTIVE, hoisted: in Teams, Tetrarch reports from the side-to-move's TEAM
    // (PROTOCOL.md) and the seat rotates every ply, so the raw number flips sign each move and the
    // same evaluation reads as +3.06 then -3.06. Normalised to YOUR team it means one thing all
    // game. Standard pairing is R+Y against B+G (RULES.md 2). Needed BEFORE the search so the
    // streamed info can use it too.
    // FFA IS NOT ZERO-SUM: the paranoid search (Tetrarch v8) scores every node in the ROOT seat's
    // own terms -- me against the other three -- and there is no negation that turns one seat's
    // outlook into another's. The score is shown as the mover's own, unflipped; the readout already
    // names whose turn it is.
    const team = (seat) => (seat === 'R' || seat === 'Y') ? 0 : 1;
    const flip = (mode !== 'ffa' && ourSeat !== '?' && team(turn) !== team(ourSeat)) ? -1 : 1;
    set_detection_status(i18n('panel.fourpc_detected', '4-player chess - {seat} to move',
        {seat: FOURPC_SEAT_NAME[turn] || turn}));
    if (!is_fourpc_engine()) {
        update_best_move(i18n('panel.fourpc_needs_engine',
            'Select the Tetrarch engine to analyse 4-player chess'));
        return;
    }
    fourpc_busy = true;
    // Mode is the one option that changes the RULES (promotion is the 8th rank in FFA, the 11th in
    // Teams), so it is pushed before the first search. Setup is deliberately NOT sent: every position
    // arrives as a full FEN4, which makes all five starting setups the same code path.
    // FFA SEARCHES TOO since Tetrarch v8: a paranoid formulation (root seat maximised, the other
    // three minimised) with its own net, selected by the engine's bundle the moment Mode is set.
    // MultiPV alongside it. Tetrarch declares MultiPV (spin 1-64) and emits one `info ... multipv N`
    // per line; the host already keys them by rank and returns them in order, so the whole feature
    // was one option away. Mode and Setup reset the board when they change and MultiPV does not, and
    // the host skips values that have not changed, so sending them together is safe.
    // The lines SHOWN, not effective_multipv(): that is the two-player width, raised to 20 for
    // Humanize and 2 for a playstyle, none of which runs here (autoplay plays res.bestmove and the
    // arrows and list stop at Multi Lines). Tetrarch splits the same movetime over every line it is
    // asked for, so the extra lines only cost the best one depth.
    request_remote_configure({Mode: mode || 'teams', MultiPV: Math.max(1, parseInt(config.multiple_lines) || 1)}).catch(() => {});
    toggle_calculating(true);
    native_send('analyse', {fen4, time: Math.max(200, config.compute_time || 1000)}, (info) => {
        // The host emits one frame per depth exactly like the two-player hosts, and the panel has
        // always had the rows for them -- 4PC simply never asked. Same NPS box, same score line.
        if (!info || fen4 !== fourpc_last) return;
        const npsEl = PANEL_ROOT.getElementById('nps');
        if (npsEl && Number.isFinite(info.nps) && info.nps > 0) npsEl.textContent = format_nps(info.nps);
        if ('mate' in info) {
            update_evaluation(i18n('panel.msg.mate_in', 'Checkmate in {n}', {n: flip * info.mate}));
        } else if (Number.isFinite(info.score) && Number.isFinite(info.depth)) {
            update_evaluation(i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}',
                {score: (flip * info.score / 100).toFixed(2), depth: info.depth}));
        }
        if (info.move) {
            update_best_move(i18n('panel.msg.fourpc_to_play', '{seat} to play, best move is {move}',
                {seat: seatName, move: info.move}));
        }
    })
        .then((res) => {
            fourpc_busy = false;
            fourpc_drain();
            if (fen4 !== fourpc_last) return;          // the board moved on while we searched
            const best = res && res.bestmove;
            // `0000` is UCI's null move -- Tetrarch returns it when the position has no move to make
            // (game over). It is not a move to play, and passing it on got it as far as the clicker.
            if (!best || best === '(none)' || best === '0000') {
                update_best_move(i18n('panel.no_move', 'No move'));
                return;
            }
            const line = res.lines && res.lines[0];
            // `flip` is the SCORE PERSPECTIVE set before the search: positive is good for you.
            toggle_calculating(false);
            update_best_move(i18n('panel.msg.fourpc_to_play', '{seat} to play, best move is {move}',
                {seat: seatName, move: best}));
            if (line && 'mate' in line) {
                update_evaluation(i18n('panel.msg.mate_in', 'Checkmate in {n}', {n: flip * line.mate}));
            } else if (line && Number.isFinite(line.score)) {
                update_evaluation(i18n('panel.msg.score_at_depth', 'Score: {score} at depth {depth}',
                    {score: (flip * line.score / 100).toFixed(2), depth: line.depth ?? 0}));
            }
            // NOT gated on config.eval_bar: that toggle governs the PAGE overlay, and the
            // normal path calls update_eval_bar unconditionally. Gating this one meant the
            // panel strip kept its default white/black instead of the two team colours.
            if (line) update_eval_bar_4pc(line, flip, ourSeat);
            // Help Mode draws the move instead of playing it, exactly as on an 8x8 board. The
            // renderer understands 14x14 now, so this is just a matter of asking for it.
            // One arrow per line, thickest and most saturated for the best -- the same convention
            // and the same palette the 8x8 board uses, so a four-player board reads the same way.
            // Deduped on the move: Tetrarch can return the same first move in two lines when they
            // transpose, and two arrows on one square is just a darker arrow.
            //
            // Built ONCE and used three times: the page board, the panel's own 14x14 board, and the
            // eval list under it. They were three different amounts of information about the same
            // search, which is what "the mini board does not show them" was.
            const arrows = fourpc_arrow_specs(res.lines, best);
            try { board4pc?.highlight(arrows); } catch (e) { /* board swapped away mid-search */ }
            render_alt_lines_4pc(res.lines, flip);
            if (config.help_mode) request_draw_hint(arrows);
            else request_clear_hint();
            // Manual Mode holds the move for a keypress on two-player boards; four-player ignored it
            if (ours && config.autoplay && !config.help_mode && !config.manual_mode) request_automove_4pc(best);
            else if (config.autoplay) {
                // "Autoplay does nothing in four-player chess" has been reported more than once, and
                // all three gates above are silent -- a skipped move looks exactly like a move that
                // was never searched. Name the gate that stopped it instead of guessing again.
                // `ourSeat` is '?' whenever the seat could not be read off the page, which makes
                // `ours` false for every position and autoplay dead for the whole game.
                request_console_log(`4PC autoplay skipped: yourSeat=${ourSeat} turnSeat=${turn} ` +
                    `yourTurn=${ours} helpMode=${!!config.help_mode} manualMode=${!!config.manual_mode}`);
            }
        })
        .catch((e) => {
            fourpc_busy = false;
            toggle_calculating(false);
            // Release the dedupe for the position that FAILED. It was claimed before the search, so
            // every later poll of the same board stopped at `fen4 === fourpc_last` and the position
            // was never searched again: on our turn the board cannot change until we move, so
            // Autoplay sat until the flag. The retry rate is bounded by the
            // fen poll (>= 1 s), not a loop. Only if no newer position has claimed it meanwhile.
            if (fourpc_last === fen4) fourpc_last = '';
            fourpc_drain();
            // Tetrarch is the ONE engine with nothing bundled behind it -- every other entry in the
            // dropdown either ships as WASM or degrades to one. So "host not found" here almost
            // always means it was never installed, and "Engine error" sent people looking for a bug
            // instead of the installer. Say what to do. Anything else carries the host's own reason, as
            // other engine errors do: a bare "Engine error" left "Tetrarch did not start under <python>:
            // <stderr>" in host-debug.log only.
            update_best_move(native_host_missing(e)
                ? err_line('MPH-E07')
                : err_line('MPH-E05', {detail: native_error_detail(e)}));
            console.warn('Mephisto: 4PC analyse failed', e);
        });
}

// Did this failure mean "the native host is not installed"? The worker phrases a missing host as
// "<label> native host unavailable (Specified native messaging host ... not found.)", and a port that
// dies before the first reply comes through as a closed port. Neither is distinguishable from a
// crashed host, which is fine: both answers are "run the installer".
function native_host_missing(e) {
    return /not found|unavailable|port closed|no such file/i.test(String(e?.message || e || ''));
}

// A host's error capped at 120 characters for the readout, the full text staying in the console. The
// END is kept as well as the start: Tetrarch's start failure is "Tetrarch did not start under <python>:
// <stderr lines>", and the reason (ModuleNotFoundError ...) is the last of them.
function native_error_detail(e) {
    const why = String(e?.message || e || '').replace(/^Native engine: /, '');
    return why.length <= 120 ? why : `${why.slice(0, 54)} ... ${why.slice(-61)}`;
}

// PUZZLE MODE PACING, and the rule that matters most: DO NOT MOVE TWICE INTO THE SAME POSITION.
//
// After our move the puzzle scripts the opponent's reply, and until that reply lands the board still
// shows the position we just moved from. A second move issued into it answers a question already
// answered -- on a graded puzzle that is a wrong answer, not a no-op. So the board CHANGING is the
// proof that the opponent moved, and it is the only proof accepted here. No time window: a timeout
// would just make the mistake take longer to arrive.
//
// Two independent flags, because they mean different things and conflating them broke this once:
//   paused  -- this call has already waited out the pre-move pause (the database path had its own)
//   checked -- this call has already passed the guard; the delayed continuation must not re-run it
//              and find the record it wrote itself.
// `retry` is the one legitimate repeat: watch_puzzle_move re-issues into an unchanged board because
// the puzzle click path is unverified and the first click may simply have missed.
let puzzle_last_sent = {key: null, at: 0};

function request_automove(move, think = null, manual = false, opts = {}) {
    // A HELD POSITION IS NOT THE GAME. While a pasted FEN, a panel-board move or a walked line owns
    // the panel, the move being asked for belongs to THAT position, and the page would click it onto
    // the live board anyway: the content script only checks the live board against its own last
    // push, which still matches. Seen as g2g3 played in place of Nf3 after walking two plies of the
    // engine line with autoplay on. This is the one funnel every move goes through, so one guard.
    if (setup_fen) {
        console.log('Mephisto: not sending', move, '-- the panel is on a held position, not the game');
        return;
    }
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
                puzzle_move_timer = null;   // fired: suspend must not take this for a move still pending
                // The fen and push key below are read at fire time, so a board that moved on during
                // the pause would send the old answer under the NEW key and pass the content guard:
                // the settled stale-answer bug through the engine path (PLAY-3).
                if (puzzle_key(last_eval.fen || '') !== asked) {
                    console.log('Puzzle: the board moved on during the pause -- not sending', move);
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
    // Is this a REAL move on our own turn, or a BLIND premove during the opponent's turn? The site
    // queues a blind premove (it won't appear in the move list until they move), so it must NOT be
    // verified/retried; an on-turn move must be. The popup is authoritative here -- decide from the
    // position's side-to-move (== our colour) rather than letting the content-script re-derive the
    // turn from fragile DOM highlights (which throws on e.g. the lichess analysis board, silently
    // skipping verification). last_eval.fen is the current position (on_new_pos ran before this).
    const our = (our_side() === 'white') ? 'w' : 'b';
    const verify = (last_eval.fen?.split(' ')[1] === our);
    const deselect = safe_deselect_square(last_eval.fen, move);
    // Read the think/move timing FRESH from storage on every move (the options page shares this
    // localStorage), so editing the sliders mid-game applies to the next move -- not the snapshot
    // taken when the panel/config first loaded. `?? config.x` keeps the loaded value if unset.
    const timing = fresh_timing(move_situation(last_eval.fen, move));
    // Session stats count the move HERE, at the one funnel every move of ours goes through, and
    // count the time it really took: the search since our turn began, plus the delay still to come
    // (the pacing modes' explicit think when there was one, the configured think when there was not).
    //
    // ON-TURN MOVES ONLY (`verify`). A blind premove is queued during the OPPONENT's turn and fires
    // the instant they move, so the think attached to it is not a wait anybody had -- counting it
    // would drag the session average toward a number no move ever took.
    // MEASURED, not configured: the search so far (since our turn showed up) plus the delay still to
    // come. It used to be the configured think alone, so "0.4s avg" sat beside moves that took 0.9 s
    // and a think of 0 read "0.0s" (3.1.321 audit F10). With no turn start seen it is the delay alone.
    const delay = (think != null) ? think : timing.think_time;
    const searched = our_turn_at ? Math.max(0, Date.now() - our_turn_at) : 0;
    // once per position: a re-send of the same position's move is not another move (PLAY-3)
    if (verify && session_counted_fen !== last_eval.fen) {
        session_counted_fen = last_eval.fen;
        session_note_move(Number.isFinite(delay) ? searched + delay : (searched || delay));
    }
    const message = (config.puzzle_mode)
        // Puzzle Mode ships the move as a one-element `pv` purely because the content-script's
        // puzzle branch takes that shape. It is ONE move: Puzzle Mode used to auto-play the engine's
        // whole line without going back to the engine, and every move after the first was the tail of
        // a single short search -- unsearched moves that threw away won puzzles. Every move it plays
        // is now a move it actually searched.
        // `forPush` is the scrape this move was computed from. The content script refuses to click
        // when the live board no longer matches it -- the check it already made, but against the
        // right reference: its own last push can have moved on to a position this panel never
        // accepted, which is how a stale answer reached a live board.
        ? {automove: true, pv: [move], deselect, verify, timing, manual, forPush: analysed_push_key}
        : {automove: true, move, deselect, verify, think, timing, manual, forPush: analysed_push_key};
    send_to_active_tab(message);
}

// Queue two forced premoves back-to-back in ONE click session. Both are blind (opponent to move), so
// verify=false; they must ship in a single message because the content-script's `moving` guard drops a
// second automove that arrives while the first is still clicking.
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

// One white-share value per ply of the current game, for the history strip beside the eval bar.
// Indexed by ply so the constant re-analysis of a single position overwrites its own slot instead of
// appending -- without that the strip would grow by a band per engine info line.
let eval_history = [];
let eval_history_game = null; // the startFen this history belongs to; a new game resets it
let eval_history_side = null; // the side we played while it was recorded, for the session fold

// --- Game phases (lichess's Divider, ported) ----------------------------------------------------
// Opening / middlegame / endgame boundaries for the eval graph, computed exactly the way lichess
// does it so the dividers land where a lichess user expects. Ported from scalachess Divider.scala:
//
//   midgame = first position where  majorsAndMinors <= 10  OR  backrankSparse  OR  mixedness > 150
//   endgame = first position where  majorsAndMinors <= 6   (only looked for once a midgame exists)
//   the midgame marker is dropped if it does not actually precede the endgame one
//
// `mixedness` sums a positional score over the 49 overlapping 2x2 regions of the board (a 7x7 grid
// of them). Worth stating because the obvious reading is 3x3: the source builds them from the
// bitboard constant 0x0303, which is a 2x2 block, and the score table below bottoms out at 4 pieces
// per region -- which only makes sense for 4 squares.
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
            if (i > 0) {
                const m = moves[i - 1];
                c.move({from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]});
            }
            const {majorsMinors, backrankSparse, mixedness} = phase_metrics(c);
            if (out.mid === null
                && (majorsMinors <= PHASE_MIDGAME_PIECES || backrankSparse
                    || mixedness > PHASE_MIXEDNESS_THRESHOLD)) {
                out.mid = i;
            }
            // lichess only starts looking for the endgame once a midgame was found
            if (out.mid !== null && out.end === null && majorsMinors <= PHASE_ENDGAME_PIECES) {
                out.end = i;
            }
        }
        // a midgame marker that doesn't precede the endgame one is dropped, as in Divider.apply
        if (out.mid !== null && out.end !== null && !(out.mid < out.end)) out.mid = null;
    } catch (e) {
        return {mid: null, end: null}; // variant fen chess.js can't replay -- no dividers, no error
    }
    phase_cache = {key, value: out};
    return out;
}

function record_eval_history(frac) {
    // Recorded for EITHER reader. Live Stats derives its accuracy from this same array, so gating
    // the recording on the graph's own toggle left the strip with nothing to read and looking broken.
    // One number per ply either way -- there is nothing to save by not recording it.
    // EVERY READER, not two of them. Move Classification and the Opponent Mistake Alert grade from
    // this same array, so with the graph and the strip both off nothing was ever recorded and
    // nothing was ever graded -- the badge simply never appeared, on any move, with its own toggle
    // on. (The comment below already records this mistake being made once, for the strip.)
    // `session_stats` is in this gate for the reason the comment above records happening twice
    // already: its accuracy is derived from THIS array, so with only that switch on nothing was ever
    // recorded and the session line simply never grew an accuracy -- a feature that looks broken
    // with its own toggle on. It is not in classifier_wanted() on purpose: the accuracy comes from
    // the eval history alone, and the classifier is a much heavier thing to start for it.
    // Humanize's target accuracy steers by this same array, so it records too while one is set.
    if ((!config.eval_history && !config.session_stats && !classifier_wanted()
         && !(config.humanize && humanize_target()))
        || typeof frac !== 'number') return;
    // premove_tracker is the one place the CURRENT position's startFen + move list are kept
    // (on_new_pos sets it unconditionally, whether or not Premove is on). last_eval carries neither.
    const startFen = premove_tracker.startFen || '';
    // the per-ply facts belong to the same game as the history
    if (eval_history_game !== startFen) { eval_history_game = startFen; eval_history = []; eval_seen = []; ply_facts = []; }
    const moves = premove_tracker.moves || '';
    const ply = moves ? moves.trim().split(/\s+/).filter(Boolean).length : 0;
    if (ply > 512) return;                        // absurd move list -- don't grow without bound
    // Gaps are filled with a COPY of the last value so the graph stays a curve -- but a copy is not
    // a measurement, and grading a move against one invents a swing that never happened (seen live:
    // the move that WON a queen was charged as a blunder, because the ply before it was a filler).
    // eval_seen marks which plies were actually evaluated; only those get graded.
    while (eval_history.length < ply) {
        eval_seen[eval_history.length] = false;
        eval_history.push(eval_history[eval_history.length - 1] ?? 0.5);
    }
    eval_history[ply] = frac;
    eval_seen[ply] = true;
    eval_history_side = our_side();
    if (eval_history.length > ply + 1) eval_history.length = ply + 1; // a takeback truncates
    if (eval_seen.length > ply + 1) eval_seen.length = ply + 1;
    // ...and what the ENGINE saw here, which is what makes the move that leaves this position
    // classifiable: its rank among the lines, and how much better it was than the second choice.
    if (last_eval.fen && Array.isArray(last_eval.lines)) {
        const lines = last_eval.lines
            .filter(l => l && l.move && (typeof l.score === 'number' || typeof l.mate === 'number'))
            .map(l => ({move: l.move,
                        score: typeof l.score === 'number' ? l.score : (l.mate > 0 ? 100000 : -100000),
                        mate: typeof l.mate === 'number' ? l.mate : undefined}));
        // KEEP THE FULLEST SNAPSHOT, never the newest. The engine rebuilds its line array at the top
        // of every depth iteration with pv 1 alone, so a snapshot taken at that instant shows ONE
        // line -- and one line is exactly how a forced position looks. Taken naively, every move of
        // a normal game graded as Forced (seen live, the whole strip read "4="). The count for a
        // position only ever grows, so keeping the maximum is both correct and self-healing.
        const prev = ply_facts[ply];
        const fresh = !prev || prev.fen !== last_eval.fen;
        const fuller = fresh || lines.length >= prev.lines.length;
        const depth = Number(last_eval.lines?.[0]?.depth) || 0;
        // THE FIRST FRAME PAST THE FLOOR, kept for good. Grading compares two positions, and live
        // each one is searched for however long it happens to get -- one gets 12 plies, the next 26
        // because you sat on it. Comparing those two charges the mover for the ENGINE changing its
        // mind, so the pair used to be refused instead (see CLASSIFY_DEPTH_SLACK), which is why a
        // move went ungraded on a board with every switch on. Both positions now have a reading
        // taken at the same shallow depth, so the pair is comparable whatever happened afterwards.
        const ref = (!fresh && prev.ref) ? prev.ref
                  : (depth >= CLASSIFY_MIN_DEPTH ? {frac, depth} : null);
        // AND THE TABLEBASE'S VERDICT, when this position had one. It is what makes a proved
        // conversion gradeable at all: the engine's centipawns say a rook was thrown away, the
        // tablebase says the win was held, and only one of those is a fact.
        const tb = (tablebase_data && tablebase_data.fen === last_eval.fen) ? tablebase_data.category : null;
        if (lines.length && fuller) ply_facts[ply] = {fen: last_eval.fen, turn, lines, depth, ref, tb};
    }
    if (ply_facts.length > ply + 1) ply_facts.length = ply + 1;
}

// EVERY MOVE OF THIS GAME, GRADED, by the same rules the Game Review uses -- one classifier, in
// src/scripts/classify-core.js, so a move the strip calls a Mistake cannot come back an Excellent
// in the report afterwards. What the panel already had: the win% of every position (eval_history)
// and the engine's lines for each (ply_facts). What it needed: the board itself, replayed once,
// for the two facts a score cannot carry -- whether the move was forced, and whether it gave up
// material to be Brilliant.
//
// Book is deliberately always false here: the review knows it from the bundled opening table,
// which the panel does not load (it is a page-weight cost on every chess page for a label). A
// book move therefore reads as what it also is -- Best, or Excellent.
let eval_seen = [];      // per ply: was this position actually evaluated, or is it filler?
let ply_facts = [];      // per ply: the position and the engine's lines AS PLAYED FROM
let last_logged_class = [];   // so the trace prints a verdict once, not once per frame
// A verdict is only as good as the two searches behind it. 10 plies is the floor for a grade
// (CLASSIFY_MIN_DEPTH); the opponent alert waits for 14 (OPP_ALERT_MIN_DEPTH); 4 plies of slack lets a normal live game grade while refusing the pairs
// that differ enough for the engine to have changed its mind.
const CLASSIFY_MIN_DEPTH = 10, CLASSIFY_DEPTH_SLACK = 4;
let move_classes = [];   // per ply: the class of the move played there
let move_class_key = '';

// The classifier is not shipped on every page (about 11KB, for six opt-in features). Ask the worker to
// inject it the first time something needs it; until it lands, grading simply produces nothing,
// which is exactly how these features behave before the first evaluation anyway.
let classifier_asked = false;
function classifier_wanted() {
    // `refute` grades your last move to decide whether to draw its punishment, and `game_log`
    // writes the eval of every ply into the exported PGN -- both read the same recorded history
    // that this gate controls. Left out, each looked broken with its own switch on: nothing was
    // ever recorded, so nothing was ever graded and every eval comment came out empty.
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

// The five tablebase verdicts, as a scale, so two of them can be compared. A child position is
// scored for the side to move THERE, which is the opponent -- so it is negated to read it from the
// mover's side, exactly as the tablebase's own move ordering does.
const TB_RESULT_VALUE = {win: 2, 'cursed-win': 1, draw: 0, 'blessed-loss': -1, loss: -2};
// The verdicts a proved result is allowed to overrule. `book` and `forced` are facts of their own,
// and the good grades need no help. `miss` too: classify() returns it before mistake/blunder when
// the position was winning, which a tablebase win nearly always reads as, so the override never
// reached the case it was written for.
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
    // The tablebase verdicts and the mate flags belong in the key too: both arrive on a later frame
    // than the reference (a tablebase probe takes up to 4 s, a 7-man position passes depth 10 in
    // milliseconds), and both change the grade -- the "result held" override never reached the move
    // on screen.
    const key = `${startFen}|${moves.join(' ')}|${eval_history.length}|${ply_facts.length}`
        + `|${eval_seen.filter(Boolean).length}|${ply_facts.filter(f => f && f.ref).length}`
        + `|${ply_facts.map(f => (f?.tb || '') + (typeof f?.lines?.[0]?.mate === 'number' ? '#' : '')).join(',')}`;
    if (key === move_class_key) return move_classes;
    move_class_key = key;
    move_classes = [];
    try {
        const board = new Chess(config.variant || 'chess', startFen || undefined);
        // A PLY'S FACTS COUNT ONLY FOR THE POSITION THEY WERE TAKEN IN. Plies below the first one
        // recorded can still hold the previous game's readings (a game opened mid-way from the same
        // start), and those graded the new game's moves -- 1.d4 came back from 1.e4's numbers, a
        // made-up blunder with a Refute line under it. Placement and side
        // to move are the identity; a transposition into the same position is the same reading.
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
            // win% is stored white-relative; every input below is from the MOVER's side, exactly
            // as the review computes it -- get this backwards and every black move is a blunder
            const wpAt = (ply) => {
                const r = factsAt(ply)?.ref;
                const f = r ? r.frac : eval_history[ply];
                if (typeof f !== 'number' || (!r && eval_seen[ply] === false)) return null;
                return (white ? f : 1 - f) * 100;
            };
            const winBefore = wpAt(i), winAfter = wpAt(i + 1);
            // TWO EVALS ARE ONLY COMPARABLE AT COMPARABLE DEPTH. Live, each position is searched
            // for as long as it happens to get; a shallow "before" against a deep "after" charges
            // the mover for the ENGINE changing its mind (seen in the trace: the engine's own top
            // move came back a blunder, 70.5 -> 29.5). The review never hits this because it
            // searches every position to the same budget. Ungraded beats wrongly graded.
            // Reference depths where both plies have one -- they are first-crossings of the same
            // floor, so they sit within a ply or two of each other by construction, and the pair is
            // comparable however deep either search ran on afterwards. Falls back to the final
            // depths (and the old slack) for a position recorded before the reference existed.
            const dBefore = factsAt(i)?.ref?.depth || factsAt(i)?.depth || 0;
            const dAfter = factsAt(i + 1)?.ref?.depth || factsAt(i + 1)?.depth || 0;
            // A FORCED MATE IS NOT A DEPTH-DEPENDENT OPINION. On a mate in one the engine runs
            // through every depth in a millisecond, so the first frame the panel sees past the floor
            // is already depth 245 -- and against the 25 plies of the position before, the pair
            // was refused: 2.g4?? next to Qh4# went ungraded and Refute drew nothing (3.1.321
            // audit). A mate on either side is the same fact at any depth past the floor.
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
            // FORCED IS A FACT ABOUT THE BOARD, not about how many lines the engine happened to
            // have sent. The review infers it from the line count because it never replays the
            // game; the panel is replaying anyway, so it can just count the legal moves -- and
            // must, because the panel's line array routinely holds one line mid-iteration, which
            // graded an entire normal game as Forced (seen live: the strip read "4=").
            const onlyMove = board.moves().length === 1;
            // the sacrifice replay is the expensive part: only ask where the answer could matter
            const sacrifice = (winBefore != null && winAfter != null && !onlyMove
                               && winAfter >= 50 && winBefore < 90 && Math.max(0, winBefore - winAfter) < 2)
                ? C.sacrificesMaterial(Chess, config.variant || 'chess', fen, uci) : false;
            move_classes[i] = (winBefore == null || winAfter == null || !comparable) ? null
                : C.classify({winBefore, winAfter, rank, onlyMove, isBook: false, secondWin, sacrifice,
                              isRecapture: !!(prev && prev.captured && prev.to === uci.slice(2, 4) && board.get(uci.slice(2, 4)))});
            // A SOLVED POSITION IS NOT A MATTER OF OPINION. At seven men or fewer the tablebase
            // knows the result, and a move that holds it cannot be a mistake however the engine's
            // number moved -- the conversion that wins a K+P ending by giving up a rook reads as a
            // -900 blunder and is the only move that wins. Reported from a real game: Rxg5+, the
            // tablebase's own first choice, graded a blunder.
            //
            // It only ever REMOVES a negative verdict. Grading a move badly because the tablebase
            // says the result got worse would need the same care about depth and comparability that
            // the rest of this function spends, and it is not what went wrong.
            if (move_classes[i] && tb_held_the_result(factsAt(i)?.tb, factsAt(i + 1)?.tb)
                && TB_OVERRIDABLE.has(move_classes[i])) {
                // the FEN's own move number: list parity is wrong for a game that starts with Black or mid-game
                console.log(`Classify: ${fen.split(' ')[5]}${white ? '.' : '...'} ${uci} was `
                    + `${move_classes[i]} by the engine's number, but the tablebase says the result `
                    + `held (${ply_facts[i].tb} -> ${ply_facts[i + 1].tb}) -- grading it best`);
                move_classes[i] = 'best';
            }
            // One line per verdict, with the numbers behind it -- the same courtesy the tablebase and
            // the book get. A verdict nobody can check is a verdict nobody can report a fault in.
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
        // a variant chess.js cannot replay just means no classes this game, never a broken panel
    }
    return move_classes;
}

// The panel's look-and-place lives in the page, with the geometry, because it is per site. These
// two are the whole channel: a direct call in the isolated world the panel already shares with the
// content script (see send_to_active_tab for why that is a call and not a message).
function read_panel_style() {
    if (!IS_CONTENT_SCRIPT) return null;
    try { return self.MephistoContent?.handle({panelStyleRead: true}) || null; } catch (e) { return null; }
}
function send_panel_style(style) {
    send_to_active_tab({panelStyle: style});
}
// The content script changes the dock on its own when a title-bar drag undocks the panel; the
// select must follow, or it shows Right while the panel floats.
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

// Board turn badge: driven by the panel's authoritative side-to-move (the parsed FEN's turn field),
// NOT the raw scrape -- so it shows the same side the engine is actually analysing. Always on while
// a position is detected (no config gate); cleared when detection is lost or the panel closes.
function update_turn_badge(fen) {
    const t = (typeof fen === 'string') ? fen.split(' ')[1] : null;
    if (t === 'w' || t === 'b') set_turn_switch(t); // header king switch (the on-board pill was removed)
}

// Reflect the current side to move on the header king-switch (thumb left = White, right = Black).
function set_turn_switch(turn) {
    const el = PANEL_ROOT.getElementById('qs_turn_switch');
    if (!el) return;
    const black = turn === 'b';
    el.classList.toggle('black', black);
    const thumb = el.querySelector('.turn-thumb');
    if (thumb) thumb.innerHTML = black ? '&#9818;' : '&#9812;'; // ♚ / ♔
    const side = PANEL_ROOT.getElementById('qs_turn_side');
    if (side) {
        side.textContent = black
            ? i18n('panel.black_to_move', 'Black to move')
            : i18n('panel.white_to_move', 'White to move');
    }
}
// The caption is translated HERE, not by a data-i18n on the span: MephistoI18n.apply rewrote it to
// "White to move" with Black to move, on a language change and on every non-English panel rebuild of
// a held position, and a user trusting the caption flipped the analysis to the wrong side (audit
// 3.1.335 POPUPHTML-2, the same trap as OPT-6). The thumb's class holds the side shown.
function repaint_turn_switch() {
    const el = PANEL_ROOT.getElementById('qs_turn_switch');
    if (el) set_turn_switch(el.classList.contains('black') ? 'b' : 'w');
}


// ask the content-script to read the variant off the current game page; cb(variant | null)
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
    chrome.tabs.query({active: true, currentWindow: true}, tabs => (tabs[0] && tabs[0].id) && ask(tabs[0].id));
}

// fairy-only variants -- everything a mainline engine can't play. Chess960 is NOT here (mainline
// Stockfish plays it via UCI_Chess960), so detecting it must not force the Fairy engine.
function needs_fairy_engine(v) {
    return v && v !== 'chess' && v !== 'fischerandom';
}

// Is a native host actually installed? Open a throwaway port to it and `ping`; any reply means
// installed, a 'fatal'/disconnect means not. ~1s cap. uci-native-host.py answers without launching
// its engine.
function native_host_available(portName) {
    return native_host_probe(portName).then(Boolean);
}
// THE HOST IS A COPY. The installer copies each host out of the extension
// folder and Chrome runs that copy, so updating the extension never updates a host: the host fixes
// of 3.1.328-3.1.330 (supersession frames, engine relaunch, BOM path files) never reached installs
// made before them, and the dot showed those hosts healthy. Every host now reports its `protocol` in
// the ping; below this, or none (any host from before the field), it is out of date. Bump together
// with HOST_PROTOCOL in every native-host/*-host.py: the installer copies them all in one run, so one
// number covers them, and the suite pins that they agree. 2 = 3.1.332: the Tetrarch host discards an
// abandoned search, orders configure/analyse on one worker and turns `search failed` into an error
// frame review-4pc.js relies on; a 3.1.331 copy (protocol 1) still desyncs.
const NATIVE_HOST_PROTOCOL = 2;
const native_host_outdated = (frame) => !(Number(frame && frame.protocol) >= NATIVE_HOST_PROTOCOL);
// The setup step for this OS, never the installer script's name: Windows has no script for the engine
// hosts. Never throws, like i18n().
function native_setup_hint() {
    try { return MephistoI18n.nativeSetup(); } catch (e) { return 'run the native-host installer once (see the README)'; }
}
// ...and for a host that is out of date (audit 3.1.330 follow-up L51: "re-run the installer" named
// nothing on Windows).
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

// Which Fairy engine to switch to on variant detect: the LOCAL (native) full-power Fairy whenever its
// host is installed (probed directly, so it's preferred even from a WASM engine), else the bundled
// WASM Fairy so variant detection still works with zero setup.
async function preferred_fairy_engine() {
    return (await native_host_available('fairy-native')) ? 'fairy-native' : 'fairy-stockfish-14-nnue';
}

// apply a detected variant: set it AND switch to the Fairy engine when the variant requires it.
// Without the engine switch, detection was a no-op on a mainline Stockfish -- the variant was saved
// but the engine analysed the board as standard chess.
async function apply_detected_variant(v) {
    MephistoConfig.set('variant', JSON.stringify(v));
    // switch to Fairy only if not already on one (native or WASM) -- don't downgrade native->WASM
    if (needs_fairy_engine(v) && !FAIRY_ENGINES.includes(config.engine)) {
        // ...and remember what was loaded, so the next standard game gets it back instead of
        // being played by the (much weaker at standard chess) variant engine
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
    // Only an OPEN panel is rebuilt. This runs 0.5-1.5 s after the panel opened, and in-page the
    // reload is reopenPanel, which OPENS a closed panel: closing it or pressing Panic in that window
    // brought it straight back. The settings above are saved either way, so
    // the next open gets the variant and its engine.
    if (PANEL_BOOTED) panel_reload();
}

// Auto-detect the variant on a chess.com / lichess variant GAME page so it just works -- apply the
// detected variant (switching to Fairy when needed) without the user picking engine + variant by
// hand. Runs at most once per game URL (sessionStorage guard) so a manual change afterwards is
// respected and there's no reload loop.
function maybe_autodetect_variant() {
    request_detect_variant((v, href, stated) => {
        if (!v || !href) return;
        // only AUTO-apply where the page STATES its variant: chess.com /variants/ URLs and a lichess
        // game's own header. Lichess used to be left to the Detect button entirely, so an Atomic or
        // Racing Kings game was analysed -- and autoplayed -- as standard chess with nothing on
        // screen to say so (six of eight variants, 3.1.319 audit). Any other lichess page is still a
        // guess and still waits for the button.
        if (!stated && !/\/variants\//.test(href)) return;
        // already correct: right variant AND (no Fairy needed, or already on some Fairy engine).
        // (Which Fairy engine - native vs WASM - is resolved by an async probe inside apply.)
        if (config.variant === v && (!needs_fairy_engine(v) || FAIRY_ENGINES.includes(config.engine))) return;
        // NOT THE SITE'S STORAGE. In the floating panel this file is a content script, and an isolated
        // world shares the page's sessionStorage, so the guard left `mephisto.autodetected:<url>` for
        // any page script to find. There the guard is a Set: this script is
        // loaded once per document and a panel reload (reopenPanel) keeps it. The toolbar popup is an
        // extension page that reloads itself, so it keeps sessionStorage, which is the extension's own.
        if (IS_CONTENT_SCRIPT) {
            if (autodetected_urls.has(href)) return;
            autodetected_urls.add(href);
        } else {
            const key = 'mephisto.autodetected:' + href;
            try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch (e) { /* */ }
        }
        console.log('Mephisto: auto-detected variant', v, '-> applying (was', config.variant + '/' + config.engine + ')');
        // after start-up has finished: applying rebuilds the panel, and doing that from inside the
        // panel's own (async) init tore the board out from under the lines that follow this call.
        // ponytail: a fixed 500 ms, init has no "done" signal to wait on; add one if this ever races
        // NO SEARCH ON THE OLD RULES MEANWHILE. Those 500 ms were long enough for the standard engine
        // to answer a Racing Kings position with a check (illegal there), which the panel refused and
        // logged as a re-sync (3.1.321 audit). The reload re-reads the position on the right engine.
        variant_switch_pending = true;
        abandon_search();
        setTimeout(() => apply_detected_variant(v), 500);
    });
}
let variant_switch_pending = false;   // a detected variant is about to reload the panel (see above)
const autodetected_urls = new Set();  // the in-page once-per-URL guard (see above)

// Options-page changes reaching a LIVE panel.
//
// MephistoConfig keeps its own cache fresh via chrome.storage.onChanged, but `config` here is a
// SNAPSHOT taken once at init, and push_config() ships that snapshot to the content script. So a
// setting flipped on the options page updated storage, and nothing else: the panel kept its old
// value and the content script kept being told the old value. Background Play was the visible
// casualty -- you turned it on and moves carried on deferring -- but every options-page setting had
// it, including Endgame Tablebase and Search Time.
//
// Only settings that are safe to change mid-session are applied. Engine, variant, threads and memory
// need a full engine re-init, which is a panel rebuild; those are deliberately left to the existing
// reload path rather than half-applied under a running search.
const LIVE_CONFIG_KEYS = [
    'language',   // missing from this list, the reload branch in the listener never ran
    'autoplay', 'premove', 'ponder', 'tablebase', 'background_play', 'hide_opponent',
    // read by the content script from the snapshot this panel pushes, and by nothing else: left out
    // of this list, switching Grind Mode OFF on the Settings page did not stop the next game
    'grind_mode', 'grind_delay', 'accept_rematch', 'streamer_alert', 'puzzle_capture', 'puzzle_capture_cdp',
    'python_autoplay_backend', // content-script-only too: Settings-only switch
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
    // the new panel-side features: all display or pacing decisions the panel makes per move, so a
    // change on the settings page has to reach an open panel rather than waiting for a reopen
    'refute', 'second_opinion', 'human_error', 'opp_prep', 'game_log',
    'mirror_ratio', 'time_trouble', 'time_trouble_at',
    'maia2_self_elo', 'maia2_oppo_elo', 'maia3_elo', 'rodent_personality',
    'analysis_limit', 'analysis_limit_mode',
    'arrow_opacity', 'arrow_rank', 'arrow_labels', 'arrow_eval_side', 'user_arrow_evals', 'user_arrow_replies', 'move_notation', 'forced_lines', 'pv_walk', 'pv_walk_limit',
    'premove_plies', 'move_time', 'move_reason',
    'material_balance', 'square_heatmap',
    ...ARROW_COLOR_KEYS, 'arrow_palette', // repaint on the next frame, no reload
    'think_time', 'elo', 'opp_alert', 'theme',
    // toggling the trace has to take effect on the session you are already debugging
    'verbose_log', 'fourpc_mode', 'puzzle_auto_next',
    'drag_moves',
    // not a behaviour key: the listener reads the bindings fresh on every keypress, so the KEY works
    // the moment it is saved. This is so the hints beside the toggles and on the title bar stop
    // advertising the old one while it does.
    'hotkeys',
];

let resync_after_config_change = false;

// AN ENGINE THAT GOES QUIET USED TO BE FOREVER. The drop guard above (pending_stops) waits for a
// bestmove that a stopped search owes -- and its deadline only gets a chance to run when a frame
// ARRIVES, so silence never clears it. Reported from a live game as
// `search active owed=1 last-frame=2238ms go=go infinite`: the panel holding a debt, dropping
// everything, with a search it believed was running and an engine that was not answering. The
// scores and speed on screen are the last ones from before it went quiet, so nothing looks wrong.
// A search with no frames for this long is not thinking, it is gone.
const ENGINE_SILENT_MS = 4000;
const REVIVE_GAP_MS = 8000;    // never faster than this, so a revive cannot become a loop
let last_revive_at = 0;
let revive_attempts = 0;

// A CONVERGED SEARCH IS SILENT TOO, and that is not the same as a dead one. With Autoplay off (also
// Help Mode, Manual Mode, and a snapped position nobody is playing) the search is `go infinite`, so
// `search_active` stays true for as long as the panel is open -- and an engine that has proved a
// mate, or simply has nothing new to say about a quiet position, stops emitting frames. Silence
// alone therefore meant "dead": the watchdog restarted the search every few seconds and REBUILT the
// engine every second attempt, which is the panel sitting on its loading bar with Autoplay off.
// Reported with screen capture on, where it is worst -- a captured position never changes, so
// nothing else ever re-drives the search and the loop is the only thing happening.
//
// So ask before concluding. `isready` is answered by a live engine EVEN MID-SEARCH (it is handled on
// the input thread, and a wedged command thread answering nothing is exactly the tell that found the
// preamble deadlock). Any reply at all refreshes last_info_at, so a live engine stands the watchdog
// down without this function needing to hear the answer itself.
let engine_probe_at = 0;
// A LOADING ENGINE IS NOT A SILENT ONE. last_info_at survives a closed panel, so a reopen whose engine
// took more than a few seconds to load (a cold offscreen document, a big net) read as dead at once:
// the revive wrote off the owed stop and re-sent the search, the queued `go`, `stop`, `go` reached the
// engine together, and the first search's near-zero-depth bestmove was played (audit 3.1.328
// ENGINE-1). The grace is bounded so a load that hangs is still rebuilt.
let engine_loading_since = 0;
const ENGINE_LOAD_GRACE_MS = 60000;   // chosen, not measured: well past a cold 98 MB net read
function revive_if_engine_silent() {
    if (!PANEL_BOOTED || !search_active) return;
    if (engine_loading_since && Date.now() - engine_loading_since < ENGINE_LOAD_GRACE_MS) return;
    if (!last_info_at || Date.now() - last_info_at < ENGINE_SILENT_MS) return;
    if (Date.now() - last_revive_at < REVIVE_GAP_MS) return;
    // One probe per silence, and only where there is something to probe: send_engine_uci is a no-op
    // for a native host (it takes its work through request_remote_analyse), so those keep the old
    // behaviour rather than waiting on an answer that can never come.
    if (!is_remote() && Date.now() - engine_probe_at > ENGINE_SILENT_MS) {
        engine_probe_at = Date.now();
        send_engine_uci('isready');
        return;   // give it one tick to answer before declaring it dead
    }
    last_revive_at = Date.now();
    revive_attempts++;
    console.warn(`Mephisto: no engine frame for ${Date.now() - last_info_at}ms during a search `
                 + `(attempt ${revive_attempts}) -- reviving`);
    set_idle_reason(i18n('panel.msg.engine_quiet', 'The engine went quiet - restarting the search.'));
    abandon_search();
    pending_stops = 0;      // AFTER abandon_search, which charges one: nothing will ever pay these
    last_eval.fen = '';
    // First try costs nothing: ask the page where the board is and search again. If it is still
    // silent after that, the engine itself is gone (its host can be torn down underneath us), and
    // only a rebuild brings it back.
    if (revive_attempts >= 2) {
        revive_attempts = 0;
        console.warn('Mephisto: still silent -- rebuilding the engine');
        try { initialize_engine(); } catch (e) { console.warn('Mephisto: engine rebuild failed', e); }
        // A held setup position is OURS to restart -- no scrape will ever re-drive it (the handler
        // drops fenresponses while setup_fen is held). Safe to issue while the rebuild is still
        // loading: the host queues in order and initialize_engine now stops the queued search
        // before its ucinewgame preamble, then re-drives last_eval.fen behind it.
        if (setup_fen) on_new_pos(setup_fen, setup_fen, '');
        return;
    }
    fen_request_inflight = false;
    // Same reason as above: with a setup position held, asking the page is a no-op by design --
    // re-drive the position the panel owns instead.
    if (setup_fen) { on_new_pos(setup_fen, setup_fen, ''); return; }
    request_fen();
}
setInterval(revive_if_engine_silent, 2000);

// AN EXTENSION RELOAD ORPHANS THE IN-PAGE PANEL TOO. One-click Update, Roll back, Finish and a
// chrome://extensions reload all cut this content-script world off from the worker: chrome.runtime.id
// goes undefined and every engine line, click and setting write throws "Extension context
// invalidated" into a catch that reads it as a sleeping worker. The panel stayed up, cycled "The
// engine went quiet" through rebuilds that could never land, and dropped every setting changed in it,
// without ever saying to reload (audit 3.1.330 STUBS-4 = SWALLOW-5). Closing it as the X button does
// stops all of that; the reload line is pinned so nothing later overwrites it. The toolbar popup page
// needs none of this: the reload closes it.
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

// A REMOVED KEY MEANS "BACK TO THE DEFAULT", and Restore Defaults and Import both work by removing.
// The live path below can only adopt a value it is handed, so an open panel kept playing on the old
// settings while the page said they were reset. The defaults live in the boot path, so go through
// it. Removals arrive as one storage event per key, hence the wait: one rebuild, not one per key.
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
            // THE LOOK IS BUILT ONCE, when the panel opens: the piece set and board are baked into
            // the board it constructs, and the dark class is set at init. A change on the Appearance
            // page did nothing to an open panel until it was closed and reopened by hand. Rebuild it
            // -- the position is re-read from the page, exactly as after an engine change.
            if (['pieces', 'board', 'coordinates', 'theme'].some(k => k in changes
                    && changes[k].newValue !== changes[k].oldValue)) {
                return panel_reload();
            }
            let touched = false;
            for (const key of LIVE_CONFIG_KEYS) {
                if (!(key in changes)) continue;
                // HOTKEYS ARE NOT A PANEL VALUE. The bindings are read fresh from MephistoConfig on
                // every keypress, so nothing here has to adopt them -- only the hints need redrawing.
                // Handled before the parse below on purpose: "Reset hotkeys to defaults" REMOVES the
                // key, so newValue is undefined, and JSON.parse would throw and skip the reset --
                // leaving the panel advertising the custom keys it no longer has.
                if (key === 'hotkeys') { annotate_hotkey_labels(); continue; }
                if (changes[key].newValue === undefined) { reload_after_reset(); continue; }
                let value;
                try { value = JSON.parse(changes[key].newValue); } catch (e) { continue; }
                if (value === undefined || value === config[key]) continue;
                config[key] = value;
                touched = true;
                // The boot path clamps this; without the same clamp HERE, a typed 50 on the
                // options page ran an open panel at maxPlies 51 while a reloaded one ran at 5.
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
                // one overlay message carries the bar, the graph and the stats strip: clear all
                // three and let the next evaluation redraw whichever are still switched on
                if (key === 'eval_bar' || key === 'eval_history' || key === 'live_stats') request_clear_eval_bar();
                if (key === 'variant') update_playstyle_row();
                // the width the engine is asked for, as the panel's own Lines stepper and Humanize
                // switch do: only stored, it reached the engine at the next position
                if (key === 'multiple_lines' || key === 'humanize' || key === 'playstyle') search_again_at_new_width();
                if (key === 'live_stats' || key === 'live_classify' || key === 'class_on_board'
                    || key === 'opp_alert') ensure_classifier();
                if (key === 'tablebase') { tablebase_data = null; update_tb_show_row(); }   // a stale answer must not survive
                // ...and the position on screen is looked up NOW, as the panel's own switches do. The
                // page re-pushes the same FEN after push_config, which on_new_pos's dedupe skips, so
                // the lookups there never ran: no verdict or book arrow until the next move, and with
                // Autoplay on that move was the engine's.
                if (key === 'tablebase' && last_eval.fen) request_tablebase(last_eval.fen);
                // explorer_db too: a new database kept the old one's answer (the fen guard) and its
                // out-of-book latch for the rest of the game
                if (key === 'explorer_db') explorer_data = null;
                if (key === 'explorer' || key === 'book_play' || key === 'explorer_db') {
                    explorer_out_of_book = false; explorer_empty_streak = 0;   // the latch is per game
                    render_explorer();
                    own_book = null;
                    if (last_eval.fen) { request_explorer(last_eval.fen); request_own_book(last_eval.fen); }
                }
                // both are painted by the board's render hook; re-render once so a toggle shows now
                if (key === 'material_balance' || key === 'square_heatmap') { try { board.resize(); } catch (e) { /* */ } }
                // Display-only: nothing is re-searched, but the board and the evaluation line
                // are both drawn from what is already in hand and have to be repainted now rather
                // than at the next engine frame -- with Autoplay off there may not be another one.
                if (key === 'tablebase' || key === 'tablebase_show') { draw_moves(); update_evaluation(last_eval_string); }
                if (key === 'refute' || key === 'second_opinion' || key === 'human_error') {
                    draw_moves(); update_best_move(null);
                }
                if (key === 'refute' || key === 'game_log') ensure_classifier();   // both read the graded history
                // A DIFFERENT PLAYER, OR A DIFFERENT FILTER, IS A DIFFERENT BOOK. Without this the
                // panel kept the book it fetched under the old name and played it under the new one.
                if (key === 'player_book' || key === 'player_book_user' || key === 'player_book_wins') {
                    player_book = null; player_book_for = ''; player_book_games = 0;
                    maybe_player_book();
                    update_best_move(null);
                }
                // THE STRENGTH CAP, from the settings page. UCI_Elo was only ever sent at engine init,
                // so the open panel kept playing at the old strength until it was reopened (the panel's
                // own slider works because it reloads). Stop FIRST: a setoption under `go infinite`
                // wedges the WASM engine's command thread for good.
                if (key === 'elo') sync_elo_slider();   // the panel's own slider shows the new value too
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
                    last_eval.fen = '';
                    resync_after_config_change = true;
                }
                // THE PLAY-LIKE RATING from the settings page: the same as moving the panel's slider.
                if (key === 'maia3_elo') {
                    config.maia2_self_elo = config.maia3_elo;
                    const sl = PANEL_ROOT.getElementById('qs_maia3_elo'), lbl = PANEL_ROOT.getElementById('qs_maia3_val');
                    if (sl) sl.value = String(config.maia3_elo);
                    if (lbl) lbl.textContent = config.maia3_elo;
                    if (config.engine === 'maia3' || config.engine === 'maia2') {
                        abandon_search();
                        send_engine_uci(`setoption name SelfElo value ${config.maia3_elo}`);
                        if (config.engine === 'maia3') send_engine_uci(`setoption name OppoElo value ${config.maia3_elo}`);
                        search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
                        last_eval.fen = '';
                        resync_after_config_change = true;
                    }
                }
                // Maia-2's matchup, same shape as its panel steppers: tell the net, drop the old answer.
                if ((key === 'maia2_self_elo' || key === 'maia2_oppo_elo') && config.engine === 'maia2') {
                    abandon_search();
                    send_engine_uci(`setoption name ${key === 'maia2_self_elo' ? 'SelfElo' : 'OppoElo'} value ${config[key]}`);
                    search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
                    last_eval.fen = '';
                    resync_after_config_change = true;
                }
                // Rodent's personality: same path -- the answer under the old style is dropped.
                if (key === 'rodent_personality' && RODENT_ENGINES.includes(config.engine)) {
                    config.rodent_personality = value || '---';
                    request_remote_configure({'Personality': config.rodent_personality}).catch(() => {});
                    abandon_search();
                    last_eval.fen = '';
                    resync_after_config_change = true;
                }
                // a reply computed at the old rating must not sit under a label showing the new one:
                // drop it and ask again (ensure_threat_human retunes the net in place via setoption)
                if (key === 'threat_human' || key === 'threat_human_elo') {
                    last_eval.humanReply = null;
                    threat_human_cache.clear();
                    human_inflight.clear();   // a question asked at the old rating is not this one
                    if (config.threat_human && last_eval.fen && last_eval.bestmove) {
                        request_threat_human(last_eval.fen, last_eval.bestmove);
                    } else {
                        update_best_move_suffix();   // toggled off: take the label out of the readout
                    }
                    if (key === 'threat_human_elo') second_opinion_rating_changed();
                }
                if (key === 'language') load_language(value).then(apply_language);
                // FOUR-PLAYER: the same keys the panel's own handlers clear fourpc_last for. The mode
                // travels beside the FEN4, not in it, so the re-scraped board below is the same FEN4 and
                // on_new_pos_4pc skipped it: the board on screen kept its old-rules analysis, and a Help
                // Mode turned on showed no arrow, until somebody moved. Manual Mode
                // gates the 4PC automove too, so turning it off left the position unplayed (X1-5).
                if (key === 'fourpc_mode' || key === 'help_mode' || key === 'autoplay' || key === 'manual_mode') fourpc_last = '';
                // these change the go mode / search budget -- restart under the new setting
                // human_error is here for the width: it changes how many lines the engine is asked for
                if (['help_mode', 'autoplay', 'clock_mode', 'mirror_mode', 'manual_mode', 'human_error',
                     'analysis_limit', 'analysis_limit_mode'].includes(key)) {
                    abandon_search();
                    last_eval.fen = '';
                    resync_after_config_change = true;
                }
            }
            if (!touched) return;
            sync_quick_settings();       // the panel's own switches must show the new state
            keep_alive(keep_alive_wanted(), false); // resume-only: no gesture here
            push_config();               // and the content script has to be told, or nothing changes
            // A go-mode change abandoned the search, so something has to ask the engine again.
            // push_config alone leans on the page choosing to re-push, which does not always land --
            // measured on chess.com, the panel sat on the progress bar with no engine frame for as
            // long as the board stayed still. Ask the page for the position it has RIGHT NOW: the
            // same recovery the Re-detect button runs. This used to REPLAY the position the panel
            // was holding, which put the previous position's move on screen (an illegal one, once
            // the board had moved on) -- a held position is exactly what must not be trusted here.
            if (resync_after_config_change) {
                resync_after_config_change = false;
                fen_request_inflight = false;   // don't let an in-flight poll's guard swallow this
                // A HELD POSITION is not the page's to answer: request_fen goes to a page whose
                // scrapes are ignored while one is held, so the search stopped above never came back
                // and the panel froze on the stale line. Re-drive the position the panel owns, the
                // same way the silent-engine revive does.
                if (setup_fen) on_new_pos(setup_fen, setup_fen, '');
                else request_fen();
            }
        });
    } catch (e) { /* no chrome.storage here -> options changes need a panel reload, as before */ }
}

// The Tablebase Display row exists for the Tablebase feature, so it shows with it -- re-run on the
// panel's own Tablebase toggle too, not only at init.
function update_tb_show_row() {
    const row = PANEL_ROOT?.getElementById?.('qs_tb_show_row');
    if (row) row.style.display = config.tablebase ? '' : 'none';
}

// Mirror `config` back onto the quick-settings switches, so a change made on the options page shows
// up on the panel instead of leaving the two disagreeing about what is on.
function sync_quick_settings() {
    for (const key in HOTKEY_TOGGLES) {
        const box = PANEL_ROOT.getElementById(HOTKEY_TOGGLES[key]);
        if (box && typeof config[key] === 'boolean' && box.checked !== config[key]) {
            box.checked = config[key];
        }
    }
    const moveTime = PANEL_ROOT.getElementById('qs_move');
    if (moveTime && String(moveTime.value) !== String(config.move_time)) moveTime.value = config.move_time;
    // THE REST OF THE LIVE ROWS. The engine already took a Settings-page change to these; a row left
    // showing the old value let stepping Multi Lines jump more than one line or undo the change.
    for (const [id, v] of [['qs_playstyle', config.playstyle || 'balanced'], ['qs_tb_show', tb_show()],
                           ['qs_fourpc_mode', config.fourpc_mode || 'auto'], ['qs_lines', config.multiple_lines],
                           ['qs_skill', config.skill_level], ['qs_maia2_oppo', config.maia2_oppo_elo]]) {
        const el = PANEL_ROOT.getElementById(id);
        if (el && v != null && String(el.value) !== String(v)) el.value = v;
    }
    const skLbl = PANEL_ROOT.getElementById('qs_skill_val');
    if (skLbl && config.skill_level != null) skLbl.textContent = skill_label(config.skill_level);
    apply_search_mode_ui(); // the shared stepper: mode AND the value that mode names
    mark_autoplay_overridden();
}

// Autoplay can be ON and still never play: on_engine_best_move refuses when Help Mode or Manual
// Mode is set, which is correct -- both mean "I will make the move myself". That used to be obvious
// with all the switches in one flat column. They live on separate tabs now, so an armed-looking
// Autoplay can sit beside a Help Mode you cannot see. Say so on the Autoplay row itself.
function mark_autoplay_overridden() {
    const row = PANEL_ROOT.getElementById('qs_autoplay')?.closest('.qs-toggle');
    if (!row) return;
    const by = config.help_mode ? i18n('panel.help_mode', 'Help Mode') : config.manual_mode ? i18n('panel.manual_mode', 'Manual Mode') : null;
    row.classList.toggle('qs-overridden', !!(config.autoplay && by));
    // the mode does not play: it leaves the move to you
    row.title = by && config.autoplay
        ? i18n('panel.autoplay_overridden', 'Autoplay is on, but {mode} is on too, so you make the move yourself - turn {mode} off to autoplay', {mode: by})
        : '';
}

// Maia-2's [SelfElo, OppoElo] for a search: SelfElo is the mover's rating, so the opponent's turn
// gets the pair swapped. The :m2 reply client always asks for OUR move and
// keeps [self, oppo].
function maia2_turn_elos(our_turn) {
    return our_turn ? [config.maia2_self_elo, config.maia2_oppo_elo]
                    : [config.maia2_oppo_elo, config.maia2_self_elo];
}

// Maia-2's opponent rating, from its box or from the page: tell the net, drop the stale answer.
// Only the box's value is stored. A page rating is this tab's opponent: stored, it reached every
// other open panel through the live-config listener, which adopted it and re-asked its own page,
// whose different rating was stored back -- two Maia-2 games rewrote each other's OppoElo forever,
// abandoning every search.
function set_maia2_oppo(v, store = true) {
    v = Math.max(600, Math.min(2800, Math.round(v / 50) * 50));
    const box = PANEL_ROOT?.getElementById?.('qs_maia2_oppo');
    if (box) box.value = String(v);
    if (v === config.maia2_oppo_elo) return;
    config.maia2_oppo_elo = v;
    // NOT `save`: that is a const inside init_quick_settings, out of scope here -- calling it threw
    // after config had changed, so nothing was stored or sent
    if (store) MephistoConfig.set('maia2_oppo_elo', JSON.stringify(v));
    if (config.engine === 'maia2') {
        send_engine_uci(`setoption name OppoElo value ${v}`);
        search_maia2_elos_set = null;   // re-sent for the turn by the next search (MAIA-1)
        abandon_search();
        last_eval.fen = '';   // the old answer was for another matchup
    }
    push_config();
}

function push_config() {
    send_to_active_tab({pushConfig: true, config: config});
}

let last_draw_trace = null; // see the note in draw_moves: this trace is per-CHANGE, not per-call

// THE LAST MOVE, GRADED, ON THE SQUARE IT LANDED ON -- what chess.com shows in a review, except
// live, while the game is still being played. Opt-in (Move Classification): it is an opinion drawn
// on the board, and a board covered in verdicts is not what everyone wants while playing. Drawn on
// the PANEL's own board, not the site's: the site board has no badge layer, and the panel board is
// the one the panel already owns.
// WHY THAT MOVE WAS BAD, drawn rather than named. The badge says "blunder"; this says what the
// blunder LOSES -- the opponent's whole punishing line, on the board, ply by ply. Everything it
// needs is already in hand at that moment: the position after your move is the one being searched,
// so the engine's own principal variation from here IS the refutation, and the classifier has
// already decided whether the move deserves one.
//
// Only after YOUR move, only when it graded inaccuracy or worse, and only while the opponent is to
// move -- once they reply the line is history and the board has moved on.
const REFUTE_CLASSES = ['inaccuracy', 'mistake', 'miss', 'blunder'];
const REFUTE_COLOR = '#d1495b';   // its own red, darker than the threat arrow's, and it is the only
                                  // thing on the board that means "this already happened"
const REFUTE_PLIES = 4;           // how much of the punishing line is drawn (was a 1-6 setting)
function draw_refutation(hint_arrows, page_arrows) {
    if (!config.refute) return;
    const moves = (premove_tracker.moves || '').trim().split(/\s+/).filter(Boolean);
    if (!moves.length) return;
    // The move just played must be OURS -- the opponent's mistakes are the Opponent Mistake Alert's
    // job, and drawing both would put two red lines on one board.
    // Read off the position, not move-list parity: a From Position game or analysis board can start
    // with Black to move, and parity then hid our own blunders and drew our winning reply in red as
    // the punishment of the opponent's. The side to move now is the side
    // that did NOT just move, and this is the position the PV below is walked from.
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
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return;   // drops and 4pc moves have no square
    const klass = classify_history()[moves.length - 1];
    const C = self.MephistoClassify;
    if (!klass || !C) return;
    // the per-class filter: null means "everything", which is what an untouched install has
    if (config.live_classify_which && !config.live_classify_which.includes(klass)) return;
    const sq = uci.slice(2, 4);
    // ...on the SITE's board, when that toggle is on. The content script sizes it to that board's
    // squares; the same class, the same colour and the same glyph as the panel's own badge, because
    // the same classifier decided both.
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
    // top-right of the square, like the review's board badge, so the piece stays visible
    overlay.insertAdjacentHTML('beforeend', `
        <svg style='position: absolute; z-index: 1; left: 0; top: 0; pointer-events: none;'
             width='344px' height='344px' viewBox='0, 0, 8, 8'>
            <circle cx='${cx + 0.34}' cy='${cy - 0.34}' r='0.26' fill='${C.CLASS_COLOR[klass] || '#8b8987'}'
                    stroke='#1b1b1b' stroke-width='0.04' />
            <text x='${cx + 0.34}' y='${cy - 0.34}' text-anchor='middle' dominant-baseline='central'
                  font-size='0.3' font-family='system-ui, sans-serif' font-weight='700'
                  fill='#111'>${C.CLASS_GLYPH[klass] || ''}</text>
        </svg>`);
}

function draw_moves() {
    // A known puzzle solution replaces the engine's arrow entirely -- and it is the only arrow there
    // is, since a database hit skips the search, so last_eval.lines is empty and the loop below would
    // draw nothing at all. Not gated on Autoplay the way playing the move is: Help Mode wants to be
    // SHOWN the answer, which is exactly when an arrow is the whole point.
    const solution = puzzle_pick(last_eval.fen);
    // Three ways out of here and only one of them puts an arrow on the board. Which one it was is
    // exactly the thing a report of "no arrows" cannot tell you from the outside.
    //
    // ONLY WHEN THE ANSWER CHANGES. draw_moves runs on every engine info frame -- dozens a second --
    // and each trace line is a message to the SERVICE WORKER, which is the same worker that
    // dispatches clicks and relays a native engine's frames. Tracing every call put ~100 messages a
    // second in front of every click: 500ms clicks, one timing out at 3s, and moves held in flight
    // for ten seconds. The state this reports changes at most once per position.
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

    // EVERY LISTED LINE GETS AN ARROW (user call 2026-09-14). Width still carries the judgement --
    // best move thickest, down to MIN_STROKE for a move that loses outright -- but a line the panel
    // LISTS and the board omits breaks the thing the colours are for: each eval row is colour-matched
    // to its own arrow, so a suppressed arrow left a coloured row pointing at nothing. Was: any line
    // >= WINNING_THRESHOLD behind the best returned 0 and was dropped.
    function strokeFunc(line) {
        const MATE_SCORE = 20;
        const WINNING_THRESHOLD = 4;
        const MAX_STROKE = 0.225, MIN_STROKE = 0.075;
        const STROKE_SHIM = 0.0125;

        const top_line = last_eval.lines[0];
        const top_score = (turn === 'w' ? 1 : -1) * top_line.score / 100;
        const score = (turn === 'w' ? 1 : -1) * line.score / 100;
        if (top_line.move === line.move) return MAX_STROKE + 2 * STROKE_SHIM; // accentuate the best move
        if (isNaN(top_score) || top_score >= WINNING_THRESHOLD) { // is winning?
            if (isNaN(score)) return MAX_STROKE - STROKE_SHIM; // moves that checkmate are necessarily good
            if (score < WINNING_THRESHOLD) return MIN_STROKE; // throwing the win away: drawn, but at the thinnest weight
            const delta = (isNaN(top_score) ? MATE_SCORE : top_score) - score;
            if (delta <= 0) return MAX_STROKE - 2 * STROKE_SHIM; // moves that are still winning are good
            return Math.min(MAX_STROKE, Math.max(MIN_STROKE, MAX_STROKE - 2 * STROKE_SHIM - delta / 150));
        }
        // is roughly equal?
        const delta = top_score - score;
        if (isNaN(score) || delta >= WINNING_THRESHOLD) return MIN_STROKE; // too losing, or gets us mated -- drawn at the thinnest weight
        const stroke = MAX_STROKE - delta / 15;
        return Math.min(MAX_STROKE, Math.max(MIN_STROKE, stroke))
    }

    clear_annotations();
    const hint_arrows = []; // help mode mirrors the popup's arrows onto the site's board
    // ...and so does screen-reading, onto the region it read. A board read off the screen has no
    // site board to annotate, and the whole point of following one is that the answer belongs on
    // the board you are looking at -- so entering that mode is the opt-in, no Help Mode needed.
    const page_arrows = config.help_mode || !!snap_region();
    // THE FORCED CONTINUATION, drawn ahead of itself. Everything after the engine's own move is a
    // move nobody has a choice about, so it can be shown as fact rather than as a suggestion -- and
    // seeing it is the difference between playing a move and knowing why it is safe. Drawn FIRST so
    // the engine's live arrows sit on top of it.
    // MEMOIZED on its inputs, same reason as last_draw_trace two lines up: draw_moves runs on every
    // engine info frame, and the chain's inputs change at most a few times a second -- recomputing a
    // FEN parse plus six legal-move generations dozens of times a second on the thread that also
    // services clicks is the exact cost class that once produced 3s click timeouts here.
    let chain = [];
    if (config.forced_lines) {
        const pvKey = pv_moves(last_eval.lines[0]?.pv).slice(0, config.forced_lines + 1).join(' ');
        // Ours unless the FEN clearly names the opponent as the side to move: our_side() can change
        // for the same FEN (Flip board on a live game), so it is part of the key.
        const usFirst = String(last_eval.fen || '').split(' ')[1] !== (our_side() === 'white' ? 'b' : 'w');
        const key = `${last_eval.fen}|${pvKey}|${config.forced_lines}|${usFirst}`;
        if (key !== forced_chain_key) {
            forced_chain_key = key;
            forced_chain_memo = forced_chain(last_eval.fen, last_eval.lines[0]?.pv, config.forced_lines + 1, usFirst);
        }
        chain = forced_chain_memo;
    }
    // THE WHOLE PV, drawn ahead (opt-in pv_walk). Grey, thin, numbered by ply, drawn FIRST so both
    // the forced chain's certainty colours and the live engine arrows sit on top. Plies the forced
    // chain draws are skipped -- they keep their certainty colours -- and ply 0 is always skipped:
    // that is the move the panel already draws in its line colour. Memoized like the chain above
    // and for the same reason: this runs on every engine info frame.
    if (config.pv_walk && last_eval.lines[0]) {
        const limit = Math.max(1, Math.min(50, config.pv_walk_limit || 5));
        const wpv = pv_moves(last_eval.lines[0].pv).slice(0, limit).join(' ');
        const wkey = `${last_eval.fen}|${wpv}|${limit}`;
        if (wkey !== pv_walk_key) {
            pv_walk_key = wkey;
            pv_walk_memo = pv_walk_moves(last_eval.fen, last_eval.lines[0].pv, limit);
        }
        const skip = Math.max(1, chain.length); // forced plies keep their colours; ply 0 its line colour
        const wcol = user_color('arrow_color_pv_walk', PV_WALK_COLOR);
        for (const step of pv_walk_memo) {
            if (step.ply < skip) continue;
            draw_move(step.uci, wcol, PANEL_ROOT.getElementById('move-annotations'), 0.10, step.ply + 1, '', arrow_side(step.ply));
            if (config.help_mode) hint_arrows.push({move: step.uci, width: 0.10, color: wcol, rank: step.ply + 1, label: ''});
        }
    }
    for (let i = chain.length - 1; i >= 1; i--) {   // skip ply 0: that is the move the panel already draws
        const step = chain[i];
        // OUR unforced moves are the point now -- they are the premoves the forced replies make
        // safe -- so nothing is skipped: every ply that survived the walk is certain by construction
        // (ours because we choose it, theirs because the rules do).
        // Whose ply it is comes from the walk (step.ours), not from ply parity: on the opponent's
        // turn ply 0 is theirs, and parity painted our forced reply in their ramp.
        // Each side's ramp advances on its OWN moves, not on the shared depth, or one side would
        // skip every other shade and the two would stop looking like sequences.
        const ramp = forced_ramp(step.ours);
        const color = ramp[Math.min(Math.floor((step.ply - 1) / 2), ramp.length - 1)];
        draw_move(step.uci, color, PANEL_ROOT.getElementById('move-annotations'), 0.12, 0, '', arrow_side(step.ply));
        if (page_arrows) hint_arrows.push({move: step.uci, width: 0.12, color, rank: 0, label: ''});
    }
    // The tablebase pick leads the board too: it is the move autoplay makes, so its arrow is the
    // widest one, labeled with the mate count (or TB), and an engine line that agrees with it is
    // not drawn twice underneath.
    // IN ITS OWN COLOUR, not line 1's. It is a different kind of answer from an engine line and the
    // board has to say so; the label carries the mate count where the tables have one.
    const tb_pick = tablebase_pick(last_eval.fen);
    const tb_arrow = (tb_pick && tb_show_tb()) ? tb_pick : null;
    if (tb_arrow) {
        // dtm is the side to move's (negative: it gets mated). Signed into White's view and then the
        // Arrow Evals From view like every engine arrow: Math.abs read a lost ending as a mate for
        // the mover, "#8".
        const tb_mate = tablebase_data?.dtm
            ? Math.sign(tablebase_data.dtm) * Math.ceil(Math.abs(tablebase_data.dtm) / 2) * (turn === 'b' ? -1 : 1) : 0;
        const tb_label = tb_mate ? `#${arrow_pov_sign(turn) * tb_mate}` : 'TB';
        const tb_col = user_color('arrow_color_tb', TB_COLOR);
        draw_move(tb_arrow, tb_col, PANEL_ROOT.getElementById('move-annotations'), 0.25, 0, tb_label);
        if (page_arrows) hint_arrows.push({move: tb_arrow, width: 0.25, color: tb_col, rank: 0, label: tb_label});
    }

    // HOW MANY ARROWS: what you asked to SEE, not what the engine was asked to search. The two came
    // apart the moment a feature started raising the engine's line count for its own needs -- the
    // board drew every line the engine sent while the list under it showed config.multiple_lines, so
    // Humanize put six arrows on a board set to one. effective_multipv's own rule is that the display
    // honours the slider; this is the loop that was not following it.
    const shown = Math.max(1, parseInt(config.multiple_lines) || 1);
    for (let i = 0; i < Math.min(last_eval.activeLines, shown); i++) {
        if (!tb_show_engine()) break;                  // 'Tablebase only': its arrow is the whole board
        if (!last_eval.lines[i]) continue;
        // Only when the tablebase arrow was actually DRAWN -- under 'Engine only' it was not, and
        // skipping the engine's own line then left the best move with no arrow at all.
        if (tb_arrow && last_eval.lines[i].move === tb_arrow) continue;

        const arrow_color = line_color(i); // per-rank colour (was blue for #1, grey for all the rest)
        const stroke_width = strokeFunc(last_eval.lines[i]);
        // Rank AND eval travel with the arrow. Colour alone never said WHICH line an arrow was --
        // you had to look away from the board and count rows in the panel to find out.
        const rank = config.arrow_rank ? (i + 1) : 0;
        const label = arrow_label(last_eval.lines[i]);
        draw_move(last_eval.lines[i].move, arrow_color, PANEL_ROOT.getElementById('move-annotations'),
                  stroke_width, rank, label);
        if (page_arrows && stroke_width > 0 && last_eval.lines[i].move) {
            hint_arrows.push({move: last_eval.lines[i].move, width: stroke_width, color: arrow_color,
                              rank, label});
        }
    }
    // The human net's own pick, when it is not the engine's. Drawn in the same colour the human
    // reply already uses, so "this is what a person plays" is one colour everywhere.
    const so = config.second_opinion ? last_eval.secondOpinion : null;
    if (so?.uci && so.uci !== last_eval.lines?.[0]?.move) {
        const hcol = user_color('arrow_color_human_reply', '#a8657f');
        draw_move(so.uci, hcol, PANEL_ROOT.getElementById('move-annotations'), 0.16, 0, 'H');
        if (page_arrows) hint_arrows.push({move: so.uci, width: 0.16, color: hcol, rank: 0, label: 'H'});
    }
    // The human error, if asked for: its own colour and a "?!" / "?" / "??" on the arrow, so it can
    // never pass for one of the recommendations above. Drawn last among them, i.e. on top.
    const he = human_error_shown();
    if (he) {
        const ecol = user_color('arrow_color_human_error', HUMAN_ERROR_COLOR);
        const emark = HZ_ERR_MARK[he.cls] || '?';
        draw_move(he.move, ecol, PANEL_ROOT.getElementById('move-annotations'), 0.16, 0, emark);
        if (page_arrows) hint_arrows.push({move: he.move, width: 0.16, color: ecol, rank: 0, label: emark});
    }
    draw_refutation(hint_arrows, page_arrows);   // ...and, when it was bad, how it gets punished
    draw_last_move_class();   // on top of the arrows: it grades a move already made

    if (page_arrows) {
        if (config.threat_analysis && last_eval.threat && last_eval.threat !== '(none)') {
            hint_arrows.push({move: last_eval.threat, width: 0.2, color: user_color('arrow_color_threat', '#bf0000')});
        }
        engine_hint_arrows = hint_arrows;
        push_hint_arrows(); // engine arrows + the book, in one replace
    }
}

// Book arrows, in their own layer so they COEXIST with the engine's: draw_moves() clears
// move+response on every depth update, and anything drawn there would flicker away with it.
// The width carries popularity, so the main line reads as the main line at a glance.
// One colour per book move, like the engine's per-rank line colours -- all five chosen to clash with
// neither LINE_COLORS nor the red threat arrow, so a book arrow is never mistaken for an engine line.
const BOOK_COLORS = ['#14b8a6', '#ec4899', '#22d3ee', '#a3e635', '#fb7185'];

let engine_hint_arrows = []; // last set draw_moves built, kept so a late book lookup can re-send both

// Book arrows as {move,width,color}. ONE builder for both boards so the panel and the site board can
// never drift apart. Offered whenever a lookup ran for THIS position -- so Help Mode shows the book
// whether you switched on the overlay or Book Moves.
function book_arrow_specs(fen) {
    const at = fen || last_eval.fen;
    if (explorer_data?.fen !== at) return [];
    const top = explorer_data.moves.slice(0, 5);
    const most = Math.max(...top.map(m => (m.white || 0) + (m.draws || 0) + (m.black || 0)), 1);
    return top.map((m, i) => ({
        move: m.uci,
        // the least-played stays a real arrow; the main line matches the engine's best-move stroke
        width: 0.13 + 0.13 * (((m.white || 0) + (m.draws || 0) + (m.black || 0)) / most),
        color: user_color('arrow_color_book', BOOK_COLORS[Math.min(i, BOOK_COLORS.length - 1)]),
    }));
}

// Help Mode draws onto the SITE's board. request_draw_hint REPLACES the whole set, so the engine's
// arrows and the book's must go in a SINGLE call -- sending them separately would make whichever
// landed last erase the other, and the book lookup always lands after the first engine depth.
function push_hint_arrows() {
    const region = snap_region();
    // HELP MODE OWNS THE ARROWS ON SCREEN, always. The screen reader used to be exempt -- drawing
    // onto the region it was following even with Help Mode off -- on the reasoning that arrows are
    // the whole point of following a board. They are, but the toggle is the toggle.
    if (!config.help_mode) return;
    request_draw_hint([...engine_hint_arrows, ...book_arrow_specs()], region);
}

// The board the screen reader is following, in CAPTURED IMAGE pixels, or null when the panel is
// analysing a real board on the page. The content script divides by devicePixelRatio to land it
// back on the page, and `flipped` is the same flag the follow loop rotates its reads by, so an
// arrow drawn here always points the way the board on screen is facing.
function snap_region() {
    if (!setup_fen || !snap_crop) return null;
    const {x, y, w, h} = snap_crop;
    if (![x, y, w, h].every(v => Number.isFinite(v) && v > 0)) return null;
    return {x, y, w, h, flipped: !!snap_flipped};
}

function clear_book_annotations() {
    const layer = PANEL_ROOT.getElementById('book-annotations');
    layer?.replaceChildren();   // see clear_annotations: an element-only loop leaks text nodes
    return layer;
}

function draw_book_moves(fen) {
    push_hint_arrows(); // Help Mode: re-send the site-board set now the book is known
    const layer = clear_book_annotations();
    if (!layer || !config.explorer) return;
    // Draw only for the position actually on the board. The caller passes it explicitly: during
    // on_new_pos, last_eval still describes the PREVIOUS position (it isn't reassigned until the very
    // end), so comparing against it there matched the old fen and painted the previous position's
    // book onto the new one -- which is why the arrows went wrong the moment a move was played.
    const at = fen || last_eval.fen;
    if (explorer_data?.fen !== at) return;
    for (const a of book_arrow_specs(at)) draw_move(a.move, a.color, layer, a.width);
}

// Maia-3, not the banded Maia-1 nets: one transformer with a LIVE rating dial, so the whole
// 600-2600 range is real and a rating change is a setoption, not a 30MB net reload.
let threat_human_id = null;      // offscreen clientId, minted per panel boot
let threat_human_elo_loaded = null;
let threat_human_ready = null;   // the in-flight init, so two asks share one load
let threat_human_cache = new Map();   // fen-after-our-move -> {uci, prob}, valid for ONE rating

function threat_human_elo() {
    const want = Number(config.threat_human_elo) || 1500;
    return Math.max(600, Math.min(2600, Math.round(want)));
}

function ensure_threat_human() {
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
    // ENGINE_CLIENT-derived like maia2_client(): the background relays fromOffscreen to the tab by
    // parseInt(clientId) -- a name that does not start with the tabId is never relayed to a panel.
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
        // FIVE lines, not one: the safety net reads Maia's ordering off this same client. The
        // threat reply still parses only multipv 1, and the probabilities are a softmax over ALL
        // legal moves, so widening the list changes no number either consumer reads.
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci',
                                    line: 'setoption name MultiPV value 5'});
    })();
    // A FAILED LOAD MUST NOT BE REMEMBERED AS THE ANSWER. The rejected promise was kept and handed
    // back on every later ask, so one timeout left Human Reply and the Safety Net's human read dead
    // until the panel was reopened, even after the host had finished loading the net.
    const mine = threat_human_ready;
    mine.catch(() => { if (threat_human_ready === mine) { threat_human_ready = null; threat_human_elo_loaded = null; } });
    return threat_human_ready;
}

function dispose_threat_human() {
    if (!threat_human_id) return;
    try { chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'dispose'}); }
    catch (e) { /* the offscreen doc is already gone */ }
    threat_human_id = null;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
    threat_human_cache.clear();
    safety_human_cache.clear();
    human_inflight.clear();
}

// AN UNANSWERED QUESTION MEANS THE CLIENT IS GONE. With a native, Remote or cloud engine ':hr' is
// often the offscreen document's only client: nothing pings it, so the host's 5-minute abandon sweep
// disposes it, the document closes 30 s later and takes the respawn state with it. The resolved init
// was still handed back, so every later ask went to no receiver (or to a recreated document that
// queues it forever) and timed out, until the panel was reopened. A
// timeout now forgets the init the ask ran on, so the next ask re-runs ensureOffscreen + init.
// Only that init: one a newer ask has already started is not thrown away.
function threat_human_lost(ready) {
    if (threat_human_ready !== ready) return;
    threat_human_ready = null;
    threat_human_elo_loaded = null;
}

// one forward pass for the position after `fen` -- resolves {uci, prob} or null
// ONE QUESTION PER POSITION IN FLIGHT. The cache below fills only when Maia ANSWERS, and this is
// asked on every multipv-1 info line of our turn -- so each engine frame before the answer sent
// another `position` + `go nodes 1` (a full forward pass of the net, on the same cores the engine is
// using) and added another listener. Callers asking about a position already being asked about now
// share that one answer. It also narrows the shared ':hr' client's cross-talk window.
const human_inflight = new Map();   // 'reply|fen' / 'choices|fen' -> the promise of its answer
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

// ONE CLIENT, ONE QUESTION AT A TIME. Human Reply and the Safety Net both ask this client, back to
// back on every bestmove, and each listened for "the next bestmove from it": the first answer
// resolved BOTH, so the Safety Net's list for our position was filled with the opponent's replies to
// our best move and cached under our position for the session. Questions now wait their turn.
let human_serial = Promise.resolve();
function human_in_turn(ask) {
    const p = human_serial.then(ask, ask);
    human_serial = p.catch(() => {});
    return p;
}

async function threat_human_ask(fenAfter) {
    const ready = ensure_threat_human();
    await ready;
    const answer = await human_in_turn(() => new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); threat_human_lost(ready); resolve(null); }, 15000);
        let top = null;
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*multipv 1 .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) top = {uci: info[2], prob: Number(info[1]) / 10000};
            if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(top); }
        };
        const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
        chrome.runtime.onMessage.addListener(onMsg);
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: `position fen ${fenAfter}`});
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: 'go nodes 1'});
    }));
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
        if (last_eval.fen !== fen || last_eval.bestmove !== best) return;   // the moment has passed
        last_eval.humanReply = r;
        if (config.threat_analysis) draw_human_reply();
        update_best_move_suffix();   // the reply arrives after the readout, same shape as the tablebase verdict
    }).catch(() => {});
}

// ==== USER ARROWS ====
// EVALS ON YOUR ARROWS. The arrows YOU draw on the site's board (right-drag, on lichess and
// chess.com) get the engine's verdict: the eval after that move, written at its head from the side
// Arrow Evals From names, like every score in the panel. With Replies on Your Arrows, the opponent's best answers to the
// arrow drawn last are drawn too, thin and numbered, so a bad number explains itself. Asked for in the issue tracker
// as a training mode: rate the move I am considering instead of handing me the engine's.
//
// Its own Stockfish in the offscreen document (clientId `<tab>:ua`, the small net, one thread), so
// it never touches the main search. One search of the position AFTER the drawn move, MultiPV = the
// replies wanted: its first line's score IS the arrow's eval, and its lines ARE the replies.
const UA_ENGINE = 'stockfish-19-small-nnue';
const UA_MOVETIME_MS = 700;
const UA_TIMEOUT_MS = 8000;
let user_arrows = [];            // ['e2e4', ...] as drawn on the site's board, newest last
let ua_id = null, ua_ready = null;
const ua_cache = new Map();      // `${fenAfter}|${replies}` -> {white: {cp}|{mate}, replies: [{uci, white}]}
let ua_serial = Promise.resolve();
const ua_pending = new Set();   // keys queued and not answered yet: an arrow is asked about once
// A question that failed waits this long and shows "?": the answer's own redraw asked again at once,
// a tight loop on a failed load, and after the engine was reaped every arrow sat on "…" for the rest
// of the page's life. A timeout also drops the client, so the next question builds a new one (SYS-4).
const UA_RETRY_MS = 30000;
const ua_failed = new Map();     // same key -> when it failed
let ua_last_sent = '';

// A drawn arrow -> the legal move it stands for in `fen` and the position after it, or null when it
// is not a legal move here (an idea for later, a decoration, the other side's piece). A pawn drawn
// to its last rank is the queen promotion: that is what such an arrow means nine times in ten.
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

// The engine's lines for the position after the move (scores from the side to move, the OPPONENT)
// -> White's view. `lines` holds the newest `info ... multipv k score ... pv ...` per k.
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

// White's-view score -> the label: +0.35, -1.20, #3 (White mates), #-3 (Black mates). Signed mates,
// unlike the engine-line labels: a drawn move that walks INTO a mate has to read differently from
// one that delivers it.
function ua_label(white) {
    if (!white) return '';
    if (white.mate != null) return white.mate === 0 ? '#' : `#${white.mate}`;
    const p = white.cp / 100;
    return (p > 0 ? '+' : '') + p.toFixed(2);
}

function ua_engine() {
    if (ua_ready) return ua_ready;
    ua_id = ENGINE_CLIENT + ':ua';   // tab-prefixed: the background relays fromOffscreen by parseInt(clientId)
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

// One question at a time on the one client, and a question nobody wants any more (the position
// moved on, the arrow was wiped) is skipped when its turn comes rather than searched.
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

// Called when the drawn arrows change and when the position does. Draws what is known at once
// (a pending arrow shows "…") and asks for the rest, redrawing as each answer lands.
function refresh_user_arrows() {
    const on = !!config.user_arrow_evals && (!config.variant || config.variant === 'chess');
    const fen = last_eval.fen;
    if (!on || !fen || !user_arrows.length) {
        if (ua_last_sent !== '[]') { ua_last_sent = '[]'; send_to_active_tab({drawUserArrows: true, items: []}); }
        return;
    }
    const replies = Math.max(0, Math.min(5, parseInt(config.user_arrow_replies) || 0));
    const items = [];
    // replies only for the arrow drawn last: two arrows' replies land on the same squares and nobody
    // can tell whose a "1" is (seen live on lichess with e4 and f3 drawn, both answered by ...e5)
    const legal = user_arrows.map(arrow => [arrow, ua_move_after(fen, arrow, config.variant)]).filter(([, a]) => a);
    for (const [arrow, after] of legal) {
        const newest = arrow === legal[legal.length - 1][0];
        let label = '…', reply = [];
        if (after.mated) label = '#';
        else if (after.stalemate) label = '0.00';
        else {
            const hit = ua_cache.get(`${after.fenAfter}|${replies}`);
            if (hit) { label = ua_label(arrow_pov(hit.white, fen.split(' ')[1])); reply = replies && newest ? hit.replies.slice(0, replies).map(r => r.uci) : []; }
            else if (Date.now() - (ua_failed.get(`${after.fenAfter}|${replies}`) || 0) < UA_RETRY_MS) label = '?';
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
        // the human column's own colour, distinct from every engine arrow and the red threat
        draw_move(last_eval.humanReply.uci, user_color('arrow_color_human_reply', '#a8657f'),
                  PANEL_ROOT.getElementById('response-annotations'), undefined, 0, '', arrow_side(1));   // the opponent's reply
    }
}

// ---- the net's own Maia read: what YOU are likely to play HERE --------------------------------
// One forward pass on the CURRENT position, on the threat reply's engine (same client, same net,
// same rating dial) but its own cache: this one keeps Maia's whole top list, because the net wants
// the ORDER, not just the first line. Quiet mode reads the top entry -- silence while your likely
// move already holds -- and the drawn set is sorted by these probabilities, so what it offers are
// human-playable moves that still hold the edge, not engine order.
const safety_human_cache = new Map();   // fen -> [{uci, prob}] in Maia's own order
async function safety_human_choices(fen) {
    if (safety_human_cache.has(fen)) return safety_human_cache.get(fen);
    return human_once(`choices|${fen}`, () => safety_human_ask(fen));   // see human_once
}

async function safety_human_ask(fen) {
    const ready = ensure_threat_human();
    await ready;
    const answer = await human_in_turn(() => new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); threat_human_lost(ready); resolve(null); }, 15000);
        const list = [];
        const onMsg = (m) => {
            if (!m || !m.fromOffscreen || m.clientId !== threat_human_id || m.kind !== 'line') return;
            const info = /info .*multipv (\d+) .*maiaprob (\d+) pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(m.line || '');
            if (info) list[Number(info[1]) - 1] = {uci: info[3], prob: Number(info[2]) / 10000};
            if (/^bestmove\b/.test(m.line || '')) { cleanup(); resolve(list.filter(Boolean)); }
        };
        const cleanup = () => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(onMsg); };
        chrome.runtime.onMessage.addListener(onMsg);
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: `position fen ${fen}`});
        chrome.runtime.sendMessage({toOffscreen: true, clientId: threat_human_id, cmd: 'uci', line: 'go nodes 1'});
    }));
    if (answer?.length) safety_human_cache.set(fen, answer);
    return answer || [];
}

// ---- Humanize's Maia read (Stage B): the whole distribution at the PLAY-LIKE rating -------------
// Same client and net as the two above, asked in turn with them. Its rating and list width are its
// own: set before the pass and put back after it, so the threat reply and the safety net keep
// reading at theirs. Asked at search start on our turn; humanize_pick reads whatever has arrived.
// Keyed by rating AND fen: keyed by fen alone, a Play-like rating change left every cached position
// answering at the old rating, so Humanize and Suggest a Human Error read a 1500 player's moves under
// an 800 setting.
const hz_maia_cache = new Map();   // `${elo}|${fen}` -> Map(uci -> p)
let hz_think_rhythm = null;         // Think Like Your Time Control's last residual draw, see hz_think_z
let hz_match_state = null;          // Err Like Your Rating's owed errors this game, see hz_match_settle
function hz_maia_probs(fen) { return hz_maia_cache.get(`${hz_maia_elo()}|${fen}`) || null; }
function request_humanize_maia(fen) {
    if (!config.humanize && !config.human_error) return;
    // the natural-hang rule reads it too, but never asks for the 88 MB download on its own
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
// the Play-like rating the pass is asked at, and the cache key's first half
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

// Drawn on OUR turn only: the whole point is the move being yours. Its own colour and the response
// layer, so it never poses as the engine's best-move arrow -- these are not recommendations, they
// are the moves that keep the result.
function draw_safety_net() {
    // Its own layer, cleared on every draw: Maia's verdict lands AFTER the engine's, and can turn
    // a fired warning quiet (or the reverse) -- appending onto a shared layer could neither erase
    // stale arrows nor be erased without taking the threat's with it.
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
    // say WHY it fired when the reason is your own likely move -- a warning that names the danger
    // is actionable; a bare list is homework
    const prefix = set.likelyThrows
        ? i18n('panel.msg.net_likely_throws', 'Your likely {move} drops it - ',
               {move: notate(last_eval.fen, set.likely)})
        : '';
    if (set.moves.length === 1) {
        return prefix + i18n('panel.msg.net_only_one', 'Only one move holds: {move}',
                    {move: notate(last_eval.fen, set.moves[0])});
    }
    return prefix + i18n('panel.msg.net_holds', '{n} moves hold: {moves}',
                {n: set.moves.length, moves: set.moves.map(u => notate(last_eval.fen, u)).join(', ')});
}

// "Ours" without requiring Autoplay: the net is for when YOU are moving, which is precisely when
// the panel is not playing for you.
function our_turn_now() {
    try { return String(turn === 'w' ? 'white' : 'black') === our_side(); } catch (e) { return false; }
}

// ---- OPPONENT PREP: what THIS opponent actually plays here --------------------------------------
// The opening explorer says what humans play. This says what the person across the board plays --
// from their own recent public games, which both sites publish. In a long game that is worth more
// than a database average: people repeat their repertoire, and a line they have played eleven times
// is a line they will play again.
//
// LONGER GAMES ONLY, deliberately. It costs a fetch and a replay of forty games, the answer is only
// useful while you still have time to think about it, and in bullet you do not. The gate is the
// longest clock reading seen this game -- the closest thing to a base time that is visible from
// here, and it survives joining a game late.
const OPP_PREP_MIN_CLOCK_S = 300;   // five minutes: rapid and up
const OPP_PREP_MAX_PLY = 24;        // prep is an opening question; past ply 24 they are on their own
let game_max_clock_s = 0;
let opp_prep_for = '';              // the opponent we already asked about
let opp_prep_book = null;           // 'placement turn' -> {uci: count} from THEIR games, their colour
let opp_prep_games = 0;
// A FAILED LOOKUP WAITS BEFORE IT ASKS AGAIN. Un-latching on failure is
// what lets a 429 or a sleeping worker recover, but on its own the very next position asked again: a
// player whose archive keeps failing (a month that always times out, chess.com's 429 on parallel
// requests) had every month downloaded again on every push, which hammers the API and keeps the 429
// going. Two minutes is long next to a move and short next to a rapid game, so the retry still lands
// while the opening is on the board. Opponent Prep and the Player Book share it.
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
    opp_prep_games = 0;
    // 'li' / 'cc' are the panel's own site codes; the worker asks lichess or chess.com accordingly,
    // and anywhere else there is no public archive to ask about.
    const site = detected_prefix === 'li' ? 'lichess' : detected_prefix === 'cc' ? 'chesscom' : null;
    if (!site) return;
    chrome.runtime.sendMessage({oppPrepLookup: {site, username: name}}, (res) => {
        void chrome.runtime.lastError;
        // A FAILED LOOKUP UN-LATCHES, as the Player Book's does: opp_prep_for is set before the
        // ask, so returning here left it set and `name === opp_prep_for` refused every retry for the
        // rest of the game -- one "lichess cooling down", 429 or sleeping worker cost the whole
        // game's prep, undoing the worker's never-cache-a-failure rule.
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

// ONE BUILDER, TWO FEATURES. Opponent Prep reads it to say what they play; the Player Book reads
// it to decide what WE play. `winsOnly` is the difference that makes a book of your own games worth
// having: every game you ever played includes every opening you lost with.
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
    const built = build_moves_book(games, name, {maxPly: OPP_PREP_MAX_PLY, winsOnly: false});
    opp_prep_book = built.book;
    opp_prep_games = built.used;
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

// ---- WHAT THIS SESSION HAS ACTUALLY DONE -------------------------------------------------------
// The live stats strip grades the GAME in front of you. Nothing said anything about the session: how
// many games, how many moves, how long they really took. That is the number that tells you whether
// the pacing settings are doing what you set them to -- "2.4s average" against a 3-second think time
// is the answer to a question the sliders cannot answer themselves.
//
// IT SURVIVES A RELOAD. It used to live exactly as long as the panel, which made it useless for the
// thing people actually wanted it for -- a site navigation, a settings change, any reload at all put
// the count back to zero mid-session. It is kept in chrome.storage.local with the DAY it belongs to,
// and the first move of a new day starts a new count: a total with no horizon is a number nobody can
// read, and a day is the horizon a session of chess actually has.
const SESSION_KEY = 'session_totals';
// EVERY OPEN PANEL COUNTS INTO THE SAME TOTALS. Each tab runs its own panel, and each used to read the
// totals once at boot and write its own copy back on every move: two tabs playing at once from 10
// moves stored 15, not 20, and a tab left open since the morning wiped every move made elsewhere on
// its next one. Every write now re-reads the store first (the config cache
// is kept live across tabs by storage.onChanged), and the games in progress are a short list keyed
// by game rather than one slot, so two tabs playing at once do not fold each other's game on every
// move. Simplification: the re-read is not a lock -- two writes inside the cache's propagation delay
// (milliseconds) can still lose one; a real merge would need a counter per tab.
const SESSION_OPEN_MAX = 16;   // games in progress remembered by id; older ones are folded (still counted)

// The LOCAL day, deliberately not toISOString() -- that is UTC, and it would roll the counter over
// at 01:00 or 02:00 local time in this timezone.
function session_day() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function session_fresh() {
    return {day: session_day(), games: 0, moves: 0, think_ms: 0, acc: [], open: []};
}

// WHICH GAME a move belongs to: the page it was played on, plus its start position. A game used to
// be counted only when the panel watched the NEXT one begin on the same page (the ply count dropping
// back to the start) -- but on lichess every game is its own page and its own panel, so that never
// happened there: "0 games · 598 moves" after a whole session (3.1.321 audit F10). The game in
// progress is now remembered with the totals and counted from its first move (session.open).
// lichess appends /white or /black to a game URL for the same game, so that part is dropped.
function session_game_id() {
    let page = '';
    try { page = location.host + location.pathname.replace(/\/(white|black)\/?$/, ''); } catch (e) { /* no page */ }
    return `${page}|${eval_history_game || ''}`;
}

// A remembered game becomes a counted one: once, with the accuracy last read for it.
function session_fold(g) {
    if (!g) return;
    session.games++;
    if (Number.isFinite(g.acc)) session.acc.push(g.acc);
}

let session = session_fresh();
let session_my_game = null;   // the game THIS panel last moved in: the one a ply-count drop ends

// Read back what today already holds. Called once the config store is loaded -- a sync read before
// that returns an empty cache, which would silently start a second count for the same day.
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

// Rolls the day over and writes. Every counted event goes through here, so a panel left open across
// midnight starts the new day on its next move rather than adding to yesterday.
function session_save() {
    if (session.day !== session_day()) session = session_fresh();
    try { MephistoConfig.set(SESSION_KEY, JSON.stringify(session)); } catch (e) { /* not worth a throw */ }
}

// Our own move, as it goes out. `think` is the pacing modes' explicit delay when there was one, and
// the configured think otherwise -- the number the move actually waited, either way.
function session_note_move(think_ms) {
    if (!Number.isFinite(think_ms)) return;
    session_restore();   // what the other tabs have counted since (see SESSION_KEY)
    if (session.day !== session_day()) session = session_fresh();
    session.moves++;
    session.think_ms += Math.max(0, think_ms);
    // the game this move belongs to, moved to the newest end of the list; the oldest past the cap
    // are folded. A game left open is counted all the same, so folding only bounds the record.
    const id = session_game_id();
    const was = session.open.find(g => g.id === id);
    const acc = session_live_accuracy();
    session.open = session.open.filter(g => g.id !== id);
    session.open.push({id, acc: Number.isFinite(acc) ? acc : (was?.acc ?? null)});
    while (session.open.length > SESSION_OPEN_MAX) session_fold(session.open.shift());
    session_my_game = id;
    session_save();
}

// A game just ended (the ply count dropped back to the start). Its accuracy is folded in HERE, once,
// rather than recomputed on every render: live_stats runs the classifier over the whole history.
// `gameKey` is the game's start FEN (eval_history_game), which says who moved first.
// `side` is the side we played in THAT game. The fold runs on the new game's first position, when
// our_side() already describes the new game, so after a colour change (a chess.com rematch or Grind
// hop) the finished game was scored with the opponent's accuracy.
function session_note_game(history, gameKey, side = our_side()) {
    session_restore();
    if (session.day !== session_day()) session = session_fresh();
    // ONLY A GAME THAT WAS OPEN ENDS. Every ply-count drop to the start lands here, and stepping back
    // through a finished game (lichess /analysis, chess.com history review) is a run of such drops:
    // each one counted another game and another copy of its accuracy, for the rest of the day.
    // A game already folded at the open-list cap is not open either, so it
    // is not counted twice.
    const mine = session_game_id();
    if (!session.open.some(g => g.id === session_my_game || g.id === mine)) return;
    session.games++;
    try {
        const acc = live_stats(history, gameKey)[side]?.accuracy;
        if (Number.isFinite(acc)) session.acc.push(acc);
    } catch (e) { /* an ungradeable game still counts as a game */ }
    // that WAS this panel's remembered game: counted here, not again later. Only this panel's --
    // another tab's game is still being played. The page's own id covers a reload mid-game, where
    // nothing has been moved from this panel yet.
    session.open = session.open.filter(g => g.id !== session_my_game && g.id !== mine);
    session_save();
}

// THE GAME IN FRONT OF YOU COUNTS TOO. Accuracy was folded in only when a game ENDED, so the number
// could not appear at all until you had finished one -- and a session spent on a single long game
// showed moves and seconds with no accuracy beside them, which reads as "it cannot measure this".
// The live game is averaged in alongside the finished ones and is not stored: it is folded for real
// by session_note_game the moment it ends.
function session_live_accuracy() {
    try {
        // No "already folded" check: it compared start FENs, which every normal game shares, so
        // after the first game the live game never counted again. The history is cleared at the fold.
        const acc = live_stats(eval_history)[our_side()]?.accuracy;
        return Number.isFinite(acc) ? acc : null;
    } catch (e) { return null; }
}

function session_stats_label() {
    if (!config.session_stats) return '';
    session_restore();   // the line shows every tab's moves, not only this one's
    if (!session.moves) return '';
    const avg = (session.think_ms / session.moves / 1000).toFixed(1);
    // The games in progress count as games, each with its accuracy read live when it is the one on
    // this page and as last stored when it is played elsewhere (a finished game's page, another tab).
    // With none open, the live reading still averages in, as it did before a game had a move.
    const here = session_game_id();
    const live = session_live_accuracy();
    const openAcc = session.open.map(g => (g.id === here && live != null) ? live : g.acc);
    if (!session.open.length) openAcc.push(live);
    const all = session.acc.concat(openAcc.filter(Number.isFinite));
    const games = session.games + session.open.length;
    const acc = all.length ? Math.round(all.reduce((a, b) => a + b, 0) / all.length) : null;
    // Two strings rather than five: a label built by joining four translated fragments is four
    // chances for a language to want a different order.
    return i18n('panel.msg.session', 'Session: games {games} · moves {moves} · {avg}s avg',
                {games, moves: session.moves, avg})
        + (acc != null ? i18n('panel.msg.session_acc', ' · {n}% accuracy', {n: acc}) : '');
}

// ---- ENDING A GAME THAT IS OVER ----------------------------------------------------------------
// A lost game still has to be resigned by hand, and a dead-drawn one still has to be offered, which
// means sitting there clicking out a position neither side can change. Both are off until asked for,
// both take a threshold, and neither fires on a single reading: the score has to stay past the line
// for three of OUR turns running, because one deep line at one depth is not a verdict.
//
// The panel decides and the content script presses the button -- the score lives here, the markup
// lives there. Once per game per action: a declined draw offer is not re-offered every move, which
// is the behaviour that gets people muted.
const END_GAME_STREAK = 3;            // consecutive turns of ours past the line
const AUTO_DRAW_MIN_FULLMOVE = 20;    // nobody offers a draw on move six; that is just rude
let resign_refused = false;   // the page would not resign: play the game out, do not try again
let resign_streak = 0, draw_streak = 0, end_game_sent = '';
// The position the streaks last counted, and what it decided. The streak is "three of OUR TURNS",
// but this runs on every terminal bestmove, and one turn can be searched several times -- a resume
// re-push, a config resync, the silent-engine revive. Counted per search, one bad position searched
// three times resigned the game (measured: end_game_action(-950) x3 -> null, null, 'resign').
let end_game_key = '', end_game_last = null;

function auto_resign_cp() {
    const n = parseInt(config.auto_resign_cp);
    return Number.isFinite(n) ? Math.max(100, Math.min(3000, n)) : 900;
}

// How level counts as level for a draw offer: within a fifth of a pawn either way. A fixed value
// since the settings simplification (it was Draw Within, 0-100, default 20).
const AUTO_DRAW_CP = 20;
function auto_draw_cp() { return AUTO_DRAW_CP; }

// A PROVED RESULT OUTRANKS A SEARCH. At seven men or fewer the tablebase knows how the game ends and
// the engine only has an opinion, and the two disagree exactly where it matters: a fortress the
// search scores -900 is a DRAW, and resigning it is the worst thing this feature can do. The proof
// is a VETO and never a trigger -- it can stop a resignation or a draw offer, but it never starts
// one, because the three-turn streak exists so that no single reading ends a game.
// `proved` is the category FROM OUR SIDE (tablebase_category_for_us), or null off the tablebase.
const TB_NOT_LOST = new Set(['win', 'cursed-win', 'draw', 'blessed-loss']);

// The decision itself: our own score, the move number and any proof in, an action or null out,
// streaks updated. Deliberately a pure function of the config and its arguments -- this is the half
// that decides to end a game, and it is worth being able to run it rather than reason about it.
function end_game_action(cp, fullmove, proved) {
    if (!Number.isFinite(cp)) {                 // no score: no evidence, and the count starts again
        resign_streak = draw_streak = 0;
        return null;
    }
    // A mate score needs no special case: being mated is a very negative number, which is already
    // past any threshold anyone would set.
    if (config.auto_resign && cp <= -auto_resign_cp() && !TB_NOT_LOST.has(proved)) resign_streak++;
    else resign_streak = 0;
    if (config.auto_draw && Math.abs(cp) <= auto_draw_cp() && fullmove >= AUTO_DRAW_MIN_FULLMOVE
        && proved !== 'win') draw_streak++;
    else draw_streak = 0;
    if (resign_streak >= END_GAME_STREAK) return 'resign';
    if (draw_streak >= END_GAME_STREAK) return 'draw';
    return null;
}

// HOW FAR INTO THE GAME WE ARE. NOT from the FEN: the panel's position is SCRAPED FROM THE BOARD,
// and neither site's DOM carries the move counters -- every live scrape reads "0 1" (measured on
// lichess 2026-09-04, and it is why the draw offer did not fire once in a whole test game).
//
// THE LARGEST OF THREE SOURCES, because none of them can over-count and all of them can under-count:
//
//   * the scraped FEN -- reads "0 1" on every live scrape, so it only helps on a set-up position;
//   * the replayed board (game_board(), the one contempt uses) -- authoritative WHEN the start
//     position carried counters, which is the panel's own set-up FEN path;
//   * the ply count -- always available, and right whenever the game was watched from move one.
//
// The replay alone is NOT enough, and that was measured rather than reasoned: lichess's start
// position reaches the panel as a placement-and-turn string (fenToPuzString in the content script
// drops castling, en passant AND the counters), so a game joined at move 40 replays from a board
// that believes it is move 1. Taking the board's number on its own therefore made this WORSE than
// the arithmetic it replaced -- proved live on 2026-09-12, a from-position game at move 40 that
// never opened Auto Draw's "not before move 20" gate.
function game_fullmove() {
    let fromBoard = 0;
    try {
        const board = game_board();
        if (board) fromBoard = parseInt(String(board.fen()).split(' ')[5]) || 0;
    } catch (e) { /* a position the replay cannot reproduce simply does not vote */ }
    let fromFen = 0;
    try { fromFen = parseInt(String(last_eval.fen).split(' ')[5]) || 0; } catch (e) { /* variant fen */ }
    const plies = String(last_pos.moves || '').trim().split(/\s+/).filter(Boolean).length;
    return Math.max(fromBoard, fromFen, Math.floor(plies / 2) + 1);
}

function resign_gave_up(reason) {
    resign_refused = true;
    end_game_sent = ''; end_game_key = ''; end_game_last = null;
    set_idle_reason(reason === 'no-effect'
        ? i18n('panel.msg.resign_no_effect', 'Auto Resign pressed resign, but the game did not end (a confirm step may still be open), so the game goes on.')
        : i18n('panel.msg.resign_failed', 'Auto Resign could not find the resign button here, so the game goes on.'));
    idle_hold_until = Date.now() + 10000;
}

// Reads the current position's score, asks the rule above, and sends the click ONCE. Returns the
// action so the caller can decline to also play a move into a game it just resigned.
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

// ---- THE PLAYER BOOK: somebody's openings, played the way they play them -----------------------
// Opponent Prep asks the public archive about the person across the board and tells you what it
// found. This asks it about a person YOU name -- yourself, or a titled player whose openings you
// want to borrow -- and then PLAYS what came back, weighted by how often they played it. Prep, not
// statistics: no engine veto and no minimum beyond a single repeat, because second-guessing a
// repertoire is exactly what choosing one is meant to end.
//
// It is a book, so it runs out: past the opening horizon, or in a position that player never had,
// it returns nothing at all and the engine's move stands. Nothing is deferred and nothing is
// awaited -- the lookup lands between moves or it does not, like every other book here.
const PLAYER_BOOK_MAX_PLY = 24;   // the same opening horizon Opponent Prep uses
const PLAYER_BOOK_MIN = 2;        // played at least twice: once is an accident, not a repertoire
let player_book = null;           // 'placement turn' -> {uci: count}, that player's moves only
let player_book_for = '';         // site|user|filter we already asked about, so we ask once
let player_book_games = 0;
let player_book_failed = null;    // {who: key, at}: the last lookup that failed (see LOOKUP_RETRY_MS)

// "name", "lichess:name", "chesscom:name" -> {site, name}. A bare name means the site you are on,
// which is the common case and the one nobody should have to spell out. null when there is nothing
// usable in the box, which is also what an empty box gives.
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

// ONCE PER PLAYER, NOT ONCE PER PAGE LOAD. "One fetch per session" meant one fetch per RELOAD: every
// navigation on a single-page site, every settings change that restarts the panel, pulled the whole
// archive down again -- hundreds of games for a book that had not changed. The built book is kept in
// chrome.storage.local under the same key the fetch is latched on, so a reload reads it back with no
// request at all. A repertoire is not a thing that moves in an afternoon, and the cache expires
// anyway; switching player or filter is a different key and fetches.
const PLAYER_BOOK_TTL_MS = 7 * 24 * 60 * 60 * 1000;   // a week: long enough to be worth it, short
                                                      // enough that a repertoire change lands
const PLAYER_BOOK_CACHE_KEY = 'player_book_cache';
const PLAYER_BOOK_CACHE_MAX = 400000;                 // chars of JSON; a book bigger than this is
                                                      // not worth the storage quota it would take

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

// Ask once per player, per filter. The key carries the wins-only flag because switching that is a
// different book from the same games, and a book that did not rebuild would silently be the old one.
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
        // A failed lookup un-latches so the next position tries again -- a worker that was asleep,
        // or an archive that was briefly down, must not cost the book for the whole session.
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
        // "No public games" latches for this session but is not written down for a week: a new
        // account's first games should reach the book on the next page load.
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
    // STANDARD CHESS ONLY, like the explorer and the .bin book: the book is standard games replayed from
    // the standard start, and Atomic, Three-check, King of the Hill and Antichess start from the same
    // array, so their first positions matched and Autoplay played those moves unvetoed
    if (config.variant && config.variant !== 'chess') return null;
    const [placement, turn] = String(fen).split(' ');
    if (((turn === 'w') ? 'white' : 'black') !== our_side()) return null;
    const at = player_book.get(`${placement} ${turn}`);
    if (!at) return null;
    const total = Object.values(at).reduce((sum, n) => sum + n, 0);
    return (total >= PLAYER_BOOK_MIN) ? at : null;
}

// Weighted random over what they actually played -- the same rule the explorer book uses, on a much
// smaller sample. The rail's own legality check still stands after this returns.
function player_book_pick(fen) {
    const at = player_book_at(fen);
    if (!at) return null;
    const entries = Object.entries(at);
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    let roll = Math.random() * total;
    for (const [uci, n] of entries) if ((roll -= n) <= 0) return uci;
    return entries[entries.length - 1][0];
}

// The readout line, on the positions the book actually covers: who it is and what they mostly play.
function player_book_label() {
    const at = player_book_at(last_eval.fen);
    if (!at) return '';
    const [uci, n] = Object.entries(at).sort((a, b) => b[1] - a[1])[0];
    const who = parse_player_book_user();
    return i18n('panel.msg.player_book', 'Book: {who} plays {move} here ({n}x)',
                {who: who ? who.name : '?', move: notate(last_eval.fen, uci), n});
}

// ---- TWO ENGINES AT ONCE: what a human of a chosen rating would play HERE -----------------------
// The engine answers "what is best". A human net answers "what does a player of this strength
// actually play". They are different questions, and the interesting positions are the ones where
// the answers come apart -- that gap is where a human loses the game, and it is invisible while
// only one of them is on screen.
//
// It costs one forward pass on a net that is already loaded for the threat reply (same client, same
// rating dial), and it reuses that pass's cache -- so with Human Reply also on, the second opinion
// is free.
const SECOND_OPINION_LOW = 0.10;   // the engine's move played less than a tenth of the time by a
                                   // player of this rating: that is a real disagreement, not noise
function request_second_opinion(fen, best) {
    if (!config.second_opinion) return;
    if (config.variant && config.variant !== 'chess') return;   // the nets know one game
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(best || '')) return;
    // Once per position, latched ON last_eval: a module variable outlived every rebuild of last_eval
    // (a settings change or engine restart re-pushes the SAME fen and drops the answer), so the
    // Second Opinion stayed gone until the next move.
    if (last_eval.secondOpinionAt === fen) return;
    last_eval.secondOpinionAt = fen;
    const elo = threat_human_elo();   // an answer asked at the old rating must not land under the new one
    safety_human_choices(fen).then((list) => {
        if (!list || !list.length || last_eval.fen !== fen || threat_human_elo() !== elo) return;
        // The net's whole answer is kept, not a verdict on `best`: the ask latches on the first
        // (depth-1) frame, and the engine's move it would be judged against changes as the search
        // deepens -- the label said "almost never the engine's" about the engine's own final move.
        // second_opinion_disagrees() judges against the move on screen.
        last_eval.secondOpinion = {uci: list[0].uci, prob: list[0].prob, list};
        update_best_move(null);
        draw_moves();
    }).catch(() => {});
}
// The Human Reply rating is this net's rating too: drop the answer and ask again at the new one, or
// the label prints the new rating beside the old net's move and percentage. The per-fen choices
// cache is cleared here because it is read before ensure_threat_human gets to retune (and clear) it.
function second_opinion_rating_changed() {
    last_eval.secondOpinion = null;
    last_eval.secondOpinionAt = '';
    safety_human_cache.clear();
    if (last_eval.fen && last_eval.bestmove) request_second_opinion(last_eval.fen, last_eval.bestmove);
}

// "Disagrees" is not "picked another move" -- two moves can be near-equal to a human net. It is the
// net rating the ENGINE's CURRENT move (the same lines[0] the H arrow is checked against) as one this
// player would rarely find.
function second_opinion_disagrees(o) {
    const best = last_eval.lines?.[0]?.move || last_eval.bestmove;
    if (!o || !best || o.uci === best) return false;
    const forEngine = (o.list || []).find(m => m.uci === best);
    return (forEngine ? forEngine.prob : 0) < SECOND_OPINION_LOW;
}

function second_opinion_label() {
    const o = config.second_opinion ? last_eval.secondOpinion : null;
    if (!o) return '';
    const move = notate(last_eval.fen, o.uci);
    const pct = (o.prob * 100).toFixed(0);
    return second_opinion_disagrees(o)
        ? i18n('panel.msg.second_opinion_off', 'A {elo} plays {move} ({pct}%) - and almost never the engine\'s',
               {elo: threat_human_elo(), move, pct})
        : i18n('panel.msg.second_opinion', 'A {elo} plays {move} ({pct}%)',
               {elo: threat_human_elo(), move, pct});
}

// ---- Suggest a Human Error: the panel half (the choice itself is HUMAN ERROR above) --------------
// Computed ONCE per position, when the search has settled, and kept: the suggestion must not change
// under the reader between frames. "Settled" is the first frame at HUMAN_ERROR_MIN_DEPTH with the
// whole line list in (an open-ended search with Autoplay off never sends a final bestmove until the
// position changes), or the bestmove if that comes first. Depth 12 is a judgement, not a measurement:
// deep enough that the 5% edge is not an early-iteration swing, shallow enough to show within a
// couple of seconds on a 20-line search.
const HUMAN_ERROR_MIN_DEPTH = 12;
const HUMAN_ERROR_COLOR = '#a0522d';   // sienna: in no LINE_COLORS, forced, book, threat or refutation family
let human_error_state = {fen: '', pick: null, done: false, basis: ''};

// A Maia option is on (Human-Like Mistakes is, by default), so its net is (or is being) loaded. This
// option never asks for the 88 MB download on its own: without one of these it picks from the
// engine's lines alone.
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

// The suggestion for the position on screen, or null.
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
    return `<span style="color:${user_color('arrow_color_human_error', HUMAN_ERROR_COLOR)}">${text}</span>`;
}

function human_reply_label() {
    if (!config.threat_analysis || !config.threat_human || !last_eval.humanReply) return '';
    const r = last_eval.humanReply;
    return i18n('panel.msg.human_reply', 'A {elo} likely replies {move} ({pct}%)',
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

// See the config note: values <= 1 are the pre-3.1.229 fraction, everything else is a percentage.
function read_arrow_opacity() {
    const raw = JSON.parse(MephistoConfig.get('arrow_opacity'));
    if (!Number.isFinite(raw) || raw <= 0) return 75;
    // < 1, not <= 1: the slider's own stop 1 (1%) must not read as the old fraction 1.0, full
    // strength. A pre-3.1.229 value of exactly 1.0 now reads 1%, the one cost of that.
    return Math.max(1, Math.min(100, raw < 1 ? Math.round(raw * 100) : Math.round(raw)));
}

// The configured opacity (Arrow Opacity, a percentage) applied to this overlay's own baseline alpha.
function arrow_alpha(base) {
    const pct = Number(config.arrow_opacity);
    const frac = (Number.isFinite(pct) ? pct : 75) / 100;
    // scaled against this overlay's own baseline, so the slider at 75 leaves every arrow exactly as
    // it has always looked; floored so the slider's bottom end cannot render an invisible arrow
    return Math.max(0.05, Math.min(1, base * (frac / 0.75))).toFixed(3);
}

// WHOSE SIDE AN ARROW'S NUMBER IS FROM (Arrow Evals From). 'white' is the panel's own convention;
// 'mine' is the side you play (the board's orientation on an analysis board), so + is always good
// for you; 'mover' is the side whose move the arrow is, so + is always good for whoever plays it.
// One switch for the engine's arrows (panel and Help Mode) and the ones you draw: a +1.2 on the
// board must never mean one side on one arrow and the other on the next.
// (the list is inline, not a const: the config is read at boot, above this line, and a const
// there is still in its temporal dead zone)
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

// An arrow's own evaluation, from the side Arrow Evals From names (White by default, see
// arrow_pov_sign), so a line reads the same on the board and in the panel. Mate is written as #N
// rather than as a centipawn score, because a mate is not a number of pawns: #3 is a mate for the
// side named, #-3 a mate against it.
function arrow_label(line) {
    // A human model's lines all carry ONE position eval (a single forward pass), so an eval label
    // says nothing -- the number that identifies a Maia line is how likely the move is. It rides
    // whichever numbering toggle is on: for a human model the probability IS the ranking, so it
    // belongs wherever a rank or a label would have gone. Both toggles off still means a bare arrow.
    if (line?.maiaprob != null) {
        return (config.arrow_rank || config.arrow_labels) ? `${Math.round(line.maiaprob / 100)}%` : '';
    }
    if (!line || !config.arrow_labels) return '';
    // line.score / line.mate are stored White-relative already (on_engine_response flips the UCI
    // side-to-move score once). Flipping by `turn` again here wrote the side-to-move's view on every
    // Black-to-move arrow while the tooltip and the panel said White's, and Math.abs made a mate FOR
    // you and a mate AGAINST you both read #3.
    const sign = arrow_pov_sign(turn);
    if (Number.isFinite(line.mate) && line.mate !== 0) return `#${sign * line.mate}`;
    if (!Number.isFinite(line.score)) return '';
    const cp = sign * line.score / 100;
    return (cp > 0 ? '+' : '') + cp.toFixed(2);
}

// The piece image a drop or promotion arrow shows. IN THE PAGE a root-relative path resolves against
// the SITE, so "/res/chesspieces/..." became a request to chess.com or lichess itself -- in their
// server logs and the page's Resource Timing -- for a file only this extension has. The board already
// uses the inlined data: URIs the worker ships (PANEL_ASSETS); arrows now use them too, and draw no
// image rather than fall back to a path in the page. The toolbar popup is our own page, so its path
// is fine.
function arrow_piece_src(id) {
    if (PANEL_ASSETS?.pieces?.[id]) return PANEL_ASSETS.pieces[id];
    if (IS_CONTENT_SCRIPT) return '';
    const [pieceSet, ext] = config.pieces.split('.');
    return `/res/chesspieces/${pieceSet}/${id}.${ext}`;
}

// The colour of the piece a promotion or drop arrow shows: the side making THAT move. `turn` is the
// side to move in the analysed position, so it is right only for the even plies of a line walked from
// it; the threat, the human reply and the odd plies are the opponent's, and they showed OUR piece (a
// white queen on d1 for Black's d2d1q).
function arrow_side(ply = 0) {
    if (ply % 2 === 0 || !turn) return turn;
    return turn === 'w' ? 'b' : 'w';
}

function draw_move(move, color, overlay, stroke_width = 0.225, rank = 0, label = '', side = turn) {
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

    function get_coords(move) {
        const {x: x0, y: y0} = get_coord(move.substring(0, 2));
        const {x: x1, y: y1} = get_coord(move.substring(2, 4));
        return {x0, y0, x1, y1}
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
            </svg>
        `);
    } else {
        const coords = get_coords(move);
        const x0 = 0.5 + (coords.x0 - 1);
        const y0 = 8 - (0.5 + (coords.y0 - 1));
        const x1 = 0.5 + (coords.x1 - 1);
        const y1 = 8 - (0.5 + (coords.y1 - 1));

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
                ${arrow_badge_svg(x1, y1, color, rank, label)}
            </svg>
        `);

        if (move.length === 5) {
            const imgX = 43 * (coords.x1 - 1);
            const imgY = 43 * (8 - coords.y1);
            const pieceIdentifier = side + move[4].toUpperCase();   // 'q' -> wQ, the file / asset name
            const piecePath = arrow_piece_src(pieceIdentifier);
            if (piecePath) overlay.insertAdjacentHTML('beforeend', `
                <img style='position: absolute; z-index: -1; left: ${imgX}px; top: ${imgY}px; opacity: 0.4;' width='43px'
                    height='43px' src='${piecePath}' alt='${pieceIdentifier}'>
            `);
        }
    }
}

// The rank badge and the eval, drawn at the arrow's HEAD -- the square the move lands on, which is
// where the eye already is. Board units (the viewBox is 0..8), so it scales with the board.
function arrow_badge_svg(x1, y1, color, rank, label) {
    if (!rank && !label) return '';
    const parts = [];
    if (rank) {
        parts.push(`<circle cx='${x1}' cy='${y1 - 0.34}' r='0.17' fill='${color}' opacity='0.92'/>` +
            `<text x='${x1}' y='${y1 - 0.34}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.24' font-weight='700' fill='#fff'>${rank}</text>`);
    }
    if (label) {
        // escaped: a score is ours, but this string is interpolated into markup and a `#` mate is
        // one character away from being something else if the source ever changes
        const safe = String(label).replace(/[<>&]/g, '');
        parts.push(`<text x='${x1}' y='${y1 + 0.42}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.30' font-weight='700' fill='${color}' opacity='0.95'` +
            ` stroke='#000' stroke-width='0.05' paint-order='stroke'>${safe}</text>`);
    }
    return parts.join('');
}

// replaceChildren, NOT a remove-elements loop: that loop took the elements and left every template's
// indentation behind as text nodes, and each insert re-parsed the pile. Measured with the real
// draw_move: 4.9 ms of arrow drawing per search on a fresh panel, 584 ms after 500 searches (1.3 MB
// of whitespace); flat ~2 ms with this and insertAdjacentHTML. Same elements, same rendering.
function clear_annotations() {
    PANEL_ROOT.getElementById('move-annotations').replaceChildren();
    PANEL_ROOT.getElementById('response-annotations').replaceChildren();
    PANEL_ROOT.getElementById('net-annotations')?.replaceChildren();
}

function toggle_calculating(on) {
    prog = 0;
    is_calculating = on;
    if (is_calculating) {
        // Depth-1 streams in a few ms and replaces this line with the real eval + move (see the
        // `info depth` branch: `on_engine_best_move(arr[0], arr[1]); on_engine_evaluation(...)`).
        // Show ONLY the progress bar in the gap -- the old "Calculating..." placeholder made the
        // panel look frozen for a moment when in fact it was already searching. Anything remembered
        // from the previous position is stale, so we clear the text rather than leave it there.
        update_best_move(`<progress id='progBar' value='2' max='100'>`);
    }
}

// The content script decided `backend`, because its coordinates depend on it (see useBackend).
// Failure comes back as a value, not a rejection: the toolbar popup answers over a runtime message,
// which cannot carry one. The notice is held because the next engine frame would clear it.
function backend_refused(e) {
    console.warn('Mephisto: python backend did not answer:', e);
    bgTrace('backend click refused', {e: String(e)});
    // A clicker that ANSWERED with an error is running: "Start mephisto-clicker.py" sent the user
    // looking for a problem that was not there. Its own reason is shown.
    // A 404 is a copy started before /performDrag existed: updating the
    // extension replaces the file, not the process that is already running it.
    set_idle_reason(e && e.backendStatus === 404
        ? i18n('panel.msg.backend_old', 'The running mephisto-clicker.py is an older copy without drag support, so this move used normal clicks. Restart it from this version\'s src/scripts folder.')
        : e && e.backendStatus
        ? i18n('panel.msg.backend_error', 'mephisto-clicker.py answered with an error ({reason}), so moves are using normal clicks for now. Its window shows the details.',
               {reason: e.backendReason})
        : i18n('panel.msg.backend_down', 'Python Backend is not answering on localhost:8080, so moves are using normal clicks. Start mephisto-clicker.py, or switch the setting off.'));
    idle_hold_until = Date.now() + 10000;
    return {backendFailed: true};
}

// Chrome would not attach its debugger to the game tab (another extension's frame in the page, a
// policy), so the click never happened. It used to be logged and answered like a click, and Autoplay
// re-played the same move every few seconds with nothing on the panel.
// Said here, held like the backend notice, and answered as a refusal so the page does not re-issue it.
function debugger_refused(err) {
    console.warn('Mephisto: Chrome refused the debugger click:', err);
    bgTrace('debugger click refused', {e: String(err)});
    set_idle_reason(err_line('MPH-E10', {detail: String(err).replace(/^Error: /, '').slice(0, 120)}));
    idle_hold_until = Date.now() + 10000;
    return {clickRefused: String(err)};
}

async function dispatch_click_event(x, y, tabId, travelMs, sentAt, backend) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        // NaN/undefined coords (e.g. a crazyhouse drop move) serialize badly and the debugger rejects them
        console.warn(`Ignoring click with invalid coordinates: (${x}, ${y})`);
        return;
    }
    if (backend) {
        // the python clicker moves the real mouse itself
        try { await request_backend_click(x, y); return; } catch (e) { return backend_refused(e); }
    }
    return request_debugger_click(x, y, tabId, travelMs, sentAt);
}

async function dispatch_drag_event(x1, y1, x2, y2, tabId, travelMs, backend) {
    if (![x1, y1, x2, y2].every(Number.isFinite)) {
        console.warn(`Ignoring drag with invalid coordinates: (${x1}, ${y1}) -> (${x2}, ${y2})`);
        return;
    }
    // A real drag, not two clicks: the content script asks for a drag exactly on the boards where
    // click-click does not play (mustDrag), and two backend clicks answered OK there while the move
    // looped. travelMs carries the content script's drag floor.
    if (backend) {
        try { await request_backend_drag(x1, y1, x2, y2, travelMs); return; }
        catch (e) { return backend_refused(e); }
    }
    const id = await resolve_click_tab(tabId);
    try {
        const r = await chrome.runtime.sendMessage({cdpDrag: true, tabId: id, x1, y1, x2, y2, travelMs});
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

async function request_debugger_click(x, y, tabId, travelMs, sentAt) {
    // chrome.debugger is NOT available to a content script (which is what this file is once the panel
    // lives in-page), so the background owns the attach + Input.dispatchMouseEvent. Still a TRUSTED
    // click -- isTrusted can't tell it from a human one (issue #35 §2). The background traces a
    // mouseMoved cursor path over travelMs before the click (M2); awaiting it paces the move.
    const id = await resolve_click_tab(tabId);
    if (!id) { console.warn('[Mephisto/bg] click dropped: no tab id resolved'); return; }
    // A click MUST settle. The caller awaits it inside the move sequence, and that sequence is what
    // clears the content-script's `moving` guard when it finishes -- so a round-trip that never
    // returns wedges every subsequent move until the 15s stale-latch budget expires. In a hidden tab
    // that is the difference between playing and stopping. Resolve either way and let the move's own
    // verification decide whether it worked; a click we cannot confirm is not worse than no click.
    // reached = content -> panel -> here. Everything before the worker is asked to do anything.
    const reachedMs = Number.isFinite(sentAt) ? Math.max(0, Date.now() - sentAt) : null;
    const settled = await Promise.race([
        do_debugger_click(id, x, y, travelMs),
        new Promise((r) => setTimeout(() => r('timeout'), CLICK_TIMEOUT_MS)),
    ]);
    if (settled === 'timeout') {
        bgTrace('click TIMED OUT', {x: Math.round(x), y: Math.round(y), ms: CLICK_TIMEOUT_MS});
        console.warn('Mephisto: CDP click did not return in time -- continuing');
        return {reachedMs, timeout: true};
    }
    return {reachedMs, ...(settled || {})};
}

// How long a single click round-trip may take before the move gives up waiting on it. Generous
// against a woken service worker, far below the stale-`moving` budget it exists to keep us out of.
const CLICK_TIMEOUT_MS = 3000;

async function do_debugger_click(id, x, y, travelMs) {
    if (document.hidden) console.log('[Mephisto/bg] CDP click ->', {tab: id, x: Math.round(x), y: Math.round(y)});
    try {
        // sentAt lets the worker measure the hop into itself -- see the note on hopWorstMs.
        const askedAt = Date.now();
        const r = await chrome.runtime.sendMessage({cdpClick: true, tabId: id, x, y, travelMs,
                                                    sentAt: askedAt});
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

async function request_backend_move(x0, y0, x1, y1) {
    return call_backend('http://localhost:8080/performMove', {x0, y0, x1, y1}).then(backend_clicked);
}

async function request_backend_drag(x0, y0, x1, y1, ms) {
    return call_backend('http://localhost:8080/performDrag', {x0, y0, x1, y1, ms: Number.isFinite(ms) ? ms : 0}).then(backend_clicked);
}

// --- Machine calibration ------------------------------------------------------------------------
// The shipped defaults (300ms search) are a number, not a measurement: the same 300ms is a shallow
// search on a laptop and a deep one on a 24-core desktop, so "the defaults" mean different playing
// strengths on different machines. Equal NODES is the thing that travels; equal milliseconds is not.
//
// So: measure the NPS this machine actually reaches during normal play -- no separate benchmark, the
// engine already reports nps on every info line -- and work out the search time that would hit a
// reference node count. Then SUGGEST it. Silently rewriting someone's setting because a heuristic
// had an opinion is exactly the kind of surprise the house rules exist to prevent, so this offers
// the number and applies it only on a click, and only ever offers once per install.
const CALIBRATION_TARGET_NODES = 1_500_000; // ~ what 300ms buys on the reference machine
const CALIBRATION_SAMPLES = 8;              // completed searches to median before saying anything
const CALIBRATION_MIN_MS = 200, CALIBRATION_MAX_MS = 2000;
let nps_samples = [];

function record_nps_sample(nps) {
    if (nps_samples === null) return;                 // already suggested (or dismissed) this install
    if (!Number.isFinite(nps) || nps <= 0) return;
    nps_samples.push(nps);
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
        // ONLY on a genuinely fresh install. The background sets this from chrome.runtime.onInstalled
        // with reason 'install'; a reload or an upgrade does not arm it. Without this the prompt
        // turned up mid-game on an install that had been running for months.
        if (MephistoConfig.get('calibrate_pending') !== 'true') return;
        if (MephistoConfig.get('calibrated') === 'true') return; // already answered
        const sorted = [...samples].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        const want = suggested_compute_time(median);
        // only worth mentioning if it is a real difference, not a rounding nudge.
        // NOTE the two shapes: `calibrate_pending` / `calibrated` are RAW strings -- that is how the
        // service worker writes the flag (background-script.js `{calibrate_pending: 'true'}`) and how
        // both guards above read it -- while every ordinary config key is JSON. `save` (JSON) is also
        // not in scope here: it is local to init_quick_settings, so calling it threw a ReferenceError
        // straight into the catch below and this notice has never once been shown.
        MephistoConfig.set('calibrate_pending', 'false'); // spent: offered once, taken or not
        // A DEPTH needs no calibrating -- that is the whole point of it, and the suggestion is
        // measured in milliseconds. Offering it here would write a time into a box showing plies.
        //
        // Inlined rather than calling searching_by_depth(): this whole function runs inside a
        // try/catch, so a helper that is somehow not in scope would not throw here -- it would
        // silently disable the notice, which is the exact bug the `save` note above records.
        if (config.search_mode === 'depth') return;
        if (Math.abs(want - config.compute_time) < Math.max(100, config.compute_time * 0.25)) return;
        const el = PANEL_ROOT.getElementById('calibrate-notice');
        if (!el) return;
        el.textContent = i18n('panel.calibrated', 'This machine measures {nps}M nps - ', {nps: (median / 1e6).toFixed(1)}) +
            i18n('panel.calibrated_apply', 'Search Time {want}ms matches the reference strength (now {now}ms). Tap to apply.',
                {want, now: config.compute_time});
        el.hidden = false;
        el.onclick = (e) => {
            e.preventDefault();
            config.compute_time = want;
            MephistoConfig.set('compute_time', JSON.stringify(want)); // ordinary config key -> JSON
            MephistoConfig.set('calibrated', 'true');                 // raw flag, read as === 'true'
            const box = PANEL_ROOT.getElementById('qs_search');
            if (box) box.value = want;
            el.hidden = true;
            push_config();
            console.log(`Mephisto: search time calibrated to ${want}ms from ${(median / 1e6).toFixed(2)}M nps`);
        };
        el.onkeydown = notice_key;
    } catch (e) { /* a suggestion is a nicety -- never let it break the panel */ }
}

// --- WHICH ENGINE THIS MACHINE SHOULD RUN --------------------------------------------------------
// The dropdown offers every engine and no guidance, so a two-core laptop defaults into the 112MB net
// and crawls. The core count is known and the speed is MEASURED rather than guessed: the live search
// already reports nps for the engine in use, and the candidate is benched on its own offscreen
// client at a fixed depth before a word is said. Nothing switches by itself -- it is offered once,
// per install, and applied on a click.
//
// ponytail: the candidate list is two deep -- an installed native Stockfish, else the small net. A
// bench of EVERY engine would load every bundled net (half a gigabyte) to answer a question these
// two candidates already answer, and it would do it on the machine least able to afford it.
const ENGINE_ADVICE_CORES = 4;        // above this the heavy net is fine; say nothing
const ENGINE_ADVICE_MARGIN = 1.5;     // measured speed-up worth interrupting someone for
const ENGINE_ADVICE_DEPTH = 12;       // the depth floor the live nps samples are taken at, so the
                                      // two numbers compared are the same kind of measurement
const ENGINE_ADVICE_SAMPLES = 4;      // live readings before the current engine's speed is settled
const ENGINE_ADVICE_TIMEOUT = 30000;  // a bench that never finishes must not leave a client behind
const BIG_NET_WASM = ['stockfish-19-nnue', 'stockfish-18-nnue'];
// SF19's small build carries a 1.2MB net and benches MORE nodes than the full one, where SF18
// Small's was 15MB. It is the small recommendation now, and SF18 Small is not in this build.
const SMALL_NET_WASM = 'stockfish-19-small-nnue';
let advice_nps = [];                  // live nps readings for the engine in use (null once spent)

// The whole decision, with nothing to look up: every input is passed in, so it can be run.
// `nativeSf` is the id of a native Stockfish whose host answered the probe, or null.
function engine_advice({engine, cores, nativeSf, currentNps, candidateNps}) {
    if (!BIG_NET_WASM.includes(engine)) return null;   // only the heavy defaults are worth advising off
    // A native host is the same engine without the browser tax, and it is already installed -- no
    // measurement needed to prefer it, and no bench worth spending on a machine this size.
    if (nativeSf) return {engine: nativeSf, why: 'native'};
    if (!(cores > 0) || cores > ENGINE_ADVICE_CORES) return null;
    if (!(currentNps > 0) || !(candidateNps > 0)) return null;
    // MEASURED, not assumed: the small net is not automatically faster, and on a machine that keeps
    // up with the big one there is nothing to say.
    if (candidateNps < currentNps * ENGINE_ADVICE_MARGIN) return null;
    return {engine: SMALL_NET_WASM, why: 'small', currentNps, candidateNps};
}

// The first native Stockfish still visible in the dropdown. hide_unavailable_natives() has already
// hidden the ones whose host did not answer, so "visible" IS "installed" -- and reading the list
// rather than a table of engine ids keeps this working on a build with a different lineup.
function installed_native_sf() {
    const sel = PANEL_ROOT.getElementById('qs_engine');
    if (!sel) return null;
    const opt = [...sel.options].find(o => !o.hidden && /^sf/.test(o.value)
                                           && NATIVE_ENGINES.includes(o.value));
    return opt ? opt.value : null;
}

// One fixed-depth search on an ISOLATED offscreen client: its own engine instance, its own client
// id, and nothing of it reaches the panel's parser. Resolves the nps of the deepest iteration that
// reached the target depth, or null if anything at all goes wrong.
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
            // The bench competes for the very cores this is about, so it waits for an idle panel
            // rather than stealing from a search in progress. search_active, not is_calculating: that
            // one flips false on the depth-1 paint, so it was false at every depth-12 sample and the
            // bench always ran beside the live search, measuring the small net on contended cores.
            // The retry comes from the WASM bestmove branch. A panel that
            // only ever runs `go infinite` never idles, so it is never benched -- no advice beats a
            // biased one.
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
            '{name} is installed and runs outside the browser, which is faster here. Tap to switch.',
            {name: nameOf(advice.engine)})
        : i18n('panel.engine_advice_small',
            '{cores} cores here: {from} measures {a}k nps, {to} measures {b}k. Tap to switch.',
            {cores: navigator.hardwareConcurrency || 0, from: nameOf(config.engine), to: nameOf(advice.engine),
             a: Math.round(advice.currentNps / 1000), b: Math.round(advice.candidateNps / 1000)});
    el.hidden = false;
    el.onclick = (e) => {
        e.preventDefault();
        el.hidden = true;
        // The dropdown's own change handler owns everything a switch entails (the variant coupling,
        // the budget rule, stopping the old engine, the reload). Driving it is the whole apply.
        sel.value = advice.engine;
        sel.dispatchEvent(new Event('change'));
    };
    el.onkeydown = notice_key;
}

// #calibrate-notice and #engine-notice have no href (see popup.html), so an <a> no longer turns
// Enter into a click by itself. Enter and Space do it here, as for the other role=button controls.
function notice_key(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.currentTarget.click();
}

function check_for_update() {
    const el = PANEL_ROOT.getElementById('update-notice');
    if (!el) return;
    // WHAT CHANGED OUTRANKS EVERYTHING. Straight after a self-update, the one thing worth saying is
    // what you just got -- telling someone about the NEXT update, or about missing engines, on the
    // first panel open after an install would bury it. Shown once and cleared, and only when the
    // note is for the version actually running (a note left by a rollback is not news).
    try {
        chrome.storage.local.get('mephisto_whats_new', ({mephisto_whats_new: note}) => {
            if (chrome.runtime.lastError || !note ||
                note.version !== chrome.runtime.getManifest().version) return check_for_update_assets(el);
            chrome.storage.local.remove('mephisto_whats_new');
            el.textContent = note.headline
                ? i18n('panel.updated_to_with_note', 'Updated to v{v} - {note}',
                    {v: note.version, note: note.headline})
                : i18n('panel.updated_to', 'Updated to v{v}', {v: note.version});
            el.hidden = false;
            const url = `https://github.com/${UPDATE_REPO_SLUG}/releases/tag/v${note.version}`;
            el.href = url;
            el.onclick = (e) => { e.preventDefault(); chrome.runtime.sendMessage({openUrl: url}); };
        });
    } catch (e) { /* extension context gone */ }
}

// The original body of check_for_update: what it did before the what's-new note took precedence.
function check_for_update_assets(el) {
    if (!el) return;
    // AN INCOMPLETE INSTALL OUTRANKS AN AVAILABLE UPDATE. If the engines are missing there is no
    // point telling someone a newer version exists -- the build they have cannot run at all, and the
    // fix is the FULL archive rather than whatever is newest. Checked first, and it short-circuits.
    try {
        chrome.runtime.sendMessage({assetsCheck: true}, (res) => {
            if (chrome.runtime.lastError || !res || res.ok) return check_for_update_version(el);
            el.textContent = i18n('panel.incomplete_install',
                'Engines missing - you have the update-only download. Get the full zip.');
            el.href = `https://github.com/${UPDATE_REPO_SLUG}/releases/latest`;
            el.hidden = false;
            el.onclick = (e) => {
                e.preventDefault();
                chrome.runtime.sendMessage({openUrl: el.href});
            };
        });
    } catch (e) { /* extension context gone */ }
}

function check_for_update_version(el) {
    try {
        chrome.runtime.sendMessage({updateCheck: true}, (res) => {
            // the version compare lives in the SW (isNewer) -- one implementation, not two
            if (chrome.runtime.lastError || !res || res.error || !res.latest || !res.newer) return;
            // ALREADY INSTALLED, JUST NOT RELOADED YET. getManifest() reports the running version,
            // and a self-update writes files that Chrome has not picked up -- so `newer` stays true
            // against a version already on disk and the notice offered an update you had. The
            // installer records what it wrote; if that is the release being offered, say nothing.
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
    el.hidden = false;
    // Set the REAL destination on the anchor. Belt and braces: in the toolbar popup a plain
    // target="_blank" works on its own, and if the handler below ever fails to run, the link
    // still goes to the release rather than to whatever page the panel is sitting on.
    const url = res.url || `https://github.com/${UPDATE_REPO_SLUG}/releases/latest`;
    el.href = url;
    el.onclick = (e) => {
        e.preventDefault();   // in-page, target="_blank" is unreliable -- let the worker open it
        chrome.runtime.sendMessage({openUrl: url});
    };
    // The panel cannot run the install itself (it lives in the page's isolated world, where there is
    // no showDirectoryPicker and no access to the extension's IndexedDB), so an install click hands
    // off to the worker, which opens the settings page and lets it run.
    // WHERE THE NOTICE SENDS YOU depends on whether self-updating is switched ON, not on whether
    // it happens to be fully set up:
    //   off            -> the release page, which is the only way to get it
    //   on + ready     -> install it, one click, no page to visit
    //   on, not ready  -> the Updates section, where the missing piece (a folder, a permission)
    //                     is chosen -- sending someone to GitHub there is sending them to do by
    //                     hand the thing they already asked the extension to do for them.
    chrome.runtime.sendMessage({updateReady: true}, (ready) => {
        if (chrome.runtime.lastError) return;
        if (ready?.ok) {
            el.textContent = i18n('panel.update_install_now',
                'Update available - v{latest} (you have v{current}) - click to install',
                {latest: res.latest, current: res.current});
            el.onclick = (e) => {
                e.preventDefault();
                chrome.runtime.sendMessage({startUpdate: true});
            };
        } else if (ready?.enabled) {
            el.textContent = i18n('panel.update_finish_setup',
                'Update available - v{latest} - finish setting up automatic updates',
                {latest: res.latest});
            el.onclick = (e) => {
                e.preventDefault();
                chrome.runtime.sendMessage({openUpdates: true});
            };
        }
    });
}

// THE ROUTE, NOT THE GAME. A game page's path IS the game id (chess.com /game/live/<id>, lichess's
// 8 or 12 character id, the longer one including the player's own), and the report is meant for a
// public issue: anyone could open the game and see both accounts. Known route
// words are kept, so "which page" still reads; anything else becomes <id>.
const DIAG_ROUTE_WORDS = new Set(['game', 'games', 'live', 'daily', 'play', 'online', 'computer', 'analysis', 'puzzles',
    'puzzle', 'training', 'variants', 'practice', 'custom', 'storm', 'racer', 'streak', 'study', 'tv', 'editor',
    'setup', 'review', 'explorer', 'chess960', 'crazyhouse', '4-player', 'bots', 'friend', 'tournament', 'swiss']);
function diagnostics_path_shape(path) {
    return String(path || '').split('/').map(s => (!s || DIAG_ROUTE_WORDS.has(s.toLowerCase())) ? s : '<id>').join('/');
}

// THE TOOLBAR POPUP IS NOT THE PAGE. It is an extension page with no content script in it, so `site`
// is undeclared there and location.hostname is the extension id, the per-install identifier the
// report must never carry, the path was the popup's own file, and
// self.MephistoContent never exists, so every report said "no page script" for a live tab (CONTEXT-4).
// The tab answers those three itself; a tab that cannot answer is reported as such.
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

// Everything worth knowing about a failure, in one paste. The worker holds the trace ring and
// the things only it can see (bundled assets, connected hosts, granted permissions); the panel
// adds what only IT knows -- what is on screen, and why it last did nothing.
//
// NOT a toolbar button: that row is absolutely positioned by id on a 45px pitch and its own
// comment does the arithmetic showing five is exactly what fits. A sixth fell out of the layout
// and landed on the board. It is a hotkey and a settings button instead.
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
        // Every toggle that changes what the panel DOES, including the newer ones: a report that
        // omits them cannot explain a board with an extra red line on it or a PGN full of
        // comments, and "which switches were on" is the first question any report raises.
        toggles: ['autoplay', 'premove', 'help_mode', 'manual_mode', 'humanize', 'puzzle_mode',
                  'puzzle_capture', 'puzzle_capture_cdp', 'clock_mode', 'mirror_mode',
                  'background_play', 'verbose_log', 'tablebase', 'refute', 'second_opinion',
                  'human_error', 'opp_prep', 'game_log', 'time_trouble',
                  'complexity_clock', 'human_times', 'player_book',
                  'auto_resign', 'auto_draw', 'session_stats']
            .filter(k => config[k]).concat(config.playstyle === 'fighter' ? ['fighter'] : []).join(' ') || 'none on',
        // The page-side script's own view. Without this a dead content script and a page with no
        // board produce byte-identical reports.
        content: page ? page.content : (() => { try { return self.MephistoContent?.status?.() || 'no page script'; }
                          catch (e) { return 'status threw: ' + (e && e.message); } })(),
        // The two halves of a wrong move, which no report carried until one went unexplained:
        // WHICH answer was chosen and where it came from, and (in `content`, as lastAimed) which
        // squares the clicks were actually pointed at. Agreeing but wrong on the board means the
        // answer was wrong; disagreeing means the coordinates were.
        puzzleAnswer: last_puzzle_answer || 'none this session',
    };
    chrome.runtime.sendMessage({diagnostics: ctx}, (res) => {
        if (chrome.runtime.lastError || !res || res.error) {
            return onDone(`Mephisto diagnostics unavailable: ${chrome.runtime.lastError?.message || res?.error || 'no answer'}`);
        }
        copy_text(res.report).then(okd => onDone(okd ? '' : 'Could not write to the clipboard.'));
    });
}

function is_remote() {
    // "remote" = anything that isn't an in-browser WASM engine: HTTP remote-engine.py, a native
    // messaging host, or a cloud provider. The split happens in request_remote_* below.
    return config.engine === 'remote' || uses_native() || uses_cloud();
}

function uses_cloud() {
    return CLOUD_ENGINES.includes(config.engine);
}

// --- Native messaging over a persistent Port to the BACKGROUND worker (connectNative from a
// content script is torn down by Chrome). The Port lets the host STREAM per-depth 'info' frames
// (live depth like Stockfish), ending with a 'done' frame. Each request's onInfo gets the
// intermediate frames; the promise resolves on 'done'.
let native_bg_port = null;
let native_bg_port_name = null; // which engine that port was opened for
// Panel-local, and only ever panel-local: the service worker renumbers every request onto its own
// sequence before it reaches the shared host and renumbers the reply back on the way in. So two panels
// both counting from 1 is fine now -- which it was NOT before, when replies were broadcast and matched
// on this number at the far end, and each tab happily took the other's evaluation.
let native_seq = 0;
const native_pending = new Map(); // id -> {resolve, reject, onInfo}

// engines that speak native messaging (Chrome auto-launches the host, no server) and the port
// name that selects the host in the background worker (see NATIVE_HOSTS there)
function uses_native() {
    return NATIVE_ENGINES.includes(config.engine);
}
function native_port_name() {
    return config.engine; // sf-native / fairy-native == the host key in NATIVE_HOSTS
}

// Shut down whatever engine is running right now. Used when SELECTING a different engine: the
// offscreen WASM engine is disposed and the native host's port is closed (the background shuts the
// host down when its last port goes), so the engine you just left stops instead of idling loaded.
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
    // The port is per ENGINE. Switching engines re-opens the panel but does not reload this script,
    // so a cached port would still be wired to the engine you switched AWAY from -- the old host
    // kept running (burning cores on a stale search) and, worse, the new engine's requests went to
    // it. Drop the port whenever the selected engine no longer matches the one it was opened for;
    // the background kills a host once its last port closes.
    const want = native_port_name();
    if (native_bg_port && native_bg_port_name !== want) {
        try { native_bg_port.disconnect(); } catch (e) { /* already gone */ }
        native_bg_port = null;
        for (const pend of native_pending.values()) pend.reject(new Error('engine switched'));
        native_pending.clear();
    }
    if (native_bg_port) return native_bg_port;
    native_bg_port_name = want;
    native_bg_port = chrome.runtime.connect({name: want});
    native_bg_port.onMessage.addListener(frame => {
        if (frame.fatal) {
            // Only the worker sends `fatal`, and only when the host could not be started or went away,
            // which in practice means it was never installed. The worker's own text (with the browser's
            // reason) is kept as the detail.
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
        for (const p of native_pending.values()) p.reject(new Error('Native engine background port closed'));
        native_pending.clear();
    });
    return native_bg_port;
}

function native_send(cmd, data, onInfo) {
    const id = ++native_seq;
    return new Promise((resolve, reject) => {
        native_pending.set(id, {resolve, reject, onInfo});
        try {
            native_bg().postMessage({id, cmd, ...data});
        } catch (e) {
            native_pending.delete(id);
            reject(e);
        }
    });
}

// A streamed per-depth update from a native host (already in the panel's line shape). Mirrors the
// WASM `info depth` handling: refresh the eval/best-move display live AND feed premove_tracker.
// Bound to the fen it was requested for, so late frames from a superseded search are ignored.
function on_native_info(info, fen) {
    native_alive = true;                     // it spoke, whatever else happens to this frame
    if (premove_tracker.fen !== fen) return; // stale: position already moved on
    const pvIdx = (info.multipv || 1) - 1;
    // Premove certification for the native engines: track how stable each line's reply is across
    // depths 13 / 14 / latest, exactly like the WASM `info depth` parser -- without this they'd
    // never premove, since certification is what the premove path waits on.
    // Bound by premove_lines rather than a hardcoded 2, to match the WASM parser and
    // premove_instant_reply (which scans idx < premove_lines): on_new_pos sets premove_lines above
    // the engine branch and the remote path configures the matching MultiPV on its host, so
    // Pondering widens the candidate list here exactly as it does for WASM.
    // `!info.bound` is the native equivalent of the WASM parser's lowerbound/upperbound drop. An
    // aspiration re-search carries an UNRESOLVED pv -- the window failed, the engine has not settled
    // on that line -- so it must not feed certification: a late fail-low would re-assert an
    // abandoned 13/14 pair and fire a premove on a reply the engine had discarded.
    // The frame still reaches the display below: depth/eval/nps are fine, only the pv is provisional.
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
            // An info line with a score but NO pv (a dead-drawn or terminal position) left the
            // progress bar in the move line forever, so the panel looked like it was still loading
            // while the eval and depth were plainly updating. Say what's actually happening instead.
            is_calculating = false;
            update_best_move(Number.isInteger(info.depth)
        ? i18n('panel.msg.searching_depth', 'Searching (depth {depth})', {depth: info.depth})
        : i18n('panel.msg.searching', 'Searching'));
        }
    }
}

// Replay a UCI move list onto a starting position, because a cloud provider takes a position and
// nothing else. Returns null rather than a wrong board if any move does not fit -- an answer to the
// wrong position is worse than no answer, and that is precisely the bug this exists to prevent.
function cloud_fen_after(startFen, moves) {
    const list = String(moves || '').trim().split(/\s+/).filter(Boolean);
    if (!list.length) return startFen;
    try {
        const c = new Chess(config.variant, startFen);
        for (const uci of list) {
            // not `rec`: the ladder bans a bare `const rec = c.move(` file-wide, because in
            // forced_chain that shape was a guard that could never run (chess.js throws)
            const applied = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            if (!applied) return null;
        }
        return c.fen();
    } catch (e) {
        return null;
    }
}

// THE PANEL'S SETTINGS AS A REMOTE ENGINE TAKES THEM: the full configure initialize_engine sends a
// native host or remote-engine.py, and what every HTTP /analyse carries beside it (audit 3.1.331
// REMOTEENGINE-1). Built from config each time, so the setters that push one key on their own
// (the Elo, Skill and Personality sliders) are never undone by a stale copy.
function remote_engine_options() {
    return {
        "Hash": config.memory,
        "Threads": config.threads,
        "MultiPV": effective_multipv(), // bumped for Humanize (needs alt-line headroom), like WASM
        "Premove": !!config.premove, // opt-in; engines without the option skip it
        // remote-engine.py skips options the engine doesn't declare, so this is safe everywhere.
        // ALWAYS sent, never omitted-when-standard: the host keeps the last configure it was
        // given (engine_options is a dict it only ever writes into), so leaving these out on the
        // way BACK to Standard left it building Chess960 or Fairy boards for a standard game --
        // the variant was a one-way door. The host handles the explicit standard values
        // (UCI_Variant 'chess' drops the variant net) and skips options an engine doesn't declare.
        "UCI_Chess960": config.variant === 'fischerandom',
        "UCI_Variant": config.variant || 'chess',
        // Same rule as initialize_engine's WASM branch: cap only inside the engine's own range, and SEND the
        // cap's removal. Omitting it left the host at the last cap it was given, and Rodent IV
        // boots with UCI_LimitStrength on. Engines with no Elo option get neither key.
        ...(NO_ELO_ENGINES.includes(config.engine) ? {}
            : config.elo > 0 && config.elo <= (ELO_RANGE[config.engine] || [1320, 3190])[1]
                ? {"UCI_LimitStrength": true, "UCI_Elo": engine_elo()} : {"UCI_LimitStrength": false}),
        // Always sent for Rodent, '---' included: the host keeps the last configure it was given.
        ...(RODENT_ENGINES.includes(config.engine) ? {"Personality": config.rodent_personality} : {}),
    };
}

async function request_remote_configure(options) {
    if (uses_native()) return native_send('configure', {options});
    // A cloud provider has no options to set: one request in, one line out. Silently doing nothing
    // is right here -- posting these to localhost:9090 would hit whatever else is on that port.
    if (uses_cloud()) return null;
    return call_backend('http://localhost:9090/configure', options).then(parse_backend_json);
}

// Variants the dropdown offers that python-chess has no board class for. The native host builds
// every position as a python-chess board, so each analyse of these came back "unsupported variant"
// and Autoplay stopped (3.1.328 audit NATIVE-11). The built-in Fairy-Stockfish plays all four.
// Value = the label key, so the line names the variant the way the dropdown does.
const NATIVE_BOARDLESS_VARIANTS = {duck: 'panel.duck', minihouse: 'panel.minihouse',
                                   seirawan: 'panel.seirawan_s_chess', chaturanga: 'panel.chaturanga'};

async function request_remote_analysis(fen, time, moves = null, depth = null, nodes = null) {
    if (uses_native()) {
        // Said before the round-trip, in words a user can act on, not as the host's raw error.
        const boardless = config.engine === 'fairy-native' && NATIVE_BOARDLESS_VARIANTS[config.variant];
        if (boardless) throw err_fail('MPH-E08', {variant: i18n(boardless, config.variant)}, `no python-chess board for ${config.variant}`);
        // guard streamed frames by the ACTUAL position (moves-mode passes startFen here, but
        // premove_tracker.fen holds the real current fen), so late frames don't leak across moves
        const posFen = premove_tracker.fen;
        // `time` travels WITH a depth, deliberately. The host applies both as one python-chess
        // Limit, where the time is the ceiling that stops an unreachable depth running forever on a
        // slow machine -- and a native search cannot be called back, so an unbounded one is not
        // merely slow, it is unstoppable (see NATIVE_MAX_RT).
        // `nodes` is the Analysis Limit's third unit. A host that predates it ignores the key and
        // searches to the time it was given, which is the same search one notch less precise --
        // never a wrong one.
        // `multipv` carries the width the configure beside it pushes, so the host never searches at
        // the previous width when its threads run the two in the other order. A host from before
        // 3.1.329 ignores the key and still gets the configure.
        return native_send('analyse', {fen, time, moves, depth, nodes, multipv: remote_multipv_set ?? undefined},
            info => on_native_info(info, posFen));
    }
    if (uses_cloud()) {
        // MOVES MODE. On a real game this is called with the game's START position and the moves
        // played since -- what remote-engine.py and the native hosts take, and what carries the
        // repetition history a bare FEN cannot. A cloud provider takes ONE fen and has nowhere to
        // put a move list, so the moves are applied here first. Dropping them is what shipped in
        // 3.1.260, and it meant every cloud answer after the first move was an answer to the
        // STARTING position -- "best move is d2d4" beside a game that had left the opening.
        const target = cloud_fen_after(fen, moves);
        if (!target) throw new Error('could not work out the current position for the cloud engine');
        // A FINISHED POSITION IS NOT A QUESTION. chess-api.com answers a mate or a stalemate with
        // INVALID_INPUT "extendMoveInfo: move must not be undefined", which landed as a red console
        // error at the end of every game it won (3.1.321 audit F5). No legal move is answered here
        // the way a local engine does, and the panel's own game-over branch names the result.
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
        // A THIRD PARTY'S TEXT IS NOT A MOVE until it reads as one. The worker only checks that a
        // move is there, and anything that is not UCI passed move_possible_here and went into the
        // readout's innerHTML as written: markup from the provider, parsed in the site's page (audit
        // 3.1.335 POPUP1-1). These providers play standard chess, so plain UCI is the whole language.
        const uci_ok = (m) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(String(m));
        if (!uci_ok(res.bestmove) || !(res.lines || []).every(l => pv_moves(l?.pv).every(uci_ok))) {
            throw err_fail('MPH-E06', null, 'the cloud engine answered with something that is not a move');
        }
        return res;
    }
    // `nodes` too: remote-engine.py has read it since S5 (nodes > depth > time, `time` the ceiling),
    // but it was never sent, so Analysis Limit = nodes searched the time alone.
    // `multipv` as on the native lane: the configure that pushes a new width is served on another
    // thread, and without the key this search could run first at the old width (audit 3.1.330
    // follow-up L17). An older remote-engine.py ignores it and still gets the configure.
    // `options`: the panel's whole configure, MultiPV aside (the key above wins). The server had them
    // only from the configure initialize_engine sends once, so one started after the panel (what
    // MPH-E02 says to do) or restarted under it played with no Elo cap, and with no UCI_Variant built
    // a Chess960 game as standard chess, whose first castle killed Stockfish (audit 3.1.331
    // REMOTEENGINE-1). It applies only the values that changed.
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
    // AN ERROR ANSWER IS NOT A RESULT. remote-engine.py answers a dead engine (503), a position it
    // cannot build (400) or an internal error (500) as {error: ...}. Returned as a result, it had no
    // bestmove, so the panel took the game-over branch and showed "Stalemate! / Draw" on a live
    // position, with the server's own words never shown. Thrown, it reaches
    // on_remote_error, which prints it -- as the native lane already does with a host's frame.error.
    if (!res.ok || (json && typeof json === 'object' && json.error)) {
        const why = json?.error ? String(json.error) : `HTTP ${res.status}`;
        throw err_fail('MPH-E05', {detail: `remote-engine.py: ${why}`.slice(0, 120)}, `HTTP ${res.status} from ${res.url}`);
    }
    return json;
}

function on_remote_error(err) {
    // "Failed to fetch" is the browser's whole description of a server that is not there, and it was
    // all the panel said: no hint that the Remote Engine is a program you run yourself.
    const unreachable = err instanceof TypeError && !uses_native() && !uses_cloud();
    // NOT INSTALLED IS NOT BROKEN. A Remote Engine nobody started and a native host never installed
    // are states the panel explains in its own line; logged as errors they put red in the console
    // (and in every bug report) for things working as designed (3.1.321 audit F5). Warnings, then;
    // a real failure of an engine that IS there stays an error.
    const expected = unreachable || err?.code === 'MPH-E01' || /native host unavailable/.test(String(err?.message || ''));
    (expected ? console.warn : console.error)('Mephisto:', err?.message || err);
    update_best_move(unreachable ? err_line('MPH-E02') : (err_code_line(err) || err.message));
    toggle_calculating(false);
}

// Through the worker, never a fetch from here: in the page this is a content script, and the site's
// CORS stopped every call before it left (audit 3.1.328 CLICK-1, see the worker's backendFetch).
// The answer is shaped like the fetch Response the callers read: ok, status, url, text().
async function call_backend(url, data) {
    const r = await chrome.runtime.sendMessage({backendFetch: {url, data}});
    if (!r || r.unreachable) throw new TypeError(r?.error || 'Failed to fetch');
    // The worker gave up on a reply before Chrome's 30 s fetch limit could end the worker itself,
    // which would have shown Chrome's raw "message channel closed" text.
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
    // content-script.js pushes positions/clocks straight in (same realm, no messaging)
    // returns the handler's value so a click can be awaited (the click branch returns its dispatch promise)
    // A THROW IN HERE IS INVISIBLE, and that is how a dead panel looks exactly like a quiet one:
    // on_new_pos clears the annotations at the top and redraws them at the bottom, so an exception
    // between the two wipes the arrows and never puts them back -- on every poll, forever, with a
    // console.warn in the PAGE's console that no diagnostics report has ever carried. Trace it.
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
    // Called by the content-script when the panel closes (X button, panel-style change, page unload).
    // Closing means CLOSED. abandon_search() stops the search, PANEL_BOOTED=false makes every
    // incoming position push inert, the engine is shut down, and the held position is forgotten.
    //
    // The engine used to be kept warm here so reopening skipped the net reload / host relaunch --
    // USER CALL: that is not the trade they want. A closed panel now costs nothing at all, and
    // reopening pays a normal engine init.
    //
    // The captured/typed position used to survive too, restored on the next open. Same call: closing
    // is how you say you are done with it. The stash still carries a position across a same-session
    // panel REBUILD (changing Engine or Variant tears the panel down and puts it straight back), which
    // is a different thing and was a real bug when it lost your board -- that behaviour stays.
    suspend: () => {
        clearInterval(fen_poll_timer); fen_poll_timer = null;
        try { keep_alive(false); } catch (e) { /* ignore */ }   // a closed panel moves nothing, so it must not keep the tab audible
        const rebuild = panel_rebuild_pending;   // a panel_reload, not a close
        panel_rebuild_pending = false;
        // A puzzle move waiting out its pre-move pause, and its retry watchdog, die with the panel. The
        // pending move was never sent, so its "already moved" record goes too, or the reopened panel
        // would refuse to play this same position.
        if (puzzle_move_timer) { clearTimeout(puzzle_move_timer); puzzle_move_timer = null; puzzle_last_sent = {key: null, at: 0}; }
        clearTimeout(puzzle_retry_timer);
        // A panel that is not up has nothing to close. Every chess tab loads this file, and in a tab
        // whose floating panel never booted ENGINE_CLIENT is still 'toolbar', the toolbar popup's own
        // client id: that tab's pagehide or the closeOverlay broadcast ran stop_current_engine here and
        // disposed 'toolbar' and 'toolbar:m2' in the offscreen host, killing an open toolbar popup's
        // engine. A panel already suspended tore all of this down then.
        if (!PANEL_BOOTED) return;
        try { abandon_search(); } catch (e) { /* ignore */ }
        try { dispose_threat_human(); } catch (e) { /* ignore */ }
        try { ua_dispose(); user_arrows = []; ua_last_sent = ''; } catch (e) { /* ignore */ }
        engine_hint_arrows = [];   // a reopen must not re-send the closed panel's engine arrows
        setup_fen = null; snap_crop = null; setup_view = null;
        snap_gen++;   // a screen read still in flight lands on a closed panel and is dropped
        try { snap_follow_stop(); } catch (e) { /* ignore */ }
        // setup_fen is null -> clears the stash; a rebuild keeps it for restore_setup_state
        if (!rebuild) { try { stash_setup_state(); } catch (e) { /* ignore */ } }
        try { stop_current_engine(); } catch (e) { /* ignore */ }
        // Drop any manual turn override so reopening auto-adjusts to the current position's real side.
        turn_override = null;
        turn_detected_prev = null;
        PANEL_BOOTED = false;
    },
    // Header king-switch tap: flip the manual side-to-move override from whatever's currently shown.
    // Sticky per position (held across re-scrapes of the same board so you can toggle back and forth),
    // auto-cleared when a real move changes the side or on close. Re-analyses immediately.
    flipTurn: () => {
        // A manually held position (screenshot capture, pasted FEN, or a move played on the panel
        // board) never goes through the scrape path -- that's where turn_override is applied, and it
        // returns early while setup_fen is set. So flip THIS position's turn directly and re-analyse,
        // or the switch is dead exactly when you most need it: a captured board is assumed white to
        // move, and without this you could never move the black pieces.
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
        const cur = last_eval.fen?.split(' ')[1] === 'b' ? 'b' : 'w';
        turn_override = (cur === 'w') ? 'b' : 'w';
        set_turn_switch(turn_override); // instant feedback; the re-analysis repaints it from the FEN
        try { abandon_search(); } catch (e) { /* */ }
        last_eval.fen = '';
        push_config();
    },
};
})();
