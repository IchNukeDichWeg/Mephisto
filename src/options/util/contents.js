// THE OPEN PAGE'S CONTENTS (#toc), in the sidebar under the page's own entry. On a page cut into [data-tab] blocks
// (Settings) an entry shows its blocks and hides the others. On any other page it scrolls to its section, and
// the section being read is marked.
const TAB_KEY = 'mephisto.set_tab';
const links = () => [...document.querySelectorAll('#toc a[href^="#"]')];
const idOf = (a) => a.getAttribute('href').slice(1);

function mark(id) {
    for (const a of links()) {
        if (idOf(a) === id) {
            a.setAttribute('aria-current', 'true');
            a.scrollIntoView?.({block: 'nearest', inline: 'nearest'});   // the bar of a narrow window is wider than it
        } else a.removeAttribute('aria-current');
    }
}

// false: the page has no such block
export function openSection(id) {
    const blocks = [...document.querySelectorAll('[data-tab]')];
    if (!blocks.some(b => b.dataset.tab === id)) return false;
    for (const b of blocks) b.classList.toggle('set-away', b.dataset.tab !== id);
    mark(id);
    try { localStorage.setItem(TAB_KEY, id); } catch (e) { /* this visit only */ }
    return true;
}

// Right after the page's markup is in place, so it never paints whole first
export function showContents() {
    let last = null;
    try { last = localStorage.getItem(TAB_KEY); } catch (e) { /* the first block */ }
    if (!openSection(last) && !openSection(document.querySelectorAll('[data-tab]')[0]?.dataset.tab)) markInView();
}

// where a click on an entry left the page: the last sections are too short to reach the top, so there the
// entry that was clicked keeps the mark until the page moves again
let clickedAt = null;

export function markInView() {
    if (document.querySelector('[data-tab]') || scrollY === clickedAt) return;
    clickedAt = null;
    const secs = links().map(a => document.getElementById(idOf(a))).filter(s => s?.offsetHeight);
    const atEnd = scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
    const read = atEnd ? secs.at(-1) : secs.findLast(s => s.getBoundingClientRect().top < 120) || secs[0];
    if (read) mark(read.id);
}

// The links are never followed: "#timing" is no page, and the address router would open the default one.
export function onContentsClick(e) {
    const a = e.target.closest?.('#toc a[href^="#"]');
    if (!a) return;
    e.preventDefault();
    const id = idOf(a);
    // while the search shows matches of every section, an entry goes to its own
    if (openSection(id) && !document.querySelector('.filtering')) return scrollTo(0, 0);
    document.getElementById(id)?.scrollIntoView();
    clickedAt = scrollY;
    mark(id);
}
