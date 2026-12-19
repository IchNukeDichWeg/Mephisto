// Logic checks: what the panel's controls and incoming messages actually do. The real functions run against a
// fake panel built from the real popup.html, and each check reads what was stored, pushed or sent to the engine.
// Run alone with: node test/logic/panel-wiring.test.js
const {fs, ROOT, declSrc, panelSource} = require('./harness');
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), got);
const src = panelSource(), html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
// Finding a declaration parses its way down the source, so each set of names is compiled once.
const built = {};
const compile = (names) => built[names] ||= new Function('S', `with (S) { ${names.map(n => declSrc(src, n)).join('\n')}
    return {${names.filter(n => new RegExp(`function\\s+${n}\\(`).test(src)).join(',')}}; }`);

// ---- the fake panel: one element per tag of popup.html, with its attributes, options and listeners ----
class El {
    constructor(attrs, log) {
        this.attrs = attrs; this.log = log; this.L = {}; this.options = []; this.checked = false; this.hidden = 'hidden' in attrs;
        this.style = {setProperty(k, v) { this[k] = v; }}; this.value = attrs.value ?? ''; this.textContent = ''; this.title = '';
        for (const k of ['id', 'min', 'max', 'step', 'type']) this[k] = attrs[k] ?? '';
        this.dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5), v]));
        const cls = new Set((attrs.class || '').split(/\s+/)); this.classes = cls;
        this.classList = {toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c)};
    }
    get selectedIndex() { return this.options.findIndex(o => o.value === this.value); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(t, f) { (this.L[t] ||= []).push(f); }
    dispatchEvent(e) { this.fire(e.type, e); }
    fire(t, e = {}) { const ev = {key: '', prevented: false, preventDefault() { this.prevented = true; }, stopped: false, stopPropagation() { this.stopped = true; }, ...e}; for (const f of this.L[t] || []) f(ev); return ev; }
    click() { this.fire('click'); }
    focus() { this.log.push('focus ' + this.id); }
    querySelectorAll(q) { return q === 'button[data-v]' ? this.kids : []; }
}
function fake_root(log) {
    const all = [], byId = {}; let select = null;
    for (const [, tag, rest, text] of html.matchAll(/<(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>([^<]*)/g)) {
        const attrs = Object.fromEntries([...rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? '']));
        const e = new El(attrs, log); e.tag = tag; e.textContent = e.text = text.trim(); all.push(e);
        if (attrs.id) byId[attrs.id] = e;
        if (tag === 'select') select = e;
        if (tag === 'option') { e.parent = select; select.options.push(e); if (select.options.length === 1 || 'selected' in attrs) select.value = e.value; }
    }
    if (byId.qs_maia_opp) byId.qs_maia_opp.kids = all.filter(e => e.tag === 'button' && 'v' in e.dataset);
    const pick = {'.qs-tab': e => e.classes.has('qs-tab'), '.qs-more-btn': e => e.classes.has('qs-more-btn'), '.qs-step': e => e.classes.has('qs-step'),
        'input[type=range]': e => e.type === 'range', '#qs_variant option': e => e.parent?.id === 'qs_variant'};
    return {byId, all, getElementById: i => byId[i] ?? null, querySelectorAll: q => { if (!pick[q]) throw new Error('no fake for ' + q); return all.filter(pick[q]); }};
}
// Runs `names` with `state` as their globals. A name that is neither declared nor in state is a logged no-op.
function world(names, state) {
    const log = state.log ||= [];
    const word = x => typeof x === 'string' ? x : typeof x === 'function' ? 'fn' : x instanceof El ? '#' + x.id : JSON.stringify(x);
    const S = new Proxy(state, {has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => k === Symbol.unscopables ? undefined : k in t ? t[k]
        : (...a) => { log.push([k, ...a.map(word)].join(' ').trim()); }});
    return compile(names)(S);
}

const WIRES = [...declSrc(src, 'init_quick_settings').matchAll(/^    (\w+)\(\);/gm)].map(m => m[1]);
const REAL = ['init_quick_settings', ...WIRES, 'on_toggle_changed', 'save_setting', 'reanalyse_position', 'HOTKEY_TOGGLES', 'SEARCH_BOUNDS', 'move_owners_off', 'apply_search_mode_ui',
    'ONE_PASS_ENGINES', 'NO_CHESS960_ENGINES', 'NO_ELO_ENGINES', 'FAIRY_ENGINES', 'FOURPC_ENGINES', 'TB_SHOW_MODES', 'PLAYSTYLE_STYLES', 'step_number_input', 'paint_range', 'show_selected_name',
    'wire_opacity_slider', 'set_maia2_oppo', 'show_maia2_oppo_source', 'sync_elo_slider', 'paint_elo_slider', 'elo_stops', 'ELO_RANGE', 'FULL_STRENGTH_ELO', 'bot_select_title', 'update_tb_show_row'];
const CONFIG = {engine: 'stockfish-19-nnue', variant: 'chess', search_mode: 'time', compute_time: 300, compute_depth: 15, autoplay: false, help_mode: false, manual_mode: false, simon_says_mode: false, threads: 2, memory: 64,
    multiple_lines: 1, move_time: 200, elo: 0, maia3_elo: 1500, maia2_self_elo: 1500, maia2_oppo_elo: 1600, playstyle: 'balanced', fourpc_mode: 'ffa', tablebase_show: 'both', tablebase: true, bot_trick_game: ''};
function panel(config = {}, more = {}) {
    const log = [], root = fake_root(log), store = {...more.store}, width = {now: 1};
    const st = {log, config: {...CONFIG, ...config}, PANEL_ROOT: root, navigator: {hardwareConcurrency: 6}, IS_CONTENT_SCRIPT: true, last_eval: {fen: 'P w'}, last_eval_string: 'LINE', setup_fen: null, search_active: false,
        remote_elo_refused: false, maia2_oppo_from_page: false, maia2_oppo_misses: 0, search_maia2_elos_set: 'x', explorer_data: 'old', explorer_error: 'old', explorer_error_kind: 'old', explorer_out_of_book: true, explorer_empty_streak: 3,
        own_book: 'old', tablebase_data: 'old', i18n: (k, d) => d, self: {MephistoPanel: {flipTurn: () => log.push('flipTurn')}}, setTimeout: () => 0, clearTimeout() {},
        on_settled_change: (el, f) => el.addEventListener('change', f), our_side: () => 'white', is_remote: () => !!more.remote, effective_multipv: () => width.now, tb_show: () => st.config.tablebase_show,
        read_panel_style: () => more.style === undefined ? {opacity: 80, dock: 'left'} : more.style, keep_alive_wanted: () => false, request_remote_configure: (o) => { log.push('configure ' + JSON.stringify(o)); return Promise.resolve(); },
        MephistoConfig: {get: k => store[k] ?? null, set: (k, v) => { store[k] = v; }, defaultThreads: () => 4, applyEngineBudgetRule: e => (e === 'cloud-stockfish-online' ? 'depth' : 'time')},
        // the page and the reload read the settings at this moment: a value written after them is lost
        push_config: () => { log.push('push'); P.pushed = {...st.config}; }, panel_reload: () => { log.push('reload'); P.reloaded = {...store}; }, ...more.state};
    const P = {log, root, store, st, width, el: id => root.byId[id], fns: world(REAL, st), pushed: null, reloaded: null,
        set(id, value, type = 'change') { log.length = 0; P.pushed = P.reloaded = null; const e = root.byId[id]; if (typeof value === 'boolean') e.checked = value; else if (value != null) e.value = String(value); e.fire(type); return P; },
        stored: k => (k in store ? JSON.parse(store[k]) : undefined), did: (re) => log.filter(l => re.test(l))};
    if (more.before) more.before(P);
    P.fns.init_quick_settings();
    return P;
}
const decls_text = () => [...WIRES, 'on_toggle_changed'].map(n => declSrc(src, n)).join('\n');
const shows = (P, id) => P.el(id).style.display !== 'none';

// ---- tabs and folds ----
{
    const P = panel({}, {store: {panel_tab: '"qsp_engine"'}}), tabs = P.root.querySelectorAll('.qs-tab'), on = () => tabs.map(t => [t.getAttribute('aria-selected'), t.tabIndex, P.el(t.dataset.panel).classes.has('qs-on')].join()).join('|');
    const start = on(); tabs[0].click();
    ok('WIRE-TABS: the panel opens on the tab it was left on, and a click shows and stores another', start === 'false,-1,false|true,0,true' && on() === 'true,0,true|false,-1,false' && P.stored('panel_tab') === 'qsp_play', [start, on(), P.store]);
    const walk = ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'x'].map(key => { const i = tabs.findIndex(t => t.getAttribute('aria-selected') === 'true'); P.log.length = 0; const e = tabs[i].fire('keydown', {key}); return `${tabs.findIndex(t => t.getAttribute('aria-selected') === 'true')}${e.prevented && e.stopped ? 'p' : ''}${P.log.filter(l => /^focus/.test(l)).length}`; });
    same('WIRE-TABS: arrows, Home and End move the tab and the focus; another key does neither', walk, ['1p1', '0p1', '1p1', '0p1', '1p1', '10']);
    const bad = panel({}, {store: {panel_tab: '{bad', panel_more: '{bad'}});
    ok('WIRE-TABS: a damaged stored tab or fold leaves the markup as it is', bad.el('qs_more_play').getAttribute('aria-expanded') === 'false' && bad.el('qst_play').getAttribute('aria-selected') === 'true');
    const folds = p => ['play', 'engine'].map(k => [p.el('qs_more_' + k).getAttribute('aria-expanded'), p.el(`qs_more_${k}_body`).hidden].join()).join('|');
    const F = panel(), shut = folds(F); F.el('qs_more_engine').click(); const open = folds(F), kept = F.stored('panel_more'); F.el('qs_more_play').click();
    same('WIRE-FOLDS: More opens and closes on both tabs at once, and is stored', [shut, open, kept, folds(F), F.stored('panel_more'), folds(panel({}, {store: {panel_more: 'true'}}))],
        ['false,true|false,true', 'true,false|true,false', true, 'false,true|false,true', false, 'true,false|true,false']);
}
// ---- a markup older than the script ----
{
    const ids = [...new Set([...decls_text().matchAll(/getElementById\('([\w-]+)'\)/g)].map(m => m[1]), 'qst_play')].filter(i => i.startsWith('qs_'));
    const opens = (gone) => { try { panel({engine: 'maia2'}, {before: p => gone.forEach(i => { delete p.root.byId[i]; })}); return true; } catch (e) { return false; } };
    same('WIRE: a panel page that lacks a control still opens, whichever it is', [ids.length > 30, ids.filter(i => !opens([i])), opens(ids)], [true, [], true]);
}
// ---- number boxes ----
{
    const P = panel(), steps = P.root.querySelectorAll('.qs-step'), missing = steps.filter(b => !P.el(b.dataset.for)).map(b => b.dataset.for);
    const press = (id, d) => { P.log.length = 0; steps.find(b => b.dataset.for === id && b.dataset.d === d).click(); return [P.el(id).value, P.did(/^push/).length]; };
    same('WIRE-STEP: every stepper names a box that exists', missing, []);
    same('WIRE-STEP: + and - change the box and apply it', [press('qs_lines', '1'), P.st.config.multiple_lines, press('qs_lines', '-1'), P.st.config.multiple_lines], [['2', 1], 2, ['1', 1], 1]);
    same('WIRE-STEP: Threads stops at this machine\'s cores, and at 24 on a bigger one', [P.el('qs_threads').max, ...[64, undefined].map(n => panel({}, {state: {navigator: {hardwareConcurrency: n}}}).el('qs_threads').max)], ['6', '24', '8']);

    const M = panel(); same('WIRE-MOVETIME: Move Time shows, stores and pushes; junk and a negative are 0',
        [M.el('qs_move').value, ...['450', 'abc', '-5'].map(v => { M.set('qs_move', v); return [M.st.config.move_time, M.stored('move_time'), M.pushed.move_time]; })], [200, [450, 450, 450], [0, 0, 0], [0, 0, 0]]);
    const L = panel(); const lim = v => { L.set('qs_search', v); const k = L.st.config.search_mode === 'depth' ? 'compute_depth' : 'compute_time'; return [L.el('qs_search').value, L.st.config[k], L.stored(k), L.pushed[k]]; };
    const first = [L.el('qs_search').value, L.el('qs_search').min, L.el('qs_search').max];
    same('WIRE-LIMIT: the search box opens on the time, and is clamped, shown, stored and pushed', [first, lim('999999'), lim('3'), lim('')], [[300, 50, 30000], [30000, 30000, 30000, 30000], [50, 50, 50, 50], [50, 50, 50, 50]]);
    L.set('qs_search_mode', 'depth');
    same('WIRE-LIMIT: switching to Depth stores it, pushes it and gives the box the depth and its bounds', [L.st.config.search_mode, L.stored('search_mode'), L.pushed.search_mode, L.el('qs_search').value, L.el('qs_search').max, lim('99')],
        ['depth', 'depth', 'depth', 15, 60, [60, 60, 60, 60]]);
    L.set('qs_search_mode', 'junk'); ok('WIRE-LIMIT: anything but depth is time', L.st.config.search_mode === 'time');
}
// ---- Threads, Memory, Multi Lines ----
{
    const W = panel(), start = ['qs_threads', 'qs_memory', 'qs_lines'].map(i => W.el(i).value);
    const act = (p, id, v, key) => { p.set(id, v); return [p.st.config[key], p.stored(key), p.pushed?.[key], ...p.did(/^(queue|configure|abandon|search)/)]; };
    same('WIRE-ENGOPT: the boxes open on the stored values', start, [2, 64, 1]);
    same('WIRE-ENGOPT: a WASM engine gets Threads and Memory queued and the search restarted', [act(W, 'qs_threads', '5', 'threads'), act(W, 'qs_memory', '256', 'memory')],
        [[5, 5, 5, 'queue_engine_option Threads 5', 'abandon_search', 'search_same_position'], [256, 256, 256, 'queue_engine_option Hash 256', 'abandon_search', 'search_same_position']]);
    same('WIRE-ENGOPT: Multi Lines is stored and searched at the new width', act(W, 'qs_lines', '3', 'multiple_lines'), [3, 3, 3, 'search_again_at_new_width']);
    same('WIRE-ENGOPT: an empty box falls back to a working value', [act(W, 'qs_threads', '', 'threads')[0], act(W, 'qs_memory', '', 'memory')[0], act(W, 'qs_lines', '', 'multiple_lines')[0]], [4, 512, 1]);
    const R = panel({}, {remote: true});
    same('WIRE-ENGOPT: a native host gets both in one configure and is not restarted here', act(R, 'qs_threads', '5', 'threads').slice(3), ['queue_engine_option Threads 5', 'configure {"Threads":5,"Hash":64}']);
}
// ---- the toggles ----
{
    const P = panel({premove: true}), map = new Function(declSrc(src, 'HOTKEY_TOGGLES') + '; return HOTKEY_TOGGLES')();
    ok('WIRE-TOGGLE: a box opens on its stored value', P.el('qs_premove').checked === true && P.el('qs_autoplay').checked === false);
    const bad = Object.entries(map).flatMap(([key, id]) => [true, false].filter(v => { const p = panel({[key]: !v}); p.set(id, v); return !(p.st.config[key] === v && p.stored(key) === v && p.pushed?.[key] === v && p.did(/^keep_alive/).length === 1); }).map(v => key + '=' + v));
    same('WIRE-TOGGLE: every toggle is set, stored and pushed, on and off', bad, []);
    const owner = panel({autoplay: true, help_mode: true}).set('qs_manual', true);
    same('WIRE-TOGGLE: one move owner: the others go off in the settings, the store, the page and the panel',
        [['autoplay', 'help_mode'].map(k => [owner.st.config[k], owner.stored(k), owner.pushed[k], owner.el(map[k]).checked]), owner.did(/^request_clear_hint/).length], [[[false, false, false, false], [false, false, false, false]], 1]);
    same('WIRE-TOGGLE: a toggle with nothing to look up or redraw only stores and pushes', panel().set('qs_premove', true).log, ['keep_alive false true', 'push']);
    const said = (cfg, id, v, re, more) => panel(cfg, more).set(id, v).did(re);
    same('WIRE-TOGGLE: Help Mode off clears the arrows on the site, on does not', [said({help_mode: true}, 'qs_help', false, /clear_hint/), said({}, 'qs_help', true, /clear_hint/)], [['request_clear_hint'], []]);
    same('WIRE-TOGGLE: only the modes that decide who moves mark Autoplay as hand-set and reopen a 4PC position', Object.keys(map).filter(k => said({}, map[k], true, /^(mark_autoplay_overridden|fourpc_forget_last)$/).length === 2), ['autoplay', 'help_mode', 'manual_mode']);
    same('WIRE-TOGGLE: the bar, graph and strip redraw', Object.keys(map).filter(k => said({}, map[k], true, /^redraw_eval_overlay/).length), ['eval_bar', 'eval_history', 'live_stats']);
    const look = k => { const p = panel({[k]: false}).set(map[k], true), s = p.st; return [s.explorer_data, s.explorer_error, s.explorer_error_kind, s.explorer_out_of_book, s.explorer_empty_streak, s.own_book, ...p.did(/^(render_explorer|request_explorer|request_own_book)/)]; };
    const asked = ['render_explorer', 'request_explorer P w', 'request_own_book P w'];
    same('WIRE-TOGGLE: the book toggles look this position up again', [look('explorer'), look('book_play'), look('puzzle_mode')], [['old', 'old', 'old', false, 0, null, ...asked], ['old', 'old', 'old', false, 0, null, ...asked], [null, null, null, false, 0, null, ...asked]]);
    const tb = panel({tablebase: false}), hid = shows(tb, 'qs_tb_show_row'); tb.set('qs_tablebase', true);
    same('WIRE-TOGGLE: Tablebase asks afresh and shows its own row', [hid, shows(tb, 'qs_tb_show_row'), tb.st.tablebase_data, tb.did(/^request_tablebase/)], [false, true, null, ['request_tablebase P w']]);
    const none = panel({tablebase: false, explorer: false}, {state: {last_eval: {fen: ''}}}); none.set('qs_tablebase', true); const a = none.did(/^request_/); none.set('qs_explorer', true);
    same('WIRE-TOGGLE: with no position yet, nothing is looked up', [a, none.did(/^request_/)], [[], []]);
    same('WIRE-TOGGLE: Humanize searches at its own line count', said({}, 'qs_humanize', true, /^search_again/), ['search_again_at_new_width']);
    same('WIRE-TOGGLE: a mode that changes the search drops the old answer', Object.keys(map).filter(k => { const p = panel().set(map[k], true); return p.did(/^abandon_search/).length && p.st.last_eval.fen === ''; }).sort(), ['autoplay', 'clock_mode', 'help_mode', 'manual_mode', 'mirror_mode']);
    const held = panel({}, {state: {setup_fen: 'H'}}).set('qs_help', true);
    same('WIRE-TOGGLE: a set position is searched again in place', [held.did(/^(abandon|search)/), held.st.last_eval.fen], [['abandon_search', 'search_same_position'], 'P w']);
    // Autoplay turned on while `go infinite` runs: its answer is used, not thrown away
    const run = (more = {}, cfg = {}) => { const p = panel(cfg, {...more, state: {search_active: true, ...more.state}}).set('qs_autoplay', true); return [p.did(/^(send_engine_uci|abandon)/).join(), p.st.last_eval.fen, p.pushed?.autoplay]; };
    same('WIRE-TOGGLE: Autoplay on mid-search on our turn stops the search for its move', run(), ['send_engine_uci stop', 'P w', true]);
    same('WIRE-TOGGLE: ...not on theirs, on a native host, with nothing running or before any position', [run({state: {last_eval: {fen: 'P b'}}}), run({remote: true}), run({state: {search_active: false}}), run({state: {last_eval: {fen: ''}}})].map(r => r[0]), Array(4).fill('abandon_search'));
    const off = panel({autoplay: true}, {state: {search_active: true}}).set('qs_autoplay', false); ok('WIRE-TOGGLE: ...and not when it is turned off', off.did(/^send_engine_uci/).length === 0 && off.did(/^abandon/).length === 1, off.log);
}
// ---- the turn switch, the bot row, Detect ----
{
    const P = panel(), sw = P.el('qs_turn_switch'); const n = (f) => { P.log.length = 0; const e = f(); return [P.did(/^flipTurn/).length, !!e?.prevented]; };
    same('WIRE-TURN: a click, Space and Enter flip the side to move, another key does not', [n(() => sw.click()), n(() => sw.fire('keydown', {key: ' '})), n(() => sw.fire('keydown', {key: 'Enter'})), n(() => sw.fire('keydown', {key: 'a'}))], [[1, false], [1, true], [1, true], [0, false]]);
    const game = P.el('qs_bot_game'); const opt = new El({value: 'g1'}, P.log); opt.value = 'g1'; opt.text = 'Game one'; game.options.push(opt); P.set('qs_bot_game', 'g1');
    same('WIRE-BOT: the game is stored and named in full', [P.st.config.bot_trick_game, P.stored('bot_trick_game'), game.title], ['g1', 'g1', 'Game one']);
    const pressed = ['qs_bot_play', 'qs_bot_draw', 'qs_variant_detect'].map(i => { P.log.length = 0; P.el(i).click(); return P.log.join(); });
    same('WIRE-BOT: the two bot buttons and Detect start their own job', pressed, ['run_bot_trick mate', 'run_bot_trick draw', 'detect_variant_clicked #qs_variant_detect']);
}
// ---- engine and variant ----
{
    const pick = (cfg, id, v, more) => { const p = panel(cfg, more).set(id, v); return p; };
    const P = pick({}, 'qs_engine', 'cloud-stockfish-online'), r = P.reloaded;
    same('WIRE-ENGINE: a new engine is stored before the reload, with its search mode', [JSON.parse(r.engine), P.st.config.search_mode, P.el('qs_search_mode').value, P.el('qs_engine').title], ['cloud-stockfish-online', 'depth', 'depth', 'SF 17.1 (online)']);
    const order = P.did(/^(fourpc|stop_current|reload)/); same('WIRE-ENGINE: 4PC remembers the old engine and the old process is freed first', order, ['fourpc_follow_load', 'fourpc_remember_engine cloud-stockfish-online', 'stop_current_engine', 'reload']);
    const kept = (v, e) => pick({variant: v}, 'qs_engine', e).stored('variant');
    same('WIRE-ENGINE: a variant the new engine cannot play goes back to chess, one it can stays', [kept('atomic', 'sf19-native'), kept('fischerandom', 'sf19-native'), kept('atomic', 'fairy-native'), ...['maia', 'maia2', 'maia3', 'elite-leela'].map(e => kept('fischerandom', e))],
        ['chess', undefined, undefined, 'chess', 'chess', 'chess', 'chess']);
    const V = pick({}, 'qs_variant', 'atomic'); same('WIRE-ENGINE: a variant goes through the same path as Detect', [V.log, V.store], [['apply_detected_variant atomic'], {}]);
    const open = panel({engine: 'fairy-native', variant: 'fischerandom'}); ok('WIRE-ENGINE: both menus open on the stored values, the engine named in full', open.el('qs_engine').value === 'fairy-native' && open.el('qs_engine').title.length > 3 && open.el('qs_variant').value === 'fischerandom');
    // which rows an engine has
    const rows = e => { const p = panel({engine: e}); return ['qs_elo_row', 'qs_variant_row', 'qs_maia3_row', 'qs_maia_opp_row', 'qs_maia2_oppo_row', 'qs_fourpc_mode_row'].filter(i => shows(p, i)).map(i => i.slice(3, -4)).join(); };
    same('WIRE-ROWS: each engine shows the rows it has', Object.fromEntries(['stockfish-19-nnue', 'fairy-native', 'cloud-chessapi', 'maia', 'maia2', 'maia3', 'elite-leela', 'tetrarch-native'].map(e => [e, rows(e)])),
        {'stockfish-19-nnue': 'elo,variant', 'fairy-native': 'elo,variant', 'cloud-chessapi': 'variant', maia: '', maia2: 'maia3,maia_opp,maia2_oppo', maia3: 'maia3,maia_opp', 'elite-leela': '', 'tetrarch-native': 'fourpc_mode'});
    const vars = e => panel({engine: e}).root.querySelectorAll('#qs_variant option').filter(o => !o.hidden).map(o => o.value);
    ok('WIRE-ROWS: a Fairy engine offers every variant, the others chess and Chess960', vars('stockfish-19-nnue').sort().join() === 'chess,fischerandom' && vars('fairy-native').length > 5, [vars('stockfish-19-nnue'), vars('fairy-native')]);
}
// ---- the Maia rows ----
{
    const uci = p => p.did(/^send_engine_uci/).map(l => l.replace('send_engine_uci setoption name ', ''));
    const A = panel({engine: 'maia3'}), sl = A.el('qs_maia3_elo'), start = [sl.value, A.el('qs_maia3_val').textContent]; A.set('qs_maia3_elo', '1900', 'input'); const drag = [A.el('qs_maia3_val').textContent, A.st.config.maia3_elo]; A.set('qs_maia3_elo', '1900');
    same('WIRE-MAIA: the rating slider opens on the stored rating, follows the drag, and applies on release', [start, drag, A.st.config.maia3_elo, A.st.config.maia2_self_elo, A.stored('maia3_elo'), A.pushed.maia3_elo, A.did(/^abandon/).length, A.st.last_eval.fen], [['1500', 1500], ['1900', 1500], 1900, 1900, 1900, 1900, 1, '']);
    const B = panel({engine: 'maia2'}).set('qs_maia3_elo', '1900');
    same('WIRE-MAIA: Maia-3 plays both sides at it, Maia-2 only ours, and the next search sends the pair again', [uci(A), uci(B), A.st.search_maia2_elos_set, B.st.search_maia2_elos_set], [['SelfElo value 1900', 'OppoElo value 1900'], ['SelfElo value 1900'], null, null]);
    const btn = p => p.el('qs_maia_opp').kids, pressed = e => btn(panel({engine: e})).map(b => b.getAttribute('aria-pressed')).join();
    const press = (e, i) => { const p = panel({engine: e}); p.log.length = 0; btn(p)[i].click(); return [p.log, p.reloaded && JSON.parse(p.reloaded.engine)]; };
    same('WIRE-MAIA: Same is Maia-3, Theirs is Maia-2; the old net is freed and the choice stored before the reload', [pressed('maia3'), pressed('maia2'), press('maia3', 1), press('maia2', 0), press('maia2', 1)],
        ['true,false', 'false,true', [['stop_current_engine', 'reload'], 'maia2'], [['stop_current_engine', 'reload'], 'maia3'], [[], null]]);
    const O = panel({engine: 'maia2'}), box = O.el('qs_maia2_oppo'), from = [box.value, O.el('qs_maia2_oppo_src').textContent]; O.set('qs_maia2_oppo', '1840');
    ok('WIRE-MAIA: a panel opened after the page gave a rating says so', panel({engine: 'maia2'}, {state: {maia2_oppo_from_page: true}}).el('qs_maia2_oppo_src').textContent === 'Read from the page');
    same('WIRE-MAIA: the opponent box opens on its rating and says where it comes from; a typed one is rounded, stored and sent', [from, box.value, O.stored('maia2_oppo_elo'), O.pushed.maia2_oppo_elo, uci(O)], [['1600', 'Used if the page shows none'], '1850', 1850, 1850, ['OppoElo value 1850']]);
}
// ---- Elo, Memory label, sliders ----
{
    const E = panel({elo: 1500}), stops = E.fns.elo_stops('stockfish-19-nnue'), el = E.el('qs_elo'), at = stops[+el.value];
    const lbl = v => { E.set('qs_elo', v, 'input'); return E.el('qs_elo_val').textContent; };
    ok('WIRE-ELO: the slider opens on the stop nearest the stored Elo', Math.abs(at - 1500) <= 25 && el.max === String(stops.length - 1), [at, el.max]);
    same('WIRE-ELO: the label follows the drag and nothing is stored yet', [lbl(0), lbl(3), lbl(stops.length - 1), E.stored('elo')], ['Off / Full strength', stops[3], `${stops[stops.length - 2]}+ / Full strength`, undefined]);
    E.set('qs_elo', 3); same('WIRE-ELO: on release the Elo is stored before the reload', JSON.parse(E.reloaded.elo), stops[3]);
    const M = panel(), painted = M.did(/^paint_memory_label/).length; M.set('qs_memory', '128', 'input');
    same('WIRE-RANGE: the Memory label is painted at the start and while dragging', [painted, M.did(/^paint_memory_label/).length], [1, 1]);
    const R = panel({memory: 2064}), fill = R.el('qs_memory').style['--fill']; R.set('qs_memory', '32', 'input');
    same('WIRE-RANGE: every slider is filled up to its value, at the start and while dragging', [fill, R.el('qs_memory').style['--fill'], R.root.querySelectorAll('input[type=range]').every(r => r.style['--fill'])], ['50%', '0%', true]);
}
// ---- panel style, tablebase display, playstyle, 4PC mode ----
{
    const P = panel(), op = [P.el('qs_opacity').value, P.el('qs_opacity_val').textContent, P.el('qs_dock').value]; P.set('qs_opacity', '55', 'input'); const drag = [P.el('qs_opacity_val').textContent, P.log.length]; P.set('qs_opacity', '55'); const sent = [...P.log]; P.set('qs_dock', 'right');
    same('WIRE-STYLE: opacity and dock open on the panel\'s own style and are sent on change', [op, drag, sent, P.log], [['80', '80', 'left'], ['55', 0], ['send_panel_style {"opacity":55}'], ['send_panel_style {"dock":"right"}']]);
    const hid = p => [shows(p, 'qs_opacity_row'), shows(p, 'qs_dock_row')];
    same('WIRE-STYLE: both rows are for the in-page panel only; no dock is free', [hid(P), hid(panel({}, {state: {IS_CONTENT_SCRIPT: false}})), panel({}, {style: {}}).el('qs_dock').value, panel({}, {style: {}}).el('qs_opacity').value], [[true, true], [false, false], 'free', '100']);
    const T = panel({tablebase_show: 'engine'}), was = [T.el('qs_tb_show').value, shows(T, 'qs_tb_show_row'), shows(panel({tablebase: false}), 'qs_tb_show_row')]; T.set('qs_tb_show', 'tablebase'); const did = [T.st.config.tablebase_show, T.stored('tablebase_show'), T.pushed.tablebase_show, T.did(/^(draw_moves|update_evaluation)/)]; T.set('qs_tb_show', 'junk');
    same('WIRE-TB: the tablebase display opens on its value, is stored, pushed and repainted, and junk is both', [was, did, T.st.config.tablebase_show], [['engine', true, false], ['tablebase', 'tablebase', 'tablebase', ['draw_moves', 'update_evaluation LINE']], 'both']);
    const S = panel({playstyle: 'quiet'}), style = v => { S.set('qs_playstyle', v); return [S.st.config.playstyle, S.stored('playstyle'), S.pushed.playstyle, S.did(/^search_again/).length]; }, first = [S.el('qs_playstyle').value, panel({playstyle: ''}).el('qs_playstyle').value, panel().did(/^update_playstyle_row/).length];
    same('WIRE-STYLE: the playstyle opens on its value, is stored and pushed, and junk is balanced', [first, style('fighter'), style('junk')], [['quiet', 'balanced', 1], ['fighter', 'fighter', 'fighter', 0], ['balanced', 'balanced', 'balanced', 0]]);
    const wide = panel(); wide.st.effective_multipv = () => (wide.st.config.playstyle === 'balanced' ? 1 : 2); wide.set('qs_playstyle', 'quiet');
    ok('WIRE-STYLE: a style that needs a second line searches again', wide.did(/^search_again/).length === 1, wide.log);
    const Q = panel({engine: 'tetrarch-native'}), m0 = [Q.el('qs_fourpc_mode').value, panel({fourpc_mode: ''}).el('qs_fourpc_mode').value]; Q.set('qs_fourpc_mode', 'teams');
    same('WIRE-4PC: the mode opens on its value, is stored and pushed, and the same board is analysed again', [m0, Q.st.config.fourpc_mode, Q.stored('fourpc_mode'), Q.pushed.fourpc_mode, Q.did(/^fourpc_forget/).length], [['ffa', 'auto'], 'teams', 'teams', 'teams', 1]);
}

// ---- messages from the page ----
{
    const MSG = ['on_panel_message', 'show_move_dropped', 'note_page_clocks', 'MOVE_DROPPED_HOLD_MS'];
    const send = async (msg, over = {}, sender = {}) => { const st = {log: [], config: {engine: 'x'}, PANEL_BOOTED: true, MY_TAB_ID: 7, fen_request_inflight: true, fen_request_timer: 'T', last_clocks: null, game_max_clock_s: 100, idle_hold_until: 0, last_pos: {moves: ''}, last_eval: {fen: 'P w'},
        clearTimeout: t => st.log.push('clearTimeout ' + t), i18n: (k, d, v) => k + ':' + (v?.user ?? ''), resolve_click_tab: id => Promise.resolve(id), chrome: {runtime: {sendMessage: m => { st.log.push('worker ' + JSON.stringify(m)); return over.worker ? over.worker() : Promise.resolve({}); }}}, console: {warn: (...a) => st.log.push('warn ' + a.join(' ')), log() {}}, Date: {now: () => 50000}, ...over.state};
        const out = world(MSG, st).on_panel_message(msg, sender); let settled; try { settled = await out; } catch (e) { settled = 'REJECTED'; } return {st, log: st.log, out, settled}; };
    (async () => {
        const quiet = async (...a) => (await send(...a)).log;
        same('MSG: a closed panel and another tab\'s message do nothing', [await quiet({pullConfig: true}, {state: {PANEL_BOOTED: false}}), await quiet({pullConfig: true}, {}, {tab: {id: 8}}), await quiet({pullConfig: true}, {}, {tab: {id: 7}}), await quiet({pullConfig: true})], [[], [], ['push_config'], ['push_config']]);
        const D = await send({moveDropped: {reason: 'r'}, pullConfig: true}); ok('MSG: a dropped move is explained and ends there', D.log.length > 0 && !D.log.includes('push_config'), D.log);
        same('MSG: a message it does not know does nothing', await quiet({hello: true}), []);
        same('MSG: a failed resign, the drawn arrows and a streaming opponent each go to their own part', [await quiet({gameActionFailed: true, reason: 'r'}), await quiet({userArrows: []}), await quiet({streamerNotice: true, username: 'u'})], [['resign_gave_up r'], ['set_user_arrows []'], ['set_idle_reason panel.msg.opp_streaming:u']]);
        const F = await send({fenresponse: true, dom: 'D', puzzlePage: 'pp', fourPCPage: '4p', clocks: {mine: 180, theirs: 170}, opponent: 'opp'});
        same('MSG: a position reply frees the poll, notes the clock and the opponent, and is adopted last', [F.st.fen_request_inflight, F.st.last_clocks, F.st.game_max_clock_s, F.log],
            [false, {mine: 180, theirs: 170, at: 50000}, 180, ['sync_puzzle_mode_to_page pp', 'sync_fourpc_engine_to_page 4p', 'clearTimeout T', 'maia2_oppo_page_gone', 'maybe_opponent_prep opp', 'adopt_pushed_position {"fenresponse":true,"dom":"D","puzzlePage":"pp","fourPCPage":"4p","clocks":{"mine":180,"theirs":170},"opponent":"opp"}']]);
        const base = await send({fenresponse: true, dom: 'no', clocks: {mine: 60}}); ok('MSG: a page with no board is not adopted, and the longest clock seen stays', !/adopt_/.test(base.log.join()) && base.st.game_max_clock_s === 100 && !/opponent_prep/.test(base.log.join()), base.log);
        const elo = async (engine, oppRating) => (await quiet({fenresponse: true, dom: 'no', oppRating}, {state: {config: {engine}}})).filter(l => /maia2/.test(l)).join();
        same('MSG: the page\'s rating is for Maia-2 only, and is not stored', [await elo('maia2', 1700), await elo('maia2', 0), await elo('maia3', 1700)], ['set_maia2_oppo 1700 false', 'maia2_oppo_page_gone', 'maia2_oppo_page_gone']);
        const clock = async (at, clocks) => (await send({fenresponse: true, dom: 'no', clocks}, {state: {last_clocks: at == null ? null : {mine: 9, at}}})).st.last_clocks;
        same('MSG: one push without a clock keeps the last clock, a stale one is dropped after 3 s', [await clock(47000), await clock(46999), await clock(null)], [{mine: 9, at: 47000}, null, null]);
        const who = {tab: {id: 7}, documentId: 'doc'};
        same('MSG: warming goes to the worker with the tab and page; the Python backend needs none', [await quiet({warm: true}, {}, who), await quiet({warm: true, backend: 'py'}, {}, who)], [['worker {"cdpWarm":true,"tabId":7,"docId":"doc"}'], []]);
        const lost = () => Promise.reject(new Error('gone')), refused = () => Promise.resolve({error: 'no'});
        same('MSG: a worker that refuses or is gone never rejects into the page', [(await send({warm: true}, {worker: refused}, who)).log.at(-1), (await send({warm: true}, {worker: lost}, who)).settled, (await send({hover: true, legs: 1}, {worker: lost}, who)).settled], ['warn CDP warm failed: no', undefined, undefined]);
        same('MSG: a hover goes to the worker for the game tab, not with the Python backend', [await quiet({hover: true, legs: [1], rect: 2}, {}, who), await quiet({hover: true, backend: 'py'}, {}, who)], [['worker {"cdpHover":true,"tabId":7,"legs":[1],"rect":2}'], []]);
        const click = {dispatch_click_event: (...a) => Promise.resolve(['C', ...a]), dispatch_drag_event: (...a) => Promise.resolve(['D', ...a])};
        same('MSG: a click and a drag are awaited by the page, with every coordinate', [(await send({click: true, x: 1, y: 2, travelMs: 3, sentAt: 4, backend: 'b', through: 't'}, {state: click}, who)).settled, (await send({drag: true, x1: 1, y1: 2, x2: 3, y2: 4, travelMs: 5, backend: 'b', through: 't'}, {state: click}, who)).settled],
            [['C', 1, 2, 7, 3, 4, 'b', 't'], ['D', 1, 2, 3, 4, 7, 5, 'b', 't']]);
    })().catch(e => { fails++; console.log('FAIL MSG threw: ' + (e && e.stack || e)); });
}
// ---- whose turn it is, and what the opponent spent ----
{
    const turn = (over, fen = 'B w') => { const st = {turn: 'w', turn_override: null, turn_detected_prev: 'w', turn_detected_board: 'B', flip_fen_turn: f => 'B b', is_legal_position: () => true, ...over}; const r = world(['apply_turn_override'], st).apply_turn_override({fen, startFen: 'S', moves: 'm'}); turn.seen = [st.turn_detected_prev, st.turn_detected_board].join(); return [r.fen, r.startFen, r.moves, st.turn, st.turn_override]; };
    same('TURN: a hand-set side holds on the same board and drops the move list that contradicts it', [turn({}), turn({turn_override: 'b'}), turn({turn_override: 'w'})], [['B w', 'S', 'm', 'w', null], ['B b', 'B b', '', 'b', 'b'], ['B w', 'S', 'm', 'w', 'w']]);
    same('TURN: it ends on the next position, and when the flipped board is not legal', [turn({turn_override: 'b'}, 'C w'), turn({turn_override: 'b', is_legal_position: () => false})], [['C w', 'S', 'm', 'w', null], ['B w', 'S', 'm', 'w', null]]);
    turn({}, 'C b'); same('TURN: what the page showed is remembered, so the next push can tell a new position', turn.seen, 'b,C');
    const spend = (over) => { const st = {turn: 'w', last_eval: {fen: 'old'}, opp_clock_mark: null, last_clocks: null, opp_spend: 'was', opp_turn_at: 0, our_turn_at: 0, our_side: () => 'white', Date: {now: () => 90000}, ...over}; world(['note_opponent_spend'], st).note_opponent_spend('new'); return [st.opp_spend, st.opp_clock_mark, st.opp_turn_at, st.our_turn_at]; };
    same('SPEND: their last think is mark minus clock plus increment, never negative', [spend({opp_clock_mark: 100, last_clocks: {theirs: 92, increment: 2}}), spend({opp_clock_mark: 100, last_clocks: {theirs: 120, increment: 0}})], [[10, 92, 0, 90000], [0, 120, 0, 90000]]);
    same('SPEND: without an increment it is the wall clock; without a clock it is unknown', [spend({opp_clock_mark: 100, last_clocks: {theirs: 92}, opp_turn_at: 85000}), spend({})], [[5, 92, 0, 90000], [null, null, 0, 90000]]);
    same('SPEND: on their turn the wait starts and the first clock is marked once; the same position changes nothing', [spend({turn: 'b', last_clocks: {theirs: 92}}), spend({turn: 'b', opp_clock_mark: 100, last_clocks: {theirs: 92}}), spend({last_eval: {fen: 'new'}, last_clocks: {theirs: 92}})], [['was', 92, 90000, 0], ['was', 100, 90000, 0], ['was', null, 0, 0]]);
}
// ---- a new position: the paint, the clicks, the fresh game, the countdown ----
{
    const go = (name, state, ...args) => { const st = {log: [], config: {}, ...state}; const r = world([name], st)[name](...args); return {st, log: st.log, r}; };
    const paint = (config, board) => go('paint_new_position', {config, board: board ?? {position(f) { B.push(f); }}}, 'F').log, B = [];
    same('POS: a new position gives the board back from 4PC, then clears the arrows, the book marks and the page badge', [paint({class_on_board: true}), paint({}), B], [['hide_4pc_board', 'clear_annotations', 'clear_book_annotations', 'send_to_active_tab {"clearMoveClass":true}'], ['hide_4pc_board', 'clear_annotations', 'clear_book_annotations'], ['F', 'F']]);
    same('POS: a board that is not built yet does not stop the position', go('paint_new_position', {board: null}, 'F').log, ['hide_4pc_board']);
    const sent = [], warm = cfg => { sent.length = 0; const st = {config: {autoplay: true, ...cfg}, clicker_warmed: false, chrome: {runtime: {sendMessage: m => sent.push(m)}}}; const f = world(['warm_click_path'], st).warm_click_path; f(); f(); return sent.length; };
    same('POS: Autoplay warms the click path once per panel; modes that never click do not', [warm({}), sent, warm({autoplay: false}), warm({help_mode: true}), warm({manual_mode: true}), warm({python_autoplay_backend: 'py'})], [1, sent, 0, 0, 0, 0]);
    const G = go('reset_for_new_game', {opp_spend: 5, opp_clock_mark: 5, last_our_eval: 5, opp_turn_at: 5, explorer_out_of_book: true, explorer_data: 5, explorer_empty_streak: 5, game_max_clock_s: 900, eval_history: ['h'], eval_history_game: 'g', eval_history_side: 's', eval_seen: [1], ply_facts: [1]});
    const {opp_spend, opp_clock_mark, last_our_eval, opp_turn_at, explorer_out_of_book, explorer_data, explorer_empty_streak, game_max_clock_s, eval_history, eval_seen, ply_facts} = G.st;
    same('POS: a new game forgets the old clock, book and eval history, after the stats took them', [[opp_spend, opp_clock_mark, last_our_eval, opp_turn_at], [explorer_out_of_book, explorer_data, explorer_empty_streak], game_max_clock_s, [eval_history, eval_seen, ply_facts], G.log],
        [[null, null, null, 0], [false, null, 0], 0, [[], [], []], ['reset_opponent_prep', 'reset_end_game', 'session_note_game ["h"] g s']]);
    const held = (d, f) => { const r = go('restore_held_turn', {puzzle_deferred: d, last_eval: {fen: f}, turn: 'x'}); return [r.st.turn, ...r.log]; };
    same('POS: a misread gives the turn back to the held position', [held(null, 'A b'), held({fen: 'D w'}, 'A b'), held(null, '')], [['b', 'update_turn_badge A b'], ['w', 'update_turn_badge D w'], ['x']]);
    const count = (cfg, est = {ms: 2000, source: 'S'}) => go('start_move_countdown', {config: {autoplay: true, ...cfg}, search_start: 1000, humanize_roll: null, estimated_move_total_ms: () => est, roll_humanize_category: f => ({category: 'roll ' + f})}, 'F').log;
    same('POS: the countdown runs to the estimated move, with the Humanize roll; not in a mode that does not move', [count({}), count({humanize: true}), count({}, null), ...['help_mode', 'puzzle_mode', 'manual_mode'].map(m => count({[m]: true})), count({autoplay: false})], [['set_move_countdown 3000 S null'], ['set_move_countdown 3000 S roll F'], [], [], [], [], []]);
    const timers = [], P = {log: [], config: {}, puzzle_deferred: null, puzzle_defer_timer: 'old', puzzle_answered: null, PUZZLE_LOOKUP_WAIT_MS: 1500, puzzle_key: f => 'k' + f, console: {warn() {}}, setTimeout: (f, ms) => { timers.push([f, ms]); return 'new'; }, clearTimeout: t => P.log.push('clear ' + t)};
    const defer = world(['defer_for_puzzle_database'], P).defer_for_puzzle_database, first = [...(defer({fen: 'F', startFen: 'S', moves: 'm'}, false), P.log)]; P.log.length = 0; defer({fen: 'F', startFen: 'S', moves: 'm'}, true); const again = [...P.log]; P.log.length = 0; timers[0][0]();
    same('POS: the puzzle database gets its wait once; then the search goes on without it', [first, again, timers.map(t => t[1]), P.puzzle_deferred, P.puzzle_defer_timer, P.puzzle_answered, P.log], [['abandon_search', 'toggle_calculating true', 'clear old'], ['abandon_search', 'toggle_calculating true'], [1500], {fen: 'F', startFen: 'S', moves: 'm'}, 'new', 'kF', ['release_deferred_search F']]);
}
// ---- how long a search may take ----
{
    const size = (over = {}, our_turn = true) => { const st = {log: [], config: {compute_time: 300, autoplay: true, variant: 'chess', ...over.config}, MOVE_MARGIN: 100, HZ_LOW_CLOCK_SEARCH_MS: 60, FIRST_MOVE_SEARCH_MS: 250, TIME_TROUBLE_SEARCH_MS: 120, paced_move_target_ms: () => over.pace ?? null, humanize_presearch_ms: () => over.hz ?? null, pace_search_cap_ms: () => over.cap ?? 5000, hz_clock_rail: () => over.rail ?? Number.MAX_VALUE,
        hz_search_ms: (ms, f, cap) => Math.min(ms, cap), clock_aware: () => !!over.clock, first_move: () => !!over.first, in_time_trouble: () => !!over.trouble, Chess: function () { this.moves = () => Array(over.moves ?? 20); }}; const r = world(['size_search'], st).size_search('F', our_turn); return [r.movetime, r.depth_ceiling]; };
    same('SIZE: the plain search is the set time; a pace or a Humanize think makes it longer, never shorter', [size(), size({pace: {ms: 2100}}), size({pace: {ms: 200}}), size({hz: 1600}), size({hz: 100})], [[300, null], [2000, 4900], [300, 4900], [1500, null], [300, null]]);
    same('SIZE: on a low clock the pace is the limit, and never under 50 ms', [size({pace: {ms: 220, lowClock: true}}), size({pace: {ms: 90, lowClock: true}})], [[120, 4900], [50, 4900]]);
    same('SIZE: the clock caps our own move only, and is the ceiling of a depth search', [size({pace: {ms: 9000}, cap: 2000}), size({pace: {ms: 9000}, cap: 2000}, false), size({hz: 9000, rail: 2000}), size({hz: 9000, rail: 2000}, false), size({hz: 9000, rail: 2000, config: {manual_mode: true}}), size({pace: {ms: 9000}, cap: 2000, config: {puzzle_mode: true}})],
        [[2000, 1900], [8900, null], [2000, 1900], [8900, null], [8900, null], [8900, null]]);
    same('SIZE: the first move and a forced move are short, time trouble beats both', [size({first: true, config: {humanize: true, compute_time: 900}}), size({first: true, config: {compute_time: 900}}), size({moves: 1, hz: 4000}), size({trouble: true}), size({trouble: true, pace: {ms: 4000}}), size({first: true, config: {humanize: true}, hz: 9000, rail: 2000})], [[250, null], [900, null], [300, null], [120, null], [120, 4900], [250, 250]]);
    const lim = (config = {}, s = {}, over = {}) => { const st = {config: {autoplay: true, ...config}, NATIVE_MAX_RT: 120000, REMOTE_HTTP_MAX_RT: 25000, uses_native: () => !!over.native, uses_cloud: () => !!over.cloud, searching_by_depth: () => !!over.depth, in_time_trouble: () => !!over.trouble, analysis_limit_value: () => over.limit ?? null}; const r = world(['remote_search_limits'], st).remote_search_limits({our_turn: true, movetime: 300, depth_ceiling: null, want_multipv: 1, ...s}); return [r.rt, r.limit_depth, r.limit_nodes]; };
    same('LIMIT: our move gets its time; Help, Manual, no Autoplay and pondering get an hour', [lim(), lim({help_mode: true}), lim({manual_mode: true}), lim({autoplay: false}), lim({ponder: true}), lim({ponder: true}, {our_turn: false}), lim({}, {our_turn: false})].map(r => r[0]), [300, 3600000, 3600000, 3600000, 300, 3600000, 300]);
    same('LIMIT: a native search and the HTTP engine are always capped', [lim({help_mode: true}, {}, {native: true}), lim({help_mode: true}, {want_multipv: 3}, {native: true}), lim({engine: 'remote', help_mode: true}, {movetime: 90000})].map(r => r[0]), [120000, 300, 25000]);
    same('LIMIT: an Analysis Limit replaces the hour: time as typed, depth and nodes under a ceiling', [lim({help_mode: true, analysis_limit_mode: 'time'}, {}, {limit: 5000}), lim({help_mode: true, analysis_limit_mode: 'depth'}, {}, {limit: 22}), lim({help_mode: true, analysis_limit_mode: 'nodes'}, {}, {limit: 900, native: true})], [[5000, null, null], [3600000, 22, null], [60000, null, 900]]);
    same('LIMIT: by depth the time is only the ceiling, except in time trouble and on a cloud engine', [lim({}, {}, {depth: true, native: true}), lim({}, {depth_ceiling: 2000}, {depth: true, native: true}), lim({engine: 'remote'}, {}, {depth: true}), lim({}, {}, {depth: true, trouble: true}), lim({}, {}, {depth: true, cloud: true})].map(r => r[0]), [120000, 2000, 25000, 300, 300]);
    const wasm = (config = {}, over = {}, s = {}) => { const st = {log: [], config: {autoplay: true, compute_depth: 15, ...config}, TIME_TROUBLE_SEARCH_MS: 120, analysis_go_args: () => over.limit, searching_by_depth: () => !!over.depth, in_time_trouble: () => !!over.trouble}; world(['send_wasm_go'], st).send_wasm_go({our_turn: true, movetime: 300, depth_ceiling: null, ...s}); return st.log.join('|').replace(/send_engine_uci /g, ''); };
    same('LIMIT: the same rules as a WASM go', [wasm(), wasm({help_mode: true}), wasm({manual_mode: true}, {limit: 'nodes 900'}), wasm({ponder: true}, {}, {our_turn: false}), wasm({ponder: true}), wasm({}, {depth: true}), wasm({}, {depth: true}, {depth_ceiling: 2000}), wasm({}, {depth: true, trouble: true})],
        ['go movetime 300', 'go infinite', 'go nodes 900', 'go infinite', 'go movetime 300', 'go depth 15', 'go depth 15 movetime 2000', 'go movetime 120']);
}
