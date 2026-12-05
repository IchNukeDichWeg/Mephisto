import { fetchModel } from '/src/offscreen/model-fetch.js';
// onnxruntime is a MODULE here, not a page global: every other adapter imports it and so must this
// one. Without these two lines `ort` is simply undefined and the engine never loads -- and the node
// verification could not catch it, because that harness hands the module an `ort` of its own.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
// the ort env (threads, wasm paths) is configured ONCE, shared by every session
import {readyEnv} from '/src/offscreen/ort-env.js';
// Maia-2: ONE model that takes BOTH ratings -- yours and your opponent's -- and answers the same
// position differently depending on who is playing it against whom. That is the gap between Maia-1
// (pick a band) and Maia-3 (one slider): here the opponent is part of the question.
//
// Everything below mirrors maia2's own inference (`maia2/inference.py`) rather than improving on it,
// because the reference IS the definition of what this net answers:
//   - black to move: the BOARD IS MIRRORED and the chosen move mirrored back. The net only ever
//     sees white to move, from white's side.
//   - the input is 18 planes: 12 piece planes, a turn plane, 4 castling planes, 1 en-passant plane.
//   - the legal mask MULTIPLIES the logits and the softmax is taken over the whole vocabulary. That
//     is not the same as masking with -inf, and copying it is deliberate: it is what the model's own
//     numbers mean.
//   - the value head is `(v / 2 + 0.5)` clamped to [0,1], kept for the side to move and NOT flipped
//     (see go(); inference.py flips it to White's view, which would be wrong for UCI).
const MOVE_PLANES = 18;
let TABLES = null;   // {moves: [...1880 uci], moveIdx: Map, eloDict: {...}}

async function loadTables(note) {
    if (TABLES) return TABLES;
    const raw = JSON.parse(new TextDecoder().decode(
        await fetchModel('/lib/engine/maia2', 'maia2-tables.json', note)));
    TABLES = { moves: raw.moves, moveIdx: new Map(raw.moves.map((m, i) => [m, i])), eloDict: raw.elo_dict };
    return TABLES;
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
    // ONLY A CAPTURABLE SQUARE, as in training: the positions came from python-chess board.fen(), which
    // writes the en-passant square only when a legal capture exists, while chess.js prints it after
    // every double push. After a4 or ...c5 the net read a plane it never saw set that way, and 9 of
    // 107 such positions changed their top move (audit 3.1.331 MAIA-3).
    if (parts[3] && parts[3] !== '-' && chess.moves({ verbose: true }).some(m => m.flags.includes('e'))) {
        const ep = (Number(parts[3][1]) - 1) * 8 + files.indexOf(parts[3][0]);
        out[17 * 64 + ep] = 1;
    }
    return out;
}

// a1<->a8: the same mirror python-chess applies
const flipRank = (sq) => sq[0] + (9 - Number(sq[1]));
const swapCase = (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
export function mirrorUci(uci) {
    return flipRank(uci.slice(0, 2)) + flipRank(uci.slice(2, 4)) + (uci[4] || '');
}

// THE OPENING IS NOT MAIA-2'S. Its training skipped every position before ply 10 (maia2/main.py
// process_per_game: `if i >= cfg.first_n_moves`, i = the ply index, first_n_moves: 10 in every
// shipped config), so from the start position it answered 1.Nf3/Nc3/Na3/Nh3 -- a net asked about
// positions it never saw (3.1.321 audit F2). Those plies go to Maia-3 at the same two ratings: one
// continuous 600-2600 scale, trained on openings, and it takes the opponent's rating too.
export const MAIA2_FIRST_PLY = 10;
export function plyOfFen(fen) {
    const [, stm, , , , full] = String(fen).split(' ');
    const n = Math.max(1, parseInt(full, 10) || 1);
    return 2 * (n - 1) + (stm === 'b' ? 1 : 0);
}

export async function createMaia2Engine(listen, initialSelf, initialOppo) {
    // ANSWERS IN THE ORDER ASKED. An opening position waits for the Maia-3 net to load while a ply-10+
    // one runs this session at once, so two gos straddling ply 10 answered in reverse -- and both of
    // the panel's clients pair answers with questions by order alone (the main one through its owed
    // stops, the premove client by count), so each took the other's move (audit 3.1.329 ENGINE-5 /
    // PLAY-2). Every go therefore waits for the previous one's bestmove, whichever net emits it: the
    // opening net reports through this same callback, which is why it is wrapped here.
    let answered = null;
    const emit = listen;
    listen = (line) => {
        emit(line);
        if (/^bestmove\b/.test(line || '') && answered) { const done = answered; answered = null; done(); }
    };
    let served = Promise.resolve();
    const note = (msg) => { try { listen(`info string ${msg}`); } catch (e) { /* no listener yet */ } };
    const tables = await loadTables(note);
    const Chess = self.Chess;
    const bytes = new Uint8Array(await fetchModel('/lib/engine/maia2', 'maia2-rapid.onnx', note));
    await readyEnv();   // see maia.js: the thread budget must land before the FIRST session is created
    const session = await ort.InferenceSession.create(bytes);
    console.log(`[Maia-2] rapid model loaded (${bytes.length} bytes), onnxruntime ready`);

    let fen = null, moves = '', selfElo = initialSelf || 1500, oppoElo = initialOppo || 1500, multipv = 1;

    function position(startFen, moveList) {
        const chess = new Chess('chess', startFen && startFen !== 'startpos' ? startFen : undefined);
        for (const uci of (moveList || '').trim().split(/\s+/).filter(Boolean)) {
            chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        }
        return chess;
    }

    let opening = null;   // Maia-3, built the first time an opening position is asked about
    // the position is the one set when the go ARRIVED, not when its turn comes (see `served`)
    async function go(fen, moves) {
        const board = position(fen, moves);
        if (plyOfFen(board.fen()) < MAIA2_FIRST_PLY) {
            // The promise is what is kept: two gos during the first load built two sessions, and only
            // the last was ever released. A failed load is not kept: a rejected promise answered every
            // later opening position with "could not answer" until the engine was rebuilt (audit
            // 3.1.328 ENGINE-3).
            const loading = !opening;
            opening = opening || import('/src/offscreen/maia3.js').then(m => m.createMaia3Engine(listen, selfElo))
                .catch(e => { opening = null; throw e; });
            const net = await opening;
            // SAY THE LOAD IS OVER. It runs inside this go, after 'ready', and a cached net loads with
            // no `info string` at all, so a stop the panel charged during it was older than
            // STOP_FLUSH_MS when this go's answer came, written off, and this go's line and bestmove
            // taken for the new position's (audit 3.1.330 ENGINEA-5). Every `info string` restarts
            // the panel's flush clock while a stop is owed, so the answer right behind this one pays
            // the stop. Sent at the END: a note at the start lands before the stop it has to cover.
            if (loading) note('maia2 opening net ready');
            net.uci(`setoption name SelfElo value ${selfElo}`);
            net.uci(`setoption name OppoElo value ${oppoElo}`);
            net.uci(`setoption name MultiPV value ${multipv}`);
            net.uci(`position fen ${board.fen()}`);
            net.uci('go');
            return;
        }
        const black = board.turn() === 'b';
        // the net only ever sees white to move: mirror the position, and mirror the answer back
        const view = black ? new Chess('chess', mirrorFen(board.fen())) : board;
        const legal = view.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''));
        if (!legal.length) { listen('bestmove (none)'); return; }
        const out = await session.run({
            boards: new ort.Tensor('float32', boardTensor(view), [1, MOVE_PLANES, 8, 8]),
            elo_self: new ort.Tensor('int64', BigInt64Array.from([BigInt(eloBucket(selfElo))]), [1]),
            elo_oppo: new ort.Tensor('int64', BigInt64Array.from([BigInt(eloBucket(oppoElo))]), [1]),
        });
        const logits = out.logits_maia.data;
        // the reference multiplies by the mask and softmaxes the WHOLE vocabulary -- see the note above
        const masked = new Float64Array(logits.length);
        for (const uci of legal) {
            const i = tables.moveIdx.get(uci);
            if (i !== undefined) masked[i] = logits[i];
        }
        const mx = masked.reduce((a, v) => (v > a ? v : a), -Infinity);
        const exp = masked.map(v => Math.exp(v - mx));
        const sum = exp.reduce((a, v) => a + v, 0);
        const scored = [];
        for (const uci of legal) {
            const i = tables.moveIdx.get(uci);
            if (i !== undefined) scored.push([black ? mirrorUci(uci) : uci, exp[i] / sum]);
        }
        // `legal` is in the mirrored frame for Black, like every scored move above: unmirrored it named
        // a2a3 for Black (audit 3.1.337 MAIA-2). maia3.js needs no mirror, its `legal` is the real board's.
        if (!scored.length) { listen(`bestmove ${black ? mirrorUci(legal[0]) : legal[0]}`); return; }
        scored.sort((a, b) => b[1] - a[1]);
        // the value head is the net's own win probability for the side to move (the board it saw is
        // mirrored for Black). That is what UCI wants: `score cp` is from the side to move and every
        // consumer flips it for Black itself. inference.py flips it to White's view because it reports
        // to a person; doing the same here read White a queen up as -4.62 with Black to move.
        const win = Math.min(1, Math.max(0, Number(out.logits_value.data[0]) / 2 + 0.5));
        const cp = Math.round(-Math.log10(1 / Math.min(0.9999, Math.max(0.0001, win)) - 1) * 400);
        const n = Math.min(multipv, scored.length);
        for (let i = 0; i < n; i++) {
            listen(`info depth 1 multipv ${i + 1} score cp ${cp} `
                + `maiaprob ${Math.round(scored[i][1] * 10000)} pv ${scored[i][0]}`);
        }
        listen(`bestmove ${scored[0][0]}`);
    }

    // python-chess's board.mirror() in FEN terms: flip the ranks, swap the colours, swap castling.
    function mirrorFen(f) {
        const [placement, stm, castle, ep, half, full] = f.split(' ');
        const swapped = placement.split('/').reverse().join('/').replace(/[a-zA-Z]/g, swapCase);
        const castleSwap = castle === '-' ? '-' : castle.split('').map(swapCase).sort().join('');
        const epSwap = ep === '-' ? '-' : flipRank(ep);
        return [swapped, stm === 'w' ? 'b' : 'w', castleSwap, epSwap, half, full].join(' ');
    }

    return {
        uci(line) {
            const s = (line || '').trim();
            if (s === 'uci') { listen('id name Mephisto Maia-2'); listen('uciok'); return; }
            if (s === 'isready') { listen('readyok'); return; }
            if (s.startsWith('setoption')) {
                const mv = /name MultiPV value (\d+)/.exec(s);
                if (mv) multipv = Math.max(1, Number(mv[1]));
                // SelfElo / OppoElo: the same option names Maia-3 already takes, so the panel has
                // one convention for "tell the net who is playing" rather than two.
                const es = /name SelfElo value (\d+)/.exec(s);
                if (es) selfElo = Number(es[1]);
                const eo = /name OppoElo value (\d+)/.exec(s);
                if (eo) oppoElo = Number(eo[1]);
                return;
            }
            if (s.startsWith('position')) {
                const m = /position (?:fen (.+?)|startpos)(?: moves (.*))?$/.exec(s);
                fen = m && m[1] ? m[1] : 'startpos';
                moves = (m && m[2]) || '';
                return;
            }
            // see maia.js: a failed pass still owes the panel a terminal frame, or the search never
            // closes and the watchdog stands down on the locally-answered `isready`. `${e}` rather
            // than `e.message`, matching its siblings: a non-Error throw read "failed: undefined".
            if (s.startsWith('go')) {
                const [f, m] = [fen, moves];
                served = served.then(() => new Promise((resolve) => {
                    answered = resolve;
                    go(f, m).catch((e) => { listen(`info string maia2 error ${e}`); listen('bestmove (none)'); });
                }));
                return;
            }
            if (s === 'stop' || s === 'quit') return;   // one forward pass: there is nothing to stop
        },
        // disposeClient/abandon in offscreen.js both call this behind `engine.terminate &&`, so its
        // absence here was a SILENT no-op: the ONNX session (and its wasm arena) leaked on every
        // switch away from Maia-2. Same body as maia.js/maia3.js.
        terminate() {
            try { session.release?.(); } catch (e) { /* */ }
            opening?.then(net => net.terminate()).catch(() => {});
        },
    };
}
