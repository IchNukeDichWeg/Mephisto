// Second Opinion: the move a human of the Human Reply rating plays here, on the shared Maia client, and
// a warning when the engine's move is one that player almost never plays. Split out of popup.js, which
// calls this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.secondOpinion = function (popup) {

const {is_uci} = self.MephistoParts.chess;
const {threat_human_elo, human_probs, update_best_move, draw_moves, notate, i18n} = popup;

// SECOND OPINION: what a human of the chosen rating plays here; where it parts from the engine is where a
// human loses the game. One pass on the Human Reply net and cache, so with Human Reply on it is free.
const SECOND_OPINION_LOW = 0.10;   // the engine's move played under 10% of the time at this rating
function request_second_opinion(fen, best) {
    if (!popup.config.second_opinion) return;
    if (popup.config.variant && popup.config.variant !== 'chess') return;   // the nets know one game
    if (!is_uci(best)) return;
    // latched on last_eval: a rebuild re-pushes the same fen and drops the answer, which must ask again
    const at = popup.last_eval;
    if (at.secondOpinionAt === fen) return;
    at.secondOpinionAt = fen;
    const elo = threat_human_elo();   // an answer asked at the old rating must not land under the new one
    const wanted = () => popup.last_eval.fen === fen && threat_human_elo() === elo;
    human_probs(fen, elo, wanted).then((probs) => {
        if (!probs?.size && !at.secondOpinionEmpty) { at.secondOpinionEmpty = true; at.secondOpinionAt = ''; }   // asked once more
        if (!probs?.size || !wanted()) return;
        // the whole answer is kept: the engine's move changes as the search deepens, so
        // second_opinion_disagrees() judges against the move on screen
        const [uci, prob] = [...probs][0];
        popup.last_eval.secondOpinion = {uci, prob, probs};
        update_best_move(null);
        draw_moves();
    }).catch(() => { at.secondOpinionAt = ''; });   // a net that did not load: the client itself waits before the next try
}
// Shares the Human Reply rating: a change asks again.
function second_opinion_rating_changed() {
    popup.last_eval.secondOpinion = null;
    popup.last_eval.secondOpinionAt = '';
    if (popup.last_eval.fen && popup.last_eval.bestmove) request_second_opinion(popup.last_eval.fen, popup.last_eval.bestmove);
}

// "Disagrees": the net rates the engine's current move (lines[0], as the H arrow) as one this player
// would rarely find, not just a different top pick.
function second_opinion_disagrees(o) {
    const best = popup.last_eval.lines?.[0]?.move || popup.last_eval.bestmove;
    if (!o || !best || o.uci === best) return false;
    return (o.probs.get(best) || 0) < SECOND_OPINION_LOW;
}

// No article before {elo}: the dial runs 600-2600, and 800 and 1800 read 'An', not 'A'.
function second_opinion_label() {
    const o = popup.config.second_opinion ? popup.last_eval.secondOpinion : null;
    if (!o) return '';
    const vars = {elo: threat_human_elo(), move: notate(popup.last_eval.fen, o.uci), pct: (o.prob * 100).toFixed(0)};
    return second_opinion_disagrees(o)
        ? i18n('panel.msg.second_opinion_off', '{elo}-rated players play {move} ({pct}%) - and almost never the engine\'s', vars)
        : i18n('panel.msg.second_opinion', '{elo}-rated players play {move} ({pct}%)', vars);
}

return {request_second_opinion, second_opinion_rating_changed, second_opinion_label};
};
