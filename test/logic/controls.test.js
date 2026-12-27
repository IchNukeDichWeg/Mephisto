// Logic checks: the tooltip and the slider's fill (src/ui/controls.js).
// Run alone with: node test/logic/controls.test.js
const {fs, vm, ROOT, ok, eq} = require('./harness');

const src = fs.readFileSync(ROOT + '/src/ui/controls.js', 'utf8');

// A window with one root in it. Every element of the root has its rect and, by closest(), the element it sits in.
function world({width = 1200, height = 800, zoom = 1} = {}) {
    const heard = () => { const on = {}; return {on, addEventListener(t, f) { (on[t] ??= []).push(f); }, fire(t, e = {}) { for (const f of on[t] ?? []) f(e); }}; };
    const tips = [];
    const document = {...heard(), createElement: () => {
        const cls = new Set(), tip = {style: {}, attrs: {}, offsetWidth: 200, offsetHeight: 60, isConnected: false,
            setAttribute(k, v) { this.attrs[k] = v; }, classList: {add: c => cls.add(c), remove: c => cls.delete(c)},
            get up() { return cls.has('on') ? this.textContent : null; }, get at() { return [this.style.left, this.style.top]; },
            get currentCSSZoom() { return zoom * (+this.style.zoom || 1); }};
        tips.push(tip); return tip;
    }};
    const self = {}, c = vm.createContext({self, document, WeakMap, innerWidth: width, innerHeight: height});
    vm.runInContext(src, c);
    const host = {kids: [], appendChild(n) { this.kids.push(n); n.isConnected = true; }};
    const root = {...heard(), contains: (n) => n !== 'outside'};
    const el = (tip, r = {}, {position, row} = {}) => {
        const e = {dataset: {position}, getAttribute: () => e.tip, tip, getBoundingClientRect: () => ({left: 10, top: 100, bottom: 120, ...r}),
            closest: (s) => (s === '.tooltipped' ? (tip != null ? e : null) : row ?? null)};
        return e;
    };
    return {self, document, host, root, el, tips, wire: () => self.MephistoControls.wireTooltips(root, host), over: (target) => root.fire('mouseover', {target})};
}

{
    const w = world(); w.wire();
    const [tip] = w.tips, a = w.el('First'), b = w.el('Second');
    w.over(a);
    eq('TIP: the pointer on an element shows its text, 6 px under it', [tip.up, tip.at], ['First', ['10px', '126px']]);
    a.tip = 'Zuerst'; tip.style.top = 'kept'; w.over({closest: () => a});
    eq('...moving between two children of it does not show it again', [tip.up, tip.style.top], ['First', 'kept']);
    w.over(b); eq('...the next element shows its own', tip.up, 'Second');
    w.over(a); eq('...and the text is read then, so a change of language needs nothing', tip.up, 'Zuerst');
    w.over(w.el(null)); eq('...an element without one hides it', tip.up, null);
    w.over(a); w.root.fire('mouseout', {relatedTarget: 'outside'}); eq('...and so does leaving the root', tip.up, null);
    b.dataset.key = 'A'; w.over(b); eq('...a hotkey stands at its end', tip.up, 'Second (A)');
    w.over(w.el('')); eq('...an empty text shows nothing', tip.up, null);
    w.wire(); w.wire(); eq('a second call adds no tip and no listener', [w.tips.length, w.root.on.mouseover.length, w.document.on.keydown.length], [1, 1, 1]);
    tip.isConnected = false; w.wire(); eq('...it puts back one that left the page', [w.host.kids.length, tip.isConnected], [2, true]);
}
{
    const at = (r, o = {}, win) => { const w = world(win); w.wire(); w.over(w.el('x', r, o)); return w.tips[0].at; };
    eq('TIP: it goes over an element that asks for that, or that has no room under it', [at({}, {position: 'top'}), at({top: 700, bottom: 780})], [['10px', '34px'], ['10px', '634px']]);
    eq('...not off the top', at({top: 20, bottom: 40}, {position: 'top'}), ['10px', '46px']);
    eq('...and stays inside a window that is too narrow or too low', [at({left: 1150}), at({top: 20, bottom: 90}, {}, {height: 100})], [['996px', '126px'], ['10px', '36px']]);
}
{
    // the toolbar popup is zoomed to 0.7: the tip sat over its own label, with 8 px text
    const w = world({zoom: 0.7, width: 400, height: 460}); w.wire(); w.over(w.el('x', {left: 292, top: 165, bottom: 183}));
    const [tip] = w.tips; ok('TIP: in a zoomed page the tip undoes the zoom, and its place is in screen px', Math.abs(tip.currentCSSZoom - 1) < 1e-9 && tip.at.join() === '196px,189px', [tip.currentCSSZoom, tip.at]);
    const n = world(); n.wire(); n.over(n.el('x')); eq('...and sets none where there is none', n.tips[0].style.zoom, '');
}
{
    const w = world(); w.wire();
    const [tip] = w.tips, name = w.el('Threads'), box = w.el(null, {}, {row: {querySelector: () => name}}), lone = w.el(null), to = (target) => w.root.fire('focusin', {target});
    to(box); eq('TIP: a focus that no key moved shows nothing', tip.up, null);
    w.root.fire('keydown'); to(box); eq('Tab onto a control shows the tip of its row', tip.up, 'Threads');
    w.root.fire('focusout'); eq('...and leaving it hides that', tip.up, null);
    to(lone); eq('...a control with no tip near it shows none', tip.up, null);
    w.root.fire('pointerdown'); to(box); eq('...nor does a control focused with the mouse', tip.up, null);
    w.over(name); w.root.fire('focusout'); eq('...and a hovered one stays when the focus leaves', tip.up, 'Threads');
    w.document.fire('keydown', {key: 'a'}); eq('any other key leaves it up', tip.up, 'Threads');
    w.document.fire('keydown', {key: 'Escape'}); eq('Escape puts it away', tip.up, null);
}
{
    const {self} = world(), fill = (min, max, value) => { let v; self.MephistoControls.paintRange({min, max, value, style: {setProperty: (k, x) => { v = [k, x]; }}}); return v; };
    eq('SLIDER: --fill is the value\'s share of min..max', [fill('0', '200', '50'), fill('10', '20', '20'), fill('', '', '30')], [['--fill', '25%'], ['--fill', '100%'], ['--fill', '30%']]);
}
