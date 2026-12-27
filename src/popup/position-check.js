// Position check: the text the page side pushes becomes a FEN (castling rights, en passant and move counters
// worked out where the page gave only pieces), and a board that cannot be real is refused with its reason.
// Split out of popup.js, which calls this factory with its `popup` object and takes the exports.
self.MephistoParts.positionCheck = function (popup) {

const {FEN_PLACEMENT_RE, page_published_placement, i18n, INITIAL_PLACEMENT, apply_page_counters,
    set_detection_status} = popup;

let last_crosscheck_warn = 0;

function cross_check_position(fen) {
    try {
        const ours = (fen || '').split(' ')[0];
        // ours must look like a placement, or the warning would report garbage (is_legal_position catches that)
        if (!ours || !FEN_PLACEMENT_RE.test(ours)) return;
        const theirs = page_published_placement();
        if (!theirs || theirs === ours) return;
        if (Date.now() - last_crosscheck_warn < 5000) return; // one complaint per position, not per poll
        last_crosscheck_warn = Date.now();
        console.warn('Mephisto: the position we reconstructed disagrees with the one the page publishes.\n' +
            `  ours: ${ours}\n  page: ${theirs}\n` +
            '  The page is more likely right -- re-detect, or report this with both strings.');
    } catch (e) { /* a diagnostic must never break the move path */ }
}

// WHY a scraped position was refused: piece counts that break STANDARD chess usually mean an untold variant;
// anything else is usually a half-rendered read that fixes itself.
function illegal_scrape_reason(fen) {
    const placement = String(fen).split(' ')[0];
    const count = (re) => (placement.match(re) || []).length;
    const variantish = (!popup.config.variant || popup.config.variant === 'chess')
        && (count(/P/g) > 8 || count(/p/g) > 8 || count(/K/g) !== 1 || count(/k/g) !== 1);
    // the control names come from their own keys, so the hint matches the labels the user sees
    return variantish
        ? i18n('panel.msg.illegal_variant', 'That position is not legal in standard chess - if this is a variant game, set {variant} in the {tab} tab (or press ↻ beside it).',
            {variant: i18n('panel.variant', 'Variant'), tab: i18n('panel.tab_engine', 'Engine')})
        : i18n('panel.msg.illegal_position', 'The position read off the board was not legal, so it was not analysed. A half-drawn board usually fixes itself on the next move.');
}

// A Trap Door engine refuses more men than promotions can make (and what is_legal_position tests; lib/trapdoor.js
// throws on the kings and the ring). A misread screen gives such boards (24.12.2026).
function trapdoor_possible(placement) {
    for (const men of [placement.replace(/[^A-Z]/g, ''), placement.replace(/[^a-z]/g, '').toUpperCase()]) {
        const over = (man, home) => Math.max(0, men.split(man).length - 1 - home);
        if (over('P', 0) + over('Q', 1) + over('R', 2) + over('B', 2) + over('N', 2) > 8) return false;
    }
    return true;
}

function is_legal_position(fen) {
    let chess;
    try {
        chess = new Chess(popup.config.variant, fen);
    } catch (e) {
        return false;
    }
    const variant = popup.config.variant || 'chess', [placement, , castling] = fen.split(' ');
    const standard = variant === 'chess' || variant === 'fischerandom', trapdoor = variant === 'trapdoor';
    // The other variants have their own rules (36 pawns and no king in Horde, no royal king in Antichess).
    if (standard || trapdoor) {
        const ranks = placement.split('/');
        if (/p/i.test(ranks[0] + ranks[7])) return false;                        // a pawn on a back rank
        if (chess._isKingAttacked(chess.turn() === 'w' ? 'b' : 'w')) return false;   // the king could be taken: the WASM engine reads out of bounds
    }
    if (trapdoor && !trapdoor_possible(placement)) return false;
    if (standard) {
        // the WASM Stockfish rejects more than 32 pieces, and its input stays wedged for the life of the offscreen document
        const count = (re) => (placement.match(re) || []).length;
        if (count(/[PNBRQK]/g) > 16 || count(/[pnbrqk]/g) > 16) return false;
        if (count(/P/g) > 8 || count(/p/g) > 8) return false;
        if (count(/K/g) !== 1 || count(/k/g) !== 1) return false;
    }
    // A castling right with no king or rook behind it is a corrupt FEN: the WASM Stockfish never answers it.
    // Standard chess only (in 960 the rook is not on a corner).
    if (variant === 'chess') {
        const CASTLE_HOME = {K: ['e1', 'h1', 'w'], Q: ['e1', 'a1', 'w'],
                             k: ['e8', 'h8', 'b'], q: ['e8', 'a8', 'b']};
        for (const right of (castling || '-')) {
            if (right === '-') continue;
            const home = CASTLE_HOME[right];
            if (!home) return false; // not a castling character
            const [kingSq, rookSq, color] = home;
            const king = chess.get(kingSq), rook = chess.get(rookSq);
            if (!king || king.type !== 'k' || king.color !== color) return false;
            if (!rook || rook.type !== 'r' || rook.color !== color) return false;
        }
    }
    return true;
}

// THE PAGE'S OWN WORD, where it gave one (a lichess start FEN: From Position, the analysis board).
// apply_castling_rights only guesses from the board; the page states the rights, so this only NARROWS.
// Standard chess only (chess960 rights are file letters).
function apply_page_rights(fen, pageRights) {
    if (pageRights == null || (popup.config.variant && popup.config.variant !== 'chess')) return fen;
    try {
        const fields = fen.split(' ');
        const kept = [...(fields[2] === '-' ? '' : fields[2])].filter(c => pageRights.includes(c)).join('') || '-';
        if (kept === fields[2]) return fen;
        fields[2] = kept;
        const patched = fields.join(' ');
        new Chess(popup.config.variant, patched);
        return patched;
    } catch (e) {
        return fen;
    }
}

// Castling rights for a position rebuilt from PIECES ALONE (chess.com puzzles): clear()+put() leaves "-",
// so the engine evaluated a position without them. Inferred from king and rook on their home squares,
// a guess that is wrong only for pieces that moved and came back. Standard chess only.
function apply_castling_rights(fen) {
    if (popup.config.variant && popup.config.variant !== 'chess') return fen;
    try {
        const c = new Chess(popup.config.variant, fen);
        const home = (sq, type, color) => {
            const p = c.get(sq);
            return !!p && p.type === type && p.color === color;
        };
        let rights = '';
        if (home('e1', 'k', 'w')) {
            if (home('h1', 'r', 'w')) rights += 'K';
            if (home('a1', 'r', 'w')) rights += 'Q';
        }
        if (home('e8', 'k', 'b')) {
            if (home('h8', 'r', 'b')) rights += 'k';
            if (home('a8', 'r', 'b')) rights += 'q';
        }
        // an empty inference CLEARS the field: the piece-only rebuild arms KQkq 960-style, and chess.js
        // then offered O-O from kings on d4/d6 that no rook backs
        rights = rights || '-';
        const fields = fen.split(' ');
        if (fields[2] === rights) return fen;
        fields[2] = rights;
        const patched = fields.join(' ');
        new Chess(popup.config.variant, patched); // reject a patch this chess.js won't parse
        return patched;
    } catch (e) {
        return fen;
    }
}

// The en-passant square for a position rebuilt from PIECES ALONE (chess.com puzzles serialise "-"), from
// the page's last-move highlight. Declared only when the capture is really available, or the hash changes.
function apply_ep_square(fen, lastMove) {
    if (!/^[a-h][1-8][a-h][1-8]$/.test(lastMove ?? '')) return fen;
    try {
        const [from, to] = [lastMove.slice(0, 2), lastMove.slice(2, 4)];
        if (from[0] !== to[0]) return fen;                       // not a straight push
        const moved = new Chess(popup.config.variant, fen).get(to);
        if (!moved || moved.type !== 'p') return fen;             // not a pawn that landed there
        const stm = fen.split(' ')[1];
        if (moved.color === stm) return fen;                      // the mover must be the OTHER side
        const [fromRank, toRank] = [Number(from[1]), Number(to[1])];
        const double = (moved.color === 'w' && fromRank === 2 && toRank === 4)
                    || (moved.color === 'b' && fromRank === 7 && toRank === 5);
        if (!double) return fen;
        // an enemy pawn must stand beside the pushed pawn
        const file = to.charCodeAt(0);
        const board = new Chess(popup.config.variant, fen);
        const adjacent = [file - 1, file + 1]
            .filter(f => f >= 'a'.charCodeAt(0) && f <= 'h'.charCodeAt(0))
            .map(f => board.get(String.fromCharCode(f) + to[1]));
        if (!adjacent.some(p => p && p.type === 'p' && p.color === stm)) return fen;

        const fields = fen.split(' ');
        fields[3] = to[0] + ((moved.color === 'w') ? '3' : '6');
        const patched = fields.join(' ');
        new Chess(popup.config.variant, patched); // reject a patch this chess.js won't parse
        return patched;
    } catch (e) {
        return fen;
    }
}

function parse_position_from_response(txt) {
    const siteNames = {li: 'Lichess.org', cc: 'Chess.com', bt: 'BlitzTactics.com', tt: 'TakeTakeTake'};

    function parse_position_from_moves(txt, startFen = null) {
        const directKey = (startFen) ? `${startFen}_${txt}` : txt;
        const directHit = popup.fen_cache.get(directKey);
        if (directHit) return directHit;

        let record;
        const lastMoveRegex = /([\w-+=#]+[*]+)$/;
        const indirectHit = popup.fen_cache.get(directKey.replace(lastMoveRegex, ''));
        if (indirectHit) { // append newest move
            const chess = new Chess(popup.config.variant, indirectHit.fen);
            const moveReceipt = chess.move(txt.match(lastMoveRegex)[0].split('*****')[0]);
            record = {fen: chess.fen(), startFen: indirectHit.startFen, moves: indirectHit.moves + ' ' + moveReceipt.lan}
        } else { // perform all moves
            const chess = new Chess(popup.config.variant, startFen);
            const sans = txt.split('*****').slice(0, -1);
            let moves = '';
            for (const san of sans) {
                const made = chess.move(san);
                if (!made.half) moves += made.lan + ' ';   // Trap Door: `c7=Q` waits for the queen's move
            }
            record = {fen: chess.fen(), startFen: chess.startFen(), moves: moves.trim()};
        }

        popup.fen_cache.set(directKey, record);
        return record;
    }

    // isStartPos: a game's move-0 position (chess960 / "From Position"), not a puzzle
    function parse_position_from_pieces(txt, isStartPos = false) {
        const directHit = popup.fen_cache.get(txt);
        if (directHit) return directHit;

        const chess = new Chess(popup.config.variant);
        chess.clear(); // clear the board so we can place our pieces
        // clear()+put() can never hold castling rights, so the replay died on its first O-O ("Invalid
        // move") for every "From Position" game. Arm the bits first so the placements register the
        // king/rook squares (chess960 too). Only for a start position: a puzzle's king has usually moved.
        if (isStartPos) {
            chess.setCastlingRights('w', {k: true, q: true});
            chess.setCastlingRights('b', {k: true, q: true});
        }
        const [playerTurn, ...tokens] = txt.split('*****').slice(0, -1);
        // `lm-<from><to>` is the page's last-move highlight, sent for the en-passant square
        let lastMove = null, pageRights = null, pageCounters = null;
        for (const token of tokens) {
            if (token.startsWith('lm-')) { lastMove = token.slice(3); continue; }
            if (token.startsWith('cr-')) { pageRights = token.slice(3); continue; }   // see fenToPuzString
            if (token.startsWith('mc-')) { pageCounters = token.slice(3).split('-'); continue; }   // ditto
            const attributes = token.split('-');
            chess.put({type: attributes[1], color: attributes[0]}, attributes[2]);
        }
        if (isStartPos) {
            // keep only the rights the board backs: an unbacked right is an illegal FEN, which crashes the wasm engine
            for (const color of ['w', 'b']) {
                const backed = chess._rooksInitial[color].reduce((flags, r) => flags | r.flag, 0);
                chess._castling[color] &= backed;
            }
        }
        chess.setTurn(playerTurn);

        // a mid-animation scrape or wrong turn guess can yield a position where the side to move
        // could capture the king - searching such a position crashes the stockfish wasm (OOB)
        if (chess._isKingAttacked(chess.turn() === 'w' ? 'b' : 'w')) {
            throw Error('illegal position scraped (opponent king en prise)');
        }

        // the STANDARD initial array only occurs at move 0, so its rights are KQkq by fact. lichess has no
        // move list before the first move, and this path serialised "w - -" (no castling, no explorer match).
        if (!isStartPos && chess.fen().split(' ')[0] === INITIAL_PLACEMENT) {
            return parse_position_from_pieces(txt, true); // isStartPos=true -> cannot recurse again
        }

        // both patches restore what the piece scrape cannot carry; castling reads placement only
        const record =  {fen: apply_page_counters(apply_ep_square(apply_page_rights(apply_castling_rights(chess.fen()), pageRights), lastMove), pageCounters)};
        popup.fen_cache.set(txt, record);
        return record;
    }

    const metaTag = txt.substring(3, 8);
    const prefix = metaTag.substring(0, 2);
    popup.detected_prefix = prefix;
    set_detection_status(prefix === 'cb'
        ? i18n('panel.position_detected_on', 'Position detected on {site}', {site: 'ChessBase Tactics'})
        : siteNames[prefix] && i18n('panel.detected_on', 'Game detected on {site}', {site: siteNames[prefix]}));
    txt = txt.substring(11);

    if (metaTag.includes('var')) {
        if (txt.includes('&')) { // a custom start position is shipped along (chess960 / "From Position")
            const puzTxt = txt.substring(0, txt.indexOf('&'));
            const fenTxt = txt.substring(txt.indexOf('&') + 6);
            // `true` = move-0 position, so castling rights are inferred from the board
            return parse_position_from_moves(fenTxt, parse_position_from_pieces(puzTxt, true).fen);
        }
        return parse_position_from_moves(txt);
    } else if (metaTag.includes('puz')) { // chess.com & blitztactics.com puzzle pages
        return parse_position_from_pieces(txt);
    } else if (metaTag === 'cbfen' || metaTag === 'ccgeo') { // a complete FEN shipped as-is: ChessBase, and
        // the chess.com variants boards read geometrically (no move list to replay)
        return {fen: txt};
    } else { // chess.com and lichess.org pages
        return parse_position_from_moves(txt);
    }
}

return {cross_check_position, illegal_scrape_reason, is_legal_position, apply_page_rights,
    apply_castling_rights, parse_position_from_response};
};
