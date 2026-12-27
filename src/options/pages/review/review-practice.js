// PRACTISE MY MISTAKES, and the history below it: the kept games' (review-store.js) mistakes, one after the other, on a board of their own.
// review.js hands in the drawing helpers of its report, so a move reads the same here as in Retry.
(function (root) {
'use strict';

const Store = root.MephistoReviewStore;
// solved = a Good move or better; what Retry shows is the same grade
const SOLVED = ['brilliant', 'great', 'best', 'excellent', 'good', 'forced'];

// `page`: {$, esc, tr, makeBoard(host, turned, handlers), watchBoardSize(wrap, redraw), drawArrows(pos, played, view), attemptBits(q, attempt, label), lineHtml(fen, line)}
function createPractice(page) {
    const {$, esc, tr} = page, judge = root.MephistoReviewJudge.createJudge('review-practice');
    let queue = null, at = 0, board = null;
    let attempt = null;    // null | {uci, san, fenAfter, grade, pending} | {given: true}: the answer was shown
    let counted = false;   // only the first try at a mistake decides whether it was solved
    let solved = 0, tried = 0;

    const now = () => queue?.[at] || null;
    const say = (text, bad = false) => { const el = $('rv_keep_status'); if (el) { el.textContent = text; el.classList.toggle('rv-bad', bad); } };
    const failed = (e) => say(tr('rv.keep_failed', 'The kept games could not be read or saved: {e}', {e: String(e?.message || e)}), true);

    // the line beside the button: what is kept, and how much of it is due
    async function refresh(note = '') {
        let games;
        try { games = await Store.games(); } catch (e) { return failed(e); }
        if (!$('rv_keep_status')) return;
        const all = Store.practiceQueue(games, Date.now(), true).length, due = Store.practiceQueue(games).length;
        say(note + (games.length ? tr('rv.keep_count', 'Games kept: {games}. Mistakes: {all}, to practise now: {due}.', {games: games.length, all, due})
                                 : tr('rv.keep_none', 'No game kept yet.')));
        for (const [id, on] of [['rv_practise', all], ['rv_keep_clear', games.length]]) { $(id).disabled = !on; $(id).classList.toggle('hidden', !on); }
        $('rv_history').innerHTML = historyHtml(games);
    }

    function historyHtml(games) {
        if (!games.length) return '';
        const h = Store.history(games), num = (x, digits) => `<td class="n">${x == null ? '-' : x.toFixed(digits)}</td>`;
        const heads = [tr('rv.hist_games', 'Games'), tr('rv.hist_score', 'Score %'), tr('rv.hist_accuracy', 'Accuracy %'), tr('rv.hist_mistakes', 'Mistakes per game')];
        const side = {w: tr('rv.hist_white', 'as White'), b: tr('rv.hist_black', 'as Black')};
        const table = (title, rows) => (rows.length ? `<table class="rv-table rv-profile"><thead><tr><th>${esc(title)}</th>${heads.map(t => `<th class="n">${esc(t)}</th>`).join('')}</tr></thead><tbody>`
            + rows.map(r => `<tr><td>${esc(r.key)}${r.side ? `<div class="rv-sub">${esc(side[r.side])}</div>` : ''}</td>${num(r.games, 0)}${num(r.score, 0)}${num(r.accuracy, 1)}${num(r.mistakes, 1)}</tr>`).join('') + '</tbody></table>' : '');
        const notes = [tr('rv.hist_min', 'A month or an opening shows up here from {n} games on.', {n: Store.HISTORY_MIN})];
        if (h.used < h.of) notes.push(tr('rv.hist_same', 'Accuracy and mistakes come from {n} of {of} games, the ones reviewed with the same engine and search limit; another depth does not compare.', {n: h.used, of: h.of}));
        return `<h3 class="rv-hist-h">${esc(tr('rv.hist_h', 'My history'))}</h3>${table(tr('rv.hist_month', 'Month'), h.months)}${table(tr('rv.hist_opening', 'Opening'), h.openings)}<div class="rv-sub">${esc(notes.join(' '))}</div>`;
    }

    // With nothing due the button still practises: the resting ones, longest wait first.
    async function start() {
        let games;
        try { games = await Store.games(); } catch (e) { return failed(e); }
        const due = Store.practiceQueue(games);
        queue = due.length ? due : Store.practiceQueue(games, Date.now(), true);
        at = solved = tried = 0;
        if (!queue.length || !$('rv_practice')) { queue = null; return; }
        $('rv_practice').classList.remove('hidden');
        show();
        $('rv_practice').scrollIntoView({behavior: 'smooth', block: 'nearest'});
    }

    function stop(hide = true) {
        judge.stop();
        queue = attempt = board = null;
        if (hide) $('rv_practice')?.classList.add('hidden');
    }

    function rules() { return new Chess('chess', now().m.fen); }
    const targets = (from) => { try { return now() && !attempt ? rules().moves({square: from, verbose: true}).map(x => x.to) : []; } catch (e) { return []; } };
    const promotes = (from, to) => {
        const p = targets(from).includes(to) ? rules().get(from) : null;
        return p?.type === 'p' && to[1] === (p.color === 'w' ? '8' : '1') ? p.color : null;
    };

    // the next mistake on the board, playable
    function show() {
        judge.cancel();
        attempt = null; counted = false;
        const host = $('rv_pr_board');
        board = page.makeBoard(host, now().game.side === 'b', {onMove: move, needsPromotion: promotes, legalTargets: targets});
        page.watchBoardSize(host.parentElement, () => { if (!now()) return false; board.resize(); render(); return true; });
        board.position(now().m.fen);
        render();
    }

    function move(from, to, promotion) {
        if (!now() || attempt) return false;
        const {game, m} = now(), chess = rules();
        let mv = null;
        try { mv = chess.move({from, to, promotion: promotion || 'q'}); } catch (e) { /* illegal */ }
        if (!mv) return false;
        const {grade, later} = judge.judge({...m, after: m.after ?? undefined, color: game.side, engineId: game.engineId, opts: game.opts}, mv, chess);
        const mine = attempt = {uci: mv.lan || (mv.from + mv.to + (mv.promotion || '')), san: mv.san, fenAfter: chess.fen(), grade: grade || null, pending: !!later};
        board.position(mine.fenAfter);
        if (grade) count(SOLVED.includes(grade.klass));
        render();
        later?.then(g => {
            if (g === undefined || attempt !== mine) return;
            mine.pending = false;
            mine.grade = g;
            if (g) count(SOLVED.includes(g.klass));
            render();
        });
        return true;
    }

    function count(good) {
        if (counted) return;
        counted = true;
        tried++;
        if (good) solved++;
        const {game, m} = now();
        Store.mark(game.id, m, good).catch(failed);
    }

    function again() { judge.cancel(); attempt = null; board.position(now().m.fen); render(); }
    function give() { judge.cancel(); attempt = {given: true}; count(false); render(); }
    function next() {
        if (++at < queue.length) return show();
        const note = tr('rv.pr_done', 'Done. Solved: {solved} of {n}. ', {solved, n: tried});
        stop();
        refresh(note);
    }

    function render() {
        // an answer that comes after the user left for another options page
        if (!now() || !$('rv_pr_text')) return stop(false);
        const {game, m} = now(), white = game.side === 'w', done = attempt && !attempt.pending;
        const btn = (id, key, dflt) => `<button type="button" class="set-btn rv-retry-btn" id="${id}">${esc(tr(key, dflt))}</button>`;
        const players = `${game.white} - ${game.black}${/^\d{4}\.\d\d\.\d\d$/.test(game.date) ? `, ${game.date.split('.').reverse().join('.')}` : ''}`;
        const prompt = white ? tr('rv.retry_find_w', 'Find a better move than {move} for White. Play it on the board.')
                             : tr('rv.retry_find_b', 'Find a better move than {move} for Black. Play it on the board.');
        const label = `${m.no} ${m.san}`;
        $('rv_pr_text').innerHTML = `<div class="rv-sub">${esc(tr('rv.pr_of', '{i} of {n}', {i: at + 1, n: queue.length}))} · ${esc(players)}</div><div>`
            + (!attempt ? esc(prompt).split('{move}').join(`<b>${esc(label)}</b>`)
               : attempt.given ? esc(tr('rv.pr_answer', 'The engine\'s move is shown.'))
               : page.attemptBits({...m, color: game.side}, attempt, `${m.no} ${attempt.san}`).join(' · '))
            + `</div><div class="rv-btns">`
            + (attempt ? btn('rv_pr_again', 'rv.try_again', 'Try again') : btn('rv_pr_give', 'rv.pr_give', 'Show the answer'))
            + (done ? btn('rv_pr_next', 'rv.pr_next', 'Next') : btn('rv_pr_next', 'rv.pr_skip', 'Skip')) + btn('rv_pr_stop', 'rv.pr_stop', 'Stop') + `</div>`;
        $('rv_pr_again')?.addEventListener('click', again);
        $('rv_pr_give')?.addEventListener('click', give);
        $('rv_pr_next').addEventListener('click', next);
        $('rv_pr_stop').addEventListener('click', () => { stop(); refresh(); });
        // the engine's lines are the answer: only after the move is graded, or when asked for
        $('rv_pr_lines').innerHTML = done ? m.lines.slice(0, 3).map(l => page.lineHtml(m.fen, l)).join('') : '';
        page.drawArrows({lines: done ? [m.lines[0]] : []}, attempt?.uci ? {uci: attempt.uci, klass: attempt.grade?.klass || null} : null,
            {svg: $('rv_pr_arrows'), host: $('rv_pr_board'), count: 1, turned: !white});
    }

    return {refresh, start, stop, failed};
}

root.MephistoReviewPractice = {createPractice};
})(self);
