// Game Review: the small helpers its files share - settings, texts, and the names of players, moves and classes.
// The review they read (`report`) is a global of review-state.js.
const Core = self.MephistoReviewCore;

const tr = (key, dflt, vars) => (typeof MephistoI18n !== 'undefined' ? MephistoI18n.t(key, dflt, vars)
    : String(dflt).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m)));

// Own keys, not the panel's: a review's depth and thread count would be absurd for live play.

function cfg(key) {
    const raw = MephistoConfig.get(key);
    if (raw == null || raw === '') return CFG_DEFAULTS[key];
    try {
        return JSON.parse(raw) ?? CFG_DEFAULTS[key];
    } catch (e) {
        return CFG_DEFAULTS[key];
    }
}

function setCfg(key, value) { MephistoConfig.set(key, JSON.stringify(value)); }

// A finished report keeps its own rules, whatever the dropdown says now.
function reportVariant() { return report?.opts?.variant || 'chess'; }

// chess.js throws on an illegal move: null instead
function tryMove(chess, move) {
    try { return chess.move(move); } catch (e) { return null; }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// assemble's ceiling on a move's cp loss. A missed mate (a ~99,500 gap) and a real 10-pawn drop both land
// on it, so lossNum prints it as "≥1000", never as an exact 1000.
const LOSS_CAP = 1000;
const lossNum = (m) => (m.cpLoss >= LOSS_CAP ? `\u2265${LOSS_CAP}` : String(Math.round(m.cpLoss)));

// The twelve light fills (--rv-c) review.css declares, as literals for the board arrows and the export graph (no stylesheet).
const CLASS_COLOUR = {
    brilliant: '#1aada6', great: '#5c8bb0', miss: '#d06c6c', best: '#2f7d41', excellent: '#4c9a5e', good: '#7d8a91', book: '#8a6d3b', forced: '#5b6b8a',
    inaccuracy: '#b8860b', mistake: '#cc7722', blunder: '#b03030', ungraded: '#9aa0a6', tricky: '#6a55e8',
};

// English, and the share card's own labels: its canvas layout is sized for them. The page shows classLabel.
const CLASS_LABEL = {
    brilliant: 'Brilliant', great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good',
    book: 'Book', forced: 'Forced', inaccuracy: 'Inaccuracy', mistake: 'Mistake', miss: 'Miss',
    blunder: 'Blunder', tricky: 'Tricky',
};
// The class nobody knows yet explains itself on hover; read at render time, after the locale loaded.
const CLASS_TIP = {tricky: () => tr('rv.tip.class_tricky', 'Tricky: a Good move or an Inaccuracy that sets the opponent a hard problem, a sacrifice or a threat (a fork, a mate threat) most players at that rating would not play.')};
const classLabel = (k) => tr(`rv.class.${k}`, CLASS_LABEL[k]);
// A move with no eval on one side: neutral grey, no badge, never counted.
const UNGRADED = 'ungraded';
const shownClass = (m) => m.klass || UNGRADED;
const shownLabel = (k) => (k === UNGRADED ? tr('rv.class.ungraded', 'Not graded') : classLabel(k));
// "Opening" / "Middlegame" / "Endgame": the cards, the strength cards and the graph's dividers
const phaseLabel = (k) => tr(`rv.phase.${k}`, k.charAt(0).toUpperCase() + k.slice(1));

// "GM Carlsen (2839)", the title from the PGN's own tag; "-" and the PGN unknown "?" are no title.
function playerName(color) {
    const t = report.game.tags;
    const title = color === 'w' ? t.WhiteTitle : t.BlackTitle;
    const name = (color === 'w' ? t.White : t.Black) || (color === 'w' ? 'White' : 'Black');
    return (title && title !== '-' && title !== '?' ? `${title} ` : '') + name;
}

// A rating only when it is one: lichess writes "?" for an anonymous player or the AI.
function playerElo(color) {
    const elo = String((color === 'w' ? report.game.tags.WhiteElo : report.game.tags.BlackElo) ?? '').trim();
    return /^\d+$/.test(elo) ? elo : '';
}

function playerLine(color) {
    const elo = playerElo(color);
    return playerName(color) + (elo ? ` (${elo})` : '');
}

// Numbered from the game's start FEN (Core.plyMove), not ply 0 = 1. White: Black-first or move-30
// starts would land in the wrong column.
function moveLabel(m) {
    const {num, white} = Core.plyMove(report.positions[0]?.fen, m.ply);
    return `${num}${white ? '.' : '...'} ${m.san}`;
}

// UCI -> SAN under the rendered report's rules; an illegal pv tail stops rather than throws. A drop
// is its own SAN; a 960 king-takes-own-rook is O-O or O-O-O by the rook's side.
function pvToSan(fen, pv, variant = reportVariant()) {
    const out = [];
    try {
        const chess = new Chess(variant, fen);
        for (const uci of (pv || []).slice(0, 12)) {
            let mv = tryMove(chess, uci.includes('@') ? uci : {from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]});
            if (!mv && variant === 'fischerandom' && uci.length >= 4) {
                const target = chess.get?.(uci.slice(2, 4));
                if (target && target.type === 'r' && target.color === chess.turn())
                    mv = tryMove(chess, uci.charCodeAt(2) > uci.charCodeAt(0) ? 'O-O' : 'O-O-O');
            }
            if (!mv) break;
            out.push(mv.san);
        }
    } catch (e) { /* stop at the last legal move */ }
    return out;
}

function uciToSan(fen, uci, variant) {
    return pvToSan(fen, [uci], variant)[0] || uci;
}

export {tr, cfg, setCfg, reportVariant, tryMove, esc, LOSS_CAP, lossNum, CLASS_COLOUR, CLASS_LABEL, CLASS_TIP, classLabel, UNGRADED, shownClass,
        shownLabel, phaseLabel, playerName, playerElo, playerLine, moveLabel, pvToSan, uciToSan};
