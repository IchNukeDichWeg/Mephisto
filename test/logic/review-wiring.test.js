// Logic checks: the Review page's real onInit, run against a fake page built from the real review.html.
// onInit is a list of wiring calls; a call dropped from it, or a wiring function that throws on the real
// markup, leaves buttons dead with every other check green (they run the named functions alone).
// Run alone with: node test/logic/review-wiring.test.js
const {fs, vm, ROOT, ok, eq, reviewSource, settings} = require('./harness');
const {sink, fakePage, fakeWindow, listenerMap, wronglyStored, moduleBody} = require('../fake-page');
const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
const src = reviewSource();

// the page: review.html as a fake DOM (test/fake-page.js), plus the contents list's links watchToc reads
const TOC = {'#toc a[href^="#rv-"]': e => e.tag === 'a' && (e.attrs.href || '').startsWith('#rv-')};

// ---- the page script in a context: its imports become stubs, __define() keeps the page object ----
const {imports, body} = moduleBody(src);
const store = {rv_limit_kind: 'time', rv_limit_time: 2500, rv_multipv: 3, rv_engine: 'stockfish-17-lite', rv_variant: 'chess', rv_mode: 'own', rv_ee_tier: 'card', rv_human: 'maia', rv_maia_band: 1500, rv_maia3_elo: 1500};
// `more`: further context names over the stubs, and `more.store` over the stored settings
function boot(more = {}) {
    const kept = more.store || store;
    const P = fakePage(html, TOC), win = fakeWindow({mephistoApplyLanguage: async () => {}});
    const advanced = [], seen = {observed: 0, storage: []};
    const stubs = {
        wirePgnDrop: (zone, box) => { P.dropZone = !!zone && !!box; }, refreshLimitWarnings() {},
        SettingsPage: {prototype: {wireAdvanced() { advanced.push('folds'); }, nameControls() {}, wireSteppers() { advanced.push('steppers'); }}},
        eeCached: async () => null, sfCached: async () => null, charmCached: async () => null, eeVersion: async () => '1.0', eeSwept: () => null, eeNewer: () => false,
        eeTier: () => ({build: 'sf18', label: 'Card', depth: 10}), EE_TIERS: {card: {label: 'Card', depth: 10, build: 'sf18'}, full: {label: 'Full', depth: 20, build: 'sf18'}}, SF16_BUILD: 'sf16'};
    const c = vm.createContext({console, Promise, Math, JSON, String, Number, Object, Array, Set, Map, Error, Symbol, isFinite, parseInt, parseFloat, URL, Blob: function () {},
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, document: P.doc, window: win, navigator: {hardwareConcurrency: 8, clipboard: sink},
        MutationObserver: function () { return {observe() { seen.observed++; }}; }, MephistoI18n: {t: (k, d) => d, errMsg: e => String(e), errText: k => k},
        MephistoConfig: {ONE_PASS_ENGINES: settings.ONE_PASS_ENGINES, ready: Promise.resolve(), get: k => (k in kept ? JSON.stringify(kept[k]) : null), set: (k, v) => { kept[k] = JSON.parse(v); }},
        chrome: {storage: {local: {get: async (k) => { seen.storage.push(k); return {}; }}}, runtime: {sendMessage: async () => ({})}}, __stubs: stubs, __define: d => { c.__page = d.page; }, ...more});
    c.self = c; c.globalThis = c;
    vm.runInContext(`(() => { ${fs.readFileSync(ROOT + '/src/options/util/rows.js', 'utf8').replace('export function', 'function')}\nbuildRows(document); })()`, c, {filename: 'rows.js'});   // as options.js does with every page
    for (const f of ['src/scripts/idb-kv.js', 'lib/chess.js', 'src/scripts/lru.js', 'src/scripts/classify-core.js', 'src/popup/parts.js', 'src/popup/chess-utils.js', 'src/popup/humanize-core.js', 'src/options/pages/review/review-core.js', 'src/scripts/native-client.js', 'src/options/util/engines.js', 'src/options/pages/review/review-state.js', 'src/options/pages/review/review-judge.js', 'src/options/pages/review/review-store.js', 'src/options/pages/review/review-practice.js'])
        vm.runInContext(fs.readFileSync(ROOT + '/' + f, 'utf8'), c, {filename: f});
    // the native host probe asks through this; counted, and answered "not installed"
    const asked = [];
    c.MephistoEngines.nativeHostAvailable = async (id) => { asked.push(id); return false; };
    // a module: its own scope (engines.js's top-level names would clash otherwise) and strict mode
    vm.runInContext(`(() => { 'use strict';\nconst {${imports.filter(n => n in stubs).join(', ')}} = __stubs;\n` + imports.filter(n => !(n in stubs)).map(n => `const ${n} = () => {};`).join('\n')
        + '\n' + body + '\n})();', c, {filename: 'review.js'});
    return {P, win, c, advanced, asked, seen};
}

// the page's elements are replaced, as a route change does: by a fresh page, or by none of this one's
const putPage = (P, next = {all: [], byId: {}}) => { P.all.splice(0, P.all.length, ...next.all); Object.keys(P.byId).forEach(k => delete P.byId[k]); Object.assign(P.byId, next.byId); };

(async () => {
    const B = boot();
    let threw = null;
    try { await B.c.__page.onInit(); } catch (e) { threw = e.stack || String(e); }
    ok('REVIEW-WIRE: onInit runs to the end on the real review.html', threw === null, threw);
    const parts = (box, part) => B.P.byId[box].parentElement.querySelectorAll(part).length;
    eq('REVIEW-ROWS: the options shell draws the switches and the -/+ of a number, so the page brings none and each is there once',
        [['rv_explain', 'rv_human_report', 'rv_strength', 'rv_book', 'rv_pgn_evals', 'rv_keep'].map(id => parts(id, '.set-tgl')).join(), ['rv_limit_num', 'rv_multipv', 'rv_maia3_elo'].map(id => parts(id, '.set-step-btn')).join()], ['1,1,1,1,1,1', '2,2,2']);
    const map = listenerMap(B.P);
    // Every other control of the page is wired by onInit, but these: the consent dialog's two buttons are bound
    // when it opens (ccrConsent), and the fetch site, user name, Lichess study id and budget box are only read.
    const READ_ONLY = ['rv_ccr_accept', 'rv_ccr_decline', 'rv_fetch_site', 'rv_li_study', 'rv_user'];
    const controls = B.P.all.filter(e => e.id && ['button', 'select', 'input', 'textarea'].includes(e.tag)).map(e => e.id);
    const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));   // not the page's order
    // A control named like its setting is changed as a person does it, and must be stored once, as it reads. The others'
    // listeners are counted: a dropped wiring call or a doubled one changes this map.
    const S = boot({store: {...store}}), defaults = vm.runInContext('CFG_DEFAULTS', S.c); await S.c.__page.onInit();
    const settings = Object.fromEntries(controls.filter(id => id in defaults && !READ_ONLY.includes(id)).map(id => [id, S.P.byId[id]]));
    eq('REVIEW-WIRE: every setting a person changes is stored, once and as it reads', wronglyStored(settings, S.c.MephistoConfig), []);
    eq('REVIEW-WIRE: every other button, select and box of the page has a listener, bar the ones only read', controls.filter(id => !(id in settings) && !map[id] && !READ_ONLY.includes(id)), []);
    eq('REVIEW-WIRE: ...and the read-only ones still exist and have none', READ_ONLY.filter(id => !controls.includes(id) || map[id]), []);
    eq('REVIEW-WIRE: the listeners of the controls that are no setting', sorted(Object.fromEntries(Object.entries(map).filter(([id]) => !(id in settings)))), sorted({
        rv_pgn: 'input:1', rv_file_btn: 'click:1', rv_file: 'change:1', rv_clip_btn: 'click:1', rv_sample_btn: 'click:1', rv_clear_btn: 'click:1', rv_fetch_btn: 'click:1',
        rv_game_select: 'change:1', rv_depth_preset: 'change:1', rv_limit_num: 'input:1 change:1', rv_cpu: 'change:1', rv_change: 'click:1', rv_run: 'click:1', rv_run_all: 'click:1', rv_stop: 'click:1',
        rv_export: 'click:1', rv_fit: 'click:1', rv_fit_w: 'click:1', rv_fit_b: 'click:1', rv_fit_cancel: 'click:1', rv_ccr_run: 'click:1', rv_ccr_copy: 'click:1', rv_ccr_save: 'click:1',
        rv_ccr_ticket: 'click:1', rv_ee_get: 'click:1', rv_ee_run: 'click:1', rv_ee_update: 'click:1', rv_ee_forget: 'click:1', rv_sf_get: 'click:1', rv_sf_forget: 'click:1',
        rv_charm_get: 'click:1', rv_charm_forget: 'click:1', rv_turning: 'click:1', rv_moves: 'click:1', rv_first: 'click:1', rv_prev: 'click:1', rv_next: 'click:1', rv_last: 'click:1',
        rv_prev_mistake: 'click:1', rv_next_mistake: 'click:1', rv_findable: 'click:1', rv_flip: 'click:1', rv_pgn_copy: 'click:1', rv_pgn_save: 'click:1', rv_card_copy: 'click:1',
        rv_card_save: 'click:1', rv_li_import: 'click:1', rv_li_study_btn: 'click:1', rv_practise: 'click:1', rv_keep_clear: 'click:1', 'rv-human': 'click:1', 'rv-strength': 'click:1',
        rv4_first: 'click:1', rv4_prev: 'click:1', rv4_next: 'click:1', rv4_last: 'click:1'}));
    eq('REVIEW-WIRE: the drop zone, the -/+ buttons, the Advanced folds, the keys and the page-leave hooks are wired once',
        [B.P.dropZone, B.advanced.join(), (B.P.doc.L.keydown || []).length, (B.win.L.pagehide || []).length], [true, 'steppers,folds', 1, 1]);
    // the calls that wire no listener: the tooltips, the contents list's watcher, the budget box filled
    // from the stored time, and the panel's Review Game asked for
    await new Promise(r => setImmediate(r));
    eq('REVIEW-WIRE: the contents watcher, the budget box and the panel\'s game are set up',
        [B.seen.observed > 0, B.P.byId.rv_limit_num.value, B.seen.storage], [true, '2.5', ['mephisto_review_pgn']]);
    const natives = vm.runInContext('self.MephistoEngines.ENGINES.filter(e => e.kind === "native" && !e.only).map(e => e.id)', B.c);
    eq('REVIEW-WIRE: the page asks every native engine host whether it is installed', [natives.length > 0, B.asked.slice().sort()], [true, natives.slice().sort()]);

    // Fetch games with this month refused: the older games load, and the line under them names what is missing
    const {byId} = B.P;
    B.c.AbortSignal = AbortSignal;
    B.c.fetch = async (u) => (/archives$/.test(u) ? {ok: true, json: async () => ({archives: ['https://x/games/2026/11', 'https://x/games/2026/12']})}
        : /2026\/12$/.test(u) ? {ok: false, status: 429} : {ok: true, json: async () => ({games: [{pgn: '[White "a"]\n\n1. e4 e5 *'}]})});
    byId.rv_user.value = 'someone';
    byId.rv_fetch_btn.click();
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    eq('REVIEW-WIRE: a fetch that lost a month keeps the "games read" line and adds the warning, in red',
        [/e4 e5/.test(byId.rv_pgn.value), byId.rv_pgn_status.textContent, byId.rv_pgn_status.classes.has('rv-bad'), byId.rv_fetch_btn.disabled],
        [true, '1 game read - {n} moves. The games of {month} are missing: chess.com did not send them. Fetch again in a minute.', true, false]);
    eq('REVIEW-WIRE: the first name fetched fills My usernames, and is stored', [byId.rv_me.value, store.rv_me], ['someone', 'someone']);
    byId.rv_user.value = 'opponent'; byId.rv_fetch_btn.click();
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    eq('REVIEW-WIRE: ...a later one does not replace it', [byId.rv_me.value, store.rv_me], ['someone', 'someone']);
    byId.rv_clear_btn.click();

    // A revisit re-runs onInit on a fresh page while the module lives on: the page-level hooks are not doubled.
    const doc2 = fakePage(html, TOC);
    putPage(B.P, doc2);
    let threw2 = null;
    try { await B.c.__page.onInit(); } catch (e) { threw2 = e.stack || String(e); }
    eq('REVIEW-WIRE: a revisit wires the new page the same way, and the document and window hooks stay single',
        [threw2, JSON.stringify(listenerMap(B.P)) === JSON.stringify(map), (B.P.doc.L.keydown || []).length, (B.win.L.pagehide || []).length], [null, true, 1, 1]);

    const preset = async (depth) => { const D = boot({store: {...store, rv_limit_kind: 'depth', rv_limit_depth: depth}}); await D.c.__page.onInit(); return [D.P.byId.rv_limit_num.value, D.P.byId.rv_depth_preset.value]; };
    eq('REVIEW-WIRE: on page open a stored depth of 18 shows its preset, and 20 shows Custom', [await preset(18), await preset(20)], [['18', '18'], ['20', '']]);
})().catch(e => { fails++; console.log('FAIL REVIEW-WIRE threw: ' + (e && e.stack || e)); });

// ---- whole runs: the real page, the real WasmEngine, and a stand-in for the offscreen document's engines ----
// The strength sweep runs beside the engine pass. Whatever ends a run must end both and free every engine
// before the page allows the next one: `cancel` is reset then, and a sweep still going would carry on.
const hash = (text) => { let h = 2166136261; for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; };
// rules.think(id, n, fen): ms before the nth answer of engine `id` (0 = at once, Infinity = never, 'crash' =
// the instance dies); rules.cp(fen): its first line's score, White-relative; rules.load(id): the same for the load; rules.blank(id, fen): bestmove with no line
function engineHost(rules) {
    const H = {clients: new Map(), log: [], late: [], hung: 0, rules}, heard = new Set(), counts = {}, legal = new Map();
    const say = (key, m) => { if (H.clients.has(key)) for (const f of [...heard]) f({fromOffscreen: true, clientId: key, ...m}); };
    const after = (ms, f) => { if (ms === Infinity) H.hung++; else if (ms) setTimeout(f, ms); else setImmediate(f); };
    const movesOf = (fen) => { if (!legal.has(fen)) legal.set(fen, new H.Chess('chess', fen).moves({verbose: true}).map(m => m.from + m.to + (m.promotion || ''))); return legal.get(fen); };
    const answer = (key, e, depth) => {
        if (!e.busy) return;
        e.busy = false;
        const human = /^maia/.test(e.engine), dial = human ? e.opt.SelfElo || e.level : '';
        const best = movesOf(e.fen).map(u => [u, hash(e.fen + u + dial)]).sort((a, b) => b[1] - a[1]).slice(0, +e.opt.MultiPV);
        if (!H.rules.blank?.(e.id, e.fen)) best.forEach(([u, h], i) => say(key, {kind: 'line', line: `info depth ${depth} multipv ${i + 1} score cp ${H.rules.cp ? (H.rules.cp(e.fen) - 40 * i) * (/ w /.test(e.fen) ? 1 : -1) : Math.round(h / 2 ** 32 * 300) - 100}`
            + `${human ? ` maiaprob ${Math.round(h / 2 ** 32 * 10000 / best.length)}` : ''} pv ${u}`}));
        say(key, {kind: 'line', line: `bestmove ${best[0]?.[0] || '(none)'}`});
    };
    H.runtime = {getURL: p => p, connect: () => ({postMessage() {}, disconnect() {}}),
        onMessage: {addListener: f => heard.add(f), removeListener: f => heard.delete(f)},
        sendMessage: async (m) => {
            if (!m.toOffscreen || m.cmd === 'ping') return {};
            const key = m.clientId, id = key.split('@')[0], line = m.line || '';
            H.log.push(`${id} ${line || m.cmd}`);
            if (m.cmd === 'init') { H.clients.set(key, {id, opt: {}, engine: m.engine, level: m.maiaLevel}); after(H.rules.load?.(id) ?? 0, () => say(key, {kind: 'ready'})); return; }
            if (m.cmd === 'dispose') { H.clients.delete(key); return; }
            const e = H.clients.get(key);
            if (!e) { H.late.push(`${id} ${line}`); return; }   // the real host would queue or respawn for it
            const set = /^setoption name (.+?) value (.+)$/.exec(line);
            if (set) e.opt[set[1]] = set[2];
            else if (line === 'isready') after(0, () => say(key, {kind: 'line', line: 'readyok'}));
            else if (line.startsWith('position fen ')) e.fen = line.slice(13);
            else if (line === 'stop') answer(key, e, 2);
            else if (line.startsWith('go')) {
                e.busy = true;
                const ms = H.rules.think?.(id, counts[id] = (counts[id] || 0) + 1, e.fen) ?? 0;
                if (ms === 'crash') after(0, () => say(key, {kind: 'error', error: 'RuntimeError: unreachable'}));
                else after(ms, () => answer(key, e, 12));
            }
        }};
    return H;
}
const isSearch = (id) => /^review(-\d+)?$/.test(id);
// three plies of theory, 4. Kxf2 is the one legal move, 20 plies
const GAME = '[White "a"]\n[Black "b"]\n\n1. e4 e5 2. Nf3 Qf6 3. Nxe5 Qxf2+ 4. Kxf2 c5 5. Nxf7 Nc6 6. g3 Rb8 7. Bh3 d6 8. Nd8 Bd7 9. c3 b5 10. Ne6 Ra8 *';
const OPENINGS = fs.readFileSync(ROOT + '/src/options/pages/review/openings.json', 'utf8');
const tickMs = (ms) => new Promise(r => setTimeout(r, ms));
async function reviewRun(settings, rules, extra = {}) {
    const H = engineHost(rules);
    const B = boot({store: {rv_engine: 'stockfish-18-nnue', rv_limit_kind: 'depth', rv_limit_depth: 12, rv_limit_time: 500, rv_threads: 2, rv_workers: 2, rv_multipv: 3,
                            rv_human: 'maia2', rv_maia_band: '1500', rv_maia3_elo: 1500, rv_strength: true, rv_book: true, rv_variant: 'chess', rv_mode: 'own', ...settings},
        // the engines' silence timeouts (30 s and up) never fire here: a check that needs one would hang, not pass
        setTimeout: (f, ms) => (ms < 1000 ? setTimeout(f, ms) : 0), clearTimeout, location: {hash: '#review'}, addEventListener() {}, removeEventListener() {},
        getComputedStyle: () => sink, requestAnimationFrame: () => 0, ResizeObserver: function () { return sink; }, innerHeight: 800, innerWidth: 1280, MephistoBoard: sink,
        MephistoI18n: {t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? v[x] : m)), errMsg: e => String(e), errText: k => k},
        fetch: async () => ({ok: true, json: async () => JSON.parse(OPENINGS)}),
        chrome: {storage: {local: {get: async () => ({})}}, runtime: H.runtime}, ...extra});
    H.Chess = vm.runInContext('Chess', B.c);
    const G = (name) => vm.runInContext(name, B.c);
    const visit = new AbortController();
    await B.c.__page.onInit(visit.signal);
    const R = {B, H, G, visit, id: B.P.byId, bar: [], running: () => G('running')};
    R.watchBar = () => { let t = ''; Object.defineProperty(R.id.rv_progress_text, 'textContent', {get: () => t, set: (v) => { t = v; if (v) R.bar.push(v); }}); };
    R.watchBar();
    R.id.rv_pgn.value = GAME; R.id.rv_pgn.dispatchEvent({type: 'input'});
    R.start = () => R.id.rv_run.click();
    R.until = async (what, f) => { for (let t = Date.now(); !f();) { if (Date.now() - t > 20000) throw new Error(`waited 20 s for ${what}`); await tickMs(1); } };
    R.end = () => R.until('the end of the run', () => !R.running());
    R.sweeping = () => H.log.filter(l => /^review-strength|^review-human setoption name MultiPV value 64/.test(l)).length > 0;
    // what a run must leave behind: no engine, no word to a disposed one, and nothing that starts later
    R.leftovers = async () => { const at = H.log.length, live = [...H.clients.values()].map(e => e.id); await tickMs(40); return {live, late: H.late.slice(), after: H.log.slice(at)}; };
    R.result = () => { const r = G('report'); return JSON.stringify(r && [r.moves, r.positions, r.accuracy, r.counts, r.indicators, r.strength], (k, v) => (typeof v === 'function' ? undefined : v)); };
    return R;
}
const CLEAN = {live: [], late: [], after: []};

(async () => {
    const whole = async (settings, rules) => { const R = await reviewRun(settings, rules); R.start(); await R.end(); return R; };
    const pct = (R) => R.bar.map(t => +/^(\d+)%/.exec(t)[1]);
    const slowSearch = (ms) => (id) => (isSearch(id) ? ms : 0);
    // the report: the same whichever pass ends first, and the same as with the sweep after the search (a time budget)
    for (const kind of ['maia2', 'maia']) {
        const serial = await whole({rv_human: kind, rv_limit_kind: 'time'}, {});
        const quick = await whole({rv_human: kind}, {think: (id) => (isSearch(id) ? 0 : 1)});
        const slow = await whole({rv_human: kind}, {think: slowSearch(12)});
        const lastSearch = (R) => R.H.log.map(l => isSearch(l.split(' ')[0]) && / go /.test(l)).lastIndexOf(true);
        const firstSweep = (R) => R.H.log.findIndex(l => /^review-strength|^review-human setoption name MultiPV value 64/.test(l));
        ok(`REVIEW-SWEEP: ${kind}: at a depth budget the estimate starts while positions are still searched`, firstSweep(slow) > 0 && firstSweep(slow) < lastSearch(slow), [firstSweep(slow), lastSearch(slow)]);
        ok(`REVIEW-SWEEP: ${kind}: ...at a time budget only after the last one, or it would cost depth`, firstSweep(serial) > lastSearch(serial), [firstSweep(serial), lastSearch(serial)]);
        const s = slow.G('report').strength;
        ok(`REVIEW-SWEEP: ${kind}: the report is the same in every order, estimate included`, s && s.moves.length === 15 && serial.result() === quick.result() && serial.result() === slow.result(), s && s.moves.length);
        eq(`REVIEW-SWEEP: ${kind}: a finished run leaves no engine behind`, [await slow.leftovers(), await serial.leftovers()], [CLEAN, CLEAN]);
    }
    // a position that came back unscored: assemble() leaves its move without book and forced flags
    for (const [what, blank] of [['theory', / 0 2$/], ['a forced move', / 0 4$/]]) {
        const rules = () => ({blank: (id, fen) => isSearch(id) && blank.test(fen), think: slowSearch(4)});
        const serial = await whole({rv_limit_kind: 'time'}, rules()), beside = await whole({}, rules());
        ok(`REVIEW-SWEEP: an unscored position in ${what}: the same moves count, in the same report`,
           beside.G('report').strength.moves.length > 15 && serial.result() === beside.result(), [serial, beside].map(R => R.G('report').strength.moves.length));
        const p = pct(await whole({}, {...rules(), think: slowSearch(12)}));   // the added moves are asked after a full bar
        ok(`REVIEW-SWEEP: ...and the bar does not step back for them (${what})`, p.every((x, i) => !i || x >= p[i - 1]) && p[p.length - 1] === 100, p.slice(-30));
    }

    // the bar: the slower pass sets it, it never steps back, and it ends at 100%
    const steady = (R) => pct(R).every((p, i, a) => !i || p >= a[i - 1]);
    const lag = await whole({}, {think: slowSearch(12)});
    const ahead = lag.bar.map(t => /^(\d+)% - position (\d+) of (\d+)/.exec(t)).filter(Boolean).filter(m => +m[1] > 100 * m[2] / m[3] + 1);
    ok('REVIEW-SWEEP: with the sweep long done, the bar stands where the search is', steady(lag) && !ahead.length && pct(lag).pop() === 100, [steady(lag), ahead.map(m => m[0])]);
    const behind = await whole({}, {think: (id) => (isSearch(id) ? 0 : 1)});
    ok('REVIEW-SWEEP: ...with the search done first, the bar follows the sweep to 100%', steady(behind) && pct(behind).filter(p => p > 40 && p < 95).length > 20 && pct(behind).pop() === 100, pct(behind).slice(-5));
    const lost = await whole({}, {think: (id, n) => (isSearch(id) ? 8 : id === 'review-human' && n === 60 ? 'crash' : 0)});
    ok('REVIEW-SWEEP: a human model that dies in the sweep costs the estimate alone, and the bar still reaches the end with the search',
       lost.G('report').strength === null && lost.G('report').moves.every(m => m.klass) && !lost.id.rv_pgn_status.classes.has('rv-bad')
       && steady(lost) && lost.bar.some(t => /^100% - position 21 of 21/.test(t)), lost.bar.slice(-3));

    // ends in the overlap: Stop and a dead search engine, with a human model that works, never answers, or never loads
    const ends = {stop: (R) => R.id.rv_stop.click(), 'an engine crash': (R) => { R.H.rules.think = (id) => (isSearch(id) ? 'crash' : Infinity); }};
    const models = {'maia2 at work': ['maia2', {}], 'maia2 gone silent': ['maia2', {think: (id, n) => (id === 'review-human' && n > 25 ? Infinity : 0)}],
                    'maia 1 at work': ['maia', {}], 'maia 1 gone silent': ['maia', {think: (id) => (/strength/.test(id) ? Infinity : 0)}], 'maia 1 still loading': ['maia', {load: (id) => (/strength/.test(id) ? Infinity : 0)}]};
    for (const [how, end] of Object.entries(ends)) for (const [model, [kind, rules]] of Object.entries(models)) {
        const R = await reviewRun({rv_human: kind}, {...rules, think: (id, n) => (isSearch(id) ? 25 : rules.think?.(id, n) ?? 1)});
        R.start();
        await R.until('the sweep', R.sweeping);
        if (/silent|loading/.test(model)) await R.until('the human model to hang', () => R.H.hung);
        end(R);
        const inits = () => R.H.log.filter(l => l === 'review init').length;
        R.start();   // a second press while the first run is ending
        const second = inits(), still = R.running();
        await R.end();
        const note = R.id.rv_pgn_status.textContent;
        eq(`REVIEW-SWEEP: ${how}, ${model}: both passes end at once, every engine is freed, nothing goes on`,
            [still, second, note.replace(/ \(.*/, ''), R.G('report'), R.id.rv_run.disabled, R.id.rv_stop.disabled, await R.leftovers()],
            [true, 1, how === 'stop' ? 'Stopped.' : 'The engine crashed', null, false, true, CLEAN]);
        if (model !== 'maia2 at work' && model !== 'maia 1 at work') continue;
        R.H.rules = {};
        R.start(); await R.end();
        ok(`REVIEW-SWEEP: ...and the next run gives the whole report`, R.G('report')?.strength?.moves.length === 15 && inits() === 2, R.id.rv_pgn_status.textContent);
    }
    // an error while the report is built, the sweep still going on an engine of its own
    const broken = await reviewRun({rv_human: 'maia'}, {think: (id) => (isSearch(id) ? 0 : 3)});
    broken.B.c.MephistoReviewCore.accuracyFor = () => { throw new Error('planted'); };
    broken.start(); await broken.end();
    eq('REVIEW-SWEEP: an error in building the report ends the sweep too', [broken.sweeping(), broken.id.rv_pgn_status.textContent, await broken.leftovers()], [true, 'planted', CLEAN]);
    // Stop once the search is done: the report stands, without its estimate, as before
    const tail = await reviewRun({}, {think: (id) => (isSearch(id) ? 0 : 3)});
    tail.start();
    await tail.until('the search to end', () => tail.bar.some(t => /position 21 of 21/.test(t)));
    await tail.until('the sweep', tail.sweeping);
    tail.id.rv_stop.click();
    await tail.end();
    eq('REVIEW-SWEEP: Stop after the search keeps the report and says the estimate is missing',
        [tail.G('report').moves.length, tail.G('report').strength, /strength estimate did not finish/.test(tail.id.rv_pgn_status.textContent), await tail.leftovers()], [20, null, true, CLEAN]);

    // the page is left in the overlap and opened again
    for (const then of ['goes on', 'is stopped', 'closes']) {
        const R = await reviewRun({}, {think: (id) => (isSearch(id) ? 40 : 1)});
        R.start();
        await R.until('the sweep', R.sweeping);
        putPage(R.B.P);
        await tickMs(20);
        if (then === 'closes') { for (const f of R.B.win.L.pagehide) f(); await R.end(); eq('REVIEW-SWEEP: the tab closes in the overlap: every engine is freed', await R.leftovers(), CLEAN); continue; }
        putPage(R.B.P, fakePage(html, TOC));
        await R.B.c.__page.onInit();
        const buttons = [R.running(), R.id.rv_run.disabled, R.id.rv_stop.disabled];
        if (then === 'is stopped') R.id.rv_stop.click();
        await R.end();
        eq(`REVIEW-SWEEP: a page left and opened again in the overlap finds the run, which then ${then}`,
            [buttons, R.G('report')?.strength?.moves.length ?? null, R.id.rv_run.disabled, R.id.rv_stop.disabled, await R.leftovers()],
            [[true, true, false], then === 'goes on' ? 15 : null, false, true, CLEAN]);
    }

    // Analyse all: the second game gets the human model back as the first one had it
    const both = await reviewRun({}, {think: slowSearch(3)});
    both.id.rv_pgn.value = `${GAME}\n\n${GAME.replace('10. Ne6 Ra8', '10. a3')}`; both.id.rv_pgn.dispatchEvent({type: 'input'});
    both.id.rv_run_all.click();
    await both.end();
    const human = both.H.log.filter(l => l.startsWith('review-human '));
    const secondGame = human.lastIndexOf('review-human ucinewgame');
    const dialAt = (name) => human.slice(0, secondGame).filter(l => l.includes(`name ${name} `)).pop().split(' ').pop();
    // a dozen positions a counted move, 15 moves in the first game and 14 in the second
    const asks = (list) => list.filter(l => l.startsWith('review-human position ')).length;
    eq('REVIEW-SWEEP: a batch: both games have their estimate, and the model is back at the run\'s rating and width between them',
        [[human.slice(0, secondGame), human.slice(secondGame)].map(l => Math.floor(asks(l) / 12)), dialAt('SelfElo'), dialAt('OppoElo'), dialAt('MultiPV'), await both.leftovers()], [[15, 14], '1500', '1500', '5', CLEAN]);
})().catch(e => { fails++; console.log('FAIL REVIEW-SWEEP threw: ' + (e && e.stack || e)); });

// ---- IDEA-08: the tag in the move detail and the Findable only switch, on a real run with a strength estimate ----
(async () => {
    const R = await reviewRun({}, {});
    const tagged = '[White "a"]\n[Black "b"]\n[WhiteElo "1500"]\n[BlackElo "1500"]\n' + GAME.replace(/^(\[.*\]\n)*/, '');
    R.id.rv_pgn.value = tagged; R.id.rv_pgn.dispatchEvent({type: 'input'});
    R.start(); await R.end();
    const r = R.G('report'), of = (k) => r.moves.filter(m => m.reach?.kind === k);
    ok('IDEA-08: a rated game with the estimate has tags, on Mistakes, Misses and Blunders only', of('slip').length + of('hard').length > 0
        && r.moves.every(m => !m.reach || ['mistake', 'miss', 'blunder'].includes(m.klass)), r.moves.map(m => [m.klass, m.reach?.kind]));
    const html = () => R.id.rv_move_detail.innerHTML, btn = R.id.rv_findable, moves = r.moves;
    ok('IDEA-08: the switch shows with such a report and starts off', !btn.classList.contains('hidden') && btn.getAttribute('aria-pressed') === 'false');
    const big = moves.filter(m => ['mistake', 'miss', 'blunder'].includes(m.klass)), stops = () => { R.id.rv_first.click(); const out = []; for (let i = 0; i < 30 && !R.id.rv_next_mistake.disabled; i++) { R.id.rv_next_mistake.click(); out.push(moves.findIndex(m => html().includes(`<b>${Math.floor(m.ply / 2) + 1}${m.color === 'w' ? '.' : '...'} ${m.san}</b>`))); } return out; };
    // the fake model's picks are random: pin one of each kind
    moves.forEach(m => { delete m.reach; }); big[0].reach = {kind: 'slip', at: 1500, move: r.positions[big[0].ply].lines[0].pv[0]}; if (big[1]) big[1].reach = {kind: 'hard', at: 1500, up: 2100};
    const every = stops(); btn.click(); const only = stops();
    eq('IDEA-08: on, the mistake buttons stop at the findable ones only', [every.length > 1, only, btn.getAttribute('aria-pressed')], [true, [big[0].ply], 'true']);
    ok('IDEA-08: the move detail says Findable at 1500 and names the move in the tip', /class="rv-reach rv-reach-slip" title="The human model at 1500 plays [^"]+ here, a good move\."[^>]*>Findable at 1500</.test(html()), html());
    R.id.rv_first.click(); for (let i = 0; i <= big[1].ply; i++) R.id.rv_next.click();
    ok('IDEA-08: ...and Hard at 1500 with the ratings it was asked at', /rv-reach-hard" title="The human model finds no good move here, from 1500 up to 2100\.">Hard at 1500</.test(html()), html());
    big[0].reach = {kind: 'hard', at: 1500, up: 2100}; R.id.rv_first.click();
    ok('IDEA-08: a report with nothing findable hides the switch and ignores it, or its mistake buttons would be dead', btn.classList.contains('hidden') && stops().length === every.length);
})().catch(e => { fails++; console.log('FAIL IDEA-08 threw: ' + (e && e.stack || e)); });

// ---- IDEA-03: a review from the evaluations the PGN carries; the engine is asked for what they leave open ----
(async () => {
    const Core = boot().c.MephistoReviewCore;
    eq('IDEA-03: evalToCp: pawns, a mate either way, and nothing for what it cannot read',
        ['0.31', '-1.5', '0', '#3', '#-3', '#0', '', null, 'x', '1.2.3'].map(Core.evalToCp), [31, -150, 0, Core.MATE_CP - 3, 3 - Core.MATE_CP, null, null, null, null, null]);
    const back = Core.parsePgn('1. e4 {[%eval 0.31] [%depth 22]} e5 {[%eval #-3]} 2. Nf3 *')[0].moves;
    eq('IDEA-03: the panel\'s own comment is read back, depth included', back.map(m => [m.eval, m.evalDepth ?? null]), [['0.31', 22], ['#-3', null], [null, null]]);

    const SAN = GAME.split('\n\n')[1].split(' ').filter(t => !/^\d+\.$|^\*$/.test(t));
    const pgn = (evals) => '[White "a"]\n[Black "b"]\n\n' + SAN.map((san, i) => `${i % 2 ? '' : `${i / 2 + 1}. `}${san}${evals[i] ? ` {${evals[i]}}` : ''}`).join(' ') + ' *';
    // level until 5. Nxf7, which drops five pawns; the engine agrees with the PGN unless `cp` says otherwise
    const LOST = 8, level = (n, depth = 20) => SAN.map((s, i) => `[%eval ${i < LOST ? '0.20' : '-5.00'}] [%depth ${n[i] ?? depth}]`);
    const run = async (evals, settings = {}, cp = {}) => {
        const R = await reviewRun({rv_human: '', rv_strength: false, rv_pgn_evals: true, ...settings}, {});
        const plyOf = (fen) => { const f = fen.split(' '); return (+f[5] - 1) * 2 + (f[1] === 'b' ? 1 : 0); };
        const asked = [];
        R.H.rules.cp = (fen) => { const p = plyOf(fen); return cp[p] ?? (p <= LOST ? 20 : -500); };
        R.H.rules.think = (id, n, fen) => { asked.push(plyOf(fen)); return 0; };
        R.id.rv_pgn.value = pgn(evals); R.id.rv_pgn.dispatchEvent({type: 'input'});
        R.start(); await R.end();
        return Object.assign(R, {asked: asked.sort((a, b) => a - b), r: R.G('report'), bars: R.bar.map(t => +/^(\d+)%/.exec(t)[1])});
    };
    const full = await run(level({}), {rv_pgn_evals: false}), quick = await run(level({}));
    eq('IDEA-03: switched off, every position is searched', full.asked.length, 21);
    eq('IDEA-03: on, only the start (no comment carries it) and both ends of the bad move and of a brilliant one are', [quick.asked, quick.r.carried], [[0, 4, 5, 8, 9], {searched: 5, of: 21, min: 20, max: 20, known: true}]);
    const bad = (R) => R.r.moves.map((m, i) => (Core.STOP_CLASSES.includes(m.klass) ? `${i} ${m.klass} ${m.best}` : '')).filter(Boolean);
    ok('IDEA-03: ...and the bad move, its better move and the accuracy are the full search\'s', bad(quick).length === 1 && bad(quick)[0].startsWith('8 blunder ') && bad(quick).join() === bad(full).join()
        && JSON.stringify(quick.r.accuracy) === JSON.stringify(full.r.accuracy), [bad(quick), bad(full), quick.r.accuracy, full.r.accuracy]);
    ok('IDEA-03: every move is graded', quick.r.moves.every(m => m.klass), quick.r.moves.map(m => m.klass));
    ok('IDEA-03: no engine-match rate from five searched positions, and no Humanize fit; a full search has both',
        ['w', 'b'].every(c => quick.r.indicators[c].top1 === null && quick.r.indicators[c].realN === 0 && full.r.indicators[c].top1 !== null) && quick.id.rv_fit.disabled === true && full.id.rv_fit.disabled === false, quick.r.indicators.w);
    ok('IDEA-03: the header says where the numbers come from', /evaluations from the PGN \(depth 20\), the engine searched 5 of 21 positions/.test(quick.id.rv_header.innerHTML) && !/from the PGN/.test(full.id.rv_header.innerHTML), quick.id.rv_header.innerHTML);
    ok('IDEA-03: the bar never steps back and ends full', quick.bars.every((p, i, a) => !i || p >= a[i - 1]) && quick.bars[quick.bars.length - 1] === 100, quick.bar);
    const second = await run(level({}), {}, {8: 900});
    eq('IDEA-03: an engine score that makes the move before look bad has that one asked too', second.asked, [0, 4, 5, 7, 8, 9]);
    ok('IDEA-03: ...and the bar keeps room for that round: under 100% until the last position is back', second.bars.pop() === 100 && Math.max(...second.bars.slice(0, -1)) <= 90, second.bar);
    eq('IDEA-03: match rates say how many moves they are over, and too few give no verdict', [quick.r.indicators.w.rated, Core.estimate([], quick.r.indicators.w).confidence,
        Core.evidence({moves: 80, rated: 20, top1: 0.5}).find(e => e.key === 'top1').text, Core.evidence({moves: 80, rated: 3, top1: 0.5}).some(e => e.key === 'top1')],
        [0, 'none', 'Raw match rate 50% over all 20 moves.', false]);
    const coach = await run(level({}), {rv_explain: true});
    ok('IDEA-03: the coach reads lines, so it is not asked and the report says why', /the coach needs a full search/.test(coach.r.prose?.error), coach.r.prose);
    eq('IDEA-03: two evaluations of unlike depth are both asked, and one under depth 10 is no evaluation', [(await run(level({14: 28}))).asked, (await run(level({14: 6}))).asked], [[0, 4, 5, 8, 9, 14, 15, 16], [0, 4, 5, 8, 9, 15]]);
    const holes = level({}); holes[3] = holes[12] = holes[17] = '';
    const gap = level({}); gap[12] = '';
    eq('IDEA-03: a gap is searched; with more than one move in ten bare the whole game is', [(await run(gap)).asked, (await run(holes)).asked.length, (await run(holes)).r.carried ?? null], [[0, 4, 5, 8, 9, 13], 21, null]);
    const lila = level({}).map(e => e.replace(/ \[%depth \d+]/, ''));
    ok('IDEA-03: lichess writes no depth: used all the same, and none is claimed', /from the PGN, the engine searched 5 of 21/.test((await run(lila)).id.rv_header.innerHTML));
})().catch(e => { fails++; console.log('FAIL IDEA-03 threw: ' + (e && e.stack || e)); });

// ---- IDEA-09: a batch puts each player's mistakes and blunders beside the usual number at that rating ----
(async () => {
    const {c} = boot(), Core = c.MephistoReviewCore, hz = c.MephistoParts.humanize, PH = {mid: 20, end: 60};
    // 80 plies of one player's moves, of which `every`-th (counted over all games) loses 25 points of win chance
    const games = (n, rate, o = {}) => { let owed = 0; return Array.from({length: n}, () => ({elo: 1800, base: 600, inc: 0, phases: PH, ...o,
        moves: Array.from({length: 40}, (_, i) => { const ply = i * 2, ph = Core.phaseOf(ply, PH); owed += rate(ph, i); const hit = owed >= 1; if (hit) owed--; return {ply, clk: o.clk ? o.clk(i) : 500, winBefore: 60, winAfter: hit ? 35 : 59}; })})); };
    const row = (gs, key) => Core.errorProfile(gs, hz).find(r => r.key === key);
    const flat = row(games(40, () => 0), 'all'), usual = Object.fromEntries(['opening', 'middlegame', 'endgame'].map(k => { const r = row(games(40, () => 0), k); return [k, r.expected / r.n]; }));
    ok('IDEA-09: the usual share is a real one, highest in the middlegame', usual.middlegame > usual.endgame && usual.endgame > 0.03 && usual.middlegame < 0.25 && flat.n === 1600, usual);
    const verdicts = (gs) => Core.errorProfile(gs, hz).map(r => `${r.key} ${r.verdict}`).join(', '), near = row(games(40, p => usual[p]), 'all');
    ok('IDEA-09: as many errors as usual give a ratio of 1', Math.abs(near.ratio - 1) < 0.03 && near.verdict === 'same', near);
    eq('IDEA-09: twice as many are more, a third are fewer, and 25% more is about usual', [2, 1 / 3, 1.25].map(x => row(games(40, p => x * usual[p]), 'all').verdict), ['more', 'fewer', 'same']);
    eq('IDEA-09: only the bad phase is named', verdicts(games(40, p => (p === 'endgame' ? 2.5 : 1) * usual[p])).includes('opening same, middlegame same, endgame more'), true);
    eq('IDEA-09: chance explains the same gap over four games, and one game says nothing', [row(games(4, p => 1.5 * usual[p]), 'all').verdict, verdicts(games(1, p => 2 * usual[p]))], ['same', '']);
    const low = row(games(10, () => 0.1, {clk: i => (i < 20 ? 300 : 50)}), 'lowclock');
    eq('IDEA-09: low clock counts the moves BEGUN under a tenth of the time, and needs a clock', [low.n, row(games(10, () => 0.1, {clk: () => null}), 'lowclock') ?? null, row(games(10, () => 0.1, {clk: i => (i % 2 ? 50 : null)}), 'lowclock').n], [190, null, 190]);
    const share = (ph, left) => { const s = hz.hz_match_shares(1800, Object.fromEntries(['inaccuracy', 'mistake', 'blunder'].map(c => [c, hz.hz_tc_mult(c, 'rapid', left, ph[0], 1800)]))); return s[3] + s[4]; };
    eq('IDEA-09: the usual share is the one Humanize plays by, brought to this page\'s scale per phase', ['middlegame', 'endgame'].map(k => (usual[k] / share(k, 500 / 600)).toFixed(2)), ['1.37', '0.83']);
    eq('IDEA-09: a move without an evaluation is left out', [Core.errorProfile(games(40, () => 1).map(g => ({...g, moves: g.moves.map(m => ({...m, winAfter: null}))})), hz)], [[]]);
    // errors just around the bands: a mistake starts where the tables' does
    ok('IDEA-09: an inaccuracy is not counted', row(games(40, () => 1).map(g => ({...g, moves: g.moves.map(m => ({...m, winAfter: 53}))})), 'all').errors === 0);

    // the page: the Analyse all button, two rated games, the table in both cards
    const B = await reviewRun({rv_human: '', rv_strength: false}, {}), text = GAME.split('\n\n')[1];
    const pgn = (tags) => [1, 2].map(i => `[White "a"]\n[Black "b"]\n${tags}\n${i === 1 ? text : text.replace('10. Ne6 Ra8', '10. a3')}`).join('\n\n');
    const batch = async (tags) => { B.id.rv_pgn.value = pgn(tags); B.id.rv_pgn.dispatchEvent({type: 'input'}); B.id.rv_run_all.click(); await B.end(); return B.id.rv_batch_players.innerHTML; };
    const RATED = '[WhiteElo "1500"]\n[BlackElo "1700"]\n[TimeControl "300+3"]\n';
    // two short games cannot fill a row: the least number of expected errors is what keeps them out
    ok('IDEA-09: two short games are too few for a table', !(await batch(RATED)).includes('rv-profile'));
    B.B.c.fill = (r) => { if (r.moves.length > 100) return; r.moves.forEach(m => { m.winBefore = 60; m.winAfter = m.color === 'w' ? 35 : 59; }); r.moves = Array.from({length: 12}, () => r.moves).flat(); };
    // coming back to the page draws the batch again
    const shown = async (change = '') => { vm.runInContext(`for (const r of batchReports) { fill(r); ${change} }`, B.B.c); B.id.rv_batch_players.innerHTML = ''; await B.B.c.__page.onInit(); return B.id.rv_batch_players.innerHTML; };
    const both = await shown(), table = (h) => (h.match(/<table class="rv-table rv-profile">[^]*?<\/table>/g) || []);
    ok('IDEA-09: with enough moves both cards have one, each at its own rating', table(both).length === 2 && /Usual at 1500</.test(table(both)[0]) && /Usual at 1700</.test(table(both)[1]), table(both));
    ok('IDEA-09: ...the player who errs on every move has more than usual, the other fewer', /Whole game<div class="rv-sub rv-c-mistake">more than usual<\/div><\/td><td class="n">100\.0</.test(table(both)[0]) && /Whole game<div class="rv-sub rv-c-best">fewer than usual<\/div><\/td><td class="n">0\.0</.test(table(both)[1]), table(both));
    ok('IDEA-09: ...and says whose numbers they are', /lichess players with this rating at this speed\. A chess\.com rating is a different scale/.test(both));
    const none = [];
    for (const [i, change] of [`r.game.tags.TimeControl = '1/86400'`, `delete r.game.tags.WhiteElo; r.game.tags.BlackElo = '?'`, `r.game.tags.Variant = 'Atomic'`, `delete r.game.tags.TimeControl`, `r.game.tags.TimeControl = '0+1'`, `r.game.tags.Event = 'Casual Blitz game'`, `delete r.game.tags.Event; r.game.tags.White = r.game.tags.Black = '?'`, `Object.assign(r.game.tags, {White: 'a', Black: 'b'})`].entries())
        none.push(table(await shown((i ? `Object.assign(r.game.tags, {WhiteElo: '1500', BlackElo: '1700', TimeControl: '300+3'}); delete r.game.tags.Variant; ` : '') + change)).length);
    eq('IDEA-09: no table for a daily game, a game without ratings, a casual game, players without a name, a variant, or a PGN without a time control or with no starting time',
        none, [0, 0, 0, 0, 0, 0, 0, 2]);
    ok('IDEA-09: the title says when the table covers only some of the games', !/of 2 games/.test(await shown()));
    vm.runInContext(`delete batchReports[0].game.tags.TimeControl`, B.B.c); await B.B.c.__page.onInit();
    ok('IDEA-09: ...as 1 of 2', /per 100 moves \(1 of 2 games\)<\/caption>/.test(B.id.rv_batch_players.innerHTML), table(B.id.rv_batch_players.innerHTML));
    // the page loads the tables before the code that reads them
    const order = [...fs.readFileSync(ROOT + '/src/options/options.html', 'utf8').matchAll(/<script src="([^"]+)"/g)].map(m => m[1]), at = (f) => order.indexOf(f);
    const chain = ['/lib/chess.js', '/src/scripts/lru.js', '/src/popup/parts.js', '/src/popup/chess-utils.js', '/src/popup/humanize-core.js'].map(at);
    ok('IDEA-09: options.html loads the rating tables, in the order they need', chain.every((n, i) => n >= 0 && (!i || n > chain[i - 1])), chain);
})().catch(e => { fails++; console.log('FAIL IDEA-09 threw: ' + (e && e.stack || e)); });

// ---- My mistakes: a real run keeps the player's games, and the practice plays them back ----
(async () => {
    const {fakeIndexedDB} = require('../fake-page');
    const idb = fakeIndexedDB(), boards = [];
    const MephistoBoard = (host, opts) => { const b = {host, opts, fen: null, position(f) { b.fen = f; }, resize() {}, destroy() {}}; boards.push(b); return b; };
    const asked = [], extra = {indexedDB: idb, MephistoBoard, confirm: (q) => { asked.push(q); return extra.yes; }, yes: true};
    // rounds, not one wait: another check may hold the thread past it, and the store answers in several turns
    const settle = async () => { for (let i = 0; i < 12; i++) await tickMs(2); };
    const kept = () => [...idb.data('mephisto-reviews', 'games').values()];
    const quiet = {rv_strength: false, rv_human: '', rv_workers: 1};

    const off = (b) => b.disabled && b.classes.has('hidden'), on = (b) => !b.disabled && !b.classes.has('hidden');
    const none = await reviewRun(quiet, {}, extra);
    none.start(); await none.end(); await settle();
    eq('PRACTICE: without a username that plays in the game nothing is kept, and the section says so', [kept().length, none.id.rv_keep_status.textContent, off(none.id.rv_practise), off(none.id.rv_keep_clear)],
        [0, 'Not kept: your usernames do not tell which side of a - b was yours. No game kept yet.', true, true]);
    none.id.rv_me.value = ' x, B '; none.id.rv_me.dispatchEvent({type: 'change'});
    none.id.rv_keep.checked = false; none.id.rv_keep.dispatchEvent({type: 'change'});
    none.start(); await none.end(); await settle();
    eq('PRACTICE: ...nor with the switch off', kept().length, 0);
    none.id.rv_keep.checked = true; none.id.rv_keep.dispatchEvent({type: 'change'});
    none.start(); await none.end(); await settle();
    const rep = none.G('report'), Core = none.G('self.MephistoReviewCore');
    const mine = rep.moves.filter(m => m.color === 'b' && Core.RETRY_CLASSES.includes(m.klass)).map(m => m.ply);
    eq('PRACTICE: the game of one of the names is kept, with that side\'s mistakes only', [mine.length > 2, kept().map(g => [g.side, g.mistakes.map(m => m.ply)])], [true, [['b', mine]]]);
    eq('PRACTICE: ...and only now there is something to practise and to delete', [none.id.rv_practise, none.id.rv_keep_clear].map(on), [true, true]);
    none.start(); await none.end(); await settle();
    eq('PRACTICE: ...reviewed again it stays one game', kept().length, 1);

    // practise them: the board shows the position before the mistake, from the player's side
    const R = none, P = R.id, all = mine.length;
    P.rv_practise.click(); await settle();
    const b1 = boards[boards.length - 1], m1 = kept()[0].mistakes[0];
    eq('PRACTICE: the first mistake is on its own board, turned to the player, and the answer is not given away',
        [b1.host.id, b1.opts.orientation, b1.fen, P.rv_practice.classes.has('hidden'), P.rv_pr_lines.innerHTML, P.rv_pr_arrows.innerHTML, P.rv_pr_text.innerHTML.includes(`1 of ${all}`), P.rv_pr_text.innerHTML.includes(m1.san)],
        ['rv_pr_board', 'black', m1.fen, false, '', '', true, true]);
    const best = m1.lines[0].pv[0], searches = R.H.log.filter(l => / go /.test(l)).length;
    eq('PRACTICE: an illegal move is refused', b1.opts.onMove('a1', 'a1'), false);
    eq('PRACTICE: the engine\'s first move solves it without a search', [b1.opts.onMove(best.slice(0, 2), best.slice(2, 4), best[4]), R.H.log.filter(l => / go /.test(l)).length - searches], [true, 0]);
    for (let i = 0; i < 100 && !kept()[0].mistakes[0].tried; i++) await settle();   // the store is slower on a busy machine
    eq('PRACTICE: ...it is written down, and the lines and arrows appear', [kept()[0].mistakes[0].streak, kept()[0].mistakes[0].tried, /rv-line/.test(P.rv_pr_lines.innerHTML), /polygon/.test(P.rv_pr_arrows.innerHTML)], [1, 1, true, true]);
    const head = /points="([\d.]+),([\d.]+) /.exec(P.rv_pr_arrows.innerHTML), to = [best.charCodeAt(2) - 97, +best[3]];
    eq('PRACTICE: ...its arrow ends on the move\'s square as this board is turned, while the report\'s is not', [+head[1], +head[2], R.G('flipped')], [7.5 - to[0], to[1] - 0.5, false]);

    // the page's buttons are drawn into the text, so they are pressed through their listeners
    const press = (id) => { const el = P[id] || R.B.P.doc.getElementById(id); el.click(); };
    press('rv_pr_next');
    const m2 = kept()[0].mistakes[1];
    eq('PRACTICE: Next shows the second one', boards[boards.length - 1].fen, m2.fen);
    // the move from the game: known score, no search, not solved; a second try does not make it so
    boards[boards.length - 1].opts.onMove(m2.uci.slice(0, 2), m2.uci.slice(2, 4), m2.uci[4]);
    await settle();
    press('rv_pr_again');
    boards[boards.length - 1].opts.onMove(m2.lines[0].pv[0].slice(0, 2), m2.lines[0].pv[0].slice(2, 4), m2.lines[0].pv[0][4]);
    await settle();
    eq('PRACTICE: the first try counts, not the second', [kept()[0].mistakes[1].streak, kept()[0].mistakes[1].tried], [0, 1]);
    press('rv_pr_next');
    // a move no stored line knows takes a search; leaving meanwhile frees the engine and writes nothing
    const m3 = kept()[0].mistakes[2], known = m3.lines.map(l => l.pv[0]).concat(m3.uci);
    const other = new R.H.Chess('chess', m3.fen).moves({verbose: true}).map(x => x.from + x.to + (x.promotion || '')).find(u => !known.includes(u));
    R.H.rules.think = () => 30;
    boards[boards.length - 1].opts.onMove(other.slice(0, 2), other.slice(2, 4), other[4]);
    await R.until('the practice search', () => R.H.log.some(l => /^review-practice go/.test(l)));
    eq('PRACTICE: a new move is searched, and meanwhile the answer stays hidden', [P.rv_pr_lines.innerHTML, /checking/.test(P.rv_pr_text.innerHTML)], ['', true]);
    R.visit.abort();
    await tickMs(60);
    eq('PRACTICE: leaving the page ends the search, frees the engine and counts nothing', [[...R.H.clients.keys()].length, kept()[0].mistakes[2].tried, P.rv_practice.classes.has('hidden')], [0, 0, true]);
    P.rv_practise.click(); await settle();
    const open = !P.rv_practice.classes.has('hidden');
    R.start(); const closed = P.rv_practice.classes.has('hidden'); await R.end(); await settle();
    eq('PRACTICE: a new review closes it: two searches would share the cores', [open, closed], [true, true]);

    // a search without a score, and a mistake whose own score is not known
    const row = kept()[0], store = idb.data('mephisto-reviews', 'games');
    store.set('p', {...row, id: 'p', side: 'w', mistakes: [{...m1, fen: '7k/P7/8/8/8/8/8/K1R5 w - - 0 1', uci: 'a1b1', after: null, lines: [{cp: 900, pv: ['a7a8q']}]}]}); store.delete(row.id);
    P.rv_practise.click(); await settle();
    const bp = boards[boards.length - 1];
    eq('PRACTICE: a pawn on its last step asks for the piece, any other move does not', [bp.opts.needsPromotion('a7', 'a8'), bp.opts.needsPromotion('c1', 'c8'), bp.opts.legalTargets('a7')], ['w', null, ['a8', 'a8', 'a8', 'a8']]);
    R.H.rules.think = () => 0; R.H.rules.blank = () => true;
    bp.opts.onMove('a1', 'b1');
    await R.until('the unscored answer', () => /no score/.test(P.rv_pr_text.innerHTML));
    await settle();
    eq('PRACTICE: a move the engine gives no score for does not count as a try, and the game\'s move without a score is searched', [store.get('p').mistakes[0].tried, R.H.log.filter(l => /^review-practice go/.test(l)).length], [0, 2]);
    press('rv_pr_next'); await settle();
    eq('PRACTICE: after the last one it closes with the result', [P.rv_practice.classes.has('hidden'), P.rv_keep_status.textContent], [true, 'Done. Solved: 0 of 0. Games kept: 1. Mistakes: 1, to practise now: 1.']);
    delete R.H.rules.blank; store.delete('p'); store.set(row.id, row);

    for (let i = 0; i < 12; i++) store.set('h' + i, {...row, id: 'h' + i, date: `2026.${i < 2 ? '10' : '11'}.0${i % 9 + 1}`, opening: 'B00 <b>Odd</b> Defense', mistakes: []});
    P.rv_practise.click(); await settle(); press('rv_pr_stop'); await settle();
    const rowsOf = (html) => [...html.matchAll(/<tr>(.*?)<\/tr>/g)].map(m => m[1].replace(/<\/(td|th)>/g, '|').replace(/<[^>]*>/g, ' ').replace(/ +/g, ' ').trim());
    const acc = row.accuracy.toFixed(1);
    eq('PRACTICE: the history stands below: months and openings of 10 games or more, names escaped', rowsOf(P.rv_history.innerHTML),
        ['Month| Games| Score %| Accuracy %| Mistakes per game|', `11.2026| 10| -| ${acc}| 0.0|`, 'Opening| Games| Score %| Accuracy %| Mistakes per game|', `&lt;b&gt;Odd&lt;/b&gt; Defense as Black | 12| -| ${acc}| 0.0|`]);
    for (let i = 0; i < 12; i++) store.delete('h' + i);

    // due: the solved one rests, the failed one and the new ones come first
    P.rv_practise.click(); await settle();
    eq('PRACTICE: next time the failed one comes first and the solved one rests', [boards[boards.length - 1].fen, P.rv_pr_text.innerHTML.includes(`1 of ${all - 1}`)], [m2.fen, true]);
    press('rv_pr_give'); await settle();
    eq('PRACTICE: showing the answer counts as not solved', [kept()[0].mistakes[1].streak, kept()[0].mistakes[1].tried, /rv-line/.test(P.rv_pr_lines.innerHTML)], [0, 2, true]);
    press('rv_pr_stop'); await settle();
    eq('PRACTICE: Stop closes it', [P.rv_practice.classes.has('hidden'), P.rv_keep_status.textContent], [true, `Games kept: 1. Mistakes: ${all}, to practise now: ${all - 1}.`]);

    extra.yes = R.B.c.yes = false;
    P.rv_keep_clear.click(); await settle();
    eq('PRACTICE: Delete asks first', [asked.length, kept().length], [1, 1]);
    extra.yes = true;
    P.rv_keep_clear.click(); await settle();
    eq('PRACTICE: ...the history with them', P.rv_history.innerHTML, '');
    eq('PRACTICE: ...and then removes every game', [kept().length, P.rv_keep_status.textContent, off(P.rv_practise), off(P.rv_keep_clear)], [0, 'No game kept yet.', true, true]);

    const crazy = await reviewRun({...quiet, rv_me: 'b'}, {}, extra);
    crazy.id.rv_pgn.value = GAME.replace('\n\n', '\n[Variant "Crazyhouse"]\n\n'); crazy.id.rv_pgn.dispatchEvent({type: 'input'});
    crazy.start(); await crazy.end(); await settle();
    eq('PRACTICE: a variant game is not kept', [kept().length, crazy.G('report')?.opts.variant], [0, 'crazyhouse']);
    // a database that refuses must not cost the review
    const broken = await reviewRun({...quiet, rv_me: 'b'}, {}, {...extra, indexedDB: {open() { throw new Error('no disk'); }}});
    broken.start(); await broken.end(); await settle();
    eq('PRACTICE: a store that fails says so and the report stands', [broken.G('report').moves.length, broken.id.rv_keep_status.textContent, broken.id.rv_keep_status.classes.has('rv-bad'), broken.id.rv_pgn_status.classes.has('rv-bad')],
        [20, 'The kept games could not be read or saved: no disk', true, false]);
})().catch(e => { fails++; console.log('FAIL PRACTICE threw: ' + (e && e.stack || e)); });
