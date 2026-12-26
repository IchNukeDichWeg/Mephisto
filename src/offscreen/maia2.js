// Maia-2: one model that takes BOTH ratings, yours and your opponent's. Mirrors maia2/inference.py
// exactly, since the reference defines what the net answers: Black to move is mirrored (the net only
// sees White to move), 18 input planes, and the legal mask MULTIPLIES the logits before a softmax over
// the whole vocabulary (not the same as masking with -inf, and deliberate).
import { fetchModel } from '/src/offscreen/model-fetch.js';
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import { useNet } from '/src/offscreen/nets.js';
import { onePassEngine, mirrorUci, rankMoves, winToCp } from '/src/offscreen/one-pass.js';
const MOVE_PLANES = 18;
let moveIdx = null;   // uci -> its place in the net's vocabulary

async function loadVocabulary(note) {
    moveIdx ??= new Map(JSON.parse(new TextDecoder().decode(
        await fetchModel('/lib/engine/maia2', 'maia2-tables.json', note))).moves.map((m, i) => [m, i]));
}

// maia2/utils.py map_to_category: <1100 is bucket 0, then hundreds, >=2000 is the last one.
export function eloBucket(elo) {
    const e = Number(elo);
    if (!Number.isFinite(e) || e < 1100) return 0;
    if (e >= 2000) return 10;
    return Math.floor((e - 1100) / 100) + 1;
}

// maia2/utils.py board_to_tensor, on a chess.js board that is ALREADY mirrored when needed.
export function boardTensor(chess) {
    const out = new Float32Array(MOVE_PLANES * 64);
    const PIECE = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };
    const files = 'abcdefgh';
    for (let sq = 0; sq < 64; sq++) {
        const name = files[sq % 8] + (Math.floor(sq / 8) + 1);   // a1..h8, python-chess square order
        const pc = chess.get(name);
        if (!pc) continue;
        const plane = PIECE[pc.type] + (pc.color === 'w' ? 0 : 6);
        out[plane * 64 + sq] = 1;
    }
    const parts = chess.fen().split(' ');
    if (parts[1] === 'w') out.fill(1, 12 * 64, 13 * 64);
    const rights = parts[2] || '-';
    ['K', 'Q', 'k', 'q'].forEach((r, i) => {
        if (rights.includes(r)) out.fill(1, (13 + i) * 64, (14 + i) * 64);
    });
    // Only a capturable ep square, as python-chess wrote it in training (chess.js prints it after every
    // double push; set that way, 9 of 107 positions changed their top move).
    if (parts[3] && parts[3] !== '-' && chess.moves({ verbose: true }).some(m => m.flags.includes('e'))) {
        const ep = (Number(parts[3][1]) - 1) * 8 + files.indexOf(parts[3][0]);
        out[17 * 64 + ep] = 1;
    }
    return out;
}

// python-chess's board.mirror() in FEN terms: flip the ranks, swap the colours, swap castling.
const swapCase = (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
function mirrorFen(fen) {
    const [placement, stm, castle, ep, half, full] = fen.split(' ');
    const swapped = placement.split('/').reverse().join('/').replace(/[a-zA-Z]/g, swapCase);
    const castleSwap = castle === '-' ? '-' : castle.split('').map(swapCase).sort().join('');
    const epSwap = ep === '-' ? '-' : ep[0] + (9 - ep[1]);
    return [swapped, stm === 'w' ? 'b' : 'w', castleSwap, epSwap, half, full].join(' ');
}

// Maia-2 never trained before ply 10 (maia2/main.py first_n_moves: 10) and opens 1.Nf3/Nc3/Na3/Nh3,
// so those plies go to Maia-3 at the same two ratings.
export const MAIA2_FIRST_PLY = 10;
export function plyOfFen(fen) {
    const [, stm, , , , full] = String(fen).split(' ');
    const n = Math.max(1, parseInt(full, 10) || 1);
    return 2 * (n - 1) + (stm === 'b' ? 1 : 0);
}
// A '0 1' counter is often made up (a screen read, a set-up board, a piece string without counters),
// which read every such middlegame as ply 0 or 1. One ply changes at most two of the 32 start squares
// (castling lands on squares already emptied), so a counter below ceil(changed / 2) is provably false;
// then the changed squares themselves stand in for the ply, which is what development gives (one piece
// off its home square per ply: 6 and 9 for a real ply 6 and 9, 17 for a typical QGD middlegame).
// A real counter is never below the floor and is kept as it is.
const START_ROWS = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'.split('/');
const expandRow = (r) => String(r || '').replace(/\d/g, (d) => '.'.repeat(Number(d)));
export function changedStartSquares(fen) {
    const rows = String(fen).split(' ')[0].split('/');
    if (rows.length !== 8) return 0;
    let changed = 0;
    for (const r of [0, 1, 6, 7]) {
        const have = expandRow(rows[r]), want = expandRow(START_ROWS[r]);
        for (let f = 0; f < 8; f++) if (have[f] !== want[f]) changed++;
    }
    return changed;
}
export function openingPly(fen) {
    const counted = plyOfFen(fen), changed = changedStartSquares(fen);
    return counted >= Math.ceil(changed / 2) ? counted : changed;
}

// A game leaves the opening for good after a few moves, so Maia-3 (92 MB) is let go this long after the last
// question it answered; a new game loads it again from disk.
const OPENING_IDLE_MS = 180000;

export async function createMaia2Engine(listen, selfElo, oppoElo) {
    const note = (msg) => listen(`info string ${msg}`);
    await loadVocabulary(note);
    const net = await useNet('/lib/engine/maia2', 'maia2-rapid.onnx', note);

    let opening = null, idle;   // Maia-3's net, loaded the first time an opening position is asked about
    async function openingNet() {
        if (opening) return opening;
        // a failed load is not kept, so the next question tries again
        opening = import('/src/offscreen/maia3.js').then(m => m.maia3Net(note)).catch(e => { opening = null; throw e; });
        await opening;
        // Say the load is over, at the END: an `info string` restarts the panel's stop-flush clock, and a
        // silent cached load would outlast STOP_FLUSH_MS and pair this answer with the next position.
        note('maia2 opening net ready');
        return opening;
    }

    function dropOpening() {
        clearTimeout(idle);
        opening?.then(maia3 => maia3.release()).catch(() => {});
        opening = null;
    }

    return onePassEngine({
        name: 'maia2', listen, elos: [selfElo, oppoElo],
        release() { net.release(); dropOpening(); },
        async predict(position) {
            const {board, legal, black, selfElo, oppoElo} = position;
            if (openingPly(board.fen()) < MAIA2_FIRST_PLY) {
                clearTimeout(idle);
                try { return await (await openingNet()).predict(position); }
                finally { idle = setTimeout(dropOpening, OPENING_IDLE_MS); }
            }
            const seen = (uci) => (black ? mirrorUci(uci) : uci);
            const view = black ? new self.Chess('chess', mirrorFen(board.fen())) : board;
            const boards = new ort.Tensor('float32', boardTensor(view), [1, MOVE_PLANES, 8, 8]);
            const bucket = (v) => new ort.Tensor('int64', BigInt64Array.from([BigInt(eloBucket(v))]), [1]);
            const out = await net.run({ boards, elo_self: bucket(selfElo), elo_oppo: bucket(oppoElo) });
            const logits = out.logits_maia.data;
            // The score is the position's, so it comes from both sides at one rating (the mean): the value head
            // takes both, and unequal ones mostly score the rating gap. Measured on White a bishop down: -231 cp
            // at 1500 v 1500 but -43 at 1900 v 1500 and +20 at 1900 v 1100.
            const mean = bucket(Math.round((selfElo + oppoElo) / 2));
            const value = eloBucket(selfElo) === eloBucket(oppoElo) ? out : await net.run({ boards, elo_self: mean, elo_oppo: mean });
            return {
                // the reference multiplies the logits with the legal mask: an illegal move stays in as a 0
                moves: rankMoves(legal, logits, uci => moveIdx.get(seen(uci)), logits.length - legal.filter(uci => moveIdx.has(seen(uci))).length),
                // side to move, which is what UCI wants: inference.py flips it to White's view, which here
                // read White a queen up as -4.62 with Black to move
                cp: winToCp(value.logits_value.data[0] / 2 + 0.5),
            };
        },
    });
}
