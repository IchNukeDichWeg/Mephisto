// Premoves: which predicted pair of moves the search has settled on, whether our reply can be queued on the site before
// they move, and the forced chains drawn on the board. popup.js calls this with its `popup` object (the panel state it
// reads, live) and takes what it returns.
self.MephistoParts.premove = function (popup) {

const {pv_moves, maia2_kick, is_uci, our_side, request_double_premove, request_automove, chess_memoized,
    tablebase_enabled, piece_count, tablebase_max_men, explorer_enabled} = popup;

// premove: track each line's reply stability across the certification depths
function track_premove_line(lineInfo, pvIdx) {
    if (!(popup.config.premove && lineInfo.pv && pvIdx < popup.premove_lines && Number.isInteger(lineInfo.depth))) return;
    const pvFull = pv_moves(lineInfo.pv);   // whole, for the deep premove chain
    const [pred, reply = ''] = pvFull, pair = `${pred} ${reply}`;
    const line = popup.premove_tracker.lines[pvIdx] || (popup.premove_tracker.lines[pvIdx] = {});
    if (lineInfo.depth === premove_cert_prev()) line.dPrev = pair;
    if (lineInfo.depth === premove_cert_last()) line.dLast = pair;
    Object.assign(line, {latest: pair, pred, reply, pvFull, depth: lineInfo.depth});
    if (pvIdx === 0) {
        maybe_premove_forced_reply(line);
        maia2_kick(line); // Maia lines have no reply; ask the net for ours
    }
}

// Premove certification window. While the opponent thinks we certify a reply to their PREDICTED move;
// it fires only if the new position is exactly the predicted one. A pair is trusted once identical at
// depth N-1, N and the latest depth. N = 14 was measured (pairs stable at 6-10 still flipped by 14);
// it used to be a dial, and lowering it only armed premoves the engine went on to abandon.
const PREMOVE_CERT_DEPTH = 14;
function premove_cert_last() { return PREMOVE_CERT_DEPTH; }
function premove_cert_prev() { return premove_cert_last() - 1; }

// shared by both `info depth` parsers (WASM and native) so the gates cannot drift
function premove_certified(line) {
    if (!line) return false;
    // a line with no reply never certifies (Maia's one-move pv; consumers assume line.reply is playable)
    if (!is_uci(line.reply)) return false;
    // Maia second inference: no depth window to stabilize; all safety is premove_is_safe's
    if (line.maia2) return true;
    // The opponent's ONLY legal move is a rules fact, so the pair needn't be stable, but our reply is a
    // judgement and must reach the first checkpoint. Not in Crazyhouse (chess.js lists no drops).
    if (line.pred && popup.premove_tracker.fen && popup.config.variant !== 'crazyhouse') {
        // asked once per position (each has its own premove_tracker): this runs on every info line
        if (popup.premove_tracker.only === undefined) {
            popup.premove_tracker.only = null;
            try {
                const legal = new Chess(popup.config.variant, popup.premove_tracker.fen).moves({verbose: true});
                if (legal.length === 1) popup.premove_tracker.only = `${legal[0].from}${legal[0].to}${legal[0].promotion || ''}`;
            } catch (e) { /* unparseable variant: the depth window decides */ }
        }
        if (popup.premove_tracker.only === line.pred) return line.depth >= premove_cert_prev();
    }
    return line.depth >= premove_cert_last()
        && !!line.dPrev && line.dPrev === line.dLast && line.dPrev === line.latest;
}

// Final gate before any premove reply is clicked: it must move OUR piece, and on our turn be legal now
// (a stale chain once clicked the opponent's move and got stuck).
function premove_reply_playable(fen, uci) {
    // Crazyhouse drop (N@d5): own turn only, empty square, no pawn on rank 1/8 (this chess.js allows both);
    // the content script checks the pocket.
    if (/^[PNBRQ]@[a-h][1-8]$/.test(uci ?? '')) {
        if (popup.config.variant !== 'crazyhouse') return false;
        try {
            const our = (our_side() === 'white') ? 'w' : 'b';
            const to = uci.slice(2, 4), chess = new Chess(popup.config.variant, fen);
            if (fen.split(' ')[1] !== our || chess.get(to)) return false;
            if (uci[0] === 'P' && /[18]$/.test(to)) return false;
            return !!chess.moveUci(uci);
        } catch (e) { return false; }
    }
    if (!is_uci(uci)) return false;
    try {
        const chess = new Chess(popup.config.variant, fen);
        const our = (our_side() === 'white') ? 'w' : 'b';
        const piece = chess.get(uci.slice(0, 2));
        if (!piece || piece.color !== our) return false;
        if (fen.split(' ')[1] === our) {                 // our turn: legal now
            chess.moveUci(uci);
        }
        return true;
    } catch (e) {
        return false;
    }
}

// A physical premove is SAFE when the reply can't be legal after any opponent move but the predicted one
// (forced, or bound to it): the site cancels an illegal premove, so it can't fire in a wrong position.
function premove_is_safe(fen, pred, reply) {
    // Trap Door: a promotion where the pawn stands takes four clicks, which no premove is
    if (popup.config.variant === 'trapdoor' && TrapDoorChess.inPlace(reply)) return false;
    // never in Crazyhouse: this chess.js lists no drops, so a blocking drop was never tried
    if (popup.config.variant === 'crazyhouse') return false;
    // the reply must be legal in the position it was meant for (one for another position passed as "bound")
    try {
        const meant = new Chess(popup.config.variant, fen);
        meant.moveUci(pred);
        meant.moveUci(reply);
    } catch (e) {
        return false;
    }
    let others;
    try {
        others = new Chess(popup.config.variant, fen).moves({verbose: true});
    } catch (e) {
        return false;
    }
    for (const move of others) {
        if (`${move.from}${move.to}${move.promotion || ''}` === pred) continue;
        try {
            const after = new Chess(popup.config.variant, fen);
            after.move(move);
            after.moveUci(reply);
            return false; // also legal after another opponent move
        } catch (e) {
            // illegal after this move: the site would cancel the premove
        }
    }
    return true;
}

// With Humanize on, a premove fires only where a human's would: a true recapture on the predicted capture's
// square, or a forced reply. Anything else waits for the humanized think. Unverifiable: hold.
function premove_human_reflex(fen, pred, reply) {
    try {
        const c = new Chess(popup.config.variant, fen);
        const predMove = c.moves({verbose: true}).find(m => `${m.from}${m.to}${m.promotion || ''}` === pred);
        if (!predMove) return false;
        if (predMove.captured && reply.slice(2, 4) === pred.slice(2, 4)) return true;
        c.moveUci(pred);
        // forced: one legal reply (not countable in Crazyhouse, no drops listed)
        return popup.config.variant !== 'crazyhouse' && c.moves().length === 1;
    } catch (e) {
        return false;
    }
}

// The position after one move, or null when it does not fit
function fen_after(fen, uci) {
    try {
        const c = new Chess(popup.config.variant, fen);
        c.moveUci(uci);
        return c.fen();
    } catch (e) { return null; }
}

// Don't wait for the opponent when waiting can't help: queue the certified reply as a real site
// premove whenever premove_is_safe says it can't misfire.
function maybe_premove_forced_reply(line) {
    if (popup.premove_tracker.premoved || !popup.config.autoplay) return;
    const underpromotion = (m) => /^[a-h][1-8][a-h][1-8][rbn]$/.test(m ?? '');
    // taketaketake premoves are on (its board has its own premove system); if the queen blunder recurs, gate on 'tt'
    if (popup.config.help_mode || popup.config.puzzle_mode || popup.config.simon_says_mode || popup.config.manual_mode) return;
    if (!premove_certified(line)) return;   // which also proves line.reply is a move
    // Never an UNDERPROMOTION as a premove: lichess queens every premove by default ("Promote to Queen
    // automatically: When premoving") and opens no picker. It is played on our turn, through the picker.
    if (underpromotion(line.reply)) return;
    const mover = (popup.premove_tracker.fen.split(' ')[1] === 'w') ? 'white' : 'black';
    if (mover === our_side()) return; // only on the opponent's move
    // worked out once per pair: a reply that is held comes back here on every further line-1 frame
    const pair = `${line.pred} ${line.reply}`;
    if (popup.premove_tracker.checked?.pair !== pair) {
        const safe = premove_is_safe(popup.premove_tracker.fen, line.pred, line.reply);
        popup.premove_tracker.checked = {pair, after: safe ? fen_after(popup.premove_tracker.fen, line.pred) : null,
            reflex: safe && premove_human_reflex(popup.premove_tracker.fen, line.pred, line.reply)};
    }
    const {after, reflex} = popup.premove_tracker.checked;
    if (!after) return;
    // the book or tablebase plays the position after the prediction, not this reply; their answers land late
    if (premove_yields_to_book(after)) return;
    if (popup.config.humanize && !reflex) return;
    popup.premove_tracker.premoved = true;
    // Deep premove: chess.com only (lichess replaces a queued premove). Same certainty rule as the forced
    // lines; Premove Plies caps how many of ours queue.
    const deepOk = popup.detected_prefix === 'cc' && (!popup.config.variant || popup.config.variant === 'chess');
    const chain = (deepOk && popup.config.premove_plies >= 2)
        ? forced_premove_moves(popup.premove_tracker.fen,
                               line.pvFull || [line.pred, line.reply], popup.config.premove_plies)
        : [];
    // a later underpromotion in the chain ends it, for the same reason as above
    const promo = chain.findIndex(underpromotion);
    if (promo >= 0) chain.length = promo;
    // the chain must start with the certified reply, or the pv and tracker disagree
    if (chain.length > 1 && chain[0] === line.reply) {
        console.log(`Premove: forced ${chain.length}-deep chain -- queueing`, chain.join(' '));
        request_double_premove(chain);
    } else {
        console.log('Premove: reply cannot misfire (forced/bound to predicted move) -- premoving', line.reply);
        request_automove(line.reply);
    }
}

// The whole forced chain: walk the engine's line while the opponent has exactly ONE legal move (a rules
// fact, never a judgement the search can revise). Our plies come from the line; their first real choice
// ends it, so everything drawn is certain given our own choices (user call 2026-08-14).
// Memoized: the same line arrives many times as the search deepens (320 ms of a 45 s game), only its far end new.
// usFirst: is the side to move OURS? On the opponent's turn ply 0 is their predicted move.
function forced_chain(fen, pv, maxPlies, usFirst = true) {
    const line = pv_moves(pv).slice(0, maxPlies);
    return chess_memoized(`fc|${popup.config.variant}|${fen}|${line.join(' ')}|${maxPlies}|${usFirst ? 1 : 0}`,
                          () => forced_chain_now(fen, line, maxPlies, usFirst));
}

function forced_chain_now(fen, pv, maxPlies, usFirst = true) {
    const out = [];
    if (!Number.isFinite(maxPlies) || maxPlies <= 0) return out;
    // standard chess only: chess.js lists no drops, so "one legal move" would be a gap, not a rule (960 is fine)
    if (popup.config.variant && popup.config.variant !== 'chess') return out;
    try {
        const c = new Chess(popup.config.variant, fen);
        const line = pv_moves(pv).filter(Boolean);
        for (let i = 0; i < maxPlies; i++) {
            const legal = c.moves({verbose: true});
            if (!legal.length) break;
            const ours = ((i % 2) === 0) === usFirst;
            let uci;
            if (legal.length === 1) {
                const m = legal[0];
                uci = `${m.from}${m.to}${m.promotion || ''}`;     // forced
            } else if (ours && i < line.length) {
                uci = line[i];                                    // our choice: the engine's
            } else {
                break;   // their choice ends the chain
            }
            // chess.js throws on an illegal move; plies already walked stay valid
            try { c.moveUci(uci); } catch (e) { break; /* pv/board disagree */ }
            out.push({uci, forced: legal.length === 1, ply: i, ours});
        }
    } catch (e) {
        return out;
    }
    return out;
}

// Our premove-able moves while the opponent stays forced (fen: THEIR side to move), up to maxOurs. The chain ends
// where the pv says something else than the board: from there on it is for a different branch.
function forced_premove_moves(fen, pv, maxOurs) {
    const line = pv_moves(pv), chain = forced_chain(fen, line, 2 * maxOurs, false);
    const off = chain.findIndex(step => line[step.ply] && line[step.ply] !== step.uci);
    return chain.slice(0, off < 0 ? chain.length : off).filter(step => step.ours).map(step => step.uci);
}

// The whole pv walk (drawn grey: every ply a suggestion), replayed by chess.js so a garbled pv never
// draws from an empty square; stops at the first ply that does not parse.
function pv_walk_moves(fen, pv, maxPlies) {
    if (!Number.isFinite(maxPlies) || maxPlies <= 0) return [];
    const moves = pv_moves(pv).slice(0, maxPlies);
    return chess_memoized(`walk|${popup.config.variant}|${fen}|${moves.join(' ')}`, () => {
        const out = [];
        try {
            const c = new Chess(popup.config.variant, fen);
            for (const [ply, uci] of moves.entries()) {
                if (!is_uci(uci)) break;
                c.moveUci(uci); // throws where the line breaks
                out.push({uci, ply});
            }
        } catch (e) { /* first illegal ply ends the walk */ }
        return out;
    });
}

// The book and the tablebase outrank a premove (Tablebase > Book > engine), but their answers for the
// position after the prediction can't be in yet: hold while either might answer `fen` (the position we
// would reply in), and the normal search plays it through them.
function premove_yields_to_book(fen) {
    if (!fen) return false;
    if (tablebase_enabled() && piece_count(fen) <= tablebase_max_men()) return true;
    if (popup.config.puzzle_mode) return false;
    if (popup.player_book_at(fen)) return true;
    if (!popup.config.book_play || (popup.config.variant && popup.config.variant !== 'chess')) return false;
    if (!popup.own_book_absent && popup.own_book?.moves?.length) return true;
    return explorer_enabled() && !popup.explorer_out_of_book;
}

function premove_instant_reply(new_fen, new_moves) {
    if (!popup.config.premove || !popup.config.autoplay) return null;
    if (popup.config.help_mode || popup.config.puzzle_mode || popup.config.simon_says_mode || popup.config.manual_mode) return null;
    if (premove_yields_to_book(new_fen)) return null;
    if (popup.premove_tracker.premoved) return null; // already queued as a site premove
    if (!popup.premove_tracker.fen || popup.premove_tracker.fen !== popup.last_eval.fen) return null;
    const mover = (new_fen.split(' ')[1] === 'w') ? 'white' : 'black';
    if (mover !== our_side()) return null;
    let certified = 0;
    for (let idx = 0; idx < popup.premove_lines; idx++) {
        const line = popup.premove_tracker.lines[idx];
        if (!premove_certified(line)) continue;   // which also proves line.reply is a move
        certified++;
        // match the exact MOVE (fen reconstruction proved fragile); no move list: compare the positions
        if ((popup.premove_tracker.moves && new_moves === `${popup.premove_tracker.moves} ${line.pred}`)
                || fen_after(popup.premove_tracker.fen, line.pred) === new_fen) {
            // Humanize holds a reply that is no reflex
            return popup.config.humanize && !premove_human_reflex(popup.premove_tracker.fen, line.pred, line.reply) ? null : line.reply;
        }
    }
    if (certified) { // diagnostic: a certified reply the opponent's move missed
        console.log('Premove(WASM): no match for certified line(s)',
            {tracked: popup.premove_tracker.moves, got: new_moves});
    }
    return null;
}

return {track_premove_line, premove_reply_playable, maybe_premove_forced_reply, forced_chain, pv_walk_moves,
    premove_instant_reply};
};
