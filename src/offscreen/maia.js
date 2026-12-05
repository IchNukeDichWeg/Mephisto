// Maia engine for the offscreen host: a UCI-speaking adapter that runs ONE onnxruntime-web forward
// pass of an lc0 Maia net (no lc0, no search). Same {uci, listen, onError, terminate} interface as
// the Stockfish engines, so popup.js drives it identically. Encoding/decoding verified against lc0
// itself at 99.6% move-match (see maia-prototype/STATUS.md). Loaded via dynamic import from
// offscreen.js. Uses the global `self.Chess` (repo chess.js, loaded in offscreen.html) for legal
// moves + history replay.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import { fetchModel } from '/src/offscreen/model-fetch.js';
// ort env (threads, wasm paths) is configured ONCE in ort-env.js, shared by every session
// creator so the thread count cannot depend on which module happened to load first.
import {readyEnv} from '/src/offscreen/ort-env.js';

// ---- lc0 canonical 1858 policy index (harvested from lc0; ships as JSON) -----------------------
let moveToIdx = null;
async function loadTable(note) {
    if (moveToIdx) return;
    const arr = JSON.parse(new TextDecoder().decode(
        await fetchModel('/lib/engine/maia', 'lc0_policy_index.json', note)));
    // The harvested table reads 'b7b8n' at 1428, where lc0 has plain b7b8: as shipped, Rb7-b8 (Rb2-b1
    // for Black) had no slot and was never scored, even as the net's top move (audit 3.1.331 MAIA-2).
    moveToIdx = new Map(arr.map((m, i) => [m === 'b7b8n' ? 'b7b8' : m, i]).filter(([m]) => m));
}

// ---- input encoding: lc0 classic 112-plane (verified) ------------------------------------------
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
        // plane +12: this position occurred before, as lc0's encoder fills it. Left 0, the nets
        // played a different move than lc0 near a repetition (audit 3.1.333 MAIA-1).
        if (pos.rep) out.fill(1.0, base + 12 * PLANE, base + 13 * PLANE);
    }
    const { K, Q, k, q } = cur.castle;   // planes 0-3: our O-O-O, our O-O, their O-O-O, their O-O
    if (black ? q : Q) fillPlane(out, 0, 1); if (black ? k : K) fillPlane(out, 1, 1);
    if (black ? Q : q) fillPlane(out, 2, 1); if (black ? K : k) fillPlane(out, 3, 1);
    if (black) fillPlane(out, 4, 1);
    fillPlane(out, 5, cur.rule50);
    fillPlane(out, 7, 1);
    return out;
}

// ---- decoding (verified) -----------------------------------------------------------------------
const CASTLE = { e1g1: 'e1h1', e1c1: 'e1a1', e8g8: 'e8h8', e8c8: 'e8a8' }; // lc0 = king-to-rook
// ONLY THE KING'S CASTLING is written king-to-rook in lc0. A rook or queen going e1-c1 keeps its own
// e1c1 slot, and mapping it by its squares alone read the e1a1 rook slot instead: Maia-1500 played
// a3a4 (29.0%) where the net gave Re1-c1 46.1% (audit 3.1.331 MAIA-1). `castles` holds the UCIs
// chess.js flagged k/q; the map runs before the flip so a black castle lands on e1h1/e1a1.
function toPerspUci(uci, black, castle) {
    if (castle) uci = CASTLE[uci] || uci;
    const flip = (s) => black ? s[0] + (9 - +s[1]) : s;
    // lc0 writes a knight promotion as the plain from-to move (only q/r/b carry a letter), so a7a8n
    // had no slot and was never a candidate (audit 3.1.331 MAIA-2)
    return flip(uci.slice(0, 2)) + flip(uci.slice(2, 4)) + (uci[4] && uci[4] !== 'n' ? uci[4] : '');
}
// Rank every legal move by the net's policy (softmax over the legal subset). Returns
// [[uci, prob], ...] best-first -- the top is the move to play; the rest are the multi-PV candidates.
function scoreMoves(logits, legalUcis, black, castles) {
    const scored = [];
    for (const uci of legalUcis) {
        const idx = moveToIdx.get(toPerspUci(uci, black, castles.has(uci)));
        if (idx !== undefined) scored.push([uci, logits[idx]]);
    }
    if (!scored.length) return [[legalUcis[0], 1]];
    const mx = Math.max(...scored.map(s => s[1]));
    let sum = 0; for (const s of scored) sum += (s[1] = Math.exp(s[1] - mx));
    for (const s of scored) s[1] /= sum;
    scored.sort((a, b) => b[1] - a[1]);
    return scored;
}
function valueToCp(wdl) {
    let win = (Array.isArray(wdl) && wdl.length === 3) ? wdl[0] + wdl[1] / 2 : (wdl[0] + 1) / 2;
    win = Math.min(0.9999, Math.max(0.0001, win));
    return Math.round(-Math.log10(1 / win - 1) * 400);
}

// ---- the UCI adapter ---------------------------------------------------------------------------
// `net` names the weights: Maia passes a rating band, anything else an lc0 net of its own. The
// runner never cared which -- 112 planes in, 1858 policy logits and a WDL head out.
export async function createMaiaEngine(level, listen, net = null) {
    // A download is progress, not silence: the panel already shows `info string` lines, and the
    // first run of an update-only install is where the weights actually arrive.
    const note = (msg) => { try { listen(`info string ${msg}`); } catch (e) { /* no listener yet */ } };
    await loadTable(note);
    const Chess = self.Chess;
    // fetch the net bytes ourselves (like fetchNnue) and hand ort the buffer -- more robust than
    // letting ort fetch a URL from inside the offscreen doc, and matches the rest of the host.
    const dir = net ? net.dir : '/lib/engine/maia';
    const file = net ? net.file : `maia-${level}.onnx`;
    const bytes = new Uint8Array(await fetchModel(dir, file, note));
    // ort-env.js:42 states the contract: EVERY session creator must await this first, because
    // onnxruntime fixes its thread count at the FIRST InferenceSession.create in the document. Without
    // it, a Maia engine opened before the first screen read pinned the recogniser at the default
    // two threads for the life of the document, silently -- the exact failure ort-env.js was
    // written to close (measured 1109ms -> 620ms).
    await readyEnv();
    const session = await ort.InferenceSession.create(bytes);
    console.log(`[lc0 net] ${file} loaded (${bytes.length} bytes), onnxruntime ready`);

    let history = [], legalUcis = [], castles = new Set(), black = false, multipv = 1;

    function setPosition(fen, moves) {
        const chess = new Chess('chess', fen || undefined);
        // chess.js prints the en-passant square after EVERY double push, capturable or not, so 1.e4
        // keyed as '... b KQkq e3' and the same position after 1.e4 Nf6 2.Nf3 Ng8 3.Ng1 as '... -':
        // the repeat went unmarked. The key keeps the square only when an ep capture is legal, the
        // rule maia2.js applies for its ep plane (audit 3.1.337 MAIA-1).
        const repKey = () => {
            const p = chess.fen().split(' ').slice(0, 4);
            if (p[3] !== '-' && !chess.moves({ verbose: true }).some(m => m.flags.includes('e'))) p[3] = '-';
            return p.join(' ');
        };
        const fens = [chess.fen()], keys = [repKey()];
        for (const uci of (moves || '').split(/\s+/).filter(Boolean)) {
            chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
            fens.push(chess.fen()); keys.push(repKey());
        }
        // A GAME THAT STARTS FROM A POSITION HAS NO PAST, and an lc0-format net reads an empty past as
        // "this is the first move of a game": seven of the eight history slots stayed zero, and a
        // quiet middlegame came out as g4 at -6.31 (Maia-1 2200) where the same position reached by
        // moves gave Bf4 at +0.03. lc0's own answer is to fill the missing past with the oldest
        // position it has, so do that -- but only for a game that did not begin at the start array,
        // because real games DO begin with an empty past and the nets were trained on that.
        // Repetitions over the whole game, compared as lc0 does: placement, side to move, castling
        // and a capturable en-passant square (repKey above). The copies padded in below are not repetitions.
        const seen = new Map();
        const reps = keys.map((k) => {
            const n = seen.get(k) || 0;
            seen.set(k, n + 1);
            return n >= 1;
        });
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
        if (fens[0].split(' ')[0] !== START) while (fens.length < 8) { fens.unshift(fens[0]); reps.unshift(false); }
        history = fens.map((f, i) => ({...parseFen(f), rep: reps[i]})).reverse();
        black = history[0].stm === 'b';
        const legal = chess.moves({ verbose: true });
        legalUcis = legal.map(m => m.from + m.to + (m.promotion || ''));
        castles = new Set(legal.filter(m => /[kq]/.test(m.flags)).map(m => m.from + m.to));
    }

    async function go() {
        // THE POSITION IS READ ONCE, before the await. A `position` handled while session.run is
        // pending (the load flush sends [position X, go, stop, position Y, go] in one loop) replaced
        // legalUcis/black/castles, so go#1 ranked Y's legal moves with X's logits: startpos answered
        // `bestmove e7e5`, a move legal in Y that no re-sync check can catch (audit 3.1.335 MAIA-1).
        const legal = legalUcis, blk = black, cs = castles, lines = multipv;
        if (!legal.length) { listen('bestmove (none)'); return; }
        const t0 = performance.now();
        const out = await session.run({ '/input/planes': new ort.Tensor('float32', encode(history.slice(0, 8)), [1, 112, 8, 8]) });
        const scored = scoreMoves(out['/output/policy'].data, legal, blk, cs);
        const cp = valueToCp(Array.from(out['/output/wdl'].data)); // one position eval (same for every line)
        // Emit one info line per requested line, ranked by human-likelihood. The multipv field is
        // REQUIRED: without it the panel's activeLines goes NaN and no arrows draw. BEST-FIRST
        // (multipv 1 first): the panel resets last_eval.lines when it sees multipv 1, so it must
        // arrive before lines 2..N or they get wiped (which left only one arrow/line showing).
        // THE PROBABILITY IS THE ANSWER, and it used to be thrown away here: every line carried the
        // same position eval, so only the ORDER of the moves survived and anything downstream had to
        // invent numbers from the rank. `maiaprob` is in ten-thousandths, and it goes BEFORE `pv`
        // because parseInfo takes everything after `pv` as the line.
        const n = Math.min(lines, scored.length);
        for (let i = 0; i < n; i++)
            listen(`info depth 1 multipv ${i + 1} score cp ${cp} `
                 + `maiaprob ${Math.round(scored[i][1] * 10000)} pv ${scored[i][0]}`);
        console.log(`[Maia] ${net ? file : `level ${level}`} played ${scored[0][0]} (${(scored[0][1] * 100).toFixed(1)}%) - net pass ${(performance.now() - t0).toFixed(1)}ms`);
        listen(`bestmove ${scored[0][0]}`);
    }

    return {
        uci(line) {
            line = line.trim();
            if (line === 'uci') { listen('id name Maia'); listen('uciok'); }
            else if (line === 'isready') listen('readyok');
            else if (line.startsWith('setoption')) {
                const m = /name\s+MultiPV\s+value\s+(\d+)/i.exec(line);
                if (m) multipv = Math.max(1, parseInt(m[1]) || 1);
            }
            else if (line.startsWith('position')) {
                const fenM = /position\s+fen\s+(.+?)(?:\s+moves\s+(.*))?$/.exec(line);
                const startM = /position\s+startpos(?:\s+moves\s+(.*))?$/.exec(line);
                if (fenM) setPosition(fenM[1], fenM[2]);
                else if (startM) setPosition(null, startM[1]);
            }
            // A FAILED PASS STILL OWES THE PANEL A TERMINAL FRAME. Without the `bestmove`, the
            // panel's owed-frame accounting never closes and it sits on "calculating" for the life
            // of the tab -- and the silence watchdog stands down, because `isready` is answered from
            // a local `if` whether or not the ONNX session is usable.
            else if (line.startsWith('go')) go().catch((e) => {
                listen(`info string maia error ${e}`);   // `${e}` not `e.message`: a non-Error throw reads "undefined"
                listen('bestmove (none)');
            });
            // ucinewgame/stop/quit: no-ops (single pass, no search state)
        },
        terminate() { try { session.release?.(); } catch (e) { /* */ } },
    };
}
