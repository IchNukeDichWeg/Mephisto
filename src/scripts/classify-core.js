// The move classifier, shared by the Game Review and the panel: one copy of the scheme, so the two
// cannot drift. Classic script: importScripts-able, <script>-able, and loadable as a content script.
(function (root) {
'use strict';

function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }

const MATE_CP = 100000;   // a mate score, kept far outside any real eval so ordering still works
function isMateScore(cp) { return Math.abs(cp) > MATE_CP - 1000; }

// lila's WinPercent.scala curve with a WIDER window: lila ceils the cp at +-1000 and counts a mate as
// that ceiling (97.5%); this clamps at +-2000 and puts a mate at 100/0. The grades and graph are tuned on it.
function winPercent(cp) {
    if (isMateScore(cp)) return cp > 0 ? 100 : 0;
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamp(cp, -2000, 2000))) - 1);
}

// lila's move accuracy (AccuracyPercent.scala) from the mover's win% before and after; the +1 is its
// "uncertainty bonus". The panel's copy (accuracy_from_drop) is pinned to this one by the suite.
const moveAccuracy = (before, after) => clamp(103.1668 * Math.exp(-0.04354 * Math.max(0, before - after)) - 3.1669 + 1, 0, 100);

const BLUNDER = 20, MISTAKE = 10, INACCURACY = 5, GOOD = 2;
// A move that gives up under 0.1 win% is Best even when it is not the engine's first line. Fitted
// against chess.com's classifier on half of 42 games / 3,298 plies, scored on the other half
// (24.11.2026): agreement 61.3% -> 64.6% (61.1 -> 63.7 swapped), Best recall 76.0 -> 89.3%.
// Refitting the other bands did not hold up out of sample (61.3 -> 61.2%), so they stay as published.
const BEST = 0.1;

// RATING-SCALED GRADES. chess.com judges a weaker player more gently: with only the Elo tags changed it
// changed 263 of 858 grades at 800, 127 at 1500, 57 at 2200 (10 games, 25.11.2026). A loss is scaled by
// sqrt(rating / 1500). Held-out agreement, both halves: 800 66.1/58.7% -> 70.8/71.2%, 2200 62.8/62.2 ->
// 63.0/64.8, 3000 56.6/58.7 -> 57.4/60.2, 1500 unchanged. A missing rating changes nothing.
const RATING_SCALED = true;
function lossScale(rating) {
    if (!RATING_SCALED || !(rating > 0)) return 1;
    return Math.sqrt(clamp(rating, 400, 3200) / 1500);
}

// MISS = A CHANCE THE OPPONENT GAVE, NOT TAKEN: the previous move gave away 7+ win% and this one gives
// 7+ back while the mover still holds 30%+. chess.com gave ~30 Misses on 10 games where the old rule
// gave 2; agreement 63.8 -> 66.4% at real ratings (25.11.2026, not fitted on that check). Needs
// `prevLost`; a caller without it (the panel) keeps the old rule.
const MISS_ON_OPPONENT_ERROR = true;

const PIECE_VAL = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};

// Did this move GIVE UP material? A swap-off on the destination square, cheapest attacker first.
// It answers "was material offered", not "was it sound": soundness is the engine's job.
function sacrificesMaterial(Chess, variant, fenBefore, uci) {
    // antichess and atomic do not trade by these rules: no claim rather than a wrong one
    if (variant === 'antichess' || variant === 'atomic') return false;
    try {
        const c = new Chess(variant || 'chess', fenBefore);
        const from = uci.slice(0, 2), to = uci.slice(2, 4);
        const mover = c.get(from);
        const mv = c.move({from, to, promotion: uci[4]});
        if (!mv) return false;
        const standing = c.get(to);
        if (!standing || !mover) return false;
        // what the move won, from the MOVE: en passant takes a pawn that never stood on `to`
        let gain = mv.captured ? PIECE_VAL[mv.captured] : 0;
        // a promoted piece stakes only the PAWN it was, or every defended promotion reads as a queen sac
        const staked = mv.promotion ? PIECE_VAL.p : PIECE_VAL[standing.type];
        // cheapest opponent capture, then our cheapest recapture, alternating; returns what the
        // OPPONENT nets by starting it. The board is put back after.
        const swapOff = (firstOf) => {
            let side = 'them', sq = null, onSquare = staked, made = 0;
            const balance = [];
            for (let ply = 0; ply < 8; ply++) {
                const caps = c.moves({verbose: true}).filter(m => m.captured && (ply === 0 ? firstOf(m) : m.to === sq));
                if (!caps.length) break;
                // a pawn capturing onto the last rank comes once per piece, knight first in chess.js: take the queen
                caps.sort((a, b) => PIECE_VAL[a.piece] - PIECE_VAL[b.piece]
                    || (PIECE_VAL[b.promotion] || 0) - (PIECE_VAL[a.promotion] || 0));
                const cheapest = caps[0];
                // a capture that promotes also wins the pawn-to-piece gain, then stakes the new piece
                const promo = cheapest.promotion ? PIECE_VAL[cheapest.promotion] : 0;
                balance.push({side, wins: onSquare + (promo ? promo - PIECE_VAL.p : 0), with: PIECE_VAL[cheapest.piece]});
                c.move({from: cheapest.from, to: cheapest.to, promotion: cheapest.promotion});
                made++;
                sq = cheapest.to;
                onSquare = promo || PIECE_VAL[cheapest.piece];
                side = side === 'them' ? 'us' : 'them';
            }
            while (made--) c.undo();
            // walk back: each side takes only if taking leaves it better off
            let value = 0;
            for (let i = balance.length - 1; i >= 0; i--) value = Math.max(0, balance[i].wins - value);
            return value;
        };
        // after a double push the pawn can be taken en passant or on `to`: separate exchanges, the
        // opponent picks the better one
        const value = Math.max(swapOff(m => m.to === to), swapOff(m => m.flags.includes('e')));
        return value - gain > 0.5;
    } catch (e) {
        return false; // unparseable position or variant chess.js cannot read: never claim brilliance
    }
}

// The threats a move makes, for Tricky: 'sacrifice' (material offered, as above), 'fork' (the moved
// piece, not the king, stands where nothing cheaper takes it and hits two targets that are the king,
// worth more than it, or an undefended piece other than a pawn) and 'mate' (were the opponent to pass, a mate in 1 would follow). Plus `retreat`:
// a piece stepping back without a capture. Empty when chess.js cannot read the position.
// The safe-square test: on 150 lichess games Qxd8+ (a queen trade) and Bxf3 (taken back by a pawn)
// read as forks without it.
function threatsOf(Chess, variant, fenBefore, uci) {
    const out = {threat: [], retreat: false};
    if (!uci || variant === 'antichess' || variant === 'atomic') return out;
    try {
        const c = new Chess(variant || 'chess', fenBefore);
        const from = uci.slice(0, 2), to = uci.slice(2, 4);
        const mover = c.get(from);
        const mv = mover && c.move({from, to, promotion: uci[4]});
        if (!mv) return out;
        const us = mv.color, them = us === 'w' ? 'b' : 'w';
        const forward = (+to[1] - +from[1]) * (us === 'w' ? 1 : -1);
        out.retreat = mv.piece !== 'p' && !mv.captured && forward < 0;
        if (sacrificesMaterial(Chess, variant, fenBefore, uci)) out.threat.push('sacrifice');
        // mv.to, not the UCI square: a Chess960 castle is written king-takes-rook
        const at = mv.to, piece = c.get(at);
        const mine = PIECE_VAL[piece.type] || 0;
        const guarded = c.attackers(at, us).length > 0;
        // a guarded piece is taken only by something cheaper (never the king); an unguarded one by anything
        const safe = !c.attackers(at, them).some(sq => {
            const t = c.get(sq).type;
            return guarded ? (t !== 'k' && PIECE_VAL[t] < mine) : true;
        });
        let targets = 0;
        // a king "forks" two pawns on every step (value 0), and a loose pawn is no fork target
        if (safe && piece.type !== 'k') for (const row of c.board()) for (const sq of row) {
            if (!sq || sq.color !== them) continue;
            if (!c.attackers(sq.square, us).includes(at)) continue;
            if (sq.type === 'k' || PIECE_VAL[sq.type] > mine || (sq.type !== 'p' && !c.attackers(sq.square, them).length)) targets++;
        }
        if (targets >= 2) out.threat.push('fork');
        // a pass is illegal in check, and a check is already counted as a target
        if (!c.inCheck()) {
            const f = c.fen().split(' ');
            f[1] = us; f[3] = '-';
            const pass = new Chess(variant || 'chess', f.join(' '));
            if (pass.moves({verbose: true}).some(m => { pass.move(m); const mate = pass.isCheckmate(); pass.undo(); return mate; }))
                out.threat.push('mate');
        }
    } catch (e) { /* unreadable: no threats */ }
    return out;
}

// Exactly one legal move, counted ON THE BOARD: at MultiPV 1 every position has one line, and reading
// that graded every move Forced (Immortal Game at Lines 1: 37 of 37). Chess = null (rules chess.js
// does not know) falls back to the line count, meaningful only above MultiPV 1.
function onlyLegalMove(Chess, variant, fen, lines, multipv) {
    if (Chess) try { return new Chess(variant || 'chess', fen).moves().length === 1; } catch (e) {}
    return multipv > 1 && (lines?.length || 0) === 1;
}

// TRICKY, chess.com's definition (support article "How are moves classified?", 2026): a Good move or an
// Inaccuracy that is a sacrifice or a tactical threat (a fork, a mate threat) most players at that
// rating would not play, where the best move is not the same kind of threat; never a retreat or a
// simple recapture. Here: the grade after the rating scale is Good or Inaccuracy, threatsOf() finds a
// kind of threat in the move that the engine's first move lacks, it is no retreat and no recapture,
// and, where the caller ran a human model, that model's first choice was another move.
// OFF: REJECTED against chess.com's own labels (21.12.2026). Their engine 1.130.70 with their Charm
// model graded 28 of 176,216 plies Tricky over 2,460 lichess games (1 per 88 games, mostly rated
// 1500-1999). 27 of the 28 get Good or Inaccuracy here (the other a Miss), so the grade gate holds, but
// threatsOf() finds no threat kind in 12 of them (Qg4, Bb4, Qc3 ...): their human model makes the call.
// Games split in two halves by id hash: the best of five variants on the tuning half (forks only) scored
// 4 hits, 81 false, 10 missed on the held-out half (precision 4.7%, recall 29%); the rule as written 9 hits,
// 650 false (precision 1.4%, about one false Tricky every 2 games). Until a human model ranks the move (humanRank),
// chess.com's classifier with their model is the one source of Tricky.
const TRICKY = false;

// `threats` is a thunk -> {played, best} (threatsOf for the played and the engine's move), or null with
// no engine move: only a Good or Inaccuracy grade pays for the replay. `humanRank` is the played move's place in a human model's
// list (1 = its first choice), absent when none ran.
function trickyGrade(grade, threats, isRecapture, humanRank) {
    if (!TRICKY || !threats || isRecapture || humanRank === 1) return grade;
    const t = threats();
    // no engine move to compare with: no claim
    if (!t || !t.played || !t.best || t.played.retreat) return grade;
    const theirs = new Set(t.best?.threat || []);
    return t.played.threat.some(k => !theirs.has(k)) ? 'tricky' : grade;
}

// Classify one played move. winBefore/winAfter are mover-relative win%; rank is its place in the
// engine's list (1 = the engine's move) or null; secondWin is the second choice's win%.
function classify({winBefore, winAfter, rank, onlyMove, isBook, secondWin, sacrifice, isRecapture, rating, prevLost, threats, humanRank}) {
    if (isBook) return 'book';
    if (onlyMove) return 'forced';                       // no credit and no blame for a forced move
    const scale = lossScale(rating);
    if (scale !== 1 && winAfter < winBefore) winAfter = winBefore - (winBefore - winAfter) * scale;
    const lost = Math.max(0, winBefore - winAfter);

    // BRILLIANT: material given up, still (near) best, not already won, and not losing
    if (sacrifice && lost < GOOD && winAfter >= 50 && winBefore < 90) return 'brilliant';

    // GREAT: the only move that holds, against the engine's second choice. Never a recapture and never
    // in a decided position: Great came out 243 times against chess.com's 126, 98 of the extra on
    // recaptures (42 games, depth 10, 24.11.2026). Also requiring second < 50% cut recall 53% -> 29%.
    if (rank === 1 && !isRecapture && winBefore > 10 && winBefore < 90
        && secondWin != null && (winAfter - secondWin) >= 10 && lost < GOOD) return 'great';

    // MISS (old rule, no prevLost): a won position let go while still holdable (40%+). Under 20% chess.com
    // called 0 of 5 of ours a Miss and 4 a Blunder (42 games, 24.11.2026).
    if (MISS_ON_OPPONENT_ERROR && prevLost != null) {
        if (prevLost >= 7 && lost >= 7 && winAfter >= 30) return 'miss';
    } else if (winBefore >= 75 && winAfter < 55 && winAfter >= 40 && lost >= INACCURACY) return 'miss';

    if (lost >= BLUNDER) return 'blunder';
    if (lost >= MISTAKE) return 'mistake';
    if (lost >= INACCURACY) return trickyGrade('inaccuracy', threats, isRecapture, humanRank);
    if (rank === 1 || lost < BEST) return 'best';
    if (lost < GOOD) return 'excellent';
    return trickyGrade('good', threats, isRecapture, humanRank);
}

// best to worst, the report's order
// Tricky sits between the neutral classes and Inaccuracy: it is a Good move or an Inaccuracy by loss
const CLASS_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'tricky',
                     'inaccuracy', 'mistake', 'miss', 'blunder'];

// chess.com's palette and full words, so a class looks the same everywhere
const CLASS_LABEL = Object.fromEntries(CLASS_ORDER.map(k => [k, k]));
// chess.com's glyph vocabulary: the check is GOOD there, the star is Best
const CLASS_GLYPH = {brilliant: '!!', great: '!', best: '\u2605', excellent: '\u2726', good: '\u2713',
                     book: '\u25a4', forced: '=', inaccuracy: '?!', mistake: '?', miss: '\u2717',
                     blunder: '??', tricky: '!?'};
const CLASS_COLOR = {brilliant: '#26c2a3', great: '#5c8bb0', best: '#96bc4b', excellent: '#96bc4b',
                     good: '#96af8b', book: '#a88865', forced: '#8b8987', inaccuracy: '#f7c631',
                     mistake: '#e58f2a', miss: '#ff7769', blunder: '#fa412d', tricky: '#7a66f4'};
// worst first: what went wrong, then what went unusually right
const CLASS_NOTABLE = ['blunder', 'miss', 'mistake', 'inaccuracy', 'brilliant', 'great', 'tricky'];

root.MephistoClassify = {CLASS_LABEL, CLASS_GLYPH, CLASS_COLOR, CLASS_NOTABLE,
                         TRICKY, winPercent, moveAccuracy, classify, lossScale, sacrificesMaterial, threatsOf, onlyLegalMove, CLASS_ORDER, isMateScore, MATE_CP, clamp};

})(typeof self !== 'undefined' ? self : globalThis);
