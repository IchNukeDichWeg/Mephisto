import { fetchModel } from '/src/offscreen/model-fetch.js';
// Screenshot -> FEN. Runs the two board-recognition models (see lib/engine/vision/README.md) in the
// OFFSCREEN document, because that is where onnxruntime-web already lives for Maia and where an
// extension-origin fetch of the .onnx bytes is allowed.
//
// Pipeline: a captured tab image comes in as a data URI.
//   1. bbox model (512x512) -> a board mask -> the tightest box around it
//   2. crop that box, resize to 256x256, position model -> [64,13] logits
//   3. argmax per square -> FEN placement
// A caller-supplied crop skips step 1 (that's the drag-to-select fallback), and the corner-label
// orientation check with it: a drag is not tight to the board.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';

// ort env (threads, wasm paths) is configured ONCE in ort-env.js, shared by every session
// creator so the thread count cannot depend on which module happened to load first.
import {readyEnv} from '/src/offscreen/ort-env.js';

const SYMS = ['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']; // upstream src/games.py order
const EMPTY = 12;      // the 13th channel is "empty"
const BBOX_SIZE = 512; // what the detector was trained at
const BOARD_SIZE = 256; // 8 tiles x 32px -- the position model asserts this exactly

let bboxSession = null, posSession = null;

// The two vision models are 12MB and 59MB and live under lib/engine, so an update-only install has
// neither -- screen reading looked broken rather than un-downloaded. Same fetch as the Maia nets:
// bundled first, downloaded once and cached otherwise.
// Progress goes to the console AND to the panel that asked (set per read in recognize): a first read
// on a slim install downloads ~75 MB, and with the notes only in this document's console the panel
// showed nothing for all of it (audit 3.1.330 ENGINEB-3).
// EVERY READ WAITING ON THE LOAD HEARS IT. One module-level listener sent all of it to whichever read
// asked last, so with two tabs reading during the first download the first tab's panel went silent
// (audit 3.1.330 follow-up L9). Each read is in the set only while it waits for the models.
const readNotes = new Set();
async function session(file) {
    return ort.InferenceSession.create(
        new Uint8Array(await fetchModel('/lib/engine/vision', file, (m) => {
            console.log(`[vision] ${m}`);
            for (const f of readNotes) { try { f(m); } catch (e) { /* one panel's fault */ } }
        })));
}

// One promise for every caller. The session checks ran before the awaits, so a second read started
// during the first one's load (Read Position pressed again, or a Follow read overlapping it) built a
// second pair and overwrote the first without release(), ~75 MB left in the wasm heap (audit 3.1.330
// ENGINEB-4). Reset on failure, so the next read retries whatever did not load.
let sessionsReady = null;
function ready() {
    sessionsReady ??= (async () => {
        await readyEnv();   // the thread budget must be in place BEFORE the first session is created
        if (!bboxSession) bboxSession = await session('bbox.onnx');
        if (!posSession) posSession = await session('position.onnx');
    })().catch(e => { sessionsReady = null; throw e; });
    return sessionsReady;
}

// plain RGB 0..1 in NCHW -- upstream does NOT apply ImageNet mean/std, and adding it silently
// degrades accuracy, so this matches the reference exactly
function toTensor(canvas) {
    const {width: w, height: h} = canvas;
    const d = canvas.getContext('2d', {willReadFrequently: true}).getImageData(0, 0, w, h).data;
    const out = new Float32Array(3 * w * h);
    const plane = w * h;
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        out[p] = d[i] / 255;
        out[plane + p] = d[i + 1] / 255;
        out[2 * plane + p] = d[i + 2] / 255;
    }
    return new ort.Tensor('float32', out, [1, 3, h, w]);
}

function draw(bitmap, w, h, sx, sy, sw, sh) {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d', {willReadFrequently: true});
    if (sw === undefined) ctx.drawImage(bitmap, 0, 0, w, h);
    else ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
    return c;
}

// mask -> the tightest box containing the confident pixels, mapped back to source pixels
async function detectBoard(bitmap) {
    const t = toTensor(draw(bitmap, BBOX_SIZE, BBOX_SIZE));
    const out = await bboxSession.run({[bboxSession.inputNames[0]]: t});
    const mask = out[bboxSession.outputNames[0]].data; // [1,1,512,512] raw logits
    let x0 = BBOX_SIZE, y0 = BBOX_SIZE, x1 = -1, y1 = -1, hits = 0;
    for (let y = 0; y < BBOX_SIZE; y++) {
        for (let x = 0; x < BBOX_SIZE; x++) {
            if (mask[y * BBOX_SIZE + x] > 0) { // logit > 0 == board
                hits++;
                if (x < x0) x0 = x; if (x > x1) x1 = x;
                if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
        }
    }
    // too few pixels to be a board -> tell the caller to ask for a manual selection instead of
    // returning a confident-looking crop of nothing
    if (hits < 0.01 * BBOX_SIZE * BBOX_SIZE || x1 <= x0 || y1 <= y0) return null;
    const fx = bitmap.width / BBOX_SIZE, fy = bitmap.height / BBOX_SIZE;
    return {x: x0 * fx, y: y0 * fy, w: (x1 - x0 + 1) * fx, h: (y1 - y0 + 1) * fy,
            coverage: hits / (BBOX_SIZE * BBOX_SIZE)};
}

// How many of the least-certain squares to report back. The point is to name the squares worth a
// second look, not to dump 64 numbers.
const LOW_CONFIDENCE_REPORT = 3;
const LOW_CONFIDENCE_MAX = 0.9; // only mention a square the model was not already sure about

// Softmax over one square's 13 class logits. Done in the numerically stable form (subtract the max
// first) -- raw exp() on logits overflows to Infinity and turns every probability into NaN.
function squareProbs(logits, base) {
    let max = logits[base];
    for (let k = 1; k < 13; k++) if (logits[base + k] > max) max = logits[base + k];
    let sum = 0;
    const p = new Array(13);
    for (let k = 0; k < 13; k++) { p[k] = Math.exp(logits[base + k] - max); sum += p[k]; }
    for (let k = 0; k < 13; k++) p[k] /= sum;
    return p;
}

const pieceCount = (read) => (read.placement.match(/[pnbrqk]/gi) || []).length;
const staleRead = (read) => pieceCount(read) < 2 || (read.unresolved || []).some(r => /king/.test(r));

// THE MODEL IS THE COST, AND MOST READS ASK IT THE SAME QUESTION. Measured on this machine: the
// detector is 84ms and the position model 645ms of a ~670ms read, and the shipped model is ALREADY
// int8-quantised (MatMulInteger/ConvInteger), so there is no quantisation left to win. What is left
// is not asking: while the opponent thinks, the follow loop re-reads a board that has not changed a
// pixel. The 256x256 crop IS the board, so an identical crop means an identical position -- hash it
// and reuse the answer.
//
// The hash is a cheap rolling one over every 16th byte: enough to notice a piece moving (thousands
// of pixels change) and far cheaper than the inference it avoids. A collision would have to leave
// every sampled byte identical across a real move, which is not a thing a rendered board does.
let lastCropHash = null, lastRead = null, readHits = 0;

function cropHash(canvas) {
    const d = canvas.getContext('2d', {willReadFrequently: true})
        .getImageData(0, 0, canvas.width, canvas.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i += 16) { h ^= d[i]; h = Math.imul(h, 16777619); }
    return h >>> 0;
}

// --- the rules the model does not know -----------------------------------------------------------
// A misread square usually still yields a LEGAL position, which is why the per-square confidence is
// reported at all. But some misreads yield a position that CANNOT be chess -- two white kings, nine
// pawns, a pawn on the back rank -- and the model already holds the correction: the runner-up it
// kept for every square. This pass spends those runners-up on the squares that break a rule,
// least-confident offender first, and stops the moment the board is legal. Accuracy bought from the
// rules rather than from the model; no retraining, no extra inference.
//
// Placement-only rules, deliberately: side to move, castling and en passant are unknown here, so
// only what a bare diagram can violate is enforced. Each square is flipped at most once (a flip can
// create a new violation -- the loop re-checks -- and a once-only guard is what keeps two kings from
// trading places forever). A violation with no runner-up that resolves it is left alone: downstream
// chess.js validation still rejects the FEN, exactly as before this existed.
function placementViolations(squares) {
    const bySym = {};
    for (const sq of squares) if (sq.piece) (bySym[sq.piece] = bySym[sq.piece] || []).push(sq);
    const v = [];
    for (const [K, P, side] of [['K', 'P', 'white'], ['k', 'p', 'black']]) {
        const kings = bySym[K] || [], pawns = bySym[P] || [];
        // excess = how many squares away from legal the rule is (3 kings: 2), what repairPlacement scores
        if (kings.length > 1) v.push({rule: `${kings.length === 2 ? 'two' : kings.length} ${side} kings`, offenders: kings, excess: kings.length - 1});
        if (kings.length === 0) v.push({rule: `no ${side} king`, missing: K, excess: 1});
        if (pawns.length > 8) v.push({rule: `${pawns.length} ${side} pawns`, offenders: pawns, excess: pawns.length - 8});
        const backRank = pawns.filter(sq => sq.square[1] === '1' || sq.square[1] === '8');
        if (backRank.length) v.push({rule: `${side} pawn on the back rank`, offenders: backRank, excess: backRank.length});
        const total = squares.filter(sq => sq.piece && (sq.piece === sq.piece.toUpperCase()) === (K === 'K')).length;
        if (total > 16) v.push({rule: `${total} ${side} pieces`, excess: total - 16,
            offenders: squares.filter(sq => sq.piece && (sq.piece === sq.piece.toUpperCase()) === (K === 'K'))});
    }
    return v;
}

function repairPlacement(squares) {
    const fixed = [];
    const flipped = new Set();
    const flip = (sq) => {
        [sq.piece, sq.alt] = [sq.alt, sq.piece];
        [sq.prob, sq.altProb] = [sq.altProb, sq.prob];
    };
    // A flip only counts if the board gets STRICTLY more legal. A runner-up that trades two kings
    // for a back-rank pawn has not fixed anything -- it has changed which rule is broken, on a square
    // that can then never be flipped again. Tentative-flip-and-count catches that generically: any
    // candidate whose flip does not reduce the violation total is reverted and the next one tried,
    // and a violation none of them can reduce is REPORTED rather than papered over.
    //
    // The BEST flip of the pass, not the first that helps at all. Taking the first one turned the
    // real, less confident white king into a queen on ['two white kings', 'no black king'] (2 -> 1),
    // and since a flipped square is never revisited, the black king misread as white (runner-up k,
    // 2 -> 0) could then only trade one missing king for the other and stayed unfixed: a one-flip
    // board reported as not legal (audit 3.1.331 VISION-3). Every candidate is scored across all the
    // violations and the largest drop wins; a tie keeps the order below, so a pass where every flip
    // helps by one takes exactly the flip it always took. Still greedy, not a search: on 90,148
    // synthetic boards with 1-2 misreads it changed 334 outcomes, recovering the true board in 109 of
    // them (first-that-helps: 11), with fewer rules left broken in 146 and more in 3.
    //
    // Scored by total EXCESS, not by how many rules are broken. Two misread pawns give '10 white
    // pawns' + '18 white pieces', and either flip only takes that to 9 and 17: the same two rules,
    // so a rule count saw no flip help and fixed nothing, with the right runner-up on both squares
    // (three kings and two back-rank pawns the same way; audit 3.1.332 VISION-1). On 30,000 synthetic
    // boards with 1-3 misreads it recovered the true board in 1,484 more and in none fewer, and left
    // 739 squares of excess where the rule count left 15,934.
    const excess = (vs) => vs.reduce((t, v) => t + v.excess, 0);
    const countAfter = (cand) => { flip(cand); const n = excess(placementViolations(squares)); flip(cand); return n; };
    for (let pass = 0; pass < 64; pass++) {           // bounded: each pass flips a new square and lowers the excess
        const violations = placementViolations(squares);
        if (!violations.length) break;
        const now = excess(violations);
        let best = null;
        for (const v of violations) {
            const cands = v.missing
                // a MISSING king cannot be fixed by removing anything: the squares whose runner-up
                // IS that king, most confident first
                ? squares.filter(sq => sq.alt === v.missing && !flipped.has(sq.square))
                         .sort((a, b) => b.altProb - a.altProb)
                // too many of something: the least confident offenders first
                : (v.offenders || []).filter(sq => !flipped.has(sq.square) && sq.alt !== null)
                                     .sort((a, b) => a.prob - b.prob);
            for (const c of cands) {
                const n = countAfter(c);
                if (n < now && (!best || n < best.n)) best = {cand: c, rule: v.rule, n};
            }
        }
        if (!best) break;                              // nothing improves anything -- report what remains
        flip(best.cand);
        fixed.push({square: best.cand.square, from: best.cand.alt, to: best.cand.piece, rule: best.rule});
        flipped.add(best.cand.square);                 // re-check from scratch: a flip may have changed other counts
    }
    return {fixed, unresolved: placementViolations(squares).map(v => v.rule)};
}

// squares (rank 8 first, file a first) -> FEN placement, after any repairs
// --- READING THE BOARD'S OWN COORDINATES --------------------------------------------------------
// The board usually says which way up it is, in the corner labels it draws itself, and that beats
// any inference from the pieces. Both major sites label the bottom row's corner squares -- lichess
// puts the rank digit on the RIGHT edge and the file letter bottom-left, chess.com the digit on the
// LEFT and the letter bottom-right -- so between the two bottom corner squares there is always a
// digit and a letter, wherever inside them they sit.
//
// This does NOT do OCR. It only needs to tell a handful of glyphs apart, and their TOPOLOGY does
// that without a model, a font, or a training set: counting enclosed holes,
//     1 -> 0     h -> 0     a -> 1     8 -> 2
// and two holes is unique to the 8. So "an 8 in either bottom corner" means Black is at the bottom,
// and an "a" tells you the same thing by WHICH corner it is in. Anything unreadable says nothing at
// all and the caller falls back to the pieces -- a wrong answer here is worse than no answer.
//
// MEASURED against real boards, both orientations: chess.com is decided here, correctly, both ways
// up. Lichess is NOT -- its bottom corners yielded no readable glyph one way up and fragments with
// no clean topology the other (a JPEG-scale 8 breaking into two open pieces), so it declines and
// the piece heuristic takes it, also correctly both ways. Declining is the designed outcome, not a
// gap to paper over: loosening this until lichess reads would be trading a right answer for a
// confident one.

// Enclosed regions of background inside an ink blob. Pure array work, so the ladder can drive it:
// flood the background inward from the border, and anything background it could not reach is a hole.
function countHoles(mask, w, h) {
    const seen = new Uint8Array(w * h);
    const stack = [];
    for (let x = 0; x < w; x++) { stack.push(x, x + (h - 1) * w); }
    for (let y = 0; y < h; y++) { stack.push(y * w, w - 1 + y * w); }
    while (stack.length) {
        const i = stack.pop();
        if (i < 0 || i >= w * h || seen[i] || mask[i]) continue;
        seen[i] = 1;
        const x = i % w, y = (i / w) | 0;
        if (x > 0) stack.push(i - 1);
        if (x < w - 1) stack.push(i + 1);
        if (y > 0) stack.push(i - w);
        if (y < h - 1) stack.push(i + w);
    }
    let holes = 0;
    for (let i = 0; i < w * h; i++) {
        if (mask[i] || seen[i]) continue;
        holes++;                                  // a background region the outside could not reach
        const s = [i];
        while (s.length) {
            const j = s.pop();
            if (j < 0 || j >= w * h || seen[j] || mask[j]) continue;
            seen[j] = 1;
            const x = j % w, y = (j / w) | 0;
            if (x > 0) s.push(j - 1);
            if (x < w - 1) s.push(j + 1);
            if (y > 0) s.push(j - w);
            if (y < h - 1) s.push(j + w);
        }
    }
    return holes;
}

// Ink blobs in one square, as {holes, w, h, cx, cy} -- coordinates relative to the square.
// A label is SMALL and sits against an edge; the piece is large and central, which is what keeps a
// knight's eye or a rook's crenellations from being read as a glyph.
function labelBlobs(canvas, size) {
    const d = canvas.getContext('2d', {willReadFrequently: true}).getImageData(0, 0, size, size).data;
    // the square's own colour, sampled from a ring just inside its edge (a label never fills that)
    const ring = [];
    for (let k = 0; k < size; k += 2) {
        for (const [x, y] of [[k, 1], [k, size - 2], [1, k], [size - 2, k]]) {
            const i = (y * size + x) * 4;
            ring.push([d[i], d[i + 1], d[i + 2]]);
        }
    }
    const med = [0, 1, 2].map(c => {
        const v = ring.map(p => p[c]).sort((a, b) => a - b);
        return v[v.length >> 1];
    });
    const INK = 60;   // colour distance that counts as "not the square"
    const mask = new Uint8Array(size * size);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const dist = Math.abs(d[i] - med[0]) + Math.abs(d[i + 1] - med[1]) + Math.abs(d[i + 2] - med[2]);
        mask[p] = dist > INK ? 1 : 0;
    }
    // label-sized components only
    const seen = new Uint8Array(size * size);
    const out = [];
    for (let start = 0; start < size * size; start++) {
        if (!mask[start] || seen[start]) continue;
        const cells = [];
        const s = [start];
        let x0 = size, x1 = 0, y0 = size, y1 = 0;
        while (s.length) {
            const j = s.pop();
            if (j < 0 || j >= size * size || seen[j] || !mask[j]) continue;
            seen[j] = 1; cells.push(j);
            const x = j % size, y = (j / size) | 0;
            if (x < x0) x0 = x; if (x > x1) x1 = x;
            if (y < y0) y0 = y; if (y > y1) y1 = y;
            if (x > 0) s.push(j - 1);
            if (x < size - 1) s.push(j + 1);
            if (y > 0) s.push(j - size);
            if (y < size - 1) s.push(j + size);
        }
        const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
        if (bw > size * 0.34 || bh > size * 0.34) continue;   // that is a piece, not a label
        if (bw < 3 || bh < 5 || cells.length < 6) continue;    // that is noise
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        const edge = Math.min(cx, cy, size - cx, size - cy) / size;
        if (edge > 0.28) continue;                             // labels hug an edge; pieces do not
        // hole-count within the blob's own box, padded so the border flood has somewhere to start
        const pw = bw + 2, ph = bh + 2;
        const sub = new Uint8Array(pw * ph);
        for (const j of cells) {
            const x = j % size - x0 + 1, y = ((j / size) | 0) - y0 + 1;
            sub[y * pw + x] = 1;
        }
        out.push({holes: countHoles(sub, pw, ph), w: bw, h: bh, cx, cy});
    }
    return out;
}

// 'black' (Black at the bottom), 'white', or null when the board did not say.
function cornerLabelVerdict(bitmap, box) {
    try {
        const s = Math.round(Math.min(box.w, box.h) / 8);
        if (s < 24) return null;                    // too small to carry a readable label
        const read = (sx, sy) => labelBlobs(draw(bitmap, s, s, sx, sy, s, s), s);
        const left = read(box.x, box.y + box.h - s);
        const right = read(box.x + box.w - s, box.y + box.h - s);
        // an 8 is the only one of {1, 8, a, h} with two holes, and it can only be down there when
        // the board is the other way up
        if ([...left, ...right].some(b => b.holes === 2)) return 'black';
        // ...and the 'a' says the same thing by which corner it turned up in
        const aLeft = left.some(b => b.holes === 1), aRight = right.some(b => b.holes === 1);
        if (aLeft && !aRight) return 'white';        // a-file on the left: White at the bottom
        if (aRight && !aLeft) return 'black';        // a-file on the right: the board is turned round
        return null;
    } catch (e) { return null; }
}

// WHICH WAY ROUND WAS THE BOARD? The reader assumes White at the bottom, because an image carries
// no side to move -- so a board shown from Black's side comes out rotated 180 degrees and every
// answer about it is nonsense until someone presses Flip (user, following a stream where Black was
// at the bottom).
//
// An earlier attempt at this was REVERTED, and the lesson was about the oracle, not the idea: it
// guessed from "the white king is lower on screen", which is simply false in endgames. So this asks
// the RULES instead, and only the parts of them that cannot be argued with:
//   - pieces sit near their OWN home rank far more often than not
// That is the whole signal, and it is a tendency rather than a law, so it only gets to speak when
// it is lopsided. Anything short of that leaves the board alone: a WRONG auto-flip is worse than no
// auto-flip, which is exactly how the first attempt earned its revert.
//
// The obvious harder rule -- "a pawn on rank 1 or 8 is impossible" -- is USELESS here, and the test
// ladder is what caught me writing it anyway: a 180 rotation maps rank 1 onto rank 8, so a pawn on
// a back rank is still on a back rank afterwards. It can never tell the two orientations apart.
function orientationScore(placement) {
    const ranks = placement.split('/');
    if (ranks.length !== 8) return null;
    const at = (r) => { // expand one FEN rank into 8 squares
        const out = [];
        for (const ch of ranks[r]) { if (/\d/.test(ch)) out.push(...Array(+ch).fill('')); else out.push(ch); }
        return out.length === 8 ? out : null;
    };
    let home = 0;
    for (let r = 0; r < 8; r++) {
        const row = at(r);
        if (!row) return null;
        const rank = 8 - r;                       // FEN rank 0 is chess rank 8
        for (const pc of row) {
            if (!pc || pc.toLowerCase() === 'p') continue;   // pawns march, so they say nothing here
            const white = pc === pc.toUpperCase();
            home += (white ? (rank <= 2 ? 1 : 0) : (rank >= 7 ? 1 : 0));
        }
    }
    return {home};
}

const rotate180 = (placement) => placement.split('/').reverse()
    .map(r => [...r].reverse().join('')).join('/');

// Returns true when the evidence that the board is upside down is strong enough to act on.
function looksUpsideDown(placement) {
    const asIs = orientationScore(placement);
    const flipped = orientationScore(rotate180(placement));
    if (!asIs || !flipped) return false;
    // only a lopsided count gets a say: four more pieces sitting on their own home ranks the other
    // way up. Openings and middlegames clear that easily; endgames do not, and are left alone.
    return flipped.home - asIs.home >= 4;
}

function placementOf(squares) {
    const rows = [];
    for (let r = 0; r < 8; r++) {
        let row = '', gap = 0;
        for (let f = 0; f < 8; f++) {
            const piece = squares[r * 8 + f].piece;
            if (!piece) gap++;
            else { if (gap) { row += gap; gap = 0; } row += piece; }
        }
        if (gap) row += gap;
        rows.push(row);
    }
    return rows.join('/');
}

async function readBoard(bitmap, box) {
    const c = draw(bitmap, BOARD_SIZE, BOARD_SIZE, box.x, box.y, box.w, box.h);
    const hash = cropHash(c);
    if (lastRead && hash === lastCropHash) { readHits++; return {...lastRead, cached: true}; }
    const out = await posSession.run({[posSession.inputNames[0]]: toTensor(c)});
    const logits = out[posSession.outputNames[0]].data; // [1,64,13], rank 8 first, file a first
    // The model's own certainty is right here and used to be discarded with the argmax. A misread
    // square usually still produces a LEGAL position, so nothing downstream can flag it -- but the
    // model itself was unsure, and saying which square it was unsure about turns "the position looks
    // wrong somewhere" into "check e4".
    const squares = [];
    for (let r = 0; r < 8; r++) {
        for (let f = 0; f < 8; f++) {
            const base = (r * 8 + f) * 13;
            let best = 0;
            for (let k = 1; k < 13; k++) if (logits[base + k] > logits[base + best]) best = k;
            const probs = squareProbs(logits, base);
            // The RUNNER-UP, for the squares the model is unsure about. "e4 empty 18%" tells you
            // something is wrong and nothing about what to do; "or a black knight" is a correction
            // you can take in one click, which is the difference between a warning and a fix.
            let second = -1;
            for (let k = 0; k < 13; k++) {
                if (k === best) continue;
                if (second < 0 || logits[base + k] > logits[base + second]) second = k;
            }
            squares.push({
                square: String.fromCharCode(97 + f) + (8 - r), // r=0 is rank 8, f=0 is file a
                piece: best === EMPTY ? '' : SYMS[best],
                prob: probs[best],
                alt: second < 0 ? null : (second === EMPTY ? '' : SYMS[second]),
                altProb: second < 0 ? 0 : probs[second],
            });
        }
    }
    // rules first, placement second: a decode that cannot be chess spends the runners-up the model
    // already paid for before anything downstream sees it
    const {fixed, unresolved} = repairPlacement(squares);
    const allLow = squares.filter(sq => sq.prob < LOW_CONFIDENCE_MAX);
    const low = allLow.slice().sort((a, b) => a.prob - b.prob).slice(0, LOW_CONFIDENCE_REPORT);
    // A repaired square joins the unsure list whatever its confidence NOW reads: it was changed on
    // rule grounds, and listing it (with the original as its runner-up) makes the same one-click UI
    // an undo. Deduped -- a repaired square may already be there on its own low confidence.
    for (const fx of fixed) {
        if (low.some(sq => sq.square === fx.square)) continue;
        const sq = squares.find(s => s.square === fx.square);
        if (sq) low.push({...sq, repaired: fx.rule});
    }
    // lowCount is the STALE-BOX signal: `low` is the top-3 report for the UI, so its length says
    // nothing about how bad a read was. The re-detect below used to compare that ARRAY against 8,
    // which is never true -- the stale-box recovery had been dead since the report was capped.
    const placement = placementOf(squares);
    const result = {placement, low, fixed, unresolved, lowCount: allLow.length,
                    orientationFrom: 'pieces',
                    // reported, NOT applied here: the panel owns the flip (it also has to rotate
                    // the arrows it draws back onto the screen), and a caller that disagrees can
                    // simply ignore it.
                    upsideDown: looksUpsideDown(placement)};
    lastCropHash = hash;
    lastRead = result;
    return result;
}

// dataUri: the captured tab. crop (optional): a drag-selected rect in image pixels.
// THE BOARD DOES NOT MOVE WHILE YOU PLAY. The detector is a 12MB model run on a 512x512 image, and
// on a live page it answers the same box read after read -- the tab is the same size and the board
// is where it was. So the last box is kept and REUSED while the image is the same shape, and the
// detector only runs again when that stops being true or when a read comes back with no kings or
// almost no pieces (which is what a wrong box looks like from here). No current caller reaches the
// reuse path: the follow loop passes a crop and a Read Position press passes `fresh`. An explicit Read Position
// press passes `fresh` and always re-detects (audit 3.1.331 VISION-2); the follow loop passes the
// box it read from as a crop, so this cache is only for a caller that asks for neither.
//
// THE KEY IS THE CLIENT AND THE GEOMETRY, not the geometry alone. This document is ONE document for
// every panel, and window size is per-window rather than per-tab, so two game tabs in same-sized
// windows used to share one crop rectangle: tab B's read was taken through tab A's box. The
// stale-box recovery below only fires on a read with no kings or almost no pieces, so a box that
// HALF overlaps the real board decodes as a plausible, wrong position -- a confident FEN for a board
// that is not on screen. Geometry stays in the key because a resize, a different monitor or a zoom
// change all genuinely move the board.
const boxCache = new Map();   // "clientId|w|h" -> box
// tab ids are unbounded over a session, so the map needs a cap; the box is tiny and the cost of a
// miss is one detector run, so evict-oldest (the file's usual idiom) is enough.
const BOX_CACHE_MAX = 32;
let boxMisses = 0;

const boxKey = (clientId, w, h) => `${clientId || 'anon'}|${w}|${h}`;

function boxCacheSet(key, box) {
    boxCache.set(key, box);
    if (boxCache.size > BOX_CACHE_MAX) boxCache.delete(boxCache.keys().next().value);
}

// the caller can force a fresh detection; it passes the same key its reads use
export function resetBoardBox(key) { if (key === undefined) boxCache.clear(); else boxCache.delete(key); }

// This cache serves only crop-less reads, which today means a Read Position press: a frame that is
// byte-identical to the last one is answered here. The follow loop always passes a crop, so it never
// takes this path. The crop hash below skips the MODEL for repeated crops, but the image still had to be decoded first (~23ms of a ~26ms cached read, which
// makes decoding the dominant cost once the model is skipped). A JPEG encoder given identical
// pixels and identical settings emits identical bytes, so identical bytes mean an identical screen
// -- and the whole read can be answered without decoding anything at all.
//
// Sampled rather than compared whole: a 300KB base64 string costs real time to hash byte by byte,
// and a screen change that leaves every 64th character identical is not something a rendered board
// does. The crop hash still runs underneath, so a false match here would have to survive that too.
let lastUriHash = null, lastResult = null, uriHits = 0;

function uriHash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 64) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ((h >>> 0) + ':' + s.length);
}

// TWO BOARDS ON SCREEN. Mephisto's panel carries a chessboard of its own, and the detector cannot
// know which one was meant -- picking the panel's is a failure that looks exactly like a misread.
// Painting the panel's rectangle out of the captured frame was tried first and is WRONG: the panel
// OVERLAPS the board it is being asked about (measured: panel from x1880, board 840-1960), so
// blanking it takes a strip of the real board with it and the read gets worse, not better. The
// panel is ours, so it steps out of the way for the one frame a detection capture needs -- see
// with_panel_hidden() in popup.js. A follow read passes the box it already knows and needs none of
// this.
// fresh: an explicit Read Position press. It never takes the cached box: a board that moved inside
// the same tab and window size (a layout change, another page in the tab, a stream going theatre)
// left the old box over a crop one file off, which kept both kings, passed staleRead and every
// legality check, and read the same confident wrong FEN on every press, with nothing that ever
// cleared it (audit 3.1.331 VISION-2). A press is a request to look again, so it pays the detector.
export async function recognize({dataUri, crop, clientId, fresh}, onNote) {
    if (onNote) readNotes.add(onNote);
    try { await ready(); } finally { if (onNote) readNotes.delete(onNote); }
    const t0 = performance.now();
    if (!crop && lastResult && uriHash(dataUri) === lastUriHash) {
        uriHits++;
        return {...lastResult, timing: {decodeMs: 0, detectMs: 0, readMs: 0, cachedBox: true,
                                        cachedRead: true, cachedFrame: true, uriHits,
                                        totalMs: Math.round(performance.now() - t0)}};
    }
    const blob = await (await fetch(dataUri)).blob();
    const bitmap = await createImageBitmap(blob);
    const tDecode = performance.now();
    let box = crop, cached = false, tDetect = tDecode;
    if (!box) {
        const key = boxKey(clientId, bitmap.width, bitmap.height);
        if (!fresh && boxCache.has(key)) {
            box = boxCache.get(key);
            cached = true;
        } else {
            box = await detectBoard(bitmap);
            tDetect = performance.now();
            if (box) boxCacheSet(key, box);
        }
    }
    if (!box) return {error: 'no board found'};
    const tBefore = performance.now();
    let read = await readBoard(bitmap, box);
    let tRead = performance.now();
    // A cached box that has gone stale reads as a board full of nothing: re-detect ONCE and keep
    // the better answer, so a moved board costs one extra read rather than a wrong position.
    // The signal is the READ, not the confidences: the int8 model's max-prob sits under 0.9 on
    // every square of an EXACT read (measured lowCount=64 on a perfect lichess frame), so any
    // confidence count fires on ordinary frames. What a stale box actually produces is a board
    // with no kings or almost no pieces (measured: off-board crop -> 0 pieces + both kings
    // unresolved; correct crop -> full position, nothing unresolved). KQK/KRK endings keep their
    // kings, so they do not trigger. Ceiling: a box HALF-overlapping the real board can decode as
    // king-bearing garbage no local signal catches -- the follow re-scrape is the recovery there.
    if (cached && staleRead(read)) {
        boxMisses++;
        const fresh = await detectBoard(bitmap);
        if (fresh) {
            boxCacheSet(boxKey(clientId, bitmap.width, bitmap.height), fresh);
            const second = await readBoard(bitmap, fresh);
            if (!staleRead(second) || pieceCount(second) >= pieceCount(read)) { read = second; box = fresh; }
        }
        tRead = performance.now();
    }
    // THE BOARD'S OWN LABELS OUTRANK ANY INFERENCE FROM THE PIECES. The home-rank tendency is a
    // guess that declines in endgames; a coordinate the board drew itself is a fact. Only when the
    // corners say nothing does the guess get a turn.
    // ...but only on a DETECTED box, whose bottom corners are the board's own corner squares. A crop
    // is either the user's drag (never tightened, so those corners can hold the page under the board:
    // a rating's '8' in chess.com's player bar read as 'black' and flipped a White-at-the-bottom board,
    // measured from about half a square of slack on a 640 px board) or a follow tick, which ignores
    // the orientation. So a crop leaves it to the pieces (audit 3.1.335 VISION-1).
    const labelled = crop ? null : cornerLabelVerdict(bitmap, box);
    const upsideDown = labelled ? (labelled === 'black') : read.upsideDown;
    const answer = {
        placement: read.placement, low: read.low, lowCount: read.lowCount,
        unresolved: read.unresolved, upsideDown,
        orientationFrom: labelled ? 'labels' : (read.upsideDown ? 'pieces' : 'none'), box,
        imageW: bitmap.width, imageH: bitmap.height,
        // what each stage cost, so "screen reading is slow" can be answered with numbers rather
        // than with a guess about which model is the expensive one
        timing: {
            decodeMs: Math.round(tDecode - t0),
            detectMs: cached ? 0 : Math.round(tDetect - tDecode),
            readMs: Math.round(tRead - tBefore),
            cachedBox: cached,
            cachedRead: !!read.cached,
            readHits,
            uriHits,
            boxMisses,
        },
    };
    // remembered for the next frame: only a full read is worth repeating from cache
    if (!crop) { lastUriHash = uriHash(dataUri); lastResult = {...answer}; delete lastResult.timing; }
    return answer;
}
