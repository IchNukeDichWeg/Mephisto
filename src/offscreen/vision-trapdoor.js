// Trap Door Chess in a picture (vision.js, variant 'trapdoor'). After Black's 12th move the outer ring is gone and
// chess.com draws the 36 inner squares inside a dark pit. The board finder then returns the 6x6 part, the position
// model wants 8x8, and 21 to 25 of the 64 squares came out wrong (5 pictures of chess.com's board, 23.12.2026).
// So the checkerboard itself is measured here: where it lies, whether its ring is there, which squares are lit
// as the last move, and what the "moves left" box beside the board says. Plain pixels in, no model, no canvas.
// An image is {data, width, height} with RGBA bytes, as getImageData gives it.

const PATCH = 0.09;      // the colour of a square is read this far in from its corners, where no piece reaches
const FITS = 0.9;        // share of corners that must show their own square colour (the last move lights two squares)
const CONTRAST = 24;     // the two square colours differ by at least this much (sum over R, G, B)
const LIT = 36;          // a square this far from its colour is lit up

const ringSquare = (f, r) => f === 0 || f === 7 || r === 0 || r === 7;
const median = (v) => v.sort((a, b) => a - b)[v.length >> 1] ?? 0;
const distance = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

// the 3x3 mean at (x, y), or null outside the picture
function pixel(img, x, y) {
    x = Math.round(x); y = Math.round(y);
    if (x < 1 || y < 1 || x > img.width - 2 || y > img.height - 2) return null;
    const c = [0, 0, 0];
    for (let j = y - 1; j <= y + 1; j++) {
        for (let i = x - 1; i <= x + 1; i++) {
            const at = (j * img.width + i) * 4;
            for (let k = 0; k < 3; k++) c[k] += img.data[at + k] / 9;
        }
    }
    return c;
}

// The four corner colours of the square in column f, row r (from the top left) of a grid with squares of side s.
const corners = (img, x, y, s, f, r) => [[PATCH, PATCH], [1 - PATCH, PATCH], [PATCH, 1 - PATCH], [1 - PATCH, 1 - PATCH]]
    .map(([dx, dy]) => pixel(img, x + (f + dx) * s, y + (r + dy) * s));

// How well an n x n checkerboard sits at (x, y): {fit, colours: [even squares, odd squares]}.
function checker(img, x, y, s, n) {
    const by = [[], []];
    for (let r = 0; r < n; r++) for (let f = 0; f < n; f++) by[(f + r) & 1].push(...corners(img, x, y, s, f, r));
    const colours = by.map(v => [0, 1, 2].map(k => median(v.filter(Boolean).map(c => c[k]))));
    if (distance(...colours) < CONTRAST) return {fit: 0, colours};
    const right = by.reduce((t, v, k) => t + v.filter(c => c && distance(c, colours[k]) < distance(c, colours[1 - k])).length, 0);
    return {fit: right / (4 * n * n), colours};
}

// Does the ring around the 6x6 board at (x, y) still show both square colours? The pit has no light squares.
function ringStands(img, x, y, s, colours) {
    const seen = [[], []];
    for (let r = -1; r < 7; r++) {
        for (let f = -1; f < 7; f++) {
            if (!ringSquare(f + 1, r + 1)) continue;
            const k = (f + r) & 1;
            for (const c of corners(img, x, y, s, f, r)) seen[k].push(!!c && distance(c, colours[k]) < distance(c, colours[1 - k]));
        }
    }
    return seen.every(v => v.filter(Boolean).length > v.length / 2);
}

// Brightness contrast between the two square colours over their spread, for the wide search: one point per corner.
function roughFit(grey, img, x, y, s, n) {
    const sum = [0, 0], sq = [0, 0], W = img.width, H = img.height, a = PATCH * s, b = s - a;
    for (let r = 0; r < n; r++) {
        for (let f = 0; f < n; f++) {
            const k = (f + r) & 1, X = x + f * s, Y = y + r * s;
            for (let c = 0; c < 4; c++) {
                const px = (X + (c & 1 ? b : a)) | 0, py = (Y + (c & 2 ? b : a)) | 0;
                const g = px < 0 || py < 0 || px >= W || py >= H ? 0 : grey[py * W + px];
                sum[k] += g; sq[k] += g * g;
            }
        }
    }
    const m = 2 * n * n, a0 = sum[0] / m, a1 = sum[1] / m;
    return Math.abs(a0 - a1) / Math.sqrt(sq[0] / m - a0 * a0 + sq[1] / m - a1 * a1 + 60);
}

// The best n x n checkerboard in and just around `box`, or null.
function search(grey, img, box, n, smallest, largest) {
    const tries = [];
    for (let s = smallest; s <= largest; s += Math.max(0.5, s * 0.02)) {
        const by = Math.max(1, s * 0.07), slack = 0.6 * s;
        for (let y = box.y - slack; y <= box.y + box.h - n * s + slack; y += by) {
            for (let x = box.x - slack; x <= box.x + box.w - n * s + slack; x += by) {
                tries.push([roughFit(grey, img, x, y, s, n), x, y, s]);
            }
        }
    }
    tries.sort((a, b) => b[0] - a[0]);
    // several places share the best fit, since a corner patch has room to move: their middle is the board
    let best = 0, at = [];
    const take = (x, y, s) => {
        const {fit} = checker(img, x, y, s, n);
        if (fit > best + 0.005) { best = fit; at = []; }
        if (fit > best - 0.005) at.push([x, y, s]);
    };
    for (const [, x, y, s] of tries.slice(0, 12)) take(x, y, s);
    if (best < 0.6) return null;
    const [x0, y0, s0] = at[0];
    best = 0;
    for (let ds = -0.03; ds <= 0.031; ds += 0.01) {
        for (let dx = -0.12; dx <= 0.121; dx += 0.03) {
            for (let dy = -0.12; dy <= 0.121; dy += 0.03) {
                const s = s0 * (1 + ds), grow = n * (s - s0) / 2;   // a new size grows from the middle
                take(x0 - grow + dx * s0, y0 - grow + dy * s0, s);
            }
        }
    }
    if (best < FITS) return null;
    const mean = (k) => at.reduce((t, v) => t + v[k], 0) / at.length;
    return {x: mean(0), y: mean(1), s: mean(2)};
}

/** Where the 8x8 board lies, ring included, and whether the ring has dropped: {x, y, s, dropped, colours}, or null
 *  when there is no checkerboard to measure. `box` is what the board finder or the user marked: the whole board, or
 *  only the squares that are left. `known`: the box is a board measured before, so that place is tried first. */
export function fitBoard(img, box, known = false) {
    const asRead = (x, y, s) => {
        const whole = checker(img, x, y, s, 8);
        if (whole.fit >= FITS) return {x, y, s, dropped: false, colours: whole.colours};
        const inner = checker(img, x + s, y + s, s, 6);
        if (inner.fit < FITS) return null;
        return {x, y, s, dropped: !ringStands(img, x + s, y + s, s, inner.colours), colours: inner.colours};
    };
    const there = known && asRead(box.x, box.y, box.w / 8);
    if (there) return there;
    const grey = new Float32Array(img.width * img.height);
    for (let i = 0; i < grey.length; i++) grey[i] = (img.data[4 * i] + img.data[4 * i + 1] + img.data[4 * i + 2]) / 3;
    const small = Math.min(box.w, box.h), large = Math.max(box.w, box.h);
    const whole = search(grey, img, box, 8, small / 11, large / 7.6);
    if (whole) return asRead(whole.x, whole.y, whole.s);
    const inner = search(grey, img, box, 6, small / 11, large / 5.7);
    return inner && asRead(inner.x - inner.s, inner.y - inner.s, inner.s);
}

/** The lit squares (the last move), as indices 0 (top left) to 63. */
export function litSquares(img, {x, y, s, dropped, colours}) {
    const out = [];
    for (let i = 0; i < 64; i++) {
        const f = i & 7, r = i >> 3;
        if (dropped && ringSquare(f, r)) continue;
        if (corners(img, x, y, s, f, r).filter(c => c && distance(c, colours[(f + r) & 1]) > LIT).length >= 3) out.push(i);
    }
    return out;
}

/** The side whose piece stands on the lit squares made the last move: 'w', 'b', or null when they do not say.
 *  `pieces`: 64 letters, '' for an empty square. */
export function lastMover(lit, pieces) {
    if (lit.length > 4) return null;   // more than a move and a premove: arrows, a theme, a wrong fit
    const sides = new Set(lit.map(i => pieces[i]).filter(Boolean).map(p => (p === p.toUpperCase() ? 'w' : 'b')));
    return sides.size === 1 ? [...sides][0] : null;
}

/** Is a read position upside down? Only the pawns are asked: they cannot go back, so White's stand low and Black's
 *  high, and one still at home counts double. The pieces wander too much on 36 squares. On 57 games between people
 *  (chess.com), after the drop: right in 533 of 589 positions, wrong in 2, no answer in 54; before it always right.
 *  `ranks`: the 8 ranks as FEN writes them, top first. null = too close to call. */
export function sidesTurned(ranks) {
    let proper = 0;
    ranks.forEach((row, i) => {
        for (const ch of row) {
            if (ch !== 'P' && ch !== 'p') continue;
            const own = ch === 'P' ? 8 - i : i + 1;   // the rank as its own side counts it
            proper += 4.5 - own + (own === 2 ? 2 : own === 7 ? -2 : 0);
        }
    });
    return Math.abs(proper) <= 2 ? null : proper < 0;
}

// ---- the box beside the board: "Board shrinks! 12 moves left", in the last turn "Next move" ----
// Places and sizes are shares of the board's side, measured on two window sizes: the number is 0.030 high, its middle
// at 0.547 from the top, all other writing there at most 0.017 high.
const COUNTER = {left: -0.105, right: -0.006, top: 0.505, bottom: 0.605};
const DIGIT = 12;        // a digit is compared as 12 x 12 cells, as high as the field and centred

// Bright writing (white, or red in the last three turns), not the purple trap door picture.
const isInk = (r, g, b) => Math.max(r, g, b) > 150 && !(b > r && b > g + 60);

function inkBlobs(img, x0, y0, x1, y1) {
    const w = x1 - x0, h = y1 - y0, seen = new Uint8Array(w * h), out = [];
    const ink = (i, j) => { const at = ((y0 + j) * img.width + x0 + i) * 4; return isInk(img.data[at], img.data[at + 1], img.data[at + 2]); };
    for (let k = 0; k < w * h; k++) {
        if (seen[k] || !ink(k % w, (k / w) | 0)) continue;
        const stack = [k], b = {x0: w, y0: h, x1: 0, y1: 0};
        seen[k] = 1;
        while (stack.length) {
            const c = stack.pop(), i = c % w, j = (c / w) | 0;
            b.x0 = Math.min(b.x0, i); b.x1 = Math.max(b.x1, i + 1); b.y0 = Math.min(b.y0, j); b.y1 = Math.max(b.y1, j + 1);
            for (let v = Math.max(0, j - 1); v <= Math.min(h - 1, j + 1); v++) {
                for (let u = Math.max(0, i - 1); u <= Math.min(w - 1, i + 1); u++) {
                    if (!seen[v * w + u] && ink(u, v)) { seen[v * w + u] = 1; stack.push(v * w + u); }
                }
            }
        }
        out.push({x0: b.x0 + x0, y0: b.y0 + y0, x1: b.x1 + x0, y1: b.y1 + y0});
    }
    return out;
}

/** One digit as DIGIT x DIGIT ink shares. */
export function digitCells(img, b) {
    const cell = (b.y1 - b.y0) / DIGIT, left = (b.x0 + b.x1) / 2 - cell * DIGIT / 2, out = [];
    for (let j = 0; j < DIGIT; j++) {
        for (let i = 0; i < DIGIT; i++) {
            let ink = 0;
            for (let k = 0; k < 9; k++) {
                const x = Math.floor(left + (i + (k % 3 + 0.5) / 3) * cell), y = Math.floor(b.y0 + (j + (((k / 3) | 0) + 0.5) / 3) * cell);
                if (x < b.x0 || x >= b.x1 || y < b.y0 || y >= b.y1) continue;
                const at = (y * img.width + x) * 4;
                if (isInk(img.data[at], img.data[at + 1], img.data[at + 2])) ink++;
            }
            out.push(ink / 9);
        }
    }
    return out;
}

// chess.com's digits 0 to 9, one row of 12 cells after the other, as ink shares 0 to 9
const DIGITS = [
    '000237731000004999999300017999999610039973379930079930039930099930039970099930039970079930059930039971399930017997999610004999997100000139931000',
    '000036998200002699999300003999999300003987999300002423999300000003998200000003998200000003998200000003998200000003998200000003998200000003998200',
    '001339732000009999999300009999999700009322599900000000299900000001999500000006999100000289982000001999900000009999966600009999999900009999999900',
    '069999999900049999999900003339999500000009998200000059994000000099998200000069999910000003399930000000099930069933799920069999999700029999993100',
    '000069960000000489830000000999600000006999000000028995133000059971399400179960599710399986999972399999999993266666999840000000799600000000599600',
    '006999999600006999999600006999999200006990000000017999953000039999999600017999999820000000099930039300299930039999999820039999999200002399932000',
    '000059990000000299920000000699900000004999964000017999999200059996899930099970299970099960069990099970299970039999999820017999999200000259932000',
    '069999999960069999999960027355999960000000599930000002999710000006999600000017999000000049995000000069971000000399950000000799820000000999600000',
    '000337731000007999999600029997799800069971399920029982399900007999999600029999999700069960289960069971179960049997799920007999999700000359951000',
    '000339532000017999999200039999999820099972299970099960069990099973399970059999999930017999999600000469998000000019994000000079990000000699910000',
];

function whichDigit(cells) {
    const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
    const scored = DIGITS.map((t, d) => {
        const T = [...t].map(Number), mt = mean(T), mc = mean(cells);
        let tc = 0, tt = 0, cc = 0;
        T.forEach((v, i) => { tc += (v - mt) * (cells[i] - mc); tt += (v - mt) ** 2; cc += (cells[i] - mc) ** 2; });
        return [tc / Math.sqrt(tt * cc || 1), d];
    }).sort((a, b) => b[0] - a[0]);
    return scored[0][0] > 0.75 && scored[0][0] - scored[1][0] > 0.05 ? scored[0][1] : null;
}

/** The number in the box beside the board, as ink blobs from left to right. */
export function counterBlobs(img, {x, y, s}) {
    const B = 8 * s, at = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
    const high = (b) => (b.y1 - b.y0) / B, wide = (b) => (b.x1 - b.x0) / B, mid = (b) => ((b.y0 + b.y1) / 2 - y) / B;
    return inkBlobs(img, at(x + COUNTER.left * B, img.width), at(y + COUNTER.top * B, img.height),
                    at(x + COUNTER.right * B, img.width), at(y + COUNTER.bottom * B, img.height))
        .filter(b => high(b) > 0.025 && high(b) < 0.036 && wide(b) < 0.036 && Math.abs(mid(b) - 0.547) < 0.012)
        .sort((a, b) => a.x0 - b.x0);
}

// "Next move", two lines of red writing where the number was. By its extent, not by its letters: they run together
// in a small picture.
function saysNextMove(img, {x, y, s}) {
    const B = 8 * s, red = {n: 0, x0: Infinity, x1: 0, y0: Infinity, y1: 0};
    for (let j = Math.max(0, Math.round(y + 0.515 * B)); j < Math.min(img.height, y + 0.6 * B); j++) {
        for (let i = Math.max(0, Math.round(x - 0.095 * B)); i < Math.min(img.width, x - 0.013 * B); i++) {
            const at = (j * img.width + i) * 4, r = img.data[at];
            if (r < 140 || r < img.data[at + 1] + 60 || r < img.data[at + 2] + 40) continue;
            red.n++;
            red.x0 = Math.min(red.x0, i); red.x1 = Math.max(red.x1, i + 1); red.y0 = Math.min(red.y0, j); red.y1 = Math.max(red.y1, j + 1);
        }
    }
    const w = (red.x1 - red.x0) / B, h = (red.y1 - red.y0) / B, full = red.n / ((red.x1 - red.x0) * (red.y1 - red.y0));
    // measured: 0.062-0.066 wide, 0.039-0.040 high, 0.42 full; a red number with "moves left" is 0.048 high, 0.2 full
    return w > 0.055 && w < 0.072 && h > 0.033 && h < 0.0445 && full > 0.3 && full < 0.7;
}

/** White's moves until the ring drops, as the box counts them: 12 to 1, 0 for "Next move", null = not readable. */
export function movesLeft(img, board) {
    const digits = counterBlobs(img, board);
    if (!digits.length) return saysNextMove(img, board) ? 0 : null;
    const read = digits.map(b => whichDigit(digitCells(img, b)));
    if (digits.length > 2 || read.includes(null)) return null;
    const n = Number(read.join(''));
    return n >= 1 && n <= 12 ? n : null;
}
