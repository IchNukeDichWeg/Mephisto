// The boards of chess.com's variants pages (/variants/<slug>): which variant it is, the pieces by where they stand,
// which side is at the bottom, whose move it is, and Trap Door's half turns. A page script: it shares one scope with
// content-script.js.

// chess.com variants (/variants/<slug>/game/<id>): a React "TheBoard" with its own markup throughout. null on any
// other page, '' where the address names none.
function ccVariantSlug() {
    return site === 'chesscom' ? /\/variants\/([^/]*)/.exec(location.pathname)?.[1] ?? null : null;
}

function isChesscomVariants() {
    return ccVariantSlug() != null;
}

// Trap Door Chess: the same 8x8 board and move list as the other variants
function isTrapDoor() {
    return ccVariantSlug() === 'trap-door';
}

// the analysis board of a chess.com variant
function onAnalysisBoard() {
    return /\/analysis(\/|$)/.test(location.pathname);
}

// read the Fairy-Stockfish variant key straight out of the chess.com variants URL slug.
function detectChesscomVariant() {
    const slug = ccVariantSlug();
    if (!slug) return null;
    const map = {
        '3-check': '3check', 'king-of-the-hill': 'kingofthehill', 'racing-kings': 'racingkings',
        'crazyhouse': 'crazyhouse', 'atomic': 'atomic', 'horde': 'horde',
        'antichess': 'antichess', 'giveaway': 'antichess', 'chess960': 'fischerandom',
        'duck': 'duck', 'minihouse': 'minihouse', 's-chess': 'seirawan', 'seirawan': 'seirawan',
        'chaturanga': 'chaturanga', 'standard': 'chess',
        // Setup Chess buys its back rank, then plays ordinary chess (read geometrically: isGeometricVariantsBoard)
        'setup-chess': 'chess',
        'trap-door': 'trapdoor',
    };
    // compared without dashes ('kingofthehill', 'chess-960'); own keys only, never Object.prototype's
    const bare = (x) => x.replace(/-/g, '');
    return Object.entries(map).find(([k]) => bare(k) === bare(slug))?.[1] ?? null;
}

// Reading the chess.com variants board geometrically: Setup Chess has no move list until its setup
// phase ends. Measured on the live boards (Setup Chess, Crazyhouse, 2026-08-08):
//   * pieces are `.piece` with `data-piece` (PNBRQK) and `data-color` 5 = White, 6 = Black;
//   * position is `transform: translate(Xpx, Ypx)` relative to `.TheBoard-squares`, whose rect equals
//     getBoard()'s `.TheBoard-layers`, so the click geometry already fits;
//   * the piece BANK shares the container at negative coordinates: being inside the board is the only test;
//   * the `Coordinates-component` svg labels files and ranks in board units, which reads a flipped board.
const CC_VARIANTS_COLORS = {'5': 'w', '6': 'b'};

// only a board the SAN-replay path cannot do
function isGeometricVariantsBoard() {
    return ccVariantSlug() === 'setup-chess';
}

// The 8x8 twin of fourPCGeometry (4PC has its own). Without labels (coordinates are a chess.com setting,
// off for guests, 22.12.2026) the board box and the orientation say the same.
function variantsGeometry() {
    const geo = labelGeometry(8);
    if (typeof geo === 'object') return geo.rect.width ? geo : null;
    const rect = getBoard()?.getBoundingClientRect();
    if (!rect?.width) return null;
    const black = getChesscomVariantsOrientation() === 'black', fileAt = {}, rankAt = {};
    for (let i = 0; i < 8; i++) {
        fileAt[i] = 'abcdefgh'[black ? 7 - i : i];
        rankAt[i] = black ? i + 1 : 8 - i;
    }
    return {rankAxis: 'y', fileAxis: 'x', rankAt, fileAt, size: rect.width / 8, rect};
}

// Every placed piece on chess.com's TheBoard, in squares from the top left. What to do with the bank (outside
// the board), the captured and the sliding ones differs, so that is left to the callers. `code` is the colour's.
function theBoardPieces(size, selector = '.piece') {
    const pieces = [];
    for (const p of document.querySelectorAll(selector)) {
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(p.getAttribute('style') || '');
        if (!m) continue;
        const x = m[1] / size, y = m[2] / size, col = Math.round(x), row = Math.round(y), has = (name) => p.getAttribute(name) != null;
        pieces.push({col, row, moving: Math.abs(x - col) > 0.1 || Math.abs(y - row) > 0.1,
            type: p.getAttribute('data-piece') || '', code: p.getAttribute('data-color') ?? '', dead: has('data-dead'), invisible: has('data-invisible')});
    }
    return pieces;
}
const onBoard8 = ({col, row}) => col >= 0 && col <= 7 && row >= 0 && row <= 7;
// a square's name from the board's labels
const squareName = (geo, col, row) => {
    const file = geo.fileAt[geo.fileAxis === 'x' ? col : row], rank = geo.rankAt[geo.rankAxis === 'x' ? col : row];
    return file && rank ? file + rank : null;
};

// the two sides' pieces on an 8x8 board, `piece` as a FEN letter
function variantsMen(pieces) {
    return pieces.filter(p => onBoard8(p) && !p.dead && p.type && CC_VARIANTS_COLORS[p.code])
        .map(({col, row, moving, type, code}) => ({col, row, moving, piece: CC_VARIANTS_COLORS[code] === 'w' ? type.toUpperCase() : type.toLowerCase()}));
}

// {square: 'K'|'k'|...}, or null while a piece slides: not scrapeable this tick
function variantsBoard(geo) {
    const pieces = theBoardPieces(geo.size);
    if (pieces.some(p => p.moving)) return null;
    return Object.fromEntries(variantsMen(pieces).map(p => [squareName(geo, p.col, p.row), p.piece]));
}

// The Chess960 start on the variants board, for capture960Start: {square: piece}, or null (mid-slide,
// or not a start). Square size from the board box, files and ranks from the click path's orientation.
// Colour by half: the bottom two rows are the orientation's colour, whatever the data-color codes;
// a code seen in both halves is not a start.
function variants960Board() {
    const size = (getBoard()?.getBoundingClientRect().width || 0) / 8;
    if (!size) return null;
    const black = getChesscomVariantsOrientation() === 'black';
    const pieces = theBoardPieces(size, '.piece.BasePiece-component').filter(p => !p.dead);
    if (pieces.some(p => p.moving)) return null;   // sliding in
    const half = {}, board = {};
    for (const {col, row, code, type: t} of pieces.filter(onBoard8)) {
        const type = t.toLowerCase(), side = (row >= 6) ? 'bottom' : (row <= 1) ? 'top' : null;
        if (!/^[pnbrqk]$/.test(type) || !side || (half[code] && half[code] !== side)) return null;
        half[code] = side;
        const white = (side === 'bottom') !== black;
        board['abcdefgh'[black ? 7 - col : col] + (black ? row + 1 : 8 - row)] = white ? type.toUpperCase() : type;
    }
    return board;
}

// Whose move, from the move list: the "X's move" readout says "White's move" while the player boxes
// carry usernames. The table is the four-player one with two seats unused, so the COLUMN says who
// moved (0 = White, 2 = Black); a parity count drifts in a Setup Chess opening.
function variantsTurn() {
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    const seats = cells.map((c, i) => c.textContent.trim() ? i % 4 : -1).filter(seat => seat >= 0);
    // a browsed-to position reads its own turn; nothing played yet: White opens
    const last = seats[Math.min(variantsPliesShown() ?? seats.length, seats.length) - 1];
    return last === 0 ? 'b' : 'w';   // the other side to whoever just moved
}

// a board map -> a FEN placement field
function variantsPlacement(board) {
    const rows = [];
    for (let r = 8; r >= 1; r--) {
        let row = '', empty = 0;
        for (const f of 'abcdefgh') {
            const pc = board[f + r];
            if (pc) { if (empty) { row += empty; empty = 0; } row += pc; }
            else empty++;
        }
        rows.push(row + (empty || ''));
    }
    return rows.join('/');
}

function scrapePositionVariantsFen() {
    const geo = variantsGeometry();
    if (!geo) return undefined;
    const board = variantsBoard(geo);
    if (!board) return undefined;   // mid-animation: not a position, retry next poll
    // fewer than two kings = the setup phase, not a position
    const kings = Object.values(board).filter(p => p === 'K' || p === 'k').length;
    if (kings < 2) return undefined;
    // castling '-': a bought back rank says nothing about rights
    return `${variantsPlacement(board)} ${variantsTurn()} - - 0 1`;
}

// chess.com's viewed position on an analysis board, as plies from the start ("38/40" -> 38); null = no counter,
// or, with `plies`, one that counts something else
function variantsPliesShown(plies = null) {
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec((document.querySelector('.moves-atMoveOfTotal')?.textContent || '').trim());
    return m && (plies === null || +m[2] === plies) ? +m[1] : null;
}

// The position a variants move list leads to, as a chess.js board; null for a list that does not replay
// (a sideline in it, a custom start, a rule set chess.js does not have). One entry: polls repeat the list.
let variantsReplayMemo = {key: null, chess: null};
function variantsReplay(moves) {
    const variant = detectChesscomVariant(), sans = moves.map(c => c.textContent.trim());
    const key = `${variant}|${sans.join(' ')}`;
    if (variantsReplayMemo.key !== key) {
        let chess = null;
        try {
            chess = new Chess(variant || 'chess');
            for (const san of sans) if (!chess.move(san)) throw Error(san);
        } catch (e) { chess = null; }
        variantsReplayMemo = {key, chess};
    }
    return variantsReplayMemo.chess;
}

// Trap Door on the analysis board: the FEN of what is shown when the list cannot give it (a sideline, whose
// moves sit in the list in brackets, or a start of your own). The move number decides when the ring drops, so
// without the page's "19.B" there is no position. En passant is not on the page. '' = the list is right.
const TRAPDOOR_LIST_WAIT_MS = 400;   // the list repaints before the board: a mismatch must stand this long
let trapDoorMismatch = {key: null, since: 0};
function trapDoorShownFen(moves, half = null) {
    const listed = variantsReplay(moves), geo = variantsGeometry(), board = geo && variantsBoard(geo);
    if (!board) return undefined;   // mid-slide
    if (half) board[half.from] = half.from[1] === '7' ? 'P' : 'p';   // the position before the turn
    const placement = variantsPlacement(board);
    if (listed?.fen().split(' ')[0] === placement) return '';
    const now = Date.now(), key = `${placement}|${moves.length}`;
    if (trapDoorMismatch.key !== key) trapDoorMismatch = {key, since: now};
    if (now - trapDoorMismatch.since < TRAPDOOR_LIST_WAIT_MS) {
        schedulePush();
        return undefined;
    }
    const nr = trapDoorMoveNr();
    // half a turn in a sideline, whose brackets hide the entry: no position until the turn is done
    if (!nr || (!half && trapDoorSameSideAgain())) return undefined;
    // the side that is NOT to move: the one that made the last move, except half-way through its turn
    const black = nr.black !== !!half;
    const home = (sq, pc) => board[sq] === pc;
    const rights = [['K', 'e1', 'K', 'h1', 'R'], ['Q', 'e1', 'K', 'a1', 'R'], ['k', 'e8', 'k', 'h8', 'r'], ['q', 'e8', 'k', 'a8', 'r']]
        .filter(([, ks, k, rs, r]) => home(ks, k) && home(rs, r)).map(([flag]) => flag).join('');
    return `${placement} ${black ? 'w' : 'b'} ${rights || '-'} - 0 ${nr.number + (black && !half ? 1 : 0)}`;
}

// the analysis board keeps the whole list while you step back: read up to the shown move
function trapDoorShownMoves() {
    const moves = getMoveRecords(), at = onAnalysisBoard() ? variantsPliesShown() : null;
    return at != null ? moves?.slice(0, at) : moves;
}

// the page's own readout of the last move made: "13.W" is White's 13th
function trapDoorMoveNr() {
    const m = /^(\d+)\s*\.\s*([WB])/i.exec((document.querySelector('.moves-curr-nr')?.textContent || '').trim());
    return m && {number: parseInt(m[1], 10), black: m[2].toUpperCase() === 'B'};
}

// Trap Door: a pawn that the drop left on the last rank promotes where it stands, and the new piece then moves in
// the same turn (measured on the board, 23.12.2026). The list has two entries for that. {from, promotion} while the
// first is the last entry. `d7=Q` is also how a pawn from d6 is written, so the list is replayed; where it does not
// replay, the side the page says is to move decides: after half a turn it is still the side of the last entry.
function trapDoorHalfTurn(moves = getMoveRecords()) {
    const last = isTrapDoor() && /^([b-g][27])=([QRBN])/.exec(moves?.[moves.length - 1]?.textContent.trim() || '');
    if (!last) return null;
    const listed = variantsReplay(moves);
    return (listed ? listed.halfTurn : trapDoorSameSideAgain()) ? {from: last[1], promotion: last[2].toLowerCase()} : null;
}
// does the page say that the side of the last entry is to move again?
function trapDoorSameSideAgain() {
    const nr = trapDoorMoveNr(), next = /^(white|black)/i.exec((document.querySelector('.next-to-move-item')?.textContent || '').trim());
    return !!(nr && next) && nr.black === (next[1].toLowerCase() === 'black');
}

// The chess.com variants board has no flip class. Its labels say it, while coordinates are shown; else the
// move list does: the position it leads to fits the pieces one way round only. A list that does not replay (a
// sideline, a shuffled start) keeps the last answer, turned when more pieces stand on the opposite squares of
// the last reading than on its own. Before any answer the pieces' heights decide, below, which alone read an
// endgame with the kings across upside down.
let variantsSide = {path: null, side: null, men: []};
function getChesscomVariantsOrientation() {
    const geo = labelGeometry(8);
    if (typeof geo === 'object') return geo.rankAt[0] === 1 ? 'black' : 'white';
    const size = (getBoard()?.getBoundingClientRect?.().width || 0) / 8, men = size ? variantsMen(theBoardPieces(size)) : [];
    if (!men.length) return variantsSideByHeight();   // a board with colour codes of its own
    const known = variantsSide.path === location.pathname ? variantsSide.side : null;
    if (men.some(m => m.moving)) return known || variantsSideByHeight();   // mid-slide, or mid-flip: not a reading
    const at = ({col, row, piece}) => `${col}${row}${piece}`, last = new Set(variantsSide.men);
    const stood = men.filter(m => last.has(at(m))).length;
    const turned = men.filter(({col, row, piece}) => last.has(at({col: 7 - col, row: 7 - row, piece}))).length;
    let side = variantsSideFromList(men);
    if (!side && known) side = turned > stood ? (known === 'white' ? 'black' : 'white') : known;
    if (!side) return variantsSideByHeight();
    variantsSide = {path: location.pathname, side, men: men.map(at)};
    return side;
}
function variantsSideFromList(men) {
    let moves = getMoveRecords();
    const at = variantsPliesShown();
    if (at != null) moves = moves.slice(0, at);
    if (!moves.length) return variantsSideByHeight();   // nobody has crossed the board yet
    const chess = variantsReplay(moves);
    if (!chess) return null;
    const placed = new Map(), total = chess.fen().split(' ')[0].split('/').slice(0, 8);   // no pockets
    total.forEach((rank, row) => {
        let col = 0;
        for (const ch of rank.replace(/\[.*|~/g, '')) { if (/\d/.test(ch)) col += +ch; else placed.set(`${col++}${row}`, ch); }
    });
    const fits = (black) => men.length === placed.size
        && men.every(({col, row, piece}) => placed.get(black ? `${7 - col}${7 - row}` : `${col}${row}`) === piece);
    const white = fits(false), black = fits(true);
    return white === black ? null : white ? 'white' : 'black';
}
// White-oriented when White's pieces sit LOWER (larger translateY). Two-player boards say the colour outright
// (data-color 5/6, measured); otherwise the lighter-filled sprite is White, 'white' when it cannot tell.
function variantsSideByHeight() {
    const pieces = [...document.querySelectorAll('.piece.BasePiece-component:not([data-dead])')];
    const yOf = (p) => parseFloat((/,\s*(-?\d+(?:\.\d+)?)px/.exec(p.getAttribute('style')) || [0, 0])[1]);
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    const two = pieces.filter(p => CC_VARIANTS_COLORS[p.getAttribute('data-color')]);
    if (two.length >= 2) {
        const ys = {w: [], b: []};
        for (const p of two) ys[CC_VARIANTS_COLORS[p.getAttribute('data-color')]].push(yOf(p));
        if (ys.w.length && ys.b.length) return (avg(ys.w) > avg(ys.b)) ? 'white' : 'black';
    }
    const groups = {}; // colour code -> {ys:[...], light}
    for (const p of pieces) {
        const c = p.getAttribute('data-color');
        (groups[c] || (groups[c] = {ys: [], light: spriteLightness(p)})).ys.push(yOf(p));
    }
    const sides = Object.values(groups).filter(g => g.light != null);
    if (sides.length < 2) return 'white';
    const white = sides.reduce((a, b) => (b.light > a.light ? b : a));
    const black = sides.reduce((a, b) => (b.light < a.light ? b : a));
    return (avg(white.ys) > avg(black.ys)) ? 'white' : 'black';
}

// mean luminance of the fill colours in a variants piece's data-URI SVG sprite (0=black..1=white)
function spriteLightness(piece) {
    const b64 = getComputedStyle(piece).backgroundImage.match(/base64,([^")]+)/);
    if (!b64) return null;
    let svg;
    try { svg = atob(b64[1]); } catch (e) { return null; }
    const fills = [...svg.matchAll(/fill\s*[:=]\s*["']?(#[0-9a-fA-F]{3,6})/g)].map(m => m[1]);
    if (!fills.length) return null;
    const lum = hex => {
        hex = hex.slice(1);
        if (hex.length === 3) hex = [...hex].map(c => c + c).join('');
        const n = parseInt(hex, 16);
        return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    };
    return fills.map(lum).reduce((a, b) => a + b, 0) / fills.length;
}

// The board's own coordinate labels (n files, n ranks) -> which screen axis carries ranks, and what sits
// at each index; a string says why not. The 4PC viewBox is "0 0 14 14", so one SVG unit is one square
// and Math.floor(x) is the column.
function labelGeometry(n) {
    const svg = document.querySelector('svg[class*="Coordinates"]');
    if (!svg) return 'no Coordinates svg on the page';
    const labels = [...svg.querySelectorAll('text')].map(t => ({
        v: (t.textContent || '').trim(), x: parseFloat(t.getAttribute('x')), y: parseFloat(t.getAttribute('y')),
    })).filter(t => isFinite(t.x) && isFinite(t.y));
    const digits = labels.filter(t => /^\d+$/.test(t.v));
    const letters = labels.filter(t => FOURPC_FILES.includes(t.v));
    if (digits.length !== n || letters.length !== n) {
        return `coordinate labels: ${digits.length} digits, ${letters.length} letters (want ${n}/${n})`;
    }
    // ranks vary along whichever axis has n distinct values; files take the other
    const spread = (a, k) => new Set(a.map(t => Math.floor(t[k]))).size;
    const rankAxis = spread(digits, 'x') > spread(digits, 'y') ? 'x' : 'y';
    const fileAxis = rankAxis === 'x' ? 'y' : 'x';
    const rankAt = {}, fileAt = {};
    for (const t of digits) rankAt[Math.floor(t[rankAxis])] = parseInt(t.v, 10);
    for (const t of letters) fileAt[Math.floor(t[fileAxis])] = t.v;
    const host = document.querySelector('.TheBoard-squares') || svg.parentElement;
    const rect = host.getBoundingClientRect();
    return {rankAxis, fileAxis, rankAt, fileAt, size: rect.width / n, rect};
}
