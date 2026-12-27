// What the probes in the page's own world hand over: the boards of TakeTakeTake and ChessBase, the solutions of
// puzzles (puz-probe.js) and the answers to a direct move (mv-probe.js); and which pages are puzzle pages. A page
// script: it shares one scope with content-script.js.

// A puzzle page, from the URL (a lichess puzzle has a real move list, so the scrape cannot tell).
// Rush, Storm, Racer and Streak count: they are puzzles under a clock.
const LI_PUZZLE_ROUTE = /^\/(training|storm|racer|streak)(\/|$)/;
// /daily is the Daily Puzzle (/daily-chess-puzzle redirects there); daily GAMES live under /game/daily
const CC_PUZZLE_ROUTE = /^\/(puzzles|lessons\/practice|daily|daily-chess-puzzle)(\/|$)/;
function isPuzzlePage() {
    if (site === 'lichess') return LI_PUZZLE_ROUTE.test(location.pathname);
    if (site === 'chesscom') return CC_PUZZLE_ROUTE.test(location.pathname);
    if (site === 'blitztactics') return true; // the whole site is puzzles
    // tactics.chessbase.com too: Auto-Next's Solve button answers only to Puzzle Mode
    return site === 'chessbase';
}

// TakeTakeTake (a WebGPU canvas) and ChessBase (a canvas) are read from MAIN-world probes
// (tt-probe.js, cb-probe.js), which answer a query SYNCHRONOUSLY, so ttQuery() is a plain read. Each
// probe announces a random per-session channel id on the fixed 'm9' rendezvous. State = the query
// response (never schedulePush, or it self-loops); update = the probe's push, which schedules a scrape.
// PUSH from the probe's subscription, which refreshes + schedules a scrape.)
let ttState = null, ttSid = null;
let cbState = null, cbSid = null;
function onProbeAnnounce(e) {
    let d;
    try { d = JSON.parse(e.detail); } catch (err) { return; }
    if (!d || !d.s) return;
    if (!PROBE_TYPES.includes(d.t)) return;   // only the probe this host can have (see below)
    // one channel per probe per document, or every name a page offered stacked another listener
    if (d.t === 'tt' && !ttSid) {
        ttSid = d.s;
        document.addEventListener(ttSid + 's', ev => { try { ttState = JSON.parse(ev.detail); } catch (err) { ttState = null; } });
        // gated on the observer too: a closed panel keeps its config but must not scrape per move
        document.addEventListener(ttSid + 'u', ev => { try { ttState = JSON.parse(ev.detail); } catch (err) { return; } if (config && positionObserver) schedulePush(); });
    } else if (d.t === 'cb' && !cbSid) {
        cbSid = d.s;
        document.addEventListener(cbSid + 's', ev => { try { cbState = JSON.parse(ev.detail); } catch (err) { cbState = null; } });
        document.addEventListener(cbSid + 'u', ev => { try { cbState = JSON.parse(ev.detail); } catch (err) { return; } if (config && positionObserver) schedulePush(); });   // gated as tt above
    } else if (d.t === 'puz' && !puzSid) {
        puzSid = d.s;
        document.addEventListener(puzSid + 'p', ev => {
            let got;
            try { got = JSON.parse(ev.detail); } catch (err) { return; }
            acceptPuzzleCaptures(got?.found);
        });
        // the probe has most likely caught the page's bootstrap payload already: ask for a replay
        try { document.dispatchEvent(new CustomEvent(puzSid + 'r')); } catch (err) { /* */ }
    } else if (d.t === 'mv' && !mvSid) {
        mvSid = d.s;
        document.addEventListener(mvSid + 'd', ev => {
            let r;
            try { r = JSON.parse(ev.detail); } catch (err) { return; }
            const settle = r && directMoveWaits.get(r.id);
            if (settle) { directMoveWaits.delete(r.id); settle(r); }
        });
    }
}

// Listen only where a probe can exist, only for that host's probe type, and for `puz` only on a
// puzzle route of the URL loaded: anything else made one synthetic announce an install check (the
// `puz` reply goes to a name the caller chooses). isPuzzlePage() cannot run here: `site` is set at load.
const PUZ_ROUTE_AT_LOAD = /(^|\.)lichess\.org$/.test(location.hostname) ? LI_PUZZLE_ROUTE : CC_PUZZLE_ROUTE;
// On lichess and chess.com each probe's type is added as its listener goes on, so a page announcing on
// m9 is answered only by the probe that setting turned on (a `puz` reply on a game page was an install check).
const PROBE_TYPES = /(^|\.)taketaketake\.com$/.test(location.hostname) ? ['tt']
    : location.hostname === 'tactics.chessbase.com' ? ['cb'] : [];
if (/(^|\.)taketaketake\.com$/.test(location.hostname) || location.hostname === 'tactics.chessbase.com') {
    document.addEventListener('m9', onProbeAnnounce);
} else if (/^(www\.)?(chess\.com|lichess\.org)$/.test(location.hostname)
        && PUZ_ROUTE_AT_LOAD.test(location.pathname || '')) {
    chrome.storage.local.get('puzzle_capture', ({puzzle_capture: v}) => {
        if (v === 'true') { PROBE_TYPES.push('puz'); document.addEventListener('m9', onProbeAnnounce); }
    });
}
// Direct Moves (mv-probe.js) on every lichess and chess.com page, only while the setting is on. A second
// addEventListener of the same function is a no-op, so a puzzle page with both probes listens once.
if (/^(www\.)?(chess\.com|lichess\.org)$/.test(location.hostname)) {
    chrome.storage.local.get('direct_moves', ({direct_moves: v}) => {
        // `mv` only: nothing is sent back on an announce, the probe is only listened to
        if (v === 'true') { PROBE_TYPES.push('mv'); document.addEventListener('m9', onProbeAnnounce); }
    });
}

// --- captured puzzle solutions ---------------------------------------------------------------
// The probe (puz-probe.js) reports things SHAPED like a puzzle. A line is kept only if chess.js
// replays it in full from its position; whether that position is the BOARD's is checked at lookup in
// popup.js. Keyed by placement + side, so a capture from a different run can only miss.
const puzzleCaptures = new Map();   // "placement stm" -> {line, id, where}
let puzSid = null;
// --- Direct Moves ----------------------------------------------------------------------------------
// The move goes to the page through mv-probe.js instead of two clicks: the lichess game socket, or
// chess.com's board API. null = not tried or not confirmed in time, and the caller clicks as before.
let mvSid = null;
const directMoveWaits = new Map();   // request id -> settle(answer)
let directMoveId = 0;
// lichess echoes in ~20-30 ms (measured); chess.com answers synchronously. Past this the clicks take over.
// Resolves true (played), false (refused because an earlier direct move still waits for its echo: play
// nothing, the echo brings a new position) or null (not played: click it).
const DIRECT_MOVE_WAIT_MS = 1500;
// mv-probe.js's PENDING_MS (5 s) plus a margin: a move it refused as pending is asked for again after this
const DIRECT_PENDING_RETRY_MS = 5500;
// chess.com: the board's game.move is confirmed by the board's own FEN only, which cannot tell whether a LIVE
// game's server got the move (a board that shows our move while the server never saw it loses on time).
// So only where that was tested, against the computer, and on puzzle pages, which the page checks itself.
const CC_COMPUTER_ROUTE = /^\/play\/computer(\/|$)/;
function directMoveWanted(move) {
    // an antichess king promotion (k) is not a move the probe takes
    return !!(config?.direct_moves && mvSid && UCI_RE.test(move ?? '') && move[4] !== 'k'
              && (site === 'lichess' || (site === 'chesscom' && !isChesscomVariants()
                                         && (CC_COMPUTER_ROUTE.test(location.pathname) || CC_PUZZLE_ROUTE.test(location.pathname)))));
}
function directMove(move) {
    if (!directMoveWanted(move)) return Promise.resolve(null);
    const id = ++directMoveId;
    return new Promise((resolve) => {
        const timer = setTimeout(() => { directMoveWaits.delete(id); resolve(null); }, DIRECT_MOVE_WAIT_MS);
        directMoveWaits.set(id, (r) => {
            clearTimeout(timer);
            bgLog('direct move', {move, ok: !!r.ok, why: r.why || null, ms: r.ms ?? null});
            resolve(r.ok ? true : r.why === 'pending' ? false : null);
        });
        try { document.dispatchEvent(new CustomEvent(mvSid + 'm', {detail: JSON.stringify({id, u: move})})); }
        catch (e) { clearTimeout(timer); directMoveWaits.delete(id); resolve(null); }
    });
}
let puzzleReported = 0;
let puzzleUnreadLogged = 0; // unread-shape lines logged, capped apart from the summary's
// "Nothing captured" has three causes (no payload, an unreadable encoding, a line that does not
// replay), so the diagnostics carry a count for each and one raw sample.
let puzzleSeen = 0;       // candidate payloads the probe offered
let puzzleUnread = 0;     // ...whose solution field was in an encoding we could not decode
let puzzleRejected = 0;   // ...that decoded but would not replay from any candidate position
let puzzleSample = null;  // a short look at the last thing we could not use

function puzzleCaptureKey(fen) {
    const p = String(fen).trim().split(/\s+/);
    return `${p[0]} ${p[1] === 'b' ? 'b' : 'w'}`;
}

// chess.js throws on an illegal move, and rejecting a payload is the normal path here
function puzzleTryMove(c, m) {
    try { return !!c.move(m); } catch (e) { return false; }
}

// chess.com's TCN, two characters per move. Same algorithm as the importer in puzzle-db.js (the
// service worker's copy, out of reach of this world): if either copy changes, both must.
const PUZ_TCN_ALPHABET =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';

function puzzleTcnToUci(tcn) {
    if (typeof tcn !== 'string' || !tcn.length || tcn.length % 2) return null;
    const sq = (i) => String.fromCharCode(97 + (i % 8)) + (Math.floor(i / 8) + 1);
    const out = [];
    for (let i = 0; i < tcn.length; i += 2) {
        const from = PUZ_TCN_ALPHABET.indexOf(tcn[i]);
        let to = PUZ_TCN_ALPHABET.indexOf(tcn[i + 1]);
        if (from < 0 || to < 0 || from > 63) return null;
        let promo = '';
        if (to > 63) {
            promo = 'qnrbkp'[Math.floor((to - 64) / 3)] || '';
            to = from + (from < 16 ? -8 : 8) + ((to - 64) % 3) - 1;
            if (to < 0 || to > 63) return null;
        }
        out.push(sq(from) + sq(to) + promo);
    }
    return out.join(' ');
}

// chess.com's Daily Puzzle ships SAN under the same `tcnMoveList` key the rated tactics use for TCN,
// read against the fen beside it; null unless legal all the way through. The tokens are read as
// puzzle-db.js ccDailySans reads them (a test compares the two); a variation in parentheses is refused.
function puzzleSanToUci(fen, text) {
    if (typeof fen !== 'string' || !fen.trim() || typeof text !== 'string') return null;
    if (/[()]/.test(text)) return null;
    const san = text.split(/\s+/).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t))
        .map(t => t.replace(/^\d*\.+/, '').replace(/^0-0(-0)?(?=[+#]?$)/, (m, q) => (q ? 'O-O-O' : 'O-O')))
        .filter(Boolean);
    if (!san.length || san.length > 400) return null;
    try {
        const c = new Chess('chess', fen.trim());
        const out = [];
        for (const s of san) {
            let m = null;
            try { m = c.move(s); } catch (e) { return null; }
            if (!m) return null;
            out.push(m.from + m.to + (m.promotion || ''));
        }
        return out.join(' ');
    } catch (e) { return null; }
}

// Does this whole line replay from this position? A partial fit is a misread payload.
function puzzleLineFits(fen, moves) {
    try {
        const c = new Chess('chess', fen);
        for (const m of moves) {
            if (!puzzleTryMove(c, {from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) return false;
        }
        return true;
    } catch (e) { return false; }
}

// Every reading that might be the solution (TCN and SAN are decoded here); only one that replays
// legally survives, so offering several costs nothing.
function puzzleSolutionReadings(f) {
    const lineStrs = [f.line, ...(Array.isArray(f.alts) ? f.alts : [])].filter(Boolean);
    if (!lineStrs.length && f.raw && typeof f.raw.value === 'string') {
        lineStrs.push(...[puzzleTcnToUci(f.raw.value.trim()), puzzleSanToUci(f.fen, f.raw.value)].filter(Boolean));
    }
    return lineStrs;
}

// Candidate starting positions: the stated FEN, or (lichess) positions derived from the game's
// moves, where the puzzle starts by convention; the one the whole line replays from is kept.
function puzzleStartCandidates(f) {
    const cands = [];
    if (typeof f.fen === 'string' && f.fen.trim()) {
        const parts = f.fen.trim().split(/\s+/);
        cands.push(parts.length >= 4 ? f.fen.trim()
                 : `${parts[0]} ${parts[1] || 'w'} ${parts[2] || '-'} ${parts[3] || '-'} 0 1`);
    }
    if (typeof f.pgn === 'string' && f.pgn.trim()) {
        const san = f.pgn.trim().split(/\s+/).filter(Boolean);
        // measured on lichess /training: the position after the FULL move list, solution[0] the
        // solver's move; the payload's ply is offered too
        const cuts = [san.length];
        if (Number.isInteger(f.ply) && f.ply >= 0 && f.ply <= san.length) { cuts.push(f.ply, f.ply + 1); }
        for (const cut of cuts) {
            if (cut > san.length) continue;
            try {
                const c = new Chess('chess');
                if (san.slice(0, cut).every(m => puzzleTryMove(c, m))) cands.push(c.fen());
            } catch (e) { /* not a game we can replay */ }
        }
    }
    return cands;
}

// The first (position, reading) pair legal all the way through: {start, moves}, both null when none is.
function puzzleFirstFit(cands, lineStrs) {
    for (const cand of cands) {
        for (const s of lineStrs) {
            const mv = String(s).split(/\s+/).filter(Boolean);
            if (mv.length && puzzleLineFits(cand, mv)) return {start: cand, moves: mv};
        }
    }
    return {start: null, moves: null};
}

// One verified line under its position, most recent last; true when the position was new.
function storePuzzleCapture(fen, line, f, rating) {
    if (!line.length) return false;
    const key = puzzleCaptureKey(fen);
    const fresh = !puzzleCaptures.has(key);
    // delete first: Map.set keeps an existing key's first slot, so the cap would evict it first
    puzzleCaptures.delete(key);
    puzzleCaptures.set(key, {line: line.join(' '), id: f.id || null, where: f.where || null, rating});
    return fresh;
}

function acceptPuzzleCaptures(found) {
    // Opt-in: a tab loaded before the setting went off still has a probe. Before config arrives the
    // intent is unknown, so nothing is dropped on that account.
    if (config && !config.puzzle_capture) return;
    if (!Array.isArray(found) || !found.length) return;
    let kept = 0, unknown = 0;
    for (const f of found) {
        if (!f) continue;
        puzzleSeen++;
        const lineStrs = puzzleSolutionReadings(f);
        if (!lineStrs.length) {
            if (f.raw) {
                unknown++;
                puzzleUnread++;
                puzzleSample = `unread ${f.raw.key}=${String(f.raw.value).slice(0, 90)}`;
                if (puzzleUnreadLogged < 3) {
                    puzzleUnreadLogged++;
                    console.log(`puzzle capture: a solution field "${f.raw.key}" in an encoding that is `
                              + `neither UCI nor TCN nor SAN nor move objects: ${String(f.raw.value).slice(0, 120)}`);
                }
            } else {
                puzzleSample = `no solution field beside fen=${String(f.fen || f.pgn || '?').slice(0, 40)}`;
            }
            continue;
        }

        const cands = puzzleStartCandidates(f);
        const {start, moves} = puzzleFirstFit(cands, lineStrs);
        if (!start || !moves) {
            // decoded but does not replay from any offered position: the pairing or convention is wrong
            puzzleRejected++;
            puzzleSample = `rejected ${String(lineStrs[0]).slice(0, 40)} vs ${cands.length} position(s)`;
            if (puzzleReported < 3) {
                puzzleReported++;
                console.log(`puzzle capture: read a solution (${String(lineStrs[0]).slice(0, 40)}) but it does `
                          + `not replay from any of the ${cands.length} position(s) offered with it`);
            }
            continue;
        }

        // Whose move is first differs by site and mode (Storm and chess.com rated tactics store the
        // position BEFORE the opponent's setup move; lichess /training after it; see puzzle-db.js).
        // Both readings are stored under their own positions and the board picks; the pre-setup one
        // has the opponent to move, so nothing is played from it.
        const rating = (typeof f.rating === 'number' && f.rating > 0) ? f.rating : null;
        const store = (fen, line) => { if (storePuzzleCapture(fen, line, f, rating)) kept++; };
        store(start, moves);
        if (moves.length >= 2) {
            try {
                const c = new Chess('chess', start);
                const m = moves[0];
                if (puzzleTryMove(c, {from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4]})) {
                    store(c.fen(), moves.slice(1));
                }
            } catch (e) { /* the direct reading is still stored */ }
        }
    }
    if (puzzleCaptures.size > 400) {
        // a Storm run is ~137; keep the most recently captured
        const drop = puzzleCaptures.size - 400;
        let i = 0;
        for (const k of puzzleCaptures.keys()) { if (i++ >= drop) break; puzzleCaptures.delete(k); }
    }
    // at most 3 times per page; an unreadable shape is the report worth having
    if ((kept || unknown) && puzzleReported < 3) {
        puzzleReported++;
        console.log(`puzzle capture: ${puzzleCaptures.size} position(s) with a verified line`
                  + (unknown ? `, ${unknown} candidate(s) in an encoding not recognised` : ''));
    }
}

// The answer for the position actually on the board, or nothing. On `self` because popup.js loads
// before this file (the isolated world is not page-visible).
function puzzleCaptureFor(fen) {
    return puzzleCaptures.get(puzzleCaptureKey(fen)) || null;
}
self.puzzleCaptureFor = puzzleCaptureFor;


// which sources the stored captures came from (page / fetch / xhr / ws / res.json / res.text / cdp)
self.puzzleCaptureDebug = () => ({
    size: puzzleCaptures.size,
    wheres: [...new Set([...puzzleCaptures.values()].map(v => v.where))],
    probe: puzSid ? 'connected' : 'no',
    seen: puzzleSeen, unread: puzzleUnread, rejected: puzzleRejected, last: puzzleSample,
});

function ttQuery() {
    if (ttSid) { try { document.dispatchEvent(new CustomEvent(ttSid + 'q')); } catch (e) { /* stale */ } }
    return ttState;
}
