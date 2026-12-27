// Logic checks: Read Position and Follow Screen on Trap Door Chess (vision-trapdoor.js, vision.js, the panel's move
// number). The pictures are made up here: chess.com's colours and sizes, measured 23.12.2026, no real screenshot.
// Run alone with: node test/logic/trapdoor-screen.test.js
const {fs, vm, ROOT, ok, chessWorld, eq, declSrc, workerSource, offscreenSource} = require('./harness');
const {panelSource} = require('../panel-source');
const bare = (f) => fs.readFileSync(ROOT + f, 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');

const page = chessWorld({}, ['lib/trapdoor.js']);
const Chess = vm.runInContext('Chess', page), start = () => new Chess('trapdoor');

const T = vm.createContext({console});
vm.runInContext(bare('/src/offscreen/vision-trapdoor.js'), T);
const DIGITS = vm.runInContext('DIGITS', T);

// ---- the picture: 1000 x 900, White at the bottom, the board at (170, 80) with squares of 88 px ----
const LIGHT = [222, 222, 228], DARK = [48, 48, 52], LIT_LIGHT = [118, 200, 235], LIT_DARK = [44, 112, 146], SYMS = 'PNBRQKpnbrqk';
const cells = (placement) => [...placement.replace(/\d/g, d => '.'.repeat(d)).replace(/\//g, '')];
const packed = (list) => Array.from({length: 8}, (_, r) => list.slice(8 * r, 8 * r + 8).join('').replace(/\.+/g, g => g.length)).join('/');
const turned = (placement) => packed(cells(placement).reverse());
const RANK = {1: '00100 00100 00100 00100 00100 00100 00100', 2: '11111 00001 00001 11111 10000 10000 11111', 3: '11111 00001 00001 01111 00001 00001 11111', 4: '01110 11010 10010 10010 11111 00010 00010',
    5: '11111 10000 10000 11111 00001 00001 11111', 6: '11111 10000 10000 11111 10001 10001 11111', 7: '11111 00001 00001 00001 00001 00001 00001', 8: '11111 10001 10001 11111 10001 10001 11111'};
function picture({placement, gone = false, lit = [], count = null, box = 44, red = [], paint = null, ranks = null, x = 170, y = 80, s = 88, w = 1000, h = 900}) {
    const img = {data: new Uint8ClampedArray(4 * w * h), width: w, height: h};
    let n = 1;
    const noise = (a) => { n = Math.imul(n, 1103515245) + 12345 | 0; return ((n >>> 16) % (2 * a + 1)) - a; };
    const rect = (x0, y0, x1, y1, c, a = 0) => {
        for (let j = Math.max(0, Math.round(y0)); j < Math.min(h, Math.round(y1)); j++) {
            for (let i = Math.max(0, Math.round(x0)); i < Math.min(w, Math.round(x1)); i++) {
                const at = 4 * (j * w + i), v = a ? noise(a) : 0;
                for (let k = 0; k < 3; k++) img.data[at + k] = c[k] + v;
                img.data[at + 3] = 255;
            }
        }
    };
    rect(0, 0, w, h, [18, 18, 20], 6);
    if (gone) rect(x, y, x + 8 * s, y + 8 * s, [30, 30, 32], 14);        // the pit
    cells(placement).forEach((p, i) => {
        const f = i & 7, r = i >> 3;
        if (gone && (f === 0 || f === 7 || r === 0 || r === 7)) return;
        const dark = (f + r) & 1, X = x + f * s, Y = y + r * s;
        rect(X, Y, X + s, Y + s, paint ? paint(i, dark, lit.includes(i)) : red.includes(i) ? (dark ? [112, 8, 14] : [230, 150, 165]) : lit.includes(i) ? (dark ? LIT_DARK : LIT_LIGHT) : dark ? DARK : LIGHT, 7);
        // a man: its kind is told by the green of its middle, which the stand-in model below reads
        if (p !== '.') rect(X + 0.22 * s, Y + 0.16 * s, X + 0.78 * s, Y + 0.88 * s, p < 'a' ? [240, 20 * (SYMS.indexOf(p) + 1), 200] : [90, 20 * (SYMS.indexOf(p) + 1), 60]);
    });
    // the rank numbers in the corners of the left file: 8 or 1 at the top, `ranks` is the side at the bottom
    if (ranks) for (let r = gone ? 1 : 0; r < (gone ? 7 : 8); r++) [...RANK[ranks === 'white' ? 8 - r : r + 1].replace(/ /g, '')].forEach((v, i) => {
        const X = x + (gone ? s : 0) + 0.05 * s + 3 * (i % 5), Y = y + r * s + 0.05 * s + 3 * ((i / 5) | 0);
        if (+v) rect(X, Y, X + 3, Y + 3, (r + (gone ? 1 : 0)) & 1 ? LIGHT : DARK);
    });
    if (count != null) {
        // the box keeps its own size (`box`: the width of its purple picture), whatever the board's
        const red = count <= 3, ink = red ? [235, 60, 80] : [250, 250, 250], mid = x - box, bottom = y + 4 * s;
        rect(mid - 0.95 * box, bottom - 1.4 * box, mid + 0.95 * box, bottom + 1.7 * box, [40, 36, 40]);
        rect(mid - box / 2, bottom - 0.73 * box, mid + box / 2, bottom, [125, 100, 235]);
        rect(mid - 0.36 * box, bottom - 0.6 * box, mid + 0.36 * box, bottom - 0.2 * box, [35, 50, 105]);
        const words = (from, to, width) => { for (let k = 0; k < 9; k++) rect(mid + (k / 9 - 0.5) * width * box, bottom + from * box, mid + ((k + 0.62) / 9 - 0.5) * width * box, bottom + to * box, ink); };
        words(-1.2, -1.05, 1.5);                                         // "Board shrinks!"
        if (count === 0) { words(0.58, 0.85, 1); words(1.03, 1.27, 1.14); }   // "Next" / "move"
        else {
            const cell = 0.55 * box / 12, all = [...String(count)];
            all.forEach((d, k) => [...DIGITS[d]].forEach((v, i) => {
                const left = mid + (k - (all.length - 1) / 2) * cell * 10 - 6 * cell, top = bottom + 0.755 * box - 6 * cell;
                if (+v > 4) rect(left + (i % 12) * cell, top + ((i / 12) | 0) * cell, left + (i % 12 + 1) * cell, top + (((i / 12) | 0) + 1) * cell, ink);
            }));
            words(1.18, 1.35, 1.2);                                      // "moves left"
        }
    }
    return img;
}

// games to look at: every ply of a real line through the drop (legal by lib/trapdoor.js)
const GAME = 'Nf3 Nc6 Nc3 Nf6 Ng5 d5 a3 Kd7 h4 a6 e3 Ke8 Ke2 Kd7 Qe1 b5 Rg1 Bb7 h5 Ne4 g4 Na7 Bg2 Nc6 f4 Nf6 Be4 d4'.split(' ');
const plies = [{fen: start().fen(), lit: []}];
{ const g = start(); for (const m of GAME) { const v = g.move(m); plies.push({fen: g.fen(), lit: [v.from, v.to].map(q => 'abcdefgh'.indexOf(q[0]) + 8 * (8 - q[1]))}); } }
const at = (ply) => { const {fen, lit} = plies[ply], f = fen.split(' '); return {fen, turn: f[1], placement: f[0], lit, gone: +f[5] > 12, count: +f[5] > 12 ? null : 12 - Math.ceil(ply / 2)}; };

// ---- the board, measured ----
{
    const near = (a, b, tol) => a && Math.abs(a.x - b.x) < tol && Math.abs(a.y - b.y) < tol && Math.abs(8 * a.s - 8 * b.s) < 2 * tol;
    const small = (o) => picture({...o, w: 500, h: 460, x: 90, y: 45, s: 44}), real = {x: 90, y: 45, s: 44};
    const full = small(at(9)), gone = small(at(25));
    const whole = {x: 91, y: 44, w: 350, h: 353}, inner = {x: 133, y: 90, w: 265, h: 262}, loose = {x: 74, y: 27, w: 392, h: 385};
    const a = T.fitBoard(full, whole), b = T.fitBoard(gone, inner), c = T.fitBoard(gone, whole), d = T.fitBoard(full, loose), e = T.fitBoard(gone, loose);
    ok('screen: the board is found on its squares, with its ring standing', near(a, real, 4) && a.dropped === false, a);
    ok('...after the drop, from the 6x6 the board finder marks, the 8x8 place comes back', near(b, real, 4) && b.dropped === true, b);
    ok('...from the whole pit too, and from a loose drag', [c, e].every(v => near(v, real, 4) && v.dropped === true) && near(d, real, 4) && d.dropped === false, [c, d, e]);
    ok('...a place measured before is taken as it is', near(T.fitBoard(gone, {x: 90, y: 45, w: 352, h: 352}, true), real, 0.01));
    ok('...no checkerboard, no answer', T.fitBoard(picture({placement: '8/8/8/8/8/8/8/8', gone: true, w: 300, h: 300, x: 400}), {x: 20, y: 20, w: 240, h: 240}) === null);
    eq('...the lit squares are the last move', [Array.from(T.litSquares(full, a)).sort(), Array.from(T.litSquares(gone, b)).sort()], [[...at(9).lit].sort(), at(25).lit.filter(i => i % 8 % 7 && (i >> 3) % 7).sort()]);
}
{
    const men = (placement) => cells(placement).map(p => p === '.' ? '' : p);
    eq('screen: the man on the lit squares made the last move; two sides, none or too many say nothing',
       [T.lastMover(at(11).lit, men(at(11).placement)), T.lastMover(at(12).lit, men(at(12).placement)), T.lastMover([0, 63], men(at(0).placement)), T.lastMover([], men(at(0).placement)), T.lastMover([48, 49, 50, 51, 52], men(at(0).placement))],
       ['w', 'b', null, null, null]);
    // Black has picked up the rook on h8 after White's king went e1-d2; then a knight, where either could have moved
    eq('...a man the player has picked up is lit too: the one that can have come from the empty lit square moved',
       [T.lastMover([60, 51, 7], men('r2k3r/8/8/8/8/8/3K4/8')), T.lastMover([35, 44, 5], men('5b2/8/8/8/8/4B3/8/8')), T.lastMover([36, 44, 4], men('4r3/8/8/8/8/4R3/8/8'))], ['w', 'w', null]);
    const flash = picture({...at(11), red: [...Array(64).keys()].filter(i => i % 8 === 0 || i % 8 === 7 || i < 8 || i > 55), w: 500, h: 460, x: 90, y: 45, s: 44});
    eq('...red squares, the ring that flashes, a check or a premove, are not the last move', Array.from(T.litSquares(flash, T.fitBoard(flash, {x: 91, y: 44, w: 350, h: 353}))).sort(), [...at(11).lit].sort());
    // chess.com's metal board: the grain makes whole squares lighter or darker. Its red board: a yellow light is red too
    const over = (c, by) => c.map((v, k) => (v + by[k]) / 2), yellow = [255, 255, 51], grain = (i) => (i % 5 === 0 ? 26 : i % 3 === 0 ? -26 : 0);
    const metal = (i, dark, lit) => { const c = (dark ? [117, 118, 117] : [213, 213, 211]).map(v => v + grain(i)); return lit ? over(c, yellow) : c; };
    const reds = (i, dark, lit) => { const c = dark ? [186, 85, 70] : [240, 216, 191]; return lit ? over(c, yellow) : c; };
    const seen = (ply, paint) => { const img = picture({...at(ply), paint, w: 500, h: 460, x: 90, y: 45, s: 44}); return Array.from(T.litSquares(img, T.fitBoard(img, {x: 91, y: 44, w: 350, h: 353}))).sort(); };
    eq('screen: on a board with grain, and on a red one, the lit squares are the last move too', [[9, 11, 16], [9, 11, 16]].map((l, k) => l.map(p => seen(p, k ? reds : metal))), [0, 1].map(() => [9, 11, 16].map(p => [...at(p).lit].sort())));
    const sides = plies.map((_, i) => at(i).placement);
    ok('screen: which way up is told by the pawns, in every position of the line and turned round', sides.every(p => T.sidesTurned(p.split('/')) === false && T.sidesTurned(turned(p).split('/')) === true));
    eq('...and one that could be either says so', [T.sidesTurned('8/3k4/8/2p2P2/8/8/3K4/8'.split('/')), T.sidesTurned('8/3k4/8/8/8/8/3K4/8'.split('/'))], [null, null]);
}
{
    const read = (count, s, box) => { const o = {placement: '8/8/8/8/8/8/8/8', count, s, box, x: Math.round(2.2 * s), y: 20, w: Math.round(11 * s), h: Math.round(8 * s) + 40}; return T.movesLeft(picture(o), o); };
    const all = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    eq('screen: the box beside the board, 12 moves left down to "Next move", large or small beside its board', [all.map(n => read(n, 96, 48)), all.map(n => read(n, 60, 48)), all.map(n => read(n, 53, 34))], [all, all, all]);
    eq('...no box, no number', read(null, 88, 48), null);
}

// ---- the whole read: vision.js with stand-in models and a canvas of our own ----
const reader = (() => {
    const shot = {img: null, found: null, now: 0};
    class OffscreenCanvas {
        constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(4 * w * h); }
        getContext() {
            const me = this;
            return {fillStyle: '',
                drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh) {
                    if (sw === undefined || dw === undefined) { [sx, sy, sw, sh] = [0, 0, src.width, src.height]; }
                    for (let j = 0; j < me.height; j++) for (let i = 0; i < me.width; i++) {
                        const x = Math.floor(sx + (i + 0.5) * sw / me.width), y = Math.floor(sy + (j + 0.5) * sh / me.height), to = 4 * (j * me.width + i);
                        if (x < 0 || y < 0 || x >= src.width || y >= src.height) continue;
                        for (let k = 0; k < 4; k++) me.data[to + k] = src.data[4 * (y * src.width + x) + k];
                    }
                },
                fillRect(x, y, w, h) { const c = this.fillStyle.match(/\d+/g).map(Number); for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) me.data.set([...c, 255], 4 * (j * me.width + i)); },
                getImageData(x, y, w, h) {
                    const out = {data: new Uint8ClampedArray(4 * w * h), width: w, height: h};
                    for (let j = 0; j < h; j++) out.data.set(me.data.subarray(4 * ((y + j) * me.width + x), 4 * ((y + j) * me.width + x + w)), 4 * j * w);
                    return out;
                }};
        }
    }
    const model = {bbox: {inputNames: ['i'], outputNames: ['o'], run: async () => {
        const {x, y, w, h} = shot.found, m = new Float32Array(512 * 512).fill(-1), k = 512 / shot.img.width, l = 512 / shot.img.height;
        for (let j = Math.round(y * l); j < (y + h) * l; j++) for (let i = Math.round(x * k); i < (x + w) * k; i++) m[j * 512 + i] = 1;
        return {o: {data: m}};
    }}, position: {inputNames: ['i'], outputNames: ['o'], run: async ({i: t}) => {
        const out = new Float32Array(64 * 13);
        shot.seen = [];
        for (let q = 0; q < 64; q++) {
            const p = (((q >> 3) * 32 + 18) * 256) + (q & 7) * 32 + 16, [r, g, b] = [0, 1, 2].map(k => Math.round(t.data[k * 65536 + p] * 255));
            shot.seen.push([r, g, b]);
            const square = Math.max(r, g, b) - Math.min(r, g, b) < 12 || b >= r && g > 80 && b > g;   // a plain or a lit square
            if (!square) out[q * 13 + 5] = 8;   // the next best guess is always a white king
            out[q * 13 + (square ? 12 : Math.min(11, Math.max(0, Math.round(g / 20) - 1)))] = 9;
        }
        if (shot.ghost != null) { out.fill(0, shot.ghost * 13, shot.ghost * 13 + 13); out[shot.ghost * 13 + 9] = 9; }
        return {o: {data: out}};
    }}};
    const c = vm.createContext({console: {log() {}, warn() {}}, performance: {now: () => shot.now}, OffscreenCanvas, fetch: async () => ({blob: async () => null}),
        createImageBitmap: async () => shot.img, fetchModel: async (d, f) => [f === 'bbox.onnx' ? 1 : 2],
        ort: {Tensor: class { constructor(t, data) { this.data = data; } }, InferenceSession: {create: async (b) => (b[0] === 1 ? model.bbox : model.position)}}});
    vm.runInContext(offscreenSource('vision.js'), c);
    let n = 0, searches = 0;
    c.search = ((search) => (...args) => { searches++; return search(...args); })(c.search);
    return async (opts, {variant = 'trapdoor', crop, ghost, now = 0} = {}) => {
        searches = 0;
        shot.now = now;
        shot.ghost = ghost;
        shot.img = picture(opts);
        shot.found = opts.gone ? {x: 170 + 88, y: 80 + 88, w: 528, h: 528} : {x: 170, y: 80, w: 704, h: 704};
        const r = await c.recognize({dataUri: String.fromCharCode(65 + n++).repeat(64), crop, clientId: '1', variant});
        return {...JSON.parse(JSON.stringify(r)), seen: shot.seen, searches};
    };
})();

(async () => {
    const inside = (placement) => packed(cells(placement).map((p, i) => (i % 8 % 7 && (i >> 3) % 7 ? p : '.')));
    const a = await reader(at(11)), b = await reader(at(25)), plain = await reader(at(25), {variant: 'chess'});
    eq('screen: a read before the drop, with the moves left and who moved', [a.placement, a.trapdoor, a.upsideDown], [at(11).placement, {dropped: false, movesLeft: 6, mover: 'w'}, false]);
    eq('...after it: the 36 squares where they belong, the ring empty', [b.placement, b.trapdoor, b.unresolved], [inside(at(25).placement), {dropped: true, movesLeft: null, mover: 'w'}, []]);
    ok('...the place that is followed is the whole 8x8 board', Math.abs(b.box.x - 170) < 5 && Math.abs(b.box.w - 704) < 8, b.box);
    ok('...the model is shown a plain checkerboard for the ring, not the pit', [0, 7, 56, 63].every(i => { const [r] = b.seen[i], dark = (i % 8 + (i >> 3)) & 1; return dark ? r < 90 : r > 180; }), [0, 7, 56, 63].map(i => b.seen[i]));
    eq('...and a man it still sees there does not count', (await reader({...at(25), s: 88.01}, {ghost: 0})).placement, inside(at(25).placement));
    ok('...any other variant is read as before, and says nothing of a trap door', !('trapdoor' in plain) && plain.placement !== inside(at(25).placement) && Math.abs(plain.box.w - 528) < 4, plain.box);
    const again = await reader(at(26), {crop: b.box});
    eq('...a followed read of the next move', [again.placement, again.trapdoor], [inside(at(26).placement), {dropped: true, movesLeft: null, mover: 'b'}]);
    // the board moves 40 px in the followed place, then the page behind it has no board at all
    const moved = {...at(26), x: 210, y: 100}, follow = (opts, now) => reader(opts, {crop: b.box, now});
    const steps = [await follow(moved, 1000), await follow(moved, 1500), await follow(at(26), 2000), await follow(at(26), 2500)];
    eq('...a board that moved is looked for once, then read where it is; back in the marked place it is seen at once', steps.map(k => [k.searches > 0, k.placement === inside(at(26).placement)]),
       [[true, true], [false, true], [false, true], [false, true]]);
    const none = {placement: '8/8/8/8/8/8/8/8', paint: () => [90, 90, 90]};
    const away = [await follow(none, 3000), await follow(none, 3500), await follow(none, 7900), await follow(none, 8100), await follow(none, 8600), await follow(at(26), 9000)];
    eq('...a board that is gone is looked for every 5 s, not in every picture, and is read at once when it is back',
       away.map(k => [k.searches > 0, !!k.trapdoor]), [[true, false], [false, false], [false, false], [true, false], [false, false], [false, true]]);
    const black = await reader({...at(25), placement: turned(at(25).placement), lit: at(25).lit.map(i => 63 - i)});
    eq('...Black at the bottom is seen, by the pawns', [black.upsideDown, black.orientationFrom, black.placement], [true, 'pieces', turned(inside(at(25).placement))]);
    const either = await reader({placement: '8/3k4/8/2p2P2/8/8/3K4/8', gone: true});
    eq('...and "cannot say" stays that', [either.upsideDown, either.orientationFrom], [null, 'none']);

    const king = '8/3k4/8/2p2P2/8/8/3K4/8', sides = [];
    for (const opts of [{ranks: 'white'}, {ranks: 'black'}, {ranks: 'white', gone: true}, {ranks: 'black', gone: true}]) { const k = await reader({placement: king, ...opts}), f = await reader({placement: king, ...opts}, {crop: k.box}); sides.push([k.bottom, k.upsideDown, k.orientationFrom, f.bottom].join(' ')); }
    eq('...unless the rank numbers are on the board: they say it before and after the drop, also for a followed read', sides, ['white false labels white', 'black true labels black', 'white false labels white', 'black true labels black']);
    const against = await reader({...at(25), ranks: 'black'});
    eq('...and they count for more than the pawns', [against.bottom, b.bottom, black.bottom, either.bottom], ['black', 'white', 'black', null]);

    // the other variants: by the men, and only with most of them on the board
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', men = [];
    for (const placement of [START, turned(START), '1k4K1/1RBN4/8/8/8/8/1rbn4/8']) { const seen = await reader({placement}, {variant: 'chess', crop: {x: 170, y: 80, w: 704, h: 704}}); men.push([seen.placement === placement, seen.bottom]); }
    eq('...in ordinary chess the men say it in the opening, and nothing in an endgame', men, [[true, 'white'], [true, 'black'], [true, null]]);

    // a king that fell with the ring is not made up from the next best guess
    const fallen = await reader({placement: '8/3k4/8/8/4Q3/8/8/8', gone: true});
    eq('...a king that is gone stays gone', [fallen.placement, fallen.unresolved], ['8/3k4/8/8/4Q3/8/8/8', []]);

    // the same pixels read as chess first: White's pawn on e2 looks like a black rook to the model, and only the
    // Trap Door read measures its side
    const same = {placement: '4k3/ppppp3/8/8/8/8/PPPPP3/4K3'}, box = {crop: {x: 170, y: 80, w: 704, h: 704}}, rook = {...box, ghost: 52};
    eq('...a read as another variant does not answer a Trap Door read of the same picture', [(await reader(same, {...rook, variant: 'chess'})).placement, (await reader(same, rook)).placement], [same.placement.replace('PPPPP3', 'PPPPr3'), same.placement]);

    // the variant travels from the panel to the reader
    const bg = workerSource(), popup = panelSource();
    ok('screen: every capture the panel asks for names the variant, and the worker hands it on', (popup.match(/captureAndRecognize: [^\n]*/g) || []).length >= 3
       && popup.match(/captureAndRecognize: [^\n]*/g).every(l => l.match(/\{[^{}]*\}/g).every(o => /\bvariant\b/.test(o))) && /variant: msg\.captureAndRecognize\.variant/.test(bg));
})().catch(e => { fails++; console.log('FAIL screen: reads threw: ' + (e && e.stack || e)); });

// ---- the side of a man is measured, the model is close to undecided on the grey pawns ----
(() => {
    const W = 256, img = {width: W, height: W, data: new Uint8ClampedArray(W * W * 4)}, men = {3: 'k', 10: 'p', 13: 'p', 21: 'n', 44: 'P', 45: 'N', 53: 'P', 60: 'K'};
    const draw = (white, black) => { for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
        const f = x >> 5, r = y >> 5, man = men[r * 8 + f], inMan = man && x % 32 > 8 && x % 32 < 23 && y % 32 > 6;
        const v = inMan ? (man < 'a' ? white : black) + (x * 7 + y * 13) % 9 : (f + r) & 1 ? 50 : 228, at = (y * W + x) * 4;
        img.data[at] = img.data[at + 1] = img.data[at + 2] = v; img.data[at + 3] = 255; } };
    const model = Array.from({length: 64}, (_, i) => men[i] || ''), truth = model.map(m => (!m ? '' : m < 'a' ? 'w' : 'b')), flipped = model.slice(); flipped[10] = 'P'; flipped[45] = 'n';
    draw(200, 105);
    eq('screen: a man read in the other colour is known by its brightness, on light and dark squares', Array.from(T.menSides(img, flipped)), truth);
    draw(128, 105);
    eq('...men that look alike say nothing', Array.from(T.menSides(img, flipped)).filter(Boolean), []);
    draw(200, 105);
    eq('...nor does a board with men of one side only', Array.from(T.menSides(img, model.map(m => (m && m < 'a' ? m : '')))).filter(Boolean), []);
    const few = model.map(m => (/[kK]/.test(m) ? m : m === 'p' ? 'P' : ''));
    eq('...with few men, most of them misread, the kings say what each side looks like', Array.from(T.menSides(img, few)), model.map(m => (m === 'k' || m === 'p' ? 'b' : m === 'K' ? 'w' : '')));
    const vsrc = fs.readFileSync(ROOT + '/src/offscreen/vision.js', 'utf8'), c = vm.createContext({});
    vm.runInContext(['SYMS', 'EMPTY', 'squareProbs', 'colourMen'].map(n => declSrc(vsrc, n)).join('\n'), c);
    const logits = new Float32Array(26); logits[0] = 3; logits[6] = 2.9; logits[7] = 1; logits[13 + 1] = 3; logits[13 + 0] = 2;   // P just before p; N
    const squares = [{square: 'a8', piece: 'P', prob: 0.4, alt: 'p', altProb: 0.38}, {square: 'b8', piece: 'N', prob: 0.5, alt: 'P', altProb: 0.2}];
    c.colourMen(squares, ['b', 'w'], logits);
    eq('...it becomes the likeliest man of the measured colour, and the first reading is one click away', squares.map(q => q.piece + '/' + q.alt), ['p/P', 'N/P']);
})();

// ---- the panel: the move number, the side to move, following through the drop ----
{
    const src = panelSource(), fn = (...names) => names.map(n => declSrc(src, n)).join('\n') + '\n';
    const c = vm.createContext({console: {log: console.log, warn() {}}, Chess, i18n: (k, d) => d, config: {variant: 'trapdoor'}});
    c.popup = c;
    vm.runInContext(fn('trapdoor_read_fen', 'trapdoor_least_move', 'trapdoor_follow_from', 'flip_fen_turn', 'apply_castling_rights', 'cell_of', 'follow_infer_ply', 'fen_cells', 'cells_placement', 'follow_infer_two', 'ply_before', 'follow_explain', 'trapdoor_possible', 'is_legal_position', 'rotate_fen_180'), c);
    const short = (fen) => { const f = fen.split(' '); return [f[0], f[1], f[2], f[5]].join(' '); };
    // the read of every ply: what the picture says of it
    const says = (i) => { const p = at(i); return {dropped: p.gone, movesLeft: p.count, mover: i ? (i % 2 ? 'w' : 'b') : null}; };
    const wrong = plies.map((_, i) => i).filter(i => { const want = at(i).fen.split(' '), got = c.trapdoor_read_fen(at(i).placement, says(i)).split(' ');
        return got[0] !== want[0] || got[1] !== want[1] || (at(i).gone ? got[5] !== '13' : got[5] !== want[5]); });
    eq('screen: the panel gives every read its side to move and its move number', wrong, []);
    const fromBlack = (i) => ({...says(i), movesLeft: at(i).gone ? null : i === 23 ? 0 : 12 - (i >> 1)});
    eq('...also with Black at the bottom, where the box counts one later on Black\'s turn', plies.map((_, i) => i).filter(i => { const want = at(i).fen.split(' '), got = c.trapdoor_read_fen(at(i).placement, fromBlack(i), '', true).split(' ');
        return got[1] !== want[1] || (at(i).gone ? got[5] !== '13' : got[5] !== want[5]); }), []);
    eq('...castling is possible before the drop with king and rook at home, never after it', [short(c.trapdoor_read_fen(at(0).placement, says(0))), short(c.trapdoor_read_fen(at(9).placement, says(9))).split(' ')[2], c.trapdoor_read_fen(at(25).placement, says(25)).split(' ')[2]],
       [short(at(0).fen), 'KQ', '-']);
    const blind = c.trapdoor_read_fen(at(9).placement, {dropped: false, movesLeft: null, mover: 'w'});
    eq('...without the box the number is the lowest the board can have', blind.split(' ').slice(1, 2).concat(blind.split(' ')[5]), ['b', '5']);   // four of Black's men have moved
    eq('...after a dropped game, the ring back on the screen is another game', c.trapdoor_read_fen(at(0).placement, {dropped: false, movesLeft: null, mover: null}, at(25).fen).split(' ')[5], '1');
    const checked = c.trapdoor_read_fen('8/3k4/8/8/3R4/8/3K4/8', {dropped: true, movesLeft: null, mover: null});
    eq('...a side in check is the one to move', [checked.split(' ')[1], checked.split(' ')[5]], ['b', '13']);

    // Follow Screen from a wrong number through the drop
    const a = src.indexOf('function follow_misread('), b = src.indexOf('\n}\n', src.indexOf('async function snap_follow_tick()')) + 3;
    vm.runInContext(`var setup_fen = null, snap_crop = {x: 1}, snap_follow_timer = 7, snap_follow_busy = false, snap_flipped = false, turn = 'w', last_eval = {fen: ''}, shown = [], msg = '', answer = null;
        var document = {hidden: false}, PANEL_ROOT = {getElementById: () => null}, sides = [], snap_side_set = false, setup_view = null, board = {position() {}, orientation(v) { sides.push(v); }}, chrome = {runtime: {sendMessage: async () => answer}};
        var resolve_click_tab = async () => 1, panel_line_reset = () => {}, abandon_search = () => {}, on_new_pos = (f) => { shown.push(f); },
            setup_fen_msg = (m) => { msg = m; }, err_line = (x) => x, snap_follow_stop = () => {};\n` + ['forget_opponent_pace', 'forget_book', 'hold_position'].map(n => declSrc(src, n)).join('\n') + '\n' + src.slice(a, b), c);
    const follow = async (from, seen, to, held) => {
        c.setup_fen = held || at(from).fen; c.msg = ''; vm.runInContext('snap_misread = null; snap_unexplained = snap_recount = snap_premove_ticks = 0; snap_line_clear()', c);
        const out = [];
        for (let i = from + 1; i <= to; i++) { c.answer = {placement: at(i).placement, trapdoor: seen(i)}; await c.snap_follow_tick(); out.push(c.setup_fen); }
        return out;
    };
    const same = (got, from, exact = true) => got.filter((f, k) => { const want = at(from + 1 + k).fen.split(' '), x = f.split(' '); return x[0] !== want[0] || x[1] !== want[1] || (exact ? x[5] !== want[5] : (+x[5] > 12) !== (+want[5] > 12)); });
    (async () => {
        eq('screen: following goes on through the drop', same(await follow(16, says, 28), 16), []);
        const noBox = (i) => ({...says(i), movesLeft: null}), renumber = (fen, n) => [...fen.split(' ').slice(0, 5), n].join(' ');
        eq('...from a number that is too low, when the screen shows no box', same(await follow(16, noBox, 28, renumber(at(16).fen, 5)), 16, false), []);
        eq('...and from one that is too high', same(await follow(16, noBox, 28, renumber(at(16).fen, 11)), 16, false), []);
        // the next game is played from the other side, or the board is turned round: the screen says so
        {
            c.snap_flipped = false; c.setup_fen = at(28).fen; vm.runInContext('snap_side_set = false; snap_misread = null; snap_unexplained = 0; snap_line_clear(); snap_own = setup_fen', c); c.sides.length = 0;
            const tick = async (i, bottom, black) => { c.answer = {placement: black ? turned(at(i).placement) : at(i).placement, bottom, trapdoor: black ? fromBlack(i) : says(i)}; await c.snap_follow_tick(); return c.setup_fen; };
            const early = []; for (let k = 0; k < 3; k++) early.push(await tick(0, 'black', true) === at(28).fen);
            await tick(0, 'black', true);
            eq('screen: the next game with Black at the bottom turns the board round, after the wait for a new position', [early, short(c.setup_fen), c.snap_flipped, [...c.sides]], [[true, true, true], short(at(0).fen), true, ['black']]);
            const said = [c.msg]; await tick(0, 'black', true); said.push(c.msg);
            for (let k = 0; k < 4; k++) { c.answer = {placement: 'KK6/8/8/8/8/8/8/7k', bottom: null, trapdoor: null}; await c.snap_follow_tick(); } said.push(c.msg.slice(0, 10)); await tick(0, 'black', true); said.push(c.msg);
            const on = []; for (let i = 1; i <= 26; i++) { on.push(await tick(i, 'black', true)); if (i === 1) said.push(c.msg); }
            eq('...the panel asks to check the side to move until the first move settles it, also after a menu that lay over the board', said, ['Re-seeded · check the side to move', 'Re-seeded · check the side to move', 'Read a pos', 'Re-seeded · check the side to move', 'Following the screen']);
            eq('...and it is followed from there through the drop', same(on, 0), []);
            const held = c.setup_fen; for (let k = 0; k < 24; k++) await tick(26, 'white', false);
            eq('...the same position from the other side is only turned round', [c.setup_fen === held, c.snap_flipped, [...c.sides]], [true, false, ['black', 'white']]);
            const far = cells(held.split(' ')[0]), from = far.indexOf('n'); far[far.findIndex((p, i) => p === '.' && i > 40 && i % 8 % 7 && (i >> 3) % 7)] = 'n'; far[from] = '.';
            c.answer = {placement: packed(far), bottom: 'white', trapdoor: says(26)}; await c.snap_follow_tick();
            eq('...one odd read after that is waited for, as ever', c.setup_fen === held, true);
            eq('...and goes on, the side to move known', same([await tick(27, 'white', false)], 26), []);
            // men gone, none arrived, and the board turned round: not held back for good
            const line = c.setup_fen, fewer = cells(line.split(' ')[0]); fewer[fewer.indexOf('p')] = '.';
            for (let k = 0; k < 30 && !c.snap_flipped; k++) { c.answer = {placement: turned(packed(fewer)), bottom: 'black', trapdoor: says(27)}; await c.snap_follow_tick(); }
            eq('...also with a man less on it', [c.snap_flipped, c.setup_fen.split(' ')[0]], [true, packed(fewer)]);
            // back to the line for the checks below
            c.setup_fen = line; c.snap_flipped = false; c.sides.length = 2; vm.runInContext('snap_misread = null; snap_unexplained = 0; snap_line_clear(); snap_own = setup_fen', c);
            for (let k = 0; k < 8; k++) await tick(0, null, true);
            eq('...a screen that does not say it turns nothing', [c.snap_flipped, c.setup_fen.split(' ')[0]], [false, turned(at(0).placement)]);
            const kept = c.setup_fen, menu = 'KK6/8/8/8/8/8/8/7k'; for (let k = 0; k < 9; k++) { c.answer = {placement: menu, bottom: 'black', trapdoor: null}; await c.snap_follow_tick(); }
            eq('...nor does a menu over the board that reads as an impossible one', [c.snap_flipped, c.setup_fen === kept, c.sides.length], [false, true, 2]);
            vm.runInContext('snap_side_set = true', c); for (let k = 0; k < 8; k++) await tick(2, 'black', true);
            eq('...nor does one after the user turned the board by hand', [c.snap_flipped, c.setup_fen.split(' ')[0]], [false, turned(at(2).placement)]);
            vm.runInContext('snap_side_set = false', c);
            // the same in ordinary chess: a new game from Black's side after an endgame
            c.config.variant = 'chess'; c.setup_fen = '8/5k2/8/8/8/3R4/3K4/8 b - - 0 60'; c.snap_flipped = false; vm.runInContext('snap_misread = null; snap_unexplained = 0; snap_line_clear(); snap_own = setup_fen', c);
            const NEW = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', moved = NEW.replace('/8/8/8/8/PPPPPPPP', '/8/8/4P3/8/PPPP1PPP'), seenAs = async (pl, bottom, times) => { for (let k = 0; k < times; k++) { c.answer = {placement: pl, bottom}; await c.snap_follow_tick(); } return c.setup_fen.split(' ')[0]; };
            eq('...and in ordinary chess', [await seenAs(turned(NEW), 'black', 4), c.snap_flipped, await seenAs(turned(moved), 'black', 1)], [NEW, true, moved]);
            c.config.variant = 'trapdoor'; c.snap_flipped = false;
        }
        eq('...a box that can be read puts a wrong number right', (await follow(16, says, 17, renumber(at(16).fen, 3)))[0].split(' ')[5], '9');
        c.snap_flipped = true;
        const back = []; c.setup_fen = renumber(at(16).fen, 3);
        for (let i = 17; i <= 24; i++) { c.answer = {placement: turned(at(i).placement), trapdoor: fromBlack(i)}; await c.snap_follow_tick(); back.push(c.setup_fen); }
        c.snap_flipped = false;
        eq('...and from the side of Black', same(back, 16), []);
        // a pawn on a lit square read as a bishop
        const swap = (placement, sq, man) => { const l = cells(placement); l[sq] = man; return packed(l); }, d4 = 35, P28 = at(28).placement;
        const mis = async (held, reads, trap) => { c.setup_fen = held; c.msg = ''; vm.runInContext('snap_misread = null; snap_unexplained = snap_recount = snap_premove_ticks = 0; snap_line_clear()', c); const out = [];
            for (const p of reads) { c.answer = {placement: p, trapdoor: trap}; await c.snap_follow_tick(); out.push(c.setup_fen); } return out; };
        const got = await mis(at(27).fen, Array(6).fill(swap(P28, d4, 'b')).concat(P28), says(28));
        eq('screen: the man that moved, read as another kind, is what the legal move says, for as long as it stays that way', [got, c.msg], [Array(7).fill(at(28).fen), '']);
        eq('...a man still on its way is waited for, and one of the other side is no misreading', [(await mis(at(27).fen, [swap(P28, d4, '.')], says(28)))[0], (await mis(at(27).fen, [swap(P28, d4, 'P')], says(28)))[0]], [at(27).fen, at(27).fen]);
        // the held position is the wrong one: b7 was read as a rook at first. Its next right read must win
        const b7 = 9, bad = at(27).fen.replace(at(27).placement, swap(at(27).placement, b7, 'n'));
        eq('...a mistake in the held position is not defended: the board on the screen is taken after four reads', (await mis(bad, Array(4).fill(P28), says(28))).map(f => f.split(' ')[0]), [...Array(3).fill(bad.split(' ')[0]), P28]);
        // Bxd5 Bxd5 Kxd5 between two reads: every changed square had a man on it, yet a king has arrived
        const CAPS = ['8/3k4/4b3/1p1pKp2/2p2P2/2P2B2/1P3PP1/8 b - - 0 20', '8/4k3/4b3/1p1pKp2/2p2P2/2P2B2/1P3PP1/8', '8/4k3/8/1p1K1p2/2p2P2/2P5/1P3PP1/8'];
        eq('screen: quick captures on one square are taken as read after the wait for a new position', (await mis(CAPS[0], [CAPS[1], ...Array(4).fill(CAPS[2])], {dropped: true, movesLeft: null, mover: 'w'})).map(f => CAPS.indexOf(f.split(' ')[0])), [1, 1, 1, 1, 2]);
        // what a real video showed: a premove, a box that counts late, the pointer on a man, a man still sliding
        const tick = async (placement, trap = null) => { c.answer = {placement, trapdoor: trap}; await c.snap_follow_tick(); const f = c.setup_fen.split(' '); return [f[0], f[1], +f[5]].join(' '); };
        const fresh = (fen) => { c.setup_fen = fen; c.msg = ''; vm.runInContext('snap_misread = null; snap_unexplained = snap_recount = snap_premove_ticks = 0; snap_line_clear(); snap_own = setup_fen', c); };
        const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR', E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR', E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR';
        const D5 = 'rnbqkbnr/ppp2ppp/8/3pp3/4P3/8/PPPP1PPP/RNBQKBNR', NF3 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R', BOTH = 'rnbqkbnr/ppp2ppp/8/3pp3/4P3/5N2/PPPP1PPP/RNBQKB1R';
        for (const variant of ['trapdoor', 'chess']) {
            c.config.variant = variant; fresh(START + ' w KQkq - 0 1');
            await tick(E4); await tick(E5);
            const waits = []; for (let i = 0; i < 6; i++) waits.push(await tick(D5));
            eq(`screen: a premove on the board (${variant}) is not a move that was played`, [...new Set(waits)], [E5 + ' w 2']);
            eq('...and when it goes out together with the answer, both plies are taken', await tick(BOTH), BOTH + ' w 3');
            fresh(START + ' w KQkq - 0 1'); await tick(E4); await tick(E5); await tick(NF3);
            eq('...a move that is taken back is taken back here too', [await tick(E5), await tick(NF3)], [E5 + ' w 2', NF3 + ' b 2']);
            const back3 = []; for (const x of [E4, START, E5, NF3]) back3.push(await tick(x));
            eq('...stepping back through the game and on again keeps the line', back3, [E4 + ' b 1', START + ' w 1', E5 + ' w 2', NF3 + ' b 2']);
            // Bc4 read while the bishop passes e2
            const slide = NF3.replace('PPPP1PPP/RNBQKB1R', 'PPPPBPPP/RNBQK2R'), there = slide.replace('4P3', '2B1P3').replace('PPPPBPPP', 'PPPP1PPP'), NC6 = BOTH.replace('rnbqkbnr/ppp2ppp/8/3pp3', 'r1bqkbnr/pppp1ppp/2n5/4p3');
            await tick(NC6); const NC = (p) => p.replace('rnbqkbnr/pppp1ppp/8', 'r1bqkbnr/pppp1ppp/2n5');
            eq('...a man read on its way is put where it ends up, with the same side to move', [await tick(NC(slide)), await tick(NC(there))], [NC(slide) + ' b 3', NC(there) + ' b 3']);
            // held with the wrong side to move, and Black's queen read on her way: the side comes right with that move
            const Q = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/5N2/PPPP1PPP/RNBQKB1R'; fresh(Q + ' w KQkq - 0 2');
            eq('...also when the side to move was guessed wrong', [await tick(Q.replace('rnbqkbnr/ppp1pppp', 'rnb1kbnr/pppqpppp')), await tick(Q.replace('rnbqkbnr/ppp1pppp/8', 'rnb1kbnr/ppp1pppp/3q4'))], ['rnb1kbnr/pppqpppp/8/3p4/4P3/5N2/PPPP1PPP/RNBQKB1R w 3', 'rnb1kbnr/ppp1pppp/3q4/3p4/4P3/5N2/PPPP1PPP/RNBQKB1R w 3']);
            // a jump that looks like a premove, and stays: Black's knight is out, and nothing else changed
            fresh(START + ' w KQkq - 0 1'); await tick(E4); await tick(E5); const jump = E5.replace('rnbqkbnr/pppp1ppp/8', 'r1bqkbnr/pppp1ppp/2n5'), long = [];
            for (let i = 0; i < 40; i++) long.push((await tick(jump)).split(' ')[0]);
            eq('...what looks like a premove is taken after 20 seconds', [long[38], long[39]], [E5, jump]);
            // White's d4 is shown for longer than that, then Nc6 comes and it goes out: every later move is seen as it is played
            fresh(START + ' w KQkq - 0 1'); await tick(E4); await tick(E5); await tick(NF3);
            const D4 = 'rnbqkbnr/pppp1ppp/8/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R', afterwards = [];
            for (let i = 0; i < 45; i++) await tick(D4);
            const game = ['r1bqkbnr/pppp1ppp/2n5/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R', 'r1bqkbnr/pppp1ppp/2n5/8/3pP3/5N2/PPP2PPP/RNBQKB1R', 'r1bqkbnr/pppp1ppp/2n5/8/3NP3/8/PPP2PPP/RNBQKB1R', 'r1bqkb1r/pppp1ppp/2n2n2/8/3NP3/8/PPP2PPP/RNBQKB1R'];
            for (const x of game) afterwards.push(await tick(x));
            eq('...and a premove that lasted longer does not leave the wrong side to move', afterwards.map(f => f.split(' ').slice(0, 2).join(' ')).slice(1), [game[1] + ' w', game[2] + ' b', game[3] + ' w']);
            // the pointer rests on b8: the knight reads white, then as nothing; the game goes on under it
            fresh(START + ' w KQkq - 0 1'); await tick(E4); await tick(E5); c.msg = '';
            const odd = (p, man) => swap(p, 1, man), under = []; for (let i = 0; i < 12; i++) under.push(await tick(odd(E5, 'N')));
            eq('...a man that changes where it stands is no move', [[...new Set(under)], await tick(odd(NF3, 'N')), c.msg], [[E5 + ' w 2'], NF3 + ' b 2', '']);
            fresh(START + ' w KQkq - 0 1'); await tick(E4);
            const lifted = []; for (let i = 0; i < 19; i++) lifted.push(await tick(odd(E4, '.')));
            eq('...nor one that is lifted, and its move is still seen', [[...new Set(lifted)], await tick(E4.replace('rnbqkbnr/pppppppp/8', 'r1bqkbnr/pppppppp/2n5'))], [[E4 + ' b 1'], E4.replace('rnbqkbnr/pppppppp/8', 'r1bqkbnr/pppppppp/2n5') + ' w 2']);
            // the same unexplained picture is looked up once while it stays, and again after another one; the wait counts on
            vm.runInContext('var looked = 0, explain0; if (!explain0) { explain0 = follow_explain; follow_explain = (...a) => { looked++; return explain0(...a); }; }', c);
            const JUNK = '4k3/8/8/8/3Q4/8/8/4K3', cost = async (...pics) => { const at = []; for (const x of pics) { c.looked = 0; await tick(x); at.push(c.looked); } return at; };
            fresh(START + ' w KQkq - 0 1'); await tick(E4);
            eq('...a picture that no move explains costs one search, not one per read', [await cost(JUNK, JUNK, JUNK), c.setup_fen.split(' ')[0], await cost(JUNK), c.setup_fen.split(' ')[0]], [[1, 0, 0], E4, [0], JUNK]);
            fresh(START + ' w KQkq - 0 1'); await tick(E4);
            const man = variant === 'chess' ? 'b' : '.';   // three bishops beside eight pawns: a Trap Door engine refuses that
            for (let i = 0; i < 20; i++) lifted.push(await tick(odd(E4, man)));
            eq('...but a screen that keeps saying so is believed in the end', lifted.slice(-2).map(f => f.split(' ')[0]), [E4, odd(E4, man)]);
        }
        c.config.variant = 'trapdoor'; fresh(START + ' w KQkq - 0 1');
        const count = (movesLeft, mover) => ({dropped: false, movesLeft, mover});
        eq('screen: a box that counts late does not hold the number back', [await tick(E4, count(12, 'w')), await tick(E5, count(12, 'b')), await tick(E5, count(11, 'b'))], [E4 + ' b 1', E5 + ' w 2', E5 + ' w 2']);
        fresh(START + ' w KQkq - 0 1'); await tick(E4, count(12, 'w')); await tick(E5, count(12, null));
        eq('...also when the player holds the man over its square for seconds', [await tick(E5, count(12, null)), await tick(E5, count(12, null)), await tick(E5, count(12, null)), await tick(E5, count(12, null))].pop(), E5 + ' w 2');
        fresh(E5 + ' w KQkq - 0 6');
        eq('...a wrong number is put right while the board stands still, after three reads', [await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b'))], [E5 + ' w 6', E5 + ' w 6', E5 + ' w 2']);
        fresh(E5 + ' b KQkq - 0 2');
        eq('...and so is a guessed side to move', [await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b'))], [E5 + ' b 2', E5 + ' b 2', E5 + ' w 2']);
        fresh(E5 + ' w KQkq - 0 2'); c.setup_fen = E5 + ' b KQkq - 0 2';
        eq('...but not what the user set by hand', [await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b')), await tick(E5, count(11, 'b'))].pop(), E5 + ' b 2');
        fresh(START + ' w KQkq - 0 1'); await tick(E4);
        eq('...nor one that a move showed', [await tick(E4, count(null, 'b')), await tick(E4, count(null, 'b')), await tick(E4, count(null, 'b')), await tick(E4, count(null, 'b'))].pop(), E4 + ' b 1');
        // something lies over the board after the drop: no board was measured, so nothing is believed
        eq('...after the drop, a read without a measured board changes nothing', (await mis(at(27).fen, Array(5).fill('8/8/3k4/8/8/3K4/8/8'), null)).every(f => f === at(27).fen), true);
        eq("...and Black's 12th move, still in the box, keeps its number", c.trapdoor_follow_from(at(23).fen, {dropped: false, movesLeft: 0}).split(' ')[5], '12');
        // an impossible board is never held: the engine answers it with an error (24.12.2026)
        const legal = (fen) => vm.runInContext('is_legal_position', c)(fen), K = '4k3/8/8/8/8/8/8/4K3';
        eq('screen: what a Trap Door engine refuses is not legal here either', ['P3k3/8/8/8/8/8/8/4K3 w', '4k3/8/8/8/8/8/8/p3K3 w', '4k3/pppppppp/p7/8/8/8/8/4K3 w', 'qq2k3/pppppppp/8/8/8/8/8/4K3 w', '4k3/8/8/8/8/N7/PPPPPPPP/NN2K3 w', '4k3/8/8/8/8/8/8/4K2R b', '4k3/8/8/8/8/8/4R3/4K3 w', '8/3k4/8/8/3R4/8/3K4/8 w']
            .map((f, i) => legal(f + ' - - 0 ' + (i === 7 ? 13 : 5))), [false, false, false, false, false, true, false, false]);
        eq('...promoted men, a side in check and a king that fell are', [K + ' w', 'qqqqkqqq/8/8/8/8/8/8/4K3 b', '4k3/8/8/8/8/8/4R3/4K3 b'].map(f => legal(f + ' - - 0 5')).concat(legal('8/3k4/8/8/3R4/8/8/8 b - - 0 13'), plies.every((_, i) => legal(at(i).fen))), [true, true, true, true, true]);
        const pawns8 = swap(E5, 3, 'P');   // a white pawn read on d8
        for (const variant of ['trapdoor', 'chess']) {
            c.config.variant = variant; fresh(START + ' w KQkq - 0 1'); await tick(E4); await tick(E5); c.shown.length = 0;
            const covered = []; for (let i = 0; i < 45; i++) covered.push(await tick(pawns8));
            eq(`screen: following keeps the position when the screen reads as an impossible board (${variant}), and says so`, [[...new Set(covered)], c.shown.length, /not legal/.test(c.msg)], [[E5 + ' w 2'], 0, true]);
            eq('...the line goes on when the board is seen again', [await tick(E5), c.msg, await tick(E4), await tick(E5), await tick(NF3)], [E5 + ' w 2', 'Following the screen', E4 + ' b 1', E5 + ' w 2', NF3 + ' b 2']);
        }
        c.config.variant = 'trapdoor';
        // standard chess keeps its own rules
        c.config.variant = 'chess'; c.setup_fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - - 0 1'; c.answer = {placement: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR'}; await c.snap_follow_tick();
        eq('screen: standard chess is followed as before', c.setup_fen.split(' ').slice(0, 2).join(' '), 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b');
        c.config.variant = 'trapdoor';
    })().catch(e => { fails++; console.log('FAIL screen: following threw: ' + (e && e.stack || e)); });

    // the buttons that put a guessed number right
    const el = () => ({attrs: {}, on: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(k, f) { this.on[k] = f; }}), box = {value: ''}, applied = [];
    const line = {hidden: true, kids: [], set textContent(v) { this.text = v; this.kids = []; }, get textContent() { return this.text; }, append(...k) { this.kids.push(...k); }};
    const ui = vm.createContext({Chess, config: {variant: 'trapdoor'}, setup_fen: '', trap_ring_fen: '', i18n: (k, d, v) => d.replace(/\{(\w+)\}/g, (_, n) => v[n]), document: {createElement: el},
        PANEL_ROOT: {getElementById: id => ({board: {classList: {toggle() {}}}, 'trap-line': line, setup_fen_input: box})[id] || null}, apply_setup_fen: (keep) => applied.push([box.value, keep])});
    ui.popup = ui;
    vm.runInContext(fn('paint_trap_ring', 'trap_count_button', 'trapdoor_possible', 'is_legal_position'), ui);
    const paint = (fen, held = true) => { ui.setup_fen = held ? fen : ''; ui.trap_ring_fen = ''; ui.paint_trap_ring(fen); return line.kids.map(k => !k.disabled); };
    const possible = (placement) => ui.is_legal_position(placement + ' w - - 0 9');
    eq('screen: a Trap Door board is refused with a pawn on a back rank, more men than promotions make, or a king that can be taken',
       ['4k3/8/8/8/8/3PP3/3QK3/8', '4k2p/8/8/8/8/3PP3/3QK3/8', '4k3/8/8/8/PPPPPPPP/3QQ3/4K3/8', '4k3/8/8/8/8/3PP3/4K3/4R3', '4k3/8/8/8/4R3/3P4/3K4/8'].map(possible), [true, false, false, true, false]);
    const first = at(0).fen, last = at(23).fen;
    eq('screen: a position you set has two buttons for the moves left, one from the page and one that dropped have none', [paint(first), paint(last), paint(at(9).fen), paint(at(9).fen, false), paint(at(25).fen), paint('8/3k4/8/8/8/3K4/8/8 b - - 0 12')],
       [[true, false], [false, true], [true, true], [], [], [false, true]]);
    paint(at(9).fen); line.kids[0].on.click(); paint(at(9).fen); line.kids[1].on.click();
    eq('...each sets the move number and keeps following', applied, [[at(9).fen.replace(/\d+$/, '6'), true], [at(9).fen.replace(/\d+$/, '4'), true]]);
}

// ---- the camera button from the capture to the held position ----
(async () => {
    const src = panelSource(), views = [], c = vm.createContext({console, Chess, i18n: (k, d) => d, views});
    c.popup = c;
    vm.runInContext(`var config = {variant: 'trapdoor'}, setup_fen = '', snap_crop = null, last_eval = {}, prev_ply_count, opp_spend, opp_clock_mark, last_our_eval, opp_turn_at,
        explorer_out_of_book, explorer_data, explorer_empty_streak, turn, setup_view, snap_flipped, PANEL_BOOTED = true, snap_gen = 0, ENGINE_CLIENT = 'x', PANEL_ROOT = {getElementById: () => null},
        board = {orientation(v) { views.push(v); }}, setup_fen_msg = () => {}, request_drag_select = () => { drags++; }, snap_follow_stop = () => {}, update_snap_follow_button = () => {}, panel_line_reset = () => {},
        abandon_search = () => {}, on_new_pos = (f) => { turn = f.split(' ')[1]; }, resolve_click_tab = async () => 1, err_line = (k) => k, err_code_line = () => '', download_progress_text = () => '', render_unsure = () => {};
        var snap_impossible = true, drags = 0, cleared = 0; function snap_line_clear() { cleared++; }
        ` + ['forget_book', 'forget_opponent_pace', 'rotate_fen_180', 'rotate_square_180', 'flip_fen_turn', 'trapdoor_possible', 'is_legal_position', 'trapdoor_least_move', 'fen_cells', 'trapdoor_read_fen', 'snap_position', 'illegal_read_text', 'hold_read', 'hold_position', 'orient_held_board'].map(n => declSrc(src, n)).join('\n'), c);
    const asked = [], press = async (answer) => { c.chrome = {runtime: {onMessage: {addListener() {}, removeListener() {}}, sendMessage: async (m) => { asked.push(m.captureAndRecognize.variant); return {low: [], unresolved: [], ...answer}; }}};
        await vm.runInContext('snap_position({x: 0, y: 0, w: 8, h: 8})', c); return [c.setup_fen.split(' ').slice(0, 2).join(' '), c.setup_fen.split(' ')[5], c.turn, c.setup_view, c.snap_flipped, views.at(-1)]; };
    const p = at(11), q = at(26);
    eq('screen: the camera button holds the read with its side and number, and the board stays as it was seen', await press({placement: p.placement, upsideDown: false, trapdoor: {dropped: false, movesLeft: 6, mover: 'w'}}),
       [p.fen.split(' ').slice(0, 2).join(' '), '6', 'b', 'white', false, 'white']);
    eq('...from the side of Black', await press({placement: turned(p.placement), upsideDown: true, trapdoor: {dropped: false, movesLeft: 7, mover: 'w'}}), [p.fen.split(' ').slice(0, 2).join(' '), '6', 'b', 'black', true, 'black']);
    eq('...and when the pawns cannot say, the side of the read before is kept', await press({placement: turned(q.placement), upsideDown: null, trapdoor: {dropped: true, movesLeft: null, mover: 'b'}}), [q.fen.split(' ').slice(0, 2).join(' '), '13', 'w', 'black', true, 'black']);
    eq('...the reader is told the variant', asked, Array(3).fill('trapdoor'));
    eq('...and each read starts a new line, for following, which leaves the message with the squares to fix alone', [c.cleared, c.snap_own === c.setup_fen, c.snap_impossible], [3, true, false]);
    const kept = c.setup_fen; await press({placement: 'P' + p.placement.slice(1), upsideDown: false, trapdoor: {dropped: false, movesLeft: 6, mover: 'w'}});
    eq('...an impossible read is not held, and a box can be dragged instead', [c.setup_fen === kept, c.drags], [true, 1]);
})().catch(e => { fails++; console.log('FAIL screen: the camera button threw: ' + (e && e.stack || e)); });
