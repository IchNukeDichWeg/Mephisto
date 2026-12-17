// Maia-2: one model that takes BOTH ratings, yours and your opponent's. Mirrors maia2/inference.py
// exactly, since the reference defines what the net answers: Black to move is mirrored (the net only
// sees White to move), 18 input planes, and the legal mask MULTIPLIES the logits before a softmax over
// the whole vocabulary (not the same as masking with -inf, and deliberate).
import { fetchModel } from '/src/offscreen/model-fetch.js';
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import '/src/offscreen/ort-env.js';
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
    // Only a capturable ep square, as python-chess wrote it in training (chess.js prints it after every
    // double push; set that way, 9 of 107 positions changed their top move).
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

export async function createMaia2Engine(listen, initialSelf, initialOppo) {
    // Answers in the order asked: two gos straddling ply 10 could otherwise answer in reverse (the
    // opening net loads first), and the panel pairs answers with questions by order alone. Each go
    // waits for the previous bestmove, whichever net emits it, hence the wrapped callback.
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
    const session = await ort.InferenceSession.create(bytes);
    console.log(`[Maia-2] rapid model loaded (${bytes.length} bytes), onnxruntime ready`);

    let fen = null, moves = '', selfElo = initialSelf || 1500, oppoElo = initialOppo || 1500, multipv = 1;

    let opening = null;   // Maia-3, built the first time an opening position is asked about
    async function go(fen, moves) {
        const board = new Chess('chess', fen && fen !== 'startpos' ? fen : undefined);
        for (const uci of (moves || '').trim().split(/\s+/).filter(Boolean))
            board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        if (openingPly(board.fen()) < MAIA2_FIRST_PLY) {
            // the promise is kept, so two gos build one session; a failed one is not, so the next retries
            const loading = !opening;
            opening = opening || import('/src/offscreen/maia3.js').then(m => m.createMaia3Engine(listen, selfElo))
                .catch(e => { opening = null; throw e; });
            const net = await opening;
            // Say the load is over, at the END: an `info string` restarts the panel's stop-flush clock,
            // and a silent cached load would outlast STOP_FLUSH_MS and pair this answer with the next position.
            if (loading) note('maia2 opening net ready');
            net.uci(`setoption name SelfElo value ${selfElo}`);
            net.uci(`setoption name OppoElo value ${oppoElo}`);
            net.uci(`setoption name MultiPV value ${multipv}`);
            net.uci(`position fen ${board.fen()}`);
            net.uci('go');
            return;
        }
        const black = board.turn() === 'b';
        const view = black ? new Chess('chess', mirrorFen(board.fen())) : board;
        const legal = view.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''));
        if (!legal.length) { listen('bestmove (none)'); return; }
        const boards = new ort.Tensor('float32', boardTensor(view), [1, MOVE_PLANES, 8, 8]);
        const bucket = (v) => new ort.Tensor('int64', BigInt64Array.from([BigInt(eloBucket(v))]), [1]);
        const out = await session.run({ boards, elo_self: bucket(selfElo), elo_oppo: bucket(oppoElo) });
        const logits = out.logits_maia.data;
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
        // `legal` is in the mirrored frame for Black
        if (!scored.length) { listen(`bestmove ${black ? mirrorUci(legal[0]) : legal[0]}`); return; }
        scored.sort((a, b) => b[1] - a[1]);
        // Win probability for the side to move, which is what UCI wants: inference.py flips it to White's
        // view, which here read White a queen up as -4.62 with Black to move.
        // The score is the position's, so it comes from both sides at one rating (the mean): the value head
        // takes both, and unequal ones mostly score the rating gap. Measured on White a bishop down: -231 cp
        // at 1500 v 1500 but -43 at 1900 v 1500 and +20 at 1900 v 1100.
        const valueElo = Math.round((Number(selfElo) + Number(oppoElo)) / 2);
        const value = eloBucket(selfElo) === eloBucket(oppoElo) ? out.logits_value
            : (await session.run({ boards, elo_self: bucket(valueElo), elo_oppo: bucket(valueElo) })).logits_value;
        const win = Math.min(1, Math.max(0, Number(value.data[0]) / 2 + 0.5));
        const cp = Math.round(-Math.log10(1 / Math.min(0.9999, Math.max(0.0001, win)) - 1) * 400);
        for (let i = 0; i < Math.min(multipv, scored.length); i++)
            listen(`info depth 1 multipv ${i + 1} score cp ${cp} `
                + `maiaprob ${Math.round(scored[i][1] * 10000)} pv ${scored[i][0]}`);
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
                // SelfElo / OppoElo: the same option names Maia-3 takes
                const o = /name (MultiPV|SelfElo|OppoElo) value (\d+)/.exec(s);
                const v = o && Number(o[2]);
                if (o?.[1] === 'MultiPV') multipv = Math.max(1, v);
                if (o?.[1] === 'SelfElo') selfElo = v;
                if (o?.[1] === 'OppoElo') oppoElo = v;
                return;
            }
            if (s.startsWith('position')) {
                const m = /position (?:fen (.+?)|startpos)(?: moves (.*))?$/.exec(s);
                fen = m && m[1] ? m[1] : 'startpos';
                moves = (m && m[2]) || '';
                return;
            }
            // see maia.js: a failed pass still owes the panel a `bestmove`
            if (s.startsWith('go')) {
                const [f, m] = [fen, moves];
                served = served.then(() => new Promise((resolve) => {
                    answered = resolve;
                    go(f, m).catch((e) => { listen(`info string maia2 error ${e}`); listen('bestmove (none)'); });
                }));
            }
        },
        terminate() {
            try { session.release?.(); } catch (e) { /* */ }
            opening?.then(net => net.terminate()).catch(() => {});
        },
    };
}
