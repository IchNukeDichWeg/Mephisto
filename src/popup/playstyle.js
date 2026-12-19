// Playstyle: which of the near-best lines is played when a style (attacking, quiet, greedy ...) is set,
// scored from the line's first move and kept within a margin of the best. Split out of popup.js, which
// calls this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.playstyle = function (popup) {

const {CLOUD_ENGINES, FOURPC_ENGINES, line_cp_ours} = popup;

// PLAYSTYLE: a character, not a strength. Picks between the lines the search already produced, only
// inside a small tolerance, so the character never costs a real move.
const PLAYSTYLE_MARGIN = 35;   // cp; a hair under the noise between near-equal lines at panel depths
// Maia and Elite Leela give every line the position's eval, so a cp tolerance admits every move and
// overrides the net's human ranking. There the tolerance is a share of the top move's probability
// (two thirds: a judgment, not a measurement).
const PLAYSTYLE_PROB_RATIO = 0.66;
// Disrespect's "already winning": +6 before the move, still +2 after it.
const PLAYSTYLE_WINNING_CP = 600, PLAYSTYLE_WINNING_AFTER_CP = 200;
const PLAYSTYLE_STYLES = ['balanced', 'attacking', 'quiet', 'greedy', 'space',
                          'sacrifice', 'safe', 'drawish', 'disrespect', 'ultra', 'fighter'];
const PLAYSTYLE_PIECE_VAL = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 0};

// Every style is one number read off the move; the picker takes the highest inside the tolerance.
// null when chess.js will not replay the move.
//   attacking  forcing: check > capture > quiet
//   quiet      the same, negated
//   greedy     the material it takes
//   space      how far it goes toward the opponent, pawns counted double
//   sacrifice  the material it offers (its value if attackable, less what it took); the engine
//              already called the line equal, so it is sound
//   safe       the same, negated
//   drawish    the line closest to 0.00
//   disrespect a second queen, a sacrifice while winning, a rim move in the opening, the king
//              strolling toward theirs once safe; rude, not bad
//   ultra      Attacking doubled, plus landing next to the enemy king and material offered
function style_score(fen, uci, style, cp, bestCp) {
    try {
        const c = new Chess(popup.config.variant || 'chess', fen);
        const white = c.turn() === 'w';
        const mv = c.move({from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
        if (!mv) return null;                       // not legal here: no opinion
        const forcing = (c.isCheck() ? 2 : 0) + (mv.captured ? 1 : 0) + (mv.promotion ? 1 : 0);
        const them = white ? 'b' : 'w';
        // the piece's value if the opponent can take it, less what it captured; a defended piece is
        // still offered (the opponent decides)
        const offered = () => c.isAttacked(mv.to, them)
            ? (PLAYSTYLE_PIECE_VAL[mv.piece] || 0) - (PLAYSTYLE_PIECE_VAL[mv.captured] || 0) : 0;
        // king-moves from where the move lands to their king; null with no king of theirs on the board
        const their_king_dist = () => {
            const king = c.board().flat().findLast(sq => sq && sq.type === 'k' && sq.color === them)?.square;
            return king ? Math.max(Math.abs(king.charCodeAt(0) - mv.to.charCodeAt(0)),
                                   Math.abs(Number(king[1]) - Number(mv.to[1]))) : null;
        };
        if (style === 'sacrifice') return offered();
        if (style === 'safe') return -offered();
        if (style === 'drawish') return Number.isFinite(cp) ? -Math.abs(cp) : 0;
        if (style === 'attacking') return forcing;
        if (style === 'quiet') return -forcing;
        if (style === 'greedy') return (PLAYSTYLE_PIECE_VAL[mv.captured] || 0)
            + (mv.promotion ? PLAYSTYLE_PIECE_VAL[mv.promotion] || 0 : 0);
        if (style === 'disrespect') {
            const us = white ? 'w' : 'b';
            let score = 0;
            // a second queen when one is already there
            if (mv.promotion === 'q'
                && c.board().flat().filter(sq => sq && sq.type === 'q' && sq.color === us).length > 1) score += 5;
            const winning = Number.isFinite(bestCp) && bestCp >= PLAYSTYLE_WINNING_CP
                && Number.isFinite(cp) && cp >= PLAYSTYLE_WINNING_AFTER_CP;
            if (winning) score += Math.max(0, offered());
            const fullmove = Number(fen.split(' ')[5]) || 99;
            const file = mv.to[0], rim = (file === 'a' || file === 'h');
            if (fullmove <= 10 && ((mv.piece === 'n' && rim) || (mv.piece === 'p' && rim) || mv.piece === 'k')) {
                score += 2;
            }
            if (winning && mv.piece === 'k') {
                const dist = their_king_dist();
                if (dist != null) score += Math.max(0, 4 - dist);
            }
            return score;
        }
        if (style === 'ultra') {
            const dist = their_king_dist() ?? 8;
            return (c.isCheck() ? 4 : 0) + (mv.captured ? 2 : 0) + (mv.promotion ? 1 : 0)
                + Math.max(0, 3 - dist)          // landing in the king's neighbourhood
                + Math.max(0, offered());        // ...and paying for the privilege
        }
        if (style === 'space') {
            const rank = (sq) => Number(sq[1]);
            const forward = white ? rank(mv.to) - rank(mv.from) : rank(mv.from) - rank(mv.to);
            return forward * (mv.piece === 'p' ? 2 : 1);
        }
        return 0;
    } catch (e) { return null; }                    // a variant chess.js cannot replay: no opinion
}

// Where a style can choose: more than one scored line (not cloud/remote), not four-player, and moves
// chess.js replays. Elsewhere the row is hidden and every picker stands down, so they cannot disagree.
function playstyle_applies() {
    if (CLOUD_ENGINES.includes(popup.config.engine) || popup.config.engine === 'remote') return false;
    if (FOURPC_ENGINES.includes(popup.config.engine)) return false;
    return popup.config.variant === 'chess' || popup.config.variant === 'fischerandom';
}

function update_playstyle_row() {
    const row = popup.PANEL_ROOT.getElementById('qs_playstyle_row');
    if (row) row.style.display = playstyle_applies() ? '' : 'none';
}

// The style's pick among the search's own lines, or `best` when the style has nothing to say.
function playstyle_pick(best) {
    const style = popup.config.playstyle;
    // Fighter's whole effect is contempt_pick's
    if (!style || style === 'balanced' || style === 'fighter') return best;
    if (!playstyle_applies()) return best;
    const fen = popup.last_eval.fen;
    const lines = (popup.last_eval.lines || []).filter(l => l && l.move);
    if (lines.length < 2) return best;
    const bestLine = lines.find(l => l.move === best) || lines[0];
    const bestCp = line_cp_ours(bestLine);
    if (!Number.isFinite(bestCp) || Math.abs(bestCp) >= 90000) return best;  // never toy with a mate
    let pick = best, pickScore = style_score(fen, best, style, bestCp, bestCp);
    if (pickScore === null) return best;
    const bestProb = bestLine.maiaprob;
    const human = Number.isFinite(bestProb);   // a policy net: rank by probability, not by score
    for (const l of lines) {
        if (l.move === best) continue;
        if (human) {
            if (!Number.isFinite(l.maiaprob) || l.maiaprob < bestProb * PLAYSTYLE_PROB_RATIO) continue;
        } else {
            const cp = line_cp_ours(l);
            if (!Number.isFinite(cp) || bestCp - cp > PLAYSTYLE_MARGIN) continue;  // outside the tolerance
            if (Math.abs(cp) >= 90000) continue;
        }
        const s = style_score(fen, l.move, style, line_cp_ours(l), bestCp);
        if (s === null) continue;
        if (s > pickScore) { pick = l.move; pickScore = s; }
    }
    return pick;
}

return {PLAYSTYLE_STYLES, playstyle_applies, update_playstyle_row, playstyle_pick};
};
