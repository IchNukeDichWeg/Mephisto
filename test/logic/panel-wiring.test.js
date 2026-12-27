// Logic checks: what the panel's controls and incoming messages actually do. The real functions run against a
// fake panel built from the real popup.html, and each check reads what was stored, pushed or sent to the engine.
// Run alone with: node test/logic/panel-wiring.test.js
const {fs, vm, ROOT, ok, MephistoControls, eq, declSrc, source, panelSource, fakeChrome, settings, liveKeys} = require('./harness');
const {fakeWorld, sections} = require('../fake-world'), {fakePage} = require('../fake-page');
const src = panelSource(), html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
const page = vm.createContext({location: {protocol: 'https:'}, navigator: {}, console, chrome: fakeChrome({})}); page.self = page;
vm.runInContext(source('src/i18n/i18n.js'), page);
const {engineDefaults} = settings, {MephistoI18n} = page;   // the real ones
const over = (own) => Object.create(settings, Object.getOwnPropertyDescriptors(own));   // the real settings store, with parts of its own
const {world, decls, typos} = fakeWorld(src), {part, stuck} = sections();

// ---- the fake panel: popup.html as a fake page, which writes down where the focus goes ----
function fake_root(log) {
    const P = fakePage(html);
    for (const e of P.all) e.focus = () => log.push('focus ' + e.id);
    return Object.assign(P, P.doc);
}

const WIRES = [...declSrc(src, 'init_quick_settings').matchAll(/^    (\w+)\(\);/gm)].map(m => m[1]);
const REAL = ['init_quick_settings', ...WIRES, 'on_toggle_changed', 'save_setting', 'change_setting', 'push_config_and_resync', 'HOTKEY_TOGGLES', 'SEARCH_BOUNDS', 'move_owners_off', 'apply_search_mode_ui', 'is_one_pass', 'show_limit_row', 'paint_limit_label', 'analysis_limit_position', 'analysisLimit', 'NO_LIMIT',
    'ONE_PASS_ENGINES', 'NO_ELO_ENGINES', 'FAIRY_ENGINES', 'TRAPDOOR_ENGINES', 'FOURPC_ENGINES', 'step_number_input', 'show_selected_name',
    'wire_opacity_slider', 'set_maia2_oppo', 'show_maia2_oppo_source', 'sync_elo_slider', 'paint_elo_slider', 'elo_range', 'elo_stops', 'elo_cap', 'ENGINES', 'FULL_STRENGTH_ELO', 'bot_select_title', 'update_tb_show_row',
    'on_config_storage_changed', 'LIVE_CONFIG_KEYS', 'DISPLAY_KEYS', 'UNSET_LIVE_KEYS', 'apply_live_config_key', 'apply_engine_strength_key', 'mark_config_resync', 'sync_quick_settings', 'apply_engine_size', 'read_config', 'DEFAULT_ENGINE'];
const CONFIG = {engine: 'stockfish-19-nnue', variant: 'chess', search_mode: 'time', analysis_limit_mode: 'time', analysis_limit: null, compute_time: 300, compute_depth: 15, autoplay: false, help_mode: false, manual_mode: false, simon_says_mode: false, threads: 2, memory: 64,
    multiple_lines: 1, move_time: 200, elo: 0, maia3_elo: 1500, maia2_oppo_elo: 1600, playstyle: 'balanced', fourpc_mode: 'ffa', tablebase_show: 'both', tablebase: true, bot_trick_game: ''};
function panel(config = {}, more = {}) {
    const log = [], root = fake_root(log), store = {...more.store}, width = {now: 1}, timers = new Map(); let timer = 0;
    const st = {log, config: {...CONFIG, ...config}, PANEL_ROOT: root, navigator: {hardwareConcurrency: 6}, IS_CONTENT_SCRIPT: true, last_eval: {fen: 'P w'}, last_eval_string: 'LINE', setup_fen: null, search_active: false,
        remote_elo_refused: false, maia2_oppo_from_page: false, maia2_oppo_misses: 0, search_maia2_elos_set: 'x', explorer_data: 'old', explorer_error: 'old', explorer_error_kind: 'old', explorer_out_of_book: true, explorer_empty_streak: 3,
        own_book: 'old', tablebase_data: 'old', i18n: (k, d) => d, self: {MephistoPanel: {flipTurn: () => log.push('flipTurn')}}, setTimeout: f => { timers.set(++timer, f); return timer; }, clearTimeout: i => timers.delete(i), PANEL_BOOTED: true, read_arrow_opacity: () => 80,
        resync_after_config_change: false, on_settled_change: (el, f) => el.addEventListener('change', f), our_side: () => 'white', is_remote: () => !!more.remote, effective_multipv: () => width.now,
        read_panel_style: () => more.style === undefined ? {opacity: 80, dock: 'left'} : more.style, keep_alive_wanted: () => false, request_remote_configure: (o) => { log.push('configure ' + JSON.stringify(o)); return Promise.resolve(); },
        MephistoControls, MephistoI18n, MephistoConfig: over({get: k => store[k] ?? null, set: (k, v) => { store[k] = v; }, theme: () => 'light', applyEngineBudgetRule: e => (e === 'cloud-stockfish-online' ? 'depth' : 'time')}),
        // the page and the reload read the settings at this moment: a value written after them is lost
        push_config: () => { log.push('push'); P.pushed = {...st.config}; }, panel_reload: () => { log.push('reload'); P.reloaded = {...store}; }, stop_current_engine: () => { log.push('stop_current_engine'); P.stopped = {...store}; }, ...more.state};
    const P = {log, root, store, st, width, el: id => root.byId[id], fns: world(REAL, st), pushed: null, reloaded: null,
        set(id, value, type = 'change') { log.length = 0; P.pushed = P.reloaded = null; const e = root.byId[id]; if (typeof value === 'boolean') e.checked = value; else if (value != null) e.value = String(value); e.fire(type); return P; },
        // what waits on a timer happens now
        rest() { const due = [...timers.values()]; timers.clear(); due.forEach(f => f()); return P; },
        // the same settings changed on the Settings page: one storage event each
        live(changes) { log.length = 0; P.pushed = P.reloaded = null; for (const [k, v] of Object.entries(changes)) { store[k] = JSON.stringify(v); P.fns.on_config_storage_changed({[k]: {newValue: store[k]}}, 'local'); } return P; },
        stored: k => (k in store ? JSON.parse(store[k]) : undefined), did: (re) => log.filter(l => re.test(l))};
    if (more.before) more.before(P);
    P.fns.init_quick_settings();
    return P;
}
const shows = (P, id) => P.el(id).style.display !== 'none';

// ---- tabs and folds ----
{
    const P = panel({}, {store: {panel_tab: '"qsp_engine"'}}), tabs = P.root.querySelectorAll('.qs-tab'), on = () => tabs.map(t => [t.getAttribute('aria-selected'), t.tabIndex, P.el(t.dataset.panel).classes.has('qs-on')].join()).join('|');
    const start = on(); tabs[0].click();
    ok('WIRE-TABS: the panel opens on the tab it was left on, and a click shows and stores another', start === 'false,-1,false|true,0,true|false,-1,false' && on() === 'true,0,true|false,-1,false|false,-1,false' && P.stored('panel_tab') === 'qsp_play', [start, on(), P.store]);
    const walk = ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'x'].map(key => { const i = tabs.findIndex(t => t.getAttribute('aria-selected') === 'true'); P.log.length = 0; const e = tabs[i].fire('keydown', {key}); return `${tabs.findIndex(t => t.getAttribute('aria-selected') === 'true')}${e.prevented && e.stopped ? 'p' : ''}${P.log.filter(l => /^focus/.test(l)).length}`; });
    eq('WIRE-TABS: arrows, Home and End move the tab and the focus; another key does neither', walk, ['1p1', '2p1', '1p1', '0p1', '2p1', '20']);
    const bad = panel({}, {store: {panel_tab: '{bad', panel_more: '{bad'}});
    ok('WIRE-TABS: a damaged stored tab or fold leaves the markup as it is', bad.el('qs_more_play').getAttribute('aria-expanded') === 'false' && bad.el('qst_play').getAttribute('aria-selected') === 'true');
    const folds = p => ['play', 'engine'].map(k => [p.el('qs_more_' + k).getAttribute('aria-expanded'), p.el(`qs_more_${k}_body`).hidden].join()).join('|');
    const F = panel(), shut = folds(F); F.el('qs_more_engine').click(); const open = folds(F), kept = F.stored('panel_more'); F.el('qs_more_play').click();
    eq('WIRE-FOLDS: More opens and closes on both tabs at once, and is stored', [shut, open, kept, folds(F), F.stored('panel_more'), folds(panel({}, {store: {panel_more: 'true'}}))],
        ['false,true|false,true', 'true,false|true,false', true, 'false,true|false,true', false, 'true,false|true,false']);
}
// ---- a markup older than the script ----
{
    const ids = Object.keys(fake_root([]).byId).filter(i => i.startsWith('qs_'));
    const opens = (gone) => { try { const P = panel({engine: 'maia2'}, {before: p => gone.forEach(i => { delete p.root.byId[i]; })}); P.root.all.forEach(e => e.classes.has('qs-step') || e.classes.has('qs-more-btn') ? e.click() : 0); P.fns.on_toggle_changed('autoplay', true); return true; } catch (e) { return false; } };
    eq('WIRE: a panel page that lacks a control still opens, whichever it is', [ids.length > 30, ids.filter(i => !opens([i])), opens(ids)], [true, [], true]);
}
// ---- number boxes ----
{
    const P = panel(), steps = P.root.querySelectorAll('.qs-step'), missing = steps.filter(b => !P.el(b.dataset.for)).map(b => b.dataset.for);
    const press = (id, d) => { P.log.length = 0; steps.find(b => b.dataset.for === id && b.dataset.d === d).click(); return [P.el(id).value, P.did(/^push/).length]; };
    eq('WIRE-STEP: every stepper names a box that exists', missing, []);
    eq('WIRE-STEP: + and - change the box and apply it', [press('qs_lines', '1'), P.st.config.multiple_lines, press('qs_lines', '-1'), P.st.config.multiple_lines], [['2', 1], 2, ['1', 1], 1]);
    eq('WIRE-STEP: Threads stops at this machine\'s cores, and at 24 on a bigger one', [P.el('qs_threads').max, ...[64, undefined].map(n => panel({}, {state: {navigator: {hardwareConcurrency: n}}}).el('qs_threads').max)], ['6', '24', '8']);

    const M = panel(); eq('WIRE-MOVETIME: Move Time shows, stores and pushes; junk and a negative are 0',
        [M.el('qs_move').value, ...['450', 'abc', '-5'].map(v => { M.set('qs_move', v); return [M.st.config.move_time, M.stored('move_time'), M.pushed.move_time]; })], [200, [450, 450, 450], [0, 0, 0], [0, 0, 0]]);
    const L = panel(); const lim = v => { L.set('qs_search', v); const k = L.st.config.search_mode === 'depth' ? 'compute_depth' : 'compute_time'; return [L.el('qs_search').value, L.st.config[k], L.stored(k), L.pushed[k]]; };
    const first = [L.el('qs_search').value, L.el('qs_search').min, L.el('qs_search').max];
    eq('WIRE-LIMIT: the search box opens on the time; a long one is kept, a short one raised to 50 ms, and each is shown, stored and pushed', [first, lim('999999'), lim('3'), lim('')], [[300, 50, ''], [999999, 999999, 999999, 999999], [50, 50, 50, 50], [50, 50, 50, 50]]);
    const long = [1, -1].map(d => { const S = panel({compute_time: 60000}); S.root.querySelectorAll('.qs-step').find(b => b.dataset.for === 'qs_search' && b.dataset.d === String(d)).click(); return [String(S.el('qs_search').value), S.stored('compute_time')]; });
    eq('WIRE-LIMIT: + and - step on from a saved time over 30 s instead of cutting it', long, [['60025', 60025], ['59975', 59975]]);
    const limits = (file, id) => { const t = new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(fs.readFileSync(ROOT + file, 'utf8'))[0]; return ['min', 'max'].map(a => new RegExp(`\\b${a}="(\\d+)"`).exec(t)?.[1] ?? null); };
    eq('WIRE-LIMIT: the panel and Settings allow the same times', [limits('/src/popup/popup.html', 'qs_search'), limits('/src/options/pages/settings/general/general.html', 'compute_time_input')], [['50', null], ['50', null]]);
    L.set('qs_search_mode', 'depth');
    eq('WIRE-LIMIT: switching to Depth stores it, pushes it and gives the box the depth and its bounds', [L.st.config.search_mode, L.stored('search_mode'), L.pushed.search_mode, L.el('qs_search').value, L.el('qs_search').max, lim('99')],
        ['depth', 'depth', 'depth', 15, 60, [60, 60, 60, 60]]);
    L.set('qs_search_mode', 'junk'); ok('WIRE-LIMIT: anything but depth is time', L.st.config.search_mode === 'time');
    // While no move is owed the row is the Analysis Limit, which ends that search; the Search row did nothing then
    const row = P => [P.el('qs_limit_row').hidden ? '' : 'limit', P.el('qs_search_row').hidden ? '' : 'search', P.el('qs_limit').value, P.el('qs_limit_val').textContent].join(' ').trim();
    const R = panel({analysis_limit: null}), flip = (key, on) => { R.fns.on_toggle_changed(key, on); return row(R); };
    eq('WIRE-LIMIT: only looking at a board, the row is the Analysis Limit in force; with Autoplay it is the search again', [row(R), flip('autoplay', true), flip('help_mode', true), flip('help_mode', false)],
        ['limit  30 30s', 'search 61 No Limit', 'limit  30 30s', 'limit  30 30s']);
    eq('WIRE-LIMIT: Manual Mode has no limit until one is set; a host and a one-pass net keep the Search row', [row(panel({manual_mode: true, analysis_limit: null})), row(panel({engine: 'sf-native'}, {remote: true})), row(panel({engine: 'maia3'}))].map(r => r.trim().split(' ')[0]).concat(panel({manual_mode: true, analysis_limit: null}).el('qs_limit_val').textContent),
        ['limit', 'search', 'search', 'No Limit']);
    R.set('qs_limit', '45', 'input'); const dragged = [R.el('qs_limit_val').textContent, R.st.config.analysis_limit]; R.set('qs_limit', '45');
    eq('WIRE-LIMIT: dragging shows the limit, letting go stores, pushes and applies it', [dragged, R.st.config.analysis_limit, R.stored('analysis_limit'), R.pushed.analysis_limit], [['45s', null], 45, 45, 45]);
    R.live({analysis_limit_mode: 'depth', analysis_limit: 20}); eq('WIRE-LIMIT: a change in Settings shows in the open panel', row(R), 'limit  20 Depth 20');
}
// ---- Threads, Memory, Multi Lines ----
{
    const W = panel(), start = ['qs_threads', 'qs_memory', 'qs_lines'].map(i => W.el(i).value);
    const act = (p, id, v, key) => { p.set(id, v).rest(); return [p.st.config[key], p.stored(key), p.pushed?.[key], ...p.did(/^(queue|configure|abandon|search)/)]; };
    eq('WIRE-ENGOPT: the boxes open on the stored values', start, [2, 64, 1]);
    eq('WIRE-ENGOPT: a WASM engine searches again on new Threads and Memory', [act(W, 'qs_threads', '5', 'threads'), act(W, 'qs_memory', '256', 'memory')],
        [[5, 5, 5, 'abandon_search', 'search_same_position'], [256, 256, 256, 'abandon_search', 'search_same_position']]);
    eq('WIRE-ENGOPT: Multi Lines is stored and searched at the new width', act(W, 'qs_lines', '3', 'multiple_lines'), [3, 3, 3, 'search_again_at_new_width']);
    eq('WIRE-ENGOPT: an empty box falls back to a working value', [act(W, 'qs_threads', '', 'threads')[0], act(W, 'qs_memory', '', 'memory')[0], act(W, 'qs_lines', '', 'multiple_lines')[0]], [4, 256, 1]);
    const typed = (id, v, key) => { const a = act(W, id, v, key); return [W.el(id).value, ...a.slice(0, 3)]; };
    eq('WIRE-ENGOPT: a typed number stays inside the box\'s own range, and the box shows what was stored',
        [typed('qs_threads', '99', 'threads'), typed('qs_threads', '-3', 'threads'), typed('qs_lines', '50', 'multiple_lines'), typed('qs_lines', '-2', 'multiple_lines')],
        [['6', 6, 6, 6], ['1', 1, 1, 1], ['20', 20, 20, 20], ['1', 1, 1, 1]]);
    const far = panel({engine: 'remote'}); far.set('qs_threads', '16');
    const over = far.st.config.threads; far.set('qs_threads', '99');
    eq('WIRE-ENGOPT: the Remote Engine may have more cores than this computer: up to 24 threads are kept', [over, far.st.config.threads], [16, 24]);
    const R = panel({}, {remote: true});
    eq('WIRE-ENGOPT: a native host gets both in one configure and is not restarted here', act(R, 'qs_threads', '5', 'threads').slice(3), ['configure {"Threads":5,"Hash":64}']);
    // the same two from the Settings page
    const sent = p => p.did(/^(queue|configure|abandon|search)/), S = panel().live({threads: 3, memory: 96}); S.live({memory: 128}); const early = sent(S), one = sent(S.rest());
    eq('WIRE-ENGOPT: Threads and Memory changed in Settings reach the engine of an open panel once, after the last step', [early, one, S.st.config.threads, S.st.config.memory, S.pushed.memory],
        [[], ['abandon_search', 'search_same_position'], 3, 128, 128]);
    eq('WIRE-ENGOPT: ...and the panel\'s own boxes and slider show them', [S.el('qs_threads').value, S.el('qs_memory').value, S.did(/^paint_memory/).length, S.el('qs_memory').style['--fill']], [3, 128, 1, '2.3622047244094486%']);
    eq('WIRE-ENGOPT: ...a native host is configured, and a closed panel\'s engine is left alone', [sent(panel({}, {remote: true}).live({threads: 3}).rest()), (() => { const p = panel().live({threads: 3}); p.st.PANEL_BOOTED = false; return sent(p.rest()); })()], [['configure {"Threads":3,"Hash":64}'], []]);
    // Reset on their rows in Settings removes the setting: a game under way keeps its panel and its engine
    const gone = (key, from, el) => { const p = panel({[key]: from}).live({[key]: undefined}), l = [...p.log]; return [p.st.config[key], p.el(el).value, l.filter(x => /^reload/.test(x)).length, sent(p.rest()).join()].map(String); };
    eq('WIRE-RESET: a Memory or Analysis Limit reset in Settings is applied to the open panel, which is not built again', [gone('memory', 1024, 'qs_memory'), gone('analysis_limit', 45, 'qs_limit')],
        [['256', '256', '0', 'abandon_search,search_same_position'], ['null', '30', '0', 'abandon_search,search_same_position']]);
    eq('WIRE-RESET: ...any other removed setting builds it again', panel().live({threads: undefined}).did(/^reload/), ['reload_after_reset']);
}
// ---- the toggles ----
{
    const P = panel({premove: true}), map = new Function(declSrc(src, 'HOTKEY_TOGGLES') + '; return HOTKEY_TOGGLES')();
    ok('WIRE-TOGGLE: a box opens on its stored value', P.el('qs_premove').checked === true && P.el('qs_autoplay').checked === false);
    const bad = Object.entries(map).flatMap(([key, id]) => [true, false].filter(v => { const p = panel({[key]: !v}); p.set(id, v); return !(p.st.config[key] === v && p.stored(key) === v && p.pushed?.[key] === v && p.did(/^keep_alive/).length === 1); }).map(v => key + '=' + v));
    eq('WIRE-TOGGLE: every toggle is set, stored and pushed, on and off', bad, []);
    const owner = panel({autoplay: true, help_mode: true}).set('qs_manual', true);
    eq('WIRE-TOGGLE: one move owner: the others go off in the settings, the store, the page and the panel',
        [['autoplay', 'help_mode'].map(k => [owner.st.config[k], owner.stored(k), owner.pushed[k], owner.el(map[k]).checked]), owner.did(/^request_clear_hint/).length], [[[false, false, false, false], [false, false, false, false]], 1]);
    eq('WIRE-TOGGLE: a toggle with nothing to look up or redraw only stores and pushes', panel().set('qs_premove', true).log, ['keep_alive false true', 'push']);
    const said = (cfg, id, v, re, more) => panel(cfg, more).set(id, v).did(re);
    eq('WIRE-TOGGLE: Help Mode off clears the arrows on the site, on does not', [said({help_mode: true}, 'qs_help', false, /clear_hint/), said({}, 'qs_help', true, /clear_hint/)], [['request_clear_hint'], []]);
    eq('WIRE-TOGGLE: only the modes that decide who moves mark Autoplay as hand-set and reopen a 4PC position', Object.keys(map).filter(k => said({}, map[k], true, /^(mark_autoplay_overridden|fourpc_forget_last)$/).length === 2), ['autoplay', 'help_mode', 'manual_mode']);
    eq('WIRE-TOGGLE: the bar, graph and strip redraw', Object.keys(map).filter(k => said({}, map[k], true, /^redraw_eval_overlay/).length), ['eval_bar', 'eval_history', 'live_stats']);
    const look = k => { const p = panel({[k]: false}).set(map[k], true), s = p.st; return [s.explorer_data, s.explorer_error, s.explorer_error_kind, s.explorer_out_of_book, s.explorer_empty_streak, s.own_book, ...p.did(/^(render_explorer|request_explorer|request_own_book)/)]; };
    const asked = ['render_explorer', 'request_explorer P w', 'request_own_book P w'];
    eq('WIRE-TOGGLE: the book toggles look this position up again', [look('explorer'), look('book_play'), look('puzzle_mode')], [['old', 'old', 'old', false, 0, null, ...asked], ['old', 'old', 'old', false, 0, null, ...asked], [null, null, null, false, 0, null, ...asked]]);
    const tb = panel({tablebase: false}), hid = shows(tb, 'qs_tb_show_row'); tb.set('qs_tablebase', true);
    eq('WIRE-TOGGLE: Tablebase asks afresh and shows its own row', [hid, shows(tb, 'qs_tb_show_row'), tb.st.tablebase_data, tb.did(/^request_tablebase/)], [false, true, null, ['request_tablebase P w']]);
    const none = panel({tablebase: false, explorer: false}, {state: {last_eval: {fen: ''}}}); none.set('qs_tablebase', true); const a = none.did(/^request_/); none.set('qs_explorer', true);
    eq('WIRE-TOGGLE: with no position yet, nothing is looked up', [a, none.did(/^request_/)], [[], []]);
    eq('WIRE-TOGGLE: Humanize searches at its own line count', said({}, 'qs_humanize', true, /^search_again/), ['search_again_at_new_width']);
    eq('WIRE-TOGGLE: a mode that changes the search drops the old answer', Object.keys(map).filter(k => { const p = panel().set(map[k], true); return p.did(/^abandon_search/).length && p.st.last_eval.fen === ''; }).sort(), ['autoplay', 'clock_mode', 'help_mode', 'manual_mode', 'mirror_mode']);
    const held = panel({}, {state: {setup_fen: 'H'}}).set('qs_help', true);
    eq('WIRE-TOGGLE: ...and the position is asked for once the page has the setting, a set one is searched again in place', [held.did(/^(abandon|push|search)/), held.st.last_eval.fen], [['abandon_search', 'push', 'search_same_position'], '']);
    const work = p => p.did(/^(?!keep_alive|sync_|mark_|apply_search)/), apart = Object.keys(map).flatMap(k => [true, false].filter(v => work(panel({[k]: !v}).set(map[k], v)).join() !== work(panel({[k]: !v}).live({[k]: v})).join()).map(v => k + '=' + v));
    eq('WIRE-TOGGLE: a switch does the same work in the panel and in Settings', apart, []);
    // Autoplay turned on while `go infinite` runs: its answer is used, not thrown away
    const run = (more = {}, cfg = {}) => { const p = panel(cfg, {...more, state: {search_active: true, search_multipv_set: 1, ...more.state}}).set('qs_autoplay', true); return [p.did(/^(send_engine_uci|abandon)/).join(), p.st.last_eval.fen, p.pushed?.autoplay]; };
    eq('WIRE-TOGGLE: Autoplay on mid-search on our turn stops the search for its move', run(), ['send_engine_uci stop', 'P w', true]);
    eq('WIRE-TOGGLE: ...not on theirs, on a native host, with nothing running or before any position', [run({state: {last_eval: {fen: 'P b'}}}), run({remote: true}), run({state: {search_active: false}}), run({state: {last_eval: {fen: ''}}})].map(r => r[0]), Array(4).fill('abandon_search'));
    eq('WIRE-TOGGLE: ...nor when that search is narrower than Humanize needs: it is asked again', run({state: {search_multipv_set: 1, effective_multipv: () => 20}}), ['abandon_search', '', true]);
    const off = panel({autoplay: true}, {state: {search_active: true}}).set('qs_autoplay', false); ok('WIRE-TOGGLE: ...and not when it is turned off', off.did(/^send_engine_uci/).length === 0 && off.did(/^abandon/).length === 1, off.log);
}
// ---- a change on the Settings page is read as the settings are at boot ----
{
    const L = panel({premove_plies: 2, grind_max_games: 0, forced_lines: 0, pv_walk_limit: 5, playstyle: 'quiet', rodent_personality: 'X'});
    L.live({premove_plies: 99, grind_max_games: -4, forced_lines: 12, compute_time: 3, pv_walk_limit: 0, playstyle: 'bogus', rodent_personality: ''});
    eq('LIVE: a value past its limits is held to them, and an unknown one is the default', ['premove_plies', 'grind_max_games', 'forced_lines', 'compute_time', 'pv_walk_limit', 'playstyle', 'rodent_personality'].map(k => L.st.config[k]), [5, 0, 5, 50, 5, 'balanced', '---']);
    const known = L.fns.read_config(), live_keys = liveKeys();
    eq('LIVE: every live setting is one that is read at boot (the hotkeys are read at each key press)', live_keys.filter(k => !(k in known)), ['hotkeys']);
}
// ---- the turn switch, the bot row, Detect ----
{
    const P = panel(), sw = P.el('qs_turn_switch'); const n = (f) => { P.log.length = 0; const e = f(); return [P.did(/^flipTurn/).length, !!e?.prevented]; };
    eq('WIRE-TURN: a click, Space and Enter flip the side to move, another key does not', [n(() => sw.click()), n(() => sw.fire('keydown', {key: ' '})), n(() => sw.fire('keydown', {key: 'Enter'})), n(() => sw.fire('keydown', {key: 'a'}))], [[1, false], [1, true], [1, true], [0, false]]);
    const game = P.el('qs_bot_game'); const opt = P.root.createElement('option'); opt.value = 'g1'; opt.textContent = 'Game one'; game.add(opt); P.set('qs_bot_game', 'g1');
    eq('WIRE-BOT: the game is stored and named in full', [P.st.config.bot_trick_game, P.stored('bot_trick_game'), game.title], ['g1', 'g1', 'Game one']);
    const pressed = ['qs_bot_play', 'qs_bot_draw', 'qs_variant_detect'].map(i => { P.log.length = 0; P.el(i).click(); return P.log.join(); });
    eq('WIRE-BOT: the two bot buttons and Detect start their own job', pressed, ['run_bot_trick mate', 'run_bot_trick draw', 'detect_variant_clicked #qs_variant_detect']);
}
// ---- engine and variant ----
{
    const pick = (cfg, id, v, more) => { const p = panel(cfg, more).set(id, v); return p; };
    const P = pick({}, 'qs_engine', 'cloud-stockfish-online'), r = P.reloaded;
    eq('WIRE-ENGINE: a new engine is stored before the reload, with its search mode', [JSON.parse(r.engine), P.st.config.search_mode, P.el('qs_search_mode').value, P.el('qs_engine').title], ['cloud-stockfish-online', 'depth', 'depth', 'SF 17.1 (online)']);
    const order = P.did(/^(fourpc|stop_current|reload)/); eq('WIRE-ENGINE: 4PC remembers the old engine and the old process is freed first', order, ['fourpc_remember_engine cloud-stockfish-online', 'stop_current_engine', 'reload']);
    ok('WIRE-ENGINE: ...before the new one is stored', P.stopped && !('engine' in P.stopped), P.stopped);
    const kept = (v, e) => pick({variant: v}, 'qs_engine', e).stored('variant');
    eq('WIRE-ENGINE: a variant the new engine cannot play goes back to chess, one it can stays', [kept('atomic', 'sf19-native'), kept('fischerandom', 'sf19-native'), kept('atomic', 'fairy-native'), ...['maia', 'maia2', 'maia3', 'elite-leela'].map(e => kept('fischerandom', e))],
        ['chess', undefined, undefined, 'chess', 'chess', 'chess', 'chess']);
    const V = pick({}, 'qs_variant', 'atomic'); eq('WIRE-ENGINE: a variant goes through the same path as Detect', [V.log, V.store], [['own_variant_pick false', 'apply_detected_variant atomic'], {}]);
    const open = panel({engine: 'fairy-native', variant: 'fischerandom'}); ok('WIRE-ENGINE: both menus open on the stored values, the engine named in full', open.el('qs_engine').value === 'fairy-native' && open.el('qs_engine').title.length > 3 && open.el('qs_variant').value === 'fischerandom');
    // which rows an engine has
    const rows = e => { const p = panel({engine: e}); return ['qs_elo_row', 'qs_variant_row', 'qs_maia3_row', 'qs_maia_opp_row', 'qs_maia2_oppo_row', 'qs_fourpc_mode_row'].filter(i => shows(p, i)).map(i => i.slice(3, -4)).join(); };
    eq('WIRE-ROWS: each engine shows the rows it has', Object.fromEntries(['stockfish-19-nnue', 'fairy-native', 'cloud-chessapi', 'maia', 'maia2', 'maia3', 'elite-leela', 'tetrarch-native'].map(e => [e, rows(e)])),
        {'stockfish-19-nnue': 'elo,variant', 'fairy-native': 'elo,variant', 'cloud-chessapi': 'variant', maia: '', maia2: 'maia3,maia_opp,maia2_oppo', maia3: 'maia3,maia_opp', 'elite-leela': '', 'tetrarch-native': 'fourpc_mode'});
    const vars = e => panel({engine: e}).root.querySelectorAll('#qs_variant option').filter(o => !o.hidden).map(o => o.value);
    ok('WIRE-ROWS: a Fairy engine offers every variant, the others chess and Chess960', vars('stockfish-19-nnue').sort().join() === 'chess,fischerandom' && vars('fairy-native').length > 5, [vars('stockfish-19-nnue'), vars('fairy-native')]);
}
// ---- the Maia rows ----
{
    const uci = p => p.did(/^send_engine_uci/).map(l => l.replace('send_engine_uci setoption name ', ''));
    const A = panel({engine: 'maia3'}), sl = A.el('qs_maia3_elo'), start = [sl.value, A.el('qs_maia3_val').textContent]; A.set('qs_maia3_elo', '1900', 'input'); const drag = [A.el('qs_maia3_val').textContent, A.st.config.maia3_elo]; A.set('qs_maia3_elo', '1900');
    eq('WIRE-MAIA: the rating slider opens on the stored rating, follows the drag, and applies on release', [start, drag, A.st.config.maia3_elo, A.stored('maia3_elo'), A.pushed.maia3_elo, A.did(/^abandon/).length, A.st.last_eval.fen], [['1500', 1500], ['1900', 1500], 1900, 1900, 1900, 1, '']);
    const B = panel({engine: 'maia2'}).set('qs_maia3_elo', '1900');
    eq('WIRE-MAIA: Maia-3 plays both sides at it, Maia-2 only ours, and the next search sends the pair again', [uci(A), uci(B), A.st.search_maia2_elos_set, B.st.search_maia2_elos_set], [['SelfElo value 1900', 'OppoElo value 1900'], ['SelfElo value 1900'], null, null]);
    const btn = p => p.el('qs_maia_opp').querySelectorAll('button[data-v]'), pressed = e => btn(panel({engine: e})).map(b => b.getAttribute('aria-pressed')).join();
    const press = (e, i) => { const p = panel({engine: e}); p.log.length = 0; btn(p)[i].click(); return [p.log, p.reloaded && JSON.parse(p.reloaded.engine)]; };
    eq('WIRE-MAIA: Same is Maia-3, Theirs is Maia-2; the old net is freed and the choice stored before the reload', [pressed('maia3'), pressed('maia2'), press('maia3', 1), press('maia2', 0), press('maia2', 1)],
        ['true,false', 'false,true', [['stop_current_engine', 'reload'], 'maia2'], [['stop_current_engine', 'reload'], 'maia3'], [[], null]]);
    const O = panel({engine: 'maia2'}), box = O.el('qs_maia2_oppo'), from = [box.value, O.el('qs_maia2_oppo_src').textContent]; O.set('qs_maia2_oppo', '1840');
    ok('WIRE-MAIA: a panel opened after the page gave a rating says so', panel({engine: 'maia2'}, {state: {maia2_oppo_from_page: true}}).el('qs_maia2_oppo_src').textContent === 'Read from the page');
    eq('WIRE-MAIA: the opponent box opens on its rating and says where it comes from; a typed one is rounded, stored and sent', [from, box.value, O.stored('maia2_oppo_elo'), O.pushed.maia2_oppo_elo, uci(O)], [['1600', 'Used if the page shows none'], '1850', 1850, 1850, ['OppoElo value 1850']]);
}
// ---- Elo, Memory label, sliders ----
{
    const E = panel({elo: 1500}), stops = E.fns.elo_stops('stockfish-19-nnue'), el = E.el('qs_elo'), at = stops[+el.value];
    const lbl = v => { E.set('qs_elo', v, 'input'); return E.el('qs_elo_val').textContent; };
    ok('WIRE-ELO: the slider opens on the stop nearest the stored Elo', Math.abs(at - 1500) <= 25 && el.max === String(stops.length - 1), [at, el.max]);
    eq('WIRE-ELO: the label follows the drag and nothing is stored yet', [lbl(0), lbl(3), lbl(stops.length - 1), E.stored('elo')], ['Off / Full strength', stops[3], `${stops[stops.length - 2]}+ / Full strength`, undefined]);
    E.set('qs_elo', 3); eq('WIRE-ELO: on release the Elo is stored, and the panel is not built again for it', [E.stored('elo'), E.reloaded ?? null], [stops[3], null]);
    const M = panel(), painted = M.did(/^paint_memory_label/).length; M.set('qs_memory', '128', 'input');
    eq('WIRE-RANGE: the Memory label is painted at the start and while dragging', [painted, M.did(/^paint_memory_label/).length], [1, 1]);
    const R = panel({memory: 2064}), fill = R.el('qs_memory').style['--fill']; R.set('qs_memory', '32', 'input');
    eq('WIRE-RANGE: every slider is filled up to its value, at the start and while dragging', [fill, R.el('qs_memory').style['--fill'], R.root.querySelectorAll('input[type=range]').every(r => r.style['--fill'])], ['50%', '0%', true]);
}
// ---- panel style, tablebase display, playstyle, 4PC mode ----
{
    const P = panel(), op = [P.el('qs_opacity').value, P.el('qs_opacity_val').textContent, P.el('qs_dock').value]; P.set('qs_opacity', '55', 'input'); const drag = [P.el('qs_opacity_val').textContent, P.log.length]; P.set('qs_opacity', '55'); const sent = [...P.log]; P.set('qs_dock', 'right');
    eq('WIRE-STYLE: opacity and dock open on the panel\'s own style and are sent on change', [op, drag, sent, P.log], [['80', '80', 'left'], ['55', 0], ['send_panel_style {"opacity":55}'], ['send_panel_style {"dock":"right"}']]);
    const hid = p => [shows(p, 'qs_opacity_row'), shows(p, 'qs_dock_row')];
    eq('WIRE-STYLE: both rows are for the in-page panel only; no dock is free', [hid(P), hid(panel({}, {state: {IS_CONTENT_SCRIPT: false}})), panel({}, {style: {}}).el('qs_dock').value, panel({}, {style: {}}).el('qs_opacity').value], [[true, true], [false, false], 'free', '100']);
    const T = panel({tablebase_show: 'engine'}), was = [T.el('qs_tb_show').value, shows(T, 'qs_tb_show_row'), shows(panel({tablebase: false}), 'qs_tb_show_row')]; T.set('qs_tb_show', 'tablebase'); const did = [T.st.config.tablebase_show, T.stored('tablebase_show'), T.pushed.tablebase_show, T.did(/^(draw_moves|update_evaluation)/)];
    eq('WIRE-TB: the tablebase display opens on its value, is stored, pushed and repainted', [was, did], [['engine', true, false], ['tablebase', 'tablebase', 'tablebase', ['draw_moves', 'update_evaluation LINE']]]);
    const S = panel({playstyle: 'quiet'}), style = v => { S.set('qs_playstyle', v); return [S.st.config.playstyle, S.stored('playstyle'), S.pushed.playstyle, S.did(/^search_again/).length]; }, first = [S.el('qs_playstyle').value, panel({playstyle: ''}).el('qs_playstyle').value, panel().did(/^update_playstyle_row/).length];
    eq('WIRE-STYLE: the playstyle opens on its value, is stored and pushed', [first, style('fighter')], [['quiet', 'balanced', 1], ['fighter', 'fighter', 'fighter', 0]]);
    const wide = panel(); wide.st.effective_multipv = () => (wide.st.config.playstyle === 'balanced' ? 1 : 2); wide.set('qs_playstyle', 'quiet');
    ok('WIRE-STYLE: a style that needs a second line searches again', wide.did(/^search_again/).length === 1, wide.log);
    const Q = panel({engine: 'tetrarch-native'}), m0 = [Q.el('qs_fourpc_mode').value, panel({fourpc_mode: ''}).el('qs_fourpc_mode').value]; Q.set('qs_fourpc_mode', 'teams');
    eq('WIRE-4PC: the mode opens on its value, is stored and pushed, and the same board is analysed again', [m0, Q.st.config.fourpc_mode, Q.stored('fourpc_mode'), Q.pushed.fourpc_mode, Q.did(/^fourpc_forget/).length], [['ffa', 'auto'], 'teams', 'teams', 'teams', 1]);
}

// ---- messages from the page ----
{
    const MSG = ['on_panel_message', 'show_move_dropped', 'note_page_clocks', 'MOVE_DROPPED_HOLD_MS'];
    const send = async (msg, over = {}, sender = {}) => { const st = {log: [], config: {engine: 'x'}, PANEL_BOOTED: true, MY_TAB_ID: 7, last_clocks: null, game_max_clock_s: 100, idle_hold_until: 0, last_pos: {moves: ''}, last_eval: {fen: 'P w'},
        clearTimeout: t => st.log.push('clearTimeout ' + t), i18n: (k, d, v) => k + ':' + (v?.user ?? ''), resolve_click_tab: id => Promise.resolve(id), chrome: {runtime: {sendMessage: m => { st.log.push('worker ' + JSON.stringify(m)); return over.worker ? over.worker() : Promise.resolve({}); }}}, console: {warn: (...a) => st.log.push('warn ' + a.join(' ')), log() {}}, Date: {now: () => 50000}, ...over.state};
        const out = world(MSG, st).on_panel_message(msg, sender); let settled; try { settled = await out; } catch (e) { settled = 'REJECTED'; } return {st, log: st.log, out, settled}; };
    part('MSG', async () => {
        const quiet = async (...a) => (await send(...a)).log;
        eq('MSG: a closed panel and another tab\'s message do nothing', [await quiet({pullConfig: true}, {state: {PANEL_BOOTED: false}}), await quiet({pullConfig: true}, {}, {tab: {id: 8}}), await quiet({pullConfig: true}, {}, {tab: {id: 7}}), await quiet({pullConfig: true})], [[], [], ['push_config'], ['push_config']]);
        const D = await send({moveDropped: {reason: 'r'}, pullConfig: true}); ok('MSG: a dropped move is explained and ends there', D.log.length > 0 && !D.log.includes('push_config'), D.log);
        eq('MSG: a message it does not know does nothing', await quiet({hello: true}), []);
        eq('MSG: a failed resign, the drawn arrows and a streaming opponent each go to their own part', [await quiet({gameActionFailed: true, reason: 'r'}), await quiet({userArrows: []}), await quiet({streamerNotice: true, username: 'u'})], [['resign_gave_up r'], ['set_user_arrows []'], ['set_idle_reason panel.msg.opp_streaming:u']]);
        const F = await send({fenresponse: true, dom: 'D', puzzlePage: 'pp', fourPCPage: '4p', trapDoorPage: 'td', clocks: {mine: 180, theirs: 170}, opponent: 'opp'});
        eq('MSG: a position reply notes the clock and is adopted, and only then the opponent is looked up (a new game forgets the last one)', [F.st.last_clocks, F.st.game_max_clock_s, F.log],
            [{mine: 180, theirs: 170, at: 50000}, 180, ['sync_puzzle_mode_to_page pp', 'sync_fourpc_engine_to_page 4p', 'sync_trapdoor_to_page td 4p', 'maia2_oppo_page_gone', 'adopt_pushed_position {"fenresponse":true,"dom":"D","puzzlePage":"pp","fourPCPage":"4p","trapDoorPage":"td","clocks":{"mine":180,"theirs":170},"opponent":"opp"}', 'maybe_opponent_prep opp']]);
        eq('MSG: the opponent is looked up when the position is not adopted too', (await quiet({fenresponse: true, dom: 'no', opponent: 'opp'})).at(-1), 'maybe_opponent_prep opp');
        const base = await send({fenresponse: true, dom: 'no', clocks: {mine: 60}}); ok('MSG: a page with no board is not adopted, and the longest clock seen stays', !/adopt_/.test(base.log.join()) && base.st.game_max_clock_s === 100 && !/opponent_prep/.test(base.log.join()), base.log);
        const elo = async (engine, oppRating) => (await quiet({fenresponse: true, dom: 'no', oppRating}, {state: {config: {engine}}})).filter(l => /maia2/.test(l)).join();
        eq('MSG: the page\'s rating is for Maia-2 only, and is not stored', [await elo('maia2', 1700), await elo('maia2', 0), await elo('maia3', 1700)], ['set_maia2_oppo 1700 false', 'maia2_oppo_page_gone', 'maia2_oppo_page_gone']);
        const clock = async (at, clocks) => (await send({fenresponse: true, dom: 'no', clocks}, {state: {last_clocks: at == null ? null : {mine: 9, at}}})).st.last_clocks;
        eq('MSG: one push without a clock keeps the last clock, a stale one is dropped after 3 s', [await clock(47000), await clock(46999), await clock(null)], [{mine: 9, at: 47000}, null, null]);
        const who = {tab: {id: 7}, documentId: 'doc'};
        eq('MSG: warming goes to the worker with the tab and page; the Python backend needs none', [await quiet({warm: true}, {}, who), await quiet({warm: true, backend: 'py'}, {}, who)], [['worker {"cdpWarm":true,"tabId":7,"docId":"doc"}'], []]);
        const lost = () => Promise.reject(new Error('gone')), refused = () => Promise.resolve({error: 'no'});
        eq('MSG: a worker that refuses or is gone never rejects into the page', [(await send({warm: true}, {worker: refused}, who)).log.at(-1), (await send({warm: true}, {worker: lost}, who)).settled, (await send({hover: true, legs: 1}, {worker: lost}, who)).settled], ['warn CDP warm failed: no', undefined, undefined]);
        eq('MSG: a hover goes to the worker for the game tab, not with the Python backend', [await quiet({hover: true, legs: [1], rect: 2}, {}, who), await quiet({hover: true, backend: 'py'}, {}, who)], [['worker {"cdpHover":true,"tabId":7,"legs":[1],"rect":2}'], []]);
        const click = {dispatch_click_event: (...a) => Promise.resolve(['C', ...a]), dispatch_drag_event: (...a) => Promise.resolve(['D', ...a])};
        eq('MSG: a click and a drag are awaited by the page, with every coordinate', [(await send({click: true, x: 1, y: 2, travelMs: 3, sentAt: 4, backend: 'b', through: 't'}, {state: click}, who)).settled, (await send({drag: true, x1: 1, y1: 2, x2: 3, y2: 4, travelMs: 5, backend: 'b', through: 't'}, {state: click}, who)).settled],
            [['C', 1, 2, 7, 3, 4, 'b', 't'], ['D', 1, 2, 3, 4, 7, 5, 'b', 't']]);
    });
}
// ---- whose turn it is, and what the opponent spent ----
{
    const turn = (over, fen = 'B w') => { const st = {turn_override: null, turn_detected_prev: 'w', turn_detected_board: 'B', flip_fen_turn: f => 'B b', is_legal_position: () => true, ...over}; const r = world(['apply_turn_override'], st).apply_turn_override({fen, startFen: 'S', moves: 'm'}); turn.seen = [st.turn_detected_prev, st.turn_detected_board].join(); return [r.fen, r.startFen, r.moves, st.turn_override]; };
    eq('TURN: a hand-set side holds on the same board and drops the move list that contradicts it', [turn({}), turn({turn_override: 'b'}), turn({turn_override: 'w'})], [['B w', 'S', 'm', null], ['B b', 'B b', '', 'b'], ['B w', 'S', 'm', 'w']]);
    eq('TURN: it ends on the next position, and when the flipped board is not legal', [turn({turn_override: 'b'}, 'C w'), turn({turn_override: 'b', is_legal_position: () => false})], [['C w', 'S', 'm', null], ['B w', 'S', 'm', null]]);
    turn({}, 'C b'); eq('TURN: what the page showed is remembered, so the next push can tell a new position', turn.seen, 'b,C');
    const spend = (over, fen = 'new w') => { const st = {spend_noted_fen: 'old w', opp_clock_mark: null, last_clocks: null, opp_spend: 'was', opp_turn_at: 0, our_turn_at: 0, our_side: () => 'white', Date: {now: () => 90000}, ...over}; world(['note_opponent_spend'], st).note_opponent_spend(fen); return [st.opp_spend, st.opp_clock_mark, st.opp_turn_at, st.our_turn_at]; };
    eq('SPEND: their last think is mark minus clock plus increment, never negative', [spend({opp_clock_mark: 100, last_clocks: {theirs: 92, increment: 2}}), spend({opp_clock_mark: 100, last_clocks: {theirs: 120, increment: 0}})], [[10, 92, 0, 90000], [0, 120, 0, 90000]]);
    eq('SPEND: without an increment it is the wall clock; without a clock it is unknown', [spend({opp_clock_mark: 100, last_clocks: {theirs: 92}, opp_turn_at: 85000}), spend({})], [[5, 92, 0, 90000], [null, null, 0, 90000]]);
    eq('SPEND: on their turn the wait starts and the first clock is marked once; the same position changes nothing', [spend({last_clocks: {theirs: 92}}, 'new b'), spend({opp_clock_mark: 100, last_clocks: {theirs: 92}}, 'new b'), spend({spend_noted_fen: 'new w', last_clocks: {theirs: 92}})], [['was', 92, 90000, 0], ['was', 100, 90000, 0], ['was', null, 0, 0]]);
    const after = {opp_spend: 5, opp_clock_mark: 90, last_our_eval: 30, opp_turn_at: 7, spend_noted_fen: 'start'}; world(['forget_opponent_pace'], after).forget_opponent_pace();
    eq('SPEND: a new game from the same position is noted again', [after.opp_spend, after.opp_clock_mark, after.last_our_eval, after.opp_turn_at, after.spend_noted_fen], [null, null, null, 0, '']);
}
// ---- a new position: the paint, the clicks, the fresh game, the countdown ----
{
    const go = (name, state, ...args) => { const st = {log: [], config: {}, ...state}; const r = world([name, 'forget_book', 'forget_opponent_pace', 'graded_game', 'reset_game_grades'], st)[name](...args); return {st, log: st.log, r}; };
    const paint = (config, board) => go('paint_new_position', {config, board: board ?? {position(f) { B.push(f); }}}, 'F').log, B = [];
    eq('POS: a new position gives the board back from 4PC, then clears the arrows and the page badge', [paint({class_on_board: true}), paint({}), B], [['hide_4pc_board', 'clear_annotations', 'send_to_active_tab {"clearMoveClass":true}'], ['hide_4pc_board', 'clear_annotations'], ['F', 'F']]);
    eq('POS: a board that is not built yet does not stop the position', go('paint_new_position', {board: null}, 'F').log, ['hide_4pc_board']);
    const sent = [], warm = cfg => { sent.length = 0; const st = {config: {autoplay: true, ...cfg}, clicker_warmed: false, chrome: {runtime: {sendMessage: m => sent.push(m)}}}; const f = world(['warm_click_path'], st).warm_click_path; f(); f(); return sent.length; };
    eq('POS: Autoplay warms the click path once per panel; modes that never click do not', [warm({}), sent, warm({autoplay: false}), warm({help_mode: true}), warm({manual_mode: true}), warm({python_autoplay_backend: 'py'})], [1, sent, 0, 0, 0, 0]);
    const G = go('reset_for_new_game', {last_logged_class: ['best'], last_pos_eval: {fen: 'L'}, opp_alert_armed: {}, opp_spend: 5, opp_clock_mark: 5, last_our_eval: 5, opp_turn_at: 5, explorer_out_of_book: true, explorer_data: 5, explorer_empty_streak: 5, last_clocks: {mine: 60}, game_max_clock_s: 900, eval_history: ['h'], eval_history_game: 'g', eval_history_side: 's', eval_seen: [1], ply_facts: [1]});
    const {opp_spend, opp_clock_mark, last_our_eval, opp_turn_at, explorer_out_of_book, explorer_data, explorer_empty_streak, game_max_clock_s, eval_history, eval_seen, ply_facts} = G.st;
    eq('POS: a new game forgets the old clock, book and eval history, after the stats took them', [[opp_spend, opp_clock_mark, last_our_eval, opp_turn_at], [explorer_out_of_book, explorer_data, explorer_empty_streak], game_max_clock_s, [eval_history, eval_seen, ply_facts], G.log],
        [[null, null, null, 0], [false, null, 0], 60, [[], [], []], ['reset_opponent_prep', 'reset_end_game', 'session_note_game ["h"] g s']]);
    eq('POS: ...and the last game\'s position is not what the opponent alert compares with', [G.st.last_pos_eval, G.st.opp_alert_armed], [null, null]);
    eq('POS: ...nor do its verdicts keep the same ones of the next game out of the console', G.st.last_logged_class, []);
    const count = (cfg, est = {ms: 2000, source: 'S'}) => go('start_move_countdown', {config: {autoplay: true, ...cfg}, search_start: 1000, humanize_roll: null, roll_humanize_category: f => ({category: 'roll ' + f})}, 'F', est).log;
    eq('POS: the countdown runs to the estimated move, with the Humanize roll; not in a mode that does not move', [count({}), count({humanize: true}), count({}, null), ...['help_mode', 'puzzle_mode', 'manual_mode'].map(m => count({[m]: true})), count({autoplay: false})], [['set_move_countdown 3000 S null'], ['set_move_countdown 3000 S roll F'], [], [], [], [], []]);
    const timers = [], P = {log: [], config: {}, puzzle_deferred: null, puzzle_defer_timer: 'old', puzzle_answered: null, PUZZLE_LOOKUP_WAIT_MS: 1500, puzzle_key: f => 'k' + f, console: {warn() {}}, setTimeout: (f, ms) => { timers.push([f, ms]); return 'new'; }, clearTimeout: t => P.log.push('clear ' + t)};
    const defer = world(['defer_for_puzzle_database'], P).defer_for_puzzle_database, first = [...(defer({fen: 'F', startFen: 'S', moves: 'm', push_key: 'K'}, false), P.log)]; P.log.length = 0; defer({fen: 'F', startFen: 'S', moves: 'm', push_key: 'K'}, true); const again = [...P.log]; P.log.length = 0; timers[0][0]();
    eq('POS: the puzzle database gets its wait once; then the search goes on without it', [first, again, timers.map(t => t[1]), P.puzzle_deferred, P.puzzle_defer_timer, P.puzzle_answered, P.log], [['abandon_search', 'toggle_calculating true', 'clear old'], ['abandon_search', 'toggle_calculating true'], [1500], {fen: 'F', startFen: 'S', moves: 'm', push_key: 'K'}, 'new', 'kF', ['release_deferred_search F']]);
}
// ---- how long a search may take ----
{
    const size = (over = {}, our_turn = true) => { const st = {log: [], config: {compute_time: 300, autoplay: true, variant: 'chess', ...over.config}, MOVE_MARGIN: 100, HZ_LOW_CLOCK_SEARCH_MS: 60, FIRST_MOVE_SEARCH_MS: 250, TIME_TROUBLE_SEARCH_MS: 120, paced_move_target_ms: () => over.pace ?? null, humanize_presearch_ms: () => over.hz ?? null, pace_search_cap_ms: () => over.cap ?? 5000, hz_clock_rail: () => over.rail ?? Number.MAX_VALUE,
        hz_search_ms: (ms, f, cap) => Math.min(ms, cap), clock_aware: () => !!over.clock, first_move: () => !!over.first, in_time_trouble: () => !!over.trouble, Chess: function () { this.moves = () => Array(over.moves ?? 20); }}; const r = world(['size_search'], st).size_search('F', our_turn); size.total = r.total; return [r.movetime, r.depth_ceiling]; };
    const total = (over) => (size(over), size.total);
    eq('SIZE: the countdown gets the whole move from the same draw: nothing, Humanize, no clock left, Clock Mode, Mirror Time', [total({}), total({hz: 500}), total({pace: {ms: 0}}), total({pace: {ms: 800}}), total({pace: {ms: 800}, config: {mirror_mode: true}})],
        [null, {ms: 500, source: 'Humanize'}, null, {ms: 800, source: 'Clock Mode'}, {ms: 800, source: 'Mirror Time'}]);
    let draws = 0; size({hz: 500}); world(['size_search'], {log: [], config: {compute_time: 300}, MOVE_MARGIN: 100, paced_move_target_ms: () => null, humanize_presearch_ms: () => { draws++; return 500; }, clock_aware: () => false, in_time_trouble: () => false, Chess: function () { this.moves = () => []; }}).size_search('F', false);
    eq('SIZE: ...one draw per move', draws, 1);
    eq('SIZE: the plain search is the set time; a pace or a Humanize think makes it longer, never shorter', [size(), size({pace: {ms: 2100}}), size({pace: {ms: 200}}), size({hz: 1600}), size({hz: 100})], [[300, null], [2000, 4900], [300, 4900], [1500, null], [300, null]]);
    eq('SIZE: on a low clock the pace is the limit, and never under 50 ms', [size({pace: {ms: 220, lowClock: true}}), size({pace: {ms: 90, lowClock: true}})], [[120, 4900], [50, 4900]]);
    eq('SIZE: the clock caps our own move only, and is the ceiling of a depth search', [size({pace: {ms: 9000}, cap: 2000}), size({pace: {ms: 9000}, cap: 2000}, false), size({hz: 9000, rail: 2000}), size({hz: 9000, rail: 2000}, false), size({hz: 9000, rail: 2000, config: {manual_mode: true}}), size({pace: {ms: 9000}, cap: 2000, config: {puzzle_mode: true}})],
        [[2000, 1900], [8900, null], [2000, 1900], [8900, null], [8900, null], [8900, null]]);
    eq('SIZE: the first move and a forced move are short, time trouble beats both', [size({first: true, config: {humanize: true, compute_time: 900}}), size({first: true, config: {compute_time: 900}}), size({moves: 1, hz: 4000}), size({trouble: true}), size({trouble: true, pace: {ms: 4000}}), size({first: true, config: {humanize: true}, hz: 9000, rail: 2000})], [[250, null], [900, null], [300, null], [120, null], [120, 4900], [250, 250]]);
    const lim = (config = {}, s = {}, over = {}) => { const st = {config: {autoplay: true, ...config}, TRAPDOOR_ENGINES: ['trapdoor-native'], NATIVE_MAX_RT: 120000, REMOTE_HTTP_MAX_RT: 25000, uses_native: () => !!over.native, uses_cloud: () => !!over.cloud, searching_by_depth: () => !!over.depth, in_time_trouble: () => !!over.trouble, analysisLimit: () => over.limit ?? null}; const r = world(['remote_search_limits'], st).remote_search_limits({our_turn: true, movetime: 300, depth_ceiling: null, want_multipv: 1, ...s}); return [r.rt, r.limit_depth, r.limit_nodes]; };
    eq('LIMIT: our move gets its time; Help, Manual, no Autoplay and pondering get an hour', [lim(), lim({help_mode: true}), lim({manual_mode: true}), lim({autoplay: false}), lim({ponder: true}), lim({ponder: true}, {our_turn: false}), lim({}, {our_turn: false})].map(r => r[0]), [300, 3600000, 3600000, 3600000, 300, 3600000, 300]);
    eq('LIMIT: a native search and the HTTP engine are always capped', [lim({help_mode: true}, {}, {native: true}), lim({help_mode: true}, {want_multipv: 3}, {native: true}), lim({engine: 'remote', help_mode: true}, {movetime: 90000})].map(r => r[0]), [120000, 300, 25000]);
    eq('LIMIT: the Trap Door host streams all its lines, so several of them do not shorten an open search', [lim({engine: 'trapdoor-native', help_mode: true}, {want_multipv: 3}, {native: true}), lim({engine: 'trapdoor-native', help_mode: true}, {want_multipv: 3}, {native: true, depth: true}), lim({engine: 'trapdoor-native'}, {want_multipv: 3}, {native: true})].map(r => r[0]), [120000, 120000, 300]);
    eq('LIMIT: an Analysis Limit replaces the hour: time as typed, depth and nodes under a ceiling', [lim({help_mode: true, analysis_limit_mode: 'time'}, {}, {limit: 5000}), lim({help_mode: true, analysis_limit_mode: 'depth'}, {}, {limit: 22}), lim({help_mode: true, analysis_limit_mode: 'nodes'}, {}, {limit: 900, native: true})], [[5000, null, null], [3600000, 22, null], [60000, null, 900]]);
    eq('LIMIT: by depth the time is only the ceiling, except in time trouble and on a cloud engine', [lim({}, {}, {depth: true, native: true}), lim({}, {depth_ceiling: 2000}, {depth: true, native: true}), lim({engine: 'remote'}, {}, {depth: true}), lim({}, {}, {depth: true, trouble: true}), lim({}, {}, {depth: true, cloud: true})].map(r => r[0]), [120000, 2000, 25000, 300, 300]);
    const wasm = (config = {}, over = {}, s = {}) => { const st = {log: [], config: {autoplay: true, compute_depth: 15, ...config}, analysis_go_args: () => over.limit, searching_by_depth: () => !!over.depth, in_time_trouble: () => !!over.trouble}; world(['send_wasm_go', 'no_move_owed'], st).send_wasm_go({our_turn: true, movetime: 300, depth_ceiling: null, ...s}); return st.log.join('|').replace(/send_engine_uci /g, ''); };
    eq('LIMIT: the same rules as a WASM go', [wasm(), wasm({help_mode: true}), wasm({manual_mode: true}, {limit: 'nodes 900'}), wasm({ponder: true}, {}, {our_turn: false}), wasm({ponder: true}), wasm({}, {depth: true}), wasm({}, {depth: true}, {depth_ceiling: 2000}), wasm({}, {depth: true, trouble: true}, {movetime: 120})],
        ['go movetime 300', 'go infinite', 'go nodes 900', 'go infinite', 'go movetime 300', 'go depth 15', 'go depth 15 movetime 2000', 'go movetime 120']);
    // the limit in force, on the real functions: 30 s for a look at a board while nothing is stored, and nothing else is cut
    const GO = ['send_wasm_go', 'no_move_owed', 'analysis_go_args', 'analysis_limit_position', 'analysisLimit', 'NO_LIMIT'];
    const look = (config = {}, our_turn = true) => { const st = {log: [], config: {engine: 'stockfish-19-nnue', autoplay: false, analysis_limit_mode: 'time', analysis_limit: null, ...config}, MephistoConfig: {engineDefaults}, searching_by_depth: () => false, in_time_trouble: () => false}; world(GO, st).send_wasm_go({our_turn, movetime: 300}); return st.log.join().replace('send_engine_uci go ', ''); };
    eq('LIMIT: with none stored a look at a board ends after 30 s; pondering, Manual Mode, a unit of plies or nodes and Autoplay stay as they were',
        [look(), look({autoplay: true, help_mode: true}), look({autoplay: true, ponder: true}, false), look({manual_mode: true}), look({autoplay: true, manual_mode: true}), look({analysis_limit_mode: 'depth'}), look({analysis_limit_mode: 'nodes'}), look({autoplay: true})],
        ['movetime 30000', 'movetime 30000', 'infinite', 'infinite', 'infinite', 'infinite', 'infinite', 'movetime 300']);
    eq('LIMIT: ...and a stored value counts for all of them, No Limit too', [look({analysis_limit: 61}), look({analysis_limit: 5}), look({analysis_limit: 5, autoplay: true, ponder: true}, false), look({analysis_limit: 5, manual_mode: true}), look({analysis_limit: 22, analysis_limit_mode: 'depth'})],
        ['infinite', 'movetime 5000', 'movetime 5000', 'movetime 5000', 'depth 22']);
    const said = (config, ms, over = {}) => { const nps = {textContent: '700 NPS'}, st = {log: [], config: {engine: 'stockfish-19-nnue', autoplay: false, analysis_limit_mode: 'time', analysis_limit: null, ...config}, MephistoConfig: {engineDefaults}, open_search: {}, is_one_pass: () => false, limit_said: false, search_start: 0, Date: {now: () => ms}, i18n: (k, d, v) => d.replace('{time}', v?.time), set_text: (el, t, title) => { el.textContent = t; el.title = title; }, PANEL_ROOT: {getElementById: () => nps}, ...over}; world(['say_limit_reached', ...GO.slice(3)], st).say_limit_reached(); return nps.title ? `${nps.textContent} (${nps.title})` : nps.textContent; };
    eq('LIMIT: a search that ran out of time says so where its speed stood; one that ended by itself, or in depth, does not', [said({}, 30001), said({analysis_limit: 5}, 5000), said({}, 900), said({analysis_limit: 61}, 9e9), said({analysis_limit_mode: 'depth', analysis_limit: 5}, 9e9), said({}, 9e9, {open_search: null}), said({}, 9e9, {is_one_pass: () => true})],
        ['Stopped after 30s (Analysis Limit: 30s)', 'Stopped after 5s (Analysis Limit: 5s)', '700 NPS', '700 NPS', '700 NPS', '700 NPS', '700 NPS']);
}
// ---- the panel's buttons, and what Autoplay plays ----
{
    // run: each button reaches its own function (a stale markup may lack any of the ?. ones)
    const on = {}, hit = [], fns = ['open_on_lichess', 'reanalyse_shown_position', 'review_game', 'redetect_position', 'run_self_test', 'toggle_setup_fen', 'snap_position', 'snap_follow_toggle', 'flip_setup_position'];
    const c3 = vm.createContext({PANEL_ROOT: {getElementById: (id) => ({addEventListener: (t, f) => { on[`${id}:${t}`] = f; }})}, parseInt, last_eval: {fen: 'F'}, chrome: {runtime: {sendMessage: (m) => hit.push(JSON.stringify(m))}},
        copy_to_button: (id, text) => hit.push(`${id}=${text}`), analysis_text: () => 'A', current_pgn: () => 'P', panel_line_goto: (i) => hit.push('goto' + i), apply_setup_fen: () => hit.push('apply'), clear_setup_fen: () => hit.push('clear')});
    for (const n of fns) c3[n] = () => hit.push(n);
    vm.runInContext(declSrc(src, 'wire_panel_buttons') + '; wire_panel_buttons();', c3);
    const press = (id, ev) => { hit.length = 0; on[id]?.(ev); return hit.join(); }, key = (k) => ({key: k, preventDefault() {}});
    const got = [...['analyze', 'qs_reanalyse', 'qs_review', 'recheck', 'selftest', 'setupfen', 'snapfen', 'snap_follow', 'setup_fen_flip', 'copyfen', 'qs_copyanalysis', 'copypgn', 'config'].map(i => press(i + ':click')),
        press('panel-line:click', {target: {dataset: {idx: '3'}}}), press('panel-line:click', {target: {dataset: {}}}), press('setup_fen_input:keydown', key('Enter')), press('setup_fen_input:keydown', key('Escape')), press('setup_fen_input:keydown', key('a'))];
    ok('PLAY: every panel button reaches its own function',
       JSON.stringify(got) === JSON.stringify([...fns, 'copyfen=F', 'qs_copyanalysis=A', 'copypgn=P', '{"openOptions":true}', 'goto3', '', 'apply', 'clear', '']), got);
}
{
    // run: what is played, and whether Humanize is told it may not replace it
    const said = [], pick = (over) => { said.length = 0; const c4 = vm.createContext({console: {log: m => said.push(m), warn: (m, x) => said.push(m.match(/ignoring a (\w+)/)[1] + ' ' + x)}, config: {playstyle: 'solid'}, CONTEMPT_CP: 30, last_eval: {fen: 'F'}, premove_reply_playable: (f, m) => m !== 'bad',
            book_pick: () => null, tablebase_pick: () => null, playstyle_pick: b => b, contempt_pick: b => b, ...over});
        return vm.runInContext(declSrc(src, 'choose_move') + "; const r = choose_move('best'); r.played + ' ' + r.is_fact", c4); };
    const all = {tablebase_pick: () => 'tb', book_pick: () => 'book', contempt_pick: () => 'fight', playstyle_pick: () => 'style'};
    const got = [all, {...all, tablebase_pick: () => null}, {...all, tablebase_pick: () => 'bad', book_pick: () => 'bad'}, {playstyle_pick: () => 'style'}, {}, {...all, tablebase_pick: () => null, config: {puzzle_mode: true}}, {...all, tablebase_pick: () => 'best'}].map(pick);
    ok('PLAY: tablebase, then book, then contempt, then playstyle, then the engine; the first two are facts, also when they agree with it, and in Puzzle Mode only the tablebase has a say',
       got.join() === 'tb true,book true,fight false,style false,best false,best false,best true', got);
    const bad = () => 'bad', words = [all, {...all, tablebase_pick: () => null}, {contempt_pick: () => 'fight'}, {playstyle_pick: () => 'style'}, {book_pick: () => 'best'}, {tablebase_pick: bad, book_pick: bad, contempt_pick: bad, playstyle_pick: bad}].map(o => { pick(o); return said.join('|'); });
    eq('PLAY: the pick that wins is named once, and each one that cannot be played says so', words, ['Tablebase: playing tb over best (solved position)', 'Book: playing book over best (weighted random)',
        'Fighter (30cp): playing fight over best, which draws on the spot', 'Playstyle (solid): playing style over best', '', 'tablebase bad|book bad|fighter bad|playstyle bad']);
}
{
    // run each split-out function with a log of its calls; S answers every name the function asks for
    const run = (names, state, expr) => {
        const log = [], st = {...state};
        const S = new Proxy(st, {has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
            get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : (...a) => { log.push([k, ...a].map(x => typeof x === 'function' ? x() : typeof x === 'object' ? JSON.stringify(x) : x).join(' ')); })});
        new Function('S', 'log', `with (S) { ${decls(names)}; ${expr}; }`)(S, log);
        return {log, st};
    };
    const i18n = (k, d, v) => k.split('.').pop() + (v ? ':' + (v.side || v.move) : ''), quiet = {log() {}, warn() {}};
    const over = (turn, variant, mated) => run(['show_no_move'], {i18n, turn, config: {variant}, last_eval: {fen: 'F', lines: []}, color_name: x => x, is_one_pass: () => false,
        Chess: function () { this.isCheckmate = () => mated; }}, 'show_no_move(true)').log.join('|');
    const ends = [over('w', 'chess', true), over('b', 'chess', true), over('w', 'antichess', true), over('w', 'chess', false), over('b', 'antichess', false)];
    ok('PLAY: no move left: mate is won by the side that moved (by the mated side in antichess), and the countdown goes',
       ends.join() === ['checkmate|update_best_move wins:b', 'checkmate|update_best_move wins:w', 'checkmate|update_best_move wins:w', 'stalemate|update_best_move draw', 'stalemate|update_best_move wins:b']
           .map(x => `update_evaluation ${x}|clear_next_move_eta|toggle_calculating false`).join(), ends);
    const why = (cfg) => { const said = []; run(['AUTOPLAY_REFUSED', 'autoplay_refusal', 'say_why_not_autoplaying'], {i18n, config: cfg, console: {warn: (...a) => said.push(a.slice(0, 3).join(' '))}, last_eval: {fen: 'x w'}, our_side: () => 'white', premove_reply_playable: () => false,
        Chess: function () { this.get = () => null; }}, `say_why_not_autoplaying('Q@b5', autoplay_refusal('Q@b5'))`).log.forEach(l => said.push(l)); return said.join('|'); };
    const whys = [why({}), why({help_mode: true}), why({manual_mode: true}), why({simon_says_mode: true})];
    ok('PLAY: a mode that never autoplays names itself, and does not blame the move',
       /^Mephisto: NOT autoplaying Q@b5 -- premove_reply_playable said no\.\|set_idle_reason drop_by_hand:Q@b5$/.test(whys[0])
       && ['Help Mode', 'Manual Mode', 'Hand & Brain'].every((m, i) => whys[i + 1] === `Mephisto: NOT autoplaying Q@b5 -- ${m} is on`), whys);
    const box = {value: 'P'}, flip = run(['flip_setup_position'], {PANEL_ROOT: {getElementById: () => box}, setup_fen: null, setup_view: 'white', snap_flipped: false, rotate_fen_180: f => 'r' + f}, 'flip_setup_position()');
    ok('PLAY: flipping a read position turns the board, the view and the follow, and keeps the follow going',
       box.value === 'rP' && flip.st.setup_view === 'black' && flip.st.snap_flipped === true && flip.log.join() === 'apply_setup_fen true', [box, flip]);
    const again = (setup_fen) => run(['reanalyse_shown_position'], {setup_fen, last_eval: {fen: 'L'}, last_pos: {startFen: 'S', moves: 'm'}, analysed_push_key: 'K', tablebase_data: 'old'}, 'reanalyse_shown_position()');
    const live = again(null), held = again('H');
    ok('PLAY: Re-analyse drops the old search and the old tablebase answer, then asks for the same position',
       live.log.join() === 'abandon_search,on_new_pos L S m K' && held.log.join() === 'abandon_search,on_new_pos H H  null' && live.st.tablebase_data === null && live.st.last_eval.fen === '', [live, held]);
    const wasm = (s, set = {}) => run(['start_wasm_search', 'wasm_hash_mb', 'no_move_owed'], {away_ms: () => 0, AWAY_PAUSE_MS: 10000, config: {engine: 'x', threads: 4, memory: 1024}, is_one_pass: () => false, search_threads_set: 1, search_hash_set: 64, search_multipv_set: 1, search_active: false, ...set},
        `start_wasm_search(${JSON.stringify({startFen: 'S', our_turn: true, want_multipv: 2, ...s})})`).log.map(l => l.replace(/^send_engine_uci /, '').replace(/^send_wasm_go .*/, 'go')).join('|');
    const sends = [wasm({fen: 'F', moves: ''}), wasm({fen: 'F', moves: 'e2e4'})];
    ok('PLAY: a WASM search sends the options, then THIS position, then the go',
       sends.join() === ['position fen F', 'position fen S moves e2e4'].map(p => `abandon_search|setoption name Threads value 4|setoption name Hash value 512|setoption name MultiPV value 2|${p}|go`).join(), sends);
    ok('PLAY: ...and an option the engine has already is not sent again', wasm({fen: 'F', moves: ''}, {search_threads_set: 4, search_hash_set: 512, search_multipv_set: 2}) === 'abandon_search|position fen F|go');
    const native = run(['start_remote_search'], {config: {}, console: quiet, setTimeout() {}, clearTimeout() {}, native_inflight: null, remote_multipv_set: 1, uses_native: () => true, searching_by_depth: () => false,
        remote_search_limits: () => ({rt: 1000}), remote_result_gate: () => f => f, on_remote_result: 0, on_remote_error: 0, asked: [],
        request_remote_analysis(fen) { this.asked.push(fen); return new Promise(() => {}); }},
        `for (const fen of ['A', 'A', 'B']) start_remote_search({fen, startFen: fen, moves: '', want_multipv: 1})`);
    ok('PLAY: a position the native engine is already on is not asked twice, the next one is', native.st.asked.join() === 'A,B' && native.st.native_inflight.posKey === 'B', native.st.asked);
    const held_push = run(['adopt_pushed_position'], {setup_fen: 'H', last_eval: {fen: 'L'}, board: {orientation: () => 'white'}}, `adopt_pushed_position({orient: 'black', dom: 'D'})`);
    ok('PLAY: a page push leaves a set position alone', held_push.log.length === 0 && held_push.st.last_eval.fen === 'L', held_push.log);
    const auto_on = (fen) => run(['on_toggle_changed'], {config: {}, search_active: true, search_multipv_set: 1, effective_multipv: () => 1, last_eval: {fen}, our_side: () => 'white', is_remote: () => false, move_owners_off: () => [], keep_alive_wanted: () => false}, `on_toggle_changed('autoplay', true)`)
        .log.filter(l => /^(send_engine_uci|apply_live|push_config)/.test(l)).join('|');
    const autos = [auto_on('x w'), auto_on('x b')];
    ok('PLAY: Autoplay turned on mid-search on our turn stops it for its move; on theirs it searches again',
       autos.join() === 'send_engine_uci stop|push_config,apply_live_config_key autoplay true|push_config_and_resync', autos);
    const added = [];
    run(['wire_page_gestures'], {page_listeners_on: false, document: {addEventListener: t => added.push(t)}}, 'wire_page_gestures(); wire_page_gestures()');
    ok('PLAY: a reopened panel does not add the page listeners a second time', added.join() === 'pointerdown,keydown,visibilitychange', added);
    const play = (over) => run(['autoplay_best_move'], {console: quiet, config: {humanize: true}, last_eval: {fen: 'F'}, search_start: 1000, Date: {now: () => 1600}, Math, maybe_end_game: () => null, clock_aware: () => false,
        choose_move: () => ({played: 'b', is_fact: false}), humanize_pick: () => ({move: 'b', think: 2000, source: 's', category: 'c'}), ...over}, `autoplay_best_move('b', true)`).log.filter(l => /^(request_automove|set_move)/.test(l)).join('|');
    const plays = [play({}), play({config: {}}), play({maybe_end_game: () => 'resign'}), play({maybe_end_game: () => 'draw'})];
    ok('PLAY: Humanize waits out only what the search left of the think, and a resigned game gets no move',
       plays.join() === ['set_move_countdown 3000 s c|request_automove b 1400', 'request_automove b', '', 'set_move_countdown 3000 s c|request_automove b 1400'].join(), plays);
}
// ---- the bestmove: what is shown, what is asked, when a move is played ----
{
    const PARTS = ['on_engine_best_move', 'resolve_best', 'show_best', 'decide_best', 'autoplay_refusal', 'our_turn_now', 'show_best_move', 'move_answer', 'PIECE_WORD', 'piece_of_move', 'show_variant_over', 'VARIANT_REASONS'], START = {e2: 'wP', b1: 'wN'};
    const play = (over = {}, best = 'e2e4', terminal = true) => {
        const st = {log: [], config: {variant: 'chess', autoplay: true, ...over.config}, turn: over.turn ?? 'w', last_pos: {startFen: 'S', moves: 'm'}, last_eval: {fen: 'P w', lines: [{score: 35}], activeLines: 0, bestmove: 'old', humanSelf: {fen: 'old'}, ...over.last_eval},
            net_retry_fen: 'N', instant_reply_fen: over.instant ?? null, i18n: (k, d, v) => k.split('.').pop() + (v?.side ?? ''), color_name: c => c, our_side: () => 'white', is_remote: () => !!over.remote, is_one_pass: () => !!over.one_pass, variant_result: (...a) => { st.asked = a; return over.vres ?? null; },
            move_possible_here: (f, m) => m !== 'zz', premove_reply_playable: () => over.playable ?? true, tablebase_pick: () => over.tb ?? null, board: {position: () => START}, to_play_best: (s, m) => `${s} plays ${m}`, esc_html: x => x, notate: (f, m) => 'N' + m, console: {log() {}, warn() {}}, bgTrace() {}, JSON};
        st.update_best_move = t => { const r = typeof t === 'function' ? t() : t; st.log.push('says ' + (r.full ?? r)); }; st.update_evaluation = t => st.log.push('eval ' + (typeof t === 'function' ? t() : t));
        world(PARTS, st).on_engine_best_move(best, 'threat', terminal); return st; };
    const DONE = ['render_move_reason e2e4', 'draw_moves', 'note_engine_healthy', 'toggle_calculating false'], ASK = ['request_threat_human P w e2e4', 'request_second_opinion P w e2e4', 'request_safety_net_human P w'];
    const A = play();
    eq('BEST: our move is shown, its side questions asked, and it is played', [A.log, A.last_eval.bestmove, A.last_eval.threat, A.last_eval.humanSelf, A.net_retry_fen, A.asked], [['flush_held_eval', 'says w plays Ne2e4', ...ASK, 'autoplay_best_move e2e4 true', ...DONE], 'e2e4', 'threat', null, null, ['P w', 'chess', 'S', 'm']]);
    const T = play({turn: 'b'}); eq('BEST: their move is only drawn', [T.log, T.last_eval.bestmove], [['flush_held_eval', 'says b plays Ne2e4', ...DONE], 'old']);
    const I = play({}, 'e2e4', false); eq('BEST: a reading from a running search is shown and asked about, not played', [I.log, I.net_retry_fen], [['says w plays Ne2e4', ...ASK, ...DONE], 'N']);
    eq('BEST: Pondering says so, on their turn only and not for a net', [play({turn: 'b', config: {ponder: true}}), play({config: {ponder: true}}), play({turn: 'b', one_pass: true, config: {ponder: true}})].map(s => s.log[1]), ['says ponderingb plays Ne2e4', 'says w plays Ne2e4', 'says b plays Ne2e4']);
    const moves = (o, b, t) => play(o, b, t).log.filter(l => /autoplay/.test(l));
    eq('BEST: no mode that leaves the move to you plays it, and each says why', ['help_mode', 'manual_mode', 'simon_says_mode'].map(m => moves({config: {[m]: true}})), ['help', 'manual', 'hand_brain'].map(m => [`say_why_not_autoplaying e2e4 ${m}`]));
    eq('BEST: a move Autoplay cannot play says why, and may still end the game', moves({playable: false}), ['say_why_not_autoplaying e2e4 not_playable', 'autoplay_best_move e2e4 false']);
    eq('BEST: Autoplay off plays and says nothing; a position the instant reply answered is not played twice, the next one is', [moves({config: {autoplay: false}}), moves({instant: 'P w'}), moves({instant: 'Q w'})], [[], [], ['autoplay_best_move e2e4 true']]);
    eq('BEST: the tablebase move replaces the engine\'s everywhere; one that does not fit the board does not', [play({tb: 'b1c3'}), play({tb: 'zz'})].map(s => [s.last_eval.bestmove, s.log.at(-4)]), [['b1c3', 'render_move_reason b1c3'], ['e2e4', 'render_move_reason e2e4']]);
    eq('BEST: a move from another position resyncs and draws nothing', play({}, 'zz').log, ['flush_held_eval', 'engine_out_of_sync zz']);
    eq('BEST: no move, or a decided variant, ends there', [play({}, '(none)').log, play({}, null, false).log, play({vres: {winner: 'w', reason: 'other'}}).log], [['flush_held_eval', 'show_no_move true'], ['show_no_move false'], ['flush_held_eval', 'eval variant_over', 'says winsw - other', 'clear_next_move_eta', 'toggle_calculating false']]);
    eq('BEST: a drawn variant says draw', play({vres: {winner: null, reason: 'other'}}).log[2], 'says draw - other');
    eq('BEST: a net\'s failed pass keeps its one retry until a pass answers', play({}, '(none)').net_retry_fen, 'N');
    eq('BEST: a remote answer shows the lines it has; a Maia read for this position is kept', [play({remote: true, last_eval: {lines: [1, 2]}}).last_eval.activeLines, play().last_eval.activeLines, play({last_eval: {humanSelf: {fen: 'P w'}}}).last_eval.humanSelf], [2, 0, {fen: 'P w'}]);
    const threat = {threat_analysis: true}; eq('BEST: Threat Analysis leaves the threat and the human reply to draw_moves, which draws them after its wipe', play({config: threat}).log.slice(-3), ['draw_moves', 'note_engine_healthy', 'toggle_calculating false']);
    const hb = (o, b = 'e2e4') => play({...o, config: {simon_says_mode: true, ...o.config}}, b).log.filter(l => !/^(flush|request_(threat|second|safety)|say_why|render|note|toggle)/.test(l));
    eq('BEST: Hand & Brain names only the piece, on our turn, and its score in the page console', [hb({}), hb({last_eval: {lines: [{mate: 3}]}}), hb({last_eval: {lines: []}}), hb({turn: 'b'})], [['says pawn', 'request_console_log pawn ==> 0.35', 'draw_moves'], ['says pawn', 'request_console_log pawn ==> #3', 'draw_moves'], ['says pawn', 'draw_moves'], ['says ', 'draw_moves']]);
    eq('BEST: ...a piece that has already moved ends it', play({config: {simon_says_mode: true}}, 'g1f3').log, ['flush_held_eval']);
    eq('BEST: Hand & Brain names the piece of a drop, which stands on no square yet', hb({}, 'N@f3'), ['says knight', 'request_console_log knight ==> 0.35', 'draw_moves']);
    const B = {log: [], config: {simon_says_mode: true}, turn: 'w', last_pos: {}, last_eval: {fen: 'P w', lines: [{score: 35}]}, our_side: () => 'white', is_remote: () => false, variant_result: () => null, move_possible_here: () => true, tablebase_pick: () => null, board: {position: () => START}, i18n: k => k.split('.').pop()};
    const frame = world(PARTS, B).on_engine_best_move; for (let i = 0; i < 50; i++) frame('e2e4', null); frame('b1c3', null); frame('b1a3', null);
    eq('BEST: Hand & Brain writes one line to the page console per piece it names, not one per frame', B.log.filter(l => /console/.test(l)), ['request_console_log pawn ==> 0.35', 'request_console_log knight ==> 0.35']);
    const D = {log: [], idle_hold_until: 0, i18n: (k, d, v) => `${k}:${v?.piece ?? ''}`, Date: {now: () => 1000}}, drop = world(['show_move_dropped', 'move_dropped_text', 'MOVE_DROPPED_HOLD_MS'], D).show_move_dropped;
    drop({key: 'k', vars: {piece: 'N'}}); const hold = D.idle_hold_until; drop('plain'); D.idle_hold_until = 0; drop(null);
    eq('BEST: a dropped move says why, with the piece in the panel\'s language, and stays readable', [D.log, hold > 1000, D.idle_hold_until], [['set_idle_reason k:piece.knight:', 'set_idle_reason plain', 'set_idle_reason'], true, 0]);
    const none = (over) => { const timers = [], st = {log: [], config: {variant: 'chess'}, turn: 'w', last_eval: {fen: 'P w', lines: []}, net_retry_fen: null, PANEL_BOOTED: true, NET_RETRY_MS: 2000, i18n: k => k.split('.').pop(), color_name: c => c, is_one_pass: () => true, setTimeout: (f, ms) => timers.push([f, ms]), Chess: function () { if (over.unreadable) throw new Error('x'); this.isCheckmate = () => !!over.mate; this.moves = () => Array(over.moves ?? 5); }, ...over.state};
        st.update_best_move = t => st.log.push('says ' + (typeof t === 'function' ? t() : t)); st.update_evaluation = t => st.log.push('eval ' + t()); const f = world(['show_no_move'], st).show_no_move; f(over.terminal ?? true); const n = timers.length; if (over.later) over.later(st); timers.forEach(t => t[0]()); f(true); return [n, timers.length, timers[0]?.[1], st.log.join('|')]; };
    const FAIL = 'says net_failed|toggle_calculating false';
    eq('BEST: a net that fails a pass is asked once more for this position, unless it or the panel is gone', [none({}), none({later: s => { s.last_eval.fen = 'Q w'; s.net_retry_fen = 'Q w'; }}), none({later: s => { s.PANEL_BOOTED = false; }}), none({state: {net_retry_fen: 'P w'}}), none({terminal: false, state: {net_retry_fen: 'P w'}})],
        [[1, 1, 2000, `${FAIL}|search_same_position|${FAIL}`], [1, 1, 2000, `${FAIL}|${FAIL}`], [1, 1, 2000, `${FAIL}|${FAIL}`], [0, 0, null, `${FAIL}|${FAIL}`], [0, 0, null, `${FAIL}|${FAIL}`]]);
    const end = (o) => none(o)[3].split('|').slice(0, 2); eq('BEST: a net with no legal move, or a mate on the board, is the end of the game; an unreadable board takes the engine\'s word', [end({moves: 0}), end({mate: true}), end({unreadable: true, state: {last_eval: {fen: 'P w', lines: [{mate: 0}]}}}), end({state: {is_one_pass: () => false}})],
        [['eval stalemate', 'says draw'], ['eval checkmate', 'says wins'], ['eval checkmate', 'says wins'], ['eval stalemate', 'says draw']]);
}
// ---- a push from the page becomes the position ----
{
    const adopt = (msg = {}, over = {}) => { const st = {log: [], config: {}, setup_fen: null, last_eval: {fen: 'L w'}, page_side: 'old', puzzle_last_sent: 'sent', instant_reply_fen: null, i18n: k => k, console: {log() {}, warn() {}}, bgTrace() {}, is_legal_position: () => true, illegal_scrape_reason: f => 'why ' + f, apply_turn_override: x => x,
            parse_position_from_response: () => { if (over.garbage) throw new Error('bad'); return {fen: 'N b', startFen: 'S', moves: 'm', ...over.parsed}; }, premove_instant_reply: () => over.instant ?? null, premove_reply_playable: () => over.playable ?? true, board: {orientation: o => (o ? st.log.push('turns ' + o) : 'white'), position: f => st.log.push('paints ' + f)}, ...over.state};
        st.on_new_pos = (f, s, m, key) => st.log.push(`on_new_pos ${f} ${s} ${m} key ${key}`); world(['adopt_pushed_position', 'play_instant_reply'], st).adopt_pushed_position({dom: 'D', orient: 'white', mine: 'white', ...msg}); return st; };
    const A = adopt(); eq('ADOPT: a new position is checked, their spend noted, then analysed under its own key', [A.log, A.page_side, A.puzzle_last_sent], [['cross_check_position N b', 'note_opponent_spend N b', 'on_new_pos N b S m key white|D'], 'white', 'sent']);
    eq('ADOPT: the board turns with the page, and an unknown side is none', [adopt({orient: 'black'}).log.slice(0, 2), adopt({mine: 'black'}).page_side, adopt({mine: '?'}).page_side], [['turns black', 'redraw_after_flip'], 'black', null]);
    const bad = [adopt({}, {garbage: true}), adopt({}, {parsed: {fen: ' '}}), adopt({}, {state: {is_legal_position: () => false}}), adopt({displayOnly: true})];
    eq('ADOPT: garbage, an empty board, an illegal one and a mid-move mirror keep the position', bad.map(s => s.log), [[], [], ['cross_check_position N b', 'set_idle_reason why N b'], ['cross_check_position N b', 'paints N b']]);
    eq('ADOPT: the same position is not analysed again; regained focus with Autoplay is, and may resend a puzzle move', [adopt({}, {parsed: {fen: 'L w'}}), adopt({resume: true}, {parsed: {fen: 'L w'}}), adopt({resume: true}, {parsed: {fen: 'L w'}, state: {config: {autoplay: true}}})].map(s => [s.log.some(l => /^on_new_pos/.test(l)), s.puzzle_last_sent]), [[false, 'sent'], [false, {key: null, at: 0}], [true, {key: null, at: 0}]]);
    const R = adopt({}, {instant: 'e7e5'}), N = adopt({}, {instant: 'e7e5', playable: false}); eq('ADOPT: a certified premove reply is played at once, after the position is in; an unplayable one is not', [R.log.slice(-2), R.instant_reply_fen, N.log.at(-1), N.instant_reply_fen], [['on_new_pos N b S m key white|D', 'request_automove e7e5'], 'N b', 'on_new_pos N b S m key white|D', null]);
    const four = (m, c = {}) => adopt({dom: '4PC:FEN4', ...m}, {state: {config: c}}).log; eq('ADOPT: a four-player board goes to its own lane; a resume with Autoplay analyses it again', [four({}), four({resume: true}), four({resume: true}, {autoplay: true})], [['on_new_pos_4pc FEN4'], ['on_new_pos_4pc FEN4'], ['fourpc_forget_last', 'on_new_pos_4pc FEN4']]);
}
// ---- starting a search ----
{
    const Chess = require('./harness').chessWorld().Chess, made = [], st = {config: {variant: 'chess'}, Chess: function (...a) { made.push(1); return new Chess(...a); }}, W = world(['cloud_fen_after', 'game_replay', 'replay_holds', 'kept_game'], st);
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', at = m => W.cloud_fen_after(START, m);
    eq('CLOUD: a cloud engine gets the position after the moves; none, or one that does not fit, is told apart', [at('e2e4'), at(' e2e4  c7c5 '), at(''), at(null), at('e2e4 e7e4')], ['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq c6 0 2', START, START, null]);
    made.length = 0; at('g1f3 g8f6 f3g1'); at('g1f3 g8f6 f3g1 f6g8'); at(''); at('g1f3 g8f6 f3g1 f6g8 e2e4'); ok('CLOUD: ...played on from the position before, not from move 1', made.length === 1, made.length);
}
{
    const remote = (over = {}, s = {}) => { const timers = [], st = {log: [], config: {compute_depth: 18}, native_inflight: null, remote_multipv_set: 1, uses_native: () => over.native ?? true, searching_by_depth: () => !!over.depth, remote_search_limits: () => ({rt: 1000, limit_depth: null, limit_nodes: null, ...over.limits}), console: {log() {}, warn() {}}, setTimeout: (f, ms) => timers.push([f, ms]), clearTimeout: id => { if (id) st.log.push('clearTimeout ' + id); },
            remote_result_gate: () => f => f, request_remote_analysis: (...a) => { st.log.push('ask ' + JSON.stringify(a)); return over.answer ?? new Promise(() => {}); }, on_remote_result: r => st.log.push('result ' + r), on_remote_error: e => st.log.push('error ' + e.message), request_remote_configure: o => { st.log.push('configure ' + JSON.stringify(o)); return over.configure ?? Promise.resolve(); }, ...over.state};
        const f = world(['start_remote_search'], st).start_remote_search; f({fen: 'F', startFen: 'S', moves: '', want_multipv: 1, ...s}); return {st, timers, f}; };
    eq('REMOTE: the host gets the position, or the start and its moves, with the time and the limits', [remote().st.log, remote({}, {moves: 'e2e4'}).st.log, remote({depth: true}).st.log, remote({depth: true, limits: {limit_depth: 30, limit_nodes: 5}}).st.log], [['ask ["F",1000,null,null,null]'], ['ask ["S",1000,"e2e4",null,null]'], ['ask ["F",1000,null,18,null]'], ['ask ["F",1000,null,30,5]']]);
    const W = remote(); W.timers[0][0](); const lost = [W.timers[0][1], W.st.native_inflight, W.st.log.at(-1)]; const G = remote(); G.st.native_inflight = 'other'; G.timers[0][0]();
    eq('REMOTE: a search the host never answers is released and asked again 6 s past its time; a newer one is left alone', [lost, G.st.native_inflight, G.st.log.length, remote({limits: {rt: 60001}}).timers.length, remote({native: false}).timers.length, remote({native: false}).st.native_inflight], [[7000, null, 'retry_search_later no answer'], 'other', 1, 0, 0, null]);
    part('REMOTE back', async () => { const answers = [], B = remote({state: {request_remote_analysis: () => new Promise(r => answers.push(r))}});
        for (const fen of ['B', 'F']) B.f({fen, moves: '', want_multipv: 1});   // F, then B, then F again
        const slot = B.st.native_inflight, live = () => B.st.native_inflight === slot && !B.st.log.some(l => /^retry/.test(l));
        B.timers[0][0](); const timer = live(); answers[0](); await new Promise(r => setImmediate(r)); const late = live() && B.st.log.at(-1) === 'clearTimeout 1'; B.timers[2][0]();
        eq('REMOTE: back on a position, the first look\'s timer and late answer leave the second search alone; its own timer still releases it', [answers.length, timer, late, B.st.native_inflight, B.st.log.at(-1)], [3, true, true, null, 'retry_search_later no answer']); });
    const M = remote({}, {want_multipv: 3}); eq('REMOTE: the line count is configured when it changes, without waiting', [M.st.log[0], M.st.remote_multipv_set, remote().st.log.length], ['configure {"MultiPV":3}', 3, 1]);
    part('REMOTE', async () => { const tick = () => new Promise(r => setImmediate(r)), A = remote({answer: Promise.resolve('R')}), E = remote({answer: Promise.reject(new Error('x'))}), C = remote({configure: Promise.reject(new Error('x'))}, {want_multipv: 3}); await tick();
        eq('REMOTE: an answer or an error is handled, frees the position and ends its timer; a failed line count is sent again', [A.st.log.slice(-2), A.st.native_inflight, E.st.log.slice(-2), E.st.native_inflight, C.st.remote_multipv_set], [['result R', 'clearTimeout 1'], null, ['error x', 'clearTimeout 1'], null, null]); });
    const wasm = (config = {}, over = {}, s = {}) => { const st = {log: [], config: {engine: 'x', threads: 6, autoplay: true, ...config}, is_one_pass: () => !!over.one_pass, search_threads_set: 6, wasm_hash_mb: () => 64, search_hash_set: 64, search_multipv_set: 1, search_maia2_elos_set: '1/2', maia2_turn_elos: o => (o ? [1, 2] : [2, 1]), search_active: false, one_pass_owed: 0, ...over.state}; world(['start_wasm_search'], st).start_wasm_search({fen: 'F', startFen: 'S', moves: '', our_turn: true, want_multipv: 1, ...s});
        return {st, opts: st.log.filter(l => /setoption/.test(l)).map(l => l.replace('send_engine_uci setoption name ', '')).join()}; };
    const theirs = {our_turn: false}; eq('WASM: waiting on their turn uses at most 2 threads, pondering and our turn use all, and only a change is sent', [wasm(), wasm({}, {}, theirs), wasm({threads: 1}, {state: {search_threads_set: 1}}, theirs), wasm({ponder: true}, {}, theirs), wasm({help_mode: true}, {}, theirs), wasm({manual_mode: true}, {}, theirs), wasm({autoplay: false}, {}, theirs), wasm({}, {state: {search_threads_set: 2}})].map(r => r.opts), ['', 'Threads value 2', '', '', '', '', '', 'Threads value 6']);
    const P = wasm({}, {one_pass: true}, theirs), T = wasm({}, {}, {...theirs, want_multipv: 3}); eq('WASM: a net gets no Threads and owes one answer; what was sent is remembered', [P.opts, P.st.one_pass_owed, P.st.search_active, T.st.search_threads_set, T.st.search_multipv_set, T.st.one_pass_owed], ['', 1, true, 2, 3, 0]);
    const E = (e, s) => wasm({engine: e}, {one_pass: true}, s), m2 = E('maia2', theirs); eq('WASM: Maia-2 gets the pair of the side to move, when it changes', [m2.opts, m2.st.search_maia2_elos_set, E('maia2').opts, E('maia3', theirs).opts], ['SelfElo value 2,OppoElo value 1', '2/1', '', '']);
}
// ---- a position the panel holds itself: read, typed, played or walked to ----
{
    const hold = (opts) => { const row = {style: {display: 'none'}}, box = {value: ''}, st = {log: [], last_eval: {fen: 'L'}, prev_ply_count: 30, opp_spend: 5, opp_clock_mark: 60, opp_turn_at: 7, last_our_eval: 1, explorer_out_of_book: true, explorer_data: 'old', explorer_empty_streak: 3, PANEL_ROOT: {getElementById: id => ({'setup-fen-row': row, setup_fen_input: box})[id]}};
        world(['hold_position', 'forget_opponent_pace', 'forget_book'], st).hold_position('N b', opts); return [st.log, st.setup_fen, box.value, row.style.display, st.last_eval.fen, st.prev_ply_count, [st.opp_spend, st.opp_clock_mark, st.opp_turn_at, st.last_our_eval].join(), [st.explorer_out_of_book, st.explorer_data, st.explorer_empty_streak].join()]; };
    eq('HOLD: a new position restarts the move line, the pace and the book, and goes in as the one held', hold(), [['panel_line_reset N b', 'abandon_search', 'on_new_pos N b N b'], 'N b', 'N b', '', '', 0, ',,0,', 'false,,0']);
    eq('HOLD: a followed ply keeps the pace and the book; a move on the panel board keeps the line', [hold({same_game: true}).slice(-2), hold({keep_line: true})[0]], [['5,60,7,1', 'true,old,3'], ['abandon_search', 'on_new_pos N b N b']]);
}
// ---- a new position, start to finish ----
{
    const go = (over = {}, moves = 'e2e4 e7e5') => {
        const st = {log: [], turn: 'x', limit_said: false, config: {autoplay: true, multiple_lines: 2, ...over.config}, instant_reply_fen: 'I', held_eval_line: 'H', analysed_push_key: 'OLDKEY', setup_fen: null, session_counted_fen: 'old', last_pos: 'old', humanize_roll: 'old', engine_hint_arrows: ['old'], premove_tracker: 'old', prev_ply_count: 1, premove_lines: 0,
            puzzle_deferred: null, puzzle_defer_timer: 'T', puzzle_answered: null, puzzle_solutions: null, variant_switch_pending: false, wasm_engine_loading: false, engine_freed: false, wasm_search_held: false, search_start: 0, last_eval: {fen: 'L', bestmove: 'a2a3'}, console: {log() {}}, bgTrace() {}, Date: {now: () => 777}, clearTimeout: t => st.log.push('clearTimeout ' + t),
            our_side: () => (over.theirs ? 'black' : 'white'), is_remote: () => !!over.remote, puzzle_misread: () => !!over.misread, puzzle_pick: () => over.pick ?? null, puzzle_move_ready: () => !!over.ready, puzzle_key: f => 'k' + f, puzzle_db_enabled: () => !!over.db, puzzle_in_line: () => !!over.in_line, show_board_result: () => over.over || null, notate: (f, m) => f + m,
            last_capture_from: (f, m) => f + '|' + m, size_search: (f, o) => ({movetime: o ? 300 : 900, depth_ceiling: 5, total: {ms: 900}}), ponder_line_count: (f, last) => (last === null ? 9 : last === 'e7e5' ? 4 : 0), effective_multipv: () => 2, ...over.state};
        // these read last_eval or the key, so they must run after both moved on
        for (const n of ['update_eval_bar', 'refresh_user_arrows', 'show_puzzle_answer', 'maybe_play_puzzle_move']) st[n] = (...a) => st.log.push([n, ...a, 'on', st.last_eval.fen, st.analysed_push_key].join(' '));
        for (const n of ['start_wasm_search', 'start_remote_search']) st[n] = o => st.log.push(`${n} ${JSON.stringify(o)} at ${st.search_start}`);
        world(['on_new_pos', 'forget_previous_position', 'request_position_lookups', 'start_position_search', 'show_known_puzzle_move'], st).on_new_pos('F', over.start === undefined ? 'S' : over.start, moves, 'KEY'); return st; };
    const ASK = ['request_explorer F', 'request_own_book F', 'maybe_player_book', 'request_tablebase F', 'request_puzzle_solution F'], SHOWN = ['clear_idle_reason', 'warm_click_path', 'update_turn_badge F', 'paint_new_position F', 'opp_alert_on_new_pos F', 'clear_next_move_eta'];
    const args = (our, w = 2) => JSON.stringify({fen: 'F', startFen: 'S', moves: 'e2e4 e7e5', our_turn: our, movetime: our ? 300 : 900, depth_ceiling: 5, want_multipv: w});
    const A = go();
    eq('NEWPOS: our turn: shown first, then the lookups, the countdown, the Maia read and the search', A.log, [...SHOWN, ...ASK, 'toggle_calculating true', 'start_move_countdown F {"ms":900}', 'request_humanize_maia F', `start_wasm_search ${args(true)} at 777`, 'refresh_user_arrows on F KEY']);
    eq('NEWPOS: nothing of the old position is left', [A.turn, A.instant_reply_fen, A.held_eval_line, A.analysed_push_key, A.session_counted_fen, A.humanize_roll, A.engine_hint_arrows, A.last_pos, A.last_capture_square, A.premove_tracker, A.prev_ply_count],
        ['w', null, null, 'KEY', null, null, [], {startFen: 'S', moves: 'e2e4 e7e5'}, 'S|e2e4 e7e5', {fen: 'F', startFen: 'S', moves: 'e2e4 e7e5', lines: {}}, 2]);
    eq('NEWPOS: the answer sheet is new, as wide as Multi Lines, and knows their last move', [A.last_eval.fen, A.last_eval.lines.length, A.last_eval.activeLines, A.last_eval.lastMove, A.last_eval.bestmove, A.last_eval.shallow instanceof Map], ['F', 2, 0, 'e7e5', null, true]);
    const bare = go({start: null}, ''); eq('NEWPOS: a set position with no moves', [bare.last_pos, bare.premove_tracker.startFen, bare.last_capture_square, bare.last_eval.lastMove, bare.prev_ply_count], [{startFen: null, moves: ''}, 'F', 'F|', null, 0]);
    const M = go({misread: true}); eq('NEWPOS: a misread leaves the old position and its key as they were', [M.log, M.turn, M.last_eval.fen, M.analysed_push_key], [[], 'x', 'L', 'OLDKEY']);
    const byHand = go({misread: true, state: {setup_fen: 'F'}}); eq('NEWPOS: a position set by hand is analysed, however close it is to the puzzle in hand', [byHand.last_eval.fen, byHand.log.some(l => /^start_wasm/.test(l))], ['F', true]);
    ok('NEWPOS: the position already counted stays counted', go({state: {session_counted_fen: 'F'}}).session_counted_fen === 'F');
    const has = (re, ...a) => go(...a).log.some(l => re.test(l)), fresh = (prev, m) => has(/^reset_for_new_game/, {state: {prev_ply_count: prev}}, m);
    eq('NEWPOS: fewer moves than before, and at most 4, is a new game', [fresh(9, 'a b'), fresh(9, 'a b c d'), fresh(9, 'a b c d e'), fresh(2, 'a b'), fresh(1, 'a b'), fresh(9, '')], [true, true, false, false, false, true]);
    eq('NEWPOS: Help Mode takes its old hint off the page', [has(/^request_clear_hint/, {config: {help_mode: true}}), has(/^request_clear_hint/)], [true, false]);
    const maia = (o) => has(/^request_humanize_maia/, o); eq('NEWPOS: the Maia read is asked on our turn, for Autoplay or Human Error', [maia({config: {autoplay: false}}), maia({config: {autoplay: false, human_error: true}}), maia({theirs: true})], [false, true, false]);
    const T = go({theirs: true}), P = go({theirs: true, config: {ponder: true}}), O = go({config: {ponder: true}}), found = (s) => s.log.filter(l => /^start_/.test(l));
    eq('NEWPOS: their turn has no countdown; only pondering it widens the search', [found(T), T.premove_lines, found(P), P.premove_lines, found(O)[1], O.premove_lines], [[`start_wasm_search ${args(false)} at 777`], 2, [`start_wasm_search ${args(false, 4)} at 777`], 4, `start_wasm_search ${args(true)} at 777`, 2]);
    eq('NEWPOS: a native host gets the same search; a WASM engine still loading holds it', [found(go({remote: true}))[1], go({state: {wasm_engine_loading: true}}).wasm_search_held, found(go({state: {wasm_engine_loading: true}})), A.wasm_search_held], [`start_remote_search ${args(true)} at 777`, true, ['start_move_countdown F {"ms":900}'], false]);
    const end = s => s.log.slice(s.log.indexOf('toggle_calculating true') + 1).filter(l => !/countdown|humanize_maia/.test(l)), WAIT = 'defer_for_puzzle_database {"fen":"F","startFen":"S","moves":"e2e4 e7e5","push_key":"KEY"}';
    const V = go({state: {variant_switch_pending: true}}); eq('NEWPOS: during a variant switch nothing is searched', [end(V), V.last_eval.fen], [['abandon_search'], 'L']);
    const D = go({db: true}); eq('NEWPOS: the puzzle database is waited for, and the old answer stays until then', [end(D), D.last_eval.fen, D.analysed_push_key], [[WAIT + ' false'], 'L', 'OLDKEY']);
    const searched = o => end(go({db: true, ...o})).some(l => /^start_wasm/.test(l)); eq('NEWPOS: ...not once it answered, or inside the held line', [searched({state: {puzzle_answered: 'kF'}}), searched({in_line: true}), searched({state: {puzzle_answered: 'kL'}})], [true, true, false]);
    const OVER = go({over: 'RESULT', db: true, config: {autoplay: true}}); eq('NEWPOS: a finished board is not searched and has no countdown, but it is the position held now and the bar takes its result', [OVER.log.slice(OVER.log.indexOf('toggle_calculating true') + 1), OVER.last_eval.fen, OVER.analysed_push_key], [['abandon_search', 'update_eval_bar RESULT true on F KEY', 'refresh_user_arrows on F KEY'], 'F', 'KEY']);
    const held = go({db: true, state: {puzzle_deferred: {fen: 'F'}}}), moved = go({state: {puzzle_deferred: {fen: 'X'}}});
    eq('NEWPOS: a wait for this position goes on; one for another position is dropped with its timer', [end(held), held.puzzle_deferred, end(moved)[0], moved.puzzle_deferred], [[WAIT + ' true'], {fen: 'F'}, 'clearTimeout T', null]);
    const SOLVED = ['abandon_search', 'refresh_user_arrows on F KEY', 'show_puzzle_answer e2e4 on F KEY', 'draw_moves'];
    eq('NEWPOS: a known puzzle move is shown, not searched, and played only when the toggles allow it', [end(go({db: true, pick: 'e2e4'})), end(go({db: true, pick: 'e2e4', ready: true}))], [SOLVED, [...SOLVED, 'maybe_play_puzzle_move F on F KEY']]);
    const pz = o => end(go({config: {puzzle_mode: true}, ...o})).slice(0, -1); eq('NEWPOS: Puzzle Mode searches only our own unknown move', [pz({theirs: true}), pz({in_line: true}), pz({})], [['abandon_search'], ['abandon_search', 'draw_eval_bar_unevaluated'], [`start_wasm_search ${args(true)} at 777`]]);
    const HB = t => end(go({config: {simon_says_mode: true}, theirs: t === 'b'})).slice(1); eq('NEWPOS: Hand & Brain names the move just played, after our turn only', [HB('b'), HB('w')], [['draw_moves', 'request_console_log Best Move: La2a3', 'refresh_user_arrows on F KEY'], ['refresh_user_arrows on F KEY']]);
}
// ---- Re-detect, the panel board, the first gesture ----
{
    const row = {style: {display: ''}}, at = (has) => { const st = {log: [], PANEL_ROOT: {getElementById: i => (has && i === 'setup-fen-row' ? row : null)}, snap_gen: 4, setup_fen: 'S', snap_crop: 'c', setup_view: 'black', explorer_out_of_book: true, explorer_data: 'd', explorer_empty_streak: 3, last_eval: {fen: 'L'}, prev_ply_count: 40, opp_spend: 5, opp_clock_mark: 5, last_our_eval: 5, opp_turn_at: 5};
        world(['redetect_position', 'forget_book', 'forget_opponent_pace'], st).redetect_position(); return st; };
    const R = at(true), {log, PANEL_ROOT, ...left} = R;
    eq('REDETECT: the set position is dropped for good and the page is asked again at once', [log, row.style.display, at(false).log.at(-1)], [['snap_follow_stop', 'panel_line_reset', 'abandon_search', 'push_config', 'request_fen'], 'none', 'request_fen']);
    eq('REDETECT: what comes back is a new position in a new game', left, {snap_gen: 5, setup_fen: null, snap_crop: null, setup_view: null, explorer_out_of_book: false, explorer_data: null, explorer_empty_streak: 0, last_eval: {fen: ''}, prev_ply_count: 0, opp_spend: null, opp_clock_mark: null, last_our_eval: null, opp_turn_at: 0, spend_noted_fen: ''});
    const live = (setup_fen) => { const st = {log: [], config: {}, snap_gen: 4, setup_fen, PANEL_ROOT: {getElementById: () => row}}; row.style.display = ''; world(['clear_setup_fen'], st).clear_setup_fen(); return [st.log, st.snap_gen, row.style.display]; };
    eq('REDETECT: Clear goes back to the live game the same way; with nothing held it only closes the row and drops a read in flight', [live('S'), live(null)], [[['request_clear_hint', 'setup_fen_msg', 'redetect_position'], 4, ''], [['request_clear_hint'], 5, 'none']]);

    const build = async (over = {}) => { const el = fakePage('<div class="board keep"></div>').all[0], doc = {getElementById: () => el}, root = over.popup ? doc : {getElementById: () => el}, sent = [], st = {log: [], document: doc, PANEL_ROOT: root, PANEL_ASSETS: null, config: {board: 'blue', pieces: 'cburnett.svg', coordinates: true, ...over.config}, chrome: {runtime: {sendMessage: m => { sent.push(m); return over.reply ? over.reply() : Promise.resolve({pieces: 'DATA'}); }}}, play_on_panel_board: 'play', panel_move_promotes: 'promotes', panel_legal_targets: 'targets', panel_board_rendered: 'rendered', MephistoBoard: (id, o) => ({id, ...o, root: o.root === root})};
        el.classList.remove = (...c) => c.forEach(x => el.classes.delete(x)); el.classes.add(over.stale ?? 'green'); st.pieces_loading = over.early ?? null; await world(['load_pieces', 'build_panel_board', 'BOARD_THEMES'], st).build_panel_board(); return {sent, left: st.pieces_loading, board: st.board, cls: [...el.classes].join(' ')}; };
    part('BOARD', async () => {
        const A = await build(), P = await build({popup: true}), common = {id: 'board', root: true, position: 'start'}, rest = {showNotation: true, onMove: 'play', needsPromotion: 'promotes', legalTargets: 'targets', onRender: 'rendered'};
        eq('BOARD: in the page the pieces come as data from the worker, never as a path the site can see', [A.sent, A.board], [[{getPieces: true, pieceSet: 'cburnett', pieceExt: 'svg'}], {...common, pieceMap: 'DATA', pieceTheme: '', ...rest}]);
        eq('BOARD: the toolbar popup loads them by path and asks nobody', [P.sent, P.board], [[], {...common, pieceMap: null, pieceTheme: '/res/chesspieces/cburnett/{piece}.svg', ...rest}]);
        eq('BOARD: a worker that is gone or has no pieces still gives a board', [(await build({reply: () => Promise.reject(new Error('gone'))})).board.pieceMap, (await build({reply: () => Promise.resolve(undefined)})).board.pieceMap, (await build({reply: () => Promise.resolve({})})).board.pieceMap], [null, null, null]);
        const early = async (set, pieces) => { const r = await build({early: {set, p: Promise.resolve(pieces)}}); return [r.sent.length, r.board.pieceMap, r.left]; };
        eq('BOARD: pieces asked for while the panel was loading are used, once; another set, or none, is asked for again', [await early('cburnett.svg', 'EARLY'), await early('alpha.svg', 'EARLY'), await early('cburnett.svg', null)], [[0, 'EARLY', null], [1, 'DATA', null], [1, 'DATA', null]]);
        const pre = async (send) => { const st = {pieces_loading: null, MephistoConfig: {init: async () => {}}, read_config: () => ({pieces: 'alpha.svg'}), chrome: {runtime: {sendMessage: send}}}; await world(['load_pieces', 'preload_pieces'], st).preload_pieces(); return [st.pieces_loading.set, await st.pieces_loading.p]; };
        const asked = [];
        eq('BOARD: the early ask names the saved set, and a worker that is gone leaves it to the board', [await pre(async m => { asked.push(m); return {pieces: 'P'}; }), asked, await pre(() => { throw new Error('gone'); })], [['alpha.svg', 'P'], [{getPieces: true, pieceSet: 'alpha', pieceExt: 'svg'}], ['alpha.svg', null]]);
        eq('BOARD: the old theme goes, the chosen one comes, and an unknown one is brown', [A.cls, (await build({config: {board: 'nope'}})).cls], ['board keep blue', 'board keep brown']);
    });

    const gesture = (over = {}) => { const on = {}, st = {log: [], page_listeners_on: false, user_has_gestured: false, keep_alive_wanted: () => 'W', document: {hidden: false, addEventListener: (t, f, c) => { on[t] = [f, c]; }}, PANEL_BOOTED: true, explorer_wanted: 'X', ...over}; world(['wire_page_gestures'], st).wire_page_gestures(); return {st, on, fire: t => { st.log.length = 0; on[t][0]({}); return st.log.slice(); }}; };
    const G = gesture(); eq('GESTURE: a click or a key is the gesture that may start the keep-alive sound', [G.st.user_has_gestured, G.fire('pointerdown'), G.st.user_has_gestured, G.fire('keydown'), G.on.pointerdown[1], G.on.keydown[1]], [false, ['keep_alive W true'], true, ['keep_alive W true'], true, true]);
    eq('GESTURE: coming back to the tab asks for the book lookup it missed', [G.fire('visibilitychange'), ...[{document: {...G.st.document, hidden: true}}, {PANEL_BOOTED: false}, {explorer_wanted: null}].map(o => { const on = {}; const st = {log: [], page_listeners_on: false, keep_alive_wanted: () => 'W', PANEL_BOOTED: true, explorer_wanted: 'X', ...o, document: {hidden: !!o.document, addEventListener: (t, f) => { on[t] = f; }}}; world(['wire_page_gestures'], st).wire_page_gestures(); on.visibilitychange(); return st.log; })],
        [['keep_alive W', 'watch_absence', 'request_explorer X'], ['keep_alive W', 'watch_absence'], ['keep_alive W', 'watch_absence'], ['keep_alive W', 'watch_absence']]);
}
// ---- nobody looks: a hidden tab with Background Play off ----
{
    // the real search functions and the real watch on a clock of their own; `sent` is what reached the engine
    const panel = (config = {}, over = {}) => {
        let now = 1e6; const sent = [];
        const st = {log: [], config: {engine: 'stockfish-19-nnue', threads: 1, memory: 256, compute_depth: 15, ...config}, document: {hidden: false}, PANEL_BOOTED: true, Date: {now: () => now},
            search_active: false, search_paused: false, open_search: null, hidden_since: 0, pending_stops: 0, stop_charged_at: 0, remote_gen: 0, native_inflight: null, one_pass_owed: 0,
            search_threads_set: 1, search_hash_set: 256, search_multipv_set: 1, is_one_pass: () => false, is_remote: () => false, analysis_go_args: () => null, searching_by_depth: () => false, in_time_trouble: () => false,
            wasm_engine_loading: false, engine_freed: false, puzzle_in_line: () => false, send_engine_uci: l => { sent.push(l); }, ...over};
        const f = world(['start_position_search', 'start_wasm_search', 'send_wasm_go', 'no_move_owed', 'abandon_search', 'watch_absence', 'AWAY_PAUSE_MS', 'away_ms', 'AWAY_FREE_MS', 'free_engine', 'stop_current_engine', 'renew_engine_lease', 'WASM_ENGINES'], st);
        const P = {st, f, said: () => sent.splice(0).filter(l => !/^setoption/.test(l)),
            pos: (fen, our_turn = true, decided = false) => { f.start_position_search({fen, moves: '', our_turn, movetime: 300, want_multipv: 1}, decided); return P; },
            hide: (hidden = true) => { st.document.hidden = hidden; f.watch_absence(); return P; }, wait: s => { for (; s > 0; s--) { now += 1000; f.watch_absence(); } return P; }};
        return P;
    };
    const A = panel().pos('F'), start = A.said(), nine = A.hide().wait(9).said(), ten = A.wait(1).said(), later = A.wait(60).said();
    eq('AWAY: a search with no move to play stops ten seconds after the tab is hidden, once, and owes the engine one bestmove', [start, nine, ten, later, A.st.pending_stops, A.st.search_active], [['stop', 'position fen F', 'go infinite'], [], ['stop'], [], 1, false]);
    eq('AWAY: ...and goes on where it was when the tab is back', [A.hide(false).said(), A.st.search_active, A.wait(5).said()], [['stop', 'position fen F', 'go infinite'], true, []]);
    A.hide().wait(10).said(); const passed = A.pos('G').pos('H').wait(3).said();
    eq('AWAY: a position that comes meanwhile is not searched; the last one is, on return', [passed.filter(l => l !== 'stop'), A.hide(false).said()], [[], ['stop', 'position fen H', 'go infinite']]);
    A.hide().wait(10); A.pos('G').pos('M', true, true).said(); eq('AWAY: ...unless the board there is a finished one', A.hide(false).wait(2).said(), []);
    eq('AWAY: a short look at another tab stops nothing', panel().pos('F').hide().wait(8).hide(false).hide().wait(8).said().filter(l => l === 'stop').length, 1);
    const other = (config, ours, over) => { const P = panel(config, over).pos('F', ours); P.said(); return P.hide().wait(30).said(); };
    eq('AWAY: Pondering stops; a move Autoplay works on, a wait with its own time, Background Play and a native engine go on', [other({autoplay: true, ponder: true}, false), other({autoplay: true}, true), other({autoplay: true}, false), other({background_play: true}, true), other({}, true, {search_active: true, is_remote: () => true})],
        [['stop'], [], [], [], []]);
    const B = panel().pos('F').hide().wait(12); B.said(); B.st.config.background_play = true;
    eq('AWAY: Background Play switched on meanwhile wakes it, a changed setting drops what waited, and a closed panel starts nothing', [B.wait(1).said(), (() => { const P = panel().pos('F').hide().wait(12); P.f.abandon_search(); P.said(); return P.hide(false).said(); })(), (() => { const P = panel().pos('F').hide().wait(12); P.f.abandon_search(); P.st.PANEL_BOOTED = false; P.said(); return P.hide(false).said(); })()],
        [['stop', 'position fen F', 'go infinite'], [], []]);
    // five minutes: the engine is freed; `init` is its load, which searches the held position
    const sends = [], long = (config, setup = () => {}) => { const P = panel(config, {initialize_engine: async () => { sends.push('init' + (P.st.wasm_search_held ? ' and search' : '')); P.st.engine_freed = false; }, native_host: null, ENGINE_CLIENT: '7', chrome: {runtime: {sendMessage: m => { sends.push(m.cmd); }}}}).pos('F'); setup(P); return P.hide(); };
    const seen = () => sends.splice(0), L = long().wait(299), before = seen(), at = L.wait(1) && seen();
    eq('AWAY: after five minutes the engine is freed, once, with the ones beside it', [before, at, L.st.engine_freed, L.wait(900) && seen(), ['dispose_threat_human', 'ua_dispose'].map(n => L.st.log.filter(l => l === n).length)], [[], ['dispose'], true, [], [1, 1]]);
    L.f.renew_engine_lease(); eq('AWAY: ...and its lease is not renewed', seen(), []);
    L.said(); L.pos('G').pos('H'); eq('AWAY: ...a position that comes then sends nothing, and the engine loads with the search when the tab is back', [L.said(), L.hide(false) && seen(), L.wait(5) && seen()], [[], ['init and search'], []]);
    const D = long({}, P => { P.f.abandon_search(); }).wait(300); seen(); eq('AWAY: ...a search that had ended is not run again', D.hide(false) && seen(), ['init']);
    const wake = key => { const P = long().wait(300); seen(); P.st.config[key] = true; P.wait(1); return seen(); };
    eq('AWAY: Autoplay or Background Play switched on meanwhile loads it too', [wake('autoplay'), wake('background_play')], [['init and search'], ['init and search']]);
    eq('AWAY: with Autoplay or Background Play on, a native engine, or an engine still loading, nothing is freed', [long({autoplay: true}), long({background_play: true}), long({engine: 'sf-native'}), long({}, P => { P.st.wasm_engine_loading = true; })].map(P => (P.wait(900), P.st.engine_freed)), [false, false, false, false]);
    const S = long().wait(300); seen(); S.f.stop_current_engine(); S.st.PANEL_BOOTED = false; seen(); eq('AWAY: a panel closed meanwhile loads nothing', S.hide(false).wait(2) && seen(), []);
}
// ---- which move Humanize ends up playing ----
{
    const play = (chosen, picked, playable = true) => { const st = {log: [], console: {log() {}, warn() {}}, config: {humanize: true}, last_eval: {fen: 'F'}, search_start: 0, Date: {now: () => 0}, maybe_end_game: () => null, clock_aware: () => false, choose_move: () => chosen, humanize_pick: (b, fact) => { st.log.push(`pick ${b} ${fact}`); return {move: picked, think: 5, source: 's', category: 'c'}; }}; world(['autoplay_best_move'], st).autoplay_best_move('best', playable); return st.log.filter(l => !/countdown/.test(l)); };
    const did = (fact, m) => ['hz_turn_begin', `pick best ${fact}`, `hz_note_played ${m}`, `request_automove ${m} 5`];
    eq('HZPLAY: a book or tablebase move wins, also over a rolled error; a style move only replaces the engine\'s own', [play({played: 'book', is_fact: true}, 'best'), play({played: 'book', is_fact: true}, 'slip'), play({played: 'style', is_fact: false}, 'best'), play({played: 'style', is_fact: false}, 'slip'), play({played: 'best', is_fact: false}, 'best')],
        [did(true, 'book'), did(true, 'book'), did(false, 'style'), did(false, 'slip'), did(false, 'best')]);
    eq('HZPLAY: a move that does not fit the board is not played', play({played: 'best', is_fact: false}, 'best', false), []);
}
// ---- the rest: the panel's own buttons with nothing to act on, and late answers ----
{
    const quiet = {log() {}, warn() {}}, one = (name, st, ...a) => { const s = {log: [], console: quiet, ...st}; world([name], s)[name](...a); return s; };
    const link = v => { const sent = []; one('open_on_lichess', {config: {variant: v}, last_eval: {fen: '8/8 w - - 0 1'}, chrome: {runtime: {sendMessage: m => sent.push(m)}}}); return sent.map(m => m.openUrl.replace('https://lichess.org/analysis/', '')).join(); };
    eq('BUTTON: Analyse opens this position on lichess, in its own variant', ['chess', 'fischerandom', '3check', 'nope'].map(link), ['standard', 'chess960', 'threeCheck', 'standard'].map(v => v + '/8/8_w_-_-_0_1'));
    const flip = (box, setup_fen) => { const s = one('flip_setup_position', {PANEL_ROOT: {getElementById: () => box}, setup_fen, setup_view: 'black', snap_flipped: true, rotate_fen_180: f => 'r' + f}); return [s.setup_view, s.snap_flipped, s.log]; };
    eq('BUTTON: Flip does nothing without a position, and works without the box', [flip({value: ' '}, null), flip(null, 'H')], [['black', true, []], ['white', false, ['apply_setup_fen true']]]);
    eq('BUTTON: Re-analyse does nothing before the first position', one('reanalyse_shown_position', {setup_fen: null, last_eval: {fen: ''}, last_pos: {}}).log, []);
    const P = panel(), prevented = []; world(['wire_panel_buttons'], {log: P.log, PANEL_ROOT: P.root, parseInt}).wire_panel_buttons(); for (const key of ['Enter', 'Escape', 'a']) prevented.push(P.el('setup_fen_input').fire('keydown', {key}).prevented);
    eq('BUTTON: Enter and Escape in the FEN box are the panel\'s own, other keys are typed', prevented, [true, true, false]);
    const drop = fen => one('say_why_not_autoplaying', {config: {}, last_eval: {fen}, i18n: k => k, our_side: () => 'black', Chess: function () { throw new Error('unreadable'); }}, 'Q@b5', 'not_playable').log;
    eq('BUTTON: a drop Autoplay cannot play is said on our turn only', [drop('x b'), drop('x w')], [['set_idle_reason panel.msg.drop_by_hand'], []]);
    const old = one('show_no_move', {config: {variant: 'x'}, turn: 'w', last_eval: {fen: 'F', lines: [{mate: 0}]}, is_one_pass: () => false, i18n: k => k, color_name: c => c, Chess: function () {}, update_evaluation(f) { this.said = f(); }}, true);
    ok('BEST: rules that cannot tell mate leave the engine\'s word', old.said === 'panel.msg.checkmate', old.said);
    const turned = {log: [], setup_fen: null, config: {}, console: quiet, last_eval: {fen: 'L'}, board: {orientation: () => 'white'}, parse_position_from_response: () => ({fen: 'N w', startFen: 'S', moves: 'm'}), is_legal_position: () => true, apply_turn_override: p => ({fen: p.fen + '!', startFen: p.startFen + '!', moves: p.moves + '!'}), premove_instant_reply: () => null};
    world(['adopt_pushed_position'], turned).adopt_pushed_position({dom: 'D', orient: 'white'}); eq('ADOPT: the side set by hand is what gets analysed', turned.log.at(-1), 'on_new_pos N w! S! m! white|D');
    part('REMOTE late', async () => { let answer; const s = {log: [], console: quiet, config: {}, native_inflight: null, remote_multipv_set: 1, setTimeout() {}, clearTimeout() {}, uses_native: () => true, searching_by_depth: () => false, remote_search_limits: () => ({rt: 1}), remote_result_gate: () => f => f, on_remote_result() {}, on_remote_error() {}, request_remote_analysis: () => new Promise(r => { answer = r; })};
        world(['start_remote_search'], s).start_remote_search({fen: 'A', moves: '', want_multipv: 1}); s.native_inflight = 'B'; answer(); await new Promise(r => setImmediate(r));
        ok('REMOTE: a late answer does not free the search that replaced it', s.native_inflight === 'B', s.native_inflight); });
}
// ---- the engine's start: it asks for the offscreen document, and only then loads ----
part('ENGINE start', async () => {
    const settle = () => new Promise(r => setImmediate(r));
    const engine_world = (over = {}) => { const waits = [], sent = [], st = {log: [], console: {log() {}, warn() {}}, config: {...CONFIG, engine: 'stockfish-19-nnue', variant: 'chess', elo: 0, memory: 64, threads: 2}, engine: null, offscreen_engine: {uci: l => sent.push(l)}, Worker: class {}, ENGINE_CLIENT: '7', IS_CONTENT_SCRIPT: true, engine_lease: null,
            engine_start: 0, wasm_engine_loading: false, engine_freed: false, wasm_search_held: false, search_active: false, pending_stops: 0, engine_loading_since: 0, last_init_engine: null, native_host: null, native_inflight: null, last_eval: {fen: 'F'}, last_pos: {startFen: 'S', moves: 'm'}, analysed_push_key: 'K', is_remote: () => false, effective_multipv: () => 1,
            chrome: {runtime: {connect: ({name}) => { sent.push('port ' + name); return {onDisconnect: {addListener() {}}}; }, sendMessage: m => { if (m.ensureOffscreen) return new Promise(r => waits.push(r)); sent.push(m.cmd + (m.engine ? ' ' + m.engine : '')); }}}, ...over};
        return {st, waits, sent, ...world(['initialize_engine', 'ensure_offscreen_engine', 'hold_engine_lease', 'send_engine_uci', 'stop_current_engine', 'abandon_search', 'wasm_hash_mb', 'elo_range', 'elo_cap', 'elo_options', 'send_elo_options', 'WASM_ENGINES', 'ONE_PASS_ENGINES', 'NO_ELO_ENGINES', 'ENGINES'], st)}; };
    const W = engine_world(), go = W.initialize_engine(); W.st.wasm_search_held = true; const early = [...W.sent]; W.waits[0](); await go;
    eq('ENGINE: the net is asked for once the document stands, the setup follows, then the held position is searched', [early, W.sent[0], W.sent.at(-1), W.st.wasm_engine_loading, W.st.log.filter(l => /^on_new_pos/.test(l))], [[], 'init stockfish-19-nnue', 'isready', false, ['on_new_pos F S m K']]);
    eq('ENGINE: Threads goes before Hash, so the full hash is cleared once', W.sent.filter(l => /Threads|Hash/.test(l)), ['setoption name Threads value 2', 'setoption name Hash value 64']);
    const K = engine_world(); K.st.config.elo = 1500; const capped = K.initialize_engine(); K.waits[0](); await capped;
    eq('ENGINE: the setup says whether there is an Elo cap', [W, K].map(x => x.sent.filter(l => /UCI_(Limit|Elo)/.test(l))), [['setoption name UCI_LimitStrength value false'], ['setoption name UCI_LimitStrength value true', 'setoption name UCI_Elo value 1500']]);
    const B = engine_world({IS_CONTENT_SCRIPT: false, ENGINE_CLIENT: 'toolbar'}); for (const i of [0, 1]) { const again = B.initialize_engine(); B.waits[i](); await again; }
    eq('ENGINE: the toolbar popup holds one port on its engine, opened between the document and the load', B.sent.filter(l => /^(port|init)/.test(l)), ['port mephisto-engine-lease:toolbar', 'init stockfish-19-nnue', 'init stockfish-19-nnue']);
    const C = engine_world(), late = C.initialize_engine(); C.st.wasm_search_held = true; C.stop_current_engine(); C.waits[0](); await late;
    eq('ENGINE: a panel closed while the document is made loads no engine and starts no search', [C.sent, C.st.wasm_engine_loading, C.st.wasm_search_held, C.st.log.filter(l => /^on_new_pos/.test(l))], [['stop', 'dispose'], false, false, []]);
    const N = engine_world(), wasm = N.initialize_engine(); N.waits[0](); await wasm; N.sent.length = 0; N.stop_current_engine(); N.st.config.engine = 'sf-native'; N.abandon_search();
    eq('ENGINE: after a switch to a native engine nothing more is sent to the old one', N.sent, ['stop', 'dispose']);
    const R = engine_world(), first = R.initialize_engine(); R.stop_current_engine(); R.sent.length = 0; const second = R.initialize_engine(); R.st.wasm_search_held = true; R.waits[0](); await first; await settle(); const between = [[...R.sent], R.st.wasm_engine_loading];
    R.waits[1](); await second; eq('ENGINE: closed and opened again at once: only the new start loads, and the old one leaves its waiting search alone', [between, R.sent.filter(l => /^init/.test(l)).length, R.st.log.filter(l => /^on_new_pos/.test(l)).length], [[[], true], 1, 1]);
});
{
    const st = {log: [], console: {log() {}, warn() {}, error() {}}, PANEL_BOOTED: true, search_active: true, engine_restarting: false, engine_restarts: 3, engine_loading_since: 0, last_info_at: 1, last_revive_at: 0, revive_attempts: 1, engine_probe_at: 0, setup_fen: null, last_eval: {fen: 'F'},
        pending_stops: 0, fen_request_inflight: false, is_remote: () => false, err_line: c => c, err_code_line: () => null, esc_html: t => t}, W = world(['on_engine_error', 'revive_if_engine_silent', 'ENGINE_SILENT_MS', 'REVIVE_GAP_MS', 'ENGINE_LOAD_GRACE_MS'], st);
    W.on_engine_error('RuntimeError: unreachable'); const said = [...st.log]; st.log.length = 0; for (let i = 0; i < 3; i++) W.revive_if_engine_silent();
    eq('CRASH: after the last crash the panel says so and leaves the engine alone', [said.slice(-2), st.search_active, st.log], [['toggle_calculating false', 'update_best_move MPH-E04'], false, []]);
}
// ---- opening the panel ----
part('BOOT', async () => {
    const tick = () => new Promise(r => setImmediate(r)), DOC = {body: 'BODY', documentElement: 'HTML'}, ROOT_EL = {shadow: true};
    const boot = async (over = {}, args = [ROOT_EL, 7]) => {
        const polls = [], heard = [], cfg = {engine: 'stockfish-19-nnue', variant: 'chess', ...over.config}, st = {log: [], document: DOC, PANEL_ROOT: 'page', PANEL_TIP_HOST: null, MY_TAB_ID: null, ENGINE_CLIENT: 'toolbar', IS_CONTENT_SCRIPT: true, PANEL_BOOTED: false, panel_boot: 0, variant_switch_pending: true, last_best_move_line: 'old', last_eval_string: 'old', last_eval: {fen: 'L'}, setup_fen: null,
            panel_timers: ['OLD'], fen_cache: null, PANEL_MSG_HANDLER: null, FEN_POLL_MS: 999, config: null, LRU: function (n) { this.size = n; }, console: {warn: (...a) => st.log.push('warn ' + a.slice(0, 1))}, setInterval: (f, ms) => { polls.push([f, ms]); return 'NEW'; }, clearInterval: t => st.log.push('clearInterval ' + t),
            MephistoConfig: {init: async () => { await tick(); if (over.close === 'config') st.panel_boot++; st.loaded = true; st.log.push('config loaded'); }, set: (k, v) => st.log.push(`store ${k} ${v}`)}, MephistoI18n: {DEFAULT_LANG: 'en', lang: over.lang ?? 'en', apply: r => st.log.push('translate ' + (r === ROOT_EL))}, on_panel_message: m => over.reply?.(m),
            read_config: () => { st.log.push(`read_config ${!!st.loaded} booted ${st.PANEL_BOOTED}`); return cfg; }, keep_alive_wanted: () => 'W', initialize_engine: () => { st.log.push('initialize_engine board ' + !!st.built); return over.engine?.() ?? Promise.resolve(); }, build_panel_board: async () => { await tick(); if (over.close === 'board') st.panel_boot++; st.built = true; st.log.push('board built'); }, load_language: l => { st.log.push('load_language ' + l); return Promise.resolve(); },
            MephistoControls: {wireTooltips: (a, b) => st.log.push(`wireTooltips ${a === st.PANEL_ROOT} ${b === st.PANEL_TIP_HOST}`)}, wire_pick_blur: r => st.log.push('wire_pick_blur ' + (r === st.PANEL_ROOT)), push_config: () => st.log.push(`push_config fen '${st.last_eval.fen}'`), request_fen: () => st.log.push(`request_fen handler ${!!st.PANEL_MSG_HANDLER}`), restore_setup_state: () => { st.log.push('restore_setup_state'); if (over.restored) st.setup_fen = 'H'; },
            chrome: {runtime: {onMessage: {addListener: f => heard.push(f)}, get lastError() { return null; }, sendMessage: async m => { st.log.push('ask ' + JSON.stringify(m)); return {ok: true}; }}, tabs: {query: async q => { st.log.push('query ' + JSON.stringify(q)); if (over.no_tabs) throw new Error('no'); return over.tabs ?? [{id: 3}]; }, connect: (id, o) => { st.log.push(`connect ${id} ${o.name}`); if (over.gone) throw new Error('gone'); return {onDisconnect: {addListener: f => f()}}; }}}, ...over.state};
        await world(['initPanel', 'bind_toolbar_tab', 'settle_engine_variant', 'translate_panel', 'relay_reaching', 'reach_tab', 'ONE_PASS_ENGINES', 'is_one_pass', 'TRAPDOOR_ENGINES', 'WASM_ENGINES'], st).initPanel(...args); await tick(); return {st, log: st.log, polls, heard}; };
    const A = await boot();
    eq('BOOT: the config is loaded first, then read, shown and pushed; the engine starts once the board stands; then a clean fetch', A.log, ['reset_fourpc_lane', 'config loaded', 'read_config true booted true', 'ensure_classifier', 'apply_theme', 'watch_system_theme', 'apply_compact', 'wire_page_gestures', "push_config fen 'L'", 'session_restore', 'init_quick_settings', 'maybe_autodetect_variant', 'board built', 'initialize_engine board true',
        'request_fen handler true', 'clearInterval OLD', 'check_for_update', 'watch_config_changes', 'watch_config_store', 'restore_setup_state', 'wire_panel_buttons', 'wire_pick_blur true', 'annotate_hotkey_labels', 'wireTooltips true true', 'set_panel_lang', "push_config fen ''", 'request_fen handler true', 'refresh_engine_health', 'hide_unavailable_natives']);
    eq('BOOT: in the page the panel lives in its own root, talks for its own tab and hears the page directly', [A.st.PANEL_ROOT === ROOT_EL, A.st.PANEL_TIP_HOST === ROOT_EL, A.st.MY_TAB_ID, A.st.ENGINE_CLIENT, A.st.PANEL_MSG_HANDLER === A.st.on_panel_message, A.heard.length, A.st.fen_cache.size], [true, true, 7, '7', true, 0, 100]);
    eq('BOOT: nothing of the panel that was open before is left', [A.st.variant_switch_pending, A.st.last_best_move_line, A.st.last_eval_string, A.st.panel_timers], [false, null, null, ['NEW', 'NEW', 'NEW']]);
    A.log.length = 0; A.polls[0][0](); eq('BOOT: the slow poll asks for the position, re-checks the bot row and keeps the sound alive', [A.polls[0][1], A.log], [999, ['request_fen handler true', 'sync_bot_row', 'keep_alive W', 'watch_absence']]);
    A.log.length = 0; A.polls[1][0](); A.polls[2][0]();
    eq('BOOT: every 2 s it looks for a reload of the extension and a silent engine, every 15 s it keeps a bundled engine alive; another engine needs no 15 s', [A.polls.slice(1).map(p => p[1]), A.log, (await boot({config: {engine: 'sf19-native'}})).polls.map(p => p[1])], [[2000, 15000], ['stop_if_orphaned', 'revive_if_engine_silent', 'renew_engine_lease'], [999, 2000]]);
    const shut = async (close) => { const b = await boot({close}); return [b.log.at(-1), b.polls.length, b.st.panel_timers, b.st.PANEL_MSG_HANDLER]; };
    eq('BOOT: a panel closed while it waits for the settings or the board starts no poll and no engine', [await shut('config'), await shut('board')], [['config loaded', 0, ['OLD'], null], ['board built', 0, ['OLD'], null]]);
    const H = await boot({restored: true}); eq('BOOT: a set position that was brought back stays', [H.st.last_eval.fen, H.log.includes("push_config fen ''")], ['L', false]);
    const E = await boot({engine: () => Promise.reject(new Error('x'))}); ok('BOOT: an engine that fails to start does not take the panel down', E.log.includes('warn Mephisto: engine init failed') && E.log.includes('hide_unavailable_natives'), E.log);
    const v = async (engine, variant) => { const b = await boot({config: {engine, variant}}); return [b.st.config.variant, b.log.filter(l => /^store/.test(l))]; };
    eq('BOOT: a variant left over from another engine goes back to chess, in the store too', [await v('maia3', 'fischerandom'), await v('maia3', 'chess'), await v('stockfish-19-nnue', 'fischerandom')], [['chess', ['store variant "chess"']], ['chess', []], ['fischerandom', []]]);
    // audit 3.1.347 GAP-21: a panel opened on the defaults because storage could not be read
    { let answer; const recovered = new Promise(r => { answer = r; }), MephistoConfig = {init: async () => false, unread: true, recovered, set() {}};
        const U = await boot({state: {MephistoConfig}}); eq('GAP-21: a panel whose settings could not be read opens all the same, and does not spend the variant detection', [U.log.includes('request_fen handler true'), U.log.includes('maybe_autodetect_variant'), U.log.includes('watch_config_store true')], [true, false, true]);
        const s = {log: [], MephistoConfig, err_line: c => c}, w = world(['watch_config_store', 'store_told'], s); w.watch_config_store(true); MephistoConfig.onUnsaved('MPH-S05'); MephistoConfig.onUnsaved('MPH-S04'); MephistoConfig.onUnsaved('MPH-S04'); await tick(); const before = [...s.log];
        answer(); await tick(); eq('GAP-21: ...it says so once, a full disk once too, and is rebuilt as soon as the settings can be read', [before, s.log.at(-1)], [['hold_idle_reason MPH-S05', 'hold_idle_reason MPH-S04'], 'reload_after_reset']);
        const saved = [], late = {unread: true, init: async () => { late.unread = false; return true; }, set: (k, v) => saved.push(`${late.unread} ${k} ${v}`)}, q = world(['save_setting'], {log: [], MephistoConfig: late}); q.save_setting('autoplay', true); const at_once = saved.length; await tick(); q.save_setting('elo', 5);
        eq('GAP-21: a toggle flipped meanwhile waits for the next read and is then saved', [at_once, saved], [0, ['false autoplay true', 'false elo 5']]); }
    const words = async (language, lang) => (await boot({config: {language}, lang})).log.filter(l => /^(translate|load_language|apply_language|wireTooltips)/.test(l)), T = 'wireTooltips true true', full = l => [T, 'load_language ' + l, 'apply_language'];
    eq('BOOT: a language in memory goes on at once, then every language is loaded in full; English after another one too', [await words('de', 'de'), await words('de', 'en'), await words('en', 'en'), await words('', 'de')], [['translate true', ...full('de')], full('de'), [T], full('en')]);
    // the toolbar popup
    const popup = (over = {}, args = []) => boot({...over, state: {IS_CONTENT_SCRIPT: false, ...over.state}}, args), tabs = b => [b.st.MY_TAB_ID, b.st.ENGINE_CLIENT, b.log.filter(l => /^(query|connect)/.test(l)).length, b.log.includes('hide_unavailable_natives')];
    const B = await popup(); eq('BOOT: the toolbar popup binds to the active tab, has the worker see to its page scripts and tells it when it closes', [B.log.filter(l => /^(query|ask|connect)/.test(l)), tabs(B), B.st.PANEL_ROOT, B.st.PANEL_TIP_HOST, B.heard.length], [['query {"active":true,"currentWindow":true}', 'ask {"needPage":true,"tabId":3}', 'connect 3 mephisto-toolbar-popup'], [3, 'toolbar', 2, true], 'page', 'BODY', 1]);
    eq('BOOT: ...and opens without a tab, without the right to ask, or when the tab is gone', [tabs(await popup({tabs: []})), tabs(await popup({no_tabs: true})), tabs(await popup({gone: true})), tabs(await popup({state: {MY_TAB_ID: 5}}))], [[null, 'toolbar', 1, true], [null, 'toolbar', 1, true], [3, 'toolbar', 2, true], [5, 'toolbar', 0, true]]);
    ok('BOOT: without a body the tooltips hang on the document', (await popup({state: {document: {documentElement: 'HTML'}}})).st.PANEL_TIP_HOST === 'HTML');
    const say = async (reply) => { const b = await popup({reply}), got = [], kept = b.heard[0]({}, {}, m => got.push(m)); await tick(); return [kept ?? null, got]; };
    eq('BOOT: a message with an answer keeps the line open for it; a failure is an answer too', [await say(() => Promise.resolve('V')), await say(() => Promise.reject(new Error('bad'))), await say(() => undefined), await say(() => 'plain')], [[true, ['V']], [true, [{error: 'bad'}]], [null, []], [null, []]]);
});
{
    // the real store over `stored`
    const read = (stored = {}) => world(['read_config', 'DEFAULT_ENGINE', 'read_arrow_opacity'], {log: [], MephistoConfig: over({get: k => stored[k] ?? null})}).read_config();
    // Every setting of the panel: what a new install gets, and a stored value of its own for each. A setting that
    // the table does not name comes out as undefined and does nothing. "empty" changes only when a default does.
    const want = JSON.parse(source('test/fixtures/panel-config.json')), keys = o => Object.keys(o).sort();
    const got = {empty: read(), full: read(Object.fromEntries(Object.entries(want.full).map(([k, v]) => [k, JSON.stringify(v)])))};
    const off = which => [...new Set([...keys(want[which]), ...keys(got[which])])].filter(k => JSON.stringify(got[which][k]) !== JSON.stringify(want[which][k])).map(k => [k, got[which][k], want[which][k]]);
    eq('CONFIG: every setting has its default on a new install, and a stored value of its own is read', [off('empty'), off('full'), keys(want.full).filter(k => JSON.stringify(want.full[k]) === JSON.stringify(want.empty[k]))], [[], [], []]);
    const key = 'arrow_color_line1', col = v => read(v === undefined ? {} : {[key]: v})[key];
    eq('CONFIG: an arrow colour is read; a missing or damaged one is the default', [col('"#112233"'), col(), col('{bad')], ['#112233', '', '']);
    const cut = read(Object.fromEntries(keys(want.full).map(k => [k, '7{'])));
    eq('CONFIG: a cut-off value is the default for every setting, and the panel still opens', keys(want.empty).filter(k => JSON.stringify(cut[k]) !== JSON.stringify(got.empty[k])).map(k => [k, cut[k]]), []);
    // a choice the table does not know would be read as the default: the pick would not hold
    const pages = html + source('src/options/pages/settings/general/general.html') + source('src/options/pages/settings/appearance/appearance.html'), lists = {};
    for (const [k, rule] of Object.entries(settings.SETTINGS)) if (Array.isArray(rule) && typeof rule[0] === 'string')
        lists[k] = [...pages.matchAll(new RegExp(`<select id="(?:qs_${k.replace('tablebase_show', 'tb_show')}|${k}_select)"[^]*?</select>`, 'g'))].map(m => [...m[0].matchAll(/<option [^>]*?value="([^"]*)"/g)].map(o => o[1]).sort().join());
    eq('CONFIG: a menu offers what the settings table lists for it, no more and no less', Object.entries(lists).filter(([k, l]) => !l.length || l.some(o => o !== [...settings.SETTINGS[k]].sort().join())).map(([k, l]) => [k, l, settings.SETTINGS[k]]), []);
    const {ENGINES, variantFor, playstyleApplies} = settings, offered = [...pages.matchAll(/<select id="(?:qs_engine|engine_select)"[^]*?<\/select>/g)].map(m => [...m[0].matchAll(/<option [^>]*?value="([^"]*)"/g)].map(o => o[1]));
    eq('ENGINES: both Engine menus offer engines of the table only, and every one but the old Maia', [offered.length, offered.flat().filter(id => !ENGINES[id]), offered.map(l => keys(ENGINES).filter(id => !l.includes(id)))], [2, [], [['maia'], ['maia']]]);
    eq('ENGINES: the variant that is left after a pick', ['sf-native', 'maia3', 'fairy-native', 'trapdoor-native', 'remote'].map(e => ['chess', 'fischerandom', 'atomic', 'trapdoor'].map(v => variantFor(e, v)).join(' ')),
       ['chess fischerandom chess chess', 'chess chess chess chess', 'chess fischerandom atomic chess', 'trapdoor trapdoor trapdoor trapdoor', 'chess fischerandom chess chess']);
    eq('ENGINES: a Playstyle needs scored lines of standard chess', [keys(ENGINES).filter(e => !playstyleApplies(e, 'chess')), playstyleApplies('sf-native', 'fischerandom'), playstyleApplies('fairy-native', 'atomic')], [['cloud-chessapi', 'cloud-stockfish-online', 'remote', 'tetrarch-native', 'trapdoor-native'], true, false]);
    const eng = v => read({engine: v}).engine; eq('CONFIG: an engine that is gone, or not a name at all, is the default one', [eng('"maia3"'), eng('"lc0"'), eng('5'), read().engine], ['maia3', 'stockfish-19-nnue', 'stockfish-19-nnue', 'stockfish-19-nnue']);
    const pick = (k, vals) => vals.map(v => read(v === undefined ? {} : {[k]: v})[k]);
    eq('CONFIG: a named choice is kept; unset, unknown, empty or damaged is its default', [pick('arrow_palette', ['"colorblind"', undefined, '"neon"', '', '{bad']), pick('playstyle', ['"quiet"', '"bogus"', '7']), pick('analysis_limit_mode', ['"nodes"', '"bogus"', 'null'])],
         [['colorblind', 'default', 'default', 'default', 'default'], ['quiet', 'balanced', 'balanced'], ['nodes', 'time', 'time']]);
    eq('CONFIG: a count is clamped, and unset or 0 is its default', [pick('pv_walk_limit', ['99', '0', undefined, '-3']), pick('premove_plies', ['9', '0'])], [[50, 5, 5, 1], [5, 2]]);
    const c = read({memory: '"256"', variant: '7', multiple_lines: '3'}); eq('CONFIG: a number stored as text counts; a name stored as a number is the default', [c.memory, c.variant, c.multiple_lines], [256, 'chess', 3]);
    const mb = (engine, memory) => read({engine: JSON.stringify(engine), ...(memory && {memory})}).memory;
    eq('CONFIG: with no Memory stored an engine in the browser gets 256 MB, a host or a server 512; a stored value stands for all',
       [['stockfish-19-nnue', 'fairy-stockfish-14-nnue', 'maia3', 'sf-native', 'tetrarch-native', 'remote', 'cloud-chessapi'].map(e => mb(e)), mb('stockfish-19-nnue', '512'), mb('sf-native', '64')], [[256, 256, 256, 512, 512, 512, 512], 512, 64]);
}
// ---- a setting changed while the panel is open: what its part is told ----
{
    const live = (key, value, config = {}, last = {}) => { const st = {log: [], config: {...CONFIG, [key]: value, ...config}, last_eval: {fen: 'F', bestmove: 'e2e4', humanReply: 'old', ...last}};
        world(['apply_live_config_key'], st).apply_live_config_key(key, value); return {st, log: st.log}; };
    const told = (re, ...a) => live(...a).log.filter(l => re.test(l));
    eq('LIVE: an arrow setting draws the labels again; switched off, their engine goes first', [['user_arrow_evals', true], ['user_arrow_evals', false], ['user_arrow_replies', 2], ['arrow_eval_side', 'me'], ['move_notation', 'san']].map(a => told(/ua_dispose|user_arrows/, ...a)),
        [['redraw_user_arrows'], ['ua_dispose', 'redraw_user_arrows'], ['redraw_user_arrows'], ['redraw_user_arrows'], []]);
    eq('LIVE: another player or filter is another book: forgotten before it is asked for again', [['player_book', true], ['player_book_user', 'x'], ['player_book_wins', true], ['book_play', true]].map(a => told(/^\w*player_book\b/, ...a)),
        [...Array(3).fill(['reset_player_book', 'maybe_player_book']), []]);
    const human = (...a) => { const {st, log} = live(...a); return [st.last_eval.humanReply, log.filter(l => /^\w*(human|second_opinion_rating_changed)\b/.test(l))]; };
    eq('LIVE: a new Human Reply rating drops the reply on screen, asks again, and tells Second Opinion, which shares it', [human('threat_human_elo', 1800, {threat_human: true}), human('threat_human_elo', 1800, {threat_human: false}), human('threat_human', true), human('elo', 1500)],
        [[null, ['request_threat_human F e2e4', 'second_opinion_rating_changed']], [null, ['second_opinion_rating_changed']], [null, ['request_threat_human F e2e4']], ['old', []]]);
    eq('LIVE: ...and forgets the question still out: its answer would land with Human Reply switched off', [live('threat_human', false, {}, {human_ask: 'out'}), live('threat_human_elo', 1800, {}, {human_ask: 'out'})].map(r => r.st.last_eval.human_ask), [null, null]);
    const badge = live('class_on_board', false, {}, {site_badge: 'e5blunder'});
    eq('LIVE: the badge taken off the site\'s board is not remembered as shown, so switching it on again sends it', [badge.st.last_eval.site_badge, badge.log.filter(l => /clearMoveClass/.test(l)).length], ['', 1]);
    const second = (last_eval) => { const st = {log: [], popup: {last_eval: {secondOpinion: 'old', secondOpinionAt: 'F', ...last_eval}}}; world(['second_opinion_rating_changed'], st).second_opinion_rating_changed();
        return [st.log, st.popup.last_eval.secondOpinion, st.popup.last_eval.secondOpinionAt]; };
    eq('LIVE: ...and Second Opinion drops its answer before it asks', [second({fen: 'F', bestmove: 'e2e4'}), second({fen: 'F'})], [[['request_second_opinion F e2e4'], null, ''], [[], null, '']]);
}
// ahead of the harness's own summary, once every async check is done
process.prependOnceListener('beforeExit', () => {
    eq('WIRE: every section ran to its end', stuck(), []);
    eq('WIRE: every name a panel function calls exists in the panel', typos(), []);
});
