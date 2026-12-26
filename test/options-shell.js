// The real options.js on a stand-in page: its nav, #title, #content, the URL and the page loader.
//   hash    the page it opens on
//   hold    pages whose files do not arrive before release()
//   world   more globals, or an existing vm context to run in
//   doc     more members of `document`
//   wrap    (load) => load: gets between options.js and the loader
// `calls` lists every page built, `onInit(page, args)` says what is listed.
const vm = require('vm');
const {fs, ROOT} = require('./logic/harness');

const TITLES = {'settings/general': 'General Settings', 'settings/appearance': 'Appearance', analysis: 'Analysis', review: 'Game Review', about: 'About'};

function optionsShell({hash = '#settings/general', hold = [], world = {}, doc = {}, wrap = (load) => load, onInit = (page) => page} = {}) {
    const heard = {doc: {}, win: {}}, calls = [], held = new Set(hold), waiting = [];
    const on = (map) => (type, f, o) => (map[type] ||= []).push(Object.assign(e => f(e), {capture: o === true || !!o?.capture}));
    const fire = (map, type, e = {}) => (map[type] || []).forEach(f => f(e));
    const cls = () => { const set = new Set(); return {add: k => set.add(k), remove: k => set.delete(k), contains: k => set.has(k), toggle: (k, v = !set.has(k)) => { v ? set.add(k) : set.delete(k); return v; }}; };
    const nav = {id: 'nav-mobile', tagName: 'UL', classList: cls()}, anchors = {};
    for (const p of Object.keys(TITLES)) {
        const li = {id: '', tagName: 'LI', classList: cls(), parentElement: nav};
        anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls(), parentElement: li, dataset: {i18n: 'nav_' + p}, addEventListener(t, f) { this.onclick = f; }};
    }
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
    Object.assign(c, {console, setTimeout, clearTimeout, Promise, JSON, Array, requestAnimationFrame: () => 0, location: loc,
        history: {replaceState: (s, t, u) => { url = u; }},
        M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
        MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
        chrome: {storage: {onChanged: {addListener() {}}}},
        MephistoI18n: {use: async () => {}, apply() {}, lang: 'en', t: (k, en) => en, errText: k => k},
        document: {addEventListener: on(heard.doc), documentElement: {classList: cls()},
            getElementById: (id) => anchors[id] || {title, options_notice: notice, header: {scrollIntoView() {}}}[id] || null,
            querySelector: (s) => s === 'head' ? {appendChild() {}} : content,
            querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
            getElementsByClassName: () => [],
            createElement: () => ({dataset: {}, style: {}, setAttribute(k, v) { this[k] = v; }}), ...doc},
        require: wrap(async (path, type = 'js') => {
            const p = path.replace(/^pages\//, '').replace(/\/[^/]+$/, '');
            if (held.has(p)) await new Promise(r => waiting.push(r));
            if (type === 'html') return {innerHTML: 'html:' + p};
            if (type === 'css') return {};
            return {title: TITLES[p], page: {onInit(...args) { calls.push(onInit(p, args)); }}};
        }), ...given});
    c.window = c; c.addEventListener = on(heard.win);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, ''), c);
    fire(heard.doc, 'DOMContentLoaded');
    // options.js's handler first, then the link's own navigation, which a modifier key sends to a new tab
    const click = (p, keys = {}) => { const a = anchors[p]; a.onclick({target: a, button: 0, ...keys}); if (!Object.keys(keys).length) loc.hash = a.hash; };
    const traverse = (h) => { url = h; changed(); };
    const release = () => { held.clear(); waiting.splice(0).forEach(r => r()); };
    // every pending step is a microtask or a 0 ms timer, so a few short waits drain it whatever else runs
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5)); };
    return {c, calls, anchors, content, title, notice, span, dismiss, loc, heard, fire, click, traverse, release, settle};
}

module.exports = {optionsShell};
