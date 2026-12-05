import {define} from "../../../framework/require.js";
import {SettingsPage} from "../../../util/SettingsPage.js";
import {refreshLimitWarnings} from "../../../util/limits.js";

// What a move that gives up `lossCp` centipawns is worth, with Lichess's own formulas so a cp figure
// reads the same as a Lichess game review:
//   winPercent -- lila WinPercent.scala, the PR #11148 regression (NOT Stockfish's own formula)
//   accuracy   -- lila AccuracyPercent.scala, derived from the before/after win%
// Taken from an EQUAL position (win% 50 before the move): 110cp = a 10% win-drop = Inaccuracy,
// 230cp = 20% = Mistake, 377cp = 30% = Blunder, which is where the defaults sit.
function moveQuality(lossCp) {
    const winPct = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    const drop = 50 - winPct(-lossCp); // our win% after a move that loses this much, from equal
    const acc = Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * drop) - 3.1669 + 1));
    return {acc, drop};
}

// The seven mix categories paired with the threshold that defines each. Top move has no threshold:
// it IS the best move, so it gives up nothing.
const HUMANIZE_BANDS = [
    ['humanize_top', null],
    ['humanize_second', 'humanize_cp_second'],
    ['humanize_third', 'humanize_cp_third'],
    ['humanize_fourth', 'humanize_cp_fourth'],
    ['humanize_inaccuracy', 'humanize_cp_inaccuracy'],
    ['humanize_mistake', 'humanize_cp_mistake'],
    ['humanize_blunder', 'humanize_cp_blunder'],
];

// a stored number setting, or `fallback` when it is missing or not a number
function storedNumber(key, fallback) {
    try { const v = JSON.parse(MephistoConfig.get(key)); return (v != null && isFinite(+v)) ? +v : fallback; }
    catch (e) { return fallback; }
}

// a status line under a settings row; `bad` colours it as an error
function statusLine(id) {
    return (text, bad) => {
        const el = document.getElementById(id);
        if (el) { el.textContent = text || ''; el.style.color = bad ? 'var(--mp-bad, #c0392b)' : ''; }
    };
}

// the dark-mode slider fill (options.js repaints only on user input)
function paintRangeFill(range) {
    range?.style.setProperty('--fill', ((range.value - range.min) / (range.max - range.min) * 100) + '%');
}

// The Bot Tricks game list, from src/scripts/bot-games.js. The pasted-PGN entry is always offered:
// the panel, not this page, checks whether the paste is usable.
function fill_bot_games() {
    const sel = document.getElementById('bot_trick_game_select');
    if (!sel || sel.options.length) return;
    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; sel.appendChild(o); };
    // the panel's own keys and shape, result included, so the two lists read the same
    const t = (k, d, v) => (self.MephistoI18n ? MephistoI18n.t(k, d, v) : d);
    add('auto', t('panel.bot.auto', 'Auto (fits your colour)'));
    for (const g of (self.MephistoBotGames || [])) {
        const res = g.winner === 'white' ? '1-0' : g.winner === 'black' ? '0-1' : '\u00bd-\u00bd';
        add(g.id, t('panel.bot.opt', '{name} - {n} ({res})', {name: g.name, n: Math.ceil(g.moves.length / 2), res}));
    }
    add('pgn', t('panel.bot.pgn_name', 'Your pasted game'));
}

// THE LONG JOBS OUTLIVE THE PAGE. Coming back to General runs onInit again on new markup while a
// tablebase download or puzzle import keeps going, so their state lives here, not in the init's
// closure: require.js loads this module once per options tab, so every re-init sees the same objects.
const tbDownload = {run: null};

// PANEL DETAIL: one preset over the four display-only switches, in the order computer_evaluation,
// material_balance, square_heatmap, move_reason. A stored mix that is none of these reads Custom;
// the switches keep their own rows under the Panel section's Advanced block.
const PANEL_DETAIL = {
    minimal: [true, false, false, false],
    standard: [true, true, false, false],
    full: [true, true, true, true],
};
const panel_detail_of = (vals) => Object.keys(PANEL_DETAIL).find(k => PANEL_DETAIL[k].every((v, i) => v === vals[i])) || 'custom';
const puzzleImport = {running: false, line: ''};

// WHICH UPDATER BUTTONS A STATE CALLS FOR: only the ones that can do something. Choose Folder is for no
// folder yet (or after a failed write, when picking it again is the likely fix); Install needs a folder
// and a newer release with an update archive; Roll Back and Finish need something to undo or finish.
function updater_buttons(s) {
    const live = !!s.on && !!s.granted;
    return {
        check: live,
        folder: live && (!s.dir || !!s.forceFolder),
        install: live && !!s.dir && !!s.newer && !!s.asset && !s.pending,
        rollback: live && !!s.back,
        resume: live && !!s.pending,
    };
}

class GeneralSettings extends SettingsPage {
    init() {
        // BEFORE Materialize wraps the selects: it renders its list from the options present at init
        fill_bot_games();
        M.FormSelect.init(document.querySelectorAll('select'), {});
        M.Range.init(document.querySelectorAll('input[type=range]'), {});
        const engine_select = this.registerFormElement('engine', 'Engine:', 'select', 'stockfish-19-nnue');
        // The variant has no row here (the panel sets it); this page reads it for the Playstyle row and
        // resets a Fairy-only one below.
        const stored_variant = () => { try { return JSON.parse(MephistoConfig.get('variant')) || 'chess'; } catch (e) { return 'chess'; } };
        this.registerFormElement('fourpc_mode', 'Four-player Mode:', 'select', 'auto');
        const elo_input = this.registerFormElement('elo', 'Elo:', 'input', 0);
        this.registerFormElement('rodent_personality', 'Rodent Personality:', 'select', '---');
        this.registerFormElement('move_notation', 'Move Notation:', 'select', 'san');
        const arrow_labels = this.registerFormElement('arrow_labels', 'Evals on Arrows:', 'checkbox', false);
        this.registerFormElement('arrow_eval_side', 'Arrow Evals From:', 'select', 'white');
        const user_arrow_evals = this.registerFormElement('user_arrow_evals', 'Evals on Your Arrows:', 'checkbox', false);
        this.registerFormElement('user_arrow_replies', 'Replies on Your Arrows:', 'input', 0);
        // the side only matters while some arrow shows an eval, the replies only with your-arrow evals
        const sync_arrow_eval_rows = () => {
            document.getElementById('arrow_eval_side_row')?.classList.toggle('hidden', !arrow_labels.getValue() && !user_arrow_evals.getValue());
            document.getElementById('user_arrow_replies_row')?.classList.toggle('hidden', !user_arrow_evals.getValue());
        };
        arrow_labels.registerChangeListener(sync_arrow_eval_rows);
        user_arrow_evals.registerChangeListener(sync_arrow_eval_rows);
        sync_arrow_eval_rows();
        // what an arrow carries: one select over rank numbers and evals (bindPairSelect)
        this.bindPairSelect('arrow_label_view', this.registerFormElement('arrow_rank', 'Number Arrows:', 'checkbox', true), arrow_labels,
            {none: [false, false], rank: [true, false], eval: [false, true], both: [true, true]});
        this.registerFormElement('forced_lines', 'Forced Lines Ahead:', 'input', 0);
        // PV Arrows and its length: one "0 = off" stepper (bindOffStepper)
        this.bindOffStepper(this.registerFormElement('pv_walk', 'PV Arrows:', 'checkbox', false),
                            this.registerFormElement('pv_walk_limit', 'PV Arrows Length:', 'input', 5), 'pv_walk_view');
        this.registerFormElement('premove_plies', 'Premove Plies:', 'input', 2);
        this.registerFormElement('live_stats', 'Live Stats:', 'checkbox', false);
        const live_classify = this.registerFormElement('live_classify', 'Move Classification:', 'checkbox', false);
        const material_balance = this.registerFormElement('material_balance', 'Material Balance:', 'checkbox', false);
        const square_heatmap = this.registerFormElement('square_heatmap', 'Square Control Heatmap:', 'checkbox', false);
        // where the badge goes: one select over the two switches (bindPairSelect)
        this.bindPairSelect('class_where_view', live_classify,
            this.registerFormElement('class_on_board', 'Classification On The Board:', 'checkbox', false),
            {off: [false, false], panel: [true, false], board: [false, true], both: [true, true]});
        this.registerFormElement('streamer_alert', 'Opponent Streaming Notice:', 'checkbox', false);
        const search_mode_select = this.registerFormElement('search_mode', 'Search Budget:', 'select', 'time');
        // THE OPEN-ENDED SEARCH'S BUDGET. One slider, three units (plies, seconds or nodes by mode);
        // position 61, the default, is No Limit (`go infinite`) in all three.
        // KEEP IN STEP WITH popup.js's analysis_limit_value: an ES module and a content script cannot
        // import each other, so the ladder runs both on all 61 positions in all three modes.
        const analysis_limit_mode_select = this.registerFormElement('analysis_limit_mode', 'Analysis Limit:', 'select', 'time');
        const analysis_limit_range = this.registerFormElement('analysis_limit', 'Limit Amount:', 'range', 61);
        const ANALYSIS_LIMIT_MAX = 61;
        const analysis_limit_value = (mode, pos) => {
            // Only a missing or non-numeric value is No Limit. A stored 0 (an import, a hand edit) clamps to 1 like
            // the slider thumb does; `|| MAX` used to read it as No Limit while the slider showed 1.
            const n = pos == null || pos === '' ? NaN : Number(pos);
            const p = Math.max(1, Math.min(ANALYSIS_LIMIT_MAX, Math.round(Number.isNaN(n) ? ANALYSIS_LIMIT_MAX : n)));
            if (p >= ANALYSIS_LIMIT_MAX) return null;                   // infinite
            if (mode === 'depth') return p;
            if (mode === 'nodes') return Math.round(1e6 * Math.pow(1000, (p - 1) / 59));
            return p * 1000;
        };
        // Nodes read as 1.0M / 47M / 1.0B: digits past the leading two are noise on a log slider, and a
        // number that changes width makes the row twitch.
        const analysis_limit_label = (mode, pos) => {
            const v = analysis_limit_value(mode, pos);
            if (v == null) return MephistoI18n.t('set.no_limit', 'No Limit');
            if (mode === 'depth') return MephistoI18n.t('set.limit_depth_at', 'Depth {n}', {n: v});
            if (mode === 'time') return `${v / 1000}s`;
            return v >= 1e9 ? `${(v / 1e9).toFixed(1)}B nodes`
                 : v >= 1e6 ? `${(v / 1e6).toFixed(v < 1e7 ? 1 : 0)}M nodes` : `${v} nodes`;
        };
        const sync_analysis_limit = () => {
            const out = document.getElementById('analysis_limit_range')?.closest('.set-row')?.querySelector('.set-val');
            if (out) out.innerText = analysis_limit_label(analysis_limit_mode_select.getValue(),
                                                         analysis_limit_range.getValue());
        };
        analysis_limit_mode_select.registerChangeListener(sync_analysis_limit);
        analysis_limit_range.registerChangeListener(sync_analysis_limit);
        // `input` too, so the readout follows the thumb while it is dragged
        document.getElementById('analysis_limit_range')?.addEventListener('input', sync_analysis_limit);
        sync_analysis_limit();
        this.registerFormElement('compute_time', 'Search Time (ms):', 'input', 300);
        this.registerFormElement('compute_depth', 'Search Depth:', 'input', 16);
        // One row, like the panel's: only the stepper the budget names is shown; the other keeps its
        // value. registerChangeListener also runs when a stored value is filled in.
        const sync_budget_rows = () => {
            const depth = search_mode_select.getValue() === 'depth';
            const row = (id) => document.getElementById(id);
            if (row('compute_time_step')) row('compute_time_step').style.display = depth ? 'none' : '';
            if (row('compute_depth_step')) row('compute_depth_step').style.display = depth ? '' : 'none';
        };
        search_mode_select.registerChangeListener(sync_budget_rows);
        sync_budget_rows();
        const multipv_range = this.registerFormElement('multiple_lines', 'Multiple Lines:', 'range', 1);
        const threads_range = this.registerFormElement('threads', 'Threads:', 'range', MephistoConfig.defaultThreads());
        const memory_range = this.registerFormElement('memory', 'Memory:', 'range', 512);
        // a number the machine cannot honour gets one amber sentence, live as the slider moves
        const limitsWarn = () => refreshLimitWarnings(document.getElementById('set_limits_warn'),
            threads_range.getValue(), memory_range.getValue());
        threads_range.registerChangeListener(limitsWarn);
        memory_range.registerChangeListener(limitsWarn);
        setTimeout(limitsWarn, 300);   // once the stored values have been pulled into the form

        // WHAT THE EXTENSION COSTS IN STORAGE: the puzzle database alone can run to gigabytes. The
        // IndexedDB share (puzzles, own book, Game Review engines) comes from usageDetails, which is
        // Chrome-only and not in the spec: without it the parenthesis is dropped, not the line.
        const storEl = document.getElementById('storage_row');
        if (storEl && navigator.storage?.estimate) {
            navigator.storage.estimate().then(est => {
                const fmt = (b) => b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB`
                    : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`;
                const idb = est.usageDetails?.indexedDB;
                storEl.textContent = MephistoI18n.t('set.storage',
                    'Storage: {used} used{idb} - of {quota} available to this browser profile.', {
                        used: fmt(est.usage || 0),
                        idb: idb > 1e6 ? ` (${MephistoI18n.t('set.storage_idb', '{size} of it in IndexedDB: puzzles, opening book, Game Review engines', {size: fmt(idb)})})` : '',
                        quota: fmt(est.quota || 0),
                    });
            }).catch(() => { /* the readout is an extra; a refusal costs nothing */ });
        }
        const computer_evaluation = this.registerFormElement('computer_evaluation', 'Show Computer Evaluation:', 'checkbox', true);
        const threat_analysis = this.registerFormElement('threat_analysis', 'Show Threat Analysis', 'checkbox', false);
        // PLAYING WITH A NET: one select (Off / Quiet / Live) over the switch and its mode. The mode keeps
        // its value while the net is off; the tolerance row shows only while it is on. The quiet mode's
        // set-size fallback is fixed at 3 (SAFETY_NET_MAX in popup.js).
        const safety_net = this.registerFormElement('safety_net', 'Playing with a Net:', 'checkbox', false);
        const safety_net_mode = this.registerFormElement('safety_net_mode', 'Net Mode:', 'select', 'quiet');
        this.registerFormElement('safety_net_drop', 'Net Tolerance (win% drop):', 'input', 10);
        this.bindViewSelect('safety_net_view', [safety_net, safety_net_mode],
            () => (!safety_net.getValue() ? 'off' : safety_net_mode.getValue() === 'live' ? 'live' : 'quiet'),
            (v) => {
                if (v !== 'off' && safety_net_mode.getValue() !== v) safety_net_mode.setValue(v);
                if (safety_net.getValue() !== (v !== 'off')) safety_net.setValue(v !== 'off');
            },
            (v) => document.getElementById('safety_net_drop_row')?.classList.toggle('hidden', v === 'off'));

        // Bot tricks: its rows show only while it is on. `bot_trick_pgn` is a <textarea> registered as an
        // 'input': FormElement only touches .value and the 'input' event, which a textarea has.
        const bot_tricks = this.registerFormElement('bot_tricks', 'Bot Tricks (Play Computer):', 'checkbox', false);
        this.registerFormElement('bot_trick_game', 'Bot Game:', 'select', 'auto');
        this.registerFormElement('bot_trick_delay', 'Bot Move Delay (ms):', 'input', 500);
        this.registerFormElement('bot_trick_pgn', 'Your Own Game (PGN):', 'input', '');
        const sync_bot_trick_rows = () => {
            const on = bot_tricks.getValue();
            for (const id of ['bot_trick_game_row', 'bot_trick_delay_row', 'bot_trick_pgn_row']) {
                const row = document.getElementById(id);
                if (row) row.style.display = on ? '' : 'none';
            }
        };
        bot_tricks.registerChangeListener(sync_bot_trick_rows);
        sync_bot_trick_rows();

        const threat_human = this.registerFormElement('threat_human', 'Human Reply (Maia):', 'checkbox', false);
        const threat_human_elo = this.registerFormElement('threat_human_elo', 'Human Reply Rating:', 'input', 1500);
        // the rating shows only while something asks Maia at it: Human Reply, Second Opinion (registered
        // further down, it hooks in there) or Playing with a Net
        let second_opinion = null;
        const sync_human_reply_row = () => {
            const row = document.getElementById('threat_human_elo_row');
            const on = threat_human.getValue() || safety_net.getValue() || second_opinion?.getValue();
            if (row) row.style.display = on ? '' : 'none';
        };
        threat_human.registerChangeListener(sync_human_reply_row);
        safety_net.registerChangeListener(sync_human_reply_row);
        sync_human_reply_row();
        // THREAT: one select over the two switches. The human reply only runs with the threat search
        // (popup.js reads it behind threat_analysis), so a reply without the threat reads Off.
        this.bindViewSelect('threat_view', [threat_analysis, threat_human],
            () => (!threat_analysis.getValue() ? 'off' : threat_human.getValue() ? 'human' : 'arrow'),
            (v) => {
                if (threat_analysis.getValue() !== (v !== 'off')) threat_analysis.setValue(v !== 'off');
                if (threat_human.getValue() !== (v === 'human')) threat_human.setValue(v === 'human');
            });
        const simon_says_mode = this.registerFormElement('simon_says_mode', '"Hand and Brain" Mode:', 'checkbox', false);
        const autoplay = this.registerFormElement('autoplay', 'Autoplay:', 'checkbox', false);
        // AFTER THE GAME: Grind Mode and Accept Rematch as one select, shown with Autoplay (they only act
        // then: content-script grindTick/rematchTick). The delay shows only when a new game would start.
        const grind_mode = this.registerFormElement('grind_mode', 'Grind Mode:', 'checkbox', false);
        this.registerFormElement('grind_delay', 'Grind Delay (s):', 'input', 5);
        const accept_rematch = this.registerFormElement('accept_rematch', 'Accept Rematch:', 'checkbox', false);
        this.bindPairSelect('after_game_view', grind_mode, accept_rematch,
            {stop: [false, false], rematch: [false, true], both: [true, true], new: [true, false]});
        const sync_grind_row = () => {
            const on = autoplay.getValue();
            document.getElementById('after_game_row')?.classList.toggle('hidden', !on);
            document.getElementById('grind_delay_row')?.classList.toggle('hidden', !(on && grind_mode.getValue()));
        };
        grind_mode.registerChangeListener(sync_grind_row);
        autoplay.registerChangeListener(sync_grind_row);
        sync_grind_row();
        this.registerFormElement('premove', 'Premove:', 'checkbox', false);
        this.registerFormElement('ponder', 'Pondering:', 'checkbox', false);
        this.registerFormElement('tablebase', 'Endgame Tablebase:', 'checkbox', false);
        this.registerFormElement('mirror_ratio', 'Mirror Ratio (%):', 'input', 90);
        this.registerFormElement('refute', 'Refute My Mistakes:', 'checkbox', false);
        second_opinion = this.registerFormElement('second_opinion', 'Second Opinion:', 'checkbox', false);
        second_opinion.registerChangeListener(sync_human_reply_row);
        sync_human_reply_row();
        this.registerFormElement('human_error', 'Suggest a Human Error:', 'checkbox', false);
        this.registerFormElement('opp_prep', 'Opponent Prep:', 'checkbox', false);
        // the account and the filter show only while the player book is on
        const player_book = this.registerFormElement('player_book', 'Player Book:', 'checkbox', false);
        this.registerFormElement('player_book_user', 'Player Book Account:', 'input', '');
        this.registerFormElement('player_book_wins', 'Winning Games Only:', 'checkbox', true);
        const sync_player_book_rows = () => {
            for (const id of ['player_book_user_row', 'player_book_wins_row']) {
                document.getElementById(id)?.classList.toggle('hidden', !player_book.getValue());
            }
        };
        player_book.registerChangeListener(sync_player_book_rows);
        sync_player_book_rows();
        this.registerFormElement('game_log', 'Evals In Copied PGN:', 'checkbox', false);
        this.registerFormElement('session_stats', 'Session Stats:', 'checkbox', false);
        // Ending the game. Auto Resign and its threshold are one "0 = off" stepper (bindOffStepper);
        // the draw offer's margin is fixed (AUTO_DRAW_CP in popup.js).
        this.bindOffStepper(this.registerFormElement('auto_resign', 'Auto Resign:', 'checkbox', false),
                            this.registerFormElement('auto_resign_cp', 'Resign Below (cp):', 'input', 900), 'auto_resign_view');
        this.registerFormElement('auto_draw', 'Auto Draw Offer:', 'checkbox', false);
        this.registerFormElement('human_times', 'Human Move Times:', 'checkbox', false);
        this.registerFormElement('complexity_clock', 'Complexity Clock:', 'checkbox', false);
        // Time Trouble Mode and its threshold: one "0 = off" stepper (bindOffStepper)
        this.bindOffStepper(this.registerFormElement('time_trouble', 'Time Trouble Mode:', 'checkbox', false),
                            this.registerFormElement('time_trouble_at', 'Time Trouble Below (s):', 'input', 30), 'time_trouble_view');
        // a folder path on THIS machine; the service worker probes it via the native host
        this.registerFormElement('tb_path', 'Local Tablebase Folder:', 'input', '');
        const move_reason = this.registerFormElement('move_reason', 'Explain Moves:', 'checkbox', false);
        // PANEL DETAIL: picking a preset writes the four switches; Custom is only ever shown
        const detail = [computer_evaluation, material_balance, square_heatmap, move_reason];
        this.bindViewSelect('panel_detail_view', detail,
            () => panel_detail_of(detail.map(e => e.getValue())),
            (v) => { if (PANEL_DETAIL[v]) detail.forEach((e, i) => { if (e.getValue() !== PANEL_DETAIL[v][i]) e.setValue(PANEL_DETAIL[v][i]); }); });
        this.registerFormElement('hide_opponent', 'Hide Opponent Name:', 'checkbox', false);
        // OPENING BOOK: Explorer (show) and Book Moves (play) as one select; every pair has an option.
        // The database row shows while either is on.
        const explorer = this.registerFormElement('explorer', 'Opening Explorer:', 'checkbox', false);
        const book_play = this.registerFormElement('book_play', 'Play Book Moves:', 'checkbox', false);
        this.registerFormElement('explorer_db', 'Opening Database:', 'select', 'masters');
        this.bindPairSelect('opening_book_view', explorer, book_play,
            {off: [false, false], show: [true, false], both: [true, true], play: [false, true]});
        const sync_explorer_db_row = () => {
            document.getElementById('explorer_db_row')?.classList.toggle('hidden', !explorer.getValue() && !book_play.getValue());
        };
        explorer.registerChangeListener(sync_explorer_db_row);
        book_play.registerChangeListener(sync_explorer_db_row);
        sync_explorer_db_row();
        this.registerFormElement('playstyle', 'Playstyle:', 'select', 'balanced');
        // a credential: a `password` field, kept out of diagnostics and of the settings export
        this.registerFormElement('lichess_token', 'Lichess API token:', 'input', '');
        this.registerFormElement('background_play', 'Background Play:', 'checkbox', false);
        const help_mode = this.registerFormElement('help_mode', 'Help Mode:', 'checkbox', false);
        this.registerFormElement('humanize', 'Humanize:', 'checkbox', false);
        // 0 = off; the panel reads it fresh per move (humanize_target), like the rest of the mix
        const humanize_target = this.registerFormElement('humanize_target_acc', 'Target Accuracy:', 'input', 0);
        // THE one rating: Maia's strength, Humanize's Maia features, the row of the clock tables. The
        // panel's "Play like" slider is the same key.
        this.registerFormElement('maia3_elo', 'Play Like Rating:', 'input', 1500);
        // ON by default (owner's call): the guards can only take a planned mistake away (humanize_pick)
        this.registerFormElement('humanize_guards', 'Humanize Guards:', 'checkbox', true);
        // opt-in: scales the error shares by time control, clock left and phase (HUMANIZE TIME CONTROL)
        this.registerFormElement('humanize_tc_scale', 'Scale Errors to the Clock:', 'checkbox', false);
        // ON by default (HZ_MAIA_DEFAULT): Maia-3 at the Play-like rating picks the deviation and where
        this.registerFormElement('humanize_maia', 'Human-Like Mistakes:', 'checkbox', true);
        // ON by default (HZ_MATCH_DEFAULT): each move's quality from the Play-like rating's measured
        // spread (HUMANIZE MATCH); a tuned move mix kept it off (config-store.js)
        const humanize_match = this.registerFormElement('humanize_match', 'Err Like Your Rating:', 'checkbox', true);
        // ERROR MODEL: Err Like Your Rating and Target Accuracy as one select, in humanize_pick's order: a
        // target over 0 first, then the rating, else the custom mix. Target starts at the last target this
        // page saw (90 at first: targets of 85 to 95 landed within about a point in the simulation); the
        // mix table and Scale Errors to the Clock show under Custom, the only mode they act on.
        let last_target = 90;
        this.bindViewSelect('humanize_model_view', [humanize_match, humanize_target],
            () => (Number(humanize_target.getValue()) > 0 ? 'target' : humanize_match.getValue() ? 'rating' : 'custom'),
            (v) => {
                const t = Number(humanize_target.getValue());
                if (t > 0) last_target = t;
                humanize_target.setValue(String(v === 'target' ? last_target : 0));
                humanize_match.setValue(v !== 'custom');
            },
            (v) => {
                document.getElementById('humanize_target_row')?.classList.toggle('hidden', v !== 'target');
                document.getElementById('humanize_custom_block')?.classList.toggle('hidden', v !== 'custom');
            });
        // opt-in: think times from the measured spend per time control, phase and clock (HUMANIZE THINK)
        this.registerFormElement('humanize_think_tc', 'Think Like Your Time Control:', 'checkbox', false);
        const clock_mode = this.registerFormElement('clock_mode', 'Clock Mode:', 'checkbox', false);
        const mirror_mode = this.registerFormElement('mirror_mode', 'Mirror Time:', 'checkbox', false);
        // Mirror Ratio is only read while Mirror Time is on (its row is in Timing's Advanced block)
        const sync_mirror_row = () => {
            document.getElementById('mirror_ratio_row')?.classList.toggle('hidden', !mirror_mode.getValue());
        };
        mirror_mode.registerChangeListener(sync_mirror_row);
        sync_mirror_row();
        // CLOCK PACING: Clock Mode and Mirror Time as one select. Mirror wins when both are on
        // (clock_aware() is one OR the other), so the two switches hold three states.
        this.bindViewSelect('clock_pacing_view', [clock_mode, mirror_mode],
            () => (mirror_mode.getValue() ? 'mirror' : clock_mode.getValue() ? 'budget' : 'off'),
            (v) => { clock_mode.setValue(v === 'budget'); mirror_mode.setValue(v === 'mirror'); });
        const manual_mode = this.registerFormElement('manual_mode', 'Manual Mode:', 'checkbox', false);
        // MOVES: the four switches that decide who moves, as one select; picking turns exactly one on. A
        // stored combination shows as the one that wins in the panel: Hand & Brain, then Help, then
        // Manual, each of which keeps Autoplay from playing. Premove shows only with Autoplay.
        this.bindViewSelect('moves_view', [autoplay, help_mode, manual_mode, simon_says_mode],
            () => (simon_says_mode.getValue() ? 'hand_brain' : help_mode.getValue() ? 'help'
                : manual_mode.getValue() ? 'manual' : autoplay.getValue() ? 'autoplay' : 'off'),
            (v) => {
                autoplay.setValue(v === 'autoplay'); help_mode.setValue(v === 'help');
                manual_mode.setValue(v === 'manual'); simon_says_mode.setValue(v === 'hand_brain');
            },
            (v) => document.getElementById('premove_row')?.classList.toggle('hidden', v !== 'autoplay'));
        this.registerFormElement('opp_alert', 'Opponent Mistake Alert:', 'checkbox', false);
        this.registerFormElement('verbose_log', 'Verbose Logging:', 'checkbox', false);
        this.initClassifyChips();
        this.initOwnBook();
        this.initTablebaseFolder();
        this.initSteppers();
        this.initHumanizeMix();
        this.initHumanizeThresholds();
        this.initUiMode();
        this.initHotkeys();
        this.initPuzzleDb();
        this.initUpdater();
        this.initCopyDiagnostics();
        const puzzle_mode = this.registerFormElement('puzzle_mode', 'Puzzle Mode:', 'checkbox', false);
        // SOLUTION SOURCE: Read Solutions From The Page and Use The Debugger as one select. The debugger is
        // inert without the page read (background-script.js puzzleNetWanted wants puzzle_mode,
        // puzzle_capture and puzzle_capture_cdp), so a debugger-only pair reads as Engine and database.
        const puzzle_capture = this.registerFormElement('puzzle_capture', 'Read Solutions From The Page:', 'checkbox', false);
        const puzzle_capture_cdp = this.registerFormElement('puzzle_capture_cdp', 'Use The Debugger To Catch Solutions:', 'checkbox', false);
        this.bindViewSelect('puzzle_source_view', [puzzle_capture, puzzle_capture_cdp],
            () => !puzzle_capture.getValue() ? 'off' : puzzle_capture_cdp.getValue() ? 'cdp' : 'page',
            (v) => {
                const want = {off: [false, false], page: [true, false], cdp: [true, true]}[v];
                if (!want) return;
                if (puzzle_capture.getValue() !== want[0]) puzzle_capture.setValue(want[0]);
                if (puzzle_capture_cdp.getValue() !== want[1]) puzzle_capture_cdp.setValue(want[1]);
            });
        this.registerFormElement('puzzle_auto_next', 'Auto-Next Puzzle:', 'checkbox', false);
        // Auto-Next only acts while Puzzle Mode is on (content-script.js), so its row follows it
        const sync_puzzle_auto_next_row = () => document.getElementById('puzzle_auto_next_row')?.classList.toggle('hidden', !puzzle_mode.getValue());
        puzzle_mode.registerChangeListener(sync_puzzle_auto_next_row);
        sync_puzzle_auto_next_row();
        this.registerFormElement('python_autoplay_backend', 'Python Autoplay Backend:', 'checkbox', false);
        this.registerFormElement('think_time', 'Simulated Think Time (ms):', 'input', 0);
        this.registerFormElement('move_time', 'Simulated Move Time (ms):', 'input', 400);
        this.registerFormElement('drag_moves', 'Drag Pieces:', 'checkbox', false);
        const engineLabelTooltiped = document.querySelector('#engine-label-tooltiped');
        const engineLabelUntooltiped = document.querySelector('#engine-label-untooltiped');
        for (const range of [multipv_range, threads_range, memory_range]) {
            range.registerChangeListener(() => {
                // Scoped to the row: a section can hold two ranges. `.set-val` first, NOT the first
                // `.value`: M.Range injects its own <span class="value"> inside the drag thumb.
                let scope = range.elem.closest?.('.set-row');
                if (!scope) {                       // markup without .set-row
                    scope = range.elem;
                    while (scope && !scope.classList.contains('section')) scope = scope.parentElement;
                }
                const out = scope && (scope.querySelector('.set-val') || scope.querySelector('.value'));
                if (out) out.innerText = range.getValue();
            });
        }
        // Playstyle needs more than one scored line from an engine whose moves chess.js can replay: not
        // a cloud/remote engine, four-player chess or a Fairy variant. FULL mirror of
        // playstyle_applies() in popup.js; Multi Lines is no condition (a style raises it to two itself).
        const NO_STYLE = ['cloud-chessapi', 'cloud-stockfish-online', 'cloud-chesscom',
                          'remote', 'tetrarch-native'];
        const sync_playstyle_row = () => {
            const applies = !NO_STYLE.includes(engine_select.getValue())
                && ['chess', 'fischerandom'].includes(stored_variant());
            // `hidden`, NOT `filter-hidden`: the search box re-toggles that one on every row per keystroke
            document.getElementById('playstyle_select')?.closest('.set-row')
                ?.classList.toggle('hidden', !applies);
        };
        // a variant picked or detected in the panel while this page is open
        try { chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.variant) sync_playstyle_row(); }); } catch (e) { /* no storage events here */ }
        sync_playstyle_row();
        engine_select.registerChangeListener(() => {
            // stockfish.online takes only a depth, so choosing it moves the budget to Depth (and anything
            // else puts the old one back). The select has to move too, not just the stored value.
            const budget = MephistoConfig.applyEngineBudgetRule(engine_select.getValue());
            if (search_mode_select.getValue() !== budget) {
                search_mode_select.setValue(budget);
                sync_budget_rows();
            }
            const eloSection = document.getElementById('elo_section');
            // Engines with no UCI_Elo: must stay a subset of NO_ELO_ENGINES in popup.js (the ladder
            // checks). The one-pass nets' strength IS the net: keep in step with ONE_PASS_ENGINES in
            // popup.js. The cloud engines take no strength at all.
            const ONE_PASS = ['maia', 'maia2', 'maia3', 'elite-leela'];
            const NO_ELO = [...ONE_PASS, 'tetrarch-native', 'cloud-chessapi', 'cloud-stockfish-online'];
            eloSection?.classList.toggle('hidden', NO_ELO.includes(engine_select.getValue()));
            // Rodent IV's Personality sits beside its Elo cap: a style, not a strength. Keep in step with
            // RODENT_ENGINES in popup.js (the ladder pins it).
            const RODENT = ['rodent-native'];
            document.getElementById('rodent_personality_section')
                ?.classList.toggle('hidden', !RODENT.includes(engine_select.getValue()));
            // the four-player rules override is Tetrarch's alone
            document.getElementById('fourpc_mode_section')
                ?.classList.toggle('hidden', engine_select.getValue() !== 'tetrarch-native');
            // Chess960 survives an engine switch (every mainline Stockfish plays it via UCI_Chess960);
            // only Fairy-only variants reset, and never while the form is being filled from storage.
            if (!this.populating && !['fairy-stockfish-14-nnue', 'fairy-native'].includes(engine_select.getValue())
                    && !['chess', 'fischerandom'].includes(stored_variant())) {
                MephistoConfig.set('variant', JSON.stringify('chess'));
            }
            // the tooltip describes every engine kind (the cloud privacy warning included)
            engineLabelTooltiped?.classList.remove('hidden');
            engineLabelUntooltiped?.classList.add('hidden');
            // LAST: the block above can reset the variant, which the Playstyle row depends on
            sync_playstyle_row();
        })
    }

    // The panel's own Polyglot book: import into the extension's IndexedDB (book-store.js), tell the
    // worker its cache is stale, and always SAY what is loaded: a silent row reads as a failed load.
    initOwnBook() {
        const $ = (id) => document.getElementById(id);
        const say = statusLine('own_book_status');
        const sync = async () => {
            let info = null;
            try { info = await self.MephistoBooks.info(); } catch (e) { /* no store yet */ }
            $('own_book_remove')?.classList.toggle('hidden', !info);
            say(info
                ? `${info.name} - ${info.entries.toLocaleString()} book moves (${(info.bytes / 1048576).toFixed(1)} MB). Book Moves uses this book.`
                : 'No book loaded - Book Moves uses the online database.');
        };
        $('own_book_load')?.addEventListener('click', () => $('own_book_file')?.click());
        $('own_book_file')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            try {
                say(`Reading ${file.name}…`);
                const buffer = await file.arrayBuffer();
                await self.MephistoBooks.save(file.name, buffer);
                try { chrome.runtime.sendMessage({bookChanged: true}); } catch (e2) { /* SW asleep: it re-reads on wake */ }
                await sync();
            } catch (err) {
                console.warn('Mephisto book import:', err);
                // a coded book-store.js error gets its translated message; a storage failure keeps its own
                say(err && err.code ? MephistoI18n.errMsg(err) : `Refused: ${err.message || err}`, true);
            }
        });
        $('own_book_remove')?.addEventListener('click', async () => {
            try {
                await self.MephistoBooks.remove();
                try { chrome.runtime.sendMessage({bookChanged: true}); } catch (e2) { /* */ }
            } catch (err) { /* removing a missing book is fine */ }
            await sync();
        });
        sync();
    }

    // WHICH verdicts get drawn: one stored JSON list of class names (all on by default). The row shows
    // only while classification is on, in the panel or on the board (the panel filters both by it).
    initClassifyChips() {
        const $ = (id) => document.getElementById(id);
        const host = $('live_classify_which');
        const row = $('live_classify_which_row');
        const toggle = $('live_classify_checkbox');
        const onBoard = $('class_on_board_checkbox');
        if (!host || !row) return;
        const ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced',
                       'inaccuracy', 'mistake', 'miss', 'blunder'];
        const COLOR = {brilliant: '#26c2a3', great: '#5c8bb0', best: '#96bc4b', excellent: '#96bc4b',
                       good: '#96af8b', book: '#a88865', forced: '#8b8987', inaccuracy: '#f7c631',
                       mistake: '#e58f2a', miss: '#ff7769', blunder: '#fa412d'};
        const read = () => {
            try {
                const raw = JSON.parse(MephistoConfig.get('live_classify_which'));
                return Array.isArray(raw) ? raw : ORDER.slice();
            } catch (e) { return ORDER.slice(); }
        };
        let shown = read();
        const paint = () => {
            host.innerHTML = ORDER.map(k =>
                `<button type="button" class="set-chip${shown.includes(k) ? ' on' : ''}" data-k="${k}">`
                + `<i style="background:${COLOR[k]}"></i>${k}</button>`).join('');
        };
        host.addEventListener('click', (e) => {
            const btn = e.target.closest('.set-chip');
            if (!btn) return;
            const k = btn.dataset.k;
            shown = shown.includes(k) ? shown.filter(x => x !== k) : [...shown, k];
            MephistoConfig.set('live_classify_which', JSON.stringify(shown));
            paint();
        });
        const syncRow = () => { row.style.display = (toggle?.checked || onBoard?.checked) ? '' : 'none'; };
        toggle?.addEventListener('change', syncRow);
        onBoard?.addEventListener('change', syncRow);
        paint();
        syncRow();
        setTimeout(syncRow, 300);   // after the stored value has been pulled into the form
    }

    // Local Tablebases: the folder PICKER stores a File System Access handle (tb-store.js) for the
    // in-browser decoder. The row always SAYS its state: chosen + inventory, needs a Re-allow (Chrome
    // may drop read permission between sessions), or nothing chosen. Check asks the worker, which also
    // reports the native-host path route.
    initTablebaseFolder() {
        const $ = (id) => document.getElementById(id);
        const say = statusLine('tb_path_status');
        const notifyWorker = () => { try { chrome.runtime.sendMessage({tbChanged: true}); } catch (e) { /* SW asleep */ } };
        // The in-browser prober stops at 5 men (background-script.js TB_JS_MAX_MEN): a folder holding
        // 6-7 man tables must not read as answering those here.
        const bigNote = (men) => Object.keys(men || {}).some(n => +n > 5)
            ? ' ' + MephistoI18n.t('set.tb_big_online', '6- and 7-man tables are too large to read in the browser: those positions use the native host path below, or the online lookup.')
            : '';
        const menList = (men) => Object.keys(men).sort().map(n => `${n}-man: ${men[n]}`).join(', ');
        const sync = async () => {
            const perm = await self.MephistoTbStore.permission();
            $('tb_forget')?.classList.toggle('hidden', perm === 'missing');
            $('tb_allow')?.classList.toggle('hidden', perm !== 'prompt');
            if (perm === 'missing') {
                // the worker tries the Host Path through the native host before going online
                let hostPath = ''; try { hostPath = String(JSON.parse(MephistoConfig.get('tb_path')) || '').trim(); } catch (e) { /* unset */ }
                say(hostPath ? 'No folder chosen - Tablebase reads the Host Path through the native host, then the online lookup. Press Check to test it.'
                             : 'No folder chosen - Tablebase uses the online lookup.');
            } else if (perm === 'prompt') {
                say(MephistoI18n.errText('MPH-T02'), true);
            } else {
                // a download still running from before a re-init owns the line, ahead of the inventory:
                // files land as .part, so a fresh folder would count 0 tables and read as MPH-T01
                if (tbDownload.run?.report) { tbDownload.run.report(); return; }
                const inv = await self.MephistoTbStore.inventory().catch(() => null);
                if (!inv || !inv.tables) { say(MephistoI18n.errText('MPH-T01'), true); return; }
                say(`${inv.tables} tables (${menList(inv.men)}). Tablebase answers from this folder first, in-browser.` + bigNote(inv.men));
            }
        };
        $('tb_choose')?.addEventListener('click', async () => {
            let handle = null;
            try { handle = await window.showDirectoryPicker({mode: 'read'}); } catch (e) { /* cancelled */ }
            if (!handle) return;
            await self.MephistoTbStore.saveHandle(handle);
            notifyWorker();
            await sync();
        });
        $('tb_allow')?.addEventListener('click', async () => {
            const handle = await self.MephistoTbStore.getHandle();
            try { await handle?.requestPermission({mode: 'read'}); } catch (e) { /* denied */ }
            notifyWorker();
            await sync();
        });
        $('tb_forget')?.addEventListener('click', async () => {
            await self.MephistoTbStore.remove().catch(() => {});
            notifyWorker();
            await sync();
        });
        $('tb_check')?.addEventListener('click', () => {
            say('Checking…');
            chrome.runtime.sendMessage({tbInfo: true}, (res) => {
                // each worker state gets its own remedy: Re-allow, a folder with .rtbw files, or the
                // native host's own install/update line
                const err = res?.error || '';
                if (/re-allowing/.test(err)) { say(MephistoI18n.errText('MPH-T02'), true); return; }
                if (/holds no Syzygy/.test(err)) { say(MephistoI18n.errText('MPH-T01'), true); return; }
                if (/native (engine )?host/.test(err)) { say(err, true); return; }
                if (!res || res.error) { say(MephistoI18n.errText('MPH-T07', {detail: res?.error || 'no answer'}), true); return; }
                if (!res.tables) { say(MephistoI18n.errText('MPH-T01'), true); return; }
                const how = res.route === 'browser' ? 'in-browser' : 'via the native host';
                say(`${res.tables} tables (${menList(res.men)}). Tablebase answers from this folder first, ${how}.`
                    + (res.route === 'browser' ? bigNote(res.men) : ''));
            });
        });
        // ---- DOWNLOAD THE TABLES into the picked folder ------------------------------------------
        // THE SERVER'S OWN LISTING IS THE FILE LIST: the layout splits WDL from DTZ (`3-4-5-wdl`,
        // `3-4-5-dtz`, `6-wdl`, `6-dtz`), and the index gives each file's exact SIZE, which is what
        // makes "already there" mean "complete" rather than "a name that exists".
        const TB_BASE = 'https://tablebase.lichess.ovh/tables/standard';
        // TWO INDEPENDENT CHOICES: how many men (3-4-5, 0.9 GB, or six, 149 GB) and which tables. WDL is
        // the verdict and the smaller half; DTZ converts a win under the 50-move rule and is most of the
        // bytes. DTZ alone answers nothing (every probe reads WDL first), so "DTZ only" is offered as
        // the second half of a WDL download and its label says so.
        const TB_DIRS = {
            '345': {wdl: '3-4-5-wdl', dtz: '3-4-5-dtz'},
            '6': {wdl: '6-wdl', dtz: '6-dtz'},
        };
        const tbChosenDirs = () => {
            const men = $('tb_download_men')?.value || '345';
            const kind = $('tb_download_kind')?.value || 'both';
            const mens = men === 'both' ? ['345', '6'] : [men];
            const kinds = kind === 'both' ? ['wdl', 'dtz'] : [kind];
            return mens.flatMap(m => kinds.map(k => TB_DIRS[m][k]));
        };
        // Four at a time is polite to somebody else's host. Each worker holds its whole file in memory,
        // and a six-man file is up to ~2 GB (a 3-4-5 one ~30 MB): four of those kill the tab, so two
        // while a `6-*` directory is in the run. Streaming into the writable would remove the buffer,
        // but also the fallback path's second write.
        const tbParallel = (dirs) => dirs.some(d => d.startsWith('6-')) ? 2 : 4;
        // The progress arithmetic, outside `report()` so the suite can drive it. Skipped files (already
        // complete) leave the total, or a nearly-done resume reads "300/900 MB, ETA 41m" with 40 MB
        // left; the rate is measured on downloaded bytes only. No rate yet with bytes left: no ETA.
        const tbEta = (bytes, skippedBytes, totalBytes, elapsed) => {
            const mb = bytes / 1048576;
            const totalMb = Math.max(0, totalBytes - skippedBytes) / 1048576;
            const rate = elapsed > 0 ? mb / elapsed : 0;
            const left = Math.max(0, totalMb - mb);
            return {mb, totalMb, rate, eta: rate > 0 ? left / rate : (left > 0 ? null : 0)};
        };
        const minSec = (secs) => `${Math.floor(secs / 60)}m${String(Math.floor(secs % 60)).padStart(2, '0')}s`;
        // `KRBvKR.rtbw   07-Dec-2013 02:14   739600` -- name and size, which is all we need.
        const tbParseIndex = (html) => [...html.matchAll(/href="(K[^"]+\.(?:rtbw|rtbz))"[^<]*<\/a>\s+\S+\s+\S+\s+(\d+)/g)]
            .map(m => ({name: m[1], size: +m[2]}));

        // ONE RUN AT A TIME, each with its OWN stop flag: a shared flag let Stop-then-Download revive
        // the old workers beside the new ones. The run is claimed before the first await, so a
        // double-click cannot start two. Stop aborts the fetches and keeps the button disabled until
        // the run has settled. The run lives in module-level `tbDownload` and the button is looked up
        // by id each time, so a re-init mid-run gets a button that shows and stops that run.
        const tbBtn = (text, disabled) => {
            const b = $('tb_download');
            if (!b) return;
            if (text !== undefined) b.textContent = text;
            if (disabled !== undefined) b.disabled = disabled;
        };
        $('tb_download')?.addEventListener('click', async () => {
            const live = tbDownload.run;
            if (live) {
                // still in the permission checks below: the second half of a double-click, not a Stop
                if (live.started && !live.stop) {
                    live.stop = true;
                    live.abort.abort();
                    tbBtn('Download tables', true);
                }
                return;
            }
            const run = tbDownload.run = {stop: false, started: false, abort: new AbortController(), report: null};
            // try/FINALLY: anything that escapes (a rejected worker, a revoked handle) must not leave the
            // run claimed and the button reading "Stop" forever
            try {
                const dirs = tbChosenDirs();
                const handle = await self.MephistoTbStore.getHandle().catch(() => null);
                if (!handle) { say('Choose a folder first - that is where the tables go.', true); return; }
                // The picker asked for READ; write access is asked for only by a feature that needs it
                let perm = 'denied';
                try { perm = await handle.requestPermission({mode: 'readwrite'}); } catch (e) { /* */ }
                if (perm !== 'granted') { say(MephistoI18n.errText('MPH-T03'), true); return; }
                let host = false;
                try { host = await chrome.permissions.request({origins: ['https://tablebase.lichess.ovh/*']}); } catch (e) { /* */ }
                if (!host) { say(MephistoI18n.errText('MPH-T04'), true); return; }
                run.started = true;
                tbBtn('Stop');
                say('Reading the file list...');
                const wanted = [];
                for (const dir of dirs) {
                    let html = '';
                    try { html = await fetch(`${TB_BASE}/${dir}/`).then(r => r.ok ? r.text() : ''); } catch (e) { /* */ }
                    const files = tbParseIndex(html);
                    if (!files.length) { console.warn('Mephisto tablebase: no file list for', dir); say(MephistoI18n.errText('MPH-T05'), true); return; }
                    for (const f of files) wanted.push({...f, dir});
                }
                // Asked after the list is read, so the size is the server's real one. It is the whole
                // set's size, an upper bound (complete files are skipped later), and is not asked once
                // Stop was pressed while the list loaded.
                const wantGb = wanted.reduce((a, f) => a + f.size, 0) / 1073741824;
                if (!run.stop && wantGb > 10 && !confirm(`${dirs.join(', ')}: ${wanted.length} files, about `
                                                         + `${wantGb.toFixed(0)} GB in all (files already complete are skipped). Continue?`)) {
                    say(`Cancelled - the set is about ${wantGb.toFixed(0)} GB in all.`);
                    return;
                }

                // ALREADY THERE means there AND the right size: a half file reads as a table and answers
                // wrongly, which is worse than missing
                let done = 0, skipped = 0, bytes = 0, failed = 0, skippedBytes = 0, quota = false;
                const t0 = Date.now();
                const total = wanted.length;
                const totalBytes = wanted.reduce((a, f) => a + f.size, 0);
                const report = () => {
                    const elapsed = (Date.now() - t0) / 1000;
                    const {mb, totalMb, rate, eta} = tbEta(bytes, skippedBytes, totalBytes, elapsed);
                    const pct = Math.round((done + skipped) * 100 / total);
                    say(`${pct}%  ${done + skipped}/${total} files  ${mb.toFixed(0)}/${totalMb.toFixed(0)} MB  `
                        + `${rate.toFixed(1)} MB/s  elapsed ${minSec(elapsed)}  `
                        + (eta === null ? 'ETA --' : `ETA ${minSec(eta)}`)
                        + (failed ? `  (${failed} failed)` : ''));
                };
                const queue = wanted.slice();
                const worker = async () => {
                    while (!run.stop) {
                        const f = queue.shift();
                        if (!f) return;
                        try {
                            const existing = await handle.getFileHandle(f.name).then(h => h.getFile()).catch(() => null);
                            if (existing && existing.size === f.size) { skipped++; skippedBytes += f.size; report(); continue; }
                        } catch (e) { /* not there -- fetch it */ }
                        let res;
                        // a fetch cut by Stop is not a failed file
                        try { res = await fetch(`${TB_BASE}/${f.dir}/${f.name}`, {signal: run.abort.signal}); } catch (e) { if (!run.stop) failed++; continue; }
                        if (!res.ok) { failed++; continue; }
                        // Guarded like the fetch and the rename: a full disk, a revoked handle or a body
                        // cut mid-read must fail this file, not reject the whole run.
                        let buf, tmp;
                        try {
                            buf = await res.arrayBuffer();
                            // Written under a temporary name and renamed once complete, so a half file can
                            // never LOOK like a table (`.part` never matches a real name).
                            tmp = await handle.getFileHandle(`${f.name}.part`, {create: true});
                            const w = await tmp.createWritable();
                            await w.write(buf);
                            await w.close();
                        } catch (e) {
                            if (run.stop && e && e.name === 'AbortError') continue;   // body cut by Stop
                            failed++;
                            // Out of space is not a per-file problem: stop the whole run
                            if (e && e.name === 'QuotaExceededError') {
                                run.stop = true;   // the siblings read this in their while()
                                quota = true;
                                say(MephistoI18n.errText('MPH-T06'), true);
                            }
                            continue;
                        }
                        try {
                            if (tmp.move) await tmp.move(f.name);
                            else {
                                const dest = await handle.getFileHandle(f.name, {create: true});
                                const dw = await dest.createWritable();
                                await dw.write(buf);
                                await dw.close();
                                await handle.removeEntry(`${f.name}.part`).catch(() => {});
                            }
                        } catch (e) { failed++; continue; }
                        done++;
                        bytes += buf.byteLength;
                        report();
                    }
                };
                run.report = report;
                report();
                await Promise.all(Array.from({length: tbParallel(dirs)}, worker));
                const stopped = run.stop;
                run.report = null;
                tbBtn('Download tables');
                // OUT OF SPACE STAYS THE HEADLINE, not the "Stopped." a pressed Stop gives
                say(`${quota ? MephistoI18n.errText('MPH-T06') + ' ' : stopped ? 'Stopped. ' : 'Done. '}${done} downloaded (${(bytes / 1048576).toFixed(0)} MB), `
                    + `${skipped} already there${failed ? `, ${failed} failed` : ''}. Press Check to verify.`,
                    failed > 0);
                notifyWorker();
            } finally {
                tbDownload.run = null;      // only now: this run's workers have all returned
                tbBtn('Download tables', false);
            }
        });
        // arriving while a run from an earlier visit is still going: this button is that run's
        if (tbDownload.run?.started) tbBtn(tbDownload.run.stop ? 'Download tables' : 'Stop', !!tbDownload.run.stop);

        sync();
    }

    // ONE SELECT OVER TWO SWITCHES that answer one question (where a badge is drawn, what an arrow
    // carries). View only: it writes the two existing keys, which stay in the row as hidden inputs, so
    // nothing needs migrating. `values` maps each option to the [a, b] pair it stands for.
    bindPairSelect(viewId, a, b, values) {
        const sel = document.getElementById(viewId);
        if (!sel || a.missing || b.missing) return;
        const show = () => {
            const want = Object.keys(values).find(k => values[k][0] === a.getValue() && values[k][1] === b.getValue());
            if (!want || sel.value === want) return;
            sel.value = want;
            // Materialize shows its own input over the select (FormElement.setValue does the same)
            const wrap = sel.parentElement;
            const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
            if (shown) shown.value = sel.selectedOptions[0]?.innerText || '';
        };
        sel.addEventListener('change', () => {
            const pair = values[sel.value];
            if (!pair) return;
            if (a.getValue() !== pair[0]) a.setValue(pair[0]);
            if (b.getValue() !== pair[1]) b.setValue(pair[1]);
        });
        a.registerChangeListener(show);
        b.registerChangeListener(show);
        show();
    }

    // ONE SELECT OVER STORED KEYS THAT ARE NOT A TABLE OF PAIRS (the Error Model reads a number and a
    // switch). `read()` names the option the keys stand for, `write(v)` stores option v through the
    // keys' own FormElements, `onShow(v)` shows the rows that belong to it. View only, like
    // bindPairSelect.
    bindViewSelect(viewId, elems, read, write, onShow) {
        const sel = document.getElementById(viewId);
        if (!sel || elems.some(e => !e || e.missing)) return;
        const show = () => {
            // An emptied number field mid-edit reads as its default (for the Error Model, target 0,
            // which would hide the row under the cursor): wait for the commit.
            if (elems.some(e => e.elem?.type === 'number' && e.elem.value === '' && document.activeElement === e.elem)) return;
            const want = read();
            if (sel.value !== want) {
                sel.value = want;
                // Materialize shows its own input over the select (FormElement.setValue does the same)
                const wrap = sel.parentElement;
                const shown = wrap?.classList.contains('select-wrapper') ? wrap.querySelector('input.select-dropdown') : null;
                if (shown) shown.value = sel.selectedOptions[0]?.innerText || '';
            }
            onShow?.(want);
        };
        sel.addEventListener('change', () => { write(sel.value); show(); });
        for (const e of elems) e.registerChangeListener(show);
        show();
    }

    // "0 = OFF" STEPPERS: a switch whose only setting is a number (Time Trouble Mode, Auto Resign, PV
    // Arrows) shows as ONE stepper where 0 is off. The switch stays the source of truth and the number
    // keeps the last value that was on, both as hidden inputs. A typed value applies once in range and
    // is clamped when the field is left (typing 15 does not snap to 5 on the first key). The unit reads
    // Off at 0, and "+" from Off comes back on at the remembered number.
    bindOffStepper(toggle, number, viewId) {
        const view = document.getElementById(viewId);
        if (!view || toggle.missing || number.missing) return;
        const unit = view.closest('.set-ctl')?.querySelector('.set-unit');
        const lo = Number(number.elem.min) || 1;
        const hi = number.elem.max !== '' ? Number(number.elem.max) : Infinity;
        const show = () => {
            const on = toggle.getValue();
            if (document.activeElement !== view) view.value = on ? number.getValue() : 0;
            if (unit) unit.textContent = on ? (unit.dataset.unit || '') : MephistoI18n.t('ui.off', 'Off');
        };
        const apply = (commit) => {
            const raw = view.value, n = Math.round(Number(raw));
            if (raw === '' || !Number.isFinite(n)) { if (commit) show(); return; }
            if (n <= 0) {
                if (toggle.getValue()) toggle.setValue(false);
            } else if ((n >= lo && n <= hi) || commit) {
                const v = String(Math.max(lo, Math.min(hi, n)));
                if (v !== number.getValue()) number.setValue(v);
                if (!toggle.getValue()) toggle.setValue(true);
            }
            if (commit) { view.value = toggle.getValue() ? number.getValue() : 0; show(); }
        };
        view.addEventListener('input', () => apply(false));
        view.addEventListener('change', () => apply(true));
        // registered before initSteppers' own click handler, which then adds one step to this
        view.parentElement?.querySelector('.set-step-btn[data-step="1"]')?.addEventListener('click', () => {
            if (!toggle.getValue()) view.value = Number(number.getValue()) - (Number(view.step) || 1);
        });
        toggle.registerChangeListener(show);
        number.registerChangeListener(show);
        show();
    }

    // [-] value [+] beside a number field: steps by the input's OWN `step`, clamped to its min/max.
    // Dispatches BOTH 'input' (what FormElement saves on) and 'change' (what the humanize mix rows
    // listen for).
    initSteppers() {
        for (const btn of document.querySelectorAll('.set-step-btn')) {
            btn.addEventListener('click', () => {
                const input = btn.parentElement.querySelector('input[type=number]');
                if (!input) return;
                const step = +input.step || 1;
                // data-step is only the DIRECTION; the size is the input's own step
                let val = (+input.value || 0) + Math.sign(+btn.dataset.step || 0) * step;
                if (input.min !== '') val = Math.max(+input.min, val);
                if (input.max !== '') val = Math.min(+input.max, val);
                input.value = val;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
            });
        }
    }

    // Hotkeys: one rebindable key per action, all in config.hotkeys; defaults and labels live in
    // config-store.js. Clicking a key captures the next keydown (Esc cancels, Backspace/Delete
    // clears). Macros ride in config.hotkey_macros beside them.
    initHotkeys() {
        // The previous init's capture listener stays on the document, and a forced re-init fires no
        // hashchange: end its capture, or it swallows the next key and saves stale bindings.
        this.endHotkeyCapture?.();
        const container = document.getElementById('hotkey_rows');
        const resetBtn = document.getElementById('hotkey_reset_btn');
        if (!container || !resetBtn) return; // stale cached page html
        // shared with the panel's cheat sheet (config-store.js), translated per action (hk.<action>)
        const LABELS = Object.fromEntries(Object.entries(MephistoConfig.HOTKEY_LABELS)
            .map(([a, l]) => [a, MephistoI18n.t('hk.' + a, l)]));
        const ORDER = ['manual_play', 'manual_mode', 'autoplay', 'premove', 'explorer', 'book_play',
            // only actions the panel can perform: one with no LABELS entry renders as "undefined"
            'help_mode', 'humanize', 'clock_mode', 'mirror_mode', 'eval_bar', 'eval_history', 'live_stats', 'tablebase', 'puzzle_mode',
            'copy_fen', 'copy_pgn', 'review_game', 'copy_diagnostics', 'redetect', 'compact', 'minimize', 'bot_trick', 'panic',
            'pv_back', 'pv_forward', 'shortcuts', ...MephistoConfig.HOTKEY_CUSTOM];
        // a '+' is a separator only when a key follows it, so the '+' key itself survives
        const pretty = (k) => !k ? ' - ' : k.split(/\+(?=.)/).map(p => p === ' ' ? 'Space' : (p.length === 1 ? p.toUpperCase() : p)).join(' + ');
        const save = (obj) => MephistoConfig.set('hotkeys', JSON.stringify(obj));
        let bindings = MephistoConfig.hotkeys();
        // the action being rebound, or 'macro:<index>' for a macro's key (hotkeyOwner's format)
        let capturing = null;
        this.endHotkeyCapture = () => { capturing = null; };

        // ---- Macros: one key, a sequence of the actions above (config `hotkey_macros`, sanitized by
        // MephistoConfig.hotkeyMacros). Steps are picked from ORDER only, so a macro cannot contain a
        // macro -- there is nothing to pick one by.
        const macroBox = document.getElementById('hotkey_macros'); // null on a stale cached page
        const macroAdd = document.getElementById('hotkey_macro_add_btn');
        const macroMsg = document.getElementById('hotkey_macro_msg');
        const t = (k, d, v) => MephistoI18n.t(k, d, v);
        const MAX_STEPS = MephistoConfig.HOTKEY_MACRO_MAX_STEPS;
        let macros = MephistoConfig.hotkeyMacros();
        const saveMacros = () => MephistoConfig.set('hotkey_macros', JSON.stringify(macros));
        const say = (text) => { if (macroMsg) macroMsg.textContent = text; };
        const ownerName = (o) => o.startsWith('macro:')
            ? t('set.macro_n', 'Macro {n}', {n: Number(o.slice(6)) + 1}) : (LABELS[o] || o);
        const smallBtn = (text, onClick) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = text;
            b.addEventListener('click', onClick);
            return b;
        };
        const renderMacros = () => {
            if (!macroBox) return;
            macroBox.innerHTML = '';
            macros.forEach((m, i) => {
                const row = document.createElement('div');
                row.className = 'set-key set-macro';
                const label = document.createElement('span');
                label.textContent = t('set.macro_n', 'Macro {n}', {n: i + 1});
                const cap = `macro:${i}`;
                const keyBtn = smallBtn(capturing === cap ? 'press a key…' : pretty(m.key),
                    () => { capturing = (capturing === cap) ? null : cap; render(); });
                keyBtn.className = (capturing === cap) ? 'capturing' : '';
                const steps = document.createElement('span');
                steps.className = 'set-macro-steps';
                m.steps.forEach((step, j) => {
                    const sel = document.createElement('select');
                    sel.className = 'browser-default'; // Materialize would hide a select it did not init
                    sel.add(new Option(t('set.macro_pick_step', 'Choose an action…'), '', false, !step));
                    for (const a of ORDER) sel.add(new Option(LABELS[a] || a, a, false, a === step));
                    sel.addEventListener('change', () => { m.steps[j] = sel.value; saveMacros(); });
                    steps.appendChild(sel);
                    if (m.steps.length > 1) {
                        const x = smallBtn('×', () => { m.steps.splice(j, 1); saveMacros(); render(); });
                        x.title = t('set.macro_remove_step', 'Remove this step');
                        steps.appendChild(x);
                    }
                });
                if (m.steps.length < MAX_STEPS) {
                    steps.appendChild(smallBtn(t('set.macro_add_step', '+ Step'),
                        () => { m.steps.push(''); saveMacros(); render(); }));
                }
                const del = smallBtn(t('set.macro_remove', 'Remove'), () => {
                    macros.splice(i, 1); saveMacros(); capturing = null; say(''); render();
                });
                row.append(label, keyBtn, steps, del);
                macroBox.appendChild(row);
            });
        };
        // a new macro starts with no key and one UNCHOSEN step: inert until both are picked
        macroAdd?.addEventListener('click', () => {
            macros.push({key: '', steps: ['']});
            saveMacros();
            capturing = `macro:${macros.length - 1}`; // straight to choosing its key
            render();
        });

        // ---- Custom toggles: each HOTKEY_CUSTOM row also picks the on/off setting its key flips, from
        // every checkbox setting on this page, named the way the page shows it (translated).
        let customs = MephistoConfig.hotkeyCustom();
        const saveCustoms = () => MephistoConfig.set('hotkey_custom', JSON.stringify(customs));
        const rowName = (fe) => {
            // a switch held under a combined control (bindPairSelect) names itself by its hidden input
            if (fe.elem?.hidden && fe.elem.title) return fe.elem.title;
            const lbl = fe.elem?.closest?.('.set-row')?.querySelector('.set-lbl');
            if (lbl) {
                const c = lbl.cloneNode(true);
                c.querySelectorAll('.material-icons').forEach(i => i.remove());
                const text = c.textContent.replace(/\s+/g, ' ').trim();
                if (text) return text;
            }
            return String(fe.desc || fe.name).replace(/:\s*$/, '');
        };
        const choices = () => this.formElements.filter(fe => fe.type === 'checkbox' && fe.elem)
            .map(fe => ({setting: fe.name, label: rowName(fe), def: fe.default === true}))
            .sort((a, b) => a.label.localeCompare(b.label));
        const customPicker = (i) => {
            const sel = document.createElement('select');
            sel.className = 'browser-default set-custom-pick';
            sel.add(new Option(t('set.custom_pick', 'Choose a setting…'), '', false, !customs[i].setting));
            for (const c of choices()) sel.add(new Option(c.label, c.setting, false, c.setting === customs[i].setting));
            sel.addEventListener('change', () => {
                const c = choices().find(x => x.setting === sel.value);
                customs[i] = c || {setting: '', label: '', def: false};
                saveCustoms();
            });
            return sel;
        };

        const render = () => {
            container.innerHTML = '';
            for (const action of ORDER) {
                const row = document.createElement('div');
                row.className = 'set-key';
                const label = document.createElement('span');
                label.textContent = LABELS[action];
                const btn = smallBtn((capturing === action) ? 'press a key…' : pretty(bindings[action]),
                    () => { capturing = (capturing === action) ? null : action; render(); });
                btn.className = (capturing === action) ? 'capturing' : '';
                row.append(label, btn);
                const ci = MephistoConfig.HOTKEY_CUSTOM.indexOf(action);
                if (ci >= 0) { row.classList.add('set-custom'); row.appendChild(customPicker(ci)); }
                container.appendChild(row);
            }
            renderMacros();
        };
        // Leaving the page ends a capture: the listener below is on the document and outlives this
        // page, so a capture left open rebound the action to the next key pressed anywhere in Options.
        document.defaultView?.addEventListener?.('hashchange', () => { capturing = null; });
        // one document-level capture listener; only acts while rebinding
        document.addEventListener('keydown', (e) => {
            if (!capturing) return;
            e.preventDefault(); e.stopPropagation();
            const mi = capturing.startsWith('macro:') ? Number(capturing.slice(6)) : -1;
            if (e.key === 'Escape') { capturing = null; say(''); return render(); }
            if (e.key === 'Backspace' || e.key === 'Delete') {
                if (mi >= 0) { macros[mi].key = ''; saveMacros(); } else { bindings[capturing] = ''; save(bindings); }
                capturing = null; say(''); return render();
            }
            // wait for the real key. AltGraph too: Windows sends Control then AltGraph for one AltGr
            // press (Linux AltGraph for ISO_Level3_Shift), or no AltGr symbol (@ # | [ ] { } \ ~ €)
            // could be bound.
            if (['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'Fn', 'Hyper', 'Super', 'Symbol', 'OS'].includes(e.key)) return;
            // the content-script listener's own normalization (config-store.js), so what we store is
            // exactly what it compares
            const k = MephistoConfig.hotkeyString(e);
            // A key that already belongs to something else is REFUSED, visibly, and capture goes on:
            // the listener acts on the first owner it finds, so a second one would never fire.
            const owner = MephistoConfig.hotkeyOwner(k, mi);
            if (owner && owner !== capturing) {
                say(t('set.macro_key_clash', '{key} is already used by “{owner}” - pick another key, or Esc to cancel.',
                    {key: pretty(k), owner: ownerName(owner)}));
                return;
            }
            if (mi >= 0) { macros[mi].key = k; saveMacros(); } else { bindings[capturing] = k; save(bindings); }
            capturing = null;
            say('');
            render();
        }, true);
        // Reset restores the ACTION keys only. Macros are yours, not defaults, so they are kept -- but
        // a macro whose key a restored default now claims loses that key (the macro and its steps
        // stay, unbound), and the page says so. Keeping both would leave the macro silently dead.
        resetBtn.addEventListener('click', () => {
            MephistoConfig.remove('hotkeys');
            capturing = null;
            // the DEFAULTS, not hotkeys(): that leaves an action unbound while a macro holds its
            // default key, so the macro would keep the key a reset is meant to restore
            const taken = new Set(Object.values(MephistoConfig.HOTKEY_DEFAULTS).map(k => MephistoConfig.canonHotkey(k)));
            let cleared = 0;
            for (const m of macros) if (m.key && taken.has(m.key)) { m.key = ''; cleared++; }
            if (cleared) saveMacros();
            bindings = MephistoConfig.hotkeys();
            say(cleared ? t('set.macro_reset_cleared',
                'Hotkeys reset. {n} macro key(s) matched a restored default and were cleared - the macros are kept.',
                {n: cleared}) : '');
            render();
        });
        // Import refreshes the form elements only; the editor's state above was read once at init and
        // the next rebind would save it back over the import. pullConfigValues (below) calls this.
        this.refreshHotkeys = () => {
            bindings = MephistoConfig.hotkeys();
            macros = MephistoConfig.hotkeyMacros();
            customs = MephistoConfig.hotkeyCustom();
            capturing = null;
            render();
        };
        // after the constructor: settings registered below initHotkeys() belong in the custom pickers too
        queueMicrotask(render);
    }

    // Everything that re-reads the form from storage (page open, Import) re-reads the hotkey and
    // macro editor too: it is not a FormElement, so the base class does not know it exists.
    pullConfigValues() {
        super.pullConfigValues();
        this.refreshHotkeys?.();
    }

    // RESTORE DEFAULTS MEANS ALL OF THIS PAGE: also what the page draws by hand (the Humanize mix and
    // thresholds, classification chips, hotkeys and macros, Panel Style), then a reload, the one path
    // that redraws them all.
    onResetConfigValues() {
        // the token and the folder are not defaults: Import keeps both too
        this.clearConfigValues(['lichess_token', 'tb_path']);
        for (const k of ['humanize_top', 'humanize_second', 'humanize_third', 'humanize_fourth', 'humanize_inaccuracy',
            'humanize_mistake', 'humanize_blunder', 'humanize_cp_second', 'humanize_cp_third', 'humanize_cp_fourth',
            'humanize_cp_inaccuracy', 'humanize_cp_mistake', 'humanize_cp_blunder',
            'live_classify_which', 'hotkeys', 'hotkey_macros', 'hotkey_custom',
            // the stockfish.online Budget memo, or the old Budget comes back on the next engine switch
            MephistoConfig.BUDGET_MEMO_KEY]) MephistoConfig.remove(k);
        chrome.storage.local.remove('ui_mode', () => location.reload());
    }

    // Panel Style: 'floating' (in-page overlay) or 'popup' (toolbar bubble = no page footprint). A raw
    // key, not JSON: the service worker reads it to flip chrome.action.setPopup.
    initUiMode() {
        const sel = document.getElementById('ui_mode_select');
        if (!sel) return; // stale cached page html
        chrome.storage.local.get('ui_mode', ({ui_mode}) => {
            sel.value = ui_mode || 'floating';
            // the styled dropdown's text box was built before this answer arrived
            try { M.FormSelect.init(sel); } catch (e) { /* a browser-default select needs nothing */ }
        });
        sel.addEventListener('change', () => chrome.storage.local.set({ui_mode: sel.value}));
    }

    // Humanize move mix: seven number fields, NOT FormElements (the Total row is computed from them).
    // No auto-rescaling: the Total shows what's off ("90 (-10)" means add 10 somewhere); the popup
    // normalizes by the sum when picking, and reads the shares fresh on every pick.
    initHumanizeMix() {
        const MIX = [
            ['humanize_top', 50], ['humanize_second', 40], ['humanize_third', 4],
            ['humanize_fourth', 0], ['humanize_inaccuracy', 0],
            ['humanize_mistake', 5], ['humanize_blunder', 1],
        ];
        // `range` is optional: only a stale cached page still has the sliders
        const rows = MIX.map(([key, dflt]) => ({
            key, dflt,
            range: document.getElementById(`${key}_mixrange`),
            num: document.getElementById(`${key}_mixnum`),
        }));
        const total = document.getElementById('humanize_mix_total');
        if (!rows.every(r => r.num) || !total) return; // stale cached page html
        const updateTotal = () => {
            const sum = rows.reduce((a, r) => a + (+r.num.value || 0), 0);
            const diff = sum - 100;
            total.textContent = (diff === 0) ? '100 ✓' : `${sum} (${diff > 0 ? '+' : ''}${diff})`;
            total.classList.toggle('ok', diff === 0);
            total.classList.toggle('off', diff !== 0);
        };

        const set = (row, val, persist = true) => {
            val = Math.min(100, Math.max(0, Math.round(+val) || 0));
            if (row.range) row.range.value = val;
            row.num.value = val;
            paintRangeFill(row.range);
            if (persist) MephistoConfig.set(row.key, val);
            updateTotal();
            this.updateHumanizeSummary();
        };

        rows.forEach(r => {
            set(r, storedNumber(r.key, r.dflt), false); // opening the page writes nothing
            r.range?.addEventListener('input', () => set(r, r.range.value));
            r.num.addEventListener('change', () => set(r, r.num.value));
        });
    }

    // The whole mix in one number (the Total row's Accuracy cell): each category's accuracy weighted
    // by its share, read live off the inputs. Normalized by the ACTUAL sum, not by 100: the popup picks
    // proportionally, so this describes what an off-100 mix will really play.
    updateHumanizeSummary() {
        const cell = document.getElementById('humanize_mix_summary');
        if (!cell) return; // stale cached page html
        const num = (id) => +document.getElementById(id)?.value || 0;
        let share = 0, acc = 0, drop = 0;
        for (const [mixKey, cpKey] of HUMANIZE_BANDS) {
            const s = num(`${mixKey}_mixnum`);
            if (s <= 0) continue; // a category never played contributes nothing, not a zero
            const q = moveQuality(cpKey ? num(`${cpKey}_num`) : 0);
            share += s;
            acc += s * q.acc;
            drop += s * q.drop;
        }
        cell.textContent = share > 0
            ? `${Math.round(acc / share)}% acc · ${Math.round(drop / share)}% drop`
            : ' - ';
    }

    // Per-category centipawn thresholds, each with a live accuracy/win-drop readout from
    // moveQuality() (Lichess's formulas, from an equal position; the numbers are there).
    initHumanizeThresholds() {
        const CP = [
            ['humanize_cp_second', 40], ['humanize_cp_third', 75], ['humanize_cp_fourth', 110],
            ['humanize_cp_inaccuracy', 230], ['humanize_cp_mistake', 377], ['humanize_cp_blunder', 600],
        ];
        const rows = CP.map(([key, dflt]) => ({
            key, dflt,
            range: document.getElementById(`${key}_range`),
            num: document.getElementById(`${key}_num`),
            readout: document.getElementById(`${key}_readout`),
        }));
        if (!rows.every(r => r.num && r.readout)) return; // stale cached page html (range is optional)

        // short form: this sits in the mix table's Accuracy column, not on its own line
        const readoutText = (loss) => {
            const {acc, drop} = moveQuality(loss);
            return `${Math.round(acc)}% acc · ${Math.round(drop)}% drop`;
        };
        const set = (row, val, persist = true) => {
            // whole centipawns: a 5cp snap showed the 377 default as 375, a boundary nobody could type
            val = Math.min(800, Math.max(0, Math.round(+val) || 0));
            if (row.range) row.range.value = val;
            row.num.value = val;
            row.readout.textContent = readoutText(val);
            paintRangeFill(row.range);
            if (persist) MephistoConfig.set(row.key, val);
            this.updateHumanizeSummary();
        };
        rows.forEach(r => {
            set(r, storedNumber(r.key, r.dflt), false);
            r.range?.addEventListener('input', () => set(r, r.range.value));
            r.num.addEventListener('change', () => set(r, r.num.value));
        });
        // the mix populates first, so its summary saw empty cp fields
        this.updateHumanizeSummary();
    }

    // Copy Diagnostics: the same worker report the hotkey fetches, minus the panel-only context
    initCopyDiagnostics() {
        const btn = document.getElementById('copy_diag_btn');
        const status = document.getElementById('copy_diag_status');
        if (!btn || !status) return; // stale cached page html
        btn.addEventListener('click', () => {
            status.textContent = 'Collecting…';
            chrome.runtime.sendMessage({diagnostics: {site: 'settings page'}}, async (res) => {
                if (chrome.runtime.lastError || !res || res.error) {
                    status.textContent = `Could not collect diagnostics: ` +
                        `${chrome.runtime.lastError?.message || res?.error || 'no answer'}`;
                    return;
                }
                try {
                    await navigator.clipboard.writeText(res.report);
                    status.textContent = `Copied - ${res.report.split('\n').length} lines. Paste it into your report.`;
                } catch (e) {
                    status.textContent = `Collected, but the clipboard refused: ${e.message || e}`;
                }
            });
        });
    }

    // Self-update. NOT a FormElement; its config key `auto_update` is written by
    // MephistoUpdater.setEnabled and read by .enabled(). The SETTING is what the user chose; the
    // permission is only a capability (chrome.permissions.remove can answer false and keep it), and
    // on-with-no-permission says so.
    initUpdater() {
        const cb = document.getElementById('auto_update_checkbox');
        const checkBtn = document.getElementById('update_check_btn');
        const folderBtn = document.getElementById('update_folder_btn');
        const installBtn = document.getElementById('update_install_btn');
        const rollbackBtn = document.getElementById('update_rollback_btn');
        const resumeBtn = document.getElementById('update_resume_btn');
        const status = document.getElementById('update_status');
        if (!cb || !checkBtn || !folderBtn || !installBtn || !status) return; // stale cached page html

        const say = (t) => { status.textContent = t; };
        // A failure line: a coded error (MPH-U..) shows its translated message, the detail goes to the
        // console; an uncoded one keeps `fallback` in front. `changed` adds "Nothing was changed.",
        // never after a write that stopped part-way (MPH-U18, `partial`).
        const oops = (e, fallback, changed) => {
            console.warn('Mephisto updater:', e);
            if (!(e && e.code)) return `${fallback}: ${e?.message || e}`;
            return MephistoI18n.errMsg(e)
                + (changed && !e.partial ? ' ' + MephistoI18n.t('err.nothing_changed', 'Nothing was changed.') : '');
        };
        // a failure can change the buttons on offer (a partial write leaves Finish or Roll Back), so the
        // section is drawn again before the line is shown
        const failed = async (line) => { st.forceFolder = true; await render().catch(() => {}); say(line); };
        const buttons = [checkBtn, folderBtn, installBtn, rollbackBtn, resumeBtn].filter(Boolean);
        const current = chrome.runtime.getManifest().version;
        let latest = null; // last release seen, so Install can name it
        // what the buttons are drawn from (updater_buttons): refreshed by render(), report() and the failure paths
        const st = {on: false, granted: false, dir: null, back: null, pending: null, forceFolder: false};
        const layout = () => {
            const want = updater_buttons({...st, newer: latest?.newer, asset: latest?.asset});
            checkBtn.classList.toggle('hidden', !want.check);
            folderBtn.classList.toggle('hidden', !want.folder);
            installBtn.classList.toggle('hidden', !want.install);
            rollbackBtn?.classList.toggle('hidden', !want.rollback);
            resumeBtn?.classList.toggle('hidden', !want.resume);
        };

        const render = async () => {
            const on = await MephistoUpdater.enabled();
            const granted = on && await MephistoUpdater.hasPermission();
            cb.checked = on;
            buttons.forEach(b => b.disabled = !granted);
            Object.assign(st, {on, granted, dir: null, back: null, pending: null});
            if (!on) { layout(); return say('Off - Mephisto downloads nothing and asks GitHub for nothing extra.'); }
            if (!granted) {
                layout();
                return say('On, but Chrome is no longer holding the download permission - ' +
                    'switch this off and on again to ask for it.');
            }
            const dir = await MephistoUpdater.savedFolder();
            st.dir = dir;
            if (!dir) { layout(); return say(`On - you have v${current}. Choose the extension folder to finish setting this up.`); }
            say(`On - you have v${current}, and updates go into "${dir.name}".`);
            // both exist only after a previous install, so they are hidden until there is something to undo
            const [back, pending] = await Promise.all([
                MephistoUpdater.rollbackInfo().catch(() => null),
                MephistoUpdater.pendingInstall().catch(() => null),
            ]);
            Object.assign(st, {back, pending});
            if (back && rollbackBtn) rollbackBtn.textContent = `Roll Back to v${back.version}`;
            layout();
            if (pending) return say(`An update to v${pending.version} was interrupted before it finished. ` +
                `Press Finish Interrupted Update - the files are already downloaded.`);
            report(await MephistoUpdater.check().catch(() => null), dir);
        };

        // the one place a release becomes a sentence, for the check on page open and the Check button
        const report = (rel, dir) => {
            st.dir = dir || null;
            if (rel && rel.latest) latest = rel;
            layout();
            if (!rel || !rel.latest) return say(`On - you have v${current}. Could not reach GitHub just now.`);
            if (!rel.newer) return say(`Up to date - v${current} is the newest release.`);
            if (!dir) return say(`Update available - v${rel.latest}. Choose the extension folder, then press Install Update.`);
            if (!rel.asset) return say(`Update available - v${rel.latest}, but that release has no update archive. Download the full zip.`);
            say(`Update available - v${rel.latest} (${(rel.size / 1048576).toFixed(1)} MB). Press Install Update.`);
        };

        // Turning it ON asks Chrome for the release hosts (covered by <all_urls>, so no prompt shows);
        // a refusal snaps the switch back.
        cb.addEventListener('change', async () => {
            if (cb.checked) {
                const granted = await MephistoUpdater.requestPermission().catch(() => false);
                await MephistoUpdater.setEnabled(granted); // refusing the prompt leaves it off
                if (!granted) say('Chrome did not grant the download permission, so this stays off.');
            } else {
                // ORDER MATTERS: record the intent FIRST. chrome.permissions.remove can answer false and
                // keep the permission (a path-scoped grant can widen to the whole origin), and off has to
                // mean off whatever Chrome keeps.
                await MephistoUpdater.setEnabled(false);
                await MephistoUpdater.dropPermission().catch(() => {});
            }
            render();
        });

        checkBtn.addEventListener('click', async () => {
            say('Checking…');
            buttons.forEach(b => b.disabled = true);
            const rel = await MephistoUpdater.check({force: true}).catch(() => null);
            report(rel, await MephistoUpdater.savedFolder());
            buttons.forEach(b => b.disabled = false);
        });

        folderBtn.addEventListener('click', async () => {
            try {
                const picked = await MephistoUpdater.pickFolder();
                st.forceFolder = false;
                say(`Folder set - "${picked.name}", holding v${picked.version}.`);
                report(latest || await MephistoUpdater.check().catch(() => null), {name: picked.name});
            } catch (e) {
                // AbortError is the user closing the picker, which is not a failure and needs no line
                if (e?.name !== 'AbortError') say(oops(e, 'Could not use that folder', false));
            }
        });

        const runInstall = async () => {
            buttons.forEach(b => b.disabled = true);
            try {
                const res = await MephistoUpdater.install(say);
                if (res.already && res.reload) {
                    // the folder already holds it, Chrome has not loaded it yet
                    say(MephistoI18n.t('set.update_in_folder', 'v{version} is already in the extension folder, but Chrome has not loaded it yet. Reloading the extension; reload your game tabs.', {version: res.version}));
                    setTimeout(() => chrome.runtime.reload(), 1500);
                    return; // this page is about to go away
                } else if (res.already) {
                    say(`Up to date - v${res.version} is the newest release.`);
                } else {
                    // The line goes on screen before the reload tears this page down. The note tells the
                    // panel to show once what changed; the panel clears it.
                    await chrome.storage.local.set({mephisto_whats_new: {
                        version: res.installed, headline: res.headline || '', at: Date.now(),
                    }});
                    // AND a durable record of what is on disk: getManifest() reports the OLD version until
                    // Chrome reloads the extension, and whats_new is cleared once shown.
                    await chrome.storage.local.set({mephisto_installed_version: res.installed});
                    const kept = res.backedUp ? ` Roll back to v${res.from} from this page if it misbehaves.` : '';
                    say(`Installed v${res.installed} over v${res.from} - ${res.files} files.${kept} ` +
                        `Reloading the extension; reload your game tabs.`);
                    setTimeout(() => chrome.runtime.reload(), 1500);
                    return; // leave the buttons disabled: this page is about to go away
                }
            } catch (e) {
                await failed(oops(e, 'Update failed, and nothing was changed', true));
            }
            buttons.forEach(b => b.disabled = false);
        };
        installBtn.addEventListener('click', runInstall);

        rollbackBtn?.addEventListener('click', async () => {
            buttons.forEach(b => b.disabled = true);
            try {
                const res = await MephistoUpdater.rollback(say);
                // the record of what is on disk follows the roll back, or the panel would never offer
                // the release rolled back from again
                await chrome.storage.local.set({mephisto_installed_version: res.version});
                say(`Rolled back to v${res.version} - ${res.files} files restored` +
                    `${res.removed ? `, ${res.removed} removed` : ''}. Reloading the extension; reload your game tabs.`);
                setTimeout(() => chrome.runtime.reload(), 1500);
                return; // this page is about to go away
            } catch (e) {
                await failed(oops(e, 'Roll back failed, and nothing was changed', true));
            }
            buttons.forEach(b => b.disabled = false);
        });

        resumeBtn?.addEventListener('click', async () => {
            buttons.forEach(b => b.disabled = true);
            try {
                const res = await MephistoUpdater.finishStaged(say);
                // finishStaged answers `installed`, like install(); the same two notes Install leaves
                await chrome.storage.local.set({mephisto_whats_new: {version: res.installed, headline: res.headline || '', at: Date.now()},
                                                mephisto_installed_version: res.installed});
                say(`Finished the update to v${res.installed} - ${res.files} files. ` +
                    `Reloading the extension; reload your game tabs.`);
                setTimeout(() => chrome.runtime.reload(), 1500);
                return;
            } catch (e) {
                await failed(oops(e, 'Could not finish the update, and nothing was changed', true));
            }
            buttons.forEach(b => b.disabled = false);
        });

        // The panel's "click to install": the worker raises a flag holding the click's time and opens
        // this page. The flag is cleared BEFORE anything runs, under a lock, so neither a reload nor a
        // second open options tab starts another install, and it is honoured only right after the
        // click (a flag no page took up must not install whenever the page is next opened).
        const AUTOSTART_MS = 60000;   // a generous bound on opening this page, not a measurement
        const autostart = async () => {
            // `autostart` means run the install; `focus` means scroll here to finish setting it up
            const take = async () => {
                const flags = await chrome.storage.local.get(['mephisto_autostart_update', 'mephisto_focus_updates']);
                await chrome.storage.local.remove(Object.keys(flags));
                return flags;
            };
            const got = await (navigator.locks ? navigator.locks.request('mephisto-update-flags', take) : take());
            if (got.mephisto_focus_updates || got.mephisto_autostart_update) {
                document.getElementById('updates')?.scrollIntoView({block: 'center'});
            }
            if (!got.mephisto_autostart_update) return;
            const at = got.mephisto_autostart_update;
            if (typeof at !== 'number' || !(Date.now() - at <= AUTOSTART_MS)) return;
            if (!(await MephistoUpdater.isReady())) return;
            // the folder grant lapses across a browser restart, and asking again needs a click
            if (await MephistoUpdater.folder()) runInstall();
            else say('One click needed: the browser wants the folder confirmed. Press Install Update.');
        };

        render().then(autostart);
    }

    // Puzzle database import (an IndexedDB, not a config value). It runs HERE because a File cannot
    // survive chrome.runtime.sendMessage (JSON-serialized), and this extension-origin page writes the
    // same database the service worker reads.
    initPuzzleDb() {
        const btn = document.getElementById('puzzle_db_btn');
        const clearBtn = document.getElementById('puzzle_db_clear_btn');
        const file = document.getElementById('puzzle_db_file');
        const status = document.getElementById('puzzle_db_status');
        if (!btn || !file || !status) return; // stale cached page html
        const n = (x) => x.toLocaleString();
        // by id, so a running import's lines reach the page on screen after a re-init
        const say = (t) => {
            puzzleImport.line = t;
            const el = document.getElementById('puzzle_db_status');
            if (el) el.textContent = t;
        };
        // ALL the Remove buttons: importCsv commits batch by batch, so a Remove mid-import would leave
        // only the file's tail
        const busy = (on) => {
            for (const id of ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn']) {
                const b = document.getElementById(id);
                if (b) b.disabled = on;
            }
        };
        const idle = async () => {
            try {
                // per database: only the one for the site you are on is ever consulted
                const c = await PuzzleDB.count();
                const parts = [];
                if (c.li) parts.push(`${n(c.li)} Lichess`);
                if (c.cc) parts.push(`${n(c.cc)} Chess.com`);
                status.textContent = parts.length
                    ? `${parts.join(' · ')} puzzle positions loaded. Puzzle Mode plays the known solution.`
                    : 'No puzzle database loaded - Puzzle Mode uses the engine.';
            } catch (e) {
                console.warn('Mephisto puzzle database:', e);
                status.textContent = MephistoI18n.errText('MPH-P04');
            }
        };
        // an import from before a re-init is still running: keep its buttons off and its line up
        if (puzzleImport.running) { busy(true); status.textContent = puzzleImport.line; } else idle();
        btn.addEventListener('click', () => file.click());
        // per-site Remove: testing the live page-capture needs one site's database gone, not both
        const wireClear = (id, site, label) => {
            document.getElementById(id)?.addEventListener('click', async () => {
                status.textContent = `Removing ${label}…`;
                try { await PuzzleDB.clear(site); } catch (e) { /* reported by idle() */ }
                idle();
            });
        };
        wireClear('puzzle_db_clear_btn', undefined, 'all');
        wireClear('puzzle_db_clear_li_btn', 'li', 'Lichess');
        wireClear('puzzle_db_clear_cc_btn', 'cc', 'Chess.com');
        file.addEventListener('change', async () => {
            const f = file.files[0];
            file.value = ''; // re-picking the SAME file must fire 'change' again
            if (!f) return;
            // the published file is .zst, and DecompressionStream does gzip and deflate only
            if (/\.zst$/i.test(f.name)) {
                status.textContent = MephistoI18n.errText('MPH-P01');
                return;
            }
            puzzleImport.running = true;
            busy(true);
            say('Reading… (this takes roughly half an hour for the Lichess file; leave this page open)');
            try {
                const t0 = Date.now();
                // SAN -> UCI for the chess.com daily rows; here because the service worker, which also
                // loads puzzle-db.js, has no chess.js
                const sanToUci = (fen, sans) => {
                    try {
                        const g = new Chess('chess', fen);
                        const out = [];
                        for (const san of sans) {
                            const mv = g.move(san);
                            if (!mv) return null;
                            out.push(mv.from + mv.to + (mv.promotion || ''));
                        }
                        return out;
                    } catch (e) {
                        return null; // a SAN this position cannot explain -- skip the row
                    }
                };
                const res = await PuzzleDB.importCsv(f, ({rows, kept}) => {
                    const mins = (Date.now() - t0) / 60000;
                    say(`Importing… ${n(kept)} positions from ${n(rows)} puzzles ` +
                        `(${mins.toFixed(1)} min)`);
                }, {sanToUci});
                // a file that parsed to nothing (the wrong CSV, an empty file) is a failure
                if (!res.kept) {
                    say(MephistoI18n.errText('MPH-P03'));
                    return;
                }
                // COUNT, not `kept`: two puzzles can share a position, the key. Only the database
                // this file went into, not the Lichess total beside a chess.com one.
                const stored = await PuzzleDB.count(res.site);
                const which = res.site === 'cc' ? 'Chess.com' : 'Lichess';
                say(`Done - ${n(stored)} ${which} puzzle positions loaded from ` +
                    `${n(res.rows)} puzzles. Puzzle Mode will play the known solution.`);
            } catch (e) {
                console.warn('Mephisto puzzle import:', e);
                say(MephistoI18n.errText('MPH-P02'));
            } finally {
                puzzleImport.running = false;
                busy(false);
            }
        });
    }
}

define({
    title: 'General Settings',
    page: new GeneralSettings()
});
