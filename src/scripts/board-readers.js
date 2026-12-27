// Reading the position off the page: tryScrapePosition() gives the moves or the pieces on show, getOrientation() the
// side at the bottom, getTurn() whose move it is. A page script: it shares one scope with content-script.js.

function detectVariant() {
    if (site === 'lichess') return detectLichessVariant();
    if (site === 'chesscom') return detectChesscomVariant();
    return null;
}

// The variant off lichess's game page, from the /variant/<key> link (a stable URL); null = can't tell.
function detectLichessVariant() {
    if (site !== 'lichess') return null;
    // the game's own header first: a link anywhere else on the page can name some other variant
    const meta = document.querySelector('.game__meta');
    const href = (meta || document).querySelector('a[href*="/variant/"]')?.getAttribute('href') || '';
    const key = (href.match(/\/variant\/(\w+)/) || [])[1];
    const map = {
        threeCheck: '3check', kingOfTheHill: 'kingofthehill', racingKings: 'racingkings',
        chess960: 'fischerandom', crazyhouse: 'crazyhouse', atomic: 'atomic',
        antichess: 'antichess', horde: 'horde', standard: 'chess', fromPosition: 'chess',
    };
    // a game header with no variant link at all is a standard game
    return map[key] || ((meta && !key) ? 'chess' : null);
}

// Does the page state the variant outright (chess.com's URL, a lichess game header)? A guess is only
// for the Detect button, never applied by itself.
function variantIsStated() {
    if (site === 'lichess') return !!document.querySelector('.game__meta');
    return /\/variants\//.test(location.pathname);
}

// The "board is animating" aborts are waits with a deadline: chessground animates in ~200ms, so past
// this a piece left `.anim` or on a fractional coordinate is stuck (Storm/Racer hit it constantly),
// and waiting forever froze the panel. A stuck piece reads at its rounded-off square.
const ANIM_STALL_MS = 700;
let animStallSince = 0;

function animationStalled() {
    const now = Date.now();
    if (!animStallSince) {
        animStallSince = now;
        return false;
    }
    return now - animStallSince > ANIM_STALL_MS;
}

let lastScrapeFail = '';
// the 4-player lane's reason for THIS scrape's failure
let scrapeFail4pc = null;
// ...which goes to the PAGE console too, once per reason: bgLog is quiet while you watch.
const fourPCSeen = new Set();
function fourPCFail(reason) {
    lastScrapeFail = '4PC: ' + reason;
    scrapeFail4pc = reason;
    if (fourPCSeen.has(reason)) return;
    fourPCSeen.add(reason);
    console.warn(`Mephisto 4PC: ${reason}`);
}

function tryScrapePosition() {
    try {
        scrapeFail4pc = null;
        const res = scrapePosition(); // undefined when there is no board
        animStallSince = 0; // scraped clean -- restart the stall clock
        if (!res || res === 'no') {
            let pieces = -1;
            try { pieces = getPieces().length; } catch (e) { /* selector itself failed */ }
            lastScrapeFail = scrapeFail4pc ? '4PC: ' + scrapeFail4pc
                : !getBoard() ? 'no board element' : `board but ${pieces} pieces`;
        }
        return res || 'no';
    } catch (e) {
        lastScrapeFail = scrapeFailLabel(e);
        return 'no'; // skip the current attempt, if we can't scrape
    }
}

// The message and the failing frame, with the chrome-extension://<id>/ origin dropped: it identified
// nothing, and the extension id must not reach a report pasted in public.
function scrapeFailLabel(e) {
    const msg = String(e && e.message).slice(0, 70);
    const frame = String((String(e && e.stack).split('\n')[1] || '').trim())
        .replace(/chrome-extension:\/\/[a-p]{32}\//g, '')
        .replace(/^at\s+/, '')
        .slice(0, 70);
    return frame ? `${msg} @ ${frame}` : msg;
}

function scrapePosition() {
    if (is4PC()) return scrapePosition4PC();   // 14x14 FEN4, not a chess.js position
    if (/\/variants\/4-player/.test(location.pathname)) {
        // 4PC url but is4PC() said no: `site` is unset
        return fourPCFail(`4-player url but site=${JSON.stringify(site)} -- reload the page`);
    }
    // read the pieces; returns early because the sanitizer below strips a FEN's '/' and ' '
    if (isGeometricVariantsBoard()) {
        const fen = scrapePositionVariantsFen();
        // '***ccgeo***', not 'ccfen' (that is the ordinary chess.com move-list tag, '***cc' + 'fen***')
        return fen ? '***ccgeo***' + fen : undefined;
    }
    if (site === 'taketaketake') return scrapePositionTT(); // state-based, no DOM to scrape
    if (site === 'chessbase') return scrapePositionCB(); // FEN straight from the page's CB.* model
    if (!getBoard()) return;

    const tag = {chesscom: '***cc', lichess: '***li', blitztactics: '***bt'}[site] || '';
    return config.variant === 'chess' ? scrapeStandard(tag) : scrapeVariant(tag);
}

const scrapeClean = (res) => res.replace(/[^\w-+=#*@&]/g, '');

// the moves, or the pieces where there is no move list; a custom start goes before either
function scrapeStandard(tag) {
    if (getMoveContainer() != null) {
        // A custom start: lichess's cached From-Position start (see onPositionLoad), chess.com's
        // /practice/custom FEN in the URL. Not read off a chess.com board: its scrape order and
        // turn differ from DEFAULT_POSITION, so every normal game read as "custom".
        const customStart = (site === 'lichess') ? readStartPos(startPosKey())?.position
            : (site === 'chesscom') ? ccPracticeCustomStart() : null;
        if (!customStart || customStart === DEFAULT_POSITION) return tag + 'fen***' + scrapeClean(scrapePositionFen());
        // the SANs only make sense from the custom start, so ship it as the chess960 path does
        return tag + 'var***' + scrapeClean(customStart + '&*****' + (getMoveRecords()?.length ? scrapePositionFen() : ''));
    }
    const pieces = scrapePositionPuz();
    // a page-stated start still on the board: see statedStartOnBoard
    const stated = (site === 'lichess') ? statedStartOnBoard(pieces) : null;
    if (stated) return tag + 'var***' + scrapeClean(stated + '&*****');
    return pieces != null ? tag + 'puz***' + scrapeClean(pieces) : 'no';
}

function scrapeVariant(tag) {
    const start = config.variant === 'fischerandom' ? scrape960Start() + '&*****' : '';
    let moves = isTrapDoor() ? trapDoorShownMoves() : getMoveRecords();
    if (isTrapDoor()) {
        // `c7=Q` with the queen still to move is half a turn: the position is the one before it
        const half = trapDoorHalfTurn(moves);
        if (half) moves = moves.slice(0, -1);
        const fen = onAnalysisBoard() ? trapDoorShownFen(moves, half) : '';
        if (fen == null) return 'no';
        if (fen) return '***ccgeo***' + fen;
    }
    return tag + 'var***' + scrapeClean(start + (moves?.length ? scrapePositionFen(moves) : ''));
}

// "square-54" (chess.com's file-then-rank digit pair, on pieces and highlights) -> "e4"; null otherwise.
function chesscomSquareOf(el) {
    const m = (el?.className || '').match(/square-(\d)(\d)/);
    return m ? String.fromCharCode('a'.charCodeAt(0) + parseInt(m[1]) - 1) + m[2] : null;
}

// the last ACCEPTED chess.com piece-only scrape, for the torn-read guard in scrapePuzChesscom
let lastPuzPlacement = '';
let lastPuzHighlight = '';
let puzTearKey = '';
let puzTearCount = 0;
const PUZ_TEAR_RETRIES = 3; // a real tear closes in a frame or two; anything that persists is real
// Guard 2 had no bound: a highlight that stays on a square a piece sits on (a retry that put the piece
// back, a stale overlay) refused every scrape for good. A tear closes in a frame or two; one that holds
// for PUZ_ORIGIN_STALE_MS is a stale highlight, dropped (no ep right). Timed, not counted: other callers
// (the underpromotion check reads every 60 ms) would use up a read count in a burst.
let puzOriginKey = '';
let puzOriginSince = 0;
const PUZ_ORIGIN_STALE_MS = 3000;

function scrapePositionPuz() {
    if (isAnimating() && !animationStalled()) throw Error("Board is animating. Can't scrape.");
    const res = (site === 'chesscom') ? scrapePuzChesscom() : scrapePuzGround();
    return (res) ? getTurn() + '*****' + res : null;
}

// chess.com's board: each piece names its kind and its square in its classes
function scrapePuzChesscom() {
    let res = '';
    const occupied = new Set(); // squares holding a piece, for the torn-read guards below
    for (const piece of getPieces()) {
        const kind = [...piece.classList].find(c => /^[wb][pnbrqk]$/.test(c)), coords = chesscomSquareOf(piece);
        if (!kind || !coords) throw Error('A piece without a kind or a square.');   // half-mounted
        occupied.add(coords);
        res += `${kind[0]}-${kind[1]}-${coords}*****`;
    }
    // A chess.com puzzle ships pieces only, so the last move (the two highlighted squares) goes
    // along for the popup to derive an en-passant right. No highlights = no ep right.
    const placement = res; // pieces only, before any lm- suffix -- the torn-read comparison key
    let highlightKey = '';
    try {
        const [from, to] = getLastMoveHighlights().map(chesscomSquareOf);
        if (from && to) {
            highlightKey = `${from}${to}`;
            // Torn-read guard 1: chess.com paints the highlight overlay and the pieces separately.
            // getLastMoveHighlights names whichever end holds a piece `to`, so in a torn QUIET move
            // the origin reads as `to`. Every real move moves a piece: a changed highlight pair over
            // an unchanged placement is a tear, retried up to PUZ_TEAR_RETRIES, then accepted.
            const tearKey = `${placement}|${highlightKey}`;
            if (lastPuzPlacement && placement === lastPuzPlacement && highlightKey !== lastPuzHighlight) {
                puzTearCount = (puzTearKey === tearKey) ? puzTearCount + 1 : 1;
                puzTearKey = tearKey;
                if (puzTearCount <= PUZ_TEAR_RETRIES) throw Error('Board mid-update (highlight moved but no piece did).');
            } else {
                puzTearKey = ''; puzTearCount = 0;
            }
            // Torn-read guard 2: the highlight already names the opponent's reply while the moved
            // piece is still on its origin, a legal position that never existed (the "didn't wait
            // for the opponent and blundered" bug). Only `from` occupied proves it: requiring `to`
            // too would reject a settled castle highlighted by the rook's squares forever.
            if (occupied.has(from)) {
                if (puzOriginKey !== tearKey) { puzOriginKey = tearKey; puzOriginSince = Date.now(); }
                // stale: pieces only (the highlight stays the baseline, so guard 1 does not see it "move")
                if (Date.now() - puzOriginSince < PUZ_ORIGIN_STALE_MS) throw Error('Board mid-update (piece still on the last move\'s origin square).');
            } else {
                puzOriginKey = '';
                if (occupied.has(to)) res += `lm-${from}${to}*****`;
            }
        }
    } catch (e) {
        if (/mid-update/.test(e.message)) throw e; // torn read: must NOT be scraped at all
        /* no readable last move: pieces only */
    }
    // only an accepted read updates the baseline
    lastPuzPlacement = placement;
    lastPuzHighlight = highlightKey;
    return res;
}

// chessground (lichess, BlitzTactics): the kind in the classes, the square in the transform
function scrapePuzGround() {
    let res = '';
    const occupied = new Set();
    const pieceMap = {pawn: 'p', rook: 'r', knight: 'n', bishop: 'b', queen: 'q', king: 'k'};
    const colorMap = {white: 'w', black: 'b'};
    // one layout read per scrape: every piece is a square wide
    const squarePx = getBoard().getBoundingClientRect().width / 8;
    const black = getOrientation() === 'black';
    const sqName = (file, rank) => black
        ? String.fromCharCode('h'.charCodeAt(0) - file + 1) + rank
        : String.fromCharCode('a'.charCodeAt(0) + file - 1) + (9 - rank);
    // a translate(x, y) in squares, 1-based
    const cellOf = (t) => t.substring(t.indexOf('(') + 1, t.length - 1).replaceAll('px', '').replace(' ', '')
        .split(',').map(num => Number(num) / squarePx + 1);
    for (const piece of getPieces()) {
        if (piece.classList[0] === 'ghost') continue; // the drag placeholder
        const transform = piece.classList.contains('dragging')
            ? document.querySelector('.ghost')?.style.transform ?? piece.style.transform
            : piece.style.transform;
        const xyCoords = cellOf(transform);
        // fractional = mid-animation, which chessground no longer tags `.anim`: scraping now
        // emits a corrupt partial position ("8/8/8/8/8/8/8/NB1QBN1R")
        const file = Math.round(xyCoords[0]);
        const rank = Math.round(xyCoords[1]);
        if ((Math.abs(xyCoords[0] - file) > 0.1 || Math.abs(xyCoords[1] - rank) > 0.1)
                && !animationStalled()) {
            throw Error("Board is animating. Can't scrape.");
        }
        const coords = sqName(file, rank);
        occupied.add(coords);
        res += `${colorMap[piece.classList[0]]}-${pieceMap[piece.classList[1]]}-${coords}*****`;
    }
    // The last move, as on chess.com, for an en-passant right (Storm/Racer/BlitzTactics have no
    // move list); only with the destination occupied and the origin empty.
    try {
        const sqOf = el => {
            const [x, y] = cellOf(el?.style?.transform || '').map(Math.round);
            if (!(x >= 1 && x <= 8 && y >= 1 && y <= 8)) return null;
            return sqName(x, y);
        };
        const [from, to] = getLastMoveHighlights().map(sqOf);
        if (from && to && occupied.has(to) && !occupied.has(from)) res += `lm-${from}${to}*****`;
    } catch (e) { /* no readable last move: pieces only */ }
    return res;
}

// Is this chess.com board drawn from Black's side? The `flipped` class, else the pieces: a low rank
// drawn above a higher one. False when it cannot tell.
function boardShowsBlack(board) {
    if (!board) return false;
    if (board.classList?.contains('flipped')) return true;
    let lo = null, hi = null;
    for (const p of board.querySelectorAll?.('.piece') || []) {
        const m = /square-(\d)(\d)/.exec(p.className || '');
        if (!m) continue;
        const rank = +m[2];
        if (!lo || rank < lo.rank) lo = {rank, p};
        if (!hi || rank > hi.rank) hi = {rank, p};
    }
    if (!lo || lo.rank === hi.rank) return false;
    return lo.p.getBoundingClientRect().top < hi.p.getBoundingClientRect().top;
}

// The colour WE play when the page says so apart from the orientation (lichess never turns a Racing
// Kings board round; the bottom clock is still the player's); null otherwise. Pinned per game: the
// site's flip control swapped both readings mid-game. Re-read on a new path or under two plies.
const CC_GAME_PATH = /^\/(game|play)(\/|$)/;
let sidePin = null, sidePinGame = null;
function bottomColor() {
    if (site === 'lichess') {
        const c = document.querySelector('.rclock-bottom');
        if (!c) return null;
        return c.classList.contains('rclock-black') ? 'black' : c.classList.contains('rclock-white') ? 'white' : null;
    }
    if (site === 'chesscom' && !isChesscomVariants() && CC_GAME_PATH.test(location.pathname)) return getOrientation();
    return null;
}
function playerColor() {
    const now = bottomColor();
    if (!now) return null;
    if (location.pathname !== sidePinGame || (getMoveRecords()?.length ?? 0) < 2) {
        sidePinGame = location.pathname;
        sidePin = now;
    }
    return sidePin;
}
// the player has flipped the board, so "bottom" is the opponent
function boardFlippedFromSide() {
    const me = playerColor();
    return !!me && bottomColor() !== me;
}

function getOrientation() {
    let orientedBlack = true;
    // the last answer will do (every scrape asks afresh, every new move is pushed): asking walks the page's React tree
    if (site === 'taketaketake') return ((siteProbe.state || probeQuery())?.myColor === 'black') ? 'black' : 'white';
    if (site === 'chessbase') {
        // from the model, else from the side to move
        const geo = cbGeometry();
        if (geo) return geo.flipped ? 'black' : 'white';
        return siteProbe.state?.fen?.split(' ')[1] === 'b' ? 'black' : 'white';
    }
    // 4PC never uses this answer, and the variants branch would decode a sprite per piece for it
    if (is4PC()) return 'white';
    if (isChesscomVariants()) return getChesscomVariantsOrientation();
    if (site === 'chesscom') {
        const topLeftCoord = document.querySelector('.coordinate-light')
            || document.querySelector('.coords-light');
        // the labels exist only while coordinates are shown; otherwise the board itself says it. The
        // first light label is the top rank: '1'/'8' Inside, 'h1'/'a8' with chess.com's "Each square"
        // labels (an exact '1' test read every such board as White, issue 3). Outside labels are
        // `coordinate-grey` and fall through to the board.
        orientedBlack = topLeftCoord ? /1\s*$/.test(topLeftCoord.textContent) : boardShowsBlack(getBoard());
    } else if (site === 'lichess') {
        const topLeftCoord = document.querySelector('.files');
        // same trap: chessground always sets orientation-* on the board's own wrapper
        orientedBlack = topLeftCoord ? topLeftCoord.classList.contains('black')
            : !!getBoard()?.querySelector?.('.cg-wrap')?.classList.contains('orientation-black');
    } else if (site === 'blitztactics') {
        const topLeftCoord = document.querySelector('.files');
        orientedBlack = topLeftCoord && topLeftCoord.classList.contains('black');
    }
    return (orientedBlack) ? 'black' : 'white';
}

// the probe's SAN move list, through the same 'fen***' path as lichess and chess.com
function scrapePositionTT() {
    const st = probeQuery();
    if (!st) return; // no active game on this page
    let res = '***ttfen***';
    for (const m of st.moves) res += m.san + '*****';
    return res.replace(/[^\w-+=#*@&]/g, '');
}

// the board's rectangle in CSS pixels, from ChessBase's own model: {x, y, size, flipped, dragOnly} or null
function cbGeometry() {
    const g = siteProbe.state?.geo;
    return g?.size > 0 ? g : null;
}

// ChessBase Tactics: the FEN from the probe, shipped WHOLE (no sanitizer): puzzles start from arbitrary positions
function scrapePositionCB() {
    const fen = probeQuery()?.fen;
    return fen ? '***cbfen***' + fen : undefined;
}

// chess.com draws a right-click square mark as a `.highlight` too, same data-test-type, and can put
// it BEFORE the last-move pair: the turn and the ep token were read off a marked square. Measured
// 17.12.2026 on /analysis: marks are these four colours (plain, Shift, Ctrl, Alt) at opacity 0.8;
// the last move is the board theme's colour at 0.5. A mark needs BOTH: a theme may colour its last
// move like a mark (none of chess.com's built-in themes does, but a theme-asset board takes any colour
// from a CSS variable), and dropping a real last-move square loses the turn and ep reads.
const CHESSCOM_MARK_COLORS = new Set(['rgb(235, 97, 80)', 'rgb(172, 206, 89)', 'rgb(255, 170, 0)', 'rgb(82, 176, 220)']);
const CHESSCOM_MARK_OPACITY = '0.8';
const isChesscomMark = (ht) => CHESSCOM_MARK_COLORS.has(ht.style?.backgroundColor) && ht.style?.opacity === CHESSCOM_MARK_OPACITY;

// The chess.com root that holds the last-move highlights and pieces: the board, so a second board
// on the page cannot lend its own; the variants board keeps the document-wide read it always had.
function chesscomHighlightScope() {
    return (!isChesscomVariants() && getBoard()) || document;
}

function getLastMoveHighlights() {
    // An unreadable highlight pair is an ANSWER, "no last move readable": every half-mounted state
    // returns [] (a throw here also swallowed the torn-read guards in one caller's catch).
    let fromSquare, toSquare;
    if (site === 'chesscom') {
        const board = getBoard();
        if (!board) return [];
        const scope = chesscomHighlightScope();
        let highlights = Array.from(scope.querySelectorAll('.highlight'))
            .filter(ht => !isChesscomMark(ht));
        if (highlights.length === 3) {
            // three highlights: one is a user action (a dragged piece, or a clicked and released one)
            const held = board.querySelector('.piece.dragging') || board.querySelector('.hover-square');
            const heldSquareId = held?.className.match('square-[0-9][0-9]')?.[0];
            if (heldSquareId) highlights = highlights.filter(ht => !ht.classList.contains(heldSquareId));
        }
        [fromSquare, toSquare] = [highlights[0], highlights[1]];
        if (!fromSquare || !toSquare) return [];
        const toPiece = scope.querySelector(`.piece.${toSquare.classList[1]}`);
        if (!toPiece) [fromSquare, toSquare] = [toSquare, fromSquare];
    } else if (site === 'lichess') {
        [toSquare, fromSquare] = Array.from(document.querySelectorAll('.last-move'));
        if (!toSquare || !fromSquare) return [];
        const toPiece = getPieces().find(piece => piece.style.transform === toSquare.style.transform);
        if (!toPiece) [toSquare, fromSquare] = [fromSquare, toSquare];
    } else if (site === 'blitztactics') {
        [fromSquare, toSquare] = [document.querySelector('.move-from'), document.querySelector('.move-to')];
    }

    if (!fromSquare || !toSquare) throw Error('Last move highlights not found');
    return [fromSquare, toSquare];
}

function getTurn() {
    // The side to move, detected (the panel's header king switch is the override). Every read can
    // come up empty (constantly on Storm/Racer, where highlights and pieces disagree), and a throw
    // froze the panel on a dead position: every failure goes to turnFromContext.
    function turnFromContext() {
        // With a move list, the turn is the move count's parity from the first side to move: 'w',
        // or the custom start's (a lichess From Position game, a chess.com ?fen=).
        if (getMoveContainer()) {
            let firstTurn = 'w';
            if (site === 'lichess') {
                const startPos = startPosCache?.get?.(startPosKey())?.position;
                if (startPos && startPos[0] === 'b') firstTurn = 'b';
            } else if (site === 'chesscom') {
                firstTurn = chesscomSetupTurn() || chesscomUrlFenTurn() || 'w';
            }
            if (getMoveRecords().length % 2 === 0) return firstTurn;
            return (firstTurn === 'w') ? 'b' : 'w';
        }
        // No move list: a lichess GAME at its start, so White moves first whatever colour you play.
        if (site === 'lichess') return 'w';
        // The same on chess.com outside puzzles (Play Computer ships no move list at all), unless the
        // page was opened on a `?fen=`, which states the side to move.
        if (site === 'chesscom' && !isPuzzlePage()) return chesscomSetupTurn() || chesscomUrlFenTurn() || 'w';
        // the Daily Puzzle starts on the SOLVER's move, unlike a rated puzzle (opponent's move first)
        if (site === 'chesscom' && /^\/daily(-chess-puzzle)?(\/|$)/.test(location.pathname)) {
            return (getOrientation() === 'black') ? 'b' : 'w';
        }
        return (getOrientation() === 'black') ? 'w' : 'b'; // chess.com / blitztactics puzzle
    }

    // Storm and Racer never need the guess: every position is yours to move, and the board is
    // oriented with you at the bottom; the highlight read is wrong whenever overlay and pieces
    // disagree, constantly here. Not /training: there the turn genuinely alternates.
    if (site === 'lichess' && /^\/(storm|racer)(\/|$)/.test(location.pathname)) {
        return (getOrientation() === 'black') ? 'b' : 'w';
    }

    // an empty read ([], e.g. no `.last-move` at the start of a game) goes to turnFromContext
    let toSquare;
    try { toSquare = getLastMoveHighlights()[1]; } catch (e) { /* blitztactics still throws */ }
    if (!toSquare) return turnFromContext();

    let turn;
    if (site === 'chesscom') {
        const hlPiece = chesscomHighlightScope().querySelector(`.piece.${toSquare.classList[1]}`);
        const hlColorType = hlPiece && Array.from(hlPiece.classList).find(c => c.match(/[wb][prnbkq]/));
        turn = hlColorType ? ((hlColorType[0] === 'w') ? 'b' : 'w') : null;
    } else if (site === 'lichess' || site === 'blitztactics') {
        const toPiece = getPieces().find(piece => piece.style.transform === toSquare.style.transform);
        turn = toPiece ? (toPiece.classList.contains('white') ? 'b' : 'w') : null;
    }
    return turn || turnFromContext();
}

function getBoard() {
    if (site === 'taketaketake') {
        // the WebGPU canvas is exactly the 8x8 board
        return document.querySelector('canvas[class*="aspect-square"]') || document.querySelector('canvas');
    }
    if (isChesscomVariants()) {
        // .TheBoard-squares, not .TheBoard-layers: pieces are positioned relative to the SQUARES, and
        // the outer layers box also hosts the banks and player boxes (clicks drifted where they differ)
        return document.querySelector('.TheBoard-squares') || document.querySelector('.TheBoard-layers');
    }
    if (site === 'chesscom') return document.querySelector('.board');
    if (site === 'lichess') return document.querySelector('.main-board');
    if (site === 'blitztactics') return document.querySelector('.chessground-board');
    return undefined;
}

function getPieces() {
    if (site === 'taketaketake') return []; // no DOM pieces
    if (site === 'chesscom') {
        // scoped to the board: a second mini-board (a next-puzzle preview) would merge into one position
        const own = getBoard()?.querySelectorAll?.('.piece');
        return own?.length ? own : document.querySelectorAll('.piece');
    }
    const pieceSelector = {lichess: '.main-board piece', blitztactics: '.board-area piece'}[site];
    return Array.from(document.querySelectorAll(pieceSelector)).filter(piece => !!piece.classList[1]);
}

function isAnimating() {
    if (site === 'chesscom') return !!getBoard().getAttribute('data-test-animating');
    if (site === 'lichess' || site === 'blitztactics') return !!getBoard().querySelector('piece.anim');
    return false; // taketaketake: state-based scrape, no animating DOM
}
