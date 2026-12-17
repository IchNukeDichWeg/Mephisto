// Maia-3 (Chessformer): one forward pass of a transformer conditioned on a raw Elo (600-2600), so
// strength is a live input. Verified byte-identical + 100% move-match vs CSSLab/maia3 (maia-prototype/maia3/).
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import '/src/offscreen/ort-env.js';
import { fetchModel } from '/src/offscreen/model-fetch.js';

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
const flipRank = (sq) => sq[0] + (9 - +sq[1]);
const mirrorMove = (u) => flipRank(u.slice(0, 2)) + flipRank(u.slice(2, 4)) + (u[4] || '');

function wdlToCp(wdl) {                    // [loss, draw, win] logits (side to move) -> centipawns
    const m = Math.max(...wdl), e = wdl.map(v => Math.exp(v - m)), s = e[0] + e[1] + e[2];
    let win = (e[2] + e[1] / 2) / s;
    win = Math.min(0.9999, Math.max(0.0001, win));
    return Math.round(-Math.log10(1 / win - 1) * 400);
}

export async function createMaia3Engine(listen, initialElo) {
    const note = (msg) => { try { listen(`info string ${msg}`); } catch (e) { /* no listener yet */ } };
    const bytes = new Uint8Array(await fetchModel('/lib/engine/maia3', 'maia3-23m.onnx', note));
    const session = await ort.InferenceSession.create(bytes);
    console.log(`[Maia-3] 23M model loaded (${bytes.length} bytes), onnxruntime ready`);

    let fen = null, moves = '', selfElo = initialElo || 1500, oppoElo = initialElo || 1500, multipv = 1;

    async function go() {
        const chess = new self.Chess('chess', fen || undefined);
        for (const u of moves.split(/\s+/).filter(Boolean))
            chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
        const cur = chess.fen();
        const legal = chess.moves({ verbose: true }).map(mv => mv.from + mv.to + (mv.promotion || ''));
        if (!legal.length) { listen('bestmove (none)'); return; }
        const black = cur.split(' ')[1] === 'b';
        const t0 = performance.now();
        const tokens = new ort.Tensor('float32', encode(cur), [1, 64, TOKEN_DIM]);
        const elo = (v) => new ort.Tensor('int64', BigInt64Array.from([BigInt(v)]), [1]);
        const out = await session.run({ tokens, self_elo: elo(selfElo), oppo_elo: elo(oppoElo) });
        const logits = out.move_logits.data;
        const scored = [];
        for (const u of legal) {
            const idx = MOVE_TO_IDX.get(black ? mirrorMove(u) : u);
            if (idx !== undefined) scored.push([u, logits[idx]]);
        }
        // unreachable today (every legal move is in the vocab), but an empty list would emit no bestmove
        if (!scored.length) { listen(`bestmove ${legal[0]}`); return; }
        const mx = Math.max(...scored.map(s => s[1]));
        let sum = 0; for (const s of scored) { s[2] = Math.exp(s[1] - mx); sum += s[2]; }
        for (const s of scored) s[2] /= sum;
        scored.sort((a, b) => b[2] - a[2]);
        // The score is the position's, so it comes from both sides at one rating (the mean): the value head
        // takes both, and unequal ones mostly score the rating gap. Measured at the start position:
        // +19 cp at 1500 v 1500 but +273 at 1900 v 1500, drawn on the site bar as White +2.7. The extra pass
        // only runs when the ratings differ (Maia-2's opening hand-off): about 45 -> 90 ms a position.
        const valueElo = Math.round((selfElo + oppoElo) / 2);
        const value = selfElo === oppoElo ? out.value_logits
            : (await session.run({ tokens, self_elo: elo(valueElo), oppo_elo: elo(valueElo) })).value_logits;
        const cp = wdlToCp(Array.from(value.data));
        // best-first, maiaprob before pv: see maia.js
        for (let i = 0; i < Math.min(multipv, scored.length); i++)
            listen(`info depth 1 multipv ${i + 1} score cp ${cp} maiaprob ${Math.round(scored[i][2] * 10000)} pv ${scored[i][0]}`);
        console.log(`[Maia-3] elo ${selfElo} played ${scored[0][0]} (${(scored[0][2] * 100).toFixed(1)}%) - ${(performance.now() - t0).toFixed(1)}ms`);
        listen(`bestmove ${scored[0][0]}`);
    }

    return {
        uci(line) {
            line = line.trim();
            if (line === 'uci') { listen('id name Maia-3'); listen('uciok'); }
            else if (line === 'isready') listen('readyok');
            else if (line.startsWith('setoption')) {
                const m = /name\s+(\S+)\s+value\s+(\S+)/i.exec(line);
                if (m) {
                    const k = m[1].toLowerCase(), v = parseInt(m[2]);
                    if (k === 'selfelo' && v) selfElo = v;
                    else if (k === 'oppoelo' && v) oppoElo = v;
                    else if (k === 'multipv' && v) multipv = v;
                }
            }
            else if (line.startsWith('position')) {
                const m = /position\s+(?:fen\s+(.+?)|startpos)(?:\s+moves\s+(.*))?$/.exec(line);
                if (m) { fen = m[1] || null; moves = m[2] || ''; }
            }
            // see maia.js: a failed pass still owes the panel a `bestmove`
            else if (line.startsWith('go')) go().catch((e) => {
                listen(`info string maia3 error ${e}`);
                listen('bestmove (none)');
            });
        },
        terminate() { try { session.release?.(); } catch (e) { /* */ } },
    };
}
