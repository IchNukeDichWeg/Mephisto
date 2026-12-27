// What the chess board (analysis.js) and the Shogi/Xiangqi board (large-board.js) of the Analysis page share: the
// rows of moves beside the board and the small helpers both write them with.
const $ = (id) => document.getElementById(id);
// the English default is also what the logic tests read: they run the page's code without MephistoI18n
const tr = (key, dflt, vars) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.t(key, dflt, vars)
    : String(dflt).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)));
const nodesText = (n) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.nodes(n) : `${Math.round(n)} nodes`);
// A decimal in the page's language (41,2 in German)
const numText = (x, digits) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.num(x, digits) : Number(x).toFixed(digits));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// One move of a list: its rank (in the colour of its arrow), its number and the move with the line after it.
// `share`: the per cent of a move that people play, drawn behind the row; an engine's line has none.
const lineRow = (i, colour, move, pv, value, uci, share) => `<div class="an-lrow${i === 0 ? ' an-top' : ''}" style="--an-rank:${colour}${share === undefined ? '' : `;--an-share:${share}%`}" data-uci="${esc(uci)}" role="button" tabindex="0" title="${esc(tr('an.click_to_play', 'Click to play {move}', {move}))}">
    <span class="an-lrank">${i + 1}</span><span class="an-lval">${esc(value)}</span>
    <span class="an-lmove">${esc(move)}${pv ? ` <span class="an-lpv">${esc(pv)}</span>` : ''}</span></div>`;
// A row that says why there are no moves
const noteRow = (text) => `<div class="an-lrow"><span class="an-lnote">${esc(text)}</span></div>`;

// A search redraws them several times a second. While their number stays the same each row keeps its ELEMENT, and
// its cells take no pointer (analysis.css): a press that starts on an element that is gone by the release is no
// click. Otherwise the focused row's PLACE keeps the focus.
function setLineRows(host, html) {
    const next = document.createElement('div');
    next.innerHTML = html;
    const ROW = '.an-lrow[data-uci]', old = [...host.querySelectorAll(ROW)], rows = [...next.querySelectorAll(ROW)];
    if (rows.length && rows.length === old.length) {
        rows.forEach((row, i) => {
            for (const name of ['data-uci', 'title', 'style']) old[i].setAttribute(name, row.getAttribute(name) || '');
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

export {$, tr, esc, nodesText, numText, lineRow, noteRow, setLineRows, wireLineRows};
