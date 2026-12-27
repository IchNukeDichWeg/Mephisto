// Logic checks: the General Settings page's real onInit (SettingsPage's, which runs GeneralSettings.init),
// run against a fake page built from the real general.html with the real FormElement, config store and
// i18n. init is a long list of rows registered and bound; a row whose control is missing, a dropped or
// doubled binding, or a throw on the real markup leaves settings dead with every other check green
// (they slice the pieces out and run them alone).
// Run alone with: node test/logic/settings-wiring.test.js
const {fs, vm, ROOT, ok, eq, fakeChrome, generalSource} = require('./harness');
const {sink, fakePage, fakeWindow, listenerMap, change, wronglyStored, moduleBody} = require('../fake-page');
const read = (f) => fs.readFileSync(ROOT + '/' + f, 'utf8');
const html = read('src/options/pages/settings/general/general.html');
const strip = (src) => src.replace(/^import \{[^}]+\} from "[^"]+";$/gm, '').replace(/^export /gm, '');

const idle = new Proxy({}, {get: (t, k) => (k === 'then' ? undefined : async () => null)});
function boot(stored = {}, page = 'general') {
    const at = `src/options/pages/settings/${page}/`;
    const P = fakePage(page === 'general' ? html : read(at + page + '.html'));
    const win = fakeWindow({mephistoApplyLanguage: async () => {}});
    const warned = [];
    const store = {...stored};
    const chrome = fakeChrome({storage: store, onMessage: () => ({})});
    const c = vm.createContext({console: {log() {}, warn: (...a) => warned.push(a.join(' ')), error: (...a) => warned.push(a.join(' '))},
        Promise, Math, JSON, String, Number, Object, Array, Set, Map, Error, Symbol, Date, RegExp, isFinite, parseInt, parseFloat, URL, Intl,
        Blob: function () {}, Event: class { constructor(type) { this.type = type; } },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
        document: P.doc, window: win, navigator: {storage: {estimate: async () => ({usage: 2.5e6, quota: 1e9})}, hardwareConcurrency: 8, deviceMemory: 1, language: 'en', languages: ['en'], clipboard: sink, platform: 'MacIntel', userAgent: 'Chrome'},
        location: {protocol: 'chrome-extension:', hash: '', href: 'chrome-extension://x/src/options/options.html'}, localStorage: {getItem: () => null, setItem() {}, removeItem() {}}, chrome, fetch: async () => ({ok: false, json: async () => ({})}),
        Option: function (text, value = text, defSel = false, sel = false) { return Object.assign(P.doc.createElement('option'), {textContent: text, value, selected: sel}); },
        queueMicrotask: (f) => Promise.resolve().then(f),
        // the stores and the updater: every method answers nothing, as on a profile that never used them
        MephistoTbStore: idle, MephistoBooks: idle, MephistoUpdater: idle, PuzzleDB: idle,
        confirm: () => false, alert() {}, MutationObserver: function () { return {observe() {}, disconnect() {}, takeRecords() { return []; }}; },
        __define: d => { c.__page = d.page; }});
    c.self = c; c.globalThis = c;
    for (const f of ['src/scripts/config-store.js', 'src/scripts/classify-core.js', 'src/i18n/i18n.js', 'src/scripts/bot-games.js'])
        vm.runInContext(read(f), c, {filename: f});
    const {body} = moduleBody(page === 'general' ? generalSource().replace('const {t} = MephistoI18n;', '') : strip(read(at + 'color-rows.js')) + '\n' + strip(read(at + 'board-preview.js')) + '\n' + read(at + page + '.js'));
    vm.runInContext(`(() => { 'use strict';\n${strip(read('src/options/util/rows.js'))}\nglobalThis.buildRows = buildRows; buildRows(document);\n})();`, c, {filename: 'rows.js'});
    vm.runInContext(`(() => { 'use strict';\n${strip(read('src/options/util/limits.js'))}\n${strip(read('src/options/util/contents.js'))}\n${strip(read('src/options/util/FormElement.js'))}\n${strip(read('src/options/util/settings-filter.js'))}\n${strip(read('src/options/util/SettingsPage.js'))}\n${body}\n})();`,
        c, {filename: 'general.js'});
    return {P, win, c, chrome, warned, store};
}

(async () => {
    const B = boot();
    let threw = null;
    const visit = new AbortController();
    try { await B.c.__page.onInit(visit.signal); } catch (e) { threw = e.stack || String(e); }
    ok('SETTINGS-WIRE: onInit runs to the end on the real general.html', threw === null, threw);
    eq('SETTINGS-WIRE: every registered setting finds its control, and nothing warns', B.warned, []);
    await new Promise(r => setImmediate(r));   // the tablebase row's first sync and the other async reads
    const src = generalSource();
    const names = [...src.matchAll(/registerFormElement\('(\w+)'/g)].map(m => m[1]);
    eq('SETTINGS-WIRE: every registerFormElement in the source runs, once', B.c.__page.formElements.map(f => f.name).filter(n => !B.P.byId[n + '_input']?.closest('.set-mix')).sort(), names.sort());
    // A setting is changed as a person does it, and must be stored once, as it reads. How its row does that is its own affair.
    const S = boot(); await S.c.__page.onInit(); await new Promise(r => setImmediate(r));
    const settings = Object.fromEntries(S.c.__page.formElements.map(f => [f.name, f.elem]));
    eq('SETTINGS-WIRE: every setting a person changes is stored, once and as it reads', wronglyStored(settings, S.c.MephistoConfig), []);
    // the Humanize table: typed as a person does, read as the panel plays it
    {
        const {P, c, store} = boot({humanize_second: '30', humanize_third: 'junk', humanize_cp_blunder: '9999'}); await c.__page.onInit();
        const text = (id) => P.byId[id].textContent, total = () => [text('humanize_mix_total'), P.byId.humanize_mix_total.classes.has('ok')];
        const type = (id, v) => { const e = P.byId[id]; e.value = v; e.fire('input'); e.fire('change'); return e.value; };
        eq('HUMANIZE TABLE: stored shares fill it, junk is the default, and opening writes nothing', [P.byId.humanize_second_input.value, P.byId.humanize_third_input.value, P.byId.humanize_cp_blunder_input.value].map(Number).concat(total(), store.humanize_third),
            [30, 4, 9999, '90 (-10)', false, 'junk']);
        eq('HUMANIZE TABLE: each row says what its loss is worth, the top move too', ['humanize_top', 'humanize_cp_inaccuracy', 'humanize_cp_mistake'].map(k => text(k + '_readout').replace(/^\d+% acc . /, '')), ['0% drop', '20% drop', '30% drop']);
        eq('HUMANIZE TABLE: an edit is rounded and held to 0 to 100, a loss to 0 to 800, and 100 in all is right',
            [type('humanize_second_input', '40.4'), total(), store.humanize_second, type('humanize_top_input', '250'), type('humanize_cp_third_input', '-20'), type('humanize_cp_third_input', '900'), total()],
            ['40', ['100 \u2713', true], '40', '100', '0', '800', ['150 (+50)', false]]);
        eq('HUMANIZE TABLE: a share taken out is 0, not the default again', [type('humanize_top_input', ''), store.humanize_top], ['0', '0']);
        for (const k of ['second', 'third', 'mistake', 'blunder']) type(`humanize_${k}_input`, '0');
        const none = text('humanize_mix_summary');
        type('humanize_top_input', '40'); type('humanize_mistake_input', '40');
        eq('HUMANIZE TABLE: the last row weighs by the sum there is (half top, half 377 cp: 15% drop); with no share it is empty', [none, / 15% drop$/.test(text('humanize_mix_summary'))], [' - ', true]);
    }
    // + on a number resting on Off: back to the remembered number, not to one step above 0
    for (const [toggle, number, view] of [['time_trouble', 'time_trouble_at', 'time_trouble_view'], ['auto_resign', 'auto_resign_cp', 'auto_resign_view'], ['pv_walk', 'pv_walk_limit', 'pv_walk_view']]) {
        const {P, c} = boot(), stored = (k) => JSON.parse(c.MephistoConfig.get(k));
        await c.__page.onInit();
        const f = Object.fromEntries(c.__page.formElements.map(e => [e.name, e])), box = P.byId[view];
        f[number].setValue(String(+box.max - 3 * (+box.step || 1))); f[toggle].setValue(false);
        const off = box.value;
        box.closest('.set-ctl').querySelector('.set-step-btn[data-step="1"]').click();
        eq(`SETTINGS-WIRE: ${view}: + on Off switches it on with the number it had`, [+off, stored(toggle), +box.value, +stored(number)], [0, true, ...Array(2).fill(+box.max - 3 * (+box.step || 1))]);
    }
    // What else on the page each setting moves when it is changed: +row shown, -row hidden, or an element's new value or text
    // where a row stands on the page is not looked at here
    const anyOrder = (o) => Object.fromEntries(Object.entries(o).sort().map(([k, v]) => [k, v.split(/, (?=[+-]|\w+(?: set-\w+)?: )/).sort().join(', ')]));
    const moves = async (stored, only) => {
        const {P, c} = boot(stored), moved = {}, elems = {};
        await c.__page.onInit(); await new Promise(r => setImmediate(r));
        for (const {name, elem} of c.__page.formElements) if (!elem.closest('.set-mix')) elems[name] = elem;   // the table: above
        const own = new Set(Object.values(elems));
        const look = () => new Map(P.all.filter(e => !own.has(e) && e.id !== 'settings_changed').map(e => {
            const id = e.id || ['set-val', 'set-unit'].filter(k => e.classes.has(k)).map(k => e.closest('.set-ctl').querySelector('input').id + ' ' + k)[0];
            return [id, {off: e.classes.has('hidden') || e.style.display === 'none', says: ['select', 'input'].includes(e.tag) ? e.value : e.innerText || e.own}];
        }).filter(([id]) => id));
        for (const name of only || Object.keys(elems)) {
            const el = elems[name], {value, checked} = el, was = look();
            change(el);
            const now = [...look()].flatMap(([id, {off, says}]) => (off !== was.get(id).off ? [(off ? '-' : '+') + id] : says !== was.get(id).says ? [`${id}: ${says}`] : []));
            if (now.length) moved[name] = now.join(', ');
            Object.assign(el, {value, checked}); el.fire('input'); el.fire('change');
        }
        return moved;
    };
    eq('SETTINGS-WIRE: a changed setting shows its rows and moves its combined select and readout', anyOrder(await moves({})), anyOrder({
        engine: 'memory_range set-val: 512, analysis_limit_range set-val: No Limit', arrow_labels: 'arrow_label_view: both, +arrow_eval_side_row', user_arrow_evals: '+arrow_eval_side_row, +user_arrow_replies_row',
        user_arrow_replies: 'user_arrow_replies_input set-unit: ', elo: 'elo_input set-unit: ', grind_max_games: 'grind_max_games_input set-unit: ', grind_max_day: 'grind_max_day_input set-unit: ', grind_idle_min: 'grind_idle_min_input set-unit: ', arrow_rank: 'arrow_label_view: none', forced_lines: 'forced_lines_input set-unit: ',
        pv_walk: 'pv_walk_view: 5, pv_walk_checkbox set-unit: ', live_classify: 'class_where_view: panel, +live_classify_which_row',
        material_balance: 'panel_detail_view: standard', square_heatmap: 'panel_detail_view: custom', class_on_board: 'class_where_view: board, +live_classify_which_row',
        search_mode: '-compute_time_step, +compute_depth_step', analysis_limit_mode: 'analysis_limit_range set-val: No Limit', analysis_limit: 'analysis_limit_range set-val: 31s', multiple_lines: 'multiple_lines_range set-val: 2',
        threads: 'threads_range set-val: 5',
        memory: 'memory_range set-val: 288',
        computer_evaluation: 'panel_detail_view: custom', threat_analysis: 'threat_view: arrow',
        safety_net: 'safety_net_view: quiet, +threat_human_elo_row, +safety_net_drop_row', bot_tricks: '+bot_trick_game_row, +bot_trick_delay_row, +bot_trick_pgn_row',
        threat_human: '+threat_human_elo_row', simon_says_mode: 'moves_view: hand_brain', autoplay: 'moves_view: autoplay',
        grind_mode: '+grind_delay_row, +grind_max_games_row, +grind_max_day_row, +grind_idle_min_row', second_opinion: '+threat_human_elo_row',
        player_book: '+player_book_user_row, +player_book_wins_row', auto_resign: 'auto_resign_view: 900, auto_resign_checkbox set-unit: ',
        time_trouble: 'time_trouble_view: 30, time_trouble_checkbox set-unit: ', move_reason: 'panel_detail_view: custom',
        explorer: 'opening_book_view: show, +explorer_db_row', book_play: 'opening_book_view: play, +explorer_db_row', help_mode: 'moves_view: help',
        humanize_target_acc: 'humanize_model_view: target, +humanize_target_row', humanize_match: 'humanize_model_view: custom, +humanize_custom_block',
        clock_mode: 'clock_pacing_view: budget', mirror_mode: 'clock_pacing_view: mirror, +mirror_ratio_row', manual_mode: 'moves_view: manual',
        puzzle_mode: '+puzzle_auto_next_row', puzzle_capture: 'puzzle_source_view: page'}));
    eq('SETTINGS-WIRE: ...and so do those that count only beside another setting, and the limits a small machine has', anyOrder(await moves({safety_net: 'true', threat_analysis: 'true', puzzle_capture: 'true',
        pv_walk: 'true', auto_resign: 'true', time_trouble: 'true', analysis_limit: '"20"', threads: '"8"', memory: '"512"'},
        ['safety_net_mode', 'threat_human', 'puzzle_capture_cdp', 'pv_walk_limit', 'auto_resign_cp', 'time_trouble_at', 'analysis_limit_mode', 'threads', 'memory'])), anyOrder({
        safety_net_mode: 'safety_net_view: live', threat_human: 'threat_view: human', puzzle_capture_cdp: 'puzzle_source_view: cdp', pv_walk_limit: 'pv_walk_view: 6',
        auto_resign_cp: 'auto_resign_view: 1000', time_trouble_at: 'time_trouble_view: 35', analysis_limit_mode: 'analysis_limit_range set-val: Depth 20',
        threads: 'threads_range set-val: 9, set_limits_warn: This machine has 8 cores - 9 threads will fight each other and search slower, not faster.',
        memory: 'set_limits_warn: This machine reports 1 GB of memory - a 544 MB hash will push it into swapping., memory_range set-val: 544'}));
    // The controls that store nothing under their own name: their listeners are counted, so a dropped binding or a doubled one
    // shows. The tablebase download's two selects have none: the Download button reads them.
    const map = listenerMap(B.P), registered = new Set(Object.values(settings).map(e => e.id)), READ_ONLY = ['tb_download_men', 'tb_download_kind'];
    const controls = B.P.all.filter(e => e.id && ['button', 'select', 'input', 'textarea'].includes(e.tag)).map(e => e.id);
    eq('SETTINGS-WIRE: every other button, select and box of the page has a listener, bar the ones only read', controls.filter(id => !registered.has(id) && !map[id] && !READ_ONLY.includes(id)), []);
    eq('SETTINGS-WIRE: ...and the read-only ones still exist and have none', READ_ONLY.filter(id => !controls.includes(id) || map[id]), []);
    eq('SETTINGS-WIRE: ...as many as it needs', anyOrder(Object.fromEntries(Object.entries(map).filter(([id]) => !registered.has(id) && !id.startsWith('set_help_')))), anyOrder({
        // "Changed only" listens where every control's events pass
        form_container: 'input:1 change:1 click:1 keyup:1', settings_filter: 'input:1', settings_changed: 'click:1', ui_mode_select: 'change:1',
        panel_detail_view: 'change:1', threat_view: 'change:1', safety_net_view: 'change:1', class_where_view: 'change:1', arrow_label_view: 'change:1',
        pv_walk_view: 'input:1 change:1', live_classify_which: 'click:1', moves_view: 'change:1', auto_resign_view: 'input:1 change:1', opening_book_view: 'change:1',
        own_book_load: 'click:1', own_book_remove: 'click:1', own_book_file: 'change:1', tb_choose: 'click:1', tb_allow: 'click:1', tb_forget: 'click:1',
        tb_check: 'click:1', tb_download: 'click:1', puzzle_source_view: 'change:1', puzzle_db_btn: 'click:1', puzzle_db_clear_btn: 'click:1', puzzle_db_file: 'change:1',
        puzzle_db_clear_li_btn: 'click:1', puzzle_db_clear_cc_btn: 'click:1', clock_pacing_view: 'change:1', time_trouble_view: 'input:1 change:1',
        humanize_model_view: 'change:1', hotkey_macro_add_btn: 'click:1', hotkey_reset_btn: 'click:1', copy_diag_btn: 'click:1',
        auto_update_checkbox: 'change:1', update_check_btn: 'click:1', update_folder_btn: 'click:1', update_install_btn: 'click:1', update_rollback_btn: 'click:1',
        update_resume_btn: 'click:1', reset_btn: 'click:1', export_btn: 'click:1', import_btn: 'click:1', import_file: 'change:1'}));
    // the controls with no id, counted by kind: the -/+ steppers (a stepper of an Off-able row has a second
    // handler from bindOffStepper) and the Advanced folds' buttons
    const anon = {};
    for (const e of B.P.all.filter(e => !e.id && Object.values(e.L).some(l => l.length))) {
        const k = e.tag + '.' + [...e.classes].join('.') + ' ' + Object.entries(e.L).filter(([, l]) => l.length).map(([t, l]) => t + ':' + l.length).join(' ');
        anon[k] = (anon[k] || 0) + 1;
    }
    eq('SETTINGS-WIRE: the listeners of the controls with no id', Object.fromEntries(Object.entries(anon).sort()), {'button. click:1': 29, 'button.set-adv-btn click:1': 4, 'button.set-link click:1': 12, 'button.set-step-btn click:1': 39, 'button.set-step-btn click:2': 3, 'select.set-custom-pick change:1': 2});
    eq('SETTINGS-WIRE: the storage line says what this profile uses', B.P.byId.storage_row.textContent.startsWith('Storage: 2.5'), true);
    eq('SETTINGS-WIRE: the page-level hooks: the hotkey recorder\'s keydown, once', [Object.keys(B.P.L).map(k => k + ':' + B.P.L[k].length), Object.keys(B.win.L)], [['keydown:1'], []]);
    const heard = () => [B.P.L.keydown.length, B.chrome.storage.onChanged.count()], before = heard();
    visit.abort();
    eq('SETTINGS-WIRE: ...leaving the page takes them and its storage listener away (the store keeps its own)', [before, heard()], [[1, 2], [0, 1]]);

    // The rows the engine decides, through the real cascade: the stored engine is pulled into its select,
    // whose change runs initEngineRules (stockfish.online takes only a depth and has no Elo).
    const E = boot({engine: '"cloud-stockfish-online"', search_mode: '"time"'});
    await E.c.__page.onInit();
    await new Promise(r => setImmediate(r));
    const hid = (id) => E.P.byId[id].classes.has('hidden');
    eq('SETTINGS-WIRE: a stored stockfish.online moves the budget to Depth, hides Elo and keeps Rodent and four-player hidden',
        [E.P.byId.search_mode_select.value, E.store.search_mode, hid('elo_section'), hid('rodent_personality_section'), hid('fourpc_mode_section')],
        ['depth', '"depth"', true, true, true]);
    const R = boot({engine: '"rodent-native"'});
    await R.c.__page.onInit();
    eq('SETTINGS-WIRE: ...and a stored Rodent shows its personality row and the Elo', [R.P.byId.rodent_personality_section.classes.has('hidden'), R.P.byId.elo_section.classes.has('hidden')], [false, false]);
    // the Analysis Limit readout, written by initAnalysisLimit from the stored mode and position
    const A = boot({analysis_limit_mode: '"depth"', analysis_limit: '"20"'});
    await A.c.__page.onInit();
    const readout = (P, id) => P.byId[id].closest('.set-row').querySelector('.set-val');
    const limitOut = readout(A.P, 'analysis_limit_range');
    eq('SETTINGS-WIRE: the stored analysis limit is pulled into the slider, its readout says it and is fitted to the widest label',
        [A.P.byId.analysis_limit_mode_select.value, A.P.byId.analysis_limit_range.value, limitOut.innerText, /^\d+px$/.test(limitOut.style.minWidth || '')], ['depth', '20', 'Depth 20', true]);
    // A revisit builds a fresh page while the module lives on: its readout is fitted again (a fit
    // remembered across visits left the new readout at the CSS width).
    const fresh = fakePage(html);
    A.P.all.splice(0, A.P.all.length, ...fresh.all); Object.keys(A.P.byId).forEach(k => delete A.P.byId[k]); Object.assign(A.P.byId, fresh.byId);
    await A.c.__page.onInit();
    eq('SETTINGS-WIRE: a revisit fits the new page\'s readout too', /^\d+px$/.test(readout(A.P, 'analysis_limit_range').style.minWidth || ''), true);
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
    eq('SETTINGS-WIRE: a tablebase folder that cannot be saved is said in red', [escaped, /^MPH-T07: .*QuotaExceededError/.test(line.textContent), line.style.color], [null, true, 'var(--mp-bad)']);
    // the slider readouts bind_range_readouts keeps, and the Playstyle row an engine without scored lines hides
    const T = boot({threads: '"3"', memory: '"256"'});
    await T.c.__page.onInit();
    eq('SETTINGS-WIRE: the Threads and Memory readouts show the stored values', [readout(T.P, 'threads_range').innerText, readout(T.P, 'memory_range').innerText], ['3', '256']);
    // Memory with nothing stored is what the engine gets: 256 MB in the browser, 512 for a host or a server
    const mem = async (stored, engine) => {
        const B = boot(stored); await B.c.__page.onInit();
        if (engine) { const e = B.P.byId.engine_select; e.value = engine; e.fire('change'); }
        return [B.P.byId.memory_range.value, readout(B.P, 'memory_range').innerText, B.store.memory ?? 'unset'].join();
    };
    eq('SETTINGS-WIRE: an unset Memory shows what the engine gets and is not stored by a look or a change of engine; a stored one stays',
        [await mem({}), await mem({engine: '"remote"'}), await mem({}, 'remote'), await mem({engine: '"remote"'}, 'stockfish-19-nnue'), await mem({memory: '"512"'}), await mem({memory: '"96"'}, 'remote')],
        ['256,256,unset', '512,512,unset', '512,512,unset', '256,256,unset', '512,512,"512"', '96,96,"96"']);
    const RD = boot({memory: '"1024"', engine: '"remote"'}); await RD.c.__page.onInit();
    const row = [...RD.c.__page.changedRows('.set-row')].find(([el]) => el.contains(RD.P.byId.memory_range)); row[1][0]();
    eq('SETTINGS-WIRE: ...and its Reset stores nothing: another engine then shows its own', [RD.P.byId.memory_range.value, RD.store.memory ?? 'unset'].map(String), ['512', 'unset']);
    const cut = async (stored, set = {}) => {
        const B = boot(stored); await B.c.__page.onInit();
        for (const [id, v] of Object.entries(set)) { const e = B.P.byId[id]; e.value = v; e.fire('change'); }
        return [readout(B.P, 'analysis_limit_range').innerText, B.store.analysis_limit ?? 'unset'].join();
    };
    eq('SETTINGS-WIRE: an unset Analysis Limit shows the 30 s an engine in the browser gets, and No Limit for a host or another unit; a stored one stays',
        [await cut({}), await cut({}, {engine_select: 'remote'}), await cut({}, {analysis_limit_mode_select: 'depth'}), await cut({analysis_limit_mode: '"nodes"'}), await cut({analysis_limit: '61'}), await cut({analysis_limit: '12'}, {engine_select: 'remote'})],
        ['30s,unset', 'No Limit,unset', 'No Limit,unset', 'No Limit,unset', 'No Limit,61', '12s,12']);
    const playRow = (P) => P.byId.playstyle_select.closest('.set-row').classes.has('hidden');
    eq('SETTINGS-WIRE: Playstyle shows for Stockfish and hides for stockfish.online', [playRow(B.P), playRow(E.P)], [false, true]);
})().catch(e => { fails++; console.log('FAIL SETTINGS-WIRE threw: ' + (e && e.stack || e)); });

// ---- Appearance: a row for every arrow family, and a board that shows the settings ----
(async () => {
    const {P, c, warned} = boot({arrow_palette: '"custom"', arrow_color_line1: '"#123456"', arrow_color_threat: '"red"'}, 'appearance');
    await c.__page.onInit();
    const families = Object.keys(c.MephistoConfig.ARROW_COLORS), board = P.byId.look_preview;
    eq('APPEARANCE: a swatch, a field, a name and a help for every arrow family, in the order of the table, and nothing warns',
        [P.all.filter(e => e.classes.has('set-color-hex')).map(e => e.id.replace('_input', '')), P.all.filter(e => e.classes.has('set-color-swatch')).length,
         P.byId.arrow_custom_block.descendants().map(e => e.dataset.i18n).filter(k => k?.startsWith('set.')).sort(), warned],
        [families, 15, families.flatMap(k => ['set.' + k, 'set.tip.' + k]).sort(), []]);
    eq('APPEARANCE: the colour-blind table has a colour for the same families', Object.keys(c.MephistoConfig.ARROW_COLORBLIND).sort(), [...families].sort());
    const arrows = () => [...board.innerHTML.matchAll(/data-key="(\w+)" fill="([^"]+)"/g)].map(m => m[2]);
    const shown = {custom: arrows()};
    const set = (id, v) => { const e = P.byId[id]; if (typeof v === 'boolean') e.checked = v; else e.value = v; e.fire('change'); e.fire('input'); };
    for (const v of ['colorblind', 'default']) { set('arrow_palette_select', v); shown[v] = arrows(); }
    eq('APPEARANCE: the board draws its arrows in the palette chosen; a colour that is none is the shipped one', shown,
        {custom: ['#123456', '#0f9d58', '#bf0000'], colorblind: ['#0072b2', '#009e73', '#d55e00'], default: ['#0a5bd3', '#0f9d58', '#bf0000']});
    const before = board.innerHTML;
    set('pieces_select', 'neo.png'); set('board_select', '_8-bit'); set('coordinates_checkbox', true); set('arrow_opacity_range', '40');
    const now = board.innerHTML, has = (h) => [/chesspieces\/neo\/wK\.png/, /previews\/8-bit\.png/, />d<\/text>/, /opacity="0\.4"/].map(r => r.test(h));
    eq('APPEARANCE: ...and the pieces, the board, the coordinates and the opacity', [has(before), has(now)], [[false, false, false, false], [true, true, true, true]]);
    const file = (href) => fs.existsSync(require('path').join(__dirname, '../..', href));
    const missing = [];
    for (const id of ['pieces_select', 'board_select']) for (const o of P.byId[id].options) {
        set(id, o.value); missing.push(...[...board.innerHTML.matchAll(/href="([^"]+)"/g)].map(m => m[1]).filter(h => !file(h)));
    }
    eq('APPEARANCE: every piece set and every board has its pictures', missing, []);
})().catch(e => { fails++; console.log('FAIL APPEARANCE threw: ' + (e && e.stack || e)); });

// ---- every control of the pages with settings rows has a name, not only a value ----
(async () => {
    const src = strip(read('src/options/util/SettingsPage.js')), I = {t: (k, d) => d};
    for (const f of ['settings/general/general', 'settings/appearance/appearance', 'review/review']) {
        const A = f.endsWith('appearance') ? boot({}, 'appearance') : null;   // its colour rows are built by its script
        if (A) await A.c.__page.onInit();
        const P = A ? A.P : fakePage(read(`src/options/pages/${f}.html`));
        const c = vm.createContext({document: P.doc, MephistoI18n: I});
        vm.runInContext(src + '\nSettingsPage.prototype.nameControls.call(null); SettingsPage.prototype.nameControls.call(null);', c);
        const controls = P.all.filter(e => ['input', 'select', 'textarea'].includes(e.tag) && e.closest('.set-row, .set-mix') && !e.hidden && !['hidden', 'file'].includes(e.type));
        // named by an element that is there and holds a translated text, by its own title, or by an aria-label
        const text = (id) => { const l = P.byId[id] || P.all.find(e => e.id === id); return !!l && [l, ...l.descendants()].some(e => e.dataset.i18n); };
        const nameless = controls.filter(e => !e.title && !e.attrs['aria-label'] && !(e.attrs['aria-labelledby'] || '-').split(' ').every(text)).map(e => e.id);
        const steps = P.all.filter(e => e.classes.has('set-step-btn'));
        eq(`${f}: every control in a settings row has a name, and every -/+ button`, [controls.length > 20, nameless, steps.filter(b => b.attrs['aria-label'] !== (b.dataset.step > 0 ? 'Increase' : 'Decrease') || b.tabIndex !== -1).length], [true, [], 0]);
        const ids = P.all.map(e => e.id).filter(Boolean);
        eq(`${f}: ...and no id was given twice`, ids.filter((id, i) => ids.indexOf(id) !== i), []);
        if (f.endsWith('general')) eq('the Humanize table: a box is named by its row and its column',
            P.byId.humanize_cp_second_input.attrs['aria-labelledby'].split(' ').map(id => [P.all.find(e => e.id === id)].flatMap(l => [l, ...l.descendants()]).map(e => e.dataset.i18n).find(Boolean)), ['set.second_line', 'set.threshold_cp']);
    }
})().catch(e => { fails++; console.log('FAIL the control names threw: ' + e.stack); });

// ---- the parts every row has alike (rows.js): the switch, the [-] [+], the help under the row ----
(async () => {
    const {P, c} = boot(), help = (id) => P.byId[id].closest('.set-row');
    const names = P.all.filter(e => 'data-i18n-help' in e.attrs), en = JSON.parse(read('src/i18n/locales/en.json')), de = JSON.parse(read('src/i18n/locales/de.json'));
    await c.__page.onInit(); await new Promise(r => setImmediate(r));
    const boxes = P.all.filter(e => e.classes.has('set-cb')), steps = P.all.filter(e => e.classes.has('set-step'));
    ok('ROWS: every switch has its drawn label, every number its [-] before and its [+] behind', boxes.length > 30 && boxes.every(b => b.parentElement.children.some(l => l.htmlFor === b.id))
        && steps.length > 20 && steps.every(s => s.children.length === 3 && s.children.map(k => k.attrs['data-step']).join() === '-1,,1'), [boxes.length, steps.length]);
    const row = help('threads_range'), btn = row.querySelector('.set-help-btn'), note = row.querySelector('.set-help');
    ok('ROWS: every name with a help text has one (i) button, and the text stands closed in the same row', names.length > 90 && names.every(n => n.querySelectorAll('.set-help-btn').length === 1)
        && P.all.filter(e => e.classes.has('set-help')).every(n => n.hidden && (n.closest('.set-row') || n.closest('table'))), names.length);
    c.MephistoI18n.setStrings('en', en); c.MephistoI18n.apply(P.doc);
    btn.click();
    eq('ROWS: the (i) opens the text and says so, and is named after its row', [note.hidden, btn.attrs['aria-expanded'], note.textContent, btn.attrs['aria-labelledby'].split(' ').map(id => P.doc.getElementById(id)).map(e => e.attrs['aria-label'] || e.textContent)],
        [false, 'true', en['panel.tip.threads'], ['Help', 'Threads']]);
    c.MephistoI18n.setStrings('de', de); c.MephistoI18n.apply(P.doc);
    eq('ROWS: ...a change of language finds the open text', note.textContent, de['panel.tip.threads']);
    P.byId.settings_filter.value = de['panel.tip.threads'].slice(5, 25); P.byId.settings_filter.fire('input');
    ok('ROWS: ...and the search finds a row by it, open or not', !row.classes.has('filter-hidden') && help('ponder_checkbox').classes.has('filter-hidden'));
    btn.click();
    ok('ROWS: a second click closes it', note.hidden && btn.attrs['aria-expanded'] === 'false');
})().catch(e => { fails++; console.log('FAIL ROWS threw: ' + e.stack); });
// ---- a number that rests on 0 says Off before its stepper ----
(async () => {
    const {P, c} = boot({forced_lines: '3', auto_resign: 'true'}); await c.__page.onInit();
    const word = (id) => { const row = P.byId[id].closest('.set-ctl'); return [row.children[0].textContent, row.children.findIndex(x => x.classes.has('set-step')) > 0]; };
    const ids = ['elo_input', 'grind_max_games_input', 'grind_max_day_input', 'grind_idle_min_input', 'user_arrow_replies_input', 'pv_walk_view', 'time_trouble_view'];
    eq('OFF: every number whose 0 means none says so', ids.map(word), ids.map(() => ['Off', true]));
    const set = (id, v) => { P.byId[id].value = v; P.byId[id].fire('input'); return word(id)[0]; };
    eq('OFF: ...a number that is one does not, live as it changes', [word('forced_lines_input')[0], word('auto_resign_view')[0], set('forced_lines_input', '0'), set('elo_input', '1800'), set('auto_resign_view', '0')], ['', '', 'Off', '', 'Off']);
})().catch(e => { fails++; console.log('FAIL OFF threw: ' + e.stack); });
// ---- a row that is on but waits for another setting says so, and leads there ----
(async () => {
    const says = async (stored) => {
        const B = boot(stored); await B.c.__page.onInit();
        return {B, lines: Object.fromEntries(B.P.all.filter(e => e.classes.has('set-needs') && !e.hidden).map(e => [e.closest('.set-row').querySelector('.set-lbl').textContent.trim(), e.textContent]))};
    };
    const on = (...names) => Object.fromEntries(names.map(n => [n, 'true']));
    eq('NEEDS: a fresh profile names only what is on without Humanize', (await says({})).lines,
        {'Error Model': 'Needs Humanize', 'Humanize Guards': 'Needs Humanize', 'Human-Like Mistakes': 'Needs Humanize / Suggest a Human Error'});
    const autoplays = ['premove', 'grind_mode', 'accept_rematch', 'auto_resign', 'auto_draw', 'book_play', 'puzzle_auto_next'];
    const all = await says(on('humanize', 'humanize_think_tc', ...autoplays));
    eq('NEEDS: seven settings wait for Autoplay', Object.values(all.lines), Array(7).fill('Needs Autoplay'));
    eq('NEEDS: none with Autoplay on; Help Mode, which stops it, brings them back',
        [(await says(on('humanize', 'autoplay', ...autoplays))).lines, Object.keys((await says(on('humanize', 'autoplay', 'help_mode', ...autoplays))).lines).length], [{}, 7]);
    eq('NEEDS: Think Like Your Time Control counts with Clock Pacing too', [Object.values((await says({humanize_think_tc: 'true', humanize_guards: 'false', humanize_maia: 'false'})).lines).sort(), Object.keys((await says({humanize_think_tc: 'true', mirror_mode: 'true', humanize_guards: 'false', humanize_maia: 'false'})).lines)],
        [['Needs Humanize', 'Needs Humanize / Clock Pacing'], ['Error Model']]);
    const {P} = all.B, line = P.byId.grind_mode_checkbox.closest('.set-row').querySelector('.set-needs');
    line.querySelector('button').click();
    const at = [P.byId.basics.classes.has('set-away'), P.byId.autoplay.classes.has('set-away'), P.doc.activeElement === P.byId.moves_view];
    // focus() does nothing on a row that the search or "Changed only" has folded away
    const box = P.byId.settings_filter, only = P.byId.settings_changed, row = P.byId.moves_view.closest('.set-row'), folded = () => row.classes.has('filter-hidden');
    const found = [];
    for (const narrow of [() => only.click(), () => { box.value = 'grind'; box.fire('input'); }]) {
        narrow(); const was = folded(); line.querySelector('button').click();
        found.push([was, folded(), box.value, only.getAttribute('aria-pressed'), P.byId.form_container.classes.has('filtering')]);
    }
    eq('NEEDS: ...and shows every row again first, or the way there would end at a folded one', found, Array(2).fill([true, false, '', 'false', false]));
    P.byId.moves_view.value = 'autoplay'; P.byId.moves_view.fire('change');
    eq('NEEDS: the line opens Basics at Moves; Autoplay picked there, it is gone', [at, line.hidden], [[false, true, true], true]);
})().catch(e => { fails++; console.log('FAIL NEEDS threw: ' + e.stack); });
// ---- the search finds every setting by its name, and says where one of the panel is ----
(async () => {
    const {P, c} = boot(); await c.__page.onInit(); await new Promise(r => setImmediate(r));
    const box = P.byId.settings_filter, none = P.byId.settings_filter_none, type = (q) => { box.value = q; box.fire('input'); };
    const rows = P.all.filter(e => e.classes.has('set-lbl')).map(l => [l.closest('.set-row'), l.children.find(x => x.tag === 'span')?.textContent.trim()]);
    eq('SEARCH: every row of Settings is found by its name', [rows.length > 60, rows.filter(([row, name]) => { type(name); return row.classes.has('filter-hidden'); }).map(r => r[1])], [true, []]);
    const said = (q) => { type(q); return none.hidden ? '' : none.textContent; };
    eq('SEARCH: a setting that only the panel has is named with its place; a word nothing has is said so', [said('Eval Bar'), said('panel op'), said('threads'), said('qqq'), said('')],
        ['Eval Bar is in the panel, under Play.', 'Panel Opacity is in the panel, under Engine.', '', 'No setting on this page matches this search.', '']);
})().catch(e => { fails++; console.log('FAIL SEARCH threw: ' + e.stack); });
// ---- IDEA-12: "Changed only" shows the rows that differ from their defaults, with a Reset each ----
(async () => {
    const page = async (stored) => {
        const B = boot(Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, typeof v === 'string' && k === 'ui_mode' ? v : JSON.stringify(v)])));
        await B.c.__page.onInit(); await new Promise(r => setImmediate(r));
        const pg = B.c.__page, $ = (id) => B.P.byId[id], root = B.P.doc.body;
        const kids = (e) => e.children.flatMap(c => (c.classes ? [c, ...kids(c)] : []));
        B.P.doc.querySelectorAll = (q) => kids(root).filter(B.P.match(q));   // rows a script built (hotkeys) included
        const ids = (r) => r.id || kids(r).map(x => x.id).find(id => id && !/^set_(name|help)_/.test(id)) || kids(r).find(x => x.tag === 'span')?.textContent;
        const inView = (e) => { for (let n = e; n !== sink; n = n.parentElement) if (n.classes.has('filter-hidden') || n.classes.has('hidden') || n.style.display === 'none') return false; return true; };
        const shown = () => kids(root).filter(e => ['set-row', 'set-key', 'set-mix'].some(k => e.classes.has(k)) && inView(e)).map(ids);
        const buttons = () => kids(root).filter(e => e.classes.has('set-reset'));
        const kept = (k) => (k in B.store ? JSON.parse(B.store[k]) : 'unset');
        return {B, pg, $, shown, buttons, kept, label: () => $('settings_changed').textContent, press: () => $('settings_changed').click(),
            resetIn: (id) => buttons().find(b => { for (let n = b; n !== sink; n = n.parentElement) if (ids(n) === id || kids(n).some(x => x.id === id) && (n.classes.has('set-row') || n.classes.has('set-mix'))) return true; return false; })};
    };
    const f = await page({});
    eq('IDEA-12: a fresh profile has nothing changed', [f.pg.changedRows('.set-row, .set-key, .set-mix').size, f.label()], [0, 'Changed only (0)']);
    f.press();
    eq('IDEA-12: ...the switch then leaves no row, and says why', [f.shown(), f.$('settings_filter_none').hidden, f.$('settings_filter_none').textContent], [[], false, 'Every setting shown on this page is at its default.']);
    f.press();
    ok('IDEA-12: ...and off again every row is back', f.shown().length > 60 && f.$('settings_filter_none').hidden === true, f.shown().length);

    // changed: a slider, one half of a combined select, a chip row, the Humanize mix, a hotkey, a macro and Panel Style; at its default though stored: Ponder
    const p = await page({multiple_lines: 3, ponder: false, threat_analysis: true, live_classify: true, live_classify_which: ['blunder'], humanize_match: false, humanize_target_acc: 0,
        humanize_top: 40, humanize_cp_second: 77, hotkeys: {autoplay: '7'}, hotkey_macros: [{key: '8', steps: ['autoplay']}], lichess_token: 'lip_x', grind_max_games: 9});
    const before = p.shown().length;
    ok('IDEA-12: the switch off, no Reset is drawn', p.buttons().length === 0 && before > 60, p.buttons().length);
    p.press();
    const rows = p.shown();
    eq('IDEA-12: on, the changed rows and no others: a combined select, the chips, the Humanize table, one hotkey, a macro', [rows.sort(), p.label()],
        [['multiple_lines_range', 'threat_row', 'live_classify_row', 'live_classify_which_row', 'lichess_token_input', 'humanize_model_row', 'humanize-mix', 'Toggle Autoplay', 'Macro 1'].sort(), 'Changed only (9)']);
    eq('IDEA-12: a changed setting whose row another setting hides (a Grind limit with Grind Mode off) is neither shown nor counted', [p.pg.changedRows('.set-row, .set-key, .set-mix').size, rows.includes('grind_max_games_row')], [10, false]);
    eq('IDEA-12: a Reset on each, but not on what the user supplied (the token) nor on a key', [p.buttons().length, !!p.resetIn('lichess_token_input'), !!p.resetIn('threat_row')], [7, false, true]);
    const spot = (id) => p.resetIn(id).parentElement.children.map(e => ['set-lbl', 'set-ctl', 'set-reset', 'set-help', 'set-needs'].find(k => e.classes.has(k)));
    eq('IDEA-12: a Reset stands beside the control, before the lines under it', [spot('multiple_lines_range'), spot('humanize_model_row')],
        [['set-lbl', 'set-ctl', 'set-reset', 'set-help'], ['set-lbl', 'set-ctl', 'set-reset', 'set-help', 'set-needs']]);
    p.$('settings_filter').value = 'threat'; p.$('settings_filter').fire('input');
    ok('IDEA-12: the search box narrows the changed rows', p.shown().includes('threat_row') && !p.shown().includes('multiple_lines_range') && !p.shown().includes('Macro 1'), p.shown());
    p.$('settings_filter').value = ''; p.$('settings_filter').fire('input');

    const lines = p.resetIn('multiple_lines_range'), mix = p.resetIn('humanize-mix');
    const I = p.B.c.MephistoI18n; I.setStrings('de', {'set.reset_one': 'Zurück', 'set.changed_only': 'Nur Geändertes ({n})'}); p.pg.refreshChanged();
    eq('IDEA-12: after a language change the switch and the Reset buttons on screen are in the new one', [lines.textContent, p.resetIn('multiple_lines_range') === lines, p.label()], ['Zurück', true, 'Nur Geändertes (9)']);
    I.setStrings('en', {}); p.pg.refreshChanged();
    lines.click();
    eq('IDEA-12: Reset stores the default, takes its button away and leaves the row in view', [p.kept('multiple_lines'), p.buttons().includes(lines), p.shown().includes('multiple_lines_range'), p.label()], [1, false, true, 'Changed only (8)']);
    ok('IDEA-12: ...and the other buttons are the same elements, so the keyboard focus on one stays', p.buttons().includes(mix));
    p.resetIn('threat_row').click();
    eq('IDEA-12: Reset on a combined select puts back what it stands for', [p.kept('threat_analysis'), p.$('threat_view').value], [false, 'off']);
    mix.click();
    eq('IDEA-12: Reset on the Humanize table puts back every changed share and threshold', [p.kept('humanize_top'), p.kept('humanize_cp_second'), +p.$('humanize_top_input').value], [50, 40, 50]);
    p.resetIn('live_classify_which_row').click();
    ok('IDEA-12: Reset on the verdict chips shows them all again', p.kept('live_classify_which').length === 12, p.kept('live_classify_which'));
    p.$('ponder_checkbox').checked = true; p.$('ponder_checkbox').fire('change');
    ok('IDEA-12: a setting changed while the switch is on joins the list', p.shown().length === 10 && !!p.resetIn('ponder_checkbox'), p.shown());
    // painting the chips again takes nothing with it, and focus goes on to a Reset that can be seen
    p.$('live_classify_which').children[0].click(); const chips = p.resetIn('live_classify_which_row');
    p.$('live_classify_which').children[1].click();
    ok('IDEA-12: the chips keep their Reset when one is clicked again', !!chips && p.resetIn('live_classify_which_row') === chips);
    p.resetIn('ponder_checkbox').click(); p.resetIn('humanize_model_row').click(); chips.click();
    p.$('ponder_checkbox').checked = true; p.$('ponder_checkbox').fire('change');
    p.press(); p.press();
    eq('IDEA-12: switched off and on, only what is still changed is left', p.shown().sort(), ['Macro 1', 'Toggle Autoplay', 'lichess_token_input', 'live_classify_row', 'ponder_checkbox'].sort());

    const off = await page({auto_resign: false, auto_resign_cp: 500, time_trouble: false, time_trouble_at: 40, safety_net: false, safety_net_mode: 'live', pv_walk: false, pv_walk_limit: 9,
        engine: 'cloud-stockfish-online', search_mode: 'depth'});
    eq('IDEA-12: a number kept behind Off, or the Depth an engine forces, is no change', [...off.pg.changedRows('.set-row, .set-key, .set-mix').keys()].map(r => r.id || r.querySelector('select')?.id), ['engine_select']);
    const h = await page({threat_analysis: true, grind_max_games: 3}); h.press();
    const went = []; for (const b of [...h.buttons(), h.$('settings_changed')]) b.focus = () => went.push(b.id || 'a Reset');
    h.resetIn('threat_row').click();
    eq('IDEA-12: after a Reset the focus skips the Reset of a row that is hidden', [went, h.kept('grind_max_games')], [['settings_changed'], 3]);
    const u = await page({ui_mode: 'popup'}); u.press();
    ok('IDEA-12: Panel Style (a raw key) is listed too', u.shown().includes('ui_mode_select'), u.shown());
    u.resetIn('ui_mode_select').click();
    ok('IDEA-12: ...and its Reset stores the floating panel', u.B.store.ui_mode === 'floating', u.B.store.ui_mode);
    const ap = read('src/options/pages/settings/appearance/appearance.html');
    ok('IDEA-12: Appearance has the switch too, and keeps the language off the Reset buttons', /id="settings_changed"/.test(ap) && /get supplied\(\) \{ return \['language'\]; \}/.test(read('src/options/pages/settings/appearance/appearance.js')));
})().catch(e => { fails++; console.log('FAIL IDEA-12 threw: ' + e.stack); });
