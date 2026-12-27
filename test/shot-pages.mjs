// The pages behind the panel in the README pictures: stand-ins with the markup the content script reads, served by
// screenshots.mjs at the site's address. No site is contacted, so a picture never holds a real player or a real game,
// and a site that turns an automated browser away cannot stop it. The panel and everything in it is the real one.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p, enc = 'utf8') => fs.readFileSync(path.join(ROOT, p), enc);
const PIECES = Object.fromEntries(['w', 'b'].flatMap(c => [...'PNBRQK'].map(t => [c + t,
    `data:image/png;base64,${read(`res/chesspieces/classic/${c}${t}.png`, 'base64')}`])));
const CHESS = read('lib/chess.js');
const LIGHT = '#f0d9b5', DARK = '#b58863', B = 600, S = B / 8;   // board and square in CSS pixels
const BOARD_AT = 'position:absolute;left:20px;top:20px';
const checker = (light, dark, size) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 2 2' shape-rendering='crispEdges'><path fill='${light}' d='M0 0h2v2H0z'/><path fill='${dark}' d='M1 0h1v1H1zM0 1h1v1H0z'/></svg>`)}") 0 0/${2 * size}px ${2 * size}px`;

const page = (title, css, body, script = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;height:100%;background:#1c1b19;color:#c8c6c2;font:16px/1.4 system-ui,sans-serif;overflow:hidden}${css}</style>
<body>${body}${script && `<script>${script}</script>`}</body></html>`;

// [{c: 'w', t: 'K', col, row}] of a FEN, as White sees the board
function men(fen) {
    const out = [];
    fen.split(' ')[0].split('/').forEach((line, row) => {
        let col = 0;
        for (const ch of line) {
            if (/\d/.test(ch)) { col += +ch; continue; }
            out.push({c: ch < 'a' ? 'w' : 'b', t: ch.toUpperCase(), col: col++, row});
        }
    });
    return out;
}

const NAMES = {P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king'};
const GROUND_CSS = `.main-board{${BOARD_AT};width:${B}px;height:${B}px}cg-container{position:absolute;width:${B}px;height:${B}px}
cg-board{position:absolute;inset:0;border-radius:4px;background:${checker(LIGHT, DARK, S)}}
cg-board>*{position:absolute;left:0;top:0;width:${S}px;height:${S}px;background-size:cover}piece{transition:transform .18s}
square.last-move{background:rgba(155,199,0,.41)}square.selected{background:rgba(20,85,30,.5)}
coords{position:absolute;pointer-events:none;font:600 13px system-ui,sans-serif}coords.ranks{right:4px;top:0;height:100%}coords.files{left:0;bottom:2px;width:100%;display:flex}
coords.ranks coord{display:block;height:${S}px;padding-top:2px;box-sizing:border-box}coords.files coord{width:${S}px;padding-left:4px;box-sizing:border-box}
coord:nth-child(odd){color:${LIGHT}}coord:nth-child(even){color:${DARK}}
${Object.entries(PIECES).map(([k, uri]) => `piece.${k[0] === 'w' ? 'white' : 'black'}.${NAMES[k[1]]}{background-image:url(${uri})}`).join('')}`;
const ground = (fen, black) => {
    const at = ({col, row}) => black ? `translate(${(7 - col) * S}px, ${(7 - row) * S}px)` : `translate(${col * S}px, ${row * S}px)`;
    const list = (s) => (black ? [...s].reverse() : [...s]).map(x => `<coord>${x}</coord>`).join('');
    return `<div class="main-board"><div class="cg-wrap orientation-${black ? 'black' : 'white'}"><cg-container><cg-board>${
        men(fen).map(m => `<piece class="${m.c === 'w' ? 'white' : 'black'} ${NAMES[m.t]}" style="transform: ${at(m)};"></piece>`).join('')
    }</cg-board><coords class="ranks${black ? ' black' : ''}">${list('87654321')}</coords><coords class="files${black ? ' black' : ''}">${list('abcdefgh')}</coords></cg-container></div></div>`;
};

// lichess's analysis board. It states the position in the address, or in its move list after the variant's start (`sans`).
export const analysis = (fen, variant = 'fromPosition', sans = []) => ({
    url: `https://lichess.org/analysis/${variant}${sans.length ? '' : '/' + fen.replace(/ /g, '_')}`,
    html: page('Analysis board', GROUND_CSS, `<main class="analyse">${ground(fen, / b /.test(fen))}<div class="tview2" hidden>${
        sans.map((san, i) => `<move p="/?${'ab'.repeat(i + 1)}"${i === sans.length - 1 ? ' class="active"' : ''}><san>${san}</san></move>`).join('')}</div></main>`),
});

// Puzzles made up for these pictures. `fen` is the board before the other side's last move and `moves` begins with that move, as in
// lichess's puzzle file, so the same list fills the database.
export const PUZZLES = [
    {fen: 'r4rk1/pp4pp/7N/8/2Q5/7P/1q3PP1/6K1 b - - 0 1', moves: 'g8h8 c4g8 f8g8 h6f7'},
    {fen: '3q2k1/pp3p1p/6p1/8/4N3/1P6/P4PPP/6K1 b - - 0 1', moves: 'd8d5 e4f6 g8g7 f6d5'},
    {fen: '6k1/R7/5N1p/4p3/3r4/8/5PPP/6K1 b - - 0 1', moves: 'g8h8 a7h7'},
    {fen: '3q4/pp6/4k1p1/7p/8/1P5P/P4PP1/R5K1 b - - 0 1', moves: 'e6d5 a1d1 d5c6 d1d8'},
    {fen: '5k2/pR3p2/6p1/7p/7P/r7/5PP1/2R3K1 b - - 0 1', moves: 'f8e8 c1c8'},
];
export const puzzleCsv = () => PUZZLES.map((p, i) => `made${i},${p.fen},${p.moves}`).join('\n') + '\n';

// lichess's puzzle page: it takes the two clicks of a move, answers from the solution and puts up the next puzzle
export const puzzles = () => ({
    url: 'https://lichess.org/training/mix',
    html: page('Puzzles', `${GROUND_CSS}.say{position:absolute;left:640px;top:590px;font-size:17px}`,
        `<main class="puzzle">${ground('8/8/8/8/8/8/8/8 w - - 0 1', false)}</main><div class="say"></div>`,
        `${CHESS}\n(${puzzleScript})(${JSON.stringify(PUZZLES)}, ${S}, ${JSON.stringify(NAMES)})`),
});
function puzzleScript(list, size, names) {
    const board = document.querySelector('cg-board'), F = 'abcdefgh', say = document.querySelector('.say');
    const at = (sq) => `translate(${F.indexOf(sq[0]) * size}px, ${(8 - sq[1]) * size}px)`;
    const mark = (name, sq) => { const e = document.createElement('square'); e.className = name; e.style.transform = at(sq); board.prepend(e); };
    let game, line, n = 0, held = null;
    window.solved = 0;
    const draw = () => {
        board.innerHTML = '';
        for (const f of F) for (let r = 1; r < 9; r++) {
            const p = game.get(f + r);
            if (!p) continue;
            const e = document.createElement('piece');
            e.className = `${p.color === 'w' ? 'white' : 'black'} ${names[p.type.toUpperCase()]}`;
            e.style.transform = at(f + r);
            board.append(e);
        }
    };
    const play = (uci) => {
        const m = game.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        held = null;
        draw();
        mark('last-move', m.from); mark('last-move', m.to);
    };
    const next = () => {
        const p = list[n++ % list.length];
        game = new Chess('chess', p.fen); line = p.moves.split(' '); say.textContent = 'White to play';
        history.replaceState(null, '', '/training/mix/made' + n);
        draw();
        setTimeout(() => play(line.shift()), 100);   // longer, and the panel searches the position before the puzzle
    };
    document.addEventListener('mousedown', (e) => {
        const b = board.getBoundingClientRect(), x = Math.floor((e.clientX - b.x) / size), y = Math.floor((e.clientY - b.y) / size);
        if (x < 0 || x > 7 || y < 0 || y > 7 || !line.length) return;
        const sq = F[x] + (8 - y);
        if (game.get(sq)?.color === game.turn()) { held = sq; draw(); mark('selected', sq); return; }
        if (!held || !line[0].startsWith(held + sq)) return;
        play(line.shift());
        if (line.length) { setTimeout(() => play(line.shift()), 500); return; }
        say.textContent = 'Solved';
        window.solved++;
        setTimeout(next, 1100);
    }, true);
    next();
}

// chess.com's four-player board, Teams: `moves` are the moves so far, one seat after the other
const SEATS = ['#d24b4b', '#4b7fd2', '#d9b036', '#43a35f'];
export const fourPlayer = (moves) => {
    const q = B / 14, F = 'abcdefghijklmn', on = new Map(), rank = (i) => 'RNBQKBNR'[i], put = (sq, t, c) => on.set(sq, {t, c});
    for (let i = 0; i < 8; i++) {
        put(F[i + 3] + 1, rank(i), 0); put(F[i + 3] + 2, 'P', 0); put(F[i + 3] + 14, rank(7 - i), 2); put(F[i + 3] + 13, 'P', 2);
        put('a' + (i + 4), rank(7 - i), 1); put('b' + (i + 4), 'P', 1); put('n' + (i + 4), rank(i), 3); put('m' + (i + 4), 'P', 3);
    }
    const last = [];
    moves.forEach((m, i) => {
        const [from, to] = m.split('-');
        on.set(to, on.get(from)); on.delete(from);
        if (i >= moves.length - 3) last.push([from, i % 4], [to, i % 4]);
    });
    const xy = (sq) => [F.indexOf(sq[0]), 14 - sq.slice(1)], corner = (x, y) => (x < 3 || x > 10) && (y < 3 || y > 10);
    let cells = '';
    for (let y = 0; y < 14; y++) for (let x = 0; x < 14; x++)
        if (!corner(x, y)) cells += `<i style="left:${x * q}px;top:${y * q}px;background:${(x + y) % 2 ? '#dadada' : '#adadad'}"></i>`;
    for (const [sq, c] of last) cells += `<i style="left:${xy(sq)[0] * q}px;top:${xy(sq)[1] * q}px;background:${SEATS[c]}66"></i>`;
    const labels = [...F].map((f, i) => `<text x="${i + .82}" y="13.93" font-size=".2">${f}</text><text x=".04" y="${i + .22}" font-size=".2">${14 - i}</text>`).join('');
    const tint = (p) => `background:url(${PIECES['w' + p.t]}) center/cover,${SEATS[p.c]};background-blend-mode:multiply;-webkit-mask:url(${PIECES['w' + p.t]}) center/cover`;
    const seat = (name, c, style) => `<div class="seat" style="background:${SEATS[c]};${style}">${name}</div>`;
    return {
        url: 'https://www.chess.com/variants/4-player-chess/analysis',
        html: page('4 Player Chess', `.TheBoard-layers,.TheBoard-squares,.TheBoard-layers>svg{position:absolute;width:${B}px;height:${B}px}.TheBoard-layers{${BOARD_AT}}
.TheBoard-squares i,.piece{position:absolute;width:${q}px;height:${q}px}.TheBoard-layers>svg{pointer-events:none;fill:#777}
.seat{position:absolute;width:104px;padding:7px 0;border-radius:4px;text-align:center;color:#fff;font-weight:600;font-size:15px}`,
        `<div class="TheBoard-layers"><div class="TheBoard-squares">${cells}${[...on].map(([sq, p]) =>
            `<div class="piece" data-piece="${p.t}" data-color="${p.c}" style="${tint(p)};transform: translate(${xy(sq)[0] * q}px, ${xy(sq)[1] * q}px)"></div>`).join('')}</div>
<svg class="Coordinates-component" viewBox="0 0 14 14">${labels}</svg>${seat('Yellow', 2, 'left:12px;top:46px')}${seat('Green', 3, 'right:12px;top:46px')}
${seat('Blue', 1, 'left:12px;bottom:46px')}${seat('Red', 0, 'right:12px;bottom:46px')}</div>
<div class="game-details-type" style="position:absolute;left:640px;top:590px">2 | 10 Teams</div>
<div class="moves-moves-list" hidden>${moves.map(m => `<span class="moves-table-cell moves-move">${m}</span>`).join('')}</div>`),
    };
};

// TakeTakeTake: a canvas without any board in the DOM; the moves are in the page's React tree (see tt-probe.js)
export const canvasBoard = (sans) => ({
    url: 'https://taketaketake.com/play',
    html: page('Game', `canvas{${BOARD_AT};width:${B}px;height:${B}px;border-radius:4px}`, `<canvas class="aspect-square" width="${2 * B}" height="${2 * B}"></canvas>`,
        `${CHESS}\n(${canvasScript})(${JSON.stringify(sans)}, ${JSON.stringify(PIECES)}, ${2 * S})`),
});
function canvasScript(sans, uris, s) {
    const g = new Chess(), cv = document.querySelector('canvas'), x = cv.getContext('2d'), nodes = {n0: {childIds: ['n1']}};
    let last;
    sans.forEach((san, i) => { last = g.move(san); nodes['n' + (i + 1)] = {san: last.san, uci: last.from + last.to, childIds: ['n' + (i + 2)]}; });
    const game = {_snapshot: {context: {color: 'black'}}};
    const board = {_snapshot: {context: {gameTree: {rootId: 'n0', positions: nodes}, parentRef: game, playerColor: 'black'}}, subscribe: () => ({unsubscribe() {}})};
    cv.__reactFiber$made = {memoizedProps: {actor: board}, return: null};
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
        const sq = 'hgfedcba'[c] + (r + 1), dark = (r + c) % 2, p = g.get(sq);
        x.fillStyle = sq === last.from || sq === last.to ? (dark ? '#a99be8' : '#cfc7ff') : dark ? '#887ca0' : '#b2abc4';
        x.fillRect(c * s, r * s, s, s);
        if (!p) continue;
        const im = new Image();
        im.onload = () => x.drawImage(im, c * s, r * s, s, s);
        im.src = uris[p.color + p.type.toUpperCase()];
    }
}

// a video that shows a board, on a site the extension knows nothing about
export const video = (fen, last) => {
    const s = 66, at = ({col, row}) => `left:${col * s}px;top:${row * s}px`, hl = (sq) => at({col: 'abcdefgh'.indexOf(sq[0]), row: 8 - sq[1]});
    return {
        url: 'https://video.example/watch',
        html: page('A chess video', `.v{position:absolute;left:20px;top:20px;width:940px;height:${8 * s}px;background:#0b0b0b;border-radius:8px;overflow:hidden}
.b{position:absolute;left:0;top:0;width:${8 * s}px;height:${8 * s}px;background:${checker('#ebecd0', '#739552', s)}}.b>*{position:absolute;width:${s}px;height:${s}px}
.bar{position:absolute;left:20px;top:${8 * s + 32}px;width:940px;height:4px;background:#4a4a4a;border-radius:2px}.bar i{display:block;width:38%;height:4px;background:#d33;border-radius:2px}`,
        `<div class="v"><div class="b">${last.map(q => `<i style="${hl(q)};background:rgba(255,255,51,.5)"></i>`).join('')}${
            men(fen).map(m => `<img src="${PIECES[m.c + m.t]}" style="${at(m)}">`).join('')}</div>
<div style="position:absolute;left:${8 * s + 28}px;top:36px;font-size:26px;line-height:1.3">Lesson 3<br><b>The king<br>in the middle</b></div></div><div class="bar"><i></i></div>
<div style="position:absolute;left:20px;top:${8 * s + 46}px;font-size:20px;font-weight:600">Chess lesson 3: the king in the middle</div>`),
    };
};
