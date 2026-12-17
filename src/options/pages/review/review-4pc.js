// FOUR-PLAYER CHESS, REVIEWED: a bypass lane that shares only the classifier with the two-player
// review (sharing more caused three bugs in the live 4PC work). The rules are Tetrarch's: the host
// answers `pgn4` with a FEN4 per ply. Tetrarch scores from the side to move's TEAM, so Teams scores
// are normalised to Red/Yellow once, at the source; FFA scores stay in the mover's own terms.
(function (root) {
'use strict';

const SEATS = ['R', 'B', 'Y', 'G'];
const SEAT_NAME = {R: 'Red', B: 'Blue', Y: 'Yellow', G: 'Green'};
// standard pairing, RULES.md §2: red+yellow against blue+green
const TEAM_OF = {R: 0, Y: 0, B: 1, G: 1};
const TEAM_NAME = ['Red & Yellow', 'Blue & Green'];

// The native host, one port per review run (run4pcReview disconnects at the end). A disconnect
// rejects everything in flight rather than leave a run hanging.
let port = null, seq = 0;
const pending = new Map();

function connect() {
    if (port) return port;
    port = chrome.runtime.connect({name: 'tetrarch-native'});
    port.onMessage.addListener((frame) => {
        if (frame?.fatal) {
            for (const p of pending.values()) p.reject(new Error(frame.fatal));
            pending.clear();
            return;
        }
        const p = frame && pending.get(frame.id);
        if (!p) return;
        if (frame.error) { pending.delete(frame.id); p.reject(new Error(errorText(frame))); return; }
        if (frame.info) { if (p.onInfo) p.onInfo(frame.info); return; }   // streamed depth update
        pending.delete(frame.id);
        p.resolve(frame);
    });
    port.onDisconnect.addListener(() => {
        port = null;
        for (const p of pending.values()) p.reject(new Error('Tetrarch host disconnected'));
        pending.clear();
    });
    return port;
}

// The page's translation when the i18n script is loaded, the English with its {vars} filled otherwise.
function tr(key, en, vars) {
    const I = self.MephistoI18n;
    return I && I.t ? I.t(key, en, vars) : en.replace(/\{(\w+)\}/g, (m, k) => String(vars?.[k] ?? m));
}

// The host's error, with the move it broke at: the parser names only token and seat, and a repeated
// token is otherwise impossible to find. `ply` is the 0-based token index, every seat counted.
function errorText(frame) {
    if (typeof frame.ply !== 'number') return frame.error;
    return tr('rv.4pc_error_at_ply', "{error} (move {n}, counting every player's move from the start)", {error: frame.error, n: frame.ply + 1});
}

function send(cmd, data, onInfo) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject, onInfo});
        try { connect().postMessage({id, cmd, ...data}); }
        catch (e) { pending.delete(id); reject(e); }
    });
}

function disconnect() {
    try { port?.disconnect(); } catch (e) { /* already gone */ }
    port = null;
    pending.clear();
}

async function replay(pgn4Text) {
    const r = await send('pgn4', {pgn4: pgn4Text});
    if (!r || !Array.isArray(r.frames)) throw new Error('the host returned no frames');
    return r;
}

// one position, searched; a position Tetrarch refuses goes ungraded instead of ending the review
async function analyse(fen4, movetime, onInfo) {
    try {
        return (await send('analyse', {fen4, time: movetime}, onInfo)) || {};
    } catch (e) {
        if (/^Tetrarch: search failed/.test(String(e && e.message))) return {};
        throw e;
    }
}

// score in the RED/YELLOW team's favour; `cp` arrives from the side to move's team
function toTeamCp(cp, turn) {
    if (typeof cp !== 'number') return null;
    return TEAM_OF[turn] === 0 ? cp : -cp;
}

// A line's score in cp, a mate encoded like toWhiteCp (MATE_CP less the distance). The host relays
// `score mate N` as `mate`; `mate 0` is the mating move itself, a win for the side to move.
function lineCp(l, MATE_CP) {
    if (typeof l.score === 'number') return l.score;
    if (typeof l.cp === 'number') return l.cp;
    if (typeof l.mate === 'number') return l.mate >= 0 ? MATE_CP - l.mate : -(MATE_CP + l.mate);
    return null;
}

// The seat that actually moves out of frame `f`. chess.com writes no `#`/`S` for a seat left with no
// move, so Tetrarch drops it without a frame: `f.turn` still names the stuck seat, and the mover is
// the first seat from `turn` still alive in `next`. An explicit terminator (no move) is `turn`'s own,
// except an FFA `#`/`S`, where the engine searched for the next live seat. The LAST frame has no
// `next`: in FFA the engine's best move says whose search it was (the seat on its from-square).
function moverOf(f, next, isFfa, best) {
    if (!next && isFfa) {
        const s = seatOfMove(f.fen4, best);
        return s && Array.isArray(f.alive) && f.alive[SEATS.indexOf(s)] ? s : f.turn;
    }
    if (next && next.move == null && !(isFfa && (next.token === '#' || next.token === 'S'))) return f.turn;
    const alive = next && next.alive;
    let k = SEATS.indexOf(f.turn);
    if (!Array.isArray(alive) || k < 0) return f.turn;
    for (let n = 0; n < SEATS.length; n++, k = (k + 1) % SEATS.length) if (alive[k]) return SEATS[k];
    return f.turn;
}

// The FEN4 cell on square `sq` ('h2'): '' when empty, null off the board or for a bad FEN4. FEN4's
// board is the last '-' field, rank 14 first; a cell is a run of empties or seat letter + type
// ('d' first = dead, then the type, or the old seat and the type).
function cellAt(fen4, sq) {
    const m = /^([a-n])(1[0-4]|[1-9])$/.exec(String(sq || ''));
    if (!m || typeof fen4 !== 'string') return null;
    const rows = fen4.slice(fen4.lastIndexOf('-') + 1).split('/');
    const row = rows[14 - Number(m[2])];
    if (row == null) return null;
    let file = 0;
    const want = 'abcdefghijklmn'.indexOf(m[1]);
    for (const cell of row.split(',')) {
        if (/^\d+$/.test(cell)) {
            file += parseInt(cell, 10);
            if (file > want) return '';
            continue;
        }
        if (file === want) return cell;
        file++;
    }
    return null;
}

const SQ_RE = /^([a-n](?:1[0-4]|[1-9]))([a-n](?:1[0-4]|[1-9]))([qrbnkd]?)$/;

// The seat whose live piece stands on `move`'s from-square in `fen4`, or null.
function seatOfMove(fen4, move) {
    const m = /^([a-n](?:1[0-4]|[1-9]))/.exec(String(move || ''));
    const cell = m && cellAt(fen4, m[1]);
    if (!cell) return null;
    const s = cell[0].toUpperCase();
    return SEATS.includes(s) ? s : null;
}

// An engine move ('j1i3', 'h13h14q') in the PGN4 long algebraic the move list prints ('Nj1-i3',
// 'h13-h14=Q'), read off the position it is played from; the raw move when that position does not
// hold it. No '+'/'#' and no O-O: those need the rules, which live in the host.
function moveToken(fen4, move) {
    const m = SQ_RE.exec(String(move || ''));
    const from = m && cellAt(fen4, m[1]);
    if (!from) return move || null;
    const type = from[from.length - 1].toUpperCase();
    return (type === 'P' ? '' : type) + m[1] + (cellAt(fen4, m[2]) ? 'x' : '-') + m[2]
         + (m[3] ? '=' + m[3].toUpperCase() : '');
}

function scoreText(cp) {
    if (typeof cp !== 'number') return null;
    const C = self.MephistoClassify;
    if (C && C.isMateScore(cp)) return (cp > 0 ? '#' : '#-') + (C.MATE_CP - Math.abs(cp));
    // signed, as the two-player report prints it
    return (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2);
}

// Search every position, then grade each move with the SHARED classifier. No human model or
// strength estimate: Maia knows one game and it is not this one.
//   Teams: zero-sum, so before/after evals flip into the mover's team's terms (verified live).
//   FFA: paranoid search, consecutive evals belong to different seats, so a move is graded WITHIN
//        one search (best line vs the played move's line); outside the lines it gets no verdict.
async function runReview(pgn4Text, {movetime = 1000, onProgress, isCancelled} = {}) {
    const C = self.MephistoClassify;
    if (!C) throw new Error('the classifier is not loaded');
    const {frames, terminations, tags, variant, mode, setup} = await replay(pgn4Text);
    if (frames.length < 2) throw new Error('that PGN4 has no moves to review');
    const isFfa = /ffa/i.test(String(variant)) || String(mode) === '0';
    // MultiPV 1: above 1 Teams switches to a full-window search (~3 plies less) for lines nobody reads.
    // Setup picks the net with Mode; without it a modern-setup game ran on the classic net (~22 Elo
    // worse there). Every search sends the whole position, so the setup's board reset is harmless.
    const options = {Mode: isFfa ? 'ffa' : 'teams', MultiPV: 1};
    if (typeof setup === 'string' && setup) options.Setup = setup;
    await send('configure', {options}).catch(() => {});

    const evals = new Array(frames.length).fill(null);
    for (let i = 0; i < frames.length; i++) {
        if (isCancelled?.()) throw new Error('stopped');
        onProgress?.(i / frames.length, tr('rv.p_position', 'position {i} of {n}', {i: i + 1, n: frames.length}));
        const res = await analyse(frames[i].fen4, movetime);
        // `0000` is the engine's "no legal move": the seat to move is mated or stalemated
        const lines = (res.lines || []).map(l => ({
            move: l.move || (l.pv || [])[0] || null,
            cp: lineCp(l, C.MATE_CP),
        })).filter(l => l.move !== '0000');
        let cp = lines[0]?.cp ?? null;
        const bestmove = res.bestmove && res.bestmove !== '0000' ? res.bestmove : null;
        // A finished Teams position gets no engine score, so the rules fill it (Teams: the first mate
        // wins, RULES.md 7), from the host's `check` flags only. Not on a terminator frame: `turn` is
        // already the next seat, not in check, and a won game would read 0.00.
        const f = frames[i], seatIdx = SEATS.indexOf(f.turn);
        const ended = (f.move == null && !!f.token) || (Array.isArray(f.alive) && f.alive.includes(false));
        if (!isFfa && cp == null && !lines.length && !bestmove && !ended && Array.isArray(f.check) && seatIdx >= 0) {
            cp = f.check[seatIdx] ? -C.MATE_CP : 0;
        }
        evals[i] = {
            teamCp: isFfa ? cp : toTeamCp(cp, f.turn),
            best: bestmove || lines[0]?.move || null,
            lines,
            mover: moverOf(f, frames[i + 1], isFfa, bestmove || lines[0]?.move),   // whose search this is
        };
    }

    const moves = [];
    for (let i = 0; i + 1 < frames.length; i++) {
        const f = frames[i], next = frames[i + 1];
        if (!next.move) continue;                       // a terminator, not a move
        const seat = moverOf(f, next, isFfa);
        const rank = evals[i]?.lines?.findIndex(l => l.move === next.move);
        const playedCp = rank >= 0 ? evals[i].lines[rank].cp : null;
        let winBefore, winAfter;
        if (isFfa) {
            const s1 = evals[i]?.lines?.[0]?.cp;
            winBefore = (typeof s1 === 'number') ? C.winPercent(s1) : null;
            winAfter = (typeof playedCp === 'number') ? C.winPercent(playedCp) : null;
        } else {
            const before = evals[i]?.teamCp, after = evals[i + 1]?.teamCp;
            const sign = TEAM_OF[seat] === 0 ? 1 : -1;
            winBefore = (before == null) ? null : C.winPercent(before * sign);
            winAfter = (after == null) ? null : C.winPercent(after * sign);
        }
        const klass = (winBefore == null || winAfter == null) ? null
            : C.classify({
                winBefore, winAfter,
                rank: rank >= 0 ? rank + 1 : null,
                onlyMove: false,     // the host does not report the legal-move count
                isBook: false,       // no 4-player opening book exists
                secondWin: null,
                sacrifice: false,    // the sacrifice probe is 8x8 chess.js; it cannot read this board
            });
        moves.push({
            ply: i, seat, seatName: SEAT_NAME[seat] || seat,
            group: isFfa ? SEATS.indexOf(seat) : TEAM_OF[seat],
            move: next.move, token: next.token, klass,
            winBefore, winAfter, best: evals[i]?.best || null,
            // FFA: the played move's line from the mover's own search (evals[i + 1] is another seat's view)
            teamCpAfter: (isFfa ? playedCp : evals[i + 1]?.teamCp) ?? null,
        });
    }

    // Accuracy per group on the two-player curve. FFA prices ONE line, so a win gap exists only for
    // moves that matched and would read 100% for everyone: FFA reports the engine-move rate instead
    // until the engine prices more lines.
    const groupNames = isFfa ? SEATS.map(x => SEAT_NAME[x]) : TEAM_NAME.slice();
    const sawChoice = moves.some(m => m.winAfter != null && m.winBefore !== m.winAfter);
    const accuracy = groupNames.map((_, g) => {
        if (isFfa && !sawChoice) return null;
        const mine = moves.filter(m => m.group === g && m.winBefore != null && m.winAfter != null);
        if (!mine.length) return null;
        const each = mine.map(m => Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * Math.max(0, m.winBefore - m.winAfter)) - 3.1669 + 1)));
        return Math.round(each.reduce((a, b) => a + b, 0) / each.length * 10) / 10;
    });
    const matched = groupNames.map((_, g) => {
        const mine = moves.filter(m => m.group === g);
        return {hit: mine.filter(m => m.move === m.best).length, of: mine.length};
    });
    const counts = groupNames.map((_, g) => {
        const out = {};
        for (const m of moves) if (m.group === g && m.klass) out[m.klass] = (out[m.klass] || 0) + 1;
        return out;
    });

    onProgress?.(1, tr('rv.p_done', 'done'));
    return {frames, terminations, tags, variant, mode, isFfa, evals, moves, accuracy, counts,
            matched, groupNames, teamNames: TEAM_NAME, seatName: SEAT_NAME};
}

root.Mephisto4PC = {replay, analyse, runReview, disconnect, toTeamCp, scoreText, moveToken,
                    SEATS, SEAT_NAME, TEAM_OF, TEAM_NAME};

})(typeof self !== 'undefined' ? self : globalThis);
