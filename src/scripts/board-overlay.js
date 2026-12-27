// What is drawn on the site's board: hint arrows, the evals on your own arrows, move classes, the notice of an
// opponent's mistake, the eval bar with its graph and live stats, and the timer that keeps them on the board. A
// page script: it shares one scope with content-script.js, which passes the panel's messages to showLayer.

// Help mode: the engine's best move as an arrow on the site's board, to play yourself.

const HINT_OVERLAY_ID = 'mephisto-hint-overlay';
let lastHintKey = null;

// the label rows at each hinted square, in squares: the first row's centre (a 0.28-square pill, 0.36
// from the head, as before the rows), then one row's height
const HINT_LABEL_Y = 0.36, HINT_LABEL_STEP = 0.30;
let hintLabelRows = {};   // target square -> rows the hint marks fill below its centre

function clearHintArrow() {
    lastHintKey = null;
    hintLabelRows = {};
    overlayEl(HINT_OVERLAY_ID)?.remove();
}

// The page board's arrows use the panel's opacity, clamped so they never vanish.
function arrowAlpha() {
    // a percentage (1..100); < 1 is the old fraction (1 is the slider's 1%, not 1.0)
    const raw = Number(config?.arrow_opacity);
    const pct = !Number.isFinite(raw) || raw <= 0 ? 75 : (raw < 1 ? raw * 100 : raw);
    return Math.max(0.05, Math.min(1, pct / 100)).toFixed(3);
}

// An 8x8 square's [column, row] counted from the board's top-left corner, as white sees it unless
// `flipped`.
const squareIndex8 = (coords, flipped) => !flipped
    ? [coords.charCodeAt(0) - 'a'.charCodeAt(0), 8 - parseInt(coords[1])]
    : ['h'.charCodeAt(0) - coords.charCodeAt(0), parseInt(coords[1]) - 1];

// Where the board is and where each square sits on it: a 4PC board (four rotations), a board the screen
// reader found in a captured image (`region`), or the page's (`board`, from readBoard). null = no board.
let fourPCGeoLogKey = null;    // last '4PC board geometry' trace, so it is sent on change only
let fourPCHintLogKey = null;   // same for '4PC hint'
function boardGeometry(fourpc, region, board) {
    let bounds, square, squareCenter;
    if (fourpc) {
        const geo = fourPCGeometry();
        // traced on change only (this runs per coalesced frame)
        const geoFacts = {geo: !!geo, rect: geo && [Math.round(geo.rect.left), Math.round(geo.rect.top),
                                                    Math.round(geo.rect.width)]};
        const geoKey = JSON.stringify(geoFacts);
        if (geoKey !== fourPCGeoLogKey) { fourPCGeoLogKey = geoKey; bgLogAlways('4PC board geometry', geoFacts); }
        if (!geo) return null;
        bounds = geo.rect;
        square = geo.size;
        // fourPCSquareXY returns viewport coords; the overlay sits at the board's origin
        squareCenter = (sq) => {
            const pt = fourPCSquareXY(sq, geo);
            return pt ? [pt.x - bounds.left, pt.y - bounds.top] : [0, 0];
        };
    } else {
        if (!region && !board) return null;
        const dpr = window.devicePixelRatio || 1;
        bounds = region ? {left: region.x / dpr, top: region.y / dpr, width: region.w / dpr, height: region.h / dpr} : board.bounds;
        const flipped = region ? region.flipped : board.side !== 'white';
        square = bounds.width / 8;
        // a region uses both edges, so a slightly non-square box still lands the arrows inside it
        const sqH = region ? bounds.height / 8 : square;
        squareCenter = (coords) => {
            const [xIdx, yIdx] = squareIndex8(coords, flipped);
            return [(xIdx + 0.5) * square, (yIdx + 0.5) * sqH];
        };
    }
    return {bounds, square, squareCenter, scroll: board?.scroll ?? {x: window.scrollX, y: window.scrollY}};
}

// an SVG layer over the board rectangle, in page coordinates, under the panel. Overflow visible: the
// move-class badge pokes ~0.06 square past its square (4 px on a 75 px one) and the arrow labels and
// rank circles past the edge rank, so the UA's `svg:not(:root) {overflow: hidden}` cut them flat on
// the board's outer files and ranks. The layer takes no clicks, so drawing past the board costs nothing.
function boardSvg(id, {bounds, scroll}) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = id;
    svg.setAttribute('width', bounds.width);
    svg.setAttribute('height', bounds.height);
    svg.style.cssText = `position: absolute; left: ${bounds.left + scroll.x}px; ` +
        `top: ${bounds.top + scroll.y}px; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; overflow: visible;`;
    return svg;
}

// Text centred on a point of a board layer. `outline`: the width of a black edge, for text with no disc behind it.
function svgText(x, y, size, fill, text, outline = 0) {
    return `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" font-size="${size}"` +
        ` font-weight="${outline ? 800 : 700}" fill="${fill}" font-family="system-ui, sans-serif"` +
        `${outline ? ` stroke="#000" stroke-width="${outline}" paint-order="stroke"` : ''}>${text}</text>`;
}

// The arrows as drawn: each with its squares, the side its marks go on, and its label text, in drawing order.
function hintArrowItems(arrows, fourpc, isDrop, squareCenter) {
    // The stacking of the panel: the arrows it draws under the engine lines (PV walk, forced line,
    // tablebase pick; flagged `under`) first, in their own order, then the rest bottom-up, as the best
    // line comes first and must end on top. A plain reverse put the walk's numbered discs over line 1.
    const order = [...arrows.filter(a => a.under), ...arrows.filter(a => !a.under).reverse()];
    return order.map(arrow => {
        // side: the badge goes above the head and the label below, mirrored when the shaft climbs into
        // the head square (a label below sat on its own shaft); a drop has no shaft
        if (isDrop(arrow.move)) return {arrow, from: null, to: arrow.move.slice(2, 4), side: 1, text: String(arrow.label ?? '')};
        // a 4PC square is 2 OR 3 characters (`a1` .. `n14`), so the split cannot be a fixed offset
        const [from, to] = fourpc
            ? arrow.move.match(new RegExp(`^(${SQ4})(${SQ4})`)).slice(1, 3)
            : [arrow.move.substring(0, 2), arrow.move.substring(2, 4)];
        // The promotion piece leads the label, as SAN writes it (=N): the panel shows the piece, and a
        // bare arrow read e7e8n as a pawn push the user then queened.
        const promo = (arrow.move.match(/[qrbnk]$/i) || [])[0];
        return {arrow, from, to, side: squareCenter(to)[1] < squareCenter(from)[1] ? -1 : 1,
                text: [promo ? `=${promo.toUpperCase()}` : '', arrow.label || ''].filter(Boolean).join(' ')};
    });
}

// Arrows that end on one square share its marks: on each side of the head the rank discs sit side
// by side and the labels take one row each, best nearest the head (the reverse of the drawing
// order), past the other side's discs if any. At one fixed spot, Nxe5's and dxe5's numbers hid each
// other and their evals overprinted into one smear.
// Sets each item's disc and row; returns the per-spot counts, keyed square + side.
function stackHintMarks(items) {
    const discs = {}, rows = {};
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.arrow.rank) it.disc = (discs[it.to + it.side] = (discs[it.to + it.side] || 0) + 1) - 1;
    }
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i], k = it.to + it.side;
        if (it.text) it.row = (rows[k] = (rows[k] ?? (discs[it.to + -it.side] ? 1 : 0)) + 1) - 1;
    }
    return {discs, rows};
}

// One arrow's marks as SVG: the shaft and head (a ring and letter for a drop), its rank disc and its label pill.
function hintItemSvg({arrow, from, to, side, text, disc, row}, discs, {bounds, square, squareCenter}, markerId) {
    const r = square * 0.17;
    let svg = '';
    const color = arrow.color || '#15781b', ink = self.MephistoParts.chess.arrow_badge_ink(color);
    const stroke = Math.max(2, (arrow.width || 0.2) * square);
    const [x1, y1] = squareCenter(to);
    if (!from) {
        svg += `<circle cx="${x1}" cy="${y1}" r="${Math.max(1, square / 2 - stroke / 2)}" fill="none"` +
            ` stroke="${color}" stroke-width="${stroke}" opacity="${arrowAlpha()}"/>` +
            svgText(x1, y1, square * 0.36, color, arrow.move[0], square * 0.05);
    } else {
        const [x0, y0] = squareCenter(from);
        // pull the line back so the arrowhead tip lands on the target square's center
        const dist = Math.hypot(x1 - x0, y1 - y0) || 1;
        const xh = x1 - (x1 - x0) / dist * square * 0.4;
        const yh = y1 - (y1 - y0) / dist * square * 0.4;
        svg += `<line x1="${x0}" y1="${y0}" x2="${xh}" y2="${yh}" stroke="${color}" stroke-width="${stroke}"
            stroke-linecap="round" opacity="${arrowAlpha()}" marker-end="url(#${markerId(color)})"/>`;
    }
    // the rank and the line's eval at the head of the arrow; the label is a pill in the arrow colour
    // like the badge (arrow_badge_svg in popup.js draws the panel's the same way)
    if (arrow.rank) {
        const cx = x1 + (disc - (discs[to + side] - 1) / 2) * r * 2.1, by = y1 - side * square * 0.34;
        svg += `<circle cx="${cx}" cy="${by}" r="${r}" fill="${color}" opacity="0.92"/>` +
            svgText(cx, by, square * 0.24, ink, arrow.rank);
    }
    if (text) {
        // escaped, not stripped: a Maia '<1%' must keep its '<'
        const safe = text.replace(/[<>&]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'})[c]);
        const h = square * 0.28, w = square * (0.12 + 0.16 * text.length);
        // rows that would leave the board (a target on the edge the labels point at) fold back
        // inward past the first one: clamped, rows 1, 2.. all landed on row 0's spot
        const room = side > 0 ? bounds.height - h / 2 - y1 : y1 - h / 2;   // to the edge, in px
        const fits = Math.floor((room / square - HINT_LABEL_Y) / HINT_LABEL_STEP + 1e-9);
        const at = row <= fits ? row : 2 * Math.max(fits, 0) - row;
        const ly = Math.min(bounds.height - h / 2, Math.max(h / 2, y1 + side * square * (HINT_LABEL_Y + at * HINT_LABEL_STEP)));
        svg += `<rect x="${x1 - w / 2}" y="${ly - h / 2}" width="${w}" height="${h}" rx="${h / 2}"` +
            ` fill="${color}" opacity="0.92"/>` + svgText(x1, ly, square * 0.26, ink, safe);
    }
    return svg;
}

// arrows: [{move: 'e2e4' (or a drop, 'N@d5'), width: 0..0.25 squares, color, rank, label, under}, ...], best line
// first among those without `under`.
// `region`: the board the screen reader follows, {x, y, w, h, flipped} in captured-image (device) pixels.
function drawHintArrows(arrows, region, board = readBoard()) {
    // four-player moves (`m8l8`) need their own pattern and geometry; everything after is shared
    const fourpc = is4PC();
    const moveRe = fourpc ? new RegExp(`^${SQ4}${SQ4}[qrbnQRBN]?$`) : UCI_RE;
    // a crazyhouse drop (`N@d5`) has no from-square: it gets a ring and its piece letter, as the panel
    // draws it; filtered out with the moves, the best line of a drop showed nothing on the site's board
    const isDrop = m => !fourpc && DROP_RE.test(m);
    arrows = (arrows || []).filter(a => a && (moveRe.test(a.move ?? '') || isDrop(a.move ?? '')));
    // redrawn on every engine update: skip while nothing the drawing depends on has changed
    const key = JSON.stringify([arrows, region || board?.place, arrowAlpha()]);
    if (key === lastHintKey && overlayEl(HINT_OVERLAY_ID)) return;
    clearHintArrow();
    if (!arrows.length) return;

    const geo8 = boardGeometry(fourpc, region, board);
    // 4PC only, on change only: the arrows are what a "Help Mode draws nothing" report needs
    if (fourpc) {
        const hintFacts = {arrows: arrows.length, move: arrows[0]?.move, board: !!geo8};
        const hintKey = JSON.stringify(hintFacts);
        if (hintKey !== fourPCHintLogKey) { fourPCHintLogKey = hintKey; bgLogAlways('4PC hint', hintFacts); }
    }
    if (!geo8) return;
    const {squareCenter} = geo8;

    const markerId = color => `mephisto-hint-head-${color.replace(/[^\w]/g, '')}`;
    let defs = '';
    for (const color of new Set(arrows.map(a => a.color || '#15781b'))) {
        defs += `<marker id="${markerId(color)}" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5" orient="auto">
            <path d="M0,0 L2.4,1.5 L0,3 Z" fill="${color}"/></marker>`;
    }

    const items = hintArrowItems(arrows, fourpc, isDrop, squareCenter);
    const {discs, rows} = stackHintMarks(items);
    const lines = items.map(item => hintItemSvg(item, discs, geo8, markerId)).join('');

    const svg = boardSvg(HINT_OVERLAY_ID, geo8);
    svg.innerHTML = `<defs>${defs}</defs>${lines}`;
    getOverlayRoot().appendChild(svg);
    lastHintKey = key;
    // Evals on Your Arrows puts its label under what sits below each head (label rows, or the discs of
    // a shaft that climbs in), now, not on the next tick (the screen reader's region is not the
    // page board those arrows are read from)
    const below = {};
    for (const {to} of items) below[to] = rows[to + 1] ?? (discs[to + -1] ? 1 : 0);
    hintLabelRows = region ? {} : below;
    drawUserArrows(userArrowItems, board);
}

// Evals on Your Arrows: the arrows the USER draws on the site's board, rated by the panel (USER
// ARROWS in popup.js) and labelled at each head, with the opponent's replies when asked. Markup:
//   lichess:   svg.cg-shapes > g > g[cgHash="696,696,1,e2,e4,green"]; user brushes are the four
//              in USER_ARROW_BRUSHES, the site's own shapes use pale ones.
//   chess.com: wc-chess-board svg.arrows > polygon.arrow[data-arrow="e2e4"].
// Read on the follow timer and sent only on a change: the site rebuilds the arrow layer on every redraw.
const USER_ARROW_OVERLAY_ID = 'mephisto-userarrow-overlay';
const USER_ARROW_BRUSHES = new Set(['green', 'red', 'blue', 'yellow']);
let userArrowsWatched = false, userArrowKey = null, userArrowItems = [], userArrowDrawKey = null;

function parseCgHash(hash) {
    const t = String(hash || '').split(',');
    for (let i = 0; i + 2 < t.length; i++) {
        if (/^[a-h][1-8]$/.test(t[i]) && /^[a-h][1-8]$/.test(t[i + 1]) && USER_ARROW_BRUSHES.has(t[i + 2])) return t[i] + t[i + 1];
    }
    return null;   // a circle (one square), or one of the site's own pale shapes
}

function readUserArrows() {
    let moves = [];
    if (site === 'lichess') {
        moves = [...document.querySelectorAll('cg-container svg.cg-shapes g[cgHash]')]
            .map(g => parseCgHash(g.getAttribute('cgHash')));
    } else if (site === 'chesscom') {
        moves = [...document.querySelectorAll('wc-chess-board svg.arrows polygon.arrow[data-arrow], ' +
                                              'chess-board svg.arrows polygon.arrow[data-arrow]')]
            .map(p => p.getAttribute('data-arrow'));
    }
    return [...new Set(moves.filter(m => /^[a-h][1-8][a-h][1-8]$/.test(m || '')))];
}

function sendUserArrows() {
    const moves = readUserArrows(), key = moves.join(' ');
    if (key === userArrowKey) return;
    userArrowKey = key;
    sendToPanel({userArrows: moves});
}
function syncUserArrowWatch() {
    userArrowsWatched = !!config?.user_arrow_evals && (site === 'lichess' || site === 'chesscom');
    userArrowKey = null;   // a (re)opened panel has not been told yet
    if (!userArrowsWatched) return clearLayer('userArrows');
    sendUserArrows();
    followLayers();
}

function drawUserArrows(items, board = items.length ? readBoard() : null) {
    userArrowItems = items;
    const key = items.length && board ? JSON.stringify([items, board.place, hintLabelRows]) : '';
    if (key === userArrowDrawKey && (key === '' || overlayEl(USER_ARROW_OVERLAY_ID))) return;
    userArrowDrawKey = key;
    overlayEl(USER_ARROW_OVERLAY_ID)?.remove();
    const geo = key && boardGeometry(false, null, board);
    if (!geo) return;
    const {square, squareCenter} = geo;
    const esc = (t) => String(t).replace(/[<>&"]/g, '');
    let body = '';
    for (const it of userArrowItems) {
        // the opponent's replies first, so the labels sit on top of them
        (it.replies || []).forEach((r, i) => {
            if (!/^[a-h][1-8][a-h][1-8]/.test(r)) return;
            const [x0, y0] = squareCenter(r.slice(0, 2)), [x1, y1] = squareCenter(r.slice(2, 4));
            const d = Math.hypot(x1 - x0, y1 - y0) || 1;
            const xh = x1 - (x1 - x0) / d * square * 0.3, yh = y1 - (y1 - y0) / d * square * 0.3;
            body += `<line x1="${x0}" y1="${y0}" x2="${xh}" y2="${yh}" stroke="#9aa0a6" stroke-width="${square * 0.07}"` +
                ` stroke-linecap="round" stroke-dasharray="${square * 0.12} ${square * 0.1}" opacity="0.9"` +
                ` marker-end="url(#mephisto-ua-head)"/>` +
                `<circle cx="${x1}" cy="${y1 - square * 0.3}" r="${square * 0.14}" fill="#5f6368" opacity="0.95"/>` +
                svgText(x1, y1 - square * 0.3, square * 0.2, '#fff', i + 1);
        });
    }
    for (const it of userArrowItems) {
        if (!it.label || !/^[a-h][1-8][a-h][1-8]/.test(it.move)) continue;
        const to = it.move.slice(2, 4), [x1, y1] = squareCenter(to);
        // the next row under a Help Mode label on the same square: drawing the hinted move put the two
        // labels 0.06 square apart, and neither could be read
        const below = HINT_LABEL_Y + (hintLabelRows[to] || 0) * HINT_LABEL_STEP;
        body += svgText(x1, y1 + square * below, square * 0.3, '#fff', esc(it.label), square * 0.06);
    }
    const svg = boardSvg(USER_ARROW_OVERLAY_ID, geo);
    svg.innerHTML = `<defs><marker id="mephisto-ua-head" markerWidth="3" markerHeight="3" refX="0.1" refY="1.5"` +
        ` orient="auto"><path d="M0,0 L2.4,1.5 L0,3 Z" fill="#9aa0a6"/></marker></defs>${body}`;
    getOverlayRoot().appendChild(svg);
}

// Move Classification's badge on the SITE's board (its own toggle), on the square the move landed on.
// Its own overlay: the hint layer is replaced on every engine frame.
const MOVECLASS_OVERLAY_ID = 'mephisto-moveclass-overlay';
let lastMoveClassKey = null;

function clearMoveClass() {
    lastMoveClassKey = null;
    overlayEl(MOVECLASS_OVERLAY_ID)?.remove();
}

function drawMoveClass(msg, board = readBoard()) {
    const sq = String(msg?.square || '');
    const fourpc = is4PC();
    const ok = fourpc ? new RegExp(`^${SQ4}$`).test(sq) : /^[a-h][1-8]$/.test(sq);
    if (!ok || !msg.glyph) return clearMoveClass();
    const key = `${sq}|${msg.glyph}|${msg.color}|${board?.place}`;
    if (key === lastMoveClassKey && overlayEl(MOVECLASS_OVERLAY_ID)) return;
    clearMoveClass();
    const geo = boardGeometry(fourpc, null, board);
    if (!geo) return;
    const {square, squareCenter} = geo;
    const [cx, cy] = squareCenter(sq);
    const r = square * 0.22;
    // top-right of the square, like the review's own board badge, so the piece stays visible
    const x = cx + square * 0.32, y = cy - square * 0.32;
    const svg = boardSvg(MOVECLASS_OVERLAY_ID, geo);
    const glyph = String(msg.glyph).replace(/[<>&]/g, '');
    const color = /^#[0-9a-f]{3,8}$/i.test(String(msg.color || '')) ? msg.color : '#8b8987';
    svg.innerHTML =
        `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" stroke="#1b1b1b" stroke-width="${r * 0.15}"/>` +
        svgText(x, y, r * 1.15, '#111', glyph);
    getOverlayRoot().appendChild(svg);
    lastMoveClassKey = key;
}

// Opponent-mistake toast over the top of the board, in the closed shadow root.
const OPP_ALERT_ID = 'mephisto-opp-alert';
// a label with no style here never fires; the title is one string per class, so a language can put
// "opponent" and the class word in its own order (it was English over a translated panel).
// fg: white on the amber was 2.8:1, under even the 3:1 large-text floor; near-black there is 6.1:1
// (5.5:1 for the 0.92-opacity move line). White on the other three is 5.2-5.4:1.
const OPP_ALERT_STYLE = {
    inaccuracy: {key: 'panel.opp_alert.inaccuracy', text: 'Opponent Inaccuracy', bg: '#1e6fb8'},
    mistake:    {key: 'panel.opp_alert.mistake',    text: 'Opponent Mistake',    bg: '#c8901a', fg: '#1b1b1b'},
    miss:       {key: 'panel.opp_alert.miss',       text: 'Opponent Miss',       bg: '#b5482f'},
    blunder:    {key: 'panel.opp_alert.blunder',    text: 'Opponent Blunder',    bg: '#c0392b'},
};
let oppAlertTimer = null;

function showOppAlert(label, drop, san, uci) {
    const style = OPP_ALERT_STYLE[label];
    // clickableBoardBounds, not getBoard: ChessBase has no board element
    if (!style) return;
    const bounds = clickableBoardBounds();
    if (!bounds) return;
    overlayEl(OPP_ALERT_ID)?.remove();
    const el = document.createElement('div');
    el.id = OPP_ALERT_ID;
    const title = `⚠ ${uiText(style.key, style.text)}${Number.isFinite(drop) ? ` (−${drop}%)` : ''}`;
    // "Nf6 · g8f6" on a second, smaller line
    const moveBits = [san, uci].filter(Boolean);
    const moveLine = moveBits.length ? `<div style="font-size:15px;font-weight:500;opacity:0.92;margin-top:2px">${moveBits.join(' · ')}</div>` : '';
    el.innerHTML = `<div>${title}</div>${moveLine}`;
    el.style.cssText =
        `position: fixed; left: ${bounds.left + bounds.width / 2}px; top: ${bounds.top + 10}px; ` +
        `transform: translateX(-50%); z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; text-align: center; ` +
        `background: ${style.bg}; color: ${style.fg || '#fff'}; font: 700 19px Roboto, sans-serif; ` +
        `padding: 9px 18px; border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,0.5); ` +
        `opacity: 0; transition: opacity 0.2s;`;
    getOverlayRoot().appendChild(el);
    requestAnimationFrame(() => { el.style.opacity = '1'; });
    clearTimeout(oppAlertTimer);
    oppAlertTimer = setTimeout(() => { // stay ~3.5s, then fade
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 300);
    }, 3500);
}

// Eval bar left of the site board, like the popup's own; the popup pushes the numbers.

const EVALBAR_OVERLAY_ID = 'mephisto-evalbar-overlay';
const EVALHIST_OVERLAY_ID = 'mephisto-evalhist-overlay';

// The overlays redraw on the page's own thread, each forcing a layout. Measured (Stockfish, 1 thread,
// MultiPV 3, 2s): 51 info lines, ~25 redraws a second. So draws are coalesced to one per animation
// frame, newest payload wins (each is an absolute redraw); a hidden tab falls back to a slow timer.
// Clears are immediate and drop the draw queued behind them.
// The bar stands first: it measures its strip and the site's rows under the board, and a read after another
// layer has written makes the page lay out again.
const LAYERS = {
    evalBar: {draw: drawEvalBar, clear: clearEvalBar},
    hint: {draw: (m, board) => drawHintArrows(m.arrows, m.region, board),
           clear: () => { clearHintArrow(); drawUserArrows(userArrowItems); }},   // whose labels stood below the hint's
    moveClass: {draw: drawMoveClass, clear: clearMoveClass},
    userArrows: {draw: (m, board) => drawUserArrows(m.items, board), clear: () => drawUserArrows([])},
};
const layersQueued = {}, layersShown = {};   // kind -> its newest payload
let layersFrame = null;
let overlayMsgs = 0, overlayDraws = 0;   // the ratio IS the measurement; both go in the diagnostics
function showLayer(kind, payload) {
    overlayMsgs++;
    layersQueued[kind] = payload;
    if (layersFrame !== null) return;
    layersFrame = (document.visibilityState === 'hidden') ? setTimeout(drawQueuedLayers, 250)
                                                          : requestAnimationFrame(drawQueuedLayers);
}
function drawQueuedLayers() {
    layersFrame = null;
    const board = readBoard();   // once, before the first draw
    for (const kind in LAYERS) {
        if (!layersQueued[kind]) continue;
        overlayDraws++;
        layersShown[kind] = layersQueued[kind];
        delete layersQueued[kind];
        LAYERS[kind].draw(layersShown[kind], board);
    }
    hideUnderSitePopovers();   // a fresh draw under an open picker must not flash over it
    followLayers();
}
function clearLayers() {
    userArrowsWatched = false;   // first, or clearing them would go on reading your arrows
    for (const kind in LAYERS) clearLayer(kind);
}
function clearLayer(kind) {
    delete layersQueued[kind];
    delete layersShown[kind];
    LAYERS[kind].clear();
    hideUnderSitePopovers();
    followLayers();
}

// The page's board: its rectangle in the window, how far the page is scrolled (reading that lays the page out too),
// the side at the bottom, and `place`, one string for its place
// in the document and the way it is turned, which is what every layer on it depends on. null = no board.
// clickableBoardBounds, not getBoard: ChessBase has no board element. A 4PC board turns four ways, which its
// first coordinate label tells (getOrientation answers 'white' there).
function readBoard() {
    try {
        const bounds = clickableBoardBounds();
        if (!bounds?.width) return null;
        const side = getOrientation(), label = is4PC() ? document.querySelector('svg[class*="Coordinates"] text') : null;
        const scroll = {x: window.scrollX, y: window.scrollY};
        const place = [bounds.left + scroll.x, bounds.top + scroll.y, bounds.width, bounds.height].map(Math.round).join()
            + (label ? [label.textContent, label.getAttribute('x'), label.getAttribute('y')].join() : side);
        return {bounds, scroll, side, place};
    } catch (e) { return null; }
}
// The scroll position counts for the follow timer: the graph and the strip avoid the site's own rows under the
// board, and only those in the window can be seen (underBoardTop).
const followPlace = (board) => board && `${board.place} ${board.scroll.x},${board.scroll.y}`;
// The layers follow the board: placed in document coordinates on an engine message, they stayed
// put after a resize, a collapsed sidebar or a flip. A timer, not a ResizeObserver (a board that only
// moved has not resized); runs only while something is drawn, or while the user's arrows are read.
let followTimer = null, followedPlace = null;
function followLayers() {
    if (!userArrowsWatched && !Object.keys(layersShown).length) {
        clearInterval(followTimer);
        followTimer = null;
    } else if (!followTimer) {
        followedPlace = followPlace(readBoard());
        followTimer = setInterval(followTick, 400);
    }
}
function followTick() {
    if (userArrowsWatched) sendUserArrows();
    const board = readBoard(), place = followPlace(board);
    if (place && place !== followedPlace) {
        followedPlace = place;
        for (const kind in LAYERS) if (layersShown[kind]) LAYERS[kind].draw(layersShown[kind], board);
    }
    hideUnderSitePopovers();
}

// The board layers sit in the page's root stacking context at BOARD_OVERLAY_Z (they must beat every
// site's board), so they painted over what a site opens on top of the board: the promotion pickers,
// chess.com's game-over modal, lichess's nav dropdowns over ranks 8-7. No z-index sits between a
// board and its own picker, so a layer that overlaps an open one is hidden until it closes. Checked
// once after each frame's draws, after a clear and by the follow timer.
const SITE_POPOVER_SEL = [
    '#promotion-choice',                          // lichess promotion picker
    '.promotion-window', '.promotion-piece',      // chess.com promotion picker
    '.piece-promotion-modal',
    '[class*="game-over-modal"]',                 // chess.com game end (chesscomGameOver reads it too)
    '#topnav section:hover > div', '#topnav section:focus-within > div',   // lichess nav dropdowns
].join(', ');
// What sits over the middle of the board, when it is not the board itself or our own overlay: a site
// dialog there (chess.com's "Sign up to keep solving puzzles!" after a guest's few puzzles, measured)
// takes every click, so moves stop landing with no error. null = the board is on top.
function boardCover() {
    const board = getBoard();
    const r = board?.getBoundingClientRect?.();
    if (!r || !(r.width > 0 && r.height > 0)) return null;
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    // chess.com variants: getBoard() is the squares layer; pieces and coordinates are its siblings
    const whole = board.closest?.('.TheBoard-layers') || board;
    if (!top || whole.contains(top) || top === overlayHost) return null;
    // the dialog itself, not a part of it ("modal-trial-title" also matches *modal*)
    const box = top.closest?.('dialog, [role="dialog"]') || top.closest?.('[class*="modal"]') || top;
    // getAttribute: an SVG element's className is an object
    const cls = String(box.getAttribute?.('class') || '').trim().split(/\s+/)[0];
    const text = String(box.innerText ?? box.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return `${String(box.tagName).toLowerCase()}${cls ? '.' + cls : ''} "${text}"`;
}

function hideUnderSitePopovers() {
    const layers = [...overlayRoot?.children ?? []].filter(el => el.style.zIndex === String(BOARD_OVERLAY_Z));   // the panel and veil stay
    if (!layers.length) return;
    const pops = [];
    for (const e of document.querySelectorAll(SITE_POPOVER_SEL)) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) pops.push(r);
    }
    const covered = (r) => pops.some(p => r.left < p.right && p.left < r.right && r.top < p.bottom && p.top < r.bottom);
    // measured only when something is open: reading a layer just written makes the page lay out again
    for (const el of layers) el.style.visibility = pops.length && covered(el.getBoundingClientRect()) ? 'hidden' : '';
}

// An eval bar, graph or stats box in page coordinates under the panel, made (and `init`ed) on first use.
function overlayBox(id, css, init) {
    let box = overlayEl(id);
    if (box) return box;
    box = document.createElement('div');
    box.id = id;
    box.style.cssText = `position: absolute; z-index: ${BOARD_OVERLAY_Z}; pointer-events: none; ${css}`;
    init?.(box);
    getOverlayRoot().appendChild(box);
    return box;
}

// An engine frame often repeats the text before it, and equal innerHTML still builds every node again. The
// text is kept on the box: innerHTML reads back in the browser's own spelling.
function setHtml(box, html) {
    if (box.written !== html) box.innerHTML = box.written = html;
}

function clearEvalBar() {
    overlayEl(LIVESTATS_OVERLAY_ID)?.remove();
    overlayEl(EVALHIST_OVERLAY_ID)?.remove();
    overlayEl(EVALBAR_OVERLAY_ID)?.remove();
}

// frac = white's share (0..1); text = score magnitude ("1.1" / "M3"); winningWhite places the number.
function drawEvalBar({frac, text, winningWhite, history, phases, stats, bar: wantBar = true}, board = readBoard()) {
    if (!board || typeof frac !== 'number') { clearEvalBar(); return; }
    const {bounds, scroll} = board, flipped = board.side === 'black';
    const BAR_W = 28, GAP = 8;

    // the graph and stats strip come from this same message and are wanted with the bar off too
    const graphH = (Array.isArray(history) && history.length >= 2) ? EVALHIST_H + 4 : 0;
    const stripH = stats?.plies ? (overlayEl(LIVESTATS_OVERLAY_ID)?.offsetHeight || 24) : 0;
    const under = (graphH || stripH) ? underBoardTop(bounds, graphH + stripH) : undefined;
    if (!wantBar) {
        overlayEl(EVALBAR_OVERLAY_ID)?.remove();
        drawEvalHistory(history, board, phases, under);
        drawLiveStats(stats, board, under);
        return;
    }
    const bar = overlayBox(EVALBAR_OVERLAY_ID,
        'background: #403d39; border-radius: 3px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.4);', (box) => {
            const fill = document.createElement('div');
            fill.className = 'mephisto-evalbar-white';
            // full height and scaled to the share: a height that moves costs the site a layout per screen frame
            fill.style.cssText = 'position: absolute; inset: 0; background: #f0f0f0; transition: transform 0.2s;';
            const label = document.createElement('div');
            label.className = 'mephisto-evalbar-num';
            label.style.cssText = 'position: absolute; left: 0; width: 100%; text-align: center; ' +
                'font: 700 12px/1.4 Roboto, Arial, sans-serif;';
            box.append(fill, label);
        });
    const white = bar.querySelector('.mephisto-evalbar-white');
    const num = bar.querySelector('.mephisto-evalbar-num');

    // left of the board, or right of it when that would start off the page: lichess's two-column layout
    // puts the board 11-14 px from the left edge (1024x768, 960x1000), and the bar sat at x -25, unseen.
    // On the right the gap is 2 px, not 8: lichess's side column starts 15 px past the board and its clock
    // digits 30 px (measured at 960-1024 px), so the bar ends just short of them. Over the board it would
    // hide pieces, so x 0 is only the last resort for a board with no room on either side.
    let barX = bounds.left + scroll.x - GAP - BAR_W;
    if (barX < 0) {
        const right = bounds.left + bounds.width + 2;
        barX = (right + BAR_W <= document.documentElement.clientWidth) ? right + scroll.x : 0;
    }
    bar.style.left = `${barX}px`;
    bar.style.top = `${bounds.top + scroll.y}px`;
    bar.style.width = `${BAR_W}px`;
    bar.style.height = `${bounds.height}px`;

    // white's share hangs from the bottom (or the top when the board is flipped for black)
    white.style.transform = `scaleY(${Math.max(0, Math.min(1, frac))})`;
    white.style.transformOrigin = flipped ? 'top' : 'bottom';

    // the number sits at the winning side's end, coloured to contrast that end (dark on white, light on black)
    const numAtBottom = winningWhite ? !flipped : flipped;
    num.textContent = text ?? '';
    num.style.top = numAtBottom ? 'auto' : '2px';
    num.style.bottom = numAtBottom ? '2px' : 'auto';
    num.style.color = winningWhite ? '#403d39' : '#f0f0f0';

    drawEvalHistory(history, board, phases, under);
    drawLiveStats(stats, board, under);
}

// The graph and strip go under the board, where sites keep their own UI: lichess's one-column layout
// has the bottom clock and the resign/draw row there, chess.com the bottom player bar with your clock.
// Painted at BOARD_OVERLAY_Z they hid it (lichess at 500x900: the graph sat on the clock). So the band
// they need is hit-tested and moved below any site element in it shorter than the board: layout
// containers are taller, real UI is not. Our layers are pointer-events: none and the panel's host is
// skipped, so only the site answers. Only the viewport can be tested; a band below it counts as free.
// Returns a viewport y. Cached for a second per board place: ~90 hit tests, ~25 draws a second.
let underBoardCache = null;
function underBoardTop(bounds, height) {
    const vw = window.innerWidth, vh = window.innerHeight;
    const key = [bounds.left, bounds.top, bounds.width, bounds.height, height, vw, vh].map(Math.round).join();
    const now = Date.now();
    if (underBoardCache && underBoardCache.key === key && now - underBoardCache.at < 1000) return underBoardCache.top;
    let top = bounds.top + bounds.height + 8;
    const x0 = Math.max(0, bounds.left + 4), x1 = Math.min(vw - 1, bounds.left + bounds.width - 4);
    // a few passes: moving below one row can land on the next (lichess: clock, then the meta box)
    for (let pass = 0; pass < 6 && x1 > x0; pass++) {
        let clear = -Infinity;
        for (let y = top; y < top + height + 10; y += 10) {
            const yy = Math.min(y, top + height - 1);
            if (yy < 0 || yy >= vh) continue;
            for (let i = 0; i <= 6; i++) {
                const el = document.elementFromPoint(x0 + (x1 - x0) * i / 6, yy);
                if (!el || el === document.documentElement || el === document.body || el === overlayHost) continue;
                const r = el.getBoundingClientRect();
                if (r.height >= bounds.height || r.bottom <= yy) continue;
                clear = Math.max(clear, r.bottom + 8);
            }
        }
        if (clear === -Infinity) break;
        top = clear;
    }
    underBoardCache = {key, at: now, top};
    return top;
}

// Live Stats: one strip under the eval graph, board width, so it follows the board. `top` is the
// viewport y of the band under the board (underBoardTop); without it, 8 px under the board.
function drawLiveStats(stats, {bounds, scroll}, top) {
    // gated on the stats, not the graph's history: Live Stats has its own toggle
    if (!stats || !stats.plies) { overlayEl(LIVESTATS_OVERLAY_ID)?.remove(); return; }
    const box = overlayBox(LIVESTATS_OVERLAY_ID,
        'background: #262421; border-radius: 3px; box-shadow: 0 1px 3px rgba(0,0,0,0.4); ' +
        'font: 11px system-ui, sans-serif; color: #d8d8d8; padding: 4px 6px; ' +
        'display: flex; justify-content: space-between; gap: 8px;');
    box.style.left = `${bounds.left + scroll.x}px`;
    // under the graph when the graph is there, else at the top of the band
    const graph = overlayEl(EVALHIST_OVERLAY_ID);
    const band = top ?? (bounds.top + bounds.height + 8);
    box.style.top = `${band + scroll.y + (graph ? EVALHIST_H + 4 : 0)}px`;
    box.style.width = `${Math.max(1, Math.round(bounds.width))}px`;
    box.style.boxSizing = 'border-box';
    // named, worst first, in the class's own colour ("clean" when nothing happened); names and
    // colours come from the shared classifier, so strip, badge and report agree. The panel sends its
    // list and colours with the counts: a toolbar popup's classifier never reaches this world.
    const C = self.MephistoClassify || {};
    const NOTABLE = stats.notable || C.CLASS_NOTABLE || ['blunder', 'mistake', 'inaccuracy'];
    const COLOR = stats.colors || C.CLASS_COLOR || {};
    // tricky is an adjective: "2 tricky", never "2 trickys"
    // brilliant and great are adjectives: "2 brilliants" read as a typo; the fallback says "move"
    const ONE = {brilliant: 'brilliant move', great: 'great move'};
    const PLURAL = {miss: 'misses', inaccuracy: 'inaccuracies', tricky: 'tricky', brilliant: 'brilliant moves', great: 'great moves'};
    // the panel's language: a whole "{n} blunders" string per class and number form, so a language
    // can inflect or reorder it; the English plural rule stays the fallback for a class with no key
    // on this #262421 strip the shared blunder and great colours were 4.3:1 (3.5:1 under the old .85
    // detail opacity), under the 4.5:1 that 11px text needs; these lighter shades of the same hues are
    // 4.9:1 and 5.3:1; tricky's #7a66f4 was 3.71:1, its 20%-lighter #9585f6 is 5.1:1. The panel and
    // report keep the shared ones, on their own backgrounds.
    const STRIP_COLOR = {blunder: '#fb5a48', great: '#6f9cc2', tricky: '#9585f6'};
    const counted = (k, n) => {
        const word = (C.CLASS_LABEL || {})[k] || k;
        return n > 1 ? uiText(`panel.live.${k}_many`, `{n} ${PLURAL[k] || word + 's'}`, {n})
            : uiText(`panel.live.${k}_one`, `{n} ${ONE[k] || word}`, {n});
    };
    const clean = uiText('panel.live.clean', 'clean');
    const side = (name, s) => {
        // no move of this side graded yet (Black after White's first move): a dash, not a verdict;
        // " - · clean" read as a clean game with no accuracy
        if (!s.moves) return `<span><b style="color:#fff">${name}</b> \u2013</span>`;
        const acc = (s.accuracy == null) ? '\u2013' : `${s.accuracy}%`;
        const c = s.counts || {};
        const nameAll = (n) => NOTABLE.filter(k => n[k]).slice(0, 3).map(k =>
            `<span style="color:${STRIP_COLOR[k] || COLOR[k] || '#d8d8d8'}">${counted(k, n[k])}</span>`);
        const named = nameAll(c);
        // nothing graded yet: name the coarse counters the same way
        const coarse = nameAll(s);
        const fallback = coarse.length ? coarse.join(' \u00b7 ') : clean;
        const detail = named.length ? named.join(' \u00b7 ')
            : (Object.keys(c).length ? clean : fallback);
        return `<span><b style="color:#fff">${name}</b> ${acc}` +
               `<span> \u00b7 ${detail}</span></span>`;
    };
    setHtml(box, side(uiText('panel.live.white', 'White'), stats.white) +
                 side(uiText('panel.live.black', 'Black'), stats.black));
}

// The eval graph under the board, shaped like lichess's: the area between the curve and the midline
// is ONE path filled with a gradient whose hard stop sits at the midline, so crossings need no maths.
const EVALHIST_H = 96;   // tall enough that a swing is a shape, not a wobble

const LIVESTATS_OVERLAY_ID = 'mephisto-live-stats';

function drawEvalHistory(history, {bounds, scroll}, phases, top) {
    if (!Array.isArray(history) || history.length < 2) {
        overlayEl(EVALHIST_OVERLAY_ID)?.remove();
        return;
    }
    const box = overlayBox(EVALHIST_OVERLAY_ID,
        'background: #262421; border-radius: 3px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.4);');
    const W = Math.max(1, Math.round(bounds.width));
    box.style.left = `${bounds.left + scroll.x}px`;
    // at the top of the band under the board (underBoardTop), clear of the site's own UI there
    box.style.top = `${(top ?? (bounds.top + bounds.height + 8)) + scroll.y}px`;
    box.style.width = `${W}px`;
    box.style.height = `${EVALHIST_H}px`;

    const H = EVALHIST_H, mid = H / 2, n = history.length;
    const xAt = (i) => i / (n - 1) * W;
    // white up, black down, NOT mirrored for a flipped board: every eval graph puts white on top
    const pts = history.map((f, i) => {
        // not `Number(f) || 0.5`: frac 0 (black winning) is falsy
        const v = Number(f);
        const y = (1 - Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5))) * H;
        return [xAt(i), y];
    });
    const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const area = `${line}L${W},${mid}L0,${mid}Z`;

    // phase dividers (lichess's Divider, ported in the panel), only for phases that occurred
    const marks = [];
    // #a8a39d is 6.2:1 on the #262421 graph; the old #8a8580 was 4.3:1, under 4.5:1 for 10px text.
    // The dark halo keeps a label readable where it crosses the light white-ahead fill.
    // Rotated 90 degrees, the glyphs stand ~8 px to the right of x + 3, so a divider in the last 12 px
    // (a phase that began a ply or two ago) puts its label on the left of its line, inside the box.
    const label = (x, text) => {
        const lx = (x + 12 <= W ? x + 3 : x - 11).toFixed(1);
        return `<text x="${lx}" y="4" fill="#a8a39d" font-size="10" ` +
            `stroke="#262421" stroke-width="2.5" stroke-linejoin="round" paint-order="stroke" ` +
            `font-family="Roboto, Arial, sans-serif" transform="rotate(90 ${lx},4)">` +
            `${text}</text>`;
    };
    const midText = uiText('panel.evalhist.middlegame', 'Middlegame');
    const endText = uiText('panel.evalhist.endgame', 'Endgame');
    // x 0 names the phase the game STARTED in: game_phases gives ply 0 to a puzzle or from-position
    // start already past the opening, and a ply-0 divider is skipped below, so it read "Opening"
    marks.push(label(0, phases?.end === 0 ? endText : phases?.mid === 0 ? midText
        : uiText('panel.evalhist.opening', 'Opening')));
    for (const [ply, text] of [[phases?.mid, midText], [phases?.end, endText]]) {
        if (!Number.isInteger(ply) || ply <= 0 || ply >= n) continue;
        const x = xAt(ply);
        marks.push(`<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}" ` +
                   `stroke="#4d4a46" stroke-width="1"/>`);
        marks.push(label(x, text));
    }

    setHtml(box,
        `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" ` +
        `xmlns="http://www.w3.org/2000/svg">` +
        // userSpaceOnUse: the default objectBoundingBox maps the stop onto the path's own box, not the midline
        `<defs><linearGradient id="mp-eh" gradientUnits="userSpaceOnUse" ` +
        `x1="0" y1="0" x2="0" y2="${H}">` +
        `<stop offset="0" stop-color="#e8e6e3"/>` +
        `<stop offset="0.5" stop-color="#e8e6e3"/>` +
        `<stop offset="0.5" stop-color="#0e0d0c"/>` +
        `<stop offset="1" stop-color="#0e0d0c"/>` +
        `</linearGradient></defs>` +
        `<line x1="0" y1="${mid}" x2="${W}" y2="${mid}" stroke="#8a8580" stroke-width="1"/>` +
        `<path d="${area}" fill="url(#mp-eh)" fill-opacity="0.85"/>` +
        `<path d="${line}" fill="none" stroke="#d64f00" stroke-width="1.5" ` +
        `stroke-linejoin="round" stroke-linecap="round"/>` +
        // no current-ply marker: the history ends at the current ply, so it always sat on the right
        // edge, half clipped, a 0.5 px sliver saying no more than where the curve ends
        marks.join('') +
        `</svg>`);
}
