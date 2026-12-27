// Trap Door Chess in a picture (vision.js, variant 'trapdoor'). After Black's 12th move the outer ring is gone and
// chess.com draws the 36 inner squares inside a dark pit. The board finder then returns the 6x6 part, the position
// model wants 8x8, and 21 to 25 of the 64 squares came out wrong (5 pictures of chess.com's board, 23.12.2026).
// So the checkerboard itself is measured here: where it lies, whether its ring is there, which squares are lit
// as the last move, and what the "moves left" box beside the board says. Plain pixels in, no model, no canvas.
// An image is {data, width, height} with RGBA bytes, as getImageData gives it.

const PATCH = 0.09;      // the colour of a square is read this far in from its corners, where no piece reaches
const FITS = 0.9;        // share of corners that must show their own square colour (the last move lights two squares)
const CONTRAST = 24;     // the two square colours differ by at least this much (sum over R, G, B)
const LIT = 36;          // a square whose hue is this far from its own is lit up (lit 61 to 151, unlit up to 15; 19 themes, 24.12.2026)

export const ringSquare = (f, r) => f === 0 || f === 7 || r === 0 || r === 7;
export const median = (v) => v.sort((a, b) => a - b)[v.length >> 1] ?? 0;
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
    const tries = [];   // the 12 best places, the earlier of two that are as good
    for (let s = smallest; s <= largest; s += Math.max(0.5, s * 0.02)) {
        const by = Math.max(1, s * 0.07), slack = 0.6 * s;
        for (let y = box.y - slack; y <= box.y + box.h - n * s + slack; y += by) {
            for (let x = box.x - slack; x <= box.x + box.w - n * s + slack; x += by) {
                const fit = roughFit(grey, img, x, y, s, n);
                if (tries.length === 12 && fit <= tries[11][0]) continue;
                const at = tries.findIndex(t => t[0] < fit);
                tries.splice(at < 0 ? tries.length : at, 0, [fit, x, y, s]);
                tries.length = Math.min(tries.length, 12);
            }
        }
    }
    // several places share the best fit, since a corner patch has room to move: their middle is the board
    let best = 0, at = [];
    const take = (x, y, s) => {
        const {fit} = checker(img, x, y, s, n);
        if (fit > best + 0.005) { best = fit; at = []; }
        if (fit > best - 0.005) at.push([x, y, s]);
    };
    for (const [, x, y, s] of tries) take(x, y, s);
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

/** fitBoard's answer when the board lies exactly at `box`, else null. */
export function boardAt(img, box) {
    const {x, y} = box, s = box.w / 8;
    const whole = checker(img, x, y, s, 8);
    if (whole.fit >= FITS) return {x, y, s, dropped: false, colours: whole.colours};
    const inner = checker(img, x + s, y + s, s, 6);
    if (inner.fit < FITS) return null;
    return {x, y, s, dropped: !ringStands(img, x + s, y + s, s, inner.colours), colours: inner.colours};
}

/** Where the 8x8 board lies, ring included, and whether the ring has dropped: {x, y, s, dropped, colours}, or null
 *  when there is no checkerboard to measure. `box` is what the board finder or the user marked: the whole board, or
 *  only the squares that are left. `known`: the box is a board measured before, so that place is tried first. */
export function fitBoard(img, box, known = false) {
    const there = known && boardAt(img, box);
    if (there) return there;
    const grey = new Float32Array(img.width * img.height);
    for (let i = 0; i < grey.length; i++) grey[i] = (img.data[4 * i] + img.data[4 * i + 1] + img.data[4 * i + 2]) / 3;
    const small = Math.min(box.w, box.h), large = Math.max(box.w, box.h);
    const whole = search(grey, img, box, 8, small / 11, large / 7.6);
    if (whole) return boardAt(img, {x: whole.x, y: whole.y, w: 8 * whole.s});
    const inner = search(grey, img, box, 6, small / 11, large / 5.7);
    return inner && boardAt(img, {x: inner.x - inner.s, y: inner.y - inner.s, w: 8 * inner.s});
}

// How far apart two colours are in hue alone. The grain of a metal, wood or paper board changes the brightness only.
const hue = ([r, g, b]) => [r - g, b - (r + g) / 2];
const hueApart = (a, b) => { const [p, q] = [hue(a), hue(b)]; return Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]); };

// Red marks a check, a premove or the ring that is about to fall, not a move that was played. The mark must bring the
// red: a yellow one on chess.com's red or orange board is red too, but less than the square under it.
const isRed = ([r, g, b], [r0, g0]) => r > g + 35 && r > b + 25 && r - r0 > g - g0 + 15;

/** The lit squares (the last move, and a man the player has picked up), as indices 0 (top left) to 63. Red ones count
 *  only when there are no others. */
export function litSquares(img, {x, y, s, dropped, colours}) {
    const red = [], other = [];
    for (let i = 0; i < 64; i++) {
        const f = i & 7, r = i >> 3;
        if (dropped && ringSquare(f, r)) continue;
        const own = colours[(f + r) & 1];
        const lit = corners(img, x, y, s, f, r).filter(c => c && hueApart(c, own) > LIT);
        if (lit.length >= 3) (lit.filter(c => isRed(c, own)).length >= 2 ? red : other).push(i);
    }
    return other.length ? other : red;
}

// Can this man get from one square to the other, on an empty board, whichever way up it is?
function reaches(man, from, to) {
    const df = Math.abs((from & 7) - (to & 7)), dr = Math.abs((from >> 3) - (to >> 3)), line = !df || !dr, diagonal = df === dr;
    switch (man.toLowerCase()) {
        case 'p': return df <= 1 && dr >= 1 && dr <= 2 - df;
        case 'n': return df * dr === 2;
        case 'b': return diagonal;
        case 'r': return line;
        case 'q': return line || diagonal;
        default: return df <= 1 && dr <= 1 || (!dr && df === 2);   // the king, also when he castles
    }
}

/** The side that made the last move, by the men on the lit squares: 'w', 'b', or null when they do not say. A man
 *  the player has picked up is lit too; then the one that can have come from an empty lit square moved.
 *  `pieces`: 64 letters, '' for an empty square. */
export function lastMover(lit, pieces) {
    if (lit.length > 4) return null;   // more than a move and a premove: arrows, a theme, a wrong fit
    const sides = (squares) => [...new Set(squares.map(i => (pieces[i] < 'a' ? 'w' : 'b')))];
    const men = lit.filter(i => pieces[i]), left = lit.filter(i => !pieces[i]);
    let by = sides(men);
    if (by.length === 2) by = sides(men.filter(i => left.some(from => reaches(pieces[i], from, i))));
    return by.length === 1 ? by[0] : null;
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
// The box has its own size on the screen (the picture in it 48 px), whatever the board's: found by its purple trap door picture. All places
// below are shares of that picture's width, from its bottom edge and its middle. They came out the same on
// chess.com's page in two window sizes and in a video of it: the number from 0.48 to 1.03, "Next move" from 0.58 to
// 1.27, "moves left" from 1.18 to 1.36.
const BOX_ROOM = 0.3;    // the picture lies at most this far left of the board, as a share of the board's side
const DIGIT = 12;        // a digit is compared as 12 x 12 cells, as high as the field and centred

const isPurple = (r, g, b) => b > 150 && b > r + 40 && b > g + 60;
// Bright writing (white, or red in the last three turns), not the purple picture.
const isInk = (r, g, b) => Math.max(r, g, b) > 150 && !(b > r && b > g + 60);

// The connected marks of one colour in a part of the picture.
function blobs(img, is, x0, y0, x1, y1) {
    [x0, x1] = [x0, x1].map(v => Math.max(0, Math.min(img.width, Math.round(v))));
    [y0, y1] = [y0, y1].map(v => Math.max(0, Math.min(img.height, Math.round(v))));
    const w = x1 - x0, h = y1 - y0, seen = new Uint8Array(w * h), out = [];
    const ink = (i, j) => { const at = ((y0 + j) * img.width + x0 + i) * 4; return is(img.data[at], img.data[at + 1], img.data[at + 2]); };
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

/** The purple picture in the box beside the board: {mid, bottom, w}, or null. */
export function trapPicture(img, {x, y, s}) {
    const B = 8 * s, found = blobs(img, isPurple, x - BOX_ROOM * B, y, x - 1, y + B)
        .map(b => ({mid: (b.x0 + b.x1) / 2, bottom: b.y1, w: b.x1 - b.x0, shape: (b.y1 - b.y0) / (b.x1 - b.x0)}))
        .filter(b => b.w > 0.02 * B && b.w < 0.2 * B && b.shape > 0.6 && b.shape < 0.88);
    return found.sort((a, b) => b.w - a.w)[0] || null;
}

/** The number below the picture, as ink blobs from left to right. */
export function counterBlobs(img, {mid, bottom, w}) {
    return blobs(img, isInk, mid - 0.75 * w, bottom + 0.3 * w, mid + 0.75 * w, bottom + 1.5 * w).filter(b => {
        const high = (b.y1 - b.y0) / w, wide = (b.x1 - b.x0) / w, at = ((b.y0 + b.y1) / 2 - bottom) / w;
        return high > 0.44 && high < 0.67 && wide < 0.67 && Math.abs(at - 0.755) < 0.12;
    }).sort((a, b) => a.x0 - b.x0);
}

// "Next move", two lines of red writing where the number was. By its extent, not by its letters: they run together
// in a small picture. Measured 1.12 to 1.19 wide, 0.69 to 0.73 high, 0.42 full; a red number with "moves left" below
// it is 0.85 high.
function saysNextMove(img, {mid, bottom, w}) {
    const isRedInk = (r, g, b) => r >= 140 && r >= g + 60 && r >= b + 40;
    const [x0, x1] = [-0.75, 0.75].map(v => Math.max(0, Math.min(img.width, Math.round(mid + v * w))));
    const [y0, y1] = [0.35, 1.5].map(v => Math.max(0, Math.min(img.height, Math.round(bottom + v * w))));
    const red = {n: 0, x0: Infinity, x1: 0, y0: Infinity, y1: 0};
    for (let j = y0; j < y1; j++) {
        for (let i = x0; i < x1; i++) {
            const at = (j * img.width + i) * 4;
            if (!isRedInk(img.data[at], img.data[at + 1], img.data[at + 2])) continue;
            red.n++;
            red.x0 = Math.min(red.x0, i); red.x1 = Math.max(red.x1, i + 1); red.y0 = Math.min(red.y0, j); red.y1 = Math.max(red.y1, j + 1);
        }
    }
    const wide = (red.x1 - red.x0) / w, high = (red.y1 - red.y0) / w, full = red.n / ((red.x1 - red.x0) * (red.y1 - red.y0));
    return wide > 1 && wide < 1.31 && high > 0.6 && high < 0.79 && full > 0.3 && full < 0.7;
}

/** The number in the box beside the board: 12 to 1, 0 for "Next move" (Black's 12th is next), null when there is no
 *  such box or its number is not clear. What it means for the move number: screen-follow.js, trapdoor_read_fen. */
export function movesLeft(img, board) {
    const picture = trapPicture(img, board);
    if (!picture) return null;
    const digits = counterBlobs(img, picture);
    if (!digits.length) return saysNextMove(img, picture) ? 0 : null;
    if (digits.length > 2) return null;
    const read = digits.map(b => whichDigit(digitCells(img, b)));
    const n = read.includes(null) ? 0 : Number(read.join(''));
    return n >= 1 && n <= 12 ? n : null;
}

/** The side of every man by its brightness: 64 times 'w', 'b' or '' (no man, or it does not say). The model is close to
 *  undecided on this board's grey pawns, and noise turned them white; the middle of a man measured 96 to 115 for Black
 *  and 174 to 227 for White. Nothing is fixed here: both sides are measured on the picture, by what most of their men
 *  look like. `img`: the board alone, `pieces`: 64 letters, '' for an empty square. */
export function menSides(img, pieces) {
    const s = img.width / 8;
    const bright = pieces.map((man, i) => {
        if (!man) return null;
        const v = [];
        for (let y = Math.round(((i >> 3) + 0.35) * s); y < ((i >> 3) + 0.8) * s; y++) {
            for (let x = Math.round(((i & 7) + 0.35) * s); x < ((i & 7) + 0.65) * s; x++) {
                const at = (y * img.width + x) * 4;
                v.push((img.data[at] + img.data[at + 1] + img.data[at + 2]) / 3);
            }
        }
        return median(v);
    });
    let [white, black] = [true, false].map(w => {
        const side = bright.filter((v, i) => v !== null && (pieces[i] < 'a') === w);
        return side.length ? median(side) : NaN;   // no man of this side: nothing to measure it by
    });
    // few men, and most of one side misread: the kings, which the model does not mix up
    if (!(white - black > 40)) [white, black] = ['K', 'k'].map(king => bright[pieces.indexOf(king)]);
    if (!(white - black > 40)) return pieces.map(() => '');
    return bright.map(v => {
        if (v === null) return '';
        const [toWhite, toBlack] = [Math.abs(v - white), Math.abs(v - black)];
        return toWhite * 2 < toBlack ? 'w' : toBlack * 2 < toWhite ? 'b' : '';
    });
}
