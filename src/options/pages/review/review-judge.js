// JUDGING ONE MOVE you play against a mistake from a review: Retry on the open report, and Practise on a kept one.
// The grade is Core.gradeAttempt's, off the stored lines where the move is one of them, else off one search of the
// position after it at the review's own budget, so "Best" means the same as in the move list. No page in here.
(function (root) {
'use strict';

const Core = root.MephistoReviewCore, {makeEngine} = root.MephistoEngines;

// `q`, the question: {fen, color, lines: the engine's there, uci: the game's move, after: the score after that move if
// known, rating, prevLost, prevCapture: the square the opponent just captured on, engineId, opts}.
// `mv` and `chess`: the move played, and the board after it.
function grader(q, mv, uci) {
    const sign = q.color === 'w' ? 1 : -1, {lines, rating} = q;
    return (afterCp) => {
        const idx = lines.findIndex(l => l.pv?.[0] === uci);
        const cp = idx >= 0 ? lines[idx].cp : afterCp;
        const winBefore = Core.winPercent(lines[0].cp * sign), winAfter = cp == null ? null : Core.winPercent(cp * sign);
        // the brilliant test replays an exchange: asked only when it can change the answer
        const lostScaled = winAfter == null ? null : Math.max(0, winBefore - winAfter) * Core.lossScale(rating);
        const sacrifice = winAfter != null && winBefore - lostScaled >= 50 && winBefore < 90 && lostScaled < 2
            ? Core.sacrificesMaterial(Chess, 'chess', q.fen, uci) : false;
        return Core.gradeAttempt({lines, color: q.color, uci, afterCp, sacrifice, rating, prevLost: q.prevLost,
            isRecapture: !!(mv.captured && q.prevCapture === mv.to)});
    };
}

// where the score is already known: one of the stored lines (null: the grader reads it there), the game's own
// move, a finished game. undefined = it takes a search
function knownScore(q, uci, chess) {
    if (q.lines.some(l => l.pv?.[0] === uci)) return null;
    if (uci === q.uci && q.after !== undefined) return q.after;
    if (chess.isCheckmate()) return q.color === 'w' ? Core.MATE_CP : -Core.MATE_CP;
    return chess.isGameOver() ? 0 : undefined;
}

// One per board that asks. Its engine starts on the first move that needs a search and is kept until stop(),
// or until a question of a game reviewed with another engine or budget.
function createJudge(client = 'review-retry') {
    let engine = null, started = null;   // `started`: a second move waits for the same start
    let builtFor = '', searching = false;
    let seq = 0;   // a stale search's answer (Try again, Back, a new run) is dropped by this

    // Drops the answer under way; the engine stays for the next question.
    function cancel() {
        seq++;
        if (searching) engine.stopSearch();
        searching = false;
    }

    function stop() {
        seq++;
        try { engine?.dispose(); } catch (e) { /* already gone */ }
        engine = null;
        searching = false;
    }

    // The score after the move, by one search; undefined = overtaken by cancel(), stop() or a later move.
    async function search(q, chess) {
        cancel();
        const mine = seq, fen = chess.fen(), turn = chess.turn();   // now: the caller may play on with this board
        try {
            const o = q.opts || {};
            // a kept report can come from a version that had "no time limit" (1e9): no budget to reuse, one search gets depth 16
            const bounded = o.limitKind === 'depth' || (o.limitValue && o.limitValue < 1e9);
            const opts = {variant: 'chess', multipv: 1,
                limitKind: bounded ? o.limitKind : 'depth', limitValue: bounded ? o.limitValue : 16,
                threads: Math.max(1, +o.threads || 1), hash: Math.max(16, +o.hash || 64)};
            const key = JSON.stringify([q.engineId, opts]);
            if (engine && key !== builtFor) { engine.dispose(); engine = null; }
            if (!engine) {
                engine = makeEngine(q.engineId, opts, client);
                builtFor = key;
                started = engine.start();
            }
            await started;
            if (mine !== seq) return undefined;
            searching = true;
            const cp = (await engine.analyse(fen, turn))?.lines?.[0]?.cp ?? null;
            if (mine !== seq) return undefined;
            searching = false;
            return cp;
        } catch (e) {
            if (mine !== seq) return undefined;
            stop();
            return null;
        }
    }

    // {grade} at once, or {later}: a promise of the grade (null: the engine gave no score, undefined: overtaken)
    function judge(q, mv, chess) {
        const uci = mv.lan || (mv.from + mv.to + (mv.promotion || '')), grade = grader(q, mv, uci), known = knownScore(q, uci, chess);
        if (known !== undefined) return {grade: grade(known)};
        return {later: search(q, chess).then(cp => (cp == null ? cp : grade(cp)))};
    }

    return {judge, cancel, stop};
}

root.MephistoReviewJudge = {createJudge};
})(self);
