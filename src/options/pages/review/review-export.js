// Game Review: the report as a file - HTML page, annotated PGN, picture - and its way to lichess.
// It draws the page's own board and graph again for the copy, so it takes those functions from review.js, which
// loads this file: they are only there once the page runs, so nothing here may use them while it loads.
import {tr, esc, lossNum, CLASS_COLOUR, CLASS_LABEL, shownClass, shownLabel, playerName, playerLine, moveLabel, uciToSan} from "./review-util.js";
import {statusLine, paintPly, buildGraphSvg, buildClockSvg, clockMoves, graphCps, retry, paintRetry} from "./review.js";

const Core = self.MephistoReviewCore;
const {scoreText} = Core;

// ---- export -----------------------------------------------------------------------------------
// The report as it looks on this page, cloned rather than re-rendered (a second renderer drifted
// within a day). Everything is inlined (stylesheets, piece images, no script) so it opens anywhere.

// The export's graph and clock canvas, scaled evenly to the file's column (EXPORT_RESET): the file's
// 954px graph column at a 1440px window draws it at 1.19x, the 11px labels at 13px.
const EXPORT_GRAPH = {w: 800, h: 220}, EXPORT_CLOCK = {w: 800, h: 56};

const EXPORT_CSS = ['/src/theme.css', '/src/options/options.css', '/src/options/pages/review/review.css',
                    '/lib/chessboard/chessboard.min.css'];

// options.css styles the whole options shell; undo its sidebar assumptions here, not in that sheet.
const EXPORT_RESET = `
  html, body { margin: 0; padding: 0; }
  body { padding: 28px 22px 40px; }
  header, main, footer { padding-left: 0 !important; }
  main > .container { width: 100% !important; max-width: 1180px; margin: 0 auto; }
  .set-sec:first-child { margin-top: 0; }
  /* The arrows' text stays: the only text in that SVG is rankTag's rank digit, and hiding it (a rule
     older than the digits) exported a blank green disc on every engine arrow. */
  .rv-nav { display: none; }
  /* The board carries its own pixel size from the page it was cloned from, so the 1:1 wrapper must
     shrink to it. Left at a 1:1 ratio on a full-width column it became a 900px-tall box with a
     350px board sitting at the top of it. */
  .rv-board-wrap { width: max-content; aspect-ratio: auto; }
  /* and its column takes that size: the page's cap follows the page's window height, not the file's */
  .rv-boardrow { --rv-board-cap: max-content; }
  .rv-board { width: auto; height: auto; }
  #rv_graph svg, .rv-mcell { cursor: default; }
  .rv-mcell:hover { background: none; }
  .rv-moves { max-height: none; }
  /* The graph and clock are redrawn on a fixed canvas (exportDocument) and sit in flow here, the column's
     width with the height from their viewBox, so they scale evenly. Filled to the page's box, they
     stretched: a 280x199 graph drawn 954x259 at 1440px turned its circles into 2.6:1 ellipses. */
  .rv-summary #rv_graph { flex: 0 0 auto; min-height: 0; }
  .rv-summary #rv_graph svg, .rv-clock svg { position: static; height: auto; }
  .rv-clock { flex: 0 0 auto; height: auto; }
  /* the page follows a toggle; a file follows whoever opens it (exportDocument adds theme.css's dark colours) */
  @media (prefers-color-scheme: dark) {
    /* --rv-t too: the light text shades from review.css would stay dark on the dark page */
    .rv-c-brilliant { --rv-c: #26c2b8; --rv-t: #26c2b8; } .rv-c-great { --rv-c: #7aa9cf; --rv-t: #7aa9cf; }
    .rv-c-miss { --rv-c: #e08585; --rv-t: #e08585; } .rv-c-best { --rv-c: #4bb265; --rv-t: #4bb265; }
    .rv-c-excellent { --rv-c: #63b478; --rv-t: #63b478; } .rv-c-good { --rv-c: #98a3aa; --rv-t: #98a3aa; }
    .rv-c-book { --rv-c: #b08d55; --rv-t: #b08d55; } .rv-c-forced { --rv-c: #8095c0; --rv-t: #8095c0; }
    .rv-c-inaccuracy { --rv-c: #d8a628; --rv-t: #d8a628; } .rv-c-mistake { --rv-c: #e08a3c; --rv-t: #e08a3c; }
    .rv-c-blunder { --rv-c: #d15050; --rv-t: #e06060; } .rv-c-ungraded { --rv-c: #6f767c; --rv-t: #8a9096; }
    .rv-c-tricky { --rv-c: #9a8af7; --rv-t: #9a8af7; }
    .rv-ev-notable { color: #d8a628; } .rv-ev-high { color: #e08a3c; }
    .rv-ev-strong { color: #e06060; }
    .rv-player .rv-p-title { color: #c9a227; }
  }
`;

async function inlineText(path) {
    try {
        const r = await fetch(chrome.runtime.getURL(path.replace(/^\//, '')));
        return r.ok ? await r.text() : '';
    } catch (e) {
        return '';
    }
}

async function inlineImage(url) {
    try {
        const r = await fetch(url);
        if (!r.ok) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(bin)}`;
    } catch (e) {
        return null;
    }
}

// The full move table, a click away on the page but not in a file. Eval is White's view of the position
// AFTER the move, as on the eval bar and in the PGN's [%eval]: positions[m.ply] showed a blunder beside
// the healthy eval it threw away. Lost and Time carry their units in the header: a saved file has no
// tooltip to say that 87 is centipawns and 12.3 seconds.
function exportMoveTable() {
    const whiteCp = (m) => report.positions[m.ply + 1]?.lines?.[0]?.cp;
    const rows = report.moves.map(m => `<tr>
        <td>${esc(moveLabel(m))}</td>
        <td class="rv-c-${shownClass(m)}"><b>${esc(shownLabel(shownClass(m)))}</b></td>
        <td class="n">${whiteCp(m) == null ? '' : esc(scoreText(whiteCp(m), null))}</td>
        <td class="n">${m.cpLoss == null ? '' : esc(lossNum(m))}</td>
        <td class="n">${m.rank ?? ''}</td>
        <td class="n">${m.seconds == null ? '' : m.seconds.toFixed(1)}</td>
        <td>${m.best ? esc(uciToSan(report.positions[m.ply].fen, m.best)) : ''}</td>
        <td>${m.maiaMove ? esc(uciToSan(report.positions[m.ply].fen, m.maiaMove))
              + (m.maiaRank ? ` (#${m.maiaRank})` : '') : ''}</td>
        <td lang="en">${esc(Core.phaseOf(m.ply, report.phases || {}))}</td>
    </tr>`).join('\n');
    return `<section class="set-sec"><h2 class="set-h" lang="en">Every move</h2>
      <table class="rv-table"><thead lang="en"><tr>
        <th>Move</th><th>Quality</th><th>Eval</th><th>Lost (cp)</th><th>Rank</th><th>Time (s)</th>
        <th>Engine</th><th>Human model</th><th>Phase</th>
      </tr></thead><tbody>${rows}</tbody></table></section>`;
}

async function exportHtml(btn) {
    if (!report) return;
    const label = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = tr('rv.building', 'Building…'); }
    try {
        // null: a classifier run swapped the report during the build's awaits; build again from the new one
        let html = null;
        while (report && !(html = await exportDocument()));
        if (html) saveBlob(new Blob([html], {type: 'text/html'}), fileStem() + '.html');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = label; }
    }
}

// The report as one HTML document, or null when `report` changed under its awaits (Analyse game sets it
// to null, a classifier run replaces it): the copy would be of a review no longer on the page, with the
// move table and title read from the other one.
async function exportDocument() {
    // The copy is taken in one synchronous step, before any await: paint the start position, clone, paint
    // the page back. Painted around the awaits, an arrow key moved another position into the file, the
    // board flickered, and showPly's endRetry threw away a Retry attempt.
    const rep = report, wasAt = cursor;
    paintPly(0);
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="row"><div class="col s12"><div class="big-section">`
        + $('rv-report').outerHTML + ($('rv-strength')?.outerHTML || '') + $('rv-indicators').outerHTML
        + `</div></div></div>`;
    // the page's graph and clock are drawn to its own pixel box; the file's column is another size
    const graph = wrap.querySelector('#rv_graph'), clock = wrap.querySelector('#rv_clock');
    if (graph) graph.innerHTML = buildGraphSvg(true, EXPORT_GRAPH);
    if (clock && clockMoves().length) clock.innerHTML = buildClockSvg(EXPORT_CLOCK);
    if (retry) paintRetry(); else paintPly(wasAt);
    // Hidden on screen means not part of this report: hidden blocks still hold the last review's markup.
    wrap.querySelectorAll('.hidden').forEach(el => el.remove());
    wrap.querySelectorAll('.rv-nav, .rv-share, .tooltipped .info-tooltip, #rv_graph_cursor, #rv_clock_cursor, #rv_move_detail, .rv-str-cmp-ctl')
        .forEach(el => el.remove());

    const [theme, ...sheets] = await Promise.all(EXPORT_CSS.map(inlineText));
    const css = [theme, `@media (prefers-color-scheme: dark) { :root ${/^html\.dark\b[^{]*(\{[^}]*\})/m.exec(theme)?.[1] ?? '{}'} }`, ...sheets].join('\n') + EXPORT_RESET;
    // the board's pieces are extension URLs, which mean nothing outside this browser
    const seen = new Map();
    for (const img of wrap.querySelectorAll('img[src]')) {
        if (!seen.has(img.src)) seen.set(img.src, await inlineImage(img.src));
        const data = seen.get(img.src);
        if (data) img.src = data; else img.remove();
    }
    if (report !== rep) return null;

    const title = `${playerName('w')} vs ${playerName('b')}`;
    // The cloned report is in the page's language (options.js sets it on <html>); the file's own few
    // lines are English and say so, so a screen reader and CJK font fallback treat each part right.
    return `<!doctype html>
<html lang="${esc(document.documentElement.lang || 'en')}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title lang="en">Game review - ${esc(title)}</title>
<style>${css}</style>
</head><body><main><div class="container">
${wrap.innerHTML}
${exportMoveTable()}
<section class="set-sec"><h2 class="set-h">PGN</h2>
  <pre class="rv-pgn-out">${esc(report.pgnText || '')}</pre></section>
<p class="rv-status" lang="en">Generated ${esc(Core.formatDate(localPgnDate(new Date())))}
 by the Mephisto Chess Extension. The analysis in this file was produced on the machine that wrote it;
 nothing was uploaded.</p>
</div></main></body></html>`;
}

// The LOCAL day as a PGN date: toISOString's UTC day misdated exports just after midnight.
function localPgnDate(d) {
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${two(d.getMonth() + 1)}.${two(d.getDate())}`;
}

// one stem for every file of a game, so the .html, .pgn and .png sort together.
// Letters of every script survive (\W is ASCII-only even with /u, so 'Иванов' vs 'Петров' was
// 'review-_-vs-_' for every such game); \p{M} keeps Devanagari vowel signs inside a name.
function fileStem() {
    const t = report.game.tags || {};
    const safe = (s) => s.replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_');
    return `review-${safe(t.White || 'white')}-vs-${safe(t.Black || 'black')}`;
}

function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function shareNote(text, bad) { statusLine('rv_share_status', text, bad); }

// The report as annotated PGN (Core.annotatedPgn). [%eval] is the position AFTER the move,
// white-positive, as in lichess's own export.
function reportPgn() {
    const g = report.game;
    return Core.annotatedPgn({
        tags: g.tags, result: g.result, startFen: g.startFen,
        moves: report.moves.map(m => ({
            san: m.san, klass: m.klass, commentary: m.commentary,
            cp: report.positions[m.ply + 1]?.lines?.[0]?.cp,
            clk: g.moves?.[m.ply]?.clk,
        })),
    });
}

async function copyPgn() {
    if (!report) return;
    try {
        await navigator.clipboard.writeText(reportPgn());
        shareNote(tr('rv.pgn_copied', 'Annotated PGN copied.'));
    } catch (e) { shareNote(tr('rv.copy_failed_e', 'Could not copy: {e}', {e: e.message || e}), true); }
}

function savePgn() {
    if (!report) return;
    saveBlob(new Blob([reportPgn()], {type: 'application/x-chess-pgn'}), fileStem() + '.pgn');
    shareNote('');
}

// Read per click, only for the study request; the anonymous import never touches it.
async function lichessToken() {
    try {
        const {lichess_token: raw} = await chrome.storage.local.get('lichess_token');
        return String(JSON.parse(raw ?? '""') || '').trim();
    } catch (e) { return ''; }
}

function openTab(url) {
    if (chrome.tabs?.create) chrome.tabs.create({url});
    else window.open(url, '_blank', 'noopener');
}

// PUBLISHES THE GAME: own button only, destination named in a confirm, exactly Core.lichessRequest.
async function sendToLichess(kind, btn) {
    if (!report) return;
    let opts = {};
    if (kind === 'study') {
        const studyId = Core.lichessStudyId($('rv_li_study')?.value);
        if (!studyId) return shareNote(MephistoI18n.errText('MPH-R11'), true);
        const token = await lichessToken();
        if (!token) return shareNote(MephistoI18n.errText('MPH-R12'), true);
        opts = {studyId, token, name: `${playerName('w')} - ${playerName('b')}`};
    }
    const req = Core.lichessRequest(kind, reportPgn(), opts);
    const ask = kind === 'study'
        ? tr('rv.li_ask_study', 'Add this game as a new chapter to your lichess study {id}?\n\nThis sends the annotated PGN and your Lichess API token to {url}. The chapter is as visible as the study is.',
             {id: opts.studyId, url: req.url})
        : tr('rv.li_ask_import', 'Publish this game on lichess?\n\nThis sends the game to {url} as an anonymous import, without your token. Imported games are public on lichess. Lichess keeps the MOVES only: the grades, evals and comments are dropped on import - use "Add to my study" to keep them.',
             {url: req.url});
    if (!confirm(ask)) return shareNote(tr('rv.nothing_sent', 'Nothing was sent.'));
    if (btn) btn.disabled = true;
    shareNote(tr('rv.li_sending', 'Sending to lichess\u2026'));
    try {
        const r = await fetch(req.url, {...req.init, signal: AbortSignal.timeout(60000)});
        const body = await r.json().catch(() => null);
        if (!r.ok) {
            const f = Core.lichessFailure(r.status, kind, body);
            console.warn('Mephisto lichess import:', r.status, body);
            return shareNote(MephistoI18n.errText(f.code, f.vars), true);
        }
        const url = Core.lichessResultUrl(kind, body, opts.studyId);
        if (!url) return shareNote(tr('rv.li_no_link', 'lichess accepted the game but sent back no link to it.'), true);
        shareNote(tr('rv.li_sent', 'Sent: {url}', {url}) + (kind === 'study' ? '' : tr('rv.li_moves_only', ' - moves only; lichess drops annotations on import'))
            + (body?.error ? tr('rv.li_noted', ' (lichess noted: {e})', {e: body.error}) : ''));
        openTab(url);
    } catch (e) {
        console.warn('Mephisto lichess import:', e);
        // sent and unanswered is not "could not reach": a second try could add the chapter twice
        shareNote(e.name === 'TimeoutError' ? tr('rv.li_no_answer', 'lichess did not answer within a minute. The game may still have arrived: look on lichess before you send it again.')
                                            : MephistoI18n.errText('MPH-R10'), true);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// 1200x630 is the link-preview cut (Open Graph); fonts survive ~40% scale (nothing under 24px but
// the footer). The page's own colour tokens, so there is no second palette to drift.
const CARD_W = 1200, CARD_H = 630;

function cardPalette() {
    const css = getComputedStyle(document.documentElement);
    const v = (name, dflt) => css.getPropertyValue(name).trim() || dflt;
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    const cls = {};
    for (const k of Core.CLASS_ORDER) {
        probe.className = `rv-c-${k}`;
        cls[k] = getComputedStyle(probe).getPropertyValue('--rv-c').trim() || CLASS_COLOUR[k] || '#7d8a91';
    }
    probe.remove();
    return {bg: v('--mp-bg', '#ffffff'), text: v('--mp-text', '#14171a'), dim: v('--mp-dim', '#4a5057'),
            mute: v('--mp-mute', '#8b9198'), hair: v('--mp-hair', '#eceef0'), line: v('--mp-line', '#dcdfe3'), cls};
}

function cardData() {
    const t = report.game.tags || {};
    return {
        white: playerLine('w'), black: playerLine('b'), result: report.game.result || t.Result || '*',
        opening: report.book?.name || '', date: Core.formatDate(t.Date), event: t.Event || '',
        acc: report.accuracy || {}, counts: report.counts || {w: {}, b: {}},
        order: Core.CLASS_ORDER, labels: CLASS_LABEL,
        evals: graphCps(),
    };
}

// Pure drawing, no DOM, so the suite runs it on a recording context.
function drawShareCard(ctx, d, pal) {
    const W = 1200, H = 630, P = 56;
    const FONT = '-apple-system, system-ui, "Segoe UI", Roboto, sans-serif';
    const font = (px, weight) => { ctx.font = `${weight || 400} ${px}px ${FONT}`; };
    // ellipsis until it fits
    const fit = (text, max) => {
        let s = String(text || '');
        if (ctx.measureText(s).width <= max) return s;
        while (s.length > 1 && ctx.measureText(s + '…').width > max) s = s.slice(0, -1);
        return s + '…';
    };
    const text = (s, x, y, color, align) => { ctx.fillStyle = color; ctx.textAlign = align || 'left'; ctx.fillText(s, x, y); };

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'alphabetic';

    font(26, 400);
    const top = [d.opening, d.date || d.event].filter(Boolean).join('  ·  ') || 'Game review';
    text(fit(top, W - 2 * P), P, 76, pal.mute);
    ctx.fillStyle = pal.hair;
    ctx.fillRect(P, 98, W - 2 * P, 2);

    const cols = [{c: 'w', x0: P, x1: 540, name: d.white}, {c: 'b', x0: 660, x1: W - P, name: d.black}];
    font(36, 700);
    text(d.result === '1/2-1/2' ? '½-½' : d.result, W / 2, 156, pal.text, 'center');
    for (const col of cols) {
        const w = col.x1 - col.x0;
        font(36, 600);
        text(fit(col.name, w), col.x0, 156, pal.text);
        const a = d.acc[col.c];
        font(84, 700);
        text(a == null ? 'n/a' : `${a.toFixed(1)}%`, col.x0, 252, pal.text);
        font(24, 400);
        text('accuracy', col.x0, 286, pal.mute);
        // the classes this side played, two columns of up to six
        const sub = (w - 24) / 2;
        d.order.filter(k => d.counts[col.c]?.[k]).slice(0, 12).forEach((k, i) => {
            const x = col.x0 + (i >= 6 ? sub + 24 : 0), y = 336 + (i % 6) * 34;
            ctx.fillStyle = pal.cls[k] || pal.mute;
            ctx.beginPath();
            ctx.arc(x + 9, y - 9, 9, 0, Math.PI * 2);
            ctx.fill();
            font(26, 400);
            text(fit(d.labels[k] || k, sub - 28 - 40), x + 28, y, pal.dim);   // 40px holds a two-digit count
            font(26, 700);
            text(String(d.counts[col.c][k]), x + sub, y, pal.cls[k] || pal.text, 'right');
        });
    }

    // the same squash and two-tone fill as the page's graph
    const gx = P, gy = 530, gw = W - 2 * P, gh = 60, mid = gy + gh / 2;
    ctx.fillStyle = pal.hair; ctx.fillRect(gx, gy, gw, gh / 2);
    ctx.fillStyle = pal.line; ctx.fillRect(gx, mid, gw, gh / 2);
    const pts = d.evals.length ? d.evals : [0];
    const px = (i) => gx + (pts.length === 1 ? 0 : (i / (pts.length - 1)) * gw);
    const py = (cp) => mid - (gh / 2) * 0.94 * Math.tanh(Math.max(-2500, Math.min(2500, cp)) / 400);
    ctx.beginPath();
    ctx.moveTo(gx, mid);
    pts.forEach((cp, i) => ctx.lineTo(px(i), py(cp)));
    ctx.lineTo(gx + gw, mid);
    ctx.closePath();
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = pal.text;
    ctx.fill();
    ctx.globalAlpha = 1;

    font(18, 400);
    text('Mephisto game review', W - P, 616, pal.mute, 'right');
}

function shareCanvas() {
    const cv = document.createElement('canvas');
    cv.width = CARD_W;
    cv.height = CARD_H;
    drawShareCard(cv.getContext('2d'), cardData(), cardPalette());
    return new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error('the canvas gave no image')), 'image/png'));
}

async function copyCard() {
    if (!report) return;
    try {
        // the promise itself keeps the click's user activation alive while the PNG encodes
        await navigator.clipboard.write([new ClipboardItem({'image/png': shareCanvas()})]);
        shareNote(tr('rv.image_copied', 'Image copied.'));
    } catch (e) { shareNote(tr('rv.image_copy_failed', 'Could not copy the image: {e}', {e: e.message || e}), true); }
}

async function saveCard() {
    if (!report) return;
    try {
        saveBlob(await shareCanvas(), fileStem() + '.png');
        shareNote('');
    } catch (e) { shareNote(tr('rv.image_draw_failed', 'Could not draw the image: {e}', {e: e.message || e}), true); }
}

export {saveBlob, exportHtml, copyPgn, savePgn, sendToLichess, copyCard, saveCard};
