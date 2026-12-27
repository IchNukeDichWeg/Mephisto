// "Why" under the best move: what it wins, forks, saves or threatens, read off the board and the tablebase, not off the
// engine. popup.js calls this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.moveReason = function (popup) {

const {chess_memoized, is_uci, i18n, set_text} = popup;

// --- Why this move: names only motifs the position itself establishes (fork, promotion, a capture that
// wins material, mate); pins and skewers need judgement, and a confidently wrong reason is worse than none.
const REASON_PIECE_CP = {p: 100, n: 320, b: 330, r: 500, q: 900, k: 0};
const REASON_FORK_MIN = 320; // only a knight or better counts as a forked target

// The most valuable piece the side to move could take for free (a defended piece is a trade), or null.
// Cached per position: with Explain Moves on it was 344 ms of a 45 s game, a quarter of the page-thread work.
function biggest_hanging(fen, victimColor) {
    // boxed: the cache cannot hold a bare null
    return chess_memoized(`hang|${popup.config.variant}|${fen}|${victimColor}`, () => ({v: biggest_hanging_now(fen, victimColor)})).v;
}

function biggest_hanging_now(fen, victimColor) {
    try {
        const c = new Chess(popup.config.variant, fen);
        if (c.turn() === victimColor) c.setTurn(victimColor === 'w' ? 'b' : 'w');
        let best = null;
        for (const m of c.moves({verbose: true})) {
            if (!m.captured) continue;
            const cp = REASON_PIECE_CP[m.captured] || 0;
            if (cp < REASON_FORK_MIN) continue;
            const probe = new Chess(popup.config.variant, c.fen());
            const rec = probe.move({from: m.from, to: m.to, promotion: m.promotion});
            if (!rec) continue;
            const defended = probe.moves({verbose: true}).some(r => r.to === m.to);
            if (defended && cp <= (REASON_PIECE_CP[m.piece] || 0)) continue;  // an even trade is not a threat
            const name = ({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})[m.captured];
            if (!best || cp > best.cp) best = {cp, name};
        }
        return best;
    } catch (e) {
        return null;
    }
}

// The tablebase's own reason, read straight off the probe's move list (categories are from the side
// to move AFTER each move, so 'loss' loses for THEM). Silent unless the probe scored this exact move.
function tablebase_reason(fen, uci) {
    if (!popup.tablebase_data || popup.tablebase_data.fen !== fen) return '';
    const moves = popup.tablebase_data.moves || [];
    const me = moves.find(m => m.uci === uci);
    if (!me) return '';
    const root = popup.tablebase_data.category;
    // under a real 'win' a child 'blessed-loss' throws the win away (50-move rule); under 'cursed-win' it is the win
    const wins = (m) => m.category === 'loss' || (root === 'cursed-win' && m.category === 'blessed-loss');
    const holds = (m) => m.category === 'draw';
    // a child's dtm/dtz is negative while THEY lose, so the largest is the fastest finish
    const fastest = (pool) => {
        const useDtm = pool.every(m => typeof m.dtm === 'number');
        const val = (m) => useDtm ? m.dtm : m.dtz;
        const top = Math.max(...pool.map(val));
        return {best: val(me) === top, useDtm};
    };
    if (root === 'win' || root === 'cursed-win') {
        if (!wins(me)) return '';
        const pool = moves.filter(wins);
        if (pool.length === 1) return 'only move that wins';
        const {best, useDtm} = fastest(pool);
        if (!best) return 'keeps the win';
        return useDtm ? 'fastest mate' : 'converts fastest';
    }
    if (root === 'draw') {
        if (!holds(me)) return '';
        return moves.filter(holds).length === 1 ? 'only move that draws' : 'holds the draw';
    }
    if (root === 'loss' || root === 'blessed-loss') {
        // everything loses: the reason is that this one loses SLOWEST
        const {best} = fastest(moves.filter(m => m.category === 'win' || m.category === 'cursed-win'));
        return best ? 'holds out longest' : '';
    }
    return '';
}

function move_reason(fen, uci) {
    if (!popup.config.move_reason) return '';
    if (!is_uci(uci)) return '';
    try {
        const before = new Chess(popup.config.variant, fen);
        const from = uci.slice(0, 2), to = uci.slice(2, 4);
        const mover = before.get(from);
        if (!mover) return '';
        // Chess960 engines write castling as king-takes-own-rook (e1h1): our own piece on `to` is no capture
        // (it read "wins a rook" and skipped the saves/threatens checks)
        const target = before.get(to);
        const captured = target && target.color !== mover.color ? target : null;
        const rec = before.move({from, to, promotion: uci[4]});
        if (!rec) return '';

        const reasons = [];
        if (before.isCheckmate()) return 'checkmate';
        // a solved position answers "why this move" better than any tactic
        const tb_why = tablebase_reason(fen, uci);
        if (tb_why) reasons.push(tb_why);
        if (uci[4]) reasons.push(`promotes to ${({q: 'a queen', r: 'a rook', b: 'a bishop', n: 'a knight'})[uci[4]]}`);

        // a capture is only named when it WINS something
        if (captured) {
            const gain = REASON_PIECE_CP[captured.type] || 0;
            const defended = before.moves({verbose: true}).some(m => m.to === to);
            if (!defended) reasons.push(`wins a ${({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})[captured.type]}`);
            else if (gain - (REASON_PIECE_CP[mover.type] || 0) >= 100) reasons.push('wins material');
        }

        // fork: what OUR piece on `to` could take, with the turn flipped back. By square: a capture that promotes
        // is listed once per piece it can become, and one rook in front of a pawn read "a fork"
        const after = new Chess(popup.config.variant, before.fen());
        after.setTurn(mover.color);
        const taken = new Set();
        try {
            for (const m of after.moves({square: to, verbose: true})) {
                if (m.captured && (REASON_PIECE_CP[m.captured] || 0) >= REASON_FORK_MIN) taken.add(m.to);
            }
        } catch (e) { /* flipping the turn made an illegal position */ }
        const targets = taken.size;
        const givesCheck = before.isCheck();
        // "check, forking" read like a cut-off sentence
        if (targets >= 2) reasons.push('a fork');
        else if (givesCheck && targets >= 1) reasons.push('a fork with check');
        else if (givesCheck) reasons.push('check');

        // WHAT IT STOPS: the opponent's best capture from the position we came FROM, gone after this move.
        // Never off a CHECKING move: the capture is illegal this ply, so an unrelated rook check read "saves the queen".
        if (!captured && !givesCheck) {
            const threat = biggest_hanging(fen, mover.color);
            if (threat) {
                const still = biggest_hanging(before.fen(), mover.color);
                if (!still || still.cp < threat.cp) reasons.push(`saves the ${threat.name}`);
            }
        }

        // WHAT IT THREATENS: what WE can take next that we could not before
        if (!captured && targets < 2 && !givesCheck) {
            const now = biggest_hanging(before.fen(), mover.color === 'w' ? 'b' : 'w');
            const was = biggest_hanging(fen, mover.color === 'w' ? 'b' : 'w');
            if (now && (!was || now.cp > was.cp)) reasons.push(`threatens the ${now.name}`);
        }

        return reasons.join(', ');
    } catch (e) {
        return '';
    }
}

let move_reason_key = null, move_reason_memo = '';

// move_reason answers in English (the suite pins the phrases); translated here, where it is shown
const WHY_KEY = (() => {
    const k = {'checkmate': 'checkmate', 'only move that wins': 'only_wins', 'keeps the win': 'keeps_win',
        'fastest mate': 'fastest_mate', 'converts fastest': 'converts_fastest', 'only move that draws': 'only_draws',
        'holds the draw': 'holds_draw', 'holds out longest': 'holds_out', 'wins material': 'wins_material',
        'a fork': 'fork', 'a fork with check': 'fork_check', 'check': 'check'};
    for (const [l, n] of Object.entries({p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen'})) {
        if (l !== 'p') k[`promotes to a ${n}`] = `promotes_${l}`;
        k[`wins a ${n}`] = `wins_${l}`; k[`saves the ${n}`] = `saves_${l}`; k[`threatens the ${n}`] = `threatens_${l}`;
    }
    return k;
})();
function why_text(text) {
    return text.split(', ').map(p => WHY_KEY[p] ? i18n(`panel.why.${WHY_KEY[p]}`, p) : p).join(', ');
}

function render_move_reason(uci) {
    const el = popup.PANEL_ROOT.getElementById('move-reason');
    if (!el) return;
    // memoized: this runs on every info frame, and move_reason builds a probe board per capture
    const key = `${popup.last_eval.fen}|${uci || ''}|${popup.config.move_reason}`
        // the probe usually lands after the first render, so it is part of the key
        + `|${popup.tablebase_data?.fen === popup.last_eval.fen ? `${popup.tablebase_data.moves?.[0]?.uci}:${popup.tablebase_data.dtm ?? ''}` : ''}`;
    if (key !== move_reason_key) {
        move_reason_key = key;
        move_reason_memo = move_reason(popup.last_eval.fen, uci);
    }
    const text = move_reason_memo;
    set_text(el, text ? i18n('panel.why', 'Why: {text}', {text: why_text(text)}) : '');
    el.hidden = !text;
}

return {render_move_reason};
};
