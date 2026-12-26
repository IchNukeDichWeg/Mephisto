// Maia-3 (Chessformer): one forward pass of a transformer conditioned on a raw Elo (600-2600), so
// strength is a live input. Verified byte-identical + 100% move-match vs CSSLab/maia3 (maia-prototype/maia3/).
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import { useNet } from '/src/offscreen/nets.js';
import { onePassEngine, mirrorUci, rankMoves, winToCp } from '/src/offscreen/one-pass.js';

// encoding replicates maia3/dataset.py + utils.py
const PIECE = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };
const HISTORY = 8, PIECE_CH = 12, TOKEN_DIM = HISTORY * PIECE_CH + 1; // 97

// (1,64,97) flat: the current position tokenized (mirrored square^56 + colour-swap for black),
// repeated over the 8 history slots, + a 0 clock channel. Matches use_uci_history=False default.
function encode(fen) {
    const [placement, turn] = fen.trim().split(/\s+/);
    const black = turn === 'b';
    const out = new Float32Array(64 * TOKEN_DIM);
    let rank = 7, file = 0;
    for (const ch of placement) {
        if (ch === '/') { rank--; file = 0; }
        else if (/\d/.test(ch)) file += +ch;
        else {
            const sq = rank * 8 + file++, sqM = black ? (sq ^ 56) : sq;
            const white = (ch === ch.toUpperCase()) !== black;
            for (let h = 0; h < HISTORY; h++) out[sqM * TOKEN_DIM + h * PIECE_CH + (white ? 0 : 6) + PIECE[ch.toLowerCase()]] = 1.0;
        }
    }
    return out;
}

// move vocab: every from->to square pair (4096) + white promotions (256) = 4352, exact order
function buildVocab() {
    const F = 'abcdefgh', name = (f, r) => F[f] + (r + 1), m = [];
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++)
        for (let tr = 0; tr < 8; tr++) for (let tf = 0; tf < 8; tf++) m.push(name(f, r) + name(tf, tr));
    for (const ff of F) for (const tt of F) for (const p of 'qrbn') m.push(`${ff}7${tt}8${p}`);
    return m;
}
const MOVE_TO_IDX = new Map(buildVocab().map((m, i) => [m, i]));

function wdlToWin([loss, draw, win]) {   // logits, side to move -> expected score
    const top = Math.max(loss, draw, win);
    const [l, d, w] = [loss, draw, win].map(v => Math.exp(v - top));
    return (w + d / 2) / (l + d + w);
}

// The net without the UCI side: Maia-2 takes its openings from here too.
export async function maia3Net(note) {
    const net = await useNet('/lib/engine/maia3', 'maia3-23m.onnx', note);
    return {release: net.release, async predict({board, legal, black, selfElo, oppoElo}) {
        const tokens = new ort.Tensor('float32', encode(board.fen()), [1, 64, TOKEN_DIM]);
        const elo = (v) => new ort.Tensor('int64', BigInt64Array.from([BigInt(v)]), [1]);
        const out = await net.run({ tokens, self_elo: elo(selfElo), oppo_elo: elo(oppoElo) });
        // The score is the position's, so it comes from both sides at one rating (the mean): the value head
        // takes both, and unequal ones mostly score the rating gap. Measured at the start position:
        // +19 cp at 1500 v 1500 but +273 at 1900 v 1500, drawn on the site bar as White +2.7. The extra pass
        // only runs when the ratings differ (Maia-2's opening hand-off): about 45 -> 90 ms a position.
        const mean = elo(Math.round((selfElo + oppoElo) / 2));
        const value = selfElo === oppoElo ? out : await net.run({ tokens, self_elo: mean, oppo_elo: mean });
        return {
            moves: rankMoves(legal, out.move_logits.data, uci => MOVE_TO_IDX.get(black ? mirrorUci(uci) : uci)),
            cp: winToCp(wdlToWin(value.value_logits.data)),
        };
    }};
}

export async function createMaia3Engine(listen, elo) {
    const net = await maia3Net((msg) => listen(`info string ${msg}`));
    return onePassEngine({name: 'maia3', listen, elos: [elo, elo], ...net});
}
