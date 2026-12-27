// Chess helpers of the panel with no panel state: FEN surgery (side to move, a board turned 180°,
// counters), material and square counts, win% and accuracy from an eval drop, a finished variant game, and
// the text colour that reads on a fill.
// Split out of popup.js; every user takes these names from self.MephistoParts.chess.
(function () {

// Swap side-to-move and drop the now-invalid en-passant square (manual turn override).
function flip_fen_turn(fen) {
    const p = fen.split(' ');
    p[1] = (p[1] === 'w') ? 'b' : 'w';
    if (p.length > 3) p[3] = '-';
    return p.join(' ');
}

// ONE REPLAY PER POSITION, NOT PER ENGINE LINE: these chess.js helpers are pure in (variant, fen, moves) but
// were called on every info line. Measured on a real MultiPV-3 depth 1-20 stream: 20.2 -> 9.2 ms per search.
let chess_memo = null;   // made on first use: this file loads without lru.js
function chess_memoized(key, compute) {
    chess_memo ||= new LRU(512);
    const hit = chess_memo.get(key);
    if (hit !== undefined) return hit;
    const v = compute();
    chess_memo.set(key, v);
    return v;
}

// variant_result's reason codes, with the English text i18n falls back to (panel.msg.variant_reason.<code>).
// Codes, not text: an English reason after a translated "{side} gewinnt" read half German, half English.
const VARIANT_REASONS = {
    white_king_destroyed: 'white king destroyed', black_king_destroyed: 'black king destroyed',
    both_kings_eighth_rank: 'both kings reached the eighth rank', king_eighth_rank: 'king reached the eighth rank',
    king_centre: 'king reached the centre', horde_gone: 'the horde is gone', all_pieces_given_away: 'all pieces given away',
    no_moves_left: 'no moves left', three_checks: 'three checks delivered',
    king_fell: 'the king fell', both_kings_fell: 'both kings fell', king_captured: 'the king was captured',
};
// A finished variant game: chess.js knows only standard checkmate, so each variant's own win condition is
// read off the board (an atomic king gone, antichess pieces/moves gone, racing kings on rank 8, a king on
// the hill, the horde gone, three checks). Returns {winner: 'w'|'b'|null (draw), reason} or null, where
// reason is a VARIANT_REASONS key: the caller words it in the language loaded at paint time.
// Asked for every painted engine line, and Three-Check replays the whole game for it (8.7 ms at 80 plies).
function variant_result(fen, variant, startFen = null, moves = '') {
    if (!fen || !variant || variant === 'chess' || variant === 'fischerandom') return null;
    return chess_memoized(`vres|${variant}|${fen}|${startFen}|${moves}`, () => variant_result_now(fen, variant, startFen, moves));
}
function variant_result_now(fen, variant, startFen, moves) {
    try {
        const board = new Chess(variant, fen);
        // chess.js loads something else on junk (maybe kingless): trust only an unchanged placement
        if (board.fen().split(' ')[0] !== fen.split(' ')[0]) return null;
        const rows = board.board();
        const kingSq = (color) => {
            for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
                const p = rows[r][f];
                if (p && p.type === 'k' && p.color === color) return {file: f, rank: 7 - r};
            }
            return null;
        };
        const wk = kingSq('w'), bk = kingSq('b');
        if (variant === 'trapdoor') {
            const fell = board.fallen();
            if (!fell || fell === 'both') return fell ? {winner: null, reason: 'both_kings_fell'} : null;
            return {winner: fell === 'w' ? 'b' : 'w', reason: board.kingTaken() ? 'king_captured' : 'king_fell'};
        }
        if (variant === 'atomic') {
            if (!bk) return {winner: 'w', reason: 'black_king_destroyed'};
            if (!wk) return {winner: 'b', reason: 'white_king_destroyed'};
        }
        if (variant === 'racingkings') {
            // both kings on rank 8 is a draw; White first with Black to move: Black may still follow
            const w8 = wk && wk.rank === 7, b8 = bk && bk.rank === 7;
            if (w8 && b8) return {winner: null, reason: 'both_kings_eighth_rank'};
            if (w8) {
                const follow = board.turn() === 'b'
                    && board.moves({verbose: true}).some(m => m.piece === 'k' && m.to[1] === '8');
                return follow ? null : {winner: 'w', reason: 'king_eighth_rank'};
            }
            if (b8) return {winner: 'b', reason: 'king_eighth_rank'};
        }
        if (variant === 'kingofthehill') {
            const hill = (k) => k && k.rank >= 3 && k.rank <= 4 && k.file >= 3 && k.file <= 4;
            if (hill(wk)) return {winner: 'w', reason: 'king_centre'};
            if (hill(bk)) return {winner: 'b', reason: 'king_centre'};
        }
        if (variant === 'horde') {
            // ANY white piece: horde pawns promote
            if (!rows.flat().some(p => p && p.color === 'w')) return {winner: 'b', reason: 'horde_gone'};
        }
        if (variant === 'antichess') {
            const left = (color) => rows.flat().some(p => p && p.color === color);
            if (!left('w')) return {winner: 'w', reason: 'all_pieces_given_away'};
            if (!left('b')) return {winner: 'b', reason: 'all_pieces_given_away'};
            if (board.moves().length === 0) return {winner: fen.split(' ')[1], reason: 'no_moves_left'};
        }
        if (variant === '3check') {
            // the counter in the FEN's extra field, e.g. "+2+1" (white's, then black's)
            const m = /\s\+(\d)\+(\d)\s*$/.exec(fen);
            if (m) {
                if (+m[1] >= 3) return {winner: 'w', reason: 'three_checks'};
                if (+m[2] >= 3) return {winner: 'b', reason: 'three_checks'};
            }
            // no panel FEN carries one, so count checks over the move list, only if the replay lands on THIS
            // placement (from a set-up start it can only under-count)
            if (startFen && moves) {
                const c = new Chess(variant, startFen), given = {w: 0, b: 0};
                for (const u of String(moves).trim().split(/\s+/)) {
                    const mv = c.moveUci(u);
                    if (c.inCheck()) given[mv.color]++;
                }
                if (c.fen().split(' ')[0] !== fen.split(' ')[0]) return null;
                if (given.w >= 3) return {winner: 'w', reason: 'three_checks'};
                if (given.b >= 3) return {winner: 'b', reason: 'three_checks'};
            }
        }
        return null;
    } catch (e) {
        return null;   // a position chess.js cannot read is not a verdict
    }
}

// Material balance + square heatmap: facts about the placement, painted from the panel board's onRender
// (per shown position, not per engine frame), so they always describe the position on screen.
const MATERIAL_VALUE = {q: 9, r: 5, b: 3, n: 3, p: 1};   // the textbook scale, kings uncounted

// diff = White minus Black in pawns; white/black name what each side has extra ("B" vs "N+P")
function material_balance(pieces) {
    const n = {w: {q: 0, r: 0, b: 0, n: 0, p: 0}, b: {q: 0, r: 0, b: 0, n: 0, p: 0}};
    for (const p of pieces) {
        const side = n[p[0]], t = String(p[1] || '').toLowerCase();
        if (side && t in side) side[t]++;
    }
    let diff = 0;
    const extra = {w: [], b: []};
    for (const t of ['q', 'r', 'b', 'n', 'p']) {
        const d = n.w[t] - n.b[t];
        diff += d * MATERIAL_VALUE[t];
        if (d) extra[d > 0 ? 'w' : 'b'].push((Math.abs(d) > 1 ? Math.abs(d) : '') + t.toUpperCase());
    }
    return {diff, white: extra.w.join('+'), black: extra.b.join('+')};
}

// White attackers minus Black attackers per square, as chess.js counts them; placement only.
function square_control(pos) {
    const chess = new Chess();
    chess.clear();
    for (const [sq, p] of Object.entries(pos)) chess.put({type: p[1].toLowerCase(), color: p[0]}, sq);
    const out = {};
    for (const f of 'abcdefgh') for (let r = 1; r <= 8; r++) {
        const sq = f + r;
        const d = chess.attackers(sq, 'w').length - chess.attackers(sq, 'b').length;
        if (d) out[sq] = d;
    }
    return out;
}

// pv is a space-joined string from WASM engines, a list from the native hosts (python-chess)
function pv_moves(pv) {
    return Array.isArray(pv) ? pv.map(String) : (pv || '').split(' ');
}

// A move of a two-player game as engines write it, e2e4 or e7e8q; a Crazyhouse drop and "(none)" are not
function is_uci(move) {
    return /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move);
}

// A second opinion where the page publishes one: scraping bugs give a wrong but LEGAL position (missing ep
// square, castling rights, a torn read) that only an independent source exposes. Read straight from the
// page DOM, best-effort, warn-only. Placement only: counters and side-to-move legitimately differ.
const FEN_PLACEMENT_RE = /((?:[pnbrqkPNBRQK1-8]{1,8}\/){7}[pnbrqkPNBRQK1-8]{1,8})/;

function page_published_placement() {
    try {
        // lichess keeps the live FEN in a copyable input, some pages in a data attribute; any placement will do
        const el = document.querySelector('input.copyable[value*="/"], input[name="fen"], [data-fen]');
        const m = FEN_PLACEMENT_RE.exec(el?.value || el?.getAttribute?.('data-fen') || '');
        return m ? m[1] : null;
    } catch (e) {
        return null;
    }
}

const INITIAL_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

// men on the board, straight off the FEN placement field
function piece_count(fen) {
    return (fen.split(' ')[0].match(/[prnbqkPRNBQK]/g) || []).length;
}

function puzzle_key(fen) {
    const parts = String(fen).split(' ');
    return `${parts[0]} ${parts[1] || 'w'}`;
}

// PGN -> SAN moves. The bundled chess.js has no PGN support, and an ordinary export carries tags,
// clock comments, variations, NAGs and glyphs: strip everything that is not a move.
function pgn_san_tokens(pgn) {
    let t = String(pgn || '').replace(/\r/g, '\n');
    t = t.replace(/^\s*%.*$/gm, ' ');            // escape lines
    t = t.replace(/^\s*\[[^\]\n]*\]\s*$/gm, ' ');// header tags
    // braces and ';' comments in one pass: whichever opens first wins (a ';' inside {} is text)
    t = t.replace(/\{[^}]*\}|;[^\n]*/g, ' ');
    // variations nest: strip innermost pairs, bounded (an unbalanced '(' would spin)
    for (let i = 0; i < 64 && /\([^()]*\)/.test(t); i++) t = t.replace(/\([^()]*\)/g, ' ');
    t = t.replace(/[()]/g, ' ');
    t = t.replace(/\$\d+/g, ' ');                // NAGs
    // results before castling is normalised ("1-0"/"0-1" must not read as castles)
    t = t.replace(/\b(?:1-0|0-1|1\/2-1\/2|½-½)\b|\*/g, ' ');
    t = t.replace(/\d+\s*\.(?:\.\.)?/g, ' ');    // move numbers
    t = t.replace(/\be\.p\.?/gi, ' ');
    return t.split(/\s+/)
        .map(tok => tok
            .replace(/[!?]+$/, '')               // annotation glyphs
            .replace(/^0-0-0/, 'O-O-O')          // castling written with zeroes
            .replace(/^0-0/, 'O-O'))
        // keep full from-squares ("Qh4e1") and '='-less promotions ("e8Q"): chess.js plays both (POPUP2-4)
        .filter(tok => /^(?:[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x?[a-h]?[1-8](?:=?[QRBN])?|O-O(?:-O)?)[+#]?$/.test(tok));
}

// Move number and colour of ply `i` of a game from its start FEN: a set-up game can begin on move 30, Black to
// move. Every PGN and move list, in the panel and on the pages, numbers through this.
function ply_move(fen, i) {
    const f = String(fen || '').split(' ');
    // an X-FEN three-check counter ("2+3") after the ep square pushes the move number to field 7
    if (/^[0-3]\+[0-3]$/.test(f[4] || '')) f.splice(4, 1);
    const k = i + (f[1] === 'b' ? 1 : 0);          // plies since white's move of the first number
    return {num: (parseInt(f[5], 10) || 1) + Math.floor(k / 2), white: k % 2 === 0};
}

// A draw from the standard normal distribution (Box-Muller). `rnd` can return 0, and log(0) is -Infinity.
function std_normal(rnd = Math.random) {
    const u = Math.max(1e-9, rnd()), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function rotate_fen_180(fen) {
    try {
        const parts = fen.split(' ');
        const squares = [];
        for (const ch of parts[0]) {
            if (ch === '/') continue;
            if (/\d/.test(ch)) squares.push(...Array(Number(ch)).fill(''));
            else squares.push(ch);
        }
        if (squares.length !== 64) return fen;
        squares.reverse();
        const rows = [];
        for (let r = 0; r < 8; r++) {
            let row = '', gap = 0;
            for (let f = 0; f < 8; f++) {
                const sq = squares[r * 8 + f];
                if (sq) { if (gap) { row += gap; gap = 0; } row += sq; }
                else gap++;
            }
            if (gap) row += gap;
            rows.push(row);
        }
        parts[0] = rows.join('/');
        parts[3] = '-'; // ep and castling name squares the pieces have left
        parts[2] = '-';
        return parts.join(' ');
    } catch (e) {
        return fen;
    }
}

// the same half-turn for one square: a1 <-> h8, c6 <-> f3
function rotate_square_180(square) {
    if (!/^[a-h][1-8]$/.test(square || '')) return square;
    return String.fromCharCode(201 - square.charCodeAt(0)) + (9 - Number(square[1]));
}

// a placement as a flat 64-char board ('.' = empty), or null
function expand_placement(fen) {
    const rows = String(fen).split(' ')[0].split('/');
    if (rows.length !== 8) return null;
    let out = '';
    for (const row of rows) {
        for (const c of row) out += /[1-8]/.test(c) ? '.'.repeat(Number(c)) : c;
    }
    return out.length === 64 ? out : null;
}

// The page's move counters (`mc-`, see fenToPuzString): a piece string serialises as "0 1".
function apply_page_counters(fen, pageCounters) {
    if (!pageCounters) return fen;
    const [half, full] = pageCounters;
    const fields = fen.split(' ');
    if (fields.length !== 6 || !/^\d+$/.test(half) || !/^[1-9]\d*$/.test(full)) return fen;
    // an en-passant square means a pawn just moved, which zeroes the halfmove clock whatever was sent
    fields[4] = fields[3] !== '-' ? '0' : half; fields[5] = full;
    return fields.join(' ');
}

// Lichess's accuracy curve (AccuracyPercent.scala), the one Game Review uses, on the win% drop for the
// side that played; the +1 is lila's uncertainty bonus (classify-core.js moveAccuracy).
function accuracy_from_drop(drop) {
    return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, drop)) - 3.1669 + 1));
}

// Lichess's win% curve (WinPercent.scala)
function win_percent(cp) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

// one of the items at random, as often as its weight says (a book plays the common move more often)
function weighted_pick(items, weight) {
    let roll = Math.random() * items.reduce((sum, item) => sum + weight(item), 0);
    for (const item of items) if ((roll -= weight(item)) <= 0) return item;
    return items[items.length - 1];
}

// WCAG contrast of two '#rrggbb' colours
function contrast_hex(a, b) {
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [d, l] = [lum(a), lum(b)].sort((x, y) => x - y);
    return (l + 0.05) / (d + 0.05);
}

// Black or white, whichever reads better on an arrow-coloured badge or pill. White on every fill read
// 2.2:1 on line 3 (#e0a400), 3.1:1 on line 4, 3.2:1 on the PV walk grey and 3.5:1 on line 2; black reads
// 6.0 to 9.5:1 on those, and lines 1 and 5 keep white (6.1:1 and 5.4:1). A colour that is not '#rrggbb' keeps white.
function arrow_badge_ink(fill) {
    if (!/^#[0-9a-fA-F]{6}$/.test(fill)) return '#fff';
    return contrast_hex(fill, '#000000') > contrast_hex(fill, '#ffffff') ? '#000' : '#fff';
}

// The two marks at the head of an arrow, on the panel's board and on the site's: a disc with the line's rank and a
// pill with its eval, both in the arrow's colour, centred on x, y. `s` is the width of a square in the drawing's
// units. Coloured text with a thin outline instead of the pill read about 1.9:1 on a dark square.
const PILL_H = 0.28;   // the pill's height, in squares
const mark_text = (x, y, size, color, text) => `<text x='${x}' y='${y}' text-anchor='middle' dominant-baseline='central'` +
    ` font-size='${size}' font-weight='700' fill='${arrow_badge_ink(color)}'>${text}</text>`;
function arrow_disc(x, y, s, color, rank) {
    return `<circle cx='${x}' cy='${y}' r='${0.17 * s}' fill='${color}' opacity='0.92'/>` + mark_text(x, y, 0.24 * s, color, rank);
}
function arrow_pill(x, y, s, color, label) {
    const text = String(label), h = PILL_H * s, w = (0.12 + 0.16 * text.length) * s;   // ~0.6 em a character, plus a margin
    // escaped, not stripped: a Maia '<1%' must keep its '<'
    const safe = text.replace(/[<>&]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'})[c]);
    return `<rect x='${x - w / 2}' y='${y - h / 2}' width='${w}' height='${h}' rx='${h / 2}' fill='${color}' opacity='0.92'/>` +
        mark_text(x, y, 0.26 * s, color, safe);
}

self.MephistoParts.chess = {flip_fen_turn, weighted_pick, chess_memoized, VARIANT_REASONS, variant_result,
    material_balance, square_control, pv_moves, is_uci, FEN_PLACEMENT_RE, page_published_placement, INITIAL_PLACEMENT,
    piece_count, puzzle_key, pgn_san_tokens, ply_move, rotate_fen_180, rotate_square_180, expand_placement,
    apply_page_counters, accuracy_from_drop, win_percent, std_normal, contrast_hex, arrow_badge_ink, PILL_H,
    arrow_disc, arrow_pill};
})();
