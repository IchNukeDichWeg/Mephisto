// Polyglot .bin opening books. A .bin is a flat array of 16-byte big-endian entries SORTED BY KEY:
//     key u64 | move u16 | weight u16 | learn u32
// The key is Zobrist with the format's constants (lib/polyglot-random.js). A wrong key never matches,
// which looks like "nothing in the book", so it is tested against the format's published keys.
// BigInt throughout: a key is a full 64 bits.

const R = self.POLYGLOT_RANDOM;
const MASK64 = (1n << 64n) - 1n;

// the table's layout, straight from the format: 12 piece planes, then castling, en passant, turn
const RANDOM_PIECE = 0;        // 768 entries: kind * 64 + square
const RANDOM_CASTLE = 768;     // 4
const RANDOM_EN_PASSANT = 772; // 8, by FILE
const RANDOM_TURN = 780;       // 1, added when WHITE is to move

// Polyglot's piece order is black-first within each type: bp, wp, bn, wn, bb, wb, br, wr, bq, wq, bk, wk
const KIND = {p: 0, n: 2, b: 4, r: 6, q: 8, k: 10};

function polyglotKey(fen) {
    const [placement, turn, castling, ep] = String(fen).trim().split(/\s+/);
    let key = 0n;
    let rank = 7, file = 0;
    for (const ch of placement) {
        if (ch === '/') { rank--; file = 0; continue; }
        if (ch >= '1' && ch <= '8') { file += ch.charCodeAt(0) - 48; continue; }
        const kind = KIND[ch.toLowerCase()];
        if (kind === undefined) continue;
        const isWhite = ch !== ch.toLowerCase();
        // the format numbers squares a1=0..h8=63, and the WHITE plane is the odd one
        key ^= R[RANDOM_PIECE + (kind + (isWhite ? 1 : 0)) * 64 + rank * 8 + file];
        file++;
    }
    [...'KQkq'].forEach((right, i) => {
        if (castling?.includes(right)) key ^= R[RANDOM_CASTLE + i];
    });
    // AN EN PASSANT SQUARE ONLY COUNTS IF A PAWN CAN ACTUALLY TAKE IT; most FENs name it anyway
    if (ep && ep !== '-') {
        const epFile = ep.charCodeAt(0) - 97;
        const fromRank = turn === 'w' ? +ep[1] - 1 : +ep[1] + 1;
        const pawn = turn === 'w' ? 'P' : 'p';
        const pawnOn = f => pieceAt(fen, String.fromCharCode(97 + f) + fromRank) === pawn;
        const canTake = (epFile > 0 && pawnOn(epFile - 1)) || (epFile < 7 && pawnOn(epFile + 1));
        if (canTake) key ^= R[RANDOM_EN_PASSANT + epFile];
    }
    if (turn === 'w') key ^= R[RANDOM_TURN];
    return key & MASK64;
}

// 16 bits: to-file, to-rank, from-file, from-rank, promotion. Castling is stored as the KING TAKING
// ITS OWN ROOK (e1h1); only the position can tell that from a rook moving to the corner.
function decodeMove(raw) {
    const toFile = raw & 0x7, toRank = (raw >> 3) & 0x7;
    const fromFile = (raw >> 6) & 0x7, fromRank = (raw >> 9) & 0x7;
    const promo = (raw >> 12) & 0x7;
    const sq = (f, r) => String.fromCharCode(97 + f) + (r + 1);
    return sq(fromFile, fromRank) + sq(toFile, toRank) + (promo ? ' nbrq'[promo] : '');
}

// KING-TAKES-ROOK BECOMES CASTLING ONLY WHEN A KING IS MOVING: read as castling, a rook's Rh1 is
// played as Rg1, always legal, so the panel would play it as a book move in a live game.
const CASTLES = {e1h1: 'e1g1', e1a1: 'e1c1', e8h8: 'e8g8', e8a8: 'e8c8'};
function pieceAt(fen, square) {
    const rows = String(fen).trim().split(/\s+/)[0].split('/');
    const row = rows[8 - square.slice(1)] || '';   // rows[0] is rank 8
    let file = 0;
    for (const ch of row) {
        if (ch >= '1' && ch <= '8') { file += ch.charCodeAt(0) - 48; continue; }
        if (file === square.charCodeAt(0) - 97) return ch;
        file++;
    }
    return '';
}
function castleFor(uci, fen) {
    const to = CASTLES[uci.slice(0, 4)];
    return to && /^[Kk]$/.test(pieceAt(fen, uci.slice(0, 2))) ? to : uci;
}

// The whole file as a Map; bufferLookup below is the form for a big book.
function readBook(buffer) {
    const view = new DataView(buffer);
    const entries = new Map();   // key (string, base 16) -> [{uci, weight}]
    const count = Math.floor(buffer.byteLength / 16);
    for (let i = 0; i < count; i++) {
        const o = i * 16;
        const key = view.getBigUint64(o).toString(16);
        if (!entries.has(key)) entries.set(key, []);
        entries.get(key).push({uci: decodeMove(view.getUint16(o + 8)), weight: view.getUint16(o + 10)});
    }
    return entries;
}

function lookup(entries, fen) {
    if (!entries) return [];
    return (entries.get(polyglotKey(fen).toString(16)) || []).map(e => ({...e, uci: castleFor(e.uci, fen)}));
}

// A LOOKUP WITHOUT A PARSE: binary search on the sorted raw bytes, so a 200MB book stored as-is in
// IndexedDB answers in O(log n) (the service worker's panel book).
function bufferLookup(buffer, fen) {
    const view = new DataView(buffer);
    const count = Math.floor(buffer.byteLength / 16);
    if (!count) return [];
    const want = polyglotKey(fen);
    let lo = 0, hi = count - 1, first = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const k = view.getBigUint64(mid * 16);
        if (k < want) lo = mid + 1;
        else { if (k === want) first = mid; hi = mid - 1; }
    }
    if (first < 0) return [];
    const out = [];
    for (let i = first; i < count; i++) {
        const o = i * 16;
        if (view.getBigUint64(o) !== want) break;
        out.push({uci: castleFor(decodeMove(view.getUint16(o + 8)), fen), weight: view.getUint16(o + 10)});
    }
    return out;
}

// A classic script: the service worker can only importScripts, and the options pages read the same global.
self.MephistoPolyglot = {polyglotKey, decodeMove, readBook, lookup, bufferLookup};
