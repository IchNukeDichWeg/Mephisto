import {SettingsPage} from "../../../util/SettingsPage.js";
import {refreshLimitWarnings} from "../../../util/limits.js";
import {$, statusLine} from "../../../util/page.js";
import {initHotkeys} from "./hotkey-editor.js";
import {initUpdater} from "./updater-ui.js";
import {initPuzzleDb, puzzleImport} from "./puzzle-db-ui.js";
import {initTablebaseFolder, tbDownload} from "./tb-download.js";
import {openSection} from "../../../util/contents.js";

const {t, count: groupDigits} = MephistoI18n;

// What a move losing `lossCp` from an equal position is worth, with lila's WinPercent.scala (PR #11148)
// and AccuracyPercent.scala: 110cp = 10% win-drop, 230cp = 20%, 377cp = 30%, where the defaults sit.
function moveQuality(lossCp) {
    const winPct = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    const drop = 50 - winPct(-lossCp); // our win% after a move that loses this much, from equal
    return {acc: self.MephistoClassify.moveAccuracy(50, 50 - drop), drop};
}

// the Accuracy column's "88% acc · 12% drop": a translated template, so word order, the % position (tr "%88")
// and the abbreviations follow the language
function qualityText(acc, drop) {
    return t('set.hz_readout', '{acc}% acc · {drop}% drop', {acc: Math.round(acc), drop: Math.round(drop)});
}

// the seven mix categories and the threshold that defines each (the top move gives up nothing), then
// each one's default share and threshold
const HUMANIZE_BANDS = [
    ['humanize_top', null, 50],
    ['humanize_second', 'humanize_cp_second', 40, 40],
    ['humanize_third', 'humanize_cp_third', 4, 75],
    ['humanize_fourth', 'humanize_cp_fourth', 0, 110],
    ['humanize_inaccuracy', 'humanize_cp_inaccuracy', 0, 230],
    ['humanize_mistake', 'humanize_cp_mistake', 5, 377],
    ['humanize_blunder', 'humanize_cp_blunder', 1, 600],
];

// run `fn` now and whenever one of `elems` changes
function follow(elems, fn) { for (const e of elems) e.registerChangeListener(fn); fn(); }
const hideRow = (id, hide) => $(id)?.classList.toggle('hidden', hide);
const showRow = (id, on) => { if ($(id)) $(id).style.display = on ? '' : 'none'; };

// The word "Off" for a number that rests on 0. It stands before the stepper: behind it, the [+] moved away under
// the pointer when the word came and went.
function offWord(input) {
    const word = Object.assign(document.createElement('span'), {className: 'set-unit'});
    input.closest('.set-ctl').prepend(word);
    return (off) => { word.textContent = off ? t('ui.off', 'Off') : ''; };
}

// The Bot Tricks game list (bot-games.js). The pasted-PGN entry is always offered: the panel checks it.
function fill_bot_games() {
    const sel = document.getElementById('bot_trick_game_select');
    if (!sel || sel.options.length) return;
    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; sel.appendChild(o); };
    add('auto', t('panel.bot.auto', 'Auto (fits your colour)'));
    for (const g of (self.MephistoBotGames || [])) {
        const res = g.winner === 'white' ? '1-0' : g.winner === 'black' ? '0-1' : '\u00bd-\u00bd';
        const name = self.MephistoBotGameLabel ? self.MephistoBotGameLabel(g, t) : g.name;
        add(g.id, t('panel.bot.opt', '{name} - {n} moves ({res})', {name, n: Math.ceil(g.moves.length / 2), res}));
    }
    add('pgn', t('panel.bot.pgn_name', 'Your pasted game'));
}

// Panel Detail presets over computer_evaluation, material_balance, square_heatmap, move_reason
const PANEL_DETAIL = {
    minimal: [true, false, false, false],
    standard: [true, true, false, false],
    full: [true, true, true, true],
};
const panel_detail_of = (vals) => Object.keys(PANEL_DETAIL).find(k => PANEL_DETAIL[k].every((v, i) => v === vals[i])) || 'custom';

// the variant has no row here (the panel sets it): read for Playstyle, reset when Fairy-only
const stored_variant = () => { try { return JSON.parse(MephistoConfig.get('variant')) || 'chess'; } catch (e) { return 'chess'; } };

// ---- the Analysis Limit slider: one slider in plies, seconds or nodes; its end is No Limit ----
const {NO_LIMIT, analysisLimit} = MephistoConfig;
const analysis_limit_label = (mode, pos) => MephistoI18n.searchLimit(mode, analysisLimit(mode, pos));
// The readout's slot is as wide as the widest label of every mode in the active language, so the
// slider's edge stays still while dragged and across modes. The CSS 92px fits "1.0B nodes" but not
// ru "Без ограничения" or pt "Profundidade 60" (~117px): the track jumped at those stops.
let analysis_limit_fitted = null;   // the language the readout was fitted in; initAnalysisLimit clears it per visit
const fit_analysis_limit = (out) => {
    if (analysis_limit_fitted === MephistoI18n.lang) return;
    // a laid-out copy, so the font and its fallbacks (Cyrillic, CJK, Devanagari) are the readout's own.
    // In <body> because the row may sit in a collapsed Advanced block, where nothing has a width.
    const probe = out.cloneNode(false);
    // One label per line: the box is as wide as the longest, and the page is laid out once, not 183 times.
    probe.style.cssText = 'position: absolute; visibility: hidden; min-width: 0; white-space: pre';
    probe.textContent = ['depth', 'time', 'nodes'].flatMap(mode =>
        Array.from({length: NO_LIMIT}, (_, i) => analysis_limit_label(mode, i + 1))).join('\n');
    document.body.appendChild(probe);
    const w = probe.getBoundingClientRect().width;
    probe.remove();
    if (w > 0) { out.style.minWidth = `${Math.ceil(w)}px`; analysis_limit_fitted = MephistoI18n.lang; }   // else the CSS floor stays
};

// The profile's storage line. usageDetails is Chrome-only: without it the IndexedDB parenthesis is dropped
function show_storage_use() {
    const storEl = document.getElementById('storage_row');
    if (storEl && navigator.storage?.estimate) {
        navigator.storage.estimate().then(est => {
            // the shared byte format (decimal SI, the language's mark and unit words), spaces non-breaking:
            // ja wrapped "619 | KB" across lines
            const fmt = (b) => MephistoI18n.bytes(b).replace(/ /g, '\u00a0');
            const idb = est.usageDetails?.indexedDB;
            storEl.textContent = t('set.storage',
                'Storage: {used} used{idb} of {quota} available to this browser profile.', {
                    used: fmt(est.usage || 0),
                    idb: idb > 1e6 ? ` (${t('set.storage_idb', '{size} of it in IndexedDB: puzzles, opening book, Game Review engines', {size: fmt(idb)})})` : '',
                    quota: fmt(est.quota || 0),
                });
        }).catch(() => {});
    }
}

// a range row shows its value beside the slider
function bind_range_readouts(ranges) {
    for (const range of ranges) {
        range.registerChangeListener(() => {
            const out = range.elem.closest?.('.set-row')?.querySelector('.set-val');
            if (out) out.innerText = range.getValue();
        });
    }
}

class GeneralSettings extends SettingsPage {
    init() {
        fill_bot_games();
        const engine_select = this.registerFormElement('engine', 'Engine:', 'select');
        this.registerFormElement('fourpc_mode', 'Four-player Mode:', 'select');
        this.bindZeroOff(this.registerFormElement('elo', 'Elo:', 'input'));
        this.registerFormElement('rodent_personality', 'Rodent Personality:', 'select');
        this.registerFormElement('move_notation', 'Move Notation:', 'select');
        const arrow_labels = this.registerFormElement('arrow_labels', 'Evals on Arrows:', 'checkbox');
        this.registerFormElement('arrow_eval_side', 'Arrow Evals From:', 'select');
        const user_arrow_evals = this.registerFormElement('user_arrow_evals', 'Evals on Your Arrows:', 'checkbox');
        this.bindZeroOff(this.registerFormElement('user_arrow_replies', 'Replies on Your Arrows:', 'input'));
        follow([arrow_labels, user_arrow_evals], () => {
            hideRow('arrow_eval_side_row', !arrow_labels.getValue() && !user_arrow_evals.getValue());
            hideRow('user_arrow_replies_row', !user_arrow_evals.getValue());
        });
        this.bindPairSelect('arrow_label_view', this.registerFormElement('arrow_rank', 'Number Arrows:', 'checkbox'), arrow_labels,
            {none: [false, false], rank: [true, false], eval: [false, true], both: [true, true]});
        this.bindZeroOff(this.registerFormElement('forced_lines', 'Forced Lines Ahead:', 'input'));
        this.bindOffStepper(this.registerFormElement('pv_walk', 'PV Arrows:', 'checkbox'),
                            this.registerFormElement('pv_walk_limit', 'PV Arrows Length:', 'input'), 'pv_walk_view');
        this.registerFormElement('premove_plies', 'Premove Plies:', 'input');
        this.registerFormElement('live_stats', 'Live Stats:', 'checkbox');
        const live_classify = this.registerFormElement('live_classify', 'Move Classification:', 'checkbox');
        const material_balance = this.registerFormElement('material_balance', 'Material Balance:', 'checkbox');
        const square_heatmap = this.registerFormElement('square_heatmap', 'Square Control Heatmap:', 'checkbox');
        this.bindPairSelect('class_where_view', live_classify,
            this.registerFormElement('class_on_board', 'Classification On The Board:', 'checkbox'),
            {off: [false, false], panel: [true, false], board: [false, true], both: [true, true]});
        this.registerFormElement('streamer_alert', 'Opponent Streaming Notice:', 'checkbox');
        const search_mode_select = this.registerFormElement('search_mode', 'Search Budget:', 'select');
        // the engine chose Depth there, not the user
        search_mode_select.inert = () => MephistoConfig.DEPTH_ONLY_ENGINES.includes(document.getElementById('engine_select')?.value);
        const [analysis_limit_mode_select, analysis_limit_range] = this.initAnalysisLimit();
        this.registerFormElement('compute_time', 'Search Time (ms):', 'input');
        this.registerFormElement('compute_depth', 'Search Depth:', 'input');
        // only the stepper the budget names is shown; the other keeps its value
        const sync_budget_rows = () => {
            const depth = search_mode_select.getValue() === 'depth';
            showRow('compute_time_step', !depth);
            showRow('compute_depth_step', depth);
        };
        follow([search_mode_select], sync_budget_rows);
        const multipv_range = this.registerFormElement('multiple_lines', 'Multiple Lines:', 'range');
        const threads_range = this.registerFormElement('threads', 'Threads:', 'range');
        const memory_range = this.registerFormElement('memory', 'Memory:', 'range', MephistoConfig.engineDefaults(engine_select.default).memory);
        const limitsWarn = () => refreshLimitWarnings(document.getElementById('set_limits_warn'),
            threads_range.getValue(), memory_range.getValue());
        threads_range.registerChangeListener(limitsWarn);
        memory_range.registerChangeListener(limitsWarn);
        show_storage_use();
        const computer_evaluation = this.registerFormElement('computer_evaluation', 'Show Computer Evaluation:', 'checkbox');
        const threat_analysis = this.registerFormElement('threat_analysis', 'Show Threat Analysis', 'checkbox');
        // Playing with a Net: Off / Quiet / Live over the switch and its mode (kept while off)
        const safety_net = this.registerFormElement('safety_net', 'Playing with a Net:', 'checkbox');
        const safety_net_mode = this.registerFormElement('safety_net_mode', 'Net Mode:', 'select');
        safety_net_mode.inert = () => !safety_net.getValue();
        this.registerFormElement('safety_net_drop', 'Net Tolerance (win% drop):', 'input');
        this.bindViewSelect('safety_net_view', [safety_net, safety_net_mode],
            () => (!safety_net.getValue() ? 'off' : safety_net_mode.getValue() === 'live' ? 'live' : 'quiet'),
            (v) => {
                if (v !== 'off' && safety_net_mode.getValue() !== v) safety_net_mode.setValue(v);
                if (safety_net.getValue() !== (v !== 'off')) safety_net.setValue(v !== 'off');
            },
            (v) => document.getElementById('safety_net_drop_row')?.classList.toggle('hidden', v === 'off'));

        // `bot_trick_pgn` is a <textarea>: FormElement's 'input' type only needs .value and 'input'
        const bot_tricks = this.registerFormElement('bot_tricks', 'Bot Tricks (Play Computer):', 'checkbox');
        this.registerFormElement('bot_trick_game', 'Bot Game:', 'select');
        this.registerFormElement('bot_trick_delay', 'Bot Move Delay (ms):', 'input');
        this.registerFormElement('bot_trick_pgn', 'Your Own Game (PGN):', 'input');
        follow([bot_tricks], () => ['bot_trick_game_row', 'bot_trick_delay_row', 'bot_trick_pgn_row']
            .forEach(id => showRow(id, bot_tricks.getValue())));

        const threat_human = this.registerFormElement('threat_human', 'Human Reply (Maia):', 'checkbox');
        this.registerFormElement('threat_human_elo', 'Human Reply Rating:', 'input');
        // the rating shows while Human Reply, Playing with a Net or Second Opinion (hooked in below) asks Maia
        let second_opinion = null;
        const sync_human_reply_row = () => showRow('threat_human_elo_row',
            threat_human.getValue() || safety_net.getValue() || second_opinion?.getValue());
        follow([threat_human, safety_net], sync_human_reply_row);
        // the human reply only runs with the threat search, so a reply without it reads Off
        this.bindPairSelect('threat_view', threat_analysis, threat_human,
            {off: [false, false], arrow: [true, false], human: [true, true]});
        const simon_says_mode = this.registerFormElement('simon_says_mode', '"Hand and Brain" Mode:', 'checkbox');
        const autoplay = this.registerFormElement('autoplay', 'Autoplay:', 'checkbox');
        // Two switches, not one select: merged as "After the Game" on 24.11.2026, Grind Mode read as removed.
        // Both act only while Autoplay plays (grindTick/rematchTick) but show without it, to be found.
        const grind_mode = this.registerFormElement('grind_mode', 'Grind Mode:', 'checkbox');
        this.registerFormElement('grind_delay', 'Grind Delay (s):', 'input');
        this.bindZeroOff(this.registerFormElement('grind_max_games', 'Stop After (games):', 'input'));
        this.bindZeroOff(this.registerFormElement('grind_max_day', 'Games a Day:', 'input'));
        this.bindZeroOff(this.registerFormElement('grind_idle_min', 'Stop When Away (min):', 'input'));
        this.registerFormElement('accept_rematch', 'Accept Rematch:', 'checkbox');
        follow([grind_mode], () => ['grind_delay_row', 'grind_max_games_row', 'grind_max_day_row', 'grind_idle_min_row'].forEach(id => hideRow(id, !grind_mode.getValue())));
        this.registerFormElement('premove', 'Premove:', 'checkbox');
        this.registerFormElement('ponder', 'Pondering:', 'checkbox');
        this.registerFormElement('tablebase', 'Endgame Tablebase:', 'checkbox');
        this.registerFormElement('mirror_ratio', 'Mirror Ratio (%):', 'input');
        this.registerFormElement('refute', 'Refute Your Mistakes:', 'checkbox');
        second_opinion = this.registerFormElement('second_opinion', 'Second Opinion:', 'checkbox');
        follow([second_opinion], sync_human_reply_row);
        this.registerFormElement('human_error', 'Suggest a Human Error:', 'checkbox');
        this.registerFormElement('opp_prep', 'Opponent Prep:', 'checkbox');
        const player_book = this.registerFormElement('player_book', 'Player Book:', 'checkbox');
        this.registerFormElement('player_book_user', 'Player Book Account:', 'input');
        this.registerFormElement('player_book_wins', 'Winning Games Only:', 'checkbox');
        follow([player_book], () => ['player_book_user_row', 'player_book_wins_row'].forEach(id => hideRow(id, !player_book.getValue())));
        this.registerFormElement('game_log', 'Evals In Copied PGN:', 'checkbox');
        this.registerFormElement('session_stats', 'Session Stats:', 'checkbox');
        this.bindOffStepper(this.registerFormElement('auto_resign', 'Auto Resign:', 'checkbox'),
                            this.registerFormElement('auto_resign_cp', 'Resign Below (cp):', 'input'), 'auto_resign_view');
        this.registerFormElement('auto_draw', 'Auto Draw Offer:', 'checkbox');
        this.registerFormElement('human_times', 'Human Move Times:', 'checkbox');
        this.registerFormElement('complexity_clock', 'Complexity Clock:', 'checkbox');
        this.bindOffStepper(this.registerFormElement('time_trouble', 'Time Trouble Mode:', 'checkbox'),
                            this.registerFormElement('time_trouble_at', 'Time Trouble Below (s):', 'input'), 'time_trouble_view');
        this.registerFormElement('tb_path', 'Local Tablebase Folder:', 'input', '');
        const move_reason = this.registerFormElement('move_reason', 'Explain Moves:', 'checkbox');
        const detail = [computer_evaluation, material_balance, square_heatmap, move_reason];
        this.bindViewSelect('panel_detail_view', detail,
            () => panel_detail_of(detail.map(e => e.getValue())),
            (v) => { if (PANEL_DETAIL[v]) detail.forEach((e, i) => { if (e.getValue() !== PANEL_DETAIL[v][i]) e.setValue(PANEL_DETAIL[v][i]); }); });
        this.registerFormElement('hide_opponent', 'Hide Opponent Name:', 'checkbox');
        const explorer = this.registerFormElement('explorer', 'Opening Explorer:', 'checkbox');
        const book_play = this.registerFormElement('book_play', 'Play Book Moves:', 'checkbox');
        this.registerFormElement('explorer_db', 'Opening Database:', 'select');
        this.bindPairSelect('opening_book_view', explorer, book_play,
            {off: [false, false], show: [true, false], both: [true, true], play: [false, true]});
        follow([explorer, book_play], () => hideRow('explorer_db_row', !explorer.getValue() && !book_play.getValue()));
        this.registerFormElement('playstyle', 'Playstyle:', 'select');
        this.registerFormElement('lichess_token', 'Lichess API token:', 'input', '');
        this.registerFormElement('background_play', 'Background Play:', 'checkbox');
        const help_mode = this.registerFormElement('help_mode', 'Help Mode:', 'checkbox');
        this.registerFormElement('humanize', 'Humanize:', 'checkbox');
        const humanize_target = this.registerFormElement('humanize_target_acc', 'Target Accuracy:', 'input', 0);
        // THE one rating (Maia, Humanize, the clock tables); the panel's "Play like" slider is the same key
        this.registerFormElement('maia3_elo', 'Play Like Rating:', 'input');
        // on by default: the guards can only take a planned mistake away
        this.registerFormElement('humanize_guards', 'Humanize Guards:', 'checkbox', true);
        this.registerFormElement('humanize_tc_scale', 'Scale Errors to the Clock:', 'checkbox', false);
        this.registerFormElement('humanize_maia', 'Human-Like Mistakes:', 'checkbox', true);
        const humanize_match = this.registerFormElement('humanize_match', 'Err Like Your Rating:', 'checkbox', true);
        this.bindHumanizeModel(humanize_match, humanize_target);
        this.registerFormElement('humanize_think_tc', 'Think Like Your Time Control:', 'checkbox', false);
        const clock_mode = this.registerFormElement('clock_mode', 'Clock Mode:', 'checkbox');
        const mirror_mode = this.registerFormElement('mirror_mode', 'Mirror Time:', 'checkbox');
        follow([mirror_mode], () => hideRow('mirror_ratio_row', !mirror_mode.getValue()));
        // Mirror wins when both are on (clock_aware()), so the two switches hold three states
        this.bindViewSelect('clock_pacing_view', [clock_mode, mirror_mode],
            () => (mirror_mode.getValue() ? 'mirror' : clock_mode.getValue() ? 'budget' : 'off'),
            (v) => { clock_mode.setValue(v === 'budget'); mirror_mode.setValue(v === 'mirror'); });
        const manual_mode = this.registerFormElement('manual_mode', 'Manual Mode:', 'checkbox');
        // Picking turns exactly one on; a stored mix shows the one that wins in the panel (Hand & Brain,
        // Help, Manual, then Autoplay).
        this.bindViewSelect('moves_view', [autoplay, help_mode, manual_mode, simon_says_mode],
            () => (simon_says_mode.getValue() ? 'hand_brain' : help_mode.getValue() ? 'help'
                : manual_mode.getValue() ? 'manual' : autoplay.getValue() ? 'autoplay' : 'off'),
            (v) => {
                autoplay.setValue(v === 'autoplay'); help_mode.setValue(v === 'help');
                manual_mode.setValue(v === 'manual'); simon_says_mode.setValue(v === 'hand_brain');
            });
        this.registerFormElement('opp_alert', 'Opponent Mistake Alert:', 'checkbox');
        this.registerFormElement('verbose_log', 'Verbose Logging:', 'checkbox');
        this.initClassifyChips();
        this.initOwnBook();
        initTablebaseFolder();
        this.initHumanizeTable();
        this.initUiMode();
        initHotkeys(this);
        initPuzzleDb();
        initUpdater();
        this.initCopyDiagnostics();
        const puzzle_mode = this.registerFormElement('puzzle_mode', 'Puzzle Mode:', 'checkbox');
        // the debugger is inert without the page read (puzzleNetWanted), so debugger-only reads Off
        const puzzle_capture = this.registerFormElement('puzzle_capture', 'Read Solutions From The Page:', 'checkbox');
        const puzzle_capture_cdp = this.registerFormElement('puzzle_capture_cdp', 'Use The Debugger To Catch Solutions:', 'checkbox');
        this.bindPairSelect('puzzle_source_view', puzzle_capture, puzzle_capture_cdp,
            {off: [false, false], page: [true, false], cdp: [true, true]});
        this.registerFormElement('puzzle_auto_next', 'Auto-Next Puzzle:', 'checkbox');
        follow([puzzle_mode], () => hideRow('puzzle_auto_next_row', !puzzle_mode.getValue()));
        this.registerFormElement('python_autoplay_backend', 'Python Autoplay Backend:', 'checkbox');
        this.registerFormElement('think_time', 'Simulated Think Time (ms):', 'input');
        this.registerFormElement('move_time', 'Simulated Move Time (ms):', 'input');
        this.registerFormElement('drag_moves', 'Drag Pieces:', 'checkbox');
        this.registerFormElement('direct_moves', 'Direct Moves:', 'checkbox');
        bind_range_readouts([multipv_range, threads_range, memory_range]);
        this.followEngineDefaults(engine_select, analysis_limit_mode_select, [memory_range, analysis_limit_range]);
        this.initEngineRules(engine_select, search_mode_select, sync_budget_rows);
        this.initNeeds();
    }

    // A setting that is on but waits for another one says so on its row, with the way there: only its help did.
    initNeeds() {
        const setting = Object.fromEntries(this.formElements.map(f => [f.name, f]));
        const on = (name) => () => !!setting[name].getValue();
        // the control to go to, its name, whether it is as needed
        const autoplay = ['moves_view', () => t('panel.autoplay', 'Autoplay'), () => on('autoplay')() && !['help_mode', 'manual_mode', 'simon_says_mode'].some(k => on(k)())];
        const humanize = ['humanize_checkbox', () => t('panel.humanize', 'Humanize'), on('humanize')];
        const pacing = ['clock_pacing_view', () => t('set.clock_pacing', 'Clock Pacing'), () => on('clock_mode')() || on('mirror_mode')()];
        const human_error = ['human_error_checkbox', () => t('set.human_error', 'Suggest a Human Error'), on('human_error')];
        const lines = [
            ...['premove', 'grind_mode', 'accept_rematch', 'auto_resign', 'auto_draw', 'book_play', 'puzzle_auto_next'].map(k => [setting[k], on(k), autoplay]),
            [$('humanize_model_view'), () => true, humanize],
            ...['humanize_guards', 'humanize_tc_scale'].map(k => [setting[k], on(k), humanize]),
            [setting.humanize_maia, on('humanize_maia'), humanize, human_error],
            [setting.humanize_think_tc, on('humanize_think_tc'), humanize, pacing],
        ].map(([of, isOn, ...needs]) => {
            const line = Object.assign(document.createElement('p'), {className: 'set-note set-needs'});
            const link = Object.assign(document.createElement('button'), {type: 'button', className: 'set-link'});
            const [first] = needs;
            link.addEventListener('click', () => {
                const goal = $(first[0]);
                this.showEveryRow();   // the search may have folded that row
                openSection(goal.closest('[data-tab]').dataset.tab);
                goal.focus();
            });
            line.appendChild(link);
            (of.elem || of).closest('.set-row').appendChild(line);
            return [() => {
                line.hidden = !isOn() || needs.some(n => n[2]());
                link.textContent = t('set.needs', 'Needs {name}', {name: needs.map(n => n[1]()).join(' / ')});
            }, of];
        });
        follow([...['autoplay', 'help_mode', 'manual_mode', 'simon_says_mode', 'humanize', 'clock_mode', 'mirror_mode', 'human_error'].map(k => setting[k]),
            ...lines.map(([, of]) => of).filter(of => of.name)], () => lines.forEach(([show]) => show()));
    }

    // the Analysis Limit rows: the mode, the slider and its readout
    initAnalysisLimit() {
        analysis_limit_fitted = null;   // a visit builds a new readout, which the fit has not seen
        const analysis_limit_mode_select = this.registerFormElement('analysis_limit_mode', 'Analysis Limit:', 'select');
        const analysis_limit_range = this.registerFormElement('analysis_limit', 'Limit Amount:', 'range', MephistoConfig.engineDefaults('stockfish-19-nnue').analysis_limit);
        const sync_analysis_limit = () => {
            const out = document.getElementById('analysis_limit_range')?.closest('.set-row')?.querySelector('.set-val');
            if (!out) return;
            fit_analysis_limit(out);
            out.innerText = analysis_limit_label(analysis_limit_mode_select.getValue(), analysis_limit_range.getValue());
        };
        follow([analysis_limit_mode_select, analysis_limit_range], sync_analysis_limit);
        return [analysis_limit_mode_select, analysis_limit_range];
    }

    // Error Model in humanize_pick's order: a target over 0, then the rating, else the custom mix.
    // Target starts at 90: targets of 85 to 95 landed within about a point in the simulation.
    bindHumanizeModel(humanize_match, humanize_target) {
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
    }

    // Settings whose default is the engine's: while nothing is stored, the row shows what this engine gets.
    followEngineDefaults(engine_select, limit_mode_select, elements) {
        for (const f of elements) f.followsEngine = true;
        for (const s of [engine_select, limit_mode_select]) s.registerChangeListener(() => {
            const d = MephistoConfig.engineDefaults(engine_select.getValue(), limit_mode_select.getValue());
            for (const f of elements) f.default = d[f.name];
            if (!this.populating) this.pullConfigValues(elements);   // else the read under way comes to them next
        });
    }

    // What the engine choice decides on this page: the budget kind stockfish.online forces, the Elo,
    // Rodent and four-player rows, a Fairy-only variant reset, and the Playstyle row.
    initEngineRules(engine_select, search_mode_select, sync_budget_rows) {
        const sync_playstyle_row = () => {
            const applies = MephistoConfig.playstyleApplies(engine_select.getValue(), stored_variant());
            // `hidden`, NOT `filter-hidden`, which the search box re-toggles per keystroke
            document.getElementById('playstyle_select')?.closest('.set-row')
                ?.classList.toggle('hidden', !applies);
        };
        const on_variant = (ch, area) => { if (area === 'local' && ch.variant) sync_playstyle_row(); };
        chrome.storage.onChanged.addListener(on_variant);
        this.visit.addEventListener('abort', () => chrome.storage.onChanged.removeListener(on_variant));
        sync_playstyle_row();
        engine_select.registerChangeListener(() => {
            // stockfish.online takes only a depth: the budget (and its select) moves to Depth and back
            const budget = MephistoConfig.applyEngineBudgetRule(engine_select.getValue());
            if (search_mode_select.getValue() !== budget) {
                search_mode_select.setValue(budget);
                sync_budget_rows();
            }
            const {ENGINES} = MephistoConfig, eng = engine_select.getValue();
            hideRow('elo_section', MephistoConfig.NO_ELO_ENGINES.includes(eng));
            hideRow('rodent_personality_section', eng !== 'rodent-native');
            hideRow('fourpc_mode_section', eng !== 'tetrarch-native');
            // never while populating
            const had = stored_variant(), variant = MephistoConfig.variantFor(eng, had);
            if (!this.populating && variant !== had) MephistoConfig.set('variant', JSON.stringify(variant));
            // as the panel's Engine menu: the engine that a variant's own one replaces is given back when you leave it
            if (!this.populating && eng !== this.engineWas) {
                const own = (id) => ENGINES[id]?.fairy || ENGINES[id]?.only;   // a variant's own
                if (variant === 'trapdoor' && !own(this.engineWas)) MephistoConfig.set('variant_prev_engine', JSON.stringify(this.engineWas || ''));
                else if (!own(eng)) MephistoConfig.set('variant_prev_engine', JSON.stringify(''));
            }
            this.engineWas = eng;
            // LAST: the block above can reset the variant, which the Playstyle row depends on
            sync_playstyle_row();
        })
    }

    // The panel's own Polyglot book. Always SAY what is loaded: a silent row reads as a failed load.
    initOwnBook() {
        const say = statusLine('own_book_status');
        const sync = async () => {
            let info = null;
            try { info = await self.MephistoBooks.info(); } catch (e) { /* no store yet */ }
            $('own_book_remove')?.classList.toggle('hidden', !info);
            // names the control on THIS page (Opening Book, under its two play modes): "Book Moves" is a
            // hidden checkbox here. The count follows the panel's language, not the browser's locale.
            say(info
                ? t('set.own_book_loaded', '{name}: {count} book moves ({size}). Opening Book plays from this book under "Show + play" and "Play silently".',
                    {name: info.name, count: groupDigits(info.entries), size: MephistoI18n.bytes(info.bytes).replace(/ /g, '\u00a0')})
                : t('set.own_book_none', 'No book loaded: Opening Book plays from the online database.'));
        };
        $('own_book_load')?.addEventListener('click', () => $('own_book_file')?.click());
        $('own_book_file')?.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            try {
                say(t('set.own_book_reading', 'Reading {name}…', {name: file.name}));
                const buffer = await file.arrayBuffer();
                await self.MephistoBooks.save(file.name, buffer);
                try { chrome.runtime.sendMessage({bookChanged: true}); } catch (e2) { /* SW asleep: it re-reads on wake */ }
                await sync();
            } catch (err) {
                console.warn('Mephisto book import:', err);
                say(err && err.code ? MephistoI18n.errMsg(err) : t('set.own_book_refused', 'Refused: {why}', {why: err.message || err}), true);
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

    // which verdicts get drawn: a stored JSON list (all by default), shown while classification is on
    initClassifyChips() {
        const host = $('live_classify_which');
        const row = $('live_classify_which_row');
        const toggle = $('live_classify_checkbox');
        const onBoard = $('class_on_board_checkbox');
        if (!host || !row) return;
        const {CLASS_ORDER: ORDER, CLASS_COLOR: COLOR, CLASS_LABEL: LABEL} = MephistoClassify;
        // the one class nobody knows yet says what it means
        const TIP = {tricky: t('rv.tip.class_tricky', 'Tricky: a Good move or an Inaccuracy that sets the opponent a hard problem, a sacrifice or a threat (a fork, a mate threat) most players at that rating would not play.')};
        let shown = ORDER.slice();
        try {
            const raw = JSON.parse(MephistoConfig.get('live_classify_which'));
            if (Array.isArray(raw)) shown = raw;
        } catch (e) { /* all verdicts */ }
        // the chip names the verdict, not its stored key ("inaccuracy" in every language); aria-pressed
        // carries on/off for a screen reader, which the border and dot brightness do not
        const paint = () => {
            host.innerHTML = ORDER.map(k =>
                `<button type="button" class="set-chip${shown.includes(k) ? ' on' : ''}" data-k="${k}" aria-pressed="${shown.includes(k)}"${TIP[k] ? ` title="${TIP[k].replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)}"` : ''}>`
                + `<i style="background:${COLOR[k]}"></i>${t(`rv.class.${k}`, LABEL[k])}</button>`).join('');
        };
        host.addEventListener('click', (e) => {
            const btn = e.target.closest('.set-chip');
            if (!btn) return;
            const k = btn.dataset.k;
            shown = shown.includes(k) ? shown.filter(x => x !== k) : [...shown, k];
            MephistoConfig.set('live_classify_which', JSON.stringify(shown));
            // paint() replaces the focused chip: without this a Space toggle drops focus to <body>
            const had = host.contains(document.activeElement);
            paint();
            if (had) host.querySelector(`[data-k="${k}"]`)?.focus();
        });
        this.handDrawn.push(() => shown.length === ORDER.length ? [] : [{el: host, reset: () => {
            shown = ORDER.slice();
            MephistoConfig.set('live_classify_which', JSON.stringify(shown));
            paint();
        }}]);
        const syncRow = () => { row.style.display = (toggle?.checked || onBoard?.checked) ? '' : 'none'; };
        toggle?.addEventListener('change', syncRow);
        onBoard?.addEventListener('change', syncRow);
        paint();
        syncRow();
    }

    // ONE SELECT OVER TWO SWITCHES; `values` maps each option to the [a, b] pair it stands for. A pair
    // with no option of its own shows the first option with the same `a` (an inert `b` reads Off).
    bindPairSelect(viewId, a, b, values) {
        const keys = Object.keys(values);
        b.inert = () => !keys.some(k => values[k][0] === a.getValue() && values[k][1] === b.getValue());
        this.bindViewSelect(viewId, [a, b],
            () => keys.find(k => values[k][0] === a.getValue() && values[k][1] === b.getValue())
                ?? keys.find(k => values[k][0] === a.getValue()),
            (v) => {
                const pair = values[v];
                if (!pair) return;
                if (a.getValue() !== pair[0]) a.setValue(pair[0]);
                if (b.getValue() !== pair[1]) b.setValue(pair[1]);
            });
    }

    // ONE SELECT OVER STORED KEYS, view only: the keys stay in the row as hidden inputs, so nothing
    // migrates. `read()` names the option the keys stand for (undefined keeps the shown one),
    // `write(v)` stores option v through the keys' FormElements, `onShow(v)` shows its rows.
    bindViewSelect(viewId, elems, read, write, onShow) {
        const sel = document.getElementById(viewId);
        if (!sel || elems.some(e => !e || e.missing)) return;
        const show = () => {
            // an emptied number field mid-edit reads as its default (Error Model target 0): wait for the commit
            if (elems.some(e => e.elem?.type === 'number' && e.elem.value === '' && document.activeElement === e.elem)) return;
            const want = read() ?? sel.value;
            if (sel.value !== want) sel.value = want;
            onShow?.(want);
        };
        sel.addEventListener('change', () => { write(sel.value); show(); });
        for (const e of elems) e.registerChangeListener(show);
        show();
    }

    // "0 = OFF" STEPPERS: a switch whose only setting is a number shows as ONE stepper. The switch stays
    // the source of truth and the number keeps the last on value, both hidden. A typed value applies
    // once in range and is clamped on leaving (typing 15 does not snap to 5); "+" from Off restores it.
    bindOffStepper(toggle, number, viewId) {
        const view = document.getElementById(viewId);
        if (!view || toggle.missing || number.missing) return;
        number.inert = () => !toggle.getValue();
        const sayOff = offWord(view);
        const lo = Number(number.elem.min) || 1;
        const hi = number.elem.max !== '' ? Number(number.elem.max) : Infinity;
        const show = () => {
            const on = toggle.getValue();
            if (document.activeElement !== view) view.value = on ? number.getValue() : 0;
            sayOff(!on);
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
        // runs before SettingsPage.wireSteppers' own click handler, which then adds one step to this
        view.parentElement?.querySelector('.set-step-btn[data-step="1"]')?.addEventListener('click', () => {
            if (!toggle.getValue()) view.value = Number(number.getValue()) - (Number(view.step) || 1);
        });
        follow([toggle, number], show);
    }

    // A plain stepper whose 0 means off (Forced Lines Ahead, Replies on Your Arrows) says "Off" beside
    // it at 0, like the bindOffStepper rows next to it, instead of a bare 0.
    bindZeroOff(number) {
        if (number.missing) return;
        const sayOff = offWord(number.elem);
        follow([number], () => sayOff(Number(number.getValue()) === 0));
    }

    pullConfigValues() {
        this.refreshHotkeys?.();   // first: super counts the changed rows, the editor's too
        super.pullConfigValues();
    }

    // the token and the folder are not defaults: Import keeps both too
    get supplied() { return ['lichess_token', 'tb_path']; }

    // Restore Defaults also clears what the page draws by hand, then reloads to redraw it all
    onResetConfigValues() {
        this.clearConfigValues();
        for (const k of ['live_classify_which', 'hotkeys', 'hotkey_macros', 'hotkey_custom',
            'variant', 'variant_prev_engine',            // picked in the panel; the default engine plays few variants
            MephistoConfig.BUDGET_MEMO_KEY]) MephistoConfig.remove(k);   // the memo, or the old Budget comes back
        this.leaving = true;    // the Restore Defaults question already named a running job
        chrome.storage.local.remove('ui_mode', () => location.reload());
    }

    // A reload kills a running import or download, and importCsv commits in batches: the rows written
    // so far stayed and the status line then read as a complete database.
    longJobWarning() {
        return [puzzleImport.running && t('set.busy_puzzle_import',
                    'A puzzle import is still running. It stops if you go on, and only the positions read so far are kept.'),
                tbDownload.run?.started && !tbDownload.run.stop && t('set.busy_tb_download',
                    'A tablebase download is still running. It stops if you go on, and the file in progress is lost.')]
            .filter(Boolean).join(' ');
    }

    // Panel Style: a raw key, not JSON: the service worker reads it to flip chrome.action.setPopup
    initUiMode() {
        const sel = document.getElementById('ui_mode_select');
        if (!sel) return; // stale cached page html
        chrome.storage.local.get('ui_mode', ({ui_mode}) => {
            sel.value = ui_mode || 'floating';
            this.refreshChanged?.();
        });
        sel.addEventListener('change', () => chrome.storage.local.set({ui_mode: sel.value}));
        this.handDrawn.push(() => sel.value === 'floating' ? [] : [{el: sel, reset: () => {
            sel.value = 'floating';
            sel.dispatchEvent(new Event('change'));
        }}]);
    }

    // The Humanize table: a share per quality of move, and how much a move of that quality may lose. No
    // rescaling: the Total shows what is off ("90 (-10)"); the panel divides by the sum when it picks.
    initHumanizeTable() {
        const bands = HUMANIZE_BANDS.map(([mix, cp, share, loss]) => ({readout: $(`${cp || mix}_readout`),
            share: this.registerFormElement(mix, mix, 'input', share), loss: cp ? this.registerFormElement(cp, cp, 'input', loss) : null}));
        const fields = bands.flatMap(b => b.loss ? [b.share, b.loss] : [b.share]);
        for (const f of fields) f.whenEmpty = 0;   // a share taken out is no share, not the default one
        follow(fields, () => {
            let sum = 0, acc = 0, drop = 0;
            for (const {readout, share, loss} of bands) {
                const n = +share.getValue(), q = moveQuality(loss ? +loss.getValue() : 0);
                readout.textContent = qualityText(q.acc, q.drop);
                sum += n; acc += n * q.acc; drop += n * q.drop;
            }
            const total = $('humanize_mix_total'), off = sum - 100;
            total.textContent = off ? `${sum} (${off > 0 ? '+' : ''}${off})` : '100 ✓';
            total.classList.toggle('ok', !off);
            total.classList.toggle('off', !!off);
            // the whole mix, by the sum it really has: that is what the panel plays
            $('humanize_mix_summary').textContent = sum ? qualityText(acc / sum, drop / sum) : ' - ';
        });
    }

    initCopyDiagnostics() {
        const btn = document.getElementById('copy_diag_btn');
        const status = document.getElementById('copy_diag_status');
        if (!btn || !status) return; // stale cached page html
        btn.addEventListener('click', () => {
            status.textContent = t('set.diag_collecting', 'Collecting…');
            chrome.runtime.sendMessage({diagnostics: {site: 'settings page'}}, async (res) => {
                if (chrome.runtime.lastError || !res || res.error) {
                    // the reason stays the technical text: it is what a bug report needs
                    status.textContent = t('set.diag_failed', 'Could not collect diagnostics: {why}',
                        {why: chrome.runtime.lastError?.message || res?.error || 'no answer'});
                    return;
                }
                try {
                    await navigator.clipboard.writeText(res.report);
                    status.textContent = t('set.diag_copied', 'Copied - {n} lines. Paste it into your report.',
                        {n: groupDigits(res.report.split('\n').length)});
                } catch (e) {
                    status.textContent = t('set.diag_clipboard', 'Collected, but the clipboard refused: {why}', {why: e.message || e});
                }
            });
        });
    }

}

const generalPage = new GeneralSettings();
// Closing or reloading the tab mid-job asks too; Restore Defaults and Import asked already (`leaving`).
globalThis.addEventListener?.('beforeunload', (e) => {
    if (generalPage.leaving || !generalPage.longJobWarning()) return;
    e.preventDefault();
    e.returnValue = '';     // older Chrome shows the prompt only with returnValue set
});

export default {
    title: 'General Settings',
    page: generalPage
};
