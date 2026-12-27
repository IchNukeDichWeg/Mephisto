// Small helpers the options pages share.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// say(text, bad) for the status line of this id. Looked up by id each time: a job can outlive the markup it began on.
function sayIn(id) {
    return (text, bad) => {
        const el = document.getElementById(id);
        if (el) { el.textContent = text || ''; el.style.color = bad ? 'var(--mp-bad)' : ''; }
    };
}

// A page's own setting, or `dflt` when it is unset or unreadable. The settings of the panel go through
// MephistoConfig.setting, which knows their defaults.
function storedOr(key, dflt) {
    try { return JSON.parse(MephistoConfig.get(key) || 'null') ?? dflt; } catch (e) { return dflt; }
}
function setCfg(key, value) { MephistoConfig.set(key, JSON.stringify(value)); }

function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// An exported page is one file that opens anywhere: its style sheets go in as text, its pictures as data URLs.
async function inlineText(path) {
    try {
        const r = await fetch(chrome.runtime.getURL(path.replace(/^\//, '')));
        return r.ok ? await r.text() : '';
    } catch (e) { return ''; }
}
async function inlineImage(url) {
    try {
        const r = await fetch(url);
        if (!r.ok) return null;
        const bin = Array.from(new Uint8Array(await r.arrayBuffer()), b => String.fromCharCode(b)).join('');
        return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(bin)}`;
    } catch (e) { return null; }
}

// The board of such a file. The copy carries the pixel size it had on the page in every square's style, and no
// script sizes it again: one exported from a 1440px window was 350px too wide for a phone. Here the squares are
// eighths of the column.
const FILE_BOARD_CSS = `
  .mp-board-wrap { aspect-ratio: auto; }
  .mp-board, .mp-board > div { width: auto !important; height: auto !important; }
  .mp-board > div > div { display: flex; }
  .mp-board .square-55d63 { width: 12.5% !important; height: auto !important; aspect-ratio: 1; }
  .mp-board img { position: absolute; inset: 0; width: 100% !important; height: 100% !important; }
  .mp-arrows { width: calc(100% - 4px) !important; height: calc(100% - 4px) !important; }   /* the board's 2px border */
`;

export {$, esc, sayIn, storedOr, setCfg, saveBlob, inlineText, inlineImage, FILE_BOARD_CSS};
