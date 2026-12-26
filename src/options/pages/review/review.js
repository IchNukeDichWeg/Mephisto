import {define} from "../../framework/require.js";
import {wirePgnDrop} from "../../util/dragdrop.js";
import {SettingsPage} from "../../util/SettingsPage.js";
import {refreshLimitWarnings} from "../../util/limits.js";
import {EE_VERSION, EE_CLASS, eeCached, eeDownload, eeForget, eeRun, eeCommands, eeVersion, eeSwept, eeNewer, eeCheckUpdate, eeUpdate, SF16_BUILD, EE_TIERS, eeTier, sfCached, sfDownload, sfForget, sfSearch, charmCached, charmDownload, charmForget} from "./ee-host.js";

// Game Review: analyse a finished game on this page with the extension's own engines; nothing is
// uploaded. The arithmetic lives in review-core.js so the tests can run it under node.
// Every position is searched once (N+1 searches for N moves): a move's score after is the next
// position's own score, so the played and the engine's moves are measured by the same search.

const Core = self.MephistoReviewCore;

const {ENGINES, MAIA_BANDS, makeEngine, nativeHostAvailable,
       takesRating, ratingSteps, ratingFor, humanLabel, reviewEngines,
       LIMIT_INFINITE} = self.MephistoEngines;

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

// The chess.com paths (classifier, Game Review) are standard chess only; any other game type forces
// the own-engine review.
const RV_FAIRY_ONLY = ['crazyhouse', '3check', 'kingofthehill', 'antichess', 'atomic', 'horde', 'racingkings'];
const RV_FAIRY_ENGINE = 'fairy-stockfish-14-nnue';
const RV_PGN_VARIANTS = {
    'standard': 'chess', 'chess960': 'fischerandom', 'fischerandom': 'fischerandom',
    'fischerrandom': 'fischerandom', 'crazyhouse': 'crazyhouse', 'three-check': '3check',
    'threecheck': '3check', 'three check': '3check', 'king of the hill': 'kingofthehill',
    'kingofthehill': 'kingofthehill', 'antichess': 'antichess', 'giveaway': 'antichess',
    'atomic': 'atomic', 'horde': 'horde', 'racing kings': 'racingkings', 'racingkings': 'racingkings',
    // lichess's custom-start games: standard rules, and the [FEN] tag already carries the start
    'from position': 'chess',
    // the panel's own Copy PGN writes its config ids
    'chess': 'chess', '3check': '3check',
};

// chess.com puts the MODE in the Variant tag ("Teams", "FFA"); FFA is reviewed too (PROTOCOL.md).
const RV_PGN4_VARIANTS = {'teams': 'teams', 'ffa': 'ffa', 'free-for-all': 'ffa', 'solo': 'ffa'};
let is4pcGame = false;   // set by the parse when the pasted game is four-player (Teams or FFA)

function rvChessVariant() {
    const v = String(cfg('rv_variant') || 'chess');
    if (v === 'chess960') return 'fischerandom';
    if (v === 'variant') {
        const w = String(cfg('rv_variant_which') || 'crazyhouse');
        return RV_FAIRY_ONLY.includes(w) ? w : 'crazyhouse';
    }
    return 'chess';   // 'chess' and '4pc' (which never reaches a replay) both land here
}

// A finished report keeps its own rules, whatever the dropdown says now.
function reportVariant() { return report?.opts?.variant || 'chess'; }

// Set to rvModeSync by wireModeUi once the page is wired; parsePgnBox calls it when a PGN decides the type.
let syncGameTypeUi = () => {};

// Full home and pawn ranks, castling rights, a non-standard back rank. Tight on purpose: a
// from-position standard game must never trip it.
function looks960(fen) {
    const parts = String(fen || '').split(/\s+/);
    if ((parts[2] || '-') === '-') return false;
    const ranks = (parts[0] || '').split('/');
    if (ranks.length !== 8 || ranks[1] !== 'pppppppp' || ranks[6] !== 'PPPPPPPP') return false;
    const black = ranks[0], white = (ranks[7] || '').toLowerCase();
    const sorted = (s) => s.split('').sort().join('');
    if (black.length !== 8 || white.length !== 8) return false;
    if (sorted(black) !== 'bbknnqrr' || sorted(white) !== 'bbknnqrr') return false;
    return black !== 'rnbqkbnr';
}

// The dropdown's name for a rules id, so messages say what the page shows.
function variantLabel(id) {
    if (id === 'chess') return tr('an.game_chess', 'Chess');
    if (id === 'chess960' || id === 'fischerandom') return 'Chess960';
    const opt = [...($('rv_variant_which')?.options || [])].find(o => o.value === id);
    return opt ? opt.textContent.trim() : String(id);
}

// A parse-note sentence when the game changed (or could not honour) the Game type, else ''.
function detectVariantFrom(game) {
    if (!game) return '';
    let current = String(cfg('rv_variant') || 'chess');
    const rawTag = game.tags?.Variant ? String(game.tags.Variant).trim() : '';
    const mapped = rawTag ? RV_PGN_VARIANTS[rawTag.toLowerCase()] : null;
    if (rawTag && RV_PGN4_VARIANTS[rawTag.toLowerCase()]) {
        // The parse decides the lane: a config read at click time races the cache write.
        is4pcGame = true;
        if (current === '4pc') return '';
        setCfg('rv_variant', '4pc'); syncGameTypeUi();
        return ' Four-player game - switched Game type to 4-player chess.';
    }
    is4pcGame = false;
    // A game the two-player parser read is not a PGN4, so 4-player is left automatically. No early
    // return: the tag and 960-start mapping below must still run after a 4-player review.
    let leftFourPc = '';
    if (current === '4pc') {
        setCfg('rv_variant', 'chess');
        current = 'chess';
        syncGameTypeUi();
        leftFourPc = ' Standard PGN - switched Game type back from 4-player chess.';
    }
    if (rawTag && !mapped) {
        return leftFourPc + ` The PGN says Variant "${rawTag}", which this page cannot review.`;
    }
    let want = null, which = null;
    if (mapped === 'chess') want = 'chess';
    else if (mapped === 'fischerandom') want = 'chess960';
    else if (mapped) { want = 'variant'; which = mapped; }
    else if (!rawTag && game.startFen && looks960(game.startFen)) want = 'chess960';
    else if (!rawTag && game.rules === 'chess') want = 'chess';   // untagged among tagged (markGameRules)
    // A 960 game always carries its own start, so an untagged standard start is plain chess. Fairy
    // variants keep the reminder: a hand-typed tagless crazyhouse game is real.
    else if (!rawTag && current === 'chess960'
             && (!game.startFen || game.startFen.split(/\s+/)[0] === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR')) want = 'chess';
    if (!want) {
        // nothing decisive: remind when a non-chess type is in force
        return current !== 'chess' && current !== '4pc'
            ? ` Reviewing under the ${current === 'chess960' ? 'Chess960' : variantLabel(String(cfg('rv_variant_which')))} rules set above.`
            : leftFourPc;
    }
    if (current === want && (!which || String(cfg('rv_variant_which')) === which)) return leftFourPc;
    setCfg('rv_variant', want);
    if (which) setCfg('rv_variant_which', which);
    syncGameTypeUi();
    const label = want === 'chess' ? 'Chess' : want === 'chess960' ? 'Chess960' : variantLabel(which);
    return ` Game type set to ${label} from the PGN.`;
}

// Every game of a list keeps its own rules: a standard game is legal under crazyhouse and 960, so a
// batch under game 1's type would silently mis-search it. Untagged among tagged = standard chess;
// with nothing decisive `rules` stays null and the dropdown decides.
function markGameRules(list) {
    const own = list.map(g => {
        const tag = g.tags?.Variant ? String(g.tags.Variant).trim() : '';
        if (tag) return RV_PGN_VARIANTS[tag.toLowerCase()] || null;
        return g.startFen && looks960(g.startFen) ? 'fischerandom' : null;
    });
    const decides = own.some(Boolean);
    list.forEach((g, i) => { g.rules = own[i] || (decides && !g.tags?.Variant ? 'chess' : null); });
}

// ---- the run ----------------------------------------------------------------------------------

// Three-check counters in a FEN, either spelling Fairy reads: "3+3" after the ep square = checks still
// NEEDED (X-FEN), "+0+0" at the end = checks GIVEN (lichess). Returns checks left and the plain FEN.
function threeCheckCounts(fen) {
    let m = /^(\S+ \S+ \S+ \S+) ([0-3])\+([0-3])(?=\s|$)/.exec(fen);
    if (m) return {left: {w: +m[2], b: +m[3]}, fen: fen.replace(` ${m[2]}+${m[3]}`, '')};
    m = /\s\+([0-3])\+([0-3])\s*$/.exec(fen);
    if (m) return {left: {w: 3 - m[1], b: 3 - m[2]}, fen: fen.slice(0, m.index)};
    return {left: {w: 3, b: 3}, fen};
}

// Replay once for every position; a bad PGN is rejected here, naming the move and the rules.
// `uci` is chess.js's `lan` (king-takes-rook for a 960 castle, 'N@f3' for a drop), so it compares
// equal to the engine's pv. `efen` is the position as the ENGINE sees it (pockets, checks left);
// `fen` stays the plain board every cache and display reads.
function buildPositions(game, variant = 'chess') {
    let startFen = game.startFen || undefined;
    let hold = {w: '', b: ''};
    const checks = {w: 3, b: 3};
    let promoted = [];
    if (startFen && variant === 'crazyhouse') {
        // lift a "Q~" promoted mark: chess.js reads "~" as a placement character and shifts the rank
        ({promoted, fen: startFen} = Core.liftPromoted(startFen));
        const held = /\[([a-zA-Z]*)\]/.exec(startFen);
        if (held) {
            hold = {w: (held[1].match(/[A-Z]/g) || []).join('').toLowerCase(),
                    b: (held[1].match(/[a-z]/g) || []).join('')};
            startFen = startFen.replace(/\[[a-zA-Z]*\]/, '');
        }
    }
    if (startFen && variant === '3check') {
        const t = threeCheckCounts(startFen);
        checks.w = t.left.w; checks.b = t.left.b; startFen = t.fen;
    }
    const chess = new Chess(variant, startFen);
    const fairy = RV_FAIRY_ONLY.includes(variant);
    const efenOf = () => {
        if (variant === 'crazyhouse') {
            const parts = chess.fen().split(' ');
            // "~" marks promoted pieces, or capturing one pockets a piece instead of a pawn
            parts[0] = Core.markPromoted(parts[0], promoted) + `[${hold.w.toUpperCase()}${hold.b}]`;
            return parts.join(' ');
        }
        if (variant === '3check') {
            // "W+B" (checks needed) after the ep square, NOT "+W+B": Fairy shifts the move counters onto it
            // (start = one check to go each, move 3, mate in 6; native Fairy-Stockfish 14.0.1).
            const parts = chess.fen().split(' ');
            parts.splice(4, 0, `${checks.w}+${checks.b}`);
            return parts.join(' ');
        }
        return undefined;
    };
    const positions = [{fen: chess.fen(), turn: chess.turn(), over: null, efen: efenOf()}];
    const moves = [];
    // positions met so far, without the move counters: a move that returns to one is a repetition
    const posKey = () => chess.fen().split(' ').slice(0, 4).join(' ');
    const seen = new Set([posKey()]);
    for (let i = 0; i < game.moves.length; i++) {
        const san = game.moves[i].san;
        const mv = tryMove(chess, san);
        if (!mv) {
            const {num, white} = Core.plyMove(positions[0].fen, i);
            const rules = variant === 'chess' ? 'standard chess' : variantLabel(variant);
            throw new Error(`Move ${num}${white ? '.' : '...'} ${san} is not legal in this position `
                + `(ply ${i + 1}) under ${rules}. Check the Game type at the top of Analysis.`);
        }
        if (variant === 'crazyhouse') {
            // captures feed the capturer's pocket (a promoted piece reverts to a pawn), drops spend one
            if (mv.san.includes('@')) {
                const type = mv.san[1] === '@' ? mv.san[0].toLowerCase() : 'p';
                hold[mv.color] = hold[mv.color].replace(type, '');
            } else {
                if (mv.captured) {
                    const capSq = String(mv.flags || '').includes('e')
                        ? mv.to[0] + (mv.color === 'w' ? '5' : '4') : mv.to;
                    const wasPromoted = promoted.includes(capSq);
                    const type = wasPromoted ? 'p' : mv.captured;
                    hold[mv.color] += type;
                    if (wasPromoted) promoted = promoted.filter(s => s !== capSq);
                }
                const at = promoted.indexOf(mv.from);
                if (at >= 0) { promoted.splice(at, 1); promoted.push(mv.to); }
                if (mv.promotion) promoted.push(mv.to);
            }
        }
        if (variant === '3check' && /[+#]$/.test(mv.san)) checks[mv.color] = Math.max(0, checks[mv.color] - 1);
        moves.push({
            san: mv.san,
            uci: mv.lan || (mv.from + mv.to + (mv.promotion || '')),
            color: mv.color,
            ply: i,
            clk: game.moves[i].clk,
            emt: game.moves[i].emt,
            to: mv.to,
            // Excluded from the engine-match numbers, or every naive match rate reads 80%.
            isRecapture: !!(mv.captured && i > 0 && moves[i - 1] && moves[i - 1].to === mv.to
                && moves[i - 1].captured),
            // A repetition shuffle, played by rote: excluded like a recapture.
            isRepeat: seen.has(posKey()),
            captured: mv.captured || null,
        });
        seen.add(posKey());
        // A finished position gets no engine lines, so its score comes from the rules. Fairy variants end
        // by rules chess.js does not know, so no terminal claim is made for them here; assemble() scores a
        // fairy end the engine left blank from the PGN result.
        positions.push({
            fen: chess.fen(), turn: chess.turn(),
            over: fairy ? null : (chess.isCheckmate() ? 'mate' : (chess.isGameOver() ? 'draw' : null)),
            efen: efenOf(),
        });
    }
    // Threefold and 50-move are claims: mid-game an unclaimed repetition scored as a dead 0 would cost
    // the move reaching it the whole advantage. Only the final position may be a terminal draw.
    for (let i = 0; i < positions.length - 1; i++) if (positions[i].over === 'draw') positions[i].over = null;
    return {positions, moves};
}

// chess.js throws on an illegal move: null instead
function tryMove(chess, move) {
    try { return chess.move(move); } catch (e) { return null; }
}

// Seconds spent on each move, from the clock after it (+ increment, which that clock includes). A
// side's first move is unknown, not guessed; [%emt] IS the time spent, first move included.
function fillThinkTime(moves, incrementSec) {
    const prev = {w: null, b: null};
    for (const m of moves) {
        const before = prev[m.color];
        if (m.clk != null) prev[m.color] = m.clk;
        if (m.emt != null) { m.seconds = m.emt; continue; }
        if (m.clk == null) { m.seconds = null; continue; }
        m.seconds = (before == null) ? null : Math.max(0, before - m.clk + (incrementSec || 0));
    }
}

function incrementFromTimeControl(tc) {
    const m = /^(\d+)(?:\+(\d+))?/.exec(String(tc || ''));
    return m && m[2] ? +m[2] : 0;
}

// `rig` is ALREADY started: a batch reuses it for every game, which is most of its saving.
async function runReview(game, rig, onProgress) {
    const opts = rig.opts;
    // A replay failure is marked: the only error a batch may skip, since no engine was asked yet.
    let replayed;
    try { replayed = buildPositions(game, opts.variant || 'chess'); }
    catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), {replayFailed: true}); }
    const {positions, moves} = replayed;
    fillThinkTime(moves, incrementFromTimeControl(game.tags.TimeControl));

    // The PGN's own evaluations stand in for the search. A position that gets a line of its own from the
    // engine stops being `carried`; the others have a score and no line.
    // Not for chess.com's classifier: it reads lines, and its mode does not show this setting.
    const carried = cfg('rv_pgn_evals') && !rig.forClassifier && (opts.variant || 'chess') === 'chess' ? Core.carriedEvals(game.moves) : null;
    if (carried) carried.forEach((e, i) => {
        moves[i].sparse = true;
        const p = positions[i + 1];
        if (e && !p.over) Object.assign(p, {lines: [{cp: e.cp, mate: null, pv: []}], depth: e.depth, carried: true});
    });

    // The opening table is standard chess; variant and 960 FENs would hit it and grade moves Book.
    // Looked up first: the book plies size the strength sweep below.
    const book = cfg('rv_book') && (opts.variant || 'chess') === 'chess'
        ? await lookupOpening(positions) : {name: null, plies: 0};
    // The strength sweep is in the total from the start, at its largest: added later, the bar would
    // jump from ~99% back to ~12%. Its real size can only shrink the total. Sized from the moves
    // strengthPass will use (past the book, not forced: the sweep is standard chess only, so chess.js
    // counts the legal moves now as assemble does later), and 0 where the sweep cannot run: a phantom
    // 21 x 15 for a 15-ply game held the bar at 31/346 = 9% with a 10x ETA until it jumped to done.
    const sweepKind = strengthKind(rig);
    const sweepPicks = sweepKind ? moves.filter(m => m.uci && m.ply >= book.plies
        && !Core.onlyLegalMove(Chess, 'chess', positions[m.ply].fen, null, 0)) : [];
    const sweepMax = sweepKind && sweepPicks.length >= STRENGTH_MIN_MOVES ? strengthBands(sweepKind).length * sweepPicks.length : 0;
    // The sweep reads nothing the engine pass writes, so it runs beside it, on the human engine once that is
    // free. Only at a depth budget: a timed search that shares its cores with it could reach a lower depth.
    const beside = sweepMax > 0 && opts.limitKind === 'depth';
    // What the engine is asked: every position, or with carried evaluations those they do not settle.
    const unsettled = () => {
        assemble(game, positions, moves, book, opts);   // for its grades only; the report is assembled again at the end
        return Core.recheckPlies(moves, positions);
    };
    const recheck = carried ? unsettled() : [];
    let queue = positions.map((p, i) => i).filter(i => !positions[i].carried || recheck.includes(i));
    let toSearch = queue.length;
    let total = toSearch + (rig.human ? moves.length : 0) + sweepMax;
    let done = 0, searched = 0;   // `searched`: the engine pass's share of `done`
    // Side by side, the slower one ends the run, so the bar and the ETA are its. Counted together, the hundreds
    // of steps of a quick sweep would fill the bar while a deep search still had most of its positions to go.
    let top = 0;   // never back: an unscored position can add moves to the sweep after it was counted
    let more = !!carried;   // another round may follow, so the bar keeps a tenth back
    const share = () => (top = Math.max(top, (more ? 0.9 : 1) * (!beside ? done / total : Math.min(searched / toSearch,
        total > toSearch ? (done - searched) / (total - toSearch) : 1))));
    const tick = (what) => { done++; onProgress(share(), what); };

    // The passes are independent (both read `positions` only) on separate engines, so they overlap:
    // 25 positions at 400 ms, Maia 1500, one thread: 25.4 s serial -> 12.8 s, identical reports.
    // N engines share one queue; progress counts COMPLETED positions, which never jump around.
    const pool = rig.engines?.length ? rig.engines : [rig.engine];
    // every engine of the rig starts this game clean (a batch reuses the rig across games)
    await Promise.all([...pool, rig.human].filter(e => e && e.newGame).map(e => e.newGame()));
    let nextPos = 0;
    // One worker failed, so the pass has: the others take no further position.
    let poolFailed = false;
    const searchQueue = async () => {
        nextPos = 0;
        const worker = async (e) => {
            for (;;) {
                if (poolFailed) return;
                if (nextPos >= queue.length) return;
                const i = queue[nextPos++];
                if (cancel) throw new Error('stopped');
                const p = positions[i];
                // say something before the first search returns, or a long budget sits on "starting the engine"
                onProgress(share(), tr('rv.p_position', 'position {i} of {n}', {i: searched + 1, n: toSearch}));
                // Every position from an empty hash, or grades depend on timing (depth 12, one 44-move game:
                // 54.6 / 56.6 / 54.6%). Depth 16, 4 x SF18, M5 Pro, 25.11.2026: 14.0 / 14.0 / 14.3 s with 24 plies
                // graded differently -> 14.3 / 14.8 / 15.1 s (+5%), identical. A native newGame is a no-op.
                let r;
                try { if (e.newGame) await e.newGame(); r = await e.analyse(p.efen || p.fen, p.turn); }
                catch (err) { poolFailed = true; throw err; }
                p.lines = r.lines;
                p.depth = r.depth;
                p.carried = false;
                searched++;
                tick(tr('rv.p_position', 'position {i} of {n}', {i: searched, n: toSearch}));
            }
        };
        // One consumer per worker: Promise.all abandons the rest, and each disposed worker would log an
        // "Uncaught (in promise) Error: engine disposed".
        const runningWorkers = pool.map(worker);
        const firstFailure = Promise.all(runningWorkers);
        runningWorkers.forEach(p => p.catch(() => {}));
        await firstFailure;
    };
    // A searched score beside a carried one can make the move next to it look bad: that one is asked too,
    // until no claim rests on a carried score. Each round searches positions no earlier one did, so it ends.
    const enginePass = (async () => {
        await searchQueue();
        while (carried && (queue = unsettled()).length) {
            toSearch += queue.length;
            total += queue.length;
            await searchQueue();
        }
        more = false;
        if (carried) onProgress(share(), tr('rv.p_position', 'position {i} of {n}', {i: searched, n: toSearch}));
    })();

    // Set when the engine pass fails or stops: the human pass's catch must then not replace the status
    // with "Human model unavailable (engine disposed)". `cancel` is already reset by then.
    let engineFailed = false;
    // A human engine that failed here is not lent to the strength sweep below.
    let humanFailed = false;
    const humanPass = (async () => {
        if (!rig.human) return;
        let asked = 0;
        try {
            for (let i = 0; i < moves.length; i++) {
                if (cancel || engineFailed) break;
                const r = await rig.human.analyse(positions[i].fen, positions[i].turn);
                const order = r.lines.map(l => l.pv?.[0]).filter(Boolean);
                moves[i].maiaMove = order[0] || null;
                moves[i].maiaOrder = order;
                const at = order.indexOf(moves[i].uci);
                // not in the list = further down than we looked: one past the end, so it counts as a miss
                moves[i].maiaRank = order.length ? (at >= 0 ? at + 1 : order.length + 1) : null;
                moves[i].maiaMatch = moves[i].maiaRank === 1;
                // the total counts these moves too, so the bar and the ETA must see them
                asked++;
                tick(tr('rv.p_human', 'human model, move {i} of {n}', {i: i + 1, n: moves.length}));
            }
        } catch (e) {
            if (cancel || engineFailed) return;   // the run's own note stands (see engineFailed)
            humanFailed = true;
            // the moves it will never answer leave the total, or the bar stalls short of them
            total -= moves.length - asked;
            // A missing Maia net must not throw the whole review away: the engine pass is the report.
            note(tr('rv.human_unavailable', 'Human model unavailable ({e}) - the rest of the report is unaffected.', {e: e.message}), true);
        }
    })();

    let swept = 0;
    const sprog = {
        plan: (n) => { total += n - sweepMax; },
        tick: (what) => { swept++; tick(what); },
    };
    // A failed human engine is not lent: a silent one cost 30 s per band per move (21 x 40 x 30 s ~ 7 h).
    const lent = () => (humanFailed ? {...rig, human: null} : rig);
    const early = beside ? {picks: sweepPicks, rec: humanPass
        .then(() => (cancel || engineFailed ? null : strengthSweep(positions, sweepPicks, strengthBands(sweepKind), sprog, lent())))
        .catch(() => null)
        // the moves it will never ask leave the total, as the human pass's do
        .then(rec => { if (!rec) total -= sweepMax - swept; return rec; })} : null;

    // The engine pass owns the verdict; the human pass is awaited so a half-filled `moves` never
    // reaches assemble.
    try {
        await Promise.all([enginePass.catch(e => { engineFailed = true; throw e; }), humanPass]);
        // A Stop during the last positions is still a stop: cut-short lines must not grade the last moves
        // of a report shown as finished.
        if (cancel) throw new Error('stopped');

        // After assemble: it sets the book and forced-move flags the estimate skips.
        const built = assemble(game, positions, moves, book, opts);
        if (carried) {
            const depths = carried.map(e => e?.depth).filter(Boolean);
            built.carried = {searched, of: positions.length, min: Math.min(...depths), max: Math.max(...depths), known: depths.length > 0};
        }
        built.strength = await strengthPass(positions, moves, sprog, lent(), early);
        // a Stop inside the sweep is not "no estimate"
        if (sprog.stopped) built.strengthStopped = true;
        if (built.strength) Core.markReach(built);
        return built;
    } catch (e) {
        // The sweep ends before the run does: the caller resets `cancel` and allows the next run, and a sweep
        // still going would take that for a go-ahead. Disposed, not waited out: a silent engine has 180 s. The
        // caller disposes the whole rig after any error but a failed replay, so the human engine is not missed.
        if (early) {
            sprog.dead = true;
            for (const engine of new Set([sprog.engine, rig.human])) try { engine?.dispose(); } catch (e2) { /* already gone */ }
            await early.rec;
        }
        throw e;
    }
}

// the tag Core.markReach puts on a mistake, in words
const reachLabel = (m) => (m.reach.kind === 'slip' ? tr('rv.reach_slip', 'Findable at {band}', {band: m.reach.at}) : tr('rv.reach_hard', 'Hard at {band}', {band: m.reach.at}));
const reachTip = (m) => (m.reach.kind === 'slip'
    ? tr('rv.tip.reach_slip', 'The human model at {band} plays {move} here, a good move.', {band: m.reach.at, move: uciToSan(report.positions[m.ply].fen, m.reach.move)})
    : tr('rv.tip.reach_hard', 'The human model finds no good move here, from {band} up to {up}.', {band: m.reach.at, up: m.reach.up}));

// ---- strength estimate ------------------------------------------------------------------------
// Which rating best explains this game: a maximum-likelihood fit of the human model's move
// probabilities. Maia costs one forward pass whatever MultiPV is, so the bill is bands x positions.
// Not a fair-play measure: engine help reads as STRONGER.

const STRENGTH_MULTIPV = 64;   // every legal move, near enough; one forward pass either way

// A model with a rating dial sweeps itself; anything else (Elite Leela) sweeps Maia 1's bands.
function strengthModel(kind) { return takesRating(kind) ? kind : 'maia'; }

// The human card's sentence: the model that ran, with a rating only where the model has one.
function humanJudgedBy(kind, band) {
    const rated = kind === 'maia' || takesRating(kind);
    return `Judged against ${humanLabel(kind) || 'the human model'}${rated ? ` at ${band}` : ''}. This says nothing`
        + ` about whether a move was GOOD: it is how expected the move was from `
        + (rated ? 'a human at that rating.' : 'the human games it learned from.');
}

function strengthBands(kind) {
    // Maia 3 walks its dial in 100s (21 bands): the resolution people read the estimate at.
    return takesRating(kind) ? ratingSteps(kind) : MAIA_BANDS.slice();
}

// Book and forced moves are played the same by everyone: no strength signal.
function strengthUsable(m) { return !m.isBook && !m.onlyMove && m.uci; }
const STRENGTH_MIN_MOVES = 6;   // fewer usable decisions say nothing at all

// The human model the strength sweep will ask, or null when no sweep runs for this rig.
function strengthKind(rig) {
    // classifier mode has no human pass; this reads the setting, so it would start a Maia of its own
    if (rig?.forClassifier) return null;
    // Maia knows one game: no strength estimate for any other rules
    if ((rig?.opts?.variant || 'chess') !== 'chess') return null;
    // the model the RUN started: a dial move mid-run would send SelfElo to a borrowed Maia 1
    const kind = rig?.opts?.humanKind ?? cfg('rv_human');
    // the run's own switch too: toggled mid-run, the sweep the bar planned for would vanish or appear
    return ((rig?.opts?.strength ?? cfg('rv_strength')) && kind) ? kind : null;
}

// `early` is the sweep runReview started beside the engine pass: {picks, rec: a promise of its records}.
async function strengthPass(positions, moves, prog, rig, early = null) {
    const kind = strengthKind(rig);
    if (!kind) return null;
    const usable = moves.filter(m => strengthUsable(m));
    if (usable.length < STRENGTH_MIN_MOVES) return null;
    const bands = strengthBands(kind);
    prog.plan(bands.length * usable.length);   // so the bar keeps climbing instead of restarting
    // One record per usable move; every read-out below is arithmetic over it, no second pass.
    let rec = early ? await early.rec : [];
    // assemble() sets no flags on a move whose position came back unscored, so a book or forced one is usable
    // after all: the early sweep, which knew better, did not ask it.
    const left = early ? usable.filter(m => !early.picks.includes(m)) : usable;
    if (rec && left.length) {
        const more = await strengthSweep(positions, left, bands, prog, rig);
        rec = more && [...rec, ...more].sort((a, b) => a.ply - b.ply);
    }
    if (!rec) return null;

    const phases = Core.gamePhases(positions.map(p => p.fen));
    const w = strengthForSide(rec, 'w', bands, phases);
    const b = strengthForSide(rec, 'b', bands, phases);
    if (!w && !b) return null;
    // moves and bands ride along so any two ratings can be compared without the engine
    return {kind: strengthModel(kind), asked: kind, bands: bands.map(Number), phases, moves: rec, w, b};
}

// Every one of `usable` asked at every band: one record per move, or null when it was stopped or an engine
// failed. `prog.engine` is the engine at work, for a caller that has to end the sweep (`prog.dead`).
async function strengthSweep(positions, usable, bands, prog, rig) {
    const kind = strengthKind(rig);
    const rec = usable.map(m => ({
        ply: m.ply, color: m.color === 'w' ? 'w' : 'b', san: m.san, uci: m.uci,
        prob: {}, top: {}, rank: {},   // per band: played-move prob; its own {uci, prob}; played move's rank (null if unlisted)
    }));
    let shared = null;
    let borrowed = false;
    const sweepOpts = (maiaLevel) => ({variant: 'chess', multipv: STRENGTH_MULTIPV, maiaLevel,
                                       limitKind: 'depth', limitValue: 1, threads: 1, hash: 16});
    try {
        if (takesRating(kind)) {
            // Borrow the human pass's engine (finished by now) and sweep its dial: no second net load, which
            // was most of the wait and all of the extra memory.
            if (rig?.human) {
                shared = prog.engine = rig.human;
                borrowed = true;
                shared.send(`setoption name MultiPV value ${STRENGTH_MULTIPV}`);
            } else {
                shared = prog.engine = makeEngine(kind, sweepOpts(bands[0]), 'review-strength');
                await shared.start();
            }
        }
        for (const band of bands) {
            if (cancel || prog.dead) { prog.stopped = true; return null; }
            let e = shared;
            if (!e) {
                e = prog.engine = makeEngine('maia', sweepOpts(band), `review-strength-${band}`);
                // a failed start disposes here, or its 15 s lease ping outlives the run
                try { await e.start(); } catch (err) { try { e.dispose(); } catch (e2) { /* */ } throw err; }
            } else {
                e.send(`setoption name SelfElo value ${band}`);   // NOT UCI_Elo -- see maia3.js
                e.send(`setoption name OppoElo value ${band}`);
            }
            for (let k = 0; k < usable.length; k++) {
                if (cancel || prog.dead) { if (!shared) e.dispose?.(); prog.stopped = true; return null; }
                const m = usable[k];
                prog.tick(tr('rv.p_rating', 'rating {band}: move {i} of {n}', {band, i: k + 1, n: usable.length}));
                // The first failure ends the sweep: an analyse rejects only after its full silence timeout (30 s,
                // 180 s at a depth budget), which would be paid per band per move.
                let lines;
                try { lines = (await e.analyse(positions[m.ply].fen, positions[m.ply].turn)).lines || []; }
                catch (err) { if (!shared) { try { e.dispose?.(); } catch (e2) { /* */ } } throw err; }
                rec[k].prob[band] = lines.find(l => l.pv?.[0] === m.uci)?.prob ?? 0;
                const top = lines.reduce((a, l) => ((l.prob ?? 0) > (a?.prob ?? -1) ? l : a), null);
                rec[k].top[band] = top?.pv?.[0] ? {uci: top.pv[0], prob: top.prob ?? 0} : null;
                // MultiPV 64 = every legal move, so this rank is exact
                const at = lines.slice().sort((a, b) => (b.prob ?? 0) - (a.prob ?? 0)).findIndex(l => l.pv?.[0] === m.uci);
                rec[k].rank[band] = at >= 0 ? at + 1 : null;
            }
            if (!shared) e.dispose?.();
        }
    } catch (e) {
        return null;   // the estimate is an extra; it never costs the report
    } finally {
        if (borrowed && !prog.dead) {   // a dead one is disposed: nothing to hand back
            // hand the engine back as the human pass runs it: a batch reuses the rig
            shared.send('setoption name MultiPV value 5');
            // the run's own rating, not the dial now
            const back = rig?.opts?.humanLevel ?? ratingFor(cfg('rv_human'), cfg('rv_maia3_elo'));
            shared.send(`setoption name SelfElo value ${back}`);
            shared.send(`setoption name OppoElo value ${back}`);
        } else if (!borrowed) { shared?.dispose?.(); }
    }
    return rec;
}

// A maximum-likelihood rating over a SET of decisions: the band least surprised by the played moves.
function strengthEstimateOver(records, bands) {
    if (!records.length) return null;
    // floored, not -Infinity: "essentially never plays that" is information, not a disqualification
    const curve = bands.map(band => {
        let ll = 0;
        for (const r of records) ll += Math.log(Math.max(r.prob[band] ?? 0, 1e-6));
        return {band: +band, ll};
    });
    // Top-move match per band, from data already recorded. Likelihood uses the whole distribution,
    // match only the top move; they can disagree.
    const n = records.length;
    for (const r of curve) {
        const hits = (k) => records.filter(rec => rec.rank?.[r.band] != null && rec.rank[r.band] <= k).length;
        r.hit = hits(1);  r.match = r.hit / n;     // the band played the same move
        r.hit2 = hits(2); r.match2 = r.hit2 / n;   // ...or had it second
        r.hit3 = hits(3); r.match3 = r.hit3 / n;   // ...or third
    }
    const best = curve.reduce((a, c) => (c.ll > a.ll ? c : a));
    // within 2 log-likelihood units of the peak: the standard support interval
    const near = curve.filter(r => best.ll - r.ll <= 2).map(r => r.band);
    // the three closest bands by top-1, top-2 and top-3 match; ties break toward the better likelihood
    const rank = (key) => curve.slice().sort((a, b) => (b[key] - a[key]) || (b.ll - a.ll)).slice(0, 3);
    const top3 = rank('match');
    return {best: best.band, n: records.length, low: Math.min(...near), high: Math.max(...near),
            curve, top3, top3in2: rank('match2'), top3in3: rank('match3'),
            bestMatch: top3[0]?.band ?? best.band};
}

function strengthForSide(rec, side, bands, phases) {
    const mine = rec.filter(r => r.color === side);
    if (mine.length < 3) return null;
    const overall = strengthEstimateOver(mine, bands);
    if (!overall) return null;

    // (1) The same estimate per phase ("opens like 1800, finishes like 1300"); too few choices = null.
    const phase = {};
    for (const key of ['opening', 'middlegame', 'endgame']) {
        const set = mine.filter(r => Core.phaseOf(r.ply, phases) === key);
        phase[key] = set.length >= 3 ? strengthEstimateOver(set, bands) : null;
    }

    // (2) The evidence: the moves with the largest log P(move | winner) - log P(move | rival), the
    //     ones that moved the estimate past the nearest rival.
    const winner = overall.best;
    const others = overall.curve.filter(r => r.band !== winner);
    const rival = others.length ? others.reduce((a, c) => (c.ll > a.ll ? c : a)).band : winner;
    const evidence = mine.map(r => {
        const pW = r.prob[winner] ?? 0, pR = r.prob[rival] ?? 0;
        return {ply: r.ply, color: r.color, san: r.san, uci: r.uci,
                contrib: Math.log(Math.max(pW, 1e-6)) - Math.log(Math.max(pR, 1e-6)),
                pWin: pW, pRival: pR, top: r.top[winner]};
    }).filter(e => e.contrib > 0.05).sort((a, b) => b.contrib - a.contrib).slice(0, 6);

    return {...overall, phases: phase, winner, rival, evidence};
}

// Start whatever the settings ask for, once; the caller owns the teardown, so a batch pays one load.
// `override` is the chess.com-classifier mode, which reproduces THEIR search (engine, depth, lines,
// one thread per position: closer to theirs and steadier run to run). Hash stays the user's: it
// changes speed, not results. No human pass: not part of their verdict, and it doubles the wait.
async function startRig(override, rules) {
    // classifier = chess; then a batch game's own rules; else the dropdown
    const variant = override ? 'chess' : (rules || rvChessVariant());
    const opts = {
        variant,
        limitKind: override?.depth ? 'depth' : cfg('rv_limit_kind'),
        limitValue: override?.depth || +cfg('rv_limit_value'),
        // at least two: a Great move is measured against the second line
        multipv: override?.multipv || Math.max(2, +cfg('rv_multipv') || 2),
        threads: override?.threads || Math.max(1, +cfg('rv_threads')),
        hash: Math.max(16, +cfg('rv_hash')),
    };
    // Fairy variants need Fairy-Stockfish; 960 runs on any WASM Stockfish, but the native hosts have no
    // 960 plumbing, so a native pick falls back to the WASM default (said in the status).
    let engineId = override?.engineId || cfg('rv_engine');
    if (!override && RV_FAIRY_ONLY.includes(variant) && engineId !== RV_FAIRY_ENGINE) {
        note(tr('rv.engine_fairy', 'Engine switched to Fairy-Stockfish for this run: only it plays {variant}.', {variant: variantLabel(variant)}));
        engineId = RV_FAIRY_ENGINE;
    }
    if (!override && variant === 'fischerandom'
        && (ENGINES.find(e => e.id === engineId)?.kind === 'native')) {
        note(tr('rv.engine_960', 'Chess960 runs on the WASM Stockfish for this run: the native hosts have no 960 support.'));
        engineId = 'stockfish-18-nnue';
    }
    opts.engineId = engineId;   // the engine that actually ran, for the report header
    // A pool: positions are independent, so N run at once (chess.com does the same), with the threads
    // SPLIT across it. Never more engines than threads (4 workers on 2 threads ran 4). At most 8: High's
    // ceiling, the most that was measured.
    const wantWorkers = Math.max(1, Math.min(8, override?.workers || +cfg('rv_workers') || 1,
                                             Math.max(1, +cfg('rv_threads') || 1)));
    const per = Math.max(1, Math.floor(opts.threads / wantWorkers));
    // All at once: started in turn, 8 engines spent 7.2 s (~0.9 s each, SF18) before the first position,
    // eating the whole gain over 4 at depth 16 (M5 Pro, 25.11.2026).
    const pending = [];
    for (let w = 0; w < wantWorkers; w++) pending.push(makeEngine(engineId, {...opts, threads: per}, w ? `review-${w}` : 'review'));
    const started = await Promise.allSettled(pending.map(e => e.start()));
    const engines = [];
    let firstErr = null, failed = 0;
    started.forEach((r, w) => {
        if (r.status === 'fulfilled') { engines.push(pending[w]); return; }
        // disposed here or nowhere: in no rig, its lease ping would keep the offscreen document alive
        try { pending[w].dispose(); } catch (e2) { /* */ }
        firstErr = firstErr || r.reason;
        failed++;
    });
    if (!engines.length) throw firstErr;
    // one failing to start is not fatal while another runs: the pass just goes that much slower
    if (failed) note(tr('rv.engines_failed', '{failed} of {n} engines did not start ({e}) - running with {k}.',
        {failed, n: wantWorkers, e: firstErr?.message || firstErr, k: engines.length}), true);
    const engine = engines[0];
    opts.workers = engines.length;
    activeEngine = engine;
    activeEngines = engines;   // Stop and pagehide address the pool, not just engines[0]
    let human = null;
    // the Maia nets know one game: any other rules run without a human pass
    const humanKind = (override || variant !== 'chess') ? '' : cfg('rv_human');
    opts.humanKind = humanKind;   // the model this run judges with, as humanLevel is its rating
    opts.strength = !!cfg('rv_strength');   // read once, like humanKind: strengthKind sizes and runs the sweep from it
    if (humanKind) {
        // Maia-2's two ratings are both this one: an even game
        const level = takesRating(humanKind) ? ratingFor(humanKind, cfg('rv_maia3_elo'))
                                             : String(cfg('rv_maia_band'));
        opts.humanLevel = level;
        // five choices: the RANK of the played move says far more than a yes/no
        human = makeEngine(humanKind, {...opts, multipv: 5, maiaLevel: level}, 'review-human');
        try {
            await human.start();
        } catch (e) {
            note(tr('rv.human_unavailable', 'Human model unavailable ({e}) - the rest of the report is unaffected.', {e: e.message}), true);
            try { human.dispose(); } catch (e2) { /* */ }
            human = null;
        }
    }
    return {opts, engine, engines, human, forClassifier: !!override};
}

// 4-player review: the host replays the PGN4 with the engine's rules, and the SHARED classifier grades
// it, so a blunder here is one in the two-player report and the live strip.
let fourpcReport = null, fourpcPly = 0;
let fourpcText = '';   // the PGN4 that report came from, for the PGN box on a revisit

async function run4pcReview() {
    const M = self.Mephisto4PC;
    if (!M) return note(tr('rv.4pc_missing', 'The 4-player module did not load.'), true);
    const text = ($('rv_pgn')?.value || '').trim();
    if (!text) return note(tr('rv.paste_pgn4', 'Paste a chess.com PGN4 first.'), true);
    running = true; cancel = false;
    // a new run is a new game's report: a failed run B must not leave game A's report under it
    fourpcReport = null; fourpcText = '';
    $('rv_run').disabled = true;
    if ($('rv_stop')) $('rv_stop').disabled = false;
    $('rv_progress_wrap')?.classList.remove('hidden');
    note('');
    // show the section at once: a minute-long native search otherwise looks like an ignored click
    $('rv-4pc')?.classList.remove('hidden');
    if ($('rv4_head')) $('rv4_head').textContent = tr('rv.4pc_replaying', 'Replaying the game with the Tetrarch engine\u2026');
    try {
        // Tetrarch takes a movetime (its depth means something else), so a Depth budget searches the
        // Time budget the row would show.
        const movetime = cfg('rv_limit_kind') === 'depth' ? Math.max(50, storedFor('time'))
                                                          : Math.max(50, +cfg('rv_limit_value') || 1000);
        fourpcReport = await M.runReview(text, {
            movetime,
            isCancelled: () => cancel,
            onProgress: (frac, what) => progress(frac, what),
        });
        fourpcPly = fourpcReport.frames.length - 1;
        fourpcText = text;
        render4pc();
        $('rv-4pc')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    } catch (e) {
        $('rv-4pc')?.classList.add('hidden');   // no report: the section's header still said "Replaying..."
        note(cancel ? stoppedNote() : String(e.message || e), !cancel);
        progress(0, '');   // as onRun's catch: ends the ETA clock
    } finally {
        running = false; cancel = false;
        settleStopNote();
        M.disconnect();   // the host is single-threaded and idle now; do not hold its port open
        // the page can be gone; an unguarded line would throw before the disconnect and hold the host port
        if ($('rv_run')) $('rv_run').disabled = false;
        if ($('rv_stop')) $('rv_stop').disabled = true;
        $('rv_progress_wrap')?.classList.add('hidden');
    }
}

let board4pc = null;

function render4pc() {
    const r = fourpcReport;
    if (!r) return;
    // ended on another options page: the revisit renders it
    if (!$('rv4_head')) return;
    $('rv-4pc')?.classList.remove('hidden');
    const C = self.MephistoClassify || {};
    const who = ['Red', 'Blue', 'Yellow', 'Green'].map(s => r.tags?.[s]).filter(Boolean).join(' · ');
    $('rv4_head').textContent = `${r.variant || 'Teams'} · ${tr('rv.4pc_plies', '{n} plies', {n: r.frames.length - 1})}`
        + (who ? ` · ${who}` : '')
        + (r.terminations?.length ? ` · ${r.terminations.map(t => `${r.seatName?.[t.seat] || t.seat} ${t.reason}`).join(', ')}` : '');

    // the groups (two teams, or four FFA seats) with each one's accuracy and classifier counts
    $('rv4_teams').innerHTML = (r.groupNames || r.teamNames).map((name, t) => {
        const counts = r.counts[t] || {};
        // The 2-player report's text shades: chess.com's bright fills were 1.6-3.4:1 on the light page. Label
        // before count, so no locale needs a plural ("2 blunder").
        const named = (C.CLASS_NOTABLE || []).filter(k => counts[k])
            .map(k => `<span class="rv4-count rv-c-${k}">${esc(classLabel(k))} ${counts[k]}</span>`).join(' · ');
        // FFA has no per-move accuracy: the honest number is how often the seat played the engine's move
        const m = r.matched?.[t];
        const byMatch = r.accuracy[t] == null && m && r.isFfa;
        // one decimal always, as the 2-player cards: side by side, '90%' and '87.3%' read as two precisions
        const headline = r.accuracy[t] != null ? r.accuracy[t].toFixed(1) + '%' : (byMatch ? `${m.hit}/${m.of}` : ' - ');
        return `<div class="rv4-team"><h4>${esc(name)}</h4>`
             + `<div class="rv4-acc">${headline}</div>`
             + `<div class="rv4-sub">${esc(byMatch ? tr('rv.4pc_engine_move', 'engine\'s move') : tr('rv.4pc_accuracy', 'accuracy'))} · ${named || esc(tr('rv.4pc_clean', 'clean'))}</div></div>`;
    }).join('');

    $('rv4_moves').innerHTML = r.moves.map(m => {
        // the 2-player report's rv-c palette, not chess.com's fills: one verdict, one colour on both screens
        const badge = m.klass ? `<span class="rv4-klass rv-c-${m.klass}">${esc(classLabel(m.klass))}</span>` : '';
        const cp = self.Mephisto4PC.scoreText(m.teamCpAfter) ?? '';   // a mate prints #N
        return `<div class="rv4-mv" data-ply="${m.ply + 1}">`
             + `<span class="rv4-seat">${esc(m.seatName)}</span>`
             + `<span class="rv4-tok">${esc(m.token || m.move || '')}</span>${badge}`
             + `<span class="rv4-cp">${cp}</span></div>`;
    }).join('');
    $('rv4_moves').querySelectorAll('.rv4-mv').forEach(el =>
        el.addEventListener('click', () => show4pcPly(+el.dataset.ply)));

    show4pcPly(fourpcPly);
}

// The 4-player board takes its column's width (max 448px), but the renderer sizes its squares only when
// it draws: narrowed with no ply change, the old squares ran out of the column. Redraw on a width change,
// as watchBoardSize does for the 8x8 board. One observer per element: the page is rebuilt on a revisit.
function watch4pcBoardSize() {
    const host = $('rv4_board');
    if (!host || host.__rvResize || typeof ResizeObserver === 'undefined') return;
    let last = Math.round(host.getBoundingClientRect().width);
    host.__rvResize = new ResizeObserver(() => {
        const w = Math.round(host.getBoundingClientRect().width);
        // a detached host (the page was rebuilt) is not the board on screen
        if (!w || Math.abs(w - last) < 3 || !host.isConnected || !board4pc) return;
        last = w;
        board4pc.resize();
    });
    host.__rvResize.observe(host);
}

function show4pcPly(ply) {
    const r = fourpcReport;
    if (!r) return;
    fourpcPly = Math.max(0, Math.min(r.frames.length - 1, ply));
    const f = r.frames[fourpcPly];
    // the panel's own 14x14 renderer, seated at Red: a review has no own seat
    if (!board4pc && self.MephistoBoard4PC) board4pc = new self.MephistoBoard4PC('rv4_board', {seat: 'r'});
    watch4pcBoardSize();
    board4pc?.position(f.fen4);
    const ev = r.evals[fourpcPly] || {};
    const cp = self.Mephisto4PC.scoreText(ev.teamCp);
    $('rv4_ply').textContent = tr('rv.4pc_ply', 'ply {n} of {of}', {n: fourpcPly, of: r.frames.length - 1});
    // FFA scores are the mover's own (paranoid search); Teams scores are one fixed team's. `ev.mover`:
    // after an implied elimination `f.turn` is the stuck seat.
    const side = ev.mover || f.turn;
    $('rv4_evalline').textContent = tr('rv.4pc_to_move', '{seat} to move', {seat: r.seatName[side] || side})
        + (cp == null ? '' : ' · ' + tr('rv.4pc_score_for', '{cp} for {who}',
                                        {cp, who: r.isFfa ? (r.seatName[side] || side) : r.teamNames[0]}))
        // in the move list's PGN4 notation ('Nj1-i3'), not the engine's 'j1i3'
        + (ev.best ? ' · ' + tr('rv.4pc_best', 'best {move}', {move: self.Mephisto4PC.moveToken(f.fen4, ev.best)}) : '');
    $('rv4_moves').querySelectorAll('.rv4-mv').forEach(el =>
        el.classList.toggle('rv4-sel', +el.dataset.ply === fourpcPly));
}

function disposeRig(rig) {
    for (const e of (rig?.engines || [])) { try { e.dispose(); } catch (err) { /* */ } }
    try { rig?.engine?.dispose(); } catch (e) { /* */ }
    try { rig?.human?.dispose(); } catch (e) { /* */ }
    activeEngine = null;
    activeEngines = [];
}

// The opening comes from a bundled table, not the Lichess explorer (401 at its proxy): 3,810
// lichess-org/chess-openings lines (CC0), keyed on the position, so transpositions are named right.
let openingBook = null;

async function loadOpeningBook() {
    if (openingBook) return openingBook;
    try {
        const r = await fetch(chrome.runtime.getURL('src/options/pages/review/openings.json'));
        openingBook = r.ok ? await r.json() : {};
    } catch (e) {
        openingBook = {};
    }
    return openingBook;
}

// The last named position of the game and the ply it left theory, from one walk.
async function lookupOpening(positions) {
    const book = await loadOpeningBook();
    let name = null, plies = 0;
    for (let i = 0; i < positions.length; i++) {
        const hit = book[positions[i].fen.split(' ').slice(0, 4).join(' ')];
        if (hit) { name = hit; plies = i; }
    }
    return {name, plies};
}

function assemble(game, positions, moves, book, opts) {
    // A finished position gets no engine line: score it by the rules, as chess.com does (mate 0 on the
    // mating move). No `mate` field: scoreText reads the distance from the cp, so black's mate is #-0.
    for (const p of positions) {
        if (p.lines?.length) continue;
        if (p.over === 'mate') p.lines = [{cp: p.turn === 'w' ? -Core.MATE_CP : Core.MATE_CP, mate: null, pv: []}];
        else if (p.over === 'draw') p.lines = [{cp: 0, mate: null, pv: []}];
    }
    // A fairy game decided on the board (crazyhouse mate, third check, king on the hill, an exploded
    // king) has no `over`: chess.js does not know those rules. Fairy-Stockfish answers that position
    // with a pv-less depth-0 score, which parseInfo drops, so the deciding move went ungraded and the
    // graph fell to 0. An empty last position is scored from the PGN result instead, as above.
    const last = positions[positions.length - 1];
    if (RV_FAIRY_ONLY.includes(opts.variant) && last && !last.lines?.length) {
        const res = game.result || game.tags?.Result;
        if (res === '1-0' || res === '0-1') last.lines = [{cp: res === '1-0' ? Core.MATE_CP : -Core.MATE_CP, mate: null, pv: []}];
        else if (res === '1/2-1/2') last.lines = [{cp: 0, mate: null, pv: []}];
    }
    for (const m of moves) {
        const before = positions[m.ply];
        const after = positions[m.ply + 1];
        const bestCp = before.lines?.[0]?.cp;
        const afterCp = after.over === 'mate' ? (m.color === 'w' ? Core.MATE_CP : -Core.MATE_CP)
            : after.over === 'draw' ? 0
            : after.lines?.[0]?.cp;
        if (bestCp == null || afterCp == null) continue;

        // Mover-relative: getting the sign wrong makes every black move a blunder.
        const sign = m.color === 'w' ? 1 : -1;
        m.evalBefore = bestCp * sign;
        m.evalAfter = afterCp * sign;
        m.winBefore = Core.winPercent(bestCp * sign);
        m.winAfter = Core.winPercent(afterCp * sign);
        m.cpLoss = Math.max(0, Math.min(LOSS_CAP, m.evalBefore - m.evalAfter));
        m.acc = Core.moveAccuracy(m.winBefore, m.winAfter);
        m.best = before.lines[0].pv[0];
        m.bestLines = before.lines;
        m.depth = before.depth;

        const idx = before.lines.findIndex(l => l.pv[0] === m.uci);
        m.rank = idx >= 0 ? idx + 1 : null;
        // Engine's best vs its second choice: a big gap is where being right is real evidence.
        m.complexity = before.lines.length > 1
            ? Math.abs(before.lines[0].cp - before.lines[1].cp) : null;
        // In win% too, for the time-vs-difficulty correlation: a mate's cp gap (~99,500) alone decided it.
        m.complexityWin = before.lines.length > 1
            ? Math.abs(Core.winPercent(before.lines[0].cp) - Core.winPercent(before.lines[1].cp)) : null;
        // chess.js cannot count Fairy moves, so those variants use the engine's line count
        m.onlyMove = Core.onlyLegalMove(RV_FAIRY_ONLY.includes(opts.variant) ? null : Chess,
                                        opts.variant, before.fen, before.lines, opts.multipv);
        m.isBook = m.ply < book.plies;
        // the engine's second choice: the gap that makes a move Great rather than merely best
        m.secondWin = before.lines.length > 1 ? Core.winPercent(before.lines[1].cp * sign) : null;
        // The PGN rating: weaker players are judged more gently (classify-core.js, RATING_SCALED), the
        // sacrifice gate too. The sacrifice replay runs only where a move could be brilliant.
        const rating = Core.moverRating(game.tags, m.color);
        const lostScaled = Math.max(0, m.winBefore - m.winAfter) * Core.lossScale(rating);
        m.sacrifice = (!m.isBook && !m.onlyMove && m.winBefore - lostScaled >= 50 && m.winBefore < 90 && lostScaled < 2)
            ? Core.sacrificesMaterial(Chess, opts.variant, before.fen, m.uci) : false;
        m.klass = Core.classify({
            winBefore: m.winBefore, winAfter: m.winAfter, rank: m.rank,
            onlyMove: m.onlyMove, isBook: m.isBook, secondWin: m.secondWin, sacrifice: m.sacrifice,
            isRecapture: m.isRecapture, rating,
            // for Miss (MISS_ON_OPPONENT_ERROR); 0 at the first move
            prevLost: Core.prevLoss(moves, m.ply),
            // for Tricky (classify-core.js, TRICKY): replayed only for a Good or Inaccuracy grade
            threats: () => (m.best ? {played: Core.threatsOf(Chess, opts.variant, before.fen, m.uci),
                                      best: Core.threatsOf(Chess, opts.variant, before.fen, m.best)} : null),
            humanRank: m.maiaRank,
        });
    }
    const phases = Core.gamePhases(positions.map(p => p.fen));
    return {
        game, positions, moves, book, opts, phases,
        accuracy: {w: Core.accuracyFor(moves, 'w'), b: Core.accuracyFor(moves, 'b')},
        indicators: {
            w: Core.indicators(moves, 'w', opts.multipv, phases, game.tags),
            b: Core.indicators(moves, 'b', opts.multipv, phases, game.tags),
        },
        counts: {w: countClasses(moves, 'w'), b: countClasses(moves, 'b')},
        engineId: opts.engineId || cfg('rv_engine'),
        humanKind: opts.humanKind ?? cfg('rv_human'),   // the run's model and rating: the dial can move after
        humanLevel: opts.humanLevel,
        at: new Date().toISOString(),
    };
}

function countClasses(moves, color) {
    const out = {};
    for (const k of Core.CLASS_ORDER) out[k] = 0;
    for (const m of moves) if (m.color === color && m.klass) out[m.klass]++;
    return out;
}

// ---- rendering --------------------------------------------------------------------------------

// The table of contents lists only the sections on screen. A section stays display:none until a run
// fills it, and ScrollSpy reads a hidden section's offset as 0, so its link jumped up or nowhere.
// onInit runs this on every class change of a listed section, wherever the code hides or shows it.
function syncToc() {
    for (const a of document.querySelectorAll('#toc a[href^="#rv-"]')) {
        const sec = document.getElementById(a.getAttribute('href').slice(1));
        a.parentElement.classList.toggle('hidden', !sec || sec.classList.contains('hidden'));
    }
}
function watchToc() {
    syncToc();
    const obs = new MutationObserver(syncToc);
    for (const a of document.querySelectorAll('#toc a[href^="#rv-"]')) {
        const sec = document.getElementById(a.getAttribute('href').slice(1));
        if (sec) obs.observe(sec, {attributes: true, attributeFilter: ['class']});
    }
}

// The chess.com classifier build actually INSTALLED; EE_VERSION is only the floor. The report must
// name what searched, or a disagreement with chess.com is undiagnosable.
let eeInstalled = EE_VERSION;
let ccrJson = '';           // the chess.com review's last raw answer
let ccrLastError = '';      // the last chess.com error text, for the "copy error & open ticket" button
let ccrLastDetail = '';     // ...and the technical detail the coded line leaves out, which the ticket needs
let ccrInFlight = false;    // a chess.com review is out: a revisited page's button stays off until it ends

// One-time caution gate before the first chess.com review (the game leaves on the user's own
// session): 10 s before Accept goes live. Accept is remembered (ccr_consent), decline is not.
// A modal <dialog>: the page behind is inert, so Tab stays in the box and Enter on the Run button
// cannot open a second gate whose countdown would race the first; Esc declines.
function ccrConsent() {
    return new Promise((resolve) => {
        if (cfg('ccr_consent')) return resolve(true);
        const modal = $('rv_ccr_consent'), accept = $('rv_ccr_accept'), decline = $('rv_ccr_decline');
        if (!modal || !accept || !decline) return resolve(true);   // no gate in the DOM -> do not block
        let n = 10;
        accept.disabled = true;
        accept.textContent = tr('rv.consent_ok_n', 'Got it ({n})', {n});
        modal.showModal();
        decline.focus();   // the one live button until the countdown ends
        const tick = setInterval(() => {
            n -= 1;
            if (n <= 0) { clearInterval(tick); accept.disabled = false; accept.textContent = tr('rv.consent_ok', 'Got it'); }
            else accept.textContent = tr('rv.consent_ok_n', 'Got it ({n})', {n});
        }, 1000);
        const done = (val) => {
            clearInterval(tick);
            accept.onclick = null; decline.onclick = null; modal.oncancel = null;
            if (modal.open) modal.close();
            resolve(val);
        };
        accept.onclick = () => { setCfg('ccr_consent', true); done(true); };
        decline.onclick = () => done(false);
        modal.oncancel = (e) => { e.preventDefault(); done(false); };   // Esc
    });
}

// ETA = elapsed * (1-frac)/frac, held back until 3% (engine load dominates) and re-based when the
// fraction drops a long way (a NEW run).
const eta = {t0: 0, last: 1};
function etaText(frac) {
    if (frac < eta.last - 0.15 || !eta.t0) eta.t0 = Date.now();
    eta.last = frac;
    if (frac < 0.03 || frac >= 1) return '';
    const s = Math.round((Date.now() - eta.t0) / 1000 * (1 - frac) / frac);
    if (s < 1) return '';
    // a stopwatch, m:ss and h:mm:ss from an hour, as the tablebase download writes it ("~95m 12s" had no hours);
    // the words around it through tr(), they were English in every locale
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
    return ' · ' + tr('rv.eta_left', '~{t} left', {t: h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`});
}

function progress(frac, text) {
    // An empty line ends the run and its clock: otherwise a run stopped at 8% handed its start to the
    // next (5% in, 20 s after a 10-minute gap: ~203 min left for ~6 min).
    if (!text) { eta.t0 = 0; eta.last = 1; }
    $('rv_progress_wrap')?.classList.remove('hidden');
    const bar = $('rv_progress_bar');
    if (bar) bar.style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
    const t = $('rv_progress_text');
    if (t) t.textContent = text ? `${Math.round(frac * 100)}% - ${text}${etaText(frac)}` : '';
}

// A run can end while another options page is up: its unseen note is kept with the report and
// shown once on the revisit.
let lastNote = null;

// A run that ends without its own outcome would leave this on the Game line for good: every run's
// finally settles it.
const stoppingNote = () => tr('rv.stopping', 'Stopping after this position\u2026');
const stoppedNote = () => tr('rv.stopped', 'Stopped.');
function settleStopNote() {
    if ($('rv_pgn_status')?.textContent === stoppingNote()) note(stoppedNote());
}

function note(text, bad) {
    const el = $('rv_pgn_status');
    lastNote = el ? null : {text: text || '', bad: !!bad, report};
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('rv-bad', !!bad);
}

// ...and so do the classifier's (rv_ee_status) and chess.com's (rv_ccr_status) lines, by element id.
// chess.com's comes back with its raw-answer pane and buttons, which its text points at.
const awayStatus = {};
function statusLine(id, text, bad) {
    const el = $(id);
    awayStatus[id] = el ? null : {text: text || '', bad: !!bad, report};
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('rv-bad', !!bad);
}
let ccrPaneAway = null;
function ccrPane(outText, copy, save) {
    const out = $('rv_ccr_out');
    ccrPaneAway = out ? null : [outText, copy, save];
    if (!out) return;
    if (outText != null) out.textContent = outText;
    out.classList.toggle('hidden', outText == null);
    $('rv_ccr_copy')?.classList.toggle('hidden', !copy);
    $('rv_ccr_save')?.classList.toggle('hidden', !save);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

// -0.05..0 reads 0.0, not "-0.0".
function evalLabel(cp) {
    const v = Math.round(cp / 10) / 10;
    return (v === 0 ? 0 : v).toFixed(1);
}

function scoreText(cp, mate) {
    // >= 0: chess.com reports mate 0 on the mating move itself
    if (mate != null) return (mate >= 0 ? '#' : '#-') + Math.abs(mate);
    // no mate field here, but toWhiteCp encodes the distance in the cp
    if (Core.isMateScore(cp)) {
        return (cp > 0 ? '#' : '#-') + (Core.MATE_CP - Math.abs(cp));
    }
    return (cp >= 0 ? '+' : '') + (cp / 100).toFixed(2);
}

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

// ---- FIT HUMANIZE TO A REAL PLAYER --------------------------------------------------------------
// Counting this player's moves per cp-loss band IS the Humanize mix that reproduces them: the
// mix's bands are in the same units. Not a rating. Book and forced moves are excluded: everybody
// plays those, and they inflate the top share for free.
const FIT_ORDER = ['second', 'third', 'fourth', 'inaccuracy', 'mistake', 'blunder'];
function fitHumanize(moves, colour) {
    // the panel's own band edges, so a fitted mix means the same to the code that plays it
    const num = (k, d) => { const v = parseFloat(MephistoConfig.get(k)); return Number.isFinite(v) ? v : d; };
    const edges = {second: num('humanize_cp_second', 40), third: num('humanize_cp_third', 75),
                   fourth: num('humanize_cp_fourth', 110), inaccuracy: num('humanize_cp_inaccuracy', 230),
                   mistake: num('humanize_cp_mistake', 377), blunder: num('humanize_cp_blunder', 600)};
    const counts = {top: 0, second: 0, third: 0, fourth: 0, inaccuracy: 0, mistake: 0, blunder: 0};
    let n = 0;
    for (const m of moves) {
        if (m.color !== colour) continue;
        if (m.klass === 'book' || m.klass === 'forced') continue;
        if (m.cpLoss == null) continue;
        n++;
        // The engine's move is top whatever its cpLoss says: two separate searches drift a rank-1 move a few
        // cp positive, which deflated top and inflated second.
        if (m.rank === 1 || m.cpLoss <= 0) { counts.top++; continue; }
        const band = FIT_ORDER.find((k, j) => m.cpLoss > (j ? edges[FIT_ORDER[j - 1]] : 0) && m.cpLoss <= edges[k]);
        // worse than the blunder band is still a blunder; dropping it flatters the player
        counts[band || 'blunder']++;
    }
    if (!n) return null;
    const pct = {};
    for (const k in counts) pct[k] = Math.round(counts[k] * 1000 / n) / 10;
    return {pct, n};
}

function renderReport() {
    // no Review DOM (ended on another options page): the revisit renders it
    if (!report || !$('rv-report')) return;
    // a chess.com online review revisited: not an engine report
    if (report.ccr) return renderCcrReport(report.ccrStrength);
    $('rv-report').classList.remove('hidden');
    $('rv-indicators').classList.remove('hidden');
    document.querySelector('.rv-graph-wrap')?.classList.remove('hidden');
    $('rv_export').disabled = false;
    // Fit reads cp losses; a report with none would write a 100%-best mix into the panel
    // ...and one from the PGN's evaluations does not know which moves were the engine's first
    $('rv_fit').disabled = !!report.carried || !report.moves.some(m => m.cpLoss != null);
    renderHeader();
    renderCards();
    // the chips first: they share the graph's column, and renderGraph sizes its viewBox to what is left
    renderTurning();
    renderGraph();
    renderTimeCards();
    renderMoves();
    renderIndicators();
    renderHumanReport();
    renderStrength();
    ensureBoard();
    showPly(report.moves.length);
}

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

// The PGN TimeControl as players say it: seconds "180+2" reads 3+2, chess.com's daily "1/259200" reads
// 3 days per move; "-" (correspondence) and "?" say nothing. Anything else (a multi-period
// "40/7200:3600") stays as written.
function formatTimeControl(tc) {
    const s = String(tc ?? '').trim();
    if (!s || s === '-' || s === '?') return '';
    const live = /^(\d+)(?:\+(\d+))?$/.exec(s);
    if (live) return `${+(live[1] / 60).toFixed(2)}+${live[2] || 0}`;
    const daily = /^1\/(\d+)$/.exec(s);
    const days = daily ? +daily[1] / 86400 : 0;
    if (days === 1) return tr('rv.tc_day', '1 day per move');
    if (days > 1 && Number.isInteger(days)) return tr('rv.tc_days', '{n} days per move', {n: days});
    return s;
}

function renderHeader() {
    const t = report.game.tags;
    const bits = [];
    if (t.Event) bits.push(esc(t.Event));
    // "????.??.??" formats to nothing: no empty slot between two dots
    const date = Core.formatDate(t.Date);
    if (date) bits.push(esc(date));
    const tc = formatTimeControl(t.TimeControl);
    if (tc) bits.push(esc(tc));
    // ECO, name, and the first move past the last position the table names
    if (report.book.name) {
        const exit = Core.bookExit(report.moves, report.book);
        bits.push(esc(report.book.name) + (exit ? esc(tr('rv.left_theory', ', left theory with {move}', {move: moveLabel(exit)})) : ''));
    }
    if (report.ccr) {
        bits.push(`chess.com Game Review${report.ccrStrength ? ` - ${esc(report.ccrStrength)}` : ''}`);
    } else {
        // engineName is set when chess.com's own Stockfish searched, not ours
        const eng = ENGINES.find(e => e.id === report.engineId);
        const budget = report.opts.limitKind === 'depth'
            ? tr('rv.hdr_depth', 'depth {n}', {n: report.opts.limitValue})
            // stored in ms, but the Budget box beside it edits seconds: 1500 reads "1.5 s/move" there too
            : tr('rv.hdr_ms', '{n} s/move', {n: +(report.opts.limitValue / 1000).toFixed(2)});
        const name = report.opts.engineName || (eng ? eng.label : report.engineId);
        const pool = report.opts.workers > 1 ? tr('rv.hdr_engines', ', {n} engines', {n: report.opts.workers}) : '';
        bits.push(`${esc(name)}, ${esc(budget)}, ${esc(report.opts.multipv === 1 ? tr('rv.hdr_line_one', '1 line') : tr('rv.hdr_lines', '{n} lines', {n: report.opts.multipv}))}${esc(pool)}`);
        const c = report.carried;
        if (c) bits.push(esc(tr('rv.hdr_carried', 'evaluations from the PGN{depth}, the engine searched {n} of {of} positions',
            {depth: c.known ? ` (${tr('rv.hdr_depth', 'depth {n}', {n: c.min === c.max ? c.min : `${c.min}-${c.max}`})})` : '', n: c.searched, of: c.of})));
    }
    // the classifier's verdict on the game sits under the names, not in the scrolling status
    const summary = report.ee?.summary || report.ccrSummary || report.prose?.summary || '';
    $('rv_header').innerHTML =
        `<div class="rv-vs">${esc(playerLine('w'))} &ndash; ${esc(playerLine('b'))}`
        + ` &nbsp;${esc(report.game.result)}</div>`
        + `<div class="rv-meta">${bits.join(' · ')}</div>`
        + (summary ? `<div class="rv-gamenote">\u201c${esc(summary)}\u201d</div>` : '')
        // The prose is chess.com's coach and every number is ours: say so, with how often they disagreed.
        + (report.prose
            ? `<div class="rv-meta">${esc(report.prose.error
                ? tr('rv.no_commentary', 'No commentary: {error}', {error: report.prose.error})
                : tr('rv.commentary_by', 'Commentary by chess.com\u2019s coach v{v} on our own analysis - {got} of {of} moves',
                     {v: String(report.prose.version || '?'), got: report.prose.got, of: report.prose.of})
                  + (report.prose.disagreed
                      ? tr('rv.commentary_disagreed', ', and it graded {n} differently from us', {n: report.prose.disagreed})
                      : tr('rv.commentary_agreed', ', agreeing with our grades throughout')))}</div>`
            : '');
}

function renderCards() {
    const card = (color) => {
        const acc = report.accuracy[color];
        const ind = report.indicators[color];
        const counts = report.counts[color];
        const rows = Core.CLASS_ORDER
            .filter(k => counts[k])
            .map(k => `<div class="rv-kv rv-c-${k}"${CLASS_TIP[k] ? ` title="${esc(CLASS_TIP[k]())}"` : ''}><span>${classIcon(k)}<b>${esc(classLabel(k))}</b></span><span>${counts[k]}</span></div>`)
            .join('');
        const ph = Core.phaseAccuracy(report.moves, color, report.phases);
        const phases = Object.values(ph).some(x => x.acc != null)
            ? `<div class="rv-phases">${['opening', 'middlegame', 'endgame'].map(k => [k, phaseLabel(k)]).map(([k, lab]) =>
                `<span title="${esc(ph[k].n === 1 ? tr('rv.phase_move_one', '{phase}: 1 move', {phase: lab})
                    : tr('rv.phase_moves', '{phase}: {n} moves', {phase: lab, n: ph[k].n}))}"><i>${esc(lab)}</i>`
                + `<b>${ph[k].acc == null ? '-' : ph[k].acc.toFixed(0) + '%'}</b></span>`).join('')}</div>`
            : '';
        return `<div class="rv-card">
            <h4>${esc(playerLine(color))}</h4>
            <div class="rv-big">${acc == null ? ' - ' : acc.toFixed(1) + '%'}</div>
            <div class="rv-sub">${esc(ind.moves === 1 ? tr('rv.card_accuracy_one', 'accuracy over 1 move')
                : tr('rv.card_accuracy', 'accuracy over {n} moves', {n: ind.moves}))}</div>
            ${phases}
            <div style="margin-top:10px">${rows}</div>
            ${ind.acpl == null ? '' : `<div class="rv-kv" style="margin-top:8px"><span>${esc(tr('rv.card_acpl', 'Avg. centipawn loss'))}</span><span>${ind.acpl}</span></div>`}
            ${ind.top1 == null ? '' : `<div class="rv-kv"><span>${esc(tr('rv.card_top1', 'Engine\'s first choice'))}</span><span>${(ind.top1 * 100).toFixed(0)}%</span></div>`}
            ${ind.secMedian == null ? '' : `<div class="rv-kv"><span>${esc(tr('rv.card_think', 'Median think time'))}</span><span>${fmtThink(ind.secMedian, 1)}</span></div>`}
        </div>`;
    };
    $('rv_cards').innerHTML = card('w') + card('b');
}

// The five biggest win% swings, in game order (Core.keyMoments), the turning point outlined. A quiet
// game with no 10-point swing says nothing. Each chip jumps the board to its move.
function renderTurning() {
    const el = $('rv_turning');
    if (!el) return;
    const keys = Core.keyMoments(report.moves, 5);
    el.classList.toggle('hidden', !keys.length);
    if (!keys.length) { el.innerHTML = ''; return; }
    el.innerHTML = `<span class="rv-keys-h">${esc(tr('rv.key_moments', 'Key moments'))}</span>` + keys.map(k => {
        const kl = shownClass(k.m);
        const tip = tr('rv.key_tip', '{move} {grade}: White {a}% to {b}%',
            {move: moveLabel(k.m), grade: shownLabel(kl), a: Math.round(k.wBefore), b: Math.round(k.wAfter)})
            + (k.turning ? tr('rv.key_turned', ' - the game turned here') : '') + (k.m.reach ? `. ${reachLabel(k.m)}` : '');
        const chip = `<button type="button" class="rv-key rv-c-${kl}${k.turning ? ' rv-key-turn' : ''}" data-ply="${k.ply}" title="${esc(tip)}">`
            + `${classIcon(kl)}<b>${esc(moveLabel(k.m))}</b>`
            + `<span class="rv-key-sw">${Math.round(k.wBefore)}\u2192${Math.round(k.wAfter)}%</span></button>`;
        return !canRetry(k.m) ? chip : `<span class="rv-key-g">${chip}<button type="button" class="rv-key-retry rv-c-${kl}" `
            + `data-ply="${k.ply}" title="${esc(tr('rv.tip.retry', 'Go back to the position before this move and play your own'))}">\u21bb</button></span>`;
    }).join('');
    el.querySelectorAll('.rv-key').forEach(btn => btn.addEventListener('click', () => showPly(+btn.dataset.ply + 1)));
    el.querySelectorAll('.rv-key-retry').forEach(btn => btn.addEventListener('click', () => startRetry(+btn.dataset.ply)));
}

// Previous / next Inaccuracy or worse: only the fetched player's moves when the game is theirs.
function mistakeSide() {
    return report?.game ? Core.reviewSide(report.game.tags, $('rv_user')?.value) : null;
}
// Findable only: the two buttons stop where the human model at the player's rating finds a good move
let findableOnly = false;
const findable = () => Core.mistakeStops(report?.moves || [], mistakeSide(), true);
const mistakePlies = () => (findableOnly && findable().length ? findable() : Core.mistakeStops(report?.moves || [], mistakeSide()));
function stepMistake(dir) {
    if (!report) return;
    const to = Core.stepToStop(mistakePlies(), cursor, dir);
    if (to != null) showPly(to);
}
function syncMistakeNav() {
    const prev = $('rv_prev_mistake'), next = $('rv_next_mistake');
    if (!prev || !next) return;
    const stops = mistakePlies(), only = $('rv_findable');
    if (only) {
        only.classList.toggle('hidden', !findable().length);   // no estimate, or none to stop at
        only.setAttribute('aria-pressed', String(findableOnly));
    }
    prev.disabled = Core.stepToStop(stops, cursor, -1) == null;
    next.disabled = Core.stepToStop(stops, cursor, 1) == null;
}

// ---- retry a mistake -----------------------------------------------------------------------------
// From a Mistake, Miss or Blunder the board goes back and takes a move, which review-judge.js grades.
// Nothing is revealed before the move; any navigation leaves it.
let retry = null;        // {ply, m, fen, attempt: null | {uci, san, fenAfter, grade, pending}}
const retryJudge = self.MephistoReviewJudge.createJudge();

function canRetry(m) {
    return !!(m && report && !report.ccr && reportVariant() === 'chess'
        && Core.RETRY_CLASSES.includes(m.klass)
        && report.positions[m.ply]?.lines?.[0]?.pv?.length);
}

function retryBoard() {
    try { return new Chess('chess', retry.fen); } catch (e) { return null; }
}
function retryTargets(from) {
    if (!retry || retry.attempt) return [];
    try { return retryBoard().moves({square: from, verbose: true}).map(x => x.to); } catch (e) { return []; }
}
function retryPromotes(from, to) {
    if (!retry || retry.attempt || !retryTargets(from).includes(to)) return null;
    const piece = retryBoard()?.get(from);
    if (!piece || piece.type !== 'p') return null;
    return (piece.color === 'w' && to[1] === '8') || (piece.color === 'b' && to[1] === '1') ? piece.color : null;
}

function startRetry(ply) {
    const m = report?.moves?.[ply];
    if (!canRetry(m)) return;
    endRetry();
    retry = {ply, m, fen: report.positions[ply].fen, attempt: null};
    ensureBoard(true);
    paintRetry();
}

// The Retry board as it stands: the position before the move, or the one after the attempt.
function paintRetry() {
    cursor = retry.ply;
    board?.position(retry.attempt?.fenAfter || retry.fen);
    renderRetry();
    setGraphCursor();
    syncMistakeNav();
    document.querySelectorAll('.rv-mcell.rv-sel').forEach(el => el.classList.remove('rv-sel'));
    document.querySelector(`.rv-mcell[data-ply="${retry.ply}"]`)?.classList.add('rv-sel');
}

function endRetry(rebuild = true) {
    retryJudge.stop();
    const was = retry;
    retry = null;
    if (was && rebuild) ensureBoard();
}

function retryAgain() {
    if (!retry) return;
    // a search still out is abandoned, not awaited: its engine goes and the next attempt starts one
    if (retry.attempt?.pending) retryJudge.stop();
    retry.attempt = null;
    board?.position(retry.fen);
    renderRetry();
}

// What the move is judged against, off the open report.
function retryQuestion() {
    const {ply, m, fen} = retry, prev = report.moves[ply - 1];
    return {fen, color: m.color, lines: report.positions[ply].lines, uci: m.uci, after: report.positions[ply + 1]?.lines?.[0]?.cp,
        rating: Core.moverRating(report.game?.tags, m.color), prevLost: Core.prevLoss(report.moves, ply),
        prevCapture: prev?.captured ? prev.to : null, engineId: report.engineId, opts: report.opts};
}

function retryMove(from, to, promotion) {
    if (!retry || retry.attempt) return false;
    const chess = retryBoard();
    const mv = chess && tryMove(chess, {from, to, promotion: promotion || 'q'});
    if (!mv) return false;
    const {grade, later} = retryJudge.judge(retryQuestion(), mv, chess);
    const attempt = retry.attempt = {uci: mv.lan || (mv.from + mv.to + (mv.promotion || '')), san: mv.san, fenAfter: chess.fen(),
        grade: grade || null, pending: !!later};
    board?.position(attempt.fenAfter);
    renderRetry();
    later?.then(g => {
        if (g === undefined || retry?.attempt !== attempt) return;
        attempt.pending = false;
        attempt.grade = g;
        renderRetry();
    });
    return true;
}

// What an attempt came to, in parts. `m`: the mistake {fen, color, uci, winAfter}; `label`: the numbered attempt.
function attemptBits(m, attempt, label) {
    const g = attempt.grade, w = m.color === 'w';
    if (attempt.pending) return [`<b>${esc(label)}</b>`, esc(tr('rv.retry_checking', 'the engine is checking it\u2026'))];
    if (!g) return [`<b>${esc(label)}</b>`, `<span class="rv-c-ungraded"><span class="rv-klass">${esc(shownLabel(UNGRADED))}</span></span>`,
                    esc(tr('rv.retry_no_score', 'the engine gave no score for it'))];
    const n = Math.round(g.winAfter);
    const bits = [`<span class="rv-c-${g.klass}"><span class="rv-klass">${shownLabel(g.klass)}</span></span> <b>${esc(label)}</b>`,
                  esc(w ? tr('rv.retry_win_w', 'White\'s win chance {n}%', {n}) : tr('rv.retry_win_b', 'Black\'s win chance {n}%', {n}))];
    if (attempt.uci === m.uci) bits.push(esc(tr('rv.retry_game_move', 'the move from the game')));
    else if (m.winAfter != null) bits.push(esc(tr('rv.retry_game_left', 'the game move left {n}%', {n: Math.round(m.winAfter)})));
    if (g.rank === 1) bits.push(esc(tr('rv.retry_first', 'the engine\'s first choice')));
    else if (g.best) bits.push(esc(tr('rv.retry_engine_played', 'the engine played {move}', {move: uciToSan(m.fen, g.best, 'chess')})));
    return bits;
}

// Translated, unlike the rest of the report's prose: the heading and buttons on this one line are,
// and an English sentence between translated buttons reads as two languages in one line.
function renderRetry() {
    if (!retry) return;
    // a search that answers after the user left for another options page: nothing to draw into
    if (!$('rv_lines')) { endRetry(false); return; }
    const {m, attempt} = retry;
    const before = report.positions[retry.ply];
    const w = m.color === 'w';
    const btn = (id, key, dflt) => `<button type="button" class="set-btn rv-retry-btn" id="${id}">${esc(tr(key, dflt))}</button>`;
    // {move} stays a placeholder through tr() and esc(), then takes the bold move in the translator's word order
    const withMove = (text, label) => esc(text).split('{move}').join(`<b>${esc(label)}</b>`);
    const el = $('rv_move_detail');
    let html = `<span class="rv-retry-h">${esc(tr('rv.retry', 'Retry'))}</span> `;
    if (!attempt) {
        html += withMove(w ? tr('rv.retry_find_w', 'Find a better move than {move} for White. Play it on the board.')
                           : tr('rv.retry_find_b', 'Find a better move than {move} for Black. Play it on the board.'), moveLabel(m))
            + ` ${btn('rv_retry_back', 'rv.back_to_game', 'Back to the game')}`;
    } else {
        // numbered from the start FEN: a game set up at move 30 must not label the attempt "1."
        const label = moveLabel({ply: m.ply, san: attempt.san});
        html += attemptBits({...m, fen: retry.fen}, attempt, label).join(' · ') + ` ${btn('rv_retry_again', 'rv.try_again', 'Try again')} ${btn('rv_retry_back', 'rv.back_to_game', 'Back to the game')}`;
    }
    if (el) el.innerHTML = html;
    $('rv_retry_again')?.addEventListener('click', retryAgain);
    $('rv_retry_back')?.addEventListener('click', () => showPly(retry.ply + 1));
    // the engine's lines are the answer: shown once the attempt is graded, not before
    const reveal = attempt && !attempt.pending;
    $('rv_lines').innerHTML = !reveal ? '' : (before.lines || []).slice(0, report.opts.multipv).map(l => lineHtml(retry.fen, l)).join('');
    drawArrows({lines: reveal && attempt.grade?.best ? [before.lines[0]] : []},
               attempt ? {uci: attempt.uci, klass: attempt.grade?.klass || null} : null);
    renderEvalBar(reveal && attempt.grade ? {lines: [{cp: attempt.grade.cp}]} : before);
}

// How the clock was spent per player: steady, spiky or flat say different things, and the median
// cannot. Ten roughly logarithmic buckets (five piled blitz into the first two): think time is many
// moves under a second and a long tail past a minute. Minutes are "min": "m" is the metre.
// One spelling for a think time wherever the report shows one: the strip read a 90 s move "1.5 min"
// beside "Longest think 90s", and a decimal minute is easily read as 1:50.
function fmtThink(sec, digits = 0) {
    if (sec < 59.5) return sec.toFixed(digits) + 's';
    const r = Math.round(sec);
    return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')} min`;
}

const TIME_BUCKETS = [[1, '≤1s'], [2, '1–2s'], [3, '2–3s'], [5, '3–5s'], [8, '5–8s'],
                      [15, '8–15s'], [30, '15–30s'], [60, '30–60s'], [120, '1–2 min'], [Infinity, '>2 min']];
function renderTimeCards() {
    const wrap = $('rv_time_wrap'), host = $('rv_time_cards');
    if (!wrap || !host) return;
    const timed = report.moves.filter(m => m.seconds != null);
    wrap.classList.toggle('hidden', timed.length < 6);   // a handful of clocks is not a shape
    if (timed.length < 6) return;
    const card = (color) => {
        const secs = timed.filter(m => m.color === color).map(m => m.seconds);
        if (!secs.length) return '';
        const counts = TIME_BUCKETS.map(() => 0);
        for (const sec of secs) counts[TIME_BUCKETS.findIndex(([cap]) => sec <= cap)]++;
        const top = Math.max(...counts) || 1;
        const bars = counts.map((n, i) => `<span class="rv-str-bar" title="${TIME_BUCKETS[i][1]}: ${n} move${n === 1 ? '' : 's'}">`
            + `<i style="height:${Math.max(3, Math.round(n / top * 100))}%"></i></span>`).join('');
        // ten labels do not fit: label alternate buckets, the hover title carries the rest
        const labels = TIME_BUCKETS.map(([, lab], i) =>
            `<span>${i % 2 === 0 ? lab : ''}</span>`).join('');
        return `<div class="rv-card">
            <h4>${esc(playerName(color))} - clock</h4>
            <div class="rv-str-curve">${bars}</div>
            <div class="rv-time-labels">${labels}</div>
            <div class="rv-kv" style="margin-top:8px"><span>Longest think</span><span>${fmtThink(Math.max(...secs))}</span></div>
        </div>`;
    };
    host.innerHTML = card('w') + card('b');
}

// The eval graph, clamped so one mate cannot flatten the rest; a click jumps the board there.
function renderGraph() {
    const host = $('rv_graph');
    // The clock strip shares the column: shown before the graph is measured, or the viewBox keeps the
    // height the strip then takes and preserveAspectRatio="none" squashes the graph (~100px of ~250).
    $('rv_clock')?.classList.toggle('hidden', !clockMoves().length);
    const r = host.getBoundingClientRect();
    const svg = buildGraphSvg(true, {w: r.width, h: r.height});
    if (!svg) return;
    host.innerHTML = svg;
    const el = host.querySelector('svg');
    if (!renderGraph.onResize) {
        let t;
        // only while the review page is shown: bound once on `window`, it threw on other routes
        renderGraph.onResize = () => { clearTimeout(t); t = setTimeout(() => { if (report && $('rv_graph')) { renderGraph(); setGraphCursor(); } }, 150); };
        addEventListener('resize', renderGraph.onResize);
    }
    el.addEventListener('click', (e) => showPly(plyAtClick(el, e)));
    renderClock();
}

function plyAtClick(el, e) {
    const r = el.getBoundingClientRect();
    return Math.round(((e.clientX - r.left) / r.width) * (report.positions.length - 1));
}

// The seconds each move took (fillThinkTime), on the eval graph's x axis: White's bars rise, Black's
// hang, square-root scaled so one long think does not flatten the rest. Inaccuracy or worse wears its
// colour, so time trouble lines up with the errors. No clocks, no strip.
const clockMoves = () => report.ccr ? [] : report.moves.filter(m => Number.isFinite(m.seconds));
function renderClock() {
    const host = $('rv_clock');
    if (!host) return;
    const timed = clockMoves();
    host.classList.toggle('hidden', !timed.length);
    if (!timed.length) { host.innerHTML = ''; return; }
    const r = host.getBoundingClientRect();
    host.innerHTML = buildClockSvg({w: r.width, h: r.height});
    const el = host.querySelector('svg');
    el?.addEventListener('click', (e) => showPly(plyAtClick(el, e)));
}

function buildClockSvg(box) {
    const W = Math.round(box?.w) || 1000, H = Math.round(box?.h) || 56, MID = H / 2;
    const n = report.positions.length;
    const x = (i) => (n <= 1) ? 0 : (i / (n - 1)) * W;
    const timed = report.moves.filter(m => Number.isFinite(m.seconds));
    const top = Math.max(1, ...timed.map(m => m.seconds));
    const bw = Math.max(1.5, Math.min(8, W / Math.max(1, n - 1) * 0.7));
    const bars = timed.map(m => {
        const h = Math.max(1, Math.sqrt(m.seconds / top) * (MID - 3));
        const k = shownClass(m);
        return `<rect x="${(x(m.ply + 1) - bw / 2).toFixed(1)}" y="${(m.color === 'w' ? MID - h : MID).toFixed(1)}" `
            + `width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1" `
            + (Core.STOP_CLASSES.includes(k) ? `class="rv-c-${k}" fill="var(--rv-c)"` : `fill="var(--mp-mute)" opacity="0.55"`)
            + `><title>${esc(moveLabel(m))} ${fmtThink(m.seconds, 1)}</title></rect>`;
    }).join('');
    const font = 'font-family="-apple-system, system-ui, sans-serif" font-size="10.5" fill="var(--mp-mute)"';
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <rect x="0" y="0" width="${W}" height="${H}" fill="var(--mp-raised)"/>
        <line x1="0" y1="${MID}" x2="${W}" y2="${MID}" stroke="var(--mp-line)" stroke-width="1"/>
        ${bars}
        <text x="4" y="11" ${font}>${esc(tr('rv.time_per_move', 'Time per move'))}</text>
        <text x="${W - 4}" y="11" text-anchor="end" ${font}>${fmtThink(top)}</text>
        <line id="rv_clock_cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--mp-on)" stroke-width="2"/>
    </svg>`;
}

// Phase labels are translated, so their width is measured, not assumed ("middlegame" is ~62 px at
// 11 px, its Japanese name about half). Off the DOM a per-character estimate stands in.
let phaseLabelCtx = null;
function svgTextWidth(s, px) {
    try {
        phaseLabelCtx ??= document.createElement('canvas').getContext('2d');
        phaseLabelCtx.font = `${px}px -apple-system, system-ui, sans-serif`;
        return phaseLabelCtx.measureText(s).width;
    } catch { return [...s].reduce((w, ch) => w + (ch.charCodeAt(0) >= 0x2e80 ? px : px * 0.6), 0); }
}

// `live` uses the page's CSS variables and a cursor (the export takes it too: it inlines the page's CSS
// and drops the cursor); otherwise literal light-theme colours.
function buildGraphSvg(live, box) {
    // 1:1 with its panel: with preserveAspectRatio="none" any viewBox mismatch IS a distortion (1000x150
    // in the 510x210 panel halved x and stretched y 1.4). The export draws on EXPORT_GRAPH and scales it evenly.
    const W = Math.round(box?.w) || 1000, H = Math.round(box?.h) || 150, MID = H / 2;
    const pts = report.positions.map(p => p.lines?.[0]?.cp ?? 0);
    if (!pts.length) return '';
    const col = live
        ? {up: 'var(--mp-hair)', down: 'var(--mp-line)', ink: 'var(--mp-text)', mid: 'var(--mp-mute)', bg: 'var(--mp-bg)'}
        : {up: '#eceef0', down: '#dcdfe3', ink: '#14171a', mid: '#8b9198', bg: '#ffffff'};
    // logistic: +1 vs +2 pawns matters, +8 vs +9 does not
    const y = (cp) => MID - MID * 0.94 * Math.tanh(Core.clamp(cp, -2500, 2500) / 400);
    const x = (i) => (pts.length === 1) ? 0 : (i / (pts.length - 1)) * W;
    const line = pts.map((cp, i) => `${x(i).toFixed(1)},${y(cp).toFixed(1)}`).join(' ');
    // Tricky too: like the errors, a move worth finding on the curve
    const blunderMarks = report.moves
        .filter(m => m.klass === 'blunder' || m.klass === 'mistake' || m.klass === 'tricky')
        .map(m => `<circle cx="${x(m.ply + 1).toFixed(1)}" cy="${y(report.positions[m.ply + 1].lines?.[0]?.cp ?? 0).toFixed(1)}"
                    r="5" fill="${live ? 'var(--rv-c)' : CLASS_COLOUR[m.klass]}" stroke="${col.bg}" stroke-width="1.5"
                    ${live ? `class="rv-c-${m.klass}"` : ''}><title>${esc(moveLabel(m))} ${esc(classLabel(m.klass))}</title></circle>`)
        .join('');
    // phases on lichess's own divider, as lines: fill already means "who is better"
    const ph = report.phases || {};
    const marks = [[ph.mid, phaseLabel('middlegame')], [ph.end, phaseLabel('endgame')]].filter(([ply]) => ply != null).map(([ply, label]) => {
        const px = x(Math.min(ply, pts.length - 1)), w = svgTextWidth(label, 11);
        // right of its divider, slid back inside near the right edge: an endgame in the last ~50 px was cut off
        return {px, label, tx: Math.max(2, Math.min(px + 6, W - 4 - w)), w};
    });
    // A middlegame label that would run into the endgame's is left out (its divider stays): ten plies
    // apart in an 80-ply game on the ~480 px graph printed one word over the other.
    const phaseSvg = marks.map((m, i) => `<line x1="${m.px.toFixed(1)}" y1="0" x2="${m.px.toFixed(1)}" y2="${H}" `
            + `stroke="${col.mid}" stroke-width="1" stroke-dasharray="4 4" opacity="0.85"/>`
            + (marks[i + 1] && m.tx + m.w + 6 > marks[i + 1].tx ? ''
                // a halo in the page colour: over the advantage fill of a decided game grey on near-black
                // was ~1.3:1 (light theme), ~1.8:1 on near-white (dark); against the halo it is the 5:1 of the page
                : `<text x="${m.tx.toFixed(1)}" y="13" fill="${col.mid}" font-size="11" `
                + `stroke="${col.bg}" stroke-width="3" stroke-linejoin="round" paint-order="stroke" `
                + `font-family="-apple-system, system-ui, sans-serif">${esc(m.label)}</text>`)).join('');

    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <rect x="0" y="0" width="${W}" height="${MID}" fill="${col.up}"/>
        <rect x="0" y="${MID}" width="${W}" height="${MID}" fill="${col.down}"/>
        <polygon points="0,${MID} ${line} ${W},${MID}" fill="${col.ink}" opacity="0.72"/>
        <polyline points="${line}" fill="none" stroke="${col.ink}" stroke-width="1.5" opacity="0.9"/>
        <line x1="0" y1="${MID}" x2="${W}" y2="${MID}" stroke="${col.mid}" stroke-width="1" opacity="0.5"/>
        ${phaseSvg}
        ${live ? `<line id="rv_graph_cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--mp-on)" stroke-width="2"/>` : ''}
        ${blunderMarks}
    </svg>`;
}

// The width comes off the viewBox: the panel's pixel width, not a fixed 1000.
function setGraphCursor() {
    if (!report) return;
    for (const id of ['rv_graph_cursor', 'rv_clock_cursor']) {
        const line = $(id);
        if (!line) continue;
        const W = +(line.ownerSVGElement?.getAttribute('viewBox') || '0 0 1000 150').split(' ')[2];
        const x = (cursor / Math.max(1, report.positions.length - 1)) * W;
        line.setAttribute('x1', x); line.setAttribute('x2', x);
    }
}

// Numbered from the game's start FEN (Core.plyMove), not ply 0 = 1. White: Black-first or move-30
// starts would land in the wrong column.
function moveLabel(m) {
    const {num, white} = Core.plyMove(report.positions[0]?.fen, m.ply);
    return `${num}${white ? '.' : '...'} ${m.san}`;
}

function renderMoves() {
    const rows = [];
    const fen = report.positions[0]?.fen;
    // a Black-first game opens on a row with an empty White cell (moves[-1] is undefined)
    for (let i = Core.plyMove(fen, 0).white ? 0 : -1; i < report.moves.length; i += 2) {
        rows.push(`<div class="rv-mrow"><div class="rv-mnum">${Core.plyMove(fen, i + 1).num}</div>`
            + moveCell(report.moves[i]) + moveCell(report.moves[i + 1]) + '</div>');
    }
    const el = $('rv_moves');
    el.innerHTML = rows.join('');
    // delegated and bound once: innerHTML replaces the rows, not the container
    if (!el.dataset.bound) {
        el.dataset.bound = '1';
        el.addEventListener('click', (e) => {
            const cell = e.target.closest('.rv-mcell[data-ply]');
            if (cell) showPly(+cell.dataset.ply + 1);
        });
    }
}

// chess.com's coach grade for a move, when it differs from ours, and only when Explain the moves ran
// on THIS report. Ours stays the primary grade everywhere.
function coachGrade(m) {
    if (!m || !m.classAlt || m.classAlt === m.klass || !CLASS_LABEL[m.classAlt]) return null;
    return (report?.prose && !report.prose.error) ? m.classAlt : null;
}

function moveCell(m) {
    if (!m) return '<div class="rv-mcell"></div>';
    const k = shownClass(m);
    const alt = coachGrade(m);
    // White's perspective like every number on the page: a black mistake reads +N.
    const swing = (m.cpLoss == null || m.cpLoss < 1) ? null : Math.round(m.cpLoss) * (m.color === 'w' ? -1 : 1);
    // an ASCII hyphen, as evalLabel and scoreText print every other negative number on the page
    const loss = swing == null ? '' : (swing > 0 ? `+${swing}` : `-${Math.abs(swing)}`);
    // the bare number carries no unit and reads as a gain for a Black mistake: the tooltip says both
    const title = shownLabel(k) + (alt ? ` - ${tr('rv.coach_grade', 'chess.com\'s coach:')} ${classLabel(alt)}` : '')
        + (loss ? ` - ${tr('rv.loss_tip', 'lost {n} centipawns, {s} from White\'s view', {n: lossNum(m), s: loss})}` : '');
    return `<div class="rv-mcell rv-c-${k}${alt ? ' rv-alt' : ''}" data-ply="${m.ply}" title="${esc(title)}">
        ${classIcon(k)}<span class="rv-san">${esc(m.san)}</span>
        <span class="rv-loss">${loss}</span></div>`;
}

function renderIndicators() {
    // printed from the list the levels come from, so caption and labels cannot disagree
    $('rv_levels').innerHTML = Core.LEVELS.map(l =>
        `<div class="rv-lvl"><span class="rv-ev-flag rv-ev-${l.key}">${esc(l.label)}</span>`
        + `<span>${esc(l.what)}</span></div>`).join('');
    const col = (color) => {
        const ind = report.indicators[color];
        const evid = Core.evidence(ind, {});
        const est = Core.estimate(evid, ind);
        const items = evid.map(e => `<div class="rv-ev">
            <span class="rv-ev-flag rv-ev-${e.level}">${e.level}</span>${esc(e.text)}
            <span class="rv-ev-note">${esc(e.note)}</span></div>`).join('');
        // the estimate first: eleven numbers with no summary just move the summarising to the reader
        const head = `<div class="rv-est rv-ev-${est.level}">
            <span class="rv-ev-flag rv-ev-${est.level}">${esc(est.level)}</span>
            <b>Overall estimate</b>
            <span class="rv-est-text">${esc(est.text)}</span></div>`;
        return `<div class="rv-ind-col"><h4>${esc(playerName(color))}</h4>${head}`
            + `${items || '<div class="rv-ev">Not enough data.</div>'}</div>`;
    };
    $('rv_indicators').innerHTML = col('w') + col('b');
}

// The best-fitting rating with its support interval as the headline's equal: a peak alone claims
// a precision twenty-odd moves do not carry.
function renderStrength() {
    const sec = $('rv-strength');
    if (!sec) return;
    const st = report?.strength;
    const on = !!(st && (st.w || st.b));
    sec.classList.toggle('hidden', !on);
    if (!on) return;

    const model = humanLabel(st.kind);
    const swapped = st.asked && st.asked !== st.kind
        ? `${esc(humanLabel(st.asked))} has no rating dial, so this estimate uses ${esc(model)}. ` : '';
    $('rv_strength_note').innerHTML = swapped
      + `Each rating the ${esc(model)} model has was asked what it would play in every position where there `
      + `was a real choice - book moves and forced moves are left out, because everyone plays those the same `
      + `way. The rating shown is the one that was least surprised by what actually happened. `
      + `<b>This is a strength estimate, not a fair-play measurement</b>: a player using an engine reads as `
      + `STRONGER here, not as suspicious, and one game is a small sample however it is counted.`;

    const card = (color, s) => {
        if (!s) return '';
        const spread = s.low === s.high ? `${s.low}` : `${s.low}–${s.high}`;
        // the curve: a sharp peak and a flat line give the same headline
        const max = Math.max(...s.curve.map(r => r.ll));
        const min = Math.min(...s.curve.map(r => r.ll));
        const bars = s.curve.map(r => {
            const h = max === min ? 100 : Math.round(((r.ll - min) / (max - min)) * 100);
            // the per-move geometric mean, not the summed log-likelihood: "1500: -45.3" said nothing.
            // Same order as the bars (n is shared), and on the scale of the evidence rows below.
            const avg = Math.exp(r.ll / s.n) * 100;
            const title = tr('rv.str_bar_title', 'At {band}, a move played got {pct}% on average', {band: r.band, pct: avg.toFixed(avg < 10 ? 1 : 0)});
            return `<span class="rv-str-bar" title="${esc(title)}">`
                 + `<i style="height:${Math.max(3, h)}%"></i></span>`;
        }).join('');
        const ph = ['opening', 'middlegame', 'endgame']
            .filter(k => s.phases[k])
            .map(k => `<span><b>${esc(phaseLabel(k))}</b> ${s.phases[k].best}</span>`).join('');
        return `<div class="rv-card">
            <h4>${esc(playerName(color))}</h4>
            <div class="rv-big">${s.best}</div>
            <div class="rv-kv"><span>Ratings this game cannot tell apart</span><span>${spread}</span></div>
            <div class="rv-kv"><span>Decisions it is drawn from</span><span>${s.n}</span></div>
            ${[['top3', 'match', 'hit', 'played the same move'],
                ['top3in2', 'match2', 'hit2', 'had it in its top 2'],
                ['top3in3', 'match3', 'hit3', 'had it in its top 3']]
                .filter(([key]) => s[key]?.length)
                .map(([key, pct, cnt, what]) => `<div class="rv-str-top3">
                    <span class="rv-str-top3-h">Closest ratings &mdash; ${what}</span>${
                    s[key].map((r, i) => `<div class="rv-kv"><span>${i + 1}. ${r.band}</span>`
                        + `<span>${r[cnt]}/${s.n} &middot; ${(r[pct] * 100).toFixed(0)}%</span></div>`).join('')
                }</div>`).join('')}
            <div class="rv-str-curve">${bars}</div>
            <div class="rv-sub">${st.bands[0]} to ${st.bands[st.bands.length - 1]}, taller is a better fit</div>
            ${ph ? `<div class="rv-str-phase">${ph}</div>` : ''}
        </div>`;
    };
    $('rv_strength_cards').innerHTML = card('w', st.w) + card('b', st.b);

    // The rows rank by log ratio, so rare moves (0.4% vs 0.2%) lead the list: whole percents printed both
    // as "0%". Under 10% two significant digits keep the pair apart; under 0.01% it is "<0.01" (HTML-escaped).
    const pct = (p) => { const v = p * 100; return v >= 10 ? v.toFixed(0) : v < 0.01 ? '&lt;0.01' : String(Number(v.toPrecision(2))); };
    // the moves that pushed the winner past its nearest rival, so the estimate can be argued with
    const evidence = (color, s) => {
        if (!s || !s.evidence.length) return '';
        const rows = s.evidence.map(e => {
            const alt = e.top && e.top.uci !== e.uci
                ? ` <span class="rv-str-alt">${esc(s.winner)} would play ${esc(uciToSan(report.positions[e.ply].fen, e.top.uci))}</span>`
                : '';
            return `<li><a href="#" data-ply="${e.ply}">${esc(moveLabel(e))}</a> `
                 + `<span class="rv-str-pct">${s.winner}: ${pct(e.pWin)}%</span> `
                 + `<span class="rv-str-pct rv-str-dim">${s.rival}: ${pct(e.pRival)}%</span>`
                 + `${alt}</li>`;
        }).join('');
        return `<div class="rv-str-ev">
            <h4>${esc(playerName(color))} reads as ${s.best}, not ${s.rival} - because of these</h4>
            <ol>${rows}</ol></div>`;
    };
    $('rv_strength_evidence').innerHTML = evidence('w', st.w) + evidence('b', st.b);

    // compare two ratings: arithmetic over the stored sweep
    const opt = (sel) => st.bands.map(b => `<option value="${b}"${b === sel ? ' selected' : ''}>${b}</option>`).join('');
    const a0 = st.bands[0], b0 = st.bands[st.bands.length - 1];
    $('rv_strength_compare').innerHTML = `
        <h4>Compare two ratings</h4>
        <div class="rv-str-cmp-ctl">
            <select id="rv_cmp_a" class="browser-default" aria-label="${esc(tr('rv.cmp_first', 'First rating'))}">${opt(a0)}</select>
            <span>vs</span>
            <select id="rv_cmp_b" class="browser-default" aria-label="${esc(tr('rv.cmp_second', 'Second rating'))}">${opt(b0)}</select>
        </div>
        <div id="rv_cmp_out" class="rv-str-cmp-out"></div>`;
    const reRun = () => renderStrengthCompare(+$('rv_cmp_a').value, +$('rv_cmp_b').value);
    $('rv_cmp_a').addEventListener('change', reRun);
    $('rv_cmp_b').addEventListener('change', reRun);
    reRun();

    if (!sec.dataset.plyBound) {
        sec.dataset.plyBound = '1';
        sec.addEventListener('click', (e) => {
            const a = e.target.closest('a[data-ply]');
            if (!a) return;
            e.preventDefault();
            showPly(+a.dataset.ply + 1);
        });
    }
}

// Two ratings side by side where they disagree most. No engine, so instant on every change.
function renderStrengthCompare(a, b) {
    const out = $('rv_cmp_out');
    const st = report?.strength;
    if (!out || !st) return;
    if (a === b) { out.innerHTML = `<p class="rv-sub">${esc(tr('rv.cmp_same', 'Pick two different ratings.'))}</p>`; return; }
    const rows = st.moves.map(r => {
        const ta = r.top[a], tb = r.top[b];
        if (!ta || !tb) return null;
        // a different top move first (weighted by confidence), then the gap on the played move
        const differ = ta.uci !== tb.uci;
        const score = (differ ? 100 : 0) + ta.prob + tb.prob
                    + Math.abs(Math.log(Math.max(r.prob[a] ?? 0, 1e-6)) - Math.log(Math.max(r.prob[b] ?? 0, 1e-6)));
        return {r, ta, tb, differ, score};
    }).filter(Boolean).sort((x, y) => y.score - x.score).slice(0, 8);
    const pick = (fen, t) => `${esc(uciToSan(fen, t.uci))} <span class="rv-str-pct">${(t.prob * 100).toFixed(0)}%</span>`;
    const body = rows.map(({r, ta, tb}) => {
        const fen = report.positions[r.ply].fen;
        return `<tr><td><a href="#" data-ply="${r.ply}">${esc(moveLabel(r))}</a></td>`
             + `<td>${pick(fen, ta)}</td><td>${pick(fen, tb)}</td></tr>`;
    }).join('');
    out.innerHTML = body
        ? `<table class="rv-str-cmp-tbl"><thead><tr><th>Position</th><th>${a} plays</th><th>${b} plays</th></tr></thead><tbody>${body}</tbody></table>`
        : `<p class="rv-sub">These two ratings played this game the same way.</p>`;
}

// ---- the human-likeness report (opt-in) ---------------------------------------------------------
// A second judge: Maia asks how expected a move was at a rating, the engine how good it was; they
// disagree constantly, which is the point. Off by default: it costs a second pass.

function maiaBuckets(mine) {
    const buckets = [0, 0, 0, 0];
    for (const m of mine) {
        const r = m.maiaRank;
        buckets[r === 1 ? 0 : r <= 3 ? 1 : r <= 5 ? 2 : 3]++;
    }
    return buckets;
}

// Ordered buckets, so one sequential hue; the colours are per theme in review.css (.rv-h0..3), as an
// inline hex cannot follow the theme and the dark ramp's first step was 1.07:1 on the light page.
// Direct-labelled and legended, so identity is never colour alone. One set of names for the chart, its
// legend and the cards beside it, which named the same buckets in other words.
const humanBucketLabels = () => [tr('rv.human_b_first', 'Its first choice'), tr('rv.human_b_next', 'Its next two'),
                                 tr('rv.human_b_further', 'Further down'), tr('rv.human_b_outside', 'Outside its list')];

function renderHumanChart() {
    const el = $('rv_human_chart');
    if (!el) return;
    const rows = ['w', 'b'].map(color => {
        const mine = report.moves.filter(m => m.color === color && m.maiaRank != null);
        if (!mine.length) return '';
        const buckets = maiaBuckets(mine), names = humanBucketLabels();
        // the headline is the share the model played itself, in text; the thin bar carries the shape
        const segs = buckets.map((n, i) => n
            // grow by the count from a zero basis: percentages plus the bar's 2px gaps ran 6px past the row
            ? `<div class="rv-hseg rv-h${i}" style="flex: ${n} 1 0"`
              + ` title="${esc(names[i])}: ${n} of ${mine.length} (${Math.round(n / mine.length * 100)}%)"></div>`
            : '').join('');
        return `<div class="rv-hrow">
            <div class="rv-hhead"><b>${esc(playerName(color))}</b>
                <span class="rv-hnum">${Math.round(buckets[0] / mine.length * 100)}%</span>
                <span class="rv-hsub">played the model's own move &middot; ${mine.length} moves</span></div>
            <div class="rv-hbar">${segs}</div>
        </div>`;
    }).join('');
    if (!rows) { el.innerHTML = ''; return; }
    const legend = humanBucketLabels().map((t, i) =>
        `<span><i class="rv-h${i}"></i>${esc(t)}</span>`).join('');
    el.innerHTML = rows + `<div class="rv-hlegend">${legend}</div>`;
}

function renderHumanReport() {
    const sec = $('rv-human');
    if (!sec) return;
    const on = cfg('rv_human_report') && report.moves.some(m => m.maiaRank != null);
    sec.classList.toggle('hidden', !on);
    if (!on) return;
    const band = report.humanLevel ?? (takesRating(report.humanKind) ? ratingFor(report.humanKind, cfg('rv_maia3_elo'))
                                                                     : cfg('rv_maia_band'));
    const col = (color) => {
        const mine = report.moves.filter(m => m.color === color && m.maiaRank != null);
        if (!mine.length) return '';
        const names = humanBucketLabels();
        const rows = maiaBuckets(mine).map((n, i) => `<div class="rv-kv"><span>${esc(names[i])}</span>`
            + `<span>${n} (${Math.round(n / mine.length * 100)}%)</span></div>`).join('');
        // the engine's first choice, nowhere near the human model's
        const odd = report.moves.filter(m => m.color === color && m.rank === 1 && m.maiaRank > 3
            && !m.isBook && !m.onlyMove).slice(0, 8);
        const oddList = odd.length
            ? `<div class="rv-sub" style="margin-top:10px">Engine's move, not the human model's: `
              + odd.map(m => `<a href="#" data-ply="${m.ply}">${esc(moveLabel(m))}</a>`).join(', ') + '</div>'
            : '';
        return `<div class="rv-card"><h4>${esc(playerName(color))}</h4>${rows}${oddList}</div>`;
    };
    $('rv_human_cards').innerHTML = col('w') + col('b');
    renderHumanChart();
    $('rv_human_note').textContent = humanJudgedBy(report.humanKind, band);
    $('rv_human_cards').onclick = (e) => {
        const a = e.target.closest('a[data-ply]');
        if (!a) return;
        e.preventDefault();
        showPly(+a.dataset.ply + 1);
        $('rv-report').scrollIntoView({behavior: 'smooth', block: 'start'});
    };
}

// ---- the batch summary --------------------------------------------------------------------------
// One game cannot answer a fair-play question; the same player's numbers across games can.
// One side of a reviewed game for Core.errorProfile, or null: only a rated game of standard chess with a clock has a norm.
// An unrated game has ratings in its tags all the same; only its Event says what it is.
function profileGame(r, color) {
    const t = r.game.tags, tc = /^(\d+)(?:\+(\d+))?$/.exec(String(t.TimeControl || '').trim());
    const elo = parseInt(color === 'w' ? t.WhiteElo : t.BlackElo, 10);
    if (!tc || !(+tc[1] > 0) || !(elo > 0) || !/^(|standard|chess|from position)$/i.test(String(t.Variant || '').trim())
        || /\b(casual|unrated)\b/i.test(t.Event || '')) return null;
    return {moves: r.moves.filter(m => m.color === color), elo, base: +tc[1], inc: +(tc[2] || 0), phases: r.phases};
}

// The player's mistakes and blunders beside those usual at that rating. '' without enough moves to compare.
function profileHtml(games, of) {
    const rows = games.length ? Core.errorProfile(games, self.MephistoParts.humanize) : [];
    if (!rows.length) return '';
    const elo = Math.round(games.reduce((a, g) => a + g.elo, 0) / games.length), rate = (x, n) => (100 * x / n).toFixed(1);
    const label = {all: tr('rv.prof_all', 'Whole game'), lowclock: tr('rv.prof_low', 'Under 10% of the clock')};
    const word = {more: tr('rv.prof_more', 'more than usual'), fewer: tr('rv.prof_fewer', 'fewer than usual'), same: tr('rv.prof_same', 'about usual')};
    return `<table class="rv-table rv-profile"><caption>${esc(tr('rv.prof_title', 'Mistakes and blunders per 100 moves'))}${games.length < of ? ` (${esc(tr('rv.prof_games', '{n} of {of} games', {n: games.length, of}))})` : ''}</caption><thead><tr>
        <th></th><th class="n">${esc(tr('rv.prof_player', 'Player'))}</th><th class="n">${esc(tr('rv.prof_usual', 'Usual at {elo}', {elo}))}</th></tr></thead><tbody>`
        + rows.map(r => `<tr><td>${esc(label[r.key] || phaseLabel(r.key))}<div class="rv-sub ${{more: 'rv-c-mistake', fewer: 'rv-c-best', same: ''}[r.verdict]}">${esc(word[r.verdict])}</div></td><td class="n">${rate(r.errors, r.n)}</td>
            <td class="n">${rate(r.expected, r.n)}</td></tr>`).join('')
        + `</tbody></table><div class="rv-sub">${esc(tr('rv.prof_note', 'Usual means lichess players with this rating at this speed. A chess.com rating is a different scale, so read it as a rough guide there. A gap that chance can explain counts as about usual.'))}</div>`;
}

function renderBatch() {
    const sec = $('rv-batch');
    if (!sec) return;
    sec.classList.toggle('hidden', !batchReports || batchReports.length < 2);
    if (!batchReports || batchReports.length < 2) return;

    // pooled per player name, not averaged: a 20-move and a 90-move game are not one vote each
    const players = new Map();
    for (const r of batchReports) {
        for (const c of ['w', 'b']) {
            const key = (c === 'w' ? r.game.tags.White : r.game.tags.Black) || '?';
            const p = players.get(key) || {name: key, games: 0, moves: [], perGame: [], accs: [], profile: []};
            p.games++;
            const mine = r.moves.filter(m => m.color === c);
            p.moves.push(...mine);
            p.perGame.push(mine);
            const forProfile = profileGame(r, c);
            if (forProfile && key !== '?') p.profile.push(forProfile);   // '?' is everybody without a name
            if (r.accuracy[c] != null) p.accs.push(r.accuracy[c]);
            players.set(key, p);
        }
    }
    const pooled = [...players.values()].map(p => {
        const asOne = (list) => list.map((m, i) => ({...m, ply: i, color: 'w'}));
        const ind = Core.indicators(asOne(p.moves), 'w', report.opts.multipv, null, {});
        // streaks end with their game
        ind.streak = Math.max(0, ...p.perGame.map(g => Core.indicators(asOne(g), 'w', report.opts.multipv, null, {}).streak));
        const ev = Core.evidence(ind, {});
        return {...p, ind, ev, est: Core.estimate(ev, ind),
                acc: p.accs.length ? p.accs.reduce((a, b) => a + b, 0) / p.accs.length : null};
    }).sort((a, b) => b.games - a.games);

    $('rv_batch_players').innerHTML = pooled.map(p => `<div class="rv-card">
        <h4>${esc(p.name)}</h4>
        <div class="rv-big">${p.acc == null ? ' - ' : p.acc.toFixed(1) + '%'}</div>
        <div class="rv-sub">mean accuracy over ${p.games} game${p.games === 1 ? '' : 's'},
            ${p.ind.moves} move${p.ind.moves === 1 ? '' : 's'}</div>
        <div style="margin-top:10px">
          <div class="rv-kv"><span>Engine's first choice, real choices</span>
            <span>${p.ind.realTop1 == null ? ' - ' : Math.round(p.ind.realTop1 * 100) + '%'}</span></div>
          <div class="rv-kv"><span>...in sharp positions</span>
            <span>${p.ind.sharpTop1 == null ? ' - ' : Math.round(p.ind.sharpTop1 * 100) + '%'}</span></div>
          ${p.ind.acpl == null ? '' : `<div class="rv-kv"><span>${esc(tr('rv.card_acpl', 'Avg. centipawn loss'))}</span><span>${p.ind.acpl}</span></div>`}
        </div>
        ${profileHtml(p.profile, p.games)}
        <div class="rv-ev" style="margin-top:10px">
          <span class="rv-ev-flag rv-ev-${p.est.level}">${esc(p.est.level)}</span>${esc(p.est.text)}
        </div>
    </div>`).join('');

    $('rv_batch_games').innerHTML = `<table class="rv-table"><thead><tr>
        <th>#</th><th>White</th><th>Black</th><th>Result</th><th>Date</th>
        <th class="n">Acc. W</th><th class="n">Acc. B</th><th>Opening</th></tr></thead><tbody>`
        + batchReports.map((r, i) => `<tr>
            <td>${i + 1}</td>
            <td>${esc(r.game.tags.White || '?')}</td>
            <td>${esc(r.game.tags.Black || '?')}</td>
            <td>${esc(r.game.result)}</td>
            <td>${esc(Core.formatDate(r.game.tags.Date))}</td>
            <td class="n">${r.accuracy.w == null ? '' : r.accuracy.w.toFixed(1)}</td>
            <td class="n">${r.accuracy.b == null ? '' : r.accuracy.b.toFixed(1)}</td>
            <td>${esc(r.book.name || '')}</td></tr>`).join('')
        + '</tbody></table>';
}

// The renderer sizes its squares from the host when it draws, so a board drawn in a wide window stayed
// that wide after the window narrowed (644px at 1000px, over the section menu). Redraw it, and the
// arrows measured from it, when its wrapper changes width. One observer per wrapper: the page is rebuilt.
function watchBoardSize(wrap = document.querySelector('.rv-board-wrap'), redraw = redrawBoard) {
    if (!wrap || wrap.__rvResize || typeof ResizeObserver === 'undefined') return;
    let last = Math.round(wrap.getBoundingClientRect().width);
    wrap.__rvResize = new ResizeObserver(() => {
        const w = Math.round(wrap.getBoundingClientRect().width);
        if (!w || Math.abs(w - last) < 3 || !redraw()) return;
        last = w;
    });
    wrap.__rvResize.observe(wrap);
}
function redrawBoard() {
    if (!board || !report) return false;
    board.resize();
    if (retry) renderRetry();
    else drawArrows(report.positions[cursor], cursor > 0 ? report.moves[cursor - 1] : null);
    return true;
}

function ensureBoard(playable = false) {
    const host = $('rv_board');
    if (!host) return;
    watchBoardSize();
    board = makeBoard(host, flipped, playable ? {onMove: retryMove, needsPromotion: retryPromotes, legalTargets: retryTargets} : {});
}
function makeBoard(host, turned, handlers) {
    const [set, ext] = String(cfg('pieces') || 'wikipedia.svg').split('.');
    return MephistoBoard(host, {
        position: 'start',
        pieceTheme: `/res/chesspieces/${set}/{piece}.${ext}`,
        showNotation: true,
        orientation: turned ? 'black' : 'white',
        ...handlers,
    });
}

// Black on top unless flipped; title, name and rating from the PGN tags.
function renderPlayers() {
    const top = $('rv_player_top'), bottom = $('rv_player_bottom');
    if (!top || !bottom) return;
    const flipped = board && board.orientation && board.orientation() === 'black';
    const strip = (color) => {
        const t = report.game.tags;
        const title = color === 'w' ? t.WhiteTitle : t.BlackTitle;
        const elo = playerElo(color);
        const name = (color === 'w' ? t.White : t.Black) || (color === 'w' ? 'White' : 'Black');
        return `<span class="rv-p-dot"></span>`
            + (title && title !== '-' && title !== '?' ? `<span class="rv-p-title">${esc(title)}</span>` : '')
            + `<span class="rv-p-name">${esc(name)}</span>`
            + (elo ? `<span class="rv-p-elo">${esc(String(elo))}</span>` : '');
    };
    const topColor = flipped ? 'w' : 'b';
    top.className = 'rv-player rv-p-' + (topColor === 'w' ? 'white' : 'black');
    bottom.className = 'rv-player rv-p-' + (topColor === 'w' ? 'black' : 'white');
    top.innerHTML = strip(topColor);
    bottom.innerHTML = strip(topColor === 'w' ? 'b' : 'w');
}

function showPly(ply) {
    endRetry();   // any step through the game leaves Retry
    paintPly(ply);
}

// showPly without leaving Retry: exportDocument paints the start position for its copy and then puts the
// page back as it was, a Retry attempt and its pending search included (paintRetry).
function paintPly(ply) {
    renderPlayers();
    if (!report) return;
    cursor = Core.clamp(ply, 0, report.positions.length - 1);
    const pos = report.positions[cursor];
    board?.position(pos.fen);
    const played = cursor > 0 ? report.moves[cursor - 1] : null;
    drawArrows(pos, played);
    renderEvalBar(pos);
    renderDetail(pos, played);
    setGraphCursor();
    syncMistakeNav();
    document.querySelectorAll('.rv-mcell.rv-sel').forEach(el => el.classList.remove('rv-sel'));
    const sel = document.querySelector(`.rv-mcell[data-ply="${cursor - 1}"]`);
    if (sel) {
        sel.classList.add('rv-sel');
        scrollMoveIntoList(sel);
    }
}

// Scroll the move list alone. scrollIntoView({block: 'nearest'}) also scrolls the window: in the narrow
// layout the list sits under the board, so every arrow-key step dragged the board off screen.
function scrollMoveIntoList(cell) {
    const list = cell.closest('.rv-moves');
    if (!list) return;
    const c = cell.getBoundingClientRect(), l = list.getBoundingClientRect();
    const top = l.top + list.clientTop, bottom = top + list.clientHeight;
    if (c.top < top) list.scrollTop -= top - c.top;
    else if (c.bottom > bottom) list.scrollTop += c.bottom - bottom;
}

// Same cp and squash as the graph, so bar and graph never disagree.
function renderEvalBar(pos) {
    const fill = $('rv_evalfill'), label = $('rv_evallabel');
    if (!fill && !label) return;
    const cp = pos?.lines?.[0]?.cp;
    const bar = (fill || label)?.closest('.rv-bar');
    bar?.classList.remove('hidden');
    // Flip turns the bar with the board, as lichess and chess.com do: White's fill grows from White's side
    bar?.classList.toggle('rv-bar-flip', !!flipped);
    const mated = cp != null && Core.isMateScore(cp);
    // a mate fills the bar outright; the 2..98 clamp is for huge but finite evals
    const pct = cp == null ? 50 : mated ? (cp > 0 ? 100 : 0)
        : Core.clamp(50 + 50 * Math.tanh(cp / 400), 2, 98);
    if (fill) fill.style.height = `${pct}%`;
    if (label) {
        // scoreText's '#3'/'#-3', as the lines beside the bar and the export print the same mate
        label.textContent = cp == null ? '' : (mated ? scoreText(cp) : evalLabel(cp));
        label.classList.toggle('rv-num-top', pct < 50);   // the number rides the leading side: Black's when set
    }
}

// The played move in its class colour plus the engine's lines, best drawn last on top.
// `view`: another board than the report's, the practice one: {svg, host, count, turned}.
function drawArrows(pos, played, view = {svg: $('rv_arrows'), host: $('rv_board'), count: report?.opts.multipv, turned: flipped}) {
    const {svg, turned} = view;
    if (!svg) return;
    // the renderer floors the square size and adds a 2px border: measure the board element itself
    const inner = view.host?.querySelector('.board-b72b1');
    const sqPx = (inner?.clientWidth || 0) / 8;
    if (inner?.clientWidth) {
        // Against the wrapper, not offsetTop: on a revisit before the stylesheet applies, offsetTop came
        // back in document coordinates (7847px) and parked the overlay two screens down.
        const wb = svg.parentElement.getBoundingClientRect(), ib = inner.getBoundingClientRect();
        svg.style.left = `${ib.left - wb.left + 2}px`;
        svg.style.top = `${ib.top - wb.top + 2}px`;
        svg.style.width = `${inner.clientWidth}px`;
        svg.style.height = `${inner.clientHeight}px`;
    }
    const specs = [];
    // thinning and fading down the list, so #1 reads as the recommendation
    (pos.lines || []).slice(0, view.count).forEach((l, i) => {
        if (!l.pv?.[0]) return;
        specs.push({
            uci: l.pv[0], turned,
            color: ENGINE_ARROW,
            width: Math.max(0.085, 0.15 - i * 0.022),
            opacity: Math.max(0.3, 0.82 - i * 0.15),
            rank: i + 1,
        });
    });
    // the played move last, on top: it is the thing being judged
    if (played) {
        specs.push({
            uci: played.uci, turned,
            color: CLASS_COLOUR[played.klass] || CLASS_COLOUR.good,
            width: 0.17,
            opacity: 0.95,
            played: true,
        });
    }
    let html = specs.map(arrow).filter(Boolean).join('');
    const sq = played?.klass ? squareXY(played.uci.slice(2, 4), turned) : null;
    const badge = sq ? {x: sq.x + 0.32, y: sq.y - 0.32, r: 0.20} : null;
    // the engine's rank sits ON its arrow, the badge above
    html += specs.filter(s => s.rank).map(s => rankTag(s, badge, sqPx)).join('');
    if (badge) html += classBadge(played.klass, badge.x, badge.y, badge.r);
    svg.innerHTML = html;
}

const ENGINE_ARROW = '#2f7d41';

// The rank digit's smallest size in pixels; a 10 px digit still fits the disc (0.27 squares, 10.7 px)
// on the narrowest board (316 px).
const RANK_MIN_PX = 10;

// A square's centre in board coordinates (0..8), as the board is turned.
function squareXY(t, turned = flipped) {
    const f = t.charCodeAt(0) - 97, r = +t[1];
    return turned ? {x: 7.5 - f, y: r - 0.5} : {x: f + 0.5, y: 8.5 - r};
}

// The engine's rank at its arrow's END, beside the head: colinear lines up one file stay apart.
// `badge` {x, y, r}: the played move's class badge, drawn after the tags. A tag that would sit under
// it takes the arrow's other side: a Best move heading left (Rd1 from h1) lost its "1" under the star,
// 0.10 squares from the badge's centre. The other side clears it for every direction.
// Full opacity whatever the arrow's fade: faded with it, the white digit on the green disc fell to about
// 2.4:1 contrast on a light square (#3 on); opaque it is about 5:1. `sqPx`, one square in pixels, holds
// the digit at RANK_MIN_PX or more: 0.17 of a square was 7 px on the 336 px board of a 1200 px window.
function rankTag(spec, badge, sqPx) {
    const m = /^([a-h][1-8])([a-h][1-8])/.exec(spec.uci || '');
    if (!m) return '';
    const a = squareXY(m[1], spec.turned), b = squareXY(m[2], spec.turned);
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const at = (side) => [b.x - dx / len * 0.24 - side * dy / len * 0.26, b.y - dy / len * 0.24 + side * dx / len * 0.26];
    let [px, py] = at(1);
    if (badge && Math.hypot(px - badge.x, py - badge.y) < badge.r + 0.135) [px, py] = at(-1);
    const fs = Math.max(0.17, sqPx ? RANK_MIN_PX / sqPx : 0);
    return `<g>`
        + `<circle cx="${px}" cy="${py}" r="0.135" fill="${spec.color}" stroke="#00000040" stroke-width="0.012"/>`
        + `<text x="${px}" y="${py + fs * 0.3}" font-size="${fs}" font-weight="700" text-anchor="middle" `
        + `fill="#fff" font-family="system-ui,sans-serif">${spec.rank}</text></g>`;
}

// ---- classification badges ---------------------------------------------------------------------
// The verdict circle on the destination square. Our own glyphs in the familiar visual language:
// shipping chess.com's artwork in a public repo would be copying it. {fill, glyph} in a 24x24 box.
const CLASS_BADGE = {
    brilliant: {fill: '#1aada6', text: '!!'},
    great:     {fill: '#5c8bb0', text: '!'},
    best:      {fill: '#3fa45b', star: true},
    excellent: {fill: '#5aab61', check: true},
    good:      {fill: '#8fa45a', thumb: true},
    book:      {fill: '#a88865', book: true},
    forced:    {fill: '#7f8b95', text: '='},
    inaccuracy:{fill: '#e0a53f', text: '?!'},
    mistake:   {fill: '#e08b3c', text: '?'},
    miss:      {fill: '#d05c5c', cross: true},
    blunder:   {fill: '#c34141', text: '??'},
    // chess.com's colour; white "!?" on it is 4.2:1
    tricky:    {fill: '#7a66f4', text: '!?'},
};

// One badge as an SVG group at board coordinates (cx, cy in squares, r in squares).
function classBadge(klass, cx, cy, r) {
    const b = CLASS_BADGE[klass];
    if (!b) return '';
    const s = r / 12; // the glyphs below are drawn in a 24-wide box, so 12 = r
    const at = (x, y) => `${cx + (x - 12) * s},${cy + (y - 12) * s}`;
    let glyph = '';
    if (b.text) {
        const fs = (b.text.length > 1 ? 13 : 16) * s;
        glyph = `<text x="${cx}" y="${cy + fs * 0.35}" font-size="${fs}" font-weight="700" `
              + `text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif">${b.text}</text>`;
    } else if (b.check) {
        glyph = `<path d="M ${at(6.5, 12.5)} L ${at(10.5, 16.5)} L ${at(17.5, 8)}" fill="none" `
              + `stroke="#fff" stroke-width="${2.6 * s}" stroke-linecap="round" stroke-linejoin="round"/>`;
    } else if (b.star) {
        const pts = [];
        for (let i = 0; i < 10; i++) {
            const rad = (i % 2 ? 3.4 : 7.6) * s;
            const a = -Math.PI / 2 + i * Math.PI / 5;
            pts.push(`${cx + Math.cos(a) * rad},${cy + Math.sin(a) * rad}`);
        }
        glyph = `<polygon points="${pts.join(' ')}" fill="#fff"/>`;
    } else if (b.thumb) {
        // a thumbs-up reduced to the fist and the raised thumb
        glyph = `<path d="M ${at(8, 11)} L ${at(8, 17.5)} L ${at(15.5, 17.5)} `
              + `C ${at(16.8, 17.5)} ${at(17.4, 16.6)} ${at(17.4, 15.6)} `
              + `L ${at(17.4, 12.6)} C ${at(17.4, 11.7)} ${at(16.7, 11)} ${at(15.8, 11)} `
              + `L ${at(12.8, 11)} L ${at(13.4, 8.2)} C ${at(13.6, 7)} ${at(12.7, 6)} `
              + `${at(11.6, 6.2)} C ${at(11, 6.3)} ${at(10.7, 6.8)} ${at(10.5, 7.4)} `
              + `L ${at(9.2, 10.4)} Z" fill="#fff"/>`
              + `<rect x="${cx - 8.6 * s}" y="${cy - 1.4 * s}" width="${3.2 * s}" height="${7 * s}" rx="${0.8 * s}" fill="#fff"/>`;
    } else if (b.cross) {
        glyph = `<path d="M ${at(8, 8)} L ${at(16, 16)} M ${at(16, 8)} L ${at(8, 16)}" fill="none" `
              + `stroke="#fff" stroke-width="${2.8 * s}" stroke-linecap="round"/>`;
    } else if (b.book) {
        glyph = `<path d="M ${at(6, 7)} L ${at(11.4, 7)} C ${at(11.9, 7)} ${at(12, 7.6)} ${at(12, 8)} `
              + `L ${at(12, 17)} C ${at(11.6, 16.4)} ${at(11, 16.2)} ${at(10.4, 16.2)} `
              + `L ${at(6, 16.2)} Z" fill="#fff"/>`
              + `<path d="M ${at(18, 7)} L ${at(12.6, 7)} C ${at(12.1, 7)} ${at(12, 7.6)} ${at(12, 8)} `
              + `L ${at(12, 17)} C ${at(12.4, 16.4)} ${at(13, 16.2)} ${at(13.6, 16.2)} `
              + `L ${at(18, 16.2)} Z" fill="#fff" opacity="0.86"/>`;
    }
    return `<g class="rv-badge"><circle cx="${cx}" cy="${cy}" r="${r}" fill="${b.fill}" `
         + `stroke="#00000033" stroke-width="${r * 0.08}"/>${glyph}</g>`;
}

// The same badge as a self-contained 24x24 SVG icon, for the move list and the cards.
function classIcon(klass) {
    const g = classBadge(klass, 12, 12, 11);
    return g ? `<svg class="rv-mic" viewBox="0 0 24 24" aria-hidden="true">${g}</svg>` : '';
}

// One arrow in board coordinates (0..8). The shaft stops short of a concave head, a soft outline
// keeps light arrows visible on light squares, and the played move gets a dashed centre line.
function arrow(spec) {
    const m = /^([a-h][1-8])([a-h][1-8])/.exec(spec.uci || '');
    if (!m) return '';
    const a = squareXY(m[1], spec.turned), b = squareXY(m[2], spec.turned);
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (!len) return '';
    const ux = dx / len, uy = dy / len;
    const w = spec.width;
    const head = Math.min(0.34, len * 0.45);      // never longer than the move itself
    // start off the origin square's centre so the piece stays readable
    const sx = a.x + ux * 0.16, sy = a.y + uy * 0.16;
    const ex = b.x - ux * head, ey = b.y - uy * head;
    const wing = head * 0.52;
    const nx = -uy, ny = ux;
    const notch = head * 0.22;
    const pts = [
        `${b.x},${b.y}`,
        `${ex + nx * wing},${ey + ny * wing}`,
        `${ex + ux * notch},${ey + uy * notch}`,
        `${ex - nx * wing},${ey - ny * wing}`,
    ].join(' ');
    // a stroke on the same shapes, not a scaled copy: that drifts off the tip
    const edge = 0.022;
    return `<g opacity="${spec.opacity}" stroke-linejoin="round">`
        + `<line x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}" stroke="#0000004d" `
        + `stroke-width="${w + edge * 2}" stroke-linecap="round"/>`
        + `<line x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}" stroke="${spec.color}" `
        + `stroke-width="${w}" stroke-linecap="round"/>`
        + `<polygon points="${pts}" fill="${spec.color}" stroke="#0000004d" stroke-width="${edge * 2}"/>`
        + `</g>`;
}

function renderDetail(pos, played) {
    const el = $('rv_move_detail');
    if (!el) return;
    if (!played) {
        el.innerHTML = `<span class="rv-meta">${esc(tr('rv.start_position', 'Start position'))}${report.book.name ? ` - ${esc(report.book.name)}` : ''}.</span>`;
    } else {
        const k = shownClass(played);
        const alt = coachGrade(played);
        const bits = [`<span class="rv-c-${k}"><span class="rv-klass">${shownLabel(k)}</span></span>`
            + (alt ? ` <span class="rv-c-${alt} rv-alt-grade">- ${esc(tr('rv.coach_grade', 'chess.com\'s coach:'))} <span class="rv-klass">${esc(classLabel(alt))}</span></span>` : ''),
            `<b>${esc(moveLabel(played))}</b>`];
        // a mate the mover had and gave away is not a number of centipawns: the cap would read it as 1000
        if (played.cpLoss >= LOSS_CAP && Core.isMateScore(played.evalBefore) && played.evalBefore > 0) bits.push(esc(tr('rv.d_missed_mate', 'let a forced mate go')));
        else if (played.cpLoss > 0) bits.push(esc(tr('rv.d_gave_up', 'gave up {n}cp', {n: lossNum(played)})));
        if (played.rank) bits.push(esc(tr('rv.d_rank', 'engine\'s #{n}', {n: played.rank})));
        else if (played.best) bits.push(esc(tr('rv.d_engine_played', 'engine played {move}', {move: uciToSan(report.positions[played.ply].fen, played.best)})));
        if (played.seconds != null) bits.push(esc(tr('rv.d_spent', '{s}s spent', {s: played.seconds.toFixed(1)})));
        if (played === Core.bookExit(report.moves, report.book)) bits.push(esc(tr('rv.d_book_exit', 'the first move out of the opening book')));
        if (played.reach) bits.push(`<span class="rv-reach rv-reach-${played.reach.kind}" title="${esc(reachTip(played))}">${esc(reachLabel(played))}</span>`);
        if (played.maiaMove) {
            bits.push(esc(played.maiaMatch
                ? tr('rv.d_human_this', 'the human model expected this')
                : tr('rv.d_human_other', 'the human model expected {move}', {move: uciToSan(report.positions[played.ply].fen, played.maiaMove)})));
        }
        if (played.commentary) bits.push(`<span class="rv-ccr-say">${esc(played.commentary)}</span>`);
        el.innerHTML = bits.join(' · ') + (canRetry(played)
            ? ` <button type="button" class="set-btn rv-retry-btn" id="rv_retry" title="${esc(tr('rv.tip.retry', 'Go back to the position before this move and play your own'))}">${esc(tr('rv.retry', 'Retry'))}</button>` : '');
        $('rv_retry')?.addEventListener('click', () => startRetry(played.ply));
    }
    const lines = (pos.lines || []).slice(0, report.opts.multipv);
    $('rv_lines').innerHTML = lines.map((l, i) => {
        // White's perspective, matching the bar and graph. From cp alone: `mate` is side-to-move relative
        // from WASM but white-relative from a native host; cp is white-relative everywhere.
        return `<div class="rv-line"><span class="rv-score">${esc(scoreText(l.cp))}</span>
            ${pvSpan(pos.fen, l.pv)}</div>`;
    }).join('');
}

// An engine line, cut with an ellipsis where its column ends (about six moves of twelve in the 290px
// move column): the full line is its tooltip.
// one engine line: its score and its moves
function lineHtml(fen, l, variant) {
    return `<div class="rv-line"><span class="rv-score">${esc(scoreText(l.cp))}</span>
            ${pvSpan(fen, l.pv, variant)}</div>`;
}

function pvSpan(fen, pv, variant) {
    const san = esc(pvToSan(fen, pv, variant).join(' '));
    return `<span class="rv-pv" title="${san}">${san}</span>`;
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

// ---- export -----------------------------------------------------------------------------------
// The report as it looks on this page, cloned rather than re-rendered (a second renderer drifted
// within a day). Everything is inlined (stylesheets, piece images, no script) so it opens anywhere.

// The export's graph and clock canvas, scaled evenly to the file's column (EXPORT_RESET): the file's
// 954px graph column at a 1440px window draws it at 1.19x, the 11px labels at 13px.
const EXPORT_GRAPH = {w: 800, h: 220}, EXPORT_CLOCK = {w: 800, h: 56};

const EXPORT_CSS = ['/src/options/options.css', '/src/options/pages/review/review.css',
                    '/lib/chessboard/chessboard.min.css'];

// options.css styles the whole options shell; undo its sidebar assumptions here, not in that sheet.
const EXPORT_RESET = `
  html, body { margin: 0; padding: 0; }
  body { padding: 28px 22px 40px; }
  header, main, footer { padding-left: 0 !important; }
  main > .container { width: 100% !important; max-width: 1180px; margin: 0 auto; }
  .set-sec:first-child { margin-top: 0; }
  /* The arrows' text stays: the only text in that SVG is rankTag's rank digit, and hiding it (a rule
     older than the digits) exported a blank green disc on every engine arrow. */
  .rv-nav { display: none; }
  /* The board carries its own pixel size from the page it was cloned from, so the 1:1 wrapper must
     shrink to it. Left at a 1:1 ratio on a full-width column it became a 900px-tall box with a
     350px board sitting at the top of it. */
  .rv-board-wrap { width: max-content; aspect-ratio: auto; }
  /* and its column takes that size: the page's cap follows the page's window height, not the file's */
  .rv-boardrow { --rv-board-cap: max-content; }
  .rv-board { width: auto; height: auto; }
  #rv_graph svg, .rv-mcell { cursor: default; }
  .rv-mcell:hover { background: none; }
  .rv-moves { max-height: none; }
  /* The graph and clock are redrawn on a fixed canvas (exportDocument) and sit in flow here, the column's
     width with the height from their viewBox, so they scale evenly. Filled to the page's box, they
     stretched: a 280x199 graph drawn 954x259 at 1440px turned its circles into 2.6:1 ellipses. */
  .rv-summary #rv_graph { flex: 0 0 auto; min-height: 0; }
  .rv-summary #rv_graph svg, .rv-clock svg { position: static; height: auto; }
  .rv-clock { flex: 0 0 auto; height: auto; }
  /* the page follows a toggle; a file follows whoever opens it; these match options.css's html.dark */
  @media (prefers-color-scheme: dark) {
    :root {
      --mp-bg: #16171b; --mp-raised: #1c1e22; --mp-hair: #26282d; --mp-line: #34353d;
      --mp-text: #e8eaec; --mp-dim: #b7bbc0; --mp-mute: #8a909a; --mp-on: #3f9d54;
      --mp-on-soft: #16311e; --mp-track: #62656e; --mp-ctl: #62656e; --mp-bad: #ef6b62;
      color-scheme: dark;   /* options.css states light on :root; the UA parts follow the file's theme */
    }
    /* --rv-t too: the light text shades from review.css would stay dark on the dark page */
    .rv-c-brilliant { --rv-c: #26c2b8; --rv-t: #26c2b8; } .rv-c-great { --rv-c: #7aa9cf; --rv-t: #7aa9cf; }
    .rv-c-miss { --rv-c: #e08585; --rv-t: #e08585; } .rv-c-best { --rv-c: #4bb265; --rv-t: #4bb265; }
    .rv-c-excellent { --rv-c: #63b478; --rv-t: #63b478; } .rv-c-good { --rv-c: #98a3aa; --rv-t: #98a3aa; }
    .rv-c-book { --rv-c: #b08d55; --rv-t: #b08d55; } .rv-c-forced { --rv-c: #8095c0; --rv-t: #8095c0; }
    .rv-c-inaccuracy { --rv-c: #d8a628; --rv-t: #d8a628; } .rv-c-mistake { --rv-c: #e08a3c; --rv-t: #e08a3c; }
    .rv-c-blunder { --rv-c: #d15050; --rv-t: #e06060; } .rv-c-ungraded { --rv-c: #6f767c; --rv-t: #8a9096; }
    .rv-c-tricky { --rv-c: #9a8af7; --rv-t: #9a8af7; }
    .rv-ev-notable { color: #d8a628; } .rv-ev-high { color: #e08a3c; }
    .rv-ev-strong { color: #e06060; }
    .rv-player .rv-p-title { color: #c9a227; }
  }
`;

async function inlineText(path) {
    try {
        const r = await fetch(chrome.runtime.getURL(path.replace(/^\//, '')));
        return r.ok ? await r.text() : '';
    } catch (e) {
        return '';
    }
}

async function inlineImage(url) {
    try {
        const r = await fetch(url);
        if (!r.ok) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(bin)}`;
    } catch (e) {
        return null;
    }
}

// The full move table, a click away on the page but not in a file. Eval is White's view of the position
// AFTER the move, as on the eval bar and in the PGN's [%eval]: positions[m.ply] showed a blunder beside
// the healthy eval it threw away. Lost and Time carry their units in the header: a saved file has no
// tooltip to say that 87 is centipawns and 12.3 seconds.
function exportMoveTable() {
    const whiteCp = (m) => report.positions[m.ply + 1]?.lines?.[0]?.cp;
    const rows = report.moves.map(m => `<tr>
        <td>${esc(moveLabel(m))}</td>
        <td class="rv-c-${shownClass(m)}"><b>${esc(shownLabel(shownClass(m)))}</b></td>
        <td class="n">${whiteCp(m) == null ? '' : esc(scoreText(whiteCp(m), null))}</td>
        <td class="n">${m.cpLoss == null ? '' : esc(lossNum(m))}</td>
        <td class="n">${m.rank ?? ''}</td>
        <td class="n">${m.seconds == null ? '' : m.seconds.toFixed(1)}</td>
        <td>${m.best ? esc(uciToSan(report.positions[m.ply].fen, m.best)) : ''}</td>
        <td>${m.maiaMove ? esc(uciToSan(report.positions[m.ply].fen, m.maiaMove))
              + (m.maiaRank ? ` (#${m.maiaRank})` : '') : ''}</td>
        <td lang="en">${esc(Core.phaseOf(m.ply, report.phases || {}))}</td>
    </tr>`).join('\n');
    return `<section class="set-sec"><h3 class="set-h" lang="en">Every move</h3>
      <table class="rv-table"><thead lang="en"><tr>
        <th>Move</th><th>Quality</th><th>Eval</th><th>Lost (cp)</th><th>Rank</th><th>Time (s)</th>
        <th>Engine</th><th>Human model</th><th>Phase</th>
      </tr></thead><tbody>${rows}</tbody></table></section>`;
}

async function exportHtml(btn) {
    if (!report) return;
    const label = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = tr('rv.building', 'Building…'); }
    try {
        // null: a classifier run swapped the report during the build's awaits; build again from the new one
        let html = null;
        while (report && !(html = await exportDocument()));
        if (html) saveBlob(new Blob([html], {type: 'text/html'}), fileStem() + '.html');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = label; }
    }
}

// The report as one HTML document, or null when `report` changed under its awaits (Analyse game sets it
// to null, a classifier run replaces it): the copy would be of a review no longer on the page, with the
// move table and title read from the other one.
async function exportDocument() {
    // The copy is taken in one synchronous step, before any await: paint the start position, clone, paint
    // the page back. Painted around the awaits, an arrow key moved another position into the file, the
    // board flickered, and showPly's endRetry threw away a Retry attempt.
    const rep = report, wasAt = cursor;
    paintPly(0);
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="row"><div class="col s12"><div class="big-section">`
        + $('rv-report').outerHTML + ($('rv-strength')?.outerHTML || '') + $('rv-indicators').outerHTML
        + `</div></div></div>`;
    // the page's graph and clock are drawn to its own pixel box; the file's column is another size
    const graph = wrap.querySelector('#rv_graph'), clock = wrap.querySelector('#rv_clock');
    if (graph) graph.innerHTML = buildGraphSvg(true, EXPORT_GRAPH);
    if (clock && clockMoves().length) clock.innerHTML = buildClockSvg(EXPORT_CLOCK);
    if (retry) paintRetry(); else paintPly(wasAt);
    // Hidden on screen means not part of this report: hidden blocks still hold the last review's markup.
    wrap.querySelectorAll('.hidden').forEach(el => el.remove());
    wrap.querySelectorAll('.rv-nav, .rv-share, .tooltipped .info-tooltip, #rv_graph_cursor, #rv_clock_cursor, #rv_move_detail')
        .forEach(el => el.remove());

    const css = (await Promise.all(EXPORT_CSS.map(inlineText))).join('\n') + EXPORT_RESET;
    // the board's pieces are extension URLs, which mean nothing outside this browser
    const seen = new Map();
    for (const img of wrap.querySelectorAll('img[src]')) {
        if (!seen.has(img.src)) seen.set(img.src, await inlineImage(img.src));
        const data = seen.get(img.src);
        if (data) img.src = data; else img.remove();
    }
    if (report !== rep) return null;

    const title = `${playerName('w')} vs ${playerName('b')}`;
    // The cloned report is in the page's language (options.js sets it on <html>); the file's own few
    // lines are English and say so, so a screen reader and CJK font fallback treat each part right.
    return `<!doctype html>
<html lang="${esc(document.documentElement.lang || 'en')}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title lang="en">Game review - ${esc(title)}</title>
<style>${css}</style>
</head><body><main><div class="container">
${wrap.innerHTML}
${exportMoveTable()}
<section class="set-sec"><h3 class="set-h">PGN</h3>
  <pre class="rv-pgn-out">${esc(report.pgnText || '')}</pre></section>
<p class="rv-status" lang="en">Generated ${esc(Core.formatDate(localPgnDate(new Date())))}
 by the Mephisto Chess Extension. The analysis in this file was produced on the machine that wrote it;
 nothing was uploaded.</p>
</div></main></body></html>`;
}

// The LOCAL day as a PGN date: toISOString's UTC day misdated exports just after midnight.
function localPgnDate(d) {
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${two(d.getMonth() + 1)}.${two(d.getDate())}`;
}

// one stem for every file of a game, so the .html, .pgn and .png sort together.
// Letters of every script survive (\W is ASCII-only even with /u, so 'Иванов' vs 'Петров' was
// 'review-_-vs-_' for every such game); \p{M} keeps Devanagari vowel signs inside a name.
function fileStem() {
    const t = report.game.tags || {};
    const safe = (s) => s.replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_');
    return `review-${safe(t.White || 'white')}-vs-${safe(t.Black || 'black')}`;
}

function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function shareNote(text, bad) { statusLine('rv_share_status', text, bad); }

// The report as annotated PGN (Core.annotatedPgn). [%eval] is the position AFTER the move,
// white-positive, as in lichess's own export.
function reportPgn() {
    const g = report.game;
    return Core.annotatedPgn({
        tags: g.tags, result: g.result, startFen: g.startFen,
        moves: report.moves.map(m => ({
            san: m.san, klass: m.klass, commentary: m.commentary,
            cp: report.positions[m.ply + 1]?.lines?.[0]?.cp,
            clk: g.moves?.[m.ply]?.clk,
        })),
    });
}

async function copyPgn() {
    if (!report) return;
    try {
        await navigator.clipboard.writeText(reportPgn());
        shareNote(tr('rv.pgn_copied', 'Annotated PGN copied.'));
    } catch (e) { shareNote(tr('rv.copy_failed_e', 'Could not copy: {e}', {e: e.message || e}), true); }
}

function savePgn() {
    if (!report) return;
    saveBlob(new Blob([reportPgn()], {type: 'application/x-chess-pgn'}), fileStem() + '.pgn');
    shareNote('');
}

// Read per click, only for the study request; the anonymous import never touches it.
async function lichessToken() {
    try {
        const {lichess_token: raw} = await chrome.storage.local.get('lichess_token');
        return String(JSON.parse(raw ?? '""') || '').trim();
    } catch (e) { return ''; }
}

function openTab(url) {
    if (chrome.tabs?.create) chrome.tabs.create({url});
    else window.open(url, '_blank', 'noopener');
}

// PUBLISHES THE GAME: own button only, destination named in a confirm, exactly Core.lichessRequest.
async function sendToLichess(kind, btn) {
    if (!report) return;
    let opts = {};
    if (kind === 'study') {
        const studyId = Core.lichessStudyId($('rv_li_study')?.value);
        if (!studyId) return shareNote(MephistoI18n.errText('MPH-R11'), true);
        const token = await lichessToken();
        if (!token) return shareNote(MephistoI18n.errText('MPH-R12'), true);
        opts = {studyId, token, name: `${playerName('w')} - ${playerName('b')}`};
    }
    const req = Core.lichessRequest(kind, reportPgn(), opts);
    const ask = kind === 'study'
        ? tr('rv.li_ask_study', 'Add this game as a new chapter to your lichess study {id}?\n\nThis sends the annotated PGN and your Lichess API token to {url}. The chapter is as visible as the study is.',
             {id: opts.studyId, url: req.url})
        : tr('rv.li_ask_import', 'Publish this game on lichess?\n\nThis sends the game to {url} as an anonymous import, without your token. Imported games are public on lichess. Lichess keeps the MOVES only: the grades, evals and comments are dropped on import - use "Add to my study" to keep them.',
             {url: req.url});
    if (!confirm(ask)) return shareNote(tr('rv.nothing_sent', 'Nothing was sent.'));
    if (btn) btn.disabled = true;
    shareNote(tr('rv.li_sending', 'Sending to lichess\u2026'));
    try {
        const r = await fetch(req.url, req.init);
        const body = await r.json().catch(() => null);
        if (!r.ok) {
            const f = Core.lichessFailure(r.status, kind, body);
            console.warn('Mephisto lichess import:', r.status, body);
            return shareNote(MephistoI18n.errText(f.code, f.vars), true);
        }
        const url = Core.lichessResultUrl(kind, body, opts.studyId);
        if (!url) return shareNote(tr('rv.li_no_link', 'lichess accepted the game but sent back no link to it.'), true);
        shareNote(tr('rv.li_sent', 'Sent: {url}', {url}) + (kind === 'study' ? '' : tr('rv.li_moves_only', ' - moves only; lichess drops annotations on import'))
            + (body?.error ? tr('rv.li_noted', ' (lichess noted: {e})', {e: body.error}) : ''));
        openTab(url);
    } catch (e) {
        console.warn('Mephisto lichess import:', e);
        shareNote(MephistoI18n.errText('MPH-R10'), true);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// 1200x630 is the link-preview cut (Open Graph); fonts survive ~40% scale (nothing under 24px but
// the footer). The page's own colour tokens, so there is no second palette to drift.
const CARD_W = 1200, CARD_H = 630;

function cardPalette() {
    const css = getComputedStyle(document.documentElement);
    const v = (name, dflt) => css.getPropertyValue(name).trim() || dflt;
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    const cls = {};
    for (const k of Core.CLASS_ORDER) {
        probe.className = `rv-c-${k}`;
        cls[k] = getComputedStyle(probe).getPropertyValue('--rv-c').trim() || CLASS_COLOUR[k] || '#7d8a91';
    }
    probe.remove();
    return {bg: v('--mp-bg', '#ffffff'), text: v('--mp-text', '#14171a'), dim: v('--mp-dim', '#4a5057'),
            mute: v('--mp-mute', '#8b9198'), hair: v('--mp-hair', '#eceef0'), line: v('--mp-line', '#dcdfe3'), cls};
}

function cardData() {
    const t = report.game.tags || {};
    return {
        white: playerLine('w'), black: playerLine('b'), result: report.game.result || t.Result || '*',
        opening: report.book?.name || '', date: Core.formatDate(t.Date), event: t.Event || '',
        acc: report.accuracy || {}, counts: report.counts || {w: {}, b: {}},
        order: Core.CLASS_ORDER, labels: CLASS_LABEL,
        evals: report.positions.map(p => p.lines?.[0]?.cp ?? 0),
    };
}

// Pure drawing, no DOM, so the suite runs it on a recording context.
function drawShareCard(ctx, d, pal) {
    const W = 1200, H = 630, P = 56;
    const FONT = '-apple-system, system-ui, "Segoe UI", Roboto, sans-serif';
    const font = (px, weight) => { ctx.font = `${weight || 400} ${px}px ${FONT}`; };
    // ellipsis until it fits
    const fit = (text, max) => {
        let s = String(text || '');
        if (ctx.measureText(s).width <= max) return s;
        while (s.length > 1 && ctx.measureText(s + '…').width > max) s = s.slice(0, -1);
        return s + '…';
    };
    const text = (s, x, y, color, align) => { ctx.fillStyle = color; ctx.textAlign = align || 'left'; ctx.fillText(s, x, y); };

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'alphabetic';

    font(26, 400);
    const top = [d.opening, d.date || d.event].filter(Boolean).join('  ·  ') || 'Game review';
    text(fit(top, W - 2 * P), P, 76, pal.mute);
    ctx.fillStyle = pal.hair;
    ctx.fillRect(P, 98, W - 2 * P, 2);

    const cols = [{c: 'w', x0: P, x1: 540, name: d.white}, {c: 'b', x0: 660, x1: W - P, name: d.black}];
    font(36, 700);
    text(d.result === '1/2-1/2' ? '½-½' : d.result, W / 2, 156, pal.text, 'center');
    for (const col of cols) {
        const w = col.x1 - col.x0;
        font(36, 600);
        text(fit(col.name, w), col.x0, 156, pal.text);
        const a = d.acc[col.c];
        font(84, 700);
        text(a == null ? 'n/a' : `${a.toFixed(1)}%`, col.x0, 252, pal.text);
        font(24, 400);
        text('accuracy', col.x0, 286, pal.mute);
        // the classes this side played, two columns of up to six
        const sub = (w - 24) / 2;
        d.order.filter(k => d.counts[col.c]?.[k]).slice(0, 12).forEach((k, i) => {
            const x = col.x0 + (i >= 6 ? sub + 24 : 0), y = 336 + (i % 6) * 34;
            ctx.fillStyle = pal.cls[k] || pal.mute;
            ctx.beginPath();
            ctx.arc(x + 9, y - 9, 9, 0, Math.PI * 2);
            ctx.fill();
            font(26, 400);
            text(fit(d.labels[k] || k, sub - 28 - 40), x + 28, y, pal.dim);   // 40px holds a two-digit count
            font(26, 700);
            text(String(d.counts[col.c][k]), x + sub, y, pal.cls[k] || pal.text, 'right');
        });
    }

    // the same squash and two-tone fill as the page's graph
    const gx = P, gy = 530, gw = W - 2 * P, gh = 60, mid = gy + gh / 2;
    ctx.fillStyle = pal.hair; ctx.fillRect(gx, gy, gw, gh / 2);
    ctx.fillStyle = pal.line; ctx.fillRect(gx, mid, gw, gh / 2);
    const pts = d.evals.length ? d.evals : [0];
    const px = (i) => gx + (pts.length === 1 ? 0 : (i / (pts.length - 1)) * gw);
    const py = (cp) => mid - (gh / 2) * 0.94 * Math.tanh(Math.max(-2500, Math.min(2500, cp)) / 400);
    ctx.beginPath();
    ctx.moveTo(gx, mid);
    pts.forEach((cp, i) => ctx.lineTo(px(i), py(cp)));
    ctx.lineTo(gx + gw, mid);
    ctx.closePath();
    ctx.globalAlpha = 0.72;
    ctx.fillStyle = pal.text;
    ctx.fill();
    ctx.globalAlpha = 1;

    font(18, 400);
    text('Mephisto game review', W - P, 616, pal.mute, 'right');
}

function shareCanvas() {
    const cv = document.createElement('canvas');
    cv.width = CARD_W;
    cv.height = CARD_H;
    drawShareCard(cv.getContext('2d'), cardData(), cardPalette());
    return new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error('the canvas gave no image')), 'image/png'));
}

async function copyCard() {
    if (!report) return;
    try {
        // the promise itself keeps the click's user activation alive while the PNG encodes
        await navigator.clipboard.write([new ClipboardItem({'image/png': shareCanvas()})]);
        shareNote(tr('rv.image_copied', 'Image copied.'));
    } catch (e) { shareNote(tr('rv.image_copy_failed', 'Could not copy the image: {e}', {e: e.message || e}), true); }
}

async function saveCard() {
    if (!report) return;
    try {
        saveBlob(await shareCanvas(), fileStem() + '.png');
        shareNote('');
    } catch (e) { shareNote(tr('rv.image_draw_failed', 'Could not draw the image: {e}', {e: e.message || e}), true); }
}

// ---- chess.com import -------------------------------------------------------------------------
// Public archive API, no key. An extension page is free of the page CORS rules, and chess.com never
// sees the request beside a live game.

// `missing` is filled with the months ("12.2026") that could not be read while the other one could.
async function fetchChesscom(user, missing = []) {
    const clean = String(user || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!clean) throw new Error('Type a chess.com username first.');
    const read = async (url) => {
        let r;
        try {
            // a minute, body included: a bullet player's month is megabytes
            r = await fetch(url, {signal: AbortSignal.timeout(60000)});
            if (r.ok) return await r.json();
        } catch (e) { throw new Error(tr('rv.fetch_no_answer', 'chess.com did not answer. Check your connection and try again.')); }
        throw new Error(r.status === 404 && url.endsWith('/archives') ? `No chess.com player called "${clean}".`
            : r.status === 429 ? 'chess.com is rate-limiting; wait a minute and try again.'
            : `chess.com answered ${r.status}`);
    };
    const arch = await read(`https://api.chess.com/pub/player/${clean}/games/archives`);
    const urls = (arch.archives || []).slice(-2).reverse(); // this month and last
    if (!urls.length) throw new Error(`No public games found for "${clean}".`);
    const out = [];
    let failed = null;
    for (const u of urls) {
        // a failed month is not an empty one: the newest games would be gone without a word
        const month = await read(u).catch(e => { failed = failed || e; missing.push(u.split('/').slice(-2).reverse().join('.')); return null; });
        // a month runs oldest first: newest first here, or the 40 cap cut this month's newest
        for (const g of [...(month?.games || [])].reverse()) if (g.pgn) out.push(g.pgn);
        if (out.length >= 40) break;
    }
    if (!out.length) throw failed || new Error(`No games with a PGN in "${clean}"'s last two months.`);
    return out.slice(0, 40).join('\n\n');
}

// Lichess's public export answers PGN with [%clk], and [%eval] in a game somebody had analysed there. Standard chess only (perfType): the board,
// openings and phases are standard.
async function fetchLichess(user) {
    const clean = String(user || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!clean) throw new Error('Type a lichess username first.');
    const r = await fetch(`https://lichess.org/api/games/user/${clean}?max=40&clocks=true&evals=true`
                          + '&perfType=ultraBullet,bullet,blitz,rapid,classical,correspondence',
                          {headers: {Accept: 'application/x-chess-pgn'}});
    if (r.status === 404) throw new Error(`No lichess player called "${clean}".`);
    if (r.status === 429) throw new Error('lichess is rate-limiting; wait a minute and try again.');
    if (!r.ok) throw new Error(`lichess answered ${r.status}`);
    const text = (await r.text()).trim();
    if (!text) throw new Error(`No games found for "${clean}".`);
    return text;
}

function loadPgnText(text) {
    const el = $('rv_pgn');
    // A fetch, file or clipboard read that lands after the user left Review finds no page: parsing
    // '' would wipe `games` and throw on the missing picker row, and that TypeError came back in red
    // on the next visit. The text is dropped; the revisit starts from its own state.
    if (!el) return;
    el.value = text;
    parsePgnBox();
}

// The PGN box and its picked game as last left. The module outlives the page's DOM; a report keeps only
// its own game, so a revisit showed one of 40, and with no report an empty box.
let boxText = '', boxPick = '0';

// `pick`: the game index to re-select after the rebuild (the input listener's Event is ignored).
// `restoring`: the same text is put back, so the Game type stands: it may have been set by hand since.
function parsePgnBox(pick, restoring) {
    const text = $('rv_pgn')?.value || '';
    games = text.trim() ? Core.parsePgn(text) : [];
    markGameRules(games);
    const sel = $('rv_game_select');
    const row = $('rv_games_row');
    if (games.length > 1) {
        sel.innerHTML = games.map((g, i) => {
            const t = g.tags;
            // DD.MM.YYYY like the header and batch table; an all-unknown '????.??.??' shows nothing
            const date = Core.formatDate(t.Date);
            return `<option value="${i}">${esc(`${i + 1}. ${t.White || '?'} - ${t.Black || '?'}`
                + `  ${g.result}${date ? '  ' + date : ''}`)}</option>`;
        }).join('');
        if (typeof pick === 'string' && +pick < games.length) sel.value = pick;
        row.classList.remove('hidden');
    } else {
        row.classList.add('hidden');
    }
    if (!text.trim()) note('');
    else if (!games.length) note(tr('rv.no_games', 'No games found in that text. A PGN needs at least one move.'), true);
    else note((games.length === 1
            ? tr('rv.one_game_read', '1 game read - {n} moves.', {n: Math.ceil(games[0].moves.length / 2)})
            : tr('rv.games_read', '{n} games read.', {n: games.length}))
        + (restoring ? '' : detectVariantFrom(selectedGame())));
    boxText = text;
    boxPick = games.length > 1 ? sel.value || '0' : '0';
    syncRunAll();
}

// shown only with more than one game and only where Analyse game shows
function syncRunAll() {
    const all = $('rv_run_all');
    if (!all) return;
    all.classList.toggle('hidden', games.length < 2 || !!$('rv_run')?.classList.contains('hidden'));
}

function selectedGame() {
    if (!games.length) return null;
    // off the page (a pick made during a run is synced after it) the pick left behind counts
    const sel = $('rv_game_select');
    const i = games.length > 1 ? +(sel ? sel.value || 0 : boxPick) : 0;
    return games[i] || games[0];
}

// Chess.com's coach's words for one reviewed game (applyEeProse), when Explain is on. Standard chess only:
// eeCommands sets UCI_Variant chess, so a variant game came back about another game or as a 180 s timeout.
async function addCoachProse(built, game, rig, onProgress) {
    if (!cfg('rv_explain') || cancel || (rig?.opts?.variant || 'chess') !== 'chess') return;
    if (built.carried) {   // it reads lines, and most positions here have a score only
        built.prose = {error: tr('rv.ee_needs_full', 'the scores came from the PGN, and the coach needs a full search')};
        return;
    }
    const assets = await eeCached();
    if (!assets) {
        built.prose = {error: tr('rv.ee_not_downloaded', 'the explanation engine is not downloaded - set Review with to chess.com\u2019s classifier and download it there')};
        return;
    }
    onProgress(tr('rv.p_coach', 'asking chess.com\u2019s coach'));
    // A Stop here keeps the finished analysis and says the commentary was stopped
    // ("No commentary: Stopped."); it used to wait out the coach and show it all beside "Stopped.".
    try {
        applyEeProse(built, await eeRun(assets, eeCommands({
            positions: built.positions, moves: built.moves,
            whiteElo: eeElo(game.tags, 'w'), blackElo: eeElo(game.tags, 'b'),
            result: game.tags?.Result || '*', userColor: 'white',
        }), {isCancelled: () => cancel}));
    } catch (e) { built.prose = {error: cancel ? stoppedNote() : String(e.message || e)}; }
}

// The line under a finished run: an engine failure, skipped games, a Stop, or a strength estimate cut short.
function noteRunEnd(done, skipped, n, engineFailure) {
    const skips = skipped.join('; ');
    if (engineFailure) note(tr('rv.end_engine_failed', 'The engine failed in {what} - stopped after {done} of {n} games.', {what: engineFailure, done: done.length, n})
                            + (skipped.length ? tr('rv.end_skipped_before', ' Skipped before that: {list}', {list: skips}) : ''), true);
    else if (skipped.length) note(tr('rv.end_skipped', 'Skipped {k} of {n}: {list}', {k: skipped.length, n, list: skips})
                             + (done.length + skipped.length < n ? tr('rv.end_then_stopped', ' - then stopped.') : ''), true);
    else if (done.length < n) note(tr('rv.end_stopped_after', 'Stopped after {done} of {n} games.', {done: done.length, n})
        + (done[done.length - 1].strengthStopped ? tr('rv.end_last_no_strength', ' The last one has no strength estimate: it was stopped before it finished.') : ''));
    else if (done[done.length - 1].strengthStopped) note(tr('rv.end_strength_stopped', 'Stopped: the strength estimate did not finish, so this report has none.'));
}

// ---- the player's own games, kept (review-store.js) and practised (review-practice.js) ------------
const practice = self.MephistoReviewPractice.createPractice({$, esc, tr, makeBoard, watchBoardSize, drawArrows, attemptBits, lineHtml: (fen, l) => lineHtml(fen, l, 'chess')});
const myNames = () => String(cfg('rv_me') || '').split(/[\s,;]+/).filter(Boolean);

// After each game our own engines reviewed: standard chess only, and only when the names say which side was the player's.
async function keepGame(built) {
    const Store = self.MephistoReviewStore;
    if (!cfg('rv_keep') || (built.opts.variant || 'chess') !== 'chess') return;
    const {tags} = built.game, side = Store.mySide(tags, myNames());
    if (!side) return practice.refresh(tr('rv.keep_not_mine', 'Not kept: your usernames do not tell which side of {white} - {black} was yours. ', {white: tags.White || '?', black: tags.Black || '?'}));
    // a full disk must not cost the review
    try { await Store.keep(built, side); practice.refresh(); } catch (e) { practice.failed(e); }
}

function wirePractice() {
    const names = $('rv_me'), keep = $('rv_keep');
    names.value = cfg('rv_me') || '';
    names.addEventListener('change', () => setCfg('rv_me', names.value.trim()));
    keep.checked = !!cfg('rv_keep');
    keep.addEventListener('change', () => setCfg('rv_keep', keep.checked));
    $('rv_practise').addEventListener('click', () => practice.start());
    $('rv_keep_clear').addEventListener('click', async () => {
        if (!confirm(tr('rv.keep_clear_ask', 'Delete every kept game and your practice results? This cannot be undone.'))) return;
        practice.stop();
        try { await self.MephistoReviewStore.clear(); await practice.refresh(); } catch (e) { practice.failed(e); }
    });
    practice.stop();   // a board drawn into the page before this one
    practice.refresh();
}

// The box and pick the running job started from: onRun drops `report`, so a mid-run revisit had
// an empty box (Analyse game re-ran a list nobody could see). Read only while `running`.
let runInputText = '', runInputPick = '0';

// `all`: a per-click choice; a stored toggle silently turned later pastes into N analyses.
async function onRun(all = false) {
    if (running) return;
    // a chess.com answer landing mid-run took the board, and this run's end replaced it with the engine report
    if (ccrInFlight) return note(tr('rv.ccr_wait', 'A chess.com review is still on its way. Wait for its answer first.'), true);
    if (!games.length) return note(tr('rv.paste_pgn', 'Paste a PGN first.'), true);
    // Four-player takes its own lane (review-4pc.js): no chess.js positions, 8x8 board or human pass.
    // The GAME decides: setCfg's cache write can land after the click. A new run is a new game's report,
    // so the old one goes first, before the four-player branch too.
    for (const id of ['rv-report', 'rv-indicators', 'rv-human', 'rv-strength', 'rv-batch']) $(id)?.classList.add('hidden');
    report = null; batchReports = null;   // nothing left for Export, Share or the arrow keys
    practice.stop();   // its searches would take the review's cores
    runInputText = $('rv_pgn')?.value || ''; runInputPick = $('rv_game_select')?.value || '0';
    if ($('rv_export')) $('rv_export').disabled = true;
    if ($('rv_fit')) $('rv_fit').disabled = true;
    // its buttons name the old report's players, and its line speaks of the old report
    for (const id of ['rv_fit_pick', 'rv_fit_status']) $(id)?.classList.add('hidden');
    if (is4pcGame || String(cfg('rv_variant')) === '4pc') return run4pcReview();
    const batch = all === true && games.length > 1;
    const list = batch ? games : [selectedGame()];
    running = true;
    cancel = false;
    $('rv_run').disabled = true;
    if ($('rv_run_all')) $('rv_run_all').disabled = true;
    $('rv_stop').disabled = false;
    note('');
    let rig = null;
    try {
        progress(0, tr('rv.p_starting', 'starting the engine'));
        rig = await startRig(undefined, batch ? list[0]?.rules : undefined);
        const done = [], skipped = [];
        let engineFailure = null;
        for (let g = 0; g < list.length; g++) {
            if (cancel) break;
            // a batch game with other rules gets engines for them; one that will not start ends the batch
            const rules = batch ? list[g].rules : null;
            if (rules && rig.opts?.variant !== rules) {
                disposeRig(rig);
                rig = null;
                try { rig = await startRig(undefined, rules); } catch (e) {
                    if (!done.length) throw e;
                    if (!cancel) engineFailure = tr('rv.game_failed', 'game {n} ({e})', {n: g + 1, e: String(e.message || e)});
                    break;
                }
            }
            const label = batch ? tr('rv.p_game_of', 'game {i} of {n} - ', {i: g + 1, n: list.length}) : '';
            // each game gets its own slice of the bar, so forty games do not sit at 2%
            const base = g / list.length, span = 1 / list.length;
            let built;
            try {
                built = await runReview(list[g], rig,
                    (frac, what) => progress(base + frac * span, label + what));
            } catch (e) {
                // a Stop throws from inside a game; the finished games are still a result
                if (cancel && done.length) break;
                // One game that will not replay is skipped, not fatal. Only a replay: a failed engine fails every
                // later game the same way after its full backstop, so it ends the batch and keeps the finished games.
                const what = tr('rv.game_failed', 'game {n} ({e})', {n: g + 1, e: String(e.message || e)});
                if (batch && !cancel && e.replayFailed) { skipped.push(what); continue; }
                if (batch && !cancel && done.length) { engineFailure = what; break; }
                throw e;
            }
            built.pgnText = gameText(list[g]);
            await addCoachProse(built, list[g], rig, (what) => progress(base + span * 0.97, label + what));
            done.push(built);
            await keepGame(built);
        }
        if (!done.length) throw new Error(skipped.length ? tr('rv.none_reviewed', 'No game could be reviewed: {list}', {list: skipped.join('; ')}) : 'stopped');
        batchReports = batch ? done : null;
        report = done[done.length - 1];
        report.pgnText = report.pgnText || ($('rv_pgn')?.value || '');
        renderReport();
        renderBatch();
        progress(1, batch ? tr('rv.p_games_done', '{n} games analysed', {n: done.length}) : tr('rv.p_done', 'done'));
        noteRunEnd(done, skipped, list.length, engineFailure);
        $('rv-report')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    } catch (e) {
        if (cancel) note(stoppedNote());
        else note(String(e.message || e), true);
        progress(0, '');
        $('rv_progress_wrap')?.classList.add('hidden');
    } finally {
        disposeRig(rig);
        running = false;
        cancel = false;
        settleStopNote();
        // the page is re-injected per route; the run is module state and outlives its DOM
        if ($('rv_run')) $('rv_run').disabled = false;
        if ($('rv_run_all')) $('rv_run_all').disabled = false;
        if ($('rv_stop')) $('rv_stop').disabled = true;
    }
}

// ---- chess.com online review -----------------------------------------------------------------
// All four Strength tiers returned a byte-identical review (Diamond account, cache defeated), so every
// request asks for Standard. CCR_CLASS was mapped from a full capture (76 moves, both sides' counts,
// ten named moves agree); 11 = forced, the only-legal-move tier.
const CCR_TIER = {Fast: 1, Standard: 2, Deep: 3, Maximum: 4};
const CCR_TIER_SENT = 'Standard';

const CCR_CLASS = {
    1: 'book', 2: 'brilliant', 3: 'great', 4: 'best', 5: 'excellent', 6: 'good',
    7: 'inaccuracy', 8: 'mistake', 9: 'blunder', 10: 'miss', 11: 'forced',
    // their protobuf enum's TRICKY (web bundle, 15.12.2026); their site shows it only behind a flag
    20: 'tricky',
};
function renderCcrReview(r, pgnText) {
    const lines = [];
    if (r.opening?.name) lines.push(`${r.opening.name}${r.opening.eco ? ` (${r.opening.eco})` : ''}`);
    if (r.accuracy) lines.push(`Accuracy   White ${(+r.accuracy.white).toFixed(1)}   Black ${(+r.accuracy.black).toFixed(1)}`);
    if (r.ratings && r.ratings.white != null && r.ratings.black != null)
        lines.push(`Rating     White ${r.ratings.white}   Black ${r.ratings.black}`);
    if (r.summaryLine) lines.push(r.summaryLine);
    lines.push('');
    let sans = [];
    try { sans = (Core.parsePgn(pgnText)[0]?.moves || []).map(m => typeof m === 'string' ? m : m.san); } catch (e) { /* */ }
    r.moves.forEach((m, i) => {
        const label = `${Math.floor(i / 2) + 1}.${i % 2 ? '..' : ''} ${sans[i] || (m.from + m.to) || '?'}`.padEnd(9);
        const cls = (CCR_CLASS[m.classification] || `#${m.classification}`).padEnd(9);
        lines.push(`${label} ${cls} ${m.commentary || ''}`.trimEnd());
    });
    return lines.join('\n');
}

// Mate re-encoded as toWhiteCp does, so scoreText prints it. `mover`: mate 0 on the mating move
// carries no sign on the wire, so a Black mate arrived as White winning.
function ccrLines(rm, mover) {
    if (!rm) return [];
    if (rm.mateIn != null) {
        const cp = rm.mateIn === 0 ? (mover === 'b' ? -Core.MATE_CP : Core.MATE_CP)
            : rm.mateIn > 0 ? Core.MATE_CP - rm.mateIn : -(Core.MATE_CP + rm.mateIn);
        return [{cp, mate: rm.mateIn, pv: []}];
    }
    return rm.cp == null ? [] : [{cp: rm.cp, mate: null, pv: []}];
}

// A decoded chess.com review in the engine path's report shape, so the same widgets draw it.
// Positions come from replaying the PGN (they send squares, not FENs), zipped by ply.
function buildCcrReport(review, pgnText) {
    const parsed = Core.parsePgn(pgnText)[0];
    if (!parsed || !parsed.moves.length) return null;
    const t = parsed.tags || {};
    let chess;
    try { chess = new Chess('chess', parsed.startFen || undefined); } catch (e) { return null; }
    // review.moves[0] is the position AFTER move 1, so the start gets no line
    const positions = [{fen: chess.fen(), lines: []}];
    const moves = [];
    parsed.moves.forEach((rec, i) => {
        const san = typeof rec === 'string' ? rec : rec.san;
        const mv = tryMove(chess, san);
        if (!mv) return;
        const rm = review.moves[i] || {};
        moves.push({
            ply: i,
            color: mv.color === 'w' ? 'w' : 'b',
            san: mv.san,
            uci: mv.from + mv.to + (mv.promotion || ''),
            klass: CCR_CLASS[rm.classification] || 'good',
            commentary: rm.commentary || '',
            // null, not 0: Fit Humanize reads 0 as "found the best move"
            cpLoss: null,
        });
        // their score for a move is the eval of the position it leads to, white-relative
        positions.push({fen: chess.fen(), lines: ccrLines(rm, mv.color)});
    });
    if (!moves.length) return null;
    const stub = (color) => ({moves: moves.filter(m => m.color === color).length, acpl: null, top1: null, secMedian: null});
    return {
        game: {...parsed, tags: t, result: parsed.result || t.Result || '*'},   // its moves keep the clocks, for reportPgn
        positions, moves,
        book: {plies: 0, name: review.opening?.name || ''},
        opts: {multipv: 1, variant: 'chess'},
        phases: {},
        accuracy: {w: review.accuracy ? +review.accuracy.white : null,
                   b: review.accuracy ? +review.accuracy.black : null},
        counts: {w: countClasses(moves, 'w'), b: countClasses(moves, 'b')},
        indicators: {w: stub('w'), b: stub('b')},
        ccr: true, ccrStrength: null,
        pgnText,   // so a revisit refills the PGN box instead of emptying it
        at: new Date().toISOString(),
    };
}

// ---- chess.com's classifier, run locally --------------------------------------------------------
// The offline way to get chess.com's own verdict: our engine's evals, their explanation engine's
// classes (ee-host.js). The full report stays, since we have every line we searched.
const EE_DEPTH = 10;      // chess.com's own budget, measured: `go depth 10`
const EE_MULTIPV = 2;     // ...with MultiPV 2, which is what the classifier is fed
const EE_THREADS = 1;     // ...on one thread, as their four single-threaded workers each do

// chess.com's own review is not reproducible (four workers share a TT by timing). Ten games vs
// their bots, 320 plies, each reviewed by them twice: ours vs theirs 308/320 = 96.2%, theirs vs
// itself 301/320 = 94.1% (the ceiling), CAPS apart mean 0.32 / median 0.17 / worst 1.94. Ours is
// deterministic, so nothing is left to chase.
// Without their Stockfish, the full net: 91/104 vs Stockfish 18 Small's 88/104 over three games
// (measured on stockfish-dev, not re-measured on 19, which is the full net now).
const EE_ENGINE = 'stockfish-19-nnue';
// named from the table, so the status and the Stockfish row say what actually searched
const eeEngineLabel = () => ENGINES.find(e => e.id === EE_ENGINE)?.label || EE_ENGINE;

function eeElo(tags, color) {
    const raw = Number(tags?.[color === 'w' ? 'WhiteElo' : 'BlackElo']);
    // their default with no rating; the engine is Elo-sensitive (600 and 2000 classify differently)
    return Number.isFinite(raw) && raw > 0 ? raw : 1500;
}

// Their judgements over ours; the engine numbers stay exactly as searched.
function applyEeVerdict(built, verdict) {
    const pos = verdict.positions || [];
    built.moves.forEach((m, i) => {
        const p = pos[i + 1] || pos[i];               // their array is offset by the start position
        if (!p) return;
        m.klass = EE_CLASS[p.classificationName] || 'good';
        if (typeof p.caps2 === 'number') m.acc = p.caps2;
        const say = p.playedMove?.speech;
        if (say && (say.personal || say.impersonal)) m.commentary = say.personal || say.impersonal;
    });
    const caps = verdict.CAPS || {};
    built.accuracy = {w: caps.white ? caps.white.all : null, b: caps.black ? caps.black.all : null};
    built.counts = {w: countClasses(built.moves, 'w'), b: countClasses(built.moves, 'b')};
    if (verdict.book?.name) built.book = {...built.book, name: verdict.book.name};
    built.ee = {version: eeInstalled, summary: verdict.gameSummary || '',
                elo: {w: verdict.whiteElo, b: verdict.blackElo},
                effectiveElo: {w: verdict.reportCard?.white?.effectiveElo ?? null,
                               b: verdict.reportCard?.black?.effectiveElo ?? null}};
    return built;
}

// Their words over our numbers: only the coach sentences and the summary; every number stays ours.
// The classifier is engine-agnostic (eeCommands feeds it `variation <pv> cp <n> depth <d>`).
// `disagreed` is shown: their sentence is about their label, which can differ from ours.
function applyEeProse(built, verdict) {
    const pos = verdict.positions || [];
    let got = 0, disagreed = 0;
    built.moves.forEach((m, i) => {
        const p = pos[i + 1] || pos[i];               // their array is offset by the start position
        if (!p) return;
        const say = p.playedMove?.speech;
        if (say && (say.personal || say.impersonal)) { m.commentary = say.personal || say.impersonal; got++; }
        const theirs = EE_CLASS[p.classificationName];
        if (theirs && m.klass && theirs !== m.klass) { m.classAlt = theirs; disagreed++; }
    });
    built.prose = {version: eeInstalled, summary: verdict.gameSummary || '', got, disagreed,
                   of: built.moves.length};
    return built;
}

function renderCcrReport(strengthLabel) {
    if (!report) return;
    report.ccrStrength = strengthLabel || null;
    // no Review DOM: the revisit's renderReport comes back here
    if (!$('rv-report')) return;
    $('rv-report').classList.remove('hidden');
    $('rv_export').disabled = true;                                    // no engine export
    $('rv_fit').disabled = true;                                       // no cp losses to fit
    for (const id of ['rv-indicators', 'rv-strength', 'rv-human', 'rv_turning', 'rv_time_wrap', 'rv_clock'])
        $(id)?.classList.add('hidden');                                // engine-only readings
    renderHeader();
    renderCards();
    renderGraph();
    renderMoves();
    ensureBoard();
    showPly(report.moves.length);
}

function buildCcrGame(pgnText) {
    const parsed = Core.parsePgn(pgnText)[0];
    if (!parsed || !parsed.moves.length) return {error: 'no game in that text'};
    const t = parsed.tags || {};
    const idx = (sq) => (sq.charCodeAt(0) - 96) + (Number(sq[1]) - 1) * 8;
    const PROMO = {n: 1, b: 2, r: 3, q: 4};   // n, r, q each verified from a capture; b bracketed between
    // guarded as in buildCcrReport: a board-only [FEN] throws in chess.js, which left the button
    // stuck on "Asking…"
    let chess;
    try { chess = new Chess('chess', parsed.startFen || undefined); } catch (e) {
        return {error: 'could not read the start position ([FEN] tag) - is it a full FEN?'};
    }
    // The request has no field for a start position, so theirs would replay these moves from the normal one:
    // a wrong review, and one of the account's daily few. The normal FEN written out is fine, whatever its counters.
    if (parsed.startFen && parsed.startFen.trim().split(/\s+/).slice(0, 4).join(' ') !== 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')
        return {error: tr('rv.ccr_custom_start', 'This game has its own start position, which cannot be sent to chess.com, so nothing was sent. Review it with Mephisto\u2019s engine instead.')};
    const moves = [];
    for (const rec of parsed.moves) {
        const san = typeof rec === 'string' ? rec : rec.san;
        const mv = tryMove(chess, san);
        if (!mv) return {error: `could not replay "${san}" - is this legal, standard chess?`};
        const m = {from: idx(mv.from), to: idx(mv.to), clockMs: (rec && rec.clk != null) ? Math.round(rec.clk * 1000) : 0};
        if (mv.promotion) m.promo = PROMO[mv.promotion] || PROMO.q;
        if (mv.flags && (mv.flags.includes('k') || mv.flags.includes('q'))) {
            const rank = mv.from[1];
            const king = mv.flags.includes('k');
            m.castle = {rookFrom: idx((king ? 'h' : 'a') + rank), rookTo: idx((king ? 'f' : 'd') + rank)};
        }
        moves.push(m);
    }
    const now = Date.now();
    return {
        moves,
        white: {elo: Number(t.WhiteElo) || 0, name: t.White || 'White'},
        black: {elo: Number(t.BlackElo) || 0, name: t.Black || 'Black'},
        tcMs: Number(/^(\d+)/.exec(t.TimeControl || '')?.[1] || 0) * 1000,
        gameId: Number(/chess\.com\/game\/live\/(\d+)/.exec(t.Link || '')?.[1] || 0),
        winner: t.Result === '1-0' ? 1 : t.Result === '0-1' ? 2 : 0,
        reqUuid: (crypto.randomUUID ? crypto.randomUUID() : `${now}-${Math.random()}`),
        ts: Math.floor(now / 1000),
        ns: (now % 1000) * 1e6,
        // f3 on the wire; a constant in every capture of theirs
        strength: 10,
        tier: CCR_TIER[CCR_TIER_SENT],
        coach: 'Botez_coach',
        locale: 'en-US',
    };
}

// A parsed game back to PGN text: numbering follows the start FEN, tag values are escaped.
function gameText(game) {
    return Core.annotatedPgn({tags: game.tags, result: game.result, startFen: game.startFen,
                              moves: game.moves.map(m => ({san: m.san, clk: m.clk}))});
}

// The budget is a -/+ BOX in each mode's natural units (plies, seconds), stepping by the input's step.

// Each mode remembers its own number; `rv_limit_value` stays the ACTIVE budget the run reads (plies
// or ms).
const PER_KIND_KEY = {depth: 'rv_limit_depth', time: 'rv_limit_time'};
const TIME_DEFAULT_MS_UI = 500;      // 0.5s, the review's default time budget

function storedFor(kind) {
    const raw = MephistoConfig.get(PER_KIND_KEY[kind]);
    const v = raw == null || raw === '' ? null : +JSON.parse(raw);
    if (v && isFinite(v)) return v;
    return kind === 'depth' ? DEPTH_DEFAULT : TIME_DEFAULT_MS_UI;
}

// The preset select follows the box: a typed depth that is a preset shows as it, anything else as
// Custom, which is listed only while it is the truth.
function syncDepthPreset() {
    const sel = document.getElementById('rv_depth_preset');
    if (!sel) return;
    const depthMode = (document.getElementById('rv_limit_kind')?.value === 'depth');
    const now = depthMode ? String(parseInt(document.getElementById('rv_limit_num')?.value) || '') : '';
    sel.value = now && [...sel.options].some(o => o.value === now) ? now : '';
    for (const o of sel.options) if (o.value === '') o.hidden = sel.value !== '';
}

// Tetrarch searches by time (a depth means something else there, and a sent search cannot be
// stopped), so 4-player puts the row on Time and greys Depth. A replaced Depth returns afterwards
// (this visit only); a hand-picked Time stays.
let budgetKindBefore4pc = null;
function syncBudgetFor4pc(fourPc) {
    const sel = document.getElementById('rv_limit_kind');
    if (!sel) return;
    const depthOpt = [...sel.options].find(o => o.value === 'depth');
    if (depthOpt) depthOpt.disabled = fourPc;
    let to = null;
    if (fourPc && sel.value === 'depth') { budgetKindBefore4pc = 'depth'; to = 'time'; }
    else if (!fourPc && budgetKindBefore4pc) { if (sel.value === 'time') to = budgetKindBefore4pc; budgetKindBefore4pc = null; }
    if (!to) return;
    sel.value = to;
    setCfg('rv_limit_kind', to);
    syncLimitUi();
    syncDepthPreset();
}

// `typing`: stored but not written back: clamping a half-typed number turned `0` into `0.1` and
// `1.5` into 15 or 0.6. `change` clamps and writes back.
function syncLimitUi(fromInput, typing = false) {
    const kind = $('rv_limit_kind').value;
    const num = $('rv_limit_num');
    if (typing && !isFinite(parseFloat(num.value))) return;
    const isD = kind === 'depth';
    num.step = isD ? 1 : 0.5;            // the -/+ buttons read this
    // The arrow keys step from min, so a 0.1 min put them on 0.6, 1.1 while the buttons gave 1.5
    // from the default 1. A 0 min keeps both on whole halves; the clamp below keeps 0.1 the floor.
    num.min = isD ? 1 : 0;
    num.max = isD ? 40 : 300;
    const unit = $('rv_limit_unit');
    if (unit) unit.hidden = isD;         // a depth is a bare ply count; a time is seconds
    let disp = fromInput ? parseFloat(num.value)
                         : (isD ? storedFor('depth') : storedFor('time') / 1000);
    if (!isFinite(disp)) disp = isD ? DEPTH_DEFAULT : TIME_DEFAULT_MS_UI / 1000;
    disp = isD ? Math.max(1, Math.min(40, Math.round(disp)))
               : Math.max(0.1, Math.min(300, Math.round(disp * 10) / 10));   // 0.1s resolution
    if (!typing) num.value = String(disp);
    const value = isD ? disp : Math.round(disp * 1000);   // internal: plies or ms
    $('rv_limit_value').value = value;
    setCfg('rv_limit_value', value);
    setCfg(PER_KIND_KEY[kind], value);
    updateEngineOptions();
}

// A native engine is disabled for ONE reason only: its host is not installed (an old host falls
// back to the time cap in Depth mode).
function updateEngineOptions() {
    const sel = $('rv_engine');
    if (!sel) return;
    // The STORED engine is what gets checked: a fairy Game type shows Fairy-Stockfish without saving
    // it, so checking the shown one let a gone host survive, and back on Chess the select showed it
    // greyed out and Analyse failed to start it. Write only when the stored one has become unavailable.
    const stored = String(cfg('rv_engine'));
    const shown = sel.value || stored;   // the select starts empty
    sel.innerHTML = ENGINES.filter(e => !e.only).map(e => {
        // only a host that ANSWERED "not here": a slow start is no verdict, and greying it out here
        // overwrote the saved engine below
        const missing = e.kind === 'native' && nativeAvailable?.[e.id] === false;
        return `<option value="${e.id}"${missing ? ' disabled' : ''}>`
            + `${esc(e.label + (missing ? tr('rv.host_missing', ' - host not installed') : ''))}</option>`;
    }).join('');
    const usable = (id) => [...sel.options].some(o => o.value === id && !o.disabled);
    const keep = usable(stored) ? stored : ([...sel.options].find(o => !o.disabled)?.value || ENGINES[0].id);
    if (keep !== stored) setCfg('rv_engine', keep);
    sel.value = shown !== stored && usable(shown) ? shown : keep;
}

function bindNumber(id, key) {
    const el = $(id);
    if (!el) return;
    el.value = cfg(key);
    el.addEventListener('change', () => {
        const n = Core.clamp(+el.value || CFG_DEFAULTS[key], +el.min || 0, +el.max || 1e9);
        el.value = n;
        setCfg(key, n);
    });
}

// CPU use: each level runs N one-thread engines (positions are independent; timings in engines.js).
// Not stored: read back from rv_workers / rv_threads / rv_hash, so hand-set values show as Custom.
// Every level is reproducible at a depth budget, since each position starts from an empty hash.
function cpuLevels(cores = navigator.hardwareConcurrency || 4) {
    const {normal, high} = reviewEngines(cores);
    return {
        low:    {rv_workers: 1, rv_threads: 1, rv_hash: 64},
        normal: {rv_workers: normal, rv_threads: normal, rv_hash: 256},
        high:   {rv_workers: high, rv_threads: high, rv_hash: 256},
    };
}

function cpuLevelOf(get, levels) {
    return Object.keys(levels).find(k => Object.entries(levels[k]).every(([key, v]) => +get(key) === v)) || '';
}

function wireCpuUse() {
    const sel = $('rv_cpu');
    if (!sel) return;
    const levels = cpuLevels();
    // the counts depend on this machine, so the labels are written here
    for (const o of sel.options) {
        if (o.value === 'normal') o.textContent = tr('rv.cpu_normal', 'Normal - {n} engines', {n: levels.normal.rv_workers});
        if (o.value === 'high') o.textContent = tr('rv.cpu_high', 'High - {n} engines', {n: levels.high.rv_workers});
    }
    // no third level where High would start the same engines as Normal
    const high = [...sel.options].find(o => o.value === 'high');
    if (high) high.hidden = levels.high.rv_workers === levels.normal.rv_workers;
    const sync = () => {
        sel.value = cpuLevelOf(cfg, levels);
        for (const o of sel.options) if (o.value === '') o.hidden = sel.value !== '';
        refreshLimitWarnings($('rv_limits_warn'), cfg('rv_threads'), cfg('rv_hash'));
    };
    sel.addEventListener('change', () => {
        const lv = levels[sel.value];
        if (!lv) return;
        for (const [k, v] of Object.entries(lv)) setCfg(k, v);
        sync();
    });
    sync();
}

function bindSteppers() {
    document.querySelectorAll('.set-step-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const input = btn.parentElement.querySelector('input[type=number]');
            if (!input) return;
            const step = +btn.dataset.step || 1;
            const next = (+input.value || 0) + step * (Math.abs(step) === 1 ? (+input.step || 1) : 1);
            input.value = Core.clamp(next, +input.min || 0, +input.max || 1e9);
            input.dispatchEvent(new Event('change', {bubbles: true}));
        });
    });
}

function bindHumanUi() {
    const sel = $('rv_human');
    // the bands come from ONE list, so a new net is named once
    const band = $('rv_maia_band');
    band.innerHTML = MAIA_BANDS.map(b => `<option value="${b}">${b}</option>`).join('');
    const sync = () => {
        band.classList.toggle('hidden', sel.value !== 'maia');
        // shared by every dial model; the id keeps Maia-3's name because it is the stored key
        $('rv_maia3_wrap').classList.toggle('hidden', !takesRating(sel.value));
        const steps = ratingSteps(sel.value);
        const box = $('rv_maia3_elo');
        if (box) { box.min = steps[0]; box.max = steps[steps.length - 1]; }
    };
    sel.value = cfg('rv_human');
    sel.addEventListener('change', () => { setCfg('rv_human', sel.value); sync(); });
    band.value = cfg('rv_maia_band');
    band.addEventListener('change', () => setCfg('rv_maia_band', band.value));
    sync();
}

// ---- the Review page's three download rows: chess.com's classifier, their Stockfish, their human-move model ----
const eeSay = (t, bad) => statusLine('rv_ee_status', t, bad);
const mb = (bytes) => (bytes / 1048576).toFixed(1);
const downloading = (got, total) => (total ? tr('rv.dl_of', 'Downloading\u2026 {got} MB of {total} MB', {got: mb(got), total: mb(total)})
    : tr('rv.dl_mb', 'Downloading\u2026 {got} MB', {got: mb(got)}));
const sfSay = (t, bad) => statusLine('rv_sf_status', t, bad);
// the row follows the TIER: the post-game card needs SF 18 Lite, the Game Review budgets SF 16.1 Lite
const sfBuildNow = () => eeTier(cfg('rv_ee_tier')).build;
const sfNiceName = (b) => b === SF16_BUILD ? 'Stockfish 16.1' : 'Stockfish 18 Lite';
const sfSize = (b) => b === SF16_BUILD ? '69 MB' : '7.3 MB';   // as the button's own markup and tooltip say
const charmSay = (t, bad) => statusLine('rv_charm_status', t, bad);
// a Download button: off while `load` runs, then `sync`; a failure goes on its status line
const wireDownload = (id, say, load, sync) => $(id)?.addEventListener('click', async () => {
    const btn = $(id);
    btn.disabled = true;
    try {
        await load();
        await sync();
    } catch (e) { say(tr('rv.dl_failed', 'Could not download it: {e}', {e: e.message || e}), true); }
    finally { btn.disabled = false; }
});

// Run on the classifier's row: chess.com's classifier on this machine, its positions searched by their
// Stockfish when it is downloaded, else by ours at their settings
async function runEeReview(eeSync, charmSync) {
    // on whichever visit of the page is open; restoreReport turns Analyse all off for a run it finds going
    const idleButtons = () => {
        for (const id of ['rv_ee_run', 'rv_run', 'rv_run_all']) if ($(id)) $(id).disabled = false;
        if ($('rv_stop')) $('rv_stop').disabled = true;
    };
    if (running) return;
    if (ccrInFlight) return eeSay(tr('rv.ccr_wait', 'A chess.com review is still on its way. Wait for its answer first.'), true);
    if (!games.length) return eeSay(tr('rv.paste_pgn', 'Paste a PGN first.'), true);
    // Claimed BEFORE the engine read: eeCached reads the 28.7 MB wasm from IndexedDB, and a second
    // click (or Analyse game) in that window passed the `running` check and started a second run.
    running = true; cancel = false;
    $('rv_ee_run').disabled = true; $('rv_run').disabled = true;
    // Read before the wait too: the page can be left during it, and the run goes on without its elements.
    runInputText = $('rv_pgn')?.value || ''; runInputPick = $('rv_game_select')?.value || '0';
    let assets = null;
    try { assets = await eeCached(); } finally {
        if (!assets) { running = false; idleButtons(); }
    }
    if (!assets) { eeSay(tr('rv.ee_need_engine', 'Download the engine first.'), true); return eeSync(); }
    if ($('rv_stop')) $('rv_stop').disabled = false;
    let rig = null;
    try {
        const game = selectedGame();
        // Their downloaded Stockfish makes every classifier input theirs (engine, depth, lines); without
        // it our closest build searches, and the status says so.
        const tier = eeTier(cfg('rv_ee_tier'));
        const budget = tier.movetime ? tr('rv.ee_budget_s', '{s}s a position', {s: tier.movetime / 1000}) : tr('rv.ee_budget_depth', 'depth {n}', {n: tier.depth});
        const sf = await sfCached(tier.build);
        let built;
        if (sf) {
            eeSay(tr('rv.ee_searching_theirs', 'Searching with chess.com\u2019s own Stockfish ({budget}, {n} lines)\u2026', {budget, n: EE_MULTIPV}));
            const {positions, moves} = buildPositions(game);
            // without `cancel`, Stop was inert here (up to `go depth 26` per position on four engines)
            await sfSearch(sf, positions, {isCancelled: () => cancel,
                                           workers: Math.max(1, Math.min(4, +cfg('rv_workers') || 1, +cfg('rv_threads') || 1)),
                                           depth: tier.depth || EE_DEPTH, movetime: tier.movetime,
                multipv: EE_MULTIPV,
                uciMoves: moves.map(m => m.uci),
                onProgress: (frac, i, n) => progress(frac * 0.9, tr('rv.p_position', 'position {i} of {n}', {i, n}))});
            // a cancelled sfSearch resolves like a finished one: fed on, it rendered a fake complete report
            if (cancel) throw new Error('stopped');
            const book = cfg('rv_book') ? await lookupOpening(positions) : {name: null, plies: 0};
            built = assemble(game, positions, moves, book, {variant: 'chess', multipv: EE_MULTIPV,
                limitKind: tier.movetime ? 'movetime' : 'depth',
                limitValue: tier.movetime || tier.depth,
                engineName: `chess.com's ${sfNiceName(tier.build)}`});
        } else if (tier.build === SF16_BUILD) {
            // the Game Review tiers ARE their engine at a fixed depth; ours at that depth is unmeasured
            eeSay(tr('rv.ee_needs_sf16', '{tier} needs chess.com\u2019s Stockfish 16.1: press Download Stockfish 16.1 first.', {tier: tier.label}), true);
            return;
        } else {
            eeSay(tr('rv.ee_searching_ours', 'Searching at chess.com\u2019s settings (depth 10, 2 lines, 1 thread)\u2026'));
            rig = await startRig({depth: EE_DEPTH, multipv: EE_MULTIPV, threads: EE_THREADS, engineId: EE_ENGINE});
            built = await runReview(game, rig, (frac, what) => progress(frac * 0.9, what));
        }
        progress(0.92, tr('rv.p_classifier', 'asking chess.com\u2019s classifier'));
        const charm = await charmCached();
        const verdict = await eeRun(assets, eeCommands({
            positions: built.positions, moves: built.moves,
            whiteElo: eeElo(game.tags, 'w'), blackElo: eeElo(game.tags, 'b'),
            result: game.tags?.Result || '*',
            userColor: 'white',
            charm: charm?.model || null,
        }), {isCancelled: () => cancel});
        // as after sfSearch: a Stop is a stop, not a classified report beside "Stopped."
        if (cancel) throw new Error('stopped');
        applyEeVerdict(built, verdict);

        built.pgnText = gameText(game);
        batchReports = null;
        report = built;
        renderReport();
        renderBatch();
        progress(1, tr('rv.p_done', 'done'));
        eeSay(sf ? tr('rv.ee_by_theirs', 'Classified by their engine and their classifier, v{v}.', {v: eeInstalled})
            : tr('rv.ee_by_ours', 'Classified by their classifier, our engine ({engine}), v{v}.', {engine: eeEngineLabel(), v: eeInstalled}));   // the game's sentence renders in the header
        // an older engine's warning stays until a run that used the model clears it
        if (verdict.charmUnused) charmSay(tr('rv.charm_unused', 'Tricky was not graded: v{v} of the explanation engine could not use this model. Check for update.', {v: eeInstalled}), true);
        else if (charm) charmSync();
        // optional: ended on another options page, there is no report to scroll to
        $('rv-report')?.scrollIntoView({behavior: 'smooth', block: 'start'});
    } catch (e) {
        eeSay(cancel ? stoppedNote() : String(e.message || e), !cancel);
        progress(0, '');
        $('rv_progress_wrap')?.classList.add('hidden');
    } finally {
        disposeRig(rig);
        running = false; cancel = false;
        settleStopNote();
        idleButtons();
    }
}

// ---- chess.com review: sends EXACTLY the game the engine run would analyse ----
async function askChesscomReview() {
    const btn = $('rv_ccr_run');
    const sel = +($('rv_game_select')?.value || 0);
    const pgn = (games.length ? gameText(games[sel] || games[0]) : '')
        || ($('rv_pgn')?.value || '');
    // errors show the ticket button; the line is found by id (the answer can land on another page)
    const say = (t, bad, detail) => {
        statusLine('rv_ccr_status', t, bad);
        ccrLastError = bad ? t : '';
        ccrLastDetail = bad ? (detail || '') : '';
        $('rv_ccr_ticket')?.classList.toggle('hidden', !bad);
    };
    if (!pgn.trim()) return say(tr('rv.ccr_no_game', 'Load a game first - paste a PGN or fetch one above.'), true);
    // the run's end sets its own report: a review landing mid-run was shown, then silently replaced,
    // and it had spent one of the account's limited daily reviews
    if (running) return say(tr('rv.ccr_busy', 'An analysis is running. Wait for it to end or press Stop, then ask chess.com.'), false);
    // off before the gate, not after: a second press while it counts down would open a second one
    btn.disabled = true;
    if (!(await ccrConsent())) {
        btn.disabled = false;
        btn.focus?.();   // the dialog's own focus return found the button still off
        return say(tr('rv.ccr_cancelled', 'Cancelled - accept the caution to run a chess.com review.'), false);
    }
    ccrPane(null, false, false);
    // built before the line that says the game has left: a refused one goes nowhere
    const game = buildCcrGame(pgn);
    if (game.error) { btn.disabled = false; return say(game.error, true); }
    const was = btn.textContent;
    btn.textContent = tr('rv.ccr_asking', 'Asking\u2026');
    // a constant, so it cannot vanish in the round trip like a select on a closed page
    const tier = CCR_TIER_SENT;
    say(tr('rv.ccr_sent', 'Sent to chess.com ({tier}). The game leaves this machine now; waiting on their answer\u2026', {tier}));
    let res;
    ccrInFlight = true;
    try {
        res = await chrome.runtime.sendMessage({chesscomAnalyze: {game}});
    } catch (e) { res = {error: String(e.message || e)}; }
    ccrInFlight = false;
    // by id: the user may be on a new Review page, whose button the revisit turned off
    const btnNow = $('rv_ccr_run');
    if (btnNow) { btnNow.disabled = false; btnNow.textContent = was; }
    if (!res || res.error) {
        // a coded failure shows its translated line; the raw text goes to the console and the ticket
        if (res) console.warn('Mephisto chess.com review:', res.error);
        say(res ? (res.code ? MephistoI18n.errText(res.code) : res.error) : MephistoI18n.errText('MPH-R03'),
            true, res?.error);
        if (res?.sentB64) { ccrJson = JSON.stringify(res, null, 2); ccrPane(ccrJson, false, true); } return; }
    // v2 answers in protobuf frames, dumped as base64; a clean close with no frames = Origin/auth
    const n = res.frames?.length || 0;
    ccrJson = JSON.stringify(res, null, 2);
    const review = res.decoded && res.decoded.review;
    if (review?.moves?.length) {
        // the readable text pane only if the PGN cannot be replayed
        const built = buildCcrReport(review, pgn);
        if (built) {
            // one game's report: an earlier batch's table must not stay under it
            batchReports = null;
            report = built;
            renderBatch();
            renderCcrReport(tier);
            $('rv-report')?.scrollIntoView({behavior: 'smooth', block: 'start'});
            ccrPane(null, true, true);
        } else {
            ccrPane(renderCcrReview(review, pgn), true, true);
        }
        const rt = review.ratings && review.ratings.white != null
            ? tr('rv.ccr_rating', ', ~{w}/{b} rating', {w: review.ratings.white, b: review.ratings.black}) : '';
        say(tr('rv.ccr_done', 'Reviewed by chess.com via your logged-in tab{rating}. The board below is playable; Save for the raw protobuf.', {rating: rt}));
        return;
    }
    if (!n) {
        say(MephistoI18n.errText(res.closeCode === 1008 ? 'MPH-R02' : 'MPH-R03'), true,
            `socket closed with code ${res.closeCode}${res.closeReason ? ', ' + res.closeReason : ''}`);
    } else {
        say(tr('rv.ccr_frames', 'Ran in your chess.com tab; protobuf frames back: {n}{closed}. Base64 below - save it.',
            {n, closed: res.closeCode ? tr('rv.ccr_closed', ' (closed {code})', {code: res.closeCode}) : ''}));
    }
    ccrPane(ccrJson, true, true);
}

// The classifier's row, wired once per visit: what it found and said starts over with each page.
function wireEeRow() {
let eeFound = '';
let eeSweptSaid = false;    // said once per visit, or a later Remove's own line is overwritten
const eeSync = async () => {
    const have = await eeCached();
    const get = $('rv_ee_get'), run = $('rv_ee_run'), forget = $('rv_ee_forget'), upd = $('rv_ee_update');
    if (!get || !run) return;
    get.classList.toggle('hidden', !!have);
    forget?.classList.toggle('hidden', !have);
    upd?.classList.toggle('hidden', !have);
    if (upd) upd.textContent = eeFound ? tr('rv.ee_update_to', 'Update to v{v}', {v: eeFound}) : tr('rv.ee_check_update', 'Check for update');
    run.disabled = !have;
    if (have) eeSay(tr('rv.ee_ready', 'Engine ready ({mb} MB, v{v}, kept on this machine).', {mb: mb(have.bytes), v: eeInstalled})
        + (eeFound ? tr('rv.ee_available', ' v{v} is available.', {v: eeFound}) : ''));
    else if (eeSwept() && !eeSweptSaid && (eeSweptSaid = true)) eeSay(tr('rv.ee_swept', 'chess.com\u2019s classifier now needs v{v} or newer, so v{old} was removed. Download it again.',
        {v: eeInstalled, old: eeSwept()}));
    return have;
};
const eeReady = eeVersion().then(v => { eeInstalled = v; return eeSync(); });
$('rv_ee_update')?.addEventListener('click', async () => {
    const btn = $('rv_ee_update'), forget = $('rv_ee_forget');
    btn.disabled = true;
    try {
        if (!eeFound) {
            eeSay(tr('rv.ee_asking', 'Asking chess.com for a newer build\u2026'));
            const latest = await eeCheckUpdate(eeInstalled);
            if (!eeNewer(eeInstalled, latest)) { eeFound = ''; eeSay(tr('rv.ee_newest', 'v{v} is the newest build chess.com is serving.', {v: eeInstalled})); return; }
            eeFound = latest;
            await eeSync();
            return;
        }
        const target = eeFound;
        // Remove mid-download: the update must not install the new engine anyway
        if (forget) forget.disabled = true;
        await eeUpdate(target, (got, total) =>
            eeSay(total ? tr('rv.ee_updating_of', 'Updating to v{v}\u2026 {got} MB of {total} MB', {v: target, got: mb(got), total: mb(total)})
                : tr('rv.ee_updating', 'Updating\u2026 {got} MB', {got: mb(got)})));
        eeInstalled = target;
        eeFound = '';
        await eeSync();
    } catch (e) {
        eeSay(tr('rv.ee_update_failed', 'Could not update: {e}', {e: MephistoI18n.errMsg(e)}), true);
    } finally { btn.disabled = false; if (forget) forget.disabled = false; }
});
wireDownload('rv_ee_get', eeSay, async () => {
    eeSay(tr('rv.ee_downloading', 'Downloading chess.com\u2019s explanation engine\u2026'));
    await eeDownload((got, total) => eeSay(downloading(got, total)));
}, eeSync);
$('rv_ee_forget')?.addEventListener('click', async () => {
    await eeForget();
    eeSay(tr('rv.ee_removed', 'Engine removed. Download it again whenever you want this mode.'));
    await eeSync();
});
    return {sync: eeSync, ready: eeReady};
}

// chess.com's Stockfish row, wired once per visit
function wireSfRow() {
// A tier change fires this unawaited, and reading the cached 69 MB SF 16.1 pair is far slower
// than SF 18 Lite's, so an older call could land last and name the other build: only the
// newest call paints the row.
let sfSyncSeq = 0;
const sfSync = async () => {
    const seq = ++sfSyncSeq;
    const build = sfBuildNow();
    const have = await sfCached(build);
    if (seq !== sfSyncSeq) return have;
    const get = $('rv_sf_get');
    if (get) get.textContent = tr('rv.sf_download', 'Download {name} ({size})', {name: sfNiceName(build), size: sfSize(build)});
    get?.classList.toggle('hidden', !!have);
    $('rv_sf_forget')?.classList.toggle('hidden', !have);
    sfSay(have
        ? tr('rv.sf_ready', 'chess.com\u2019s {name} ready ({mb} MB) - the review now uses their engine as well as their classifier.', {name: sfNiceName(build), mb: mb(have.bytes)})
        : sfBuildNow() === SF16_BUILD
            ? tr('rv.sf_required', '{name} is required for this budget: it IS chess.com\u2019s Game Review engine, and ours at the same seconds would be a different engine.', {name: sfNiceName(build)})
            : tr('rv.sf_optional', 'Optional. Without it the classifier is fed our {engine}, which differs from theirs by a few moves a game.', {engine: eeEngineLabel()}));
    return have;
};
sfSync();
wireDownload('rv_sf_get', sfSay, async () => {
    const build = sfBuildNow();
    sfSay(tr('rv.sf_downloading', 'Downloading chess.com\u2019s {name}\u2026', {name: sfNiceName(build)}));
    await sfDownload((got, total) => sfSay(downloading(got, total)), build);
}, sfSync);
$('rv_sf_forget')?.addEventListener('click', async () => {
    await sfForget(sfBuildNow());
    sfSay(tr('rv.sf_removed', 'Removed. The review will search with our own engine again.'));
    await sfSync();
});
    return {sync: sfSync};
}

// chess.com's human-move model row, wired once per visit: opt-in like their engines, used by the classifier
// for Tricky
function wireCharmRow() {
const charmSync = async () => {
    const have = await charmCached();
    $('rv_charm_get')?.classList.toggle('hidden', !!have);
    $('rv_charm_forget')?.classList.toggle('hidden', !have);
    charmSay(have
        ? tr('rv.charm_ready', 'Model ready ({mb} MB, kept on this machine): chess.com\u2019s classifier can grade Tricky.', {mb: mb(have.bytes)})
        : tr('rv.charm_optional', 'Optional. Without it chess.com\u2019s classifier grades no move Tricky.'));
    return have;
};
const charmReady = charmSync();
$('rv_charm_get')?.addEventListener('click', async () => {
    const btn = $('rv_charm_get');
    btn.disabled = true;
    try {
        charmSay(tr('rv.charm_downloading', 'Downloading chess.com\u2019s human-move model\u2026 {mb} MB', {mb: mb(0)}));
        await charmDownload((got) => charmSay(tr('rv.charm_downloading', 'Downloading chess.com\u2019s human-move model\u2026 {mb} MB', {mb: mb(got)})));
        await charmSync();
    } catch (e) {
        charmSay(tr('rv.charm_failed', 'Could not download the model: {error}', {error: MephistoI18n.errMsg(e)}), true);
    } finally { btn.disabled = false; }
});
$('rv_charm_forget')?.addEventListener('click', async () => {
    await charmForget();
    await charmSync();
    charmSay(tr('rv.charm_removed', 'Model removed. Tricky is not graded until you download it again.'));
});
    return {sync: charmSync, ready: charmReady};
}

// which of the three reviews is on screen, and what the Game type allows of it
function rvModeSync() {
    const variant = String(cfg('rv_variant') || 'chess');
    // Non-chess types force 'own' on SCREEN, never saved: saving lost the user's classifier after one
    // variant paste. No run reads rv_mode; each mode has its own button.
    let m = cfg('rv_mode') || 'own';
    if (variant !== 'chess') m = 'own';
    const sel = $('rv_mode');
    if (sel) {
        if (sel.value !== m) sel.value = m;
        for (const opt of sel.options) opt.disabled = variant !== 'chess' && opt.value !== 'own';
    }
    const vsel = $('rv_variant');
    if (vsel && vsel.value !== variant) vsel.value = variant;
    // On Chess the Game type row sits in Advanced (a paste sets it); any other type puts it above the
    // mode select it constrains, so the greyed-out modes have their reason in sight.
    const vrow = $('rv_variant_row');
    const home = variant === 'chess' ? $('review_adv') : $('rv_variant_slot');
    if (vrow && home && typeof home.insertBefore === 'function' && vrow.parentElement !== home)
        home.insertBefore(vrow, home.firstChild);
    const wsel = $('rv_variant_which');
    if (wsel) {
        wsel.classList.toggle('hidden', variant !== 'variant');
        const w = String(cfg('rv_variant_which') || 'crazyhouse');
        if (wsel.value !== w) wsel.value = w;
    }
    // Fairy variants SHOW Fairy-Stockfish, never saved: saving made every later standard review run on
    // it. startRig swaps for the run itself.
    const esel = $('rv_engine');
    if (esel) {
        const shown = RV_FAIRY_ONLY.includes(rvChessVariant()) ? RV_FAIRY_ENGINE : String(cfg('rv_engine'));
        if (esel.value !== shown) esel.value = shown;
    }
    const fourPc = variant === '4pc';
    $('rv_4pc_note')?.classList.toggle('hidden', !fourPc);
    syncBudgetFor4pc(fourPc);   // the Budget row says what a 4-player run searches
    if (!fourPc) $('rv-4pc')?.classList.add('hidden');
    // Run stays enabled and visible for 4pc (its row is in the `own` block, and m is 'own' for every
    // non-chess type). Stop, Export and Fit also serve the local classifier; Analyse game is `own` only.
    document.querySelectorAll('.rv-mode').forEach(el =>
        el.classList.toggle('hidden', !el.dataset.mode.split(' ').includes(m)));
    $('rv_run')?.classList.toggle('hidden', m !== 'own');
    if (typeof syncRunAll === 'function') syncRunAll();
    // Settings that cannot affect the selected review stand down: data-chess-only rows for non-chess
    // types, and in 4pc everything but data-4pc rows (the Budget row).
    document.querySelectorAll('[data-for]').forEach(el =>
        el.classList.toggle('hidden', fourPc ? !el.hasAttribute('data-4pc')
            : (!el.dataset.for.split(' ').includes(m)
               || (el.hasAttribute('data-chess-only') && variant !== 'chess'))));
}

// the review mode and Game type selects
function wireModeUi() {
    $('rv_mode')?.addEventListener('change', () => { setCfg('rv_mode', $('rv_mode').value); rvModeSync(); });
    $('rv_variant')?.addEventListener('change', () => {
        setCfg('rv_variant', $('rv_variant').value);
        note('');
        rvModeSync();
    });
    $('rv_variant_which')?.addEventListener('change', () => {
        setCfg('rv_variant_which', $('rv_variant_which').value);
        rvModeSync();
    });
    syncGameTypeUi = rvModeSync;   // parsePgnBox re-syncs through this when a PGN decides the type
    rvModeSync();
}

// the PGN box, the game select and every way to load a PGN
function wirePgnInput() {
    $('rv_pgn').addEventListener('input', parsePgnBox);
    // A picked game sets the Game type (not parsePgnBox, which loses the pick). During a run it waits
    // for the end, or the next Analyse ran on the earlier game's rules.
    let pickTimer = null;
    const syncPick = (late) => {
        pickTimer = null;
        if (running) { pickTimer = setTimeout(syncPick, 250, true); return; }
        if (games.length < 2) return;
        const said = detectVariantFrom(selectedGame());
        if (!late) note(tr('rv.games_read', '{n} games read.', {n: games.length}) + said);
        else if (said && $('rv_pgn_status')) $('rv_pgn_status').textContent += said;
    };
    $('rv_game_select')?.addEventListener('change', () => { boxPick = $('rv_game_select').value; clearTimeout(pickTimer); syncPick(false); });
    $('rv_file_btn').addEventListener('click', () => $('rv_file').click());
    // drop a PGN anywhere on the section; a non-file drag is left alone
    wirePgnDrop(document.querySelector('.big-section'), $('rv_pgn'), (text) => loadPgnText(text));
    $('rv_file').addEventListener('change', async () => {
        const f = $('rv_file').files[0];
        if (f) loadPgnText(await f.text());
        $('rv_file').value = ''; // the same file again must fire 'change' again
    });
    $('rv_clip_btn').addEventListener('click', async () => {
        try { loadPgnText(await navigator.clipboard.readText()); }
        catch (e) { note(tr('rv.clipboard_failed', 'Could not read the clipboard. Paste into the box instead.'), true); }
    });
    $('rv_sample_btn').addEventListener('click', () => loadPgnText(SAMPLE_PGN));
    $('rv_clear_btn').addEventListener('click', () => loadPgnText(''));
    $('rv_fetch_btn').addEventListener('click', async () => {
        const btn = $('rv_fetch_btn');
        const site = $('rv_fetch_site')?.value || 'chesscom';
        btn.disabled = true;
        note(tr('rv.fetching', 'Fetching from {site}\u2026', {site: site === 'lichess' ? 'lichess.org' : 'chess.com'}));
        const missing = [];
        try {
            loadPgnText(await (site === 'lichess' ? fetchLichess : fetchChesscom)($('rv_user').value, missing));
            // the first name fetched is taken for the player's own; the box below My mistakes has the last word
            if (!myNames().length && $('rv_me')) { $('rv_me').value = $('rv_user').value.trim(); setCfg('rv_me', $('rv_me').value); }
            // after the "N games read." line, and only on a page that took the list
            if (missing.length && $('rv_pgn_status')) note(`${$('rv_pgn_status').textContent} ${tr('rv.fetch_month_missing',
                'The games of {month} are missing: chess.com did not send them. Fetch again in a minute.', {month: missing[0]})}`, true);
        }
        catch (e) { note(String(e.message || e), true); }
        finally { btn.disabled = false; }
    });
}

// chess.com's own Game Review: the Ask button, and the raw answer's Copy, Save and ticket buttons
function wireChesscomReview() {
    $('rv_ccr_run')?.addEventListener('click', askChesscomReview);
    $('rv_ccr_copy')?.addEventListener('click', async (e) => {
        try { await navigator.clipboard.writeText(ccrJson || ''); e.target.textContent = tr('rv.copied', 'Copied ✓'); }
        catch (err) { e.target.textContent = tr('rv.copy_failed', 'Copy failed'); }
        setTimeout(() => e.target.textContent = tr('rv.ccr_copy_json', 'Copy JSON'), 1200);
    });
    $('rv_ccr_save')?.addEventListener('click', () =>
        saveBlob(new Blob([ccrJson || ''], {type: 'application/json'}), 'chesscom-review.json'));
    $('rv_ccr_ticket')?.addEventListener('click', (e) => {
        const body = `Mephisto chess.com review error:\n${ccrLastError || '(no message)'}\n`
            + (ccrLastDetail ? `Detail: ${ccrLastDetail}\n` : '') + `\nWhat I did:\n`;
        navigator.clipboard.writeText(body).catch(() => {});
        e.target.textContent = tr('rv.ccr_ticket_copied', 'Copied ✓ - opening ticket');
        setTimeout(() => { e.target.textContent = tr('rv.ccr_ticket', 'Copy error & open ticket'); }, 1500);
        window.open('https://github.com/IchNukeDichWeg/Mephisto/issues/new', '_blank', 'noopener');
    });
}

// the budget (time or depth, with its presets), Lines, CPU use and the human-move model
function wireBudget() {
    $('rv_limit_num')?.addEventListener('input', () => syncLimitUi(true, true));
    $('rv_limit_num')?.addEventListener('change', () => syncLimitUi(true));
    $('rv_limit_kind').value = cfg('rv_limit_kind');
    $('rv_limit_kind').addEventListener('change', () => {
        setCfg('rv_limit_kind', $('rv_limit_kind').value);
        // after the box holds this kind's number, or a stored rung showed as Custom
        syncLimitUi();
        syncDepthPreset();
    });
    // the preset stores nothing of its own: the box stays the single source of truth
    $('rv_depth_preset')?.addEventListener('change', () => {
        const v = $('rv_depth_preset').value;
        if (!v) return;                                   // Custom: leave whatever is there
        if (cfg('rv_limit_kind') !== 'depth') {
            $('rv_limit_kind').value = 'depth';
            setCfg('rv_limit_kind', 'depth');
        }
        $('rv_limit_num').value = v;
        syncLimitUi(true);
        syncDepthPreset();
    });
    $('rv_limit_num')?.addEventListener('change', syncDepthPreset);
    $('rv_limit_num')?.addEventListener('input', syncDepthPreset);
    // raise a stored Lines of 1 to the floor of 2 the run uses
    if (+cfg('rv_multipv') < 2) setCfg('rv_multipv', 2);
    bindNumber('rv_multipv', 'rv_multipv');
    wireCpuUse();
    bindNumber('rv_maia3_elo', 'rv_maia3_elo');
    bindSteppers();
    bindHumanUi();
}

function wireTierSelect(eeRow, sfRow) {
    // built from EE_TIERS, so a label never claims an unrun budget or an unmeasured match %
    const tierSel = $('rv_ee_tier');
    if (tierSel) {
        tierSel.innerHTML = Object.entries(EE_TIERS).map(([k, t]) => {
            const bits = [t.movetime ? `${t.movetime / 1000}s a move` : `depth ${t.depth}`];
            if (t.rating) bits.push(`~${t.rating} Elo`);
            if (t.match != null) bits.push(`${t.match.toFixed(1)}% match to ${t.matchOf}`);
            return `<option value="${k}">${t.label} - ${bits.join(', ')}</option>`;
        }).join('');
        tierSel.value = cfg('rv_ee_tier') || 'card';
        tierSel.addEventListener('change', () => { setCfg('rv_ee_tier', tierSel.value); eeRow.sync(); sfRow.sync(); });
    }
}

// the report's on/off options
function wireReportOptions() {
    for (const key of ['rv_book', 'rv_pgn_evals', 'rv_human_report', 'rv_strength', 'rv_explain']) {
        const el = $(key);
        if (!el) continue;
        el.checked = !!cfg(key);
        el.addEventListener('change', () => setCfg(key, el.checked));
    }
}

function wireEngineSelect() {
    // the native hosts are probed below and answer later: render now, again when they land
    updateEngineOptions();
    // again, now that the select has options: the first sync dropped the fairy display rule
    rvModeSync();
    $('rv_engine').addEventListener('change', () => setCfg('rv_engine', $('rv_engine').value));
}

// which native engine hosts answer; the engine select is drawn again once they all have
function probeNativeHosts() {
    const ids = ENGINES.filter(e => e.kind === 'native' && !e.only).map(e => e.id);
    // asked again while any host has not answered yet: a slow first start is not remembered as missing
    if (!nativeAvailable || ids.some(id => typeof nativeAvailable[id] !== 'boolean')) {
        Promise.all(ids.map(id => nativeHostAvailable(id))).then(oks => {
            nativeAvailable = {};
            ids.forEach((id, i) => { nativeAvailable[id] = oks[i]; });
            updateEngineOptions();
        });
    } else {
        updateEngineOptions();
    }
}

// Analyse, Stop, and what a finished report can be exported, copied or sent as
function wireRunButtons() {
    // a new run ends Retry first, but only a run that starts (no game = the report stays)
    $('rv_run').addEventListener('click', () => { if (games.length) endRetry(false); onRun(); });
    $('rv_run_all')?.addEventListener('click', () => { if (games.length) endRetry(false); onRun(true); });
    $('rv_stop').addEventListener('click', () => {
        cancel = true;
        // An unbounded search never returns on its own: interrupt it on EVERY engine of the pool, or N-1
        // keep searching after "Stopped.".
        for (const e of (activeEngines.length ? activeEngines : [activeEngine])) try { e?.stopSearch?.(); } catch (err) { /* already gone */ }
        note(stoppingNote());
    });
    $('rv_export').addEventListener('click', () => exportHtml($('rv_export')));
    $('rv_pgn_copy')?.addEventListener('click', copyPgn);
    $('rv_pgn_save')?.addEventListener('click', savePgn);
    $('rv_card_copy')?.addEventListener('click', copyCard);
    $('rv_card_save')?.addEventListener('click', saveCard);
    $('rv_li_import')?.addEventListener('click', () => sendToLichess('import', $('rv_li_import')));
    $('rv_li_study_btn')?.addEventListener('click', () => sendToLichess('study', $('rv_li_study_btn')));
}

// Fit Humanize from this game
function wireFit() {
    // Asks which player with two buttons named after the game's players; it writes a real change to the
    // panel, so it says what it measured and from how many moves. A native prompt took a typed 1 or 2
    // (" 2" or a name did nothing), and the result rewrote this button's label, which doubled its width
    // and re-wrapped the Run row: the result goes to a status line under the row instead (the PGN one
    // is a screen above, out of sight from here).
    let fitFor = null;   // the report the chooser was opened for
    const fitPick = (show) => { $('rv_fit_pick')?.classList.toggle('hidden', !show); if (!show) fitFor = null; };
    const fitSay = (t, bad) => { statusLine('rv_fit_status', t, bad); $('rv_fit_status')?.classList.toggle('hidden', !t); };
    $('rv_fit').addEventListener('click', () => {
        if (!report || !report.moves) return;
        const tags = report.game?.tags || {};
        const side = (c, name) => { const s = tr('color.' + c, c === 'white' ? 'White' : 'Black'); return name ? `${name} (${s})` : s; };
        $('rv_fit_w').textContent = side('white', tags.White);
        $('rv_fit_b').textContent = side('black', tags.Black);
        fitFor = report;
        fitSay('');
        fitPick(true);
    });
    const fitTo = (colour) => {
        const r = fitFor;
        fitPick(false);
        if (!r || r !== report || !r.moves) return;   // a new run replaced the report the buttons name
        const fit = fitHumanize(r.moves, colour);
        if (!fit) return fitSay(tr('rv.fit_none', 'No gradeable moves'), true);
        for (const [k, v] of Object.entries(fit.pct)) MephistoConfig.set(`humanize_${k}`, String(v));
        // Play-like matching and a target accuracy both override these shares, so without this the fit
        // changed nothing. The pair is the Error Model "Custom mix".
        setCfg('humanize_target_acc', 0);
        setCfg('humanize_match', false);
        fitSay(tr('rv.fit_done', 'Fitted from {n} moves - Play-like matching off', {n: fit.n}));
    };
    $('rv_fit_w')?.addEventListener('click', () => fitTo('w'));
    $('rv_fit_b')?.addEventListener('click', () => fitTo('b'));
    $('rv_fit_cancel')?.addEventListener('click', () => fitPick(false));
}

// the report board's and the 4-player board's move buttons, Flip and the keys
function wireBoardNav() {
    $('rv4_first')?.addEventListener('click', () => show4pcPly(0));
    $('rv4_prev')?.addEventListener('click', () => show4pcPly(fourpcPly - 1));
    $('rv4_next')?.addEventListener('click', () => show4pcPly(fourpcPly + 1));
    $('rv4_last')?.addEventListener('click', () => show4pcPly((fourpcReport?.frames.length || 1) - 1));
    $('rv_first').addEventListener('click', () => showPly(0));
    $('rv_prev').addEventListener('click', () => showPly(cursor - 1));
    $('rv_next').addEventListener('click', () => showPly(cursor + 1));
    $('rv_last').addEventListener('click', () => showPly(report ? report.positions.length - 1 : 0));
    $('rv_prev_mistake')?.addEventListener('click', () => stepMistake(-1));
    $('rv_next_mistake')?.addEventListener('click', () => stepMistake(1));
    $('rv_findable')?.addEventListener('click', () => { findableOnly = !findableOnly; syncMistakeNav(); });
    $('rv_flip').addEventListener('click', () => {
        flipped = !flipped;
        board?.orientation(flipped ? 'black' : 'white');
        // renderRetry does not redraw the name strips
        if (retry) { renderPlayers(); renderRetry(); } else showPly(cursor);
    });
    document.removeEventListener('keydown', onKey); // re-injected page: never bind twice
    document.addEventListener('keydown', onKey);
}

// Coming back to this page after visiting another one: the module survived, the DOM did not.
function restoreReport() {
    const said = lastNote;   // before parsePgnBox writes "N games read." over it
    // the box as it was left; one that was emptied still gets the report's own game below
    const left = !running && !!boxText;
    if (left) { $('rv_pgn').value = boxText; parsePgnBox(boxPick, true); }
    if (report) {
        if (!left) { $('rv_pgn').value = report.pgnText || ''; parsePgnBox(); }
        renderReport();
        renderBatch();
    }
    // ...and the 4-player report: the old board object pointed at the replaced page's element
    board4pc = null;
    if (!running && !report && fourpcReport && String(cfg('rv_variant')) === '4pc') {
        if (!left) { $('rv_pgn').value = fourpcText; parsePgnBox(); }
        render4pc();
    }
    // ...and what a run that ended while away said
    if (!running && said?.text && said.report === report) note(said.text, said.bad);
    // ...and a run the module is still driving. review.html ships rv_stop disabled.
    if (running) {
        $('rv_run').disabled = true;
        if ($('rv_run_all')) $('rv_run_all').disabled = true;
        $('rv_stop').disabled = false;
        // ...with the box and game the run started from
        $('rv_pgn').value = runInputText;
        parsePgnBox(runInputPick);
    }
}

// ...and the download rows' and chess.com's status lines, said while the page was away
function restoreStatusLines(eeReady, charmReady) {
    // The classifier's and chess.com's lines. The classifier's waits for this visit's eeSync (eeReady).
    const ccrSaid = awayStatus.rv_ccr_status, ccrSaidPane = ccrPaneAway;
    if (ccrSaid?.text && ccrSaid.report === report) {
        statusLine('rv_ccr_status', ccrSaid.text, ccrSaid.bad);
        $('rv_ccr_ticket')?.classList.toggle('hidden', !ccrSaid.bad);
        if (ccrSaidPane) ccrPane(...ccrSaidPane);
    }
    const eeSaid = awayStatus.rv_ee_status;
    if (!running && eeSaid?.text && eeSaid.report === report)
        eeReady.finally(() => { if (!running) statusLine('rv_ee_status', eeSaid.text, eeSaid.bad); });
    // the model's warning or failed download, said while away, over this visit's idle line
    const charmSaid = awayStatus.rv_charm_status;
    if (charmSaid?.bad) charmReady.finally(() => statusLine('rv_charm_status', charmSaid.text, true));
    // ...and a chess.com review still out: this button would send a second game
    const ccrBtn = $('rv_ccr_run');
    if (ccrInFlight && ccrBtn) { ccrBtn.disabled = true; ccrBtn.textContent = tr('rv.ccr_asking', 'Asking\u2026'); }
}

class ReviewPage {
    async onInit(isCurrent = () => true) {
        await MephistoConfig.ready;
        await window.mephistoApplyLanguage?.();
        // a newer page load took over while this one waited
        if (!isCurrent()) return;
        M.Tooltip.init(document.querySelectorAll('.tooltipped'), {enterDelay: 250});   // as on every options page
        watchToc();

        wirePgnInput();

        // ---- chess.com's classifier, their Stockfish and their human-move model, on this machine ----
        // nothing downloads until asked (ee-host.js)
        const eeRow = wireEeRow(), sfRow = wireSfRow(), charmRow = wireCharmRow();

        $('rv_ee_run')?.addEventListener('click', () => runEeReview(eeRow.sync, charmRow.sync));
        wireChesscomReview();

        wireBudget();
        wireModeUi();
        wireTierSelect(eeRow, sfRow);
        wireReportOptions();
        wireEngineSelect();
        syncLimitUi();
        // the preset after syncLimitUi has filled the box: synced on an empty box, a stored Deep (24) showed as Custom
        syncDepthPreset();
        SettingsPage.prototype.wireAdvanced.call(null);
        probeNativeHosts();

        wireRunButtons();
        wireFit();
        wireBoardNav();
        wirePractice();

        // pagehide, not beforeunload: it also fires on discard and browser navigation
        window.removeEventListener('pagehide', stopOnUnload);
        window.addEventListener('pagehide', stopOnUnload);
        window.removeEventListener('hashchange', leaveRetryOnRoute);
        window.addEventListener('hashchange', leaveRetryOnRoute);

        // the panel's Review Game; it waits on storage, so it lands after the restore below
        takePanelGame(isCurrent);

        restoreReport();
        restoreStatusLines(eeRow.ready, charmRow.ready);
    }
}

// The panel's Review Game (background-script.js openReview), taken once so a reload does not rerun
// it; older than a minute = nobody waiting. A game the current mode cannot run stays loaded.
async function takePanelGame(isCurrent) {
    let got;
    try { got = (await chrome.storage.local.get('mephisto_review_pgn')).mephisto_review_pgn; } catch (e) { return; }
    if (!got || !isCurrent()) return;
    await chrome.storage.local.remove('mephisto_review_pgn');
    if (running || typeof got.pgn !== 'string' || !(Date.now() - got.at < 60000)) return;
    loadPgnText(got.pgn);
    const run = $('rv_run');
    if (games.length === 1 && run && !run.disabled && !run.classList.contains('hidden')) run.click();
}

// The page loader has no onLeave hook, so leaving the route is the signal: a Retry engine (the
// review's full hash) otherwise lived on, lease kept alive, until the user came back to Review.
// A run is not stopped here: it is meant to go on while the user looks at another page.
function leaveRetryOnRoute() {
    if (location.hash.startsWith('#review')) return;
    endRetry(false);
    practice.stop();
}

function stopOnUnload() {
    cancel = true;
    endRetry(false);   // a Retry or practice search is an engine too
    practice.stop();
    // the whole pool, or a closed tab orphans workers 1..N-1
    for (const e of (activeEngines.length ? activeEngines : [activeEngine])) try { e?.dispose(); } catch (err) { /* already gone */ }
    activeEngine = null;
    activeEngines = [];
}

function boardOnScreen() {
    const r = $('rv_board').getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight;
}
function onKey(e) {
    // ...and the keys: on another options page they stepped a detached board
    if (!report || !$('rv_board')) return;
    // optional call: a key dispatched at the document has no matches(). A checkbox keeps focus after its
    // label is clicked (the Explain/Strength toggles) and has no use for these keys, so it must not mute them
    if (e.target.matches?.('textarea, select, input:not([type=checkbox])')) return;
    // a key meant for an open dialog (the chess.com caution) must not step the board behind it
    if (e.target.closest?.('dialog[open]')) return;
    // Alt/Cmd+arrow is the browser's Back/Forward and Ctrl+arrow a word or tab jump: stepping the board
    // and preventDefault on them blocked Back
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    // Home/End scroll this long page to its top or bottom; they step the board only while it is on screen
    if ((e.key === 'Home' || e.key === 'End') && !boardOnScreen()) return;
    if (e.key === 'Escape' && retry) { showPly(retry.ply + 1); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft' && e.shiftKey) { stepMistake(-1); e.preventDefault(); return; }
    if (e.key === 'ArrowRight' && e.shiftKey) { stepMistake(1); e.preventDefault(); return; }
    if (e.key === 'ArrowLeft') { showPly(cursor - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight') { showPly(cursor + 1); e.preventDefault(); }
    if (e.key === 'Home') { showPly(0); e.preventDefault(); }
    if (e.key === 'End') { showPly(report.positions.length - 1); e.preventDefault(); }
}

define({
    title: 'Game Review',
    page: new ReviewPage(),
});
