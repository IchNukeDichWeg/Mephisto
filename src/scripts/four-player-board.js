// Four-player chess: reading the position off the page and playing a move there. A page script: it shares one
// scope with content-script.js, which finds this board by is4PC() and leaves both to this file.

// FOUR-PLAYER CHESS (chess.com /variants/4-player-*): a 14x14 board with cut corners, four seats and
// FEN4, none of which chess.js can represent, so this adapter builds FEN4 from the DOM for Tetrarch.
// Measured on a live rotated game:
//   * `data-color` is a COLOUR identity (0=R 1=B 2=Y 3=G), not a seat position;
//   * the board rotates your seat to the bottom and re-renders its coordinate labels, so orientation
//     is READ from those labels, for any seat.

const FOURPC_SEATS = ['R', 'B', 'Y', 'G'];              // FEN4's array order, and data-color's
const FOURPC_FILES = 'abcdefghijklmn'.split('');
// each seat's back row between its rook corners; setups only move the king between index 7 and 8
const FOURPC_BACK = {R: ['rank', 1], B: ['file', 'a'], Y: ['rank', 14], G: ['file', 'n']};
let fourPCPrev = null;   // previous board, for the en-passant diff
let fourPCPrevKey = null, fourPCEp = null;   // ...its identity, and the field that diff produced
let fourPCTurn = null;   // last KNOWN side to move; sticky across scrapes that saw no move
let fourPCLastMover = null;   // {seat, lastFilled, key}: the last clean diff's mover, while the table lags
let fourPCFilled = -1;   // the last scrape's lastFilled: a table that got shorter means a move was taken back
let fourPCCastleMem = null;   // seat -> {k, short, long}: castling rights only ever DECREASE in a game
// keyed by path: chess.com is an SPA, and a new game's first scrape diffed against a leftover board
let fourPCPrevPath = null;
function fourPCResetIfNavigated() {
    if (fourPCPrevPath === location.pathname) return;
    fourPCPrevPath = location.pathname;
    fourPCPrev = fourPCPrevKey = fourPCEp = fourPCTurn = fourPCLastMover = fourPCCastleMem = null;
}

// The 4PC lane's failure reason, to the PAGE console once per reason: bgLog is quiet while you watch.
const fourPCSeen = new Set();
function fourPCFail(reason) {
    lastScrapeFail = '4PC: ' + reason;
    scrapeFail4pc = reason;
    if (fourPCSeen.has(reason)) return;
    fourPCSeen.add(reason);
    console.warn(`Mephisto 4PC: ${reason}`);
}

function is4PC() {
    return !!ccVariantSlug()?.startsWith('4-player');
}

// Clicking is gated harder: a real game (/variants/<slug>/game/<id>) or the analysis board (your own
// board; measured: /variants/4-player-chess/analysis). Never the lobby preview or the setup pages.
function is4PCGame() {
    return site === 'chesscom'
        && /^\/variants\/4-player[\w-]*\/(game\/\d+|analysis)/.test(location.pathname);
}

// Whose turn it is, as a pure function of the page (elimination has never been seen live, so a
// synthetic position is its only test).
//
//   lastFilled -- index of the last filled cell in the four-column move table, or -1 before any move
//   movedSeat  -- the seat the BOARD DIFF says just moved, when the two disagree
//   isAlive    -- seat -> does it still have a king
function fourPCTurnFrom(lastFilled, movedSeat, isAlive) {
    const nextLiving = (from) => {
        let i = FOURPC_SEATS.indexOf(from);
        for (let n = 0; n < 4; n++) {
            i = (i + 1) % 4;
            if (isAlive(FOURPC_SEATS[i])) return FOURPC_SEATS[i];
        }
        return FOURPC_SEATS[(FOURPC_SEATS.indexOf(from) + 1) % 4]; // nobody left; the game is over
    };
    // the board repaints before the move table, so the diff's seat is the fresher
    const lastMover = movedSeat || (lastFilled >= 0 ? FOURPC_SEATS[lastFilled % 4] : null);
    if (lastMover) return nextLiving(lastMover);
    return isAlive('R') ? 'R' : nextLiving('R');
}

function fourPCGeometry() {
    const geo = labelGeometry(14);
    return (typeof geo === 'string') ? fourPCFail(geo) || null : geo;
}

// {square: {seat, type, dead?}}, or null while a piece slides. Corners carry data-invisible and are skipped; FEN4
// writes them as ordinary empty squares anyway (RULES.md 11.2).
function fourPCBoard(geo) {
    const pieces = theBoardPieces(geo.size).filter(p => !p.invisible);
    if (pieces.some(p => p.moving)) return null;
    const board = {};
    for (const {col, row, type, code, dead} of pieces) {
        // a missing or foreign colour code is skipped: +'' is 0, which read a colourless node as Red
        const sq = squareName(geo, col, row), seat = /^[0-3]$/.test(code) ? FOURPC_SEATS[+code] : null;
        if (!sq || !type || !seat) continue;
        // data-dead (the 8x8 readers drop it): an eliminated FFA seat's pieces still stand and block, so
        // they are kept for occupancy, but never over a live occupant, and alive() skips a dead king.
        // Elimination has never been seen live; this follows the 8x8 TheBoard's attribute.
        if (dead && board[sq] && !board[sq].dead) continue;
        board[sq] = dead ? {seat, type, dead: true} : {seat, type};
    }
    return board;
}

const fourPCSquare = (seat, i) =>
    FOURPC_BACK[seat][0] === 'rank' ? FOURPC_FILES[i - 1] + FOURPC_BACK[seat][1] : FOURPC_BACK[seat][1] + i;

// Castling rights, derived (RULES.md 6.1): the king starts at index 7 or 8 with rooks at 4 and 11,
// SHORT is the nearer end; a king off its home square loses both (a missed castle costs a move, an
// invented one an illegal move). 7 and 8 are both home squares, so one board cannot say "unmoved":
// the rights are ANDed with earlier scrapes of this game, and a king ever seen elsewhere loses both.
function fourPCCastling(board) {
    const short = [], long = [];
    if (!fourPCCastleMem) fourPCCastleMem = {};
    for (const seat of FOURPC_SEATS) {
        let kingIdx = null;
        for (const i of [7, 8]) {
            const p = board[fourPCSquare(seat, i)];
            if (p && p.seat === seat && p.type === 'K') kingIdx = i;
        }
        const rookAt = (i) => {
            const p = board[fourPCSquare(seat, i)];
            return (p && p.seat === seat && p.type === 'R') ? 1 : 0;
        };
        const s = kingIdx === null ? 0 : rookAt(kingIdx === 8 ? 11 : 4);
        const l = kingIdx === null ? 0 : rookAt(kingIdx === 8 ? 4 : 11);
        const m = fourPCCastleMem[seat];
        if (!m) fourPCCastleMem[seat] = {k: kingIdx, short: s, long: l};
        else if (m.k !== kingIdx) m.short = m.long = 0;
        else { m.short &= s; m.long &= l; }
        short.push(fourPCCastleMem[seat].short);
        long.push(fourPCCastleMem[seat].long);
    }
    return {short, long};
}

// The single move between two scrapes; null when it is not one move.
function fourPCDiff(board, prev) {
    if (!prev) return null;
    const same = (a, b) => (!a && !b) || (a && b && a.seat === b.seat && a.type === b.type);
    // arrived = the occupant CHANGED (a capture's destination is occupied before and after)
    const arrived = [], vacated = [];
    for (const sq of new Set([...Object.keys(board), ...Object.keys(prev)])) {
        if (same(board[sq], prev[sq])) continue;
        if (board[sq]) arrived.push(sq); else vacated.push(sq);
    }
    if (!arrived.length || !vacated.length) return null;
    // castling moves two pieces: the king identifies the mover
    const to = arrived.find(sq => board[sq].type === 'K') || arrived[0];
    const moved = board[to];
    // the origin must have held the SAME piece -- otherwise a promotion or a shuffle picks the wrong one
    const from = vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat && prev[sq].type === moved.type)
              || vacated.find(sq => prev[sq] && prev[sq].seat === moved.seat)
              || vacated[0];
    // One clean ply, or the mover's seat is a guess: after missed scrapes (a hidden tab's timers run
    // ~1/minute) the diff spans plies and arrived[0] is DOM order. A real ply arrives at most two
    // squares, all of one seat; anything messier falls back to the move table.
    const cleanPly = arrived.length <= 2 && vacated.length <= 2
        && arrived.every(sq => board[sq].seat === moved.seat);
    return {from, to, moved, cleanPly, arrived: arrived.length, vacated: vacated.length};
}

// En passant, from the diff: FEN4 stores `M:T`, the skipped square and the pawn's square (RULES.md
// 5.2). The move list's SAN cannot tell a single push onto the double-push rank from a double push.
function fourPCEnPassant(board, prev, carry) {
    const d = fourPCDiff(board, prev);
    // The square lives until the pusher moves again (RULES.md 5.1), so carry the other seats' entries
    // across ONE clean ply, clearing the mover's own and any whose pawn is gone; a multi-ply or
    // unreadable diff starts empty.
    const ep = (d && d.cleanPly && Array.isArray(carry)) ? carry.map((e, i) => {
        if (!e || FOURPC_SEATS[i] === d.moved.seat) return '';
        const p = board[e.split(':')[1]];
        return p && p.seat === FOURPC_SEATS[i] && p.type === 'P' ? e : '';
    }) : ['', '', '', ''];
    if (!d) return ep;
    if (d.arrived !== 1 || d.vacated !== 1) return ep;
    const to = d.to, from = d.from, moved = d.moved;
    if (!moved || moved.type !== 'P') return ep;
    // a double push lands on an empty square (a capture also counts arrived 1 / vacated 1)
    if (prev[to]) return ep;
    const f = (sq) => sq.replace(/\d+$/, ''), r = (sq) => parseInt(sq.match(/\d+$/)[0], 10);
    const df = FOURPC_FILES.indexOf(f(to)) - FOURPC_FILES.indexOf(f(from)), dr = r(to) - r(from);
    if (Math.abs(df) + Math.abs(dr) !== 2 || (df !== 0 && dr !== 0)) return ep;   // not a straight two-square push
    const mid = (df !== 0)
        ? FOURPC_FILES[FOURPC_FILES.indexOf(f(from)) + df / 2] + r(from)
        : f(from) + (r(from) + dr / 2);
    ep[FOURPC_SEATS.indexOf(moved.seat)] = `${mid}:${to}`;
    return ep;
}

// Teams or free-for-all decides the rules Tetrarch searches under (promotion rank; FFA since
// Tetrarch v8). Everything considered is logged, so a misread mode is pinned from one game.
let fourPCModeCache = null;   // {path, override, mode, chip}
function fourPCMode() {
    // the user's override (panel: Mode) wins outright: a guess here is a wrong search
    const override = config && config.fourpc_mode;
    if (override === 'teams' || override === 'ffa') return override;
    // computed once per game (innerText forces a layout, and this runs per scrape), and once more when the
    // mode chip shows up after that; the override is in the key, so switching back to Auto re-detects
    const chip = !!document.querySelector('.game-details-type')?.textContent;
    if (fourPCModeCache && fourPCModeCache.path === location.pathname
        && fourPCModeCache.override === override && (fourPCModeCache.chip || !chip)) return fourPCModeCache.mode;
    const mode = fourPCModeDetect();
    fourPCModeCache = {path: location.pathname, override, mode, chip};
    return mode;
}

function fourPCModeDetect() {
    const seen = {};
    // 1. chess.com's mode chip, verified live: "1 | 7 | FFA" vs "2 | 10 Teams"
    const chip = document.querySelector('.game-details-type');
    seen.chip = chip ? (chip.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40) : null;
    if (seen.chip) {
        if (/\bFFA\b|free[\s-]?for[\s-]?all/i.test(seen.chip)) return fourPCModeLog('ffa', seen);
        if (/\bteams?\b/i.test(seen.chip)) return fourPCModeLog('teams', seen);
    }
    // 2. the URL (measured: it carries no mode today, so this can only confirm)
    seen.path = location.pathname + location.search;
    if (/\bffa\b|free-for-all|freeforall/i.test(seen.path)) return fourPCModeLog('ffa', seen);
    if (/\bteams?\b|team-battle/i.test(seen.path)) return fourPCModeLog('teams', seen);
    // 3. the whole page's text (`main` and the sidebar are empty on a real game page)
    const text = (document.body.innerText || '').slice(0, 6000);
    seen.ffaWord = /free[\s-]?for[\s-]?all|\bFFA\b/i.test(text);
    seen.teamWord = /\bteams?\b/i.test(text);
    if (seen.ffaWord && !seen.teamWord) return fourPCModeLog('ffa', seen);
    if (seen.teamWord && !seen.ffaWord) return fourPCModeLog('teams', seen);
    return fourPCModeLog('teams', seen);   // default: the mode Tetrarch can actually search
}

let fourPCModeLast = null;
function fourPCModeLog(mode, seen) {
    if (mode !== fourPCModeLast) {
        fourPCModeLast = mode;
        bgLogAlways('4PC mode', {mode, ...seen});
    }
    return mode;
}

// The position as canonical FEN4, byte-identical to Tetrarch's own: turn-dead-castleK-castleQ-points-
// halfmove[-{extra}]-board, board last (RULES.md 11.1), rank 14 first, empty runs as counts.
function scrapePosition4PC() {
    const geo = fourPCGeometry();
    if (!geo) return;                             // fourPCGeometry already said why
    const board = fourPCBoard(geo);
    if (!board) return fourPCFail('board mid-animation, retrying next poll');
    if (Object.keys(board).length < 4) {
        return fourPCFail(`only ${Object.keys(board).length} pieces mapped to squares`);
    }
    // Whose turn: the seat the board diff says just moved, else the move table's last filled column
    // (its INDEX, not a count: an eliminated seat's column stops filling, and `count % 4` drifted a
    // seat per round), then the next seat with a king. The table decides on every scrape, so one
    // unexplained diff cannot leave the turn a seat behind for good.
    const alive = (seat) => Object.values(board).some(p => p.seat === seat && p.type === 'K' && !p.dead);
    fourPCResetIfNavigated();
    const d = fourPCDiff(board, fourPCPrev);
    // only non-empty cells count: unplayed seat cells of the current round are rendered empty
    const cells = [...document.querySelectorAll('.moves-table-cell.moves-move')];
    const filled = cells.map((c, i) => c.textContent.trim() ? i : -1).filter(i => i >= 0);
    // stepped back on the analysis board, the list is kept: read up to the shown move
    const lastFilled = filled[Math.min(variantsPliesShown(filled.length) ?? filled.length, filled.length) - 1] ?? -1;
    // The diff names the mover only on the first scrape of a new board (fourPCPrev advances then), so
    // that mover stands while the board AND the table are unchanged; a table change hands it back.
    // A move taken back looks like a move of the same seat, so there the table alone decides.
    let movedSeat = d?.moved && d.cleanPly && lastFilled >= fourPCFilled ? d.moved.seat : null;
    fourPCFilled = lastFilled;
    const boardKey = Object.keys(board).sort().map(k => k + board[k].seat + board[k].type).join();
    if (movedSeat) fourPCLastMover = {seat: movedSeat, lastFilled, key: boardKey};
    else if (fourPCLastMover?.lastFilled === lastFilled && fourPCLastMover.key === boardKey) movedSeat = fourPCLastMover.seat;
    else fourPCLastMover = null;
    const turn = fourPCTurnFrom(lastFilled, movedSeat, alive);
    if (turn !== fourPCTurn) {
        bgLogAlways('4PC turn', {turn, lastFilled, cells: cells.length,
            diff: d && d.moved && d.moved.seat, dead: FOURPC_SEATS.filter(x => !alive(x)).join('') || 'none'});
    }
    fourPCTurn = turn;
    // a seat with no live king is out
    const dead = FOURPC_SEATS.map(seat => alive(seat) ? 0 : 1);
    // an empty move table is a fresh game (or a reset analysis board): the rights start from it again
    if (lastFilled < 0) fourPCCastleMem = null;
    const {short, long} = fourPCCastling(board);
    // Only a real change advances this. A second scrape of the same board lost the ep right.
    if (boardKey !== fourPCPrevKey) {
        fourPCEp = fourPCEnPassant(board, fourPCPrev, fourPCEp);
        fourPCPrev = board;
        fourPCPrevKey = boardKey;
    }
    const ep = fourPCEp;
    const ranks = [];
    for (let r = 14; r >= 1; r--) {
        const out = []; let run = 0;
        for (const f of FOURPC_FILES) {
            const p = board[f + r];
            if (p) { if (run) { out.push(String(run)); run = 0; } out.push(p.seat.toLowerCase() + p.type); }
            else run++;
        }
        if (run) out.push(String(run));
        ranks.push(out.join(','));
    }
    // the extra block is omitted when empty, never written as {} (RULES.md 11.1)
    const extra = ep.some(Boolean) ? `-{'enPassant':(${ep.map(e => `'${e}'`).join(',')})}` : '';
    return `4PC:${fourPCOurSeat(geo) || '?'}:${fourPCMode()}:${turn}-${dead.join(',')}-${short.join(',')}-${long.join(',')}-0,0,0,0-0${extra}-${ranks.join('/')}`;
}

// square -> viewport point (the coordinate map in reverse, so rotation needs no special case). Pass
// `geo` when you hold one: fourPCGeometry forces a layout (it ran 7x per three-arrow hint frame).
function fourPCSquareXY(sq, geo = fourPCGeometry()) {
    if (!geo) return null;
    const file = sq.replace(/\d+$/, ''), rank = parseInt(sq.match(/\d+$/)[0], 10);
    const colOf = (map, want) => Object.keys(map).find(k => String(map[k]) === String(want));
    const rIdx = colOf(geo.rankAt, rank), fIdx = colOf(geo.fileAt, file);
    if (rIdx == null || fIdx == null) return null;
    const col = geo.rankAxis === 'x' ? +rIdx : +fIdx;
    const row = geo.rankAxis === 'x' ? +fIdx : +rIdx;
    return {x: geo.rect.left + (col + 0.5) * geo.size, y: geo.rect.top + (row + 0.5) * geo.size};
}

// Which seat is OURS: chess.com seats you at the bottom, so ask which back row lies along it.
function fourPCOurSeat(geo = fourPCGeometry()) {
    if (!geo) return null;
    const bottom = 13;   // screen row 13 is the last rank of the board as drawn
    if (geo.fileAxis === 'y') {
        const f = geo.fileAt[bottom];
        if (f === 'n') return 'G';
        if (f === 'a') return 'B';
    } else {
        const r = geo.rankAt[bottom];
        if (r === 1) return 'R';
        if (r === 14) return 'Y';
    }
    return null;
}

// --- 4PC promotion picker -------------------------------------------------------------------
// chess.com's picker: queen, bishop on top, rook, knight below. Found by SHAPE (every class on that
// board is generated); if nothing matches, nothing is clicked and the piece is left to you.
// Confirmed for every seat in real games (2026-08-07): the picker is NOT rotated with the board.
const FOURPC_PROMO_ORDER = ['q', 'b', 'r', 'n'];

// The promotion picker on chess.com's TheBoard, found by shape: a 2x2 grid of four similar children
// over the board. Shared by the 4PC lane and the 8x8 variants boards. `kids` are the four rects by piece:
// near the bottom edge the grid is mirrored, rook and knight on top (measured 22.12.2026), so the pieces'
// own data-piece decides, and the place only where a picker does not name them.
function findTheBoardPromoPicker(geo) {
    if (!geo) return null;
    const sq = geo.size;
    for (const el of document.querySelectorAll('div, dialog')) {
        // fewer than four children is out BEFORE the rect is read: getBoundingClientRect forces a
        // layout, polled at 40-120 ms for 1.5-1.8 s. A board-ancestor scope would be tighter.
        if (el.children.length < 4) continue;
        const r = el.getBoundingClientRect();
        // Roughly two squares wide and two to three tall, sitting over the board.
        if (r.width < sq * 1.4 || r.width > sq * 3.2) continue;
        if (r.height < sq * 1.4 || r.height > sq * 4) continue;
        if (r.right < geo.rect.left || r.left > geo.rect.right) continue;
        if (r.bottom < geo.rect.top || r.top > geo.rect.bottom) continue;
        // Four children of similar size laid out as two rows of two.
        const kids = [...el.children].map(c => ({c, r: c.getBoundingClientRect()}))
            .filter(k => k.r.width > sq * 0.4 && k.r.height > sq * 0.4);
        if (kids.length !== 4) continue;
        const tops = [...new Set(kids.map(k => Math.round(k.r.top)))];
        const lefts = [...new Set(kids.map(k => Math.round(k.r.left)))];
        if (tops.length !== 2 || lefts.length !== 2) continue;
        kids.sort((a, b) => (a.r.top - b.r.top) || (a.r.left - b.r.left));
        const named = {};
        for (const {c, r: at} of kids) {
            const p = c.getAttribute?.('data-piece') || c.querySelector?.('[data-piece]')?.getAttribute('data-piece');
            if (p) named[p.toLowerCase()] = at;
        }
        const byName = FOURPC_PROMO_ORDER.map(p => named[p]);
        return {el, kids: byName.every(Boolean) ? byName : kids.map(k => k.r)};
    }
    return null;
}

// Play a 4PC move: simulateMove is 8x8 to its bones, so only the square->rect step differs here.
function simulateMove4PC(move, think = null, sessionGen = undefined) {
    // a superseded session clicks nothing more, checked at every click boundary
    const superseded = () => sessionGen !== undefined && sessionGen !== moveGen;
    const m = new RegExp(`^(${SQ4})(${SQ4})([qrbnQRBN]?)$`).exec(move ?? '');
    if (!m) {
        dropMove({key: 'panel.msg.move_not_understood', text: 'The engine returned a move this board does not understand.'},
            'DROPPED: invalid 4PC move', {move});
        return Promise.resolve();
    }
    // measured per click: the first click of a game raises the debugger infobar, which shrinks the viewport
    const rectOf = (sq) => {
        const geo = fourPCGeometry();
        const pt = geo && fourPCSquareXY(sq, geo);
        return pt ? new DOMRect(pt.x - geo.size / 2, pt.y - geo.size / 2, geo.size, geo.size) : null;
    };
    if (!rectOf(m[1]) || !rectOf(m[2])) {
        dropMove({key: 'panel.msg.square_not_found', text: 'Could not find that square on the board. Is it fully visible?'},
            'DROPPED: 4PC move has no on-screen square', {move});
        if (!fourPCGeometry()) noBoardRepush();   // the board itself is gone for now, not just a square
        return Promise.resolve();
    }
    return (async () => {
        await warmClicker();
        await promiseTimeout(plannedThinkMs(think));
        const total = plannedMoveMs();
        // held back before the FROM-click only: once the piece is picked up, the pair is finished
        let pickedUp = false;
        // `to`: carried there with the button down, one gesture instead of two clicks
        const click = async (sq, travel, to = null) => {
            if (superseded()) {
                bgLogAlways('4PC move superseded: click abandoned', {move, sq, sessionGen, moveGen});
                return false;
            }
            if (!pickedUp) {
                // the board again: a move you played yourself during the think starts no new search here
                if (!boardStillMatchesAnalysis(null)) {
                    dropMovedOn('DROPPED: 4PC board moved on during the think delay', {move, sq});
                    return false;
                }
                // Autoplay switched off, or the tab left
                const held = heldBackNow();
                if (held) {
                    bgLogAlways('4PC move held back after the think', {move, sq, held});
                    return false;
                }
            }
            const r = rectOf(sq), dest = to && rectOf(to);
            if (!r || (to && !dest)) {   // the panel dedupes the unchanged board, so without a new push our turn sat for good
                bgLogAlways('4PC square vanished mid-move: asking again', {move, sq});
                noBoardRepush();
                return false;
            }
            bgLogAlways('4PC click', {sq, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
                                size: Math.round(r.width), vh: window.innerHeight});
            await (dest ? simulateDragSquares(r, dest, 0.8, travel) : simulateClickSquare(r, 0.8, travel));
            pickedUp = true;
            return true;
        };
        const pieceOn = (sq) => { const g = fourPCGeometry(); const b = g && fourPCBoard(g); return b ? JSON.stringify(b[sq] || null) : undefined; };
        const was = pieceOn(m[1]);
        // a capture is dragged, as on the 8x8 variants boards (variantsPieceOn): it is the same board
        if (![undefined, 'null'].includes(pieceOn(m[2]))) {
            if (await click(m[1], Math.max(total, DRAG_MIN_MS), m[2]) === false) return;
        } else {
            if (await click(m[1], total * 0.25) === false) return;
            if (await click(m[2], total * 0.75) === false) return;
        }
        if (m[3] && !superseded()) {
            bgLogAlways('4PC promotion', {move});
            if (await simulatePromotionClicks(m[3], 220) === false) {
                // left to you: the landing check must not click over your pick
                dropMove({key: 'panel.msg.promo_by_hand', text: 'Promotion to {piece}: pick the piece on the board yourself.',
                    vars: {piece: m[3].toLowerCase()}}, 'PROMOTION: no picker matched the expected shape', {move});
                return;
            }
        }
        // LANDED = the piece left its square. Unchecked, one lost click left our turn sitting for good: the
        // panel dedupes the unchanged FEN4, and a resume push is what lifts that.
        // With no settled read before the click, only an empty square says it left.
        const left = (now) => now !== undefined && (was === undefined ? now === 'null' : now !== was);
        for (const deadline = Date.now() + FOURPC_LAND_MS; Date.now() < deadline; ) {
            await promiseTimeout(100);
            if (left(pieceOn(m[1]))) { fourPCLandMiss = {key: null, n: 0}; return; }
        }
        if (superseded()) return;
        // At most FOURPC_LAND_RETRIES re-pushes for one move on one board: a move the site keeps refusing
        // would otherwise be searched and clicked again every few seconds for good.
        const key = `${move}|${lastPushKey}`;
        fourPCLandMiss = {key, n: fourPCLandMiss.key === key ? fourPCLandMiss.n + 1 : 1};
        if (fourPCLandMiss.n > FOURPC_LAND_RETRIES) {
            console.warn(`Mephisto: 4PC move '${move}' did not land after ${FOURPC_LAND_RETRIES} retries -- leaving it to you`);
            return;
        }
        console.warn(`Mephisto: 4PC move '${move}' did not land within ${FOURPC_LAND_MS}ms -- asking again`);
        bgLogAlways('4PC move did not land: re-pushing', {move, n: fourPCLandMiss.n});
        repushAsResume();
    })();
}
// 2 s: a 4PC move animates in ~200 ms; past this the click was lost
const FOURPC_LAND_MS = 2000;
const FOURPC_LAND_RETRIES = 2;
let fourPCLandMiss = {key: null, n: 0};
