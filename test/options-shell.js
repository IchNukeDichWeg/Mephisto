// The real options.js on a stand-in page: its nav, #title, #content, the URL and the page loader.
//   hash      the page it opens on
//   stored    the settings store, as JSON strings
//   hold      pages whose files do not arrive before release()
//   world     more globals, or an existing vm context to run in
//   elements  more elements, by id
//   doc       more members of `document`
//   wrap      (load) => load: gets between options.js and the loader
// `calls` lists every page built, `onInit(page, args)` says what is listed.
const vm = require('vm');
const {fs, ROOT, MephistoControls, settings} = require('./logic/harness');

const TITLES = {'settings/general': 'General Settings', 'settings/appearance': 'Appearance', analysis: 'Analysis', review: 'Game Review', about: 'About'};

function optionsShell({hash = '#settings/general', stored = {}, hold = [], world = {}, doc = {}, elements = {}, wrap = (load) => load, onInit = (page) => page} = {}) {
    const heard = {doc: {}, win: {}}, calls = [], sheets = [], held = new Set(hold), waiting = [];
    const on = (map) => (type, f, o) => (map[type] ||= []).push(Object.assign(e => f(e), {capture: o === true || !!o?.capture}));
    const fire = (map, type, e = {}) => (map[type] || []).forEach(f => f(e));
    const cls = () => { const set = new Set(); return {add: k => set.add(k), remove: k => set.delete(k), contains: k => set.has(k), toggle: (k, v = !set.has(k)) => { v ? set.add(k) : set.delete(k); return v; }}; };
    const navLine = {scrollLeft: 0, getBoundingClientRect: () => ({left: 0})};
    const anchors = Object.fromEntries(Object.keys(TITLES).map(p => [p, {hash: '#' + p, dataset: {page: p, i18n: 'nav_' + p}, attrs: {}, closest: () => navLine, getBoundingClientRect: () => ({left: 0}),
        setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, addEventListener(t, f) { this.onclick = f; }}]));
    // innerText and textContent are one text, as in the DOM
    const title = {dataset: {}, text: '', get innerText() { return this.text; }, set innerText(v) { this.text = v; }, get textContent() { return this.text; }, set textContent(v) { this.text = v; }};
    const content = {innerHTML: '', appendChild() {}, replaceChildren(...kids) { this.kids = kids; }};
    const span = {textContent: ''}, dismiss = {addEventListener(t, f) { this.click = f; }};
    const notice = {hidden: true, querySelector: q => q === 'span' ? span : dismiss};
    const c = vm.createContext(world);
    // `pushes` counts the history entries a written hash added; traverse() is the browser's Back and Forward
    const loc = c.location || {};
    let url = hash;
    const changed = () => setTimeout(() => fire(heard.win, 'hashchange'), 0);
    loc.pushes = 0;
    Object.defineProperty(loc, 'hash', {get: () => url, set(v) { v = v.startsWith('#') ? v : '#' + v; if (v !== url) { url = v; loc.pushes++; changed(); } }});
    const given = {...c};
    const load = wrap(async (url) => {
        const p = /^(?:\.\/)?pages\/(.+)\/[^/]+$/.exec(url)[1];
        if (held.has(p)) await new Promise(r => waiting.push(r));
        if (url.endsWith('.html')) return {ok: true, text: async () => 'html:' + p};
        return {default: {title: TITLES[p], page: {onInit(...args) { calls.push(onInit(p, args)); }}}};
    });
    Object.assign(c, {console, setTimeout, clearTimeout, Promise, JSON, Array, requestAnimationFrame: () => 0, location: loc,
        history: {replaceState: (s, t, u) => { url = u; }},
        scrollTo() {}, matchMedia: () => ({matches: false, addEventListener() {}}),  MephistoControls: {...MephistoControls, wireTooltips() {}},
        MephistoConfig: Object.create(settings, {get: {value: (k) => stored[k] ?? null}, ready: {value: Promise.resolve()}, unread: {value: false}, themeIsDark: {value: () => false}}),
        chrome: {storage: {onChanged: {addListener() {}}}},
        MephistoI18n: {use: async () => {}, apply() {}, lang: 'en', t: (k, en) => en, errText: k => k},
        document: {addEventListener: on(heard.doc), documentElement: {classList: cls()},
            getElementById: (id) => ({title, options_notice: notice, version: {}, skip_nav: {addEventListener() {}}, ...elements})[id] || sheets.find(s => s.id === id) || null,
            querySelector: () => content,
            querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
            head: {append: (link) => sheets.push(link)},
            createElement: () => ({dataset: {}, style: {}, setAttribute(k, v) { this[k] = v; }}), ...doc},
        fetch: load, importPage: load, ...given});
    (c.chrome.runtime ||= {}).getManifest ||= () => ({version: '9.9.9'});
    c.window = c; c.addEventListener = on(heard.win);
    vm.runInContext('function buildRows() {}\n' + fs.readFileSync(ROOT + '/src/options/util/contents.js', 'utf8').replace(/^export /gm, '')
        + fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/gm, '').replace('await import(', 'await importPage('), c);
    fire(heard.doc, 'DOMContentLoaded');
    // options.js's handler first, then the link's own navigation, which a modifier key sends to a new tab
    const click = (p, keys = {}) => { const a = anchors[p]; a.onclick({target: a, button: 0, ...keys}); if (!Object.keys(keys).length) loc.hash = a.hash; };
    const traverse = (h) => { url = h; changed(); };
    const release = () => { held.clear(); waiting.splice(0).forEach(r => r()); };
    // every pending step is a microtask or a 0 ms timer, so a few short waits drain it whatever else runs
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5)); };
    return {c, calls, sheets, anchors, content, title, notice, span, dismiss, loc, heard, fire, click, traverse, release, settle};
}

module.exports = {optionsShell};
