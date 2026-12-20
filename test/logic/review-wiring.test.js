// Logic checks: the Review page's real onInit, run against a fake page built from the real review.html.
// onInit is a list of wiring calls; a call dropped from it, or a wiring function that throws on the real
// markup, leaves buttons dead with every other check green (they run the named functions alone).
// Run alone with: node test/logic/review-wiring.test.js
const {fs, vm, ROOT} = require('./harness');
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
const same = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), got);
const html = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
const src = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');

// ---- the fake page: one element per tag of review.html, with its attributes, options and listeners ----
// Anything the wiring touches beyond that (styles, children, Materialize) is a sink that accepts it.
const sink = new Proxy(function () {}, {get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : sink), apply: () => sink, construct: () => sink});
class El {
    constructor(tag, attrs) {
        this.tag = tag; this.attrs = attrs; this.L = {}; this.options = []; this.children = []; this.checked = false; this.disabled = 'disabled' in attrs;
        this.id = attrs.id || ''; this.value = attrs.value ?? ''; this.textContent = ''; this.innerHTML = ''; this.style = {}; this.files = []; this.parentElement = sink;
        for (const k of ['min', 'max', 'step', 'type']) this[k] = attrs[k] ?? '';
        this.dataset = Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (m, c) => c.toUpperCase()), v]));
        const cls = this.classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
        this.classList = {toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)), add: (...c) => c.forEach(x => cls.add(x)), remove: (...c) => c.forEach(x => cls.delete(x)), contains: c => cls.has(c)};
    }
    get firstChild() { return this.children[0] || null; }
    insertBefore(e) { e.parentElement = this; this.children.unshift(e); }
    appendChild(e) { e.parentElement = this; this.children.push(e); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    hasAttribute(k) { return k in this.attrs; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.L[t] ||= []).push(f); }
    removeEventListener(t, f) { this.L[t] = (this.L[t] || []).filter(g => g !== f); }
    dispatchEvent() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    closest() { return null; }
    focus() {}
    scrollIntoView() {}
}
function page() {
    const all = [], byId = {};
    let select = null;
    for (const [, tag, rest] of html.matchAll(/<(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
        const attrs = Object.fromEntries([...rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? '']));
        const e = new El(tag, attrs); all.push(e);
        if (attrs.id) byId[attrs.id] = e;
        if (tag === 'select') select = e;
        if (tag === 'option' && select) { select.options.push(e); if (select.options.length === 1 || 'selected' in attrs) select.value = e.value; }
    }
    // the selectors onInit's wiring asks for; any other one is a new query this fake has to learn
    const match = (q) => {
        if (/^\.[\w-]+$/.test(q)) return e => e.classes.has(q.slice(1));
        if (/^\[[\w-]+\]$/.test(q)) return e => q.slice(1, -1) in e.attrs;
        if (q === '#toc a[href^="#rv-"]') return e => e.tag === 'a' && (e.attrs.href || '').startsWith('#rv-');
        throw new Error('the fake page has no selector ' + q);
    };
    const doc = {L: {}, getElementById: id => byId[id] ?? null, querySelectorAll: q => all.filter(match(q)), querySelector: q => all.find(match(q)) ?? null,
        addEventListener(t, f) { (this.L[t] ||= []).push(f); }, removeEventListener(t, f) { this.L[t] = (this.L[t] || []).filter(g => g !== f); },
        createElement: tag => new El(tag, {})};
    return {all, byId, doc};
}

// ---- the page script in a context: its imports become stubs, define() keeps the page object ----
const imports = [...src.matchAll(/^import \{([^}]+)\} from "[^"]+";$/gm)].flatMap(m => m[1].split(',').map(s => s.trim()));
const body = src.replace(/^import \{[^}]+\} from "[^"]+";$/gm, '').replace(/^define\(\{/m, '__define({');
const store = {rv_limit_kind: 'time', rv_limit_time: 2500, rv_multipv: 3, rv_engine: 'stockfish-17-lite', rv_variant: 'chess', rv_mode: 'own', rv_ee_tier: 'card', rv_human: 'maia', rv_maia_band: 1500, rv_maia3_elo: 1500};
function boot() {
    const P = page(), win = {L: {}, addEventListener(t, f) { (this.L[t] ||= []).push(f); }, removeEventListener(t, f) { this.L[t] = (this.L[t] || []).filter(g => g !== f); },
        mephistoApplyLanguage: async () => {}, open() {}};
    const advanced = [], seen = {observed: 0, tooltips: 0, storage: []};
    const stubs = {
        wirePgnDrop: (zone, box) => { P.dropZone = !!zone && !!box; }, refreshLimitWarnings() {},
        SettingsPage: {prototype: {wireAdvanced() { advanced.push(1); }}},
        eeCached: async () => null, sfCached: async () => null, charmCached: async () => null, eeVersion: async () => '1.0', eeSwept: () => null, eeNewer: () => false,
        eeTier: () => ({build: 'sf18', label: 'Card', depth: 10}), EE_TIERS: {card: {label: 'Card', depth: 10, build: 'sf18'}}, SF16_BUILD: 'sf16'};
    const c = vm.createContext({console, Promise, Math, JSON, String, Number, Object, Array, Set, Map, Error, Symbol, isFinite, parseInt, parseFloat, URL, Blob: function () {},
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, document: P.doc, window: win, navigator: {hardwareConcurrency: 8, clipboard: sink},
        M: {Tooltip: {init() { seen.tooltips++; }}}, MutationObserver: function () { return {observe() { seen.observed++; }}; }, MephistoI18n: {t: (k, d) => d, errMsg: e => String(e), errText: k => k},
        MephistoConfig: {ready: Promise.resolve(), get: k => (k in store ? JSON.stringify(store[k]) : null), set: (k, v) => { store[k] = JSON.parse(v); }},
        chrome: {storage: {local: {get: async (k) => { seen.storage.push(k); return {}; }}}, runtime: {sendMessage: async () => ({})}}, __stubs: stubs, __define: d => { c.__page = d.page; }});
    c.self = c; c.globalThis = c;
    for (const f of ['lib/chess.js', 'src/scripts/classify-core.js', 'src/options/pages/review/review-core.js', 'src/options/util/engines.js'])
        vm.runInContext(fs.readFileSync(ROOT + '/' + f, 'utf8'), c, {filename: f});
    // the native host probe asks through this; counted, and answered "not installed"
    const asked = [];
    c.MephistoEngines.nativeHostAvailable = async (id) => { asked.push(id); return false; };
    // a module: its own scope (engines.js's top-level names would clash otherwise) and strict mode
    vm.runInContext(`(() => { 'use strict';\nconst {${imports.filter(n => n in stubs).join(', ')}} = __stubs;\n` + imports.filter(n => !(n in stubs)).map(n => `const ${n} = () => {};`).join('\n')
        + '\n' + body + '\n})();', c, {filename: 'review.js'});
    return {P, win, c, advanced, asked, seen};
}
const wired = (P) => Object.fromEntries(P.all.filter(e => e.id && Object.values(e.L).some(l => l.length)).map(e => [e.id, Object.entries(e.L).filter(([, l]) => l.length).map(([t, l]) => t + ':' + l.length).join(' ')]));

(async () => {
    const B = boot();
    let threw = null;
    try { await B.c.__page.onInit(); } catch (e) { threw = e.stack || String(e); }
    ok('REVIEW-WIRE: onInit runs to the end on the real review.html', threw === null, threw);
    const map = wired(B.P);
    // Every control of the page is wired by onInit, but these: the consent dialog's two buttons are bound
    // when it opens (ccrConsent), and the fetch site, user name, Lichess study id and budget box are only read.
    const READ_ONLY = ['rv_ccr_accept', 'rv_ccr_decline', 'rv_fetch_site', 'rv_li_study', 'rv_limit_value', 'rv_user'];
    const controls = B.P.all.filter(e => e.id && ['button', 'select', 'input', 'textarea'].includes(e.tag)).map(e => e.id);
    same('REVIEW-WIRE: every button, select and box of the page has a listener, bar the ones only read', controls.filter(id => !map[id] && !READ_ONLY.includes(id)), []);
    same('REVIEW-WIRE: ...and the read-only ones still exist and have none', READ_ONLY.filter(id => !controls.includes(id) || map[id]), []);
    // the listeners each control gets, pinned: a dropped wiring call or a doubled one changes this map
    same('REVIEW-WIRE: the listeners per control', map, {
        rv_pgn: 'input:1', rv_file_btn: 'click:1', rv_file: 'change:1', rv_clip_btn: 'click:1', rv_sample_btn: 'click:1', rv_clear_btn: 'click:1', rv_fetch_btn: 'click:1',
        rv_game_select: 'change:1', rv_mode: 'change:1', rv_depth_preset: 'change:1', rv_explain: 'change:1', rv_variant: 'change:1', rv_variant_which: 'change:1',
        rv_engine: 'change:1', rv_limit_kind: 'change:1', rv_limit_num: 'input:2 change:2', rv_multipv: 'change:1', rv_cpu: 'change:1', rv_human: 'change:1', rv_maia_band: 'change:1',
        rv_maia3_elo: 'change:1', rv_human_report: 'change:1', rv_strength: 'change:1', rv_book: 'change:1', rv_run: 'click:1', rv_run_all: 'click:1', rv_stop: 'click:1',
        rv_export: 'click:1', rv_fit: 'click:1', rv_fit_w: 'click:1', rv_fit_b: 'click:1', rv_fit_cancel: 'click:1', rv_ccr_run: 'click:1', rv_ccr_copy: 'click:1', rv_ccr_save: 'click:1',
        rv_ccr_ticket: 'click:1', rv_ee_tier: 'change:1', rv_ee_get: 'click:1', rv_ee_run: 'click:1', rv_ee_update: 'click:1', rv_ee_forget: 'click:1', rv_sf_get: 'click:1',
        rv_sf_forget: 'click:1', rv_charm_get: 'click:1', rv_charm_forget: 'click:1', rv_first: 'click:1', rv_prev: 'click:1', rv_next: 'click:1', rv_last: 'click:1',
        rv_prev_mistake: 'click:1', rv_next_mistake: 'click:1', rv_flip: 'click:1', rv_pgn_copy: 'click:1', rv_pgn_save: 'click:1', rv_card_copy: 'click:1', rv_card_save: 'click:1',
        rv_li_import: 'click:1', rv_li_study_btn: 'click:1', rv4_first: 'click:1', rv4_prev: 'click:1', rv4_next: 'click:1', rv4_last: 'click:1'});
    same('REVIEW-WIRE: the drop zone, the Advanced folds, the keys and the page-leave hooks are wired once',
        [B.P.dropZone, B.advanced.length, (B.P.doc.L.keydown || []).length, (B.win.L.pagehide || []).length, (B.win.L.hashchange || []).length], [true, 1, 1, 1, 1]);
    // the calls that wire no listener: the tooltips, the contents list's watcher, the budget box filled
    // from the stored time, and the panel's Review Game asked for
    await new Promise(r => setImmediate(r));
    same('REVIEW-WIRE: tooltips, the contents watcher, the budget box and the panel\'s game are set up',
        [B.seen.tooltips, B.seen.observed > 0, B.P.byId.rv_limit_num.value, B.P.byId.rv_limit_value.value, B.seen.storage], [1, true, '2.5', 2500, ['mephisto_review_pgn']]);
    const natives = vm.runInContext('self.MephistoEngines.ENGINES.filter(e => e.kind === "native").map(e => e.id)', B.c);
    same('REVIEW-WIRE: the page asks every native engine host whether it is installed', [natives.length > 0, B.asked.slice().sort()], [true, natives.slice().sort()]);

    // A revisit re-runs onInit on a fresh page while the module lives on: the page-level hooks are not doubled.
    const doc2 = page();
    B.P.all.splice(0, B.P.all.length, ...doc2.all); Object.keys(B.P.byId).forEach(k => delete B.P.byId[k]); Object.assign(B.P.byId, doc2.byId);
    let threw2 = null;
    try { await B.c.__page.onInit(); } catch (e) { threw2 = e.stack || String(e); }
    same('REVIEW-WIRE: a revisit wires the new page the same way, and the document and window hooks stay single',
        [threw2, JSON.stringify(wired(B.P)) === JSON.stringify(map), (B.P.doc.L.keydown || []).length, (B.win.L.pagehide || []).length, (B.win.L.hashchange || []).length], [null, true, 1, 1, 1]);
})().catch(e => { fails++; console.log('FAIL REVIEW-WIRE threw: ' + (e && e.stack || e)); });
