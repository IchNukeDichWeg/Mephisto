// Follow Screen: reads the captured rectangle again and again and works out which move was played, so that a
// board on the screen (a video, a stream, another app) stays in step with the panel. Reading a position once
// (Read Position) is in popup.js, and so is the held position with the way it is drawn. popup.js calls this
// factory with its `popup` object and takes the exports.
self.MephistoParts.screenFollow = function (popup) {

const {setup_fen_msg, i18n, flip_fen_turn, apply_castling_rights, is_legal_position, hold_position, err_line,
    resolve_click_tab, rotate_fen_180} = popup;

// --- Follow the screen: re-read the capture's rectangle so a board playing on screen (video, stream,
// another app) stays in step; an unchanged read does nothing. Paced only by Chrome's captureVisibleTab
// quota (~2 calls/s; more fails rather than waits): CPU is bounded by the thread budget (ort-env.js).
const SNAP_QUOTA_MS = 500;
let snap_follow_timer = null;
let snap_follow_busy = false;
// Each start owns one chain. A stop then start inside one read used to leave the old chain awake: its
// await returned to a non-null timer (the new chain's) and rescheduled itself, two chains reading back to back.
let snap_follow_gen = 0;

function snap_following() {
    return snap_follow_timer !== null;
}

function snap_follow_stop() {
    if (snap_follow_timer !== null) clearTimeout(snap_follow_timer);
    snap_follow_timer = null;
    update_snap_follow_button();
}

function snap_follow_start() {
    if (snap_following() || !popup.snap_crop) return;
    // no count and no move of the last session goes into this one
    follow_state = {...new_follow_state(), own: follow_state.own, misread: follow_state.misread};
    // chained, not setInterval: a fixed 250 ms clock hit the quota and dropped ticks, running behind a video
    const gen = ++snap_follow_gen;
    const loop = async () => {
        if (snap_follow_timer === null || gen !== snap_follow_gen) return;
        const t0 = Date.now();
        await snap_follow_tick();
        if (snap_follow_timer === null || gen !== snap_follow_gen) return;
        // straight back in, no faster than the quota, measured from the start of the last read
        snap_follow_timer = setTimeout(loop, Math.max(0, SNAP_QUOTA_MS - (Date.now() - t0)));
    };
    snap_follow_timer = setTimeout(loop, 0);
    update_snap_follow_button();
    setup_fen_msg(i18n('panel.fen.following', 'Following the screen'));
}

function snap_follow_toggle() {
    if (snap_following()) { snap_follow_stop(); setup_fen_msg(i18n('panel.fen.stopped_following', 'Stopped following')); }
    else snap_follow_start();
}

// Trap Door Chess: a picture does not show the move number, and the ring hangs on it. From what vision.js says
// (dropped, movesLeft, mover; null each when not seen) the FEN of a read placement. `held`: the FEN it follows on, ''
// for none. `black`: Black is at the bottom of the screen. chess.com's counter hangs on that (its own code, 23.12.2026):
// 13 - move number, and one less when White is at the bottom and Black to move; 0 = "Next move", Black's 12th.
function trapdoor_read_fen(placement, seen, held = '', black = false) {
    const {dropped, movesLeft, mover} = seen || {}, was = held.split(' ');
    if (Number(was[5]) > 12 && dropped === false) was.length = 0;   // the ring is back: another game
    const at = (turn) => {
        let full = movesLeft === 0 ? 12 : movesLeft != null ? Math.max(1, 13 - movesLeft - (turn === 'b' && !black ? 1 : 0))
            : Number(was[5]) || trapdoor_least_move(placement, turn);
        full = dropped ? Math.max(13, full) : dropped === false ? Math.min(12, full) : full;
        return `${placement} ${turn} ${dropped ? '-' : 'KQkq'} - 0 ${full}`;   // the rights whose king and rook are not at home fall away
    };
    const turn = movesLeft === 12 && !black ? 'w' : movesLeft === 0 ? 'b' : mover ? (mover === 'w' ? 'b' : 'w') : was[1] || 'w';
    // the side that just moved cannot stand in check: then the other one is to move
    for (const t of [turn, turn === 'w' ? 'b' : 'w']) {
        try { const c = new Chess('trapdoor', at(t)); if (!c._isKingAttacked(t === 'w' ? 'b' : 'w')) return c.fen(); } catch (e) { /* no such position */ }
    }
    return at(turn);
}
// The lowest move number a placement can have: every man off its first square has moved at least once.
function trapdoor_least_move(placement, turn) {
    const cells = fen_cells(placement), start = 'rnbqkbnrpppppppp' + '.'.repeat(32) + 'PPPPPPPPRNBQKBNR';
    const moved = (white) => [...cells].filter((p, i) => /[a-z]/i.test(p) && (p < 'a') === white && p !== start[i]).length;
    return Math.min(12, Math.max(moved(true) + (turn === 'w' ? 1 : 0), moved(false) + 1, 1));
}
// The FEN a followed read is one move away from: the held one, its number put right when the picture says that the
// ring dropped earlier or later than was counted.
function trapdoor_follow_from(held, seen) {
    const f = held.split(' '), full = Number(f[5]);
    if (popup.config.variant !== 'trapdoor' || !seen || f.length < 6) return held;
    if (seen.dropped && full < 12) return [f[0], 'b', f[2], f[3], f[4], 12].join(' ');
    if (seen.dropped && full === 12) return [f[0], 'b', ...f.slice(2)].join(' ');
    if (!seen.dropped && seen.movesLeft !== 0 && full >= 12 && f[1] === 'b') return [...f.slice(0, 5), 11].join(' ');
    return held;
}

// Which single legal move turns `prevFen` into the read placement? Returns the full fen after it (turn,
// ep, castling, counters derived), or null: no legal move = a mid-animation frame or a misread, skipped
// (the next read is ~500 ms away). Trying both sides lets the White-to-move seed of a capture correct itself.
// `fits`: what counts as the read placement (see follow_misread). `own`: only the side to move may have moved.
function follow_infer_ply(prevFen, placement, fits = (after) => after === placement, own = false) {
    if (!prevFen) return null;
    const from_side = (fen) => {
        try {
            const chess = new Chess(popup.config.variant, fen), was = fen_cells(fen.split(' ')[0]), now = fen_cells(placement);
            const hits = [];
            for (const m of chess.moves({verbose: true})) {
                // Playing a move is the dear part, so not while its man still stands where it starts. A king may
                // castle on the spot, a Trap Door pawn promote there, and a dropped man starts nowhere.
                if (m.from && m.from !== m.to && now[cell_of(m.from)] === was[cell_of(m.from)]) continue;
                chess.move(m);
                if (fits(chess.fen().split(' ')[0])) hits.push(chess.fen());
                chess.undo();
                if (hits.length > 1) return null; // ambiguous
            }
            return (hits.length === 1) ? hits[0] : null;
        } catch (e) { return null; }
    };
    const from_either = (fen) => from_side(fen) || (own ? null : from_side(flip_fen_turn(fen)));
    const hit = from_either(prevFen);
    if (hit) return hit;
    // a read is seeded without castling rights, so retry with the rights the home squares allow
    const with_rights = apply_castling_rights(prevFen);
    return with_rights === prevFen ? null : from_either(with_rights);
}

const cell_of = (square) => (8 - square[1]) * 8 + 'abcdefgh'.indexOf(square[0]);
// 64 letters, '.' for an empty square
const fen_cells = (placement) => placement.replace(/\d/g, d => '.'.repeat(d)).replace(/\//g, '');
const cells_placement = (cells) => cells.join('').replace(/.{8}(?=.)/g, '$&/').replace(/\.+/g, dots => dots.length);

// Two plies in one picture (a premove goes out the moment the other side has moved): {fen, before} or null.
function follow_infer_two(prevFen, placement) {
    const was = fen_cells(prevFen.split(' ')[0]), now = fen_cells(placement), hits = [];
    try {
        const chess = new Chess(popup.config.variant, prevFen);
        for (const san of chess.moves()) {
            chess.move(san);
            const before = chess.fen(), mid = fen_cells(before.split(' ')[0]);
            chess.undo();
            // the man still stands where this move left, or more is different than one reply changes (castling: 4)
            if ([...mid].some((p, i) => p === '.' && was[i] !== '.' && now[i] === was[i])) continue;
            const off = [...mid].filter((p, i) => p !== now[i] && now[i] !== '.').length;
            if (off > 2) continue;
            const fen = follow_infer_ply(before, placement, undefined, true);
            if (fen) hits.push({fen, before});
        }
    } catch (e) { return null; }
    return new Set(hits.map(h => h.fen)).size === 1 ? hits[0] : null;
}

// The held position, with the move to the side that then made it
const ply_before = (held, fen) => (fen.split(' ')[1] === held.split(' ')[1] ? flip_fen_turn(held) : held);

// What happened between the held position and the read one: {fen, before} (before '' = the side to move is a guess
// from here), {premove: true}, or null. `before`: the FEN one move back when the held one was reached by a move seen
// here. Then the side to move is known, and a move of the other side is a premove: chess.com and lichess show it on
// the board before it is played. `seen`: the positions followed so far, placement -> {fen, before}.
function follow_explain(held, before, placement, seen) {
    if (!before) {
        const fen = follow_infer_ply(held, placement);
        if (!fen) return seen.get(placement) || null;
        return {fen, before: ply_before(held, fen)};
    }
    const own = (from) => follow_infer_ply(from, placement, undefined, true);
    let fen = own(held);
    if (fen) return {fen, before: held};
    if (seen.has(placement)) return seen.get(placement);   // taken back, never dropped, or stepped through
    const two = follow_infer_two(held, placement);
    if (two) return two;
    if ((fen = own(before))) return {fen, before};   // the man was still sliding when it was read
    return own(flip_fen_turn(held)) ? {premove: true} : null;
}

// One man read as another kind (a pawn on a lit square as a bishop): true when `read` is the board `after` the move
// except for that, and the man is the one that moved. Any other odd square may be a mistake in the held position, and
// an empty square or one of the other side is a man on its way. Neither is settled here.
function follow_misread(held, after, read) {
    const [was, now, seen] = [held, after, read].map(fen_cells);
    const off = [...now].map((_, i) => i).filter(i => now[i] !== seen[i]);
    const [at] = off, side = (p) => (!p || p === '.' ? '' : p < 'a' ? 'w' : 'b');
    return off.length === 1 && now[at] !== was[at] && !!side(now[at]) && side(now[at]) === side(seen[at]);
}
// What following knows besides the held position, for as long as it runs.
const new_follow_state = () => ({
    own: '',           // the FEN the screen gave last: any other one was set by the user, and is not corrected
    // {read, held}: the read taken as a misreading, and the placement it stands for: the same picture says nothing
    // new. It ends with the next move, so a wrong guess cannot last.
    misread: null,
    unexplained: 0,    // consecutive reads no single legal move explains
    premove_ticks: 0,  // a shown premove is waited out
    recount: 0,        // ticks the screen gave another number or side for the same board
    fails: 0,          // consecutive failed reads
    last_error: null,  // dedupe the read-failure warning
    impossible: false, // the screen gives impossible boards: said once, and taken back with the next read that fits
    reseeded: false,   // the side to move is a guess, and the panel says so until a move settles it
    ...new_follow_line(),
});
// The part that goes when the held position was not reached by a move seen here.
const new_follow_line = () => ({
    line: null,        // the move that led to the held position (see follow_explain): {at, before}, both FENs
    seen: new Map(),   // the positions of that line (see follow_explain)
    either: false,     // the side to move is a guess for the rest of the line: a move of either side is taken as played
    // Men that read as another man, or as none, while nothing arrived anywhere: no move does that. The pointer rests on
    // one, one is being dragged, a caption lies over them. square -> {read, held}, and for how many ticks.
    odd: new Map(),
    odd_ticks: 0,
    // The last read that no move explained, with all it was compared to. A menu over the board or a man held in the air
    // gives the same picture tick after tick, and looking for a move costs 29 ms (89 ms in Trap Door).
    nothing: '',
});
let follow_state = new_follow_state();
const SNAP_PREMOVE_MAX = 40;   // ~20 s. Without an end, a side to move that was wrong after all would stop following for good
const SNAP_ODD_MAX = 20;       // then the read is let through, because the held position may be the wrong one

const snap_before = () => (follow_state.line && follow_state.line.at === popup.setup_fen ? follow_state.line.before : '');
function snap_odd_clear() { follow_state.odd.clear(); follow_state.odd_ticks = 0; }
function snap_line_clear() { Object.assign(follow_state, new_follow_line()); }
// A read taken outside the loop (Read Position) is what following goes on from.
function snap_seeded(fen) {
    follow_state.own = fen;
    snap_line_clear();
    follow_state.impossible = follow_state.reseeded = false;   // or a running loop would write over the squares to fix
}
// The read with the held men put back where the same odd man is read again.
function snap_odd_mended(held, placement) {
    const was = fen_cells(held), now = [...fen_cells(placement)];
    for (const [i, odd] of follow_state.odd) {
        if (now[i] === odd.read && was[i] === odd.held) now[i] = odd.held;
        else follow_state.odd.delete(i);
    }
    return cells_placement(now);
}
// True when the read differs from the held position only by such men; they are noted.
function snap_odd_note(held, placement) {
    const was = fen_cells(held), now = fen_cells(placement), off = [...now].map((_, i) => i).filter(i => now[i] !== was[i]);
    if (!off.length || off.some(i => was[i] === '.')) return false;
    // a man gone from its own square that stands where another one was, and more men gone: quick captures on one square
    if (off.length > 2 && off.some(i => now[i] !== '.' && off.some(j => now[j] === '.' && was[j] === now[i]))) return false;
    for (const i of off) follow_state.odd.set(i, {read: now[i], held: was[i]});
    return true;
}

// The FEN after a move, its number as the box on the screen says. One too low is the box that has not counted the move
// yet (it follows a moment after the board): trapdoor_recount settles that.
function trapdoor_renumbered(fen, seen) {
    if (popup.config.variant !== 'trapdoor' || seen?.movesLeft == null) return fen;
    const f = fen.split(' '), mover = f[1] === 'w' ? 'b' : 'w', full = Number(f[5]);
    const says = Number(trapdoor_read_fen(f[0], {...seen, mover}, '', popup.snap_flipped).split(' ')[5]);
    return says === full || says === full - 1 ? fen : [...f.slice(0, 5), says].join(' ');
}

// While the board stands still the box puts the held number right, and the lit squares a guessed side to move, once
// they said the same for this many ticks.
const SNAP_RECOUNT_AFTER = 3;
function trapdoor_recount(seen) {
    const f = popup.setup_fen.split(' '), known = !!snap_before();
    if (popup.config.variant !== 'trapdoor' || !seen || popup.setup_fen !== follow_state.own || (seen.movesLeft == null && (known || !seen.mover))) return null;
    const mover = known ? (f[1] === 'w' ? 'b' : 'w') : seen.mover;
    if (known && seen.mover !== mover) return null;   // a man held over its square: the box has not counted that yet
    const says = trapdoor_read_fen(f[0], {...seen, mover}, popup.setup_fen, popup.snap_flipped).split(' ');
    if ((says[1] === f[1] && says[5] === f[5]) || (known && says[1] !== f[1])) { follow_state.recount = 0; return null; }
    if (++follow_state.recount < SNAP_RECOUNT_AFTER) return null;
    return says[1] === f[1] ? [...f.slice(0, 5), says[5]].join(' ') : says.join(' ');
}

const SNAP_RESEED_AFTER = 4;   // ~2s at the 500ms quota cadence (8 was calibrated for a 250ms loop)
// Consecutive failed reads before following stops. One was enough, and a worker restart (MV3 ends an idle
// worker; the message then fails once) ended following for good mid-game.
const SNAP_FAILS_TO_STOP = 5;
const SNAP_ERRORS_TO_STOP = 20;   // an error the worker answers (~10 s): a capture may hiccup for a while
// normal while following, and never a reason to stop: another tab is in front, Chrome's limit on captures
const SNAP_PASSING_ERROR = /tab is not visible|MAX_CAPTURE_VISIBLE_TAB_CALLS/;

function snap_say_impossible(on) {
    if (on === follow_state.impossible) return;
    follow_state.impossible = on;
    setup_fen_msg(on ? i18n('panel.fen.illegal_read', 'Read a position that is not legal - try dragging a box around the board')
        : follow_state.reseeded ? i18n('panel.fen.reseeded', 'Re-seeded · check the side to move')
        : i18n('panel.fen.following', 'Following the screen'));
}

// The other side is at the bottom of the screen now: the next game from Black's side, or a board turned round. `read`
// is the placement seen from there. The board turns only with a position that is taken: a menu over it says anything.
function snap_turned(read, seen, prev) {
    popup.snap_flipped = !popup.snap_flipped;
    snap_odd_clear();
    follow_state.unexplained = SNAP_RESEED_AFTER;   // it was waited for already
    follow_state.odd_ticks = SNAP_ODD_MAX;
    const next = read === prev[0] ? {fen: popup.setup_fen, before: snap_before()} : snap_next(read, seen, prev);   // the same game, or another
    follow_state.unexplained = 0;
    snap_odd_clear();
    if (next && is_legal_position(next.fen)) {
        popup.setup_view = popup.snap_flipped ? 'black' : 'white';
        popup.board.orientation(popup.setup_view);
        return next;
    }
    popup.snap_flipped = !popup.snap_flipped;
    return null;
}

// The position a changed read stands for: {fen, before}, or null to keep the held one. `turned`: the read, rotated,
// when the screen says that the other side is at the bottom; null when not.
function snap_next(placement, seen, prev, turned = null) {
    // Infer WHICH ply was played: confirms the read (one misread square would put the colour out of
    // phase for good) and derives turn, ep, castling and counters, correcting a wrong starting colour.
    if (popup.setup_fen !== follow_state.own) snap_line_clear();
    const from = trapdoor_follow_from(popup.setup_fen, seen), before = snap_before();
    const mended = follow_state.odd.size ? snap_odd_mended(prev[0], placement) : placement;
    const odd = mended !== placement, second = odd && mended !== prev[0] ? mended : null;
    const asked = [from, before, placement, second].join('|');
    let next = null;
    if (asked !== follow_state.nothing) {
        next = follow_explain(from, before, placement, follow_state.seen) || (second && follow_explain(from, before, second, follow_state.seen));
        const fen = next ? null : follow_infer_ply(from, placement, (after) => follow_misread(prev[0], after, placement), !!before);
        if (fen) {
            follow_state.misread = {read: placement, held: fen.split(' ')[0]};
            next = {fen, before: ply_before(from, fen)};
        }
        if (!next) follow_state.nothing = asked;
    }
    if (next) {
        follow_state.unexplained = 0;
        if (!odd) snap_odd_clear();
        if (next.premove) {
            if (!follow_state.either && ++follow_state.premove_ticks < SNAP_PREMOVE_MAX) return null;
            follow_state.either = true;
            const fen = follow_infer_ply(from, odd && !follow_infer_ply(from, placement) ? mended : placement);
            next = {fen, before: ''};
        }
        return {...next, fen: trapdoor_renumbered(next.fen, seen)};
    }
    // only a line seen here is worth more than the screen, and the ring that falls takes men without a move
    const dropping = seen?.dropped && Number(prev[5]) <= 12;
    if (before && !dropping && snap_odd_note(prev[0], placement) && ++follow_state.odd_ticks < SNAP_ODD_MAX) return null;
    // Nothing legal explains the read: usually a mid-animation frame, but a jump of several plies
    // would never be explained and following would stop dead. After a short run take it as read.
    if (follow_state.odd_ticks < SNAP_ODD_MAX && ++follow_state.unexplained < SNAP_RESEED_AFTER) return null;
    follow_state.unexplained = 0;
    if (turned) return snap_turned(turned, seen, prev);
    let fen = popup.config.variant === 'trapdoor' ? trapdoor_read_fen(placement, seen, popup.setup_fen, popup.snap_flipped)
        : `${placement} ${prev[1] || 'w'} - - 0 1`;
    if (!is_legal_position(fen)) fen = flip_fen_turn(fen);
    // An impossible board is a misread (a menu, an advert or an arrow lies over it): the held position and its line stay.
    if (!is_legal_position(fen)) { snap_odd_clear(); snap_say_impossible(true); return null; }
    snap_say_impossible(false);
    snap_line_clear();
    console.warn('Mephisto: could not explain the board as one move -- re-seeding from what is on screen');
    setup_fen_msg(i18n('panel.fen.reseeded', 'Re-seeded · check the side to move'));
    follow_state.reseeded = true;
    return {fen, before: ''};
}

function snap_adopt(fen, before) {
    snap_say_impossible(false);
    if (before && follow_state.reseeded) {
        follow_state.reseeded = false;
        setup_fen_msg(i18n('panel.fen.following', 'Following the screen'));
    }
    follow_state.own = fen;
    follow_state.premove_ticks = 0;
    follow_state.line = before ? {at: fen, before} : null;
    if (before) {
        const from = before.split(' ')[0];
        if (!follow_state.seen.has(from)) follow_state.seen.set(from, {fen: before, before: ''});
        follow_state.seen.set(fen.split(' ')[0], {fen, before});
    }
    follow_state.recount = 0;
    hold_position(fen, {same_game: !!before});   // no `before`: another game, as far as is known
}

function snap_give_up() {
    snap_follow_stop();   // clears the count too
    setup_fen_msg(err_line('MPH-V03'));
}

async function snap_follow_tick() {
    if (snap_follow_busy || !popup.snap_crop) return;   // a slow read must not stack up behind itself
    if (document.hidden) return;                  // nothing of ours on screen to read
    snap_follow_busy = true;
    try {
        const res = await chrome.runtime.sendMessage({captureAndRecognize: {crop: popup.snap_crop, variant: popup.config.variant}, tabId: await resolve_click_tab()});
        // a cancel during the ~0.5 s read wins (it re-seeded over the live game the user chose)
        if (snap_follow_timer === null || !popup.snap_crop || !popup.setup_fen) return;
        if (res?.error) {
            // said once: Chrome's capture quota otherwise looks like a slow recogniser
            if (res.error !== follow_state.last_error) {
                follow_state.last_error = res.error;
                console.warn('Mephisto: screen read failed:', res.error);
            }
            if (!SNAP_PASSING_ERROR.test(res.error) && ++follow_state.fails >= SNAP_ERRORS_TO_STOP) snap_give_up();
            return;
        }
        follow_state.last_error = null;
        follow_state.fails = 0;
        if (!res || !res.placement) return;
        // rotate the READ, so everything below works in the frame the panel holds
        const rotated = rotate_fen_180(`${res.placement} w - - 0 1`).split(' ')[0] || res.placement;
        const [placement, other] = popup.snap_flipped ? [rotated, res.placement] : [res.placement, rotated];
        const turned = !popup.snap_side_set && res.bottom && (res.bottom === 'black') !== popup.snap_flipped ? other : null;
        const prev = (popup.setup_fen || '').split(' ');
        if (placement === prev[0]) {   // unchanged: don't restart the search, unless the count on the screen says otherwise
            snap_odd_clear();
            snap_say_impossible(false);
            follow_state.premove_ticks = 0;
            const fen = trapdoor_recount(res.trapdoor);
            if (fen && is_legal_position(fen)) snap_adopt(fen, snap_before());
            return;
        }
        follow_state.recount = 0;
        if (follow_state.misread && follow_state.misread.held === prev[0] && follow_state.misread.read === placement) return;
        // Trap Door Chess, but no board could be measured (something lies over it): after the drop such a read is wrong
        if (res.trapdoor === null && Number(prev[5]) > 12) return;
        const next = snap_next(placement, res.trapdoor, prev, turned);
        if (next && is_legal_position(next.fen)) snap_adopt(next.fen, next.before);
    } catch (e) {
        // tab gone or recogniser down: stop rather than spin, after a short run (one may be a worker restart)
        if (++follow_state.fails < SNAP_FAILS_TO_STOP) return console.warn('Mephisto: screen read threw, trying again:', e);
        snap_give_up();
    } finally {
        snap_follow_busy = false;
    }
}

// shown only with a rectangle to re-scan; labelled here (a data-i18n relabelled "Stop following")
function update_snap_follow_button() {
    const btn = popup.PANEL_ROOT.getElementById('snap_follow');
    if (!btn) return;
    btn.hidden = !popup.snap_crop;
    const follow = i18n('panel.follow_screen', 'Follow screen'), stop = i18n('panel.stop_following', 'Stop following');
    btn.textContent = snap_following() ? stop : follow;
    btn.dataset.alt = snap_following() ? follow : stop;   // reserves the other label's width (#snap_follow::after in the style sheet)
    btn.classList.toggle('following', snap_following());
}

return {snap_following, snap_follow_stop, snap_follow_toggle, trapdoor_read_fen, cell_of, fen_cells,
    cells_placement, snap_seeded, update_snap_follow_button};
};
