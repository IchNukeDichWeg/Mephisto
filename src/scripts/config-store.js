// Mephisto config store: a synchronous CACHE over chrome.storage.local (the single source of truth,
// readable from every context), filled once by init() and kept live by onChanged. Values are the JSON
// strings localStorage held: get()==getItem, set(k, jsonString)==setItem. Synchronous readers must
// await `MephistoConfig.ready`, or they read an empty cache and can push stale values back.
(function () {
    const CACHE = {};
    let ready = false;
    let initP = null;   // the one in-flight/finished load, see init()
    // Once storage was read, a key missing from CACHE does not exist: the localStorage mirror misses
    // removals made from a content script.
    let loaded = false;

    // localStorage is a migration source and mirror only on OUR pages; in a content script it is the
    // SITE's, and writing config there would be a fingerprint.
    const EXT_PAGE = (location.protocol === 'chrome-extension:');

    function lsGet(key) { if (!EXT_PAGE) return null; try { return localStorage.getItem(key); } catch { return null; } }
    function lsSet(key, val) { if (!EXT_PAGE) return; try { localStorage.setItem(key, val); } catch { /* */ } }
    function lsRemove(key) { if (!EXT_PAGE) return; try { localStorage.removeItem(key); } catch { /* */ } }

    const api = {
        // the stored JSON string, or null when absent (localStorage.getItem's contract)
        get(key) {
            if (key in CACHE) return CACHE[key];
            if (loaded) return null;
            return lsGet(key); // extension origin only; null in the isolated world
        },
        set(key, val) {
            const s = String(val);
            CACHE[key] = s;
            try { chrome.storage.local.set({[key]: s}); } catch { /* SW asleep is fine, cache still set */ }
            lsSet(key, s);
        },
        remove(key) {
            delete CACHE[key];
            try { chrome.storage.local.remove(key); } catch { /* */ }
            lsRemove(key);
        },
        // HALF the cores (user call 09.08.2026: the page renders on the same box), clamped to the
        // sliders' 1..24; 4 where hardwareConcurrency is undefined.
        defaultThreads() {
            const cores = navigator.hardwareConcurrency;
            return cores ? Math.max(1, Math.min(24, Math.floor(cores / 2))) : 4;
        },
        // Engines that no longer ship (a saved one could never load) -> their successor.
        RETIRED_ENGINES: {'stockfish-dev-nnue': 'stockfish-19-nnue',
                          'stockfish-18-small-nnue': 'stockfish-19-small-nnue'},
        liveEngine(id) { return this.RETIRED_ENGINES[id] || id; },

        // ARROW PALETTES: shipped, colour-blind, or Custom (the arrow_color_* keys, kept whichever is
        // picked). The colour-blind set: the eight Okabe-Ito colours, three greys and four extras, one
        // per family. Tablebase, refutation and forced-theirs picked by worst CIELAB distance under
        // simulated deutan/protan/tritan vision (Machado 2009): >= 33, >= 31, and 5 -> 23.
        ARROW_PALETTES: ['default', 'colorblind', 'custom'],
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
            try { current = JSON.parse(this.get('search_mode')); } catch { /* corrupt -> time */ }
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

        // Load storage into the cache and run the one-time migrations. ONE LOAD for every caller: a
        // second one would write an older snapshot over the first one's migrations.
        init() {
            return initP || (initP = api.loadOnce());
        },
        async loadOnce() {
            if (ready) return;
            let all = {}, read = false;
            try { all = await chrome.storage.local.get(null); read = true; } catch { /* unreadable -> empty */ }
            if (!all.__cfg_migrated && EXT_PAGE) {
                try {
                    for (let i = 0; i < localStorage.length; i++) {
                        const k = localStorage.key(i);
                        // config keys only -- skip the content-script's page caches (mephisto.*)
                        if (k && !k.startsWith('mephisto.') && !(k in all)) all[k] = localStorage.getItem(k);
                    }
                } catch { /* no localStorage here */ }
                all.__cfg_migrated = '1';
                try { await chrome.storage.local.set(all); } catch { /* */ }
            }
            Object.assign(CACHE, all);
            loaded = read;   // only once CACHE holds what was read: the migration above awaits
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
            // A migration's values and its flag in ONE storage write: another context loading at the
            // same moment sees all or nothing (a fold seen without its flag would fold twice).
            const commit = (write) => {
                Object.assign(CACHE, write);
                try { chrome.storage.local.set(write); } catch { /* cache still set */ }
                for (const [k, v] of Object.entries(write)) lsSet(k, v);
            };
            // ONE MAIA ENTRY, ONE RATING: Maia-1 moves to Maia-3 at its band; Maia-2 keeps its own rating.
            try {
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
            } catch { /* corrupt -> the panel's defaults decide */ }
            // ERR LIKE YOUR RATING BECAME THE DEFAULT: whoever had tuned the move-mix shares keeps them
            // (it is set off), never over a choice already made.
            try {
                if (!CACHE.__match_default) {
                    const MIX = ['humanize_top', 'humanize_second', 'humanize_third', 'humanize_fourth',
                        'humanize_inaccuracy', 'humanize_mistake', 'humanize_blunder'];
                    if (CACHE['humanize_match'] === undefined && MIX.some(k => CACHE[k] !== undefined)) {
                        api.set('humanize_match', JSON.stringify(false));
                    }
                    api.set('__match_default', '1');
                }
            } catch { /* corrupt -> the default decides */ }
            // WALK WITH ARROW KEYS BECAME TWO HOTKEYS: on keeps the arrow keys (or a rebinding), off
            // clears both saved ones (they would start firing). A custom toggle on it is unassigned.
            try {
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
            } catch { /* corrupt -> the defaults decide: both unbound */ }
            // PACE TO CLOCK IS ALWAYS ON: its saved binding (holding 'k') and a custom toggle on it go.
            try {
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
            } catch { /* corrupt -> nothing to drop */ }
            // THE VARIANCES ARE FOLDED INTO THEIR TIMES (owner call): a move draws a time plus up to that
            // time again, so base + variance/2 = 1.5 * new keeps the average. Absent keys are their
            // defaults (think 0 +0, move 400 +400). Skipped when storage was unreadable.
            try {
                if (loaded && !CACHE.__variance_folded) {
                    const num = (k, d) => {
                        const v = Number(cached(k, null) ?? d);
                        return Number.isFinite(v) && v >= 0 ? v : d;
                    };
                    const write = {__variance_folded: '1'};
                    for (const [base, vari, d0, d1] of [['think_time', 'think_variance', 0, 0], ['move_time', 'move_variance', 400, 400]]) {
                        if (!(base in CACHE) && !(vari in CACHE)) continue;
                        write[base] = JSON.stringify(Math.round((num(base, d0) + num(vari, d1) / 2) / 1.5));
                    }
                    commit(write);
                    for (const k of ['think_variance', 'move_variance']) if (k in CACHE) api.remove(k);
                }
            } catch { /* corrupt -> the times stay as stored */ }
            // ARROW PALETTE: stored arrow_color_* keys equal to a colour-blind table (current, or the
            // older 15- and 14-key ones) are that palette, other stored colours are Custom.
            // __arrow_palette2 re-checks installs the first version filed as Custom.
            try {
                if (loaded && !CACHE.__arrow_palette2) {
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
            } catch { /* corrupt -> the default palette */ }
            // PLAY FOR THE WIN IS THE FIGHTER PLAYSTYLE (owner call): on with Balanced (or none) becomes
            // Fighter; another named style wins. Both keys go, and a custom toggle on it is unassigned.
            try {
                if (loaded && !CACHE.__contempt_fighter) {
                    const write = {__contempt_fighter: '1'};
                    const style = cached('playstyle', 'balanced');
                    if (cached('contempt', false) === true && (!style || style === 'balanced')) write.playstyle = JSON.stringify('fighter');
                    const custom = unassignCustom('contempt');
                    if (custom) write.hotkey_custom = custom;
                    commit(write);
                    for (const k of ['contempt', 'contempt_cp']) if (k in CACHE) api.remove(k);
                }
            } catch { /* corrupt -> the style stays as stored */ }
            // DARK MODE IS THE THEME SELECT (owner call): dark_mode true is Dark, else Light (what that
            // install showed). A fresh install's System comes from onInstalled. A custom toggle goes.
            try {
                if (loaded && !CACHE.__theme) {
                    const write = {__theme: '1'};
                    if (!('theme' in CACHE)) {
                        write.theme = JSON.stringify(cached('dark_mode', false) === true ? 'dark' : 'light');
                    }
                    const custom = unassignCustom('dark_mode');
                    if (custom) write.hotkey_custom = custom;
                    commit(write);
                    if ('dark_mode' in CACHE) api.remove('dark_mode');
                }
            } catch { /* corrupt -> System until the next load */ }
            // TRICKY JOINED THE BADGES: a "Show which" list saved before it existed gets it once. Every
            // class turned off stays off; a list saved later says on purpose whether Tricky is in it, and
            // an empty one (every badge off) asked for none.
            try {
                if (loaded && !CACHE.__tricky_badge) {
                    const write = {__tricky_badge: '1'};
                    const which = cached('live_classify_which', null);
                    if (Array.isArray(which) && which.length && !which.includes('tricky')) write.live_classify_which = JSON.stringify([...which, 'tricky']);
                    commit(write);
                }
            } catch { /* corrupt -> the readers' default: every class */ }
            ready = true;
        },
    };

    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            for (const k in changes) {
                if ('newValue' in changes[k]) CACHE[k] = changes[k].newValue;
                else delete CACHE[k];
            }
        });
    } catch { /* chrome.storage unavailable -> get() falls back to localStorage */ }

    api.ready = api.init();
    self.MephistoConfig = api;
})();
