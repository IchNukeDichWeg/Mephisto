// TRAP DOOR CHESS (chess.com): standard chess until Black has played move 12. Then the outer ring of the
// board drops out with every piece on it, and the game goes on on the 36 squares b2-g7. A king that falls loses.
// chess.js cannot play this (it promotes on the eighth rank and needs both kings), so `new Chess('trapdoor', fen)`
// hands over to this class, which answers with chess.js's names and shapes. Loaded right after chess.js, as a plain
// script, by the panel and the options page. Rules as chess.com's own Trap Door board applies them:
//  - The drop hangs on the move NUMBER of the position, so a FEN needs no extra field.
//  - Black's 12th move must be legal on the full board, also against a check from a piece about to fall.
//  - The fallen king is decided first, then mate and stalemate on the small board: a mate whose guard fell is a check.
//  - After the drop pawns promote on rank 7 (White) and rank 2 (Black). A pawn already standing there promotes where
//    it stands, and the new piece then moves, in the same turn: c7=Q, Qc5. No other piece may make that move, so a
//    piece that has none cannot be chosen (tried on the board, 23.12.2026). Optional, on any later turn too. Here it
//    is one move, the pawn going to c5 as a queen: c7c5q, `c7=Q,Qc5`. The new piece may take the king, which wins.
//  - The double step and en passant still work after the drop. Castling does not: kings and rooks start on the ring.
//  - Repetition does not look at the move number.
self.TrapDoorChess = (() => {
const DROP_MOVE = 12;
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Squares are 0 (a1) to 63 (h8).
const name = (s) => 'abcdefgh'[s & 7] + ((s >> 3) + 1);
const index = (sq) => (/^[a-h][1-8]$/.test(sq || '') ? sq.charCodeAt(0) - 97 + 8 * (+sq[1] - 1) : -1);
const onRim = (s) => (s & 7) === 0 || (s & 7) === 7 || s < 8 || s > 55;
const other = (c) => (c === 'w' ? 'b' : 'w');
const DIAGONAL = [[1, 1], [-1, 1], [1, -1], [-1, -1]], STRAIGHT = [[0, 1], [1, 0], [0, -1], [-1, 0]];
const STEPS = {
    n: [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]],
    b: DIAGONAL, r: STRAIGHT, q: [...DIAGONAL, ...STRAIGHT], k: [...DIAGONAL, ...STRAIGHT],
};
const step = (s, [df, dr]) => {
    const f = (s & 7) + df, r = (s >> 3) + dr;
    return f < 0 || f > 7 || r < 0 || r > 7 ? -1 : f + 8 * r;
};
// a king or rook that leaves home, or a rook taken there, ends that castling right
const RIGHTS = {4: 'KQ', 7: 'K', 0: 'Q', 60: 'kq', 63: 'k', 56: 'q'};
const plain = (san) => san.replace(/[+#=!?]/g, '').replace(/0/g, 'O');

class TrapDoorChess {
    constructor(fen) {
        this._startFen = fen || START;
        this.load(this._startFen);
    }
    startFen() { return this._startFen; }
    variant() { return 'trapdoor'; }

    load(fen) {
        const [placement, turn, castling = '-', ep = '-', half, full] = String(fen).trim().split(/\s+/);
        const ranks = (placement || '').split('/');
        const bad = (why) => { throw new Error(`Invalid FEN: ${why}`); };
        if (ranks.length !== 8 || !/^[wb]$/.test(turn || '')) bad('8 ranks and a side to move are needed');
        this._board = new Array(64).fill(null);
        ranks.forEach((rank, i) => {
            let f = 0;
            for (const ch of rank) {
                if (/[1-8]/.test(ch)) { f += +ch; continue; }
                if (!/[pnbrqk]/i.test(ch) || f > 7) bad(`rank ${8 - i}`);
                this._board[8 * (7 - i) + f++] = {type: ch.toLowerCase(), color: ch === ch.toLowerCase() ? 'b' : 'w'};
            }
            if (f !== 8) bad(`rank ${8 - i}`);
        });
        this._turn = turn;
        this._half = Math.max(0, parseInt(half, 10) || 0);
        this._full = Math.max(1, parseInt(full, 10) || 1);
        this._ep = index(ep);
        const kings = (c) => this._board.filter(p => p && p.type === 'k' && p.color === c).length;
        if (this.dropped) {
            if (this._board.some((p, s) => p && onRim(s))) bad('the outer ring is gone after move 12, but pieces stand on it');
            this._castling = '';
            if (kings('w') > 1 || kings('b') > 1) bad('one king per side');   // none: it fell
        } else {
            // only the rights the pieces still allow: king and rook at home
            this._castling = castling;
            this._keepRights();
            if (kings('w') !== 1 || kings('b') !== 1) bad('one king per side');
        }
        this._made = [];   // the moves played here, each with the position before it
        this._half_turn = null;   // {from, promotion} between `c7=Q` and the queen's move, see move()
        this._seen = [this._repetitionKey()];
    }

    // Editing a position, as the panel does to correct one square or to ask what the other side threatens.
    clear() {
        Object.assign(this, {_board: new Array(64).fill(null), _castling: '', _ep: -1, _made: [], _half_turn: null});
        this._seen = [this._repetitionKey()];
    }
    put({type, color}, sq) {
        const s = index(sq), k = this._king(color);
        if (s < 0 || !/^[pnbrqk]$/.test(type) || (this.dropped && onRim(s)) || (type === 'k' && k >= 0 && k !== s)) return false;
        this._board[s] = {type, color};
        this._keepRights();
        return true;
    }
    remove(sq) {
        const p = this.get(sq);
        if (p) this._board[index(sq)] = null;
        this._keepRights();
        return p;
    }
    // a castling right needs its king and rook at home
    _keepRights() {
        this._castling = [['K', 'e1', 'h1', 'w'], ['Q', 'e1', 'a1', 'w'], ['k', 'e8', 'h8', 'b'], ['q', 'e8', 'a8', 'b']].filter(([r, k, rook, c]) => {
            const is = (sq, type) => { const p = this.get(sq); return p?.type === type && p.color === c; };
            return this._castling.includes(r) && is(k, 'k') && is(rook, 'r');
        }).map(x => x[0]).join('');
    }
    setTurn(turn) { this._turn = turn; this._ep = -1; }

    get dropped() { return this._full > DROP_MOVE; }
    // plies until the ring falls, 0 once it has
    get countdown() { return this.dropped ? 0 : (DROP_MOVE - this._full) * 2 + (this._turn === 'w' ? 2 : 1); }

    turn() { return this._turn; }
    get(sq) { const p = this._board[index(sq)]; return p ? {...p} : undefined; }
    // rank 8 first, as chess.js gives it
    board() {
        return [7, 6, 5, 4, 3, 2, 1, 0].map(r => [0, 1, 2, 3, 4, 5, 6, 7].map(f => {
            const p = this._board[8 * r + f];
            return p ? {square: name(8 * r + f), ...p} : null;
        }));
    }
    fen() {
        const rows = this.board().map(row => row.map(p => (p ? (p.color === 'w' ? p.type.toUpperCase() : p.type) : '1')).join('')
            .replace(/1+/g, m => m.length));
        return `${rows.join('/')} ${this._turn} ${this._castling || '-'} ${this._ep < 0 ? '-' : name(this._ep)} ${this._half} ${this._full}`;
    }

    _king(color) { return this._board.findIndex(p => p && p.type === 'k' && p.color === color); }
    // No look at the ring: after the drop nothing stands there, and a line between two inner squares never leaves them.
    _attacked(s, by) {
        const is = (t, types) => { const p = this._board[t]; return !!p && p.color === by && types.includes(p.type); };
        for (const d of STEPS.n) { const t = step(s, d); if (t >= 0 && is(t, 'n')) return true; }
        for (const df of [-1, 1]) { const t = step(s, [df, by === 'w' ? -1 : 1]); if (t >= 0 && is(t, 'p')) return true; }
        for (const [dirs, types] of [[DIAGONAL, 'bq'], [STRAIGHT, 'rq']]) {
            for (const d of dirs) {
                let t = step(s, d);
                if (t >= 0 && is(t, 'k')) return true;
                while (t >= 0 && !this._board[t]) t = step(t, d);
                if (t >= 0 && is(t, types)) return true;
            }
        }
        return false;
    }
    isAttacked(sq, by) { return this._attacked(index(sq), by); }
    // The squares of `by`'s pieces that attack `sq`. A pawn that can promote where it stands takes along the new
    // piece's lines, so it counts there; isAttacked and the checks leave it out, as chess.com calls that no check.
    attackers(sq, by) {
        const s = index(sq), out = [];
        this._board.forEach((p, from) => { if (p?.color === by && from !== s && this._reaches(from, s, p)) out.push(name(from)); });
        return out;
    }
    _reaches(from, to, {type, color}) {
        if (type === 'p') {
            if (this.dropped && from >> 3 === (color === 'w' ? 6 : 1)) return ['q', 'n'].some(t => this._reaches(from, to, {type: t, color}));
            return [-1, 1].some(df => step(from, [df, color === 'w' ? 1 : -1]) === to);
        }
        return STEPS[type].some(d => {
            for (let t = step(from, d); t >= 0; t = step(t, d)) {
                if (t === to) return true;
                if (this._board[t] || type === 'n' || type === 'k') return false;
            }
            return false;
        });
    }
    // Is this UCI move a pawn's promotion where it stands plus the new piece's move? The squares alone say it: any
    // other promotion starts a rank earlier or ends on rank 1 or 8.
    static inPlace(uci) { return /^[b-g][27][b-g][2-7][qrbn]$/.test(uci || ''); }

    _isKingAttacked(color) { const k = this._king(color); return k >= 0 && this._attacked(k, other(color)); }
    inCheck() { return !this.fallen() && this._isKingAttacked(this._turn); }
    isCheck() { return this.inCheck(); }

    _pseudo() {
        const us = this._turn, out = [], free = (s) => s >= 0 && !(this.dropped && onRim(s));
        const add = (from, to, flags, more) => out.push({from, to, flags, ...more});
        const up = us === 'w' ? 1 : -1, home = us === 'w' ? 1 : 6;
        const last = us === 'w' ? (this.dropped ? 6 : 7) : (this.dropped ? 1 : 0);
        this._board.forEach((p, s) => {
            if (!p || p.color !== us) return;
            if (p.type === 'p') {
                if (this.dropped && s >> 3 === last) {   // promotes where it stands, and goes on as the new piece
                    for (const promotion of 'qrbn') {
                        this._reach(s, promotion, us, (to, taken) => add(s, to, taken ? 'cp' : 'p', {promotion, inPlace: true}));
                    }
                    return;
                }
                const pawn = (to, flags) => {
                    if (to >> 3 !== last) return add(s, to, flags);
                    for (const promotion of 'qrbn') add(s, to, `${flags === 'n' ? '' : flags}p`, {promotion});
                };
                const one = step(s, [0, up]);
                if (free(one) && !this._board[one]) {
                    pawn(one, 'n');
                    const two = step(one, [0, up]);
                    if (s >> 3 === home && free(two) && !this._board[two]) pawn(two, 'b');
                }
                for (const df of [-1, 1]) {
                    const t = step(s, [df, up]);
                    if (!free(t)) continue;
                    if (this._board[t]?.color === other(us)) pawn(t, 'c');
                    else if (t === this._ep && !this._board[t]) pawn(t, 'e');
                }
                return;
            }
            this._reach(s, p.type, us, (to, taken) => add(s, to, taken ? 'c' : 'n'));
        });
        const e = us === 'w' ? 4 : 60, [K, Q] = us === 'w' ? 'KQ' : 'kq', safe = (s) => !this._attacked(s, other(us));
        if (this._castling.includes(K) && !this._board[e + 1] && !this._board[e + 2] && safe(e) && safe(e + 1)) add(e, e + 2, 'k');
        if (this._castling.includes(Q) && !this._board[e - 1] && !this._board[e - 2] && !this._board[e - 3] && safe(e) && safe(e - 1)) add(e, e - 2, 'q');
        return out;
    }

    // calls `found(to, taken)` for every square a piece of this type and colour on `s` can go to
    _reach(s, type, us, found) {
        for (const d of STEPS[type]) {
            for (let t = step(s, d); t >= 0 && !(this.dropped && onRim(t)); t = step(t, d)) {
                const q = this._board[t];
                if (q?.color !== us) found(t, !!q);
                if (q || type === 'n' || type === 'k') break;
            }
        }
    }

    // The position after `m`, or null when it leaves the own king in check. The check is judged BEFORE the ring falls.
    _after(m) {
        const c = Object.create(TrapDoorChess.prototype), us = this._turn, piece = this._board[m.from];
        c._board = this._board.slice();
        c._board[m.from] = null;
        c._board[m.to] = m.promotion ? {type: m.promotion, color: us} : piece;
        if (m.flags.includes('e')) c._board[m.to + (us === 'w' ? -8 : 8)] = null;
        if (m.flags === 'k') { c._board[m.to - 1] = c._board[m.to + 1]; c._board[m.to + 1] = null; }
        if (m.flags === 'q') { c._board[m.to + 1] = c._board[m.to - 2]; c._board[m.to - 2] = null; }
        if (c._isKingAttacked(us)) return null;
        const gone = (RIGHTS[m.from] || '') + (RIGHTS[m.to] || '');
        c._castling = [...this._castling].filter(r => !gone.includes(r)).join('');
        c._ep = m.flags === 'b' ? (m.from + m.to) / 2 : -1;
        // a promotion on the spot sets the clock to 0, and the new piece's move then counts
        c._half = m.inPlace && !m.flags.includes('c') ? 1 : piece.type === 'p' || /[ce]/.test(m.flags) ? 0 : this._half + 1;
        c._turn = other(us);
        c._full = this._full + (us === 'b' ? 1 : 0);
        if (c.dropped && !this.dropped) {
            c._board = c._board.map((p, s) => (onRim(s) ? null : p));
            c._castling = '';
            if (c._ep >= 0 && onRim(c._ep)) c._ep = -1;   // its pawn has just fallen
        }
        return c;
    }
    _legal() {
        if (this.fallen()) return [];
        return this._pseudo().map(m => ({...m, after: this._after(m)})).filter(m => m.after);
    }

    // Who lost a king, to the drop or to a pawn that promoted on the spot: 'w', 'b' or 'both', '' while both stand.
    fallen() {
        const w = this._king('w') < 0, b = this._king('b') < 0;
        return w && b ? 'both' : w ? 'w' : b ? 'b' : '';
    }
    // ...and was it taken? The drop comes with White's move 13, so a king missing any later was.
    kingTaken() { return !!this.fallen() && !(this._turn === 'w' && this._full === DROP_MOVE + 1); }

    _san(m, legal) {
        const piece = this._board[m.from], capture = /[ce]/.test(m.flags);
        let san;
        if (m.inPlace) {   // chess.com lists the two parts as two entries; no space, as a move is one word
            san = `${name(m.from)}=${m.promotion.toUpperCase()},${m.promotion.toUpperCase()}${capture ? 'x' : ''}${name(m.to)}`;
        } else if (m.flags === 'k' || m.flags === 'q') san = m.flags === 'k' ? 'O-O' : 'O-O-O';
        else if (piece.type === 'p') {
            san = (capture ? `${name(m.from)[0]}x` : '') + name(m.to) + (m.promotion ? `=${m.promotion.toUpperCase()}` : '');
        } else {
            const twins = legal.filter(x => x.to === m.to && x.from !== m.from && this._board[x.from].type === piece.type);
            const from = name(m.from);
            const mark = !twins.length ? '' : twins.every(x => name(x.from)[0] !== from[0]) ? from[0]
                : twins.every(x => name(x.from)[1] !== from[1]) ? from[1] : from;
            san = piece.type.toUpperCase() + mark + (capture ? 'x' : '') + name(m.to);
        }
        if (this._board[m.to]?.type === 'k') return san + '#';   // the king is taken, as chess.com marks it
        return san + (m.after.inCheck() ? (m.after._legal().length ? '+' : '#') : '');
    }
    _public(m, legal) {
        const from = name(m.from), to = name(m.to);
        const taken = m.flags.includes('e') ? 'p' : this._board[m.to]?.type;
        return {color: this._turn, from, to, piece: this._board[m.from].type, flags: m.flags, san: this._san(m, legal),
                lan: from + to + (m.promotion || ''), ...(taken ? {captured: taken} : {}), ...(m.promotion ? {promotion: m.promotion} : {})};
    }
    moves({square, verbose} = {}) {
        const legal = this._legal();
        const out = legal.filter(m => !square || name(m.from) === square).map(m => this._public(m, legal));
        return verbose ? out : out.map(m => m.san);
    }

    // SAN, 'e2e4', or {from, to, promotion}. Throws on an illegal move, as chess.js does.
    // chess.com's move list has a promotion on the spot as two entries. The first (`c7=Q`) changes nothing here yet
    // and answers {half: true}: the turn is played by the second (`Qc5`), which only the new piece can make.
    move(mv) {
        const half = typeof mv === 'string' && /^([b-g][27])=([QRBN])(?:[+#]?[,\s]+(\S+)|[+#]?)$/.exec(mv);
        if (half && !this._half_turn) {
            const from = index(half[1]), promotion = half[2].toLowerCase();
            if (this._legal().some(m => m.inPlace && m.from === from && m.promotion === promotion)) {
                this._half_turn = {from, promotion};
                if (!half[3]) return {half: true, color: this._turn, from: half[1], to: half[1], piece: 'p', promotion, san: mv, lan: ''};
                try { return this.move(half[3]); } finally { this._half_turn = null; }
            }
        }
        const legal = this._legal().filter(m => !this._half_turn
            || (m.inPlace && m.from === this._half_turn.from && m.promotion === this._half_turn.promotion));
        let hit;
        if (this._half_turn && typeof mv === 'string') {
            const second = /^([QRBN])([a-h]?)([1-8]?)x?([a-h][1-8])[+#!?]*$/.exec(mv), from = name(this._half_turn.from);
            if (second?.[1].toLowerCase() === this._half_turn.promotion && from.includes(second[2]) && from.includes(second[3])) {
                mv = {from, to: second[4], promotion: this._half_turn.promotion};
            }
        }
        const uci = typeof mv === 'string' && /^([a-h][1-8])([a-h][1-8])([qrbn]?)$/.exec(mv);
        if (uci) mv = {from: uci[1], to: uci[2], promotion: uci[3]};
        if (typeof mv === 'string') {
            hit = legal.find(m => plain(this._san(m, legal)) === plain(mv));
            // as chess.js: a move written with more origin than it needs (Ngf3, Ng1f3, e2-e4) is that move
            const long = !hit && /^([KQRBN]?)([a-h]?)([1-8]?)[-x]?([a-h][1-8])=?([QRBN]?)[+#!?]*$/.exec(mv);
            if (long) {
                const fits = legal.filter(m => {
                    const from = name(m.from);
                    return this._board[m.from].type === (long[1] || 'p').toLowerCase() && name(m.to) === long[4]
                        && (long[1] || long[2] || from[0] === long[4][0])   // a pawn capture names its file
                        && (!long[2] || from[0] === long[2]) && (!long[3] || from[1] === long[3])
                        && (m.promotion || '') === long[5].toLowerCase();
                });
                if (fits.length === 1) hit = fits[0];
            }
        } else {
            hit = legal.find(m => name(m.from) === mv.from && name(m.to) === mv.to
                && (m.promotion || '') === (m.promotion ? String(mv.promotion || '').toLowerCase() : ''));
        }
        if (!hit) throw new Error(`Invalid move: ${typeof mv === 'string' ? mv : JSON.stringify(mv)}`);
        const made = this._public(hit, legal), {_board, _castling, _ep, _half, _full, _turn} = this;
        this._made.push({made, before: {_board, _castling, _ep, _half, _full, _turn}});
        Object.assign(this, hit.after);
        this._half_turn = null;
        this._seen.push(this._repetitionKey());
        return made;
    }
    moveUci(uci) { return this.move(uci); }
    // between the two entries of one turn? The position is still the one before it
    get halfTurn() { return !!this._half_turn; }
    undo() {
        this._half_turn = null;
        const last = this._made.pop();
        if (!last) return null;
        this._seen.pop();
        Object.assign(this, last.before);
        return last.made;
    }
    history({verbose = false} = {}) { return this._made.map(({made}) => (verbose ? made : made.san)); }

    // The en passant square counts only where the capture can be played.
    _repetitionKey() {
        const [placement, turn, castling] = this.fen().split(' ');
        const ep = this._ep >= 0 && this._legal().some(m => m.flags.includes('e')) ? name(this._ep) : '-';
        return `${placement} ${turn} ${castling} ${ep}`;
    }
    isCheckmate() { return this.inCheck() && !this._legal().length; }
    isStalemate() { return !this.fallen() && !this.inCheck() && !this._legal().length; }
    isThreefoldRepetition() { return this._seen.filter(k => k === this._seen[this._seen.length - 1]).length >= 3; }
    // After the drop only: until then the material still changes.
    isInsufficientMaterial() {
        const men = this._board.filter(p => p && p.type !== 'k');
        return this.dropped && (!men.length || (men.length === 1 && 'nb'.includes(men[0].type)));
    }
    isDraw() {
        const fell = this.fallen();
        return fell ? fell === 'both' : this._half >= 100 || this.isStalemate() || this.isInsufficientMaterial() || this.isThreefoldRepetition();
    }
    isGameOver() { return !!this.fallen() || this.isCheckmate() || this.isDraw(); }
}

return TrapDoorChess;
})();
