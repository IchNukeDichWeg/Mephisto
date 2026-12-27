// Playing a move on the page: playAutomove() takes the panel's answer, checks that the board is still the one it was
// made for, waits out the think, clicks or drags, picks the promotion piece and looks whether the move landed. A page
// script: it shares one scope with content-script.js.

let moving = false; // a move is being played: from beginMoving to endMoving

// An automove from the panel: the checks a move must pass at arrival, then the clicks, by the message's shape.
function playAutomove(response) {
    // Manual Mode moves (your keypress) are allowed with Autoplay off. Ungated trace for 4PC.
    const alog = response.fourpc ? bgLogAlways : bgLog;
    alog('automove received', {move: response.move, premoves: response.premoves,
        autoplay: config.autoplay, background_play: config.background_play, moving,
        visible: document.visibilityState, focused: document.hasFocus()});
    // the content script's own config copy can disagree with the panel's: trace only
    if (!config.autoplay && !response.manual) { alog('DROPPED: autoplay is off'); return; }
    // Don't click while the tab is backgrounded (an easy anomaly to flag): hold the move and
    // re-push when the tab is active again. Opt out with background_play. DevTools on the tab
    // counts as inactive.
    if (!config.background_play && !tabActive()) {
        alog('DEFERRED: tab inactive and Background Play is off');
        holdForReturn();
        return;
    }
    // The board must still be the analysed position, or the move is dropped and the board
    // re-scraped. 4PC skips this 8x8 comparison: its lane re-analyses whatever is on the board.
    // pendingForPush is kept for the second check after the think delay.
    pendingForPush = response.forPush || null;
    pendingManual = !!response.manual;
    // An earlier attempt at this promotion left the site's picker open (its piece click was lost: a
    // debugger click that timed out, measured on chess.com puzzles). The board then shows the pawn on the
    // last rank, so the check below dropped every retry and the puzzle stalled for good. Only the piece
    // is chosen now.
    if (!response.fourpc && !response.premoves && openPickerFor(response.move, response.forPush)) {
        alog('PROMOTION: the picker is still open, choosing the piece only', {move: response.move});
        lastAimed = `${response.move}->PICKER ONLY (left open by an earlier attempt)`;
        const gen = beginMoving(0, false);
        simulatePromotionClicks(response.move[4])
            .then(() => new Promise(r => setTimeout(r, PICKER_RECHECK_MS)))
            .then(() => {
                // the click did not take: ask again, as a resume so the popup's dedupe lets it through
                if (openPickerFor(response.move, response.forPush)) repushAsResume();
            })
            .catch(e => askAgain(e, gen))
            .finally(() => endMoving(gen));
        return;
    }
    if (!response.fourpc && !boardStillMatchesAnalysis(response.forPush)) {
        dropMovedOn('DROPPED: board no longer matches the analysed position');
        console.warn('Mephisto: board changed since the analysed position -- move dropped, re-scraping');
        return;
    }
    // the think/move timing the popup read fresh for this move, so slider changes apply at once
    moveTiming = response.timing || null;
    const gen = beginMoving(response.think, response.verify === false);
    let playing;
    try {
        playing = startAutomove(response, gen);
    } catch (e) {
        console.warn('Mephisto: automove failed:', e);
    }
    // nothing was started, or it threw at once (the board vanished): `moving` must not stay set
    if (playing) playing.catch(e => askAgain(e, gen)).finally(() => endMoving(gen));
    else endMoving();
}

// Starts the move and returns its promise, or nothing when there is no move to play. Decided by the SHAPE of
// the message, never by our own config copy: the two copies can disagree, and the wrong reader then silently
// skipped the move.
function startAutomove({move, premoves, fourpc, deselect, verify, think = null}, gen) {
    if (fourpc) {   // first, on an explicit flag: 4PC must never be reached by shape inference
        if (is4PCGame()) return simulateMove4PC(move, think, gen);
        dropMove({key: 'panel.msg.fourpc_not_playable',
            text: 'This four-player board is not playable: open a game or the analysis board.'},
            'DROPPED: 4PC move outside a game url', {path: location.pathname});
    } else if (premoves) {
        return simulatePremoveSequence(premoves, gen);
    } else if (move) {
        return simulateMoveVerified(move, deselect, verify, think, 2, null, gen);
    } else {
        console.warn('Mephisto: automove with no move to play -- ignored');
    }
}

// A move that failed on the way: the position is pushed again, as a resume, so the popup's own dedupe does not
// swallow it. A session a newer move or a closed panel has replaced asks for nothing.
function askAgain(e, gen) {
    console.warn('Mephisto: automove failed:', e);
    if (gen !== moveGen) return;
    // a click Chrome refuses is asked again only slowly; the panel shows the reason
    if (e?.clickRefused) repushAfterRefusal(); else repushAsResume();
}

// The board is not the one the move was computed for: nothing is clicked, and the new one is analysed.
function dropMovedOn(...trace) {
    dropMove({key: 'panel.msg.board_moved_on', text: 'The board moved on while it was thinking: re-analysing.'}, ...trace);
    repushAsResume(pushWhenSettled);
}

// Trap Door (see trapDoorHalfTurn): the half turn that is ours to finish, and the move it was begun for.
let trapDoorBegun = null;
function ourTrapDoorHalfTurn(orientation) {
    const half = trapDoorHalfTurn(trapDoorShownMoves());
    return half && (half.from[1] === '7') === (orientation === 'white') ? half : null;
}

// Mismatch guard: by the time a move comes back the board may have moved on (a reply, a takeback, a
// torn read), and a correct answer to a stale board plays like a blunder. One extra scrape, compared
// on the same key the push used; an unreadable scrape ('no') counts as a mismatch.
//
// `forPush` is the scrape the PANEL computed this move from. Our own last push differs when the panel
// declined one (a puzzle misread), which played a previous puzzle's answer into the next (measured 3x).
// Absent (a pasted FEN, the panel's own board, or in four-player), lastPushKey is the reference.
function boardStillMatchesAnalysis(forPush) {
    const reference = forPush || lastPushKey;
    if (!reference) return true; // nothing analysed yet -- nothing to contradict
    const res = tryScrapePosition();
    if (res === 'no') return false;
    return `${getOrientation()}|${res}` === reference;
}

let movingWatchdog = null;

// When `moving` began and its budget: in a background tab the watchdog timer can be throttled to
// one a minute, and `moving` blocks every move meanwhile, so the next automove breaks a stale latch.
let movingSince = 0;
let movingBudget = 0;
let movingSpeculative = false; // the in-flight session is a blind premove, not a real move
// The paced think/move timing of the latest automove (fresh_timing): every automove sets it, so settings that arrive
// while it plays do not change its pace.
let moveTiming = null;
const pacing = () => moveTiming || config;   // where its four times are read; config keeps your own
let moveGen = 0;               // identifies a session, so a superseded one can't clear its successor

// set and cleared explicitly, never toggled: the watchdog and the move's `.finally` can both fire
function beginMoving(thinkMs = null, speculative = false) {
    moving = true;
    // a blind premove (verify=false) is speculative and must never outrank a real move
    movingSpeculative = !!speculative;
    movingSince = Date.now();
    // With no explicit think the move still waits one: budget the largest draw of think_time +
    // think_variance (uncapped; Human Move Times draws well past 15 s), plus the largest click budget
    // (move_time + variance at Fitts' 1.6 ceiling).
    const num = (v) => Number(v) || 0, pace = pacing();
    const think = (thinkMs != null) ? num(thinkMs) : num(pace?.think_time) + num(pace?.think_variance ?? pace?.think_time);
    movingBudget = think + (num(pace?.move_time) + num(pace?.move_variance ?? pace?.move_time)) * 1.6 + 15000;
    // safety net for a move that never resolves; the grace sits ON TOP of this move's own budget
    clearTimeout(movingWatchdog);
    const gen = ++moveGen;
    movingWatchdog = setTimeout(() => endMoving(gen), movingBudget);
    return gen;
}

function endMoving(gen) {
    // a superseded session finishing late must not clear its successor's guard
    if (gen !== undefined && gen !== moveGen) return;
    clearTimeout(movingWatchdog);
    moving = false;
    movingSpeculative = false;
    movingSince = 0;
    schedulePush(); // catch up: board mutations during the automove were suppressed
}

// The move in progress clicks nothing more: it is superseded at its next click.
function callOffMove() {
    moveGen++;
    endMoving();
}

function getPromotionSelection(promotion) {
    // taketaketake's picker is in the canvas: skip the click (move verify and the watchdog cover it)
    if (site === 'taketaketake') return undefined;
    let promotions;
    // the variants board has no `.promotion-piece`; its picker is four-player chess's
    if (isChesscomVariants()) {
        const fourPlayer = is4PC();
        // by name first: Trap Door offers only the pieces that can move on, so there can be two. Not measured on a
        // four-player board, so there the picker's shape decides.
        const named = !fourPlayer && document.querySelector(`.TheBoard-options [data-piece="${String(promotion || '').toUpperCase()}"]`);
        if (named) return named;
        const found = findTheBoardPromoPicker(fourPlayer ? fourPCGeometry() : variantsGeometry());
        // one of the four pieces (the raw children also hold the dismiss control)
        const r = found?.kids[FOURPC_PROMO_ORDER.indexOf(String(promotion || '').toLowerCase())];
        return r ? {getBoundingClientRect: () => r} : undefined;
    }
    if (site === 'chesscom') {
        // by identity (wq, bn); the index below is for a picker without the classes
        const promotionElems = document.querySelectorAll('.promotion-piece');
        const named = [...promotionElems].find(e => e.classList.contains(`w${promotion}`) || e.classList.contains(`b${promotion}`));
        if (named) return named;
        if (promotionElems.length) promotions = promotionElems;
    } else if (site === 'lichess') {
        const promotionModal = document.querySelector('#promotion-choice');
        if (promotionModal) promotions = promotionModal.children;
    } else if (site === 'blitztactics') {
        promotions = document.querySelector('.piece-promotion-modal .pieces')?.children;
    }

    const promoteMap = (site === 'chesscom')
        ? { 'b': 0, 'n': 1, 'q': 2, 'r': 3 }
        : (site === 'lichess')
            ? { 'q': 0, 'n': 1, 'r': 2, 'b': 3, 'k': 4 }   // the king is lichess's fifth choice in antichess
            : { 'q': 0, 'r': 1, 'n': 2, 'b': 3 };
    const idx = promoteMap[promotion];
    return (promotions) ? promotions[idx] : undefined;
}

// Crazyhouse drops (`N@d5`): dragged from the lichess `.pocket` (one `piece` per role, count in
// data-nb) that lichess marks `usable`, since a flipped game draws yours on top (from lichess's
// crazyView source; not yet checked on a live flipped page); without the mark, `.pocket-bottom`. Checked
// live on an analysis board: N@d5 registered. Other sites hand the move back with a reason.
const DROP_RE = /^[PNBRQ]@[a-h][1-8]$/;
const POCKET_ROLE = {P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen'};
function pocketPieceBounds(letter) {
    if (site !== 'lichess') return null;
    const role = POCKET_ROLE[letter];
    const el = document.querySelector('.pocket.usable')
        ? document.querySelector(`.pocket.usable piece[data-role="${role}"]`)
        : document.querySelector(`.pocket-bottom piece[data-role="${role}"]`);
    if (!el || !(Number(el.dataset.nb) > 0)) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 ? r : null;
}

// The last move's intent: the move asked for, the side at the bottom and the board's rectangle as it was
// clicked, or why it was not. Diagnostics only.
let lastAimed = null;
// Tries that were played and never showed in the move list, and what the page has on the two squares
// afterwards. A piece still on its square: the site did not take the move. A piece on the target: the site
// took it and its server did not confirm. A Trap Door report (22.12.2026) could not tell these apart,
// because the trace is quiet while the tab is focused.
const missedMoves = {n: 0, last: null};
function noteMissedMove(move) {
    missedMoves.n++;
    try {
        const bounds = clickableBoardBounds();
        // lichess leaves a hidden drag placeholder on the square a piece was dragged from
        const pieces = Array.from(getPieces()).filter(p => !p.classList.contains('ghost')).map(p => p.getBoundingClientRect());
        const on = (sq) => {
            const r = squareRect(bounds, getOrientation(), sq), x = r.x + r.width / 2, y = r.y + r.height / 2;
            // by rectangle: a hit test cannot see lichess's pieces (pointer-events: none). `top` is what a
            // click there reaches, so a cover shows. No pieces at all = a canvas board.
            const held = !pieces.length ? 'unread'
                       : pieces.some(p => p.left <= x && x < p.right && p.top <= y && y < p.bottom) ? 'piece' : 'empty';
            const top = document.elementFromPoint(x, y);
            const cls = String(top?.getAttribute('class') || '').trim().split(/\s+/)[0];
            return `${sq} ${held} (top ${top ? top.tagName.toLowerCase() + (cls && '.' + cls) : 'none'})`;
        };
        // a drop (N@d5) has no from-square
        missedMoves.last = `${move}: ${String(move).match(/[a-h][1-8]/g).map(on).join(', ')}`;
    } catch (e) { missedMoves.last = `${move}: board not readable`; }
}
// the reference for the move in flight, so the check repeats at the moment the clicks happen
let pendingForPush = null;
let pendingManual = false;   // this move was asked for by hand, so Autoplay being off does not stop it
// A superseded move's from-click can leave its piece selected; a real move from that square would
// then deselect it and cost the 1.5 s verify wait. Only lichess shows the selection in the DOM, so
// only there is a lead click known to be needed (on an unselected board it would cause the problem).
let halfClicked = null;
// the in-flight session's from-click, settled (never rejected) once it lands or fails, so a
// superseding move can wait for it before deciding its lead click
let fromClickInFlight = null;
function leftSelected(move) {
    const sq = halfClicked;
    halfClicked = null;
    return sq && sq === move.substring(0, 2) && site === 'lichess' && document.querySelector('cg-board square.selected') ? sq : null;
}
// Stepped back in a live chess.com game: the move list marks the viewed move with a `.selected`
// child (measured 02.11.2026); the analysis stays live, but a click would land on the history board,
// so the move waits for the user. Bounded: a misread of this DOM must cost seconds, not the game.
const HISTORY_HOLD_MS = 5000;
function chesscomViewingHistory() {
    if (site !== 'chesscom' || isChesscomVariants() || !CC_GAME_PATH.test(location.pathname)) return false;
    const moves = getMoveRecords(), sel = getSelectedMoveRecord();
    const last = moves?.[moves.length - 1];
    return !!sel && !!last && last !== sel && !last.contains?.(sel);
}

// A move held because the game read as OVER was never asked for again when that reading was wrong (a
// result string in the move list, a modal that closed): the panel dedupes the unchanged position. The
// page is looked at again for a while; once it no longer reads as over, the position goes out as a resume.
const OVER_RECHECK_MS = 3000;
const OVER_RECHECKS = 10;
let overRecheckTimer = null;
function recheckOverLater(n = 0, key = lastPushKey) {
    clearTimeout(overRecheckTimer);
    overRecheckTimer = setTimeout(() => {
        overRecheckTimer = null;
        // a new position (the game went on, a new game) was pushed the normal way: nothing is owed
        if (moving || lastPushKey !== key) return;
        if (!ccGameEnded()) { repushAsResume(); return; }
        if (n + 1 < OVER_RECHECKS) recheckOverLater(n + 1, key);
    }, OVER_RECHECK_MS);
}

// moveHeldBack, with what follows from its answer
function heldBackNow() {
    const held = moveHeldBack();
    if (held === 'hidden') holdForReturn();
    if (held === 'over') { sayGameOver(); recheckOverLater(); }
    return held;
}

// the panel would go on saying it plays now
function sayGameOver() {
    dropMove({key: 'panel.msg.variant_over', text: 'Game over'}, 'HELD: the game on this page is over');
}

// Asked again just before the clicks: Autoplay or the tab can change during a long think.
function moveHeldBack() {
    if (!config.autoplay && !pendingManual) return 'autoplay';
    if (!config.background_play && !tabActive()) return 'hidden';
    // a FINISHED chess.com game is review: Autoplay must not click into it (a move asked by hand still goes)
    if (!pendingManual && site === 'chesscom' && (isChesscomVariants() || CC_GAME_PATH.test(location.pathname))
        && ccGameEnded()) return 'over';
    return null;
}

// The think ends the moment the board moves on: as a plain timer, a move landing mid-think left the
// panel blind for the rest of it (lichess 1+0: the final position reached the panel 2,750 ms late).
// Any new reading wakes the wait and asks the click guard; a reading that still matches (a repaint,
// a torn read) sleeps again for what is left, so a think never becomes an instant move.
let wakeThink = null;
function thinkWait(ms) {   // resolves true when woken early, false when the time ran out
    return new Promise(resolve => {
        const done = (woken) => {
            clearTimeout(timer);
            if (wakeThink === wake) wakeThink = null;
            resolve(woken);
        };
        const wake = () => done(true);
        const timer = setTimeout(() => done(false), Math.max(0, ms));
        wakeThink = wake;
    });
}

// The moves autoplay cannot play here, said and logged: not a move at all, a drop off lichess, an
// underpromotion on taketaketake. true = refused.
function refuseUnplayable(move, isDrop) {
    if (!isDrop && !UCI_RE.test(move ?? '')) {
        console.warn(`Mephisto: refusing to play invalid move '${move}'`); // e.g. '(none)'
        return true;
    }
    // false, not undefined, on every refusal: simulateMoveVerified skips its verify, retries and
    // give-up re-push only on `=== false` (a refused drop was re-asked every few seconds)
    if (isDrop && site !== 'lichess') {
        dropMove({key: 'panel.msg.drop_lichess_only', vars: {move},
            text: 'The best move is a drop ({move}). Autoplay places pocket pieces on lichess only: play it yourself.'},
            'DROPPED: a drop on a site without pocket support', {move, site});
        return true;
    }
    // An UNDERPROMOTION taketaketake cannot take from us: there is no DOM picker to click and it
    // queens, so it is handed back like a drop on a site without pockets, not played as a queen.
    if (site === 'taketaketake' && /^[a-h][1-8][a-h][1-8][rbn]$/.test(move)) {
        dropMove({key: 'panel.msg.promo_by_hand', text: 'Promotion to {piece}: pick the piece on the board yourself.',
            vars: {piece: move[4]}}, 'DROPPED: an underpromotion on taketaketake', {move});
        return true;
    }
    return false;
}

// A square's rectangle as clicked: `bounds` is the board's clickable rectangle, `coords` a square like 'e4'.
function squareRect(bounds, orientation, coords) {
    const squareSide = bounds.width / 8;
    const [xIdx, yIdx] = squareIndex8(coords, orientation !== 'white');
    return new DOMRect(bounds.x + xIdx * squareSide, bounds.y + yIdx * squareSide, squareSide, squareSide);
}

// Does a piece stand on this square of a chess.com variants board? A move onto one is dragged. The page has
// a "Shift is held" flag that only the key's release clears, and a release that goes elsewhere (a macOS
// screenshot) leaves it set. From then on a click on an enemy piece selects that piece instead of taking it,
// so every capture fails while quiet moves land; a drag takes it either way (both run on chess.com's own
// board code, 22.12.2026: flag set, two clicks 0 of 1, drag 1 of 1; reported live over two games).
// Read from the style, not the rectangle: a piece still sliding in already stands there for the page.
function variantsPieceOn(sq, orientation) {
    const size = (getBoard()?.getBoundingClientRect().width || 0) / 8, [col, row] = squareIndex8(sq, orientation !== 'white');
    return !!size && theBoardPieces(size).some(p => !p.invisible && p.col === col && p.row === row);
}

// Is the piece on this square of a chess.com variants board selected? The page marks its square then, and the
// squares it can go to. The squares of the last move are marked as well, so the targets have to be there too.
function variantsSelected(sq, orientation) {
    const board = getBoard()?.getBoundingClientRect(), {x, y, width} = squareRect(board, orientation, sq);
    const covers = (r) => r.left < x + width / 2 && r.right > x + width / 2 && r.top < y + width / 2 && r.bottom > y + width / 2;
    const squares = [...document.querySelectorAll('.TheBoard-squares .square')];
    return squares.some(el => el.getAttribute('data-legal') != null)
        && squares.some(el => el.getAttribute('data-highlight') != null && covers(el.getBoundingClientRect()));
}

// Fitts's law, MT = a + b*log2(D/W + 1), used only as a RATIO against a three-square reference
// move (a and b are per-person and unmeasured). So Move Time is the time of that reference move:
// short moves come in under it, long ones over (before, a 57px and an 894px move took the same
// time within 8%, which is not a hand). Clamped both ways so the setting stays recognisable.
const FITTS_REF_ID = 2, FITTS_MIN = 0.6, FITTS_MAX = 1.6;   // log2(3 + 1): a three-square move, the reference
function fittsScale(from, to) {
    const squares = Math.hypot(from.charCodeAt(0) - to.charCodeAt(0), from[1] - to[1]);
    return Math.max(FITTS_MIN, Math.min(FITTS_MAX, Math.log2(squares + 1) / FITTS_REF_ID));
}

// The think before a move: an explicit per-move think (Humanize / Clock Mode, from the panel) overrides
// the configured delay; without one the variance defaults to the time itself, as the panel's fresh_timing does.
function plannedThinkMs(think) {
    if (think != null) return think;
    const {think_time, think_variance} = pacing();
    return think_time + Math.random() * (think_variance ?? think_time);
}

// the Move Time budget before Fitts's scaling
function plannedMoveMs() {
    const {move_time, move_variance} = pacing();
    return move_time + Math.random() * (move_variance ?? move_time);
}

function simulateMove(move, deselect, think = null, sessionGen = undefined, direct = false) {
    const isDrop = DROP_RE.test(move ?? '');
    if (refuseUnplayable(move, isDrop)) return Promise.resolve(false);
    let boardBounds = clickableBoardBounds();
    if (!boardBounds) {
        console.warn('Mephisto: no board to click on');
        noBoardRepush();
        return Promise.resolve(false);
    }
    const orientation = getOrientation();
    // a newer move session has taken over: this one must click nothing more
    const superseded = () => sessionGen !== undefined && sessionGen !== moveGen;

    // Measure late: the first click waits out the THINK delay, and any reflow in that window (a board
    // resize, the left nav, a late panel) leaves the coordinates where the board USED to be (one
    // square of drift on the a-file falls off the board). The rectangle only, NOT the orientation:
    // the move was chosen for the position scraped on request, and a board caught mid-flip (the next
    // puzzle loading) would mirror it; a moved-on board is cancelled a layer up by the position guard.
    function refreshBoardGeometry() {
        const fresh = clickableBoardBounds();
        if (fresh?.width > 0) boardBounds = fresh;
    }

    function getBoundsFromCoords(coords) {
        return squareRect(boardBounds, orientation, coords);
    }

    // The last checks before anything reaches the page, for the clicks and for a direct move alike.
    // false = do not play (the reason is logged and lastAimed says it).
    function stillPlayable() {
        // The think is over and the infobar settled: the right moment to measure. Superseded sessions
        // stop here, or the old session's clicks interleave with the new one's, and its board check
        // below would read the pendingForPush the NEW message overwrote.
        if (superseded()) {
            bgLog('superseded mid-think: clicks abandoned', {move, sessionGen, moveGen});
            lastAimed = `${move}->NOT CLICKED (superseded by a newer move session)`;
            return false;
        }
        refreshBoardGeometry();
        // The position is checked again here: the arrival check runs BEFORE the think, and a page that
        // advances itself (Auto-Next puzzles) can move on inside it (measured: g1g2, right for an
        // endgame, played into an unrelated middlegame).
        if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) {
            dropMovedOn('DROPPED: board moved on during the think delay');
            lastAimed = `${move}->NOT CLICKED (board moved on during the think)`;
            return false;
        }
        const held = heldBackNow();
        if (held) {
            bgLog('DROPPED after the think', {move, held});
            lastAimed = `${move}->NOT CLICKED (${held === 'hidden' ? 'tab went inactive' : held === 'over' ? 'the game is over' : 'Autoplay switched off'} during the think)`;
            return false;
        }
        return true;
    }

    // An old selection on the board, cleared before our own from-click. false = superseded meanwhile.
    async function clearSelection() {
        // A lead click on `deselect` (an empty square the piece cannot reach, so it only deselects)
        // clears a stale selection that would turn our from-click into a deselect. Retries only:
        // simulateMoveVerified passes null on the first attempt, which decides its lead click HERE,
        // after the think, waiting (bounded) for a superseded premove's from-click to land first.
        // Retries are rare, so the lead click sits outside the move_time budget. A premove sequence
        // passes `false`: never a lead click.
        if (deselect == null) {
            if (fromClickInFlight) await Promise.race([fromClickInFlight, promiseTimeout(1500)]);
            if (superseded()) return false;
            deselect = leftSelected(move);
        }
        if (/^[a-h][1-8]$/.test(deselect ?? '')) {
            await simulateClickSquare(getBoundsFromCoords(deselect), 0.8, 80);
            await promiseTimeout(40 + Math.random() * 90);
            if (superseded()) return false;
        }
        return true;
    }

    // One gesture from the piece (or its place in the pocket) to its square.
    async function dragPiece(pocket, budget) {
        const started = Date.now();
        // floored for the toggle too: the clock can pace this move under DRAG_MIN_MS
        const dragMs = Math.max(budget, DRAG_MIN_MS);
        await simulateDragSquares(pocket ?? getBoundsFromCoords(move.substring(0, 2)),
                                  getBoundsFromCoords(move.substring(2, 4)), pocket ? 0.6 : 0.8, dragMs);
        // the gesture is the budget; topped up only if it came home early
        await waitUntil(started + dragMs);
    }

    // Two clicks, piece then target. false = superseded between them.
    async function clickPieceAndTarget(approachMs, travelMs, total) {
        const started = Date.now();
        // below CURSOR_PATH_MIN_MS no path at all; the budget is still paid below, on this page's clock
        const pathA = cursorPathFor(total, approachMs), pathB = cursorPathFor(total, travelMs);
        // Move Time is a DEADLINE on the page's clock: if the first click ran over, the second fires
        // at once (a busy worker once turned a 125 ms move into three seconds). It lives here, not in
        // the worker: the renderer is user-interactive, the service worker stops resuming between
        // awaits under load (measured workerMs 1466, only 132 ms inside chrome.debugger).
        let fromDone;
        const fromFlight = fromClickInFlight = new Promise(r => { fromDone = r; });
        try {
            await simulateClickSquare(getBoundsFromCoords(move.substring(0, 2)), 0.8, pathA);
            // recorded the moment the from-click lands: a superseding move reads it before this resumes
            halfClicked = move.substring(0, 2);
        } finally {
            fromDone();
            if (fromClickInFlight === fromFlight) fromClickInFlight = null;
        }
        await waitUntil(started + approachMs);
        // the pause between the clicks is the widest window for a supersede -- check again
        if (superseded()) {
            lastAimed = `${move}->HALF-CLICKED then superseded (from-click only)`;
            return false;
        }
        await simulateClickSquare(getBoundsFromCoords(move.substring(2)), 0.8, pathB);
        if (halfClicked === move.substring(0, 2)) halfClicked = null;   // both clicks landed
        await waitUntil(started + approachMs + travelMs);
    }

    async function performSimulatedMoveClicks(approachMs, travelMs, total) {
        await warmClicker();
        if (!stillPlayable()) return false;
        lastAimed = `${move} (${orientation}, board ${Math.round(boardBounds.x)},${Math.round(boardBounds.y)} ${Math.round(boardBounds.width)}px)`;
        if (!await clearSelection()) return false;
        // measured now, like the board: the pocket sits beside it and moves with it
        const pocket = isDrop ? pocketPieceBounds(move[0]) : null;
        if (isDrop && !pocket) {
            dropMove({key: 'panel.msg.drop_not_in_pocket', vars: {move},
                text: 'The best move is a drop ({move}), but that piece is not in your pocket on the page: play it yourself.'},
                'DROPPED: pocket piece not found', {move});
            lastAimed = `${move}->NOT CLICKED (no ${POCKET_ROLE[move[0]]} in the pocket)`;
            return false;
        }
        // Two clicks, piece then target, each a real cursor path: the wall clock IS approachMs +
        // travelMs (the caller splits move_time 25% / 75%). Or a DRAG: opt-in (Drag Pieces, off by
        // default). A drag never snaps (user call 09.08.2026): below DRAG_MIN_MS the opt-in toggle falls
        // back to clicks, and a forced drag is floored to DRAG_MIN_MS. A capture on chess.com's variants
        // boards is forced too, see variantsPieceOn; every other move there is two clicks.
        // A drop is a drag by nature, whatever Drag Pieces says. ChessBase must drag too (singleClickDisabled:
        // two clicks select and do nothing), per cbGeometry().dragOnly.
        const mustDrag = isDrop || (site === 'chessbase' && !!cbGeometry()?.dragOnly)
            || (isChesscomVariants() && variantsPieceOn(move.substring(2, 4), orientation));
        // Drag Pieces is gated on the SETTING, not this move's own pace: a randomized total would flip drags and
        // clicks move by move, and the clock's pace turned a game to clicks as the clock ran down.
        if (mustDrag || (config.drag_moves && config.move_time >= DRAG_MIN_MS)) {
            return dragPiece(pocket, approachMs + travelMs);
        }
        return clickPieceAndTarget(approachMs, travelMs, total);
    }

    async function waitOutHistoryView() {
        const until = Date.now() + HISTORY_HOLD_MS;
        while (chesscomViewingHistory() && Date.now() < until) {
            if (superseded()) return;
            await promiseTimeout(100);
        }
    }

    async function waitOutThink(ms) {
        const until = Date.now() + ms;
        // only a think the panel drew (think != null); a premove's 0 never reaches DRIFT_MIN_THINK_MS
        const cancelDrift = think != null ? armThinkDrift(ms, boardBounds) : () => {};
        while (await thinkWait(until - Date.now())) {
            if (superseded()) return cancelDrift();
            if (!is4PC() && pendingForPush && !boardStillMatchesAnalysis(pendingForPush)) return cancelDrift(); // moved on
        }
    }

    // Direct Moves: no cursor travel and no promotion picker, so Move Time does not apply. null = unconfirmed (no socket
    // yet, no answer in time): the clicks play it, and a late echo then shows as a board that moved on, which their own
    // check drops. false = not sent.
    async function playDirect() {
        if (!stillPlayable()) return false;
        const played = await directMove(move);
        if (played) {
            lastAimed = `${move}->DIRECT (${site === 'lichess' ? 'game socket' : 'board API'})`;
            return;
        }
        if (played === false) {
            lastAimed = `${move}->NOT SENT (an earlier direct move still waits for its echo)`;
            // That echo never coming (a frame the server lost) left the turn sitting for good: nothing
            // else pushes a board that does not change. Past the probe's own wait, still the same
            // board and no newer session: the panel is asked again, and the probe sends this time.
            const forPush = pendingForPush, gen = moveGen;
            setTimeout(() => {
                if (moveGen === gen && !moving && boardStillMatchesAnalysis(forPush)) repushAsResume();
            }, DIRECT_PENDING_RETRY_MS);
            return false;
        }
        return null;
    }

    async function performSimulatedMoveSequence() {
        await waitOutThink(plannedThinkMs(think));
        await waitOutHistoryView();
        if (direct && directMoveWanted(move)) {
            const sent = await playDirect();
            if (sent !== null) return sent;
        }
        const total = plannedMoveMs() * (isDrop ? 1 : fittsScale(move.substring(0, 2), move.substring(2, 4)));
        // The Fitts-scaled move_time is the click budget: piece 25% + target 75%, or with a promotion
        // 20% + 55% + picker 25%. false = nothing landed: no picker, nothing to verify.
        if (config.variant === 'trapdoor' && (TrapDoorChess.inPlace(move) || ourTrapDoorHalfTurn(orientation))) return performPromotionInPlace(total);
        if (move[4]) {
            if (await performSimulatedMoveClicks(total * 0.20, total * 0.55, total) === false) return false;
            if (superseded()) return false;   // the picker may be the newer session's
            await simulatePromotionClicks(move[4], total * 0.25);
        } else {
            return performSimulatedMoveClicks(total * 0.25, total * 0.75, total);
        }
    }

    // Trap Door, c7c5q: the pawn on c7 becomes a queen there, and the queen goes to c5. The pawn is clicked twice, the
    // picker once, and the page then has the queen selected already (measured 23.12.2026): one more click on it would
    // let go of it, so only the target is clicked. A capture is dragged, see variantsPieceOn. With the first half on
    // the board already, only the second is played: a retry, or an answer that changed in between, which goes where
    // the turn was begun for. false = nothing landed.
    async function performPromotionInPlace(total) {
        await warmClicker();
        if (!stillPlayable()) return false;
        const standing = ourTrapDoorHalfTurn(orientation);
        const goesOn = (m) => TrapDoorChess.inPlace(m) && (!standing || (m.startsWith(standing.from) && m[4] === standing.promotion));
        const plan = [move, trapDoorBegun].find(goesOn);
        if (!plan) {
            dropMove({key: 'panel.msg.trap_finish_turn', text: 'Your new piece on {square} has to move now: play it yourself.', vars: {square: standing.from}},
                'DROPPED: a promotion stands half-way', {move, standing});
            lastAimed = `${move}->NOT CLICKED (${standing.from}=${standing.promotion} is already on the board)`;
            return false;
        }
        const from = plan.slice(0, 2), to = plan.slice(2, 4), promotion = plan[4], clickFrom = () => simulateClickSquare(getBoundsFromCoords(from), 0.8, cursorPathFor(total, total * 0.15));
        lastAimed = `${move}->${from}=${promotion}, then ${to} (${orientation})`;
        if (!standing) {
            trapDoorBegun = plan;
            // the second click opens the picker; the first does if the pawn was selected already
            for (let click = 0; click < 2 && !getPromotionSelection(promotion); click++) {
                await clickFrom();
                await promiseTimeout(60 + Math.random() * 60);
                if (superseded()) return false;
            }
            await simulatePromotionClicks(promotion, total * 0.25);
            for (const deadline = Date.now() + 1500; !trapDoorHalfTurn(); await promiseTimeout(40)) {
                if (Date.now() > deadline || superseded()) return;   // the caller sees that nothing was played
            }
            await promiseTimeout(60 + Math.random() * 60);
            if (superseded()) return false;
        }
        if (variantsPieceOn(to, orientation)) {
            await simulateDragSquares(getBoundsFromCoords(from), getBoundsFromCoords(to), 0.8, Math.max(total * 0.45, DRAG_MIN_MS));
            return;
        }
        if (!variantsSelected(from, orientation)) await clickFrom();
        if (superseded()) return false;
        await simulateClickSquare(getBoundsFromCoords(to), 0.8, cursorPathFor(total, total * 0.45));
    }

    return performSimulatedMoveSequence();
}

// Autoplay clicks can silently fail (an animation, a resize, a promotion race): play the move, then
// CONFIRM the move list grew, else retry. Any growth counts as success, even with the opponent's
// reply in, so a move is never re-fired into a changed position.
async function simulateMoveVerified(move, deselect, verify, think = null, retries = 2, before = null,
                                    sessionGen = undefined) {
    if (!DROP_RE.test(move ?? '') && !UCI_RE.test(move ?? '')) {
        return simulateMove(move, deselect); // invalid -> simulateMove logs + no-ops
    }
    // The `deselect` lead click recovers a stale selection, so only a retry (before !== null) gets
    // it; the first attempt's is decided at click time (see clearSelection).
    const ds = (before !== null) ? deselect : null;
    const firstAttempt = before === null;   // read now: `before` is filled in below
    // A BLIND premove (verify=false, decided by the panel from the side to move) is queued by the site
    // and not in the move list until the opponent moves; retrying would clobber it. One attempt.
    if (!verify) return simulateMove(move, ds, think, sessionGen);
    // The count is read ONCE, before the first attempt, and POLLED: chess.com's list can update late,
    // and a re-read `before` made a landed move look failed and replayed it into a changed board.
    // ChessBase and BlitzTactics have no move list, so they compare the board instead; so do chess.com
    // puzzles and lichess Storm/Racer, whose list is EMPTY rather than missing: counted, every landed
    // puzzle move read as failed and cost a 1.5 s retry and a false "board moved on".
    const recs = getMoveRecords();
    const noList = recs === undefined || (!recs.length && isPuzzlePage() && !getMoveContainer());
    const listed = () => {
        const now = getMoveRecords();
        // a promotion on the spot with the new piece still to move is no move yet
        return (now?.length ?? 0) - (config.variant === 'trapdoor' && trapDoorHalfTurn(now) ? 1 : 0);
    };
    const progress = () => noList ? tryScrapePosition() : listed();
    const landed = () => { const now = progress(); return noList ? now !== 'no' && now !== before : now > before; };
    if (before === null) before = progress();
    // dropped or superseded = nothing clicked, nothing to verify (waiting kept `moving` set up to 4.5 s)
    // Direct Moves only here: a verified move is our own turn's; a blind premove has to queue on the site.
    // First attempt only: a retry clicks, so an answer that said played when nothing landed (a page faking
    // the probe's channel) costs one attempt, not every move of the game.
    if (await simulateMove(move, ds, think, sessionGen, firstAttempt) === false) return;
    // real elapsed time (see promiseTimeout): counted steps polled 30 real seconds in a hidden tab
    for (const deadline = Date.now() + 1500; Date.now() < deadline; ) { // poll up to 1.5s
        await promiseTimeout(50);
        if (landed()) { reportQueenedUnderpromotion(move); return; } // a move was played -> success
    }
    noteMissedMove(move);
    if (retries > 0) {
        console.warn(`Mephisto: move '${move}' did not register, retrying (${retries} left)`);
        // think=0: the think already happened on the first attempt
        return simulateMoveVerified(move, deselect, verify, 0, retries - 1, before, sessionGen);
    }
    console.warn(`Mephisto: move '${move}' failed to register after retries`);
    // Giving up must re-push: the unchanged board makes the same key, which lastPushKey and the
    // panel's `last_eval.fen !== fen` guard both swallow, leaving the answer unplayed.
    repushAsResume();
}

// A site set to queen by itself (lichess "Promote to Queen automatically: Always", chess.com "Always
// Promote to Queen") opens no picker and its move list grows all the same, so an underpromotion played
// as a queen read as a success. The square is read back once the move lands, and a queen where a
// rook, bishop or knight was asked for is said in the panel; the move itself cannot be taken back.
async function reportQueenedUnderpromotion(move) {
    if (!/^[a-h][1-8][a-h][1-8][rbn]$/.test(move ?? '') || (site !== 'lichess' && site !== 'chesscom')
        || isChesscomVariants()) return;
    const to = move.slice(2, 4), queen = (to[1] === '8') ? 'Q' : 'q';
    for (const deadline = Date.now() + 1000; Date.now() < deadline; await promiseTimeout(60)) {
        let piece;
        try { piece = puzBoard(scrapePositionPuz())?.[to]; } catch (e) { continue; }   // animating: read again
        if (!piece || piece.toLowerCase() === 'p') continue;
        if (piece === queen) {
            dropMove({key: 'panel.msg.promo_auto_queened', vars: {piece: move[4]},
                text: 'The site promoted to a queen instead of {piece}: turn off its automatic queen promotion so Autoplay can underpromote.'},
                'PROMOTION: the site queened an underpromotion', {move});
        }
        return;
    }
}

// Double premove: click each of our forced moves from->to back-to-back, no verify and no waiting for
// the opponent (a queued premove won't appear in the move list until they move). chess.com renders a
// premoved piece at its destination, so the second click lands on the right square. The popup only
// sends this when the whole 2-ply line is forced, so neither click can misfire.
async function simulatePremoveSequence(moves, sessionGen = undefined) {
    for (const move of moves) {
        // a real move superseded this blind session: the rest belong to a position already decided against
        if (sessionGen !== undefined && sessionGen !== moveGen) {
            bgLog('premove sequence superseded: remaining clicks abandoned', {left: moves.length});
            return;
        }
        await simulateMove(move, false, null, sessionGen);
    }
}

// A move time under this gets NO cursor path. A path is 3-40 awaited worker round trips per click,
// and the worker, without the renderer's priority, gets descheduled under load (a click reported
// workerMs 1466, only 132 ms inside chrome.debugger). At ~20 ms a dispatch, the 3-step floor is
// ~250 ms of motion, so less was never honoured. NOT zero: a press where the cursor never was is
// the giveaway, so a short move sends ONE mouseMoved (8 ms = one step at ~16 ms per step). Zero is
// for a hidden tab only (dispatchGesture forces it).
const CURSOR_SNAP_MS = 8;
const CURSOR_PATH_MIN_MS = 200;
const cursorPathFor = (total, slice) =>
    (Number.isFinite(total) && total < CURSOR_PATH_MIN_MS) ? CURSOR_SNAP_MS : slice;
// A drag below this is not played as a drag (user call 09.08.2026): an optional toggle falls back to
// clicks, a forced drag (a drag-only ChessBase board) is floored: a snapped drag dropped captures silently.
const DRAG_MIN_MS = 250;
// The promotion picker click always gets a real path and at least this long, over Move Time if need
// be (user call 09.08.2026); only the picker leg is floored.
const PROMO_MIN_MS = 200;

// The site's promotion picker, when it is open on screen for THIS promotion; else null. It must sit over
// the move's target file, and the move's pawn must be gone from its from-square (it stood there in the
// analysed position): a picker left by another pawn's promotion onto the same square (axb8 vs cxb8) leaves
// this pawn in place, and the picker cannot say which pawn opened it.
const PICKER_RECHECK_MS = 1500;
function openPickerFor(move, forPush) {
    if (!UCI_RE.test(move ?? '') || move.length !== 5 || move[4] === 'k' || site === 'taketaketake' || isChesscomVariants()) return null;
    const ref = forPush || lastPushKey;
    const before = puzBoard(ref?.slice(ref.indexOf('|') + 1));
    const from = move.slice(0, 2);
    if (before?.[from]?.toLowerCase() !== 'p' || squareOccupied(from) !== false) return null;
    const el = getPromotionSelection(move[4]);
    const r = el?.getBoundingClientRect?.();
    if (!r || !(r.width > 0 && r.height > 0)) return null;
    const bb = clickableBoardBounds();
    if (!(bb?.width > 0)) return null;
    const side = bb.width / 8;
    const [xIdx] = squareIndex8(move.slice(2, 4), getOrientation() !== 'white');
    return Math.abs(r.x + r.width / 2 - (bb.x + (xIdx + 0.5) * side)) < side / 2 ? el : null;
}

// true/false whether a piece stands on `sq`, null when the board cannot be read. chess.com is read by the
// square class itself: under an open picker the promoting pawn can carry `dragging` where the full scrape
// expects its square class, and that scrape then fails as a whole.
function squareOccupied(sq) {
    if (site === 'chesscom') {
        const cls = `square-${sq.charCodeAt(0) - 96}${sq[1]}`;
        return [...getPieces()].some(p => p.classList.contains(cls));
    }
    const res = tryScrapePosition();
    const now = res === 'no' ? null : puzBoard(res);   // 'no' parses as an empty board
    return now ? !!now[sq] : null;
}

// false = the picker never came
async function simulatePromotionClicks(promotion, travelMs = 250) {
    // taketaketake has no DOM picker (canvas app; it auto-queens)
    if (site === 'taketaketake') return;
    // The picker renders a frame or two AFTER the to-click, so poll up to ~1.5 s (one look left the
    // pawn stuck with the dialog open). ON SCREEN, not merely in the DOM: BlitzTactics mounts a 0x0
    // picker at page load, and its sizeless queen sent the click to the page's top-left corner.
    // A four-player board shows it later, and is looked at less often: each look measures the page.
    const [waitMs, everyMs] = is4PC() ? [1800, 120] : [1500, 40];
    const onScreen = (el) => { const r = el?.getBoundingClientRect?.(); return r && r.width > 0 && r.height > 0 ? el : undefined; };
    let promotionChoice = onScreen(getPromotionSelection(promotion));
    for (const deadline = Date.now() + waitMs; !promotionChoice && Date.now() < deadline; ) {
        await promiseTimeout(everyMs);
        promotionChoice = onScreen(getPromotionSelection(promotion));
    }
    if (promotionChoice) {
        // never snaps: at least PROMO_MIN_MS (at the default Move Time the picker slice is below it)
        const promoMs = Math.max(travelMs, PROMO_MIN_MS);
        const started = Date.now();
        await simulateClickSquare(promotionChoice.getBoundingClientRect(), 0.8, promoMs);
        await waitUntil(started + promoMs);
    } else {
        console.warn('Mephisto: promotion picker never appeared; move may need a retry');
        return false;
    }
}
