// A fake page built from an options page's real HTML, for the checks that run a page's real wiring
// (review-wiring, settings-wiring, panel-wiring). One element per tag of the markup, with its attributes, text,
// options and listeners; dispatchEvent runs an element's own, fire() and click() go up the tree. Anything the wiring touches beyond that (styles, layout,
// Materialize) is a sink that accepts it. A selector the fake does not know throws, so a new query in
// the wiring is learned here on purpose instead of matching nothing.

// a value every property, call and construction of which is itself; `then` is undefined, so awaiting it ends
const sink = new Proxy(function () {}, {get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : sink), apply: () => sink, construct: () => sink});

class El {
    constructor(tag, attrs, page) {
        this.tag = tag; this.tagName = tag.toUpperCase(); this.attrs = attrs; this.page = page; this.L = {}; this.options = []; this.children = [];
        this.checked = 'checked' in attrs; this.disabled = 'disabled' in attrs; this.hidden = 'hidden' in attrs;
        this.id = attrs.id || ''; this.value = attrs.value ?? ''; this.own = ''; this.html = ''; this.innerText = ''; this.style = Object.defineProperties({}, {setProperty: {value(k, v) { this[k] = v; }}, getPropertyValue: {value(k) { return this[k] ?? ''; }}, removeProperty: {value(k) { delete this[k]; }}}); this.files = [];
        this.parentElement = sink;
        for (const k of ['min', 'max', 'step', 'type', 'href', 'title', 'placeholder']) this[k] = attrs[k] ?? '';
        this.dataset = new Proxy(Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (m, c) => c.toUpperCase()), v])), {
            set: (d, k, v) => { d[k] = String(v); attrs['data-' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())] = String(v); return true; }});
        const cls = this.classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
        this.classList = {toggle: (c, on) => ((on ?? !cls.has(c)) ? (cls.add(c), true) : (cls.delete(c), false)), add: (...c) => c.forEach(x => cls.add(x)),
            remove: (...c) => c.forEach(x => cls.delete(x)), contains: c => cls.has(c)};
    }
    // markup written into an element becomes its children (and joins the page's element list, so its ids are
    // found); what it replaces leaves the list, or a lookup in the page would still find it
    get innerHTML() { return this.html; }
    set innerHTML(v) {
        const gone = new Set(this.descendants()), P = this.page;
        if (gone.size) P.all = P.all.filter(e => !gone.has(e));
        for (const e of gone) if (e.id && P.byId[e.id] === e) delete P.byId[e.id];
        this.html = String(v); this.children = []; this.options = []; parseInto(this, this.html, P);
    }
    // its own words, then those of its children (the markup's order between the two is not kept)
    get textContent() { return !this.children.length ? this.own : [this.own, ...this.children.map(c => c.textContent)].filter(Boolean).join(' '); }
    set textContent(v) { this.replaceChildren(); this.own = v; }
    get className() { return [...this.classes].join(' '); }
    set className(v) { this.classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => this.classes.add(c)); }
    get nodeType() { return 1; }
    get childNodes() { const e = this; return [{nodeType: 3, get nodeValue() { return String(e.own); }, get textContent() { return String(e.own); }, set textContent(v) { e.own = v; }}, ...this.children]; }
    get firstChild() { return this.children[0] || null; }
    get logName() { return '#' + this.id; }   // how a fake world writes this element down
    get text() { return this.textContent; }
    get selectedIndex() { return this.options.findIndex(o => o.value === this.value); }
    get selectedOptions() { return this.options.filter(o => o.value === this.value); }
    // a node has one parent: adding it somewhere takes it out of where it was, as in the DOM
    detach() { const p = this.parentElement; if (p instanceof El) p.children = p.children.filter(c => c !== this); }
    insertBefore(e, before) { this.appendChild(e); if (before) { this.children.pop(); this.children.splice(this.children.indexOf(before), 0, e); } return e; }
    appendChild(e) {
        if (e instanceof El) e.detach();
        e.parentElement = this; this.children.push(e);
        // drawn by a script: in the page's list from here on, as what innerHTML writes is
        if (e instanceof El && this.page.drawn) for (const x of [e, ...e.descendants()]) if (!this.page.all.includes(x)) { this.page.all.push(x); if (x.id) this.page.byId[x.id] = x; }
        if (this.tag === 'select' && e.tag === 'option') { this.options.push(e); if (this.options.length === 1) this.value = e.value; }
        return e;
    }
    add(o) { this.appendChild(o); if (o.selected) this.value = o.value; }
    append(...es) { es.forEach(e => typeof e === 'object' && this.appendChild(e)); }
    prepend(...es) { es.forEach(e => typeof e === 'object' && this.insertBefore(e, this.children[0])); }
    replaceChildren(...es) { this.children = []; this.append(...es); }
    remove() { this.detach(); this.parentElement = sink; const gone = new Set([this, ...this.descendants()]); this.page.all = this.page.all.filter(e => !gone.has(e)); }
    cloneNode() { return new El(this.tag, {...this.attrs}, this.page); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (m, c) => c.toUpperCase())] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    hasAttribute(k) { return k in this.attrs; }
    removeAttribute(k) { delete this.attrs[k]; }
    toggleAttribute(k, on) { if (on ?? !(k in this.attrs)) this.attrs[k] = ''; else delete this.attrs[k]; }
    addEventListener(t, f) { (this.L[t] ||= []).push(f); }
    removeEventListener(t, f) { this.L[t] = (this.L[t] || []).filter(g => g !== f); }
    dispatchEvent(ev) { for (const f of [...(this.L[ev.type] || [])]) f.call(this, Object.assign({target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}}, ev)); return true; }
    // an event as a person makes it: on this element first, then up the tree until a listener stops it
    fire(type, init = {}) {
        const ev = {key: '', prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...init};
        // not enumerable: a log writes the event down, and the page under an element is a circle
        const set = (k, value) => Object.defineProperty(ev, k, {value, configurable: true});
        set('type', type); set('target', this);
        for (let e = this; e instanceof El && !ev.stopped; e = e.parentElement) { set('currentTarget', e); for (const f of [...(e.L[type] || [])]) f.call(e, ev); }
        return ev;
    }
    // laid out as 7 px per character of text, so a fit to the widest label measures something
    getBoundingClientRect() { const width = 7 * String(this.textContent).length; return {width, height: 16, top: 0, left: 0, right: width, bottom: 16}; }
    // the markup's nesting is kept, so a lookup inside an element and closest() see the real tree
    descendants() { return this.children.flatMap(c => c instanceof El ? [c, ...c.descendants()] : []); }
    // `:scope > x` is a child of this element; any other selector is matched against every descendant
    scoped(q) { const m = q.match(/^:scope\s*>\s*(.+)$/); return m ? this.children.filter(c => c instanceof El && this.page.match(m[1])(c)) : this.descendants().filter(this.page.match(q)); }
    querySelector(q) { return this.scoped(q)[0] ?? null; }
    querySelectorAll(q) { return this.scoped(q); }
    matches(q) { return this.page.match(q)(this); }
    contains(o) { return o === this || this.descendants().includes(o); }
    closest(q) { const m = this.page.match(q); for (let e = this; e instanceof El; e = e.parentElement) if (m(e)) return e; return null; }
    focus() { this.page.doc.activeElement = this; } blur() {} click() { this.fire('click'); } select() {} scrollIntoView() {} showModal() {} close() {}
}

// the elements of `html`, appended under `root` with their nesting, and listed in P.all / P.byId
function parseInto(root, html, P) {
    const stack = [root];
    const VOID = new Set(['input', 'br', 'img', 'meta', 'link', 'hr', 'source', 'col', 'wbr']);
    let select = null;
    const markup = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const {0: all, 1: close, 2: tag, 3: rest, 4: selfClose, 5: text, index} of markup.matchAll(/<(\/?)(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>([^<]*)/g)) {
        if (close) { const at = stack.map(e => e.tag).lastIndexOf(tag); if (at > 0) { stack[at].html = markup.slice(stack[at].from, index); stack.length = at; } continue; }
        const attrs = Object.fromEntries([...rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? '']));
        const e = new El(tag, attrs, P); e.own = text.trim(); P.all.push(e);
        e.from = index + all.length - text.length;
        stack[stack.length - 1].appendChild(e);
        if (!VOID.has(tag) && !selfClose) stack.push(e);
        if (attrs.id) P.byId[attrs.id] = e;
        if (tag === 'select') select = e;
        if (tag === 'option' && select) { if (!select.options.includes(e)) select.options.push(e); if (select.options.length === 1 || 'selected' in attrs) select.value = e.value; }
    }
}

// The page: every tag of `html` as an El, getElementById, and the selectors `extra` teaches beyond the
// built-in .class, [attr], tag and tag[type=x] forms. `extra` maps a selector to a test on an El.
function fakePage(html, extra = {}) {
    const P = {all: [], byId: {}, L: {}};
    const root = new El('body', {}, P);
    parseInto(root, html, P);
    P.drawn = true;
    // CSS selectors: lists (a, b), descendant and child (>) combinators, and compounds of tag, #id,
    // .class and [attr], [attr=v], [attr^=v]; anything else throws
    const compound = (c) => {
        const parts = c.match(/^([a-z][\w-]*|\*)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?:[\^]?=(?:"[^"]*"|[^\]]*))?\])*)$/);
        if (!parts) throw new Error('the fake page has no selector ' + c);
        const tests = [];
        if (parts[1] && parts[1] !== '*') tests.push(e => e.tag === parts[1]);
        for (const [t] of parts[2].matchAll(/#[\w-]+|\.[\w-]+|\[[^\]]+\]/g)) {
            if (t[0] === '#') tests.push(e => e.id === t.slice(1));
            else if (t[0] === '.') tests.push(e => e.classes.has(t.slice(1)));
            else {
                const [, k, op, raw] = t.match(/^\[([\w-]+)(?:([\^]?=)(.*))?\]$/);
                const v = raw?.replace(/^"|"$/g, '');
                tests.push(op === '=' ? e => e.attrs[k] === v : op === '^=' ? e => (e.attrs[k] ?? '').startsWith(v) : e => k in e.attrs);
            }
        }
        return e => tests.every(f => f(e));
    };
    const chain = (q) => {
        const toks = q.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
        if (toks[0] === ':scope') throw new Error('the fake page has no selector ' + q);
        const steps = [];
        for (let i = toks.length - 1; i >= 0; i--) {
            if (toks[i] === '>') continue;
            steps.push({m: compound(toks[i]), child: toks[i + 1] === '>'});
        }
        // steps[0] is the element itself; each later step is a parent (child) or any ancestor (descendant)
        return (e) => {
            if (!steps[0].m(e)) return false;
            let at = e;
            for (let s = 1; s < steps.length; s++) {
                let p = at.parentElement;
                if (steps[s - 1].child) { if (!(p instanceof El) || !steps[s].m(p)) return false; at = p; continue; }
                while (p instanceof El && !steps[s].m(p)) p = p.parentElement;
                if (!(p instanceof El)) return false;
                at = p;
            }
            return true;
        };
    };
    const match = P.match = (q) => {
        if (q in extra) return extra[q];
        const alts = q.split(',').map(chain);
        return e => alts.some(f => f(e));
    };
    P.doc = {L: P.L, body: root, documentElement: new El('html', {}, P), activeElement: null,
        getElementById: id => P.byId[id] ?? P.all.find(e => e.id === id) ?? null, querySelectorAll: q => P.all.filter(match(q)), querySelector: q => P.all.find(match(q)) ?? null,
        addEventListener(t, f, o) { (P.L[t] ||= []).push(f); o?.signal?.addEventListener('abort', () => P.doc.removeEventListener(t, f)); }, removeEventListener(t, f) { P.L[t] = (P.L[t] || []).filter(g => g !== f); },
        createElement: tag => new El(tag, {}, P), createTextNode: text => ({nodeType: 3, textContent: text})};
    return P;
}

// a window whose listeners are counted
function fakeWindow(extra = {}) {
    return Object.assign({L: {}, addEventListener(t, f) { (this.L[t] ||= []).push(f); }, removeEventListener(t, f) { this.L[t] = (this.L[t] || []).filter(g => g !== f); },
        open() {}, scrollTo() {}, innerWidth: 1280, innerHeight: 800}, extra);
}

// every element with an id that has listeners, as {id: 'type:count ...'}: a dropped or doubled wiring call changes it
const listenerMap = (P) => Object.fromEntries(P.all.filter(e => e.id && Object.values(e.L).some(l => l.length))
    .map(e => [e.id, Object.entries(e.L).filter(([, l]) => l.length).map(([t, l]) => t + ':' + l.length).join(' ')]));

// Another value for a setting's control, set as a person does it; gives it back as the store should hold it
function change(el) {
    const {value, step, max} = el, by = Number(step) || 1;
    if (el.type === 'checkbox') el.checked = !el.checked;
    else if (el.tag === 'select') el.value = el.options.find(o => o.value !== value).value;
    else el.value = /^(number|range)$/.test(el.type) ? String(Number(value) + (max !== '' && Number(value) + by > Number(max) ? -by : by)) : 'typed';
    if (el.tag !== 'select' && el.type !== 'checkbox') el.fire('input');
    el.fire('change');
    return JSON.stringify(el.type === 'checkbox' ? el.checked : /^(number|range)$/.test(el.type) ? Number(el.value) : el.value);
}

// Every setting in `controls` (key -> its element) is changed once. Gives those not stored once and as they read:
// a dropped or a doubled wiring call, however the page wires them. `config` is the page's MephistoConfig.
function wronglyStored(controls, config) {
    const {set} = config, wrong = [];
    for (const [key, el] of Object.entries(controls)) {
        const kept = [];
        config.set = function (k, v) { if (k === key) kept.push(v); return set.call(this, k, v); };
        const want = change(el);
        if (kept.length !== 1 || kept[0] !== want) wrong.push([key, want, kept]);
    }
    config.set = set;
    return wrong;
}

// the module's imports as names, and its body with them taken out and its default export handed to __define(), for a vm run
function moduleBody(src) {
    const lists = (re) => [...src.matchAll(re)].flatMap(m => m[1].split(',').map(s => s.trim()));
    // several files of one page as one text: what they export stands in it, and each may name the same shared objects
    const own = new Set(lists(/^export \{([^}]+)\};$/gm)), imports = lists(/^import \{([^}]+)\} from "[^"]+";$/gm).filter(n => !own.has(n));
    const body = src.replace(/^import \{[^}]+\} from "[^"]+";$|^export \{[^}]+\};$/gm, '').replace(/^const (?=(?:\w+|\{[^}]+\}) = (?:(?:self\.)?Mephisto\w+|Core);)/gm, 'var ')
        .replace(/^export default (\{[\s\S]*\});/m, '__define($1);');
    return {imports, body};
}

// The part of IndexedDB the stores use: get, getAll, put and clear on one keyPath, each request answered later, and a
// transaction that completes once none is left. Values are cloned in and out, as the real one does.
function fakeIndexedDB() {
    const dbs = {}, clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
    const open = (name) => {
        const fresh = !dbs[name], stores = dbs[name] ||= {}, rq = {};
        rq.result = {close() {}, createObjectStore(s, {keyPath}) { stores[s] = {keyPath, rows: new Map()}; }, transaction(s) {
            const tx = {}, {keyPath, rows} = stores[s];
            let open = 0;
            const done = () => setImmediate(() => { if (!open) tx.oncomplete?.(); });
            const ask = (f) => { const r = {}; open++; setImmediate(() => { r.result = f(); open--; r.onsuccess?.(); done(); }); return r; };
            tx.objectStore = () => ({get: k => ask(() => clone(rows.get(k))), getAll: () => ask(() => [...rows.values()].map(clone)),
                put: (v) => { const c = clone(v); return ask(() => { rows.set(c[keyPath], c); return c[keyPath]; }); }, clear: () => ask(() => rows.clear())});
            return tx;
        }};
        setImmediate(() => { if (fresh) rq.onupgradeneeded?.(); rq.onsuccess?.(); });
        return rq;
    };
    return {open, data: (name, store) => dbs[name]?.[store]?.rows || new Map()};
}

module.exports = {fakeIndexedDB, sink, El, fakePage, fakeWindow, listenerMap, change, wronglyStored, moduleBody};
