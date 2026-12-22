// Logic checks: the General Settings page's real onInit (SettingsPage's, which runs GeneralSettings.init),
// run against a fake page built from the real general.html with the real FormElement, config store and
// i18n. init is a long list of rows registered and bound; a row whose control is missing, a dropped or
// doubled binding, or a throw on the real markup leaves settings dead with every other check green
// (they slice the pieces out and run them alone).
// Run alone with: node test/logic/settings-wiring.test.js
const {fs, vm, ROOT} = require('./harness');
const {sink, fakePage, fakeWindow, listenerMap, moduleBody} = require('../fake-page');
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), got);
const read = (f) => fs.readFileSync(ROOT + '/' + f, 'utf8');
const html = read('src/options/pages/settings/general/general.html');
const strip = (src) => src.replace(/^import \{[^}]+\} from "[^"]+";$/gm, '').replace(/^export /gm, '');

const idle = new Proxy({}, {get: (t, k) => (k === 'then' ? undefined : async () => null)});
function boot(stored = {}) {
    const P = fakePage(html);
    const win = fakeWindow({mephistoApplyLanguage: async () => {}});
    const warned = [];
    const store = {...stored};
    const chrome = {storage: {local: {get: async (k, cb) => (cb?.({...store}), {...store}), set: async (o) => Object.assign(store, o), remove: async (k) => { delete store[k]; }},
        onChanged: {addListener() {}}}, runtime: {getURL: (p) => p, sendMessage: async () => ({}), onMessage: {addListener() {}}, getManifest: () => ({version: '3.1.346'})}};
    const c = vm.createContext({console: {log() {}, warn: (...a) => warned.push(a.join(' ')), error: (...a) => warned.push(a.join(' '))},
        Promise, Math, JSON, String, Number, Object, Array, Set, Map, Error, Symbol, Date, RegExp, isFinite, parseInt, parseFloat, URL, Intl,
        Blob: function () {}, Event: class { constructor(type) { this.type = type; } },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
        document: P.doc, window: win, navigator: {storage: {estimate: async () => ({usage: 2.5e6, quota: 1e9})}, hardwareConcurrency: 8, language: 'en', languages: ['en'], clipboard: sink, platform: 'MacIntel', userAgent: 'Chrome'},
        location: {protocol: 'chrome-extension:', hash: '', href: 'chrome-extension://x/src/options/options.html'}, localStorage: {getItem: () => null, setItem() {}, removeItem() {}}, chrome, fetch: async () => ({ok: false, json: async () => ({})}),
        M: {FormSelect: {init: () => []}, Range: {init: () => []}, Tooltip: {init: () => []}, ScrollSpy: {init: () => []}},
        Option: function (text, value = text, defSel = false, sel = false) { return Object.assign(P.doc.createElement('option'), {textContent: text, value, selected: sel}); },
        queueMicrotask: (f) => Promise.resolve().then(f),
        // the stores and the updater: every method answers nothing, as on a profile that never used them
        MephistoTbStore: idle, MephistoBooks: idle, MephistoUpdater: idle, PuzzleDB: idle,
        confirm: () => false, alert() {}, MutationObserver: function () { return {observe() {}, disconnect() {}, takeRecords() { return []; }}; },
        __define: d => { c.__page = d.page; }});
    c.self = c; c.globalThis = c;
    for (const f of ['src/scripts/config-store.js', 'src/i18n/i18n.js', 'src/scripts/bot-games.js'])
        vm.runInContext(read(f), c, {filename: f});
    const {body} = moduleBody(read('src/options/pages/settings/general/general.js'));
    vm.runInContext(`(() => { 'use strict';\nconst refreshLimitWarnings = () => {};\n${strip(read('src/options/util/FormElement.js'))}\n${strip(read('src/options/util/SettingsPage.js'))}\n${body}\n})();`,
        c, {filename: 'general.js'});
    return {P, win, c, warned, store};
}

(async () => {
    const B = boot();
    let threw = null;
    try { await B.c.__page.onInit(); } catch (e) { threw = e.stack || String(e); }
    ok('SETTINGS-WIRE: onInit runs to the end on the real general.html', threw === null, threw);
    same('SETTINGS-WIRE: every registered setting finds its control, and nothing warns', B.warned, []);
    await new Promise(r => setImmediate(r));   // the tablebase row's first sync and the other async reads
    const map = listenerMap(B.P);
    // every control of the page is wired, bar the tablebase download's two selects, which the Download button reads
    const READ_ONLY = ['tb_download_men', 'tb_download_kind'];
    const controls = B.P.all.filter(e => e.id && ['button', 'select', 'input', 'textarea'].includes(e.tag)).map(e => e.id);
    same('SETTINGS-WIRE: every button, select and box of the page has a listener, bar the ones only read', controls.filter(id => !map[id] && !READ_ONLY.includes(id)), []);
    same('SETTINGS-WIRE: ...and the read-only ones still exist and have none', READ_ONLY.filter(id => !controls.includes(id) || map[id]), []);
    const src = read('src/options/pages/settings/general/general.js');
    const names = [...src.matchAll(/registerFormElement\('(\w+)'/g)].map(m => m[1]);
    same('SETTINGS-WIRE: every registerFormElement in the source runs, once', B.c.__page.formElements.map(f => f.name).sort(), names.sort());
    // the listeners each control gets, pinned: a dropped binding or a doubled one changes this map
    same('SETTINGS-WIRE: the listeners per control', map, {
        // "Changed only" listens where every control's events pass
        form_container: 'input:1 change:1 click:1 keyup:1', settings_filter: 'input:1', settings_changed: 'click:1', engine_select: 'change:2', rodent_personality_select: 'change:1', elo_input: 'change:1 input:1', threads_range: 'input:3',
        multiple_lines_range: 'input:2', search_mode_select: 'change:2', compute_time_input: 'change:1 input:1', compute_depth_input: 'change:1 input:1',
        ponder_checkbox: 'change:1', memory_range: 'input:3', fourpc_mode_select: 'change:1', analysis_limit_mode_select: 'change:2', analysis_limit_range: 'input:3',
        ui_mode_select: 'change:1', panel_detail_view: 'change:1', threat_analysis_checkbox: 'change:2', threat_human_checkbox: 'change:3', threat_view: 'change:1',
        safety_net_checkbox: 'change:3', safety_net_mode_select: 'change:2', safety_net_view: 'change:1', threat_human_elo_input: 'change:1 input:1',
        hide_opponent_checkbox: 'change:1', opp_alert_checkbox: 'change:1', move_notation_select: 'change:1', live_stats_checkbox: 'change:1',
        live_classify_checkbox: 'change:3', class_on_board_checkbox: 'change:3', class_where_view: 'change:1', session_stats_checkbox: 'change:1',
        streamer_alert_checkbox: 'change:1', arrow_rank_checkbox: 'change:2', arrow_labels_checkbox: 'change:3', arrow_label_view: 'change:1',
        pv_walk_checkbox: 'change:2', pv_walk_limit_input: 'change:1 input:2', pv_walk_view: 'input:1 change:1', forced_lines_input: 'change:1 input:2',
        refute_checkbox: 'change:1', user_arrow_evals_checkbox: 'change:2', safety_net_drop_input: 'change:1 input:1', computer_evaluation_checkbox: 'change:2',
        material_balance_checkbox: 'change:2', square_heatmap_checkbox: 'change:2', move_reason_checkbox: 'change:2', live_classify_which: 'click:1',
        game_log_checkbox: 'change:1', arrow_eval_side_select: 'change:1', user_arrow_replies_input: 'change:1 input:2', autoplay_checkbox: 'change:2',
        help_mode_checkbox: 'change:2', manual_mode_checkbox: 'change:2', simon_says_mode_checkbox: 'change:2', moves_view: 'change:1', grind_mode_checkbox: 'change:2',
        grind_delay_input: 'change:1 input:1', grind_max_games_input: 'change:1 input:1', grind_max_day_input: 'change:1 input:1', grind_idle_min_input: 'change:1 input:1', accept_rematch_checkbox: 'change:1', premove_checkbox: 'change:1', bot_tricks_checkbox: 'change:2',
        bot_trick_game_select: 'change:1', auto_resign_checkbox: 'change:2', auto_resign_cp_input: 'change:1 input:2', auto_resign_view: 'input:1 change:1',
        auto_draw_checkbox: 'change:1', premove_plies_input: 'change:1 input:1', background_play_checkbox: 'change:1',
        python_autoplay_backend_checkbox: 'change:1', bot_trick_delay_input: 'change:1 input:1', bot_trick_pgn_input: 'input:1', explorer_checkbox: 'change:3',
        book_play_checkbox: 'change:3', opening_book_view: 'change:1', explorer_db_select: 'change:1', playstyle_select: 'change:1', tablebase_checkbox: 'change:1',
        second_opinion_checkbox: 'change:2', opp_prep_checkbox: 'change:1', player_book_checkbox: 'change:2', player_book_user_input: 'input:1',
        lichess_token_input: 'input:1', own_book_load: 'click:1', own_book_remove: 'click:1', own_book_file: 'change:1', tb_choose: 'click:1', tb_allow: 'click:1',
        tb_forget: 'click:1', tb_check: 'click:1', tb_download: 'click:1', tb_path_input: 'input:1', human_error_checkbox: 'change:1',
        player_book_wins_checkbox: 'change:1', puzzle_mode_checkbox: 'change:2', puzzle_auto_next_checkbox: 'change:1', puzzle_capture_checkbox: 'change:2',
        puzzle_capture_cdp_checkbox: 'change:2', puzzle_source_view: 'change:1', puzzle_db_btn: 'click:1', puzzle_db_clear_btn: 'click:1', puzzle_db_file: 'change:1',
        puzzle_db_clear_li_btn: 'click:1', puzzle_db_clear_cc_btn: 'click:1', humanize_checkbox: 'change:1', clock_mode_checkbox: 'change:2',
        mirror_mode_checkbox: 'change:3', clock_pacing_view: 'change:1', think_time_input: 'change:1 input:1', move_time_input: 'change:1 input:1',
        time_trouble_checkbox: 'change:2', time_trouble_at_input: 'change:1 input:2', time_trouble_view: 'input:1 change:1', human_times_checkbox: 'change:1',
        complexity_clock_checkbox: 'change:1', mirror_ratio_input: 'change:1 input:1', drag_moves_checkbox: 'change:1', direct_moves_checkbox: 'change:1',
        maia3_elo_input: 'change:1 input:1', humanize_match_checkbox: 'change:2', humanize_model_view: 'change:1', humanize_target_acc_input: 'change:1 input:2',
        humanize_top_mixnum: 'change:1', humanize_second_mixnum: 'change:1', humanize_cp_second_num: 'change:1', humanize_third_mixnum: 'change:1',
        humanize_cp_third_num: 'change:1', humanize_fourth_mixnum: 'change:1', humanize_cp_fourth_num: 'change:1', humanize_inaccuracy_mixnum: 'change:1',
        humanize_cp_inaccuracy_num: 'change:1', humanize_mistake_mixnum: 'change:1', humanize_cp_mistake_num: 'change:1', humanize_blunder_mixnum: 'change:1',
        humanize_cp_blunder_num: 'change:1', humanize_tc_scale_checkbox: 'change:1', humanize_think_tc_checkbox: 'change:1', humanize_guards_checkbox: 'change:1',
        humanize_maia_checkbox: 'change:1', hotkey_macro_add_btn: 'click:1', hotkey_reset_btn: 'click:1', copy_diag_btn: 'click:1', verbose_log_checkbox: 'change:1',
        auto_update_checkbox: 'change:1', update_check_btn: 'click:1', update_folder_btn: 'click:1', update_install_btn: 'click:1', update_rollback_btn: 'click:1',
        update_resume_btn: 'click:1', reset_btn: 'click:1', export_btn: 'click:1', import_btn: 'click:1', import_file: 'change:1'
    });
    // the controls with no id, counted by kind: the -/+ steppers (a stepper of an Off-able row has a second
    // handler from bindOffStepper) and the Advanced folds' buttons
    const anon = {};
    for (const e of B.P.all.filter(e => !e.id && Object.values(e.L).some(l => l.length))) {
        const k = e.tag + '.' + [...e.classes].join('.') + ' ' + Object.entries(e.L).filter(([, l]) => l.length).map(([t, l]) => t + ':' + l.length).join(' ');
        anon[k] = (anon[k] || 0) + 1;
    }
    same('SETTINGS-WIRE: the listeners of the controls with no id', Object.fromEntries(Object.entries(anon).sort()), {'button.set-adv-btn click:1': 9, 'button.set-step-btn click:1': 39, 'button.set-step-btn click:2': 3});
    same('SETTINGS-WIRE: the storage line says what this profile uses', B.P.byId.storage_row.textContent.startsWith('Storage: 2.5'), true);
    same('SETTINGS-WIRE: the page-level hooks: the hotkey recorder\'s keydown, once', [Object.keys(B.P.L).map(k => k + ':' + B.P.L[k].length), Object.keys(B.win.L)], [['keydown:1'], []]);

    // The rows the engine decides, through the real cascade: the stored engine is pulled into its select,
    // whose change runs initEngineRules (stockfish.online takes only a depth and has no Elo).
    const E = boot({engine: '"cloud-stockfish-online"', search_mode: '"time"'});
    await E.c.__page.onInit();
    await new Promise(r => setImmediate(r));
    const hid = (id) => E.P.byId[id].classes.has('hidden');
    same('SETTINGS-WIRE: a stored stockfish.online moves the budget to Depth, hides Elo and keeps Rodent and four-player hidden',
        [E.P.byId.search_mode_select.value, E.store.search_mode, hid('elo_section'), hid('rodent_personality_section'), hid('fourpc_mode_section')],
        ['depth', '"depth"', true, true, true]);
    const R = boot({engine: '"rodent-native"'});
    await R.c.__page.onInit();
    same('SETTINGS-WIRE: ...and a stored Rodent shows its personality row and the Elo', [R.P.byId.rodent_personality_section.classes.has('hidden'), R.P.byId.elo_section.classes.has('hidden')], [false, false]);
    // the Analysis Limit readout, written by initAnalysisLimit from the stored mode and position
    const A = boot({analysis_limit_mode: '"depth"', analysis_limit: '"20"'});
    await A.c.__page.onInit();
    const readout = (P, id) => P.byId[id].closest('.set-row').querySelector('.set-val');
    const limitOut = readout(A.P, 'analysis_limit_range');
    same('SETTINGS-WIRE: the stored analysis limit is pulled into the slider, its readout says it and is fitted to the widest label',
        [A.P.byId.analysis_limit_mode_select.value, A.P.byId.analysis_limit_range.value, limitOut.innerText, /^\d+px$/.test(limitOut.style.minWidth || '')], ['depth', '20', 'Depth 20', true]);
    // A revisit builds a fresh page while the module lives on: its readout is fitted again (a fit
    // remembered across visits left the new readout at the CSS width).
    const fresh = fakePage(html);
    A.P.all.splice(0, A.P.all.length, ...fresh.all); Object.keys(A.P.byId).forEach(k => delete A.P.byId[k]); Object.assign(A.P.byId, fresh.byId);
    await A.c.__page.onInit();
    same('SETTINGS-WIRE: a revisit fits the new page\'s readout too', /^\d+px$/.test(readout(A.P, 'analysis_limit_range').style.minWidth || ''), true);
    // Choose Folder on a full disk: the save rejects, and the click seemed to do nothing (audit 3.1.347 GAP-24)
    const F = boot();
    F.c.MephistoTbStore = {permission: async () => 'missing', getHandle: async () => null, saveHandle: async () => { throw new Error('QuotaExceededError'); }};
    F.win.showDirectoryPicker = async () => ({});
    let escaped = null; const note = (e) => { escaped = String(e); };
    process.on('unhandledRejection', note);
    await F.c.__page.onInit(); await new Promise(r => setImmediate(r));
    const line = F.P.byId.tb_path_status;
    for (const f of F.P.byId.tb_choose.L.click) f({});
    await new Promise(r => setTimeout(r, 5));
    process.off('unhandledRejection', note);
    same('SETTINGS-WIRE: a tablebase folder that cannot be saved is said in red', [escaped, /^MPH-T07: .*QuotaExceededError/.test(line.textContent), line.style.color], [null, true, 'var(--mp-bad)']);
    // the slider readouts bind_range_readouts keeps, and the Playstyle row an engine without scored lines hides
    const T = boot({threads: '"3"', memory: '"256"'});
    await T.c.__page.onInit();
    same('SETTINGS-WIRE: the Threads and Memory readouts show the stored values', [readout(T.P, 'threads_range').innerText, readout(T.P, 'memory_range').innerText], ['3', '256']);
    const playRow = (P) => P.byId.playstyle_select.closest('.set-row').classes.has('hidden');
    same('SETTINGS-WIRE: Playstyle shows for Stockfish and hides for stockfish.online', [playRow(B.P), playRow(E.P)], [false, true]);
})().catch(e => { fails++; console.log('FAIL SETTINGS-WIRE threw: ' + (e && e.stack || e)); });

// ---- IDEA-12: "Changed only" shows the rows that differ from their defaults, with a Reset each ----
(async () => {
    const page = async (stored) => {
        const B = boot(Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, typeof v === 'string' && k === 'ui_mode' ? v : JSON.stringify(v)])));
        await B.c.__page.onInit(); await new Promise(r => setImmediate(r));
        const pg = B.c.__page, $ = (id) => B.P.byId[id], root = B.P.doc.body;
        const kids = (e) => e.children.flatMap(c => (c.classes ? [c, ...kids(c)] : []));
        B.P.doc.querySelectorAll = (q) => kids(root).filter(B.P.match(q));   // rows a script built (hotkeys) included
        const ids = (r) => r.id || kids(r).map(x => x.id).find(Boolean) || kids(r).find(x => x.tag === 'span')?.textContent;
        const inView = (e) => { for (let n = e; n !== sink; n = n.parentElement) if (n.classes.has('filter-hidden') || n.classes.has('hidden') || n.style.display === 'none') return false; return true; };
        const shown = () => kids(root).filter(e => ['set-row', 'set-key', 'set-mix'].some(k => e.classes.has(k)) && inView(e)).map(ids);
        // an event as a person makes it: on the control first, then up the tree
        const fire = (el, type) => { let stop = false; for (let n = el; n !== sink && !stop; n = n.parentElement) for (const f of [...(n.L[type] || [])]) f.call(n, {type, target: el, stopPropagation() { stop = true; }, preventDefault() {}}); };
        const buttons = () => kids(root).filter(e => e.classes.has('set-reset'));
        const kept = (k) => (k in B.store ? JSON.parse(B.store[k]) : 'unset');
        return {B, pg, $, shown, fire, buttons, kept, label: () => $('settings_changed').textContent, press: () => fire($('settings_changed'), 'click'),
            resetIn: (id) => buttons().find(b => { for (let n = b; n !== sink; n = n.parentElement) if (ids(n) === id || kids(n).some(x => x.id === id) && (n.classes.has('set-row') || n.classes.has('set-mix'))) return true; return false; })};
    };
    const f = await page({});
    same('IDEA-12: a fresh profile has nothing changed', [f.pg.changedRows('.set-row, .set-key, .set-mix').size, f.label()], [0, 'Changed only (0)']);
    f.press();
    same('IDEA-12: ...the switch then leaves no row, and says why', [f.shown(), f.$('settings_filter_none').hidden, f.$('settings_filter_none').textContent], [[], false, 'Every setting shown on this page is at its default.']);
    f.press();
    ok('IDEA-12: ...and off again every row is back', f.shown().length > 60 && f.$('settings_filter_none').hidden === true, f.shown().length);

    // changed: a slider, one half of a combined select, a chip row, the Humanize mix, a hotkey, a macro and Panel Style; at its default though stored: Ponder
    const p = await page({multiple_lines: 3, ponder: false, threat_analysis: true, live_classify: true, live_classify_which: ['blunder'], humanize_match: false, humanize_target_acc: 0,
        humanize_top: 40, humanize_cp_second: 77, hotkeys: {autoplay: '7'}, hotkey_macros: [{key: '8', steps: ['autoplay']}], lichess_token: 'lip_x', grind_max_games: 9});
    const before = p.shown().length;
    ok('IDEA-12: the switch off, no Reset is drawn', p.buttons().length === 0 && before > 60, p.buttons().length);
    p.press();
    const rows = p.shown();
    same('IDEA-12: on, the changed rows and no others: a combined select, the chips, the Humanize table, one hotkey, a macro', [rows, p.label()],
        [['multiple_lines_range', 'threat_row', 'live_classify_row', 'live_classify_which_row', 'lichess_token_input', 'humanize_model_row', 'humanize-mix', 'Toggle Autoplay', 'Macro 1'], 'Changed only (9)']);
    same('IDEA-12: a changed setting whose row another setting hides (a Grind limit with Grind Mode off) is neither shown nor counted', [p.pg.changedRows('.set-row, .set-key, .set-mix').size, rows.includes('grind_max_games_row')], [10, false]);
    same('IDEA-12: a Reset on each, but not on what the user supplied (the token) nor on a key', [p.buttons().length, !!p.resetIn('lichess_token_input'), !!p.resetIn('threat_row')], [7, false, true]);
    p.$('settings_filter').value = 'threat'; p.fire(p.$('settings_filter'), 'input');
    ok('IDEA-12: the search box narrows the changed rows', p.shown().includes('threat_row') && !p.shown().includes('multiple_lines_range') && !p.shown().includes('Macro 1'), p.shown());
    p.$('settings_filter').value = ''; p.fire(p.$('settings_filter'), 'input');

    const lines = p.resetIn('multiple_lines_range'), mix = p.resetIn('humanize-mix');
    p.fire(lines, 'click');
    same('IDEA-12: Reset stores the default, takes its button away and leaves the row in view', [p.kept('multiple_lines'), p.buttons().includes(lines), p.shown().includes('multiple_lines_range'), p.label()], [1, false, true, 'Changed only (8)']);
    ok('IDEA-12: ...and the other buttons are the same elements, so the keyboard focus on one stays', p.buttons().includes(mix));
    p.fire(p.resetIn('threat_row'), 'click');
    same('IDEA-12: Reset on a combined select puts back what it stands for', [p.kept('threat_analysis'), p.$('threat_view').value], [false, 'off']);
    p.fire(mix, 'click');
    same('IDEA-12: Reset on the Humanize table puts back every changed share and threshold', [p.kept('humanize_top'), p.kept('humanize_cp_second'), +p.$('humanize_top_mixnum').value], [50, 40, 50]);
    p.fire(p.resetIn('live_classify_which_row'), 'click');
    ok('IDEA-12: Reset on the verdict chips shows them all again', p.kept('live_classify_which').length === 12, p.kept('live_classify_which'));
    p.$('ponder_checkbox').checked = true; p.fire(p.$('ponder_checkbox'), 'change');
    ok('IDEA-12: a setting changed while the switch is on joins the list', p.shown().length === 10 && !!p.resetIn('ponder_checkbox'), p.shown());
    // painting the chips again takes nothing with it, and focus goes on to a Reset that can be seen
    p.fire(p.$('live_classify_which').children[0], 'click'); const chips = p.resetIn('live_classify_which_row');
    p.fire(p.$('live_classify_which').children[1], 'click');
    ok('IDEA-12: the chips keep their Reset when one is clicked again', !!chips && p.resetIn('live_classify_which_row') === chips);
    p.fire(p.resetIn('ponder_checkbox'), 'click'); p.fire(p.resetIn('humanize_model_row'), 'click'); p.fire(chips, 'click');
    p.$('ponder_checkbox').checked = true; p.fire(p.$('ponder_checkbox'), 'change');
    p.press(); p.press();
    same('IDEA-12: switched off and on, only what is still changed is left', p.shown().sort(), ['Macro 1', 'Toggle Autoplay', 'lichess_token_input', 'live_classify_row', 'ponder_checkbox'].sort());

    const off = await page({auto_resign: false, auto_resign_cp: 500, time_trouble: false, time_trouble_at: 40, safety_net: false, safety_net_mode: 'live', pv_walk: false, pv_walk_limit: 9,
        engine: 'cloud-stockfish-online', search_mode: 'depth'});
    same('IDEA-12: a number kept behind Off, or the Depth an engine forces, is no change', [...off.pg.changedRows('.set-row, .set-key, .set-mix').keys()].map(r => r.id || r.querySelector('select')?.id), ['engine_select']);
    const h = await page({threat_analysis: true, grind_max_games: 3}); h.press();
    const went = []; for (const b of [...h.buttons(), h.$('settings_changed')]) b.focus = () => went.push(b.id || 'a Reset');
    h.fire(h.resetIn('threat_row'), 'click');
    same('IDEA-12: after a Reset the focus skips the Reset of a row that is hidden', [went, h.kept('grind_max_games')], [['settings_changed'], 3]);
    const u = await page({ui_mode: 'popup'}); u.press();
    ok('IDEA-12: Panel Style (a raw key) is listed too', u.shown().includes('ui_mode_select'), u.shown());
    u.fire(u.resetIn('ui_mode_select'), 'click');
    ok('IDEA-12: ...and its Reset stores the floating panel', u.B.store.ui_mode === 'floating', u.B.store.ui_mode);
    const ap = read('src/options/pages/settings/appearance/appearance.html');
    ok('IDEA-12: Appearance has the switch too, and keeps the language off the Reset buttons', /id="settings_changed"/.test(ap) && /get supplied\(\) \{ return \['language'\]; \}/.test(read('src/options/pages/settings/appearance/appearance.js')));
})().catch(e => { fails++; console.log('FAIL IDEA-12 threw: ' + e.stack); });
