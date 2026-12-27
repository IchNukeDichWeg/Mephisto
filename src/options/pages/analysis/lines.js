// What the chess board (analysis.js) and the Shogi/Xiangqi board (large-board.js) of the Analysis page share: the
// rows of moves beside the board and the small helpers both write them with.
const $ = (id) => document.getElementById(id);
// the English default is also what the logic tests read: they run the page's code without MephistoI18n
const tr = (key, dflt, vars) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.t(key, dflt, vars)
    : String(dflt).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)));
const nodesText = (n) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.nodes(n) : `${Math.round(n)} nodes`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// A row that says why there are no moves
const noteRow = (text) => `<div class="an-lrow"><span></span><span class="an-lval">${esc(text)}</span><span></span></div>`;

// A search redraws them several times a second. While their number stays the same each row keeps its ELEMENT, and
// its cells take no pointer (analysis.css): a press that starts on an element that is gone by the release is no
// click. Otherwise the focused row's PLACE keeps the focus.
function setLineRows(host, html) {
    const next = document.createElement('div');
    next.innerHTML = html;
    const ROW = '.an-lrow[data-uci]', old = [...host.querySelectorAll(ROW)], rows = [...next.querySelectorAll(ROW)];
    if (rows.length && rows.length === old.length) {
        rows.forEach((row, i) => {
            for (const name of ['data-uci', 'title']) old[i].setAttribute(name, row.getAttribute(name) || '');
            old[i].innerHTML = row.innerHTML;
        });
        return;
    }
    const at = old.indexOf(document.activeElement);
    host.innerHTML = html;
    if (at >= 0 && rows.length) host.querySelectorAll(ROW)[Math.min(at, rows.length - 1)].focus();
}
// A click on a row plays it, and so does Enter or Space on a focused one
function wireLineRows(host, play) {
    const uciAt = (ev) => ev.target.closest?.('[data-uci]')?.dataset.uci;
    // the move that was under the pointer at the press: a redraw before the release can put another one in the row.
    // A click without a pointer (a screen reader's; detail 0) takes the row as it is.
    let pressed;
    host?.addEventListener('pointerdown', (ev) => { pressed = uciAt(ev); });
    host?.addEventListener('click', (ev) => { const uci = uciAt(ev); if (uci) play(ev.detail && pressed || uci); });
    host?.addEventListener('keydown', (ev) => {
        const uci = (ev.key === 'Enter' || ev.key === ' ') && uciAt(ev);
        if (!uci) return;
        ev.preventDefault();
        play(uci);
    });
}

export {$, tr, esc, nodesText, noteRow, setLineRows, wireLineRows};
