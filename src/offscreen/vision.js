// Screenshot -> FEN with the two board-recognition models (lib/engine/vision/README.md): bbox model
// (512x512) -> board mask -> tightest box; crop to 256x256 -> position model -> [64,13] logits ->
// argmax per square. A caller-supplied crop (drag-to-select or a follow tick) skips the detector.
import { fetchModel } from '/src/offscreen/model-fetch.js';
import { fitBoard, lastMover, litSquares, menSides, movesLeft, sidesTurned } from '/src/offscreen/vision-trapdoor.js';
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';
import '/src/offscreen/ort-env.js';

const SYMS = ['P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']; // upstream src/games.py order
const EMPTY = 12;      // the 13th channel is "empty"
const BBOX_SIZE = 512; // what the detector was trained at
const BOARD_SIZE = 256; // 8 tiles x 32px -- the position model asserts this exactly

let bboxSession = null, posSession = null;

// Download progress (~75 MB on first use) goes to every read waiting on the load, so two tabs both hear it.
const readNotes = new Set();
async function session(file) {
    return ort.InferenceSession.create(
        new Uint8Array(await fetchModel('/lib/engine/vision', file, (m) => {
            console.log(`[vision] ${m}`);
            for (const f of readNotes) { try { f(m); } catch (e) { /* one panel's fault */ } }
        })));
}

// One promise for every caller, or an overlapping read builds a second pair (~75 MB left in the wasm
// heap). Reset on failure, so the next read retries whatever did not load.
let sessionsReady = null;
function ready() {
    sessionsReady ??= (async () => {
        if (!bboxSession) bboxSession = await session('bbox.onnx');
        if (!posSession) posSession = await session('position.onnx');
    })().catch(e => { sessionsReady = null; throw e; });
    return sessionsReady;
}

// plain RGB 0..1 in NCHW: upstream applies no ImageNet mean/std, and adding it degrades accuracy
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
    // too few pixels to be a board: the caller asks for a manual selection
    if (hits < 0.01 * BBOX_SIZE * BBOX_SIZE || x1 <= x0 || y1 <= y0) return null;
    const fx = bitmap.width / BBOX_SIZE, fy = bitmap.height / BBOX_SIZE;
    return {x: x0 * fx, y: y0 * fy, w: (x1 - x0 + 1) * fx, h: (y1 - y0 + 1) * fy};
}

const LOW_CONFIDENCE_REPORT = 3; // how many of the least-certain squares to name
const LOW_CONFIDENCE_MAX = 0.9; // only mention a square the model was not already sure about

// softmax over one square's 13 logits, max subtracted first (raw exp() overflows to NaN)
function squareProbs(logits, base) {
    const sq = Array.from({length: 13}, (_, k) => logits[base + k]);
    const max = Math.max(...sq);
    const e = sq.map(v => Math.exp(v - max)), sum = e.reduce((a, v) => a + v, 0);
    return e.map(v => v / sum);
}

const pieceCount = (read) => (read.placement.match(/[pnbrqk]/gi) || []).length;
const staleRead = (read) => pieceCount(read) < 2 || (read.unresolved || []).some(r => /king/.test(r));

// The model is the cost (detector 84ms, position model 645ms of a ~670ms read, already int8), and the
// follow loop re-reads unchanged boards. An identical 256x256 crop is an identical position, so its
// answer is reused; hashing every 16th byte is enough to see a piece move (thousands of pixels change).
// The key names the kind of read too: a Trap Door read corrects what the model says.
let lastCropKey = null, lastRead = null, readHits = 0;

function cropHash(canvas) {
    const d = canvas.getContext('2d', {willReadFrequently: true})
        .getImageData(0, 0, canvas.width, canvas.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i += 16) { h ^= d[i]; h = Math.imul(h, 16777619); }
    return h >>> 0;
}

// Some misreads cannot be chess (two white kings, nine pawns, a pawn on the back rank), and each
// square's runner-up is often the correction. Placement-only rules: side to move, castling and ep are
// unknown here. Each square flips at most once, so two kings cannot trade places forever; a violation
// no runner-up resolves is left for chess.js validation downstream to reject. The rule text is a fixed
// English grammar the panel translates by pattern (popup.js vision_rule_text): change both together.
// `needKings` false: a missing king is no violation (Trap Door Chess, where a king falls with the ring).
function placementViolations(squares, needKings = true) {
    const bySym = {};
    for (const sq of squares) if (sq.piece) (bySym[sq.piece] ||= []).push(sq);
    const v = [];
    for (const [K, P, side] of [['K', 'P', 'white'], ['k', 'p', 'black']]) {
        const kings = bySym[K] || [], pawns = bySym[P] || [];
        // excess = how many squares away from legal the rule is (3 kings: 2), what repairPlacement scores
        if (kings.length > 1) v.push({rule: `${kings.length === 2 ? 'two' : kings.length} ${side} kings`, offenders: kings, excess: kings.length - 1});
        if (needKings && kings.length === 0) v.push({rule: `no ${side} king`, missing: K, excess: 1});
        if (pawns.length > 8) v.push({rule: `${pawns.length} ${side} pawns`, offenders: pawns, excess: pawns.length - 8});
        const backRank = pawns.filter(sq => sq.square[1] === '1' || sq.square[1] === '8');
        if (backRank.length) v.push({rule: `${side} pawn on the back rank`, offenders: backRank, excess: backRank.length});
        const mine = squares.filter(sq => sq.piece && (sq.piece === sq.piece.toUpperCase()) === (K === 'K'));
        if (mine.length > 16) v.push({rule: `${mine.length} ${side} pieces`, excess: mine.length - 16, offenders: mine});
    }
    return v;
}

function repairPlacement(squares, needKings) {
    const fixed = [];
    const flipped = new Set();
    const flip = (sq) => {
        [sq.piece, sq.alt] = [sq.alt, sq.piece];
        [sq.prob, sq.altProb] = [sq.altProb, sq.prob];
    };
    // Each pass takes the flip that lowers the total EXCESS the most (ties keep the order below); a
    // flip that only moves the violation elsewhere is reverted. Best-not-first, on 90,148 synthetic
    // boards with 1-2 misreads: true board recovered in 109 more (first-that-helps: 11). Excess, not a
    // rule count (two misread pawns stay '9 pawns' + '17 pieces'), on 30,000 boards with 1-3 misreads:
    // 1,484 more recovered, none fewer, 739 squares of excess left instead of 15,934.
    const excess = (vs) => vs.reduce((t, v) => t + v.excess, 0);
    const countAfter = (cand) => { flip(cand); const n = excess(placementViolations(squares, needKings)); flip(cand); return n; };
    for (let pass = 0; pass < 64; pass++) {           // bounded: each pass flips a new square and lowers the excess
        const violations = placementViolations(squares, needKings);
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
    return {fixed, unresolved: placementViolations(squares, needKings).map(v => v.rule)};
}

// THE BOARD'S OWN CORNER LABELS. Both big sites put a rank digit and a file letter in the bottom
// corner squares, and counting enclosed holes tells the glyphs apart without OCR: 1 and h have 0, a
// has 1, 8 has 2. Measured on real boards: chess.com decides correctly both ways up; lichess yields
// no clean glyph and declines to the piece heuristic, which is the designed outcome (unreadable says
// nothing; a wrong answer is worse than none).

// 4-neighbour flood fill over the cells open(i) allows, marking `seen` and calling visit(i, x, y)
function flood(stack, w, h, seen, open, visit) {
    while (stack.length) {
        const i = stack.pop();
        if (i < 0 || i >= w * h || seen[i] || !open(i)) continue;
        seen[i] = 1;
        const x = i % w, y = (i / w) | 0;
        visit?.(i, x, y);
        if (x > 0) stack.push(i - 1);
        if (x < w - 1) stack.push(i + 1);
        if (y > 0) stack.push(i - w);
        if (y < h - 1) stack.push(i + w);
    }
}

// enclosed background regions: flood from the border, and whatever it could not reach is a hole
function countHoles(mask, w, h) {
    const seen = new Uint8Array(w * h), background = (i) => !mask[i];
    const border = [];
    for (let x = 0; x < w; x++) border.push(x, x + (h - 1) * w);
    for (let y = 0; y < h; y++) border.push(y * w, w - 1 + y * w);
    flood(border, w, h, seen, background);
    let holes = 0;
    for (let i = 0; i < w * h; i++) {
        if (mask[i] || seen[i]) continue;
        holes++;
        flood([i], w, h, seen, background);
    }
    return holes;
}

// Ink blobs in one square, as {holes, w, h, cx, cy}. A label is small and against an edge, which keeps
// a knight's eye or a rook's crenellations from being read as a glyph.
function labelBlobs(canvas, size, rim = 1) {
    const d = canvas.getContext('2d', {willReadFrequently: true}).getImageData(0, 0, size, size).data;
    // the square's own colour, sampled from a ring `rim` px inside its edge (a label never fills that)
    const ring = [];
    for (let k = 0; k < size; k += 2) {
        for (const [x, y] of [[k, rim], [k, size - 1 - rim], [rim, k], [size - 1 - rim, k]]) {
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
        let x0 = size, x1 = 0, y0 = size, y1 = 0;
        flood([start], size, size, seen, (j) => mask[j], (j, x, y) => {
            cells.push(j);
            if (x < x0) x0 = x; if (x > x1) x1 = x;
            if (y < y0) y0 = y; if (y > y1) y1 = y;
        });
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
        // only an 8 has two holes, and it is only down there when the board is the other way up
        if ([...left, ...right].some(b => b.holes === 2)) return 'black';
        // ...and the 'a' says the same thing by which corner it turned up in
        const aLeft = left.some(b => b.holes === 1), aRight = right.some(b => b.holes === 1);
        if (aLeft && !aRight) return 'white';        // a-file on the left: White at the bottom
        if (aRight && !aLeft) return 'black';        // a-file on the right: the board is turned round
        return null;
    } catch (e) { return null; }
}

// Trap Door Chess: the same from the rank numbers down the left edge, which are there before and after the drop
// (`gone`: the outer files and ranks are not on the screen any more). 4 and 6 have a hole, 3 and 5 have
// none: the rows in the middle say 6 5 4 3 from the top with White at the bottom, and 3 4 5 6 with Black there.
function rankLabelVerdict(bitmap, box, gone) {
    try {
        const s = Math.round(Math.min(box.w, box.h) / 8), x = box.x + (gone ? box.w / 8 : 0);
        if (s < 24) return null;                    // too small to carry a readable label
        const rows = [2, 3, 4, 5].map(row => [row, draw(bitmap, s, s, x, box.y + row * box.h / 8, s, s)]);
        // the box can be some pixels off, then a neighbour's colour is on the edge: a second try further inside
        for (const rim of [1, Math.round(s * 0.07)]) {
            const holed = [0, 0], plain = [0, 0];
            for (const [row, square] of rows) {
                const digit = labelBlobs(square, s, rim).find(b => b.cx < s * 0.25 && b.cy < s * 0.3 && b.h > b.w);
                if (digit) (digit.holes === 1 ? holed : plain)[row & 1]++;
            }
            const says = (even) => holed[even] && plain[1 - even] && !holed[1 - even] && !plain[even];
            if (says(0)) return 'white';
            if (says(1)) return 'black';
        }
        return null;
    } catch (e) { return null; }
}

// The reader assumes White at the bottom. Signal for the other way up: non-pawn pieces sit near their
// own home ranks (the king's height is false in endgames; a back-rank pawn survives a 180 rotation).
// A tendency, not a law, so only a lopsided count speaks: a wrong auto-flip is worse than none.
function orientationScore(placement) {
    const ranks = placement.split('/');
    if (ranks.length !== 8) return null;
    let home = 0;
    for (let r = 0; r < 8; r++) {
        const row = [...ranks[r].replace(/\d/g, (d) => '.'.repeat(d))];
        if (row.length !== 8) return null;
        const rank = 8 - r;                       // FEN rank 0 is chess rank 8
        for (const pc of row) {
            if (pc === '.' || pc.toLowerCase() === 'p') continue;   // pawns march, so they say nothing here
            if (pc === pc.toUpperCase() ? rank <= 2 : rank >= 7) home++;
        }
    }
    return {home};
}

const rotate180 = (placement) => placement.split('/').reverse()
    .map(r => [...r].reverse().join('')).join('/');

// The side at the bottom by the men alone, null when they do not say. Only with most of them on the board: a followed
// game is turned round on this, and in an endgame both sides' pieces can stand on the other one's ranks.
const OPENING_MEN = 24;
const bottomByMen = (read) => (pieceCount(read) < OPENING_MEN ? null : read.upsideDown ? 'black' : looksUpsideDown(rotate180(read.placement)) ? 'white' : null);

// Returns true when the evidence that the board is upside down is strong enough to act on.
function looksUpsideDown(placement) {
    const asIs = orientationScore(placement);
    const flipped = orientationScore(rotate180(placement));
    if (!asIs || !flipped) return false;
    // four more pieces on their home ranks the other way up: openings clear it, endgames are left alone
    return flipped.home - asIs.home >= 4;
}

// squares (rank 8 first, file a first) -> FEN placement, after any repairs
function placementOf(squares) {
    return Array.from({length: 8}, (_, r) => squares.slice(r * 8, r * 8 + 8)
        .map(sq => sq.piece || '1').join('').replace(/1+/g, (gap) => gap.length)).join('/');
}

// `trap` (Trap Door Chess): the ring that has dropped is painted over as empty squares, the board the model knows, and
// nothing it still sees there counts.
async function readBoard(bitmap, box, trap = null) {
    const c = draw(bitmap, BOARD_SIZE, BOARD_SIZE, box.x, box.y, box.w, box.h);
    if (trap?.gone) paintRing(c, trap.colours);
    const key = `${cropHash(c)}:${trap ? 'trap' : ''}`;
    if (lastRead && key === lastCropKey) { readHits++; return {...lastRead, cached: true}; }
    const out = await posSession.run({[posSession.inputNames[0]]: toTensor(c)});
    const logits = out[posSession.outputNames[0]].data; // [1,64,13], rank 8 first, file a first
    // the model's certainty and runner-up per square: a misread usually still yields a legal position,
    // and naming the unsure square (with a one-click alternative) turns a warning into a fix
    const sym = (k) => k === EMPTY ? '' : SYMS[k];
    const squares = [];
    for (let r = 0; r < 8; r++) {
        for (let f = 0; f < 8; f++) {
            if (trap?.gone && onRing(f, r)) {
                squares.push({square: String.fromCharCode(97 + f) + (8 - r), piece: '', prob: 1, alt: null, altProb: 0});
                continue;
            }
            const base = (r * 8 + f) * 13;
            // a stable sort: on a tie the lower class index wins, for the best and the runner-up alike
            const [best, second] = [...Array(13).keys()].sort((a, b) => logits[base + b] - logits[base + a]);
            const probs = squareProbs(logits, base);
            squares.push({
                square: String.fromCharCode(97 + f) + (8 - r), // r=0 is rank 8, f=0 is file a
                piece: sym(best),
                prob: probs[best],
                alt: sym(second),
                altProb: probs[second],
            });
        }
    }
    if (trap) colourMen(squares, menSides(c.getContext('2d', {willReadFrequently: true}).getImageData(0, 0, BOARD_SIZE, BOARD_SIZE), squares.map(sq => sq.piece)), logits);
    const {fixed, unresolved} = repairPlacement(squares, !trap?.gone);
    const allLow = squares.filter(sq => sq.prob < LOW_CONFIDENCE_MAX);
    const low = allLow.slice().sort((a, b) => a.prob - b.prob).slice(0, LOW_CONFIDENCE_REPORT);
    // A repaired square joins the unsure list, tagged, so the same one-click UI is an undo. One already
    // there is swapped for a tagged copy, or the panel would offer the illegal reading as the likelier one.
    for (const fx of fixed) {
        const at = low.findIndex(sq => sq.square === fx.square);
        if (at >= 0) low[at] = {...low[at], repaired: fx.rule};
        else low.push({...squares.find(s => s.square === fx.square), repaired: fx.rule});   // fixed squares come from squares
    }
    const placement = placementOf(squares);
    lastCropKey = key;
    // upsideDown is reported, not applied: the panel owns the flip (it also rotates its arrows)
    lastRead = {placement, pieces: squares.map(sq => sq.piece), low, fixed, unresolved, lowCount: allLow.length, upsideDown: looksUpsideDown(placement)};
    return lastRead;
}

// A man of the other colour than measured becomes the likeliest man of the measured one; the first reading stays as
// the one-click alternative.
function colourMen(squares, sides, logits) {
    for (const [i, side] of sides.entries()) {
        const sq = squares[i];
        if (!side || (sq.piece < 'a' ? 'w' : 'b') === side) continue;
        const own = SYMS.map((_, k) => k).filter(k => (SYMS[k] < 'a' ? 'w' : 'b') === side);
        const best = own.reduce((a, b) => (logits[i * 13 + b] > logits[i * 13 + a] ? b : a)), prob = squareProbs(logits, i * 13)[best];
        Object.assign(sq, {alt: sq.piece, altProb: sq.prob, piece: SYMS[best], prob});
    }
}

const onRing = (f, r) => f === 0 || f === 7 || r === 0 || r === 7;
function paintRing(canvas, colours) {
    const ctx = canvas.getContext('2d', {willReadFrequently: true}), s = canvas.width / 8;
    for (let i = 0; i < 64; i++) {
        const f = i & 7, r = i >> 3;
        if (!onRing(f, r)) continue;
        ctx.fillStyle = `rgb(${colours[(f + r) & 1].map(Math.round).join(',')})`;
        ctx.fillRect(f * s, r * s, s, s);
    }
}

// Trap Door Chess: the board inside `box` measured on its squares, see vision-trapdoor.js, with
// `box` the whole 8x8 board also when only 6x6 of it is left. null when there is no checkerboard.
const FIT_BOARD = 360;   // the marked board is measured at about this many pixels
function measureTrapDoor(bitmap, box, known) {
    const k = Math.min(1, FIT_BOARD / Math.max(box.w, box.h)), room = 0.3;
    const from = {x: box.x - room * box.w, y: box.y - room * box.h};
    const [w, h] = [box.w, box.h].map(v => Math.round((1 + 2 * room) * v * k));
    const small = draw(bitmap, w, h, from.x, from.y, w / k, h / k).getContext('2d', {willReadFrequently: true}).getImageData(0, 0, w, h);
    const fit = fitBoard(small, {x: (box.x - from.x) * k, y: (box.y - from.y) * k, w: box.w * k, h: box.h * k}, known);
    if (!fit) return null;
    const lit = litSquares(small, fit), s = fit.s / k, x = from.x + fit.x / k, y = from.y + fit.y / k;
    // the box with the count is small writing: that strip is read at full size
    const cw = Math.round(2.4 * s), ch = Math.round(8 * s), cx = Math.round(x) - cw, cy = Math.round(y);
    const left = fit.dropped ? null
        : movesLeft(draw(bitmap, cw, ch, cx, cy, cw, ch).getContext('2d', {willReadFrequently: true}).getImageData(0, 0, cw, ch), {x: x - cx, y: y - cy, s});
    return {box: {x, y, w: 8 * s, h: 8 * s}, gone: fit.dropped, colours: fit.colours, lit, left};
}

// The last detected box is reused while the image keeps its shape (no current caller reaches this: a
// follow tick passes a crop, a Read Position press passes `fresh`). Keyed by client AND geometry: this
// one document serves every panel, and two tabs in same-sized windows would read through each other's box.
const boxCache = new Map();   // "clientId|w|h" -> box
const BOX_CACHE_MAX = 32;     // tab ids are unbounded; a miss costs one detector run
let boxMisses = 0;

const boxKey = (clientId, w, h) => `${clientId || 'anon'}|${w}|${h}`;

function boxCacheSet(key, box) {
    boxCache.set(key, box);
    if (boxCache.size > BOX_CACHE_MAX) boxCache.delete(boxCache.keys().next().value);
}

// A crop-less read of a byte-identical frame is answered without decoding (decoding was ~23ms of a
// ~26ms cached read). Every 64th character is sampled: hashing a 300KB string whole costs real time.
let lastUriHash = null, lastResult = null, uriHits = 0;

function uriHash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 64) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ((h >>> 0) + ':' + s.length);
}

// dataUri: the captured tab; crop (optional): a rect in image pixels. fresh: a Read Position press,
// which never takes the cached box (a board moved one file over passes every legality check).
// variant 'trapdoor': the answer also has trapdoor: {dropped, movesLeft, mover}, null when the board could not be measured.
export async function recognize({dataUri, crop, clientId, fresh, variant}, onNote) {
    if (onNote) readNotes.add(onNote);
    try { await ready(); } finally { if (onNote) readNotes.delete(onNote); }
    const t0 = performance.now();
    const frame = !crop && `${uriHash(dataUri)}:${variant || ''}`;   // read as another variant, it is another answer
    if (frame && lastResult && frame === lastUriHash) {
        uriHits++;
        return {...lastResult, timing: {decodeMs: 0, detectMs: 0, readMs: 0, cachedBox: true,
                                        cachedRead: true, cachedFrame: true, uriHits,
                                        totalMs: Math.round(performance.now() - t0)}};
    }
    const bitmap = await createImageBitmap(await (await fetch(dataUri)).blob());
    try { return await readPicture(bitmap, {crop, clientId, fresh, variant, frame, t0}); }
    finally { bitmap.close?.(); }   // up to 24 MB, and Follow Screen decodes two a second
}

async function readPicture(bitmap, {crop, clientId, fresh, variant, frame, t0}) {
    const tDecode = performance.now();
    const key = boxKey(clientId, bitmap.width, bitmap.height);
    const cached = !crop && !fresh && boxCache.has(key);
    let box = cached ? boxCache.get(key) : crop, tDetect = tDecode;
    if (!box) {
        box = await detectBoard(bitmap);
        tDetect = performance.now();
        if (box) boxCacheSet(key, box);
    }
    if (!box) return {error: 'no board found'};
    const tBefore = performance.now();
    const trap = variant === 'trapdoor' ? measureTrapDoor(bitmap, box, !!crop) : null;
    if (trap) box = trap.box;
    let read = await readBoard(bitmap, box, trap);
    let tRead = performance.now();
    // A stale cached box reads as no kings or almost no pieces: re-detect once, keep the better read.
    // Not the confidences: the int8 model is under 0.9 on every square of an exact read (lowCount=64).
    if (cached && !trap && staleRead(read)) {
        boxMisses++;
        const redetected = await detectBoard(bitmap);
        if (redetected) {
            boxCacheSet(key, redetected);
            const second = await readBoard(bitmap, redetected);
            if (!staleRead(second) || pieceCount(second) >= pieceCount(read)) { read = second; box = redetected; }
        }
        tRead = performance.now();
    }
    // The board's own labels outrank the pieces, but only on a DETECTED box: a loose drag's corners can
    // hold a rating's '8' from the player bar (half a square of slack on a 640 px board flipped it).
    // A Trap Door board is measured inside any box, so its rank numbers always count. Then the pawns, and
    // "cannot say" (null) is an answer the panel wants to know.
    const labelled = trap ? rankLabelVerdict(bitmap, box, trap.gone) : crop ? null : cornerLabelVerdict(bitmap, box);
    const upsideDown = labelled ? (labelled === 'black') : trap ? sidesTurned(read.placement.split('/')) : read.upsideDown;
    const answer = {
        placement: read.placement, low: read.low, lowCount: read.lowCount,
        unresolved: read.unresolved, upsideDown,
        // which side is at the bottom, null when nothing says so (`upsideDown` false is also "no idea")
        bottom: labelled || (trap ? (upsideDown === null ? null : upsideDown ? 'black' : 'white') : bottomByMen(read)),
        orientationFrom: labelled ? 'labels' : (upsideDown ? 'pieces' : 'none'), box,
        ...(variant === 'trapdoor' ? {trapdoor: trap && {dropped: trap.gone, movesLeft: trap.left, mover: lastMover(trap.lit, read.pieces)}} : {}),
        imageW: bitmap.width, imageH: bitmap.height,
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
    if (!crop) { lastUriHash = frame; lastResult = {...answer}; delete lastResult.timing; }
    return answer;
}
