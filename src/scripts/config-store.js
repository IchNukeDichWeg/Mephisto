// Mephisto config store: a synchronous CACHE over chrome.storage.local (the single source of truth,
// readable from every context), filled once by init() and kept live by onChanged. Values are the JSON
// strings localStorage held: get()==getItem, set(k, jsonString)==setItem. Synchronous readers must
// await `MephistoConfig.ready`, or they read an empty cache and can push stale values back. In a web page
// that is also what starts the load: a tab with no panel reads nothing and holds nothing.
// A FAILED READ (`unread`) resolves `ready` all the same: the page runs on its defaults, nothing is
// written, and the next get, set, change event or init() reads again (`recovered` resolves then).
(function () {
    const CACHE = {};
    let initP = null;   // the one in-flight/finished load, see init(); null again after a failed read
    let unread = false; // the last read failed: what get() answers is a default or the stale mirror
    let recover;        // resolves api.recovered
    // Once storage was read, a key missing from CACHE does not exist: the localStorage mirror misses
    // removals made from a content script.
    let loaded = false;

    // localStorage is a migration source and mirror only on OUR pages; in a content script it is the
    // SITE's, and writing config there would be a fingerprint.
    const EXT_PAGE = (location.protocol === 'chrome-extension:');

    function lsGet(key) { if (!EXT_PAGE) return null; try { return localStorage.getItem(key); } catch { return null; } }
    function lsSet(key, val) { if (!EXT_PAGE) return; try { localStorage.setItem(key, val); } catch { /* */ } }
    function lsRemove(key) { if (!EXT_PAGE) return; try { localStorage.removeItem(key); } catch { /* */ } }

    // ---- the one-time migrations, oldest first ----
    // Each runs once per install: it checks its own flag and writes it with its values. None runs on an
    // unreadable storage, so a failed read is not taken for an empty install.

    // A stored value, or `d` when it is unset or corrupt.
    const cached = (k, d) => { try { return JSON.parse(CACHE[k] ?? JSON.stringify(d)); } catch { return d; } };
    const savedHotkeys = () => {   // a plain object, {} otherwise
        const h = cached('hotkeys', {});
        return h && typeof h === 'object' && !Array.isArray(h) ? h : {};
    };
    // hotkey_custom with every slot on `setting` unassigned, or null when no slot is on it.
    const unassignCustom = (setting) => {
        const custom = cached('hotkey_custom', null);
        if (!Array.isArray(custom) || !custom.some(c => c && c.setting === setting)) return null;
        return JSON.stringify(custom.map(c => (c && c.setting === setting) ? {setting: ''} : c));
    };
    // One storage write; false when it did not go through. A full disk REJECTS, which a try/catch around the
    // call never saw: the page showed the new value and the old one was back after a restart. An orphaned
    // panel's call throws, and the panel says that itself (stop_if_orphaned).
    const store = (op, arg) => {
        let p;
        try { p = chrome.storage.local[op](arg); } catch { return Promise.resolve(false); }
        return Promise.resolve(p).then(() => true, (e) => unsaved('MPH-S04', e));
    };
    const unsaved = (code, e) => {
        console.warn(`Mephisto: settings not saved (${code})`, e || 'they could not be read');
        try { api.onUnsaved?.(code); } catch { /* the page's own notice failed */ }
        return false;
    };
    // While unread no write goes out: pages save values derived from what they read (Review stores its limits
    // as it opens), and those would replace the real settings with defaults.
    const refuse = () => { api.init(); return Promise.resolve(unsaved('MPH-S05')); };

    // A migration's values and its flag in ONE storage write: another context loading at the
    // same moment sees all or nothing (a fold seen without its flag would fold twice).
    // The keys it retires go only once that write is in: on a full disk a removal still works, and the old
    // value was lost with no new one. Kept, the next load migrates it.
    const commit = (write, retired = []) => {
        Object.assign(CACHE, write);
        store('set', write).then((ok) => { if (ok) for (const k of retired) if (k in CACHE) api.remove(k); });
        for (const [k, v] of Object.entries(write)) lsSet(k, v);
    };

    // ONE MAIA ENTRY, ONE RATING: Maia-1 moves to Maia-3 at its band; Maia-2 keeps its own rating.
    // Corrupt storage (a throw): the panel's defaults decide.
    function mergeMaiaEntries() {
        if (!CACHE.__maia_merged) {
            const saved = JSON.parse(CACHE['engine'] ?? 'null');
            if (saved === 'maia') {
                const band = parseInt(JSON.parse(CACHE['maia_level'] ?? '"1500"')) || 1500;
                api.set('maia3_elo', JSON.stringify(band));
                api.set('engine', JSON.stringify('maia3'));
            } else if (saved === 'maia2') {
                const ownElo = parseInt(JSON.parse(CACHE['maia2_self_elo'] ?? '1500')) || 1500;
                api.set('maia3_elo', JSON.stringify(ownElo));
            }
            api.set('__maia_merged', '1');
        }
    }

    // ERR LIKE YOUR RATING BECAME THE DEFAULT: whoever had tuned the move-mix shares keeps them
    // (it is set off), never over a choice already made.
    // Corrupt storage (a throw): the default decides.
    function matchByDefault() {
        if (!CACHE.__match_default) {
            const MIX = ['humanize_top', 'humanize_second', 'humanize_third', 'humanize_fourth',
                'humanize_inaccuracy', 'humanize_mistake', 'humanize_blunder'];
            if (CACHE['humanize_match'] === undefined && MIX.some(k => CACHE[k] !== undefined)) {
                api.set('humanize_match', JSON.stringify(false));
            }
            api.set('__match_default', '1');
        }
    }

    // WALK WITH ARROW KEYS BECAME TWO HOTKEYS: on keeps the arrow keys (or a rebinding), off
    // clears both saved ones (they would start firing). A custom toggle on it is unassigned.
    // Corrupt storage (a throw): the defaults decide: both unbound.
    function pvKeysToHotkeys() {
        if (!CACHE.__pv_keys_hotkeys) {
            const on = JSON.parse(CACHE['pv_keys'] ?? 'false') === true;
            const saved = savedHotkeys();
            const before = JSON.stringify(saved);
            for (const [a, k] of [['pv_back', 'ArrowLeft'], ['pv_forward', 'ArrowRight']]) {
                if (on && !Object.hasOwn(saved, a)) saved[a] = k;
                else if (!on && Object.hasOwn(saved, a)) saved[a] = '';
            }
            if (JSON.stringify(saved) !== before) api.set('hotkeys', JSON.stringify(saved));
            const custom = unassignCustom('pv_keys');
            if (custom) api.set('hotkey_custom', custom);
            api.set('__pv_keys_hotkeys', '1');
        }
    }

    // PACE TO CLOCK IS ALWAYS ON: its saved binding (holding 'k') and a custom toggle on it go.
    // Corrupt storage (a throw): nothing to drop.
    function retireClockPace() {
        if (!CACHE.__clock_pace_retired) {
            const saved = savedHotkeys();
            if (Object.hasOwn(saved, 'clock_pace')) {
                delete saved.clock_pace;
                api.set('hotkeys', JSON.stringify(saved));
            }
            const custom = unassignCustom('clock_pace');
            if (custom) api.set('hotkey_custom', custom);
            api.set('__clock_pace_retired', '1');
        }
    }

    // THE VARIANCES ARE FOLDED INTO THEIR TIMES (owner call): a move draws a time plus up to that
    // time again, so base + variance/2 = 1.5 * new keeps the average. Absent keys are their
    // defaults (think 0 +0, move 400 +400).
    // Corrupt storage (a throw): the times stay as stored.
    function foldVariances() {
        if (!CACHE.__variance_folded) {
            const num = (k, d) => {
                const v = Number(cached(k, null) ?? d);
                return Number.isFinite(v) && v >= 0 ? v : d;
            };
            const write = {__variance_folded: '1'};
            for (const [base, vari, d0, d1] of [['think_time', 'think_variance', 0, 0], ['move_time', 'move_variance', 400, 400]]) {
                if (!(base in CACHE) && !(vari in CACHE)) continue;
                write[base] = JSON.stringify(Math.round((num(base, d0) + num(vari, d1) / 2) / 1.5));
            }
            commit(write, ['think_variance', 'move_variance']);
        }
    }

    // ARROW PALETTE: stored arrow_color_* keys equal to a colour-blind table (current, or the
    // older 15- and 14-key ones) are that palette, other stored colours are Custom.
    // __arrow_palette2 re-checks installs the first version filed as Custom.
    // Corrupt storage (a throw): the default palette.
    function detectArrowPalette() {
        if (!CACHE.__arrow_palette2) {
            const write = {__arrow_palette: '1', __arrow_palette2: '1'};
            const CB = api.ARROW_COLORBLIND, keys = Object.keys(CB);
            const OLD15 = {...CB, arrow_color_forced_theirs: '#8c8c8c', arrow_color_tb: '#e69f00', arrow_color_refute: '#d55e00'};
            const OLD14 = {...OLD15, arrow_color_human_error: ''};
            const val = (k) => String(cached(k, '') || '').toLowerCase();
            const is = (table) => keys.every(k => val(k) === table[k]);
            if (!CACHE.__arrow_palette && !('arrow_palette' in CACHE)) {
                if ([CB, OLD15, OLD14].some(is)) write.arrow_palette = JSON.stringify('colorblind');
                else if (keys.some(k => val(k))) write.arrow_palette = JSON.stringify('custom');
            } else if (CACHE.__arrow_palette && cached('arrow_palette', null) === 'custom' && [OLD15, OLD14].some(is)) {
                write.arrow_palette = JSON.stringify('colorblind');
            }
            commit(write);
        }
    }

    // PLAY FOR THE WIN IS THE FIGHTER PLAYSTYLE (owner call): on with Balanced (or none) becomes
    // Fighter; another named style wins. Both keys go, and a custom toggle on it is unassigned.
    // Corrupt storage (a throw): the style stays as stored.
    function contemptToFighter() {
        if (!CACHE.__contempt_fighter) {
            const write = {__contempt_fighter: '1'};
            const style = cached('playstyle', 'balanced');
            if (cached('contempt', false) === true && (!style || style === 'balanced')) write.playstyle = JSON.stringify('fighter');
            const custom = unassignCustom('contempt');
            if (custom) write.hotkey_custom = custom;
            commit(write, ['contempt', 'contempt_cp']);
        }
    }

    // DARK MODE IS THE THEME SELECT (owner call): dark_mode true is Dark, else Light (what that
    // install showed). A fresh install's System comes from onInstalled. A custom toggle goes.
    // Corrupt storage (a throw): System until the next load.
    function darkModeToTheme() {
        if (!CACHE.__theme) {
            const write = {__theme: '1'};
            if (!('theme' in CACHE)) {
                write.theme = JSON.stringify(cached('dark_mode', false) === true ? 'dark' : 'light');
            }
            const custom = unassignCustom('dark_mode');
            if (custom) write.hotkey_custom = custom;
            commit(write, ['dark_mode']);
        }
    }

    // TRICKY JOINED THE BADGES: a "Show which" list saved before it existed gets it once. Every
    // class turned off stays off; a list saved later says on purpose whether Tricky is in it, and
    // an empty one (every badge off) asked for none.
    // Corrupt storage (a throw): the readers' default: every class.
    function addTrickyBadge() {
        if (!CACHE.__tricky_badge) {
            const write = {__tricky_badge: '1'};
            const which = cached('live_classify_which', null);
            if (Array.isArray(which) && which.length && !which.includes('tricky')) write.live_classify_which = JSON.stringify([...which, 'tricky']);
            commit(write);
        }
    }

    // THE ENGINE TO GO BACK TO AFTER 4-PLAYER CHESS HAS ITS OWN KEY: the toolbar popup kept it inside
    // fourpc_follow, as {prev, off}. That form is its own flag, so an older backup is read too.
    // Corrupt storage (a throw): nothing is remembered.
    function splitFourpcFollow() {
        if (!CACHE.fourpc_follow?.startsWith('{')) return;
        const {prev, off} = JSON.parse(CACHE.fourpc_follow);
        commit({fourpc_prev_engine: JSON.stringify(prev || ''), fourpc_follow: off ? 'off' : prev ? 'switched' : ''});
    }

    const MIGRATIONS = [mergeMaiaEntries, matchByDefault, pvKeysToHotkeys, retireClockPace, foldVariances,
        detectArrowPalette, contemptToFighter, darkModeToTheme, addTrickyBadge, splitFourpcFollow];

    // THE ENGINES OF THE PANEL, a row each:
    //   on       where it runs: 'browser', 'native' (a host on this machine, the id is its port; see NATIVE_HOSTS),
    //            'cloud' (the position leaves this machine; the worker fetches, see CLOUD_PROVIDERS), 'server' (Remote Engine)
    //   elo      the range of its UCI_Elo, from its source (Stockfish ignores a value outside). None: it has no such option
    //   onePass  a net that answers in one forward pass: no depth, Threads or pondering, and standard chess only
    //   fairy    full Fairy-Stockfish: every variant
    //   only     the one game it plays: 'fourpc' (14x14, which chess.js can't represent), 'trapdoor' (lib/trapdoor.js)
    const ENGINES = {
        'stockfish-19-nnue': {on: 'browser', elo: [1320, 3190]},
        'stockfish-19-small-nnue': {on: 'browser', elo: [1320, 3190]},
        'stockfish-18-nnue': {on: 'browser', elo: [1320, 3190]},
        'stockfish-11-hce': {on: 'browser', elo: [1350, 2850]},
        'fairy-stockfish-14-nnue': {on: 'browser', elo: [500, 2850], fairy: true},
        'maia': {on: 'browser', onePass: true},
        'maia2': {on: 'browser', onePass: true},
        'maia3': {on: 'browser', onePass: true},
        'elite-leela': {on: 'browser', onePass: true},
        'sf-native': {on: 'native', elo: [1320, 3190]},
        'fairy-native': {on: 'native', elo: [500, 2850], fairy: true},
        'rodent-native': {on: 'native', elo: [800, 2800]},   // 2800 is unweakened; its cap starts on, so off must be sent
        'tetrarch-native': {on: 'native', only: 'fourpc'},
        'trapdoor-native': {on: 'native', only: 'trapdoor'},
        'cloud-chessapi': {on: 'cloud'},
        'cloud-stockfish-online': {on: 'cloud'},
        'remote': {on: 'server', elo: [1320, 3190]},         // unknown engine: assume the modern Stockfish range
    };
    const enginesWith = (is) => Object.keys(ENGINES).filter(id => is(ENGINES[id]));
    // of a new install, also given back where none is remembered: bundled, standard chess
    const DEFAULT_ENGINE = 'stockfish-19-nnue';

    // The Analysis Limit is one slider, 1 to 61, in the unit of its mode: plies, seconds (given in ms) or nodes
    // (1M to 1B, log-spaced). Its end is no limit (null), as is a missing or non-numeric position; a stored 0 is
    // position 1, like the slider's thumb.
    const NO_LIMIT = 61;
    function analysisLimit(mode, position) {
        const p = position == null || position === '' ? NaN : Math.max(1, Math.round(Number(position)));
        if (!(p < 61)) return null;
        return mode === 'depth' ? p : mode === 'nodes' ? Math.round(1e6 * Math.pow(1000, (p - 1) / 59)) : p * 1000;
    }

    // EVERY SETTING OF THE PANEL AND ITS DEFAULT, once: the panel reads its config by this table, and the Settings
    // pages take their defaults from it. [5, 1, 50] is a number with its limits, ['time', 'depth'] a choice (both
    // start with the default), null is "not set", which the reader has to handle.
    const SETTINGS = {
        // ---- the engine and its search ----
        engine: DEFAULT_ENGINE, variant: 'chess',
        // 'auto' reads chess.com's mode chip; the mode changes the rules, so a wrong read needs a manual fix
        fourpc_mode: 'auto',
        elo: 0,                       // strength cap; 0 is full strength (no UCI_LimitStrength)
        rodent_personality: '---',    // Rodent's own default
        maia_level: '1500',           // which Maia-1 net (rating band)
        maia3_elo: 1500,              // Play like: Maia-3's rating and Maia-2's own side (600-2600, live, not a reload)
        maia2_oppo_elo: 1500,
        // Both budgets are kept: a depth is reproducible on any machine, a time is not. Never under 50 ms:
        // `go movetime 0` has no time stop in Stockfish, and Autoplay stalled.
        search_mode: ['time', 'depth'], compute_time: [300, 50], compute_depth: 16,
        // the budget of the open-ended search (Autoplay off, Help, Manual, pondering); not set: engineDefaults decides
        analysis_limit_mode: ['time', 'depth', 'nodes'], analysis_limit: null,
        multiple_lines: 1,
        get threads() { return api.defaultThreads(); },
        memory: 0,                    // 0 is what engineDefaults gives the engine
        ponder: false,                // off, the search on the opponent's turn gets at most 2 threads
        playstyle: ['balanced', 'attacking', 'quiet', 'greedy', 'space', 'sacrifice', 'safe', 'drawish', 'disrespect', 'ultra', 'fighter'],

        // ---- playing ----
        autoplay: false, help_mode: false, simon_says_mode: false, premove: false,
        manual_mode: false,           // search until the play-move hotkey; overrides clock pacing, never auto-fires
        premove_plies: [2, 1, 5],     // forced premove chain (1 is single premoves), certified at PREMOVE_CERT_DEPTH
        background_play: false,       // off: only move while the game tab is focused and visible
        python_autoplay_backend: false, drag_moves: false,
        direct_moves: false,          // through the page (lichess game socket, chess.com board API), not two clicks
        grind_mode: false, grind_delay: [5, 0, 600], accept_rematch: false,
        grind_max_games: [0, 0, 999], grind_max_day: [0, 0, 999], grind_idle_min: [0, 0, 240],   // 0 is off
        auto_resign: false, auto_resign_cp: 900, auto_draw: false,
        bot_tricks: false, bot_trick_game: 'auto', bot_trick_delay: [500, 0], bot_trick_pgn: '',

        // ---- timing ----
        humanize: false, clock_mode: false, mirror_mode: false, human_times: false, complexity_clock: false,
        mirror_ratio: 90,             // % of the opponent's spend
        time_trouble: false, time_trouble_at: 30,   // seconds
        think_time: 0, move_time: [400, 0],         // ms, the second one of cursor travel to the target square

        // ---- opening books and tablebases ----
        // `explorer` draws the overlay, `book_play` plays a book move: the overlay never changes play
        explorer: false, book_play: false, explorer_db: 'masters',
        // wins only: a book of every game holds the openings they lost with
        player_book: false, player_book_user: '', player_book_wins: true,
        tablebase: false, tablebase_show: ['both', 'tablebase', 'engine'],   // the second is display only

        // ---- what the panel and the board show ----
        language: 'en', theme: 'system', pieces: 'wikipedia.svg', board: 'brown', coordinates: false, compact: false,
        computer_evaluation: true, eval_bar: false, eval_history: false, live_stats: false, session_stats: false,
        material_balance: false, square_heatmap: false, move_reason: false, move_notation: ['san', 'uci'],
        live_classify: false, live_classify_which: null,   // the classes shown, all when not set
        class_on_board: false,        // the verdict badge on the site's board, whatever the panel's own board does
        threat_analysis: false, threat_human: false, threat_human_elo: 1500,   // their likely human reply (Maia)
        safety_net: false, safety_net_mode: 'quiet', safety_net_drop: 10,
        opp_alert: false,             // their inaccuracies, mistakes and blunders, only at trustworthy depth
        refute: false,                // draw the punishing line after a bad move
        second_opinion: false,        // a human net beside the engine
        human_error: false,           // one plausible human error, shown and never played
        opp_prep: false,              // their own recent games, long games only
        game_log: false,              // write evals into the copied PGN
        hide_opponent: false,         // blur the opponent's name and avatar, for screenshots and screen sharing
        streamer_alert: false,

        // ---- arrows ----
        arrow_opacity: [75, 1, 100],  // percent
        arrow_rank: true, arrow_labels: false, arrow_eval_side: ['white', 'mine', 'mover'],
        user_arrow_evals: false, user_arrow_replies: [0, 0, 5],   // a second engine
        forced_lines: [0, 0, 5],      // plies of a forced continuation; past 5 the arrows stop being readable
        pv_walk: false, pv_walk_limit: [5, 1, 50],   // the whole PV, grey and numbered; past 50 plies it is just ink
        // The arrow_color_* keys follow below; '' is the palette's own colour. A stored one is checked where it is
        // used (user_color).
        arrow_palette: ['default', 'colorblind', 'custom'],

        // ---- puzzles, diagnostics ----
        puzzle_mode: false, puzzle_auto_next: false, puzzle_capture: false, puzzle_capture_cdp: false,
        verbose_log: false,           // forces the worker trace on even while the tab is focused
    };

    const api = {
        DEFAULT_ENGINE, ENGINES,
        WASM_ENGINES: enginesWith(e => e.on === 'browser'),
        NATIVE_ENGINES: enginesWith(e => e.on === 'native'),
        CLOUD_ENGINES: enginesWith(e => e.on === 'cloud'),
        ONE_PASS_ENGINES: enginesWith(e => e.onePass),
        NO_ELO_ENGINES: enginesWith(e => !e.elo),
        FAIRY_ENGINES: enginesWith(e => e.fairy),
        FOURPC_ENGINES: enginesWith(e => e.only === 'fourpc'),
        TRAPDOOR_ENGINES: enginesWith(e => e.only === 'trapdoor'),
        // A Playstyle chooses between scored lines that chess.js replays: not from a cloud or remote engine (one
        // line), not in 4-player chess, not in a fairy variant.
        playstyleApplies(engine, variant) {
            const {on, only} = ENGINES[engine] || {};
            return on !== 'cloud' && on !== 'server' && !only && ['chess', 'fischerandom'].includes(variant);
        },
        // The variant left after a pick of `engine`: Trap Door Chess and its engine go together, a one-pass net plays
        // standard chess, and only Fairy-Stockfish plays more than Chess960.
        variantFor(engine, variant) {
            const {only, onePass, fairy} = ENGINES[engine] || {};
            if (only === 'trapdoor') return 'trapdoor';
            if (onePass || variant === 'trapdoor') return 'chess';
            return fairy || variant === 'fischerandom' ? variant : 'chess';
        },

        SETTINGS, NO_LIMIT, analysisLimit,
        // A setting's default, and its value: the default when it is unset, unreadable or of another type. Import
        // checks only that a value is JSON, and a hand-edited "pieces": 1 left the panel dead on every site.
        settingDefault(key) {
            const rule = SETTINGS[key];
            return Array.isArray(rule) ? rule[0] : rule;
        },
        setting(key) {
            const rule = SETTINGS[key], d = this.settingDefault(key);
            let v = null;
            try { v = JSON.parse(this.get(key)); } catch { /* corrupt */ }
            if (d === null) return v;
            if (typeof d === 'number') {
                const [, lo, hi] = Array.isArray(rule) ? rule : [];
                const n = typeof v === 'string' ? parseFloat(v) : v;   // an older version stored some as text
                // a stored 0 is "not set" unless the range begins with it
                return Number.isFinite(n) && (n || lo === 0) ? Math.max(lo ?? n, Math.min(hi ?? n, n)) : d;
            }
            if (typeof v !== typeof d) return d;
            return typeof d === 'boolean' || (Array.isArray(rule) ? rule.includes(v) : v) ? v : d;
        },
        // the stored JSON string, or null when absent (localStorage.getItem's contract)
        get(key) {
            if (key in CACHE) return CACHE[key] ?? null;   // undefined: removed before the load was in
            if (loaded) return null;
            if (unread) api.init();   // reads storage again; this answer cannot wait for it
            return lsGet(key); // extension origin only; null in the isolated world
        },
        // set() and remove() resolve to false when storage did not take it (see onUnsaved)
        set(key, val) {
            if (unread) return refuse();
            const s = String(val);
            CACHE[key] = s;
            lsSet(key, s);
            return store('set', {[key]: s});
        },
        remove(key) {
            if (unread) return refuse();
            if (loaded) delete CACHE[key]; else CACHE[key] = undefined;
            lsRemove(key);
            return store('remove', key);
        },
        // The last read failed. A user's own change waits for init() and is then saved alone; a page built
        // meanwhile rebuilds itself on `recovered`.
        get unread() { return unread; },
        recovered: new Promise(r => { recover = r; }),
        onUnsaved: null,   // the page's notice: called with MPH-S04 (not written) or MPH-S05 (unread, so refused)
        // HALF the cores (user call 09.08.2026: the page renders on the same box), clamped to the
        // sliders' 1..24; 4 where hardwareConcurrency is undefined.
        defaultThreads() {
            const cores = navigator.hardwareConcurrency;
            return cores ? Math.max(1, Math.min(24, Math.floor(cores / 2))) : 4;
        },
        // What an unset key is worth with this engine. The engines that run in the browser get 256 MB of hash: a
        // 300 ms search can fill 3 % of 512, and every open panel held all of it. A host or a server keeps its 512.
        // They also stop after 30 s on a board that is only looked at: without an Analysis Limit they kept every
        // thread busy for as long as it stood still. 61 is No Limit; a host has its own ceiling, and a unit of
        // plies or nodes picked without an amount stays unlimited.
        engineDefaults(engine, limit_mode = 'time') {
            const in_browser = (ENGINES[engine]?.on ?? 'browser') === 'browser';
            return {memory: in_browser ? 256 : 512, analysis_limit: in_browser && limit_mode === 'time' ? 30 : NO_LIMIT};
        },
        // Engines that no longer ship -> their successor. A stored one is rewritten on every load, not once:
        // an imported backup can bring one back.
        RETIRED_ENGINES: {'stockfish-dev-nnue': 'stockfish-19-nnue',
                          'stockfish-18-small-nnue': 'stockfish-19-small-nnue'},

        // THE ARROW PALETTES: shipped, colour-blind, or Custom (the arrow_color_* keys, kept whichever is
        // picked). The colour-blind set: the eight Okabe-Ito colours, three greys and four extras, one
        // per family. Tablebase, refutation and forced-theirs picked by worst CIELAB distance under
        // simulated deutan/protan/tritan vision (Machado 2009): >= 33, >= 31, and 5 -> 23.
        // every arrow family and its shipped colour, in the order of the rows on Appearance
        ARROW_COLORS: {
            arrow_color_line1: '#0a5bd3', arrow_color_line2: '#0f9d58', arrow_color_line3: '#e0a400',
            arrow_color_line4: '#e8710a', arrow_color_line5: '#9333ea',
            arrow_color_forced_ours: '#d81b8c', arrow_color_forced_theirs: '#00a693',
            arrow_color_pv_walk: '#8f8f8f', arrow_color_human_reply: '#a8657f',
            arrow_color_safety_net: '#4c9f70', arrow_color_threat: '#bf0000',
            arrow_color_refute: '#d1495b', arrow_color_human_error: '#a0522d',
            arrow_color_book: '#14b8a6', arrow_color_tb: '#f59e0b',
        },
        ARROW_COLORBLIND: {
            arrow_color_line1: '#0072b2', arrow_color_line2: '#009e73', arrow_color_line3: '#e69f00',
            arrow_color_line4: '#56b4e9', arrow_color_line5: '#cc79a7',
            arrow_color_forced_ours: '#f0e442', arrow_color_forced_theirs: '#bbbbbb',
            arrow_color_pv_walk: '#5a5a5a', arrow_color_threat: '#d55e00',
            arrow_color_book: '#000000', arrow_color_human_reply: '#7f7f7f',
            arrow_color_safety_net: '#004c6d', arrow_color_tb: '#9900ff',
            arrow_color_refute: '#772200', arrow_color_human_error: '#332288',
        },
        // No key stored is System. Before the migration below has run, a stored dark_mode still says
        // dark, so a dark install does not flash light.
        THEMES: ['light', 'dark', 'system'],
        theme() {
            let v = null;
            try { v = JSON.parse(this.get('theme') ?? 'null'); } catch { /* corrupt -> system */ }
            if (this.THEMES.includes(v)) return v;
            try { if (JSON.parse(this.get('dark_mode') ?? 'false') === true) return 'dark'; } catch { /* corrupt */ }
            return 'system';
        },
        themeIsDark(theme = this.theme()) {
            if (theme === 'dark') return true;
            if (theme !== 'system') return false;
            try { return !!globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches; } catch { return false; }
        },
        // Default hotkeys (action -> key-combo), ONE source for the listener, the rebind UI and the
        // panel's hints. Letters fire only outside text fields.
        HOTKEY_DEFAULTS: {
            manual_play: ' ',
            manual_mode: 'n', autoplay: 'a', premove: 'p', help_mode: 'h', humanize: 'u',
            clock_mode: 'c', mirror_mode: 'm', eval_bar: 'e', eval_history: 'y', live_stats: 'l', tablebase: 't', puzzle_mode: 'z',
            explorer: 'o', book_play: 'b',
            copy_fen: 'f', copy_pgn: 'g', copy_diagnostics: 'd', redetect: 'r',
            review_game: '',
            compact: 'v', minimize: 'i',   // compact VIEW, mInImize
            bot_trick: 'w',   // a one-shot action; t was long the Tablebase key
            panic: 'x',   // everything away, NOW: hide the panel, clear the arrows, stop the search
            // Unbound: both sites use the arrow keys for their own navigation. Unbound is off.
            pv_back: '', pv_forward: '',
            shortcuts: '?',   // where every web app puts its list (see canonHotkey for the Shift)
            custom_1: '', custom_2: '',   // each flips one setting of your choosing (hotkeyCustom)
        },
        // Each action's English name for every list a person reads; translated through hk.<action>.
        HOTKEY_LABELS: {
            manual_play: 'Play move (Manual Mode)', manual_mode: 'Toggle Manual Mode', autoplay: 'Toggle Autoplay',
            premove: 'Toggle Premove', explorer: 'Toggle Explorer', book_play: 'Toggle Book Moves',
            help_mode: 'Toggle Help Mode', humanize: 'Toggle Humanize', clock_mode: 'Toggle Clock Mode',
            mirror_mode: 'Toggle Mirror Time', eval_bar: 'Toggle Eval Bar',
            eval_history: 'Toggle Eval History', live_stats: 'Toggle Live Stats',
            tablebase: 'Toggle Tablebase', puzzle_mode: 'Toggle Puzzle Mode',
            copy_fen: 'Copy FEN', copy_pgn: 'Copy PGN', review_game: 'Review the game', copy_diagnostics: 'Copy Diagnostics',
            redetect: 'Re-detect game', compact: 'Compact view', minimize: 'Minimize / restore panel',
            bot_trick: 'Bot Tricks - play the chosen game at a bot',
            panic: 'Panic - hide the panel, stop the engine',
            pv_back: 'Walk the line back', pv_forward: 'Walk the line forward',
            shortcuts: 'Show shortcuts',
            custom_1: 'Custom 1 - toggle a setting', custom_2: 'Custom 2 - toggle a setting',
        },
        // "Shift+?" -> "?": a symbol already says Shift, and which key needs it differs by layout.
        // Letters and space keep it.
        canonHotkey(k) {
            if (typeof k !== 'string') return '';
            return k.replace(/Shift\+((?:Meta\+)?)(.)$/,
                (m, meta, c) => (c !== ' ' && c.toLowerCase() === c.toUpperCase()) ? meta + c : m);
        },
        // A stored combo as a person reads it, for the panel's hints, its shortcut sheet and the rebind
        // list: the locale's key names ("Strg+Leertaste"), arrows as arrows, and Meta as the key it is
        // (⌘ on a Mac, where it read "Meta+K"). `t(key, english)` translates; a '+' is a separator
        // only when a key follows it, so "Ctrl++" keeps its plus key.
        hotkeyPretty(k, t = (key, d) => d, sep = '+') {
            if (!k) return '';
            const plat = String(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');
            const meta = /mac/i.test(plat) ? '⌘' : /win/i.test(plat) ? 'Win' : 'Meta';
            const named = {' ': ['key.space', 'Space'], Ctrl: ['key.ctrl', 'Ctrl'], Shift: ['key.shift', 'Shift']};
            const arrows = {ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓'};
            // on a Mac, Option reads as its own ⌥: an Option binding shows "⌥ + Å", the character that key types
            const alt = meta === '⌘' ? '⌥' : 'Alt';
            return k.split(/\+(?=.)/).map(p => named[p] ? t(...named[p]) : p === 'Meta' ? meta : p === 'Alt' ? alt
                : arrows[p] || (p.length === 1 ? p.toUpperCase() : p)).join(sep);
        },
        // A letter from a non-Latin layout (ЙЦУКЕН's 'ф' on the A key, Greek, Hindi) is named by its
        // physical key, or the Latin defaults never fired while such a layout was active. Latin letters
        // keep e.key: QWERTZ's Z key is code KeyY, AZERTY's A is KeyQ.
        hotkeyKey(e) {
            const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
            if (!/^\p{L}$/u.test(k) || /\p{Script=Latin}/u.test(k) || !/^Key[A-Z]$/.test(e.code || '')) return k;
            return e.code.slice(3).toLowerCase();
        },
        // A keydown's combo ("Alt+a", " ", "ArrowUp", "?"): what is stored is exactly what is compared.
        hotkeyString(e) {
            const mods = {ctrlKey: 'Ctrl', altKey: 'Alt', shiftKey: 'Shift', metaKey: 'Meta'};
            const parts = Object.keys(mods).filter(k => e[k]).map(k => mods[k]);
            parts.push(this.hotkeyKey(e));
            return this.canonHotkey(parts.join('+'));
        },
        // The combo as typed, layout letter and all: a binding recorded as 'ф' before hotkeyKey still fires.
        hotkeyTyped(e) {
            return this.hotkeyString({ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey, key: e.key});
        },
        // The effective bindings: defaults overlaid with config.hotkeys, canonicalized on the way out.
        hotkeys() {
            let saved = {};
            try { saved = JSON.parse(this.get('hotkeys')) || {}; } catch { /* unset/corrupt */ }
            const out = {...this.HOTKEY_DEFAULTS, ...saved};
            for (const a in out) out[a] = this.canonHotkey(out[a]);
            // A NEW ACTION (missing from `saved`) never takes a key you already use: it starts unbound.
            const taken = new Set(this.hotkeyMacros().map(m => m.key));
            for (const a in this.HOTKEY_DEFAULTS) if (Object.hasOwn(saved, a)) taken.add(out[a]);
            taken.delete('');
            for (const a in this.HOTKEY_DEFAULTS) if (!Object.hasOwn(saved, a) && taken.has(out[a])) out[a] = '';
            return out;
        },
        // HOTKEY MACROS, `hotkey_macros` = [{key, steps: [action, ...]}], sanitized on every read: a
        // step must be a real action id (never a macro), at most 8.
        HOTKEY_MACRO_MAX_STEPS: 8,
        hotkeyMacros() {
            let saved;
            try { saved = JSON.parse(this.get('hotkey_macros')); } catch { /* unset/corrupt */ }
            if (!Array.isArray(saved)) return [];
            return saved.filter(m => m && Array.isArray(m.steps)).map(m => ({
                key: this.canonHotkey(m.key),
                steps: m.steps.filter(s => Object.hasOwn(this.HOTKEY_DEFAULTS, s))
                    .slice(0, this.HOTKEY_MACRO_MAX_STEPS),
            }));
        },
        // CUSTOM TOGGLES, `hotkey_custom` = [{setting, label, key, def}, ...] per slot: the setting flipped,
        // its Settings label, that label's i18n key ('' when it has none) and its default. Sanitized on
        // every read; unassigned is {setting: ''}.
        HOTKEY_CUSTOM: ['custom_1', 'custom_2'],
        // Settings whose switch was removed: a slot on one is unassigned. Add a name with every removal.
        RETIRED_SETTINGS: ['board_animation', 'clock_pace', 'contempt', 'dark_mode', 'humanize_maia_where', 'pv_keys'],
        hotkeyCustom() {
            let saved;
            try { saved = JSON.parse(this.get('hotkey_custom')); } catch { /* unset/corrupt */ }
            const arr = Array.isArray(saved) ? saved : [];
            return this.HOTKEY_CUSTOM.map((_, i) => {
                const c = arr[i];
                const ok = c && typeof c.setting === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(c.setting)
                    && !['hotkeys', 'hotkey_macros', 'hotkey_custom'].includes(c.setting)
                    && !this.RETIRED_SETTINGS.includes(c.setting);
                const key = typeof c?.key === 'string' && /^[a-z][\w.-]{0,79}$/i.test(c.key) ? c.key : '';
                return ok ? {setting: c.setting, label: String(c.label || c.setting).slice(0, 80), key, def: c.def === true}
                          : {setting: '', label: '', key: '', def: false};
            });
        },
        // Who owns `key`: an action id, 'macro:<index>', or null. `skipMacro`: the macro being rebound.
        hotkeyOwner(key, skipMacro = -1) {
            if (!key) return null;
            const bindings = this.hotkeys();
            for (const action in bindings) if (bindings[action] === key) return action;
            const i = this.hotkeyMacros().findIndex((m, idx) => idx !== skipMacro && m.key === key);
            return i < 0 ? null : 'macro:' + i;
        },
        // ENGINES THAT ONLY UNDERSTAND A DEPTH: selecting one moves the budget to Depth and remembers
        // what was there; any other engine puts that back. Here because both UIs change the engine.
        DEPTH_ONLY_ENGINES: ['cloud-stockfish-online'],
        BUDGET_MEMO_KEY: 'search_mode_before_depth_only',

        // Writes and returns the search mode now in force.
        applyEngineBudgetRule(engine) {
            const depthOnly = this.DEPTH_ONLY_ENGINES.includes(engine);
            let current = 'time';
            try { current = JSON.parse(this.get('search_mode')) || 'time'; } catch { /* corrupt -> time */ }
            if (depthOnly) {
                // never memo 'depth' (two depth-only engines in a row would lose the user's budget)
                if (current !== 'depth') this.set(this.BUDGET_MEMO_KEY, JSON.stringify(current));
                this.set('search_mode', JSON.stringify('depth'));
                return 'depth';
            }
            const memo = this.get(this.BUDGET_MEMO_KEY);
            if (!memo) return current;               // we never changed it; leave the user's choice alone
            // the memo stands only for the Depth WE set: a budget chosen since stays
            this.remove(this.BUDGET_MEMO_KEY);
            if (current !== 'depth') return current;
            let restored = 'time';
            try { restored = JSON.parse(memo) || 'time'; } catch { /* corrupt memo -> time */ }
            this.set('search_mode', JSON.stringify(restored));
            return restored;
        },

        // Load storage into the cache and run the one-time migrations; resolves to whether storage was read.
        // ONE LOAD for every caller: a second one would write an older snapshot over the first one's
        // migrations. Only a failed one is followed by another.
        init() {
            return initP || (initP = api.loadOnce().then((read) => { if (!read) initP = null; return read; }));
        },
        get ready() { return api.init(); },
        async loadOnce() {
            follow();   // before the read, so no change falls between the two
            let all;
            try { all = await chrome.storage.local.get(null); } catch (e) {
                console.warn('Mephisto: the settings could not be read', e);
                unread = true;
                return false;
            }
            if (!all.__cfg_migrated && EXT_PAGE) {
                const old = {__cfg_migrated: '1'};
                try {
                    for (let i = 0; i < localStorage.length; i++) {
                        const k = localStorage.key(i);
                        // config keys only -- skip the content-script's page caches (mephisto.*)
                        if (k && !k.startsWith('mephisto.') && !(k in all)) old[k] = localStorage.getItem(k);
                    }
                } catch { /* no localStorage here */ }
                Object.assign(all, old);
                await store('set', old);   // the copied keys only: a snapshot of the rest may be old by now
            }
            // what was set, removed or reported changed while this read was under way is newer than it
            for (const k in all) if (!(k in CACHE)) CACHE[k] = all[k];
            for (const k in CACHE) if (CACHE[k] === undefined) delete CACHE[k];
            loaded = true;   // only once CACHE holds what was read: the migration above awaits
            unread = false;
            for (const migrate of MIGRATIONS) {
                try { migrate(); } catch { /* corrupt storage: each migration's comment says what decides then */ }
            }
            const successor = api.RETIRED_ENGINES[cached('engine', null)];
            if (successor) api.set('engine', JSON.stringify(successor));
            recover();
            return true;
        },
    };

    for (const k in api.ARROW_COLORS) SETTINGS[k] = '';

    let following = false;
    function follow() {
        if (following) return;
        following = true;
        try {
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area !== 'local') return;
                for (const k in changes) {
                    if ('newValue' in changes[k] || !loaded) CACHE[k] = changes[k].newValue;
                    else delete CACHE[k];
                }
                if (unread) api.init();
            });
        } catch { /* chrome.storage unavailable -> get() falls back to localStorage */ }
    }

    if (EXT_PAGE) api.init();
    self.MephistoConfig = api;
})();
