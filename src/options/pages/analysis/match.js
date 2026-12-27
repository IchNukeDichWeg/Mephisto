// The rules of a game played on the Analysis page, by two engines or against one: who may play what, how a game
// ends, the score and the PGN. What a match shows on the page is in analysis.js.
import {tr} from "./lines.js";

const Core = self.MephistoReviewCore;

// Standard chess, Chess960 and Trap Door only: chess.js knows no other variant's own ending.
const MATCH_VARIANTS = ['chess', 'fischerandom', 'trapdoor'];
// a game still going after 200 moves is adjudicated a draw
const MATCH_MAX_PLIES = 400;
const MATCH_HASH = 32;       // MB per side: two engines, and a depth/ms budget that never fills more
// the per-move budget's cap, however the form is set
const MATCH_MAX_MS = 60000;

// The moves of a line that starts at `fen`, with their PGN move numbers: ['1.', 'e4', 'e5', '2.', ...]
const moveText = (fen, sans) => sans.flatMap((san, i) => {
    const {num, white} = Core.plyMove(fen, i);
    return white ? [`${num}.`, san] : i ? [san] : [`${num}...`, san];
});

function matchRefusal(a, b, variant, engines) {
    const kind = (id) => engines.find(e => e.id === id)?.kind;
    if (!kind(a) || !kind(b)) return tr('an.match_pick', 'Pick an engine for both sides.');
    if (!MATCH_VARIANTS.includes(variant)) {
        return tr('an.match_variant', 'A match needs to know when a game is over, and this page can only tell that for standard chess, Chess960 and Trap Door.');
    }
    const only = (id) => engines.find(e => e.id === id)?.only;
    if ([a, b].some(id => variant === 'trapdoor' ? only(id) !== variant : only(id)))
        return tr('an.match_trapdoor', 'A Trap Door match needs the Trap Door engine on both sides, and that engine plays nothing else.');
    if (variant === 'fischerandom' && (kind(a) === 'native' || kind(b) === 'native'))
        return tr('an.match_960_native', 'The native hosts are set up for standard chess only; use WASM engines for Chess960.');
    return null;
}

// How the game stands after `plies` moves, or null. Checkmate first: a mate on the hundredth quiet
// ply is not a fifty-move draw.
function matchOutcome(c, plies) {
    // Trap Door: a king that fell decides first, before the mate it may have given
    const fell = c.fallen?.();
    if (fell) return {result: fell === 'both' ? '1/2-1/2' : fell === 'w' ? '0-1' : '1-0', reason: fell === 'both' ? 'both kings fell' : c.kingTaken() ? 'the king was captured' : 'the king fell'};
    if (c.isCheckmate()) return {result: c.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate'};
    if (c.isStalemate()) return {result: '1/2-1/2', reason: 'stalemate'};
    if (c.isInsufficientMaterial()) return {result: '1/2-1/2', reason: 'insufficient material'};
    if (c.isThreefoldRepetition()) return {result: '1/2-1/2', reason: 'threefold repetition'};
    if (+(c.fen().split(' ')[4] || 0) >= 100) return {result: '1/2-1/2', reason: '50-move rule'};
    if (plies >= MATCH_MAX_PLIES) return {result: '1/2-1/2', reason: `move cap (${MATCH_MAX_PLIES / 2} moves)`};
    return null;
}

// An engine's UCI move played through the legal list. Chess960 engines castle as KING TAKES OWN ROOK
// (e1h1), translated by which side the rook stands on.
function matchMove(c, uci) {
    const from = uci.slice(0, 2), to = uci.slice(2, 4), promo = uci[4] || '';
    const legal = c.moves({verbose: true});
    let m = legal.find(x => x.from === from && x.to === to && (x.promotion || '') === promo);
    if (!m) {
        const p = c.get(from), r = c.get(to);
        if (p?.type === 'k' && r?.type === 'r' && r.color === p.color) {
            const flag = to[0] > from[0] ? 'k' : 'q';
            m = legal.find(x => x.from === from && x.flags.includes(flag));
        }
    }
    return m ? c.move(m.san) : null;
}

// From engine A's side: a point for a win, half for a draw; an unfinished game counts for nobody.
function matchScore(games) {
    const s = {a: 0, b: 0, w: 0, d: 0, l: 0};
    for (const g of games) {
        if (g.result === '1/2-1/2') { s.a += 0.5; s.b += 0.5; s.d++; continue; }
        if (g.result !== '1-0' && g.result !== '0-1') continue;
        const aWon = (g.result === '1-0') === (g.white === 'A');
        if (aWon) { s.a++; s.w++; } else { s.b++; s.l++; }
    }
    return s;
}

// One game as PGN; the reason rides as a closing comment (Termination would say "normal" for all).
function matchPgn(g, names, event, variant, standardFen) {
    const tags = [['Event', event], ['Site', 'Mephisto Analysis'], ['Round', String(g.round)],
                  ['White', names[g.white]], ['Black', names[g.white === 'A' ? 'B' : 'A']], ['Result', g.result]];
    // ALWAYS tagged: an untagged game loads under whatever variant the page shows by then, so a
    // standard game Loaded after a switch to atomic or antichess failed as an illegal move
    tags.push(['Variant', {fischerandom: 'Chess960', trapdoor: 'Trap Door'}[variant] || 'Standard']);
    if (g.startFen !== standardFen) tags.push(['SetUp', '1'], ['FEN', g.startFen]);
    const body = moveText(g.startFen, g.sans);
    if (g.reason) body.push(`{${g.reason}}`);
    body.push(g.result);
    return tags.map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n') + '\n\n' + body.join(' ');
}

// How a game ended, in the page's language. The PGN keeps the English reason, as it keeps its tags.
const MATCH_REASONS = {
    'checkmate': ['an.mr_checkmate', 'checkmate'], 'stalemate': ['an.mr_stalemate', 'stalemate'],
    'insufficient material': ['an.mr_material', 'insufficient material'],
    'threefold repetition': ['an.mr_threefold', 'threefold repetition'], '50-move rule': ['an.mr_fifty', '50-move rule'],
    'stopped': ['an.mr_stopped', 'stopped'],
    'the king fell': ['an.mr_king_fell', 'the king fell'], 'both kings fell': ['an.mr_kings_fell', 'both kings fell'],
    'the king was captured': ['an.mr_king_captured', 'the king was captured'],
};
function matchReasonText(g) {
    if (g.noMove) return tr('an.mr_no_move', '{engine} gave no legal move ({uci})', g.noMove);
    if (g.reason === `move cap (${MATCH_MAX_PLIES / 2} moves)`) return tr('an.mr_cap', 'move cap ({n} moves)', {n: MATCH_MAX_PLIES / 2});
    const k = MATCH_REASONS[g.reason];
    return k ? tr(k[0], k[1]) : g.reason;
}

export {moveText, MATCH_VARIANTS, MATCH_HASH, MATCH_MAX_MS, matchRefusal, matchOutcome, matchMove, matchScore, matchPgn, matchReasonText};
