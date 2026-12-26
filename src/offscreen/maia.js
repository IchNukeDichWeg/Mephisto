// lc0 nets that play without a search: Maia-1 and Elite Leela.
// Encoding/decoding verified against lc0 at 99.6% move-match (maia-prototype/STATUS.md).
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import { fetchModel } from '/src/offscreen/model-fetch.js';
import { useNet } from '/src/offscreen/nets.js';
import { onePassEngine, mirrorUci, rankMoves, winToCp } from '/src/offscreen/one-pass.js';

// lc0's canonical 1858-entry policy index
let moveToIdx = null;
async function loadTable(note) {
    if (moveToIdx) return;
    const arr = JSON.parse(new TextDecoder().decode(
        await fetchModel('/lib/engine/maia', 'lc0_policy_index.json', note)));
    // The harvested table reads 'b7b8n' at 1428, where lc0 has plain b7b8: without the fix-up Rb7-b8
    // (Rb2-b1 for Black) has no slot and is never scored, even as the net's top move.
    moveToIdx = new Map(arr.map((m, i) => [m === 'b7b8n' ? 'b7b8' : m, i]).filter(([m]) => m));
}

// input encoding: lc0 classic 112-plane
const PLANE = 64, HIST = 8, PER_POS = 13, AUX = 104, TOTAL = 112;
const PIECE_IDX = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };

function parseFen(fen) {
    const [placement, stm, castle, , halfmove] = fen.trim().split(/\s+/);
    const board = new Array(64).fill(null);
    let r = 7, f = 0;
    for (const ch of placement) {
        if (ch === '/') { r--; f = 0; }
        else if (/\d/.test(ch)) f += +ch;
        else { board[r * 8 + f] = { color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() }; f++; }
    }
    return {
        board, stm,
        castle: { K: castle.includes('K'), Q: castle.includes('Q'), k: castle.includes('k'), q: castle.includes('q') },
        rule50: parseInt(halfmove) || 0,
    };
}

function fillPlane(out, n, v) { out.fill(v, (AUX + n) * PLANE, (AUX + n + 1) * PLANE); }

// positions: parsed FENs, MOST RECENT FIRST. Up to 8 used; older zero-filled. Rank-flip for black.
function encode(positions) {
    const out = new Float32Array(TOTAL * PLANE);
    const cur = positions[0];
    const black = cur.stm === 'b';
    const persp = (sqi) => black ? sqi ^ 56 : sqi;   // ^56 flips the rank
    for (let h = 0; h < HIST && h < positions.length; h++) {
        const pos = positions[h], base = h * PER_POS * PLANE;
        for (let sqi = 0; sqi < 64; sqi++) {
            const pc = pos.board[sqi];
            if (!pc) continue;
            const planeNo = (pc.color === cur.stm ? 0 : 6) + PIECE_IDX[pc.type];
            out[base + planeNo * PLANE + persp(sqi)] = 1.0;
        }
        // plane +12: a repetition, as lc0 fills it (left 0, the nets play differently near a repeat)
        if (pos.rep) out.fill(1.0, base + 12 * PLANE, base + 13 * PLANE);
    }
    const { K, Q, k, q } = cur.castle;   // planes 0-3: our O-O-O, our O-O, their O-O-O, their O-O
    const rights = black ? [q, k, Q, K] : [Q, K, q, k];
    rights.forEach((has, n) => { if (has) fillPlane(out, n, 1); });
    if (black) fillPlane(out, 4, 1);
    fillPlane(out, 5, cur.rule50);
    fillPlane(out, 7, 1);
    return out;
}

const CASTLE = { e1g1: 'e1h1', e1c1: 'e1a1', e8g8: 'e8h8', e8c8: 'e8a8' }; // lc0 = king-to-rook
// Only the KING's castling is king-to-rook: a rook's Re1-c1 keeps its e1c1 slot (mapped by squares it
// read e1a1, and Maia-1500 played a3a4 at 29.0% where the net gave Re1-c1 46.1%). Mapped before the flip.
// lc0 writes a knight promotion as the plain from-to move (only q/r/b carry a letter)
function toPerspUci(uci, black, castle) {
    if (castle) uci = CASTLE[uci] || uci;
    uci = uci.replace('n', '');
    return black ? mirrorUci(uci) : uci;
}

// [win, draw, loss] of the side to move, or one number from -1 to 1
const valueToWin = (value) => (value.length === 3 ? value[0] + value[1] / 2 : (value[0] + 1) / 2);

// Repetition key as lc0 compares: placement, side, castling, and the ep square only when an ep capture is
// legal (chess.js prints it after every double push, which would hide repeats).
function repetitionKey(chess) {
    const p = chess.fen().split(' ').slice(0, 4);
    if (p[3] !== '-' && !chess.moves({ verbose: true }).some(m => m.flags.includes('e'))) p[3] = '-';
    return p.join(' ');
}

// The last 8 positions of the game, newest first, as encode() reads them.
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
function lastPositions(plies) {
    const keys = plies.map(p => p.key);
    const past = plies.map(({fen, key}, i) => ({...parseFen(fen), rep: keys.indexOf(key) < i})).slice(-HIST);   // seen earlier in the game
    // A game from a set-up position has no past, which the net reads as move one (a quiet middlegame
    // gave g4 at -6.31 instead of Bf4 at +0.03, Maia-1 2200). Like lc0, pad it with the oldest
    // position, except for games from the start array, which really do begin with no past.
    if (!plies[0].fen.startsWith(START)) while (past.length < HIST) past.unshift({...past[0], rep: false});
    return past.reverse();
}

// `net` ({dir, file}) names a non-Maia lc0 net; Maia passes a rating band as `level`.
export async function createMaiaEngine(level, listen, net = null) {
    // download progress as `info string`, so the panel does not read a first download as silence
    const note = (msg) => listen(`info string ${msg}`);
    await loadTable(note);
    const {dir, file} = net || {dir: '/lib/engine/maia', file: `maia-${level}.onnx`};
    const policy = await useNet(dir, file, note);
    return onePassEngine({
        name: 'maia', listen, release: policy.release,
        eachPly: (chess) => ({fen: chess.fen(), key: repetitionKey(chess)}),
        async predict({board, plies, legal, black}) {
            const planes = new ort.Tensor('float32', encode(lastPositions(plies)), [1, TOTAL, 8, 8]);
            const out = await policy.run({ '/input/planes': planes });
            const castles = new Set(board.moves({ verbose: true }).filter(m => /[kq]/.test(m.flags)).map(m => m.from + m.to));
            return {
                moves: rankMoves(legal, out['/output/policy'].data, uci => moveToIdx.get(toPerspUci(uci, black, castles.has(uci)))),
                cp: winToCp(valueToWin(out['/output/wdl'].data)),
            };
        },
    });
}
