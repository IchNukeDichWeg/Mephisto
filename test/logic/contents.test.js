// Logic checks: the contents list in the options sidebar (src/options/util/contents.js), run on a small page.
// Run alone with: node test/logic/contents.test.js
const {fs, vm, ROOT, ok, eq} = require('./harness');
const {fakePage} = require('../fake-page');
const src = fs.readFileSync(ROOT + '/src/options/util/contents.js', 'utf8').replace(/^export /gm, '');

// `tops`: where each section starts on a page `height` high, in a window 900 high
function page(html, {stored = {}, tops = {}, height = 900} = {}) {
    const P = fakePage(html), at = {y: 0};
    const go = (y) => { at.y = Math.max(0, Math.min(y, height - 900)); };
    for (const [id, top] of Object.entries(tops)) Object.assign(P.byId[id], {offsetHeight: 200, scrollIntoView: () => go(top),
        getBoundingClientRect: () => ({top: top - at.y, bottom: top + 200 - at.y})});
    P.doc.documentElement.scrollHeight = height;
    const c = vm.createContext({document: P.doc, innerHeight: 900, get scrollY() { return at.y; }, scrollTo: (x, y) => go(y),
        localStorage: {getItem: k => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; }}});
    vm.runInContext(src, c);
    const click = (id) => { const e = {target: P.all.find(a => a.attrs.href === '#' + id), stopped: false, preventDefault() { this.stopped = true; }}; c.onContentsClick(e); return e.stopped; };
    return {P, c, stored, click, go, shown: () => P.all.filter(e => e.dataset.tab && !e.classList.contains('set-away')).map(e => e.id),
        marked: () => P.all.filter(e => e.attrs['aria-current']).map(e => e.attrs.href)};
}
const toc = (...ids) => `<ul id="toc">${ids.map(i => `<li><a href="#${i}">${i}</a></li>`).join('')}</ul>`;

// ---- a page cut into blocks: one entry's blocks at a time ----
{
    const html = toc('basics', 'timing') + '<section id="basics" data-tab="basics"></section><section id="timing" data-tab="timing"></section><section id="humanize" data-tab="timing"></section>';
    const fresh = page(html);
    fresh.c.showContents();
    eq('contents: a first visit shows the first entry\'s block alone, and marks it', [fresh.shown(), fresh.marked()], [['basics'], ['#basics']]);
    fresh.go(0);
    const stopped = fresh.click('timing');
    eq('...a click shows every block of its entry and hides the others', [fresh.shown(), fresh.marked()], [['timing', 'humanize'], ['#timing']]);
    ok('...and is not followed: the address router would open the default page', stopped);
    const back = page(html, {stored: fresh.stored});
    back.c.showContents();
    eq('...the next visit opens where the last one was', back.shown(), ['timing', 'humanize']);
    const gone = page(html, {stored: {'mephisto.set_tab': 'an_old_name'}});
    gone.c.showContents();
    eq('...a block that no longer exists falls back to the first', gone.shown(), ['basics']);
    ok('...and opening one the page does not have says so', gone.c.openSection('nothing') === false && gone.shown().join() === 'basics');
}
// ---- in a narrow window the contents are one line that scrolls sideways: the marked entry comes into it ----
{
    const p = page(toc('basics', 'timing') + '<section id="basics" data-tab="basics"></section><section id="timing" data-tab="timing"></section>'), line = p.P.all.find(e => e.attrs.id === 'toc');
    line.scrollLeft = 0; line.getBoundingClientRect = () => ({left: 10});
    p.P.all.filter(e => e.attrs.href).forEach((a, i) => { a.getBoundingClientRect = () => ({left: 10 + 300 * i - line.scrollLeft}); });
    p.click('timing');
    eq('contents: the line scrolls to the entry that is marked, with a part of the one before', line.scrollLeft, 260);
}
// ---- the Tab key reaches an entry that is partly out of the line ----
{
    const c = vm.createContext({document: {}}); vm.runInContext(src, c);
    const line = {scrollLeft: 0, getBoundingClientRect: () => ({left: 0, right: 400})};
    const focus = (left, keyboard = true) => { line.scrollLeft = 0; const a = {getBoundingClientRect: () => ({left, right: left + 97}), closest: () => line};
        c.onBarFocus({target: {closest: (s) => !keyboard && /:focus-visible/.test(s) ? null : a}}); return line.scrollLeft; };
    eq('contents: an entry the Tab key reaches comes whole into the line, one that is in it stays, and so does one the mouse presses',
       [focus(312), focus(200), focus(312, false)], [272, 0, 0]);
}
// ---- while the search shows matches of every block, an entry goes to its own ----
{
    const p = page('<div class="set-page filtering">' + toc('basics', 'timing') + '<section id="basics" data-tab="basics"></section><section id="timing" data-tab="timing"></section></div>',
        {tops: {basics: 0, timing: 700}, height: 2000});
    p.click('timing');
    eq('contents: an entry clicked during a search goes to its place among the matches', [p.c.scrollY, p.marked()], [700, ['#timing']]);
}
// ---- a long page: the section being read is marked ----
{
    const ids = ['game', 'report', 'mistakes', 'strength'];
    const p = page(toc(...ids) + ids.map(i => `<section id="${i}"></section>`).join(''), {tops: {game: 100, report: 1000, mistakes: 2300, strength: 2600}, height: 2900});
    const at = (y) => { p.go(y); p.c.markInView(); return p.marked().join(); };
    p.c.showContents();
    eq('contents: a long page marks its first section, then the one being read, and the last at its end',
       [p.marked().join(), at(950), at(1500), at(2000)], ['#game', '#report', '#report', '#strength']);
    p.click('mistakes'); p.c.markInView();
    eq('...a clicked section the page cannot bring to the top keeps its mark', p.marked(), ['#mistakes']);
    eq('...until the page moves', [at(1990), at(2000)], ['#report', '#strength']);
}
